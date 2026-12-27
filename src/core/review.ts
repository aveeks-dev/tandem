import { encode, decode } from './codec.ts';
import { Doc } from './doc.ts';

// Freeze this copy's apply order. A run groups consecutive operations of
// one kind by one author. It need not correspond to a transport packet.
export function review(doc: Doc) {
  if (doc.appliedCount > 16000) return null;
  const original = doc.opsSince({});
  const bytes = encode(original);
  const ops = decode(bytes);
  const check = new Doc('review');
  check.receive(ops);
  if (check.pendingCount || check.appliedCount !== original.length || check.text() !== doc.text()) {
    throw new Error('Replay did not reproduce the document');
  }

  const runs: { author: string; action: 'insert' | 'delete'; start: number; end: number }[] = [];
  for (const [i, op] of ops.entries()) {
    const last = runs.at(-1);
    const action = op.t === 'ins' ? 'insert' : 'delete';
    if (last && last.author === op.id.r && last.action === action) last.end++;
    else runs.push({ author: op.id.r, action, start: i, end: i + 1 });
  }

  let copy = check;
  return {
    operations: ops.length,
    binary: bytes.byteLength,
    json: new TextEncoder().encode(JSON.stringify(original)).byteLength,
    length: runs.length,
    at(step: number) {
      if (!Number.isInteger(step) || step < 1 || step > runs.length) throw new RangeError('Invalid run');
      const run = runs[step - 1];
      if (copy.appliedCount > run.end) copy = new Doc('review');
      if (copy.appliedCount < run.end) copy.receive(ops.slice(copy.appliedCount, run.end));
      return { ...run, text: copy.text(), deleted: copy.stats.tombstones };
    },
  };
}
