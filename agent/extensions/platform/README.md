# platform — OS detection and platform-exclusive actions

Registers a `platform` tool and a `/platform` command. Everything is detected
at load time from `shared/platform.ts`; unsupported actions answer with a clear
"not available on <os>" error instead of pretending to work.

Config: `agent/platform.json`.

| Action            | Windows                                                             | macOS     | Linux                         |
| ----------------- | ------------------------------------------------------------------- | --------- | ----------------------------- |
| `info`            | ✔ shells, WSL, terminal                                             | ✔         | ✔                             |
| `clipboard-read`  | `Get-Clipboard -Raw` (PowerShell)                                   | `pbpaste` | `wl-paste` / `xclip` / `xsel` |
| `clipboard-write` | `clip.exe` (stdin) or base64 `Set-Clipboard`                        | `pbcopy`  | `wl-copy` / `xclip` / `xsel`  |
| `open`            | URLs: `rundll32 url.dll,FileProtocolHandler`; paths: `explorer.exe` | `open`    | `xdg-open`                    |
| `reveal`          | `explorer.exe /select,<path>`                                       | `open -R` | `xdg-open <dir>`              |
| `drives`          | `Get-PSDrive` JSON                                                  | `df -kP`  | `df -kP`                      |
| `wsl`             | `wsl.exe --list --verbose`                                          | —         | —                             |

Design rules:

- **Fixed argv, never a shell string.** Model-supplied text can only be an
  argument; clipboard writes go through stdin (or base64) so quoting cannot
  inject a command.
- **Targets are validated**: control characters, NUL and newlines are rejected,
  `reveal` requires an existing absolute path, `open` accepts http(s) URLs or
  paths.
- **Timeouts and tree cleanup**: each command runs with `platform.json`
  `timeoutMs` and is killed with `taskkill /T /F` (Windows) or the process group
  (POSIX).
- **Config gates**: `clipboard`, `open`, `reveal`, `drives`, `wsl` can each be
  disabled.

`/platform` prints the detected OS, sandbox backend, shell and shell path,
terminal flavour, clipboard integration, and resolved `node`/`git`/`gh`
binaries. The status bar shows `<os> · <backend>` while a session is active.

`pwsh` (PowerShell 7) is detected with an execution probe as well as a filesystem
lookup: Windows Store installs expose `WindowsApps\pwsh.exe` as a symlink into
the ACL-locked `C:\Program Files\WindowsApps`, which `existsSync` cannot see. It
is preferred over Windows PowerShell 5.1 when both exist.

Pure module with tests: `ops.ts` (plans, parsers, formatting).
