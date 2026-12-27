import { encode, decode } from './codec.ts';
import { Doc, idKey } from './doc.ts';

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

  const runs: { author: string; action: 'insert' | 'delete'; start: number; end: number; repeats: number }[] = [];
  // Distinct delete operations can name the same insertion. Retransmissions
  // of one operation never enter the applied log twice. Step numbers follow
  // this tab's apply order, so two peers can disagree about who was first.
  const firstRemoval = new Map<string, number>();
  const overlaps: { target: string; unit: string; first: number; again: number }[] = [];
  for (const [i, op] of ops.entries()) {
    const last = runs.at(-1);
    const action = op.t === 'ins' ? 'insert' : 'delete';
    if (last && last.author === op.id.r && last.action === action) last.end++;
    else runs.push({ author: op.id.r, action, start: i, end: i + 1, repeats: 0 });
    if (op.t === 'del') {
      const target = idKey(op.target);
      const first = firstRemoval.get(target);
      if (first === undefined) firstRemoval.set(target, runs.length);
      else {
        runs.at(-1)!.repeats++;
        overlaps.push({ target, unit: check.inspect(target)!.text, first, again: runs.length });
      }
    }
  }

  let copy = check;
  return {
    operations: ops.length,
    overlaps,
    binary: bytes.byteLength,
    json: new TextEncoder().encode(JSON.stringify(original)).byteLength,
    length: runs.length,
    at(step: number, target?: string) {
      if (!Number.isInteger(step) || step < 1 || step > runs.length) throw new RangeError('Invalid run');
      const run = runs[step - 1];
      if (copy.appliedCount > run.end) copy = new Doc('review');
      if (copy.appliedCount < run.end) copy.receive(ops.slice(copy.appliedCount, run.end));
      const index = target ? copy.inspect(target)?.index ?? null : null;
      return { ...run, text: copy.text(), deleted: copy.stats.tombstones, index };
    },
  };
}
