// Puts parties on Socket.IO connections: which socket holds which seat, the events, timers and limits.
// What happens inside a party is decided in room.ts.
import { execFile, type ChildProcess } from 'child_process';
import { randomBytes, randomInt } from 'crypto';
import { stat } from 'fs/promises';
import { performance } from 'perf_hooks';
import type { Server, Socket } from 'socket.io';
import { Durations } from './durations';
import { Limit } from './limits';
import { PROTOCOL, type Command, type PublicMember, type Report } from './protocol';
import { PartyRoom, type JoinRequest } from './room';

export interface PartyOptions {
  /** Seconds, 0 until known. Asking starts the measurement. */
  durationOf(mediaId: number): number;
  mediaExists(mediaId: number): boolean;
  now?(): number;
}

export interface ChatMessage { id: number; name: string; text: string; timestamp: number; isSystem?: boolean }

export interface Ack { ok: boolean; error?: string; [key: string]: unknown }

type Payload = Record<string, unknown>;

interface Seat { code: string; memberId: string; token: string }

/** Somebody at the door of a started party. */
interface Knock extends JoinRequest { socketId: string; code: string; expiresAt: number }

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
  /** By request id. */
  knocks: Map<string, Knock>;
  /** The last host there was. */
  hostId: string | null;
  /** How this room was made, for a create that is sent again. */
  created: { id: string; at: number; token: string } | null;
}

const TICK = 250;
const CODE_CHARS = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const CODE_LENGTH = 6;
const ROOMS_MAX = 50;
const MEMBERS_MAX = 20;
const KNOCKS_MAX = 20;
const KNOCK_LIMIT = 30_000;
const CREATE_ID_LIFETIME = 60_000;
const CHAT_LENGTH = 200;
const CHAT_KEPT = 200;
const CHAT_SENT = 50;
const NAME_LENGTH = 40;
const COMPLAINT_INTERVAL = 10_000;
/** These take no arguments. */
const BARE = new Set(['party:ping', 'party:list', 'party:start', 'party:leave', 'party:cancelJoin']);

const no = (error: string): Ack => ({ ok: false, error });

export function attachParty(io: Server, o: PartyOptions): { rooms: Map<string, PartyRoom>; close(): void } {
  const now = wholeMonotonic(o.now ?? serverClock());
  const rooms = new Map<string, PartyRoom>();
  const entries = new Map<string, Entry>();
  /** By socket id: at most one seat or one knock. Knocking gives up a seat, and being seated ends a knock. */
  const seats = new Map<string, Seat>();
  const knocks = new Map<string, Knock>();
  /** Create id to room code. */
  const createIds = new Map<string, string>();
  const requestLimit = new Limit(20, 1000, now);
  const reportLimit = new Limit(20, 1000, now);
  const chatLimit = new Limit(10, 10_000, now);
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
    for (const k of e.knocks.values()) at = Math.min(at, k.expiresAt);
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
      code, timer: null, messages: [], messageIds: 0, toNewcomer: [], knocks: new Map(), hostId: null, created: null,
    } as unknown as Entry;
    e.room = new PartyRoom(code, mediaId, startPosition, {
      now,
      randomToken: () => randomBytes(16).toString('hex'),
      durationOf,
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
    for (const k of [...e.knocks.values()]) decline(k, 'ended');
    if (e.created && createIds.get(e.created.id) === e.code) createIds.delete(e.created.id);
    console.log(`[Party] Room ${e.code} ended`);
  }

  function freeCode(): string {
    let code: string;
    do {
      code = Array.from({ length: CODE_LENGTH }, () => CODE_CHARS[randomInt(CODE_CHARS.length)]).join('');
    } while (entries.has(code));
    return code;
  }

  function durationOf(mediaId: number): number {
    try {
      return o.durationOf(mediaId);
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
    tell(e, to, `party:${event}`, event === 'ended' ? { code: e.code, ...(data as object) } : data);
    if (event === 'members') noteHost(e, data as PublicMember[]);
  }

  function tell(e: Entry, to: string | 'all', event: string, data: unknown): void {
    const ids = members(e).filter((m) => m.socketId !== null && (to === 'all' || m.id === to)).map((m) => m.socketId as string);
    if (ids.length) io.to(ids).emit(event, data); // to nobody would be to everybody
  }

  function members(e: Entry): PublicMember[] {
    return e.room.snapshot('').members;
  }

  function hostOf(e: Entry): PublicMember | undefined {
    return members(e).find((m) => m.isHost);
  }

  function tellHost(e: Entry, event: string, data: unknown): void {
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
    const m: ChatMessage = { id: ++e.messageIds, name, text, timestamp: now() };
    return isSystem ? { ...m, isSystem } : m;
  }

  function keep(e: Entry, m: ChatMessage): void {
    e.messages.push(m);
    if (e.messages.length > CHAT_KEPT) e.messages.shift();
  }

  // ---- seats

  function isFull(e: Entry): boolean {
    return members(e).length >= MEMBERS_MAX;
  }

  function seatAck(e: Entry, s: Seat): Ack {
    const snapshot = e.room.snapshot(s.memberId);
    if (snapshot.isHost) snapshot.requests = requestsOf(e);
    const messages = [...e.messages, ...e.toNewcomer].slice(-CHAT_SENT);
    return { ok: true, code: e.code, token: s.token, memberId: s.memberId, snapshot, messages };
  }

  /** A new seat, for a socket that holds none. Null: the room has ended. */
  function seat(socket: Socket, e: Entry, name: string): Seat | null {
    e.toNewcomer = [];
    try {
      const added = enter(e, (room) => room.addMember(name, socket.id, isHome()));
      return isAlive(e) ? hold(socket.id, { code: e.code, ...added }) : null;
    } catch (error) {
      if (!isAlive(e)) return null;
      throw error;
    }
  }

  function hold(socketId: string, s: Seat): Seat {
    seats.set(socketId, s);
    cancelKnock(socketId);
    return s;
  }

  /** Nothing is given up unless the seat exists. */
  function resume(socket: Socket, e: Entry, token: string): Ack {
    const old = seats.get(socket.id);
    e.toNewcomer = [];
    const r = enter(e, (room) => room.resume(token, socket.id));
    if (!isAlive(e)) return no('noRoom');
    if (!r) return no('noSeat');
    if (r.replacedSocketId) {
      seats.delete(r.replacedSocketId);
      io.to(r.replacedSocketId).emit('party:replaced', { code: e.code });
    }
    const s = hold(socket.id, { code: e.code, memberId: r.memberId, token });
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
    const e = entries.get(s.code);
    if (!e) return;
    enter(e, (room) => room.leave(s.memberId));
  }

  // ---- knocks

  function requestsOf(e: Entry): JoinRequest[] {
    return [...e.knocks.values()].map(({ requestId, name }) => ({ requestId, name }));
  }

  function knock(socket: Socket, e: Entry, name: string): Ack {
    const own = knocks.get(socket.id);
    if (own?.code === e.code) return { ...no('pending'), requestId: own.requestId };
    if (e.knocks.size >= KNOCKS_MAX || isFull(e)) return no('full');
    leave(socket.id);
    cancelKnock(socket.id);
    const k: Knock = {
      requestId: randomBytes(8).toString('hex'), name: shownName(name), socketId: socket.id, code: e.code, expiresAt: now() + KNOCK_LIMIT,
    };
    e.knocks.set(k.requestId, k);
    knocks.set(socket.id, k);
    arm(e);
    tellHost(e, 'party:joinRequested', { requestId: k.requestId, name: k.name });
    return { ...no('pending'), requestId: k.requestId };
  }

  function drop(k: Knock): void {
    entries.get(k.code)?.knocks.delete(k.requestId);
    if (knocks.get(k.socketId) === k) knocks.delete(k.socketId);
  }

  function decline(k: Knock, reason: 'declined' | 'timeout' | 'ended'): void {
    drop(k);
    io.to(k.socketId).emit('party:declined', { code: k.code, requestId: k.requestId, reason });
  }

  /** By the guest, or because it is gone. */
  function cancelKnock(socketId: string): void {
    const k = knocks.get(socketId);
    if (!k) return;
    drop(k);
    const e = entries.get(k.code);
    if (e) tellHost(e, 'party:joinCancelled', { requestId: k.requestId });
  }

  function expireKnocks(e: Entry): void {
    for (const k of [...e.knocks.values()]) {
      if (now() < k.expiresAt) continue;
      decline(k, 'timeout');
      tellHost(e, 'party:joinCancelled', { requestId: k.requestId });
    }
  }

  // ---- requests

  function seated(socket: Socket): { e: Entry; s: Seat } | null {
    const s = seats.get(socket.id);
    const e = s && find(s.code);
    return s && e ? { e, s } : null;
  }

  function asMember(socket: Socket, run: (e: Entry, s: Seat) => Ack): Ack {
    const at = seated(socket);
    return at ? run(at.e, at.s) : no('noSeat');
  }

  function asHost(socket: Socket, run: (e: Entry, s: Seat) => Ack): Ack {
    return asMember(socket, (e, s) => (e.room.snapshot(s.memberId).isHost ? run(e, s) : no('notHost')));
  }

  const requests: Record<string, (socket: Socket, p: Payload) => Ack> = {
    'party:ping': () => ({ ok: true, serverTime: now() }),

    'party:create': (socket, { mediaId, name, startPosition = 0, createId }) => {
      if (!isMediaId(mediaId) || typeof name !== 'string' || !Number.isFinite(startPosition)) return no('invalid');
      if (createId !== undefined && !isCreateId(createId)) return no('invalid');
      const id = isCreateId(createId) ? createId : null;
      const again = id === null ? null : recreate(socket, id);
      if (again) return again;
      if (!o.mediaExists(mediaId)) return no('noMedia');
      if (entries.size >= ROOMS_MAX) return no('full');
      leave(socket.id);
      const e = open(mediaId, startPosition as number);
      const s = seat(socket, e, name);
      if (!s) return no('noRoom');
      if (id !== null) {
        e.created = { id, at: now(), token: s.token };
        createIds.set(id, e.code);
      }
      return seatAck(e, s);
    },

    'party:info': (_socket, { code }) => {
      if (typeof code !== 'string') return no('invalid');
      const e = find(code);
      return e ? { ok: true, ...about(e), members: members(e).map(({ name, isHost, home }) => ({ name, isHost, home })) } : no('noRoom');
    },

    'party:list': () => {
      const alive = [...entries.keys()].map(find).filter((e): e is Entry => e !== null);
      return { ok: true, rooms: alive.map((e) => ({ code: e.code, ...about(e) })) };
    },

    'party:join': (socket, { code, name }) => {
      if (typeof code !== 'string' || typeof name !== 'string') return no('invalid');
      const e = find(code);
      if (!e) return no('noRoom');
      const own = seats.get(socket.id);
      if (own?.code === e.code) { // an answer that was lost
        e.toNewcomer = [];
        return seatAck(e, own);
      }
      if (e.room.status === 'started') return knock(socket, e, name);
      if (isFull(e)) return no('full');
      leave(socket.id);
      const s = seat(socket, e, name);
      return s ? seatAck(e, s) : no('noRoom');
    },

    'party:resume': (socket, { code, token }) => {
      if (typeof code !== 'string' || typeof token !== 'string') return no('invalid');
      const e = find(code);
      return e ? resume(socket, e, token) : no('noRoom');
    },

    'party:command': (socket, { commandId, command }) => {
      if (typeof commandId !== 'string' || typeof command !== 'object' || command === null) return no('invalid');
      return asMember(socket, (e, s) => {
        const c = command as Command;
        if (c.type === 'media' && isMediaId(c.mediaId) && e.room.status === 'started' && e.room.snapshot(s.memberId).isHost) {
          if (!o.mediaExists(c.mediaId)) return no('noMedia');
          durationOf(c.mediaId);
        }
        return enter(e, (room) => room.command(s.memberId, commandId, c));
      });
    },

    'party:start': (socket) => asHost(socket, (e, s) => {
      if (e.room.status === 'started') return { ok: true }; // an answer that was lost
      if (!enter(e, (room) => room.start(s.memberId))) return no('invalid');
      tell(e, 'all', 'party:started', { code: e.code });
      return { ok: true };
    }),

    'party:approve': (socket, { requestId }) => {
      if (typeof requestId !== 'string') return no('invalid');
      return asHost(socket, (e) => {
        const k = e.knocks.get(requestId);
        const guest = k && io.sockets.sockets.get(k.socketId);
        if (!k || !guest) return no('noRequest');
        if (isFull(e)) return no('full');
        drop(k);
        const s = seat(guest, e, k.name);
        if (!s) return no('noRoom');
        guest.emit('party:approved', seatAck(e, s));
        return { ok: true };
      });
    },

    'party:decline': (socket, { requestId }) => {
      if (typeof requestId !== 'string') return no('invalid');
      return asHost(socket, (e) => {
        const k = e.knocks.get(requestId);
        if (!k) return no('noRequest');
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

    'party:leave': (socket) => {
      cancelKnock(socket.id);
      leave(socket.id);
      return { ok: true };
    },

    'party:chat': (socket, { text }) => {
      const clean = typeof text === 'string' ? text.trim() : '';
      if (!clean || clean.length > CHAT_LENGTH) return no('invalid');
      return asMember(socket, (e, s) => {
        if (!chatLimit.take(`${s.code} ${s.memberId}`)) return no('busy');
        const m = message(e, members(e).find((x) => x.id === s.memberId)?.name ?? '', clean);
        keep(e, m);
        tell(e, 'all', 'party:message', m);
        return { ok: true, id: m.id };
      });
    },
  };

  /** A create sent again, because its answer may have been lost. Null: nothing to go back to. */
  function recreate(socket: Socket, createId: string): Ack | null {
    const e = find(createIds.get(createId));
    const made = e?.created;
    if (!e || !made || made.id !== createId || now() - made.at >= CREATE_ID_LIFETIME) return null;
    const own = seats.get(socket.id);
    if (own?.token === made.token) {
      e.toNewcomer = [];
      return seatAck(e, own);
    }
    const ack = resume(socket, e, made.token);
    return ack.ok ? ack : null; // that seat was given up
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
        if (e) enter(e, (room) => room.disconnect(socket.id));
      } catch (error) {
        complain(error);
      }
    });
  }

  io.on('connection', onConnection);

  return {
    rooms,
    close() {
      closed = true;
      io.off('connection', onConnection);
      for (const e of entries.values()) stopTimers(e);
      for (const map of [entries, rooms, seats, knocks, createIds]) map.clear();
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

function isCreateId(v: unknown): v is string {
  return typeof v === 'string' && v.length >= 8 && v.length <= 64;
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

const PROBE_LIMIT = 30_000;

/** Durations of titles as ffprobe measures them. `close` stops what is still being measured. */
export function probedDurations(o: { ffprobe: string; fileOf(mediaId: number): string | null }): { durationOf(mediaId: number): number; close(): void } {
  const running = new Set<ChildProcess>();
  const probe = (file: string) => new Promise<number>((resolve, reject) => {
    const args = ['-v', 'error', '-show_entries', 'format=duration', '-of', 'default=noprint_wrappers=1:nokey=1', '-i', file];
    const child = execFile(o.ffprobe, args, { timeout: PROBE_LIMIT, killSignal: 'SIGKILL', windowsHide: true }, (error, out) => {
      running.delete(child);
      if (error) reject(error);
      else resolve(parseFloat(out));
    });
    running.add(child);
  });
  const durations = new Durations({ now: wholeMonotonic(serverClock()), fileOf: o.fileOf, stat: (file) => stat(file), probe });
  return {
    durationOf: (mediaId) => durations.get(mediaId),
    close: () => { for (const child of running) child.kill('SIGKILL'); },
  };
}
