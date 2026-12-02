'use strict';
/* Development-only browser tests. Fixture media, a plain Socket.IO server and a mocked video pipeline. The party part,
   which ran handlers sliced out of the old server.ts, went with those handlers (the server speaks party:* now). */
const fs = require('fs'), path = require('path'), http = require('http'), assert = require('assert');
const serverRoot = process.env.VIDLOCK_SERVER_SOURCE;
const runtime = process.env.VIDLOCK_NODE_MODULES;
if (!serverRoot || !runtime) throw new Error('Set VIDLOCK_SERVER_SOURCE and VIDLOCK_NODE_MODULES.');
const { chromium } = require(path.join(runtime, 'playwright'));
const { Server } = require(path.join(serverRoot, 'node_modules/socket.io'));
const root = path.resolve(__dirname, '..');
const media = Array.from({ length: 40 }, (_, n) => ({ id: n + 1, title: n < 2 ? 'The Long Way Home' : 'Collection ' + (n + 1),
  type: n < 2 ? 'show' : 'movie', year: 2024, season: 1, episode_start: n + 1, filename: 'Episode ' + (n + 1),
  genres: n % 2 ? 'Drama, Adventure' : 'Science Fiction, Drama', poster: '/posters/fixture.svg', backdrop: '/posters/fixture.svg',
  overview: 'A journey through distant places, unexpected friendships, and the stories that bring us home.',
  runtime: 60, exactDuration: 3600, watch_progress: n === 0 ? 120 : 0, available: 1 }));
const progress = [];
let server, io, browser;
function respond(res, status, type, body) { res.writeHead(status, { 'Content-Type': type, 'Access-Control-Allow-Origin': '*' }); res.end(body); }
function json(res, data) { respond(res, 200, 'application/json', JSON.stringify(data)); }
async function poll(test, label) {
  for (let n = 0; n < 80; n++) { if (await test()) return; await new Promise(r => setTimeout(r, 50)); }
  throw new Error('Timed out: ' + label);
}
async function main() {
  server = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://localhost');
    if (u.pathname.startsWith('/api/')) {
      if (u.pathname === '/api/watch-progress') {
        let body = ''; req.on('data', chunk => body += chunk); req.on('end', () => { progress.push({ method: req.method, body: JSON.parse(body) }); json(res, { success: true }); }); return;
      }
      if (u.pathname === '/api/media') return json(res, u.searchParams.has('id') ? media.find(m => m.id === Number(u.searchParams.get('id'))) : media);
      if (u.pathname === '/api/recently-added') return json(res, media.slice(0, 6));
      if (u.pathname === '/api/continue-watching') return json(res, [media[0]]);
      if (u.pathname === '/api/favorites') return json(res, media.slice(4, 8));
      if (u.pathname === '/api/genres') return json(res, ['Drama', 'Adventure', 'Science Fiction']);
      if (u.pathname === '/api/media-info') return json(res, { container: 'mp4', videoCodec: 'h264', audioCodec: 'aac' });
      if (u.pathname === '/api/audio-tracks') return json(res, [{ index: 0, label: 'English' }, { index: 1, label: 'Hindi' }]);
      if (u.pathname === '/api/subtitles') return json(res, [{ label: 'English captions', url: '/api/subtitle-stream?id=1&track=2' }]);
      if (u.pathname === '/api/subtitle-stream') return respond(res, 200, 'text/vtt', 'WEBVTT\n\n00:02:00.000 --> 00:02:20.000\nHello <b>TV</b>\n');
      return respond(res, 404, 'text/plain', 'fixture route missing');
    }
    if (u.pathname === '/posters/fixture.svg') return respond(res, 200, 'image/svg+xml', '<svg xmlns="http://www.w3.org/2000/svg" width="1200" height="800"><defs><linearGradient id="g"><stop stop-color="#27565d"/><stop offset="1" stop-color="#a1764b"/></linearGradient></defs><path fill="url(#g)" d="M0 0h1200v800H0z"/><circle fill="#d8d0a0" cx="800" cy="240" r="120"/><path fill="#152a34" d="M0 800L400 200 650 600 1000 200 1200 800z"/></svg>');
    let file = path.resolve(root, 'webos-app', '.' + (u.pathname === '/' ? '/index.html' : u.pathname));
    if (!file.startsWith(path.join(root, 'webos-app') + path.sep) || !fs.existsSync(file)) return respond(res, 404, 'text/plain', 'missing');
    respond(res, 200, file.endsWith('.js') ? 'application/javascript' : file.endsWith('.css') ? 'text/css' : 'text/html', fs.readFileSync(file));
  });
  io = new Server(server, { cors: { origin: '*' } });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const base = 'http://127.0.0.1:' + server.address().port;
  browser = await chromium.launch({ executablePath: process.env.VIDLOCK_CHROME || 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe', headless: true });
  const page = await browser.newPage({ viewport: { width: 1920, height: 1080 } });
  const errors = []; page.on('pageerror', e => errors.push(e.message));
  await page.addInitScript(() => {
    // Emulate only media behavior; no codec support is claimed by these tests.
    const proto = HTMLMediaElement.prototype;
    Object.defineProperty(proto, 'src', { get() { return this.getAttribute('data-test-src') || ''; }, set(value) { this.setAttribute('data-test-src', value); } });
    Object.defineProperty(proto, 'duration', { get() { return 3600; } });
    Object.defineProperty(proto, 'readyState', { get() { return 4; } });
    Object.defineProperty(proto, 'currentTime', { get() { return this._time || 0; }, set(t) { this._time = t; this.dispatchEvent(new Event('timeupdate')); setTimeout(() => this.dispatchEvent(new Event('seeked')), 0); } });
    Object.defineProperty(proto, 'paused', { get() { return !this._playing; } });
    Object.defineProperty(proto, 'seekable', { get() { return { length: 1, start() { return 0; }, end() { return 3600; } }; } });
    proto.load = function () { this._time = 0; if (this.getAttribute('data-test-src')) setTimeout(() => { this.dispatchEvent(new Event('loadedmetadata')); this.dispatchEvent(new Event('canplay')); }, 20); };
    proto.play = function () { this._playing = true; this.dispatchEvent(new Event('playing')); return Promise.resolve(); };
    proto.pause = function () { this._playing = false; };
  });
  await page.goto(base);
  await page.locator('input').fill(base); await page.getByRole('button', { name: 'Connect to library' }).click();
  await page.waitForSelector('.card');
  assert.equal(await page.evaluate(() => localStorage.getItem('vidlock_server_url')), base);
  assert.equal(await page.locator('.media-row').count(), 7);
  if (!process.env.VIDLOCK_PLAYER_UI_ONLY) {
  await page.evaluate(() => TVFocus.set(document.querySelector('[data-row="library"]')));
  for (let i = 0; i < 9; i++) await page.keyboard.press('ArrowRight');
  assert((await page.evaluate(() => TVFocus.current().parentNode.scrollLeft)) > 0, 'D-pad scrolls offscreen cards');
  await page.keyboard.press('ArrowDown');
  assert.equal(await page.evaluate(() => TVFocus.current().getAttribute('data-row')), 'genre-0');
  }
  await page.evaluate(() => TVFocus.set(document.querySelector('.hero button')));
  const heroTitle = await page.locator('.hero h1').textContent();
  await page.waitForTimeout(8200);
  assert.equal(await page.locator('.hero h1').textContent(), heroTitle, 'Hero pauses on focus');
  await page.keyboard.press('Enter'); await page.waitForSelector('.episode');
  assert.equal(await page.locator('.episode').count(), 2);
  await page.getByRole('button', { name: 'Resume 0:02:00', exact: true }).click();
  await page.waitForSelector('video'); await page.waitForTimeout(150);
  assert.equal(await page.evaluate(() => VidLock.position()), 120);
  await page.keyboard.press('ArrowRight'); assert.equal(await page.evaluate(() => VidLock.position()), 130);
  await page.keyboard.press('ArrowUp'); await page.getByRole('button', { name: 'Audio', exact: true }).click();
  await page.waitForTimeout(6200);
  assert.equal(await page.evaluate(() => TVFocus.current().closest('#modal') !== null), true, 'Player timer cannot steal popup focus');
  await page.screenshot({ path: path.join(root, 'tests/player-popup-preview.png') });
  await page.getByRole('button', { name: 'Hindi', exact: true }).click(); await page.waitForTimeout(100);
  assert((await page.locator('video').getAttribute('data-test-src')).endsWith('/api/hls/1/1/130/playlist.m3u8'));
  assert.equal(await page.evaluate(() => VidLock.position()), 130, 'HLS offset counted once');
  await page.getByRole('button', { name: 'Subtitles', exact: true }).click(); await page.getByRole('button', { name: 'English captions' }).click();
  await page.waitForTimeout(100); await page.evaluate(() => VidLock.state.player.video.dispatchEvent(new Event('timeupdate')));
  assert.equal(await page.locator('.captions').textContent(), 'Hello TV');
  await page.evaluate(() => TVFocus.set(document.querySelector('[aria-label="Close controls"]')));
  await page.keyboard.press('Enter');
  assert.equal(await page.locator('.player-overlay').isVisible(), false, 'Remote X hides controls without immediately reopening');
  await page.keyboard.press('ArrowUp');
  await page.screenshot({ path: path.join(root, 'tests/player-preview.png') });
  const stroke = await page.locator('.circle-btn .icon').first().evaluate(el => getComputedStyle(el).stroke);
  assert.equal(stroke, 'rgb(8, 9, 11)', 'Unfocused icons retain black stroke');
  await page.getByRole('button', { name: 'Close controls', exact: true }).click();
  assert.equal(await page.locator('.player-overlay').isVisible(), false, 'Pointer X hides controls');
  await page.keyboard.press('Escape'); await page.waitForSelector('.detail-top');
  await poll(() => progress.length > 0, 'progress save'); assert.equal(progress[0].method, 'PUT'); assert.equal(progress[0].body.currentTime, 130);
  await page.getByRole('button', { name: 'Back to library' }).click(); await page.waitForSelector('.hero');
  await page.waitForFunction(() => document.getElementById('toast').classList.contains('hidden'));
  await page.screenshot({ path: path.join(root, 'tests/home-preview.png') });
  assert.deepEqual(errors, []);
  console.log('PASS: config, catalog, ' + (process.env.VIDLOCK_PLAYER_UI_ONLY ? 'home scrolling skipped, ' : 'D-pad scrolling, ') + 'hero focus pause, player close (remote/pointer), popup focus retention, icon stroke, episodes, resume, seek, audio HLS offset, subtitles, progress PUT.');
}
main().catch(error => { console.error(error); process.exitCode = 1; }).finally(async () => {
  if (browser) await browser.close();
  if (io) await new Promise(resolve => io.close(resolve));
  if (server && server.listening) await new Promise(resolve => server.close(resolve));
});
