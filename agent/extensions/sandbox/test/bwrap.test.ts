import assert from "node:assert/strict";
import { test } from "node:test";
import { buildBashSandboxArgs, buildSafeEnv, safePath } from "../bwrap.ts";

test("safePath filters unsafe/home entries and keeps system paths", () => {
  const path = safePath(
    "/home/vx/.local/bin:/nix/store/abc-rg/bin:/run/current-system/sw/bin:/tmp/evil:/run/wrappers/bin",
    "vx",
  );
  const parts = path.split(":");
  assert.ok(parts.includes("/nix/store/abc-rg/bin"));
  assert.ok(parts.includes("/run/current-system/sw/bin"));
  assert.ok(parts.includes("/run/wrappers/bin"));
  assert.ok(parts.includes("/etc/profiles/per-user/vx/bin"));
  assert.ok(!parts.includes("/home/vx/.local/bin"));
  assert.ok(!parts.includes("/tmp/evil"));
});

test("buildSafeEnv drops secrets and forwards safe/pi vars", () => {
  const env = buildSafeEnv({
    home: "/home/vx",
    user: "vx",
    sourceEnv: {
      PATH: "/nix/store/abc-rg/bin:/run/current-system/sw/bin",
      TERM: "xterm-256color",
      LANG: "en_US.UTF-8",
      PI_MODEL: "model-x",
      PI_SESSION_ID: "sess-1",
      PI_SESSION_FILE: "/home/vx/.pi/agent/sessions/x.jsonl",
      OPENROUTER_API_KEY: "secret",
      SSH_AUTH_SOCK: "/run/user/1000/ssh.sock",
      SECRET_TOKEN: "nope",
    },
  });
  const map = Object.fromEntries(env);
  assert.equal(map["TERM"], "xterm-256color");
  assert.equal(map["LANG"], "en_US.UTF-8");
  assert.equal(map["PI_MODEL"], "model-x");
  assert.equal(map["PI_SESSION_ID"], "sess-1");
  assert.equal(map["HOME"], "/home/vx");
  assert.equal(map["USER"], "vx");
  assert.equal(map["SHELL"], "/run/current-system/sw/bin/bash");
  assert.ok(map["PATH"]?.includes("/nix/store/abc-rg/bin"));
  assert.equal(map["OPENROUTER_API_KEY"], undefined);
  assert.equal(map["SSH_AUTH_SOCK"], undefined);
  assert.equal(map["SECRET_TOKEN"], undefined);
});

test("buildBashSandboxArgs hardens namespaces/mounts and network flag", () => {
  const base = {
    workspace: "/home/vx/project",
    cwd: "/home/vx/project/sub",
    home: "/home/vx",
    user: "vx",
    network: false,
    extraReadOnly: ["/opt/deps"],
    extraWritable: ["/tmp/work"],
    fileMounts: [{ source: "/tmp/net/hosts", destination: "/etc/hosts" }],
    masks: [
      { path: "/home/vx/project/auth.json", kind: "file" as const },
      { path: "/home/vx/project/sessions", kind: "dir" as const },
    ],
    env: [["TERM", "xterm-256color"]] as [string, string][],
    command: "echo hi",
  };
  const args = buildBashSandboxArgs(base);
  assert.ok(args.includes("--clearenv"));
  assert.ok(args.includes("--new-session"));
  assert.ok(args.includes("--unshare-user"));
  assert.ok(args.includes("--unshare-all"));
  assert.ok(args.includes("--disable-userns"));
  assert.ok(args.includes("--cap-drop"));
  assert.ok(!args.includes("--share-net"));
  assert.equal(args.filter((a) => a === "--ro-bind" || a === "--ro-bind-try").includes("--ro-bind"), true);
  assert.ok(args.includes("/home/vx/project"));
  assert.ok(args.includes("--tmpfs"));
  assert.ok(args.includes("/home/vx/project/sessions"));
  assert.ok(args.includes("--ro-bind") && args.includes("/dev/null"));
  assert.ok(args.includes("--bind") && args.includes("/tmp/work"));
  assert.ok(args.includes("--ro-bind") && args.includes("/tmp/net/hosts") && args.includes("/etc/hosts"));
  assert.ok(args.includes("--setenv") && args.includes("TERM"));
  assert.ok(args.includes("--chdir"));
  assert.ok(args.indexOf("--chdir") < args.indexOf("/run/current-system/sw/bin/bash"));
  assert.deepEqual(args.slice(-3), ["/run/current-system/sw/bin/bash", "-c", "echo hi"]);

  const netArgs = buildBashSandboxArgs({ ...base, network: true });
  assert.ok(netArgs.includes("--share-net"));
  const commandIndex = args.indexOf("-c");
  assert.equal(args[commandIndex + 1], "echo hi");
});
