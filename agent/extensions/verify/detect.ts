// detect.ts — per-repo verification command detection.
//
// Detection is intentionally local and read-only: package scripts, tsconfig +
// local tsc, Cargo, Go and Makefile. Explicit config checks always win.

import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";

export interface VerificationCheck {
  id: string;
  command: string;
  /** Extension/glob selectors; empty means every edit. */
  match: string[];
  timeoutSec: number;
  description: string;
}

export interface DetectOptions {
  enabled: boolean;
  configured: VerificationCheck[];
  defaultTimeoutSec: number;
}

function scriptCommand(workspace: string, script: string): string {
  if (existsSync(join(workspace, "pnpm-lock.yaml"))) return `pnpm run ${script}`;
  if (existsSync(join(workspace, "yarn.lock"))) return `yarn run ${script}`;
  if (existsSync(join(workspace, "bun.lockb")) || existsSync(join(workspace, "bun.lock"))) return `bun run ${script}`;
  return `npm run ${script}`;
}

function selectorMatches(selector: string, path: string): boolean {
  const lower = path.toLowerCase();
  const pattern = selector.toLowerCase();
  if (pattern.startsWith("*") && pattern.includes(".")) {
    return lower.endsWith(pattern.slice(1));
  }
  if (pattern.startsWith(".")) return lower.endsWith(pattern);
  return lower.includes(pattern);
}

export function selectChecks(checks: readonly VerificationCheck[], filePaths: readonly string[]): VerificationCheck[] {
  const selected = checks.filter((check) => {
    if (check.match.length === 0) return true;
    return filePaths.some((path) => check.match.some((selector) => selectorMatches(selector, path)));
  });
  return selected.sort((a, b) => a.id.localeCompare(b.id));
}

async function readJson(path: string): Promise<Record<string, unknown> | undefined> {
  try {
    const parsed = JSON.parse(await readFile(path, "utf8")) as unknown;
    return parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Detect checks for a workspace. Explicit `configured` checks are returned
 * first, then auto-detected commands, deduplicated by id.
 */
export async function detectChecks(workspace: string, options: DetectOptions): Promise<VerificationCheck[]> {
  const found: VerificationCheck[] = [...options.configured];
  if (!options.enabled) return found;
  const add = (check: VerificationCheck): void => {
    if (!found.some((entry) => entry.id === check.id)) found.push(check);
  };
  const timeout = options.defaultTimeoutSec;

  const packageJsonPath = join(workspace, "package.json");
  if (existsSync(packageJsonPath)) {
    const pkg = await readJson(packageJsonPath);
    const scripts =
      pkg && typeof pkg["scripts"] === "object" && pkg["scripts"] !== null
        ? (pkg["scripts"] as Record<string, unknown>)
        : {};
    for (const name of ["typecheck", "type-check", "check", "lint"]) {
      if (typeof scripts[name] !== "string") continue;
      add({
        id: `pkg:${name}`,
        command: scriptCommand(workspace, name),
        match: [".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs", ".vue", ".svelte"],
        timeoutSec: timeout,
        description: `package script ${name}`,
      });
      if (name === "typecheck" || name === "type-check") break;
    }
    const localTsc = join(workspace, "node_modules", ".bin", process.platform === "win32" ? "tsc.cmd" : "tsc");
    if (existsSync(localTsc) && !found.some((check) => check.id === "tsc")) {
      add({
        id: "tsc",
        command: `${localTsc} --noEmit --pretty false`,
        match: [".ts", ".tsx", ".mts", ".cts"],
        timeoutSec: timeout,
        description: "local tsc --noEmit",
      });
    }
  }
  if (existsSync(join(workspace, "Cargo.toml"))) {
    add({
      id: "cargo-check",
      command: "cargo check --quiet --message-format short",
      match: [".rs"],
      timeoutSec: timeout,
      description: "cargo check",
    });
  }
  if (existsSync(join(workspace, "go.mod"))) {
    add({
      id: "go-vet",
      command: "go vet ./...",
      match: [".go"],
      timeoutSec: timeout,
      description: "go vet",
    });
  }
  if (
    existsSync(join(workspace, "Makefile")) ||
    existsSync(join(workspace, "makefile")) ||
    existsSync(join(workspace, "GNUmakefile"))
  ) {
    try {
      const makefile = await readFile(join(workspace, "Makefile"), "utf8").catch(() => "");
      if (/^check\s*:/m.test(makefile)) {
        add({
          id: "make-check",
          command: "make check",
          match: [],
          timeoutSec: timeout,
          description: "make check",
        });
      }
    } catch {
      // unreadable Makefile
    }
  }
  return found.sort((a, b) => a.id.localeCompare(b.id));
}
