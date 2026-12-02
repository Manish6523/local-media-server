// Drives the packaged TV app in headless Chrome against an in-process mock of the VidLock server.
// No dependencies beyond Node 22+, Google Chrome/Chromium and ffmpeg.
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
export const APP_DIR = process.env.TV_APP_DIR || path.resolve(here, '../../new-webos-build');
const CHROME = process.env.CHROME_BIN || '/usr/bin/google-chrome-stable';

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const TYPES = {
  '.html': 'text/html; charset=utf-8', '.js': 'application/javascript', '.css': 'text/css',
  '.png': 'image/png', '.json': 'application/json', '.woff2': 'font/woff2', '.mp4': 'video/mp4'
};

function entry(id, extra) {
  return {
    id, type: 'movie', title: `Title ${id}`, filename: `title-${id}.mp4`, year: 2020, overview: 'Overview',
    genres: 'Drama', rating: '7.5/10', runtime: 1, available: 1, watch_progress: 0, is_watched: 0,
    is_favorite: 0, poster: '/poster.png', backdrop: '/backdrop.png', ...extra
  };
}

export function library() {
  const show = { type: 'show', title: 'Space Show', genres: 'Sci-Fi, Drama', year: null };
  return [
    entry(1, { title: 'First Movie', genres: 'Action, Drama' }),
    entry(2, { title: 'Funny Movie', genres: 'Comedy' }),
    entry(11, { ...show, season: 1, episode_start: 1, filename: 'Space.Show.S01E01.mp4' }),
    entry(12, { ...show, season: 1, episode_start: 2, filename: 'Space.Show.S01E02.mp4' }),
    entry(21, { ...show, season: 2, episode_start: 1, filename: 'Space.Show.S02E01.mp4' })
  ];
}

let videoPath;
function testVideo() {
  if (videoPath) return videoPath;
  videoPath = path.join(os.tmpdir(), `vidlock-tv-test-${process.pid}.mp4`);
  execFileSync('ffmpeg', ['-y', '-v', 'error', '-f', 'lavfi', '-i', 'color=c=black:s=160x90:r=5', '-t', '60',
    '-c:v', 'libx264', '-g', '5', '-pix_fmt', 'yuv420p', '-movflags', '+faststart', videoPath]);
  process.on('exit', () => fs.rmSync(videoPath, { force: true }));
  return videoPath;
}

/** Mock server: serves the app folder and the API routes it calls. */
export async function startServer() {
  const state = {
    media: library(), requests: [], delays: {}, fail: new Set(), hang: new Set(), overrides: {},
    config: { mediaPaths: ['/videos'], enableAutoTrailerBg: false, showOfflineMedia: false }
  };
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://x');
    const p = url.pathname;
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const body = raw ? JSON.parse(raw) : null;
    const send = (status, data) => {
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(data));
    };

    if (!p.startsWith('/api/')) {
      const file = path.join(APP_DIR, p === '/' ? 'index.html' : decodeURIComponent(p));
      if (!file.startsWith(APP_DIR) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) { res.writeHead(404); return res.end(); }
      res.writeHead(200, { 'Content-Type': TYPES[path.extname(file)] || 'application/octet-stream' });
      return res.end(fs.readFileSync(file));
    }

    state.requests.push({ method: req.method, path: p, query: url.search, body, at: Date.now() });
    if (state.hang.has(p) || state.hang.has('*')) return;
    if (state.delays[p]) await sleep(state.delays[p]);
    if (state.fail.has(p) || state.fail.has('*')) return send(500, { error: 'boom' });
    if (state.overrides[p]) return state.overrides[p]({ req, res, url, body, send, state });

    const available = state.media.filter((m) => m.available);
    if (p === '/api/media') return send(200, state.media);
    if (p === '/api/favorites') return send(200, available.filter((m) => m.is_favorite));
    if (p === '/api/continue-watching') return send(200, available.filter((m) => m.watch_progress > 0 && !m.is_watched));
    if (p === '/api/recently-added') return send(200, []);
    // Same behaviour as lib/db.ts searchMedia: titles only, one entry per show.
    if (p === '/api/search') {
      const q = (url.searchParams.get('q') || '').toLowerCase();
      const seen = new Set();
      return send(200, available.filter((m) => m.title.toLowerCase().includes(q))
        .filter((m) => m.type === 'movie' || (!seen.has(m.title) && seen.add(m.title))));
    }
    if (p === '/api/config') return send(200, req.method === 'GET' ? state.config : { success: true });
    if (p === '/api/tv-pair/status') return send(200, { ok: true, paired: true });
    if (p === '/api/system-info') return send(200, { version: '0.2.2', type: 'Linux', platform: 'linux', release: '1', gpu: {} });
    if (p === '/api/media-info') return send(200, { videoCodec: 'h264', audioCodec: 'aac', container: 'mp4', streamingTier: 'direct' });
    if (p === '/api/audio-tracks') return send(200, [{ index: 0, label: 'English' }]);
    if (p === '/api/subtitles') return send(200, []);
    if (p === '/api/episode-thumbnail') return send(200, {});
    if (p === '/api/watch-progress' || p === '/api/toggle-favorite') {
      const item = state.media.find((m) => String(m.id) === String(body && body.id));
      if (item && p === '/api/toggle-favorite') item.is_favorite = body.isFavorite ? 1 : 0;
      return send(200, { success: true });
    }
    if (p === '/api/stream') {
      const file = testVideo();
      const size = fs.statSync(file).size;
      const m = /bytes=(\d+)-(\d*)/.exec(req.headers.range || '');
      const start = m ? Number(m[1]) : 0;
      const end = m && m[2] ? Number(m[2]) : size - 1;
      res.writeHead(m ? 206 : 200, {
        'Content-Type': 'video/mp4', 'Accept-Ranges': 'bytes', 'Content-Length': end - start + 1,
        ...(m ? { 'Content-Range': `bytes ${start}-${end}/${size}` } : {})
      });
      return fs.createReadStream(file, { start, end }).pipe(res);
    }
    if (p.startsWith('/api/hls/')) {
      res.writeHead(200, { 'Content-Type': 'application/vnd.apple.mpegurl', 'X-HLS-Actual-Start': p.split('/')[5] });
      return res.end('#EXTM3U\n#EXT-X-TARGETDURATION:3\n');
    }
    return send(404, { error: 'not mocked' });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const origin = `http://127.0.0.1:${server.address().port}`;
  return {
    state, origin,
    find: (p, method) => state.requests.filter((r) => r.path === p && (!method || r.method === method)),
    close: () => { server.closeAllConnections(); return new Promise((r) => server.close(r)); }
  };
}

/** A stored pairing token, so pages do not go to the pairing screen (the mock server does not check it). */
export const TEST_TV_TOKEN = 'T'.repeat(43);

/** Launches headless Chrome and returns a minimal page driver. `tvToken: null` starts unpaired. */
export async function launch(origin, { width = 1920, height = 1080, init = '', tvToken = TEST_TV_TOKEN } = {}) {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'vidlock-chrome-'));
  const chrome = spawn(CHROME, ['--headless=new', '--remote-debugging-port=0', `--user-data-dir=${profile}`,
    '--no-first-run', '--autoplay-policy=no-user-gesture-required', '--disable-gpu', '--hide-scrollbars',
    // The app must work on a LAN with no internet access.
    '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1', 'about:blank'], { stdio: 'ignore' });
  const portFile = path.join(profile, 'DevToolsActivePort');
  for (let i = 0; i < 200 && !(fs.existsSync(portFile) && fs.readFileSync(portFile, 'utf8').includes('\n')); i++) await sleep(50);
  const port = fs.readFileSync(portFile, 'utf8').split('\n')[0];
  const targets = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
  const ws = new WebSocket(targets.find((t) => t.type === 'page').webSocketDebuggerUrl);
  await new Promise((r, j) => { ws.onopen = r; ws.onerror = j; });

  let seq = 0;
  const pending = new Map();
  const errors = [];
  ws.onmessage = (ev) => {
    const msg = JSON.parse(ev.data);
    if (msg.id && pending.has(msg.id)) {
      const { resolve, reject } = pending.get(msg.id);
      pending.delete(msg.id);
      msg.error ? reject(new Error(msg.error.message)) : resolve(msg.result);
    } else if (msg.method === 'Runtime.exceptionThrown') {
      const d = msg.params.exceptionDetails;
      errors.push((d.exception && d.exception.description) || d.text);
    }
  };
  const cdp = (method, params = {}) => new Promise((resolve, reject) => {
    const id = ++seq;
    pending.set(id, { resolve, reject });
    ws.send(JSON.stringify({ id, method, params }));
  });
  await cdp('Page.enable');
  await cdp('Runtime.enable');
  await cdp('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: false });
  await cdp('Page.addScriptToEvaluateOnNewDocument', {
    source: `try { localStorage.setItem('vidlock_server_ip', ${JSON.stringify(origin)}); ${tvToken ? `if (!sessionStorage.getItem('__tvTokenSet')) { sessionStorage.setItem('__tvTokenSet', '1'); localStorage.setItem('vidlock_tv_token', ${JSON.stringify(tvToken)}); }` : ''} } catch (e) {}\n${init}`
  });

  const page = {
    errors, cdp,
    async eval(expression) {
      const r = await cdp('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
      if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text);
      return r.result.value;
    },
    async waitFor(expression, timeout = 5000) {
      const end = Date.now() + timeout;
      let last;
      while (Date.now() < end) {
        try { if (await page.eval(expression)) return; } catch (e) { last = e; }
        await sleep(50);
      }
      throw new Error(`Timed out waiting for: ${expression}${last ? `\n${last.message}` : ''}`);
    },
    async goto(file) {
      await page.eval('window.__previousDocument = true');
      await cdp('Page.navigate', { url: `${origin}/${file}` });
      await page.waitFor(`!window.__previousDocument && document.readyState === 'complete' && location.href.indexOf(${JSON.stringify(origin)}) === 0`, 20000);
    },
    /** Dispatches a remote-control key the way webOS does (keyCode only). */
    key: (keyCode) => page.eval(`(document.activeElement || document.body).dispatchEvent(new KeyboardEvent('keydown', { keyCode: ${keyCode}, bubbles: true, cancelable: true })), true`),
    path: () => page.eval('location.pathname.slice(1)'),
    async screenshot(file) {
      const r = await cdp('Page.captureScreenshot', { format: 'png' });
      fs.writeFileSync(file, Buffer.from(r.data, 'base64'));
    },
    async close() {
      ws.close();
      const exited = new Promise((r) => chrome.once('exit', r));
      chrome.kill('SIGKILL');
      await exited;
      fs.rmSync(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  };
  return page;
}
