// guard.ts — block bash commands that bypass the pi-web gateway.
// Command-text heuristic, not a security boundary.
import { type ExtensionAPI, isToolCallEventType } from "@earendil-works/pi-coding-agent";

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

export default function (pi: ExtensionAPI) {
  pi.on("tool_call", async (event) => {
    if (isToolCallEventType("bash", event) && isBlockedBashCommand(event.input.command)) {
      return { block: true, reason: BLOCKED_MSG };
    }
  });

  // Also intercept user `!` / `!!` commands.
  pi.on("user_bash", async (event) => {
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
  });
}
