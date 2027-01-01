import assert from "node:assert/strict";
import { test } from "node:test";
import { buildSeatbeltArgs, buildSeatbeltProfile, sbplString, type SeatbeltProfileOptions } from "../seatbelt.ts";

function options(overrides: Partial<SeatbeltProfileOptions> = {}): SeatbeltProfileOptions {
  return {
    workspace: "/Users/tester/proj",
    systemRoots: ["/usr/lib", "/System/Library", "/bin"],
    readableRoots: ["/Users/tester/data"],
    writableRoots: ["/Users/tester/proj"],
    denyPaths: ["/Users/tester/.ssh", "/Users/tester/.pi/agent/auth.json"],
    tempDir: "/var/folders/tmp",
    network: false,
    ...overrides,
  };
}

function ruleLine(profile: string, prefix: "(allow file-read*" | "(allow file-write*"): string {
  // The first matching line is `(allow file-read* (literal "/"))`; the
  // subpath rule with the granted roots comes later.
  return profile.split("\n").find((line) => line.startsWith(`${prefix} (subpath`)) ?? "";
}

test("seatbelt profile denies by default and allows runtime + granted roots", () => {
  const profile = buildSeatbeltProfile(options());
  assert.match(profile, /^\(version 1\)/);
  assert.match(profile, /\(deny default\)/);
  const readLine = ruleLine(profile, "(allow file-read*");
  const writeLine = ruleLine(profile, "(allow file-write*");
  assert.ok(readLine.includes('(subpath "/usr/lib")'), readLine);
  assert.ok(readLine.includes('(subpath "/Users/tester/data")'), readLine);
  assert.ok(writeLine.includes('(subpath "/Users/tester/proj")'), writeLine);
  assert.ok(writeLine.includes('(subpath "/var/folders/tmp")'), writeLine);
});

test("workspace is only writable when it is in writableRoots", () => {
  const readOnly = buildSeatbeltProfile(
    options({ readableRoots: ["/Users/tester/data", "/Users/tester/proj"], writableRoots: [] }),
  );
  assert.ok(!ruleLine(readOnly, "(allow file-write*").includes('(subpath "/Users/tester/proj")'));
  assert.ok(ruleLine(readOnly, "(allow file-read*").includes('(subpath "/Users/tester/proj")'));
});

test("deny rules come after allow rules so they win", () => {
  const profile = buildSeatbeltProfile(options());
  const allowIndex = profile.indexOf("(allow file-read*");
  const denyIndex = profile.indexOf("(deny file-read*");
  assert.ok(allowIndex >= 0);
  assert.ok(denyIndex > allowIndex, "deny rule must be last-match");
  assert.match(profile, /\(deny file-read\* .*"\/Users\/tester\/\.ssh"/);
  assert.match(profile, /\(deny file-write\* .*"\/Users\/tester\/\.ssh"/);
});

test("network is only allowed when requested", () => {
  assert.ok(!buildSeatbeltProfile(options()).includes("(allow network*)"));
  assert.ok(buildSeatbeltProfile(options({ network: true })).includes("(allow network*)"));
});

test("sbplString escapes quotes and backslashes", () => {
  assert.equal(sbplString("/a/b"), '"/a/b"');
  assert.equal(sbplString('/a/"b"'), '"/a/\\"b\\""');
  assert.equal(sbplString("C:\\x"), '"C:\\\\x"');
});

test("buildSeatbeltArgs wraps argv with sandbox-exec", () => {
  const args = buildSeatbeltArgs("(version 1)", ["/bin/bash", "-c", "ls"], "/usr/bin/sandbox-exec");
  assert.deepEqual(args, ["/usr/bin/sandbox-exec", "-p", "(version 1)", "/bin/bash", "-c", "ls"]);
});
