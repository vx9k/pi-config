import assert from "node:assert/strict";
import { test } from "node:test";
import { buildWslLaunch, decodeWslOutput, parseWslDistros, wslListArgs } from "../wsl.ts";

test("buildWslLaunch maps the cwd and forwards env", () => {
  const launch = buildWslLaunch({
    wslExe: "C:\\Windows\\System32\\wsl.exe",
    distro: "Ubuntu",
    workspace: "C:\\Users\\tester\\proj",
    cwd: "C:\\Users\\tester\\proj\\src",
    argv: ["bash", "-lc", "npm test"],
    env: [["PI_SESSION_ID", "abc"]],
  });
  assert.equal(launch.file, "C:\\Windows\\System32\\wsl.exe");
  assert.equal(launch.linuxCwd, "/mnt/c/Users/tester/proj/src");
  assert.equal(launch.linuxWorkspace, "/mnt/c/Users/tester/proj");
  assert.deepEqual(launch.args, [
    "-d",
    "Ubuntu",
    "--cd",
    "/mnt/c/Users/tester/proj/src",
    "--exec",
    "env",
    "PI_SESSION_ID=abc",
    "bash",
    "-lc",
    "npm test",
  ]);
});

test("buildWslLaunch omits distro and env when absent", () => {
  const launch = buildWslLaunch({
    wslExe: "wsl.exe",
    workspace: "D:\\work",
    cwd: "D:\\work",
    argv: ["true"],
  });
  assert.deepEqual(launch.args, ["--cd", "/mnt/d/work", "--exec", "true"]);
});

test("parseWslDistros handles UTF-16 output and default markers", () => {
  const utf16 = Buffer.from("Ubuntu\r\n* Debian (Default)\r\nkali-linux\r\n", "utf16le").toString("binary");
  assert.deepEqual(parseWslDistros(utf16), ["Ubuntu", "Debian", "kali-linux"]);
  assert.deepEqual(parseWslDistros("Ubuntu\nUbuntu\n"), ["Ubuntu"]);
  assert.deepEqual(parseWslDistros(""), []);
});

test("decodeWslOutput picks UTF-16 when NUL bytes dominate", () => {
  const utf16 = Buffer.from("Ubuntu\r\n", "utf16le");
  assert.equal(decodeWslOutput(utf16), "Ubuntu\r\n");
  assert.equal(decodeWslOutput(Buffer.from("plain text", "utf8")), "plain text");
  assert.equal(decodeWslOutput(Buffer.alloc(0)), "");
});

test("wslListArgs asks for a quiet distribution list", () => {
  assert.deepEqual(wslListArgs(), ["--list", "--quiet"]);
});
