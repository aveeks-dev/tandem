/**
 * The obvious-but-wrong way to sync text: send "insert X at index 5" and
 * replay it on every replica. It works with one person, and it falls apart as
 * soon as two edits cross on the wire, because index 5 means different things
 * on different replicas. The visualizer runs this side by side with Tandem to
 * show what the CRDT is for.
 *
 * It shares Tandem's interface so the same simulated network can carry it.
 */

import type { Change, Id, ReplicaId, VersionVector } from './doc.ts';

export type NaiveOp =
  | { t: 'ins'; id: Id; index: number; text: string }
  | { t: 'del'; id: Id; index: number; length: number };

export class NaiveDoc {
  readonly replica: ReplicaId;
  private value = '';
  private counter = 0;
  private readonly vv: VersionVector = Object.create(null);
  private readonly log: NaiveOp[] = [];
  private readonly authorship: ReplicaId[] = [];

  constructor(replica: ReplicaId) {
    this.replica = replica;
  }

  get length() {
    return this.value.length;
  }

  get appliedCount() {
    return this.log.length;
  }

  get pendingCount() {
    return 0;
  }

  text() {
    return this.value;
  }

  authors() {
    return [...this.authorship];
  }

  version(): VersionVector {
    return { ...this.vv };
  }

  insert(index: number, text: string): NaiveOp[] {
    const op: NaiveOp = { t: 'ins', id: this.nextId(), index, text };
    this.apply(op);
    return [op];
  }

  delete(index: number, length = 1): NaiveOp[] {
    const op: NaiveOp = { t: 'del', id: this.nextId(), index, length };
    this.apply(op);
    return [op];
  }

  receive(ops: readonly NaiveOp[]): Change[] {
    const changes: Change[] = [];
    for (const op of ops) {
      // This high-water mark also discards unseen earlier edits if a later
      // operation arrives first. The simulator counts these gaps separately.
      if (op.id.c <= (this.vv[op.id.r] ?? 0)) continue;
      const c = this.apply(op);
      if (c) changes.push(c);
    }
    return changes;
  }

  opsSince(theirs: VersionVector): NaiveOp[] {
    return this.log.filter((op) => !Object.hasOwn(theirs, op.id.r) || op.id.c > theirs[op.id.r]);
  }

  private nextId(): Id {
    this.counter = Math.max(this.counter, this.vv[this.replica] ?? 0) + 1;
    return { r: this.replica, c: this.counter };
  }

  private apply(op: NaiveOp): Change | null {
    // Track the highest counter seen; ops from one sender may skip ahead.
    this.vv[op.id.r] = Math.max(this.vv[op.id.r] ?? 0, op.id.c);
    this.log.push(op);
    const at = Math.min(op.index, this.value.length);
    if (op.t === 'ins') {
      this.value = this.value.slice(0, at) + op.text + this.value.slice(at);
      this.authorship.splice(at, 0, ...Array.from({ length: op.text.length }, () => op.id.r));
      return { kind: 'insert', index: at, text: op.text, by: op.id.r };
    }
    const len = Math.min(op.length, this.value.length - at);
    if (len <= 0) return null;
    this.value = this.value.slice(0, at) + this.value.slice(at + len);
    this.authorship.splice(at, len);
    return { kind: 'delete', index: at, length: len, by: op.id.r };
  }
}
