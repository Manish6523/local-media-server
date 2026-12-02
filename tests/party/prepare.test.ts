// The preparation engine (plan 2 Task 3): fMP4 HLS rungs on movie time, one FFmpeg per title, ready edges, disk.
// Real ffmpeg on 20 s clips. Everything lives in a temp root: its own DB, TMPDIR and prepared folder.
import test, { after, before, describe } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn as realSpawn, type ChildProcess, type SpawnOptions } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { FFMPEG, FFPROBE } from '../../lib/ffmpeg';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vidlock-prep-'));
const tmp = path.join(root, 'tmp');
const data = path.join(root, 'data');
const clips = path.join(root, 'clips');
for (const d of [tmp, data, clips]) fs.mkdirSync(d);
// Read when lib/paths is first imported, below.
process.env.TMPDIR = tmp;
process.env.VIDLOCK_DATA_PATH = data;
// What detectBestEncoder() leaves behind on a machine without a GPU: the first job does not wait for it.
globalThis.__gpuCapability = { type: 'cpu', encoder: 'libx264', hwaccel: null, device: null, label: 'CPU (libx264)' };

const FPS = 25;
const FRAME = 1 / FPS + 0.001;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

type Recipe = typeof import('../../lib/prepare/recipe');
type Store = typeof import('../../lib/prepare/store');
type Job = typeof import('../../lib/prepare/job');
type Queue = typeof import('../../lib/prepare/queue');
type Probe = typeof import('../../lib/media/probe');
type Db = typeof import('../../lib/db');
let recipe: Recipe;
let store: Store;
let job: Job;
let queue: Queue;
let probe: Probe;
let db: Db;

const ids: Record<string, number> = {};
const file = (name: string) => path.join(clips, name);

function ff(args: string[]) {
  execFileSync(FFMPEG, ['-y', '-v', 'error', ...args], { timeout: 120_000 });
}

/** 20 s, 25 fps, B-frames, a 7 s GOP; audio 0 AAC stereo, audio 1 AC3 5.1. */
function makeBase(name: string, pixFmt: string, extra: string[] = []) {
  ff([
    '-f', 'lavfi', '-i', `testsrc=size=320x240:rate=${FPS}`,
    '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000',
    '-f', 'lavfi', '-i', 'sine=frequency=660:sample_rate=48000',
    '-t', '20', '-map', '0', '-map', '1', '-map', '2',
    '-c:v', 'libx264', '-preset', 'veryfast', '-pix_fmt', pixFmt, '-bf', '2',
    '-g', String(FPS * 7), '-keyint_min', String(FPS * 7), '-sc_threshold', '0', ...extra,
    '-c:a:0', 'aac', '-ac:a:0', '2', '-c:a:1', 'ac3', '-ac:a:1', '6',
    file(name),
  ]);
}
/** The same streams, the video 1.5 s after the audio. */
function makeLate(from: string, name: string) {
  ff(['-itsoffset', '1.5', '-i', file(from), '-i', file(from), '-map', '0:v', '-map', '1:a', '-c', 'copy', file(name)]);
}
/** The same streams, everything starting at 10 s. */
function makeAt10(from: string, name: string) {
  ff(['-i', file(from), '-map', '0', '-c', 'copy', '-output_ts_offset', '10', file(name)]);
}

// ── fMP4, read as hls.js reads it: tfdt and trun, no edit lists ───────────────────────────────────────────────────
type Box = { type: string; data: number; end: number };
function* boxes(b: Buffer, s = 0, e = b.length): Generator<Box> {
  while (s + 8 <= e) {
    let size = b.readUInt32BE(s);
    const type = b.toString('latin1', s + 4, s + 8);
    let h = 8;
    if (size === 1) { size = Number(b.readBigUInt64BE(s + 8)); h = 16; }
    if (size === 0) size = e - s;
    yield { type, data: s + h, end: s + size };
    s += size;
  }
}
function findBox(b: Buffer, p: string[], s = 0, e = b.length): Box | null {
  const [t, ...rest] = p;
  for (const x of boxes(b, s, e)) if (x.type === t) return rest.length ? findBox(b, rest, x.data, x.end) : x;
  return null;
}
function timescaleOf(init: string): number {
  const b = fs.readFileSync(init);
  const m = findBox(b, ['moov', 'trak', 'mdia', 'mdhd'])!;
  return b.readUInt32BE(m.data + (b[m.data] === 1 ? 20 : 12));
}
/** A segment's tfdt and its earliest presentation time, in seconds. */
function segTimes(seg: string, ts: number): { tfdt: number; first: number } {
  const b = fs.readFileSync(seg);
  let tfdt = NaN;
  let first = Infinity;
  for (const moof of boxes(b)) {
    if (moof.type !== 'moof') continue;
    const traf = findBox(b, ['traf'], moof.data, moof.end)!;
    const tfhd = findBox(b, ['tfhd'], traf.data, traf.end)!;
    const tf = b.readUInt32BE(tfhd.data) & 0xffffff;
    let p = tfhd.data + 8;
    if (tf & 1) p += 8;
    if (tf & 2) p += 4;
    const defDur = tf & 8 ? b.readUInt32BE(p) : 0;
    const t = findBox(b, ['tfdt'], traf.data, traf.end)!;
    let dts = b[t.data] === 1 ? Number(b.readBigUInt64BE(t.data + 4)) : b.readUInt32BE(t.data + 4);
    if (Number.isNaN(tfdt)) tfdt = dts;
    for (const tr of boxes(b, traf.data, traf.end)) {
      if (tr.type !== 'trun') continue;
      const ver = b[tr.data];
      const fl = b.readUInt32BE(tr.data) & 0xffffff;
      const n = b.readUInt32BE(tr.data + 4);
      let q = tr.data + 8;
      if (fl & 1) q += 4;
      if (fl & 4) q += 4;
      for (let i = 0; i < n; i++) {
        let d = defDur;
        let c = 0;
        if (fl & 0x100) { d = b.readUInt32BE(q); q += 4; }
        if (fl & 0x200) q += 4;
        if (fl & 0x400) q += 4;
        if (fl & 0x800) { c = ver ? b.readInt32BE(q) : b.readUInt32BE(q); q += 4; }
        first = Math.min(first, dts + c);
        dts += d;
      }
    }
  }
  return { tfdt: tfdt / ts, first: first / ts };
}
function playlist(p: string): { segs: { uri: string; dur: number }[]; ended: boolean; target: number } {
  const text = fs.readFileSync(p, 'utf8');
  const segs: { uri: string; dur: number }[] = [];
  let dur = 0;
  for (const line of text.split(/\r?\n/)) {
    if (line.startsWith('#EXTINF:')) dur = parseFloat(line.slice(8));
    else if (line && !line.startsWith('#')) segs.push({ uri: line, dur });
  }
  return { segs, ended: text.includes('#EXT-X-ENDLIST'), target: parseInt(/#EXT-X-TARGETDURATION:(\d+)/.exec(text)?.[1] ?? '0', 10) };
}
function srcTimes(f: string): { format: number; video: number; audio: number[] } {
  const out = JSON.parse(execFileSync(FFPROBE, ['-v', 'error', '-print_format', 'json', '-show_format', '-show_streams', f], { encoding: 'utf8' }));
  const s = out.streams as { codec_type: string; start_time: string }[];
  return {
    format: parseFloat(out.format.start_time),
    video: parseFloat(s.find((x) => x.codec_type === 'video')!.start_time),
    audio: s.filter((x) => x.codec_type === 'audio').map((x) => parseFloat(x.start_time)),
  };
}
function outStream(dir: string, rung: string): { profile: string; pix_fmt: string; level: number; codec_name: string; height: number } {
  const joined = path.join(root, `probe-${process.hrtime.bigint()}.mp4`);
  fs.writeFileSync(joined, Buffer.concat([fs.readFileSync(path.join(dir, rung, 'init.mp4')), fs.readFileSync(path.join(dir, rung, 'seg_0.m4s'))]));
  const out = JSON.parse(execFileSync(FFPROBE, ['-v', 'error', '-print_format', 'json', '-show_streams', joined], { encoding: 'utf8' }));
  fs.rmSync(joined);
  return out.streams[0];
}

// ── Spawns, seen through the injected spawn ──────────────────────────────────────────────────────────────────────
interface Spawned { cmd: string; args: string[]; opts: SpawnOptions; child: ChildProcess; at: number; exitAt: number | null; video: boolean }
let spawned: Spawned[] = [];
/** Input read rate for the next spawns (0 = as fast as it goes), so a job is slow enough to watch. */
let readRate = 0;
let liveVideo = 0;
let maxLiveVideo = 0;
function trackingSpawn(cmd: string, args: readonly string[], opts: SpawnOptions): ChildProcess {
  let a = [...args];
  if (readRate > 0) {
    const i = a.indexOf('-i');
    a = [...a.slice(0, i), '-readrate', String(readRate), ...a.slice(i)];
  }
  const child = realSpawn(cmd, a, opts);
  const video = a.some((x) => x === 'original/index.m3u8' || x === 'low/index.m3u8');
  const rec: Spawned = { cmd, args: a, opts, child, at: Date.now(), exitAt: null, video };
  if (video) { liveVideo++; maxLiveVideo = Math.max(maxLiveVideo, liveVideo); }
  child.on('exit', () => { rec.exitAt = Date.now(); if (video) liveVideo--; });
  spawned.push(rec);
  return child;
}
const ffArgs = (s: Spawned) => (s.cmd === 'nice' ? s.args.slice(3) : s.args);

function freshQueue() {
  queue.resetPrepQueue();
  spawned = [];
  readRate = 0;
  maxLiveVideo = 0;
  store.setPrepDeps({ spawn: trackingSpawn as never, pollMs: 100, fingerprintMs: 10_000 });
  return queue.prepQueue();
}

async function until(what: string, cond: () => boolean, ms = 60_000) {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) assert.fail(`timed out waiting for ${what}`);
    await sleep(25);
  }
}
type Handle = ReturnType<ReturnType<Queue['prepQueue']>['need']>;
const ready = (h: Handle, ms = 90_000) => until('ready', () => {
  const s = h.status();
  if (s.state === 'failed') assert.fail(`failed: ${s.error}`);
  return s.state === 'ready';
}, ms);
const dirOfHandle = (h: Handle) => path.join(store.prepareRoot(), h.status().name!);

before(async () => {
  makeBase('copy0.mkv', 'yuv420p', ['-profile:v', 'high']);
  makeLate('copy0.mkv', 'copyLate.mkv');
  makeAt10('copy0.mkv', 'copy10.mkv');
  makeBase('enc0.mkv', 'yuv422p');
  makeLate('enc0.mkv', 'encLate.mkv');
  makeAt10('enc0.mkv', 'enc10.mkv');
  makeBase('h10.mkv', 'yuv420p10le');
  ff([
    '-f', 'lavfi', '-i', `testsrc=size=320x240:rate=${FPS}`, '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000',
    '-t', '20', '-c:v', 'libx265', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', '-x265-params', 'log-level=error',
    '-c:a', 'aac', '-ac', '2', file('hevc.mkv'),
  ]);
  for (const n of ['copyA.mkv', 'copyB.mkv', 'copyC.mkv', 'copyD.mkv', 'copyRF1.mkv', 'copyRF3.mkv', 'nospace.mkv']) fs.copyFileSync(file('copy0.mkv'), file(n));

  db = await import('../../lib/db');
  const base = {
    source: 'local' as const, type: 'movie' as const, year: 2020, season: null, episode_start: null, episode_end: null, omdb_id: null,
    poster: null, backdrop: null, backdrop_url: null, overview: 'o', rating: '7/10', genres: 'Drama', runtime: 1, available: 1,
    fetched_at: null, omdb_confirmed: 1,
  };
  for (const n of fs.readdirSync(clips)) db.upsertMedia({ ...base, title: n, filename: n, filepath: file(n) });
  for (const m of db.getAllMedia()) ids[m.filename] = m.id;
  db.setConfig('prepare_dir', path.join(root, 'prepared'));

  recipe = await import('../../lib/prepare/recipe');
  store = await import('../../lib/prepare/store');
  job = await import('../../lib/prepare/job');
  queue = await import('../../lib/prepare/queue');
  probe = await import('../../lib/media/probe');
});

after(() => {
  try { queue?.resetPrepQueue(); } catch { /* not loaded */ }
  for (const s of spawned) if (s.child.exitCode === null && s.child.signalCode === null) s.child.kill('SIGKILL');
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

const CPU = { type: 'cpu', encoder: 'libx264', hwaccel: null, device: null, label: 'CPU' } as const;
const VAAPI = { type: 'vaapi', encoder: 'h264_vaapi', hwaccel: 'vaapi', device: '/dev/dri/renderD128', label: 'VAAPI' } as const;
const NVENC = { type: 'nvenc', encoder: 'h264_nvenc', hwaccel: 'cuda', device: null, label: 'NVENC' } as const;
const HLS_OUT = (rung: string) => [
  '-output_ts_offset', '1', '-f', 'hls', '-hls_segment_type', 'fmp4', '-hls_time', '4', '-hls_playlist_type', 'event',
  '-hls_flags', 'temp_file', '-start_number', '0', '-hls_fmp4_init_filename', 'init.mp4',
];
function hasRun(args: string[], run: string[]): boolean {
  for (let i = 0; i + run.length <= args.length; i++) if (run.every((x, j) => args[i + j] === x)) return true;
  return false;
}
/** The args of one output: from the arg after the previous output's playlist to this rung's playlist. */
function outputArgs(args: string[], rung: string): string[] {
  const end = args.indexOf(`${rung}/index.m3u8`);
  assert.ok(end > 0, `${rung} is an output`);
  let start = end - 1;
  while (start > 0 && !args[start - 1].endsWith('/index.m3u8') && args[start - 1] !== recipeInput) start--;
  return args.slice(start, end + 1);
}
let recipeInput = '';

describe('recipe: copy or encode', () => {
  test('H.264 8-bit 4:2:0 High is copied, AAC stereo is copied, AC3 5.1 becomes AAC stereo', async () => {
    const p = await probe.probe(file('copy0.mkv'));
    recipeInput = file('copy0.mkv');
    const r = recipe.recipeFor(p, { gpu: CPU, rungs: ['original', 'audio-0', 'audio-1'], input: recipeInput });
    assert.deepEqual(r.outputs, { original: { copy: true }, 'audio-0': { copy: true }, 'audio-1': { copy: false } });
    assert.ok(!r.args.includes('libx264'), r.args.join(' '));
    assert.equal(r.args.filter((x) => x === '-i').length, 1, 'one input');
    const o = outputArgs(r.args, 'original');
    assert.ok(hasRun(o, ['-map', '0:V:0', '-c:v', 'copy']), o.join(' '));
    assert.ok(hasRun(outputArgs(r.args, 'audio-0'), ['-map', '0:a:0', '-c:a', 'copy']));
    assert.ok(hasRun(outputArgs(r.args, 'audio-1'), ['-map', '0:a:1', '-c:a', 'aac', '-ac', '2', '-b:a', '128k']));
    for (const rung of ['original', 'audio-0', 'audio-1']) {
      const a = outputArgs(r.args, rung);
      assert.ok(hasRun(a, HLS_OUT(rung)), `${rung}: ${a.join(' ')}`);
      assert.ok(hasRun(a, ['-hls_segment_filename', `${rung}/seg_%d.m4s`, `${rung}/index.m3u8`]), `${rung}: ${a.join(' ')}`);
    }
  });

  test('H.264 4:2:2, 10-bit and HEVC are encoded: CPU args', async () => {
    for (const n of ['enc0.mkv', 'h10.mkv', 'hevc.mkv']) {
      const p = await probe.probe(file(n));
      recipeInput = file(n);
      const r = recipe.recipeFor(p, { gpu: CPU, rungs: ['original'], input: recipeInput });
      assert.deepEqual(r.outputs, { original: { copy: false } }, n);
      const o = outputArgs(r.args, 'original');
      assert.ok(hasRun(o, ['-c:v', 'libx264', '-preset', 'veryfast']), `${n}: ${o.join(' ')}`);
      assert.ok(o.some((x) => x.startsWith("scale=-2:'min(1080,") && x.endsWith(',format=yuv420p')), o.join(' '));
      assert.ok(hasRun(o, ['-profile:v', 'high', '-level', '4.1']));
      assert.ok(hasRun(o, ['-force_key_frames', 'expr:gte(t,n_forced*4)']));
    }
  });

  test('low is 720p, 2 s keyframes, 2 Mbps; GPU branches: VAAPI scales on the GPU to nv12, NVENC forces IDR', async () => {
    const p = await probe.probe(file('enc0.mkv'));
    recipeInput = file('enc0.mkv');
    const cpu = recipe.recipeFor(p, { gpu: CPU, rungs: ['original', 'low'], input: recipeInput });
    const low = outputArgs(cpu.args, 'low');
    assert.ok(low.some((x) => x.startsWith("scale=-2:'min(720,")), low.join(' '));
    assert.ok(hasRun(low, ['-force_key_frames', 'expr:gte(t,n_forced*2)']));
    assert.ok(hasRun(low, ['-b:v', '2M', '-maxrate', '2M', '-bufsize', '4M']));
    assert.deepEqual(cpu.outputs.low, { copy: false });

    // A copied original still gets an encoded low.
    const c = await probe.probe(file('copy0.mkv'));
    recipeInput = file('copy0.mkv');
    const mixed = recipe.recipeFor(c, { gpu: CPU, rungs: ['original', 'low'], input: recipeInput });
    assert.deepEqual(mixed.outputs, { original: { copy: true }, low: { copy: false } });

    const hevc = await probe.probe(file('hevc.mkv'));
    recipeInput = file('hevc.mkv');
    const va = recipe.recipeFor(hevc, { gpu: VAAPI, rungs: ['original'], input: recipeInput });
    const vo = outputArgs(va.args, 'original');
    assert.ok(vo.some((x) => /scale_vaapi=.*format=nv12/.test(x)), vo.join(' '));
    assert.ok(hasRun(vo, ['-c:v', 'h264_vaapi']));
    assert.ok(hasRun(vo, ['-profile:v', 'high', '-level', '4.1']));
    assert.ok(va.args.indexOf('-hwaccel') >= 0 && va.args.indexOf('-hwaccel') < va.args.indexOf('-i'), 'hwaccel before the input');
    const nv = recipe.recipeFor(hevc, { gpu: NVENC, rungs: ['original'], input: recipeInput });
    const no = outputArgs(nv.args, 'original');
    assert.ok(hasRun(no, ['-c:v', 'h264_nvenc']));
    assert.ok(hasRun(no, ['-forced-idr', '1']), no.join(' '));
    assert.ok(hasRun(no, ['-profile:v', 'high', '-level', '4.1']));
  });
});

describe('jobs: real FFmpeg', () => {
  test('one spawn per title with every needed rung as an output', { timeout: 120_000 }, async () => {
    const q = freshQueue();
    const h = q.need(ids['copyA.mkv'], ['original', 'audio-0', 'audio-1'], { priority: 'party' });
    await ready(h);
    assert.equal(spawned.length, 1);
    const a = ffArgs(spawned[0]);
    for (const r of ['original', 'audio-0', 'audio-1']) assert.ok(a.includes(`${r}/index.m3u8`), r);
    const s = h.status();
    assert.deepEqual(s.complete, { original: true, 'audio-0': true, 'audio-1': true });
    assert.ok(Math.abs(s.edge.original - 20) < 0.1, `edge ${s.edge.original}`);
    assert.equal(s.targetDuration.original, 7);
    const st = store.readState(dirOfHandle(h))!;
    assert.equal(st.recipe, recipe.RECIPE_VERSION);
    assert.deepEqual(st.complete, { original: true, 'audio-0': true, 'audio-1': true });
    h.release();
  });

  test('the encode is High, yuv420p, level <= 4.1 (4:2:2, 10-bit and HEVC sources); low is High too', { timeout: 240_000 }, async () => {
    const q = freshQueue();
    for (const n of ['enc0.mkv', 'h10.mkv', 'hevc.mkv']) {
      const rungs: import('../../lib/prepare/recipe').RungName[] = n === 'enc0.mkv' ? ['original', 'low', 'audio-0'] : ['original', 'audio-0'];
      const h = q.need(ids[n], rungs, { priority: 'party' });
      await ready(h, 180_000);
      for (const r of rungs.filter((x) => x === 'original' || x === 'low')) {
        const v = outStream(dirOfHandle(h), r);
        assert.equal(v.codec_name, 'h264', `${n} ${r}`);
        assert.equal(v.profile, 'High', `${n} ${r}`);
        assert.equal(v.pix_fmt, 'yuv420p', `${n} ${r}`);
        assert.ok(v.level <= 41, `${n} ${r} level ${v.level}`);
      }
      assert.ok(ffArgs(spawned.at(-1)!).includes('libx264'));
      h.release();
    }
  });

  /** Segment first pts = sum of the EXTINFs before it; offset maps the first frame; audio vs video as the source. */
  function checkMovieTime(dir: string, src: string, label: string) {
    const st = store.readState(dir)!;
    const s = srcTimes(src);
    const rungs = ['original', 'audio-0', 'audio-1'];
    const firsts: Record<string, number> = {};
    let videoTfdt = 0;
    for (const r of rungs) {
      const ts = timescaleOf(path.join(dir, r, 'init.mp4'));
      const pl = playlist(path.join(dir, r, 'index.m3u8'));
      assert.ok(pl.ended && pl.segs.length > 1, `${label} ${r} ended`);
      let sum = 0;
      let first0 = 0;
      pl.segs.forEach((seg, k) => {
        const t = segTimes(path.join(dir, r, seg.uri), ts);
        if (k === 0) { first0 = t.first; firsts[r] = t.first; if (r === 'original') videoTfdt = t.tfdt; }
        const off = t.first - first0 - sum;
        assert.ok(Math.abs(off) <= FRAME, `${label} ${r} seg ${k}: first pts ${t.first - first0} vs EXTINF sum ${sum}`);
        sum += seg.dur;
      });
    }
    // hls.js maps the video's first tfdt to element time 0; players map movie = element + offset.
    const movieOfFirstFrame = firsts.original - videoTfdt + st.offset;
    const expected = s.video - s.format;
    assert.ok(Math.abs(movieOfFirstFrame - expected) <= FRAME, `${label}: first frame at movie ${movieOfFirstFrame}, source ${expected}`);
    for (const n of [0, 1]) {
      const got = firsts[`audio-${n}`] - firsts.original;
      const want = s.audio[n] - s.video;
      assert.ok(Math.abs(got - want) <= FRAME, `${label} audio-${n} vs video ${got}, source ${want}`);
    }
  }

  for (const [label, name] of [
    ['copy from 0', 'copy0.mkv'], ['copy, video 1.5 s late', 'copyLate.mkv'], ['copy from 10 s', 'copy10.mkv'],
    ['encode from 0', 'enc0.mkv'], ['encode, video 1.5 s late', 'encLate.mkv'], ['encode from 10 s', 'enc10.mkv'],
  ] as const) {
    test(`movie time: ${label}`, { timeout: 120_000 }, async () => {
      const q = freshQueue();
      const h = q.need(ids[name], ['original', 'audio-0', 'audio-1'], { priority: 'party' });
      await ready(h);
      assert.equal(spawned.length <= 1, true);
      checkMovieTime(dirOfHandle(h), file(name), label);
      h.release();
    });
  }

  test('the edge counts only listed segments, never a .tmp one, and a target duration', { timeout: 120_000 }, async () => {
    const q = freshQueue();
    readRate = 4;
    const h2 = q.need(ids['copyB.mkv'], ['original', 'audio-1'], { priority: 'party' });
    let sawTmp = false;
    let samples = 0;
    let lastEdge = 0;
    let maxSpeed = 0;
    while (h2.status().state !== 'ready') {
      const s = h2.status();
      if (s.state === 'failed') assert.fail(s.error);
      maxSpeed = Math.max(maxSpeed, s.speed);
      if (s.name) {
        const dir = dirOfHandle(h2);
        for (const r of ['original', 'audio-1']) {
          const edge = s.edge[r] ?? 0;
          if (edge === 0) continue;
          const names = fs.readdirSync(path.join(dir, r));
          if (names.some((x) => x.endsWith('.tmp'))) sawTmp = true;
          const pl = playlist(path.join(dir, r, 'index.m3u8'));
          // Every listed segment is a complete file; the edge is no more than what the playlist lists now.
          for (const seg of pl.segs) assert.ok(names.includes(seg.uri), `${seg.uri} listed and present`);
          assert.ok(edge <= pl.segs.reduce((a, x) => a + x.dur, 0) + 1e-6, `${r} edge ${edge}`);
          assert.ok(s.targetDuration[r] > 0);
          if (r === 'original') { assert.ok(edge >= lastEdge); lastEdge = edge; }
          samples++;
        }
      }
      await sleep(50);
    }
    assert.ok(samples > 5, `watched the edge grow (${samples})`);
    assert.ok(sawTmp, 'FFmpeg wrote .tmp segments');
    // Read at 4x: about 4 movie seconds per wall second.
    assert.ok(maxSpeed > 1 && maxSpeed < 10, `speed ${maxSpeed}`);
    h2.release();
  });

  test('RF3: killed mid-job, the rungs read as incomplete and the next need starts them over', { timeout: 120_000 }, async () => {
    let q = freshQueue();
    readRate = 2;
    const h = q.need(ids['copyRF3.mkv'], ['original', 'audio-1'], { priority: 'party' });
    await until('some edge', () => (h.status().edge.original ?? 0) >= 4);
    const dir = dirOfHandle(h);
    const firstChild = spawned[0].child;
    // The server dies: FFmpeg is killed, and a new process has a new queue.
    firstChild.kill('SIGKILL');
    queue.resetPrepQueue();
    await until('ffmpeg gone', () => firstChild.exitCode !== null || firstChild.signalCode !== null);
    const st = store.readState(dir)!;
    assert.ok(st, 'state.json exists');
    assert.notEqual(st.complete.original, true);
    assert.notEqual(st.complete['audio-1'], true);
    const before = playlist(path.join(dir, 'original', 'index.m3u8'));
    assert.equal(before.ended, false);

    q = queue.prepQueue();
    readRate = 0;
    const again = q.need(ids['copyRF3.mkv'], ['original', 'audio-1'], { priority: 'party' });
    await ready(again);
    assert.equal(spawned.length, 2, 'started over');
    assert.deepEqual(again.status().complete, { original: true, 'audio-1': true });
    assert.equal(store.readState(dir)!.complete.original, true);
    again.release();
  });

  test('RF1: a fingerprint change stops the job; the old complete rung stays complete and servable', { timeout: 120_000 }, async () => {
    const q = freshQueue();
    const first = q.need(ids['copyRF1.mkv'], ['original', 'audio-0'], { priority: 'party' });
    await ready(first);
    const dir = dirOfHandle(first);
    const listed = playlist(path.join(dir, 'original', 'index.m3u8'));

    store.setPrepDeps({ fingerprintMs: 200 });
    readRate = 1;
    const more = q.need(ids['copyRF1.mkv'], ['audio-1'], { priority: 'party' });
    await until('audio-1 running', () => more.status().state === 'running' && (more.status().edge['audio-1'] ?? 0) > 0);
    const child = spawned.at(-1)!.child;
    const t = new Date(Date.now() + 5000);
    fs.utimesSync(file('copyRF1.mkv'), t, t);
    await until('stopped', () => more.status().state === 'failed', 10_000);
    assert.match(more.status().error ?? '', /changed/i);
    await until('ffmpeg gone', () => child.exitCode !== null || child.signalCode !== null, 5000);

    const st = store.readState(dir)!;
    assert.equal(st.complete.original, true);
    assert.equal(st.complete['audio-0'], true);
    assert.notEqual(st.complete['audio-1'], true);
    const now = playlist(path.join(dir, 'original', 'index.m3u8'));
    assert.deepEqual(now, listed);
    for (const seg of now.segs) assert.ok(fs.existsSync(path.join(dir, 'original', seg.uri)));
    assert.equal(first.status().state, 'ready', 'the holder of the complete rungs still has them');

    // A new need is for the new fingerprint, in another folder.
    const fresh = q.need(ids['copyRF1.mkv'], ['original'], { priority: 'party' });
    await until('resolved', () => !!fresh.status().name);
    assert.notEqual(fresh.status().name, first.status().name);
    fresh.release();
    first.release();
    more.release();
    await q.whenIdle();
  });
});

describe('queue', () => {
  test('two titles run one after the other, in priority then request order', { timeout: 180_000 }, async () => {
    const q = freshQueue();
    readRate = 8;
    const first = q.need(ids['copyC.mkv'], ['original'], { priority: 'next' });
    await until('first running', () => first.status().state === 'running');
    const next = q.need(ids['copyD.mkv'], ['original'], { priority: 'next' });
    const ahead = q.need(ids['copy10.mkv'], ['low'], { priority: 'ahead' });
    const party = q.need(ids['copyLate.mkv'], ['low'], { priority: 'party' });
    await sleep(300);
    assert.equal(next.status().state, 'queued');
    assert.equal(party.status().state, 'queued');
    readRate = 0;
    for (const h of [first, next, ahead, party]) await ready(h, 120_000);
    assert.equal(maxLiveVideo, 1, 'never two video jobs');
    const order = spawned.map((s) => path.basename(String(s.opts.cwd)).split('-')[0]);
    assert.deepEqual(order, [ids['copyC.mkv'], ids['copyLate.mkv'], ids['copy10.mkv'], ids['copyD.mkv']].map(String));
    for (let i = 1; i < spawned.length; i++) assert.ok(spawned[i].at >= spawned[i - 1].exitAt!, 'one after the other');
    for (const h of [first, next, ahead, party]) h.release();
  });

  test('an audio need beside a running video job runs at once; another video need waits', { timeout: 180_000 }, async () => {
    const q = freshQueue();
    readRate = 2;
    const video = q.need(ids['copyD.mkv'], ['low'], { priority: 'party' }); // copyD's original is complete; low was not asked
    await until('video running', () => video.status().state === 'running');
    const audio = q.need(ids['copyD.mkv'], ['audio-1'], { priority: 'party' });
    const other = q.need(ids['copyC.mkv'], ['low'], { priority: 'party' });
    await until('audio running', () => audio.status().state === 'running', 10_000);
    assert.equal(spawned.length, 2);
    const a = ffArgs(spawned[1]);
    assert.ok(a.includes('audio-1/index.m3u8') && !a.some((x) => x === 'low/index.m3u8' || x === 'original/index.m3u8'), a.join(' '));
    assert.equal(spawned[1].video, false);
    assert.equal(other.status().state, 'queued');
    readRate = 0;
    await ready(audio);
    await ready(video);
    await ready(other);
    assert.equal(maxLiveVideo, 1);
    assert.ok(spawned[2].at >= spawned[0].exitAt!);
    for (const h of [video, audio, other]) h.release();
  });

  test('release by the last holder drops a queued job; a running one keeps going', { timeout: 120_000 }, async () => {
    const q = freshQueue();
    readRate = 4;
    const running = q.need(ids['copyA.mkv'], ['low'], { priority: 'party' });
    await until('running', () => running.status().state === 'running');
    const queued1 = q.need(ids['copyB.mkv'], ['low'], { priority: 'party' });
    const queued2 = q.need(ids['copyB.mkv'], ['low'], { priority: 'party' });
    queued1.release();
    running.release();
    await sleep(300);
    assert.equal(spawned.length, 1);
    queued2.release();
    readRate = 0;
    await q.whenIdle();
    assert.equal(spawned.length, 1, 'the queued job was dropped');
    assert.equal(spawned[0].child.exitCode, 0, 'the running job finished');
    assert.equal(store.readState(path.join(store.prepareRoot(), running.status().name!))!.complete.low, true);
  });

  test('importing the queue module again (fresh module cache) gives the same queue', () => {
    const q = queue.prepQueue();
    // tsx may have loaded it as ESM: a require() after clearing the CJS cache evaluates it anew either way.
    for (const k of Object.keys(require.cache)) if (/[\\/]lib[\\/](prepare|media)[\\/]/.test(k)) delete require.cache[k];
    const again = require('../../lib/prepare/queue') as Queue;
    assert.notEqual(again, queue, 'a fresh module');
    assert.equal(again.prepQueue(), q);
  });
});

describe('priority', () => {
  test('Linux spawns through nice -n 10; Windows sets PRIORITY_BELOW_NORMAL; both hide the window', () => {
    const calls: { cmd: string; args: string[]; opts: SpawnOptions }[] = [];
    const prios: [number, number][] = [];
    const fake = (cmd: string, args: string[], opts: SpawnOptions) => { calls.push({ cmd, args, opts }); return { pid: 4242, on() { return this; } } as unknown as ChildProcess; };
    store.setPrepDeps({ spawn: fake as never, platform: 'linux', niceAvailable: true, setPriority: (pid: number, p: number) => { prios.push([pid, p]); } });
    job.lowPrioritySpawn('/x/ffmpeg', ['-i', 'a'], { cwd: '/d' });
    assert.deepEqual([calls[0].cmd, calls[0].args], ['nice', ['-n', '10', '/x/ffmpeg', '-i', 'a']]);
    assert.equal(calls[0].opts.windowsHide, true);
    assert.deepEqual(prios, []);

    store.setPrepDeps({ platform: 'linux', niceAvailable: false });
    job.lowPrioritySpawn('/x/ffmpeg', ['-i', 'a'], { cwd: '/d' });
    assert.equal(calls[1].cmd, '/x/ffmpeg');
    assert.deepEqual(prios, [[4242, 10]]);

    store.setPrepDeps({ platform: 'win32' });
    job.lowPrioritySpawn('C:\\ff\\ffmpeg.exe', ['-i', 'a'], { cwd: 'C:\\d' });
    assert.equal(calls[2].cmd, 'C:\\ff\\ffmpeg.exe');
    assert.equal(calls[2].opts.windowsHide, true);
    assert.deepEqual(prios[1], [4242, os.constants.priority.PRIORITY_BELOW_NORMAL]);
    store.setPrepDeps({ platform: process.platform, niceAvailable: undefined, setPriority: undefined, spawn: trackingSpawn as never });
  });

  test('on this machine the running FFmpeg has nice 10', { skip: process.platform !== 'linux', timeout: 60_000 }, async () => {
    const q = freshQueue();
    readRate = 2;
    const h = q.need(ids['copyC.mkv'], ['audio-1'], { priority: 'party' });
    await until('running', () => h.status().state === 'running' && spawned.length === 1);
    const stat = fs.readFileSync(`/proc/${spawned[0].child.pid}/stat`, 'utf8');
    const nice = parseInt(stat.slice(stat.lastIndexOf(')') + 2).split(' ')[16], 10);
    assert.equal(nice, 10);
    h.release();
    queue.resetPrepQueue();
  });
});

describe('disk', () => {
  const GB = 1024 ** 3;
  const MB = 1024 ** 2;
  let diskRoot = '';
  let capacity = 0;
  let clock = 1_000_000;
  const du = (d: string): number => fs.readdirSync(d, { withFileTypes: true }).reduce((a, e) => a + (e.isDirectory() ? du(path.join(d, e.name)) : fs.statSync(path.join(d, e.name)).size), 0);
  function fakeStatfs() {
    return async () => ({ bsize: 4096, bavail: Math.floor((capacity - du(diskRoot)) / 4096) }) as never;
  }
  function makeDir(name: string, bytes: number) {
    const d = path.join(diskRoot, name);
    fs.mkdirSync(path.join(d, 'original'), { recursive: true });
    fs.writeFileSync(path.join(d, 'original', 'seg_0.m4s'), Buffer.alloc(bytes));
    fs.writeFileSync(path.join(d, 'state.json'), JSON.stringify({ recipe: 1, duration: 1, offset: 0, startedAt: 0, complete: {}, edge: {}, targetDuration: {} }));
    return d;
  }
  function setup(limitMb: number, minFreeMb: number, cap: number) {
    queue.resetPrepQueue();
    diskRoot = fs.mkdtempSync(path.join(root, 'disk-'));
    db.setConfig('prepare_dir', diskRoot);
    db.setConfig('prepare_disk_limit_gb', String(limitMb * MB / GB));
    db.setConfig('prepare_min_free_gb', String(minFreeMb * MB / GB));
    capacity = cap;
    store.setPrepDeps({ statfs: fakeStatfs(), now: () => clock, rm: undefined });
    store.forgetUsage();
  }
  after(() => {
    db.setConfig('prepare_dir', path.join(root, 'prepared'));
    db.setConfig('prepare_disk_limit_gb', null);
    db.setConfig('prepare_min_free_gb', null);
    store.setPrepDeps({ statfs: undefined, now: undefined, rm: undefined });
  });

  test('estimate: copy = source size, encode 8 Mbps, low 2.2 Mbps, audio 128 kbps', async () => {
    const copy = await probe.probe(file('copy0.mkv'));
    const enc = await probe.probe(file('enc0.mkv'));
    const size = fs.statSync(file('copy0.mkv')).size;
    const d = copy.duration;
    assert.equal(store.estimate(copy, ['original'], size), size);
    assert.equal(Math.round(store.estimate(enc, ['original'], size)), Math.round(8e6 / 8 * enc.duration));
    assert.equal(Math.round(store.estimate(copy, ['low', 'audio-0', 'audio-1'], size)), Math.round((2.2e6 + 2 * 128e3) / 8 * d));
  });

  test('ensureSpace evicts least recently used first, never one in use, and only prepared folders', async () => {
    setup(3, 0, 100 * MB);
    const a = makeDir('1-s1m1v1', MB);
    const b = makeDir('2-s1m1v1', MB);
    const c = makeDir('3-s1m1v1', MB);
    const held = makeDir('4-s1m1v1', MB);
    const served = makeDir('5-s1m1v1', MB);
    fs.mkdirSync(path.join(diskRoot, 'photos'));
    fs.writeFileSync(path.join(diskRoot, 'photos', 'x.jpg'), Buffer.alloc(MB));
    clock = 1_000_000;
    store.touch(held); clock += 10;
    store.touch(served); clock += 10;
    store.touch(a); clock += 10;
    store.touch(c); clock += 10;
    store.touch(b); clock += 10;
    const unhold = store.hold(held);
    store.markServed(served);
    clock += 30_000; // served 30 s ago: still in use
    // 5 MB used, limit 3 MB, 1.5 MB wanted: a and c go (oldest not in use); b stays.
    await store.ensureSpace(1.5 * MB);
    assert.deepEqual([a, c].map((d) => fs.existsSync(d)), [false, false]);
    assert.deepEqual([b, held, served].map((d) => fs.existsSync(d)), [true, true, true]);
    assert.ok(fs.existsSync(path.join(diskRoot, 'photos', 'x.jpg')), 'not a prepared folder');
    // Served more than 60 s ago, it can go.
    clock += 31_000;
    await store.ensureSpace(2.5 * MB);
    assert.equal(fs.existsSync(served), false);
    assert.equal(fs.existsSync(held), true);
    unhold();
  });

  test('ensureSpace throws DiskFull when free space would drop under the minimum', async () => {
    setup(1000, 10, 12 * MB); // limit is no issue; 10 MB must stay free on a 12 MB disk
    const a = makeDir('1-s1m1v1', MB);
    const unhold = store.hold(a);
    await assert.rejects(store.ensureSpace(1.5 * MB), (e: Error) => e instanceof store.DiskFull);
    assert.equal(fs.existsSync(a), true, 'in use: not removed');
    unhold();
    // Not in use: removing it makes room for 1.5 MB (12 - 10 - 1.5 > 0 once it is gone).
    await store.ensureSpace(1.5 * MB);
    assert.equal(fs.existsSync(a), false);
  });

  test('a removal that hits EBUSY leaves the folder for the next pass', async () => {
    setup(2, 0, 100 * MB);
    const a = makeDir('1-s1m1v1', MB);
    const b = makeDir('2-s1m1v1', MB);
    const c = makeDir('3-s1m1v1', MB);
    store.touch(a); clock += 10; store.touch(b); clock += 10; store.touch(c); clock += 10;
    const tried: string[] = [];
    store.setPrepDeps({
      rm: (async (p: string, o: fs.RmOptions) => {
        tried.push(path.basename(p));
        if (p === a) throw Object.assign(new Error('busy'), { code: 'EBUSY' });
        return fs.promises.rm(p, o);
      }) as never,
    });
    await store.ensureSpace(MB); // 3 used + 1 > 2: two must go; a is busy, so b and c go
    assert.deepEqual(tried.slice(0, 3), ['1-s1m1v1', '2-s1m1v1', '3-s1m1v1']);
    assert.equal(fs.existsSync(a), true);
    assert.equal(fs.existsSync(b) || fs.existsSync(c), false);
    store.setPrepDeps({ rm: undefined });
    await store.ensureSpace(2 * MB);
    assert.equal(fs.existsSync(a), false, 'removed on the next pass');
  });

  test('lastUsed is kept in used.json, never in state.json', async () => {
    setup(1000, 0, 100 * MB);
    const a = makeDir('7-s1m1v1', MB);
    clock = 5_000_000;
    store.touch(a);
    await store.flushUsed();
    const used = JSON.parse(fs.readFileSync(path.join(diskRoot, 'used.json'), 'utf8'));
    assert.equal(used['7-s1m1v1'], 5_000_000);
    assert.equal('lastUsed' in JSON.parse(fs.readFileSync(path.join(a, 'state.json'), 'utf8')), false);
  });

  test('RF2: a job hitting ENOSPC fails, marks nothing complete, and is not retried', { timeout: 60_000 }, async () => {
    setup(1000, 0, 100 * 1024 * MB);
    queue.resetPrepQueue();
    let calls = 0;
    // FFmpeg running out of disk: a playlist with one segment, then the muxer's error.
    const fakeFfmpeg = (_cmd: string, _args: string[], opts: SpawnOptions) => {
      calls++;
      const script = `
        const fs = require('fs');
        fs.mkdirSync('original', { recursive: true });
        fs.writeFileSync('original/init.mp4', '');
        fs.writeFileSync('original/seg_0.m4s', '');
        fs.writeFileSync('original/index.m3u8', '#EXTM3U\\n#EXT-X-TARGETDURATION:7\\n#EXTINF:7.0,\\nseg_0.m4s\\n');
        setTimeout(() => { process.stderr.write('[hls @ 0x1] Error writing segment: No space left on device\\n'); process.exit(1); }, 300);`;
      return realSpawn(process.execPath, ['-e', script], { ...opts, stdio: ['ignore', 'pipe', 'pipe'] });
    };
    store.setPrepDeps({ spawn: fakeFfmpeg as never, pollMs: 50 });
    const q = queue.prepQueue();
    const h = q.need(ids['nospace.mkv'], ['original'], { priority: 'party' });
    await until('failed', () => h.status().state === 'failed', 20_000);
    assert.match(h.status().error ?? '', /disk full|no space/i);
    const st = store.readState(path.join(diskRoot, h.status().name!))!;
    assert.notEqual(st.complete.original, true);
    await sleep(500);
    const again = q.need(ids['nospace.mkv'], ['original'], { priority: 'party' });
    await until('resolved', () => again.status().state !== 'queued', 5000);
    assert.equal(again.status().state, 'failed');
    await sleep(500);
    assert.equal(calls, 1, 'not retried');
    h.release();
    again.release();
    store.setPrepDeps({ spawn: trackingSpawn as never, pollMs: 100 });
  });
});

describe('settings', () => {
  test('/api/config reads and writes the three preparation settings', async () => {
    const route = await import('../../app/(main)/api/config/route');
    db.setConfig('prepare_dir', null);
    let body = await (await route.GET()).json();
    assert.equal(body.prepareDiskLimitGb, 50);
    assert.equal(body.prepareMinFreeGb, 10);
    assert.equal(body.prepareDir, path.join(data, 'prepared'));
    const dir = path.join(root, 'elsewhere');
    const post = (b: unknown) => route.POST(new Request('http://localhost/api/config', { method: 'POST', body: JSON.stringify(b) }) as never);
    assert.equal((await post({ prepareDiskLimitGb: 80, prepareMinFreeGb: 5, prepareDir: dir })).status, 200);
    body = await (await route.GET()).json();
    assert.deepEqual([body.prepareDiskLimitGb, body.prepareMinFreeGb, body.prepareDir], [80, 5, dir]);
    assert.equal(store.prepareRoot(), dir);
    assert.equal((await post({ prepareDiskLimitGb: -1 })).status, 400);
    assert.equal((await post({ prepareDir: 'relative/dir' })).status, 400);
    assert.equal((await post({ prepareDir: '' })).status, 200, 'empty restores the default');
    assert.equal(store.prepareRoot(), path.join(data, 'prepared'));
    db.setConfig('prepare_dir', path.join(root, 'prepared'));
    db.setConfig('prepare_disk_limit_gb', null);
    db.setConfig('prepare_min_free_gb', null);
  });
});
