// Helpers of the reliability gate (reliability.test.mjs) and the soak (soak.mjs). New beside ui.mjs, which is not changed.
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { AsyncLocalStorage } from 'node:async_hooks';
import { execFileSync, spawn } from 'node:child_process';
import { sleep } from './browser.mjs';
import { READ, errorAgainst, screenPosition } from './measure.mjs';
import { track, stop } from './reap.mjs';

export const say = (text) => console.log(`# ${String(text).replace(/\n/g, '\n# ')}`);
export const load = () => +os.loadavg()[0].toFixed(1);

// ---- the gate's rule of runs

/** A run whose worst event-loop delay of this process exceeds this is discarded and repeated (plan, Task 12). */
export const LAG_LIMIT = 100;
export const RUNS = Number(process.env.GATE_RUNS || 5);
/** A run that has gone over its limit gets this long to give up its work before it is cleaned up regardless. */
const GIVE_UP_MS = 30_000;

/** The run under way, if any: its AbortSignal, which nap() and until() check. */
const current = new AsyncLocalStorage();

/** The signal of the run under way (undefined outside a run). */
export const runSignal = () => current.getStore()?.signal;

/**
 * A wait that ends early, with the run's own error, once the run it belongs to has been stopped (over its limit), so that
 * a run that went over its limit stops doing things before it is cleaned up. Outside a run it is a plain wait.
 */
export function nap(ms) {
  const signal = runSignal();
  if (!signal) return sleep(ms);
  if (signal.aborted) return Promise.reject(signal.reason);
  return new Promise((resolve, reject) => {
    const stopped = () => { clearTimeout(timer); reject(signal.reason); };
    const timer = setTimeout(() => { signal.removeEventListener('abort', stopped); resolve(); }, ms);
    signal.addEventListener('abort', stopped, { once: true });
  });
}

/** A wait that ignores the run (for cleanup inside a run that was stopped). */
nap.plain = sleep;

/** As ui.mjs until(), but it stops with its run (nap). */
export async function until(what, ms = 5000) {
  const end = Date.now() + ms;
  let error;
  do {
    try { const v = await what(); if (v) return v; error = null; } catch (e) { error = e; }
    await nap(25);
  } while (Date.now() < end);
  throw new Error(`not within ${ms} ms: ${what}${error ? `\n${error.message}` : ''}`);
}

/**
 * Runs `once(run, signal)` until `runs` valid runs. A run is discarded, counted and repeated when `cpuLag()` (worst lag
 * since the last call; it is called before and after every run) exceeded `lagLimit`, whatever its outcome: a picture that
 * stood still (playing:false) while the rig itself was stalled says nothing. A valid run that fails fails the scenario: no
 * retries, no widened limits. More than half of all runs discarded fails it as well; it stops as soon as that is certain
 * (more discarded than `runs`). `perRun` (ms) is each run's limit: over it the run's signal is aborted, so its nap() and
 * until() throw, and its work is waited for (up to 30 s) before `after(run)` cleans up, valid or not. `lagLimit: Infinity`
 * discards none (the proofs under load, which judge their load per trial instead: trials()).
 */
export async function gate(name, once, { runs = RUNS, lagLimit = LAG_LIMIT, perRun = Infinity, cpuLag, after = async () => {} }) {
  const lags = [];
  let valid = 0;
  let discarded = 0;
  for (let run = 1; valid < runs; run++) {
    cpuLag(); // from here
    const began = Date.now();
    const loadBefore = load();
    const control = new AbortController();
    const timer = Number.isFinite(perRun) ? setTimeout(() => control.abort(new Error(`run over its limit of ${perRun} ms`)), perRun) : null;
    const work = current.run({ signal: control.signal }, async () => once(run, control.signal));
    const stopped = new Promise((resolve) => { control.signal.addEventListener('abort', resolve, { once: true }); });
    let failure = null;
    await Promise.race([work.catch((e) => { failure = e; }), stopped]);
    clearTimeout(timer);
    // Over its limit, the limit is the error, whatever the run throws on its way out.
    let error = control.signal.aborted ? control.signal.reason : failure;
    if (control.signal.aborted) {
      let grace;
      const gaveUp = await Promise.race([work.then(() => true, () => true), new Promise((r) => { grace = setTimeout(() => r(false), GIVE_UP_MS); })]);
      clearTimeout(grace); // a run that gave up in time leaves no timer behind
      if (!gaveUp) say(`${name}: run ${run} still busy ${GIVE_UP_MS} ms after its limit; cleaning up under it`);
    }
    const lag = cpuLag();
    lags.push(lag);
    await after(run).catch((e) => say(`${name}: cleaning up after run ${run}: ${e.message}`));
    const line = `${name}: run ${run}, ${Math.round((Date.now() - began) / 1000)} s, load ${loadBefore}-${load()}, cpuLag ${lag} ms`;
    if (lag > lagLimit) {
      discarded++;
      say(`${line}: DISCARDED (${error ? `failed: ${String(error.message).split('\n')[0]}` : 'passed'})`);
      if (discarded > runs) {
        throw new Error(`${name}: more than half of the runs discarded (${discarded} of ${valid + discarded}) for cpuLag over ${lagLimit} ms (lags ${lags.join(' ')})`);
      }
      continue;
    }
    if (error) {
      say(`${line}: FAILED`);
      error.message = `${name}, valid run ${valid + 1} (run ${run}; ${discarded} discarded): ${error.message}`;
      throw error;
    }
    valid++;
    say(`${line}: ok`);
  }
  say(`${name}: ${valid} valid runs, ${discarded} discarded (cpuLag ${lags.join(' ')} ms)`);
  if (discarded * 2 > valid + discarded) throw new Error(`${name}: more than half of the runs discarded (${discarded} of ${valid + discarded})`);
}

/**
 * Trials under a load band (the proofs): `fn(slot, attempt)` is one trial for result `slot` (0-based). The 1-minute load is
 * read before, every `every` ms during, and after each trial; a trial with any reading outside [low, high] is discarded,
 * counted and printed, whether it passed or failed, and its slot tried again; a trial within the band that fails fails.
 * More than `cap` discarded fails. Gives the kept results in slot order,
 * with `.loads` ([lowest, highest] per kept trial) and `.discarded`.
 */
export async function trials(n, fn, { low = 9, high = 15, every = 1000, cap = n, loadNow = () => os.loadavg()[0], name = 'trials' } = {}) {
  const kept = [];
  kept.loads = [];
  kept.discarded = 0;
  for (let attempt = 1; kept.length < n; attempt++) {
    const readings = [loadNow()];
    const timer = setInterval(() => readings.push(loadNow()), every);
    let value;
    let error = null;
    try { value = await fn(kept.length, attempt); } catch (e) { error = e; } finally { clearInterval(timer); }
    readings.push(loadNow());
    const range = [Math.min(...readings), Math.max(...readings)].map((x) => +x.toFixed(1));
    if (range[0] < low || range[1] > high) {
      kept.discarded++;
      say(`${name}: trial ${attempt} (for #${kept.length + 1}) DISCARDED (${error ? `failed: ${String(error.message).split('\n')[0]}` : 'passed'}): load ${range[0]}-${range[1]}, outside ${low}-${high}`);
      if (kept.discarded > cap) throw new Error(`trials: ${kept.discarded} discarded for a load outside ${low}-${high} (cap ${cap}), ${kept.length} of ${n} kept`);
      continue;
    }
    if (error) throw error;
    kept.push(value);
    kept.loads.push(range);
  }
  return kept;
}

// ---- what the host does (as in switch.test.mjs, which exports nothing)

export const playButton = "([...document.querySelectorAll('button')].find((b) => /^(Pause|Play) \\(Space\\)/.test(b.title || '')))";
export const key = (k) => `document.dispatchEvent(new KeyboardEvent('keydown', { key: ${JSON.stringify(k)}, bubbles: true, cancelable: true }))`;
export const scrub = (...shares) => `(() => {
  const bar = document.querySelector('.group\\\\/scrub'), box = bar.getBoundingClientRect();
  const x = (s) => box.x + box.width * s;
  const of = (type, s, to) => to.dispatchEvent(new MouseEvent(type, { clientX: x(s), clientY: box.y + box.height / 2, bubbles: true }));
  const all = ${JSON.stringify(shares)};
  of('mousedown', all[0], bar);
  for (const s of all) of('mousemove', s, window);
  of('mouseup', all.at(-1), window);
})()`;
/** Runs `act` in the page and gives the moment (ms of this process) it ran. */
export async function press(page, act) {
  const sent = Date.now();
  await page.eval(`(() => { ${act}; return true; })()`);
  return sent;
}
export const shows = (page) => page.eval(`${playButton}.title.startsWith('Pause') ? 'playing' : 'paused'`);

/** Runs before the page, after WATCH: the members as the page last heard them, with their status; how often it asked to resume. */
export const MEMBERS = `;(() => {
  const frame = (data) => { const i = typeof data === 'string' ? data.indexOf('[') : -1; try { return i < 0 ? null : JSON.parse(data.slice(i)); } catch { return null; } };
  const WS = window.WebSocket;
  window.WebSocket = class extends WS {
    constructor(...a) {
      super(...a);
      this.addEventListener('message', (e) => { const m = frame(e.data); if (m && m[0] === 'party:members') window.rigMembers = m[1].members; });
    }
    send(data) { const m = frame(data); if (m && m[0] === 'party:resume') window.rigResumes = (window.rigResumes || 0) + 1; return super.send(data); }
  };
})();`;
/** Hidden, as a tab in the background says it is. */
export const HIDDEN = `;(() => {
  Object.defineProperty(Document.prototype, 'hidden', { configurable: true, get: () => true });
  Object.defineProperty(Document.prototype, 'visibilityState', { configurable: true, get: () => 'hidden' });
})();`;
/**
 * A sleep in which performance.now() stands still: \`window.rigSleep(ms, d)\` makes the monotonic clock stop \`ms\` from now
 * for \`d\` ms (the page is frozen meanwhile, so nothing runs that could see it). \`window.__realNow\` is the clock as it is.
 */
export const SLEEPS = `;(() => {
  const real = performance.now.bind(performance);
  window.__realNow = real;
  const sleeps = [];
  performance.now = () => { const t = real(); return t - sleeps.reduce((lost, s) => lost + Math.max(0, Math.min(t, s.from + s.d) - s.from), 0); };
  window.rigSleep = (ms, d) => { sleeps.push({ from: real() + ms, d }); return true; };
})();`;

// ---- where pages are, against the timeline the observer hears

/** screenPosition of a page whose performance.now() may have been stopped by SLEEPS: measured on the real clock. */
const READ_REAL = READ.replace(/performance\.now\(\)/g, '(window.__realNow || performance.now.bind(performance))()');
export async function screenAt(page) {
  const sent = Date.now();
  const r = await page.eval(READ_REAL);
  const received = Date.now();
  const legs = Math.max(0, received - sent - (r.t1 - r.t0));
  return { at: sent + legs / 2 + (r.frameTime - r.t0), position: r.n / 50, frame: r.n, playing: r.playing && r.fresh, fresh: r.fresh, rate: r.rate };
}

/** A page whose last presented frame is older than this is not playing (stalled, frozen, paused). */
const FRAME_FRESH_MS = 250;

/**
 * A reading from the frames WATCH notes with requestVideoFrameCallback (window.rig.frames: the frame's mediaTime, and its
 * expectedDisplayTime as ms of this machine's clock): where the picture on screen is, for a film that shows no frame
 * number (the real episode). `r` is { now, paused, rate, frame } as screenFrames() reads it.
 */
export function frameReading(r) {
  if (!r.frame) throw new Error('no frame presented');
  const playing = !r.paused && !r.frame.paused && r.now - r.frame.at < FRAME_FRESH_MS;
  return { at: r.frame.at, position: r.frame.position, playing, fresh: playing, rate: r.rate };
}
/** frameReading() of a page: a reader for errorOf/measure/forGood. Page ms are this machine's (performance.timeOrigin). */
export const screenFrames = async (page) => frameReading(await page.eval(`(() => {
  const v = document.querySelector('video');
  return { now: performance.timeOrigin + performance.now(), paused: !v || v.paused || v.ended, rate: v ? v.playbackRate : 1, frame: window.rig.frames.at(-1) || null };
})()`));

/**
 * A function that replaces the real episode's names in a text with "[real episode]", longest first: each of `paths` in
 * full, its base name and its stem, and each of `titles` (tags embedded in the file). Common path parts (home, media, a
 * show folder) are not replaced: the full path covers them where they belong to it.
 */
export function redactor({ paths = [], titles = [] } = {}) {
  const ok = (x) => typeof x === 'string' && x.trim().length > 0;
  const names = paths.filter(ok).flatMap((x) => [x, path.basename(x), path.basename(x, path.extname(x))]);
  const all = [...new Set([...names, ...titles].filter(ok))].sort((a, b) => b.length - a.length);
  return (text) => all.reduce((t, x) => t.split(x).join('[real episode]'), String(text));
}

/** { error, playing, position, at } of a page against the observer's timeline; null when it cannot be read. */
export async function errorOf(page, watch, read = screenPosition) {
  try {
    const s = await read(page);
    return { ...s, error: errorAgainst(watch.timeline(watch.serverNow(s.at)), s, watch.serverNow) };
  } catch { return null; }
}

/** Each page's error, read at the same time. */
export const errorsOf = (pages, watch, read) => Promise.all(pages.map((p) => errorOf(p, watch, read)));

/**
 * Waits until every page shows `playing` (or not) within 0.1 s of the timeline, three readings in a row; gives the ms it took.
 * Throws with the last readings if not within `ms`.
 */
export async function onTimeline(pages, watch, ms, { playing = true, within = 0.1, read } = {}) {
  const began = Date.now();
  let good = 0;
  let last;
  while (Date.now() - began < ms) {
    last = await errorsOf(pages, watch, read);
    const ok = last.every((s) => s && s.playing === playing && Math.abs(s.error) <= within);
    good = ok ? good + 1 : 0;
    if (good >= 3) return Date.now() - began;
    await nap(100);
  }
  throw new Error(`not on the timeline within ${ms} ms: ${JSON.stringify(last.map((s) => s && { e: +s.error.toFixed(3), p: s.playing, pos: s.position }))}`);
}

/** forGood() reads a page at least this often over the part of its window it watches (else it fails: too few readings). */
export const FOR_GOOD_EVERY = 250;
/** forGood()'s moment may be at most this old when it starts watching (else part of the window was never watched). */
const FOR_GOOD_LATE = 5000;

/**
 * Watches `page` against the timeline from `from` (ms of this process, e.g. the page's 'playing' event) until `from + ms`:
 * the last moment it was off by more than `within` or not playing (or unreadable), as ms after `from` (0: never), and every
 * reading. It fails rather than pass on nothing: `from` must be a real moment (> 0), not in the future (500 ms of slack)
 * and at most min(5 s, ms / 2) old; and it must have read the page at least once per 250 ms of the window it watched.
 */
export async function forGood(page, watch, from, ms, { within = 0.1, read } = {}) {
  const began = Date.now();
  if (!(Number.isFinite(from) && from > 0 && from <= began + 500 && began - from <= Math.min(FOR_GOOD_LATE, ms / 2))) {
    throw new Error(`forGood: no moment to count from (from ${from}, ${Number.isFinite(from) ? began - from : '-'} ms ago)`);
  }
  let lastBad = 0;
  const samples = [];
  while (Date.now() - from < ms) {
    const s = await errorOf(page, watch, read);
    const t = Date.now() - from;
    samples.push(s ? `${t}:${s.playing ? s.error.toFixed(3) : '-'}` : `${t}:?`);
    if (!s || !s.playing || Math.abs(s.error) > within) lastBad = t;
    await nap(50);
  }
  const needed = Math.floor((from + ms - Math.max(began, from)) / FOR_GOOD_EVERY);
  if (samples.length < needed) {
    throw new Error(`forGood: only ${samples.length} readings in ${from + ms - Math.max(began, from)} ms, ${needed} needed (one per ${FOR_GOOD_EVERY} ms): ${samples.join(' ')}`);
  }
  return { lastBad, samples };
}

/**
 * Samples every page against the timeline every `every` ms for `ms`. While the timeline plays (not gathering), each page
 * gives its error; one that is not playing, or cannot be read, counts as Infinity (off), as in the soak. Also every reading.
 */
export async function measure(pages, watch, ms, { every = 250, read } = {}) {
  const errors = [];
  const all = [];
  for (const end = Date.now() + ms; Date.now() < end; await nap(every)) {
    const t = watch.timeline();
    const now = await errorsOf(pages, watch, read);
    all.push(now);
    if (!t.playing || t.gathering) continue;
    for (const s of now) errors.push(s && s.playing ? s.error : Infinity);
  }
  return { errors, all };
}

export function stats(values) {
  if (!values.length) return { n: 0, median: null, p95: null, worst: null };
  const v = values.map(Math.abs).sort((a, b) => a - b);
  const q = (p) => v[Math.min(v.length - 1, Math.floor(p * v.length))];
  return { n: v.length, median: +q(0.5).toFixed(3), p95: +q(0.95).toFixed(3), worst: +v.at(-1).toFixed(3) };
}

/** Followers still polling: stopFollowing() (the scenarios' after hook) ends them all. */
const followers = new Set();
/** Ends every follower still polling (after a run, whatever became of it). */
export function stopFollowing() { for (const f of [...followers]) f.close(); }

/**
 * Every step of the timeline the observer hears, polled every 50 ms, so that stall waits and pauses can be counted
 * afterwards. Steps are { rev, playing, gathering, intent, position, at, duration }; `at` is server ms. The poll never
 * keeps the process alive (unref), ends when its run is stopped (the run's signal), at stop()/close(), and at
 * stopFollowing().
 */
export function follow(watch) {
  const steps = [];
  let failure = null;
  const look = () => {
    try {
      const t = watch.timeline();
      if (!steps.length || steps.at(-1).rev !== t.rev) steps.push({ ...t });
    } catch (e) { failure ??= e; }
  };
  look();
  const timer = setInterval(look, 50);
  timer.unref?.();
  const signal = runSignal();
  const f = {
    steps,
    /** Stops polling; never throws (for finally and cleanup). */
    close() { clearInterval(timer); followers.delete(f); signal?.removeEventListener('abort', f.close); },
    stop() { f.close(); if (failure) throw failure; return steps; },
    /** [from, to] server ms of every gathering while it wanted to play, up to `now`. */
    gatherings(now = watch.serverNow()) {
      const out = [];
      steps.forEach((s, i) => { if (s.gathering && s.intent) out.push([s.at, steps[i + 1]?.at ?? now]); });
      return out;
    },
    /** The most gathering (ms) in any `window` ms. */
    worstWindow(window = 60_000, now = watch.serverNow()) {
      const g = f.gatherings(now);
      let worst = 0;
      for (const [from] of g) {
        const end = from + window;
        worst = Math.max(worst, g.reduce((sum, [a, b]) => sum + Math.max(0, Math.min(b, end) - Math.max(a, from)), 0));
      }
      return worst;
    },
  };
  followers.add(f);
  signal?.addEventListener('abort', f.close, { once: true });
  return f;
}

/**
 * The moment (ms of this process) a page's picture last moved before it stopped, from the frames WATCH notes. Page times
 * are performance.timeOrigin based, i.e. this machine's clock as Date.now() reads it here.
 */
export async function stoppedAt(page, after) {
  const frames = await page.eval(`window.rig.frames.filter((f) => f.at > ${after})`);
  const moving = frames.filter((f, i) => i > 0 && !f.paused && f.position > frames[i - 1].position);
  return moving.length ? moving.at(-1).at : null;
}

// ---- the network and the server

/**
 * The server as it is, in front of one member, but for its films (/api/stream): `map` ({ fromId: toId }) serves another
 * title under the same id (a member whose file is different, e.g. shorter); `set({ kbps })` limits what films send to
 * the page (all of them together), `set({ hold: true })` holds every film byte until it is switched off. Websockets and
 * everything else pass untouched, so the member stays connected while its film stalls.
 */
export async function startFront(port, { map = {} } = {}) {
  const settings = { kbps: 0, hold: false };
  const link = { nextFree: 0 };
  const sockets = new Set();
  const pumps = new Set();
  /** One film answer: read while little is held, written as the settings allow. */
  const shape = (from, res) => {
    const queue = [];
    let ended = false;
    let timer = null;
    let draining = false;
    const pump = () => {
      timer = null;
      while (queue.length && !draining) {
        if (settings.hold) { timer = setTimeout(pump, 50); return; }
        const now = Date.now();
        let piece = queue[0];
        if (settings.kbps > 0) {
          if (link.nextFree > now) { timer = setTimeout(pump, link.nextFree - now); return; }
          const step = Math.max(1, Math.floor((settings.kbps * 125) / 50)); // 20 ms worth
          piece = queue[0].subarray(0, step);
          queue[0] = queue[0].subarray(step);
          if (!queue[0].length) queue.shift();
          link.nextFree = Math.max(now, link.nextFree) + (piece.length * 1000) / (settings.kbps * 125);
        } else queue.shift();
        if (!res.write(piece)) { draining = true; res.once('drain', () => { draining = false; pump(); }); }
        if (queue.length < 4) from.resume();
      }
      if (!queue.length && ended) { pumps.delete(handle); res.end(); }
    };
    const handle = { wake: () => { if (timer) clearTimeout(timer); pump(); }, stop: () => { if (timer) clearTimeout(timer); pumps.delete(handle); } };
    pumps.add(handle);
    from.on('data', (d) => { queue.push(d); if (queue.length > 8) from.pause(); if (!timer && !draining) pump(); });
    from.on('end', () => { ended = true; if (!timer && !draining) pump(); });
    res.on('close', handle.stop);
  };
  const server = http.createServer((req, res) => {
    const isFilm = req.url.startsWith('/api/stream');
    const url = isFilm ? req.url.replace(/([?&]id=)(\d+)/, (all, k, id) => (map[id] ? `${k}${map[id]}` : all)) : req.url;
    const onward = http.request({ host: '127.0.0.1', port, path: url, method: req.method, headers: req.headers }, (r) => {
      res.writeHead(r.statusCode, r.headers);
      if (isFilm) shape(r, res); else r.pipe(res);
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
    port: server.address().port,
    set(next) { Object.assign(settings, next); for (const p of [...pumps]) p.wake(); },
    close() { for (const p of [...pumps]) p.stop(); for (const c of sockets) c.destroy(); return new Promise((r) => { server.close(r); }); },
  };
}

/** The film's bit rate in kbps, by ffprobe. */
export const kbpsOf = (file) => Number(execFileSync('ffprobe', ['-v', 'error', '-show_entries', 'format=bit_rate', '-of', 'default=nw=1:nk=1', file], { encoding: 'utf8' })) / 1000;

/** Seconds the page has read ahead of where it plays. */
export const aheadOf = (page) => page.eval(`(() => { const v = document.querySelector('video'); if (!v) return 0;
  for (let i = 0; i < v.buffered.length; i++) if (v.buffered.start(i) <= v.currentTime + 0.3 && v.buffered.end(i) > v.currentTime) return v.buffered.end(i) - v.currentTime;
  return 0; })()`);

/** Waiting events of the page's video since `after` (page ms). */
export const waitingSince = (page, after) => page.eval(`window.rig.events.filter((e) => e.type === 'waiting' && e.at > ${after}).length`);

/** Processes of this machine: pid, process group, name and resident memory (kB), from /proc. */
export function processes() {
  const out = [];
  for (const d of fs.readdirSync('/proc')) {
    if (!/^\d+$/.test(d)) continue;
    try {
      const stat = fs.readFileSync(`/proc/${d}/stat`, 'utf8');
      const close = stat.lastIndexOf(')');
      const name = stat.slice(stat.indexOf('(') + 1, close);
      const fields = stat.slice(close + 2).split(' ');
      const status = fs.readFileSync(`/proc/${d}/status`, 'utf8');
      const rss = Number(/VmRSS:\s+(\d+)/.exec(status)?.[1] ?? 0);
      out.push({ pid: Number(d), ppid: Number(fields[1]), pgid: Number(fields[2]), name, rss });
    } catch { /* gone */ }
  }
  return out;
}

/** The server's process group (npm, node): its memory in MB, and the ffmpeg (none allowed) and ffprobe (allowed) in it. */
export function serverProcesses(pgid) {
  const group = processes().filter((p) => p.pgid === pgid);
  return {
    mb: group.filter((p) => p.name === 'node' || p.name.startsWith('next')).reduce((s, p) => s + p.rss, 0) / 1024,
    ffmpeg: group.filter((p) => p.name === 'ffmpeg').map((p) => p.pid),
    ffprobe: group.filter((p) => p.name === 'ffprobe').map((p) => p.pid),
  };
}

/**
 * A logging ffmpeg and ffprobe in `dir`/bin, to put first on the server's PATH (and FFMPEG_PATH, FFPROBE_PATH): each start is
 * appended to `dir`/ffmpeg.log (ms, pid, parent pid, tool, arguments) and then runs the real one, found on PATH now
 * (without the shim). `read()` gives every start as { at, pid, ppid, tool, args }.
 */
export function ffmpegShim(dir) {
  const bin = path.join(dir, 'bin');
  const log = path.join(dir, 'ffmpeg.log');
  fs.mkdirSync(bin, { recursive: true });
  fs.writeFileSync(log, '');
  const real = (tool) => (process.env.PATH || '').split(':').filter((d) => d && path.resolve(d) !== path.resolve(bin))
    .map((d) => path.join(d, tool)).find((f) => { try { fs.accessSync(f, fs.constants.X_OK); return fs.statSync(f).isFile(); } catch { return false; } });
  const q = (x) => `'${String(x).replace(/'/g, "'\\''")}'`;
  for (const tool of ['ffmpeg', 'ffprobe']) {
    const target = real(tool);
    fs.writeFileSync(path.join(bin, tool), `#!/bin/sh
printf '%s\\t%s\\t%s\\t%s\\t%s\\n' "$(date +%s%3N)" "$$" "$PPID" ${q(tool)} "$(printf '%s ' "$@" | tr '\\t\\n' '  ' | sed 's/ $//')" >> ${q(log)}
${target ? `exec ${q(target)} "$@"` : `echo ${q(`${tool}: not found (rig shim)`)} >&2; exit 127`}
`, { mode: 0o755 });
  }
  return {
    dir: bin,
    ffmpeg: path.join(bin, 'ffmpeg'),
    ffprobe: path.join(bin, 'ffprobe'),
    log,
    read() {
      return fs.readFileSync(log, 'utf8').split('\n').filter(Boolean).map((line) => {
        const [at, pid, ppid, tool, ...rest] = line.split('\t');
        return { at: Number(at), pid: Number(pid), ppid: Number(ppid), tool, args: rest.join('\t') };
      });
    },
  };
}

/** Every ffmpeg on this machine (the gate wants none of the server's, and the rig makes clips before it starts). */
export const anyFfmpeg = () => processes().filter((p) => p.name === 'ffmpeg').map((p) => p.pid);

/**
 * The load band's controller: inside [low, high] with a margin of `margin` (1) on each side, so that trials(), which discards
 * any reading outside [low, high], keeps its trials. `step(load)` gives 'stop' when the load goes above high - margin (14 for
 * 9-15) while running, 'continue' when it goes below low + margin (10) while stopped, else null.
 */
export function bandController({ low = 9, high = 15, margin = 1 } = {}) {
  const c = { stopAbove: high - margin, continueBelow: low + margin, stopped: false };
  c.step = (l) => {
    if (!c.stopped && l > c.stopAbove) { c.stopped = true; return 'stop'; }
    if (c.stopped && l < c.continueBelow) { c.stopped = false; return 'continue'; }
    return null;
  };
  return c;
}

/**
 * `procs` busy processes, each its own process group (tracked, so they never outlive the rig), stopped and continued as a
 * whole by bandController() to keep the 1-minute load inside [low, high]: stopped above 14, continued below 10 for 9-15.
 * `ready()` waits until the load is inside the band.
 */
export function loadBand({ procs = 8, low = 9, high = 15 } = {}) {
  const kids = Array.from({ length: procs }, () => track(spawn(process.execPath, ['-e', 'for(;;);'], { detached: true, stdio: 'ignore' })));
  const control = bandController({ low, high });
  const signal = (s) => { for (const k of kids) { try { process.kill(-k.pid, s); } catch { /* gone */ } } };
  const timer = setInterval(() => {
    const act = control.step(os.loadavg()[0]);
    if (act === 'stop') signal('SIGSTOP');
    else if (act === 'continue') signal('SIGCONT');
  }, 1000);
  timer.unref?.();
  return {
    async ready(ms = 240_000) {
      const end = Date.now() + ms;
      for (;;) {
        const l = os.loadavg()[0];
        if (l >= low && l <= high) return;
        if (Date.now() > end) throw new Error(`load not inside ${low}-${high} within ${ms} ms: ${load()}`);
        await nap(2000);
      }
    },
    async close() {
      clearInterval(timer);
      signal('SIGCONT');
      await Promise.all(kids.map((k) => stop(k)));
    },
  };
}
