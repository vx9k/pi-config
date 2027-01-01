import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { PermissionStore } from "../../shared/permissions.ts";
import { detectPlatform, type PlatformInfo } from "../../shared/platform.ts";
import {
  createPathPolicy,
  ensureAccess,
  expandHomeAndEnv,
  expandTilde,
  isInside,
  pathShapeError,
  resolveReadPath,
  resolveWritableDir,
  resolveWritePath,
  type SandboxPathPolicy,
} from "../guard.ts";

async function withTemp(fn: (dir: string) => Promise<void>) {
  const dir = await mkdtemp(join(tmpdir(), "sandbox-guard-test-"));
  try {
    await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

/** Canonical form of a path (macOS resolves /var to /private/var). */
async function canonical(path: string): Promise<string> {
  return await realpath(path).catch(() => path);
}

function store(platform: PlatformInfo, home: string, protectedPaths: readonly string[] = []): PermissionStore {
  return new PermissionStore({
    platform: {
      isWindows: platform.isWindows,
      caseInsensitive: platform.caseInsensitive,
      pathSeparator: platform.pathSeparator,
    },
    home,
    protectedPaths,
    forbiddenRoots: [platform.isWindows ? "C:\\" : "/"],
  });
}

function windowsInfo(): PlatformInfo {
  return detectPlatform({
    platform: "win32",
    env: { USERPROFILE: "C:\\Users\\tester", SystemRoot: "C:\\Windows", PATHEXT: ".EXE;.CMD" },
  });
}

test("expandTilde and isInside basics", () => {
  const linux = detectPlatform({ platform: "linux", env: { HOME: "/home/alice" } });
  assert.equal(expandTilde("~/x", "/home/tester", linux), "/home/tester/x");
  assert.equal(expandTilde("~", "/home/tester", linux), "/home/tester");
  assert.equal(expandTilde("/tmp/x", "/home/tester", linux), "/tmp/x");
  assert.equal(
    expandHomeAndEnv("$XDG_RUNTIME_DIR/ssh.sock", "/home/alice", { XDG_RUNTIME_DIR: "/run/user/1001" }, linux),
    "/run/user/1001/ssh.sock",
  );
  assert.equal(expandHomeAndEnv("~/x", "/home/alice", {}, linux), "/home/alice/x");
  assert.equal(expandHomeAndEnv("$MISSING/x", "/home/alice", {}, linux), "$MISSING/x");
  assert.equal(isInside("/a/b", "/a"), true);
  assert.equal(isInside("/ab", "/a"), false);
  assert.equal(isInside("/a", "/a"), true);
});

test("an untrusted workspace is not readable or writable", async () => {
  await withTemp(async (dir) => {
    const workspace = join(dir, "workspace");
    await mkdir(workspace, { recursive: true });
    await writeFile(join(workspace, "ok.txt"), "ok", "utf8");

    const permissions = store(detectPlatform(), dir);
    const policy = await createPathPolicy({
      workspace,
      home: dir,
      extraReadable: [],
      extraWritable: [],
      denyPaths: [],
      permissions,
    });
    assert.deepEqual(policy.readableRoots, []);
    assert.deepEqual(policy.writableRoots, []);
    await assert.rejects(() => resolveReadPath(join(workspace, "ok.txt"), policy), /no permission grant/);
    await assert.rejects(() => resolveWritePath(join(workspace, "new.txt"), policy), /no permission grant/);
  });
});

test("trusting the workspace grants read/write inside it and nothing outside", async () => {
  await withTemp(async (dir) => {
    const workspace = join(dir, "workspace");
    const outside = join(dir, "outside");
    await mkdir(workspace, { recursive: true });
    await mkdir(outside, { recursive: true });
    await writeFile(join(workspace, "ok.txt"), "ok", "utf8");
    await writeFile(join(outside, "secret.txt"), "no", "utf8");

    const platform = detectPlatform();
    const permissions = store(platform, dir);
    const ws = await canonical(workspace);
    permissions.trustFolder(ws, "write", "session", "prompt");
    const policy = await createPathPolicy({
      workspace,
      home: dir,
      extraReadable: [],
      extraWritable: [],
      denyPaths: [],
      platform,
      permissions,
    });

    assert.equal(await resolveReadPath(join(workspace, "ok.txt"), policy), join(ws, "ok.txt"));
    assert.equal(await resolveWritePath(join(workspace, "new/dir/file.txt"), policy), join(ws, "new/dir/file.txt"));
    await assert.rejects(() => resolveReadPath(join(outside, "secret.txt"), policy), /no permission grant/);
    await assert.rejects(() => resolveWritePath(join(outside, "new.txt"), policy), /no permission grant/);
    // A real file outside the workspace and outside the grants.
    await assert.rejects(() => resolveReadPath(process.execPath, policy), /no permission grant/);
  });
});

test("a persisted path grant on the workspace still yields a mount root", async () => {
  await withTemp(async (dir) => {
    const workspace = join(dir, "workspace");
    await mkdir(workspace, { recursive: true });

    const platform = detectPlatform();
    const permissions = store(platform, dir);
    const ws = await canonical(workspace);
    // "Always allow" on the project directory: check() accepts it, so the
    // policy must mount the workspace too instead of returning empty roots.
    permissions.grant(ws, "read", "always", "prompt");
    const policy = await createPathPolicy({
      workspace,
      home: dir,
      extraReadable: [],
      extraWritable: [],
      denyPaths: [],
      platform,
      permissions,
    });

    assert.deepEqual(policy.readableRoots, [ws]);
    assert.deepEqual(policy.writableRoots, []);
    assert.equal(permissions.check(ws, "read"), "allowed");
  });
});

test("a persisted write grant on the workspace yields a writable mount root", async () => {
  await withTemp(async (dir) => {
    const workspace = join(dir, "workspace");
    await mkdir(workspace, { recursive: true });

    const platform = detectPlatform();
    const permissions = store(platform, dir);
    const ws = await canonical(workspace);
    permissions.grant(ws, "write", "always", "prompt");
    const policy = await createPathPolicy({
      workspace,
      home: dir,
      extraReadable: [],
      extraWritable: [],
      denyPaths: [],
      platform,
      permissions,
    });

    assert.deepEqual(policy.writableRoots, [ws]);
    assert.deepEqual(policy.readableRoots, [ws]);
  });
});

test("a grant below the workspace does not mount the workspace itself", async () => {
  await withTemp(async (dir) => {
    const workspace = join(dir, "workspace");
    await mkdir(workspace, { recursive: true });
    await writeFile(join(workspace, "f.txt"), "x", "utf8");

    const platform = detectPlatform();
    const permissions = store(platform, dir);
    permissions.grant(await canonical(join(workspace, "f.txt")), "read", "always", "prompt");
    const policy = await createPathPolicy({
      workspace,
      home: dir,
      extraReadable: [],
      extraWritable: [],
      denyPaths: [],
      platform,
      permissions,
    });

    assert.deepEqual(policy.readableRoots, []);
    assert.deepEqual(policy.writableRoots, []);
  });
});

test("runtime grants extend the policy after it was built", async () => {
  await withTemp(async (dir) => {
    const workspace = join(dir, "workspace");
    const outside = join(dir, "outside");
    await mkdir(workspace, { recursive: true });
    await mkdir(outside, { recursive: true });
    await writeFile(join(workspace, "ok.txt"), "ok", "utf8");
    await writeFile(join(outside, "secret.txt"), "no", "utf8");

    const platform = detectPlatform();
    const permissions = store(platform, dir);
    const out = await canonical(outside);
    permissions.trustFolder(await canonical(workspace), "read", "session", "prompt");
    const policy = await createPathPolicy({
      workspace,
      home: dir,
      extraReadable: [],
      extraWritable: [],
      denyPaths: [],
      platform,
      permissions,
    });

    await assert.rejects(() => resolveReadPath(join(outside, "secret.txt"), policy), /no permission grant/);
    permissions.grant(out, "read", "session", "cli");
    assert.equal(await resolveReadPath(join(outside, "secret.txt"), policy), join(out, "secret.txt"));
    await assert.rejects(() => resolveWritePath(join(outside, "new.txt"), policy), /no permission grant/);
    permissions.grant(out, "write", "session", "cli");
    assert.equal(await resolveWritePath(join(outside, "new.txt"), policy), join(out, "new.txt"));
  });
});

test("requestAccess is consulted for uncovered paths and respected when refused", async () => {
  await withTemp(async (dir) => {
    const workspace = join(dir, "workspace");
    const outside = join(dir, "outside");
    await mkdir(workspace, { recursive: true });
    await mkdir(outside, { recursive: true });
    await writeFile(join(workspace, "ok.txt"), "ok", "utf8");
    await writeFile(join(outside, "secret.txt"), "no", "utf8");

    const platform = detectPlatform();
    const permissions = store(platform, dir);
    const requests: string[] = [];
    let allow = false;
    const policy = await createPathPolicy({
      workspace,
      home: dir,
      extraReadable: [],
      extraWritable: [],
      denyPaths: [],
      platform,
      permissions,
      requestAccess: (path, mode) => {
        requests.push(`${mode}:${path}`);
        if (!allow) return Promise.resolve(false);
        permissions.grant(path, mode, "session", "prompt");
        return Promise.resolve(true);
      },
    });

    const out = await canonical(outside);
    await assert.rejects(() => resolveReadPath(join(outside, "secret.txt"), policy), /no permission grant/);
    assert.deepEqual(requests, [`read:${join(out, "secret.txt")}`]);

    allow = true;
    assert.equal(await resolveReadPath(join(outside, "secret.txt"), policy), join(out, "secret.txt"));
    assert.equal(
      await resolveWritePath(join(workspace, "new.txt"), policy),
      join(await canonical(workspace), "new.txt"),
    );
  });
});

test("protected credential paths are refused even when requestAccess agrees", async () => {
  await withTemp(async (dir) => {
    const workspace = join(dir, "workspace");
    const home = join(dir, "home");
    const authPath = join(home, ".pi/agent/auth.json");
    await mkdir(workspace, { recursive: true });
    await mkdir(join(home, ".pi/agent"), { recursive: true });
    await writeFile(authPath, "secret", "utf8");

    const platform = detectPlatform();
    const permissions = store(platform, home, [authPath]);
    const policy = await createPathPolicy({
      workspace,
      home,
      extraReadable: [],
      extraWritable: [],
      denyPaths: [authPath],
      platform,
      permissions,
      requestAccess: () => Promise.resolve(true),
    });

    await assert.rejects(() => resolveReadPath(authPath, policy), /blocked/);
    await assert.rejects(() => resolveWritePath(authPath, policy), /blocked/);
  });
});

/** Create a link, returning false when the OS refuses (Windows without Developer Mode). */
async function tryLink(target: string, path: string, kind: "dir" | "file"): Promise<boolean> {
  try {
    await symlink(target, path, process.platform === "win32" && kind === "dir" ? "junction" : kind);
    return true;
  } catch {
    return false;
  }
}

test("symlink and dangling-link escapes are blocked", async (t) => {
  await withTemp(async (dir) => {
    const workspace = join(dir, "workspace");
    const outside = join(dir, "outside");
    await mkdir(workspace, { recursive: true });
    await mkdir(outside, { recursive: true });
    await writeFile(join(outside, "secret.txt"), "no", "utf8");
    const dirLink = await tryLink(outside, join(workspace, "escape"), "dir");
    const fileLink = await tryLink(join(outside, "secret.txt"), join(workspace, "escape-file"), "file");
    const dangling = await tryLink(join(outside, "missing.txt"), join(workspace, "dangling"), "file");
    if (!dirLink && !fileLink && !dangling) {
      t.skip("this platform cannot create symlinks (Windows needs Developer Mode or admin)");
      return;
    }

    const platform = detectPlatform();
    const permissions = store(platform, dir);
    permissions.trustFolder(await canonical(workspace), "write", "session", "prompt");
    const policy = await createPathPolicy({
      workspace,
      home: dir,
      extraReadable: [],
      extraWritable: [],
      denyPaths: [],
      platform,
      permissions,
    });

    // A link that resolves outside the trusted root is a permission denial;
    // a dangling link is refused outright.
    if (dirLink) {
      await assert.rejects(
        () => resolveReadPath(join(workspace, "escape/secret.txt"), policy),
        /blocked|no permission grant/,
      );
      await assert.rejects(
        () => resolveWritePath(join(workspace, "escape/new.txt"), policy),
        /blocked|no permission grant/,
      );
      await assert.rejects(
        () => resolveWritableDir(join(workspace, "escape", "sub"), policy),
        /blocked|no permission grant/,
      );
    }
    if (fileLink) {
      await assert.rejects(
        () => resolveReadPath(join(workspace, "escape-file"), policy),
        /blocked|no permission grant/,
      );
    }
    if (dangling) {
      await assert.rejects(() => resolveWritePath(join(workspace, "dangling"), policy), /blocked/);
    }
  });
});

test("deny paths inside a trusted workspace stay blocked", async () => {
  await withTemp(async (dir) => {
    const workspace = join(dir, "workspace");
    await mkdir(workspace, { recursive: true });
    await writeFile(join(workspace, "auth.json"), "secret", "utf8");
    await writeFile(join(workspace, "normal.txt"), "ok", "utf8");

    const platform = detectPlatform();
    const permissions = store(platform, dir);
    const ws = await canonical(workspace);
    permissions.trustFolder(ws, "write", "session", "prompt");
    const policy = await createPathPolicy({
      workspace,
      home: dir,
      extraReadable: [],
      extraWritable: [],
      denyPaths: [join(ws, "auth.json")],
      platform,
      permissions,
    });

    await assert.rejects(() => resolveReadPath(join(workspace, "auth.json"), policy), /blocked/);
    await assert.rejects(() => resolveWritePath(join(workspace, "auth.json"), policy), /blocked/);
    assert.equal(await readFile(await resolveReadPath(join(workspace, "normal.txt"), policy), "utf8"), "ok");
  });
});

test("Windows path shapes are rejected before touching the filesystem", () => {
  const win = windowsInfo();
  assert.match(pathShapeError("C:\\a\\file.txt:secret", win) ?? "", /alternate data streams/);
  assert.match(pathShapeError("C:\\a\\nul", win) ?? "", /reserved Windows device name/);
  assert.match(pathShapeError("C:\\a\\name.", win) ?? "", /trailing dots and spaces/);
  assert.equal(pathShapeError("C:\\a\\normal.txt", win), undefined);
  assert.equal(pathShapeError("/a/file:odd", detectPlatform({ platform: "linux" })), undefined);
});

test("Windows policies compare paths case-insensitively", async () => {
  const win = windowsInfo();
  const permissions = store(win, "C:\\Users\\tester");
  permissions.trustFolder("C:\\Users\\tester\\Proj", "write", "session", "prompt");
  const policy: SandboxPathPolicy = {
    readableRoots: ["C:\\Users\\tester\\Proj"],
    writableRoots: ["C:\\Users\\tester\\Proj"],
    denyLexical: [],
    denyCanonical: [],
    permissions,
    platform: win,
  };
  await ensureAccess(
    "c:\\users\\tester\\proj\\src\\a.ts",
    "c:\\users\\tester\\proj\\src\\a.ts",
    "write",
    "file",
    policy,
  );
  await assert.rejects(
    () => ensureAccess("C:\\Windows\\System32\\x.dll", "C:\\Windows\\System32\\x.dll", "read", "file", policy),
    /no permission grant/,
  );
});
