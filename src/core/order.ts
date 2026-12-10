/**
 * A list of nodes split into chunks of at most CHUNK_MAX, each chunk knowing
 * how many of its nodes are visible. It answers "which node is the i-th
 * visible one" and "how many visible nodes come before this one" by skipping
 * whole chunks, and inserts by splicing one small array.
 *
 * Every node points at its chunk, and every chunk knows its own position, so
 * finding a node never searches the whole list. A Fenwick tree over the chunks'
 * visible counts turns "visible nodes before chunk k" and "which chunk holds
 * the i-th visible node" into O(log chunks) queries, so lookups stay fast as
 * documents grow to millions of characters.
 */

export interface OrderNode {
  visible: boolean;
  chunk: Chunk<OrderNode> | null;
}

export interface Chunk<T extends OrderNode> {
  nodes: T[];
  visible: number;
  /** Position of this chunk in the list of chunks. */
  index: number;
}

const CHUNK_MAX = 256;

export class OrderList<T extends OrderNode> {
  private chunks: Chunk<T>[] = [];
  /** Fenwick tree (1-based) over chunks[i].visible. */
  private fenwick: number[] = [0];
  private visibleTotal = 0;
  private size = 0;

  get visibleCount(): number {
    return this.visibleTotal;
  }

  get length(): number {
    return this.size;
  }

  get chunkCount(): number {
    return this.chunks.length;
  }

  append(node: T): void {
    let last = this.chunks[this.chunks.length - 1];
    if (!last) {
      last = { nodes: [], visible: 0, index: 0 };
      this.chunks.push(last);
      this.rebuildFenwick();
    }
    this.place(last, last.nodes.length, node);
  }

  insertAfter(ref: T, node: T): void {
    const chunk = this.chunkOf(ref);
    this.place(chunk, chunk.nodes.indexOf(ref) + 1, node);
  }

  insertBefore(ref: T, node: T): void {
    const chunk = this.chunkOf(ref);
    this.place(chunk, chunk.nodes.indexOf(ref), node);
  }

  /** The node after `ref` in list order, visible or not. */
  next(ref: T): T | null {
    const chunk = this.chunkOf(ref);
    const i = chunk.nodes.indexOf(ref);
    if (i + 1 < chunk.nodes.length) return chunk.nodes[i + 1];
    for (let c = chunk.index + 1; c < this.chunks.length; c++) {
      if (this.chunks[c].nodes.length > 0) return this.chunks[c].nodes[0];
    }
    return null;
  }

  /** The i-th visible node (0-based). */
  visibleAt(i: number): T {
    if (i < 0 || i >= this.visibleTotal) throw new RangeError(`visibleAt(${i}) of ${this.visibleTotal}`);
    // Descend the Fenwick tree to the chunk holding the i-th visible node.
    let pos = 0;
    let step = 1;
    while (step * 2 < this.fenwick.length) step *= 2;
    for (; step > 0; step >>= 1) {
      const next = pos + step;
      if (next < this.fenwick.length && this.fenwick[next] <= i) {
        pos = next;
        i -= this.fenwick[next];
      }
    }
    for (const n of this.chunks[pos].nodes) {
      if (n.visible) {
        if (i === 0) return n;
        i--;
      }
    }
    throw new Error('visible counts are out of sync');
  }

  /** How many visible nodes come before `ref`. */
  visibleIndexOf(ref: T): number {
    const chunk = this.chunkOf(ref);
    let count = this.prefix(chunk.index);
    for (const n of chunk.nodes) {
      if (n === ref) return count;
      if (n.visible) count++;
    }
    throw new Error('node not in its chunk');
  }

  setVisible(node: T, visible: boolean): void {
    if (node.visible === visible) return;
    node.visible = visible;
    const delta = visible ? 1 : -1;
    const chunk = this.chunkOf(node);
    chunk.visible += delta;
    this.bump(chunk.index, delta);
    this.visibleTotal += delta;
  }

  forEach(fn: (node: T) => void): void {
    for (const chunk of this.chunks) for (const n of chunk.nodes) fn(n);
  }

  checkInvariants(): void {
    let visible = 0;
    let size = 0;
    this.chunks.forEach((chunk, i) => {
      if (chunk.index !== i) throw new Error(`chunk ${i} thinks it is ${chunk.index}`);
      if (chunk.nodes.length > CHUNK_MAX) throw new Error('chunk too large');
      let v = 0;
      for (const n of chunk.nodes) {
        if (n.chunk !== chunk) throw new Error('node points at wrong chunk');
        if (n.visible) v++;
      }
      if (v !== chunk.visible) throw new Error('chunk visible count wrong');
      visible += v;
      size += chunk.nodes.length;
    });
    if (visible !== this.visibleTotal) throw new Error('total visible count wrong');
    if (size !== this.size) throw new Error('size wrong');
    let direct = 0;
    for (let c = 0; c <= this.chunks.length; c++) {
      if (this.prefix(c) !== direct) throw new Error(`fenwick prefix ${c} wrong`);
      if (c < this.chunks.length) direct += this.chunks[c].visible;
    }
  }

  private chunkOf(node: T): Chunk<T> {
    const chunk = node.chunk as Chunk<T> | null;
    if (!chunk) throw new Error('node is not in the list');
    return chunk;
  }

  private place(chunk: Chunk<T>, at: number, node: T): void {
    chunk.nodes.splice(at, 0, node);
    node.chunk = chunk as Chunk<OrderNode>;
    this.size++;
    if (node.visible) {
      chunk.visible++;
      this.bump(chunk.index, 1);
      this.visibleTotal++;
    }
    if (chunk.nodes.length > CHUNK_MAX) this.split(chunk);
  }

  private split(chunk: Chunk<T>): void {
    const half = chunk.nodes.length >> 1;
    const moved = chunk.nodes.splice(half);
    const fresh: Chunk<T> = { nodes: moved, visible: 0, index: chunk.index + 1 };
    for (const n of moved) {
      n.chunk = fresh as Chunk<OrderNode>;
      if (n.visible) fresh.visible++;
    }
    chunk.visible -= fresh.visible;
    this.chunks.splice(chunk.index + 1, 0, fresh);
    for (let c = chunk.index + 2; c < this.chunks.length; c++) this.chunks[c].index = c;
    // Splits happen once per CHUNK_MAX/2 inserts, so an O(chunks) rebuild is cheap.
    this.rebuildFenwick();
  }

  /** Visible nodes in chunks [0, k). */
  private prefix(k: number): number {
    let sum = 0;
    for (let i = k; i > 0; i -= i & -i) sum += this.fenwick[i];
    return sum;
  }

  private bump(chunkIndex: number, delta: number): void {
    for (let i = chunkIndex + 1; i < this.fenwick.length; i += i & -i) this.fenwick[i] += delta;
  }

  private rebuildFenwick(): void {
    const n = this.chunks.length;
    const f = new Array<number>(n + 1).fill(0);
    for (let i = 1; i <= n; i++) {
      f[i] += this.chunks[i - 1].visible;
      const parent = i + (i & -i);
      if (parent <= n) f[parent] += f[i];
    }
    this.fenwick = f;
  }
}
