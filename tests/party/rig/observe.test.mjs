// The observer against the real server: what it says the timeline is, is what pages are judged by.
// Also the real wiring of the party server (library, ffprobe), and that the old party still works beside it.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { io } from 'socket.io-client';
import { makeClip } from './clip.mjs';
import { startRigServer } from './server.mjs';
import { observe, errorAgainst } from './measure.mjs';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const clip = await makeClip({ seconds: 30 });
let rigStarting;
const getRig = () => (rigStarting ??= startRigServer({ clips: [clip] }));
const open = [];
after(async () => {
  for (const c of open) await c.close();
  if (rigStarting) await (await rigStarting).close();
});

async function until(what, ms = 5000) {
  for (const end = Date.now() + ms; Date.now() < end; await sleep(10)) { const v = what(); if (v) return v; }
  throw new Error(`not within ${ms} ms: ${what}`);
}

async function client(auth) {
  const socket = io((await getRig()).origin, { auth, reconnection: false, forceNew: true, transports: ['websocket'] });
  const c = { socket, last: {}, ask: (event, data) => socket.timeout(5000).emitWithAck(event, data), close: () => socket.disconnect() };
  socket.onAny((event, data) => { c.last[event] = data; });
  open.push(c);
  await new Promise((resolve, reject) => { socket.once('connect', resolve); socket.once('connect_error', reject); });
  return c;
}

/** A host that plays for real as far as the server can tell. */
async function host() {
  const c = await client({ protocol: 2 });
  c.seat = await c.ask('party:create', { mediaId: (await getRig()).ids[path.basename(clip)], name: 'Host', startPosition: 0 });
  assert.equal(c.seat.ok, true, c.seat.error);
  c.last['party:timeline'] ??= c.seat.snapshot.timelines.at(-1);
  const beat = setInterval(() => {
    const t = c.last['party:timeline'];
    c.socket.emit('party:report', { rev: t.rev, mediaId: t.mediaId, position: t.position, buffered: 10, stalled: false, loaded: true, hidden: false, blocked: false, ended: false, cannotPlay: false, rtt: 5 });
  }, 250);
  const { close } = c;
  c.close = () => { clearInterval(beat); close(); };
  c.command = (command) => c.ask('party:command', { commandId: `c${Math.random()}`, command });
  return c;
}

const observing = async (code, o) => { const w = await observe((await getRig()).origin, code, o); open.push(w); return w; };

test('errorAgainst: ahead is positive, on the server clock, nothing moves before its moment or outside the film', () => {
  const t = { position: 10, playing: true, at: 5000, duration: 60 };
  const at = (position, local, o = {}, offset = 0) => errorAgainst({ ...t, ...o }, { at: local, position }, (ms) => ms + offset);
  assert.equal(at(12.5, 7000), 0.5);
  assert.equal(at(11.5, 7000), -0.5);
  assert.equal(at(12, 2000, {}, 5000), 0, 'a clock 5 s behind the server');
  assert.equal(at(10, 4000), 0, 'not due yet');
  assert.equal(at(10, 9000, { playing: false }), 0);
  assert.equal(at(60, 99_000), 0, 'the end');
  assert.equal(at(100, 95_000, { duration: 0 }), 0, 'unknown duration');
});

test('the observer follows a real party, is nobody to wait for, and leaves', { timeout: 900_000 }, async () => {
  const h = await host();
  const { code } = h.seat;
  const watch = await observing(code);
  const t0 = watch.timeline();
  assert.deepEqual([t0.playing, t0.position, t0.mediaId], [false, 0, h.last['party:timeline'].mediaId]);
  await until(() => h.last['party:timeline'].duration > 0);
  assert.ok(Math.abs(h.last['party:timeline'].duration - 30) < 0.1, `ffprobe says ${h.last['party:timeline'].duration}`);
  const listed = await until(() => h.last['party:members'].members.find((m) => m.name === 'Observer' && m.status === 'hidden'));
  assert.equal(listed.isHost, false);

  const pong = await h.ask('party:ping');
  assert.ok(Math.abs(watch.serverNow() - pong.serverTime) < 30, `${watch.serverNow() - pong.serverTime}`);

  await h.ask('party:start');
  const began = Date.now();
  await until(() => watch.timeline().playing && h.last['party:timeline'].playing);
  assert.ok(Date.now() - began < 2500, `the start did not wait for the observer: ${Date.now() - began} ms`);
  await sleep(1000);
  const due = h.last['party:timeline'].position + (watch.serverNow() - h.last['party:timeline'].at) / 1000;
  const error = errorAgainst(watch.timeline(), { at: Date.now(), position: due + 0.25 }, watch.serverNow);
  assert.ok(Math.abs(error - 0.25) < 0.01, `${error}`);

  const { rev } = watch.timeline();
  await h.command({ type: 'pause' });
  const next = await until(() => h.last['party:timeline'].rev > rev && h.last['party:timeline']);
  if (watch.serverNow() < next.at - 20) assert.equal(watch.timeline().rev, rev, 'announced, but not due');
  await until(() => watch.timeline().rev === next.rev);
  assert.ok(watch.serverNow() >= next.at);

  await h.command({ type: 'seek', to: 20 });
  await until(() => watch.timeline().position === 20);
  await h.command({ type: 'play' });
  await until(() => watch.timeline().playing, 3000);

  await sleep(12_000); // 10 s of film are left
  assert.equal(watch.timeline().playing, false, 'the measured end of the film stopped it');
  assert.ok(Math.abs(watch.timeline().position - 30) < 0.1);

  await watch.close();
  await until(() => !h.last['party:members'].members.some((m) => m.name === 'Observer'));
  assert.throws(() => watch.timeline());
});

test('a started party has to let the observer in', { timeout: 60_000 }, async () => {
  const h = await host();
  await h.ask('party:start');
  h.socket.on('party:joinRequested', ({ requestId, name }) => h.ask(name === 'Yes' ? 'party:approve' : 'party:decline', { requestId }));
  const watch = await observing(h.seat.code, { name: 'Yes' });
  assert.equal(watch.timeline().mediaId, h.last['party:timeline'].mediaId);
  await assert.rejects(observe((await getRig()).origin, h.seat.code, { name: 'No' }), /not let in: declined/);
  await assert.rejects(observe((await getRig()).origin, 'NOPE22'), /noRoom/);
  await watch.close();
});

test('an observer that is made host fails, until and at its close', { timeout: 60_000 }, async () => {
  const h = await host();
  const watch = await observe((await getRig()).origin, h.seat.code);
  watch.timeline();
  await h.ask('party:leave');
  await until(() => { try { watch.timeline(); return false; } catch (e) { return /made host/.test(e.message); } });
  assert.throws(() => watch.serverNow(), /made host/);
  await assert.rejects(watch.close(), /made host/);
});

test('a title the library does not have', async () => {
  const c = await client({ protocol: 2 });
  assert.equal((await c.ask('party:create', { mediaId: 987654, name: 'x', startPosition: 0 })).error, 'noMedia');
});

test('the old party works as before, beside the new one, and its quiet clients stay connected', { timeout: 60_000 }, async () => {
  const a = await client(undefined);
  const b = await client(undefined);
  const made = await a.ask('create-room', { mediaId: 1, hostName: 'Old host' });
  assert.equal(made.success, true);
  const joined = await b.ask('join-room', { roomCode: made.roomCode, guestName: 'Old guest' });
  assert.deepEqual([joined.success, joined.isHost, joined.members.length], [true, false, 2]);
  assert.equal((await b.ask('get-room-info', { roomCode: made.roomCode })).memberCount, 2);
  a.socket.emit('party-started', { roomCode: made.roomCode });
  await until(() => b.last['party-started']);
  a.socket.emit('playback-event', { roomCode: made.roomCode, type: 'play', currentTime: 3 });
  assert.equal((await until(() => b.last['playback-sync']?.type === 'play' && b.last['playback-sync'])).currentTime, 3);
  b.socket.emit('chat-message', { roomCode: made.roomCode, text: 'hello' });
  await until(() => a.last['new-message']?.text === 'hello');
  a.socket.emit('ping');
  await until(() => a.last.pong);
  assert.equal((await a.ask('party:list')).error, 'update');
  const offer = { type: 'offer', sdp: 'x'.repeat(100_000) }; // far more than a voice offer
  a.socket.emit('webrtc-offer', { roomCode: made.roomCode, targetSocketId: b.socket.id, offer });
  assert.deepEqual((await until(() => b.last['webrtc-offer'])).offer, offer);
  await sleep(12_000);
  assert.ok(a.socket.connected && b.socket.connected);
  b.socket.emit('chat-message', { text: 'x'.repeat(300_000) });
  await until(() => !b.socket.connected);
});
