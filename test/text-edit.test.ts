import test from 'node:test';
import assert from 'node:assert/strict';
import { Doc } from '../src/core/doc.ts';
import { NaiveDoc } from '../src/core/naive.ts';
import { deletionSpan, textEdit } from '../src/ui/text-edit.ts';

test('diff preserves both halves, even with a shared high or low surrogate', () => {
  for (const from of ['😀', '𐀀', '𐐀', 'a', '']) {
    for (const to of ['😃', '𐀀', '𐐀', 'b', '']) {
      const before = 'Left ' + from + ' right';
      const after = 'Left ' + to + ' right';
      const { start, removed, added } = textEdit(before, after);
      assert.equal(before.slice(0, start) + added + before.slice(start + removed), after);
      if (from !== to) assert.deepEqual({start, removed, added}, {start: 5, removed: from.length, added: to});
    }
  }
});

test('two offline replacements preserve complete emoji after reconnection', () => {
  const a = new Doc('alice');
  const b = new Doc('bob');
  b.receive(a.insert(0, 'x😀y'));
  function replace(doc: Doc, value: string) {
    const edit = textEdit(doc.text(), value);
    return [...doc.delete(edit.start, edit.removed), ...doc.insert(edit.start, edit.added)];
  }
  const first = replace(a, 'x😃y');
  const second = replace(b, 'x😇y');
  b.receive(first);
  a.receive(second);
  assert.equal(a.text(), b.text());
  assert.match(a.text(), /^x(😃😇|😇😃)y$/u);
  a.checkInvariants();
  b.checkInvariants();
});

test('robot deletions expand either edge and baseline authors match textarea offsets', () => {
  assert.deepEqual(deletionSpan('x😀y', 2, 1), {start: 1, length: 2});
  assert.deepEqual(deletionSpan('x😀y', 1, 1), {start: 1, length: 2});
  assert.deepEqual(deletionSpan('😀x😀', 1, 3), {start: 0, length: 5});
  const a = new NaiveDoc('alice');
  const b = new NaiveDoc('bob');
  b.receive(a.insert(0, '😀'));
  b.insert(2, 'B');
  assert.deepEqual(b.authors(), ['alice','alice','bob']);
});
