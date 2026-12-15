# devtools extension

Four sandbox-aware development tools for pi, using the shared sandbox runtime (`agent/extensions/shared/sandbox.ts`) and the sandbox path policy:

## Tools

### `git`
Structured git operations **inside the bubblewrap sandbox**:

- `status` — branch/upstream/ahead/behind, staged, unstaged, untracked, conflicted
- `diff` (`staged`, `stat`, `path`) — patch output
- `log` (`limit`, `path`) — one-line history
- `show` (`ref`) — commit with stat and patch
- `branches` — branch list with upstream/commit/subject
- `add` / `unstage` (`paths` or `path`) — validated workspace-relative paths
- `commit` (`message`, `all`, `amend`, `sign`, `skipHooks`)

Path validation rejects option-like paths, pathspec magic, `..` escapes, symlink escapes, and sandbox-denied paths. The tool runs in `executionMode: "sequential"`. Network is isolated by default (`git.network: true` opts in). Signed commits need the SSH key/agent mounted or `sign: false` (deliberate opt-out); hooks run inside the sandbox and may need `network` or `skipHooks`.

### `checks`
Discover and run project checks in the sandbox:

- `action: "list"` — auto-detected checks plus configured commands
- `action: "run"` (`name`, `names`, `timeoutSec`) — run selected checks sequentially
- Auto-detection: `package.json` scripts (`typecheck`, `type-check`, `lint`, `test`, `build`, `check`, and `name:*` variants) with npm/pnpm/yarn/bun detection; `Cargo.toml` (`cargo check`, `cargo test`, `cargo clippy`); Python `pytest` when configured/tests exist; `flake.nix` (`nix flake check`); `Makefile` with a `check:` target.
- Each run captures exit code, timeout/abort state, duration, output (truncated), and pass/fail summary.

### `diagnostics`
Project diagnostics aggregator:

- collects diagnostics from the `lsp` extension when available (`lsp` tool nested call, `includeLsp`)
- runs diagnostic checks (`typecheck`/`lint`/`check` kinds, `diagnostic: true`) in the sandbox and parses compiler/linter output into structured diagnostics
- parsers support TypeScript, Rust/cargo, clang/gcc, pyright, mypy, flake8/ruff, common LSP-style lines, and eslint compact output
- filters by `path`, deduplicates, sorts by file/line/column/severity, and reports check summaries + any LSP error

### `review`
Code review/diff helper:

- `action: "diff"` — summary + patch for working tree, staged (`staged: true`), or branch range (`base`)
- `action: "review"` — adds risk analysis: added-line secret patterns (private keys, API tokens), sensitive filenames (`.env`, keys, credential/secret files), large changes, lockfiles, and tests touched
- includes untracked files from `git status` for working-tree reviews

## Config

`agent/devtools.json` (optional; defaults used if missing):

```json
{
  "enabled": true,
  "git": {
    "enabled": true,
    "network": false,
    "timeoutSec": 60,
    "extraReadOnly": [],
    "extraWritable": [],
    "env": {}
  },
  "checks": {
    "enabled": true,
    "auto": true,
    "network": false,
    "timeoutSec": 180,
    "extraReadOnly": [],
    "extraWritable": [],
    "env": {},
    "commands": {
      "fmt": { "command": "prettier --check .", "kind": "lint", "diagnostic": true }
    }
  },
  "diagnostics": {
    "enabled": true,
    "includeLsp": true,
    "includeChecks": true,
    "maxItems": 250
  },
  "review": { "enabled": true, "maxDiffBytes": 40960 }
}
```

Command paths expand `~`, `$VAR`, and `${VAR}`. Environment in `env` is merged into the safe sandbox environment; host secrets are never inherited automatically. Use the `/devtools` command for a status summary.

## Tests

```bash
cd agent/extensions/devtools && node --test test/*.test.ts
```
