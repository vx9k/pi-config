# sandbox extension

Defense-in-depth sandbox for pi's built-in tools. It complements
[`agent/bin/pi-sandbox`](../../bin/pi-sandbox) (which sandboxes the whole pi
process) by restricting each tool call:

- **`bash` tool and `!`/`!!` user commands** run inside a fresh
  [bubblewrap](https://github.com/containers/bubblewrap) sandbox:
  - network **isolated by default** (`--unshare-all`, no `--share-net`);
    allowlist mode keeps the isolated netns and routes opt-in tools through a
    loopback bridge to a host-side domain-allowlist proxy (GitHub, Cloudflare,
    package registries, Nix caches, etc.; everything else is blocked)
  - minimal read-only root (`/nix`, `/etc`, `/bin`, `/usr`, `/lib64`, `/sys`,
    `/run/current-system`, `/run/wrappers`, DNS resolver sockets when in host mode)
  - private tmpfs `$HOME`, `/tmp`, `/var/tmp`, `/dev/shm`; minimal `/dev`
  - workspace bound read-write at the same path; `/nix/store` and system
    libraries read-only
  - cleared environment (`--clearenv`) with a safe allowlist (no API keys,
    no provider secrets); SSH signing/agent forwarding is opt-in via `ssh`
  - `--cap-drop ALL`, `--disable-userns` (no further user-namespace nesting),
    `--die-with-parent`, `--new-session`
  - sensitive paths that fall inside the workspace (e.g. when working in
    `~/.pi`) are masked with `/dev/null` (files) or an empty tmpfs (dirs):
    `~/.pi/agent/auth.json`, `models-store.json`, `trust.json`, `sessions`
- **file tools** (`read`, `write`, `edit`, `ls`, `grep`, `find`) are
  path-guarded: reads are restricted to the workspace plus configured readable
  roots (`/nix/store` by default), writes to the workspace plus configured
  writable roots. Symlink escapes and dangling symlinks are resolved and
  rejected. Denied paths are rejected before access.

`web_search`/`web_fetch` are untouched: they go through the pi-web gateway
rather than a shell. There is no model-token cost.

## Config

`agent/sandbox.json` (optional; defaults shown):

```json
{
  "enabled": true,
  "bash": {
    "enabled": true,
    "network": false,
    "extraReadOnly": [],
    "extraWritable": []
  },
  "files": {
    "enabled": true,
    "extraReadable": ["/nix/store"],
    "extraWritable": [],
    "denyPaths": [
      "~/.pi/agent/auth.json",
      "~/.pi/agent/models-store.json",
      "~/.pi/agent/trust.json",
      "~/.pi/agent/sessions"
    ]
  },
  "ssh": {
    "enabled": false,
    "keyDir": "~/.ssh",
    "forwardAgent": true,
    "bypassSystemConfig": true
  },
  "network": {
    "mode": "host",
    "allowDomains": ["github.com", "*.github.com", "cloudflare.com", "*.cloudflare.com", "registry.npmjs.org"],
    "denyDomains": ["localhost", "*.localhost", "*.local"],
    "proxyPort": 18080
  },
  "process": {
    "backend": "auto",
    "memoryMaxMb": 0,
    "cpuQuotaPercent": 0,
    "tasksMax": 0,
    "graceMs": 1000
  }
}
```

- `bash.network` / devtools `network` flags *request* network access for that
  tool; `network.mode` decides how it is delivered:
  - `allowlist` (recommended; enabled in this config): the sandbox stays in an
    isolated network namespace with only loopback. A tiny `net-bridge.mjs`
    wrapper listens on `127.0.0.1:<proxyPort>` and bridges to the host-side
    allowlist proxy over a bind-mounted Unix socket. Proxy env vars
    (`HTTP_PROXY`/`HTTPS_PROXY`/`ALL_PROXY` + lowercase, `NODE_USE_ENV_PROXY`)
    route HTTP(S)/git/npm/pip/go/cargo/gh traffic; a generated `ssh` wrapper and
    `GIT_SSH_COMMAND -o ProxyCommand=...` route SSH/git-over-SSH via HTTP CONNECT
    (ports 22/80/443). The proxy enforces `allowDomains`/`denyDomains`, rejects
    IP literals and private/loopback/link-local/reserved destinations, resolves
    DNS on the host, and pins connections. Exact allowlisted domains are also
    resolved into the sandbox `/etc/hosts` with `nsswitch`/`resolv.conf` pinned
    so DNS works for them and fails fast for everything else.
  - `host`: legacy behavior, `--share-net` when the tool opts in (no filtering).
  - `isolated`: deny even when a tool requests network.
  `denyDomains` overrides `allowDomains`; wildcard `*.example.com` patterns
  match subdomains. The host-side proxy lives in `shared/net.ts`; the pure
  domain/IP policy lives in `network-policy.ts`.
- `bash.extraReadOnly` / `bash.extraWritable` mount additional existing paths
  into the bash sandbox (e.g. a toolchain or cache).
- `ssh.enabled: true` exposes SSH signing/push support to sandboxed commands:
  `ssh.keyDir` (expanded `~`/`$VAR`) is bind-mounted read-only at the same
  path; `ssh.forwardAgent` finds the host agent socket (`ssh.agentSocket`,
  `$SSH_AUTH_SOCK`, or standard `$XDG_RUNTIME_DIR`/`/run/user/<uid>` paths),
  binds that socket read-only, and sets `SSH_AUTH_SOCK`;
  `ssh.bypassSystemConfig` sets `GIT_SSH_COMMAND="ssh -F <user config|/dev/null>
  -o BatchMode=yes"` and masks `/etc/ssh/ssh_config` (following NixOS store
  symlinks) so OpenSSH does not reject root-owned config files that appear as
  overflow uid inside the user namespace. Off by default; enabling it grants
  sandboxed commands use of the exposed key directory and agent.
- Paths in `bash.extraReadOnly`, `bash.extraWritable`, `files.extraReadable`,
  `files.extraWritable`, and `files.denyPaths` expand `~` and `$VAR`/`${VAR}`
  (for example `~/src/project` or `$XDG_RUNTIME_DIR`), so configs stay
  user-agnostic.
- `process` controls supervision for every sandboxed command (bash, checks,
  git, LSP servers):
  - `backend`: `auto` (default) wraps each bwrap invocation in a transient
    `systemd-run --user --scope` cgroup when a systemd user manager is
    reachable, otherwise falls back to direct bubblewrap; `direct` never uses
    systemd; `systemd` prefers it (still falls back when unavailable).
  - `memoryMaxMb`, `cpuQuotaPercent`, `tasksMax` map to `MemoryMax`,
    `CPUQuota`, and `TasksMax` scope properties (`0` = unlimited) so a runaway
    command cannot exhaust the session; the scope is collected automatically
    (`--collect`, `KillMode=control-group`) and killed as a cgroup on timeout,
    abort, or pi exit.
  - `graceMs` is the SIGTERM grace period before SIGKILL for the process group
    and scope unit.
- Set `bwrapPath` to pin a specific bubblewrap binary; otherwise it searches
  `PATH` then `/nix/store/*-bubblewrap-*/bin/bwrap`.
- `enabled: false` disables both layers; `bash.enabled: false` or
  `files.enabled: false` disables one layer. Disabled layers fall back to pi's
  normal unsandboxed behavior.

`/sandbox [status|reload]` shows the resolved workspace/policy/bwrap path,
the network mode (allowlist domain count), process backend (systemd
availability + limits), and reloads the
config. `sandbox.json` is also re-read on the next bash command, so
config edits take effect without a full `/reload` (including restoring a
stricter config after a one-off host operation).

## Compatibility

Works both on normal host pi and inside `pi-sandbox`: the outer wrapper no
longer disables nested user namespaces, and the inner bash sandbox creates its
own nested user namespace and then sets `--disable-userns` for child processes.
If `bwrap` is missing, bash fails closed with a clear error rather than running
unsandboxed.

Because `$HOME` is a private tmpfs, host dotfiles are not visible inside the
bash sandbox. For SSH-signed git commits and git-over-SSH (e.g. pushes), enable
`ssh` in `sandbox.json`: the host key directory and agent socket are exposed
read-only, and `ssh_config` ownership errors from the Nix store are bypassed.
The agent must hold the passphrase-protected key (or the key must be
unencrypted) so signing stays non-interactive. Alternatively opt into specific
paths with `bash.extraReadOnly` (which exposes them to all bash commands).

## Tests

```bash
cd agent/extensions/sandbox
node --test test/*.test.ts
```
