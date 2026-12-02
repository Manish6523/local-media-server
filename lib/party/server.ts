// Puts parties on Socket.IO connections: which socket holds which seat, the events, timers and limits.
// What happens inside a party is decided in room.ts.
import { execFile, type ChildProcess } from 'child_process';
import { randomBytes, randomInt } from 'crypto';
import { stat } from 'fs/promises';
import { performance } from 'perf_hooks';
import type { Server, Socket } from 'socket.io';
import { Claims, type Claim } from './claims';
import { Durations, MEASURE_LIMIT } from './durations';
import { Knocks, type Knock } from './knocks';
import { Limit } from './limits';
import { PROTOCOL, type Command, type PublicMember, type Report } from './protocol';
import { PartyRoom, type JoinRequest } from './room';
import type { VoiceParty } from './voice';

export interface PartyOptions {
  /** Seconds, 0 until known. Asking starts the measurement. `room` is who asks. */
  durationOf(mediaId: number, room: string): number;
  mediaExists(mediaId: number): boolean;
  now?(): number;
}

export interface ChatMessage { id: number; name: string; text: string; timestamp: number; isSystem?: boolean }

export interface Ack { ok: boolean; error?: string; [key: string]: unknown }

type Payload = Record<string, unknown>;

/** `claim` is how it was asked for, until it is known that the answer arrived. */
interface Seat { code: string; memberId: string; token: string; claim: Claim | null }

interface Entry {
  code: string;
  room: PartyRoom;
  /** For the room's next moment. */
  timer: ReturnType<typeof setTimeout> | null;
  tick: ReturnType<typeof setInterval>;
  messages: ChatMessage[];
  messageIds: number;
  /** What the room said to one member while it took its seat. */
  toNewcomer: ChatMessage[];
  /** Token to member id. */
  tokens: Map<string, string>;
  /** Seats without a connection by member id, the longest away first. */
  away: Map<string, Seat>;
  /** When the last connected member went, null while somebody is connected. */
  emptySince: number | null;
  /** The last host there was. */
  hostId: string | null;
  /** The last change of title that was accepted, and who made it. */
  lastMedia: string;
}

const TICK = 250;
const CODE_CHARS = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const CODE_LENGTH = 6;
const ROOMS_MAX = 50;
/** A drop or a refresh is over within this. */
const RETURN_TIME = 5000;
const MEMBERS_MAX = 20;
const KNOCKS_MAX = 20;
const KNOCK_LIMIT = 30_000;
const CHAT_LENGTH = 200;
const CHAT_KEPT = 200;
const CHAT_SENT = 50;
/** Of what is shown. Longer ones are cut, but not any length is worth looking at. */
const NAME_LENGTH = 40;
const NAME_MAX = 200;
const CODE_MAX = 16;
const COMPLAINT_INTERVAL = 10_000;
/** These take no arguments. */
const BARE = new Set(['party:ping', 'party:list', 'party:start', 'party:leave', 'party:cancelJoin']);

const no = (error: string): Ack => ({ ok: false, error });

export function attachParty(io: Server, o: PartyOptions): VoiceParty & { rooms: Map<string, PartyRoom>; close(): void } {
  const now = wholeMonotonic(o.now ?? serverClock());
  const rooms = new Map<string, PartyRoom>();
  const entries = new Map<string, Entry>();
  /** By socket id: at most one seat or one knock. Knocking gives up a seat, and being seated ends a knock. */
  const seats = new Map<string, Seat>();
  const knocks = new Knocks();
  const claims = new Claims(now);
  /** Order of connection, by socket id. Not a time of day, which may be set back. */
  const arrivals = new Map<string, number>();
  let arrived = 0;
  const requestLimit = new Limit(20, 1000, now);
  const reportLimit = new Limit(20, 1000, now);
  const chatLimit = new Limit(10, 10_000, now);
  const createLimit = new Limit(3, 30_000, now);
  const knockLimit = new Limit(3, 30_000, now);
  const declinedLimit = new Limit(1, 30_000, now);
  const mediaLimit = new Limit(5, 10_000, now);
  let closed = false;
  let complainedAt = -Infinity;

  /** A bug, not traffic, so it is worth a line; but not one per message. */
  function complain(error: unknown): void {
    if (now() - complainedAt < COMPLAINT_INTERVAL) return;
    complainedAt = now();
    console.error('[Party] Unexpected error:', error);
  }

  // ---- rooms and their time

  /** Every call into a room goes through here: it may have ended the room or moved its next moment. */
  function enter<T>(e: Entry, call: (room: PartyRoom) => T): T {
    try {
      return call(e.room);
    } finally {
      if (isAlive(e)) {
        if (e.room.isExpired()) remove(e);
        else arm(e);
      }
    }
  }

  function isAlive(e: Entry): boolean {
    return entries.get(e.code) === e;
  }

  /** The room with everything time has caused applied, unless that ended it. */
  function find(code: unknown): Entry | null {
    const e = typeof code === 'string' ? entries.get(code.trim().toUpperCase()) : undefined;
    if (!e) return null;
    pass(e);
    return isAlive(e) ? e : null;
  }

  function pass(e: Entry): void {
    expireKnocks(e);
    enter(e, (room) => room.tick());
  }

  function arm(e: Entry): void {
    if (e.timer) clearTimeout(e.timer);
    e.timer = null;
    let at = e.room.nextMark() ?? Infinity;
    for (const k of knocks.ofRoom(e.code)) at = Math.min(at, k.expiresAt);
    if (at !== Infinity) e.timer = setTimeout(() => onTime(e), Math.max(0, Math.ceil(at - now())));
  }

  function onTime(e: Entry): void {
    if (!isAlive(e)) return;
    try {
      pass(e);
    } catch (error) {
      complain(error); // the next tick tries again
    }
  }

  function open(mediaId: number, startPosition: number): Entry {
    const code = freeCode();
    const e = {
      code, timer: null, messages: [], messageIds: 0, toNewcomer: [], tokens: new Map(), away: new Map(), emptySince: null, hostId: null, lastMedia: '',
    } as unknown as Entry;
    e.room = new PartyRoom(code, mediaId, startPosition, {
      now,
      randomToken: () => randomBytes(16).toString('hex'),
      durationOf: (id) => durationOf(id, code),
      emit: (to, event, data) => onRoomEvent(e, to, event, data),
    });
    e.tick = setInterval(() => onTime(e), TICK);
    entries.set(code, e);
    rooms.set(code, e.room);
    console.log(`[Party] Room ${code} created`);
    return e;
  }

  function stopTimers(e: Entry): void {
    if (e.timer) clearTimeout(e.timer);
    clearInterval(e.tick);
  }

  function remove(e: Entry): void {
    stopTimers(e);
    entries.delete(e.code);
    rooms.delete(e.code);
    for (const [socketId, s] of seats) if (s.code === e.code) seats.delete(socketId);
    for (const k of knocks.ofRoom(e.code)) decline(k, 'ended');
    console.log(`[Party] Room ${e.code} ended`);
  }

  function freeCode(): string {
    let code: string;
    do {
      code = Array.from({ length: CODE_LENGTH }, () => CODE_CHARS[randomInt(CODE_CHARS.length)]).join('');
    } while (entries.has(code));
    return code;
  }

  /** Whether another room may be opened. The lobby that has been empty longest gives way, unless somebody may be coming back. */
  function roomForRoom(): boolean {
    if (entries.size < ROOMS_MAX) return true;
    const emptyFor = (e: Entry) => (e.emptySince === null ? -Infinity : now() - e.emptySince);
    const [idle] = [...entries.values()]
      .filter((e) => e.room.status === 'waiting' && emptyFor(e) >= RETURN_TIME)
      .sort((a, b) => emptyFor(b) - emptyFor(a));
    if (idle) remove(idle);
    return idle !== undefined;
  }

  function durationOf(mediaId: number, code: string): number {
    try {
      return o.durationOf(mediaId, code);
    } catch (error) {
      complain(error);
      return 0;
    }
  }

  // ---- what rooms say

  /** Members are found through the room itself, so one that is just being seated is found too. */
  function onRoomEvent(e: Entry, to: string | 'all', event: 'timeline' | 'members' | 'ended' | 'system', data: unknown): void {
    if (event === 'system') {
      const m = message(e, '', (data as { text: string }).text, true);
      if (to === 'all') keep(e, m);
      else e.toNewcomer.push(m);
      tell(e, to, 'party:message', m);
      return;
    }
    tell(e, to, `party:${event}`, event === 'members' ? { members: data } : data as object);
    if (event === 'members') {
      const list = data as PublicMember[];
      e.emptySince = list.some((m) => m.socketId !== null) ? null : e.emptySince ?? now();
      noteHost(e, list);
    }
  }

  /** With the code: a client may be between two parties, and must know which one is talking. */
  function tell(e: Entry, to: string | 'all', event: string, data: object): void {
    const ids = members(e).filter((m) => m.socketId !== null && (to === 'all' || m.id === to)).map((m) => m.socketId as string);
    if (ids.length) io.to(ids).emit(event, { ...data, code: e.code }); // to nobody would be to everybody
  }

  function members(e: Entry): PublicMember[] {
    return e.room.snapshot('').members;
  }

  function hostOf(e: Entry): PublicMember | undefined {
    return members(e).find((m) => m.isHost);
  }

  function tellHost(e: Entry, event: string, data: object): void {
    const host = hostOf(e);
    if (host) tell(e, host.id, event, data);
  }

  /** A new host has not heard who is at the door. */
  function noteHost(e: Entry, list: PublicMember[]): void {
    const host = list.find((m) => m.isHost);
    if (!host || host.id === e.hostId) return;
    if (e.hostId !== null) console.log(`[Party] Room ${e.code} host changed`);
    e.hostId = host.id;
    for (const r of requestsOf(e)) tell(e, host.id, 'party:joinRequested', r);
  }

  function message(e: Entry, name: string, text: string, isSystem = false): ChatMessage {
    const m: ChatMessage = { id: ++e.messageIds, name, text, timestamp: Date.now() };
    return isSystem ? { ...m, isSystem } : m;
  }

  function keep(e: Entry, m: ChatMessage): void {
    e.messages.push(m);
    if (e.messages.length > CHAT_KEPT) e.messages.shift();
  }

  // ---- seats

  /** Whether another member may be seated. In a lobby the guest longest away gives way. */
  function roomForMember(e: Entry): boolean {
    const list = members(e);
    if (list.length < MEMBERS_MAX) return true;
    if (e.room.status !== 'waiting') return false;
    const gone = [...e.away.values()].find((s) => list.some((m) => m.id === s.memberId && m.socketId === null && !m.isHost));
    if (gone) vacate(gone); // without it having been used: a request for it sent again is for a new one
    return gone !== undefined;
  }

  /** Whether the seat is held by a connection made after this one, which may be dead and only its words still arrive. */
  function isStale(socket: Socket, e: Entry, memberId: string | undefined): boolean {
    const holder = members(e).find((m) => m.id === memberId)?.socketId;
    return holder != null && isOlder(socket.id, holder);
  }

  function isOlder(socketId: string, other: string): boolean {
    return (arrivals.get(socketId) ?? 0) < (arrivals.get(other) ?? 0);
  }

  function seatAck(e: Entry, s: Seat): Ack {
    const snapshot = e.room.snapshot(s.memberId);
    if (snapshot.isHost) snapshot.requests = requestsOf(e);
    const messages = [...e.messages, ...e.toNewcomer].slice(-CHAT_SENT);
    return { ok: true, code: e.code, token: s.token, memberId: s.memberId, snapshot, messages };
  }

  /** A new seat, for a socket that holds none. Null: the room has ended. */
  function seat(socket: Socket, e: Entry, name: string, claim: Claim | null): Seat | null {
    const added = occupy(socket, e, (room) => room.addMember(name, socket.id, isHome()));
    if (!added) return null;
    e.tokens.set(added.token, added.memberId);
    if (claim) claims.fulfil(claim, added.token);
    return hold(socket.id, { code: e.code, ...added, claim });
  }

  /** Null: not seated, or the room has ended. After a fault the room must not go on thinking that somebody sits there. */
  function occupy<T>(socket: Socket, e: Entry, call: (room: PartyRoom) => T): T | null {
    e.toNewcomer = [];
    try {
      const result = enter(e, call);
      return isAlive(e) ? result : null;
    } catch (error) {
      if (!isAlive(e)) return null;
      try {
        enter(e, (room) => room.disconnect(socket.id));
      } catch { /* the first fault is the one to tell */ }
      throw error;
    }
  }

  function hold(socketId: string, s: Seat): Seat {
    seats.set(socketId, s);
    entries.get(s.code)?.away.delete(s.memberId);
    cancelKnock(socketId);
    return s;
  }

  /** Whoever uses a seat has it, and needs no other way back to it than its token. */
  function confirm(s: Seat): void {
    if (s.claim) s.claim.spent = true;
    s.claim = null;
  }

  /** Nothing is given up unless the seat exists. */
  function resume(socket: Socket, e: Entry, token: string, claim: Claim | null): Ack {
    if (isStale(socket, e, e.tokens.get(token))) return no('stale');
    const old = seats.get(socket.id);
    const r = occupy(socket, e, (room) => room.resume(token, socket.id));
    if (!isAlive(e)) return no('noRoom');
    if (!r) return no('noSeat');
    if (r.replacedSocketId) {
      seats.delete(r.replacedSocketId);
      io.to(r.replacedSocketId).emit('party:replaced', { code: e.code });
    }
    const s = hold(socket.id, { code: e.code, memberId: r.memberId, token, claim });
    if (old && old.token !== token) giveUp(old);
    return isAlive(e) ? seatAck(e, s) : no('noRoom');
  }

  function leave(socketId: string): void {
    const s = seats.get(socketId);
    if (!s) return;
    seats.delete(socketId);
    giveUp(s);
  }

  function giveUp(s: Seat): void {
    confirm(s);
    vacate(s);
  }

  function vacate(s: Seat): void {
    const e = entries.get(s.code);
    if (!e) return;
    e.tokens.delete(s.token);
    e.away.delete(s.memberId);
    enter(e, (room) => room.leave(s.memberId));
  }

  // ---- knocks

  function requestsOf(e: Entry): JoinRequest[] {
    return knocks.ofRoom(e.code).map(({ requestId, name }) => ({ requestId, name }));
  }

  function knock(socket: Socket, e: Entry, raw: string, claim: Claim | null): Ack {
    const pending = (k: Knock): Ack => ({ ...no('pending'), requestId: k.requestId });
    const own = knocks.ofSocket(socket.id);
    if (own?.code === e.code) {
      own.claim = claim ?? own.claim;
      return pending(own);
    }
    const before = claim && knocks.ofRoom(e.code).find((k) => k.claim === claim);
    if (before) {
      if (isOlder(socket.id, before.socketId)) return no('stale');
      leave(socket.id);
      cancelKnock(socket.id);
      knocks.move(before, socket.id);
      return pending(before);
    }
    const name = shownName(raw);
    if (!declinedLimit.allows(declinedKey(e.code, socket.id, name))) return no('busy');
    if (knocks.ofRoom(e.code).length >= KNOCKS_MAX || !roomForMember(e)) return no('full');
    if (!knockLimit.take(socket.id)) return no('busy');
    leave(socket.id);
    cancelKnock(socket.id);
    const k: Knock = { requestId: randomBytes(8).toString('hex'), name, socketId: socket.id, code: e.code, expiresAt: now() + KNOCK_LIMIT, claim };
    knocks.add(k);
    arm(e);
    tellHost(e, 'party:joinRequested', { requestId: k.requestId, name });
    return pending(k);
  }

  function declinedKey(code: string, socketId: string, name: string): string {
    return `${code} ${socketId} ${name.toLowerCase()}`;
  }

  function decline(k: Knock, reason: 'declined' | 'timeout' | 'ended' | 'failed'): void {
    knocks.remove(k);
    io.to(k.socketId).emit('party:declined', { code: k.code, requestId: k.requestId, reason });
  }

  /** By the guest, or because it is gone. */
  function cancelKnock(socketId: string): void {
    const k = knocks.ofSocket(socketId);
    if (!k) return;
    knocks.remove(k);
    const e = entries.get(k.code);
    if (e) tellHost(e, 'party:joinCancelled', { requestId: k.requestId });
  }

  function expireKnocks(e: Entry): void {
    for (const k of knocks.ofRoom(e.code)) {
      if (now() < k.expiresAt) continue;
      decline(k, 'timeout');
      tellHost(e, 'party:joinCancelled', { requestId: k.requestId });
    }
  }

  function requestOf(e: Entry, requestId: string): Knock | undefined {
    return knocks.ofRoom(e.code).find((k) => k.requestId === requestId);
  }

  // ---- requests

  function seated(socket: Socket): { e: Entry; s: Seat } | null {
    const s = seats.get(socket.id);
    const e = s && find(s.code);
    return s && e ? { e, s } : null;
  }

  function asMember(socket: Socket, run: (e: Entry, s: Seat) => Ack): Ack {
    const at = seated(socket);
    if (!at) return no('noSeat');
    confirm(at.s);
    return run(at.e, at.s);
  }

  function asHost(socket: Socket, run: (e: Entry, s: Seat) => Ack): Ack {
    return asMember(socket, (e, s) => (e.room.snapshot(s.memberId).isHost ? run(e, s) : no('notHost')));
  }

  const requests: Record<string, (socket: Socket, p: Payload) => Ack> = {
    'party:ping': () => ({ ok: true, serverTime: now() }),

    'party:create': (socket, { mediaId, name, startPosition = 0, createId }) => {
      if (!isMediaId(mediaId) || !isName(name) || !Number.isFinite(startPosition) || !isOptionalId(createId)) return no('invalid');
      const id = createId && `create ${createId}`;
      const again = id && askedAgain(socket, id);
      if (again) return again;
      if (!o.mediaExists(mediaId)) return no('noMedia');
      const from = addressOf(socket); // so also a limit on the socket
      if (!createLimit.allows(from)) return no('busy');
      if (!roomForRoom()) return no('full');
      createLimit.take(from);
      leave(socket.id);
      const e = open(mediaId, startPosition as number);
      let s: Seat | null = null;
      try {
        s = seat(socket, e, name, id ? claims.open(id) : null);
      } finally {
        if (!s && isAlive(e)) remove(e);
      }
      return s ? seatAck(e, s) : no('noRoom');
    },

    'party:info': (_socket, { code }) => {
      if (!isCode(code)) return no('invalid');
      const e = find(code);
      return e ? { ok: true, ...about(e), members: members(e).map(({ name, isHost, home }) => ({ name, isHost, home })) } : no('noRoom');
    },

    'party:list': () => {
      const alive = [...entries.keys()].map(find).filter((e): e is Entry => e !== null);
      return { ok: true, rooms: alive.map((e) => ({ code: e.code, ...about(e) })) };
    },

    'party:join': (socket, { code, name, joinId }) => {
      if (!isCode(code) || !isName(name) || !isOptionalId(joinId)) return no('invalid');
      const e = find(code);
      if (!e) return no('noRoom');
      const own = seats.get(socket.id);
      if (own?.code === e.code) { // an answer that was lost
        e.toNewcomer = [];
        return seatAck(e, own);
      }
      const id = joinId && `join ${e.code} ${joinId}`;
      const again = id && askedAgain(socket, id);
      if (again) return again;
      const claim = id ? claims.open(id) : null;
      if (e.room.status === 'started') return knock(socket, e, name, claim);
      if (!roomForMember(e)) return no('full');
      leave(socket.id);
      const s = seat(socket, e, name, claim);
      return s ? seatAck(e, s) : no('noRoom');
    },

    'party:resume': (socket, { code, token }) => {
      if (!isCode(code) || typeof token !== 'string') return no('invalid');
      const e = find(code);
      if (!e) return no('noRoom');
      const ack = resume(socket, e, token, null);
      if (ack.ok) claims.spend(token);
      return ack;
    },

    'party:command': (socket, { commandId, command }) => {
      if (typeof commandId !== 'string' || typeof command !== 'object' || command === null) return no('invalid');
      return asMember(socket, (e, s) => {
        const c = command as Command;
        const isMedia = c.type === 'media' && isMediaId(c.mediaId) && e.room.status === 'started' && e.room.snapshot(s.memberId).isHost;
        const id = `${s.memberId} ${commandId}`;
        if (isMedia && e.lastMedia !== id) {
          if (!mediaLimit.take(e.code)) return no('busy');
          if (!o.mediaExists(c.mediaId)) return no('noMedia');
          durationOf(c.mediaId, e.code);
        }
        const ack = enter(e, (room) => room.command(s.memberId, commandId, c));
        if (isMedia && ack.ok) e.lastMedia = id;
        return ack;
      });
    },

    'party:start': (socket) => asHost(socket, (e, s) => {
      if (e.room.status === 'started') return { ok: true }; // an answer that was lost
      if (!enter(e, (room) => room.start(s.memberId))) return no('invalid');
      tell(e, 'all', 'party:started', {});
      return { ok: true };
    }),

    'party:approve': (socket, { requestId }) => {
      if (typeof requestId !== 'string') return no('invalid');
      return asHost(socket, (e) => {
        const k = requestOf(e, requestId);
        const guest = k && io.sockets.sockets.get(k.socketId);
        if (!k || !guest) return no('noRequest');
        if (!roomForMember(e)) return no('full');
        knocks.remove(k);
        let s: Seat | null = null;
        try {
          s = seat(guest, e, k.name, k.claim);
        } finally {
          if (!s) decline(k, isAlive(e) ? 'failed' : 'ended');
        }
        if (!s) return no('noRoom');
        guest.emit('party:approved', seatAck(e, s));
        return { ok: true };
      });
    },

    'party:decline': (socket, { requestId }) => {
      if (typeof requestId !== 'string') return no('invalid');
      return asHost(socket, (e) => {
        const k = requestOf(e, requestId);
        if (!k) return no('noRequest');
        declinedLimit.take(declinedKey(e.code, k.socketId, k.name));
        decline(k, 'declined');
        return { ok: true };
      });
    },

    'party:cancelJoin': (socket) => {
      cancelKnock(socket.id);
      return { ok: true };
    },

    'party:handOver': (socket, { memberId }) => {
      if (typeof memberId !== 'string') return no('invalid');
      return asHost(socket, (e, s) => (enter(e, (room) => room.handOver(s.memberId, memberId)) ? { ok: true } : no('invalid')));
    },

    'party:leave': (socket, { code, token }) => {
      if (code !== undefined || token !== undefined) {
        return isCode(code) && typeof token === 'string' ? leaveByToken(socket, code, token) : no('invalid');
      }
      leave(socket.id);
      return { ok: true };
    },

    'party:chat': (socket, { text }) => {
      const clean = typeof text === 'string' ? text.trim() : '';
      if (!clean || clean.length > CHAT_LENGTH) return no('invalid');
      return asMember(socket, (e, s) => {
        if (!chatLimit.take(`${s.code} ${s.memberId}`, socket.id)) return no('busy');
        const m = message(e, members(e).find((x) => x.id === s.memberId)?.name ?? '', clean);
        keep(e, m);
        tell(e, 'all', 'party:message', m);
        return { ok: true, id: m.id };
      });
    },
  };

  /** The answer to a request that was already answered, perhaps in vain. Null: treat it as a new one. */
  function askedAgain(socket: Socket, id: string): Ack | null {
    const claim = claims.find(id);
    if (!claim) return null;
    if (claim.spent) return no('stale'); // its answer arrived, so this was sent before
    const e = claim.token && [...entries.values()].find((x) => x.tokens.has(claim.token as string));
    if (!e) return null;
    pass(e);
    const own = seats.get(socket.id);
    if (own && own.token === claim.token) {
      e.toNewcomer = [];
      return seatAck(e, own);
    }
    const ack = resume(socket, e, claim.token as string, claim);
    return ack.ok || ack.error === 'stale' ? ack : null; // else there is no such seat any more
  }

  /** One seat and nothing else, for somebody who left while the connection was gone, or holds another seat by now. */
  function leaveByToken(socket: Socket, code: string, token: string): Ack {
    const e = find(code);
    if (!e) return { ok: true };
    const memberId = e.tokens.get(token);
    if (isStale(socket, e, memberId)) return no('stale');
    if (memberId === undefined) return { ok: true };
    const holder = members(e).find((m) => m.id === memberId)?.socketId;
    claims.spend(token);
    if (holder) seats.delete(holder);
    giveUp({ code: e.code, memberId, token, claim: null });
    if (holder && holder !== socket.id) io.to(holder).emit('party:replaced', { code: e.code });
    return { ok: true };
  }

  function about(e: Entry): Payload {
    const list = members(e);
    return {
      mediaId: e.room.snapshot('').timelines.slice(-1)[0].mediaId,
      hostName: list.find((m) => m.isHost)?.name ?? '',
      memberCount: list.length,
      status: e.room.status,
    };
  }

  function report(socket: Socket, args: unknown[]): void {
    const s = seats.get(socket.id);
    const e = s && entries.get(s.code);
    if (!s || !e || !isPayload(args[0]) || !reportLimit.take(`${s.code} ${s.memberId}`)) return;
    confirm(s);
    enter(e, (room) => room.report(s.memberId, args[0] as unknown as Report));
  }

  // ---- connections

  function answer(socket: Socket, event: string, args: unknown[]): Ack {
    if (closed) return no('closed');
    if (!isCurrent(socket)) return no('update');
    if (event === 'party:report') {
      report(socket, args);
      return { ok: true };
    }
    if (!requestLimit.take(socket.id)) return no('busy');
    const payload = typeof args[0] === 'function' ? undefined : args[0];
    const bare = BARE.has(event) && (payload === undefined || payload === null);
    if (!bare && !isPayload(payload)) return no('invalid');
    return requests[event](socket, isPayload(payload) ? payload : {});
  }

  function onConnection(socket: Socket): void {
    arrivals.set(socket.id, ++arrived);
    for (const event of [...Object.keys(requests), 'party:report']) {
      socket.on(event, (...args: unknown[]) => {
        let ack: Ack;
        try {
          ack = answer(socket, event, args);
        } catch (error) {
          complain(error);
          ack = no('failed');
        }
        const reply = args[args.length - 1];
        if (typeof reply === 'function') reply(ack);
      });
    }
    socket.on('disconnect', () => {
      if (closed) return;
      try {
        cancelKnock(socket.id);
        const s = seats.get(socket.id);
        const e = s && entries.get(s.code);
        seats.delete(socket.id);
        arrivals.delete(socket.id);
        if (!s || !e) return;
        e.away.set(s.memberId, s);
        enter(e, (room) => room.disconnect(socket.id));
      } catch (error) {
        complain(error);
      }
    });
  }

  io.on('connection', onConnection);

  function socketsOf(code: string): string[] {
    const e = entries.get(code);
    return e ? members(e).flatMap((m) => m.socketId ?? []) : [];
  }

  return {
    rooms,
    socketsOf,
    seatOf(socketId) {
      const s = seats.get(socketId);
      const e = s && entries.get(s.code);
      const name = s && e && members(e).find((m) => m.id === s.memberId)?.name;
      return name === undefined ? null : { code: s!.code, name, others: socketsOf(s!.code).filter((id) => id !== socketId) };
    },
    close() {
      closed = true;
      io.off('connection', onConnection);
      for (const e of entries.values()) stopTimers(e);
      for (const map of [entries, rooms, seats, knocks, claims, arrivals]) map.clear();
    },
  };
}

/** Everyone is on the home network until there is a way in from outside. */
function isHome(): boolean {
  return true;
}

function isCurrent(socket: Socket): boolean {
  return (socket.handshake.auth as { protocol?: unknown } | undefined)?.protocol === PROTOCOL;
}

function isPayload(v: unknown): v is Payload {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function isMediaId(v: unknown): v is number {
  return Number.isSafeInteger(v) && (v as number) > 0;
}

/** Made up by the client for a request that it may send again. */
function isOptionalId(v: unknown): v is string | undefined {
  return v === undefined || (typeof v === 'string' && v.length >= 16 && v.length <= 64);
}

function isName(v: unknown): v is string {
  return typeof v === 'string' && v.length <= NAME_MAX;
}

function isCode(v: unknown): v is string {
  return typeof v === 'string' && v.length <= CODE_MAX;
}

/** The same one over IPv4 and IPv4 in IPv6. */
function addressOf(socket: Socket): string {
  return socket.handshake.address.replace(/^::ffff:/, '');
}

/** A room cleans names when it seats people; this is for those still at the door. */
function shownName(raw: string): string {
  return Array.from(raw.replace(/\p{Cc}/gu, '').trim() || 'Guest').slice(0, NAME_LENGTH).join('').trim();
}

/** Close to Date.now(), but not moved by changes to the system clock. */
function serverClock(): () => number {
  const base = Date.now() - performance.now();
  return () => base + performance.now();
}

/** Rooms need whole milliseconds that never go back. */
function wholeMonotonic(clock: () => number): () => number {
  let last = -Infinity;
  return () => (last = Math.max(last, Math.round(clock())));
}

// ---- measuring films

/**
 * Durations of titles as ffprobe measures them. `close` stops what is still being measured. `seconds`, when given,
 * measures instead of running `ffprobe` here (server.ts passes the shared probe cache).
 */
export function probedDurations(o: { ffprobe: string; fileOf(mediaId: number): string | null; seconds?(file: string): Promise<number> }): { durationOf(mediaId: number, room?: string): number; close(): void } {
  const running = new Set<ChildProcess>();
  let closed = false;
  const probe = o.seconds ? (file: string) => (closed ? Promise.reject(new Error('closed')) : o.seconds!(file)) : (file: string) => new Promise<number>((resolve, reject) => {
    if (closed) throw new Error('closed');
    const args = ['-v', 'error', '-show_entries', 'format=duration', '-of', 'default=noprint_wrappers=1:nokey=1', '-i', file];
    const child = execFile(o.ffprobe, args, { timeout: MEASURE_LIMIT, killSignal: 'SIGKILL', windowsHide: true }, (error, out) => {
      running.delete(child);
      if (error) reject(error);
      else resolve(parseFloat(out));
    });
    running.add(child);
  });
  const durations = new Durations({ now: wholeMonotonic(serverClock()), fileOf: o.fileOf, stat, probe });
  return {
    durationOf: (mediaId, room) => durations.get(mediaId, room),
    close() {
      closed = true;
      for (const child of running) child.kill('SIGKILL');
    },
  };
}
