import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, readFile, rm, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  checkpointDiff,
  createCheckpoint,
  listCheckpoints,
  rollbackCheckpoint,
  type CheckpointRunner,
} from "../git.ts";

function hostRunner(cwd: string): CheckpointRunner {
  return {
    run: (args, env) => {
      try {
        const stdout = execFileSync("git", args, {
          cwd,
          encoding: "utf8",
          env: { ...process.env, ...(env ?? {}) },
          maxBuffer: 16 * 1024 * 1024,
          stdio: ["ignore", "pipe", "pipe"],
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

test("checkpoint create/list/diff/rollback keeps index, HEAD and branch untouched", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-checkpoint-"));
  const git = hostRunner(dir);
  try {
    await git.run(["init", "-q"]);
    await git.run(["config", "user.name", "Test"]);
    await git.run(["config", "user.email", "test@example.com"]);
    await writeFile(join(dir, "a.txt"), "v1\n", "utf8");
    await git.run(["add", "a.txt"]);
    await git.run(["commit", "-qm", "init"]);
    const headBefore = (await git.run(["rev-parse", "HEAD"])).stdout.trim();
    const branchBefore = (await git.run(["branch", "--show-current"])).stdout.trim();

    await writeFile(join(dir, "a.txt"), "v2\n", "utf8");
    await git.run(["add", "a.txt"]);
    await writeFile(join(dir, "b.txt"), "b\n", "utf8");
    const stagedBefore = (await git.run(["diff", "--cached", "--name-only"])).stdout;

    const info = await createCheckpoint(git, dir, "wt", "test-one");
    assert.match(info.ref, /^refs\/pi\/checkpoints\/wt\//);
    assert.equal((await git.run(["rev-parse", "HEAD"])).stdout.trim(), headBefore, "HEAD untouched");
    assert.equal((await git.run(["diff", "--cached", "--name-only"])).stdout, stagedBefore, "index untouched");
    assert.equal((await git.run(["branch", "--show-current"])).stdout.trim(), branchBefore);

    const list = await listCheckpoints(git, "wt");
    assert.equal(list.length, 1);
    assert.equal(list[0]?.id, info.id);

    await writeFile(join(dir, "a.txt"), "v3\n", "utf8");
    await writeFile(join(dir, "c.txt"), "new\n", "utf8");
    await unlink(join(dir, "b.txt"));
    const diff = await checkpointDiff(git, info.ref);
    assert.match(diff, /a\.txt/);
    assert.match(diff, /c\.txt|b\.txt/);

    const rollback = await rollbackCheckpoint(git, info.ref, dir, { removeUntracked: true });
    assert.equal(rollback.restored, true);
    assert.equal(await readFile(join(dir, "a.txt"), "utf8"), "v2\n");
    assert.equal(await readFile(join(dir, "b.txt"), "utf8"), "b\n");
    await assert.rejects(async () => await readFile(join(dir, "c.txt"), "utf8"));
    assert.ok(rollback.removed.includes("c.txt"));
    assert.equal((await git.run(["rev-parse", "HEAD"])).stdout.trim(), headBefore, "rollback does not rewrite history");
    assert.equal((await git.run(["diff", "--cached", "--name-only"])).stdout, stagedBefore, "rollback keeps the index");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
