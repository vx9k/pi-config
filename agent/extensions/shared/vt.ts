// vt.ts — capability-gated VT sequences shared by extensions.
//
// `pi-tui` already owns the hard parts of the terminal protocol (DEC 2026
// synchronized output, the Kitty keyboard protocol, bracketed paste, OSC 8
// hyperlinks, OSC 52 clipboard and the APC hardware cursor), so nothing here
// duplicates them. This module only covers the sequences that no other layer
// emits, and it gates every one of them on a probe so headless, RPC, CI and
// `TERM=dumb` runs produce zero escape bytes.
//
// Pure: no pi imports. The capability snapshot lives in a process-wide
// `globalThis` slot because each extension is its own module graph.

import { createGlobalBridge } from "./bridge.ts";

export type VtFeature =
  | "osc133"
  | "osc9_4"
  | "osc7"
  | "dec1004"
  | "kittyGraphics"
  | "title"
  | "notify"
  | "cursor"
  | "osc8";

/** `auto` follows the probe, `off` disables everything, a map forces features. */
export type VtOverrides = "auto" | "off" | Partial<Record<VtFeature, boolean>>;

export interface VtCapabilities {
  osc133: boolean;
  osc9_4: boolean;
  osc7: boolean;
  dec1004: boolean;
  kittyGraphics: boolean;
  title: boolean;
  /** Desktop notification when a long turn ends while the terminal is unfocused. */
  notify: boolean;
  /** DECSCUSR cursor shape changes. */
  cursor: boolean;
  /** OSC 8 hyperlinks on clickable paths. */
  osc8: boolean;
}

const FEATURES: readonly VtFeature[] = [
  "osc133",
  "osc9_4",
  "osc7",
  "dec1004",
  "kittyGraphics",
  "title",
  "notify",
  "cursor",
  "osc8",
];

/** Every feature off: the safe default before a probe has run. */
export const VT_OFF: VtCapabilities = {
  osc133: false,
  osc9_4: false,
  osc7: false,
  dec1004: false,
  kittyGraphics: false,
  title: false,
  notify: false,
  cursor: false,
  osc8: false,
};

export interface VtDetectInput {
  override: VtOverrides | undefined;
  /** `process.stdout.isTTY` */
  tty: boolean;
  /** Pi's run mode: only `tui` is allowed to emit. */
  mode: string;
  env: Readonly<Record<string, string | undefined>>;
}

type VtEnv = Readonly<Record<string, string | undefined>>;

function envValue(env: VtEnv, key: string): string {
  return (env[key] ?? "").trim();
}

function isTruthyFlag(value: string): boolean {
  const normalized = value.toLowerCase();
  return normalized !== "" && normalized !== "0" && normalized !== "false" && normalized !== "no";
}

/**
 * A multiplexer does not forward most of these sequences: tmux/Zellij swallow
 * focus reporting and kitty graphics, and OSC 9;4 usually needs passthrough.
 */
function isMultiplexer(env: VtEnv): boolean {
  if (envValue(env, "TMUX") !== "" || envValue(env, "ZELLIJ") !== "") return true;
  const term = envValue(env, "TERM").toLowerCase();
  return term.startsWith("screen") || term.startsWith("tmux");
}

function isModernTerminal(env: VtEnv): boolean {
  if (envValue(env, "KITTY_WINDOW_ID") !== "") return true;
  if (envValue(env, "WEZTERM_PANE") !== "") return true;
  if (envValue(env, "GHOSTTY_RESOURCES_DIR") !== "") return true;
  if (envValue(env, "TERM_PROGRAM") !== "") return true;
  return /xterm|kitty|wezterm|ghostty|alacritty|foot|rio|contour|vte|iterm|256color|ansi/i.test(envValue(env, "TERM"));
}

/** Kitty graphics needs a terminal that implements it, not merely 256 colours. */
function hasKittyGraphics(env: VtEnv): boolean {
  if (envValue(env, "KITTY_WINDOW_ID") !== "") return true;
  if (envValue(env, "WEZTERM_PANE") !== "") return true;
  if (envValue(env, "GHOSTTY_RESOURCES_DIR") !== "") return true;
  const program = envValue(env, "TERM_PROGRAM").toLowerCase();
  if (program === "wezterm" || program === "ghostty" || program === "kitty") return true;
  return /kitty|wezterm|ghostty/i.test(envValue(env, "TERM"));
}

function baseCapabilities(env: VtEnv): VtCapabilities {
  const modern = isModernTerminal(env);
  const multiplexed = isMultiplexer(env);
  return {
    osc133: modern && !multiplexed,
    osc9_4: modern && !multiplexed,
    osc7: modern && !multiplexed,
    dec1004: modern && !multiplexed,
    kittyGraphics: hasKittyGraphics(env) && !multiplexed,
    // Window titles work almost everywhere, including inside multiplexers.
    title: envValue(env, "TERM") !== "",
    // Desktop notifications need a terminal that implements OSC 9; tmux/Zellij
    // drop it unless passthrough is configured, so the multiplexer rule applies.
    notify: modern && !multiplexed,
    // Cursor shape (DECSCUSR) is an xterm extension; tmux and Zellij do not
    // forward private sets reliably, so the multiplexer rule applies here too.
    cursor: modern && !multiplexed,
    // OSC 8 needs passthrough in tmux/Zellij, same rule as the other private
    // sequences; the user can force it per feature when they know theirs.
    osc8: modern && !multiplexed,
  };
}

/**
 * Resolve the capability set.
 *
 * Order matters: the headless/CI/dumb guard is absolute, so a stale override
 * cannot make a non-TTY run emit escapes; an explicit `off` disables the rest;
 * per-feature overrides then beat the heuristic (including through a
 * multiplexer, where the user knows their passthrough setup).
 */
export function detectVtCapabilities(input: VtDetectInput): VtCapabilities {
  const term = envValue(input.env, "TERM").toLowerCase();
  const headless = !input.tty || input.mode !== "tui" || term === "dumb" || isTruthyFlag(envValue(input.env, "CI"));
  if (headless) return { ...VT_OFF };

  const override = input.override;
  if (override === "off") return { ...VT_OFF };

  const detected = baseCapabilities(input.env);
  if (override === undefined || override === "auto") return detected;

  const merged: VtCapabilities = { ...detected };
  for (const feature of FEATURES) {
    const forced = override[feature];
    if (typeof forced === "boolean") merged[feature] = forced;
  }
  return merged;
}

// --- emitters --------------------------------------------------------------
// Every builder returns a complete, BEL-terminated sequence, or "" when the
// input cannot be represented safely.

export type Osc133Marker = "A" | "B" | "C" | "D";

export function osc133(marker: Osc133Marker, exitCode?: number): string {
  if (marker !== "D") return `\u001b]133;${marker}\u0007`;
  const code = exitCode === undefined || !Number.isFinite(exitCode) ? 0 : Math.max(0, Math.trunc(exitCode));
  return `\u001b]133;D;${String(code)}\u0007`;
}

export type ProgressState = 0 | 1 | 2 | 3 | 4;

/** `1` measured, `2` error, `3` indeterminate, `0` clear. */
export function osc9_4(state: ProgressState, progress?: number): string {
  if (state !== 1 || progress === undefined) return `\u001b]9;4;${String(state)}\u0007`;
  const value = Number.isFinite(progress) ? Math.min(100, Math.max(0, Math.trunc(progress))) : 0;
  return `\u001b]9;4;1;${String(value)}\u0007`;
}

/** `file://host/encoded/path`, with an empty host when none is supplied. */
export function osc7(path: string, hostname = ""): string {
  const normalized = path.startsWith("/") ? path : `/${path}`;
  const encoded = normalized
    .split("/")
    .map((segment) => encodeURIComponent(segment))
    .join("/");
  return `\u001b]7;file://${hostname}${encoded}\u0007`;
}

const TITLE_LIMIT = 120;

/** Strip control characters (which could break out of the sequence) and clamp. */
const ESC = String.fromCharCode(0x1b);

export function osc2Title(text: string): string {
  const cleaned = text
    // Drop complete CSI sequences first (ESC cannot be written literally in a
    // regex without tripping no-control-regex), so stripping the ESC alone
    // cannot leave a literal "[31m" behind.
    .split(ESC)
    .map((part, index) => (index === 0 ? part : part.replace(/^\[[0-9;?]*[ -/]*[@-~]/u, "")))
    .join("")
    .replace(/\p{Cc}/gu, "")
    .replace(/\s+/gu, " ")
    .trim();
  if (cleaned === "") return "";
  return `\u001b]2;${cleaned.slice(0, TITLE_LIMIT)}\u0007`;
}

/**
 * Desktop notification via `OSC 9`, the de-facto form supported by iTerm2,
 * WezTerm, kitty, Ghostty and VTE. Both fields are sanitized like a title so a
 * stray BEL cannot terminate the sequence early.
 */
export function oscNotification(title: string, body: string): string {
  const clean = (value: string): string =>
    value
      .split(ESC)
      .map((part, index) => (index === 0 ? part : part.replace(/^\[[0-9;?]*[ -/]*[@-~]/u, "")))
      .join("")
      .replace(/\p{Cc}/gu, "")
      .replace(/\s+/gu, " ")
      .trim();
  const head = clean(title);
  const text = clean(body);
  const summary = [head, text].filter((value) => value !== "").join(" — ");
  if (summary === "") return "";
  return `\u001b]9;${summary.slice(0, TITLE_LIMIT)}\u0007`;
}

/** Schemes a terminal may hand to an opener; anything else stays plain text. */
const SAFE_LINK_SCHEMES: readonly string[] = ["file:", "https:", "http:", "mailto:"];

/**
 * A `file://` URI for a workspace path, optionally anchored to a line/column.
 *
 * The `#L<line>` form is what kitty, WezTerm and Ghostty-style editors parse;
 * encoding is left to `encodeURI` so spaces and unicode survive.
 */
export function fileUri(path: string, line?: number, column?: number): string {
  const normalized = path.replace(/[\\]/gu, "/");
  const encoded = encodeURI(normalized.startsWith("/") ? normalized : "/" + normalized);
  const anchor =
    line !== undefined && Number.isInteger(line) && line > 0
      ? "#L" +
        String(line) +
        (column !== undefined && Number.isInteger(column) && column > 0 ? ":" + String(column) : "")
      : "";
  return "file://" + encoded + anchor;
}

/**
 * OSC 8 hyperlink.
 *
 * Emits the same framing as pi-tui's `hyperlink(text, url)` (ST-terminated), but
 * this module is pure - it runs under plain `node --test` - so it cannot import
 * pi-tui to reuse it. What it adds over that helper is validation: only opener
 * schemes are accepted and control characters are stripped, because a URL built
 * from a workspace path is attacker-influenced data.
 *
 * Returns the text unchanged when the URL is unsafe or unrepresentable: a broken
 * link must never cost the caller its visible content.
 */
export function osc8Link(url: string, text: string): string {
  const target = url
    .split(ESC)
    .map((part, index) => (index === 0 ? part : part.replace(/^\[[0-9;?]*[ -/]*[@-~]/u, "")))
    .join("")
    .replace(/\p{Cc}/gu, "")
    .trim();
  if (target === "" || text === "") return text;
  const lower = target.toLowerCase();
  if (!SAFE_LINK_SCHEMES.some((scheme) => lower.startsWith(scheme))) return text;
  return "\u001b]8;;" + target + "\u001b\\" + text + "\u001b]8;;\u001b\\";
}

/**
 * OSC 8 wrap gated on the resolved capability set: when the feature is off the
 * plain text is returned, so a non-TTY run emits exactly zero extra bytes.
 */
export function gatedLink(caps: VtCapabilities, url: string, text: string): string {
  return caps.osc8 ? osc8Link(url, text) : text;
}

export type CursorShape = "default" | "block" | "beam";

const CURSOR_CODES: Record<CursorShape, number> = { default: 0, block: 2, beam: 6 };

/** DECSCUSR: steady (non-blinking) cursor shapes, so no repaint churn. */
export function decscusr(shape: CursorShape): string {
  return "\u001b[" + String(CURSOR_CODES[shape]) + " q";
}

export function dec1004(enable: boolean): string {
  return enable ? "\u001b[?1004h" : "\u001b[?1004l";
}

// --- writer ----------------------------------------------------------------

export interface VtWriterOptions {
  caps: VtCapabilities;
  /** Raw sink, normally `process.stdout.write`. Throwing sinks are swallowed. */
  write: (text: string) => void;
}

export interface VtWriter {
  readonly caps: VtCapabilities;
  osc133(marker: Osc133Marker, exitCode?: number): void;
  progress(state: ProgressState, progress?: number): void;
  cwd(path: string, hostname?: string): void;
  title(text: string): void;
  /** Desktop notification (no-op unless the terminal supports OSC 9). */
  notify(title: string, body: string): void;
  /** Explicit OSC 133 command boundaries (for tools other than `bash`). */
  commandStart(): void;
  commandEnd(exitCode: number): void;
  /** DECSCUSR shape change. */
  cursor(shape: CursorShape): void;
  /** Clear progress and disable focus reporting (graphics stay pi-tui's). */
  reset(): void;
}

export function createVtWriter(options: VtWriterOptions): VtWriter {
  const { caps } = options;

  const emit = (sequence: string): void => {
    if (sequence === "") return;
    try {
      options.write(sequence);
    } catch {
      // A closed stdout (EPIPE) must not break tool execution or teardown.
    }
  };

  return {
    caps,
    osc133: (marker, exitCode) => {
      if (!caps.osc133) return;
      emit(osc133(marker, exitCode));
    },
    progress: (state, progress) => {
      if (!caps.osc9_4) return;
      emit(osc9_4(state, progress));
    },
    cwd: (path, hostname) => {
      if (!caps.osc7) return;
      emit(osc7(path, hostname));
    },
    title: (text) => {
      if (!caps.title) return;
      emit(osc2Title(text));
    },
    notify: (title, body) => {
      if (!caps.notify) return;
      emit(oscNotification(title, body));
    },
    commandStart: () => {
      if (!caps.osc133) return;
      emit(osc133("C"));
    },
    commandEnd: (exitCode) => {
      if (!caps.osc133) return;
      emit(osc133("D", exitCode));
    },
    cursor: (shape) => {
      if (!caps.cursor) return;
      emit(decscusr(shape));
    },
    reset: () => {
      if (caps.osc9_4) emit(osc9_4(0));
      if (caps.dec1004) emit(dec1004(false));
      // Graphics are not cleaned up here: pi-tui owns image placement and
      // deletion (`deleteKittyImage`/`deleteAllKittyPlacements`), and pretty
      // deletes only its own ids on teardown.
    },
  };
}

/**
 * Wrap one internal command run in OSC 133 markers.
 *
 * `C` precedes the output and `D;<exit>` closes it; an aborted or timed-out run
 * reports 0 rather than a half-written code. The markers go to the terminal
 * only: the resolved value is returned by identity, so nothing leaks into the
 * tool text handed back to the model.
 */
export async function withCommandMarkers<T>(
  writer: VtWriter,
  run: () => Promise<T>,
  exitCodeOf: (result: T) => number | undefined,
): Promise<T> {
  writer.osc133("C");
  let result: T | undefined;
  try {
    result = await run();
    return result;
  } finally {
    writer.osc133("D", result === undefined ? undefined : exitCodeOf(result));
  }
}

// --- process-wide registry -------------------------------------------------

export interface VtState {
  caps: VtCapabilities;
  focused: boolean;
}

const bridge = createGlobalBridge<VtState>(Symbol.for("pi.vt.state"));

export function publishVtState(state: VtState): void {
  bridge.set(state);
}

export function getVtState(): VtState | undefined {
  return bridge.get();
}

export function subscribeVtState(listener: (state: VtState | undefined) => void): () => void {
  return bridge.subscribe(listener);
}

/** Capabilities from the shared snapshot; all off until a probe publishes. */
export function vtCaps(): VtCapabilities {
  return bridge.get()?.caps ?? VT_OFF;
}

/** Drop the snapshot (tests, and `/reload` of the owner). */
export function resetVtStateForTests(): void {
  bridge.clear();
}

// --- teardown --------------------------------------------------------------

/**
 * Cleanups are per module copy on purpose: each extension tears down what it
 * registered, and `/reload` runs the old copy's shutdown before the new one
 * starts. They run LIFO and exactly once.
 */
const cleanups: (() => void)[] = [];

/** Register a teardown; returns an idempotent unregister. */
export function registerVtCleanup(cleanup: () => void): () => void {
  cleanups.push(cleanup);
  return () => {
    const index = cleanups.lastIndexOf(cleanup);
    if (index >= 0) cleanups.splice(index, 1);
  };
}

/** Run every registered teardown, newest first. Safe to call repeatedly. */
export function runVtCleanup(): void {
  while (cleanups.length > 0) {
    const cleanup = cleanups.pop();
    if (cleanup === undefined) continue;
    try {
      cleanup();
    } catch {
      // One failing teardown must not leave the terminal dirty for the rest.
      continue;
    }
  }
}
