// checks.ts — project check discovery and sandboxed runner.
import { existsSync } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { isInside, resolveWritableDir } from "../sandbox/guard.ts";
import { findExecutable, runSandboxed, type RunResult, type SandboxRuntime } from "../shared/sandbox.ts";
import { hostPlatform } from "../shared/runtime.ts";
import type { CheckKind, DevtoolsConfig } from "./config.ts";

export interface CheckDefinition {
  id: string;
  name: string;
  kind: CheckKind;
  command: string;
  description: string;
  source: "auto" | "config";
  enabled: boolean;
  diagnostic: boolean;
  timeoutSec?: number;
  network?: boolean;
  cwd?: string;
  env?: Record<string, string>;
  /** Whether the command's first executable is available on the host PATH. */
  available?: boolean;
  requiredExecutable?: string;
}

export interface ProjectPackage {
  /** Workspace-relative package directory; "." for the root package. */
  dir: string;
  packageJson: Record<string, unknown>;
}

export interface ProjectSignals {
  files: readonly string[];
  packageJson?: Record<string, unknown> | undefined;
  makefileContent?: string | undefined;
  /** Root plus nested package manifests (monorepos). */
  packages?: readonly ProjectPackage[] | undefined;
}

const IGNORED_SCAN_DIRS = new Set([
  "node_modules",
  "target",
  "dist",
  "build",
  "out",
  "coverage",
  ".next",
  ".nuxt",
  ".turbo",
  ".nx",
  ".cache",
  "vendor",
  "Pods",
  "DerivedData",
  "__pycache__",
  ".venv",
  "venv",
  "tmp",
  "temp",
]);
const MAX_PACKAGE_DEPTH = 4;
const MAX_PACKAGE_MANIFESTS = 50;
const MAX_SCANNED_DIRS = 500;

function shellQuote(value: string): string {
  if (/^[A-Za-z0-9_./:@%+=,-]+$/.test(value)) return value;
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

function packageManager(files: readonly string[]): string {
  if (files.includes("pnpm-lock.yaml")) return "pnpm";
  if (files.includes("yarn.lock")) return "yarn";
  if (files.includes("bun.lock") || files.includes("bun.lockb")) return "bun";
  return "npm";
}

function packageScriptCommand(pm: string, script: string): string {
  const q = shellQuote(script);
  if (pm === "pnpm") return `pnpm run ${q}`;
  if (pm === "yarn") return `yarn run ${q}`;
  if (pm === "bun") return `bun run ${q}`;
  return `npm run --silent ${q}`;
}

function classifyScript(name: string, command: string): CheckKind {
  const text = `${name} ${command}`.toLowerCase();
  if (/typecheck|type-check|\btsc\b/.test(text)) return "typecheck";
  if (/lint|eslint|biome|check/.test(text)) return "lint";
  if (/test|vitest|jest|mocha/.test(text)) return "test";
  if (/build|compile/.test(text)) return "build";
  return "check";
}

function looksLikeCheckScript(name: string): boolean {
  return /^(typecheck|type-check|lint|test|build|check)(:.+)?$/i.test(name);
}

function commandToken(command: string): string | undefined {
  const match = /^\s*(?:"([^"]+)"|'([^']+)'|(\S+))/.exec(command);
  const token = match?.[1] ?? match?.[2] ?? match?.[3];
  if (!token || /[=&|;<>]/.test(token)) return undefined;
  return token;
}

export function checkAvailability(
  check: Pick<CheckDefinition, "command" | "cwd">,
  workspace: string,
): { available: boolean; requiredExecutable?: string } {
  const token = commandToken(check.command);
  if (!token) return { available: true };
  if (token.startsWith("~") || token.includes("$")) return { available: true, requiredExecutable: token };
  if (token.startsWith("./") || token.startsWith(".\\") || token.startsWith("/") || /^[A-Za-z]:[\\/]/.test(token)) {
    const base = check.cwd ? resolve(workspace, check.cwd) : workspace;
    return { available: existsSync(resolve(base, token)), requiredExecutable: token };
  }
  return { available: Boolean(findExecutable(token)), requiredExecutable: token };
}

export function checkTouchesChanges(
  check: Pick<CheckDefinition, "cwd">,
  changed: readonly string[],
): boolean {
  if (!check.cwd || check.cwd === ".") return true;
  const cwd = check.cwd.replace(/\\/g, "/").replace(/\/+$/, "");
  return changed.some((path) => {
    const normalized = path.replace(/\\/g, "/");
    return normalized === cwd || normalized.startsWith(`${cwd}/`);
  });
}

export function detectChecks(signals: ProjectSignals): CheckDefinition[] {
  const checks: CheckDefinition[] = [];
  const platform = hostPlatform();
  const files = new Set(signals.files);
  const packages =
    signals.packages && signals.packages.length > 0
      ? signals.packages
      : signals.packageJson
        ? [{ dir: ".", packageJson: signals.packageJson }]
        : [];
  const pm = packageManager(signals.files);
  for (const pkg of packages) {
    const scriptsRaw = pkg.packageJson["scripts"];
    const scripts =
      scriptsRaw && typeof scriptsRaw === "object" && !Array.isArray(scriptsRaw)
        ? (scriptsRaw as Record<string, unknown>)
        : {};
    const prefix = pkg.dir === "." ? "" : `${pkg.dir}:`;
    for (const [name, value] of Object.entries(scripts)) {
      if (typeof value !== "string" || !looksLikeCheckScript(name)) continue;
      const command = packageScriptCommand(pm, name);
      const kind = classifyScript(name, value);
      checks.push({
        id: `${prefix}${pm}:${name}`,
        name: `${pkg.dir === "." ? "" : `${pkg.dir}: `}${pm} script "${name}"`,
        kind,
        command,
        description: value.trim().slice(0, 160),
        source: "auto",
        enabled: true,
        diagnostic: kind === "typecheck" || kind === "lint" || kind === "check",
        ...(pkg.dir !== "." ? { cwd: pkg.dir } : {}),
      });
    }
  }
  if (files.has("Cargo.toml")) {
    checks.push({
      id: "cargo:check",
      name: "cargo check",
      kind: "typecheck",
      command: "cargo check --all-targets",
      description: "Type-check all Rust targets",
      source: "auto",
      enabled: true,
      diagnostic: true,
    });
    checks.push({
      id: "cargo:test",
      name: "cargo test",
      kind: "test",
      command: "cargo test",
      description: "Run Rust tests",
      source: "auto",
      enabled: true,
      diagnostic: false,
    });
    checks.push({
      id: "cargo:clippy",
      name: "cargo clippy",
      kind: "lint",
      command: "cargo clippy --all-targets -- -D warnings",
      description: "Lint Rust targets with clippy",
      source: "auto",
      enabled: true,
      diagnostic: true,
    });
    checks.push({
      id: "cargo:fmt",
      name: "cargo fmt --check",
      kind: "lint",
      command: "cargo fmt --all -- --check",
      description: "Check Rust formatting",
      source: "auto",
      enabled: true,
      diagnostic: false,
    });
  }
  const hasCMake = files.has("CMakeLists.txt");
  const hasMeson = files.has("meson.build");
  if (hasCMake) {
    checks.push(
      {
        id: "cmake:build",
        name: "cmake build",
        kind: "build",
        command: "cmake -S . -B build -DCMAKE_EXPORT_COMPILE_COMMANDS=ON && cmake --build build --parallel",
        description: "Configure and build with CMake; exports build/compile_commands.json for clangd",
        source: "auto",
        enabled: true,
        diagnostic: true,
      },
      {
        id: "cmake:test",
        name: "ctest",
        kind: "test",
        command:
          "cmake -S . -B build -DCMAKE_EXPORT_COMPILE_COMMANDS=ON && cmake --build build --parallel && ctest --test-dir build --output-on-failure",
        description: "Configure and run the CMake/CTest test suite",
        source: "auto",
        enabled: true,
        diagnostic: false,
      },
    );
  }
  if (hasMeson) {
    checks.push(
      {
        id: "meson:build",
        name: "meson build",
        kind: "build",
        command: "meson setup builddir && meson compile -C builddir",
        description: "Configure and build with Meson; writes builddir/compile_commands.json",
        source: "auto",
        enabled: true,
        diagnostic: true,
      },
      {
        id: "meson:test",
        name: "meson test",
        kind: "test",
        command: "meson setup builddir && meson test -C builddir --print-errorlogs",
        description: "Configure and run the Meson test suite",
        source: "auto",
        enabled: true,
        diagnostic: false,
      },
    );
  }
  if (files.has("build.ninja") && !hasCMake && !hasMeson) {
    checks.push({
      id: "ninja:build",
      name: "ninja",
      kind: "build",
      command: "ninja",
      description: "Build with the root build.ninja",
      source: "auto",
      enabled: true,
      diagnostic: true,
    });
  }
  if (files.has("go.mod")) {
    checks.push(
      {
        id: "go:test",
        name: "go test",
        kind: "test",
        command: "go test ./...",
        description: "Run Go tests",
        source: "auto",
        enabled: true,
        diagnostic: false,
      },
      {
        id: "go:vet",
        name: "go vet",
        kind: "check",
        command: "go vet ./...",
        description: "Vet Go packages",
        source: "auto",
        enabled: true,
        diagnostic: true,
      },
    );
  }
  if (files.has("Package.swift")) {
    checks.push({
      id: "swift:test",
      name: "swift test",
      kind: "test",
      command: "swift test",
      description: "Run Swift package tests",
      source: "auto",
      enabled: true,
      diagnostic: false,
    });
  }
  if (files.has("build.zig") || files.has("build.zig.zon")) {
    checks.push(
      {
        id: "zig:build",
        name: "zig build",
        kind: "build",
        command: "zig build",
        description: "Build the Zig project",
        source: "auto",
        enabled: true,
        diagnostic: false,
      },
      {
        id: "zig:test",
        name: "zig build test",
        kind: "test",
        command: "zig build test",
        description: "Run Zig build test step",
        source: "auto",
        enabled: true,
        diagnostic: false,
      },
      {
        id: "zig:fmt",
        name: "zig fmt --check",
        kind: "lint",
        command: "zig fmt --check .",
        description: "Check Zig formatting",
        source: "auto",
        enabled: true,
        diagnostic: false,
      },
    );
  }
  if (files.has("pom.xml")) {
    checks.push({
      id: "maven:test",
      name: "mvn test",
      kind: "test",
      command: "mvn -q test",
      description: "Run Maven tests",
      source: "auto",
      enabled: true,
      diagnostic: false,
    });
  }
  if (
    files.has("gradlew") ||
    files.has("gradlew.bat") ||
    files.has("build.gradle") ||
    files.has("build.gradle.kts")
  ) {
    const gradle = files.has("gradlew") ? "./gradlew" : files.has("gradlew.bat") ? ".\\gradlew.bat" : "gradle";
    checks.push({
      id: "gradle:test",
      name: "gradle test",
      kind: "test",
      command: `${gradle} test`,
      description: "Run Gradle tests",
      source: "auto",
      enabled: true,
      diagnostic: false,
    });
  }
  if (files.has("Gemfile") && (files.has("spec") || files.has("test"))) {
    checks.push({
      id: "ruby:rspec",
      name: "bundle exec rspec",
      kind: "test",
      command: files.has("spec") ? "bundle exec rspec" : "bundle exec rake test",
      description: "Run Ruby tests",
      source: "auto",
      enabled: true,
      diagnostic: false,
    });
  }
  const hasPython = signals.files.some((f) => f.endsWith(".py"));
  if (
    hasPython &&
    (files.has("pyproject.toml") ||
      files.has("pytest.ini") ||
      files.has("setup.cfg") ||
      files.has("tests") ||
      signals.files.some((f) => /(^|\/)test_.*\.py$/.test(f)))
  ) {
    checks.push({
      id: "python:pytest",
      name: "python -m pytest",
      kind: "test",
      command: `${platform.isWindows ? "python" : "python3"} -m pytest`,
      description: "Run Python tests",
      source: "auto",
      enabled: true,
      diagnostic: false,
    });
  }
  // .NET workspaces: dotnet is cross-platform, so detect it everywhere.
  const dotnetWorkspace = signals.files.some((f) => /\.(sln|csproj|fsproj|vbproj)$/i.test(f));
  if (dotnetWorkspace) {
    checks.push(
      {
        id: "dotnet:build",
        name: "dotnet build",
        kind: "build",
        command: "dotnet build --nologo",
        description: "Build the .NET solution/project",
        source: "auto",
        enabled: true,
        diagnostic: true,
      },
      {
        id: "dotnet:test",
        name: "dotnet test",
        kind: "test",
        command: "dotnet test --nologo",
        description: "Run .NET tests",
        source: "auto",
        enabled: true,
        diagnostic: false,
      },
    );
  }
  // PowerShell test suites only make sense where PowerShell is the native shell.
  if (platform.isWindows && signals.files.some((f) => /\.tests?\.ps1$/i.test(f))) {
    checks.push({
      id: "powershell:pester",
      name: "Invoke-Pester",
      kind: "test",
      command: `pwsh -NoLogo -NoProfile -NonInteractive -Command "Invoke-Pester -CI"`,
      description: "Run PowerShell Pester tests",
      source: "auto",
      enabled: true,
      diagnostic: false,
    });
  }
  if (files.has("flake.nix")) {
    checks.push({
      id: "nix:flake-check",
      name: "nix flake check",
      kind: "check",
      command: "nix flake check",
      description: "Evaluate and check the Nix flake",
      source: "auto",
      enabled: true,
      diagnostic: true,
    });
  }
  if (signals.makefileContent) {
    if (!hasCMake && !hasMeson && /^all\s*:/m.test(signals.makefileContent)) {
      checks.push({
        id: "make:build",
        name: "make",
        kind: "build",
        command: "make",
        description: "Build the default Makefile target",
        source: "auto",
        enabled: true,
        diagnostic: true,
      });
    }
    if (!hasCMake && !hasMeson && /^test\s*:/m.test(signals.makefileContent)) {
      checks.push({
        id: "make:test",
        name: "make test",
        kind: "test",
        command: "make test",
        description: "Run the Makefile test target",
        source: "auto",
        enabled: true,
        diagnostic: false,
      });
    }
    if (/^check\s*:/m.test(signals.makefileContent)) {
      checks.push({
        id: "make:check",
        name: "make check",
        kind: "check",
        command: "make check",
        description: "Run the Makefile check target",
        source: "auto",
        enabled: true,
        diagnostic: true,
      });
    }
  }
  return checks;
}

export function resolveChecks(config: DevtoolsConfig, autoChecks: readonly CheckDefinition[]): CheckDefinition[] {
  const map = new Map<string, CheckDefinition>();
  if (config.checks.auto) {
    for (const check of autoChecks) map.set(check.id, { ...check });
  }
  for (const [id, entry] of Object.entries(config.checks.commands)) {
    const existing = map.get(id);
    const kind = entry.kind ?? existing?.kind ?? "custom";
    const timeoutSec = entry.timeoutSec ?? existing?.timeoutSec;
    const network = entry.network ?? existing?.network;
    const cwd = entry.cwd ?? existing?.cwd;
    const env = entry.env ?? existing?.env;
    map.set(id, {
      id,
      name: existing?.name ?? id,
      kind,
      command: entry.command,
      description: entry.description ?? existing?.description ?? entry.command,
      source: "config",
      enabled: entry.enabled ?? true,
      diagnostic: entry.diagnostic ?? (kind === "typecheck" || kind === "lint" || kind === "check" || kind === "build" ? true : false),
      ...(timeoutSec !== undefined ? { timeoutSec } : {}),
      ...(network !== undefined ? { network } : {}),
      ...(cwd !== undefined ? { cwd } : {}),
      ...(env !== undefined ? { env } : {}),
    });
  }
  return [...map.values()];
}

async function collectPackages(workspace: string): Promise<ProjectPackage[]> {
  const out: ProjectPackage[] = [];
  const queue: { dir: string; depth: number }[] = [{ dir: ".", depth: 0 }];
  let scanned = 0;
  while (queue.length > 0 && out.length < MAX_PACKAGE_MANIFESTS && scanned < MAX_SCANNED_DIRS) {
    const item = queue.shift();
    if (!item) break;
    scanned += 1;
    const abs = item.dir === "." ? workspace : join(workspace, item.dir);
    let entries;
    try {
      entries = await readdir(abs, { withFileTypes: true });
    } catch {
      continue;
    }
    if (entries.some((entry) => entry.isFile() && entry.name === "package.json")) {
      try {
        const parsed: unknown = JSON.parse(await readFile(join(abs, "package.json"), "utf8"));
        if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) {
          out.push({ dir: item.dir, packageJson: parsed as Record<string, unknown> });
        }
      } catch {
        // Ignore malformed package manifests and keep scanning siblings.
      }
    }
    if (item.depth >= MAX_PACKAGE_DEPTH) continue;
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      if (entry.name.startsWith(".") || IGNORED_SCAN_DIRS.has(entry.name)) continue;
      queue.push({
        dir: item.dir === "." ? entry.name : `${item.dir}/${entry.name}`,
        depth: item.depth + 1,
      });
    }
  }
  return out;
}

export async function discoverChecks(
  workspace: string,
  config: DevtoolsConfig,
): Promise<CheckDefinition[]> {
  const files: string[] = [];
  try {
    const entries = await readdir(workspace, { withFileTypes: true });
    for (const entry of entries) {
      if (entry.name === ".git" || entry.name === "node_modules" || entry.name === "target") continue;
      files.push(entry.name);
    }
  } catch {
    // unreadable workspace
  }
  const packages = config.checks.auto ? await collectPackages(workspace) : [];
  const packageJson = packages.find((pkg) => pkg.dir === ".")?.packageJson;
  let makefileContent: string | undefined;
  const makefileName = ["GNUmakefile", "Makefile", "makefile"].find((name) => files.includes(name));
  if (makefileName !== undefined) {
    try {
      makefileContent = await readFile(join(workspace, makefileName), "utf8");
    } catch {
      makefileContent = undefined;
    }
  }
  const auto = config.checks.auto ? detectChecks({ files, packageJson, makefileContent, packages }) : [];
  // This repo validates itself; only offer the check when the workspace is the
  // config repo (the script path is relative to it).
  if (config.checks.auto && existsSync(join(workspace, "agent", "bin", "pi-extensions-ci.mjs"))) {
    auto.push({
      id: "pi:extensions-ci",
      name: "pi extensions CI",
      kind: "test",
      command: "node agent/bin/pi-extensions-ci.mjs",
      description: "Validate every extension: tests, script syntax, JSON, RPC load, typecheck and lint",
      source: "auto",
      enabled: true,
      diagnostic: false,
      timeoutSec: 900,
    });
  }
  return resolveChecks(config, auto).map((check) => ({ ...check, ...checkAvailability(check, workspace) }));
}

export interface CheckRunResult {
  id: string;
  name: string;
  kind: CheckKind;
  command: string;
  ok: boolean;
  exitCode: number | null;
  signal: string | null;
  timedOut: boolean;
  aborted: boolean;
  durationMs: number;
  truncated: boolean;
  stdout: string;
  stderr: string;
  combined: string;
  error?: string;
}

export interface RunCheckOptions {
  agentDir: string;
  workspace: string;
  runtime: SandboxRuntime;
  config: DevtoolsConfig;
  check: CheckDefinition;
  timeoutOverrideSec?: number | undefined;
  signal?: AbortSignal | undefined;
  onData?: (chunk: Buffer, stream: "stdout" | "stderr") => void;
}

export async function executeCheck(options: RunCheckOptions): Promise<CheckRunResult> {
  const { check, config, workspace } = options;
  let cwd = workspace;
  if (check.cwd) {
    const resolved = resolve(workspace, check.cwd);
    if (!isInside(resolved, workspace)) {
      throw new Error(`Check "${check.id}" cwd is outside workspace: ${check.cwd}`);
    }
    try {
      const real = await resolveWritableDir(resolved, options.runtime.policy);
      if (!isInside(real, workspace)) {
        throw new Error(`Check "${check.id}" cwd escapes workspace: ${check.cwd}`);
      }
      cwd = real;
    } catch (err) {
      throw new Error(
        `Check "${check.id}" cwd is not a writable workspace directory: ${check.cwd} (${err instanceof Error ? err.message : String(err)})`,
        { cause: err },
      );
    }
  }
  const timeoutSec = options.timeoutOverrideSec ?? check.timeoutSec ?? config.checks.timeoutSec;
  const network = check.network ?? config.checks.network;
  const env = {
    CI: "1",
    NO_COLOR: "1",
    FORCE_COLOR: "0",
    GIT_TERMINAL_PROMPT: "0",
    ...config.checks.env,
    ...(check.env ?? {}),
  };
  const result: RunResult = await runSandboxed({
    agentDir: options.agentDir,
    workspace,
    runtime: options.runtime,
    cwd,
    network,
    extraReadOnly: config.checks.extraReadOnly,
    extraWritable: config.checks.extraWritable,
    env,
    shellCommand: check.command,
    timeoutSec,
    maxOutputBytes: 64 * 1024,
    signal: options.signal,
    kind: "checks",
    onData: options.onData,
  });
  return {
    id: check.id,
    name: check.name,
    kind: check.kind,
    command: check.command,
    ok: result.ok,
    exitCode: result.exitCode,
    signal: result.signal,
    timedOut: result.timedOut,
    aborted: result.aborted,
    durationMs: result.durationMs,
    truncated: result.truncated,
    stdout: result.stdout,
    stderr: result.stderr,
    combined: result.combined,
    ...(result.error ? { error: result.error } : {}),
  };
}

export function formatCheckList(checks: readonly CheckDefinition[]): string {
  if (checks.length === 0) {
    return "No checks detected. Configure commands under checks.commands in agent/devtools.json.";
  }
  return checks
    .map((c) => {
      const state = c.enabled ? "" : " [disabled]";
      const diag = c.diagnostic ? " [diagnostic]" : "";
      const cwd = c.cwd ? ` [cwd: ${c.cwd}]` : "";
      const missing = c.available === false ? ` [missing${c.requiredExecutable ? `: ${c.requiredExecutable}` : ""}]` : "";
      return `- ${c.id}${state}${diag}${cwd}${missing}: ${c.command} (${c.kind}, ${c.source})${c.description ? ` — ${c.description}` : ""}`;
    })
    .join("\n");
}

export function formatCheckResults(results: readonly CheckRunResult[]): string {
  if (results.length === 0) return "No checks ran.";
  const sections: string[] = [];
  for (const r of results) {
    const state = r.aborted
      ? "ABORTED"
      : r.timedOut
        ? "TIMEOUT"
        : r.ok
          ? "PASS"
          : "FAIL";
    sections.push(`== ${state} ${r.id} (${Math.round(r.durationMs)}ms, exit ${r.exitCode ?? "-"}) ==`);
    sections.push(`$ ${r.command}`);
    if (r.error) sections.push(`error: ${r.error}`);
    const output = r.combined.trim();
    if (output) {
      const limit = r.ok ? 4000 : 14000;
      sections.push(output.length > limit ? `${output.slice(0, limit)}\n... [output truncated]` : output);
    }
  }
  const passed = results.filter((r) => r.ok).length;
  sections.push(`\n${passed}/${results.length} check(s) passed.`);
  return sections.join("\n");
}
