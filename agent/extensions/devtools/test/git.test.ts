import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { parseDevtoolsConfig } from "../config.ts";
import {
  buildCheckoutArgs,
  buildCommitCommand,
  buildFetchArgs,
  buildGitHelpArgs,
  buildGitRunArgs,
  buildPullArgs,
  buildPushArgs,
  buildStashArgs,
  buildTagCommand,
  collectUntrackedReview,
  detectDefaultBase,
  formatGitBranches,
  formatGitStatus,
  getChangedFiles,
  parseGitVersion,
  validateGitPaths,
  validateRef,
  type GitContext,
} from "../git.ts";
import { parseGitStatusPorcelain } from "../parsers.ts";
import { DEFAULT_SANDBOX_CONFIG } from "../../sandbox/config.ts";
import type { RunResult, SandboxRuntime } from "../../shared/sandbox.ts";
import { detectCapabilities, detectPlatform } from "../../shared/platform.ts";
import { PermissionStore } from "../../shared/permissions.ts";

function fakeRuntime(workspace: string): SandboxRuntime {
  // Host platform: the paths under test are real host paths.
  const platform = detectPlatform();
  const permissions = new PermissionStore({
    platform: {
      isWindows: platform.isWindows,
      caseInsensitive: platform.caseInsensitive,
      pathSeparator: platform.pathSeparator,
    },
    home: platform.home,
    protectedPaths: [],
    forbiddenRoots: [platform.isWindows ? "C:\\" : "/"],
  });
  permissions.trustFolder(workspace, "write", "session", "prompt");
  return {
    config: {
      ...DEFAULT_SANDBOX_CONFIG,
      bash: { ...DEFAULT_SANDBOX_CONFIG.bash },
      files: { ...DEFAULT_SANDBOX_CONFIG.files, extraReadable: [], extraWritable: [], denyPaths: [] },
      process: { ...DEFAULT_SANDBOX_CONFIG.process },
    },
    policy: {
      readableRoots: [workspace],
      writableRoots: [workspace],
      denyLexical: [join(workspace, "secret.txt")],
      denyCanonical: [],
      permissions,
      platform,
    },
    workspace,
    home: platform.home,
    user: "test",
    platform,
    capabilities: detectCapabilities(
      platform,
      {
        exists: () => false,
        isDirectory: () => false,
        isExecutable: () => false,
      },
      { env: platform.env },
    ),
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
    // A junction works without Developer Mode on Windows; skip the assertion
    // when the OS refuses to create links at all.
    let linked = false;
    try {
      await symlink(outside, join(workspace, "escape"), process.platform === "win32" ? "junction" : "dir");
      linked = true;
    } catch {
      linked = false;
    }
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
    if (linked) {
      await assert.rejects(() => validateGitPaths(["escape"], { workspace, runtime }), /escapes workspace/);
    }
    assert.equal(validateRef("main"), "main");
    assert.equal(validateRef("HEAD~1"), "HEAD~1");
    assert.throws(() => validateRef("-v"), /Invalid git ref/);
    assert.throws(() => validateRef("a b"), /Invalid git ref/);
    assert.throws(() => validateRef("a;b"), /Invalid git ref/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("expanded git command builders validate refs and flags", () => {
  assert.deepEqual(buildCommitCommand({ amend: true }).args, ["commit", "--amend", "--no-edit"]);
  assert.deepEqual(buildCommitCommand({ message: "x", sign: true, skipHooks: true }).args, [
    "commit",
    "-m",
    "x",
    "-S",
    "--no-verify",
  ]);
  assert.deepEqual(buildCommitCommand({ message: "msg", amend: true, sign: false }), {
    argsPrefix: ["-c", "commit.gpgsign=false"],
    args: ["commit", "-m", "msg", "--amend"],
  });
  assert.throws(() => buildCommitCommand({}), /non-empty message/);
  assert.deepEqual(buildFetchArgs({ remote: "origin", prune: true, tags: true }), [
    "fetch",
    "--prune",
    "--tags",
    "origin",
  ]);
  assert.throws(() => buildFetchArgs({ all: true, remote: "origin" }), /cannot combine/);
  assert.deepEqual(buildPullArgs({ remote: "origin", branch: "main", rebase: true, ffOnly: true }), [
    "pull",
    "--rebase",
    "--ff-only",
    "origin",
    "main",
  ]);
  assert.throws(() => buildPullArgs({ branch: "main" }), /requires a remote/);
  assert.deepEqual(buildPushArgs({ remote: "origin", branch: "feature", setUpstream: true, forceWithLease: true }), [
    "push",
    "-u",
    "--force-with-lease",
    "origin",
    "feature",
  ]);
  assert.throws(() => buildPushArgs({ branch: "feature" }), /requires a remote/);
  assert.deepEqual(buildCheckoutArgs({ branch: "feature", create: true, startPoint: "main" }), [
    "checkout",
    "-b",
    "feature",
    "main",
  ]);
  assert.throws(() => buildCheckoutArgs({ branch: "feature", startPoint: "main" }), /requires create/);
  assert.deepEqual(buildTagCommand({ name: "v1.0.0", message: "Release", sign: true, ref: "HEAD" }), {
    argsPrefix: [],
    args: ["tag", "-s", "-m", "Release", "v1.0.0", "HEAD"],
  });
  assert.throws(() => buildTagCommand({ name: "v1", annotated: true }), /require a non-empty message/);
  assert.deepEqual(buildStashArgs({ stashAction: "push", includeUntracked: true, message: "wip" }), [
    "stash",
    "push",
    "-u",
    "-m",
    "wip",
  ]);
  assert.deepEqual(buildStashArgs({ stashAction: "pop", stashRef: "stash@{1}" }), ["stash", "pop", "stash@{1}"]);
  assert.throws(() => buildStashArgs({ stashAction: "drop", stashRef: "--help" }), /Invalid stash ref/);
});

test("git status/branch formatting", () => {
  const status = parseGitStatusPorcelain("## main...origin/main [ahead 1]\nM  a.ts\n?? b.ts\n");
  const text = formatGitStatus(status);
  assert.match(text, /Branch: main \(origin\/main, ahead 1\)/);
  assert.match(text, /Staged \(1\):\n {2}M a\.ts/);
  assert.match(text, /Untracked \(1\):\n {2}\? b\.ts/);
  assert.match(
    formatGitBranches([{ current: true, name: "main", upstream: "origin/main", commit: "abc", subject: "msg" }]),
    /\* main -> origin\/main abc msg/,
  );
  assert.equal(parseDevtoolsConfig(undefined).review.maxDiffBytes > 1024, true);
});

test("git help, run and version helpers avoid man/network dependencies", () => {
  assert.deepEqual(buildGitHelpArgs(), ["help", "-a"]);
  assert.deepEqual(buildGitHelpArgs({ topic: "stash push" }), ["stash", "push", "-h"]);
  assert.deepEqual(buildGitHelpArgs({ topic: "commit" }), ["commit", "-h"]);
  assert.throws(() => buildGitHelpArgs({ topic: "--help" }), /Invalid git help topic/);
  assert.throws(() => buildGitHelpArgs({ topic: "a b c d e" }), /too long/);
  assert.deepEqual(buildGitRunArgs({ command: "rebase", args: ["-i", "main"] }), ["rebase", "-i", "main"]);
  assert.deepEqual(buildGitRunArgs({ args: ["-C", "sub", "status"] }), ["-C", "sub", "status"]);
  assert.deepEqual(buildGitRunArgs({ command: "commit", args: ["-m", ""] }), ["commit", "-m", ""]);
  assert.throws(() => buildGitRunArgs(), /requires a command/);
  assert.throws(() => buildGitRunArgs({ command: "--version" }), /Invalid git command/);
  assert.throws(() => buildGitRunArgs({ command: "status", args: ["bad\narg"] }), /Invalid git argument/);
  assert.equal(parseGitVersion("git version 2.49.0\n"), "2.49.0");
  assert.equal(parseGitVersion("unknown"), null);
});

function runResult(stdout: string, exitCode: number): RunResult {
  return {
    ok: exitCode === 0,
    exitCode,
    signal: null,
    timedOut: false,
    aborted: false,
    durationMs: 1,
    stdout,
    stderr: "",
    combined: stdout,
    truncated: false,
    command: "git",
  };
}

test("collectUntrackedReview filters paths and parses no-index output", async () => {
  const workspace = await mkdtemp(join(tmpdir(), "devtools-review-test-"));
  try {
    const config = parseDevtoolsConfig(undefined);
    const ctx: GitContext = {
      agentDir: workspace,
      workspace,
      runtime: fakeRuntime(workspace),
      config,
    };
    const calls: string[][] = [];
    const runner: typeof import("../git.ts").runGit = (_ctx, args) => {
      calls.push([...args]);
      if (args.includes("--numstat")) {
        const path = args.at(-1) ?? "";
        return Promise.resolve(runResult(`3\t1\t/dev/null => ${path}\n`, 1));
      }
      return Promise.resolve(runResult("diff --git a/new.txt b/new.txt\n+hello\n", 1));
    };
    const result = await collectUntrackedReview(ctx, ["new.txt", "skip.txt"], ["new.txt"], 10_000, runner);
    assert.deepEqual(result.files, [{ path: "new.txt", insertions: 3, deletions: 1, binary: false }]);
    assert.match(result.diff, /\+hello/);
    assert.equal(result.truncated, false);
    assert.equal(calls.length, 2);
    const budgetZero = await collectUntrackedReview(ctx, ["new.txt"], [], 0, runner);
    assert.equal(budgetZero.truncated, true);
    assert.deepEqual(budgetZero.files, []);
  } finally {
    await rm(workspace, { recursive: true, force: true });
  }
});

test("detectDefaultBase prefers upstream, origin/HEAD, then candidates", async () => {
  const workspace = await mkdtemp(join(tmpdir(), "devtools-base-test-"));
  try {
    const ctx: GitContext = {
      agentDir: workspace,
      workspace,
      runtime: fakeRuntime(workspace),
      config: parseDevtoolsConfig(undefined),
    };
    const upstream: typeof import("../git.ts").runGit = (_ctx, args) =>
      Promise.resolve(
        runResult(args.includes("@{upstream}") ? "origin/main\n" : "", args.includes("@{upstream}") ? 0 : 1),
      );
    assert.equal(await detectDefaultBase(ctx, upstream), "origin/main");

    const originHead: typeof import("../git.ts").runGit = (_ctx, args) => {
      if (args[0] === "symbolic-ref") return Promise.resolve(runResult("refs/remotes/origin/HEAD\n", 0));
      return Promise.resolve(runResult("", 1));
    };
    assert.equal(await detectDefaultBase(ctx, originHead), "origin/HEAD");

    const fallback: typeof import("../git.ts").runGit = (_ctx, args) => {
      if (args[0] === "rev-parse" && args.at(-1) === "origin/main") return Promise.resolve(runResult("abc\n", 0));
      return Promise.resolve(runResult("", 1));
    };
    assert.equal(await detectDefaultBase(ctx, fallback), "origin/main");

    const none: typeof import("../git.ts").runGit = () => Promise.resolve(runResult("", 1));
    assert.equal(await detectDefaultBase(ctx, none), undefined);
  } finally {
    await rm(workspace, { recursive: true, force: true });
  }
});

test("getChangedFiles merges tracked and untracked paths", async () => {
  const workspace = await mkdtemp(join(tmpdir(), "devtools-changed-test-"));
  try {
    const config = parseDevtoolsConfig(undefined);
    const ctx: GitContext = {
      agentDir: workspace,
      workspace,
      runtime: fakeRuntime(workspace),
      config,
    };
    const runner: typeof import("../git.ts").runGit = (_ctx, args) => {
      if (args[0] === "rev-parse") return Promise.resolve(runResult("abc\n", 0));
      if (args[0] === "diff") return Promise.resolve(runResult("src/a.ts\0pkg/b.rs\0", 0));
      if (args[0] === "ls-files") return Promise.resolve(runResult("new.txt\0", 0));
      return Promise.resolve(runResult("", 1));
    };
    const changed = await getChangedFiles(ctx, runner);
    assert.deepEqual([...changed].sort(), ["new.txt", "pkg/b.rs", "src/a.ts"]);
  } finally {
    await rm(workspace, { recursive: true, force: true });
  }
});
