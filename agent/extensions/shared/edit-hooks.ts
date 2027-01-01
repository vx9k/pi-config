// edit-hooks.ts — process-wide hook that lets the strict-edit extension take
// over the sandboxed `edit` tool without bypassing its path policy.
//
// Extensions load in discovery order and the first registration of a tool name
// wins; replacing `edit` directly could therefore be ignored (or could bypass
// sandbox path checks if it won). Instead the sandbox's edit tool consults this
// hook and supplies I/O operations that already resolve sandbox permissions.
// With no hook the built-in edit behaviour is unchanged.

export interface EditToolIo {
  /** Verify the file is readable and writable (throws otherwise). */
  access(absolutePath: string): Promise<void>;
  read(absolutePath: string): Promise<Buffer>;
  stat(absolutePath: string): Promise<{ mode: number; size: number }>;
  /** Write via a same-directory temp file + atomic rename, preserving `mode`. */
  writeAtomic(absolutePath: string, content: string, mode: number): Promise<void>;
}

export interface EditHunkInput {
  oldText: string;
  newText: string;
}

export interface EditHookRequest {
  cwd: string;
  path: string;
  edits: readonly EditHunkInput[];
  signal?: AbortSignal | undefined;
  toolCallId: string;
  io: EditToolIo;
}

export interface EditHookResult {
  content: { type: "text"; text: string }[];
  details: unknown;
  structuredContent?: unknown;
  isError?: boolean;
}

export type StrictEditHook = (request: EditHookRequest) => Promise<EditHookResult>;

interface HookBridge {
  hook?: StrictEditHook | undefined;
}

const BRIDGE_KEY = Symbol.for("pi.strict-edit.bridge");

function bridge(): HookBridge {
  const scope = globalThis as { [BRIDGE_KEY]?: HookBridge };
  const existing = scope[BRIDGE_KEY];
  if (existing) return existing;
  const created: HookBridge = {};
  scope[BRIDGE_KEY] = created;
  return created;
}

/** Install (or remove) the strict edit hook. Returns the previous hook. */
export function setStrictEditHook(hook: StrictEditHook | undefined): StrictEditHook | undefined {
  const state = bridge();
  const previous = state.hook;
  state.hook = hook;
  return previous;
}

export function getStrictEditHook(): StrictEditHook | undefined {
  return bridge().hook;
}
