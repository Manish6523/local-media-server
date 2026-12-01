// The rig measures drift by reading a frame number from the picture, so it has to be right before any
// sync work is judged by it. Everything here is real: Chrome, the production server, ffmpeg, sockets.
// Run: npm run test:party:rig   (the first run builds .rig/app, which takes a few minutes)
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { execFileSync, spawn } from 'node:child_process';
import { makeClip } from './clip.mjs';
import { startProxy } from './proxy.mjs';
import { startRigServer, ROOT } from './server.mjs';
import { launch, sleep } from './browser.mjs';
import { io } from 'socket.io-client';
import { screenPosition, gap } from './measure.mjs';

const clip = await makeClip({ seconds: 30 });
const long = await makeClip({ seconds: 180 });
// No audio track: playback then starts from the video clock alone, which keeps two pages' start times within a frame.
const silent = await makeClip({ seconds: 30, audio: 'none' });
const idOf = async (file) => (await getRig()).ids[path.basename(file)];
let rigStarting;
const getRig = () => (rigStarting ??= startRigServer({ clips: [clip, long, silent] }));
const pages = [];
const open = async (url, options) => {
  const rig = await getRig();
  const page = await launch(rig.origin, options);
  pages.push(page);
  await page.goto(url, "!!document.querySelector('video') && document.querySelector('video').readyState >= 2");
  return page;
};
const seekPaused = (page, t) => page.eval(`(async () => {
  const v = document.querySelector('video');
  v.pause();
  await new Promise((r) => { v.addEventListener('seeked', r, { once: true }); v.currentTime = ${t}; });
  return true;
})()`);
after(async () => {
  await Promise.all(pages.map((p) => p.close().catch(() => {})));
  if (rigStarting) await (await rigStarting).close();
});

test('a rig build leaves the repository .next alone', { timeout: 900000 }, async () => {
  const stat = (f) => fs.statSync(path.join(ROOT, '.next', f)).mtimeMs;
  const before = [stat('.'), stat('BUILD_ID')];
  const second = await startRigServer({ clips: [clip, long], force: true });
  try { assert.equal(second.built, true); } finally { await second.close(); }
  assert.deepEqual([stat('.'), stat('BUILD_ID')], before);
  const third = await startRigServer({ clips: [clip, long, silent] });
  try { assert.equal(third.built, false, 'an unchanged tree is not rebuilt'); } finally { await third.close(); }
});

test('frame 350 is read at 7.0 s', { timeout: 60000 }, async () => {
  const page = await open(`/api/stream?id=${await idOf(clip)}`);
  await seekPaused(page, 7.0);
  const s = await screenPosition(page);
  assert.equal(s.frame, 350);
  assert.equal(s.position, 7);
});

test('a page 1 s behind measures 1.00 +- 0.03', { timeout: 60000 }, async () => {
  const id = await idOf(silent);
  const [a, b] = [await open(`/api/stream?id=${id}`), await open(`/api/stream?id=${id}`)];
  await seekPaused(a, 6);
  await seekPaused(b, 5);
  // Both start at the same wall-clock instant, so b stays exactly 1 s behind.
  const start = Date.now() + 1500;
  const go = `new Promise((r) => setTimeout(() => document.querySelector('video').play().then(r), ${start} - Date.now()))`;
  await Promise.all([a.eval(go), b.eval(go)]);
  await sleep(3000);
  const gaps = [];
  for (let i = 0; i < 3; i++) {
    const [sa, sb] = [await screenPosition(a), await screenPosition(b)];
    assert.ok(sa.playing && sb.playing);
    gaps.push(gap(sa, sb));
    await sleep(500);
  }
  for (const g of gaps) assert.ok(Math.abs(g - 1) <= 0.03, `gaps ${gaps.map((x) => x.toFixed(3))}`);
});

test('two pages on one frame measure 0', { timeout: 60000 }, async () => {
  const id = await idOf(clip);
  const [a, b] = [await open(`/api/stream?id=${id}`), await open(`/api/stream?id=${id}`)];
  await seekPaused(a, 7);
  await seekPaused(b, 7);
  const [sa, sb] = [await screenPosition(a), await screenPosition(b)];
  assert.equal(sa.frame, sb.frame);
  assert.equal(gap(sa, sb), 0);
});

test('the 4000 kbps clip is 3800-4300 kbps', () => {
  const out = execFileSync('ffprobe', ['-v', 'error', '-show_entries', 'format=bit_rate', '-of', 'default=nw=1:nk=1', clip], { encoding: 'utf8' });
  const kbps = Number(out) / 1000;
  assert.ok(kbps >= 3800 && kbps <= 4300, `${kbps} kbps`);
});

/** A TCP echo server that can also push bytes of its own. */
async function echoServer() {
  const sockets = new Set();
  const server = net.createServer((s) => { sockets.add(s); s.on('data', (d) => s.write(d)); s.on('error', () => {}); s.on('close', () => sockets.delete(s)); });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return {
    port: server.address().port,
    push: (data) => { for (const s of sockets) s.write(data); },
    close: () => { for (const s of sockets) s.destroy(); return new Promise((r) => server.close(r)); },
  };
}
const connect = (origin) => new Promise((resolve) => {
  const s = net.connect(Number(new URL(origin).port), '127.0.0.1', () => resolve(s));
  s.received = [];
  s.hungUp = false;
  s.on('data', (d) => s.received.push(d.toString()));
  s.on('close', () => { s.hungUp = true; });
  s.on('error', () => {});
});

test('proxy delay of 100 ms gives a 200-260 ms round trip', async () => {
  const echo = await echoServer();
  const proxy = await startProxy(echo.port);
  const s = await connect(proxy.origin);
  try {
    const times = [];
    for (let i = 0; i < 7; i++) {
      s.received.length = 0;
      proxy.set({ delayMs: 100 });
      const t = performance.now();
      s.write('x');
      while (!s.received.length) await sleep(1);
      times.push(performance.now() - t);
    }
    times.sort((a, b) => a - b);
    const median = times[3];
    assert.ok(median >= 200 && median <= 260, `median ${median.toFixed(0)} ms of ${times.map((x) => x.toFixed(0))}`);
  } finally { s.destroy(); await proxy.close(); await echo.close(); }
});

test('blackhole for 10 s passes no byte and closes no socket', { timeout: 60000 }, async () => {
  const echo = await echoServer();
  const proxy = await startProxy(echo.port);
  const s = await connect(proxy.origin);
  try {
    s.write('before');
    while (!s.received.length) await sleep(5);
    s.received.length = 0;
    proxy.set({ blackhole: true });
    s.write('up');       // browser -> server
    echo.push('down');   // server -> browser
    await sleep(10000);
    assert.deepEqual(s.received, [], 'nothing reached the client');
    assert.equal(s.hungUp, false, 'the client socket stayed open');
    proxy.set({ blackhole: false });
    for (let i = 0; i < 100 && !s.received.join('').includes('up'); i++) await sleep(20);
    assert.ok(s.received.join('').includes('down') && s.received.join('').includes('up'), 'held bytes flow again');
  } finally { s.destroy(); await proxy.close(); await echo.close(); }
});

// Chrome reads ahead, so a throttle applied after load only produces a stall once the buffer drains.
// How much it has by then varies: at 60% that took 46 to over 120 s.
const THROTTLE_PERCENT = Number(process.env.RIG_THROTTLE_PERCENT || 20);
test(`throttling a 180 s clip to ${THROTTLE_PERCENT}% after load produces a waiting event within 120 s`, { timeout: 240000 }, async () => {
  const proxy = await startProxy((await getRig()).port);
  const page = await launch(proxy.origin);
  pages.push(page);
  try {
    await page.goto(`/api/stream?id=${await idOf(long)}`, "!!document.querySelector('video') && document.querySelector('video').readyState >= 3");
    await page.eval(`window.__waiting = 0; const v = document.querySelector('video'); v.addEventListener('waiting', () => window.__waiting++); v.muted = true; v.play().then(() => true)`);
    await page.waitFor("document.querySelector('video').currentTime > 2", 20000);
    const kbps = Number(execFileSync('ffprobe', ['-v', 'error', '-show_entries', 'format=bit_rate', '-of', 'default=nw=1:nk=1', long], { encoding: 'utf8' })) / 1000;
    await page.eval('window.__waiting = 0');
    proxy.set({ kbps: Math.round((kbps * THROTTLE_PERCENT) / 100) });
    const began = Date.now();
    await page.waitFor('window.__waiting > 0', 120000);
    console.log(`# waiting after ${((Date.now() - began) / 1000).toFixed(0)} s at ${THROTTLE_PERCENT}% of ${kbps.toFixed(0)} kbps`);
  } finally { await proxy.close(); }
});

test('SIGTERM to a child that launched a browser and a server leaves neither', { timeout: 120000 }, async () => {
  const dir = new URL('.', import.meta.url).pathname;
  const script = `
    import { launch } from ${JSON.stringify(dir + 'browser.mjs')};
    import { startRigServer } from ${JSON.stringify(dir + 'server.mjs')};
    import { makeClip } from ${JSON.stringify(dir + 'clip.mjs')};
    const encoding = makeClip({ seconds: 200, kbps: 3333 });   // a clip nobody has made yet
    const server = await startRigServer({ clips: [] });
    const page = await launch(server.origin);
    console.log('READY ' + JSON.stringify({ chrome: page.pid, server: server.pid(), ffmpeg: encoding.child.pid }));
    setInterval(() => {}, 1000);
  `;
  const child = spawn(process.execPath, ['--input-type=module', '-e', script], { stdio: ['ignore', 'pipe', 'inherit'] });
  const pids = await new Promise((resolve, reject) => {
    let out = '';
    child.stdout.on('data', (d) => { out += d; const m = /READY (\{.*\})/.exec(out); if (m) resolve(JSON.parse(m[1])); });
    child.once('exit', (code) => reject(new Error(`child exited ${code} before ready`)));
  });
  const alive = (pgid) => { try { process.kill(-pgid, 0); return true; } catch { return false; } };
  assert.ok(alive(pids.chrome) && alive(pids.server) && alive(pids.ffmpeg), 'all three were running');
  const exited = new Promise((r) => child.once('exit', r));
  child.kill('SIGTERM');
  await exited;
  await sleep(300);
  assert.equal(alive(pids.chrome), false, 'browser group gone');
  assert.equal(alive(pids.server), false, 'server group gone');
  assert.equal(alive(pids.ffmpeg), false, 'ffmpeg group gone');
  const left = fs.readdirSync(path.join(ROOT, '.rig/clips')).filter((f) => f.includes('3333k'));
  assert.deepEqual(left, [], 'no half-written clip is left in the cache');
});

test('a stalled page is not carried forward by the measurement', { timeout: 90000 }, async () => {
  const proxy = await startProxy((await getRig()).port);
  const page = await launch(proxy.origin);
  pages.push(page);
  try {
    await page.goto(`/api/stream?id=${await idOf(long)}`, "!!document.querySelector('video') && document.querySelector('video').readyState >= 3");
    await page.eval("document.querySelector('video').muted = true; document.querySelector('video').play().then(() => true)");
    await page.waitFor("document.querySelector('video').currentTime > 1", 20000);
    const running = await screenPosition(page);
    assert.equal(running.playing, true, 'a page that is playing reports it');
    proxy.set({ blackhole: true });
    await page.eval("document.querySelector('video').currentTime = 179; true");   // far beyond what was read ahead
    await sleep(1500);
    const first = await screenPosition(page);
    await sleep(1000);
    const second = await screenPosition(page);
    assert.equal(first.playing, false, 'a page that is not advancing is not playing');
    assert.equal(gap(second, first), 0, 'and is not carried forward');
  } finally { proxy.set({ blackhole: false }); await proxy.close(); }
});

test('gap carries a playing page at its playback rate', () => {
  const a = { at: 1000, position: 10, playing: true, rate: 2 };
  const b = { at: 2000, position: 10.5, playing: true, rate: 1 };
  assert.equal(gap(a, b), 12 - 10.5);
  assert.equal(gap({ ...a, playing: false }, b), 10 - 10.5);
});

test('websocket traffic goes through the proxy, is delayed by it, and survives dropAll', { timeout: 60000 }, async () => {
  const proxy = await startProxy((await getRig()).port);
  const socket = io(proxy.origin, { transports: ['websocket'], reconnectionDelay: 100 });
  try {
    await new Promise((resolve) => socket.once('connect', resolve));
    proxy.set({ delayMs: 100 });
    const t = performance.now();
    await new Promise((resolve) => { socket.once('pong', resolve); socket.emit('ping'); });
    const rtt = performance.now() - t;
    assert.ok(rtt >= 190 && rtt <= 400, `round trip ${rtt.toFixed(0)} ms`);
    proxy.set({ delayMs: 0 });
    const dropped = new Promise((resolve) => socket.once('disconnect', resolve));
    proxy.dropAll();
    await dropped;
    await new Promise((resolve) => socket.once('connect', resolve));
  } finally { socket.close(); await proxy.close(); }
});

test('restart() brings the server back on the same port with its library', { timeout: 120000 }, async () => {
  const second = await startRigServer({ clips: [silent] });
  try {
    const id = second.ids[path.basename(silent)];
    await second.restart();
    const r = await fetch(`${second.origin}/api/media?id=${id}`);
    assert.equal(r.status, 200);
    assert.equal((await r.json()).filename, path.basename(silent));
  } finally { await second.close(); }
});

test('lanOrigin reaches the server', async () => {
  const rig = await getRig();
  assert.notEqual(rig.lanOrigin, undefined);
  assert.equal((await fetch(`${rig.lanOrigin}/api/system-info`)).status, 200);
});

test('autoplay: false refuses play() without a click, autoplay: true allows it', { timeout: 60000 }, async () => {
  const rig = await getRig();
  const src = `/api/stream?id=${await idOf(silent)}`;
  const tryPlay = `(async () => { const v = document.createElement('video'); v.src = ${JSON.stringify(src)}; document.body.append(v);
    try { await v.play(); return 'played'; } catch (e) { return e.name; } })()`;
  for (const [autoplay, expected] of [[false, 'NotAllowedError'], [true, 'played']]) {
    const page = await launch(rig.origin, { autoplay });
    pages.push(page);
    await page.goto('api/system-info');
    assert.equal(await page.eval(tryPlay), expected, `autoplay ${autoplay}`);
  }
});

test('freeze() stops the page and resume() restarts it', { timeout: 60000 }, async () => {
  const page = await open(`/api/stream?id=${await idOf(silent)}`);
  await page.eval("window.__ticks = []; setInterval(() => window.__ticks.push(performance.now()), 100); true");
  await sleep(1000);
  await page.freeze();
  await sleep(2000);
  await page.resume();
  await sleep(1000);
  const ticks = await page.eval('window.__ticks');
  const gaps = ticks.slice(1).map((t, i) => t - ticks[i]);
  assert.ok(Math.max(...gaps) > 1500, `longest pause between ticks ${Math.max(...gaps).toFixed(0)} ms`);
  assert.ok(ticks.length > 15, 'it ticked before and after');
});
