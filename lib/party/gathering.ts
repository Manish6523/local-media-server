// Who the room waits for, and until when. Members are judged by their last report; time is a parameter.
import {
  CATCHING_UP_LIMIT, CATCHING_UP_MAX_EPISODES, CATCHING_UP_WINDOW, GATHER_LIMIT, LEAD_MAX, LOAD_LIMIT,
  READY_BUFFER, READY_TOLERANCE, SILENT_AFTER, STALL_BUDGET, STALL_BUDGET_WINDOW, STALL_THRESHOLD,
  type MemberStatus, type Timeline,
} from './protocol';
import type { Member } from './seats';

export type GatherKind = 'start' | 'seek' | 'play' | 'stall';

interface Wait {
  kind: GatherKind;
  /** Reports for these revs count: several when the target stayed while something else changed. */
  firstRev: number;
  rev: number;
  from: number;
  deadline: number;
  /** Present when it began; only these can be waited for, so newcomers never stop anyone. */
  present: Set<string>;
  /** A stall wait cut short by the budget marks nobody: there was no fair chance. */
  marks: boolean;
  /** A seek or play that also lasts while present members still load, as long as they are active. */
  forLoading: boolean;
  /** Present and still loading when it began: only a start wait holds that against them. */
  loaders: Set<string>;
}

/** What the room remembers about a weak member, also while it is away. */
interface History {
  /** Moments it was marked catching up, within the last 5 min. */
  marks: number[];
  /** Catching up until then; Infinity until `waitForAll`. */
  until: number;
  /** When it last made the room wait for a stall. */
  causedAt: number;
}

/** No stall wait within this long of a resume, which itself makes players stall for a moment. */
const RESUME_GRACE = 2000;
/** Longer with nothing processed: the server was blocked. Never reached by ticks every 250 ms. */
const BLOCKED_AFTER = 1000;
/** The part of a block that would have passed anyway. */
const TICK = 250;
/** Reported positions are floats. */
const EPSILON = 1e-6;

export class Gathering {
  private wait: Wait | null = null;
  private readonly histories = new Map<string, History>();
  /** Present at start or media, not loaded since, and still given time for it, until then. */
  private readonly expected = new Map<string, number>();
  private stallWaits: { from: number; to: number }[] = [];

  get waiting(): boolean {
    return this.wait !== null;
  }

  // ---- the wait

  /** `expected`: who was there at this moment. A seek during a start wait moves that wait, with at least 5 s left. */
  begin(now: number, rev: number, kind: GatherKind, expected: string[]): void {
    if (this.wait?.kind === 'start' && kind === 'seek') {
      this.adopt(rev, true);
      this.wait.deadline = Math.max(this.wait.deadline, now + GATHER_LIMIT);
      return;
    }
    this.cancel(now);
    const limit = kind === 'start' ? LOAD_LIMIT : kind === 'stall' ? Math.min(GATHER_LIMIT, this.stallBudget(now)) : GATHER_LIMIT;
    this.wait = {
      kind, firstRev: rev, rev, from: now, deadline: now + limit, present: new Set(expected),
      marks: kind !== 'stall' || limit >= GATHER_LIMIT, forLoading: false, loaders: new Set(),
    };
  }

  /** These may take up to 15 s to load before they are nobody to wait for. */
  expect(now: number, ids: string[]): void {
    this.expected.clear();
    for (const id of ids) this.expected.set(id, now + LOAD_LIMIT);
  }

  isExpected(m: Member, now: number): boolean {
    const until = this.expected.get(m.id);
    if (until === undefined || m.loaded) return false;
    return now < until || this.wait?.kind === 'start'; // a start wait ends by its own limit, which marks them
  }

  /** From the first loaded report on it is a member like any other, also after a refresh. */
  hasLoaded(id: string): void {
    this.expected.delete(id);
  }

  /** The same wait under a new rev. Whoever was ready stays so, unless the target moved. */
  adopt(rev: number, moved: boolean): void {
    if (!this.wait) return;
    this.wait.rev = rev;
    if (moved) this.wait.firstRev = rev;
  }

  /**
   * Right after `begin`. A seek or play while members still load leaves them the rest of their time, while they are
   * active and heard from. Once they have loaded it has its own limit again, but whoever was loading is not marked
   * by it (nor by a stall wait): loading is held against them only by a start.
   */
  allowLoading(now: number, members: Member[]): void {
    const { wait } = this;
    if (!wait || wait.kind === 'start') return;
    if (wait.kind !== 'stall') wait.forLoading = true;
    for (const m of members) if (wait.present.has(m.id) && this.isExpected(m, now)) wait.loaders.add(m.id);
  }

  cancel(now: number): void {
    if (this.wait?.kind === 'stall') this.stallWaits.push({ from: this.wait.from, to: now });
    this.wait = null;
  }

  evaluate(now: number, members: Member[], t: Timeline): 'waiting' | 'done' {
    return members.some((m) => this.isWaitingFor(m, now, t)) ? 'waiting' : 'done';
  }

  isWaitingFor(m: Member, now: number, t: Timeline): boolean {
    return this.wait !== null && this.wait.present.has(m.id) && this.isActive(m, now, t) && !isReady(m, t, this.wait.firstRev, this.wait.rev);
  }

  /** The limit has passed: whoever is still missing is not waited for any more. Loading counts only against a start. */
  expire(now: number, members: Member[], t: Timeline): void {
    const { wait } = this;
    if (wait?.marks) {
      for (const m of members) {
        if (this.isWaitingFor(m, now, t) && (wait.kind === 'start' || !wait.loaders.has(m.id))) this.mark(m.id, now);
      }
    }
    this.cancel(now);
  }

  /** Play from a pause waits only if somebody is not where it will play from. Reports from `firstRev` on count. */
  mustWaitToPlay(now: number, members: Member[], paused: Timeline, position: number, firstRev: number): boolean {
    return members.some((m) => this.isActive(m, now, paused) && !isReady(m, { ...paused, position }, firstRev, paused.rev));
  }

  /** Someone whose readiness matters. Loading and silence are excused while expected. */
  private isActive(m: Member, now: number, t: Timeline): boolean {
    const r = m.report;
    if (m.socketId === null || this.isCatchingUp(m.id)) return false;
    if (r && (r.hidden || r.blocked)) return false; // of the device, so true for a new title as well
    const own = r?.mediaId === t.mediaId ? r : null;
    if (own?.cannotPlay) return false;
    if (this.isExpected(m, now)) return true;
    return own !== null && own.loaded && now < m.heardAt + SILENT_AFTER;
  }

  // ---- stalls

  /** The stall that next makes the room wait, not before `from`. */
  nextStall(members: Member[], t: Timeline, from: number): { at: number; id: string } | null {
    if (!t.playing) return null;
    let next: { at: number; id: string } | null = null;
    for (const m of members) {
      if (m.stalledSince === null || m.stallDeclined) continue;
      const at = Math.max(from, m.stalledSince + STALL_THRESHOLD, t.at + RESUME_GRACE);
      if ((!next || at < next.at) && this.isActive(m, at, t)) next = { at, id: m.id };
    }
    return next;
  }

  canWaitForStall(memberId: string, now: number): boolean {
    return !this.isCatchingUp(memberId) && !this.causedRecently(memberId, now) && this.stallBudget(now) >= LEAD_MAX;
  }

  caused(memberId: string, now: number): void {
    this.history(memberId).causedAt = now;
  }

  /** A second stall within 60 s is caught up with; a stall without budget is just not waited for. */
  declineStall(m: Member, now: number): void {
    m.stallDeclined = true;
    if (this.causedRecently(m.id, now)) this.mark(m.id, now);
  }

  private causedRecently(memberId: string, now: number): boolean {
    return now - (this.histories.get(memberId)?.causedAt ?? -Infinity) < STALL_BUDGET_WINDOW;
  }

  /** What is left of it. Less than the longest lead is as good as nothing: it would end before all have stopped. */
  private stallBudget(now: number): number {
    const start = now - STALL_BUDGET_WINDOW;
    this.stallWaits = this.stallWaits.filter((w) => w.to > start);
    return this.stallWaits.reduce((left, w) => left - (w.to - Math.max(start, w.from)), STALL_BUDGET);
  }

  // ---- catching up

  private isCatchingUp(id: string): boolean {
    return this.histories.has(id) && this.history(id).until > -Infinity;
  }

  private mark(id: string, now: number): void {
    const h = this.history(id);
    h.marks = [...h.marks.filter((at) => now - at < CATCHING_UP_WINDOW), now];
    h.until = h.marks.length >= CATCHING_UP_MAX_EPISODES ? Infinity : now + CATCHING_UP_LIMIT;
  }

  waitForAll(now: number, members: Member[]): void {
    this.histories.clear();
    this.stallWaits = [];
    if (this.wait?.kind === 'stall') this.wait.from = now;
    for (const m of members) m.stallDeclined = false;
  }

  forget(id: string): void {
    this.histories.delete(id);
    this.expected.delete(id);
  }

  private history(id: string): History {
    let h = this.histories.get(id);
    if (!h) this.histories.set(id, h = { marks: [], until: -Infinity, causedAt: -Infinity });
    return h;
  }

  // ---- time

  /**
   * Every moment at which time alone changes an answer above, except the limit and stalls. Only those after
   * `from` still change something.
   */
  nextChange(members: Member[], t: Timeline, from: number): number | null {
    let next: number | null = null;
    const add = (at: number) => { if (at > from && (next === null || at < next)) next = at; };
    for (const [, h] of this.histories) if (h.until !== -Infinity) add(h.until);
    if (this.wait) {
      for (const m of members) {
        if (!this.isWaitingFor(m, from, t)) continue;
        add(m.heardAt + SILENT_AFTER);
        add(this.expected.get(m.id) ?? -Infinity);
      }
    }
    return next;
  }

  /** Ends the catching up that has lasted until `now`. */
  release(now: number): void {
    for (const [, h] of this.histories) if (h.until <= now) h.until = -Infinity;
  }

  /** The limit, as it stands at `now`. */
  deadline(now: number, members: Member[], t: Timeline): number | null {
    const { wait } = this;
    if (!wait) return null;
    let at = wait.deadline;
    if (wait.forLoading) {
      for (const m of members) {
        if (wait.present.has(m.id) && this.isExpected(m, now) && this.isActive(m, now, t) && now < m.heardAt + SILENT_AFTER) {
          at = Math.max(at, this.expected.get(m.id) ?? at);
        }
      }
    }
    return at;
  }

  /**
   * Nothing was processed for `gap`. If the server was blocked, what members said meanwhile is not read yet, so
   * it is not held against them.
   */
  excuseGap(gap: number, members: Member[]): void {
    if (gap <= BLOCKED_AFTER) return;
    const ms = gap - TICK;
    if (this.wait) this.wait.deadline += ms;
    for (const [id, at] of this.expected) this.expected.set(id, at + ms);
    for (const m of members) {
      m.heardAt += ms;
      m.reportAt += ms;
      if (m.stalledSince !== null) m.stalledSince += gap; // all of it: half a second stalled is not a second
    }
  }

  // ---- what others see

  status(m: Member, mediaId: number): MemberStatus {
    const r = m.report;
    const own = r?.mediaId === mediaId ? r : null;
    if (m.socketId === null) return 'reconnecting';
    if (own?.cannotPlay) return 'cannotPlay';
    if (r?.blocked) return 'blocked';
    if (r?.hidden) return 'hidden';
    if (!m.loaded) return 'loading';
    if (this.isCatchingUp(m.id)) return 'catchingUp';
    return own?.loaded ? 'insync' : 'loading';
  }
}

/** Has what it takes to play on from the position of `t`, and says so for one of these revs. */
function isReady(m: Member, t: Timeline, firstRev: number, rev: number): boolean {
  const r = m.report;
  if (!r || r.rev < firstRev || r.rev > rev || r.mediaId !== t.mediaId || !r.loaded) return false;
  // Its film may be a little shorter. Past the target it still has to come back.
  if (r.ended) return r.position - t.position <= READY_TOLERANCE + EPSILON;
  const nearEnd = t.duration > 0 && t.position >= t.duration - READY_BUFFER;
  return !r.stalled && (nearEnd || r.buffered >= READY_BUFFER)
    && Math.abs(r.position - t.position) <= READY_TOLERANCE + EPSILON;
}
