import { test } from 'node:test';
import assert from 'node:assert/strict';
import { agreement } from '../src/core/agreement.ts';
import { Doc } from '../src/core/doc.ts';
import { NaiveDoc } from '../src/core/naive.ts';

test('equal text and version maxima can hide skipped naive operations', () => {
  const a = new NaiveDoc('a'), b = new NaiveDoc('b');
  const insert = a.insert(0, 'a');
  const undo = a.delete(0);
  b.receive(undo);
  b.receive(insert);
  assert.equal(a.text(), b.text());
  assert.deepEqual(a.version(), b.version());
  assert.equal(agreement([a,b]).phase, 'skipped');
  assert.deepEqual(agreement([a,b]).skipped, [0,1]);
});

test('a waiting delete is buffered until its insert arrives', () => {
  const a = new Doc('a'), b = new Doc('b');
  const insert = a.insert(0, 'a');
  const undo = a.delete(0);
  b.receive(undo);
  const pending = agreement([a,b]);
  assert.equal(pending.phase, 'syncing');
  assert.equal(pending.held, 1);
  assert.equal(pending.gaps, 0);
  b.receive(insert);
  b.receive(insert);
  assert.equal(agreement([a,b]).phase, 'agreed');
  assert.deepEqual(agreement([a,b]).applied, [2,2]);
});

test('concurrent index edits can diverge even with complete logs', () => {
  const a = new NaiveDoc('a'), b = new NaiveDoc('b');
  const x = a.insert(0, 'x'), y = b.insert(0, 'y');
  a.receive(y);
  b.receive(x);
  const result = agreement([a,b]);
  assert.equal(result.phase, 'diverged');
  assert.equal(result.gaps, 0);
  assert.equal(result.distinct, 2);
});
