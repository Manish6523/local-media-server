// Measures today's watch party (before any of this work) with two real browsers, one run per row of
// section 3 of the design spec (it needs the old party, so a checkout from before the switch), and writes docs/superpowers/plans/watch-party-baseline.md.
//   node tests/party/rig/baseline.mjs [--runs 3] [--rows 1,2,...] [--out file]
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { io } from 'socket.io-client';
import { makeClip } from './clip.mjs';
import { startRigServer, ROOT } from './server.mjs';
import { launch, sleep } from './browser.mjs';
import { screenPosition, gap } from './measure.mjs';

const arg = (name, fallback) => { const i = process.argv.indexOf(`--${name}`); return i > 0 ? process.argv[i + 1] : fallback; };
const RUNS = Number(arg('runs', 3));
const ONLY = arg('rows', '') ? arg('rows').split(',').map(Number) : null;
const OUT = arg('out', path.join(ROOT, 'docs/superpowers/plans/watch-party-baseline.md'));
const r1 = (x) => (x === null || x === undefined || Number.isNaN(x) ? 'n/a' : Number(x.toFixed(2)));

/** Records media events with a clock that is not skewed, so a skewed guest can still be timed. */
const EVENTS = `(() => {
  const log = window.__ev = [];
  for (const type of ['play', 'pause', 'seeking', 'seeked', 'waiting'])
    document.addEventListener(type, (e) => log.push({ type, at: performance.timeOrigin + performance.now(), position: e.target.currentTime }), true);
})();`;

const pages = [];
const sockets = [];
async function openWatch(rig, { code, mediaId, name, host, skewMs = 0, via = `watch/${code}` }) {
  const page = await launch(rig.origin, { init: EVENTS, clockSkewMs: skewMs });
  pages.push(page);
  await page.goto('api/system-info');
  await page.eval(`sessionStorage.setItem('wp_name', ${JSON.stringify(name)});
    sessionStorage.setItem('wp_isHost', ${JSON.stringify(String(host))});
    sessionStorage.setItem('wp_roomCode', ${JSON.stringify(code)});
    sessionStorage.setItem('wp_mediaId', ${JSON.stringify(String(mediaId))}); true`);
  await page.goto(via, via.startsWith('watch') ? "!!document.querySelector('video')" : 'true');
  return page;
}

async function createRoom(rig, mediaId) {
  const socket = io(rig.origin, { transports: ['websocket'] });
  sockets.push(socket);
  await new Promise((resolve) => socket.once('connect', resolve));
  const reply = await new Promise((resolve) => socket.emit('create-room', { mediaId, hostName: 'Host' }, resolve));
  return { socket, code: reply.roomCode, members: () => new Promise((resolve) => socket.emit('get-room-info', { roomCode: reply.roomCode }, (r) => resolve(r.members))) };
}

const video = (page) => page.eval(`(() => { const v = document.querySelector('video'); return v ? { paused: v.paused, t: +v.currentTime.toFixed(2), readyState: v.readyState } : null; })()`);
const events = (page) => page.eval('window.__ev');
const read = async (page) => { try { return await screenPosition(page); } catch { return null; } };
async function both(host, guest) {
  const [h, g] = [await read(host), await read(guest)];
  return { host: h, guest: g, gap: h && g ? gap(h, g) : null };
}
const brief = (s) => (s ? `${r1(s.position)} s ${s.playing ? 'playing' : 'paused'}` : 'no picture');

/** Opens a room with a host and a guest, both through /watch/CODE. */
async function pair(rig, mediaId, { guestSkewMs = 0 } = {}) {
  const room = await createRoom(rig, mediaId);
  const host = await openWatch(rig, { code: room.code, mediaId, name: 'Host', host: true });
  const guest = await openWatch(rig, { code: room.code, mediaId, name: 'Guest', host: false, skewMs: guestSkewMs });
  await sleep(2500);
  return { room, host, guest };
}

const ROWS = [
  {
    n: 1, finding: 'Host presses nothing: guest runs separately', spec: '3.3 s apart, 1 of 3 runs',
    async run(rig, id) {
      const { host, guest } = await pair(rig, id);
      await sleep(12000);
      const s = await both(host, guest);
      const separate = (s.host && s.guest) && (s.host.playing !== s.guest.playing || Math.abs(s.gap) > 1);
      return { reproduced: separate, detail: `host ${brief(s.host)}; guest ${brief(s.guest)}; gap ${r1(s.gap)} s` };
    },
  },
  {
    n: 2, finding: 'Host stuck at 0 until a skip', spec: '2 of 3 runs',
    async run(rig, id) {
      const { host, guest } = await pair(rig, id);
      await sleep(3000);
      const before = await both(host, guest);
      await host.key(' ');
      await sleep(3500);
      const afterSpace = await both(host, guest);
      await host.key('ArrowRight');
      await sleep(4500);
      const afterSkip = await both(host, guest);
      const stuck = !!(afterSpace.host && !afterSpace.host.playing && afterSpace.host.position < 1.5);
      return { reproduced: stuck && !!(afterSkip.host && afterSkip.host.playing),
        detail: `before: host ${brief(before.host)}; 3.5 s after Space: host ${brief(afterSpace.host)}, guest ${brief(afterSpace.guest)}; 4.5 s after skip: host ${brief(afterSkip.host)}, guest ${brief(afterSkip.guest)}` };
    },
  },
  {
    n: 3, finding: 'Skip while paused resumes', spec: '3 of 3 runs',
    async run(rig, id) {
      const { host, guest } = await pair(rig, id);
      await host.key('ArrowRight');
      await sleep(4500);
      const playing = await both(host, guest);
      await host.key(' ');
      await sleep(3000);
      const paused = await both(host, guest);
      await host.key('ArrowRight');
      await sleep(4500);
      const skipped = await both(host, guest);
      const wasPaused = !!(paused.host && paused.guest && !paused.host.playing && !paused.guest.playing);
      const resumed = !!(skipped.host && skipped.host.playing) || !!(skipped.guest && skipped.guest.playing);
      return { reproduced: wasPaused && resumed, valid: wasPaused,
        detail: `playing: host ${brief(playing.host)}; paused: host ${brief(paused.host)}, guest ${brief(paused.guest)}; after skip: host ${brief(skipped.host)}, guest ${brief(skipped.guest)}` };
    },
  },
  {
    n: 4, finding: 'Second press within 0.3 s ignored', spec: '3 of 3 runs',
    async run(rig, id) {
      const { host, guest } = await pair(rig, id);
      await host.key('ArrowRight');
      await sleep(5000);
      const start = await read(host);
      const pressedAt = Date.now();
      await host.key('ArrowRight');
      await sleep(250);
      await host.key('ArrowRight');
      await sleep(5000);
      const end = await read(host);
      const g = await both(host, guest);
      // Movie time advanced beyond what playing alone explains: 10 s per press that counted.
      const elapsed = (end.at - start.at) / 1000;
      const jumped = end.position - start.position;
      const presses = Math.round((jumped - elapsed + 1.5) / 10);
      return { reproduced: presses < 2, detail: `host moved ${r1(jumped)} s in ${r1(elapsed)} s of real time, about ${presses} press(es) counted of 2; guest gap ${r1(g.gap)} s`, pressedAt };
    },
  },
  {
    n: 5, finding: 'Guest clock 5 s slow, entering through the lobby', spec: 'pause ran 5.3 s late',
    async run(rig, id) {
      const room = await createRoom(rig, id);
      const guest = await openWatch(rig, { code: room.code, mediaId: id, name: 'Guest', host: false, skewMs: -5000, via: `join/${room.code}` });
      await guest.waitFor("location.pathname.indexOf('/join/') === 0 && document.body.innerText.indexOf('Waiting for host') !== -1", 20000);
      room.socket.emit('party-started', { roomCode: room.code });   // the creator is still the host here
      await guest.waitFor("location.pathname.indexOf('/watch/') === 0 && !!document.querySelector('video')", 20000);
      const host = await openWatch(rig, { code: room.code, mediaId: id, name: 'Host', host: true });
      await sleep(2500);
      await host.key('ArrowRight');
      await sleep(5000);
      // Make sure everything is playing (a skip does not always start it), then pause.
      if ((await video(host))?.paused) { await host.key(' '); await sleep(9000); }
      const playingNow = [await video(host), await video(guest)];
      const mark = (page) => page.eval('window.__ev.length');
      const [hn, gn] = [await mark(host), await mark(guest)];
      const pressedAt = Date.now();
      await host.key(' ');
      await sleep(8500);
      const firstPause = async (page, from) => (await events(page)).slice(from).find((e) => e.type === 'pause');
      const [hp, gp] = [await firstPause(host, hn), await firstPause(guest, gn)];
      const hostDelay = hp ? (hp.at - pressedAt) / 1000 : null;
      const guestDelay = gp ? (gp.at - pressedAt) / 1000 : null;
      if (process.env.BASELINE_DEBUG) console.log('host events', JSON.stringify((await events(host)).slice(hn).map((e) => [e.type, Math.round(e.at - pressedAt)])), 'guest events', JSON.stringify((await events(guest)).slice(gn).map((e) => [e.type, Math.round(e.at - pressedAt)])));
      return { reproduced: guestDelay !== null && guestDelay - (hostDelay ?? 0) > 4,
        valid: playingNow.every((v) => v && !v.paused),
        detail: `host paused ${r1(hostDelay)} s after the press, guest ${r1(guestDelay)} s after (guest clock -5 s)` };
    },
  },
  {
    n: 6, finding: 'Host refresh loses host role', spec: 'always (by reading the server)',
    async run(rig, id) {
      const { room, host, guest } = await pair(rig, id);
      await host.key('ArrowRight');
      await sleep(4000);
      const before = await room.members();
      await host.cdp('Page.reload');
      await host.waitFor("document.readyState === 'complete' && !!document.querySelector('video')", 30000);
      await sleep(4000);
      const after = await room.members();
      const stored = await host.eval("sessionStorage.getItem('wp_isHost')");
      const isHost = (members, name) => members.find((m) => m.name === name)?.isHost;
      return { reproduced: before.find((m) => m.name === 'Host')?.isHost === true && !isHost(after, 'Host'),
        detail: `before: Host.isHost=${isHost(before, 'Host')}; after refresh: Host.isHost=${isHost(after, 'Host')}, Guest.isHost=${isHost(after, 'Guest')}, members ${after.map((m) => m.name).join('/')}; host tab sessionStorage wp_isHost=${stored}` };
    },
  },
  {
    n: 7, finding: 'HLS host, direct-play guest', spec: 'about 2 s apart, single run',
    async run(rig, id) {
      const { host, guest } = await pair(rig, id);
      await host.eval(`document.querySelector('button[title^="Stream Engine"]').click(); true`);
      await sleep(300);
      await host.eval(`[...document.querySelectorAll('button')].find((b) => b.textContent.includes('Direct Stream (HLS)')).click(); true`);
      await sleep(4000);
      await host.key('ArrowRight');
      await sleep(9000);
      const s = await both(host, guest);
      const hls = await host.eval("performance.getEntriesByType('resource').some((e) => e.name.includes('/api/hls/'))");
      return { reproduced: hls && s.gap !== null && Math.abs(s.gap) > 1, valid: hls,
        detail: `host on HLS=${hls}: host ${brief(s.host)}; guest ${brief(s.guest)}; gap ${r1(s.gap)} s` };
    },
  },
];

async function main() {
  const clip = await makeClip({ seconds: 120 });
  const rig = await startRigServer({ clips: [clip] });
  const id = rig.ids[path.basename(clip)];
  const results = [];
  try {
    for (const row of ROWS.filter((r) => !ONLY || ONLY.includes(r.n))) {
      for (let run = 1; run <= RUNS; run++) {
        const load = os.loadavg()[0];
        rig.cpuLag();
        let result;
        try { result = await row.run(rig, id); } catch (e) { result = { reproduced: false, valid: false, detail: `run failed: ${e.message.split('\n')[0]}` }; }
        const cpuLag = rig.cpuLag();
        results.push({ n: row.n, run, load: Number(load.toFixed(1)), cpuLag, ...result });
        console.log(`row ${row.n} run ${run}: ${result.reproduced ? 'REPRODUCED' : 'not reproduced'} | ${result.detail} | load ${load.toFixed(1)} cpuLag ${cpuLag} ms`);
        await Promise.all(pages.splice(0).map((p) => p.close().catch(() => {})));
        for (const s of sockets.splice(0)) s.close();
      }
    }
  } finally {
    await Promise.all(pages.splice(0).map((p) => p.close().catch(() => {})));
    for (const s of sockets.splice(0)) s.close();
    await rig.close();
  }
  if (!ONLY) fs.writeFileSync(OUT, markdown(results));
  fs.writeFileSync(path.join(os.tmpdir(), 'party-baseline.json'), JSON.stringify(results, null, 1));
  return results;
}

function markdown(results) {
  const lines = [
    '# Watch party baseline',
    '',
    `Today's code (${new Date().toISOString().slice(0, 10)}), unchanged, driven through its own UI by two real headless Chromes against`,
    'the production server built in `.rig/app`, a 120 s counter clip (see `tests/party/rig/`). Generated by',
    '`node tests/party/rig/baseline.mjs`; positions are read from the picture, not from the app.',
    '',
    `Machine: ${os.cpus().length} cores. "load" is the 1-minute load average when a run started, "cpuLag" the worst event-loop`,
    'delay of the rig process during it (ms). Both are high on a busy machine, so patterns matter more than exact numbers.',
    '',
    '| # | Finding in spec | Spec evidence | Reproduced here |',
    '|---|---|---|---|',
  ];
  const rows = [...new Set(results.map((r) => r.n))];
  for (const n of rows) {
    const row = ROWS.find((r) => r.n === n);
    const mine = results.filter((r) => r.n === n);
    const hits = mine.filter((r) => r.reproduced).length;
    lines.push(`| ${n} | ${row.finding} | ${row.spec} | ${hits} of ${mine.length} |`);
  }
  for (const n of rows) {
    const row = ROWS.find((r) => r.n === n);
    lines.push('', `## ${n}. ${row.finding}`, '', `Spec: ${row.spec}.`, '', '| run | reproduced | load | cpuLag | observed |', '|---|---|---|---|---|');
    for (const r of results.filter((x) => x.n === n)) lines.push(`| ${r.run} | ${r.reproduced ? 'yes' : 'no'}${r.valid === false ? ' (setup failed)' : ''} | ${r.load} | ${r.cpuLag} ms | ${r.detail.replaceAll('|', '/')} |`);
  }
  lines.push('');
  return lines.join('\n');
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().then(() => process.exit(0), (e) => { console.error(e); process.exit(1); });
}
