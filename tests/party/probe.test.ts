// Probing a file once (by path, size and mtime), off the event loop, and the single-row media lookup.
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { FFMPEG } from '../../lib/ffmpeg';
import { clearProbeCache, codecString, keyframeBefore, probe, setProbeExecFile, type ProbeResult } from '../../lib/media/probe';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vidlock-probe-'));
// A name that looks like an option, as a file in the library may.
const clip = path.join(dir, "-clip 'a'.mkv");
const FPS = 25;
const GOP = 2; // seconds

before(() => {
  const srt = path.join(dir, 'sub.srt');
  fs.writeFileSync(srt, '1\n00:00:01,000 --> 00:00:03,000\nHello\n\n2\n00:00:05,000 --> 00:00:07,000\nWorld\n');
  execFileSync(FFMPEG, [
    '-y', '-v', 'error',
    '-f', 'lavfi', '-i', `testsrc=size=320x240:rate=${FPS}`,
    '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000',
    '-f', 'lavfi', '-i', 'sine=frequency=880:sample_rate=48000',
    '-i', srt,
    '-map', '0', '-map', '1', '-map', '2', '-map', '3', '-t', '10',
    '-c:v', 'libx264', '-preset', 'veryfast', '-profile:v', 'high', '-pix_fmt', 'yuv420p',
    '-g', String(FPS * GOP), '-keyint_min', String(FPS * GOP), '-sc_threshold', '0',
    '-c:a', 'aac', '-ac', '2', '-b:a', '96k', '-c:s', 'srt',
    '-metadata:s:a:0', 'language=eng', '-metadata:s:a:0', 'title=Main',
    '-metadata:s:a:1', 'language=hin', '-metadata:s:a:1', 'title=Dub',
    '-metadata:s:s:0', 'language=eng',
    clip,
  ], { timeout: 60_000 });
});

after(() => {
  setProbeExecFile(null);
  fs.rmSync(dir, { recursive: true, force: true });
});

/** The real execFile, counted. */
function counted() {
  const calls: string[][] = [];
  const fn = ((file: string, args: string[], options: object, cb: (...a: unknown[]) => void) => {
    calls.push(args);
    return execFile(file, args, options, cb as never);
  }) as never;
  setProbeExecFile(fn);
  return calls;
}

test('every field of a clip with H.264, two audio tracks and a subtitle', async () => {
  clearProbeCache();
  counted();
  const p = await probe(clip);
  assert.ok(Math.abs(p.duration - 10) < 0.1, `duration ${p.duration}`);
  assert.ok(Math.abs(p.startTime) < 0.1, `startTime ${p.startTime}`);
  assert.equal(p.container, 'matroska');
  assert.ok(p.video);
  const { level, firstPts, ...video } = p.video;
  assert.deepEqual(video, { codec: 'h264', profile: 'High', pixFmt: 'yuv420p', width: 320, height: 240, is10bit: false });
  assert.ok(Number.isInteger(level) && level > 0, `level ${level}`);
  assert.ok(Math.abs(firstPts) < 0.1, `firstPts ${firstPts}`);
  assert.deepEqual(p.audio, [
    { index: 1, codec: 'aac', profile: 'LC', channels: 2, language: 'eng', title: 'Main' },
    { index: 2, codec: 'aac', profile: 'LC', channels: 2, language: 'hin', title: 'Dub' },
  ]);
  assert.deepEqual(p.subtitles, [{ index: 3, codec: 'subrip', language: 'eng', title: null }]);
});

test('a second call does not run ffprobe; touching the file does', async () => {
  clearProbeCache();
  const calls = counted();
  const first = await probe(clip);
  assert.equal(calls.length, 1);
  assert.ok(calls[0].includes(clip) && calls[0][calls[0].indexOf(clip) - 1] === '-i', 'the path is given after -i');
  assert.equal(await probe(clip), first);
  assert.equal(calls.length, 1);
  const later = new Date(Date.now() + 5000);
  fs.utimesSync(clip, later, later);
  assert.deepEqual(await probe(clip), first);
  assert.equal(calls.length, 2, 'a touched file is probed again');
  assert.equal(await probe(clip).then(() => calls.length), 2);
});

test('5 calls at once run one ffprobe', async () => {
  clearProbeCache();
  const calls = counted();
  const all = await Promise.all(Array.from({ length: 5 }, () => probe(clip)));
  assert.equal(calls.length, 1);
  for (const p of all) assert.equal(p, all[0]);
});

test('a failing ffprobe rejects and is not kept: the next call runs it again', async () => {
  clearProbeCache();
  let failed = 0;
  setProbeExecFile(((_file: string, _args: string[], _options: object, cb: (e: Error | null, out: string, err: string) => void) => {
    failed++;
    setImmediate(() => cb(new Error('ffprobe broke'), '', 'broke'));
  }) as never);
  await assert.rejects(Promise.all([probe(clip), probe(clip)]), /ffprobe broke/);
  assert.equal(failed, 1);
  const calls = counted();
  const p = await probe(clip);
  assert.equal(calls.length, 1);
  assert.equal(p.container, 'matroska');
});

test('a file that is not there, or no film, rejects', async () => {
  clearProbeCache();
  counted();
  await assert.rejects(probe(path.join(dir, 'missing.mkv')));
  const junk = path.join(dir, 'junk.mkv');
  fs.writeFileSync(junk, Buffer.alloc(5000));
  await assert.rejects(probe(junk));
});

test('ffprobe runs with a 15 s limit and hidden on Windows', async () => {
  clearProbeCache();
  let seen: Record<string, unknown> = {};
  setProbeExecFile(((file: string, args: string[], options: Record<string, unknown>, cb: (...a: unknown[]) => void) => {
    seen = options;
    return execFile(file, args, options, cb as never);
  }) as never);
  await probe(clip);
  assert.equal(seen.timeout, 15_000);
  assert.equal(seen.windowsHide, true);
});

test('keyframeBefore(7.3) is the keyframe at or before 7.3 s, within one GOP', async () => {
  counted();
  const k = await keyframeBefore(clip, 7.3);
  assert.ok(k <= 7.3 && 7.3 - k < GOP, `keyframe ${k}`);
  assert.ok(Math.abs(k - 6) < 0.05, `keyframe ${k}`);
  assert.equal(await keyframeBefore(clip, 0), 0);
  assert.equal(await keyframeBefore(path.join(dir, 'missing.mkv'), 4.5), 4.5, 'a failure gives the time asked for');
});

test('codecString: RFC 6381 strings for the clip', async () => {
  clearProbeCache();
  counted();
  const p = await probe(clip);
  const c = codecString(p, 0);
  assert.match(c.video, /^avc1\.64[0-9A-F]{4}$/);
  assert.equal(c.audio, 'mp4a.40.2');
  assert.equal(codecString(p, 1).audio, 'mp4a.40.2');
});

test('codecString: other codecs and profiles', () => {
  const base: ProbeResult = { duration: 1, startTime: 0, container: 'mp4', video: null, audio: [], subtitles: [] };
  const v = (codec: string, profile: string, level: number, pixFmt = 'yuv420p') =>
    codecString({ ...base, video: { codec, profile, level, pixFmt, width: 1, height: 1, is10bit: /10/.test(pixFmt), firstPts: 0 } }, 0).video;
  const a = (codec: string, profile = '') =>
    codecString({ ...base, audio: [{ index: 1, codec, profile, channels: 2, language: null, title: null }] }, 0).audio;
  assert.equal(v('h264', 'High', 40), 'avc1.640028');
  assert.equal(v('h264', 'High', 41), 'avc1.640029');
  assert.equal(v('h264', 'Main', 31), 'avc1.4D401F');
  assert.equal(v('h264', 'Constrained Baseline', 30), 'avc1.42E01E');
  assert.equal(v('h264', 'High 10', 51, 'yuv420p10le'), 'avc1.6E0033');
  assert.equal(v('hevc', 'Main', 120), 'hvc1.1.6.L120.B0');
  assert.equal(v('hevc', 'Main 10', 153, 'yuv420p10le'), 'hvc1.2.4.L153.B0');
  assert.equal(v('vp9', 'Profile 0', -99), 'vp09.00.41.08');
  assert.equal(v('av1', 'Main', -99, 'yuv420p10le'), 'av01.0.08M.10');
  assert.equal(a('aac', 'HE-AAC'), 'mp4a.40.5');
  assert.equal(a('aac', 'HE-AACv2'), 'mp4a.40.29');
  assert.equal(a('opus'), 'opus');
  assert.equal(a('ac3'), 'ac-3');
  assert.equal(a('eac3'), 'ec-3');
  assert.equal(codecString(base, 0).video, '');
  assert.equal(codecString(base, 3).audio, '', 'no such track');
});

test('getMediaById / getMediaByFilepath: one statement each, the same rows as the full scan', async () => {
  const data = path.join(dir, 'data');
  fs.mkdirSync(data);
  process.env.VIDLOCK_DATA_PATH = data;
  const db = await import('../../lib/db');
  const { sqliteDb } = db.getDb();
  const base = {
    source: 'local' as const, year: 2020, season: null, episode_start: null, episode_end: null, omdb_id: null, poster: null,
    backdrop: null, backdrop_url: null, overview: 'o', rating: '7/10', genres: 'Drama', runtime: 90, available: 1, fetched_at: null, omdb_confirmed: 1,
  };
  const present = path.join(dir, 'present.mp4');
  fs.writeFileSync(present, 'x');
  db.upsertMedia({ ...base, type: 'movie', title: 'Film A', filename: 'present.mp4', filepath: present });
  db.upsertMedia({ ...base, type: 'movie', title: 'Film B', filename: 'gone.mp4', filepath: path.join(dir, 'gone.mp4') });
  db.upsertMedia({ ...base, source: 'online', type: 'movie', title: 'Online', filename: 'x', filepath: 'https://example.invalid/x' });
  for (let e = 1; e <= 3; e++) {
    db.upsertMedia({ ...base, type: 'show', title: 'Show', omdb_id: 'tt1', season: 1, episode_start: e, episode_end: e, filename: `e${e}.mkv`, filepath: e === 2 ? clip : path.join(dir, `e${e}.mkv`) });
  }
  // An asset without progress, movie or episode rows.
  sqliteDb.prepare("INSERT INTO media_assets (filepath, filename, source, type) VALUES (?, 'bare.mkv', 'local', 'movie')").run(path.join(dir, 'bare.mkv'));
  sqliteDb.prepare('UPDATE playback_progress SET watch_progress = 42, is_favorite = 1, last_watched_at = ? WHERE media_asset_id = 1').run('2026-01-01');

  const all = db.getAllMedia();
  assert.equal(all.length, 7);
  const prepare = sqliteDb.prepare;
  const existsSync = fs.existsSync;
  let statements: string[] = [];
  let looked = 0;
  sqliteDb.prepare = function (this: typeof sqliteDb, sql: string) { statements.push(sql); return prepare.call(this, sql); } as typeof prepare;
  fs.existsSync = ((f: fs.PathLike) => { looked++; return existsSync(f); }) as typeof fs.existsSync;
  const one = (what: string) => {
    assert.equal(statements.length, 1, what);
    assert.match(statements[0], /\bwhere\b[^]*\blimit\b/i, `${what}: one row is asked for, not the library`);
    assert.ok(looked <= 1, `${what}: looked for ${looked} files`);
    statements = [];
    looked = 0;
  };
  try {
    for (const row of all) {
      assert.deepEqual(db.getMediaById(row.id), row);
      one(`getMediaById(${row.id})`);
      assert.deepEqual(db.getMediaByFilepath(row.filepath), row);
      one(`getMediaByFilepath(${row.filepath})`);
    }
    assert.equal(db.getMediaById(9999), undefined);
    assert.equal(db.getMediaByFilepath('/nowhere'), undefined);
    assert.equal(db.getMediaById(NaN), undefined);
  } finally {
    sqliteDb.prepare = prepare;
    fs.existsSync = existsSync;
    sqliteDb.close();
  }
  assert.deepEqual(all.map((m) => m.available).sort(), [0, 0, 0, 0, 1, 1, 1]);
});
