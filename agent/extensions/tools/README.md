# tools

Efficient backends for pi's built-in search tools: **ripgrep** for `grep`, **fd**
for `find`, **fzf** for fuzzy path ranking — with pi's own tool as the fallback.

```
grep → rg --json  → context lines, multiline, type filters, case modes, files/count
find → fd (or fd | fzf --filter) → types, extensions, depth, size/mtime, fuzzy query
ls   → eza          → long listing (size+mtime), tree view, git status, gitignore-aware
```

## Architecture (why the code lives in two extensions)

pi refuses two extensions that register the same tool name
(`Tool "grep" conflicts with ...`), and the `sandbox` extension already owns
`grep`/`find` because it path-guards them. So:

- `tools/` ships the pure logic (`grep.ts`, `find.ts`, `registry.ts`,
  `config.ts`, `backends.ts`) plus the `/tools` status command.
- `sandbox/index.ts` calls `grepBackend()` / `findBackend()` first, inside the
  same bubblewrap sandbox as bash, and falls back to
  `createGrepToolDefinition()` / `createFindToolDefinition()` whenever the
  backend returns `null`.

## Fallback rules

| Situation                                          | Result                                                       |
| -------------------------------------------------- | ------------------------------------------------------------ |
| `implementation: "auto"` + binary installed        | external backend                                             |
| `implementation: "auto"` + binary missing          | pi's built-in tool (unchanged)                               |
| `implementation: "builtin"`                        | pi's built-in tool always                                    |
| binary disappears / spawn error / timeout deferral | backend returns `null` → built-in                            |
| path outside the sandbox policy                    | backend returns `null` → built-in path validation rejects it |
| rg exits 2 (bad regex)                             | error surfaced to the model, no silent fallback              |
| rg exits 1 (no matches)                            | "No matches for …"                                           |

`read` is deliberately **not** overridden: pi's read already does line ranges,
size limits and image content blocks, and bat's added value (colour, paging) is
invisible to a model. `bash`, `edit`, `write` stay built-in too.

## Config

`~/.pi/agent/tools.json`:

```json
{
  "enabled": true,
  "grep": {
    "enabled": true,
    "implementation": "auto",
    "maxResults": 200,
    "maxOutputKb": 64,
    "contextLines": 0,
    "respectGitignore": true,
    "timeoutSec": 60
  },
  "find": {
    "enabled": true,
    "implementation": "auto",
    "maxResults": 500,
    "fuzzyEngine": "auto",
    "respectGitignore": true,
    "timeoutSec": 60
  },
  "ls": {
    "enabled": true,
    "implementation": "auto",
    "maxEntries": 200,
    "treeLevel": 2,
    "respectGitignore": true,
    "timeoutSec": 30
  }
}
```

`implementation` is `auto | external | builtin` per tool. `external` requests the
binary even when the probe finds nothing (it may be mounted where the probe
cannot see it); a run-time failure still falls back.

## Tool surface

`grep` accepts everything the built-in does plus:

| Parameter                    | Effect                                                        |
| ---------------------------- | ------------------------------------------------------------- |
| `context`, `before`, `after` | context lines (0–10) around matches                           |
| `multiline`                  | `--multiline --multiline-dotall`: patterns that span lines    |
| `type`                       | ripgrep type filter (`ts`, `py`, `rust`, …)                   |
| `case`                       | `smart` (default), `sensitive`, `insensitive`                 |
| `fixed`                      | literal search instead of regex                               |
| `output`                     | `content` (default), `files` (paths only), `count` (per file) |
| `hidden`, `noIgnore`         | include dotfiles / gitignored files                           |
| `maxResults`, `globs`        | cap and multi-glob                                            |

Output uses ripgrep's own conventions — `path:line:col:text` for matches,
`path-line-text` for context, `--` between files — plus a truncation footer.

`find` accepts `pattern` and `path` like the built-in, plus `query` (fuzzy,
fzf-ranked when available), `type`, `extension`, `maxDepth`, `minSize`,
`changedWithin`, `exclude`, `hidden`, `follow`, `limit`. Paths are NUL-separated
internally, so odd filenames survive.

`ls` accepts `path` plus `all`, `long` (default true), `tree`, `level`,
`gitStatus`, `ignored`, `sort`, `reverse`, `dirsFirst`. The default listing is
eza's long format (`perms size user date name`) with directories first and
gitignored entries hidden; `tree: true` gives a depth-limited tree.

## Platforms

Binary detection goes through `shared/platform.ts` + `shared/runtime.ts`, so the
same config works everywhere:

- **Windows**: `PATH` is split on `;`, `PATHEXT` is expanded (`rg.exe`, `fd.exe`,
  `eza.exe`), and the bundled `agent/bin/rg.exe` / `fd.exe` are searched before
  `PATH`. External backends run through the sandbox's Windows backend.
- **macOS/Linux**: plain `PATH` lookup, same bundled-bin fallback.

## Tests

```bash
cd ~/.pi/agent/extensions/tools && node --test test/*.test.ts
```

43 tests: argv building, `rg --json`/plain parsing, output formatting and caps,
fd argv/NUL parsing, eza argv/listing caps, fuzzy scoring/ranking, shell
quoting, config validation, and backend fallback behaviour with injected
runners.
