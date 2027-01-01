// config.ts — LSP server presets and config loading (pure Node).
import { existsSync, readFileSync } from "node:fs";
import { dirname, extname, join, relative, resolve, sep } from "node:path";
import type { PlatformInfo } from "../shared/platform.ts";
import { hostPlatform } from "../shared/runtime.ts";

export interface LspServerConfig {
  id: string;
  language: string;
  extensions: string[];
  markers: string[];
  command: string;
  fallbackCommands: string[];
  args: string[];
  enabled: boolean;
  network: boolean;
  sandbox: boolean;
  env: Record<string, string>;
  extraReadOnly: string[];
  extraWritable: string[];
  initializationOptions?: Record<string, unknown>;
}

export type DiagnosticsOnEdit = "running" | "always" | "off";

export interface LspConfig {
  enabled: boolean;
  autoDiscover: boolean;
  timeoutSec: number;
  diagnosticsWaitMs: number;
  /** Use `textDocument/diagnostic` when the server advertises it. */
  pullDiagnostics: boolean;
  /** Coalesce background pull requests after edits (ms). */
  diagnosticsDebounceMs: number;
  /** Surface new errors after an agent edit: running servers only, always, or off. */
  diagnosticsOnEdit: DiagnosticsOnEdit;
  /** Restart a crashed server (bounded per minute). */
  autoRestart: boolean;
  maxRestartsPerMinute: number;
  /** Close servers idle for this long (0 disables). */
  idleShutdownMs: number;
  maxDiagnostics: number;
  maxReferences: number;
  maxSymbols: number;
  maxCallItems: number;
  logLines: number;
  servers: LspServerConfig[];
}

export const DEFAULT_LSP_SERVERS: LspServerConfig[] = [
  {
    id: "clangd",
    language: "cpp",
    extensions: [".c", ".h", ".cc", ".cpp", ".cxx", ".hh", ".hpp", ".hxx"],
    markers: [
      "compile_commands.json",
      ".clangd",
      "CMakeLists.txt",
      "CMakePresets.json",
      "meson.build",
      "build.ninja",
      "Makefile",
      "GNUmakefile",
    ],
    command: "clangd",
    fallbackCommands: [],
    args: [
      "--background-index",
      "--clang-tidy",
      "--all-scopes-completion",
      "--completion-style=detailed",
      "--header-insertion=iwyu",
      "--header-insertion-decorators",
      "--function-arg-placeholders=1",
      "--pch-storage=memory",
      "--enable-config",
    ],
    enabled: true,
    network: false,
    sandbox: true,
    env: {},
    extraReadOnly: [],
    extraWritable: [],
  },
  {
    id: "rust-analyzer",
    language: "rust",
    extensions: [".rs"],
    markers: ["Cargo.toml"],
    command: "rust-analyzer",
    fallbackCommands: [],
    args: [],
    enabled: true,
    network: false,
    sandbox: true,
    env: {},
    // The sandbox mounts `~/.rustup` read-only (host toolchain passthrough).
    // Do not mount `~/.cargo`: cargo needs a writable home for the registry,
    // which the sandbox keeps in its persistent state directory.
    extraReadOnly: ["~/.rustup"],
    extraWritable: [],
    initializationOptions: {
      cargo: { buildScripts: { enable: true, rebuildOnSave: true } },
      procMacro: { enable: true, attributes: { enable: true } },
    },
  },
  {
    id: "zig",
    language: "zig",
    extensions: [".zig", ".zon"],
    markers: ["build.zig", "build.zig.zon", ".zls.json"],
    command: "zls",
    fallbackCommands: [],
    args: [],
    enabled: true,
    network: false,
    sandbox: true,
    env: {},
    extraReadOnly: ["~/.local/bin"],
    extraWritable: [],
    initializationOptions: {
      semantic_tokens: "full",
      enable_snippets: true,
      enable_argument_placeholders: true,
      completion_label_details: true,
    },
  },
  {
    id: "python",
    language: "python",
    extensions: [".py", ".pyi"],
    markers: ["pyproject.toml", "pyrightconfig.json", "setup.py", "setup.cfg", "requirements.txt"],
    command: "pyright-langserver",
    fallbackCommands: ["basedpyright-langserver"],
    args: ["--stdio"],
    enabled: true,
    network: false,
    sandbox: true,
    env: {},
    extraReadOnly: [],
    extraWritable: [],
  },
  {
    id: "typescript",
    language: "typescript",
    extensions: [".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs"],
    markers: ["package.json", "tsconfig.json", "jsconfig.json", "deno.json"],
    command: "typescript-language-server",
    fallbackCommands: [],
    args: ["--stdio"],
    enabled: true,
    network: false,
    sandbox: true,
    env: {},
    extraReadOnly: [],
    extraWritable: [],
  },
  {
    id: "css",
    language: "css",
    extensions: [".css", ".scss", ".less"],
    markers: ["package.json"],
    command: "vscode-css-language-server",
    fallbackCommands: [],
    args: ["--stdio"],
    enabled: true,
    network: false,
    sandbox: true,
    env: {},
    extraReadOnly: [],
    extraWritable: [],
  },
  {
    id: "html",
    language: "html",
    extensions: [".html", ".htm"],
    markers: ["package.json"],
    command: "vscode-html-language-server",
    fallbackCommands: [],
    args: ["--stdio"],
    enabled: true,
    network: false,
    sandbox: true,
    env: {},
    extraReadOnly: [],
    extraWritable: [],
  },
  {
    id: "markdown",
    language: "markdown",
    extensions: [".md", ".markdown"],
    markers: [".marksman.toml", ".obsidian"],
    command: "marksman",
    fallbackCommands: [],
    args: ["server"],
    enabled: true,
    network: false,
    sandbox: true,
    env: {},
    extraReadOnly: [],
    extraWritable: [],
  },
  {
    id: "bash",
    language: "shellscript",
    extensions: [".sh", ".bash", ".zsh"],
    markers: [".shellcheckrc", "shellcheck.json"],
    command: "bash-language-server",
    fallbackCommands: [],
    args: ["start"],
    enabled: true,
    network: false,
    sandbox: true,
    env: {},
    extraReadOnly: [],
    extraWritable: [],
  },
  {
    id: "nix",
    language: "nix",
    extensions: [".nix"],
    markers: ["flake.nix", "default.nix", "shell.nix"],
    command: "nixd",
    fallbackCommands: ["nil"],
    args: [],
    enabled: true,
    network: false,
    sandbox: true,
    env: {},
    extraReadOnly: [],
    extraWritable: [],
  },
];

export const DEFAULT_LSP_CONFIG: LspConfig = {
  enabled: true,
  autoDiscover: true,
  timeoutSec: 20,
  diagnosticsWaitMs: 1200,
  pullDiagnostics: true,
  diagnosticsDebounceMs: 300,
  diagnosticsOnEdit: "running",
  autoRestart: true,
  maxRestartsPerMinute: 2,
  idleShutdownMs: 5 * 60 * 1000,
  maxDiagnostics: 200,
  maxReferences: 200,
  maxSymbols: 200,
  maxCallItems: 100,
  logLines: 200,
  servers: DEFAULT_LSP_SERVERS,
};

export function lspConfigPath(agentDir: string): string {
  return join(agentDir, "lsp.json");
}

function asRecord(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

function cloneServer(s: LspServerConfig): LspServerConfig {
  return {
    ...s,
    extensions: [...s.extensions],
    markers: [...s.markers],
    fallbackCommands: [...s.fallbackCommands],
    args: [...s.args],
    env: { ...s.env },
    extraReadOnly: [...s.extraReadOnly],
    extraWritable: [...s.extraWritable],
    ...(s.initializationOptions ? { initializationOptions: { ...s.initializationOptions } } : {}),
  };
}

function bool(value: unknown, fallback: boolean): boolean {
  return typeof value === "boolean" ? value : fallback;
}

function stringValue(value: unknown, fallback: string): string {
  return typeof value === "string" ? value : fallback;
}

function stringArray(value: unknown, fallback: readonly string[]): string[] {
  if (!Array.isArray(value)) return [...fallback];
  return value.filter((x): x is string => typeof x === "string");
}

function stringRecord(value: unknown, fallback: Record<string, string>): Record<string, string> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return { ...fallback };
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if (typeof v === "string") out[k] = v;
  }
  return out;
}

function mergeServer(base: LspServerConfig | undefined, id: string, raw: unknown): LspServerConfig {
  const r = asRecord(raw);
  const defaults = base
    ? cloneServer(base)
    : {
        id,
        language: id,
        extensions: [`.${id}`],
        markers: [],
        command: id,
        fallbackCommands: [],
        args: [],
        enabled: true,
        network: false,
        sandbox: true,
        env: {},
        extraReadOnly: [],
        extraWritable: [],
      };
  return {
    id,
    language: stringValue(r["language"], defaults.language),
    extensions: stringArray(r["extensions"], defaults.extensions).map((e) =>
      e.startsWith(".") ? e.toLowerCase() : `.${e.toLowerCase()}`,
    ),
    markers: stringArray(r["markers"], defaults.markers),
    command: stringValue(r["command"], defaults.command),
    fallbackCommands: stringArray(r["fallbackCommands"], defaults.fallbackCommands),
    args: stringArray(r["args"], defaults.args),
    enabled: bool(r["enabled"], defaults.enabled),
    network: bool(r["network"], defaults.network),
    sandbox: bool(r["sandbox"], defaults.sandbox),
    env: stringRecord(r["env"], defaults.env),
    extraReadOnly: stringArray(r["extraReadOnly"], defaults.extraReadOnly),
    extraWritable: stringArray(r["extraWritable"], defaults.extraWritable),
    ...(r["initializationOptions"] &&
    typeof r["initializationOptions"] === "object" &&
    !Array.isArray(r["initializationOptions"])
      ? { initializationOptions: { ...(r["initializationOptions"] as Record<string, unknown>) } }
      : defaults.initializationOptions
        ? { initializationOptions: { ...defaults.initializationOptions } }
        : {}),
  };
}

export function parseLspConfig(raw: unknown): LspConfig {
  const root = asRecord(raw);
  const autoDiscover = bool(root["autoDiscover"], DEFAULT_LSP_CONFIG.autoDiscover);
  const presets = new Map(DEFAULT_LSP_SERVERS.map((s) => [s.id, s]));
  const map = new Map<string, LspServerConfig>();
  if (autoDiscover) {
    for (const server of DEFAULT_LSP_SERVERS) map.set(server.id, cloneServer(server));
  }
  // Explicit entries merge over the active entry or the built-in preset defaults.
  const applyEntry = (id: string, entry: unknown) => {
    const base = map.get(id) ?? presets.get(id);
    map.set(id, mergeServer(base, id, entry));
  };
  const override = root["servers"];
  if (Array.isArray(override)) {
    for (const entry of override) {
      const r = asRecord(entry);
      const id = typeof r["id"] === "string" && r["id"].trim() !== "" ? r["id"].trim() : undefined;
      if (!id) continue;
      applyEntry(id, r);
    }
  } else if (override && typeof override === "object") {
    for (const [id, entry] of Object.entries(override as Record<string, unknown>)) {
      if (!/^[A-Za-z0-9_-]+$/.test(id)) continue;
      applyEntry(id, entry);
    }
  }
  return finalize(root, [...map.values()]);
}

function finalize(root: Record<string, unknown>, servers: LspServerConfig[]): LspConfig {
  const clamp = (v: unknown, fallback: number, min: number, max: number): number =>
    typeof v === "number" && Number.isFinite(v) ? Math.min(max, Math.max(min, v)) : fallback;
  const onEdit = root["diagnosticsOnEdit"];
  return {
    enabled: bool(root["enabled"], DEFAULT_LSP_CONFIG.enabled),
    autoDiscover: bool(root["autoDiscover"], DEFAULT_LSP_CONFIG.autoDiscover),
    timeoutSec: clamp(root["timeoutSec"], DEFAULT_LSP_CONFIG.timeoutSec, 1, 300),
    diagnosticsWaitMs: clamp(root["diagnosticsWaitMs"], DEFAULT_LSP_CONFIG.diagnosticsWaitMs, 0, 30000),
    pullDiagnostics: bool(root["pullDiagnostics"], DEFAULT_LSP_CONFIG.pullDiagnostics),
    diagnosticsDebounceMs: clamp(root["diagnosticsDebounceMs"], DEFAULT_LSP_CONFIG.diagnosticsDebounceMs, 0, 10000),
    diagnosticsOnEdit: onEdit === "always" || onEdit === "off" ? onEdit : DEFAULT_LSP_CONFIG.diagnosticsOnEdit,
    autoRestart: bool(root["autoRestart"], DEFAULT_LSP_CONFIG.autoRestart),
    maxRestartsPerMinute: clamp(root["maxRestartsPerMinute"], DEFAULT_LSP_CONFIG.maxRestartsPerMinute, 0, 20),
    idleShutdownMs: clamp(root["idleShutdownMs"], DEFAULT_LSP_CONFIG.idleShutdownMs, 0, 24 * 60 * 60 * 1000),
    maxDiagnostics: clamp(root["maxDiagnostics"], DEFAULT_LSP_CONFIG.maxDiagnostics, 1, 5000),
    maxReferences: clamp(root["maxReferences"], DEFAULT_LSP_CONFIG.maxReferences, 1, 5000),
    maxSymbols: clamp(root["maxSymbols"], DEFAULT_LSP_CONFIG.maxSymbols, 1, 5000),
    maxCallItems: clamp(root["maxCallItems"], DEFAULT_LSP_CONFIG.maxCallItems, 1, 1000),
    logLines: clamp(root["logLines"], DEFAULT_LSP_CONFIG.logLines, 10, 5000),
    servers,
  };
}

export interface LspConfigLoad {
  config: LspConfig;
  error?: string;
}

export function loadLspConfig(agentDir: string): LspConfig {
  return loadLspConfigResult(agentDir).config;
}

export function loadLspConfigResult(agentDir: string): LspConfigLoad {
  const path = lspConfigPath(agentDir);
  try {
    return { config: parseLspConfig(JSON.parse(readFileSync(path, "utf8"))) };
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") {
      return { config: parseLspConfig(undefined) };
    }
    return {
      config: parseLspConfig(undefined),
      error: `${path}: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
}

const LANGUAGE_BY_EXTENSION: Record<string, string> = {
  ".c": "c",
  ".h": "c",
  ".cc": "cpp",
  ".cpp": "cpp",
  ".cxx": "cpp",
  ".hh": "cpp",
  ".hpp": "cpp",
  ".hxx": "cpp",
  ".rs": "rust",
  ".zig": "zig",
  ".zon": "zig",
  ".py": "python",
  ".pyi": "python",
  ".ts": "typescript",
  ".mts": "typescript",
  ".cts": "typescript",
  ".tsx": "typescriptreact",
  ".js": "javascript",
  ".mjs": "javascript",
  ".cjs": "javascript",
  ".jsx": "javascriptreact",
  ".css": "css",
  ".scss": "scss",
  ".less": "less",
  ".html": "html",
  ".htm": "html",
  ".md": "markdown",
  ".markdown": "markdown",
  ".sh": "shellscript",
  ".bash": "shellscript",
  ".zsh": "shellscript",
  ".nix": "nix",
};

export function languageIdForPath(path: string, server?: LspServerConfig): string {
  const ext = extname(path).toLowerCase();
  return LANGUAGE_BY_EXTENSION[ext] ?? server?.language ?? "plaintext";
}

export function serverForPath(config: LspConfig, filePath: string): LspServerConfig | undefined {
  const ext = extname(filePath).toLowerCase();
  return config.servers.find((s) => s.enabled && s.extensions.includes(ext));
}

export function serverById(config: LspConfig, id: string): LspServerConfig | undefined {
  return config.servers.find((s) => s.id === id);
}

const COMPILE_COMMANDS_DIRS = [
  "build",
  "builddir",
  "cmake-build-debug",
  "cmake-build-release",
  "cmake-build-relwithdebinfo",
  "out",
] as const;

/**
 * clangd only searches the source directory and its parents. CMake and Meson
 * normally put compile_commands.json in a build directory, so point clangd at
 * it when one is present. An explicit --compile-commands-dir wins, and a
 * root-level compile_commands.json keeps clangd's default behaviour.
 */
export function clangdCompileCommandsArgs(server: Pick<LspServerConfig, "id" | "args">, root: string): string[] {
  if (server.id !== "clangd") return [];
  if (server.args.some((arg) => arg.startsWith("--compile-commands-dir"))) return [];
  if (existsSync(join(root, "compile_commands.json"))) return [];
  for (const dir of COMPILE_COMMANDS_DIRS) {
    if (existsSync(join(root, dir, "compile_commands.json"))) {
      return [`--compile-commands-dir=${dir}`];
    }
  }
  // The build directory may not exist yet (the first checks run configures
  // it). Point clangd at the conventional location so it picks up the file as
  // soon as CMake/Meson writes it; clangd falls back if the directory is
  // absent.
  if (existsSync(join(root, "CMakeLists.txt")) || existsSync(join(root, "CMakePresets.json"))) {
    return ["--compile-commands-dir=build"];
  }
  if (existsSync(join(root, "meson.build"))) {
    return ["--compile-commands-dir=builddir"];
  }
  return [];
}

const INSTALL_HINTS: Record<string, string> = {
  clangd: "install clangd (clang-tools / LLVM)",
  "rust-analyzer": "rustup component add rust-analyzer",
  zig: "install zig and zls (pacman -S zig zls / apt install zig zls)",
  python: "npm install -g pyright",
  typescript: "npm install -g typescript typescript-language-server",
  css: "npm install -g vscode-langservers-extracted",
  html: "npm install -g vscode-langservers-extracted",
  markdown: "cargo install marksman (or use your package manager)",
  bash: "npm install -g bash-language-server",
  nix: "install nixd or nil (e.g. nix profile install nixpkgs#nixd)",
};

const WINDOWS_INSTALL_HINTS: Record<string, string> = {
  clangd: "winget install LLVM.LLVM (clangd) or scoop install llvm",
  "rust-analyzer": "rustup component add rust-analyzer",
  zig: "winget install zig.zig; install zls from the Zig tools releases",
  python: "npm install -g pyright",
  typescript: "npm install -g typescript typescript-language-server",
  css: "npm install -g vscode-langservers-extracted",
  html: "npm install -g vscode-langservers-extracted",
  markdown: "scoop install marksman",
  bash: "npm install -g bash-language-server",
  nix: "nixd is available through Nix on Windows (WSL) only",
};

const MACOS_INSTALL_HINTS: Record<string, string> = {
  clangd: "brew install llvm",
  "rust-analyzer": "rustup component add rust-analyzer",
  zig: "brew install zig zls",
  python: "npm install -g pyright",
  typescript: "npm install -g typescript typescript-language-server",
  css: "npm install -g vscode-langservers-extracted",
  html: "npm install -g vscode-langservers-extracted",
  markdown: "brew install marksman",
  bash: "npm install -g bash-language-server",
  nix: "nix profile install nixpkgs#nixd",
};

/** Suggested install command for a missing preset server (undefined for custom servers). */
export function serverInstallHint(
  server: Pick<LspServerConfig, "id">,
  platform: PlatformInfo = hostPlatform(),
): string | undefined {
  const table = platform.isWindows ? WINDOWS_INSTALL_HINTS : platform.isMacOS ? MACOS_INSTALL_HINTS : INSTALL_HINTS;
  return table[server.id] ?? INSTALL_HINTS[server.id];
}

export function isWithinWorkspace(candidate: string, workspace: string): boolean {
  const rel = relative(resolve(workspace), resolve(candidate));
  return rel === "" || (!rel.startsWith(".." + sep) && rel !== ".." && !rel.startsWith(sep));
}

/** Find the nearest ancestor containing one of the server's root markers. */
export function findRoot(
  filePath: string,
  workspace: string,
  markers: readonly string[],
  exists: (path: string) => boolean = () => false,
): string {
  const ws = resolve(workspace);
  let dir = dirname(resolve(filePath));
  if (!isWithinWorkspace(dir, ws)) return ws;
  if (markers.length === 0) return ws;
  while (true) {
    for (const marker of markers) {
      if (exists(join(dir, marker))) return dir;
    }
    if (dir === ws) return ws;
    const parent = dirname(dir);
    if (parent === dir || !isWithinWorkspace(parent, ws)) return ws;
    dir = parent;
  }
}
