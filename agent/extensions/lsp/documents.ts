// documents.ts — strict LSP document lifecycle (didOpen/didChange/didSave/didClose).
//
// LSP requires monotonically increasing document versions and exactly one
// didOpen per open document. Getting this wrong makes servers serve stale
// diagnostics or reject changes, so the lifecycle lives in one tested place
// instead of being spread across request helpers.

export interface OpenDocumentState {
  uri: string;
  version: number;
  text: string;
  languageId: string;
  /** Last version sent with didSave, if any. */
  savedVersion?: number | undefined;
}

export type DocumentEvent =
  | { kind: "open"; uri: string; version: number; text: string; languageId: string }
  | { kind: "change"; uri: string; version: number; text: string; languageId: string }
  | { kind: "save"; uri: string; version: number; text: string };

export class DocumentTracker {
  private readonly documentsMap = new Map<string, OpenDocumentState>();

  get size(): number {
    return this.documentsMap.size;
  }

  get(uri: string): OpenDocumentState | undefined {
    const state = this.documentsMap.get(uri);
    return state ? { ...state } : undefined;
  }

  entries(): OpenDocumentState[] {
    return [...this.documentsMap.values()].map((state) => ({ ...state }));
  }

  /**
   * Open a document, or bump its version when the content/language changed.
   * Returns undefined when the document is already open with the same content.
   */
  sync(uri: string, text: string, languageId: string): DocumentEvent | undefined {
    const existing = this.documentsMap.get(uri);
    if (!existing) {
      const state: OpenDocumentState = { uri, version: 1, text, languageId };
      this.documentsMap.set(uri, state);
      return { kind: "open", uri, version: state.version, text, languageId };
    }
    if (existing.text === text && existing.languageId === languageId) return undefined;
    existing.version += 1;
    existing.text = text;
    existing.languageId = languageId;
    return { kind: "change", uri, version: existing.version, text, languageId };
  }

  /** Mark the current version as saved; returns undefined when already saved. */
  save(uri: string): DocumentEvent | undefined {
    const existing = this.documentsMap.get(uri);
    if (!existing) return undefined;
    if (existing.savedVersion === existing.version) return undefined;
    existing.savedVersion = existing.version;
    return { kind: "save", uri, version: existing.version, text: existing.text };
  }

  /** Close a document. Returns false when it was not open. */
  close(uri: string): boolean {
    return this.documentsMap.delete(uri);
  }

  clear(): void {
    this.documentsMap.clear();
  }
}
