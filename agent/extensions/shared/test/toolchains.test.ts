import assert from "node:assert/strict";
import { test } from "node:test";
import { detectPlatform } from "../platform.ts";
import { SANDBOX_TOOLCHAIN_BIN_ROOT, planToolchains, type PlanToolchainsOptions } from "../toolchains.ts";

const HOME = "/home/tester";

function linuxPlatform(env: Record<string, string> = {}): ReturnType<typeof detectPlatform> {
  return detectPlatform({ platform: "linux", env: { HOME, PATH: "/usr/bin:/bin", ...env } });
}

function macPlatform(env: Record<string, string> = {}): ReturnType<typeof detectPlatform> {
  return detectPlatform({ platform: "darwin", env: { HOME: "/Users/tester", PATH: "/usr/bin:/bin", ...env } });
}

interface FakeFs {
  exists: (path: string) => boolean;
  readdir: (path: string) => readonly string[];
}

function fakeFs(files: readonly string[], dirs: Record<string, readonly string[]> = {}): FakeFs {
  const set = new Set(files);
  return {
    exists: (path) => set.has(path),
    readdir: (path) => dirs[path] ?? [],
  };
}

function plan(
  options: Partial<PlanToolchainsOptions> & Pick<PlanToolchainsOptions, "platform" | "home">,
): ReturnType<typeof planToolchains> {
  return planToolchains({
    settings: { enabled: true, extraReadOnly: [] },
    exists: () => false,
    readdir: () => [],
    ...options,
  });
}

test("host toolchains are mounted read-only and caches go to the sandbox home", () => {
  const fs = fakeFs(
    [
      `${HOME}/.rustup`,
      `${HOME}/.cargo/bin`,
      `${HOME}/.nvm`,
      `${HOME}/.nvm/versions/node/v9.9.9/bin/node`,
      `${HOME}/.nvm/versions/node/v20.1.0/bin/node`,
      `${HOME}/.local/bin`,
    ],
    { [`${HOME}/.nvm/versions/node`]: ["v9.9.9", "v20.1.0"] },
  );
  const result = plan({
    platform: linuxPlatform(),
    home: HOME,
    stateHome: "/agent/sandbox/home",
    settings: { enabled: true, extraReadOnly: ["/opt/shared-tools"] },
    exists: (path) => fs.exists(path) || path === "/opt/shared-tools",
    readdir: fs.readdir,
  });

  const destinations = result.mounts.map((mount) => mount.destination);
  assert.ok(destinations.includes(`${HOME}/.rustup`));
  assert.ok(destinations.includes(`${HOME}/.nvm`));
  assert.ok(destinations.includes("/opt/shared-tools"));
  // Install-target bin dirs are mounted away from HOME so sandbox installs
  // still land in the persistent home instead of a read-only host dir.
  assert.ok(destinations.includes(`${SANDBOX_TOOLCHAIN_BIN_ROOT}/cargo-bin`));
  assert.ok(destinations.includes(`${SANDBOX_TOOLCHAIN_BIN_ROOT}/local-bin`));
  assert.ok(!destinations.includes(`${HOME}/.cargo/bin`));

  assert.deepEqual(
    result.env.find(([key]) => key === "RUSTUP_HOME"),
    ["RUSTUP_HOME", `${HOME}/.rustup`],
  );
  assert.deepEqual(
    result.env.find(([key]) => key === "NVM_DIR"),
    ["NVM_DIR", `${HOME}/.nvm`],
  );

  // Newest nvm node wins; host toolchains sort before sandbox-installed ones.
  const nvmBin = `${HOME}/.nvm/versions/node/v20.1.0/bin`;
  assert.ok(result.path.includes(nvmBin));
  assert.ok(!result.path.includes(`${HOME}/.nvm/versions/node/v9.9.9/bin`));
  assert.ok(result.path.indexOf(nvmBin) < result.path.indexOf(`${HOME}/.local/bin`));
  assert.ok(result.path.indexOf(`${SANDBOX_TOOLCHAIN_BIN_ROOT}/cargo-bin`) < result.path.indexOf(`${HOME}/.cargo/bin`));

  // Linux keeps the host HOME path and binds the state home over it.
  assert.equal(result.home, HOME);
  assert.equal(result.homeMount, "/agent/sandbox/home");
  assert.deepEqual(result.detected.sort(), ["node", "rust"]);
});

test("a host without rustup does not fake RUSTUP_HOME", () => {
  const result = plan({
    platform: linuxPlatform(),
    home: HOME,
    stateHome: "/agent/sandbox/home",
    exists: (path) => path === `${HOME}/.cargo/bin`,
  });
  assert.equal(
    result.env.find(([key]) => key === "RUSTUP_HOME"),
    undefined,
  );
  // The persistent home is still used, so rustup installs the toolchain once.
  assert.equal(result.homeMount, "/agent/sandbox/home");
});

test("disabled toolchains or an ephemeral home produce no passthrough", () => {
  const disabled = plan({
    platform: linuxPlatform(),
    home: HOME,
    stateHome: "/agent/sandbox/home",
    settings: { enabled: false, extraReadOnly: [] },
    exists: () => true,
  });
  assert.deepEqual(disabled.mounts, []);
  assert.deepEqual(disabled.path, []);
  assert.equal(disabled.home, undefined);

  // No state home (toolchains.home: "off") still mounts host toolchains, but
  // the command gets the private tmpfs home.
  const ephemeral = plan({
    platform: linuxPlatform(),
    home: HOME,
    exists: (path) => path === `${HOME}/.rustup`,
  });
  assert.ok(ephemeral.mounts.some((mount) => mount.source === `${HOME}/.rustup`));
  assert.equal(ephemeral.home, undefined);
  assert.equal(ephemeral.homeMount, undefined);
});

test("macOS keeps HOME and routes writable caches into the state directory", () => {
  const result = plan({
    platform: macPlatform(),
    home: "/Users/tester",
    stateHome: "/agent/sandbox/home",
    exists: (path) => path === "/Users/tester/.cargo/bin" || path === "/Users/tester/.ghcup",
  });
  // HOME is untouched so ~/.gitconfig and ~/.ssh keep resolving on the host...
  assert.equal(result.home, undefined);
  assert.equal(result.homeMount, undefined);
  // ...but the Seatbelt profile gets a writable state dir and caches point there.
  assert.equal(result.stateDir, "/agent/sandbox/home");
  assert.deepEqual(
    result.env.find(([key]) => key === "CARGO_HOME"),
    ["CARGO_HOME", "/agent/sandbox/home/.cargo"],
  );
  assert.deepEqual(
    result.env.find(([key]) => key === "XDG_CACHE_HOME"),
    ["XDG_CACHE_HOME", "/agent/sandbox/home/.cache"],
  );
  assert.ok(result.mounts.every((mount) => mount.source === mount.destination));
  assert.ok(result.path.includes("/Users/tester/.cargo/bin"));
  assert.ok(result.path.includes("/Users/tester/.ghcup/bin"));
  assert.ok(result.path.includes("/agent/sandbox/home/.cargo/bin"));
  assert.deepEqual(result.detected.sort(), ["haskell"]);
});

test("Windows policy mode gets no mounts", () => {
  const result = plan({
    platform: detectPlatform({ platform: "win32", env: { USERPROFILE: "C:\\Users\\tester" } }),
    home: "C:\\Users\\tester",
    stateHome: "C:\\agent\\sandbox\\home",
    exists: () => true,
  });
  assert.deepEqual(result.mounts, []);
  assert.deepEqual(result.env, []);
  assert.deepEqual(result.path, []);
  assert.equal(result.home, undefined);
});
