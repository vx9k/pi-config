import assert from "node:assert/strict";
import { existsSync, statSync } from "node:fs";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { test } from "node:test";
import { join } from "node:path";
import {
  activeSandboxRuntime,
  createSandboxRuntime,
  globalGitConfigPaths,
  linkedWorktreeCommonDir,
  removeSessionSandboxHome,
  sandboxStateHome,
  sessionSandboxHome,
  setActiveSandboxRuntime,
} from "../sandbox.ts";
import { detectPlatform } from "../platform.ts";
import { parseSandboxConfig } from "../../sandbox/config.ts";

async function withTemp(fn: (dir: string) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), "sandbox-runtime-test-"));
  try {
    await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

test("the active runtime lives in a process-wide slot shared by extension copies", async () => {
  // pi loads each extension with `moduleCache: false`, so devtools/lsp read this
  // slot from their own copy of shared/sandbox.ts. It must not be module-local.
  await withTemp(async (dir) => {
    const workspace = join(dir, "workspace");
    await mkdir(workspace, { recursive: true });
    const runtime = await createSandboxRuntime(join(dir, "agent"), workspace);
    const key = Symbol.for("pi.sandbox.active-runtime");
    try {
      setActiveSandboxRuntime(runtime);
      assert.equal(Reflect.get(globalThis, key), runtime);
      assert.equal(activeSandboxRuntime(runtime.workspace), runtime);
      assert.equal(activeSandboxRuntime(), runtime);
    } finally {
      setActiveSandboxRuntime(undefined);
    }
    assert.equal(Reflect.get(globalThis, key), undefined);
    assert.equal(activeSandboxRuntime(), undefined);
  });
});

test("global git config covers both legacy and XDG locations", () => {
  assert.deepEqual(globalGitConfigPaths("/home/tester"), [
    join("/home/tester", ".gitconfig"),
    join("/home/tester", ".config", "git"),
  ]);
});

test("an explicit XDG_CONFIG_HOME wins over ~/.config", () => {
  assert.deepEqual(globalGitConfigPaths("/home/tester", "/xdg"), [
    join("/home/tester", ".gitconfig"),
    join("/xdg", "git"),
  ]);
  assert.deepEqual(globalGitConfigPaths("/home/tester", "  "), [
    join("/home/tester", ".gitconfig"),
    join("/home/tester", ".config", "git"),
  ]);
});

test("the default session home is a shared 0700 temp dir that is deleted on quit", async () => {
  await withTemp(async (dir) => {
    const agentDir = join(dir, "agent");
    await mkdir(agentDir, { recursive: true });
    const linux = detectPlatform({ platform: "linux", env: { HOME: "/home/tester", PATH: "/usr/bin" } });
    const config = parseSandboxConfig(undefined);

    const home = sandboxStateHome(agentDir, config, linux);
    assert.ok(home !== undefined);
    assert.ok(home.startsWith(join(tmpdir(), "pi")));
    assert.equal(statSync(home).mode & 0o777, 0o700);
    // Every extension copy shares the same home through the global slot.
    assert.equal(sessionSandboxHome(), home);
    assert.equal(sandboxStateHome(agentDir, config, linux), home);

    removeSessionSandboxHome();
    assert.equal(existsSync(home), false);
    assert.equal(sandboxStateHome(agentDir, config, linux, { create: false }), undefined);
  });
});

test("sandbox home modes: persistent state, custom stateDir, off, and Windows", async () => {
  await withTemp(async (dir) => {
    const agentDir = join(dir, "agent");
    await mkdir(agentDir, { recursive: true });
    const linux = detectPlatform({ platform: "linux", env: { HOME: "/home/tester", PATH: "/usr/bin" } });

    const persistent = sandboxStateHome(agentDir, parseSandboxConfig({ toolchains: { home: "persistent" } }), linux);
    assert.equal(persistent, join(agentDir, "sandbox", "home"));
    assert.ok(existsSync(join(agentDir, "sandbox", "home")));

    const custom = sandboxStateHome(
      agentDir,
      parseSandboxConfig({ toolchains: { home: "persistent", stateDir: join(dir, "state") } }),
      linux,
    );
    assert.equal(custom, join(dir, "state", "home"));

    assert.equal(sandboxStateHome(agentDir, parseSandboxConfig({ toolchains: { home: "off" } }), linux), undefined);
    assert.equal(sandboxStateHome(agentDir, parseSandboxConfig({ enabled: false }), linux), undefined);
    assert.equal(sandboxStateHome(agentDir, parseSandboxConfig({ toolchains: { enabled: false } }), linux), undefined);

    // Windows policy mode cannot mount a sandbox home.
    const windows = detectPlatform({ platform: "win32", env: { USERPROFILE: "C:\\Users\\tester" } });
    assert.equal(
      sandboxStateHome(agentDir, parseSandboxConfig({ toolchains: { home: "persistent" } }), windows),
      undefined,
    );
  });
});

test("a linked worktree exposes the common git directory for sandboxed git", async () => {
  await withTemp(async (dir) => {
    const mainGit = join(dir, "main", ".git");
    const gitDir = join(mainGit, "worktrees", "feat");
    const worktree = join(dir, "wt");
    await mkdir(gitDir, { recursive: true });
    await mkdir(worktree, { recursive: true });
    await writeFile(join(gitDir, "commondir"), "../..\n", "utf8");
    await writeFile(join(worktree, ".git"), `gitdir: ${gitDir}\n`, "utf8");

    const platform = detectPlatform({ platform: "linux", env: { HOME: "/home/tester", PATH: "/usr/bin" } });
    assert.equal(linkedWorktreeCommonDir(worktree, platform), mainGit);

    // Fallback when `commondir` is absent: the worktree's own git dir.
    await rm(join(gitDir, "commondir"));
    assert.equal(linkedWorktreeCommonDir(worktree, platform), gitDir);

    // A normal checkout has a `.git` directory and needs no extra mount.
    await mkdir(join(dir, "plain", ".git"), { recursive: true });
    assert.equal(linkedWorktreeCommonDir(join(dir, "plain"), platform), undefined);
    assert.equal(linkedWorktreeCommonDir(dir, platform), undefined);
  });
});
