# Security policy

This repository is a personal [pi](https://github.com/earendil-works) coding-agent
configuration: settings plus TypeScript extensions that pi loads **in-process with
the user's full permissions**. Its security goal is to limit what the *agent*
(model-driven tool calls, and any prompt injection that reaches it) can do on the
host. Pi itself, model providers and third-party packages are out of scope except
where this repo configures them.

## Reporting a vulnerability

Please report privately; do not open a public issue or pull request for an
unfixed vulnerability.

- Use GitHub's **"Report a vulnerability"** (private security advisory) on
  `github.com/vx9k/pi-config`, or contact the maintainer privately via their
  GitHub profile if that option is unavailable.
- Include the affected file(s), the commit, a reproduction (tool call, command
  or config), and the impact. Never include real credentials, session content
  or memory notes; redact them.
- Expect an acknowledgement within a week. Fixes land on `main` with a test that
  reproduces the issue where feasible.

Only the latest `main` is supported, running with the pi version pinned in
`agent/ci/package.json` (currently 1.10.0).

## Threat model

Untrusted inputs: model output (tool calls and their arguments), everything the
agent reads (repository files, web pages, tool and MCP results, LSP server
messages) and anything those can smuggle in as prompt injection. The agent is
assumed to be capable of running arbitrary commands through `bash`.

Protected assets: credentials (`agent/auth.json`, `agent/models-store.json`,
SSH keys, the GitHub token, provider API keys in the environment), session
transcripts and memory notes, files outside the workspace, and the host network
(private ranges, cloud metadata, other services).

Trusted: the host user, pi, the code in this repo, and configuration written by
the user.

## Defences, by layer

Two independent layers; neither is meant to be relied on alone.

1. **Whole-process sandbox: `agent/bin/pi-sandbox` (optional, bubblewrap).**
   Runs all of pi with `--clearenv` plus an explicit env allowlist,
   `--unshare-all --share-net`, `--cap-drop ALL`, `--die-with-parent`,
   `--new-session`, a read-only minimal root (`/nix`, `/etc`, … not `/`),
   private tmpfs `$HOME`/`/tmp`, and only the workspace and `~/.pi` writable.
   It refuses a workspace or any read-write mount that resolves to `/` or
   `$HOME`. The network is shared because pi needs its model providers.

2. **Per-tool sandbox: `agent/extensions/sandbox` (always on in this config).**
   - `bash` (tool and `!` commands) runs in a fresh bubblewrap sandbox:
     `--unshare-all --unshare-user --disable-userns --cap-drop ALL
     --die-with-parent --new-session`. The environment is cleared down to a
     small terminal/locale allowlist (`SAFE_ENV_KEYS`), so provider keys and
     tokens are not inherited. Only the workspace (and configured extra
     mounts) is writable, `~/.pi` is not mounted, and `denyPaths` that fall
     inside any mount are masked. It **fails closed** when `bwrap` is missing.
   - File tools (`read`, `write`, `edit`, `ls`, `grep`, `find`) are path-guarded
     to the workspace and configured roots. Symlinks are resolved first,
     including dangling write targets and the nearest existing ancestor, so
     symlink escapes are blocked. `denyPaths` (auth, models store, trust,
     sessions) are always refused.
   - Process supervision (`shared/sandbox.ts`): SIGTERM, then a grace period,
     then SIGKILL of the whole process group; child cleanup on exit; optional
     systemd user scopes with memory/CPU/task limits (`tasksMax: 512` here).

**Network policy** (`sandbox.json` → `network`, mode `allowlist` in this config).
Sandboxed commands get no network interface of their own: a loopback bridge
reaches a host HTTP/CONNECT proxy over a bind-mounted Unix socket. The proxy:

- allows only hostnames matching `allowDomains` and not matching `denyDomains`
  (`localhost`, `*.local`, cloud metadata names);
- refuses IP-literal targets and ports other than 22, 80 and 443;
- resolves each hostname itself and refuses any address in private, loopback,
  link-local, CGNAT, multicast or reserved ranges (IPv4, IPv6, IPv4-mapped and
  NAT64 forms). This blocks DNS-rebinding to internal hosts;
- is never published before it is listening, so a failed start is retried
  rather than reused (regression-tested).

`agent/extensions/guard.ts` additionally blocks direct network tools (`curl`,
`wget`, `nc`, …) when the sandbox is *not* in allowlist mode. It is a heuristic
backstop, not a boundary.

**Credentials.**

- The GitHub token is injected only into the sandboxed `gh` process spawned by
  the `devtools` extension (`GH_TOKEN`). When a token is injected, gh's
  `hosts.yml` is not mounted.
- SSH signing and auth (opt-in, enabled here) forward the host agent socket and
  mount the key directory **read-only**, with the system `ssh_config` masked.
- Secrets are never committed: `.gitignore` covers auth/model stores,
  sessions, memory, `.env*`, keys, caches and logs. The maintainer's
  machine-wide git hooks (`core.hooksPath`) also scan each commit for secrets;
  the repo itself does not ship or enforce such a hook.

**MCP servers** run through `agent/bin/pi-mcp-sandbox`: workspace-only rw,
private home/tmp, cleared env unless forwarded with `--env`, network optional,
and refusal of `/` or `$HOME` as rw mounts.

**Untrusted data handling in extensions.** Server- and model-supplied data is
validated at runtime rather than trusted to its TypeScript type:

- LSP text edits must have a string `newText` and numeric positions;
  server-initiated edits are rejected.
- Git refs, paths and pathspec magic are validated before use.
- `gh api` methods are checked against an allowlist.
- Persisted session data is read defensively.

**Code quality gate.** `agent/bin/pi-extensions-ci` must pass before every
commit. It runs the unit tests, shellcheck, a JSON check, an RPC load of every
extension, maximal-strict `tsc` (`tsconfig.json`) and strict typescript-eslint
(`eslint.config.mjs`). The CI toolchain is pinned by lockfile: all packages
come from registry.npmjs.org with integrity hashes and are installed with
`npm ci --ignore-scripts` into an ignored cache, never into the repo.

## Known limitations and residual risk

Read these before relying on the setup:

- **The domain allowlist is not an exfiltration barrier.** It includes hosts
  where anyone can publish or receive data (for example `gist.github.com`,
  `*.github.io`, `*.githubusercontent.com`, `*.amazonaws.com`,
  `*.googleapis.com`). It stops casual and accidental network use and blocks
  internal targets; it does not stop a determined injected prompt from sending
  workspace contents out. Treat everything the agent can read as potentially
  disclosable.
- **The SSH key directory is readable inside the bash sandbox** when `ssh` is
  enabled, and the forwarded agent can authenticate to any allowlisted host on
  port 22. Keep keys passphrase-protected (the agent holds the decrypted key,
  not the file), and disable `ssh.enabled` when signing and pushing aren't
  needed.
- **`~/.pi` is read-write for pi itself**, including `auth.json`. The per-tool
  sandbox keeps the agent's tools away from it, but extension code runs
  in-process with full user permissions. A malicious or buggy extension, or
  package, is game over. Review changes to `agent/extensions/` like any code
  that runs as you.
- **Third-party package:** `agent/settings.json` loads
  `git:github.com/vx9k/pi-web` from its default branch, unpinned. Its code runs
  in-process like any extension.
- **The outer layer shares the host network** (`pi-sandbox --share-net`), so
  pi and extensions can reach anything the host can; only tool subprocesses go
  through the allowlist proxy.
- **Heuristics are heuristics.** `guard.ts`'s command blocking and the
  `review` tool's secret patterns are best effort and can be bypassed. They are
  not security boundaries.
- **The workspace is writable.** The agent can modify or delete anything in
  it, including git hooks and build scripts that you might later run outside
  the sandbox. Review diffs before running project scripts on the host.
- Unprivileged user namespaces and `bwrap` are required. If they are
  unavailable, `bash` fails closed, but **file-tool guarding and bash
  sandboxing are bypassed entirely** when `sandbox.json` sets `enabled`,
  `files.enabled` or `bash.enabled` to `false`.

## Changing security-relevant configuration

- Treat edits to `agent/sandbox.json` (`network.allowDomains`, `denyPaths`,
  extra mounts, `ssh`), `agent/devtools.json` (`network`, `tokenFromHost`),
  `agent/mcp.json`, and the wrappers in `agent/bin/` as security changes:
  keep them minimal, explain them in the commit message, and prefer narrow
  domains or paths over wildcards.
- Never add `/`, `$HOME`, `~/.pi` or credential paths as extra mounts.
- Run `agent/bin/pi-extensions-ci` and the RPC and TUI smoke tests in
  `AGENTS.md` after any change. Add a regression test when fixing a bypass.
