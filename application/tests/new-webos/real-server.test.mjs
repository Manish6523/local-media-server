// End to end, headless: the production server (`npm run start`) with its own data, the web app it
// serves, and the TV app opened from disk (file://, origin "null") the way a packaged app runs.
// Needs `npm ci` and `npm run build` at the repository root first.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawn, execFileSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { APP_DIR, launch, sleep } from './harness.mjs';

const ROOT = process.env.VIDLOCK_ROOT || path.resolve(APP_DIR, '../..');
const built = fs.existsSync(path.join(ROOT, '.next/BUILD_ID'));
const opts = { skip: built ? false : 'run `npm run build` at the repository root first' };
let dir, server, origin, ids, tvToken, output = '';

const freePort = () => new Promise((resolve) => {
  const s = net.createServer().listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)); });
});
const stopServer = () => { try { process.kill(-server.pid, 'SIGKILL'); } catch { /* already gone */ } };

before(async () => {
  if (!built) return;
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vidlock-real-'));
  const media = path.join(dir, 'media');
  for (const d of [media, 'data', 'tmp'].map((d) => path.resolve(dir, d))) fs.mkdirSync(d, { recursive: true });
  const clip = (file, audio) => execFileSync('ffmpeg', ['-y', '-v', 'error', '-f', 'lavfi', '-i', 'testsrc=s=320x180:r=10:d=40',
    '-f', 'lavfi', '-i', 'sine=d=40', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-g', '20', '-c:a', audio, path.join(media, file)]);
  clip('direct.mp4', 'aac');
  clip('needs-hls.mkv', 'ac3');
  fs.writeFileSync(path.join(media, 'direct.en.srt'), '1\n00:00:00,000 --> 00:00:39,000\nHello from the real server\n');
  fs.writeFileSync(path.join(dir, 'outside.srt'), 'secret');

  const env = { ...process.env, VIDLOCK_DATA_PATH: path.join(dir, 'data'), TMPDIR: path.join(dir, 'tmp'), LOCAL_MEDIA_PATH: media,
    FFMPEG_PATH: 'ffmpeg', FFPROBE_PATH: 'ffprobe', NEXT_TELEMETRY_DISABLED: '1', PORT: String(await freePort()) };
  delete env.HOSTNAME;
  delete env.NODE_ENV;
  delete env.NODE_TEST_CONTEXT;
  const seed = path.join(dir, 'seed.ts');
  fs.writeFileSync(seed, `
    import { upsertMedia, getAllMedia } from ${JSON.stringify(path.join(ROOT, 'lib/db'))};
    const base = { source: 'local' as const, type: 'movie' as const, year: 2020, season: null, episode_start: null, episode_end: null,
      omdb_id: null, poster: null, backdrop: null, backdrop_url: null, overview: 'x', rating: '7/10', genres: 'Drama',
      runtime: 1, available: 1, fetched_at: null, omdb_confirmed: 1 };
    for (const [filename, title] of [['direct.mp4', 'Direct Movie'], ['needs-hls.mkv', 'Surround Movie']])
      upsertMedia({ ...base, filename, title, filepath: ${JSON.stringify(media)} + '/' + filename });
    console.log('IDS' + JSON.stringify(Object.fromEntries(getAllMedia().map((m) => [m.filename, m.id]))));
  `);
  const seeded = execFileSync(path.join(ROOT, 'node_modules/.bin/tsx'), [seed], { env, cwd: ROOT, encoding: 'utf8' });
  ids = JSON.parse(/IDS(\{.*\})/.exec(seeded)[1]);

  server = spawn('npm', ['run', 'start'], { env, cwd: ROOT, detached: true });
  process.on('exit', stopServer);
  for (const s of [server.stdout, server.stderr]) s.on('data', (d) => { output += d; });
  origin = `http://127.0.0.1:${env.PORT}`;
  for (let i = 0; i < 240; i++) {
    if (await fetch(`${origin}/api/system-info`).then((r) => r.ok, () => false)) break;
    await sleep(250);
  }
  if (!(await fetch(`${origin}/api/system-info`).then((r) => r.ok, () => false))) throw new Error(`Server did not start:\n${output.slice(-2000)}`);
  // The TV app works only once paired: pair it the way the PC settings page and the TV do.
  const { code } = await (await fetch(`${origin}/api/tv-pair/code`, { method: 'POST' })).json();
  ({ token: tvToken } = await (await fetch(`${origin}/api/tv-pair`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ code, name: 'Test TV' })
  })).json());
}, { timeout: 120000 });

after(async () => {
  if (!server) return;
  const exited = new Promise((r) => server.once('exit', r));
  stopServer();
  await exited;
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

async function withPage(fn) {
  const page = await launch(origin, { tvToken });
  try { await fn(page); } finally { await page.close(); }
}

/** Opens a TV page from disk and waits for it to load. */
async function openTv(page, file) {
  await page.cdp('Page.navigate', { url: pathToFileURL(path.join(APP_DIR, 'index.html')).href.replace('index.html', file) });
  await page.waitFor(`location.protocol === 'file:' && location.pathname.endsWith(${JSON.stringify('/' + file.split('?')[0])}) && document.readyState === 'complete'`, 15000);
}

test('web: pages are served by the production build', opts, async () => {
  for (const p of ['/', '/movies', `/player/${ids['direct.mp4']}`]) {
    assert.equal((await fetch(origin + p)).status, 200, p);
  }
});

test('web: the player plays a file', opts, () => withPage(async (page) => {
  await page.goto(`player/${ids['direct.mp4']}`);
  await page.waitFor("document.querySelector('video') && document.querySelector('video').currentTime > 1", 20000);
  assert.deepEqual(page.errors, []);
}));

test('web: subtitle route serves the library and nothing else', opts, async () => {
  const get = (p) => fetch(`${origin}/api/subtitle-file?path=${encodeURIComponent(p)}`).then((r) => r.status);
  assert.equal(await get(path.join(dir, 'media/direct.en.srt')), 200);
  assert.equal(await get(path.join(dir, 'outside.srt')), 403);
  assert.equal(await get('/etc/passwd'), 403);
});

test('TV from disk: home lists the real library', opts, () => withPage(async (page) => {
  await openTv(page, 'index.html');
  await page.waitFor("document.querySelectorAll('.media-card').length >= 2", 15000);
  await page.waitFor("document.getElementById('sidebar-status-dot').className.indexOf('emerald') !== -1");
  assert.equal(await page.eval("!!document.getElementById('load-error')"), false);
  assert.deepEqual(page.errors, []);
}));

test('TV from disk: every page opens without errors', opts, () => withPage(async (page) => {
  for (const file of ['movies.html', 'series.html', 'favorites.html', 'search.html', 'settings.html', `detail.html?id=${ids['direct.mp4']}`]) {
    await openTv(page, file);
    await sleep(600);
    assert.equal(await page.eval("!!document.getElementById('load-error')"), false, file);
    assert.deepEqual(page.errors, [], file);
  }
}));

test('TV from disk: direct playback, subtitles, and progress saved on the server', opts, () => withPage(async (page) => {
  const id = ids['direct.mp4'];
  await openTv(page, `player.html?id=${id}`);
  await page.waitFor("document.getElementById('tv-video').currentTime > 1", 20000);
  await page.waitFor('playerApp.availableSubtitles.length === 1');
  await page.eval('playerApp.selectSubtitleTrack(0)');
  await page.waitFor("document.getElementById('player-subtitle-text').innerText.indexOf('Hello from the real server') !== -1");
  await page.eval("document.getElementById('tv-video').currentTime = 20; true");
  await sleep(1500);
  await page.eval('playerApp.flushProgress()');
  const saved = (await (await fetch(`${origin}/api/media`)).json()).find((m) => m.id === id).watch_progress;
  assert.ok(saved >= 20 && saved <= 25, `saved ${saved}`);
}));

test('TV from disk: surround audio plays through real HLS', opts, () => withPage(async (page) => {
  await openTv(page, `player.html?id=${ids['needs-hls.mkv']}`);
  await page.waitFor("playerApp.hlsMode && document.getElementById('tv-video').currentTime > 1", 40000);
  assert.deepEqual(page.errors, []);
}));

test('TV from disk: favorites are saved on the server', opts, () => withPage(async (page) => {
  await openTv(page, `detail.html?id=${ids['direct.mp4']}`);
  await page.waitFor("!!document.getElementById('detail-btn-fav').onclick", 10000);
  await page.eval("document.getElementById('detail-btn-fav').click()");
  await sleep(800);
  const favs = await (await fetch(`${origin}/api/favorites`)).json();
  assert.deepEqual(favs.map((m) => m.id), [ids['direct.mp4']]);
}));
