#!/usr/bin/env node
// pi-sandbox — cross-platform whole-process sandbox launcher.
//
// Linux:   execs the hardened bubblewrap wrapper (`pi-sandbox`).
// macOS:   execs the same wrapper, which uses sandbox-exec (Seatbelt).
// Windows: native Windows has no bubblewrap/Seatbelt equivalent for the whole
//          process, so this launcher delegates into WSL — a real Linux VM
//          boundary — when configured:
//
//            set PI_SANDBOX_WSL_DISTRO=Ubuntu
//            set PI_SANDBOX_SCRIPT=/home/you/.pi/agent/bin/pi-sandbox
//            pi-sandbox
//
//          Without those variables it explains the options and exits non-zero.
import { spawn, spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const isWindows = process.platform === "win32";
const args = process.argv.slice(2);

if (args.includes("-h") || args.includes("--help")) {
  process.stdout.write(
    [
      "pi-sandbox — run pi inside a filesystem sandbox",
      "",
      "  pi-sandbox [pi arguments]",
      "",
      "Linux/macOS: bubblewrap / Seatbelt (see agent/bin/pi-sandbox).",
      "Windows:     delegates into WSL when PI_SANDBOX_WSL_DISTRO and",
      "             PI_SANDBOX_SCRIPT are set; otherwise prints guidance.",
      "",
    ].join("\n"),
  );
  process.exit(0);
}

function exitWith(code, message) {
  if (message !== undefined) process.stderr.write(`${message}\n`);
  process.exit(code);
}

if (!isWindows) {
  const script = join(here, "pi-sandbox");
  if (!existsSync(script)) exitWith(1, `pi-sandbox: wrapper not found: ${script}`);
  const child = spawn("bash", [script, ...args], { stdio: "inherit", env: process.env });
  child.on("error", (err) => exitWith(1, `pi-sandbox: ${err.message}`));
  child.on("exit", (code, signal) => exitWith(code ?? (signal ? 1 : 0)));
} else {
  const distro = (process.env["PI_SANDBOX_WSL_DISTRO"] ?? "").trim();
  const script = (process.env["PI_SANDBOX_SCRIPT"] ?? "").trim();
  const workspace = process.cwd();
  const wsl = "wsl.exe";

  const probe = spawnSync(wsl, ["--status"], { encoding: "utf8", timeout: 10_000, windowsHide: true });
  if (probe.error !== undefined) {
    exitWith(
      1,
      [
        "pi-sandbox: WSL is not available on this machine.",
        "",
        "Native Windows cannot sandbox the whole pi process (no bubblewrap/Seatbelt",
        "equivalent). Options:",
        "  1. Install WSL (wsl --install) and run pi-sandbox inside the distro.",
        "  2. Run pi normally: folder trust + the permission guard still apply,",
        "     but child processes are not filesystem-isolated.",
        "",
      ].join("\n"),
    );
  }
  if (distro === "" || script === "") {
    exitWith(
      1,
      [
        "pi-sandbox: WSL delegation is not configured.",
        "",
        "Set both variables, then re-run:",
        "  set PI_SANDBOX_WSL_DISTRO=Ubuntu",
        "  set PI_SANDBOX_SCRIPT=/home/you/.pi/agent/bin/pi-sandbox",
        "",
        "The script path must exist inside the distribution and the workspace must",
        "be reachable there (C:\\work maps to /mnt/c/work).",
        "",
      ].join("\n"),
    );
  }

  const convert = spawnSync(wsl, ["-d", distro, "--exec", "wslpath", "-a", workspace], {
    encoding: "utf8",
    timeout: 15_000,
    windowsHide: true,
  });
  const linuxWorkspace = (convert.stdout ?? "").trim();
  if (convert.status !== 0 || linuxWorkspace === "") {
    exitWith(1, `pi-sandbox: could not map ${workspace} into WSL (${(convert.stderr ?? "").trim()})`);
  }
  const exists = spawnSync(wsl, ["-d", distro, "--exec", "test", "-f", script], { timeout: 15_000, windowsHide: true });
  if (exists.status !== 0) {
    exitWith(1, `pi-sandbox: ${script} not found inside ${distro}. Set PI_SANDBOX_SCRIPT to the repo path in WSL.`);
  }

  const child = spawn(
    wsl,
    [
      "-d",
      distro,
      "--cd",
      linuxWorkspace,
      "--exec",
      "env",
      `PI_SANDBOX_WORKSPACE=${linuxWorkspace}`,
      "bash",
      script,
      ...args,
    ],
    { stdio: "inherit", env: process.env, windowsHide: true },
  );
  child.on("error", (err) => exitWith(1, `pi-sandbox: ${err.message}`));
  child.on("exit", (code, signal) => exitWith(code ?? (signal ? 1 : 0)));
}
