// guard.ts — block direct network bash tools when the sandbox is not enforcing
// an allowlist. Command-text heuristic, not a security boundary; in sandbox
// network.mode=allowlist the isolated netns + host allowlist proxy is the
// boundary, so this heuristic steps aside.
import { getAgentDir, type ExtensionAPI, isToolCallEventType } from "@earendil-works/pi-coding-agent";
import { loadSandboxConfig } from "./sandbox/config.ts";

const BLOCKED_MSG =
  "Blocked: use web_search/web_fetch (pi-web gateway) instead of direct network access in bash.";

const BLOCKED_TOOLS =
  /\b(?:curl|wget|nc|netcat|ncat|socat|telnet|ftp|tftp|aria2c|http(?!s?:\/\/)|xh|lynx|links|w3m)\b/i;

const PYTHON_HTTP = /\bpython[0-9.]*\s+(?:-\S+\s+)*-m\s+(?:http\.server|SimpleHTTPServer|urllib|requests)\b/i;

// Tools that can fetch a URL directly when given one on the command line.
const NETWORK_CAPABLE =
  /\b(?:git|npm|pnpm|yarn|bun|deno|pip|pip3|uv|cargo|go|node|python[0-9.]*|ruby|perl|php|openssl|busybox)\b/i;

const RAW_URL = /\bhttps?:\/\/[^\s'"`]+/i;

export function isBlockedBashCommand(command: string): boolean {
  if (BLOCKED_TOOLS.test(command)) return true;
  if (PYTHON_HTTP.test(command)) return true;
  if (RAW_URL.test(command) && NETWORK_CAPABLE.test(command)) return true;
  return false;
}

function sandboxAllowlistActive(): boolean {
  try {
    const config = loadSandboxConfig(getAgentDir());
    return config.enabled && config.bash.enabled && config.bash.network && config.network.mode === "allowlist";
  } catch {
    return false;
  }
}

export default function (pi: ExtensionAPI) {
  pi.on("tool_call", (event) => {
    if (!isToolCallEventType("bash", event)) return;
    if (sandboxAllowlistActive()) return;
    if (isBlockedBashCommand(event.input.command)) {
      return { block: true, reason: BLOCKED_MSG };
    }
    return undefined;
  });

  // Also intercept user `!` / `!!` commands.
  pi.on("user_bash", (event) => {
    if (sandboxAllowlistActive()) return;
    if (isBlockedBashCommand(event.command)) {
      return {
        result: {
          output: BLOCKED_MSG,
          exitCode: 126,
          cancelled: false,
          truncated: false,
        },
      };
    }
    return undefined;
  });
}
