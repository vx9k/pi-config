// symbols.ts — pluggable structural parser adapters.
//
// The built-in adapter is a fast, dependency-free line/brace scanner. It is
// intentionally conservative: it extracts top-level signatures (plus methods
// inside classes/impls/traits) and imports, never bodies. A real Tree-sitter
// adapter can be plugged in by implementing `ParserAdapter`; the config accepts
// an explicit adapter id and the registry is pure.

export type SymbolKind =
  | "function"
  | "method"
  | "class"
  | "interface"
  | "trait"
  | "struct"
  | "enum"
  | "type"
  | "const"
  | "module";

export interface ParsedSymbol {
  name: string;
  kind: SymbolKind;
  line: number;
  signature: string;
  container?: string | undefined;
  exported: boolean;
}

export interface ParsedFile {
  symbols: ParsedSymbol[];
  imports: string[];
  /** Identifier frequencies (capped), used for lightweight reference ranking. */
  refs: Record<string, number>;
}

export interface ParserAdapter {
  id: string;
  extensions: readonly string[];
  parse(path: string, text: string): ParsedFile;
}

function extensionOf(path: string): string {
  const index = path.lastIndexOf(".");
  return index === -1 ? "" : path.slice(index).toLowerCase();
}

const CLike = [
  ".ts",
  ".tsx",
  ".mts",
  ".cts",
  ".js",
  ".jsx",
  ".mjs",
  ".cjs",
  ".go",
  ".rs",
  ".c",
  ".h",
  ".cc",
  ".cpp",
  ".cxx",
  ".hh",
  ".hpp",
  ".hxx",
  ".java",
  ".kt",
  ".kts",
  ".cs",
  ".swift",
  ".zig",
];
const Python = [".py", ".pyi"];
const Ruby = [".rb", ".rake"];
const Shell = [".sh", ".bash", ".zsh"];
const Nix = [".nix"];
const Markdown = [".md", ".markdown"];

const IDENT = /[A-Za-z_$][A-Za-z0-9_$]*/g;

/**
 * Replace comments and string contents with spaces (newlines preserved) so
 * declaration regexes cannot match prose. Same length as the input.
 */
export function maskNoise(text: string, language: "c" | "hash" | "nix" = "c"): string {
  const chars = Array.from(text);
  let mode: "code" | "line" | "block" | "single" | "double" | "template" = "code";
  for (let index = 0; index < chars.length; index += 1) {
    const char = chars[index] ?? "";
    const next = chars[index + 1] ?? "";
    if (mode === "code") {
      if (char === "/" && next === "/") {
        mode = "line";
        chars[index] = " ";
        chars[index + 1] = " ";
        index += 1;
        continue;
      }
      if (char === "/" && next === "*") {
        mode = "block";
        chars[index] = " ";
        chars[index + 1] = " ";
        index += 1;
        continue;
      }
      if (language === "hash" && char === "#") {
        mode = "line";
        chars[index] = " ";
        continue;
      }
      if (language === "nix" && char === "#") {
        mode = "line";
        chars[index] = " ";
        continue;
      }
      if (char === "'") {
        mode = "single";
        chars[index] = " ";
        continue;
      }
      if (char === '"') {
        mode = "double";
        chars[index] = " ";
        continue;
      }
      if (char === "`") {
        mode = "template";
        chars[index] = " ";
      }
      continue;
    }
    if (mode === "line") {
      if (char === "\n") mode = "code";
      else chars[index] = " ";
      continue;
    }
    if (mode === "block") {
      if (char === "*" && next === "/") {
        mode = "code";
        chars[index] = " ";
        chars[index + 1] = " ";
        index += 1;
      } else if (char !== "\n") {
        chars[index] = " ";
      }
      continue;
    }
    if (mode === "single") {
      if (char === "\\") {
        chars[index] = " ";
        if (next !== "\n" && index + 1 < chars.length) chars[index + 1] = " ";
        index += 1;
      } else if (char === "'") {
        mode = "code";
        chars[index] = " ";
      } else if (char !== "\n") {
        chars[index] = " ";
      }
      continue;
    }
    if (mode === "double") {
      if (char === "\\") {
        chars[index] = " ";
        if (next !== "\n" && index + 1 < chars.length) chars[index + 1] = " ";
        index += 1;
      } else if (char === '"') {
        mode = "code";
        chars[index] = " ";
      } else if (char !== "\n") {
        chars[index] = " ";
      }
      continue;
    }
    if (char === "\\") {
      chars[index] = " ";
      if (next !== "\n" && index + 1 < chars.length) chars[index + 1] = " ";
      index += 1;
    } else if (char === "`") {
      mode = "code";
      chars[index] = " ";
    } else if (char !== "\n") {
      chars[index] = " ";
    }
  }
  return chars.join("");
}

function normalizeSignature(line: string): string {
  let text = line.trim().replace(/\s+/g, " ");
  const cut = text.search(/\s*\{\s*$/);
  if (cut > 0) text = text.slice(0, cut).trimEnd();
  text = text.replace(/;\s*$/, "");
  return text.length > 180 ? `${text.slice(0, 177)}...` : text;
}

function identifierCounts(masked: string): Record<string, number> {
  const counts = new Map<string, number>();
  for (const match of masked.matchAll(IDENT)) {
    const name = match[0];
    if (name.length < 3) continue;
    counts.set(name, (counts.get(name) ?? 0) + 1);
  }
  return Object.fromEntries([...counts.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).slice(0, 96));
}

interface DepthState {
  depth: number;
  container: string | undefined;
  containerKind: SymbolKind | undefined;
}

function parseBraceLanguage(text: string, masked: string, language: string): ParsedFile {
  const symbols: ParsedSymbol[] = [];
  const imports: string[] = [];
  const lines = masked.split("\n");
  const originalLines = text.split("\n");
  const state: DepthState = { depth: 0, container: undefined, containerKind: undefined };
  const containers: { depth: number; name: string; kind: SymbolKind }[] = [];
  const isRust = language === "rust";
  const isGo = language === "go";
  const isCFamily = language === "c" || language === "cpp";

  for (const [index, line] of lines.entries()) {
    const original = originalLines[index] ?? "";
    const trimmed = line.trim();
    if (trimmed === "") continue;

    // Imports.
    const tsImport = /\bfrom\s+(["'])([^"']+)\1/.exec(original);
    if (!tsImport) {
      const requireImport = /\brequire\(\s*(["'])([^"']+)\1\s*\)/.exec(original);
      if (requireImport?.[2]) imports.push(requireImport[2]);
    } else if (tsImport[2]) imports.push(tsImport[2]);
    if (isRust) {
      const use = /^\s*(?:pub\s+)?use\s+([^;]+);/.exec(line);
      if (use?.[1]) imports.push(use[1].trim());
    }
    if (isGo) {
      const goImport = /^\s*import\s+(?:\(\s*)?(?:[\w.]+\s+)?(["'])([^"']+)\1/.exec(original);
      if (goImport?.[2]) imports.push(goImport[2]);
    }
    if (isCFamily) {
      const include = /^\s*#\s*include\s*[<"]([^>"]+)[>"]/.exec(original);
      if (include?.[1]) imports.push(include[1]);
    }

    const depthBefore = state.depth;
    const container = containers.filter((entry) => entry.depth === depthBefore).at(-1);
    const declare = inclusiveDeclaration(trimmed, language);
    if (declare && depthBefore === 0) {
      symbols.push({
        name: declare.name,
        kind: declare.kind,
        line: index + 1,
        signature: normalizeSignature(original),
        exported: declare.exported,
      });
      if (declare.opensBlock) {
        containers.push({ depth: depthBefore + 1, name: declare.name, kind: declare.kind });
      }
    } else if (declare && depthBefore === 1 && container) {
      const methodKind: SymbolKind =
        container.kind === "class" ||
        container.kind === "struct" ||
        container.kind === "trait" ||
        container.kind === "interface"
          ? "method"
          : declare.kind;
      symbols.push({
        name: declare.name,
        kind: methodKind,
        line: index + 1,
        signature: normalizeSignature(original),
        container: container.name,
        exported: declare.exported,
      });
    }

    for (const char of trimmed) {
      if (char === "{") state.depth += 1;
      else if (char === "}") state.depth = Math.max(0, state.depth - 1);
    }
    while (containers.length > 0 && (containers.at(-1)?.depth ?? 0) > state.depth) containers.pop();
  }
  return { symbols, imports, refs: identifierCounts(masked) };
}

interface Declaration {
  name: string;
  kind: SymbolKind;
  exported: boolean;
  opensBlock: boolean;
}

function inclusiveDeclaration(trimmed: string, language: string): Declaration | undefined {
  const exported = /^\s*(export|pub)\b/.test(trimmed) || /^\s*pub(\([^)]*\))?\s/.test(trimmed);
  const opensBlock = trimmed.includes("{") || /:\s*$/.test(trimmed);
  const patterns: { kind: SymbolKind; re: RegExp }[] = [];
  if (language === "typescript" || language === "javascript") {
    patterns.push(
      { kind: "function", re: /^(?:export\s+)?(?:default\s+)?(?:async\s+)?function\s+([A-Za-z_$][\w$]*)/ },
      { kind: "class", re: /^(?:export\s+)?(?:default\s+)?(?:abstract\s+)?class\s+([A-Za-z_$][\w$]*)/ },
      { kind: "interface", re: /^(?:export\s+)?interface\s+([A-Za-z_$][\w$]*)/ },
      { kind: "type", re: /^(?:export\s+)?type\s+([A-Za-z_$][\w$]*)/ },
      { kind: "enum", re: /^(?:export\s+)?(?:const\s+)?enum\s+([A-Za-z_$][\w$]*)/ },
      { kind: "module", re: /^(?:export\s+)?namespace\s+([A-Za-z_$][\w$]*)/ },
      { kind: "const", re: /^(?:export\s+)?(?:const|let|var)\s+([A-Za-z_$][\w$]*)/ },
      {
        kind: "method",
        re: /^(?:(?:public|private|protected|static|async|readonly|get|set|override|abstract)\s+)*([A-Za-z_$][\w$]*)\s*(?:<[^>]*>)?\s*\([^;]*\)\s*(?::[^{]+)?\s*\{?$/,
      },
    );
  } else if (language === "rust") {
    patterns.push(
      {
        kind: "function",
        re: /^(?:pub(?:\([^)]*\))?\s+)?(?:async\s+)?(?:unsafe\s+)?(?:const\s+)?fn\s+([A-Za-z_][\w]*)/,
      },
      { kind: "struct", re: /^(?:pub(?:\([^)]*\))?\s+)?struct\s+([A-Za-z_][\w]*)/ },
      { kind: "enum", re: /^(?:pub(?:\([^)]*\))?\s+)?enum\s+([A-Za-z_][\w]*)/ },
      { kind: "trait", re: /^(?:pub(?:\([^)]*\))?\s+)?(?:unsafe\s+)?trait\s+([A-Za-z_][\w]*)/ },
      { kind: "type", re: /^(?:pub(?:\([^)]*\))?\s+)?type\s+([A-Za-z_][\w]*)/ },
      { kind: "const", re: /^(?:pub(?:\([^)]*\))?\s+)?(?:const|static)\s+([A-Za-z_][\w]*)/ },
      { kind: "module", re: /^(?:pub(?:\([^)]*\))?\s+)?mod\s+([A-Za-z_][\w]*)/ },
      { kind: "module", re: /^(?:pub\s+)?impl(?:<[^>]*>)?\s+([A-Za-z_][\w:<>]*)/ },
    );
  } else if (language === "go") {
    patterns.push(
      { kind: "function", re: /^func\s+(?:\([^)]*\)\s*)?([A-Za-z_][\w]*)/ },
      { kind: "type", re: /^type\s+([A-Za-z_][\w]*)/ },
      { kind: "const", re: /^(?:const|var)\s+([A-Za-z_][\w]*)/ },
    );
  } else if (language === "c" || language === "cpp") {
    patterns.push(
      { kind: "struct", re: /^(?:typedef\s+)?struct\s+([A-Za-z_][\w]*)/ },
      { kind: "class", re: /^class\s+([A-Za-z_][\w]*)/ },
      { kind: "enum", re: /^(?:typedef\s+)?enum(?:\s+class)?\s+([A-Za-z_][\w]*)/ },
      { kind: "type", re: /^(?:typedef|using)\b[^;]*?\b([A-Za-z_][\w]*)\s*(?:=|;)/ },
      { kind: "module", re: /^namespace\s+([A-Za-z_][\w]*)/ },
      {
        kind: "function",
        re: /^(?:[\w:<>,~*&\s]+\s+)?([A-Za-z_~][\w:~]*)\s*\([^;{}]*\)\s*(?:const\s*)?(?:noexcept\s*)?(?:override\s*)?\{?$/,
      },
    );
  } else if (language === "java" || language === "kotlin" || language === "csharp" || language === "swift") {
    patterns.push(
      {
        kind: "class",
        re: /^(?:export\s+)?(?:public\s+|private\s+|protected\s+|internal\s+|open\s+|data\s+|final\s+|abstract\s+)*class\s+([A-Za-z_][\w]*)/,
      },
      { kind: "interface", re: /^(?:public\s+|private\s+|protected\s+)?interface\s+([A-Za-z_][\w]*)/ },
      { kind: "enum", re: /^(?:public\s+|private\s+|protected\s+)?enum\s+([A-Za-z_][\w]*)/ },
      { kind: "type", re: /^(?:public\s+|private\s+|protected\s+)?(?:record|struct)\s+([A-Za-z_][\w]*)/ },
      {
        kind: "function",
        re: /^(?:public\s+|private\s+|protected\s+|internal\s+|static\s+|final\s+|override\s+|suspend\s+|async\s+)*[A-Za-z_<>,.? ]+\s+([A-Za-z_][\w]*)\s*\([^;]*\)\s*(?:throws [^{]+)?\{?$/,
      },
    );
  } else {
    // Generic C-like fallback.
    patterns.push(
      { kind: "function", re: /^(?:[\w:<>,~*&\s]+\s+)?([A-Za-z_][\w]*)\s*\([^;{}]*\)\s*\{?$/ },
      { kind: "class", re: /^(?:export\s+)?(?:class|struct|interface|trait|enum|type)\s+([A-Za-z_][\w]*)/ },
    );
  }
  for (const pattern of patterns) {
    const match = pattern.re.exec(trimmed);
    const name = match?.[1];
    if (
      !name ||
      name === "if" ||
      name === "for" ||
      name === "while" ||
      name === "switch" ||
      name === "return" ||
      name === "constructor"
    ) {
      continue;
    }
    return { name, kind: pattern.kind, exported, opensBlock: opensBlock || trimmed.includes("{") };
  }
  return undefined;
}

function parseIndentLanguage(
  text: string,
  masked: string,
  language: "python" | "ruby" | "shell" | "nix" | "markdown",
): ParsedFile {
  const symbols: ParsedSymbol[] = [];
  const imports: string[] = [];
  const lines = masked.split("\n");
  const originalLines = text.split("\n");
  let container: string | undefined;
  let containerIndent = -1;

  for (const [index, line] of lines.entries()) {
    const trimmed = line.trim();
    if (trimmed === "") continue;
    const original = originalLines[index] ?? "";
    const indent = /^\s*/.exec(line)?.[0].length ?? 0;

    if (language === "python") {
      const imported = /^\s*(?:from\s+([\w.]+)\s+import|import\s+([\w.]+))/.exec(line);
      if (imported) imports.push(imported[1] ?? imported[2] ?? "");
      const cls = /^\s*class\s+([A-Za-z_]\w*)/.exec(line);
      const def = /^\s*(?:async\s+)?def\s+([A-Za-z_]\w*)/.exec(line);
      if (cls?.[1]) {
        symbols.push({
          name: cls[1],
          kind: "class",
          line: index + 1,
          signature: normalizeSignature(original),
          exported: !cls[1].startsWith("_"),
        });
        if (indent === 0) {
          container = cls[1];
          containerIndent = indent;
        }
      } else if (def?.[1]) {
        const isMethod = container !== undefined && indent > containerIndent;
        symbols.push({
          name: def[1],
          kind: isMethod ? "method" : "function",
          line: index + 1,
          signature: normalizeSignature(original),
          ...(isMethod ? { container } : {}),
          exported: !def[1].startsWith("_"),
        });
      }
      continue;
    }
    if (language === "ruby") {
      const imported = /^\s*require(?:_relative)?\s+["']([^"']+)["']/.exec(original);
      if (imported?.[1]) imports.push(imported[1]);
      const module = /^\s*(?:class|module)\s+([A-Za-z_]\w*)/.exec(line);
      const def = /^\s*def\s+(?:self\.)?([A-Za-z_]\w*[?!=]?)/.exec(line);
      if (module?.[1]) {
        symbols.push({
          name: module[1],
          kind: "class",
          line: index + 1,
          signature: normalizeSignature(original),
          exported: true,
        });
      } else if (def?.[1]) {
        symbols.push({
          name: def[1],
          kind: indent > 0 ? "method" : "function",
          line: index + 1,
          signature: normalizeSignature(original),
          exported: true,
        });
      }
      continue;
    }
    if (language === "shell") {
      const fn = /^\s*(?:function\s+)?([A-Za-z_][\w-]*)\s*\(\)\s*\{?/.exec(line);
      const source = /^\s*(?:source|\.)\s+["']?([^"'\s]+)/.exec(original);
      if (source?.[1]) imports.push(source[1]);
      if (fn?.[1]) {
        symbols.push({
          name: fn[1],
          kind: "function",
          line: index + 1,
          signature: normalizeSignature(original),
          exported: true,
        });
      }
      continue;
    }
    if (language === "nix") {
      const imported = /^\s*(?:import|with)\s+([^;]+);/.exec(line);
      if (imported?.[1]) imports.push(imported[1].trim());
      const attr = /^\s*(?:let\s+)?([A-Za-z_][\w'-]*)\s*=/.exec(line);
      const fn = /^\s*([A-Za-z_][\w'-]*)\s*=\s*(?:args\s*:\s*)?\{?/.exec(line);
      if (attr?.[1] || fn?.[1]) {
        const name = attr?.[1] ?? fn?.[1] ?? "";
        if (name !== "")
          symbols.push({
            name,
            kind: "const",
            line: index + 1,
            signature: normalizeSignature(original),
            exported: true,
          });
      }
      continue;
    }
    const heading = /^(#{1,6})\s+(.+)$/.exec(line);
    if (heading?.[2]) {
      symbols.push({
        name: heading[2].trim(),
        kind: "module",
        line: index + 1,
        signature: `${heading[1] ?? "#"} ${heading[2].trim()}`,
        exported: true,
      });
    }
  }
  return { symbols, imports, refs: identifierCounts(masked) };
}

function languageFor(path: string): { id: string; noise: "c" | "hash" | "nix" } | undefined {
  const ext = extensionOf(path);
  if (CLike.includes(ext)) {
    if (ext === ".rs") return { id: "rust", noise: "c" };
    if (ext === ".go") return { id: "go", noise: "c" };
    if ([".c", ".h", ".cc", ".cpp", ".cxx", ".hh", ".hpp", ".hxx"].includes(ext)) return { id: "cpp", noise: "c" };
    if ([".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs"].includes(ext))
      return { id: "typescript", noise: "c" };
    if (ext === ".java") return { id: "java", noise: "c" };
    if (ext === ".kt" || ext === ".kts") return { id: "kotlin", noise: "c" };
    if (ext === ".cs") return { id: "csharp", noise: "c" };
    if (ext === ".swift") return { id: "swift", noise: "c" };
    if (ext === ".zig") return { id: "cpp", noise: "c" };
  }
  if (Python.includes(ext)) return { id: "python", noise: "hash" };
  if (Ruby.includes(ext)) return { id: "ruby", noise: "hash" };
  if (Shell.includes(ext)) return { id: "shell", noise: "hash" };
  if (Nix.includes(ext)) return { id: "nix", noise: "nix" };
  if (Markdown.includes(ext)) return { id: "markdown", noise: "hash" };
  return undefined;
}

/** Built-in conservative scanner (top-level + one level of methods). */
export const builtinAdapter: ParserAdapter = {
  id: "builtin",
  extensions: [...CLike, ...Python, ...Ruby, ...Shell, ...Nix, ...Markdown],
  parse(path, text) {
    const language = languageFor(path);
    if (!language) return { symbols: [], imports: [], refs: {} };
    const masked = maskNoise(text, language.noise);
    if (
      language.id === "python" ||
      language.id === "ruby" ||
      language.id === "shell" ||
      language.id === "nix" ||
      language.id === "markdown"
    ) {
      return parseIndentLanguage(text, masked, language.id);
    }
    return parseBraceLanguage(text, masked, language.id);
  },
};

export const ADAPTERS: readonly ParserAdapter[] = [builtinAdapter];

export function adapterFor(path: string, id = "auto"): ParserAdapter | undefined {
  if (id !== "auto") return ADAPTERS.find((adapter) => adapter.id === id);
  return ADAPTERS.find((adapter) => adapter.extensions.includes(extensionOf(path)));
}

export function languageIdForPath(path: string): string | undefined {
  return languageFor(path)?.id;
}
