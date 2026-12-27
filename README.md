# Tandem

Three people edit the same document offline. What should happen when two of them delete the same letter?

[Compare all six delivery orders](https://tandem-seven-gilt.vercel.app/#orders) · [Open the network simulator](https://tandem-seven-gilt.vercel.app/)

Choose **Double delete** and drag the slider. The left column deletes by position. The right targets a character ID. Both run the actual TypeScript implementations, with each author's edits delivered as one batch.

In the simulator, type in any replica, cut a link, or drop packets. Reconnect with gossip repair enabled to exchange missing edits.

[Replay an out-of-order packet](https://tandem-seven-gilt.vercel.app/?trace=dependency&step=3#packet-replay). Bob receives B before A. Press **Next** to see why one algorithm recovers and the other loses a letter.

## How it works

Each character gets a unique id and is stored in a tree, based on the Fugue algorithm (Weidner and Kleppmann, 2023). The document is an in-order walk of the tree, and siblings are sorted by id, so any two replicas with the same set of characters show the same text no matter what order the edits arrived in. When two people type at the same spot at the same time, their words don't get mixed together letter by letter.

Some other details:

- Edits that arrive before the edit they depend on wait in a buffer until it shows up.
- Lost messages get fixed by gossip. Replicas swap version vectors and resend whatever the other one is missing.
- The order of characters is kept in a chunked list with a Fenwick tree on top, so finding a position takes O(log n) instead of walking the whole tree.
- Edit history is saved in a small binary format that packs runs of typing together. It's about 1.5 bytes per edit, versus 86 as JSON.

## Results

On a 1,000,000-edit test trace (Node 24):

- about 670k-800k edits per second, local or remote
- the Fenwick tree made it 3.9x faster than my first version, which scanned every chunk
- history is 58x smaller with the binary format than as JSON

The tests include a fuzz test that runs 2,000 random networks with up to 40% packet loss, duplicate packets, reordering and partitions, and checks that every replica ends up identical.

## Running it

```
npm install
npm run dev     # demo at localhost:5173
npm test
npm run bench
```

## Files

- `src/core/doc.ts` - the CRDT
- `src/core/order.ts` - chunked list and Fenwick tree
- `src/core/codec.ts` - binary history format
- `src/core/net.ts` - network simulator used by the tests and the demo
- `src/core/naive.ts` - the index-based version that breaks
- `src/ui/` - the demo page
- `test/`, `bench/`

## Limitations

- The editor uses UTF-16 offsets to match browser textareas. It keeps surrogate pairs together when diffing edits, but a multi-code-point grapheme can still span several operations. During IME composition the simulation clock pauses until the draft is committed or canceled.

- Deleted characters are kept forever (no garbage collection).
- Replica ids have to be unique. If two copies use the same id it throws an error, so a new session should use `newReplicaId()`.
- In a few edge cases a remote insert walks a long chain of characters, so that step isn't O(log n).
- The network is simulated. A real WebSocket server is the next thing I want to add.
