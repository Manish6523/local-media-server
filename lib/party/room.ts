// One party: members, roles, seats and the shared timeline. Pure: time, tokens and sending are injected.
import {
  BROADCAST_INTERVAL, EMPTY_PAUSE_AFTER, HOST_RECLAIM_LIFETIME, ROOM_LIFETIME, SEAT_RELEASE_AFTER, TOKEN_LIFETIME,
  type Command, type MemberStatus, type PublicMember, type Report, type Timeline,
} from './protocol';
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

interface Member {
  id: string;
  token: string;
  name: string;
  home: boolean;
  /** Null while disconnected. */
  socketId: string | null;
  disconnectedAt: number;
  /** Away for over 30 s: hidden and without a role, but the token still works. */
  released: boolean;
  report: Report | null;
  /** Kept across a reconnection, unlike the rest of the last report. */
  rtt: number;
  commandIds: Set<string>;
}

/**
 * held: `hostId` is host, perhaps briefly away. reserved: everyone was gone, only `hostId` may take it back.
 * open: nobody at home was there; the next home member takes it, `hostId` (if any) included.
 */
type HostState = 'held' | 'reserved' | 'open';

const NAME_MAX = 40;
const COMMAND_ID_MAX = 100;
const COMMAND_IDS_KEPT = 200;
const WAITING_FOR_HOST = 'Waiting for the host';

export class PartyRoom {
  status: 'waiting' | 'started' | 'ended' = 'waiting';
  /** By token, in join order. */
  private readonly members = new Map<string, Member>();
  private memberCount = 0;
  /** The active step and every pending one, ordered by `at`. Never empty. */
  private steps: Timeline[];
  private lastBroadcast: number;
  private lastMembers = '[]';

  private hostId: string | null = null;
  private hostState: HostState = 'open';
  /** When the host went away, for the 10 min limit. Unused while held. */
  private hostGoneAt: number;
  /** A reserved role does not stop playback before this. */
  private hostGraceUntil = -Infinity;
  private hostWaitAnnounced = false;

  /** When the last member left; null while someone is connected. */
  private emptiedAt: number | null;
  /** Where to pause if the room stays empty; null when it was not meant to play. */
  private emptiedPosition: number | null = null;

  constructor(readonly code: string, mediaId: number, startPosition: number, private readonly deps: RoomDeps) {
    const now = deps.now();
    this.hostGoneAt = now;
    this.emptiedAt = now;
    this.lastBroadcast = now;
    const t: Timeline = {
      rev: 1, mediaId, playing: false, intent: false, gathering: false,
      position: Number.isFinite(startPosition) ? startPosition : 0,
      at: now, duration: this.durationOf(mediaId), serverTime: now,
    };
    this.steps = [{ ...t, position: positionAt(t, now) }];
  }

  // ---- seats

  /** Throws when the room has ended; check `status` first. */
  addMember(name: string, socketId: string, home: boolean): { memberId: string; token: string } {
    if (this.status === 'ended') throw new Error('party ended');
    this.disconnect(socketId);
    const m: Member = {
      id: `m${++this.memberCount}`, token: this.deps.randomToken(), name: this.freeName(name), home,
      socketId, disconnectedAt: 0, released: false, report: null, rtt: NaN, commandIds: new Set(),
    };
    this.members.set(m.token, m);
    this.arrived(m);
    return { memberId: m.id, token: m.token };
  }

  /** Null: no such seat. */
  resume(token: string, socketId: string): { memberId: string; replacedSocketId: string | null } | null {
    const m = this.members.get(token);
    if (this.status === 'ended' || !m || this.tokenExpired(m)) return null;
    if (m.socketId !== socketId) this.disconnect(socketId);
    const replacedSocketId = m.socketId !== socketId ? m.socketId : null;
    m.socketId = socketId;
    m.released = false;
    m.report = null;
    this.arrived(m);
    return { memberId: m.id, replacedSocketId };
  }

  /** A socket that no longer holds a seat (replaced) changes nothing. */
  disconnect(socketId: string): void {
    const m = this.connected().find((c) => c.socketId === socketId);
    if (this.status === 'ended' || !m) return;
    m.socketId = null;
    m.disconnectedAt = this.deps.now();
    this.noteEmptied();
    this.emitMembers();
  }

  leave(memberId: string): void {
    const m = this.byId(memberId);
    if (this.status === 'ended' || !m) return;
    this.members.delete(m.token);
    if (m.id === this.hostId) {
      this.hostId = null;
      this.hostState = 'open';
      this.hostGoneAt = this.deps.now();
      this.promote();
    }
    this.noteEmptied();
    this.enforceHost();
    this.emitMembers();
  }

  private arrived(m: Member): void {
    this.emptiedAt = null;
    if (m.id === this.hostId) this.hostState = 'held';
    else if (this.hostState === 'open') this.promote();
    const announced = this.hostWaitAnnounced;
    this.emitMembers();
    this.enforceHost();
    if (announced && this.waitingForHost()) this.deps.emit(m.id, 'system', { text: WAITING_FOR_HOST });
  }

  private noteEmptied(): void {
    if (this.emptiedAt !== null || this.connected().length) return;
    this.emptiedAt = this.deps.now();
    const t = this.latest();
    // From the latest step, so a seek still pending at this moment is kept.
    this.emptiedPosition = t.intent ? positionAt(t, this.emptiedAt) : null;
  }

  private freeName(raw: string): string {
    const clean = typeof raw === 'string' ? raw.replace(/\p{Cc}/gu, '').trim() : '';
    const chars = Array.from(clean);
    const cut = (length: number) => chars.slice(0, length).join('').trim();
    if (!chars.length) chars.push(...'Guest');
    const taken = new Set([...this.members.values()].filter((m) => !this.tokenExpired(m)).map((m) => m.name.toLowerCase()));
    let name = cut(NAME_MAX);
    for (let n = 2; taken.has(name.toLowerCase()); n++) name = `${cut(NAME_MAX - ` ${n}`.length)} ${n}`;
    return name;
  }

  // ---- host role

  handOver(fromId: string, toId: string): boolean {
    const to = this.byId(toId);
    if (this.status === 'ended' || !this.canCommand(fromId) || fromId === toId || !to?.home || to.socketId === null) return false;
    this.hostId = toId;
    this.emitMembers();
    return true;
  }

  private isHost(memberId: string): boolean {
    return this.hostState === 'held' && this.hostId === memberId;
  }

  private canCommand(memberId: string): boolean {
    return this.isHost(memberId) && this.byId(memberId)?.socketId != null;
  }

  /** Gives the role to the longest-present connected home member, if there is one. */
  private promote(): boolean {
    const next = this.connected().find((m) => m.home);
    if (!next) return false;
    this.hostId = next.id;
    this.hostState = 'held';
    return true;
  }

  private waitingForHost(): boolean {
    return this.hostState === 'open' || (this.hostState === 'reserved' && this.deps.now() >= this.hostGraceUntil);
  }

  /** With people here and nobody to lead them, the room stops and says why, once. */
  private enforceHost(): void {
    if (!this.waitingForHost()) {
      this.hostWaitAnnounced = false;
      return;
    }
    if (!this.connected().length) return;
    this.pause();
    if (this.hostWaitAnnounced) return;
    this.hostWaitAnnounced = true;
    this.deps.emit('all', 'system', { text: WAITING_FOR_HOST });
  }

  /** The 30 s mark of every absent member, the host's role included. */
  private releaseSeats(now: number): void {
    for (const m of this.members.values()) {
      if (m.socketId !== null || m.released || now - m.disconnectedAt < SEAT_RELEASE_AFTER) continue;
      m.released = true;
      if (!this.isHost(m.id) || this.promote()) continue;
      this.hostGoneAt = m.disconnectedAt;
      this.hostState = this.emptiedAt === null ? 'open' : 'reserved';
      if (this.emptiedAt !== null) this.hostGraceUntil = this.emptiedAt + EMPTY_PAUSE_AFTER;
    }
  }

  /** The 10 min mark of an absent host; true when it ended the party. With nobody connected the room's lifetime decides. */
  private lapseHost(now: number): boolean {
    if (this.hostState === 'held' || now - this.hostGoneAt < HOST_RECLAIM_LIFETIME || this.promote()) return false;
    this.hostId = null;
    this.hostState = 'open';
    if (!this.connected().length) return false;
    this.end('hostGone');
    return true;
  }

  // ---- commands

  start(memberId: string): boolean {
    if (this.status !== 'waiting' || !this.canCommand(memberId)) return false;
    this.status = 'started';
    this.go(applyPlay(this.latest(), this.commandAt()));
    return true;
  }

  /** Refused as `invalid` before start and after the end. A repeated accepted id is ok and does nothing. */
  command(memberId: string, commandId: string, c: Command): { ok: boolean; error?: 'notHost' | 'invalid' } {
    if (this.status === 'ended') return { ok: false, error: 'invalid' };
    const m = this.byId(memberId);
    if (m?.commandIds.has(commandId)) return { ok: true };
    if (!m || !this.canCommand(memberId)) return { ok: false, error: 'notHost' };
    if (this.status !== 'started' || !isCommandId(commandId) || !isCommand(c)) return { ok: false, error: 'invalid' };
    m.commandIds.add(commandId);
    if (m.commandIds.size > COMMAND_IDS_KEPT) m.commandIds.delete(m.commandIds.values().next().value as string);
    this.apply(c);
    return { ok: true };
  }

  private apply(c: Command): void {
    this.checkEnd(); // an end that has passed but was not ticked yet comes first
    const t = this.latest();
    const at = this.commandAt();
    switch (c.type) {
      case 'play':
        if (!t.intent || !t.playing) this.go(applyPlay(t, at));
        break;
      case 'pause':
        this.pause();
        break;
      case 'seek':
        this.go(applySeek(t, c.to, at));
        break;
      case 'media':
        this.go({
          ...t, rev: t.rev + 1, mediaId: c.mediaId, position: 0, at, playing: true, intent: true,
          duration: this.durationOf(c.mediaId),
        });
        break;
      case 'continue':
      case 'waitForAll':
        break;
    }
  }

  /** Start, play, seek and media pass through here: the place to wait for members first. */
  private go(next: Timeline): void {
    this.publish(next);
  }

  private pause(): void {
    const t = this.latest();
    if (t.intent || t.playing) this.publish(applyPause(t, this.commandAt()));
  }

  private commandAt(): number {
    return nextAt(this.latest(), this.deps.now(), leadFor(this.connected().map((m) => m.rtt)));
  }

  report(memberId: string, r: Report): void {
    const m = this.byId(memberId);
    if (this.status === 'ended' || !m || m.socketId === null || typeof r !== 'object' || r === null) return;
    m.report = {
      rev: num(r.rev), mediaId: num(r.mediaId), position: num(r.position), buffered: num(r.buffered),
      stalled: r.stalled === true, loaded: r.loaded === true, hidden: r.hidden === true, blocked: r.blocked === true,
      ended: r.ended === true, cannotPlay: r.cannotPlay === true, rtt: num(r.rtt),
    };
    if (Number.isFinite(r.rtt) && r.rtt >= 0) m.rtt = r.rtt;
    this.emitMembers();
  }

  // ---- time

  tick(): void {
    if (this.status === 'ended') return;
    const now = this.deps.now();
    if (this.lifetimeOver(now)) return this.end('empty');
    this.releaseSeats(now);
    if (this.lapseHost(now)) return;
    for (const m of [...this.members.values()]) if (this.tokenExpired(m)) this.members.delete(m.token);
    this.checkDuration();
    this.checkEnd();
    this.pauseIfEmptied(now);
    this.enforceHost();
    this.emitMembers();
    if (now - this.lastBroadcast >= BROADCAST_INTERVAL) this.broadcast();
  }

  /** True when the server may forget the room. */
  isExpired(): boolean {
    return this.status === 'ended' || this.lifetimeOver(this.deps.now());
  }

  private lifetimeOver(now: number): boolean {
    const limit = this.status === 'waiting' ? SEAT_RELEASE_AFTER : ROOM_LIFETIME;
    return this.emptiedAt !== null && now - this.emptiedAt >= limit;
  }

  private end(reason: 'hostGone' | 'empty'): void {
    this.status = 'ended';
    this.deps.emit('all', 'ended', { reason });
  }

  private pauseIfEmptied(now: number): void {
    if (this.emptiedAt === null || this.emptiedPosition === null || now - this.emptiedAt < EMPTY_PAUSE_AFTER) return;
    const t = applyPause(this.latest(), this.commandAt());
    this.publish({ ...t, position: positionAt({ ...t, position: this.emptiedPosition }, now) });
    this.emptiedPosition = null;
  }

  /** Durations are measured late; everything but the end of the film stays as it was. */
  private checkDuration(): void {
    const t = this.latest();
    const duration = this.durationOf(t.mediaId);
    if (duration === 0 || duration === t.duration) return; // a known duration is not forgotten
    this.publish({ ...t, rev: t.rev + 1, duration, position: Math.min(t.position, duration) });
  }

  private checkEnd(): void {
    const t = applyEnd(this.latest(), this.deps.now());
    if (t) this.publish(t);
  }

  private durationOf(mediaId: number): number {
    const d = this.deps.durationOf(mediaId);
    return Number.isFinite(d) && d > 0 ? d : 0;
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
    return [...this.members.values()].filter((m) => !m.released).map((m) => ({
      id: m.id, name: m.name, isHost: this.isHost(m.id), home: m.home, status: this.statusOf(m),
      waitingFor: false, socketId: m.socketId,
    }));
  }

  private statusOf(m: Member): MemberStatus {
    const r = m.report;
    if (m.socketId === null) return 'reconnecting';
    if (!r || r.mediaId !== this.latest().mediaId) return 'loading';
    if (r.cannotPlay) return 'cannotPlay';
    if (r.blocked) return 'blocked';
    if (r.hidden) return 'hidden';
    return r.loaded ? 'insync' : 'loading';
  }

  /** In join order. */
  private connected(): Member[] {
    return [...this.members.values()].filter((m) => m.socketId !== null);
  }

  private byId(memberId: string): Member | undefined {
    return [...this.members.values()].find((m) => m.id === memberId);
  }

  private tokenExpired(m: Member): boolean {
    return m.socketId === null && this.deps.now() - m.disconnectedAt >= TOKEN_LIFETIME;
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
