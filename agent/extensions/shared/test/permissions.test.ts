import assert from "node:assert/strict";
import { test } from "node:test";
import {
  PermissionStore,
  describeGrant,
  isForbiddenRoot,
  modeSatisfies,
  parsePermissionState,
  parsePermissionStateText,
  permissionDeniedMessage,
  type PermissionPlatform,
  type PermissionStoreOptions,
} from "../permissions.ts";

const posix: PermissionPlatform = { isWindows: false, caseInsensitive: false, pathSeparator: "/" };
const win: PermissionPlatform = { isWindows: true, caseInsensitive: true, pathSeparator: "\\" };

function posixStore(overrides: Partial<PermissionStoreOptions> = {}): PermissionStore {
  return new PermissionStore({
    platform: posix,
    home: "/home/tester",
    protectedPaths: ["/home/tester/.ssh", "/home/tester/.pi/agent/auth.json"],
    forbiddenRoots: ["/"],
    maxGrants: 5,
    now: () => new Date("2026-01-02T03:04:05.000Z"),
    ...overrides,
  });
}

function winStore(): PermissionStore {
  return new PermissionStore({
    platform: win,
    home: "C:\\Users\\tester",
    protectedPaths: ["C:\\Users\\tester\\.ssh", "C:\\Users\\tester\\.aws"],
    forbiddenRoots: ["C:\\"],
  });
}

test("access is denied by default", () => {
  const store = posixStore();
  assert.equal(store.check("/home/tester/proj/a.txt", "read"), "denied");
  assert.equal(store.check("/home/tester/proj/a.txt", "write"), "denied");
  assert.deepEqual(store.grants(), []);
  assert.deepEqual(store.folders(), []);
});

test("write grants imply read, read grants do not imply write", () => {
  const store = posixStore();
  store.grant("/home/tester/proj", "read", "session", "prompt");
  assert.equal(store.check("/home/tester/proj/a.txt", "read"), "allowed");
  assert.equal(store.check("/home/tester/proj/a.txt", "write"), "denied");

  store.grant("/home/tester/proj", "write", "session", "prompt");
  assert.equal(store.check("/home/tester/proj/a.txt", "write"), "allowed");
  assert.equal(store.check("/home/tester/proj/a.txt", "read"), "allowed");
  assert.equal(store.grants().length, 1);
  assert.equal(modeSatisfies("write", "read"), true);
  assert.equal(modeSatisfies("read", "write"), false);
});

test("matching is case-insensitive on Windows and case-sensitive on POSIX", () => {
  const store = winStore();
  store.grant("C:\\Work\\Proj", "write", "session", "cli");
  assert.equal(store.check("c:\\work\\proj\\src\\a.ts", "write"), "allowed");
  assert.equal(store.check("C:\\Work\\Proj2\\a.ts", "write"), "denied");

  const posixCase = posixStore();
  posixCase.grant("/home/tester/Proj", "write", "session", "cli");
  assert.equal(posixCase.check("/home/tester/proj/a.txt", "write"), "denied");
  assert.equal(posixCase.key("/A/B", "read"), posixCase.key("/A/B", "read"));
});

test("protected credential paths can never be granted", () => {
  const store = posixStore();
  assert.equal(store.isProtected("/home/tester/.ssh/id_ed25519"), true);
  assert.equal(store.grant("/home/tester/.ssh", "read", "always", "cli"), undefined);
  assert.equal(store.trustFolder("/home/tester/.ssh", "read", "always", "prompt"), undefined);
  // Even a stale persisted grant never wins over protection.
  const stale = new PermissionStore(
    {
      platform: posix,
      home: "/home/tester",
      protectedPaths: ["/home/tester/.ssh"],
      forbiddenRoots: ["/"],
    },
    {
      version: 1,
      folders: [],
      grants: [{ path: "/home/tester/.ssh", mode: "write", scope: "always", source: "cli", addedAt: "2026-01-01" }],
    },
  );
  assert.equal(stale.check("/home/tester/.ssh/id_ed25519", "read"), "protected");
  assert.match(
    permissionDeniedMessage("/home/tester/.ssh/id_ed25519", "read", "protected"),
    /protected credential path/,
  );
});

test("root and drive roots cannot be granted; home needs an explicit trust decision", () => {
  assert.equal(isForbiddenRoot("/", { platform: posix }), true);
  assert.equal(isForbiddenRoot("/home/tester", { platform: posix }), false);
  assert.equal(isForbiddenRoot("/home/tester/proj", { platform: posix }), false);
  assert.equal(isForbiddenRoot("C:\\", { platform: win }), true);
  assert.equal(isForbiddenRoot("c:\\users\\tester", { platform: win }), false);
  assert.equal(isForbiddenRoot("D:\\", { platform: win }), true);
  assert.equal(isForbiddenRoot("D:\\data", { platform: win }), false);
  assert.equal(isForbiddenRoot("C:\\work", { platform: win }), false);

  const store = posixStore();
  assert.equal(store.grant("/", "write", "always", "cli"), undefined);
  // pi is often started from $HOME, so trusting it is allowed (the prompt warns).
  assert.ok(store.grant("/home/tester", "write", "always", "cli"));
  assert.ok(store.trustFolder("/home/tester", "read", "session", "prompt"));
});

test("folder trust grants a subtree with the chosen access", () => {
  const store = posixStore();
  const folder = store.trustFolder("/home/tester/proj", "read", "session", "prompt");
  assert.equal(folder?.access, "read");
  assert.equal(store.isTrustedFolder("/home/tester/proj/src/a.ts"), true);
  assert.equal(store.isTrustedFolder("/home/tester/proj2/a.ts"), false);
  assert.equal(store.check("/home/tester/proj/src/a.ts", "read"), "allowed");
  assert.equal(store.check("/home/tester/proj/src/a.ts", "write"), "denied");

  store.trustFolder("/home/tester/proj", "write", "session", "prompt");
  assert.equal(store.check("/home/tester/proj/src/a.ts", "write"), "allowed");
  assert.equal(store.folderAccess("/home/tester/proj/src/a.ts"), "write");
  assert.equal(store.folderAccess("/elsewhere"), undefined);
});

test("revoke removes grants beneath a prefix and remember promotes session grants", () => {
  const store = posixStore();
  store.grant("/home/tester/proj", "write", "session", "cli");
  store.grant("/home/tester/other", "read", "session", "cli");
  assert.equal(store.revoke("/home/tester/proj"), true);
  assert.equal(store.check("/home/tester/proj/a.txt", "write"), "denied");
  assert.equal(store.check("/home/tester/other/a.txt", "read"), "allowed");
  assert.equal(store.revoke("/nope"), false);

  assert.equal(store.remember("/home/tester/other"), true);
  const persisted = store.toJSON();
  assert.equal(persisted.grants.length, 1);
  assert.equal(persisted.grants[0]?.scope, "always");
  assert.equal(store.remember("/missing"), false);
});

test("session grants are cleared but persisted grants survive restarts", () => {
  const store = posixStore();
  store.grant("/home/tester/keep", "read", "always", "cli");
  store.grant("/home/tester/temp", "write", "session", "prompt");
  const reloaded = new PermissionStore(
    {
      platform: posix,
      home: "/home/tester",
      protectedPaths: [],
      forbiddenRoots: ["/"],
    },
    parsePermissionState(JSON.parse(JSON.stringify(store.toJSON()))),
  );
  assert.equal(reloaded.check("/home/tester/keep/a", "read"), "allowed");
  assert.equal(reloaded.check("/home/tester/temp/a", "write"), "denied");

  reloaded.clearSession();
  assert.equal(reloaded.check("/home/tester/keep/a", "read"), "allowed");
});

test("grant count is capped", () => {
  const store = posixStore({ maxGrants: 2 });
  assert.ok(store.grant("/home/tester/a", "read", "session", "cli"));
  assert.ok(store.grant("/home/tester/b", "read", "session", "cli"));
  assert.equal(store.grant("/home/tester/c", "read", "session", "cli"), undefined);
});

test("parsePermissionStateText tolerates a UTF-8 BOM", () => {
  const json = JSON.stringify({
    version: 1,
    folders: [
      { path: "/home/tester/proj", access: "write", scope: "always", source: "config", trustedAt: "2026-01-01" },
    ],
    grants: [],
  });
  const parsed = parsePermissionStateText(`\uFEFF${json}`);
  assert.equal(parsed.folders.length, 1);
  assert.equal(parsePermissionStateText(json).folders.length, 1);
});

test("parsePermissionState drops malformed entries", () => {
  const parsed = parsePermissionState({
    folders: [
      { path: "/a", access: "write", scope: "always", source: "prompt", trustedAt: "2026-01-01" },
      { path: 42, access: "write", scope: "always", source: "prompt" },
      { path: "/b", access: "execute", scope: "always", source: "prompt" },
    ],
    grants: [
      { path: "/c", mode: "read", scope: "session", source: "cli", addedAt: "2026-01-01" },
      { path: "/d", mode: "read", scope: "forever", source: "cli" },
      { path: "/e", mode: "read", scope: "always", source: "unknown" },
    ],
  });
  assert.equal(parsed.folders.length, 1);
  assert.equal(parsed.grants.length, 1);
  const [first] = parsed.grants;
  assert.ok(first);
  assert.equal(describeGrant(first).includes("/c"), true);
});
