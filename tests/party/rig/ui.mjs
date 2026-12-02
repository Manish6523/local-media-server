// The party as people use it: the app's own screens, in real browsers.
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import { launch, sleep } from './browser.mjs';
import { startRigServer } from './server.mjs';
import { observe, screenPosition, gap } from './measure.mjs';

/** Runs before the page: notes what is done to the video and by whom, what it shows, and what is asked of the server. */
export const WATCH = `(() => {
  const r = window.rig = { calls: [], events: [], frames: [], progress: [], actions: {}, inPress: false, errors: [], reports: [], timelines: [], rates: [] };
  const now = () => performance.timeOrigin + performance.now();
  const note = (name, value) => r.calls.push({ name, at: now(), inPress: r.inPress, value });
  const P = HTMLMediaElement.prototype;
  for (const name of ['play', 'pause']) { const real = P[name]; P[name] = function (...a) { note(name); return real.apply(this, a); }; }
  const time = Object.getOwnPropertyDescriptor(P, 'currentTime');
  Object.defineProperty(P, 'currentTime', { ...time, set(t) { note('seek', t); time.set.call(this, t); } });
  const rate = Object.getOwnPropertyDescriptor(P, 'playbackRate');
  Object.defineProperty(P, 'playbackRate', { ...rate, set(x) { if (x !== this.playbackRate) r.rates.push({ at: now(), value: x }); rate.set.call(this, x); } });
  // What the page tells the server, and the timelines it hears (socket.io frames over the WebSocket).
  const frame = (data) => { const i = typeof data === 'string' ? data.indexOf('[') : -1; try { return i < 0 ? null : JSON.parse(data.slice(i)); } catch { return null; } };
  const WS = window.WebSocket;
  window.WebSocket = class extends WS {
    constructor(...a) {
      super(...a);
      this.addEventListener('message', (e) => { const m = frame(e.data); if (m && m[0] === 'party:timeline') { r.timelines.push({ at: now(), ...m[1] }); if (r.timelines.length > 500) r.timelines.shift(); } });
    }
    send(data) { const m = frame(data); if (m && m[0] === 'party:report') { r.reports.push({ at: now(), ...m[1] }); if (r.reports.length > 500) r.reports.shift(); } return super.send(data); }
  };
  for (const type of ['loadedmetadata', 'loadeddata', 'play', 'playing', 'pause', 'seeking', 'waiting', 'error', 'emptied'])
    document.addEventListener(type, (e) => {
      if (e.target.tagName !== 'VIDEO') return;
      r.events.push({ type, at: now(), position: e.target.currentTime, code: e.target.error && e.target.error.code });
      if (type === 'loadedmetadata') {
        const v = e.target;
        const frame = (at, m) => { r.frames.push({ at: performance.timeOrigin + m.expectedDisplayTime, position: m.mediaTime, paused: v.paused }); if (r.frames.length > 20000) r.frames.shift(); v.requestVideoFrameCallback(frame); };
        v.requestVideoFrameCallback(frame);
      }
    }, true);
  const ask = window.fetch;
  // A final save (a pause, leaving) is a fetch kept alive, or a beacon: final: true. The 5 s saves are plain fetches.
  window.fetch = function (url, o) { if (String(url).includes('/api/watch-progress')) r.progress.push({ at: now(), final: !!(o && o.keepalive), ...JSON.parse(o.body) }); return ask.apply(this, arguments); };
  const beacon = navigator.sendBeacon && navigator.sendBeacon.bind(navigator);
  if (beacon) navigator.sendBeacon = (url, data) => { if (String(url).includes('/api/watch-progress')) r.progress.push({ at: now(), beacon: true, final: true, ...JSON.parse(data) }); return beacon(url, data); };
  if (navigator.mediaSession) {
    const set = MediaSession.prototype.setActionHandler;
    MediaSession.prototype.setActionHandler = function (name, fn) { r.actions[name] = fn; return set.call(this, name, fn); };
  }
})();`;

const MODAL = "document.querySelector('.fixed.z-\\\\[100\\\\]')";
const own = (f) => `(${f})`;
/** A button by its text or title, in front of everything else. */
export const button = (what, within = 'document') => own(`[...(${within}).querySelectorAll('button')].filter((b) => b.offsetParent !== null || getComputedStyle(b).position === 'fixed').find((b) => (b.title || '').startsWith(${JSON.stringify(what)}) || b.textContent.trim() === ${JSON.stringify(what)} || b.textContent.trim().startsWith(${JSON.stringify(what)}))`);
export const says = (text) => `document.body.innerText.includes(${JSON.stringify(text)})`;
export const video = "document.querySelector('video')";
export const at = (p) => `location.pathname === ${JSON.stringify(p)}`;
export const isPlaying = `(() => { const v = ${video}; return !!v && !v.paused && v.currentTime > 0.3; })()`;

/** A server with these files, and everything opened on it, closed together. `series`: see startRigServer. */
export function rigUnder(after, clips, { series = [] } = {}) {
  let starting;
  const rig = () => (starting ??= startRigServer({ clips, series }));
  const open = [];
  after(async () => {
    await Promise.all(open.map((x) => x.close().catch(() => {})));
    if (starting) await (await starting).close();
  });
  let created = [];
  const api = {
    rig, open,
    idOf: async (file) => (await rig()).ids[path.basename(file)],
    async page(o = {}) {
      const page = await launch(o.origin ?? (await rig()).origin, { ...o, init: `${WATCH}${o.init ?? ''}` });
      open.push(page);
      return page;
    },
    async close(...pages) {
      for (const p of pages.flat()) { open.splice(open.indexOf(p), 1); await p.close(); }
    },
    /** Closes what a failed test left open, but for this. */
    async sweep(keep = []) {
      for (const x of open.filter((o) => !keep.includes(o))) { open.splice(open.indexOf(x), 1); await x.close().catch(() => {}); }
    },
    /** The server allows three new parties in 30 s from one address. */
    async pace() {
      for (;;) {
        created = created.filter((t) => Date.now() - t < 31_000);
        if (created.length < 3) break;
        await sleep(500);
      }
    },
    /** A click before the page is alive is lost, so it is clicked until the window is there. */
    async openWindow(page) {
      await page.goto('movies', `document.readyState === 'complete' && !!${button('Watch Party')}`);
      await until(async () => {
        await click(page, button('Watch Party'));
        await page.waitFor(`!!${MODAL}`, 1500);
        return true;
      }, 30_000);
    },
    /** Through the Watch Party window, up to the room code. */
    async create(page, file, name = 'Host') {
      await api.pace();
      await api.openWindow(page);
      const modal = MODAL;
      const title = `Rig ${path.basename(file)}`;
      await page.waitFor(`!!${modal} && [...${modal}.querySelectorAll('button')].some((b) => b.textContent.includes(${JSON.stringify(title)}))`, 10_000);
      await click(page, `[...${modal}.querySelectorAll('button')].find((b) => b.textContent.includes(${JSON.stringify(title)}))`);
      await fill(page, 'Enter your name...', name);
      // A title a host has watched before offers Resume / Start over instead (progress is shared): from the start, as before.
      // Either may be there first; one pressed while its progress is still asked for waits for the answer.
      await page.waitFor(`!!${button('Create Room')} || !!${button('Start over')}`, 10_000);
      if (!(await page.eval(`!!${button('Start over')}`))) await click(page, button('Create Room'));
      await page.waitFor(`!!${modal}.querySelector('input[readonly]') || !!${button('Start over')}`, 10_000);
      if (await page.eval(`!!${button('Start over')}`)) await click(page, button('Start over'));
      await page.waitFor(`!!${modal}.querySelector('input[readonly]')`, 10_000);
      created.push(Date.now());
      return (await page.eval(`${modal}.querySelector('input[readonly]').value`)).split('/').pop();
    },
    async start(page, code) {
      await click(page, button('Start Watching'));
      await page.waitFor(`${at(`/watch/${code}`)} && !!${video}`, 15_000);
    },
    async lobby(page, code, name) {
      await forgetName(page);
      await page.goto(`join/${code}`, `!!document.querySelector('input[placeholder="Your name"]')`);
      await fill(page, 'Your name', name);
      await click(page, button('Join Watch Party'));
      await page.waitFor(says('Waiting for host to start'), 10_000);
    },
    async knock(page, code, name) {
      await forgetName(page);
      await page.goto(`join/${code}`, `!!document.querySelector('input[placeholder="Your name"]')`);
      await fill(page, 'Your name', name);
      await click(page, button('Ask to Join'));
      await page.waitFor(says('Request Sent'), 10_000);
    },
    /** A started party: the host, its guests, and an observer that knows the timeline. */
    async party(file, { guests = 1, watched = true, hostPage, guestPages = [] } = {}) {
      const host = hostPage ?? await api.page();
      const code = await api.create(host, file);
      const others = [];
      for (let i = 0; i < guests; i++) {
        const g = guestPages[i] ?? await api.page();
        await api.lobby(g, code, `Guest${i || ''}`);
        others.push(g);
      }
      const watch = watched ? await observe((await rig()).origin, code) : null;
      if (watch) open.unshift(watch);
      await api.start(host, code);
      for (const g of others) await g.waitFor(`${at(`/watch/${code}`)} && !!${video}`, 15_000);
      return { host, guest: others[0], guests: others, code, watch, all: [host, ...others] };
    },
    async end(p) {
      if (p.watch) { open.splice(open.indexOf(p.watch), 1); await p.watch.close().catch(() => {}); }
      await api.close(p.all.filter((x) => open.includes(x)));
    },
  };
  return api;
}

const forgetName = (page) => page.eval("sessionStorage.removeItem('vidlock_party_name')").catch(() => {});

/** Without being the user's: the browser is not told of a gesture. */
export async function click(page, what) {
  await page.waitFor(`!!${what}`, 10_000);
  await page.eval(`(${what}).click()`);
}

export async function fill(page, placeholder, text) {
  const input = `document.querySelector('input[placeholder=${JSON.stringify(placeholder)}]')`;
  await page.waitFor(`!!${input}`, 10_000);
  await page.eval(`(() => {
    const i = ${input};
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(i, ${JSON.stringify(text)});
    i.dispatchEvent(new Event('input', { bubbles: true }));
  })()`);
  await page.waitFor(`${input}.value === ${JSON.stringify(text)}`);
}

/** How far \`b\` is behind \`a\` on screen (s). */
export async function apart(a, b) {
  const [x, y] = await Promise.all([screenPosition(a), screenPosition(b)]);
  return { gap: gap(x, y), both: x.playing && y.playing, a: x, b: y };
}

/** Waits until the pages are within 0.1 s of each other on screen, three times in a row. */
export async function inSync(pages, ms = 10_000, playing = true) {
  const began = Date.now();
  let good = 0;
  let last;
  while (Date.now() - began < ms) {
    const all = await Promise.all(pages.map((p) => screenPosition(p).catch(() => null)));
    last = all;
    const ok = all.every((s) => s && s.playing === playing && Math.abs(gap(all[0], s)) <= 0.1);
    good = ok ? good + 1 : 0;
    if (good >= 3) return Date.now() - began;
    await sleep(100);
  }
  throw new Error(`not in sync within ${ms} ms: ${JSON.stringify(last)}`);
}

export async function until(what, ms = 5000) {
  const end = Date.now() + ms;
  let error;
  do {
    try { const v = await what(); if (v) return v; error = null; } catch (e) { error = e; }
    await sleep(25);
  } while (Date.now() < end);
  throw new Error(`not within ${ms} ms: ${what}${error ? `\n${error.message}` : ''}`);
}

export function stats(values) {
  const v = values.map(Math.abs).sort((a, b) => a - b);
  const q = (p) => v[Math.min(v.length - 1, Math.floor(p * v.length))];
  return { n: v.length, median: +q(0.5).toFixed(3), p95: +q(0.95).toFixed(3), worst: +v.at(-1).toFixed(3) };
}

/**
 * The server as it is, but for films: `cut(true)` ends every one under way and fails the others (with 503, or `status`). A refused connection
 * alone would not do: Chrome tries that again by itself for minutes.
 */
export async function startFilmCutter(port) {
  let isCut = false;
  let status = 503;
  const films = new Set();
  const sockets = new Set();
  const server = http.createServer((req, res) => {
    const isFilm = req.url.startsWith('/api/stream');
    if (isFilm && isCut) { res.writeHead(status); res.end(); return; }
    if (isFilm) { films.add(req.socket); req.socket.once('close', () => films.delete(req.socket)); }
    const onward = http.request({ host: '127.0.0.1', port, path: req.url, method: req.method, headers: req.headers }, (r) => {
      res.writeHead(r.statusCode, r.headers);
      r.pipe(res);
    });
    onward.on('error', () => res.destroy());
    res.on('close', () => onward.destroy());
    req.pipe(onward);
  });
  server.on('upgrade', (req, socket, head) => {
    const to = net.connect(port, '127.0.0.1', () => {
      to.write(`${req.method} ${req.url} HTTP/1.1\r\n${Object.entries(req.headers).map(([k, v]) => `${k}: ${v}\r\n`).join('')}\r\n`);
      to.write(head);
      socket.pipe(to).pipe(socket);
    });
    for (const s of [socket, to]) { s.on('error', () => {}); s.on('close', () => { socket.destroy(); to.destroy(); }); }
  });
  server.on('connection', (c) => { sockets.add(c); c.on('close', () => sockets.delete(c)); });
  await new Promise((r) => { server.listen(0, '127.0.0.1', r); });
  return {
    origin: `http://127.0.0.1:${server.address().port}`,
    cut(on, code = 503) { isCut = on; status = code; if (on) for (const s of films) s.destroy(); },
    close() { for (const c of sockets) c.destroy(); return new Promise((r) => { server.close(r); }); },
  };
}
