// Measured durations of titles. Stored runtimes are rounded or averages and would cut films short.

/** `fileOf` is null for an unknown title. `probe` gives seconds. Any of the three may fail. */
export interface DurationDeps {
  now(): number;
  fileOf(mediaId: number): string | null;
  stat(file: string): Promise<{ size: number; mtimeMs: number }>;
  probe(file: string): Promise<number>;
}

interface Title { seconds: number; usedAt: number; retries: number; retryAt: number | null }

const RETRY_AFTER = 5000;
/** Rooms ask several times a second. After a pause this long somebody new asks, so the file is looked at again. */
const IDLE = 10_000;
const FILES_KEPT = 500;

export class Durations {
  private readonly titles = new Map<number, Title>();
  /** By path, size and mtime, so that a replaced file is measured again. */
  private readonly files = new Map<string, Promise<number>>();

  constructor(private readonly deps: DurationDeps) {}

  /** Seconds, or 0 until known. Asking starts the measurement; it never throws. */
  get(mediaId: number): number {
    const now = this.deps.now();
    let t = this.titles.get(mediaId);
    if (!t || now - t.usedAt > IDLE) {
      for (const [id, old] of this.titles) if (now - old.usedAt > IDLE) this.titles.delete(id);
      t = { seconds: 0, usedAt: now, retries: 1, retryAt: null };
      this.titles.set(mediaId, t);
      void this.measure(mediaId, t);
    } else if (t.retryAt !== null && now >= t.retryAt) {
      t.retryAt = null;
      void this.measure(mediaId, t);
    }
    t.usedAt = now;
    return t.seconds;
  }

  private async measure(mediaId: number, t: Title): Promise<void> {
    try {
      const file = this.deps.fileOf(mediaId);
      if (file === null) throw new Error('unknown title');
      const { size, mtimeMs } = await this.deps.stat(file);
      t.seconds = await this.measured(`${file}\0${size}\0${mtimeMs}`, file);
    } catch {
      if (t.retries-- > 0) t.retryAt = this.deps.now() + RETRY_AFTER;
    }
  }

  private measured(key: string, file: string): Promise<number> {
    const known = this.files.get(key);
    if (known) return known;
    const probing = this.deps.probe(file).then((s) => {
      if (!Number.isFinite(s) || s <= 0) throw new Error('no duration');
      return s;
    });
    if (this.files.size >= FILES_KEPT) this.files.delete(this.files.keys().next().value as string);
    this.files.set(key, probing);
    probing.catch(() => this.files.delete(key)); // a failure is not kept
    return probing;
  }
}
