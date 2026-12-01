import test from 'node:test';
import assert from 'node:assert/strict';
import { ServerClock } from '../../lib/party/clock';

// A sample with the given round trip and the server `ahead` ms ahead of the local clock.
function sample(c: ServerClock, sent: number, rtt: number, ahead: number, asym = 0.5) {
  const server = sent + rtt * asym + ahead;
  c.add(sent, server, sent + rtt);
}

test('no samples gives null', () => {
  const c = new ServerClock();
  assert.equal(c.now(1000), null);
  assert.equal(c.rtt(), null);
});

test('symmetric 100 ms trip with server 5000 ms ahead', () => {
  const c = new ServerClock();
  sample(c, 1000, 100, 5000);
  assert.ok(Math.abs(c.now(2000)! - 7000) <= 1);
  assert.equal(c.rtt(), 100);
});

test('a 900 ms asymmetric sample does not move a 20 ms one', () => {
  const c = new ServerClock();
  sample(c, 1000, 20, 5000);
  const before = c.now(3000)!;
  sample(c, 2000, 900, 5000, 0.9);
  assert.equal(c.now(3000), before);
});

test('equal round trips: the newest wins', () => {
  const c = new ServerClock();
  sample(c, 1000, 50, 5000);
  sample(c, 2000, 50, 5010);
  assert.ok(Math.abs(c.now(3000)! - 8010) <= 1);
});

test('the 17th sample evicts the first', () => {
  const c = new ServerClock();
  sample(c, 0, 10, 5000); // best, will be evicted
  for (let i = 1; i <= 15; i++) sample(c, i * 100, 100, 6000);
  assert.ok(Math.abs(c.now(2000)! - 7000) <= 1); // still the 10 ms sample (offset 5000)
  sample(c, 2000, 100, 6000); // 17th
  assert.ok(Math.abs(c.now(3000)! - 9000) <= 1); // offset 6000
});

test('invalid samples are ignored', () => {
  const c = new ServerClock();
  c.add(100, 5000, 50); // negative rtt
  c.add(NaN, 5000, 150);
  c.add(100, Infinity, 150);
  assert.equal(c.now(1000), null);
  assert.equal(c.rtt(), null);
});

test('rtt is the median of retained samples', () => {
  const c = new ServerClock();
  sample(c, 0, 10, 0);
  sample(c, 100, 30, 0);
  sample(c, 200, 500, 0);
  assert.equal(c.rtt(), 30);
});

test('reset clears the estimate', () => {
  const c = new ServerClock();
  sample(c, 0, 10, 0);
  c.reset();
  assert.equal(c.now(100), null);
  assert.equal(c.rtt(), null);
});

test('suspicious: first call is false, steady one-second calls are false', () => {
  const c = new ServerClock();
  assert.equal(c.suspicious(1000, 1_000_000), false);
  for (let i = 1; i <= 5; i++) assert.equal(c.suspicious(1000 + i * 1000, 1_000_000 + i * 1000), false);
});

test('suspicious: mono gap over 2000 ms', () => {
  const c = new ServerClock();
  c.suspicious(1000, 1_000_000);
  assert.equal(c.suspicious(3000, 1_002_000), false);
  assert.equal(c.suspicious(5100, 1_004_100), true);
});

test('suspicious: wall advances over 1000 ms more than mono (sleep)', () => {
  const c = new ServerClock();
  c.suspicious(1000, 1_000_000);
  assert.equal(c.suspicious(2000, 1_002_000), false); // exactly 1000 more
  assert.equal(c.suspicious(3000, 1_004_001), true); // 1001 more
});

test('suspicious: a 1 h wall jump is reported once', () => {
  const c = new ServerClock();
  c.suspicious(1000, 1_000_000);
  assert.equal(c.suspicious(2000, 1_000_000 + 3_600_000), true);
  assert.equal(c.suspicious(3000, 1_000_000 + 3_601_000), false);
});

test('suspicious: wall moving backwards is not suspicious', () => {
  const c = new ServerClock();
  c.suspicious(1000, 1_000_000);
  assert.equal(c.suspicious(2000, 1_000_000 - 3_600_000), false);
});

test('suspicious: first call after reset is false', () => {
  const c = new ServerClock();
  c.suspicious(1000, 1_000_000);
  c.reset();
  assert.equal(c.suspicious(900_000, 9_000_000), false);
});

test('contradicts: false without an estimate', () => {
  assert.equal(new ServerClock().contradicts(1000, 999_999), false);
});

test('contradicts only when serverTime is ahead by over 300 ms', () => {
  const c = new ServerClock();
  sample(c, 0, 0, 5000);
  const now = c.now(1000)!; // 6000
  assert.equal(c.contradicts(1000, now - 2000), false); // 2 s late
  assert.equal(c.contradicts(1000, now + 300), false);
  assert.equal(c.contradicts(1000, now + 301), true);
  assert.equal(c.contradicts(1000, now + 2000), true);
});
