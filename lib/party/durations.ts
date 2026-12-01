// Measured durations of titles. Stored runtimes are rounded or averages and would cut films short.

/** `fileOf` is null for an unknown title. `probe` gives seconds. Any of the three may fail. */
export interface DurationDeps {
  now(): number;
  fileOf(mediaId: number): string | null;
  stat(file: string): Promise<{ size: number; mtimeMs: number }>;
  probe(file: string): Promise<number>;
  /** ms that `stat` and `probe` each may take. */
  limit?: number;
}

interface Title { seconds: number; usedAt: number; retries: number; retryAt: number | null }

export const MEASURE_LIMIT = 30_000;
const RETRY_AFTER = 5000;
/** Rooms ask several times a second. After a pause this long somebody new asks, so the file is looked at again. */
const IDLE = 10_000;
const FILES_KEPT = 500;
/** Measured at once. Films can be on a slow disk that is also playing them. */
const RUNNING_MAX = 2;
/** A room that has not asked for this long is gone. */
const WANTED_FOR = 2000;

export class Durations {
  private readonly titles = new Map<number, Title>();
  /** By path, size and mtime, so that a replaced file is measured again. */
  private readonly files = new Map<string, Promise<number>>();

  private queue: { mediaId: number; title: Title }[] = [];
  private running = 0;
  /** What each room asked for last. */
  private readonly wants = new Map<string, { mediaId: number; at: number }>();

  constructor(private readonly deps: DurationDeps) {}

  /**
   * Seconds, or 0 until known. Asking starts the measurement; it never throws. They take turns, and a room's
   * turn goes to what it asked for last.
   */
  get(mediaId: number, room = `title ${mediaId}`): number {
    const now = this.deps.now();
    this.wants.set(room, { mediaId, at: now });
    let t = this.titles.get(mediaId);
    if (!t || now - t.usedAt > IDLE) {
      for (const [id, old] of this.titles) if (now - old.usedAt > IDLE) this.titles.delete(id);
      t = { seconds: 0, usedAt: now, retries: 1, retryAt: null };
      this.titles.set(mediaId, t);
      this.enqueue(mediaId, t);
    } else if (t.retryAt !== null && now >= t.retryAt) {
      t.retryAt = null;
      this.enqueue(mediaId, t);
    }
    t.usedAt = now;
    return t.seconds;
  }

  private enqueue(mediaId: number, title: Title): void {
    this.queue.push({ mediaId, title });
    this.next();
  }

  private next(): void {
    const now = this.deps.now();
    for (const [room, w] of this.wants) if (now - w.at > WANTED_FOR) this.wants.delete(room);
    const wanted = new Set([...this.wants.values()].map((w) => w.mediaId));
    while (this.running < RUNNING_MAX && this.queue.length) {
      const { mediaId, title } = this.queue.shift()!;
      if (!wanted.has(mediaId)) {
        if (this.titles.get(mediaId) === title) this.titles.delete(mediaId); // asked for again, it queues again
        continue;
      }
      this.running++;
      void this.measure(mediaId, title).then(() => {
        this.running--;
        this.next();
      });
    }
  }

  private async measure(mediaId: number, t: Title): Promise<void> {
    try {
      const file = this.deps.fileOf(mediaId);
      if (file === null) throw new Error('unknown title');
      const { size, mtimeMs } = await this.inTime(this.deps.stat(file));
      t.seconds = await this.measured(`${file}\0${size}\0${mtimeMs}`, file);
    } catch {
      if (t.retries-- > 0) t.retryAt = this.deps.now() + RETRY_AFTER;
    }
  }

  private measured(key: string, file: string): Promise<number> {
    const known = this.files.get(key);
    if (known) return known;
    const probing = this.inTime(this.deps.probe(file)).then((s) => {
      if (!Number.isFinite(s) || s <= 0) throw new Error('no duration');
      return s;
    });
    if (this.files.size >= FILES_KEPT) this.files.delete(this.files.keys().next().value as string);
    this.files.set(key, probing);
    probing.catch(() => this.files.delete(key)); // a failure is not kept
    return probing;
  }

  /** A disk that is not there any more may never answer, and a process reading from it may not even die. */
  private inTime<T>(work: Promise<T>): Promise<T> {
    let timer: ReturnType<typeof setTimeout>;
    const limit = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => reject(new Error('too slow')), this.deps.limit ?? MEASURE_LIMIT);
    });
    return Promise.race([work, limit]).finally(() => clearTimeout(timer));
  }
}
