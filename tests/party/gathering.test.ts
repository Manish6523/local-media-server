import test from 'node:test';
import assert from 'node:assert/strict';
import { LEAD_MIN, type Command, type Report, type Timeline } from '../../lib/party/protocol';
import { positionAt } from '../../lib/party/timeline';
import { party, world, WAITING_TEXT, type Seat } from './world';

const MIN = 60_000;
type W = ReturnType<typeof world>;
const near = (a: number, b: number, eps = 0.001) => assert.ok(Math.abs(a - b) <= eps, `${a} is not near ${b}`);
const slow: Partial<Report> = { buffered: 0.5 };
const stalled: Partial<Report> = { stalled: true, buffered: 0 };
const unloaded: Partial<Report> = { loaded: false, buffered: 0 };

/** playing, gathering, intent */
const state = (w: W) => { const t = w.latest(); return [t.playing, t.gathering, t.intent].map((v) => (v ? 'T' : 'F')).join(''); };
const PLAYING = 'TFT';
const WAITING = 'FTT';
const PAUSED = 'FFF';
const status = (w: W, s: Seat) => w.member(s)?.status;
const waitedFor = (w: W) => w.members().filter((m) => m.waitingFor).map((m) => m.id);

/** A lobby with nothing loaded yet. */
function lobby(o: Parameters<typeof world>[0] = {}) {
  const w = world(o);
  const host = w.join('Host');
  const guest = w.join('Guest');
  return { w, host, guest };
}

/** Both members caught waiting for a seek to 100. */
function seeking(o: Parameters<typeof party>[0] = {}) {
  const p = party(o);
  p.w.cmd(p.host, { type: 'seek', to: 100 });
  assert.equal(state(p.w), WAITING);
  return p;
}

/** Playing for long enough that a stall counts. */
function settled(o: Parameters<typeof party>[0] = {}) {
  const p = party(o);
  p.w.live(3000, [p.host, ...p.guests].map((s) => [s, {}]));
  p.w.ready(p.host, ...p.guests);
  assert.equal(state(p.w), PLAYING);
  return p;
}

/** Makes `who` stall until the room waits for it; every other member is fine. */
function stallGather(w: W, who: Seat, others: Seat[]) {
  w.live(1000, [[who, stalled], ...others.map((s) => [s, {}] as [Seat, Partial<Report>])]);
}

// ---- start and media

test('start waits for members still loading, and plays from the exact start position', () => {
  const { w, host, guest } = lobby({ startPosition: 42 });
  w.room.start(host.id);
  assert.equal(state(w), WAITING);
  const t = w.latest();
  assert.equal(t.position, 42);
  assert.equal(t.at, w.now() + LEAD_MIN);
  assert.deepEqual(waitedFor(w), [host.id, guest.id]);
  w.live(1500, [[host, unloaded], [guest, unloaded]]);
  w.ready(host);
  assert.deepEqual(waitedFor(w), [guest.id]);
  w.live(2500, [[host, {}], [guest, unloaded]]);
  assert.equal(state(w), WAITING);
  w.ready(guest);
  assert.equal(state(w), PLAYING);
  assert.deepEqual([w.latest().position, w.latest().at, w.latest().rev], [42, w.now() + LEAD_MIN, t.rev + 1]);
  assert.deepEqual(waitedFor(w), []);
});

test('start: nobody ready plays at 15 s, whether they report or not, and they are marked', () => {
  for (const r of [unloaded, slow, null]) {
    const { w, host, guest } = lobby();
    w.room.start(host.id);
    w.live(14_750, [[host, r], [guest, r]]);
    assert.equal(state(w), WAITING, JSON.stringify(r));
    w.advance(250);
    assert.equal(state(w), PLAYING);
    assert.equal(w.latest().position, 0);
    w.ready(host, guest);
    assert.equal(status(w, host), 'catchingUp');
    assert.equal(status(w, guest), 'catchingUp');
  }
});

test('start: members that loaded in the lobby get 15 s too, also after a seek', () => {
  for (const seek of [false, true]) {
    const { w, host, guest } = lobby();
    w.ready(host, guest);
    w.room.start(host.id);
    w.live(2000, [[host, {}], [guest, slow]]);
    if (seek) w.cmd(host, { type: 'seek', to: 60 });
    w.live(12_750, [[host, {}], [guest, slow]]);
    assert.equal(state(w), WAITING);
    w.advance(250);
    assert.equal(state(w), PLAYING);
  }
});

test('start: readiness from before a seek does not count, not even at the same place', () => {
  const { w, host, guest } = lobby();
  w.room.start(host.id);
  const old = w.latest().rev;
  w.ready(host);
  w.cmd(host, { type: 'seek', to: 0 });
  assert.deepEqual(waitedFor(w), [host.id, guest.id]);
  w.report(host, { rev: old });
  assert.deepEqual(waitedFor(w), [host.id, guest.id]);
});

test('start: someone joining at 2 s is not waited for, loaded or not', () => {
  for (const r of [unloaded, slow]) {
    const { w, host, guest } = lobby();
    w.room.start(host.id);
    w.live(2000, [[host, {}], [guest, unloaded]]);
    const late = w.join('Late');
    w.report(late, r);
    assert.deepEqual(waitedFor(w), [guest.id]);
    w.report(guest);
    assert.equal(state(w), PLAYING);
  }
});

test('start: expected members that hide, are blocked, cannot play or go are skipped at once', () => {
  for (const how of ['hidden', 'blocked', 'cannotPlay', 'drop', 'leave']) {
    const { w, host, guest } = lobby();
    w.room.start(host.id);
    w.ready(host);
    assert.equal(state(w), WAITING);
    if (how === 'drop') w.drop(guest);
    else if (how === 'leave') w.room.leave(guest.id);
    else w.report(guest, { ...unloaded, [how]: true });
    assert.equal(state(w), PLAYING, how);
  }
});

test('start: an expected member that returns while the room still waits is waited for, up to the same limit', () => {
  const { w, host, guest } = lobby();
  w.room.start(host.id);
  w.live(2000, [[host, slow]]);
  w.drop(guest);
  w.back(guest);
  w.live(1000, [[host, {}]]);
  assert.deepEqual(waitedFor(w), [guest.id]);
  w.live(11_750, [[host, {}]]);
  assert.equal(state(w), WAITING);
  w.advance(250);
  assert.equal(state(w), PLAYING);
});

test('start: after its first loaded report a silent member is skipped', () => {
  const { w, host, guest } = lobby();
  w.room.start(host.id);
  w.report(guest, slow);
  w.live(2750, [[host, {}]]);
  assert.equal(state(w), WAITING);
  w.live(250, [[host, {}]]);
  assert.equal(state(w), PLAYING);
  assert.equal(status(w, guest), 'insync', 'skipped, not marked');
});

test('start: not loaded is not ready, whatever else it says', () => {
  const { w, host, guest } = lobby();
  w.room.start(host.id);
  w.ready(host);
  w.report(guest, { loaded: false });
  assert.deepEqual(waitedFor(w), [guest.id]);
});

test('media behaves like start: 0, 15 s, reports of the old title never count', () => {
  const { w, host, guest } = party({ startPosition: 50 });
  w.durations.set(8, 500);
  w.cmd(host, { type: 'media', mediaId: 8 });
  const t = w.latest();
  assert.equal(state(w), WAITING);
  assert.deepEqual([t.mediaId, t.position, t.duration], [8, 0, 500]);
  assert.deepEqual([status(w, host), status(w, guest)], ['loading', 'loading']);
  for (const r of [{}, { hidden: true }, { blocked: true }, { cannotPlay: true }]) {
    w.report(host, { mediaId: 7, ...r });
    w.report(guest, { mediaId: 7, ...r });
  }
  assert.equal(state(w), WAITING);
  assert.equal(status(w, guest), 'loading');
  assert.deepEqual(waitedFor(w), [host.id, guest.id]);
  w.live(14_750, [[host, { mediaId: 7 }], [guest, {}]]);
  assert.deepEqual(waitedFor(w), [host.id]);
  w.advance(250);
  assert.equal(state(w), PLAYING);
  assert.equal(w.latest().position, 0);
});

test('media: an unknown duration is 0; a paused room stays paused at 0', () => {
  const { w, host, guest } = party({ startPosition: 50 });
  w.cmd(host, { type: 'pause' });
  w.advance(1000);
  w.cmd(host, { type: 'media', mediaId: 9 });
  assert.equal(state(w), PAUSED);
  assert.deepEqual([w.latest().mediaId, w.latest().position, w.latest().duration], [9, 0, 0]);
  w.live(5000, [[host, {}], [guest, unloaded]]);
  w.ready(host);
  w.cmd(host, { type: 'play' });
  assert.equal(state(w), WAITING, 'a member still loading since the title changed');
  w.ready(host);
  assert.deepEqual(waitedFor(w), [guest.id]);
  w.ready(guest);
  assert.equal(state(w), PLAYING);
});

test('paused media: those still loading are expected for 15 s only, also inside a wait', () => {
  const { w, host, guest } = party();
  w.cmd(host, { type: 'pause' });
  w.advance(1000);
  w.cmd(host, { type: 'media', mediaId: 9 });
  w.live(13_000, [[host, {}], [guest, unloaded]]);
  w.ready(host);
  w.cmd(host, { type: 'play' });
  w.ready(host);
  assert.deepEqual(waitedFor(w), [guest.id]);
  w.live(1750, [[host, {}]]);
  assert.equal(state(w), WAITING);
  w.live(250, [[host, {}]]);
  assert.equal(state(w), PLAYING);

  const q = party();
  q.w.cmd(q.host, { type: 'pause' });
  q.w.cmd(q.host, { type: 'media', mediaId: 9 });
  q.w.live(15_000, [[q.host, {}], [q.guest, unloaded]]);
  q.w.ready(q.host);
  q.w.cmd(q.host, { type: 'play' });
  assert.equal(state(q.w), PLAYING);
});

test('paused media: the 15 s count from their own moment, and move when the server was blocked', () => {
  const setup = () => {
    const p = party();
    p.w.cmd(p.host, { type: 'pause' });
    p.w.advance(1100);
    p.w.cmd(p.host, { type: 'media', mediaId: 9 });
    const from = p.w.now();
    p.w.live(13_000, [[p.host, {}], [p.guest, unloaded]]);
    p.w.ready(p.host);
    p.w.cmd(p.host, { type: 'play' });
    p.w.ready(p.host);
    assert.deepEqual(waitedFor(p.w), [p.guest.id]);
    return { ...p, from };
  };
  const a = setup();
  a.w.report(a.guest, unloaded); // neither silence nor a report falls on the moment
  a.w.live(1750, [[a.host, {}]]);
  a.w.advance(750);
  assert.equal(a.w.latest().at, a.from + 15_000 + LEAD_MIN);
  const b = setup();
  b.w.skip(3500);
  b.w.room.tick();
  assert.deepEqual(waitedFor(b.w), [b.guest.id]);
});

test('a play or seek while members still load waits for the rest of their 15 s', () => {
  const ways: [string, (p: { w: W; host: Seat; guest: Seat }) => number][] = [
    ['next episode after the end, then Play', ({ w, host, guest }) => {
      w.ready(host, guest);
      w.cmd(host, { type: 'seek', to: 998 });
      w.ready(host, guest);
      w.live(4000, [[host, {}], [guest, {}]]);
      assert.equal(state(w), PAUSED);
      w.cmd(host, { type: 'media', mediaId: 9 });
      const from = w.now();
      w.live(1000, [[host, {}], [guest, unloaded]]);
      w.cmd(host, { type: 'play' });
      return from;
    }],
    ['start, pause, play', ({ w, host, guest }) => {
      const from = w.now();
      w.live(1000, [[host, {}], [guest, unloaded]]);
      w.cmd(host, { type: 'pause' });
      w.advance(500);
      w.ready(host);
      w.cmd(host, { type: 'play' });
      return from;
    }],
    ['start, continue, seek', ({ w, host, guest }) => {
      const from = w.now();
      w.live(1000, [[host, {}], [guest, unloaded]]);
      w.cmd(host, { type: 'continue' });
      w.cmd(host, { type: 'seek', to: 30 });
      return from;
    }],
  ];
  for (const [name, act] of ways) {
    for (const loads of [true, false]) {
      const p = lobby({ tick: 'marks' });
      p.w.room.start(p.host.id);
      const { w, host, guest } = p;
      const from = act(p);
      w.ready(host);
      assert.equal(state(w), WAITING, name);
      while (w.now() < from + 14_500) { w.advance(250); w.ready(host); w.report(guest, unloaded); }
      assert.equal(state(w), WAITING, name);
      if (loads) w.ready(guest);
      else w.advance(from + 15_000 - w.now());
      assert.equal(state(w), PLAYING, name);
      w.ready(host, guest);
      assert.deepEqual([status(w, host), status(w, guest)], ['insync', 'insync'], name);
    }
  }
});

test('a seek without anyone loading keeps 5 s right after a start; nobody loading no longer extends it', () => {
  const { w, host, guest } = party();
  w.join('New');
  w.cmd(host, { type: 'seek', to: 100 });
  w.live(4750, [[host, {}], [guest, slow]]);
  assert.equal(state(w), WAITING);
  w.advance(250);
  assert.equal(state(w), PLAYING);
});

test('a seek after a start is not extended for a member that had loaded in the lobby', () => {
  const { w, host, guest } = lobby();
  w.ready(host, guest);
  w.room.start(host.id);
  w.cmd(host, { type: 'continue' });
  w.cmd(host, { type: 'seek', to: 100 });
  w.live(4750, [[host, slow]]);
  assert.equal(state(w), WAITING);
  w.advance(250);
  assert.equal(state(w), PLAYING);
});

test('A to B to A: loaded counts only from reports at or after the change', () => {
  const { w, host, guest } = settled();
  const old = w.latest().rev;
  w.cmd(host, { type: 'media', mediaId: 9 });
  w.cmd(host, { type: 'media', mediaId: 7 });
  w.report(guest, { rev: old, position: 5 });
  assert.equal(status(w, guest), 'loading');
  w.report(guest, unloaded);
  w.ready(host);
  assert.deepEqual(waitedFor(w), [guest.id]);
  w.report(guest, { rev: w.latest().rev });
  assert.equal(state(w), PLAYING);
  assert.equal(status(w, guest), 'insync');

  const c = settled();
  c.w.report(c.guest, { cannotPlay: true });
  c.w.cmd(c.host, { type: 'media', mediaId: 9 });
  c.w.cmd(c.host, { type: 'media', mediaId: 7 });
  assert.equal(status(c.w, c.guest), 'loading');
  assert.deepEqual(waitedFor(c.w), [c.host.id, c.guest.id]);

  const b = settled();              // what it said of A before does not count either
  b.w.cmd(b.host, { type: 'media', mediaId: 9 });
  b.w.cmd(b.host, { type: 'media', mediaId: 7 });
  assert.equal(status(b.w, b.guest), 'loading');
  assert.deepEqual(waitedFor(b.w), [b.host.id, b.guest.id]);
});

test('media: a member known to be hidden or blocked is not waited for; cannotPlay was about the old title', () => {
  for (const [flag, waits] of [['hidden', false], ['blocked', false], ['cannotPlay', true]] as const) {
    const { w, host, guest } = party();
    w.report(guest, { [flag]: true });
    w.cmd(host, { type: 'media', mediaId: 8 });
    w.ready(host);
    assert.equal(state(w), waits ? WAITING : PLAYING, flag);
    assert.equal(status(w, guest), waits ? 'loading' : flag);
  }
});

test('a member whose reports freeze 5 s while loading the next title is still waited for', () => {
  const { w, host, guest } = settled();
  w.cmd(host, { type: 'media', mediaId: 8 });
  w.live(1000, [[host, {}], [guest, unloaded]]);
  w.live(5000, [[host, {}]]);
  assert.deepEqual(waitedFor(w), [guest.id]);
  w.ready(guest);
  assert.equal(state(w), PLAYING);
  assert.equal(w.latest().position, 0);
});

test('reports of another title are a sign of life and nothing else', () => {
  const { w, host, guest } = seeking();
  w.ready(host);
  w.live(6000 - 1250, [[host, {}], [guest, { mediaId: 99, hidden: true }]]);
  assert.deepEqual(waitedFor(w), [guest.id], 'neither hidden nor silent');
  assert.equal(status(w, guest), 'insync');
});

// ---- seek and play

test('seek while playing gathers and resumes inside the report that makes everyone ready', () => {
  const { w, host, guest } = party();
  const rev = w.latest().rev;
  w.cmd(host, { type: 'seek', to: 100 });
  const t = w.latest();
  assert.equal(state(w), WAITING);
  assert.deepEqual([t.rev, t.position, t.at], [rev + 1, 100, w.now() + LEAD_MIN]);
  assert.deepEqual(waitedFor(w), [host.id, guest.id]);
  w.advance(300);
  w.ready(host);
  w.skip(40);
  w.ready(guest);
  assert.equal(state(w), PLAYING);
  assert.deepEqual([w.latest().rev, w.latest().position, w.latest().at], [rev + 2, 100, w.now() + LEAD_MIN]);
  w.advance(1150);
  near(w.position(), 101);
});

test('ready: rev, mediaId, loaded, not stalled, 2 s buffered, within 0.15 s', () => {
  const { w, host, guest } = seeking();
  w.ready(host);
  const rev = w.latest().rev;
  const bad: Partial<Report>[] = [{ rev: rev - 1 }, { rev: rev + 1 }, { mediaId: 8 }, { stalled: true },
    { buffered: 1.99 }, { position: 100.16 }, { position: 99.84 }, { buffered: NaN }];
  for (const r of bad) {
    w.report(guest, r);
    assert.equal(state(w), WAITING, JSON.stringify(r));
    assert.deepEqual(waitedFor(w), [guest.id], JSON.stringify(r));
  }
  w.report(guest, { buffered: 2, position: 100.15 });
  assert.equal(state(w), PLAYING);

  const q = seeking();
  q.w.ready(q.host);
  q.w.report(q.guest, { position: 99.85 });
  assert.equal(state(q.w), PLAYING);
});

test('within 2 s of the duration, buffered need not be 2', () => {
  for (const [to, expected] of [[998, PLAYING], [997.9, WAITING]] as const) {
    const { w, host, guest } = party();
    w.cmd(host, { type: 'seek', to });
    w.ready(host);
    w.report(guest, { buffered: 0.1 });
    assert.equal(state(w), expected);
  }
});

test('ended is ready and never stalled, unless the target is behind where it ended', () => {
  const { w, host, guest } = seeking();
  w.ready(host);
  w.report(guest, { ended: true, position: 95, buffered: 0, stalled: true });
  assert.equal(state(w), PLAYING);
  w.live(10_000, [[host, {}], [guest, { ended: true, position: 95, buffered: 0, stalled: true }]]);
  assert.equal(state(w), PLAYING);
  assert.equal(status(w, guest), 'insync');

  const q = seeking();
  q.w.ready(q.host);
  q.w.report(q.guest, { ended: true, position: 700 });
  assert.equal(state(q.w), WAITING, 'it still has to come back');
});

test('seek while paused does not gather; a later Play gathers only if a member is not ready', () => {
  const setup = () => {
    const p = party();
    p.w.cmd(p.host, { type: 'pause' });
    p.w.advance(500);
    p.w.cmd(p.host, { type: 'seek', to: 300 });
    assert.equal(state(p.w), PAUSED);
    p.w.advance(500);
    return p;
  };
  const a = setup();
  a.w.ready(a.host, a.guest);
  a.w.cmd(a.host, { type: 'play' });
  assert.equal(state(a.w), PLAYING);
  assert.equal(a.w.latest().position, 300);

  for (const r of [{ ...slow }, { position: 10 }, { mediaId: 7, rev: 1 }, stalled]) {
    const b = setup();
    b.w.ready(b.host);
    b.w.report(b.guest, r);
    b.w.cmd(b.host, { type: 'play' });
    assert.equal(state(b.w), WAITING, JSON.stringify(r));
    assert.equal(b.w.latest().position, 300);
    b.w.ready(b.host, b.guest);
    assert.equal(state(b.w), PLAYING);
    assert.equal(b.w.latest().position, 300);
  }

  const c = setup();              // no report since the seek, but alive
  c.w.ready(c.host);
  c.w.cmd(c.host, { type: 'play' });
  assert.equal(state(c.w), WAITING);

  const d = setup();              // silent
  d.w.live(3000, [[d.host, {}]]);
  d.w.ready(d.host);
  d.w.cmd(d.host, { type: 'play' });
  assert.equal(state(d.w), PLAYING);

  const e = setup();              // a newcomer that has nothing loaded
  e.w.ready(e.host, e.guest);
  e.w.join('New');
  e.w.cmd(e.host, { type: 'play' });
  assert.equal(state(e.w), PLAYING);
});

test('play after the end waits for everyone to be back at 0', () => {
  const { w, host, guest } = party({ duration: 60 });
  w.cmd(host, { type: 'seek', to: 59 });
  w.ready(host, guest);
  w.advance(2000);
  const ended = { ended: true, position: 60 };
  w.report(host, ended);
  w.report(guest, ended);
  w.cmd(host, { type: 'play' });
  assert.equal(state(w), WAITING);
  assert.equal(w.latest().position, 0);
  w.ready(host, guest);
  assert.equal(state(w), PLAYING);
});

test('the 5 s limit marks the laggard catching up for 60 s, and only the laggard', () => {
  const { w, host, guest } = seeking();
  w.live(4750, [[host, {}], [guest, slow]]);
  assert.equal(state(w), WAITING);
  w.advance(250);
  assert.equal(state(w), PLAYING);
  assert.equal(w.latest().position, 100);
  assert.deepEqual([status(w, host), status(w, guest)], ['insync', 'catchingUp']);
  w.ready(host, guest);
  w.cmd(host, { type: 'seek', to: 200 });
  w.ready(host);
  assert.equal(state(w), PLAYING, 'not waited for');
  w.live(59_750, [[host, {}], [guest, {}]]);
  assert.equal(status(w, guest), 'catchingUp');
  w.live(250, [[host, {}], [guest, {}]]);
  assert.equal(status(w, guest), 'insync');
  w.cmd(host, { type: 'seek', to: 300 });
  w.ready(host);
  assert.equal(state(w), WAITING);
});

test('seek: hidden, blocked, cannotPlay, silent 3 s and disconnected are skipped, and not marked', () => {
  for (const flag of ['hidden', 'blocked', 'cannotPlay', 'loaded']) {
    const { w, host, guest } = seeking();
    w.ready(host);
    w.report(guest, { [flag]: flag !== 'loaded' });
    assert.equal(state(w), PLAYING, flag);
    const p = party();
    p.w.report(p.guest, { [flag]: flag !== 'loaded' });
    p.w.cmd(p.host, { type: 'seek', to: 100 });
    assert.deepEqual(waitedFor(p.w), [p.host.id], flag);
  }
  const gone = seeking();
  gone.w.ready(gone.host);
  gone.w.drop(gone.guest);
  assert.equal(state(gone.w), PLAYING);
  const refreshed = seeking();
  refreshed.w.ready(refreshed.host);
  refreshed.w.back(refreshed.guest);
  assert.equal(state(refreshed.w), PLAYING);
  const quiet = seeking();
  quiet.w.live(2750, [[quiet.host, {}]]);
  assert.equal(state(quiet.w), WAITING);
  quiet.w.live(250, [[quiet.host, {}]]);
  assert.equal(state(quiet.w), PLAYING);
  quiet.w.ready(quiet.guest);
  assert.equal(status(quiet.w, quiet.guest), 'insync');
});

test('all skipped: plays on by the next tick', () => {
  const { w, host, guest } = party();
  w.report(host, { hidden: true });
  w.report(guest, { hidden: true });
  w.cmd(host, { type: 'seek', to: 70 });
  w.advance(250);
  assert.equal(state(w), PLAYING);
  assert.equal(w.latest().position, 70);
});

test('a member that comes to the front during a wait is waited for; a newcomer is not', () => {
  const { w, host, guest } = party();
  w.report(guest, { hidden: true });
  w.cmd(host, { type: 'seek', to: 100 });
  const late = w.join('Late');
  w.report(late, slow);
  w.report(guest, slow);
  w.ready(host);
  assert.deepEqual(waitedFor(w), [guest.id]);
});

// ---- commands while waiting

test('pause while gathering: intent false at the target, and it never resumes', () => {
  const { w, host, guest } = seeking();
  const rev = w.latest().rev;
  w.cmd(host, { type: 'pause' });
  assert.equal(state(w), PAUSED);
  assert.deepEqual([w.latest().rev, w.latest().position], [rev + 1, 100]);
  assert.deepEqual(waitedFor(w), []);
  w.report(guest, { rev });
  w.ready(host, guest);
  w.live(20_000, [[host, {}], [guest, {}]]);
  assert.equal(state(w), PAUSED);
  assert.equal(w.latest().rev, rev + 1);
  assert.equal(status(w, guest), 'insync');
});

test('play while gathering keeps gathering, without a new rev or a new limit', () => {
  const { w, host, guest } = seeking();
  const rev = w.latest().rev;
  w.live(3000, [[host, {}], [guest, slow]]);
  w.cmd(host, { type: 'play' });
  assert.equal(state(w), WAITING);
  assert.equal(w.latest().rev, rev);
  w.live(2000, [[host, {}], [guest, slow]]);
  assert.equal(state(w), PLAYING);
});

test('seek while gathering restarts: new rev, new 5 s, earlier readiness forgotten', () => {
  const { w, host, guest } = seeking();
  w.live(4000, [[host, {}], [guest, slow]]);
  w.cmd(host, { type: 'seek', to: 400 });
  assert.equal(state(w), WAITING);
  assert.equal(w.latest().position, 400);
  assert.deepEqual(waitedFor(w), [host.id, guest.id]);
  w.live(4750, [[host, {}], [guest, slow]]);
  assert.equal(state(w), WAITING);
  w.advance(250);
  assert.equal(state(w), PLAYING);
  assert.equal(w.latest().position, 400);
});

test('seek during a start wait keeps the start limit and its members', () => {
  const { w, host, guest } = lobby();
  w.room.start(host.id);
  w.live(12_000, [[host, {}], [guest, null]]);
  const late = w.join('Late');
  w.report(late, slow);
  w.cmd(host, { type: 'seek', to: 60 });
  assert.equal(w.latest().position, 60);
  assert.deepEqual(waitedFor(w), [host.id, guest.id]);
  w.live(4750, [[host, {}], [late, slow]]);
  assert.equal(state(w), WAITING, 'at least 5 s');
  w.advance(250);
  assert.equal(state(w), PLAYING);
  assert.equal(w.latest().position, 60);

  const early = lobby();
  early.w.room.start(early.host.id);
  early.w.live(2000, [[early.host, {}]]);
  early.w.cmd(early.host, { type: 'seek', to: 60 });
  early.w.live(12_750, [[early.host, {}]]);
  assert.equal(state(early.w), WAITING, 'what is left of 15 s, when that is more');
  early.w.advance(250);
  assert.equal(state(early.w), PLAYING);
});

test('a seek at 14.9 s of a start wait: nobody is marked if all are ready within 5 s', () => {
  const { w, host, guest } = lobby();
  w.room.start(host.id);
  w.live(14_750, [[host, unloaded], [guest, unloaded]]);
  w.advance(150);
  w.cmd(host, { type: 'seek', to: 60 });
  w.live(4750, [[host, slow], [guest, unloaded]]);
  assert.deepEqual(waitedFor(w), [host.id, guest.id]);
  w.ready(host, guest);
  assert.equal(state(w), PLAYING);
  assert.equal(w.latest().position, 60);
  assert.deepEqual([status(w, host), status(w, guest)], ['insync', 'insync']);
});

test('a 12 s start wait followed by a seek at 20 s still waits for the seek', () => {
  const { w, host, guest } = lobby();
  w.room.start(host.id);
  w.live(12_000, [[host, {}], [guest, unloaded]]);
  w.ready(guest);
  assert.equal(state(w), PLAYING);
  w.live(8000, [[host, {}], [guest, {}]]);
  w.cmd(host, { type: 'seek', to: 500 });
  w.live(4750, [[host, {}], [guest, slow]]);
  assert.equal(state(w), WAITING);
});

test('50 presses in a row: the last seek still waits its full limit', () => {
  const { w, host, guest } = party();
  for (let i = 0; i < 50; i++) {
    w.cmd(host, { type: 'seek', to: 10 + i });
    w.live(500, [[host, slow], [guest, slow]]);
  }
  w.cmd(host, { type: 'seek', to: 200 });
  w.live(4750, [[host, {}], [guest, slow]]);
  assert.equal(state(w), WAITING);
  w.ready(guest);
  assert.equal(state(w), PLAYING);
  assert.equal(w.latest().position, 200);
});

test('continue ends the wait, marks nobody, and is nothing without a wait', () => {
  const { w, host, guest } = seeking();
  w.ready(host);
  w.cmd(host, { type: 'continue' });
  assert.equal(state(w), PLAYING);
  assert.equal(w.latest().position, 100);
  assert.equal(status(w, guest), 'insync');
  const rev = w.latest().rev;
  w.cmd(host, { type: 'continue' });
  assert.equal(w.latest().rev, rev);
});

test('a duration learned while waiting is adopted: target, kind and limit stay, and whoever was ready', () => {
  const p = party({ duration: 0 });
  const { w, host, guest } = p;
  w.cmd(host, { type: 'seek', to: 100 });
  w.ready(host);
  w.live(2000, [[host, {}], [guest, slow]]);
  w.ready(host);
  const before = w.latest();
  w.durations.set(7, 5000);
  w.advance(250);
  assert.equal(state(w), WAITING);
  assert.deepEqual([w.latest().rev, w.latest().duration, w.latest().position, w.latest().at],
    [before.rev + 1, 5000, 100, before.at]);
  assert.deepEqual(waitedFor(w), [guest.id]);
  w.report(guest, { rev: before.rev - 1 });
  assert.deepEqual(waitedFor(w), [guest.id]);
  w.report(guest, slow);
  w.ready(host);
  w.advance(2500);
  assert.equal(state(w), WAITING);
  w.advance(250);
  assert.equal(state(w), PLAYING);

  const l = party({ duration: 0 });    // a report of the rev before counts when it comes later, too
  l.w.cmd(l.host, { type: 'seek', to: 100 });
  l.w.ready(l.host);
  l.w.live(4750, [[l.host, {}], [l.guest, slow]]);
  l.w.ready(l.host);
  l.w.durations.set(7, 5000);
  l.w.room.tick();
  l.w.report(l.guest, { rev: l.w.latest().rev - 1 });
  assert.equal(state(l.w), PLAYING);
  assert.equal(status(l.w, l.host), 'insync');

  const q = party({ duration: 0 });    // a target beyond the end moves to it, so nobody is there yet
  q.w.cmd(q.host, { type: 'seek', to: 100 });
  q.w.report(q.host);
  q.w.durations.set(7, 60);
  q.w.advance(250);
  assert.equal(q.w.latest().position, 60);
  q.w.report(q.host, { rev: q.w.latest().rev - 1 });
  assert.deepEqual(waitedFor(q.w), [q.host.id, q.guest.id]);
  q.w.ready(q.host, q.guest);
  assert.equal(state(q.w), PLAYING);
  q.w.advance(500);
  assert.equal(state(q.w), PAUSED);
  assert.equal(q.w.latest().position, 60);
});

test('media and start again while gathering: a new title gets the full 15 s', () => {
  const { w, host, guest } = seeking();
  w.live(4000, [[host, {}], [guest, slow]]);
  w.cmd(host, { type: 'media', mediaId: 8 });
  w.live(14_750, [[host, {}]]);
  assert.equal(state(w), WAITING);
  w.advance(250);
  assert.equal(state(w), PLAYING);
});

// ---- system pauses

test('no home host cancels a wait: paused at the target for good', () => {
  const { w, host, guest: net } = seeking({ guests: [{ name: 'Net', home: false }] });
  w.report(net, slow);
  w.room.leave(host.id);
  assert.equal(state(w), PAUSED);
  assert.equal(w.latest().position, 100);
  assert.deepEqual(w.systems(net), [WAITING_TEXT]);
  w.live(10_000, [[net, {}]]);
  assert.equal(state(w), PAUSED);
  assert.equal(status(w, net), 'insync');
});

test('everyone gone during a wait: plays on, and pauses at the target after 30 s', () => {
  const { w, host, guest } = seeking();
  w.drop(guest);
  w.drop(host);
  assert.equal(state(w), PLAYING);
  w.advance(30_000);
  assert.equal(state(w), PAUSED);
  assert.equal(w.latest().position, 100);
});

// ---- stalls

test('a stall over 1 s makes the room wait at the position where everyone stops', () => {
  const { w, host, guest } = settled();
  const before = w.latest();
  const rev = before.rev;
  w.report(guest, stalled);
  w.advance(750);
  w.report(guest, stalled);
  assert.equal(state(w), PLAYING);
  w.advance(250);
  assert.equal(state(w), WAITING);
  const t = w.latest();
  assert.equal(t.rev, rev + 1);
  assert.equal(t.at, w.now() + LEAD_MIN);
  near(t.position, positionAt(before, t.at), 1e-9);
  w.ready(host);
  assert.deepEqual(waitedFor(w), [guest.id]);
  w.ready(guest);
  assert.equal(state(w), PLAYING);
  assert.equal(w.latest().position, t.position);
});

test('a stall wait does not rewind healthy devices, however long the lead', () => {
  const { w, host, guest } = settled();
  const before = w.latest();
  w.report(host, { rtt: 900 });
  w.report(guest, stalled);
  w.advance(1000);
  assert.equal(state(w), WAITING);
  assert.equal(w.latest().at, w.now() + 900);
  near(w.latest().position, positionAt(before, w.now() + 900), 1e-9);
});

test('a film that ends before a stall wait would take effect just ends', () => {
  for (const [left, waits] of [[1.1, false], [1.2, true]] as const) {
    const { w, host, guest } = party({ duration: 100 });
    w.cmd(host, { type: 'seek', to: 90 });
    w.ready(host, guest);
    const end = w.latest().at + 10_000;
    while (w.now() < end - left * 1000 - 250) { w.advance(250); w.ready(host, guest); }
    w.advance(end - left * 1000 - w.now());
    w.report(guest, stalled);
    w.advance(1000);
    w.room.tick();
    assert.equal(state(w), waits ? WAITING : PLAYING, String(left));
    if (waits) continue;
    w.advance(250);
    assert.equal(state(w), PAUSED);
    assert.deepEqual([w.latest().position, w.latest().at], [100, end]);
    assert.equal(status(w, guest), 'insync');
  }
});

// Nobody who has not played along makes the others wait.

/** Reports `r` for 12 s: the room plays on throughout. Then `who` plays along, stalls again, and is waited for. */
function freezesNobody(w: W, host: Seat, who: Seat, r: Partial<Report>, others: Seat[] = []) {
  const rev = w.latest().rev;
  const rest = [host, ...others].map((s) => [s, {}] as [Seat, Partial<Report>]);
  for (let i = 0; i < 12; i++) {
    w.live(1000, [...rest, [who, r]]);
    assert.equal(w.latest().rev, rev, `${i} s`);
  }
  assert.equal(state(w), PLAYING);
  assert.notEqual(status(w, who), 'catchingUp');
  w.live(1000, [...rest, [who, {}]]);
  w.live(1000, [...rest, [who, stalled]]);
  assert.equal(state(w), WAITING, 'it has played along');
}

test('a new joiner that loads and stalls freezes nobody', () => {
  const { w, host, guest } = settled();
  const c = w.join('C');
  w.report(c, unloaded);
  freezesNobody(w, host, c, stalled, [guest]);
});

test('a refreshed member that stalls freezes nobody', () => {
  const { w, host, guest } = settled();
  w.back(guest);
  w.report(guest, unloaded);
  freezesNobody(w, host, guest, stalled);
});

test('a member that stalled while hidden or blocked freezes nobody when that ends', () => {
  for (const flag of ['hidden', 'blocked']) {
    const { w, host, guest } = settled();
    w.live(10_000, [[host, {}], [guest, { ...stalled, [flag]: true }]]);
    freezesNobody(w, host, guest, stalled);
  }
});

test('a member that stalled while it could not play or was not loaded counts from when that ends', () => {
  for (const r of [{ cannotPlay: true }, { loaded: false }]) {
    const { w, host, guest } = settled();
    w.live(5000, [[host, {}], [guest, { ...stalled, ...r }]]);
    w.report(guest, stalled);
    w.advance(750);
    assert.equal(state(w), PLAYING);
    w.advance(250);
    assert.equal(state(w), WAITING);
  }
});

test('a never-loaded member freezes nobody after Continue, or when it unhides while loading', () => {
  const a = lobby();
  a.w.report(a.host);
  a.w.room.start(a.host.id);
  a.w.live(1000, [[a.host, {}], [a.guest, { ...unloaded, ...stalled }]]);
  a.w.cmd(a.host, { type: 'continue' });
  freezesNobody(a.w, a.host, a.guest, { ...unloaded, ...stalled });
  const b = lobby();
  b.w.report(b.host);
  b.w.report(b.guest, { ...unloaded, hidden: true });
  b.w.room.start(b.host.id);
  b.w.live(5000, [[b.host, {}], [b.guest, { ...unloaded, hidden: true }]]);
  freezesNobody(b.w, b.host, b.guest, { ...unloaded, ...stalled });
});

test('a stall shorter than 1 s, of an inactive member, or in a paused room makes nobody wait', () => {
  const short = settled();
  for (let i = 0; i < 5; i++) {
    short.w.report(short.guest, stalled);
    short.w.advance(750);
    short.w.report(short.guest);
    short.w.advance(250);
  }
  assert.equal(state(short.w), PLAYING);
  for (const r of [{ hidden: true }, { blocked: true }, { cannotPlay: true }, { loaded: false }, { mediaId: 99 }]) {
    const { w, host, guest } = settled();
    w.live(5000, [[host, {}], [guest, { ...stalled, ...r }]]);
    assert.equal(state(w), PLAYING, JSON.stringify(r));
  }
  const gone = settled();
  gone.w.report(gone.guest, stalled);
  gone.w.back(gone.guest);
  gone.w.live(3000, [[gone.host, {}], [gone.guest, {}]]);
  assert.equal(state(gone.w), PLAYING);
  const paused = settled();
  paused.w.cmd(paused.host, { type: 'pause' });
  paused.w.live(5000, [[paused.host, {}], [paused.guest, stalled]]);
  assert.equal(state(paused.w), PAUSED);
});

test('a stall of the old title or the old page does not count for the new one', () => {
  for (const how of ['media', 'back']) {
    const { w, host, guest } = settled();
    w.report(guest, stalled);
    if (how === 'back') w.back(guest);
    else w.cmd(host, { type: 'media', mediaId: 8 });
    w.cmd(host, { type: 'continue' });
    w.live(4000, [[host, {}]]);
    w.report(guest, stalled);
    w.live(4000, [[host, {}], [guest, stalled]]);
    assert.equal(state(w), PLAYING, how);
    w.live(1000, [[host, {}], [guest, {}]]);
    w.report(guest, stalled);
    w.advance(750);
    assert.equal(state(w), PLAYING, how);
    w.advance(250);
    assert.equal(state(w), WAITING, how);
  }
});

test('not within 2 s of a resume', () => {
  const { w, host, guest } = seeking();
  w.ready(host, guest);
  const resume = w.latest().at;
  w.skip(10);
  w.report(guest, stalled);
  while (w.now() < resume + 1750) { w.advance(250); w.report(guest, stalled); }
  assert.equal(state(w), PLAYING);
  w.advance(300);
  assert.equal(state(w), WAITING);
  near(w.latest().at, resume + 2000 + LEAD_MIN, 0);
});

test('a second stall within 60 s is marked instead, and after that the room waits again', () => {
  const { w, host, guest } = settled();
  stallGather(w, guest, [host]);
  assert.equal(state(w), WAITING);
  w.ready(host, guest);
  assert.equal(state(w), PLAYING);
  w.live(10_000, [[host, {}], [guest, {}]]);
  const rev = w.latest().rev;
  w.live(1000, [[host, {}], [guest, stalled]]);
  assert.equal(state(w), PLAYING);
  assert.equal(w.latest().rev, rev);
  assert.equal(status(w, guest), 'catchingUp');
  w.live(20_000, [[host, {}], [guest, stalled]]);
  assert.equal(w.latest().rev, rev);
  w.live(40_000, [[host, {}], [guest, {}]]);
  assert.equal(status(w, guest), 'insync');
  stallGather(w, guest, [host]);
  assert.equal(state(w), WAITING);
});

test('a stall 60 s after the wait it caused is a first stall again', () => {
  const { w, host, guest } = settled();
  stallGather(w, guest, [host]);
  w.ready(host, guest);
  w.live(59_000, [[host, {}], [guest, {}]]);
  stallGather(w, guest, [host]);
  assert.equal(state(w), WAITING);
});

test('stalling on after Continue now is the second stall', () => {
  const { w, host, guest } = settled();
  stallGather(w, guest, [host]);
  w.cmd(host, { type: 'continue' });
  const rev = w.latest().rev;
  w.live(3000, [[host, {}], [guest, stalled]]);
  assert.equal(w.latest().rev, rev);
  assert.equal(status(w, guest), 'catchingUp');
});

test('stall budget: 10 s in 60 s, the third wait only gets the rest, start and seek waits are separate', () => {
  const { w, host, guests } = settled({ guests: ['A', 'B', 'C', 'D', 'E'].map((name) => ({ name })) });
  const [a, b, c, d, e] = guests;
  const all = [host, ...guests];
  const wait = (who: Seat, ms: number) => {
    stallGather(w, who, all.filter((s) => s !== who));
    assert.equal(state(w), WAITING);
    w.live(ms, all.map((s) => [s, s === who ? stalled : {}]));
    const was = state(w);
    w.ready(...all);
    w.live(3000, all.map((s) => [s, {}]));
    return was;
  };
  assert.equal(wait(a, 4000), WAITING);
  assert.equal(wait(b, 4000), WAITING);
  assert.equal(wait(c, 2000), PLAYING, 'only 2 s were left');
  assert.equal(status(w, c), 'insync', 'a shortened wait marks nobody');
  w.ready(...all);
  stallGather(w, d, all.filter((s) => s !== d));
  assert.equal(state(w), PLAYING, 'used up');
  assert.equal(status(w, d), 'insync');
  w.ready(d);
  w.cmd(host, { type: 'seek', to: 300 });
  w.live(4750, all.map((s) => [s, s === d ? slow : {}]));
  assert.equal(state(w), WAITING, 'a seek still waits');
  w.ready(d);
  w.live(40_000, all.map((s) => [s, {}]));
  stallGather(w, e, all.filter((s) => s !== e));
  assert.equal(state(w), WAITING, 'the first waits are over 60 s ago');
});

test('waitForAll clears marks, the memory of a stall, and the budget', () => {
  const { w, host, guests } = settled({ guests: ['A', 'B', 'C'].map((name) => ({ name })) });
  const [a, b, c] = guests;
  const all = [host, ...guests];
  for (const who of [a, b]) {
    stallGather(w, who, all.filter((s) => s !== who));
    w.live(5000, all.map((s) => [s, s === who ? stalled : {}]));
    assert.equal(state(w), PLAYING);
    assert.equal(status(w, who), 'catchingUp');
    w.live(3000, all.map((s) => [s, {}]));
  }
  stallGather(w, c, [host, a, b]);
  assert.equal(state(w), PLAYING);
  w.ready(...all);
  w.clear();
  w.cmd(host, { type: 'waitForAll' });
  assert.deepEqual([status(w, a), status(w, b)], ['insync', 'insync']);
  assert.equal(w.sent('timeline').length, 0);
  assert.equal(w.sent('members').length, 1);
  stallGather(w, a, [host, b, c]);
  assert.equal(state(w), WAITING);
});

test('waitForAll during a wait brings back those catching up', () => {
  const { w, host, guest } = seeking();
  w.live(5000, [[host, {}], [guest, slow]]);
  w.cmd(host, { type: 'seek', to: 200 });
  w.report(guest, slow);
  assert.deepEqual(waitedFor(w), [host.id]);
  w.cmd(host, { type: 'waitForAll' });
  w.ready(host);
  assert.deepEqual(waitedFor(w), [guest.id]);
});

test('three marks in 5 min are permanent until waitForAll; also after a refresh; slower ones are not', () => {
  const run = (pause: number) => {
    const p = party();
    for (let i = 0; i < 3; i++) {
      p.w.ready(p.host, p.guest);
      p.w.cmd(p.host, { type: 'seek', to: 10 });
      p.w.live(5000, [[p.host, {}], [p.guest, slow]]);
      assert.equal(status(p.w, p.guest), 'catchingUp');
      if (i < 2) p.w.live(pause, [[p.host, {}], [p.guest, {}]]);
    }
    p.w.live(61_000, [[p.host, {}], [p.guest, {}]]);
    return p;
  };
  const a = run(61_000);
  assert.equal(status(a.w, a.guest), 'catchingUp');
  a.w.back(a.guest);
  assert.equal(status(a.w, a.guest), 'loading');
  a.w.live(10 * MIN, [[a.host, {}], [a.guest, {}]]);
  assert.equal(status(a.w, a.guest), 'catchingUp');
  a.w.cmd(a.host, { type: 'waitForAll' });
  assert.equal(status(a.w, a.guest), 'insync');
  const b = run(160_000);
  assert.equal(status(b.w, b.guest), 'insync');
});

// ---- a weak device

test('60% member: at most 2 gathers and 10 s of stall waiting per 60 s, others play on', () => {
  const { w, host, guest } = party({ duration: 7200 });
  // Downloads 0.6 s of film a second: plays 5 s from 2 s of buffer, then needs 3.3 s.
  let pos = w.position();
  let buffer = 2;
  let stall = false;
  let rev = -1;
  let t0 = w.now();
  let lastReport = 0;
  w.clear();
  const end = w.now() + 5 * MIN;
  let sawCatchingUp = false;
  while (w.now() < end) {
    w.advance(50);
    const t = w.timelines().filter((x) => x.at <= w.now()).at(-1) ?? w.latest();
    const dt = (w.now() - t0) / 1000;
    t0 = w.now();
    buffer = Math.min(30, buffer + 0.6 * dt);
    const jump = (to: number) => { buffer = Math.max(0, buffer - Math.max(0, to - pos)); pos = to; };
    const was: [boolean, number] = [stall, rev];
    if (t.rev !== rev && Math.abs(positionAt(t, w.now()) - pos) > 0.05) jump(positionAt(t, w.now()));
    rev = t.rev;
    if (t.playing && !stall) {
      const step = Math.min(dt, buffer);
      pos += step;
      buffer -= step;
      if (buffer < 0.01) stall = true;
    }
    if (stall && buffer >= 2) {
      stall = false;
      const behind = positionAt(t, w.now()) - pos;
      if (t.playing && behind > 0.25) jump(positionAt(t, w.now()));
      if (buffer < 0.1) stall = true;
    }
    if (was[0] !== stall || was[1] !== rev || w.now() - lastReport >= 1000) {
      lastReport = w.now();
      w.report(host, { rev });
      w.report(guest, { rev, position: pos, buffered: buffer, stalled: stall });
    }
    if (status(w, guest) === 'catchingUp') sawCatchingUp = true;
  }
  const waits: { from: number; to: number }[] = [];
  for (const e of w.sent('timeline')) {
    const t = e.data as Timeline;
    const open = waits.at(-1);
    if (t.gathering && (!open || open.to !== Infinity)) waits.push({ from: t.at, to: Infinity });
    else if (!t.gathering && open?.to === Infinity) open.to = t.at;
  }
  assert.ok(waits.length >= 1, 'it does stall');
  for (const { from } of waits) {
    const inWindow = waits.filter((x) => x.from >= from && x.from < from + MIN);
    assert.ok(inWindow.length <= 2, JSON.stringify(waits));
    const total = inWindow.reduce((n, x) => n + Math.min(x.to, from + MIN) - x.from, 0);
    assert.ok(total <= 10_000, String(total));
  }
  assert.ok(sawCatchingUp);
  assert.equal(status(w, host), 'insync');
  const waited = waits.reduce((n, x) => n + x.to - x.from, 0);
  near(w.position(), (5 * MIN - waited) / 1000 + 0.85, 1);
});

// ---- status

test('status precedence', () => {
  const { w, host, guest } = party();
  const s = () => status(w, guest);
  w.cmd(host, { type: 'seek', to: 100 });
  w.live(5000, [[host, {}], [guest, slow]]);
  assert.equal(s(), 'catchingUp');
  const flags = { hidden: true, blocked: true, cannotPlay: true };
  w.report(guest, flags);
  assert.equal(s(), 'cannotPlay');
  w.report(guest, { ...flags, cannotPlay: false });
  assert.equal(s(), 'blocked');
  w.report(guest, { hidden: true });
  assert.equal(s(), 'hidden');
  w.report(guest, unloaded);
  assert.equal(s(), 'catchingUp', 'it has loaded this title before');
  w.drop(guest);
  assert.equal(s(), 'reconnecting');
  w.back(guest);
  assert.equal(s(), 'loading');
  w.report(guest, unloaded);
  assert.equal(s(), 'loading');
  w.report(guest);
  assert.equal(s(), 'catchingUp');
  w.cmd(host, { type: 'media', mediaId: 8 });
  assert.equal(s(), 'loading');
  assert.deepEqual(waitedFor(w), [host.id], 'a new title does not end catching up');
});

// ---- time alone, off the grid

test('off the grid: limits, silence and expiry count from their own moments', () => {
  const { w, host, guest } = party();
  w.advance(100);
  w.cmd(host, { type: 'seek', to: 100 });
  const from = w.now();
  w.live(5250, [[host, {}], [guest, slow]]);
  assert.equal(w.latest().at, from + 5000 + LEAD_MIN);
  const marked = from + 5000;
  while (w.now() < marked + 59_000) { w.advance(250); w.ready(host, guest); }
  w.advance(marked + 60_000 - w.now() - 1);
  w.ready(guest);
  assert.equal(status(w, guest), 'catchingUp');
  w.skip(1);
  w.ready(guest);
  assert.equal(status(w, guest), 'insync');

  const q = party();
  q.w.advance(100);
  q.w.cmd(q.host, { type: 'seek', to: 100 });
  q.w.ready(q.host);
  const heard = q.w.now() - 100;
  q.w.live(3000, [[q.host, {}]]);
  assert.equal(q.w.latest().at, heard + 3000 + LEAD_MIN);
});

// ---- the exact timer

/** Lets time pass only by what the room asks for. */
const drive = (w: W, ms: number) => {
  const seen: number[] = [];
  const end = w.now() + ms;
  for (let at = w.room.nextMark(); at !== null && at <= end; at = w.room.nextMark()) {
    assert.ok(at > w.now(), 'later than now');
    w.skip(at - w.now());
    w.room.tick();
    seen.push(at);
  }
  w.skip(end - w.now());
  return seen;
};

test('nextMark: limits, silence, stalls and expiry are asked for and processed at their moment, with the full lead', () => {
  const l = lobby({ tick: Infinity });
  l.w.skip(37);
  l.w.room.start(l.host.id);
  const from = l.w.now();
  assert.ok(drive(l.w, 15_000).includes(from + 15_000));
  assert.equal(state(l.w), PLAYING);
  assert.equal(l.w.now(), from + 15_000);
  assert.equal(l.w.latest().at, l.w.now() + LEAD_MIN);

  const { w, host, guest } = party({ tick: 'marks' });
  w.skip(33);
  w.ready(host, guest);
  w.cmd(host, { type: 'seek', to: 100 });
  w.ready(host);
  let t0 = w.now();
  assert.ok(drive(w, 2900).every((at) => at < t0 + 2900));
  w.ready(host);
  assert.ok(drive(w, 100).includes(t0 + 3000), 'silence');
  assert.equal(w.latest().at, t0 + 3000 + LEAD_MIN);

  drive(w, 2500);
  w.ready(host);
  w.report(guest, stalled);
  t0 = w.now();
  assert.ok(drive(w, 1000).includes(t0 + 1000), 'stall');
  assert.equal(state(w), WAITING);
  for (let i = 0; i < 5; i++) { w.ready(host); w.report(guest, stalled); drive(w, 1000); }
  assert.equal(status(w, guest), 'catchingUp');
  t0 = w.now();
  const asked: number[] = [];
  for (let i = 0; i < 60; i++) { w.ready(host, guest); asked.push(...drive(w, 1000)); }
  assert.ok(asked.includes(t0 + 60_000), 'expiry');
  assert.equal(status(w, guest), 'insync');
});

test('nextMark: seats, lifetimes, the end of the film, broadcasts; null when ended', () => {
  const { w, host, guest } = party({ duration: 60, tick: 'marks' });
  const t = w.latest();
  assert.ok(drive(w, 61_000).includes(t.at + 60_000), 'end of the film');
  assert.deepEqual([w.latest().at, w.latest().position], [t.at + 60_000, 60]);
  w.clear();
  drive(w, 10_000);
  assert.equal(w.sent('timeline').length, 5);
  w.skip(21);
  w.report(guest);                      // moves the signs of life, not the broadcasts
  drive(w, 10_000);
  const sent = w.sent('timeline').map((e) => e.at);
  assert.ok(sent.every((at, i) => i === 0 || at - sent[i - 1] === 2000), String(sent));
  w.drop(host);
  let t0 = w.now();
  assert.ok(drive(w, 30_000).includes(t0 + 30_000), 'release');
  assert.deepEqual(w.hosts(), [guest.id]);
  w.drop(guest);
  t0 = w.now();
  assert.ok(drive(w, 10 * MIN).includes(t0 + 10 * MIN), 'lifetime');
  assert.equal(w.room.status, 'ended');
  assert.equal(w.room.nextMark(), null);
});

test('nextMark: an odd duration ends in one step', () => {
  for (const duration of [59.9997, 60.1 + 0.2, 1 / 3 + 50, 77.77777777777777]) {
    const { w } = party({ duration, tick: 'marks', startPosition: 0.1 });
    drive(w, 80_000);
    assert.equal(w.latest().position, duration);
    assert.equal(state(w), PAUSED);
  }
});

test('nextMark: a healthy server driven by it alone, timers a little late, never looks blocked', () => {
  const { w, host } = lobby({ tick: Infinity });
  w.room.start(host.id);
  const from = w.now();
  while (state(w) === WAITING) {
    const at = w.room.nextMark();
    assert.ok(at !== null && at > w.now());
    w.skip(at - w.now() + 40);
    w.room.tick();
  }
  assert.equal(w.latest().at, from + 15_000 + LEAD_MIN);
});

// ---- a blocked server

test('blocked 4 s: nobody becomes silent, nobody is marked, and the limit moves', () => {
  const { w, host, guest } = seeking();
  w.live(3000, [[host, {}], [guest, slow]]);
  w.skip(4250);
  w.room.tick();
  assert.equal(state(w), WAITING);
  assert.deepEqual(waitedFor(w), [guest.id]);
  w.ready(host, guest);
  assert.equal(state(w), PLAYING);
  assert.equal(status(w, guest), 'insync');
});

test('blocked: a limit due in its first second marks nobody whose report is queued', () => {
  const { w, host, guest } = seeking();
  w.live(4250, [[host, {}], [guest, slow]]);   // the limit is 750 ms into the block
  w.skip(4000);
  w.room.tick();
  assert.deepEqual(waitedFor(w), [guest.id]);
  w.ready(guest);
  assert.equal(state(w), PLAYING);
  assert.equal(status(w, guest), 'insync');
});

test('blocked: a silence due in its first second skips nobody whose report is queued', () => {
  const { w, host, guest } = seeking();
  w.live(2250, [[host, {}]]);                  // the guest would be silent 750 ms into the block
  w.skip(4000);
  w.room.tick();
  assert.deepEqual(waitedFor(w), [guest.id]);
  w.ready(guest);
  assert.equal(state(w), PLAYING);
  assert.equal(status(w, guest), 'insync');
});

test('blocked: limits move by the whole block but one tick, once', () => {
  const { w, host, guest } = seeking();
  w.live(2000, [[host, {}], [guest, slow]]);
  w.skip(4000);                       // 3.75 s of it: the limit is at 8.75 s
  w.report(guest, slow);
  w.report(host);
  w.live(2500, [[host, {}], [guest, slow]]);
  assert.equal(state(w), WAITING);
  w.advance(250);
  assert.equal(state(w), PLAYING);
  assert.equal(status(w, guest), 'catchingUp');
});

test('blocked: whichever call comes first, the members waiting in the queue are still waited for', () => {
  const ways: ((p: ReturnType<typeof party>) => void)[] = [
    (p) => p.w.room.tick(), (p) => p.w.ready(p.host), (p) => p.w.join('X'), (p) => p.w.room.isExpired(),
    (p) => p.w.room.report('nobody', null as never), (p) => p.w.cmd(p.guest, { type: 'pause' }),
  ];
  for (const way of ways) {
    const p = seeking();
    p.w.live(3000, [[p.host, {}], [p.guest, slow]]);
    p.w.skip(4000);
    way(p);
    assert.equal(state(p.w), WAITING);
    assert.ok(waitedFor(p.w).includes(p.guest.id));
  }
});

test('blocked: start limit and its loading members move too', () => {
  const { w, host, guest } = lobby();
  w.room.start(host.id);
  w.live(13_000, [[host, {}]]);
  w.skip(5000);
  w.room.tick();
  assert.deepEqual(waitedFor(w), [guest.id]);
  w.live(750, [[host, {}]]);
  assert.equal(state(w), WAITING);
  w.ready(guest);
  assert.equal(state(w), PLAYING);
});

test('blocked: one stalled report before the block is not a stall of 1 s', () => {
  const { w, host, guest } = settled();
  w.report(guest, stalled);
  w.advance(250);
  w.skip(4000);
  w.room.tick();
  assert.equal(state(w), PLAYING, 'its next reports are still unread');
  w.report(guest, stalled);
  w.advance(500);
  assert.equal(state(w), PLAYING);
  w.advance(250);
  assert.equal(state(w), WAITING, 'a real one is waited for 1 s of ticks in all');
});

test('blocked: the first queued command keeps the lead of the slowest member', () => {
  const { w, host, guest } = party();
  w.report(guest, { rtt: 700 });
  w.skip(6000);
  w.cmd(host, { type: 'pause' });
  assert.equal(w.latest().at, w.now() + 700);
  const idle = party();
  idle.w.report(idle.guest, { rtt: 700 });
  idle.w.advance(6000);
  idle.w.cmd(idle.host, { type: 'pause' });
  assert.equal(idle.w.latest().at, idle.w.now() + LEAD_MIN);
});

test('blocked: seat and role marks do not move', () => {
  const { w, host, guest } = party();
  w.drop(host);
  w.advance(20_000);
  w.skip(9999);
  w.room.tick();
  assert.deepEqual(w.hosts(), [host.id]);
  w.skip(1);
  w.room.tick();
  assert.deepEqual(w.hosts(), [guest.id]);
  w.drop(guest);
  w.skip(30_000);
  w.room.tick();
  assert.equal(state(w), PAUSED);
  w.skip(10 * MIN - 30_000);
  assert.equal(w.room.isExpired(), true);
});

test('an idle healthy server never shifts: silence and limits are exact', () => {
  const { w, host, guest } = party();
  w.advance(1500);                          // nobody reports, ticks go on
  w.cmd(host, { type: 'seek', to: 100 });
  w.advance(1250);
  assert.equal(state(w), WAITING);
  w.advance(250);                           // 3 s after the last reports
  assert.equal(state(w), PLAYING);
  const l = lobby();
  l.w.room.start(l.host.id);
  l.w.advance(14_750);
  assert.equal(state(l.w), WAITING);
  l.w.advance(250);
  assert.equal(state(l.w), PLAYING);
  // Exactly 1 s between settles is not a blocked server.
  const s = lobby({ tick: 1000 });
  s.w.room.start(s.host.id);
  s.w.advance(15_000);
  assert.equal(state(s.w), PLAYING);
  assert.equal(s.w.latest().at, s.w.now() + LEAD_MIN);
});

// ---- random

function random(seed: number) {
  let s = seed;
  return () => {
    s = (s + 0x6d2b79f5) | 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** A report that is mostly good; a member keeps a habit for a while, so stalls and lags last. */
function randomReport(r: () => number, habit: number): Partial<Report> {
  const x = r();
  if (habit < 0.5) return x < 0.9 ? {} : { hidden: true };
  if (habit < 0.65) return stalled;
  if (habit < 0.8) return slow;
  if (habit < 0.86) return unloaded;
  if (habit < 0.9) return { blocked: x < 0.5, hidden: x >= 0.5 };
  if (habit < 0.93) return { mediaId: 999 };
  if (habit < 0.96) return { rev: 1, rtt: x * 900 };
  return { ended: x < 0.5, position: x * 100, cannotPlay: x > 0.9 };
}

interface Act { who?: Seat; type: string; ok?: boolean }

function randomAct(w: W, seats: Seat[], r: () => number): Act {
  const x = r();
  const y = r();
  const who = seats[Math.floor(y * seats.length)];
  const z = r();
  const home = r() < 0.7;
  const cmd = (c: Command) => ({ who, type: c.type, ok: w.cmd(who, c).ok });
  if (!who || (x < 0.02 && seats.length < 5)) {
    try {
      seats.push(w.join('n', home));
    } catch (e) { assert.match(String(e), /party ended/); }
    return { type: 'join' };
  }
  if (x < 0.05) { w.drop(who); return { who, type: 'drop' }; }
  if (x < 0.20) { w.back(who); return { who, type: 'back' }; }
  if (x < 0.203) { w.room.leave(who.id); return { who, type: 'leave' }; }
  if (x < 0.21) { w.room.handOver(who.id, seats[Math.floor(z * seats.length)].id); return { who, type: 'handOver' }; }
  if (x < 0.24) return { who, type: 'start', ok: w.room.start(who.id) };
  if (x < 0.40) return cmd({ type: 'play' });
  if (x < 0.46) return cmd({ type: 'pause' });
  if (x < 0.60) return cmd({ type: 'seek', to: z * 125 - 2 });
  if (x < 0.63) return cmd({ type: 'media', mediaId: 7 + Math.floor(z * 3) });
  if (x < 0.66) return cmd({ type: 'continue' });
  if (x < 0.67) return cmd({ type: 'waitForAll' });
  return { type: 'none' };
}

/** Every seat with its habit reports; some keep silent. */
function chatter(w: W, seats: Seat[], r: () => number, habits: number[], said: (s: Seat, what: Partial<Report>) => void = () => {}) {
  seats.forEach((s, i) => {
    if (habits[i] === undefined || r() < 0.06) habits[i] = r();
    const say = r();
    const what = randomReport(r, habits[i]);
    if (say < 0.6) {
      w.report(s, what);
      said(s, what);
    }
  });
}

test('the same events give the same timeline and statuses with ticks every 250 ms and only at events', () => {
  const seen = { gathering: 0, stallish: 0, catchingUp: 0, start: 0 };
  for (let seed = 1; seed <= 150; seed++) {
    const run = (tick: number | 'marks') => {
      const r = random(seed * 31);
      const w = world({ duration: 120, tick });
      w.durations.set(8, 100);
      w.durations.set(9, 0);
      const seats = [w.join('A'), w.join('B'), w.join('C', seed % 2 > 0)];
      const habits: number[] = [];
      w.room.start(seats[0].id);
      const trace: { t: Timeline; members: unknown; status: string }[] = [];
      for (let i = 0; i < 250; i++) {
        w.advance(Math.floor(r() * 1001));
        w.room.tick(); // the events below are made from what the room shows
        if (r() < 0.3) randomAct(w, seats, r);
        chatter(w, seats, r, habits);
        w.room.tick();
        trace.push({
          t: { ...w.latest(), serverTime: 0 },
          members: w.members().map((m) => [m.id, m.isHost, m.status, m.waitingFor]), status: w.room.status,
        });
      }
      return trace;
    };
    const often = run(250);
    for (const other of [run(Infinity), run(170), run('marks')]) {
      other.forEach((o, i) => {
        near(o.t.position, often[i].t.position, 1e-6);
        assert.deepEqual({ ...o, t: { ...o.t, position: 0 } }, { ...often[i], t: { ...often[i].t, position: 0 } }, `seed ${seed} step ${i}`);
      });
    }
    seen.gathering += often.filter((o) => o.t.gathering).length;
    seen.catchingUp += often.filter((o) => JSON.stringify(o.members).includes('catchingUp')).length;
    seen.stallish += often.filter((o, i) => i && o.t.gathering && often[i - 1].t.playing).length;
  }
  assert.ok(seen.gathering > 3000 && seen.catchingUp > 3000 && seen.stallish > 300, JSON.stringify(seen));
});

test('fuzz: rev, position, gather limits, one host, intent', () => {
  let gathers = 0;
  let longStarts = 0;
  let stallWaits = 0;
  /** What a member said of itself, kept apart from the room: who may make it wait. */
  interface Seen { along: boolean; since: number | null }
  for (let seed = 1; seed <= 50; seed++) {
    const r = random(seed * 104_729);
    const make = () => {
      const w = world({ duration: seed % 3 ? 3000 : 0 });
      const seats = [w.join('A'), w.join('B')];
      w.room.start(seats[0].id);
      const seen = new Map<string, Seen>();
      const inside = (w.room as unknown as { gathering: { caused(id: string, now: number): void } }).gathering;
      const caused = inside.caused.bind(inside);
      // 12a: no seek, play or stall wait marks a member that was still loading when it began.
      type Inner = { wait: { kind: string; from: number; present: Set<string> } | null; expected: Map<string, number>; begin(...a: unknown[]): void; mark(id: string, now: number): void };
      const inner = inside as unknown as Inner;
      const loadersAt = new WeakMap<object, Set<string>>();
      const begin = inner.begin.bind(inner);
      inner.begin = (...a: unknown[]) => {
        begin(...a);
        const wt = inner.wait;
        if (wt && !loadersAt.has(wt)) loadersAt.set(wt, new Set([...wt.present].filter((id) => (inner.expected.get(id) ?? -Infinity) > w.now())));
      };
      const mark = inner.mark.bind(inner);
      inner.mark = (id, at) => {
        const wt = inner.wait;
        if (wt && wt.kind !== 'start') assert.ok(!loadersAt.get(wt)?.has(id), `seed ${seed}: ${wt.kind} wait marked loader ${id} at ${at}`);
        mark(id, at);
      };
      inside.caused = (id, at) => {
        const s = seen.get(id);
        assert.ok(s?.along && s.since !== null && at - s.since >= 1000, `seed ${seed}: ${id} ${JSON.stringify(s)} at ${at}`);
        stallWaits++;
        caused(id, at);
      };
      return { w, seats, seen, titleAt: w.now(), titleRev: 1, habits: [] as number[], intent: true, rev: w.latest().rev, wait: null as null | { from: number; limit: number; rev: number } };
    };
    let g = make();
    g.wait = { from: g.w.now(), limit: 15_250, rev: g.rev };
    const hostHere = () => g.w.members().some((m) => m.isHost && m.socketId !== null);
    const check = (a: Act, before: boolean, where: string) => {
      for (const e of g.w.sent('timeline')) {
        const t = e.data as Timeline;
        assert.ok(t.rev >= g.rev, where);
        assert.ok(Number.isFinite(t.position) && t.position >= 0 && (t.duration <= 0 || t.position <= t.duration), where);
        assert.ok(Number.isFinite(t.at), where);
        assert.ok(!t.gathering || (!t.playing && t.intent), where);
        if (a.ok && (a.type === 'start' || a.type === 'media')) g.titleAt = e.at;
        if (t.rev === g.rev) continue;
        if (t.intent && !g.intent) assert.ok((a.type === 'play' || a.type === 'start') && a.ok, where);
        if (!t.intent && g.intent) {
          const system = !before || !hostHere();
          const ended = t.duration > 0 && t.position === t.duration;
          assert.ok((a.type === 'pause' && a.ok) || ended || system, `${where} ${JSON.stringify(a)}`);
        }
        g.intent = t.intent;
        g.rev = t.rev;
        const old = g.wait;
        if (old) assert.ok(e.at - old.from <= old.limit, `${where} waited ${e.at - old.from}`);
        g.wait = null;
        if (t.gathering) {
          gathers++;
          const startish = a.type === 'start' || a.type === 'media' || (!!old && old.limit > 5250 && (a.type === 'seek' || a.type === 'none'));
          g.wait = { from: e.at, limit: startish ? 15_250 : Math.max(5250, g.titleAt + 15_250 - e.at), rev: t.rev };
        } else if (old && e.at - old.from > 5250) longStarts++;
      }
      if (a.ok && a.type === 'play') assert.equal(g.intent, true, where);
      if (a.ok && a.type === 'pause') assert.equal(g.intent, false, where);
      assert.equal(g.w.latest().intent, g.intent, where);
      if (g.wait) assert.ok(g.w.now() - g.wait.from <= g.wait.limit, `${where} waits on`);
      { // 12a: a seek or play wait past 5 s is held by a present loader that is active and heard from
        const inner = (g.w.room as unknown as { gathering: { wait: { kind: string; from: number; present: Set<string> } | null; expected: Map<string, number> } }).gathering;
        const wt = inner.wait;
        const now = g.w.now();
        if (wt && (wt.kind === 'seek' || wt.kind === 'play') && now - wt.from > 5250) {
          const all = (g.w.room as unknown as { seats: { all(): { id: string; socketId: string | null; heardAt: number; report: Report | null }[] } }).seats.all();
          assert.ok(all.some((m) => wt.present.has(m.id) && (inner.expected.get(m.id) ?? -Infinity) > now && m.socketId !== null
            && !m.report?.hidden && !m.report?.blocked && now < m.heardAt + 3000), `${where}: ${wt.kind} wait held ${now - wt.from} ms by nobody loading`);
        }
      }
      assert.ok(g.w.hosts().length <= 1, where);
      const waiting = waitedFor(g.w);
      if (!g.w.latest().gathering) assert.deepEqual(waiting, [], where);
      else assert.ok(waiting.length > 0, `${where}: waits for nobody`);
      g.w.clear();
    };
    for (let i = 0; i < 2000; i++) {
      if (g.w.room.status === 'ended') {
        g = make();
        g.wait = { from: g.w.now(), limit: 15_250, rev: g.rev };
        g.w.clear();
      }
      const where = `seed ${seed} step ${i}`;
      let before = hostHere();
      if (r() < 0.01) g.w.durations.set(7, 100 + r() * 3000);
      g.w.advance(Math.floor(r() * (r() < 0.02 ? 40_000 : 600)));
      check({ type: 'none' }, before, where);
      before = hostHere();
      const act = randomAct(g.w, g.seats, r);
      if (act.type === 'back' && act.who) g.seen.delete(act.who.id);
      if (act.type === 'media' && act.ok) {
        g.seen.clear();
        g.titleRev = g.w.latest().rev;
      }
      check(act, before, where);
      before = hostHere();
      chatter(g.w, g.seats, r, g.habits, (s, what) => {
        const t = g.w.latest();
        if ((what.mediaId ?? t.mediaId) !== t.mediaId) return;
        const is = g.seen.get(s.id) ?? { along: false, since: null };
        const gone = !!(what.hidden || what.blocked);
        const loaded = what.loaded !== false && (what.rev ?? t.rev) >= g.titleRev;
        const good = loaded && !gone && !what.cannotPlay;
        const stuck = !!what.stalled && !what.ended;
        is.along = !gone && (is.along || (good && !stuck));
        is.since = good && stuck && is.along ? is.since ?? g.w.now() : null;
        g.seen.set(s.id, is);
      });
      check({ type: 'none' }, before, where);
    }
  }
  assert.ok(gathers > 2000 && longStarts > 20 && stallWaits > 200, `${gathers} ${longStarts} ${stallWaits}`);
});

// ---- Task 12a: a wait holds only for whom it should

/** Host, Guest and Observer started; Host and Guest play, Observer still loads, `how` it is. Seek at 2 s. */
function seekSoonAfterStart(how: Partial<Report> | 'silent' | 'drop') {
  const w = world();
  const host = w.join('Host');
  const guest = w.join('Guest');
  const obs = w.join('Observer');
  w.ready(host, guest);
  w.report(obs, how === 'silent' || how === 'drop' ? unloaded : { ...unloaded, ...how });
  w.room.start(host.id);
  const from = w.now();
  w.ready(host, guest);
  if (how === 'drop') w.drop(obs);
  const obsSays = how === 'silent' || how === 'drop' ? null : { ...unloaded, ...how };
  if (state(w) === WAITING) { // the start wait itself waits for the silent loader, as it should
    w.cmd(host, { type: 'continue' });
  }
  assert.equal(state(w), PLAYING);
  w.live(2000, [[host, {}], [guest, {}], [obs, obsSays]]);
  w.cmd(host, { type: 'seek', to: 100 });
  assert.equal(state(w), WAITING);
  return { w, host, guest, obs, from, obsSays };
}

test('12a: a seek soon after start is not held to the long limit by a loader that is hidden, blocked, gone or silent', () => {
  for (const how of [{ hidden: true }, { blocked: true }, 'silent', 'drop'] as const) {
    const { w, host, guest, obs, obsSays } = seekSoonAfterStart(how);
    const name = JSON.stringify(how);
    w.live(4750, [[host, {}], [guest, slow], [obs, obsSays]]);
    assert.equal(state(w), WAITING, name);
    w.advance(250);
    assert.equal(state(w), PLAYING, `${name}: 5 s, not the rest of 15 s`);
  }
});

test('12a: an active loader still holds the seek for the rest of its 15 s', () => {
  const { w, host, guest, obs, from } = seekSoonAfterStart({});
  while (w.now() < from + 14_500) { w.advance(250); w.ready(host); w.report(guest, slow); w.report(obs, unloaded); }
  assert.equal(state(w), WAITING);
  w.advance(from + 15_000 - w.now());
  assert.equal(state(w), PLAYING);
});

test('12a: a loader that hides during the seek no longer holds it past 5 s; one that comes back does again', () => {
  const a = seekSoonAfterStart({});
  a.w.live(1000, [[a.host, {}], [a.guest, slow], [a.obs, unloaded]]);
  a.w.live(3750, [[a.host, {}], [a.guest, slow], [a.obs, { ...unloaded, hidden: true }]]);
  assert.equal(state(a.w), WAITING);
  a.w.advance(250);
  assert.equal(state(a.w), PLAYING);

  const b = seekSoonAfterStart({ hidden: true });
  b.w.live(1000, [[b.host, {}], [b.guest, slow], [b.obs, { ...unloaded, hidden: true }]]);
  b.w.live(6000, [[b.host, {}], [b.guest, slow], [b.obs, unloaded]]);
  assert.equal(state(b.w), WAITING, 'back while still expected: waited for up to its 15 s');
});

test('12a: once every active loader has loaded, the long limit is dropped: 5 s from the seek', () => {
  const { w, host, guest, obs } = seekSoonAfterStart({});
  const seekAt = w.now();
  w.live(2000, [[host, {}], [guest, {}], [obs, unloaded]]);
  w.live(2750, [[host, {}], [guest, {}], [obs, slow]]); // loaded at 2 s, but not ready
  assert.equal(state(w), WAITING);
  w.advance(seekAt + 5000 - w.now());
  assert.equal(state(w), PLAYING);
  w.ready(host, guest, obs);
  assert.equal(status(w, obs), 'insync', 'loading when the wait began: not marked');

  const late = seekSoonAfterStart({});         // loaded after the 5 s: plays on at once
  late.w.live(7000, [[late.host, {}], [late.guest, {}], [late.obs, unloaded]]);
  assert.equal(state(late.w), WAITING);
  late.w.report(late.obs, slow);
  late.w.advance(250);
  assert.equal(state(late.w), PLAYING);
  late.w.ready(late.host, late.guest, late.obs);
  assert.equal(status(late.w, late.obs), 'insync', 'it held the wait by right: not marked');
  assert.equal(status(late.w, late.guest), 'insync');
});

test('12a: a stall wait caused by someone else does not mark a member still loading', () => {
  const w = world();
  const host = w.join('Host');
  const guest = w.join('Guest');
  const c = w.join('C');
  w.ready(host, c);
  w.room.start(host.id);
  w.ready(host, c);
  w.report(guest, unloaded);
  w.cmd(host, { type: 'continue' });
  assert.equal(state(w), PLAYING);
  w.live(3000, [[host, {}], [c, {}], [guest, unloaded]]);
  w.live(1000, [[host, {}], [c, stalled], [guest, unloaded]]);
  assert.equal(state(w), WAITING);
  assert.ok(waitedFor(w).includes(guest.id));
  w.live(5000, [[host, {}], [c, stalled], [guest, unloaded]]);
  assert.equal(state(w), PLAYING);
  w.ready(host, guest);
  assert.equal(status(w, c), 'catchingUp', 'the one that stalled is');
  assert.equal(status(w, guest), 'insync', 'the loader is not');
});

test('12a: a stale report of A saying cannotPlay does not count after A to B to A', () => {
  const { w, host, guest } = settled();
  const old = w.latest().rev;
  w.cmd(host, { type: 'media', mediaId: 9 });
  w.cmd(host, { type: 'media', mediaId: 7 });
  w.report(guest, { rev: old, cannotPlay: true });
  assert.equal(status(w, guest), 'loading');
  w.ready(host);
  assert.deepEqual(waitedFor(w), [guest.id]);
  w.report(guest, { rev: w.latest().rev, cannotPlay: true });
  assert.equal(status(w, guest), 'cannotPlay', 'a report of now still does');
});

test('12a: a stall declined because the film ends first is judged again after a seek back', () => {
  const { w, host, guest } = party({ duration: 100 });
  w.cmd(host, { type: 'seek', to: 90 });
  w.ready(host, guest);
  const end = w.latest().at + 10_000;
  while (w.now() < end - 1100 - 250) { w.advance(250); w.ready(host, guest); }
  w.advance(end - 1100 - w.now());
  w.report(guest, stalled);
  w.advance(1000);
  w.room.tick();
  assert.equal(state(w), PLAYING, 'declined: the film ends first');
  w.cmd(host, { type: 'seek', to: 50 });
  assert.equal(state(w), WAITING);
  w.ready(host);
  w.report(guest, stalled);
  w.cmd(host, { type: 'continue' });
  assert.equal(state(w), PLAYING);
  const rev = w.latest().rev;
  w.live(3000, [[host, {}], [guest, stalled]]);
  assert.equal(state(w), WAITING, 'a stall at the new place');
  assert.equal(w.latest().rev, rev + 1);
});

test('12a: Play right after a duration learned while paused does not gather', () => {
  const { w, host, guest } = party({ duration: 0 });
  w.cmd(host, { type: 'pause' });
  w.ready(host, guest);
  w.durations.set(7, 5000);
  w.advance(250);
  assert.equal(w.latest().duration, 5000);
  assert.equal(state(w), PAUSED);
  w.cmd(host, { type: 'play' });
  assert.equal(state(w), PLAYING, 'everyone was ready at that place');

  const m = party({ duration: 0 });    // a duration that moves the place still gathers
  m.w.cmd(m.host, { type: 'seek', to: 100 });
  m.w.ready(m.host, m.guest);
  m.w.cmd(m.host, { type: 'pause' });
  m.w.ready(m.host, m.guest);
  m.w.durations.set(7, 60);
  m.w.advance(250);
  assert.equal(m.w.latest().position, 60);
  m.w.cmd(m.host, { type: 'play' });
  assert.equal(state(m.w), WAITING);
});
