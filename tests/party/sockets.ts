// Parties on real sockets: a server with a clock that can be moved on, and clients that remember what they heard.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { Server } from 'socket.io';
import { io as connect, type Socket } from 'socket.io-client';
import { attachParty, type Ack, type ChatMessage } from '../../lib/party/server';
import { attachVoice } from '../../lib/party/voice';
import { MESSAGE_MAX, PING_INTERVAL, PING_TIMEOUT, PROTOCOL, type PublicMember, type Report, type Timeline } from '../../lib/party/protocol';

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
export const FILM = 7;

export interface Snapshot { timelines: Timeline[]; members: PublicMember[]; isHost: boolean; status: string; requests: { requestId: string; name: string }[] }
export interface SeatAck extends Ack { code: string; token: string; memberId: string; snapshot: Snapshot; messages: ChatMessage[] }

/** What most events carry something of. */
export interface Told { requestId: string; name: string; code: string; reason: string; text: string }

export async function startServer(o: { durationOf?(id: number, room: string): number; mediaExists?(id: number): boolean; port?: number } = {}) {
  let ahead = 0;
  const http = createServer();
  const io = new Server(http, { pingInterval: PING_INTERVAL, pingTimeout: PING_TIMEOUT, maxHttpBufferSize: MESSAGE_MAX, transports: ['websocket', 'polling'] });
  const party = attachParty(io, {
    durationOf: o.durationOf ?? (() => 1000),
    mediaExists: o.mediaExists ?? ((id) => id < 100),
    now: () => Date.now() + ahead,
  });
  attachVoice(io, party);
  await new Promise<void>((r) => { http.listen(o.port ?? 0, '127.0.0.1', r); });
  const { port } = http.address() as AddressInfo;
  const clients: Client[] = [];
  const own = `http://127.0.0.1:${port}`;
  return {
    io, party, port, origin: own,
    now: () => Date.now() + ahead,
    /** Moves the server's clock. What time causes follows within a tick. */
    async skip(ms: number, wait = 320) { ahead += ms; await sleep(wait); },
    async client(origin = own, options: object = {}): Promise<Client> {
      const c = new Client(origin, options);
      clients.push(c);
      await c.connected();
      return c;
    },
    async close() {
      for (const c of clients) c.socket.disconnect();
      party.close();
      await io.close();
    },
  };
}
export type S = Awaited<ReturnType<typeof startServer>>;

export class Client {
  readonly socket: Socket;
  readonly events: { event: string; data: unknown; at: number }[] = [];
  code = '';
  token = '';
  memberId = '';

  constructor(origin: string, options: object) {
    this.socket = connect(origin, { auth: { protocol: PROTOCOL }, reconnection: false, forceNew: true, transports: ['websocket'], ...options });
    this.socket.onAny((event, data) => this.events.push({ event, data, at: Date.now() }));
  }

  async connected(): Promise<void> {
    if (!this.socket.connected) await new Promise<void>((resolve, reject) => { this.socket.once('connect', resolve); this.socket.once('connect_error', reject); });
  }

  ask(event: string, ...args: unknown[]): Promise<Ack> {
    return this.socket.timeout(4000).emitWithAck(event, ...args);
  }

  private took(a: Ack): SeatAck {
    if (a.ok) Object.assign(this, { code: a.code, token: a.token, memberId: a.memberId });
    return a as SeatAck;
  }

  async create(o: object = {}): Promise<SeatAck> { return this.took(await this.ask('party:create', { mediaId: FILM, name: 'Host', startPosition: 0, ...o })); }
  async join(code: string, name = 'Guest', joinId?: string): Promise<SeatAck> { return this.took(await this.ask('party:join', { code, name, joinId })); }
  async resume(code: string, token: string): Promise<SeatAck> { return this.took(await this.ask('party:resume', { code, token })); }
  command(command: unknown, commandId = `c${Math.random()}`): Promise<Ack> { return this.ask('party:command', { commandId, command }); }

  got<T = Told>(event: string): T[] { return this.events.filter((e) => e.event === event).map((e) => e.data as T); }
  last<T = Told>(event: string): T | undefined { return this.got<T>(event).at(-1); }
  timeline(): Timeline { return this.last<Timeline>('party:timeline')!; }
  members(): PublicMember[] { return this.last<{ members: PublicMember[] }>('party:members')!.members; }

  async until<T>(what: () => T | undefined | null | false, ms = 3000): Promise<T> {
    for (const end = Date.now() + ms; ;) {
      const v = what();
      if (v) return v;
      if (Date.now() > end) throw new Error(`not within ${ms} ms: ${what}`);
      await sleep(10);
    }
  }

  async receive<T = Told>(event: string, ms?: number): Promise<T> {
    return (await this.until(() => this.events.find((e) => e.event === event), ms)).data as T;
  }

  report(o: Partial<Report> = {}): void {
    const t = this.timeline();
    this.socket.emit('party:report', {
      rev: t?.rev ?? 1, mediaId: t?.mediaId ?? FILM, position: t?.position ?? 0, buffered: 10, stalled: false, loaded: true,
      hidden: false, blocked: false, ended: false, cannotPlay: false, rtt: 20, ...o,
    });
  }
}

type Run = (s: S) => Promise<void>;
export const on = (name: string, run: Run, o: Parameters<typeof startServer>[0] & { timeout?: number } = {}) =>
  test(name, { timeout: o.timeout ?? 15_000 }, async () => {
    const s = await startServer(o);
    try { await run(s); } finally { await s.close(); }
  });

/** A host, guests, and whether it was started. */
export async function party(s: S, { guests = 1, started = false } = {}) {
  const host = await s.client();
  const { code } = await host.create();
  const others: Client[] = [];
  for (let i = 0; i < guests; i++) {
    const g = await s.client();
    await g.join(code, `Guest ${i}`);
    others.push(g);
  }
  if (started) {
    assert.deepEqual(await host.ask('party:start'), { ok: true });
    for (const c of [host, ...others]) await c.receive('party:started');
  }
  return { host, code, guest: others[0], guests: others };
}
