// Parties on real sockets. Nothing here knows how the server does it, except that time can be moved on.
import test, { describe } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import path from 'node:path';
import { PROTOCOL, type PublicMember, type Timeline } from '../../lib/party/protocol';
import type { ChatMessage } from '../../lib/party/server';
import { FILM, on, party, sleep, startServer, type Client, type SeatAck } from './sockets';

describe('party on sockets', { concurrency: 8 }, () => {
  // ---- timeline, commands

  on('the seat has everything, and both members get the same timeline', async (s) => {
    const host = await s.client();
    const a = await host.create({ startPosition: 30 });
    assert.equal(a.ok, true);
    assert.match(a.code, /^[A-HJ-NP-Z2-9]{6}$/);
    assert.match(a.token, /^[0-9a-f]{32}$/);
    assert.equal(a.snapshot.isHost, true);
    assert.equal(a.snapshot.status, 'waiting');
    assert.deepEqual([a.snapshot.timelines[0].mediaId, a.snapshot.timelines[0].position, a.snapshot.timelines[0].duration], [FILM, 30, 1000]);
    assert.deepEqual([a.messages, a.snapshot.requests], [[], []]);
    const guest = await s.client();
    const b = await guest.join(a.code.toLowerCase(), 'Ann');
    assert.equal(b.snapshot.isHost, false);
    assert.deepEqual(b.snapshot.members.map((m) => [m.name, m.isHost, m.home, m.socketId]), [['Host', true, true, host.socket.id], ['Ann', false, true, guest.socket.id]]);
    assert.notEqual(a.token, b.token);
    await host.ask('party:start');
    await guest.receive('party:started');
    for (const c of [host, guest]) await c.until(() => c.timeline()?.gathering);
    assert.deepEqual(host.timeline(), guest.timeline());
    const status = await host.until(() => host.members().length === 2 && host.members());
    assert.deepEqual(status, guest.members());
  });

  on('tokens go to their owner only', async (s) => {
    const { host, guest } = await party(s, { started: true });
    await host.ask('party:chat', { text: 'hi' });
    await guest.receive('party:message');
    const info = await guest.ask('party:info', { code: host.code });
    assert.ok(!JSON.stringify([guest.events, info, await guest.ask('party:list')]).includes(host.token));
    assert.ok(!JSON.stringify(host.events).includes(guest.token));
  });

  on('a command takes effect 150-1000 ms ahead, in whole ms, for both', async (s) => {
    const { host, guest } = await party(s, { started: true });
    host.report(); guest.report();
    await host.until(() => host.timeline().playing);
    await sleep(1200);
    const sent = s.now();
    assert.deepEqual(await host.command({ type: 'pause' }), { ok: true });
    const answered = s.now();
    const t = await guest.until(() => !guest.timeline().playing && guest.timeline());
    assert.ok(Number.isInteger(t.at) && Number.isInteger(t.serverTime));
    assert.ok(t.at - answered >= 150 - (answered - sent) - 1 && t.at - sent <= 1000 + (answered - sent), `${t.at - sent}`);
    assert.ok(t.at > answered, 'still to come when the host hears about it');
    assert.equal(host.timeline().at, t.at);
  });

  on('the timeline is sent every 2 s, and a wait ends at its own moment', async (s) => {
    const { host, guest } = await party(s, { started: true });
    host.report(); guest.report();
    await host.until(() => host.timeline().playing);
    const n = guest.got('party:timeline').length;
    await sleep(4300);
    const more = guest.got('party:timeline').length - n;
    assert.ok(more >= 2 && more <= 3, `${more}`);
  });

  on('a repeated command id is accepted and does nothing', async (s) => {
    const { host } = await party(s, { started: true });
    await host.command({ type: 'seek', to: 50 }, 'same');
    const { rev } = await host.until(() => host.timeline().position === 50 && host.timeline());
    assert.deepEqual(await host.command({ type: 'seek', to: 90 }, 'same'), { ok: true });
    await sleep(100);
    assert.deepEqual([host.timeline().rev, host.timeline().position], [rev, 50]);
  });

  on('ping answers in whole milliseconds of the server clock', async (s) => {
    const c = await s.client();
    for (const args of [[], [{}], [null]]) {
      const before = s.now();
      const a = await c.ask('party:ping', ...args);
      assert.ok(a.ok && Number.isInteger(a.serverTime));
      assert.ok((a.serverTime as number) >= before - 1 && (a.serverTime as number) <= s.now() + 1);
    }
  });

  on('what time causes is sent at its moment, not at the next tick', async (s) => {
    await Promise.all([0, 83, 166].map(async (delay) => {
      const host = await s.client();
      await host.create();
      await sleep(delay);
      await host.ask('party:start');
      host.report();
      const heard = await host.until(() => host.events.find((e) => e.event === 'party:timeline' && (e.data as Timeline).position === 1));
      const { at, playing } = heard.data as Timeline;
      assert.equal(playing, false);
      assert.ok(heard.at - at >= -1 && heard.at - at < 120, `${heard.at - at}`);
    }));
  }, { durationOf: () => 1 });

  on('a party that nobody is connected to speaks to nobody', async (s) => {
    const { host } = await party(s, { guests: 0, started: true });
    const stranger = await s.client();
    const old = await s.client(s.origin, { auth: {} });
    host.socket.disconnect();
    await sleep(50);
    await s.skip(40_000);
    await sleep(2100);
    assert.deepEqual([...stranger.events, ...old.events], []);
  });

  on('the clock never goes back', async (s) => {
    const c = await s.client();
    const before = (await c.ask('party:ping')).serverTime as number;
    await s.skip(-5000, 0);
    assert.ok(((await c.ask('party:ping')).serverTime as number) >= before);
  });

  // ---- host only

  on('start, command, approve, decline and handOver are for the host only', async (s) => {
    const { host, guest } = await party(s);
    assert.equal((await guest.ask('party:start')).error, 'notHost');
    assert.equal((await host.ask('party:start')).ok, true);
    assert.equal((await host.ask('party:start')).ok, true, 'again, after a lost answer');
    assert.equal(host.got('party:started').length, 1);
    const rev = host.timeline().rev;
    for (const c of [{ type: 'play' }, { type: 'pause' }, { type: 'seek', to: 5 }, { type: 'media', mediaId: 8 }, { type: 'media', mediaId: 999 }, { type: 'continue' }]) {
      assert.equal((await guest.command(c)).error, 'notHost');
    }
    assert.equal((await guest.ask('party:handOver', { memberId: guest.memberId })).error, 'notHost');
    const knocker = await s.client();
    assert.equal((await knocker.join(host.code, 'Kay')).error, 'pending');
    const { requestId } = await host.receive('party:joinRequested');
    for (const event of ['party:approve', 'party:decline']) {
      assert.equal((await guest.ask(event, { requestId })).error, 'notHost');
      assert.equal((await knocker.ask(event, { requestId })).error, 'noSeat');
    }
    assert.equal(knocker.got('party:approved').length + knocker.got('party:declined').length, 0);
    assert.equal(host.timeline().rev, rev);
    assert.equal(guest.got('party:joinRequested').length, 0, 'guests do not hear who knocks');
  });

  on('handing over moves the role, and those at the door are told to the new host', async (s) => {
    const { host, guest, code } = await party(s, { started: true });
    const k = await s.client();
    await k.join(code, 'Kay');
    const asked = await host.receive('party:joinRequested');
    assert.equal((await host.ask('party:handOver', { memberId: 'm99' })).error, 'invalid');
    assert.deepEqual(await host.ask('party:handOver', { memberId: guest.memberId }), { ok: true });
    assert.deepEqual(await guest.receive('party:joinRequested'), asked);
    assert.equal((await host.command({ type: 'pause' })).error, 'notHost');
    assert.equal((await host.ask('party:approve', { requestId: asked.requestId })).error, 'notHost');
    assert.deepEqual(await guest.ask('party:approve', { requestId: asked.requestId }), { ok: true });
    await k.receive('party:approved');
  });

  on('commands without a seat, of the wrong kind, or of an unknown film', async (s) => {
    const { host } = await party(s, { started: true });
    const stranger = await s.client();
    assert.equal((await stranger.command({ type: 'play' })).error, 'noSeat');
    for (const c of [undefined, null, 'play', {}, { type: 'x' }, { type: 'seek' }, { type: 'seek', to: 'a' }, { type: 'media', mediaId: -1 }, { type: 'media', mediaId: 'x' }]) {
      assert.equal((await host.command(c)).error, 'invalid', JSON.stringify(c));
    }
    assert.equal((await host.ask('party:command', { command: { type: 'play' } })).error, 'invalid');
    const before = host.timeline();
    assert.equal((await host.command({ type: 'media', mediaId: 100 })).error, 'noMedia');
    await sleep(50);
    assert.equal(host.timeline().rev, before.rev);
    assert.equal((await stranger.create({ mediaId: 100 })).error, 'noMedia');
    for (const o of [{ mediaId: 0 }, { mediaId: '7' }, { mediaId: 1.5 }, { name: 5 }, { name: null }, { startPosition: 'x' }, { startPosition: NaN }, { createId: 'x'.repeat(15) }, { createId: 5 }, { createId: null }, { createId: 'x'.repeat(65) }]) {
      assert.equal((await stranger.create(o)).error, 'invalid', JSON.stringify(o));
    }
    assert.equal(s.party.rooms.size, 1);
  });

  const asked: number[] = [];
  const askers = new Set<string>();
  on('a duration is asked for at create, and before a media command is applied', async (s) => {
    const host = await s.client();
    await host.create();
    assert.ok(asked.includes(FILM));
    await host.ask('party:start');
    const room = [...s.party.rooms.values()][0];
    const command = room.command.bind(room);
    let known: boolean | null = null;
    room.command = (...args: Parameters<typeof command>) => { known = asked.includes(8); return command(...args); };
    await host.command({ type: 'media', mediaId: 8 });
    assert.equal(known, true);
    await host.until(() => host.timeline().mediaId === 8);
    assert.equal(host.timeline().duration, 0, 'unknown');
    assert.deepEqual([...askers], [host.code], 'and by whom');
  }, { durationOf: (id, room) => { asked.push(id); askers.add(room); return 0; } });

  on('a duration that becomes known is sent; one that throws is unknown', async (s) => {
    const { error } = console;
    console.error = () => {};
    try {
      const { host } = await party(s, { guests: 0 });
      await host.until(() => host.timeline()?.duration === 61);
    } finally { console.error = error; }
  }, { durationOf: ((n) => () => { if (++n < 4) throw new Error('busy'); return n < 6 ? 0 : 61; })(0) });

  // ---- seats

  on('a killed transport, then resume: same seat, still host', async (s) => {
    const { host, guest, code } = await party(s, { started: true });
    host.socket.io.engine.close();
    await guest.until(() => guest.members().find((m) => m.id === host.memberId)?.status === 'reconnecting');
    const back = await s.client();
    const a = await back.resume(code, host.token);
    assert.deepEqual([a.ok, a.memberId, a.token, a.snapshot.isHost, a.snapshot.status], [true, host.memberId, host.token, true, 'started']);
    await guest.until(() => guest.members().find((m) => m.id === host.memberId)?.socketId === back.socket.id);
    assert.equal((await back.command({ type: 'pause' })).ok, true);
  });

  on('a second socket with the token replaces the first, which can do nothing any more', async (s) => {
    const { host, guest, code } = await party(s, { started: true });
    const second = await s.client();
    assert.equal((await second.resume(code, host.token)).snapshot.isHost, true);
    assert.deepEqual(await host.receive('party:replaced'), { code });
    const heard = host.events.length;
    assert.equal((await host.command({ type: 'seek', to: 90 })).error, 'noSeat');
    assert.equal((await host.ask('party:chat', { text: 'x' })).error, 'noSeat');
    host.socket.emit('party:report', {});
    host.socket.disconnect();
    await guest.ask('party:chat', { text: 'hello' });
    await second.receive('party:message');
    await sleep(100);
    assert.equal(host.events.length, heard, 'nothing is sent to it');
    assert.equal(second.members().find((m) => m.isHost)?.socketId, second.socket.id);
    assert.equal((await second.command({ type: 'seek', to: 10 })).ok, true);
  });

  on('resume: wrong token, wrong room, and nothing is given up for it', async (s) => {
    const { host, guest, code } = await party(s);
    const other = await s.client();
    await other.create();
    assert.equal((await guest.resume(code, 'nonsense')).error, 'noSeat');
    assert.equal((await guest.resume(code, other.token)).error, 'noSeat');
    assert.equal((await guest.resume('AAAAAA', host.token)).error, 'noRoom');
    assert.equal((await guest.ask('party:chat', { text: 'still here' })).ok, true);
    await host.receive('party:message');
  });

  on('resuming the same seat on the same socket keeps it', async (s) => {
    const { host, guest, code } = await party(s);
    assert.equal((await host.resume(code, host.token)).memberId, host.memberId);
    assert.equal(host.got('party:replaced').length, 0);
    assert.equal((await host.ask('party:start')).ok, true);
    assert.equal(guest.members().filter((m) => m.socketId).length, 2);
  });

  on('create, join or resume while seated leaves the old seat', async (s) => {
    const { host, code } = await party(s);
    const spare = await s.client();
    const g = await s.client();
    const gone = (id: string) => host.until(() => !host.members().some((m) => m.id === id));
    await g.join(code, 'Gina');
    await host.until(() => host.members().length === 3);
    const first = g.memberId;
    const own = await g.create();
    await gone(first);
    const heard = g.got('party:message').length;
    await host.ask('party:chat', { text: 'not for Gina' });
    await g.join(code, 'Gina');
    const second = g.memberId;
    assert.ok(s.party.rooms.get(own.code)!.snapshot('').members.length === 0, 'its own party was left');
    assert.equal(g.got('party:message').length, heard);
    const other = await s.client();
    const theirs = await other.create();
    await spare.join(theirs.code, 'Spare');
    await g.resume(theirs.code, spare.token);
    await gone(second);
    assert.equal((await spare.receive('party:replaced')).code, theirs.code);
    assert.equal((await g.ask('party:command', { commandId: 'x', command: { type: 'play' } })).error, 'notHost');
  });

  on('resuming another seat of the same room leaves the first', async (s) => {
    const { host, guest, code } = await party(s);
    await guest.resume(code, host.token);
    const m = await guest.until(() => guest.members().length === 1 && guest.members());
    assert.deepEqual([m[0].id, m[0].socketId, m[0].isHost], [host.memberId, guest.socket.id, true]);
  });

  on('joining twice on one socket is one seat', async (s) => {
    const { host, guest, code } = await party(s);
    const { memberId, token } = guest;
    const again = await guest.join(code, 'Other');
    assert.deepEqual([again.ok, again.memberId, again.token], [true, memberId, token]);
    assert.equal(host.members().length, 2);
  });

  on('what the room says while a seat is taken reaches the new socket', async (s) => {
    const { host, guest } = await party(s);
    for (const c of [host, guest]) {
      const list = await c.until(() => c.got<{ members: PublicMember[] }>('party:members').find((l) => l.members.some((m) => m.id === c.memberId)));
      assert.ok(list);
    }
    // A party without a host: everyone was away, and a guest is back first.
    await host.ask('party:start');
    const { token, code } = guest;
    host.socket.disconnect();
    guest.socket.disconnect();
    await sleep(50);
    await s.skip(40_000);
    const back = await s.client();
    const a = await back.resume(code, token);
    assert.equal(a.snapshot.timelines.at(-1)!.intent, false);
    assert.deepEqual(a.messages.map((m) => [m.text, m.isSystem]), [['Waiting for the host', true]]);
    assert.deepEqual(await back.receive('party:message'), { ...a.messages[0], code });
    assert.deepEqual((await back.resume(code, token)).messages.map((m) => m.text), ['Waiting for the host', 'Waiting for the host'].slice(0, 2));
  });

  on('a lobby left alone ends, a party with nobody lasts 10 min, and both are forgotten with their timers', async (s) => {
    const { host, code } = await party(s, { guests: 0 });
    const two = await party(s, { guests: 0, started: true });
    host.socket.disconnect();
    two.host.socket.disconnect();
    await sleep(50);
    await s.skip(31_000);
    assert.deepEqual([...s.party.rooms.keys()], [two.code]);
    const c = await s.client();
    assert.equal((await c.resume(code, host.token)).error, 'noRoom');
    assert.equal((await c.ask('party:info', { code })).error, 'noRoom');
    assert.equal((await c.resume(two.code, two.host.token)).ok, true);
    c.socket.disconnect();
    await sleep(50);
    await s.skip(10 * 60_000 + 500);
    assert.equal(s.party.rooms.size, 0);
  });

  on('a party that ends says so, frees its sockets, and is not listed', async (s) => {
    const { host, guest, code } = await party(s, { started: true });
    const k = await s.client();
    await k.join(code, 'Kay');
    // With everyone on the home network no room ends with people in it yet, so it is told to.
    const room = s.party.rooms.get(code) as unknown as { end(reason: string): void };
    room.end('hostGone');
    await guest.receive('party:ended').then((d) => assert.deepEqual(d, { code, reason: 'hostGone' }));
    assert.equal((await k.receive('party:declined')).reason, 'ended');
    assert.equal((await guest.ask('party:chat', { text: 'x' })).error, 'noSeat');
    assert.deepEqual((await host.ask('party:list')).rooms, []);
    assert.equal((await k.join(code, 'Kay')).error, 'noRoom');
    assert.equal((await host.create()).ok, true);
  });

  // ---- create ids

  on('a repeated createId returns the same room and seat, also to a reconnected socket', async (s) => {
    const c = await s.client();
    const createId = 'create-000000001';
    const a = await c.create({ createId });
    const b = await c.create({ createId });
    assert.deepEqual([b.code, b.memberId, b.token], [a.code, a.memberId, a.token]);
    c.socket.disconnect();
    const d = await s.client();
    const e = await d.create({ createId });
    assert.deepEqual([e.code, e.memberId, e.token, e.snapshot.isHost], [a.code, a.memberId, a.token, true]);
    assert.equal(e.snapshot.members.length, 1);
    const f = await s.client(); // the first socket is not known to be dead yet
    assert.equal((await f.create({ createId })).memberId, a.memberId);
    await d.receive('party:replaced');
    assert.equal(s.party.rooms.size, 1);
    assert.notEqual((await d.create({ createId: 'create-000000002' })).code, a.code);
    await s.skip(60_000);
    assert.notEqual((await f.create({ createId })).code, a.code, 'after 60 s it is a new one');
  });

  on('every push says which party it is of', async (s) => {
    const { host, guest, code } = await party(s, { started: true });
    await guest.ask('party:chat', { text: 'x' });
    const ks: Client[] = [];
    for (const n of ['A', 'B', 'C']) { const k = await s.client(); await k.join(code, n); ks.push(k); }
    const id = (n: string) => host.got('party:joinRequested').find((x) => x.name === n)!.requestId;
    await host.until(() => host.got('party:joinRequested').length === 3);
    await host.ask('party:approve', { requestId: id('A') });
    await host.ask('party:decline', { requestId: id('B') });
    await ks[2].ask('party:cancelJoin');
    const again = await s.client();
    await again.resume(code, guest.token);
    await guest.receive('party:replaced');
    host.socket.disconnect(); // with a system message once nobody leads
    guest.socket.disconnect();
    await s.skip(700_000, 600);
    const all = [host, guest, again, ...ks].flatMap((c) => c.events).filter((e) => e.event.startsWith('party:'));
    const kinds = [...new Set(all.map((e) => e.event))].sort();
    assert.deepEqual(kinds, ['approved', 'declined', 'joinCancelled', 'joinRequested', 'members', 'message', 'replaced', 'started', 'timeline'].map((k) => `party:${k}`));
    for (const e of all) assert.equal((e.data as { code?: string }).code, code, e.event);
  });

  // ---- knocks

  on('approved after 20 s: a seat, and everything that goes with it', async (s) => {
    const { host, code } = await party(s, { started: true });
    const k = await s.client();
    const a = await k.join(code, '  Kay\u0007 ');
    assert.deepEqual([a.ok, a.error, a.snapshot], [false, 'pending', undefined]);
    const r = await host.receive('party:joinRequested');
    assert.equal(r.name, 'Kay');
    assert.notEqual(r.requestId, k.socket.id);
    assert.equal((await k.join(code, 'Kay')).requestId, r.requestId, 'asking again is the same knock');
    assert.equal(host.got('party:joinRequested').length, 1);
    await s.skip(20_000);
    assert.equal((await k.ask('party:chat', { text: 'x' })).error, 'noSeat');
    assert.deepEqual(await host.ask('party:approve', { requestId: r.requestId }), { ok: true });
    const seat = await k.receive<SeatAck>('party:approved');
    assert.deepEqual([seat.ok, seat.code, seat.snapshot.isHost, seat.snapshot.status], [true, code, false, 'started']);
    assert.match(seat.token, /^[0-9a-f]{32}$/);
    assert.equal((await k.ask('party:chat', { text: 'thanks' })).ok, true);
    assert.equal((await host.ask('party:approve', { requestId: r.requestId })).error, 'noRequest');
    assert.equal(host.got('party:joinCancelled').length, 0);
    await s.skip(15_000);
    assert.equal(k.got('party:declined').length, 0, 'the old limit is gone');
  });

  on('declined, timed out after 30 s, cancelled, gone', async (s) => {
    const { host, code } = await party(s, { started: true });
    const names = ['Dec', 'Out', 'Can', 'Gon', 'Lev'];
    const at: Client[] = [];
    for (const n of names) { const c = await s.client(); await c.join(code, n); at.push(c); }
    const ids = await host.until(() => host.got('party:joinRequested').length === 5 && host.got('party:joinRequested').map((r) => r.requestId));
    await host.ask('party:decline', { requestId: ids[0] });
    assert.deepEqual(await at[0].receive('party:declined'), { code, requestId: ids[0], reason: 'declined' });
    await at[2].ask('party:cancelJoin');
    at[3].socket.disconnect();
    await at[4].ask('party:leave'); // of a seat, and it has none
    await at[4].ask('party:leave', { code, token: host.token.replace(/./g, 'x') });
    await host.until(() => host.got('party:joinCancelled').length === 2);
    assert.deepEqual(new Set(host.got('party:joinCancelled').map((r) => r.requestId)), new Set([ids[2], ids[3]]));
    for (const i of [0, 2, 3]) assert.equal((await host.ask('party:approve', { requestId: ids[i] })).error, 'noRequest');
    await s.skip(29_000);
    assert.equal(at[1].got('party:declined').length, 0);
    await s.skip(1000);
    assert.deepEqual(await at[1].receive('party:declined'), { code, requestId: ids[1], reason: 'timeout' });
    assert.deepEqual((await at[4].receive('party:declined')).reason, 'timeout');
    await host.until(() => host.got('party:joinCancelled').some((x) => x.requestId === ids[1]));
    assert.equal((await host.ask('party:approve', { requestId: ids[1] })).error, 'noRequest');
    assert.equal((await at[1].join(code, 'Out')).error, 'pending', 'and may knock again');
  });

  on('pending knocks survive a host refresh; guests never see them', async (s) => {
    const { host, guest, code } = await party(s, { started: true });
    const k = await s.client();
    await k.join(code, 'Kay');
    const r = await host.receive('party:joinRequested');
    host.socket.disconnect();
    const late = await s.client();
    await late.join(code, 'Lee');
    const back = await s.client();
    const a = await back.resume(code, host.token);
    assert.deepEqual(a.snapshot.requests.map((x) => x.name), ['Kay', 'Lee']);
    assert.equal(a.snapshot.requests[0].requestId, r.requestId);
    assert.deepEqual((await guest.resume(code, guest.token)).snapshot.requests, []);
    assert.equal((await back.ask('party:approve', { requestId: r.requestId })).ok, true);
    await k.receive('party:approved');
  });

  on('a new host by promotion hears who is at the door', async (s) => {
    const { host, guest, code } = await party(s, { started: true });
    const k = await s.client();
    await s.skip(5000);
    host.socket.disconnect();
    await guest.until(() => guest.members().some((m) => m.status === 'reconnecting'));
    await s.skip(28_000);
    await k.join(code, 'Kay');
    await s.skip(3000);
    assert.equal((await guest.receive('party:joinRequested')).name, 'Kay');
  });

  on('one knock per socket, 20 per room, and a seat elsewhere takes it back', async (s) => {
    const one = await party(s, { started: true, guests: 0 });
    const two = await party(s, { started: true, guests: 0 });
    const k = await s.client();
    await k.join(one.code, 'Kay');
    await k.join(two.code, 'Kay');
    await one.host.receive('party:joinCancelled');
    await k.create();
    await two.host.receive('party:joinCancelled');
    const witness = await s.client();
    await witness.join(k.code, 'Wit');
    assert.equal((await k.join('NOPE22', 'Kay')).error, 'noRoom');
    assert.equal(witness.members().length, 2, 'nothing given up for a room that is not there');
    await k.join(two.code, 'Kay');
    await witness.until(() => witness.members().length === 1 && witness.members()[0].isHost, 1000);
    await k.ask('party:cancelJoin');
    for (let i = 0; i < 20; i++) assert.equal((await (await s.client()).join(one.code, `K${i}`)).error, 'pending');
    assert.equal((await (await s.client()).join(one.code, 'late')).error, 'full');
  });

  // ---- chat

  on('chat: trimmed, 1-200 characters, to everyone, in order, 50 of 200 in the seat', async (s) => {
    const { host, guest, code } = await party(s);
    for (const text of ['', '   ', 'x'.repeat(201), 5, null, undefined, {}]) assert.equal((await host.ask('party:chat', { text })).error, 'invalid');
    assert.equal((await host.ask('party:chat', { text: `  ${'x'.repeat(200)}  ` })).ok, true);
    const m = await guest.receive<ChatMessage>('party:message');
    assert.deepEqual([m.name, m.text.length, m.isSystem], ['Host', 200, undefined]);
    assert.deepEqual(host.last('party:message'), m);
    assert.ok(Math.abs(m.timestamp - Date.now()) < 1000);
    for (let round = 0; round < 23; round++) {
      await s.skip(10_000, 0);
      for (let i = 0; i < 10; i++) assert.equal((await guest.ask('party:chat', { text: `${round}.${i}` })).ok, true);
    }
    const late = await s.client();
    const { messages } = await late.join(code, 'Late');
    assert.equal(messages.length, 50);
    assert.deepEqual([messages[0].text, messages[49].text], ['18.0', '22.9']);
    assert.ok(messages.every((x, i) => i === 0 || x.id > messages[i - 1].id));
  }, { timeout: 30_000 });

  on('chat: 10 in 10 s per member, whatever its socket', async (s) => {
    const { host, guest, code } = await party(s);
    for (let i = 0; i < 10; i++) assert.equal((await guest.ask('party:chat', { text: `${i}` })).ok, true);
    assert.equal((await guest.ask('party:chat', { text: 'more' })).error, 'busy');
    const other = await s.client();
    await other.resume(code, guest.token);
    assert.equal((await other.ask('party:chat', { text: 'more' })).error, 'busy');
    assert.equal((await host.ask('party:chat', { text: 'mine' })).ok, true);
    await s.skip(10_000);
    assert.equal((await other.ask('party:chat', { text: 'later' })).ok, true);
  });

  // ---- reports and limits

  on('reports: what they say is used, what is too much is not, garbage is ignored', async (s) => {
    const { host, guest } = await party(s, { started: true });
    const room = s.party.rooms.get(host.code)!;
    let taken = 0;
    const report = room.report.bind(room);
    room.report = (id, r) => { if (id === guest.memberId) taken++; report(id, r); };
    for (const v of [undefined, null, 'x', 5, [], { rev: 'x', mediaId: null, position: {} }, { rev: NaN }]) guest.socket.emit('party:report', v);
    for (let i = 0; i < 60; i++) guest.report();
    host.report();
    await host.until(() => host.timeline().playing, 1500);
    assert.equal(taken, 20);
    assert.equal(host.members().find((m) => m.id === guest.memberId)!.status, 'insync');
    assert.deepEqual(await guest.ask('party:ping').then((a) => a.ok), true, 'reports are not requests');
  });

  on('more than 20 requests in a second are refused, and it passes', async (s) => {
    const c = await s.client();
    const answers = await Promise.all(Array.from({ length: 30 }, () => c.ask('party:list')));
    assert.deepEqual([answers.filter((a) => a.ok).length, answers.filter((a) => a.error === 'busy').length], [20, 10]);
    const other = await s.client();
    assert.equal((await other.ask('party:list')).ok, true);
    await s.skip(1000);
    assert.equal((await c.ask('party:list')).ok, true);
  });

  on('50 rooms, 20 members', async (s) => {
    const { host, code, guests } = await party(s, { guests: 19 });
    const late = await s.client();
    assert.equal((await late.join(code, 'Late')).error, 'full');
    for (let i = 1; i < 50; i++) {
      if (i % 3 === 0) await s.skip(30_000, 0);
      assert.equal((await (await s.client()).create()).ok, true);
    }
    await s.skip(30_000);
    assert.equal((await late.create()).error, 'full');
    assert.equal((await guests[0].create()).error, 'full');
    assert.equal(host.members().length, 20, 'a refused create gives nothing up');
    await host.ask('party:start');
    assert.equal((await late.join(code, 'Late')).error, 'full');
    await guests[1].ask('party:leave');
    assert.equal((await late.join(code, 'Late')).error, 'pending');
  });

  on('info and list tell what a stranger may know', async (s) => {
    const { host, code } = await party(s, { started: true });
    const lobby = await s.client();
    const two = await lobby.create({ mediaId: 9, name: 'Zed' });
    const c = await s.client();
    assert.deepEqual(await c.ask('party:info', { code }), {
      ok: true, mediaId: FILM, hostName: 'Host', memberCount: 2, status: 'started',
      members: [{ name: 'Host', isHost: true, home: true }, { name: 'Guest 0', isHost: false, home: true }],
    });
    assert.deepEqual(await c.ask('party:list'), {
      ok: true,
      rooms: [
        { code, mediaId: FILM, hostName: 'Host', memberCount: 2, status: 'started' },
        { code: two.code, mediaId: 9, hostName: 'Zed', memberCount: 1, status: 'waiting' },
      ],
    });
    assert.equal(host.got('party:joinRequested').length, 0);
    assert.equal((await c.ask('party:info', { code: 'NOPE22' })).error, 'noRoom');
  });

  // ---- hostile and old clients

  on('every event with anything, and without a callback, leaves the server up and answers invalid', async (s) => {
    const { host, guest } = await party(s, { started: true });
    const events = ['ping', 'create', 'info', 'list', 'join', 'resume', 'command', 'start', 'approve', 'decline', 'cancelJoin', 'handOver', 'leave', 'chat'].map((e) => `party:${e}`);
    const bare = ['party:ping', 'party:list', 'party:start', 'party:leave', 'party:cancelJoin'];
    for (const value of [undefined, null, 'text', 5, true, [], [{}]]) {
      const c = await s.client();
      for (const event of events) {
        const a = await c.ask(event, value);
        if (bare.includes(event) && value == null) assert.notEqual(a.error, 'invalid', `${event} ${value}`);
        else assert.equal(a.error, 'invalid', `${event} ${JSON.stringify(value)}`);
      }
      const silent = await s.client();
      for (const event of [...events, 'party:report']) { silent.socket.emit(event, value); silent.socket.emit(event); }
      const d = await s.client();
      for (const event of events.filter((e) => !bare.includes(e))) assert.equal((await d.ask(event, {})).ok, false, event);
    }
    const extra = await s.client();
    assert.equal((await extra.ask('party:join', { code: {}, name: [] })).error, 'invalid');
    assert.equal((await extra.ask('party:join', { code: '__proto__', name: 'x' })).error, 'noRoom');
    assert.equal((await guest.ask('party:resume', { code: guest.code, token: { a: 1 } })).error, 'invalid');
    assert.equal((await extra.ask('party:ping', Buffer.from('x'))).ok, true);
    assert.equal((await extra.ask('party:info')).error, 'invalid');
    assert.equal((await host.command({ type: 'pause' })).ok, true);
    assert.deepEqual([...s.party.rooms.keys()], [host.code]);
  });

  on('a fault inside is answered and does not stop the server or the room', async (s) => {
    const { host, guest } = await party(s, { started: true });
    const room = s.party.rooms.get(host.code)!;
    const { error } = console;
    let lines = 0;
    console.error = () => { lines++; };
    try {
      const tick = room.tick.bind(room);
      room.tick = () => { throw new Error('bug'); };
      assert.equal((await host.ask('party:chat', { text: 'x' })).error, 'failed');
      await sleep(600);
      room.tick = tick;
    } finally { console.error = error; }
    assert.equal(lines, 1);
    const n = guest.got('party:timeline').length;
    await guest.until(() => guest.got('party:timeline').length > n);
    assert.equal((await host.command({ type: 'pause' })).ok, true);
  });

  on('another protocol is told to update, for everything; other events still work', async (s) => {
    s.io.on('connection', (socket) => socket.on('create-room', (_d, cb) => cb({ success: true })));
    const { host } = await party(s, { started: true });
    for (const auth of [{}, undefined, { protocol: PROTOCOL - 1 }, { protocol: String(PROTOCOL) }, { protocol: PROTOCOL + 1 }]) {
      const c = await s.client(s.origin, { auth });
      for (const e of ['ping', 'create', 'info', 'list', 'join', 'resume', 'command', 'start', 'approve', 'decline', 'cancelJoin', 'handOver', 'leave', 'chat', 'report']) {
        assert.deepEqual(await c.ask(`party:${e}`, { code: host.code, name: 'x', mediaId: FILM, token: host.token }), { ok: false, error: 'update' }, e);
      }
      assert.deepEqual(await c.ask('create-room', {}), { success: true });
    }
    assert.equal(s.party.rooms.size, 1);
    assert.equal(host.got('party:joinRequested').length, 0);
  });

  // ---- the network

  on('a silent member is not waited for after 3 s and is reconnecting by 11 s; quiet clients stay connected', async (s) => {
    const { startProxy } = await import('./rig/proxy.mjs' as string);
    const proxy = await startProxy(s.port);
    const quiet = await Promise.all([s.client(s.origin, { auth: {} }), s.client(s.origin, { transports: ['polling'], auth: {} })]);
    const host = await s.client();
    const { code } = await host.create();
    const guest = await s.client(proxy.origin);
    const beat: ReturnType<typeof setInterval>[] = [];
    try {
      await guest.join(code, 'Ann');
      await host.ask('party:start');
      for (const c of [host, guest]) {
        await c.receive('party:started');
        const say = () => c.report({ position: c.timeline().position });
        say();
        beat.push(setInterval(say, 200));
      }
      await host.until(() => host.timeline().playing && host.members().every((m) => m.status === 'insync'));
      await sleep(500);
      proxy.set({ blackhole: true });
      const lost = Date.now();
      await sleep(300);
      await host.command({ type: 'seek', to: 100 });
      await host.until(() => host.timeline().gathering && host.members().some((m) => m.id === guest.memberId && m.waitingFor));
      const resumed = await host.until(() => host.timeline().playing && host.events.filter((e) => e.event === 'party:timeline').at(-1), 4000);
      assert.ok(resumed.at - lost > 2000, `${resumed.at - lost}`);
      assert.ok(resumed.at - lost <= 3000 + 250, `${resumed.at - lost}`);
      const gone = await host.until(() => host.members().find((m) => m.id === guest.memberId && m.status === 'reconnecting'), 11_000);
      assert.ok(Date.now() - lost <= 11_000, `${Date.now() - lost}`);
      assert.equal(gone.socketId, null);
      for (const c of quiet) assert.ok(c.socket.connected);
      const back = await s.client();
      assert.equal((await back.resume(code, guest.token)).memberId, guest.memberId);
    } finally {
      beat.forEach(clearInterval);
      await proxy.close();
    }
    for (const c of quiet) assert.ok(c.socket.connected);
  }, { timeout: 30_000 });
});

// ---- the end

test('after close() nothing answers, and no timer is left', { timeout: 15_000 }, async () => {
  const timers = () => process.getActiveResourcesInfo().filter((r) => r === 'Timeout').length;
  const s = await startServer();
  const before = timers();
  try {
    const { host } = await party(s, { started: true });
    await (await s.client()).join(host.code, 'Kay');
    for (let i = 0; i < 5; i++) {
      if (i === 2) await s.skip(30_000, 0);
      const c = await s.client();
      assert.equal((await c.create()).ok, true);
      c.socket.disconnect();
    }
    await sleep(50);
    await s.skip(31_000);
    assert.deepEqual([...s.party.rooms.keys()], [host.code]);
    s.party.close();
    assert.equal((await host.ask('party:ping')).error, 'closed');
    assert.equal(s.party.rooms.size, 0);
    const n = host.events.length;
    await sleep(600);
    assert.equal(host.events.length, n);
  } finally { await s.close(); }
  await sleep(50);
  assert.ok(timers() <= before + 1, `${timers()} of ${before}`);
});

test('a process with a party in it ends by itself after close()', { timeout: 20_000 }, async () => {
  const file = path.join(__dirname, '../../lib/party/server.ts');
  const script = `
    const { attachParty } = require(${JSON.stringify(file)});
    const { Server } = require('socket.io');
    const { io } = require('socket.io-client');
    const server = new Server(0);
    const party = attachParty(server, { durationOf: () => 0, mediaExists: () => true });
    const c = io('http://127.0.0.1:' + server.httpServer.address().port, { auth: { protocol: ${PROTOCOL} } });
    c.emit('party:create', { mediaId: 1, name: 'x' }, async (a) => {
      const p = await c.emitWithAck('party:ping');
      const fine = a.ok && Number.isInteger(p.serverTime) && Math.abs(p.serverTime - Date.now()) < 50;
      c.disconnect();
      party.close();
      server.close();
      console.log(fine ? 'CLOSED' : 'WRONG');
    });`;
  const child = spawn(process.execPath, ['--import', 'tsx', '-e', script], { cwd: path.join(__dirname, '../..'), stdio: ['ignore', 'pipe', 'inherit'] });
  const guard = setTimeout(() => child.kill('SIGKILL'), 15_000);
  let out = '';
  child.stdout.on('data', (d) => { out += d; });
  const code = await new Promise((r) => child.once('exit', r));
  clearTimeout(guard);
  assert.equal(code, 0);
  assert.match(out, /CLOSED/);
});
