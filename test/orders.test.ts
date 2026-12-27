import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cases, explore } from '../src/core/orders.ts';

for (const [i, scenario] of cases.entries()) {
  test('all delivery orders: ' + scenario.title, () => {
    const runs = explore(scenario);
    assert.equal(new Set(runs.map(r => r.order.join())).size, 6);
    assert.equal(new Set(runs.map(r => r.result.stable)).size, 1);
    assert.ok(new Set(runs.map(r => r.result.naive)).size > 1);
    for (const { frames, result } of runs) {
      assert.equal(frames[1].naive, frames[1].stable);
      if (i === 0) {
        assert.equal(new Set(runs.map(r => r.result.naive)).size, 6);
        assert.deepEqual(result.stable.split(' ').sort(), ['Pack', 'eggs,', 'milk', 'rice,', 'tea,']);
      } else {
        assert.equal(result.stable, i === 1 ? 'Xacde' : '');
      }
    }
  });
}
