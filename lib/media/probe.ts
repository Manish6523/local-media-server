// What ffprobe says about a file, asked once per version of the file and never on the event loop.
// The cache is a globalThis singleton (the lib/gpu-detect.ts pattern): Next bundles its own copy of lib/, and
// server.ts and the routes must share one.
import { execFile as nodeExecFile, type ChildProcess } from "child_process";
import { stat } from "fs/promises";
import path from "path";
import { FFPROBE } from "../ffmpeg";

export interface ProbeVideo {
  codec: string;
  profile: string;
  level: number;
  pixFmt: string;
  width: number;
  height: number;
  is10bit: boolean;
  /** Seconds: the video stream's `start_time` (source timestamp of its first frame). */
  firstPts: number;
}

export interface ProbeAudio {
  /** The stream's index in the file (as `0:<index>`), not its place among the audio tracks. */
  index: number;
  codec: string;
  profile: string;
  channels: number;
  language: string | null;
  /** The `title` tag, else the `handler_name` tag (MP4 names its tracks there). */
  title: string | null;
}

export interface ProbeSubtitle {
  /** The stream's index in the file. */
  index: number;
  codec: string;
  language: string | null;
  title: string | null;
}

export interface ProbeResult {
  /** Seconds, 0 when the file does not say. */
  duration: number;
  /** The format's `start_time` in seconds. Movie time = source timestamp − startTime. */
  startTime: number;
  /** For `video/<container>`: "mp4", "webm", "matroska", or ffprobe's first format name. */
  container: string;
  /** The first video stream that is not cover art. */
  video: ProbeVideo | null;
  audio: ProbeAudio[];
  subtitles: ProbeSubtitle[];
}

/** child_process.execFile as called here (with a string encoding). Tests inject their own. */
export type ProbeExecFile = (
  file: string,
  args: string[],
  options: { encoding: "utf8"; timeout: number; killSignal: NodeJS.Signals; windowsHide: boolean; maxBuffer: number },
  callback: (error: Error | null, stdout: string, stderr: string) => void,
) => ChildProcess | unknown;

const PROBE_TIMEOUT = 15_000;
const KEYFRAME_TIMEOUT = 4_000;
const KEPT = 2000;

interface Entry { size: number; mtimeMs: number; result: Promise<ProbeResult> }

interface ProbeState {
  /** By path. A file whose size or mtime changed is probed again and replaces its entry. */
  cache: Map<string, Entry>;
  execFile: ProbeExecFile | null;
}

declare global {
  var __vidlockProbe: ProbeState | undefined;
}

function state(): ProbeState {
  return (globalThis.__vidlockProbe ??= { cache: new Map(), execFile: null });
}

/** Tests: run ffprobe through `fn` instead (null restores child_process.execFile). */
export function setProbeExecFile(fn: ProbeExecFile | null): void {
  state().execFile = fn;
}

export function clearProbeCache(): void {
  state().cache.clear();
}

function run(args: string[], timeout: number): Promise<string> {
  const exec = state().execFile ?? (nodeExecFile as unknown as ProbeExecFile);
  return new Promise((resolve, reject) => {
    exec(FFPROBE, args, { encoding: "utf8", timeout, killSignal: "SIGKILL", windowsHide: true, maxBuffer: 16 << 20 }, (error, stdout) => {
      if (error) reject(error);
      else resolve(stdout);
    });
  });
}

/**
 * The file's streams and format. Cached by path, size and mtime; calls at the same time share one ffprobe; a
 * failure is not kept, so the next call tries again.
 */
export async function probe(file: string): Promise<ProbeResult> {
  const { size, mtimeMs } = await stat(file);
  const { cache } = state();
  const known = cache.get(file);
  if (known && known.size === size && known.mtimeMs === mtimeMs) {
    cache.delete(file); // most recently used last
    cache.set(file, known);
    return known.result;
  }
  const result = run(["-v", "error", "-print_format", "json", "-show_format", "-show_streams", "-i", file], PROBE_TIMEOUT)
    .then((out) => parse(file, JSON.parse(out)));
  const entry: Entry = { size, mtimeMs, result };
  cache.delete(file);
  cache.set(file, entry);
  while (cache.size > KEPT) cache.delete(cache.keys().next().value as string);
  result.catch(() => { if (cache.get(file) === entry) cache.delete(file); });
  return result;
}

const num = (v: unknown, fallback = 0): number => {
  const n = typeof v === "number" ? v : parseFloat(String(v));
  return Number.isFinite(n) ? n : fallback;
};
/** The parts of ffprobe's JSON read here; anything may be missing. */
interface RawStream {
  index?: number; codec_type?: string; codec_name?: string; profile?: string; level?: number; pix_fmt?: string;
  width?: number; height?: number; channels?: number; start_time?: string;
  disposition?: { attached_pic?: number }; tags?: Record<string, string>;
}
interface RawProbe { streams?: RawStream[]; format?: { format_name?: string; duration?: string; start_time?: string } }

const tag = (s: RawStream, name: string): string | null => {
  const tags = s.tags ?? {};
  const v = tags[name] ?? tags[name.toUpperCase()];
  return typeof v === "string" && v !== "" ? v : null;
};

function containerOf(file: string, formatName: string): string {
  const names = formatName.split(",");
  const ext = path.extname(file).toLowerCase();
  if (names.includes("matroska")) return ext === ".webm" ? "webm" : "matroska";
  if (names.includes("mp4") || names.includes("mov")) return "mp4";
  return names[0] || ext.slice(1) || "unknown";
}

function parse(file: string, data: RawProbe): ProbeResult {
  const streams: RawStream[] = Array.isArray(data?.streams) ? data.streams : [];
  const format = data?.format ?? {};
  if (!format.format_name) throw new Error("ffprobe: no format");
  const v = streams.find((s) => s.codec_type === "video" && s.disposition?.attached_pic !== 1);
  const pixFmt = String(v?.pix_fmt ?? "");
  const profile = String(v?.profile ?? "");
  return {
    duration: Math.max(0, num(format.duration)),
    startTime: num(format.start_time),
    container: containerOf(file, String(format.format_name)),
    video: v ? {
      codec: String(v.codec_name ?? "unknown").toLowerCase(),
      profile,
      level: Math.round(num(v.level, -99)),
      pixFmt,
      width: num(v.width),
      height: num(v.height),
      is10bit: /p1[0-6](le|be)$/.test(pixFmt) || /\b10\b/.test(profile),
      firstPts: num(v.start_time),
    } : null,
    audio: streams.filter((s) => s.codec_type === "audio").map((s) => ({
      index: num(s.index),
      codec: String(s.codec_name ?? "unknown").toLowerCase(),
      profile: String(s.profile ?? ""),
      channels: num(s.channels),
      language: tag(s, "language"),
      title: tag(s, "title") ?? tag(s, "handler_name"),
    })),
    subtitles: streams.filter((s) => s.codec_type === "subtitle").map((s) => ({
      index: num(s.index),
      codec: String(s.codec_name ?? "unknown").toLowerCase(),
      language: tag(s, "language"),
      title: tag(s, "title"),
    })),
  };
}

/**
 * The time of the last video keyframe at or before `t` (looked for in the 20 s before it), or `t` when none is found
 * or ffprobe fails. Source timestamps, as ffprobe gives them. A hint only: what FFmpeg really starts at is measured.
 */
export async function keyframeBefore(file: string, t: number): Promise<number> {
  if (t <= 0) return 0;
  try {
    const out = await run([
      "-v", "quiet", "-select_streams", "v:0", "-read_intervals", `${Math.max(0, t - 20)}%${t + 0.25}`,
      "-show_packets", "-show_entries", "packet=pts_time,flags", "-of", "csv=p=0", "-i", file,
    ], KEYFRAME_TIMEOUT);
    let best = t;
    let found = false;
    for (const line of out.split(/\r?\n/)) {
      const [ptsStr, flags] = line.trim().split(",");
      if (!ptsStr || !flags || !flags.includes("K")) continue;
      const pts = parseFloat(ptsStr);
      if (!Number.isNaN(pts) && pts <= t + 0.05 && (!found || pts > best)) { best = pts; found = true; }
    }
    return found ? best : t;
  } catch {
    return t;
  }
}

const hex2 = (n: number) => Math.max(0, Math.min(255, Math.round(n))).toString(16).toUpperCase().padStart(2, "0");

const AVC_PROFILES: [RegExp, number, number][] = [
  // [profile name, profile_idc, constraint flags]
  [/^constrained baseline$/, 66, 0xe0],
  [/^baseline$/, 66, 0x00],
  [/^main$/, 77, 0x40],
  [/^extended$/, 88, 0x00],
  [/^high$/, 100, 0x00],
  [/^high 10( intra)?$/, 110, 0x00],
  [/^high 4:2:2( intra)?$/, 122, 0x00],
  [/^high 4:4:4/, 244, 0x00],
];

function videoCodec(v: ProbeVideo | null): string {
  if (!v) return "";
  const profile = v.profile.toLowerCase();
  const bits = v.is10bit ? "10" : "08";
  switch (v.codec) {
    case "h264": {
      const [, idc, flags] = AVC_PROFILES.find(([re]) => re.test(profile)) ?? [null, 100, 0];
      const level = v.level > 0 ? v.level : 40;
      return `avc1.${hex2(idc)}${hex2(flags)}${hex2(level)}`;
    }
    case "hevc": {
      const main10 = profile.includes("10") || v.is10bit;
      const level = v.level > 0 ? v.level : 120;
      return main10 ? `hvc1.2.4.L${level}.B0` : `hvc1.1.6.L${level}.B0`;
    }
    case "vp9": {
      const p = /profile (\d)/.exec(profile)?.[1] ?? "0";
      const level = v.level > 0 ? String(v.level).padStart(2, "0") : "41";
      return `vp09.0${p}.${level}.${bits}`;
    }
    case "av1": {
      const p = profile.includes("professional") ? 2 : profile.includes("high") ? 1 : 0;
      const level = v.level >= 0 ? String(v.level).padStart(2, "0") : "08";
      return `av01.${p}.${level}M.${bits}`;
    }
    case "vp8":
      return "vp8";
    default:
      return v.codec;
  }
}

const AUDIO_CODECS: Record<string, string> = {
  mp3: "mp3", opus: "opus", vorbis: "vorbis", flac: "flac", ac3: "ac-3", eac3: "ec-3", dts: "dtsc", truehd: "mlpa", alac: "alac",
};

function audioCodec(a: ProbeAudio | undefined): string {
  if (!a) return "";
  if (a.codec === "aac") {
    const p = a.profile.toLowerCase();
    if (p === "he-aacv2") return "mp4a.40.29";
    if (p === "he-aac") return "mp4a.40.5";
    return "mp4a.40.2";
  }
  return AUDIO_CODECS[a.codec] ?? a.codec;
}

/** RFC 6381 codec strings for the video and for audio track `audioIndex` (its place among the audio tracks). */
export function codecString(p: ProbeResult, audioIndex: number): { video: string; audio: string } {
  return { video: videoCodec(p.video), audio: audioCodec(p.audio[audioIndex]) };
}
