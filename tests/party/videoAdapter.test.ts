// The adapter's own logic against a scripted element; what a real browser does is in rig/adapter.test.mjs.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { VideoAdapter } from '../../lib/party/videoAdapter';

class FakeVideo extends EventTarget {
  attrs: Record<string, string> = { src: '/api/stream?id=7' };
  paused = true;
  ended = false;
  seeking = false;
  readyState = 4;
  networkState = 2;
  defaultPlaybackRate = 2;
  duration = 100;
  muted = false;
  playbackRate = 1.4;
  preservesPitch = false;
  webkitPreservesPitch = false;
  preload = 'none';
  error: { code: number } | null = null;
  srcObject: object | null = null;
  ranges: [number, number][] = [[0, 100]];
  webkitAudioDecodedByteCount: number | undefined = 1000;
  webkitVideoDecodedByteCount: number | undefined = 1000;
  listening = 0;
  plays = 0;
  loadCalls = 0;
  time = 0;
  readonly seeks: number[] = [];
  get currentTime() { return this.time; }
  set currentTime(t: number) {
    this.seeks.push(t);
    this.time = t;
    if (this.readyState > 0) { this.seeking = true; this.ended = false; }
  }
  get buffered() {
    return { length: this.ranges.length, start: (i: number) => this.ranges[i][0], end: (i: number) => this.ranges[i][1] };
  }
  getAttribute(n: string) { return this.attrs[n] ?? null; }
  play(): Promise<void> | undefined { this.plays++; this.paused = false; return Promise.resolve(); }
  pause() { this.paused = true; }
  /** The load algorithm: position and error are gone at once, the events follow. */
  load() { this.loadCalls++; this.error = null; this.readyState = 0; this.time = 0; this.paused = true; this.ended = false; this.seeking = false; }
  override addEventListener(...a: Parameters<EventTarget['addEventListener']>) { this.listening++; super.addEventListener(...a); }
  override removeEventListener(...a: Parameters<EventTarget['removeEventListener']>) { this.listening--; super.removeEventListener(...a); }
  fire(...types: string[]) { for (const t of types) this.dispatchEvent(new Event(t)); }
}

const as = (v: FakeVideo) => v as unknown as HTMLVideoElement;
const settle = async () => { for (let i = 0; i < 4; i++) await Promise.resolve(); };

/** A fake element on a clock that the poll follows. */
function setup(t: import('node:test').TestContext, change: (v: FakeVideo) => void = () => {}, fetch: typeof globalThis.fetch = () => new Promise(() => {})) {
  t.mock.timers.enable({ apis: ['setInterval', 'setTimeout'] });
  let now = 1000;
  const adapter = new VideoAdapter({ canChangeRate: true, now: () => now, fetch });
  const v = new FakeVideo();
  change(v);
  adapter.attach(as(v));
  let heard = 0;
  adapter.onChange(() => { heard++; });
  return {
    adapter, v,
    heard: async () => { await settle(); const n = heard; heard = 0; return n; },
    /** Real time, the picture moving at `speed`. */
    run: (ms: number, speed = 0) => {
      for (let left = ms; left > 0; left -= 50) {
        now += Math.min(50, left);
        v.time += (Math.min(50, left) / 1000) * speed;
        t.mock.timers.tick(Math.min(50, left));
      }
    },
  };
}

test('without an element nothing is there, and nothing throws', async () => {
  const a = new VideoAdapter({ canChangeRate: false });
  assert.deepEqual([a.mediaId(), a.position(), a.paused(), a.buffered(), a.isBuffered(0), a.stalled(), a.loaded(), a.seeking(),
    a.ended(), a.cannotPlay(), a.canChangeRate], [0, 0, true, 0, false, false, false, false, false, false, false]);
  assert.ok(Number.isNaN(a.duration()));
  a.pause(); a.seek(5); a.setRate(1.02); a.setMuted(true); a.setMuted(false);
  assert.equal(a.seeking(), false);
  await assert.rejects(a.play());
  a.attach(null);
  a.dispose();
});

test('mediaId comes from the src alone', (t) => {
  const { adapter, v } = setup(t);
  for (const [src, id] of [
    ['/api/stream?id=12', 12], ['http://192.168.1.4:2886/api/stream?id=3', 3], ['/api/stream?id=5#t=30', 5], ['/api/stream?a=1&id=6&b=2', 6],
    ['api/stream?id=8', 8], ['/api/stream?uid=9', 0], ['/api/stream?id=x', 0], ['/api/stream?id=4x', 0], ['/api/stream', 0], ['/api/hls?id=4', 0],
    ['/x?u=/api/stream?id=4', 0], ['/x#/api/stream?id=4', 0], ['/notapi/stream?id=4', 0], ['blob:http://h/1', 0], ['', 0],
  ] as const) {
    v.attrs.src = src;
    assert.equal(adapter.mediaId(), id, src);
  }
  delete v.attrs.src;
  assert.equal(adapter.mediaId(), 0);
  v.attrs.src = '/api/stream?id=12';
  v.srcObject = {};
  assert.equal(adapter.mediaId(), 0, 'srcObject goes before src');
});

test('attach: rate 1, pitch kept, preload auto, muted alone', (t) => {
  for (const muted of [true, false]) {
    const { v } = setup(t, (x) => { x.muted = muted; });
    t.mock.timers.reset();
    assert.deepEqual([v.playbackRate, v.preservesPitch, v.webkitPreservesPitch, v.preload, v.muted, 'mozPreservesPitch' in v, v.defaultPlaybackRate], [1, true, true, 'auto', muted, false, 1]);
  }
});

test('setMuted gives back what the user had, also when repeated or when the element goes', (t) => {
  for (const had of [true, false]) {
    const { adapter, v } = setup(t, (x) => { x.muted = had; });
    t.mock.timers.reset();
    adapter.setMuted(true); adapter.setMuted(true);
    assert.equal(v.muted, true);
    adapter.setMuted(false);
    assert.equal(v.muted, had);
    adapter.setMuted(false);
    assert.equal(v.muted, had);
    adapter.setMuted(true);
    adapter.attach(null);
    assert.equal(v.muted, had);
    const b = new FakeVideo();
    b.muted = !had;
    adapter.attach(as(b));
    adapter.setMuted(false);
    assert.equal(b.muted, !had);
  }
});

test('a seek sets currentTime exactly; nothing is buffered until it is done', (t) => {
  const { adapter, v } = setup(t);
  assert.ok(adapter.buffered() > 0 && adapter.isBuffered(40));
  adapter.seek(33.123456);
  assert.deepEqual(v.seeks, [33.123456]);
  assert.deepEqual([adapter.seeking(), adapter.buffered(), adapter.isBuffered(40), adapter.position()], [true, 0, false, 33.123456]);
  v.seeking = false;
  v.fire('seeked');
  assert.equal(adapter.seeking(), false);
  assert.ok(Math.abs(adapter.buffered() - (100 - 33.123456)) < 1e-9);
});

test('a seek before the metadata is under way until it is done, and is made again if the element forgot it', (t) => {
  const { adapter, v } = setup(t, (x) => { x.readyState = 0; });
  adapter.seek(40);
  assert.equal(adapter.seeking(), true);
  v.fire('emptied', 'loadstart');
  assert.equal(adapter.seeking(), true);
  v.readyState = 1;
  v.time = 0;
  v.fire('loadedmetadata');
  assert.deepEqual([v.seeks, adapter.seeking()], [[40, 40], true]);
  v.seeking = false;
  v.fire('seeked');
  assert.equal(adapter.seeking(), false);
});

test('a seek before the metadata that the element makes itself is not made twice', (t) => {
  const { adapter, v } = setup(t, (x) => { x.readyState = 0; });
  adapter.seek(40);
  v.readyState = 1;
  v.seeking = true;
  v.fire('loadedmetadata');
  assert.deepEqual(v.seeks, [40]);
});

test('a seek before the metadata does not outlive a failed load', (t) => {
  const { adapter, v } = setup(t, (x) => { x.readyState = 0; });
  adapter.seek(40);
  v.error = { code: 2 };
  assert.equal(adapter.seeking(), false);
});

test('a seek before the metadata of another film is forgotten', (t) => {
  const { adapter, v } = setup(t, (x) => { x.readyState = 0; });
  adapter.seek(40);
  v.attrs.src = '/api/stream?id=8';
  v.time = 0;
  assert.equal(adapter.seeking(), false);
  v.readyState = 1;
  v.fire('loadedmetadata');
  assert.deepEqual(v.seeks, [40]);
});

test('buffered: what is there from the position on, over holes of up to 0.3 s, never more', (t) => {
  const { adapter, v } = setup(t, (x) => { x.ranges = [[0, 10], [20, 30], [30.25, 31], [31.4, 40]]; });
  for (const [at, want] of [[0, 10], [4, 6], [10, 0], [10.5, 0], [19.6, 0], [19.8, 10.75], [20, 10.75], [29, 1.75], [30.5, 0.5], [31.2, 8.6], [41, 0]] as const) {
    v.time = at;
    assert.ok(Math.abs(adapter.buffered() - want) < 1e-9, `${at}: ${adapter.buffered()}`);
  }
  v.time = 0;
  for (const [to, want] of [[0, true], [9.9, true], [15, false], [19.6, false], [19.8, true], [30.1, true], [40.2, false]] as const) assert.equal(adapter.isBuffered(to), want, `${to}`);
});

test('buffered: readyState 4 alone claims nothing; with nothing loading for 250 ms it has what it wants', async (t) => {
  const { adapter, v, run, heard } = setup(t, (x) => { x.ranges = [[66, 80]]; x.time = 50; });
  run(5000);
  assert.deepEqual([adapter.buffered(), adapter.isBuffered(51)], [0, false], 'loading');
  v.networkState = 1;
  const early = new VideoAdapter({ canChangeRate: true, now: () => 1e6 });
  early.attach(as(v));
  assert.equal(early.buffered(), 0, 'idle since when is not known');
  early.dispose();
  adapter.attach(null);
  adapter.attach(as(new FakeVideo()));
  adapter.attach(as(v));
  await heard();
  run(200);
  assert.deepEqual([adapter.buffered(), adapter.isBuffered(51), await heard()], [0, false, 0], 'not for long enough');
  run(50);
  assert.deepEqual([adapter.buffered(), adapter.isBuffered(50), adapter.isBuffered(52), adapter.isBuffered(52.1), adapter.isBuffered(49.9)], [2, true, true, false, false]);
  assert.equal(await heard(), 1, 'told when it has held');
  v.readyState = 3;
  assert.equal(adapter.buffered(), 0, 'only with readyState 4');
  v.readyState = 4;
  v.fire('progress');
  run(240);
  assert.equal(adapter.buffered(), 0, 'something still came');
  run(10);
  assert.equal(adapter.buffered(), 2);
  adapter.seek(60);
  assert.equal(adapter.buffered(), 0, 'seeking');
  v.fire('seeking');
  run(100);
  v.seeking = false;
  v.fire('seeked');
  assert.equal(adapter.buffered(), 0, 'just sought: idle only for a moment');
  run(100);
  v.networkState = 2;
  assert.equal(adapter.buffered(), 0);
  v.networkState = 1;
  run(200);
  assert.equal(adapter.buffered(), 0);
  run(60);
  assert.equal(adapter.buffered(), 2);
  run(1000);
  v.fire('seeking');
  v.seeking = true; // a long one
  run(400);
  assert.equal(adapter.isBuffered(60), false);
  v.seeking = false;
  assert.equal(adapter.buffered(), 0, 'idle meanwhile does not count');
  run(250);
  v.ranges = [[60, 63]];
  assert.equal(adapter.buffered(), 3, 'more where the ranges say more');
  v.fire('seeking'); // by someone else, done at once
  assert.equal(adapter.buffered(), 3);
  v.ranges = [];
  assert.equal(adapter.buffered(), 0);
});

test('progress changes with the ranges and with every progress event, also while seeking', (t) => {
  const { adapter, v } = setup(t, (x) => { x.ranges = [[0, 10], [20, 25]]; });
  const was = adapter.progress();
  assert.equal(adapter.progress(), was);
  adapter.seek(60);
  assert.equal(adapter.progress(), was);
  v.ranges = [[0, 10], [20, 25], [66, 66.5]];
  assert.equal(adapter.progress(), was + 0.5);
  v.fire('progress');
  assert.equal(adapter.progress(), was + 1.5);
  v.fire('suspend', 'seeking');
  assert.equal(adapter.progress(), was + 1.5);
});

test('loaded: metadata and a duration that is finite or not known yet', (t) => {
  const { adapter, v } = setup(t);
  for (const [state, duration, want] of [[0, 100, false], [1, 100, true], [1, 0, true], [1, NaN, true], [4, 100, true], [1, Infinity, false], [0, NaN, false]] as const) {
    v.readyState = state; v.duration = duration;
    assert.equal(adapter.loaded(), want, `${state} ${duration}`);
  }
});

test('stalled: 400 ms without progress and without data, only while it wants to play', async (t) => {
  const { adapter, v, run, heard } = setup(t);
  assert.equal(adapter.stalled(), false);
  v.play(); v.fire('play', 'playing');
  run(2000, 1);
  assert.equal(adapter.stalled(), false);
  await heard();
  v.readyState = 2;
  run(350);
  assert.equal(adapter.stalled(), false);
  run(400);
  assert.equal(adapter.stalled(), true);
  assert.equal(await heard(), 1, 'heard by the poll, once');
  v.seeking = true;
  assert.equal(adapter.stalled(), false, 'seeking');
  v.seeking = false;
  run(800);
  assert.equal(adapter.stalled(), true);
  v.ended = true;
  assert.equal(adapter.stalled(), false, 'ended');
  v.ended = false;
  assert.equal(adapter.stalled(), false, 'counts anew');
  run(600);
  assert.equal(adapter.stalled(), true);
  v.pause();
  assert.equal(adapter.stalled(), false, 'paused');
  v.play();
  run(600);
  assert.equal(adapter.stalled(), true);
  await heard();
  run(300, 1);
  assert.equal(adapter.stalled(), false);
  assert.equal(await heard(), 1, 'that it goes on too');
  v.readyState = 4;
  run(1000);
  assert.equal(adapter.stalled(), false, 'with data it is not a stall');
});

test('stalled: a waiting event, until progress', async (t) => {
  const { adapter, v, run } = setup(t);
  v.play(); v.fire('play', 'playing');
  run(1000, 1);
  v.fire('waiting');
  assert.equal(adapter.stalled(), true);
  run(1000);
  assert.equal(adapter.stalled(), true, 'whatever the readyState');
  run(50, 1);
  assert.equal(adapter.stalled(), false);
  v.fire('waiting');
  v.fire('seeking'); v.fire('seeked');
  assert.equal(adapter.stalled(), false, 'a seek starts over');
  v.seeking = true;
  v.fire('waiting');
  v.seeking = false;
  v.fire('seeked');
  assert.equal(adapter.stalled(), false, 'a wait for a seek is not a stall');
  v.pause();
  v.fire('waiting');
  v.play();
  assert.equal(adapter.stalled(), false, 'nor is one while paused');
  run(100, 1);
  v.fire('waiting');
  v.time = 3;
  assert.equal(adapter.stalled(), false, 'anywhere else is progress');
});

test('ended: the element, or the last 0.05 s once it was reached', (t) => {
  const { adapter, v } = setup(t);
  v.time = 99.97;
  assert.equal(adapter.ended(), false, 'not reached');
  v.time = 100; v.ended = true;
  assert.equal(adapter.ended(), true);
  v.ended = false; v.duration = 100.03;
  assert.equal(adapter.ended(), true, 'the film turned out a little longer');
  v.paused = false;
  assert.equal(adapter.ended(), true);
  v.duration = 100.2;
  assert.equal(adapter.ended(), false);
  v.duration = 100;
  adapter.seek(99.98);
  v.seeking = false;
  v.fire('seeked');
  assert.equal(adapter.ended(), false, 'a seek there has not reached it');
  v.time = 100;
  assert.equal(adapter.ended(), true, 'the position says so');
  v.time = 99.98;
  assert.equal(adapter.ended(), true);
  v.seeking = true; // by someone else
  v.fire('seeking');
  v.seeking = false;
  v.fire('seeked');
  assert.equal(adapter.ended(), false);
  v.time = 100;
  assert.equal(adapter.ended(), true);
  v.time = 99.98;
  v.attrs.src = '/api/stream?id=9';
  assert.equal(adapter.ended(), false, 'another film has not');
  v.time = 0; v.duration = 0;
  assert.equal(adapter.ended(), false, 'without a length nothing is reached');
});

test('cannotPlay: expected audio and nothing decoded after 3 s of playing', async (t) => {
  const { adapter, v, run, heard } = setup(t, (x) => { x.webkitAudioDecodedByteCount = 0; });
  run(20_000);
  assert.equal(adapter.cannotPlay(), false, 'paused');
  v.play(); v.fire('play');
  run(2000, 1);
  adapter.seek(50);
  v.fire('seeking');
  v.seeking = false;
  v.fire('seeked');
  run(900, 1);
  assert.equal(adapter.cannotPlay(), false, 'a seek is not playing');
  run(5000);
  assert.equal(adapter.cannotPlay(), false, 'nor is standing still');
  run(1000, 1);
  assert.equal(adapter.cannotPlay(), false, 'none expected');
  await heard();
  adapter.setExpectsAudio(true);
  assert.equal(adapter.cannotPlay(), true);
  assert.equal(await heard(), 1);
  v.webkitAudioDecodedByteCount = undefined;
  assert.equal(adapter.cannotPlay(), false, 'no counter');
  v.webkitAudioDecodedByteCount = 0;
  v.webkitVideoDecodedByteCount = 0;
  assert.equal(adapter.cannotPlay(), false, 'counters that count nothing');
  v.webkitVideoDecodedByteCount = undefined;
  assert.equal(adapter.cannotPlay(), true);
  adapter.setExpectsAudio(false);
  assert.equal(adapter.cannotPlay(), false);
  adapter.setExpectsAudio(true);
  v.fire('emptied');
  assert.equal(adapter.cannotPlay(), false, 'loads again');
  run(4000, 1);
  assert.equal(adapter.cannotPlay(), true);
  v.attrs.src = '/api/stream?id=8';
  assert.equal(adapter.cannotPlay(), false, 'another film');
  run(4000, 1);
  assert.equal(adapter.cannotPlay(), true);
  v.webkitAudioDecodedByteCount = 5;
  assert.equal(adapter.cannotPlay(), false, 'heard after all');
});

test('a seek by someone else that is over before anyone looked is not playing', (t) => {
  for (const tell of [true, false]) {
    const { adapter, v, run } = setup(t, (x) => { x.webkitAudioDecodedByteCount = 0; });
    adapter.setExpectsAudio(true);
    v.play(); v.fire('play');
    run(1000, 1);
    v.time += 30;
    if (tell) v.fire('seeking', 'seeked');
    run(1000, 1);
    assert.equal(adapter.cannotPlay(), false);
    run(1200, 1);
    assert.equal(adapter.cannotPlay(), true);
    adapter.dispose();
    t.mock.timers.reset();
  }
});

test('cannotPlay by silence is told by the poll', async (t) => {
  const { adapter, v, run, heard } = setup(t, (x) => { x.webkitAudioDecodedByteCount = 0; });
  adapter.setExpectsAudio(true);
  v.play(); v.fire('play');
  await heard();
  run(2500, 1);
  assert.equal(await heard(), 0);
  run(1000, 1);
  assert.equal(await heard(), 1);
});

test('events are told once per microtask, timeupdate not at all', async (t) => {
  const { v, heard, adapter } = setup(t);
  assert.equal(await heard(), 1, 'attaching is news');
  for (const type of ['loadstart', 'emptied', 'loadedmetadata', 'loadeddata', 'durationchange', 'canplay', 'canplaythrough', 'play', 'playing', 'pause',
    'waiting', 'stalled', 'suspend', 'abort', 'progress', 'seeking', 'seeked', 'ended', 'error', 'ratechange']) {
    v.fire(type);
    assert.equal(await heard(), 1, type);
  }
  v.fire('pause', 'seeking', 'progress');
  assert.equal(await heard(), 1);
  v.fire('timeupdate', 'click');
  assert.equal(await heard(), 0);
  let inTime = true;
  const off = adapter.onChange(() => { inTime = false; });
  v.fire('pause');
  assert.ok(inTime, 'never from within the event');
  off();
  await settle();
  assert.ok(inTime, 'not after unsubscribing');
});

test('a listener that throws does not keep it from the others', async (t) => {
  const { adapter, v } = setup(t);
  let heard = 0;
  adapter.onChange(() => { throw new Error('no'); });
  adapter.onChange(() => { heard++; });
  await settle();
  v.fire('pause');
  await settle();
  assert.equal(heard, 2);
});

test('polls only while it plays', async (t) => {
  const { v, run, adapter } = setup(t);
  let asked = 0;
  Object.defineProperty(v, 'readyState', { get: () => { asked++; return 2; } });
  asked = 0; run(2000);
  assert.equal(asked, 0, 'paused');
  v.play(); v.fire('play');
  asked = 0; run(1000);
  assert.ok(asked >= 4 && asked <= 40, `${asked}`);
  v.pause(); v.fire('pause');
  asked = 0; run(2000);
  assert.equal(asked, 0, 'paused again');
  v.play(); v.fire('play'); v.ended = true; v.fire('ended');
  asked = 0; run(2000);
  assert.equal(asked, 0, 'ended');
  v.ended = false; v.fire('play');
  adapter.attach(null);
  asked = 0; run(2000);
  assert.equal(asked, 0, 'gone');
  const b = new FakeVideo();
  b.paused = false;
  let polled = 0;
  Object.defineProperty(b, 'seeking', { get: () => { polled++; return false; } });
  adapter.attach(as(b));
  polled = 0; run(1000);
  assert.ok(polled >= 4, 'attached while playing');
  adapter.dispose();
  polled = 0; run(2000);
  assert.equal(polled, 0, 'disposed');
});

test('attaching, changing and disposing leave no listener', async (t) => {
  const { adapter, v, heard } = setup(t);
  const all = v.listening;
  assert.ok(all > 10);
  for (let i = 0; i < 5; i++) { adapter.attach(as(v)); adapter.attach(null); adapter.attach(as(v)); }
  assert.equal(v.listening, all);
  const b = new FakeVideo();
  for (let i = 0; i < 5; i++) { adapter.attach(as(b)); adapter.attach(as(v)); }
  assert.deepEqual([v.listening, b.listening], [all, 0]);
  await heard();
  adapter.attach(as(b));
  await heard();
  v.fire('pause');
  assert.equal(await heard(), 0);
  b.fire('pause');
  adapter.dispose();
  adapter.dispose();
  assert.equal(b.listening, 0);
  assert.equal(await heard(), 0, 'nothing after dispose');
  adapter.attach(as(v));
  assert.deepEqual([v.listening, adapter.mediaId()], [0, 0], 'stays disposed');
});

test('a re-render (null, then the same element) changes nothing', async (t) => {
  const { adapter, v, run } = setup(t, (x) => { x.webkitAudioDecodedByteCount = 0; });
  await settle();
  const ids: number[] = [];
  adapter.setExpectsAudio(true);
  adapter.onChange(() => { ids.push(adapter.mediaId()); });
  adapter.setRate(1.03);
  v.play(); v.fire('play', 'waiting');
  run(4000, 1);
  v.fire('waiting');
  adapter.attach(null);
  assert.equal(adapter.mediaId(), 0);
  adapter.attach(as(v));
  assert.deepEqual([v.playbackRate, adapter.stalled(), adapter.cannotPlay()], [1.03, true, true]);
  adapter.attach(as(v));
  assert.equal(v.playbackRate, 1.03);
  await settle();
  assert.ok(ids.length > 0 && ids.every((id) => id === 7), `${ids}`);
  adapter.attach(null);
  await settle();
  assert.equal(ids.at(-1), 0);
  assert.equal(v.playbackRate, 1, 'let go at its own speed');
  v.playbackRate = 2;
  adapter.attach(as(v));
  assert.equal(v.playbackRate, 1, 'coming back later is attaching');
  assert.deepEqual([adapter.stalled(), adapter.cannotPlay()], [false, false]);
});

test('another element is told as a film gone and one come, even of the same film', async (t) => {
  const { adapter, v } = setup(t);
  await settle();
  const ids: number[] = [];
  adapter.onChange(() => { ids.push(adapter.mediaId()); });
  const b = new FakeVideo();
  v.playbackRate = 1.04;
  adapter.attach(as(b));
  assert.deepEqual([adapter.mediaId(), v.playbackRate, b.playbackRate], [7, 1, 1]);
  await settle();
  assert.deepEqual(ids, [0, 7]);
  adapter.attach(null); adapter.attach(as(v));
  await settle();
  assert.deepEqual(ids, [0, 7, 0, 7]);
  adapter.attach(as(b)); adapter.attach(as(v));
  await settle();
  assert.deepEqual(ids.slice(4).at(-1), 7);
});

test('an old browser whose play() returns nothing', async (t) => {
  const { adapter, v } = setup(t);
  v.play = () => { v.paused = false; return undefined; };
  await adapter.play();
  assert.equal(adapter.paused(), false);
});

test('no poll is left when the element goes while playing', (t) => {
  let live = 0;
  t.mock.method(globalThis, 'setInterval', () => ++live);
  t.mock.method(globalThis, 'clearInterval', () => { live--; });
  t.mock.method(globalThis, 'setTimeout', () => ++live);
  t.mock.method(globalThis, 'clearTimeout', () => { live--; });
  const v = new FakeVideo();
  v.paused = false;
  v.networkState = 1;
  for (const leave of [(a: VideoAdapter) => a.attach(null), (a: VideoAdapter) => a.dispose()]) {
    const adapter = new VideoAdapter({ canChangeRate: true });
    adapter.attach(as(v));
    assert.equal(live, 2);
    leave(adapter);
    assert.equal(live, 0);
  }
});

/** The film is there and playing, then the way to it is gone. */
async function broken(t: import('node:test').TestContext, code: number) {
  const x = setup(t);
  await x.adapter.play();
  x.run(1000, 1);
  x.v.time = 42;
  x.v.error = { code };
  x.v.fire('error');
  return x;
}

test('network errors: not loaded, not unplayable, and loaded again after 1, 2, 4, 8, 8, 8 s', async (t) => {
  for (const code of [2, 4]) {
    const { adapter, v, run, heard } = await broken(t, code);
    assert.deepEqual([adapter.loaded(), adapter.cannotPlay(), adapter.failed()], [false, false, true], `error ${code}`);
    let loads = 0;
    for (const wait of [1000, 2000, 4000, 8000, 8000, 8000]) {
      run(wait - 50);
      assert.equal(v.loadCalls, loads, `${code}: not before ${wait}`);
      run(50);
      assert.equal(v.loadCalls, ++loads, `${code}: after ${wait}`);
      assert.equal(v.attrs.src, '/api/stream?id=7');
      v.fire('emptied');
      assert.deepEqual([adapter.loaded(), adapter.seeking()], [false, true]);
      v.error = { code: 4 }; // the server is still gone
      v.fire('error');
      assert.deepEqual([adapter.loaded(), adapter.cannotPlay()], [false, false]);
    }
    assert.ok(await heard() > 0);
    run(8000);
    v.readyState = 1;
    v.fire('loadedmetadata');
    assert.deepEqual([adapter.loaded(), v.time, v.seeking, adapter.failed()], [true, 42, true, false], 'back where it was');
    v.seeking = false; v.readyState = 4;
    v.fire('seeked', 'canplay');
    v.error = { code: 2 };
    v.fire('error');
    run(1000);
    assert.equal(v.loadCalls, loads + 2, 'the next time starts over');
    t.mock.timers.reset();
  }
});

test('a seek while it is gone is where it comes back', async (t) => {
  const { adapter, v, run } = await broken(t, 2);
  run(1000);
  v.fire('emptied');
  adapter.seek(70);
  v.time = 0;
  v.readyState = 1;
  v.fire('loadedmetadata');
  assert.equal(v.time, 70);
});

/** A server that is asked whether the film can be had, and answers when told to. */
function asking() {
  const asked: { url: string; range: string | null; signal: AbortSignal; answer(status: number | Error): void }[] = [];
  const fetch = ((url: string, o: RequestInit) => new Promise<Response>((resolve, reject) => {
    o.signal!.addEventListener('abort', () => reject(new Error('aborted')));
    asked.push({
      url, range: new Headers(o.headers).get('range'), signal: o.signal!,
      answer: (x) => (typeof x === 'number' ? resolve(new Response(x === 204 ? null : 'x', { status: x })) : reject(x)),
    });
  })) as typeof globalThis.fetch;
  return { asked, fetch };
}
/** The first load of a film fails. */
function refused(t: import('node:test').TestContext) {
  const server = asking();
  const x = setup(t, (v) => { v.readyState = 0; }, server.fetch);
  const fail = () => { x.v.error = { code: 4 }; x.v.readyState = 0; x.v.fire('error'); };
  fail();
  return { ...x, ...server, fail, say: () => [x.adapter.loaded(), x.adapter.failed(), x.adapter.cannotPlay(), x.adapter.missing()] };
}
const NOTHING = [false, false, false, false];
const LOST = [false, true, false, false];
const MISSING = [false, true, false, true];
const BROKEN = [false, false, true, false];

test('error 4 of a film not seen: the server is asked, and until it answers nothing is said', async (t) => {
  const { asked, say, run, v } = refused(t);
  assert.deepEqual(asked.map((a) => [a.url, a.range]), [['/api/stream?id=7', 'bytes=0-0']]);
  run(4900);
  assert.deepEqual([say(), v.loadCalls], [NOTHING, 0]);
});

test('no answer, none in 5 s, 408, 429 and 5xx: lost, and asked for again after 1, 2, 4, 8, 8 s', async (t) => {
  for (const what of [new Error('offline'), 'silence', 408, 429, 500, 503] as const) {
    const x = refused(t);
    if (what === 'silence') x.run(5000); else x.asked[0].answer(what);
    await settle();
    assert.deepEqual(x.say(), LOST, String(what));
    let loads = 0;
    for (const wait of [1000, 2000, 4000, 8000, 8000]) {
      x.run(wait - 50);
      assert.equal(x.v.loadCalls, loads, `${what}: not before ${wait}`);
      x.run(50);
      assert.equal(x.v.loadCalls, ++loads);
      x.v.fire('emptied');
      x.fail();
      x.asked.at(-1)!.answer(503);
      await settle();
      assert.deepEqual(x.say(), LOST);
    }
    x.run(8000);
    x.v.readyState = 4;
    x.v.fire('loadedmetadata', 'canplay');
    assert.deepEqual(x.say(), [true, false, false, false]);
    t.mock.timers.reset();
  }
});

test('404, 403, 410 and the like: not there at the moment, and asked for again', async (t) => {
  for (const status of [404, 403, 410, 401, 416]) {
    const x = refused(t);
    x.asked[0].answer(status);
    await settle();
    assert.deepEqual(x.say(), MISSING, `${status}`);
    x.run(1000);
    assert.equal(x.v.loadCalls, 1);
    assert.equal(x.adapter.missing(), true, 'while it is tried');
    x.v.readyState = 4;
    x.v.fire('loadedmetadata', 'canplay');
    assert.deepEqual(x.say(), [true, false, false, false]);
    t.mock.timers.reset();
  }
});

test('the file is there: it cannot be played, after one more try in case it has just come back', async (t) => {
  for (const status of [200, 206]) {
    const x = refused(t);
    x.asked[0].answer(status);
    await settle();
    assert.deepEqual([x.say(), x.v.loadCalls], [BROKEN, 1], `${status}`);
    x.fail();
    await settle();
    x.run(59_900);
    assert.deepEqual([x.say(), x.v.loadCalls, x.asked.length], [BROKEN, 1, 1], 'a second error 4 settles it, for a minute');
    t.mock.timers.reset();
  }
  const back = refused(t);
  back.asked[0].answer(206);
  await settle();
  back.v.readyState = 4;
  back.v.fire('loadedmetadata', 'loadeddata', 'canplay');
  assert.deepEqual(back.say(), [true, false, false, false], 'it had come back');
});

test('unplayable after the file was there: asked again a minute later, in case the server only came and went', async (t) => {
  const x = refused(t);
  x.asked[0].answer(206);
  await settle();
  x.fail();
  await settle();
  x.run(59_900);
  assert.deepEqual([x.say(), x.asked.length], [BROKEN, 1]);
  x.run(100);
  assert.deepEqual([x.say(), x.asked.length], [BROKEN, 2], 'still unplayable while it is asked');
  x.asked[1].answer(503);
  await settle();
  assert.deepEqual(x.say(), LOST);
  x.run(1000);
  assert.equal(x.v.loadCalls, 2, 'loaded again as a lost film');
  x.v.readyState = 4;
  x.v.fire('loadedmetadata', 'canplay');
  assert.deepEqual(x.say(), [true, false, false, false]);
  t.mock.timers.reset();

  const still = refused(t); // the server keeps saying it is there: one more load each minute
  for (let i = 1; i <= 3; i++) {
    still.asked.at(-1)!.answer(200);
    await settle();
    assert.deepEqual([still.say(), still.v.loadCalls], [BROKEN, i]);
    still.fail();
    await settle();
    still.run(60_000);
    assert.equal(still.asked.length, i + 1);
  }
  t.mock.timers.reset();
  const gone = refused(t); // another film meanwhile: nothing is asked of the old one
  gone.asked[0].answer(206);
  await settle();
  gone.fail();
  await settle();
  gone.v.error = null;
  gone.v.attrs.src = '/api/stream?id=8';
  gone.v.fire('emptied', 'loadstart');
  gone.run(120_000);
  assert.equal(gone.asked.length, 1);
});

test('only the answer is read: the body is given up as soon as the status is there', async (t) => {
  for (const status of [200, 206, 404, 503]) {
    const x = refused(t);
    assert.equal(x.asked[0].signal.aborted, false);
    x.asked[0].answer(status);
    await settle();
    assert.equal(x.asked[0].signal.aborted, true, `${status}`);
    t.mock.timers.reset();
  }
});

test('lost at first, and then not playable', async (t) => {
  const x = refused(t);
  x.asked[0].answer(503);
  await settle();
  x.run(1000);
  x.fail();
  x.asked[1].answer(206);
  await settle();
  assert.deepEqual([x.say(), x.v.loadCalls], [BROKEN, 2]);
  x.fail();
  x.run(60_000);
  assert.deepEqual([x.say(), x.v.loadCalls], [BROKEN, 2]);
});

test('an answer about another film, another element or none any more is dropped, and the question with it', async (t) => {
  for (const [how, leave] of [
    ['src', (x: ReturnType<typeof refused>) => { x.v.error = null; x.v.attrs.src = '/api/stream?id=8'; x.v.fire('emptied', 'loadstart'); }],
    ['element', (x) => { const other = new FakeVideo(); other.readyState = 0; x.adapter.attach(as(other)); }],
    ['none', (x) => x.adapter.attach(null)],
    ['dispose', (x) => x.adapter.dispose()],
  ] as [string, (x: ReturnType<typeof refused>) => void][]) {
    const x = refused(t);
    leave(x);
    assert.equal(x.asked[0].signal.aborted, true, how);
    x.asked[0].answer(206);
    await settle();
    assert.deepEqual([x.adapter.cannotPlay(), x.adapter.failed(), x.v.loadCalls], [false, false, 0], how);
    if (how === 'src') {
      x.fail();
      assert.deepEqual([x.say(), x.asked.length], [NOTHING, 2], 'the next film is asked about anew');
      x.v.error = null;
    }
    x.run(20_000);
    assert.equal(x.v.loadCalls, 0);
    t.mock.timers.reset();
  }
});

test('a film that was seen and is gone is lost at once, and missing once the server says so', async (t) => {
  const server = asking();
  const x = setup(t, () => {}, server.fetch);
  await x.adapter.play();
  x.run(1000, 1);
  x.v.error = { code: 4 };
  x.v.readyState = 0;
  x.v.fire('error');
  assert.deepEqual([x.adapter.failed(), x.adapter.missing(), x.adapter.cannotPlay()], [true, false, false]);
  let heard = 0;
  await x.heard();
  x.adapter.onChange(() => { heard++; });
  server.asked[0].answer(404);
  await settle();
  assert.deepEqual([x.adapter.failed(), x.adapter.missing(), x.adapter.cannotPlay(), heard], [true, true, false, 1]);
  x.run(1000);
  x.v.error = { code: 4 };
  x.v.fire('error');
  server.asked[1].answer(206);
  await settle();
  assert.deepEqual([x.adapter.failed(), x.adapter.missing(), x.adapter.cannotPlay()], [true, false, false], 'it was seen: not unplayable');
});

test('error 3: loaded again at its position, once a minute, then it cannot be played', async (t) => {
  const x = setup(t);
  await x.adapter.play();
  x.run(1000, 1);
  const break_ = () => { x.v.time = 42; x.v.error = { code: 3 }; x.v.fire('error'); };
  const recover = () => { x.v.fire('emptied'); x.v.readyState = 1; x.v.time = 0; x.v.fire('loadedmetadata'); x.v.seeking = false; x.v.readyState = 4; x.v.fire('seeked', 'canplay'); };
  break_();
  assert.deepEqual([x.v.loadCalls, x.adapter.cannotPlay(), x.adapter.loaded()], [1, false, false]);
  recover();
  assert.deepEqual([x.v.seeks.at(-1), x.adapter.loaded()], [42, true]);
  x.run(60_000);
  break_();
  assert.deepEqual([x.v.loadCalls, x.adapter.cannotPlay()], [2, false], 'a minute later');
  recover();
  x.run(59_000);
  break_();
  assert.deepEqual([x.v.loadCalls, x.adapter.cannotPlay(), x.adapter.failed()], [2, true, false]);
  x.run(120_000);
  assert.deepEqual([x.v.loadCalls, x.adapter.cannotPlay()], [2, true], 'and that stays');
  x.v.attrs.src = '/api/stream?id=8';
  x.v.error = null;
  x.v.fire('emptied', 'loadstart');
  break_();
  assert.deepEqual([x.v.loadCalls, x.adapter.cannotPlay()], [3, false], 'another film');
});

test('error 2 of a film not seen is a network error like any other', (t) => {
  const x = setup(t, (v) => { v.readyState = 0; });
  x.v.error = { code: 2 };
  x.v.fire('error');
  x.run(1000);
  assert.deepEqual([x.adapter.cannotPlay(), x.v.loadCalls], [false, 1]);
});

test('what was seen stays known when the element is another one', async (t) => {
  const { adapter } = setup(t);
  const v = new FakeVideo();
  v.readyState = 0;
  v.error = { code: 4 };
  adapter.attach(as(v));
  assert.equal(adapter.cannotPlay(), false);
  t.mock.timers.tick(1000);
  assert.equal(v.loadCalls, 1, 'an error from before it came counts');
});

test('nothing is loaded again after the element has gone', async (t) => {
  for (const leave of [(a: VideoAdapter) => a.attach(null), (a: VideoAdapter) => a.dispose()]) {
    const { adapter, v, run } = await broken(t, 2);
    leave(adapter);
    run(20_000);
    assert.equal(v.loadCalls, 0);
    t.mock.timers.reset();
  }
});

test('outside: what somebody else did to the element, and nothing it was told here', async (t) => {
  const { adapter, v } = setup(t);
  const said: string[] = [];
  const off = adapter.onOutside((what) => said.push(what));
  await adapter.play(); v.fire('play');
  adapter.pause(); v.fire('pause');
  assert.deepEqual(said, []);
  v.paused = false; v.fire('play');
  assert.deepEqual(said, ['play']);
  v.paused = true; v.fire('pause');
  v.paused = false; v.fire('play');
  v.paused = true; v.fire('pause');
  assert.deepEqual(said, ['play', 'pause', 'play', 'pause']);
  said.length = 0;
  await adapter.play(); v.fire('pause'); // of before
  v.fire('play');
  adapter.pause(); await adapter.play(); v.fire('pause', 'play');
  v.paused = true; v.ended = true; v.fire('pause'); // the end
  v.ended = false; v.paused = false; v.error = { code: 2 }; v.paused = true; v.fire('pause'); // a failure
  assert.deepEqual(said, []);
  v.error = null;
  off();
  v.paused = false; v.fire('play'); v.paused = true; v.fire('pause');
  assert.deepEqual(said, []);
});
