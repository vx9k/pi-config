// index.ts — toolchain status for pi's search tools.
//
// The efficient backends live in backends.ts and are called by the sandbox
// extension's grep/find overrides (pi rejects duplicate tool names between
// extensions, and sandbox already owns those names for path guarding). This
// entry point only reports which implementation is in effect.
import { getAgentDir, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { loadToolsConfig, toolsConfigPath } from "./config.ts";
import { chooseImplementation, describeImplementation, detectBinaries } from "./registry.ts";
import { findExecutable } from "../shared/sandbox.ts";

export default function toolsExtension(pi: ExtensionAPI): void {
  const agentDir = () => getAgentDir();

  pi.registerCommand("tools", {
    description: "Toolchain status: whether grep/find use rg/fd/fzf or pi's built-ins",
    getArgumentCompletions: (prefix: string) =>
      ["status", "help"].filter((value) => value.startsWith(prefix)).map((value) => ({ value, label: value })),
    handler: (args, ctx) => {
      const config = loadToolsConfig(agentDir());
      const binaries = detectBinaries(findExecutable);
      const sub = args.trim().toLowerCase();
      if (sub === "help") {
        ctx.ui.notify(
          [
            "/tools          which implementation each search tool uses",
            "Config: <agentDir>/tools.json",
            "grep.implementation / find.implementation: auto | external | builtin",
            "grep.maxResults, grep.maxOutputKb, grep.contextLines, grep.respectGitignore, grep.timeoutSec",
            "find.maxResults, find.fuzzyEngine (auto | fzf | internal), find.respectGitignore, find.timeoutSec",
            "ls.maxEntries, ls.treeLevel, ls.respectGitignore, ls.timeoutSec",
            "auto = use rg/fd when installed, else pi's built-in tool",
          ].join("\n"),
          "info",
        );
        return Promise.resolve();
      }
      const grepActive =
        config.enabled && config.grep.enabled
          ? chooseImplementation(config.grep.implementation, binaries.rg)
          : "builtin";
      const findActive =
        config.enabled && config.find.enabled
          ? chooseImplementation(config.find.implementation, binaries.fd)
          : "builtin";
      const lsActive =
        config.enabled && config.ls.enabled
          ? chooseImplementation(config.ls.implementation, binaries.eza)
          : "builtin";
      const lines = [
        `tools: ${config.enabled ? "enabled" : "disabled"}`,
        `binaries: rg=${binaries.rg ?? "missing"} fd=${binaries.fd ?? "missing"} fzf=${binaries.fzf ?? "missing"} eza=${binaries.eza ?? "missing"}`,
        `grep: ${describeImplementation("grep", grepActive, binaries)} · limit ${config.grep.maxResults} · out ${config.grep.maxOutputKb}KB · gitignore ${config.grep.respectGitignore ? "on" : "off"}`,
        `find: ${describeImplementation("find", findActive, binaries)} · limit ${config.find.maxResults} · fuzzy ${config.find.fuzzyEngine} · gitignore ${config.find.respectGitignore ? "on" : "off"}`,
        `ls: ${describeImplementation("ls", lsActive, binaries)} · limit ${config.ls.maxEntries} · tree level ${config.ls.treeLevel} · gitignore ${config.ls.respectGitignore ? "on" : "off"}`,
        `config: ${toolsConfigPath(agentDir())}`,
      ];
      ctx.ui.notify(lines.join("\n"), "info");
      return Promise.resolve();
    },
  });
}
