// Parties in the real app: production build, its own screens, real Chromes, positions read from the picture.
import { test, after, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { io } from 'socket.io-client';
import { makeClip } from './clip.mjs';
import { trackDir } from './reap.mjs';
import { sleep } from './browser.mjs';
import { screenPosition, errorAgainst } from './measure.mjs';
import { startProxy } from './proxy.mjs';
import { apart, at, button, click, fill, inSync, isPlaying, rigUnder, says, startFilmCutter, stats, until, video } from './ui.mjs';

const clip = await makeClip({ seconds: 30 });
const long = await makeClip({ seconds: 180 });
const five = await makeClip({ seconds: 300 });
const ac3 = await makeClip({ seconds: 30, audio: 'ac3', container: 'mkv' });
const two = await makeClip({ seconds: 30, tracks: 2 });
const flv = await makeClip({ seconds: 30, container: 'flv' });
/** Under another name, which goes nowhere. */
const real = process.env.PARTY_REAL_EPISODE
  ? path.join(trackDir(fs.mkdtempSync(path.join(os.tmpdir(), 'vidlock-rig-real-'))), 'real-episode.mkv') : null;
if (real) fs.symlinkSync(process.env.PARTY_REAL_EPISODE, real);

const R = rigUnder(after, [clip, long, five, ac3, two, flv, ...(real ? [real] : [])]);
const T = (ms) => ({ timeout: ms });
const say = (text) => console.log(`# ${text}`);

const playButton = `(${button('Pause (Space)')} || ${button('Play (Space)')})`;
const shows = (page) => page.eval(`${playButton}.title.startsWith('Pause') ? 'playing' : 'paused'`);
const position = (page) => page.eval(`${video}.currentTime`);
const members = (page) => page.eval(`[...new Set([...document.querySelectorAll('[title]')].map((e) => e.title))].filter((t) => /^(Host|Guest\\d*|Late|Lan|Observer|Joe)( \\(Host\\))?$/.test(t)).sort()`);
const asked = (page, what) => page.eval(`performance.getEntriesByType('resource').filter((e) => e.name.includes(${JSON.stringify(what)})).length`);

/** Presses something in one task and says what that did to the video in it, and how long the button took to change. */
const press = (page, act) => page.eval(`(async () => {
  const r = window.rig, b = () => ${playButton}.title;
  const before = b(), calls = r.calls.length, t0 = performance.now();
  r.inPress = true;
  ${act};
  for (let i = 0; i < 5; i++) await null;
  r.inPress = false;
  let took = null;
  while (took === null && performance.now() - t0 < 400) { if (b() !== before) took = performance.now() - t0; else await new Promise((f) => setTimeout(f, 1)); }
  return { took, moved: r.calls.slice(calls).filter((c) => c.inPress).length };
})()`);
const key = (k) => `document.dispatchEvent(new KeyboardEvent('keydown', { key: ${JSON.stringify(k)}, bubbles: true, cancelable: true }))`;
const media = (name, details = '{}') => `(window.rig.actions[${JSON.stringify(name)}] || (() => { throw new Error('no handler for ${name}'); }))(${details})`;
const scrub = (...shares) => `(() => {
  const bar = document.querySelector('.group\\\\/scrub'), box = bar.getBoundingClientRect();
  const x = (s) => box.x + box.width * s;
  const of = (type, s, to) => to.dispatchEvent(new MouseEvent(type, { clientX: x(s), clientY: box.y + box.height / 2, bubbles: true }));
  const all = ${JSON.stringify(shares)};
  of('mousedown', all[0], bar);
  for (const s of all) of('mousemove', s, window);
  of('mouseup', all.at(-1), window);
})()`;

async function ask(event, data = {}, auth = { protocol: 2 }) {
  const socket = io((await R.rig()).origin, { auth, reconnection: false, forceNew: true, transports: ['websocket'] });
  try {
    await new Promise((resolve, reject) => { socket.once('connect', resolve); socket.once('connect_error', reject); });
    return await socket.timeout(5000).emitWithAck(event, data);
  } finally { socket.disconnect(); }
}
const names = async (code) => (await ask('party:info', { code })).members.map((m) => m.name + (m.isHost ? '*' : '')).sort();

let shared;
afterEach(() => R.sweep(shared ? [...shared.all, shared.watch] : []));
/**
 * One party for the tests that leave it as they found it: a host and a guest, playing. A test that failed may have left it
 * otherwise; then it is ended and made anew (paced as any other), so that one failure does not take the next tests with it.
 */
async function running() {
  for (let attempt = 0; ; attempt++) {
    try {
      if (shared && !(await isAsMade(shared))) throw new Error('not as it was made');
      shared ??= await R.party(five);
      const { host, guest } = shared;
      if (await shows(host) === 'paused') await press(host, key(' '));
      await host.waitFor(isPlaying, 10_000);
      await guest.waitFor(isPlaying, 10_000);
      return shared;
    } catch (e) {
      if (attempt || !shared) throw e;
      say(`the shared party is made anew: ${e.message.split('\n')[0].slice(0, 160)}`);
      await R.end(shared).catch(() => {});
      shared = null;
    }
  }
}
/** Both pages in the party's player, neither replaced by another tab, and the same members. */
async function isAsMade(p) {
  for (const page of [p.host, p.guest]) {
    if (!R.open.includes(page)) return false;
    const ok = await page.eval(`${at(`/watch/${p.code}`)} && !!${video} && !${says('open in another tab')}`).catch(() => false);
    if (!ok) return false;
  }
  return JSON.stringify(await names(p.code).catch(() => null)) === JSON.stringify(['Guest', 'Host*', 'Observer']);
}

test('create, lobby, start, play: together from the first frame, direct, no speed, stream or audio menu', T(900_000), async () => {
  const p = await R.party(long);
  for (const page of p.all) await page.waitFor(isPlaying, 20_000);
  await sleep(1500);
  for (const page of p.all) {
    const { events, frames } = await page.eval('({ events: window.rig.events, frames: window.rig.frames })');
    const played = events.find((e) => e.type === 'playing').at;
    const opening = frames.filter((f) => f.at >= played - 200 && f.position <= 0.6);
    const steps = opening.slice(1).map((f, i) => f.position - opening[i].position);
    assert.ok(opening[0].position <= 0.05, `began at ${opening[0].position}`);
    assert.ok(Math.max(...steps) <= 0.15 && Math.min(...steps) >= 0, `the first 0.6 s in steps of ${steps.map((s) => s.toFixed(2))}`);
    page.playedAt = played;
    page.loadedAt = events.find((e) => e.type === 'loadedmetadata').at;
  }
  const loaded = Math.max(...p.all.map((x) => x.loadedAt));
  for (const x of p.all) assert.ok(x.playedAt - loaded < 3000, `played ${x.playedAt - loaded} ms after both had loaded`);
  say(`played ${p.all.map((x) => Math.round(x.playedAt - loaded))} ms after both had loaded`);
  await inSync(p.all, 5000);
  const gaps = [];
  for (let i = 0; i < 10; i++) { const s = await apart(p.host, p.guest); assert.ok(s.both); gaps.push(s.gap); await sleep(200); }
  assert.ok(stats(gaps).worst <= 0.1, `gaps ${gaps.map((g) => g.toFixed(3))}`);
  const against = errorAgainst(p.watch.timeline(), await screenPosition(p.guest), p.watch.serverNow);
  assert.ok(Math.abs(against) <= 0.1, `against the timeline: ${against}`);
  for (const page of p.all) {
    assert.equal(await asked(page, '/api/hls'), 0);
    for (const gone of ['Playback Speed', 'Stream Engine', 'Audio Options']) assert.equal(await page.eval(`!!${button(gone)}`), false, gone);
    assert.equal(await page.eval(`!!${button('Subtitles')}`), true);
    assert.equal(await page.eval(`${video}.autoplay`), false);
    assert.deepEqual(page.errors, []);
    assert.deepEqual(await page.eval("Object.keys(sessionStorage).concat(Object.keys(localStorage)).filter((k) => k.startsWith('wp_'))"), []);
  }
  assert.deepEqual(await members(p.host), ['Guest', 'Host (Host)', 'Observer']);
  await R.end(p);
});

test('only the host saves the progress', T(120_000), async () => {
  const p = await running();
  await until(async () => (await p.host.eval('window.rig.progress')).length > 0, 15_000);
  const [first] = await p.host.eval('window.rig.progress.slice(-1)');
  assert.ok(Math.abs(first.currentTime - await position(p.host)) < 3 && first.duration > 299, JSON.stringify(first));
  assert.deepEqual(await p.guest.eval('window.rig.progress'), []);
});

test("the host's Space, button and media keys command the room and touch nothing themselves; the button changes at once", T(120_000), async () => {
  const p = await running();
  const ways = [key(' '), key('k'), `${playButton}.click()`];
  for (const way of ways) {
    for (const want of ['paused', 'playing']) {
      const r = await press(p.host, way);
      assert.equal(r.moved, 0, `${way} moved the video`);
      assert.ok(r.took !== null && r.took <= 50, `${way}: the button took ${r.took} ms`);
      await until(() => p.watch.timeline().playing === (want === 'playing'));
      await inSync(p.all, 5000, want === 'playing');
      assert.equal(await shows(p.guest), want);
    }
  }
  for (const [name, want] of [['pause', 'paused'], ['play', 'playing'], ['stop', 'paused'], ['play', 'playing']]) {
    assert.equal((await press(p.host, media(name))).moved, 0);
    await until(() => p.watch.timeline().playing === (want === 'playing'));
    await inSync(p.all, 5000, want === 'playing');
  }
});

test('arrows, skip buttons, scrubbing and media seeks of the host move everyone; every press counts', T(180_000), async () => {
  const p = await running();
  const go = async (act, expect, isSame = (a, b) => Math.abs(a - b) < 0.4) => {
    const { rev } = p.watch.timeline();
    const from = await position(p.host);
    const r = await press(p.host, act);
    assert.equal(r.moved, 0, act);
    await until(() => p.watch.timeline().rev > rev && p.watch.timeline().playing && !p.watch.timeline().gathering, 8000);
    const { position: to } = p.watch.timeline();
    const want = expect(from);
    assert.ok(isSame(to, want), `${act}: from ${from} to ${to}, not ${want}`);
    await inSync(p.all, 5000);
  };
  await go(scrub(0.1), () => 30);
  await go(key('ArrowRight'), (x) => x + 10);
  await go(key('ArrowLeft'), (x) => x - 10);
  await go(`${button('Forward 10 seconds')}.click()`, (x) => x + 10);
  await go(`${button('Rewind 10 seconds')}.click()`, (x) => x - 10);
  await go(`${key('ArrowRight')}; ${key('ArrowRight')}; ${key('ArrowRight')}`, (x) => x + 30);
  await go(scrub(0.3, 0.35, 0.2, 0.5), () => 150);
  await go(media('seekto', '{ seekTime: 200 }'), () => 200);
  await go(media('seekbackward'), (x) => x - 10);
  await go(media('seekforward', '{ seekOffset: 5 }'), (x) => x + 5);
  await go(scrub(0.05), () => 15);
  await press(p.host, key(' '));
  await until(() => !p.watch.timeline().playing);
  await press(p.host, key('ArrowRight'));
  await sleep(1500);
  assert.equal(p.watch.timeline().intent, false, 'paused stays paused');
  await inSync(p.all, 5000, false);
});

test('two presses before anything happened end as pressed, and the button never shows anything else for long', T(120_000), async () => {
  const p = await running();
  for (const gapMs of [0, 40, 150, 300]) {
    const { rev } = p.watch.timeline();
    await p.host.eval(`(async () => { ${key(' ')}; await new Promise((f) => setTimeout(f, ${gapMs})); ${key(' ')}; })()`);
    await until(() => p.watch.timeline().rev >= rev + 2);
    await sleep(700);
    assert.equal(p.watch.timeline().intent, true, `${gapMs} ms apart`);
    assert.equal(await shows(p.host), 'playing');
    await inSync(p.all, 5000);
    const { rev: now } = p.watch.timeline();
    await p.host.eval(`(async () => { for (let i = 0; i < 3; i++) { ${key(' ')}; await new Promise((f) => setTimeout(f, ${gapMs})); } })()`);
    await until(() => p.watch.timeline().rev >= now + 3);
    await sleep(700);
    assert.equal(p.watch.timeline().intent, false);
    await press(p.host, key(' '));
    await inSync(p.all, 5000);
  }
});

test('a guest commands nothing: keys, buttons, scrubbing, clicks, media keys', T(120_000), async () => {
  const p = await running();
  await sleep(1500);
  const { rev } = p.watch.timeline();
  const before = await p.guest.eval('window.rig.calls.length');
  for (const act of [key(' '), key('k'), key('ArrowLeft'), key('ArrowRight'), `${playButton}.click()`, `${button('Forward 10 seconds')}.click()`, scrub(0.8, 0.9),
    ...['play', 'pause', 'stop', 'seekbackward', 'seekforward'].map((x) => media(x)), media('seekto', '{ seekTime: 5 }'), `document.querySelector('[data-fullscreen-root] .fixed').click()`]) {
    assert.equal((await press(p.guest, act)).moved, 0, act);
    assert.equal(await shows(p.guest), 'playing', act);
  }
  await sleep(800);
  assert.equal(await p.guest.eval('window.rig.calls.length'), before, 'nobody moved the video');
  assert.equal(p.watch.timeline().rev, rev);
  await inSync(p.all, 2000);
});

test('pausing the element itself: put back on a guest; in picture-in-picture on the host a command', T(120_000), async () => {
  const p = await running();
  const pip = `Object.defineProperty(document, 'pictureInPictureElement', { configurable: true, get: () => ${video} })`;
  const plain = 'delete document.pictureInPictureElement';
  await p.guest.eval(`${pip}; ${video}.pause()`);
  await sleep(700);
  await p.guest.eval(plain);
  assert.equal(p.watch.timeline().playing, true);
  await inSync(p.all, 5000);
  await p.host.eval(`${video}.pause()`);
  await sleep(700);
  assert.equal(p.watch.timeline().playing, true, 'not in picture-in-picture it is put back');
  await inSync(p.all, 5000);
  await p.host.eval(`${pip}; ${video}.pause()`);
  await until(() => !p.watch.timeline().intent);
  await inSync(p.all, 5000, false);
  await p.host.eval(`${video}.play()`);
  await until(() => p.watch.timeline().intent);
  await p.host.eval(plain);
  await inSync(p.all, 5000);
});

test('a refresh keeps the seat and the role, of host and guest', T(180_000), async () => {
  const p = await running();
  const before = await names(p.code);
  for (const page of p.all) {
    await page.goto(`watch/${p.code}`, `!!${video}`);
    await page.waitFor(isPlaying, 15_000);
    await inSync(p.all, 8000);
    assert.deepEqual(await names(p.code), before);
  }
  await press(p.host, key(' '));
  await until(() => !p.watch.timeline().intent);
  await inSync(p.all, 5000, false);
});

test('chat reaches everyone; what is not sent says so and stays', T(120_000), async () => {
  const p = await running();
  const send = async (page, text) => {
    await fill(page, 'Say something...', text);
    await page.eval(`document.querySelector('input[placeholder="Say something..."]').dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))`);
  };
  await send(p.host, 'hello from the host');
  for (const page of p.all) await page.waitFor(says('hello from the host'));
  assert.equal(await p.host.eval(`document.querySelector('input[placeholder="Say something..."]').value`), '');
  await click(p.guest, button('React 🔥'));
  await p.host.waitFor(`document.body.innerText.match(/🔥/g).length > 1`); // one is the button
  for (let i = 0; i < 12; i++) await send(p.guest, `line ${i}`); // ten in 10 s are allowed
  await p.guest.waitFor(says('Message not sent'));
  assert.match(await p.guest.eval(`document.querySelector('input[placeholder="Say something..."]').value`), /^line \d+$/);
  await sleep(10_000);
  await send(p.guest, 'and again');
  await p.host.waitFor(says('and again'));
  assert.equal(await p.guest.eval(says('Message not sent')), false);
});

test('a knock: approved in the player, declined, taken back; without a seat /watch goes to /join; and on the LAN address', T(240_000), async () => {
  const p = await running();
  const late = await R.page({ origin: (await R.rig()).lanOrigin });
  await late.goto(`watch/${p.code}`, at(`/join/${p.code}`));
  await R.knock(late, p.code, 'Lan');
  await p.host.waitFor(says('knocking to join'));
  await click(p.host, button('Decline'));
  await late.waitFor(says('declined your request'));
  assert.equal(await p.host.eval(says('knocking to join')), false);
  await R.knock(late, p.code, 'Joe');
  await p.host.waitFor(says('knocking to join'));
  await click(late, button('Cancel request'));
  await p.host.waitFor(`!${says('knocking to join')}`);
  await late.waitFor(at('/'));
  await sleep(1000);
  await late.goto(`join/${p.code}`, says('Request Sent')); // the name is remembered
  await p.host.waitFor(says('knocking to join'));
  await click(p.host, button('Approve'));
  await late.waitFor(`${at(`/watch/${p.code}`)} && ${isPlaying}`, 15_000);
  await inSync([p.host, late], 8000);
  assert.ok((await names(p.code)).includes('Joe'));
  // Leaving by the X of the player, by a link's way and by the browser's back button.
  await click(late, button('Close Player'));
  await until(async () => !(await names(p.code)).includes('Joe'));
  assert.deepEqual(late.errors, []);
  await R.close(late);
});

test('navigating away leaves, closing the tab does not', T(240_000), async () => {
  const p = await R.party(long, { guests: 3 });
  const [back, link, tab] = p.guests;
  for (const g of p.guests) await g.waitFor(isPlaying, 15_000);
  assert.deepEqual(await names(p.code), ['Guest', 'Guest1', 'Guest2', 'Host*', 'Observer']);
  await link.eval("window.next.router.push('/movies')");
  await until(async () => !(await names(p.code)).includes('Guest1'));
  await back.eval("window.next.router.push('/shows')");
  await until(async () => !(await names(p.code)).includes('Guest'));
  await R.close(tab);
  await sleep(2000);
  assert.ok((await names(p.code)).includes('Guest2'), 'a closed tab is held for 30 s');
  await p.host.eval('history.back()');
  await p.host.waitFor(at('/movies'));
  await until(async () => !(await names(p.code)).some((n) => n.startsWith('Host')));
  await R.end(p);
});

test('the lobby: refresh stays, Leave leaves, and whoever becomes host can start', T(240_000), async () => {
  const [host, a, b] = [await R.page(), await R.page(), await R.page()];
  const code = await R.create(host, clip);
  await R.lobby(a, code, 'Guest');
  await R.lobby(b, code, 'Joe');
  await host.waitFor(says('3 IN ROOM'));
  await a.goto(`join/${code}`, says('Waiting for host to start'));
  assert.deepEqual(await names(code), ['Guest', 'Host*', 'Joe']);
  await click(b, button('Leave'));
  await b.waitFor(at('/'));
  await until(async () => (await names(code)).length === 2);
  await host.close();
  R.open.splice(R.open.indexOf(host), 1);
  await until(async () => (await names(code)).includes('Guest*'), 45_000);
  await click(a, button('Start Watching'));
  await a.waitFor(`${at(`/watch/${code}`)} && ${isPlaying}`, 15_000);
  await R.close(a, b);
});

test('a party that is not there, one that ended, and the list of the window', T(240_000), async () => {
  const page = await R.page();
  await page.goto('join/NOPE22', says('Room Not Found'));
  await page.goto('watch/NOPE22', at('/join/NOPE22'));
  const host = await R.page();
  const code = await R.create(host, clip);
  await R.openWindow(page);
  await click(page, button('JOIN'));
  await page.waitFor(says(code), 8000);
  const second = await R.page();
  const other = await R.create(second, long);
  await page.waitFor(says(other), 8000); // asked again by itself
  await click(page, `[...document.querySelectorAll('button')].find((b) => b.textContent.includes(${JSON.stringify(code)}))`);
  await fill(page, 'Enter your name...', 'Joe');
  await click(page, button('Join Room'));
  await page.waitFor(`${at(`/join/${code}`)} && ${says('Waiting for host to start')}`, 10_000);
  await R.close(page, host, second);
});

test('the film of a party is direct only: AC3 says so and nobody waits; two audio tracks play the first', T(240_000), async () => {
  const p = await R.party(ac3, { watched: false });
  await p.host.waitFor(says("This device can't play this file yet"), 20_000);
  for (const page of p.all) assert.equal(await asked(page, '/api/hls'), 0);
  await R.end(p);
  const q = await R.party(two, { watched: false });
  for (const page of q.all) {
    await page.waitFor(isPlaying, 15_000);
    assert.equal(await page.eval(`!!${button('Audio Options')}`), false);
    assert.equal(await asked(page, '/api/hls'), 0);
  }
  await q.guest.click(button('React 🔥')); // a gesture, for the sound
  const hz = await q.guest.eval(`(async () => {
    const c = new AudioContext(); await c.resume();
    const a = c.createAnalyser(); a.fftSize = 8192;
    c.createMediaElementSource(${video}).connect(a); a.connect(c.destination);
    await new Promise((f) => setTimeout(f, 800));
    const d = new Float32Array(a.frequencyBinCount); a.getFloatFrequencyData(d);
    return d.indexOf(Math.max(...d)) * c.sampleRate / a.fftSize;
  })()`);
  assert.ok(Math.abs(hz - 440) < 20, `${hz} Hz`);
  assert.equal(await q.guest.eval(says("can't play this file")), false);
  await R.end(q);
});

test('one that cannot play the file is not waited for', T(240_000), async () => {
  // A device that cannot decode the film: every load ends in error 3 (the adapter loads it once more before it gives up).
  const guest = await R.page({ init: `;(() => {
    Object.defineProperty(HTMLMediaElement.prototype, 'error', { configurable: true, get() { return this.__broken ? { code: 3 } : null; } });
    document.addEventListener('loadedmetadata', (e) => { const v = e.target; v.__broken = true; setTimeout(() => v.dispatchEvent(new Event('error')), 0); }, true);
    document.addEventListener('emptied', (e) => { e.target.__broken = false; }, true);
  })();` });
  const p = await R.party(long, { guestPages: [guest] });
  await guest.waitFor(says("This device can't play this file yet"), 10_000);
  await p.host.waitFor(isPlaying, 5000);
  await press(p.host, scrub(0.5));
  const began = Date.now();
  await until(async () => await position(p.host) > 90.2 && p.watch.timeline().playing, 4000);
  say(`with a guest that cannot play, a seek plays on after ${Date.now() - began} ms`);
  assert.equal(await asked(guest, '/api/hls'), 0);
  await R.end(p);
});

test('a lost connection to the film: loaded again by itself, no HLS, back in sync', T(240_000), async () => {
  const front = await startFilmCutter((await R.rig()).port);
  R.open.push(front);
  const p = await R.party(five, { guestPages: [await R.page({ origin: front.origin })] });
  for (const page of p.all) await page.waitFor(isPlaying, 15_000);
  await inSync(p.all, 5000);
  for (const [round, share] of [[1, 0.9], [2, 0.5]]) {
    const errors = await p.guest.eval("window.rig.events.filter((e) => e.type === 'error').length");
    front.cut(true);
    await press(p.host, scrub(share));
    await p.guest.waitFor(`window.rig.events.filter((e) => e.type === 'error').length > ${errors + 1}`, 30_000); // and refused once more
    const codes = (await p.guest.eval("window.rig.events.filter((e) => e.type === 'error').map((e) => e.code)")).slice(errors);
    assert.equal(await p.guest.eval(says("can't play this file")), false);
    await until(() => p.watch.timeline().playing, 8000); // nobody waits for it for long
    await p.host.waitFor(isPlaying, 8000);
    front.cut(false);
    const began = Date.now();
    await inSync(p.all, 20_000);
    say(`round ${round}: errors ${codes}, in sync ${Date.now() - began} ms after the film could be had again`);
  }
  assert.equal(await asked(p.guest, '/api/hls'), 0);
  await R.end(p);
});

test('a refresh while the film cannot be had: never called unplayable, and back once it can', T(240_000), async () => {
  const front = await startFilmCutter((await R.rig()).port);
  R.open.push(front);
  const p = await R.party(five, { guestPages: [await R.page({ origin: front.origin })] });
  for (const page of p.all) await page.waitFor(isPlaying, 15_000);
  front.cut(true);
  await p.guest.goto(`watch/${p.code}`, `!!${video}`);
  for (const end = Date.now() + 2500; Date.now() < end; await sleep(50)) assert.equal(await p.guest.eval(says("can't play this file")), false);
  front.cut(false);
  const began = Date.now();
  await p.guest.waitFor(isPlaying, 20_000);
  await inSync(p.all, 20_000);
  say(`first load refused: in sync ${Date.now() - began} ms after the film could be had`);
  assert.equal(await asked(p.guest, '/api/hls'), 0);
  front.cut(true, 404);
  await press(p.host, scrub(0.9));
  await p.guest.waitFor(says('This file is not available right now'), 30_000);
  assert.equal(await p.guest.eval(says("can't play this file")), false);
  front.cut(false);
  await p.guest.waitFor(`!${says('This file is not available right now')} && ${isPlaying}`, 20_000);
  await R.end(p);
});

test('no casting and no AirPlay in a party', T(120_000), async () => {
  const p = await running();
  const page = await R.page({ init: ';window.cast = { framework: { CastContext: { getInstance: () => ({ addEventListener() {}, removeEventListener() {} }) }, SessionState: {}, CastContextEventType: {} } }; window.chrome = { ...window.chrome, cast: {} };' });
  await page.goto(`player/${await R.idOf(long)}`, `!!${video}`);
  await page.waitFor(`!!${button('Cast to Screen')}`, 5000);
  const store = await p.guest.eval("JSON.stringify({ ...sessionStorage })");
  await page.goto('api/system-info');
  await page.eval(`Object.assign(sessionStorage, JSON.parse(${JSON.stringify(store)}))`);
  await page.goto(`watch/${p.code}`, `!!${video}`);
  await page.waitFor(isPlaying, 15_000);
  await sleep(1500);
  assert.equal(await page.eval(`!!${button('Cast to Screen')}`), false);
  assert.deepEqual(await page.eval(`[${video}.getAttribute('x-webkit-airplay'), ${video}.disableRemotePlayback]`), ['deny', true]);
  await click(p.guest, button('Use this tab'));
  await p.guest.waitFor(isPlaying, 10_000);
  await R.close(page);
});

test('leaving the join page of one party calls that join off, and keeps the seat in another', T(120_000), async () => {
  const proxy = await startProxy((await R.rig()).port);
  R.open.push(proxy);
  const [a, joe] = [await R.page(), await R.page({ origin: proxy.origin })];
  const code = await R.create(a, clip);
  await R.create(joe, long, 'Joe');
  proxy.set({ delayMs: 500 });
  await joe.eval(`window.next.router.push('/join/${code}')`);
  await joe.waitFor(`${at(`/join/${code}`)} && ${says('Joining as')}`, 15_000);
  await sleep(900); // the name is used after 0.6 s, and takes 0.5 s to the server
  await joe.eval("window.next.router.push('/movies')");
  await joe.waitFor(at('/movies'), 10_000);
  proxy.set({ delayMs: 0 });
  await sleep(4000);
  assert.deepEqual(await names(code), ['Host*']);
  await R.close(a, joe);
});

test('"change name" gives the seat back, before its name is used and while the server is asked, and another name is used', T(120_000), async () => {
  const proxy = await startProxy((await R.rig()).port);
  R.open.push(proxy);
  const [host, joe] = [await R.page(), await R.page({ origin: proxy.origin })];
  const code = await R.create(host, clip);
  await R.lobby(joe, code, 'Joe');
  for (const [name, delayMs, wait] of [['Ann', 0, 50], ['Bob', 800, 1000]]) {
    await joe.goto(`join/${code}`, says('Joining as'));
    proxy.set({ delayMs });
    await sleep(wait);
    await click(joe, button('Not you? Change name'));
    proxy.set({ delayMs: 0 });
    await sleep(2500);
    assert.equal(await joe.eval(says('Waiting for host')), false, name);
    await until(async () => (await names(code)).join() === 'Host*', 5000);
    await fill(joe, 'Your name', name);
    await click(joe, button('Join Watch Party'));
    await joe.waitFor(says('Waiting for host to start'), 10_000);
    await until(async () => (await names(code)).join() === `${name},Host*`, 5000);
  }
  await R.close(host, joe);
});

test('a lobby taken over by another tab says so in the window', T(120_000), async () => {
  const host = await R.page();
  const code = await R.create(host, clip);
  const store = await host.eval("JSON.stringify({ ...sessionStorage })");
  const tab = await R.page();
  await tab.goto('api/system-info');
  await tab.eval(`Object.assign(sessionStorage, JSON.parse(${JSON.stringify(store)}))`);
  await tab.goto(`join/${code}`, says('Start Watching'));
  await host.waitFor(says('open in another tab'), 5000);
  assert.equal(await host.eval(says('This watch party has ended')), false);
  await R.close(host, tab);
});

test('a browser that blocks sound: one tap, and nobody waits meanwhile', T(240_000), async () => {
  const guest = await R.page({ autoplay: false });
  const p = await R.party(long, { guestPages: [guest] });
  await p.host.waitFor(isPlaying, 10_000);
  await guest.waitFor(`!!${button('Tap to join playback')}`, 10_000);
  await sleep(2000);
  assert.equal(p.watch.timeline().playing, true);
  await guest.click(button('Tap to join playback'));
  await guest.waitFor(isPlaying, 5000);
  const took = await inSync(p.all, 8000);
  say(`in sync ${took} ms after the tap`);
  assert.equal(await guest.eval(`!!${button('Tap to join playback')}`), false);
  await R.end(p);
});

test('the same party in a second tab: the first says so, and can take it back', T(180_000), async () => {
  const p = await running();
  const store = await p.guest.eval("sessionStorage.getItem('vidlock_party')");
  const tab = await R.page();
  await tab.goto('api/system-info');
  await tab.eval(`sessionStorage.setItem('vidlock_party', ${JSON.stringify(store)})`);
  await tab.goto(`watch/${p.code}`, `!!${video}`);
  await p.guest.waitFor(says('open in another tab'));
  assert.equal(await p.guest.eval(`!!${video}`), false);
  await inSync([p.host, tab], 8000);
  await click(p.guest, button('Use this tab'));
  await p.guest.waitFor(isPlaying, 10_000);
  await tab.waitFor(says('open in another tab'));
  await inSync(p.all, 8000);
  await R.close(tab);
});

for (const name of ['TURN_USERNAME', 'TURN_CREDENTIAL']) delete process.env[name];
/** `ice`: in place of what the server says. */
const voice = (ice) => ({
  args: ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream'],
  // Every connection and every microphone is kept, to see that sound really comes and really ends.
  init: `;(() => {
    const ask = window.fetch, ice = ${JSON.stringify(ice ?? null)};
    if (ice) window.fetch = (url, o) => (String(url).includes('/api/turn-config') ? Promise.resolve(new Response(JSON.stringify(ice))) : ask(url, o));
    const Real = RTCPeerConnection;
    Object.assign(window.rig, { peers: [], mics: [], micDelay: 0 });
    window.RTCPeerConnection = class extends Real { constructor(...a) { super(...a); window.rig.peers.push(this); } };
    const mic = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
    navigator.mediaDevices.getUserMedia = async (o) => {
      await new Promise((f) => setTimeout(f, window.rig.micDelay));
      const s = await mic(o);
      window.rig.mics.push(s);
      return s;
    };
  })();`,
});
const VOICE = voice({ iceServers: [] });
const connected = "window.rig.peers.filter((x) => x.connectionState === 'connected').length";
const liveMics = "window.rig.mics.filter((s) => s.getTracks().some((t) => t.readyState === 'live')).length";

test('voice: a microphone granted late, or twice, is not left on', T(240_000), async () => {
  const p = await R.party(long, { hostPage: await R.page(VOICE), guestPages: [await R.page(VOICE)], watched: false });
  for (const page of p.all) await page.waitFor(isPlaying, 20_000);
  await p.host.eval('window.rig.micDelay = 1000');
  await p.host.eval(`(() => { const b = ${button('Join Voice Chat')}; b.click(); b.click(); })()`);
  await sleep(300);
  await p.host.eval(`(${button('Join Voice Chat')} || { click() {} }).click()`);
  await p.host.waitFor(says('VOICE ROOM'), 5000);
  await sleep(1500);
  assert.deepEqual(await p.host.eval(`[window.rig.mics.length, ${liveMics}]`), [1, 1], 'pressed three times');
  await click(p.host, button('Leave Voice Chat'));
  assert.equal(await p.host.eval(liveMics), 0);
  // Left the page while the browser asks.
  await p.guest.eval('window.rig.micDelay = 1500');
  await click(p.guest, button('Join Voice Chat'));
  await sleep(200);
  await p.guest.eval("window.next.router.push('/movies')");
  await p.guest.waitFor(`${at('/movies')} && window.rig.mics.length === 1`, 10_000);
  await sleep(300);
  assert.equal(await p.guest.eval(liveMics), 0, 'after leaving');
  await R.end(p);
});

test('voice: both join at the same moment, and after both dropped: they hear each other', T(240_000), async () => {
  const proxy = await startProxy((await R.rig()).port);
  R.open.push(proxy);
  const p = await R.party(long, { hostPage: await R.page({ ...VOICE, origin: proxy.origin }), guestPages: [await R.page({ ...VOICE, origin: proxy.origin })], watched: false });
  for (const page of p.all) await page.waitFor(isPlaying, 20_000);
  for (let round = 0; round < 4; round++) {
    await Promise.all(p.all.map((page) => page.eval(`${button('Join Voice Chat')}.click()`)));
    for (const page of p.all) await page.waitFor(`${says('VOICE ROOM (2)')} && ${connected} === 1`, 8000);
    await Promise.all(p.all.map((page) => click(page, button('Leave Voice Chat'))));
    for (const page of p.all) await page.waitFor(`${connected} === 0`, 5000);
  }
  await Promise.all(p.all.map((page) => page.eval(`${button('Join Voice Chat')}.click()`)));
  for (const page of p.all) await page.waitFor(`${connected} === 1`, 8000);
  const made = await p.host.eval('window.rig.peers.length');
  proxy.dropAll();
  await p.host.waitFor(`window.rig.peers.length > ${made}`, 15_000);
  for (const page of p.all) await page.waitFor(`${says('VOICE ROOM (2)')} && ${connected} === 1`, 15_000);
  await sleep(1000);
  for (const page of p.all) assert.equal(await page.eval(connected), 1);
  await R.end(p);
});

test('voice without relay servers: as the server says, and when it names one without its password', T(240_000), async () => {
  const config = await (await fetch(`${(await R.rig()).origin}/api/turn-config`)).json();
  assert.ok(config.iceServers.length > 0 && config.iceServers.every((x) => x.urls.startsWith('stun:')), JSON.stringify(config));
  const half = { iceServers: [{ urls: 'turn:127.0.0.1:9', username: '', credential: '' }, { urls: ['turns:127.0.0.1:9'], username: 'x' }, { urls: 'stun:127.0.0.1:9' }, {}, null] };
  for (const ice of [null, half]) {
    const p = await R.party(long, { hostPage: await R.page(voice(ice)), guestPages: [await R.page(voice(ice))], watched: false });
    for (const page of p.all) await page.waitFor(isPlaying, 20_000);
    for (const page of p.all) await click(page, button('Join Voice Chat'));
    for (const page of p.all) await page.waitFor(`${says('VOICE ROOM (2)')} && ${connected} === 1`, 10_000);
    for (const page of p.all) assert.deepEqual(page.errors, []);
    await R.end(p);
  }
});

test('voice: both hear of each other, also after a drop, and it ends with the party', T(180_000), async () => {
  const proxy = await startProxy((await R.rig()).port);
  R.open.push(proxy);
  const p = await R.party(long, { hostPage: await R.page(VOICE), guestPages: [await R.page({ ...VOICE, origin: proxy.origin })] });
  for (const page of p.all) await page.waitFor(isPlaying, 20_000);
  for (const page of p.all) { await click(page, button('Join Voice Chat')); await page.waitFor(says('VOICE ROOM')); }
  const both = async (ms) => {
    for (const page of p.all) await page.waitFor(`${says('VOICE ROOM (2)')} && ${connected} === 1`, ms);
  };
  await both(8000);
  const made = await p.host.eval('window.rig.peers.length');
  proxy.dropAll();
  await p.host.waitFor(`window.rig.peers.length > ${made}`, 10_000);
  await both(15_000);
  await p.guest.eval("window.next.router.push('/movies')");
  await p.host.waitFor(`${says('VOICE ROOM (1)')} && ${connected} === 0`, 5000);
  await R.end(p);
});

test('solo: plays by itself, seeks, resumes, changes audio and falls back to HLS as before', T(240_000), async () => {
  const page = await R.page();
  const id = await R.idOf(long);
  await page.goto(`player/${id}`, `!!${video}`);
  await page.waitFor(isPlaying, 15_000);
  assert.equal(await page.eval(`${video}.autoplay`), true);
  for (const there of ['Playback Speed', 'Stream Engine', 'Audio Options', 'Subtitles']) assert.equal(await page.eval(`!!${button(there)}`), true, there);
  await page.eval(scrub(0.5));
  await page.waitFor(`${video}.currentTime > 90 && ${video}.currentTime < 93`, 5000);
  await page.eval(key('ArrowRight'));
  await page.waitFor(`${video}.currentTime > 100`, 5000);
  await page.eval(key(' '));
  await page.waitFor(`${video}.paused`);
  assert.equal(await shows(page), 'paused');
  await page.eval(key(' '));
  await page.waitFor(`!${video}.paused`);
  await click(page, button('Playback Speed'));
  await click(page, `[...document.querySelectorAll('button')].find((b) => b.textContent.trim() === '1.5x')`);
  assert.equal(await page.eval(`${video}.playbackRate`), 1.5);
  await page.goto('api/system-info'); // which saves where it was
  await page.eval(`fetch('/api/watch-progress', { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id: ${id}, currentTime: 60, duration: 180 }) })`);
  await page.goto(`player/${id}`, `!!${video}`);
  await page.waitFor(`${says('Resuming from 1:00')} && ${video}.currentTime >= 60 && ${video}.currentTime < 66`, 10_000);

  await page.goto(`player/${await R.idOf(two)}`, `!!${video}`);
  await page.waitFor(isPlaying, 15_000);
  await click(page, button('Playback Speed'));
  await click(page, `[...document.querySelectorAll('button')].find((b) => b.textContent.trim() === '1.25x')`);
  await click(page, button('Audio Options'));
  await sleep(200);
  await page.eval(`(() => { const menu = [...document.querySelectorAll('button')].filter((b) => /Unknown|Handler|und|aac/i.test(b.textContent)); menu[1].click(); })()`);
  await page.waitFor(`performance.getEntriesByType('resource').some((e) => e.name.includes('/api/hls/'))`, 10_000);
  await page.waitFor(`${video}.readyState >= 2 && ${video}.currentTime > 0.5`, 20_000);
  // The new element (another key) has the chosen speed, and the player's listeners: the button follows it, the clock moves,
  // the 5 s save runs.
  assert.equal(await page.eval(`${video}.playbackRate`), 1.25, 'the speed carries over to the new element');
  assert.ok(await page.eval(says('1.25x')));
  if (await page.eval(`${video}.paused`)) await page.eval(key(' '));
  await page.waitFor(`!${video}.paused`, 10_000);
  await page.waitFor(`${playButton}.title.startsWith('Pause')`, 3000);
  const clock = `document.querySelector('.tabular-nums').textContent`;
  const shown = await page.eval(clock);
  await page.waitFor(`${clock} !== ${JSON.stringify(shown)}`, 5000);
  await page.eval(key(' '));
  await page.waitFor(`${video}.paused && ${playButton}.title.startsWith('Play')`, 5000);
  await page.eval(key(' '));
  await page.waitFor(`!${video}.paused && ${playButton}.title.startsWith('Pause')`, 5000);
  const saves = await page.eval('window.rig.progress.length');
  await page.waitFor(`window.rig.progress.length > ${saves} && window.rig.progress.at(-1).currentTime > 5`, 15_000);

  await page.goto(`player/${await R.idOf(flv)}`, `!!${video}`);
  await page.waitFor(says('Switched to HLS'), 10_000);
  await page.waitFor(`${video}.readyState >= 1 && ${video}.buffered.length > 0`, 25_000);
  if (await page.eval(`${video}.paused`)) await page.eval(key(' ')); // it does not always start by itself
  await page.waitFor(`${video}.currentTime > 1`, 25_000);
  // The element made for HLS after the error: the button says what it does.
  await page.waitFor(`${playButton}.title.startsWith(${video}.paused ? 'Play' : 'Pause')`, 3000);
  await R.close(page);
});

test('the progress is saved every 5 s while playing, on a pause and on leaving; in a party by the host alone', T(180_000), async () => {
  const saves = (page) => page.eval('window.rig.progress');
  const stored = async (id) => (await (await fetch(`${(await R.rig()).origin}/api/media?id=${id}`)).json()).watch_progress;
  const check = async (page, from) => {
    await sleep(21_000);
    const all = (await saves(page)).slice(from).filter((x) => !x.final);
    assert.ok(all.length >= 4 && all.length <= 5, `${all.length} in 21 s`);
    for (const [i, x] of all.slice(1).entries()) {
      const gap = x.at - all[i].at;
      assert.ok(gap > 4500 && gap < 6000, `${gap} ms apart`);
      assert.ok(Math.abs(x.currentTime - all[i].currentTime - gap / 1000) < 1, 'the position then');
    }
    assert.ok(Math.abs(all.at(-1).currentTime - await position(page)) < 6 && all.at(-1).duration > 100);
  };
  const solo = await R.page();
  const id = await R.idOf(long);
  await solo.goto(`player/${id}`, `!!${video}`);
  await solo.waitFor(isPlaying, 15_000);
  await solo.eval(scrub(0.5));
  await solo.waitFor(`${video}.currentTime > 90`, 5000);
  await check(solo, (await saves(solo)).length);
  await sleep(2000);
  await solo.eval(key(' '));
  await solo.waitFor(`${video}.paused`);
  await until(async () => Math.abs(await stored(id) - await position(solo)) < 1.5, 1000);
  const n = (await saves(solo)).length;
  await sleep(6000);
  assert.equal((await saves(solo)).length, n, 'not while paused');
  await solo.eval(key(' '));
  await solo.waitFor(`!${video}.paused`);
  await sleep(2000);
  const at1 = await position(solo);
  await solo.eval("window.next.router.push('/movies')");
  await solo.waitFor(at('/movies'), 10_000);
  await until(async () => Math.abs(await stored(id) - at1) < 2, 3000);
  await solo.goto(`player/${id}`, `!!${video}`);
  await solo.waitFor(`${isPlaying} && ${video}.currentTime > 90`, 15_000);
  await sleep(3000);
  const at2 = await position(solo);
  await solo.cdp('Page.close').catch(() => {}); // the tab goes
  await until(async () => Math.abs(await stored(id) - at2) < 2, 3000);
  await R.close(solo);

  const p = await running();
  const began = await p.host.eval('performance.timeOrigin + performance.now()');
  /** On a failure: the host's saves, what its element did, and what is stored, from `began` on (ms). */
  const why = async () => {
    const log = await p.host.eval(`(() => { const r = window.rig, ms = (at) => Math.round(at - ${began});
      return ['saves: ' + r.progress.filter((x) => x.at >= ${began}).map((x) => (x.beacon ? 'beacon' : x.final ? 'final' : 'fetch') + '@' + ms(x.at) + '=' + x.currentTime.toFixed(2)).join(' '),
        'element: ' + r.events.filter((e) => e.at >= ${began} && ['pause', 'play', 'seeking'].includes(e.type)).map((e) => e.type + '@' + ms(e.at) + '=' + e.position.toFixed(2)).join(' '),
        'actions: ' + r.calls.filter((c) => c.at >= ${began}).map((c) => c.name + (c.inPress ? '(pressed)' : '') + '@' + ms(c.at)).join(' '),
        'now ' + ms(performance.timeOrigin + performance.now())].join('\\n'); })()`);
    say(`progress, host:\n${log}\nstored ${await stored(await R.idOf(five))}, position ${await position(p.host)}`.replace(/\n/g, '\n# '));
  };
  try {
  await p.host.waitFor(`${video}.currentTime > 6`, 10_000); // nothing under 5 s is saved: a party just made starts at 0
  await check(p.host, (await saves(p.host)).length);
  await press(p.host, key(' '));
  await p.host.waitFor(`${video}.paused`, 3000);
  await sleep(500);
  await until(async () => Math.abs(await stored(await R.idOf(five)) - await position(p.host)) < 1.5, 2000);
  assert.deepEqual(await saves(p.guest), []);
  // Pauses close together are saved at most once per 2 s, the last of them at the end.
  const from = (await saves(p.host)).length;
  for (let i = 0; i < 3; i++) {
    await press(p.host, key(' '));
    await sleep(300);
    await press(p.host, key(' '));
    await sleep(300);
  }
  await p.host.waitFor(`${video}.paused`, 3000);
  await sleep(2500);
  const pauses = (await saves(p.host)).slice(from).filter((x) => x.final);
  const paused = await p.host.eval(`window.rig.events.filter((e) => e.type === 'pause' && e.at > ${pauses[0]?.at ?? 0} - 2000).length`);
  say(`${paused} pauses of the element, saved ${pauses.length} times, ${pauses.slice(1).map((x, i) => Math.round(x.at - pauses[i].at))} ms apart`);
  assert.ok(pauses.length >= 1 && pauses.length < paused, `${pauses.length} saves for ${paused} pauses`);
  for (const [i, x] of pauses.slice(1).entries()) assert.ok(x.at - pauses[i].at >= 1990, `${x.at - pauses[i].at} ms apart`);
  assert.ok(Math.abs(pauses.at(-1).currentTime - await position(p.host)) < 0.5, 'the last pause');
  // The player's own pause (a jump that waits ahead) does not hold back the host's pause 1.2 s of film later; nearer than
  // 1 s to what was saved it may wait, as the store is then within 1 s anyway.
  await press(p.host, key(' '));
  await p.host.waitFor(`!${video}.paused && ${video}.currentTime > 6`, 10_000);
  await sleep(3000);
  const before = await p.host.eval('window.rig.calls.length');
  await p.host.eval(`${video}.currentTime += 3`);
  await p.host.waitFor(`window.rig.calls.slice(${before}).some((c) => c.name === 'pause' && !c.inPress)`, 5000);
  await p.host.waitFor(`!${video}.paused`, 5000);
  const [ownSave] = (await saves(p.host)).slice(-1);
  await p.host.waitFor(`${video}.currentTime > ${ownSave.currentTime + 1.2}`, 5000);
  const n = (await saves(p.host)).length;
  await press(p.host, key(' '));
  await p.host.waitFor(`${video}.paused`, 3000);
  const at = await p.host.eval(`window.rig.events.filter((e) => e.type === 'pause').at(-1).at`);
  await sleep(1000);
  const own = (await saves(p.host)).slice(n).filter((x) => x.final);
  say(`a pause ${Math.round(at - ownSave.at)} ms after the player's own: saved ${own.map((x) => Math.round(x.at - at))} ms after it`);
  assert.ok(own.length && own[0].at - at < 300 && Math.abs(own[0].currentTime - await position(p.host)) < 0.5, JSON.stringify(own));
  await until(async () => Math.abs(await stored(await R.idOf(five)) - await position(p.host)) < 1.5, 2000);
  await press(p.host, key(' '));
  } catch (e) { await why().catch(() => {}); throw e; }
});

test('an old client is told to update', T(60_000), async () => {
  await R.rig();
  for (const event of ['create-room', 'join-room', 'rejoin-room', 'get-room-info', 'list-rooms']) {
    for (const auth of [undefined, { protocol: 2 }]) {
      assert.deepEqual(await ask(event, { roomCode: 'ABCDEF', mediaId: 1 }, auth), { success: false, error: 'Update the TV app' });
    }
  }
});

test('a real episode: ten jumps while paused, then play, both within 0.1 s', { timeout: 600_000, skip: real ? false : 'PARTY_REAL_EPISODE is not set' }, async () => {
  const p = await R.party(real);
  for (const page of p.all) await page.waitFor(isPlaying, 30_000);
  const length = await p.host.eval(`${video}.duration`);
  // Not a generated picture: by currentTime, each against the server's clock.
  const error = async (page) => {
    const sent = Date.now();
    const r = await page.eval(`({ t: ${video}.currentTime, playing: !${video}.paused && !${video}.seeking })`);
    const mid = (sent + Date.now()) / 2;
    return { ...r, error: errorAgainst(p.watch.timeline(), { at: mid, position: r.t }, p.watch.serverNow) };
  };
  const rows = [];
  const settled = [];
  /** What each page did and said from `from` (ms of this process) on, to understand a failed round. */
  const log = async (from, samples) => {
    const lines = [`samples (ms after the press: host/guest error, - not playing): ${samples.join(' ')}`];
    for (const [name, page] of [['host', p.host], ['guest', p.guest]]) {
      const t = await page.eval(`(() => {
        const r = window.rig, base = performance.timeOrigin + performance.now() - (Date.now() - ${from});
        const ms = (at) => Math.round(at - base);
        return [
          'actions: ' + r.calls.filter((c) => c.at >= base).map((c) => c.name + '@' + ms(c.at) + (c.value === undefined ? '' : '=' + c.value.toFixed(3))).join(' '),
          'rate: ' + r.rates.filter((c) => c.at >= base).map((c) => c.value + '@' + ms(c.at)).join(' '),
          'events: ' + r.events.filter((e) => e.at >= base && ['seeking', 'playing', 'waiting', 'pause', 'play', 'error'].includes(e.type)).map((e) => e.type + '@' + ms(e.at) + '=' + e.position.toFixed(2)).join(' '),
          'timelines: ' + r.timelines.filter((x) => x.at >= base).map((x) => 'rev' + x.rev + (x.playing ? ' play' : ' paused') + (x.gathering ? ' gathering' : '') + ' ' + x.position.toFixed(2) + ' at ' + Math.round(x.at - base) + '@' + ms(x.at)).join(' | '),
          'reports: ' + r.reports.filter((x) => x.at >= base).map((x) => ms(x.at) + ':rev' + x.rev + ' ' + x.position.toFixed(2) + ' buf ' + x.buffered.toFixed(1) + (x.loaded ? '' : ' NOT-LOADED') + (x.stalled ? ' STALLED' : '') + (x.blocked ? ' BLOCKED' : '')).join(' | '),
        ].join('\\n');
      })()`);
      lines.push(`${name}:\n${t}`);
    }
    return lines.join('\n');
  };
  for (let i = 0; i < 10; i++) {
    const began = Date.now();
    await press(p.host, key(' '));
    await until(() => !p.watch.timeline().intent);
    const share = 0.03 + Math.random() * 0.9;
    await press(p.host, scrub(share));
    await until(() => !p.watch.timeline().intent && Math.abs(p.watch.timeline().position - share * length) < 5);
    await press(p.host, key(' '));
    const pressed = Date.now();
    await until(() => p.watch.timeline().playing, 12_000);
    let good = null;
    const samples = [];
    while (Date.now() - pressed < 8000) {
      const [h, g] = [await error(p.host), await error(p.guest)];
      samples.push(`${Date.now() - pressed}:${h.playing ? h.error.toFixed(3) : '-'}/${g.playing ? g.error.toFixed(3) : '-'}`);
      const ok = h.playing && g.playing && Math.abs(h.error) <= 0.1 && Math.abs(g.error) <= 0.1;
      if (!ok) good = null; else good ??= Date.now() - pressed;
      await sleep(50);
      if (good !== null && Date.now() - pressed > good + 2500) break;
    }
    const last = [];
    for (let k = 0; k < 10; k++) { const [h, g] = [await error(p.host), await error(p.guest)]; last.push(h.error, g.error, h.error - g.error); await sleep(100); }
    settled.push(...last);
    rows.push(`${Math.round(share * length)} s: in sync after ${good} ms, then ${stats(last).worst}`);
    if (!(good !== null && stats(last).worst <= 0.1)) say(`round ${i + 1} failed (pause pressed at 0 ms; play pressed at ${pressed - began} ms):\n${await log(began, samples)}`.replace(/\n/g, '\n# '));
    assert.ok(good !== null && stats(last).worst <= 0.1, rows.at(-1));
  }
  say(`real episode, ${Math.round(length)} s:\n# ${rows.join('\n# ')}\n# all: ${JSON.stringify(stats(settled))}`);
  for (const page of p.all) assert.equal(await asked(page, '/api/hls'), 0);
  await R.end(p);
});

test('three minutes of 50 fps: how far apart on screen', T(400_000), async () => {
  const p = await R.party(five);
  for (const page of p.all) await page.waitFor(isPlaying, 20_000);
  await sleep(5000);
  const [gaps, errors] = [[], []];
  for (const end = Date.now() + 180_000; Date.now() < end; await sleep(250)) {
    const s = await apart(p.host, p.guest);
    if (!s.both) { gaps.push(s.a.position - s.b.position); continue; }
    gaps.push(s.gap);
    for (const x of [s.a, s.b]) errors.push(errorAgainst(p.watch.timeline(), x, p.watch.serverNow));
  }
  say(`host and guest apart: ${JSON.stringify(stats(gaps))}`);
  say(`against the timeline: ${JSON.stringify(stats(errors))}, load ${os.loadavg()[0].toFixed(1)}`);
  assert.ok(stats(gaps).p95 <= 0.1, JSON.stringify(stats(gaps)));
  for (const page of p.all) assert.deepEqual(page.errors, []);
  await R.end(p);
});
