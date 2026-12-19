// gh.ts — host-side GitHub CLI auth token discovery for sandboxed `gh` calls.
//
// The inner sandbox clears host credentials and does not expose the desktop
// keyring/D-Bus session. For the dedicated gh tool we resolve the active token
// on the host (GH_TOKEN/GITHUB_TOKEN env, otherwise `gh auth token`) and pass it
// only into that single sandboxed process as GH_TOKEN.
import { spawnSync } from "node:child_process";

export type GhTokenSource = "env" | "gh-cli";

export interface GhAuthToken {
  token: string;
  source: GhTokenSource;
}

export interface ResolveGhAuthTokenOptions {
  env: NodeJS.ProcessEnv;
  findExecutable: (name: string) => string | undefined;
  timeoutMs?: number;
  runCommand?: (executable: string, args: readonly string[], env: NodeJS.ProcessEnv) => string | undefined;
}

export function selectGhTokenFromEnv(env: NodeJS.ProcessEnv): GhAuthToken | undefined {
  for (const key of ["GH_TOKEN", "GITHUB_TOKEN"] as const) {
    const value = env[key];
    if (typeof value === "string" && value.trim() !== "") {
      return { token: value.trim(), source: "env" };
    }
  }
  return undefined;
}

export function resolveGhAuthToken(options: ResolveGhAuthTokenOptions): GhAuthToken | undefined {
  const fromEnv = selectGhTokenFromEnv(options.env);
  if (fromEnv) return fromEnv;
  const gh = options.findExecutable("gh");
  if (!gh) return undefined;
  const runner =
    options.runCommand ??
    ((executable, args, env) => {
      const result = spawnSync(executable, [...args], {
        env,
        encoding: "utf8",
        timeout: options.timeoutMs ?? 5000,
        stdio: ["ignore", "pipe", "ignore"],
        maxBuffer: 64 * 1024,
      });
      if (result.error || result.status !== 0 || typeof result.stdout !== "string") return undefined;
      return result.stdout;
    });
  let output: string | undefined;
  try {
    output = runner(gh, ["auth", "token"], options.env);
  } catch {
    return undefined;
  }
  const token = output
    ?.split(/\r?\n/)
    .map((line) => line.trim())
    .find((line) => line !== "");
  if (!token) return undefined;
  return { token, source: "gh-cli" };
}
