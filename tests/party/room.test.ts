import test from 'node:test';
import assert from 'node:assert/strict';
import { LEAD_MIN, LEAD_MAX, type Command, type Timeline } from '../../lib/party/protocol';
import { positionAt, TimelineQueue } from '../../lib/party/timeline';
import { party, world, WAITING_TEXT, type Seat } from './world';

const MIN = 60_000;
const near = (a: number, b: number, eps = 0.001) => assert.ok(Math.abs(a - b) <= eps, `${a} is not near ${b}`);
type W = ReturnType<typeof world>;
const names = (w: W) => w.members().map((m) => m.name);

// ---- members, names, tokens

test('first home member is host; an internet member never is', () => {
  const w = world();
  const net = w.join('Net', false);
  assert.deepEqual(w.hosts(), []);
  const a = w.join('A');
  const b = w.join('B');
  assert.deepEqual(w.hosts(), [a.id]);
  assert.equal(w.isHost(a), true);
  assert.equal(w.isHost(b), false);
  assert.equal(w.isHost(net), false);
  assert.deepEqual(w.members().map((m) => [m.id, m.home, m.socketId]), [
    [net.id, false, net.socket], [a.id, true, a.socket], [b.id, true, b.socket],
  ]);
});

test('names: trimmed, cleaned, 40 characters, Guest, numbered case-insensitively', () => {
  const w = world();
  for (const n of ['  Sam\u0000\n ', 'SAM', 'sam', 'Sam 2', ' \t\u0007', undefined as unknown as string, 'x'.repeat(60), 'x'.repeat(60)]) w.join(n);
  assert.deepEqual(names(w), [
    'Sam', 'SAM 2', 'sam 3', 'Sam 2 2', 'Guest', 'Guest 2', 'x'.repeat(40), `${'x'.repeat(38)} 2`,
  ]);
});

test('names: cutting at 40 does not split an emoji', () => {
  const w = world();
  w.join(`${'x'.repeat(39)}\u{1F600}tail`);
  assert.equal(names(w)[0], `${'x'.repeat(39)}\u{1F600}`);
});

test('a name is taken while its token lives, and free after leaving or 10 min', () => {
  const { w, guest } = party({ guests: [{ name: 'Sam' }] });
  w.drop(guest);
  w.advance(2 * MIN);
  const second = w.join('Sam');
  assert.equal(w.member(second)?.name, 'Sam 2');
  w.advance(8 * MIN);
  const third = w.join('Sam');
  assert.equal(w.member(third)?.name, 'Sam');
  w.room.leave(third.id);
  assert.equal(w.member(w.join('Sam'))?.name, 'Sam');
});

test('a name grants nothing: joining with the name of the host gives a guest', () => {
  const { w, host } = party();
  w.drop(host);
  const thief = w.join('Host');
  assert.equal(w.member(thief)?.name, 'Host 2');
  assert.equal(w.isHost(thief), false);
  assert.notEqual(thief.token, host.token);
  assert.deepEqual(w.cmd(thief, { type: 'pause' }), { ok: false, error: 'notHost' });
});

test('tokens never appear in anything emitted or in a snapshot', () => {
  const { w, host, guest } = party();
  w.emits.length = 0;
  w.cmd(host, { type: 'seek', to: 50 });
  w.drop(guest);
  w.back(guest);
  w.join('New');
  w.drop(host);
  w.advance(31_000);
  assert.ok(w.sent('members').length > 2);
  const text = w.emits.map((e) => e.json).join() + JSON.stringify(w.room.snapshot(guest.id));
  assert.ok(!text.includes('secret-token'));
});

test('unknown and malformed tokens get no seat', () => {
  const { w, guest } = party();
  assert.equal(w.room.resume('nope', 'x'), null);
  for (const t of [undefined, null, 5, {}, '__proto__']) assert.equal(w.room.resume(t as string, 'x'), null);
  assert.equal(w.room.resume(guest.token, 'x')?.memberId, guest.id);
});

test('members is emitted when a field or the list changes, and not otherwise', () => {
  const { w, host, guest } = party();
  w.advance(5000);
  w.report(guest);
  w.report(guest, { position: 3, buffered: 4, rtt: 90 });
  assert.equal(w.sent('members').length, 0);
  w.report(guest, { hidden: true });
  assert.equal(w.sent('members').length, 1);
  assert.equal(w.member(guest)?.status, 'hidden');
  w.drop(guest);
  assert.equal(w.sent('members').length, 2);
  assert.equal(w.member(guest)?.status, 'reconnecting');
  assert.equal(w.member(guest)?.socketId, null);
  w.room.disconnect('unknown');
  assert.equal(w.sent('members').length, 2);
  w.back(guest);
  assert.equal(w.sent('members').length, 3);
  w.room.handOver(host.id, guest.id);
  assert.equal(w.sent('members').length, 4);
  assert.deepEqual(w.sent('members')[3].data, w.members());
});

test('status follows the report', () => {
  const { w, guest } = party();
  const s = () => w.member(guest)?.status;
  w.report(guest);
  assert.equal(s(), 'insync');
  for (const [r, expected] of [
    [{ loaded: false }, 'loading'], [{ mediaId: 99 }, 'loading'], [{ hidden: true }, 'hidden'],
    [{ blocked: true }, 'blocked'], [{ cannotPlay: true, hidden: true }, 'cannotPlay'],
  ] as const) {
    w.report(guest, r);
    assert.equal(s(), expected);
  }
  w.report(guest);
  w.drop(guest);
  w.back(guest);
  assert.equal(s(), 'loading', 'a report from before the drop says nothing about a refreshed page');
});

test('malformed reports do nothing harmful, and a missing rtt does not lose the report', () => {
  const { w, guest } = party();
  for (const r of [undefined, null, 'x', 4]) w.room.report(guest.id, r as never);
  w.room.report('nobody', {} as never);
  w.report(guest, { rtt: null as never, hidden: true });
  assert.equal(w.member(guest)?.status, 'hidden');
  w.drop(guest);
  w.report(guest, { hidden: false });
  assert.equal(w.member(guest)?.status, 'reconnecting');
});

// ---- commands

test('only the host commands', () => {
  const { w, host, guest } = party();
  const before = w.latest();
  for (const c of [{ type: 'play' }, { type: 'pause' }, { type: 'seek', to: 5 }, { type: 'media', mediaId: 8 },
    { type: 'continue' }, { type: 'waitForAll' }] as Command[]) {
    assert.deepEqual(w.cmd(guest, c), { ok: false, error: 'notHost' });
  }
  assert.deepEqual(w.room.command('nobody', 'c', { type: 'pause' }), { ok: false, error: 'notHost' });
  assert.equal(w.latest().rev, before.rev);
  assert.deepEqual(w.cmd(host, { type: 'pause' }), { ok: true });
  assert.equal(w.latest().rev, before.rev + 1);
});

test('the same commandId applies once, also after a refresh; another member may use it', () => {
  const { w, host, guest } = party();
  assert.deepEqual(w.cmd(host, { type: 'seek', to: 50 }, 'same'), { ok: true });
  const rev = w.latest().rev;
  w.back(host);
  assert.deepEqual(w.cmd(host, { type: 'seek', to: 90 }, 'same'), { ok: true });
  assert.equal(w.latest().rev, rev);
  assert.equal(w.latest().position, 50);
  w.room.handOver(host.id, guest.id);
  assert.deepEqual(w.cmd(guest, { type: 'seek', to: 90 }, 'same'), { ok: true });
  assert.equal(w.latest().position, 90);
  assert.deepEqual(w.cmd(host, { type: 'seek', to: 10 }, 'same'), { ok: true }, 'a retry of an accepted command is ok');
  assert.equal(w.latest().position, 90);
});

test('a refused command does not use up its commandId', () => {
  const { w, host, guest } = party();
  w.cmd(guest, { type: 'pause' }, 'g');
  w.cmd(host, { type: 'seek', to: NaN }, 'h');
  w.room.handOver(host.id, guest.id);
  const rev = w.latest().rev;
  w.cmd(guest, { type: 'pause' }, 'g');
  assert.equal(w.latest().rev, rev + 1);
});

test('malformed commands are invalid and change nothing', () => {
  const { w, host } = party();
  const before = JSON.stringify(w.timelines().map((t) => ({ ...t, serverTime: 0 })));
  const bad: unknown[] = [undefined, null, 'play', 7, [], {}, { type: 'nope' }, { type: 'toString' }, { type: 'seek' },
    { type: 'seek', to: '5' }, { type: 'seek', to: NaN }, { type: 'seek', to: Infinity }, { type: 'media' },
    { type: 'media', mediaId: '3' }, { type: 'media', mediaId: 1.5 }, { type: 'media', mediaId: 0 }, { type: 'media', mediaId: -1 }];
  for (const c of bad) assert.deepEqual(w.cmd(host, c as Command), { ok: false, error: 'invalid' }, JSON.stringify(c));
  for (const id of [undefined, null, 5, '', 'x'.repeat(101)]) {
    assert.deepEqual(w.room.command(host.id, id as string, { type: 'pause' }), { ok: false, error: 'invalid' });
  }
  assert.equal(JSON.stringify(w.timelines().map((t) => ({ ...t, serverTime: 0 }))), before);
  assert.deepEqual(w.emits, []);
});

test('play, pause, play 300 ms apart all apply in order', () => {
  const { w, host } = party({ startPosition: 10 });
  w.cmd(host, { type: 'pause' });
  w.advance(1000);
  for (const s of w.members()) w.report({ id: s.id } as Seat);
  w.clear();
  w.cmd(host, { type: 'play' });
  w.skip(300);
  w.cmd(host, { type: 'pause' });
  w.skip(300);
  w.cmd(host, { type: 'play' });
  const sent = w.sent('timeline').map((e) => e.data as Timeline);
  assert.deepEqual(sent.map((t) => t.intent), [true, false, true]);
  assert.deepEqual(sent.map((t) => t.rev - sent[0].rev), [0, 1, 2]);
  near(sent[1].position - sent[0].position, 0.3);
  near(sent[2].position, sent[1].position);
  for (const t of sent) assert.equal(t.at, t.serverTime + LEAD_MIN);
});

test('lead is the slowest connected member; a command never lands before a pending one', () => {
  const { w, host, guest } = party();
  const lead = () => { w.cmd(host, { type: 'seek', to: 5 }); return w.latest().at - w.now(); };
  w.report(guest, { rtt: 400 });
  assert.equal(lead(), 400);
  w.advance(1000);
  w.report(guest, { rtt: 9000 });
  assert.equal(lead(), LEAD_MAX);
  w.drop(guest);
  const pending = w.latest().at;
  w.cmd(host, { type: 'pause' });
  assert.equal(w.latest().at, pending);
  w.advance(2000);
  assert.equal(lead(), LEAD_MIN);
});

test('a command that changes nothing is accepted without a new rev', () => {
  const { w, host } = party();
  const none = (c: Command) => {
    const rev = w.latest().rev;
    assert.deepEqual(w.cmd(host, c), { ok: true });
    assert.equal(w.latest().rev, rev);
  };
  none({ type: 'play' });
  none({ type: 'continue' });
  none({ type: 'waitForAll' });
  const rev = w.latest().rev;
  w.cmd(host, { type: 'pause' });
  assert.equal(w.latest().rev, rev + 1);
  none({ type: 'pause' });
  w.advance(1000);
  none({ type: 'pause' });
});

test('seek: 0 is a position, clamps, keeps intent', () => {
  const { w, host } = party();
  w.cmd(host, { type: 'seek', to: 0 });
  assert.equal(w.latest().position, 0);
  assert.equal(w.latest().intent, true);
  w.cmd(host, { type: 'seek', to: 5000 });
  assert.equal(w.latest().position, 1000);
  w.cmd(host, { type: 'seek', to: -5 });
  assert.equal(w.latest().position, 0);
  w.cmd(host, { type: 'pause' });
  w.cmd(host, { type: 'seek', to: 30 });
  assert.equal(w.latest().intent, false);
  assert.equal(w.latest().playing, false);
  assert.equal(w.latest().position, 30);
});

test('media: new id, position 0, intending to play, its own duration', () => {
  const { w, host } = party({ startPosition: 20 });
  w.durations.set(8, 500);
  const rev = w.latest().rev;
  assert.deepEqual(w.cmd(host, { type: 'media', mediaId: 8 }), { ok: true });
  const t = w.latest();
  assert.deepEqual([t.rev > rev, t.mediaId, t.position, t.intent, t.duration], [true, 8, 0, true, 500]);
  assert.deepEqual(w.sent('members').at(-1)?.data, w.members(), 'the status change is sent at once');
  assert.equal(w.member(host)?.status, 'loading');
  w.report(host, { mediaId: 7 });
  assert.equal(w.member(host)?.status, 'loading');
});

// ---- start and status

test('start: host only, once, from the start position', () => {
  const w = world({ startPosition: 42 });
  const host = w.join('Host');
  const guest = w.join('Guest');
  w.advance(5000);
  assert.equal(w.latest().playing, false);
  assert.equal(w.latest().position, 42);
  assert.deepEqual(w.cmd(host, { type: 'play' }), { ok: false, error: 'invalid' });
  assert.equal(w.room.start(guest.id), false);
  assert.equal(w.room.status, 'waiting');
  for (const s of [host, guest]) w.report(s);
  assert.equal(w.room.start(host.id), true);
  assert.equal(w.room.status, 'started');
  assert.equal(w.latest().intent, true);
  const rev = w.latest().rev;
  assert.equal(w.room.start(host.id), false);
  assert.equal(w.latest().rev, rev);
  near(w.latest().position, 42);
  assert.equal(w.room.snapshot(guest.id).status, 'started');
});

test('a bad start position becomes 0 or the end', () => {
  for (const [given, expected] of [[NaN, 0], [-4, 0], [5000, 1000], [Infinity, 0]]) {
    assert.equal(world({ startPosition: given }).latest().position, expected);
  }
});

// ---- host drops

test('host gone 29 s keeps the role, and playback advanced meanwhile', () => {
  const { w, host, guest } = party();
  const before = w.position();
  w.drop(host);
  assert.deepEqual(w.cmd(host, { type: 'pause' }), { ok: false, error: 'notHost' });
  w.advance(29_000);
  assert.equal(w.isHost(guest), false);
  assert.deepEqual(w.back(host), { memberId: host.id, replacedSocketId: null });
  assert.deepEqual(w.hosts(), [host.id]);
  near(w.position(), before + 29);
  assert.deepEqual(w.systems(guest), []);
  w.advance(60_000);
  assert.deepEqual(w.hosts(), [host.id]);
  assert.deepEqual(w.cmd(host, { type: 'pause' }), { ok: true });
});

test('at 30 s the longest-present connected home member becomes host and playback continues', () => {
  const { w, host, guests } = party({ guests: [{ name: 'Net', home: false }, { name: 'Away' }, { name: 'A' }, { name: 'B' }] });
  const [, away, a] = guests;
  w.drop(host, away);
  w.advance(29_750);
  assert.deepEqual(w.hosts(), [host.id]);
  w.advance(250);
  assert.deepEqual(w.hosts(), [a.id]);
  assert.equal(w.latest().intent, true);
  assert.deepEqual(w.systems(a), []);
  assert.ok(!w.members().some((m) => m.id === host.id));
});

test('a replaced host returns as a guest; handOver gives the role back', () => {
  const { w, host, guest } = party();
  w.drop(host);
  w.advance(31_000);
  assert.equal(w.back(host)?.memberId, host.id);
  assert.deepEqual(w.hosts(), [guest.id]);
  assert.deepEqual(w.cmd(host, { type: 'pause' }), { ok: false, error: 'notHost' });
  assert.equal(w.room.handOver(guest.id, host.id), true);
  assert.deepEqual(w.hosts(), [host.id]);
});

test('handOver: not by a guest, not to internet, disconnected, unknown or oneself', () => {
  const { w, host, guests: [net, away, g] } = party({ guests: [{ name: 'Net', home: false }, { name: 'Away' }, { name: 'G' }] });
  w.drop(away);
  for (const to of [net.id, away.id, 'nobody', host.id]) assert.equal(w.room.handOver(host.id, to), false);
  assert.equal(w.room.handOver(g.id, g.id), false);
  assert.equal(w.room.handOver(away.id, g.id), false);
  assert.deepEqual(w.hosts(), [host.id]);
  assert.equal(w.room.handOver(host.id, g.id), true);
  assert.deepEqual(w.hosts(), [g.id]);
});

test('only internet members left: paused, Waiting for the host, reclaimed within 10 min', () => {
  const { w, host, guest: net } = party({ guests: [{ name: 'Net', home: false }] });
  w.drop(host);
  w.advance(29_750);
  assert.equal(w.latest().intent, true);
  const p = w.position();
  w.advance(250);
  assert.equal(w.latest().playing, false);
  assert.equal(w.latest().intent, false);
  near(w.latest().position, p + 0.25 + LEAD_MIN / 1000);
  assert.deepEqual(w.systems(net), [WAITING_TEXT]);
  assert.deepEqual(w.hosts(), []);
  const late = w.join('Late', false);
  assert.deepEqual(w.systems(late), [WAITING_TEXT, WAITING_TEXT], 'someone arriving is told as well');
  w.advance(9 * MIN);
  assert.equal(w.systems(net).length, 1, 'said once');
  assert.equal(w.isHost(host), false, 'an absent host past 30 s is nobody');
  assert.equal(w.back(host)?.memberId, host.id);
  assert.deepEqual(w.hosts(), [host.id]);
  assert.deepEqual(w.cmd(host, { type: 'play' }), { ok: true });
  assert.equal(w.latest().intent, true);
  w.drop(host);
  w.advance(30_000);
  assert.equal(w.systems(net).length, 2, 'a second absence is announced again');
});

test('only internet members left: the party ends at 10 min, and refuses everything', () => {
  const { w, host, guest: net } = party({ guests: [{ name: 'Net', home: false }] });
  w.drop(host);
  w.advance(10 * MIN - 250);
  assert.equal(w.room.status, 'started');
  w.advance(250);
  assert.equal(w.room.status, 'ended');
  assert.equal(w.sent('ended').length, 1);
  assert.equal(w.room.isExpired(), true);
  w.clear();
  const rev = w.latest().rev;
  assert.equal(w.back(host), null);
  assert.equal(w.room.resume(net.token, 'zz'), null);
  assert.equal(w.room.start(net.id), false);
  assert.equal(w.room.handOver(net.id, host.id), false);
  assert.deepEqual(w.cmd(host, { type: 'play' }), { ok: false, error: 'invalid' });
  assert.throws(() => w.join('New'), /ended/);
  w.report(net, { hidden: true });
  w.drop(net);
  w.room.leave(net.id);
  w.advance(5000);
  assert.deepEqual(w.emits, []);
  assert.equal(w.latest().rev, rev);
  assert.equal(w.room.snapshot(net.id).status, 'ended');
});

test('a home member who connects while nobody holds the role is promoted, still paused', () => {
  const { w, host, guests: [net, a] } = party({ guests: [{ name: 'Net', home: false }, { name: 'A' }] });
  w.drop(host);
  w.advance(20_000);
  w.drop(a);
  w.advance(32_000);
  assert.deepEqual(w.hosts(), []);
  assert.deepEqual(w.systems(net), [WAITING_TEXT]);
  w.back(a);
  assert.deepEqual(w.hosts(), [a.id]);
  assert.equal(w.latest().intent, false);
  w.back(host);
  assert.deepEqual(w.hosts(), [a.id]);
  w.advance(11 * MIN);
  assert.equal(w.room.status, 'started');
});

// ---- seats

test('a token works for 10 min after the drop; after 30 s the member is only hidden', () => {
  for (const gone of [40_000, 2 * MIN, 10 * MIN - 250]) {
    const { w, guest } = party();
    w.drop(guest);
    w.advance(29_750);
    assert.equal(w.member(guest)?.status, 'reconnecting');
    w.advance(250);
    assert.equal(w.member(guest), undefined);
    w.advance(gone - 30_000);
    assert.deepEqual(w.back(guest), { memberId: guest.id, replacedSocketId: null });
    assert.equal(w.member(guest)?.name, 'Guest');
    w.advance(MIN);
    assert.ok(w.member(guest));
  }
  const { w, guest } = party();
  w.drop(guest);
  w.advance(10 * MIN);
  assert.equal(w.back(guest), null);
});

test('the 10 min limit of a token does not depend on a tick', () => {
  const { w, guest } = party();
  w.drop(guest);
  w.skip(10 * MIN - 1);
  assert.ok(w.back(guest));
  w.drop(guest);
  w.skip(10 * MIN);
  assert.equal(w.back(guest), null);
});

test('a second drop starts a new 30 s and 10 min', () => {
  const { w, host, guest } = party();
  w.drop(host);
  w.advance(20_000);
  w.back(host);
  w.drop(host);
  w.advance(20_000);
  assert.deepEqual(w.hosts(), [host.id]);
  w.drop(guest);
  w.advance(9 * MIN);
  w.back(guest);
  w.drop(guest);
  w.advance(9 * MIN);
  assert.ok(w.back(guest));
});

test('a second socket replaces the first, whose disconnect does not mark the seat away', () => {
  const { w, host } = party();
  const old = host.socket;
  assert.deepEqual(w.back(host), { memberId: host.id, replacedSocketId: old });
  w.clear();
  w.room.disconnect(old);
  assert.deepEqual(w.emits, []);
  assert.notEqual(w.member(host)?.status, 'reconnecting');
  assert.equal(w.member(host)?.socketId, host.socket);
  w.advance(40_000);
  assert.deepEqual(w.hosts(), [host.id]);
  assert.deepEqual(w.room.resume(host.token, host.socket), { memberId: host.id, replacedSocketId: null });
});

test('one socket holds one seat', () => {
  const { w, guests: [a, b] } = party({ guests: [{ name: 'A' }, { name: 'B' }] });
  w.room.resume(b.token, a.socket);
  assert.equal(w.member(a)?.status, 'reconnecting');
  assert.equal(w.member(b)?.socketId, a.socket);
  w.room.disconnect(a.socket);
  assert.equal(w.member(b)?.status, 'reconnecting');
});

test('leave frees the seat and token at once; a leaving host is replaced at once', () => {
  const { w, host, guests: [net, a] } = party({ guests: [{ name: 'Net', home: false }, { name: 'A' }] });
  w.room.leave(host.id);
  assert.deepEqual(w.hosts(), [a.id]);
  assert.equal(w.room.resume(host.token, 'x'), null);
  assert.equal(w.latest().intent, true);
  w.room.leave('nobody');
  w.room.leave(a.id);
  assert.deepEqual(w.hosts(), []);
  assert.equal(w.latest().intent, false);
  assert.deepEqual(w.systems(net), [WAITING_TEXT]);
  w.advance(10 * MIN);
  assert.equal(w.room.status, 'ended');
});

// ---- empty rooms

test('an empty lobby expires at 30 s; one with a member does not', () => {
  const w = world();
  const a = w.join('A');
  w.advance(5 * MIN);
  assert.equal(w.room.isExpired(), false);
  w.drop(a);
  w.advance(29_750);
  assert.equal(w.room.isExpired(), false);
  w.advance(250);
  assert.equal(w.room.isExpired(), true);
  assert.equal(w.room.status, 'ended');

  const never = world();
  never.advance(29_999);
  assert.equal(never.room.isExpired(), false);
  never.skip(1);
  assert.equal(never.room.isExpired(), true, 'also before the tick');
});

test('a started room with everyone gone expires after 10 min', () => {
  const { w, host, guest } = party();
  w.drop(host, guest);
  w.advance(10 * MIN - 250);
  assert.equal(w.room.isExpired(), false);
  w.advance(250);
  assert.equal(w.room.isExpired(), true);
  assert.equal(w.back(guest), null);
});

test('everyone gone 12 s: still playing on return, no press needed', () => {
  const { w, host, guest } = party();
  const p = w.position();
  w.drop(host, guest);
  w.advance(12_000);
  w.back(guest);
  w.back(host);
  assert.equal(w.latest().intent, true);
  near(w.position(), p + 12);
  assert.deepEqual(w.hosts(), [host.id]);
  w.advance(60_000);
  assert.equal(w.latest().intent, true);
  assert.deepEqual(w.systems(guest), []);
});

test('gone over 30 s: paused where the last member left, role reserved for the host', () => {
  const { w, host, guest } = party({ startPosition: 100 });
  w.drop(host);
  w.advance(10_000);
  const p = w.position();
  w.drop(guest);
  w.advance(29_750);
  assert.equal(w.latest().intent, true);
  w.advance(250);
  assert.equal(w.latest().intent, false);
  assert.equal(w.latest().playing, false);
  near(w.latest().position, p);
  const rev = w.latest().rev;
  w.advance(MIN);
  assert.equal(w.latest().rev, rev);
  w.back(guest);
  assert.deepEqual(w.systems(guest), [WAITING_TEXT]);
  assert.deepEqual(w.hosts(), []);
  assert.deepEqual(w.cmd(guest, { type: 'play' }), { ok: false, error: 'notHost' });
  w.advance(7 * MIN);
  assert.deepEqual(w.hosts(), []);
  w.back(host);
  assert.deepEqual(w.hosts(), [host.id]);
  assert.equal(w.isHost(guest), false);
  near(w.latest().position, p);
  assert.deepEqual(w.systems(guest), [WAITING_TEXT]);
});

test('host at 9 min is still host when everyone was gone', () => {
  const { w, host, guest } = party();
  w.drop(guest, host);
  w.advance(9 * MIN);
  w.back(host);
  assert.deepEqual(w.hosts(), [host.id]);
});

test('reserved role: at 10 min a waiting home guest is promoted', () => {
  const { w, host, guest } = party();
  w.drop(host, guest);
  w.advance(MIN);
  w.back(guest);
  w.advance(9 * MIN - 250);
  assert.deepEqual(w.hosts(), []);
  w.advance(250);
  assert.deepEqual(w.hosts(), [guest.id]);
  assert.equal(w.back(host), null);
  w.advance(20 * MIN);
  assert.equal(w.room.status, 'started');
});

test('reserved role: at 10 min with only internet members the party ends', () => {
  const { w, host, guest } = party({ guests: [{ name: 'Net', home: false }] });
  w.drop(host, guest);
  w.advance(MIN);
  w.back(guest);
  w.advance(9 * MIN);
  assert.equal(w.room.status, 'ended');
});

test('a guest whose token outlives the reservation still finds the room, and is promoted', () => {
  const { w, host, guest } = party();
  w.drop(host);
  w.advance(20_000);
  w.drop(guest);
  w.advance(10 * MIN - 10_000);
  assert.equal(w.room.status, 'started');
  assert.equal(w.back(guest)?.memberId, guest.id);
  assert.deepEqual(w.hosts(), [guest.id]);
});

test('role reserved while the room was empty under 30 s: keeps playing, pauses if the host stays away', () => {
  const setup = () => {
    const p = party({ guests: [{ name: 'Net', home: false }] });
    p.w.drop(p.host);
    p.w.advance(8000);
    p.w.drop(p.guest);          // empty from 8 s
    p.w.advance(25_000);        // the host is reserved at 30 s
    p.w.back(p.guest);          // empty for 25 s
    return p;
  };
  const a = setup();
  a.w.advance(2000);
  assert.deepEqual(a.w.hosts(), []);
  assert.equal(a.w.latest().intent, true);
  a.w.back(a.host);
  a.w.advance(MIN);
  assert.deepEqual(a.w.hosts(), [a.host.id]);
  assert.equal(a.w.latest().intent, true, 'a network blip costs nobody a press');
  assert.deepEqual(a.w.systems(a.guest), []);

  const b = setup();
  const p = b.w.position();
  b.w.advance(5000);
  assert.equal(b.w.latest().intent, false);
  near(b.w.latest().position, p + 5 + LEAD_MIN / 1000);
  assert.deepEqual(b.w.systems(b.guest), [WAITING_TEXT]);
  assert.deepEqual(b.w.hosts(), []);
});

test('an emptied room pauses where the last member left even if the film ended meanwhile', () => {
  const { w, host, guest } = party({ duration: 60 });
  w.cmd(host, { type: 'seek', to: 45 });
  w.advance(1000);
  for (const s of [host, guest]) w.report(s);
  w.advance(1000);
  const p = w.position();
  w.drop(host, guest);
  w.advance(29_000);
  assert.equal(w.latest().position, 60);
  w.advance(1000);
  near(w.latest().position, p);
  assert.equal(w.latest().intent, false);
});

test('a seek just before the last member left is kept; a paused room stays as it is', () => {
  const { w, host, guest } = party();
  w.drop(guest);
  w.cmd(host, { type: 'seek', to: 500 });
  w.drop(host);
  w.advance(31_000);
  assert.equal(w.latest().intent, false);
  assert.equal(w.latest().position, 500);

  const q = party();
  q.w.cmd(q.host, { type: 'pause' });
  const rev = q.w.latest().rev;
  q.w.drop(q.host, q.guest);
  q.w.advance(MIN);
  assert.equal(q.w.latest().rev, rev);
});

test('every emptying is judged on its own', () => {
  const { w, host } = party({ guests: [] });
  w.drop(host);
  w.advance(20_000);
  w.back(host);
  w.advance(5000);
  w.drop(host);
  const p = w.position();
  w.advance(20_000);
  assert.equal(w.latest().intent, true);
  w.advance(10_000);
  near(w.latest().position, p);
});

// ---- duration and end

test('duration 0 means no clamp and no end', () => {
  const { w, host } = party({ duration: 0 });
  w.cmd(host, { type: 'seek', to: 50_000 });
  assert.equal(w.latest().position, 50_000);
  w.advance(1000);
  for (const bad of [NaN, -5, Infinity]) {
    w.durations.set(7, bad);
    w.advance(MIN);
    assert.equal(w.latest().duration, 0);
    assert.equal(w.latest().intent, true);
  }
});

test('a duration that becomes known is a new rev copying everything else', () => {
  const { w, host } = party({ duration: 0 });
  const before = w.latest();
  w.clear();
  w.durations.set(7, 1508.5);
  w.advance(250);
  const t = w.latest();
  assert.equal(w.sent('timeline').length, 1);
  assert.deepEqual({ ...t, serverTime: 0 }, { ...before, rev: before.rev + 1, duration: 1508.5, serverTime: 0 });
  w.clear();
  w.advance(1750);
  assert.equal(w.sent('timeline').length, 0, 'no second rev');
  w.durations.set(7, 0);
  w.advance(1000);
  assert.equal(w.latest().duration, 1508.5, 'a known duration is not forgotten');
  // Paused beyond the new end: the position is clamped.
  w.cmd(host, { type: 'seek', to: 1400 });
  w.cmd(host, { type: 'pause' });
  w.advance(1000);
  w.durations.set(7, 1000);
  w.advance(250);
  assert.equal(w.latest().position, 1000);
});

test('duration learned in the lobby', () => {
  const w = world({ duration: 0, startPosition: 30 });
  w.join('A');
  w.durations.set(7, 90);
  w.advance(250);
  assert.equal(w.latest().duration, 90);
  assert.equal(w.latest().position, 30);
});

test('the timeline stops at the duration from tick, stays there, and play restarts', () => {
  const { w, host, guest } = party({ duration: 60 });
  w.cmd(host, { type: 'seek', to: 58 });
  w.advance(1000);
  for (const s of [host, guest]) w.report(s);
  w.advance(5000);
  for (const s of [host, guest]) w.report(s, { ended: true, position: 60, stalled: false });
  const t = w.latest();
  assert.deepEqual([t.playing, t.intent, t.position], [false, false, 60]);
  assert.ok(t.at <= w.now());
  w.advance(5000);
  assert.equal(w.latest().rev, t.rev);
  assert.equal(w.member(guest)?.status, 'insync', 'ended is not stalled');
  w.cmd(host, { type: 'play' });
  assert.equal(w.latest().intent, true);
  assert.equal(w.latest().position, 0);
});

test('play pressed after the end but before the tick restarts', () => {
  const { w, host, guest } = party({ duration: 60 });
  w.cmd(host, { type: 'seek', to: 59.9 });
  w.advance(150);
  for (const s of [host, guest]) w.report(s);
  w.skip(5000);
  w.cmd(host, { type: 'play' });
  assert.equal(w.latest().intent, true);
  assert.equal(w.latest().position, 0);
});

// ---- broadcasts and snapshot

test('timeline is sent on change and every 2 s, paused and in the lobby too', () => {
  const lobby = world();
  lobby.join('A');
  lobby.clear();
  lobby.advance(10_000);
  assert.equal(lobby.sent('timeline').length, 5);

  const { w, host } = party();
  w.advance(2000);
  w.clear();
  w.advance(10_000);
  assert.equal(w.sent('timeline').length, 5);
  w.cmd(host, { type: 'pause' });
  assert.equal(w.sent('timeline').length, 6);
  w.clear();
  w.advance(10_000);
  const sent = w.sent('timeline');
  assert.equal(sent.length, 5);
  for (const e of sent) {
    const t = e.data as Timeline;
    assert.equal(e.to, 'all');
    assert.equal(t.serverTime, e.at, 'serverTime is the send time');
    assert.equal(t.rev, w.latest().rev);
  }
});

test('a snapshot carries the active and every pending step, in order', () => {
  const { w, host, guest } = party();
  w.report(guest, { rtt: 1000 });
  const before = w.latest().rev;
  w.cmd(host, { type: 'pause' });
  w.skip(100);
  w.cmd(host, { type: 'seek', to: 70 });
  const s = w.room.snapshot(guest.id);
  assert.deepEqual(s.timelines.map((t) => t.rev), [before, before + 1, before + 2]);
  assert.ok(s.timelines.every((t) => t.serverTime === w.now()));
  assert.deepEqual([s.isHost, s.status, s.requests], [false, 'started', []]);
  const q = new TimelineQueue();
  s.timelines.forEach((t) => assert.equal(q.accept(t), true));
  assert.equal(q.active(w.now())?.rev, before);
  w.advance(950);
  assert.deepEqual(w.timelines().map((t) => t.rev), [before + 1, before + 2]);
  w.advance(1000);
  assert.deepEqual(w.timelines().map((t) => t.rev), [before + 2]);
});

test('a new step drops pending steps at or after its moment', () => {
  const { w, host, guest } = party();
  w.report(guest, { rtt: 1000 });
  w.cmd(host, { type: 'pause' });
  w.report(guest, { rtt: 10 });
  w.cmd(host, { type: 'seek', to: 70 });
  assert.equal(w.timelines().length, 2);
  assert.equal(w.latest().position, 70);
  assert.equal(w.latest().intent, false);
});

test('what is emitted or returned is a copy', () => {
  const { w, host } = party();
  w.cmd(host, { type: 'pause' });
  w.join('New');
  assert.ok(w.sent('timeline').length && w.sent('members').length);
  const good = JSON.stringify([w.timelines(), w.members()]);
  for (const e of w.emits) {
    for (const o of [e.data].flat() as Record<string, unknown>[]) for (const k of Object.keys(o)) o[k] = 'broken';
  }
  const s = w.room.snapshot(host.id);
  for (const o of [...s.timelines, ...s.members] as unknown as Record<string, unknown>[]) for (const k of Object.keys(o)) o[k] = 'broken';
  s.timelines.length = 0;
  s.members.length = 0;
  assert.equal(JSON.stringify([w.timelines(), w.members()]), good);
});

// ---- marks are judged by stored times, not by when a tick runs

/** Between ticks, so nothing has run at the mark itself. */
function offGrid(o: Parameters<typeof party>[0] = {}) {
  const p = party(o);
  p.w.advance(100);
  return p;
}

test('off the grid: everyone gone, a guest back at 30.1 s before the tick finds the room paused and the role reserved', () => {
  const { w, host, guest } = offGrid();
  const p = w.position();
  w.drop(host, guest);
  w.advance(30_100);
  w.back(guest);
  assert.deepEqual(w.hosts(), []);
  assert.equal(w.latest().intent, false);
  near(w.latest().position, p);
  assert.deepEqual(w.systems(guest), [WAITING_TEXT]);
  w.back(host);
  assert.deepEqual(w.hosts(), [host.id]);
});

test('off the grid: the same with no tick for 45 s', () => {
  const { w, host, guest } = offGrid();
  const p = w.position();
  w.drop(host, guest);
  w.skip(45_000);
  w.back(guest);
  assert.deepEqual(w.hosts(), []);
  assert.equal(w.latest().intent, false);
  near(w.latest().position, p);
});

test('off the grid: a guest connected at 30.0 s who drops 50 ms later was made host', () => {
  const { w, host, guest } = offGrid();
  w.drop(host);
  w.advance(30_050);
  w.drop(guest);
  assert.deepEqual(w.hosts(), [guest.id]);
  w.advance(3000);
  w.back(guest);
  w.back(host);
  assert.deepEqual(w.hosts(), [guest.id]);
  assert.equal(w.latest().intent, true);
});

test('off the grid: a host resuming at 30.1 s has lost the role to a connected guest', () => {
  const { w, host, guest } = offGrid();
  w.drop(host);
  w.advance(30_100);
  w.back(host);
  assert.deepEqual(w.hosts(), [guest.id]);
});

test('off the grid: every entry point sees the marks that passed', () => {
  const ways: [string, (p: ReturnType<typeof offGrid>) => void][] = [
    ['command', (p) => assert.deepEqual(p.w.cmd(p.guest, { type: 'pause' }), { ok: true })],
    ['report', (p) => p.w.report(p.guest)],
    ['handOver', (p) => assert.equal(p.w.room.handOver(p.guest.id, p.guests[1].id), true)],
    ['leave', (p) => p.w.room.leave(p.guest.id)],
    ['disconnect', (p) => p.w.drop(p.guests[1])],
    ['addMember', (p) => p.w.join('New')],
    ['resume', (p) => p.w.back(p.guests[1])],
    ['tick', (p) => p.w.room.tick()],
  ];
  for (const [name, act] of ways) {
    const p = offGrid({ guests: [{ name: 'A' }, { name: 'B' }] });
    p.w.drop(p.host);
    p.w.skip(40_000);
    act(p);
    const expected = name === 'handOver' || name === 'leave' ? p.guests[1].id : p.guest.id;
    assert.deepEqual(p.w.hosts(), [expected], name);
  }
  const w = world();
  const host = w.join('H');
  const guest = w.join('G');
  w.drop(host);
  w.skip(40_000);
  assert.equal(w.room.start(guest.id), true, 'start');
});

test('off the grid: a late settle pauses at the moment of the mark, not at its own', () => {
  const { w, host } = offGrid({ guests: [{ name: 'Net', home: false }] });
  const p = w.position();
  w.drop(host);
  w.skip(90_000);
  w.room.tick();
  near(w.latest().position, p + 30 + LEAD_MIN / 1000);
  assert.equal(w.latest().at, w.now() - 60_000 + LEAD_MIN);
});

test('off the grid: marks that passed together are processed in time order', () => {
  // Host mark at 30 s promotes the guest; it then drops unseen by a tick and the room is empty from 40 s.
  const { w, host, guest } = offGrid();
  w.drop(host);
  w.skip(40_000);
  const p = w.position();
  w.drop(guest);
  w.skip(9 * MIN);
  w.back(host);
  assert.deepEqual(w.hosts(), [], 'reserved for the guest, host since 30 s');
  near(w.latest().position, p);
  w.back(guest);
  assert.deepEqual(w.hosts(), [guest.id]);
});

test('off the grid: the last token is counted from when it ended, not from the late settle', () => {
  const { w, host, guest } = party();
  w.drop(guest);
  w.skip(9 * MIN + 45_000);
  w.room.leave(host.id);
  w.skip(MIN);
  assert.equal(w.room.isExpired(), true);
});

test('off the grid: a late pause uses the lead of its own moment', () => {
  const { w, host, guest: net } = party({ guests: [{ name: 'Net', home: false }] });
  w.drop(host);
  w.skip(29_000);
  w.report(net, { rtt: 700 });
  w.skip(21_000);
  w.room.tick();
  assert.equal(w.latest().intent, false);
  assert.equal(w.latest().at, w.now() - 20_000 + 700);
});

test('a host promoted at the 10 min mark who leaves later starts a new 10 min', () => {
  const { w, host, guests: [net, b] } = party({ guests: [{ name: 'Net', home: false }, { name: 'B' }] });
  w.drop(host, net, b);
  w.advance(MIN);
  w.back(b);
  w.back(net);
  w.advance(9 * MIN);
  assert.deepEqual(w.hosts(), [b.id]);
  w.room.leave(b.id);
  assert.equal(w.room.status, 'started');
  w.advance(10 * MIN - 250);
  assert.equal(w.room.status, 'started');
  w.advance(250);
  assert.equal(w.room.status, 'ended');
});

test('an internet member returning after the 10 min of the host ends the party and gets no seat', () => {
  const { w, host, guest: net } = party({ guests: [{ name: 'Net', home: false }] });
  w.drop(host);
  w.advance(20_000);
  w.drop(net);
  w.advance(10 * MIN - 10_000);
  assert.equal(w.room.status, 'started');
  assert.equal(w.back(net), null);
  assert.equal(w.room.status, 'ended');
});

test('a film found to be shorter than where it plays ends in the same tick', () => {
  const { w, host, guest } = party({ duration: 0 });
  w.cmd(host, { type: 'seek', to: 20 });
  w.ready(host, guest);
  w.advance(5000);
  w.durations.set(7, 22);
  w.room.tick();
  assert.equal(w.latest().position, 22);
  assert.equal(w.latest().intent, false);
});

// ---- held home seats

test('a held home seat at the 30 s mark of the host: no pause, promoted when it returns', () => {
  const { w, host, guests: [net, b] } = party({ guests: [{ name: 'Net', home: false }, { name: 'B' }] });
  w.drop(host);
  w.advance(29_900);
  w.drop(b);
  w.advance(20_000);
  assert.equal(w.latest().intent, true);
  assert.deepEqual(w.hosts(), []);
  assert.deepEqual(w.systems(net), []);
  w.back(b);
  assert.deepEqual(w.hosts(), [b.id]);
  w.advance(MIN);
  assert.equal(w.latest().intent, true);
  assert.deepEqual(w.systems(net), []);
});

test('a held home seat that lapses: open and paused then, with internet members', () => {
  const { w, host, guests: [net, b] } = party({ guests: [{ name: 'Net', home: false }, { name: 'B' }] });
  w.drop(host);
  w.advance(20_000);
  w.drop(b);
  w.advance(29_750);
  assert.equal(w.latest().intent, true);
  w.advance(250);
  assert.equal(w.latest().intent, false);
  assert.deepEqual(w.systems(net), [WAITING_TEXT]);
  w.back(b);
  assert.deepEqual(w.hosts(), [b.id], 'open, so the next home member takes it');
});

test('a held home seat that lapses with nobody connected: reserved for the host', () => {
  const { w, host, guest } = party();
  w.drop(host);
  w.advance(20_000);
  w.drop(guest);
  w.advance(15_000);
  assert.deepEqual(w.hosts(), []);
  w.advance(15_000);
  w.back(guest);
  assert.deepEqual(w.hosts(), [], 'lapsed at 50 s');
  w.back(host);
  assert.deepEqual(w.hosts(), [host.id]);
});

test('undecided and everyone gone: whichever home member returns first in time is host', () => {
  for (const first of ['guest', 'host'] as const) {
    const p = party();
    p.w.drop(p.host);
    p.w.advance(20_000);
    p.w.drop(p.guest);
    p.w.advance(13_000);
    p.w.back(p[first]);
    assert.deepEqual(p.w.hosts(), [p[first].id]);
    assert.equal(p.w.latest().intent, true);
  }
});

test('the host leaves while the only home guest refreshes: no pause unless its seat lapses', () => {
  const setup = () => {
    const p = party({ guests: [{ name: 'Net', home: false }, { name: 'B' }] });
    p.w.drop(p.guests[1]);
    p.w.advance(2000);
    p.w.room.leave(p.host.id);
    return p;
  };
  const a = setup();
  assert.equal(a.w.latest().intent, true);
  a.w.advance(2000);
  a.w.back(a.guests[1]);
  assert.deepEqual(a.w.hosts(), [a.guests[1].id]);
  assert.equal(a.w.latest().intent, true);
  assert.deepEqual(a.w.systems(a.guest), []);

  const b = setup();
  b.w.advance(27_750);
  assert.equal(b.w.latest().intent, true);
  b.w.advance(250);
  assert.equal(b.w.latest().intent, false);
  assert.deepEqual(b.w.systems(b.guest), [WAITING_TEXT]);

  const c = setup();
  c.w.room.leave(c.guests[1].id);
  assert.equal(c.w.latest().intent, false, 'the held seat was given up');
});

test('at 10 min a held home seat keeps the party; it ends when that lapses', () => {
  const setup = () => {
    const p = party({ guests: [{ name: 'Net', home: false }, { name: 'B' }] });
    const [net, b] = p.guests;
    p.w.drop(p.host, net, b);
    p.w.advance(MIN);
    p.w.back(b);
    p.w.back(net);
    p.w.advance(9 * MIN - 2000);
    p.w.drop(b);
    p.w.advance(5000);
    return { ...p, b };
  };
  const x = setup();
  assert.equal(x.w.room.status, 'started');
  assert.deepEqual(x.w.hosts(), []);
  x.w.back(x.b);
  assert.deepEqual(x.w.hosts(), [x.b.id]);

  const y = setup();
  y.w.advance(24_750);
  assert.equal(y.w.room.status, 'started');
  y.w.advance(250);
  assert.equal(y.w.room.status, 'ended');
});

// ---- rulings

test('lobby: the role is never reserved; the next connected home member gets it at once', () => {
  const w = world();
  const h = w.join('H');
  const net = w.join('Net', false);
  const g = w.join('G');
  w.drop(g);
  w.advance(1000);
  w.drop(h);
  w.advance(8000);
  w.drop(net);
  w.advance(25_000);            // the host's mark passes with nobody connected, the lobby still lives
  w.back(g);
  assert.deepEqual(w.hosts(), [g.id]);
  assert.equal(w.room.status, 'waiting');
  w.back(h);
  assert.deepEqual(w.hosts(), [g.id]);
  assert.equal(w.room.start(g.id), true);
});

test('a room without remaining tokens expires 30 s later, started or not', () => {
  const { w, host, guest } = party();
  w.room.leave(guest.id);
  w.advance(MIN);
  assert.equal(w.room.isExpired(), false);
  w.room.leave(host.id);
  w.advance(29_750);
  assert.equal(w.room.isExpired(), false);
  w.advance(250);
  assert.equal(w.room.isExpired(), true);
  assert.equal(w.room.status, 'ended');

  const p = party();               // counted from the last token, which here dies by age
  p.w.drop(p.guest);
  p.w.advance(9 * MIN + 45_000);
  p.w.room.leave(p.host.id);
  p.w.advance(44_750);
  assert.equal(p.w.room.isExpired(), false);
  p.w.advance(250);
  assert.equal(p.w.room.isExpired(), true);

  const q = party();
  q.w.room.leave(q.guest.id);
  q.w.room.leave(q.host.id);
  q.w.advance(20_000);
  const n = q.w.join('New');
  q.w.advance(MIN);
  assert.deepEqual(q.w.hosts(), [n.id]);
  assert.equal(q.w.room.isExpired(), false);
});

test('isExpired does not need a tick', () => {
  const { w, host, guest } = party();
  w.room.leave(guest.id);
  w.room.leave(host.id);
  w.skip(29_999);
  assert.equal(w.room.isExpired(), false);
  w.skip(1);
  assert.equal(w.room.isExpired(), true);
});

test('lead ignores silent, hidden, blocked, cannotPlay and reconnected members', () => {
  const lead = (p: ReturnType<typeof party>) => {
    p.w.cmd(p.host, { type: 'seek', to: 5 });
    return p.w.latest().at - p.w.now();
  };
  for (const flag of ['hidden', 'blocked', 'cannotPlay'] as const) {
    const p = party();
    p.w.report(p.guest, { rtt: 700, [flag]: true });
    assert.equal(lead(p), LEAD_MIN, flag);
  }
  const heard = party();
  heard.w.report(heard.guest, { rtt: 700 });
  heard.w.advance(3000);
  assert.equal(lead(heard), 700);
  const silent = party();
  silent.w.report(silent.guest, { rtt: 700 });
  silent.w.advance(3001);
  assert.equal(lead(silent), LEAD_MIN);
  const back = party();
  back.w.report(back.guest, { rtt: 700 });
  back.w.drop(back.guest);
  back.w.back(back.guest);
  assert.equal(lead(back), LEAD_MIN);
  back.w.report(back.guest, { rtt: null as never });
  assert.equal(lead(back), LEAD_MIN, 'the old rtt is gone');
  const missing = party();
  missing.w.report(missing.guest, { rtt: 700 });
  missing.w.report(missing.guest, { rtt: null as never });
  assert.equal(lead(missing), 700, 'a report without rtt keeps the last one of this connection');
});

test('longest present: a released seat that returns starts over, a held one does not', () => {
  for (const [gone, expected] of [[40_000, 1], [20_000, 0]]) {
    const { w, host, guests } = party({ guests: [{ name: 'B' }, { name: 'C' }] });
    w.drop(guests[0]);
    w.advance(gone);
    w.back(guests[0]);
    w.drop(host);
    w.advance(30_000);
    assert.deepEqual(w.hosts(), [guests[expected].id]);
    assert.deepEqual(names(w), ['B', 'C']);
  }
});

// ---- random sequences

function random(seed: number) {
  let s = seed;
  return () => {
    s = (s + 0x6d2b79f5) | 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** One random action on one random seat. Returns after it was applied; ended rooms refuse. */
function act(w: W, seats: Seat[], r: () => number) {
  const x = r();
  const y = r();
  const p = seats[Math.floor(y * seats.length)];
  const q = seats[Math.floor(r() * seats.length)];
  const to = r() * 130;
  const home = r() < 0.6;
  if (!p || (x < 0.08 && seats.length < 6)) {
    try {
      seats.push(w.join('n', home));
    } catch (e) {
      assert.match(String(e), /party ended/);
    }
  } else if (x < 0.32) w.drop(p);
  else if (x < 0.52) w.back(p);
  else if (x < 0.55) w.room.leave(p.id);
  else if (x < 0.60) w.room.handOver(p.id, q.id);
  else if (x < 0.68) w.room.start(p.id);
  else if (x < 0.84) w.cmd(p, to < 45 ? { type: 'play' } : to < 60 ? { type: 'pause' } : to < 122 ? { type: 'seek', to } : { type: 'media', mediaId: 7 });
  else w.report(p, { rtt: to * 4, hidden: !home });
}

/** Mostly seconds, sometimes most of a minute or several. */
const gap = (r: () => number) => {
  const x = r();
  return Math.floor(r() * (x < 0.5 ? 4000 : x < 0.85 ? 35_000 : x < 0.97 ? 120_000 : 8 * MIN));
};

test('the same events give the same room whether it ticks every 250 ms, every 4 s or never', () => {
  const seen = { ended: 0, started: 0, hosts: 0 };
  for (let seed = 1; seed <= 300; seed++) {
    // A server blocked for seconds excuses members the room waits for, so there everyone is ready at once and
    // no wait lasts. Ticks up to 1 s apart give the same room with the waits as they come.
    const run = (tick: number | 'marks', ready: boolean) => {
      const r = random(seed);
      const w = world({ duration: 120, tick });
      const seats: Seat[] = [];
      const trace: unknown[] = [];
      seats.push(w.join('A'), w.join('B', seed % 3 > 0), w.join('C', false));
      if (seed % 4) w.room.start(seats[0].id); // the others stay a lobby until somebody starts
      if (ready) w.readyAgain(seats);
      for (let i = 0; i < 60; i++) {
        w.advance(gap(r));
        w.room.tick(); // reports are made from what the room shows
        if (ready) w.readyAgain(seats);
        act(w, seats, r);
        if (ready) w.readyAgain(seats);
        if (i === 59) w.room.tick();
        const t = w.latest();
        trace.push({ i, hosts: w.hosts(), status: w.room.status, playing: t.playing, intent: t.intent, rev: t.rev, at: t.at, position: w.position(), members: names(w) });
      }
      return trace as { i: number; hosts: string[]; status: string; position: number }[];
    };
    const often = run(250, true);
    const pairs = [[run(4000, true), often], [run(Infinity, true), often]];
    if (seed % 4 === 1) {
      const waits = run(250, false);
      pairs.push([run(1000, false), waits], [run('marks', false), waits]);
    }
    for (const [other, base] of pairs) {
      other.forEach((o, i) => {
        near(o.position, base[i].position, 0.001);
        assert.deepEqual({ ...o, position: 0 }, { ...base[i], position: 0 }, `seed ${seed}`);
      });
    }
    if (often[often.length - 1].status === 'ended') seen.ended++;
    if (often.some((o) => o.status === 'started')) seen.started++;
    if (new Set(often.map((o) => o.hosts[0])).size > 2) seen.hosts++;
  }
  assert.ok(seen.started > 200 && seen.ended > 20 && seen.hosts > 50, JSON.stringify(seen));
});

test('random actions: roles, emptiness, rev and position stay consistent', () => {
  interface Inside {
    hostState: string; hostId: string | null;
    seats: { emptiedAt: number | null; connected(): { home: boolean }[]; byId(id: string): { home: boolean } | undefined };
  }
  let checks = 0;
  for (let seed = 1; seed <= 500; seed++) {
    const r = random(seed * 7919);
    const w = world({ duration: r() < 0.5 ? 0 : 120 });
    const seats = [w.join('A')];
    if (seed % 4) w.room.start(seats[0].id);
    let rev = 0;
    for (let i = 0; i < 100 && w.room.status !== 'ended'; i++) {
      if (r() < 0.02) w.durations.set(7, 100);
      act(w, seats, r);
      for (const step of [0, 1]) {
        if (step) w.advance(gap(r));
        if ((w.room.status as string) === 'ended') break;
        const inside = w.room as unknown as Inside;
        const connected = inside.seats.connected();
        const where = `seed ${seed} action ${i}`;
        if (inside.hostState === 'held') {
          assert.equal(inside.seats.byId(inside.hostId ?? '')?.home, true, where);
          assert.deepEqual(w.hosts(), [inside.hostId], where);
        } else {
          assert.deepEqual(w.hosts(), [], where);
          if (inside.hostState !== 'reserved') assert.ok(!connected.some((m) => m.home), where);
        }
        assert.equal(inside.seats.emptiedAt === null, connected.length > 0, where);
        const t = w.latest();
        assert.ok(t.rev >= rev, where);
        rev = t.rev;
        assert.ok(Number.isFinite(t.position) && Number.isFinite(t.at) && Number.isFinite(w.position()) && w.position() >= 0, where);
        const steps = w.timelines();
        for (let j = 1; j < steps.length; j++) assert.ok(steps[j].at > steps[j - 1].at, where);
        checks++;
      }
    }
  }
  assert.ok(checks > 10_000, String(checks));
});
