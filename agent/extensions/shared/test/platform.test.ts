import assert from "node:assert/strict";
import { test } from "node:test";
import {
  buildSandboxEnv,
  detectCapabilities,
  detectPlatform,
  expandEnvVars,
  isInsidePath,
  isSecretEnvKey,
  isWindowsReservedName,
  killTreeSteps,
  normalizePathForCompare,
  planProcessLaunch,
  protectedSecretPaths,
  quoteCmdArg,
  quotePosixArg,
  quotePowerShellArg,
  resolveExecutable,
  samePath,
  shellInvocation,
  splitPathList,
  stripWindowsLongPathPrefix,
  systemReadRoots,
  toMsysPath,
  toWslPath,
  windowsAlternateDataStream,
  type ExecutableLookup,
  type PlatformInfo,
} from "../platform.ts";

const winEnv = {
  USERPROFILE: "C:\\Users\\tester",
  HOMEDRIVE: "C:",
  HOMEPATH: "\\Users\\tester",
  PATHEXT: ".COM;.EXE;.BAT;.CMD",
  SystemRoot: "C:\\Windows",
  SystemDrive: "C:",
  ProgramFiles: "C:\\Program Files",
  "ProgramFiles(x86)": "C:\\Program Files (x86)",
  ProgramData: "C:\\ProgramData",
  LOCALAPPDATA: "C:\\Users\\tester\\AppData\\Local",
  APPDATA: "C:\\Users\\tester\\AppData\\Roaming",
  COMSPEC: "C:\\Windows\\System32\\cmd.exe",
  PATH: "C:\\Windows\\System32;C:\\Program Files\\Git\\cmd",
};

function windows(): PlatformInfo {
  return detectPlatform({ platform: "win32", env: winEnv, arch: "x64" });
}

function macos(): PlatformInfo {
  return detectPlatform({
    platform: "darwin",
    env: { HOME: "/Users/tester", PATH: "/usr/bin:/bin", TMPDIR: "/var/folders/x" },
    arch: "arm64",
  });
}

function linux(): PlatformInfo {
  return detectPlatform({ platform: "linux", env: { HOME: "/home/tester", PATH: "/usr/bin:/bin" }, arch: "x64" });
}

function lookupWith(entries: Record<string, "exe" | "dir">): ExecutableLookup {
  return {
    exists: (path) => entries[path] !== undefined,
    isDirectory: (path) => entries[path] === "dir",
    isExecutable: (path) => entries[path] === "exe",
  };
}

test("detectPlatform identifies windows, macOS and linux semantics", () => {
  const win = windows();
  assert.equal(win.os, "windows");
  assert.equal(win.pathSeparator, "\\");
  assert.equal(win.pathDelimiter, ";");
  assert.equal(win.caseInsensitive, true);
  assert.deepEqual(win.exeExtensions, [".com", ".exe", ".bat", ".cmd"]);
  assert.equal(win.home, "C:\\Users\\tester");
  assert.equal(win.tempDir, "C:\\Windows\\Temp");

  const mac = macos();
  assert.equal(mac.os, "macos");
  assert.equal(mac.pathSeparator, "/");
  assert.equal(mac.pathDelimiter, ":");
  assert.equal(mac.caseInsensitive, true);
  assert.deepEqual(mac.exeExtensions, []);

  const lin = linux();
  assert.equal(lin.os, "linux");
  assert.equal(lin.caseInsensitive, false);
  assert.equal(lin.isWsl, false);

  const wsl = detectPlatform({ platform: "linux", env: { HOME: "/home/t", WSL_DISTRO_NAME: "Ubuntu" } });
  assert.equal(wsl.isWsl, true);
});

test("path list splitting and joining use the platform delimiter", () => {
  assert.deepEqual(splitPathList("C:\\a;C:\\b;", windows()), ["C:\\a", "C:\\b"]);
  assert.deepEqual(splitPathList("/a:/b", linux()), ["/a", "/b"]);
  assert.deepEqual(splitPathList("", linux()), []);
});

test("path comparison is case-insensitive on Windows and macOS, case-sensitive on Linux", () => {
  const win = windows();
  assert.equal(samePath("C:\\Users\\Tester\\x", "c:\\users\\tester\\X", win), true);
  assert.equal(isInsidePath("C:\\Users\\tester\\proj\\src", "C:\\Users\\tester\\proj", win), true);
  assert.equal(isInsidePath("C:\\Users\\tester\\proj2", "C:\\Users\\tester\\proj", win), false);
  assert.equal(isInsidePath("C:\\Users\\tester\\proj", "C:\\Users\\tester\\proj", win), true);
  assert.equal(normalizePathForCompare("C:\\Users\\tester\\proj\\", win), "c:\\users\\tester\\proj");
  assert.equal(stripWindowsLongPathPrefix("\\\\?\\C:\\a\\b"), "C:\\a\\b");
  assert.equal(stripWindowsLongPathPrefix("\\\\?\\UNC\\server\\share"), "\\\\server\\share");

  const lin = linux();
  assert.equal(samePath("/home/Tester/x", "/home/tester/x", lin), false);
  assert.equal(samePath("/home/tester/x/", "/home/tester/x", lin), true);
});

test("Windows shape helpers reject device names, ADS, and trailing aliases", () => {
  assert.equal(isWindowsReservedName("nul"), true);
  assert.equal(isWindowsReservedName("COM1.txt"), true);
  assert.equal(isWindowsReservedName("auxiliary"), false);
  assert.equal(isWindowsReservedName("normal.txt"), false);
  assert.equal(windowsAlternateDataStream("C:\\a\\file.txt:secret"), "secret");
  assert.equal(windowsAlternateDataStream("C:\\a\\file.txt"), undefined);
  assert.equal(windowsAlternateDataStream("C:\\dir:odd"), "odd");
});

test("toMsysPath and toWslPath map Windows paths", () => {
  assert.equal(toMsysPath("C:\\Users\\tester\\proj"), "/c/Users/tester/proj");
  assert.equal(toMsysPath("D:\\"), "/d/");
  assert.equal(toWslPath("C:\\Users\\tester\\proj"), "/mnt/c/Users/tester/proj");
  assert.equal(toWslPath("D:\\data", "/mnt2"), "/mnt2/d/data");
  assert.equal(toWslPath("\\\\wsl$\\Ubuntu\\home\\t"), "/home/t");
});

test("expandEnvVars handles %VAR%, $VAR and ~ on every platform", () => {
  const win = windows();
  assert.equal(expandEnvVars("%USERPROFILE%\\proj", win), "C:\\Users\\tester\\proj");
  assert.equal(expandEnvVars("~/proj", win), "C:\\Users\\tester\\proj");
  assert.equal(expandEnvVars("~", win), "C:\\Users\\tester");
  const lin = linux();
  assert.equal(expandEnvVars("$HOME/proj", lin), "/home/tester/proj");
  assert.equal(expandEnvVars("$MISSING/x", lin), "$MISSING/x");
});

test("secret env detection covers tokens, keys, and passwords", () => {
  assert.equal(isSecretEnvKey("GH_TOKEN"), true);
  assert.equal(isSecretEnvKey("GITHUB_TOKEN"), true);
  assert.equal(isSecretEnvKey("OPENAI_API_KEY"), true);
  assert.equal(isSecretEnvKey("MY_SECRET_VALUE"), true);
  assert.equal(isSecretEnvKey("DB_PASSWORD"), true);
  assert.equal(isSecretEnvKey("PATH"), false);
  assert.equal(isSecretEnvKey("MONKEY"), false);
});

test("buildSandboxEnv drops secrets and sets platform home/temp/PATH", () => {
  const win = windows();
  const env = Object.fromEntries(
    buildSandboxEnv({
      info: win,
      user: "tester",
      home: "C:\\Users\\tester",
      tempDir: "C:\\Users\\tester\\AppData\\Local\\Temp\\pi",
      sourceEnv: {
        PATH: winEnv.PATH,
        USERPROFILE: winEnv.USERPROFILE,
        GH_TOKEN: "secret",
        OPENAI_API_KEY: "secret",
        SystemRoot: winEnv.SystemRoot,
        COMSPEC: winEnv.COMSPEC,
      },
      overrides: { Path: "C:\\Windows\\System32" },
    }),
  );
  assert.equal(env["GH_TOKEN"], undefined);
  assert.equal(env["OPENAI_API_KEY"], undefined);
  assert.equal(env["USERPROFILE"], "C:\\Users\\tester");
  assert.equal(env["USERNAME"], "tester");
  assert.equal(env["TEMP"], "C:\\Users\\tester\\AppData\\Local\\Temp\\pi");
  assert.equal(env["Path"], "C:\\Windows\\System32");
  assert.equal(env["PATH"], undefined);
  assert.equal(env["SystemRoot"], "C:\\Windows");

  const posix = Object.fromEntries(
    buildSandboxEnv({
      info: linux(),
      user: "tester",
      home: "/home/tester",
      tempDir: "/tmp/pi",
      sourceEnv: { PATH: "/usr/bin", HOME: "/home/tester", AWS_SECRET_ACCESS_KEY: "x" },
    }),
  );
  assert.equal(posix["AWS_SECRET_ACCESS_KEY"], undefined);
  assert.equal(posix["HOME"], "/home/tester");
  assert.equal(posix["SHELL"], "/bin/sh");
  assert.equal(posix["TMPDIR"], "/tmp/pi");
});

test("resolveExecutable follows PATHEXT on Windows and exact names on POSIX", () => {
  const win = windows();
  const winLookup = lookupWith({
    "C:\\tools\\git.exe": "exe",
    "C:\\tools\\npm.cmd": "exe",
    "C:\\tools\\notdir": "exe",
  });
  const git = resolveExecutable("git", win, winLookup, { env: { ...winEnv, PATH: "C:\\tools" } });
  assert.equal(git?.path, "C:\\tools\\git.exe");
  assert.equal(git.extension, ".exe");
  assert.equal(git.script, false);
  const npm = resolveExecutable("npm", win, winLookup, { env: { ...winEnv, PATH: "C:\\tools" } });
  assert.equal(npm?.path, "C:\\tools\\npm.cmd");
  assert.equal(npm.script, true);
  assert.equal(resolveExecutable("missing", win, winLookup, { env: { ...winEnv, PATH: "C:\\tools" } }), undefined);

  const lin = linux();
  const linLookup = lookupWith({ "/usr/bin/git": "exe", "/usr/bin/node": "exe" });
  assert.equal(resolveExecutable("git", lin, linLookup, { env: { PATH: "/usr/bin" } })?.path, "/usr/bin/git");
  assert.equal(resolveExecutable("git.exe", lin, linLookup, { env: { PATH: "/usr/bin" } }), undefined);

  // Absolute paths and explicit directories work too.
  assert.equal(resolveExecutable("C:\\tools\\git.exe", win, winLookup, { env: winEnv })?.path, "C:\\tools\\git.exe");
});

test("planProcessLaunch wraps Windows .cmd shims in cmd.exe", () => {
  const win = windows();
  const lookup = lookupWith({ "C:\\tools\\npm.cmd": "exe", "C:\\tools\\git.exe": "exe" });
  const shim = planProcessLaunch(["npm", "run", "test"], win, lookup, { env: { ...winEnv, PATH: "C:\\tools" } });
  assert.equal(shim.file, "C:\\Windows\\System32\\cmd.exe");
  assert.equal(shim.shell, true);
  assert.equal(shim.args[0], "/d");
  assert.equal(shim.args[1], "/s");
  assert.equal(shim.args[2], "/c");
  assert.match(shim.args[3] ?? "", /npm\.cmd/);

  const native = planProcessLaunch(["git", "status"], win, lookup, { env: { ...winEnv, PATH: "C:\\tools" } });
  assert.equal(native.file, "C:\\tools\\git.exe");
  assert.deepEqual(native.args, ["status"]);
  assert.equal(native.shell, false);

  const lin = linux();
  const posixLaunch = planProcessLaunch(["git", "status"], lin, lookupWith({ "/usr/bin/git": "exe" }), {
    env: { PATH: "/usr/bin" },
  });
  assert.equal(posixLaunch.file, "/usr/bin/git");
  assert.equal(posixLaunch.shell, false);
});

test("shell quoting differs per shell family", () => {
  assert.equal(quotePosixArg("hello world"), "'hello world'");
  assert.equal(quotePosixArg("simple/path"), "simple/path");
  assert.equal(quotePowerShellArg("it's"), "'it''s'");
  assert.equal(quoteCmdArg("hello world"), '"hello world"');
  assert.equal(quoteCmdArg(""), '""');
});

test("shellInvocation builds the right argv per shell", () => {
  const win = windows();
  const pwsh = shellInvocation({ family: "pwsh", path: "C:\\Program Files\\PowerShell\\7\\pwsh.exe" }, "Get-Date", win);
  assert.equal(pwsh[0], "C:\\Program Files\\PowerShell\\7\\pwsh.exe");
  assert.ok(pwsh.includes("-NoProfile"));
  assert.equal(pwsh.at(-2), "-Command");
  assert.equal(pwsh.at(-1), "Get-Date");

  const cmd = shellInvocation({ family: "cmd", path: "C:\\Windows\\System32\\cmd.exe" }, "dir", win);
  assert.deepEqual(cmd, ["C:\\Windows\\System32\\cmd.exe", "/d", "/s", "/c", "dir"]);

  const bash = shellInvocation({ family: "bash", path: "/bin/bash" }, "ls", linux());
  assert.deepEqual(bash, ["/bin/bash", "-c", "ls"]);
});

test("killTreeSteps uses taskkill on Windows and signals on POSIX", () => {
  assert.deepEqual(killTreeSteps(1234, windows(), 1000), [
    { file: "taskkill.exe", args: ["/PID", "1234", "/T"] },
    { file: "taskkill.exe", args: ["/PID", "1234", "/T", "/F"] },
  ]);
  assert.deepEqual(killTreeSteps(1234, windows(), 0), [{ file: "taskkill.exe", args: ["/PID", "1234", "/T", "/F"] }]);
  assert.deepEqual(killTreeSteps(42, linux(), 1000), [
    { file: "kill", args: ["-TERM", "42"] },
    { file: "kill", args: ["-KILL", "42"] },
  ]);
  assert.deepEqual(killTreeSteps(0, linux(), 1000), []);
});

test("systemReadRoots and protectedSecretPaths are platform-specific", () => {
  const winRoots = systemReadRoots(windows(), { nodeDir: "C:\\Program Files\\nodejs" });
  assert.ok(winRoots.includes("C:\\Windows"));
  assert.ok(winRoots.includes("C:\\Program Files"));
  assert.ok(winRoots.includes("C:\\Program Files\\nodejs"));
  assert.ok(!winRoots.some((root) => root === "/usr"));

  const macRoots = systemReadRoots(macos());
  assert.ok(macRoots.includes("/System"));
  assert.ok(macRoots.includes("/opt/homebrew"));

  const linRoots = systemReadRoots(linux());
  assert.ok(linRoots.includes("/usr"));
  assert.ok(linRoots.includes("/nix"));

  const winSecrets = protectedSecretPaths(windows(), {
    agentDir: "C:\\Users\\tester\\.pi\\agent",
    home: "C:\\Users\\tester",
  });
  assert.ok(
    winSecrets.some((path) => /gh[\\/]hosts\.yml$/i.test(path)),
    `expected a gh hosts.yml entry in ${winSecrets.join(", ")}`,
  );
  assert.ok(winSecrets.some((path) => /\.ssh$/i.test(path)));
  assert.ok(winSecrets.some((path) => /auth\.json$/i.test(path)));

  const macSecrets = protectedSecretPaths(macos(), { agentDir: "/Users/tester/.pi/agent", home: "/Users/tester" });
  assert.ok(macSecrets.some((path) => path.includes("Library/Keychains")));
});

test("a probe finds shells the filesystem cannot stat (Windows Store aliases)", () => {
  const win = windows();
  const empty = lookupWith({});
  assert.equal(resolveExecutable("pwsh", win, empty, { env: { ...winEnv, PATH: "C:\\tools" } }), undefined);
  const probed = resolveExecutable("pwsh", win, empty, {
    env: { ...winEnv, PATH: "C:\\tools" },
    probe: (name) => (name === "pwsh" ? "pwsh.exe" : undefined),
  });
  assert.equal(probed?.path, "pwsh.exe");
  assert.equal(probed.extension, ".exe");

  const caps = detectCapabilities(win, empty, {
    env: { ...winEnv, PATH: "C:\\tools" },
    probe: (name) => (name.startsWith("pwsh") ? "pwsh.exe" : undefined),
  });
  assert.equal(caps.pwsh, "pwsh.exe");
});

test("detectCapabilities reports the platform backend and desktop integrations", () => {
  const win = windows();
  const winCaps = detectCapabilities(
    win,
    lookupWith({
      "C:\\Program Files\\PowerShell\\7\\pwsh.exe": "exe",
      "C:\\Windows\\System32\\cmd.exe": "exe",
      "C:\\Windows\\System32\\explorer.exe": "exe",
      "C:\\Windows\\System32\\wsl.exe": "exe",
      "C:\\Program Files\\Git\\bin\\bash.exe": "exe",
    }),
    { env: winEnv },
  );
  assert.equal(winCaps.backend, "windows");
  assert.equal(winCaps.clipboard, "windows");
  assert.equal(winCaps.pwsh, "C:\\Program Files\\PowerShell\\7\\pwsh.exe");
  assert.equal(winCaps.cmd, "C:\\Windows\\System32\\cmd.exe");
  assert.equal(winCaps.wsl, "C:\\Windows\\System32\\wsl.exe");
  assert.equal(winCaps.gitBash, "C:\\Program Files\\Git\\bin\\bash.exe");
  // The bash tool contract needs a POSIX shell, so Git Bash wins over pwsh.
  assert.equal(winCaps.shell?.family, "bash");
  assert.equal(winCaps.shell.path, "C:\\Program Files\\Git\\bin\\bash.exe");

  const macCaps = detectCapabilities(
    macos(),
    lookupWith({ "/usr/bin/sandbox-exec": "exe", "/usr/bin/open": "exe", "/bin/bash": "exe" }),
    { env: { HOME: "/Users/tester", PATH: "/usr/bin:/bin" } },
  );
  assert.equal(macCaps.backend, "seatbelt");
  assert.equal(macCaps.clipboard, "macos");

  const linCaps = detectCapabilities(
    linux(),
    lookupWith({ "/usr/bin/bwrap": "exe", "/usr/bin/wl-copy": "exe", "/usr/bin/xdg-open": "exe", "/bin/bash": "exe" }),
    { env: { HOME: "/home/tester", PATH: "/usr/bin:/bin" } },
  );
  assert.equal(linCaps.backend, "bwrap");
  assert.equal(linCaps.clipboard, "wayland");
  assert.equal(linCaps.opener, "/usr/bin/xdg-open");
});
