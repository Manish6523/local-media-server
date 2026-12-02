// Solo HLS (spec 11.10): the playlist says where the stream really starts, and finished streams are purged.
// The route runs as Next runs it, against a temp DB and its own TMPDIR (so its cache is not the app's).
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { FFMPEG, FFPROBE } from '../../lib/ffmpeg';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vidlock-hls-'));
const tmp = path.join(root, 'tmp');
const data = path.join(root, 'data');
fs.mkdirSync(tmp);
fs.mkdirSync(data);
// Read when lib/paths is first imported, below.
process.env.TMPDIR = tmp;
process.env.VIDLOCK_DATA_PATH = data;
const CACHE = path.join(tmp, 'vidlock-cache');

const FPS = 25;
const GOP = 7; // seconds
/** H.264 with B-frames and a 7 s GOP, AC3 audio, in MKV: asked 21 s, the copied stream starts at 14 s. */
const bframes = path.join(root, 'bframes.mkv');
/** MPEG-4 Part 2, which the route encodes: an encoded stream starts where it is asked to. */
const encoded = path.join(root, 'encoded.mkv');

type Route = typeof import('../../app/(main)/api/hls/[mediaId]/[audioTrack]/[start]/[file]/route');
let GET: Route['GET'];
const ids: Record<string, number> = {};

before(async () => {
  execFileSync(FFMPEG, [
    '-y', '-v', 'error',
    '-f', 'lavfi', '-i', `testsrc=size=320x240:rate=${FPS}`,
    '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000',
    '-t', '30', '-c:v', 'libx264', '-preset', 'veryfast', '-pix_fmt', 'yuv420p', '-bf', '2',
    '-g', String(FPS * GOP), '-keyint_min', String(FPS * GOP), '-sc_threshold', '0',
    '-c:a', 'ac3', '-b:a', '128k', bframes,
  ], { timeout: 60_000 });
  execFileSync(FFMPEG, [
    '-y', '-v', 'error',
    '-f', 'lavfi', '-i', `testsrc=size=320x240:rate=${FPS}`,
    '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000',
    '-t', '26', '-c:v', 'mpeg4', '-q:v', '5', '-g', String(FPS * GOP), '-c:a', 'ac3', '-b:a', '128k', encoded,
  ], { timeout: 60_000 });

  const db = await import('../../lib/db');
  const base = {
    source: 'local' as const, type: 'movie' as const, year: 2020, season: null, episode_start: null, episode_end: null, omdb_id: null,
    poster: null, backdrop: null, backdrop_url: null, overview: 'o', rating: '7/10', genres: 'Drama', runtime: 1, available: 1,
    fetched_at: null, omdb_confirmed: 1,
  };
  for (const file of [bframes, encoded]) db.upsertMedia({ ...base, title: path.basename(file), filename: path.basename(file), filepath: file });
  for (const m of db.getAllMedia()) ids[m.filename] = m.id;
  ({ GET } = await import('../../app/(main)/api/hls/[mediaId]/[audioTrack]/[start]/[file]/route'));
});

after(async () => {
  const hls = await import('../../lib/media/hlsStreams').catch(() => null);
  hls?.setHlsClock(null);
  hls?.stopHlsStreams();
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

/**
 * Movie time is source time minus the format start_time, which AC3's priming makes -0.005 s here: the header is
 * 14.005 for a first frame at source time 14.
 */
const near = (header: string | null, t: number) => header !== null && Math.abs(parseFloat(header) - t) <= 0.01;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function get(file: string, start: number, name = 'bframes.mkv') {
  const mediaId = String(ids[name]);
  const req = new Request(`http://localhost/api/hls/${mediaId}/0/${start}/${file}`);
  const res = await GET(req as never, { params: Promise.resolve({ mediaId, audioTrack: '0', start: String(start), file }) });
  const body = await res.text();
  return { res, body };
}

/** Until FFmpeg has written the whole stream (the playlist ends), then a moment for it to exit. */
async function finished(dir: string) {
  const playlist = path.join(dir, 'playlist.m3u8');
  for (let i = 0; i < 300 && !(fs.existsSync(playlist) && fs.readFileSync(playlist, 'utf8').includes('#EXT-X-ENDLIST')); i++) await sleep(100);
  assert.ok(fs.readFileSync(playlist, 'utf8').includes('#EXT-X-ENDLIST'), 'the stream was written to its end');
  await sleep(500);
}

function videoStart(file: string): number {
  const out = execFileSync(FFPROBE, ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=start_time', '-of', 'csv=p=0', file], { encoding: 'utf8' });
  return parseFloat(out);
}

test('a B-frame clip with a 7 s GOP asked at 21 s says 14, also once FFmpeg has exited', { timeout: 120_000 }, async () => {
  const first = await get('playlist.m3u8', 21);
  assert.equal(first.res.status, 200, first.body);
  assert.match(first.body, /#EXTM3U/);
  assert.ok(near(first.res.headers.get('X-HLS-Actual-Start'), 14), `header ${first.res.headers.get('X-HLS-Actual-Start')}`);
  assert.match(first.res.headers.get('Access-Control-Expose-Headers') ?? '', /X-HLS-Actual-Start/);

  const dir = path.join(CACHE, `${ids['bframes.mkv']}_0_21`);
  await finished(dir);
  assert.equal(fs.readFileSync(path.join(dir, 'start.txt'), 'utf8').trim(), first.res.headers.get('X-HLS-Actual-Start'), 'measured once and kept beside the stream');
  // -copyts: the segments keep the source's timestamps (plus the 1 s offset), so the first starts where the header says.
  assert.ok(Math.abs(videoStart(path.join(dir, 'seg_000.ts')) - 1 - 14) < 0.001);

  const second = await get('playlist.m3u8', 21);
  assert.equal(second.res.status, 200);
  assert.match(second.body, /#EXT-X-ENDLIST/);
  assert.equal(second.res.headers.get('X-HLS-Actual-Start'), first.res.headers.get('X-HLS-Actual-Start'), 'after FFmpeg exited');
});

test('an encoded stream asked at 21 s starts at 21', { timeout: 120_000 }, async () => {
  const first = await get('playlist.m3u8', 21, 'encoded.mkv');
  assert.equal(first.res.status, 200, first.body);
  const start = parseFloat(first.res.headers.get('X-HLS-Actual-Start') ?? 'NaN');
  assert.ok(Math.abs(start - 21) < 0.05, `start ${start}`);
  const dir = path.join(CACHE, `${ids['encoded.mkv']}_0_21`);
  await finished(dir);
  assert.ok(Math.abs(videoStart(path.join(dir, 'seg_000.ts')) - 1 - start) < 0.05);
});

test("a finished stream's directory is removed 10 min after its last access, though FFmpeg has exited", { timeout: 120_000 }, async () => {
  const hls = await import('../../lib/media/hlsStreams');
  let now = 1_000_000;
  hls.setHlsClock(() => now);
  try {
    const { res } = await get('playlist.m3u8', 7);
    assert.equal(res.status, 200);
    const dir = path.join(CACHE, `${ids['bframes.mkv']}_0_7`);
    await finished(dir);
    const key = path.basename(dir);
    assert.equal(hls.isStreamRunning(key), false, 'FFmpeg exited');

    now += 9 * 60_000;
    assert.equal((await get('seg_000.ts', 7)).res.status, 200); // a segment read counts as an access
    now += 9 * 60_000;
    hls.sweepHlsStreams();
    assert.ok(fs.existsSync(dir), '9 min after the last access it is kept');

    now += 60_000 + 1;
    hls.sweepHlsStreams();
    assert.ok(!fs.existsSync(dir), '10 min after the last access it is gone');

    // Asked for again, it is made again.
    const again = await get('playlist.m3u8', 7);
    assert.equal(again.res.status, 200);
    // At 7 the copied stream starts at the first keyframe, 0, not shifted by the B-frame delay.
    assert.ok(near(again.res.headers.get('X-HLS-Actual-Start'), 0), `header ${again.res.headers.get('X-HLS-Actual-Start')}`);
    await finished(dir);
  } finally {
    hls.setHlsClock(null);
  }
});

test('the sweep stops a running FFmpeg idle 10 min, and starts the clock of a directory it never saw', async () => {
  const hls = await import('../../lib/media/hlsStreams');
  let now = 5_000_000;
  hls.setHlsClock(() => now);
  try {
    const running = path.join(CACHE, 'running_0_0');
    const stray = path.join(CACHE, 'stray_0_0');
    fs.mkdirSync(running, { recursive: true });
    fs.mkdirSync(stray, { recursive: true });
    const kills: unknown[] = [];
    hls.touchStream('running_0_0', running);
    hls.setStreamRunning('running_0_0', { kill: (sig?: unknown) => { kills.push(sig); return true; } });
    assert.equal(hls.isStreamRunning('running_0_0'), true);

    hls.sweepHlsStreams(); // sees the stray directory for the first time
    now += 10 * 60_000 + 1;
    hls.sweepHlsStreams();
    assert.deepEqual(kills, ['SIGTERM']);
    assert.equal(hls.isStreamRunning('running_0_0'), false);
    assert.ok(!fs.existsSync(running));
    assert.ok(!fs.existsSync(stray), 'a directory left by an earlier process goes 10 min after it was first seen');
  } finally {
    hls.setHlsClock(null);
  }
});
