// Makes the local player follow the timeline: at the exact moment of each command, and gently in between.
import { READY_BUFFER, READY_TOLERANCE, type Report, type Timeline } from './protocol';
import { positionAt, type TimelineQueue } from './timeline';

/** Positions are seconds of movie time. `seeking()` is true from `seek()` until the picture is there. */
export interface PlayerAdapter {
  mediaId(): number;
  position(): number;
  paused(): boolean;
  /** Seconds ahead of the position. */
  buffered(): number;
  isBuffered(to: number): boolean;
  stalled(): boolean;
  loaded(): boolean;
  seeking(): boolean;
  ended(): boolean;
  duration(): number;
  cannotPlay(): boolean;
  canChangeRate: boolean;
  play(): Promise<void>;
  pause(): void;
  seek(to: number): void;
  setRate(r: number): void;
  onChange(fn: () => void): () => void;
}

export interface ControllerOptions {
  adapter: PlayerAdapter;
  queue: TimelineQueue;
  /** ms, or null while unknown. */
  serverNow(): number | null;
  mustPause(): boolean;
  /** Shifts which moment of the timeline this device shows. */
  delayMs(): number;
  timers: { set(fn: () => void, ms: number): unknown; clear(h: unknown): void };
  /** ms */
  mono(): number;
}

export type ControllerReport = Omit<Report, 'rtt' | 'hidden'>;

/** What the timeline asks of this player at `now` (server ms, delay included). */
interface Target { t: Timeline; now: number; play: boolean; position: number }

/** A check counts towards persistent drift; a change of the player only looks, so nobody fights in events. */
type Trigger = 'check' | 'wake' | 'event';

const CHECKS = 3;
const NONE_PC = 0.05;
const NONE_TV = 0.15;
const RATE_LIMIT = 0.25;
const RATE_DONE = 0.03;
const RATE_MAX = 0.05;
/** Smaller changes of a running correction are not worth an audible one. */
const RATE_STEP = 0.005;
const HOLD_LIMIT = 1;
const PLACE_PLAYING = 0.25;
const PLACE_PAUSED = 0.05;
const SPACING_PC = 2000;
const SPACING_TV = 5000;
const BACKOFF = [2000, 4000, 8000, 16_000];
const BACKOFF_RESET = 10_000;
const COST_SAMPLES = 5;
const SEEK_COST_MAX = 8000;
const PLAY_RETRIES = [100, 200, 400, 800];
/** A player still paused after this long has lost the call. */
const PLAY_LOST = 3000;
/** Until its first frame, or this long, a starting player is not drifting. */
const PLAY_START = 2000;
const TIMER_MAX = 1000;
/** Adding up floats. */
const EPSILON = 1e-9;

const mean = (a: number[]) => (a.length ? a.reduce((s, v) => s + v, 0) / a.length : 0);
const learn = (a: number[], v: number) => { a.push(v); if (a.length > COST_SAMPLES) a.shift(); };

export class SyncController {
  private stopped = false;
  private running = false;
  private timer: unknown = null;
  private readonly unsubscribe: () => void;
  private readonly listeners = new Set<() => void>();
  private said = '';

  /** The rev and state (playing or not) the player was brought to; null: not brought anywhere yet. */
  private placed: string | null = null;
  private rev = 0;
  /** The one correction of a paused position has been made. */
  private corrected = false;

  private media: number | null = null;
  private everLoaded = false;
  private wasLoaded = false;
  private rate = 1;

  private seek: { to: number; at: number; cost: number } | null = null;
  private starting: { at: number; position: number; clean: boolean } | null = null;
  private readonly seekCosts: number[] = [];
  private readonly playCosts: number[] = [];

  private playCall: { at: number } | null = null;
  private refusals = 0;
  private retry: unknown = null;
  private isBlocked = false;

  private hold: unknown = null;
  private side = 0;
  private out = 0;
  private far = 0;
  private jumps = 0;
  private lastJump = -Infinity;
  private lastCorrection = -Infinity;
  private inSyncSince: number | null = null;

  constructor(private readonly o: ControllerOptions) {
    this.unsubscribe = o.adapter.onChange(() => this.evaluate('event'));
  }

  /** The queue or the clock changed. */
  wake(): void {
    this.evaluate('wake');
  }

  /** Every 250 ms. */
  check(): void {
    this.evaluate('check');
  }

  /** Seconds behind the timeline; null when unknown. */
  drift(): number | null {
    const { adapter } = this.o;
    const target = this.target();
    if (!target || this.isBlocked || adapter.mediaId() !== target.t.mediaId || !this.isLoaded()) return null;
    return this.within(target.position) - adapter.position();
  }

  blocked(): boolean {
    return this.isBlocked;
  }

  /** Within a user gesture: plays in the same call, if the timeline plays. */
  unblock(): void {
    if (this.stopped || !this.isBlocked) return;
    this.isBlocked = false;
    this.placed = null;
    this.evaluate('wake');
  }

  report(): ControllerReport {
    const { adapter } = this.o;
    const target = this.target();
    return {
      rev: target?.t.rev ?? this.rev,
      mediaId: adapter.mediaId(),
      position: Math.round(adapter.position() * 1000) / 1000,
      buffered: adapter.buffered(),
      stalled: adapter.stalled(),
      loaded: this.isLoaded() && (!target || adapter.mediaId() === target.t.mediaId),
      blocked: this.isBlocked,
      ended: adapter.ended(),
      cannotPlay: adapter.cannotPlay(),
    };
  }

  /** Called when the server should hear a report now rather than with the next heartbeat. */
  onReportChange(cb: () => void): () => void {
    this.listeners.add(cb);
    return () => { this.listeners.delete(cb); };
  }

  stop(): void {
    if (this.stopped) return;
    this.stopped = true;
    this.unsubscribe();
    this.clear('timer');
    this.forgetPlay();
    this.clear('hold');
    this.listeners.clear();
    this.o.adapter.pause();
    if (this.o.adapter.canChangeRate) this.o.adapter.setRate(1);
  }

  // ---- driver

  private evaluate(trigger: Trigger): void {
    if (this.stopped || this.running) return; // a change from within its own call is seen at the end of it
    this.running = true;
    try {
      this.observe();
      this.act(trigger);
    } finally {
      this.running = false;
      this.arm();
    }
    this.notify();
  }

  private act(trigger: Trigger): void {
    const { adapter } = this.o;
    if (this.o.mustPause()) {
      this.placed = null;
      this.pausePlayer();
      this.setRate(1);
      return;
    }
    const target = this.target();
    if (!target) return;
    const { t } = target;
    const key = `${t.rev}:${target.play}`;
    if (t.rev !== this.rev) {
      this.rev = t.rev;
      this.jumps = 0;
      this.lastJump = -Infinity;
    }
    if (adapter.mediaId() !== t.mediaId) {
      this.placed = null;
      this.pausePlayer();
      return;
    }
    const fresh = key !== this.placed;
    if (fresh) this.begin();
    if (adapter.ended() && target.position >= this.ownEnd()) {
      this.placed = key;
      this.setRate(1);
      return;
    }
    if (target.play) this.followPlaying(target, fresh, trigger);
    else this.followPaused(target, fresh, trigger);
    if (this.everLoaded) this.placed = key;
  }

  /** A new rev or state: nothing of the last one lingers. */
  private begin(): void {
    this.clear('hold');
    this.clear('retry');
    this.refusals = 0;
    this.corrected = false;
    this.resetDrift();
  }

  private followPaused(target: Target, fresh: boolean, trigger: Trigger): void {
    const { adapter } = this.o;
    if (fresh || trigger !== 'event') this.pausePlayer();
    this.setRate(1);
    const still = this.isLoaded() && !this.seek && !adapter.seeking();
    if (this.corrected || !(fresh ? this.canPlace() : still)) return;
    if (Math.abs(this.offBy(target)) > PLACE_PAUSED) {
      this.seekTo(target, adapter);
      this.corrected = true;
    }
  }

  private followPlaying(target: Target, fresh: boolean, trigger: Trigger): void {
    const { adapter } = this.o;
    if (!this.canPlace() || this.hold !== null) return;
    if (fresh) {
      if (Math.abs(this.offBy(target)) > PLACE_PLAYING) this.seekTo(target, adapter);
    } else if (trigger === 'check') {
      this.correct(target);
      if (this.hold !== null) return;
    }
    if (adapter.paused() && !adapter.ended()) {
      this.setRate(1);
      if (fresh || trigger !== 'event') this.startPlayer(fresh || trigger === 'check');
    }
  }

  /** Where it is, or will be when a seek under way is done, against where it should be then. */
  private offBy(target: Target): number {
    const { adapter, mono } = this.o;
    if (!this.seek) return this.within(target.position) - adapter.position();
    const left = target.play ? Math.max(0, this.seek.cost - (mono() - this.seek.at)) : 0;
    return this.within(positionAt(target.t, target.now + left)) - this.seek.to;
  }

  private canPlace(): boolean {
    return this.everLoaded && !this.o.adapter.cannotPlay();
  }

  // ---- drift

  private correct(target: Target): void {
    const { adapter, mono } = this.o;
    const now = mono();
    const slow = this.starting !== null && now - this.starting.at < PLAY_START;
    if (this.isBlocked || !this.isLoaded() || this.seek || adapter.seeking() || slow || (adapter.paused() && !adapter.ended())) {
      this.resetDrift();
      return;
    }
    const d = this.within(target.position) - adapter.position();
    const off = Math.abs(d);
    const isNear = off < (adapter.canChangeRate ? NONE_PC : NONE_TV);

    this.inSyncSince = isNear ? this.inSyncSince ?? now : null;
    if (this.inSyncSince !== null && now - this.inSyncSince >= BACKOFF_RESET) this.jumps = 0;

    const side = Math.sign(d);
    const limit = adapter.canChangeRate || d < 0 ? (adapter.canChangeRate ? RATE_LIMIT : HOLD_LIMIT) : 0;
    const isFar = !isNear && off > limit;
    if (side !== this.side) this.out = this.far = 0;
    this.side = side;
    this.out = isNear ? 0 : this.out + 1;
    this.far = isFar ? this.far + 1 : 0;

    if (this.rate !== 1 && (off < RATE_DONE || side !== Math.sign(this.rate - 1))) this.setRate(1);
    if (this.far >= CHECKS) this.jump(target);
    else if (isFar || adapter.stalled()) return;
    else if (adapter.canChangeRate) {
      if (this.rate !== 1 || this.out >= CHECKS) this.adjustRate(d);
    } else if (this.out >= CHECKS && now - this.lastCorrection >= SPACING_TV && !adapter.ended()) {
      this.startHold(-d);
    }
  }

  private adjustRate(d: number): void {
    const rate = 1 + Math.min(RATE_MAX, Math.max(-RATE_MAX, d / 4));
    if (this.rate === 1 || Math.abs(rate - this.rate) > RATE_STEP - EPSILON) this.setRate(rate);
  }

  private jump(target: Target): void {
    const { adapter, mono } = this.o;
    const now = mono();
    const spacing = adapter.canChangeRate ? SPACING_PC : SPACING_TV;
    if (now - this.lastCorrection < spacing) return;
    if (this.jumps > 0 && now - this.lastJump < BACKOFF[Math.min(this.jumps, BACKOFF.length) - 1]) return;
    if (adapter.stalled() && !adapter.isBuffered(this.aim(target))) return;
    this.setRate(1);
    this.seekTo(target, adapter);
    this.jumps++;
    this.lastJump = this.lastCorrection = now;
  }

  /** Ahead without a rate to change: it waits for exactly the difference. */
  private startHold(seconds: number): void {
    this.lastCorrection = this.o.mono();
    this.resetDrift();
    this.pausePlayer();
    this.hold = this.o.timers.set(() => {
      this.hold = null;
      const { adapter } = this.o;
      const lost = this.o.serverNow() === null && !this.o.mustPause() && adapter.mediaId() === this.media;
      if (lost && adapter.paused() && !adapter.ended()) this.startPlayer(true); // half an action is worse than none
      else this.evaluate('wake');
    }, seconds * 1000);
  }

  private resetDrift(): void {
    this.side = this.out = this.far = 0;
    this.inSyncSince = null;
  }

  // ---- the player

  private setRate(r: number): void {
    if (r === this.rate) return;
    this.rate = r;
    this.o.adapter.setRate(r);
  }

  private pausePlayer(): void {
    const isStarting = this.playCall !== null;
    this.forgetPlay();
    this.clear('hold');
    if (isStarting || !this.o.adapter.paused()) this.o.adapter.pause();
  }

  private forgetPlay(): void {
    this.playCall = null;
    this.starting = null;
    this.refusals = 0;
    this.clear('retry');
  }

  /** `last`: also when the retries are used up. */
  private startPlayer(last: boolean): void {
    const { adapter, timers, mono } = this.o;
    if (this.isBlocked || this.retry !== null) return;
    if (this.playCall && mono() - this.playCall.at < PLAY_LOST) return;
    if (this.refusals > PLAY_RETRIES.length && !last) return;
    const call = { at: mono() };
    this.playCall = call;
    this.starting = this.seek ? null : { at: call.at, position: adapter.position(), clean: true };
    let started: Promise<void>;
    try {
      started = Promise.resolve(adapter.play());
    } catch (e) {
      started = Promise.reject(e);
    }
    started.then(() => {
      if (this.playCall !== call) return;
      this.playCall = null;
      this.refusals = 0;
    }, (e: unknown) => {
      if (this.playCall !== call) return; // a pause or a newer call ended it
      this.playCall = null;
      this.starting = null;
      if ((e as { name?: string } | null)?.name === 'NotAllowedError') {
        this.isBlocked = true;
        this.notify();
        return;
      }
      const wait = PLAY_RETRIES[this.refusals++];
      if (wait === undefined) return;
      this.retry = timers.set(() => {
        this.retry = null;
        this.evaluate('wake');
      }, wait);
    });
  }

  private seekTo(target: Target, adapter: PlayerAdapter): void {
    const to = this.aim(target);
    this.starting = null;
    this.seek = { to, at: this.o.mono(), cost: this.cost(target) };
    this.resetDrift();
    try {
      adapter.seek(to);
    } catch (e) {
      this.seek = null;
      throw e;
    }
  }

  /** Where to seek to be right when it is done. */
  private aim(target: Target): number {
    return this.within(positionAt(target.t, target.now + this.cost(target)));
  }

  private cost(target: Target): number {
    if (!target.play) return 0;
    return mean(this.seekCosts) + (this.o.adapter.paused() ? mean(this.playCosts) : 0);
  }

  /** Learns from what the player did since. */
  private observe(): void {
    const { adapter, mono } = this.o;
    const id = adapter.mediaId();
    if (id !== this.media) {
      this.media = id;
      this.everLoaded = this.wasLoaded = false;
      this.seek = this.starting = null;
      this.placed = null;
    }
    const loaded = this.isLoaded();
    if (loaded && !this.wasLoaded && !this.seek) this.corrected = false; // loaded again: it may be anywhere
    this.wasLoaded = loaded;
    if (loaded) this.everLoaded = true;

    if (this.seek && loaded && !adapter.seeking()) {
      const played = adapter.paused() ? 0 : Math.max(0, adapter.position() - this.seek.to) * 1000;
      learn(this.seekCosts, Math.min(SEEK_COST_MAX, Math.max(0, mono() - this.seek.at - played)));
      this.seek = null;
    }
    if (this.starting) {
      if (adapter.stalled()) this.starting.clean = false;
      const moved = adapter.position() - this.starting.position;
      if (moved > 0 && this.starting.clean) learn(this.playCosts, Math.max(0, mono() - this.starting.at - moved * 1000));
      if (moved !== 0) this.starting = null;
    }
  }

  // ---- facts

  private target(): Target | null {
    const server = this.o.serverNow();
    if (server === null) return null;
    const now = server + this.o.delayMs();
    const t = this.o.queue.active(now);
    if (!t) return null;
    const position = positionAt(t, now);
    const isOver = t.duration > 0 && position >= t.duration;
    return { t, now, position, play: t.playing && now >= t.at && !isOver };
  }

  private isLoaded(): boolean {
    return this.o.adapter.loaded() && !this.o.adapter.cannotPlay();
  }

  private ownEnd(): number {
    const { adapter } = this.o;
    const d = adapter.duration();
    if (Number.isFinite(d) && d > 0) return d;
    return adapter.ended() ? adapter.position() : Infinity;
  }

  private within(position: number): number {
    return Math.min(position, this.ownEnd());
  }

  // ---- timers and reports

  private arm(): void {
    this.clear('timer');
    const server = this.o.serverNow();
    if (this.stopped || server === null) return;
    const now = server + this.o.delayMs();
    const next = this.o.queue.nextChangeAfter(now);
    if (next === null) return;
    this.timer = this.o.timers.set(() => {
      this.timer = null;
      this.evaluate('wake');
    }, Math.min(TIMER_MAX, Math.max(0, Math.ceil(next - now))));
  }

  private clear(which: 'timer' | 'hold' | 'retry'): void {
    if (this[which] !== null) this.o.timers.clear(this[which]);
    this[which] = null;
  }

  private notify(): void {
    if (this.stopped) return;
    const { adapter } = this.o;
    const r = this.report();
    const target = this.target();
    const isThere = target !== null && !target.play && r.loaded && !adapter.seeking()
      && Math.abs(r.position - target.position) <= READY_TOLERANCE + EPSILON;
    const said = [r.rev, r.loaded, r.stalled, r.blocked, r.ended, r.cannotPlay, isThere, isThere && r.buffered >= READY_BUFFER].join();
    if (said === this.said) return;
    this.said = said;
    for (const cb of [...this.listeners]) cb();
  }
}
