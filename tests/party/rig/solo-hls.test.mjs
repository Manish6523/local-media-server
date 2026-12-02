// Solo HLS (spec 11.10): an MKV with AC3 audio, B-frames and a 7 s GOP, resumed at 21 s. The copied stream starts
// a GOP earlier (14 s); the player must still show 21.0 s (the picture and the time shown, ± 0.1 s), and subtitle
// cues must fall on the right frames (± 0.1 s).
// Run in Task 7: node --test tests/party/rig/solo-hls.test.mjs
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { RIG_DIR, FPS, CELL, BITS } from './clip.mjs';
import { launch, sleep } from './browser.mjs';
import { startRigServer } from './server.mjs';
import { READ } from './measure.mjs';
import { button, until } from './ui.mjs';
import { track, trackDir, forgetDir } from './reap.mjs';

const SECONDS = 40;
const GOP = 7;
const RESUME = 21;

/** The rig's frame-numbered picture (clip.mjs), H.264 with B-frames and a 7 s GOP, AC3 audio, in MKV; cached. */
function makeBframeClip() {
  const dir = path.join(RIG_DIR, 'clips');
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `solo-hls-${SECONDS}s-gop${GOP}-bf2-ac3.mkv`);
  if (fs.existsSync(file)) return Promise.resolve(file);
  const boxes = Array.from({ length: BITS }, (_, i) =>
    `drawbox=x=${CELL * i}:y=0:w=${CELL}:h=${CELL}:color=white:t=fill:enable='mod(floor(n/${2 ** i})\\,2)'`);
  const video = [`color=c=gray:s=640x360:r=${FPS}`, `drawbox=x=0:y=0:w=640:h=${CELL}:color=black:t=fill`, ...boxes, 'format=yuv420p'].join(',');
  const tmp = trackDir(`${file}.${process.pid}.tmp.mkv`);
  const child = track(spawn('ffmpeg', ['-y', '-v', 'error', '-f', 'lavfi', '-i', video, '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000',
    '-t', String(SECONDS), '-c:v', 'libx264', '-preset', 'veryfast', '-bf', '2', '-g', String(FPS * GOP), '-keyint_min', String(FPS * GOP),
    '-sc_threshold', '0', '-c:a', 'ac3', '-b:a', '128k', '-shortest', tmp], { stdio: ['ignore', 'ignore', 'inherit'], detached: true }));
  return new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('exit', (code) => {
      if (code === 0) { fs.renameSync(tmp, file); forgetDir(tmp); resolve(file); return; }
      fs.rmSync(tmp, { force: true }); forgetDir(tmp);
      reject(new Error(`ffmpeg exited ${code} making ${file}`));
    });
  });
}

const srtTime = (t) => {
  const ms = Math.round(t * 1000);
  const p = (n, w = 2) => String(n).padStart(w, '0');
  return `${p(Math.floor(ms / 3600000))}:${p(Math.floor(ms / 60000) % 60)}:${p(Math.floor(ms / 1000) % 60)},${p(ms % 1000, 3)}`;
};

// The clip and a subtitle beside it (cue "C<k>" from k s to k + 0.5 s), alone in a library folder.
const source = await makeBframeClip();
const library = trackDir(fs.mkdtempSync(path.join(RIG_DIR, 'solo-hls-library-')));
const clip = path.join(library, 'solo.mkv');
try { fs.linkSync(source, clip); } catch { fs.copyFileSync(source, clip); }
fs.writeFileSync(path.join(library, 'solo.en.srt'),
  Array.from({ length: SECONDS - 1 }, (_, i) => `${i + 1}\n${srtTime(i + 1)} --> ${srtTime(i + 1.5)}\nC${i + 1}\n`).join('\n'));

let rig = null;
let page = null;
after(async () => {
  if (page) await page.close().catch(() => {});
  if (rig) await rig.close();
  fs.rmSync(library, { recursive: true, force: true });
  forgetDir(library);
});

/**
 * The time the player shows, read from the played part of its scrubber (more exact than the m:ss text). The volume
 * bar's fill has the same classes and comes first, so the scrubber's is told apart by its glow.
 */
const SHOWN = `(() => {
  const fill = document.querySelector('div.inset-y-0.left-0.bg-white[class*="shadow-[0_0_8px"]');
  return fill ? parseFloat(fill.style.width) : null;
})()`;
const video = "document.querySelector('video')";
// hls.js plays from a MediaSource blob URL (the src attribute is that URL too); direct play uses /api/stream?id=.
const isHls = `(() => { const v = ${video}; return !!v && v.src.startsWith('blob:'); })()`;
/** Audio decoded so far (Chrome's counter), to see that the HLS stream's audio plays. */
const AUDIO_BYTES = `${video}.webkitAudioDecodedByteCount`;

test('resumed at 21 s, the solo HLS player shows 21.0 s and its subtitles on time', { timeout: 600_000 }, async () => {
  rig = await startRigServer({ clips: [clip] });
  const id = rig.ids['solo.mkv'];
  const media = await (await fetch(`${rig.origin}/api/media?id=${id}`)).json();
  const duration = media.exactDuration;
  assert.ok(duration > SECONDS - 1, `duration ${duration}`);
  const saved = await fetch(`${rig.origin}/api/watch-progress`, {
    method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id, currentTime: RESUME, duration }),
  });
  assert.ok(saved.ok, `progress saved: ${saved.status}`);

  // No autoplay: the player stays where it resumed, so the position can be read exactly.
  page = await launch(rig.origin, { autoplay: false });
  await page.goto(`player/${id}`, `!!${video}`);

  // Chrome may play this MKV directly (AC3 then silent) or fail and switch to HLS by itself; either way it ends on HLS.
  await until(() => page.eval(`${isHls} || (${video}.readyState >= 1 && ${video}.currentTime > ${RESUME - 1})`), 30_000);
  if (!(await page.eval(isHls))) {
    await page.cdp('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 640, y: 360 });
    await page.eval(`(${button('Stream Engine')}).click()`);
    await page.waitFor(`!!${button('Direct Stream (HLS)')}`, 10_000);
    await page.eval(`(${button('Direct Stream (HLS)')}).click()`);
  }
  await page.waitFor(`${isHls} && ${video}.readyState >= 2 && ${video}.videoWidth > 0 && !${video}.seeking`, 60_000);
  await sleep(500);

  // The server's own word for where the stream starts: a GOP before 21 s, as measured (spec 11.10). The copied video
  // starts at the keyframe at 14; its audio, cut without accurate seek, may start a frame or two before.
  const playlist = await fetch(`${rig.origin}/api/hls/${id}/0/${RESUME}/playlist.m3u8`);
  await playlist.arrayBuffer();
  const start = parseFloat(playlist.headers.get('X-HLS-Actual-Start'));
  assert.ok(start <= 14.02 && start > 13.8, `X-HLS-Actual-Start ${start}`);

  const shot = await page.eval(READ);
  const picture = shot.n / FPS;
  const shownPercent = await page.eval(SHOWN);
  assert.notEqual(shownPercent, null, 'the scrubber is there');
  const shown = (shownPercent / 100) * duration;
  console.log(`[solo-hls] picture ${picture.toFixed(3)} s, shown ${shown.toFixed(3)} s, element ${shot.currentTime.toFixed(3)} s, start ${start}`);
  assert.equal(shot.playing, false, 'still where it resumed');
  assert.ok(Math.abs(picture - RESUME) <= 0.1, `the picture is at ${picture} s`);
  assert.ok(Math.abs(shown - RESUME) <= 0.1, `the player shows ${shown} s`);

  // Subtitles: each cue's element time plus the picture's (movie - element) is its movie time.
  const movieMinusElement = picture - shot.currentTime;
  const src = await page.eval(`[...${video}.querySelectorAll('track')].map((t) => t.src).find((s) => s.includes('solo.en.srt')) ?? null`);
  assert.ok(src, 'the subtitle track is there');
  assert.ok(Math.abs(parseFloat(new URL(src).searchParams.get('start')) - start) <= 0.001, `the subtitle is cut at the stream's start: ${src}`);
  const cues = await page.eval(`(async () => {
    const t = [...${video}.textTracks].find((t) => t.label.includes('solo.en.srt'));
    if (!t) return null;
    t.mode = 'hidden';
    for (let i = 0; i < 200 && !(t.cues && t.cues.length); i++) await new Promise((r) => setTimeout(r, 50));
    return [...(t.cues || [])].map((c) => ({ start: c.startTime, text: c.text }));
  })()`);
  assert.ok(cues && cues.length >= 10, `cues: ${JSON.stringify(cues)}`);
  const late = cues.map((c) => c.start + movieMinusElement - parseInt(c.text.slice(1), 10));
  const worst = Math.max(...late.map(Math.abs));
  console.log(`[solo-hls] ${cues.length} cues, worst timing error ${worst.toFixed(3)} s`);
  assert.ok(worst <= 0.1, `subtitle cues off by up to ${worst.toFixed(3)} s`);

  // The stream's audio is decoded: hls.js made an audio buffer, and playing a moment decodes audio.
  const audioBefore = await page.eval(AUDIO_BYTES);
  await page.eval(`(${video}.muted = true, ${video}.play().then(() => true))`);
  await until(async () => (await page.eval(AUDIO_BYTES)) > audioBefore, 15_000);
  await page.eval(`${video}.pause()`);
  assert.deepEqual(page.errors, []);
});
