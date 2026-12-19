import assert from "node:assert/strict";
import { test } from "node:test";
import { planObservationMasking, type MaskConfigLike } from "../mask.ts";
import type { ProjectedEntryLike } from "../prune.ts";

let counter = 0;
function assistantCall(name: string, path: string): ProjectedEntryLike {
  counter += 1;
  const id = "call-" + String(counter);
  return {
    sourceEntry: {
      id: "entry-" + String(counter),
      type: "message",
      message: {
        role: "assistant",
        content: [{ type: "toolCall", id, name, arguments: { path } }],
      },
    },
    messages: [],
  };
}

function toolResult(callId: string, name: string, text: string, isError = false): ProjectedEntryLike {
  counter += 1;
  const message: Record<string, unknown> = { role: "toolResult", toolCallId: callId, toolName: name, content: text };
  if (isError) message["isError"] = true;
  return {
    sourceEntry: {
      id: "entry-" + String(counter),
      type: "message",
      message,
    },
    messages: [message],
  };
}

function lastCallId(entry: ProjectedEntryLike): string {
  const content = entry.sourceEntry.message?.content;
  if (!Array.isArray(content)) return "";
  const block = content[0] as { id?: string } | undefined;
  return block?.id ?? "";
}

const config: MaskConfigLike = {
  enabled: true,
  keepRecentToolResults: 1,
  minChars: 10,
  maxPerTurn: 10,
  maxTombstoneChars: 200,
};

test("superseded reads collapse into deterministic tombstones, recent/errors stay", () => {
  const read1 = assistantCall("read", "src/a.ts");
  const result1 = toolResult(lastCallId(read1), "read", "x".repeat(500));
  const edit = assistantCall("edit", "src/a.ts");
  const editResult = toolResult(lastCallId(edit), "edit", "edited");
  const read2 = assistantCall("read", "src/a.ts");
  const result2 = toolResult(lastCallId(read2), "read", "y".repeat(500), true);
  const read3 = assistantCall("read", "src/a.ts");
  const result3 = toolResult(lastCallId(read3), "read", "z".repeat(500));
  const entries = [read1, result1, edit, editResult, read2, result2, read3, result3];
  const edits = planObservationMasking({ contextEntries: entries, config });
  assert.equal(edits.length, 1, "only the old successful read is masked");
  const editResultEntry = edits[0];
  assert.ok(editResultEntry);
  assert.equal(editResultEntry.targetId, result1.sourceEntry.id);
  const tombstone = editResultEntry.replacement.content[0]?.text ?? "";
  assert.match(tombstone, /^\[masked: read src\/a\.ts/);
  assert.match(tombstone, /superseded by edit at turn 2/);
  assert.equal(tombstone.includes("original kept in session history"), true);
});

test("masking is stable and never touches messages, non-tool results or already-edited targets", () => {
  const read = assistantCall("grep", "src/b.ts");
  const result = toolResult(lastCallId(read), "grep", "line\n".repeat(100));
  const entries = [read, result, read, result];
  const first = planObservationMasking({ contextEntries: entries, config });
  const second = planObservationMasking({ contextEntries: entries, config });
  assert.deepEqual(first, second);
  const skipped = planObservationMasking({
    contextEntries: entries,
    editedTargetIds: [result.sourceEntry.id],
    config,
  });
  assert.equal(skipped.length, 0);
  assert.equal(planObservationMasking({ contextEntries: entries, config: { ...config, enabled: false } }).length, 0);
});
