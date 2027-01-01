import assert from "node:assert/strict";
import { test } from "node:test";
import {
  createVtWriter,
  dec1004,
  detectVtCapabilities,
  getVtState,
  osc133,
  osc2Title,
  oscNotification,
  decscusr,
  osc7,
  osc9_4,
  publishVtState,
  resetVtStateForTests,
  runVtCleanup,
  registerVtCleanup,
  subscribeVtState,
  vtCaps,
  withCommandMarkers,
  VT_OFF,
  fileUri,
  gatedLink,
  osc8Link,
  type VtCapabilities,
} from "../vt.ts";

const TTY_ENV = { TERM: "xterm-256color", TERM_PROGRAM: "WezTerm" } as NodeJS.ProcessEnv;
const DUMB_GUARD = { tty: true, mode: "tui", env: TTY_ENV, override: undefined } as const;

function allOff(caps: VtCapabilities): boolean {
  return Object.values(caps).every((value) => value === false);
}

// --- detection -------------------------------------------------------------

test("a non-TTY stdout disables every optional sequence", () => {
  const caps = detectVtCapabilities({ override: "auto", tty: false, mode: "tui", env: TTY_ENV });
  assert.equal(allOff(caps), true);
});

test("RPC, print and json modes disable every optional sequence", () => {
  for (const mode of ["rpc", "print", "json"]) {
    const caps = detectVtCapabilities({ override: "auto", tty: true, mode, env: TTY_ENV });
    assert.equal(allOff(caps), true, `${mode} must not emit VT sequences`);
  }
});

test("a dumb terminal or a CI runner disables every optional sequence", () => {
  const dumb = detectVtCapabilities({ override: "auto", tty: true, mode: "tui", env: { TERM: "dumb" } });
  assert.equal(allOff(dumb), true);
  const ci = detectVtCapabilities({ override: "auto", tty: true, mode: "tui", env: { ...TTY_ENV, CI: "true" } });
  assert.equal(allOff(ci), true);
});

test("the non-TTY guard wins over an explicit per-feature override", () => {
  const caps = detectVtCapabilities({
    override: { osc133: true, title: true, kittyGraphics: true },
    tty: false,
    mode: "tui",
    env: TTY_ENV,
  });
  assert.equal(allOff(caps), true, "a headless run must never emit escapes, even when forced on");
});

test("a modern terminal enables the supported features", () => {
  const caps = detectVtCapabilities(DUMB_GUARD);
  assert.equal(caps.osc133, true);
  assert.equal(caps.osc9_4, true);
  assert.equal(caps.osc7, true);
  assert.equal(caps.title, true);
  assert.equal(caps.dec1004, true);
});

test("kitty, wezterm and ghostty are detected from their env markers", () => {
  const kitty = detectVtCapabilities({ tty: true, mode: "tui", override: undefined, env: { KITTY_WINDOW_ID: "1" } });
  assert.equal(kitty.kittyGraphics, true, "kitty graphics is native there");
  const ghostty = detectVtCapabilities({
    tty: true,
    mode: "tui",
    override: undefined,
    env: { GHOSTTY_RESOURCES_DIR: "/usr/share/ghostty" },
  });
  assert.equal(ghostty.kittyGraphics, true);
  const wez = detectVtCapabilities({ tty: true, mode: "tui", override: undefined, env: { WEZTERM_PANE: "0" } });
  assert.equal(wez.kittyGraphics, true);
});

test("a multiplexer suppresses the sequences it does not forward", () => {
  for (const env of [
    { ...TTY_ENV, TMUX: "/tmp/tmux-1000/default,1,0" },
    { ...TTY_ENV, ZELLIJ: "0" },
  ]) {
    const caps = detectVtCapabilities({ tty: true, mode: "tui", override: undefined, env });
    assert.equal(caps.kittyGraphics, false);
    assert.equal(caps.osc133, false);
    assert.equal(caps.dec1004, false);
    assert.equal(caps.osc9_4, false);
  }
});

test("an explicit override can force a feature back on through a multiplexer", () => {
  const caps = detectVtCapabilities({
    tty: true,
    mode: "tui",
    override: { osc133: true, kittyGraphics: false },
    env: { ...TTY_ENV, TMUX: "1" },
  });
  assert.equal(caps.osc133, true, "the user asked for it explicitly");
  assert.equal(caps.kittyGraphics, false);
  assert.equal(caps.dec1004, false, "unlisted features keep the multiplexer default");
});

test("override off disables everything on an otherwise capable terminal", () => {
  const caps = detectVtCapabilities({ override: "off", tty: true, mode: "tui", env: TTY_ENV });
  assert.equal(allOff(caps), true);
});

test("per-feature overrides beat detection in both directions", () => {
  const caps = detectVtCapabilities({
    override: { osc9_4: false, title: true },
    tty: true,
    mode: "tui",
    env: TTY_ENV,
  });
  assert.equal(caps.osc9_4, false);
  assert.equal(caps.title, true);
  assert.equal(caps.osc133, true, "unlisted features follow detection");
});

// --- emitters --------------------------------------------------------------

test("OSC 133 markers are byte-exact and default the exit code to zero", () => {
  assert.equal(osc133("C"), "\u001b]133;C\u0007");
  assert.equal(osc133("A"), "\u001b]133;A\u0007");
  assert.equal(osc133("D"), "\u001b]133;D;0\u0007");
  assert.equal(osc133("D", 130), "\u001b]133;D;130\u0007");
  assert.equal(osc133("D", Number.NaN), "\u001b]133;D;0\u0007");
  assert.equal(osc133("D", -1), "\u001b]133;D;0\u0007");
});

test("OSC 9;4 clamps progress and omits it for measured states", () => {
  assert.equal(osc9_4(3), "\u001b]9;4;3\u0007");
  assert.equal(osc9_4(0), "\u001b]9;4;0\u0007");
  assert.equal(osc9_4(1, 42), "\u001b]9;4;1;42\u0007");
  assert.equal(osc9_4(1, -5), "\u001b]9;4;1;0\u0007");
  assert.equal(osc9_4(1, 400), "\u001b]9;4;1;100\u0007");
  assert.equal(osc9_4(1, Number.NaN), "\u001b]9;4;1;0\u0007");
  assert.equal(osc9_4(2), "\u001b]9;4;2\u0007");
  assert.equal(osc9_4(1, 33.7), "\u001b]9;4;1;33\u0007", "progress is an integer");
});

test("OSC 7 builds a file:// URI with an encoded path", () => {
  assert.equal(osc7("/home/vx/my repo", "box"), "\u001b]7;file://box/home/vx/my%20repo\u0007");
  assert.equal(osc7("/a#b?c", "box"), "\u001b]7;file://box/a%23b%3Fc\u0007");
  assert.equal(osc7("/100%", "box"), "\u001b]7;file://box/100%25\u0007");
  assert.equal(osc7("relative/path", "box"), "\u001b]7;file://box/relative/path\u0007", "missing slash is added");
});

test("OSC 2 title strips control characters and stays compact", () => {
  assert.equal(osc2Title("pi · repo"), "\u001b]2;pi · repo\u0007");
  assert.equal(osc2Title("bad\u0007title\u001b[31m"), "\u001b]2;badtitle\u0007");
  const embedded = osc2Title("a\u001b]2;b");
  assert.equal(embedded.split("\u0007").length - 1, 1, "exactly one terminator survives");
  assert.equal(embedded.indexOf("\u001b", 1), -1, "no stray escape survives");
  const long = osc2Title("x".repeat(500));
  assert.ok(long.length <= 160, `title must be truncated, got ${String(long.length)}`);
  assert.equal(osc2Title("   "), "", "an empty title emits nothing");
});

test("DEC 1004 focus reporting has an enable and a disable form", () => {
  assert.equal(dec1004(true), "\u001b[?1004h");
  assert.equal(dec1004(false), "\u001b[?1004l");
});

// --- writer ----------------------------------------------------------------

function recorder(): { written: string[]; write: (text: string) => void } {
  const written: string[] = [];
  return { written, write: (text) => written.push(text) };
}

const READY: VtCapabilities = {
  osc133: true,
  osc9_4: true,
  osc7: true,
  dec1004: true,
  kittyGraphics: true,
  title: true,
  notify: true,
  cursor: true,
  osc8: true,
};

test("a writer emits nothing when every capability is off", () => {
  const sink = recorder();
  const writer = createVtWriter({
    caps: detectVtCapabilities({ tty: false, mode: "rpc", override: undefined, env: {} }),
    write: sink.write,
  });
  writer.osc133("C");
  writer.progress(3);
  writer.cwd("/tmp");
  writer.title("x");
  writer.reset();
  assert.deepEqual(sink.written, [], "headless runs must produce zero escape bytes");
});

test("a writer forwards only the enabled sequences", () => {
  const sink = recorder();
  const writer = createVtWriter({ caps: { ...READY, osc133: false }, write: sink.write });
  writer.osc133("C");
  writer.progress(1, 50);
  writer.cwd("/tmp");
  writer.title("pi");
  assert.deepEqual(sink.written, ["\u001b]9;4;1;50\u0007", "\u001b]7;file:///tmp\u0007", "\u001b]2;pi\u0007"]);
});

test("reset clears progress and focus reporting", () => {
  const sink = recorder();
  const writer = createVtWriter({ caps: READY, write: sink.write });
  writer.reset();
  assert.deepEqual(
    sink.written,
    ["\u001b]9;4;0\u0007", "\u001b[?1004l"],
    "graphics cleanup belongs to pi-tui, not to this teardown",
  );
});

test("reset is safe to call twice and always emits the same teardown set", () => {
  const sink = recorder();
  const writer = createVtWriter({ caps: READY, write: sink.write });
  writer.progress(3);
  writer.reset();
  sink.written.length = 0;
  writer.reset();
  assert.deepEqual(sink.written, ["\u001b]9;4;0\u0007", "\u001b[?1004l"], "a repeat reset is harmless");
});

test("a throwing sink never escapes the writer", () => {
  const writer = createVtWriter({
    caps: READY,
    write: () => {
      throw new Error("EPIPE");
    },
  });
  assert.doesNotThrow(() => {
    writer.progress(3);
    writer.reset();
  });
});

// --- registry & teardown ---------------------------------------------------

test("the VT state registry is process-wide and readable from another copy", () => {
  resetVtStateForTests();
  const caps = detectVtCapabilities(DUMB_GUARD);
  publishVtState({ caps, focused: true });
  assert.deepEqual(getVtState()?.caps, caps);
  assert.equal(vtCaps().osc133, true);
  resetVtStateForTests();
});

test("subscribers see focus changes and can unsubscribe", () => {
  resetVtStateForTests();
  const seen: boolean[] = [];
  const unsubscribe = subscribeVtState((state) => seen.push(state?.focused ?? false));
  publishVtState({ caps: detectVtCapabilities(DUMB_GUARD), focused: false });
  publishVtState({ caps: detectVtCapabilities(DUMB_GUARD), focused: true });
  unsubscribe();
  publishVtState({ caps: detectVtCapabilities(DUMB_GUARD), focused: false });
  assert.deepEqual(seen, [false, true]);
  resetVtStateForTests();
});

test("cleanup callbacks run once and in reverse registration order", () => {
  const order: string[] = [];
  registerVtCleanup(() => order.push("first"));
  registerVtCleanup(() => order.push("second"));
  runVtCleanup();
  runVtCleanup();
  assert.deepEqual(order, ["second", "first"], "LIFO, and only once");
});

test("a throwing cleanup callback does not skip the rest", () => {
  const order: string[] = [];
  registerVtCleanup(() => order.push("after"));
  registerVtCleanup(() => {
    throw new Error("boom");
  });
  assert.doesNotThrow(() => {
    runVtCleanup();
  });
  assert.deepEqual(order, ["after"]);
});

test("a command run is wrapped in OSC 133 and its result is untouched", async () => {
  const sink = recorder();
  const writer = createVtWriter({ caps: READY, write: sink.write });
  const payload = { details: { exitCode: 3 }, content: [{ type: "text", text: "out" }] };
  const result = await withCommandMarkers(
    writer,
    () => Promise.resolve(payload),
    (value) => (typeof value.details.exitCode === "number" ? value.details.exitCode : undefined),
  );
  assert.equal(result, payload, "the tool result must be returned by identity");
  assert.deepEqual(sink.written, ["\u001b]133;C\u0007", "\u001b]133;D;3\u0007"]);
});

test("a thrown command still closes the marker with a clean exit code", async () => {
  const sink = recorder();
  const writer = createVtWriter({ caps: READY, write: sink.write });
  await assert.rejects(
    withCommandMarkers(
      writer,
      () => Promise.reject(new Error("aborted")),
      () => undefined,
    ),
  );
  assert.deepEqual(sink.written, ["\u001b]133;C\u0007", "\u001b]133;D;0\u0007"]);
});

test("command markers emit nothing when osc133 is off", async () => {
  const sink = recorder();
  const writer = createVtWriter({ caps: { ...READY, osc133: false }, write: sink.write });
  await withCommandMarkers(
    writer,
    () => Promise.resolve(1),
    () => 0,
  );
  assert.deepEqual(sink.written, []);
});

test("OSC 9 notifications are sanitized and skip empty payloads", () => {
  assert.equal(oscNotification("pi", "turn finished"), "\u001b]9;pi — turn finished\u0007");
  assert.equal(oscNotification("pi", ""), "\u001b]9;pi\u0007");
  assert.equal(oscNotification("", ""), "");
  assert.equal(oscNotification("a\u0007b", "c\u001b[31md"), "\u001b]9;ab — cd\u0007");
});

test("notifications are gated and suppressed inside a multiplexer", () => {
  const sink = recorder();
  const writer = createVtWriter({ caps: { ...READY, notify: true }, write: sink.write });
  writer.notify("pi", "done");
  assert.deepEqual(sink.written, ["\u001b]9;pi — done\u0007"]);

  const off = recorder();
  createVtWriter({ caps: { ...READY, notify: false }, write: off.write }).notify("pi", "done");
  assert.deepEqual(off.written, []);

  const tmux = detectVtCapabilities({ tty: true, mode: "tui", override: undefined, env: { ...TTY_ENV, TMUX: "1" } });
  assert.equal(tmux.notify, false);
  const forced = detectVtCapabilities({
    tty: true,
    mode: "tui",
    override: { notify: true },
    env: { ...TTY_ENV, TMUX: "1" },
  });
  assert.equal(forced.notify, true, "explicit override still wins");
});

test("DECSCUSR emits steady shapes only", () => {
  assert.equal(decscusr("default"), "\u001b[0 q");
  assert.equal(decscusr("block"), "\u001b[2 q");
  assert.equal(decscusr("beam"), "\u001b[6 q");
});

test("explicit command markers and cursor changes are gated", () => {
  const sink = recorder();
  const writer = createVtWriter({
    caps: { ...READY, osc133: true, cursor: true },
    write: sink.write,
  });
  writer.commandStart();
  writer.commandEnd(2);
  writer.cursor("block");
  assert.deepEqual(sink.written, ["\u001b]133;C\u0007", "\u001b]133;D;2\u0007", "\u001b[2 q"]);

  const off = recorder();
  createVtWriter({ caps: { ...READY, osc133: false, cursor: false }, write: off.write }).commandStart();
  assert.deepEqual(off.written, []);
});

test("OSC 8 wraps text and closes itself on the same line", () => {
  const link = osc8Link("https://example.com/x", "docs");
  assert.equal(link, "\u001b]8;;https://example.com/x\u001b\\docs\u001b]8;;\u001b\\");
  assert.ok(link.endsWith("\u001b]8;;\u001b\\"), "the sequence must close, or everything after it becomes a link");
});

test("unsafe schemes and unrepresentable targets degrade to plain text", () => {
  assert.equal(osc8Link("javascript:alert(1)", "x"), "x");
  assert.equal(osc8Link("data:text/html,<script>", "x"), "x");
  assert.equal(osc8Link("", "x"), "x");
  assert.equal(osc8Link("https://example.com", ""), "");
});

test("a BEL inside a URL cannot terminate the sequence early", () => {
  const link = osc8Link("https://example.com/\u0007evil", "x");
  assert.equal(link.includes("\u0007"), false, "raw control characters are stripped, not escaped");
  assert.ok(link.includes("evil"));
});

test("fileUri builds an absolute file URI with a line anchor", () => {
  assert.equal(fileUri("/home/vx/.pi/agent/x.ts"), "file:///home/vx/.pi/agent/x.ts");
  assert.equal(fileUri("agent/x.ts", 42), "file:///agent/x.ts#L42");
  assert.equal(fileUri("/a/b.ts", 42, 7), "file:///a/b.ts#L42:7");
  assert.equal(fileUri("/a/b c.ts"), "file:///a/b%20c.ts");
  assert.equal(fileUri("/a/b.ts", 0), "file:///a/b.ts", "a non-positive line has no anchor");
});

test("links are gated: no capability means no extra bytes", () => {
  assert.equal(gatedLink(VT_OFF, "https://example.com", "x"), "x");
  assert.equal(gatedLink({ ...VT_OFF, osc8: true }, "https://example.com", "x").includes("]8;;"), true);
});

test("headless and multiplexed runs never enable OSC 8", () => {
  const env = { TERM: "xterm-256color", KITTY_WINDOW_ID: "1" };
  assert.equal(detectVtCapabilities({ override: "auto", tty: true, mode: "tui", env }).osc8, true);
  assert.equal(
    detectVtCapabilities({ override: "auto", tty: true, mode: "tui", env: { ...env, TMUX: "/tmp/t" } }).osc8,
    false,
  );
  assert.equal(detectVtCapabilities({ override: "auto", tty: false, mode: "tui", env }).osc8, false);
  assert.equal(detectVtCapabilities({ override: "auto", tty: true, mode: "rpc", env }).osc8, false);
});

test("an explicit per-feature override can force OSC 8 through a multiplexer", () => {
  const env = { TERM: "xterm-256color", TMUX: "/tmp/t", KITTY_WINDOW_ID: "1" };
  assert.equal(detectVtCapabilities({ override: { osc8: true }, tty: true, mode: "tui", env }).osc8, true);
});
