// The real production server (`npm run start`) built from a copy of the repository at .rig/app, with its
// own port, data folder and TMPDIR. The running server on 2886, data/ and .next are never touched.
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { monitorEventLoopDelay } from 'node:perf_hooks';
import { spawn, execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { RIG_DIR } from './clip.mjs';
import { track, stop, trackDir, forgetDir } from './reap.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
export const ROOT = path.resolve(here, '../../..');
export const APP = path.join(RIG_DIR, 'app');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Not needed to build or run the server; leaving them out keeps the copy small and the hash stable.
const SKIP = /^(application|docs|assets|build|tests|\.github|\.superpowers|\.claude)\/|\.(db|ipk)$|^(server_log\.txt|test\.srt)$/;

/** Files git lists as tracked or unignored, as they are on disk now. */
function sourceFiles() {
  const out = execFileSync('git', ['ls-files', '-co', '--exclude-standard', '-z'], { cwd: ROOT, encoding: 'utf8', maxBuffer: 1 << 26 });
  return out.split('\0').filter((f) => f && !SKIP.test(f) && fs.existsSync(path.join(ROOT, f)) && fs.statSync(path.join(ROOT, f)).isFile());
}

function syncApp(files) {
  const hash = crypto.createHash('sha256');
  const keep = new Set(files);
  for (const f of files) {
    const data = fs.readFileSync(path.join(ROOT, f));
    hash.update(f).update('\0').update(data).update('\0');
    const dest = path.join(APP, f);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    if (!fs.existsSync(dest) || !fs.readFileSync(dest).equals(data)) fs.writeFileSync(dest, data);
  }
  // Drop files that are no longer in the repository, keeping build output.
  const walk = (dir) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const rel = path.relative(APP, path.join(dir, e.name));
      if (rel === '.next' || rel === '.source-hash') continue;
      if (e.isDirectory()) walk(path.join(dir, e.name));
      else if (!keep.has(rel)) fs.rmSync(path.join(dir, e.name));
    }
  };
  walk(APP);
  return hash.digest('hex');
}

function cleanEnv(extra) {
  const env = { ...process.env, NEXT_TELEMETRY_DISABLED: '1', FFMPEG_PATH: 'ffmpeg', FFPROBE_PATH: 'ffprobe', ...extra };
  delete env.HOSTNAME;
  delete env.NODE_ENV;
  delete env.NODE_TEST_CONTEXT;
  delete env.npm_lifecycle_event;
  return env;
}

const freePort = () => new Promise((resolve) => {
  const s = net.createServer().listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)); });
});

function run(cmd, args, options) {
  return new Promise((resolve, reject) => {
    const child = track(spawn(cmd, args, { ...options, detached: true }));
    let out = '';
    for (const s of [child.stdout, child.stderr]) s.on('data', (d) => { out += d; });
    child.once('error', reject);
    child.once('exit', (code) => (code === 0 ? resolve(out) : reject(new Error(`${cmd} ${args.join(' ')} exited ${code}\n${out.slice(-3000)}`))));
  });
}

/** Builds .rig/app when the sources changed since the last build (or when `force`). */
async function ensureBuild(env, force) {
  fs.mkdirSync(APP, { recursive: true });
  const hash = syncApp(sourceFiles());
  const stamp = path.join(APP, '.source-hash');
  const current = fs.existsSync(stamp) && fs.readFileSync(stamp, 'utf8') === hash && fs.existsSync(path.join(APP, '.next/BUILD_ID'));
  if (current && !force) return false;
  fs.rmSync(stamp, { force: true });
  await run('npm', ['run', 'build'], { cwd: APP, env });
  fs.writeFileSync(stamp, hash);
  return true;
}

/**
 * startRigServer({ clips, series }) -> { origin, lanOrigin, port, ids, log(), restart(), close(), cpuLag(), built }
 * `clips` are file paths; `ids` maps each file name to its media id. `series` (files among `clips`, in order) are seeded as
 * episodes 1, 2, ... of season 1 of the show "Rig Series" instead of as films. `force` rebuilds even if unchanged.
 */
export async function startRigServer({ clips = [], series = [], force = false } = {}) {
  const dir = trackDir(fs.mkdtempSync(path.join(os.tmpdir(), 'vidlock-rig-')));
  const data = path.join(dir, 'data');
  const tmp = path.join(dir, 'tmp');
  fs.mkdirSync(data); fs.mkdirSync(tmp);
  const port = await freePort();
  const media = clips.length ? path.dirname(path.resolve(clips[0])) : dir;
  const env = cleanEnv({ VIDLOCK_DATA_PATH: data, TMPDIR: tmp, LOCAL_MEDIA_PATH: media, PORT: String(port) });

  const built = await ensureBuild(env, force);

  const seed = path.join(dir, 'seed.ts');
  fs.writeFileSync(seed, `
    import { upsertMedia, getAllMedia } from ${JSON.stringify(path.join(APP, 'lib/db'))};
    const base = { source: 'local' as const, type: 'movie' as const, year: 2020, season: null, episode_start: null, episode_end: null,
      omdb_id: null, poster: null, backdrop: null, backdrop_url: null, overview: 'rig', rating: '7/10', genres: 'Drama',
      runtime: 1, available: 1, fetched_at: null, omdb_confirmed: 1 };
    const series: string[] = ${JSON.stringify(series.map((c) => path.resolve(c)))};
    for (const file of ${JSON.stringify(clips.map((c) => path.resolve(c)))}) {
      const filename = file.split('/').pop()!;
      const episode = series.indexOf(file) + 1;
      if (episode > 0) upsertMedia({ ...base, type: 'show', season: 1, episode_start: episode, episode_end: episode, filename, title: 'Rig Series', filepath: file });
      else upsertMedia({ ...base, filename, title: 'Rig ' + filename, filepath: file });
    }
    console.log('IDS' + JSON.stringify(Object.fromEntries(getAllMedia().map((m) => [m.filename, m.id]))));
  `);
  const seeded = await run(path.join(ROOT, 'node_modules/.bin/tsx'), [seed], { env, cwd: APP });
  const ids = JSON.parse(/IDS(\{.*\})/.exec(seeded)[1]);

  const histogram = monitorEventLoopDelay({ resolution: 10 });
  histogram.enable();
  let child = null;
  let output = '';

  async function boot() {
    child = track(spawn('npm', ['run', 'start'], { env, cwd: APP, detached: true }));
    for (const s of [child.stdout, child.stderr]) s.on('data', (d) => { output += d; if (output.length > 200000) output = output.slice(-100000); });
    const origin = `http://127.0.0.1:${port}`;
    for (let i = 0; i < 480; i++) {
      if (child.exitCode !== null) break;
      if (await fetch(`${origin}/api/system-info`).then((r) => r.ok, () => false)) return;
      await sleep(250);
    }
    await stop(child);
    throw new Error(`Rig server did not start:\n${output.slice(-2000)}`);
  }
  await boot();

  const lan = Object.values(os.networkInterfaces()).flat().find((i) => i && i.family === 'IPv4' && !i.internal);
  return {
    origin: `http://127.0.0.1:${port}`,
    lanOrigin: `http://${lan ? lan.address : '127.0.0.1'}:${port}`,
    port, ids, built,
    pid: () => child.pid,
    log: () => output,
    /** Worst event-loop delay of this process, in ms, since the last call. */
    cpuLag() { const worst = histogram.max / 1e6; histogram.reset(); return Math.round(worst); },
    async restart() { await stop(child); await boot(); },
    async close() {
      histogram.disable();
      await stop(child);
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
      forgetDir(dir);
    },
  };
}
