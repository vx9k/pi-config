# LSP extension

Sandboxed language-server tooling for pi, built as a token-efficient semantic
engine rather than a raw LSP proxy. A single compact `lsp` tool exposes
diagnostics, hover, definition, references, document/workspace symbols, call
hierarchy, rename (dry-run or apply), code actions, formatting, completion,
inlay hints, signature help, logs and server status. One tool keeps the
declaration (and therefore the provider prompt cache) stable; every requested
`lsp_*` capability is an action instead of a separate schema.

## Supported languages (auto-detected presets)

| Language | Files                                   | Default server                                            | Markers                                                                                                                            |
| -------- | --------------------------------------- | --------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| C/C++    | `.c .h .cc .cpp .cxx .hh .hpp .hxx`     | `clangd`                                                  | `compile_commands.json`, `.clangd`, `CMakeLists.txt`, `CMakePresets.json`, `meson.build`, `build.ninja`, `Makefile`, `GNUmakefile` |
| Rust     | `.rs`                                   | `rust-analyzer`                                           | `Cargo.toml`                                                                                                                       |
| Zig      | `.zig .zon`                             | `zls`                                                     | `build.zig`, `build.zig.zon`, `.zls.json`                                                                                          |
| Python   | `.py .pyi`                              | `pyright-langserver` (fallback `basedpyright-langserver`) | `pyproject.toml`, `pyrightconfig.json`, `setup.py`, `setup.cfg`, `requirements.txt`                                                |
| JS/TS    | `.ts .tsx .mts .cts .js .jsx .mjs .cjs` | `typescript-language-server`                              | `package.json`, `tsconfig.json`, `jsconfig.json`, `deno.json`                                                                      |
| CSS      | `.css .scss .less`                      | `vscode-css-language-server`                              | `package.json`                                                                                                                     |
| HTML     | `.html .htm`                            | `vscode-html-language-server`                             | `package.json`                                                                                                                     |
| Markdown | `.md .markdown`                         | `marksman`                                                | `.marksman.toml`, `.obsidian`                                                                                                      |
| Bash     | `.sh .bash .zsh`                        | `bash-language-server`                                    | `.shellcheckrc`, `shellcheck.json`                                                                                                 |
| Nix      | `.nix`                                  | `nixd` (fallback `nil`)                                   | `flake.nix`, `default.nix`, `shell.nix`                                                                                            |

The workspace root for a file is the nearest ancestor containing one of the
server's markers or `.git` (falling back to the workspace). Servers are selected
by extension and spawned lazily on first use. Install the binaries you need via
your platform package manager (Rust: `rustup component add rust-analyzer`; most
JS servers: npm; clangd ships with LLVM/clang-tools).

| Preset          | Install hint                                                                                 |
| --------------- | -------------------------------------------------------------------------------------------- |
| `clangd`        | `clangd` (LLVM / clang-tools)                                                                |
| `rust-analyzer` | `rustup component add rust-analyzer`                                                         |
| `zig`           | install `zig` and `zls` (`pacman -S zig zls`, `apt install zig zls`, `brew install zig zls`) |
| `python`        | `npm install -g pyright`                                                                     |
| `typescript`    | `npm install -g typescript typescript-language-server`                                       |
| `css` / `html`  | `npm install -g vscode-langservers-extracted`                                                |
| `markdown`      | `marksman` (or `cargo install marksman`)                                                     |
| `bash`          | `npm install -g bash-language-server`                                                        |
| `nix`           | `nixd` (fallback `nil`)                                                                      |

`lsp status` and `/lsp status` show missing presets with their install hint.
Missing servers are only needed for files of that language.

## Tool

```text
lsp action=status
lsp action=logs [server=typescript]
lsp action=diagnostics [path=src/main.ts]
lsp action=hover path=src/main.ts line=12 character=5
lsp action=definition|references path=src/main.ts line=12 character=5
lsp action=document_symbols path=src/main.ts
lsp action=workspace_symbols query=parse [server=typescript]
lsp action=call_hierarchy path=src/main.ts line=12 character=5 [direction=incoming|outgoing]
lsp action=rename path=src/main.ts line=12 character=5 newName=parseFile [apply=false]
lsp action=code_actions path=src/main.ts line=12 character=5
lsp action=format path=src/main.ts [apply=false]
lsp action=completion path=src/main.ts line=12 character=5
lsp action=inlay_hints path=src/main.rs
lsp action=signature_help path=src/main.rs line=12 character=5
lsp action=restart [server=typescript]
```

`line`/`character` are 1-based (defaults 1). Paths are resolved inside the
workspace and passed through the sandbox path policy (denied credential paths
are blocked). `rename` validates every target before writing and applies with
`withFileMutationQueue`; `apply=false` previews the affected files and lines.
`format apply=false` previews.

## Diagnostics model

- **Push and pull.** `textDocument/publishDiagnostics` is always handled; when a
  server advertises `diagnosticProvider`, `textDocument/diagnostic` is used
  instead (including `relatedDocuments` and `resultId`). A server that rejects
  pull degrades to push without failing the request.
- **Debounce.** Edits schedule a coalesced background pull
  (`diagnosticsDebounceMs`, default 300 ms); explicit `lsp diagnostics` requests
  are immediate and share one in-flight request per document.
- **Dedupe + rank.** Entries are deduplicated by file/range/code/severity/message
  and ranked edited-files-first, then `error → warning → info → hint`, then
  path/line/column. Output is `path:line:col [code] message` with a
  `… showing X of Y` marker and severity counts — never raw LSP JSON.
- **Document lifecycle.** `didOpen` is sent once per open document;
  `didChange` carries a monotonically increasing `version`; edits also send
  `didSave`; `didClose` clears cached diagnostics. Late publish notifications
  for an older version are ignored.
- **Post-edit feedback.** After an agent `write`/`edit`, the extension compares
  the diagnostics before and after the edit and appends a compact
  `<lsp-diagnostics>` block with only the newly introduced errors/warnings to
  the tool result, so the model can self-correct immediately.
  `diagnosticsOnEdit` controls this: `running` (default; only servers already
  running), `always` (starts a server if needed) or `off`.

## Server lifecycle

- Lazy start per language/root; crash detection with bounded auto-restart
  (`autoRestart`, `maxRestartsPerMinute`) on transport failures.
- Idle shutdown after `idleShutdownMs` (default 5 min, `0` disables). The next
  tool call starts a fresh server.
- `stderr` is kept in a bounded ring buffer and exposed through
  `lsp action=logs` / `/lsp logs [server]`.
- Strict `Content-Length` framing; server-initiated edits are rejected; rename
  and format edits are applied locally after path validation.

## Commands

`/lsp [status|reload|restart [server]|diagnostics [path]|logs [server]]`

## Config (`agent/lsp.json`)

All fields are optional; presets and per-server overrides merge over defaults.

```json
{
  "enabled": true,
  "timeoutSec": 20,
  "diagnosticsWaitMs": 1200,
  "pullDiagnostics": true,
  "diagnosticsDebounceMs": 300,
  "diagnosticsOnEdit": "running",
  "autoRestart": true,
  "maxRestartsPerMinute": 2,
  "idleShutdownMs": 300000,
  "maxDiagnostics": 200,
  "maxReferences": 200,
  "maxSymbols": 200,
  "maxCallItems": 100,
  "logLines": 200,
  "servers": {
    "typescript": {
      "args": ["--stdio"],
      "sandbox": true,
      "network": false,
      "initializationOptions": {}
    }
  }
}
```

Per server: `language`, `extensions`, `markers`, `command`,
`fallbackCommands`, `args`, `enabled`, `network`, `sandbox`, `env`,
`extraReadOnly`, `extraWritable`, `initializationOptions`.

The clangd preset runs with background indexing, `--clang-tidy`, `.clangd`
config, all-scope/detailed completions, IWYU header insertion, argument
placeholders and an in-memory PCH cache. CMake/Meson build directories with
`compile_commands.json` are detected automatically; a root-level file or an
explicit `--compile-commands-dir` wins.

## Sandbox and security

Each language server runs inside `bwrap` via the shared sandbox runtime unless
explicitly configured with `sandbox: false`:

- network isolated by default (`network: true` opts in)
- minimal read-only root, private `$HOME`/tmp, cleared environment, no
  capabilities, `--disable-userns`
- workspace mounted at its real path; configured `extraReadOnly`/`extraWritable`
  allow caches/registries (Rust mounts `~/.cargo`/`~/.rustup`, Zig mounts
  `~/.local/bin`; their `bin` dirs are prepended to `PATH`)
- sensitive paths inside mounted roots are masked
- only file URIs inside the workspace are accepted; server-initiated edits are
  rejected (`workspace/applyEdit` returns not applied)
- graceful shutdown (`shutdown`/`exit`, then SIGTERM → grace → SIGKILL), with
  systemd user scopes when available
