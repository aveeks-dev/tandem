import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Doc, type Op } from '../src/core/doc.ts';
import { Network } from '../src/core/net.ts';
import { Rng } from '../src/core/rng.ts';

const ALPHABET = 'abcdefghijklmnopqrstuvwxyz ';

function randomEdit(doc: Doc, rng: Rng): Op[] {
  if (doc.length > 0 && rng.chance(0.35)) {
    const at = rng.int(0, doc.length - 1);
    const len = rng.int(1, Math.min(4, doc.length - at));
    return doc.delete(at, len);
  }
  const at = rng.int(0, doc.length);
  let text = '';
  for (let i = rng.int(1, 6); i > 0; i--) text += rng.pick([...ALPHABET]);
  return doc.insert(at, text);
}

test('a single replica behaves exactly like a string', () => {
  const rng = new Rng(42);
  const doc = new Doc('a');
  let model = '';
  for (let i = 0; i < 5000; i++) {
    if (model.length > 0 && rng.chance(0.4)) {
      const at = rng.int(0, model.length - 1);
      const len = rng.int(1, Math.min(8, model.length - at));
      doc.delete(at, len);
      model = model.slice(0, at) + model.slice(at + len);
    } else {
      const at = rng.int(0, model.length);
      const text = 'xyz'.slice(0, rng.int(1, 3));
      doc.insert(at, text);
      model = model.slice(0, at) + text + model.slice(at);
    }
    assert.equal(doc.length, model.length);
  }
  assert.equal(doc.text(), model);
  doc.checkInvariants();
});

test('two people typing at the same spot never interleave', () => {
  for (const base of ['', 'hello world']) {
    const a = new Doc('alice');
    const b = new Doc('bob');
    b.receive(a.insert(0, base));
    const at = Math.floor(base.length / 2);
    // Both type a word at the same cursor before either hears from the other.
    const opsA = a.insert(at, 'apple');
    const opsB = b.insert(at, 'BANANA');
    a.receive(opsB);
    b.receive(opsA);
    assert.equal(a.text(), b.text());
    const middle = a.text().slice(at, at + 11);
    assert.ok(middle === 'appleBANANA' || middle === 'BANANAapple', `interleaved: ${a.text()}`);
  }
});

test('typing in bursts stays together even when cursors collide repeatedly', () => {
  const rng = new Rng(7);
  for (let trial = 0; trial < 200; trial++) {
    const a = new Doc('a');
    const b = new Doc('b');
    const seed = a.insert(0, 'the quick brown fox');
    b.receive(seed);
    const at = rng.int(0, a.length);
    const wordA = 'XXXXXXXX'.slice(0, rng.int(2, 8));
    const wordB = 'yyyyyyyy'.slice(0, rng.int(2, 8));
    const opsA = a.insert(at, wordA);
    const opsB = b.insert(at, wordB);
    // Deliver in a random order, one op at a time, with duplicates.
    const toA = rng.shuffle([...opsB, ...opsB.slice(0, 2)]);
    const toB = rng.shuffle([...opsA, ...opsA.slice(0, 2)]);
    for (const op of toA) a.receive([op]);
    for (const op of toB) b.receive([op]);
    assert.equal(a.text(), b.text());
    assert.ok(a.text().includes(wordA) && a.text().includes(wordB), a.text());
  }
});

test('concurrent deletes of the same text are harmless', () => {
  const a = new Doc('a');
  const b = new Doc('b');
  b.receive(a.insert(0, 'abcdef'));
  const da = a.delete(1, 3);
  const db = b.delete(2, 3);
  a.receive(db);
  b.receive(da);
  assert.equal(a.text(), 'af'); // union of both deletes: "bcde"
  assert.equal(b.text(), 'af');
});

test('an insert next to a concurrently deleted character still lands', () => {
  const a = new Doc('a');
  const b = new Doc('b');
  b.receive(a.insert(0, 'abc'));
  const del = a.delete(1, 1); // remove "b"
  const ins = b.insert(2, 'Z'); // "abZc", attached to "b"
  a.receive(ins);
  b.receive(del);
  assert.equal(a.text(), 'aZc');
  assert.equal(b.text(), 'aZc');
});

test('ops applied in any order give the same document', () => {
  const rng = new Rng(99);
  for (let trial = 0; trial < 100; trial++) {
    const net = new Network(['a', 'b', 'c'], trial + 1);
    const all: Op[] = [];
    for (let step = 0; step < 60; step++) {
      const r = rng.pick(['a', 'b', 'c']);
      const ops = randomEdit(net.doc(r), rng);
      all.push(...ops);
      // Sometimes share with one random peer so later ops depend on earlier
      // ones from other replicas.
      if (rng.chance(0.3)) net.doc(rng.pick(['a', 'b', 'c'])).receive(ops);
    }
    const reference = new Doc('ref');
    reference.receive(all);
    const shuffled = new Doc('shuffled');
    shuffled.receive(rng.shuffle([...all]));
    const oneByOne = new Doc('one-by-one');
    for (const op of rng.shuffle([...all]).reverse()) oneByOne.receive([op]);
    assert.equal(shuffled.text(), reference.text());
    assert.equal(oneByOne.text(), reference.text());
    assert.equal(shuffled.pendingCount, 0);
    shuffled.checkInvariants();
  }
});

test('fuzz: replicas on a lossy, partitioned network always converge', () => {
  const seeds = Number(process.env.FUZZ_SEEDS ?? 300);
  let maxRounds = 0;
  for (let seed = 1; seed <= seeds; seed++) {
    const rng = new Rng(seed * 7919);
    const names = ['a', 'b', 'c', 'd', 'e'].slice(0, rng.int(2, 5));
    const net = new Network(names, seed, {
      minLatency: 5,
      maxLatency: rng.int(10, 400),
      dropRate: rng.range(0, 0.4),
      dupRate: rng.range(0, 0.3),
    });
    for (let step = 0; step < 120; step++) {
      const roll = rng.next();
      if (roll < 0.05) {
        net.setCut(rng.pick(names), rng.pick(names), rng.chance(0.6));
      } else if (roll < 0.1) {
        net.antiEntropy();
      } else {
        const r = rng.pick(names);
        net.broadcast(r, randomEdit(net.doc(r), rng));
      }
      net.advance(rng.int(0, 120));
    }
    net.healAll();
    maxRounds = Math.max(maxRounds, net.settle());
    const texts = names.map((r) => net.doc(r).text());
    assert.ok(texts.every((t) => t === texts[0]), `seed ${seed} diverged`);
    for (const r of names) net.doc(r).checkInvariants();
  }
  // With up to 40% packet loss each round can lose messages; it still settles quickly.
  assert.ok(maxRounds <= 20, `needed ${maxRounds} gossip rounds`);
});

test('the naive index protocol really does diverge (the demo is honest)', async () => {
  const { NaiveDoc } = await import('../src/core/naive.ts');
  let diverged = 0;
  for (let seed = 1; seed <= 50; seed++) {
    const rng = new Rng(seed);
    const net = new Network(['a', 'b', 'c'], seed, { minLatency: 50, maxLatency: 400 }, (r) => new NaiveDoc(r));
    for (let step = 0; step < 60; step++) {
      const r = rng.pick(['a', 'b', 'c']);
      const doc = net.doc(r);
      net.broadcast(r, doc.insert(rng.int(0, doc.length), rng.pick(['x', 'yy', 'zzz'])));
      net.advance(rng.int(0, 80));
    }
    net.drain();
    if (!net.converged()) diverged++;
  }
  assert.ok(diverged > 40, `naive diverged in only ${diverged}/50 runs`);
});
