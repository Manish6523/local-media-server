// Makes the local player follow the timeline: at the exact moment of each command, and gently in between.
import { Cost } from './costs';
import { DriftJudge, RATE_DONE } from './drift';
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
  /** Changes while anything loads, also during a seek; without it the buffer tells. */
  progress?(): number;
  stalled(): boolean;
  loaded(): boolean;
  seeking(): boolean;
  ended(): boolean;
  duration(): number;
  cannotPlay(): boolean;
  /** The film cannot be had at the moment. */
  failed?(): boolean;
  canChangeRate: boolean;
  play(): Promise<void>;
  pause(): void;
  seek(to: number): void;
  setRate(r: number): void;
  /** Silences it for a moment; false gives back what the user had. */
  setMuted?(m: boolean): void;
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

/** Where a step is: still to come (or paused), playing, or over. */
type Phase = 0 | 1 | 2;

/** What the timeline asks of this player at `now` (server ms, delay included). */
interface Target { t: Timeline; now: number; phase: Phase; play: boolean; position: number }

/** A check counts towards persistent drift; a change of the player only looks, so nobody fights in events. */
type Trigger = 'check' | 'wake' | 'event';

const RATE_MAX = 0.05;
/** The furthest off (s) that is steered while a jump has to wait. */
const STEER_MAX = 1;
/** Smaller changes of a running correction are not worth an audible one. */
const RATE_STEP = 0.005;
const PLACE_PLAYING = 0.25;
const PLACE_PAUSED = 0.05;
/** A paused position that is not ready is worth this many seeks per rev. */
const PAUSED_TRIES = 3;
const SEEK_COST_MAX = 8000;
const PLAY_COST_MAX = 400;
/** What starting after a seek tells of going on after one until that is known: no more than a TV leaves alone (ms). */
const GUESS_MAX = 150;
/** Starting after a wait ahead, until this device has shown what it costs (ms): measured in Chrome, 88 ms and 85 ms. */
const FRESH_GUESS = 85;
/** A seek that ends further away than this was lost, as when the film reloads. */
const LANDED = 0.5;
/** A browser's position runs ahead of its sound and picture at first: what it really cost shows after this long (ms). */
const SETTLE = 300;
/** Nothing learned across a longer time without looking. */
const GAP = 2000;
/** An early play stays while its moment moves away by no more than this (ms). */
const EARLY_SLACK = 100;
const PLAY_RETRIES = [100, 200, 400, 800];
/** A player still paused after this long has lost the call. */
const PLAY_LOST = 3000;
/** Until its first frame, or this long, a starting player is not drifting. */
const PLAY_START = 2000;
/** The end is not undone by a clock stepping back, up to this many seconds. */
const END_HELD = 1;
const TIMER_MAX = 1000;
/**
 * Placing into a running timeline: paused this far ahead (ms), started when the timeline is there. 1.5 times what a seek
 * costs, plus what starting costs and a margin, within these bounds. A seek not done in time is aimed once more, twice as far.
 */
const AHEAD_SEEKS = 1.5;
const AHEAD_MARGIN = 200;
const AHEAD_MIN = 600;
const AHEAD_MAX = 3000;
/** A newer rev that has the timeline there within this (s) at the same moment keeps the wait. */
const AHEAD_SAME = 0.02;
/** Adding up floats. */
const EPSILON = 1e-9;

export class SyncController {
  private stopped = false;
  private running = false;
  private timer: unknown = null;
  private readonly unsubscribe: () => void;
  private readonly listeners = new Set<() => void>();
  private said = '';
  private lookedAt: number;

  /** Of the queue; a rev means nothing across its resets. */
  private generation: number;
  /** The last step acted on. A clock stepping back never goes back behind it. */
  private acted: { t: Timeline; phase: Phase } | null = null;
  private rev = 0;
  /** The step and state (playing or not) the player was brought to; null: not brought anywhere yet. */
  private placed: string | null = null;
  /** Seeks made for a paused position. */
  private tries = 0;
  /** The step, not due yet, that the player was started early for, and by how much. */
  private early: { rev: number; cost: number } | null = null;
  /** Paused at `to`, waiting for the timeline to get there at `due` (target ms); `again`: aimed a second time. */
  private ahead: { to: number; due: number; lead: number; again: boolean } | null = null;
  /** Within unblock(): the gesture plays at once. */
  private inGesture = false;

  private media: number | null = null;
  private everLoaded = false;
  private wasLoaded = false;
  /** The film could not be had, and has not loaded since. */
  private wasLost = false;
  /** NaN: unknown. */
  private rate = 1;
  private rateEnd: unknown = null;

  private seek: { to: number; at: number; cost: number; clean: boolean; cold: boolean } | null = null;
  private starting: { at: number; position: number; clean: boolean; cost: Cost } | null = null;
  /**
   * On the way to what one of these cost: from `at`, when it would have played from `position` had it cost nothing.
   * It ends a while after the first movement past `from`; until then `until` is null.
   */
  private settling: { cost: Cost; at: number; position: number; from: number; until: number | null } | null = null;
  /** Sought or loaded since it last played. */
  private fresh = true;
  /** Where it loaded, while neither sought nor played since: the next seek also opens the film, which a later one does not. */
  private coldAt: number | null = null;
  private stuck: { what: object | 'stall'; since: number; position: number; loaded: number } | null = null;
  private readonly seekCost = new Cost(SEEK_COST_MAX, SEEK_COST_MAX);
  private readonly coldSeekCost = new Cost(SEEK_COST_MAX, SEEK_COST_MAX);
  /** From the picture being there until it runs, when it was to play on. */
  private readonly resumeCost = new Cost(SEEK_COST_MAX, SEEK_COST_MAX);
  private readonly playCost = new Cost(Infinity, PLAY_COST_MAX);
  /** Starting with nothing decoded ahead takes longer than going on from a pause. */
  private readonly freshCost = new Cost(Infinity, PLAY_COST_MAX);
  private readonly drifting = new DriftJudge();

  private playCall: { at: number } | null = null;
  private refusals = 0;
  private retry: unknown = null;
  private isBlocked = false;
  private hold: unknown = null;

  constructor(private readonly o: ControllerOptions) {
    this.generation = o.queue.generation;
    this.lookedAt = o.mono();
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

  /** Within a user gesture: plays in the same call if the timeline plays, else only uses the gesture. */
  unblock(): void {
    if (this.stopped || !this.isBlocked) return;
    this.isBlocked = false;
    this.placed = null;
    this.ahead = null; // a wait ahead would play after the gesture, when the browser may refuse again
    this.inGesture = true;
    this.evaluate('wake');
    this.inGesture = false;
    this.attempt(() => {
      const { adapter } = this.o;
      if (!this.playCall && adapter.paused() && !adapter.ended() && !adapter.cannotPlay() && !this.o.mustPause()) this.prime();
    });
  }

  report(): ControllerReport {
    const { adapter } = this.o;
    const target = this.target();
    const isRight = !target || adapter.mediaId() === target.t.mediaId;
    // While it seeks it has the film, so the room waits for it, but nothing to play yet, so it does not start.
    const isSeeking = this.seek !== null && adapter.mediaId() === this.media && !adapter.failed?.();
    return {
      rev: target?.t.rev ?? this.rev,
      mediaId: adapter.mediaId(),
      position: Math.round(adapter.position() * 1000) / 1000,
      buffered: isSeeking ? 0 : adapter.buffered(),
      stalled: adapter.stalled(),
      loaded: isRight && !adapter.cannotPlay() && (adapter.loaded() || isSeeking),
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
    const { adapter } = this.o;
    this.attempt(this.unsubscribe);
    for (const which of ['timer', 'hold', 'rateEnd'] as const) this.clear(which);
    this.ahead = null;
    this.forgetPlay();
    this.listeners.clear();
    this.attempt(() => adapter.pause());
    this.attempt(() => { if (adapter.canChangeRate) adapter.setRate(1); });
  }

  // ---- driver

  private evaluate(trigger: Trigger): void {
    if (this.stopped || this.running) return; // a change from within its own call is seen at the end of it
    this.running = true;
    this.attempt(() => this.observe());
    this.attempt(() => this.act(trigger));
    this.running = false;
    this.attempt(() => this.arm());
    this.notify();
  }

  /** What throws is left to the next check; the rest goes on. */
  private attempt(fn: () => void): boolean {
    try {
      fn();
      return true;
    } catch {
      return false;
    }
  }

  private act(trigger: Trigger): void {
    const { adapter, queue } = this.o;
    if (queue.generation !== this.generation) this.forgetTimeline();
    if (this.o.mustPause()) {
      this.placed = null;
      this.ahead = null;
      this.pausePlayer();
      this.setRate(1);
      return;
    }
    const target = this.target();
    if (!target) {
      this.setRate(1);
      return;
    }
    const { t } = target;
    const key = `${t.rev}:${target.play}`;
    if (t.rev !== this.rev) this.drifting.newRev();
    this.rev = t.rev;
    this.acted = { t, phase: target.phase };
    if (adapter.mediaId() !== t.mediaId) {
      this.placed = null;
      this.ahead = null;
      this.pausePlayer();
      return;
    }
    const fresh = key !== this.placed;
    if (fresh) this.begin(target);
    if (adapter.ended() && target.position >= this.ownEnd()) {
      this.placed = key;
      this.ahead = null;
      this.setRate(1);
      return;
    }
    const done = target.play ? this.followPlaying(target, fresh, trigger) : this.followPaused(target, fresh, trigger);
    if (this.everLoaded && done) this.placed = key;
  }

  private forgetTimeline(): void {
    this.generation = this.o.queue.generation;
    this.acted = null;
    this.placed = null;
    this.ahead = null;
    this.rev = 0;
    this.drifting.newRev();
  }

  /** A new rev or state: nothing of the last one lingers, but a wait ahead that it leaves as it was. */
  private begin(target: Target): void {
    const { ahead } = this;
    if (ahead && !(target.play && Math.abs(this.within(positionAt(target.t, ahead.due)) - ahead.to) <= AHEAD_SAME)) this.ahead = null;
    this.clear('hold');
    this.clear('retry');
    this.refusals = 0;
    this.tries = 0;
    this.early = null;
    this.drifting.restart();
    this.setRate(1);
  }

  /** Both return false if the player could not be placed. */
  private followPaused(target: Target, fresh: boolean, trigger: Trigger): boolean {
    const { adapter, mono } = this.o;
    const next = this.nextPlay(target);
    const { early } = this;
    const isOff = early !== null && (early.rev !== next?.rev || target.now < next.at - early.cost - EARLY_SLACK);
    if (isOff) this.early = null; // that play is gone, or no longer so near
    if (!this.early) {
      if (fresh || isOff || trigger !== 'event') this.pausePlayer();
      this.setRate(1);
      const isStuck = trigger === 'check' && this.isStuckSeeking() && this.drifting.mayJump(mono(), adapter.canChangeRate);
      if (isStuck && this.canPlace() && this.seekTo(target)) this.drifting.escaped(mono());
      const isStill = this.isLoaded() && !this.seek && !adapter.seeking();
      const isAway = Math.abs(this.offBy(target)) > (this.tries ? READY_TOLERANCE + EPSILON : PLACE_PAUSED);
      if (isAway && this.tries < PAUSED_TRIES && (fresh ? this.canPlace() : isStill)) {
        if (!this.seekTo(target)) return false;
        this.tries++;
      }
      if (!next || !this.isDue(next, target)) return true;
    }
    const isMine = trigger !== 'event' || !this.early; // once started, an event does not start it again
    if (isMine && adapter.paused() && next && this.startPlayer(trigger === 'check')) {
      this.early = { rev: next.rev, cost: this.startCost() };
    }
    return true;
  }

  private followPlaying(target: Target, fresh: boolean, trigger: Trigger): boolean {
    const { adapter } = this.o;
    if (!this.canPlace()) this.ahead = null;
    if (!this.canPlace() || this.hold !== null) return true;
    let done = true;
    if (this.ahead) {
      const placed = this.waitAhead(target);
      if (placed === null) return true;
      if (placed && adapter.paused() && !adapter.ended()) {
        this.setRate(1);
        this.startPlayer(true);
      }
      return placed;
    } else if (fresh) {
      if (Math.abs(this.offBy(target)) > PLACE_PLAYING) done = this.inGesture ? this.seekTo(target) : this.placeAhead(target);
      if (this.ahead) return done;
    } else if (trigger === 'check') {
      this.correct(target);
      if (this.hold !== null || this.ahead) return true;
    }
    if (done && adapter.paused() && !adapter.ended()) {
      this.setRate(1);
      if (fresh || trigger !== 'event') this.startPlayer(fresh || trigger === 'check');
    }
    return done;
  }

  /**
   * Paused where the timeline will be once a seek is surely done, to start it exactly when the timeline is there.
   * Near the end, or where seeking costs more than the longest wait, as before: seek to where it will be, and play.
   * False if it could not seek.
   */
  private placeAhead(target: Target, again = false): boolean {
    const lead = again ? Math.min(AHEAD_MAX, 2 * (this.ahead?.lead ?? AHEAD_MIN)) : this.lead();
    const to = this.positionIn(target, lead);
    this.ahead = null;
    if (lead > AHEAD_MAX || to >= this.ownEnd() || (target.t.duration > 0 && to >= target.t.duration)) return this.seekTo(target);
    this.pausePlayer();
    this.setRate(1);
    if (!this.seekTo(target, to, 0)) return false;
    this.ahead = { to, due: target.now + lead, lead, again };
    return true;
  }

  /** ms; over AHEAD_MAX it is not worth waiting for. */
  private lead(): number {
    const seek = this.coldAt !== null ? this.coldSeekCost.value(this.seekCost) : this.seekCost.value();
    return Math.max(AHEAD_MIN, seek * AHEAD_SEEKS + this.aheadStartCost() + AHEAD_MARGIN);
  }

  /** What starting after the wait ahead (a seek) costs: as learned, or else the guess. */
  private aheadStartCost(): number {
    return this.freshCost.count() ? this.freshCost.value() : Math.min(GUESS_MAX, FRESH_GUESS);
  }

  /**
   * Started when the timeline is at its place, less what starting costs. A seek not done by then is aimed once more;
   * the second is played on as it is, which then plays when it is done. A stall: as before. Null while it waits, else
   * whether it was placed.
   */
  private waitAhead(target: Target): boolean | null {
    const { adapter } = this.o;
    const ahead = this.ahead!;
    if (adapter.stalled()) {
      this.ahead = null;
      return this.seekTo(target);
    }
    if (target.now < ahead.due - this.aheadStartCost() - EPSILON) {
      if (!adapter.paused() && !adapter.ended()) this.pausePlayer(); // started by someone else
      return null;
    }
    const isThere = this.isLoaded() && !this.seek && !adapter.seeking();
    if (!isThere && !ahead.again) {
      this.placeAhead(target, true);
      return null;
    }
    this.ahead = null;
    return true;
  }

  /** The play this paused player is waiting for, if it is the next thing to happen. */
  private nextPlay(target: Target): Timeline | null {
    const { queue } = this.o;
    const { t, now } = target;
    if (target.play) return null;
    if (t.playing) return target.phase === 0 ? t : null;
    const at = queue.nextChangeAfter(Math.max(now, t.at));
    const next = at === null ? null : queue.active(at);
    return next && next.rev > t.rev && next.playing && next.mediaId === t.mediaId ? next : null;
  }

  /** The picture starts a play cost after play(): time to call it, if the player is where it plays from. */
  private isDue(next: Timeline, target: Target): boolean {
    const { adapter } = this.o;
    const cost = this.startCost();
    return cost > 0 && target.now >= next.at - cost - EPSILON && this.isLoaded() && !this.seek && !adapter.seeking()
      && !adapter.ended() && Math.abs(this.within(next.position) - adapter.position()) <= PLACE_PLAYING;
  }

  /** Where it is, or will be when a seek under way is done, against where it should be then. */
  private offBy(target: Target): number {
    const { adapter, mono } = this.o;
    if (!this.seek) return this.within(target.position) - adapter.position();
    const left = target.play ? Math.max(0, this.seek.cost - (mono() - this.seek.at)) : 0;
    return this.within(this.positionIn(target, left)) - this.seek.to;
  }

  private canPlace(): boolean {
    return this.everLoaded && !this.o.adapter.cannotPlay();
  }

  // ---- drift

  private correct(target: Target): void {
    const { adapter, mono } = this.o;
    const now = mono();
    if (this.isBlocked) return this.drifting.restart();
    if (this.isStuck() && this.jump(target, true)) return;
    const first = this.starting ?? (this.settling?.until === null ? this.settling : null);
    const isSlow = first !== null && now - first.at < PLAY_START;
    if (!this.isLoaded() || this.seek || adapter.seeking() || isSlow || (adapter.paused() && !adapter.ended())) {
      return this.drifting.restart();
    }
    const d = this.within(target.position) - adapter.position();
    const { verdict, far } = this.drifting.judge(d, now, adapter.canChangeRate);
    const isCorrecting = this.rate !== 1;
    if (isCorrecting && (Math.abs(d) < RATE_DONE || Math.sign(d) !== Math.sign(this.rate - 1))) this.setRate(1);
    if (adapter.stalled()) this.setRate(1);
    const isWaiting = verdict === 'jump' && adapter.canChangeRate && !this.drifting.mayJump(now, true);
    if (verdict === 'jump' && !isWaiting) this.jump(target, false);
    else if (adapter.stalled() || (far && !isWaiting)) return;
    else if (isWaiting) {
      if (Math.abs(d) <= STEER_MAX) this.adjustRate(d);
      else this.setRate(1);
    } else if (adapter.canChangeRate) {
      if (this.rate !== 1 || verdict === 'small') this.adjustRate(d);
    } else if (verdict === 'small' && this.drifting.mayCorrect(now, false) && !adapter.ended()) {
      const hold = -d * 1000 - this.playCost.value(this.freshCost);
      if (hold > 0) this.startHold(hold);
      else this.jump(target, false); // stopping and starting alone takes longer
    }
  }

  /** Steers until a check renews it, or the difference is made up. */
  private adjustRate(d: number): void {
    const rate = 1 + Math.min(RATE_MAX, Math.max(-RATE_MAX, d / 2));
    if (this.rate === 1 || Math.abs(rate - this.rate) > RATE_STEP - EPSILON) this.setRate(rate);
    if (this.rate === 1) return;
    this.clear('rateEnd');
    this.rateEnd = this.o.timers.set(() => {
      this.rateEnd = null;
      this.setRate(1);
    }, (Math.abs(d) / Math.abs(this.rate - 1)) * 1000);
  }

  private jump(target: Target, isStuck: boolean): boolean {
    const { adapter, mono } = this.o;
    const now = mono();
    if (!this.drifting.mayJump(now, adapter.canChangeRate)) return false;
    if (isStuck) {
      if (!this.seek && Math.abs(this.offBy(target)) <= PLACE_PLAYING) return false;
    } else if (adapter.stalled() && !adapter.isBuffered(this.jumpTarget(target))) return false;
    this.setRate(1);
    // A TV's jump seeks and plays on, as a still picture while the others play is off too; a PC's waits ahead.
    if (!(isStuck || !adapter.canChangeRate ? this.seekTo(target) : this.placeAhead(target))) return false;
    if (isStuck) this.drifting.escaped(now);
    else this.drifting.jumped(now);
    return true;
  }

  /** Where a drift jump will seek to: a PC's waits ahead by a lead (unless that is not worth it), a TV's lands by its cost. */
  private jumpTarget(target: Target): number {
    if (!this.o.adapter.canChangeRate) return this.aim(target);
    const lead = this.lead();
    const to = this.positionIn(target, lead);
    const isAhead = lead <= AHEAD_MAX && to < this.ownEnd() && !(target.t.duration > 0 && to >= target.t.duration);
    return isAhead ? to : this.aim(target);
  }

  /** Ahead without a rate to change: it waits for exactly the difference. */
  private startHold(ms: number): void {
    this.drifting.corrected(this.o.mono());
    this.drifting.restart();
    this.pausePlayer();
    const { media } = this;
    this.hold = this.o.timers.set(() => {
      this.hold = null;
      this.attempt(() => {
        const { adapter } = this.o;
        const isLost = !this.target() && !this.o.mustPause() && adapter.mediaId() === media;
        if (isLost && adapter.paused() && !adapter.ended()) this.startPlayer(true); // half an action is worse than none
      });
      this.evaluate('wake');
    }, ms);
  }

  // ---- the player

  private setRate(r: number): void {
    const { adapter } = this.o;
    if (r === 1) this.clear('rateEnd');
    if (r === this.rate || !adapter.canChangeRate) return;
    if (r !== 1) this.settling = null; // what follows is not the player's own pace
    if (this.attempt(() => adapter.setRate(r))) this.rate = r;
  }

  private pausePlayer(): void {
    const { adapter } = this.o;
    const isStarting = this.playCall !== null;
    this.forgetPlay();
    this.clear('hold');
    this.early = null;
    if (isStarting || !adapter.paused()) this.attempt(() => adapter.pause());
  }

  private forgetPlay(): void {
    this.playCall = null;
    this.starting = null;
    this.refusals = 0;
    this.clear('retry');
  }

  /** `last`: also when the retries are used up. False if play() was not called. */
  private startPlayer(last: boolean): boolean {
    const { adapter, timers, mono } = this.o;
    if (this.isBlocked || this.retry !== null) return false;
    if (this.playCall && mono() - this.playCall.at < PLAY_LOST) return false;
    if (this.refusals > PLAY_RETRIES.length && !last) return false;
    const call = { at: mono() };
    this.playCall = call;
    this.starting = this.seek ? null : { at: call.at, position: adapter.position(), clean: true, cost: this.fresh ? this.freshCost : this.playCost };
    this.callPlay().then(() => {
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
    return true;
  }

  private callPlay(): Promise<void> {
    try {
      return Promise.resolve(this.o.adapter.play());
    } catch (e) {
      return Promise.reject(e);
    }
  }

  /** Uses up a gesture for the plays to come, unheard. */
  private prime(): void {
    const { adapter } = this.o;
    this.running = true;
    this.attempt(() => adapter.setMuted?.(true));
    this.callPlay().catch(() => {});
    this.attempt(() => adapter.pause());
    this.attempt(() => adapter.setMuted?.(false));
    this.running = false;
  }

  /** By default to where it will be once the seek and what follows are done. */
  private seekTo(target: Target, to = this.aim(target), cost = this.cost(target)): boolean {
    const { adapter, mono } = this.o;
    const seek = { to, at: mono(), cost, clean: !adapter.stalled(), cold: this.coldAt !== null };
    this.starting = this.settling = null;
    this.fresh = true;
    this.drifting.restart();
    const before = this.seek;
    this.seek = seek;
    if (this.attempt(() => adapter.seek(to))) return true;
    this.seek = before;
    return false;
  }

  /** Where to seek to be right when it is done. */
  private aim(target: Target): number {
    return this.within(this.positionIn(target, this.cost(target)));
  }

  private cost(target: Target): number {
    if (!target.play) return 0;
    const { freshCost, resumeCost } = this;
    const then = this.o.adapter.paused() ? freshCost.value() : resumeCost.value(freshCost, GUESS_MAX);
    const seek = this.coldAt !== null ? this.coldSeekCost.value(this.seekCost) : this.seekCost.value();
    return seek + then;
  }

  /** Without an example from a pause it starts at its moment, rather than too early by what a seek costs. */
  private startCost(): number {
    return this.fresh ? this.freshCost.value() : this.playCost.value();
  }

  // ---- what the player did since

  private observe(): void {
    const { adapter, mono } = this.o;
    const now = mono();
    const isGap = now - this.lookedAt > GAP;
    this.lookedAt = now;
    this.observeMedia();
    if (this.isBlocked && !adapter.paused()) { // by hand
      this.isBlocked = false;
      this.placed = null;
    }
    if (this.seek && isGap) this.seek.clean = false;
    if (this.starting && isGap) this.starting.clean = false;
    this.observeSettling(now, isGap);
    this.observeSeek(now);
    this.observeStart(now);
    if (!adapter.paused() && !adapter.seeking() && !this.seek && !this.starting) {
      this.fresh = false;
      if (adapter.position() > (this.coldAt ?? Infinity)) this.coldAt = null; // unpaused alone may still be loading
    }
    this.observeStuck(now);
  }

  private observeMedia(): void {
    const id = this.o.adapter.mediaId();
    if (id !== this.media) {
      if (this.media !== null) this.rate = NaN;
      this.media = id;
      this.everLoaded = this.wasLoaded = this.wasLost = false;
      this.seek = this.starting = this.settling = null;
      this.fresh = true;
      this.placed = null;
      this.ahead = null;
      this.clear('rateEnd');
    }
    if (this.o.adapter.failed?.()) {
      this.wasLost = true;
      this.ahead = null;
    }
    const loaded = this.isLoaded();
    if (loaded && this.wasLost) this.foundAgain();
    if (loaded && !this.wasLoaded) this.fresh = true;
    if (loaded && !this.wasLoaded && !this.seek) { // loaded again: it may be anywhere
      this.coldAt = this.o.adapter.position();
      this.tries = 0;
      if (this.rate !== 1 && !Number.isNaN(this.rate)) this.setRate(1);
    }
    this.wasLoaded = loaded;
    if (loaded) this.everLoaded = true;
  }

  /** What was tried while it was lost counts for nothing, and it is wherever it happens to be. */
  private foundAgain(): void {
    this.wasLost = false;
    this.seek = this.starting = this.settling = null;
    this.placed = null;
    this.drifting.newRev();
  }

  private observeSeek(now: number): void {
    const { adapter } = this.o;
    const { seek } = this;
    if (!seek || !this.isLoaded() || adapter.seeking()) return;
    this.seek = null;
    this.coldAt = null;
    const ahead = adapter.position() - seek.to;
    const playable = adapter.paused() ? 0 : (now - seek.at) / 1000;
    const isThere = ahead >= -LANDED && ahead <= LANDED + playable;
    if (!isThere || !seek.clean) return;
    const cost = Math.max(0, now - seek.at - (adapter.paused() ? 0 : Math.max(0, ahead) * 1000));
    (seek.cold ? this.coldSeekCost : this.seekCost).learn(cost);
    if (adapter.paused()) return;
    this.settling = { cost: this.resumeCost, at: seek.at + cost, position: seek.to, from: adapter.position(), until: null };
  }

  private observeStart(now: number): void {
    const { adapter } = this.o;
    const { starting } = this;
    if (!starting) return;
    if (adapter.stalled()) starting.clean = false;
    const moved = adapter.position() - starting.position;
    if (moved > 0 && starting.clean) {
      this.settling = { cost: starting.cost, at: starting.at, position: starting.position, from: starting.position, until: null };
      this.observeSettling(now, false);
    }
    if (moved !== 0) this.starting = null;
  }

  private observeSettling(now: number, isGap: boolean): void {
    const { adapter } = this.o;
    const { settling } = this;
    if (!settling) return;
    const position = adapter.position();
    const moved = position - settling.position;
    const isSought = moved < -LANDED || moved > LANDED + (now - settling.at) / 1000; // by someone else
    if (isGap || isSought || adapter.paused() || adapter.seeking() || adapter.stalled()) {
      this.settling = null;
      return;
    }
    if (settling.until === null) {
      if (position <= settling.from) return;
      settling.until = now + SETTLE - (position - settling.from) * 1000;
    }
    if (now < settling.until) return;
    this.settling = null;
    settling.cost.learn(now - settling.at - moved * 1000);
  }

  private observeStuck(now: number): void {
    const { adapter } = this.o;
    const what = this.seek ?? (adapter.stalled() || adapter.seeking() ? 'stall' : null);
    if (!what) {
      this.stuck = null;
      return;
    }
    const position = adapter.position();
    const loaded = adapter.progress?.() ?? adapter.buffered();
    const last = this.stuck;
    const isNew = !last || last.what !== what;
    if (isNew || position !== last.position || (adapter.progress ? loaded !== last.loaded : loaded > last.loaded + EPSILON)) {
      this.stuck = { what, since: isNew && this.seek ? this.seek.at : now, position, loaded };
    }
  }

  private isStuck(): boolean {
    return this.stuck !== null && this.o.mono() - this.stuck.since >= this.drifting.escapeAfter();
  }

  private isStuckSeeking(): boolean {
    return this.isStuck() && this.seek !== null && this.stuck?.what === this.seek;
  }

  // ---- facts

  private target(): Target | null {
    const server = this.o.serverNow();
    if (server === null) return null;
    const now = server + this.o.delayMs();
    let t = this.o.queue.active(now);
    if (!t) return null;
    const acted = this.generation === this.o.queue.generation ? this.acted : null;
    if (acted && t.rev < acted.t.rev) t = acted.t;
    let position = positionAt(t, now);
    const isStarted = t.playing && now >= t.at;
    let phase: Phase = !isStarted ? 0 : t.duration > 0 && position >= t.duration ? 2 : 1;
    if (acted?.t.rev === t.rev && phase < acted.phase) { // a clock stepping back undoes nothing
      if (acted.phase === 1) phase = 1;
      else if (t.duration - position <= END_HELD) { phase = 2; position = t.duration; }
    }
    return { t, now, phase, position, play: phase === 1 };
  }

  private positionIn(target: Target, ms: number): number {
    return target.play ? positionAt(target.t, target.now + ms) : target.position;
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
    const cost = this.startCost();
    let next = this.o.queue.nextChangeAfter(now) ?? Infinity;
    if (this.ahead) next = Math.min(next, Math.max(now, this.ahead.due - this.aheadStartCost()));
    const target = this.target();
    const play = target && this.nextPlay(target);
    if (play && play.at - cost > now) next = Math.min(next, play.at - cost);
    if (next === Infinity) return;
    this.timer = this.o.timers.set(() => {
      this.timer = null;
      this.evaluate('wake');
    }, Math.min(TIMER_MAX, Math.max(0, Math.ceil(next - now))));
  }

  private clear(which: 'timer' | 'hold' | 'retry' | 'rateEnd'): void {
    if (this[which] !== null) this.o.timers.clear(this[which]);
    this[which] = null;
  }

  private notify(): void {
    if (this.stopped) return;
    let isNews = false;
    this.attempt(() => {
      const said = this.summary();
      isNews = said !== this.said;
      this.said = said;
    });
    if (isNews) for (const cb of [...this.listeners]) this.attempt(cb);
  }

  /** What the server should hear at once when it changes. */
  private summary(): string {
    const r = this.report();
    const target = this.target();
    const isThere = target !== null && !target.play && r.loaded && !this.seek && !this.o.adapter.seeking()
      && Math.abs(r.position - target.position) <= READY_TOLERANCE + EPSILON;
    return [this.generation, r.rev, r.loaded, r.stalled, r.blocked, r.ended, r.cannotPlay, isThere,
      isThere && r.buffered >= READY_BUFFER].join();
  }
}
