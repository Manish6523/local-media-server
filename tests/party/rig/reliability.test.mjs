// The reliability gate of plan 1 (Task 12): every scenario in real Chromes against the production build, positions read
// from the picture and judged against the timeline the server announces (an observer hears it).
//
// Each scenario needs 5 valid runs (GATE_RUNS); one failure fails it, with no retries and no widened limits. A run whose
// cpuLag (worst event-loop delay of this process) exceeds 100 ms is discarded and repeated, counted and printed; more than
// half discarded fails the scenario. The proofs carried from Task 10b (16 refreshes, 8 TV refreshes, lost film) are their
// own repetitions under a load of 9-15 and are run once, with the load printed per refresh.
//
// The real episode comes from PARTY_REAL_EPISODE (read only, its name never printed); the gate fails without it.
// Run alone: node --test --test-concurrency=1 tests/party/rig/reliability.test.mjs   (a few hours)
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { io } from 'socket.io-client';
import { makeClip } from './clip.mjs';
import { trackDir } from './reap.mjs';
import { launch, sleep } from './browser.mjs';
import { observe, screenPosition, errorAgainst } from './measure.mjs';
import { startProxy } from './proxy.mjs';
import { ready as adapterReady } from './adapterPage.mjs';
import { at, button, click, fill, inSync, isPlaying, rigUnder, says, startFilmCutter, until, video } from './ui.mjs';
import {
  HIDDEN, MEMBERS, SLEEPS, aheadOf, errorOf, follow, forGood, gate, kbpsOf, key, load, loadBand, measure, onTimeline,
  press, say, screenAt, scrub, shows, startFront, stats, stoppedAt, waitingSince, RUNS,
} from './gate.mjs';

const clip = await makeClip({ seconds: 30 });
const short = await makeClip({ seconds: 29 }); // the same picture, a second shorter
const five = await makeClip({ seconds: 300 });
const real = process.env.PARTY_REAL_EPISODE
  ? path.join(trackDir(fs.mkdtempSync(path.join(os.tmpdir(), 'vidlock-rig-real-'))), 'real-episode.mkv') : null;
if (real) fs.symlinkSync(process.env.PARTY_REAL_EPISODE, real);

const R = rigUnder(after, [clip, short, five, ...(real ? [real] : [])]);
const FIVE_KBPS = kbpsOf(five);

/**
 * A gate scenario: `once(run)` is one run, `perRun` its own limit (ms). Everything a run opened is closed after it.
 * `runs` and `lagLimit` are the gate's (5, 100 ms) unless a proof says otherwise.
 */
function scenario(name, perRun, once, { runs = RUNS, lagLimit } = {}) {
  test(name, { timeout: perRun * (2 * runs + 1) + 900_000 }, async () => {
    const rig = await R.rig();
    await gate(name, async (run) => {
      let timer;
      const limit = new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`run over its limit of ${perRun} ms`)), perRun); });
      try { await Promise.race([once(run, rig), limit]); } finally { clearTimeout(timer); }
    }, { runs, lagLimit, cpuLag: () => rig.cpuLag(), after: () => R.sweep() });
  });
}

async function ask(event, data = {}) {
  const socket = io((await R.rig()).origin, { auth: { protocol: 2 }, reconnection: false, forceNew: true, transports: ['websocket'] });
  try {
    await new Promise((resolve, reject) => { socket.once('connect', resolve); socket.once('connect_error', reject); });
    return await socket.timeout(5000).emitWithAck(event, data);
  } finally { socket.disconnect(); }
}
const names = async (code) => (await ask('party:info', { code })).members.map((m) => m.name + (m.isHost ? '*' : '')).sort();

/** A page of the rig on `origin` (the rig itself by default) that also notes members and resumes. */
const page = (o = {}) => R.page({ ...o, init: `${MEMBERS}${o.init ?? ''}` });

/** A party under way: everyone plays on the timeline. */
async function playing(file, o = {}) {
  const p = await R.party(file, { ...o, hostPage: o.hostPage ?? await page(), guestPages: o.guestPages ?? await Promise.all(Array.from({ length: o.guests ?? 1 }, () => page())) });
  for (const x of p.all) await x.waitFor(isPlaying, 20_000);
  if (p.watch) await onTimeline(p.all, p.watch, 15_000);
  return p;
}
/** Presses "Continue now" as soon as the host is offered it (within `ms`); false if it never was. */
const continueNow = (host, ms = 5000) => host.waitFor(`!!${button('Continue now')}`, ms).then(() => host.eval(`${button('Continue now')}.click(), true`), () => false);
/** The status of the member called `name`, as `x` last heard it (MEMBERS). */
const statusOf = (x, name) => x.eval(`((window.rigMembers || []).find((m) => m.name === ${JSON.stringify(name)}) || {}).status`);
/** No page error in any of them. */
const clean = (pages) => { for (const x of pages) assert.deepEqual(x.errors, [], 'page errors'); };
/** Page ms (performance.timeOrigin based, i.e. Date.now() of this machine) of the page's last 'playing' event. */
const playedAt = (x) => x.eval("(window.rig.events.filter((e) => e.type === 'playing').at(-1) || {}).at || 0");
/** Server ms to this process's Date.now(). */
const toLocal = (watch, serverMs) => serverMs - (watch.serverNow(Date.now()) - Date.now());

/** Pause: everyone's picture stopped within 0.3 s of the press's `at`, and within 0.1 s of each other. */
async function pauseCheck(p) {
  const { rev } = p.watch.timeline();
  const pressed = await press(p.host, key(' '));
  const t = await until(() => { const x = p.watch.timeline(p.watch.serverNow() + 2000); return x.rev > rev && !x.intent && x; }, 3000);
  await sleep(Math.max(0, toLocal(p.watch, t.at) - Date.now()) + 1000);
  const due = toLocal(p.watch, t.at);
  const stops = await Promise.all(p.all.map((x) => stoppedAt(x, pressed - 2000)));
  const off = stops.map((s) => (s === null ? null : Math.round(s - due)));
  say(`pause: stopped ${off.join(' / ')} ms from its moment`);
  for (const o of off) assert.ok(o !== null && Math.abs(o) <= 300, `stopped ${off} ms from the moment of the pause`);
  assert.ok(Math.max(...off) - Math.min(...off) <= 100, `stopped ${off} ms: more than 0.1 s apart`);
  await onTimeline(p.all, p.watch, 3000, { playing: false });
  await press(p.host, key(' '));
  await until(() => p.watch.timeline().intent, 3000);
  await onTimeline(p.all, p.watch, 5000);
}

/** Seek: everyone plays again within 2 s of the press, and is within 0.1 s of the timeline 5 s after it. */
async function seekCheck(p, length = 300) {
  const { rev } = p.watch.timeline();
  const share = 0.1 + Math.random() * 0.7;
  const target = share * length;
  const pressed = await press(p.host, scrub(share));
  await until(async () => {
    const all = await Promise.all(p.all.map((x) => screenPosition(x).catch(() => null)));
    return all.every((s) => s && s.playing && s.position >= target - 1 && s.position < target + 4);
  }, Math.max(100, 2000 - (Date.now() - pressed))).catch((e) => { throw new Error(`not playing again within 2 s of the seek to ${target.toFixed(1)}: ${e.message}`); });
  const took = Date.now() - pressed;
  const t = p.watch.timeline();
  assert.ok(t.rev > rev && Math.abs(t.position - target) < 1, `the seek went to ${t.position}, not ${target}`);
  await sleep(Math.max(0, pressed + 5000 - Date.now()));
  for (let i = 0; i < 4; i++) {
    const all = await Promise.all(p.all.map((x) => errorOf(x, p.watch)));
    for (const s of all) assert.ok(s && s.playing && Math.abs(s.error) <= 0.1, `${5 + i * 0.3} s after the seek: ${JSON.stringify(all.map((x) => x && +x.error.toFixed(3)))}`);
    await sleep(300);
  }
  say(`seek to ${target.toFixed(1)} s: playing again after ${took} ms`);
}

/** At least 95% of the readings of these pages within 0.1 s of the timeline while it plays, for `ms`. */
async function steady(p, ms, pages = p.all) {
  const { errors } = await measure(pages, p.watch, ms);
  const s = stats(errors);
  say(`against the timeline for ${ms / 1000} s: ${JSON.stringify(s)}`);
  assert.ok(s.n > 0 && s.p95 <= 0.1, `p95 ${s.p95} (n ${s.n})`);
  return s;
}

// ---- Step 1: the scenarios of the plan

scenario('host presses nothing for 30 s: everyone stays on the timeline', 120_000, async () => {
  const p = await playing(five);
  await steady(p, 30_000);
  clean(p.all);
});

scenario('pause: everyone stopped within 0.3 s of its moment and of each other within 0.1 s', 90_000, async () => {
  const p = await playing(five);
  await sleep(2000);
  await pauseCheck(p);
  clean(p.all);
});

scenario('seek: playing again within 2 s, within 0.1 s of the timeline 5 s after', 90_000, async () => {
  const p = await playing(five);
  await sleep(2000);
  await seekCheck(p);
  clean(p.all);
});

scenario('50 random presses 50-800 ms apart: the last one is what happens', 180_000, async () => {
  const p = await playing(five);
  let wanted = true;
  let lastSeek = null;
  const log = [];
  for (let i = 0; i < 50; i++) {
    if (Math.random() < 0.5) {
      await press(p.host, key(' '));
      wanted = !wanted;
      lastSeek = null;
      log.push(wanted ? 'play' : 'pause');
    } else {
      const share = 0.05 + Math.random() * 0.85;
      await press(p.host, scrub(share));
      lastSeek = share * 300;
      log.push(`seek ${lastSeek.toFixed(1)}`);
    }
    await sleep(50 + Math.random() * 750);
  }
  await until(() => p.watch.timeline().intent === wanted && !p.watch.timeline().gathering, 10_000)
    .catch(() => { throw new Error(`after ${log.join(', ')}: the timeline is ${JSON.stringify(p.watch.timeline())}`); });
  const t = p.watch.timeline();
  if (lastSeek !== null) assert.ok(Math.abs(t.position - lastSeek) < 0.5, `last a seek to ${lastSeek}, the timeline is at ${t.position}`);
  assert.equal(await shows(p.host), wanted ? 'playing' : 'paused');
  await onTimeline(p.all, p.watch, 8000, { playing: wanted });
  clean(p.all);
});

scenario('a guest, then the host, in a blackhole for 20 s: seat and role kept, on the timeline 8 s after', 240_000, async (run, rig) => {
  const [hp, gp] = [await startProxy(rig.port), await startProxy(rig.port)];
  R.open.push(hp, gp);
  const p = await playing(five, { hostPage: await page({ origin: hp.origin }), guestPages: [await page({ origin: gp.origin })] });
  const before = await names(p.code);
  for (const [who, proxy] of [['guest', gp], ['host', hp]]) {
    proxy.set({ blackhole: true });
    await sleep(20_000);
    proxy.set({ blackhole: false });
    const took = await onTimeline(p.all, p.watch, 8000).catch((e) => { throw new Error(`${who} back: ${e.message}`); });
    assert.deepEqual(await names(p.code), before, `${who}: seats and roles`);
    say(`${who} back from 20 s in a blackhole: on the timeline after ${took} ms`);
  }
  clean(p.all);
});

scenario('a host refresh keeps the role; on the timeline within 8 s of playing again', 90_000, async () => {
  const p = await playing(five);
  const before = await names(p.code);
  const refreshed = Date.now();
  await p.host.goto(`watch/${p.code}`, `!!${video}`);
  await p.host.waitFor(isPlaying, 15_000);
  const from = await playedAt(p.host);
  const { lastBad, samples } = await forGood(p.host, p.watch, from, 12_000);
  say(`host refresh: on the timeline for good ${lastBad} ms after playing, ${Math.round(from + lastBad - refreshed)} ms after the refresh`);
  assert.ok(lastBad <= 8000, `off until ${lastBad} ms after playing: ${samples.join(' ')}`);
  assert.deepEqual(await names(p.code), before);
  clean(p.all);
});

scenario('the host gone for good: a new host within 30-35 s, and playback never stops', 120_000, async () => {
  const p = await playing(five);
  const f = follow(p.watch);
  const gone = Date.now();
  await R.close(p.host);
  let newHost = null;
  const stood = [];
  let asked = 0;
  while (Date.now() - gone < 40_000) {
    const s = await screenPosition(p.guest).catch(() => null);
    if (!s || !s.playing) stood.push(Date.now() - gone);
    if (newHost === null && Date.now() - asked > 500) {
      asked = Date.now();
      if ((await names(p.code)).includes('Guest*')) newHost = Date.now() - gone;
    }
    await sleep(200);
  }
  const steps = f.stop();
  say(`new host after ${newHost} ms`);
  assert.ok(newHost !== null && newHost >= 30_000 && newHost <= 35_000, `new host after ${newHost} ms`);
  assert.deepEqual(stood, [], 'the guest\'s picture stood still at these ms');
  assert.ok(steps.every((s) => s.playing && s.intent && !s.gathering), `the timeline: ${JSON.stringify(steps)}`);
  clean([p.guest]);
});

scenario('a guest at 60% of the bit rate: it stalls, the room waits at most 10 s per 60 s, the others stay on the timeline', 240_000, async (run, rig) => {
  const gp = await startProxy(rig.port);
  R.open.push(gp);
  gp.set({ kbps: Math.round(FIVE_KBPS * 0.6) });
  const guest = await page({ origin: gp.origin });
  const p = await R.party(five, { hostPage: await page(), guestPages: [guest] });
  await p.host.waitFor(isPlaying, 20_000);
  await onTimeline([p.host], p.watch, 20_000);
  const since = await guest.eval('performance.timeOrigin + performance.now()');
  const f = follow(p.watch);
  const { errors } = await measure([p.host], p.watch, 120_000);
  f.stop();
  const stalls = await waitingSince(guest, since);
  const worst = f.worstWindow(60_000);
  const s = stats(errors);
  say(`60%: ${stalls} stalls of the guest, worst stall waiting ${worst} ms in 60 s, the host ${JSON.stringify(s)}`);
  assert.ok(stalls > 0, 'the guest never stalled: the scenario proved nothing');
  assert.ok(worst <= 10_000, `${worst} ms of stall waiting in 60 s`);
  assert.ok(s.p95 <= 0.1, `the host: ${JSON.stringify(s)}`);
  clean([p.host]);
});

scenario('a guest 100 ms away each way: everyone on the timeline, pauses and seeks as everywhere', 180_000, async (run, rig) => {
  const gp = await startProxy(rig.port);
  R.open.push(gp);
  gp.set({ delayMs: 100 });
  const p = await playing(five, { guestPages: [await page({ origin: gp.origin })] });
  await steady(p, 30_000);
  await pauseCheck(p);
  await seekCheck(p);
  clean(p.all);
});

scenario('a guest whose film stalls for 2 s every 15 s (asserted): the others stay on the timeline, it comes back', 240_000, async (run, rig) => {
  const front = await startFront(rig.port);
  R.open.push(front);
  front.set({ kbps: Math.round(FIVE_KBPS * 1.1) }); // little read ahead, so that holding the film stalls it soon
  const p = await playing(five, { guestPages: [await page({ origin: front.origin })] });
  const f = follow(p.watch);
  const hostErrors = [];
  for (let cycle = 0; cycle < 5; cycle++) {
    const began = Date.now();
    const ahead = await aheadOf(p.guest);
    assert.ok(ahead + 2 <= 25, `the guest has ${ahead.toFixed(1)} s read ahead: no 2 s stall can be made`);
    const since = await p.guest.eval('performance.timeOrigin + performance.now()');
    front.set({ hold: true });
    const { errors } = await measure([p.host], p.watch, (ahead + 2) * 1000);
    hostErrors.push(...errors);
    front.set({ hold: false });
    assert.ok(await waitingSince(p.guest, since) > 0, `cycle ${cycle + 1}: the guest did not stall`);
    const back = await onTimeline([p.guest], p.watch, Math.max(3000, began + 15_000 + (ahead * 1000) - Date.now()))
      .catch((e) => { throw new Error(`cycle ${cycle + 1}: the guest is not back before the next stall: ${e.message}`); });
    say(`cycle ${cycle + 1}: held ${(ahead + 2).toFixed(1)} s, the guest on the timeline ${back} ms after`);
    const rest = began + 15_000 + ahead * 1000 - Date.now();
    if (rest > 0) hostErrors.push(...(await measure([p.host], p.watch, rest)).errors);
  }
  f.stop();
  const s = stats(hostErrors);
  assert.ok(s.p95 <= 0.1, `the host: ${JSON.stringify(s)}`);
  assert.ok(f.worstWindow(60_000) <= 10_000, `${f.worstWindow(60_000)} ms of stall waiting in 60 s`);
  clean(p.all);
});

scenario('a frozen page for 60 s: back in the party and on the timeline 8 s after; the others never stop', 180_000, async () => {
  const p = await playing(five);
  await p.guest.freeze();
  await steady(p, 60_000, [p.host]);
  await p.guest.resume();
  const took = await onTimeline(p.all, p.watch, 8000);
  assert.ok((await names(p.code)).includes('Guest'), 'the seat');
  say(`frozen 60 s: on the timeline ${took} ms after it was resumed`);
  clean(p.all);
});

scenario('a simulated sleep of 45 s (monotonic clock stopped): back and on the timeline 8 s after waking', 180_000, async () => {
  const p = await playing(five, { guestPages: [await page({ init: SLEEPS })] });
  await p.guest.eval('rigSleep(300, 45_000)');
  await sleep(250);
  await p.guest.freeze();
  await steady(p, 45_000, [p.host]);
  await p.guest.resume();
  const took = await onTimeline(p.all, p.watch, 8000, { read: screenAt });
  assert.ok((await names(p.code)).includes('Guest'), 'the seat');
  say(`slept 45 s: on the timeline ${took} ms after waking`);
  clean(p.all);
});

/** A wall clock the test can move: window.rigSkew ms. */
const CLOCK = `;(() => {
  const Real = Date; window.rigSkew = 0;
  class Skewed extends Real { constructor(...a) { a.length ? super(...a) : super(Real.now() + window.rigSkew); } static now() { return Real.now() + window.rigSkew; } }
  window.Date = Skewed;
})();`;

scenario('a guest whose clock is 5 s fast, 5 s slow or 1 h fast from the start: on the timeline, pauses and seeks', 400_000, async () => {
  for (const clockSkewMs of [5000, -5000, 3_600_000]) {
    const p = await playing(five, { guestPages: [await page({ clockSkewMs })] });
    say(`clock ${clockSkewMs} ms:`);
    await steady(p, 15_000);
    await pauseCheck(p);
    await seekCheck(p);
    clean(p.all);
    await R.end(p);
  }
});

scenario('a guest whose wall clock jumps +5 s, -10 s and +1 h while playing: on the timeline after each', 240_000, async () => {
  const p = await playing(five, { guestPages: [await page({ init: CLOCK })] });
  for (const skew of [5000, -5000, 3_600_000]) {
    await p.guest.eval(`window.rigSkew = ${skew}`);
    await sleep(3000);
    say(`wall clock now ${skew} ms off:`);
    await steady(p, 15_000);
  }
  await seekCheck(p);
  clean(p.all);
});

scenario('a duplicated tab: the new one keeps the seat, the old one stops, and nothing goes back and forth', 120_000, async () => {
  const p = await playing(five);
  const before = await names(p.code);
  const store = await p.guest.eval("sessionStorage.getItem('vidlock_party')");
  const tab = await page();
  await tab.goto('api/system-info');
  await tab.eval(`sessionStorage.setItem('vidlock_party', ${JSON.stringify(store)})`);
  await tab.goto(`watch/${p.code}`, `!!${video}`);
  await p.guest.waitFor(says('open in another tab'), 10_000);
  await onTimeline([p.host, tab], p.watch, 8000);
  for (let i = 0; i < 20; i++) {
    assert.equal(await p.guest.eval(`${says('open in another tab')} && !${video}`), true, `the old tab at ${i * 0.5} s`);
    assert.equal(await tab.eval(`!!${video} && !${says('open in another tab')}`), true, `the new tab at ${i * 0.5} s`);
    await sleep(500);
  }
  assert.deepEqual(await names(p.code), before);
  clean([p.host, tab, p.guest]);
});

scenario('a server restart: every page says the party ended, stops, and asks no more', 120_000, async (run, rig) => {
  const p = await playing(five);
  R.open.splice(R.open.indexOf(p.watch), 1);
  await p.watch.close().catch(() => {});
  await rig.restart();
  for (const x of p.all) await x.waitFor(says('This watch party has ended'), 20_000);
  const asked = await Promise.all(p.all.map((x) => x.eval('window.rigResumes || 0')));
  await sleep(1000);
  for (const x of p.all) assert.equal(await x.eval(`!${video} || ${video}.paused`), true, 'stopped');
  await sleep(10_000);
  for (const [i, x] of p.all.entries()) {
    assert.equal(await x.eval(says('This watch party has ended')), true, 'still ended');
    assert.equal(await x.eval('window.rigResumes || 0'), asked[i], 'asked to resume again');
    assert.equal(await x.eval(`!${video} || ${video}.paused`), true, 'still stopped');
  }
  clean(p.all);
});

/** Every page on its own proxy; nobody else in the party (no observer), so that the party really is empty. */
async function alone(rig) {
  const proxies = [await startProxy(rig.port), await startProxy(rig.port)];
  R.open.push(...proxies);
  const p = await R.party(five, { watched: false, hostPage: await page({ origin: proxies[0].origin }), guestPages: [await page({ origin: proxies[1].origin })] });
  for (const x of p.all) await x.waitFor(isPlaying, 20_000);
  await inSync(p.all, 15_000);
  return { p, proxies };
}

scenario('all members offline for 12 s: playing again 8 s after their return, nobody pressed anything', 120_000, async (run, rig) => {
  const { p, proxies } = await alone(rig);
  const from = (await screenPosition(p.host)).position;
  const gone = Date.now();
  for (const x of proxies) x.set({ blackhole: true });
  await sleep(12_000);
  const heard = await p.host.eval('window.rig.timelines.length');
  for (const x of proxies) x.set({ blackhole: false });
  const back = Date.now();
  const took = await inSync(p.all, 8000);
  const s = await screenPosition(p.host);
  const expected = from + (s.at - gone) / 1000;
  say(`12 s offline: in sync again ${Date.now() - back} ms after the return (${took} ms of looking), at ${s.position.toFixed(2)} for ${expected.toFixed(2)}`);
  assert.ok(Math.abs(s.position - expected) < 1, `the party did not play on: at ${s.position}, ${expected} expected`);
  const since = await p.host.eval(`window.rig.timelines.slice(${heard})`);
  assert.ok(since.every((t) => t.intent), `paused meanwhile: ${JSON.stringify(since)}`);
  clean(p.all);
});

scenario('all members offline for 2 min: every seat back, paused, and the host resumes', 300_000, async (run, rig) => {
  const { p, proxies } = await alone(rig);
  const before = await names(p.code);
  for (const x of proxies) x.set({ blackhole: true });
  await sleep(120_000);
  for (const x of proxies) x.set({ blackhole: false });
  await until(async () => JSON.stringify(await names(p.code)) === JSON.stringify(before), 15_000)
    .catch(async () => { throw new Error(`seats: ${await names(p.code)} for ${before}`); });
  for (const x of p.all) await x.waitFor(`!!${video} && ${video}.paused`, 15_000);
  assert.equal(await shows(p.host), 'paused');
  await press(p.host, key(' '));
  const took = await inSync(p.all, 8000);
  say(`2 min offline: all seats back, resumed by the host, in sync ${took} ms after the press`);
  clean(p.all);
});

scenario('a knock approved after 20 s: in, and on the timeline within 8 s of playing', 150_000, async () => {
  const p = await playing(five);
  const late = await page();
  await R.knock(late, p.code, 'Late');
  await p.host.waitFor(says('knocking to join'), 10_000);
  await sleep(20_000);
  await click(p.host, button('Approve'));
  await late.waitFor(`${at(`/watch/${p.code}`)} && ${isPlaying}`, 15_000);
  const from = await playedAt(late);
  const { lastBad, samples } = await forGood(late, p.watch, from, 12_000);
  say(`approved after 20 s: on the timeline for good ${lastBad} ms after playing`);
  assert.ok(lastBad <= 8000, samples.join(' '));
  assert.ok((await names(p.code)).includes('Late'));
  clean([...p.all, late]);
});

scenario('the end of the film with one member\'s file a second shorter: everyone stops, nothing starts again for 20 s', 150_000, async (run, rig) => {
  const front = await startFront(rig.port, { map: { [rig.ids[path.basename(clip)]]: rig.ids[path.basename(short)] } });
  R.open.push(front);
  const p = await playing(clip, { guestPages: [await page({ origin: front.origin })] });
  await press(p.host, scrub(0.75));
  await until(() => { const t = p.watch.timeline(); return t.playing && t.position >= 20; }, 8000);
  await until(() => { const t = p.watch.timeline(); return !t.playing && !t.intent && t.position >= 29.9; }, 20_000);
  const { rev } = p.watch.timeline();
  await sleep(1500);
  const first = await Promise.all(p.all.map((x) => screenPosition(x)));
  for (let i = 0; i < 40; i++) {
    const t = p.watch.timeline();
    assert.ok(!t.playing && !t.intent && t.rev === rev, `the timeline at ${i * 0.5} s: ${JSON.stringify(t)}`);
    const now = await Promise.all(p.all.map((x) => screenPosition(x)));
    now.forEach((s, k) => {
      assert.equal(s.playing, false, `page ${k} plays at ${i * 0.5} s`);
      assert.ok(Math.abs(s.position - first[k].position) < 0.05 && s.position >= 28.5, `page ${k} at ${s.position} (was ${first[k].position})`);
    });
    await sleep(500);
  }
  say(`the end: host at ${first[0].position}, the shorter file at ${first[1].position}`);
  clean(p.all);
});

scenario('four members: on the timeline, pauses and seeks', 240_000, async () => {
  const p = await playing(five, { guests: 3 });
  await steady(p, 30_000);
  await pauseCheck(p);
  await seekCheck(p);
  clean(p.all);
});

scenario('a joiner mid-film: on the timeline within 8 s of playing; nobody else is disturbed', 150_000, async () => {
  const p = await playing(five);
  await sleep(20_000);
  const f = follow(p.watch);
  const late = await page();
  await R.knock(late, p.code, 'Late');
  await p.host.waitFor(says('knocking to join'), 10_000);
  await click(p.host, button('Approve'));
  await late.waitFor(`${at(`/watch/${p.code}`)} && ${isPlaying}`, 15_000);
  const from = await playedAt(late);
  const { lastBad, samples } = await forGood(late, p.watch, from, 12_000);
  say(`a joiner mid-film: on the timeline for good ${lastBad} ms after playing`);
  assert.ok(lastBad <= 8000, samples.join(' '));
  const steps = f.stop();
  assert.ok(steps.every((s) => s.playing && !s.gathering), `the room waited for the joiner: ${JSON.stringify(steps)}`);
  clean([...p.all, late]);
});

scenario('a second party without a reload: nothing left of the first', 240_000, async () => {
  const a = await playing(five);
  const g = a.guest;
  await fill(a.host, 'Say something...', 'only in the first party');
  await a.host.eval(`document.querySelector('input[placeholder="Say something..."]').dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))`);
  await g.waitFor(says('only in the first party'), 5000);
  await g.eval('window.__sameDocument = true');
  await g.eval("window.next.router.push('/movies')");
  await until(async () => !(await names(a.code)).includes('Guest'), 10_000);
  const hostB = await page();
  const code = await R.create(hostB, clip, 'Other');
  await g.eval(`window.next.router.push('/join/${code}')`);
  await g.waitFor(`!!document.querySelector('input[placeholder="Your name"]') || ${says('Waiting for host to start')}`, 10_000);
  if (!(await g.eval(says('Waiting for host to start')))) {
    await fill(g, 'Your name', 'Guest');
    await click(g, button('Join Watch Party'));
  }
  await g.waitFor(says('Waiting for host to start'), 10_000);
  const watch = await observe((await R.rig()).origin, code);
  R.open.unshift(watch);
  await R.start(hostB, code);
  await g.waitFor(`${at(`/watch/${code}`)} && ${isPlaying}`, 15_000);
  await onTimeline([hostB, g], watch, 15_000);
  assert.equal(await g.eval('window.__sameDocument === true'), true, 'the guest was reloaded');
  assert.equal(await g.eval(says('only in the first party')), false, 'chat of the first party');
  assert.deepEqual((await g.eval('(window.rigMembers || []).map((m) => m.name)')).sort(), ['Guest', 'Observer', 'Other']);
  assert.equal((await g.eval('window.rig.timelines.slice(-3)')).every((t) => t.mediaId === watch.timeline().mediaId), true, 'timelines of the first party');
  clean([a.host, g, hostB]);
});

scenario('a guest on the LAN address: on the timeline, seeks as everywhere', 150_000, async (run, rig) => {
  const p = await playing(five, { guestPages: [await page({ origin: rig.lanOrigin })] });
  await steady(p, 20_000);
  await seekCheck(p);
  clean(p.all);
});

scenario('three minutes of 50 fps: within 0.1 s on screen, host and guest against the timeline', 300_000, async () => {
  const p = await playing(five);
  await sleep(5000);
  await steady(p, 180_000);
  clean(p.all);
});

// ---- the real episode (PARTY_REAL_EPISODE)

const needReal = () => assert.ok(real, 'PARTY_REAL_EPISODE must be set for the gate (read only; its name is never printed)');
/** Seconds a page is off the timeline by currentTime (a real film shows no frame number). */
async function realError(x, watch) {
  const sent = Date.now();
  const r = await x.eval(`({ t: ${video}.currentTime, playing: !${video}.paused && !${video}.seeking })`);
  const mid = (sent + Date.now()) / 2;
  return { ...r, error: errorAgainst(watch.timeline(watch.serverNow(mid)), { at: mid, position: r.t }, watch.serverNow) };
}

scenario('a real episode: ten jumps while paused, then play, both within 0.1 s', 600_000, async () => {
  needReal();
  const p = await R.party(real, { hostPage: await page(), guestPages: [await page()] });
  for (const x of p.all) await x.waitFor(isPlaying, 30_000);
  const length = await p.host.eval(`${video}.duration`);
  const rows = [];
  for (let i = 0; i < 10; i++) {
    await press(p.host, key(' '));
    await until(() => !p.watch.timeline().intent, 5000);
    const share = 0.03 + Math.random() * 0.9;
    await press(p.host, scrub(share));
    await until(() => !p.watch.timeline().intent && Math.abs(p.watch.timeline().position - share * length) < 5, 5000);
    await press(p.host, key(' '));
    const pressed = Date.now();
    await until(() => p.watch.timeline().playing, 12_000);
    let good = null;
    while (Date.now() - pressed < 8000) {
      const [h, g] = [await realError(p.host, p.watch), await realError(p.guest, p.watch)];
      const ok = h.playing && g.playing && Math.abs(h.error) <= 0.1 && Math.abs(g.error) <= 0.1;
      if (!ok) good = null; else good ??= Date.now() - pressed;
      await sleep(50);
      if (good !== null && Date.now() - pressed > good + 2500) break;
    }
    const last = [];
    for (let k = 0; k < 10; k++) { const [h, g] = [await realError(p.host, p.watch), await realError(p.guest, p.watch)]; last.push(h.error, g.error); await sleep(100); }
    rows.push(`${Math.round(share * length)} s: in sync after ${good} ms, then ${stats(last).worst}`);
    assert.ok(good !== null && stats(last).worst <= 0.1, rows.at(-1));
  }
  say(`real episode, ${Math.round(length)} s:\n${rows.join('\n')}`);
  clean(p.all);
});

scenario('a real episode: three minutes, host and guest within 0.1 s of the timeline', 360_000, async () => {
  needReal();
  const p = await R.party(real, { hostPage: await page(), guestPages: [await page()] });
  for (const x of p.all) await x.waitFor(isPlaying, 30_000);
  await sleep(5000);
  const errors = [];
  for (const end = Date.now() + 180_000; Date.now() < end; await sleep(250)) {
    const t = p.watch.timeline();
    const all = await Promise.all(p.all.map((x) => realError(x, p.watch)));
    if (t.playing && !t.gathering) for (const s of all) errors.push(s.playing ? s.error : Infinity);
  }
  const s = stats(errors);
  say(`real episode, 3 min by currentTime: ${JSON.stringify(s)}`);
  assert.ok(s.p95 <= 0.1, JSON.stringify(s));
  clean(p.all);
});

// ---- MUST before the gate (controller's additions); the unit side is tests/party/gate-must.test.ts

scenario('MUST: a seek soon after the start does not wait for a hidden member still loading', 120_000, async (run, rig) => {
  const slow = await startFront(rig.port);
  const away = await startFilmCutter(rig.port);
  R.open.push(slow, away);
  slow.set({ kbps: Math.round(FIVE_KBPS * 0.2) }); // ready at a new place only after about 10 s
  away.cut(true); // the hidden one never loads, and stays expected for the 15 s of the start
  const hostPage = await page();
  const p = await R.party(five, { hostPage, guestPages: [await page({ origin: slow.origin }), await page({ origin: away.origin, init: HIDDEN })] });
  const started = Date.now();
  await continueNow(p.host); // the slow guest may still be filling 2 s
  await until(() => p.watch.timeline().playing, 20_000);
  await until(async () => !['loading', undefined].includes(await statusOf(hostPage, 'Guest')), 8000); // loaded: no longer given time
  const { rev } = p.watch.timeline();
  const pressed = await press(p.host, scrub(0.5));
  assert.ok(pressed - started <= 8000, `the seek came ${pressed - started} ms after the start: too late to tell the 5 s from the 15 s`);
  await until(() => p.watch.timeline().rev > rev, 3000);
  await until(() => p.watch.timeline().playing, 12_000).catch(() => {});
  const took = Date.now() - pressed;
  say(`a seek ${pressed - started} ms after the start, with a slow guest and a hidden one still loading: playing again after ${took} ms`);
  assert.ok(p.watch.timeline().playing && took <= 6500, `playing again after ${took} ms: waited past the 5 s of a seek`);
});

scenario('MUST: a stall of someone else marks no member still loading', 150_000, async (run, rig) => {
  const staller = await startFront(rig.port);
  const late = await startFilmCutter(rig.port);
  R.open.push(staller, late);
  staller.set({ kbps: Math.round(FIVE_KBPS * 0.3) }); // stalls soon after it plays
  late.cut(true); // Guest1 still loads, expected for the 15 s of the start
  const hostPage = await page();
  const p = await R.party(five, { hostPage, guestPages: [await page({ origin: staller.origin }), await page({ origin: late.origin })] });
  const started = Date.now();
  const f = follow(p.watch);
  await continueNow(p.host);
  await until(() => p.watch.timeline().playing, 20_000);
  const played = f.steps.findIndex((s) => s.playing);
  await until(() => f.steps.some((s, i) => i > played && s.gathering), 12_000)
    .catch(() => { throw new Error('no stall wait happened: the scenario proved nothing'); });
  await until(() => p.watch.timeline().playing, 10_000);
  say(`the stall wait ended ${Date.now() - started} ms after the start`);
  late.cut(false);
  const seen = new Set();
  for (const end = Date.now() + 20_000; Date.now() < end; await sleep(250)) {
    const s = await statusOf(hostPage, 'Guest1');
    seen.add(s);
    if (s === 'insync') break;
  }
  f.stop();
  assert.ok(!seen.has('catchingUp'), `the member still loading was marked: ${[...seen]}`);
  assert.ok(seen.has('insync'), `never in sync: ${[...seen]}`);
});

// ---- carried from Task 10b: under a load of 9-15 (8 busy processes held in the band), load printed per run

scenario('16 refreshes at load 9-15: each within 0.1 s of the timeline for good by 8 s of playing', 900_000, async () => {
  const band = loadBand();
  try {
    await band.ready();
    const p = await playing(five);
    const rows = [];
    const misses = [];
    for (let i = 0; i < 16; i++) {
      if (i === 8) { await press(p.host, scrub(0.02)); await onTimeline(p.all, p.watch, 15_000); }
      const x = i % 2 ? p.guest : p.host;
      const loadBefore = load();
      const refreshed = Date.now();
      await x.goto(`watch/${p.code}`, `!!${video}`);
      await x.waitFor(isPlaying, 15_000);
      const from = await playedAt(x);
      const { lastBad, samples } = await forGood(x, p.watch, from, 12_000);
      rows.push(`#${i + 1} ${i % 2 ? 'guest' : 'host'}: ${lastBad} ms after playing, ${Math.round(from + lastBad - refreshed)} ms after the refresh, load ${loadBefore}-${load()}`);
      if (lastBad > 8000) misses.push(`${rows.at(-1)}: ${samples.join(' ')}`);
    }
    say(`16 refreshes:\n${rows.join('\n')}`);
    assert.deepEqual(misses, []);
    clean(p.all);
  } finally { await band.close(); }
}, { runs: 1, lagLimit: Infinity });

scenario('8 TV refreshes (no rate change) at load 9-15: within 0.15 s of the timeline for good by 8 s', 600_000, async (run, rig) => {
  const band = loadBand();
  const tv = await launch(rig.origin);
  R.open.push(tv);
  try {
    await band.ready();
    const src = `/api/stream?id=${rig.ids[path.basename(five)]}`;
    const began = Date.now() - 30_000; // the film has played for 30 s
    const rows = [];
    const misses = [];
    for (let i = 0; i < 8; i++) {
      const loadBefore = load();
      await adapterReady(tv); // a new document each time
      const started = Date.now();
      await tv.eval(`(() => {
        rig.start(${JSON.stringify({ src, canChangeRate: false, position: 0 })});
        rig.queue.accept({ rev: 2, mediaId: rig.adapter.mediaId(), playing: true, intent: true, gathering: false, position: 0, at: ${began}, duration: 0, serverTime: rig.serverNow() });
        rig.controller.wake();
        return true;
      })()`);
      let lastBad = 0;
      const samples = [];
      while (Date.now() - started < 12_000) {
        const [s] = await tv.eval('rig.look(1, 0)').catch(() => [null]);
        const t = Date.now() - started;
        samples.push(s ? `${t}:${s.playing ? s.offTimeline.toFixed(3) : '-'}` : `${t}:?`);
        if (!s || !s.playing || !(Math.abs(s.offTimeline) <= 0.15)) lastBad = t;
        await sleep(50);
      }
      rows.push(`#${i + 1}: ${lastBad} ms after the page started the film, load ${loadBefore}-${load()}`);
      if (lastBad > 8000) misses.push(`${rows.at(-1)}: ${samples.join(' ')}`);
    }
    say(`8 TV refreshes:\n${rows.join('\n')}`);
    assert.deepEqual(misses, []);
    assert.deepEqual(tv.errors, []);
  } finally { await band.close(); }
}, { runs: 1, lagLimit: Infinity });

scenario('a lost film found again at load 9-15: within 0.1 s of the timeline for good within 5 s, 6 rounds', 900_000, async (run, rig) => {
  const band = loadBand();
  const front = await startFilmCutter(rig.port);
  R.open.push(front);
  try {
    await band.ready();
    const p = await playing(five, { guestPages: [await page({ origin: front.origin })] });
    const rows = [];
    const misses = [];
    for (const [round, share] of [0.9, 0.5, 0.2, 0.7, 0.35, 0.6].entries()) {
      const loadBefore = load();
      const errors = await p.guest.eval("window.rig.events.filter((e) => e.type === 'error').length");
      front.cut(true);
      await press(p.host, scrub(share));
      await p.guest.waitFor(`window.rig.events.filter((e) => e.type === 'error').length > ${errors + 1}`, 30_000);
      assert.equal(await p.guest.eval(says("can't play this file")), false);
      await until(() => p.watch.timeline().playing, 8000);
      front.cut(false);
      const back = Date.now();
      const { lastBad, samples } = await forGood(p.guest, p.watch, back, 10_000);
      rows.push(`round ${round + 1}: ${lastBad} ms after the film could be had again, load ${loadBefore}-${load()}`);
      if (lastBad > 5000) misses.push(`${rows.at(-1)}: ${samples.join(' ')}`);
    }
    say(`lost film:\n${rows.join('\n')}`);
    assert.deepEqual(misses, []);
    clean(p.all);
  } finally { await band.close(); }
}, { runs: 1, lagLimit: Infinity });
