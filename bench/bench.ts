/**
 * Benchmarks Tandem on a synthetic editing trace shaped like real writing:
 * the cursor mostly moves forward one character at a time, sometimes jumps,
 * and backspaces come in short bursts.
 *
 *   node bench/bench.ts            # 260,000 edits
 *   node bench/bench.ts 1000000    # custom size
 */

import { Doc, type Op } from '../src/core/doc.ts';
import { Rng } from '../src/core/rng.ts';
import { decode, encode } from '../src/core/codec.ts';

type Edit = { at: number; del: number; ins: string };

function makeTrace(n: number, seed: number): Edit[] {
  const rng = new Rng(seed);
  const edits: Edit[] = [];
  let len = 0;
  let cursor = 0;
  const words = 'the of and a to in is you that it he was for on are as with his they at be this from'.split(' ');
  while (edits.length < n) {
    const roll = rng.next();
    if (roll < 0.02 || cursor > len) {
      cursor = rng.int(0, len); // jump somewhere else
    }
    if (len > 0 && cursor > 0 && roll > 0.9) {
      // A backspace burst.
      for (let k = rng.int(1, 6); k > 0 && cursor > 0 && edits.length < n; k--) {
        edits.push({ at: cursor - 1, del: 1, ins: '' });
        cursor--;
        len--;
      }
    } else {
      const word = rng.pick(words) + ' ';
      for (const ch of word) {
        if (edits.length >= n) break;
        edits.push({ at: cursor, del: 0, ins: ch });
        cursor++;
        len++;
      }
    }
  }
  return edits;
}

function time<T>(fn: () => T): [T, number] {
  const t0 = performance.now();
  const out = fn();
  return [out, performance.now() - t0];
}

const fmt = (n: number) => Math.round(n).toLocaleString('en-US');

const N = Number(process.argv[2] ?? 260_000);
const trace = makeTrace(N, 1);

// 1. Local editing: every keystroke goes through the CRDT.
const [local, localMs] = time(() => {
  const doc = new Doc('author');
  const ops: Op[] = [];
  for (const e of trace) {
    if (e.del) ops.push(...doc.delete(e.at, e.del));
    else ops.push(...doc.insert(e.at, e.ins));
  }
  return { doc, ops };
});

// 2. Remote merge: a fresh replica receives the whole history at once.
const [remote, remoteMs] = time(() => {
  const doc = new Doc('reader');
  doc.receive(local.ops);
  return doc;
});
if (remote.text() !== local.doc.text()) throw new Error('remote replica diverged');

// 3. Concurrent merge: two authors write the same-sized trace offline from a
//    shared starting point, then exchange everything.
const half = makeTrace(Math.floor(N / 2), 2);
const a = new Doc('alice');
const b = new Doc('bob');
const opsA: Op[] = [];
const opsB: Op[] = [];
for (const e of half) opsA.push(...(e.del ? a.delete(e.at, e.del) : a.insert(e.at, e.ins)));
for (const e of makeTrace(Math.floor(N / 2), 3)) opsB.push(...(e.del ? b.delete(e.at, e.del) : b.insert(e.at, e.ins)));
const [, mergeMs] = time(() => {
  a.receive(opsB);
  b.receive(opsA);
});
if (a.text() !== b.text()) throw new Error('concurrent merge diverged');

// 4. Wire size: JSON versus Tandem's run-length binary encoding.
const bytes = Buffer.byteLength(JSON.stringify(local.ops));
const [packed, encMs] = time(() => encode(local.ops));
const [unpacked, decMs] = time(() => decode(packed));
if (unpacked.length !== local.ops.length) throw new Error('codec lost ops');

const stats = local.doc.stats;
console.log(`Tandem benchmark, ${fmt(N)} edits (Node ${process.version})`);
console.log(`  final document          ${fmt(stats.visible)} chars, ${fmt(stats.tombstones)} tombstones, ${fmt(stats.chunks)} chunks`);
console.log(`  local edits             ${fmt(localMs)} ms  (${fmt((N / localMs) * 1000)} edits/s)`);
console.log(`  remote replay           ${fmt(remoteMs)} ms  (${fmt((local.ops.length / remoteMs) * 1000)} ops/s)`);
console.log(`  2-way concurrent merge  ${fmt(mergeMs)} ms  (${fmt(opsA.length + opsB.length)} ops, result ${fmt(a.length)} chars)`);
console.log(`  history as JSON         ${(bytes / 1e6).toFixed(1)} MB, ${(bytes / local.ops.length).toFixed(0)} B/op`);
console.log(`  history encoded         ${(packed.length / 1e6).toFixed(2)} MB, ${(packed.length / local.ops.length).toFixed(2)} B/op (${(bytes / packed.length).toFixed(0)}x smaller; encode ${fmt(encMs)} ms, decode ${fmt(decMs)} ms)`);

// Repeat a small repair against a long history. Validate every returned range.
const gap = Math.min(8, N);
const requests = 1000;
const [, repairMs] = time(() => {
  for (let i = 0; i < requests; i++) {
    const ops = local.doc.opsSince({ author: N - gap });
    if (ops.length !== gap || ops[0] !== local.ops[N - gap] || ops.at(-1) !== local.ops.at(-1)) {
      throw new Error('incorrect repair range');
    }
  }
});
console.log(`  ${fmt(requests)} repairs of ${gap} ops  ${repairMs.toFixed(2)} ms total`);

// Keep the same 20k reverse-run workload as the scheduler regression test.
// Compare one reversed batch with individual packets missing the first edit.
const size = Math.min(20_000, N);
const reversed = new Doc('source').insert(0, 'y'.repeat(size)).reverse();
for (const mode of ['batch', 'packets']) {
  const dst = new Doc('destination');
  const [, elapsed] = time(() => {
    if (mode === 'batch') dst.receive(reversed);
    else for (const op of reversed) dst.receive([op]);
    if (dst.pendingCount || dst.text() !== 'y'.repeat(size)) throw new Error('reverse replay diverged');
  });
  console.log(`  reverse ${mode.padEnd(15)} ${elapsed.toFixed(2)} ms (${fmt(size)} ops)`);
}
