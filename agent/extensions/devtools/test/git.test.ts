import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { parseDevtoolsConfig } from "../config.ts";
import { formatGitBranches, formatGitStatus, validateGitPaths, validateRef } from "../git.ts";
import { parseGitStatusPorcelain } from "../parsers.ts";
import type { SandboxRuntime } from "../../shared/sandbox.ts";

function fakeRuntime(workspace: string): SandboxRuntime {
  return {
    config: {
      enabled: true,
      bash: { enabled: true, network: false, extraReadOnly: [], extraWritable: [] },
      files: { enabled: true, extraReadable: [], extraWritable: [], denyPaths: [] },
    },
    policy: {
      readableRoots: [workspace],
      writableRoots: [workspace],
      denyLexical: [join(workspace, "secret.txt")],
      denyCanonical: [],
    },
    workspace,
    home: "/home/test",
    user: "test",
  };
}

test("validateGitPaths rejects escapes, options, pathspec magic and denied files", async () => {
  const dir = await mkdtemp(join(tmpdir(), "devtools-git-test-"));
  try {
    const workspace = join(dir, "repo");
    const outside = join(dir, "outside");
    await mkdir(join(workspace, "src"), { recursive: true });
    await mkdir(outside, { recursive: true });
    await writeFile(join(workspace, "src/a.ts"), "a", "utf8");
    await writeFile(join(workspace, "secret.txt"), "secret", "utf8");
    await symlink(join(outside, "x"), join(workspace, "escape"));
    const runtime = fakeRuntime(workspace);
    assert.deepEqual(await validateGitPaths(["src/a.ts", ".", "@src/a.ts"], { workspace, runtime }), [
      "src/a.ts",
      ".",
      "src/a.ts",
    ]);
    await assert.rejects(() => validateGitPaths(["../outside"], { workspace, runtime }), /outside workspace/);
    await assert.rejects(() => validateGitPaths(["-A"], { workspace, runtime }), /option/);
    await assert.rejects(() => validateGitPaths([":(glob)*"], { workspace, runtime }), /pathspec magic/);
    await assert.rejects(() => validateGitPaths(["secret.txt"], { workspace, runtime }), /denied/);
    await assert.rejects(() => validateGitPaths(["escape"], { workspace, runtime }), /escapes workspace/);
    assert.equal(validateRef("main"), "main");
    assert.equal(validateRef("HEAD~1"), "HEAD~1");
    assert.throws(() => validateRef("-v"), /Invalid git ref/);
    assert.throws(() => validateRef("a b"), /Invalid git ref/);
    assert.throws(() => validateRef("a;b"), /Invalid git ref/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("git status/branch formatting", () => {
  const status = parseGitStatusPorcelain("## main...origin/main [ahead 1]\nM  a.ts\n?? b.ts\n");
  const text = formatGitStatus(status);
  assert.match(text, /Branch: main \(origin\/main, ahead 1\)/);
  assert.match(text, /Staged \(1\):\n  M a\.ts/);
  assert.match(text, /Untracked \(1\):\n  \? b\.ts/);
  assert.match(
    formatGitBranches([{ current: true, name: "main", upstream: "origin/main", commit: "abc", subject: "msg" }]),
    /\* main -> origin\/main abc msg/,
  );
  assert.equal(parseDevtoolsConfig(undefined).review.maxDiffBytes > 1024, true);
});
