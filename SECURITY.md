# Security policy

This repository is a personal [pi](https://github.com/earendil-works) coding-agent
configuration: settings plus TypeScript extensions that pi loads **in-process with
the user's full permissions**. Its security goal is to limit what the _agent_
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
`agent/ci/package.json` (currently 1.11.0).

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

Two independent layers on Linux and WSL; macOS has only the per-tool layer.
Neither layer is meant to be relied on alone.

1. **Whole-process sandbox: `agent/bin/pi-sandbox` (optional, Linux/bubblewrap;
   Windows via WSL).**
   Runs all of pi with `--clearenv` plus an explicit env allowlist,
   `--unshare-all --share-net`, `--cap-drop ALL`, `--die-with-parent`,
   `--new-session`, a read-only minimal root (`/etc`, `/usr`, `/bin`, … not `/`),
   private tmpfs `$HOME`/`/tmp`, and only the workspace and `~/.pi` writable.
   It refuses a workspace or any read-write mount that resolves to `/` or
   `$HOME`. The network is shared because pi needs its model providers. macOS
   has **no** whole-process wrapper; only the per-tool Seatbelt sandbox below
   applies there.

2. **Per-tool sandbox: `agent/extensions/sandbox` (always on in this config).**
   - **Permissions are deny-by-default.** `files.extraReadable` and
     `files.extraWritable` are empty. The workspace becomes readable only after
     the folder-trust prompt (pi `project_trust` or session start); every other
     path needs a grant from a permission prompt, `/permissions allow`, or
     `agent/permissions-state.json`. Credential paths are refused and cannot be
     granted; `/` and drive roots are refused. `$HOME` is grantable only through
     the trust prompt, which warns that the agent can then read/write all
     personal files. Non-interactive runs never prompt and fail closed.
   - **Mounts follow the same store the trust gate reads.** A workspace that a
     persisted path grant already covers is mounted (read-only, or read-write
     for a write grant) instead of being silently left out; every subprocess
     launch fails closed with an explicit error when the workspace is not
     mounted. Session trust is published through a process-wide slot, so the
     `devtools`/`lsp` subprocesses of an independently loaded extension see the
     same decision the sandbox extension made for the session.
   - **A folder is trusted once.** A durable decision in pi's own
     agent-directory `trust.json` is adopted into the sandbox store
     (`write`/`always`/source `pi`) instead of prompting again, so pi's trust
     system is the single place a folder is approved. Temporary decisions
     (CLI `--approve`, session-only answers) are never persisted, and
     `permissions.trustPrompt: "never"` opts out of adoption entirely.
   - **Platform-selected process sandbox.** Linux: bubblewrap
     (`--unshare-all --unshare-user --disable-userns --cap-drop ALL --die-with-parent --new-session`)
     with only the trusted/granted roots mounted. macOS: `sandbox-exec` with a `(deny default)` Seatbelt profile that
     allows runtime roots, granted roots, and the temp dir, with credential
     denies emitted last. Windows: `policy` mode (cleared env, private temp,
     trust gate) or `wsl` delegation into a Linux VM. It **fails closed** when
     the platform backend binary is missing.
   - **Host toolchains are reusable but read-only.** `toolchains.enabled`
     mounts existing host toolchain trees (`~/.rustup` and other version
     managers listed in the sandbox README) read-only into process sandboxes,
     and `toolchains.home` keeps caches in a sandbox-owned home instead of a
     throwaway tmpfs: `"session"` (default) is a mode-0700 directory under
     `<tmpdir>/pi` that is deleted when pi quits, `"persistent"` keeps
     `agent/sandbox/home` (git-ignored) across restarts.
     These mounts are process-sandbox only: they are not permission grants, and
     credential paths are never included. Writes into the read-only host trees
     fail (`rustup update`, `cargo install`, `pip --user` binaries).
   - The Windows `powershell` tool is overridden by the same wrapper, so it gets
     the cleared environment, private temp, trust gate and permission policy
     instead of pi's unsandboxed default implementation.
   - File tools (`read`, `write`, `edit`, `ls`, `grep`, `find`) are
     permission-guarded. Symlinks/junctions are resolved first, including
     dangling write targets and the nearest existing ancestor. Windows rejects
     alternate data streams, reserved device names, and trailing dot/space
     aliases; Windows and macOS compare paths case-insensitively.
   - Process supervision (`shared/sandbox.ts`): SIGTERM, then a grace period,
     then SIGKILL of the process group on POSIX, and `taskkill /T` → `/F` on
     Windows; child cleanup on exit; optional systemd user scopes (Linux) with
     memory/CPU/task limits (`tasksMax: 512` here).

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
`wget`, `nc`, …) when the sandbox is _not_ in allowlist mode. It is a heuristic
backstop, not a boundary.

**Credentials.**

- The GitHub token is injected only into the sandboxed `gh` process spawned by
  the `devtools` extension (`GH_TOKEN`). When a token is injected, gh's
  `hosts.yml` is not mounted.
- SSH signing and auth (opt-in, enabled here) forward the host agent socket and
  mount the key directory **read-only**, with the system `ssh_config` masked.
- The host global git config (`~/.gitconfig` or `$XDG_CONFIG_HOME/git`) is
  mounted **read-only** into sandboxed processes so commits and tags inherit the
  user's identity and signing settings. It carries configuration (including key
  paths), not key material; the private keys stay in the read-only key dir.
- Secrets are never committed: `.gitignore` covers auth/model stores,
  sessions, memory, `.env*`, keys, caches and logs. The maintainer's
  machine-wide git hooks (`core.hooksPath`) also scan each commit for secrets;
  the repo itself does not ship or enforce such a hook.

**MCP client** (`agent/extensions/mcp`, replacing `builtin:mcp`). stdio servers
are spawned through `shared/sandbox.ts` exactly like bash/LSP: workspace-only
rw, private `$HOME`/tmp, cleared environment with an explicit allowlist, network
isolated unless the server sets `network: true`, and no credentials forwarded
unless its `env` names them. Remote servers must use HTTPS (plain HTTP only on
loopback). Every call passes the local `server:tool` policy (`allow`/`ask`/
`deny`) before any request leaves the process; `ask` prompts through the UI and
fails closed without one. MCP results are untrusted: content blocks,
`structuredContent` and `outputSchema` are validated, oversized payloads are
spilled to 0600 files under the ignored `agent/mcp/`. MCP Apps (`ui://`, HTML)
are never rendered inline: the default `apps.mode: "save"` writes the bundle to
0600 files under `agent/mcp/apps` and returns the paths. `apps.mode: "open"`
confirms and hands the entry file to the host browser, where server-controlled
HTML/JS runs outside the sandbox; keep it off for untrusted servers.

MCP OAuth tokens are stored in the OS keychain (`secret-tool`/`security`). When
`oauth.allowFileStore` is explicitly enabled, the fallback is an AES-256-GCM
encrypted 0600 file with a random 0600 key beside it (protects against
accidental disclosure, not a same-user attacker), and refreshes take a
cross-process lock. `resource_metadata` (RFC 9728), the
`resource` indicator (RFC 8707) and the authorization-response `iss` (RFC 9207)
are validated, and dynamic client registration is a fallback behind a
configured client or CIMD. `agent/bin/pi-mcp-sandbox` remains available for
manually launched servers; the extension does not depend on it.

**Untrusted data handling in extensions.** Server- and model-supplied data is
validated at runtime rather than trusted to its TypeScript type:

- LSP text edits must have a string `newText` and numeric positions;
  server-initiated edits are rejected.
- Git refs, paths and pathspec magic are validated before use.
- `gh api` methods are checked against an allowlist in the structured `api`
  action; the generic `gh run` action deliberately bypasses that allowlist and
  exposes the installed CLI (including `gh extension` and `gh auth token`).
  Likewise `git run` bypasses structured path/ref validation. Both stay inside
  the sandbox; review their invocations as you would shell commands.
- Persisted session data is read defensively.

**Code quality gate.** `node agent/bin/pi-extensions-ci.mjs` (or the
`pi-extensions-ci` / `pi-extensions-ci.cmd` shims) must pass before every
commit on every OS. It runs the unit tests, bash/PowerShell syntax checks,
shellcheck, a JSON check, an RPC load of every extension, maximal-strict `tsc`
(`tsconfig.json`) and strict typescript-eslint (`eslint.config.mjs`). The CI
toolchain is pinned by lockfile: all packages come from registry.npmjs.org with
integrity hashes and are installed with `npm ci --ignore-scripts` into an
ignored cache, never into the repo.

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
- **Third-party package:** none. Every extension is local source in
  `agent/extensions/`; review it like any code that runs as you.
- **Web tool disclosure:** `web_search` and `web_fetch` send queries, URLs, and
  optional questions to OpenRouter, which forwards them to the selected
  server-tool backend (provider-native search/fetch, Exa, Firecrawl, Parallel,
  or Perplexity) according to the account's ZDR/in-region settings. Do not
  search for secrets or internal URLs. The extension's URL and
  credential-pattern checks are heuristics, not a security boundary.
- **The outer layer is Linux-only** (or WSL on Windows). On macOS, pi itself
  runs unsandboxed and relies on the per-tool Seatbelt sandbox, which does not
  isolate in-process extension code.
- **The outer layer shares the host network** (`pi-sandbox --share-net`), so
  pi and extensions can reach anything the host can; only tool subprocesses go
  through the allowlist proxy.
- **Heuristics are heuristics.** `guard.ts`'s command blocking and the
  `review` tool's secret patterns are best effort and can be bypassed. They are
  not security boundaries.
- **MCP scope.** Shell-level `pi mcp …` commands still use pi's built-in
  implementation (it does not load extensions); the extension's policy gate,
  keychain storage and protocol features apply only to sessions where the
  extension owns `/mcp`. Enabling `oauth.allowFileStore` trades keychain
  protection for a 0600 file in `agent/mcp/`: that file is readable by anything
  running as the user, including in-process extensions.
- **MCP Apps run outside the sandbox when opened.** `apps.mode: "open"` hands
  server-provided HTML/JS to your browser after confirmation; the default
  `"save"` only writes files. Treat app output and any opened page as untrusted
  input.
- **Windows policy mode is advisory.** Native Windows has no bubblewrap
  equivalent for arbitrary child processes. With `windows.backend: "policy"`
  (the default) commands run with a cleared environment, a private temp
  directory, and a folder-trust gate, but they can still read and write
  anything the user can. File tools stay fully guarded. Use
  `windows.backend: "wsl"` for a real VM boundary; note that WSL still sees
  every mounted Windows drive, so treat it as process isolation.
- **Windows path edge cases.** The guard rejects ADS, reserved device names,
  and trailing dot/space aliases, and compares case-insensitively, but NTFS
  8.3 short names, hard links, and reparse points other than symlinks/junctions
  are not modelled. Do not grant a directory whose contents you would not
  expose to the agent.
- **Toolchain caches are shared across workspaces.** The sandbox home keeps one
  writable cache (cargo registry, npm, pip, gradle, …) — `<tmpdir>/pi/…` for
  `"session"` (default) or `agent/sandbox/home` for `"persistent"` — and reuses
  it from every workspace. A malicious build
  script or poisoned crate can leave artifacts that a later, differently trusted
  project consumes. Use `toolchains.home: "off"` (per-command tmpfs) or a
  per-project `toolchains.stateDir` when that trade-off matters; the cache is
  never the real `$HOME` and does not contain host credentials unless a
  sandboxed command stored them there.

- **A linked worktree exposes the primary repo's `.git` directory.** When pi
  runs inside a `git worktree add` checkout, `shared/sandbox.ts` mounts the
  common git directory read-write (read-only when the workspace grant is
  read-only) so commits, refs and hooks work; the whole-process `pi-sandbox`
  wrapper applies the same rule. A sandboxed command can therefore modify the
  primary checkout's git metadata, exactly as it can modify a writable
  workspace. Treat trusting a worktree as trusting its repository.
- **Host toolchain trees are exposed read-only.** They are installed software,
  not user data, but they are visible to every sandboxed command (e.g. `~/.rustup`,
  `~/.nvm`, `~/.ghcup`). Do not add paths containing credentials or private
  sources to `toolchains.extraReadOnly`, and do not point `toolchains.extraEnv`
  (e.g. `PYTHONPATH`, `LD_LIBRARY_PATH`) at credential stores; disable
  `toolchains.enabled` instead.
- **`/sandbox off` disables the process sandbox for the session.** Commands then
  run with the host environment and the file-tool guard is off, exactly like
  `"enabled": false`; the choice is not persisted. Use it deliberately and
  restore with `/sandbox on`.
- **The workspace is writable.** The agent can modify or delete anything in
  it, including git hooks and build scripts that you might later run outside
  the sandbox. Review diffs before running project scripts on the host.
- Unprivileged user namespaces and `bwrap` are required. If they are
  unavailable, `bash` fails closed, but **file-tool guarding and bash
  sandboxing are bypassed entirely** when `sandbox.json` sets `enabled`,
  `files.enabled` or `bash.enabled` to `false`, or while `/sandbox off` is
  active for the session.

## Changing security-relevant configuration

- Treat edits to `agent/sandbox.json` (`network.allowDomains`, `denyPaths`,
  `toolchains` extra mounts, `ssh`), `agent/devtools.json` (`network`,
  `tokenFromHost`), `agent/mcp.json`, and the wrappers in `agent/bin/` as
  security changes: keep them minimal, explain them in the commit message, and
  prefer narrow domains or paths over wildcards.
- Never add `/`, `~/.pi` or credential paths as extra mounts. `$HOME` may only
  be granted through the interactive trust prompt, never pre-configured.
- Run `node agent/bin/pi-extensions-ci.mjs` and the RPC and TUI smoke tests in
  `AGENTS.md` after any change. Add a regression test when fixing a bypass.
- Permission changes are security changes: review `agent/sandbox.json`
  (`permissions`, `windows`, `denyPaths`) and never pre-populate
  `extraReadable`/`extraWritable` with broad roots.
