/**
 * Shared syntax-highlighting core.
 *
 * One `globalThis`-symbol-backed LRU so every renderer (pretty panels, markdown
 * fences, tool output) shares identical state — pi loads each extension with
 * `moduleCache: false`, so a module-level cache would be duplicated per
 * extension and silently thrash.
 *
 * The cache stores *rendered* lines. Highlighting is pure in `(lang, text)`;
 * `themeId` is part of the key anyway, so a palette-aware renderer can reuse
 * this cache without another API change.
 */

import { createHash } from "node:crypto";

export interface HighlightStats {
  entries: number;
  bytes: number;
  hits: number;
  misses: number;
  evictions: number;
}

interface CacheEntry {
  lines: string[];
  bytes: number;
}

interface CacheState extends HighlightStats {
  map: Map<string, CacheEntry>;
  maxEntries: number;
  maxBytes: number;
  /** Bumped on every theme switch; part of every key, so stale paint can never be served. */
  themeGeneration: number;
}

const CACHE_SYMBOL = Symbol.for("pi.highlight.cache");

export const DEFAULT_MAX_ENTRIES = 512;
export const DEFAULT_MAX_BYTES = 4 * 1024 * 1024;

function cacheState(): CacheState {
  const existing = Reflect.get(globalThis, CACHE_SYMBOL) as CacheState | undefined;
  if (existing !== undefined) return existing;
  const created: CacheState = {
    map: new Map<string, CacheEntry>(),
    entries: 0,
    bytes: 0,
    hits: 0,
    misses: 0,
    evictions: 0,
    maxEntries: DEFAULT_MAX_ENTRIES,
    maxBytes: DEFAULT_MAX_BYTES,
    themeGeneration: 1,
  };
  Reflect.set(globalThis, CACHE_SYMBOL, created);
  return created;
}

/** Test seam: reset counters and contents without touching the limits. */
export function resetHighlightCache(): void {
  const state = cacheState();
  state.map.clear();
  state.bytes = 0;
  state.hits = 0;
  state.misses = 0;
  state.evictions = 0;
}

export function highlightStats(): HighlightStats {
  const state = cacheState();
  return {
    entries: state.map.size,
    bytes: state.bytes,
    hits: state.hits,
    misses: state.misses,
    evictions: state.evictions,
  };
}

export function configureHighlightCache(limits: { maxEntries?: number; maxBytes?: number }): void {
  const state = cacheState();
  if (limits.maxEntries !== undefined) state.maxEntries = limits.maxEntries;
  if (limits.maxBytes !== undefined) state.maxBytes = limits.maxBytes;
  evictToLimits(state);
}

export function clearHighlightCache(): void {
  const state = cacheState();
  state.map.clear();
  state.bytes = 0;
}

/** Drop every entry rendered for a theme, so a switch never shows stale paint. */
export function invalidateTheme(themeId: string): void {
  const state = cacheState();
  for (const [key, entry] of state.map) {
    if (key.startsWith(themeId + "\u0000")) {
      state.map.delete(key);
      state.bytes -= entry.bytes;
    }
  }
}

function evictToLimits(state: CacheState): void {
  while (state.map.size > state.maxEntries || state.bytes > state.maxBytes) {
    // Map iteration is insertion-ordered and a hit re-inserts, so the first key
    // is the least recently used one.
    const oldest = state.map.keys().next();
    if (oldest.done === true) return;
    const entry = state.map.get(oldest.value);
    state.map.delete(oldest.value);
    if (entry !== undefined) state.bytes -= entry.bytes;
    state.evictions += 1;
  }
}

export function contentHash(text: string): string {
  return createHash("sha256").update(text).digest("base64url");
}

export function highlightCacheKey(lang: string, text: string, themeId: string, maxWidth: number): string {
  return [themeId, lang, String(maxWidth), contentHash(text)].join("\u0000");
}

/** Read-through cache: `render` is only called on a miss. */
export function cachedHighlight(
  lang: string,
  text: string,
  render: () => string[],
  options: { themeId?: string; maxWidth?: number } = {},
): string[] {
  const state = cacheState();
  const themeId = options.themeId ?? "";
  const maxWidth = options.maxWidth ?? 0;
  const key = highlightCacheKey(lang, text, themeId, maxWidth);

  const hit = state.map.get(key);
  if (hit !== undefined) {
    state.hits += 1;
    // Refresh recency: delete + re-insert moves it to the newest position.
    state.map.delete(key);
    state.map.set(key, hit);
    return hit.lines;
  }

  state.misses += 1;
  const lines = render();
  const bytes = Buffer.byteLength(lines.join("\n"));
  // A single oversized payload would evict the whole cache to hold itself.
  if (bytes > state.maxBytes) return lines;
  state.map.set(key, { lines, bytes });
  state.bytes += bytes;
  evictToLimits(state);
  return lines;
}

// --- theme generation ------------------------------------------------------

/**
 * The identity used in cache keys for the active theme.
 *
 * `highlightCode` paints with the process-wide theme, and `Theme` instances are
 * swapped on a theme switch, so the generation - not the theme name - is what
 * makes a switch invalidate. The name is kept in the id purely so leaked keys
 * are diagnosable.
 */
export function highlightThemeId(themeName?: string): string {
  const state = cacheState();
  return [String(state.themeGeneration), themeName ?? "default"].join(":");
}

/**
 * Invalidate everything painted by the previous theme and move to a new
 * generation. Call this from `onThemeChange`.
 */
export function bumpHighlightTheme(): string {
  const state = cacheState();
  const previous = highlightThemeId();
  state.themeGeneration += 1;
  invalidateTheme(previous);
  return highlightThemeId();
}

// --- language resolution ---------------------------------------------------

/**
 * Alias groups: the first entry is the canonical highlight.js id.
 *
 * Kept as data so resolution is one lowercase lookup and a new language costs
 * one line instead of another branch.
 */
const ALIAS_GROUPS: readonly (readonly [string, readonly string[]])[] = [
  ["c", ["c", "h", "c11", "c17", "c23"]],
  ["cpp", ["cpp", "cc", "cxx", "c++", "hpp", "hh", "hxx", "ipp"]],
  ["rust", ["rust", "rs"]],
  ["zig", ["zig", "zon"]],
  ["x86asm", ["asm", "s", "nasm", "llvm", "ll", "ld", "lds"]],
  ["go", ["go", "golang"]],
  ["odin", ["odin"]],
  ["hare", ["hare"]],
  ["glsl", ["glsl", "vert", "frag", "comp", "geom", "tesc", "tese", "shader"]],
  ["wgsl", ["wgsl"]],
  ["hlsl", ["hlsl"]],
  ["typescript", ["ts", "mts", "cts", "typescript"]],
  ["tsx", ["tsx"]],
  ["javascript", ["js", "mjs", "cjs", "javascript"]],
  ["jsx", ["jsx"]],
  ["python", ["py", "pyi", "python"]],
  ["lua", ["lua", "luau"]],
  ["ruby", ["rb", "ruby"]],
  ["php", ["php"]],
  ["java", ["java"]],
  ["kotlin", ["kt", "kts", "kotlin"]],
  ["csharp", ["cs", "csharp"]],
  ["swift", ["swift"]],
  ["scala", ["scala"]],
  ["elixir", ["elixir", "ex", "exs"]],
  ["erlang", ["erl", "erlang"]],
  ["haskell", ["hs", "haskell"]],
  ["ocaml", ["ocaml", "ml", "mli"]],
  ["bash", ["sh", "bash", "zsh", "fish", "shell"]],
  ["shell", ["console", "shellsession", "terminal"]],
  ["powershell", ["ps1", "psm1", "powershell", "pwsh"]],
  ["dos", ["bat", "cmd", "batch"]],
  ["nix", ["nix", "flake"]],
  ["cmake", ["cmake"]],
  ["makefile", ["make", "makefile", "gnumakefile", "mk"]],
  ["ninja", ["ninja"]],
  ["meson", ["meson"]],
  ["bazel", ["bazel", "bzl", "starlark"]],
  ["dockerfile", ["dockerfile", "containerfile", "docker"]],
  ["hcl", ["tf", "hcl", "terraform"]],
  ["json", ["json", "json5"]],
  ["jsonc", ["jsonc"]],
  ["toml", ["toml"]],
  ["ini", ["ini", "cfg", "conf", "env", "kdl", "editorconfig"]],
  ["yaml", ["yaml", "yml"]],
  ["xml", ["xml", "svg", "plist"]],
  ["html", ["html", "htm", "xhtml"]],
  ["css", ["css"]],
  ["scss", ["scss", "sass"]],
  ["markdown", ["md", "markdown", "mdx"]],
  ["sql", ["sql", "postgres", "mysql", "sqlite"]],
  ["graphql", ["graphql", "gql"]],
  ["protobuf", ["proto", "protobuf"]],
  ["csv", ["csv", "tsv"]],
  ["diff", ["diff", "patch"]],
  ["git", ["git", "gitignore", "gitattributes", "gitmodules"]],
  ["log", ["log"]],
  ["plaintext", ["txt", "text", "plain", "plaintext"]],
];

/** Filenames that only resolve when matched whole (no useful extension). */
const FILENAME_ALIASES: Readonly<Record<string, string>> = {
  "cmakelists.txt": "cmake",
  cmakelists: "cmake",
  makefile: "makefile",
  gnumakefile: "makefile",
  "meson.build": "meson",
  "meson_options.txt": "meson",
  "meson.options": "meson",
  "build.bazel": "bazel",
  workspace: "bazel",
  "workspace.bazel": "bazel",
  dockerfile: "dockerfile",
  containerfile: "dockerfile",
  "flake.nix": "nix",
  "default.nix": "nix",
  "shell.nix": "nix",
  ".gitignore": "git",
  ".gitattributes": "git",
  ".gitmodules": "git",
  ".editorconfig": "ini",
  ".env": "ini",
  "package.json": "json",
  "tsconfig.json": "jsonc",
  ".zshrc": "bash",
  ".bashrc": "bash",
  ".profile": "bash",
};

let aliasMap: Map<string, string> | undefined;

function lookupTable(): Map<string, string> {
  if (aliasMap !== undefined) return aliasMap;
  const map = new Map<string, string>();
  for (const [canonical, aliases] of ALIAS_GROUPS) {
    map.set(canonical, canonical);
    for (const alias of aliases) {
      if (!map.has(alias)) map.set(alias, canonical);
    }
  }
  aliasMap = map;
  return map;
}

/** Idempotent: safe to call on every `/reload`. */
export function registerHighlightLanguages(): readonly string[] {
  return [...lookupTable().keys()].sort();
}

function basenameOf(hint: string): string {
  const cleaned = hint.trim().replace(/\\/gu, "/");
  const slash = cleaned.lastIndexOf("/");
  return (slash === -1 ? cleaned : cleaned.slice(slash + 1)).toLowerCase();
}

/**
 * Resolve a fence hint: a bare tag (`ts`), an extension (`.zig`), a path
 * (`src/main.zig`) or a full filename (`CMakeLists.txt`).
 *
 * Returns `undefined` when nothing matches, which callers treat as plain text.
 */
export function resolveLanguage(hint: string | undefined): string | undefined {
  if (hint === undefined) return undefined;
  const trimmed = hint.trim();
  if (trimmed === "") return undefined;

  const table = lookupTable();
  const lower = trimmed.toLowerCase();
  const direct = table.get(lower);
  if (direct !== undefined) return direct;

  const base = basenameOf(lower);
  const byFilename = FILENAME_ALIASES[base];
  if (byFilename !== undefined) return byFilename;

  const dotted = base.lastIndexOf(".");
  if (dotted !== -1) {
    const byExtension = table.get(base.slice(dotted + 1));
    if (byExtension !== undefined) return byExtension;
  }
  return table.get(base);
}

// --- block highlighting ----------------------------------------------------

export interface HighlightBlockOptions {
  themeId?: string;
  maxWidth?: number;
  /**
   * Set to `false` for text that is still mutating (a streaming preview): every
   * frame would otherwise insert a new entry for a block that is about to
   * change again, evicting entries that are actually stable.
   */
  cache?: boolean;
  /** Injected so this module stays free of `@earendil-works/*` imports. */
  render: (text: string, lang: string) => readonly string[];
}

/**
 * Highlight a whole block once and return one entry per input line.
 *
 * Highlighting line-by-line loses the multiline context highlight.js needs, so
 * a block comment opened on line 1 and closed on line 5 comes out as two broken
 * halves; the text is therefore joined, highlighted, and split again. That form is
 * also the cache unit, which turns a 200-line preview from 200 highlighter runs
 * per frame into one run per distinct block.
 */
export function highlightBlock(
  lines: readonly string[],
  lang: string | undefined,
  options: HighlightBlockOptions,
): string[] {
  const plain = [...lines];
  if (lang === undefined || lang === "" || lines.length === 0) return plain;
  const text = lines.join("\n");
  if (text.trim() === "") return plain;

  const cacheOptions: { themeId?: string; maxWidth?: number } = {};
  if (options.themeId !== undefined) cacheOptions.themeId = options.themeId;
  if (options.maxWidth !== undefined) cacheOptions.maxWidth = options.maxWidth;
  const rendered =
    options.cache === false
      ? [...options.render(text, lang)]
      : cachedHighlight(lang, text, () => [...options.render(text, lang)], cacheOptions);
  // Defensive: a renderer that drops or adds lines must not shift the gutter.
  return plain.map((line, index) => rendered[index] ?? line);
}

// --- bounded intra-line diff ----------------------------------------------

export interface InlineSpan {
  text: string;
  changed: boolean;
}

export interface InlineDiff {
  a: InlineSpan[];
  b: InlineSpan[];
  truncated: boolean;
}

export const DEFAULT_MAX_TOKENS = 128;
const TOKEN_RE = /[A-Za-z0-9_]+|\s+|[^\sA-Za-z0-9_]/gu;

export function tokenizeInline(text: string): string[] {
  return text.match(TOKEN_RE) ?? [];
}

function lcsMatrix(a: readonly string[], b: readonly string[]): Uint32Array {
  const width = b.length + 1;
  const table = new Uint32Array((a.length + 1) * width);
  for (let i = 1; i <= a.length; i += 1) {
    for (let j = 1; j <= b.length; j += 1) {
      const index = i * width + j;
      table[index] =
        a[i - 1] === b[j - 1]
          ? (table[(i - 1) * width + (j - 1)] ?? 0) + 1
          : Math.max(table[(i - 1) * width + j] ?? 0, table[i * width + (j - 1)] ?? 0);
    }
  }
  return table;
}

function mergeSpans(spans: readonly InlineSpan[]): InlineSpan[] {
  const merged: InlineSpan[] = [];
  for (const span of spans) {
    const last = merged.at(-1);
    if (last?.changed === span.changed) {
      merged[merged.length - 1] = { text: last.text + span.text, changed: last.changed };
    } else {
      merged.push({ text: span.text, changed: span.changed });
    }
  }
  return merged;
}

/**
 * Token-level diff of one modified line pair.
 *
 * Capped at `maxTokens`: past that the matrix would cost `N*M` on minified
 * input, so the whole line is reported as changed with `truncated: true`.
 */
export function computeInlineDiff(a: string, b: string, maxTokens = DEFAULT_MAX_TOKENS): InlineDiff {
  const left = tokenizeInline(a);
  const right = tokenizeInline(b);
  if (left.length > maxTokens || right.length > maxTokens) {
    return {
      a: [{ text: a, changed: true }],
      b: [{ text: b, changed: true }],
      truncated: true,
    };
  }

  const width = right.length + 1;
  const table = lcsMatrix(left, right);
  const spansA: InlineSpan[] = [];
  const spansB: InlineSpan[] = [];
  let i = left.length;
  let j = right.length;
  while (i > 0 || j > 0) {
    if (i > 0 && j > 0 && left[i - 1] === right[j - 1]) {
      const token = left[i - 1] ?? "";
      spansA.push({ text: token, changed: false });
      spansB.push({ text: token, changed: false });
      i -= 1;
      j -= 1;
      continue;
    }
    const up = i > 0 ? (table[(i - 1) * width + j] ?? 0) : -1;
    const back = j > 0 ? (table[i * width + (j - 1)] ?? 0) : -1;
    if (i > 0 && (j === 0 || up >= back)) {
      spansA.push({ text: left[i - 1] ?? "", changed: true });
      i -= 1;
    } else {
      spansB.push({ text: right[j - 1] ?? "", changed: true });
      j -= 1;
    }
  }

  return { a: mergeSpans(spansA.reverse()), b: mergeSpans(spansB.reverse()), truncated: false };
}
