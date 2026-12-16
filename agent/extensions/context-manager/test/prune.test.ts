import assert from "node:assert/strict";
import { test } from "node:test";
import {
  buildPrunedPlaceholder,
  planPruning,
  PRUNED_MARKER,
  type ProjectedEntryLike,
  type PruneConfigLike,
} from "../prune.ts";

const baseConfig: PruneConfigLike = {
  keepRecentToolResults: 2,
  minChars: 1000,
  maxPrunedChars: 300,
  maxPerTurn: 2,
};

function assistantEntry(id: string, calls: { id: string; name: string; args?: unknown }[]): ProjectedEntryLike {
  const message = {
    role: "assistant",
    content: calls.map((call) => ({
      type: "toolCall",
      id: call.id,
      name: call.name,
      arguments: call.args ?? {},
    })),
  };
  return { sourceEntry: { id, type: "message", message }, messages: [message] };
}

function toolResultEntry(
  id: string,
  toolCallId: string,
  toolName: string,
  text: string,
  images = 0,
): ProjectedEntryLike {
  const content = [{ type: "text", text }];
  if (images > 0) content.push({ type: "image", text: "" });
  const message = { role: "toolResult", toolCallId, toolName, content, isError: false };
  return { sourceEntry: { id, type: "message", message }, messages: [message] };
}

test("prunes oldest bulky results, keeps recent ones, and respects the per-turn cap", () => {
  const entries: ProjectedEntryLike[] = [
    assistantEntry("a1", [
      { id: "c1", name: "bash", args: { command: "ls -la" } },
      { id: "c2", name: "read", args: { path: "src/big.ts" } },
      { id: "c3", name: "bash", args: { command: "echo small" } },
      { id: "c4", name: "bash", args: { command: "cat huge.log" } },
      { id: "c5", name: "bash", args: { command: "cat newest.log" } },
      { id: "c6", name: "bash", args: { command: "cat final.log" } },
    ]),
    toolResultEntry("t1", "c1", "bash", "x".repeat(2000)),
    toolResultEntry("t2", "c2", "read", "y".repeat(2000)),
    toolResultEntry("t3", "c3", "bash", "small"),
    toolResultEntry("t4", "c4", "bash", "z".repeat(2000)),
    toolResultEntry("t5", "c5", "bash", "newest".repeat(500)),
    toolResultEntry("t6", "c6", "bash", "final".repeat(500)),
  ];

  const edits = planPruning({ contextEntries: entries, config: baseConfig });
  assert.equal(edits.length, 2);
  assert.deepEqual(edits.map((e) => e.targetId), ["t1", "t2"]);
  const [first] = edits;
  assert.ok(first);
  assert.equal(first.toolName, "bash");
  const firstText = first.replacement.content[0]?.text ?? "";
  assert.match(firstText, /command=ls -la/);
  assert.ok(firstText.startsWith(PRUNED_MARKER));
  assert.ok(firstText.length <= baseConfig.maxPrunedChars);
  assert.ok(first.charsAfter < first.charsBefore);
});

test("skips already edited, already pruned, tiny, and protected results", () => {
  const entries: ProjectedEntryLike[] = [
    assistantEntry("a1", [
      { id: "c1", name: "bash", args: { command: "one" } },
      { id: "c2", name: "bash", args: { command: "two" } },
      { id: "c3", name: "bash", args: { command: "three" } },
      { id: "c4", name: "bash", args: { command: "four" } },
    ]),
    toolResultEntry("t1", "c1", "bash", "a".repeat(2000)),
    toolResultEntry("t2", "c2", "bash", "b".repeat(2000)),
    toolResultEntry("t3", "c3", "bash", `${PRUNED_MARKER} already]`),
    toolResultEntry("t4", "c4", "bash", "c".repeat(2000)),
  ];

  const edits = planPruning({
    contextEntries: entries,
    editedTargetIds: new Set(["t1"]),
    config: { ...baseConfig, keepRecentToolResults: 1, maxPerTurn: 10 },
  });
  // t1 edited, t2 prunable, t3 already pruned, t4 protected (newest)
  assert.deepEqual(edits.map((e) => e.targetId), ["t2"]);
});

test("prunes old image results even when text is short", () => {
  const entries: ProjectedEntryLike[] = [
    assistantEntry("a1", [
      { id: "c1", name: "read", args: { path: "screenshot.png" } },
      { id: "c2", name: "read", args: { path: "recent.png" } },
    ]),
    toolResultEntry("t1", "c1", "read", "ok", 1),
    toolResultEntry("t2", "c2", "read", "ok", 1),
  ];

  const edits = planPruning({
    contextEntries: entries,
    config: { ...baseConfig, keepRecentToolResults: 1 },
  });
  assert.equal(edits.length, 1);
  assert.equal(edits[0]?.targetId, "t1");
  assert.match(edits[0].replacement.content[0]?.text ?? "", /1 image\(s\)/);
});

test("buildPrunedPlaceholder always respects maxChars", () => {
  const text = "line one\nline two " + "word ".repeat(100);
  for (const max of [80, 120, 300]) {
    const placeholder = buildPrunedPlaceholder(
      "bash",
      { command: "cat ".repeat(100) },
      text,
      0,
      max,
    );
    assert.ok(placeholder.length <= max, `${placeholder.length} > ${max}`);
  }
  assert.ok(buildPrunedPlaceholder("bash", {}, "", 0, 100).length <= 100);
});
