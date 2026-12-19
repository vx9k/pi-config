import assert from "node:assert/strict";
import { test } from "node:test";
import { resolveGhAuthToken, selectGhTokenFromEnv } from "../gh.ts";

test("GH_TOKEN wins over GITHUB_TOKEN and is trimmed", () => {
  assert.deepEqual(
    selectGhTokenFromEnv({ GH_TOKEN: "  primary  ", GITHUB_TOKEN: "secondary" }),
    { token: "primary", source: "env" },
  );
  assert.deepEqual(selectGhTokenFromEnv({ GITHUB_TOKEN: " fallback " }), {
    token: "fallback",
    source: "env",
  });
  assert.equal(selectGhTokenFromEnv({ GH_TOKEN: "   ", GITHUB_TOKEN: "" }), undefined);
});

test("environment token short-circuits gh executable discovery", () => {
  let lookedUp = false;
  const auth = resolveGhAuthToken({
    env: { GH_TOKEN: "env-token" },
    findExecutable: () => {
      lookedUp = true;
      return "/usr/bin/gh";
    },
  });
  assert.deepEqual(auth, { token: "env-token", source: "env" });
  assert.equal(lookedUp, false);
});

test("gh auth token output is parsed from the first non-empty line", () => {
  const calls: { executable: string; args: readonly string[]; env: NodeJS.ProcessEnv }[] = [];
  const auth = resolveGhAuthToken({
    env: {},
    findExecutable: () => "/usr/bin/gh",
    runCommand: (executable, args, env) => {
      calls.push({ executable, args, env });
      return "\n  cli-token  \nignored\n";
    },
  });
  assert.deepEqual(auth, { token: "cli-token", source: "gh-cli" });
  assert.equal(calls.length, 1);
  const call = calls[0];
  assert.ok(call);
  assert.equal(call.executable, "/usr/bin/gh");
  assert.deepEqual(call.args, ["auth", "token"]);
});

test("missing gh, empty output, throw and failure are all non-fatal", () => {
  assert.equal(resolveGhAuthToken({ env: {}, findExecutable: () => undefined }), undefined);
  assert.equal(
    resolveGhAuthToken({ env: {}, findExecutable: () => "/gh", runCommand: () => undefined }),
    undefined,
  );
  assert.equal(
    resolveGhAuthToken({
      env: {},
      findExecutable: () => "/gh",
      runCommand: () => {
        throw new Error("auth unavailable");
      },
    }),
    undefined,
  );
});
