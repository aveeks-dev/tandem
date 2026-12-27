import assert from 'node:assert/strict';
import test from 'node:test';
import { Doc } from '../src/core/doc.ts';
import { review } from '../src/core/review.ts';

test('scrubbing a binary snapshot leaves concurrent typing and deletion history intact', () => {
  const local = new Doc('alice');
  const peer = new Doc('bob');
  peer.receive(local.insert(0, '🍎'));
  local.delete(0, 2);
  local.receive(peer.delete(0, 2));
  local.receive(peer.insert(0, '日本'));
  const snapshot = review(local)!;
  assert.equal(snapshot.length, 4);
  assert.equal(snapshot.json, new TextEncoder().encode(JSON.stringify(local.opsSince({}))).length);
  assert.ok(snapshot.binary < snapshot.json);
  local.insert(2, '!');
  assert.equal(snapshot.at(4).text, '日本');
  assert.equal(snapshot.at(1).text, '🍎');
  assert.equal(snapshot.at(2).text, '');
  assert.equal(snapshot.at(3).deleted, 2);
  assert.equal(snapshot.at(3).author, 'bob');
  assert.equal(snapshot.at(4).text, '日本');
  assert.equal(local.text(), '日本!');
  assert.throws(() => snapshot.at(0), RangeError);
});

test('large logs stay live without building a second document', () => {
  const local = new Doc('alice');
  local.insert(0, 'x'.repeat(16001));
  assert.equal(review(local), null);
});
