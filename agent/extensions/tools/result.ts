// result.ts — shared shapes for the efficient search backends.

export interface TextContent {
  type: "text";
  text: string;
}

export interface BackendResult {
  content: TextContent[];
  isError?: boolean;
  details?: Record<string, unknown>;
}

/** Present a path relative to the session cwd when it lives inside it. */
export function displayPath(path: string, cwd: string): string {
  const prefix = cwd.endsWith("/") ? cwd : `${cwd}/`;
  return path.startsWith(prefix) ? path.slice(prefix.length) : path;
}
