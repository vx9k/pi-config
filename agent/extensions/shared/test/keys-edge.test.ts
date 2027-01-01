import assert from "node:assert/strict";
import { test } from "node:test";
import { hashId, isRelativeInside, normalizeRemoteUrl, relativePosix, repoIdentity } from "../keys.ts";

test("relative paths stay POSIX and identify outside/drive paths", () => {
  assert.equal(relativePosix("/work", "/work/src/a.ts"), "src/a.ts");
  assert.equal(relativePosix("/work", "/work/src\\a.ts"), "src/a.ts");
  assert.equal(isRelativeInside("src/a.ts"), true);
  assert.equal(isRelativeInside("../secret"), false);
  assert.equal(isRelativeInside("/etc/passwd"), false);
  assert.equal(isRelativeInside("C:/Windows"), false);
  assert.equal(isRelativeInside(""), false);
});

test("hash ids are deterministic and clamp tiny lengths to a useful prefix", () => {
  assert.equal(hashId("same"), hashId("same"));
  assert.notEqual(hashId("same"), hashId("different"));
  assert.equal(hashId("x", 1).length, 4);
  assert.equal(hashId("x", 64).length, 64);
});

test("empty/unicode remote and path forms remain stable", () => {
  assert.equal(normalizeRemoteUrl("ssh://host/ümlaut.git"), "host/ümlaut");
  const a = repoIdentity({ root: "/tmp/ümlaut", remoteUrl: "", gitSha: null });
  const b = repoIdentity({ root: "/tmp/ümlaut", remoteUrl: null, gitSha: null });
  assert.equal(a.namespace, b.namespace);
  assert.equal(a.gitSha, null);
});
