# sandbox extension

Defense-in-depth sandbox for pi's built-in tools. It complements
[`agent/bin/pi-sandbox`](../../bin/pi-sandbox) (which sandboxes the whole pi
process) by restricting each tool call:

- **`bash` tool and `!`/`!!` user commands** run inside a fresh
  [bubblewrap](https://github.com/containers/bubblewrap) sandbox:
  - network **isolated by default** (`--unshare-all`, no `--share-net`)
  - minimal read-only root (`/nix`, `/etc`, `/bin`, `/usr`, `/lib64`, `/sys`,
    `/run/current-system`, `/run/wrappers`, DNS resolver sockets)
  - private tmpfs `$HOME`, `/tmp`, `/var/tmp`, `/dev/shm`; minimal `/dev`
  - workspace bound read-write at the same path; `/nix/store` and system
    libraries read-only
  - cleared environment (`--clearenv`) with a safe allowlist (no API keys, no
    `SSH_AUTH_SOCK`, no provider secrets)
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
  }
}
```

- `bash.network: true` adds `--share-net` to the inner bash sandbox; prefer
  `false` and use `web_search`/`web_fetch` for network access.
- `bash.extraReadOnly` / `bash.extraWritable` mount additional existing paths
  into the bash sandbox (e.g. a toolchain or cache).
- `files.extraReadable` / `files.extraWritable` extend the file-tool path
  policy. `files.denyPaths` take precedence over both.
- Paths in `bash.extraReadOnly`, `bash.extraWritable`, `files.extraReadable`,
  `files.extraWritable`, and `files.denyPaths` expand `~` and `$VAR`/`${VAR}`
  (for example `~/src/project` or `$XDG_RUNTIME_DIR`), so configs stay
  user-agnostic.
- Set `bwrapPath` to pin a specific bubblewrap binary; otherwise it searches
  `PATH` then `/nix/store/*-bubblewrap-*/bin/bwrap`.
- `enabled: false` disables both layers; `bash.enabled: false` or
  `files.enabled: false` disables one layer. Disabled layers fall back to pi's
  normal unsandboxed behavior.

`/sandbox [status|reload]` shows the resolved workspace/policy/bwrap path and
reloads the config. `sandbox.json` is also re-read on the next bash command, so
config edits take effect without a full `/reload` (including restoring a
stricter config after a one-off host operation).

## Compatibility

Works both on normal host pi and inside `pi-sandbox`: the outer wrapper no
longer disables nested user namespaces, and the inner bash sandbox creates its
own nested user namespace and then sets `--disable-userns` for child processes.
If `bwrap` is missing, bash fails closed with a clear error rather than running
unsandboxed.

Because `$HOME` is a private tmpfs, host dotfiles are not visible inside the
bash sandbox. In particular, SSH-signed git commits (`~/.ssh/id_ed25519`) and
networked git hooks (such as `nix run nixpkgs#gitleaks`) fail inside sandboxed
bash; commit from a host shell, use `git -c commit.gpgsign=false` deliberately,
or opt into the needed path with `bash.extraReadOnly` (which exposes it to all
bash commands).

## Tests

```bash
cd agent/extensions/sandbox
node --test test/*.test.ts
```
