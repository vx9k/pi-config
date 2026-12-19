// uritemplate.ts — RFC 6570 URI template expansion (level 3 subset).
//
// MCP resource templates are RFC 6570 templates; expanding them client-side
// lets the model pass variable values instead of hand-building a URI (and
// getting the encoding wrong). Supported: simple (`{var}`), reserved (`{+var}`),
// fragment (`{#var}`), label (`{.var}`), path (`{/var}`), parameter (`{;var}`)
// and query (`{?var}` / `{&var}`) operators, lists, maps, `*` explode and
// `:prefix` truncation. Pure, no I/O.

export class UriTemplateError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "UriTemplateError";
  }
}

export type TemplateValue =
  | string
  | number
  | boolean
  | readonly (string | number | boolean)[]
  | Readonly<Record<string, string | number | boolean>>;

export type TemplateVariables = Readonly<Record<string, TemplateValue | undefined>>;

const UNRESERVED = /[A-Za-z0-9\-._~]/;
const RESERVED = /[:/?#[\]@!$&'()*+,;=]/;

function pctEncode(value: string, allowReserved: boolean): string {
  let out = "";
  for (const char of value) {
    if (UNRESERVED.test(char) || (allowReserved && RESERVED.test(char))) {
      out += char;
      continue;
    }
    const bytes = Buffer.from(char, "utf8");
    for (const byte of bytes) out += `%${byte.toString(16).toUpperCase().padStart(2, "0")}`;
  }
  return out;
}

function scalarText(value: string | number | boolean): string {
  return typeof value === "string" ? value : String(value);
}

function isList(value: TemplateValue): value is readonly (string | number | boolean)[] {
  return Array.isArray(value);
}

function isMap(value: TemplateValue): value is Readonly<Record<string, string | number | boolean>> {
  return typeof value === "object" && !Array.isArray(value);
}

interface VariableSpec {
  name: string;
  explode: boolean;
  prefix: number | undefined;
}

function parseVarSpec(raw: string): VariableSpec {
  let name = raw;
  let explode = false;
  let prefix: number | undefined;
  if (name.endsWith("*")) {
    explode = true;
    name = name.slice(0, -1);
  } else {
    const colon = name.lastIndexOf(":");
    if (colon > 0) {
      const rawPrefix = name.slice(colon + 1);
      if (!/^[1-9][0-9]{0,2}$/.test(rawPrefix)) {
        throw new UriTemplateError(`invalid prefix modifier in "${raw}"`);
      }
      prefix = Number(rawPrefix);
      name = name.slice(0, colon);
    }
  }
  if (!/^[A-Za-z0-9_][A-Za-z0-9_.]*$/.test(name)) {
    throw new UriTemplateError(`invalid variable name "${name}"`);
  }
  return { name, explode, prefix };
}

function expandSimple(operator: string, spec: VariableSpec, value: TemplateValue): string {
  const allowReserved = operator === "+" || operator === "#";
  const encoded = (raw: string): string => {
    const text = spec.prefix === undefined ? raw : Array.from(raw).slice(0, spec.prefix).join("");
    return pctEncode(text, allowReserved);
  };
  if (isList(value)) {
    if (spec.explode) {
      const separator =
        operator === "" ? "," : operator === "#" ? "," : operator === "." ? "." : operator === "/" ? "/" : ",";
      return value.map((entry) => encoded(scalarText(entry))).join(separator);
    }
    return value.map((entry) => encoded(scalarText(entry))).join(",");
  }
  if (isMap(value)) {
    const entries = Object.entries(value);
    if (spec.explode) {
      const separator = operator === "." ? "." : operator === "/" ? "/" : ",";
      return entries.map(([key, entry]) => `${pctEncode(key, false)}=${encoded(scalarText(entry))}`).join(separator);
    }
    return entries.map(([key, entry]) => `${pctEncode(key, false)},${encoded(scalarText(entry))}`).join(",");
  }
  return encoded(scalarText(value));
}

function expandVariable(operator: string, spec: VariableSpec, value: TemplateValue): string {
  const encodedKey = pctEncode(spec.name, false);
  const encoded = (raw: string): string => pctEncode(raw, operator === "+" || operator === "#");
  const scalar = typeof value === "object" ? "" : encoded(scalarText(value));

  switch (operator) {
    case "":
      return expandSimple(operator, spec, value);
    case "+":
    case "#":
      return expandSimple(operator, spec, value);
    case ".":
    case "/": {
      const separator = operator;
      if (isList(value)) {
        return spec.explode
          ? value.map((entry) => separator + encoded(scalarText(entry))).join("")
          : separator + value.map((entry) => encoded(scalarText(entry))).join(",");
      }
      if (isMap(value)) {
        const entries = Object.entries(value);
        if (spec.explode) {
          return entries.map(([key, entry]) => `${separator}${encoded(key)}=${encoded(scalarText(entry))}`).join("");
        }
        return separator + entries.map(([key, entry]) => `${encoded(key)},${encoded(scalarText(entry))}`).join(",");
      }
      return separator + scalar;
    }
    case ";": {
      if (isList(value)) {
        return `;${encodedKey}=${value.map((entry) => encoded(scalarText(entry))).join(",")}`;
      }
      if (isMap(value)) {
        const entries = Object.entries(value);
        if (spec.explode) {
          return entries.map(([key, entry]) => `;${encoded(key)}=${encoded(scalarText(entry))}`).join("");
        }
        return `;${encodedKey}=${entries.map(([key, entry]) => `${encoded(key)},${encoded(scalarText(entry))}`).join(",")}`;
      }
      const text = encoded(scalarText(value));
      return text === "" ? `;${encodedKey}` : `;${encodedKey}=${text}`;
    }
    case "?":
    case "&": {
      const parts: string[] = [];
      if (isList(value)) {
        for (const entry of value) parts.push(`${encodedKey}=${encoded(scalarText(entry))}`);
      } else if (isMap(value)) {
        const entries = Object.entries(value);
        if (spec.explode) {
          for (const [key, entry] of entries) parts.push(`${encoded(key)}=${encoded(scalarText(entry))}`);
        } else {
          parts.push(
            `${encodedKey}=${entries.map(([key, entry]) => `${encoded(key)},${encoded(scalarText(entry))}`).join(",")}`,
          );
        }
      } else {
        parts.push(`${encodedKey}=${scalar}`);
      }
      return parts.join("&");
    }
    default:
      throw new UriTemplateError(`unsupported URI template operator "${operator}"`);
  }
}

/**
 * Expand an RFC 6570 template. Undefined variables are omitted (and their
 * leading operator is not emitted), as the RFC requires.
 */
export function expandUriTemplate(template: string, variables: TemplateVariables): string {
  let out = "";
  let index = 0;
  while (index < template.length) {
    const open = template.indexOf("{", index);
    if (open === -1) {
      out += template.slice(index);
      break;
    }
    out += template.slice(index, open);
    const close = template.indexOf("}", open);
    if (close === -1) throw new UriTemplateError(`unterminated expression in "${template}"`);
    const expression = template.slice(open + 1, close);
    if (expression === "") throw new UriTemplateError("empty expression");
    const operator = expression.charAt(0);
    const isOperator = "+\u0023./;?&".includes(operator);
    const body = isOperator ? expression.slice(1) : expression;
    if (body === "") throw new UriTemplateError(`expression "${expression}" has no variables`);
    const specs = body.split(",").map(parseVarSpec);
    const segments: string[] = [];
    for (const spec of specs) {
      const value = variables[spec.name];
      if (value === undefined) continue;
      const segment = expandVariable(isOperator ? operator : "", spec, value);
      if (segment !== "") segments.push(segment);
    }
    if (operator === "?" || operator === "&") {
      if (segments.length > 0) out += `${operator}${segments.join("&")}`;
    } else if (operator === "#") {
      if (segments.length > 0) out += `#${segments.join("")}`;
    } else {
      out += segments.join("");
    }
    index = close + 1;
  }
  return out;
}

/** List the variable names a template references (for schema/validation help). */
export function uriTemplateVariables(template: string): string[] {
  const names: string[] = [];
  const regex = /\{([^}]*)\}/g;
  let match = regex.exec(template);
  while (match) {
    const expression = match[1] ?? "";
    const operator = expression.charAt(0);
    const body = "+\u0023./;?&".includes(operator) ? expression.slice(1) : expression;
    for (const raw of body.split(",")) {
      if (raw === "") continue;
      try {
        const spec = parseVarSpec(raw);
        if (!names.includes(spec.name)) names.push(spec.name);
      } catch {
        // Ignore malformed specs here; expansion reports them with context.
      }
    }
    match = regex.exec(template);
  }
  return names;
}
