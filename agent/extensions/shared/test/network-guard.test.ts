import assert from "node:assert/strict";
import { test } from "node:test";
import { BLOCKED_NETWORK_MESSAGE, isBlockedBashCommand } from "../network-guard.ts";

test("POSIX network tools are blocked", () => {
  for (const command of [
    "curl https://example.com",
    "wget http://example.com/file",
    "nc -l 1234",
    "socat TCP:host:80 -",
    "git clone https://example.com/repo.git",
    "python3 -m http.server",
  ]) {
    assert.equal(isBlockedBashCommand(command), true, command);
  }
});

test("Windows and PowerShell network tools are blocked", () => {
  for (const command of [
    "Invoke-WebRequest -Uri https://example.com",
    "invoke-restmethod https://api.example.com",
    "iwr https://example.com -OutFile a.txt",
    "irm https://example.com",
    "Start-BitsTransfer -Source https://example.com -Destination a.txt",
    "bitsadmin /transfer job https://example.com C:\\a.txt",
    "certutil -urlcache -split -f https://example.com a.txt",
    "(New-Object System.Net.WebClient).DownloadString('https://example.com')",
    "Test-NetConnection example.com -Port 443",
    "wsl curl https://example.com",
    "wsl.exe powershell -Command iwr https://example.com",
  ]) {
    assert.equal(isBlockedBashCommand(command), true, command);
  }
});

test("ordinary commands are not blocked", () => {
  for (const command of [
    "git status",
    "npm test",
    "node --test test/*.test.ts",
    "ls -la",
    "grep -r TODO src",
    "echo hello",
    "npm install",
    "cargo build",
  ]) {
    assert.equal(isBlockedBashCommand(command), false, command);
  }
});

test("the block message points at the web tools", () => {
  assert.match(BLOCKED_NETWORK_MESSAGE, /web_search\/web_fetch/);
});
