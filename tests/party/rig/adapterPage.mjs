// The sync controller on a real <video> in a blank page: one bundle, a timeline the test drives, no sockets.
import fs from 'node:fs';
import path from 'node:path';
import { build } from 'esbuild';
import { READ } from './measure.mjs';
import { FPS } from './clip.mjs';
import { ROOT } from './server.mjs';

let bundling;
const bundle = () => (bundling ??= build({
  stdin: {
    contents: `export { VideoAdapter } from './lib/party/videoAdapter'; export { SyncController } from './lib/party/controller';
      export { TimelineQueue, positionAt, applyPlay, applyPause, applySeek } from './lib/party/timeline'; export { PROTOCOL } from './lib/party/protocol';`,
    resolveDir: process.env.PARTY_SOURCES || ROOT, loader: 'ts',
  },
  // .ts first: a compiled twin in lib/party must not shadow the source.
  resolveExtensions: ['.ts', '.js'], bundle: true, write: false, format: 'iife', globalName: 'party', target: 'es2020',
}).then((r) => r.outputFiles[0].text));

/** Runs in the page. */
const HARNESS = `(() => {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const serverNow = () => performance.timeOrigin + performance.now();
  const makeVideo = (src) => {
    const v = document.createElement('video');
    v.src = src;
    v.style.width = '640px';
    return v;
  };
  const rig = window.rig = {
    sleep, serverNow, makeVideo, calls: [], flips: [], timers: new Set(), muteLog: [],
    /** Films start paused at \`position\`, as a room does. */
    start({ src, controller = true, position = 0, canChangeRate = true, expectsAudio = false }) {
      const v = makeVideo(src);
      document.body.innerHTML = '';
      document.body.append(v);
      rig.video = v;
      const a = rig.adapter = new party.VideoAdapter({ canChangeRate });
      a.setExpectsAudio(expectsAudio);
      for (const name of ['play', 'pause', 'seek', 'setRate']) {
        const real = a[name].bind(a);
        a[name] = (x) => {
          const call = { name, x, at: serverNow(), from: rig.video.currentTime };
          rig.calls.push(call);
          if (name === 'seek') rig.timeSeek(call);
          return real(x);
        };
      }
      a.attach(v);
      let stalled = false;
      a.onChange(() => { if (a.stalled() !== stalled) rig.flips.push({ stalled: stalled = !stalled, at: serverNow() }); });
      if (!controller) return;
      rig.queue = new party.TimelineQueue();
      rig.queue.accept({ rev: 1, mediaId: a.mediaId(), playing: false, intent: false, gathering: false, position, at: serverNow(), duration: 0, serverTime: serverNow() });
      rig.controller = new party.SyncController({
        adapter: a, queue: rig.queue, serverNow, mustPause: () => false, delayMs: () => 0, mono: () => performance.now(),
        timers: { set: (fn, ms) => setTimeout(fn, ms), clear: (h) => clearTimeout(h) },
      });
      setInterval(() => rig.controller.check(), 250);
      rig.controller.wake();
    },
    /** How long a seek takes: to the picture, and to being able to play on. */
    async timeSeek(call) {
      const v = rig.video;
      await new Promise((r) => v.addEventListener('seeking', r, { once: true }));
      while (v.seeking) await Promise.race([sleep(2), new Promise((r) => v.addEventListener('seeked', r, { once: true }))]);
      call.landed = v.currentTime;
      call.took = serverNow() - call.at;
      while (v.readyState < 3 && serverNow() - call.at < 20000) await sleep(2);
      call.playable = serverNow() - call.at;
    },
    /** A command as the server would send it, \`lead\` ms ahead. */
    command(what, { to, lead = 200, sync = 3000 } = {}) {
      const t = rig.queue.latest();
      const at = Math.max(t.at, Math.round(serverNow() + lead));
      const next = what === 'jump' ? { ...party.applySeek(t, to, at), playing: true, intent: true } : what === 'play' ? party.applyPlay(t, at) : what === 'pause' ? party.applyPause(t, at) : party.applySeek(t, to, at);
      rig.queue.accept(next);
      rig.synced = rig.inSync(sync);
      rig.controller.wake();
      return next;
    },
    async until(fn, ms = 10000) {
      const end = performance.now() + ms;
      while (!fn()) { if (performance.now() > end) throw new Error('timed out: ' + fn); await sleep(10); }
      return true;
    },
    /** ms after the last command's moment from which on it plays within 0.1 s of the timeline, looking for \`ms\`. */
    async inSync(ms) {
      const { at } = rig.queue.latest();
      let off = at;
      while (serverNow() < at + ms) {
        if (rig.adapter.seeking() || rig.video.paused || !(Math.abs(rig.controller.drift()) <= 0.1)) off = serverNow();
        await sleep(10);
      }
      return Math.max(0, off - at);
    },
    /** What the element itself says, for judging the adapter by. */
    element() {
      const v = rig.video;
      let ahead = 0, at = v.currentTime;
      for (let i = 0; i < v.buffered.length; i++) {
        const from = v.buffered.start(i), to = v.buffered.end(i);
        if (to <= at) continue;
        if (from > at + 0.3) break;
        ahead += to - Math.max(from, at);
        at = to;
      }
      return { ahead, readyState: v.readyState, networkState: v.networkState };
    },
    /** Waits until the adapter says it is ready, then plays: what was really there, and when it ran dry (ms, null: not within \`ms\`). */
    async readyThenPlay(ms, limit) {
      const v = rig.video;
      const from = serverNow();
      while (!rig.isReady() && serverNow() - from < limit) await sleep(5);
      const out = { ...rig.element(), took: serverNow() - from, isReady: rig.isReady(), said: rig.adapter.buffered(), dry: null };
      const at = v.currentTime;
      const began = serverNow();
      v.addEventListener('waiting', () => { out.dry ??= serverNow() - began; });
      await Promise.race([rig.adapter.play(), sleep(ms)]);
      while (serverNow() - began < ms && out.dry === null) await sleep(10);
      out.played = v.currentTime - at;
      return out;
    },
    isReady: () => !rig.adapter.seeking() && rig.adapter.buffered() >= 2,
    info: () => ({ position: rig.adapter.position(), paused: rig.adapter.paused(), buffered: rig.adapter.buffered(), stalled: rig.adapter.stalled(),
      seeking: rig.adapter.seeking(), cannotPlay: rig.adapter.cannotPlay(), ended: rig.adapter.ended(), mediaId: rig.adapter.mediaId(),
      readyState: rig.video.readyState, rate: rig.video.playbackRate, drift: rig.controller ? rig.controller.drift() : null,
      playCost: rig.controller ? rig.controller.playCost.value() : null, freshCost: rig.controller ? rig.controller.freshCost.value() : null, resumeCost: rig.controller ? rig.controller.resumeCost?.value() ?? null : null, seekCost: rig.controller ? rig.controller.seekCost.value() : null }),
    /** Frames on screen against the timeline (or the adapter), in seconds; positive is ahead. */
    async look(n, every = 60) {
      const out = [];
      for (let i = 0; i < n; i++) {
        const r = await ${READ};
        const now = performance.now();
        const own = rig.adapter.position() - (r.playing ? ((now - r.shown) / 1000) * r.rate : 0);
        const t = rig.queue ? rig.queue.active(performance.timeOrigin + r.shown) : null;
        const onScreen = r.n / ${FPS};
        out.push({ onScreen, playing: r.playing && r.fresh, offTimeline: t ? onScreen - party.positionAt(t, performance.timeOrigin + r.shown) : null, offAdapter: onScreen - own,
          drift: rig.controller ? -rig.controller.drift() : null });
        await sleep(every + Math.random() * 20);
      }
      return out;
    },
  };
})()`;

/** A blank page of `origin` with the harness in it. */
export async function ready(page, url = 'api/system-info') {
  await page.goto(url);
  await page.eval(`document.documentElement.innerHTML = '<body></body>'; true`);
  await page.eval(`${await bundle()}\nwindow.party = party; true`);
  await page.eval(`${HARNESS}; true`);
  return page;
}

/** Serves a file by byte range at /api/stream?id=1, as the app does, and a blank page elsewhere. */
export async function serveFile(file) {
  const http = await import('node:http');
  const size = fs.statSync(file).size;
  const type = path.extname(file) === '.mkv' ? 'video/x-matroska' : 'video/mp4';
  const server = http.createServer((req, res) => {
    if (!req.url.startsWith('/api/stream?id=1')) { res.setHeader('Content-Type', 'text/html'); res.end('<body></body>'); return; }
    const m = /bytes=(\d+)-(\d*)/.exec(req.headers.range ?? '');
    const start = m ? Number(m[1]) : 0;
    const end = m && m[2] ? Math.min(size - 1, Number(m[2])) : size - 1;
    res.writeHead(m ? 206 : 200, { 'Content-Type': type, 'Accept-Ranges': 'bytes', 'Content-Length': end - start + 1, 'Cache-Control': 'no-store',
      ...(m && { 'Content-Range': `bytes ${start}-${end}/${size}` }) });
    const stream = fs.createReadStream(file, { start, end });
    stream.on('error', () => res.destroy());
    res.on('close', () => stream.destroy());
    stream.pipe(res);
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return {
    origin: `http://127.0.0.1:${server.address().port}`,
    close: () => { server.closeAllConnections(); return new Promise((r) => server.close(r)); },
  };
}

/** `0.012 (p95 0.02, worst 0.03, n 40)` of sizes. */
export function stats(values) {
  const s = values.map(Math.abs).sort((a, b) => a - b);
  const at = (q) => s[Math.min(s.length - 1, Math.ceil(q * s.length) - 1)];
  const mid = [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)];
  return { median: at(0.5), p95: at(0.95), worst: s.at(-1), signed: mid, n: s.length,
    toString() { return `median ${this.median.toFixed(3)}, p95 ${this.p95.toFixed(3)}, worst ${this.worst.toFixed(3)}, signed median ${this.signed.toFixed(3)}, n ${this.n}`; } };
}
