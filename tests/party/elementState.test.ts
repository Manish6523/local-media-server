import test from 'node:test';
import assert from 'node:assert/strict';
import { playingOnBind, applySpeed } from '../../components/Player/elementState';

test('a newly bound element says whether it plays: an error that went to HLS left "Pause" shown on a paused element', () => {
  const shown = { isPlaying: true, other: 1 };
  const next = playingOnBind({ paused: true })(shown);
  assert.equal(next.isPlaying, false);
  assert.equal(next.other, 1);
  assert.equal(playingOnBind({ paused: false })({ isPlaying: false }).isPlaying, true, 'one already playing shows Pause');
  assert.equal(playingOnBind({ paused: true })(next), next, 'unchanged: the same state (no render)');
});

test('the chosen speed goes on an element and stays through a new source (the default rate is what a load resets to)', () => {
  const el = { playbackRate: 1, defaultPlaybackRate: 1 };
  applySpeed(el, 1.25);
  assert.deepEqual(el, { playbackRate: 1.25, defaultPlaybackRate: 1.25 });
});
