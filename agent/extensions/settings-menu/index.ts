// index.ts — immersive TUI settings menu with categories, explanations, search and mouse support.
import { readFileSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  getAgentDir,
  getSettingsListTheme,
  withFileMutationQueue,
  type ExtensionAPI,
  type ExtensionCommandContext,
} from "@earendil-works/pi-coding-agent";
import { SettingsList, Text, type SettingItem, type TuiMouseEvent } from "@earendil-works/pi-tui";
import {
  buildCategories,
  configFileName,
  displayValue,
  parseSettingValue,
  setPathValue,
  type CategoryDef,
  type ConfigKey,
  type SettingDef,
} from "./menu.ts";

const CONFIG_KEYS: ConfigKey[] = [
  "settings",
  "sandbox",
  "platform",
  "context-manager",
  "pretty",
  "lsp",
  "devtools",
  "mcp",
];

function readJsonObjectSync(path: string): Record<string, unknown> {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return {};
    throw err;
  }
  const parsed = JSON.parse(text) as unknown;
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(`Expected a JSON object in ${path}`);
  }
  return parsed as Record<string, unknown>;
}

export default function (pi: ExtensionAPI) {
  const openSettingsMenu = async (ctx: ExtensionCommandContext) => {
    if (ctx.mode !== "tui") {
      ctx.ui.notify("Settings menu requires interactive TUI mode.", "error");
      return;
    }
    const agentDir = getAgentDir();
    const files = Object.fromEntries(CONFIG_KEYS.map((key) => [key, join(agentDir, configFileName(key))])) as Record<
      ConfigKey,
      string
    >;
    const store = {} as Record<ConfigKey, Record<string, unknown>>;
    for (const key of CONFIG_KEYS) {
      try {
        store[key] = readJsonObjectSync(files[key]);
      } catch (err) {
        ctx.ui.notify(
          `Cannot open settings menu: ${files[key]} is invalid (${err instanceof Error ? err.message : String(err)}).`,
          "error",
        );
        return;
      }
    }
    const mcpServers = store.mcp["mcpServers"];
    const mcpNames =
      mcpServers && typeof mcpServers === "object" && !Array.isArray(mcpServers) ? Object.keys(mcpServers) : [];
    const categories = buildCategories(mcpNames);
    const pendingWrites: Promise<void>[] = [];

    await ctx.ui.custom<undefined>((tui, theme, _keybindings, done) => {
      let statusMessage = "";
      let headerRows = 0;

      const renderHeader = (width: number, title: string, subtitle: string): string[] => {
        const lines: string[] = [];
        lines.push(...new Text(theme.fg("accent", theme.bold(title))).render(width));
        lines.push(...new Text(theme.fg("muted", subtitle)).render(width));
        if (statusMessage) {
          const color = statusMessage.startsWith("Save failed") ? "error" : "success";
          lines.push(...new Text(theme.fg(color, statusMessage)).render(width));
        }
        return lines;
      };

      const persistSetting = (def: SettingDef, value: unknown): void => {
        const filePath = files[def.file];
        setPathValue(store[def.file], def.path, value);
        statusMessage = `Saved ${def.label} = ${String(value)}`;
        const promise = withFileMutationQueue(filePath, async () => {
          let current: Record<string, unknown> = {};
          try {
            const parsed = JSON.parse(await readFile(filePath, "utf8")) as unknown;
            if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) {
              current = parsed as Record<string, unknown>;
            }
          } catch (err) {
            if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
          }
          setPathValue(current, def.path, value);
          await writeFile(filePath, JSON.stringify(current, null, 2) + "\n", "utf8");
        })
          .catch((err: unknown) => {
            statusMessage = `Save failed: ${err instanceof Error ? err.message : String(err)}`;
          })
          .finally(() => {
            tui.requestRender();
          });
        pendingWrites.push(promise);
      };

      const createSubmenuComponent = (category: CategoryDef, subDone: (value?: string) => void) => {
        const items: SettingItem[] = category.settings.map((def) => ({
          id: def.id,
          label: def.label,
          currentValue: displayValue(def, store),
          values: def.values,
          description: def.description,
        }));
        const list = new SettingsList(
          items,
          Math.min(items.length + 2, 14),
          getSettingsListTheme(),
          (id, newValue) => {
            const def = category.settings.find((s) => s.id === id);
            if (!def) return;
            try {
              persistSetting(def, parseSettingValue(def, newValue));
            } catch (err) {
              statusMessage = `Save failed: ${err instanceof Error ? err.message : String(err)}`;
            }
            tui.requestRender();
          },
          () => {
            subDone(undefined);
          },
          { enableSearch: true },
        );
        let subHeaderRows = 0;
        return {
          capturesViewportInput: list.capturesViewportInput,
          render(width: number): string[] {
            const header = renderHeader(width, category.label, category.description);
            subHeaderRows = header.length;
            return [...header, ...list.render(width)];
          },
          invalidate() {
            list.invalidate();
          },
          handleInput(data: string) {
            list.handleInput(data);
            tui.requestRender();
          },
          handleMouse(event: TuiMouseEvent) {
            if (event.y < subHeaderRows) return undefined;
            const shifted = { ...event, y: event.y - subHeaderRows };
            const result = list.handleMouse(shifted);
            if (result) tui.requestRender();
            return result;
          },
        };
      };

      const rootItems: SettingItem[] = categories.map((category) => ({
        id: `category:${category.id}`,
        label: category.label,
        currentValue: `${category.settings.length} option${category.settings.length === 1 ? "" : "s"} ›`,
        description: category.description,
        submenu: (_current: string, subDone: (value?: string) => void) => createSubmenuComponent(category, subDone),
      }));

      const rootList = new SettingsList(
        rootItems,
        Math.min(rootItems.length + 2, 12),
        getSettingsListTheme(),
        () => {
          // root items open submenus; each submenu saves its own values
        },
        () => {
          done(undefined);
        },
        { enableSearch: true },
      );

      return {
        capturesViewportInput: rootList.capturesViewportInput,
        render(width: number): string[] {
          const header = renderHeader(
            width,
            "π Settings",
            "Click or ↑↓ navigate · Enter/Space change · type to search · Esc close · saves immediately to ~/.pi/agent/*.json",
          );
          headerRows = header.length;
          return [...header, ...rootList.render(width)];
        },
        invalidate() {
          rootList.invalidate();
        },
        handleInput(data: string) {
          rootList.handleInput(data);
          tui.requestRender();
        },
        handleMouse(event: TuiMouseEvent) {
          if (event.y < headerRows) return undefined;
          const shifted = { ...event, y: event.y - headerRows };
          const result = rootList.handleMouse(shifted);
          if (result) tui.requestRender();
          return result;
        },
      };
    });
    // Best-effort flush of queued writes before returning.
    await Promise.all(pendingWrites);
  };

  pi.registerCommand("config", {
    description: "Immersive settings menu (categories, explanations, mouse + keyboard)",
    handler: async (_args, ctx) => openSettingsMenu(ctx),
  });

  pi.registerCommand("preferences", {
    description: "Alias for /config immersive settings menu",
    handler: async (_args, ctx) => openSettingsMenu(ctx),
  });
}
