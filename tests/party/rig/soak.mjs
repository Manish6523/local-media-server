// The soak of the reliability gate (Task 12, step 3): a party of three on a 20-minute clip, left alone for --minutes, with a
// random drop, film stall or host command every 20-60 s, and the host seeking back to 0 before the end.
//
//   node tests/party/rig/soak.mjs --minutes 30 [--clip-seconds 1200] [--seed N]
//
// Pass: 95% of settled samples within 0.1 s of the timeline; no page over 1 s off for longer than 5 s; no page error;
// server memory growth under 50 MB after the first 5 min; no ffmpeg at all; at least one film stall really happened.
// ffmpeg is watched by a logging shim first on the server's PATH (the rig sets FFMPEG_PATH/FFPROBE_PATH to the bare names,
// so they resolve through PATH too): every start is recorded with its arguments. ffprobe is allowed (the server measures
// durations) and listed. Films reach each page at about 1.15x the clip's bit rate, so that little is read ahead and holding
// the film stalls it. Prints every number and exits 0 on a pass, 1 on a failure, 2 on its own time limit. Nothing it starts
// outlives it (reap.mjs).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { makeClip } from './clip.mjs';
import { trackDir } from './reap.mjs';
import { sleep } from './browser.mjs';
import { startProxy } from './proxy.mjs';
import { isPlaying, rigUnder } from './ui.mjs';
import {
  MEMBERS, aheadOf, errorOf, ffmpegShim, follow, key, kbpsOf, load, onTimeline, press, say, scrub, serverProcesses, startFront, stats,
  waitingSince,
} from './gate.mjs';

const args = process.argv.slice(2);
const arg = (name, fallback) => { const i = args.indexOf(`--${name}`); return i >= 0 ? Number(args[i + 1]) : fallback; };
if (args.includes('--help')) {
  console.log('node tests/party/rig/soak.mjs --minutes 30 [--clip-seconds 1200] [--seed N]');
  process.exit(0);
}
const MINUTES = arg('minutes', 30);
const CLIP_SECONDS = arg('clip-seconds', 1200);
let seed = arg('seed', Date.now() % 2 ** 31);
const random = () => { seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0; return seed / 4294967296; };
const between = (a, b) => a + random() * (b - a);

/** Samples count as settled this long after anything was done to the party. */
const SETTLE_MS = 8000;
const MEMORY_FROM_MS = 5 * 60_000;

const limit = setTimeout(() => { say(`soak: over its own time limit of ${MINUTES + 20} min`); process.exit(2); }, (MINUTES + 20) * 60_000);

const cleanups = [];
const failures = [];
const result = {};

try {
  say(`soak: ${MINUTES} min, ${CLIP_SECONDS} s clip, seed ${seed}`);
  const clip = await makeClip({ seconds: CLIP_SECONDS }); // made, or taken from the cache, before the server starts
  const kbps = kbpsOf(clip); // before the shim: the rig's own ffprobe is not the server's
  // Every ffmpeg or ffprobe the server (or its build) starts from here on goes through the shim and is logged.
  const shim = ffmpegShim(trackDir(fs.mkdtempSync(path.join(os.tmpdir(), 'vidlock-rig-ffmpeg-'))));
  Object.assign(process.env, { PATH: `${shim.dir}:${process.env.PATH}`, FFMPEG_PATH: shim.ffmpeg, FFPROBE_PATH: shim.ffprobe });
  const R = rigUnder((fn) => cleanups.push(fn), [clip]);
  const rig = await R.rig();
  const FRONT_KBPS = Math.round(kbps * 1.15);

  // Each member: page -> TCP proxy (drops) -> film front (stalls) -> server.
  const members = [];
  for (const name of ['host', 'guest', 'guest1']) {
    const front = await startFront(rig.port);
    front.set({ kbps: FRONT_KBPS }); // little read ahead, so that a hold stalls the film soon
    const proxy = await startProxy(front.port);
    R.open.push(proxy, front);
    members.push({ name, front, proxy, page: await R.page({ origin: proxy.origin, init: MEMBERS }) });
  }
  const p = await R.party(clip, { hostPage: members[0].page, guestPages: [members[1].page, members[2].page] });
  members.forEach((m) => { m.page = p.all[members.indexOf(m)]; });
  for (const x of p.all) await x.waitFor(isPlaying, 20_000);
  await onTimeline(p.all, p.watch, 20_000);
  const f = follow(p.watch);
  cleanups.push(async () => f.close()); // ends with the soak, whatever happens
  const pgid = rig.pid();

  const began = Date.now();
  const end = began + MINUTES * 60_000;
  let calmFrom = Date.now(); // when the last disturbance ended
  let busyUntil = 0; // a disturbance runs until then
  const settled = [];
  const all = [];
  const offSince = members.map(() => null);
  const longOff = [];
  const memory = [];
  const ffmpeg = [];
  const actions = [];
  const stalls = []; // film holds, and whether the page's video then waited

  /** One disturbance; resolves when it is over. */
  async function disturb() {
    const t = p.watch.timeline();
    const kind = random() < 0.34 ? 'drop' : random() < 0.5 ? 'stall' : 'command';
    const m = members[Math.floor(random() * members.length)];
    const when = Math.round((Date.now() - began) / 1000);
    if (kind === 'drop') {
      m.proxy.dropAll();
      actions.push(`${when}s drop ${m.name}`);
      await sleep(3000);
    } else if (kind === 'stall') {
      const ahead = await aheadOf(m.page).catch(() => 0);
      if (ahead > 25) { m.proxy.dropAll(); actions.push(`${when}s drop ${m.name} (${ahead.toFixed(0)} s read ahead: no stall)`); await sleep(3000); return; }
      const hold = ahead + between(1.5, 4);
      const since = await m.page.eval('performance.timeOrigin + performance.now()').catch(() => Date.now());
      m.front.set({ hold: true });
      await sleep(hold * 1000);
      m.front.set({ hold: false });
      const waited = await waitingSince(m.page, since).catch(() => 0);
      stalls.push({ at: when, member: m.name, hold: +hold.toFixed(1), waited });
      actions.push(`${when}s stall ${m.name} for ${hold.toFixed(1)} s (${ahead.toFixed(1)} s read ahead): ${waited ? 'it stalled' : 'NO stall'}`);
      await sleep(1000);
    } else if (!t.intent) {
      await press(p.host, key(' '));
      actions.push(`${when}s play`);
    } else if (random() < 0.4) {
      await press(p.host, key(' '));
      actions.push(`${when}s pause`);
      await sleep(between(2000, 8000));
      await press(p.host, key(' '));
      actions.push('play');
    } else {
      const share = between(0.02, 0.9);
      await press(p.host, scrub(share));
      actions.push(`${when}s seek ${(share * CLIP_SECONDS).toFixed(0)}`);
    }
  }

  let next = Date.now() + between(20_000, 60_000);
  let running = null;
  let lastSampleRev = p.watch.timeline().rev;
  let revChangedAt = Date.now();
  while (Date.now() < end) {
    const now = Date.now();
    const t = p.watch.timeline();
    if (t.rev !== lastSampleRev) { lastSampleRev = t.rev; revChangedAt = now; }
    // Back to 0 before the end, as a host would.
    if (!running && t.playing && t.duration > 0 && t.position > t.duration - 60) {
      running = press(p.host, scrub(0)).then(() => { actions.push(`${Math.round((Date.now() - began) / 1000)}s seek 0 (the end was near)`); }, (e) => { failures.push(`seek to 0: ${e.message}`); });
      busyUntil = Infinity;
      running.finally(() => { running = null; busyUntil = 0; calmFrom = Date.now(); });
    }
    if (!running && now >= next) {
      busyUntil = Infinity;
      running = disturb().catch((e) => { failures.push(`disturbance: ${e.message}`); });
      running.finally(() => { running = null; busyUntil = 0; calmFrom = Date.now(); next = Date.now() + between(20_000, 60_000); });
    }
    const readings = await Promise.all(members.map((m) => errorOf(m.page, p.watch)));
    const calm = busyUntil === 0 && now - calmFrom >= SETTLE_MS && now - revChangedAt >= SETTLE_MS && t.playing && !t.gathering;
    readings.forEach((s, i) => {
      const off = s && (s.playing || !t.playing) ? Math.abs(s.error) : (t.playing && !t.gathering ? Infinity : 0);
      all.push(off);
      if (calm) settled.push(off);
      if (off > 1) {
        offSince[i] ??= now;
        if (now - offSince[i] > 5000 && !longOff.some((x) => x.member === members[i].name && x.from === offSince[i])) longOff.push({ member: members[i].name, from: Math.round((offSince[i] - began) / 1000) });
      } else offSince[i] = null;
    });
    if (memory.length === 0 || now - memory.at(-1).at >= 10_000) {
      const s = serverProcesses(pgid);
      memory.push({ at: now, mb: s.mb });
      if (s.ffmpeg.length) ffmpeg.push(`${Math.round((now - began) / 1000)}s ${s.ffmpeg.join(',')}`);
    }
    await sleep(250);
  }
  if (running) await running;
  f.stop();

  const sSettled = stats(settled);
  const within = settled.filter((x) => x <= 0.1).length / Math.max(1, settled.length);
  const base = memory.find((m) => m.at - began >= MEMORY_FROM_MS);
  const growth = base ? Math.max(...memory.filter((m) => m.at >= base.at).map((m) => m.mb)) - base.mb : null;
  const pageErrors = p.all.flatMap((x, i) => x.errors.map((e) => `${members[i].name}: ${e}`));
  const started = shim.read();
  const ffmpegStarts = started.filter((x) => x.tool === 'ffmpeg');
  const ffprobeStarts = started.filter((x) => x.tool === 'ffprobe');
  const stalled = stalls.filter((x) => x.waited > 0).length;
  say(`soak ffprobe starts (allowed): ${ffprobeStarts.length}${ffprobeStarts.map((x) => `\n  ${x.args}`).join('')}`);
  say(`soak ffmpeg starts: ${ffmpegStarts.length}${ffmpegStarts.map((x) => `\n  ${x.args}`).join('')}`);
  Object.assign(result, {
    minutes: MINUTES, seed, load: load(), samples: all.length, settled: sSettled, withinShare: +within.toFixed(4),
    longOff, pageErrors, memoryBaseMb: base && +base.mb.toFixed(1), memoryGrowthMb: growth && +growth.toFixed(1), ffmpeg,
    stallWaitWorst60s: f.worstWindow(60_000), actions: actions.length, kbps: Math.round(kbps), frontKbps: FRONT_KBPS,
    stalls: { held: stalls.length, stalled }, ffmpegStarts: ffmpegStarts.length, ffprobeStarts: ffprobeStarts.length,
  });
  say(`soak actions:\n${actions.join('\n')}`);
  if (within < 0.95) failures.push(`${(within * 100).toFixed(1)}% of settled samples within 0.1 s`);
  if (longOff.length) failures.push(`over 1 s off for longer than 5 s: ${JSON.stringify(longOff)}`);
  if (pageErrors.length) failures.push(`page errors: ${pageErrors.join(' | ')}`);
  if (growth === null) failures.push('not run long enough to judge memory (5 min)');
  else if (growth >= 50) failures.push(`server memory grew ${growth.toFixed(1)} MB after 5 min`);
  if (ffmpeg.length) failures.push(`ffmpeg ran in the server's process group: ${ffmpeg.join(' ')}`);
  if (ffmpegStarts.length) failures.push(`ffmpeg was started ${ffmpegStarts.length} times: ${ffmpegStarts.map((x) => x.args).join(' | ')}`);
  if (!stalled) failures.push(`no film stall happened in the soak (${stalls.length} holds): it proved nothing about stalls`);
} catch (e) {
  failures.push(`soak broke: ${e.stack || e.message}`);
} finally {
  for (const fn of cleanups.reverse()) await fn().catch(() => {});
}
clearTimeout(limit);
say(`soak result: ${JSON.stringify(result)}`);
say(failures.length ? `soak FAILED:\n${failures.join('\n')}` : 'soak passed');
process.exit(failures.length ? 1 : 0);
