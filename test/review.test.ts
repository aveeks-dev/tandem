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

test('overlaps distinguish independent deletes from packet retries and equal letters', () => {
  const seed = new Doc('seed').insert(0, 'noon');
  const [alice, bob, carol] = ['alice', 'bob', 'carol'].map(name => {
    const copy = new Doc(name);
    copy.receive(seed);
    return copy;
  });
  const first = alice.delete(1);
  const both = bob.delete(1, 2);
  const second = carol.delete(2);
  alice.receive([...both, ...both, ...second, ...first]);
  const replay = review(alice)!;
  assert.deepEqual(replay.overlaps, [
    { target: '2@seed', unit: 'o', first: 2, again: 3 },
    { target: '3@seed', unit: 'o', first: 3, again: 4 },
  ]);
  for (const [step, text, repeats] of [[4, 'nn', 1], [2, 'non', 0], [3, 'nn', 1]] as const) {
    assert.equal(replay.at(step).text, text);
    assert.equal(replay.at(step).repeats, repeats);
  }
  assert.equal(replay.at(1, '3@seed').index, 2);
  assert.equal(replay.at(2, '3@seed').index, 1);
  assert.equal(replay.at(3, '3@seed').index, null);
  carol.receive(first);
  assert.deepEqual(review(carol)!.overlaps, []);
});

test('three writers deleting the same emoji share two targets and one first removal', () => {
  const seed = new Doc('seed').insert(0, '🍊');
  const reader = new Doc('reader');
  reader.receive(seed);
  for (const name of ['a', 'b', 'c']) {
    const writer = new Doc(name);
    writer.receive(seed);
    reader.receive(writer.delete(0, 2));
  }
  const replay = review(reader)!;
  assert.equal(replay.overlaps.map(x => x.unit).join(''), '🍊🍊');
  assert.deepEqual(replay.overlaps.map(x => [x.first, x.again]), [[2,3], [2,3], [2,4], [2,4]]);
  assert.equal(replay.at(4).deleted, 2);
  assert.equal(replay.at(4).repeats, 2);
});
