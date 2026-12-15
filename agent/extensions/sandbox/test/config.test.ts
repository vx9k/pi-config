import assert from "node:assert/strict";
import { test } from "node:test";
import { DEFAULT_SANDBOX_CONFIG, parseSandboxConfig } from "../config.ts";

test("sandbox config defaults and partial merge", () => {
  assert.deepEqual(parseSandboxConfig(undefined), DEFAULT_SANDBOX_CONFIG);
  const cfg = parseSandboxConfig({
    enabled: false,
    bash: { enabled: false, network: true, extraReadOnly: ["/tmp/ro", 42], extraWritable: ["/tmp/rw"] },
    files: { extraReadable: ["/tmp/r"], denyPaths: ["~/.ssh"] },
  });
  assert.equal(cfg.enabled, false);
  assert.equal(cfg.bash.enabled, false);
  assert.equal(cfg.bash.network, true);
  assert.deepEqual(cfg.bash.extraReadOnly, ["/tmp/ro"]);
  assert.deepEqual(cfg.bash.extraWritable, ["/tmp/rw"]);
  assert.deepEqual(cfg.files.extraReadable, ["/tmp/r"]);
  assert.deepEqual(cfg.files.denyPaths, ["~/.ssh"]);
  assert.equal(cfg.files.extraWritable.length, 0);
});

test("sandbox config bwrapPath validation", () => {
  assert.equal(parseSandboxConfig({ bwrapPath: " /usr/bin/bwrap " }).bwrapPath, "/usr/bin/bwrap");
  assert.equal(parseSandboxConfig({ bwrapPath: "" }).bwrapPath, undefined);
});
