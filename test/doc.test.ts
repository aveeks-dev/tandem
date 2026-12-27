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
    oneByOne.checkInvariants();
    reference.checkInvariants();
  }
});

test('fuzz: replicas on a lossy, partitioned network always converge', () => {
  const seeds = Number(process.env.FUZZ_SEEDS ?? 2000);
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

test('typing backwards (cursor stays put) never interleaves either', () => {
  const rng = new Rng(11);
  for (let trial = 0; trial < 300; trial++) {
    const a = new Doc('a');
    const b = new Doc('b');
    b.receive(a.insert(0, 'base text here'));
    const at = rng.int(0, a.length);
    const wa = 'PQRSTU'.slice(0, rng.int(2, 6));
    const wb = 'vwxyz'.slice(0, rng.int(2, 5));
    // Each character goes in front of the previous one, like typing with the
    // cursor pinned (or pasting words in reverse).
    const opsA: Op[] = [];
    const opsB: Op[] = [];
    for (let k = wa.length - 1; k >= 0; k--) opsA.push(...a.insert(at, wa[k]));
    for (let k = wb.length - 1; k >= 0; k--) opsB.push(...b.insert(at, wb[k]));
    a.receive(rng.shuffle(opsB));
    b.receive(rng.shuffle(opsA));
    assert.equal(a.text(), b.text());
    assert.ok(a.text().includes(wa) && a.text().includes(wb), a.text());
  }
});

test('the Change stream reproduces text() exactly, so editors stay in sync', () => {
  for (let seed = 1; seed <= 150; seed++) {
    const rng = new Rng(seed);
    const net = new Network(['a', 'b', 'c'], seed, { dropRate: 0.2, dupRate: 0.2, maxLatency: 300 });
    const mirror: Record<string, string> = { a: '', b: '', c: '' };
    const apply = (r: string, changes: { kind: string; index: number; text?: string; length?: number }[]) => {
      for (const c of changes) {
        const s = mirror[r];
        mirror[r] = c.kind === 'insert' ? s.slice(0, c.index) + c.text + s.slice(c.index) : s.slice(0, c.index) + s.slice(c.index + c.length!);
      }
    };
    for (let step = 0; step < 80; step++) {
      const r = rng.pick(['a', 'b', 'c']);
      net.broadcast(r, randomEdit(net.doc(r), rng));
      mirror[r] = net.doc(r).text();
      if (rng.chance(0.1)) net.antiEntropy();
      for (const d of net.advance(rng.int(0, 100))) apply(d.packet.to, d.changes);
    }
    net.healAll();
    for (let round = 0; round < 30 && !net.converged(); round++) {
      for (const d of net.drain()) apply(d.packet.to, d.changes);
      net.antiEntropy();
    }
    for (const d of net.drain()) apply(d.packet.to, d.changes);
    for (const r of ['a', 'b', 'c']) assert.equal(mirror[r], net.doc(r).text(), `seed ${seed} replica ${r}`);
  }
});

test('deep documents (long typed runs) do not overflow the stack', () => {
  const doc = new Doc('a');
  for (let i = 0; i < 50; i++) doc.insert(doc.length, 'x'.repeat(1000));
  doc.checkInvariants();
  assert.equal(doc.snapshot(100).right.length, 1);
  const copy = new Doc('b');
  copy.receive(doc.opsSince({}));
  assert.equal(copy.text(), doc.text());
});

// Count scheduling work directly. Machine load and GC can obscure regressions
// in a wall-clock test. Keep the timing measurements in bench/bench.ts.
function countChecks(doc: Doc) {
  const check = doc['readiness'].bind(doc);
  let calls = 0;
  doc['readiness'] = op => {
    calls++;
    return check(op);
  };
  return () => calls;
}

test('reverse runs check each edit once in bulk and at most twice across packets', () => {
  const src = new Doc('a');
  const ops = src.insert(0, 'y'.repeat(20000));
  const dst = new Doc('b');
  const bulkChecks = countChecks(dst);
  dst.receive([...ops].reverse());
  assert.equal(dst.text(), src.text());
  assert.equal(bulkChecks(), ops.length);

  // A single reversed batch takes the contiguous-run fast path. Split it
  // across packets to actually exercise a long chain of blocked edits.
  const split = new Doc('c');
  const packetChecks = countChecks(split);
  for (let i = ops.length - 1; i > 0; i--) split.receive([ops[i]]);
  assert.equal(split.pendingCount, ops.length - 1);
  assert.equal(packetChecks(), ops.length - 1);
  split.receive([ops[0]]);
  assert.equal(packetChecks(), 2 * ops.length - 1);
  assert.equal(split.pendingCount, 0);
  assert.equal(split.text(), src.text());
  split.checkInvariants();
});

test('blocked duplicates do not re-enter the scheduler', () => {
  const ops = new Doc('a').insert(0, 'abcde');
  const late = new Doc('c');
  const checks = countChecks(late);
  const tail = ops.slice(1, 5);
  for (let i = 0; i < 200; i++) late.receive(tail);
  assert.equal(late.pendingCount, 4);
  assert.equal(checks(), 4);
  late.receive([ops[0]]);
  assert.equal(late.pendingCount, 0);
  assert.equal(checks(), 9);
  assert.equal(late.text(), 'abcde');
});

test('a reused replica id is detected instead of silently diverging', async () => {
  const { ReplicaIdConflict } = await import('../src/core/doc.ts');
  const a1 = new Doc('a');
  const b = new Doc('b');
  b.receive(a1.insert(0, 'hi'));
  const a2 = new Doc('a'); // same id, e.g. after a page reload
  const ops = a2.insert(0, 'NEW');
  assert.throws(() => b.receive(ops), ReplicaIdConflict);
});

test('malformed ops from the wire are rejected', () => {
  const d = new Doc('a');
  const bad: unknown[] = [
    { t: 'ins', id: { r: 'x', c: 1 }, ch: 'XYZ', p: null, s: 1 },
    { t: 'ins', id: { r: 'x', c: 1 }, ch: 'a', p: null, s: 2 },
    { t: 'ins', id: { r: 'x', c: 1 }, ch: 'a', p: { r: 'x', c: 1 }, s: 1 },
    { t: 'del', id: { r: 'x', c: 0 }, target: { r: 'y', c: 1 } },
    { t: 'nope', id: { r: 'x', c: 1 } },
  ];
  for (const op of bad) assert.throws(() => d.receive([op as Op]), TypeError);
});

test('indexed catch-up matches an apply-order scan across interleaved authors and deletes', () => {
  const rng = new Rng(891);
  const writers = ['a', 'b', 'constructor', '__proto__'].map(id => new Doc(id));
  const receiver = new Doc('receiver');
  const log: Op[] = [];
  for (let i = 0; i < 300; i++) {
    const writer = rng.pick(writers);
    const ops = randomEdit(writer, rng);
    log.push(...ops);
    receiver.receive(ops);
    for (const peer of writers) if (peer !== writer) peer.receive(ops);
  }
  const head = receiver.version();
  const versions = [{}, head, { ...head, a: head.a + 100 }];
  for (let i = 0; i < 500; i++) {
    const vector: Record<string, number> = Object.create(null);
    for (const [id, n] of Object.entries(head)) {
      if (i % 2) vector[id] = Math.max(0, n - rng.int(0, 5));
      else if (rng.chance(.8)) vector[id] = rng.int(0, n);
    }
    versions.push(vector);
  }
  for (const v of versions) {
    const expected = log.filter(({ id }) => !Object.hasOwn(v, id.r) || id.c > (v as Record<string, number>)[id.r]);
    assert.deepEqual(receiver.opsSince(v), expected);
  }
});

test('two isolated gaps stay in dependency order across thousands of unrelated edits', () => {
  const a = new Doc('A'), b = new Doc('B'), c = new Doc('C');
  const peer = new Doc('peer');
  const first = a.insert(0, 'x');
  b.receive(first);
  const middle = c.insert(0, 'm'.repeat(4000));
  a.receive(middle);
  peer.receive(middle);
  const last = b.delete(0, 1);
  a.receive(last);
  const missing = a.opsSince(peer.version());
  assert.deepEqual(missing, [...first, ...last]);
  peer.receive(missing);
  assert.equal(peer.pendingCount, 0);
  assert.equal(peer.text(), a.text());
  assert.throws(() => a.opsSince({ A: -1 }), RangeError);
});

test('a stable character ID distinguishes missing, shifted and deleted nodes across copies', () => {
  const first = new Doc('alice'), second = new Doc('bob');
  const base = first.insert(0, 'ab');
  const key = '2@alice';
  assert.equal(second.inspect(key), null);
  second.receive(base);
  const prepend = second.insert(0, '🙂');
  assert.deepEqual(second.inspect(key), { text: 'b', parent: '1@alice', index: 3 });
  assert.equal(first.inspect(key)?.index, 1);
  const deletion = first.delete(1);
  first.receive(prepend);
  second.receive(deletion);
  for (const doc of [first,second]) {
    assert.deepEqual(doc.inspect(key), { text: 'b', parent: '1@alice', index: null });
    assert.equal(doc.inspect('root'), null);
  }
});

test('a delete can wait first for its author and then for a shared foreign target', () => {
  const target = new Doc('origin').insert(0, 'x');
  const dst = new Doc('reader');
  const checks = countChecks(dst);
  const authors = 64;
  for (let i = 0; i < authors; i++) {
    const writer = new Doc('writer' + i);
    const prefix = writer.insert(0, 'a');
    writer.receive(target);
    dst.receive(writer.delete(writer.text().indexOf('x'), 1));
    dst.receive(prefix);
  }
  // Each delete waited for its prefix, then moved to the same node bucket.
  assert.equal(dst.pendingCount, authors);
  assert.equal(checks(), 3 * authors);
  dst.receive(new Doc('noise').insert(0, 'z'.repeat(1000)));
  assert.equal(checks(), 3 * authors + 1000);
  dst.receive(target);
  assert.equal(checks(), 4 * authors + 1001);
  assert.equal(dst.pendingCount, 0);
  assert.equal(dst.length, authors + 1000);
  assert.ok(!dst.text().includes('x'));
  dst.checkInvariants();
});
