# tdd

Harness-enforced 4:1 TDD with deterministic anti-cheat gates.

## Workflow

1. **Red** — `/tdd start <spec>` spawns four isolated test-author sub-agents,
   one per dimension: contract/happy path, edge/boundary, failure/invariant,
   property/fuzz/regression. Each writes only `test/tdd/<slug>-<dimension>.test.ts`
   and sees the spec, public interfaces, and test conventions — not the
   implementation. Every suite is run individually; it must fail on an
   assertion, not a syntax/import/runner error, and cannot pass vacuously.
2. **Lock** — after Red passes, all four test files are SHA-256 locked.
   `tool_call` rejects `write`/`edit`/`strict_edit` and mutating `bash` against
   locked tests (including `sed -i`, `git checkout/restore`, `rm`, moves).
3. **Green** — the primary model implements. After every edit the locked suite
   runs; failures append a compact `<tdd-verification attempt="X/4">` block.
   At the cap the state becomes `failed` and implementation mutations are
   blocked until `/tdd finish` (repair) or `/tdd abort`.
4. **Refactor/finish** — `/tdd finish` re-hashes tests, runs
   typecheck → lint → format → tests, then the anti-cheat git-diff gate. Tests
   must remain byte-identical.

## Commands

- `/tdd start <spec-or-task>`
- `/tdd status`
- `/tdd abort`
- `/tdd finish` (alias `/tdd refactor`)
- `/tdd allow-config-edit` — human-only, one-shot, time-boxed override for
  `tsconfig*`, linter/formatter configs, `package.json`, CI files.

The TUI status line shows `tdd:<phase> <attempt>/<max> L<locked>!<violations>`.

## Anti-cheat rules (added/changed lines only)

Blocks:

- `@ts-ignore`, `@ts-expect-error`, `@ts-nocheck`
- `eslint-disable*`, `biome-ignore`, `oxlint-disable*`, `prettier-ignore`
- `any`, `as unknown as`, non-null assertions, empty `catch {}`
- `.skip`, `.only`, `.todo`, `xdescribe`, `xit`; deleted/weakened assertions
- unauthorized config/CI edits
- shell-written suppressions and locked-test mutations

Legacy lines are never scanned, so unrelated edits are not blocked by existing
code. A violation returns `path:line:col [rule] message` and blocks the tool
before it writes.

## Config (`agent/tdd.json`, optional)

```json
{
  "enabled": true,
  "maxAttempts": 4,
  "redModel": "openrouter/<fast-test-model>",
  "redThinking": "low",
  "redTimeoutSec": 300,
  "redMaxTurns": 20,
  "testCommand": null,
  "typecheckCommand": null,
  "lintCommand": null,
  "formatCommand": null,
  "overrideSeconds": 300,
  "maxOutputLines": 120,
  "maxOutputBytes": 12000
}
```

Commands auto-detect existing repository scripts/configs (package scripts,
local `tsc`/`eslint`/`prettier`, `tsconfig.json`); explicit values win. No
duplicate toolchain configs are created. This repository has no root `test`
script, so TDD falls back to `node --test <files>`.

## Tests

```bash
node --test test/*.test.ts
```

Covers added-line scanning (including unchanged legacy lines), lock hashes and
shell mutations, vacuous/import-failing red suites, the 4-dimension state
machine, and the retry cap.
