// index.ts — pretty TUI extension for pi.
//
// Polish + a zero-token full-height side panel:
//   • custom editor border with model/thinking/context/cwd/branch status
//   • moving gradient shimmer along the top border and a spinner while working
//   • animated braille spinner in the terminal title while working
//   • optional hiding of the built-in footer and working row
//   • full-height resizable/draggable right-hand split panel in fullscreen mode
//     (wraps pi's fullscreen layout root with an HStack)
//   • code panel streams write/edit arguments live from the model's tool-call
//     stream and reconstructs the latest written file on session resume
//   • activity tracker in the side panel (working/idle, recent tools, durations)
//   • write/edit tool calls stay compact in the main chat (expand with ctrl+o)
//
// Toggle at runtime with /pretty [on|off|reload|status]. Config lives in
// <agentDir>/pretty.json.
import { basename } from "node:path";
import {
  CustomEditor,
  getAgentDir,
  getLanguageFromPath,
  highlightCode,
  type ExtensionAPI,
  type ExtensionContext,
  type KeybindingsManager,
} from "@earendil-works/pi-coding-agent";
import {
  HStack,
  Text,
  foregroundAnsi,
  isViewportTUI,
  mixColors,
  truncateToWidth,
  visibleWidth,
  type Component,
  type EditorTheme,
  type TUI,
  type TuiMouseEvent,
  type TuiMouseEventResult,
  type ViewportTUI,
} from "@earendil-works/pi-tui";
import type { Theme } from "@earendil-works/pi-coding-agent";
import {
  animationDelayMs,
  lockedInIcon,
  spinnerFrame,
  turboWaveIntensity,
  waveIntensity,
} from "./animation.ts";
import {
  addDeltaSample,
  createRateWindow,
  estimateTokensPerSecond,
  lockInActivityLabel,
  lockInDegree,
  lockInTickMs,
  lockedInPhrase,
  pushSparkSample,
  sparkline,
  type LockInDegree,
  type LockInPhase,
  type RateWindow,
} from "./metrics.ts";
import {
  loadPrettyConfig,
  parsePrettyConfig,
  prettyConfigPath,
  savePrettyConfig,
  type PrettyConfig,
} from "./config.ts";
import {
  formatCompactionLabel,
  formatContextLabel,
  formatTddLabel,
  formatCost,
  formatCwd,
  formatLockedInStatus,
  formatModelLabel,
  formatRouteCompact,
  formatThinking,
  compactToolResult,
  routeSegments,
} from "./format.ts";
import { displayPhase, phaseColor, phaseLabel, type DisplayPhase } from "./phases.ts";
import { getRoute, onRouteChange } from "../shared/openrouter-route.ts";
import { getCompactionStatus } from "../shared/compaction-status.ts";
import { getTddStatus } from "../shared/tdd-status.ts";
import {
  displayPath,
  formatElapsed,
  previewDisplayLines,
  summarizeToolCall,
  truncate,
  updatePreview,
  withPreviewPhase,
  type CodePreview,
  type DisplayLine,
} from "./preview.ts";

const RESET_FG = "\x1b[39m";
const MIN_SIDEBAR_WIDTH = 26;
const MIN_LEFT_WIDTH = 40;
const DIVIDER_WIDTH = 3;

interface ToolActivity {
  id: string;
  name: string;
  label: string;
  status: "streaming" | "running" | "done" | "error";
  startedAt: number;
  endedAt?: number;
  durationMs?: number;
}

function selectedRule(
  width: number,
  left: string,
  right: string,
  edge: (text: string) => string,
  fill: (startCol: number, gap: number) => string,
): string {
  if (width <= 0) return "";
  if (width === 1) return edge("─");

  let leftText = left;
  let rightText = right;
  const fixedWidth = 2;
  const minimumGap = 3;

  while (
    fixedWidth + visibleWidth(leftText) + visibleWidth(rightText) + minimumGap > width &&
    visibleWidth(rightText) > 0
  ) {
    rightText = truncateToWidth(rightText, Math.max(0, visibleWidth(rightText) - 1), "");
  }
  while (
    fixedWidth + visibleWidth(leftText) + visibleWidth(rightText) + minimumGap > width &&
    visibleWidth(leftText) > 0
  ) {
    leftText = truncateToWidth(leftText, Math.max(0, visibleWidth(leftText) - 1), "");
  }

  const gap = Math.max(0, width - fixedWidth - visibleWidth(leftText) - visibleWidth(rightText));
  const startCol = 1 + visibleWidth(leftText);
  return `${edge("─")}${leftText}${fill(startCol, gap)}${rightText}${edge("─")}`;
}

function renderShimmer(theme: Theme, gap: number, startCol: number, frame: number): string {
  if (gap <= 0) return "";
  const mode = theme.getColorMode();
  const base = theme.colors.border;
  const highlight = mixColors(theme.colors.accent, theme.colors.success, 0.35);
  let out = "";
  for (let i = 0; i < gap; i++) {
    const intensity = waveIntensity(startCol + i, frame, 28, 9);
    const color = intensity <= 0.01 ? base : mixColors(base, highlight, Math.min(1, intensity));
    out += foregroundAnsi(color, mode) + "─";
  }
  return out + RESET_FG;
}

function renderSpinner(theme: Theme, frame: number): string {
  const amount = (Math.sin(frame * 0.55) + 1) / 2;
  const color = mixColors(theme.colors.accent, theme.colors.success, amount);
  return foregroundAnsi(color, theme.getColorMode()) + spinnerFrame(frame) + RESET_FG;
}

function renderLockedInGlyph(theme: Theme, frame: number): string {
  const palette = [theme.colors.accent, theme.colors.warning, theme.colors.success];
  const color = palette[((Math.trunc(frame) % palette.length) + palette.length) % palette.length] ?? theme.colors.accent;
  return foregroundAnsi(color, theme.getColorMode()) + lockedInIcon(frame) + RESET_FG;
}

function renderLockedInShimmer(theme: Theme, gap: number, startCol: number, phase: number): string {
  if (gap <= 0) return "";
  const mode = theme.getColorMode();
  const base = theme.colors.border;
  const hot = mixColors(theme.colors.accent, theme.colors.warning, 0.45);
  const hotter = mixColors(theme.colors.success, theme.colors.accent, 0.4);
  let out = "";
  for (let i = 0; i < gap; i++) {
    const intensity = turboWaveIntensity(startCol + i, phase);
    if (intensity <= 0.01) {
      out += foregroundAnsi(base, mode) + "─";
      continue;
    }
    const color = mixColors(base, intensity > 0.7 ? hot : hotter, Math.min(1, intensity));
    out += foregroundAnsi(color, mode) + (intensity > 0.86 ? "━" : "─");
  }
  return out + RESET_FG;
}

class EmptyFooter implements Component {
  render(): string[] {
    return [];
  }
  invalidate(): void {
    // nothing cached
  }
}

class SplitHStack extends HStack {
  setSidebarWidth(width: number): void {
    const entry = this.entries[2];
    if (entry) entry.basis = width;
  }
}

function clampSidebarWidth(width: number, totalColumns: number): number {
  const max = Math.max(MIN_SIDEBAR_WIDTH, totalColumns - MIN_LEFT_WIDTH - DIVIDER_WIDTH);
  return Math.max(MIN_SIDEBAR_WIDTH, Math.min(max, Math.trunc(width)));
}

function styledPreviewLines(lines: DisplayLine[], theme: Theme, preview: CodePreview): string[] {
  const lang = preview.path ? getLanguageFromPath(preview.path) : undefined;
  return lines.map((line) => {
    if (line.kind === "code") {
      const gutter = theme.fg("dim", String(line.lineNumber ?? 0).padStart(3) + " ");
      const clean = line.text.replace(/\t/g, "    ");
      let code = theme.fg("toolOutput", clean);
      if (lang && clean.trim() !== "") {
        try {
          const highlighted = highlightCode(clean, lang);
          if (highlighted[0] !== undefined) code = highlighted[0];
        } catch {
          // Fall back to plain themed code.
        }
      }
      return gutter + code;
    }
    if (line.kind === "add") return theme.fg("success", "+ " + line.text);
    if (line.kind === "del") return theme.fg("error", "- " + line.text);
    if (line.kind === "meta") return theme.fg("borderAccent", line.text);
    return theme.fg("dim", "  " + line.text);
  });
}

/**
 * Cost from a persisted usage record. Session files outlive pi versions, so
 * read the shape defensively instead of trusting today's types.
 */
function usageCostTotal(usage: unknown): number {
  const total = (usage as { cost?: { total?: unknown } | null } | null | undefined)?.cost?.total;
  return typeof total === "number" && Number.isFinite(total) ? total : 0;
}

function extractResultText(result: unknown): string {
  const content = (result as { content?: unknown } | null | undefined)?.content;
  if (!Array.isArray(content)) return "";
  return content
    .filter((c): c is { type: string; text?: string } => !!c && typeof c === "object")
    .filter((c) => c.type === "text" && typeof c.text === "string")
    .map((c) => c.text ?? "")
    .join("\n");
}

export default function (pi: ExtensionAPI) {
  let config: PrettyConfig = parsePrettyConfig(undefined);
  let applied = false;
  let workingHidden = false;
  let footerHidden = false;
  let indicatorApplied = false;
  let titleTouched = false;
  let activeTui: TUI | undefined;
  let activeCtx: ExtensionContext | undefined;
  let branch: string | undefined;
  let isWorking = false;
  let frame = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let workingStartedAt: number | undefined;
  let workingPhase: LockInPhase = "waiting";
  let rateWindow: RateWindow = createRateWindow(Date.now());
  let streamStartedAt = 0;
  let observedOutputTokens = 0;
  let shimmerPhase = 0;
  let sparkSamples: number[] = [];
  let lastSparkAt = 0;
  let lastTitleAt = 0;
  let lastTitleText = "";
  const activeTools = new Map<string, { name: string; startedAt: number }>();
  let activities: ToolActivity[] = [];
  let codePreview: CodePreview | undefined;
  let recentFiles: string[] = [];
  const streamKeys = new Map<number, string>();

  // Sidebar scroll state (absolute start line when manually scrolled).
  let sidebarScrollStart: number | undefined;
  let sidebarScrollMax = 0;
  let sidebarScrollCurrent = 0;

  // Session cost cache (keyed by leaf id).
  let costCacheLeaf: string | null | undefined;
  let costCacheValid = false;
  let costCacheValue = 0;

  // OpenRouter route updates repaint the panel/border when shaping changes.
  let routeUnsub: (() => void) | undefined;

  // Fullscreen split-panel state.
  let splitInstalled = false;
  let splitTui: ViewportTUI | undefined;
  let originalRoot: Component | undefined;
  let splitWrapper: Component | undefined;
  let splitCleanup: (() => void) | undefined;
  let sidebarWidth = parsePrettyConfig(undefined).sidePanel.width;

  const agentDir = () => getAgentDir();
  const requestRender = () => activeTui?.requestRender();

  // OpenRouter route line: plain text joined with a dim separator, one theme
  // colour per segment (tone names are theme colour names).
  const renderRouteLine = (width: number, theme: Theme): string | undefined => {
    if (!config.showRoute) return undefined;
    const route = getRoute();
    if (!route) return undefined;
    const segments = routeSegments(route);
    if (segments.length === 0) return undefined;
    const text = segments.map((segment) => theme.fg(segment.tone, segment.text)).join(theme.fg("dim", " · "));
    return truncateToWidth(text, width, "…", false);
  };

  const baseTitle = (cwd: string): string => {
    const session = pi.getSessionName();
    const dir = basename(cwd) || cwd;
    return session ? `π - ${session} - ${dir}` : `π - ${dir}`;
  };

  const currentTps = (): number =>
    config.lockedIn ? estimateTokensPerSecond(rateWindow, Date.now()) : 0;

  const currentDegree = (): LockInDegree => lockInDegree(currentTps(), workingPhase);

  const currentToolName = (): string | undefined => {
    if (activeTools.size === 0) return undefined;
    return [...activeTools.values()].sort((a, b) => a.startedAt - b.startedAt)[0]?.name;
  };

  /** Stage shown by the border and the sidebar: thinking, writing, reading, tool. */
  const currentPhase = (): DisplayPhase =>
    displayPhase({ working: isWorking, phase: workingPhase, toolName: currentToolName() });

  const phaseStatus = (elapsed: string): string =>
    `${phaseLabel(currentPhase()) || "idle"} ${elapsed}`;

  const lockedInActivityText = (): string => {
    let toolName: string | undefined;
    let toolElapsed: string | undefined;
    const [oldest] = [...activeTools.values()].sort((a, b) => a.startedAt - b.startedAt);
    if (workingPhase === "tool" && oldest) {
      toolName = oldest.name;
      toolElapsed = formatElapsed(Date.now() - oldest.startedAt);
    }
    return lockInActivityLabel(workingPhase, { tps: currentTps(), toolName, elapsed: toolElapsed });
  };

  const refreshTelemetry = () => {
    if (!config.lockedIn || !isWorking) return;
    const now = Date.now();
    const tps = currentTps();
    // Border wave speed tracks live output rate (slow pulse while waiting/tool).
    shimmerPhase += (workingPhase === "tool" || workingPhase === "waiting" ? 0.45 : 0.6) + Math.min(5, tps / 12);
    if (now - lastSparkAt >= 200) {
      sparkSamples = pushSparkSample(sparkSamples, tps, 12);
      lastSparkAt = now;
    }
  };

  const updateTitle = (working: boolean) => {
    if (!config.titlebarSpinner || activeCtx?.mode !== "tui") return;
    if (working) {
      titleTouched = true;
      const now = Date.now();
      if (config.lockedIn && now - lastTitleAt < 100) return;
      lastTitleAt = now;
      const text = config.lockedIn
        ? `${lockedInIcon(frame)} ${lockedInPhrase(currentDegree())} · ${lockedInActivityText()} · ${baseTitle(activeCtx.cwd)}`
        : `${spinnerFrame(frame)} ${baseTitle(activeCtx.cwd)}`;
      if (text === lastTitleText) return;
      lastTitleText = text;
      activeCtx.ui.setTitle(text);
    } else if (titleTouched) {
      lastTitleText = "";
      activeCtx.ui.setTitle(baseTitle(activeCtx.cwd));
    }
  };

  const workingDelayMs = (): number => {
    if (!config.lockedIn) return animationDelayMs();
    return lockInTickMs(currentTps(), workingPhase);
  };

  const stopTimer = () => {
    if (timer) {
      clearTimeout(timer);
      timer = undefined;
    }
  };

  const recordStreamTelemetry = (ame: unknown, message: unknown, now: number): void => {
    if (!config.lockedIn || !isWorking) return;
    const ev = (ame ?? {}) as {
      type?: unknown;
      delta?: unknown;
      partial?: { usage?: { output?: unknown } };
    };
    const type = typeof ev.type === "string" ? ev.type : "";
    if (type.includes("thinking")) workingPhase = "thinking";
    else if (type.includes("text")) workingPhase = "streaming";
    else if (type.includes("toolcall")) workingPhase = "toolcall";
    if (type.endsWith("_delta")) {
      if (typeof ev.delta === "string" && ev.delta.length > 0) {
        addDeltaSample(rateWindow, { at: now, chars: ev.delta.length });
      }
      const partialOut = ev.partial?.usage?.output;
      const messageOut = ((message as { usage?: { output?: unknown } } | undefined)?.usage)?.output;
      const outTokens =
        typeof partialOut === "number" ? partialOut : typeof messageOut === "number" ? messageOut : undefined;
      if (outTokens !== undefined && outTokens > observedOutputTokens) {
        addDeltaSample(rateWindow, { at: now, tokens: outTokens });
        observedOutputTokens = outTokens;
      }
    }
  };

  const resetTelemetry = () => {
    workingPhase = "waiting";
    rateWindow = createRateWindow(Date.now());
    streamStartedAt = 0;
    observedOutputTokens = 0;
    shimmerPhase = 0;
    sparkSamples = [];
    lastSparkAt = 0;
    lastTitleAt = 0;
    lastTitleText = "";
    activeTools.clear();
  };

  const startWorking = (ctx: ExtensionContext) => {
    if (!applied || ctx.mode !== "tui") return;
    activeCtx = ctx;
    isWorking = true;
    frame = 0;
    workingStartedAt = Date.now();
    resetTelemetry();
    stopTimer();
    updateTitle(true);
    const scheduleTick = () => {
      if (!isWorking) return;
      timer = setTimeout(() => {
        if (!isWorking) return;
        frame++;
        refreshTelemetry();
        updateTitle(true);
        activeTui?.requestRender();
        scheduleTick();
      }, workingDelayMs());
    };
    scheduleTick();
    activeTui?.requestRender();
  };

  const stopWorking = () => {
    isWorking = false;
    stopTimer();
    frame = 0;
    resetTelemetry();
    updateTitle(false);
    activeTui?.requestRender();
  };

  const refreshBranch = async (ctx: ExtensionContext) => {
    const cwd = ctx.cwd;
    try {
      const result = await pi.exec("git", ["branch", "--show-current"], { cwd });
      const stdout = result.stdout.trim();
      branch = stdout && stdout.length > 0 ? stdout : undefined;
    } catch {
      branch = undefined;
    }
    requestRender();
  };

  const getSessionCost = (ctx: ExtensionContext): number => {
    const leaf = ctx.sessionManager.getLeafId();
    if (costCacheValid && costCacheLeaf === leaf) return costCacheValue;
    let total = 0;
    for (const entry of ctx.sessionManager.getEntries()) {
      if (entry.type === "usage") {
        total += usageCostTotal(entry.usage);
      } else if (entry.type === "message") {
        const msg = entry.message as { role?: string; usage?: { cost?: { total?: number } } };
        if (msg.role === "assistant" || msg.role === "toolResult") total += usageCostTotal(msg.usage);
      } else if (entry.type === "compaction" || entry.type === "branch_summary") {
        total += usageCostTotal(entry.usage);
      }
    }
    costCacheLeaf = leaf;
    costCacheValid = true;
    costCacheValue = total;
    return total;
  };

  const rememberFile = (path: string) => {
    const clean = path.trim();
    if (!clean) return;
    recentFiles = [clean, ...recentFiles.filter((p) => p !== clean)].slice(0, 8);
  };

  const setCodePreview = (preview: CodePreview | undefined) => {
    const changed = preview?.toolCallId !== codePreview?.toolCallId;
    codePreview = preview;
    if (preview?.path) rememberFile(preview.path);
    if (changed) sidebarScrollStart = undefined;
  };

  const applyIndicator = (ctx: ExtensionContext) => {
    const theme = ctx.ui.theme;
    const frames = config.lockedIn
      ? Array.from({ length: 8 }, (_, i) => theme.fg(i % 2 === 0 ? "warning" : "accent", lockedInIcon(i)))
      : Array.from({ length: 10 }, (_, i) => {
          const glyph = spinnerFrame(i);
          return theme.fg(i % 2 === 0 ? "accent" : "success", glyph);
        });
    ctx.ui.setWorkingIndicator({ frames, intervalMs: workingDelayMs() });
    indicatorApplied = true;
  };

  // --- Activity + live code tracking ------------------------------------

  const upsertActivity = (
    id: string,
    patch: Partial<Omit<ToolActivity, "id">> & { name: string },
  ) => {
    let item = activities.find((a) => a.id === id);
    if (!item) {
      item = {
        id,
        name: patch.name,
        label: patch.label ?? "",
        status: patch.status ?? "streaming",
        startedAt: patch.startedAt ?? Date.now(),
        // Session replay creates finished activities in one call; keep their
        // timing or the sidebar shows no duration after /reload.
        ...(patch.endedAt !== undefined ? { endedAt: patch.endedAt } : {}),
        ...(patch.durationMs !== undefined ? { durationMs: patch.durationMs } : {}),
      };
      activities.push(item);
    } else {
      item.name = patch.name;
      if (patch.label !== undefined) item.label = patch.label;
      if (patch.status !== undefined) item.status = patch.status;
      if (patch.startedAt !== undefined) item.startedAt = patch.startedAt;
      if (patch.endedAt !== undefined) item.endedAt = patch.endedAt;
      if (patch.durationMs !== undefined) item.durationMs = patch.durationMs;
    }
    if (activities.length > 12) activities = activities.slice(-12);
  };

  const renameActivity = (oldId: string, newId: string) => {
    const existing = activities.find((a) => a.id === oldId);
    if (!existing) return;
    if (!activities.some((a) => a.id === newId)) existing.id = newId;
    else activities = activities.filter((a) => a.id !== oldId);
  };

  const hydrateFromSession = (ctx: ExtensionContext) => {
    activities = [];
    codePreview = undefined;
    recentFiles = [];
    sidebarScrollStart = undefined;
    costCacheValid = false;
    streamKeys.clear();
    const calls = new Map<string, { name: string; args: unknown }>();
    for (const entry of ctx.sessionManager.getBranch()) {
      if (entry.type !== "message") continue;
      const msg = entry.message as {
        role?: string;
        content?: unknown;
        toolCallId?: string;
        toolName?: string;
        details?: unknown;
        isError?: boolean;
        durationMs?: number;
        timestamp?: number;
      };
      if (msg.role === "assistant" && Array.isArray(msg.content)) {
        for (const block of msg.content as (Record<string, unknown> | null)[]) {
          if (block?.["type"] === "toolCall" && typeof block["id"] === "string") {
            calls.set(block["id"], {
              name: typeof block["name"] === "string" ? block["name"] : "tool",
              args: block["arguments"] ?? {},
            });
          }
        }
      } else if (msg.role === "toolResult") {
        const call = msg.toolCallId ? calls.get(msg.toolCallId) : undefined;
        const name = msg.toolName ?? call?.name ?? "tool";
        const args = call?.args;
        const label = summarizeToolCall(name, args, ctx.cwd);
        const status: ToolActivity["status"] = msg.isError ? "error" : "done";
        const durationMs = typeof msg.durationMs === "number" ? msg.durationMs : undefined;
        const endedAt =
          typeof msg.timestamp === "number" ? msg.timestamp : Date.parse(entry.timestamp) || Date.now();
        const startedAt = durationMs !== undefined ? endedAt - durationMs : endedAt;
        const id = msg.toolCallId ?? entry.id;
        upsertActivity(id, { name, label, status, startedAt, endedAt, ...(durationMs !== undefined ? { durationMs } : {}) });
        if ((name === "write" || name === "edit") && args !== undefined) {
          const p = updatePreview(undefined, id, name, args, status === "error" ? "error" : "done");
          if (p) {
            const diff = (msg.details as { diff?: unknown } | undefined)?.diff;
            setCodePreview(
              withPreviewPhase(p, p.toolCallId, status === "error" ? "error" : "done", {
                diff: typeof diff === "string" ? diff : undefined,
              }),
            );
          }
        }
      }
    }
  };

  const activeGlyph = (theme: Theme, tick: number): string =>
    config.lockedIn ? renderLockedInGlyph(theme, tick) : renderSpinner(theme, tick);

  const renderActivityLines = (width: number, maxRows: number, theme: Theme): string[] => {
    if (maxRows <= 0) return [];
    const now = Date.now();
    const elapsed = formatElapsed(now - (workingStartedAt ?? now));
    const degree = currentDegree();
    const lockedStatus = formatLockedInStatus(elapsed, frame, {
      degree,
      spark: sparkSamples.length > 0 ? sparkline(sparkSamples, 8) : undefined,
      activity: lockedInActivityText(),
    });
    const lockedColor =
      degree >= 3
        ? frame % 3 === 0
          ? "error"
          : frame % 3 === 1
            ? "warning"
            : "accent"
        : frame % 3 === 0
          ? "warning"
          : frame % 3 === 1
            ? "accent"
            : "success";
    const status = isWorking
      ? config.lockedIn
        ? `${renderLockedInGlyph(theme, frame)} ${theme.fg(lockedColor, lockedStatus)}`
        : `${renderSpinner(theme, frame)} ${theme.fg(phaseColor(currentPhase(), config.phaseColors), phaseStatus(elapsed))}`
      : `${theme.fg("success", "●")} ${theme.fg("muted", "idle")}`;
    const lines = [truncateToWidth(status, width, "…", false)];
    const rows = Math.max(0, maxRows - 1);
    const recent = rows > 0 ? activities.slice(-rows) : [];
    for (const activity of recent) {
      const icon =
        activity.status === "error"
          ? theme.fg("error", "✗")
          : activity.status === "done"
            ? theme.fg("success", "✓")
            : activeGlyph(theme, frame);
      const elapsed =
        activity.status === "running" || activity.status === "streaming"
          ? now - activity.startedAt
          : activity.durationMs;
      const timing = typeof elapsed === "number" ? theme.fg("dim", ` · ${formatElapsed(elapsed)}`) : "";
      const label = activity.label ? ` ${theme.fg("muted", activity.label)}` : "";
      lines.push(
        truncateToWidth(
          `${icon} ${theme.fg("toolTitle", activity.name)}${label}${timing}`,
          width,
          "…",
          false,
        ),
      );
    }
    return lines;
  };

  const renderSidebar = (width: number, height: number, theme: Theme): string[] => {
    const rows = Math.max(1, height);
    const line = (text: string) => truncateToWidth(` ${text}`, width, "…", true);
    const preview = codePreview;
    const footerRows = rows >= 14 ? Math.min(8, Math.max(5, Math.floor(rows / 5))) : 0;
    const bodyRows = Math.max(0, rows - 2 - footerRows);
    const cwd = activeCtx?.cwd ?? process.cwd();

    let headerInfo = "";
    let body: string[];
    if (preview) {
      const probe = previewDisplayLines(preview, bodyRows, sidebarScrollStart);
      const needsHint = bodyRows > 1 && (probe.total > bodyRows || probe.start > 0);
      const codeRows = needsHint ? bodyRows - 1 : bodyRows;
      const view = codeRows === bodyRows ? probe : previewDisplayLines(preview, codeRows, sidebarScrollStart);
      sidebarScrollMax = view.maxStart;
      sidebarScrollCurrent = view.start;
      headerInfo = view.info;
      body = styledPreviewLines(view.lines, theme, preview);
      if (needsHint) {
        const below = Math.max(0, view.total - (view.start + view.lines.length));
        const parts: string[] = [];
        if (view.start > 0) parts.push(`↑ ${view.start} above`);
        if (below > 0) parts.push(`↓ ${below} more lines`);
        parts.push("wheel to scroll");
        body.push(theme.fg("dim", `… ${parts.join(" · ")}`));
      }
      const remaining = bodyRows - body.length;
      if (remaining >= 4 && recentFiles.length > 0) {
        body.push("");
        body.push(theme.fg("muted", "recent files"));
        for (const file of recentFiles.slice(0, remaining - 2)) {
          body.push(`${theme.fg("dim", "• ")}${theme.fg("accent", displayPath(file, cwd))}`);
        }
      }
    } else {
      sidebarScrollMax = 0;
      sidebarScrollCurrent = 0;
      body = [theme.fg("dim", "No write/edit yet."), "", theme.fg("dim", "Streamed code appears here.")];
    }

    let header = theme.fg("dim", "code");
    if (preview) {
      const icon =
        preview.phase === "error"
          ? theme.fg("error", "✗")
          : preview.phase === "done"
            ? theme.fg("success", "✓")
            : activeGlyph(theme, frame);
      const path = displayPath(preview.path, cwd);
      const info = headerInfo ? ` · ${headerInfo}` : "";
      header = `${icon} ${theme.fg("accent", path || "(unknown file)")} ${theme.fg("dim", `· ${preview.toolName}${info}`)}`;
    }

    const out: string[] = [line(header), theme.fg("borderMuted", "─".repeat(width))];
    for (let i = 0; i < bodyRows; i++) out.push(line(body[i] ?? ""));
    if (footerRows > 0) {
      out.push(theme.fg("borderMuted", "─".repeat(width)));
      const routeLine = renderRouteLine(width - 1, theme);
      const budget = Math.max(0, footerRows - 1 - (routeLine ? 1 : 0));
      const activity = budget > 0 ? renderActivityLines(width - 1, budget, theme) : [];
      if (routeLine) out.push(line(routeLine));
      for (let i = 0; i < budget; i++) out.push(line(activity[i] ?? ""));
    }
    while (out.length < rows) out.push(" ".repeat(width));
    return out.slice(0, rows).map((l) => truncateToWidth(l, width, "…", false));
  };

  const teardownSplit = () => {
    splitCleanup?.();
    splitCleanup = undefined;
    if (splitInstalled && splitTui && originalRoot) {
      try {
        splitTui.setLayoutRoot(originalRoot);
      } catch {
        // Renderer may already be torn down.
      }
    }
    splitInstalled = false;
    splitTui = undefined;
    originalRoot = undefined;
    splitWrapper = undefined;
  };

  const installSplit = (tui: TUI, ctx: ExtensionContext) => {
    if (!isViewportTUI(tui)) return;
    const rawRoot = Reflect.get(tui, "layoutRoot") as Component | undefined;
    if (!rawRoot) return;
    if (splitInstalled && splitTui === tui && splitWrapper === rawRoot) return;
    teardownSplit();

    splitTui = tui;
    originalRoot = rawRoot;
    sidebarWidth = clampSidebarWidth(config.sidePanel.width, tui.terminal.columns);

    let dragging = false;
    let hovered = false;
    let dragOffset = Math.floor(DIVIDER_WIDTH / 2);
    let hoverTimer: ReturnType<typeof setTimeout> | undefined;
    const clearHoverTimer = () => {
      if (hoverTimer) {
        clearTimeout(hoverTimer);
        hoverTimer = undefined;
      }
    };
    splitCleanup = clearHoverTimer;

    const panelVisible = (vp: { width: number; height: number }) =>
      config.enabled &&
      config.sidePanel.enabled &&
      vp.width >= config.sidePanel.minTerminalWidth &&
      vp.width >= MIN_LEFT_WIDTH + MIN_SIDEBAR_WIDTH + DIVIDER_WIDTH;

    const divider: Component = {
      render: (width: number) => {
        const theme = activeCtx?.ui.theme ?? ctx.ui.theme;
        const left = Math.max(0, Math.floor((width - 1) / 2));
        const right = Math.max(0, width - 1 - left);
        const cell = `${' '.repeat(left)}│${' '.repeat(right)}`;
        const color = dragging || hovered ? "accent" : "borderMuted";
        return Array.from({ length: Math.max(1, tui.terminal.rows) }, () => theme.fg(color, cell));
      },
      invalidate() {
        // renders from live state; nothing cached
      },
      handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
        if (event.type === "move" && !dragging) {
          hovered = true;
          clearHoverTimer();
          hoverTimer = setTimeout(() => {
            hovered = false;
            tui.requestRender();
          }, 220);
          return { handled: true, render: true };
        }
        if (event.type === "press" && event.button === "left") {
          dragging = true;
          hovered = false;
          dragOffset = Math.max(0, Math.min(DIVIDER_WIDTH - 1, event.x));
          clearHoverTimer();
          tui.requestRender();
          return { handled: true, capture: true, render: true };
        }
        if (event.type === "drag") {
          const total = tui.terminal.columns;
          const leftWidth = event.screenX - dragOffset;
          const next = clampSidebarWidth(total - DIVIDER_WIDTH - leftWidth, total);
          if (next !== sidebarWidth) {
            sidebarWidth = next;
            splitStack.setSidebarWidth(next);
            tui.requestRender();
          }
          return { handled: true, render: true };
        }
        if (event.type === "release") {
          const wasDragging = dragging;
          dragging = false;
          if (wasDragging) {
            config = { ...config, sidePanel: { ...config.sidePanel, width: sidebarWidth } };
            savePrettyConfig(agentDir(), config);
            tui.requestRender();
          }
          return { handled: true, render: wasDragging };
        }
        if (event.type === "click") return { handled: true };
        return undefined;
      },
    };

    const sidebar: Component = {
      render: (width: number) =>
        renderSidebar(width, Math.max(1, tui.terminal.rows), activeCtx?.ui.theme ?? ctx.ui.theme),
      invalidate() {
        // renders from live state; nothing cached
      },
      handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
        if (event.type !== "wheel") return undefined;
        if (!codePreview || sidebarScrollMax <= 0) return { handled: true };
        const delta = typeof event.wheelDelta === "number" ? Math.trunc(event.wheelDelta) : 0;
        if (delta === 0) return { handled: true };
        const next = Math.max(0, Math.min(sidebarScrollMax, sidebarScrollCurrent + delta));
        const following = codePreview.phase === "streaming" || codePreview.phase === "running";
        const autoStart = following ? sidebarScrollMax : 0;
        if (next !== sidebarScrollCurrent || (following && next === sidebarScrollMax && sidebarScrollStart !== undefined)) {
          sidebarScrollStart = next === autoStart ? undefined : next;
          tui.requestRender();
          return { handled: true, render: true };
        }
        return { handled: true };
      },
    };

    const splitStack = new SplitHStack([
      { component: originalRoot, basis: 0, grow: 1, shrink: 1, minSize: 30 },
      {
        component: divider,
        basis: DIVIDER_WIDTH,
        grow: 0,
        shrink: 0,
        minSize: DIVIDER_WIDTH,
        maxSize: DIVIDER_WIDTH,
        visible: (vp) => panelVisible(vp),
      },
      {
        component: sidebar,
        basis: sidebarWidth,
        grow: 0,
        shrink: 1,
        minSize: MIN_SIDEBAR_WIDTH,
        maxSize: 400,
        visible: (vp) => panelVisible(vp),
      },
    ]);
    splitWrapper = splitStack;
    splitInstalled = true;
    tui.setLayoutRoot(splitStack);
  };

  const applyUi = (ctx: ExtensionContext) => {
    if (ctx.mode !== "tui") return;
    activeCtx = ctx;
    applied = true;

    if (config.hideWorkingRow) {
      ctx.ui.setWorkingVisible(false);
      workingHidden = true;
    }
    applyIndicator(ctx);

    if (config.hideFooter) {
      ctx.ui.setFooter(() => new EmptyFooter());
      footerHidden = true;
    }

    class PrettyEditor extends CustomEditor {
      constructor(tui: TUI, theme: EditorTheme, keybindings: KeybindingsManager) {
        super(tui, theme, keybindings, { paddingX: 0, embedWorkingStatus: false });
        activeTui = tui;
      }

      protected override renderTopBorder(width: number, hiddenLineCount: number): string {
        const thm = activeCtx?.ui.theme ?? ctx.ui.theme;
        const edge = (text: string) => this.borderColor(text);
        const degree = config.lockedIn && isWorking ? currentDegree() : 0;
        const phraseColor =
          degree >= 3 ? (frame % 2 === 0 ? "error" : "warning") : degree === 2 ? "warning" : "accent";
        const left = isWorking
          ? config.lockedIn
            ? ` ${renderLockedInGlyph(thm, frame)} ${thm.fg(phraseColor, `${lockedInPhrase(degree)} · ${lockedInActivityText()}`)} `
            : ` ${renderSpinner(thm, frame)} ${thm.fg(phaseColor(currentPhase(), config.phaseColors), phaseLabel(currentPhase()))} `
          : ` ${thm.fg("borderAccent", "✦")} ${thm.fg("accent", "π")} `;
        const sessionName = pi.getSessionName();
        const right =
          hiddenLineCount > 0
            ? ` ${thm.fg("warning", `↑ ${hiddenLineCount} more`)} `
            : sessionName
              ? ` ${thm.fg("muted", sessionName)} `
              : "";
        const fill = (startCol: number, gap: number) => {
          if (config.shimmer && isWorking && gap > 0) {
            return config.lockedIn
              ? renderLockedInShimmer(thm, gap, startCol, shimmerPhase)
              : renderShimmer(thm, gap, startCol, frame);
          }
          return edge("─".repeat(Math.max(0, gap)));
        };
        return selectedRule(width, left, right, edge, fill);
      }

      protected override renderBottomBorder(width: number, hiddenLineCount: number): string {
        const thm = activeCtx?.ui.theme ?? ctx.ui.theme;
        const edge = (text: string) => this.borderColor(text);
        const model = formatModelLabel(ctx.model);
        const thinking = formatThinking(pi.getThinkingLevel());
        // Minimal: an "off" level adds noise, so it is omitted entirely.
        const modelLabel = thinking === "off" ? model : `${model} · ${thinking}`;
        const hiddenPrefix =
          hiddenLineCount > 0 ? thm.fg("warning", ` ↓ ${hiddenLineCount} more`) + thm.fg("dim", " · ") : "";
        const route = config.showRoute ? getRoute() : undefined;
        const compact = route ? formatRouteCompact(route) : "";
        const routeSuffix = compact
          ? `${thm.fg("dim", " · ")}${thm.fg(route?.cache === "HIT" ? "success" : "muted", compact)}`
          : "";
        const left = ` ${hiddenPrefix}${thm.fg("muted", modelLabel)}${routeSuffix} `;

        const usage = ctx.getContextUsage();
        const percent = usage?.percent ?? null;
        const ctxColor =
          percent !== null && percent >= 85 ? "error" : percent !== null && percent >= 70 ? "warning" : "muted";
        const where = `${formatCwd(ctx.cwd)}${branch ? ` (${branch})` : ""}`;
        const cost = formatCost(getSessionCost(ctx));
        const compaction = formatCompactionLabel(getCompactionStatus());
        const compactionSuffix = compaction
          ? `${thm.fg("dim", " · ")}${thm.fg("muted", compaction)}`
          : "";
        const tdd = formatTddLabel(getTddStatus());
        const tddSuffix = tdd ? `${thm.fg("dim", " · ")}${thm.fg("accent", tdd)}` : "";
        const right = ` ${thm.fg("muted", cost)}${thm.fg("dim", " · ")}${thm.fg(ctxColor, formatContextLabel(usage))}${compactionSuffix}${tddSuffix}${thm.fg("dim", " · ")}${thm.fg("muted", where)} `;

        return selectedRule(width, left, right, edge, (_startCol, gap) => edge("─".repeat(Math.max(0, gap))));
      }
    }

    ctx.ui.setEditorComponent((tui, theme, keybindings) => {
      activeTui = tui;
      if (config.sidePanel.enabled) installSplit(tui, ctx);
      return new PrettyEditor(tui, theme, keybindings);
    });
    if (config.titlebarSpinner) {
      titleTouched = true;
      lastTitleText = "";
      const prefix = isWorking
        ? config.lockedIn
          ? `${lockedInIcon(frame)} ${lockedInPhrase(currentDegree())} · ${lockedInActivityText()} · `
          : `${spinnerFrame(frame)} `
        : "";
      const text = `${prefix}${baseTitle(ctx.cwd)}`;
      lastTitleText = text;
      ctx.ui.setTitle(text);
    }
    void refreshBranch(ctx);
  };

  const teardownUi = (ctx: ExtensionContext) => {
    stopTimer();
    isWorking = false;
    frame = 0;
    if (ctx.mode !== "tui") {
      applied = false;
      teardownSplit();
      return;
    }
    if (applied) {
      ctx.ui.setEditorComponent(undefined);
      if (footerHidden) ctx.ui.setFooter(undefined);
      if (workingHidden) ctx.ui.setWorkingVisible(true);
      if (indicatorApplied) ctx.ui.setWorkingIndicator(undefined);
      if (titleTouched) ctx.ui.setTitle(baseTitle(ctx.cwd));
    }
    teardownSplit();
    applied = false;
    workingHidden = false;
    footerHidden = false;
    indicatorApplied = false;
    titleTouched = false;
    activeTui = undefined;
    activeCtx = undefined;
    branch = undefined;
  };

  // Compact main-chat renderers for write/edit (code lives in the side panel).
  pi.registerToolRenderer((toolName, next) => {
    const base = next();
    if (toolName !== "write" && toolName !== "edit") return base;
    return {
      ...base,
      renderCall(args, theme, context) {
        if (
          !config.sidePanel.enabled ||
          !config.sidePanel.compactWriteEdit ||
          context.expanded
        ) {
          return base?.renderCall
            ? base.renderCall(args, theme, context)
            : new Text(theme.fg("toolTitle", toolName), 0, 0);
        }
        const a = (args ?? {}) as Record<string, unknown>;
        const rawPath = typeof a["file_path"] === "string" ? a["file_path"] : typeof a["path"] === "string" ? a["path"] : "";
        const shownPath = displayPath(rawPath, context.cwd) || "…";
        const streaming = !context.argsComplete;
        const title = `${theme.fg("accent", "✎ ")}${theme.fg("toolTitle", theme.bold(`${toolName} `))}${theme.fg("accent", shownPath)}`;
        if (toolName === "write") {
          const content = typeof a["content"] === "string" ? a["content"] : "";
          const lines = content === "" ? 0 : content.replace(/\r?\n$/, "").split(/\r?\n/).length;
          return new Text(
            `${title}${theme.fg("dim", ` · ${lines} line${lines === 1 ? "" : "s"}${streaming ? " · streaming" : ""}`)}`,
            0,
            0,
          );
        }
        const edits = Array.isArray(a["edits"]) ? a["edits"].length : 0;
        return new Text(
          `${title}${theme.fg("dim", ` · ${edits} edit${edits === 1 ? "" : "s"}${streaming ? " · streaming" : ""}`)}`,
          0,
          0,
        );
      },
      renderResult(result, options, theme, context) {
        if (
          !config.sidePanel.enabled ||
          !config.sidePanel.compactWriteEdit ||
          options.expanded
        ) {
          return base?.renderResult
            ? base.renderResult(result, options, theme, context)
            : new Text("", 0, 0);
        }
        if (context.isError) {
          const text = extractResultText(result).replace(/\s+/g, " ").trim();
          return new Text(theme.fg("error", `✗ ${truncate(text || "tool failed", 110)}`), 0, 0);
        }
        return new Text("", 0, 0);
      },
    };
  });

  // Compact result rows for long devtools output; ctrl+o expands.
  pi.registerToolRenderer((toolName, next) => {
    const base = next();
    if (toolName !== "checks" && toolName !== "diagnostics" && toolName !== "review") return base;
    return {
      ...(base ?? {}),
      renderResult(result, options, theme, context) {
        if (options.expanded) {
          return base?.renderResult
            ? base.renderResult(result, options, theme, context)
            : new Text("", 0, 0);
        }
        const text = extractResultText(result).trim();
        if (context.isError) {
          return new Text(theme.fg("error", `✗ ${truncate(text.replace(/\s+/g, " ") || "tool failed", 110)}`), 0, 0);
        }
        const summary = compactToolResult(toolName, text);
        if (!summary) {
          return base?.renderResult
            ? base.renderResult(result, options, theme, context)
            : new Text("", 0, 0);
        }
        return new Text(
          `${theme.fg("dim", summary.summary)}${theme.fg("muted", ` · ${summary.totalLines} lines · ctrl+o`)}`,
          0,
          0,
        );
      },
    };
  });

  // --- Events ------------------------------------------------------------

  pi.on("session_start", (_event, ctx) => {
    config = loadPrettyConfig(agentDir());
    sidebarWidth = config.sidePanel.width;
    workingStartedAt = undefined;
    costCacheValid = false;
    routeUnsub?.();
    routeUnsub = onRouteChange(() => requestRender());
    hydrateFromSession(ctx);
    if (config.enabled) applyUi(ctx);
  });

  pi.on("session_tree", (_event, ctx) => {
    hydrateFromSession(ctx);
    requestRender();
  });

  pi.on("session_shutdown", () => {
    routeUnsub?.();
    routeUnsub = undefined;
    stopTimer();
    teardownSplit();
    if (activeCtx?.mode === "tui" && titleTouched) {
      try {
        activeCtx.ui.setTitle(baseTitle(activeCtx.cwd));
      } catch {
        // UI may already be torn down.
      }
    }
    activeTui = undefined;
    activeCtx = undefined;
  });

  pi.on("session_info_changed", () => {
    if (config.titlebarSpinner && activeCtx?.mode === "tui") updateTitle(isWorking);
  });

  pi.on("message_start", (event) => {
    if (event.message.role !== "assistant") return;
    streamKeys.clear();
    const now = Date.now();
    rateWindow = createRateWindow(now);
    streamStartedAt = now;
    observedOutputTokens = 0;
    if (isWorking) workingPhase = "waiting";
    if (config.lockedIn && isWorking) requestRender();
  });

  pi.on("message_end", (event) => {
    if (event.message.role !== "assistant") return;
    if (!config.lockedIn) return;
    const usage = (event.message as { usage?: { output?: unknown } }).usage;
    const output = typeof usage?.output === "number" && Number.isFinite(usage.output) ? usage.output : 0;
    const durationMs = streamStartedAt > 0 ? Math.max(1, Date.now() - streamStartedAt) : 0;
    if (output > 0 && durationMs > 0) {
      sparkSamples = pushSparkSample(sparkSamples, (output / durationMs) * 1000, 12);
    }
    rateWindow = createRateWindow(Date.now());
    observedOutputTokens = 0;
    if (isWorking) workingPhase = "waiting";
    requestRender();
  });

  pi.on("message_update", (event) => {
    const ame = event.assistantMessageEvent;
    const now = Date.now();
    recordStreamTelemetry(ame, event.message, now);
    if (ame.type !== "toolcall_start" && ame.type !== "toolcall_delta" && ame.type !== "toolcall_end") {
      if (config.lockedIn && isWorking && (ame.type === "text_delta" || ame.type === "thinking_delta")) {
        requestRender();
      }
      return;
    }
    const block = ame.partial.content[ame.contentIndex];
    if (block?.type !== "toolCall") return;

    const index = ame.contentIndex;
    const rawId = block.id;
    let id = rawId || streamKeys.get(index);
    if (!id) {
      id = `stream-${index}`;
      streamKeys.set(index, id);
    } else {
      const previous = streamKeys.get(index);
      if (previous && previous !== id) {
        renameActivity(previous, id);
        if (codePreview?.toolCallId === previous) codePreview = { ...codePreview, toolCallId: id };
      }
      streamKeys.set(index, id);
    }

    const name = block.name;
    if (!name) return;
    const args = block.arguments;
    const cwd = activeCtx?.cwd ?? process.cwd();
    upsertActivity(id, { name, label: summarizeToolCall(name, args, cwd), status: "streaming" });
    if (name === "write" || name === "edit") {
      setCodePreview(updatePreview(codePreview, id, name, args, "streaming"));
    }
    requestRender();
  });

  pi.on("tool_call", (event) => {
    const cwd = activeCtx?.cwd ?? process.cwd();
    const label = summarizeToolCall(event.toolName, event.input, cwd);
    // Drop a placeholder created before the real toolCall id was known.
    activities = activities.filter(
      (a) => !(a.id.startsWith("stream-") && a.name === event.toolName && a.label === label && a.status === "streaming"),
    );
    upsertActivity(event.toolCallId, { name: event.toolName, label, status: "streaming" });
    if (config.lockedIn && isWorking) workingPhase = "toolcall";
    if (event.toolName === "write" || event.toolName === "edit") {
      setCodePreview(updatePreview(codePreview, event.toolCallId, event.toolName, event.input, "streaming"));
    }
    requestRender();
  });

  pi.on("tool_execution_start", (event) => {
    const cwd = activeCtx?.cwd ?? process.cwd();
    const label = summarizeToolCall(event.toolName, event.args, cwd);
    const startedAt = Date.now();
    activeTools.set(event.toolCallId, { name: event.toolName, startedAt });
    if (isWorking) workingPhase = "tool";
    upsertActivity(event.toolCallId, {
      name: event.toolName,
      label,
      status: "running",
      startedAt,
    });
    if (event.toolName === "write" || event.toolName === "edit") {
      setCodePreview(updatePreview(codePreview, event.toolCallId, event.toolName, event.args, "running"));
    }
    requestRender();
  });

  pi.on("tool_execution_end", (event) => {
    const existing = activities.find((a) => a.id === event.toolCallId);
    const now = Date.now();
    activeTools.delete(event.toolCallId);
    if (activeTools.size === 0 && isWorking) workingPhase = "waiting";
    const durationMs =
      typeof event.durationMs === "number"
        ? event.durationMs
        : Math.max(0, now - (existing?.startedAt ?? now));
    upsertActivity(event.toolCallId, {
      name: event.toolName,
      status: event.isError ? "error" : "done",
      endedAt: now,
      durationMs,
    });
    if (codePreview?.toolCallId === event.toolCallId) {
      const details = (event.result as { details?: { diff?: unknown } } | undefined)?.details;
      const diff = typeof details?.diff === "string" ? details.diff : undefined;
      const error = event.isError ? extractResultText(event.result).split("\n")[0] : undefined;
      setCodePreview(
        withPreviewPhase(codePreview, event.toolCallId, event.isError ? "error" : "done", { diff, error }),
      );
    }
    requestRender();
  });

  pi.on("agent_start", (_event, ctx) => {
    startWorking(ctx);
    requestRender();
  });

  pi.on("agent_settled", (_event, ctx) => {
    stopWorking();
    if (applied) {
      activeCtx = ctx;
      void refreshBranch(ctx);
    }
    requestRender();
  });

  // --- Commands ----------------------------------------------------------

  const toggleLockedIn = (ctx: ExtensionContext) => {
    config = { ...config, lockedIn: !config.lockedIn };
    savePrettyConfig(agentDir(), config);
    if (config.lockedIn) {
      rateWindow = createRateWindow(Date.now());
      shimmerPhase = 0;
      sparkSamples = [];
      lastSparkAt = 0;
    }
    lastTitleText = "";
    if (applied && ctx.mode === "tui") {
      activeCtx = ctx;
      applyIndicator(ctx);
      updateTitle(isWorking);
      requestRender();
    }
    ctx.ui.notify(config.lockedIn ? "⚡ LOCKED THE HELL IN: on" : "Locked in: off", "info");
  };

  pi.registerCommand("lockedin", {
    description: "Toggle the LOCKED IN turbo working animation",
    handler: (_args, ctx) => {
      toggleLockedIn(ctx);
      return Promise.resolve();
    },
  });

  pi.registerCommand("pretty", {
    description: "Toggle TUI polish + side panel: /pretty [on|off|reload|status|lockedin]",
    handler: (args, ctx) => {
      const action = args.trim().toLowerCase();
      if (action === "" || action === "status") {
        const sp = config.sidePanel;
        const status = [
          `Pretty: ${config.enabled ? (applied ? "on" : "on (not applied)") : "off"}`,
          `shimmer=${config.shimmer} titlebar=${config.titlebarSpinner} hideFooter=${config.hideFooter} hideWorkingRow=${config.hideWorkingRow} lockedIn=${config.lockedIn}`,
          `sidePanel=${sp.enabled} width=${sidebarWidth} minWidth=${sp.minTerminalWidth} compactWriteEdit=${sp.compactWriteEdit}`,
          `split=${splitInstalled ? "fullscreen" : "off"}`,
          `config: ${prettyConfigPath(agentDir())}`,
        ];
        ctx.ui.notify(status.join("\n"), "info");
        return Promise.resolve();
      }

      if (action === "lockedin" || action === "locked" || action === "lockin") {
        toggleLockedIn(ctx);
        return Promise.resolve();
      }

      if (action === "on" || action === "reload") {
        teardownUi(ctx);
        const loaded = loadPrettyConfig(agentDir());
        config = action === "on" ? { ...loaded, enabled: true } : loaded;
        sidebarWidth = config.sidePanel.width;
        if (config.enabled) {
          applyUi(ctx);
          ctx.ui.notify("Pretty UI enabled", "info");
        } else {
          ctx.ui.notify("Pretty UI disabled in config", "info");
        }
        return Promise.resolve();
      }

      if (action === "off") {
        teardownUi(ctx);
        config = { ...config, enabled: false };
        ctx.ui.notify("Pretty UI disabled (built-in footer/editor restored)", "info");
        return Promise.resolve();
      }

      ctx.ui.notify("Usage: /pretty [on|off|reload|status|lockedin]", "warning");
      return Promise.resolve();
    },
  });
}
