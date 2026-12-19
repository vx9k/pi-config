// contract.ts — strict, token-bounded return contract for read-only sub-agents.

export interface SubagentFinding {
  claim: string;
  path: string | undefined;
  line: number | undefined;
  evidence: string | undefined;
}

export interface SubagentResult {
  findings: SubagentFinding[];
  uncertainties: string[];
  files: string[];
  structured: boolean;
  raw: string;
}

export const CONTRACT_INSTRUCTION = [
  "Return ONLY a JSON object (no prose outside it) with this shape:",
  '{"findings":[{"claim":"...","path":"repo/relative/path","line":123,"evidence":"short quote"}],',
  '"uncertainties":["..."],"files":["repo/relative/path"]}',
  "Keep every claim grounded in a file you actually read; use path:line pointers.",
  "If you cannot verify something, put it in uncertainties instead of guessing.",
].join("\n");

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function bounded(text: string, max: number): string {
  const normalized = text.replace(/\s+/g, " ").trim();
  return normalized.length <= max ? normalized : `${normalized.slice(0, Math.max(0, max - 1))}…`;
}

function extractJson(text: string): unknown {
  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(text);
  const candidate = fenced?.[1] ?? text;
  const start = candidate.indexOf("{");
  const end = candidate.lastIndexOf("}");
  if (start === -1 || end <= start) return undefined;
  try {
    return JSON.parse(candidate.slice(start, end + 1)) as unknown;
  } catch {
    return undefined;
  }
}

export function parseSubagentResult(text: string): SubagentResult {
  const parsed = extractJson(text);
  if (!isRecord(parsed)) {
    return {
      findings: [],
      uncertainties: [bounded(text === "" ? "sub-agent returned no structured findings" : `no structured findings: `, 800)],
      files: [],
      structured: false,
      raw: text,
    };
  }
  const findings: SubagentFinding[] = [];
  if (Array.isArray(parsed["findings"])) {
    for (const raw of parsed["findings"].slice(0, 40)) {
      if (!isRecord(raw) || typeof raw["claim"] !== "string") continue;
      findings.push({
        claim: bounded(raw["claim"], 500),
        path: typeof raw["path"] === "string" ? raw["path"] : undefined,
        line: typeof raw["line"] === "number" ? raw["line"] : undefined,
        evidence: typeof raw["evidence"] === "string" ? bounded(raw["evidence"], 300) : undefined,
      });
    }
  }
  const uncertainties = Array.isArray(parsed["uncertainties"])
    ? parsed["uncertainties"]
        .filter((entry): entry is string => typeof entry === "string")
        .slice(0, 20)
        .map((entry) => bounded(entry, 400))
    : [];
  const files = Array.isArray(parsed["files"])
    ? parsed["files"]
        .filter((entry): entry is string => typeof entry === "string")
        .slice(0, 50)
    : [];
  return { findings, uncertainties, files, structured: true, raw: text };
}

export function formatSubagentResult(action: string, result: SubagentResult, maxChars = 6000): string {
  const lines = [`Sub-agent ${action}: ${String(result.findings.length)} finding(s)`];
  for (const finding of result.findings) {
    const pointer = finding.path
      ? `${finding.path}${finding.line !== undefined ? `:${String(finding.line)}` : ""}`
      : "?";
    lines.push(`- ${pointer} — ${finding.claim}${finding.evidence ? `\n  evidence: ${finding.evidence}` : ""}`);
  }
  if (result.uncertainties.length > 0) {
    lines.push("Uncertainties:");
    for (const uncertainty of result.uncertainties) lines.push(`- ${uncertainty}`);
  }
  if (result.files.length > 0) lines.push(`Files: ${result.files.join(", ")}`);
  let text = lines.join("\n");
  if (text.length > maxChars) text = `${text.slice(0, Math.max(0, maxChars - 1))}…`;
  return text;
}
