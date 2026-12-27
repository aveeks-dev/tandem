# Tandem

A TypeScript collaborative editor. [Try two real tabs](https://tandem-seven-gilt.vercel.app/#tabs) in the same browser. Open **Which “o” did you delete?** in both tabs. Delete different letters from “noon” offline, then reconnect. Or choose **Test a lost edit** to watch a missing change get repaired. Replay either tab’s edits to compare binary and JSON history sizes. Edits live in memory.

**[Can every copy agree on the wrong text?](https://tandem-seven-gilt.vercel.app/#orders/custom/3/1-1-1)** Three authors delete the same `b` in `abcde`. Deleting by position leaves `ae` in all six delivery orders. Tandem targets the original character by ID, leaving `acde`.

Change any author’s edit to try another case. [Tests](test/orders.test.ts) cover all 1,331 combinations. The position-based version produces different texts across delivery orders in 1,311 cases. Tandem converges in all 1,331.

[Repair two blocked packets](https://tandem-seven-gilt.vercel.app/?lab=repair) · [Why three repairs for two peers?](https://tandem-seven-gilt.vercel.app/?lab=race) · [Design, benchmarks and limits](docs/design.md)

## Run locally

Use Node 24.

```sh
npm ci
npm run dev
```

Run `npm test` for the delivery-order checks and 2,000 randomized networks. Use `npm run bench` for a synthetic editing trace.
