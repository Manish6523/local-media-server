// The video adapter and the sync controller in a real Chrome: what the picture does, against the timeline.
// PARTY_REAL_EPISODE=/path/to/film.mkv adds a test with a real film. The path is never printed.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import { makeClip } from './clip.mjs';
import { startProxy } from './proxy.mjs';
import { startRigServer } from './server.mjs';
import { launch, sleep } from './browser.mjs';
import { screenPosition, gap } from './measure.mjs';
import { ready, serveFile, stats } from './adapterPage.mjs';

const clip = await makeClip({ seconds: 120 });
const other = await makeClip({ seconds: 30 });
const long = await makeClip({ seconds: 180 });
const ac3 = await makeClip({ seconds: 30, audio: 'ac3', container: 'mkv' });
const rig = await startRigServer({ clips: [clip, other, long, ac3] });
const src = (file) => `/api/stream?id=${rig.ids[path.basename(file)]}`;
const pages = new Set();
after(async () => {
  await Promise.all([...pages].map((p) => p.close().catch(() => {})));
  await rig.close();
});

const show = (...line) => console.log('#', ...line);
const js = JSON.stringify;

/** A page with `file` in it, for the length of the test. */
async function open(t, options, origin = rig.origin) {
  const page = await launch(origin, options.launch);
  pages.add(page);
  t.after(async () => {
    pages.delete(page);
    await page.close();
    assert.deepEqual(page.errors, []);
  });
  await ready(page);
  await page.eval(`rig.start(${js(options)}); true`);
  if (options.wait !== false) await page.eval(`rig.until(() => rig.isReady(), 20000)`);
  return page;
}
const info = (page) => page.eval('rig.info()');
/** Plays and gives drift time to settle. */
async function play(page, ms = 2000) {
  await page.eval(`rig.command('play'); rig.until(() => !rig.video.paused && rig.video.currentTime > 0.1)`);
  await sleep(ms);
}
/** Same numbers every run. */
function random(seed) {
  let s = seed;
  return () => { s = (Math.imul(s, 1664525) + 1013904223) >>> 0; return s / 4294967296; };
}

test('position is what is on screen, playing and paused', { timeout: 60000 }, async (t) => {
  const page = await open(t, { src: src(clip), controller: false });
  await page.eval(`rig.adapter.seek(5); rig.until(() => !rig.adapter.seeking())`);
  const still = await page.eval('rig.look(3)');
  await page.eval('rig.adapter.play().then(() => true)');
  await sleep(1000);
  const moving = await page.eval('rig.look(40)');
  await page.eval('rig.adapter.pause(); rig.sleep(300)');
  const stopped = await page.eval('rig.look(3)');
  const s = stats(moving.map((m) => m.offAdapter));
  show(`position on screen, playing: ${s}; paused: ${stopped.map((m) => m.offAdapter.toFixed(3))}`);
  assert.ok(moving.every((m) => m.playing));
  assert.ok(s.p95 <= 0.03, `playing ${s}`);
  for (const m of [...still, ...stopped]) assert.ok(Math.abs(m.offAdapter) <= 0.03, `paused ${m.offAdapter}`);
});

test('steady play follows the timeline on screen', { timeout: 90000 }, async (t) => {
  rig.cpuLag();
  const page = await open(t, { src: src(clip), position: 10 });
  await play(page, 3000);
  const seen = await page.eval('rig.look(120)');
  const s = stats(seen.map((m) => m.offTimeline));
  const i = await info(page);
  show(`steady play on screen against the timeline: ${s}; by currentTime: ${stats(seen.map((m) => m.drift))}`);
  show(`learned: play ${i.playCost.toFixed(0)} ms, after a seek ${i.freshCost.toFixed(0)} ms, going on after a seek ${i.resumeCost.toFixed(0)} ms, seek ${i.seekCost.toFixed(0)} ms; load ${os.loadavg()[0].toFixed(2)}, cpuLag ${rig.cpuLag()} ms`);
  assert.ok(seen.every((m) => m.playing));
  assert.ok(s.p95 <= 0.1, `${s}`);
});

test('a pause lands within 0.05 s of its target, on screen to the frame', { timeout: 120000 }, async (t) => {
  const page = await open(t, { src: src(clip), position: 10 });
  const rand = random(7);
  const off = [], first = [], positions = [], costs = [];
  for (let n = 0; n < 20; n++) {
    await play(page, 700 + rand() * 700);
    const target = (await page.eval(`rig.command('pause')`)).position;
    await sleep(200 + 60);
    const [soon] = await page.eval('rig.look(1, 0)');
    await sleep(400);
    const [end] = await page.eval('rig.look(1, 0)');
    first.push(soon.onScreen - Math.floor(target * 50) / 50);
    off.push(end.onScreen - Math.floor(target * 50) / 50); // the frame it should have stopped on
    const i = await info(page);
    positions.push(i.position - target);
    costs.push(i.playCost);
  }
  const seeks = await page.eval(`rig.calls.filter((c) => c.name === 'seek').length`);
  show(`pause, position: ${stats(positions)}; on screen, frame for frame: ${stats(off)}; right after it: ${stats(first)}; ${seeks} seeks; play cost ${costs[0].toFixed(0)} to ${costs.at(-1).toFixed(0)} ms`);
  for (const p of positions) assert.ok(Math.abs(p) <= 0.05 + 1e-9, `position off by ${positions.map((x) => x.toFixed(3))}`);
  // The controller leaves 0.05 s alone, which is up to 3 frames of 0.02 s, and a paused picture may be a frame ahead of its position.
  const s = stats(off);
  assert.ok(s.median <= 0.04 + 1e-9 && s.worst <= 0.08 + 1e-9, `off by ${off.map((x) => x.toFixed(3))}`);
});

test('starts are at their moment once the play cost is known', { timeout: 120000 }, async (t) => {
  const page = await open(t, { src: src(clip), position: 10 });
  const starts = [];
  for (let i = 0; i < 10; i++) {
    const cost = (await info(page)).playCost;
    await page.eval(`rig.command('play', { lead: 500 }); rig.sleep(800)`);
    const seen = await page.eval('rig.look(3, 20)');
    starts.push({ cost, off: seen[1].offTimeline });
    await page.eval(`rig.command('pause'); rig.sleep(900)`);
  }
  show(`300 ms after a start, on screen: ${stats(starts.slice(2).map((s) => s.off))}; first ${starts[0].off.toFixed(3)}; costs ${starts.map((s) => s.cost.toFixed(0))}`);
  for (const s of starts.slice(2)) assert.ok(Math.abs(s.off) <= 0.06, `${starts.map((x) => x.off.toFixed(3))}`);
});

test('20 random seeks end within 0.1 s, 10 playing and 10 paused', { timeout: 180000 }, async (t) => {
  const page = await open(t, { src: src(clip), position: 10 });
  const rand = random(3);
  const landing = [], later = [], back = [], paused = [], readyIn = [];
  await play(page);
  const made = async () => page.eval(`rig.until(() => { const c = rig.calls.filter((x) => x.name === 'seek').at(-1); return c && c.playable; }, 20000).then(() => rig.calls.filter((x) => x.name === 'seek').at(-1))`);
  for (let i = 0; i < 10; i++) {
    const to = 5 + rand() * 100;
    await page.eval(`rig.calls.length = 0; rig.command('seek', { to: ${to} }); rig.sleep(250)`);
    const call = await made();
    landing.push(call);
    back.push(await page.eval('rig.synced'));
    later.push((await page.eval('rig.look(1)'))[0].offTimeline);
  }
  await page.eval(`rig.command('pause'); rig.sleep(800)`);
  for (let i = 0; i < 10; i++) {
    const to = 5 + rand() * 100;
    await page.eval(`rig.calls.length = 0; rig.command('seek', { to: ${to} }); rig.sleep(250)`);
    const call = await made();
    landing.push(call);
    await page.eval('rig.until(() => rig.isReady())');
    readyIn.push(await page.eval(`rig.serverNow() - ${call.at}`));
    paused.push((await page.eval('rig.look(1)'))[0].onScreen - to);
  }
  const ms = (list) => { const s = [...list].sort((a, b) => a - b); return `median ${s[s.length >> 1].toFixed(0)}, worst ${s.at(-1).toFixed(0)} ms`; };
  show(`seek to its picture ${ms(landing.map((c) => c.took))}; to playable ${ms(landing.map((c) => c.playable))}; to 2 s ahead, paused ${ms(readyIn)}`);
  show(`landed ${stats(landing.map((c) => c.landed - c.x))}; playing: in sync ${ms(back)} after the moment, on screen ${stats(later)}; paused on screen ${stats(paused)}`);
  for (const c of landing) assert.ok(Math.abs(c.landed - c.x) <= 0.1 + c.took / 1e6, `${js(c)}`);
  for (const o of [...later, ...paused]) assert.ok(Math.abs(o) <= 0.1, `on screen ${[...later, ...paused].map((x) => x.toFixed(3))}`);
  for (const b of back) assert.ok(b <= 2000, `in sync after ${back.map(Math.round)}`);
});

const roomSeek = async (page, to) => { // everyone there first, then play
  await page.eval(`rig.command('pause'); rig.sleep(400).then(() => { rig.command('seek', { to: ${to} }); return rig.sleep(250); }).then(() => rig.until(() => rig.isReady()))`);
};
const errorAfter = async (page, what, ms, options = {}) => {
  await page.eval(`rig.command(${js(what)}, ${js({ lead: 500, ...options })}); rig.sleep(${(options.lead ?? 500) + ms})`);
  return (await page.eval('rig.look(3, 10)'))[1].offTimeline;
};

test('0.4 s after their moment, on screen: learned starts are within 0.06 s, seeks within 0.05 s in the middle, whatever they were learned from', { timeout: 240000 }, async (t) => {
  const page = await open(t, { src: src(clip), position: 10 });
  const rand = random(5);
  const anywhere = () => 5 + rand() * 90;
  const off = { afterSeek: [], afterPause: [], playing: [], playingAfterPlaying: [], paused: [] };
  for (let i = 0; i < 8; i++) {
    await roomSeek(page, anywhere());
    const e = await errorAfter(page, 'play', 400);
    if (i >= 2) off.afterSeek.push(e);
    await sleep(900);
  }
  for (let i = 0; i < 6; i++) {
    await page.eval(`rig.command('pause'); rig.sleep(900)`);
    const was = await page.eval('-rig.controller.drift()'); // a pause may be up to 0.05 s off
    off.afterPause.push((await errorAfter(page, 'play', 400)) - was);
    await sleep(900);
  }
  // Seeking costs what it costs whatever the last ones were: after rooms' seeks, after seeks while playing, and paused again.
  const first = async (to) => { await roomSeek(page, to); await errorAfter(page, 'play', 1500); };
  for (let i = 0; i < 5; i++) {
    for (let k = 0; k < 3; k++) await first(anywhere());
    off.playing.push(await errorAfter(page, 'seek', 500, { to: anywhere(), lead: 100 }));
    await sleep(1500);
  }
  for (let i = 0; i < 7; i++) {
    const e = await errorAfter(page, 'seek', 500, { to: anywhere(), lead: 100 });
    if (i >= 2) off.playingAfterPlaying.push(e);
    await sleep(1500);
  }
  for (let i = 0; i < 5; i++) {
    await page.eval(`rig.command('pause'); rig.sleep(600)`);
    off.paused.push(await errorAfter(page, 'jump', 500, { to: anywhere(), lead: 0 }));
    await sleep(1500);
    for (let k = 0; k < 2; k++) { await page.eval(`rig.command('seek', { to: ${anywhere()} }); rig.sleep(1500)`); }
  }
  for (const [what, list] of Object.entries(off)) show(`0.4 s after, ${what}: ${stats(list)}`);
  for (const what of ['afterSeek', 'afterPause']) assert.ok(stats(off[what]).worst <= 0.06, `${what} ${stats(off[what])}`);
  // How long one seek takes varies by 0.05 s by itself, so these are judged by the middle.
  for (const what of ['playing', 'playingAfterPlaying', 'paused']) {
    const s = stats(off[what]);
    assert.ok(Math.abs(s.signed) <= 0.05 && s.worst <= 0.12, `${what} ${s}`);
  }
});

const THROTTLES = [1000, 2000, 2500, 3500];
test('on a network slower than the film it is ready only with 2 s there, and plays them', { timeout: 420000 }, async (t) => {
  const proxy = await startProxy(rig.port);
  t.after(() => proxy.close());
  const page = await launch(proxy.origin);
  pages.add(page);
  t.after(() => { pages.delete(page); return page.close(); });
  const bad = [];
  for (const mode of ['seek', 'gather', 'load']) {
    for (const kbps of THROTTLES) {
      proxy.set({ kbps: mode === 'load' ? kbps : 0 });
      await ready(page);
      await page.eval(`rig.start({ src: ${js(src(long))} + '&x=${mode}${kbps}', controller: false }); true`);
      if (mode !== 'load') {
        await page.eval(`rig.until(() => rig.isReady(), 20000)`);
        if (mode === 'gather') await page.eval(`rig.adapter.play().then(() => rig.sleep(1500))`);
        proxy.set({ kbps });
        await page.eval('rig.adapter.seek(100); true');
        if (mode === 'gather') await page.eval(`rig.until(() => rig.adapter.stalled(), 60000).then(() => rig.adapter.pause())`);
      }
      const r = await page.eval('rig.readyThenPlay(2000, 25000)');
      show(`${mode} ${kbps} kbps: ready after ${(r.took / 1000).toFixed(1)} s saying ${r.said.toFixed(2)}; element ${r.ahead.toFixed(2)} s ahead, readyState ${r.readyState}, network ${r.networkState}; ${r.dry === null ? 'not dry' : `dry ${r.dry.toFixed(0)} ms`} within 2 s of play, ${r.played.toFixed(2)} s played`);
      // At the start of a file Chrome counts its index as film, about 0.4 s of this one: at 1000 kbps that is the difference.
      // Elsewhere the last 0.2 s may be missing: the end of what came is not decoded without what follows it.
      const isDry = r.dry !== null && r.played < (mode === 'load' && kbps === 1000 ? 1.3 : 1.8);
      const isRight = r.isReady && !isDry && (r.ahead >= 1.9 || r.networkState === 1);
      if (!isRight) bad.push(`${mode} ${kbps} ${js(r)}`);
    }
  }
  assert.deepEqual(bad, []);
});

test('a slow seek that loads is not made again; one that loads nothing is', { timeout: 120000 }, async (t) => {
  const proxy = await startProxy(rig.port);
  t.after(() => proxy.close());
  const page = await open(t, { src: src(long), position: 5 }, proxy.origin);
  proxy.set({ kbps: 60 });
  const seeks = () => page.eval(`rig.calls.filter((c) => c.name === 'seek').length`);
  await page.eval(`rig.calls.length = 0; rig.command('seek', { to: 100 }); true`);
  await sleep(14000);
  assert.deepEqual([(await info(page)).seeking, await seeks()], [true, 1], 'left to load');
  proxy.set({ kbps: 0 });
  await page.eval('rig.until(() => rig.isReady(), 15000)');
  proxy.set({ blackhole: true });
  await page.eval(`rig.calls.length = 0; rig.command('seek', { to: 150 }); true`);
  await sleep(10500);
  assert.equal(await seeks(), 2);
  proxy.set({ blackhole: false });
});

test('two pages on one timeline show the same', { timeout: 120000 }, async (t) => {
  const a = await open(t, { src: src(clip), position: 10 });
  const b = await open(t, { src: src(clip), position: 10 });
  const both = async (what, options = {}) => {
    const next = await a.eval(`rig.command(${js(what)}, ${js({ lead: 400, ...options })})`);
    await b.eval(`rig.queue.accept(${js(next)}); rig.controller.wake(); true`);
  };
  const gaps = async (n) => {
    const out = [];
    for (let i = 0; i < n; i++) { out.push(gap(...await Promise.all([screenPosition(a), screenPosition(b)]))); await sleep(100); }
    return out;
  };
  await both('play');
  await sleep(4000);
  const playing = stats(await gaps(30));
  await both('pause');
  await sleep(1000);
  const paused = stats(await gaps(1));
  await both('seek', { to: 60 });
  await sleep(1000);
  await both('play');
  await sleep(2400);
  const after = stats(await gaps(20));
  show(`between two pages, playing: ${playing}; paused: ${paused}; 2 s after seek and play: ${after}`);
  assert.ok(playing.p95 <= 0.1 && after.p95 <= 0.1, `${playing}; ${after}`);
  assert.ok(paused.worst <= 0.05, `${paused}`);
});

test('a re-render does nothing; another <video> mid-play is brought to the timeline', { timeout: 60000 }, async (t) => {
  const page = await open(t, { src: src(clip), position: 10 });
  await play(page);
  await page.eval(`rig.calls.length = 0; for (let i = 0; i < 5; i++) { rig.adapter.attach(null); rig.adapter.attach(rig.video); } rig.sleep(600)`);
  assert.deepEqual(await page.eval(`rig.calls.filter((c) => c.name !== 'setRate')`), []);
  for (const how of ['rig.adapter.attach(null);', '']) {
    await page.eval(`(() => { const old = rig.video; ${how} rig.video = rig.makeVideo(old.src); old.replaceWith(rig.video); rig.adapter.attach(rig.video); rig.replaced = rig.serverNow(); })()`);
    await page.eval('rig.until(() => !rig.video.paused && Math.abs(rig.controller.drift()) < 0.1)');
    const took = await page.eval('rig.serverNow() - rig.replaced');
    const seen = await page.eval('rig.sleep(2500).then(() => rig.look(10))');
    const s = stats(seen.map((m) => m.offTimeline));
    show(`another element in sync after ${took.toFixed(0)} ms; on screen 2.5 s later: ${s}`);
    assert.ok(took <= 3000, `${took}`);
    assert.ok(s.worst <= 0.1 && seen.every((m) => m.playing), `${s}`);
  }
});

test('a throttled film reports stalled, and that it goes on', { timeout: 120000 }, async (t) => {
  const proxy = await startProxy(rig.port);
  t.after(() => proxy.close());
  const page = await open(t, { src: src(long), controller: false }, proxy.origin);
  await page.eval('rig.adapter.play().then(() => rig.sleep(500))');
  assert.equal((await info(page)).stalled, false);
  proxy.set({ kbps: 1000 });
  await page.eval('rig.adapter.seek(100); true');
  await page.eval('rig.until(() => rig.adapter.stalled(), 60000)');
  assert.ok((await page.eval('rig.flips')).at(-1).stalled, 'listeners heard');
  await page.eval('rig.adapter.pause(); true');
  assert.equal((await info(page)).stalled, false, 'paused');
  await page.eval('rig.adapter.play(); rig.until(() => rig.adapter.stalled(), 10000)');
  proxy.set({ kbps: 0 });
  await page.eval('rig.until(() => !rig.adapter.stalled() && rig.video.readyState >= 3, 20000).then(() => rig.sleep(300))');
  assert.equal((await page.eval('rig.flips')).at(-1).stalled, false, 'listeners heard that too');
});

test('AC3 in MKV: cannotPlay after 3 s of playing', { timeout: 60000 }, async (t) => {
  const page = await open(t, { src: src(ac3), controller: false, expectsAudio: true });
  await sleep(4000);
  assert.equal((await info(page)).cannotPlay, false, 'paused');
  await page.eval(`rig.adapter.play().then(() => true)`);
  await page.eval('rig.until(() => rig.adapter.cannotPlay(), 8000)');
  const at = (await info(page)).position;
  show(`no sound known at ${at.toFixed(2)} s`);
  assert.ok(at >= 2.9 && at <= 3.6, `${at}`);
  await page.eval(`rig.video.src = ${js(src(clip))}; true`);
  assert.equal((await info(page)).cannotPlay, false, 'another film');
  await page.eval(`rig.until(() => rig.isReady()).then(() => rig.adapter.play()).then(() => rig.sleep(5000))`);
  assert.equal((await info(page)).cannotPlay, false);
});

test('AAC paused for 20 s is not cannotPlay, nor after 5 s of playing', { timeout: 60000 }, async (t) => {
  const page = await open(t, { src: src(clip), controller: false, expectsAudio: true });
  await sleep(20000);
  assert.equal((await info(page)).cannotPlay, false);
  await page.eval(`rig.adapter.play().then(() => rig.sleep(5000))`);
  assert.equal((await info(page)).cannotPlay, false);
});

test('a broken file is cannotPlay until another comes', { timeout: 60000 }, async (t) => {
  const page = await open(t, { src: '/api/system-info', controller: false, wait: false });
  await page.eval('rig.until(() => rig.adapter.cannotPlay())');
  await page.eval(`rig.video.src = ${js(src(clip))}; true`);
  assert.equal((await info(page)).cannotPlay, false);
  await page.eval('rig.until(() => rig.isReady())');
});

test('a paused video reaches 2 s buffered by itself', { timeout: 60000 }, async (t) => {
  const page = await open(t, { src: src(clip), wait: false });
  await page.eval(`rig.until(() => rig.adapter.buffered() >= 2, 10000)`);
  const i = await info(page);
  assert.deepEqual([i.paused, i.position], [true, 0]);
});

test('mediaId follows the src', { timeout: 60000 }, async (t) => {
  const page = await open(t, { src: src(clip), controller: false });
  const ids = await page.eval(`(() => {
    const out = [rig.adapter.mediaId()];
    for (const s of [${js(src(other))}, location.origin + ${js(src(clip))} + '#t=3', '/api/system-info']) { rig.video.src = s; out.push(rig.adapter.mediaId()); }
    rig.video.removeAttribute('src');
    out.push(rig.adapter.mediaId());
    return out;
  })()`);
  const [a, b] = [clip, other].map((f) => rig.ids[path.basename(f)]);
  assert.deepEqual(ids, [a, b, a, 0, 0]);
});

test('a seek before the metadata is seeking, and lands', { timeout: 60000 }, async (t) => {
  const page = await open(t, { src: src(clip), controller: false, wait: false });
  const states = await page.eval(`(async () => {
    const v = rig.video, a = rig.adapter, out = [];
    out.push(v.readyState);
    a.seek(40);
    out.push(a.seeking(), a.position(), a.buffered());
    await rig.until(() => !a.seeking());
    out.push(a.position());
    a.seek(60);
    out.push(a.seeking(), a.buffered(), a.isBuffered(60));
    await rig.until(() => !a.seeking());
    v.load();                        // again, with a seek after it
    a.seek(30);
    out.push(a.seeking());
    await rig.until(() => !a.seeking());
    out.push(a.position());
    return out;
  })()`);
  assert.deepEqual(states, [0, true, 40, 0, 40, true, 0, false, true, 30]);
});

test('drift is made up by rate, and the rate goes back to 1', { timeout: 60000 }, async (t) => {
  const page = await open(t, { src: src(clip), position: 10 });
  await play(page, 3500);
  const seen = await page.eval(`(async () => {
    rig.calls.length = 0;
    const t = rig.queue.latest();
    rig.queue.accept({ ...t, rev: t.rev + 1, position: party.positionAt(t, rig.serverNow()) - 0.18, at: Math.round(rig.serverNow()) });  // 0.18 s ahead, too little to place it anew
    rig.controller.wake();
    const rates = [];
    const end = performance.now() + 9000;
    while (performance.now() < end) { const r = rig.video.playbackRate; if (rates.at(-1) !== r) rates.push(r); await rig.sleep(20); }
    return { rates, seeks: rig.calls.filter((c) => c.name === 'seek').length, pitch: rig.video.preservesPitch };
  })()`);
  const i = await info(page);
  show(`rates ${seen.rates.map((r) => r.toFixed(3))}, drift after ${i.drift.toFixed(3)}`);
  assert.ok(Math.min(...seen.rates) < 1 && Math.min(...seen.rates) >= 0.95 && Math.max(...seen.rates) <= 1.05);
  assert.equal(i.rate, 1);
  assert.deepEqual([seen.seeks, seen.pitch], [0, true]);
  assert.ok(Math.abs(i.drift) <= 0.06, `${i.drift}`);
});

test('the end: ended, held, and left again by a seek', { timeout: 60000 }, async (t) => {
  const page = await open(t, { src: src(other), position: 28.5 });
  await page.eval(`rig.command('play'); rig.until(() => rig.adapter.ended(), 8000)`);
  await sleep(1500);
  const i = await info(page);
  assert.ok(i.ended && i.position > 29.5, js(i));
  const calls = await page.eval(`rig.calls.filter((c) => c.at > rig.queue.latest().at + 2500).map((c) => c.name)`);
  assert.deepEqual(calls, [], 'left alone at its end');
  await page.eval(`rig.command('seek', { to: 5 }); rig.until(() => !rig.adapter.ended() && !rig.video.paused && rig.adapter.position() > 5.3 && Math.abs(rig.controller.drift()) < 0.1)`);
});

test('autoplay refused: blocked, and a click plays', { timeout: 60000 }, async (t) => {
  const page = await open(t, { src: src(clip), launch: { autoplay: false }, position: 10 });
  await page.eval(`document.addEventListener('click', () => rig.controller.unblock()); rig.command('play'); rig.until(() => rig.controller.blocked())`);
  const click = (type) => page.cdp('Input.dispatchMouseEvent', { type, x: 50, y: 50, button: 'left', clickCount: 1 });
  await click('mousePressed');
  await click('mouseReleased');
  await page.eval('rig.until(() => !rig.controller.blocked() && !rig.video.paused && Math.abs(rig.controller.drift()) < 0.1)');
});

test('blocked while the room is paused: a click primes, unheard, and the play to come works', { timeout: 60000 }, async (t) => {
  const page = await open(t, { src: src(clip), launch: { autoplay: false }, position: 10 });
  await page.eval(`document.addEventListener('click', () => { rig.controller.unblock(); rig.primed = { paused: rig.video.paused, muted: rig.video.muted }; });
    rig.command('play'); rig.until(() => rig.controller.blocked()).then(() => { rig.command('pause'); return rig.sleep(600); })`);
  const click = (type) => page.cdp('Input.dispatchMouseEvent', { type, x: 50, y: 50, button: 'left', clickCount: 1 });
  await click('mousePressed');
  await click('mouseReleased');
  assert.deepEqual(await page.eval('rig.primed'), { paused: true, muted: false });
  await page.eval(`rig.command('play'); rig.until(() => !rig.controller.blocked() && !rig.video.paused && Math.abs(rig.controller.drift()) < 0.1)`);
});

const EPISODE = process.env.PARTY_REAL_EPISODE;
test('a real film: plays, and 10 random seeks land and go on', { skip: EPISODE ? false : 'PARTY_REAL_EPISODE is not set', timeout: 240000 }, async (t) => {
  const server = await serveFile(EPISODE);
  t.after(() => server.close());
  const page = await open(t, { src: '/api/stream?id=1', position: 30, expectsAudio: true }, server.origin);
  const film = await page.eval('rig.adapter.duration()');
  assert.ok(film > 60);
  await play(page, 4000);
  const steady = stats(await page.eval(`(async () => { const out = []; for (let i = 0; i < 60; i++) { out.push(rig.controller.drift()); await rig.sleep(50); } return out; })()`));
  const rand = random(11);
  const seeks = [], back = [], inRoom = [], readyIn = [];
  const ms = (list) => { const x = [...list].sort((a, b) => a - b); return `median ${x[x.length >> 1].toFixed(0)}, worst ${x.at(-1).toFixed(0)} ms`; };
  const seekTo = async () => {
    const to = 30 + rand() * (film - 90);
    await page.eval(`rig.calls.length = 0; rig.command('seek', { to: ${to}, sync: 6000 }); rig.sleep(250)`);
    const call = await page.eval(`rig.until(() => { const c = rig.calls.find((x) => x.name === 'seek'); return c && c.playable; }, 20000).then(() => rig.calls.find((x) => x.name === 'seek'))`);
    seeks.push(call);
    return to;
  };
  const goesOn = async () => {
    const before = (await info(page)).position;
    await sleep(1000);
    const gone = (await info(page)).position - before;
    assert.ok(gone > 0.8 && gone < 1.2, `goes on: ${gone}`);
  };
  for (let i = 0; i < 10; i++) { // while it plays
    await seekTo();
    back.push(await page.eval('rig.synced'));
    await goesOn();
  }
  for (let i = 0; i < 10; i++) { // as a room does: everyone there first, then play
    await page.eval(`rig.command('pause'); rig.sleep(300)`);
    const to = await seekTo();
    await page.eval('rig.until(() => rig.isReady(), 5000)');
    readyIn.push(await page.eval(`rig.serverNow() - ${seeks.at(-1).at}`));
    const { position } = await info(page);
    assert.ok(Math.abs(position - to) <= 0.1, `${position} for ${to}`);
    await page.eval(`rig.command('play'); true`);
    inRoom.push(await page.eval('rig.synced'));
    await goesOn();
  }
  const i = await info(page);
  const decoded = await page.eval('rig.video.webkitAudioDecodedByteCount');
  const s = stats(seeks.map((c) => c.landed - c.x));
  show(`real film: steady by currentTime ${steady}; seeks landed ${s}; to playable ${ms(seeks.map((c) => c.playable))}; to ready, paused ${ms(readyIn)}; in sync within 0.1 s ${ms(back)} after a seek while playing, ${ms(inRoom)} after play in a room`);
  show(`real film: play cost ${i.playCost.toFixed(0)}, after a seek ${i.freshCost.toFixed(0)}, going on after one ${i.resumeCost.toFixed(0)}, seek cost ${i.seekCost.toFixed(0)} ms; audio decoded ${decoded} bytes`);
  assert.ok(s.worst <= 0.1, `${s}`);
  assert.deepEqual(await page.eval('rig.flips'), [], 'never stalled');
  for (const x of readyIn) assert.ok(x <= 1500, `ready after ${readyIn.map(Math.round)}`);
  for (const x of inRoom) assert.ok(x <= 2000, `in sync after ${inRoom.map(Math.round)}`);
  for (const x of back) assert.ok(x < 5900, `in sync after ${back.map(Math.round)}`);
  assert.equal(i.cannotPlay, false);
  assert.ok(decoded > 100000);
  assert.ok(steady.p95 <= 0.1, `${steady}`);
});
