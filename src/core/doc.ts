/**
 * Tandem: a sequence CRDT for collaborative plain text.
 *
 * The document is a tree, in the style of Fugue (Weidner & Kleppmann, 2023).
 * Every character is a node with a parent and a side (left or right), and the
 * text is an in-order walk of the tree: left children, then the node, then
 * right children. Siblings on the same side are sorted by id, so any two
 * replicas that hold the same set of nodes walk the same tree and see the same
 * text, whatever order the operations arrived in.
 *
 * Inserting between neighbours a and b takes one rule: if a has right children
 * (which means b is the first node of a's right subtree), the new node becomes
 * b's left child; otherwise it becomes a's right child. Text typed forward
 * therefore grows a right-leaning chain, and two people typing at the same
 * spot at once produce two separate chains that never interleave
 * character by character.
 *
 * Deleted characters stay in the tree as tombstones so later operations can
 * still find their parents.
 *
 * Walking the tree for every keystroke would be O(n). Instead the walk order is
 * kept in a chunked list (see order.ts), and a new node is spliced into it
 * next to the right neighbour in the tree. Local edits and remote merges both
 * cost O(chunks + chunk size) rather than O(document).
 */

import { OrderList, type OrderNode } from './order.ts';

export type ReplicaId = string;

/** A globally unique operation id: the replica's counter plus the replica. */
export interface Id {
  r: ReplicaId;
  c: number;
}

export interface InsertOp {
  t: 'ins';
  id: Id;
  ch: string;
  /** Parent node id; null means the root. */
  p: Id | null;
  /** 0 = left child, 1 = right child. */
  s: 0 | 1;
}

export interface DeleteOp {
  t: 'del';
  id: Id;
  /** The character being deleted. */
  target: Id;
}

export type Op = InsertOp | DeleteOp;

/** What a successful apply did to the visible text, for editors and cursors. */
export type Change =
  | { kind: 'insert'; index: number; text: string; by: ReplicaId }
  | { kind: 'delete'; index: number; length: number; by: ReplicaId };

export type VersionVector = Record<ReplicaId, number>;

export const idKey = (id: Id): string => `${id.c}@${id.r}`;

export function compareIds(a: Id, b: Id): number {
  if (a.r !== b.r) return a.r < b.r ? -1 : 1;
  return a.c - b.c;
}

interface CharNode extends OrderNode {
  id: Id;
  key: string;
  ch: string;
  parent: CharNode | null;
  side: 0 | 1;
  left: CharNode[];
  right: CharNode[];
}

const ROOT_KEY = 'root';

export class Doc {
  readonly replica: ReplicaId;
  private readonly root: CharNode;
  private readonly nodes = new Map<string, CharNode>();
  private readonly order = new OrderList<CharNode>();
  /** Highest contiguous counter applied from each replica. */
  private readonly vv: VersionVector = Object.create(null);
  /** Every applied op, in apply order, so peers can catch up. */
  private readonly log: Op[] = [];
  // Contiguous per-author counters let us look up the original operation in
  // constant time, including deletes which have no node in the text tree.
  private readonly byAuthor = new Map<ReplicaId, number[]>();
  /**
   * Remote ops that arrived before something they depend on, filed under the
   * one thing they are waiting for, so applying an op wakes only its
   * dependants instead of rescanning everything (O(n) overall, not O(n²)).
   */
  private readonly waiting = new Map<string, Op[]>();
  /** Keep the payload so a conflicting retransmission cannot replace it. */
  private readonly pending = new Map<string, Op>();
  /** Deletes that hit an already-deleted character (concurrent deletes). */
  private redundantDeletes = 0;
  private highestOwnId = 0;

  constructor(replica: ReplicaId) {
    if (!replica || replica.includes('@')) throw new Error(`bad replica id: ${replica}`);
    this.replica = replica;
    this.root = {
      id: { r: '', c: 0 },
      key: ROOT_KEY,
      ch: '',
      parent: null,
      side: 1,
      left: [],
      right: [],
      visible: false,
      chunk: null,
    };
    this.nodes.set(ROOT_KEY, this.root);
    this.order.append(this.root);
  }

  // ---------------------------------------------------------------- reading

  get length(): number {
    return this.order.visibleCount;
  }

  text(): string {
    let out = '';
    this.order.forEach((n) => {
      if (n.visible) out += n.ch;
    });
    return out;
  }

  version(): VersionVector {
    return { ...this.vv };
  }

  /** Track a stable insertion ID even after its character disappears. */
  inspect(key: string) {
    const node = this.nodes.get(key);
    if (!node || !node.parent) return null;
    return {
      text: node.ch,
      parent: node.parent.key,
      index: node.visible ? this.order.visibleIndexOf(node) : null,
    };
  }

  /** Number of nodes in the tree, tombstones included (not the root). */
  get nodeCount(): number {
    return this.nodes.size - 1;
  }

  get appliedCount() {
    return this.log.length;
  }

  get pendingCount(): number {
    return this.pending.size;
  }

  get stats() {
    return {
      visible: this.length,
      nodes: this.nodeCount,
      tombstones: this.nodeCount - this.length,
      ops: this.log.length,
      pending: this.pending.size,
      redundantDeletes: this.redundantDeletes,
      chunks: this.order.chunkCount,
    };
  }

  // ---------------------------------------------------------------- local edits

  /** Insert text so that it starts at visible index `index`. */
  insert(index: number, text: string): Op[] {
    if (index < 0 || index > this.length) throw new RangeError(`insert at ${index} of ${this.length}`);
    if (text.length) this.checkLocalAuthor();
    const ops: Op[] = [];
    // The node the new text follows: the last visible character before the
    // cursor, or the root at the start of the document.
    let prev: CharNode = index === 0 ? this.root : this.order.visibleAt(index - 1);
    // One node per UTF-16 code unit, so indices match JavaScript strings and
    // textareas exactly. A surrogate pair becomes a two-node chain, which no
    // concurrent insert can split (see the non-interleaving tests).
    for (let k = 0; k < text.length; k++) {
      const ch = text[k];
      const id = this.nextId();
      // Fugue's rule. If prev has right children, its successor in the walk is
      // the leftmost node of that subtree, and that node has no left children,
      // so becoming its left child puts us exactly between the two.
      let op: InsertOp;
      if (prev.right.length > 0) {
        const succ = this.order.next(prev) as CharNode;
        op = { t: 'ins', id, ch, p: succ.id, s: 0 };
      } else {
        op = { t: 'ins', id, ch, p: prev === this.root ? null : prev.id, s: 1 };
      }
      prev = this.integrate(op);
      this.record(op);
      ops.push(op);
    }
    return ops;
  }

  /** Delete `length` visible characters starting at `index`. */
  delete(index: number, length = 1): Op[] {
    if (length < 0 || index < 0 || index + length > this.length) {
      throw new RangeError(`delete ${index}+${length} of ${this.length}`);
    }
    if (length) this.checkLocalAuthor();
    const targets: CharNode[] = [];
    for (let i = 0; i < length; i++) targets.push(this.order.visibleAt(index + i));
    return targets.map((n) => {
      const op: DeleteOp = { t: 'del', id: this.nextId(), target: n.id };
      this.order.setVisible(n, false);
      this.record(op);
      return op;
    });
  }

  // ---------------------------------------------------------------- merging

  /**
   * Apply ops from any replica, in any order, with duplicates. Ops whose
   * dependencies have not arrived yet are held and retried. Returns the
   * changes to the visible text, in the order they happened.
   */
  receive(ops: readonly Op[]): Change[] {
    const changes: Change[] = [];
    const queue: Op[] = [];
    // Validate the entire delivery before applying any suffix. A failed
    // delivery must not advance a version or wake a waiting dependency.
    // A contiguous single-author run has no internal duplicates. Replay
    // these runs in counter order without a temporary map or a waiting list.
    const direction = ops.length > 1 && ops[1]?.id?.c < ops[0]?.id?.c ? -1 : 1;
    let run = true;
    for (let i = 0; i < ops.length; i++) {
      validate(ops[i]);
      if (ops[i].id.r !== ops[0].id.r || ops[i].id.c !== ops[0].id.c + i * direction) run = false;
    }
    const batch = run ? null : new Map<string, Op>();
    for (const op of ops) {
      const key = batch || this.pending.size ? idKey(op.id) : '';
      const offset = this.byAuthor.get(op.id.r)?.[op.id.c - 1];
      const known = offset === undefined ? this.pending.get(key) ?? batch?.get(key) : this.log[offset];
      if (known) {
        if (!samePayload(known, op)) throw new ReplicaIdConflict(op.id.r);
        continue;
      }
      batch?.set(key, op);
      queue.push(op);
    }
    // The stack also receives dependencies as they become ready.
    if (!run || direction === 1) queue.reverse();
    while (queue.length > 0) {
      const op = queue.pop()!;
      if (op.id.r === this.replica) this.highestOwnId = Math.max(this.highestOwnId, op.id.c);
      const state = this.readiness(op);
      if (state !== 'ready') {
        this.pending.set(idKey(op.id), op);
        const list = this.waiting.get(state.on);
        if (list) list.push(op);
        else this.waiting.set(state.on, [op]);
        continue;
      }
      const change = this.applyRemote(op);
      if (change) changes.push(change);
      // Wake whatever was waiting on this op: the next op from the same
      // replica, and (for an insert) ops that attach to or delete this node.
      if (this.pending.size) {
        const key = idKey(op.id);
        this.wake(`seq:${key}`, queue);
        if (op.t === 'ins') this.wake(`node:${key}`, queue);
      }
    }
    return mergeChanges(changes);
  }

  private wake(on: string, queue: Op[]) {
    const list = this.waiting.get(on);
    if (!list) return;
    this.waiting.delete(on);
    for (const op of list) {
      this.pending.delete(idKey(op.id));
      queue.push(op);
    }
  }

  /** Missing operations in original apply order, including cross-author dependencies. */
  opsSince(theirs: VersionVector): Op[] {
    // Author counters start at 1. A peer at counter n needs offsets[n..].
    const runs: { offsets: number[]; start: number }[] = [];
    let count = 0, first = this.log.length, last = -1;
    for (const [id, offsets] of this.byAuthor) {
      const start = Object.hasOwn(theirs, id) ? theirs[id] : 0;
      if (!Number.isSafeInteger(start) || start < 0) throw new RangeError('Invalid version counter');
      if (start >= offsets.length) continue;
      runs.push({ offsets, start });
      count += offsets.length - start;
      first = Math.min(first, offsets[start]);
      last = Math.max(last, offsets[offsets.length - 1]);
    }
    if (!count) return [];
    const span = last - first + 1;
    if (count === span) return this.log.slice(first, last + 1);

    // For dense gaps a bounded scan avoids allocating and sorting an index.
    if (span <= 4 * count) {
      const out: Op[] = [];
      for (let i = first; i <= last; i++) {
        const op = this.log[i];
        if (!Object.hasOwn(theirs, op.id.r) || op.id.c > theirs[op.id.r]) out.push(op);
      }
      return out;
    }

    const positions: number[] = [];
    for (const { offsets, start } of runs) {
      for (let i = start; i < offsets.length; i++) positions.push(offsets[i]);
    }
    if (runs.length > 1) positions.sort((a, b) => a - b);
    return positions.map(i => this.log[i]);
  }

  // ---------------------------------------------------------------- internals

  private checkLocalAuthor() {
    // A partially restored author must finish replay before allocating IDs.
    if (this.highestOwnId > (this.vv[this.replica] ?? 0)) throw new ReplicaIdConflict(this.replica);
  }

  private nextId(): Id {
    return { r: this.replica, c: (this.vv[this.replica] ?? 0) + 1 };
  }

  private record(op: Op) {
    let history = this.byAuthor.get(op.id.r);
    if (!history) this.byAuthor.set(op.id.r, history = []);
    history.push(this.log.length);
    this.vv[op.id.r] = op.id.c;
    this.log.push(op);
  }

  private readiness(op: Op): 'ready' | { on: string } {
    const seen = this.vv[op.id.r] ?? 0;
    // Ops from one replica apply in its own order. Because a replica's ops
    // already respect everything it had seen, this plus the parent/target
    // check below is enough for causal delivery.
    if (op.id.c !== seen + 1) return { on: `seq:${op.id.c - 1}@${op.id.r}` };
    const dep = op.t === 'ins' ? op.p : op.target;
    if (dep && !this.nodes.has(idKey(dep))) return { on: `node:${idKey(dep)}` };
    return 'ready';
  }

  private applyRemote(op: Op): Change | null {
    this.record(op);
    if (op.t === 'ins') {
      const n = this.integrate(op);
      return { kind: 'insert', index: this.order.visibleIndexOf(n), text: n.ch, by: op.id.r };
    }
    const n = this.nodes.get(idKey(op.target))!;
    if (!n.visible) {
      this.redundantDeletes++;
      return null;
    }
    const index = this.order.visibleIndexOf(n);
    this.order.setVisible(n, false);
    return { kind: 'delete', index, length: 1, by: op.id.r };
  }

  /** Place an insert op's node in the tree and in the walk order. */
  private integrate(op: InsertOp): CharNode {
    const parent = op.p ? this.nodes.get(idKey(op.p)) : this.root;
    if (!parent) throw new Error(`missing parent ${op.p && idKey(op.p)}`);
    const node: CharNode = {
      id: op.id,
      key: idKey(op.id),
      ch: op.ch,
      parent,
      side: op.s,
      left: [],
      right: [],
      visible: true,
      chunk: null,
    };
    const siblings = op.s === 0 ? parent.left : parent.right;
    const at = sortedIndex(siblings, op.id);
    const nextSibling = siblings[at];
    // Where the node lands in the walk: just before the next sibling's
    // subtree if there is one; otherwise at the end of its side of the parent.
    if (nextSibling) {
      this.order.insertBefore(leftmost(nextSibling), node);
    } else if (op.s === 0) {
      this.order.insertBefore(parent, node);
    } else {
      this.order.insertAfter(rightmost(parent), node);
    }
    siblings.splice(at, 0, node);
    this.nodes.set(node.key, node);
    return node;
  }

  // ---------------------------------------------------------------- inspection

  /** A plain snapshot of the tree, for the visualizer. */
  snapshot(limit = Infinity): TreeSnapshot {
    // Iterative: forward typing makes right chains as deep as the text is
    // long, which would overflow the call stack if walked recursively.
    // With a limit, only the first `limit` nodes in document order are kept.
    const keep = new Set<CharNode>();
    if (limit !== Infinity) {
      let count = 0;
      this.order.forEach((n) => {
        if (count++ <= limit) keep.add(n);
      });
    }
    const included = (n: CharNode) => limit === Infinity || keep.has(n);
    const snap = (n: CharNode): TreeSnapshot => ({
      key: n.key,
      ch: n.ch,
      by: n.id.r,
      side: n.side,
      deleted: n !== this.root && !n.visible,
      left: [],
      right: [],
    });
    const top = snap(this.root);
    const stack: [CharNode, TreeSnapshot][] = [[this.root, top]];
    while (stack.length > 0) {
      const [n, s] = stack.pop()!;
      for (const c of n.left) if (included(c)) {
        const cs = snap(c);
        s.left.push(cs);
        stack.push([c, cs]);
      }
      for (const c of n.right) if (included(c)) {
        const cs = snap(c);
        s.right.push(cs);
        stack.push([c, cs]);
      }
    }
    return top;
  }

  /** Each visible character's author, for colouring text by who wrote it. */
  authors(): ReplicaId[] {
    const out: ReplicaId[] = [];
    this.order.forEach((n) => {
      if (n.visible) out.push(n.id.r);
    });
    return out;
  }

  /**
   * Check the internal invariants. Slow; for tests. Throws on the first
   * problem found.
   */
  checkInvariants(): void {
    const walked: CharNode[] = [];
    // Iterative in-order walk (deep chains would overflow recursion).
    const stack: { n: CharNode; visited: boolean }[] = [{ n: this.root, visited: false }];
    while (stack.length > 0) {
      const top = stack.pop()!;
      const n = top.n;
      if (top.visited) {
        walked.push(n);
        for (let i = n.right.length - 1; i >= 0; i--) stack.push({ n: n.right[i], visited: false });
        continue;
      }
      for (let i = 1; i < n.left.length; i++) {
        if (compareIds(n.left[i - 1].id, n.left[i].id) >= 0) throw new Error('left siblings unsorted');
      }
      for (let i = 1; i < n.right.length; i++) {
        if (compareIds(n.right[i - 1].id, n.right[i].id) >= 0) throw new Error('right siblings unsorted');
      }
      for (const c of [...n.left, ...n.right]) {
        if (c.parent !== n) throw new Error('child does not point at its parent');
      }
      stack.push({ n, visited: true });
      for (let i = n.left.length - 1; i >= 0; i--) stack.push({ n: n.left[i], visited: false });
    }
    const listed: CharNode[] = [];
    this.order.forEach((n) => listed.push(n));
    if (walked.length !== listed.length) throw new Error('order list size mismatch');
    for (let i = 0; i < walked.length; i++) {
      if (walked[i] !== listed[i]) throw new Error(`order list diverges from tree at ${i}`);
    }
    this.order.checkInvariants();
  }
}

export interface TreeSnapshot {
  key: string;
  ch: string;
  by: ReplicaId;
  side: 0 | 1;
  deleted: boolean;
  left: TreeSnapshot[];
  right: TreeSnapshot[];
}

/** Thrown when two different ops claim the same id: a replica id was reused. */
export class ReplicaIdConflict extends Error {
  readonly replica: ReplicaId;

  constructor(replica: ReplicaId) {
    super(`two different ops share an id from replica "${replica}"; replica ids must be unique per session (see newReplicaId)`);
    this.name = 'ReplicaIdConflict';
    this.replica = replica;
  }
}

/**
 * A replica id that will not collide with an earlier session's: a readable
 * prefix plus 48 random bits. Reusing an id after a reload would make the new
 * session's ops look like duplicates of the old ones.
 */
export function newReplicaId(prefix = 'r'): ReplicaId {
  const bytes = new Uint8Array(6);
  globalThis.crypto.getRandomValues(bytes);
  return `${prefix}-${Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('')}`;
}

const isId = (x: unknown): x is Id =>
  typeof x === 'object' && x !== null && typeof (x as Id).r === 'string' && (x as Id).r.length > 0 && !(x as Id).r.includes('@') && Number.isSafeInteger((x as Id).c) && (x as Id).c > 0;

function samePayload(a: Op, b: Op): boolean {
  if (a.t === 'del' && b.t === 'del') return idKey(a.target) === idKey(b.target);
  return a.t === 'ins' && b.t === 'ins' && a.ch === b.ch && a.s === b.s &&
    a.p?.r === b.p?.r && a.p?.c === b.p?.c;
}

/** Reject malformed ops from the wire before they can corrupt state. */
function validate(op: Op): void {
  const bad = (why: string) => {
    throw new TypeError(`malformed op: ${why}`);
  };
  if (!op || typeof op !== 'object') bad('not an object');
  if (!isId(op.id)) bad('bad id');
  if (op.t === 'ins') {
    if (typeof op.ch !== 'string' || op.ch.length !== 1) bad('ch must be one UTF-16 code unit');
    if (op.s !== 0 && op.s !== 1) bad('side must be 0 or 1');
    if (op.p !== null && !isId(op.p)) bad('bad parent');
    if (op.p && op.p.r === op.id.r && op.p.c >= op.id.c) bad('parent must precede the op');
  } else if (op.t === 'del') {
    if (!isId(op.target)) bad('bad target');
    if (op.target.r === op.id.r && op.target.c >= op.id.c) bad('target must precede the op');
  } else {
    bad('unknown type');
  }
}

function sortedIndex(list: CharNode[], id: Id): number {
  let lo = 0;
  let hi = list.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (compareIds(list[mid].id, id) < 0) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

function leftmost(n: CharNode): CharNode {
  while (n.left.length > 0) n = n.left[0];
  return n;
}

function rightmost(n: CharNode): CharNode {
  while (n.right.length > 0) n = n.right[n.right.length - 1];
  return n;
}

/** Fold runs of single-character changes into larger ones. */
function mergeChanges(changes: Change[]): Change[] {
  const out: Change[] = [];
  for (const c of changes) {
    const last = out[out.length - 1];
    if (last && last.kind === 'insert' && c.kind === 'insert' && last.by === c.by && c.index === last.index + last.text.length) {
      last.text += c.text;
    } else if (last && last.kind === 'delete' && c.kind === 'delete' && last.by === c.by && c.index === last.index) {
      last.length += c.length;
    } else {
      out.push({ ...c });
    }
  }
  return out;
}
