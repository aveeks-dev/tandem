import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Network } from '../src/core/net.ts';

test('stepping breaks deadline ties in send order and consumes a single copy', () => {
  const net = new Network(['alice', 'bob', 'carol'], 2, {
    minLatency: 80, maxLatency: 80, dupRate: 1,
  });
  net.broadcast('alice', net.doc('alice').insert(0, 'a'));
  assert.equal(net.packets.length, 4);
  assert.equal(net.stepPacket()?.packet.seq, 0);
  assert.equal(net.now, 80);
  assert.equal(net.doc('bob').text(), 'a');
  assert.equal(net.doc('carol').text(), '');
  assert.equal(net.stepPacket()?.changes.length, 0);
  assert.deepEqual(net.advance(0).map(d => d.packet.seq), [2, 3]);
  assert.equal(net.stepPacket(), undefined);
  assert.equal(net.now, 80);
  assert.ok(net.converged());
});

test('a manual repair is scheduled after its counter packet, even at zero latency', () => {
  const net = new Network(['alice','bob'], 7, { minLatency: 0, maxLatency: 0 });
  net.broadcast('alice', net.doc('alice').insert(0, 'late'));
  net.isolate('bob', true);
  assert.equal(net.stepPacket()?.outcome, 'cut');
  net.healAll();
  net.antiEntropy();
  assert.equal(net.stepPacket()?.packet.msg.kind, 'sync');
  assert.equal(net.stepPacket()?.packet.msg.kind, 'sync');
  assert.equal(net.doc('bob').text(), '');
  assert.equal(net.stepPacket()?.packet.msg.kind, 'ops');
  assert.ok(net.converged());
});

test('stepping a randomly delayed broadcast matches batch ordering and loss', () => {
  for (let seed = 1; seed <= 100; seed++) {
    const make = () => {
      const net = new Network(['alice', 'bob', 'carol'], seed, { dropRate: .3, dupRate: .4 });
      for (const author of net.docs.keys()) net.broadcast(author, net.doc(author).insert(0, author));
      return net;
    };
    const batch = make(), one = make();
    const all = batch.advance(1000);
    for (const expected of all) {
      assert.deepEqual(one.stepPacket(), expected);
      assert.equal(one.now, expected.packet.deliverAt);
    }
    assert.deepEqual(one.counters, batch.counters);
    assert.equal(one.packets.length, 0);
  }
});

test('a late version report can trigger a second repair for either peer', () => {
  const totals = new Set<number>();
  for (let seed = 1; seed <= 500; seed++) {
    const net = new Network(['alice', 'bob', 'carol'], seed, { minLatency: 175, maxLatency: 700 });
    const alice = net.doc('alice');
    const initial = alice.insert(0, 'Let’s meet at noon.');
    for (const peer of ['bob', 'carol']) net.doc(peer).receive(initial);
    net.isolate('alice', true);
    net.broadcast('alice', alice.insert(11, 'outside '));
    assert.equal(net.stepPacket()?.outcome, 'cut');
    assert.equal(net.stepPacket()?.outcome, 'cut');
    net.healAll();
    net.antiEntropy();
    let replies = 0, updates = 0;
    while (net.packets.length) {
      const { packet, changes } = net.stepPacket()!;
      if (packet.msg.kind === 'ops') replies++;
      if (changes.length) updates++;
    }
    totals.add(replies);
    if (seed === 1) assert.equal(replies, 2);
    if (seed === 22) assert.equal(replies, 3);
    assert.equal(updates, 2);
    assert.ok(net.converged());
    for (const doc of net.docs.values()) {
      assert.equal(doc.text(), 'Let’s meet outside at noon.');
      assert.equal(doc.appliedCount, initial.length + 8);
    }
  }
  assert.deepEqual([...totals].sort(), [2, 3, 4]);
});
