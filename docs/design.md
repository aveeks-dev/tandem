# How Tandem works

Each character gets a unique id and is stored in a tree, based on the Fugue algorithm (Weidner and Kleppmann, 2023). The document is an in-order walk of the tree, and siblings are sorted by id, so any two replicas with the same set of characters show the same text no matter what order the edits arrived in. When two people type at the same spot at the same time, their words don't get mixed together letter by letter.

- Edits that arrive before the edit they depend on wait in a buffer until it shows up.
- Lost messages get fixed by gossip. Replicas swap version vectors and resend whatever the other one is missing.
- The order of characters is kept in a chunked list with a Fenwick tree on top, so finding a position takes O(log n) instead of walking the whole tree.
- The binary codec packs runs of typing together. The benchmark averages about 1.5 bytes per edit, versus 86 as JSON.

## Replay your own edits

In [two tabs](https://tandem-seven-gilt.vercel.app/#tabs), replace the starting sentence, then open **Replay this tab’s edits**. Move back one step to see what was deleted before the replacement arrived. Tombstones count deleted UTF-16 units still referenced by the tree.

The replay encodes this tab’s applied operations in memory and decodes them into a fresh document. It checks the visible text, operation count and empty dependency queue before showing the result. These sizes measure the same history in two formats. The live channel sends structured messages.

Consecutive operations by the same author and of the same kind form one step. Each tab can have a different path to the same result. The preview stays frozen until refreshed and is limited to 16,000 operations to bound reconstruction work.

## Deliver one packet at a time

[Start with Alice offline](https://tandem-seven-gilt.vercel.app/?lab=repair). Select **Next packet** twice. Both copies of her edit hit cut links. **Heal links** restores connectivity. **Send counters** queues six version reports. Bob and Carol each report a gap to Alice, who sends each a repair. Keep stepping until all three copies agree.

[Run the same edit with a late reply](https://tandem-seven-gilt.vercel.app/?lab=race). Use the same controls and open **Manual deliveries**. Carol receives Alice’s edit before Bob’s old counter reaches her. She sends Bob a repair (#11) that beats Alice’s earlier reply (#9). Bob already has those eight operations when #9 arrives. His text stays unchanged.

Both links disable random drops and duplicates and select reproducible latency sequences (seeds 1 and 22). In the ordinary simulator, a fresh seed changes the delivery order. With only Alice’s edit missing, the six reports can generate two, three or four replies, but only two peers change. The log retains the last 24 manual steps, with send numbers and simulated arrival times. Reset clears it.

Each step processes one packet in deadline order, using send order to break ties. It advances network time without running robots, scheduled gossip or scenario timers. Pausing still allows local edits, link changes and explicit counter exchanges. The simulator stops requesting frames behind dialogs and in hidden tabs. Live tab synchronization runs independently.

## Replace a selection offline

Start with `book` in two tabs. Disconnect one. In one tab select both o’s and type a single o. In the other delete the first o. Both show `bok`. After reconnecting the replacement must survive because neither original letter owns its ID.

The post-edit caret alone suggests deletion of the second o. That used to merge to `bk`. Both editors now capture the selected range on `beforeinput` for typing and paste. They use it only when the old text, unchanged prefix and suffix, collapsed caret and UTF-16 boundaries agree. Unchanged values remain no-ops. Composition and browsers without a usable selection still use the caret and diff below.

## Delete different copies of the same letter

Open [two tabs](https://tandem-seven-gilt.vercel.app/#tabs) and expand **Which “o” did you delete?** in both. Disconnect one tab. Use the buttons to select the first “o” of “noon” in one tab and the second in the other. Press Backspace on each selection. Both documents now say “non”. Reconnect and both say “nn”. Repeat in a fresh room with the same “o” twice and both keep “non”.

**Replay this tab’s edits** shows which operation first removed each repeated target in this copy. Try deleting both “o”s in both tabs while disconnected. After reconnecting, use **Before** to highlight the target in the text, then **First** and **Again** to compare the two steps. Each tab applied its own deletion first. Both retained the other tab’s operations without deleting more text. **Next overlap** cycles through the shared targets.

The replay indexes the first deletion of each insertion ID in a single pass over the decoded log. Duplicate delivery of the same operation creates no extra entry. Two independent deletions targeting the same ID do. Counts use UTF-16 units, so deleting the same emoji in two tabs can create two overlaps.

The older textarea adapter matched the longest common prefix. Both deletions looked like removal of the second “o”, so the editor sent two operations targeting the same character. For a pure insertion or deletion, the adapter now tries the collapsed caret after input and checks that the entire prefix and suffix match around the candidate edit. A split surrogate pair or a failed match falls back to the text diff. This preserves the target of ordinary repeated-letter edits without claiming to recover every possible replacement from a textarea value.

## Follow a character

Turn off **Robot typists** and reset the simulator. In **Inside the CRDT**, select the second dot. Take Alice offline and insert a character at the beginning of her copy. The same ID moves from position 2 to 3 on Alice alone. Delete the selected character and heal the links. After repair, all three copies retain its ID as a tombstone.

The tree draws up to 600 nodes. The position readout looks up the selected ID directly in each document, even beyond the drawing limit. “Not applied” means the insertion is absent or still waiting for a dependency. Positions are one-based UTF-16 units, so a single emoji can occupy two nodes.

[Replay two offline phrases](https://tandem-seven-gilt.vercel.app/?trace=meeting&step=2#packet-replay) to follow the same idea in a fixed example. Packet replay uses zero-based indices to match the insertion API. Bob’s “a” starts at index 11. Choose **Next** twice. Alice’s “outside ” moves it to index 19 on both copies. Its ID stays `1@bob` and its parent stays `12@seed`, the “t” in “today”. The [replay](../src/core/replay.ts) reads both documents at every step. A link saves the scenario, step and selected character.

## What happens when edits arrive backwards?

A reversed batch from one author can be validated and applied in counter order. With 20,000 edits that takes 20,000 readiness checks. Send each edit separately in reverse order and 19,999 must first wait for a predecessor. The first edit unlocks the chain for a total of 39,999 checks.

The scheduler indexes blocked edits by missing counter or character ID. A delete can wait for both in sequence. [Tests](../test/doc.test.ts) count these checks directly, including 64 deletes waiting for the same character while 1,000 unrelated edits arrive. These counts measure scheduling work only. Run `npm run bench` to time the full replay in both delivery modes.

## Results

The original run used a 1,000,000-edit synthetic trace on Node 24. Reproduce the workload with `npm run bench -- 1000000`. Throughput depends on the machine.

- about 670k-800k edits per second, local or remote
- the Fenwick tree made it 3.9x faster than my first version, which scanned every chunk
- history is 58x smaller with the binary format than as JSON

The tests include a fuzz test that runs 2,000 random networks with up to 40% packet loss, duplicate packets, reordering and partitions, and checks that every replica ends up identical.

## Catching up after an outage

Each author’s counters form a contiguous prefix. [Doc.opsSince](../src/core/doc.ts) indexes the apply log by author and counter. If a peer has applied 252 operations from an author, the first missing log offset is at array index 252. This same index also checks retransmitted operations for conflicting payloads.

For a contiguous gap, Tandem copies just the missing slice. For a dense mix of authors it scans between the first and last missing offsets, bounded to four times the missing count. For scattered gaps it collects only missing offsets and sorts them into apply order. This preserves dependencies across authors, including deletions that refer to another author’s insertion.

With A authors and K missing operations, a contiguous or dense repair costs O(A + K). The sparse case costs at most O(A + K log K). The [benchmark](../bench/bench.ts) includes 1,000 requests for the last eight operations of a single-author trace. [Tests](../test/doc.test.ts) compare indexed results to filtering the full log across 503 version vectors.

## Editing across browser tabs

The [tab experiment](../src/ui/room.ts) uses the same document engine as the simulation. Each new tab generates its own author ID. All tabs start from identical operations for a sample sentence. Invited tabs get a room identifier in the URL fragment. Text stays in memory.

[Room](../src/core/room.ts) sends local edits through BroadcastChannel. Tabs exchange version vectors on join, after applying new operations and every two seconds. Each peer resends just the missing operations. Disconnect closes the channel while keeping the local document editable. That choice follows the room in this tab, even across panel closures, invitation changes and back/forward cache restores. Only Reconnect shares the offline edits. A connected room temporarily pauses when the panel closes and catches up on reopening. During IME composition the editor ignores incoming messages, then catches up through the next version exchange.

Open **Compare version counters** to see what each tab has applied. Each row identifies an author. Reading across the columns shows whether each tab has caught up with that author. The common starter text is omitted. When an author leaves, their column disappears but their edits still contribute a row. A late joiner can recover those edits from any remaining tab with a complete copy.

### Lose one edit on purpose

Open **Test a lost edit** once two tabs agree. Choose **Skip next edit** and type. The tab applies the input locally but omits its first broadcast. Pasting a word can skip several operations at once. Subsequent typing still travels and may wait for a missing parent.

A real counter report from a peer triggers the usual repair path. The panel records the skipped counter range, the reporting tab’s counter and the size of the first repair batch. That batch can include later edits or other authors’ work. A receipt requires a peer to report at least the last skipped counter after repair. If the repair is lost, another exchange can resend it. No extra copy of the text is kept for the experiment.

The peer count reflects recent messages. Background tabs may be throttled. A local operation is unconfirmed until at least one peer reports its counter or a higher one. This receipt survives a peer leaving, even if that copy is lost. Matching versions assume unique, honest author IDs. This is a same-origin demo with no authentication or durable storage. Use sample text only. Keep at least one connected copy open when refreshing another tab.

## Rejecting conflicting deliveries

A duplicate is safe to ignore only if it describes the same edit. Two copies using the same author ID might both generate edit 1, one inserting a letter and the other deleting a character. Checking an ID against the visible tree misses deletes and buffered operations.

Tandem checks the full delivery before changing the document. It compares payloads against per-author histories, pending operations and other entries in the batch. The index stores one extra reference per recorded operation. Consecutive counters from a single author avoid the temporary batch map. The [delivery tests](../test/delivery.test.ts) check that a rejected message leaves the original text, version and pending count intact.

## Checking agreement

The simulator can observe every author’s counter and compare it with the number of unique operations applied at each replica. The index baseline tracks only the largest counter it has seen per author. Receiving operation 2 first can cause it to discard operation 1 as a duplicate. [The agreement tests](../test/agreement.test.ts) include a case where both documents look identical despite that gap.

The [delivery-order test](../test/orders.test.ts) isolates a different problem. All three authors start with `abcde`. Each can delete one of five letters or insert their own letter at one of six boundaries. The observer receives every batch exactly once. That gives 11³ combinations and six orders each, or 7,986 runs per algorithm. Comparing final strings across orders tests convergence. Checking which letters survived tests the effect of the edits.

## Browser checks

Use Node 24 and run `npm ci`, `npx playwright install --only-shell chromium`, `npm run build` and `npm run test:browser`. Playwright serves the production build on loopback port 4311. The suite opens real browser tabs to check merging, Japanese input composition, room isolation, shared experiment links and dialog navigation.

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
- The network simulator runs in one tab. The separate tab experiment works within a single browser profile and storage partition.
