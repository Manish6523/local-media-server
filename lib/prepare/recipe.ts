// One FFmpeg command per title: one fMP4 HLS output per rung, every one on movie time + 1 s.
//
// Movie time = source timestamp − the format's start_time, which FFmpeg's default timestamp handling gives. Every
// output adds 1 s (-output_ts_offset 1) so nothing is negative, and each segment's tfdt carries that time: the mp4
// muxer would otherwise start every track's tfdt at 0 and keep the real start only in an edit list, which hls.js
// ignores (frag_discont puts the first packet's time in tfdt; negative_cts_offsets makes the first video sample's
// presentation time equal it, B-frames or not). The job stores offset = tfdt(original/seg_0) − 1.
import type { GPUCapability } from "../gpu-detect";
import type { ProbeAudio, ProbeResult, ProbeVideo } from "../media/probe";
import { preparedInputArgs, preparedVideoArgs } from "../media/encode";

/** Part of the fingerprint: a change here makes every prepared folder a new one. */
export const RECIPE_VERSION = 1;

export type RungName = "original" | "low" | `audio-${number}`;

const RUNG = /^(original|low|audio-(0|[1-9]\d{0,2}))$/;
export const isRungName = (s: string): s is RungName => RUNG.test(s);
export const isVideoRung = (r: RungName): boolean => r === "original" || r === "low";
export const audioIndexOf = (r: RungName): number => (r.startsWith("audio-") ? parseInt(r.slice(6), 10) : -1);

const COPY_PROFILES = /^(constrained baseline|baseline|main|extended|high)$/i;

/** H.264, 8-bit 4:2:0, profile High or lower: played as it is. */
export function copiesVideo(v: ProbeVideo | null): boolean {
  return !!v && v.codec === "h264" && (v.pixFmt === "yuv420p" || v.pixFmt === "yuvj420p") && COPY_PROFILES.test(v.profile.trim());
}

/** AAC stereo (HE-AAC included). */
export function copiesAudio(a: ProbeAudio | undefined): boolean {
  return !!a && a.codec === "aac" && a.channels === 2;
}

/** Sources a GPU decoder takes: 4:2:0 H.264 (8-bit), HEVC, VP9 and MPEG-2. Others are decoded in software. */
function gpuDecodable(v: ProbeVideo): boolean {
  const f = v.pixFmt;
  if (v.codec === "h264" || v.codec === "mpeg2video") return f === "yuv420p" || f === "yuvj420p";
  if (v.codec === "hevc" || v.codec === "vp9") return f === "yuv420p" || f === "yuvj420p" || f === "yuv420p10le";
  return false;
}

function hlsOutput(rung: RungName): string[] {
  return [
    "-output_ts_offset", "1", "-f", "hls", "-hls_segment_type", "fmp4", "-hls_time", "4", "-hls_playlist_type", "event",
    "-hls_flags", "temp_file", "-start_number", "0", "-hls_fmp4_init_filename", "init.mp4",
    "-hls_segment_options", "movflags=+frag_discont+negative_cts_offsets",
    "-hls_segment_filename", `${rung}/seg_%d.m4s`, `${rung}/index.m3u8`,
  ];
}

export interface Recipe {
  /** FFmpeg's arguments; run with the title's prepared folder as the working directory. */
  args: string[];
  outputs: Partial<Record<RungName, { copy: boolean }>>;
}

/**
 * The command for `rungs` of the file `input` (absolute) that `p` describes. Throws for a rung the file cannot have:
 * a video rung without video, an audio track it does not have.
 */
export function recipeFor(p: ProbeResult, o: { gpu: GPUCapability; rungs: RungName[]; input: string }): Recipe {
  const rungs = [...new Set(o.rungs)];
  if (rungs.length === 0) throw new Error("recipe: no rungs");
  const v = p.video;
  const encodes = rungs.some((r) => r === "low" || (r === "original" && !copiesVideo(v)));
  const gpuDecode = !!v && gpuDecodable(v);
  const args = ["-hide_banner", "-nostdin", "-y", "-loglevel", "error"];
  if (encodes) args.push(...preparedInputArgs(o.gpu, gpuDecode));
  args.push("-i", o.input);

  const outputs: Recipe["outputs"] = {};
  for (const rung of rungs) {
    if (!isRungName(rung)) throw new Error(`recipe: bad rung ${String(rung)}`);
    if (isVideoRung(rung)) {
      if (!v) throw new Error("recipe: the file has no video");
      // 0:V skips cover art.
      args.push("-map", "0:V:0");
      if (rung === "original" && copiesVideo(v)) {
        args.push("-c:v", "copy");
        outputs[rung] = { copy: true };
      } else {
        const low = rung === "low";
        args.push(...preparedVideoArgs(o.gpu, gpuDecode, { maxHeight: low ? 720 : 1080, keyEvery: low ? 2 : 4, bitrate: low ? "2M" : null }));
        outputs[rung] = { copy: false };
      }
      args.push("-an", "-sn", "-dn");
    } else {
      const n = audioIndexOf(rung);
      const a = p.audio[n];
      if (!a) throw new Error(`recipe: no audio track ${n}`);
      args.push("-map", `0:a:${n}`);
      if (copiesAudio(a)) {
        args.push("-c:a", "copy");
        outputs[rung] = { copy: true };
      } else {
        args.push("-c:a", "aac", "-ac", "2", "-b:a", "128k");
        outputs[rung] = { copy: false };
      }
      args.push("-vn", "-sn", "-dn");
    }
    args.push(...hlsOutput(rung));
  }
  return { args, outputs };
}
