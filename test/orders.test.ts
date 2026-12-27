import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cases, explore, customCase, parseOrderLink } from '../src/core/orders.ts';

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


test('every custom edit triple converges across all six orderings', () => {
  const outcomes = { orderDependent: 0, agreedButDifferent: 0, matched: 0 };
  for (let a = 0; a <= 10; a++) {
    for (let b = 0; b <= 10; b++) {
      for (let c = 0; c <= 10; c++) {
        const scenario = customCase([a, b, c]);
        const runs = explore(scenario);
        assert.equal(new Set(runs.map(r => r.result.stable)).size, 1);
        const { stable, naive } = runs[0].result;
        // Independently apply all edits to the original five slots. Tied
        // inserts may use either order, but must stay in their original gap.
        const slots = Array.from(scenario.initial);
        const insertions = new Map<number, string[]>();
        for (const edit of scenario.edits) {
          if ('remove' in edit) slots[edit.at] = '';
          else {
            const group = insertions.get(edit.at) ?? [];
            group.push(edit.insert);
            insertions.set(edit.at, group);
          }
        }
        let cursor = 0;
        for (let i = 0; i <= slots.length; i++) {
          const group = insertions.get(i) ?? [];
          assert.equal([...stable.slice(cursor, cursor + group.length)].sort().join(''), group.sort().join(''));
          cursor += group.length;
          if (slots[i]) assert.equal(stable[cursor++], slots[i]);
        }
        assert.equal(cursor, stable.length);
        if (new Set(runs.map(r => r.result.naive)).size > 1) outcomes.orderDependent++;
        else if (stable !== naive) outcomes.agreedButDifferent++;
        else outcomes.matched++;
      }
    }
  }
  assert.deepEqual(outcomes, { orderDependent: 1311, agreedButDifferent: 16, matched: 4 });
});

test('order links accept known examples, bounded steps and complete edit triples', () => {
  assert.deepEqual(parseOrderLink('#orders/custom/2/0-10-5'), {index:3,step:2,picks:[0,10,5]});
  assert.equal(parseOrderLink('#orders/double/0')?.step, 0);
  for (const invalid of ['#orders/custom/1', '#orders/double/5', '#orders/gap/3/1-1-1', '#orders/custom/2/0-11-5', '#orders/custom/1/2-3-4?q']) {
    assert.equal(parseOrderLink(invalid), null);
  }
  assert.throws(() => customCase([1,-1,2]), RangeError);
});

test('all six orders can agree on the wrong deletion', () => {
  for (const run of explore(customCase([1, 1, 1]))) {
    assert.deepEqual(run.result, { stable: 'acde', naive: 'ae' });
  }
});
