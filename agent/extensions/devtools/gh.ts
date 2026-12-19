// gh.ts — sandbox-aware structured GitHub CLI (gh) operations.
import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { expandHomeAndEnv } from "../sandbox/guard.ts";
import { resolveGhAuthToken } from "../shared/gh.ts";
import { findExecutable, runSandboxed, type RunResult, type SandboxRuntime } from "../shared/sandbox.ts";
import type { DevtoolsConfig } from "./config.ts";
import { validateRef } from "./git.ts";

export interface GhContext {
  agentDir: string;
  workspace: string;
  runtime: SandboxRuntime;
  config: DevtoolsConfig;
  signal?: AbortSignal | undefined;
}

export interface GhRunOptions {
  timeoutSec?: number | undefined;
  network?: boolean;
  maxOutputBytes?: number;
  env?: Record<string, string>;
}

export type GhMergeMethod = "merge" | "squash" | "rebase";
export type GhApiMethod = "GET" | "POST" | "PATCH" | "PUT" | "DELETE";
export type GhFieldValue = string | number | boolean | null;

export interface GhCommandParams {
  action: string;
  command?: string;
  topic?: string;
  host?: string;
  repo?: string;
  target?: string | number;
  state?: string;
  limit?: number;
  search?: string;
  title?: string;
  body?: string;
  base?: string;
  head?: string;
  draft?: boolean;
  comments?: boolean;
  mergeMethod?: GhMergeMethod;
  auto?: boolean;
  deleteBranch?: boolean;
  labels?: string[];
  /** Any string from the model; validated against GH_API_METHODS (a GhApiMethod) before use. */
  method?: string;
  endpoint?: string;
  fields?: Record<string, GhFieldValue>;
  headers?: string[];
  log?: boolean;
  logFailed?: boolean;
  args?: string[];
}

const GH_STATES = new Set(["open", "closed", "merged", "all"]);
const GH_API_METHODS = new Set(["GET", "POST", "PATCH", "PUT", "DELETE"]);
const GH_MERGE_METHODS = new Set(["merge", "squash", "rebase"]);
const PROBE_TTL_MS = 5 * 60_000;
const PROBE_MISSING_TTL_MS = 30_000;

export type GhAuthSource = "env" | "gh-cli" | "none";

export interface GhProbe {
  available: boolean;
  executable: string | null;
  version: string | null;
  authSource: GhAuthSource;
  error: string | null;
}

interface CachedGhProbe {
  checkedAt: number;
  probe: GhProbe;
}

const probeCache = new Map<string, CachedGhProbe>();

function nonEmpty(value: string, label: string): string {
  const clean = value.trim();
  if (!clean || /[\0\r\n]/.test(clean) || clean.startsWith("-")) {
    throw new Error(`Invalid ${label}: ${JSON.stringify(value)}`);
  }
  return clean;
}

function validateGhCommand(raw: string): string {
  const clean = raw.trim();
  if (!/^[a-z][a-z0-9-]*$/.test(clean)) {
    throw new Error(`Invalid gh command: ${JSON.stringify(raw)}`);
  }
  return clean;
}

function validateGhHelpTopic(raw: string): string[] {
  const clean = raw.trim();
  if (!clean) return [];
  const tokens = clean.split(/\s+/);
  if (tokens.length > 4) throw new Error("gh help topic is too long (max 4 words).");
  return tokens.map((token) => {
    if (!/^[a-z][a-z0-9-]*$/.test(token)) {
      throw new Error(`Invalid gh help topic: ${JSON.stringify(raw)}`);
    }
    return token;
  });
}

function validateGhArgs(raw: readonly string[]): string[] {
  return raw.map((arg) => {
    if (/[\0\r\n]/.test(arg)) throw new Error("Invalid gh argument.");
    return arg;
  });
}

export function validateGhHost(raw: string): string {
  const clean = nonEmpty(raw, "GitHub host");
  if (!/^[A-Za-z0-9.-]+(?::\d+)?$/.test(clean)) throw new Error(`Invalid GitHub host: ${JSON.stringify(raw)}`);
  return clean;
}

export function validateGhRepo(raw: string): string {
  const clean = nonEmpty(raw, "GitHub repo");
  if (!/^[A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+){1,2}$/.test(clean)) {
    throw new Error(`Invalid GitHub repo (expected owner/repo): ${JSON.stringify(raw)}`);
  }
  return clean;
}

export function validateGhTarget(raw: string | number): string {
  if (typeof raw === "number") {
    if (!Number.isInteger(raw) || raw <= 0) throw new Error(`Invalid GitHub number: ${raw}`);
    return String(raw);
  }
  const clean = nonEmpty(raw, "GitHub target");
  if (!/^[A-Za-z0-9._/@:+-]+$/.test(clean)) {
    throw new Error(`Invalid GitHub target: ${JSON.stringify(raw)}`);
  }
  return clean;
}

export function validateGhEndpoint(raw: string): string {
  const clean = raw.trim();
  if (!clean || clean.startsWith("-") || /[\s\0]/.test(clean) || clean.includes("://")) {
    throw new Error(`Invalid GitHub API endpoint: ${JSON.stringify(raw)}`);
  }
  const pathPart = clean.split("?")[0] ?? clean;
  if (pathPart.split("/").includes("..")) {
    throw new Error(`Invalid GitHub API endpoint: ${JSON.stringify(raw)}`);
  }
  return clean.startsWith("/") ? clean : `/${clean}`;
}

export function validateGhFieldKey(raw: string): string {
  const clean = raw.trim();
  if (!/^[A-Za-z0-9_.-]+$/.test(clean) || clean.startsWith("-")) {
    throw new Error(`Invalid GitHub API field key: ${JSON.stringify(raw)}`);
  }
  return clean;
}

export function validateGhHeader(raw: string): string {
  const clean = raw.trim();
  if (!clean || /[\0\r\n]/.test(clean) || !/^[A-Za-z0-9-]+\s*:\s*\S.*$/.test(clean)) {
    throw new Error(`Invalid HTTP header: ${JSON.stringify(raw)}`);
  }
  return clean;
}

function validateLabel(raw: string): string {
  const clean = raw.trim();
  if (!clean || /[\0\r\n]/.test(clean) || clean.startsWith("-")) {
    throw new Error(`Invalid label: ${JSON.stringify(raw)}`);
  }
  return clean;
}

function validateSearch(raw: string): string {
  const clean = raw.trim();
  if (!clean || /[\0\r\n]/.test(clean)) throw new Error(`Invalid search query: ${JSON.stringify(raw)}`);
  return clean;
}

function addRepo(args: string[], repo: string | undefined): void {
  if (repo) args.push("--repo", validateGhRepo(repo));
}

function addTitleBody(args: string[], title: string | undefined, body: string | undefined): void {
  const cleanTitle = title?.trim();
  if (!cleanTitle) throw new Error("GitHub title is required.");
  args.push("--title", cleanTitle);
  args.push("--body", body ?? "");
}

export function buildGhArgs(params: GhCommandParams): string[] {
  const action = params.action;
  if (action === "run") {
    if (!params.command) throw new Error("run requires a command (e.g. \"release\").");
    return [validateGhCommand(params.command), ...validateGhArgs(params.args ?? [])];
  }
  if (action === "help") {
    return ["help", ...validateGhHelpTopic(params.topic ?? "")];
  }
  if (action === "auth_status") {
    const args = ["auth", "status"];
    if (params.host) args.push("--hostname", validateGhHost(params.host));
    return args;
  }
  if (action === "repo_view") {
    const args = ["repo", "view"];
    if (params.repo) args.push(validateGhRepo(params.repo));
    return args;
  }
  if (action === "pr_list" || action === "issue_list") {
    const kind = action === "pr_list" ? "pr" : "issue";
    const args = [kind, "list"];
    addRepo(args, params.repo);
    if (params.state) {
      const state = params.state.trim().toLowerCase();
      if (!GH_STATES.has(state)) throw new Error(`Invalid state: ${JSON.stringify(params.state)}`);
      args.push("--state", state);
    }
    if (params.limit !== undefined) {
      if (!Number.isInteger(params.limit) || params.limit < 1 || params.limit > 100) {
        throw new Error("limit must be an integer between 1 and 100.");
      }
      args.push("--limit", String(params.limit));
    }
    if (params.search) args.push("--search", validateSearch(params.search));
    if (kind === "issue" && params.labels && params.labels.length > 0) {
      for (const label of params.labels) args.push("--label", validateLabel(label));
    }
    return args;
  }
  if (action === "pr_view" || action === "pr_diff" || action === "pr_checks" || action === "issue_view") {
    if (params.target === undefined) throw new Error(`${action} requires a target (number/URL).`);
    const target = validateGhTarget(params.target);
    if (action === "pr_view") {
      const args = ["pr", "view", target];
      addRepo(args, params.repo);
      if (params.comments) args.push("--comments");
      return args;
    }
    if (action === "pr_diff") {
      const args = ["pr", "diff", target];
      addRepo(args, params.repo);
      return args;
    }
    if (action === "pr_checks") {
      const args = ["pr", "checks", target];
      addRepo(args, params.repo);
      return args;
    }
    const args = ["issue", "view", target];
    addRepo(args, params.repo);
    if (params.comments) args.push("--comments");
    return args;
  }
  if (action === "pr_create") {
    const args = ["pr", "create"];
    addRepo(args, params.repo);
    addTitleBody(args, params.title, params.body);
    if (params.base) args.push("--base", validateRef(params.base));
    if (params.head) args.push("--head", validateRef(params.head));
    if (params.draft) args.push("--draft");
    return args;
  }
  if (action === "pr_comment" || action === "issue_comment") {
    if (params.target === undefined) throw new Error(`${action} requires a target (number/URL).`);
    const body = params.body?.trim();
    if (!body) throw new Error(`${action} requires a non-empty body.`);
    const args = [action === "pr_comment" ? "pr" : "issue", "comment", validateGhTarget(params.target)];
    addRepo(args, params.repo);
    args.push("--body", body);
    return args;
  }
  if (action === "pr_merge") {
    if (params.target === undefined) throw new Error("pr_merge requires a target (number/URL).");
    const method = (params.mergeMethod ?? "merge").trim().toLowerCase();
    if (!GH_MERGE_METHODS.has(method)) throw new Error(`Invalid mergeMethod: ${JSON.stringify(params.mergeMethod)}`);
    const args = ["pr", "merge", validateGhTarget(params.target), `--${method}`];
    addRepo(args, params.repo);
    if (params.auto) args.push("--auto");
    if (params.deleteBranch) args.push("--delete-branch");
    return args;
  }
  if (action === "issue_create") {
    const args = ["issue", "create"];
    addRepo(args, params.repo);
    addTitleBody(args, params.title, params.body);
    if (params.labels) {
      for (const label of params.labels) args.push("--label", validateLabel(label));
    }
    return args;
  }
  if (action === "issue_close") {
    if (params.target === undefined) throw new Error("issue_close requires a target (number/URL).");
    const args = ["issue", "close", validateGhTarget(params.target)];
    addRepo(args, params.repo);
    return args;
  }
  if (action === "run_list") {
    const args = ["run", "list"];
    addRepo(args, params.repo);
    if (params.limit !== undefined) {
      if (!Number.isInteger(params.limit) || params.limit < 1 || params.limit > 100) {
        throw new Error("limit must be an integer between 1 and 100.");
      }
      args.push("--limit", String(params.limit));
    }
    return args;
  }
  if (action === "run_view") {
    if (params.target === undefined) throw new Error("run_view requires a target (run id or URL).");
    const args = ["run", "view", validateGhTarget(params.target)];
    addRepo(args, params.repo);
    if (params.log) args.push("--log");
    if (params.logFailed) args.push("--log-failed");
    return args;
  }
  if (action === "api") {
    if (!params.endpoint) throw new Error("api requires an endpoint.");
    const method = (params.method ?? "GET").trim().toUpperCase();
    if (!GH_API_METHODS.has(method)) throw new Error(`Invalid API method: ${JSON.stringify(params.method)}`);
    const args = ["api"];
    if (method !== "GET") args.push("--method", method);
    for (const header of params.headers ?? []) args.push("-H", validateGhHeader(header));
    for (const [rawKey, value] of Object.entries(params.fields ?? {})) {
      const key = validateGhFieldKey(rawKey);
      if (value === null) {
        args.push("-F", `${key}=null`);
      } else if (typeof value === "string") {
        args.push("-f", `${key}=${value}`);
      } else {
        args.push("-F", `${key}=${String(value)}`);
      }
    }
    args.push(validateGhEndpoint(params.endpoint));
    return args;
  }
  if (action === "raw") {
    const rawArgs = params.args ?? [];
    if (rawArgs.length === 0) throw new Error("raw requires at least one argument.");
    return rawArgs.map((arg) => {
      if (typeof arg !== "string" || /[\0\r\n]/.test(arg)) throw new Error("Invalid raw gh argument.");
      return arg;
    });
  }
  throw new Error(`Unsupported gh action: ${action}`);
}

export function parseGhVersion(output: string): string | null {
  const match = /gh version\s+(\S+)/.exec(output);
  return match?.[1] ?? null;
}

function ghAuthSource(ctx: GhContext): GhAuthSource {
  const cfg = ctx.config.gh;
  const envToken =
    cfg.env["GH_TOKEN"] ??
    cfg.env["GITHUB_TOKEN"] ??
    process.env["GH_TOKEN"] ??
    process.env["GITHUB_TOKEN"];
  if (envToken?.trim()) return "env";
  if (!cfg.tokenFromHost) return "none";
  const auth = resolveGhAuthToken({
    env: process.env,
    findExecutable: (name) => findExecutable(name, ctx.runtime.user),
  });
  return auth?.source ?? "none";
}

/** Probe the installed gh version and auth availability; results are cached briefly. */
export async function probeGh(ctx: GhContext, options: { force?: boolean } = {}): Promise<GhProbe> {
  const executable = findExecutable("gh", ctx.runtime.user) ?? null;
  const key = executable ?? "<missing>";
  const cached = probeCache.get(key);
  const ttl = cached?.probe.available ? PROBE_TTL_MS : PROBE_MISSING_TTL_MS;
  if (!options.force && cached && Date.now() - cached.checkedAt < ttl) return cached.probe;

  let version: string | null = null;
  let error: string | null = null;
  if (executable) {
    try {
      const result = await runSandboxed({
        agentDir: ctx.agentDir,
        workspace: ctx.workspace,
        runtime: ctx.runtime,
        cwd: ctx.workspace,
        network: false,
        env: {
          CI: "1",
          NO_COLOR: "1",
          PAGER: "cat",
          GH_PAGER: "cat",
          GH_PROMPT_DISABLED: "1",
          GH_NO_UPDATE_NOTIFIER: "1",
          GH_TELEMETRY: "0",
        },
        argv: [executable, "--version"],
        timeoutSec: 15,
        maxOutputBytes: 8 * 1024,
        signal: ctx.signal,
        kind: "gh-probe",
      });
      version = parseGhVersion(result.combined || result.stdout || result.stderr);
      if (!version) error = result.error ?? `gh --version exited ${result.exitCode ?? "?"}`;
    } catch (err) {
      error = err instanceof Error ? err.message : String(err);
    }
  }

  let authSource: GhAuthSource = "none";
  if (executable) {
    try {
      authSource = ghAuthSource(ctx);
    } catch {
      authSource = "none";
    }
  }
  const probe: GhProbe = {
    available: executable !== null,
    executable,
    version,
    authSource,
    error,
  };
  probeCache.set(key, { checkedAt: Date.now(), probe });
  return probe;
}

/** Parse an origin URL (https/ssh/git/scp-like) into host + owner/repo. */
export function parseGitRemote(raw: string): { host: string; repo: string; url: string } | undefined {
  const url = raw.trim();
  if (!url || /[\0\r\n]/.test(url)) return undefined;
  let host: string | undefined;
  let path: string | undefined;
  const scpLike = /^(?:[^@/\s]+@)?([^:/\s]+):(.+)$/.exec(url);
  if (scpLike && !url.includes("://")) {
    host = scpLike[1];
    path = scpLike[2];
  } else {
    try {
      const parsed = new URL(url);
      if (!["http:", "https:", "ssh:", "git:"].includes(parsed.protocol)) return undefined;
      host = parsed.hostname;
      path = parsed.pathname;
    } catch {
      return undefined;
    }
  }
  if (!host || !path) return undefined;
  const cleanPath = path.replace(/^\/+/, "").replace(/\/+$/, "").replace(/\.git$/i, "");
  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(cleanPath)) return undefined;
  return { host, repo: cleanPath, url };
}

export async function runGh(
  ctx: GhContext,
  args: readonly string[],
  options: GhRunOptions = {},
): Promise<RunResult> {
  const gh = findExecutable("gh", ctx.runtime.user);
  if (!gh) {
    throw new Error(
      "gh (GitHub CLI) executable not found on PATH. Install GitHub CLI (https://cli.github.com) for GitHub operations; use the git tool for local repository work.",
    );
  }
  const cfg = ctx.config.gh;
  const env: Record<string, string> = {
    CI: "1",
    NO_COLOR: "1",
    FORCE_COLOR: "0",
    CLICOLOR: "0",
    PAGER: "cat",
    GH_PAGER: "cat",
    GH_PROMPT_DISABLED: "1",
    GH_NO_UPDATE_NOTIFIER: "1",
    GH_TELEMETRY: "0",
    GIT_TERMINAL_PROMPT: "0",
  };
  let injectedToken = false;
  if (
    cfg.tokenFromHost &&
    !cfg.env["GH_TOKEN"] &&
    !cfg.env["GITHUB_TOKEN"] &&
    !options.env?.["GH_TOKEN"] &&
    !options.env?.["GITHUB_TOKEN"]
  ) {
    const auth = resolveGhAuthToken({
      env: process.env,
      findExecutable: (name) => findExecutable(name, ctx.runtime.user),
    });
    if (auth) {
      env["GH_TOKEN"] = auth.token;
      injectedToken = true;
    }
  }
  const configDir = resolve(expandHomeAndEnv(cfg.configDir, ctx.runtime.home, process.env));
  if (!cfg.env["GH_CONFIG_DIR"] && !options.env?.["GH_CONFIG_DIR"]) env["GH_CONFIG_DIR"] = configDir;
  Object.assign(env, cfg.env, options.env);
  const hasExplicitToken = Boolean(env["GH_TOKEN"] || env["GITHUB_TOKEN"]);
  const extraReadOnly = [...cfg.extraReadOnly];
  if (hasExplicitToken || injectedToken) {
    // With an injected GH_TOKEN, avoid mounting hosts.yml: its keyring-backed
    // account metadata would make `gh auth status` report a bogus second
    // account error inside the sandbox (where the desktop keyring is absent).
    const configFile = join(configDir, "config.yml");
    if (existsSync(configFile)) extraReadOnly.push(configFile);
  } else if (existsSync(configDir)) {
    extraReadOnly.push(configDir);
  }
  return await runSandboxed({
    agentDir: ctx.agentDir,
    workspace: ctx.workspace,
    runtime: ctx.runtime,
    cwd: ctx.workspace,
    network: options.network ?? cfg.network,
    extraReadOnly,
    extraWritable: cfg.extraWritable,
    env,
    argv: [gh, ...args],
    timeoutSec: options.timeoutSec ?? cfg.timeoutSec,
    maxOutputBytes: options.maxOutputBytes ?? 64 * 1024,
    signal: ctx.signal,
    kind: "gh",
  });
}

export function ghFailure(result: RunResult, label: string): Error {
  const detail = result.error
    ? result.error
    : result.timedOut
      ? `timed out after ${Math.round(result.durationMs)}ms`
      : result.aborted
        ? "aborted"
        : `exit ${result.exitCode ?? "?"}`;
  const output = (result.stderr || result.stdout || result.combined || "").trim().slice(-2000);
  return new Error(`gh ${label} failed (${detail})${output ? `:\n${output}` : ""}`);
}

export function isGhOk(result: RunResult): boolean {
  return result.ok && !result.error && !result.timedOut && !result.aborted;
}
