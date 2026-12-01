import test from 'node:test';
import assert from 'node:assert/strict';
import { SyncController } from '../../lib/party/controller';
import { READY_BUFFER, READY_TOLERANCE, type Timeline } from '../../lib/party/protocol';
import { positionAt, TimelineQueue } from '../../lib/party/timeline';
import { PartyRoom } from '../../lib/party/room';
import { FakeClock, FakePlayer, random, type FakePlayerOptions } from './fakePlayer';

/** Server time at mono 0. */
const SERVER = 1_000_000;
const CHECK = 250;

interface SetupOptions extends FakePlayerOptions {
  clock?: FakeClock; phase?: number; checks?: boolean; jitter?: () => number;
}

function setup(o: SetupOptions = {}) {
  const clock = o.clock ?? new FakeClock();
  const player = new FakePlayer(clock, o);
  const queue = new TimelineQueue();
  const w = {
    clock, player, queue,
    offset: SERVER as number | null, mustPause: false, delay: 0, changes: 0,
    controller: null as unknown as SyncController,
    now: () => (w.offset === null ? null : clock.time + w.offset),
    /** A timeline as the server would send it, now. */
    send(t: Partial<Timeline>) {
      const last = queue.latest();
      const base: Timeline = last ?? {
        rev: 0, mediaId: 7, playing: false, intent: false, gathering: false, position: 0, at: SERVER + clock.time,
        duration: 7200, serverTime: 0,
      };
      queue.accept({ ...base, rev: base.rev + 1, at: SERVER + clock.time, serverTime: SERVER + clock.time, ...t });
      w.controller.wake();
    },
    target: () => positionAt(queue.active(w.now()! + w.delay)!, w.now()! + w.delay),
    /** Moves the player to this drift (behind is positive). */
    driftTo(d: number) { player.place(w.target() - d); },
    advance: (ms: number) => clock.advance(ms),
    /** One check after 250 ms with the drift held at this value. */
    async checkAt(d: number) {
      await clock.advance(CHECK);
      w.driftTo(d);
      w.controller.check();
    },
    seeks: () => player.of('seek').map((c) => c.value!),
    rates: () => player.of('rate').map((c) => c.value!),
    error: () => w.target() - player.position(),
  };
  w.controller = new SyncController({
    adapter: player, queue, serverNow: () => w.now(), mustPause: () => w.mustPause, delayMs: () => w.delay,
    timers: clock.timers, mono: () => clock.time,
  });
  w.controller.onReportChange(() => { w.changes++; });
  if (o.checks ?? false) {
    clock.timers.set(() => {
      w.controller.check();
      clock.every(() => CHECK + (o.jitter?.() ?? 0), () => w.controller.check());
    }, o.phase ?? 0);
  }
  return w;
}

/** Playing in sync since 2 s ago, with no checks of its own. */
async function playing(o: SetupOptions = {}, at = 100) {
  const w = setup({ position: at, ...o });
  w.send({ playing: true, intent: true, position: at });
  await w.advance(2000);
  w.controller.check();
  assert.equal(w.player.paused(), false);
  assert.ok(Math.abs(w.error()) < 0.3);
  w.player.clear();
  return w;
}

function near(a: number, b: number, tolerance: number, text = '') {
  assert.ok(Math.abs(a - b) <= tolerance, `${text} ${a} is not within ${tolerance} of ${b}`);
}

// ---- exact moments

test('a pause acts within 5 ms of its moment, whatever the check phase', async () => {
  for (const phase of [0, 1, 37, 120, 249]) {
    for (const offset of [SERVER, SERVER + 0.4]) {
      const w = setup({ checks: true, phase, position: 10 });
      w.offset = offset;
      w.send({ playing: true, position: 10, at: SERVER });
      await w.advance(3000 + phase);
      w.player.clear();
      const at = w.now()! + 333.3;
      w.send({ playing: false, position: positionAt(w.queue.latest()!, at), at });
      await w.advance(1000);
      const [pause] = w.player.of('pause');
      assert.ok(pause, 'paused');
      const late = pause.at + offset - at;
      assert.ok(late >= 0 && late <= 5, `late by ${late}`);
      assert.deepEqual(w.player.of('seek', 'play'), []);
    }
  }
});

test('three members with different phases stop within 10 ms of each other, then start again so', async () => {
  const clock = new FakeClock();
  const members = [13, 101, 222].map((phase) => setup({ clock, checks: true, phase, position: 50 }));
  for (const m of members) m.send({ playing: true, position: 50 });
  await clock.advance(5000);
  for (const type of ['pause', 'play'] as const) {
    for (const m of members) m.player.clear();
    const at = SERVER + clock.time + 400;
    for (const m of members) {
      m.send({ playing: type === 'play', position: positionAt(m.queue.latest()!, at), at });
      await clock.advance(20); // they do not hear of it together
    }
    await clock.advance(1000);
    const times = members.map((m) => m.player.of(type)[0].at);
    assert.ok(Math.max(...times) - Math.min(...times) <= 10, String(times));
    for (const t of times) near(t + SERVER, at, 5);
  }
  for (const m of members) assert.deepEqual(m.seeks(), []);
});

test('several pending commands each act at their own moment', async () => {
  const w = await playing();
  const now = w.now()!;
  w.send({ playing: false, position: w.target() + 0.3, at: now + 300 });
  w.send({ playing: false, position: 500, at: now + 600 });
  w.send({ playing: true, position: 500, at: now + 900 });
  await w.advance(2000);
  assert.deepEqual(w.player.calls.map((c) => [c.type, c.at + SERVER - now]), [['pause', 300], ['seek', 600], ['play', 900]]);
});

test('a command that arrives late acts at once', async () => {
  const w = await playing();
  w.send({ playing: false, position: w.target() - 0.4, at: w.now()! - 400 });
  assert.deepEqual(w.player.calls.map((c) => c.type), ['pause', 'seek']);
  near(w.player.position(), w.target(), 0.001);
});

test('a play in the future, heard of first, waits at its position until its moment', async () => {
  const w = setup({ position: 0 });
  w.send({ playing: true, position: 30, at: SERVER + 700 });
  assert.deepEqual(w.player.calls.map((c) => c.type), ['seek']);
  await w.advance(699);
  assert.deepEqual(w.player.of('play'), []);
  await w.advance(1);
  assert.equal(w.player.of('play').length, 1);
  assert.equal(w.seeks().length, 1);
});

test('timers: none pending without changes, at most 1 s so a clock correction is picked up, one only', async () => {
  const w = await playing();
  assert.equal(w.clock.count, 0);
  w.send({ playing: false, position: w.target() + 10, at: w.now()! + 10_000 });
  w.controller.wake();
  w.controller.check();
  assert.equal(w.clock.count, 1);
  await w.advance(5000);
  w.offset! += 4500; // nobody says so
  await w.advance(1000);
  assert.equal(w.player.of('pause').length, 1);
  assert.equal(w.clock.count, 0);
});

// ---- clock and mustPause

test('no clock: no new action, nothing paused, drift unknown; mustPause pauses all the same', async () => {
  const w = await playing();
  w.offset = null;
  w.send({ playing: false, position: 500, at: SERVER });
  for (let i = 0; i < 8; i++) { await w.advance(CHECK); w.controller.check(); }
  assert.equal(w.player.calls.length, 0);
  assert.equal(w.controller.drift(), null);
  assert.equal(w.clock.count, 0);
  w.mustPause = true;
  w.controller.check();
  assert.deepEqual(w.player.calls.map((c) => c.type), ['pause']);
});

test('mustPause: paused at rate 1 and nothing else; afterwards back at the timeline at once', async () => {
  const w = await playing();
  for (let i = 0; i < 3; i++) await w.checkAt(0.2);
  assert.equal(w.player.rate, 1.05);
  w.player.clear();
  w.mustPause = true;
  w.controller.check();
  assert.equal(w.player.rate, 1);
  w.send({ playing: false, position: 900 });
  w.send({ playing: true, position: 900 });
  for (let i = 0; i < 12; i++) { await w.advance(CHECK); w.controller.check(); }
  assert.deepEqual(w.player.of('play', 'seek'), []);
  assert.equal(w.player.of('pause').length, 1);
  w.mustPause = false;
  w.controller.check();
  assert.deepEqual(w.player.calls.slice(-2).map((c) => c.type), ['seek', 'play']);
  near(w.error(), 0, 0.001);
});

test('after mustPause under the same rev it goes straight to the timeline', async () => {
  const w = await playing();
  w.mustPause = true;
  w.controller.check();
  await w.advance(5000);
  w.mustPause = false;
  w.player.clear();
  w.controller.wake();
  assert.deepEqual(w.player.calls.map((c) => c.type), ['seek', 'play']);
  near(w.error(), 0, 0.001);
});

test('mustPause while a play is under way pauses even a player that still says paused', async () => {
  const w = setup();
  w.player.deaf = true;
  w.send({ playing: true });
  assert.equal(w.player.of('play').length, 1);
  w.mustPause = true;
  w.controller.wake();
  assert.equal(w.player.of('pause').length, 1);
});

// ---- bands

test('PC: 0.04 nothing; 0.2 changes rate on the third check; back to 1 under 0.03', async () => {
  for (const sign of [1, -1]) {
    const w = await playing();
    for (let i = 0; i < 8; i++) await w.checkAt(0.04 * sign);
    assert.equal(w.player.calls.length, 0);
    await w.checkAt(0.2 * sign);
    await w.checkAt(0.2 * sign);
    assert.equal(w.player.calls.length, 0);
    await w.checkAt(0.2 * sign);
    assert.deepEqual(w.rates(), [1 + 0.05 * sign]);
    await w.checkAt(0.12 * sign);
    near(w.player.rate, 1 + 0.03 * sign, 1e-6);
    await w.checkAt(0.04 * sign);
    near(w.player.rate, 1 + 0.01 * sign, 1e-6);
    await w.checkAt(0.029 * sign);
    assert.equal(w.player.rate, 1);
    assert.deepEqual(w.player.of('seek', 'pause', 'play'), []);
  }
});

test('PC: a rate correction that overshoots ends', async () => {
  const w = await playing();
  for (let i = 0; i < 3; i++) await w.checkAt(0.2);
  await w.checkAt(-0.04);
  assert.equal(w.player.rate, 1);
});

test('PC: rate back to 1 on pause', async () => {
  const w = await playing();
  for (let i = 0; i < 3; i++) await w.checkAt(0.2);
  w.send({ playing: false, position: w.target() });
  assert.equal(w.player.rate, 1);
});

test('PC: the three checks are consecutive and on one side', async () => {
  const w = await playing();
  for (const d of [0.2, 0.2, 0.04, 0.2, 0.2, -0.2, -0.2, 0.2, 0.2, 0.01]) await w.checkAt(d);
  for (const d of [0.4, 0.4, 0.01, 0.4, 0.4, -0.4, -0.4, 0.01]) await w.checkAt(d);
  assert.equal(w.player.calls.length, 0);
});

test('changes of the player and wakes are not checks: they do not make drift persistent', async () => {
  for (const canChangeRate of [true, false]) {
    const w = await playing({ canChangeRate });
    w.driftTo(0.4);
    for (let i = 0; i < 20; i++) { w.player.emit(); w.controller.wake(); }
    w.controller.check();
    w.controller.check();
    assert.equal(w.player.calls.length, 0);
  }
});

test('PC: 0.3 jumps on the third check, either way; 0.25 does not', async () => {
  for (const d of [0.3, -0.3]) {
    const w = await playing();
    for (let i = 0; i < 2; i++) await w.checkAt(d);
    assert.equal(w.player.calls.length, 0);
    await w.checkAt(d);
    assert.equal(w.seeks().length, 1);
    near(w.error(), 0, 0.001);
    assert.equal(w.player.rate, 1);
  }
  const w = await playing();
  for (let i = 0; i < 6; i++) await w.checkAt(0.2499);
  assert.deepEqual(w.seeks(), []);
  assert.equal(w.player.rate, 1.05);
});

test('PC: a jump ends a rate correction', async () => {
  const w = await playing();
  for (let i = 0; i < 3; i++) await w.checkAt(0.2);
  for (let i = 0; i < 3; i++) await w.checkAt(0.4);
  assert.deepEqual(w.player.calls.map((c) => c.type), ['rate', 'rate', 'seek']);
  assert.equal(w.player.rate, 1);
});

test('TV: 0.14 nothing; ahead 0.4 holds exactly 400 ms; ahead 1.2 and behind 0.4 jump', async () => {
  let w = await playing({ canChangeRate: false });
  for (const d of [0.12, -0.12, 0.14, 0.14, 0.14, -0.14, -0.14, -0.14]) await w.checkAt(d);
  assert.equal(w.player.calls.length, 0);

  for (let i = 0; i < 3; i++) await w.checkAt(-0.4);
  assert.deepEqual(w.player.calls.map((c) => c.type), ['pause']);
  for (let i = 0; i < 3; i++) { await w.advance(100); w.controller.check(); w.controller.wake(); w.player.emit(); }
  assert.deepEqual(w.player.of('play'), []); // a check does not end it
  await w.advance(200);
  const [pause, play] = w.player.calls;
  assert.equal(play.type, 'play');
  near(play.at - pause.at, 400, 1);
  near(w.error(), 0, 0.005);
  assert.deepEqual(w.rates(), []);

  w = await playing({ canChangeRate: false });
  for (let i = 0; i < 3; i++) await w.checkAt(0.4);
  assert.deepEqual(w.player.calls.map((c) => c.type), ['seek']);
  w = await playing({ canChangeRate: false });
  for (let i = 0; i < 3; i++) await w.checkAt(-1.2);
  assert.deepEqual(w.player.calls.map((c) => c.type), ['seek']);
});

test('TV: one correction per 5 s', async () => {
  const w = await playing({ canChangeRate: false });
  for (let i = 0; i < 3; i++) await w.checkAt(-0.4);
  const first = w.player.calls[0].at;
  await w.advance(400);
  while (w.player.of('seek').length === 0) await w.checkAt(0.4);
  const second = w.player.of('seek')[0].at;
  assert.ok(second - first >= 5000 && second - first < 5500, `${second - first}`);
});

test('a hold survives a missing clock: it resumes, nothing stays paused', async () => {
  const w = await playing({ canChangeRate: false });
  for (let i = 0; i < 3; i++) await w.checkAt(-0.4);
  w.offset = null;
  await w.advance(500);
  assert.equal(w.player.paused(), false);
});

test('a hold does not resume over mustPause, another film or stop', async () => {
  const ends: ((w: Awaited<ReturnType<typeof playing>>) => void)[] = [
    (w) => { w.mustPause = true; }, (w) => { w.player.id = 8; }, (w) => { w.controller.stop(); },
  ];
  for (const end of ends) {
    for (const clockGone of [false, true]) {
      const w = await playing({ canChangeRate: false });
      for (let i = 0; i < 3; i++) await w.checkAt(-0.4);
      if (clockGone) w.offset = null;
      end(w);
      await w.advance(2000);
      assert.deepEqual(w.player.of('play'), []);
    }
  }
});

// ---- new revs

test('a newer rev supersedes a running seek', async () => {
  const w = setup({ seekCost: 3000, checks: true });
  w.send({ position: 100 });
  await w.advance(500);
  w.send({ position: 900 });
  w.send({ position: 0 }); // where a player that moves late would still say it is
  assert.deepEqual(w.seeks(), [100, 900, 0]);
  await w.advance(5000);
  assert.deepEqual(w.seeks(), [100, 900, 0]);
  near(w.player.position(), 0, 0.001);
});

test('a newer rev supersedes a seek even when the player unloads for the seek', async () => {
  const w = setup({ seekCost: 3000 });
  w.send({ position: 100 });
  w.player.isLoaded = false;
  w.player.emit();
  w.send({ position: 900 });
  assert.deepEqual(w.seeks(), [100, 900]);
});

test('a seek already on its way to where a newer rev wants it is left alone', async () => {
  const w = setup({ seekCost: 400, position: 100 });
  w.send({ playing: true, position: 100 });
  await w.advance(2000);
  w.send({ position: 1000 }); // learns 400 ms
  await w.advance(2000);
  w.send({ position: 2000 });
  near(w.seeks()[1], 2000.4, 0.001);
  await w.advance(100);
  w.send({ position: w.target(), duration: 7100 });
  assert.equal(w.seeks().length, 2);
});

test('a newer rev supersedes a hold', async () => {
  for (const isPlay of [true, false]) {
    const w = await playing({ canChangeRate: false });
    for (let i = 0; i < 3; i++) await w.checkAt(-0.9);
    await w.advance(100);
    w.player.clear();
    w.send({ playing: isPlay, position: 3000 });
    assert.deepEqual(w.player.calls.map((c) => c.type), isPlay ? ['seek', 'play'] : ['seek']);
    await w.advance(3000);
    assert.equal(w.player.paused(), !isPlay);
    assert.equal(w.player.calls.length, isPlay ? 2 : 1); // the timer of the hold is gone
  }
  // A rev that moves nothing ends it too.
  const w = await playing({ canChangeRate: false });
  for (let i = 0; i < 3; i++) await w.checkAt(-0.2);
  w.player.clear();
  w.send({ position: w.target(), duration: 7000 });
  assert.deepEqual(w.player.calls.map((c) => c.type), ['play']);
});

test('paused: corrected once when over 0.05 off, then left alone, wherever it lands', async () => {
  const w = setup({ checks: true, position: 12, seekCost: 100 });
  w.send({ position: 12 });
  await w.advance(1000);
  assert.equal(w.player.calls.length, 0);
  w.player.place(12.04);
  await w.advance(1000);
  assert.equal(w.player.calls.length, 0);
  w.player.seekError = 0.3;
  w.player.place(12.06);
  await w.advance(5000);
  assert.deepEqual(w.seeks(), [12]);
  w.send({ position: 12 }); // a new rev may correct again
  assert.equal(w.seeks().length, 2);
});

test('a player that slides on after a pause is brought back', async () => {
  const w = await playing({ checks: true });
  w.send({ playing: false, position: w.target() });
  assert.deepEqual(w.seeks(), []);
  w.player.place(w.target() + 0.2);
  await w.advance(1000);
  assert.equal(w.seeks().length, 1);
  near(w.error(), 0, 0.001);
});

test('a new rev is exempt from the three checks, the backoff and the stalled rule', async () => {
  const w = await playing();
  w.player.forceStalled = true;
  w.player.forceBuffered = false;
  for (let i = 0; i < 3; i++) await w.checkAt(3); // a correction it may not make
  assert.deepEqual(w.seeks(), []);
  w.send({ playing: false, position: w.target() + 1.15 }); // a stall gather
  assert.equal(w.seeks().length, 1);
  w.send({ playing: true, position: 3000 }); // a seek by the host
  assert.equal(w.seeks().length, 2);
  near(w.seeks()[1], 3000, 0.001);

  const b = await playing();
  for (let i = 0; i < 3; i++) await b.checkAt(2);
  assert.equal(b.seeks().length, 1);
  b.send({ position: 2000 });
  b.send({ position: 2600 });
  assert.equal(b.seeks().length, 3);
});

test('a new rev does not let the next drift correction skip its checks', async () => {
  const w = await playing();
  for (let i = 0; i < 2; i++) await w.checkAt(0.4);
  w.driftTo(0.2);
  w.send({ position: w.target(), duration: 7000 });
  await w.checkAt(0.4);
  await w.checkAt(0.4);
  assert.deepEqual(w.seeks(), []);
  await w.checkAt(0.4);
  assert.equal(w.seeks().length, 1);
});

test('a new rev seeks only when off by more than 0.25 playing, 0.05 paused', async () => {
  for (const [d, count] of [[0.24, 0], [-0.24, 0], [0.26, 1], [-0.26, 1]]) {
    const w = await playing();
    w.driftTo(d);
    w.send({ position: w.target(), duration: 7000 });
    assert.equal(w.seeks().length, count, `playing ${d}`);
  }
  for (const [d, count] of [[0.045, 0], [-0.045, 0], [0.055, 1], [-0.055, 1]]) {
    const w = await playing();
    w.driftTo(d);
    w.send({ position: w.target(), playing: false });
    assert.equal(w.seeks().length, count, `paused ${d}`);
  }
});

test('play after a gather, play after pause and a duration while playing make no seek', async () => {
  const w = setup({ checks: true, phase: 77, seekCost: 300, playLatency: 120, position: 0 });
  w.send({ position: 40, gathering: true });
  await w.advance(1000);
  assert.equal(w.seeks().length, 1);
  w.send({ playing: true, gathering: false, at: w.now()! + 200 });
  await w.advance(6000);
  w.send({ playing: false, position: w.target() + 0.2, at: w.now()! + 200 });
  await w.advance(3000);
  w.player.clear();
  w.send({ playing: true, at: w.now()! + 200 });
  await w.advance(3000);
  w.send({ position: w.target() + 0.2, at: w.now()! + 200, duration: 6543 });
  await w.advance(3000);
  assert.deepEqual(w.seeks(), []);
  assert.equal(w.player.of('play').length, 1);
  assert.ok(Math.abs(w.error()) < 0.05);
});

// ---- backoff and stalls

test('jumps within a rev back off 2, 4, 8, 16, 16 s', async () => {
  const w = await playing();
  for (let i = 0; i < 260; i++) await w.checkAt(5);
  const at = w.player.of('seek').map((c) => c.at);
  const gaps = at.slice(1, 6).map((t, i) => t - at[i]);
  assert.deepEqual(gaps, [2000, 4000, 8000, 16_000, 16_000]);
});

test('the backoff starts again after 10 s in sync, not before', async () => {
  for (const [ms, gap] of [[9500, 16_000], [10_500, 2000]]) {
    const w = await playing();
    while (w.seeks().length < 4) await w.checkAt(5); // the next gap would be 16 s
    for (let t = 0; t < ms; t += CHECK) await w.checkAt(0.01);
    while (w.seeks().length < 5) await w.checkAt(5);
    while (w.seeks().length < 6) await w.checkAt(5);
    const at = w.player.of('seek').map((c) => c.at);
    assert.equal(at[5] - at[4], gap);
  }
});

test('a new rev starts the backoff again', async () => {
  const w = await playing();
  while (w.seeks().length < 4) await w.checkAt(5);
  await w.advance(2000);
  w.driftTo(0);
  w.send({ position: w.target(), duration: 7000 });
  w.player.clear();
  for (let i = 0; i < 3; i++) await w.checkAt(5);
  assert.equal(w.seeks().length, 1);
  while (w.seeks().length < 2) await w.checkAt(5);
  const at = w.player.of('seek').map((c) => c.at);
  assert.equal(at[1] - at[0], 2000);
});

test('stalled: no jump into unbuffered video; into buffered video yes; at once when the stall ends', async () => {
  const w = await playing();
  w.player.forceStalled = true;
  w.player.forceBuffered = false;
  for (let i = 0; i < 12; i++) await w.checkAt(2);
  assert.equal(w.player.calls.length, 0);
  w.player.forceStalled = false;
  await w.checkAt(2);
  assert.equal(w.seeks().length, 1);

  const b = await playing();
  b.player.forceStalled = true;
  b.player.forceBuffered = true;
  for (let i = 0; i < 3; i++) await b.checkAt(2);
  assert.equal(b.seeks().length, 1);

  const tv = await playing({ canChangeRate: false });
  tv.player.forceStalled = true;
  tv.player.forceBuffered = false;
  for (let i = 0; i < 12; i++) await tv.checkAt(2);
  assert.equal(tv.player.calls.length, 0);
});

test('a seek under way is not corrected', async () => {
  for (const canChangeRate of [true, false]) {
    const w = await playing({ canChangeRate, checks: true, seekCost: 6000 });
    w.send({ position: 3000 });
    await w.advance(5900);
    assert.equal(w.seeks().length, 1);
    assert.deepEqual(w.player.of('rate', 'pause'), []);
  }
});

// ---- costs

test('seek cost: mean of the last 5, at most 8 s, only for seeks while the timeline plays', async () => {
  const w = setup({ position: 0 });
  const seekFor = async (cost: number, to: number) => {
    w.player.seekCost = cost;
    w.send({ position: to });
    await w.advance(cost + 1);
  };
  await seekFor(60_000, 100);
  w.send({ playing: true, position: 1000 });
  near(w.seeks()[1], 1008, 0.001, 'cap');
  w.send({ playing: false, position: 2000 });
  await w.advance(60_001);
  w.player.clear();
  for (let i = 0; i < 5; i++) await seekFor(100 * (i + 1), 3000 + i * 100);
  assert.deepEqual(w.seeks(), [3000, 3100, 3200, 3300, 3400]);
  w.send({ playing: true, position: 5000 });
  near(w.seeks()[5], 5000.3, 0.001, 'mean of 5');
});

test('no cost is added before a play that is still to come, nor learned from a seek that failed', async () => {
  const w = await playing({ seekCost: 500 });
  w.send({ playing: false, position: 1000 });
  await w.advance(1000);
  w.queue.reset(); // joined again
  w.send({ playing: true, position: 3000, at: w.now()! + 200 });
  assert.equal(w.seeks()[1], 3000);
  await w.advance(2000);
  const seek = w.player.seek.bind(w.player);
  w.player.seek = () => { throw new Error('not now'); };
  assert.throws(() => w.send({ position: 4000 }));
  w.player.seek = seek;
  w.controller.check(); // tries again
  near(w.seeks()[2], 4000.5, 0.001);
  await w.advance(1000);
});

test('seek cost is learned also when its end is seen late, and not from superseded seeks', async () => {
  const w = await playing({ seekCost: 500 });
  w.player.emit = () => {};
  w.send({ position: 1000 });
  await w.advance(400);
  w.send({ position: 2000 });
  await w.advance(700); // it has played 200 ms by now
  w.controller.check();
  w.send({ position: 3000 });
  near(w.seeks()[2], 3000.5, 0.005);
});

test('a seek that also starts the player aims ahead by its play latency', async () => {
  const w = setup({ position: 0, playLatency: 300, seekCost: 200, checks: true });
  w.send({ playing: true });
  await w.advance(4000);
  w.send({ playing: false, position: 1000 });
  await w.advance(1000);
  w.send({ playing: true, position: 2000 });
  near(w.seeks().at(-1)!, 2000.5, 0.02);
});

test('within tolerance it simply starts at the moment, and ordinary rules correct the rest', async () => {
  const w = setup({ position: 10, playLatency: 200, checks: true });
  w.send({ playing: true, position: 10 });
  await w.advance(1000);
  near(w.error(), 0.2, 0.05);
  await w.advance(9000);
  assert.ok(Math.abs(w.error()) < 0.05);
  assert.deepEqual(w.seeks(), []);
});

test('a slow start is not drift', async () => {
  const w = setup({ position: 10, playLatency: 1500, checks: true, canChangeRate: false });
  w.send({ playing: true, position: 10 });
  await w.advance(1490);
  assert.deepEqual(w.player.calls.map((c) => c.type), ['play']);
});

// ---- play refused

test('NotAllowedError: blocked, no retry until unblock, which plays within the call', async () => {
  const w = setup({ checks: true, position: 10 });
  w.player.rejectWith = 'NotAllowedError';
  w.send({ playing: true, position: 10 });
  await w.advance(5000);
  assert.equal(w.player.of('play').length, 1);
  assert.equal(w.controller.blocked(), true);
  assert.equal(w.controller.report().blocked, true);
  assert.equal(w.controller.drift(), null);
  w.send({ position: w.target(), duration: 7000 });
  await w.advance(1000);
  assert.equal(w.player.of('play').length, 1);
  w.player.rejectWith = null;
  w.player.clear();
  const changes = w.changes;
  w.controller.unblock();
  assert.deepEqual(w.player.calls.map((c) => c.type), ['seek', 'play']);
  assert.equal(w.controller.blocked(), false);
  assert.equal(w.changes, changes + 1);
  await w.advance(100);
  near(w.error(), 0, 0.001);
});

test('a block is reported at once', async () => {
  const w = setup();
  w.player.rejectWith = 'NotAllowedError';
  w.send({ playing: true });
  const { changes } = w;
  await w.advance(1);
  assert.equal(w.changes, changes + 1);
});

test('unblock while still refused blocks again', async () => {
  const w = setup({ checks: true });
  w.player.rejectWith = 'NotAllowedError';
  w.send({ playing: true });
  await w.advance(1000);
  w.controller.unblock();
  await w.advance(3000);
  assert.equal(w.controller.blocked(), true);
  assert.equal(w.player.of('play').length, 2);
});

test('AbortError: retried at 100, 200, 400, 800 ms, then at each check, until it plays', async () => {
  const w = setup({ position: 10 });
  w.player.rejectWith = 'AbortError';
  w.send({ playing: true, position: 10 });
  for (let i = 0; i < 12; i++) { // checks in between do not add to it
    await w.advance(125);
    if (i % 2 === 0) w.controller.check();
  }
  assert.deepEqual(w.player.of('play').map((c) => c.at), [0, 100, 300, 700, 1500]);
  await w.advance(100);
  w.controller.wake();
  w.player.emit();
  await w.advance(200);
  assert.equal(w.player.of('play').length, 5);
  w.controller.check();
  await w.advance(1);
  assert.equal(w.player.of('play').length, 6);
  w.player.rejectWith = null;
  w.controller.check();
  await w.advance(1000);
  assert.equal(w.player.of('play').length, 7);
  assert.equal(w.player.paused(), false);
  assert.equal(w.controller.blocked(), false);
});

test('a retry is dropped when the timeline no longer wants play, and a new rev starts it over', async () => {
  const w = setup({ position: 10 });
  w.player.rejectWith = 'AbortError';
  w.send({ playing: true, position: 10 });
  await w.advance(150);
  w.send({ playing: false, position: 10 });
  assert.equal(w.clock.count, 0);
  await w.advance(2000);
  assert.equal(w.player.of('play').length, 2);
  w.send({ playing: true });
  assert.equal(w.player.of('play').length, 3);
  await w.advance(100);
  assert.equal(w.player.of('play').length, 4);
});

test('a pause of its own is not a refusal', async () => {
  const w = setup({ position: 10, playLatency: 500, checks: true });
  w.send({ playing: true, position: 10 });
  await w.advance(100);
  w.send({ playing: false, position: 10 });
  await w.advance(3000);
  assert.equal(w.player.of('play').length, 1);
  assert.equal(w.player.paused(), true);
});

test('a player that throws, returns nothing or never answers does not end playback for good', async () => {
  const w = setup({ position: 10, checks: true });
  const play = w.player.play.bind(w.player);
  w.player.play = () => { throw new Error('no'); };
  w.send({ playing: true, position: 10 });
  await w.advance(150);
  w.player.play = () => { void play(); return undefined as unknown as Promise<void>; };
  await w.advance(1000);
  assert.equal(w.player.paused(), false);

  const d = setup({ checks: true });
  d.player.deaf = true;
  d.send({ playing: true });
  await d.advance(2000);
  assert.equal(d.player.of('play').length, 1);
  d.player.deaf = false;
  await d.advance(5000);
  assert.equal(d.player.paused(), false);
  assert.ok(Math.abs(d.error()) < 0.05);
});

test('a player found paused or playing against the timeline is put back at the next check', async () => {
  const w = await playing();
  w.player.pauseByUser();
  w.player.emit();
  assert.equal(w.player.calls.length, 0); // not in the event itself: they would fight
  w.controller.check();
  assert.deepEqual(w.player.calls.map((c) => c.type), ['play']);
  w.send({ playing: false, position: w.target() });
  w.player.clear();
  w.player.playByUser();
  assert.equal(w.player.calls.length, 0);
  w.controller.check();
  assert.deepEqual(w.player.calls.map((c) => c.type), ['pause']);
});

// ---- end, other film

test('ended: targets at or beyond its own duration are ignored, earlier ones followed', async () => {
  const w = setup({ position: 98, duration: 100, checks: true });
  w.send({ playing: true, position: 98, duration: 0 });
  await w.advance(2100);
  assert.equal(w.controller.report().ended, true);
  w.player.clear();
  await w.advance(8000);
  w.send({ playing: true, position: 200 });
  await w.advance(2000);
  w.send({ playing: false, position: 100 });
  await w.advance(2000);
  assert.equal(w.player.calls.length, 0);
  w.send({ playing: false, position: 60 });
  assert.deepEqual(w.seeks(), [60]);
  w.send({ playing: true, position: 60 });
  await w.advance(1000);
  assert.deepEqual(w.player.of('play').length, 1);
  near(w.error(), 0, 0.05);
});

test('ended: straight to an earlier playing target seeks before it plays', async () => {
  const w = setup({ position: 99, duration: 100, checks: true });
  w.send({ playing: true, position: 99, duration: 0 });
  await w.advance(3000);
  w.player.clear();
  w.send({ playing: true, position: 20 });
  assert.deepEqual(w.player.calls.map((c) => c.type), ['seek', 'play']);
});

test('ended a little short of its duration, or still saying it plays: left alone all the same', async () => {
  const w = setup({ position: 99, duration: 100, checks: true });
  w.send({ playing: true, position: 99, duration: 0 });
  await w.advance(3000);
  w.player.clear();
  w.player.position = () => 99.6;
  w.player.paused = () => false;
  w.player.emit();
  await w.advance(3000);
  w.send({ playing: false, position: 150 });
  await w.advance(1000);
  assert.equal(w.player.calls.length, 0);
});

test('ended while the timeline is just before its end: not started again', async () => {
  for (const canChangeRate of [true, false]) {
    const w = setup({ position: 95, duration: 100, canChangeRate });
    w.send({ playing: true, position: 95, duration: 0 });
    await w.advance(4850);
    w.player.place(99.999);
    await w.advance(10);
    w.controller.check();
    w.send({ position: w.target(), duration: 120 });
    await w.advance(1000);
    w.controller.check();
    assert.equal(w.player.calls.length, 1);
    assert.equal(w.player.position(), 100);
  }
});

test('ended slightly before the timeline is never started again from 0', async () => {
  for (const canChangeRate of [true, false]) {
    const w = setup({ position: 98.1, duration: 100, checks: true, canChangeRate });
    w.send({ playing: true, position: 98, duration: 0 });
    await w.advance(5000);
    assert.equal(w.player.of('play').length, 1);
    assert.equal(w.player.position(), 100);
  }
});

test('a target beyond its own duration, not ended yet: goes to its end once', async () => {
  const w = setup({ position: 10, duration: 100, checks: true });
  w.send({ playing: true, position: 150, duration: 200 });
  await w.advance(5000);
  assert.deepEqual(w.seeks(), [100]);
  assert.equal(w.controller.report().ended, true);
  assert.equal(w.player.position(), 100);
});

test('the timeline has ended: it does not play on', async () => {
  const w = setup({ position: 98, duration: 200, checks: true });
  w.send({ playing: true, position: 98, duration: 100 });
  await w.advance(5000);
  assert.equal(w.player.paused(), true);
  near(w.player.position(), 100, 0.05);
});

test('another film than the timeline: pause is the only action, reported as not loaded', async () => {
  const w = await playing();
  for (let i = 0; i < 3; i++) await w.checkAt(0.2); // rate 1.05
  w.player.clear();
  w.send({ mediaId: 8, playing: false, position: 0 });
  for (let i = 0; i < 8; i++) { await w.advance(CHECK); w.controller.check(); }
  w.send({ mediaId: 8, playing: true, position: 0 });
  for (let i = 0; i < 8; i++) { await w.advance(CHECK); w.controller.check(); }
  assert.deepEqual(w.player.calls.map((c) => c.type), ['pause']);
  const r = w.controller.report();
  assert.equal(r.loaded, false);
  assert.equal(r.mediaId, 7);
  assert.equal(r.rev, w.queue.latest()!.rev);
  assert.equal(w.controller.drift(), null);
  // It opens the new one.
  w.player.clear();
  w.player.id = 8;
  w.player.isLoaded = false;
  w.player.place(0);
  w.player.emit();
  await w.advance(1000);
  assert.deepEqual(w.player.of('play', 'seek'), []);
  w.player.load();
  assert.deepEqual(w.player.of('play', 'seek').map((c) => c.type), ['seek', 'play']);
  assert.equal(w.player.rate, 1);
});

test('cannotPlay: reported, nothing asked of it', async () => {
  const w = setup({ checks: true });
  w.player.broken = true;
  w.send({ playing: true, position: 40 });
  await w.advance(2000);
  assert.equal(w.player.calls.length, 0);
  const r = w.controller.report();
  assert.equal(r.cannotPlay, true);
  assert.equal(r.loaded, false);
  assert.equal(w.controller.drift(), null);

  const later = setup({ checks: true }); // breaks on the way
  later.send({ position: 0 });
  later.player.broken = true;
  later.send({ playing: true, position: 40 });
  await later.advance(2000);
  assert.equal(later.player.calls.length, 0);
});

test('a film reloaded while paused is placed again', async () => {
  const w = setup({ checks: true });
  w.send({ position: 40 });
  await w.advance(500);
  w.player.isLoaded = false;
  w.player.emit();
  w.player.place(0);
  await w.advance(1000);
  assert.equal(w.seeks().length, 1);
  w.player.load();
  assert.deepEqual(w.seeks(), [40, 40]);
});

// ---- delay

test('delay 200: a paused target is unaffected, a playing one is 0.2 ahead, commands act earlier', async () => {
  const w = setup({ position: 0 });
  w.delay = 200;
  w.send({ position: 12 });
  assert.deepEqual(w.seeks(), [12]);
  const at = w.now()! + 500;
  w.send({ playing: true, at });
  await w.advance(2000);
  near(w.player.of('play')[0].at + SERVER, at - 200, 1);
  const t = w.queue.latest()!;
  near(w.player.position(), positionAt(t, w.now()!) + 0.2, 0.002);
  near(w.controller.drift()!, 0, 0.002);
  w.send({ playing: false, position: 13.8, at: at + 1800 });
  await w.advance(2000);
  near(w.player.position(), 13.8, 0.002);
  assert.deepEqual(w.seeks(), [12]);
});

test('a negative delay acts later', async () => {
  const w = setup({ position: 12 });
  w.delay = -200;
  w.send({ position: 12 });
  const at = w.now()! + 500;
  w.send({ playing: true, at });
  await w.advance(2000);
  near(w.player.of('play')[0].at + SERVER, at + 200, 1);
});

// ---- reports

test('drift: behind is positive; unknown without a timeline, a clock or a loaded film', async () => {
  const none = setup();
  assert.equal(none.controller.drift(), null);
  const w = await playing();
  w.driftTo(0.02);
  near(w.controller.drift()!, 0.02, 1e-9);
  w.driftTo(-0.02);
  near(w.controller.drift()!, -0.02, 1e-9);
  w.player.isLoaded = false;
  assert.equal(w.controller.drift(), null);
});

test('report: the active rev, and a change of it is reported at once', async () => {
  const w = await playing();
  const rev = w.queue.latest()!.rev;
  w.send({ playing: false, position: w.target() + 0.5, at: w.now()! + 500 });
  assert.equal(w.controller.report().rev, rev);
  const { changes } = w;
  await w.advance(499);
  assert.equal(w.changes, changes);
  await w.advance(1);
  assert.equal(w.changes, changes + 1);
  assert.equal(w.controller.report().rev, rev + 1);
  w.offset = null;
  assert.equal(w.controller.report().rev, rev + 1);
});

test('report: values of the player, the position rounded', async () => {
  const w = setup({ position: 12.34567 });
  w.send({ position: 12.34567 });
  assert.deepEqual(w.controller.report(), {
    rev: 1, mediaId: 7, position: 12.346, buffered: 30, stalled: false, loaded: true, blocked: false, ended: false, cannotPlay: false,
  });
});

test('report changes: loaded, stalled, ended, cannotPlay and blocked, once each, and nothing else', async () => {
  const w = await playing();
  const expectOne = (what: string, change: () => void) => {
    const before = w.changes;
    change();
    w.player.emit();
    w.player.emit();
    assert.equal(w.changes, before + 1, what);
  };
  expectOne('stalled', () => { w.player.forceStalled = true; });
  expectOne('not stalled', () => { w.player.forceStalled = false; });
  expectOne('unloaded', () => { w.player.isLoaded = false; });
  expectOne('loaded', () => { w.player.isLoaded = true; });
  expectOne('unloaded again', () => { w.player.isLoaded = false; });
  expectOne('broken', () => { w.player.broken = true; });
  const before = w.changes;
  for (let i = 0; i < 8; i++) { await w.advance(CHECK); w.controller.check(); }
  assert.equal(w.changes, before);
  const off = setup();
  const unsubscribe = off.controller.onReportChange(() => { throw new Error('gone'); });
  unsubscribe();
  off.send({});
});

test('a gathered member is within 0.15 s and says so the moment it lands', async () => {
  const w = await playing({ seekCost: 730, checks: true, canChangeRate: false });
  const heard: { at: number; ready: boolean }[] = [];
  w.controller.onReportChange(() => {
    const t = w.queue.active(w.now()!)!;
    const r = w.controller.report();
    heard.push({
      at: w.clock.time,
      ready: r.rev === t.rev && r.mediaId === t.mediaId && r.loaded && !r.stalled && r.buffered >= READY_BUFFER
        && !w.player.seeking() && Math.abs(r.position - t.position) <= READY_TOLERANCE,
    });
  });
  const at = w.clock.time + 200;
  w.send({ playing: false, gathering: true, position: 3000, at: at + SERVER });
  await w.advance(3000);
  assert.deepEqual(heard.map((h) => [h.at, h.ready]), [[at, false], [at + 730, true]]);
});

test('a gathered member that only lacks buffer says so when it has it', async () => {
  const w = setup({ position: 0, fill: 2, seekCost: 100, checks: true });
  w.send({ position: 1000, gathering: true });
  let readyAt = 0;
  w.controller.onReportChange(() => {
    const r = w.controller.report();
    if (!readyAt && r.buffered >= READY_BUFFER && !r.stalled) readyAt = w.clock.time;
  });
  await w.advance(3000);
  assert.ok(readyAt >= 1000 && readyAt <= 1250, String(readyAt));
});

// ---- stop

test('stop: pauses, rate 1, no timers, no subscription, and nothing after it', async () => {
  const w = await playing();
  for (let i = 0; i < 3; i++) await w.checkAt(0.2);
  w.send({ playing: false, position: 900, at: w.now()! + 900 });
  w.player.clear();
  w.controller.stop();
  w.controller.stop();
  assert.deepEqual(w.player.of('pause').length, 1);
  assert.equal(w.player.rate, 1);
  assert.equal(w.clock.count, 0);
  assert.equal(w.player.subscribers, 0);
  w.player.clear();
  const { changes } = w;
  w.controller.check();
  w.controller.wake();
  w.controller.unblock();
  await w.advance(3000);
  assert.equal(w.player.calls.length, 0);
  assert.equal(w.changes, changes);
});

test('stop during a refused play: no retry, no block, no timer', async () => {
  for (const name of ['NotAllowedError', 'AbortError']) {
    const w = setup();
    w.player.rejectWith = name;
    w.send({ playing: true });
    w.controller.stop();
    await w.advance(3000);
    assert.equal(w.player.of('play').length, 1);
    assert.equal(w.controller.blocked(), false);
    assert.equal(w.clock.count, 0);
  }
});

test('a player that reports changes from within a call, or throws, does no harm', async () => {
  const w = await playing({ checks: true });
  const seek = w.player.seek.bind(w.player);
  w.player.seek = (to) => { w.player.emit(); seek(to); w.player.emit(); };
  w.send({ position: 900 });
  assert.equal(w.seeks().length, 1);
  w.player.seek = () => { throw new Error('not now'); };
  w.send({ playing: false, position: 1800, at: w.now()! + 5000 });
  assert.equal(w.clock.count > 1, true);
  assert.throws(() => w.send({ playing: false, position: 1800, at: w.now()! }));
  w.player.seek = seek;
  w.send({ playing: false, position: 2000, at: w.now()! + 300 });
  await w.advance(1000);
  near(w.player.position(), 2000, 0.001);
});

// ---- 30 minutes

async function simulate(seed: number, o: FakePlayerOptions) {
  const r = random(seed);
  const w = setup({ position: 0, seekCost: 300, playLatency: 80, checks: true, phase: r() * 250, jitter: () => r() * 20, ...o });
  w.send({ playing: true, position: 0, at: SERVER + 500 });
  let settledFrom = 5500;
  const errors: number[] = [];
  let nextStall = 60_000 + r() * 60_000;
  while (w.clock.time < 30 * 60_000) {
    await w.advance(50);
    if (w.clock.time >= nextStall) {
      w.player.stallFor(1000);
      settledFrom = w.clock.time + 1000 + 5000;
      nextStall += 120_000;
    }
    if (w.clock.time >= settledFrom) errors.push(Math.abs(w.error()));
  }
  assert.ok(errors.length > 25_000);
  errors.sort((a, b) => a - b);
  const result = { worst: errors[errors.length - 1], p95: errors[Math.floor(errors.length * 0.95)], seeks: w.seeks().length, rates: w.rates().length };
  if (process.env.SHOW) console.log(seed, result);
  return { ...result, calls: JSON.stringify(w.player.calls) };
}

test('30 minutes on a PC: within 0.1 s from 5 s after each stall, under 1 seek a minute', async () => {
  for (const [seed, speedError] of [[1, 0.002], [2, -0.002]]) {
    const { worst, seeks } = await simulate(seed, { speedError });
    assert.ok(worst <= 0.1, `worst ${worst}`);
    assert.ok(seeks < 30, `${seeks} seeks`);
  }
});

// A slow TV has only jumps. Its first is made without knowing the cost, and the next may follow only 5 s later.
test('30 minutes on a TV: within 0.3 s for 95% of it', async () => {
  for (const [seed, speedError] of [[3, 0.002], [4, -0.002]]) {
    const { worst, p95, seeks } = await simulate(seed, { speedError, canChangeRate: false });
    assert.ok(p95 <= 0.2 && worst <= 0.35, `worst ${worst}, p95 ${p95}`);
    assert.ok(seeks < 45, `${seeks} seeks`);
  }
});

test('the simulation gives the same for the same seed', async () => {
  const [a, b] = [await simulate(5, { speedError: 0.002 }), await simulate(5, { speedError: 0.002 })];
  assert.equal(a.calls, b.calls);
});

// ---- with the real room

test('three players, a TV among them, follow a real room through start, seek, pause, play and a stall', async () => {
  const clock = new FakeClock();
  const r = random(9);
  const now = () => SERVER + clock.time;
  let tokens = 0;
  const inbox = new Map<string, (t: Timeline) => void>();
  const room = new PartyRoom('ABCD', 7, 0, {
    now, randomToken: () => `t${++tokens}`, durationOf: () => 7200,
    emit: (to, event, data) => {
      if (event !== 'timeline') return;
      for (const [id, deliver] of inbox) {
        if (to === 'all' || to === id) clock.timers.set(() => deliver(data as Timeline), 10 + Math.floor(r() * 30));
      }
    },
  });
  const members = [{ seekCost: 120 }, { seekCost: 350, playLatency: 60 }, { seekCost: 700, canChangeRate: false }].map((o, i) => {
    const m = setup({ clock, checks: true, phase: Math.floor(r() * 250), ...o });
    const { memberId } = room.addMember(`M${i}`, `s${i}`, true);
    const say = () => {
      const report = { ...m.controller.report(), hidden: false, rtt: 40 };
      clock.timers.set(() => room.report(memberId, report), 20);
    };
    inbox.set(memberId, (t) => { m.queue.accept(t); m.controller.wake(); });
    for (const t of room.snapshot(memberId).timelines) inbox.get(memberId)!(t);
    m.controller.onReportChange(say);
    clock.every(() => 1000, say);
    say();
    return { ...m, id: memberId };
  });
  clock.every(() => 250, () => room.tick());
  const host = members[0].id;
  let n = 0;
  const latest = () => room.snapshot(host).timelines.at(-1)!;
  const errors = () => members.map((m) => positionAt(latest(), now()) - m.player.position());
  /** ms until everyone plays (or has stopped) as asked. */
  const until = async (ok: () => boolean, limit: number) => {
    const from = clock.time;
    while (!ok()) {
      await clock.advance(10);
      assert.ok(clock.time - from <= limit, `not within ${limit} ms: ${errors()}`);
    }
  };
  const allPlay = () => !latest().gathering && latest().playing && now() >= latest().at && members.every((m) => !m.player.paused() && !m.player.seeking());

  await clock.advance(500);
  room.start(host);
  await until(allPlay, 2000);
  await clock.advance(6000);
  for (const e of errors()) assert.ok(Math.abs(e) < 0.15, `start ${errors()}`);

  for (const to of [3000, 50, 5000]) {
    room.command(host, `c${++n}`, { type: 'seek', to });
    await clock.advance(300);
    await until(allPlay, 2000);
    await clock.advance(6000);
    for (const e of errors()) assert.ok(Math.abs(e) < 0.15, `seek ${errors()}`);
  }

  room.command(host, `c${++n}`, { type: 'pause' });
  await until(() => members.every((m) => m.player.paused()), 300);
  await clock.advance(2000);
  for (const e of errors()) assert.ok(Math.abs(e) <= 0.05, `pause ${errors()}`);
  for (const m of members) m.player.clear();
  room.command(host, `c${++n}`, { type: 'play' });
  await until(allPlay, 500);
  await clock.advance(3000);
  for (const m of members) assert.deepEqual(m.player.of('seek'), []);

  members[1].player.stallFor(1800);
  await clock.advance(1500);
  assert.equal(latest().gathering, true);
  await until(allPlay, 3000);
  await clock.advance(6000);
  for (const e of errors()) assert.ok(Math.abs(e) < 0.15, `stall ${errors()}`);
  assert.ok(room.snapshot(host).members.every((m) => m.status === 'insync'));
});
