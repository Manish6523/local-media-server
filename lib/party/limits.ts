/** At most `max` in any `ms`, for each key. What is refused does not count. */
export class Limit {
  private readonly taken = new Map<string, number[]>();

  constructor(private readonly max: number, private readonly ms: number, private readonly now: () => number) {}

  /** For all of the keys, or for none. */
  take(...keys: string[]): boolean {
    if (!keys.every((key) => this.allows(key))) return false;
    for (const key of keys) {
      const recent = this.recent(key);
      recent.push(this.now());
      if (!this.taken.has(key)) this.prune();
      this.taken.set(key, recent);
    }
    return true;
  }

  allows(key: string): boolean {
    return this.recent(key).length < this.max;
  }

  private recent(key: string): number[] {
    const now = this.now();
    return (this.taken.get(key) ?? []).filter((at) => now - at < this.ms);
  }

  /** Nobody says when a key is done with, so the idle ones go whenever a new one comes. */
  private prune(): void {
    const now = this.now();
    for (const [key, times] of this.taken) if (now - times[times.length - 1] >= this.ms) this.taken.delete(key);
  }
}
