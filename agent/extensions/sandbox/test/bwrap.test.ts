import assert from "node:assert/strict";
import { test } from "node:test";
import { buildBwrapArgs, type BwrapArgsOptions } from "../bwrap.ts";

function options(overrides: Partial<BwrapArgsOptions> = {}): BwrapArgsOptions {
  return {
    workspace: "/ws",
    cwd: "/ws/src",
    home: "/home/tester",
    systemRoots: ["/usr", "/etc", "/nix", "/proc", "/dev", "/sys", "/tmp", "/run/current-system"],
    readableRoots: [],
    writableRoots: [],
    masks: [],
    env: [["PATH", "/usr/bin"]],
    argv: ["/bin/bash", "-c", "echo hi"],
    network: false,
    ...overrides,
  };
}

test("bwrap args isolate namespaces, env, and capabilities", () => {
  const args = buildBwrapArgs(options());
  for (const flag of [
    "--die-with-parent",
    "--new-session",
    "--clearenv",
    "--unshare-user",
    "--unshare-all",
    "--disable-userns",
  ]) {
    assert.ok(args.includes(flag), `missing ${flag}`);
  }
  const capIndex = args.indexOf("--cap-drop");
  assert.ok(capIndex >= 0);
  assert.equal(args[capIndex + 1], "ALL");
  assert.equal(args[args.indexOf("--hostname") + 1], "pi-tool");
  assert.ok(!args.includes("--share-net"));
});

test("network is shared only when requested", () => {
  assert.ok(buildBwrapArgs(options({ network: true })).includes("--share-net"));
  assert.ok(!buildBwrapArgs(options({ network: false })).includes("--share-net"));
});

test("system roots are bound read-only, special roots are handled separately", () => {
  const args = buildBwrapArgs(options());
  assert.ok(args.includes("/usr"));
  assert.ok(args.includes("/nix"));
  const procBinds = args.filter((arg, index) => arg === "/proc" && args[index - 1] === "--ro-bind-try");
  assert.equal(procBinds.length, 0);
  assert.ok(args.includes("--proc"));
  assert.ok(args.includes("--dev"));
  assert.ok(args.includes("--tmpfs"));
});

test("workspace is bound according to granted access", () => {
  const writable = buildBwrapArgs(options({ writableRoots: ["/ws"] }));
  const bindIndex = writable.indexOf("--bind");
  assert.ok(bindIndex >= 0);
  assert.equal(writable[bindIndex + 1], "/ws");
  assert.equal(writable[bindIndex + 2], "/ws");

  const readable = buildBwrapArgs(options({ readableRoots: ["/ws"] }));
  const roIndex = readable.indexOf("--ro-bind");
  assert.ok(roIndex >= 0);
  assert.equal(readable[roIndex + 1], "/ws");

  const untrusted = buildBwrapArgs(options());
  assert.ok(!untrusted.includes("--bind"));
  assert.ok(!untrusted.includes("--ro-bind"));
  // Without a workspace mount the cwd falls back to the workspace path itself.
  assert.equal(untrusted[untrusted.indexOf("--chdir") + 1], "/ws");
});

test("extra grants and masks are mounted", () => {
  const args = buildBwrapArgs(
    options({
      readableRoots: ["/data/ro"],
      writableRoots: ["/data/rw"],
      masks: [
        { path: "/ws/.env", kind: "file" },
        { path: "/ws/.secrets", kind: "dir" },
      ],
    }),
  );
  assert.ok(args.includes("/data/ro"));
  assert.ok(args.includes("/data/rw"));
  const envMaskIndex = args.indexOf("/ws/.env");
  assert.equal(args[envMaskIndex - 1], "/dev/null");
  const dirMaskIndex = args.indexOf("/ws/.secrets");
  assert.equal(args[dirMaskIndex - 1], "--tmpfs");
});

test("env is applied with --setenv and the command follows --chdir --", () => {
  const args = buildBwrapArgs(
    options({
      writableRoots: ["/ws"],
      env: [
        ["HOME", "/home/tester"],
        ["PATH", "/usr/bin"],
      ],
    }),
  );
  const setenvIndex = args.indexOf("--setenv");
  assert.equal(args[setenvIndex + 1], "HOME");
  assert.equal(args[setenvIndex + 2], "/home/tester");
  const pathIndex = args.indexOf("--setenv", setenvIndex + 1);
  assert.equal(args[pathIndex + 1], "PATH");
  assert.equal(args[pathIndex + 2], "/usr/bin");
  const chdirIndex = args.indexOf("--chdir");
  assert.equal(args[chdirIndex + 1], "/ws/src");
  assert.deepEqual(args.slice(args.indexOf("--")), ["--", "/bin/bash", "-c", "echo hi"]);
});

test("a persistent home is bound instead of a private tmpfs", () => {
  const args = buildBwrapArgs(options({ homeMount: "/agent/sandbox/home" }));
  const homeTmpfs = args.some((arg, index) => arg === "--tmpfs" && args[index + 1] === "/home/tester");
  assert.equal(homeTmpfs, false);
  const bindIndex = args.indexOf("/agent/sandbox/home");
  assert.equal(args[bindIndex - 1], "--bind");
  assert.equal(args[bindIndex + 1], "/home/tester");
});

test("without a home mount the home stays a private tmpfs", () => {
  const args = buildBwrapArgs(options());
  const homeTmpfs = args.some((arg, index) => arg === "--tmpfs" && args[index + 1] === "/home/tester");
  assert.equal(homeTmpfs, true);
});
