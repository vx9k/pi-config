import assert from "node:assert/strict";
import { test } from "node:test";
import { bashTouchesLocked, isLockedPath, lockTests, normalizeWorkspacePath, sha256, verifyTestLock } from "../lock.ts";

test("test lock hashes are stable and detect modification/missing files", () => {
  const files = new Map([
    ["test/a.test.ts", "a"],
    ["test/b.test.ts", "b"],
  ]);
  const lock = lockTests(files);
  assert.deepEqual(lock.paths, ["test/a.test.ts", "test/b.test.ts"]);
  assert.equal(lock.hashes["test/a.test.ts"], sha256("a"));
  assert.deepEqual(verifyTestLock(lock, files), []);
  const modified = new Map(files);
  modified.set("test/a.test.ts", "changed");
  const changes = verifyTestLock(lock, modified);
  assert.deepEqual(changes, [{ path: "test/a.test.ts", kind: "modified" }]);
  const missing = new Map([["test/b.test.ts", "b"]]);
  assert.deepEqual(verifyTestLock(lock, missing), [{ path: "test/a.test.ts", kind: "missing" }]);
});

test("locked paths are matched and lock-breaking shell mutations are detected", () => {
  const lock = lockTests(new Map([["test/a.test.ts", "a"]]));
  assert.equal(isLockedPath(lock, "test/a.test.ts"), true);
  assert.equal(isLockedPath(lock, "src/a.ts"), false);
  assert.equal(bashTouchesLocked("sed -i 's/a/b/' test/a.test.ts", lock), true);
  assert.equal(bashTouchesLocked("git checkout -- test/a.test.ts", lock), true);
  assert.equal(bashTouchesLocked("cat test/a.test.ts", lock), false);
  assert.equal(normalizeWorkspacePath("/work", "test/a.test.ts"), "test/a.test.ts");
  assert.equal(normalizeWorkspacePath("/work", "../escape.ts"), undefined);
});
