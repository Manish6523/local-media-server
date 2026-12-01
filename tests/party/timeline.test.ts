import test from 'node:test';
import assert from 'node:assert/strict';
import { LEAD_MIN, LEAD_MAX } from '../../lib/party/protocol';
import {
  positionAt, leadFor, nextAt, applyPlay, applyPause, applySeek, applyEnd, TimelineQueue,
} from '../../lib/party/timeline';
import type { Timeline } from '../../lib/party/protocol';

const base: Timeline = {
  rev: 1, mediaId: 7, playing: false, intent: false, gathering: false,
  position: 0, at: 1000, duration: 100, serverTime: 900,
};
const playing = (o: Partial<Timeline> = {}): Timeline => ({ ...base, playing: true, intent: true, ...o });

test('positionAt advances from at, not before, and clamps', () => {
  const t = playing({ position: 10 });
  assert.equal(positionAt(t, 500), 10);
  assert.equal(positionAt(t, 1000), 10);
  assert.equal(positionAt(t, 3500), 12.5);
  assert.equal(positionAt(t, 1e9), 100);
  assert.equal(positionAt({ ...t, position: -5 }, 500), 0);
  assert.equal(positionAt({ ...t, playing: false }, 9000), 10);
  assert.equal(positionAt(playing({ position: 10, duration: 0 }), 1000 + 50_000), 60);
});

test('pause lands where playback will be at `at`', () => {
  const p = applyPause(playing({ position: 10 }), 3000);
  assert.equal(p.position, 12);
  assert.equal(p.at, 3000);
  assert.equal(p.playing, false);
  assert.equal(p.intent, false);
  assert.equal(p.rev, 2);
});

test('play from 0, and from the end restarts at 0', () => {
  const p = applyPlay(base, 2000);
  assert.equal(p.position, 0);
  assert.equal(p.playing, true);
  assert.equal(p.intent, true);
  assert.equal(p.at, 2000);
  assert.equal(p.rev, 2);
  const r = applyPlay({ ...base, position: 100 }, 2000);
  assert.equal(r.position, 0);
  assert.equal(r.playing, true);
});

test('seek keeps playing and intent, clamps, NaN keeps position but bumps rev', () => {
  const t = playing({ position: 10 });
  const s = applySeek(t, 50, 3000);
  assert.equal(s.position, 50);
  assert.equal(s.playing, true);
  assert.equal(s.intent, true);
  assert.equal(s.rev, 2);
  assert.equal(applySeek(t, 500, 3000).position, 100);
  assert.equal(applySeek(t, -3, 3000).position, 0);
  const n = applySeek(t, NaN, 3000);
  assert.equal(n.position, 12);
  assert.equal(n.at, 3000);
  assert.equal(n.rev, 2);
  const paused = applySeek(base, 20, 2000);
  assert.equal(paused.playing, false);
  assert.equal(paused.intent, false);
});

test('applyEnd is null before the end, then stops at duration', () => {
  const t = playing({ position: 90 });
  assert.equal(applyEnd(t, 1000), null);
  assert.equal(applyEnd(t, 10_999), null);
  const e = applyEnd(t, 11_000)!;
  assert.equal(e.position, 100);
  assert.equal(e.playing, false);
  assert.equal(e.intent, false);
  assert.equal(e.at, 11_000);
  assert.equal(e.rev, 2);
  assert.equal(applyEnd(base, 1e9), null);
  assert.equal(applyEnd(playing({ duration: 0 }), 1e9), null);
});

test('nextAt never precedes a pending at; leadFor clamps', () => {
  assert.equal(nextAt(base, 5000, 200), 5200);
  assert.equal(nextAt({ ...base, at: 9000 }, 5000, 200), 9000);
  assert.equal(leadFor([]), LEAD_MIN);
  assert.equal(leadFor([]), 150);
  assert.equal(leadFor([20, 400]), 400);
  assert.equal(leadFor([5000]), LEAD_MAX);
  assert.equal(leadFor([5000]), 1000);
  assert.equal(leadFor([10]), 150);
});

test('queue keeps every pending step', () => {
  const q = new TimelineQueue();
  const r5 = playing({ rev: 5, at: 1000 });
  const r6 = applyPause({ ...r5 }, 3000); r6.rev = 6;
  const r7 = applyPlay(r6, 3300); r7.rev = 7;
  assert.equal(q.active(0), null);
  assert.equal(q.accept(r5), true);
  assert.equal(q.accept(r6), true);
  assert.equal(q.accept(r7), true);
  assert.equal(q.active(500)!.rev, 5, 'before first takes effect: the first accepted');
  assert.equal(q.active(2950)!.rev, 5);
  assert.equal(q.nextChangeAfter(2950), 3000);
  assert.equal(q.active(3100)!.rev, 6);
  assert.equal(q.nextChangeAfter(3100), 3300);
  assert.equal(q.active(3400)!.rev, 7);
  assert.equal(q.nextChangeAfter(3400), null);
  assert.equal(q.latest()!.rev, 7);
});

test('queue: equal at higher rev wins; stale or equal rev refused; reset', () => {
  const q = new TimelineQueue();
  assert.equal(q.accept({ ...base, rev: 3, at: 2000 }), true);
  assert.equal(q.accept({ ...base, rev: 4, at: 2000, playing: true }), true);
  assert.equal(q.active(2000)!.rev, 4);
  assert.equal(q.accept({ ...base, rev: 3, at: 5000 }), false);
  assert.equal(q.accept({ ...base, rev: 4, at: 5000 }), false);
  assert.equal(q.latest()!.rev, 4);
  q.reset();
  assert.equal(q.latest(), null);
  assert.equal(q.active(1), null);
  assert.equal(q.nextChangeAfter(1), null);
  assert.equal(q.accept({ ...base, rev: 1 }), true);
});

test('repeat broadcast of a rev only refreshes serverTime', () => {
  const q = new TimelineQueue();
  q.accept({ ...base, rev: 2, serverTime: 100 });
  assert.equal(q.accept({ ...base, rev: 2, serverTime: 900, position: 55 }), false);
  const a = q.active(5000)!;
  assert.equal(a.serverTime, 900);
  assert.equal(a.position, 0);
});

test('active() is a pure lookup: a backwards now agrees with nextChangeAfter', () => {
  const q = new TimelineQueue();
  q.accept(playing({ rev: 5, at: 1000 }));
  q.accept(playing({ rev: 6, at: 3000 }));
  q.accept(playing({ rev: 7, at: 3300 }));
  assert.equal(q.active(3100)!.rev, 6);
  assert.equal(q.active(2950)!.rev, 5);
  assert.equal(q.nextChangeAfter(2950), 3000);
});

test('queue memory stays bounded and active() stays right', () => {
  const q = new TimelineQueue();
  for (let i = 1; i <= 10_000; i++) assert.equal(q.accept(playing({ rev: i, at: i * 100 })), true);
  assert.ok((q as unknown as { steps: unknown[] }).steps.length < 400);
  assert.equal(q.active(1_000_000)!.rev, 10_000);
  assert.equal(q.active(1_000_000 - 20_000 + 50)!.rev, 9800);
  assert.equal(q.active(1_000_000 - 30_000)!.rev, 9700);
  assert.equal(q.latest()!.rev, 10_000);
});

test('applyEnd: at never below t.at; pending seek to the end does not end early', () => {
  const t = playing({ position: 100, at: 5000 });
  assert.equal(applyEnd(t, 4000), null);
  const e = applyEnd(t, 5000)!;
  assert.equal(e.at, 5000);
  assert.equal(e.rev, 2);
  assert.equal(applyEnd(playing({ position: 120, at: 5000 }), 5000)!.at, 5000);
  const late = applyEnd(playing({ position: 50, at: 5000 }), 1e9)!;
  assert.equal(late.at, 55_000);
});

test('queue: highest accepted rev is tracked and supersedes equal or later at', () => {
  const q = new TimelineQueue();
  q.accept(playing({ rev: 1, at: 1000 }));
  q.accept(playing({ rev: 2, at: 5000 }));
  assert.equal(q.accept(playing({ rev: 3, at: 4000 })), true);
  assert.equal(q.nextChangeAfter(1000), 4000);
  assert.equal(q.active(9000)!.rev, 3);
  assert.equal(q.latest()!.rev, 3);
  assert.equal(q.accept(playing({ rev: 2, at: 9000 })), false);
  q.accept(playing({ rev: 4, at: 4000 }));
  assert.equal(q.active(4000)!.rev, 4);
  // superseding everything still leaves the highest rev known
  q.accept(playing({ rev: 5, at: 0 }));
  assert.equal(q.latest()!.rev, 5);
  assert.equal(q.accept(playing({ rev: 4, at: 100 })), false);
  q.reset();
  assert.equal(q.accept(playing({ rev: 1 })), true);
});

test('applyPlay restarts from 0 only when not already playing', () => {
  const t = playing({ position: 99, at: 1000 });
  const p = applyPlay(t, 2000);
  assert.equal(p.position, 100);
  assert.equal(p.playing, true);
  assert.equal(applyPlay({ ...t, playing: false, position: 100 }, 2000).position, 0);
});

test('queue stores a copy and never mutates the caller\'s object', () => {
  const q = new TimelineQueue();
  const t = { ...base, rev: 2, serverTime: 100 };
  q.accept(t);
  q.accept({ ...base, rev: 2, serverTime: 900 });
  assert.equal(t.serverTime, 100);
  assert.equal(q.active(5000)!.serverTime, 900);
  t.position = 77;
  assert.equal(q.active(5000)!.position, 0);
});
