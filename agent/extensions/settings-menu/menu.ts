// menu.ts — category/setting definitions for the immersive TUI settings menu (pure Node).
import { DEFAULT_LSP_SERVERS } from "../lsp/config.ts";

export type ConfigKey = "settings" | "sandbox" | "platform" | "context-manager" | "pretty" | "lsp" | "devtools" | "mcp";
export type SettingKind = "bool" | "number" | "string";

export interface SettingDef {
  id: string;
  label: string;
  description: string;
  file: ConfigKey;
  path: string[];
  kind: SettingKind;
  values: string[];
  fallback: string;
}

export interface CategoryDef {
  id: string;
  label: string;
  description: string;
  settings: SettingDef[];
}

export function configFileName(key: ConfigKey): string {
  return key === "settings" ? "settings.json" : `${key}.json`;
}

function bool(
  id: string,
  label: string,
  description: string,
  file: ConfigKey,
  path: string[],
  fallback = false,
): SettingDef {
  return {
    id,
    label,
    description,
    file,
    path,
    kind: "bool",
    values: ["false", "true"],
    fallback: fallback ? "true" : "false",
  };
}

function enumSetting(
  id: string,
  label: string,
  description: string,
  file: ConfigKey,
  path: string[],
  values: string[],
  fallback: string,
): SettingDef {
  return { id, label, description, file, path, kind: "string", values, fallback };
}

function numberSetting(
  id: string,
  label: string,
  description: string,
  file: ConfigKey,
  path: string[],
  values: string[],
  fallback: string,
): SettingDef {
  return { id, label, description, file, path, kind: "number", values, fallback };
}

const lspServerSettings: SettingDef[] = DEFAULT_LSP_SERVERS.map((server) => ({
  id: `lsp.server.${server.id}`,
  label: `server: ${server.id}`,
  description: `${server.language} language server (default command: ${server.command}${server.args.length ? ` ${server.args.join(" ")}` : ""}; files: ${server.extensions.join(" ")}). Disable to skip auto-starting it.`,
  file: "lsp",
  path: ["servers", server.id, "enabled"],
  kind: "bool",
  values: ["false", "true"],
  fallback: "true",
}));

const STATIC_CATEGORIES: CategoryDef[] = [
  {
    id: "models",
    label: "Models, thinking & retries",
    description: "Model behavior, thinking levels, cache warming, compaction and retry/backoff settings.",
    settings: [
      enumSetting(
        "settings.defaultThinkingLevel",
        "Default thinking level",
        "Startup reasoning effort when the model supports it. Higher levels spend more reasoning tokens.",
        "settings",
        ["defaultThinkingLevel"],
        ["off", "minimal", "low", "medium", "high", "xhigh", "max"],
        "medium",
      ),
      bool(
        "settings.hideThinkingBlock",
        "Hide thinking blocks",
        "Hide model thinking blocks in the transcript (they still count toward context).",
        "settings",
        ["hideThinkingBlock"],
        false,
      ),
      bool(
        "settings.notices.cacheMisses",
        "Cache-miss notices",
        "Show a notice when a response re-bills a significant part of the prompt cache.",
        "settings",
        ["notices", "cacheMisses"],
        false,
      ),
      bool(
        "settings.notices.compactionCosts",
        "Compaction cost notices",
        "Show cost of automatic/manual compactions and branch summaries.",
        "settings",
        ["notices", "compactionCosts"],
        false,
      ),
      bool(
        "settings.notices.reasoningDrops",
        "Reasoning-drop notices",
        "Show a notice when a provider drops reasoning items from a request.",
        "settings",
        ["notices", "reasoningDrops"],
        false,
      ),
      enumSetting(
        "settings.cacheWarming",
        "Cache warming",
        "Keep eligible provider prompt caches warm: off, streaming (only during runs), or idle (up to 30 min between runs).",
        "settings",
        ["cacheWarming"],
        ["off", "streaming", "idle"],
        "idle",
      ),
      bool(
        "settings.retry.enabled",
        "Auto-retry transient failures",
        "Retry rate limits, overloaded errors and 5xx responses automatically.",
        "settings",
        ["retry", "enabled"],
        true,
      ),
      numberSetting(
        "settings.retry.maxRetries",
        "Max retry attempts",
        "Maximum agent-level retry attempts for a failed assistant turn.",
        "settings",
        ["retry", "maxRetries"],
        ["0", "1", "3", "5", "8"],
        "3",
      ),
      numberSetting(
        "settings.retry.baseDelayMs",
        "Retry base delay (ms)",
        "Initial exponential-backoff delay before the first retry.",
        "settings",
        ["retry", "baseDelayMs"],
        ["1000", "2000", "3000", "5000", "10000"],
        "2000",
      ),
      numberSetting(
        "settings.retry.maxAgentDelayMs",
        "Max agent retry delay (ms)",
        "Upper bound on agent-level retry backoff.",
        "settings",
        ["retry", "maxAgentDelayMs"],
        ["30000", "60000", "120000", "300000"],
        "60000",
      ),
      numberSetting(
        "settings.retry.provider.maxRetries",
        "Provider retries",
        "Provider-level retries (default 0; keep 0 unless you need provider-level retries — Pi handles quota/usage errors itself).",
        "settings",
        ["retry", "provider", "maxRetries"],
        ["0", "1", "2"],
        "0",
      ),
      numberSetting(
        "settings.retry.provider.maxRetryDelayMs",
        "Max server retry delay (ms)",
        "Cap server-requested retry delays (Retry-After). 0 disables the cap.",
        "settings",
        ["retry", "provider", "maxRetryDelayMs"],
        ["30000", "60000", "120000", "0"],
        "60000",
      ),
      bool(
        "settings.compaction.enabled",
        "Auto-compaction",
        "Automatically summarize older context when approaching the context limit.",
        "settings",
        ["compaction", "enabled"],
        true,
      ),
      numberSetting(
        "settings.compaction.reserveTokens",
        "Compaction reserve tokens",
        "Free context tokens below which automatic compaction starts.",
        "settings",
        ["compaction", "reserveTokens"],
        ["8192", "16384", "32000", "48000", "64000"],
        "16384",
      ),
      numberSetting(
        "settings.compaction.keepRecentTokens",
        "Compaction keep-recent tokens",
        "Recent tokens retained without summarization after compaction.",
        "settings",
        ["compaction", "keepRecentTokens"],
        ["8000", "16000", "20000", "32000", "48000"],
        "20000",
      ),
    ],
  },
  {
    id: "interaction",
    label: "Interaction & terminal",
    description: "TUI mode, editor behavior, scrolling, display, images and markdown rendering.",
    settings: [
      enumSetting(
        "settings.tuiMode",
        "TUI mode",
        "fullscreen uses the split layout/mouse support; regular uses terminal scrollback. Takes effect on restart/reload.",
        "settings",
        ["tuiMode"],
        ["fullscreen", "regular"],
        "fullscreen",
      ),
      enumSetting(
        "settings.doubleEscapeAction",
        "Double Escape action",
        "What double-Escape with an empty editor does: open the tree, fork, or nothing.",
        "settings",
        ["doubleEscapeAction"],
        ["tree", "fork", "none"],
        "tree",
      ),
      enumSetting(
        "settings.treeFilterMode",
        "Tree filter mode",
        "Initial filter used by /tree.",
        "settings",
        ["treeFilterMode"],
        ["default", "no-tools", "user-only", "labeled-only", "all"],
        "default",
      ),
      enumSetting(
        "settings.steeringMode",
        "Steering delivery mode",
        "How queued steering messages are delivered: all at once or one-at-a-time.",
        "settings",
        ["steeringMode"],
        ["all", "one-at-a-time"],
        "one-at-a-time",
      ),
      enumSetting(
        "settings.followUpMode",
        "Follow-up delivery mode",
        "How queued follow-up messages are delivered.",
        "settings",
        ["followUpMode"],
        ["all", "one-at-a-time"],
        "one-at-a-time",
      ),
      enumSetting(
        "settings.defaultProjectTrust",
        "Default project trust",
        "Fallback project-trust behavior when a project has protected resources and no saved decision.",
        "settings",
        ["defaultProjectTrust"],
        ["ask", "always", "never"],
        "ask",
      ),
      numberSetting(
        "settings.outputPad",
        "Transcript padding",
        "Horizontal padding for transcript messages and tool output: 0 or 1.",
        "settings",
        ["outputPad"],
        ["0", "1"],
        "1",
      ),
      numberSetting(
        "settings.editorPaddingX",
        "Editor padding X",
        "Horizontal editor padding from 0 to 3 cells.",
        "settings",
        ["editorPaddingX"],
        ["0", "1", "2", "3"],
        "0",
      ),
      numberSetting(
        "settings.autocompleteMaxVisible",
        "Autocomplete rows",
        "Visible autocomplete entries (3-20).",
        "settings",
        ["autocompleteMaxVisible"],
        ["3", "5", "8", "10", "15", "20"],
        "5",
      ),
      bool(
        "settings.showHardwareCursor",
        "Hardware cursor",
        "Use the terminal's hardware cursor instead of Pi's drawn cursor (IMEs still position it).",
        "settings",
        ["showHardwareCursor"],
        false,
      ),
      bool(
        "settings.terminal.clearOnShrink",
        "Clear empty rows on shrink",
        "Clear empty terminal rows when rendered content shrinks (fullscreen).",
        "settings",
        ["terminal", "clearOnShrink"],
        false,
      ),
      bool(
        "settings.terminal.showTerminalProgress",
        "Terminal progress indicator",
        "Show OSC 9;4 progress in the terminal tab.",
        "settings",
        ["terminal", "showTerminalProgress"],
        false,
      ),
      bool(
        "settings.terminal.showImages",
        "Inline images",
        "Display inline images when the terminal supports them.",
        "settings",
        ["terminal", "showImages"],
        true,
      ),
      enumSetting(
        "settings.markdown.mermaid",
        "Mermaid rendering",
        "Mermaid diagram rendering mode: off, final, or streaming.",
        "settings",
        ["markdown", "mermaid"],
        ["off", "final", "streaming"],
        "streaming",
      ),
      enumSetting(
        "settings.fullscreenScrollbar",
        "Fullscreen scrollbar",
        "Transcript scrollbar behavior in fullscreen mode.",
        "settings",
        ["fullscreenScrollbar"],
        ["auto", "always", "hidden"],
        "auto",
      ),
      bool(
        "settings.fullscreenCopyOnSelect",
        "Copy on select",
        "Copy selected text automatically in fullscreen mode.",
        "settings",
        ["fullscreenCopyOnSelect"],
        true,
      ),
      enumSetting(
        "settings.fullscreenExitOutput",
        "Fullscreen exit output",
        "What is printed when leaving fullscreen mode.",
        "settings",
        ["fullscreenExitOutput"],
        ["transcript", "resume-hint"],
        "transcript",
      ),
    ],
  },
  {
    id: "platform",
    label: "Platform & desktop",
    description:
      "OS detection plus platform-exclusive actions (clipboard, open/reveal, drives, WSL). Everything is detected at runtime: Windows uses clip.exe/PowerShell/explorer, macOS pbcopy/open, Linux wl-copy/xdg-open.",
    settings: [
      bool(
        "platform.enabled",
        "Platform tool",
        "Register the platform tool and /platform command.",
        "platform",
        ["enabled"],
        true,
      ),
      bool(
        "platform.clipboard",
        "Clipboard access",
        "Allow reading and writing the system clipboard (clip.exe/Get-Clipboard, pbcopy/pbpaste, wl-copy/xclip/xsel).",
        "platform",
        ["clipboard"],
        true,
      ),
      bool(
        "platform.open",
        "Open targets",
        "Allow opening URLs and paths with the platform handler.",
        "platform",
        ["open"],
        true,
      ),
      bool(
        "platform.reveal",
        "Reveal in file manager",
        "Allow revealing a path (Explorer /select, Finder open -R, xdg-open).",
        "platform",
        ["reveal"],
        true,
      ),
      bool(
        "platform.drives",
        "List drives",
        "Allow listing filesystems/drives (Get-PSDrive or df).",
        "platform",
        ["drives"],
        true,
      ),
      bool("platform.wsl", "WSL listing", "Allow listing WSL distributions (Windows only).", "platform", ["wsl"], true),
      numberSetting(
        "platform.timeoutMs",
        "Command timeout (ms)",
        "Timeout for one platform command before its process tree is killed.",
        "platform",
        ["timeoutMs"],
        ["5000", "15000", "30000", "60000"],
        "15000",
      ),
    ],
  },
  {
    id: "sandbox",
    label: "Sandbox & security",
    description:
      "Deny-by-default permissions (folder trust + per-path prompts) and the platform process sandbox. Changes to sandbox.json apply on the next bash command or /sandbox reload.",
    settings: [
      bool(
        "sandbox.enabled",
        "Sandbox enabled",
        "Master switch for the tool sandbox extension.",
        "sandbox",
        ["enabled"],
        true,
      ),
      bool(
        "sandbox.permissions.enabled",
        "Permission prompts",
        "Ask for path access when nothing covers a request. Off means deny without prompting.",
        "sandbox",
        ["permissions", "enabled"],
        true,
      ),
      enumSetting(
        "sandbox.permissions.trustPrompt",
        "Folder trust prompt",
        "ask: prompt for untrusted folders. always: trust every folder for the session. never: never trust automatically.",
        "sandbox",
        ["permissions", "trustPrompt"],
        ["ask", "always", "never"],
        "ask",
      ),
      bool(
        "sandbox.permissions.persist",
        "Remember grants",
        'Persist "always allow" grants to agent/permissions-state.json (git-ignored).',
        "sandbox",
        ["permissions", "persist"],
        true,
      ),
      enumSetting(
        "sandbox.windows.backend",
        "Windows backend",
        "policy: cleared env + trust gate (advisory for child filesystem access). wsl: delegate commands into a Linux VM.",
        "sandbox",
        ["windows", "backend"],
        ["policy", "wsl"],
        "policy",
      ),
      bool(
        "sandbox.bash.enabled",
        "Bash sandbox",
        "Run bash tool and ! commands inside bubblewrap with cleared env and private home/tmp.",
        "sandbox",
        ["bash", "enabled"],
        true,
      ),
      bool(
        "sandbox.bash.network",
        "Allow bash network",
        "Request network access for bash commands. In allowlist mode this goes through the isolated-netns allowlist proxy; host mode shares the host network.",
        "sandbox",
        ["bash", "network"],
        true,
      ),
      enumSetting(
        "sandbox.network.mode",
        "Network policy mode",
        "allowlist: isolated netns + domain allowlist proxy (default recommended). host: legacy --share-net for opt-in tools. isolated: deny all requested network.",
        "sandbox",
        ["network", "mode"],
        ["allowlist", "host", "isolated"],
        "host",
      ),
      bool(
        "sandbox.ssh.enabled",
        "SSH forwarding",
        "Expose ~/.ssh and the host SSH agent socket read-only to sandboxed commands for SSH commit signing and git-over-SSH.",
        "sandbox",
        ["ssh", "enabled"],
        false,
      ),
      bool(
        "sandbox.ssh.forwardAgent",
        "Forward SSH agent",
        "Bind the host SSH_AUTH_SOCK socket and set it inside the sandbox (needed for passphrase-protected keys).",
        "sandbox",
        ["ssh", "forwardAgent"],
        true,
      ),
      bool(
        "sandbox.ssh.bypassSystemConfig",
        "Bypass system ssh_config",
        "Use GIT_SSH_COMMAND -F and mask host ssh_config to avoid Nix store ownership errors inside the user namespace.",
        "sandbox",
        ["ssh", "bypassSystemConfig"],
        true,
      ),
      bool(
        "sandbox.files.enabled",
        "File-tool path guard",
        "Restrict read/write/edit/ls/grep/find to workspace/readable roots and deny credential paths.",
        "sandbox",
        ["files", "enabled"],
        true,
      ),
      enumSetting(
        "sandbox.process.backend",
        "Process supervision backend",
        "auto uses transient systemd user scopes (cgroup limits + cleanup) when a user manager is reachable, else direct bubblewrap. direct never uses systemd.",
        "sandbox",
        ["process", "backend"],
        ["auto", "direct", "systemd"],
        "auto",
      ),
      numberSetting(
        "sandbox.process.memoryMaxMb",
        "Process memory limit (MB)",
        "MemoryMax for systemd scope-wrapped sandboxed commands (bash, checks, git, LSP). 0 disables the limit.",
        "sandbox",
        ["process", "memoryMaxMb"],
        ["0", "512", "1024", "2048", "4096", "8192"],
        "0",
      ),
      numberSetting(
        "sandbox.process.cpuQuotaPercent",
        "Process CPU quota (%)",
        "CPUQuota for systemd scope-wrapped commands (100 = one CPU core). 0 disables the limit.",
        "sandbox",
        ["process", "cpuQuotaPercent"],
        ["0", "50", "100", "200", "400"],
        "0",
      ),
      numberSetting(
        "sandbox.process.tasksMax",
        "Process task limit",
        "TasksMax (threads/processes) for systemd scope-wrapped commands. 0 disables the limit.",
        "sandbox",
        ["process", "tasksMax"],
        ["0", "64", "256", "512", "2048"],
        "0",
      ),
      numberSetting(
        "sandbox.process.graceMs",
        "Process termination grace (ms)",
        "Time between SIGTERM and SIGKILL when a sandboxed command times out or is aborted.",
        "sandbox",
        ["process", "graceMs"],
        ["0", "500", "1000", "1500", "3000", "5000"],
        "1000",
      ),
    ],
  },
  {
    id: "context",
    label: "Context manager",
    description:
      "Persistent memory and stale tool-result pruning (context-manager.json; /context shows current usage).",
    settings: [
      bool(
        "context.memory.enabled",
        "Persistent memory",
        "Enable memory notes injected into the system prompt as a <memory> section.",
        "context-manager",
        ["memory", "enabled"],
        true,
      ),
      numberSetting(
        "context.memory.maxNotesPerScope",
        "Max notes per scope",
        "Maximum project/global memory notes kept per scope.",
        "context-manager",
        ["memory", "maxNotesPerScope"],
        ["10", "25", "50", "100"],
        "50",
      ),
      numberSetting(
        "context.memory.maxInjectedChars",
        "Max injected memory chars",
        "Maximum characters of memory injected into the prompt.",
        "context-manager",
        ["memory", "maxInjectedChars"],
        ["2000", "3500", "5000", "8000"],
        "3500",
      ),
      bool(
        "context.prune.enabled",
        "Prune stale tool results",
        "Replace old bulky tool results with branch-local placeholders when context usage crosses atPercent.",
        "context-manager",
        ["prune", "enabled"],
        true,
      ),
      numberSetting(
        "context.prune.atPercent",
        "Prune threshold (%)",
        "Prune when context usage reaches this percentage.",
        "context-manager",
        ["prune", "atPercent"],
        ["50", "60", "70", "80", "90"],
        "60",
      ),
      numberSetting(
        "context.prune.keepRecentToolResults",
        "Keep recent results",
        "Always leave this many most-recent tool results untouched.",
        "context-manager",
        ["prune", "keepRecentToolResults"],
        ["3", "6", "10", "15"],
        "6",
      ),
      numberSetting(
        "context.prune.minChars",
        "Minimum size to prune",
        "Only prune tool results at least this many characters long.",
        "context-manager",
        ["prune", "minChars"],
        ["500", "1200", "2000", "4000"],
        "1200",
      ),
      numberSetting(
        "context.prune.maxPerTurn",
        "Max prunes per turn",
        "Maximum context_edit placeholders appended per turn.",
        "context-manager",
        ["prune", "maxPerTurn"],
        ["3", "6", "10"],
        "6",
      ),
    ],
  },
  {
    id: "pretty",
    label: "TUI polish (pretty)",
    description:
      "Animated borders, titlebar spinner, compact tool rows and the full-height sidebar (pretty.json; /pretty reload applies some UI changes).",
    settings: [
      bool("pretty.enabled", "Pretty extension", "Enable the pretty TUI extension.", "pretty", ["enabled"], true),
      bool(
        "pretty.shimmer",
        "Shimmer border",
        "Animated shimmer along the editor top border while working.",
        "pretty",
        ["shimmer"],
        true,
      ),
      bool(
        "pretty.titlebarSpinner",
        "Titlebar spinner",
        "Animated braille spinner in the terminal title while working.",
        "pretty",
        ["titlebarSpinner"],
        true,
      ),
      bool(
        "pretty.lockedIn",
        "LOCKED IN turbo mode",
        "Flashier, data-driven working animation: live tok/s + sparkline, adaptive tick/wave speed, escalating from 'LOCKED IN' to 'LOCKED THE HELL IN' / 'LOCKED THE FUCK IN' as output rate climbs (/lockedin toggles at runtime).",
        "pretty",
        ["lockedIn"],
        false,
      ),
      bool(
        "pretty.hideFooter",
        "Hide built-in footer",
        "Move model/context/cwd into the editor bottom border.",
        "pretty",
        ["hideFooter"],
        true,
      ),
      bool(
        "pretty.hideWorkingRow",
        "Hide working row",
        "Move working status into the editor border.",
        "pretty",
        ["hideWorkingRow"],
        true,
      ),
      bool(
        "pretty.sidePanel.enabled",
        "Side panel",
        "Full-height right sidebar with live write/edit code and activity.",
        "pretty",
        ["sidePanel", "enabled"],
        true,
      ),
      numberSetting(
        "pretty.sidePanel.width",
        "Side panel width",
        "Preferred sidebar width in columns (drag the divider to fine-tune; width is saved on release).",
        "pretty",
        ["sidePanel", "width"],
        ["40", "52", "61", "72", "80"],
        "52",
      ),
      numberSetting(
        "pretty.sidePanel.minTerminalWidth",
        "Side panel min terminal width",
        "Hide the sidebar below this terminal width.",
        "pretty",
        ["sidePanel", "minTerminalWidth"],
        ["80", "100", "120", "140"],
        "100",
      ),
      bool(
        "pretty.sidePanel.compactWriteEdit",
        "Compact write/edit rows",
        "Keep write/edit tool calls compact in the main chat (code goes to the sidebar); ctrl+o expands.",
        "pretty",
        ["sidePanel", "compactWriteEdit"],
        true,
      ),
    ],
  },
  {
    id: "lsp",
    label: "Language servers (LSP)",
    description:
      "Sandboxed language servers for C/C++, Rust, Zig, Python, JS/TS, CSS, HTML, Markdown, Bash and Nix (lsp.json).",
    settings: [
      bool("lsp.enabled", "LSP extension", "Enable the LSP extension and its lsp tool.", "lsp", ["enabled"], true),
      bool(
        "lsp.autoDiscover",
        "Auto-discover servers",
        "Include built-in server presets automatically; disable to use only explicit servers from lsp.json.",
        "lsp",
        ["autoDiscover"],
        true,
      ),
      numberSetting(
        "lsp.timeoutSec",
        "Request timeout (s)",
        "Default timeout for language-server requests.",
        "lsp",
        ["timeoutSec"],
        ["10", "20", "30", "60"],
        "20",
      ),
      numberSetting(
        "lsp.diagnosticsWaitMs",
        "Diagnostics wait (ms)",
        "How long to wait for publishDiagnostics after opening a file.",
        "lsp",
        ["diagnosticsWaitMs"],
        ["500", "1200", "2500", "5000"],
        "1200",
      ),
      ...lspServerSettings,
    ],
  },
  {
    id: "devtools",
    label: "Devtools: git, gh, checks, review",
    description:
      "Sandbox-aware git/gh tools, check runner, diagnostics aggregator and review/diff helper (devtools.json).",
    settings: [
      bool(
        "devtools.git.enabled",
        "Git tool",
        "Enable the sandbox-aware structured git tool.",
        "devtools",
        ["git", "enabled"],
        true,
      ),
      bool(
        "devtools.git.network",
        "Git tool network",
        "Allow git commands (fetch/pull/push/hooks) to request network access (allowlist proxy in allowlist mode).",
        "devtools",
        ["git", "network"],
        false,
      ),
      bool(
        "devtools.gh.enabled",
        "GitHub CLI tool (gh)",
        "Enable the sandbox-aware structured gh tool for PRs, issues, Actions and API calls.",
        "devtools",
        ["gh", "enabled"],
        true,
      ),
      bool(
        "devtools.gh.network",
        "GitHub CLI network",
        "Allow gh commands to request network access (allowlist proxy in allowlist mode).",
        "devtools",
        ["gh", "network"],
        false,
      ),
      bool(
        "devtools.gh.tokenFromHost",
        "GitHub CLI host token",
        "Resolve host GH_TOKEN/GITHUB_TOKEN or `gh auth token` and inject it only into the sandboxed gh invocation.",
        "devtools",
        ["gh", "tokenFromHost"],
        true,
      ),
      bool(
        "devtools.checks.enabled",
        "Checks runner",
        "Enable the structured checks tool.",
        "devtools",
        ["checks", "enabled"],
        true,
      ),
      bool(
        "devtools.checks.auto",
        "Auto-detect checks",
        "Discover package scripts, cargo, pytest, nix flake check and make check targets automatically.",
        "devtools",
        ["checks", "auto"],
        true,
      ),
      bool(
        "devtools.checks.network",
        "Checks network",
        "Allow checks to request network access (allowlist proxy in allowlist mode).",
        "devtools",
        ["checks", "network"],
        false,
      ),
      bool(
        "devtools.diagnostics.enabled",
        "Diagnostics aggregator",
        "Enable the project diagnostics aggregator tool.",
        "devtools",
        ["diagnostics", "enabled"],
        true,
      ),
      bool(
        "devtools.diagnostics.includeLsp",
        "Diagnostics include LSP",
        "Include diagnostics from the LSP extension in the diagnostics tool.",
        "devtools",
        ["diagnostics", "includeLsp"],
        true,
      ),
      bool(
        "devtools.diagnostics.includeChecks",
        "Diagnostics include checks",
        "Run diagnostic checks and parse their output into structured diagnostics.",
        "devtools",
        ["diagnostics", "includeChecks"],
        true,
      ),
      bool(
        "devtools.review.enabled",
        "Review/diff helper",
        "Enable the review/diff/risk helper tool.",
        "devtools",
        ["review", "enabled"],
        true,
      ),
      numberSetting(
        "devtools.review.maxDiffBytes",
        "Review max diff bytes",
        "Maximum diff bytes included by the review tool.",
        "devtools",
        ["review", "maxDiffBytes"],
        ["20000", "40960", "80000", "120000"],
        "40960",
      ),
    ],
  },
];

export function buildCategories(mcpServerNames: readonly string[] = []): CategoryDef[] {
  const categories = STATIC_CATEGORIES.map((category) => ({
    ...category,
    settings: category.settings.map((setting) => ({ ...setting })),
  }));
  if (mcpServerNames.length > 0) {
    categories.push({
      id: "mcp",
      label: "MCP servers",
      description:
        "Enable/disable curated MCP servers in mcp.json. Use /mcp for sign-in, tools, and status. Local stdio servers should run through agent/bin/pi-mcp-sandbox.",
      settings: mcpServerNames.map((name) => ({
        id: `mcp.server.${name}`,
        label: `server: ${name}`,
        description: `MCP server "${name}" from mcp.json. Remote HTTP servers use Pi's OAuth/token auth stored in ignored agent/mcp-auth.json; local stdio servers should be wrapped with pi-mcp-sandbox.`,
        file: "mcp",
        path: ["mcpServers", name, "enabled"],
        kind: "bool",
        values: ["false", "true"],
        fallback: "true",
      })),
    });
  }
  return categories;
}

export function getPathValue(obj: unknown, path: readonly string[]): unknown {
  let current: unknown = obj;
  for (const key of path) {
    if (current === null || typeof current !== "object" || Array.isArray(current)) return undefined;
    current = (current as Record<string, unknown>)[key];
  }
  return current;
}

export function setPathValue(obj: Record<string, unknown>, path: readonly string[], value: unknown): void {
  const last = path.at(-1);
  if (last === undefined) return;
  let current: Record<string, unknown> = obj;
  for (const key of path.slice(0, -1)) {
    const next = current[key];
    if (next === null || typeof next !== "object" || Array.isArray(next)) {
      current[key] = {};
    }
    current = current[key] as Record<string, unknown>;
  }
  current[last] = value;
}

export function displayValue(def: SettingDef, store: Record<string, Record<string, unknown>>): string {
  const raw = getPathValue(store[def.file] ?? {}, def.path);
  if (raw === undefined) return def.fallback;
  if (typeof raw === "boolean") return raw ? "true" : "false";
  if (typeof raw === "number") return String(raw);
  if (typeof raw === "string") return raw;
  return def.fallback;
}

export function parseSettingValue(def: SettingDef, value: string): unknown {
  if (def.kind === "bool") return value === "true";
  if (def.kind === "number") {
    const n = Number(value);
    if (!Number.isFinite(n)) throw new Error(`Invalid number for ${def.label}: ${value}`);
    return n;
  }
  return value;
}
