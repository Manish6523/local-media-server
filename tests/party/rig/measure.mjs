// Reads where a page really is from the picture: the frame number drawn on the clip (see clip.mjs).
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
