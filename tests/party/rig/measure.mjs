// Reads where a page really is from the picture: the frame number drawn on the clip (see clip.mjs).
import { FPS, CELL, BITS } from './clip.mjs';

/** Runs in the page: wait for a presented frame, draw it, read the 16 cells. */
const READ = `(async () => {
  const v = document.querySelector('video');
  if (!v || v.videoWidth === 0) throw new Error('no decoded video');
  const t0 = performance.now();
  const frameTime = await new Promise((resolve) => {
    let done = false;
    const finish = (t) => { if (!done) { done = true; resolve(t); } };
    if (v.requestVideoFrameCallback) v.requestVideoFrameCallback((now) => finish(now));
    setTimeout(() => finish(performance.now()), 250);   // a paused video presents no new frame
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
  return { n, t0, frameTime, t1: performance.now(), playing: !v.paused && !v.ended, currentTime: v.currentTime };
})()`;

/**
 * screenPosition(page) -> { at, position, frame, playing }
 * `position` is frame / 50 in seconds of movie time; `at` is when that frame was on screen, in this
 * process's Date.now() milliseconds (the page's own clock, skewed or not, is never used).
 */
export async function screenPosition(page) {
  const sent = Date.now();
  const r = await page.eval(READ);
  const received = Date.now();
  // The page spent (t1 - t0) answering; the rest of the round trip is split evenly between the two legs.
  const legs = Math.max(0, received - sent - (r.t1 - r.t0));
  const at = sent + legs / 2 + (r.frameTime - r.t0);
  return { at, position: r.n / FPS, frame: r.n, playing: r.playing };
}

/**
 * Seconds by which `a` is ahead of `b` at the same instant. A playing page is carried forward to the
 * moment of the later sample; a paused one stays where it is.
 */
export function gap(a, b) {
  const at = Math.max(a.at, b.at);
  const carry = (s) => (s.playing ? s.position + (at - s.at) / 1000 : s.position);
  return carry(a) - carry(b);
}
