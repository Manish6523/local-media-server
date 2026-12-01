// Who a seat belongs to when messages are late, sent again or lost, and what one client may not do to the others.
import test, { describe } from 'node:test';
import assert from 'node:assert/strict';
import { PartyRoom } from '../../lib/party/room';
import type { PublicMember } from '../../lib/party/protocol';
import type { ChatMessage } from '../../lib/party/server';
import { FILM, on, party, sleep, startServer, type Client, type S } from './sockets';

const ID = 'an-id-of-a-request-1';
const other = (n: number) => `an-id-of-a-request-${n}`;

/** `event` leaves a client on a dead link, `meanwhile` happens on newer connections, and then it arrives. */
async function late(s: S, event: string, payload: object, meanwhile: () => Promise<void>): Promise<void> {
  const { startProxy } = await import('./rig/proxy.mjs' as string);
  const proxy = await startProxy(s.port);
  try {
    const a = await s.client(proxy.origin);
    await sleep(50);
    proxy.set({ blackhole: true });
    a.socket.emit(event, payload);
    await sleep(50);
    a.socket.disconnect();
    await sleep(100);
    await meanwhile();
    proxy.set({ blackhole: false });
    await sleep(500);
  } finally { await proxy.close(); }
}

const connected = (c: Client) => c.members().filter((m) => m.socketId !== null).length;

describe('claims on a seat', { concurrency: 8 }, () => {
  on('a resume that arrives late does not take the seat back', async (s) => {
    const { host, guest, code } = await party(s, { started: true });
    host.socket.disconnect();
    const b = await s.client();
    const held = [] as Client[];
    await late(s, 'party:resume', { code, token: host.token }, async () => {
      const c = await s.client();
      assert.equal((await c.resume(code, host.token)).ok, true);
      held.push(c);
    });
    const c = held[0];
    assert.equal(c.got('party:replaced').length, 0);
    assert.equal((await c.command({ type: 'pause' })).ok, true);
    assert.equal(guest.members().find((m) => m.isHost)?.socketId, c.socket.id);
    assert.equal((await b.resume(code, host.token)).error, 'stale', 'so is any older connection told');
    assert.equal((await c.command({ type: 'play' })).ok, true);
    const newer = await s.client();
    assert.equal((await newer.resume(code, host.token)).ok, true, 'a newer one always wins');
    await c.receive('party:replaced');
    newer.socket.disconnect();
    await guest.until(() => connected(guest) === 1);
    assert.equal((await b.resume(code, host.token)).ok, true, 'nobody holds it: an older one may');
  });

  for (const spent of [false, true]) {
    on(`a create that arrives late changes nothing, ${spent ? 'also after the seat was used' : 'and the seat stays'}`, async (s) => {
      let b!: Client;
      await late(s, 'party:create', { mediaId: FILM, name: 'Host', startPosition: 0, createId: ID }, async () => {
        b = await s.client();
        assert.equal((await b.create({ createId: ID })).ok, true);
        if (spent) await b.ask('party:chat', { text: 'x' });
      });
      assert.equal(b.got('party:replaced').length, 0);
      assert.equal(s.party.rooms.size, 1);
      assert.equal((await b.ask('party:start')).ok, true);
    });

    on(`a join that arrives late changes nothing, ${spent ? 'also after the seat was used' : 'and the seat stays'}`, async (s) => {
      const { host, code } = await party(s, { guests: 0 });
      let b!: Client;
      await late(s, 'party:join', { code, name: 'Ann', joinId: ID }, async () => {
        b = await s.client();
        assert.equal((await b.join(code, 'Ann', ID)).ok, true);
        if (spent) await b.ask('party:chat', { text: 'x' });
      });
      assert.equal(b.got('party:replaced').length, 0);
      assert.deepEqual(host.members().map((m) => m.name), ['Host', 'Ann']);
      assert.equal((await b.ask('party:chat', { text: 'x' })).ok, true);
    });
  }

  on('a knock that arrives late does not take the knock back', async (s) => {
    const { host, code } = await party(s, { guests: 0, started: true });
    let b!: Client;
    await late(s, 'party:join', { code, name: 'Ann', joinId: ID }, async () => {
      b = await s.client();
      assert.equal((await b.join(code, 'Ann', ID)).error, 'pending');
    });
    const asked = host.got('party:joinRequested');
    assert.equal(asked.length, 1);
    await host.ask('party:approve', { requestId: asked[0].requestId });
    await b.receive('party:approved');
  });

  on('a late leave does not throw out who came since', async (s) => {
    const { host, guest, code } = await party(s);
    guest.socket.disconnect();
    let b!: Client;
    await late(s, 'party:leave', { code, token: guest.token }, async () => {
      b = await s.client();
      assert.equal((await b.resume(code, guest.token)).ok, true);
    });
    assert.equal((await b.ask('party:chat', { text: 'x' })).ok, true);
    assert.equal(host.members().length, 2);
  });

  on('join again with the joinId: the same seat, also on another socket, and no second member', async (s) => {
    const { host, code } = await party(s, { guests: 0 });
    const a = await s.client();
    const one = await a.join(code, 'Ann', ID);
    assert.equal((await a.join(code, 'Ann', ID)).token, one.token);
    const b = await s.client(); // the first is not known to be dead yet
    const two = await b.join(code, 'Ann', ID);
    assert.deepEqual([two.ok, two.memberId, two.token], [true, one.memberId, one.token]);
    await a.receive('party:replaced');
    b.socket.disconnect();
    const c = await s.client();
    assert.equal((await c.join(code, 'Ann', ID)).memberId, one.memberId);
    assert.equal(host.members().length, 2);
    await s.skip(60_000);
    const d = await s.client();
    assert.notEqual((await d.join(code, 'Ann', ID)).memberId, one.memberId, 'after 60 s it is a new one');
    const elsewhere = await s.client();
    const two2 = await elsewhere.create();
    const e = await s.client();
    assert.equal((await e.join(two2.code, 'Ann', ID)).code, two2.code, 'an id counts in its own room');
  });

  on('a lost party:approved is made up for by joining again', async (s) => {
    const { host, code } = await party(s, { guests: 0, started: true });
    const a = await s.client();
    assert.equal((await a.join(code, 'Ann', ID)).error, 'pending');
    const { requestId } = await host.receive('party:joinRequested');
    await s.skip(25_000);
    await host.ask('party:approve', { requestId });
    a.socket.disconnect();
    await sleep(50);
    await s.skip(45_000); // 70 s after it knocked
    const b = await s.client();
    const seat = await b.join(code, 'Ann', ID);
    assert.equal(seat.ok, true);
    assert.deepEqual(seat.snapshot.members.map((m) => m.name), ['Host', 'Ann']);
    assert.equal(host.got('party:joinRequested').length, 1);
  });

  on('a knock moves to a newer socket that joins with its joinId', async (s) => {
    const { host, code } = await party(s, { guests: 0, started: true });
    const a = await s.client();
    const first = await a.join(code, 'Ann', ID);
    const b = await s.client();
    const again = await b.join(code, 'Ann', ID);
    assert.deepEqual([again.error, again.requestId], ['pending', first.requestId]);
    a.socket.disconnect();
    await sleep(50);
    assert.equal(host.got('party:joinCancelled').length, 0);
    assert.equal((await host.ask('party:approve', { requestId: first.requestId })).ok, true);
    await b.receive('party:approved');
    assert.equal(host.got('party:joinRequested').length, 1);
  });

  on('an id has one owner: after the first request with the seat it opens nothing', async (s) => {
    const uses: ((c: Client) => unknown)[] = [
      (c) => c.ask('party:chat', { text: 'x' }),
      (c) => c.report(),
      (c) => c.command({ type: 'play' }),
      async (c) => { const t = { code: c.code, token: c.token }; c.socket.disconnect(); await (await s.client()).resume(t.code, t.token); },
      (c) => c.ask('party:leave'),
    ];
    const { code } = await party(s, { guests: 0 });
    for (const [i, use] of uses.entries()) {
      await s.skip(31_000, 0);
      const h = await s.client();
      await h.create({ createId: other(i) });
      const g = await s.client();
      await g.join(code, 'Ann', other(i));
      for (const c of [h, g]) { await use(c); }
      await sleep(50);
      const thief = await s.client();
      assert.equal((await thief.create({ createId: other(i) })).error, 'stale', `create ${i}`);
      assert.equal((await thief.join(code, 'Ann', other(i))).error, 'stale', `join ${i}`);
      await g.ask('party:leave').catch(() => {});
    }
  });

  on('pings and asking again do not use an id up', async (s) => {
    const a = await s.client();
    const one = await a.create({ createId: ID });
    await a.ask('party:ping');
    await a.ask('party:list');
    await a.create({ createId: ID });
    const b = await s.client();
    assert.equal((await b.create({ createId: ID })).token, one.token);
  });

  on('ids are 16 to 64 characters', async (s) => {
    const c = await s.client();
    const { code } = await c.create({ createId: 'x'.repeat(16) });
    for (const id of ['x'.repeat(15), 'x'.repeat(65), 5, null, {}]) {
      assert.equal((await c.create({ createId: id })).error, 'invalid');
      assert.equal((await c.ask('party:join', { code, name: 'x', joinId: id })).error, 'invalid');
    }
  });

  on('a seat can be left from a socket that has none', async (s) => {
    const { host, guest, code } = await party(s);
    guest.socket.disconnect();
    const c = await s.client();
    for (const p of [{ code }, { token: guest.token }, { code, token: 5 }, { code: 5, token: 'x' }]) assert.equal((await c.ask('party:leave', p)).error, 'invalid');
    assert.equal((await c.ask('party:leave', { code, token: 'nonsense' })).ok, true);
    assert.equal(host.members().length, 2);
    assert.equal((await c.ask('party:leave', { code, token: guest.token })).ok, true);
    await host.until(() => host.members().length === 1);
    assert.equal((await c.resume(code, guest.token)).error, 'noSeat');
    const g = await s.client(); // and while an older connection still holds it
    await g.join(code, 'Gil');
    const d = await s.client();
    assert.equal((await d.ask('party:leave', { code, token: g.token })).ok, true);
    await g.receive('party:replaced');
    assert.equal((await g.ask('party:chat', { text: 'x' })).error, 'noSeat');
  });

  on('a socket seated elsewhere leaves the seat it names, and keeps its own', async (s) => {
    const { host, guest, code } = await party(s);
    guest.socket.disconnect();
    const c = await s.client();
    await c.create();
    for (const p of [{ code }, { token: guest.token }, { code, token: 5 }]) assert.equal((await c.ask('party:leave', p)).error, 'invalid');
    assert.equal((await c.ask('party:leave', { code, token: 'nonsense' })).ok, true);
    assert.equal((await c.ask('party:leave', { code, token: guest.token })).ok, true);
    await host.until(() => host.members().length === 1);
    assert.equal((await c.ask('party:chat', { text: 'x' })).ok, true, 'still seated');
    assert.equal((await c.ask('party:leave', { code: c.code, token: c.token })).ok, true, 'its own by name');
    assert.equal((await c.ask('party:chat', { text: 'x' })).error, 'noSeat');
    assert.equal(c.got('party:replaced').length, 0, 'it knows');
  });

  on('a seat in the same party named by a seated socket', async (s) => {
    const { host, guest, code } = await party(s);
    const late = await s.client();
    await late.join(code, 'Late');
    assert.equal((await guest.ask('party:leave', { code, token: late.token })).error, 'stale', 'held by a newer connection');
    assert.equal(host.members().length, 3);
    assert.equal((await late.ask('party:leave', { code, token: guest.token })).ok, true);
    await guest.receive('party:replaced');
    assert.deepEqual(host.members().map((m) => m.name), ['Host', 'Late']);
    assert.equal((await late.ask('party:chat', { text: 'x' })).ok, true);
  });

  on('a leave cancels no knock, whatever it names', async (s) => {
    const { host, guest, code } = await party(s, { started: true });
    const other1 = await party(s, { guests: 0 });
    const c = await s.client();
    assert.equal((await c.join(code, 'Ann')).error, 'pending');
    const newer = await s.client();
    await newer.join(other1.code, 'Newer');
    assert.equal((await c.ask('party:leave', { code: other1.code, token: newer.token })).error, 'stale');
    assert.equal((await c.ask('party:leave', { code })).error, 'invalid');
    for (const p of [{ code: other1.code, token: 'nonsense' }, { code: other1.code, token: other1.host.token }, { code, token: 'nonsense' }, { code, token: guest.token }, undefined]) {
      assert.equal((await c.ask('party:leave', ...(p ? [p] : []))).ok, true);
    }
    await sleep(50);
    assert.equal(host.got('party:joinCancelled').length, 0);
    await host.ask('party:approve', { requestId: (await host.receive('party:joinRequested')).requestId });
    await c.receive('party:approved');
  });

  on('a guest let go from a full lobby gets a new seat by joining again; not if it had used its seat', async (s) => {
    const { host, code, guests } = await party(s, { guests: 17 });
    const seats: Client[] = [];
    for (const [i, name] of ['Ann', 'Bob'].entries()) {
      const c = await s.client();
      assert.equal((await c.join(code, name, other(i))).ok, true);
      seats.push(c);
    }
    await seats[1].ask('party:chat', { text: 'x' });
    for (const c of [...seats, guests[0], guests[1]]) { c.socket.disconnect(); await host.until(() => !host.members().some((m) => m.id === c.memberId && m.socketId !== null)); }
    for (const name of ['C', 'D']) assert.equal((await (await s.client()).join(code, name)).ok, true);
    const names = () => host.members().map((m) => m.name);
    await host.until(() => names().includes('D'));
    assert.ok(!names().includes('Ann') && !names().includes('Bob'));
    const again = await (await s.client()).join(code, 'Ann', other(0));
    assert.deepEqual([again.ok, again.memberId !== seats[0].memberId], [true, true]);
    assert.equal((await (await s.client()).join(code, 'Bob', other(1))).error, 'stale');
  });

  // ---- faults while seating

  on('a fault after the seat was given frees the socket', async (s) => {
    const { host, code } = await party(s, { guests: 0 });
    const room = s.party.rooms.get(code)!;
    const add = room.addMember.bind(room);
    const { error } = console;
    console.error = () => {};
    try {
      room.addMember = (...a: Parameters<typeof add>) => { add(...a); throw new Error('bug'); };
      const g = await s.client();
      assert.equal((await g.join(code, 'Ann')).error, 'failed');
      room.addMember = add;
      assert.equal(connected(host), 1);
      assert.equal((await g.join(code, 'Ann')).ok, true);
    } finally { console.error = error; }
  });

  on('a guest whose approval fails is told', async (s) => {
    const { host, code } = await party(s, { guests: 0, started: true });
    const g = await s.client();
    await g.join(code, 'Ann');
    const { requestId } = await host.receive('party:joinRequested');
    const room = s.party.rooms.get(code)!;
    const { error } = console;
    console.error = () => {};
    try {
      room.addMember = () => { throw new Error('bug'); };
      assert.equal((await host.ask('party:approve', { requestId })).error, 'failed');
    } finally { console.error = error; }
    assert.equal((await g.receive('party:declined')).reason, 'failed');
  });

  // ---- limits

  on('3 creates in 30 s per address, whatever the socket; sending one again is not another', async (s) => {
    const c = await s.client();
    for (let i = 0; i < 3; i++) {
      const made = await c.create({ createId: other(i) });
      assert.equal((await c.create({ createId: other(i) })).code, made.code);
    }
    assert.equal((await c.create()).error, 'busy');
    assert.equal((await c.ask('party:chat', { text: 'still seated' })).ok, true);
    const d = await s.client();
    assert.equal((await d.create()).error, 'busy');
    await s.skip(30_000);
    assert.equal((await d.create()).ok, true);
  });

  on('full: the lobby empty longest makes room, not one left less than 5 s ago, and no other', async (s) => {
    const all: Client[] = [];
    for (let i = 0; i < 50; i++) {
      if (i % 3 === 0) await s.skip(30_000, 0);
      const c = await s.client();
      assert.equal((await c.create()).ok, true);
      if (i < 2) { await c.ask('party:start'); }
      all.push(c);
    }
    await s.skip(30_000);
    const c = await s.client();
    assert.equal((await c.create()).error, 'full', 'everyone is there');
    all[0].socket.disconnect(); // started
    for (const i of [7, 5, 9, 11]) { all[i].socket.disconnect(); await sleep(30); await s.skip(100, 0); }
    await s.skip(3500);
    assert.equal((await c.create()).error, 'full', 'they may come back');
    await s.skip(1500);
    const has = () => [0, 5, 7, 9, 11].map((i) => s.party.rooms.has(all[i].code));
    assert.equal((await c.create()).ok, true);
    assert.equal(s.party.rooms.size, 50);
    assert.deepEqual(has(), [true, true, false, true, true], '7 was left first');
    for (let i = 0; i < 2; i++) assert.equal((await (await s.client()).create()).ok, true);
    assert.equal((await (await s.client()).create()).error, 'busy', 'and what is refused evicts nobody');
    assert.deepEqual(has(), [true, false, false, false, true]);
  }, { timeout: 30_000 });

  on('a lobby counts who is there, and lets the one longest away go', async (s) => {
    const { host, code, guests } = await party(s, { guests: 19 });
    host.socket.disconnect();
    for (const i of [4, 2]) guests[i].socket.disconnect();
    await guests[0].until(() => connected(guests[0]) === 17);
    const a = await s.client();
    assert.equal((await a.join(code, 'A')).ok, true);
    const ids = () => guests[0].members().map((m: PublicMember) => m.id);
    await guests[0].until(() => ids().includes(a.memberId) && guests[0].members().length === 20);
    assert.deepEqual([host, guests[2], guests[4]].map((c) => ids().includes(c.memberId)), [true, true, false], 'guest 4 left first');
    const b = await s.client();
    assert.equal((await b.join(code, 'B')).ok, true);
    const c = await s.client();
    assert.equal((await c.join(code, 'C')).error, 'full', 'the host is not let go');
  });

  on('a name over 200 and a code over 16 characters are refused', async (s) => {
    const { code } = await party(s, { guests: 0 });
    const c = await s.client();
    assert.equal((await c.create({ name: 'x'.repeat(201) })).error, 'invalid');
    assert.equal((await c.join(code, 'x'.repeat(201))).error, 'invalid');
    const long = code.padEnd(17);
    assert.equal((await c.join(long, 'x')).error, 'invalid');
    assert.equal((await c.resume(long, 'x')).error, 'invalid');
    assert.equal((await c.ask('party:info', { code: long })).error, 'invalid');
    assert.equal((await c.ask('party:leave', { code: long, token: 'x' })).error, 'invalid');
    assert.equal((await c.join(code.padEnd(16), 'x'.repeat(200))).ok, true);
  });

  on('chat is limited per socket too', async (s) => {
    const { code } = await party(s, { guests: 0 });
    const c = await s.client();
    for (let i = 0; i < 10; i++) {
      if (i % 4 === 0) { await c.ask('party:leave'); await c.join(code, 'x'); }
      assert.equal((await c.ask('party:chat', { text: 'x' })).ok, true);
    }
    await c.ask('party:leave');
    await c.join(code, 'x');
    assert.equal((await c.ask('party:chat', { text: 'x' })).error, 'busy');
    await s.skip(10_000);
    assert.equal((await c.ask('party:chat', { text: 'x' })).ok, true);
  });

  on('chat carries the wall clock', async (s) => {
    const { host } = await party(s, { guests: 0 });
    await s.skip(50_000);
    await host.ask('party:chat', { text: 'x' });
    assert.ok(Math.abs((await host.receive<ChatMessage>('party:message')).timestamp - Date.now()) < 1000);
  });

  on('3 knocks in 30 s per socket', async (s) => {
    const { host, code } = await party(s, { guests: 0, started: true });
    const c = await s.client();
    for (let i = 0; i < 3; i++) {
      assert.equal((await c.join(code, 'Nag')).error, 'pending');
      assert.equal((await c.join(code, 'Nag')).error, 'pending', 'the same one');
      await c.ask('party:cancelJoin');
    }
    assert.equal((await c.join(code, 'Nag')).error, 'busy');
    assert.equal(host.got('party:joinRequested').length, 3);
    await s.skip(30_000);
    assert.equal((await c.join(code, 'Nag')).error, 'pending');
  });

  on('30 s before a declined name may knock again from the same socket', async (s) => {
    const { host, code } = await party(s, { guests: 0, started: true });
    const c = await s.client();
    await c.join(code, 'Nag');
    await host.ask('party:decline', { requestId: (await host.receive('party:joinRequested')).requestId });
    await c.receive('party:declined');
    assert.equal((await c.join(code, ' nag ')).error, 'busy');
    assert.equal((await c.join(code, 'Other')).error, 'pending');
    await c.ask('party:cancelJoin');
    const d = await s.client();
    assert.equal((await d.join(code, 'Nag')).error, 'pending');
    await s.skip(30_000);
    assert.equal((await c.join(code, 'Nag')).error, 'pending');
  });

  on('5 media commands in 10 s per room', async (s) => {
    const { host, guest } = await party(s, { started: true });
    for (let i = 0; i < 5; i++) assert.equal((await host.command({ type: 'media', mediaId: 10 + i }, `m${i}`)).ok, true);
    assert.equal((await host.command({ type: 'media', mediaId: 20 })).error, 'busy');
    assert.equal((await host.command({ type: 'media', mediaId: 14 }, 'm4')).ok, true, 'the last one sent again');
    assert.equal((await host.command({ type: 'pause' })).ok, true);
    assert.equal(host.timeline().mediaId, 14);
    assert.equal((await guest.command({ type: 'media', mediaId: 20 })).error, 'notHost');
    await s.skip(10_000);
    assert.equal((await host.command({ type: 'media', mediaId: 20 })).ok, true);
  });
});

test('a create that fails leaves no room', { timeout: 10_000 }, async () => {
  const s = await startServer();
  const { addMember } = PartyRoom.prototype;
  const { error } = console;
  console.error = () => {};
  try {
    PartyRoom.prototype.addMember = () => { throw new Error('bug'); };
    const c = await s.client();
    assert.equal((await c.create({ createId: ID })).error, 'failed');
    assert.equal(s.party.rooms.size, 0);
    PartyRoom.prototype.addMember = addMember;
    assert.equal((await c.create({ createId: ID })).ok, true);
  } finally {
    PartyRoom.prototype.addMember = addMember;
    console.error = error;
    await s.close();
  }
});
