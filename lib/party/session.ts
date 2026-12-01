// The one connection of a page to the party server: socket, server clock, seat and everything that must outlive
// drops, refreshes, sleep and navigation. Server contract: server.ts.
import { io as connect, type Socket } from 'socket.io-client';
import { ServerClock } from './clock';
import {
  CLOCK_INITIAL_PINGS, CLOCK_MONO_GAP, CLOCK_PING_INTERVAL, COAST_LIMIT, OFFLINE_AFTER, PROTOCOL, SCRUB_INTERVAL,
  type Command, type PublicMember, type Report, type Timeline,
} from './protocol';
import type { JoinRequest } from './room';
import { TimelineQueue } from './timeline';

export interface ChatMessage { id: number; name: string; text: string; timestamp: number; isSystem?: boolean }

export interface Ack { ok: boolean; error?: string; [key: string]: unknown }

export interface SessionState {
  connection: 'connecting' | 'online' | 'offline';
  room: null | { code: string; memberId: string; mediaId: number; isHost: boolean; status: string };
  members: PublicMember[];
  messages: ChatMessage[];
  requests: JoinRequest[];
  /** Knocking. */
  pending: boolean;
  ended: null | 'ended' | 'noSeat' | 'replaced' | 'update' | 'declined' | 'timeout' | 'full' | 'busy';
  /** What the last action was refused for, until the next one. */
  notice: string | null;
  timeline: Timeline | null;
}

export interface SessionOptions {
  io(): Socket;
  storage: Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;
  /** performance.now() and Date.now(). */
  mono(): number;
  wall(): number;
  /** For what cannot wait for a tick. Returns how to call it off. */
  later?(fn: () => void, ms: number): () => void;
  /** Is given what to call when the page becomes visible or the device is on a network again. */
  onWake?(wake: () => void): void;
}

/** A moment on both clocks: mono stops in some kinds of sleep, wall can be set. */
interface Moment { mono: number; wall: number }

interface Seat { code: string; token: string; memberId: string }

/** A request under way. `done(null)`: no answer, and none will be used any more. */
interface Ask { at: Moment; done(ack: Ack | null): void }

/** The wish to be in a party, from the press of a button until there is a seat, a refusal or another wish. */
interface Intent {
  kind: 'create' | 'join';
  payload: { code?: string; [key: string]: unknown };
  id: string;
  /** Null while under way. Counts the wait for a connection. */
  waitingSince: Moment | null;
  wasSent: boolean;
  retried: boolean;
  renewed: boolean;
  /** The seat of this party that is already there is asked for first. */
  resuming: boolean;
  /** Set while knocking. The caller has its answer by then. */
  knock: { requestId: unknown } | null;
  promise: Promise<Ack>;
  resolve(ack: Ack): void;
}

/** Something to be done in the room, sent until it is answered. `command` null: start. */
interface Order { id: string; command: Command | null; at: Moment }

/** A question that any connection may ask. */
interface Question { event: string; payload: object; since: Moment; sent: boolean; resolve(ack: Ack): void }

interface Leaving { code: string; token: string; since: Moment; sent: boolean; at: Moment | null }

/** Every push says which party it is of. */
interface Push { code: string }

interface Snapshot { timelines: Timeline[]; members: PublicMember[]; isHost: boolean; status: string; requests: JoinRequest[] }

const KEY = 'vidlock_party';
const ACK_LIMIT = 8000;
const ORDER_LIFETIME = 10_000;
const BUSY_DELAY = 300;
const PING_GAP = 60;
const TICK = 250;
const MESSAGES_KEPT = 200;
const CHAT_LENGTH = 200;
const STALE_TRIES = 3;
const STALE_DELAY = 1000;
const RETRY_DELAY = 1000;
/** The server lets go of an absent member after as long. */
const LEAVE_LIMIT = 30_000;
/** For what arrived during a gap to be read. */
const GRACE = 100;

const no = (error: string): Ack => ({ ok: false, error });

const isSeek = (o: Order) => o.command?.type === 'seek';

const noRoomState = () => ({ room: null, members: [], messages: [], requests: [], timeline: null, notice: null });

export class PartySession {
  /** Timelines of the seat's room. Empty without a seat. */
  readonly queue = new TimelineQueue();
  private readonly clock = new ServerClock();
  private readonly listeners = new Set<{ fn: () => void }>();
  private state: SessionState = { connection: 'connecting', pending: false, ended: null, ...noRoomState() };

  private io: Socket | null = null;
  /** Connected, and what must come first has been sent. */
  private up = false;
  /** Ever connected, or failed to. */
  private tried = false;
  /** Not to be connected until somebody wants something. */
  private stopped = false;
  private downAt: Moment | null = null;
  /** The engine was told to close and may be slow to. */
  private closing = false;
  private readonly asks = new Set<Ask>();

  private seat: Seat | null = null;
  /** The server has confirmed the seat on this connection. */
  private confirmed = false;
  /** Since when it has not. Null while it has. */
  private unconfirmedSince: Moment | null = null;
  private resuming = false;
  private resumeAt: Moment | null = null;
  /** The resume under way was sent before something that it cannot tell of. */
  private owed = false;
  private staleTries = 0;
  private reconnectAt: Moment | null = null;
  /** Last timeline, seat or resume reply. */
  private heardAt: Moment;
  private waiters: { code: string; since: Moment; resolve(ack: Ack): void }[] = [];

  private intent: Intent | null = null;
  private questions: Question[] = [];
  private leaving: Leaving[] = [];

  private orders: Order[] = [];
  private inFlight: Order | null = null;
  private seekSentAt = -Infinity;
  private busyUntil = -Infinity;
  private stopPump: (() => void) | null = null;

  /** Counts clock resets: an answer to a ping sent before one is no use. */
  private clockEpoch = 0;
  private pingsLeft = 0;
  private stopPings: (() => void) | null = null;
  private pingedAt = -Infinity;
  private tickedAt: Moment | null = null;
  private lateAt: Moment | null = null;

  constructor(private readonly o: SessionOptions) {
    this.heardAt = this.moment();
    o.onWake?.(() => {
      this.checkClock();
      this.ping();
    });
  }

  // ---- what the page sees

  subscribe(fn: () => void): () => void {
    const listener = { fn };
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  /** The same object until something changes. */
  getState(): SessionState {
    return this.state;
  }

  /** Null until the server's clock is known, and for a moment after sleep or a reconnect. */
  serverNow(): number | null {
    return this.clock.now(this.o.mono());
  }

  /** The player must not go on by itself. */
  mustPause(): boolean {
    if (this.state.ended !== null || !this.seat || !this.state.room) return true;
    if (this.unconfirmedSince) return this.since(this.unconfirmedSince) > COAST_LIMIT;
    return this.since(this.heardAt) > OFFLINE_AFTER + COAST_LIMIT; // no tick has noticed
  }

  /** Connects when it has not yet. Send nothing on it: it would not know what must come first. */
  socket(): Socket {
    if (!this.io) {
      const io = (this.io = this.o.io());
      io.on('connect', () => this.onConnect());
      io.on('disconnect', () => this.onDisconnect());
      io.on('connect_error', () => {
        this.tried = true;
        this.downAt ??= this.moment();
        this.update({});
      });
      io.on('party:timeline', ({ code, ...t }: Timeline & Push) => this.onTimeline(code, t));
      io.on('party:members', ({ code, members }: { members: PublicMember[] } & Push) => {
        if (this.isHere(code)) this.onMembers(members);
      });
      io.on('party:message', ({ code, ...m }: ChatMessage & Push) => {
        if (this.isHere(code)) this.update({ messages: merged(this.state.messages, [m]) });
      });
      io.on('party:joinRequested', ({ code, ...r }: JoinRequest & Push) => {
        if (this.isHere(code)) this.onRequested(r);
      });
      io.on('party:joinCancelled', ({ code, requestId }: { requestId: string } & Push) => {
        if (this.isHere(code)) this.dropRequest(requestId);
      });
      io.on('party:started', ({ code }: Push) => {
        if (this.isHere(code) && this.state.room) this.update({ room: { ...this.state.room, status: 'started' } });
      });
      io.on('party:ended', ({ code }: Push) => {
        if (this.seat?.code === code) this.end('ended');
      });
      io.on('party:replaced', ({ code }: Push) => {
        if (this.seat?.code === code) this.replaced();
      });
      io.on('party:approved', (ack: Ack) => this.onApproved(ack));
      io.on('party:declined', (d: { code: string; requestId: string; reason: string }) => this.onDeclined(d));
    }
    return this.io;
  }

  // ---- what the page asks for. A wish to be in a party replaces the one before.

  create(mediaId: number, name: string, startPosition: number): Promise<Ack> {
    return this.want('create', { mediaId, name, startPosition });
  }

  /**
   * 'pending' is an answer too: the host decides, and the rest is in the state. With a seat in that party, or its
   * token, it is that seat; a new one only once the server says that there is none.
   */
  join(code: string, name: string): Promise<Ack> {
    return this.want('join', { code: tidy(code), name });
  }

  /** With the stored token; without one it changes nothing. It goes on trying after an answer of 'timeout' or 'offline'. */
  resume(rawCode: string): Promise<Ack> {
    this.act();
    const code = tidy(rawCode);
    if (!this.hasToken(code)) return Promise.resolve(no('noSeat'));
    if (!this.intent?.resuming || this.intent.payload.code !== code) this.cancelIntent(this.seat?.code === code);
    this.cancelWaiters(code);
    this.adopt(code);
    if (this.confirmed) return Promise.resolve({ ok: true, ...this.seat });
    return new Promise((resolve) => {
      this.waiters.push({ code, since: this.moment(), resolve });
      this.wake();
      this.sendResume();
    });
  }

  info(code: string): Promise<Ack> {
    return this.question('party:info', { code });
  }

  list(): Promise<Ack> {
    return this.question('party:list', {});
  }

  start(): void {
    this.act();
    this.order(null);
  }

  command(c: Command): void {
    this.act();
    this.order(c);
  }

  /** Dropped when it cannot go at once: a newer one follows. */
  report(r: Omit<Report, 'rtt'>): void {
    const rtt = this.clock.rtt();
    if (this.isLive()) this.send('party:report', rtt === null ? r : { ...r, rtt }, true);
  }

  /** Whether the server has it. Not sent later: what is false is to be said again. */
  chat(text: string): Promise<boolean> {
    this.act();
    const clean = text.trim();
    if (!clean || clean.length > CHAT_LENGTH || !this.isLive()) return Promise.resolve(false);
    return new Promise((resolve) => {
      if (!this.ask('party:chat', { text: clean }, (ack) => resolve(ack?.ok === true))) resolve(false);
    });
  }

  approve(requestId: string): void {
    this.answerRequest('party:approve', requestId);
  }

  decline(requestId: string): void {
    this.answerRequest('party:decline', requestId);
  }

  handOver(memberId: string): void {
    this.act();
    if (this.isLive()) this.send('party:handOver', { memberId });
  }

  /** Nothing is wanted any more; a seat that is given all the same is given back. */
  cancelJoin(): void {
    this.act();
    this.cancelIntent(true);
  }

  /** With a code: that party only. A seat in another stays, and only a join of that one is called off. */
  leave(rawCode?: string): void {
    const { seat } = this;
    if (rawCode !== undefined && seat && seat.code !== tidy(rawCode)) {
      if (this.intent?.payload.code === tidy(rawCode)) this.cancelIntent(true);
      return;
    }
    if (seat) this.forget();
    this.dropSeat({ ended: null });
    if (seat) this.giveBack(seat);
    this.cancelWaiters();
    this.cancelIntent(false);
  }

  /** Every 250 ms, before anything that uses serverNow(). */
  tick(): void {
    const now = this.moment();
    const gap = this.tickedAt ? this.since(this.tickedAt) : 0;
    if (this.tickedAt && now.mono - this.tickedAt.mono > CLOCK_MONO_GAP) this.ping();
    this.tickedAt = now;
    this.checkClock();
    if (this.up && !this.pingsLeft && now.mono - this.pingedAt >= CLOCK_PING_INTERVAL) this.sendPing();
    this.tickWaits();
    // After a gap what has arrived meanwhile comes first; a later tick judges, however late.
    if (this.lateAt === null && gap > CLOCK_MONO_GAP) this.lateAt = now;
    else if (this.lateAt === null || this.since(this.lateAt) >= GRACE) {
      this.lateAt = null;
      this.tickConnection();
    }
    this.sendLeaving();
    this.pump();
  }

  // ---- connection

  private onConnect(): void {
    this.tried = true;
    this.closing = false;
    this.downAt = null;
    this.reconnectAt = null;
    this.up = true;
    if (this.seat) this.sendResume();
    for (const l of this.leaving) l.at = null;
    this.sendLeaving();
    if (this.intent) this.sendIntent(this.intent);
    for (const q of this.questions) this.sendQuestion(q);
    this.resetClock();
    this.update({});
  }

  private onDisconnect(): void {
    // What it kept back because the ping is overdue, Socket.IO would send on the next connection before anything else.
    this.socket().sendBuffer.length = 0;
    this.up = false;
    this.closing = false;
    this.downAt ??= this.moment();
    this.unconfirm();
    if (this.intent?.knock) this.intent.waitingSince = this.moment();
    this.pingsLeft = 0;
    this.stopPings?.();
    this.stopPings = null;
    for (const ask of [...this.asks]) this.settle(ask, null);
    this.update({});
  }

  /** There is something to connect for. */
  private wake(): void {
    const io = this.socket();
    if (!this.stopped) return;
    this.stopped = false;
    this.downAt = null;
    this.tried = false;
    io.connect();
    this.update({});
  }

  private stop(why: string): void {
    this.stopped = true;
    this.socket().disconnect();
    for (const q of this.questions) this.answer(q, no(why));
    this.update({});
  }

  /** Socket.IO then connects anew. */
  private breakConnection(): void {
    const io = this.socket();
    this.reconnectAt = null;
    this.unconfirm();
    this.up = false;
    this.closing = true;
    this.downAt = this.moment();
    io.io.engine?.close();
    this.update({});
  }

  private tickConnection(): void {
    const { io } = this;
    if (!io || this.stopped) return;
    if (this.closing && io.connected) {
      io.disconnect().connect(); // the engine was waiting for something that will not come
      return;
    }
    for (const ask of [...this.asks]) if (this.since(ask.at) >= ACK_LIMIT) this.settle(ask, null);
    if (!io.connected && !io.active && this.downAt && this.since(this.downAt) >= RETRY_DELAY) {
      this.downAt = this.moment();
      io.connect(); // closed by the server, which Socket.IO takes as final
    }
    if (!this.up || !this.seat) return;
    if (this.reconnectAt && this.since(this.reconnectAt) >= STALE_DELAY) this.breakConnection();
    else if (this.confirmed && this.since(this.heardAt) >= OFFLINE_AFTER) this.breakConnection();
    else if (this.resumeAt && this.since(this.resumeAt) >= RETRY_DELAY) this.sendResume();
  }

  /** What the caller waits for has an answer in time, connected or not. */
  private tickWaits(): void {
    const { intent } = this;
    if (intent && !intent.knock && intent.waitingSince && this.since(intent.waitingSince) >= ACK_LIMIT) {
      if (intent.resuming) this.dropIntent(no(this.up ? 'timeout' : 'offline'));
      else this.failIntent(intent, no('offline'));
    }
    for (const q of this.questions.filter((x) => this.since(x.since) >= ACK_LIMIT)) this.answer(q, no('timeout'));
    for (const w of this.waiters.filter((x) => this.since(x.since) >= ACK_LIMIT)) {
      this.waiters = this.waiters.filter((x) => x !== w);
      w.resolve(no(this.up ? 'timeout' : 'offline'));
    }
  }

  /** The only way out. False: not sent. */
  private send(event: string, payload: object, isVolatile = false, done?: (ack: Ack) => void): boolean {
    const { io } = this;
    if (!io?.connected || !this.up) return false;
    const args: unknown[] = done ? [payload, done] : [payload];
    if (isVolatile) io.volatile.emit(event, ...args);
    else io.emit(event, ...args);
    return true;
  }

  /** `done` is called once, with null when there is no answer within 8 s or on this connection. False: not sent. */
  private ask(event: string, payload: object, done: (ack: Ack | null) => void, late?: (ack: Ack) => void): boolean {
    const ask: Ask = { at: this.moment(), done };
    this.asks.add(ask);
    const sent = this.send(event, payload, false, (ack) => {
      if (this.asks.has(ask)) this.settle(ask, ack);
      else late?.(ack);
      if (ack.error === 'update') this.outdated();
    });
    if (!sent) this.asks.delete(ask);
    return sent;
  }

  private settle(ask: Ask, ack: Ack | null): void {
    if (this.asks.delete(ask)) ask.done(ack);
  }

  // ---- clock

  private checkClock(): void {
    if (this.clock.suspicious(this.o.mono(), this.o.wall())) this.resetClock();
  }

  private resetClock(): void {
    this.clock.reset();
    this.clockEpoch++;
    this.pingsLeft = 0;
    this.stopPings?.();
    this.stopPings = null;
    this.ping();
  }

  /** A run of pings, unless there is one already. */
  private ping(): void {
    if (!this.up || this.pingsLeft) return;
    this.pingsLeft = CLOCK_INITIAL_PINGS;
    const step = () => {
      this.stopPings = null;
      if (!this.up) return;
      this.sendPing();
      if (--this.pingsLeft > 0) this.stopPings = this.later(step, PING_GAP);
    };
    step();
  }

  private sendPing(): void {
    const sent = this.pingedAt = this.o.mono();
    const epoch = this.clockEpoch;
    this.ask('party:ping', {}, (ack) => {
      const received = this.o.mono();
      this.checkClock();
      if (ack?.ok && epoch === this.clockEpoch) this.clock.add(sent, ack.serverTime as number, received);
    });
  }

  // ---- seat

  /** On this connection, in this room and nowhere else: what is sent arrives there and what comes is from there. */
  private isLive(): boolean {
    return this.up && this.seat !== null && this.confirmed && !this.isAsking();
  }

  private isHere(code: string): boolean {
    return this.isLive() && this.seat?.code === code;
  }

  private isAsking(): boolean {
    return this.intent !== null && this.intent.waitingSince === null && !this.intent.knock;
  }

  private unconfirm(): void {
    this.confirmed = false;
    this.resuming = false;
    this.resumeAt = null;
    this.owed = false;
    if (this.seat) this.unconfirmedSince ??= this.coastStart();
    this.recall();
  }

  /** Now, or when it should have been noticed that nothing is heard any more. */
  private coastStart(): Moment {
    const now = this.moment();
    return { mono: Math.min(now.mono, this.heardAt.mono + OFFLINE_AFTER), wall: Math.min(now.wall, this.heardAt.wall + OFFLINE_AFTER) };
  }

  private hasToken(code: string): boolean {
    return this.seat?.code === code || this.load()?.code === code;
  }

  /** The seat with the stored token, if it is not this already. */
  private adopt(code: string): void {
    this.staleTries = 0;
    if (this.seat?.code === code) return;
    const saved = this.load();
    this.clearSeat();
    this.seat = saved;
    this.unconfirmedSince = this.moment();
    this.update({ ...noRoomState(), ended: null });
  }

  /** Not while a create or join is under way: it would take back what that gives. */
  private sendResume(): void {
    const { seat } = this;
    if (!seat || !this.up || this.resuming || this.reconnectAt || this.isAsking()) return;
    this.unconfirm();
    this.resuming = this.ask('party:resume', { code: seat.code, token: seat.token }, (ack) => {
      if (this.seat !== seat) return;
      this.resuming = false;
      if (ack) this.onResumed(seat, ack);
      else if (this.up) this.breakConnection();
    });
  }

  private onResumed(seat: Seat, ack: Ack): void {
    switch (ack.error) {
      case undefined:
        if (this.owed) this.sendResume();
        else this.take(ack);
        return;
      case 'noRoom': this.end('ended', ack); return;
      case 'noSeat': case 'invalid':
        if (this.intent?.resuming) this.joinAnew(this.intent, ack);
        else this.end('noSeat', ack);
        return;
      case 'update': return;
      case 'stale':
        // A newer connection of this browser holds it. If that is a dead one of this page, the next is newer.
        if (++this.staleTries > STALE_TRIES) this.replaced(ack);
        else this.reconnectAt = this.moment();
        return;
      default: this.resumeAt = this.moment(); // busy, or a fault: it may pass
    }
  }

  private joinAnew(intent: Intent, ack: Ack): void {
    this.forget();
    this.dropSeat({});
    this.answerWaiters(ack);
    intent.resuming = false;
    intent.waitingSince = this.moment();
    this.sendIntent(intent);
  }

  /** From a create, join, resume or approval. */
  private take(ack: Ack, patch: Partial<SessionState> = {}): void {
    const { code, token, memberId, snapshot, messages } = ack as unknown as Seat & { snapshot: Snapshot; messages: ChatMessage[] };
    const isNew = this.seat?.token !== token || !this.state.room;
    if (isNew) this.clearSeat();
    this.seat = { code, token, memberId };
    this.confirmed = true;
    this.unconfirmedSince = null;
    this.resuming = false;
    this.resumeAt = null;
    this.reconnectAt = null;
    this.staleTries = 0;
    this.heardAt = this.moment();
    this.save(this.seat);
    this.checkClock();
    for (const t of snapshot.timelines) this.queue.accept(t);
    const timeline = this.queue.latest();
    this.update({
      ...patch,
      ended: null,
      room: { code, memberId, mediaId: timeline?.mediaId ?? 0, isHost: snapshot.isHost, status: snapshot.status },
      members: snapshot.members,
      requests: snapshot.isHost ? snapshot.requests : [],
      messages: merged(isNew ? [] : this.state.messages, messages),
      timeline,
    });
    this.answerWaiters(ack);
    this.endResuming(ack);
    this.pump();
  }

  /** Of this page. What is stored is another matter. */
  private dropSeat(patch: Partial<SessionState>): void {
    this.clearSeat();
    this.update({ ...noRoomState(), ...patch });
  }

  private clearSeat(): void {
    this.seat = null;
    this.confirmed = false;
    this.unconfirmedSince = null;
    this.resuming = false;
    this.resumeAt = null;
    this.reconnectAt = null;
    this.staleTries = 0;
    this.orders = [];
    this.inFlight = null;
    this.seekSentAt = this.busyUntil = -Infinity;
    this.queue.reset();
  }

  private end(why: 'ended' | 'noSeat', ack: Ack = no(why === 'ended' ? 'noRoom' : 'noSeat')): void {
    this.forget();
    this.dropSeat({ ended: why });
    this.answerWaiters(ack);
    this.endResuming(ack);
  }

  /** The seat and what is stored of it belong to a newer page now. */
  private replaced(ack: Ack = no('replaced')): void {
    this.dropSeat({ ended: 'replaced' });
    this.answerWaiters(ack);
    this.endResuming(ack);
    if (!this.intent && !this.leaving.length) this.stop('replaced');
  }

  /** After a reload the stored token may still be good. */
  private outdated(): void {
    if (this.stopped) return;
    this.dropSeat({ ended: 'update' });
    this.answerWaiters(no('update'));
    this.dropIntent(no('update'));
    this.stop('update');
  }

  private answerWaiters(ack: Ack): void {
    const { waiters } = this;
    this.waiters = [];
    for (const w of waiters) w.resolve(ack);
  }

  /** Who waits for this code, or for none, goes on waiting. */
  private cancelWaiters(code?: string): void {
    const others = this.waiters.filter((w) => w.code !== code);
    this.waiters = this.waiters.filter((w) => w.code === code);
    for (const w of others) w.resolve(no('cancelled'));
  }

  private endResuming(ack: Ack): void {
    if (this.intent?.resuming) this.dropIntent(ack);
  }

  // ---- giving seats back

  private giveBack({ code, token }: { code: string; token: string }): void {
    if (this.leaving.some((l) => l.token === token)) return;
    this.leaving.push({ code, token, since: this.moment(), sent: false, at: null });
    this.sendLeaving();
  }

  private sendLeaving(): void {
    // A join of the same party may be about to get this very seat.
    const { intent, seat } = this;
    const joining = intent && !intent.knock ? intent.payload.code : undefined;
    for (const l of [...this.leaving]) {
      if (l.sent || l.code === joining || (l.at && this.since(l.at) < RETRY_DELAY)) continue;
      const drop = () => { this.leaving = this.leaving.filter((x) => x !== l); };
      if (l.token === seat?.token || this.since(l.since) >= LEAVE_LIMIT) { drop(); continue; }
      l.sent = this.ask('party:leave', { code: l.code, token: l.token }, (ack) => {
        l.sent = false;
        l.at = this.moment();
        if (ack && ack.error !== 'busy' && ack.error !== 'failed') drop(); // also when 'stale': a newer connection keeps it
      });
    }
  }

  // ---- getting seats

  private want(kind: Intent['kind'], payload: Intent['payload']): Promise<Ack> {
    const same = this.intent?.kind === kind && JSON.stringify(this.intent.payload) === JSON.stringify(payload) ? this.intent : null;
    if (same) return same.promise; // pressed twice
    this.act();
    const { code } = payload;
    const resuming = code !== undefined && this.hasToken(code);
    this.cancelIntent(resuming && this.seat?.code === code);
    this.cancelWaiters(code);
    let resolve!: Intent['resolve'];
    const promise = new Promise<Ack>((r) => { resolve = r; });
    const intent: Intent = {
      kind, payload, id: randomId(), waitingSince: this.moment(), wasSent: false, retried: false, renewed: false, resuming, knock: null, promise, resolve,
    };
    this.intent = intent;
    this.update({ ended: null });
    this.wake();
    if (resuming) {
      this.adopt(code);
      if (this.confirmed) this.endResuming({ ok: true, ...this.seat });
      else this.sendResume();
    } else {
      this.sendIntent(intent);
    }
    return promise;
  }

  private sendIntent(intent: Intent): void {
    if (intent.waitingSince === null || intent.resuming || !this.up) return;
    if (intent.wasSent && !intent.knock) {
      if (intent.retried) {
        this.failIntent(intent, no('offline'));
        return;
      }
      intent.retried = true;
    }
    this.askFor(intent);
  }

  private askFor(intent: Intent): void {
    const id = intent.id;
    const sent = this.ask(`party:${intent.kind}`, { ...intent.payload, [`${intent.kind}Id`]: id }, (ack) => {
      if (this.intent !== intent) {
        if (ack) this.unwanted(ack);
      } else if (ack) {
        this.onIntentAck(intent, ack);
      } else if (!this.up) {
        intent.waitingSince = this.moment();
      } else if (intent.retried) {
        this.failIntent(intent, no('timeout'));
      } else {
        intent.retried = true;
        this.askFor(intent);
      }
    }, (ack) => {
      // After 8 s. If it is still waited for, under this id, it is as good as the one that is under way.
      if (this.intent === intent && intent.id === id && ack.ok) this.onIntentAck(intent, ack);
      else this.unwanted(ack);
    });
    if (sent) {
      intent.wasSent = true;
      intent.waitingSince = null;
    } else {
      intent.waitingSince ??= this.moment();
    }
  }

  private onIntentAck(intent: Intent, ack: Ack): void {
    if (ack.ok) {
      this.intent = null;
      this.take(ack, { pending: false });
      intent.resolve(ack);
      this.sendLeaving();
      return;
    }
    if (ack.error === 'stale' && !intent.renewed) {
      intent.renewed = true;
      intent.id = randomId();
      this.askFor(intent);
      return;
    }
    if (ack.error === 'pending') {
      intent.knock = { requestId: ack.requestId };
      intent.waitingSince = null;
      if (this.seat) this.forget(); // who knocks has given up the seat
      this.dropSeat({ pending: true });
      this.cancelWaiters();
      intent.resolve(ack);
      this.sendLeaving();
      return;
    }
    this.failIntent(intent, ack);
  }

  private failIntent(intent: Intent, ack: Ack): void {
    const { error } = ack;
    const ended = error === 'noRoom' ? 'ended' : error === 'full' || error === 'busy' ? error : 'timeout';
    this.dropIntent(ack, intent.knock ? { ended } : {}); // who knocks had the answer to the call before
    this.catchUp();
  }

  /** What came for the seat there is while another was asked for has not been taken. */
  private catchUp(): void {
    if (this.resuming) this.owed = true;
    else this.sendResume();
  }

  private cancelIntent(catchUp: boolean): void {
    const { intent } = this;
    if (!intent) return;
    this.dropIntent(no('cancelled'));
    if (!intent.wasSent || !this.up) return; // while down the server cancels it by itself
    this.send('party:cancelJoin', {});
    if (catchUp) this.catchUp();
  }

  private dropIntent(ack: Ack, patch: Partial<SessionState> = {}): void {
    const { intent } = this;
    if (!intent) return;
    this.intent = null;
    this.update({ pending: false, ...patch });
    intent.resolve(ack);
    this.sendLeaving();
  }

  /** An answer to a wish that is none any more. */
  private unwanted(ack: Ack): void {
    if (ack.ok && typeof ack.token === 'string' && ack.token !== this.seat?.token) this.giveBack({ code: ack.code as string, token: ack.token });
  }

  private onApproved(ack: Ack): void {
    const { intent } = this;
    if (intent?.kind === 'join' && intent.payload.code === ack.code) this.onIntentAck(intent, ack);
    else if (ack.token === this.seat?.token) this.take(ack);
    else this.unwanted(ack);
  }

  private onDeclined(d: { code: string; requestId: string; reason: string }): void {
    const { intent } = this;
    if (!intent?.knock || intent.payload.code !== d.code || intent.knock.requestId !== d.requestId) return;
    this.dropIntent(no('declined'), { ended: d.reason === 'timeout' || d.reason === 'ended' ? d.reason : 'declined' });
  }

  // ---- questions

  private question(event: string, payload: object): Promise<Ack> {
    return new Promise((resolve) => {
      const q: Question = { event, payload, since: this.moment(), sent: false, resolve };
      this.questions.push(q);
      this.wake();
      this.sendQuestion(q);
    });
  }

  private sendQuestion(q: Question): void {
    if (q.sent) return;
    q.sent = this.ask(q.event, q.payload, (ack) => {
      q.sent = false;
      if (ack) this.answer(q, ack);
    });
  }

  private answer(q: Question, ack: Ack): void {
    this.questions = this.questions.filter((x) => x !== q);
    q.resolve(ack);
  }

  // ---- commands

  private order(command: Command | null): void {
    if (!this.seat || !this.state.room) return;
    const order: Order = { id: randomId(), command, at: this.moment() };
    if (isSeek(order)) this.orders = this.orders.filter((x) => !isSeek(x));
    this.orders.push(order);
    this.pump();
  }

  /** Sends the next one, when it is time. */
  private pump(): void {
    this.stopPump?.();
    this.stopPump = null;
    this.orders = this.orders.filter((x) => this.since(x.at) <= ORDER_LIFETIME);
    const [order] = this.orders;
    if (!order || this.inFlight || !this.isLive()) return;
    const now = this.o.mono();
    // A lone seek may be followed by a better one; one that something waits behind may not.
    const scrub = isSeek(order) && this.orders.length === 1 ? this.seekSentAt + SCRUB_INTERVAL - now : 0;
    const wait = Math.max(scrub, this.busyUntil - now);
    if (wait > 0) {
      this.stopPump = this.later(() => this.pump(), Math.ceil(wait));
      return;
    }
    const sent = order.command
      ? this.ask('party:command', { commandId: order.id, command: order.command }, (ack) => this.onOrderAck(order, ack))
      : this.ask('party:start', {}, (ack) => this.onOrderAck(order, ack));
    if (!sent) return;
    this.orders.shift();
    this.inFlight = order;
    if (isSeek(order)) this.seekSentAt = now;
  }

  private onOrderAck(order: Order, ack: Ack | null): void {
    if (this.inFlight !== order) return;
    if (!ack || ack.error === 'busy' || ack.error === 'noSeat') this.recall();
    this.inFlight = null;
    if (ack?.error === 'busy') this.busyUntil = this.o.mono() + BUSY_DELAY;
    if (ack?.error === 'noSeat') this.sendResume(); // the server knows best
    this.pump();
  }

  /** The one under way is to be sent again, unless a newer seek makes up for it. */
  private recall(): void {
    const order = this.inFlight;
    this.inFlight = null;
    if (order && !(isSeek(order) && this.orders.some(isSeek))) this.orders.unshift(order);
  }

  // ---- what the server says

  private onTimeline(code: string, t: Timeline): void {
    this.checkClock();
    if (this.seat?.code !== code) return;
    this.heardAt = this.moment();
    if (!this.isLive()) return; // the reply that confirms the seat has it
    if (this.clock.contradicts(this.o.mono(), t.serverTime)) this.resetClock();
    this.queue.accept(t);
    const timeline = this.queue.latest();
    const { room } = this.state;
    const isOther = room && timeline && room.mediaId !== timeline.mediaId;
    this.update({ timeline, ...(isOther ? { room: { ...room, mediaId: timeline.mediaId } } : {}) });
  }

  private onMembers(members: PublicMember[]): void {
    const { room } = this.state;
    if (!this.isLive() || !room) return;
    const isHost = members.some((m) => m.id === room.memberId && m.isHost);
    this.update({ members, ...(isHost === room.isHost ? {} : { room: { ...room, isHost }, requests: [] }) });
  }

  private onRequested({ requestId, name }: JoinRequest): void {
    const { requests, room } = this.state;
    if (!this.isLive() || !room?.isHost || requests.some((r) => r.requestId === requestId)) return;
    this.update({ requests: [...requests, { requestId, name }] });
  }

  private dropRequest(requestId: string): void {
    const { requests } = this.state;
    if (requests.some((r) => r.requestId === requestId)) this.update({ requests: requests.filter((r) => r.requestId !== requestId) });
  }

  private answerRequest(event: string, requestId: string): void {
    this.act();
    const token = this.seat?.token;
    if (!this.isLive()) return;
    this.ask(event, { requestId }, (ack) => {
      if (!ack || this.seat?.token !== token) return;
      if (ack.ok || ack.error === 'noRequest') this.dropRequest(requestId);
      else this.update({ notice: ack.error ?? null });
    });
  }

  // ---- state

  private act(): void {
    this.update({ notice: null });
  }

  private update(patch: Partial<SessionState>): void {
    const next = { ...this.state, ...patch, connection: this.connection() };
    if ((Object.keys(next) as (keyof SessionState)[]).every((k) => isSame(next[k], this.state[k]))) return;
    this.state = next;
    for (const l of [...this.listeners]) {
      if (!this.listeners.has(l)) continue;
      try {
        l.fn();
      } catch (error) {
        console.error('[Party]', error); // the others must hear too
      }
    }
  }

  private connection(): SessionState['connection'] {
    if (this.stopped) return 'offline';
    if (!this.up) return this.tried ? 'offline' : 'connecting';
    return this.seat && !this.confirmed ? 'connecting' : 'online';
  }

  // ---- time

  private moment(): Moment {
    return { mono: this.o.mono(), wall: this.o.wall() };
  }

  /** By whichever clock more has passed: one stops in sleep, the other may be set back. */
  private since(m: Moment): number {
    return Math.max(this.o.mono() - m.mono, this.o.wall() - m.wall);
  }

  private later(fn: () => void, ms: number): () => void {
    if (this.o.later) return this.o.later(fn, ms);
    const timer = setTimeout(fn, ms);
    return () => clearTimeout(timer);
  }

  // ---- storage. It may be forbidden or full; the page then has the seat until it is closed.

  private load(): Seat | null {
    try {
      const v = JSON.parse(this.o.storage.getItem(KEY) ?? 'null') as Partial<Seat> | null;
      return v && typeof v.code === 'string' && typeof v.token === 'string' ? { code: v.code, token: v.token, memberId: String(v.memberId ?? '') } : null;
    } catch {
      return null;
    }
  }

  private save(seat: Seat): void {
    try {
      this.o.storage.setItem(KEY, JSON.stringify(seat));
    } catch { /* see above */ }
  }

  private forget(): void {
    try {
      this.o.storage.removeItem(KEY);
    } catch { /* see above */ }
  }
}

/** Both empty is the same list. */
function isSame(a: unknown, b: unknown): boolean {
  return a === b || (Array.isArray(a) && Array.isArray(b) && !a.length && !b.length);
}

function merged(old: ChatMessage[], more: ChatMessage[]): ChatMessage[] {
  const known = new Set(old.map((m) => m.id));
  const fresh = more.filter((m) => !known.has(m.id) && known.add(m.id));
  return fresh.length ? [...old, ...fresh].sort((a, b) => a.id - b.id).slice(-MESSAGES_KEPT) : old;
}

function tidy(code: string): string {
  return code.trim().toUpperCase();
}

/** Works on plain http too, unlike crypto.randomUUID. */
function randomId(): string {
  return Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) => b.toString(16).padStart(2, '0')).join('');
}

// ---- the page's session

let session: PartySession | null = null;

/** In the browser only. It ticks by itself, so that it lives on between pages. */
export function getSession(): PartySession {
  if (session) return session;
  const s = new PartySession({
    io: () => connect({ transports: ['websocket', 'polling'], auth: { protocol: PROTOCOL }, reconnectionDelay: 300, reconnectionDelayMax: 3000, timeout: 5000 }),
    storage: {
      getItem: (key) => sessionStorage.getItem(key),
      setItem: (key, value) => sessionStorage.setItem(key, value),
      removeItem: (key) => sessionStorage.removeItem(key),
    },
    mono: () => performance.now(),
    wall: () => Date.now(),
    onWake: (wake) => {
      if (typeof document !== 'undefined') {
        document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') wake(); });
      }
      if (typeof window !== 'undefined') window.addEventListener('online', wake);
    },
  });
  if (typeof window !== 'undefined') setInterval(() => s.tick(), TICK);
  return (session = s);
}
