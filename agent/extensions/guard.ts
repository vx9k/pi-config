// guard.ts — block direct network bash tools when the sandbox is not enforcing
// an allowlist. Command-text heuristic, not a security boundary; in sandbox
// network.mode=allowlist the isolated netns + host allowlist proxy is the
// boundary, so this heuristic steps aside.
import { getAgentDir, type ExtensionAPI, isToolCallEventType } from "@earendil-works/pi-coding-agent";
import { BLOCKED_NETWORK_MESSAGE, isBlockedBashCommand } from "./shared/network-guard.ts";
import { loadSandboxConfig } from "./sandbox/config.ts";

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
      return { block: true, reason: BLOCKED_NETWORK_MESSAGE };
    }
    return undefined;
  });

  // Also intercept user `!` / `!!` commands.
  pi.on("user_bash", (event) => {
    if (sandboxAllowlistActive()) return;
    if (isBlockedBashCommand(event.command)) {
      return {
        result: {
          output: BLOCKED_NETWORK_MESSAGE,
          exitCode: 126,
          cancelled: false,
          truncated: false,
        },
      };
    }
    return undefined;
  });
}
