// Reads where a page really is from the picture: the frame number drawn on the clip (see clip.mjs).
import fs from 'node:fs';
import { io } from 'socket.io-client';
import { FPS, CELL, BITS } from './clip.mjs';

/** Runs in the page: wait for a presented frame, draw it, read the 16 cells. */
export const READ = `(async () => {
  const v = document.querySelector('video');
  if (!v || v.videoWidth === 0) throw new Error('no decoded video');
  const t0 = performance.now();
  let fresh = false;
  let shown = null;                                            // when the frame really reaches the screen
  const frameTime = await new Promise((resolve) => {
    let done = false;
    const finish = (t, isNew) => { if (!done) { done = true; fresh = isNew; resolve(t); } };
    if (v.requestVideoFrameCallback) v.requestVideoFrameCallback((now, m) => { shown ??= m.expectedDisplayTime; finish(now, true); });
    setTimeout(() => finish(performance.now(), false), 250);   // a paused or stalled video presents no new frame
  });
  const c = document.createElement('canvas');
  c.width = v.videoWidth; c.height = v.videoHeight;
  const ctx = c.getContext('2d', { willReadFrequently: true });
  ctx.drawImage(v, 0, 0);
  let n = 0;
  const y = ${CELL / 2};
  for (let i = 0; i < ${BITS}; i++) {
    const p = ctx.getImageData(${CELL} * i + ${CELL / 2}, y, 1, 1).data;
    if ((p[0] + p[1] + p[2]) / 3 > 128) n += 2 ** i;
  }
  return { n, t0, frameTime, shown: fresh ? shown : frameTime, t1: performance.now(), fresh, rate: v.playbackRate, playing: !v.paused && !v.ended, currentTime: v.currentTime };
})()`;

/**
 * screenPosition(page) -> { at, position, frame, playing, rate, fresh }
 * `position` is frame / 50 in seconds of movie time; `at` is when that frame was on screen, in this
 * process's Date.now() milliseconds (the page's own clock, skewed or not, is never used). `playing` means the
 * page is not paused and presented a new frame while we looked: a stalled page (buffering, frozen) is not playing.
 */
export async function screenPosition(page) {
  const sent = Date.now();
  const r = await page.eval(READ);
  const received = Date.now();
  // The page spent (t1 - t0) answering; the rest of the round trip is split evenly between the two legs.
  const legs = Math.max(0, received - sent - (r.t1 - r.t0));
  const at = sent + legs / 2 + (r.frameTime - r.t0);
  return { at, position: r.n / FPS, frame: r.n, playing: r.playing && r.fresh, fresh: r.fresh, rate: r.rate };
}

/**
 * Seconds by which `a` is ahead of `b` at the same instant. A playing page is carried forward to the
 * moment of the later sample at its playback rate; a paused or stalled one stays where it is.
 */
export function gap(a, b) {
  const at = Math.max(a.at, b.at);
  const carry = (s) => (s.playing ? s.position + ((at - s.at) / 1000) * (s.rate ?? 1) : s.position);
  return carry(a) - carry(b);
}

/** The version the server speaks, read from the source because plain node cannot import it. */
const PROTOCOL = Number(/PROTOCOL = (\d+)/.exec(fs.readFileSync(new URL('../../../lib/party/protocol.ts', import.meta.url), 'utf8'))[1]);

/** Where the film is at server time `now` (ms), in seconds. */
function filmPosition(t, now) {
  const p = t.position + (t.playing ? Math.max(0, now - t.at) / 1000 : 0);
  return Math.max(0, t.duration > 0 ? Math.min(t.duration, p) : p);
}

/**
 * Seconds by which a sample of `screenPosition` is ahead of the timeline (negative: behind).
 * `serverNow(localMs)` gives the server time of a Date.now() of this process, as `observe().serverNow` does.
 */
export function errorAgainst(timeline, sample, serverNow) {
  return sample.position - filmPosition(timeline, serverNow(sample.at));
}

/**
 * observe(origin, code) -> { timeline(serverMs?), serverNow(localMs?), close() }
 * Joins as an ordinary member that plays nothing: it reports itself hidden, so nobody waits for it. A started
 * party has to let it in (within 30 s). Made host it fails, from then on and at close(): nobody would lead. `timeline()` is the step in force at that server time, now if omitted,
 * so one that is announced but not due yet is not used early. It throws once the connection is lost.
 */
export async function observe(origin, code, { name = 'Observer' } = {}) {
  const socket = io(origin, { auth: { protocol: PROTOCOL }, reconnection: false, forceNew: true, transports: ['websocket'] });
  const timers = [];
  let steps = [];
  let pings = [];
  let rtt = 0;
  let memberId = null;
  let failure = null;

  const ask = (event, data) => socket.timeout(5000).emitWithAck(event, data);
  const accept = (t) => {
    if (steps.some((s) => s.rev === t.rev)) return;
    const was = steps.at(-1)?.mediaId;
    // In any order: the seat may come after a newer step. A newer one replaces any at or after its moment.
    const all = [...steps, t];
    steps = all.filter((s) => !all.some((n) => n.rev > s.rev && n.at <= s.at)).sort((a, b) => a.rev - b.rev);
    while (steps.length > 1 && steps[1].at < serverNow() - 60_000) steps.shift();
    if (steps.at(-1).mediaId !== was) report();
  };
  const serverNow = (localMs = Date.now()) => {
    const best = pings.reduce((a, b) => (b.rtt < a.rtt ? b : a));
    return localMs + best.offset;
  };
  const ping = async () => {
    const sent = performance.now();
    const { ok, serverTime } = await ask('party:ping');
    const took = performance.now() - sent;
    if (!ok) return;
    rtt = took;
    pings = [...pings, { rtt: took, offset: serverTime - (Date.now() - took / 2) }].slice(-16);
  };
  const report = () => {
    const t = steps.at(-1);
    socket.volatile.emit('party:report', {
      rev: t?.rev ?? 0, mediaId: t?.mediaId ?? 0, position: 0, buffered: 0, stalled: false, loaded: false,
      hidden: true, blocked: false, ended: false, cannotPlay: false, rtt,
    });
  };
  const check = () => { if (failure) throw failure; };
  const noteMembers = (members) => {
    if (memberId !== null && members.some((m) => m.id === memberId && m.isHost)) failure ??= new Error('the observer was made host');
  };
  const leave = async () => {
    timers.forEach(clearInterval);
    if (socket.connected) await ask('party:leave').catch(() => {});
    socket.disconnect();
  };

  try {
    await new Promise((resolve, reject) => { socket.once('connect', resolve); socket.once('connect_error', reject); });
    for (let i = 0; i < 8; i++) await ping();
    if (!pings.length) throw new Error('the server does not answer party:ping');
    socket.on('party:timeline', accept);
    socket.on('party:members', ({ members }) => noteMembers(members));
    const letIn = new Promise((resolve, reject) => {
      socket.once('party:approved', resolve);
      socket.once('party:declined', ({ reason }) => reject(new Error(`not let in: ${reason}`)));
      socket.once('disconnect', () => reject(new Error('disconnected')));
    });
    letIn.catch(() => {}); // also when nobody waits for it
    let seat = await ask('party:join', { code, name });
    if (seat.error === 'pending') seat = await letIn;
    if (!seat.ok) throw new Error(`cannot observe ${code}: ${seat.error}`);
    memberId = seat.memberId;
    noteMembers(seat.snapshot.members);
    check();
    seat.snapshot.timelines.forEach(accept);
    report();
  } catch (error) {
    await leave();
    throw error;
  }
  timers.push(setInterval(report, 1000), setInterval(() => ping().catch(() => {}), 10_000));
  return {
    timeline(serverMs = serverNow()) {
      check();
      if (!socket.connected) throw new Error('the observer is not connected any more');
      return steps.findLast((s) => s.at <= serverMs) ?? steps[0];
    },
    serverNow(localMs) {
      check();
      return serverNow(localMs);
    },
    async close() {
      await leave();
      check();
    },
  };
}
