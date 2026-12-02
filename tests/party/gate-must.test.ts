// What must hold before the reliability gate can pass (Task 12, controller's additions): a seek soon after the start
// waits only for active loaders and only while they load; a stall of someone else marks no expected loader. All three
// fail on 35d6d50 (before 19d7e97) and pass after it.
import test from 'node:test';
import assert from 'node:assert/strict';
import type { Report } from '../../lib/party/protocol';
import { world, type Seat } from './world';

type W = ReturnType<typeof world>;
const slow: Partial<Report> = { buffered: 0.5 };
const stalled: Partial<Report> = { stalled: true, buffered: 0 };
const unloaded: Partial<Report> = { loaded: false, buffered: 0 };
const state = (w: W) => { const t = w.latest(); return [t.playing, t.gathering, t.intent].map((v) => (v ? 'T' : 'F')).join(''); };
const PLAYING = 'TFT';
const WAITING = 'FTT';
const status = (w: W, s: Seat) => w.member(s)?.status;

/** A lobby of a host and these guests, nothing loaded yet. */
function lobby(...guests: string[]) {
  const w = world();
  const host = w.join('Host');
  return { w, host, guests: guests.map((g) => w.join(g)) };
}

// allowLoading counts only active expected members: hidden, blocked or unplayable ones are nobody to wait for, so they
// cannot give a seek the rest of their 15 s.
test('a seek soon after the start does not wait 15 s for a hidden, blocked or unplayable member still loading', () => {
  for (const how of ['hidden', 'blocked', 'cannotPlay'] as const) {
    const { w, host, guests: [away] } = lobby('Away');
    w.report(away, { ...unloaded, [how]: true });
    w.room.start(host.id);
    w.ready(host);
    assert.equal(state(w), PLAYING, `${how}: the start does not wait for it`);
    w.advance(1000);
    w.cmd(host, { type: 'seek', to: 100 });
    w.live(4750, [[host, slow], [away, { ...unloaded, [how]: true }]]);
    assert.equal(state(w), WAITING, how);
    w.advance(250);
    assert.equal(state(w), PLAYING, `${how}: the seek plays on at its own 5 s`);
  }
});

// Once an expected member has loaded, it is a member like any other: the long deadline it gave a seek is dropped.
test('a seek soon after the start goes back to 5 s once the member it was extended for has loaded', () => {
  const { w, host, guests: [guest] } = lobby('Guest');
  w.room.start(host.id);
  w.ready(host);
  w.cmd(host, { type: 'continue' });
  assert.equal(state(w), PLAYING);
  w.advance(1000);
  const from = w.now();
  w.cmd(host, { type: 'seek', to: 100 });
  w.live(1000, [[host, {}], [guest, unloaded]]);
  assert.equal(state(w), WAITING, 'it still loads: the seek waits for it');
  // Loaded now, but not ready at the target.
  while (w.now() < from + 4750) w.live(250, [[host, {}], [guest, slow]]);
  assert.equal(state(w), WAITING);
  w.live(500, [[host, {}], [guest, slow]]);
  assert.equal(state(w), PLAYING, 'at the seek\'s own 5 s, not at the 15 s of the start');
});

// A stall wait is about the member that stalled. An expected member still loading may hold it, but is not marked when
// the wait runs out: it had no fair chance, and the stall was not its doing.
test('a stall of someone else marks no expected member that is still loading', () => {
  const { w, host, guests: [late, staller] } = lobby('Late', 'Staller');
  w.ready(host, staller);
  w.room.start(host.id);
  w.ready(host, staller);
  w.cmd(host, { type: 'continue' }); // Late still loads
  assert.equal(state(w), PLAYING);
  w.live(2000, [[host, {}], [staller, {}], [late, unloaded]]);
  w.live(1000, [[host, {}], [staller, stalled], [late, unloaded]]);
  w.live(1000, [[host, {}], [staller, stalled], [late, unloaded]]);
  assert.equal(state(w), WAITING, 'the stall makes the room wait');
  w.live(5000, [[host, {}], [staller, stalled], [late, unloaded]]);
  assert.equal(state(w), PLAYING, 'the stall wait has run out');
  w.ready(host, staller, late);
  assert.notEqual(status(w, late), 'catchingUp', 'not marked for a stall of someone else');
  w.cmd(host, { type: 'seek', to: 200 });
  w.ready(host, staller);
  w.report(late, slow);
  assert.equal(state(w), WAITING, 'and the next seek waits for it');
});
