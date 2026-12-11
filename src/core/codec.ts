/**
 * Compact binary encoding for Tandem op histories.
 *
 * JSON spends about 86 bytes per keystroke. Real editing is mostly runs:
 * someone types a word, and each character is the right child of the one
 * before it with the next counter. Backspacing deletes consecutive ids. So
 * the encoder collapses those runs into single records and writes numbers as
 * LEB128 varints:
 *
 *   header   "TND1", replica table
 *   insert   tag 0, replica, first counter, parent, side, length, code units
 *   delete   tag 1, replica, first counter, count, target replica,
 *            first target counter, step between targets (zigzag)
 *
 * Only adjacent ops are merged, so decode(encode(ops)) returns the exact same
 * list in the same order.
 */

import type { DeleteOp, Id, InsertOp, Op } from './doc.ts';

const MAGIC = [0x54, 0x4e, 0x44, 0x31]; // "TND1"

class Writer {
  private buf = new Uint8Array(256);
  private len = 0;

  byte(b: number) {
    if (this.len === this.buf.length) {
      const next = new Uint8Array(this.buf.length * 2);
      next.set(this.buf);
      this.buf = next;
    }
    this.buf[this.len++] = b;
  }

  uint(n: number) {
    if (!Number.isSafeInteger(n) || n < 0) throw new RangeError(`cannot encode ${n}`);
    while (n >= 0x80) {
      this.byte((n % 0x80) | 0x80);
      n = Math.floor(n / 0x80);
    }
    this.byte(n);
  }

  int(n: number) {
    this.uint(n >= 0 ? n * 2 : -n * 2 - 1);
  }

  bytes(): Uint8Array {
    return this.buf.slice(0, this.len);
  }
}

class Reader {
  private pos = 0;
  private readonly buf: Uint8Array;

  constructor(buf: Uint8Array) {
    this.buf = buf;
  }

  get done() {
    return this.pos >= this.buf.length;
  }

  byte(): number {
    if (this.pos >= this.buf.length) throw new RangeError('truncated history');
    return this.buf[this.pos++];
  }

  uint(): number {
    let n = 0;
    let scale = 1;
    for (;;) {
      const b = this.byte();
      n += (b & 0x7f) * scale;
      if (b < 0x80) return n;
      scale *= 0x80;
      if (scale > 2 ** 56) throw new RangeError('varint too long');
    }
  }

  int(): number {
    const z = this.uint();
    return z % 2 === 0 ? z / 2 : -(z + 1) / 2;
  }
}

const sameId = (a: Id | null, b: Id | null) => (a === null || b === null ? a === b : a.r === b.r && a.c === b.c);

export function encode(ops: readonly Op[]): Uint8Array {
  const replicas: string[] = [];
  const index = new Map<string, number>();
  const rid = (r: string) => {
    let i = index.get(r);
    if (i === undefined) {
      i = replicas.length;
      replicas.push(r);
      index.set(r, i);
    }
    return i;
  };
  for (const op of ops) {
    rid(op.id.r);
    if (op.t === 'ins' && op.p) rid(op.p.r);
    if (op.t === 'del') rid(op.target.r);
  }

  const w = new Writer();
  MAGIC.forEach((b) => w.byte(b));
  w.uint(replicas.length);
  const enc = new TextEncoder();
  for (const r of replicas) {
    const bytes = enc.encode(r);
    w.uint(bytes.length);
    bytes.forEach((b) => w.byte(b));
  }

  let i = 0;
  while (i < ops.length) {
    const first = ops[i];
    if (first.t === 'ins') {
      // A typed run: each next op is the right child of the previous one.
      let j = i + 1;
      while (j < ops.length) {
        const prev = ops[j - 1] as InsertOp;
        const op = ops[j];
        if (op.t !== 'ins' || op.id.r !== prev.id.r || op.id.c !== prev.id.c + 1 || op.s !== 1 || !sameId(op.p, prev.id)) break;
        j++;
      }
      w.byte(0);
      w.uint(rid(first.id.r));
      w.uint(first.id.c);
      if (first.p) {
        w.uint(rid(first.p.r) + 1);
        w.uint(first.p.c);
      } else {
        w.uint(0);
      }
      w.byte(first.s);
      w.uint(j - i);
      for (let k = i; k < j; k++) w.uint((ops[k] as InsertOp).ch.charCodeAt(0));
      i = j;
    } else {
      // A delete run: consecutive op ids hitting targets a fixed step apart
      // (backspace is -1, forward delete of typed text is +1).
      let j = i + 1;
      let step: number | null = null;
      while (j < ops.length) {
        const prev = ops[j - 1] as DeleteOp;
        const op = ops[j];
        if (op.t !== 'del' || op.id.r !== prev.id.r || op.id.c !== prev.id.c + 1 || op.target.r !== prev.target.r) break;
        const d = op.target.c - prev.target.c;
        if (step === null) step = d;
        else if (d !== step) break;
        j++;
      }
      w.byte(1);
      w.uint(rid(first.id.r));
      w.uint(first.id.c);
      w.uint(j - i);
      w.uint(rid(first.target.r));
      w.uint(first.target.c);
      w.int(step ?? 0);
      i = j;
    }
  }
  return w.bytes();
}

export function decode(bytes: Uint8Array): Op[] {
  const r = new Reader(bytes);
  for (const b of MAGIC) if (r.byte() !== b) throw new Error('not a Tandem history');
  const dec = new TextDecoder();
  const replicas: string[] = [];
  for (let n = r.uint(); n > 0; n--) {
    const len = r.uint();
    const raw = new Uint8Array(len);
    for (let k = 0; k < len; k++) raw[k] = r.byte();
    replicas.push(dec.decode(raw));
  }
  const replica = (i: number) => {
    const name = replicas[i];
    if (name === undefined) throw new Error(`bad replica index ${i}`);
    return name;
  };

  const ops: Op[] = [];
  while (!r.done) {
    const tag = r.byte();
    if (tag === 0) {
      const who = replica(r.uint());
      let c = r.uint();
      const pr = r.uint();
      let parent: Id | null = pr === 0 ? null : { r: replica(pr - 1), c: r.uint() };
      const side = r.byte();
      if (side !== 0 && side !== 1) throw new Error('bad side');
      let s = side as 0 | 1;
      for (let n = r.uint(); n > 0; n--) {
        const id = { r: who, c: c++ };
        ops.push({ t: 'ins', id, ch: String.fromCharCode(r.uint()), p: parent, s });
        parent = id;
        s = 1;
      }
    } else if (tag === 1) {
      const who = replica(r.uint());
      const c = r.uint();
      const count = r.uint();
      const tr = replica(r.uint());
      const tc = r.uint();
      const step = r.int();
      for (let k = 0; k < count; k++) {
        ops.push({ t: 'del', id: { r: who, c: c + k }, target: { r: tr, c: tc + step * k } });
      }
    } else {
      throw new Error(`bad record tag ${tag}`);
    }
  }
  return ops;
}
