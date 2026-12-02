import test from 'node:test';
import assert from 'node:assert/strict';
import { clampDelay, readDelay, writeDelay, DELAY_KEY } from '../../lib/party/delay';

const store = (init: Record<string, string> = {}) => {
  const m = new Map(Object.entries(init));
  return { m, getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => { m.set(k, v); } };
};

test('the delay is -500..500 ms in steps of 50', () => {
  assert.equal(clampDelay(0), 0);
  assert.equal(clampDelay(120), 100);
  assert.equal(clampDelay(130), 150);
  assert.equal(clampDelay(-130), -150);
  assert.equal(clampDelay(900), 500);
  assert.equal(clampDelay(-900), -500);
  assert.ok(Object.is(clampDelay(-10), 0), 'no -0');
  assert.equal(clampDelay(NaN), 0);
  assert.equal(clampDelay(Infinity), 0);
});

test('kept under vidlock_party_delay; anything odd there is 0; storage may be forbidden', () => {
  assert.equal(DELAY_KEY, 'vidlock_party_delay');
  const s = store();
  assert.equal(readDelay(s), 0);
  assert.equal(writeDelay(s, 260), 250);
  assert.equal(s.m.get('vidlock_party_delay'), '250');
  assert.equal(readDelay(s), 250);
  assert.equal(readDelay(store({ vidlock_party_delay: 'x' })), 0);
  assert.equal(readDelay(store({ vidlock_party_delay: '-2000' })), -500);
  const forbidden = { getItem: () => { throw new Error('no'); }, setItem: () => { throw new Error('no'); } };
  assert.equal(readDelay(forbidden), 0);
  assert.equal(writeDelay(forbidden, 75), 100);
  assert.equal(readDelay(null), 0);
});
