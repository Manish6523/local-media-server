// Who holds a seat in a room: tokens, names, presence, and the moments an absence starts to matter. No roles.
import { SEAT_RELEASE_AFTER, TOKEN_LIFETIME, type Report } from './protocol';

export interface Member {
  id: string;
  token: string;
  name: string;
  home: boolean;
  /** Null while disconnected. */
  socketId: string | null;
  disconnectedAt: number;
  /** Away for over 30 s: hidden and without a role, but the token still works. Before that the seat is held. */
  released: boolean;
  /** Order of presence; starts over when a released seat returns. */
  presentSince: number;
  /** Last report of this connection. */
  report: Report | null;
  /** Moved on when the server was blocked, like heardAt. */
  reportAt: number;
  /** Last sign of life of this connection, moved on when the server was blocked. */
  heardAt: number;
  /** Has loaded the current title on this connection. */
  loaded: boolean;
  /** Has been seen playing the current title without a stall since it arrived, or was last hidden or blocked. */
  playedAlong: boolean;
  /** When the first of the latest run of stalled reports came, of someone who had played along. */
  stalledSince: number | null;
  /** This stall was judged, and is not waited for. */
  stallDeclined: boolean;
  commandIds: Set<string>;
}

export interface SeatMark { at: number; kind: 'release' | 'expire'; member: Member }

const NAME_MAX = 40;

export class Seats {
  /** By token, in join order. */
  private readonly members = new Map<string, Member>();
  private ids = 0;
  private arrivals = 0;
  /** When the last connected member went; null while someone is connected. */
  emptiedAt: number | null;
  /** When the last token went; null while one exists. */
  unseatedAt: number | null;

  constructor(now: number) {
    this.emptiedAt = now;
    this.unseatedAt = now;
  }

  add(name: string, token: string, socketId: string, home: boolean): Member {
    const m: Member = {
      id: `m${++this.ids}`, token, name: this.freeName(name), home, socketId: null, disconnectedAt: 0,
      released: true, presentSince: 0, report: null, reportAt: 0, heardAt: 0,
      loaded: false, playedAlong: false, stalledSince: null, stallDeclined: false, commandIds: new Set(),
    };
    this.members.set(token, m);
    this.unseatedAt = null;
    this.occupy(m, socketId);
    return m;
  }

  occupy(m: Member, socketId: string): void {
    if (m.released) m.presentSince = ++this.arrivals;
    m.released = false;
    m.socketId = socketId;
    m.report = null; // a refreshed page has nothing loaded
    this.forgetTitle(m);
    this.emptiedAt = null;
  }

  /** A new title, or a new page: what was seen of the old one says nothing. */
  forgetTitle(m: Member): void {
    if (m.report) m.report = { ...m.report, loaded: false, cannotPlay: false, ended: false, stalled: false };
    m.loaded = false;
    m.playedAlong = false;
    m.stalledSince = null;
    m.stallDeclined = false;
  }

  vacate(m: Member, now: number): void {
    m.socketId = null;
    m.disconnectedAt = now;
    this.noteEmptied(now);
  }

  remove(m: Member, now: number): void {
    this.members.delete(m.token);
    if (!this.members.size) this.unseatedAt = now;
    this.noteEmptied(now);
  }

  /** The earliest moment an absent member's seat is released or its token ends. */
  nextMark(): SeatMark | null {
    let next: SeatMark | null = null;
    for (const member of this.members.values()) {
      if (member.socketId !== null) continue;
      const at = member.disconnectedAt + (member.released ? TOKEN_LIFETIME : SEAT_RELEASE_AFTER);
      const kind = member.released ? 'expire' : 'release';
      if (!next || at < next.at) next = { at, kind, member };
    }
    return next;
  }

  /** In join order. */
  all(): Member[] {
    return [...this.members.values()];
  }

  connected(): Member[] {
    return this.all().filter((m) => m.socketId !== null);
  }

  longestPresentHome(): Member | null {
    return this.connected().filter((m) => m.home).sort((a, b) => a.presentSince - b.presentSince)[0] ?? null;
  }

  /** A home member is away, but for under 30 s. */
  hasHeldHome(): boolean {
    return this.all().some((m) => m.home && m.socketId === null && !m.released);
  }

  byToken(token: string): Member | undefined {
    return this.members.get(token);
  }

  byId(id: string): Member | undefined {
    return this.all().find((m) => m.id === id);
  }

  bySocket(socketId: string): Member | undefined {
    return this.connected().find((m) => m.socketId === socketId);
  }

  private noteEmptied(now: number): void {
    if (this.emptiedAt === null && !this.connected().length) this.emptiedAt = now;
  }

  private freeName(raw: string): string {
    const clean = typeof raw === 'string' ? raw.replace(/\p{Cc}/gu, '').trim() : '';
    const chars = Array.from(clean || 'Guest');
    const cut = (length: number) => chars.slice(0, length).join('').trim();
    const taken = new Set(this.all().map((m) => m.name.toLowerCase()));
    let name = cut(NAME_MAX);
    for (let n = 2; taken.has(name.toLowerCase()); n++) name = `${cut(NAME_MAX - ` ${n}`.length)} ${n}`;
    return name;
  }
}
