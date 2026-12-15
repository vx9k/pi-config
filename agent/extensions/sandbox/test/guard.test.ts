import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  createPathPolicy,
  expandHomeAndEnv,
  expandTilde,
  isInside,
  resolveReadPath,
  resolveWritableDir,
  resolveWritePath,
} from "../guard.ts";

async function withTemp(fn: (dir: string) => Promise<void>) {
  const dir = await mkdtemp(join(tmpdir(), "sandbox-guard-test-"));
  try {
    await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

test("expandTilde and isInside basics", () => {
  assert.equal(expandTilde("~/x", "/home/vx"), "/home/vx/x");
  assert.equal(expandTilde("~", "/home/vx"), "/home/vx");
  assert.equal(expandTilde("/tmp/x", "/home/vx"), "/tmp/x");
  assert.equal(
    expandHomeAndEnv("$XDG_RUNTIME_DIR/ssh.sock", "/home/alice", { XDG_RUNTIME_DIR: "/run/user/1001" }),
    "/run/user/1001/ssh.sock",
  );
  assert.equal(expandHomeAndEnv("~/x", "/home/alice", {}), "/home/alice/x");
  assert.equal(expandHomeAndEnv("$MISSING/x", "/home/alice", {}), "$MISSING/x");
  assert.equal(isInside("/a/b", "/a"), true);
  assert.equal(isInside("/ab", "/a"), false);
  assert.equal(isInside("/a", "/a"), true);
});

test("path policy allows workspace, blocks outside and denied paths", async () => {
  await withTemp(async (dir) => {
    const workspace = join(dir, "workspace");
    const outside = join(dir, "outside");
    const home = join(dir, "home");
    await mkdir(workspace, { recursive: true });
    await mkdir(outside, { recursive: true });
    await mkdir(join(home, ".pi/agent/sessions"), { recursive: true });
    await writeFile(join(workspace, "ok.txt"), "ok", "utf8");
    await writeFile(join(outside, "secret.txt"), "no", "utf8");
    await writeFile(join(home, ".pi/agent/auth.json"), "key", "utf8");

    const policy = await createPathPolicy({
      workspace,
      home,
      extraReadable: [outside],
      extraWritable: [],
      denyPaths: ["~/.pi/agent/auth.json", "~/.pi/agent/sessions"],
    });

    assert.equal(await resolveReadPath(join(workspace, "ok.txt"), policy), join(workspace, "ok.txt"));
    assert.equal(await resolveReadPath(join(outside, "secret.txt"), policy), join(outside, "secret.txt"));
    await assert.rejects(() => resolveReadPath("/etc/passwd", policy), /Sandbox: read blocked/);
    await assert.rejects(() => resolveReadPath(join(home, ".pi/agent/auth.json"), policy), /Sandbox: read blocked/);

    assert.equal(await resolveWritePath(join(workspace, "new/dir/file.txt"), policy), join(workspace, "new/dir/file.txt"));
    await assert.rejects(
      () => resolveWritePath(join(outside, "new.txt"), policy),
      /Sandbox: write blocked/,
    );
    await assert.rejects(
      () => resolveWritePath(join(workspace, "..", "outside", "new.txt"), policy),
      /Sandbox: write blocked/,
    );
    assert.equal(await resolveWritableDir(join(workspace, "a/b"), policy), join(workspace, "a/b"));
  });
});

test("symlink escapes are blocked for read, write and mkdir", async () => {
  await withTemp(async (dir) => {
    const workspace = join(dir, "workspace");
    const outside = join(dir, "outside");
    await mkdir(workspace, { recursive: true });
    await mkdir(outside, { recursive: true });
    await writeFile(join(outside, "secret.txt"), "no", "utf8");
    await symlink(outside, join(workspace, "escape"));
    await symlink(join(outside, "secret.txt"), join(workspace, "escape-file"));
    await symlink(join(outside, "missing.txt"), join(workspace, "dangling"));

    const policy = await createPathPolicy({
      workspace,
      home: dir,
      extraReadable: [],
      extraWritable: [],
      denyPaths: [],
    });

    await assert.rejects(() => resolveReadPath(join(workspace, "escape/secret.txt"), policy), /blocked/);
    await assert.rejects(() => resolveReadPath(join(workspace, "escape-file"), policy), /blocked/);
    await assert.rejects(() => resolveWritePath(join(workspace, "escape/new.txt"), policy), /blocked/);
    await assert.rejects(() => resolveWritePath(join(workspace, "dangling"), policy), /blocked/);
    await assert.rejects(() => resolveWritableDir(join(workspace, "escape", "sub"), policy), /blocked/);
  });
});

test("deny path inside workspace is blocked even for writes/reads", async () => {
  await withTemp(async (dir) => {
    const workspace = join(dir, "workspace");
    await mkdir(workspace, { recursive: true });
    await writeFile(join(workspace, "auth.json"), "secret", "utf8");
    const policy = await createPathPolicy({
      workspace,
      home: dir,
      extraReadable: [],
      extraWritable: [],
      denyPaths: [join(workspace, "auth.json")],
    });
    await assert.rejects(() => resolveReadPath(join(workspace, "auth.json"), policy), /blocked/);
    await assert.rejects(() => resolveWritePath(join(workspace, "auth.json"), policy), /blocked/);
    // Sanity: normal file still readable.
    await writeFile(join(workspace, "normal.txt"), "ok", "utf8");
    assert.equal(await readFile(await resolveReadPath(join(workspace, "normal.txt"), policy), "utf8"), "ok");
  });
});
