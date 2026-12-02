// Server speed (spec 6.7): browsing the library while a party plays must not hold up the party's messages.
// With a 40-file library, opening the library, a player and /api/audio-tracks (and the other probing routes) for
// 10 titles never delays a party:* ack by more than 50 ms over its idle round trip.
// Run in Task 7: node --test tests/party/rig/speed.test.mjs
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { io } from 'socket.io-client';
import { makeClip, RIG_DIR } from './clip.mjs';
import { startRigServer } from './server.mjs';
import { trackDir, forgetDir } from './reap.mjs';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const TITLES = 40;
const OPENED = 10;
const ALLOWED_MS = 50;

// Small clips, MKV with two audio tracks and MP4, each linked under 40 names: every path is its own title to probe.
const sources = [
  await makeClip({ seconds: 60, kbps: 500, container: 'mkv', tracks: 2 }),
  await makeClip({ seconds: 60, kbps: 500 }),
];
const library = trackDir(fs.mkdtempSync(path.join(RIG_DIR, 'speed-library-')));
const clips = Array.from({ length: TITLES }, (_, i) => {
  const src = sources[i % sources.length];
  const file = path.join(library, `title-${String(i).padStart(2, '0')}${path.extname(src)}`);
  try { fs.linkSync(src, file); } catch { fs.copyFileSync(src, file); }
  return file;
});

let rig = null;
const sockets = [];
after(async () => {
  for (const s of sockets) s.disconnect();
  if (rig) await rig.close();
  fs.rmSync(library, { recursive: true, force: true });
  forgetDir(library);
});

const median = (v) => { const s = [...v].sort((a, b) => a - b); return s[Math.floor(s.length / 2)]; };

/** Pings every `everyMs` for `ms`, each on its own; resolves to every round trip in ms. */
async function pings(socket, ms, everyMs = 20) {
  const trips = [];
  const pending = [];
  for (const end = Date.now() + ms; Date.now() < end; await sleep(everyMs)) {
    const sent = performance.now();
    pending.push(socket.timeout(5000).emitWithAck('party:ping').then(() => trips.push(performance.now() - sent)));
  }
  await Promise.all(pending);
  return trips;
}

test('a playing party answers as fast while 10 titles are opened as when idle', { timeout: 1_200_000 }, async () => {
  rig = await startRigServer({ clips });
  const id = (file) => rig.ids[path.basename(file)];
  const get = async (p) => {
    const r = await fetch(rig.origin + p);
    await r.arrayBuffer();
    assert.ok(r.status < 500, `${p}: ${r.status}`);
  };
  /** Everything a person opening a title's player causes, plus the library around it. */
  const open = (mediaId) => Promise.all([
    get('/'), get('/api/media'),
    get(`/player/${mediaId}`), get(`/api/media?id=${mediaId}`), get(`/api/audio-tracks?id=${mediaId}`),
    get(`/api/subtitles?id=${mediaId}`), get(`/api/media-info?id=${mediaId}`),
  ]);

  // A host that plays as far as the server can tell, reporting 4 times a second.
  const socket = io(rig.origin, { auth: { protocol: 2 }, reconnection: false, forceNew: true, transports: ['websocket'] });
  sockets.push(socket);
  const last = {};
  socket.onAny((event, data) => { last[event] = data; });
  await new Promise((resolve, reject) => { socket.once('connect', resolve); socket.once('connect_error', reject); });
  const seat = await socket.timeout(5000).emitWithAck('party:create', { mediaId: id(clips[0]), name: 'Host', startPosition: 0 });
  assert.equal(seat.ok, true, seat.error);
  last['party:timeline'] ??= seat.snapshot.timelines.at(-1);
  const beat = setInterval(() => {
    const t = last['party:timeline'];
    socket.emit('party:report', { rev: t.rev, mediaId: t.mediaId, position: t.position, buffered: 10, stalled: false, loaded: true, hidden: false, blocked: false, ended: false, cannotPlay: false, rtt: 5 });
  }, 250);
  try {
    assert.equal((await socket.timeout(5000).emitWithAck('party:start')).ok, true);
    for (let i = 0; i < 400 && !last['party:timeline']?.playing; i++) await sleep(50); // start waits up to 15 s (11.1)
    assert.equal(last['party:timeline'].playing, true, 'the party plays');

    // Every route once, on a title that is not measured: loading the routes' code is not what is judged here.
    await open(id(clips[0]));
    await sleep(500);

    const idle = await pings(socket, 4000);
    const base = median(idle);

    const opened = clips.slice(1, 1 + OPENED).map(id);
    let loading = true;
    const during = [];
    const pinging = (async () => { while (loading) during.push(...await pings(socket, 250)); })();
    const began = performance.now();
    await Promise.all(opened.map(open));
    const loadMs = performance.now() - began;
    loading = false;
    await pinging;

    const worst = Math.max(...during);
    const report = `idle median ${base.toFixed(1)} ms (n=${idle.length}), worst under load ${worst.toFixed(1)} ms ` +
      `(median ${median(during).toFixed(1)}, n=${during.length}), ${OPENED} titles opened in ${Math.round(loadMs)} ms`;
    console.log(`[speed] ${report}`);
    assert.ok(during.length >= 10, `too few pings while loading: ${report}`);
    assert.ok(worst - base <= ALLOWED_MS, `a party:ping ack was ${(worst - base).toFixed(1)} ms late: ${report}`);
    assert.equal(last['party:timeline'].playing, true, 'still playing');
  } finally {
    clearInterval(beat);
  }
});
