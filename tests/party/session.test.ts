// The browser session against a real server: what survives drops, refreshes, sleep and restarts, and what is
// never sent too early, twice, or for too long.
import test, { describe } from 'node:test';
import assert from 'node:assert/strict';
import { io as connect, type Socket } from 'socket.io-client';
import { PartySession, getSession, type Ack, type SessionOptions, type SessionState } from '../../lib/party/session';
import { PROTOCOL, type Command } from '../../lib/party/protocol';
import { FILM, on as onServer, party, sleep, startServer, type Client, type S } from './sockets';

const NEVER = 2 ** 31 - 1;
const KEY = 'vidlock_party';
type Reply = (ack: Ack) => void;
interface Packet { sid: string; event: string; payload: Record<string, unknown>; at: number; reply: Reply }
/** Null: the server never gets it. A function: in place of the server's own answer, or called with it. */
type Tamper = (p: Packet) => 'drop' | 'swallow' | Ack | undefined | ((real: Ack, reply: Reply) => void);

/** Everything that reaches the server, in order, and a hand in what becomes of it. */
function watch(s: S) {
  const log: Packet[] = [];
  const w = {
    log,
    tamper: (() => undefined) as Tamper,
    of: (event: string, sid?: string) => log.filter((p) => p.event === event && (!sid || p.sid === sid)),
    /** In order of arrival. */
    sids: () => [...new Set(log.map((p) => p.sid))],
  };
  s.io.on('connection', (socket) => {
    socket.use((args, next) => {
      const last = args.length - 1;
      const real: Reply = typeof args[last] === 'function' ? args[last] : () => {};
      const payload = args[1] && typeof args[1] === 'object' ? args[1] : {};
      const p: Packet = { sid: socket.id, event: args[0], payload, at: performance.now(), reply: real };
      log.push(p);
      const t = w.tamper(p);
      if (t === 'drop') return;
      if (t === 'swallow') args[last] = () => {};
      else if (typeof t === 'function') args[last] = (ack: Ack) => t(ack, real);
      else if (t) { real(t); return; }
      next();
    });
  });
  return w;
}

class Page {
  mono = 0;
  wall = 0;
  readonly store: Map<string, string>;
  readonly session: PartySession;
  readonly timer: ReturnType<typeof setInterval>;
  readonly states: SessionState[] = [];
  readonly pauses: boolean[] = [];
  wake: () => void = () => {};
  socket!: Socket;

  constructor(origin: string, o: { store?: Map<string, string>; io?: object; storage?: SessionOptions['storage']; tick?: number } = {}) {
    this.store = o.store ?? new Map();
    const { store } = this;
    this.session = new PartySession({
      io: () => (this.socket = connect(origin, {
        auth: { protocol: PROTOCOL }, transports: ['websocket', 'polling'], reconnectionDelay: 300, reconnectionDelayMax: 3000, forceNew: true, ...o.io,
      })),
      storage: o.storage ?? { getItem: (k) => store.get(k) ?? null, setItem: (k, v) => { store.set(k, v); }, removeItem: (k) => { store.delete(k); } },
      mono: () => performance.now() + this.mono,
      wall: () => Date.now() + this.wall,
      onWake: (fn) => { this.wake = fn; },
    });
    this.session.subscribe(() => { this.states.push(this.session.getState()); this.pauses.push(this.session.mustPause()); });
    this.timer = setInterval(() => this.session.tick(), o.tick ?? 100);
  }

  get state(): SessionState { return this.session.getState(); }
  get room() { return this.state.room; }
  get sid() { return this.socket.id; }
  saved(): { code: string; token: string } | null { const v = this.store.get(KEY); return v ? JSON.parse(v) : null; }

  /** Time passes on this page, with its ticks. */
  async pass(ms: number, each = 250): Promise<void> {
    for (let left = ms; left > 0; left -= each) {
      this.mono += Math.min(each, left);
      this.wall += Math.min(each, left);
      this.session.tick();
      if (left % 1000 === 0) await sleep(1);
    }
    await sleep(1);
  }

  async until<T>(what: () => T | undefined | null | false, ms = 4000): Promise<T> {
    for (const end = Date.now() + ms; ;) {
      const v = what();
      if (v) return v;
      if (Date.now() > end) throw new Error(`not within ${ms} ms: ${what}\n${JSON.stringify(this.state)}`);
      await sleep(5);
    }
  }

  online() { return this.until(() => this.state.connection === 'online' && this.state.room); }
  close() { clearInterval(this.timer); this.socket?.disconnect(); this.socket?.io.engine?.close(); }
}

interface T { s: S; w: ReturnType<typeof watch>; page(o?: ConstructorParameters<typeof Page>[1] & { origin?: string }): Page; drop(p: Page): Promise<void> }

const on = (name: string, run: (t: T) => Promise<void>, o: Parameters<typeof onServer>[2] = {}) => onServer(name, async (s) => {
  const pages: Page[] = [];
  try {
    await run({
      s, w: watch(s),
      page({ origin = s.origin, ...rest } = {}) { const p = new Page(origin, rest); pages.push(p); return p; },
      /** The connection breaks, and both ends notice. */
      async drop(p) {
        const before = p.sid;
        s.io.sockets.sockets.get(before!)!.conn.close();
        await p.until(() => p.sid && p.sid !== before);
      },
    });
  } finally { for (const p of pages) p.close(); }
}, o);

/** A page that hosts a started party. */
async function hosting(t: T, o: Parameters<T['page']>[0] = {}): Promise<Page> {
  const p = t.page(o);
  assert.equal((await p.session.create(FILM, 'Host', 0)).ok, true);
  p.session.start();
  await p.until(() => p.room?.status === 'started');
  return p;
}

async function proxied(s: S, run: (proxy: { origin: string; set(o: object): void; dropAll(): void }) => Promise<void>) {
  const { startProxy } = await import('./rig/proxy.mjs' as string);
  const proxy = await startProxy(s.port);
  try { await run(proxy); } finally { await proxy.close(); }
}

const report = (o: object = {}) => ({ rev: 1, mediaId: FILM, position: 0, buffered: 10, stalled: false, loaded: true, hidden: false, blocked: false, ended: false, cannotPlay: false, ...o });
const commands = (t: T, sid?: string) => t.w.of('party:command', sid).map((p) => p.payload as { commandId: string; command: Command & { to?: number } });
const types = (t: T, sid?: string) => commands(t, sid).map(({ command: c }) => (c.type === 'seek' ? `seek ${c.to}` : c.type));

describe('party session', { concurrency: 8 }, () => {
  // ---- seats

  on('create: a seat, a clock, a stored token', async (t) => {
    const p = t.page();
    assert.equal(p.session.mustPause(), true, 'no seat yet');
    assert.deepEqual([p.state.connection, p.state.room, p.state.timeline], ['connecting', null, null]);
    const ack = await p.session.create(FILM, 'Host', 12);
    assert.equal(ack.ok, true);
    assert.deepEqual(p.room, { code: ack.code, memberId: ack.memberId, mediaId: FILM, isHost: true, status: 'waiting' });
    assert.deepEqual([p.saved()!.code, p.saved()!.token], [ack.code, ack.token]);
    assert.equal(p.state.timeline, p.session.queue.latest());
    assert.equal(p.state.timeline!.position, 12);
    assert.equal(p.session.mustPause(), false);
    await p.until(() => p.session.serverNow() !== null);
    assert.ok(Math.abs(p.session.serverNow()! - t.s.now()) < 50);
    assert.match(t.w.of('party:create')[0].payload.createId as string, /^[0-9a-f]{32}$/);
    p.session.start();
    await p.until(() => p.room!.status === 'started' && p.state.timeline!.intent);
    assert.equal(t.w.of('party:create').length, 1);
  });

  on('join, members, chat, and a refresh gets the same seat', async (t) => {
    const { host, code } = await party(t.s, { guests: 0 });
    const p = t.page();
    const ack = await p.session.join(` ${code.toLowerCase()} `, 'Ann');
    assert.equal(ack.ok, true);
    assert.deepEqual(p.state.members.map((m) => m.name), ['Host', 'Ann']);
    assert.equal(await p.session.chat('hello'), true);
    await p.until(() => p.state.messages.some((m) => m.text === 'hello'));
    await host.receive('party:message');
    p.close();
    const q = t.page({ store: p.store });
    const again = await q.session.resume(code.toLowerCase());
    assert.deepEqual([again.ok, again.memberId], [true, ack.memberId]);
    assert.equal(q.room!.memberId, ack.memberId);
    assert.equal(q.state.messages.filter((m) => m.text === 'hello').length, 1);
    assert.equal((await q.session.resume(code)).ok, true, 'again, from another page component');
    assert.equal(t.w.of('party:resume').length, 1);
    assert.equal(host.members().length, 2);
  });

  on('resume without a token of that party asks nobody', async (t) => {
    const p = t.page();
    assert.deepEqual(await p.session.resume('ABCDEF'), { ok: false, error: 'noSeat' });
    for (const bad of ['{', '5', 'null', '{"code":"ABCDEF"}', '{"code":"ABCDEF","token":5}']) {
      p.store.set(KEY, bad);
      assert.equal((await p.session.resume('ABCDEF')).error, 'noSeat');
    }
    p.store.set(KEY, JSON.stringify({ code: 'OTHERS', token: 'x' }));
    assert.equal((await p.session.resume('ABCDEF')).error, 'noSeat');
    assert.equal(t.w.of('party:resume').length, 0);
    assert.equal(p.state.ended, null);
    assert.ok(p.saved(), 'the other stays');
  });

  on('storage that throws breaks nothing', async (t) => {
    const no = () => { throw new Error('denied'); };
    const p = t.page({ storage: { getItem: no, setItem: no, removeItem: no } });
    assert.equal((await p.session.resume('ABCDEF')).error, 'noSeat');
    assert.equal((await p.session.create(FILM, 'Host', 0)).ok, true);
    await t.drop(p);
    await p.online();
    p.session.leave();
    assert.equal(p.room, null);
    await p.until(() => t.s.party.rooms.size === 0 || t.w.of('party:leave').length === 1);
  });

  on('info and list, also before there is a connection', async (t) => {
    const { code } = await party(t.s, { guests: 0 });
    const p = t.page();
    const [info, list] = await Promise.all([p.session.info(code), p.session.list()]);
    assert.deepEqual([info.ok, info.hostName, (list.rooms as unknown[]).length], [true, 'Host', 1]);
    assert.equal((await p.session.info('QQQQQQ')).error, 'noRoom');
    assert.deepEqual([p.state.connection, p.session.mustPause()], ['online', true]);
  });

  // ---- nothing before the seat is confirmed

  on('after a reconnect nothing precedes party:resume, and what was meant meanwhile follows', async (t) => {
    const p = await hosting(t);
    await p.until(() => t.w.of('party:ping').length >= 8);
    const first = p.sid;
    let mid = -1;
    const chats: Promise<boolean>[] = [];
    p.socket.once('disconnect', () => {
      p.session.command({ type: 'pause' });
      p.session.report(report());
      chats.push(p.session.chat('lost'));
      p.session.start();
      void p.session.list().then(() => { mid = 1; });
      p.session.approve('x'); p.session.decline('x'); p.session.handOver('x');
    });
    p.socket.on('connect', () => { p.session.command({ type: 'seek', to: 50 }); p.session.report(report()); chats.push(p.session.chat('early')); });
    await t.drop(p);
    await p.online();
    await p.until(() => p.state.timeline?.position === 50 && !p.state.timeline.playing && mid === 1);
    const log = t.w.log.filter((x) => x.sid === p.sid);
    assert.notEqual(p.sid, first);
    assert.equal(log[0].event, 'party:resume');
    assert.ok((await Promise.all(chats)).every((x) => !x));
    const answered = log.findIndex((x) => x.event === 'party:command');
    assert.ok(answered > 0);
    assert.deepEqual(types(t, p.sid), ['pause', 'seek 50']);
    for (const e of ['party:report', 'party:chat', 'party:approve', 'party:decline', 'party:handOver']) assert.equal(t.w.of(e, p.sid).length, 0, e);
  });

  on('until resume is answered nothing but resume, pings and questions about parties', async (t) => {
    const p = await hosting(t);
    let answer = () => {};
    t.w.tamper = (x) => (x.event === 'party:resume' ? (real, reply) => { answer = () => reply(real); } : undefined);
    await t.drop(p);
    await p.until(() => t.w.of('party:resume').length === 1);
    p.session.command({ type: 'pause' });
    p.session.report(report());
    assert.equal(await p.session.chat('x'), false);
    p.session.start();
    await sleep(700);
    assert.deepEqual([...new Set(t.w.log.filter((x) => x.sid === p.sid).map((x) => x.event))], ['party:resume', 'party:ping']);
    assert.equal(p.state.connection, 'connecting');
    answer();
    await p.until(() => types(t, p.sid).includes('pause'));
    await p.online();
  });

  on('what Socket.IO kept back because the ping was late does not come before resume either', async (t) => {
    const p = await hosting(t);
    await p.until(() => t.w.of('party:ping').length >= 8);
    const first = p.sid;
    (p.socket.io.engine as unknown as { _pingTimeoutTime: number })._pingTimeoutTime = 1; // as after sleep
    p.session.command({ type: 'pause' });
    p.session.report(report());
    const chat = p.session.chat('x');
    p.socket.emit('party:chat', { text: 'by somebody else' });
    assert.equal(await chat, false, 'and it is not said to be sent');
    await p.until(() => p.sid && p.sid !== first);
    await p.until(() => p.state.timeline && !p.state.timeline.intent);
    assert.equal(t.w.log.find((x) => x.sid === p.sid)!.event, 'party:resume');
    assert.equal(t.w.of('party:chat').length, 0);
  });

  on('reports: with the round trip, volatile, and only with a seat', async (t) => {
    const p = t.page();
    await p.session.list();
    p.session.report(report());
    await sleep(50);
    assert.equal(t.w.of('party:report').length, 0);
    await p.session.create(FILM, 'Host', 0);
    await p.until(() => t.w.of('party:ping').length >= 8);
    p.session.report(report({ position: 3 }));
    await p.until(() => t.w.of('party:report').length === 1);
    const sent = t.w.of('party:report')[0].payload as { rtt: number; position: number };
    assert.ok(sent.rtt > 0 && sent.rtt < 100 && sent.position === 3);
    const { transport } = p.socket.io.engine;
    transport.writable = false;
    p.session.report(report());
    transport.writable = true;
    void p.session.chat('takes along what was kept');
    await p.until(() => t.w.of('party:chat').length === 1);
    await sleep(50);
    assert.equal(t.w.of('party:report').length, 1, 'dropped, not kept');
  });

  // ---- commands

  on('commands made offline: in order, the newest seek only, none over 10 s old', async (t) => {
    await proxied(t.s, async (proxy) => {
      const p = await hosting(t, { origin: proxy.origin });
      const before = p.sid;
      proxy.set({ blackhole: true });
      proxy.dropAll();
      await p.until(() => p.state.connection === 'offline');
      p.session.command({ type: 'media', mediaId: 9 });
      p.session.command({ type: 'seek', to: 1 });
      await p.pass(9000);
      p.session.command({ type: 'seek', to: 10 });
      p.session.command({ type: 'pause' });
      p.session.command({ type: 'seek', to: 20 });
      await p.pass(1250);
      proxy.set({ blackhole: false });
      await p.until(() => p.sid && p.sid !== before, 8000);
      await p.until(() => types(t, p.sid).length >= 2);
      await sleep(400);
      assert.deepEqual(types(t, p.sid), ['pause', 'seek 20']);
      assert.deepEqual([p.state.timeline!.mediaId, p.state.timeline!.position], [FILM, 20]);
    });
  }, { timeout: 25_000 });

  on('a command whose answer was lost is sent again with its id, once the seat is confirmed', async (t) => {
    const p = await hosting(t);
    const rev = p.state.timeline!.rev;
    t.w.tamper = (x) => (x.event === 'party:command' ? 'swallow' : undefined);
    p.session.command({ type: 'pause' });
    await p.until(() => commands(t).length === 1);
    await sleep(100);
    assert.ok(p.state.timeline!.rev > rev, 'it was done');
    const after = p.state.timeline!.rev;
    t.w.tamper = () => undefined;
    await t.drop(p);
    await p.online();
    await p.until(() => commands(t).length === 2);
    const [a, b] = commands(t);
    assert.equal(a.commandId, b.commandId);
    assert.ok(a.commandId.length >= 16);
    await sleep(200);
    assert.equal(p.state.timeline!.rev, after, 'and not done again');
    p.session.command({ type: 'play' });
    await p.until(() => commands(t).length === 3);
    assert.notEqual(commands(t)[2].commandId, a.commandId);
  });

  on('a seek whose answer was lost gives way to a newer one', async (t) => {
    const p = await hosting(t);
    t.w.tamper = (x) => (x.event === 'party:command' ? 'drop' : undefined);
    p.session.command({ type: 'seek', to: 1 });
    await p.until(() => commands(t).length === 1);
    p.session.command({ type: 'seek', to: 2 });
    t.w.tamper = () => undefined;
    await t.drop(p);
    await p.until(() => p.state.timeline!.position === 2);
    await sleep(400);
    assert.deepEqual(types(t), ['seek 1', 'seek 2']);
  });

  on('one command in flight', async (t) => {
    const p = await hosting(t);
    const held: (() => void)[] = [];
    t.w.tamper = (x) => (x.event === 'party:command' ? (real, reply) => { held.push(() => reply(real)); } : undefined);
    for (const c of [{ type: 'pause' }, { type: 'play' }, { type: 'seek', to: 5 }, { type: 'seek', to: 6 }, { type: 'seek', to: 7 }] as Command[]) p.session.command(c);
    for (let n = 1; n <= 3; n++) {
      await p.until(() => held.length === n);
      await sleep(150);
      assert.equal(commands(t).length, n);
      held[n - 1]();
    }
    await sleep(300);
    assert.deepEqual(types(t), ['pause', 'play', 'seek 7']);
  });

  on('busy: again with the same id after 300 ms; of seeks only the newest', async (t) => {
    const p = await hosting(t);
    let busy = 2;
    t.w.tamper = (x) => (x.event === 'party:command' && busy-- > 0 ? { ok: false, error: 'busy' } : undefined);
    p.session.command({ type: 'pause' });
    await p.until(() => p.state.timeline && !p.state.timeline.intent);
    const sent = t.w.of('party:command');
    assert.equal(sent.length, 3);
    assert.equal(new Set(commands(t).map((c) => c.commandId)).size, 1);
    for (const i of [1, 2]) { const gap = sent[i].at - sent[i - 1].at; assert.ok(gap > 285 && gap < 700, `${gap}`); }
    busy = 1;
    p.session.command({ type: 'seek', to: 5 });
    await p.until(() => commands(t).length === 4);
    await sleep(50);
    p.session.command({ type: 'seek', to: 6 });
    await p.until(() => p.state.timeline!.position === 6);
    await sleep(700);
    assert.deepEqual(types(t).slice(3), ['seek 5', 'seek 6']);
  });

  on('a refused command is not sent again and does not hold up the next', async (t) => {
    const p = await hosting(t);
    t.w.tamper = (x) => (x.event === 'party:command' && x.payload.command && (x.payload.command as Command).type === 'media' ? { ok: false, error: 'noMedia' } : undefined);
    p.session.command({ type: 'media', mediaId: 200 });
    p.session.command({ type: 'pause' });
    await p.until(() => p.state.timeline && !p.state.timeline.intent);
    await sleep(500);
    assert.deepEqual(types(t), ['media', 'pause']);
  });

  on('busy for over 10 s: given up', async (t) => {
    const p = await hosting(t);
    t.w.tamper = (x) => (x.event === 'party:command' ? { ok: false, error: 'busy' } : undefined);
    p.session.command({ type: 'media', mediaId: 9 });
    await p.until(() => commands(t).length >= 2);
    p.mono += 10_100; p.wall += 10_100;
    const n = commands(t).length;
    await sleep(800);
    assert.ok(commands(t).length <= n + 1, 'at most one that was under way');
  });

  on('20 seeks in 500 ms are at most 3, and the last is one of them', async (t) => {
    const p = await hosting(t);
    const began = performance.now();
    for (let i = 1; i <= 20; i++) { p.session.command({ type: 'seek', to: i }); await sleep(24); }
    // 20 sleeps of 24 ms take 500 ms or a little more: one seek per 250 ms from the first, then the last one, makes 3 then,
    // and one more for each further 250 ms they really took.
    const span = performance.now() - began - 24;
    await p.until(() => p.state.timeline!.position === 20);
    await sleep(400);
    const all = types(t);
    const sent = t.w.of('party:command').map((x) => x.at);
    assert.ok(all.length >= 2 && all.length <= 2 + Math.floor(span / 250), `${all.join()} in ${Math.round(span)} ms`);
    for (const [i, at] of sent.slice(1).entries()) assert.ok(at - sent[i] >= 245, `${at - sent[i]} ms apart`); // a few ms of the socket
    assert.equal(all[0], 'seek 1', 'the first at once');
    assert.equal(all.at(-1), 'seek 20');
    p.session.command({ type: 'seek', to: 100 });
    p.session.command({ type: 'seek', to: 101 });
    const at = performance.now();
    p.session.command({ type: 'pause' });
    await p.until(() => types(t).includes('pause'));
    assert.ok(performance.now() - at < 150, 'a pause does not wait for that');
    assert.deepEqual(types(t).slice(all.length), ['seek 100', 'seek 101', 'pause']);
  });

  on('start is made up for after a drop', async (t) => {
    const p = t.page();
    await p.session.create(FILM, 'Host', 0);
    t.w.tamper = (x) => (x.event === 'party:start' ? 'drop' : undefined);
    p.session.start();
    await p.until(() => t.w.of('party:start').length === 1);
    t.w.tamper = () => undefined;
    await t.drop(p);
    await p.until(() => p.room?.status === 'started');
  });

  on('commands of a seat that was given up do not go to the next', async (t) => {
    const p = await hosting(t);
    t.w.tamper = (x) => (x.event === 'party:command' ? 'drop' : undefined);
    p.session.command({ type: 'pause' });
    p.session.command({ type: 'seek', to: 9 });
    await p.until(() => commands(t).length === 1);
    p.session.leave();
    t.w.tamper = () => undefined;
    assert.equal((await p.session.create(FILM, 'Host', 0)).ok, true);
    p.session.start();
    await p.until(() => p.room?.status === 'started');
    p.session.command({ type: 'seek', to: 33 });
    await p.until(() => p.state.timeline!.position === 33);
    assert.deepEqual(types(t), ['pause', 'seek 33']);
  });

  // ---- silence and drops

  for (const transports of [['websocket', 'polling'], ['polling']]) {
    on(`a blackhole over ${transports[0]}: offline at 5 s, must pause at 15 s, back in sync afterwards`, async (t) => {
      await proxied(t.s, async (proxy) => {
        const p = await hosting(t, { origin: proxy.origin, io: { transports }, tick: NEVER });
        const before = p.sid;
        await p.until(() => p.session.serverNow() !== null);
        proxy.set({ blackhole: true });
        void p.session.chat('a message that is stuck');
        const heard = p.states.length;
        await p.pass(4500);
        assert.deepEqual([p.state.connection, p.sid, p.session.mustPause()], ['online', before, false]);
        await p.pass(1000);
        await p.until(() => p.state.connection === 'offline');
        assert.ok(p.states.length > heard);
        assert.equal(p.session.mustPause(), false, 'it coasts');
        assert.ok(p.session.serverNow() !== null, 'on the clock it has');
        await p.until(() => { p.session.tick(); return p.socket.id !== before; });
        await p.pass(9250);
        assert.equal(p.session.mustPause(), false);
        await p.pass(1000);
        assert.equal(p.session.mustPause(), true);
        proxy.set({ blackhole: false });
        await p.until(() => { p.session.tick(); return p.state.connection === 'online'; }, 8000);
        assert.equal(p.session.mustPause(), false);
        await p.until(() => p.session.serverNow() !== null);
        assert.ok(Math.abs(p.session.serverNow()! - t.s.now()) < 100);
        assert.equal(t.w.log.find((x) => x.sid === p.sid)!.event, 'party:resume');
        assert.ok(p.state.timeline!.playing);
        await p.until(() => p.state.members.every((m) => m.socketId === p.sid));
      });
    }, { timeout: 25_000 });
  }

  on('ticks a minute apart, as in a hidden tab, still notice', async (t) => {
    await proxied(t.s, async (proxy) => {
      const p = await hosting(t, { origin: proxy.origin, tick: NEVER });
      p.session.tick();
      proxy.set({ blackhole: true });
      await p.pass(60_000, 60_000);
      assert.equal(p.state.connection, 'online', 'what has arrived since comes first');
      await p.pass(60_000, 60_000);
      await p.until(() => p.state.connection === 'offline');
      assert.equal(p.session.mustPause(), true, 'for two minutes nobody was heard');
    });
  });

  on('timelines keep it online', async (t) => {
    const p = await hosting(t);
    const before = p.sid;
    for (let i = 0; i < 4; i++) { await p.pass(2500); await sleep(2100); }
    assert.deepEqual([p.sid, p.state.connection], [before, 'online']);
  });

  on('without a seat, or knocking, silence closes nothing', async (t) => {
    const { host, code } = await party(t.s, { guests: 0, started: true });
    const p = t.page();
    await p.session.info(code);
    const before = p.sid;
    await p.pass(120_000);
    assert.deepEqual([p.sid, p.state.connection], [before, 'online']);
    assert.equal((await p.session.join(code, 'Ann')).error, 'pending');
    await p.pass(25_000);
    assert.deepEqual([p.sid, p.state.pending], [before, true]);
    assert.equal(t.w.of('party:join').length, 1);
    await host.ask('party:approve', { requestId: (await host.receive('party:joinRequested')).requestId });
    await p.online();
    await p.pass(4500);
    assert.equal(p.sid, before, 'the 5 s start with the seat');
  });

  on('after a reconnect the 5 s start at the reply; a resume without one is tried again', async (t) => {
    const p = await hosting(t, { tick: NEVER });
    t.w.tamper = (x) => (x.event === 'party:resume' ? 'swallow' : undefined);
    await t.drop(p);
    const second = p.sid;
    await p.until(() => t.w.of('party:resume').length === 1);
    await p.pass(7500);
    assert.equal(p.sid, second, 'not yet');
    t.w.tamper = () => undefined;
    await p.pass(1000);
    await p.until(() => p.sid && p.sid !== second);
    await p.online();
    await p.pass(4000);
    assert.equal(p.state.connection, 'online');
    assert.equal(t.w.of('party:resume').length, 2);
  });

  on('must pause after 10 s without a confirmed seat, also by the wall clock alone, and until the reply', async (t) => {
    const p = await hosting(t, { tick: NEVER });
    let answer = () => {};
    t.w.tamper = (x) => (x.event === 'party:resume' ? (real, reply) => { answer = () => reply(real); } : undefined);
    await t.drop(p);
    await p.until(() => t.w.of('party:resume').length === 1);
    assert.equal(p.session.mustPause(), false);
    p.wall += 10_500; // the rest of the machine slept
    assert.equal(p.session.mustPause(), true);
    p.wall -= 10_500;
    p.mono += 5000;
    assert.equal(p.session.mustPause(), false);
    p.mono += 5500;
    assert.equal(p.session.mustPause(), true);
    answer();
    await p.online();
    assert.equal(p.session.mustPause(), false);
  });

  on('a server that closes the connection politely is connected to again', async (t) => {
    const p = await hosting(t);
    const before = p.sid;
    t.s.io.sockets.sockets.get(before!)!.disconnect(true);
    await p.until(() => p.state.connection === 'offline');
    await p.until(() => p.sid && p.sid !== before);
    await p.online();
  });

  // ---- the end of things

  on('11 min offline: the seat is gone, and it never plays in between', async (t) => {
    const { host, guest, code } = await party(t.s, { started: true });
    void guest;
    const p = t.page();
    void p.session.join(code, 'Ann');
    await host.ask('party:approve', { requestId: (await host.receive('party:joinRequested')).requestId });
    await p.online();
    const { generation } = p.session.queue;
    await proxied(t.s, async () => {
      p.socket.io.reconnectionDelay(1500).reconnectionDelayMax(1500);
      p.socket.io.engine.close();
      await p.until(() => p.state.connection === 'offline');
      for (let i = 0; i < 11; i++) await t.s.skip(60_000, 30);
      await t.s.skip(1000);
      p.mono += 661_000; p.wall += 661_000;
      p.session.tick();
      p.pauses.length = 0;
      assert.equal(p.session.mustPause(), true);
      for (const end = Date.now() + 5000; p.state.ended === null && Date.now() < end; await sleep(2)) assert.equal(p.session.mustPause(), true);
    });
    assert.deepEqual([p.state.ended, p.room, p.state.timeline, p.saved()], ['noSeat', null, null, null]);
    assert.ok(p.pauses.every(Boolean));
    assert.ok(p.session.queue.generation > generation);
    void p.session.join(code, 'Ann');
    await p.until(() => p.state.pending);
    assert.equal(p.state.ended, null, 'it may join again');
  });

  on('the server was restarted: the party is over', async (t) => {
    const p = await hosting(t);
    const { port } = t.s;
    await t.s.close();
    await p.until(() => p.state.connection === 'offline');
    const next = await startServer({ port });
    try {
      const w = watch(next);
      await p.until(() => p.state.ended, 8000);
      assert.deepEqual([p.state.ended, p.room, p.saved(), p.session.mustPause()], ['ended', null, null, true]);
      await p.pass(20_000);
      await sleep(300);
      assert.equal(w.of('party:resume').length, 1);
      assert.equal((await p.session.create(FILM, 'Host', 0)).ok, true, 'and another can be had');
      assert.equal(p.state.ended, null);
    } finally { p.close(); await next.close(); }
  }, { timeout: 20_000 });

  on('no state in between: in the party, or out of it with the reason', async (t) => {
    const { host, code } = await party(t.s, { guests: 0, started: true });
    const p = await hosting(t);
    const { requestId } = await p.session.join(code, 'Ann');
    await host.ask('party:approve', { requestId });
    await p.online();
    const { code: lobby } = await party(t.s, { guests: 0 });
    await p.session.join(lobby, 'Ann');
    t.s.io.emit('party:ended', { code: lobby, reason: 'empty' });
    await p.until(() => p.state.ended);
    const kinds = p.states.map((x) => [x.room?.code === undefined ? '' : 'room', x.pending ? 'pending' : '', x.ended ?? ''].join('') || 'nothing');
    const changes = kinds.filter((k, i) => k !== kinds[i - 1]);
    assert.deepEqual(changes, ['nothing', 'room', 'pending', 'room', 'ended']);
  });

  on('a party that ends', async (t) => {
    const p = t.page();
    const ack = await p.session.create(FILM, 'Host', 0);
    t.s.io.emit('party:ended', { code: 'OTHERS', reason: 'empty' });
    t.s.io.emit('party:started', { code: 'OTHERS' });
    t.s.io.emit('party:replaced', { code: 'OTHERS' });
    await sleep(100);
    assert.deepEqual([p.state.ended, p.room?.status], [null, 'waiting'], 'not this one');
    t.s.io.emit('party:ended', { code: ack.code, reason: 'empty' });
    await p.until(() => p.state.ended === 'ended');
    assert.deepEqual([p.room, p.saved(), p.state.members], [null, null, []]);
  });

  on('replaced: no reconnection, the token stays for whoever uses this storage, and the seat can be had back', async (t) => {
    const { host, code } = await party(t.s, { guests: 0 });
    const p = t.page();
    await p.session.join(code, 'Ann');
    const q = t.page({ store: p.store });
    assert.equal((await q.session.resume(code)).ok, true);
    await p.until(() => p.state.ended === 'replaced');
    assert.equal(p.socket.connected, false);
    assert.deepEqual([p.room, p.session.mustPause(), p.state.connection], [null, true, 'offline']);
    assert.ok(p.saved());
    const seen = t.w.sids().length;
    await p.pass(30_000);
    await sleep(1500);
    assert.equal(p.socket.connected, false);
    assert.equal(t.w.sids().length, seen);
    assert.equal((await q.session.resume(code)).ok, true);
    assert.equal(host.members().length, 2);
    assert.equal((await p.session.resume(code)).ok, true, 'asked for, it comes back');
    await q.until(() => q.state.ended === 'replaced');
    assert.equal(p.state.ended, null);
  });

  on('an old page is told to update, and keeps its token for afterwards', async (t) => {
    const p = t.page({ io: { auth: { protocol: PROTOCOL - 1 } } });
    p.store.set(KEY, JSON.stringify({ code: 'ABCDEF', token: 'x' }));
    assert.equal((await p.session.info('ABCDEF')).error, 'update');
    await p.until(() => p.state.ended === 'update');
    assert.ok(p.saved());
    await p.until(() => !p.socket.connected);
    await sleep(800);
    assert.equal(p.socket.connected, false);
  });

  on('leaving: at once, by name, and nothing of it stays', async (t) => {
    const p = await hosting(t);
    const { code, token } = p.saved()!;
    p.session.leave();
    assert.deepEqual([p.room, p.state.timeline, p.state.ended, p.saved(), p.session.mustPause()], [null, null, null, null, true]);
    await p.until(() => t.w.of('party:leave').length);
    assert.deepEqual(t.w.of('party:leave')[0].payload, { code, token });
    await t.drop(p);
    await sleep(200);
    assert.equal(t.w.of('party:resume').length, 0);
  });

  on('left while offline: the first thing said afterwards, and until it is answered', async (t) => {
    const { host, code } = await party(t.s, { guests: 0 });
    const p = t.page();
    await p.session.join(code, 'Ann');
    const { token } = p.saved()!;
    p.socket.once('disconnect', () => p.session.leave());
    t.w.tamper = (x) => (x.event === 'party:leave' ? 'drop' : undefined);
    await t.drop(p);
    await p.until(() => t.w.of('party:leave').length === 1);
    assert.deepEqual([t.w.log.find((x) => x.sid === p.sid)!.event, t.w.of('party:leave')[0].payload], ['party:leave', { code, token }]);
    t.w.tamper = () => undefined;
    await t.drop(p);
    await host.until(() => host.members().length === 1);
    assert.equal(t.w.of('party:resume').length, 0);
  });

  on('leaving one party by its code: its seat, or the join of it under way, and nothing of another', async (t) => {
    const there = t.page();
    const b = await there.session.create(FILM, 'There', 0);
    const p = t.page();
    const a = await p.session.create(FILM, 'Host', 0);
    p.session.leave(b.code as string);
    await sleep(100);
    assert.deepEqual([p.room?.code, p.saved()?.code], [a.code, a.code], 'not where it sits');
    t.w.tamper = (x) => (x.event === 'party:join' ? (real, reply) => setTimeout(() => reply(real), 300) : undefined);
    const joined = p.session.join(b.code as string, 'Ann');
    await p.until(() => t.w.of('party:join').length === 1);
    p.session.leave((b.code as string).toLowerCase());
    assert.equal((await joined).error, 'cancelled');
    await p.until(() => (t.w.of('party:leave').some((x) => x.payload.code === b.code)));
    await there.until(() => there.state.members.length === 1);
    const q = t.page();
    const c = await q.session.create(FILM, 'Host', 0);
    q.session.leave(c.code as string);
    assert.deepEqual([q.room, q.saved()], [null, null]);
    await q.until(() => t.w.of('party:leave').some((x) => x.payload.code === c.code));
  });

  on('a resume that is left before it is answered is over: the seat is given back, and another name is another seat', async (t) => {
    const lobby = t.page();
    const made = await lobby.session.create(FILM, 'Lobby', 0);
    const first = t.page();
    await first.session.join(made.code as string, 'Old');
    const store = new Map(first.store);
    first.close();
    const p = t.page({ store });
    t.w.tamper = (x) => (x.event === 'party:resume' && x.sid === p.sid ? (real, reply) => setTimeout(() => reply(real), 300) : undefined);
    void p.session.resume(made.code as string);
    const joined = p.session.join(made.code as string, 'Old');
    p.session.resume(made.code as string);
    p.session.leave(made.code as string);
    assert.equal((await joined).error, 'cancelled');
    await sleep(500);
    assert.deepEqual([p.room, p.saved()], [null, null]);
    await p.session.join(made.code as string, 'New');
    await lobby.until(() => lobby.state.members.map((m) => m.name).join() === 'Lobby,New');
  });

  on('a leave that meets a busy server is said again', async (t) => {
    const { host, code } = await party(t.s, { guests: 0 });
    const p = t.page();
    await p.session.join(code, 'Ann');
    let n = 0;
    t.w.tamper = (x) => (x.event === 'party:leave' && n++ === 0 ? { ok: false, error: 'busy' } : undefined);
    p.session.leave();
    await host.until(() => host.members().length === 1);
    assert.equal(n, 2);
  });

  on('a leave refused as stale leaves the seat to the newer connection', async (t) => {
    const { host, code } = await party(t.s, { guests: 0 });
    const p = t.page();
    await p.session.join(code, 'Ann');
    t.w.tamper = (x) => (x.event === 'party:leave' ? { ok: false, error: 'stale' } : undefined);
    p.session.leave();
    await p.until(() => t.w.of('party:leave').length === 1);
    await p.pass(10_000);
    await sleep(600);
    assert.equal(t.w.of('party:leave').length, 1);
    assert.equal(t.w.of('party:resume').length, 0, 'who leaves does not come back');
    assert.deepEqual([p.room, p.state.ended, host.members().length], [null, null, 2]);
  });

  // ---- another party

  on('a party at rev 40 is left for one at rev 1', async (t) => {
    const p = await hosting(t);
    for (let i = 0; i < 20; i++) { p.session.command({ type: i % 2 ? 'play' : 'pause' }); }
    void p.session.chat('old');
    await p.until(() => p.state.timeline!.rev >= 20 && p.state.messages.length);
    const guest = await t.s.client();
    void guest.join(p.room!.code, 'At the door');
    await p.until(() => p.state.requests.length === 1);
    const { code } = await party(t.s, { guests: 0 });
    for (const how of ['over', 'left']) {
      if (how === 'left') p.session.leave();
      const { generation } = p.session.queue;
      assert.equal((await p.session.join(code, 'Ann')).ok, true);
      assert.ok(p.session.queue.generation > generation || how === 'left');
      assert.equal(p.state.timeline!.rev, 1);
      assert.deepEqual([p.state.requests, p.state.messages, p.state.members.map((m) => m.name), p.room!.isHost], [[], [], ['Host', 'Ann'], false]);
      if (how === 'over') { p.session.leave(); assert.equal(p.state.timeline, null); }
    }
  });

  on('a join that fails keeps the seat there is, and catches up', async (t) => {
    const p = await hosting(t);
    const { code } = p.room!;
    let answer = () => {};
    t.w.tamper = (x) => (x.event === 'party:join' ? (real, reply) => { answer = () => reply(real); } : undefined);
    const joining = p.session.join('QQQQQQ', 'Ann');
    await p.until(() => t.w.of('party:join').length === 1);
    p.session.command({ type: 'pause' });
    assert.equal(await p.session.chat('x'), false, 'nobody knows where it would go');
    await sleep(200);
    assert.equal(commands(t).length, 0);
    answer();
    assert.equal((await joining).error, 'noRoom');
    await p.until(() => p.state.timeline && !p.state.timeline.intent);
    assert.deepEqual([p.room!.code, p.state.connection, p.state.ended], [code, 'online', null]);
  });

  on('what the old party says while the new one is asked for is not taken', async (t) => {
    const p = await hosting(t);
    const { code } = await party(t.s, { guests: 0 });
    const old = p.room!.code;
    t.w.tamper = (x) => {
      if (x.event !== 'party:join') return undefined;
      const socket = t.s.io.sockets.sockets.get(x.sid)!;
      for (const rev of [500, 501]) socket.emit('party:timeline', { ...p.state.timeline, code: old, rev, serverTime: t.s.now() });
      socket.emit('party:message', { code: old, id: 99, name: 'x', text: 'old', timestamp: 1 });
      return undefined;
    };
    assert.equal((await p.session.join(code, 'Ann')).ok, true);
    assert.notEqual(old, p.room!.code);
    assert.deepEqual([p.state.timeline!.rev, p.state.messages.filter((m) => m.text === 'old').length], [1, 0]);
  });

  // ---- intents

  on('a lost answer: asked again with the same id, once', async (t) => {
    const p = t.page();
    t.w.tamper = (x) => (x.event === 'party:create' ? 'swallow' : undefined);
    const creating = p.session.create(FILM, 'Host', 0);
    const twice = p.session.create(FILM, 'Host', 0);
    await p.until(() => t.w.of('party:create').length === 1);
    await p.pass(7500);
    assert.equal(t.w.of('party:create').length, 1, 'pressed twice is one wish');
    await p.pass(1000);
    await p.until(() => t.w.of('party:create').length === 2);
    await p.pass(8500);
    assert.deepEqual(await creating, { ok: false, error: 'timeout' });
    assert.equal((await twice).error, 'timeout');
    await p.pass(20_000);
    const ids = () => t.w.of('party:create').map((x) => x.payload.createId);
    assert.equal(ids().length, 2);
    assert.equal(ids()[0], ids()[1]);
    t.w.tamper = () => undefined;
    assert.equal((await p.session.create(FILM, 'Host', 0)).ok, true);
    assert.notEqual(ids()[2], ids()[0], 'a new wish');
  });

  on('a lost answer is made up for by the second', async (t) => {
    const { host, code } = await party(t.s, { guests: 0 });
    const p = t.page();
    let n = 0;
    t.w.tamper = (x) => (x.event === 'party:join' && n++ === 0 ? 'swallow' : undefined);
    const joining = p.session.join(code, 'Ann');
    await p.until(() => t.w.of('party:join').length === 1);
    await p.pass(8500);
    assert.equal((await joining).ok, true);
    assert.deepEqual(host.members().map((m) => m.name), ['Host', 'Ann']);
  });

  on('a drop while asking: asked again with the same id, once, and no ghost', async (t) => {
    const { host, code } = await party(t.s, { guests: 0 });
    const p = t.page();
    let n = 0;
    t.w.tamper = (x) => (x.event === 'party:join' && n++ === 0 ? 'swallow' : undefined);
    const joining = p.session.join(code, 'Ann');
    await p.until(() => t.w.of('party:join').length === 1);
    await t.drop(p);
    assert.equal((await joining).ok, true);
    const [a, b] = t.w.of('party:join');
    assert.equal(a.payload.joinId, b.payload.joinId);
    assert.deepEqual(host.members().map((m) => m.name), ['Host', 'Ann']);

    const q = t.page();
    t.w.tamper = (x) => (x.event === 'party:join' ? 'swallow' : undefined);
    const second = q.session.join(code, 'Bob');
    for (const k of [3, 4]) { await q.until(() => t.w.of('party:join').length === k); await t.drop(q); }
    assert.deepEqual(await second, { ok: false, error: 'offline' });
    await sleep(200);
    assert.equal(t.w.of('party:join').length, 4);
  });

  on('no connection for 8 s: an answer all the same', async (t) => {
    await proxied(t.s, async (proxy) => {
      proxy.set({ blackhole: true });
      const p = t.page({ origin: proxy.origin });
      const all = Promise.all([p.session.info('ABCDEF'), p.session.create(FILM, 'x', 0)]);
      await p.pass(7500);
      await p.pass(1000);
      assert.deepEqual((await all).map((a) => a.error), ['timeout', 'offline']);
      const q = t.page({ origin: proxy.origin });
      q.store.set(KEY, JSON.stringify({ code: 'ABCDEF', token: 'x' }));
      const resuming = q.session.resume('ABCDEF');
      await q.pass(8500);
      assert.equal((await resuming).error, 'offline');
      assert.equal(q.session.mustPause(), true);
      proxy.set({ blackhole: false });
      await q.until(() => q.state.ended === 'ended', 8000);
    });
  });

  on('a seat that comes after it was given up is given back', async (t) => {
    const { host, code } = await party(t.s, { guests: 0 });
    const p = t.page();
    const late: (() => void)[] = [];
    t.w.tamper = (x) => (x.event === 'party:join' ? (real, reply) => { late.push(() => reply(real)); } : undefined);
    const joining = p.session.join(code, 'Ann');
    await p.until(() => late.length === 1);
    p.session.cancelJoin();
    assert.equal((await joining).error, 'cancelled');
    await host.until(() => host.members().length === 2);
    late[0]();
    await host.until(() => host.members().length === 1);
    assert.equal(p.room, null);
    assert.equal(p.saved(), null);
  });

  on('a join called off after the server did it: the old seat is gone, and the page is told', async (t) => {
    const p = await hosting(t);
    const { code, host } = await party(t.s, { guests: 0 });
    let late = () => {};
    t.w.tamper = (x) => (x.event === 'party:join' ? (real, reply) => { late = () => reply(real); } : undefined);
    void p.session.join(code, 'Ann');
    await p.until(() => host.members().length === 2);
    p.session.cancelJoin();
    late();
    await p.until(() => p.state.ended === 'noSeat');
    await host.until(() => host.members().length === 1);
    assert.deepEqual([p.room, p.saved()], [null, null]);
  });

  on('a given up answer does not give away the seat that was asked for anew', async (t) => {
    const { host, code } = await party(t.s, { guests: 0 });
    const p = t.page();
    const late: (() => void)[] = [];
    t.w.tamper = (x) => (x.event === 'party:join' ? (real, reply) => { late.push(() => reply(real)); } : undefined);
    void p.session.join(code, 'Ann');
    await p.until(() => late.length === 1);
    p.session.cancelJoin();
    const again = p.session.join(code, 'Ann');
    await p.until(() => late.length === 2);
    late[0]();
    await sleep(100);
    late[1]();
    assert.equal((await again).ok, true);
    await sleep(200);
    assert.equal(await p.session.chat('still here'), true);
    await host.receive('party:message');
    assert.equal(t.w.of('party:leave').length, 0);
  });

  for (const kind of ['create', 'join'] as const) {
    on(`${kind} refused as stale: once more with a new id, then an error`, async (t) => {
      const { code } = await party(t.s, { guests: 0 });
      const p = t.page();
      const event = `party:${kind}`;
      const go = () => (kind === 'create' ? p.session.create(FILM, 'Ann', 0) : p.session.join(code, 'Ann'));
      t.w.tamper = (x) => (x.event === event && x.sid === p.sid ? { ok: false, error: 'stale' } : undefined);
      assert.equal((await go()).error, 'stale');
      await sleep(100);
      const ids = () => t.w.of(event, p.sid).map((x) => x.payload[`${kind}Id`]);
      assert.equal(ids().length, 2);
      assert.notEqual(ids()[0], ids()[1]);
      let n = 0;
      t.w.tamper = (x) => (x.event === event && x.sid === p.sid && n++ === 0 ? { ok: false, error: 'stale' } : undefined);
      assert.equal((await go()).ok, true);
    });
  }

  on('resume refused as stale: a new connection a second later, 3 times, then replaced', async (t) => {
    const p = await hosting(t, { tick: 20 });
    t.w.tamper = (x) => (x.event === 'party:resume' ? { ok: false, error: 'stale' } : undefined);
    await t.drop(p);
    await p.until(() => p.state.ended, 12_000);
    assert.equal(p.state.ended, 'replaced');
    const all = t.w.of('party:resume');
    assert.equal(all.length, 4);
    assert.equal(new Set(all.map((x) => x.sid)).size, 4, 'each on its own connection');
    for (let i = 1; i < 4; i++) assert.ok(all[i].at - all[i - 1].at > 990);
    assert.ok(p.saved());
    await sleep(1500);
    assert.equal(t.w.of('party:resume').length, 4);
    assert.equal(p.socket.connected, false);
    await p.session.leave();
    assert.ok(p.saved(), 'it is not this page that holds it');
  }, { timeout: 20_000 });

  on('stale because of a ghost of its own: the next connection has the seat, and the tries start over', async (t) => {
    const p = await hosting(t, { tick: 20 });
    for (let round = 0; round < 2; round++) {
      let n = 0;
      t.w.tamper = (x) => (x.event === 'party:resume' && n++ < 2 ? { ok: false, error: 'stale' } : undefined);
      await t.drop(p);
      await p.until(() => n >= 3, 8000);
      await p.online();
      assert.equal(p.state.ended, null);
    }
    assert.equal(p.session.mustPause(), false);
  }, { timeout: 20_000 });

  on('a resume that fails for a passing reason is asked again', async (t) => {
    const p = await hosting(t);
    let n = 0;
    t.w.tamper = (x) => (x.event === 'party:resume' && n++ < 2 ? { ok: false, error: n === 1 ? 'busy' : 'failed' } : undefined);
    await t.drop(p);
    await p.until(() => n >= 3, 6000);
    await p.online();
  });

  on('a seat the server has forgotten while connected is asked for again', async (t) => {
    const p = await hosting(t);
    let n = 0;
    t.w.tamper = (x) => (x.event === 'party:command' && n++ === 0 ? { ok: false, error: 'noSeat' } : undefined);
    p.session.command({ type: 'pause' });
    await p.until(() => p.state.timeline && !p.state.timeline.intent);
    assert.equal(t.w.of('party:resume').length, 1);
    assert.equal(commands(t).length, 2);
  });

  // ---- knocking

  on('approved', async (t) => {
    const { host, code } = await party(t.s, { guests: 0, started: true });
    const p = t.page();
    const ack = await p.session.join(` ${code.toLowerCase()}`, 'Ann');
    assert.deepEqual([ack.error, typeof ack.requestId, p.state.pending, p.room], ['pending', 'string', true, null]);
    assert.equal((await p.session.join(code, 'Ann')).error, 'pending', 'pressed again');
    assert.equal(t.w.of('party:join').length, 1);
    await host.ask('party:approve', { requestId: ack.requestId });
    await p.online();
    assert.deepEqual([p.state.pending, p.room!.status, p.saved()!.code], [false, 'started', code]);
    assert.ok(p.state.timeline);
  });

  for (const [reason, ended] of [['declined', 'declined'], ['timeout', 'timeout'], ['ended', 'ended'], ['failed', 'declined']] as const) {
    on(`declined: ${reason}`, async (t) => {
      const { host, code } = await party(t.s, { guests: 0, started: true });
      const p = t.page();
      const { requestId } = await p.session.join(code, 'Ann');
      const tell = (o: object) => t.s.io.sockets.sockets.get(p.sid!)!.emit('party:declined', { code, requestId, reason, ...o });
      tell({ requestId: 'another' });
      await sleep(50);
      assert.equal(p.state.pending, true);
      if (reason === 'declined') await host.ask('party:decline', { requestId });
      else if (reason === 'timeout') await t.s.skip(30_000);
      else tell({});
      await p.until(() => p.state.ended === ended);
      assert.deepEqual([p.state.pending, p.room], [false, null]);
      void p.session.join(code, 'Other');
      await p.until(() => p.state.pending);
      assert.equal(p.state.ended, null);
    });
  }

  on('a knock outlives a drop, and an approval that was lost is made up for', async (t) => {
    const { host, code } = await party(t.s, { guests: 0, started: true });
    const p = t.page();
    await p.session.join(code, 'Ann');
    await t.drop(p);
    await p.until(() => t.w.of('party:join').length === 2);
    const [a, b] = t.w.of('party:join');
    assert.equal(a.payload.joinId, b.payload.joinId);
    await p.until(() => host.got('party:joinRequested').length === 2);
    assert.equal(p.state.pending, true);
    const guest = t.s.io.sockets.sockets.get(p.sid!)!;
    const { emit } = guest;
    guest.emit = ((e: string, ...rest: unknown[]) => (e === 'party:approved' ? true : emit.call(guest, e, ...rest))) as typeof emit;
    assert.equal((await host.ask('party:approve', { requestId: host.last('party:joinRequested')!.requestId })).ok, true);
    await sleep(100);
    assert.equal(p.state.pending, true);
    await t.drop(p);
    await p.online();
    assert.deepEqual(p.state.members.map((m) => m.name), ['Host', 'Ann']);
  });

  on('a party that ends while the knock is made again', async (t) => {
    const { code } = await party(t.s, { guests: 0, started: true });
    const p = t.page();
    await p.session.join(code, 'Ann');
    t.w.tamper = (x) => (x.event === 'party:join' ? { ok: false, error: 'noRoom' } : undefined);
    await t.drop(p);
    await p.until(() => p.state.ended === 'ended');
    assert.equal(p.state.pending, false);
  });

  on('an approval that crosses the cancelling is given back at once', async (t) => {
    const { host, code } = await party(t.s, { guests: 0, started: true });
    const p = t.page();
    const { requestId } = await p.session.join(code, 'Ann');
    t.w.tamper = (x) => (x.event === 'party:cancelJoin' ? 'drop' : undefined);
    p.session.cancelJoin();
    assert.equal(p.state.pending, false);
    await p.until(() => t.w.of('party:cancelJoin').length);
    await host.ask('party:approve', { requestId });
    await host.until(() => host.members().length === 2);
    await host.until(() => host.members().length === 1);
    assert.equal(typeof t.w.of('party:leave')[0].payload.token, 'string');
    assert.deepEqual([p.room, p.saved()], [null, null]);
  });

  on('an approval that comes while something else is wanted is given back, and that is kept', async (t) => {
    const { host, code } = await party(t.s, { guests: 0, started: true });
    const other = await party(t.s, { guests: 0, started: true });
    const p = t.page();
    const { requestId } = await p.session.join(code, 'Ann');
    t.w.tamper = (x) => (x.event === 'party:cancelJoin' || (x.event === 'party:join' && x.payload.code === other.code) ? 'drop' : undefined);
    void p.session.join(other.code, 'Ann');
    await p.until(() => t.w.of('party:join').length === 2);
    t.w.tamper = () => undefined;
    await host.ask('party:approve', { requestId });
    await p.until(() => t.w.of('party:leave').length);
    await host.until(() => host.members().length === 1);
    await p.pass(8500);
    await p.until(() => p.state.pending);
    await other.host.ask('party:approve', { requestId: (await other.host.receive('party:joinRequested')).requestId });
    await p.online();
    assert.equal(p.room!.code, other.code);
    assert.equal(other.host.got('party:joinCancelled').length, 0);
  });

  // ---- clock

  on('8 pings 60 ms apart, then one every 10 s', async (t) => {
    const p = t.page({ tick: 250 });
    await p.session.list();
    const pings = () => t.w.of('party:ping');
    await p.until(() => pings().length === 8);
    const gaps = pings().slice(1).map((x, i) => x.at - pings()[i].at);
    assert.ok(gaps.every((g) => g > 45 && g < 160), gaps.join());
    await sleep(600);
    assert.equal(pings().length, 8);
    await p.pass(9000);
    await sleep(50);
    assert.equal(pings().length, 8);
    await p.pass(1500);
    await sleep(50);
    assert.equal(pings().length, 9);
    await p.pass(10_500);
    await sleep(50);
    assert.equal(pings().length, 10);
  });

  on('a reconnect starts the clock over', async (t) => {
    const p = await hosting(t);
    await p.until(() => t.w.of('party:ping').length >= 8);
    assert.ok(p.session.serverNow() !== null);
    const seen: (number | null)[] = [];
    p.socket.on('connect', () => seen.push(p.session.serverNow()));
    p.socket.on('disconnect', () => assert.ok(p.session.serverNow() !== null, 'kept for coasting'));
    await t.drop(p);
    await p.online();
    assert.deepEqual(seen, [null]);
    await p.until(() => t.w.of('party:ping', p.sid).length === 8);
    assert.ok(Math.abs(p.session.serverNow()! - t.s.now()) < 50);
  });

  on('a ping answered across a sleep is no use', async (t) => {
    const p = t.page({ tick: NEVER });
    await p.session.list();
    await p.until(() => t.w.of('party:ping').length === 8);
    let answer = () => {};
    let n = 0;
    t.w.tamper = (x) => (x.event !== 'party:ping' ? undefined : n++ === 0 ? (real, reply) => { answer = () => reply(real); } : 'drop');
    p.wake();
    await p.until(() => n === 1);
    p.wall += 1_200_000;
    answer();
    await sleep(100);
    assert.equal(p.session.serverNow(), null);
    assert.ok(n > 1, 'it asks again');
  });

  on('sleep with mono stopped: the clock is asked again before anything is applied', async (t) => {
    const p = await hosting(t, { tick: NEVER });
    await p.until(() => t.w.of('party:ping').length >= 8);
    const n = t.w.of('party:ping').length;
    const atTimeline: (number | null)[] = [];
    t.w.tamper = (x) => (x.event === 'party:ping' ? 'drop' : undefined);
    p.wall += 1_200_000;
    p.socket.on('party:timeline', () => atTimeline.push(p.session.serverNow())); // after the session itself
    await p.until(() => atTimeline.length);
    assert.ok(atTimeline.every((x) => x === null), 'no time to apply it at');
    await p.until(() => t.w.of('party:ping').length > n);
    assert.equal(p.session.mustPause(), false, 'a clock that is being asked for is no reason to stop');
    t.w.tamper = () => undefined;
    await sleep(500);
    p.wake();
    await p.until(() => p.session.serverNow() !== null);
    assert.ok(Math.abs(p.session.serverNow()! - t.s.now()) < 50);
  });

  on('sleep noticed by a tick', async (t) => {
    const p = t.page({ tick: NEVER });
    await p.session.list();
    await p.until(() => t.w.of('party:ping').length === 8);
    p.session.tick();
    assert.ok(p.session.serverNow() !== null);
    p.wall += 1_200_000;
    p.session.tick();
    assert.equal(p.session.serverNow(), null);
    await p.until(() => t.w.of('party:ping').length === 16);
  });

  on('a broadcast ahead of the clock starts it over', async (t) => {
    const p = await hosting(t);
    await p.until(() => t.w.of('party:ping').length >= 8);
    await sleep(100);
    const n = t.w.of('party:ping').length;
    await t.s.skip(5000);
    await p.until(() => t.w.of('party:ping').length >= n + 8);
    assert.ok(Math.abs(p.session.serverNow()! - t.s.now()) < 50);
  });

  on('woken, online again, or late: asked again, and the clock goes on', async (t) => {
    const p = t.page({ tick: NEVER });
    await p.session.list();
    const pings = () => t.w.of('party:ping').length;
    await p.until(() => pings() === 8);
    const went = async (n: number) => { await p.until(() => pings() === n); await sleep(150); assert.equal(pings(), n); };
    p.wake(); p.wake();
    assert.ok(p.session.serverNow() !== null);
    await went(16);
    p.session.tick();
    p.mono += 2100; p.wall += 2100;
    p.session.tick();
    assert.ok(p.session.serverNow() !== null);
    await went(24);
    p.mono += 1000; p.wall += 1000;
    p.session.tick();
    await went(24);
  });

  // ---- one wish at a time, one room at a time

  /** A page that held a seat and was refreshed: the token is stored and nobody has used it yet. */
  async function refreshed(t: T, enter: (p: Page) => Promise<Ack>): Promise<Page> {
    const p = t.page();
    assert.equal((await enter(p)).ok, true);
    p.close();
    await sleep(80);
    const q = t.page({ store: p.store });
    await q.session.list();
    return q;
  }
  const at = (t: T, p: Page) => [...t.s.party.rooms].filter(([, r]) => r.snapshot('').members.some((m) => m.socketId === p.sid)).map(([c]) => c);

  on('resume pressed while a join is under way: the resumed party, on both sides', async (t) => {
    const A = await party(t.s, { guests: 0 });
    const B = await party(t.s, { guests: 0 });
    const p = await refreshed(t, (x) => x.session.join(A.code, 'Ann'));
    const joining = p.session.join(B.code, 'Ann');
    const resuming = p.session.resume(A.code);
    assert.equal((await joining).error, 'cancelled');
    assert.deepEqual([(await resuming).ok, (await resuming).code], [true, A.code]);
    await sleep(200);
    await A.host.ask('party:chat', { text: 'said in A' });
    await B.host.ask('party:chat', { text: 'said in B' });
    await A.host.ask('party:start');
    await p.until(() => p.room?.status === 'started' && p.state.messages.length);
    assert.deepEqual([p.room!.code, p.state.messages.map((m) => m.text), at(t, p), p.saved()!.code], [A.code, ['said in A'], [A.code], A.code]);
    assert.deepEqual(B.host.members().map((m) => m.name), ['Host']);
  });

  on('resume of the party it is in, while a join is under way: the join is off, and where it is is asked for', async (t) => {
    const p = await hosting(t);
    const { code } = p.room!;
    const B = await party(t.s, { guests: 0 });
    t.w.tamper = (x) => (x.event === 'party:join' ? 'drop' : undefined);
    const joining = p.session.join(B.code, 'Ann');
    await p.until(() => t.w.of('party:join').length === 1);
    const ack = await p.session.resume(code);
    assert.equal((await joining).error, 'cancelled');
    assert.deepEqual([ack.ok, ack.code, p.room!.code], [true, code, code]);
    assert.equal(t.w.of('party:resume').length, 1, 'not taken for granted');
  });

  on('a wish for one party answers who waits for another with cancelled', async (t) => {
    const A = await party(t.s, { guests: 0 });
    const B = await party(t.s, { guests: 0 });
    const p = await refreshed(t, (x) => x.session.join(A.code, 'Ann'));
    const resuming = p.session.resume(A.code);
    const joining = p.session.join(B.code, 'Ann');
    assert.equal((await resuming).error, 'cancelled');
    assert.equal((await joining).code, B.code);
    await sleep(100);
    assert.deepEqual([p.room!.code, at(t, p)], [B.code, [B.code]]);
    const q = await refreshed(t, (x) => x.session.join(A.code, 'Bob'));
    let answer = () => {};
    t.w.tamper = (x) => (x.event === 'party:resume' ? (real, reply) => { answer = () => reply(real); } : undefined);
    const first = q.session.resume(A.code);
    await q.until(() => t.w.of('party:resume', q.sid).length === 1);
    q.store.set(KEY, JSON.stringify({ code: B.code, token: 'x' }));
    const second = q.session.resume(B.code);
    assert.equal((await first).error, 'cancelled');
    await q.until(() => t.w.of('party:resume', q.sid).length === 2);
    answer();
    assert.equal((await second).error, 'noSeat');
  });

  on('a resume is not sent while a join is under way: the server would go back', async (t) => {
    const A = await party(t.s, { guests: 0 });
    const B = await party(t.s, { guests: 0 });
    const p = t.page();
    await p.session.join(A.code, 'Ann');
    t.w.tamper = (x) => (x.event === 'party:resume' ? { ok: false, error: 'busy' } : undefined);
    await t.drop(p);
    await p.until(() => t.w.of('party:resume').length === 1);
    let answer = () => {};
    t.w.tamper = (x) => (x.event === 'party:join' ? (real, reply) => { answer = () => reply(real); } : undefined);
    const joining = p.session.join(B.code, 'Ann');
    await p.until(() => t.w.of('party:join').length === 2);
    await sleep(1300);
    assert.equal(t.w.of('party:resume').length, 1);
    answer();
    assert.equal((await joining).ok, true);
    await sleep(1200);
    assert.deepEqual([p.room!.code, at(t, p), t.w.of('party:resume').length], [B.code, [B.code], 1]);
  });

  on('pushes of another party, or of none, are not taken and do not count as heard', async (t) => {
    const p = await hosting(t, { tick: NEVER });
    const before = p.state;
    const me = t.s.io.sockets.sockets.get(p.sid!)!;
    const sid = p.sid;
    for (const code of ['OTHERS', undefined]) {
      me.emit('party:timeline', { ...before.timeline, code, rev: 900, serverTime: t.s.now() });
      me.emit('party:members', { code, members: [] });
      me.emit('party:message', { code, id: 900, name: 'x', text: 'x', timestamp: 1 });
      me.emit('party:joinRequested', { code, requestId: 'x', name: 'x' });
      me.emit('party:started', { code }); me.emit('party:ended', { code }); me.emit('party:replaced', { code });
    }
    await sleep(100);
    assert.deepEqual([p.state.timeline!.rev === 900, p.state.messages, p.state.requests, p.state.ended, p.state.members.length], [false, [], [], null, 1]);
    me.emit('party:joinRequested', { code: p.room!.code, requestId: 'y', name: 'y' });
    await p.until(() => p.state.requests.length === 1);
    me.emit('party:joinCancelled', { code: 'OTHERS', requestId: 'y' });
    await sleep(50);
    assert.equal(p.state.requests.length, 1);
    assert.equal('code' in p.state.timeline!, false, 'a timeline is a timeline');
    // The server goes on talking, but of another room: after 5 s that is silence.
    const { emit } = me;
    me.emit = ((e: string, d: object, ...rest: unknown[]) => emit.call(me, e, e === 'party:timeline' ? { ...d, code: 'OTHERS' } : d, ...rest)) as typeof emit;
    const toSocket = t.s.io.to.bind(t.s.io);
    t.s.io.to = ((ids: string[]) => { const op = toSocket(ids); const real = op.emit.bind(op); op.emit = ((e: string, d: object) => real(e, e === 'party:timeline' ? { ...d, code: 'OTHERS' } : d)) as typeof op.emit; return op; }) as typeof toSocket;
    for (let i = 0; i < 4; i++) {
      assert.equal(p.sid, sid, 'not yet');
      emit.call(me, 'party:timeline', { ...before.timeline, code: 'OTHERS', rev: 901, serverTime: t.s.now() });
      await sleep(30);
      await p.pass(1300);
    }
    t.s.io.to = toSocket;
    await p.until(() => { p.session.tick(); return p.sid && p.sid !== sid; });
    await p.online();
  });

  on('knocking, then resume: the knock is off, for the host too, and a drop changes nothing', async (t) => {
    const B = await party(t.s, { guests: 0, started: true });
    const p = await refreshed(t, (x) => x.session.create(FILM, 'Ann', 0));
    const A = p.saved()!.code;
    assert.equal((await p.session.join(B.code, 'Ann')).error, 'pending');
    assert.equal((await p.session.resume(A)).ok, true);
    assert.deepEqual([p.state.pending, p.room!.code, p.room!.isHost], [false, A, true]);
    await B.host.receive('party:joinCancelled');
    await t.drop(p);
    await p.online();
    await sleep(100);
    assert.deepEqual([p.room!.code, p.room!.isHost, p.saved()!.code, at(t, p)], [A, true, A, [A]]);
    assert.equal(B.host.got('party:joinRequested').length, 1);
  });

  on('knocking, then a create that is refused: the knock is off all the same', async (t) => {
    const B = await party(t.s, { guests: 0, started: true });
    const p = t.page();
    assert.equal((await p.session.join(B.code, 'Ann')).error, 'pending');
    t.w.tamper = (x) => (x.event === 'party:create' ? { ok: false, error: 'full' } : undefined);
    assert.equal((await p.session.create(FILM, 'Ann', 0)).error, 'full');
    assert.equal(p.state.pending, false);
    await B.host.receive('party:joinCancelled');
  });

  on('resume of a party it has no token for changes nothing', async (t) => {
    const B = await party(t.s, { guests: 0, started: true });
    const p = t.page();
    await p.session.join(B.code, 'Ann');
    assert.equal((await p.session.resume(B.code)).error, 'noSeat');
    assert.equal(p.state.pending, true);
    assert.equal(B.host.got('party:joinCancelled').length, 0);
  });

  on('a seat left while down and a knock at the same party: the knock stands', async (t) => {
    const { host, code } = await party(t.s, { guests: 0 });
    const p = t.page();
    await p.session.join(code, 'Ann');
    await host.ask('party:start');
    let joining: Promise<Ack> | null = null;
    p.socket.once('disconnect', () => { p.session.leave(); joining = p.session.join(code, 'Ann'); });
    await t.drop(p);
    await p.until(() => joining);
    assert.equal((await joining!).error, 'pending');
    await host.until(() => host.members().length === 1); // the seat was left
    assert.equal(host.got('party:joinCancelled').length, 0);
    await host.ask('party:approve', { requestId: (await host.receive('party:joinRequested')).requestId });
    await p.online();
  });

  for (const how of ['held', 'stored'] as const) {
    on(`join of a party whose ${how} seat it has is that seat, also the host's`, async (t) => {
      const p = how === 'stored' ? await refreshed(t, (x) => x.session.create(FILM, 'Ann', 0)) : t.page();
      if (how === 'held') await p.session.create(FILM, 'Ann', 0);
      const { code, token } = p.saved()!;
      const ack = await p.session.join(code.toLowerCase(), 'Ann');
      assert.deepEqual([ack.ok, ack.code, ack.token], [true, code, token]);
      assert.deepEqual([p.room!.isHost, p.state.members.length, p.saved()!.token, p.state.pending], [true, 1, token, false]);
      assert.equal(t.w.of('party:join').length, 0);
    });
  }

  on('join of a party whose seat is gone: a fresh one, with no end in between', async (t) => {
    const { host, code } = await party(t.s, { guests: 0 });
    const p = t.page();
    p.store.set(KEY, JSON.stringify({ code, token: 'nonsense' }));
    const joining = p.session.join(code, 'Ann');
    assert.equal(p.session.join(code, 'Ann'), joining, 'pressed twice');
    assert.equal((await joining).ok, true);
    assert.ok(p.states.every((x) => x.ended === null));
    assert.deepEqual([host.members().map((m) => m.name), t.w.of('party:join').length], [['Host', 'Ann'], 1]);
    assert.notEqual(p.saved()!.token, 'nonsense');
  });

  on('join of a party whose seat is not confirmed in time, or that is over, makes no second seat', async (t) => {
    const { host, code } = await party(t.s, { guests: 0 });
    const p = await refreshed(t, (x) => x.session.join(code, 'Ann'));
    const { token } = p.saved()!;
    t.w.tamper = (x) => (x.event === 'party:resume' ? { ok: false, error: 'failed' } : undefined);
    const joining = p.session.join(code, 'Ann');
    await p.until(() => t.w.of('party:resume').length >= 2);
    await p.pass(8500);
    assert.equal((await joining).ok, false);
    assert.equal(t.w.of('party:join', p.sid).length, 0);
    t.w.tamper = () => undefined;
    await p.online();
    assert.deepEqual([p.saved()!.token, host.members().length], [token, 2]);
    const q = t.page();
    q.store.set(KEY, JSON.stringify({ code: 'QQQQQQ', token: 'x' }));
    assert.equal((await q.session.join('QQQQQQ', 'Ann')).error, 'noRoom');
    assert.equal(q.state.ended, 'ended');
  });

  on('join of its own party called off: no fresh seat follows', async (t) => {
    const { code } = await party(t.s, { guests: 0 });
    const p = t.page();
    await p.session.list();
    p.store.set(KEY, JSON.stringify({ code, token: 'nonsense' }));
    const joining = p.session.join(code, 'Ann');
    p.session.cancelJoin();
    assert.equal((await joining).error, 'cancelled');
    await p.until(() => p.state.ended === 'noSeat');
    await sleep(100);
    assert.equal(t.w.of('party:join').length, 0);
  });

  on('an owed catch-up comes after an older resume answers', async (t) => {
    const A = await party(t.s, { guests: 0 });
    const B = await party(t.s, { guests: 0 });
    const p = t.page();
    await p.session.join(A.code, 'Ann');
    const held: (() => void)[] = [];
    t.w.tamper = (x) => (x.event === 'party:resume' || x.event === 'party:join' ? (real, reply) => { held.push(() => reply(real)); } : undefined);
    await t.drop(p);
    await p.until(() => held.length === 1);
    void p.session.join(B.code, 'Ann');
    await p.until(() => B.host.members().length === 2);
    p.session.cancelJoin();
    t.w.tamper = () => undefined;
    held[0]();
    await sleep(100);
    held[1]();
    await p.until(() => p.state.ended === 'noSeat', 2000);
    await B.host.until(() => B.host.members().length === 1);
  });

  // ---- what the server refuses

  for (const error of ['full', 'busy'] as const) {
    on(`a knock made again and refused as ${error}`, async (t) => {
      const { code } = await party(t.s, { guests: 0, started: true });
      const p = t.page();
      await p.session.join(code, 'Ann');
      t.w.tamper = (x) => (x.event === 'party:join' ? { ok: false, error } : undefined);
      await t.drop(p);
      await p.until(() => p.state.ended === error);
      assert.equal(p.state.pending, false);
    });
  }

  on('chat: true once the server has it, false when it refuses or never answers', async (t) => {
    const p = await hosting(t);
    assert.equal(await p.session.chat(' a '), true);
    for (const bad of ['', '  ', 'x'.repeat(201)]) assert.equal(await p.session.chat(bad), false);
    t.w.tamper = (x) => (x.event === 'party:chat' ? { ok: false, error: 'busy' } : undefined);
    assert.equal(await p.session.chat('x'), false);
    t.w.tamper = (x) => (x.event === 'party:chat' ? 'drop' : undefined);
    const lost = p.session.chat('x');
    await p.until(() => t.w.of('party:chat').length === 3);
    await t.drop(p);
    assert.equal(await lost, false);
  });

  on('an approval that is refused shows as a notice until the next action', async (t) => {
    const p = await hosting(t);
    const guest = await t.s.client();
    void guest.join(p.room!.code, 'A');
    await p.until(() => p.state.requests.length === 1);
    assert.equal(p.state.notice, null);
    const { requestId } = p.state.requests[0];
    t.w.tamper = (x) => (x.event === 'party:approve' ? { ok: false, error: 'full' } : undefined);
    const acts: (() => unknown)[] = [
      () => p.session.command({ type: 'pause' }), () => p.session.chat('x'), () => p.session.start(), () => p.session.handOver('nobody'),
      () => p.session.cancelJoin(), () => p.session.resume(p.room!.code), () => p.session.join(p.room!.code, 'Host'), () => p.session.decline('nobody'),
    ];
    for (const act of acts) {
      p.session.approve(requestId);
      await p.until(() => p.state.notice === 'full');
      assert.equal(p.state.requests.length, 1);
      p.session.report(report());
      await p.session.list();
      assert.equal(p.state.notice, 'full');
      void act();
      assert.equal(p.state.notice, null, `${act}`);
    }
    p.session.approve(requestId);
    await p.until(() => p.state.notice === 'full');
    p.session.leave();
    assert.equal(p.state.notice, null);
  });

  on('questions under way when the page is replaced are answered at once', async (t) => {
    const { code } = await party(t.s, { guests: 0 });
    const p = t.page();
    await p.session.join(code, 'Ann');
    t.w.tamper = (x) => (x.event === 'party:list' ? 'drop' : undefined);
    const asked = p.session.list();
    await p.until(() => t.w.of('party:list').length === 1);
    t.s.io.emit('party:replaced', { code });
    const before = performance.now();
    assert.equal((await asked).error, 'replaced');
    assert.ok(performance.now() - before < 1000);
  });

  on('a seat is given back for up to 30 s, and not for ever', async (t) => {
    const { host, code } = await party(t.s, { guests: 0 });
    const p = t.page({ tick: NEVER });
    await p.session.join(code, 'Ann');
    let busy = true;
    t.w.tamper = (x) => (x.event === 'party:leave' && busy ? { ok: false, error: 'busy' } : undefined);
    p.session.leave();
    for (let i = 0; i < 25; i++) { await p.pass(1000); await sleep(3); }
    const n = t.w.of('party:leave').length;
    assert.ok(n > 10, `${n}`);
    for (let i = 0; i < 10; i++) { await p.pass(1000); await sleep(3); }
    const all = t.w.of('party:leave').length;
    await t.drop(p);
    for (let i = 0; i < 5; i++) { await p.pass(1000); await sleep(3); }
    assert.equal(t.w.of('party:leave').length, all, 'over');
    busy = false;
    const q = t.page({ tick: NEVER });
    await q.session.join(code, 'Bob');
    busy = true;
    q.session.leave();
    for (let i = 0; i < 12; i++) { await q.pass(1000); await sleep(3); }
    busy = false;
    for (let i = 0; i < 2; i++) { await q.pass(1000); await sleep(3); }
    await host.until(() => !host.members().some((m) => m.name === 'Bob'));
  });

  // ---- silence and the film

  for (const clock of ['mono', 'wall', 'both'] as const) {
    on(`sleep by ${clock}: must pause at once, until something is heard`, async (t) => {
      const p = await hosting(t, { tick: NEVER });
      const skip = (ms: number) => { if (clock !== 'wall') p.mono += ms; if (clock !== 'mono') p.wall += ms; };
      skip(12_000);
      assert.equal(p.session.mustPause(), false);
      skip(3500);
      assert.equal(p.session.mustPause(), true);
      await p.until(() => !p.session.mustPause(), 3000); // a broadcast
      skip(1_200_000);
      assert.equal(p.session.mustPause(), true);
      t.w.tamper = (x) => (x.event === 'party:resume' ? 'swallow' : undefined);
      p.session.tick();
      await sleep(5);
      skip(300);
      p.session.tick();
      assert.notEqual(p.state.connection, 'online');
      assert.equal(p.session.mustPause(), true, 'the coast does not start over');
    });
  }

  on('the coast starts 5 s after the last thing heard, or at the drop if that is earlier', async (t) => {
    await proxied(t.s, async (proxy) => {
      const p = await hosting(t, { origin: proxy.origin, tick: NEVER });
      proxy.set({ blackhole: true });
      p.mono += 12_000; p.wall += 12_000; // no tick looked
      p.session.tick();
      await p.until(() => { p.session.tick(); return p.state.connection === 'offline'; });
      assert.equal(p.session.mustPause(), false);
      p.mono += 3400; p.wall += 3400;
      assert.equal(p.session.mustPause(), true);
    });
    const q = await hosting(t, { tick: NEVER });
    q.socket.io.reconnectionDelay(60_000).reconnectionDelayMax(60_000);
    q.socket.io.engine.close();
    await q.until(() => q.state.connection === 'offline');
    q.mono += 9500;
    assert.equal(q.session.mustPause(), false);
    q.mono += 600;
    assert.equal(q.session.mustPause(), true);
  });

  on('a connection that comes back without the seat does not start the coast over', async (t) => {
    const p = await hosting(t, { tick: NEVER });
    t.w.tamper = (x) => (x.event === 'party:resume' ? 'swallow' : undefined);
    p.socket.once('disconnect', () => { p.mono += 4000; });
    await t.drop(p);
    await p.until(() => t.w.of('party:resume').length === 1);
    p.mono += 5000;
    assert.equal(p.session.mustPause(), false);
    p.mono += 1100;
    assert.equal(p.session.mustPause(), true);
  });

  on('two ticks in one turn after a gap are one look', async (t) => {
    const p = await hosting(t, { tick: NEVER });
    const { sid } = p;
    p.session.tick();
    p.mono += 20_000; p.wall += 20_000;
    p.session.tick(); p.session.tick(); p.session.tick();
    assert.equal(p.state.connection, 'online');
    await sleep(2100);
    p.session.tick();
    await sleep(50);
    assert.deepEqual([p.sid, p.state.connection], [sid, 'online']);
    p.mono += 20_000; p.wall += 20_000;
    p.session.tick();
    await sleep(150);
    p.session.tick();
    assert.notEqual(p.state.connection, 'online', 'nothing came');
  });

  // ---- what the page sees

  on('the state is the same object until something changes', async (t) => {
    const p = t.page();
    let a = 0, b = 0;
    const off = p.session.subscribe(() => { a++; });
    p.session.subscribe(() => { throw new Error('a bad listener'); });
    p.session.subscribe(() => { b++; });
    await p.session.create(FILM, 'Host', 0);
    await p.until(() => t.w.of('party:ping').length === 8);
    const s1 = p.state;
    const [na, nb] = [a, b];
    assert.ok(na > 0 && nb === na);
    await sleep(2300); // broadcasts of the same timeline
    assert.equal(p.state, s1);
    assert.deepEqual([a, b], [na, nb]);
    off(); off();
    void p.session.chat('x');
    await p.until(() => p.state.messages.length === 1);
    assert.notEqual(p.state, s1);
    assert.equal(a, na);
    assert.ok(b > nb, 'and it goes on without');
    assert.equal(p.session.getState(), p.session.getState());
    const again = p.session.subscribe(() => { a++; });
    void p.session.chat('y');
    await p.until(() => a > na);
    again();
  });

  on('messages and requests come once, and the last 200 stay', async (t) => {
    const p = await hosting(t);
    const { code } = p.room!;
    const me = t.s.io.sockets.sockets.get(p.sid!)!;
    for (let i = 1; i <= 250; i++) for (let k = 0; k < 2; k++) me.emit('party:message', { code, id: i, name: 'x', text: `${i}`, timestamp: 1 });
    await p.until(() => p.state.messages.at(-1)?.id === 250);
    assert.equal(p.state.messages.length, 200);
    assert.equal(p.state.messages[0].id, 51);
    const guests: Client[] = [];
    for (const name of ['A', 'B', 'C']) { const c = await t.s.client(); void c.join(code, name); guests.push(c); }
    await p.until(() => p.state.requests.length === 3);
    me.emit('party:joinRequested', { ...p.state.requests[0], code });
    await sleep(50);
    assert.equal(p.state.requests.length, 3);
    await t.drop(p);
    await p.online();
    assert.deepEqual(p.state.requests.map((r) => r.name).sort(), ['A', 'B', 'C'], 'in the reply');
    const by = (n: string) => p.state.requests.find((r) => r.name === n)!.requestId;
    await guests[2].ask('party:cancelJoin');
    await p.until(() => p.state.requests.length === 2);
    p.session.decline(by('B'));
    await p.until(() => p.state.requests.length === 1);
    p.session.approve(by('A'));
    await p.until(() => p.state.requests.length === 0);
    await guests[0].receive('party:approved');
    await guests[1].receive('party:declined');
  });

  on('a page that stops being host drops its requests, and is asked nothing more', async (t) => {
    const p = await hosting(t);
    const { code } = p.room!;
    const guest = await t.s.client();
    void guest.join(code, 'A');
    await p.until(() => p.state.requests.length === 1);
    p.session.approve(p.state.requests[0].requestId);
    await guest.receive('party:approved');
    const late = await t.s.client();
    void late.join(code, 'B');
    await p.until(() => p.state.requests.length === 1 && p.state.requests[0].name === 'B');
    p.session.handOver(p.state.members.find((m) => m.name === 'A')!.id);
    await p.until(() => p.room && !p.room.isHost);
    assert.deepEqual(p.state.requests, []);
    t.s.io.sockets.sockets.get(p.sid!)!.emit('party:joinRequested', { code, requestId: 'x', name: 'x' });
    await sleep(50);
    assert.deepEqual(p.state.requests, []);
  });

  on('a title change shows in the room', async (t) => {
    const p = await hosting(t);
    p.session.command({ type: 'media', mediaId: 9 });
    await p.until(() => p.room!.mediaId === 9);
  });
});

test('getSession: one per page, woken by the browser, ticking without a page component', { timeout: 15_000 }, async () => {
  const s = await startServer();
  const g = globalThis as unknown as Record<string, unknown>;
  const doc = Object.assign(new EventTarget(), { visibilityState: 'hidden' });
  const win = new EventTarget();
  const before = { document: g.document, window: g.window, location: g.location, setInterval: g.setInterval, sessionStorage: Object.getOwnPropertyDescriptor(g, 'sessionStorage') };
  const timers: ReturnType<typeof setInterval>[] = [];
  Object.assign(g, { document: doc, window: win, location: { protocol: 'http:', host: `127.0.0.1:${s.port}`, hostname: '127.0.0.1', port: String(s.port) } });
  Object.defineProperty(g, 'sessionStorage', { configurable: true, get() { throw new Error('denied'); } });
  const real = setInterval;
  g.setInterval = (fn: () => void, ms: number) => { const t = real(fn, ms); timers.push(t); return t; };
  let session: PartySession | null = null;
  try {
    const w = watch(s);
    session = getSession();
    assert.equal(getSession(), session);
    assert.equal((await session.create(FILM, 'Host', 0)).ok, true);
    await sleep(700);
    assert.equal(w.of('party:ping').length, 8);
    doc.dispatchEvent(new Event('visibilitychange'));
    await sleep(100);
    assert.equal(w.of('party:ping').length, 8, 'hidden');
    doc.visibilityState = 'visible';
    doc.dispatchEvent(new Event('visibilitychange'));
    await sleep(700);
    assert.equal(w.of('party:ping').length, 16);
    win.dispatchEvent(new Event('online'));
    await sleep(700);
    assert.equal(w.of('party:ping').length, 24);
    assert.equal((session.socket().auth as { protocol: number }).protocol, PROTOCOL);
    const m = session.socket().io;
    assert.deepEqual([m.reconnectionDelay(), m.reconnectionDelayMax(), m.engine.transport.name, m.timeout()], [300, 3000, 'websocket', 5000]);
    const reply = session.info('ABCDEF');
    assert.equal((await reply).error, 'noRoom');
    assert.ok(timers.length >= 1, 'it ticks by itself');
  } finally {
    for (const t of timers) clearInterval(t);
    session?.socket().disconnect();
    if (before.sessionStorage) Object.defineProperty(g, 'sessionStorage', before.sessionStorage);
    else delete g.sessionStorage;
    for (const k of ['document', 'window', 'location', 'setInterval'] as const) { if (before[k] === undefined) delete g[k]; else g[k] = before[k]; }
    await s.close();
  }
});
