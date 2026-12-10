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
  private counter = 0;
  private readonly root: CharNode;
  private readonly nodes = new Map<string, CharNode>();
  private readonly order = new OrderList<CharNode>();
  /** Highest contiguous counter applied from each replica. */
  private readonly vv: VersionVector = {};
  /** Every applied op, in apply order, so peers can catch up. */
  private readonly log: Op[] = [];
  /** Remote ops that arrived before something they depend on. */
  private pending: Op[] = [];
  /** Deletes that hit an already-deleted character (concurrent deletes). */
  private redundantDeletes = 0;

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

  /** Number of nodes in the tree, tombstones included (not the root). */
  get nodeCount(): number {
    return this.nodes.size - 1;
  }

  get pendingCount(): number {
    return this.pending.length;
  }

  get stats() {
    return {
      visible: this.length,
      nodes: this.nodeCount,
      tombstones: this.nodeCount - this.length,
      ops: this.log.length,
      pending: this.pending.length,
      redundantDeletes: this.redundantDeletes,
      chunks: this.order.chunkCount,
    };
  }

  // ---------------------------------------------------------------- local edits

  /** Insert text so that it starts at visible index `index`. */
  insert(index: number, text: string): Op[] {
    if (index < 0 || index > this.length) throw new RangeError(`insert at ${index} of ${this.length}`);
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
    for (const op of ops) this.pending.push(op);
    // Drain until a full pass makes no progress.
    let progressed = true;
    while (progressed && this.pending.length > 0) {
      progressed = false;
      const still: Op[] = [];
      for (const op of this.pending) {
        const state = this.readiness(op);
        if (state === 'dup') {
          progressed = true;
        } else if (state === 'ready') {
          const change = this.applyRemote(op);
          if (change) changes.push(change);
          progressed = true;
        } else {
          still.push(op);
        }
      }
      this.pending = still;
    }
    return mergeChanges(changes);
  }

  /** Every op this replica has that a peer with version `theirs` lacks. */
  opsSince(theirs: VersionVector): Op[] {
    const out: Op[] = [];
    for (const op of this.log) {
      if (op.id.c > (theirs[op.id.r] ?? 0)) out.push(op);
    }
    return out;
  }

  // ---------------------------------------------------------------- internals

  private nextId(): Id {
    this.counter = Math.max(this.counter, this.vv[this.replica] ?? 0) + 1;
    return { r: this.replica, c: this.counter };
  }

  private record(op: Op) {
    this.vv[op.id.r] = op.id.c;
    this.log.push(op);
  }

  private readiness(op: Op): 'ready' | 'dup' | 'wait' {
    const seen = this.vv[op.id.r] ?? 0;
    if (op.id.c <= seen) return 'dup';
    // Ops from one replica apply in its own order. Because a replica's ops
    // already respect everything it had seen, this plus the parent/target
    // check below is enough for causal delivery.
    if (op.id.c !== seen + 1) return 'wait';
    if (op.t === 'ins') {
      if (op.p && !this.nodes.has(idKey(op.p))) return 'wait';
    } else if (!this.nodes.has(idKey(op.target))) {
      return 'wait';
    }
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
  snapshot(): TreeSnapshot {
    const walk = (n: CharNode): TreeSnapshot => ({
      key: n.key,
      ch: n.ch,
      by: n.id.r,
      side: n.side,
      deleted: n !== this.root && !n.visible,
      left: n.left.map(walk),
      right: n.right.map(walk),
    });
    return walk(this.root);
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
    const walk = (n: CharNode) => {
      for (let i = 1; i < n.left.length; i++) {
        if (compareIds(n.left[i - 1].id, n.left[i].id) >= 0) throw new Error('left siblings unsorted');
      }
      for (let i = 1; i < n.right.length; i++) {
        if (compareIds(n.right[i - 1].id, n.right[i].id) >= 0) throw new Error('right siblings unsorted');
      }
      n.left.forEach(walk);
      walked.push(n);
      n.right.forEach(walk);
    };
    walk(this.root);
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
