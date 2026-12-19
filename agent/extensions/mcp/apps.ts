// apps.ts — MCP Apps (`ui://`, HTML) handling without executing anything.
//
// MCP Apps are server-provided HTML/resources. Rendering them inline would put
// untrusted HTML into the terminal (and executing their JS is worse). The safe
// viewer hook is file-based: save the app bundle under `agent/mcp/apps` with
// 0600 permissions and return the paths. `open` mode additionally asks for a
// confirmation and hands the file to the host opener.

import { createHash } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { McpResourceContents } from "./protocol.ts";

export interface SavedAppFile {
  uri: string;
  path: string;
  bytes: number;
  mimeType: string;
}

function extensionFor(uri: string, mimeType: string | undefined): string {
  const mime = (mimeType ?? "").split(";")[0]?.trim().toLowerCase();
  switch (mime) {
    case "text/html":
      return "html";
    case "text/css":
      return "css";
    case "text/javascript":
    case "application/javascript":
      return "js";
    case "image/png":
      return "png";
    case "image/jpeg":
      return "jpg";
    case "image/svg+xml":
      return "svg";
    case "application/json":
      return "json";
    default:
      break;
  }
  const suffix = uri.split("?")[0]?.split(".").at(-1)?.toLowerCase();
  if (suffix && /^[a-z0-9]{1,8}$/.test(suffix)) return suffix;
  return "txt";
}

/** Deterministic, traversal-safe file name for one app resource. */
export function appFileName(server: string, uri: string, mimeType: string | undefined): string {
  const cleanServer = server.replace(/[^A-Za-z0-9_.-]+/g, "_").slice(0, 48) || "server";
  const hash = createHash("sha256").update(uri).digest("hex").slice(0, 12);
  return `${cleanServer}-${hash}.${extensionFor(uri, mimeType)}`;
}

/**
 * Save every content entry of an app resource. Text is written as UTF-8;
 * blobs are base64-decoded. The directory is created with 0700 and files with
 * 0600.
 */
export async function saveAppFiles(
  directory: string,
  server: string,
  contents: readonly McpResourceContents[],
): Promise<SavedAppFile[]> {
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const saved: SavedAppFile[] = [];
  for (const entry of contents) {
    const data =
      entry.text !== undefined
        ? Buffer.from(entry.text, "utf8")
        : Buffer.from(entry.blob ?? "", "base64");
    const path = join(directory, appFileName(server, entry.uri, entry.mimeType));
    await writeFile(path, data, { mode: 0o600 });
    saved.push({ uri: entry.uri, path, bytes: data.length, mimeType: entry.mimeType ?? "unknown" });
  }
  return saved;
}

/** Model-facing summary; the HTML itself never enters the context window. */
export function appSummary(server: string, files: readonly SavedAppFile[], opened: boolean): string {
  if (files.length === 0) return `[MCP App from ${server}: no content]`;
  const lines = files.map(
    (file) =>
      `- ${file.uri} (${file.mimeType}, ${String(file.bytes)} bytes) → ${file.path}`,
  );
  return [
    `[MCP App from ${server} saved to disk${opened ? " and opened in the host browser" : ""}]`,
    ...lines,
    opened
      ? "The app runs in your browser, outside the agent sandbox; review the source if the server is untrusted."
      : "Open the file in a browser to view it if you trust the server; nothing was executed.",
  ].join("\n");
}
