import assert from "node:assert/strict";
import { test } from "node:test";
import { detectPlatform, type PlatformInfo } from "../../shared/platform.ts";
import {
  formatBytes,
  formatDrives,
  isHttpUrl,
  parseDf,
  parsePsDriveJson,
  planClipboardRead,
  planClipboardWrite,
  planDrives,
  planOpen,
  planReveal,
  planWslList,
  safeTarget,
  type DesktopOptions,
} from "../ops.ts";

function win(): PlatformInfo {
  return detectPlatform({
    platform: "win32",
    env: {
      USERPROFILE: "C:\\Users\\tester",
      SystemRoot: "C:\\Windows",
      PATHEXT: ".EXE;.CMD",
    },
  });
}

function mac(): PlatformInfo {
  return detectPlatform({ platform: "darwin", env: { HOME: "/Users/tester" } });
}

function lin(): PlatformInfo {
  return detectPlatform({ platform: "linux", env: { HOME: "/home/tester" } });
}

function options(platform: PlatformInfo, overrides: Partial<DesktopOptions> = {}): DesktopOptions {
  return {
    platform,
    pwsh: "C:\\Program Files\\PowerShell\\7\\pwsh.exe",
    powershell: "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe",
    clip: "C:\\Windows\\System32\\clip.exe",
    opener: platform.isWindows
      ? "C:\\Windows\\System32\\explorer.exe"
      : platform.isMacOS
        ? "/usr/bin/open"
        : "/usr/bin/xdg-open",
    ...overrides,
  };
}

test("clipboard plans are platform-specific and never interpolate text", () => {
  const windows = options(win());
  assert.deepEqual(planClipboardRead(windows)?.argv.slice(-1), ["Get-Clipboard -Raw"]);
  const write = planClipboardWrite({ ...windows, text: "hello; rm -rf /" });
  assert.equal(write?.argv[0], "C:\\Windows\\System32\\clip.exe");
  assert.equal(write.stdin, "hello; rm -rf /");
  assert.deepEqual(write.argv, ["C:\\Windows\\System32\\clip.exe"]);

  const macPlan = planClipboardWrite({ platform: mac(), text: "hi" });
  assert.deepEqual(macPlan, { argv: ["pbcopy"], stdin: "hi" });
  assert.deepEqual(planClipboardRead({ platform: mac() }), { argv: ["pbpaste"] });

  assert.deepEqual(planClipboardRead({ platform: lin(), clipboard: "wayland" }), {
    argv: ["wl-paste", "--no-newline"],
  });
  assert.deepEqual(planClipboardWrite({ platform: lin(), clipboard: "xclip", text: "x" }), {
    argv: ["xclip", "-selection", "clipboard", "-i"],
    stdin: "x",
  });
  assert.equal(planClipboardRead({ platform: lin(), clipboard: "none" }), undefined);
});

test("Windows clipboard write falls back to base64 PowerShell", () => {
  const plan = planClipboardWrite({ ...options(win()), clip: undefined, text: "a'b\"c" });
  assert.ok(plan);
  const command = plan.argv.at(-1) ?? "";
  assert.match(command, /FromBase64String\('([A-Za-z0-9+/=]+)'\)/);
  const encoded = /FromBase64String\('([A-Za-z0-9+/=]+)'\)/.exec(command)?.[1] ?? "";
  assert.equal(Buffer.from(encoded, "base64").toString("utf8"), "a'b\"c");
});

test("open and reveal use the platform handler", () => {
  const windows = options(win());
  const url = planOpen({ ...windows, target: "https://example.com/a?b=1" });
  assert.equal(url?.argv[0], "rundll32.exe");
  assert.equal(url.argv[1], "url.dll,FileProtocolHandler");
  assert.equal(url.argv[2], "https://example.com/a?b=1");
  const file = planOpen({ ...windows, target: "C:\\work\\a.txt" });
  assert.deepEqual(file?.argv, ["C:\\Windows\\System32\\explorer.exe", "C:\\work\\a.txt"]);
  const reveal = planReveal({ ...windows, target: "C:\\work\\a.txt" });
  assert.deepEqual(reveal?.argv, ["C:\\Windows\\System32\\explorer.exe", "/select,C:\\work\\a.txt"]);

  assert.deepEqual(planOpen({ platform: mac(), opener: "/usr/bin/open", target: "/tmp/a" }), {
    argv: ["/usr/bin/open", "/tmp/a"],
  });
  assert.deepEqual(planReveal({ platform: mac(), opener: "/usr/bin/open", target: "/tmp/a" }), {
    argv: ["/usr/bin/open", "-R", "/tmp/a"],
  });
  assert.deepEqual(planReveal({ platform: lin(), opener: "/usr/bin/xdg-open", target: "/home/tester/a" }), {
    argv: ["/usr/bin/xdg-open", "/home/tester"],
  });
});

test("unsafe targets are rejected", () => {
  assert.equal(safeTarget(undefined), undefined);
  assert.equal(safeTarget("   "), undefined);
  assert.equal(safeTarget("a\nb"), undefined);
  assert.equal(safeTarget("a\u0000b"), undefined);
  assert.equal(safeTarget("C:\\work\\a.txt"), "C:\\work\\a.txt");
  assert.equal(isHttpUrl("https://example.com"), true);
  assert.equal(isHttpUrl("file:///etc/passwd"), false);
});

test("drive plans and parsers", () => {
  assert.deepEqual(planDrives(options(win()))?.argv.slice(-1), [
    "Get-PSDrive -PSProvider FileSystem | Select-Object Name,Root,Used,Free | ConvertTo-Json -Compress",
  ]);
  assert.deepEqual(planDrives({ platform: lin() }), { argv: ["df", "-kP"] });

  const drives = parsePsDriveJson(
    JSON.stringify([
      { Name: "C", Root: "C:\\", Used: 100, Free: 200 },
      { Name: "D", Root: "D:\\", Used: "300", Free: "400" },
      { Name: "", Root: "X:\\" },
    ]),
  );
  assert.deepEqual(drives, [
    { name: "C", root: "C:\\", usedBytes: 100, freeBytes: 200 },
    { name: "D", root: "D:\\", usedBytes: 300, freeBytes: 400 },
  ]);
  assert.deepEqual(parsePsDriveJson(JSON.stringify({ Name: "C", Root: "C:\\", Used: 1, Free: 2 })), [
    { name: "C", root: "C:\\", usedBytes: 1, freeBytes: 2 },
  ]);
  assert.deepEqual(parsePsDriveJson("not json"), []);

  const df = parseDf(
    [
      "Filesystem 1024-blocks Used Available Capacity Mounted on",
      "/dev/sda1 1000 400 600 40% /",
      "tmpfs 100 0 100 0% /run",
    ].join("\n"),
  );
  assert.deepEqual(df, [
    { name: "/dev/sda1", root: "/", usedBytes: 409_600, freeBytes: 614_400 },
    { name: "tmpfs", root: "/run", usedBytes: 0, freeBytes: 102_400 },
  ]);
  assert.deepEqual(parseDf("garbage"), []);
});

test("formatting helpers", () => {
  assert.equal(formatBytes(undefined), "?");
  assert.equal(formatBytes(0), "0 B");
  assert.equal(formatBytes(1536), "1.5 KB");
  assert.equal(formatBytes(1024 * 1024 * 1024), "1 GB");
  assert.equal(formatDrives([]), "No filesystems reported.");
  assert.match(formatDrives([{ name: "C", root: "C:\\", usedBytes: 1024, freeBytes: 2048 }]), /C:\\ \(C\)/);
});

test("wsl listing is Windows-only", () => {
  assert.deepEqual(planWslList({ platform: win(), wsl: "C:\\Windows\\System32\\wsl.exe" })?.argv, [
    "C:\\Windows\\System32\\wsl.exe",
    "--list",
    "--verbose",
  ]);
  assert.equal(planWslList({ platform: mac(), wsl: "/usr/bin/wsl" }), undefined);
  assert.equal(planWslList({ platform: win() }), undefined);
});
