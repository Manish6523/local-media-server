/** At most `max` in any `ms`, for each key. What is refused does not count. */
export class Limit {
  private readonly taken = new Map<string, number[]>();

  constructor(private readonly max: number, private readonly ms: number, private readonly now: () => number) {}

  take(key: string): boolean {
    const now = this.now();
    const recent = (this.taken.get(key) ?? []).filter((at) => now - at < this.ms);
    const ok = recent.length < this.max;
    if (ok) recent.push(now);
    if (!this.taken.has(key)) this.prune(now);
    this.taken.set(key, recent);
    return ok;
  }

  /** Nobody says when a key is done with, so the idle ones go whenever a new one comes. */
  private prune(now: number): void {
    for (const [key, times] of this.taken) if (now - times[times.length - 1] >= this.ms) this.taken.delete(key);
  }
}
