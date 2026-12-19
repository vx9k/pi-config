import { Type } from "typebox";
import type { AgentToolResult } from "@earendil-works/pi-agent-core";
import type { JsonValue } from "@earendil-works/pi-ai";
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import {
  convertContent,
  inlineOrSpill,
  piToolName,
  promptSnippet,
  toolDescription,
  type McpToolBackend,
  type McpToolOptions,
} from "./content.ts";
import { byteLength } from "./spill.ts";
import { sortJsonValue, stableNamedOrder } from "./stable.ts";
import type { McpConnection } from "./client.ts";
import type { McpToolDefinition } from "./protocol.ts";

export type { McpToolBackend, McpToolOptions } from "./content.ts";
export { convertContent, inlineOrSpill, piToolName, toolDescription } from "./content.ts";

interface ResultDetails {
  server: string;
  tool: string;
  bytes: number;
  isError: boolean;
  contentBlocks: number;
  issues: number;
  progress?: number;
}

/**
 * Build a pi tool definition for one MCP tool. The `inputSchema` is sorted so
 * the declaration is byte-identical across turns.
 */
export function toPiTool(tool: McpToolDefinition, options: McpToolOptions): ToolDefinition {
  const server = options.backend.server;
  const rawSchema = sortJsonValue(tool.inputSchema);
  if (rawSchema === null || typeof rawSchema !== "object" || Array.isArray(rawSchema)) {
    throw new Error(`MCP tool ${tool.name} has a non-object input schema`);
  }
  const schema = rawSchema as Record<string, unknown>;
  if (schema["type"] !== "object") {
    throw new Error(`MCP tool ${tool.name} input schema must have type "object"`);
  }
  const parameters = Type.Unsafe<Record<string, unknown>>(schema);
  const output = tool.outputSchema === undefined ? undefined : sortJsonValue(tool.outputSchema);
  return {
    name: piToolName(server.name, tool.name),
    label: tool.title ?? tool.name,
    description: toolDescription(server.name, tool),
    promptSnippet: promptSnippet(tool),
    parameters,
    ...(output !== undefined && output !== null && typeof output === "object" && !Array.isArray(output)
      ? { outputSchema: Type.Unsafe<Record<string, unknown>>(output) }
      : {}),
    exposure: options.backend.exposureFor(tool.name),
    namespace: {
      name: `mcp__${server.name.replace(/[^A-Za-z0-9_]+/g, "_")}`,
      aliases: [server.name],
      ...(server.description ? { description: server.description } : {}),
      ...(options.instructions ? { instructions: options.instructions } : {}),
    },
    ...(tool.annotations
      ? {
          annotations: {
            ...(tool.annotations.title !== undefined ? { title: tool.annotations.title } : {}),
            ...(tool.annotations.readOnlyHint !== undefined ? { readOnlyHint: tool.annotations.readOnlyHint } : {}),
            ...(tool.annotations.destructiveHint !== undefined
              ? { destructiveHint: tool.annotations.destructiveHint }
              : {}),
            ...(tool.annotations.idempotentHint !== undefined
              ? { idempotentHint: tool.annotations.idempotentHint }
              : {}),
            ...(tool.annotations.openWorldHint !== undefined ? { openWorldHint: tool.annotations.openWorldHint } : {}),
          },
        }
      : {}),
    async execute(_toolCallId, params, signal, onUpdate) {
      const args = params as Record<string, unknown>;
      const outcome = await options.backend.callTool(tool.name, args, {
        ...(signal ? { signal } : {}),
        ...(options.onProgress
          ? {
              onProgress: (update) => {
                onUpdate?.({
                  content: [
                    {
                      type: "text",
                      text: `${tool.name}: ${update.progress}${update.total ? `/${update.total}` : ""}`,
                    },
                  ],
                  details: {
                    server: server.name,
                    tool: tool.name,
                    bytes: 0,
                    isError: false,
                    contentBlocks: 0,
                    issues: 0,
                    progress: update.progress,
                  },
                });
                options.onProgress?.(tool.name, update.progress, update.total);
              },
            }
          : {}),
      });
      let content = await convertContent(outcome, options, tool.name);
      const textBytes = content.reduce((sum, block) => sum + (block.type === "text" ? byteLength(block.text) : 0), 0);
      if (textBytes > options.spillThresholdBytes && content.length === 1) {
        const only = content[0];
        if (only?.type === "text") content = [await inlineOrSpill(only.text, options, server.name, tool.name)];
      }
      const details: ResultDetails = {
        server: server.name,
        tool: tool.name,
        bytes: textBytes,
        isError: outcome.result.isError,
        contentBlocks: outcome.result.content.length,
        issues: outcome.issues.length,
      };
      const result: AgentToolResult<ResultDetails> = {
        content,
        details,
        ...(outcome.result.structuredContent !== undefined
          ? { structuredContent: outcome.result.structuredContent as JsonValue }
          : {}),
        ...(outcome.result.isError ? { isError: true } : {}),
      };
      return result;
    },
  };
}

/** Build all tool definitions for a server, sorted by pi tool name. */
export function toPiTools(tools: readonly McpToolDefinition[], options: McpToolOptions): ToolDefinition[] {
  return stableNamedOrder(
    tools.map((tool) => ({ ...tool, name: piToolName(options.backend.server.name, tool.name) })),
  ).map((tool) => {
    const original = tools.find((entry) => piToolName(options.backend.server.name, entry.name) === tool.name);
    if (!original) throw new Error(`internal: lost MCP tool ${tool.name}`);
    return toPiTool(original, options);
  });
}

/** Re-exported so the index can build a backend from a live connection. */
export function backendFor(connection: McpConnection): McpToolBackend {
  return {
    server: connection.server,
    callTool: (name, args, options) => connection.callTool(name, args, options),
    exposureFor: (tool) => connection.exposureFor(tool),
  };
}
