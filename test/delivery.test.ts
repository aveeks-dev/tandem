import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Doc, ReplicaIdConflict, type Op } from '../src/core/doc.ts';
import { NaiveDoc } from '../src/core/naive.ts';
import { agreement } from '../src/core/agreement.ts';

function unchanged(doc: Doc, batch: Op[]) {
  const before = { version: doc.version(), stats: doc.stats, text: doc.text() };
  assert.throws(() => doc.receive(batch), ReplicaIdConflict);
  assert.deepEqual({ version: doc.version(), stats: doc.stats, text: doc.text() }, before);
  doc.checkInvariants();
}

test('a conflicting prefix cannot leave a successfully applied suffix', () => {
  const receiver = new Doc('reader');
  receiver.receive(new Doc('a').insert(0, 'hi'));
  unchanged(receiver, new Doc('a').insert(0, 'NEW'));
  assert.equal(receiver.text(), 'hi');
});

test('overlapping delete IDs must agree on the target and type', () => {
  const author = new Doc('a');
  const [a,b] = author.insert(0, 'ab');
  const [del] = author.delete(0);
  unchanged(author, [{ t: 'del', id: del.id, target: b.id }]);
  unchanged(author, [{ t: 'del', id: b.id, target: a.id }]);
  unchanged(author, [{ t: 'ins', id: del.id, p: null, s: 1, ch: 'x' }]);
  assert.deepEqual(author.receive([structuredClone(del)]), []);
});

test('a conflict in one batch or against a buffered edit rejects the whole delivery', () => {
  const doc = new Doc('reader');
  const [a,b] = new Doc('a').insert(0, 'ab');
  const other = new Doc('a').insert(0, 'ac')[1];
  unchanged(doc, [a,b,other]);
  doc.receive([b]);
  unchanged(doc, [other,a]);
  assert.equal(doc.pendingCount, 1);
  doc.receive([a,b,b]);
  assert.equal(doc.text(), 'ab');
  assert.equal(doc.pendingCount, 0);
});

test('a partially restored author cannot reuse a pending ID', () => {
  const [a,b] = new Doc('a').insert(0, 'ab');
  const restored = new Doc('a');
  restored.receive([b]);
  assert.throws(() => restored.insert(0, 'xx'), ReplicaIdConflict);
  restored.receive([a]);
  assert.equal(restored.insert(2, 'c')[0].id.c, 3);
  assert.equal(restored.text(), 'abc');
});

test('replica names are data even when they match object property names', () => {
  for (const name of ['constructor', 'toString', '__proto__']) {
    const a = new Doc(name), b = new Doc('peer');
    assert.equal(agreement([a,b]).total, 0);
    a.insert(0, 'OK');
    b.receive(a.opsSince({}));
    assert.equal(b.text(), 'OK');
    assert.equal(b.version()[name], 2);
    assert.equal(agreement([a,b]).phase, 'agreed');
    const naive = new NaiveDoc(name);
    naive.insert(0, 'x');
    assert.equal(naive.opsSince({}).length, 1);
  }
});
