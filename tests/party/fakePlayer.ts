// A virtual clock with timers, and a player on it with seek cost, play latency, clock error, buffering and rate.
import type { PlayerAdapter } from '../../lib/party/controller';

export class FakeClock {
  /** ms */
  time = 0;
  private seq = 0;
  private readonly pending = new Map<number, { at: number; fn: () => void }>();

  readonly timers = {
    set: (fn: () => void, ms: number): unknown => {
      if (!(ms >= 0)) throw new Error(`bad timer delay ${ms}`);
      this.pending.set(++this.seq, { at: this.time + ms, fn });
      return this.seq;
    },
    clear: (h: unknown): void => { this.pending.delete(h as number); },
  };

  get count(): number { return this.pending.size; }

  /** Every timer at its moment, with promises settled after each. */
  async advance(ms: number): Promise<void> {
    const end = this.time + ms;
    for (let fired = 0; ; fired++) {
      await settle();
      let next: number | null = null;
      for (const [id, p] of this.pending) {
        if (p.at <= end && (next === null || p.at < this.pending.get(next)!.at)) next = id;
      }
      if (next === null) break;
      if (fired > 1_000_000) throw new Error('timers spin');
      const p = this.pending.get(next)!;
      this.pending.delete(next);
      this.time = p.at;
      p.fn();
    }
    this.time = end;
    await settle();
  }

  every(ms: () => number, fn: () => void): void {
    const go = () => { fn(); this.timers.set(go, ms()); };
    this.timers.set(go, ms());
  }
}

export async function settle(): Promise<void> {
  for (let i = 0; i < 4; i++) await Promise.resolve();
}

export interface Call { at: number; type: 'play' | 'pause' | 'seek' | 'rate'; value?: number }

export interface FakePlayerOptions {
  mediaId?: number; position?: number; duration?: number; canChangeRate?: boolean; loaded?: boolean;
  seekCost?: number; playLatency?: number;
  /** 0.002: runs 0.2% fast. */
  speedError?: number;
  /** Where a seek lands, relative to where it was sent. */
  seekError?: number;
  /** Media seconds downloaded per second; unset: everything is there. */
  fill?: number;
}

export class FakePlayer implements PlayerAdapter {
  readonly calls: Call[] = [];
  canChangeRate: boolean;
  id: number;
  length: number;
  isLoaded: boolean;
  broken = false;
  seekCost: number;
  playLatency: number;
  speedError: number;
  seekError: number;
  fill: number | null;
  rate = 1;
  /** While this holds an error name, play() rejects with it. */
  rejectWith: string | null = null;
  /** Set to make stalled() and the buffer say something without stopping the picture. */
  forceStalled: boolean | null = null;
  forceBuffered: boolean | null = null;
  /** play() never settles and the player stays paused. */
  deaf = false;
  private pos: number;
  private last: number;
  private isPaused = true;
  private hasEnded = false;
  private startAt = 0;
  private seekDone: number | null = null;
  private seekGen = 0;
  private frozenUntil = 0;
  private range = { from: 0, to: 0 };
  private rejectPlay: ((e: Error) => void) | null = null;
  private readonly listeners = new Set<() => void>();

  constructor(private readonly clock: FakeClock, o: FakePlayerOptions = {}) {
    this.id = o.mediaId ?? 7;
    this.pos = o.position ?? 0;
    this.length = o.duration ?? 7200;
    this.canChangeRate = o.canChangeRate ?? true;
    this.isLoaded = o.loaded ?? true;
    this.seekCost = o.seekCost ?? 0;
    this.playLatency = o.playLatency ?? 0;
    this.speedError = o.speedError ?? 0;
    this.seekError = o.seekError ?? 0;
    this.fill = o.fill ?? null;
    this.range = { from: this.pos, to: this.pos };
    this.last = clock.time;
  }

  // ---- adapter
  mediaId() { return this.id; }
  position() { this.run(); return this.pos; }
  paused() { this.run(); return this.isPaused; }
  buffered() { this.run(); return this.fill === null ? (this.isFrozen() ? 0 : Math.min(30, this.length - this.pos)) : this.range.to - this.pos; }
  isBuffered(to: number) {
    if (this.forceBuffered !== null) return this.forceBuffered;
    this.run();
    if (this.isFrozen()) return to <= this.pos;
    return this.fill === null || (to >= this.range.from && to <= this.range.to);
  }
  stalled() {
    if (this.forceStalled !== null) return this.forceStalled;
    this.run();
    return this.isFrozen() || (this.fill !== null && this.pos < this.length && this.range.to - this.pos < 0.05);
  }
  loaded() { return this.isLoaded; }
  seeking() { return this.seekDone !== null; }
  ended() { this.run(); return this.hasEnded; }
  duration() { return this.length; }
  cannotPlay() { return this.broken; }

  play(): Promise<void> {
    this.run();
    this.log('play');
    if (this.rejectWith) return Promise.reject(Object.assign(new Error('refused'), { name: this.rejectWith }));
    if (this.deaf) return new Promise(() => {});
    if (this.hasEnded) { this.hasEnded = false; this.pos = 0; } // as <video> does
    if (!this.isPaused) return Promise.resolve();
    this.isPaused = false;
    this.startAt = this.clock.time + this.playLatency;
    const started = new Promise<void>((resolve, reject) => {
      this.rejectPlay = reject;
      this.clock.timers.set(() => { this.rejectPlay = null; resolve(); }, this.playLatency);
    });
    this.emit();
    return started;
  }
  pause() {
    this.run();
    this.log('pause');
    this.stopPlaying();
  }
  seek(to: number) {
    this.run();
    this.log('seek', to);
    this.hasEnded = false;
    this.pos = Math.max(0, Math.min(this.length, to + this.seekError));
    if (this.fill !== null && (this.pos < this.range.from || this.pos > this.range.to)) this.range = { from: this.pos, to: this.pos };
    this.seekDone = this.clock.time + this.seekCost;
    this.startAt = Math.max(this.startAt, this.seekDone);
    const gen = ++this.seekGen;
    this.clock.timers.set(() => {
      if (gen !== this.seekGen) return;
      this.run();
      this.seekDone = null;
      this.last = this.clock.time;
      this.emit();
    }, this.seekCost);
  }
  setRate(r: number) { this.run(); this.log('rate', r); this.rate = r; }
  onChange(fn: () => void) {
    this.listeners.add(fn);
    return () => { this.listeners.delete(fn); };
  }

  // ---- the world
  get subscribers() { return this.listeners.size; }
  emit() { for (const fn of [...this.listeners]) fn(); }
  /** Moves the picture without anyone having asked. */
  place(p: number) { this.run(); this.pos = p; }
  /** A media key. */
  pauseByUser() { this.run(); this.stopPlaying(); }
  playByUser() { this.run(); this.isPaused = false; this.emit(); }
  load() { this.isLoaded = true; this.emit(); }
  /** The picture stands still for this long. */
  stallFor(ms: number) {
    this.run();
    this.frozenUntil = this.clock.time + ms;
    this.clock.timers.set(() => { this.run(); this.emit(); }, ms);
    this.emit();
  }
  of(...types: Call['type'][]): Call[] { return this.calls.filter((c) => types.includes(c.type)); }
  clear() { this.calls.length = 0; }

  private stopPlaying() {
    const reject = this.rejectPlay;
    this.rejectPlay = null;
    const was = this.isPaused;
    this.isPaused = true;
    reject?.(Object.assign(new Error('interrupted'), { name: 'AbortError' }));
    if (!was) this.emit();
  }
  private log(type: Call['type'], value?: number) { this.calls.push({ at: this.clock.time, type, value }); }
  private isFrozen() { return this.clock.time < this.frozenUntil; }

  /** Advances the picture to now. Called at least at every change, so each piece is simple. */
  private run() {
    const now = this.clock.time;
    if (now === this.last) return;
    if (this.fill === null) return this.piece(now);
    while (this.last < now) this.piece(Math.min(now, this.last + 20));
  }
  private piece(to: number) {
    const from = Math.max(this.last, this.startAt, this.frozenUntil);
    if (this.fill !== null) this.range.to = Math.min(this.length, this.range.to + (this.fill * (to - this.last)) / 1000);
    this.last = to;
    if (this.isPaused || this.seekDone !== null || from >= to) return;
    let pos = this.pos + ((to - from) / 1000) * this.rate * (1 + this.speedError);
    if (this.fill !== null) pos = Math.min(pos, Math.max(this.pos, this.range.to));
    if (pos < this.length) { this.pos = pos; return; }
    this.pos = this.length;
    this.hasEnded = true;
    this.isPaused = true;
  }
}

/** Same numbers for the same seed. */
export function random(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let x = Math.imul(s ^ (s >>> 15), 1 | s);
    x = (x + Math.imul(x ^ (x >>> 7), 61 | x)) ^ x;
    return ((x ^ (x >>> 14)) >>> 0) / 4294967296;
  };
}
