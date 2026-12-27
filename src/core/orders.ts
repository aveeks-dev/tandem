import { Doc, type Op } from './doc.ts';
import { NaiveDoc, type NaiveOp } from './naive.ts';

export const authors = ['Alice', 'Bob', 'Carol'] as const;
type Edit = { at: number; insert: string } | { at: number; remove: number };
interface Scenario {
  title: string;
  initial: string;
  edits: [Edit, Edit, Edit];
  why: string;
}

export const cases: Scenario[] = [
  {
    title: 'Same gap',
    initial: 'Pack milk',
    edits: [{ at: 5, insert: 'tea, ' }, { at: 5, insert: 'rice, ' }, { at: 5, insert: 'eggs, ' }],
    why: 'Inserting at position 5 puts the last delivery first. Tandem orders the three branches by stable character IDs, keeping each word together.',
  },
  {
    title: 'Double delete',
    initial: 'abcde',
    edits: [{ at: 1, remove: 1 }, { at: 1, remove: 1 }, { at: 0, insert: 'X' }],
    why: 'Alice and Bob both removed b. With offsets, the second deletion can erase a different letter. In Tandem both deletions target the same character.',
  },
  {
    title: 'Three deletions',
    initial: 'cat',
    edits: [{ at: 0, remove: 1 }, { at: 1, remove: 1 }, { at: 2, remove: 1 }],
    why: 'Each author removed a different letter. A shorter string shifts the remaining positions. Stable IDs still point to the original letters.',
  },
];

function permutations(ids: number[]): number[][] {
  if (!ids.length) return [[]];
  return ids.flatMap(id => permutations(ids.filter(x => x !== id)).map(rest => [id, ...rest]));
}

function apply<T>(doc: { insert(i: number, s: string): T[]; delete(i: number, n: number): T[] }, edit: Edit) {
  return 'insert' in edit ? doc.insert(edit.at, edit.insert) : doc.delete(edit.at, edit.remove);
}

// Each author sees the same prefix. Keep a multi-character edit in one batch
// so the experiment isolates delivery order between authors.
export function explore(scenario: Scenario) {
  const base = new Doc('seed').insert(0, scenario.initial);
  const simple = new NaiveDoc('seed').insert(0, scenario.initial);
  const batches = scenario.edits.map((edit, i) => {
    const stable = new Doc(authors[i]);
    const naive = new NaiveDoc(authors[i]);
    stable.receive(base);
    naive.receive(simple);
    return { stable: apply<Op>(stable, edit), naive: apply<NaiveOp>(naive, edit) };
  });
  return permutations([0, 1, 2]).map(order => {
    const stable = new Doc('observer');
    const naive = new NaiveDoc('observer');
    stable.receive(base);
    naive.receive(simple);
    const frames = [{ stable: stable.text(), naive: naive.text() }];
    for (const i of order) {
      stable.receive(batches[i].stable);
      naive.receive(batches[i].naive);
      stable.checkInvariants();
      frames.push({ stable: stable.text(), naive: naive.text() });
    }
    return { order, frames, result: frames[frames.length - 1] };
  });
}
