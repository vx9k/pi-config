// checks.ts — project check discovery and sandboxed runner.
import { existsSync } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { isInside } from "../sandbox/guard.ts";
import { runSandboxed, type RunResult, type SandboxRuntime } from "../shared/sandbox.ts";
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
}

export interface ProjectSignals {
  files: readonly string[];
  packageJson?: Record<string, unknown> | undefined;
  makefileContent?: string | undefined;
}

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

export function detectChecks(signals: ProjectSignals): CheckDefinition[] {
  const checks: CheckDefinition[] = [];
  const platform = hostPlatform();
  const files = new Set(signals.files);
  const pkg = signals.packageJson ?? {};
  const scripts =
    pkg["scripts"] && typeof pkg["scripts"] === "object" && !Array.isArray(pkg["scripts"])
      ? (pkg["scripts"] as Record<string, unknown>)
      : {};
  const pm = packageManager(signals.files);
  for (const [name, value] of Object.entries(scripts)) {
    if (typeof value !== "string" || !looksLikeCheckScript(name)) continue;
    const command = packageScriptCommand(pm, name);
    const kind = classifyScript(name, value);
    checks.push({
      id: `${pm}:${name}`,
      name: `${pm} script "${name}"`,
      kind,
      command,
      description: value.trim().slice(0, 160),
      source: "auto",
      enabled: true,
      diagnostic: kind === "typecheck" || kind === "lint" || kind === "check",
    });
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
  if (signals.makefileContent && /^check\s*:/m.test(signals.makefileContent)) {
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
    map.set(id, {
      id,
      name: existing?.name ?? id,
      kind,
      command: entry.command,
      description: entry.description ?? existing?.description ?? entry.command,
      source: "config",
      enabled: entry.enabled ?? true,
      diagnostic: entry.diagnostic ?? (kind === "typecheck" || kind === "lint" || kind === "check" || kind === "build" ? true : false),
      ...(entry.timeoutSec !== undefined ? { timeoutSec: entry.timeoutSec } : {}),
      ...(entry.network !== undefined ? { network: entry.network } : {}),
      ...(entry.cwd !== undefined ? { cwd: entry.cwd } : {}),
      ...(entry.env !== undefined ? { env: entry.env } : {}),
    });
  }
  return [...map.values()];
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
  let packageJson: Record<string, unknown> | undefined;
  if (files.includes("package.json")) {
    try {
      packageJson = JSON.parse(await readFile(join(workspace, "package.json"), "utf8")) as Record<string, unknown>;
    } catch {
      packageJson = undefined;
    }
  }
  let makefileContent: string | undefined;
  if (files.includes("Makefile") || files.includes("makefile")) {
    try {
      makefileContent = await readFile(join(workspace, files.includes("Makefile") ? "Makefile" : "makefile"), "utf8");
    } catch {
      makefileContent = undefined;
    }
  }
  const auto = config.checks.auto ? detectChecks({ files, packageJson, makefileContent }) : [];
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
  return resolveChecks(config, auto);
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
    cwd = resolved;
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
      return `- ${c.id}${state}${diag}: ${c.command} (${c.kind}, ${c.source})${c.description ? ` — ${c.description}` : ""}`;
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
