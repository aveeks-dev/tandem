# Tandem

**A collaborative-text CRDT built from scratch, plus a live simulator for breaking the network and watching it heal.**

Three replicas edit one document over a simulated network. Robot typists keep them busy while you cut links, drop 40% of packets, duplicate them, and reorder them. Then watch every replica settle on the same text. Flip to the "naive indices" protocol to see what goes wrong without a CRDT.

```
npm install
npm run dev      # the visualizer, http://localhost:5173
npm test         # property and fuzz tests
npm run bench    # 260k-edit benchmark (pass a size: npm run bench -- 1000000)
```

## What it does

- **Converges, always.** Replicas apply operations in any order, with duplicates, and arrive at identical text. A fuzz test runs 2,000 random seeds of 2–5 replicas on networks with up to 40% loss, 30% duplication, random latency and partitions, and checks convergence plus the internal invariants after every run.
- **Doesn't interleave.** When two people type at the same spot at once, each person's run stays whole: `apple` + `BANANA` merges as `appleBANANA` or `BANANAapple`, never `aBpApNl…`. Many simple CRDTs (RGA, Logoot) can interleave. Tandem avoids it by construction, and a test checks it across hundreds of random collisions.
- **Heals lost messages.** Operations that arrive before their dependencies wait in a buffer. Lost packets are repaired by gossip: each replica sends its version vector, and peers resend whatever is missing.
- **Fast.** About 1M local edits/s on a 260k-edit trace, and about 800k/s at 1M edits, with lookups in O(log n).
- **Small.** Zero runtime dependencies; the whole visualizer ships as 12 KB of gzipped JS.

## How it works

### The document is a tree

"Insert at index 5" means different things on replicas that have seen different edits, so indices can't be the source of truth (the demo's *Why indices fail* scenario shows this). Instead, every character gets a globally unique id (`counter@replica`) and a place in a tree, following the Fugue construction ([Weidner & Kleppmann, 2023](https://arxiv.org/abs/2305.00583)):

- Each node is a **left** or **right** child of another node.
- The text is an **in-order walk**: left children, the node, right children.
- Siblings on the same side are sorted by id.

To insert between neighbours `a` and `b`: if `a` has right children, `b` must be the first node of that subtree, so the new node becomes `b`'s **left** child; otherwise it becomes `a`'s **right** child. Either way it lands exactly between them. Any replica holding the same set of nodes walks the same tree, so convergence follows directly from the data structure, with no conflict-resolution step.

Typing forward makes each new character the right child of the previous one, so a run becomes a chain. Two people typing concurrently at one spot produce two sibling chains, and the walk visits one whole chain and then the other. That is why runs never interleave.

Deleted characters stay as tombstones so later operations can still find their parents.

### Keeping the walk fast

Walking the tree on every keystroke is O(n). Instead, `src/core/order.ts` keeps the walk order in a **chunked list** (chunks of ≤256 nodes). Each node points at its chunk, and each chunk knows its position. A **Fenwick tree** over the chunks' visible counts answers "which node is the i-th visible character" and "how many visible characters precede this node" in O(log chunks).

A new node is spliced in relative to its tree neighbour (before the leftmost node of its next sibling's subtree, or after its parent's rightmost descendant), so local edits and remote merges share one code path and never walk the whole tree.

### Delivery

`src/core/net.ts` is a deterministic, seeded network: per-packet random latency (so reordering is the norm), loss, duplication, and per-link partitions. The same simulator drives the tests and the browser demo, so the demo shows exactly what the tests check.

Each replica applies an op only when its causal dependencies are present (the previous op from the same replica, plus the parent or target node); anything else waits in a pending buffer. Duplicates are recognised by the version vector and skipped.

## Numbers

`npm run bench` on Node 24, synthetic trace (forward typing with jumps and backspace bursts):

| edits | local edits | remote replay | 2-way concurrent merge |
|---|---|---|---|
| 260,000 | 261 ms (~1.0M/s) | 259 ms | 242 ms |
| 1,000,000 | 1.25 s (~800k/s) | 1.30 s | 1.34 s |

Adding the Fenwick tree took the 1M-edit run from 4.83 s to 1.25 s (3.9×); before it, each lookup scanned every chunk.

## Layout

```
src/core/doc.ts    the CRDT: tree, integration, causal buffer, invariants
src/core/order.ts  chunked order list + Fenwick tree
src/core/net.ts    seeded network simulator with loss, dupes, partitions, gossip
src/core/naive.ts  the broken index-based protocol, for comparison
src/ui/            the visualizer (vanilla TypeScript + canvas, no framework)
test/              property, permutation and fuzz tests
bench/             editing-trace benchmark
```

## Limits and next steps

- History grows with every keystroke (about 86 bytes per op as JSON). Run-length encoding of typed runs, as Yjs and Diamond Types do, would cut both memory and wire size by an order of magnitude.
- Tombstones are never garbage-collected.
- Fugue's full "maximal non-interleaving" also covers text typed *backwards*. Tandem handles forward typing, the common case, and tests it.
- The network is simulated; a WebSocket relay for real multi-device editing is the obvious next step.
