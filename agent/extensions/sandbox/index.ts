// index.ts — defense-in-depth sandbox for pi's built-in tools.
//
// Two layers:
//   1. Bash (tool + `!` user commands) runs inside a bubblewrap sandbox:
//      no network by default, minimal read-only root, private home/tmp,
//      cleared env, no capabilities, nested userns disabled, workspace rw only,
//      and sensitive paths masked.
//   2. File tools (read/write/edit/grep/find/ls) are path-guarded to the
//      workspace (+ configured readable roots) and deny sensitive paths such as
//      ~/.pi/agent/auth.json.
//
// This extension works on normal host pi and (via nested user namespaces)
// inside `pi-sandbox` as well. Config: <agentDir>/sandbox.json.
import { spawn } from "node:child_process";
import {
  accessSync,
  constants as fsConstants,
  createReadStream as fsCreateReadStream,
  existsSync,
  lstatSync,
  readdirSync,
  realpathSync,
} from "node:fs";
import {
  access as fsAccess,
  lstat,
  mkdir as fsMkdir,
  open as fsOpen,
  readFile as fsReadFile,
  readdir as fsReaddir,
  realpath,
  stat as fsStat,
  writeFile as fsWriteFile,
} from "node:fs/promises";
import { constants as osConstants, homedir, userInfo } from "node:os";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import {
  createBashToolDefinition,
  createEditToolDefinition,
  createFindToolDefinition,
  createGrepToolDefinition,
  createLsToolDefinition,
  createReadToolDefinition,
  createWriteToolDefinition,
  getAgentDir,
  type ExtensionAPI,
  type ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import {
  buildBashSandboxArgs,
  buildSafeEnv,
  type MaskEntry,
} from "./bwrap.ts";
import { loadSandboxConfig, parseSandboxConfig, sandboxConfigPath, type SandboxConfig } from "./config.ts";
import {
  createPathPolicy,
  expandHomeAndEnv,
  isInside,
  resolveReadPath,
  resolveWritableDir,
  resolveWritePath,
  type SandboxPathPolicy,
} from "./guard.ts";

interface ExecOptions {
  onData: (data: Buffer) => void;
  signal?: AbortSignal;
  timeout?: number;
  env?: NodeJS.ProcessEnv;
}

function findInPath(name: string): string | undefined {
  const dirs = (process.env.PATH ?? "").split(":");
  for (const dir of dirs) {
    if (!dir) continue;
    const candidate = join(dir, name);
    try {
      accessSync(candidate, fsConstants.X_OK);
      return candidate;
    } catch {
      // keep looking
    }
  }
  return undefined;
}

function findStoreBwrap(): string | undefined {
  try {
    const names = readdirSync("/nix/store")
      .filter((name) => /-bubblewrap-[^/]+$/.test(name))
      .sort()
      .reverse();
    for (const name of names) {
      const candidate = join("/nix/store", name, "bin", "bwrap");
      try {
        accessSync(candidate, fsConstants.X_OK);
        return candidate;
      } catch {
        // keep looking
      }
    }
  } catch {
    // no /nix/store
  }
  return undefined;
}

function resolveBwrap(config: SandboxConfig): string | undefined {
  if (config.bwrapPath) {
    try {
      accessSync(config.bwrapPath, fsConstants.X_OK);
      return config.bwrapPath;
    } catch {
      return undefined;
    }
  }
  return findInPath("bwrap") ?? findStoreBwrap();
}

function detectImageMimeFromHead(head: Buffer): string | undefined {
  if (head.length >= 8 && head[0] === 0x89 && head[1] === 0x50 && head[2] === 0x4e && head[3] === 0x47) {
    return "image/png";
  }
  if (head.length >= 3 && head[0] === 0xff && head[1] === 0xd8 && head[2] === 0xff) {
    return "image/jpeg";
  }
  if (head.length >= 6 && head.subarray(0, 4).toString("ascii") === "GIF8") {
    return "image/gif";
  }
  if (
    head.length >= 12 &&
    head.subarray(0, 4).toString("ascii") === "RIFF" &&
    head.subarray(8, 12).toString("ascii") === "WEBP"
  ) {
    return "image/webp";
  }
  if (head.length >= 2 && head[0] === 0x42 && head[1] === 0x4d) {
    return "image/bmp";
  }
  return undefined;
}

function homeDir(): string {
  return homedir();
}

function currentUser(): string {
  return process.env.USER || userInfo().username;
}

export default function (pi: ExtensionAPI) {
  let config: SandboxConfig = parseSandboxConfig(undefined);
  let workspaceRoot = resolve(process.cwd());
  let workspaceReal = workspaceRoot;
  let policy: SandboxPathPolicy | undefined;
  let bwrapPath: string | undefined;

  const requirePolicy = (): SandboxPathPolicy => {
    if (!policy) {
      throw new Error("Sandbox: path policy is not initialized yet.");
    }
    return policy;
  };

  const expandPath = (path: string): string => expandHomeAndEnv(path, homeDir(), process.env);

  const rebuildPolicy = async (cwd: string) => {
    workspaceRoot = resolve(cwd);
    workspaceReal = await realpath(workspaceRoot).catch(() => workspaceRoot);
    policy = await createPathPolicy({
      workspace: workspaceReal,
      home: homeDir(),
      extraReadable: config.files.extraReadable.map(expandPath),
      extraWritable: config.files.extraWritable.map(expandPath),
      denyPaths: config.files.denyPaths.map(expandPath),
    });
  };

  const ensurePolicyFor = async (ctx?: { cwd?: string }) => {
    const target = resolve(ctx?.cwd || process.cwd());
    if (!policy || target !== workspaceRoot) {
      await rebuildPolicy(target);
    }
  };

  const refreshRuntime = async (cwd?: string) => {
    config = loadSandboxConfig(getAgentDir());
    bwrapPath = resolveBwrap(config);
    await rebuildPolicy(cwd ?? workspaceRoot);
  };

  // --- bash sandbox execution ------------------------------------------

  const getBashMasks = (mountedRoots: readonly string[]): MaskEntry[] => {
    const masks: MaskEntry[] = [];
    for (const raw of config.files.denyPaths) {
      const expanded = resolve(expandPath(raw));
      let real = expanded;
      try {
        real = realpathSync(expanded);
      } catch {
        // path may not exist
      }
      const candidate = existsSync(real) ? real : existsSync(expanded) ? expanded : undefined;
      if (!candidate) continue;
      // Mask deny paths whenever they are reachable through any bind mount.
      if (!mountedRoots.some((root) => isInside(candidate, root))) continue;
      try {
        const st = lstatSync(candidate);
        masks.push({ path: candidate, kind: st.isDirectory() ? "dir" : "file" });
      } catch {
        // ignore
      }
    }
    return masks;
  };

  const resolveExistingExtra = (raw: readonly string[]): string[] => {
    const out: string[] = [];
    for (const item of raw) {
      const expanded = resolve(expandPath(item));
      if (!existsSync(expanded)) continue;
      out.push(realpathSync(expanded));
    }
    return out;
  };

  const execSandboxBash = async (command: string, cwd: string, options: ExecOptions) => {
    // Re-read config on each bash call so edits to sandbox.json apply without
    // requiring a full /reload (and restoring strict config takes effect on
    // the next command).
    await refreshRuntime();
    if (!config.enabled || !config.bash.enabled) {
      throw new Error("Sandbox: bash sandbox is disabled.");
    }
    if (options.signal?.aborted) throw new Error("aborted");
    await ensurePolicyFor({ cwd: workspaceRoot });
    const bwrap = bwrapPath ?? resolveBwrap(config);
    if (!bwrap) {
      throw new Error(
        "Sandbox: bubblewrap (bwrap) not found. Install bubblewrap or set bwrapPath in agent/sandbox.json.",
      );
    }

    let cwdReal: string;
    try {
      cwdReal = await realpath(resolve(cwd));
    } catch {
      throw new Error(`Working directory does not exist: ${cwd}\nCannot execute bash commands.`);
    }
    if (!isInside(cwdReal, workspaceReal)) {
      throw new Error(`Sandbox: bash cwd blocked outside workspace: ${cwd}`);
    }

    let timeoutMs: number | undefined;
    if (options.timeout !== undefined) {
      if (!Number.isFinite(options.timeout) || options.timeout <= 0) {
        throw new Error("Invalid timeout: must be a finite number of seconds");
      }
      timeoutMs = options.timeout * 1000;
      if (timeoutMs > 2_147_483_647) {
        throw new Error("Invalid timeout: too large");
      }
    }

    const env = buildSafeEnv({
      home: homeDir(),
      user: currentUser(),
      sourceEnv: options.env ?? process.env,
    });
    const extraReadOnly = resolveExistingExtra(config.bash.extraReadOnly);
    const extraWritable = resolveExistingExtra(config.bash.extraWritable);
    const args = buildBashSandboxArgs({
      workspace: workspaceReal,
      cwd: cwdReal,
      home: homeDir(),
      user: currentUser(),
      network: config.bash.network,
      extraReadOnly,
      extraWritable,
      masks: getBashMasks([workspaceReal, ...extraReadOnly, ...extraWritable]),
      env,
      command,
    });

    return await new Promise<{ exitCode: number | null }>((resolvePromise, rejectPromise) => {
      const child = spawn(bwrap, args, {
        stdio: ["ignore", "pipe", "pipe"],
        detached: true,
        env: {
          PATH: "/run/current-system/sw/bin:/run/wrappers/bin",
        },
      });
      let timedOut = false;
      let settled = false;
      let timeoutHandle: ReturnType<typeof setTimeout> | undefined;

      const cleanup = () => {
        if (timeoutHandle) clearTimeout(timeoutHandle);
        if (options.signal) options.signal.removeEventListener("abort", onAbort);
      };
      const killChild = () => {
        if (!child.pid) return;
        try {
          process.kill(-child.pid, "SIGKILL");
        } catch {
          try {
            child.kill("SIGKILL");
          } catch {
            // process already gone
          }
        }
      };
      const onAbort = () => killChild();
      const settle = (fn: () => void) => {
        if (settled) return;
        settled = true;
        cleanup();
        fn();
      };

      if (options.signal) {
        options.signal.addEventListener("abort", onAbort, { once: true });
        if (options.signal.aborted) onAbort();
      }
      if (timeoutMs !== undefined) {
        timeoutHandle = setTimeout(() => {
          timedOut = true;
          killChild();
        }, timeoutMs);
      }

      child.stdout?.on("data", (chunk: Buffer) => options.onData(chunk));
      child.stderr?.on("data", (chunk: Buffer) => options.onData(chunk));
      child.once("error", (err) => {
        settle(() => rejectPromise(err));
      });
      child.once("exit", (code, signal) => {
        settle(() => {
          if (options.signal?.aborted) {
            rejectPromise(new Error("aborted"));
            return;
          }
          if (timedOut) {
            rejectPromise(new Error(`timeout:${options.timeout}`));
            return;
          }
          const exitCode = code ?? (signal ? 128 + (osConstants.signals[signal] ?? 0) : 1);
          resolvePromise({ exitCode });
        });
      });
    });
  };

  // --- file tool overrides ---------------------------------------------

  const initialCwd = process.cwd();
  const filesGuarded = () => config.enabled && config.files.enabled;

  const makeReadDef = (cwd: string) =>
    createReadToolDefinition(cwd, {
      operations: {
        readFile: async (absolutePath) => {
          if (!filesGuarded()) return await fsReadFile(absolutePath);
          return await fsReadFile(await resolveReadPath(absolutePath, requirePolicy()));
        },
        access: async (absolutePath) => {
          if (!filesGuarded()) {
            await fsAccess(absolutePath, fsConstants.R_OK);
            return;
          }
          const safe = await resolveReadPath(absolutePath, requirePolicy());
          await fsAccess(safe, fsConstants.R_OK);
        },
        detectImageMimeType: async (absolutePath) => {
          const safe = filesGuarded() ? await resolveReadPath(absolutePath, requirePolicy()) : absolutePath;
          const handle = await fsOpen(safe, "r");
          try {
            const head = Buffer.alloc(16);
            const { bytesRead } = await handle.read(head, 0, head.length, 0);
            return detectImageMimeFromHead(head.subarray(0, bytesRead));
          } finally {
            await handle.close();
          }
        },
        createReadStream: async function* (absolutePath, { signal }) {
          const safe = filesGuarded() ? await resolveReadPath(absolutePath, requirePolicy()) : absolutePath;
          const stream = fsCreateReadStream(safe);
          try {
            for await (const chunk of stream) {
              if (signal?.aborted) break;
              yield chunk instanceof Uint8Array ? chunk : Buffer.from(String(chunk));
            }
          } finally {
            stream.destroy();
          }
        },
      },
    });
  const readDef = makeReadDef(initialCwd);
  pi.registerTool({
    ...readDef,
    async execute(toolCallId, params, signal, onUpdate, ctx) {
      await ensurePolicyFor(ctx);
      return makeReadDef(ctx?.cwd || initialCwd).execute(toolCallId, params, signal, onUpdate, ctx);
    },
  });

  const makeWriteDef = (cwd: string) =>
    createWriteToolDefinition(cwd, {
      operations: {
        mkdir: async (dir) => {
          if (!filesGuarded()) {
            await fsMkdir(dir, { recursive: true });
            return;
          }
          const safe = await resolveWritableDir(dir, requirePolicy());
          await fsMkdir(safe, { recursive: true });
        },
        writeFile: async (absolutePath, content) => {
          if (!filesGuarded()) {
            await fsWriteFile(absolutePath, content, "utf8");
            return;
          }
          const safe = await resolveWritePath(absolutePath, requirePolicy());
          await fsWriteFile(safe, content, "utf8");
        },
      },
    });
  const writeDef = makeWriteDef(initialCwd);
  pi.registerTool({
    ...writeDef,
    async execute(toolCallId, params, signal, onUpdate, ctx) {
      await ensurePolicyFor(ctx);
      return makeWriteDef(ctx?.cwd || initialCwd).execute(toolCallId, params, signal, onUpdate, ctx);
    },
  });

  const makeEditDef = (cwd: string) =>
    createEditToolDefinition(cwd, {
      operations: {
        readFile: async (absolutePath) => {
          if (!filesGuarded()) return await fsReadFile(absolutePath);
          return await fsReadFile(await resolveReadPath(absolutePath, requirePolicy()));
        },
        access: async (absolutePath) => {
          if (!filesGuarded()) {
            await fsAccess(absolutePath, fsConstants.R_OK);
            return;
          }
          const safe = await resolveReadPath(absolutePath, requirePolicy());
          await fsAccess(safe, fsConstants.R_OK);
        },
        writeFile: async (absolutePath, content) => {
          if (!filesGuarded()) {
            await fsWriteFile(absolutePath, content, "utf8");
            return;
          }
          const safe = await resolveWritePath(absolutePath, requirePolicy());
          await fsWriteFile(safe, content, "utf8");
        },
      },
    });
  const editDef = makeEditDef(initialCwd);
  pi.registerTool({
    ...editDef,
    async execute(toolCallId, params, signal, onUpdate, ctx) {
      await ensurePolicyFor(ctx);
      return makeEditDef(ctx?.cwd || initialCwd).execute(toolCallId, params, signal, onUpdate, ctx);
    },
  });

  const makeLsDef = (cwd: string) =>
    createLsToolDefinition(cwd, {
      operations: {
        exists: (absolutePath) => {
          if (!filesGuarded()) return existsSync(absolutePath);
          return resolveReadPath(absolutePath, requirePolicy())
            .then(async (safe) => {
              await lstat(safe);
              return true;
            })
            .catch(() => false);
        },
        stat: async (absolutePath) =>
          await fsStat(filesGuarded() ? await resolveReadPath(absolutePath, requirePolicy()) : absolutePath),
        readdir: async (absolutePath) =>
          await fsReaddir(filesGuarded() ? await resolveReadPath(absolutePath, requirePolicy()) : absolutePath),
      },
    });
  const lsDef = makeLsDef(initialCwd);
  pi.registerTool({
    ...lsDef,
    async execute(toolCallId, params, signal, onUpdate, ctx) {
      await ensurePolicyFor(ctx);
      const baseCwd = ctx?.cwd || initialCwd;
      if (!filesGuarded()) {
        return makeLsDef(baseCwd).execute(toolCallId, params, signal, onUpdate, ctx);
      }
      const raw =
        typeof params.path === "string" && params.path !== "" ? resolve(baseCwd, params.path) : resolve(baseCwd);
      const safe = await resolveReadPath(raw, requirePolicy());
      return makeLsDef(baseCwd).execute(toolCallId, { ...params, path: safe }, signal, onUpdate, ctx);
    },
  });

  const makeFindDef = (cwd: string) => createFindToolDefinition(cwd);
  const findDef = makeFindDef(initialCwd);
  pi.registerTool({
    ...findDef,
    async execute(toolCallId, params, signal, onUpdate, ctx) {
      await ensurePolicyFor(ctx);
      const baseCwd = ctx?.cwd || initialCwd;
      if (!filesGuarded()) {
        return makeFindDef(baseCwd).execute(toolCallId, params, signal, onUpdate, ctx);
      }
      const raw =
        typeof params.path === "string" && params.path !== "" ? resolve(baseCwd, params.path) : resolve(baseCwd);
      const safe = await resolveReadPath(raw, requirePolicy());
      return makeFindDef(baseCwd).execute(toolCallId, { ...params, path: safe }, signal, onUpdate, ctx);
    },
  });

  const makeGrepDef = (cwd: string) => createGrepToolDefinition(cwd);
  const grepDef = makeGrepDef(initialCwd);
  pi.registerTool({
    ...grepDef,
    async execute(toolCallId, params, signal, onUpdate, ctx) {
      await ensurePolicyFor(ctx);
      const baseCwd = ctx?.cwd || initialCwd;
      if (!filesGuarded()) {
        return makeGrepDef(baseCwd).execute(toolCallId, params, signal, onUpdate, ctx);
      }
      const raw =
        typeof params.path === "string" && params.path !== "" ? resolve(baseCwd, params.path) : resolve(baseCwd);
      const safe = await resolveReadPath(raw, requirePolicy());
      return makeGrepDef(baseCwd).execute(toolCallId, { ...params, path: safe }, signal, onUpdate, ctx);
    },
  });

  // Bash tool override. Keep the unmodified built-in definition for the
  // disabled fallback path.
  const makeSandboxBashDef = (cwd: string) =>
    createBashToolDefinition(cwd, {
      operations: {
        exec: (command, cwd, options) => execSandboxBash(command, cwd, options),
      },
    });
  const bashDef = makeSandboxBashDef(initialCwd);
  pi.registerTool({
    ...bashDef,
    async execute(toolCallId, params, signal, onUpdate, ctx) {
      const baseCwd = ctx?.cwd || initialCwd;
      if (!config.enabled || !config.bash.enabled) {
        return createBashToolDefinition(baseCwd).execute(toolCallId, params, signal, onUpdate, ctx);
      }
      await ensurePolicyFor(ctx);
      return makeSandboxBashDef(baseCwd).execute(toolCallId, params, signal, onUpdate, ctx);
    },
  });

  // `!` commands should use the same sandbox.
  pi.on("user_bash", async (event, ctx) => {
    if (!config.enabled || !config.bash.enabled) return;
    await ensurePolicyFor(ctx);
    return {
      operations: {
        exec: (command, cwd, options) => execSandboxBash(command, cwd, options),
      },
    };
  });

  pi.on("session_start", async (_event, ctx) => {
    await refreshRuntime(ctx.cwd);
  });

  pi.on("session_tree", async (_event, ctx) => {
    await refreshRuntime(ctx.cwd);
  });

  pi.registerCommand("sandbox", {
    description: "Show tool sandbox status/config: /sandbox [status|reload]",
    handler: async (args, ctx) => {
      const action = args.trim().toLowerCase();
      if (action === "reload") {
        await refreshRuntime(ctx.cwd);
        ctx.ui.notify("Sandbox config reloaded.", "info");
        return;
      }
      if (action !== "" && action !== "status") {
        ctx.ui.notify("Usage: /sandbox [status|reload]", "warning");
        return;
      }
      const lines = [
        `Sandbox: ${config.enabled ? "enabled" : "disabled"}`,
        `bash: ${config.bash.enabled ? `bubblewrap, network=${config.bash.network ? "shared" : "isolated"}` : "disabled"}`,
        `bwrap: ${bwrapPath ?? "(not found)"}`,
        `workspace: ${workspaceReal}`,
        `files: ${config.files.enabled ? "path-guarded" : "disabled"}`,
        `readable: ${(policy?.readableRoots ?? [workspaceReal]).join(", ")}`,
        `writable: ${(policy?.writableRoots ?? [workspaceReal]).join(", ")}`,
        `denied: ${(policy?.denyLexical ?? []).join(", ")}`,
        `config: ${sandboxConfigPath(getAgentDir())}`,
      ];
      ctx.ui.notify(lines.join("\n"), "info");
    },
  });
}
