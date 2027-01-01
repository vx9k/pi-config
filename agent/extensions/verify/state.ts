// state.ts — retry counter and dirty-file tracking (pure).

export class VerificationState {
  private attempts = 0;
  private readonly dirtyFiles = new Set<string>();

  get failedAttempts(): number {
    return this.attempts;
  }

  get dirty(): string[] {
    return [...this.dirtyFiles].sort();
  }

  get hasDirty(): boolean {
    return this.dirtyFiles.size > 0;
  }

  markDirty(files: readonly string[]): void {
    for (const file of files) if (file !== "") this.dirtyFiles.add(file);
  }

  clearDirty(): void {
    this.dirtyFiles.clear();
  }

  canRun(maxAttempts: number): boolean {
    return this.attempts < maxAttempts;
  }

  recordFailure(): number {
    this.attempts += 1;
    return this.attempts;
  }

  recordSuccess(): void {
    this.attempts = 0;
    this.dirtyFiles.clear();
  }

  reset(): void {
    this.attempts = 0;
    this.dirtyFiles.clear();
  }
}
