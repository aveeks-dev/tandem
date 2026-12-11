import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Doc, type Op } from '../src/core/doc.ts';
import { decode, encode } from '../src/core/codec.ts';
import { Rng } from '../src/core/rng.ts';

test('encode/decode round-trips random concurrent histories exactly', () => {
  for (let seed = 1; seed <= 200; seed++) {
    const rng = new Rng(seed);
    const docs = [new Doc('alice'), new Doc('bob'), new Doc('c@rol'.replace('@', '-'))];
    const all: Op[] = [];
    for (let step = 0; step < 80; step++) {
      const d = rng.pick(docs);
      let ops: Op[];
      if (d.length > 0 && rng.chance(0.35)) {
        const at = rng.int(0, d.length - 1);
        ops = d.delete(at, rng.int(1, Math.min(5, d.length - at)));
      } else {
        ops = d.insert(rng.int(0, d.length), rng.pick(['a', 'hello ', 'é', '😀', 'xyz']));
      }
      all.push(...ops);
      if (rng.chance(0.4)) rng.pick(docs).receive(ops);
    }
    const bytes = encode(all);
    assert.deepEqual(decode(bytes), all);
    const replay = new Doc('replay');
    replay.receive(decode(bytes));
    const ref = new Doc('ref');
    ref.receive(all);
    assert.equal(replay.text(), ref.text());
  }
});

test('typed runs and backspace bursts compress to a few bytes per op', () => {
  const doc = new Doc('writer');
  const ops: Op[] = [];
  for (let i = 0; i < 200; i++) ops.push(...doc.insert(doc.length, 'the quick brown fox '));
  for (let i = 0; i < 50; i++) ops.push(...doc.delete(doc.length - 1, 1));
  const bytes = encode(ops);
  assert.ok(bytes.length / ops.length < 1.2, `${(bytes.length / ops.length).toFixed(2)} B/op`);
});

test('decode rejects corrupt input instead of returning garbage', () => {
  const doc = new Doc('a');
  const bytes = encode(doc.insert(0, 'hi'));
  assert.throws(() => decode(bytes.slice(0, bytes.length - 1)));
  assert.throws(() => decode(new Uint8Array([1, 2, 3, 4])));
  const bad = bytes.slice();
  bad[bad.length - 4] = 9; // clobber the record tag region
  assert.throws(() => decode(bad));
});
