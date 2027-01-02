const TURN_MS = 100;
const MAX_TURN_MS = 600;

export class DocumentLiveTurns {
  private holder: { id: string; timer: ReturnType<typeof setTimeout> } | null = null;
  private readonly held = new Map<string, () => void>();
  private readonly misses = new Map<string, number>();

  enter(id: string, retry: () => void): boolean {
    if (!this.holder || this.holder.id === id) return true;
    this.held.set(id, retry);
    return false;
  }

  giveNext(id: string): void {
    const misses = (this.misses.get(id) ?? 0) + 1;
    this.misses.set(id, misses);
    if (this.holder) clearTimeout(this.holder.timer);
    const timer = setTimeout(() => this.release(), Math.min(TURN_MS * misses, MAX_TURN_MS));
    timer.unref?.();
    this.holder = { id, timer };
  }

  finish(id: string): void {
    this.misses.delete(id);
    if (this.holder?.id === id) this.release();
  }

  leave(id: string): void {
    this.held.delete(id);
    this.finish(id);
  }

  clear(): void {
    if (this.holder) clearTimeout(this.holder.timer);
    this.holder = null;
    this.held.clear();
    this.misses.clear();
  }

  private release(): void {
    if (this.holder) clearTimeout(this.holder.timer);
    this.holder = null;
    for (const [id, retry] of this.held) {
      if (this.holder) return;
      this.held.delete(id);
      retry();
    }
  }
}
