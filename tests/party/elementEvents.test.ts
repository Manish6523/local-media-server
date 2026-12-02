import test from 'node:test';
import assert from 'node:assert/strict';
import { ElementEvents } from '../../components/Player/elementEvents';

/** An element as far as listeners go, counting what is attached. */
class FakeElement extends EventTarget {
  attached = 0;
  addEventListener(...a: Parameters<EventTarget['addEventListener']>) { this.attached++; super.addEventListener(...a); }
  removeEventListener(...a: Parameters<EventTarget['removeEventListener']>) { this.attached--; super.removeEventListener(...a); }
}

const setup = () => {
  const heard: string[] = [];
  const events = new ElementEvents<FakeElement>((el) => ({
    play: () => heard.push(`play@${el === a ? 'a' : 'b'}`),
    pause: () => heard.push(`pause@${el === a ? 'a' : 'b'}`),
  }));
  const a = new FakeElement();
  const b = new FakeElement();
  return { heard, events, a, b };
};

test('the listeners are on the element there is now: a new element (another key) moves them, the old one is let go', () => {
  const { heard, events, a, b } = setup();
  events.bind(a);
  assert.equal(a.attached, 2);
  a.dispatchEvent(new Event('play'));
  events.bind(b);
  assert.equal(a.attached, 0, 'nothing left on the detached element');
  assert.equal(b.attached, 2);
  a.dispatchEvent(new Event('pause'));
  b.dispatchEvent(new Event('pause'));
  assert.deepEqual(heard, ['play@a', 'pause@b']);
});

test('the same element again binds nothing anew (an event between would be lost); null lets go', () => {
  const { heard, events, a } = setup();
  events.bind(a);
  events.bind(a);
  assert.equal(a.attached, 2);
  events.bind(null);
  assert.equal(a.attached, 0);
  a.dispatchEvent(new Event('play'));
  assert.deepEqual(heard, []);
  events.bind(a);
  a.dispatchEvent(new Event('play'));
  assert.deepEqual(heard, ['play@a']);
  events.dispose();
  assert.equal(a.attached, 0);
});
