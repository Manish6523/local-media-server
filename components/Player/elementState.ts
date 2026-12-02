// What a <video> is told, or tells, when the player gets a new one (another key: audio track, stream mode, HLS after an error).

/** The state updater for a newly bound element: the play button says what it does, whether the element plays or not. */
export function playingOnBind(el: { paused: boolean }) {
  const isPlaying = !el.paused;
  return <S extends { isPlaying: boolean }>(s: S): S => (s.isPlaying === isPlaying ? s : { ...s, isPlaying });
}

/** The chosen speed, also as the default rate: loading a new source resets the rate to the default. */
export function applySpeed(el: { playbackRate: number; defaultPlaybackRate: number }, rate: number): void {
  el.defaultPlaybackRate = rate;
  el.playbackRate = rate;
}
