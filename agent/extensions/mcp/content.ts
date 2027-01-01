// content.ts — MCP result → pi content conversion and model-facing text.
//
// Pure Node + type-only pi imports, so it is unit-testable without the pi
// runtime. `tools.ts` wraps this in pi ToolDefinitions.

import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { ImageContent, TextContent } from "@earendil-works/pi-ai";
import type { ToolNamespace } from "@earendil-works/pi-coding-agent";
import type { McpToolCallOutcome } from "./client.ts";
import type { McpExposure, McpServerConfig } from "./config.ts";
import type { McpContentBlock, McpToolDefinition } from "./protocol.ts";
import { spillFileName, spillSummary, spillToDisk, shouldSpill } from "./spill.ts";
import { mcpToolName, sortJsonValue } from "./stable.ts";

export interface McpToolBackend {
  server: McpServerConfig;
  callTool(
    name: string,
    args: Readonly<Record<string, unknown>>,
    options: {
      signal?: AbortSignal | undefined;
      onProgress?:
        | ((update: { progress: number; total: number | undefined; message: string | undefined }) => void)
        | undefined;
    },
  ): Promise<McpToolCallOutcome>;
  exposureFor(tool: string): McpExposure;
}

export interface McpToolOptions {
  backend: McpToolBackend;
  /** Directory for spilled payloads and decoded blobs. */
  spillDirectory: string;
  spillThresholdBytes: number;
  spillPreviewBytes: number;
  /** Server instructions, shown in the namespace description. */
  instructions?: string | undefined;
  onProgress?: ((toolName: string, progress: number, total: number | undefined) => void) | undefined;
}

/** Deterministic pi tool name for a server tool. */
export function piToolName(server: string, tool: string): string {
  return mcpToolName(server, tool);
}

/**
 * Namespace shared by one server's tools (`mcp__<server>`). Also used to
 * declare the namespace pending while a deferred/codemode server connects, so
 * tool search and codemode scripts see it as "connecting" instead of missing.
 */
export function mcpNamespace(
  server: { readonly name: string; readonly description?: string | undefined },
  instructions?: string,
): ToolNamespace {
  return {
    name: `mcp__${server.name.replace(/[^A-Za-z0-9_]+/g, "_")}`,
    aliases: [server.name],
    ...(server.description ? { description: server.description } : {}),
    ...(instructions ? { instructions } : {}),
  };
}

const MIME_EXTENSIONS: Readonly<Record<string, string>> = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/gif": "gif",
  "image/webp": "webp",
  "application/json": "json",
  "application/pdf": "pdf",
  "text/plain": "txt",
  "text/markdown": "md",
  "text/html": "html",
  "application/octet-stream": "bin",
};

function extensionForMime(mime: string | undefined): string {
  if (!mime) return "bin";
  return MIME_EXTENSIONS[mime.split(";")[0]?.trim().toLowerCase() ?? ""] ?? "bin";
}

function safeJson(value: unknown, max: number): string {
  try {
    return JSON.stringify(value).slice(0, max);
  } catch {
    return "<unprintable>";
  }
}

function annotationHints(tool: McpToolDefinition): string {
  const annotations = tool.annotations;
  if (!annotations) return "";
  const hints: string[] = [];
  if (annotations.readOnlyHint === true) hints.push("read-only");
  if (annotations.destructiveHint === true) hints.push("destructive");
  if (annotations.idempotentHint === true) hints.push("idempotent");
  if (annotations.openWorldHint === true) hints.push("open-world");
  return hints.length > 0 ? ` (${hints.join(", ")})` : "";
}

/** One-line model-facing description with the server name and hints. */
export function toolDescription(server: string, tool: McpToolDefinition): string {
  const title = tool.title ?? tool.name;
  const description = tool.description?.trim();
  const body = description && description !== "" ? description : title;
  return `[mcp:${server}] ${body}${annotationHints(tool)}`;
}

/** Short prompt-cache-stable snippet for the system prompt tool listing. */
export function promptSnippet(tool: McpToolDefinition): string {
  const text = (tool.description ?? tool.title ?? tool.name).replace(/\s+/g, " ").trim();
  return `MCP: ${text.length > 90 ? `${text.slice(0, 87)}...` : text}`;
}

async function saveBlob(
  options: McpToolOptions,
  toolName: string,
  block: Extract<McpContentBlock, { type: "resource" }>,
): Promise<string> {
  const { resource } = block;
  const directory = join(options.spillDirectory, "blobs");
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const name = spillFileName(
    options.backend.server.name,
    `${toolName}-${resource.uri.split("/").at(-1) ?? "resource"}`,
  ).replace(/\.txt$/, `.${extensionForMime(resource.mimeType)}`);
  const path = join(directory, name);
  await writeFile(path, Buffer.from(resource.blob ?? "", "base64"), { mode: 0o600 });
  return path;
}

/**
 * Convert MCP content blocks to pi content. Text is kept inline until the spill
 * threshold; binary resources/audio are written to disk or summarized so a
 * large payload never enters the context window.
 */
export async function convertContent(
  result: McpToolCallOutcome,
  options: McpToolOptions,
  toolName: string,
): Promise<(TextContent | ImageContent)[]> {
  const content: (TextContent | ImageContent)[] = [];
  const notes: string[] = [];
  for (const block of result.result.content) {
    switch (block.type) {
      case "text":
        content.push({ type: "text", text: block.text });
        break;
      case "image":
        content.push({ type: "image", data: block.data, mimeType: block.mimeType });
        break;
      case "audio":
        notes.push(
          `[audio: ${block.mimeType}, ${Math.round((block.data.length * 3) / 4)} bytes (not supported by the model)]`,
        );
        break;
      case "resource_link":
        notes.push(`[resource link: ${block.uri}${block.name ? ` (${block.name})` : ""}]`);
        break;
      case "resource": {
        if (block.resource.text !== undefined) {
          content.push({ type: "text", text: block.resource.text });
        } else if (block.resource.blob !== undefined) {
          const path = await saveBlob(options, toolName, block);
          notes.push(
            `[binary resource: ${block.resource.uri} (${block.resource.mimeType ?? "unknown"}, ` +
              `${Math.round((block.resource.blob.length * 3) / 4)} bytes) saved to ${path}]`,
          );
        }
        break;
      }
      case "unknown":
        notes.push(`[unsupported content block: ${safeJson(block.raw, 200)}]`);
        break;
    }
  }
  if (result.result.structuredContent !== undefined) {
    const json = JSON.stringify(sortJsonValue(result.result.structuredContent), null, 2);
    if (shouldSpill(json, options.spillThresholdBytes)) {
      const spilled = await spillToDisk(json, {
        directory: options.spillDirectory,
        server: options.backend.server.name,
        tool: `${toolName}-structured`,
        thresholdBytes: 0,
        previewBytes: options.spillPreviewBytes,
      });
      notes.push(spillSummary(spilled, "structuredContent"));
    } else {
      notes.push(`structuredContent:\n${json}`);
    }
  }
  if (result.issues.length > 0) {
    notes.push(
      `outputSchema warnings:\n${result.issues.map((issue) => `- ${issue.path}: ${issue.message}`).join("\n")}`,
    );
  }
  if (content.length === 0 && notes.length === 0) {
    content.push({
      type: "text",
      text: result.result.isError ? "MCP tool returned an error with no content" : "MCP tool returned no content",
    });
  }
  if (notes.length > 0) content.push({ type: "text", text: notes.join("\n") });
  return content;
}

/** Inline a text payload, or spill it and return a compact summary. */
export async function inlineOrSpill(
  text: string,
  options: McpToolOptions,
  server: string,
  tool: string,
): Promise<TextContent> {
  if (!shouldSpill(text, options.spillThresholdBytes)) return { type: "text", text };
  const spilled = await spillToDisk(text, {
    directory: options.spillDirectory,
    server,
    tool,
    thresholdBytes: options.spillThresholdBytes,
    previewBytes: options.spillPreviewBytes,
  });
  return { type: "text", text: spillSummary(spilled) };
}
