// client.ts — minimal, robust LSP JSON-RPC client over stdio.
import type { ChildProcess } from "node:child_process";
import { readFile } from "node:fs/promises";
import type { LspServerConfig } from "./config.ts";
import { formatDiagnostics, type DiagnosticLike } from "./format.ts";
import { encodeLspMessage, LspMessageParser } from "./protocol.ts";
import { isLspTextEdit, pathToUri, type LspPosition, type LspRange, type LspTextEdit } from "./text.ts";

export interface LspProcessHandle {
  child: ChildProcess;
  kill: (graceMs?: number) => void;
}

export interface LspClientOptions {
  server: LspServerConfig;
  root: string;
  timeoutSec: number;
  spawnProcess: () => Promise<LspProcessHandle>;
  onLog?: (line: string) => void;
}

export interface LspLocation {
  uri: string;
  range: LspRange;
}

interface PendingRequest {
  method: string;
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
  timer?: ReturnType<typeof setTimeout>;
  cleanup?: () => void;
}

interface OpenDocument {
  version: number;
  text: string;
  languageId: string;
}

export class LspClient {
  readonly server: LspServerConfig;
  readonly root: string;
  readonly rootUri: string;
  private readonly timeoutSec: number;
  private readonly spawnProcess: () => Promise<LspProcessHandle>;
  private readonly onLog?: ((line: string) => void) | undefined;
  private readonly parser = new LspMessageParser();
  private readonly pending = new Map<number, PendingRequest>();
  private readonly diagnostics = new Map<string, DiagnosticLike[]>();
  private readonly diagnosticWaiters = new Map<string, Set<() => void>>();
  private readonly documents = new Map<string, OpenDocument>();
  private nextId = 1;
  private processHandle?: LspProcessHandle | undefined;
  private child?: ChildProcess;
  private exited = false;
  private started = false;
  private startPromise?: Promise<void> | undefined;
  private stderrTail = "";
  private serverCapabilities: Record<string, unknown> = {};
  private serverInfo: { name?: string; version?: string } | undefined;

  constructor(options: LspClientOptions) {
    this.server = options.server;
    this.root = options.root;
    this.rootUri = pathToUri(options.root);
    this.timeoutSec = options.timeoutSec;
    this.spawnProcess = options.spawnProcess;
    this.onLog = options.onLog;
  }

  get isRunning(): boolean {
    return this.started && !this.exited;
  }

  get capabilities(): Record<string, unknown> {
    return this.serverCapabilities;
  }

  get info(): { name?: string; version?: string } | undefined {
    return this.serverInfo;
  }

  get stderr(): string {
    return this.stderrTail;
  }

  async start(signal?: AbortSignal): Promise<void> {
    if (this.startPromise) { await this.startPromise; return; }
    this.startPromise = this.doStart(signal);
    try {
      await this.startPromise;
    } catch (err) {
      this.startPromise = undefined;
      throw err;
    }
  }

  private async doStart(signal?: AbortSignal): Promise<void> {
    const handle = await this.spawnProcess();
    this.processHandle = handle;
    this.child = handle.child;
    this.child.stdout?.on("data", (chunk: Buffer) => { this.onStdout(chunk); });
    this.child.stderr?.on("data", (chunk: Buffer) => {
      const text = chunk.toString("utf8");
      this.stderrTail = (this.stderrTail + text).slice(-8192);
      for (const line of text.split(/\r?\n/)) {
        if (line.trim()) this.onLog?.(`[${this.server.id}] ${line}`);
      }
    });
    this.child.once("error", (err) => { this.onExit(`process error: ${err.message}`); });
    this.child.once("exit", (code, exitSignal) => { this.onExit(`exited (${code ?? exitSignal ?? "unknown"})`); },
    );

    const rootUri = this.rootUri;
    const initializeParams = {
      processId: process.pid,
      clientInfo: { name: "pi-lsp", version: "1.0.0" },
      rootPath: this.root,
      rootUri,
      workspaceFolders: [{ uri: rootUri, name: this.root.split("/").pop() || "workspace" }],
      capabilities: {
        workspace: {
          workspaceFolders: true,
          configuration: false,
          didChangeConfiguration: { dynamicRegistration: false },
          symbol: { symbolKind: { valueSet: Array.from({ length: 26 }, (_, i) => i + 1) } },
        },
        textDocument: {
          synchronization: { dynamicRegistration: false, willSave: false, didSave: false },
          publishDiagnostics: { relatedInformation: true, versionSupport: false },
          hover: { contentFormat: ["markdown", "plaintext"] },
          definition: { linkSupport: true },
          references: {},
          documentSymbol: { hierarchicalDocumentSymbolSupport: true },
          rename: { prepareSupport: false },
          codeAction: {
            codeActionLiteralSupport: {
              codeActionKind: { valueSet: ["quickfix", "refactor", "source", "source.organizeImports"] },
            },
            isPreferredSupport: true,
            dataSupport: true,
          },
          formatting: {},
          completion: { completionItem: { snippetSupport: false } },
          inlayHint: { dynamicRegistration: false },
          signatureHelp: {
            dynamicRegistration: false,
            signatureInformation: {
              documentationFormat: ["markdown", "plaintext"],
              parameterInformation: { labelOffsetSupport: true },
            },
            contextSupport: true,
          },
        },
      },
      ...(this.server.initializationOptions ? { initializationOptions: this.server.initializationOptions } : {}),
    };

    const result = (await this.request("initialize", initializeParams, 30000, signal)) as {
      capabilities?: Record<string, unknown>;
      serverInfo?: { name?: string; version?: string };
    } | null;
    if (this.exited) throw new Error(`LSP server ${this.server.id} exited during initialize.`);
    this.serverCapabilities = result?.capabilities ?? {};
    this.serverInfo = result?.serverInfo;
    this.notify("initialized", {});
    this.started = true;
  }

  private onExit(reason: string): void {
    if (this.exited) return;
    this.exited = true;
    const error = new Error(
      `LSP server ${this.server.id} ${reason}${this.stderrTail.trim() ? `: ${this.stderrTail.trim().slice(-500)}` : ""}`,
    );
    for (const [id, pending] of this.pending) {
      if (pending.timer) clearTimeout(pending.timer);
      pending.cleanup?.();
      pending.reject(error);
      this.pending.delete(id);
    }
    for (const waiters of this.diagnosticWaiters.values()) {
      for (const wake of waiters) wake();
    }
    this.diagnosticWaiters.clear();
  }

  private onStdout(chunk: Buffer): void {
    let messages: unknown[];
    try {
      messages = this.parser.push(chunk);
    } catch (err) {
      this.onLog?.(`[${this.server.id}] protocol error: ${err instanceof Error ? err.message : String(err)}`);
      this.processHandle?.kill();
      this.onExit("protocol error");
      return;
    }
    for (const message of messages) this.handleMessage(message);
  }

  private handleMessage(raw: unknown): void {
    if (!raw || typeof raw !== "object") return;
    const msg = raw as Record<string, unknown>;
    const hasId = Object.prototype.hasOwnProperty.call(msg, "id") && msg["id"] !== null && msg["id"] !== undefined;
    if (hasId && typeof msg["method"] !== "string") {
      // Response to a client request.
      const id = Number(msg["id"]);
      const pending = this.pending.get(id);
      if (!pending) return;
      this.pending.delete(id);
      if (pending.timer) clearTimeout(pending.timer);
      pending.cleanup?.();
      if (msg["error"]) {
        const errObj = msg["error"] as { message?: string; code?: number };
        pending.reject(new Error(`LSP ${pending.method} failed${errObj.code !== undefined ? ` (${errObj.code})` : ""}: ${errObj.message ?? "unknown error"}`));
      } else {
        pending.resolve(msg["result"]);
      }
      return;
    }
    if (typeof msg["method"] !== "string") return;
    if (hasId) {
      // Server -> client request. Answer defensively; we do not implement guest requests.
      const id = msg["id"] as string | number;
      if (msg["method"] === "workspace/configuration") {
        const items = ((msg["params"] as { items?: unknown[] } | undefined)?.items ?? []);
        this.sendRaw({ jsonrpc: "2.0", id, result: items.map(() => null) });
        return;
      }
      if (msg["method"] === "workspace/workspaceFolders") {
        this.sendRaw({
          jsonrpc: "2.0",
          id,
          result: [{ uri: this.rootUri, name: this.root.split("/").pop() || "workspace" }],
        });
        return;
      }
      if (msg["method"] === "workspace/applyEdit") {
        this.sendRaw({
          jsonrpc: "2.0",
          id,
          result: { applied: false, failureReason: "Edits are applied by pi-lsp tools after validation." },
        });
        return;
      }
      if (msg["method"] === "window/showMessageRequest") {
        this.sendRaw({ jsonrpc: "2.0", id, result: null });
        return;
      }
      this.sendRaw({ jsonrpc: "2.0", id, result: null });
      return;
    }
    this.handleNotification(msg["method"], msg["params"]);
  }

  private handleNotification(method: string, params: unknown): void {
    if (method === "textDocument/publishDiagnostics") {
      const p = (params ?? {}) as { uri?: string; diagnostics?: unknown[] };
      if (typeof p.uri !== "string") return;
      const normalized: DiagnosticLike[] = [];
      for (const raw of p.diagnostics ?? []) {
        if (!raw || typeof raw !== "object") continue;
        const d = raw as Record<string, unknown>;
        const range = d["range"] as Partial<LspRange> | null | undefined;
        if (!range?.start || !range.end || typeof d["message"] !== "string") continue;
        normalized.push({
          uri: p.uri,
          range: { start: range.start, end: range.end },
          severity: typeof d["severity"] === "number" ? d["severity"] : 1,
          code: typeof d["code"] === "string" || typeof d["code"] === "number" ? d["code"] : undefined,
          source: typeof d["source"] === "string" ? d["source"] : undefined,
          message: d["message"],
        });
      }
      this.diagnostics.set(p.uri, normalized);
      const waiters = this.diagnosticWaiters.get(p.uri);
      if (waiters) {
        for (const wake of waiters) wake();
      }
      return;
    }
    if (method === "window/showMessage") {
      const p = (params ?? {}) as { message?: string };
      if (p.message) this.onLog?.(`[${this.server.id}] ${p.message}`);
      return;
    }
    if (method === "window/logMessage") {
      const p = (params ?? {}) as { message?: string };
      if (p.message) this.onLog?.(`[${this.server.id}] ${p.message}`);
    }
  }

  private sendRaw(message: unknown): void {
    if (!this.child?.stdin || this.child.stdin.destroyed) return;
    try {
      this.child.stdin.write(encodeLspMessage(message));
    } catch (err) {
      this.onLog?.(`[${this.server.id}] write failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  notify(method: string, params?: unknown): void {
    this.sendRaw({ jsonrpc: "2.0", method, ...(params !== undefined ? { params } : {}) });
  }

  request(method: string, params: unknown, timeoutMs?: number, signal?: AbortSignal): Promise<unknown> {
    if (this.exited) return Promise.reject(new Error(`LSP server ${this.server.id} is not running.`));
    if (signal?.aborted) return Promise.reject(new Error("aborted"));
    const id = this.nextId++;
    const effectiveTimeout = timeoutMs ?? this.timeoutSec * 1000;
    return new Promise<unknown>((resolve, reject) => {
      const entry: PendingRequest = { method, resolve, reject };
      if (Number.isFinite(effectiveTimeout) && effectiveTimeout > 0) {
        entry.timer = setTimeout(() => {
          if (!this.pending.has(id)) return;
          this.pending.delete(id);
          entry.cleanup?.();
          reject(new Error(`LSP ${method} timed out after ${Math.round(effectiveTimeout / 1000)}s (server ${this.server.id})`));
        }, effectiveTimeout);
      }
      if (signal) {
        const onAbort = () => {
          if (!this.pending.has(id)) return;
          this.pending.delete(id);
          if (entry.timer) clearTimeout(entry.timer);
          entry.cleanup?.();
          reject(new Error("aborted"));
        };
        signal.addEventListener("abort", onAbort, { once: true });
        entry.cleanup = () => { signal.removeEventListener("abort", onAbort); };
      }
      this.pending.set(id, entry);
      this.sendRaw({ jsonrpc: "2.0", id, method, params });
    });
  }

  async getDiagnosticsForFile(
    path: string,
    text: string,
    languageId: string,
    waitMs: number,
    signal?: AbortSignal,
  ): Promise<DiagnosticLike[]> {
    const uri = pathToUri(path);
    const previous = this.diagnostics.get(uri);
    const changed = this.openDocument(path, text, languageId);
    if (changed) {
      // The document changed: wait for a fresh publishDiagnostics, falling back
      // to the last known result if the server never republishes.
      this.diagnostics.delete(uri);
      await this.waitForDiagnostics(uri, waitMs, signal);
      const fresh = this.diagnostics.get(uri);
      return [...(fresh ?? previous ?? [])];
    }
    if (!previous) {
      await this.waitForDiagnostics(uri, waitMs, signal);
    }
    return [...(this.diagnostics.get(uri) ?? previous ?? [])];
  }

  private waitForDiagnostics(uri: string, waitMs: number, signal?: AbortSignal): Promise<void> {
    if (waitMs <= 0) return Promise.resolve();
    if (signal?.aborted) return Promise.resolve();
    return new Promise<void>((resolve) => {
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        const set = this.diagnosticWaiters.get(uri);
        set?.delete(finish);
        if (set?.size === 0) this.diagnosticWaiters.delete(uri);
        signal?.removeEventListener("abort", finish);
        resolve();
      };
      const timer = setTimeout(finish, waitMs);
      let set = this.diagnosticWaiters.get(uri);
      if (!set) {
        set = new Set();
        this.diagnosticWaiters.set(uri, set);
      }
      set.add(finish);
      signal?.addEventListener("abort", finish, { once: true });
    });
  }

  /** Returns true when the document was opened or its content changed. */
  openDocument(path: string, text: string, languageId: string): boolean {
    const uri = pathToUri(path);
    const existing = this.documents.get(uri);
    if (existing) {
      if (existing.text === text && existing.languageId === languageId) return false;
      existing.version += 1;
      existing.text = text;
      existing.languageId = languageId;
      this.notify("textDocument/didChange", {
        textDocument: { uri, version: existing.version },
        contentChanges: [{ text }],
      });
      return true;
    }
    const doc: OpenDocument = { version: 1, text, languageId };
    this.documents.set(uri, doc);
    this.notify("textDocument/didOpen", {
      textDocument: { uri, languageId, version: doc.version, text },
    });
    return true;
  }

  async syncFile(path: string, languageId: string): Promise<string> {
    const text = await readFile(path, "utf8");
    this.openDocument(path, text, languageId);
    return text;
  }

  closeDocument(uri: string): void {
    if (!this.documents.has(uri)) return;
    this.documents.delete(uri);
    this.notify("textDocument/didClose", { textDocument: { uri } });
  }

  cachedDiagnostics(uri?: string): DiagnosticLike[] {
    if (uri) return [...(this.diagnostics.get(uri) ?? [])];
    return [...this.diagnostics.values()].flat();
  }

  async definition(path: string, position: LspPosition, languageId: string, signal?: AbortSignal): Promise<LspLocation[]> {
    const text = await this.syncFile(path, languageId);
    const result = await this.request(
      "textDocument/definition",
      { textDocument: { uri: pathToUri(path) }, position },
      undefined,
      signal,
    );
    return normalizeLocations(result, path, text);
  }

  async references(
    path: string,
    position: LspPosition,
    languageId: string,
    includeDeclaration = true,
    signal?: AbortSignal,
  ): Promise<LspLocation[]> {
    const text = await this.syncFile(path, languageId);
    const result = await this.request(
      "textDocument/references",
      { textDocument: { uri: pathToUri(path) }, position, context: { includeDeclaration } },
      undefined,
      signal,
    );
    return normalizeLocations(result, path, text);
  }

  async hover(path: string, position: LspPosition, languageId: string, signal?: AbortSignal): Promise<unknown> {
    await this.syncFile(path, languageId);
    return await this.request("textDocument/hover", { textDocument: { uri: pathToUri(path) }, position }, undefined, signal);
  }

  async documentSymbols(path: string, languageId: string, signal?: AbortSignal): Promise<unknown> {
    await this.syncFile(path, languageId);
    return await this.request("textDocument/documentSymbol", { textDocument: { uri: pathToUri(path) } }, undefined, signal);
  }

  async inlayHints(
    path: string,
    range: LspRange,
    languageId: string,
    signal?: AbortSignal,
  ): Promise<unknown> {
    await this.syncFile(path, languageId);
    return await this.request(
      "textDocument/inlayHint",
      { textDocument: { uri: pathToUri(path) }, range },
      8000,
      signal,
    );
  }

  async signatureHelp(
    path: string,
    position: LspPosition,
    languageId: string,
    signal?: AbortSignal,
  ): Promise<unknown> {
    await this.syncFile(path, languageId);
    return await this.request(
      "textDocument/signatureHelp",
      { textDocument: { uri: pathToUri(path) }, position, context: { triggerKind: 1 } },
      8000,
      signal,
    );
  }

  async workspaceSymbols(query: string, signal?: AbortSignal): Promise<unknown> {
    return await this.request("workspace/symbol", { query }, undefined, signal);
  }

  async rename(
    path: string,
    position: LspPosition,
    newName: string,
    languageId: string,
    signal?: AbortSignal,
  ): Promise<unknown> {
    await this.syncFile(path, languageId);
    return await this.request(
      "textDocument/rename",
      { textDocument: { uri: pathToUri(path) }, position, newName },
      undefined,
      signal,
    );
  }

  async codeActions(
    path: string,
    range: LspRange,
    languageId: string,
    diagnostics: DiagnosticLike[],
    signal?: AbortSignal,
  ): Promise<unknown> {
    await this.syncFile(path, languageId);
    return await this.request(
      "textDocument/codeAction",
      {
        textDocument: { uri: pathToUri(path) },
        range,
        context: { diagnostics, triggerKind: 1 },
      },
      8000,
      signal,
    );
  }

  async formatting(
    path: string,
    languageId: string,
    tabSize = 2,
    insertSpaces = true,
    signal?: AbortSignal,
  ): Promise<LspTextEdit[]> {
    await this.syncFile(path, languageId);
    const result = await this.request(
      "textDocument/formatting",
      {
        textDocument: { uri: pathToUri(path) },
        options: { tabSize, insertSpaces },
      },
      undefined,
      signal,
    );
    if (!Array.isArray(result)) return [];
    return result
      .filter(isLspTextEdit)
      .map((e) => ({ range: e.range, newText: e.newText }));
  }

  async completion(
    path: string,
    position: LspPosition,
    languageId: string,
    signal?: AbortSignal,
  ): Promise<unknown> {
    await this.syncFile(path, languageId);
    return await this.request(
      "textDocument/completion",
      { textDocument: { uri: pathToUri(path) }, position, context: { triggerKind: 1 } },
      8000,
      signal,
    );
  }

  diagnosticsSummary(): string {
    const all = this.cachedDiagnostics();
    return formatDiagnostics(all, 100);
  }

  private waitForProcessExit(ms: number): Promise<boolean> {
    const child = this.child;
    if (child?.exitCode !== null || child.signalCode !== null) return Promise.resolve(true);
    return new Promise<boolean>((resolve) => {
      let done = false;
      const finish = (value: boolean) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        child.removeListener("exit", onExitEvent);
        resolve(value);
      };
      const onExitEvent = () => { finish(true); };
      const timer = setTimeout(() => { finish(false); }, Math.max(0, ms));
      child.once("exit", onExitEvent);
    });
  }

  async shutdown(): Promise<void> {
    if (!this.started && !this.processHandle) return;
    const wasRunning = !this.exited;
    this.started = false;
    if (wasRunning) {
      try {
        await this.request("shutdown", null, 1000);
      } catch {
        // Server may already be gone or unresponsive.
      }
      try {
        this.notify("exit", null);
      } catch {
        // ignore
      }
    }
    try {
      this.child?.stdin?.end();
    } catch {
      // ignore
    }
    const handle = this.processHandle;
    this.onExit("shutdown");
    this.processHandle = undefined;
    if (handle) {
      // Give the server a brief chance to exit after the LSP exit notification,
      // then terminate gracefully (SIGTERM -> grace -> SIGKILL).
      const exited = await this.waitForProcessExit(300);
      if (!exited) {
        try {
          handle.kill(250);
        } catch {
          // ignore
        }
        await this.waitForProcessExit(600);
      }
    }
  }
}

function normalizeLocations(result: unknown, fallbackPath: string, _text: string): LspLocation[] {
  if (!result) return [];
  const raw = Array.isArray(result) ? result : [result];
  const out: LspLocation[] = [];
  for (const entry of raw) {
    if (!entry || typeof entry !== "object") continue;
    const e = entry as Record<string, unknown>;
    if (typeof e["uri"] === "string" && e["range"] && typeof e["range"] === "object") {
      out.push({ uri: e["uri"], range: e["range"] as LspRange });
    } else if (e["targetUri"] && typeof e["targetUri"] === "string" && typeof e["targetRange"] === "object") {
      const range =
        e["targetSelectionRange"] && typeof e["targetSelectionRange"] === "object"
          ? (e["targetSelectionRange"] as LspRange)
          : (e["targetRange"] as LspRange);
      out.push({ uri: e["targetUri"], range });
    } else if (e["target"] && typeof e["target"] === "object") {
      const target = e["target"] as Record<string, unknown>;
      if (typeof target["uri"] === "string" && target["range"] && typeof target["range"] === "object") {
        out.push({ uri: target["uri"], range: target["range"] as LspRange });
      }
    }
  }
  if (out.length === 0 && fallbackPath) return [];
  return out;
}
