// index.ts — platform tool: OS detection plus platform-exclusive actions.
//
// Detects the host at load time and exposes only what that platform can do:
//   Windows → clipboard (clip.exe/PowerShell), Explorer open/reveal, drives via
//             Get-PSDrive, WSL distribution listing, PowerShell/Git Bash shells
//   macOS   → pbcopy/pbpaste, `open`/`open -R`, df drives
//   Linux   → wl-copy/xclip/xsel, xdg-open, df drives
//
// Every action runs a fixed argv on the host (never a shell string) with a
// timeout and process-tree cleanup.
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { Type } from "typebox";
import { getAgentDir, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
  detectCapabilities,
  isAbsolutePath,
  type PlatformCapabilities,
  type PlatformInfo,
  type ProcessLaunch,
} from "../shared/platform.ts";
import {
  bundledBinDirs,
  findExecutable,
  fsLookup,
  hostPlatform,
  planHostLaunch,
  probeHostExecutable,
} from "../shared/runtime.ts";
import { killProcessTree } from "../shared/sandbox.ts";
import { loadPlatformConfig } from "./config.ts";
import {
  formatDrives,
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
  type DesktopPlan,
} from "./ops.ts";
import { decodeWslOutput, parseWslDistros } from "../sandbox/wsl.ts";

interface HostRunResult {
  code: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  error?: string | undefined;
}

function runHost(
  argv: readonly string[],
  options: { stdin?: string | undefined; timeoutMs: number },
): Promise<HostRunResult> {
  return new Promise<HostRunResult>((resolvePromise) => {
    if (argv.length === 0 || argv.some((arg) => arg.includes("\u0000"))) {
      resolvePromise({ code: null, stdout: "", stderr: "", timedOut: false, error: "invalid command" });
      return;
    }
    let launch: ProcessLaunch;
    try {
      launch = planHostLaunch(argv);
    } catch (err) {
      resolvePromise({
        code: null,
        stdout: "",
        stderr: "",
        timedOut: false,
        error: err instanceof Error ? err.message : String(err),
      });
      return;
    }
    const platform = hostPlatform();
    let child: ChildProcess;
    try {
      child = spawn(launch.file, launch.args, {
        stdio: ["pipe", "pipe", "pipe"],
        windowsHide: platform.isWindows,
        windowsVerbatimArguments: launch.verbatim,
        env: process.env,
      });
    } catch (err) {
      resolvePromise({
        code: null,
        stdout: "",
        stderr: "",
        timedOut: false,
        error: err instanceof Error ? err.message : String(err),
      });
      return;
    }
    let stdoutBytes: Buffer = Buffer.alloc(0);
    let stderr = "";
    let settled = false;
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      killProcessTree(child.pid, platform, "SIGKILL");
    }, options.timeoutMs);
    const finish = (result: Omit<HostRunResult, "stdout">) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolvePromise({ ...result, stdout: decodeWslOutput(stdoutBytes) });
    };
    child.stdout?.on("data", (chunk: Buffer) => {
      if (stdoutBytes.length < 256 * 1024) stdoutBytes = Buffer.concat([stdoutBytes, chunk]);
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      if (stderr.length < 64 * 1024) stderr += chunk.toString("utf8");
    });
    child.once("error", (err) => {
      finish({ code: null, stderr, timedOut, error: err.message });
    });
    child.once("close", (code) => {
      finish({ code, stderr, timedOut });
    });
    if (options.stdin !== undefined) {
      child.stdin?.end(options.stdin);
    } else {
      child.stdin?.end();
    }
  });
}

function desktopOptions(platform: PlatformInfo, capabilities: PlatformCapabilities): DesktopOptions {
  return {
    platform,
    clipboard: capabilities.clipboard,
    ...(capabilities.opener !== undefined ? { opener: capabilities.opener } : {}),
    ...(platform.isWindows
      ? {
          rundll32: findExecutable("rundll32.exe") ?? "rundll32.exe",
          clip: findExecutable("clip.exe") ?? undefined,
          ...(capabilities.pwsh !== undefined ? { pwsh: capabilities.pwsh } : {}),
          ...(capabilities.powershell !== undefined ? { powershell: capabilities.powershell } : {}),
        }
      : {}),
  };
}

function capabilityReport(platform: PlatformInfo, capabilities: PlatformCapabilities): string {
  const tool = (name: string, value: string | undefined): string => `${name}: ${value ?? "(not found)"}`;
  const lines = [
    `os: ${platform.os} (${platform.raw}, ${platform.arch})`,
    `backend: ${capabilities.backend}`,
    `shell: ${capabilities.shell !== undefined ? `${capabilities.shell.family} → ${capabilities.shell.path}` : "(not found)"}`,
    `terminal: ${capabilities.terminal}`,
    `clipboard: ${capabilities.clipboard}`,
    tool("opener", capabilities.opener),
    tool("node", capabilities.node),
    tool("git", capabilities.git),
    tool("gh", capabilities.gh),
  ];
  if (platform.isWindows) {
    lines.push(
      tool("pwsh", capabilities.pwsh),
      tool("powershell", capabilities.powershell),
      tool("cmd", capabilities.cmd),
      tool("git bash", capabilities.gitBash),
      tool("wsl", capabilities.wsl),
      `path semantics: ${platform.pathDelimiter === ";" ? ";" : ":"}-separated, ${platform.caseInsensitive ? "case-insensitive" : "case-sensitive"}`,
    );
  }
  if (platform.isMacOS) lines.push(tool("sandbox-exec", capabilities.sandboxExec));
  if (platform.isLinux) {
    lines.push(tool("bwrap", capabilities.bwrap), tool("systemd-run", capabilities.systemdRun));
  }
  return lines.join("\n");
}

export default function (pi: ExtensionAPI) {
  const agentDir = getAgentDir();
  const platform = hostPlatform();
  const capabilities = detectCapabilities(platform, fsLookup, {
    extraDirs: bundledBinDirs(agentDir),
    probe: probeHostExecutable,
  });
  const config = loadPlatformConfig(agentDir);
  const options = desktopOptions(platform, capabilities);

  if (!config.enabled) return;

  const executePlan = async (plan: DesktopPlan, timeoutMs: number): Promise<HostRunResult> =>
    await runHost(plan.argv, { ...(plan.stdin !== undefined ? { stdin: plan.stdin } : {}), timeoutMs });

  pi.registerTool({
    name: "platform",
    label: "Platform",
    description:
      `OS detection and platform-exclusive desktop/system actions (host: ${platform.os}). ` +
      "Actions: info, clipboard-read, clipboard-write (needs text), open (target URL or path), " +
      "reveal (target path), drives, wsl (Windows only). Commands run with a fixed argv, no shell.",
    parameters: Type.Object({
      action: Type.String({ description: "info | clipboard-read | clipboard-write | open | reveal | drives | wsl" }),
      target: Type.Optional(Type.String({ description: "Path or URL for open/reveal" })),
      text: Type.Optional(Type.String({ description: "Text to write for clipboard-write" })),
    }),
    execute: async (_toolCallId, params) => {
      const action = params.action.trim().toLowerCase();
      const target = params.target;
      const text = params.text;
      const textResult = (text: string, details: Record<string, unknown> = {}) => ({
        content: [{ type: "text" as const, text }],
        details,
      });
      const failure = (message: string) => ({
        content: [{ type: "text" as const, text: message }],
        isError: true,
        details: { action, platform: platform.os },
      });

      switch (action) {
        case "info":
          return textResult(capabilityReport(platform, capabilities), {
            os: platform.os,
            arch: platform.arch,
            backend: capabilities.backend,
          });
        case "clipboard-read": {
          if (!config.clipboard) return failure("Clipboard access is disabled in agent/platform.json.");
          const plan = planClipboardRead(options);
          if (plan === undefined) return failure(`No clipboard reader available on ${platform.os}.`);
          const run = await executePlan(plan, config.timeoutMs);
          if (run.error !== undefined) return failure(run.error);
          if (run.code !== 0) return failure(run.stderr.trim() || `clipboard read failed (exit ${String(run.code)})`);
          return textResult(run.stdout, { length: run.stdout.length });
        }
        case "clipboard-write": {
          if (!config.clipboard) return failure("Clipboard access is disabled in agent/platform.json.");
          if (typeof text !== "string") return failure("clipboard-write requires `text`.");
          const plan = planClipboardWrite({ ...options, text });
          if (plan === undefined) return failure(`No clipboard writer available on ${platform.os}.`);
          const run = await executePlan(plan, config.timeoutMs);
          if (run.error !== undefined) return failure(run.error);
          if (run.code !== 0) return failure(run.stderr.trim() || `clipboard write failed (exit ${String(run.code)})`);
          return textResult(`Copied ${String(text.length)} character(s) to the clipboard.`, { length: text.length });
        }
        case "open": {
          if (!config.open) return failure("Opening targets is disabled in agent/platform.json.");
          const safe = safeTarget(target);
          if (safe === undefined) return failure("open requires a non-empty URL or path without control characters.");
          const plan = planOpen({ ...options, target: safe });
          if (plan === undefined) return failure(`No opener available on ${platform.os}.`);
          const run = await executePlan(plan, config.timeoutMs);
          if (run.error !== undefined) return failure(run.error);
          if (run.code !== 0) return failure(run.stderr.trim() || `open failed (exit ${String(run.code)})`);
          return textResult(`Opened ${safe}.`, { target: safe });
        }
        case "reveal": {
          if (!config.reveal) return failure("Revealing paths is disabled in agent/platform.json.");
          const safe = safeTarget(target);
          if (safe === undefined) return failure("reveal requires a path.");
          if (!isAbsolutePath(safe, platform)) return failure("reveal requires an absolute path.");
          if (!existsSync(safe)) return failure(`Path does not exist: ${safe}`);
          const plan = planReveal({ ...options, target: safe });
          if (plan === undefined) return failure(`No file manager available on ${platform.os}.`);
          const run = await executePlan(plan, config.timeoutMs);
          if (run.error !== undefined) return failure(run.error);
          if (run.code !== 0) return failure(run.stderr.trim() || `reveal failed (exit ${String(run.code)})`);
          return textResult(`Revealed ${safe}.`, { target: safe });
        }
        case "drives": {
          if (!config.drives) return failure("Drive listing is disabled in agent/platform.json.");
          const plan = planDrives(options);
          if (plan === undefined) return failure(`No drive lister available on ${platform.os}.`);
          const run = await executePlan(plan, config.timeoutMs);
          if (run.error !== undefined) return failure(run.error);
          if (run.code !== 0) return failure(run.stderr.trim() || `drive listing failed (exit ${String(run.code)})`);
          const drives = platform.isWindows ? parsePsDriveJson(run.stdout) : parseDf(run.stdout);
          return textResult(formatDrives(drives), { count: drives.length });
        }
        case "wsl": {
          if (!config.wsl) return failure("WSL listing is disabled in agent/platform.json.");
          if (!platform.isWindows) return failure(`WSL is Windows-only; this host is ${platform.os}.`);
          const plan = planWslList({
            ...options,
            ...(capabilities.wsl !== undefined ? { wsl: capabilities.wsl } : {}),
          });
          if (plan === undefined) return failure("wsl.exe was not found.");
          const run = await executePlan(plan, config.timeoutMs);
          if (run.error !== undefined) return failure(run.error);
          const distros = parseWslDistros(run.stdout);
          if (distros.length === 0) return textResult("No WSL distributions installed.");
          return textResult(`WSL distributions:\n${distros.map((name) => `- ${name}`).join("\n")}`, {
            count: distros.length,
          });
        }
        default:
          return failure(
            `Unknown action "${action}". Use info, clipboard-read, clipboard-write, open, reveal, drives, or wsl.`,
          );
      }
    },
  });

  pi.registerCommand("platform", {
    description: "Show detected OS, shells, sandbox backend, and desktop integrations",
    handler: (_args, ctx) => {
      ctx.ui.notify(capabilityReport(platform, capabilities), "info");
      return Promise.resolve();
    },
  });

  pi.on("session_start", (_event, ctx) => {
    ctx.ui.setStatus("platform", `${platform.os} · ${capabilities.backend}`);
  });

  pi.on("session_shutdown", (_event, ctx) => {
    ctx.ui.setStatus("platform", undefined);
  });
}
