// One party: roles, commands and the shared timeline. Pure: time, tokens and sending are injected.
import {
  BROADCAST_INTERVAL, EMPTY_PAUSE_AFTER, HOST_RECLAIM_LIFETIME, ROOM_LIFETIME, SEAT_RELEASE_AFTER,
  SILENT_AFTER, type Command, type PublicMember, type Report, type Timeline,
} from './protocol';
import { Gathering, type GatherKind } from './gathering';
import { Seats, type Member } from './seats';
import { applyEnd, applyPause, applyPlay, applySeek, leadFor, nextAt, positionAt } from './timeline';

/**
 * `now()` must not go backwards. `emit`: `to` is a member id or 'all'; it may be called inside
 * addMember and resume, before they return.
 * Data: timeline Timeline, members PublicMember[], system { text }, ended { reason }.
 */
export interface RoomDeps {
  now(): number;
  randomToken(): string;
  durationOf(mediaId: number): number;
  emit(to: string | 'all', event: 'timeline' | 'members' | 'ended' | 'system', data: unknown): void;
}

export interface JoinRequest { requestId: string; name: string }

/**
 * held: `hostId` is host, perhaps away for under 30 s.
 * undecided: the role is free, but a home member is away for under 30 s; nothing stops until that seat is settled.
 * reserved: everyone was gone, only `hostId` may take it back.
 * open: nobody at home was there. Undecided or open, the next home member takes it.
 */
type HostState = 'held' | 'undecided' | 'reserved' | 'open';

/** Something that happens by itself at a moment. `run` makes it not happen again. */
interface Mark { at: number; run(): void }

const COMMAND_ID_MAX = 100;
const COMMAND_IDS_KEPT = 200;
/** A room left alone for longer looks blocked at 1 s; this leaves room for late timers. */
const SIGN_OF_LIFE = 500;
const WAITING_FOR_HOST = 'Waiting for the host';

export class PartyRoom {
  status: 'waiting' | 'started' | 'ended' = 'waiting';
  private readonly seats: Seats;
  /** The active step and every pending one, ordered by `at`. Never empty. */
  private steps: Timeline[];
  private lastBroadcast: number;
  private lastMembers = '[]';
  private readonly gathering = new Gathering();
  /** Of the last title change. */
  private titleRev = 1;
  /** The first rev whose place the latest step still has: only a learned duration keeps it. */
  private placeRev = 1;
  /** Everything up to here has been applied. */
  private settledAt: number;

  private hostId: string | null = null;
  private hostState: HostState = 'open';
  /** When the host went away, for the 10 min limit. Unused while held. */
  private hostGoneAt: number;
  private hostLapsed = false;
  /** A reserved role does not stop playback before this; null once it does. */
  private hostGraceUntil: number | null = null;
  private hostWaitAnnounced = false;

  /** Where to pause if the room stays empty; null when there is nothing to pause. */
  private emptiedPosition: number | null = null;

  constructor(readonly code: string, mediaId: number, startPosition: number, private readonly deps: RoomDeps) {
    const now = deps.now();
    this.seats = new Seats(now);
    this.hostGoneAt = now;
    this.lastBroadcast = now;
    this.settledAt = now;
    const t: Timeline = {
      rev: 1, mediaId, playing: false, intent: false, gathering: false,
      position: Number.isFinite(startPosition) ? startPosition : 0,
      at: now, duration: this.durationOf(mediaId), serverTime: now,
    };
    this.steps = [{ ...t, position: positionAt(t, now) }];
  }

  // ---- seats. Every entry point settles first: what time alone has caused comes before what happens now.
  // It settles again at the end: what happened may complete a wait at once.

  /** Throws when the room has ended. */
  addMember(name: string, socketId: string, home: boolean): { memberId: string; token: string } {
    this.settle();
    if (this.status === 'ended') throw new Error('party ended');
    this.disconnect(socketId);
    const m = this.seats.add(name, this.deps.randomToken(), socketId, home);
    this.arrived(m);
    this.settle();
    return { memberId: m.id, token: m.token };
  }

  /** Null: no such seat. */
  resume(token: string, socketId: string): { memberId: string; replacedSocketId: string | null } | null {
    this.settle();
    const m = this.seats.byToken(token);
    if (this.status === 'ended' || !m) return null;
    if (m.socketId !== socketId) this.disconnect(socketId); // one socket holds one seat
    const replacedSocketId = m.socketId !== socketId ? m.socketId : null;
    this.seats.occupy(m, socketId);
    this.arrived(m);
    this.settle();
    return this.hasEnded() ? null : { memberId: m.id, replacedSocketId };
  }

  /** A socket that no longer holds a seat (replaced) changes nothing. */
  disconnect(socketId: string): void {
    this.settle();
    const m = this.seats.bySocket(socketId);
    if (this.status === 'ended' || !m) return;
    this.changePresence(() => this.seats.vacate(m, this.deps.now()));
    this.settle();
  }

  leave(memberId: string): void {
    this.settle();
    const m = this.seats.byId(memberId);
    if (this.status === 'ended' || !m) return;
    const now = this.deps.now();
    this.changePresence(() => this.seats.remove(m, now));
    this.gathering.forget(m.id);
    if (m.id === this.hostId) {
      this.hostId = null;
      this.hostGone(now);
    }
    this.enforceHost(now);
    this.settle();
    this.emitMembers(); // also when that ended the room
  }

  private arrived(m: Member): void {
    if (m.id === this.hostId && this.hostState === 'reserved') this.hostState = 'held';
    else if (this.hostState === 'open' || this.hostState === 'undecided') this.promote();
    this.emitMembers();
    if (!this.enforceHost(this.deps.now()) && this.waitingForHost()) this.deps.emit(m.id, 'system', { text: WAITING_FOR_HOST });
  }

  /** Remembers where the room was when the last member goes. */
  private changePresence(change: () => void): void {
    const wasEmpty = this.seats.emptiedAt !== null;
    change();
    if (wasEmpty || this.seats.emptiedAt === null) return;
    const t = this.latest();
    // From the latest step, so a seek still pending at this moment is kept.
    this.emptiedPosition = t.intent ? positionAt(t, this.seats.emptiedAt) : null;
  }

  // ---- host role

  handOver(fromId: string, toId: string): boolean {
    this.settle();
    const to = this.seats.byId(toId);
    if (this.status === 'ended' || !this.canCommand(fromId) || fromId === toId || !to?.home || to.socketId === null) return false;
    this.hostId = toId;
    this.emitMembers();
    return true;
  }

  private isHost(memberId: string): boolean {
    return this.hostState === 'held' && this.hostId === memberId;
  }

  private canCommand(memberId: string): boolean {
    return this.isHost(memberId) && this.seats.byId(memberId)?.socketId != null;
  }

  /** Gives the role to the longest-present connected home member, if there is one. */
  private promote(): boolean {
    const next = this.seats.longestPresentHome();
    if (!next) return false;
    this.hostId = next.id;
    this.hostState = 'held';
    return true;
  }

  private hostGone(at: number): void {
    this.hostGoneAt = at;
    this.hostLapsed = false;
    this.decideHost();
  }

  private decideHost(): void {
    if (this.promote()) return;
    const { emptiedAt } = this.seats;
    if (this.seats.hasHeldHome()) {
      this.hostState = 'undecided';
    } else if (this.hostId !== null && emptiedAt !== null && this.status === 'started') {
      this.hostState = 'reserved';
      this.hostGraceUntil = emptiedAt + EMPTY_PAUSE_AFTER;
    } else {
      this.hostState = 'open';
    }
  }

  /** The 10 min mark of an absent host. With nobody connected the room's own lifetime decides. */
  private lapseHost(): void {
    this.hostLapsed = true;
    this.hostId = null;
    this.decideHost();
  }

  private waitingForHost(): boolean {
    return this.hostState === 'open' || (this.hostState === 'reserved' && this.hostGraceUntil === null);
  }

  /** With people here and nobody to lead them, the room stops and says why, once, or ends. True: said now. */
  private enforceHost(at: number): boolean {
    if (this.hostState === 'undecided' && !this.seats.hasHeldHome()) this.decideHost();
    if (!this.waitingForHost()) {
      this.hostWaitAnnounced = false;
      return false;
    }
    if (this.seats.emptiedAt !== null) return false;
    if (this.hostLapsed) {
      this.end('hostGone');
      return true;
    }
    this.pause(at);
    if (this.hostWaitAnnounced) return false;
    this.hostWaitAnnounced = true;
    this.deps.emit('all', 'system', { text: WAITING_FOR_HOST });
    return true;
  }

  // ---- what time alone causes

  /**
   * Applies every mark that has passed, in time order, each at its own moment, so the result is the same
   * however late or often this runs.
   */
  private settle(): void {
    const now = this.deps.now();
    this.gathering.excuseGap(now - this.settledAt, this.seats.all());
    for (;;) {
      if (this.hasEnded()) return;
      const mark = this.firstMark();
      if (!mark || mark.at > now) break;
      this.settledAt = Math.max(this.settledAt, mark.at);
      mark.run();
      if (!this.hasEnded()) this.enforceHost(mark.at);
    }
    this.settledAt = now;
    this.emitMembers();
  }

  /**
   * When to call tick() next, for an exact timer: the earliest moment at which time alone changes or sends
   * something, or 0.5 s after the last call, so that a room driven by this alone does not look blocked. Later than now right
   * after tick(). May be a fraction of a ms. Null once ended.
   */
  nextMark(): number | null {
    if (this.hasEnded()) return null;
    return Math.min(this.firstMark()?.at ?? Infinity, this.lastBroadcast + BROADCAST_INTERVAL, this.settledAt + SIGN_OF_LIFE);
  }

  /** The earliest mark, passed or to come. At the same moment, the first listed here. */
  private firstMark(): Mark | null {
    const marks: Mark[] = [];
    const { emptiedAt, unseatedAt } = this.seats;
    if (unseatedAt !== null) marks.push({ at: unseatedAt + SEAT_RELEASE_AFTER, run: () => this.end('empty') });
    if (emptiedAt !== null) {
      const limit = this.status === 'waiting' ? SEAT_RELEASE_AFTER : ROOM_LIFETIME;
      marks.push({ at: emptiedAt + limit, run: () => this.end('empty') });
    }
    const film = applyEnd(this.latest(), Infinity); // whenever that is
    if (film) marks.push({ at: film.at, run: () => this.publish(film) });
    const seat = this.seats.nextMark();
    if (seat?.kind === 'release') {
      marks.push({
        at: seat.at,
        run: () => {
          seat.member.released = true;
          if (this.isHost(seat.member.id)) this.hostGone(seat.member.disconnectedAt);
        },
      });
    }
    if (!this.hostLapsed && (this.hostState === 'reserved' || this.hostState === 'open')) {
      marks.push({ at: this.hostGoneAt + HOST_RECLAIM_LIFETIME, run: () => this.lapseHost() });
    }
    if (seat?.kind === 'expire') marks.push({ at: seat.at, run: () => this.expireSeat(seat.member, seat.at) });
    if (emptiedAt !== null && this.emptiedPosition !== null) {
      const at = emptiedAt + EMPTY_PAUSE_AFTER;
      marks.push({ at, run: () => this.pauseEmptied(at) });
    }
    if (this.hostState === 'reserved' && this.hostGraceUntil !== null) {
      marks.push({ at: this.hostGraceUntil, run: () => { this.hostGraceUntil = null; } });
    }
    this.addWaitMarks(marks);
    let first: Mark | null = null;
    for (const m of marks) if (!first || m.at < first.at) first = m;
    return first;
  }

  private addWaitMarks(marks: Mark[]): void {
    const t = this.latest();
    const members = this.seats.all();
    const from = this.settledAt;
    const change = this.gathering.nextChange(members, t, from);
    if (change !== null) marks.push({ at: change, run: () => this.gathering.release(change) });
    const deadline = this.gathering.deadline(from, members, t);
    if (deadline !== null) {
      if (this.gathering.evaluate(from, members, t) === 'done') {
        marks.push({ at: from, run: () => this.resumePlay(from) });
      } else {
        const at = Math.max(from, deadline);
        marks.push({
          at,
          run: () => {
            this.gathering.expire(at, this.seats.all(), this.latest());
            this.resumePlay(at);
          },
        });
      }
    }
    const stall = this.gathering.nextStall(members, t, from);
    if (stall) marks.push({ at: stall.at, run: () => this.judgeStall(stall.id, stall.at) });
  }

  private expireSeat(m: Member, at: number): void {
    this.seats.remove(m, at);
    this.gathering.forget(m.id);
  }

  private judgeStall(id: string, at: number): void {
    const m = this.seats.byId(id);
    if (!m) return;
    if (!this.gathering.canWaitForStall(id, at)) {
      this.gathering.declineStall(m, at);
      return;
    }
    const t = this.latest();
    const stop = this.commandAt(at);
    const target = positionAt(t, stop); // where everyone else will be, so that they only pause
    if (t.duration > 0 && target >= t.duration) {
      m.stallDeclined = true; // the film ends first
      return;
    }
    this.gathering.caused(id, at);
    this.go(applySeek(t, target, stop), at, 'stall');
  }

  private pauseEmptied(at: number): void {
    this.gathering.cancel(at);
    const t = applyPause(this.latest(), this.commandAt(at));
    this.publish({ ...t, gathering: false, position: positionAt({ ...t, position: this.emptiedPosition ?? t.position }, at) });
    this.emptiedPosition = null;
  }

  tick(): void {
    this.settle();
    if (this.status === 'ended') return;
    if (this.checkDuration()) this.settle(); // a shorter film may have ended
    if (this.deps.now() >= this.lastBroadcast + BROADCAST_INTERVAL) this.broadcast();
  }

  /** True when the server may forget the room. */
  isExpired(): boolean {
    this.settle();
    return this.status === 'ended';
  }

  /** A fresh read of `status`, which settle and enforceHost may change. */
  private hasEnded(): boolean {
    return this.status === 'ended';
  }

  private end(reason: 'hostGone' | 'empty'): void {
    this.status = 'ended';
    this.gathering.cancel(this.deps.now());
    this.deps.emit('all', 'ended', { reason });
  }

  /** Durations are measured late; everything but the end of the film stays as it was. */
  private checkDuration(): boolean {
    const t = this.latest();
    const duration = this.durationOf(t.mediaId);
    if (duration === 0 || duration === t.duration) return false; // a known duration is not forgotten
    const position = Math.min(t.position, duration);
    const placeRev = position === t.position ? this.placeRev : t.rev + 1;
    this.gathering.adopt(t.rev + 1, position !== t.position); // a wait goes on
    this.publish({ ...t, rev: t.rev + 1, duration, position });
    this.placeRev = placeRev;
    return true;
  }

  private durationOf(mediaId: number): number {
    const d = this.deps.durationOf(mediaId);
    return Number.isFinite(d) && d > 0 ? d : 0;
  }

  // ---- commands

  start(memberId: string): boolean {
    this.settle();
    if (this.status !== 'waiting' || !this.canCommand(memberId)) return false;
    this.status = 'started';
    const now = this.deps.now();
    this.gathering.expect(now, this.seats.connected().map((m) => m.id));
    this.go(applyPlay(this.latest(), this.commandAt(now)), now, 'start');
    this.settle();
    return true;
  }

  /** Refused as `invalid` before start and after the end. A repeated accepted id is ok and does nothing. */
  command(memberId: string, commandId: string, c: Command): { ok: boolean; error?: 'notHost' | 'invalid' } {
    this.settle();
    if (this.status === 'ended') return { ok: false, error: 'invalid' };
    const m = this.seats.byId(memberId);
    if (m?.commandIds.has(commandId)) return { ok: true };
    if (!m || !this.canCommand(memberId)) return { ok: false, error: 'notHost' };
    if (this.status !== 'started' || !isCommandId(commandId) || !isCommand(c)) return { ok: false, error: 'invalid' };
    m.commandIds.add(commandId);
    if (m.commandIds.size > COMMAND_IDS_KEPT) m.commandIds.delete(m.commandIds.values().next().value as string);
    this.apply(c);
    this.settle();
    return { ok: true };
  }

  private apply(c: Command): void {
    const t = this.latest();
    const now = this.deps.now();
    const at = this.commandAt(now);
    switch (c.type) {
      case 'play':
        if (!t.intent) this.play(applyPlay(t, at), now); // waiting or playing already does
        break;
      case 'pause':
        this.pause(now);
        break;
      case 'seek':
        this.go(applySeek(t, c.to, at), now, 'seek');
        break;
      case 'media':
        this.changeTitle(c.mediaId, at, now);
        break;
      case 'continue':
        if (this.gathering.waiting) this.resumePlay(now);
        break;
      case 'waitForAll':
        this.gathering.waitForAll(now, this.seats.all());
        break;
    }
  }

  private play(next: Timeline, now: number): void {
    if (this.gathering.mustWaitToPlay(now, this.seats.all(), this.latest(), next.position, this.placeRev)) this.go(next, now, 'play');
    else this.publish(next);
  }

  private changeTitle(mediaId: number, at: number, now: number): void {
    const t = this.latest();
    for (const m of this.seats.all()) this.seats.forgetTitle(m);
    this.titleRev = t.rev + 1;
    // Paused, they are given the same time to load before the next play.
    this.gathering.expect(now, this.seats.connected().map((m) => m.id));
    this.go({ ...t, rev: t.rev + 1, mediaId, position: 0, at, duration: this.durationOf(mediaId) }, now, 'start');
  }

  /** Start, seek, media, stalls, and play that must wait: a room that wants to play first waits at the target. */
  private go(next: Timeline, now: number, kind: GatherKind): void {
    // A declined stall was judged at the old place or moment (the film ending first, the budget): judge it again.
    // This matters only for clients that report stalled while paused or waiting; real adapters do not.
    if (kind !== 'stall') for (const m of this.seats.all()) m.stallDeclined = false;
    if (!next.intent) {
      this.publish(next);
      return;
    }
    const held: Timeline = { ...next, playing: false, gathering: true };
    const there = this.seats.connected().filter((m) => kind === 'start' || m.loaded || this.gathering.isExpected(m, now));
    this.gathering.begin(now, held.rev, kind, there.map((m) => m.id));
    this.gathering.allowLoading(now, there);
    if (this.gathering.evaluate(now, this.seats.all(), held) === 'waiting') {
      this.publish(held);
      return;
    }
    this.gathering.cancel(now);
    this.publish({ ...next, playing: true, gathering: false });
  }

  /** The wait is over: on from its target. */
  private resumePlay(at: number): void {
    const t = this.latest();
    this.gathering.cancel(at);
    this.publish({ ...t, rev: t.rev + 1, playing: true, gathering: false, at: this.commandAt(at) });
  }

  private pause(issuedAt: number): void {
    const t = this.latest();
    if (!t.intent && !t.playing) return;
    this.gathering.cancel(issuedAt);
    this.publish({ ...applyPause(t, this.commandAt(issuedAt)), gathering: false });
  }

  private commandAt(issuedAt: number): number {
    const rtts = this.seats.connected()
      .filter(({ report: r, reportAt }) => r && issuedAt - reportAt <= SILENT_AFTER && !r.hidden && !r.blocked && !r.cannotPlay)
      .map((m) => m.report!.rtt);
    return nextAt(this.latest(), issuedAt, leadFor(rtts));
  }

  report(memberId: string, r: Report): void {
    this.settle();
    const m = this.seats.byId(memberId);
    if (this.status === 'ended' || !m || m.socketId === null || typeof r !== 'object' || r === null) return;
    m.heardAt = this.deps.now();
    // Of another title, or of none: a sign of life and nothing else.
    if (num(r.mediaId) === this.latest().mediaId) this.take(m, r);
    this.settle();
  }

  private take(m: Member, r: Report): void {
    const ofThisTitle = num(r.rev) >= this.titleRev; // the same mediaId may be of before A to B to A
    m.report = {
      rev: num(r.rev), mediaId: num(r.mediaId), position: num(r.position), buffered: num(r.buffered),
      stalled: r.stalled === true, loaded: r.loaded === true && ofThisTitle, hidden: r.hidden === true, blocked: r.blocked === true,
      ended: r.ended === true, cannotPlay: r.cannotPlay === true && ofThisTitle,
      rtt: Number.isFinite(r.rtt) && r.rtt >= 0 ? r.rtt : m.report?.rtt ?? 0,
    };
    m.reportAt = m.heardAt;
    if (m.report.loaded) {
      m.loaded = true;
      this.gathering.hasLoaded(m.id);
    }
    this.noteStall(m, m.report);
  }

  /** Only a member that has played along, and still could, can make the others wait. */
  private noteStall(m: Member, r: Report): void {
    const away = r.hidden || r.blocked;
    const able = r.loaded && !r.cannotPlay;
    const stalled = r.stalled && !r.ended;
    if (away) m.playedAlong = false;
    else if (able && !stalled) m.playedAlong = true;
    if (able && stalled && m.playedAlong) {
      m.stalledSince ??= m.heardAt;
    } else {
      m.stalledSince = null;
      m.stallDeclined = false;
    }
  }

  // ---- timeline and lists

  private latest(): Timeline {
    return this.steps[this.steps.length - 1];
  }

  /** Keeps the steps the way clients do: a newer one replaces any at or after its moment. */
  private publish(t: Timeline): void {
    this.steps = this.steps.filter((s) => s.at < t.at);
    this.steps.push({ ...t });
    this.steps = this.currentSteps();
    this.placeRev = t.rev;
    this.broadcast();
    this.emitMembers(); // a new title makes everyone loading
  }

  private currentSteps(): Timeline[] {
    const now = this.deps.now();
    const passed = this.steps.filter((s) => s.at <= now).length;
    return this.steps.slice(Math.max(0, passed - 1));
  }

  private broadcast(): void {
    this.lastBroadcast = this.deps.now();
    this.deps.emit('all', 'timeline', { ...this.latest(), serverTime: this.lastBroadcast });
  }

  snapshot(memberId: string): {
    timelines: Timeline[]; members: PublicMember[]; isHost: boolean; status: string; requests: JoinRequest[];
  } {
    const serverTime = this.deps.now();
    return {
      timelines: this.currentSteps().map((t) => ({ ...t, serverTime })),
      members: this.publicMembers(),
      isHost: this.isHost(memberId),
      status: this.status,
      requests: [],
    };
  }

  private emitMembers(): void {
    const list = this.publicMembers();
    const json = JSON.stringify(list);
    if (json === this.lastMembers) return;
    this.lastMembers = json;
    this.deps.emit('all', 'members', list);
  }

  private publicMembers(): PublicMember[] {
    const t = this.latest();
    return this.seats.all().filter((m) => !m.released).map((m) => ({
      id: m.id, name: m.name, isHost: this.isHost(m.id), home: m.home, status: this.gathering.status(m, t.mediaId),
      waitingFor: this.gathering.isWaitingFor(m, this.settledAt, t), socketId: m.socketId,
    }));
  }
}

function num(v: unknown): number {
  return typeof v === 'number' && Number.isFinite(v) ? v : 0;
}

function isCommandId(v: unknown): v is string {
  return typeof v === 'string' && v.length > 0 && v.length <= COMMAND_ID_MAX;
}

function isCommand(v: unknown): v is Command {
  if (typeof v !== 'object' || v === null) return false;
  const c = v as { type?: unknown; to?: unknown; mediaId?: unknown };
  switch (c.type) {
    case 'play': case 'pause': case 'continue': case 'waitForAll': return true;
    case 'seek': return Number.isFinite(c.to);
    case 'media': return Number.isSafeInteger(c.mediaId) && (c.mediaId as number) > 0;
    default: return false;
  }
}
