import test from 'node:test';
import assert from 'node:assert/strict';
import { NO_PRESSES, answered, press, shown } from '../../lib/party/presses';

const t = (rev: number, intent: boolean) => ({ rev, intent });

test('a press shows until the room answers it', () => {
  let p = press(NO_PRESSES, true, 4);
  assert.equal(shown(p, t(4, false)), true);
  p = answered(p, t(4, false)); // a broadcast of the same rev answers nothing
  assert.equal(shown(p, t(4, false)), true);
  p = answered(p, t(5, true));
  assert.deepEqual(p.list, []);
  assert.equal(shown(p, t(5, true)), true);
});

test('three quick presses: the answer to the first does not confirm the third, and the button never flickers', () => {
  let p = NO_PRESSES;
  p = press(p, true, 4);
  p = press(p, false, 4);
  p = press(p, true, 4);
  const seen: boolean[] = [];
  for (const tl of [t(5, true), t(5, true), t(6, false), t(7, true)]) {
    p = answered(p, tl);
    seen.push(shown(p, tl));
  }
  assert.deepEqual(seen, [true, true, true, true]);
  assert.deepEqual(p.list, []);
});

test('two presses with the same intent as the room had: each is answered by its own rev', () => {
  let p = press(NO_PRESSES, false, 10); // pause
  p = press(p, true, 10); // play
  p = answered(p, t(11, false));
  assert.equal(shown(p, t(11, false)), true, 'the pause answered, the play still shows');
  p = answered(p, t(12, true));
  assert.deepEqual(p.list, []);
});

test('a rev that answers no press (the room starting after a wait) is passed over', () => {
  let p = press(NO_PRESSES, false, 3);
  p = answered(p, t(4, true));
  assert.deepEqual(p.list, [false]);
  assert.equal(shown(p, t(4, true)), false);
  p = answered(p, t(5, false));
  assert.deepEqual(p.list, []);
});

test('the rev counted from is the one of the first press; later presses do not move it', () => {
  let p = press(NO_PRESSES, true, 4);
  p = press(p, false, 6); // the page heard rev 6 meanwhile, but rev 5 and 6 still answer in order
  assert.equal(p.rev, 4);
  p = answered(p, t(5, true));
  p = answered(p, t(6, false));
  assert.deepEqual(p.list, []);
});

test('no timeline: nothing pressed is shown any more', () => {
  const p = answered(press(NO_PRESSES, true, 1), null);
  assert.deepEqual(p.list, []);
  assert.equal(shown(p, null), false);
});
