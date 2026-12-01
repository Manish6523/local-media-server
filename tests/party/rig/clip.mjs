// Test clip whose picture carries its own frame number, so a browser's position can be read from the screen.
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { track, trackDir, forgetDir } from './reap.mjs';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
export const RIG_DIR = path.resolve(here, '../../../.rig');
export const FPS = 50;
export const CELL = 40;
export const BITS = 16;

/**
 * 640x360, 50 fps, 2 s GOP, constant bitrate. Frame N is drawn as 16 white (1) / black (0) cells of 40x40
 * along the top, least significant bit on the left, over a black strip, on a noisy grey background so the
 * constant bitrate has something to spend. Cached under .rig/clips by its arguments.
 * Returns a promise of the path (with `.child`, the ffmpeg process, while it is being made). A clip that was
 * not finished is never left in the cache: it is written to a temporary name and renamed.
 */
export function makeClip({ seconds, kbps = 4000, audio = 'aac', container = 'mp4', tracks = 1 }) {
  const dir = path.join(RIG_DIR, 'clips');
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `clip-${seconds}s-${kbps}k-${audio}${tracks > 1 ? `-${tracks}a` : ''}.${container}`);
  if (fs.existsSync(file)) return Object.assign(Promise.resolve(file), { child: null });

  const boxes = Array.from({ length: BITS }, (_, i) =>
    `drawbox=x=${CELL * i}:y=0:w=${CELL}:h=${CELL}:color=white:t=fill:enable='mod(floor(n/${2 ** i})\\,2)'`);
  const video = [`color=c=gray:s=640x360:r=${FPS}`, 'noise=alls=80:allf=t',
    `drawbox=x=0:y=0:w=640:h=${CELL}:color=black:t=fill`, ...boxes, 'format=yuv420p'].join(',');
  const rate = `${kbps}k`;
  const args = ['-y', '-v', 'error', '-f', 'lavfi', '-i', video];
  // Track n sounds at 440 n Hz.
  if (audio !== 'none') for (let n = 1; n <= tracks; n++) args.push('-f', 'lavfi', '-i', `sine=frequency=${440 * n}:sample_rate=48000`);
  if (tracks > 1) for (let n = 0; n <= tracks; n++) args.push('-map', String(n));
  args.push('-t', String(seconds), '-c:v', 'libx264', '-preset', 'veryfast', '-b:v', rate, '-minrate', rate,
    '-maxrate', rate, '-bufsize', rate, '-x264-params', 'nal-hrd=cbr:force-cfr=1',
    '-g', String(FPS * 2), '-keyint_min', String(FPS * 2), '-sc_threshold', '0');
  if (audio === 'none') args.push('-an'); else args.push('-c:a', audio, '-b:a', '96k', '-shortest');
  if (container === 'mp4') args.push('-movflags', '+faststart');
  const tmp = trackDir(`${file}.${process.pid}.tmp.${container}`);
  const child = track(spawn('ffmpeg', [...args, tmp], { stdio: ['ignore', 'ignore', 'inherit'], detached: true }));
  const done = new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('exit', (code) => {
      if (code === 0) { fs.renameSync(tmp, file); forgetDir(tmp); resolve(file); return; }
      fs.rmSync(tmp, { force: true }); forgetDir(tmp);
      reject(new Error(`ffmpeg exited ${code} making ${file}`));
    });
  });
  return Object.assign(done, { child });
}
