// backends.ts — ripgrep/fd execution for pi's grep and find tools.
//
// pi rejects two extensions registering the same tool name, and the sandbox
// extension already owns the `grep`/`find` overrides (it path-guards them). So
// this module is the efficient backend *behind* those overrides: sandbox calls
// it first and falls back to pi's built-in definition when it returns null.
//
// Execution and path resolution are injected, which keeps the decision logic
// and formatting testable without pi or bubblewrap.
import { displayPath, type BackendResult } from "./result.ts";
import type { ToolsConfig } from "./config.ts";
import { buildGrepArgs, formatGrep, parseGrepJson, parseGrepPlain } from "./grep.ts";
import { buildFindArgs, formatFind, fuzzyRank, parsePathList, shellQuote, type FindParams } from "./find.ts";
import { buildLsArgs, formatLs, type LsParams } from "./ls.ts";
import type { Binaries } from "./registry.ts";

export interface RunOutcome {
  exitCode: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  aborted: boolean;
}

export interface RunRequest {
  argv?: string[];
  shellCommand?: string;
  timeoutSec: number;
  maxBytes: number;
  signal?: AbortSignal | undefined;
}

export interface BackendDeps {
  config: ToolsConfig;
  binaries: Binaries;
  /** Session cwd, used for relative path display. */
  cwd: string;
  /** Resolve + policy-validate a search root; rejects when blocked. */
  resolveRoot: (path: string | undefined) => Promise<string>;
  run: (request: RunRequest) => Promise<RunOutcome>;
}

/** Grep backend. Returns null when the caller should use pi's built-in tool. */
export async function grepBackend(
  deps: BackendDeps,
  params: {
    pattern: string;
    path?: string;
    glob?: string;
    globs?: string[];
    type?: string;
    case?: "smart" | "sensitive" | "insensitive";
    fixed?: boolean;
    multiline?: boolean;
    context?: number;
    before?: number;
    after?: number;
    output?: "content" | "files" | "count";
    maxResults?: number;
    hidden?: boolean;
    noIgnore?: boolean;
  },
  signal?: AbortSignal,
): Promise<BackendResult | null> {
  const { config } = deps;
  const mode = params.output ?? "content";
  const maxResults = params.maxResults ?? config.grep.maxResults;
  const maxBytes = config.grep.maxOutputKb * 1024;

  let root: string;
  try {
    root = await deps.resolveRoot(params.path);
  } catch {
    return null;
  }

  const args = buildGrepArgs(
    { ...params, path: undefined },
    { root, respectGitignore: config.grep.respectGitignore },
  );

  let outcome: RunOutcome;
  try {
    outcome = await deps.run({
      argv: [deps.binaries.rg ?? "rg", ...args],
      timeoutSec: config.grep.timeoutSec,
      maxBytes: maxBytes * 4,
      signal,
    });
  } catch {
    return null;
  }

  if (outcome.timedOut) {
    return {
      content: [
        {
          type: "text",
          text: `grep timed out after ${config.grep.timeoutSec}s; narrow the path, add a glob, or raise tools.json grep.timeoutSec.`,
        },
      ],
      isError: true,
      details: { implementation: "rg" },
    };
  }
  if (outcome.aborted) {
    return { content: [{ type: "text", text: "grep aborted." }], isError: true, details: { implementation: "rg" } };
  }
  if (outcome.exitCode !== null && outcome.exitCode > 1) {
    const message = (outcome.stderr || outcome.stdout).trim();
    return {
      content: [{ type: "text", text: message || `ripgrep exited with code ${outcome.exitCode}` }],
      isError: true,
      details: { implementation: "rg" },
    };
  }

  const parsed = mode === "content" ? parseGrepJson(outcome.stdout) : parseGrepPlain(outcome.stdout, mode);
  const text = formatGrep(parsed, {
    mode,
    maxResults,
    maxBytes,
    formatPath: (path) => displayPath(path, deps.cwd),
  });

  if (text.length === 0) {
    return {
      content: [{ type: "text", text: `No matches for ${params.pattern}` }],
      details: { implementation: "rg", mode, matches: 0, files: 0 },
    };
  }
  return {
    content: [{ type: "text", text }],
    details: { implementation: "rg", mode, matches: parsed.matchCount, files: parsed.files.length },
  };
}

/** Find backend. Returns null when the caller should use pi's built-in tool. */export async function findBackend(
  deps: BackendDeps,
  params: FindParams,
  signal?: AbortSignal,
): Promise<BackendResult | null> {
  const { config } = deps;
  const limit = Math.min(params.limit ?? config.find.maxResults, config.find.maxResults);
  const maxBytes = 64 * 1024;

  let root: string;
  try {
    root = await deps.resolveRoot(params.path);
  } catch {
    return null;
  }

  const query = (params.query ?? "").trim();
  const wantsFzf =
    query.length > 0 &&
    deps.binaries.fzf !== null &&
    (config.find.fuzzyEngine === "fzf" || config.find.fuzzyEngine === "auto");

  let paths: string[];
  let engine: "fzf" | "internal" | "none" = query.length > 0 ? "internal" : "none";

  try {
    if (wantsFzf) {
      // fd | fzf --filter keeps fzf's own ranking; newline-separated for fzf.
      const fdArgs = buildFindArgs(params, {
        root,
        respectGitignore: config.find.respectGitignore,
        nul: false,
      });
      const command = [
        [deps.binaries.fd ?? "fd", ...fdArgs].map(shellQuote).join(" "),
        [deps.binaries.fzf ?? "fzf", "--filter", query].map(shellQuote).join(" "),
      ].join(" | ");
      const outcome = await deps.run({
        shellCommand: command,
        timeoutSec: config.find.timeoutSec,
        maxBytes: maxBytes * 4,
        signal,
      });
      if (outcome.timedOut || outcome.aborted) {
        return {
          content: [
            {
              type: "text",
              text: outcome.timedOut
                ? `find timed out after ${config.find.timeoutSec}s.`
                : "find aborted.",
            },
          ],
          isError: true,
          details: { implementation: "fd" },
        };
      }
      paths = parsePathList(outcome.stdout);
      engine = "fzf";
    } else {
      const outcome = await deps.run({
        argv: [
          deps.binaries.fd ?? "fd",
          ...buildFindArgs(params, { root, respectGitignore: config.find.respectGitignore }),
        ],
        timeoutSec: config.find.timeoutSec,
        maxBytes: maxBytes * 4,
        signal,
      });
      if (outcome.timedOut || outcome.aborted) {
        return {
          content: [
            {
              type: "text",
              text: outcome.timedOut
                ? `find timed out after ${config.find.timeoutSec}s.`
                : "find aborted.",
            },
          ],
          isError: true,
          details: { implementation: "fd" },
        };
      }
      paths = parsePathList(outcome.stdout);
    }
  } catch {
    return null;
  }

  const ranked = engine === "internal" ? fuzzyRank(paths, query, limit) : paths;
  const text = formatFind(ranked, {
    maxResults: limit,
    maxBytes,
    formatPath: (path) => displayPath(path, deps.cwd),
  });
  if (text.length === 0) {
    return {
      content: [{ type: "text", text: "No matching paths" }],
      details: { implementation: "fd", paths: 0, fuzzy: engine },
    };
  }
  return {
    content: [{ type: "text", text }],
    details: { implementation: "fd", paths: ranked.length, fuzzy: engine },
  };
}

/** `ls` backend (eza). Returns null when the caller should use pi's own tool. */
export async function lsBackend(
  deps: BackendDeps,
  params: LsParams,
  signal?: AbortSignal,
): Promise<BackendResult | null> {
  const { config } = deps;
  const maxBytes = 64 * 1024;

  let root: string;
  try {
    root = await deps.resolveRoot(params.path);
  } catch {
    return null;
  }

  const treeParams: LsParams = params.tree
    ? { ...params, level: params.level ?? config.ls.treeLevel }
    : params;
  const args = buildLsArgs(treeParams, {
    root,
    respectGitignore: config.ls.respectGitignore,
  });

  let outcome: RunOutcome;
  try {
    outcome = await deps.run({
      argv: [deps.binaries.eza ?? "eza", ...args],
      timeoutSec: config.ls.timeoutSec,
      maxBytes: maxBytes * 4,
      signal,
    });
  } catch {
    return null;
  }

  if (outcome.timedOut) {
    return {
      content: [
        {
          type: "text",
          text: `ls timed out after ${config.ls.timeoutSec}s; list a subdirectory or use tree:false.`,
        },
      ],
      isError: true,
      details: { implementation: "eza" },
    };
  }
  if (outcome.aborted) {
    return { content: [{ type: "text", text: "ls aborted." }], isError: true, details: { implementation: "eza" } };
  }
  if (outcome.exitCode !== null && outcome.exitCode !== 0) {
    const message = (outcome.stderr || outcome.stdout).trim();
    return {
      content: [{ type: "text", text: message || `eza exited with code ${outcome.exitCode}` }],
      isError: true,
      details: { implementation: "eza" },
    };
  }

  const text = formatLs(outcome.stdout, {
    maxEntries: config.ls.maxEntries,
    maxBytes,
  });
  if (text.trim().length === 0) {
    return {
      content: [{ type: "text", text: `Empty directory: ${displayPath(root, deps.cwd)}` }],
      details: { implementation: "eza", entries: 0 },
    };
  }
  const entries = text.split("\n").filter((line) => line.trim().length > 0).length;
  return {
    content: [{ type: "text", text }],
    details: { implementation: "eza", entries, tree: params.tree === true },
  };
}

