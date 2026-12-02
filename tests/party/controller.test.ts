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
/** Placed into a running timeline, a player waits ahead at least this long (ms). */
const LEAD_FLOOR = 600;
/** How far ahead (s) it is placed, knowing these costs (ms). */
const leadFor = (seek: number, start = 0) => Math.max(LEAD_FLOOR, seek * 1.5 + start + 200) / 1000;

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
    /** Time passes with a check every 250 ms. */
    async checked(ms: number, every = CHECK) {
      for (let t = 0; t < ms; t += every) { await clock.advance(every); w.controller.check(); }
    },
    error: () => w.target() - player.position(),
  };
  w.controller = new SyncController({
    adapter: player, queue, serverNow: () => w.now(), mustPause: () => w.mustPause, delayMs: () => w.delay,
    timers: clock.timers, mono: () => clock.time,
  });
  w.controller.onReportChange(() => { w.changes++; });
  if (o.checks ?? false) {
    clock.later(o.phase ?? 0, () => {
      w.controller.check();
      clock.every(() => CHECK + (o.jitter?.() ?? 0), () => w.controller.check());
    });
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
  w.player.clear();
  w.controller.check();
  assert.deepEqual(w.player.calls.map((c) => c.type), ['seek'], 'ahead, as it is placed into a running timeline');
  await w.advance(LEAD_FLOOR);
  assert.deepEqual(w.player.calls.map((c) => c.type), ['seek', 'play']);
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
  assert.deepEqual(w.player.calls.map((c) => c.type), ['seek']);
  await w.advance(LEAD_FLOOR);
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
    near(w.player.rate, 1 + 0.05 * sign, 1e-6);
    await w.checkAt(0.06 * sign);
    near(w.player.rate, 1 + 0.03 * sign, 1e-6);
    await w.checkAt(0.04 * sign);
    near(w.player.rate, 1 + 0.02 * sign, 1e-6);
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
  for (const d of [0.6, 0.6, 0.01, 0.6, 0.6, -0.6, -0.6, 0.01]) await w.checkAt(d);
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

test('PC: 0.6 jumps on the third check, either way; 0.3 and 0.5 do not', async () => {
  for (const d of [0.6, -0.6]) {
    const w = await playing();
    for (let i = 0; i < 2; i++) await w.checkAt(d);
    assert.equal(w.player.calls.length, 0);
    await w.checkAt(d);
    assert.equal(w.seeks().length, 1);
    await w.advance(LEAD_FLOOR);
    near(w.error(), 0, 0.001);
    assert.equal(w.player.rate, 1);
  }
  for (const d of [0.3, -0.3, 0.4999, -0.4999]) {
    const w = await playing();
    for (let i = 0; i < 2; i++) await w.checkAt(d);
    assert.equal(w.player.calls.length, 0);
    for (let i = 0; i < 30; i++) await w.checkAt(d);
    assert.deepEqual(w.seeks(), []);
    near(w.player.rate, 1 + 0.05 * Math.sign(d), 1e-9);
  }
});

test('PC: a jump ends a rate correction', async () => {
  const w = await playing();
  for (let i = 0; i < 3; i++) await w.checkAt(0.2);
  for (let i = 0; i < 3; i++) await w.checkAt(0.6);
  assert.equal(w.seeks().length, 1);
  assert.equal(w.player.rate, 1);
});

test('PC: while a jump has to wait it is steered up to 1 s, which neither delays nor counts as a jump', async () => {
  for (const d of [0.8, -0.8]) {
    const w = await playing();
    for (let i = 0; i < 240; i++) await w.checkAt(d);
    const at = w.player.of('seek').map((c) => c.at);
    assert.deepEqual(at.slice(1, 5).map((t, i) => t - at[i]), [2000, 4000, 8000, 16_000]);
    const steered = w.player.of('rate').filter((c) => c.value === 1 + 0.05 * Math.sign(d)).map((c) => c.at);
    for (let i = 0; i < 4; i++) assert.ok(steered.some((t) => t > at[i] && t < at[i + 1]), `steered between jumps ${i}`);
    near(w.player.rate, 1 + 0.05 * Math.sign(d), 1e-9, 'between jumps, at the end too');
    const [first] = w.player.of('rate');
    assert.equal(first.at - at[0], LEAD_FLOOR + 650, 'the third check after it plays again');
  }
  const w = await playing();
  for (let i = 0; i < 3; i++) await w.checkAt(0.8);
  for (let i = 0; i < 5; i++) await w.checkAt(0.8); // the wait ahead, then three checks
  assert.equal(w.player.rate, 1.05);
  await w.checkAt(1.1);
  assert.equal(w.player.rate, 1, 'too far to steer');
  const far = await playing();
  for (let i = 0; i < 60; i++) await far.checkAt(1.1);
  assert.deepEqual(far.rates(), []);
  const ahead = await playing({ canChangeRate: false });
  for (let i = 0; i < 100; i++) await ahead.checkAt(0.8);
  assert.deepEqual(ahead.rates(), [], 'a TV has no rate');
});

test('PC: never steered while stalled, also when the steering had begun', async () => {
  for (const d of [0.3, 0.8]) {
    for (const buffered of [true, false]) {
      const w = await playing();
      for (let i = 0; i < 10; i++) await w.checkAt(d); // a jump first if it is far, which waits ahead, then rate
      assert.equal(w.player.rate, 1.05);
      w.player.forceStalled = true;
      w.player.forceBuffered = buffered;
      for (let i = 0; i < 3; i++) { await w.checkAt(d); assert.equal(w.player.rate, 1, `${d}`); }
      w.player.forceStalled = false;
      for (let i = 0; i < 6; i++) await w.checkAt(d); // a jump that had waited for the data goes first
      assert.equal(w.player.rate, 1.05);
    }
  }
});

test('PC: what a jump leaves within 0.5 s is finished by rate, with no second jump', async () => {
  for (const seekError of [0.45, 0.3, -0.3, -0.45]) {
    const w = await playing({ checks: true });
    w.player.seekError = seekError;
    w.driftTo(2);
    await w.advance(14_000);
    assert.equal(w.seeks().length, 1, `${seekError}`);
    near(w.error(), 0, 0.05, `${seekError}`);
    assert.equal(w.player.rate, 1);
  }
});

test('PC: long steering with uneven checks ends once, within 0.05 s, and never goes past that', async () => {
  for (let seed = 1; seed <= 20; seed++) {
    for (const d of [0.49, 0.3, -0.3, -0.49, 0.95, -0.95]) for (const late of [400, 900]) { // up to 250 and 1000 ms between checks
      const next = random(seed);
      const w = await playing({ checks: true, phase: seed * 11, jitter: () => Math.round(next() * late - 150) });
      if (Math.abs(d) > 0.5) { // the next may follow after 16 s
        while (w.seeks().length < 5) { w.driftTo(5); await w.advance(50); }
        await w.advance(LEAD_FLOOR + 50);
      }
      w.driftTo(d);
      w.player.clear();
      let worst = -Infinity;
      for (let t = 0; t < 26_000; t += 50) {
        await w.advance(50);
        worst = Math.max(worst, -w.error() * Math.sign(d));
      }
      assert.ok(worst <= 0.05, `seed ${seed}, ${d}: ${worst} past it`);
      assert.deepEqual(w.seeks(), [], `seed ${seed}, ${d}`);
      near(w.error(), 0, 0.05, `seed ${seed}, ${d}`);
      assert.equal(w.player.rate, 1);
      assert.deepEqual([...new Set(w.rates().filter((r) => r !== 1).map((r) => Math.sign(r - 1)))], [Math.sign(d)], 'one way only');
    }
  }
});

test('PC: 0.45 s is within 0.1 s after 7.3 s: full speed down to 0.1 s', async () => {
  for (const d of [0.45, -0.45]) {
    const w = await playing({ checks: true });
    w.driftTo(d);
    await w.advance(8000);
    assert.ok(Math.abs(w.error()) <= 0.1, `${w.error()}`);
    assert.deepEqual(w.seeks(), []);
  }
});

/** A film just opened, behind: what its first seek costs, and the others. */
const opened = async (cold: number, warm: number, o: SetupOptions = {}) => {
  let n = 0;
  const w = setup({ checks: true, loaded: false, seekCost: () => (n++ ? warm : cold), playLatency: 50, ...o });
  w.send({ playing: true, intent: true, position: 1000 });
  await w.advance(500);
  w.player.load();
  return w;
};

test('the first seek after a load says nothing about the next: what it costs to open a film is not what a jump costs', async () => {
  const w = await opened(500, 100);
  await w.advance(6000);
  assert.equal(w.seeks().length, 1, 'placed ahead');
  near(w.error(), 0, 0.06);
  w.driftTo(0.8);
  await w.advance(1000);
  const [, jump] = w.player.of('seek');
  near(jump.value! - positionAt(w.queue.latest()!, SERVER + jump.at), leadFor(0, 50), 0.001, 'nothing known of warm seeks: the floor, not 500 x 1.5');
  await w.advance(1000);
  near(w.error(), 0, 0.001);
});

test('what warm seeks cost is learned as ever, and cold ones know the cold ones', async () => {
  const w = await opened(500, 300);
  await w.advance(8000);
  w.send({ playing: true, intent: true, position: 3000 });
  await w.advance(8000);
  w.send({ playing: true, intent: true, position: 4000 });
  near(w.seeks().at(-1)!, 4000 + leadFor(300, 50), 0.001); // what the warm seek cost
  await w.advance(8000);
  Object.assign(w.player, { failed: () => true });
  w.player.unload();
  await w.advance(3000);
  Object.assign(w.player, { failed: () => false });
  w.player.load();
  await w.advance(20);
  const back = w.player.of('seek').at(-1)!;
  near(back.value! - positionAt(w.queue.latest()!, SERVER + back.at), leadFor(500, 50), 0.001, 'a lost film found again is opened anew');
});

test('a film that plays, whoever started it, has been opened: its next seek teaches what jumps cost', async () => {
  const w = setup({ position: 100, checks: true, playLatency: 0 });
  w.player.playByUser();
  w.send({ playing: true, intent: true, position: 100 });
  await w.advance(2000);
  assert.deepEqual(w.player.of('play'), []);
  w.player.seekCost = 400;
  w.send({ playing: true, position: 1000 });
  await w.advance(3000);
  w.send({ playing: true, position: 2000 });
  near(w.seeks().at(-1)!, 2000 + leadFor(400), 0.001);
});

test('a lost film found again, or another title, teaches warm seeks nothing', async () => {
  for (const how of ['lost', 'title'] as const) {
    let cost = 300;
    const w = await playing({ checks: true, seekCost: () => cost, playLatency: 50 });
    for (let i = 1; i <= 2; i++) { w.send({ playing: true, position: 1000 * i }); await w.advance(3000); }
    cost = 900;
    for (let i = 0; i < 5; i++) {
      if (how === 'lost') {
        Object.assign(w.player, { failed: () => true });
        w.player.unload();
        await w.advance(1000);
        Object.assign(w.player, { failed: () => false });
      } else {
        w.player.id++;
        w.player.unload();
        w.send({ mediaId: w.player.id, playing: true, position: 500 });
        await w.advance(500);
      }
      w.player.load();
      await w.advance(20);
      if (i === 0 && how === 'lost') {
        const { at, value } = w.player.of('seek').at(-1)!;
        near(value! - positionAt(w.queue.latest()!, SERVER + at), leadFor(300, 50), 0.001, 'the first one expects at least what a warm one costs');
      }
      await w.advance(1080); // landed, and no time for a jump
    }
    w.send({ playing: true, position: 5000 });
    near(w.seeks().at(-1)! - 5000, leadFor(300, 50), 0.001, how);
  }
});

test('PC: steering teaches nothing about what seeking and starting cost', async () => {
  const aim = async (steer: boolean) => {
    const w = await playing({ checks: true, seekCost: 300, playLatency: 100 });
    for (let i = 1; i <= 5; i++) {
      w.send({ playing: true, position: 1000 * i });
      await w.advance(steer ? 900 : 6000);
      if (steer) { w.driftTo(i % 2 ? 0.45 : -0.45); await w.advance(5100); }
    }
    w.send({ playing: true, position: 9000 });
    return w.seeks().at(-1)!;
  };
  near(await aim(true), await aim(false), 0.001);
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
      await w.advance(1); // what the pause caused has been heard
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
  near(w.seeks()[1], 2000 + leadFor(400), 0.001);
  await w.advance(100);
  w.send({ position: w.target(), duration: 7100 });
  assert.equal(w.seeks().length, 2);
  await w.advance(1000);
  near(w.error(), 0, 0.001);
});

test('a newer rev supersedes a hold', async () => {
  for (const isPlay of [true, false]) {
    const w = await playing({ canChangeRate: false });
    for (let i = 0; i < 3; i++) await w.checkAt(-0.9);
    await w.advance(100);
    w.player.clear();
    w.send({ playing: isPlay, position: 3000 });
    assert.deepEqual(w.player.calls.map((c) => c.type), ['seek'], 'playing: ahead, and played at its moment');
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

test('paused: corrected when over 0.05 off, up to 3 times while over 0.15 off, then left alone', async () => {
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
  assert.deepEqual(w.seeks(), [12, 12, 12]);
  w.send({ position: 12 }); // a new rev may correct again
  await w.advance(5000);
  assert.equal(w.seeks().length, 6);
  w.player.seekError = 0.1; // close enough to be ready
  w.send({ position: 20 });
  await w.advance(5000);
  assert.equal(w.seeks().length, 7);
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
  near(w.seeks()[1], 3000 + leadFor(0), 0.001);

  const b = await playing();
  for (let i = 0; i < 3; i++) await b.checkAt(2);
  assert.equal(b.seeks().length, 1);
  b.send({ position: 2000 });
  b.send({ position: 2600 });
  assert.equal(b.seeks().length, 3);
});

test('a new rev does not let the next drift correction skip its checks', async () => {
  const w = await playing();
  for (let i = 0; i < 2; i++) await w.checkAt(0.6);
  w.driftTo(0.2);
  w.send({ position: w.target(), duration: 7000 });
  await w.checkAt(0.6);
  await w.checkAt(0.6);
  assert.deepEqual(w.seeks(), []);
  await w.checkAt(0.6);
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
    await w.advance(LEAD_FLOOR);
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
    for (const seekKeepsData of [true, false]) {
      const w = await playing({ canChangeRate, checks: true, seekCost: 6000, seekKeepsData });
      w.send({ position: 3000 });
      await w.advance(5900);
      assert.equal(w.seeks().length, 2, 'ahead, and once more further');
      assert.deepEqual(w.rates(), []);
      assert.equal(w.player.of('pause').length, 1, 'only to wait ahead');
    }
  }
});

// ---- costs

test('seek cost: median of the last 5, at most 8 s each, only for seeks while the timeline plays', async () => {
  const w = setup({ position: 0, checks: true });
  const seekFor = async (cost: number, to: number) => {
    w.player.seekCost = cost;
    w.send({ position: to });
    await w.advance(cost + 1);
  };
  await seekFor(1, 3900); // the first after a load is another matter
  for (const [i, cost] of [7000, 7000, 400, 100, 6000, 300, 5000].entries()) await seekFor(cost, 4000 + i * 100);
  assert.deepEqual(w.seeks(), [3900, 4000, 4100, 4200, 4300, 4400, 4500, 4600]);
  w.send({ playing: true, position: 5000 });
  near(w.seeks().at(-1)!, 5000 + leadFor(400, 85), 0.001); // never started: the guess

  const even = setup({ position: 0, checks: true });
  even.send({ position: 50 });
  await even.advance(400);
  even.player.seekCost = 300;
  even.send({ position: 100 });
  await even.advance(400);
  even.player.seekCost = 7000;
  even.send({ position: 200 });
  await even.advance(7100);
  even.send({ playing: true, position: 5000 });
  near(even.seeks().at(-1)!, 5000 + leadFor(300, 85), 0.001);
});

test('one 8 s seek does not spoil the next ones', async () => {
  const w = setup({ position: 0, seekCost: 300, checks: true });
  w.send({ playing: true });
  for (let i = 0; i < 4; i++) { await w.advance(4000); w.send({ position: 500 + i * 100 }); }
  await w.advance(4000);
  w.player.seekCost = 7900;
  w.send({ position: 2000 });
  w.player.seekCost = 300;
  await w.advance(7900 + 3000);
  const from = w.clock.time;
  while (w.clock.time < from + 30_000) {
    await w.advance(250);
    assert.ok(Math.abs(w.error()) < 0.1, `${w.error()}`);
  }
});

test('not learned from: a seek begun while stalled, across a gap over 2 s, or landing elsewhere', async () => {
  const bad: ((w: ReturnType<typeof setup>) => Promise<void>)[] = [
    async (w) => { w.player.forceStalled = true; w.send({ position: 1000 }); w.player.forceStalled = false; await w.checked(1500); },
    async (w) => { w.player.seekCost = 2200; w.send({ position: 1000 }); await w.advance(2300); },
    async (w) => { w.player.seekError = 2; w.send({ position: 1000 }); await w.checked(5000); w.player.seekError = 0; },
  ];
  for (const [i, spoil] of bad.entries()) {
    const w = setup({ position: 0, seekCost: 1000 });
    w.send({});
    await spoil(w);
    w.send({ playing: true, position: 3000 });
    near(w.seeks().at(-1)!, 3000 + leadFor(0), 0.001, `case ${i}`);
  }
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
  w.send({ position: 4000 });
  w.player.seek = seek;
  w.controller.check(); // tries again
  near(w.seeks()[2], 4000 + leadFor(500), 0.001);
  await w.advance(1000);
});

test('seek cost is learned also when its end is seen late, and not from superseded seeks', async () => {
  const w = await playing({ seekCost: 1500 }); // slower than both waits ahead: it plays on while it seeks
  w.player.emit = () => {};
  w.send({ position: 1000 });
  await w.advance(LEAD_FLOOR);
  await w.advance(2 * LEAD_FLOOR);
  assert.deepEqual(w.player.of('seek', 'play').map((c) => c.type), ['seek', 'seek', 'play']);
  await w.advance(2100 - 3 * LEAD_FLOOR + 250); // it has played 250 ms by now
  w.controller.check();
  w.send({ position: 3000 });
  near(w.seeks().at(-1)!, 3000 + leadFor(1500), 0.005);
});

/** A player as Chrome is: going on from a pause costs nothing, starting after a seek 100 ms, which its position shows only later. */
function likeChrome(w: ReturnType<typeof setup>) {
  const { play, seek, position } = w.player;
  let isFresh = true;
  let from: { at: number; position: number } | null = null;
  w.player.play = () => {
    w.player.playLatency = isFresh ? 100 : 0;
    if (w.player.paused()) from = { at: w.clock.time, position: position.call(w.player) };
    isFresh = false;
    return play.call(w.player);
  };
  w.player.seek = (to) => { isFresh = true; from = null; seek.call(w.player, to); };
  w.player.position = () => {
    const p = position.call(w.player);
    const since = from ? w.clock.time - from.at : Infinity;
    return since > 0 && since < 120 && !w.player.paused() ? from!.position + since / 1000 : p;
  };
  return w;
}

test('what starting costs is seen once it has settled, and a start after a seek costs something else than one from a pause', async () => {
  const w = likeChrome(setup({ position: 0, seekCost: 60, checks: true, eventDelay: 5 }));
  let position = 10;
  const start = async () => {
    const before = w.error(); // a pause may be a little off
    w.send({ playing: true, position, at: w.now()! + 400 });
    await w.advance(400 + 500);
    const error = w.error() - before;
    await w.advance(3000);
    position = w.target() + 0.2;
    w.send({ playing: false, position, at: w.now()! + 200 });
    await w.advance(1500);
    return error;
  };
  const errors: number[] = [];
  for (const how of ['seek', 'go on', 'go on', 'seek', 'seek', 'go on', 'go on', 'go on', 'go on', 'seek', 'go on']) {
    if (how === 'seek') {
      position += 50;
      w.send({ playing: false, position });
      await w.advance(1000);
    }
    errors.push(await start());
  }
  near(errors[0], 0.1, 0.02, 'nothing known');
  for (const [i, e] of errors.slice(1).entries()) near(e, 0, 0.02, `start ${i + 2}`);
});

/** Going on after a seek takes `resume` ms of standing still, starting after one `fresh`, going on from a pause nothing. */
function withResume(w: ReturnType<typeof setup>, fresh: number, resume = fresh) {
  const play = w.player.play.bind(w.player);
  const seek = w.player.seek.bind(w.player);
  const inside = w.player as unknown as { startAt: number; seekDone: number; isPaused: boolean };
  let isFresh = true;
  w.player.play = () => {
    w.player.playLatency = isFresh ? fresh : 0;
    isFresh = false;
    return play();
  };
  w.player.seek = (to) => {
    seek(to);
    isFresh = inside.isPaused;
    if (!inside.isPaused) inside.startAt = inside.seekDone + resume;
  };
  return w;
}
async function roomSeek(w: ReturnType<typeof setup>, position: number) {
  w.send({ playing: false, position });
  await w.advance(1500);
  w.send({ playing: true, position, at: w.now()! + 400 });
  await w.advance(6000);
}

test('I2: a seek, going on after it and starting after it are learned apart', async () => {
  const a = withResume(setup({ position: 0, seekCost: 100, checks: true, eventDelay: 5 }), 100);
  for (let i = 1; i <= 6; i++) await roomSeek(a, i * 100);
  a.send({ playing: true, position: 2000 });
  await a.advance(900);
  near(a.error(), 0, 0.02, 'the first seek while playing, after those of a room');

  const b = withResume(setup({ position: 0, seekCost: 100, checks: true, eventDelay: 5 }), 100);
  await roomSeek(b, 100);
  for (let i = 1; i <= 6; i++) { b.send({ playing: true, position: i * 300 }); await b.advance(6000); }
  near(b.error(), 0, 0.02);
  b.send({ playing: false, position: 50 });
  await b.advance(2000);
  b.send({ playing: true, position: 3000 });
  await b.advance(900);
  near(b.error(), 0, 0.02, 'from a pause, after seeks while playing');

  const c = withResume(setup({ position: 0, seekCost: 100, checks: true, eventDelay: 5 }), 60, 250); // not the same
  for (let i = 1; i <= 3; i++) await roomSeek(c, i * 100);
  for (let i = 1; i <= 3; i++) { c.send({ playing: true, position: i * 300 }); await c.advance(6000); }
  c.send({ playing: true, position: 3000 });
  await c.advance(900);
  near(c.error(), 0, 0.02);
  c.send({ playing: false, position: 50 });
  await c.advance(2000);
  c.send({ playing: true, position: 3000 });
  await c.advance(900);
  near(c.error(), 0, 0.02);
});

test('I4: what comes after a seek is learned from its first movement, however long that takes', async () => {
  for (const canChangeRate of [true, false]) {
    for (const resume of [450, 700, 1500]) {
      const w = withResume(setup({ position: 0, seekCost: 300, checks: true, eventDelay: 5, canChangeRate }), 300, resume);
      await roomSeek(w, 100);
      for (let i = 1; i <= 2; i++) { w.send({ playing: true, position: i * 300 }); await w.advance(12_000); }
      w.player.clear();
      w.send({ playing: true, position: 3000 });
      await w.advance(60_000);
      assert.equal(w.seeks().length, 1, `${resume} ${canChangeRate}`);
      near(w.error(), 0, 0.05);
    }
  }
});

test('I1: a seek under way that loads is not made again; one that stopped loading is', async () => {
  for (const isPlaying of [true, false]) {
    const w = await playing();
    let loaded = 5;
    Object.assign(w.player, { progress: () => loaded });
    w.player.seekCost = 1e9;
    w.send({ playing: isPlaying, position: 2000 });
    for (let i = 0; i < 30; i++) { // any change, also when old data goes
      loaded += i % 2 ? 1.2 : -3;
      await w.checked(1000);
    }
    const ahead = isPlaying ? 1 : 0; // playing: nothing loaded by its moment, so aimed once more ahead
    assert.equal(w.seeks().length, 1 + ahead);
    assert.equal(w.controller.report().buffered, 0);
    await w.checked(8500);
    assert.equal(w.seeks().length, 2 + ahead);
  }
});

test('what is corrected by rate, sought by someone else, or loading again teaches nothing wrong', async () => {
  // Corrected while it settles.
  const w = withResume(setup({ position: 10 }), 120);
  w.send({ playing: true, position: 10 });
  await w.advance(130);
  w.controller.check();
  for (let i = 0; i < 4; i++) { await w.advance(60); w.driftTo(0.2); w.controller.check(); }
  assert.ok(w.player.rate > 1);
  await w.advance(400);
  w.controller.check();
  w.send({ playing: false, position: 500 });
  await w.advance(100);
  w.player.clear();
  w.send({ playing: true, position: 500, at: w.now()! + 600 });
  await w.advance(590);
  assert.deepEqual(w.player.of('play'), [], 'rate');

  // Far ahead at the first look: someone else's seek, not 0 ms.
  const s = withResume(setup({ position: 10 }), 120);
  s.send({ playing: true, position: 10 });
  for (let i = 0; i < 2; i++) { // once would be the whole of what is known
    await s.advance(50);
    s.player.place(40);
    await s.advance(150);
    s.controller.check();
    await s.advance(1000);
    s.controller.check();
    s.send({ playing: false, position: 500 + i });
    await s.advance(300);
    s.send({ playing: true, position: 500 + i });
  }
  await s.advance(1000);
  s.controller.check();
  s.send({ playing: false, position: 800 });
  await s.advance(300);
  s.player.clear();
  s.send({ playing: true, position: 800, at: s.now()! + 600 });
  await s.advance(610);
  near(s.player.of('play')[0].at, s.clock.time - 10 - 120, 10, 'sought');

  // The same film again: starting costs what it does after a seek.
  const l = withResume(setup({ position: 10, checks: true }), 120);
  for (let i = 1; i <= 3; i++) await roomSeek(l, i * 100);
  l.send({ playing: false, position: 700 });
  await l.advance(1500);
  l.send({ playing: true, position: 700 });
  await l.advance(6000);
  l.send({ playing: false, position: l.target() });
  await l.advance(500);
  const at = l.player.position();
  l.player.unload();
  await l.advance(300);
  l.player.place(at);
  l.player.load();
  await l.advance(300);
  l.player.clear();
  l.send({ playing: true, position: at, at: l.now()! + 600 });
  await l.advance(610);
  near(l.player.of('play')[0].at, l.clock.time - 10 - 120, 10, 'loaded again');
});

test('a seek while playing is aimed by when the picture ran again, not by when it was there', async () => {
  const w = await playing({ seekCost: 2000 }); // too slow to wait ahead for: it seeks while it plays, as before
  w.send({ playing: false, position: 500 });
  await w.advance(2100);
  w.send({ playing: true, position: 500 });
  await w.advance(1000);
  const { position } = w.player;
  let at = -Infinity;
  const seek = w.player.seek.bind(w.player);
  w.player.seek = (to) => { at = w.clock.time; seek(to); };
  // Its position is 90 ms ahead of what it shows for a moment after a seek, then falls back.
  w.player.position = () => position.call(w.player) + (w.clock.time - at >= 2000 && w.clock.time - at < 2120 ? 0.09 : 0);
  w.send({ position: 1000 });
  await w.advance(2060);
  w.controller.check();
  await w.advance(500);
  w.controller.check();
  w.send({ position: 2000 });
  near(w.seeks().at(-1)!, 2002, 0.01);
});

test('nothing is learned from a start that did not go on as it began', async () => {
  for (const spoil of [
    async (w: Awaited<ReturnType<typeof setup>>) => { w.send({ playing: false, position: w.player.position() }); await w.advance(100); },
    async (w: Awaited<ReturnType<typeof setup>>) => { w.player.stallFor(200); w.controller.check(); await w.advance(250); },
    async (w: Awaited<ReturnType<typeof setup>>) => { w.player.seekCost = 100; w.player.seek(9.8); w.controller.check(); await w.advance(120); },
    async (w: Awaited<ReturnType<typeof setup>>) => { w.player.place(w.player.position() - 0.1); await w.advance(2100); }, // not looked at
  ]) {
    const w = setup({ position: 10, playLatency: 150 });
    w.send({ playing: true, position: 10 });
    await w.advance(160);
    w.controller.check();
    await spoil(w);
    await w.advance(500);
    w.controller.check();
    w.send({ playing: false, position: 500 });
    await w.advance(100);
    w.player.clear();
    w.send({ playing: true, position: 500, at: w.now()! + 600 });
    await w.advance(590);
    assert.deepEqual(w.player.of('play'), [], 'not early: no cost known');
  }
});

test('a seek that also starts the player aims ahead by its play latency', async () => {
  const w = setup({ position: 0, playLatency: 300, seekCost: 200, checks: true });
  w.send({ playing: true });
  await w.advance(4000);
  w.send({ playing: false, position: 1000 });
  await w.advance(1000);
  w.send({ playing: true, position: 2000 });
  near(w.seeks().at(-1)!, 2000 + leadFor(200, 300), 0.02);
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
  await w.advance(1);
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
  assert.deepEqual(w.player.calls.map((c) => c.type), ['seek']);
  await w.advance(LEAD_FLOOR);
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
  assert.deepEqual(w.player.of('play', 'seek').map((c) => c.type), ['seek']);
  await w.advance(LEAD_FLOOR);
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

test('a film that cannot be had at the moment is not loaded, also while a seek is under way, and that seek teaches nothing', async () => {
  const w = await playing();
  w.player.seekCost = 6000;
  w.send({ playing: true, position: 2000 });
  await w.checked(500);
  assert.equal(w.controller.report().loaded, true);
  let news = 0;
  w.controller.onReportChange(() => { news++; });
  Object.assign(w.player, { failed: () => true });
  w.player.emit();
  assert.equal(w.controller.report().loaded, false);
  assert.equal(news, 1);
  await w.checked(1000);
  Object.assign(w.player, { failed: () => false });
  await w.checked(8000);
  w.player.seekCost = 0;
  w.send({ playing: true, position: 3000 });
  await w.advance(400);
  const [seek] = w.seeks().slice(-1);
  assert.ok(seek < 3002, `aimed ${seek}`);
});

test('a film that can be had again is placed at once, whatever was tried before', async () => {
  for (const isSeeking of [true, false]) {
    const w = await playing();
    let failed = false;
    Object.assign(w.player, { failed: () => failed });
    if (isSeeking) {
      w.player.seekCost = 1e9;
      w.send({ playing: true, position: 2000 });
      await w.checked(500);
    }
    failed = true;
    w.player.unload();
    await w.checked(20_000);
    w.player.clear();
    failed = false;
    w.player.seekCost = 0;
    w.player.load();
    await w.advance(50);
    assert.equal(w.seeks().length, 1);
    await w.checked(1000);
    assert.equal(w.seeks().length, 1);
    assert.ok(Math.abs(w.controller.drift()!) < 0.05, `${w.controller.drift()}`);
  }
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
  w.player.seekError = 0.3;
  w.send({ position: 60 });
  await w.advance(5000); // it has given up
  w.player.seekError = 0;
  w.player.clear();
  w.player.unload();
  w.controller.check();
  w.player.load();
  assert.deepEqual(w.seeks(), [60]);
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

test('a gathered member says so when it lands, with little buffered as well', async () => {
  const w = setup({ position: 0, fill: 0.1, seekCost: 500 });
  w.player.forceStalled = false;
  w.send({ position: 1000, gathering: true });
  const { changes } = w;
  await w.advance(490);
  assert.equal(w.changes, changes);
  await w.advance(20);
  assert.ok(w.changes > changes);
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
  assert.equal(w.clock.count, 1);
  w.send({ playing: false, position: 1800, at: w.now()! });
  w.player.seek = seek;
  w.send({ playing: false, position: 2000, at: w.now()! + 300 });
  await w.advance(1000);
  near(w.player.position(), 2000, 0.001);
});

// ---- fix round 1

test('I1: after a queue reset the same rev number is new, acted on and reported at once', async () => {
  for (const isEmptySeen of [true, false]) {
    const w = setup({ position: 0, checks: true });
    w.send({ position: 12 });
    await w.advance(1000);
    w.queue.reset();
    if (isEmptySeen) w.controller.wake();
    const { changes } = w;
    w.send({ position: 900, gathering: true });
    assert.deepEqual(w.seeks(), [12, 900]);
    assert.ok(w.changes > changes);
    assert.equal(w.controller.report().rev, 1);

    const p = await playing();
    p.queue.reset();
    if (isEmptySeen) { p.controller.wake(); assert.equal(p.controller.report().rev, 0); }
    p.send({ playing: true, position: 900 });
    assert.equal(p.seeks().length, 1);
    near(p.seeks()[0], 900 + leadFor(0), 0.001);
  }
  // The same step again is still reported: the server may have forgotten.
  const w = setup({ position: 12 });
  w.send({ position: 12, at: SERVER });
  const { changes } = w;
  w.queue.reset();
  w.send({ position: 12, at: SERVER });
  assert.equal(w.changes, changes + 1);
});

test('I2: no target means rate 1', async () => {
  const ways: ((w: Awaited<ReturnType<typeof playing>>) => void)[] = [(w) => { w.offset = null; }, (w) => { w.queue.reset(); }];
  for (const end of ways) {
    const w = await playing();
    for (let i = 0; i < 3; i++) await w.checkAt(0.2);
    end(w);
    w.controller.check();
    assert.equal(w.player.rate, 1);
    assert.equal(w.player.paused(), false);
  }
});

test('I2: a rate correction ends by itself after |drift| / |rate - 1|, unless renewed', async () => {
  for (const sign of [1, -1]) {
    const w = await playing();
    for (let i = 0; i < 3; i++) await w.checkAt(0.2 * sign);
    const from = w.clock.time;
    await w.advance(10_000); // no more checks
    assert.deepEqual(w.player.of('rate').map((c) => c.value), [1 + 0.05 * sign, 1]);
    near(w.player.of('rate')[1].at - from, 4000, 1);
    near(w.error(), 0, 0.001);
  }
  const w = await playing();
  for (let i = 0; i < 3; i++) await w.checkAt(0.2);
  await w.advance(3000);
  w.driftTo(0.2);
  w.controller.check(); // the same rate, for another 4 s
  await w.advance(3900);
  assert.equal(w.player.rate, 1.05);
  await w.advance(101);
  assert.equal(w.player.rate, 1);
  // Checks a minute apart.
  const slow = await playing();
  for (let i = 0; i < 2; i++) await slow.checkAt(0.2);
  await slow.advance(60_000);
  slow.driftTo(0.2);
  slow.controller.check();
  await slow.advance(60_000);
  near(slow.error(), 0, 0.01);
});

test('I3: resumes with play latency: after the first two no seek and no rate change', async () => {
  for (const playLatency of [200, 300]) {
    for (const canChangeRate of [true, false]) {
      const w = setup({ position: 50, checks: true, phase: 60, playLatency, seekCost: 400, canChangeRate });
      w.send({ position: 50 });
      await w.advance(500);
      for (let i = 0; i < 10; i++) {
        if (i === 2) w.player.clear();
        const at = w.now()! + 400;
        w.send({ playing: true, at });
        await w.advance(401);
        if (i >= 2) near(w.error(), 0, 0.05, `resume ${i}`);
        await w.advance(11_600);
        const stop = w.now()! + 400;
        w.send({ playing: false, position: positionAt(w.queue.latest()!, stop), at: stop });
        await w.advance(2000);
      }
      assert.deepEqual(w.player.of('seek', 'rate'), [], `${playLatency} ${canChangeRate}`);
      assert.deepEqual(w.player.calls.map((c) => c.type), Array.from({ length: 16 }, (_, i) => (i % 2 ? 'pause' : 'play')));
    }
  }
});

/** Paused and placed at 50, having learned this play latency. */
async function learned(playLatency: number, o: SetupOptions = {}) {
  const w = setup({ position: 50, playLatency, ...o });
  w.send({ position: 50 });
  w.send({ playing: true });
  await w.checked(1000 + playLatency);
  w.send({ playing: false, position: 50 });
  await w.checked(1000);
  w.player.clear();
  return w;
}

test('I3: the early play: by its cost, at most 400 ms, not before the previous step, not when it is not there', async () => {
  const early = async (w: Awaited<ReturnType<typeof learned>>, lead: number) => {
    const at = w.now()! + lead;
    w.send({ playing: true, at });
    await w.advance(lead + 1000);
    return at - SERVER - w.player.of('play')[0].at;
  };
  near(await early(await learned(150), 900), 150, 1);
  near(await early(await learned(900), 900), 400, 1);
  near(await early(await learned(300), 150), 150, 1); // heard of too late: at once
  near(await early(await learned(0), 900), 0, 1);

  const w = await learned(300); // a step 100 ms before it
  const now = w.now()!;
  w.send({ position: 80, at: now + 500 });
  w.send({ playing: true, position: 80, at: now + 600 });
  await w.advance(2000);
  assert.equal(w.player.of('play')[0].at + SERVER - now, 500);
  assert.equal(w.player.of('seek').length, 1);

  const off = await learned(300, { seekCost: 5000 }); // still on its way there
  off.send({ position: 900 });
  off.send({ playing: true, position: 900, at: off.now()! + 600 });
  await off.advance(500);
  assert.deepEqual(off.player.of('play'), []);
  const away = await learned(300); // it plays on from elsewhere
  away.send({ playing: true, position: 900, at: away.now()! + 600 });
  await away.advance(599);
  assert.deepEqual(away.player.of('play', 'seek'), []);
});

test('I3: an early play is neither paused nor moved back by checks, and is taken back if the step is', async () => {
  const w = await learned(300);
  w.player.playLatency = 50; // quicker than it ever was: ahead of the moment
  w.send({ playing: true, at: w.now()! + 600 });
  await w.advance(310);
  for (let i = 0; i < 25; i++) { await w.advance(10); w.controller.check(); w.player.emit(); }
  assert.deepEqual(w.player.calls.map((c) => c.type), ['play']);
  const again = await learned(300);
  again.send({ playing: true, at: again.now()! + 600 });
  await again.advance(400);
  assert.equal(again.player.paused(), false);
  again.send({ playing: false, position: 50, at: again.now()! + 100 }); // the host was quicker
  assert.equal(again.player.paused(), true);
  await again.advance(2000);
  assert.equal(again.player.of('play').length, 1);
});

test('I3: a play heard of first, still to come, starts early as well', async () => {
  const w = await learned(200);
  w.queue.reset();
  const at = w.now()! + 700;
  w.send({ playing: true, position: 50, at });
  await w.advance(1500);
  near(at - SERVER - w.player.of('play')[0].at, 200, 1);
});

test('I3: a play latency beyond 400 ms counts as 400 ms', async () => {
  const w = await learned(1500);
  w.send({ playing: true, position: 1000 });
  near(w.seeks()[0], 1000 + leadFor(0, 400), 0.001);
  await w.advance(1000);
  near(w.player.of('play')[0].at - w.player.of('seek')[0].at, leadFor(0, 400) * 1000 - 400, 1);
});

test('I5: a start that stalled, or across a gap over 2 s, is not learned from', async () => {
  for (const spoil of ['stall', 'gap', 'nothing']) {
    const w = setup({ position: 50, playLatency: 1000 });
    w.send({ position: 50 });
    w.send({ playing: true });
    await w.checked(500);
    w.player.forceStalled = spoil === 'stall' ? true : null;
    w.controller.check();
    w.player.forceStalled = null;
    const emit = w.player.emit.bind(w.player);
    if (spoil === 'gap') w.player.emit = () => {};
    await w.checked(2500, spoil === 'gap' ? 2500 : CHECK);
    w.player.emit = emit;
    w.send({ playing: false, position: 50 });
    await w.checked(500);
    w.send({ playing: true, position: 900 });
    const [seek] = w.player.calls.slice(-1);
    await w.advance(1000);
    const play = w.player.of('play').at(-1)!;
    near(play.at - seek.at, LEAD_FLOOR - (spoil === 'nothing' ? 400 : 85), 1, spoil); // started early by what starting costs, or the guess
  }
});

test('I5: a seek of more than 8 s counts as 8 s, and one landing a little off counts', async () => {
  const w = setup({ position: 0, seekKeepsData: true });
  w.send({ position: 50 }); // the first after a load is another matter
  await w.checked(500);
  w.player.seekCost = 20_000;
  let buffered = 0;
  w.player.buffered = () => (buffered += 0.01); // it is getting somewhere, so it is left alone
  w.send({ position: 100 });
  await w.checked(21_000);
  w.send({ playing: true, position: 5000 });
  near(w.seeks().at(-1)!, 5008, 0.001);

  const off = setup({ position: 0, seekCost: 700, seekError: 0.1 });
  off.send({ position: 50 });
  await off.checked(1000);
  off.send({ position: 100 });
  await off.checked(1000);
  off.send({ playing: true, position: 5000 });
  near(off.seeks().at(-1)!, 5000 + leadFor(700, 85), 0.001);
});

test('P3: a small paused correction that threw is made at the next check', async () => {
  const w = setup({ position: 10 });
  const seek = w.player.seek.bind(w.player);
  w.player.seek = () => { throw new Error('not now'); };
  w.send({ position: 10.1 });
  w.player.seek = seek;
  w.controller.check();
  assert.deepEqual(w.seeks(), [10.1]);
});

test('I6: stalled where it should be: no seek', async () => {
  const w = setup({ position: 100, duration: 100 });
  w.send({ playing: true, position: 150, duration: 200 });
  w.player.forceStalled = true;
  w.player.forceBuffered = false;
  w.player.ended = () => false;
  w.player.paused = () => false;
  await w.checked(30_000);
  assert.deepEqual(w.seeks(), []);
});

test('I3: a hold is shortened by the play cost, does not cause a jump, and is a jump when nothing is left (N3)', async () => {
  for (const playLatency of [200, 300]) {
    const w = setup({ position: 50, playLatency, canChangeRate: false });
    w.send({ playing: true, position: 50 });
    await w.checked(12_000);
    w.player.clear();
    for (let i = 0; i < 3; i++) await w.checkAt(-0.6);
    await w.checked(30_000);
    const [pause, play] = w.player.calls;
    near(play.at - pause.at, 600 - playLatency, 1);
    assert.deepEqual(w.player.calls.map((c) => c.type), ['pause', 'play']);
    near(w.error(), 0, 0.01);
    w.player.clear();
    const from = w.clock.time;
    for (let i = 0; i < 2; i++) await w.checkAt(-(playLatency - 20) / 1000);
    assert.equal(w.player.calls.length, 0);
    for (let i = 0; i < 40; i++) await w.checkAt(-(playLatency - 20) / 1000); // it does not help
    const jumps = w.player.calls;
    assert.ok(jumps.every((c) => c.type === 'seek'), `a TV's jump seeks and plays on, no hold: ${JSON.stringify(jumps)}`);
    assert.deepEqual(jumps.map((c) => c.at - from), [750, 5750]); // once per 5 s, then the backoff: 8 s after 4 s
    w.player.clear();
  }
});

test('I4: a clock or a delay stepping back across a command does not undo it', async () => {
  for (const back of [5, 50, 300]) {
    for (const how of ['clock', 'delay'] as const) {
      const step = async (w: Awaited<ReturnType<typeof playing>>) => {
        if (how === 'clock') w.offset! -= back;
        else w.delay -= back;
        w.controller.wake();
        await w.checked(2000, 50);
      };
      const pause = await playing();
      pause.send({ playing: false, position: 3000, at: pause.now()! + 200 });
      await pause.advance(202);
      await step(pause);
      assert.deepEqual(pause.player.calls.map((c) => [c.type, c.value]), [['pause', undefined], ['seek', 3000]], `${how} ${back}`);

      const play = setup({ position: 20, checks: true });
      play.send({ position: 20 });
      play.send({ playing: true, at: play.now()! + 200 });
      await play.advance(202);
      const rev = play.controller.report().rev;
      await step(play);
      assert.equal(play.controller.report().rev, rev);
      assert.deepEqual(play.player.of('pause'), []);
      assert.equal(play.player.of('play').length, 1);
      near(play.player.position(), play.target(), 0.25);

      const first = setup({ position: 20 }); // play and wait within one rev
      first.send({ playing: true, position: 20, at: first.now()! + 200 });
      await first.advance(202);
      await step(first);
      assert.deepEqual(first.player.of('pause'), []);
    }
  }
});

test('I4: a step acted on is held at its own position until its moment', async () => {
  const w = await playing();
  w.send({ playing: true, position: 3000, at: w.now()! + 200 });
  await w.advance(200);
  w.offset! -= 300;
  near(w.player.position() + w.controller.drift()!, 3000, 1e-6);
  await w.advance(400);
  near(w.player.position() + w.controller.drift()!, 3000.1, 1e-6);
});

test('I4: the end of the timeline is not undone by a small step back', async () => {
  const w = setup({ position: 98, duration: 200, checks: true });
  w.send({ playing: true, position: 98, duration: 100 });
  await w.advance(2300);
  w.player.clear();
  w.offset! -= 500;
  w.controller.wake();
  await w.advance(2000);
  assert.equal(w.player.calls.length, 0);
});

test('I4: after a queue reset a lower rev is followed', async () => {
  const w = await playing();
  for (let i = 0; i < 5; i++) w.send({ position: 1000 + i });
  w.queue.reset();
  w.send({ rev: 2, playing: false, position: 10 });
  assert.equal(w.controller.report().rev, 2);
  assert.equal(w.player.paused(), true);
});

test('I6: a stall only a seek can end: one jump after 8 s without progress, then after 16, 32 s (N2)', async () => {
  for (const canChangeRate of [true, false]) {
    const w = await playing({ canChangeRate });
    w.player.forceStalled = true;
    w.player.forceBuffered = false;
    const from = w.clock.time;
    let at = w.player.position();
    for (let i = 0; i < 480; i++) {
      await w.advance(CHECK);
      w.player.place(at);
      w.controller.check();
      if (w.player.position() !== at) at = w.player.position();
    }
    const times = w.player.of('seek').map((c) => c.at - from);
    near(times[0], 8250, 251);
    assert.equal(times.length, 3, String(times));
    for (const [i, wait] of [16_000, 32_000].entries()) near(times[i + 1] - times[i], wait + 250, 251);
  }
});

test('I6: a stall that moves or fills is left alone', async () => {
  const w = await playing();
  w.player.forceStalled = true;
  w.player.forceBuffered = false;
  const at = w.player.position();
  let buffered = 0;
  w.player.buffered = () => buffered;
  for (let i = 0; i < 120; i++) {
    await w.advance(CHECK);
    w.player.place(at);
    buffered += 0.02;
    w.controller.check();
  }
  assert.deepEqual(w.seeks(), []);
});

test('I6: a seek that never ends is made again after 8, 16, 32, 64, 64 s, playing or paused (N2)', async () => {
  for (const isPlaying of [true, false]) {
    const w = await playing();
    w.player.seekCost = 1e9;
    w.send({ playing: isPlaying, position: 2000 });
    const ahead = isPlaying ? 1 : 0; // playing, it first waits ahead and aims once more
    await w.checked(8250 + ahead * LEAD_FLOOR);
    assert.equal(w.seeks().length, 2 + ahead);
    near(w.seeks()[1 + ahead], isPlaying ? 2008.6 : 2000, 0.3);
    await w.checked(190_000);
    const at = w.player.of('seek').map((c) => c.at).slice(ahead);
    const gaps = at.slice(1).map((t, i) => t - at[i]);
    near(gaps[0], 8000, ahead * CHECK, 'by the check after it'); // the second ahead was made between checks
    assert.deepEqual(gaps.slice(1), [16_000, 32_000, 64_000, 64_000]);
    w.player.seekCost = 100;
    await w.checked(80_000);
    near(w.error(), 0, 0.3);
    // A new rev starts over.
    w.player.seekCost = 1e9;
    w.player.clear();
    w.send({ position: 4000 });
    await w.checked(9000);
    assert.equal(w.seeks().length, 2 + ahead);
  }
});

test('N2: 10 s in sync start the escapes over, as they do the backoff', async () => {
  const w = await playing();
  const stuckFor = async (ms: number) => {
    const at = w.player.position();
    w.player.forceStalled = true;
    w.player.forceBuffered = false;
    for (let t = 0; t < ms && !w.seeks().length; t += CHECK) {
      await w.advance(CHECK);
      w.player.place(at);
      w.controller.check();
    }
    w.player.forceStalled = null;
    w.player.forceBuffered = null;
  };
  for (const sync of [0, 12_000]) {
    for (let t = 0; t < sync; t += CHECK) await w.checkAt(0.01);
    w.player.clear();
    await stuckFor(8500);
    assert.equal(w.seeks().length, 1);
    w.player.clear();
    await stuckFor(15_500);
    assert.deepEqual(w.seeks(), []);
  }
});

test('N2: a seek whose buffer grows, however slowly, is never made again', async () => {
  for (const isPlaying of [true, false]) {
    const w = await playing({ seekKeepsData: true });
    let buffered = 0;
    w.player.buffered = () => buffered;
    w.player.seekCost = 1e9;
    w.send({ playing: isPlaying, position: 2000 });
    for (let i = 0; i < 40; i++) {
      await w.checked(7500);
      buffered += 0.01;
    }
    assert.equal(w.seeks().length, isPlaying ? 2 : 1, 'playing: nothing loaded by its moment, so aimed once more ahead, and never again');
  }
});

test('N1: an early play is taken back when its moment moves away', async () => {
  for (const back of [30, 150, 600, 3000, 10_000]) {
    for (const how of ['clock', 'delay'] as const) {
      for (const first of [false, true]) { // first: heard of with nothing before it
        for (const after of [10, 80, 250]) { // ms after the early play
          for (const isEvent of [false, true]) { // noticed by an event of the player
            const what = `${back} ${how} ${first} ${after} ${isEvent}`;
            const w = await learned(300);
            if (first) w.queue.reset();
            const at = w.now()! + 700;
            w.send({ playing: true, position: 50, at });
            await w.advance(400 + after);
            assert.equal(w.player.of('play').length, 1, what);
            if (how === 'clock') w.offset! -= back;
            else w.delay -= back;
            if (isEvent) w.player.emit();
            else w.controller.wake();
            const left = () => at - w.now()! - w.delay; // ms until its moment
            const isTaken = back > after + 100;
            if (back !== 150) assert.equal(w.player.paused(), isTaken, what);
            for (let n = 0; left() > 160; n++) {
              await w.advance(10);
              if (n % 25 === 0) w.controller.check();
              near(w.player.position(), 50, 0.051, `${what} at ${left()}`);
            }
            while (left() > 0) {
              await w.advance(10);
              if (left() > 0) assert.ok(w.player.position() <= 50.15 + 0.011, `${what}: ${w.player.position()}`);
            }
            await w.checked(3000);
            near(w.error(), 0, 0.16, what);
            assert.deepEqual(w.player.of('seek'), [], what);
            const expected = w.player.of('pause').length ? ['play', 'pause', 'play'] : ['play'];
            assert.deepEqual(w.player.of('play', 'pause').map((c) => c.type), expected, what);
            if (back >= 600) assert.equal(expected.length, 3, what);
            if (back === 30) assert.equal(expected.length, 1, what);
          }
        }
      }
    }
  }
});

test('N1: kept within 100 ms, taken back beyond, and when another play takes its place', async () => {
  for (const [away, isTaken] of [[95, false], [105, true]] as const) {
    const w = await learned(300);
    w.send({ playing: true, position: 50, at: w.now()! + 700 });
    await w.advance(410);
    w.offset! -= 10 + away;
    w.controller.wake();
    assert.equal(w.player.paused(), isTaken, String(away));
  }
  const w = await learned(300);
  const at = w.now()! + 700;
  w.send({ playing: true, position: 50, at });
  await w.advance(450);
  w.send({ playing: true, position: 900, at }); // it would play from elsewhere
  assert.equal(w.player.paused(), true);
});

test('N2: ordinary jumps are not escapes, and an escape starts the backoff', async () => {
  const w = await playing();
  while (w.seeks().length < 2) await w.checkAt(3);
  await w.advance(LEAD_FLOOR); // the second has waited ahead and plays
  const stall = async (ms: number) => {
    const at = w.player.position();
    w.player.forceStalled = true;
    w.player.forceBuffered = false;
    for (let t = 0; t < ms && !w.seeks().length; t += CHECK) {
      await w.advance(CHECK);
      w.player.place(at);
      w.controller.check();
    }
    w.player.forceStalled = null;
    w.player.forceBuffered = null;
  };
  w.player.clear();
  await stall(8500);
  assert.equal(w.seeks().length, 1);
  const escape = w.clock.time;
  w.player.clear();
  while (!w.seeks().length) await w.checkAt(3);
  assert.equal(w.clock.time - escape, 8000); // the third jump of this rev was the escape
});

test('TV: holds too come once per 5 s', async () => {
  const w = await playing({ canChangeRate: false });
  for (let i = 0; i < 60; i++) await w.checkAt(-0.4);
  const at = w.player.of('pause').map((c) => c.at);
  assert.ok(at.length >= 2);
  for (let i = 1; i < at.length; i++) assert.ok(at[i] - at[i - 1] >= 5000, String(at));
});

test('N1: taken back after the picture ran, it is put back to where it waits', async () => {
  const w = await learned(300);
  w.player.playLatency = 50; // quicker than it ever was
  w.send({ playing: true, position: 50, at: w.now()! + 700 });
  await w.advance(650);
  assert.ok(w.player.position() > 50.15);
  w.offset! -= 3000;
  w.controller.wake();
  await w.checked(1000);
  assert.equal(w.player.paused(), true);
  near(w.player.position(), 50, 0.001);
});

test('I7: a reload during a paused seek is not its success', async () => {
  const w = setup({ seekCost: 2000, checks: true });
  w.send({ position: 50 });
  await w.advance(500);
  w.player.unload();
  await w.advance(500);
  assert.equal(w.controller.report().buffered, 0);
  w.player.load();
  await w.advance(4000);
  near(w.player.position(), 50, 0.001);
  w.player.seekCost = 100;
  w.send({ playing: true, position: 100 });
  near(w.seeks().at(-1)!, 102, 0.001); // only the real seek was learned from
});

test('I8: a blocked player found playing is not blocked: placed and reported at once', async () => {
  const w = setup({ checks: true, playLatency: 85 });
  w.player.rejectWith = 'NotAllowedError';
  w.send({ playing: true });
  await w.advance(5000);
  w.player.rejectWith = null;
  const { changes } = w;
  w.player.playByUser();
  await w.advance(1);
  assert.equal(w.controller.blocked(), false);
  assert.ok(w.changes > changes);
  await w.advance(LEAD_FLOOR);
  near(w.error(), 0, 0.01);
});

test('P1: unblock while paused or not ready primes: played and paused in the gesture, never heard', async () => {
  const blocked = async (o: SetupOptions = {}) => {
    const w = setup({ checks: true, ...o });
    w.player.rejectWith = 'NotAllowedError';
    w.send({ playing: true });
    await w.advance(1000);
    assert.equal(w.controller.blocked(), true);
    w.player.rejectWith = null;
    return w;
  };
  const paused = await blocked();
  paused.send({ playing: false, position: 1 });
  await paused.advance(100);
  const noClock = await blocked();
  noClock.offset = null;
  const other = await blocked();
  other.player.id = 8;
  for (const w of [paused, noClock, other]) {
    w.player.clear();
    w.controller.unblock();
    assert.deepEqual(w.player.calls.map((c) => c.type), ['play', 'pause']);
    assert.deepEqual(w.player.mutes, [true, false]);
    await w.advance(3000);
    assert.equal(w.player.heard, 0);
    assert.equal(w.player.paused(), true);
    assert.equal(w.controller.blocked(), false);
    assert.equal(w.player.of('play').length, 1);
  }
  const plain = await blocked(); // an adapter without muting, that throws
  plain.send({ playing: false, position: 1 });
  (plain.player as { setMuted?: unknown }).setMuted = undefined;
  plain.player.play = () => { throw new Error('no'); };
  plain.controller.unblock();
  assert.equal(plain.controller.blocked(), false);

  const wants = await blocked();
  wants.player.clear();
  wants.controller.unblock();
  assert.deepEqual(wants.player.of('play', 'pause').map((c) => c.type), ['play']);
  assert.deepEqual(wants.player.mutes, []);
  const must = await blocked();
  must.mustPause = true;
  must.player.clear();
  must.controller.unblock();
  assert.equal(must.player.of('play').length, 0);
});

test('P2: a new rev ends a rate correction; another film starts from rate 1 whatever was set before', async () => {
  const w = await playing();
  for (let i = 0; i < 3; i++) await w.checkAt(0.2);
  w.send({ position: w.target(), duration: 7000 });
  assert.equal(w.player.rate, 1);
  w.player.id = 8; // a new element with a rate of its own
  w.player.rate = 1.5;
  w.send({ mediaId: 8, position: 0 });
  assert.equal(w.player.rate, 1);
  const tv = await playing({ canChangeRate: false });
  tv.player.id = 8;
  tv.send({ mediaId: 8, position: 0 });
  assert.deepEqual(tv.rates(), []);
});

test('P2: a reload of the film ends a rate correction', async () => {
  const w = await playing();
  for (let i = 0; i < 3; i++) await w.checkAt(0.2);
  w.player.unload();
  w.controller.check();
  w.player.load();
  assert.equal(w.rates().at(-1), 1);
});

test('P3: what throws stops neither the rest, nor other listeners, nor the next check', async () => {
  for (const name of ['pause', 'seek', 'setRate', 'position', 'paused', 'buffered'] as const) {
    const w = await playing();
    for (let i = 0; i < 3; i++) await w.checkAt(0.2);
    w.player.clear();
    const real = w.player[name];
    (w.player as unknown as Record<string, unknown>)[name] = () => { throw new Error(name); };
    w.send({ playing: false, position: 900 });
    w.send({ playing: false, position: 950, at: w.now()! + 5000 });
    assert.equal(w.clock.count, 1, `${name}: the timer is armed`);
    if (name === 'pause') assert.equal(w.player.rate, 1);
    if (name === 'seek') assert.equal(w.controller.report().buffered, 30); // none is under way
    if (name === 'pause' || name === 'setRate') assert.deepEqual(w.seeks(), [900], name);
    (w.player as unknown as Record<string, unknown>)[name] = real;
    w.controller.check();
    assert.equal(w.player.paused(), true, name);
    assert.equal(w.player.rate, 1, name);
    assert.deepEqual(w.seeks(), [900], name);
  }
  const w = setup();
  let heard = 0;
  w.controller.onReportChange(() => { throw new Error('listener'); });
  w.controller.onReportChange(() => { heard++; });
  w.send({});
  assert.equal(heard, 1);
  assert.equal(w.changes, 1);
  const s = await playing();
  s.player.pause = () => { throw new Error('gone'); };
  s.controller.stop();
  assert.equal(s.player.subscribers, 0);
});

test('a seek of its own under way: loaded for the server, so it is waited for, but nothing buffered', async () => {
  for (const seekKeepsData of [true, false]) {
    const w = setup({ seekCost: 700, seekKeepsData });
    w.send({ position: 300 });
    assert.equal(w.controller.report().loaded, true);
    assert.equal(w.controller.report().buffered, 0);
    await w.advance(700);
    assert.equal(w.controller.report().buffered, 30);
  }
});

test('events that come later, and seeks that cost differently, still end in sync', async () => {
  const r = random(11);
  for (const canChangeRate of [true, false]) {
    const w = setup({ checks: true, eventDelay: 40, playLatency: 150, seekCost: () => 100 + r() * 400, canChangeRate });
    w.send({ playing: true });
    for (let i = 0; i < 20; i++) {
      w.send({ position: 100 + r() * 5000, at: w.now()! + 200 });
      await w.advance(9000);
      assert.ok(Math.abs(w.error()) < 0.31, `${i}: ${w.error()}`);
    }
    assert.ok(w.seeks().length <= 60, `${w.seeks().length}`);
  }
});

test('its end is reported when it happens, without a check', async () => {
  const w = setup({ duration: 10, position: 9 });
  w.send({ playing: true, position: 9, duration: 0 });
  await w.advance(10);
  const { changes } = w;
  await w.advance(1100);
  assert.equal(w.changes, changes + 1);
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

// ---- placed ahead: into a running timeline, started when it gets there

/** A page whose film loads while the timeline plays. */
async function joining(o: SetupOptions = {}) {
  const w = setup({ checks: true, loaded: false, position: 0, playLatency: 85, ...o }); // as the guess says
  w.send({ playing: true, intent: true, position: 1000 });
  await w.advance(300);
  w.player.load();
  return w;
}
/** How far ahead of the timeline (s) a seek went, when it was made. */
const leadOf = (w: ReturnType<typeof setup>, c: { at: number; value?: number }) => c.value! - positionAt(w.queue.active(SERVER + c.at)!, SERVER + c.at);

test('a film opened while the timeline plays is sought ahead, waits paused, and starts when the timeline is there', async () => {
  for (const canChangeRate of [true, false]) {
    const w = await joining({ seekCost: 300, canChangeRate });
    const [seek] = w.player.of('seek');
    near(leadOf(w, seek), LEAD_FLOOR / 1000, 0.001, 'nothing known: the floor');
    await w.advance(LEAD_FLOOR - 85 - 1);
    assert.deepEqual(w.player.of('play'), [], `${canChangeRate}`);
    assert.equal(w.player.paused(), true);
    near(w.player.position(), seek.value!, 0.001);
    await w.advance(1);
    assert.equal(w.player.of('play').length, 1, 'by the guessed start cost before');
    await w.advance(85);
    near(w.error(), 0, 0.001);
    await w.advance(3000);
    near(w.error(), 0, 0.001);
    assert.deepEqual([w.seeks().length, w.rates()], [1, []], 'nothing was taken for drift');
  }
});

test('placed ahead with what it costs known: the lead is 1.5 seeks, the start and a margin, and it starts by what starting costs', async () => {
  const w = await playing({ checks: true, seekCost: 400, playLatency: 120 });
  for (let i = 1; i <= 3; i++) { w.send({ playing: true, position: 1000 * i }); await w.advance(5000); }
  w.player.clear();
  w.send({ playing: true, position: 5000 });
  const [seek] = w.player.of('seek');
  near(leadOf(w, seek), (400 * 1.5 + 120 + 200) / 1000, 0.002);
  await w.advance(400 * 1.5 + 200 + 1);
  assert.equal(w.player.of('play').length, 1, 'by the start cost before its moment');
  near(w.player.of('play')[0].at - seek.at, 400 * 1.5 + 200, 1);
  await w.advance(1000);
  near(w.error(), 0, 0.002);
  assert.deepEqual(w.rates(), []);
});

test('the lead: at least 0.6 s, from what cold seeks cost while the film is cold; over 3 s it seeks and plays as before', async () => {
  for (const [cost, lead, types] of [[1500, 2.45, ['pause', 'seek']], [2000, 2, ['seek']]] as const) {
    const slow = await playing({ checks: true, seekCost: cost });
    for (let i = 1; i <= 3; i++) { slow.send({ playing: true, position: 1000 * i }); await slow.advance(12_000); }
    slow.player.clear();
    slow.send({ playing: true, position: 5000 });
    near(leadOf(slow, slow.player.of('seek')[0]), lead, 0.001, `${cost}`);
    assert.deepEqual(slow.player.calls.map((c) => c.type), types);
  }

  const w = await joining({ seekCost: 500 }); // cold: 500 ms
  await w.advance(2000);
  w.player.seekCost = 100;
  for (let i = 1; i <= 3; i++) { w.send({ playing: true, position: 2000 * i }); await w.advance(3000); }
  near(leadOf(w, w.player.of('seek').at(-1)!), 0.6, 0.001, 'warm: 1.5 x 100 + 200 is below the floor');
  Object.assign(w.player, { failed: () => true });
  w.player.unload();
  await w.advance(2000);
  Object.assign(w.player, { failed: () => false });
  w.player.load();
  near(leadOf(w, w.player.of('seek').at(-1)!), leadFor(500, 85), 0.001, 'found again it is cold');
});

test('a seek slower than the lead is aimed once more, twice as far; slower again, it plays on when it is done', async () => {
  const w = await joining({ seekCost: 900 });
  await w.advance(LEAD_FLOOR - 85);
  const [first, again] = w.player.of('seek');
  assert.ok(again, 'aimed again at its moment');
  near(again.at - first.at, LEAD_FLOOR - 85, 1);
  near(leadOf(w, again), 2 * LEAD_FLOOR / 1000, 0.001);
  assert.deepEqual(w.player.of('play'), []);
  await w.advance(2 * LEAD_FLOOR);
  assert.equal(w.player.of('play').length, 1);
  near(w.error(), 0, 0.001);

  const slow = await joining({ seekCost: 5000 });
  await slow.advance(LEAD_FLOOR - 85 + 2 * LEAD_FLOOR - 85);
  assert.deepEqual(slow.player.calls.map((c) => c.type), ['seek', 'seek', 'play']);
  const second = slow.player.of('seek')[1];
  near(slow.player.of('play')[0].at - second.at, 2 * LEAD_FLOOR - 85, 1, 'at the moment the second was for');
  await slow.advance(second.at + 5000 + 85 + 100 - slow.clock.time);
  assert.equal(slow.player.paused(), false);
  near(slow.error(), (5000 + 85) / 1000 - 2 * LEAD_FLOOR / 1000, 0.001, 'as a seek made then and played on: rate and jumps do the rest');
});

test('waiting ahead ends with a newer rev, mustPause, another film, a lost or unplayable film, another title and a stall; it stays paused; a rev that keeps its moment keeps it', async () => {
  const cases: [string, (w: Awaited<ReturnType<typeof joining>>) => void | Promise<void>, (w: Awaited<ReturnType<typeof joining>>) => void][] = [
    ['rev', (w) => w.send({ playing: false, position: 500 }), (w) => {
      assert.deepEqual([w.player.of('play').length, w.player.paused()], [0, true]);
      near(w.player.position(), 500, 0.001);
    }],
    ['mustPause', (w) => { w.mustPause = true; w.controller.check(); }, (w) => assert.deepEqual(w.player.of('play'), [])],
    ['media', (w) => { w.player.id = 8; w.player.emit(); }, (w) => assert.deepEqual([w.seeks().length, w.player.of('play').length], [1, 0])],
    ['lost', (w) => { Object.assign(w.player, { failed: () => true }); w.player.unload(); }, (w) => assert.equal(w.seeks().length, 1, 'neither aimed again nor sought as before')],
    ['cannotPlay', (w) => { w.player.broken = true; w.player.emit(); }, (w) => assert.deepEqual([w.seeks().length, w.player.of('play').length, w.clock.count], [1, 0, 0])],
    ['another title', (w) => w.send({ mediaId: 8 }), (w) => assert.deepEqual([w.seeks().length, w.player.of('play').length, w.clock.count], [1, 0, 0])],
    ['played by someone else', (w) => w.player.playByUser(), (w) => {
      assert.deepEqual(w.player.calls.map((c) => c.type), ['seek', 'pause', 'play'], 'paused again, and started at its moment');
      near(w.error(), 0, 0.001);
    }],
    // A paused element is never stalled (as the real adapter): only one that someone else started can stall while it waits.
    ['stall', (w) => { w.player.stallFor(100); w.player.playByUser(); }, (w) => {
      assert.deepEqual(w.player.calls.slice(0, 2).map((c) => c.type), ['seek', 'seek'], 'as before: sought, and it plays on');
      assert.deepEqual(w.player.of('pause', 'play'), [], 'not paused again: it plays');
      assert.equal(w.player.paused(), false);
      assert.ok(leadOf(w, w.player.of('seek')[1]) < 0.3);
    }],
    ['same moment', (w) => w.send({ duration: 7100, at: w.queue.latest()!.at }), (w) => {
      assert.deepEqual(w.player.calls.map((c) => c.type), ['seek', 'play']);
      near(w.error(), 0, 0.001);
    }],
  ];
  for (const [name, end, then] of cases) {
    const w = await joining({ seekCost: 200 });
    await w.advance(300);
    assert.deepEqual(w.player.calls.map((c) => c.type), ['seek'], name);
    await end(w);
    await w.advance(1500);
    then(w);
  }
  // Afterwards it is placed anew.
  const must = await joining({ seekCost: 200 });
  await must.advance(300);
  must.mustPause = true;
  must.controller.check();
  await must.advance(2000);
  must.mustPause = false;
  must.player.clear();
  must.controller.check();
  assert.deepEqual(must.player.calls.map((c) => c.type), ['seek']);
  await must.advance(1000);
  near(must.error(), 0, 0.001);
  const lost = await joining({ seekCost: 200 });
  await lost.advance(300);
  Object.assign(lost.player, { failed: () => true });
  lost.player.unload();
  await lost.advance(3000);
  Object.assign(lost.player, { failed: () => false });
  lost.player.clear();
  lost.player.load();
  assert.deepEqual(lost.player.of('seek', 'play').map((c) => c.type), ['seek'], 'found again: placed ahead');
  await lost.advance(1500);
  near(lost.error(), 0, 0.001);
});

test('a drift jump of a playing PC over 0.5 s waits ahead too', async () => {
  for (const [canChangeRate, d] of [[true, 0.6], [true, -0.8]] as const) {
    const w = await playing({ canChangeRate, seekCost: 200 });
    for (let i = 0; i < 3; i++) await w.checkAt(d);
    assert.deepEqual(w.player.calls.map((c) => c.type), ['pause', 'seek'], `${canChangeRate} ${d}`);
    near(leadOf(w, w.player.of('seek')[0]), LEAD_FLOOR / 1000, 0.001);
    for (let i = 0; i < 2; i++) { await w.advance(CHECK); w.controller.check(); }
    assert.equal(w.player.paused(), true, 'it waits');
    await w.advance(LEAD_FLOOR);
    assert.equal(w.player.of('play').length, 1);
    near(w.error(), 0, 0.001);
    assert.deepEqual(w.rates(), []);
  }
});

test('TV: a drift jump never waits ahead: it seeks and plays on as before, aimed by what it knows; a PC waits', async () => {
  for (const learn of [0, 1, 3]) {
    const tv = await playing({ canChangeRate: false, seekCost: 300 });
    for (let i = 1; i <= learn; i++) { tv.send({ playing: true, position: 1000 * i }); await tv.advance(6000); }
    tv.player.clear();
    for (let i = 0; i < 3; i++) await tv.checkAt(0.4);
    assert.deepEqual(tv.player.calls.map((c) => c.type), ['seek'], `${learn} known: no wait, it plays on while it seeks`);
    near(leadOf(tv, tv.player.of('seek')[0]), learn ? 0.3 : 0, 0.001, 'aimed by the learned cost');
    const ahead = await playing({ canChangeRate: false, seekCost: 300 });
    for (let i = 0; i < 3; i++) await ahead.checkAt(-1.2);
    assert.deepEqual(ahead.player.calls.map((c) => c.type), ['seek'], 'ahead over 1 s: a jump as before');
  }
  const pc = await playing({ seekCost: 300 });
  for (let i = 1; i <= 3; i++) { pc.send({ playing: true, position: 1000 * i }); await pc.advance(6000); }
  pc.player.clear();
  for (let i = 0; i < 3; i++) await pc.checkAt(0.8);
  assert.deepEqual(pc.player.calls.map((c) => c.type), ['pause', 'seek'], 'a PC always waits ahead');
});

test('before anything is learned, starting after a seek is taken to cost 85 ms; what is learned replaces it', async () => {
  const w = await joining({ seekCost: 300, playLatency: 85 });
  const [seek] = w.player.of('seek');
  await w.advance(2000);
  near(w.player.of('play')[0].at - seek.at, LEAD_FLOOR - 85, 1, 'started 85 ms early');
  near(w.error(), 0, 0.002);
  const slow = await joining({ seekCost: 300, playLatency: 300 });
  await slow.advance(5000);
  slow.send({ playing: true, position: 3000 });
  const [, again] = slow.player.of('seek');
  await slow.advance(3000);
  near(slow.player.of('play').at(-1)!.at - again.at, leadFor(0, 300) * 1000 - 300, 1, 'by what it learned');
  near(slow.error(), 0, 0.002);
});

test('a seek near the end of the film is made as before', async () => {
  const w = setup({ checks: true, position: 0, duration: 100 });
  w.send({ playing: true, intent: true, position: 99.7, duration: 100 });
  assert.deepEqual(w.player.calls.map((c) => c.type), ['seek', 'play']);
});

test('reports while waiting ahead: loaded, the rev it follows, nothing buffered until the picture is there, not ready while ahead', async () => {
  const w = setup({ checks: true, loaded: false, position: 0, seekCost: 300 });
  w.send({ playing: true, intent: true, position: 1000 });
  await w.advance(300);
  w.player.load();
  const seen: ReturnType<typeof w.controller.report>[] = [];
  const off: number[] = [];
  for (let t = 0; t < 550; t += 50) { seen.push(w.controller.report()); off.push(w.error()); await w.advance(50); }
  assert.ok(seen.every((r) => r.loaded && r.rev === 1 && !r.stalled && !r.blocked && !r.cannotPlay), JSON.stringify(seen));
  // Ready as the server judges it (2 s loaded and within 0.15 s of the timeline) only in the last moments of the wait, when
  // the timeline has come within 0.15 s of where it waits; never while it is further ahead.
  const ready = seen.map((r, i) => r.buffered >= READY_BUFFER && Math.abs(off[i]) <= READY_TOLERANCE);
  const ahead = off.map((o) => Math.abs(o) > READY_TOLERANCE);
  assert.ok(ahead.slice(0, 8).every(Boolean), JSON.stringify(off));
  assert.ok(ready.slice(0, 8).every((x) => !x), 'not ready while ahead, also once it has data (samples 6, 7)');
  assert.ok(seen[6].buffered >= READY_BUFFER, 'the data is there before the wait ends');
  assert.equal(seen[0].buffered, 0);
  assert.ok(seen.at(-1)!.buffered > 0);
});

test('a member that comes in while the room plays waits ahead alone: the room does not wait for it', async () => {
  const clock = new FakeClock();
  const now = () => SERVER + clock.time;
  const inbox = new Map<string, (t: Timeline) => void>();
  let tokens = 0;
  const room = new PartyRoom('ABCD', 7, 0, {
    now, randomToken: () => `t${++tokens}`, durationOf: () => 7200,
    emit: (to, event, data) => {
      if (event !== 'timeline') return;
      for (const [id, deliver] of inbox) if (to === 'all' || to === id) clock.later(20, () => deliver(data as Timeline));
    },
  });
  const join = (i: number, o: SetupOptions) => {
    const m = setup({ clock, checks: true, ...o });
    const { memberId } = room.addMember(`M${i}`, `s${i}`, true);
    const say = () => { const report = { ...m.controller.report(), hidden: false, rtt: 40 }; clock.later(20, () => room.report(memberId, report)); };
    inbox.set(memberId, (t) => { m.queue.accept(t); m.controller.wake(); });
    for (const t of room.snapshot(memberId).timelines) inbox.get(memberId)!(t);
    m.controller.onReportChange(say);
    clock.every(() => 1000, say);
    say();
    return { ...m, id: memberId };
  };
  const host = join(0, { seekCost: 100 });
  clock.every(() => 250, () => room.tick());
  await clock.advance(500);
  room.start(host.id);
  await clock.advance(20_000);
  const late = join(1, { seekCost: 450, loaded: false, playLatency: 85 });
  await clock.advance(700);
  late.player.load();
  const rev = room.snapshot(host.id).timelines.at(-1)!.rev;
  for (let t = 0; t < 4000; t += 10) {
    await clock.advance(10);
    const t1 = room.snapshot(host.id).timelines.at(-1)!;
    assert.ok(t1.rev === rev && t1.playing && !t1.gathering, `${t}: ${JSON.stringify(t1)}`);
  }
  assert.ok(Math.abs(positionAt(room.snapshot(host.id).timelines.at(-1)!, now()) - late.player.position()) < 0.01);
  assert.deepEqual(late.player.of('seek').length, 1);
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
        if (to === 'all' || to === id) clock.later(10 + Math.floor(r() * 30), () => deliver(data as Timeline));
      }
    },
  });
  const members = [{ seekCost: 120 }, { seekCost: 350, playLatency: 60 }, { seekCost: 700, canChangeRate: false }].map((o, i) => {
    const m = setup({ clock, checks: true, phase: Math.floor(r() * 250), ...o });
    const { memberId } = room.addMember(`M${i}`, `s${i}`, true);
    const say = () => {
      const report = { ...m.controller.report(), hidden: false, rtt: 40 };
      clock.later(20, () => room.report(memberId, report));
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

test('M1: a tap while a wait ahead is set plays inside the gesture: the wait is dropped, the player sought and played at once', async () => {
  const w = setup({ checks: true, position: 10 });
  w.player.rejectWith = 'NotAllowedError';
  w.send({ playing: true, position: 10 });
  await w.advance(3000);
  assert.equal(w.controller.blocked(), true);
  w.send({ playing: true, position: 3000 }); // blocked, and a new rev waits ahead
  await w.advance(200);
  w.player.rejectWith = null;
  w.player.clear();
  w.controller.unblock();
  assert.deepEqual(w.player.calls.map((c) => c.type), ['seek', 'play'], 'within the call');
  assert.equal(w.player.of('pause').length, 0);
  await w.advance(100);
  assert.equal(w.player.paused(), false);
  near(w.error(), 0, 0.01);
});

test('M2: stalled, a PC jump that waits ahead asks whether the place it will seek to is loaded, not where a plain jump would land', async () => {
  const w = await playing();
  w.player.forceStalled = true;
  const asked: number[] = [];
  w.player.isBuffered = (to: number) => { asked.push(to); return true; };
  for (let i = 0; i < 3; i++) await w.checkAt(2);
  const [seek] = w.seeks();
  assert.ok(seek !== undefined, 'it jumped');
  near(asked.at(-1)!, seek, 0.001);
  // The place ahead is not loaded, a plain jump's would be: no jump.
  const n = await playing();
  n.player.forceStalled = true;
  n.player.isBuffered = (to: number) => to < n.target() + 0.3;
  for (let i = 0; i < 12; i++) await n.checkAt(2);
  assert.deepEqual(n.seeks(), [], 'not into what is not loaded');
});
