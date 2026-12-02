// The gate's own helpers, with fake pages, timelines and clocks: a helper that cannot measure must fail, not pass.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { ffmpegShim, forGood, gate, measure, nap, trials } from './gate.mjs';

/** A timeline at 10 s playing since `t0`, on a server clock equal to ours. */
const watchAt = (t0, o = {}) => ({
  timeline: () => ({ rev: 1, playing: true, gathering: false, intent: true, position: 10, at: t0, duration: 0, ...o }),
  serverNow: (ms = Date.now()) => ms,
});
/** A page read as `fn(now)` returns: on the timeline by default. */
const reader = (t0, fn = () => ({})) => async () => {
  const now = Date.now();
  const r = fn(now);
  if (r === null) throw new Error('unreadable');
  return { at: now, position: 10 + (now - t0) / 1000, playing: true, rate: 1, ...r };
};

test('forGood: on the timeline all along is 0; off until a moment is that moment', async () => {
  const t0 = Date.now();
  assert.equal((await forGood({}, watchAt(t0), t0, 600, { read: reader(t0) })).lastBad, 0);
  const off = await forGood({}, watchAt(t0), Date.now(), 800, { read: reader(t0, (now) => (now - t0 < 300 ? { position: 0 } : {})) });
  assert.ok(off.lastBad >= 200 && off.lastBad < 500, `${off.lastBad}`);
});

test('forGood: without a moment to count from, or one long past, it fails instead of passing', async () => {
  const t0 = Date.now();
  for (const from of [0, undefined, NaN, Date.now() - 60_000, Date.now() + 5000]) {
    await assert.rejects(forGood({}, watchAt(t0), from, 600, { read: reader(t0) }), /forGood: no moment to count from/, String(from));
  }
});

test('forGood: too few readings in its window fail (at least one per 250 ms)', async () => {
  const t0 = Date.now();
  const slow = async () => { await nap(400); return reader(t0)(); };
  await assert.rejects(forGood({}, watchAt(t0), Date.now(), 1200, { read: slow }), /forGood: only \d+ readings/);
});

test('measure: an unreadable page while the timeline plays counts as off, not as nothing', async () => {
  const t0 = Date.now();
  const { errors } = await measure([{}], watchAt(t0), 600, { every: 50, read: reader(t0, () => null) });
  assert.ok(errors.length > 0 && errors.every((e) => e === Infinity), JSON.stringify(errors));
  const paused = await measure([{}], watchAt(t0, { playing: false }), 300, { every: 50, read: reader(t0, () => null) });
  assert.deepEqual(paused.errors, [], 'nothing is judged while paused');
});

test('gate: 5 valid runs; lag over 100 ms is discarded and repeated; a valid failure fails; more than half discarded fails', async () => {
  const lags = (list) => { let i = 0; return () => list[i++] ?? 0; };
  // cpuLag is asked before (reset) and after each run.
  let runs = 0;
  await gate('ok', async () => { runs++; }, { runs: 5, cpuLag: lags([0, 5, 0, 200, 0, 5, 0, 5, 0, 5, 0, 5]) });
  assert.equal(runs, 6, 'one discarded and repeated');
  await assert.rejects(gate('fails', async (run) => { if (run === 2) throw new Error('boom'); }, { runs: 5, cpuLag: () => 0 }), /valid run 2.*boom/);
  let n = 0;
  await gate('discarded failure', async () => { n++; if (n === 1) throw new Error('lagged'); }, { runs: 2, cpuLag: lags([0, 500]) });
  await assert.rejects(gate('all lag', async () => {}, { runs: 2, cpuLag: () => 500 }), /discarded/);
  await assert.rejects(gate('most lag', async () => {}, { runs: 2, cpuLag: lags([0, 500, 0, 500, 0, 5, 0, 500, 0, 5]) }), /more than half/);
});

test('gate: a run over its limit is stopped, its work cancelled, and only then cleaned up', async () => {
  const order = [];
  let laps = 0;
  await assert.rejects(gate('slow', async () => {
    try { for (;;) { await nap(20); laps++; } } finally { order.push('run ended'); }
  }, { runs: 1, perRun: 150, cpuLag: () => 0, after: async () => { order.push('cleaned'); } }), /over its limit of 150 ms/);
  const at = laps;
  await nap(100);
  assert.equal(laps, at, 'the run goes on after its limit');
  assert.deepEqual(order, ['run ended', 'cleaned']);
  await nap(10); // outside a run nap is a plain wait
});

test('trials: a trial with any load reading outside the band is discarded, printed and replaced, up to a cap', async () => {
  const seq = [10, 10, 10, 16, 10, 10, 10, 10, 10, 10, 10, 10];
  let i = 0;
  const loadNow = () => seq[Math.min(i++, seq.length - 1)];
  const kept = await trials(3, async (k) => { await nap(30); return k; }, { low: 9, high: 15, every: 10, loadNow });
  assert.equal(kept.length, 3);
  assert.ok(kept.discarded >= 1, `${kept.discarded}`);
  await assert.rejects(trials(2, async () => nap(20), { low: 9, high: 15, every: 5, cap: 2, loadNow: () => 20 }), /trials: 3 discarded/);
});

test('ffmpegShim: every ffmpeg and ffprobe started through PATH is logged with its arguments, and still runs', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vidlock-rig-shim-'));
  try {
    const shim = ffmpegShim(dir);
    const env = { ...process.env, PATH: `${shim.dir}:${process.env.PATH}` };
    assert.match(execFileSync('ffmpeg', ['-version'], { env, encoding: 'utf8' }), /ffmpeg version/);
    execFileSync('ffprobe', ['-version'], { env });
    const lines = shim.read();
    assert.deepEqual(lines.map((l) => [l.tool, l.args]), [['ffmpeg', '-version'], ['ffprobe', '-version']]);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
