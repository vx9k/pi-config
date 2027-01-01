# devtools extension

Five sandbox-aware development tools for pi, using the shared sandbox runtime (`agent/extensions/shared/sandbox.ts`) and the sandbox path policy:

## Tools

### `git`

Structured git operations **inside the bubblewrap sandbox**:

- `status` — branch/upstream/ahead/behind, staged, unstaged, untracked, conflicted
- `diff` (`staged`, `stat`, `path`) — patch output
- `log` (`limit`, `path`) — one-line history
- `show` (`ref`) — commit with stat and patch
- `branches` — branch list with upstream/commit/subject
- `add` / `unstage` (`paths` or `path`) — validated workspace-relative paths
- `commit` (`message`, `all`, `amend`, `noEdit`, `allowEmpty`, `sign`, `skipHooks`) — amend without a message uses `--no-edit`; signing is on by default from git config, `sign: true` adds `-S`, `sign: false` opts out
- `fetch` / `pull` (`remote`, `branch`, `all`, `prune`, `tags`, `rebase`, `ffOnly`)
- `push` (`remote`, `branch`, `setUpstream`, `forceWithLease`, `dryRun`, `tags`)
- `checkout` (`branch`, `ref`, `create`, `startPoint`)
- `tag` (`name`, `message`, `annotated`, `sign`, `ref`)
- `stash` (`stashAction`: push/list/pop/apply/drop/show, `message`, `includeUntracked`, `stashRef`)
- `version` — installed git path/version
- `help` (`topic`, e.g. `stash push`) — `git <topic> -h` (no man page needed); omit `topic` to list commands with `git help -a`
- `run` (`command`, `args[]`) — any git subcommand; omit `command` to pass a full argv including global options such as `-C`

Path validation rejects option-like paths, pathspec magic, `..` escapes, symlink escapes, and sandbox-denied paths. Refs/remotes/tags are validated and passed as argv (no shell). The tool runs in `executionMode: "sequential"`. Network is isolated by default (`git.network: true` opts in; required for fetch/pull/push). SSH-signed commits require `ssh.enabled: true` in `agent/sandbox.json` (exposes `~/.ssh` and forwarded `SSH_AUTH_SOCK` read-only, bypasses system `ssh_config`), or `sign: false` as a deliberate opt-out; hooks run inside the sandbox and may need `network` or `skipHooks`. The generic `run` action delegates to the installed git, so every subcommand (clone/switch/restore/reset/merge/rebase/blame/reflog/worktree/…) works without extension changes; it is non-interactive, applies changes immediately, and uses the same workspace/network policy. Prefer the structured actions for common workflows.

### `gh`

Sandboxed GitHub CLI (`gh`) operations with host auth forwarded only to that invocation:

- `auth_status`, `repo_view`
- `pr_list`, `pr_view`, `pr_diff`, `pr_checks`, `pr_create`, `pr_comment`, `pr_merge`
- `issue_list`, `issue_view`, `issue_create`, `issue_comment`, `issue_close`
- `run_list`, `run_view` (logs)
- `api` (`method`, `endpoint`, `fields`, `headers`) for arbitrary GitHub REST endpoints
- `run` (`command`, `args[]`) for any gh subcommand (argv only, no shell), e.g. `command: "release"`, `args: ["list"]`
- `help` (`topic`, e.g. `release create`) — runs `gh help <topic>` for the installed version
- `version` — installed gh path/version and detected auth source
- `raw` (`args[]`) — compatibility alias for full argv; prefer `run`/`help`

The generic `run`/`help` actions delegate to the installed gh, so new commands and flags work without extension changes. Results are version/command-surface discovery rather than a frozen hand-written map. Use the `version` action (or `/devtools status`) to check availability; typed actions fail with an install hint when gh is absent. `repo_view` for the current repository falls back to `git remote get-url origin` + branch when gh is not installed (reported as `details.fallback: "git"`); other GitHub operations have no git equivalent and fail explicitly.

The tool resolves the host token from `GH_TOKEN`/`GITHUB_TOKEN` or `gh auth token` and passes it only as `GH_TOKEN` to the sandboxed gh process (never prints/stores it). With an injected token only the host `config.yml` is mounted read-only (not `hosts.yml`, avoiding bogus keyring-account errors in `auth status`). Output is non-interactive (`GH_PROMPT_DISABLED=1`, `GH_PAGER=cat`). GitHub network access is controlled by `gh.network` (default false; enabled in this config).

### `checks`

Discover and run project checks in the sandbox:

- `action: "list"` — auto-detected checks plus configured commands
- `action: "run"` (`name`, `names`, `concurrency`, `changed`, `timeoutSec`) — run selected checks sequentially by default; `concurrency` (1-8) enables bounded parallel runs for independent checks and streams progress/output tails; `changed: true` runs only checks whose package `cwd` contains changed/untracked files, and discovered checks are marked `[missing]` when their first executable is not on `PATH`
- Auto-detection: `package.json` scripts (`typecheck`, `type-check`, `lint`, `test`, `build`, `check`, and `name:*` variants) with npm/pnpm/yarn/bun detection, including nested monorepo packages (path-scoped ids such as `packages/app:pnpm:test` and `cwd`); `Cargo.toml` (`cargo check`, `cargo test`, `cargo clippy`, `cargo fmt --check`); Go (`go test ./...`, `go vet ./...`); Swift (`swift test`); Maven/Gradle; Zig (`zig build`, `zig build test`, `zig fmt --check`); CMake (`cmake -S . -B build -DCMAKE_EXPORT_COMPILE_COMMANDS=ON && cmake --build build --parallel`, plus CTest); Meson (`meson setup builddir && meson compile -C builddir`, plus tests); standalone Ninja (`ninja`); Makefile `all:`, `test:` and `check:` targets; Ruby (`bundle exec rspec`/`rake test`); Python `pytest` when configured/tests exist; `flake.nix` (`nix flake check`); `pi-extensions-ci` in this repo.
- Monorepo scanning walks up to 4 levels / 50 `package.json` files and skips `node_modules`, build outputs, caches and vendored trees.
- Each run captures exit code, timeout/abort state, duration, output (truncated), and pass/fail summary. Timeouts/aborts terminate gracefully (SIGTERM -> grace -> SIGKILL) and, when available, kill the whole systemd scope cgroup.
- This repo configures `pi-extensions-ci` under `checks.commands` (non-diagnostic, 300s timeout) so `checks list` is never empty and `checks run name=pi-extensions-ci` validates every extension.

### `diagnostics`

Project diagnostics aggregator:

- collects diagnostics from the `lsp` extension when available (`lsp` tool nested call, `includeLsp`)
- runs diagnostic checks (`typecheck`/`lint`/`check` kinds, `diagnostic: true`) in the sandbox and parses compiler/linter output into structured diagnostics
- automatically recognizes JSON diagnostics, SARIF, ESLint JSON, LSP `Diagnostic[]`, Ruff/golangci-lint JSON, and text formats including TypeScript/dotnet, Rust/cargo, clang/gcc, pyright, mypy, flake8/ruff, Go, PHPStan/Psalm, Stylelint and common LSP-style lines
- `diagnostics.patterns` adds line-based regex parsers (named groups `file`, `line`, `column`, `severity`, `message`, `code`) for new tools without code changes; invalid patterns are ignored
- filters by `path`, deduplicates, sorts by file/line/column/severity, and reports severity totals, check summaries + any LSP error

### `review`

Code review/diff helper:

- `action: "diff"` — summary + patch for working tree, staged (`staged: true`), or branch range (`base`; use `base: "auto"` to resolve upstream, `origin/HEAD`, `origin/main`, or `main`/`master`)
- `action: "review"` — adds risk analysis: added-line secret patterns (private keys, API tokens), sensitive filenames (`.env`, keys, credential/secret files), large changes, lockfiles, and tests touched
- includes untracked files from `git status` in working-tree diffs (via `git diff --no-index`, size-capped) and works in repositories without commits by diffing against the empty tree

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
  "gh": {
    "enabled": true,
    "network": false,
    "timeoutSec": 60,
    "configDir": "~/.config/gh",
    "tokenFromHost": true,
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
      "fmt": { "command": "prettier --check .", "kind": "lint", "diagnostic": true },
      "pi-extensions-ci": {
        "command": "agent/bin/pi-extensions-ci",
        "kind": "test",
        "diagnostic": false,
        "timeoutSec": 300
      }
    }
  },
  "diagnostics": {
    "enabled": true,
    "includeLsp": true,
    "includeChecks": true,
    "maxItems": 250,
    "patterns": [
      {
        "name": "my-linter",
        "pattern": "^(?<file>\\S+):(?<line>\\d+):(?<column>\\d+): (?<message>.+)$",
        "severity": "warning"
      }
    ]
  },
  "review": { "enabled": true, "maxDiffBytes": 40960 }
}
```

Command paths expand `~`, `$VAR`, and `${VAR}`. Environment in `env` is merged into the safe sandbox environment; host secrets are never inherited automatically. Use the `/devtools` command for a status summary.

## Platforms

- `git`/`gh` are resolved with `PATH` + `PATHEXT`; Windows `.cmd` shims are run
  through `cmd.exe /d /s /c` (Node refuses to spawn them directly).
- `checks` runs through the sandbox's shell: Git Bash/pwsh on Windows, bash on
  POSIX. Auto-detection picks `python -m pytest` on Windows and `python3 -m
pytest` elsewhere, and adds `dotnet build`/`dotnet test` for `.sln`/`.csproj`
  plus `Invoke-Pester` for `*.Tests.ps1` on Windows.
- Timeouts/aborts kill the process tree (`taskkill /T /F` on Windows).

## Tests

```bash
cd agent/extensions/devtools && node --test test/*.test.ts
```
