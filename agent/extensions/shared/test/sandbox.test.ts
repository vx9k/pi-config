import assert from "node:assert/strict";
import { test } from "node:test";
import { join } from "node:path";
import { globalGitConfigPaths } from "../sandbox.ts";

test("global git config covers both legacy and XDG locations", () => {
  assert.deepEqual(globalGitConfigPaths("/home/tester"), [
    join("/home/tester", ".gitconfig"),
    join("/home/tester", ".config", "git"),
  ]);
});

test("an explicit XDG_CONFIG_HOME wins over ~/.config", () => {
  assert.deepEqual(globalGitConfigPaths("/home/tester", "/xdg"), [
    join("/home/tester", ".gitconfig"),
    join("/xdg", "git"),
  ]);
  assert.deepEqual(globalGitConfigPaths("/home/tester", "  "), [
    join("/home/tester", ".gitconfig"),
    join("/home/tester", ".config", "git"),
  ]);
});
