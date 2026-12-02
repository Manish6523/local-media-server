import test from 'node:test';
import assert from 'node:assert/strict';
import { FinalSaveGate } from '../../components/Player/finalSave';

test('leaving says it several times (hidden, pagehide, unmount): one request within 1 s at the same position', () => {
  const g = new FinalSaveGate();
  assert.equal(g.pass(120.0, 1000), true);
  assert.equal(g.pass(120.0, 1100), false);
  assert.equal(g.pass(120.2, 1900), false);
  assert.equal(g.pass(120.2, 2100), true, 'after the window a save goes again');
});

test('another position is another save, at once (a pause elsewhere, then leaving)', () => {
  const g = new FinalSaveGate();
  assert.equal(g.pass(50, 0), true);
  assert.equal(g.pass(80, 10), true);
  assert.equal(g.pass(80, 20), false);
  assert.equal(g.pass(79, 30), true);
});
