import assert from "node:assert/strict";
import { test } from "node:test";
import { resolveGhAuthToken, selectGhTokenFromEnv } from "../../shared/gh.ts";
import {
  buildGhArgs,
  parseGhVersion,
  parseGitRemote,
  validateGhEndpoint,
  validateGhFieldKey,
  validateGhHeader,
  validateGhRepo,
  validateGhTarget,
} from "../gh.ts";

test("gh token resolves from env then host gh auth token", () => {
  assert.deepEqual(selectGhTokenFromEnv({ GH_TOKEN: "  abc  " }), { token: "abc", source: "env" });
  assert.deepEqual(selectGhTokenFromEnv({ GITHUB_TOKEN: "def" }), { token: "def", source: "env" });
  assert.equal(selectGhTokenFromEnv({}), undefined);
  assert.deepEqual(
    resolveGhAuthToken({
      env: {},
      findExecutable: () => "/bin/gh",
      runCommand: (_exe, args) => {
        assert.deepEqual(args, ["auth", "token"]);
        return "tok-from-keyring\n";
      },
    }),
    { token: "tok-from-keyring", source: "gh-cli" },
  );
  assert.equal(
    resolveGhAuthToken({
      env: {},
      findExecutable: () => "/bin/gh",
      runCommand: () => "",
    }),
    undefined,
  );
  assert.equal(resolveGhAuthToken({ env: {}, findExecutable: () => undefined, runCommand: () => "never" }), undefined);
});

test("gh validators reject option-like/unsafe inputs", () => {
  assert.equal(validateGhRepo("octocat/Hello-World"), "octocat/Hello-World");
  assert.equal(validateGhTarget(42), "42");
  assert.equal(
    validateGhTarget("https://github.com/octocat/Hello-World/pull/1"),
    "https://github.com/octocat/Hello-World/pull/1",
  );
  assert.equal(validateGhEndpoint("repos/octocat/Hello-World"), "/repos/octocat/Hello-World");
  assert.equal(
    validateGhEndpoint("/search/issues?q=repo:octocat/Hello-World"),
    "/search/issues?q=repo:octocat/Hello-World",
  );
  assert.equal(validateGhFieldKey("body"), "body");
  assert.equal(validateGhHeader("Accept: application/vnd.github+json"), "Accept: application/vnd.github+json");
  assert.throws(() => validateGhRepo("-bad"), /Invalid/);
  assert.throws(() => validateGhRepo("not-a-repo"), /Invalid/);
  assert.throws(() => validateGhTarget("-1"), /Invalid/);
  assert.throws(() => validateGhEndpoint("--method"), /Invalid/);
  assert.throws(() => validateGhEndpoint("https://evil.example/x"), /Invalid/);
  assert.throws(() => validateGhEndpoint("/repos/../user"), /Invalid/);
  assert.throws(() => validateGhFieldKey("-F"), /Invalid/);
  assert.throws(() => validateGhHeader("bad\nheader"), /Invalid/);
});

test("gh command builders cover structured actions without shell interpolation", () => {
  assert.deepEqual(buildGhArgs({ action: "auth_status" }), ["auth", "status"]);
  assert.deepEqual(buildGhArgs({ action: "repo_view", repo: "octocat/Hello-World" }), [
    "repo",
    "view",
    "octocat/Hello-World",
  ]);
  assert.deepEqual(
    buildGhArgs({
      action: "pr_list",
      repo: "octocat/Hello-World",
      state: "open",
      limit: 15,
      search: "is:draft",
    }),
    ["pr", "list", "--repo", "octocat/Hello-World", "--state", "open", "--limit", "15", "--search", "is:draft"],
  );
  assert.deepEqual(
    buildGhArgs({
      action: "pr_create",
      repo: "octocat/Hello-World",
      title: "Add thing",
      body: "Body text",
      base: "main",
      head: "feature/x",
      draft: true,
    }),
    [
      "pr",
      "create",
      "--repo",
      "octocat/Hello-World",
      "--title",
      "Add thing",
      "--body",
      "Body text",
      "--base",
      "main",
      "--head",
      "feature/x",
      "--draft",
    ],
  );
  assert.deepEqual(
    buildGhArgs({ action: "pr_merge", target: 12, mergeMethod: "squash", auto: true, deleteBranch: true }),
    ["pr", "merge", "12", "--squash", "--auto", "--delete-branch"],
  );
  assert.deepEqual(buildGhArgs({ action: "issue_create", title: "Bug", body: "", labels: ["bug", "triage"] }), [
    "issue",
    "create",
    "--title",
    "Bug",
    "--body",
    "",
    "--label",
    "bug",
    "--label",
    "triage",
  ]);
  assert.deepEqual(
    buildGhArgs({
      action: "api",
      method: "POST",
      endpoint: "/repos/octocat/Hello-World/issues/1/comments",
      fields: { body: "hi", n: 2, flag: true, nothing: null },
      headers: ["Accept: application/vnd.github+json"],
    }),
    [
      "api",
      "--method",
      "POST",
      "-H",
      "Accept: application/vnd.github+json",
      "-f",
      "body=hi",
      "-F",
      "n=2",
      "-F",
      "flag=true",
      "-F",
      "nothing=null",
      "/repos/octocat/Hello-World/issues/1/comments",
    ],
  );
  assert.deepEqual(buildGhArgs({ action: "raw", args: ["api", "user"] }), ["api", "user"]);
  assert.deepEqual(buildGhArgs({ action: "run", command: "release", args: ["list", "--limit", "5"] }), [
    "release",
    "list",
    "--limit",
    "5",
  ]);
  assert.deepEqual(buildGhArgs({ action: "help" }), ["help"]);
  assert.deepEqual(buildGhArgs({ action: "help", topic: "release create" }), ["help", "release", "create"]);
  assert.throws(() => buildGhArgs({ action: "run" }), /requires a command/);
  assert.throws(() => buildGhArgs({ action: "run", command: "--version" }), /Invalid gh command/);
  assert.throws(() => buildGhArgs({ action: "run", command: "release", args: ["bad\narg"] }), /Invalid gh argument/);
  assert.throws(() => buildGhArgs({ action: "help", topic: "release; rm" }), /Invalid gh help topic/);
  assert.throws(() => buildGhArgs({ action: "help", topic: "one two three four five" }), /too long/);
  assert.deepEqual(buildGhArgs({ action: "pr_create", title: "x" }), ["pr", "create", "--title", "x", "--body", ""]);
  assert.throws(() => buildGhArgs({ action: "api" }), /requires an endpoint/);
  assert.throws(() => buildGhArgs({ action: "pr_list", state: "bogus" }), /Invalid state/);
  assert.throws(() => buildGhArgs({ action: "pr_list", limit: 101 }), /limit/);
  assert.throws(() => buildGhArgs({ action: "raw", args: ["bad\narg"] }), /Invalid raw/);
  assert.throws(() => buildGhArgs({ action: "nope" }), /Unsupported gh action/);
});

test("gh version/remote parsing handles common formats", () => {
  assert.equal(parseGhVersion("gh version 2.108.0 (2026-12-16)\nhttps://github.com/cli/cli/releases"), "2.108.0");
  assert.equal(parseGhVersion("not a version"), null);
  assert.deepEqual(parseGitRemote("git@github.com:octocat/Hello-World.git"), {
    host: "github.com",
    repo: "octocat/Hello-World",
    url: "git@github.com:octocat/Hello-World.git",
  });
  assert.deepEqual(parseGitRemote("https://github.com/octocat/Hello-World.git"), {
    host: "github.com",
    repo: "octocat/Hello-World",
    url: "https://github.com/octocat/Hello-World.git",
  });
  assert.deepEqual(parseGitRemote("ssh://git@github.com/octocat/Hello-World.git"), {
    host: "github.com",
    repo: "octocat/Hello-World",
    url: "ssh://git@github.com/octocat/Hello-World.git",
  });
  assert.equal(parseGitRemote("/home/user/repo"), undefined);
  assert.equal(parseGitRemote("git@github.com:octocat"), undefined);
});
