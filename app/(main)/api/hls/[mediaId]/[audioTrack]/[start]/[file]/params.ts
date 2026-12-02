// The HLS route's parameters: plain numbers, and only the files the segmenter writes.

const COUNT = /^\d{1,9}$/;
const SECONDS = /^\d{1,7}(\.\d{1,20})?$/;
const FILE = /^(playlist\.m3u8|seg_\d{3,6}\.ts)$/;

export function isStreamRequest(mediaId: string, audioTrack: string, start: string, file: string): boolean {
  return COUNT.test(mediaId) && COUNT.test(audioTrack) && SECONDS.test(start) && FILE.test(file);
}
