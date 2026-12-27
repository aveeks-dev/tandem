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

test('offline phrase inserts keep the same parent as the text moves', () => {
  const frames = replay('meeting');
  const tracked = frames.map(frame => frame.characters.find(c => c.key === '1@bob'));
  assert.deepEqual(tracked.map(c => c?.bob), [undefined, undefined, 11, 19, 19]);
  assert.deepEqual(tracked.map(c => c?.alice), [undefined, undefined, null, null, 19]);
  const final = frames.at(-1)!;
  assert.equal(final.tandem.alice, 'Let’s meet outside at noon today.');
  assert.equal(final.tandem.bob, final.tandem.alice);
  assert.equal(final.naive.alice, 'Let’s meet at noon outside today.');
  assert.equal(final.naive.bob, final.tandem.bob);
  for (const key of ['1@alice', '1@bob']) {
    assert.equal(final.characters.find(c => c.key === key)?.parent, '12@seed');
  }
  for (const frame of frames) {
    for (const c of frame.characters) {
      for (const peer of ['alice', 'bob'] as const) {
        if (c[peer] !== null) assert.equal(frame.tandem[peer][c[peer]], c.text);
      }
    }
  }
});
