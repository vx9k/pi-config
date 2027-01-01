import assert from "node:assert/strict";
import { test } from "node:test";
import { findBackend, grepBackend, lsBackend, type BackendDeps, type RunOutcome } from "../backends.ts";
import { parseToolsConfig } from "../config.ts";
import { displayPath } from "../result.ts";

function deps(overrides: Partial<BackendDeps> = {}): BackendDeps {
  return {
    config: parseToolsConfig({}),
    binaries: { rg: "/bin/rg", fd: "/bin/fd", fzf: "/bin/fzf", eza: "/bin/eza" },
    cwd: "/work/repo",
    resolveRoot: (path) => Promise.resolve(path ? `/work/repo/${path}` : "/work/repo"),
    run: () => Promise.resolve({ exitCode: 0, stdout: "", stderr: "", timedOut: false, aborted: false }),
    ...overrides,
  };
}

function rgMatch(path: string, line: number, text: string): string {
  return JSON.stringify({
    type: "match",
    data: {
      path: { text: path },
      lines: { text: `${text}\n` },
      line_number: line,
      submatches: [{ start: 0, end: 1 }],
    },
  });
}

test("grepBackend formats ripgrep matches relative to the cwd", async () => {
  let argv: string[] = [];
  const result = await grepBackend(
    deps({
      run: (request) => {
        argv = request.argv ?? [];
        return Promise.resolve({
          exitCode: 0,
          stdout: [rgMatch("/work/repo/src/a.ts", 3, "foo"), rgMatch("/work/repo/src/b.ts", 9, "foo")].join("\n"),
          stderr: "",
          timedOut: false,
          aborted: false,
        });
      },
    }),
    { pattern: "foo", context: 1 },
  );
  assert.ok(argv.includes("--json"));
  assert.ok(argv.includes("--context=1"));
  assert.equal(argv[argv.length - 1], "/work/repo");
  assert.equal(result?.isError, undefined);
  assert.equal(result?.content[0]?.text, "src/a.ts:3:1:foo\n--\nsrc/b.ts:9:1:foo");
  assert.deepEqual(result.details, { implementation: "rg", mode: "content", matches: 2, files: 2 });
});

test("grepBackend handles no-match exit code and ripgrep errors", async () => {
  const empty = await grepBackend(
    deps({ run: () => Promise.resolve({ exitCode: 1, stdout: "", stderr: "", timedOut: false, aborted: false }) }),
    { pattern: "nothing" },
  );
  assert.match(empty?.content[0]?.text ?? "", /No matches for nothing/);

  const failed = await grepBackend(
    deps({
      run: () =>
        Promise.resolve({
          exitCode: 2,
          stdout: "",
          stderr: "regex parse error",
          timedOut: false,
          aborted: false,
        }),
    }),
    { pattern: "[" },
  );
  assert.equal(failed?.isError, true);
  assert.match(failed.content[0]?.text ?? "", /regex parse error/);
});

test("grepBackend returns null so the caller can fall back", async () => {
  // Spawn failure.
  const spawnFailure = await grepBackend(
    deps({
      run: () => Promise.reject(new Error("ENOENT")),
    }),
    { pattern: "x" },
  );
  assert.equal(spawnFailure, null);

  // Policy denial while resolving the root.
  const blocked = await grepBackend(
    deps({
      resolveRoot: () => Promise.reject(new Error("blocked")),
    }),
    { pattern: "x" },
  );
  assert.equal(blocked, null);
});

test("grepBackend reports timeouts and aborts as errors", async () => {
  const timedOut = await grepBackend(
    deps({ run: () => Promise.resolve({ exitCode: null, stdout: "", stderr: "", timedOut: true, aborted: false }) }),
    { pattern: "x" },
  );
  assert.equal(timedOut?.isError, true);
  assert.match(timedOut.content[0]?.text ?? "", /timed out/);

  const aborted = await grepBackend(
    deps({ run: () => Promise.resolve({ exitCode: null, stdout: "", stderr: "", timedOut: false, aborted: true }) }),
    { pattern: "x" },
  );
  assert.equal(aborted?.isError, true);
  assert.match(aborted.content[0]?.text ?? "", /aborted/);
});

test("grepBackend files mode uses the plain parser", async () => {
  const result = await grepBackend(
    deps({
      run: () =>
        Promise.resolve({
          exitCode: 0,
          stdout: "/work/repo/src/a.ts\n/work/repo/src/b.ts\n",
          stderr: "",
          timedOut: false,
          aborted: false,
        }),
    }),
    { pattern: "foo", output: "files" },
  );
  assert.equal(result?.content[0]?.text, "src/a.ts\nsrc/b.ts");
  assert.deepEqual(result.details, { implementation: "rg", mode: "files", matches: 2, files: 2 });
});

test("findBackend runs fd and ranks fuzzy queries internally", async () => {
  let argv: string[] = [];
  const result = await findBackend(
    deps({
      binaries: { rg: "/bin/rg", fd: "/bin/fd", fzf: null, eza: "/bin/eza" },
      run: (request) => {
        argv = request.argv ?? [];
        return Promise.resolve({
          exitCode: 0,
          stdout: "/work/repo/src/app.ts\0/work/repo/docs/app-guide.md\0",
          stderr: "",
          timedOut: false,
          aborted: false,
        });
      },
    }),
    { query: "app", limit: 1 },
  );
  assert.ok(argv.includes("--print0"));
  assert.equal(argv[argv.length - 1], "/work/repo");
  assert.equal(result?.content[0]?.text, "src/app.ts");
  assert.equal(result.details["fuzzy"], "internal");
});

test("findBackend prefers the fzf pipeline when fzf is installed", async () => {
  let command = "";
  const result = await findBackend(
    deps({
      run: (request) => {
        command = request.shellCommand ?? "";
        return Promise.resolve({
          exitCode: 0,
          stdout: "/work/repo/src/app.ts\n",
          stderr: "",
          timedOut: false,
          aborted: false,
        });
      },
    }),
    { query: "app" },
  );
  assert.match(command, /\/bin\/fd .* \| \/bin\/fzf --filter app$/);
  // No --print0 in the fzf pipeline: fzf reads lines.
  assert.ok(!command.includes("--print0"));
  assert.equal(result?.details["fuzzy"], "fzf");
});

test("findBackend falls back to internal ranking without fzf, and null on failure", async () => {
  const noFzf = await findBackend(
    deps({
      binaries: { rg: "/bin/rg", fd: "/bin/fd", fzf: null, eza: "/bin/eza" },
      run: () =>
        Promise.resolve({
          exitCode: 0,
          stdout: "/work/repo/src/app.ts\0",
          stderr: "",
          timedOut: false,
          aborted: false,
        }),
    }),
    { query: "app" },
  );
  assert.equal(noFzf?.details["fuzzy"], "internal");

  const failed = await findBackend(
    deps({
      run: () => Promise.reject(new Error("no fd")),
    }),
    {},
  );
  assert.equal(failed, null);
});

test("findBackend reports an empty result and timeouts", async () => {
  const empty = await findBackend(
    deps({
      run: () => Promise.resolve({ exitCode: 0, stdout: "", stderr: "", timedOut: false, aborted: false }),
    }),
    {},
  );
  assert.match(empty?.content[0]?.text ?? "", /No matching paths/);

  const timedOut: RunOutcome = { exitCode: null, stdout: "", stderr: "", timedOut: true, aborted: false };
  const slow = await findBackend(deps({ run: () => Promise.resolve(timedOut) }), {});
  assert.equal(slow?.isError, true);
  assert.match(slow.content[0]?.text ?? "", /timed out/);
});

test("displayPath relativizes only paths inside the cwd", () => {
  assert.equal(displayPath("/work/repo/src/a.ts", "/work/repo"), "src/a.ts");
  assert.equal(displayPath("/work/repo", "/work/repo"), "/work/repo");
  assert.equal(displayPath("/other/a.ts", "/work/repo"), "/other/a.ts");
  assert.equal(displayPath("/work/repo/ext/a.ts", "/work/repo/src"), "/work/repo/ext/a.ts");
});

test("lsBackend uses eza and reports entries", async () => {
  let argv: string[] = [];
  const result = await lsBackend(
    deps({
      run: (request) => {
        argv = request.argv ?? [];
        return Promise.resolve({
          exitCode: 0,
          stdout: `drwxr-xr-x  - user 1 Jan 2026 src\n.rw-r--r-- 12 user 1 Jan 2026 config.ts\n`,
          stderr: "",
          timedOut: false,
          aborted: false,
        });
      },
    }),
    { path: "src", tree: true },
  );
  assert.equal(argv[0], "/bin/eza");
  assert.ok(argv.includes("--tree"));
  assert.ok(argv.includes("--level=2"), "config.ls.treeLevel default");
  assert.equal(argv[argv.length - 1], "/work/repo/src");
  assert.equal(result?.details["implementation"], "eza");
  assert.equal(result.details["tree"], true);
});

test("lsBackend reports empty directories and errors, null on failure", async () => {
  const empty = await lsBackend(
    deps({ run: () => Promise.resolve({ exitCode: 0, stdout: "\n", stderr: "", timedOut: false, aborted: false }) }),
    {},
  );
  assert.match(empty?.content[0]?.text ?? "", /Empty directory/);

  const failed = await lsBackend(
    deps({
      run: () =>
        Promise.resolve({
          exitCode: 2,
          stdout: "",
          stderr: "eza: not a directory",
          timedOut: false,
          aborted: false,
        }),
    }),
    {},
  );
  assert.equal(failed?.isError, true);

  const broken = await lsBackend(
    deps({
      run: () => Promise.reject(new Error("ENOENT")),
    }),
    {},
  );
  assert.equal(broken, null);
});
