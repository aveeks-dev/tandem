import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Room } from '../src/core/room.ts';

function pair() {
  const wire: unknown[] = [];
  const send = (msg: unknown) => wire.push(structuredClone(msg));
  const a = new Room('tab-000000000001', send);
  const b = new Room('tab-000000000002', send);
  function flush() {
    for (let n = 0; wire.length; n++) {
      assert.ok(n < 30, 'gossip must settle');
      const msg = wire.shift();
      for (const room of [a,b]) room.receive(msg, 100);
    }
  }
  a.connect();
  b.connect();
  flush();
  return { a,b,wire,flush };
}

test('rejoin repairs simultaneous offline edits in both directions', () => {
  const { a,b,wire,flush } = pair();
  a.disconnect();
  flush();
  a.publish(a.doc.insert(0, 'A'));
  b.publish(b.doc.insert(0, 'B'));
  assert.equal(a.status(100).unconfirmed, 1);
  assert.equal(b.status(100).peers, 0);
  wire.length = 0;
  a.connect();
  flush();
  assert.equal(a.doc.text(), 'ABLet’s meet at noon.');
  assert.equal(b.doc.text(), a.doc.text());
  for (const room of [a,b]) {
    assert.equal(room.status(100).confirmed, true);
    assert.equal(room.status(100).unconfirmed, 0);
    assert.equal(room.received, 1);
    assert.equal(room.status(12000).peers, 0);
  }
});

test('missed delivery and duplicate recovery need no persistent state', () => {
  const { a,b,wire,flush } = pair();
  a.publish(a.doc.delete(0, 6));
  wire.length = 0;
  b.pulse();
  wire.push(...wire);
  flush();
  assert.equal(b.doc.text(), a.doc.text());
  assert.equal(b.received, 6);
  assert.equal(a.status(100).confirmed, true);
  assert.equal(a.received, 0);
});

test('a disconnected tab ignores traffic and invalid presence is ignored', () => {
  const { a,b,flush } = pair();
  a.disconnect();
  b.publish(b.doc.insert(0, 'X'));
  flush();
  assert.notEqual(a.doc.text(), b.doc.text());
  a.connect();
  a.receive({kind:'pulse',from:b.doc.replica,version:{starter:-1}}, 100);
  assert.equal(a.status(100).peers, 0);
});

test('receipts advance for partial acknowledgements without trusting stale or future counters', () => {
  const { a,b } = pair();
  const author = a.doc.replica;
  a.publish(a.doc.insert(0, 'ABC'));
  const report = (n: number) => a.receive({
    kind: 'pulse', from: b.doc.replica, version: { ...b.doc.version(), [author]: n },
  }, 101);
  report(2);
  assert.equal(a.status(101).unconfirmed, 1);
  assert.equal(a.status(101).confirmed, false);
  report(1);
  report(99);
  assert.equal(a.status(101).unconfirmed, 1);
  report(3);
  assert.equal(a.status(101).unconfirmed, 0);
  assert.equal(a.status(101).confirmed, true);
});

test('counter snapshots are independent of the room and expire individual peers', () => {
  const { a,b,flush } = pair();
  a.publish(a.doc.insert(0, 'AB'));
  flush();
  a.receive({ kind: 'hello', from: 'tab-000000000003', version: a.doc.version() }, 5000);
  const snapshot = a.copies(5000);
  assert.deepEqual(snapshot.map(copy => copy.id), [a.doc.replica, b.doc.replica, 'tab-000000000003']);
  for (const copy of snapshot) copy.version[a.doc.replica] = 0;
  assert.equal(a.status(5000).confirmed, true);
  assert.deepEqual(a.copies(11000).map(copy => copy.version[a.doc.replica]), [2,2]);
  assert.equal(a.copies(16000).length, 1);
  assert.equal(a.status(16000).confirmed, false);
});

test('a skipped batch is repaired by normal counter exchange and confirmed by a real receipt', () => {
  const { a,b,wire,flush } = pair();
  a.toggleLoss(100);
  a.publish(a.doc.insert(0, 'Hi'));
  assert.deepEqual(a.recovery(), { phase: 'dropped', first: 1, last: 2 });
  assert.equal(wire.length, 0);
  assert.equal(a.sent, 0);
  assert.equal(a.status(100).unconfirmed, 2);
  a.publish(a.doc.insert(2, '!'));
  flush();
  assert.equal(b.doc.pendingCount, 1);
  assert.equal(b.doc.text(), 'Let’s meet at noon.');
  b.pulse();
  a.receive(wire.shift(), 101);
  assert.deepEqual(a.recovery(), { phase: 'resent', first: 1, last: 2, seen: 0, batch: 3 });
  const report = (n: number) => a.receive({
    kind: 'pulse', from: b.doc.replica, version: { ...b.doc.version(), [a.doc.replica]: n },
  }, 102);
  report(99);
  report(1);
  assert.equal(a.recovery().phase, 'resent');
  flush();
  assert.deepEqual(a.recovery(), { phase: 'confirmed', first: 1, last: 2, seen: 0, batch: 3, peer: b.doc.replica });
  assert.equal(b.doc.pendingCount, 0);
  assert.equal(b.received, 3);
  assert.equal(b.doc.text(), 'Hi!Let’s meet at noon.');
  assert.equal(a.status(103).confirmed, true);
});

test('only a local edit consumes an armed loss, and leaving or expiry cancels it', () => {
  const { a,b,wire,flush } = pair();
  a.publish(a.doc.insert(0, 'old'));
  flush();
  a.toggleLoss(100);
  a.receive({ kind: 'pulse', from: b.doc.replica, version: { starter: b.doc.version().starter } }, 101);
  assert.equal(wire.length, 1);
  assert.equal(a.recovery().phase, 'armed');
  a.toggleLoss(101);
  assert.equal(a.recovery().phase, 'idle');
  flush();
  b.pulse();
  flush();
  a.toggleLoss(102);
  assert.equal(a.recovery().phase, 'armed');
  a.status(12000);
  assert.equal(a.recovery().phase, 'idle');
  a.toggleLoss(12000);
  assert.equal(a.recovery().phase, 'idle');
  b.pulse();
  flush();
  a.toggleLoss(100);
  b.disconnect();
  flush();
  assert.equal(a.recovery().phase, 'idle');
  a.publish(a.doc.insert(0, 'X'));
  assert.equal(wire.length, 1);
});

test('a skipped deletion survives disconnect and a lost repair without duplicating work', () => {
  const { a,b,wire,flush } = pair();
  a.toggleLoss(100);
  a.publish(a.doc.delete(0, 6));
  b.pulse();
  a.receive(wire.shift(), 101);
  wire.length = 0;
  a.disconnect();
  flush();
  a.connect();
  flush();
  assert.equal(a.recovery().phase, 'confirmed');
  assert.equal(b.doc.text(), a.doc.text());
  assert.equal(b.received, 6);
});
