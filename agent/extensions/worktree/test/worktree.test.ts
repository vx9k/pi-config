import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createWorktree, diffWorktree, listWorktrees, removeWorktree, type WorktreeRunner } from "../git.ts";
import { branchName, parseWorktreeList, validateWorktreeName, worktreePath } from "../ops.ts";

function hostRunner(cwd: string): WorktreeRunner {
  return {
    run: (args) => {
      try {
        const stdout = execFileSync("git", args, {
          cwd,
          encoding: "utf8",
          stdio: ["ignore", "pipe", "pipe"],
          maxBuffer: 16 * 1024 * 1024,
        });
        return Promise.resolve({ ok: true, stdout, stderr: "", exitCode: 0 });
      } catch (err) {
        const error = err as { stdout?: string; stderr?: string; status?: number };
        return Promise.resolve({
          ok: false,
          stdout: error.stdout ?? "",
          stderr: error.stderr ?? "",
          exitCode: error.status ?? 1,
        });
      }
    },
  };
}

test("pure helpers validate names and parse porcelain output", () => {
  assert.equal(validateWorktreeName("feature-1"), "feature-1");
  assert.throws(() => validateWorktreeName("../escape"));
  assert.throws(() => validateWorktreeName("bad name"));
  assert.equal(branchName("pi/", "x"), "pi/x");
  assert.equal(worktreePath("/work", ".pi/worktrees", "a"), "/work/.pi/worktrees/a");
  const parsed = parseWorktreeList(
    [
      "worktree /work",
      "HEAD 1111111111111111111111111111111111111111",
      "branch refs/heads/main",
      "",
      "worktree /work/.pi/worktrees/a",
      "HEAD 2222222222222222222222222222222222222222",
      "branch refs/heads/pi/a",
      "",
    ].join("\n"),
  );
  assert.equal(parsed.length, 2);
  assert.equal(parsed[1]?.branch, "pi/a");
});

test("create/list/diff/remove keeps the primary checkout untouched", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-worktree-"));
  const git = hostRunner(dir);
  try {
    await git.run(["init", "-q"]);
    await git.run(["config", "user.name", "Test"]);
    await git.run(["config", "user.email", "test@example.com"]);
    await writeFile(join(dir, "main.txt"), "main\n", "utf8");
    await git.run(["add", "main.txt"]);
    await git.run(["commit", "-qm", "init"]);
    const headBefore = (await git.run(["rev-parse", "HEAD"])).stdout.trim();
    const branchBefore = (await git.run(["branch", "--show-current"])).stdout.trim();

    const created = await createWorktree({
      runner: git,
      workspace: dir,
      directory: ".pi/worktrees",
      prefix: "pi/",
      name: "feature",
    });
    assert.equal(created.branch, "pi/feature");
    assert.equal(await readFile(join(created.path, "main.txt"), "utf8"), "main\n");
    assert.equal((await git.run(["rev-parse", "HEAD"])).stdout.trim(), headBefore, "primary HEAD untouched");
    assert.equal((await git.run(["branch", "--show-current"])).stdout.trim(), branchBefore);

    const list = await listWorktrees(git, "pi/");
    assert.equal(list.length, 2);
    assert.equal(list.find((entry) => entry.ours)?.name, "feature");
    assert.equal(list.find((entry) => entry.ours)?.path, created.path);

    await writeFile(join(created.path, "feature.txt"), "work\n", "utf8");
    const diff = await diffWorktree(git, created.path);
    assert.equal(diff.dirty, true);
    assert.match(diff.text, /feature\.txt/);

    await assert.rejects(
      async () =>
        await removeWorktree({ runner: git, workspace: dir, prefix: "pi/", name: "feature" }),
      /uncommitted changes/,
    );
    const removed = await removeWorktree({
      runner: git,
      workspace: dir,
      prefix: "pi/",
      name: "feature",
      force: true,
    });
    assert.equal(removed.removed, true);
    await assert.rejects(async () => await readFile(join(created.path, "main.txt"), "utf8"));
    assert.equal((await git.run(["rev-parse", "HEAD"])).stdout.trim(), headBefore);
    assert.equal((await git.run(["branch", "--show-current"])).stdout.trim(), branchBefore);
    assert.equal((await git.run(["rev-parse", "--verify", "refs/heads/pi/feature"])).ok, true);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
