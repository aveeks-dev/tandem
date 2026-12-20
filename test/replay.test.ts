import { test } from 'node:test';
import assert from 'node:assert/strict';
import { replay } from '../src/core/replay.ts';

test('reverse delivery buffers a dependent operation and releases it on receipt of its anchor', () => {
  const frames = replay('dependency');
  assert.deepEqual(frames[3].tandem, {alice:'AB', bob:'', heldByBob:1});
  assert.deepEqual(frames[4].tandem, {alice:'AB', bob:'AB', heldByBob:0});
  assert.equal(frames[4].naive.bob, 'B');
});

test('crossing same-index inserts converge only with stable character IDs', () => {
  const frame = replay('collision').at(-1)!;
  assert.equal(frame.tandem.alice, frame.tandem.bob);
  assert.deepEqual([...frame.tandem.alice].sort(), ['A','B']);
  assert.equal(frame.naive.alice, 'BA');
  assert.equal(frame.naive.bob, 'AB');
  assert.deepEqual(replay('collision').at(-1), frame);
});
