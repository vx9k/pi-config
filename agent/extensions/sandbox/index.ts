// index.ts — deny-by-default sandbox for pi's built-in tools.
//
// Three layers:
//   1. Folder trust: nothing is readable until the folder is trusted (the same
//      "Do you trust this folder?" decision pi asks for project resources).
//   2. Permissions: any other path needs a runtime grant (interactive prompt,
//      `/permissions allow`, or permissions-state.json). Credential paths are
//      hard-denied.
//   3. Process sandbox: bash/git/checks/LSP run through the platform backend —
//      bubblewrap on Linux, Seatbelt on macOS, policy/WSL on Windows.
//
// Config: <agentDir>/sandbox.json. Runtime grants: <agentDir>/permissions-state.json.
import { constants as fsConstants, createReadStream as fsCreateReadStream, existsSync, readFileSync } from "node:fs";
import {
  access as fsAccess,
  lstat,
  chmod as fsChmod,
  mkdir as fsMkdir,
  open as fsOpen,
  rename as fsRename,
  unlink as fsUnlink,
  readFile as fsReadFile,
  readdir as fsReaddir,
  realpath,
  stat as fsStat,
  writeFile as fsWriteFile,
} from "node:fs/promises";
import { join, resolve } from "node:path";
import {
  createBashToolDefinition,
  createEditToolDefinition,
  createFindToolDefinition,
  createGrepToolDefinition,
  createLsToolDefinition,
  createPowerShellToolDefinition,
  createReadToolDefinition,
  createWriteToolDefinition,
  getAgentDir,
  ProjectTrustStore,
  withFileMutationQueue,
  type ExtensionAPI,
  type ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import {
  createSandboxRuntime,
  findExecutable,
  removeSessionSandboxHome,
  runSandboxed,
  sandboxStateHome,
  sandboxToolchainPlan,
  setActiveSandboxRuntime,
  systemdUserScopeAvailable,
  type SandboxBackend,
  type SandboxRuntime,
} from "../shared/sandbox.ts";
import { shutdownNetworkProxy } from "../shared/net.ts";
import { createVtWriter, vtCaps, withCommandMarkers } from "../shared/vt.ts";
import { getStrictEditHook, type EditToolIo } from "../shared/edit-hooks.ts";
import { findBackend, grepBackend, lsBackend, type RunOutcome, type RunRequest } from "../tools/backends.ts";
import { loadToolsConfig } from "../tools/config.ts";
import { chooseImplementation, detectBinaries } from "../tools/registry.ts";
import {
  loadSandboxConfigResult,
  parseSandboxConfig,
  sandboxConfigPath,
  type SandboxConfig,
  type TrustPromptMode,
} from "./config.ts";
import {
  expandHomeAndEnv,
  resolveReadPath,
  resolveWritableDir,
  resolveWritePath,
  type RequestAccess,
  type SandboxPathPolicy,
} from "./guard.ts";
import {
  PermissionStore,
  describeGrant,
  parsePermissionState,
  parsePermissionStateText,
  type AccessMode,
  type GrantScope,
  type PermissionStateFile,
} from "../shared/permissions.ts";
import { isInsidePath, protectedSecretPaths, samePath, toAbsolutePath, type ShellFamily } from "../shared/platform.ts";
import { hostPlatform } from "../shared/runtime.ts";

interface ExecOptions {
  onData: (data: Buffer) => void;
  signal?: AbortSignal;
  timeout?: number;
  env?: NodeJS.ProcessEnv;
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

function currentUser(): string {
  const platform = hostPlatform();
  return platform.env["USERNAME"] ?? platform.env["USER"] ?? platform.env["LOGNAME"] ?? "user";
}

/**
 * Only the interactive TUI may block on a permission dialog. RPC clients can
 * answer dialogs, but a headless run must never hang waiting for one; those
 * runs grant access explicitly with /permissions allow or the state file.
 */
function canPrompt<T extends { mode: string; hasUI: boolean }>(ctx: T | undefined): ctx is T {
  return ctx?.mode === "tui" && ctx.hasUI;
}

export default function (pi: ExtensionAPI) {
  const agentDir = getAgentDir();
  const platform = hostPlatform();
  let config: SandboxConfig = parseSandboxConfig(undefined);
  let configError: string | undefined;
  let workspaceRoot = resolve(process.cwd());
  let workspaceReal = workspaceRoot;
  let policy: SandboxPathPolicy | undefined;
  let runtime: SandboxRuntime | undefined;
  let permissions: PermissionStore | undefined;
  let liveCtx: ExtensionContext | undefined;
  let trustResolvedFor: string | undefined;
  let trustPromptInFlight: Promise<boolean> | undefined;
  let advisoryNotified = false;
  // `/sandbox off` disables the process sandbox (and the file guard) for this
  // session only; config `enabled` remains the durable switch.
  let sessionDisabled = false;
  const sandboxEnabled = (): boolean => config.enabled && !sessionDisabled;
  const pendingPrompts = new Map<string, Promise<boolean>>();
  const statePath = join(agentDir, "permissions-state.json");

  const permissionPlatform = {
    isWindows: platform.isWindows,
    caseInsensitive: platform.caseInsensitive,
    pathSeparator: platform.pathSeparator,
  };

  const requirePolicy = (): SandboxPathPolicy => {
    if (policy === undefined) throw new Error("Sandbox: path policy is not initialized yet.");
    return policy;
  };

  const expandPath = (path: string): string => expandHomeAndEnv(path, platform.home, platform.env, platform);

  const persistState = async (): Promise<void> => {
    const store = permissions;
    if (store === undefined || !config.permissions.persist) return;
    const body = `${JSON.stringify(store.toJSON(), null, 2)}\n`;
    await withFileMutationQueue(statePath, async () => {
      await fsWriteFile(statePath, body, "utf8");
    });
  };

  const buildStore = (): PermissionStore => {
    const protectedPaths = [
      ...protectedSecretPaths(platform, { agentDir, home: platform.home }),
      ...config.files.denyPaths.map(expandPath),
    ];
    let state: PermissionStateFile;
    try {
      state = parsePermissionStateText(readFileSync(statePath, "utf8"));
    } catch {
      state = parsePermissionState(undefined);
    }
    return new PermissionStore(
      {
        platform: permissionPlatform,
        home: platform.home,
        protectedPaths,
        forbiddenRoots: [toAbsolutePath("/", platform, "/")],
        maxGrants: config.permissions.maxGrants,
      },
      state,
    );
  };

  const rebuildPolicy = async (cwd: string): Promise<void> => {
    workspaceRoot = resolve(cwd);
    workspaceReal = await realpath(workspaceRoot).catch(() => workspaceRoot);
    permissions ??= buildStore();
    runtime = await createSandboxRuntime(agentDir, workspaceReal, {
      platform,
      permissions,
      requestAccess,
    });
    policy = runtime.policy;
    setActiveSandboxRuntime(runtime);
  };

  // --- permission prompts ---------------------------------------------------

  const askPermission = async (
    ctx: ExtensionContext,
    target: string,
    mode: AccessMode,
    kind: "file" | "dir",
  ): Promise<boolean> => {
    const options = ["Allow for this session", "Always allow", "Deny"];
    const timeout = config.permissions.promptTimeoutMs;
    const choice = await ctx.ui.select(
      `Permission needed: ${mode === "write" ? "write" : "read"} this ${kind}?\n${target}`,
      options,
      { blockedKind: "permission", ...(timeout > 0 ? { timeout } : {}) },
    );
    const store = permissions;
    if (store === undefined) return false;
    if (choice === "Allow for this session") {
      store.grant(target, mode, "session", "prompt");
      return true;
    }
    if (choice === "Always allow") {
      store.grant(target, mode, "always", "prompt");
      await persistState();
      return true;
    }
    return false;
  };

  const requestAccess: RequestAccess = async (target, mode, kind) => {
    if (!sandboxEnabled() || !config.files.enabled || !config.permissions.enabled) return false;
    const store = permissions;
    if (store === undefined) return false;
    const decision = store.check(target, mode);
    if (decision === "allowed") return true;
    if (decision === "protected") return false;
    const ctx = liveCtx;
    if (!canPrompt(ctx)) return false;
    const key = store.key(target, mode);
    const existing = pendingPrompts.get(key);
    if (existing !== undefined) return await existing;
    const pending = askPermission(ctx, target, mode, kind)
      .catch(() => false)
      .finally(() => {
        pendingPrompts.delete(key);
      });
    pendingPrompts.set(key, pending);
    return await pending;
  };

  // --- folder trust ---------------------------------------------------------

  const trustFolder = async (
    access: AccessMode,
    scope: GrantScope,
    source: "prompt" | "pi" | "config",
  ): Promise<boolean> => {
    const store = permissions;
    if (store === undefined) return false;
    const folder = store.trustFolder(workspaceReal, access, scope, source);
    if (folder === undefined) return false;
    trustResolvedFor = workspaceReal;
    if (scope === "always") await persistState();
    await rebuildPolicy(workspaceRoot);
    return true;
  };

  const trustPromptText = (target: string): string => {
    const homeWarning = samePath(target, platform.home, platform)
      ? "\n\nThis is your home directory: the agent will be able to read and write all of your personal files."
      : "";
    return (
      `Do you trust this folder?\n${target}\n\nTrusting it grants the sandbox access to this folder, allows ` +
      `sandboxed commands to run there, and lets pi load project resources.${homeWarning}`
    );
  };

  /**
   * Adopt the folder trust pi already saved for this workspace.
   *
   * pi keeps durable decisions in its `trust.json` and gates project resources
   * with them. Mirroring a saved "yes" here means a folder is trusted once, not
   * twice (pi's prompt, then `/permissions trust`). Only durable decisions are
   * adopted: a one-off `--approve` never reaches us, and an unanswered folder
   * still falls through to the normal prompt flow.
   */
  const adoptSavedPiTrust = async (): Promise<boolean> => {
    const store = permissions;
    if (store === undefined || !config.permissions.persist) return false;
    let saved: boolean | null;
    try {
      saved = new ProjectTrustStore(agentDir).get(workspaceReal);
    } catch {
      // Unreadable or malformed trust store: fall back to the prompt flow.
      return false;
    }
    if (saved !== true) return false;
    if (store.trustFolder(workspaceReal, "write", "always", "pi") === undefined) return false;
    await persistState();
    await rebuildPolicy(workspaceRoot);
    return true;
  };

  const resolveTrust = async (ctx: ExtensionContext | undefined): Promise<boolean> => {
    const store = permissions;
    if (store === undefined) return false;
    if (store.isTrustedFolder(workspaceReal)) return true;
    if (trustResolvedFor === workspaceReal) return store.isTrustedFolder(workspaceReal);
    if (trustPromptInFlight !== undefined) return await trustPromptInFlight;
    if (!sandboxEnabled() || !config.permissions.enabled) return false;

    const promptMode: TrustPromptMode = config.permissions.trustPrompt;
    // `never` means "require /permissions trust", so a saved pi decision is not
    // adopted automatically; every other mode trusts the folder pi trusts.
    if (promptMode !== "never" && (await adoptSavedPiTrust())) return true;
    if (ctx?.isProjectTrusted() === true || promptMode === "always") {
      if (await trustFolder("write", "session", promptMode === "always" ? "config" : "pi")) return true;
    }
    if (promptMode === "never") {
      trustResolvedFor = workspaceReal;
      return false;
    }
    if (!canPrompt(ctx)) {
      trustResolvedFor = workspaceReal;
      return false;
    }
    const timeout = config.permissions.promptTimeoutMs;
    const run = async (): Promise<boolean> => {
      const choice = await ctx.ui.select(
        trustPromptText(workspaceReal),
        [
          "Trust (read & write) for this session",
          "Trust (read only) for this session",
          "Trust and remember (read & write)",
          "Do not trust",
        ],
        { blockedKind: "permission", ...(timeout > 0 ? { timeout } : {}) },
      );
      if (choice === "Trust (read & write) for this session") {
        return await trustFolder("write", "session", "prompt");
      }
      if (choice === "Trust (read only) for this session") {
        return await trustFolder("read", "session", "prompt");
      }
      if (choice === "Trust and remember (read & write)") {
        return await trustFolder("write", "always", "prompt");
      }
      trustResolvedFor = workspaceReal;
      return false;
    };
    trustPromptInFlight = run().finally(() => {
      trustPromptInFlight = undefined;
    });
    return await trustPromptInFlight;
  };

  const ensurePolicyFor = async (ctx?: ExtensionContext): Promise<void> => {
    if (ctx !== undefined) liveCtx = ctx;
    const target = resolve(ctx?.cwd ?? process.cwd());
    if (policy === undefined || target !== workspaceRoot) {
      await rebuildPolicy(target);
    }
    if (permissions !== undefined && !permissions.isTrustedFolder(workspaceReal)) {
      await resolveTrust(ctx ?? liveCtx);
    }
  };

  const refreshRuntime = async (ctx?: ExtensionContext): Promise<void> => {
    if (ctx !== undefined) liveCtx = ctx;
    const loaded = loadSandboxConfigResult(agentDir);
    config = loaded.config;
    configError = loaded.error;
    const previous = permissions;
    permissions = buildStore();
    // Preserve session grants across a config reload.
    if (previous !== undefined) {
      for (const grant of previous.grants()) {
        if (grant.scope === "session") permissions.grant(grant.path, grant.mode, "session", grant.source);
      }
      for (const folder of previous.folders()) {
        if (folder.scope === "session") permissions.trustFolder(folder.path, folder.access, "session", folder.source);
      }
    }
    await rebuildPolicy(ctx?.cwd ?? workspaceRoot);
  };

  // --- bash sandbox execution ----------------------------------------------

  const execSandboxShell = async (command: string, cwd: string, options: ExecOptions, family: ShellFamily) => {
    if (!sandboxEnabled() || !config.bash.enabled) {
      throw new Error("Sandbox: shell sandbox is disabled.");
    }
    if (options.signal?.aborted) throw new Error("aborted");
    if (platform.isWindows && runtime?.capabilities.backend === "windows" && config.windows.backend !== "wsl") {
      if (!advisoryNotified) {
        advisoryNotified = true;
        liveCtx?.ui.notify(
          "Sandbox: native Windows has no filesystem sandbox for child processes; commands run with a cleared " +
            'environment under folder trust. Set windows.backend to "wsl" in agent/sandbox.json for a real boundary.',
          "warning",
        );
      }
    }
    if (options.timeout !== undefined) {
      if (!Number.isFinite(options.timeout) || options.timeout <= 0) {
        throw new Error("Invalid timeout: must be a finite number of seconds");
      }
      if (options.timeout * 1000 > 2_147_483_647) {
        throw new Error("Invalid timeout: too large");
      }
    }

    let cwdReal: string;
    try {
      cwdReal = await realpath(resolve(cwd));
    } catch {
      throw new Error(`Working directory does not exist: ${cwd}\nCannot execute bash commands.`);
    }
    if (!isInsidePath(cwdReal, workspaceReal, platform)) {
      throw new Error(`Sandbox: cwd blocked outside workspace: ${cwd}`);
    }

    const result = await runSandboxed({
      agentDir,
      workspace: workspaceReal,
      cwd: cwdReal,
      runtime: runtime ?? undefined,
      shellCommand: command,
      shellFamily: family,
      timeoutSec: options.timeout ?? 0,
      ...(options.signal !== undefined ? { signal: options.signal } : {}),
      kind: family,
      onData: (chunk) => {
        options.onData(chunk);
      },
    });
    if (options.signal?.aborted || result.aborted) throw new Error("aborted");
    if (result.timedOut) throw new Error(`timeout:${String(options.timeout ?? 0)}`);
    if (result.error !== undefined) throw new Error(result.error);
    if (result.advisory === true && !advisoryNotified) {
      advisoryNotified = true;
      liveCtx?.ui.notify(
        "Sandbox: this platform has no filesystem sandbox for child processes. " +
          'Folder trust and the file-tool permission guard still apply; use windows.backend: "wsl" for a real boundary.',
        "warning",
      );
    }
    return { exitCode: result.exitCode ?? 1 };
  };

  const execSandboxBash = (command: string, cwd: string, options: ExecOptions) =>
    execSandboxShell(command, cwd, options, "bash");

  // --- file tool overrides --------------------------------------------------

  const initialCwd = process.cwd();
  const filesGuarded = (): boolean => sandboxEnabled() && config.files.enabled;

  // --- efficient search backends (ripgrep / fd / eza) -----------------------
  const toolsConfig = loadToolsConfig(agentDir);
  const searchBinaries = detectBinaries((name) => findExecutable(name, currentUser(), agentDir));
  const externalGrep =
    toolsConfig.enabled &&
    toolsConfig.grep.enabled &&
    chooseImplementation(toolsConfig.grep.implementation, searchBinaries.rg) === "external";
  const externalFind =
    toolsConfig.enabled &&
    toolsConfig.find.enabled &&
    chooseImplementation(toolsConfig.find.implementation, searchBinaries.fd) === "external";
  const externalLs =
    toolsConfig.enabled &&
    toolsConfig.ls.enabled &&
    chooseImplementation(toolsConfig.ls.implementation, searchBinaries.eza) === "external";

  const runSearch = async (request: RunRequest): Promise<RunOutcome> => {
    await ensurePolicyFor(liveCtx);
    const result = await runSandboxed({
      agentDir,
      workspace: workspaceReal,
      cwd: workspaceReal,
      runtime: runtime ?? undefined,
      ...(request.argv !== undefined ? { argv: request.argv } : {}),
      ...(request.shellCommand !== undefined ? { shellCommand: request.shellCommand } : {}),
      network: false,
      timeoutSec: request.timeoutSec,
      maxOutputBytes: request.maxBytes,
      ...(request.signal !== undefined ? { signal: request.signal } : {}),
      kind: "search",
    });
    return {
      exitCode: result.exitCode,
      stdout: result.stdout,
      stderr: result.stderr,
      timedOut: result.timedOut,
      aborted: result.aborted,
    };
  };

  const makeReadDef = (cwd: string) =>
    createReadToolDefinition(cwd, {
      operations: {
        readFile: async (absolutePath) => {
          if (!filesGuarded()) return await fsReadFile(absolutePath);
          return await fsReadFile(await resolveRead(absolutePath));
        },
        access: async (absolutePath) => {
          if (!filesGuarded()) {
            await fsAccess(absolutePath, fsConstants.R_OK);
            return;
          }
          await fsAccess(await resolveRead(absolutePath), fsConstants.R_OK);
        },
        detectImageMimeType: async (absolutePath) => {
          const safe = filesGuarded() ? await resolveRead(absolutePath) : absolutePath;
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
          const safe = filesGuarded() ? await resolveRead(absolutePath) : absolutePath;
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

  const resolveRead = async (absolutePath: string): Promise<string> =>
    await resolveReadPath(absolutePath, requirePolicy());

  const readDef = makeReadDef(initialCwd);
  pi.registerTool({
    ...readDef,
    async execute(toolCallId, params, signal, onUpdate, ctx) {
      await ensurePolicyFor(ctx);
      return makeReadDef(ctx.cwd || initialCwd).execute(toolCallId, params, signal, onUpdate, ctx);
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
      return makeWriteDef(ctx.cwd || initialCwd).execute(toolCallId, params, signal, onUpdate, ctx);
    },
  });

  const makeEditIo = (): EditToolIo => ({
    read: async (absolutePath) => {
      if (!filesGuarded()) return await fsReadFile(absolutePath);
      return await fsReadFile(await resolveRead(absolutePath));
    },
    access: async (absolutePath) => {
      if (!filesGuarded()) {
        await fsAccess(absolutePath, fsConstants.R_OK | fsConstants.W_OK);
        return;
      }
      await fsAccess(await resolveRead(absolutePath), fsConstants.R_OK | fsConstants.W_OK);
    },
    stat: async (absolutePath) => {
      const safe = filesGuarded() ? await resolveRead(absolutePath) : absolutePath;
      const info = await fsStat(safe);
      return { mode: info.mode & 0o777, size: info.size };
    },
    writeAtomic: async (absolutePath, content, mode) => {
      const safe = filesGuarded() ? await resolveWritePath(absolutePath, requirePolicy()) : absolutePath;
      const temp = `${safe}.pi-edit-${String(process.pid)}-${Math.random().toString(16).slice(2)}`;
      try {
        await fsWriteFile(temp, content, { encoding: "utf8", mode });
        await fsChmod(temp, mode);
        await fsRename(temp, safe);
      } catch (err) {
        await fsUnlink(temp).catch(() => undefined);
        throw err;
      }
    },
  });

  const makeEditDef = (cwd: string) =>
    createEditToolDefinition(cwd, {
      operations: {
        readFile: async (absolutePath) => await makeEditIo().read(absolutePath),
        access: async (absolutePath) => {
          await makeEditIo().access(absolutePath);
        },
        writeFile: async (absolutePath, content) => {
          const mode = await makeEditIo()
            .stat(absolutePath)
            .then((info) => info.mode)
            .catch(() => 0o644);
          await makeEditIo().writeAtomic(absolutePath, content, mode);
        },
      },
    });
  const editDef = makeEditDef(initialCwd);
  pi.registerTool({
    ...editDef,
    async execute(toolCallId, params, signal, onUpdate, ctx) {
      await ensurePolicyFor(ctx);
      const baseCwd = ctx.cwd || initialCwd;
      const hook = getStrictEditHook();
      if (hook !== undefined) {
        const edits = Array.isArray(params.edits) ? params.edits : [];
        const result = await hook({
          cwd: baseCwd,
          path: params.path,
          edits,
          signal,
          toolCallId,
          io: makeEditIo(),
        });
        return result as Awaited<ReturnType<typeof editDef.execute>>;
      }
      return makeEditDef(baseCwd).execute(toolCallId, params, signal, onUpdate, ctx);
    },
  });

  const makeLsDef = (cwd: string) =>
    createLsToolDefinition(cwd, {
      operations: {
        exists: (absolutePath) => {
          if (!filesGuarded()) return existsSync(absolutePath);
          return resolveRead(absolutePath)
            .then(async (safe) => {
              await lstat(safe);
              return true;
            })
            .catch(() => false);
        },
        stat: async (absolutePath) => await fsStat(filesGuarded() ? await resolveRead(absolutePath) : absolutePath),
        readdir: async (absolutePath) =>
          await fsReaddir(filesGuarded() ? await resolveRead(absolutePath) : absolutePath),
      },
    });
  const lsDef = makeLsDef(initialCwd);
  pi.registerTool({
    ...lsDef,
    async execute(toolCallId, params, signal, onUpdate, ctx) {
      await ensurePolicyFor(ctx);
      const baseCwd = ctx.cwd || initialCwd;
      if (externalLs) {
        const external = await lsBackend(
          {
            config: toolsConfig,
            binaries: searchBinaries,
            cwd: baseCwd,
            resolveRoot: async (path) =>
              await resolveRead(path !== undefined && path !== "" ? resolve(baseCwd, path) : resolve(baseCwd)),
            run: runSearch,
          },
          params,
          signal,
        );
        if (external !== null) return external;
      }
      if (!filesGuarded()) {
        return makeLsDef(baseCwd).execute(toolCallId, params, signal, onUpdate, ctx);
      }
      // Pass the spelling through: pi 1.11 retries Unicode-space/macOS
      // variants, and the custom operations enforce the policy per probe.
      return makeLsDef(baseCwd).execute(toolCallId, params, signal, onUpdate, ctx);
    },
  });

  const makeFindDef = (cwd: string) => createFindToolDefinition(cwd);
  const findDef = makeFindDef(initialCwd);
  pi.registerTool({
    ...findDef,
    async execute(toolCallId, params, signal, onUpdate, ctx) {
      await ensurePolicyFor(ctx);
      const baseCwd = ctx.cwd || initialCwd;
      if (externalFind) {
        const external = await findBackend(
          {
            config: toolsConfig,
            binaries: searchBinaries,
            cwd: baseCwd,
            resolveRoot: async (path) =>
              await resolveRead(path !== undefined && path !== "" ? resolve(baseCwd, path) : resolve(baseCwd)),
            run: runSearch,
          },
          params,
          signal,
        );
        if (external !== null) return external;
      }
      if (!filesGuarded()) {
        return makeFindDef(baseCwd).execute(toolCallId, params, signal, onUpdate, ctx);
      }
      const raw =
        typeof params.path === "string" && params.path !== "" ? resolve(baseCwd, params.path) : resolve(baseCwd);
      return makeFindDef(baseCwd).execute(
        toolCallId,
        { ...params, path: await resolveRead(raw) },
        signal,
        onUpdate,
        ctx,
      );
    },
  });

  // Custom `isDirectory` is pi 1.11's path probe: it must reject missing paths
  // with ENOENT so the tool retries other spellings, and it resolves through
  // the policy first so ripgrep never searches outside the granted roots.
  const makeGrepDef = (cwd: string) =>
    createGrepToolDefinition(cwd, {
      operations: {
        isDirectory: async (absolutePath) => {
          if (!filesGuarded()) return (await fsStat(absolutePath)).isDirectory();
          return (await fsStat(await resolveRead(absolutePath))).isDirectory();
        },
      },
    });
  const grepDef = makeGrepDef(initialCwd);
  pi.registerTool({
    ...grepDef,
    async execute(toolCallId, params, signal, onUpdate, ctx) {
      await ensurePolicyFor(ctx);
      const baseCwd = ctx.cwd || initialCwd;
      if (externalGrep) {
        const external = await grepBackend(
          {
            config: toolsConfig,
            binaries: searchBinaries,
            cwd: baseCwd,
            resolveRoot: async (path) =>
              await resolveRead(path !== undefined && path !== "" ? resolve(baseCwd, path) : resolve(baseCwd)),
            run: runSearch,
          },
          params,
          signal,
        );
        if (external !== null) return external;
      }
      if (!filesGuarded()) {
        return makeGrepDef(baseCwd).execute(toolCallId, params, signal, onUpdate, ctx);
      }
      // Keep the written spelling so the built-in tool can try its variants;
      // `isDirectory` enforces the policy for every probe.
      return makeGrepDef(baseCwd).execute(toolCallId, params, signal, onUpdate, ctx);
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
      const baseCwd = ctx.cwd || initialCwd;
      // OSC 133 is emitted to the terminal only; the returned result is passed
      // through untouched so the markers never reach the model's tool text.
      const writer = createVtWriter({ caps: vtCaps(), write: (sequence) => process.stdout.write(sequence) });
      const exitCodeOf = (result: { details?: unknown }): number | undefined => {
        const details = result.details;
        if (typeof details !== "object" || details === null) return undefined;
        const code = (details as Record<string, unknown>)["exitCode"];
        return typeof code === "number" ? code : undefined;
      };
      return withCommandMarkers(
        writer,
        async () => {
          // Re-read config on each bash call so sandbox.json edits (including
          // `enabled`/`bash.enabled`) apply without a full /reload. Refreshing
          // here, before the fallback check, keeps the decision and the actual
          // execution on the same config.
          await refreshRuntime(ctx);
          if (!sandboxEnabled() || !config.bash.enabled) {
            return createBashToolDefinition(baseCwd).execute(toolCallId, params, signal, onUpdate, ctx);
          }
          await ensurePolicyFor(ctx);
          return makeSandboxBashDef(baseCwd).execute(toolCallId, params, signal, onUpdate, ctx);
        },
        exitCodeOf,
      );
    },
  });

  // PowerShell tool override (Windows only). pi ships the tool; without this
  // wrapper it would run commands with the host environment and no permission
  // guard. bash stays for POSIX scripts and `!` commands.
  if (platform.isWindows) {
    const makeSandboxPowerShellDef = (cwd: string) =>
      createPowerShellToolDefinition(cwd, {
        operations: {
          exec: (command, cwd, options) => execSandboxShell(command, cwd, options, "powershell"),
        },
      });
    const powershellDef = makeSandboxPowerShellDef(initialCwd);
    pi.registerTool({
      ...powershellDef,
      async execute(toolCallId, params, signal, onUpdate, ctx) {
        const baseCwd = ctx.cwd || initialCwd;
        await refreshRuntime(ctx);
        if (!sandboxEnabled() || !config.bash.enabled) {
          return createPowerShellToolDefinition(baseCwd).execute(toolCallId, params, signal, onUpdate, ctx);
        }
        await ensurePolicyFor(ctx);
        return makeSandboxPowerShellDef(baseCwd).execute(toolCallId, params, signal, onUpdate, ctx);
      },
    });
  }

  // `!` commands should use the same sandbox.
  pi.on("user_bash", async (_event, ctx) => {
    await refreshRuntime(ctx);
    if (!sandboxEnabled() || !config.bash.enabled) return;
    await ensurePolicyFor(ctx);
    return {
      operations: {
        exec: (command, cwd, options) => execSandboxBash(command, cwd, options),
      },
    };
  });

  // Folder trust runs through pi's project-trust prompt when pi has one, so the
  // user answers a single "Do you trust this folder?" question.
  pi.on("project_trust", async (event, ctx) => {
    // project_trust fires before session_start, so load the real config first.
    const loaded = loadSandboxConfigResult(agentDir);
    config = loaded.config;
    configError = loaded.error;
    if (!sandboxEnabled() || !config.permissions.enabled) return { trusted: "undecided" as const };
    if (config.permissions.trustPrompt === "never") return { trusted: "undecided" as const };
    if (ctx.mode !== "tui" || !ctx.hasUI) return { trusted: "undecided" as const };
    permissions ??= buildStore();
    const targetReal = await realpath(resolve(event.cwd)).catch(() => resolve(event.cwd));
    if (permissions.isTrustedFolder(targetReal)) return { trusted: "undecided" as const };
    const timeout = config.permissions.promptTimeoutMs;
    const homeWarning = samePath(targetReal, platform.home, platform)
      ? "\n\nThis is your home directory: the agent will be able to read and write all of your personal files."
      : "";
    const choice = await ctx.ui.select(
      `Do you trust this folder?\n${targetReal}\n\nTrusting it grants the sandbox access to this folder and lets pi load project resources.${homeWarning}`,
      [
        "Trust (read & write) for this session",
        "Trust and remember (read & write)",
        "Trust (read only) for this session",
        "Do not trust",
      ],
      { blockedKind: "permission", ...(timeout > 0 ? { timeout } : {}) },
    );
    if (choice === "Trust (read & write) for this session" || choice === "Trust (read only) for this session") {
      const granted = permissions.trustFolder(
        targetReal,
        choice.includes("read only") ? "read" : "write",
        "session",
        "prompt",
      );
      trustResolvedFor = targetReal;
      return { trusted: granted !== undefined ? ("yes" as const) : ("no" as const) };
    }
    if (choice === "Trust and remember (read & write)") {
      const granted = permissions.trustFolder(targetReal, "write", "always", "prompt");
      trustResolvedFor = targetReal;
      if (granted === undefined) return { trusted: "no" as const };
      await persistState();
      return { trusted: "yes" as const, remember: true };
    }
    // The user answered the trust question; do not ask again through pi's own
    // prompt. Project resources stay unloaded for this session.
    trustResolvedFor = targetReal;
    return { trusted: "no" as const };
  });

  pi.on("session_start", async (_event, ctx) => {
    await refreshRuntime(ctx);
    await ensurePolicyFor(ctx);
  });

  pi.on("session_tree", async (_event, ctx) => {
    await refreshRuntime(ctx);
    await ensurePolicyFor(ctx);
  });

  pi.on("session_shutdown", async (event) => {
    setActiveSandboxRuntime(undefined);
    // Session-scoped toolchain caches live in <tmpdir>/pi/sandbox-<pid>-*; only
    // a real quit removes them (reload/new/resume keep the same process and
    // the same home). `process.once("exit")` in shared/sandbox.ts is the
    // backstop for exits that skip this handler.
    if (event.reason === "quit") removeSessionSandboxHome();
    await shutdownNetworkProxy();
  });

  const parseModeAndPath = (args: string): { mode: AccessMode; scope: GrantScope; rest: string } => {
    let rest = args.trim();
    let mode: AccessMode = "read";
    let scope: GrantScope = "session";
    if (rest.startsWith("--write")) {
      mode = "write";
      rest = rest.slice("--write".length).trim();
    }
    if (rest.startsWith("--always")) {
      scope = "always";
      rest = rest.slice("--always".length).trim();
    }
    return { mode, scope, rest };
  };

  const canonicalTarget = async (raw: string): Promise<string> => {
    const absolute = toAbsolutePath(raw, platform, workspaceReal);
    return await realpath(absolute).catch(() => absolute);
  };

  const formatStatus = async (): Promise<string> => {
    const store = permissions;
    const systemdOk = await systemdUserScopeAvailable();
    const backend: SandboxBackend = platform.isLinux
      ? "bwrap"
      : platform.isMacOS
        ? "seatbelt"
        : config.windows.backend === "wsl"
          ? "wsl"
          : "windows";
    const backendName =
      backend === "bwrap"
        ? `bubblewrap${systemdOk && config.process.backend !== "direct" ? " + systemd user scope" : ""}`
        : backend === "seatbelt"
          ? "seatbelt (sandbox-exec)"
          : backend === "wsl"
            ? "WSL delegation"
            : "Windows policy (advisory)";
    const plan = runtime !== undefined ? sandboxToolchainPlan(agentDir, runtime) : undefined;
    const stateHome = sandboxStateHome(agentDir, config, platform);
    const homeMode = config.toolchains.home;
    const homeLabel =
      stateHome !== undefined
        ? `${stateHome} (${homeMode})`
        : homeMode === "off"
          ? "private tmpfs per command"
          : `${homeMode} (not created yet)`;
    const detected = plan?.detected ?? [];
    const lines = [
      `Sandbox: ${sandboxEnabled() ? "enabled" : "disabled"}${sessionDisabled ? " (session override: /sandbox off)" : ""} on ${platform.os} (${platform.arch})`,
      `backend: ${backendName}`,
      `shell: ${runtime?.capabilities.shell !== undefined ? `${runtime.capabilities.shell.family} (${runtime.capabilities.shell.path})` : "(not found)"}`,
      `bash: ${config.bash.enabled ? `enabled, network=${config.network.mode}` : "disabled"}`,
      `workspace: ${workspaceReal}`,
      `trusted: ${store?.isTrustedFolder(workspaceReal) === true ? "yes" : "no"}`,
      `permissions: ${config.permissions.enabled ? `${String(store?.grants().length ?? 0)} grant(s), prompt=${config.permissions.trustPrompt}` : "disabled"}`,
      `files: ${config.files.enabled ? "deny-by-default" : "disabled"}`,
      `toolchains: ${
        config.toolchains.enabled
          ? `host passthrough (${String(plan?.mounts.length ?? 0)} read-only mount(s)${
              detected.length > 0 ? `: ${detected.join(", ")}` : ""
            })`
          : "disabled"
      }`,
      `home: ${homeLabel}`,
      `config: ${sandboxConfigPath(agentDir)}`,
      ...(configError ? [`config error: ${configError}`] : []),
    ];
    if (platform.isWindows) {
      lines.push(
        `windows: ${runtime?.capabilities.wsl !== undefined ? "wsl.exe found" : "no wsl.exe"}`,
        'note: native Windows has no filesystem sandbox; use windows.backend "wsl" for a real boundary',
      );
    }
    if (platform.isMacOS) lines.push(`sandbox-exec: ${runtime?.capabilities.sandboxExec ?? "(not found)"}`);
    if (platform.isLinux) lines.push(`bwrap: ${runtime?.capabilities.bwrap ?? "(not found)"}`);
    return lines.join("\n");
  };

  pi.registerCommand("sandbox", {
    description: "Tool sandbox status and toggle: /sandbox [status|on|off|toggle|reload]",
    handler: async (args, ctx) => {
      const action = args.trim().toLowerCase();
      if (action === "off" || action === "disable") {
        sessionDisabled = true;
        ctx.ui.notify(
          "Sandbox disabled for this session: bash, git/gh, checks, search and LSP run with the host " +
            "environment, and the file-tool guard is off. /sandbox on to restore.",
          "warning",
        );
        return;
      }
      if (action === "on" || action === "enable") {
        sessionDisabled = false;
        ctx.ui.notify("Sandbox enabled for this session.", "info");
        return;
      }
      if (action === "toggle") {
        sessionDisabled = !sessionDisabled;
        ctx.ui.notify(
          sessionDisabled
            ? "Sandbox disabled for this session (unsandboxed host environment). /sandbox on to restore."
            : "Sandbox enabled for this session.",
          sessionDisabled ? "warning" : "info",
        );
        return;
      }
      if (action === "reload") {
        await refreshRuntime(ctx);
        ctx.ui.notify("Sandbox config reloaded.", "info");
        return;
      }
      if (action !== "" && action !== "status") {
        ctx.ui.notify("Usage: /sandbox [status|on|off|toggle|reload]", "warning");
        return;
      }
      ctx.ui.notify(await formatStatus(), "info");
    },
  });

  pi.registerCommand("permissions", {
    description: "Manage path permissions: /permissions [list|allow|revoke|remember|trust|reset]",
    handler: async (args, ctx) => {
      await ensurePolicyFor(ctx);
      const store = permissions;
      if (store === undefined) {
        ctx.ui.notify("Permissions are not initialized yet.", "warning");
        return;
      }
      const [command = "list", ...rest] = args.trim().split(/\s+/);
      const remainder = args.trim().slice(command.length).trim();
      switch (command) {
        case "":
        case "list":
        case "status": {
          const folders = store
            .folders()
            .map((folder) => `folder ${folder.access.padEnd(5)} ${folder.path} (${folder.source})`);
          const grants = store.grants().map(describeGrant);
          ctx.ui.notify(
            [
              `trusted folders: ${String(store.folders().length)}`,
              ...folders,
              `grants: ${String(grants.length)}`,
              ...grants,
              `protected: ${platform.isWindows ? "credentials, SSH keys, cloud config" : "credentials, SSH keys"}`,
              "usage: /permissions allow [--write] [--always] <path> | revoke <path> | remember <path> | trust [--always] [--read] | reset",
            ].join("\n"),
            "info",
          );
          return;
        }
        case "trust": {
          const readOnly = rest.includes("--read");
          const always = rest.includes("--always");
          await trustFolder(readOnly ? "read" : "write", always ? "always" : "session", "config");
          ctx.ui.notify(
            `Trusted ${workspaceReal} (${readOnly ? "read" : "read & write"}, ${always ? "remembered" : "this session"}).`,
            "info",
          );
          return;
        }
        case "allow": {
          const { mode, scope, rest: target } = parseModeAndPath(remainder);
          if (target === "") {
            ctx.ui.notify("Usage: /permissions allow [--write] [--always] <path>", "warning");
            return;
          }
          const absolute = await canonicalTarget(target);
          if (store.isProtected(absolute)) {
            ctx.ui.notify(`Refusing: ${absolute} is a protected credential path.`, "warning");
            return;
          }
          if (store.isForbidden(absolute)) {
            ctx.ui.notify(`Refusing: ${absolute} is too broad (root, home, or drive root).`, "warning");
            return;
          }
          const grant = store.grant(absolute, mode, scope, "cli");
          if (grant === undefined) {
            ctx.ui.notify("Could not add the grant (limit reached or path refused).", "warning");
            return;
          }
          await persistState();
          ctx.ui.notify(`Granted ${mode} (${scope}) on ${absolute}.`, "info");
          return;
        }
        case "remember": {
          const target = await canonicalTarget(remainder);
          if (!store.remember(target)) {
            ctx.ui.notify(`No session grant for ${target}.`, "warning");
            return;
          }
          await persistState();
          ctx.ui.notify(`Remembered ${target}.`, "info");
          return;
        }
        case "revoke":
        case "deny": {
          const target = await canonicalTarget(remainder);
          if (!store.revoke(target)) {
            ctx.ui.notify(`No grant matches ${target}.`, "warning");
            return;
          }
          await persistState();
          await rebuildPolicy(workspaceRoot);
          ctx.ui.notify(`Revoked access for ${target}.`, "info");
          return;
        }
        case "reset": {
          store.clearSession();
          trustResolvedFor = undefined;
          await rebuildPolicy(workspaceRoot);
          ctx.ui.notify("Cleared session grants and folder trust.", "info");
          return;
        }
        default:
          ctx.ui.notify("Usage: /permissions [list|allow|revoke|remember|trust|reset]", "warning");
      }
    },
  });
}
