// ringbuffer.ts — bounded buffers for subprocess diagnostics.
//
// Long-lived servers (MCP stdio, LSP) write to stderr forever. Keeping the
// whole stream would grow without bound; keeping only a byte tail loses line
// boundaries. This buffer keeps the last N complete lines plus a byte cap, so
// crash reports and `/logs` output show readable recent context.

export class RingBuffer<T> {
  private readonly items: T[] = [];
  private readonly capacity: number;

  constructor(capacity: number) {
    this.capacity = Math.max(1, capacity);
  }

  push(item: T): void {
    this.items.push(item);
    if (this.items.length > this.capacity) this.items.shift();
  }

  toArray(): T[] {
    return [...this.items];
  }

  get size(): number {
    return this.items.length;
  }

  clear(): void {
    this.items.length = 0;
  }
}

/**
 * Accumulates a text stream and keeps the last `maxLines` complete lines,
 * capped at `maxBytes`. Partial lines are kept until the stream flushes them.
 */
export class LineRingBuffer {
  private readonly lines: RingBuffer<string>;
  private pending = "";
  private bytes = 0;
  private readonly maxLines: number;
  private readonly maxBytes: number;

  constructor(maxLines = 200, maxBytes = 64 * 1024) {
    this.maxLines = Math.max(1, maxLines);
    this.maxBytes = Math.max(1024, maxBytes);
    this.lines = new RingBuffer<string>(this.maxLines);
  }

  private discardOverflow(): void {
    while (this.bytes > this.maxBytes && this.lines.size > 1) {
      const all = this.lines.toArray();
      const dropped = all.shift();
      if (dropped === undefined) break;
      this.bytes -= Buffer.byteLength(dropped, "utf8") + 1;
      const kept = new RingBuffer<string>(this.maxLines);
      for (const line of all) kept.push(line);
      this.lines.clear();
      for (const line of kept.toArray()) this.lines.push(line);
    }
  }

  push(chunk: string): void {
    this.pending += chunk;
    const parts = this.pending.split(/\r?\n/);
    this.pending = parts.pop() ?? "";
    for (const line of parts) {
      this.lines.push(line);
      this.bytes += Buffer.byteLength(line, "utf8") + 1;
    }
    this.discardOverflow();
  }

  /** Complete lines plus the current partial line (when non-empty). */
  toLines(): string[] {
    const lines = this.lines.toArray();
    if (this.pending !== "") lines.push(this.pending);
    return lines;
  }

  toString(): string {
    return this.toLines().join("\n");
  }

  /** Last `count` lines, joined for an error message. */
  tail(count = 20): string {
    return this.toLines().slice(-count).join("\n");
  }

  get byteLength(): number {
    return this.bytes;
  }

  clear(): void {
    this.lines.clear();
    this.pending = "";
    this.bytes = 0;
  }
}
