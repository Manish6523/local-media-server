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
 * Movie time is source time minus the format start_time, which AC3's priming makes -0.005 s here. The header is the
 * earliest start in the first segment (hls.js maps that to element time 0), in movie time.
 */
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const sourceStart = () => parseFloat(execFileSync(FFPROBE, ['-v', 'error', '-show_entries', 'format=start_time', '-of', 'csv=p=0', bframes], { encoding: 'utf8' }));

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

/** The earliest start over all streams (format start_time): what hls.js maps to element time 0. */
function formatStart(file: string): number {
  return parseFloat(execFileSync(FFPROBE, ['-v', 'error', '-show_entries', 'format=start_time', '-of', 'csv=p=0', file], { encoding: 'utf8' }));
}

function audioPackets(file: string): number {
  const out = execFileSync(FFPROBE, ['-v', 'error', '-select_streams', 'a', '-show_entries', 'packet=pts_time', '-of', 'csv=p=0', file], { encoding: 'utf8' });
  return out.split(/\r?\n/).filter((l) => l.trim()).length;
}

/** The registry's last-access map (lib/media/hlsStreams keeps it on globalThis). */
const accessKeys = () => [...((globalThis as { __vidlockHls?: { access: Map<string, unknown> } }).__vidlockHls?.access.keys() ?? [])];

async function getRaw(mediaId: string, audioTrack: string, start: string, file: string) {
  const req = new Request(`http://localhost/api/hls/x/y/z/w`);
  const res = await GET(req as never, { params: Promise.resolve({ mediaId, audioTrack, start, file }) });
  return { res, body: await res.text() };
}

test('a B-frame clip with a 7 s GOP asked at 21 s says 14, also once FFmpeg has exited', { timeout: 120_000 }, async () => {
  const first = await get('playlist.m3u8', 21);
  assert.equal(first.res.status, 200, first.body);
  assert.match(first.body, /#EXTM3U/);
  const header = parseFloat(first.res.headers.get('X-HLS-Actual-Start') ?? 'NaN');
  // The copied video starts at the keyframe at 14; audio cut without accurate seek may start a frame or two earlier.
  assert.ok(header <= 14.01 && header > 13.8, `header ${header}`);
  assert.equal(first.res.headers.get('X-HLS-Start-Measured'), '1');
  assert.match(first.res.headers.get('Access-Control-Expose-Headers') ?? '', /X-HLS-Actual-Start/);
  assert.match(first.res.headers.get('Access-Control-Expose-Headers') ?? '', /X-HLS-Start-Measured/);

  const dir = path.join(CACHE, `${ids['bframes.mkv']}_0_21`);
  await finished(dir);
  assert.equal(fs.readFileSync(path.join(dir, 'start.txt'), 'utf8').trim(), first.res.headers.get('X-HLS-Actual-Start'), 'measured once and kept beside the stream');
  const seg0 = path.join(dir, 'seg_000.ts');
  // -copyts: the segments keep the source's timestamps (plus the 1 s offset), so the video starts at the keyframe.
  assert.ok(Math.abs(videoStart(seg0) - 1 - 14) < 0.001);
  // hls.js maps the earliest pts of any stream to 0, so the header is the segment's format start_time (M1).
  assert.ok(Math.abs(formatStart(seg0) - 1 - sourceStart() - header) < 0.002, `format ${formatStart(seg0)} header ${header}`);
  // The first segment carries audio: hls.js never buffers audio otherwise (I1).
  assert.ok(audioPackets(seg0) > 0, 'seg_000 has audio');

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
    // At 7 the copied stream starts at the first keyframe, 0, not shifted by the B-frame delay. Its audio comes first:
    // the AAC encoder's priming (1024 samples, 0.021 s at 48 kHz) puts it just before 0, and hls.js maps it to 0.
    const header = parseFloat(again.res.headers.get('X-HLS-Actual-Start') ?? 'NaN');
    assert.ok(header <= 0.01 && header > -0.05, `header ${header}`);
    await finished(dir);
    assert.ok(Math.abs(videoStart(path.join(dir, 'seg_000.ts')) - 1) < 0.001, 'the video starts at the keyframe at 0');
    assert.ok(Math.abs(formatStart(path.join(dir, 'seg_000.ts')) - 1 - sourceStart() - header) < 0.002);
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

test('a copied stream asked just before a keyframe still has audio in its first segment', { timeout: 120_000 }, async () => {
  const { res, body } = await get('playlist.m3u8', 20.95);
  assert.equal(res.status, 200, body);
  const dir = path.join(CACHE, `${ids['bframes.mkv']}_0_20.95`);
  await finished(dir);
  const seg0 = path.join(dir, 'seg_000.ts');
  assert.ok(audioPackets(seg0) > 0, 'seg_000 has audio');
  const header = parseFloat(res.headers.get('X-HLS-Actual-Start') ?? 'NaN');
  assert.ok(Math.abs(formatStart(seg0) - 1 - sourceStart() - header) < 0.002, `header ${header}`);
});

test('HLS route parameters: plain numbers and the segmenter\'s own files only', async () => {
  const { isStreamRequest } = await import('../../app/(main)/api/hls/[mediaId]/[audioTrack]/[start]/[file]/params');
  assert.equal(isStreamRequest('12', '0', '0', 'playlist.m3u8'), true);
  assert.equal(isStreamRequest('12', '1', '1520.5', 'seg_007.ts'), true);
  assert.equal(isStreamRequest('12', '1', '20.95', 'seg_1234.ts'), true);
  for (const [m, a, s, f] of [
    ['1', '0', '0', '../../../../etc/passwd'], ['1', '0', '0', '..\\..\\win.ini'], ['1', '0', '0', '/etc/passwd'],
    ['1', '0', '0', '..%2F..%2Fetc%2Fpasswd'], ['1', '0', '0', '%2e%2e%2fetc%2fpasswd'], ['1', '0', '0', '%2e%2e/start.txt'],
    ['1', '0', '0', 'start.txt'], ['1', '0', '0', 'playlist.m3u8.tmp'], ['1', '0', '0', 'seg_000.ts/../../x'], ['1', '0', '0', ''],
    ['1/../../victim', '0', '0', 'playlist.m3u8'], ['1%2F..%2F..%2Fvictim', '0', '0', 'playlist.m3u8'], ['1\\..\\victim', '0', '0', 'playlist.m3u8'],
    ['1', '0x1', '0', 'playlist.m3u8'], ['1', '0/..', '0', 'playlist.m3u8'], ['1', '0', '-5', 'playlist.m3u8'], ['1', '0', '1e9', 'playlist.m3u8'],
    ['1', '0', '21/../..', 'playlist.m3u8'], ['', '0', '0', 'seg_000.ts'],
  ]) assert.equal(isStreamRequest(m, a, s, f), false, `${m} ${a} ${s} ${f}`);
});

test('the route serves nothing outside its stream folder, and touches no folder for a bad request', { timeout: 60_000 }, async () => {
  const hls = await import('../../lib/media/hlsStreams');
  const id = String(ids['bframes.mkv']);
  // A file beside the cache, and a folder named like a stream outside it.
  const secret = path.join(root, 'secret.txt');
  fs.writeFileSync(secret, 'secret');
  const victim = path.join(tmp, 'victim_0_21');
  fs.mkdirSync(victim, { recursive: true });
  fs.writeFileSync(path.join(victim, 'keep.txt'), 'keep');
  // A real stream folder to start from.
  assert.equal((await get('playlist.m3u8', 21)).res.status, 200);

  let now = 9_000_000;
  hls.setHlsClock(() => now);
  try {
    const before = accessKeys();
    for (const [m, a, s, f] of [
      [id, '0', '21', '../../../secret.txt'], [id, '0', '21', '..\\..\\..\\secret.txt'], [id, '0', '21', '%2e%2e%2f%2e%2e%2f%2e%2e%2fsecret.txt'],
      [id, '0', '21', secret], [id, '0', '21', 'start.txt'],
      [`${id}/../../victim`, '0', '21', 'seg_000.ts'], [`${id}/../../victim`, '0', '21', 'playlist.m3u8'],
      [id, '0/../../../victim', '21', 'seg_000.ts'], [id, '0', '21/../../../victim_0_21', 'seg_000.ts'],
    ]) {
      const { res, body } = await getRaw(m, a, s, f);
      assert.equal(res.status, 400, `${m} ${a} ${s} ${f}: ${res.status}`);
      assert.notEqual(body, 'secret');
    }
    assert.deepEqual(accessKeys(), before, 'a bad request registers no stream');

    // A segment of a stream that was never made: 404, and nothing registered or created.
    const { res } = await get('seg_000.ts', 3);
    assert.equal(res.status, 404);
    assert.deepEqual(accessKeys(), before, 'a stream that does not exist is not registered');
    assert.ok(!fs.existsSync(path.join(CACHE, `${id}_0_3`)));

    now += 10 * 60_000 + 1;
    hls.sweepHlsStreams();
    assert.ok(fs.existsSync(path.join(victim, 'keep.txt')), 'the sweep removed nothing outside the cache');
    assert.ok(fs.existsSync(secret));
  } finally {
    hls.setHlsClock(null);
  }
});

test('the sweep never removes a folder outside the cache, even one registered', async () => {
  const hls = await import('../../lib/media/hlsStreams');
  let now = 20_000_000;
  hls.setHlsClock(() => now);
  try {
    const outside = path.join(root, 'outside_0_0');
    fs.mkdirSync(outside, { recursive: true });
    const nested = path.join(CACHE, 'a', 'b_0_0');
    fs.mkdirSync(nested, { recursive: true });
    hls.touchStream('outside_0_0', outside);
    hls.touchStream('../outside_0_0', path.join(CACHE, '..', '..', 'outside_0_0'));
    hls.touchStream('a/b_0_0', nested);
    now += 10 * 60_000 + 1;
    hls.sweepHlsStreams();
    assert.ok(fs.existsSync(outside), 'outside the cache: kept');
    assert.ok(fs.existsSync(nested), 'only direct children of the cache are stream folders');
    fs.rmSync(path.join(CACHE, 'a'), { recursive: true, force: true });
  } finally {
    hls.setHlsClock(null);
  }
});

test('a stream whose folder could not be removed is swept again later (M3)', { skip: process.getuid?.() === 0 || process.platform === 'win32' }, async () => {
  const hls = await import('../../lib/media/hlsStreams');
  let now = 30_000_000;
  hls.setHlsClock(() => now);
  const dir = path.join(CACHE, 'busy_0_0');
  const locked = path.join(dir, 'locked');
  try {
    fs.mkdirSync(locked, { recursive: true });
    fs.writeFileSync(path.join(locked, 'f'), 'x');
    fs.chmodSync(locked, 0o500); // its file cannot be removed: rm fails, as EBUSY does on Windows
    hls.touchStream('busy_0_0', dir);
    now += 10 * 60_000 + 1;
    assert.ok(!hls.sweepHlsStreams().includes('busy_0_0'));
    assert.ok(fs.existsSync(dir));
    assert.ok(accessKeys().includes('busy_0_0'), 'still known, so the next sweep tries again');
    fs.chmodSync(locked, 0o700);
    now += 60_000;
    assert.ok(hls.sweepHlsStreams().includes('busy_0_0'));
    assert.ok(!fs.existsSync(dir));
  } finally {
    try { fs.chmodSync(locked, 0o700); } catch { /* removed */ }
    hls.setHlsClock(null);
  }
});

test('a paused viewer keeps its stream: a playlist read once a minute is an access (I2)', { timeout: 120_000 }, async () => {
  const hls = await import('../../lib/media/hlsStreams');
  const { keepStreamAlive, KEEPALIVE_MS } = await import('../../components/Player/hlsClient');
  let now = 40_000_000;
  hls.setHlsClock(() => now);
  try {
    assert.equal((await get('playlist.m3u8', 14)).res.status, 200);
    const dir = path.join(CACHE, `${ids['bframes.mkv']}_0_14`);
    await finished(dir);
    // The player's keep-alive, its timer driven by hand, reading the playlist through the route.
    let tick: (() => void) | null = null;
    const starts: number[] = [];
    const reads: Promise<unknown>[] = [];
    const stop = keepStreamAlive('/api/hls/x/0/14/playlist.m3u8', (s) => starts.push(s.start), {
      fetch: ((url: string) => { const p = get('playlist.m3u8', 14).then(({ res }) => res); reads.push(p); return p; }) as never,
      setInterval: ((fn: () => void, ms: number) => { assert.equal(ms, KEEPALIVE_MS); tick = fn; return 1; }) as never,
      clearInterval: (() => { tick = null; }) as never,
    });
    assert.ok(KEEPALIVE_MS <= 60_000);
    for (let i = 0; i < 30; i++) {
      now += KEEPALIVE_MS;
      tick!();
      await Promise.all(reads);
      hls.sweepHlsStreams();
    }
    assert.ok(fs.existsSync(dir), 'kept for 30 min of keep-alive reads');
    assert.ok(starts.length > 0);
    stop();
    assert.equal(tick, null, 'stopped');
    now += 10 * 60_000 + 1;
    hls.sweepHlsStreams();
    assert.ok(!fs.existsSync(dir), 'without them it goes');
  } finally {
    hls.setHlsClock(null);
  }
});

test('the player retries the playlist when its start was not measured or the read failed (M2)', async () => {
  const { fetchStreamStart } = await import('../../components/Player/hlsClient');
  const responses = [
    () => Promise.reject(new Error('network')),
    () => Promise.resolve(new Response('', { status: 503 })),
    () => Promise.resolve(new Response('#EXTM3U', { headers: { 'X-HLS-Actual-Start': '21', 'X-HLS-Start-Measured': '0' } })),
    () => Promise.resolve(new Response('#EXTM3U', { headers: { 'X-HLS-Actual-Start': '14.005', 'X-HLS-Start-Measured': '1' } })),
  ];
  let calls = 0;
  const waits: number[] = [];
  const got = await fetchStreamStart('/p.m3u8', 21, {
    fetch: (() => responses[calls++]()) as never, sleep: async (ms: number) => { waits.push(ms); }, attempts: 6,
  });
  assert.deepEqual(got, { start: 14.005, measured: true });
  assert.equal(calls, 4);
  assert.equal(waits.length, 3);

  calls = 0;
  const failed = await fetchStreamStart('/p.m3u8', 21, {
    fetch: (() => { calls++; return Promise.resolve(new Response('', { status: 504 })); }) as never, sleep: async () => {}, attempts: 3,
  });
  assert.deepEqual(failed, { start: 21, measured: false }, 'falls back to the position asked');
  assert.equal(calls, 3);
});
