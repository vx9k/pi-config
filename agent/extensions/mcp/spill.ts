// spill.ts — keep oversized tool output out of the context window.
//
// A tool result above the threshold is written verbatim to the session cache
// directory (mode 0600) and the model receives a compact typed summary plus
// the file path. The model can `read` the file when it actually needs the raw
// payload, which keeps prompt caches hot and context usage predictable.

import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { emitTelemetry } from "../shared/telemetry.ts";

export interface SpillOptions {
  directory: string;
  server: string;
  tool: string;
  /** Byte threshold; 0 disables spilling. */
  thresholdBytes: number;
  /** Bytes of the payload shown inline in the summary. */
  previewBytes?: number | undefined;
}

export interface SpillResult {
  path: string;
  bytes: number;
  inline: string;
}

export function byteLength(text: string): number {
  return Buffer.byteLength(text, "utf8");
}

export function shouldSpill(text: string, thresholdBytes: number): boolean {
  if (thresholdBytes <= 0) return false;
  return byteLength(text) > thresholdBytes;
}

/** Safe, deterministic file name (no path separators from server/tool names). */
export function spillFileName(server: string, tool: string, now = Date.now(), nonce = ""): string {
  const clean = (value: string) => value.replace(/[^A-Za-z0-9_.-]+/g, "_").slice(0, 64);
  const suffix = nonce === "" ? "" : `-${nonce}`;
  return `${clean(server)}-${clean(tool)}-${now}${suffix}.txt`;
}

function truncateUtf8(text: string, maxBytes: number): { text: string; truncated: boolean } {
  const buffer = Buffer.from(text, "utf8");
  if (buffer.length <= maxBytes) return { text, truncated: false };
  // Slice on a codepoint boundary: decode may drop a partial trailing char.
  const sliced = buffer.subarray(0, Math.max(0, maxBytes)).toString("utf8");
  return { text: sliced, truncated: true };
}

/** Preview text for the inline summary, cut on a UTF-8 boundary. */
export function spillPreview(text: string, maxBytes: number): string {
  const { text: sliced, truncated } = truncateUtf8(text, maxBytes);
  return truncated ? `${sliced}\n… (preview truncated; read the file for the rest)` : sliced;
}

/**
 * Write the payload and return the path + inline summary. The directory is
 * created on demand (session cache, already ignored by git).
 */
export async function spillToDisk(text: string, options: SpillOptions): Promise<SpillResult> {
  await mkdir(options.directory, { recursive: true, mode: 0o700 });
  const path = join(options.directory, spillFileName(options.server, options.tool));
  await writeFile(path, text, { encoding: "utf8", mode: 0o600 });
  const bytes = byteLength(text);
  emitTelemetry({
    name: "mcp.spill",
    attributes: { server: options.server, tool: options.tool, bytes },
  });
  return {
    path,
    bytes,
    inline: spillPreview(text, options.previewBytes ?? 2048),
  };
}

/** Compact summary block the model sees instead of the raw payload. */
export function spillSummary(result: SpillResult, unit = "tool output"): string {
  return [
    `[${unit} spilled to disk: ${result.bytes} bytes]`,
    `path: ${result.path}`,
    "preview:",
    result.inline,
  ].join("\n");
}
