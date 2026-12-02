import { NextRequest, NextResponse } from "next/server";
import { spawn, execSync, ChildProcess } from "child_process";
import fs from "fs";
import path from "path";
import os from "os";
import { getMediaById } from "@/lib/db";
import { getDetectedGPU, type GPUCapability } from "@/lib/gpu-detect";
import { FFMPEG, FFPROBE } from "@/lib/ffmpeg";
import { PATHS } from "@/lib/paths";
import { isStreamRequest } from "./params";

export const dynamic = "force-dynamic";
const CACHE_BASE = PATHS.hlsCache;

// Ensure base cache dir exists
if (!fs.existsSync(CACHE_BASE)) {
  fs.mkdirSync(CACHE_BASE, { recursive: true });
}

// Global registry of active transcode processes
interface ActiveTranscode {
  ffmpeg: ChildProcess;
  lastAccessed: number;
  dir: string;
  actualStartSec: number;
}

const activeTranscodes = new Map<string, ActiveTranscode>();

function findNearestKeyframeBefore(filepath: string, targetSec: number): number {
  if (targetSec <= 0) return 0;
  try {
    const startWindow = Math.max(0, targetSec - 20);
    const out = execSync(
      `"${FFPROBE}" -v quiet -select_streams v:0 -read_intervals ${startWindow}%${targetSec + 0.25} -show_packets -show_entries packet=pts_time,flags -of csv=p=0 "${filepath}"`,
      { timeout: 4000, encoding: "utf8" }
    );
    let bestPts = targetSec;
    for (const line of out.split(/\r?\n/)) {
      const [ptsStr, flags] = line.trim().split(",");
      if (!ptsStr || !flags || !flags.includes("K")) continue;
      const pts = parseFloat(ptsStr);
      if (!isNaN(pts) && pts <= targetSec + 0.05) {
        bestPts = pts;
      }
    }
    return bestPts;
  } catch {
    return targetSec;
  }
}
 
// Cache ffprobe pixel format results per filepath to avoid re-probing
const pixelFormatCache = new Map<string, boolean>();
// Cache audio codec results per filepath+track to avoid re-probing
const audioCodecCache = new Map<string, string>();

interface VideoStreamInfo {
  codec: string;
  is10bit: boolean;
}

const videoStreamCache = new Map<string, VideoStreamInfo>();

function detectVideoInfo(filepath: string): VideoStreamInfo {
  const cached = videoStreamCache.get(filepath);
  if (cached !== undefined) return cached;

  try {
    const probeResult = execSync(
      `"${FFPROBE}" -v quiet -print_format json -show_streams "${filepath}"`,
      { encoding: 'utf8', timeout: 10000 }
    );
    const streams = JSON.parse(probeResult).streams;
    const videoStream = streams?.find((s: any) => s.codec_type === 'video');
    const codec = (videoStream?.codec_name || 'unknown').toLowerCase();
    const is10bit = videoStream?.pix_fmt?.includes('10le') ||
                    videoStream?.pix_fmt?.includes('10be') ||
                    videoStream?.profile?.toLowerCase()?.includes('10') || false;
    const info: VideoStreamInfo = { codec, is10bit };
    videoStreamCache.set(filepath, info);
    return info;
  } catch (err) {
    console.error('[HLS] ffprobe video detection failed:', err);
    const fallback: VideoStreamInfo = { codec: 'unknown', is10bit: false };
    videoStreamCache.set(filepath, fallback);
    return fallback;
  }
}

function detect10bit(filepath: string): boolean {
  return detectVideoInfo(filepath).is10bit;
}

function detectAudioCodec(filepath: string, trackNum: number): string {
  const cacheKey = `${filepath}:${trackNum}`;
  const cached = audioCodecCache.get(cacheKey);
  if (cached !== undefined) return cached;

  try {
    const probeResult = execSync(
      `"${FFPROBE}" -v quiet -print_format json -show_streams -select_streams a "${filepath}"`,
      { encoding: 'utf8', timeout: 10000 }
    );
    const audioStreams = JSON.parse(probeResult).streams;
    const track = audioStreams?.[trackNum];
    const codec = (track?.codec_name || 'unknown').toLowerCase();
    audioCodecCache.set(cacheKey, codec);
    return codec;
  } catch (err) {
    console.error('[HLS] ffprobe audio detection failed:', err);
    audioCodecCache.set(cacheKey, 'unknown');
    return 'unknown';
  }
}

// ─── Dynamic HLS FFmpeg Arg Builder ──────────────────────────────

function buildHlsArgs(
  gpu: GPUCapability,
  filepath: string,
  startSec: number,
  trackNum: number,
  videoInfo: VideoStreamInfo,
  audioCodec: string,
  outDir: string,
  playlistPath: string,
): string[] {
  const args: string[] = ["-hide_banner"];

  // Video is copied as-is (-c:v copy) — 0% CPU usage, original video quality, instant seeking.
  const canCopyVideo = (videoInfo.codec === "h264" || videoInfo.codec === "avc") && !videoInfo.is10bit;

  // ── Hardware acceleration (only when re-encoding video) ─────────
  if (!canCopyVideo) {
    if (gpu.type === "vaapi" && gpu.device) {
      args.push("-hwaccel", "vaapi", "-hwaccel_device", gpu.device, "-hwaccel_output_format", "vaapi");
    } else if (gpu.type === "nvenc") {
      args.push("-hwaccel", "cuda", "-hwaccel_output_format", "cuda");
    } else if (gpu.type === "qsv") {
      args.push("-hwaccel", "qsv", "-hwaccel_output_format", "qsv");
    }
  }

  // ── Input + seek ────────────────────────────────────────────────
  args.push("-ss", startSec.toString(), "-i", filepath);
  args.push("-map", "0:V:0", "-map", `0:a:${trackNum}`);

  if (canCopyVideo) {
    // Video is copied as-is (-c:v copy) — 0% CPU usage, original video quality, instant seeking.
    args.push("-c:v", "copy");
  } else {
    // ── Video filter (GPU-side) ─────────────────────────────────────
    if (gpu.type === "vaapi") {
      args.push("-vf", "scale_vaapi=w=-2:h=-2:format=nv12");
    } else if (videoInfo.is10bit && (gpu.type === "cpu" || gpu.type === "amf")) {
      // CPU fallback or AMF: software scale for 10-bit
      args.push("-vf", "scale=trunc(iw/2)*2:trunc(ih/2)*2");
    }

    // ── Encoder + quality ───────────────────────────────────────────
    args.push("-c:v", gpu.encoder);
    if (gpu.type === "nvenc") {
      args.push("-preset", "p4", "-rc", "vbr", "-cq", "26");
    } else if (gpu.type === "vaapi") {
      args.push("-qp", "26", "-profile:v", "main", "-level:v", "4.1");
    } else if (gpu.type === "qsv") {
      args.push("-preset", "medium", "-global_quality", "26");
    } else if (gpu.type === "amf") {
      args.push("-rc", "cqp", "-qp_i", "26", "-qp_p", "26");
    } else {
      args.push("-preset", "ultrafast", "-crf", "26");
    }

    // Ensure keyframes every 3 seconds for HLS seeking (required by Firefox)
    args.push("-force_key_frames", "expr:gte(t,n_forced*3)");
  }

  // ── Audio handling ──────────────────────────────────────────────
  // EAC3 (Dolby Digital Plus), AC3, DTS → need resampling + stereo downmix
  // to avoid AAC encoder failures with these surround formats.
  const needsAudioFix = ['eac3', 'ac3', 'dts', 'dts-hd', 'truehd'].includes(audioCodec);
  if (needsAudioFix) {
    args.push("-af", "aresample=48000", "-ar", "48000", "-ac", "2");
  }

  // ── Audio codec + HLS output ────────────────────────────────────
  args.push(
    "-c:a", "aac", "-b:a", "192k",
  );
  if (needsAudioFix) {
    args.push("-strict", "experimental");
  }
  args.push(
    "-sn",
    "-f", "hls",
    "-hls_time", "3",
    "-hls_playlist_type", "event",
    "-hls_segment_filename", path.join(outDir, "seg_%03d.ts"),
    playlistPath,
  );

  return args;
}

// Cleanup routine: check every minute, kill processes not accessed in 10 minutes
setInterval(() => {
  const now = Date.now();
  for (const [key, transcode] of activeTranscodes.entries()) {
    if (now - transcode.lastAccessed > 10 * 60 * 1000) {
      console.log(`[HLS] Cleaning up inactive transcode: ${key}`);
      try { transcode.ffmpeg.kill("SIGTERM"); } catch { }
      activeTranscodes.delete(key);
      // We keep the files for a while, or we could delete them here.
      // The prompt says "preserve the written segments for 10 minutes before running a filesystem purge."
      // Since it's been 10 mins, let's purge.
      try { fs.rmSync(transcode.dir, { recursive: true, force: true }); } catch { }
    }
  }
}, 60 * 1000);

export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ mediaId: string; audioTrack: string; start: string; file: string }> }
) {
  try {
    const { mediaId, audioTrack, start, file } = await params;
    const mediaIdNum = parseInt(mediaId, 10);
    const trackNum = parseInt(audioTrack, 10);
    const startSec = parseFloat(start);

    // Only plain numbers and the stream's own file names: nothing here may name a path outside the stream's folder.
    if (!isStreamRequest(mediaId, audioTrack, start, file)) {
      return new NextResponse("Invalid parameters", { status: 400 });
    }

    const media = getMediaById(mediaIdNum);
    if (!media) {
      return new NextResponse("Media not found", { status: 404 });
    }

    if (!media.available || !fs.existsSync(media.filepath)) {
      return new NextResponse("File not available", { status: 404 });
    }

    const streamKey = `${mediaIdNum}_${trackNum}_${startSec}`;
    const outDir = path.join(CACHE_BASE, streamKey);
    const requestedFilePath = path.join(outDir, file);
    if (!path.resolve(requestedFilePath).startsWith(path.resolve(CACHE_BASE) + path.sep)) {
      return new NextResponse("Invalid parameters", { status: 400 });
    }

    // Update last accessed time if process is active
    const active = activeTranscodes.get(streamKey);
    if (active) {
      active.lastAccessed = Date.now();
    }

    // If it's a request for the playlist, and it doesn't exist, start FFmpeg
    if (file === "playlist.m3u8") {
      if (!fs.existsSync(outDir)) {
        fs.mkdirSync(outDir, { recursive: true });
      }

      // Retain other start positions for concurrent party members.
      // The existing lastAccessed idle cleanup retires unused encoders.

      if (!active && !fs.existsSync(requestedFilePath)) {
        const videoInfo = detectVideoInfo(media.filepath);
        const audioCodec = detectAudioCodec(media.filepath, trackNum);
        const gpu = getDetectedGPU();
        const canCopyVideo = (videoInfo.codec === "h264" || videoInfo.codec === "avc") && !videoInfo.is10bit;
        const actualStartSec = (canCopyVideo && startSec > 0)
          ? findNearestKeyframeBefore(media.filepath, startSec)
          : startSec;
        console.log(`[HLS] Spawning ${canCopyVideo ? 'Direct Stream (-c:v copy passthrough)' : gpu.label}${videoInfo.is10bit ? ' (10-bit)' : ''}${audioCodec !== 'aac' ? ` (audio: ${audioCodec})` : ''} segmenter for ${streamKey} (actualStart=${actualStartSec.toFixed(3)}s) — ${path.basename(media.filepath)}`);
        
        // Build FFmpeg args dynamically based on detected GPU and video capability
        const ffmpegArgs = buildHlsArgs(gpu, media.filepath, actualStartSec, trackNum, videoInfo, audioCodec, outDir, requestedFilePath);
        console.log(`[HLS] Full command: ffmpeg ${ffmpegArgs.join(" ")}`);

        const ffmpeg = spawn(FFMPEG, ffmpegArgs, { stdio: ["ignore", "pipe", "pipe"] });
        
        ffmpeg.stderr.on("data", (data: Buffer) => {
          const line = data.toString().trim();
          if (line.includes("Error") || line.includes("error")) {
            console.error(`[HLS/FFmpeg] ${line}`);
          }
        });

        ffmpeg.on("close", () => {
          console.log(`[HLS] FFmpeg closed for ${streamKey}`);
          activeTranscodes.delete(streamKey);
        });

        activeTranscodes.set(streamKey, {
          ffmpeg,
          lastAccessed: Date.now(),
          dir: outDir,
          actualStartSec,
        });

        // Wait up to 10 seconds for the playlist to be created
        let attempts = 0;
        while (!fs.existsSync(requestedFilePath) && attempts < 50) {
          await new Promise((r) => setTimeout(r, 200));
          attempts++;
        }

        if (!fs.existsSync(requestedFilePath)) {
          return new NextResponse("Timeout waiting for playlist generation", { status: 504 });
        }
      }
    }

    // If playlist was requested but still doesn't exist (race: another request
    // is spawning FFmpeg), poll for it regardless of activeTranscodes state
    if (file === "playlist.m3u8" && !fs.existsSync(requestedFilePath)) {
      console.log(`[HLS] Waiting for playlist from concurrent spawn: ${streamKey}`);
      let pollAttempts = 0;
      while (!fs.existsSync(requestedFilePath) && pollAttempts < 100) {
        await new Promise((r) => setTimeout(r, 200));
        pollAttempts++;
      }
      if (!fs.existsSync(requestedFilePath)) {
        return new NextResponse("Stream not ready", { status: 503, headers: { "Retry-After": "2" } });
      }
    }

    // For .ts segment files: wait for FFmpeg to generate them
    // Poll regardless of activeTranscodes — the transcode may be registered
    // by a concurrent request that hasn't finished yet
    if (file.endsWith(".ts") && !fs.existsSync(requestedFilePath)) {
      const currentActive = activeTranscodes.get(streamKey);
      if (currentActive) {
        currentActive.lastAccessed = Date.now();
      }
      // Only poll if there's an active transcode OR the output dir exists
      // (dir existing means a transcode was recently spawned)
      if (currentActive || fs.existsSync(outDir)) {
        console.log(`[HLS] Waiting for segment: ${file} (${streamKey})`);
        let segAttempts = 0;
        while (!fs.existsSync(requestedFilePath) && segAttempts < 20) {
          await new Promise((r) => setTimeout(r, 500));
          segAttempts++;
        }
        if (!fs.existsSync(requestedFilePath)) {
          console.warn(`[HLS] Segment timeout: ${file} not ready after 10s`);
          return new NextResponse("Segment not ready", { status: 503, headers: { "Retry-After": "2" } });
        }
      }
    }

    // Serve the requested file (.m3u8 or .ts)
    if (!fs.existsSync(requestedFilePath)) {
      return new NextResponse("File not found", { status: 404 });
    }

    const stat = fs.statSync(requestedFilePath);
    const stream = fs.createReadStream(requestedFilePath);
    
    let mimeType = "application/octet-stream";
    if (file.endsWith(".m3u8")) mimeType = "application/vnd.apple.mpegurl";
    if (file.endsWith(".ts")) mimeType = "video/MP2T";

    // nodeStreamToWeb utility function
    const webStream = new ReadableStream({
      start(controller) {
        stream.on("data", (chunk) => controller.enqueue(new Uint8Array(chunk as Buffer)));
        stream.on("end", () => controller.close());
        stream.on("error", (err) => controller.error(err));
      },
      cancel() {
        stream.destroy();
      },
    });

    const actualStartHeader = activeTranscodes.get(streamKey)?.actualStartSec ?? startSec;

    return new NextResponse(webStream, {
      status: 200,
      headers: {
        "Content-Type": mimeType,
        "Content-Length": stat.size.toString(),
        "Cache-Control": file.endsWith(".m3u8") ? "no-cache, no-store" : "public, max-age=31536000",
        "Access-Control-Allow-Origin": "*",
        "Access-Control-Expose-Headers": "X-HLS-Actual-Start",
        "X-HLS-Actual-Start": actualStartHeader.toString(),
      },
    });
  } catch (err) {
    console.error("[HLS] Error serving request:", err);
    return new NextResponse("Internal server error", { status: 500 });
  }
}
