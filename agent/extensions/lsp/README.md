# LSP extension

Sandboxed language-server tooling for pi. A single compact `lsp` tool exposes diagnostics, hover, definition, references, document/workspace symbols, rename, code actions, formatting, completion, inlay hints and signature help for the workspace.

## Supported languages (auto-detected presets)

| Language | Files | Default server | Markers |
|---|---|---|---|
| C/C++ | `.c .h .cc .cpp .cxx .hh .hpp .hxx` | `clangd` | `compile_commands.json`, `.clangd`, `CMakeLists.txt`, `CMakePresets.json`, `meson.build`, `build.ninja`, `Makefile`, `GNUmakefile` |
| Rust | `.rs` | `rust-analyzer` | `Cargo.toml` |
| Zig | `.zig .zon` | `zls` | `build.zig`, `build.zig.zon`, `.zls.json` |
| Python | `.py .pyi` | `pyright-langserver` (fallback `basedpyright-langserver`) | `pyproject.toml`, `pyrightconfig.json`, `setup.py`, `setup.cfg`, `requirements.txt` |
| JS/TS | `.ts .tsx .mts .cts .js .jsx .mjs .cjs` | `typescript-language-server` | `package.json`, `tsconfig.json`, `jsconfig.json`, `deno.json` |
| CSS | `.css .scss .less` | `vscode-css-language-server` | `package.json` |
| HTML | `.html .htm` | `vscode-html-language-server` | `package.json` |
| Markdown | `.md .markdown` | `marksman` | `.marksman.toml`, `.obsidian` |
| Bash | `.sh .bash .zsh` | `bash-language-server` | `.shellcheckrc` |
| Nix | `.nix` | `nixd` (fallback `nil`) | `flake.nix`, `default.nix`, `shell.nix` |

Servers are selected by file extension; the project root is the nearest ancestor containing one of the preset markers (falling back to the workspace). Install the server binaries you need through your platform's package manager (Rust uses `rustup`, several JS servers use `npm`, and clangd ships with LLVM/clang-tools).

The clangd preset runs with background indexing, `--clang-tidy`, `.clangd`
project config, all-scope/detailed completions, IWYU header insertion, argument
placeholders and an in-memory PCH cache. CMake and Meson normally write
`compile_commands.json` into `build/` or `builddir/`; the extension detects that
file (or the build markers) and passes `--compile-commands-dir`, so clangd works
without a symlink in the source tree. A root-level `compile_commands.json` or an
explicit `--compile-commands-dir` in `agent/lsp.json` takes precedence.

| Preset | Install hint |
|---|---|
| `clangd` | `clangd` (LLVM / clang-tools) |
| `rust-analyzer` | `rustup component add rust-analyzer` |
| `zig` | install `zig` and `zls` (`pacman -S zig zls`, `apt install zig zls`, `brew install zig zls`) |
| `python` | `npm install -g pyright` |
| `typescript` | `npm install -g typescript typescript-language-server` |
| `css` / `html` | `npm install -g vscode-langservers-extracted` |
| `markdown` | `marksman` (or `cargo install marksman`) |
| `bash` | `npm install -g bash-language-server` |
| `nix` | `nixd` (fallback `nil`) |

`lsp status` and `/lsp` show which ones are available and print the install
hint for missing presets. Missing servers are only started/needed when a file
of that language is requested.

## Tool

```text
lsp action=status
lsp action=diagnostics path=src/main.ts
lsp action=hover path=src/main.ts line=12 character=5
lsp action=definition|references path=src/main.ts line=12 character=5
lsp action=document_symbols path=src/main.ts
lsp action=workspace_symbols query=parse [server=typescript]
lsp action=rename path=src/main.ts line=12 character=5 newName=parseFile
lsp action=code_actions path=src/main.ts line=12 character=5
lsp action=format path=src/main.ts [apply=true]
lsp action=completion path=src/main.ts line=12 character=5
lsp action=inlay_hints path=src/main.rs
lsp action=signature_help path=src/main.rs line=12 character=5
lsp action=restart [server=typescript]
```

`line` and `character` are 1-based (defaults 1). Paths are resolved inside the workspace and passed through the sandbox path policy (denied credential paths are blocked). `rename` validates all target paths and applies edits only inside the workspace using `withFileMutationQueue`; `format` applies edits only after the same validation (use `apply=false` to preview).

Command: `/lsp [status|reload|restart [server]]`.

## Sandbox and security

Each language server runs inside `bwrap` via the shared sandbox runtime unless explicitly configured with `sandbox: false`:

- network isolated by default (`network: true` per server opts in)
- minimal read-only root, private `$HOME`/tmp, cleared environment (`buildSafeEnv`), no capabilities, `--disable-userns`
- workspace mounted at its real path; configured `extraReadOnly`/`extraWritable` allow caches/registries (the Rust preset mounts `~/.cargo` and `~/.rustup` read-only for rustup toolchains, Zig mounts `~/.local/bin`; their `bin` directories are prepended to `PATH`)
- sensitive paths inside mounted roots (sandbox `files.denyPaths`) masked
- protocol client only supports file URIs inside the workspace; server-initiated edits are rejected (`workspace/applyEdit` returns not applied); rename/format edits are applied locally after path validation
- server stderr is captured; shutdown sends `shutdown`/`exit`, waits briefly, then terminates gracefully (SIGTERM -> grace -> SIGKILL) via the shared process supervisor; active servers are also cleaned up on `session_shutdown`/`/reload` and process exit. When the sandbox `process.backend` resolves to `systemd`, each server runs in its own transient user scope cgroup with the configured limits.

## Config

`agent/lsp.json` (optional; defaults used if missing):

```json
{
  "enabled": true,
  "autoDiscover": true,
  "timeoutSec": 20,
  "diagnosticsWaitMs": 1200,
  "servers": {
    "python": {
      "command": "basedpyright-langserver",
      "args": ["--stdio"]
    },
    "nix": {
      "extraReadOnly": ["/nix/var/nix/profiles"],
      "env": {}
    },
    "my-lang": {
      "language": "mylang",
      "extensions": [".myl"],
      "markers": ["myl.toml"],
      "command": "myl-lsp",
      "args": ["--stdio"],
      "sandbox": true,
      "network": false,
      "initializationOptions": {}
    }
  }
}
```

Entries under `servers` override preset fields by id or add new servers. Path fields (`extraReadOnly`, `extraWritable`) support `~`, `$VAR`, and `${VAR}` expansion. Set `enabled: false` to disable the extension or an individual server; `sandbox: true` is the default and recommended.

## Platforms

- Server commands are resolved with `PATH` + `PATHEXT`, so Windows finds
  `typescript-language-server.cmd`, `pyright-langserver.cmd`, and friends; the
  `.cmd` shim is launched through `cmd.exe`.
- Install hints are platform-aware: Nix on Linux, Homebrew/rustup/npm on macOS,
  winget/scoop/rustup/npm on Windows.
- Servers still run through the shared sandbox backend (bubblewrap/Seatbelt/
  Windows policy or WSL), and shutdown kills the process tree per platform.

## Tests

```bash
cd agent/extensions/lsp && node --test test/*.test.ts
```

Tests include a mock LSP server exercising framing, diagnostics, hover/definition/references, symbols, rename, formatting, completion and code actions over real stdio without requiring any installed language server.
