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

test('the post-edit caret distinguishes every identical occurrence and gap', () => {
  for (const unit of ['o', ' ', '\n', '🍎', 'ab', 'に']) {
    for (let count = 1; count <= 12; count++) {
      const from = '[' + unit.repeat(count) + ']';
      const longer = '[' + unit.repeat(count + 1) + ']';
      for (let i = 0; i <= count; i++) {
        const start = 1 + i * unit.length;
        assert.deepEqual(textEdit(longer, from, start), { start, removed: unit.length, added: '' });
        assert.deepEqual(textEdit(from, longer, start + unit.length), { start, removed: 0, added: unit });
      }
    }
  }
});

test('a stale or invalid caret cannot split a surrogate pair or change the result', () => {
  for (const caret of [NaN, -1, 1, 1.5, 99, Infinity]) {
    assert.deepEqual(textEdit('🍎🍎', '🍎', caret), { start: 2, removed: 2, added: '' });
    assert.deepEqual(textEdit('🍎', '🍎🍎', caret), { start: 2, removed: 0, added: '🍎' });
    assert.deepEqual(textEdit('book', 'books', caret), { start: 4, removed: 0, added: 's' });
    assert.deepEqual(textEdit('book', 'brick', caret), { start: 1, removed: 2, added: 'ric' });
  }
});

test('typing over a selection replaces the original IDs even when part of the text matches', () => {
  for (const unit of ['o', '🍎', 'に', 'ab']) {
    const value = 'b' + unit.repeat(2) + 'k';
    const selection = { value, start: 1, end: value.length - 1 };
    for (const added of [unit, unit + '!', unit.repeat(3)]) {
      assert.deepEqual(textEdit(value, 'b' + added + 'k', 1 + added.length, selection),
        { start: 1, removed: 2 * unit.length, added });
    }
  }
});

test('unverified selections fall back to a safe diff', () => {
  for (const selection of [
    { value: 'boon', start: 1, end: 3 },
    { value: 'book', start: 0, end: 2 },
    { value: 'book', start: 1, end: 4 },
    { value: 'book', start: 1.5, end: 3 },
  ]) {
    assert.deepEqual(textEdit('book', 'bok', 2, selection), textEdit('book', 'bok', 2));
  }
  assert.deepEqual(textEdit('😃', '😄', 2, {value: '😃', start: 1, end: 2}),
    { start: 0, removed: 2, added: '😄' });
});
