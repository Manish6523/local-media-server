import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Durations } from '../../lib/party/durations';
import { probedDurations } from '../../lib/party/server';
import { Limit } from '../../lib/party/limits';
import { FFPROBE } from '../../lib/ffmpeg';

const settled = () => new Promise((r) => setImmediate(r));

function fake() {
  const w = {
    now: 0, probes: [] as string[], size: 100, mtimeMs: 5, seconds: 90 as number | Error, file: '/film.mkv' as string | null | Error,
  };
  const d = new Durations({
    now: () => w.now,
    fileOf: () => { if (w.file instanceof Error) throw w.file; return w.file; },
    stat: async () => ({ size: w.size, mtimeMs: w.mtimeMs }),
    probe: async (file) => { w.probes.push(file); if (w.seconds instanceof Error) throw w.seconds; return w.seconds; },
  });
  return { w, d };
}

test('0 until known, then known, measured once', async () => {
  const { w, d } = fake();
  assert.equal(d.get(1), 0);
  assert.equal(d.get(1), 0);
  await settled();
  for (w.now = 0; w.now < 60_000; w.now += 250) assert.equal(d.get(1), 90);
  assert.deepEqual(w.probes, ['/film.mkv']);
});

test('two titles of the same file share one measurement, and it is kept for later parties', async () => {
  const { w, d } = fake();
  d.get(1);
  d.get(2);
  await settled();
  assert.deepEqual([d.get(1), d.get(2)], [90, 90]);
  w.now = 3_600_000;
  d.get(1);
  await settled();
  assert.equal(d.get(1), 90);
  assert.equal(w.probes.length, 1);
});

test('a file replaced between parties is measured again, and the old duration is not used meanwhile', async () => {
  for (const change of [{ size: 101 }, { mtimeMs: 6 }]) {
    const { w, d } = fake();
    d.get(1);
    await settled();
    assert.equal(d.get(1), 90);
    Object.assign(w, change, { seconds: 50 });
    w.now = 20_000;
    assert.equal(d.get(1), 0);
    await settled();
    assert.equal(d.get(1), 50);
    assert.equal(w.probes.length, 2);
  }
});

test('failures stay 0, are retried once after 5 s, and never throw', async () => {
  for (const fail of [{ seconds: new Error('ffprobe') }, { seconds: NaN }, { seconds: 0 }, { seconds: -1 }, { file: null }, { file: new Error('db') }]) {
    const { w, d } = fake();
    let asked = 0;
    const real = (d as unknown as { deps: { fileOf(id: number): string | null } }).deps;
    const { fileOf } = real;
    real.fileOf = (id) => { asked++; return fileOf(id); };
    Object.assign(w, fail);
    for (w.now = 0; w.now < 4900; w.now += 100) { assert.equal(d.get(1), 0); await settled(); }
    assert.equal(asked, 1);
    for (; w.now < 60_000; w.now += 100) { assert.equal(d.get(1), 0); await settled(); }
    assert.equal(asked, 2);
  }
});

test('a retry that works is used', async () => {
  const { w, d } = fake();
  w.seconds = new Error('busy');
  d.get(1);
  await settled();
  w.seconds = 90;
  w.now = 5000;
  d.get(1);
  await settled();
  assert.equal(d.get(1), 90);
});

test('the real ffprobe: a 2 s file whose name looks like an option, and one that is no film', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vidlock-durations-'));
  const wav = Buffer.alloc(44 + 16_000);
  wav.write('RIFF'); wav.writeUInt32LE(36 + 16_000, 4); wav.write('WAVEfmt ', 8); wav.writeUInt32LE(16, 16); wav.writeUInt16LE(1, 20);
  wav.writeUInt16LE(1, 22); wav.writeUInt32LE(8000, 24); wav.writeUInt32LE(8000, 28); wav.writeUInt16LE(1, 32); wav.writeUInt16LE(8, 34);
  wav.write('data', 36); wav.writeUInt32LE(16_000, 40);
  const files = [path.join(dir, '-v "$(x)".wav'), path.join(dir, 'b.mkv'), path.join(dir, 'missing.mkv')];
  fs.writeFileSync(files[0], wav);
  fs.writeFileSync(files[1], Buffer.alloc(5000));
  const d = probedDurations({ ffprobe: FFPROBE, fileOf: (id) => files[id] });
  try {
    for (const id of [0, 1, 2]) assert.equal(d.durationOf(id), 0);
    for (let i = 0; i < 200 && !d.durationOf(0); i++) await new Promise((r) => setTimeout(r, 20));
    assert.ok(Math.abs(d.durationOf(0) - 2) < 0.01);
    assert.deepEqual([d.durationOf(1), d.durationOf(2)], [0, 0]);
  } finally {
    d.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a missing ffprobe is a failure like any other', async () => {
  const d = probedDurations({ ffprobe: '/nowhere/ffprobe', fileOf: () => __filename });
  assert.equal(d.durationOf(1), 0);
  await new Promise((r) => setTimeout(r, 100));
  assert.equal(d.durationOf(1), 0);
});

test('a limit: so many in any window, per key, and what is refused does not count', () => {
  let now = 0;
  const l = new Limit(2, 1000, () => now);
  assert.deepEqual([l.take('a'), l.take('a'), l.take('a'), l.take('b')], [true, true, false, true]);
  now = 999;
  assert.equal(l.take('a'), false);
  now = 1000;
  assert.deepEqual([l.take('a'), l.take('a'), l.take('a')], [true, true, false]);
  now = 5000;
  l.take('c');
  assert.deepEqual([...(l as unknown as { taken: Map<string, number[]> }).taken.keys()], ['c']);
});
