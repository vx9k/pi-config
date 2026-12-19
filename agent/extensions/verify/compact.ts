// compact.ts — turn noisy check output into a small, relevant failure snippet.
//
// Strips ANSI, keeps lines that mention the modified files or look like
// errors, caps lines and bytes, and preserves file:line:col text.

export interface CompactOptions {
  filePaths: readonly string[];
  maxLines?: number | undefined;
  maxBytes?: number | undefined;
}

export interface CompactedCheckOutput {
  text: string;
  totalLines: number;
  relevantLines: number;
  truncated: boolean;
}

const ESC = String.fromCharCode(27);
const ANSI = new RegExp(`${ESC}\\[[0-9;?]*[ -/]*[@-~]|${ESC}\\][^\\u0007]*(?:\\u0007|${ESC}\\\\)`, "g");

function isControl(code: number): boolean {
  return code <= 8 || code === 11 || code === 12 || (code >= 14 && code <= 31) || code === 127;
}

export function stripAnsi(text: string): string {
  return text
    .replace(ANSI, "")
    .split("")
    .filter((character) => !isControl(character.codePointAt(0) ?? 0))
    .join("");
}

function errorish(line: string): boolean {
  return (
    /\b(error|errors|failed|failure|fatal|panic|exception|warning|TS\d{3,5}|E\d{3,4})\b/i.test(line) ||
    /^\s*[-+]{1,3}\s/.test(line) ||
    /\b\d+:\d+\b/.test(line)
  );
}

function mentionsFile(line: string, files: readonly string[]): boolean {
  if (files.length === 0) return false;
  for (const file of files) {
    const base = file.split("/").at(-1) ?? file;
    if (line.includes(file) || (base.length >= 3 && line.includes(base))) return true;
  }
  return false;
}

export function compactCheckOutput(raw: string, stderr: string, options: CompactOptions): CompactedCheckOutput {
  const maxLines = Math.max(5, options.maxLines ?? 60);
  const maxBytes = Math.max(512, options.maxBytes ?? 8192);
  const combined = stripAnsi(`${raw}${stderr ? `\n${stderr}` : ""}`).replace(/\r\n/g, "\n");
  const all = combined
    .split("\n")
    .map((line) => line.replace(/\s+$/, ""))
    .filter((line) => line !== "");
  const relevant = all.filter((line) => errorish(line) || mentionsFile(line, options.filePaths));
  const selected = (relevant.length > 0 ? relevant : all).slice(-maxLines);
  let text = selected.map((line) => (line.length > 400 ? `${line.slice(0, 397)}...` : line)).join("\n");
  let truncated = selected.length < all.length;
  if (Buffer.byteLength(text, "utf8") > maxBytes) {
    const buffer = Buffer.from(text, "utf8").subarray(0, maxBytes);
    text = buffer.toString("utf8");
    truncated = true;
  }
  if (truncated) {
    text += `\n… output truncated (${String(all.length)} line(s) total)`;
  }
  return { text, totalLines: all.length, relevantLines: relevant.length, truncated };
}
