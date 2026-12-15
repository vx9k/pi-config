import assert from "node:assert/strict";
import { test } from "node:test";
import {
  PHASE_COLORS,
  displayPhase,
  formatPhaseStatus,
  phaseColor,
  phaseLabel,
  toolPhase,
} from "../phases.ts";

test("toolPhase classifies reading, writing and other tools", () => {
  for (const name of ["read", "grep", "find", "ls", "web_fetch", "lsp"]) {
    assert.equal(toolPhase(name), "reading", name);
  }
  for (const name of ["write", "edit", "apply_patch"]) {
    assert.equal(toolPhase(name), "writing", name);
  }
  for (const name of ["bash", "git", "gh", "checks"]) {
    assert.equal(toolPhase(name), "tool", name);
  }
  // Case and whitespace do not matter.
  assert.equal(toolPhase("  WRITE "), "writing");
});

test("displayPhase maps stream phases and the active tool", () => {
  assert.equal(displayPhase({ working: false, phase: "streaming" }), "idle");
  assert.equal(displayPhase({ working: true, phase: "waiting" }), "waiting");
  assert.equal(displayPhase({ working: true, phase: "thinking" }), "thinking");
  assert.equal(displayPhase({ working: true, phase: "streaming" }), "writing");
  assert.equal(displayPhase({ working: true, phase: "tool", toolName: "read" }), "reading");
  assert.equal(displayPhase({ working: true, phase: "tool", toolName: "edit" }), "writing");
  assert.equal(displayPhase({ working: true, phase: "tool", toolName: "bash" }), "tool");
  // Tool call arguments streaming in, before execution starts.
  assert.equal(displayPhase({ working: true, phase: "toolcall", toolName: "grep" }), "reading");
  // No tool name yet: stay generic instead of guessing.
  assert.equal(displayPhase({ working: true, phase: "toolcall", toolName: null }), "tool");
});

test("every phase has a distinct, meaningful colour", () => {
  const stages = ["thinking", "writing", "reading", "tool"] as const;
  const colours = stages.map((phase) => PHASE_COLORS[phase]);
  assert.equal(new Set(colours).size, stages.length, "stage colours must differ");
  assert.equal(PHASE_COLORS.thinking, "warning");
  assert.equal(PHASE_COLORS.writing, "success");
  assert.equal(PHASE_COLORS.reading, "accent");
  // Disabled colouring falls back to the single accent colour.
  assert.equal(phaseColor("thinking", false), "accent");
  assert.equal(phaseColor("thinking", true), "warning");
});

test("labels stay lowercase and idle stays empty", () => {
  assert.equal(phaseLabel("idle"), "");
  for (const phase of ["waiting", "thinking", "writing", "reading", "tool"] as const) {
    assert.equal(phaseLabel(phase), phase);
  }
});

test("formatPhaseStatus composes label, detail and elapsed", () => {
  assert.equal(formatPhaseStatus("thinking", { elapsed: "4s" }), "thinking · 4s");
  assert.equal(formatPhaseStatus("reading", { detail: "main.ts", elapsed: "1s" }), "reading · main.ts · 1s");
  assert.equal(formatPhaseStatus("waiting"), "waiting");
  assert.equal(formatPhaseStatus("idle"), "idle");
});
