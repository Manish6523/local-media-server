// Video encoding branches per encoder (CPU, VAAPI, NVENC, QSV, AMF), shared by the solo HLS route and the preparation
// recipe. Only arguments are built here; nothing runs.
import type { GPUCapability } from "../gpu-detect";

/** Decoding on the GPU: input options, before `-i`. */
export function hwaccelArgs(gpu: GPUCapability): string[] {
  if (gpu.type === "vaapi" && gpu.device) return ["-hwaccel", "vaapi", "-hwaccel_device", gpu.device, "-hwaccel_output_format", "vaapi"];
  if (gpu.type === "nvenc") return ["-hwaccel", "cuda", "-hwaccel_output_format", "cuda"];
  if (gpu.type === "qsv") return ["-hwaccel", "qsv", "-hwaccel_output_format", "qsv"];
  return [];
}

/** The solo route's video filter, encoder and quality (keyframes are the route's). */
export function soloVideoArgs(gpu: GPUCapability, is10bit: boolean): string[] {
  const args: string[] = [];
  if (gpu.type === "vaapi") {
    args.push("-vf", "scale_vaapi=w=-2:h=-2:format=nv12");
  } else if (is10bit && (gpu.type === "cpu" || gpu.type === "amf")) {
    // CPU fallback or AMF: software scale for 10-bit
    args.push("-vf", "scale=trunc(iw/2)*2:trunc(ih/2)*2");
  }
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
  return args;
}

export interface PreparedVideo {
  /** Output height at most this (never upscaled). */
  maxHeight: number;
  /** A keyframe every this many seconds. */
  keyEvery: number;
  /** A capped bitrate such as "2M", or null for constant quality. */
  bitrate: string | null;
}

/**
 * Input options for a prepared encode. `gpuDecode` is false when the GPU cannot decode the source (4:2:2, 4:4:4,
 * 10-bit H.264, AV1…): it is then decoded in software and VAAPI gets the frames uploaded.
 */
export function preparedInputArgs(gpu: GPUCapability, gpuDecode: boolean): string[] {
  if (gpu.type === "vaapi" && gpu.device) {
    return gpuDecode ? hwaccelArgs(gpu) : ["-init_hw_device", `vaapi=va:${gpu.device}`, "-filter_hw_device", "va"];
  }
  if (gpu.type === "nvenc" && gpuDecode) return hwaccelArgs(gpu);
  return []; // QSV and AMF take software frames; QSV decoding to GPU surfaces would need its own scaler.
}

/**
 * Output options for a prepared encode: H.264 High 4.1, 8-bit 4:2:0, at most `maxHeight`, a keyframe every
 * `keyEvery` seconds, timestamps as the source's (no frames added or dropped to fill a constant rate).
 */
export function preparedVideoArgs(gpu: GPUCapability, gpuDecode: boolean, o: PreparedVideo): string[] {
  const h = o.maxHeight;
  // An odd source height is rounded down to even: 4:2:0 needs it.
  const swScale = (fmt: string) => `scale=-2:'min(${h},trunc(ih/2)*2)',format=${fmt}`;
  const keys = ["-force_key_frames", `expr:gte(t,n_forced*${o.keyEvery})`];
  const rate = o.bitrate ? ["-b:v", o.bitrate, "-maxrate", o.bitrate, "-bufsize", `${parseFloat(o.bitrate) * 2}M`] : [];
  const time = ["-fps_mode:v", "vfr", "-enc_time_base:v", "demux"];
  const high = ["-profile:v", "high", "-level", "4.1"];
  const vaapi = gpu.type === "vaapi" && !!gpu.device;
  switch (vaapi ? "vaapi" : gpu.type) {
    case "vaapi":
      return [
        "-c:v", "h264_vaapi",
        "-vf", gpuDecode ? `scale_vaapi=w=-2:h='min(${h},ih)':format=nv12` : `${swScale("nv12")},hwupload`,
        ...high, ...(o.bitrate ? rate : ["-qp", "23"]), ...keys, ...time,
      ];
    case "nvenc":
      return [
        "-c:v", "h264_nvenc", "-preset", "p4",
        "-vf", gpuDecode ? `scale_cuda=w=-2:h='min(${h},ih)':format=yuv420p` : swScale("yuv420p"),
        ...high, ...(o.bitrate ? ["-rc", "vbr", ...rate] : ["-rc", "vbr", "-cq", "23"]), "-forced-idr", "1", ...keys, ...time,
      ];
    case "qsv":
      // h264_qsv takes the generic level, as level_idc.
      return [
        "-c:v", "h264_qsv", "-preset", "medium", "-vf", swScale("nv12"),
        "-profile:v", "high", "-level", "41", ...(o.bitrate ? rate : ["-global_quality", "23"]), ...keys, ...time,
      ];
    case "amf":
      return [
        "-c:v", "h264_amf", "-vf", swScale("yuv420p"),
        ...high, ...(o.bitrate ? ["-rc", "vbr_peak", ...rate] : ["-rc", "cqp", "-qp_i", "23", "-qp_p", "23"]), ...keys, ...time,
      ];
    default:
      return ["-c:v", "libx264", "-preset", "veryfast", "-vf", swScale("yuv420p"), ...high, ...keys, ...rate, ...time];
  }
}
