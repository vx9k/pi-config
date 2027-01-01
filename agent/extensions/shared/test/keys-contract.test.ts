import assert from "node:assert/strict";
import { test } from "node:test";
import { canonicalJson, canonicalKey, keyString, normalizeRemoteUrl, repoIdentity } from "../keys.ts";

test("remotes collapse to one canonical namespace across URL forms", () => {
  const forms = [
    "https://github.com/vx9k/pi-config.git",
    "git@github.com:vx9k/pi-config.git",
    "ssh://git@github.com/vx9k/pi-config",
    "git+https://github.com/vx9k/pi-config/",
  ];
  const identities = forms.map((remoteUrl) => repoIdentity({ root: "/work", remoteUrl, gitSha: "abc" }));
  assert.equal(new Set(identities.map((identity) => identity.namespace)).size, 1);
  assert.equal(new Set(identities.map((identity) => identity.worktreeId)).size, 1);
  assert.equal(identities[0]?.gitSha, "abc");
});

test("canonicalKey/keyString compose the five-part cache identity", () => {
  const identity = repoIdentity({ root: "/work", remoteUrl: "git@example.com:a/b.git", gitSha: "deadbeef" });
  const key = canonicalKey(identity, "src/a.ts", "fn:abc");
  assert.equal(key.filePath, "src/a.ts");
  assert.equal(key.symbolId, "fn:abc");
  const text = keyString(key);
  assert.equal(text.split("|").length, 5);
  assert.match(text, /deadbeef/);
  assert.match(text, /src\/a\.ts/);
  assert.equal(
    keyString(canonicalKey(identity, "src/a.ts")),
    `${identity.namespace}|${identity.worktreeId}|deadbeef|src/a.ts|-`,
  );
});

test("normalizeRemoteUrl trims, strips .git and lowercases", () => {
  assert.equal(normalizeRemoteUrl("  GIT@GitHub.com:VX9K/Pi-Config.GIT  "), "github.com/vx9k/pi-config");
  assert.equal(normalizeRemoteUrl(""), "");
});

test("canonicalJson sorts object keys deterministically", () => {
  assert.equal(canonicalJson({ b: 1, a: 2 }), '{"a":2,"b":1}');
  assert.equal(canonicalJson({ a: 2, b: 1 }), canonicalJson({ b: 1, a: 2 }));
});
