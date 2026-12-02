// Pairing the TV with its server (plan 3 Task 5). The first tests use the mock server; the last one the real
// production build (rig server in .rig/app, its own port and data), the PC settings page in headless Chrome and
// the TV app opened from disk (file://, origin "null") through a recording HTTP proxy.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { APP_DIR, startServer, launch, sleep } from './harness.mjs';

const ROOT = path.resolve(APP_DIR, '../..');
const ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const KEY = { left: 37, up: 38, right: 39, down: 40, enter: 13, back: 461 };
const read = (f) => fs.readFileSync(path.join(APP_DIR, f), 'utf8');

const cleanup = [];
after(async () => { for (const c of cleanup.reverse()) await c(); });

/** Opens a TV page from disk; `until` defaults to that page having loaded. */
async function openTv(page, file, until) {
  await page.cdp('Page.navigate', { url: pathToFileURL(path.join(APP_DIR, 'index.html')).href.replace('index.html', file) });
  await page.waitFor(until || `location.protocol === 'file:' && location.pathname.endsWith(${JSON.stringify('/' + file.split('?')[0])}) && document.readyState === 'complete'`, 15000);
}

const onPairScreen = "location.pathname.endsWith('/settings.html') && document.readyState === 'complete' && !!window.settingsApp && !document.getElementById('pair-screen').classList.contains('hidden')";

/** Types a code with the remote only: Up cycles a cell through the alphabet, number keys fill it, Right moves on; Enter pairs. */
async function enterCode(page, code) {
  for (let i = 0; i < code.length; i++) {
    const ch = code[i];
    if (/[2-9]/.test(ch)) {
      await page.key(48 + Number(ch));
    } else {
      for (let n = 0; n <= ALPHABET.indexOf(ch); n++) await page.key(KEY.up);
      if (i < code.length - 1) await page.key(KEY.right);
    }
  }
  assert.equal(await page.eval("settingsApp.pairCode.value()"), code);
  await page.key(KEY.enter);
}

test('no fetch or XHR to the server outside api.js except with API.tvHeaders(); the scan stream uses API.scanUrl()', () => {
  for (const f of fs.readdirSync(APP_DIR).filter((n) => n.endsWith('.js') && n !== 'api.js')) {
    read(f).split('\n').forEach((line, i) => {
      if (/\bfetch\(|XMLHttpRequest/.test(line)) assert.match(line, /API\.tvHeaders\(\)/, `${f}:${i + 1}: ${line.trim()}`);
      if (/new EventSource\(/.test(line)) assert.match(line, /API\.scanUrl\(\)/, `${f}:${i + 1}`);
    });
  }
  // hls.js requests (solo transcoding) carry the header too
  assert.match(read('player.js'), /xhrSetup: \(xhr, url\) => \{[\s\S]{0,400}API\.tvHeaders\(\)[\s\S]{0,200}setRequestHeader/);
});

test('mock: an unpaired TV lands on the pairing screen; Back keeps it there; a wrong code says so; the right one pairs and goes home', async () => {
  const server = await startServer();
  const page = await launch(server.origin, { tvToken: null });
  try {
    let expected = 'K7M2QX';
    const token = 'Q'.repeat(43);
    server.state.overrides['/api/tv-pair'] = ({ body, send }) => (body && body.code === expected && body.name === 'Kitchen'
      ? send(200, { token, id: 'tv1' }) : send(403, { error: 'code' }));

    await page.goto('index.html');
    await page.waitFor(onPairScreen, 10000);
    assert.equal(await page.eval('location.hash'), '#pair');
    assert.equal(await page.eval("document.querySelector('.focusable.focused').getAttribute('data-code-cell')"), '0');
    assert.equal(await page.eval("document.getElementById('pair-name').value"), 'TV');

    await page.key(KEY.back);
    await sleep(300);
    assert.equal(await page.eval(onPairScreen), true, 'Back left the pairing screen');
    // the remote stays inside the screen: Right along the cells reaches Pair, Up from there the name and the address
    const focusedId = () => page.eval("(document.querySelector('.focusable.focused') || {}).id || document.querySelector('.focusable.focused').getAttribute('data-code-cell')");
    for (const k of [KEY.left, KEY.right, KEY.right, KEY.right, KEY.right, KEY.right, KEY.right, KEY.up, KEY.up, KEY.up, KEY.left]) {
      await page.key(k);
      assert.equal(await page.eval("!!document.querySelector('.focusable.focused').closest('#pair-screen')"), true);
      if (k === KEY.right && (await focusedId()) === 'pair-submit') break;
    }
    assert.equal(await focusedId(), 'pair-submit');
    await page.key(KEY.up);
    assert.equal(await focusedId(), 'pair-name');
    await page.key(KEY.up);
    assert.equal(await focusedId(), 'pair-server-ip');
    await page.key(KEY.up);
    assert.equal(await focusedId(), 'pair-server-ip');

    await page.eval("document.getElementById('pair-name').value = 'Kitchen'; settingsApp.pairCode.clear(); settingsApp.pairCode.focus(); true");
    await enterCode(page, 'K7M2QA');
    await page.waitFor("/Wrong or expired code — make a new one on the PC/.test(document.getElementById('pair-msg').textContent)");
    assert.equal(await page.eval("settingsApp.pairCode.value()"), '');
    assert.equal(await page.eval("localStorage.getItem('vidlock_tv_token')"), null);

    // Down from blank is the last character; number keys move on
    await page.key(KEY.down);
    assert.equal(await page.eval("document.querySelector('[data-code-cell=\"0\"]').textContent"), '9');
    await page.key(8);
    await enterCode(page, expected);
    await page.waitFor("location.pathname.endsWith('/index.html') && document.querySelectorAll('.media-card').length > 0", 10000);
    assert.equal(await page.eval("localStorage.getItem('vidlock_tv_token')"), token);
    assert.equal(await page.eval("localStorage.getItem('vidlock_tv_name')"), 'Kitchen');
    const sent = server.find('/api/tv-pair', 'POST');
    assert.equal(sent.length, 2);

    // A server that cannot be reached
    server.state.overrides['/api/tv-pair/status'] = ({ send }) => send(200, { ok: true, paired: false });
    await page.goto('movies.html');
    await page.waitFor(onPairScreen, 10000);
    assert.equal(await page.eval("localStorage.getItem('vidlock_tv_token')"), null, 'paired: false forgets the token');
    await page.eval("document.getElementById('pair-server-ip').value = 'http://127.0.0.1:9'; true");
    expected = 'ABCDEF';
    await page.eval("settingsApp.pairCode.focus(); true");
    await enterCode(page, 'ABCDEF');
    await page.waitFor("document.getElementById('pair-msg').textContent === 'Cannot reach the server'", 10000);
  } finally {
    await page.close();
    await server.close();
  }
});

test('mock: a 403 {"error":"pair"} from any request forgets the token and shows the pairing screen', async () => {
  const server = await startServer();
  const page = await launch(server.origin);
  try {
    await page.goto('index.html');
    await page.waitFor("document.querySelectorAll('.media-card').length > 0", 10000);
    server.state.overrides['/api/media'] = ({ send }) => send(403, { error: 'pair' });
    await page.goto('movies.html');
    await page.waitFor(onPairScreen, 10000);
    assert.equal(await page.eval("localStorage.getItem('vidlock_tv_token')"), null);
    // every request carried the stored token while there was one
    const media = server.find('/api/media');
    assert.ok(media.length >= 2);
  } finally {
    await page.close();
    await server.close();
  }
});

// ---- the real server

const RIG_TIMEOUT = 20 * 60 * 1000;

test('rig: pair from disk with the code of the PC page; the token goes on every request; Remove unpairs', { timeout: RIG_TIMEOUT }, async () => {
  const { startRigServer } = await import(pathToFileURL(path.join(ROOT, 'tests/party/rig/server.mjs')).href);
  const { startHttpProxy } = await import(pathToFileURL(path.join(ROOT, 'tests/party/rig/httpProxy.mjs')).href);
  const { makeClip } = await import(pathToFileURL(path.join(ROOT, 'tests/party/rig/clip.mjs')).href);
  const clip = await makeClip({ seconds: 6 });
  const rig = await startRigServer({ clips: [clip] });
  cleanup.push(() => rig.close());
  const proxy = await startHttpProxy(rig.port);
  cleanup.push(() => proxy.close());
  const mediaId = Object.values(rig.ids)[0];

  const pc = await launch(rig.origin, { tvToken: null });
  cleanup.push(() => pc.close());
  const tv = await launch(proxy.origin, { tvToken: null });
  cleanup.push(() => tv.close());

  // An unpaired TV opening home lands on the pairing screen.
  await openTv(tv, 'index.html', onPairScreen);

  // The code shown on the PC settings page
  await pc.goto('settings');
  await pc.waitFor("!!document.getElementById('tv-pair-new')", 60000);
  await pc.eval("document.getElementById('tv-pair-new').click(); true");
  await pc.waitFor("/^[A-Z2-9]{6}$/.test((document.getElementById('tv-pair-code') || {}).textContent || '')", 10000);
  const code = await pc.eval("document.getElementById('tv-pair-code').textContent");
  assert.match(await pc.eval("document.getElementById('tv-pair-countdown').textContent"), /Valid for [45]:\d\d/);

  await tv.eval("document.getElementById('pair-name').value = 'Rig TV'; true");
  await enterCode(tv, code);
  await tv.waitFor("location.pathname.endsWith('/index.html') && document.querySelectorAll('.media-card').length > 0", 20000);
  const token = await tv.eval("localStorage.getItem('vidlock_tv_token')");
  assert.match(token, /^[A-Za-z0-9_-]{43}$/);
  // The PC sees the TV and stops showing the used code
  await pc.waitFor("document.body.textContent.indexOf('Rig TV') !== -1 && !document.getElementById('tv-pair-code')", 10000);

  // With the token: what the TV does all works, and carries it.
  proxy.clear();
  await openTv(tv, 'movies.html');
  await tv.waitFor("document.querySelectorAll('.media-card').length > 0", 15000);
  const outcome = (js) => tv.eval(`(${js}).then(() => 'ok', (e) => e.message)`);
  assert.equal(await outcome("API.post('/api/config', { enableAutoTrailerBg: false })"), 'ok', 'settings change');
  assert.equal(await outcome(`API.toggleFavorite(${mediaId}, true)`), 'ok', 'favourite');
  assert.equal(await outcome(`API.put('/api/watch-progress', { id: ${mediaId}, currentTime: 20, duration: 60 })`), 'ok', 'watch progress');
  // no OpenSubtitles key on the rig: an HTTP answer (not a CORS failure) is what is checked
  assert.match(await outcome(`API.get('/api/subtitles/search?id=${mediaId}')`), /^(ok|HTTP \d{3})$/, 'subtitle search');
  const media = await (await fetch(`${rig.origin}/api/media`)).json();
  const item = media.find((m) => m.id === mediaId);
  assert.equal(item.is_favorite, 1);
  assert.equal(Math.round(item.watch_progress), 20); // the server ignores under 5 s
  assert.equal((await (await fetch(`${rig.origin}/api/config`)).json()).enableAutoTrailerBg, false);
  // the scan stream (EventSource: the token in the query)
  assert.equal(await tv.eval(`new Promise((resolve) => {
    const es = new EventSource(API.scanUrl());
    const done = (v) => { es.close(); resolve(v); };
    es.onmessage = () => done(true);
    es.onerror = () => done(false);
    setTimeout(() => done(false), 30000);
  })`), true, 'scan');

  const fromTv = proxy.requests.filter((r) => r.headers.origin && r.method !== 'OPTIONS');
  assert.ok(fromTv.length >= 8, `${fromTv.length} requests`);
  for (const r of fromTv) {
    assert.equal(r.headers.origin, 'null', r.url);
    if (r.url.startsWith('/api/scan?')) assert.equal(new URL(r.url, 'http://x').searchParams.get('tv'), token, r.url);
    else assert.equal(r.headers['x-vidlock-tv'], token, `${r.method} ${r.url}`);
  }
  assert.ok(fromTv.some((r) => r.url.startsWith('/api/scan?')));

  // The party socket from the TV's origin with the token in its auth. The TV page itself opens it once the
  // party bundle exists (plan 3 Tasks 1-2); until then the server side is checked from here.
  const { io } = await import(pathToFileURL(path.join(ROOT, 'node_modules/socket.io-client/build/esm-debug/index.js')).href).catch(() => import('socket.io-client'));
  const PROTOCOL = Number(/PROTOCOL = (\d+)/.exec(fs.readFileSync(path.join(ROOT, 'lib/party/protocol.ts'), 'utf8'))[1]);
  const socket = io(proxy.origin, { auth: { protocol: PROTOCOL, tv: token }, extraHeaders: { Origin: 'null' }, transports: ['websocket'], reconnection: false, forceNew: true });
  await new Promise((resolve, reject) => { socket.once('connect', resolve); socket.once('connect_error', reject); setTimeout(() => reject(new Error('no connect')), 10000); });
  socket.close();

  // "Remove" on the PC: the next TV page shows the pairing screen.
  await pc.eval("document.querySelector('[data-tv-remove]').click(); true");
  await pc.waitFor("!document.querySelector('[data-tv-remove]')", 10000);
  assert.deepEqual(await (await fetch(`${rig.origin}/api/tv-pair`)).json().then((d) => d.pairings), []);
  await openTv(tv, 'series.html', onPairScreen);
  assert.equal(await tv.eval("localStorage.getItem('vidlock_tv_token')"), null);
  assert.deepEqual(tv.errors.filter((e) => !/Failed to fetch|HTTP \d{3}/.test(e)), []);
});
