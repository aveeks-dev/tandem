import type { Doc } from './doc.ts';
import type { NaiveDoc } from './naive.ts';

// Simulator-only observation. We can see every author, unlike a real peer.
// Each author generates IDs 1..N and keeps every applied operation once.
// A naive receiver can skip IDs, so equal version maxima alone prove little.
export function agreement(docs: readonly (Doc | NaiveDoc)[]) {
  const texts = docs.map(doc => doc.text());
  const distinct = new Set(texts).size;
  const versions = docs.map(doc => doc.version());
  const total = docs.reduce((sum, doc, i) => sum + (Object.hasOwn(versions[i], doc.replica) ? versions[i][doc.replica] : 0), 0);
  const applied = docs.map(doc => doc.appliedCount);
  const skipped = versions.map((v, i) => Object.values(v).reduce((n, c) => n + c, 0) - applied[i]);
  const gaps = skipped.reduce((n, c) => n + c, 0);
  const held = docs.reduce((n, doc) => n + doc.pendingCount, 0);
  const complete = applied.every(n => n === total) && !held;
  const phase = gaps ? 'skipped' : !complete ? 'syncing' : distinct === 1 ? 'agreed' : 'diverged';
  return { texts, distinct, applied, skipped, gaps, total, held, phase };
}
