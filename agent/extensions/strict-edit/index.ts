import { resolve } from "node:path";
import {
  getAgentDir,
  withFileMutationQueue,
  type ExtensionAPI,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import {
  setStrictEditHook,
  type EditHookRequest,
  type EditHookResult,
} from "../shared/edit-hooks.ts";
import { loadStrictEditConfig, type StrictEditConfig } from "./config.ts";
import { defaultEditIo } from "./io.ts";
import { executeStrict, normalizeInput } from "./execute.ts";

const editSchema = Type.Object({
  path: Type.String({ description: "Path to the file to edit (relative or absolute)" }),
  edits: Type.Array(
    Type.Object({
      oldText: Type.String({
        description:
          "Exact text for one targeted replacement. It must match exactly and uniquely in the original file.",
      }),
      newText: Type.String({ description: "Replacement text for this targeted edit." }),
    }),
    { description: "One or more targeted replacements, matched against the original file." },
  ),
});

export default function (pi: ExtensionAPI) {
  const agentDir = getAgentDir();
  let config: StrictEditConfig = loadStrictEditConfig(agentDir).config;
  let activeHook: ((request: EditHookRequest) => Promise<EditHookResult>) | undefined;

  const execute = async (request: EditHookRequest): Promise<Awaited<ReturnType<typeof executeStrict>>> =>
    await withFileMutationQueue(resolve(request.cwd, request.path), async () =>
      await executeStrict(request, request.io),
    );

  const installHook = (): void => {
    if (!config.enabled) {
      if (activeHook) setStrictEditHook(undefined);
      activeHook = undefined;
      return;
    }
    activeHook = execute;
    setStrictEditHook(activeHook);
  };

  pi.on("session_start", () => {
    const loaded = loadStrictEditConfig(agentDir);
    config = loaded.error ? { ...loaded.config, enabled: false } : loaded.config;
    installHook();
  });

  pi.on("session_shutdown", () => {
    // The global hook points at this extension's closure; drop it so a reload
    // cannot leave a stale hook after the extension runtime is torn down.
    if (activeHook) setStrictEditHook(undefined);
    activeHook = undefined;
  });

  installHook();

  pi.registerTool({
    name: "strict_edit",
    label: "strict edit",
    description:
      "Edit a single file using strict exact-text replacements. Every edits[].oldText must match exactly once in the original file; ambiguous or missing matches are rejected with nearby line context. All hunks are validated before any write; the write is atomic and preserves line endings and file permissions.",
    promptSnippet: "Strict atomic multi-hunk edits (also used by edit when enabled)",
    promptGuidelines: [
      "Each edits[].oldText must match exactly once; include enough surrounding context to be unique.",
      "If a hunk fails, use the reported candidate lines instead of guessing; all hunks are rolled back until every one matches.",
    ],
    parameters: editSchema,
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      const input = normalizeInput(params);
      const request: EditHookRequest = {
        cwd: ctx.cwd,
        path: input.path,
        edits: input.edits,
        toolCallId: _toolCallId,
        io: defaultEditIo,
      };
      // Re-read through the default I/O; the atomic write path is shared with
      // the sandbox hook.
      return await execute(request);
    },
  });
}
