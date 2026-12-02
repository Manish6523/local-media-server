// The party's screens (Task 11): invite link, resume choice, member states and host buttons, endings, next episode, delay
// setting, how often the player renders, and what a guest's touch does. Production build, real Chromes.
import { test, after, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import { io } from 'socket.io-client';
import { makeClip } from './clip.mjs';
import { sleep } from './browser.mjs';
import { at, button, click, fill, inSync, rigUnder, says, until, video } from './ui.mjs';

const film = await makeClip({ seconds: 120 });
const ep1 = await makeClip({ seconds: 60 });
const ep2 = await makeClip({ seconds: 61 });

const R = rigUnder(after, [film, ep1, ep2], { series: [ep1, ep2] });
const T = (ms) => ({ timeout: ms });
const say = (text) => console.log(`# ${text}`);
afterEach(() => R.sweep());

/**
 * Runs after the rig's own watcher: keeps the page's socket, notes the commands it sends, and can make the page hear a push
 * (`rig.hear(event, payload)`) as if the server had sent it. With `localStorage.rig_old = '1'` it says it speaks protocol 1.
 */
const SPY = `(() => {
  const r = window.rig;
  r.commands = [];
  const frame = (data) => { const i = typeof data === 'string' ? data.indexOf('[') : -1; try { return i < 0 ? null : JSON.parse(data.slice(i)); } catch { return null; } };
  const WS = window.WebSocket;
  window.WebSocket = class extends WS {
    constructor(...a) { super(...a); r.ws = this; }
    send(data) {
      const m = frame(data);
      if (m && m[0] === 'party:command') r.commands.push({ at: performance.timeOrigin + performance.now(), ...m[1] });
      if (typeof data === 'string' && data.startsWith('40') && localStorage.getItem('rig_old') === '1') data = data.replace('"protocol":2', '"protocol":1');
      return super.send(data);
    }
  };
  r.hear = (event, payload) => r.ws.dispatchEvent(new MessageEvent('message', { data: '42' + JSON.stringify([event, payload]) }));
  document.addEventListener('copy', () => {
    const a = document.activeElement;
    r.copied = a && 'value' in a ? a.value.slice(a.selectionStart, a.selectionEnd) : String(getSelection());
  }, true);
})();`;
const page = (o = {}) => R.page({ ...o, init: `${SPY}${o.init ?? ''}` });

async function ask(event, data = {}) {
  const socket = io((await R.rig()).origin, { auth: { protocol: 2 }, reconnection: false, forceNew: true, transports: ['websocket'] });
  try {
    await new Promise((resolve, reject) => { socket.once('connect', resolve); socket.once('connect_error', reject); });
    return await socket.timeout(5000).emitWithAck(event, data);
  } finally { socket.disconnect(); }
}
const names = async (code) => (await ask('party:info', { code })).members.map((m) => m.name + (m.isHost ? '*' : '')).sort();
const MODAL = "document.querySelector('.fixed.z-\\\\[100\\\\]')";

/** A host and guests on any pages (a guest may be opened on another origin), through the app's own screens. */
async function party(file, { guests = 1, guestOrigins = [], hostPage } = {}) {
  const host = hostPage ?? await page();
  const code = await R.create(host, file);
  const all = [host];
  for (let i = 0; i < guests; i++) {
    const g = await page(guestOrigins[i] ? { origin: guestOrigins[i] } : {});
    await R.lobby(g, code, `Guest${i || ''}`);
    all.push(g);
  }
  await R.start(host, code);
  for (const g of all.slice(1)) await g.waitFor(`${at(`/watch/${code}`)} && !!${video}`, 15_000);
  return { host, guest: all[1], guests: all.slice(1), all, code };
}

/** In front of the server: requests matching `match` wait `ms` while armed. WebSockets go through untouched. */
async function startDelayer(port, match, ms) {
  let armed = false;
  const sockets = new Set();
  const server = http.createServer((req, res) => {
    const go = () => {
      const onward = http.request({ host: '127.0.0.1', port, path: req.url, method: req.method, headers: req.headers }, (r) => {
        res.writeHead(r.statusCode, r.headers);
        r.pipe(res);
      });
      onward.on('error', () => res.destroy());
      res.on('close', () => onward.destroy());
      req.pipe(onward);
    };
    if (armed && match(req.url)) setTimeout(go, ms); else go();
  });
  server.on('upgrade', (req, socket, head) => {
    const to = net.connect(port, '127.0.0.1', () => {
      to.write(`${req.method} ${req.url} HTTP/1.1\r\n${Object.entries(req.headers).map(([k, v]) => `${k}: ${v}\r\n`).join('')}\r\n`);
      to.write(head);
      socket.pipe(to).pipe(socket);
    });
    for (const s of [socket, to]) { s.on('error', () => {}); s.on('close', () => { socket.destroy(); to.destroy(); }); }
  });
  server.on('connection', (c) => { sockets.add(c); c.on('close', () => sockets.delete(c)); });
  await new Promise((r) => { server.listen(0, '127.0.0.1', r); });
  return {
    origin: `http://127.0.0.1:${server.address().port}`,
    arm(on) { armed = on; },
    close() { for (const c of sockets) c.destroy(); return new Promise((r) => { server.close(r); }); },
  };
}

test('the invite link is on the LAN address with the server port, never localhost; Copy works there without navigator.clipboard', T(240_000), async () => {
  const rig = await R.rig();
  const host = await page();
  const code = await R.create(host, film);
  const link = await host.eval(`${MODAL}.querySelector('input[readonly]').value`);
  say(`link ${link}`);
  const url = new URL(link);
  assert.notEqual(url.hostname, 'localhost');
  assert.ok(!/^127\./.test(url.hostname), `loopback in ${link}`);
  assert.equal(url.port, String(rig.port));
  assert.equal(url.pathname, `/join/${code}`);
  // The machine itself can open it: it is the server.
  assert.equal((await fetch(link)).status, 200);

  const guest = await page({ origin: url.origin });
  await R.lobby(guest, code, 'Lan');
  await R.start(host, code);
  await guest.waitFor(`${at(`/watch/${code}`)} && !!${video}`, 30_000);
  assert.equal(await guest.eval('window.isSecureContext'), false, 'a LAN address is not a secure context');
  assert.equal(await guest.eval('!!navigator.clipboard'), false);
  const invite = button('Copy invite link');
  await guest.waitFor(`!!${invite}`, 10_000);
  await guest.click(invite); // a real click: copying needs the user's gesture
  await guest.waitFor(`window.rig.copied !== undefined`, 5000);
  assert.equal(await guest.eval('window.rig.copied'), link);
  await guest.waitFor(says('Copied'), 3000);
  assert.deepEqual(guest.errors, []);
});

test('a half-watched title offers "Resume from 0:40" and "Start over"; resuming starts everyone there; only the host saves progress', T(240_000), async () => {
  const rig = await R.rig();
  const id = await R.idOf(film);
  const put = await fetch(`${rig.origin}/api/watch-progress`, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id, currentTime: 40, duration: 120 }) });
  assert.equal(put.status, 200);

  const host = await page();
  await R.pace();
  await R.openWindow(host);
  const title = `Rig ${film.split('/').pop()}`;
  await host.waitFor(`[...${MODAL}.querySelectorAll('button')].some((b) => b.textContent.includes(${JSON.stringify(title)}))`, 10_000);
  await click(host, `[...${MODAL}.querySelectorAll('button')].find((b) => b.textContent.includes(${JSON.stringify(title)}))`);
  await fill(host, 'Enter your name...', 'Host');
  await host.waitFor(`!!${button('Resume from 0:40')} && !!${button('Start over')}`, 10_000);
  assert.equal(await host.eval(`!!${button('Create Room')}`), false, 'the choice replaces the plain button');
  await click(host, button('Resume from 0:40'));
  await host.waitFor(`!!${MODAL}.querySelector('input[readonly]')`, 10_000);
  const code = (await host.eval(`${MODAL}.querySelector('input[readonly]').value`)).split('/').pop();
  const guest = await page();
  await R.lobby(guest, code, 'Guest');
  await R.start(host, code);
  await guest.waitFor(`${at(`/watch/${code}`)} && !!${video}`, 15_000);
  await inSync([host, guest], 20_000);
  const [h, g] = await Promise.all([host, guest].map((p) => p.eval(`${video}.currentTime`)));
  say(`host ${h.toFixed(2)} guest ${g.toFixed(2)}`);
  assert.ok(h >= 39 && h < 55 && g >= 39 && g < 55, `started near 40 s: ${h}, ${g}`);
  await sleep(6000);
  assert.ok((await host.eval('window.rig.progress.length')) > 0, 'the host saves');
  assert.equal(await guest.eval('window.rig.progress.length'), 0, 'a guest never calls PUT /api/watch-progress');
});

const STATUSES = ['insync', 'loading', 'catchingUp', 'reconnecting', 'blocked', 'hidden', 'cannotPlay'];

test('a dot for every member status; "Continue now", "Wait for everyone" and "Make host" are the host\'s alone, and work', T(300_000), async () => {
  const p = await party(film);
  const { host, guest, code } = p;
  // Every status, as the server would push it.
  const members = STATUSES.map((status, i) => ({ id: `m${i}`, name: `M${i}`, isHost: i === 0, home: true, status, waitingFor: false, socketId: null }));
  for (const x of [host, guest]) {
    await x.eval(`window.rig.hear('party:members', ${JSON.stringify({ code, members })})`);
    for (const s of STATUSES) await x.waitFor(`!!document.querySelector('[data-status="${s}"]')`, 3000);
  }
  // Wait for everyone: shown to the host while someone catches up, sent as a command.
  await host.waitFor(`!!${button('Wait for everyone')}`, 3000);
  assert.equal(await guest.eval(`!!${button('Wait for everyone')}`), false);
  await click(host, button('Wait for everyone'));
  await host.waitFor(`window.rig.commands.some((c) => c.command.type === 'waitForAll')`, 3000);
  assert.equal(await guest.eval(`window.rig.commands.length`), 0);
  // The made-up list goes: a real change (the guest's refresh: reconnecting, loading, in sync) makes the server push the real one.
  await guest.goto(`watch/${code}`, `!!${video}`);
  for (const x of [host, guest]) {
    await x.waitFor(`!document.querySelector('[data-member="M1"]') && !!document.querySelector('[data-member="Guest"]') && !!document.querySelector('[data-member="Host"]')`, 15_000);
  }
  await inSync([host, guest], 20_000);

  // Continue now: a guest that loads slowly holds a seek; the host cuts the wait short.
  await guest.cdp('Network.enable');
  await guest.cdp('Network.emulateNetworkConditions', { offline: false, latency: 0, downloadThroughput: 100_000, uploadThroughput: 1_000_000 });
  await host.key('ArrowRight'); await host.key('ArrowRight'); await host.key('ArrowRight');
  await host.waitFor(`!!${button('Continue now')}`, 5000);
  assert.equal(await guest.eval(`!!${button('Continue now')}`), false, 'a guest cannot cut the wait short');
  const pressed = Date.now();
  await click(host, button('Continue now'));
  await host.waitFor(`!${button('Continue now')} && window.rig.timelines.at(-1).gathering === false`, 4000);
  say(`waiting ended ${Date.now() - pressed} ms after Continue now`);
  await guest.cdp('Network.emulateNetworkConditions', { offline: false, latency: 0, downloadThroughput: -1, uploadThroughput: -1 });

  // Make host: only the host has the button; pressing it hands over the role.
  assert.equal(await guest.eval(`!!${button('Make host')}`), false);
  await click(host, button('Make host'));
  await until(async () => (await names(code)).join() === 'Guest*,Host', 5000);
  await guest.waitFor(`!!${button('Make host')}`, 5000);
  await host.waitFor(`!${button('Make host')}`, 5000);
  assert.deepEqual(host.errors, []);
  assert.deepEqual(guest.errors, []);
});

test('ended, taken by another tab, and an old app: each says so, with a way home', T(240_000), async () => {
  const p = await party(film);
  const { host, guest, code } = p;
  await guest.eval(`window.rig.hear('party:replaced', ${JSON.stringify({ code })})`);
  await guest.waitFor(`${says('This watch party is open in another tab.')} && !!${button('Use this tab')} && ${says('Go back home')}`, 5000);
  await host.eval(`window.rig.hear('party:ended', ${JSON.stringify({ code })})`);
  await host.waitFor(`${says('This watch party has ended.')} && ${says('Go back home')}`, 5000);
  // A page that speaks an older protocol is told to update (the guest, with its seat token, reloaded as an old app).
  await guest.eval("localStorage.setItem('rig_old', '1')");
  await guest.goto(`watch/${code}`, says('VidLock was updated.'));
  assert.ok(await guest.eval(says('Go back home')));
  await guest.click(`[...document.querySelectorAll('a')].find((a) => a.textContent.includes('Go back home'))`);
  await guest.waitFor(at('/'), 10_000);
});

test('Next episode: the room stays, everyone is on the new file within 0.1 s, also when one member gets the title 3 s late', T(360_000), async () => {
  const rig = await R.rig();
  const [id1, id2] = [await R.idOf(ep1), await R.idOf(ep2)];
  const delayer = await startDelayer(rig.port, (url) => url.startsWith(`/api/media?id=${id2}`), 3000);
  try {
    const host = await page();
    await R.pace();
    await R.openWindow(host);
    await click(host, button('Series'));
    await click(host, `[...${MODAL}.querySelectorAll('button')].find((b) => b.textContent.includes('Rig Series'))`);
    await click(host, `[...${MODAL}.querySelectorAll('button')].find((b) => b.textContent.includes('S01E01'))`);
    await fill(host, 'Enter your name...', 'Host');
    await click(host, button('Create Room'));
    await host.waitFor(`!!${MODAL}.querySelector('input[readonly]')`, 10_000);
    const code = (await host.eval(`${MODAL}.querySelector('input[readonly]').value`)).split('/').pop();
    const quick = await page();
    const late = await page({ origin: delayer.origin });
    await R.lobby(quick, code, 'Guest');
    await R.lobby(late, code, 'Late');
    await R.start(host, code);
    const all = [host, quick, late];
    for (const g of [quick, late]) await g.waitFor(`${at(`/watch/${code}`)} && !!${video}`, 15_000);
    await inSync(all, 20_000);
    delayer.arm(true);

    await host.waitFor(`!!${button('Next episode')}`, 10_000);
    assert.equal(await quick.eval(`!!${button('Next episode')}`), false, 'host only');
    await click(host, button('Next episode'));
    for (const x of all) await x.waitFor(`(${video}?.getAttribute('src') ?? '').includes('id=${id2}')`, 20_000);
    const took = await inSync(all, 20_000);
    say(`in sync on the new file ${took} ms after all had it`);
    assert.equal((await ask('party:info', { code })).members.length, 3, 'the room is kept');

    const r = await late.eval('({ timelines: window.rig.timelines, reports: window.rig.reports, events: window.rig.events })');
    const heard = r.timelines.find((t) => t.mediaId === id2);
    assert.ok(heard, 'the late member heard the new title');
    const silent = r.events.find((e) => e.type === 'pause' && e.at >= heard.at - 50);
    say(`late member: old film paused ${silent ? Math.round(silent.at - heard.at) : 'never'} ms after it heard of the new one`);
    assert.ok(silent && silent.at - heard.at <= 300, 'the old film is silent within 0.3 s');
    const loadedNew = r.reports.find((x) => x.at >= heard.at && x.mediaId === id2 && x.loaded);
    assert.ok(loadedNew, 'the late member loaded the new file');
    assert.ok(loadedNew.at - heard.at >= 2500, `the title really came late (${Math.round(loadedNew.at - heard.at)} ms)`);
    // The room started the new episode only after the late member had it: nobody counted as ready with the old file.
    const h = await host.eval('window.rig.timelines');
    const started = h.find((t) => t.mediaId === id2 && t.playing && !t.gathering);
    assert.ok(started, 'the new episode started');
    assert.ok(started.at >= loadedNew.at - 100, `started ${Math.round(started.at - loadedNew.at)} ms after the late member loaded it`);
    for (const x of all) assert.deepEqual(x.errors, []);
  } finally {
    await delayer.close();
  }
});

test('the delay setting: -500..500 ms in steps of 50, kept under vidlock_party_delay, applied without starting the player anew', T(240_000), async () => {
  const p = await party(film);
  const { guest, code } = p;
  await guest.eval(`${video}.__mark = 1`);
  await click(guest, button('Sync delay'));
  const range = `document.querySelector('input[type=range][aria-label="Sync delay"]')`;
  await guest.waitFor(`!!${range}`, 3000);
  assert.deepEqual(await guest.eval(`[${range}.min, ${range}.max, ${range}.step]`), ['-500', '500', '50']);
  await click(guest, button('Later'));
  await click(guest, button('Later'));
  await guest.waitFor(`localStorage.getItem('vidlock_party_delay') === '100'`, 3000);
  await guest.eval(`(() => { const i = ${range}; Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(i, '-480'); i.dispatchEvent(new Event('input', { bubbles: true })); })()`);
  await guest.waitFor(`localStorage.getItem('vidlock_party_delay') === '-500'`, 3000);
  assert.equal(await guest.eval(`${video}.__mark`), 1, 'the same video element');
  await guest.goto(`watch/${code}`, `!!${video}`);
  await guest.waitFor(`!!${button('Sync delay')} && ${button('Sync delay')}.textContent.includes('500')`, 15_000);
});

test('10 s of party playback renders the player fewer than 15 times', T(240_000), async () => {
  const p = await party(film);
  const { guest, host, code } = p;
  for (const x of [guest, host]) {
    await x.goto(`watch/${code}?rig=1`, `!!${video}`);
  }
  await inSync([host, guest], 20_000);
  for (const x of [host, guest]) {
    const before = await x.eval('window.__renders ?? 0');
    await sleep(10_000);
    const renders = (await x.eval('window.__renders ?? 0')) - before;
    say(`${x === host ? 'host' : 'guest'}: ${renders} renders in 10 s`);
    assert.ok(before > 0, 'counted at all');
    assert.ok(renders < 15, `${renders} renders`);
    assert.ok(await x.eval(`!${video}.paused`), 'it played meanwhile');
  }
});

test("a guest's touch drag on the scrubber does nothing", T(180_000), async () => {
  const p = await party(film);
  const { guest, host } = p;
  await inSync([host, guest], 20_000);
  const before = await host.eval('window.rig.timelines.at(-1).rev');
  await guest.eval(`(() => {
    const bar = document.querySelector('.group\\\\/scrub'), box = bar.getBoundingClientRect();
    const touch = (s) => new Touch({ identifier: 1, target: bar, clientX: box.x + box.width * s, clientY: box.y + box.height / 2 });
    bar.dispatchEvent(new TouchEvent('touchstart', { touches: [touch(0.2)], changedTouches: [touch(0.2)], bubbles: true }));
    for (const s of [0.3, 0.5, 0.8]) window.dispatchEvent(new TouchEvent('touchmove', { touches: [touch(s)], changedTouches: [touch(s)], bubbles: true }));
    window.dispatchEvent(new TouchEvent('touchend', { touches: [], changedTouches: [touch(0.8)], bubbles: true }));
  })()`);
  await sleep(1500);
  assert.equal(await guest.eval('window.rig.commands.length'), 0, 'nothing sent');
  assert.equal(await host.eval('window.rig.timelines.at(-1).rev'), before, 'the room did not move');
  await inSync([host, guest], 5000);
  const seeks = await guest.eval(`window.rig.calls.filter((c) => c.name === 'seek' && c.inPress).length`);
  assert.equal(seeks, 0);
});

test('leaving by a typed address: is the last progress saved? (measured, not judged)', T(240_000), async () => {
  const rig = await R.rig();
  const id = await R.idOf(film);
  const tries = [];
  for (let i = 0; i < 3; i++) {
    const p = await party(film, { guests: 0 });
    await p.host.waitFor(`${video}.currentTime > 12`, 30_000);
    await sleep(Math.random() * 3000);
    const position = await p.host.eval(`${video}.currentTime`);
    await p.host.goto('about:blank', 'true');
    await sleep(1500);
    const saved = (await (await fetch(`${rig.origin}/api/media?id=${id}`)).json()).watch_progress;
    tries.push({ position: +position.toFixed(1), saved, last: saved >= Math.floor(position) - 1 });
    await R.close(p.host);
  }
  say(`full navigation away: ${JSON.stringify(tries)}`);
  say(`last position saved in ${tries.filter((t) => t.last).length} of ${tries.length}`);
});
