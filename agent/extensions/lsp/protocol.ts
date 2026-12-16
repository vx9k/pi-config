// protocol.ts — LSP base protocol (Content-Length framing). Pure Node.

export const MAX_MESSAGE_BYTES = 32 * 1024 * 1024;
export const MAX_HEADER_BYTES = 64 * 1024;

export function encodeLspMessage(message: unknown): Buffer {
  const body = Buffer.from(JSON.stringify(message), "utf8");
  const header = Buffer.from(`Content-Length: ${body.length}\r\n\r\n`, "ascii");
  return Buffer.concat([header, body]);
}

export class LspMessageParser {
  private buffer: Buffer = Buffer.alloc(0);
  private readonly maxBytes: number;

  constructor(maxBytes = MAX_MESSAGE_BYTES) {
    this.maxBytes = maxBytes;
  }

  push(chunk: Buffer | Uint8Array): unknown[] {
    if (chunk.length > 0) {
      const incoming = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      this.buffer = this.buffer.length === 0 ? incoming : Buffer.concat([this.buffer, incoming]);
    }
    const messages: unknown[] = [];
    while (true) {
      const headerEnd = this.buffer.indexOf("\r\n\r\n");
      if (headerEnd === -1) {
        if (this.buffer.length > MAX_HEADER_BYTES) {
          throw new Error(`LSP protocol error: header exceeds ${MAX_HEADER_BYTES} bytes`);
        }
        break;
      }
      if (headerEnd > MAX_HEADER_BYTES) {
        throw new Error(`LSP protocol error: header exceeds ${MAX_HEADER_BYTES} bytes`);
      }
      const headerText = this.buffer.subarray(0, headerEnd).toString("ascii");
      let contentLength: number | undefined;
      for (const line of headerText.split("\r\n")) {
        const idx = line.indexOf(":");
        if (idx === -1) continue;
        const name = line.slice(0, idx).trim().toLowerCase();
        if (name === "content-length") {
          const raw = line.slice(idx + 1).trim();
          if (!/^\d+$/.test(raw)) throw new Error(`LSP protocol error: invalid Content-Length "${raw}"`);
          contentLength = Number(raw);
        }
      }
      if (contentLength === undefined) {
        throw new Error("LSP protocol error: missing Content-Length header");
      }
      if (contentLength > this.maxBytes) {
        throw new Error(`LSP message too large: ${contentLength} bytes (max ${this.maxBytes})`);
      }
      const total = headerEnd + 4 + contentLength;
      if (this.buffer.length < total) break;
      const body = this.buffer.subarray(headerEnd + 4, total).toString("utf8");
      this.buffer = this.buffer.subarray(total);
      try {
        messages.push(JSON.parse(body));
      } catch (err) {
        throw new Error(`LSP protocol error: invalid JSON body: ${err instanceof Error ? err.message : String(err)}`, {
          cause: err,
        });
      }
      if (this.buffer.length > MAX_MESSAGE_BYTES + MAX_HEADER_BYTES) {
        throw new Error(`LSP protocol error: buffered data exceeds limit (${this.buffer.length} bytes)`);
      }
    }
    return messages;
  }

  get bufferedBytes(): number {
    return this.buffer.length;
  }
}
