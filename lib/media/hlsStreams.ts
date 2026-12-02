// Solo HLS streams (spec 11.10): where each really starts, when each was last asked for, and the sweep that removes
// a stream's directory 10 minutes after that, whether its FFmpeg still runs or has exited.
// One registry per process on globalThis (the lib/gpu-detect.ts pattern): Next bundles its own copy of lib/, and
// server.ts starts the sweep and stops the FFmpegs on exit.
import { execFile } from "child_process";
import fs from "fs";
import path from "path";
import { FFPROBE } from "../ffmpeg";
import { PATHS } from "../paths";

/** A stream's directory is removed this long after its last access. */
export const STREAM_IDLE_MS = 10 * 60 * 1000;
const SWEEP_EVERY_MS = 60 * 1000;
/** The first segment FFmpeg's hls muxer writes (`seg_%03d.ts`). */
export const FIRST_SEGMENT = "seg_000.ts";
export const START_FILE = "start.txt";
/**
 * Added to every output timestamp (`-output_ts_offset`). MPEG-TS cannot carry a negative dts; a stream with B-frames
 * cut at the file's first keyframe would have one, and the muxer would shift the whole stream by the B-frame delay
 * (measured: 0.08 s), which the first segment's start_time could not tell apart from the real start.
 */
export const HLS_TS_OFFSET = 1;

interface Killable { kill(signal?: NodeJS.Signals | number): unknown }

interface Registry {
  /** Last access per stream directory, kept apart from the running FFmpegs: a finished stream is still swept. */
  access: Map<string, { dir: string; at: number }>;
  running: Map<string, Killable>;
  /** Measured starts, and measurements under way, by directory. */
  starts: Map<string, number>;
  measuring: Map<string, Promise<number | null>>;
  timer: ReturnType<typeof setInterval> | null;
  clock: (() => number) | null;
}

declare global {
  var __vidlockHls: Registry | undefined;
}

const reg: Registry = (globalThis.__vidlockHls ??= {
  access: new Map(), running: new Map(), starts: new Map(), measuring: new Map(), timer: null, clock: null,
});

/** For tests: the clock the accesses and the sweep use (null: Date.now). */
export function setHlsClock(fn: (() => number) | null): void { reg.clock = fn; }
const now = () => (reg.clock ? reg.clock() : Date.now());

/** A stream folder is a direct child of the cache, never anything else. */
const isStreamDir = (dir: string, base: string) => path.dirname(path.resolve(dir)) === path.resolve(base);

/** A request for any file of the stream. A folder that is not directly in the cache is never registered. */
export function touchStream(key: string, dir: string): void {
  if (!isStreamDir(dir, PATHS.hlsCache)) return;
  reg.access.set(key, { dir, at: now() });
}

export function setStreamRunning(key: string, ffmpeg: Killable): void { reg.running.set(key, ffmpeg); }
/** FFmpeg exited; only the one that is registered is forgotten. */
export function clearStreamRunning(key: string, ffmpeg?: Killable): void {
  if (!ffmpeg || reg.running.get(key) === ffmpeg) reg.running.delete(key);
}
export function isStreamRunning(key: string): boolean { return reg.running.has(key); }

/**
 * Removes every stream directory not accessed for 10 min, stopping its FFmpeg if it still runs. A directory under
 * `base` that was never accessed in this process (left by an earlier one) gets its clock started now.
 * Returns the keys removed.
 */
export function sweepHlsStreams(base: string = PATHS.hlsCache): string[] {
  const t = now();
  try {
    for (const name of fs.readdirSync(base)) {
      if (!reg.access.has(name) && fs.statSync(path.join(base, name)).isDirectory()) reg.access.set(name, { dir: path.join(base, name), at: t });
    }
  } catch { /* no cache yet */ }
  const removed: string[] = [];
  for (const [key, { dir, at }] of reg.access) {
    // Only folders directly in the cache are ever removed.
    if (!isStreamDir(dir, base)) { reg.access.delete(key); continue; }
    if (t - at <= STREAM_IDLE_MS) continue;
    const ffmpeg = reg.running.get(key);
    if (ffmpeg) {
      console.log(`[HLS] Stopping inactive transcode: ${key}`);
      try { ffmpeg.kill("SIGTERM"); } catch { /* already gone */ }
      reg.running.delete(key);
    }
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch (err) {
      // Still in use (EBUSY on Windows): kept in the registry, so the next sweep tries again.
      console.warn(`[HLS] Could not remove ${key} yet:`, (err as Error).message);
      continue;
    }
    reg.access.delete(key);
    reg.starts.delete(dir);
    removed.push(key);
  }
  return removed;
}

/** Sweeps once a minute; started once per process, whoever asks first. */
export function startHlsSweep(): void {
  if (reg.timer) return;
  reg.timer = setInterval(() => sweepHlsStreams(), SWEEP_EVERY_MS);
  reg.timer.unref?.();
}

/** Stops every running FFmpeg (the server is exiting). */
export function stopHlsStreams(): void {
  for (const ffmpeg of reg.running.values()) { try { ffmpeg.kill("SIGTERM"); } catch { /* already gone */ } }
  reg.running.clear();
}

/** start.txt of a stream directory, if written. */
export function readStreamStart(dir: string): number | null {
  const known = reg.starts.get(dir);
  if (known !== undefined) return known;
  try {
    const v = parseFloat(fs.readFileSync(path.join(dir, START_FILE), "utf8"));
    if (Number.isFinite(v)) { reg.starts.set(dir, v); return v; }
  } catch { /* not measured yet */ }
  return null;
}

/** The earliest pts over all streams of a segment (its format start_time): hls.js maps that to element time 0. */
function firstPts(file: string): Promise<number> {
  return new Promise((resolve, reject) => {
    execFile(FFPROBE, ["-v", "error", "-show_entries", "format=start_time", "-of", "csv=p=0", "-i", file],
      { timeout: 4000, killSignal: "SIGKILL", windowsHide: true }, (err, out) => {
        const v = parseFloat(String(out));
        if (err || !Number.isFinite(v)) reject(err ?? new Error(`no start_time in ${file}`));
        else resolve(v);
      });
  });
}

/**
 * Where the stream in `dir` really starts, in movie time: the earliest start_time over the streams of its first
 * segment (written with -copyts, so in source timestamps, plus HLS_TS_OFFSET) minus that offset and the source's
 * format start_time. Audio may start a frame before the video; hls.js maps whichever is first to element time 0.
 * Measured once, when the first segment is complete, and kept in start.txt; null when it cannot be measured (it is
 * tried again on the next request).
 */
export function streamStart(dir: string, sourceStart: number): Promise<number | null> {
  const known = readStreamStart(dir);
  if (known !== null) return Promise.resolve(known);
  let pending = reg.measuring.get(dir);
  if (!pending) {
    pending = firstPts(path.join(dir, FIRST_SEGMENT)).then((pts) => {
      const start = Math.round((pts - HLS_TS_OFFSET - (Number.isFinite(sourceStart) ? sourceStart : 0)) * 1000) / 1000;
      const file = path.join(dir, START_FILE);
      fs.writeFileSync(`${file}.tmp`, String(start));
      fs.renameSync(`${file}.tmp`, file);
      reg.starts.set(dir, start);
      return start;
    }, (err) => {
      console.error(`[HLS] Could not measure the start of ${path.basename(dir)}:`, err);
      return null;
    }).catch(() => null).finally(() => { reg.measuring.delete(dir); });
    reg.measuring.set(dir, pending);
  }
  return pending;
}
