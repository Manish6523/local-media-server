import { NextRequest, NextResponse } from "next/server";
import { spawn } from "child_process";
import fs from "fs";
import path from "path";
import os from "os";
import { getMediaById } from "@/lib/db";
import { getDetectedGPU, type GPUCapability } from "@/lib/gpu-detect";
import { FFMPEG } from "@/lib/ffmpeg";
import { probe } from "@/lib/media/probe";
import { HLS_TS_OFFSET, clearStreamRunning, isStreamRunning, readStreamStart, setStreamRunning, startHlsSweep, streamStart, touchStream } from "@/lib/media/hlsStreams";
import { PATHS } from "@/lib/paths";
import { isStreamRequest } from "./params";

export const dynamic = "force-dynamic";
const CACHE_BASE = PATHS.hlsCache;

// Ensure base cache dir exists
if (!fs.existsSync(CACHE_BASE)) {
  fs.mkdirSync(CACHE_BASE, { recursive: true });
}

// Running FFmpegs and each stream's last access live in lib/media/hlsStreams, whose sweep removes a stream's
// directory 10 min after its last access, running or exited.
startHlsSweep();

/** Streams whose FFmpeg is being started (probing is async), so a second request waits instead of spawning another. */
const startingTranscodes = new Set<string>();

interface VideoStreamInfo {
  codec: string;
  is10bit: boolean;
}

/** The video codec, the codec of audio track `trackNum` and the format start_time, from the shared probe cache. */
async function detectStreams(filepath: string, trackNum: number): Promise<{ videoInfo: VideoStreamInfo; audioCodec: string; sourceStart: number }> {
  try {
    const p = await probe(filepath);
    return {
      videoInfo: { codec: p.video?.codec ?? "unknown", is10bit: p.video?.is10bit ?? false },
      audioCodec: p.audio[trackNum]?.codec ?? "unknown",
      sourceStart: p.startTime,
    };
  } catch (err) {
    console.error('[HLS] ffprobe detection failed:', err);
    return { videoInfo: { codec: "unknown", is10bit: false }, audioCodec: "unknown", sourceStart: 0 };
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
  // -copyts keeps the source's timestamps, so where the stream really starts (a copied video starts at a keyframe
  // before the position asked, one GOP or more) can be read from its first segment: see streamStart.
  args.push("-copyts");
  // A copied video starts at the keyframe before the position asked; an accurate seek would still cut the
  // (transcoded) audio at the position asked, so a first segment ending at the next keyframe could hold no audio at
  // all, and hls.js then never buffers audio. Without it, audio starts with the video.
  if (canCopyVideo) args.push("-noaccurate_seek");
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

    // Ensure keyframes every 3 seconds for HLS seeking (required by Firefox). With -copyts t starts at the
    // position asked, so the interval is counted from the last forced keyframe.
    args.push("-force_key_frames", "expr:if(isnan(prev_forced_t),1,gte(t,prev_forced_t+3))");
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
    "-output_ts_offset", String(HLS_TS_OFFSET), "-muxdelay", "0", "-muxpreload", "0",
    "-f", "hls",
    "-hls_time", "3",
    "-hls_playlist_type", "event",
    "-hls_segment_filename", path.join(outDir, "seg_%03d.ts"),
    playlistPath,
  );

  return args;
}

export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ mediaId: string; audioTrack: string; start: string; file: string }> }
) {
  try {
    const { mediaId, audioTrack, start, file } = await params;
    // Only plain numbers and the stream's own file names (Next decodes %2F): nothing here may name a path outside the
    // stream's folder.
    if (!isStreamRequest(mediaId, audioTrack, start, file)) {
      return new NextResponse("Invalid parameters", { status: 400 });
    }
    const mediaIdNum = parseInt(mediaId, 10);
    const trackNum = parseInt(audioTrack, 10);
    const startSec = parseFloat(start);

    const media = getMediaById(mediaIdNum);
    if (!media) {
      return new NextResponse("Media not found", { status: 404 });
    }

    if (!media.available || !fs.existsSync(media.filepath)) {
      return new NextResponse("File not available", { status: 404 });
    }

    // The key is made from the parsed numbers, never the raw parameters.
    const streamKey = `${mediaIdNum}_${trackNum}_${startSec}`;
    const outDir = path.join(CACHE_BASE, streamKey);
    const requestedFilePath = path.join(outDir, file);
    if (path.dirname(path.resolve(outDir)) !== path.resolve(CACHE_BASE) || path.dirname(path.resolve(requestedFilePath)) !== path.resolve(outDir)) {
      return new NextResponse("Invalid parameters", { status: 400 });
    }

    // Every request for a real stream is an access: its directory is removed 10 min after the last one. A playlist
    // request makes the stream; a segment of a stream that does not exist registers nothing.
    if (file === "playlist.m3u8" || fs.existsSync(outDir)) touchStream(streamKey, outDir);
    const active = isStreamRunning(streamKey);

    // If it's a request for the playlist, and it doesn't exist, start FFmpeg
    if (file === "playlist.m3u8") {
      if (!fs.existsSync(outDir)) {
        fs.mkdirSync(outDir, { recursive: true });
      }

      // Retain other start positions for concurrent party members.
      // The existing lastAccessed idle cleanup retires unused encoders.

      if (!active && !startingTranscodes.has(streamKey) && !fs.existsSync(requestedFilePath)) {
        startingTranscodes.add(streamKey);
        try {
          const { videoInfo, audioCodec } = await detectStreams(media.filepath, trackNum);
          const gpu = getDetectedGPU();
          const canCopyVideo = (videoInfo.codec === "h264" || videoInfo.codec === "avc") && !videoInfo.is10bit;
          console.log(`[HLS] Spawning ${canCopyVideo ? 'Direct Stream (-c:v copy passthrough)' : gpu.label}${videoInfo.is10bit ? ' (10-bit)' : ''}${audioCodec !== 'aac' ? ` (audio: ${audioCodec})` : ''} segmenter for ${streamKey} — ${path.basename(media.filepath)}`);
        
          // Build FFmpeg args dynamically based on detected GPU and video capability.
          // The real start is measured from the first segment once written (streamStart), never guessed here.
          const ffmpegArgs = buildHlsArgs(gpu, media.filepath, startSec, trackNum, videoInfo, audioCodec, outDir, requestedFilePath);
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
            clearStreamRunning(streamKey, ffmpeg);
          });
          ffmpeg.on("error", (err) => {
            console.error(`[HLS] FFmpeg failed to start for ${streamKey}:`, err);
            clearStreamRunning(streamKey, ffmpeg);
          });

          setStreamRunning(streamKey, ffmpeg);
        } finally {
          startingTranscodes.delete(streamKey);
        }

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
    // is spawning FFmpeg), poll for it whether or not an FFmpeg is registered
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
    // Poll whether or not an FFmpeg is registered — the transcode may be registered
    // by a concurrent request that hasn't finished yet
    if (file.endsWith(".ts") && !fs.existsSync(requestedFilePath)) {
      // Only poll if there's an active transcode OR the output dir exists
      // (dir existing means a transcode was recently spawned)
      if (isStreamRunning(streamKey) || fs.existsSync(outDir)) {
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

    // Where the stream really starts, in movie time: on every playlist response, also after FFmpeg exited. The
    // playlist is written once the first segment is complete, so the first segment can be measured now.
    let actualStart = readStreamStart(outDir);
    if (actualStart === null && file === "playlist.m3u8") {
      const { sourceStart } = await detectStreams(media.filepath, trackNum);
      actualStart = await streamStart(outDir, sourceStart);
    }

    return new NextResponse(webStream, {
      status: 200,
      headers: {
        "Content-Type": mimeType,
        "Content-Length": stat.size.toString(),
        "Cache-Control": file.endsWith(".m3u8") ? "no-cache, no-store" : "public, max-age=31536000",
        "Access-Control-Allow-Origin": "*",
        "Access-Control-Expose-Headers": "X-HLS-Actual-Start, X-HLS-Start-Measured",
        // Not measurable (no first segment): the position asked, which an encoded stream starts at; the player asks
        // again when X-HLS-Start-Measured is 0.
        "X-HLS-Actual-Start": String(actualStart ?? startSec),
        "X-HLS-Start-Measured": actualStart === null ? "0" : "1",
      },
    });
  } catch (err) {
    console.error("[HLS] Error serving request:", err);
    return new NextResponse("Internal server error", { status: 500 });
  }
}
