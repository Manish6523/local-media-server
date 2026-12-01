// Test clip whose picture carries its own frame number, so a browser's position can be read from the screen.
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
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
 */
export function makeClip({ seconds, kbps = 4000, audio = 'aac' }) {
  const dir = path.join(RIG_DIR, 'clips');
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `clip-${seconds}s-${kbps}k-${audio}.mp4`);
  if (fs.existsSync(file)) return file;

  const boxes = Array.from({ length: BITS }, (_, i) =>
    `drawbox=x=${CELL * i}:y=0:w=${CELL}:h=${CELL}:color=white:t=fill:enable='mod(floor(n/${2 ** i})\\,2)'`);
  const video = [`color=c=gray:s=640x360:r=${FPS}`, 'noise=alls=80:allf=t',
    `drawbox=x=0:y=0:w=640:h=${CELL}:color=black:t=fill`, ...boxes, 'format=yuv420p'].join(',');
  const rate = `${kbps}k`;
  const args = ['-y', '-v', 'error', '-f', 'lavfi', '-i', video];
  if (audio !== 'none') args.push('-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000');
  args.push('-t', String(seconds), '-c:v', 'libx264', '-preset', 'veryfast', '-b:v', rate, '-minrate', rate,
    '-maxrate', rate, '-bufsize', rate, '-x264-params', 'nal-hrd=cbr:force-cfr=1',
    '-g', String(FPS * 2), '-keyint_min', String(FPS * 2), '-sc_threshold', '0');
  if (audio === 'none') args.push('-an'); else args.push('-c:a', audio, '-b:a', '96k', '-shortest');
  args.push('-movflags', '+faststart');
  const tmp = `${file}.${process.pid}.tmp.mp4`;
  try {
    execFileSync('ffmpeg', [...args, tmp], { stdio: ['ignore', 'ignore', 'inherit'] });
    fs.renameSync(tmp, file);
  } finally {
    fs.rmSync(tmp, { force: true });
  }
  return file;
}
