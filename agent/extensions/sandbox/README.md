# sandbox — deny-by-default permissions + platform process sandbox

Two things live here:

1. **Permissions and folder trust** (all platforms): nothing outside a granted
   path is readable or writable by pi's file tools.
2. **Process sandbox**: `bash`, `git`/`gh`, `checks`, search backends, and LSP
   servers run through a platform-selected backend.

Config: `agent/sandbox.json`. Runtime grants: `agent/permissions-state.json`
(git-ignored).

## Permissions: empty by default

`files.extraReadable` / `files.extraWritable` default to **empty**. Paths are
granted at runtime:

| Trigger | Grant |
|---|---|
| "Do you trust this folder?" prompt (pi `project_trust` / session start) | workspace, read-only or read & write, session or remembered |
| Permission prompt on a denied `read`/`write` | that path, session or always |
| `/permissions allow [--write] [--always] <path>` | that path |
| `agent/permissions-state.json` (written by the above) | remembered grants |

`/permissions` commands: `list`, `allow`, `revoke`, `remember`, `trust`
(`--read`, `--always`), `reset`.

Rules:

- **Deny by default.** No grant → the tool fails with
  `/permissions allow …` guidance; with a UI it prompts first.
- **Credential paths are hard-denied** and cannot be granted:
  `agent/auth.json`, `models-store.json`, `trust.json`, `mcp-auth.json`,
  `sessions/`, `memory/`, `git/`, plus `~/.ssh`, `~/.aws`, `~/.azure`,
  `~/.kube`, `~/.gnupg`, `~/.netrc`, `~/.git-credentials`, `gh/hosts.yml`,
  gcloud config, npmrc, and (macOS) `~/Library/Keychains`.
- **Root and drive roots are refused**: `/`, `C:\`, any drive root. `$HOME`
  is grantable only through the folder-trust prompt, which adds an explicit
  warning that the agent will be able to read and write all personal files.
  pi is often started from home, so refusing it outright made the sandbox
  unusable.
- **Case-aware matching**: Windows and macOS compare case-insensitively, so a
  grant cannot be bypassed by changing path case. POSIX is case-sensitive.
- **Canonical paths only**: symlinks and junctions are resolved before the
  check, including dangling write targets and the nearest existing ancestor.
- **Windows path shapes are rejected**: alternate data streams (`file.txt:ads`),
  reserved device names (`nul`, `com1`), and trailing dots/spaces that Windows
  silently aliases.
- **Trust follows pi.** When pi already trusts the project
  (`ctx.isProjectTrusted()`, e.g. a folder with no dynamic configs), the
  workspace grant follows that decision; otherwise the trust prompt runs. Set
  `permissions.trustPrompt: "never"` to require `/permissions trust`.
- Session grants live in memory; `always` grants are persisted with
  `withFileMutationQueue` (UTF-8, no BOM; a BOM is tolerated when reading).
  `maxGrants` (default 200) caps remembered grants.
- A refused grant is reported (the tool error says so); it is never silently
  treated as trusted.
- Non-interactive modes (print/RPC without a UI) never prompt: unresolved paths
  fail closed.

## Sandbox backends

| Platform | Backend | Enforcement |
|---|---|---|
| Linux | `bubblewrap` (+ optional `systemd-run --user --scope`) | kernel namespace/mount isolation, no network unless requested |
| macOS | `sandbox-exec` Seatbelt profile | kernel-enforced `(deny default)` + allow-listed subpaths |
| Windows | `policy` (default) or `wsl` | policy: cleared env, private temp, trust gate — **advisory for child filesystem access**; `wsl`: commands run inside a real Linux VM |
| other | `none` | commands are refused |

`windows.backend`:

```json
{ "windows": { "backend": "wsl", "distro": "Ubuntu", "mountRoot": "/mnt" } }
```

WSL maps `C:\work` to `/mnt/c/work` and forwards the filtered environment with
`env K=V`; the WSL filesystem still sees every mounted Windows drive, so treat
it as process isolation rather than a filesystem boundary.

Only roots granted by the permission policy are mounted. Runtime/system roots
(`/usr`, `/nix`, `%SystemRoot%`, `Program Files`, `node`'s directory, …) are
mounted **read-only** so interpreters and the shell can start.

Linux: the workspace is bound read-write only when the folder is trusted for
write, read-only when trusted for read, and not at all otherwise (commands then
fail with "folder is not trusted"). `denyPaths` inside a mount are masked with
`--ro-bind /dev/null` (files) or a private tmpfs (directories). Bubblewrap args
keep `--clearenv`, `--unshare-all`, `--disable-userns`, `--cap-drop ALL`,
`--die-with-parent`, `--new-session`, private `$HOME`/`/tmp`, and a dedicated
`/tmp/pi-runtime`.

macOS: the profile starts with `(deny default)` and allows `process-exec*`,
`mach-lookup`, metadata reads, the read-only runtime roots, the granted roots,
`/dev/null`, and the temp directory. Deny rules for credential paths are emitted
last because Seatbelt applies the last matching rule. `network` adds
`(allow network*)`; without it the sandbox has no network.

Windows policy mode clears the environment down to an allowlist
(`SystemRoot`, `ProgramFiles`, `PATHEXT`, `TEMP`, `Path`, …), drops anything
that looks like a credential, points `TEMP`/`TMP` at a private directory under
`agent/tmp/`, and runs with `windowsHide`. It cannot restrict filesystem access
of child processes; that is why folder trust and the file-tool guard matter, and
why `/sandbox status` says "advisory". Use `wsl` for a real boundary.

## PowerShell tool (Windows)

pi ships a `powershell` tool; this extension overrides it on Windows so it runs
through the same sandbox as `bash` (cleared env, private temp, trust gate,
timeouts, platform backend) instead of the host environment. `agent/settings.json`
enables it with `"defaultTools": ["+powershell"]`, which keeps the default tools
and adds PowerShell next to Git Bash.

`shellFamily` on `PrepareSandboxLaunch`/`runSandboxed` forces the shell for a
command: the `powershell` tool requests `powershell`, bash keeps Git Bash, and a
configured `shellPath` only wins when its family matches. If `pwsh` is not
installed the tool falls back to Windows PowerShell 5.1.

pwsh detection uses an **execution probe**: Windows Store installs `pwsh.exe` as
an execution alias under `%LOCALAPPDATA%\Microsoft\WindowsApps`, symlinked into
the ACL-locked `C:\Program Files\WindowsApps`, so `existsSync`/`statSync` report
ENOENT while the command works. `probeHostExecutable` runs
`pwsh -NoLogo -NoProfile -NonInteractive -Command "exit 0"` once per process and
memoizes the result.

## SSH

`sandbox.json` → `ssh` (`enabled`, `keyDir`, `forwardAgent`, `agentSocket`,
`bypassSystemConfig`). On Linux the key dir and agent socket are bound read-only
and `GIT_SSH_COMMAND` is prefixed with `-F <config|/dev/null>
-o BatchMode=yes` so sandboxed commits are SSH-signed and pushes work. On macOS
the key dir is added to the profile's allow-list. On Windows the host agent is
already reachable (policy mode) or lives in the distro (WSL mode).

## Network

`network` (`mode: host|allowlist|isolated`, `allowDomains`, `denyDomains`,
`proxyPort`). `allowlist` runs the isolated netns + loopback proxy bridge
(`net-bridge.mjs` → `shared/net.ts`); it is Linux-only because it needs a
bind-mounted Unix socket. On macOS/Windows the mode degrades to `host`, and
Seatbelt's `network` flag decides whether the profile allows sockets at all.

## Process supervision

`process` (`backend: auto|direct|systemd`, `memoryMaxMb`, `cpuQuotaPercent`,
`tasksMax`, `graceMs`). systemd user scopes are Linux-only. Termination is
platform-aware: SIGTERM → grace → SIGKILL of the process group on POSIX, and
`taskkill /PID <pid> /T` → `/F` on Windows. `spawn` uses `detached` on POSIX so
the group can be signalled; Windows uses job-less tree kill via `taskkill`.

## Status and tests

```
/sandbox status      # backend, shell, trust, grant count, binary paths
/permissions list    # folders + grants
```

Pure modules with tests: `guard.ts` (policy + permission checks), `bwrap.ts`
(argv), `seatbelt.ts` (profile), `wsl.ts` (delegation), `config.ts`.
