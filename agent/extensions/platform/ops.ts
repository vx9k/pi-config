// ops.ts — pure per-platform desktop/system command plans.
//
// Every plan is a fixed argv (never a shell string), so model-supplied text can
// only ever be an argument. Windows clipboard writes use `clip.exe` (stdin) or a
// base64 PowerShell fallback so the text is never interpolated into a command.
import { posix, win32 } from "node:path";
import type { PlatformInfo } from "../shared/platform.ts";

export interface DesktopPlan {
  argv: string[];
  /** Text written to the child's stdin (clipboard writes). */
  stdin?: string | undefined;
}

export interface DesktopOptions {
  platform: PlatformInfo;
  target?: string | undefined;
  text?: string | undefined;
  /** Detected clipboard integration for POSIX platforms. */
  clipboard?: "windows" | "macos" | "wayland" | "xclip" | "xsel" | "none" | undefined;
  /** Resolved explorer/rundll32/xdg-open paths. */
  opener?: string | undefined;
  rundll32?: string | undefined;
  clip?: string | undefined;
  powershell?: string | undefined;
  pwsh?: string | undefined;
}

const MAX_TARGET = 4096;

/** Reject targets that could break argv handling (NUL, newlines, control chars). */
export function safeTarget(value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  const trimmed = value.trim();
  if (trimmed === "" || trimmed.length > MAX_TARGET) return undefined;
  // Reject NUL, newlines, and other control characters without a regex literal
  // containing raw control ranges.
  for (const character of trimmed) {
    const code = character.codePointAt(0) ?? 0;
    if (code <= 31 || code === 127) return undefined;
  }
  return trimmed;
}

export function isHttpUrl(value: string): boolean {
  return /^https?:\/\/\S+$/i.test(value) && !/[\s"`]/.test(value);
}

function powershellFor(options: DesktopOptions): string | undefined {
  return options.pwsh ?? options.powershell;
}

/** Read the system clipboard as text. */
export function planClipboardRead(options: DesktopOptions): DesktopPlan | undefined {
  if (options.platform.isWindows) {
    const powershell = powershellFor(options);
    if (powershell === undefined) return undefined;
    return {
      argv: [powershell, "-NoLogo", "-NoProfile", "-NonInteractive", "-Command", "Get-Clipboard -Raw"],
    };
  }
  if (options.platform.isMacOS) return { argv: ["pbpaste"] };
  switch (options.clipboard) {
    case "wayland":
      return { argv: ["wl-paste", "--no-newline"] };
    case "xclip":
      return { argv: ["xclip", "-selection", "clipboard", "-o"] };
    case "xsel":
      return { argv: ["xsel", "--clipboard", "--output"] };
    default:
      return undefined;
  }
}

/** Write text to the system clipboard. */
export function planClipboardWrite(options: DesktopOptions): DesktopPlan | undefined {
  const text = options.text ?? "";
  if (options.platform.isWindows) {
    if (options.clip !== undefined) return { argv: [options.clip], stdin: text };
    const powershell = powershellFor(options);
    if (powershell === undefined) return undefined;
    const encoded = Buffer.from(text, "utf8").toString("base64");
    return {
      argv: [
        powershell,
        "-NoLogo",
        "-NoProfile",
        "-NonInteractive",
        "-Command",
        `$t=[Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${encoded}')); Set-Clipboard -Value $t`,
      ],
    };
  }
  if (options.platform.isMacOS) return { argv: ["pbcopy"], stdin: text };
  switch (options.clipboard) {
    case "wayland":
      return { argv: ["wl-copy"], stdin: text };
    case "xclip":
      return { argv: ["xclip", "-selection", "clipboard", "-i"], stdin: text };
    case "xsel":
      return { argv: ["xsel", "--clipboard", "--input"], stdin: text };
    default:
      return undefined;
  }
}

/** Open a URL or path with the platform's default handler. */
export function planOpen(options: DesktopOptions): DesktopPlan | undefined {
  const target = safeTarget(options.target);
  if (target === undefined) return undefined;
  if (options.platform.isWindows) {
    if (isHttpUrl(target)) {
      const rundll32 = options.rundll32 ?? "rundll32.exe";
      return { argv: [rundll32, "url.dll,FileProtocolHandler", target] };
    }
    return { argv: [options.opener ?? "explorer.exe", target] };
  }
  if (options.platform.isMacOS) return { argv: [options.opener ?? "open", target] };
  return { argv: [options.opener ?? "xdg-open", target] };
}

/** Reveal a path in the file manager (selected when the platform supports it). */
export function planReveal(options: DesktopOptions): DesktopPlan | undefined {
  const target = safeTarget(options.target);
  if (target === undefined) return undefined;
  const api = options.platform.isWindows ? win32 : posix;
  if (options.platform.isWindows) {
    return { argv: [options.opener ?? "explorer.exe", `/select,${api.normalize(target)}`] };
  }
  if (options.platform.isMacOS) return { argv: [options.opener ?? "open", "-R", target] };
  return { argv: [options.opener ?? "xdg-open", api.dirname(target)] };
}

/** List mounted filesystems / drives. */
export function planDrives(options: DesktopOptions): DesktopPlan | undefined {
  if (options.platform.isWindows) {
    const powershell = powershellFor(options);
    if (powershell === undefined) return undefined;
    return {
      argv: [
        powershell,
        "-NoLogo",
        "-NoProfile",
        "-NonInteractive",
        "-Command",
        "Get-PSDrive -PSProvider FileSystem | Select-Object Name,Root,Used,Free | ConvertTo-Json -Compress",
      ],
    };
  }
  return { argv: ["df", "-kP"] };
}

/** List WSL distributions (Windows only). */
export function planWslList(options: DesktopOptions & { wsl?: string | undefined }): DesktopPlan | undefined {
  if (!options.platform.isWindows || options.wsl === undefined) return undefined;
  return { argv: [options.wsl, "--list", "--verbose"] };
}

export interface DriveInfo {
  name: string;
  root: string;
  usedBytes?: number | undefined;
  freeBytes?: number | undefined;
}

function toNumber(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim() !== "" && Number.isFinite(Number(value))) return Number(value);
  return undefined;
}

function asRecord(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

/** Parse `Get-PSDrive ... | ConvertTo-Json` output (object or array). */
export function parsePsDriveJson(stdout: string): DriveInfo[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    return [];
  }
  const items = Array.isArray(parsed) ? parsed : [parsed];
  const drives: DriveInfo[] = [];
  for (const item of items) {
    const record = asRecord(item);
    const name = typeof record["Name"] === "string" ? record["Name"] : "";
    const root = typeof record["Root"] === "string" ? record["Root"] : "";
    if (name === "" || root === "") continue;
    drives.push({
      name,
      root,
      usedBytes: toNumber(record["Used"]),
      freeBytes: toNumber(record["Free"]),
    });
  }
  return drives;
}

/** Parse POSIX `df -kP` output. */
export function parseDf(stdout: string): DriveInfo[] {
  const lines = stdout.split(/\r?\n/);
  const drives: DriveInfo[] = [];
  for (const line of lines) {
    if (line.trim() === "" || /^Filesystem/i.test(line)) continue;
    const parts = line.trim().split(/\s+/);
    if (parts.length < 6) continue;
    const blocksUsed = Number(parts[2]);
    const blocksFree = Number(parts[3]);
    const mount = parts.slice(5).join(" ");
    const source = parts[0] ?? "";
    if (source === "" || mount === "" || !Number.isFinite(blocksUsed) || !Number.isFinite(blocksFree)) continue;
    drives.push({
      name: source,
      root: mount,
      usedBytes: blocksUsed * 1024,
      freeBytes: blocksFree * 1024,
    });
  }
  return drives;
}

/** Compact byte size, e.g. `12.4 GB`. */
export function formatBytes(value: number | undefined): string {
  if (value === undefined || !Number.isFinite(value) || value < 0) return "?";
  const units = ["B", "KB", "MB", "GB", "TB"];
  let size = value;
  let unit = 0;
  while (size >= 1024 && unit < units.length - 1) {
    size /= 1024;
    unit += 1;
  }
  const rounded = size >= 100 ? Math.round(size) : Math.round(size * 10) / 10;
  return `${String(rounded)} ${units[unit] ?? "B"}`;
}

/** Format drives for tool output. */
export function formatDrives(drives: readonly DriveInfo[]): string {
  if (drives.length === 0) return "No filesystems reported.";
  return drives
    .map((drive) => {
      const usage =
        drive.usedBytes !== undefined && drive.freeBytes !== undefined
          ? ` · ${formatBytes(drive.usedBytes)} used, ${formatBytes(drive.freeBytes)} free`
          : "";
      return `${drive.root} (${drive.name})${usage}`;
    })
    .join("\n");
}
