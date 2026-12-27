/**
 * A deterministic simulated network for Tandem replicas. Messages are delayed
 * by a random latency, can be dropped or duplicated, and links can be cut.
 * Lost messages are repaired by anti-entropy: replicas swap version vectors
 * and send each other whatever the other is missing.
 *
 * The same simulator drives the fuzz tests and the browser visualizer, so the
 * demo shows exactly the behaviour the tests check.
 */

import { Doc, type Change, type Id, type ReplicaId, type VersionVector } from './doc.ts';
import { Rng } from './rng.ts';

export interface NetSettings {
  minLatency: number;
  maxLatency: number;
  /** Chance a message is lost, 0..1. */
  dropRate: number;
  /** Chance a message is delivered twice, 0..1. */
  dupRate: number;
}

/** What the network needs from a replica. Doc and NaiveDoc both fit. */
export interface Replica<O extends { id: Id }> {
  readonly replica: ReplicaId;
  readonly pendingCount: number;
  text(): string;
  version(): VersionVector;
  opsSince(v: VersionVector): O[];
  receive(ops: readonly O[]): Change[];
}

type AnyOp = { id: Id };

export type Message<O extends AnyOp = AnyOp> =
  | { kind: 'ops'; ops: O[] }
  | { kind: 'sync'; version: VersionVector };

export interface Packet {
  seq: number;
  from: ReplicaId;
  to: ReplicaId;
  sentAt: number;
  deliverAt: number;
  msg: Message;
  /** Decided when sent; the visualizer shows the packet vanishing midway. */
  lost: boolean;
}

const deliveryOrder = (a: Packet, b: Packet) => a.deliverAt - b.deliverAt || a.seq - b.seq;

export interface Delivery {
  packet: Packet;
  /** Why it did not arrive, if it did not. */
  outcome: 'delivered' | 'dropped' | 'cut';
  changes: Change[];
}

export const defaultSettings: NetSettings = {
  minLatency: 80,
  maxLatency: 600,
  dropRate: 0,
  dupRate: 0,
};

const linkKey = (a: ReplicaId, b: ReplicaId) => (a < b ? `${a}|${b}` : `${b}|${a}`);

export class Network<D extends Replica<any> = Doc> {
  readonly docs = new Map<ReplicaId, D>();
  settings: NetSettings;
  now = 0;
  private inFlight: Packet[] = [];
  private cut = new Set<string>();
  private seq = 0;
  private readonly rng: Rng;
  readonly counters = { sent: 0, delivered: 0, dropped: 0, cut: 0, duplicated: 0 };

  constructor(
    replicas: ReplicaId[],
    seed = 1,
    settings: Partial<NetSettings> = {},
    make: (r: ReplicaId) => D = (r) => new Doc(r) as unknown as D,
  ) {
    this.rng = new Rng(seed);
    this.settings = { ...defaultSettings, ...settings };
    for (const r of replicas) this.docs.set(r, make(r));
  }

  doc(r: ReplicaId): D {
    const d = this.docs.get(r);
    if (!d) throw new Error(`no replica ${r}`);
    return d;
  }

  get packets(): readonly Packet[] {
    return this.inFlight;
  }

  isCut(a: ReplicaId, b: ReplicaId): boolean {
    return this.cut.has(linkKey(a, b));
  }

  setCut(a: ReplicaId, b: ReplicaId, cut: boolean): void {
    if (cut) this.cut.add(linkKey(a, b));
    else this.cut.delete(linkKey(a, b));
  }

  /** Cut every link touching `r`, or heal them all. */
  isolate(r: ReplicaId, isolated: boolean): void {
    for (const other of this.docs.keys()) if (other !== r) this.setCut(r, other, isolated);
  }

  healAll(): void {
    this.cut.clear();
  }

  /** Send freshly made local ops from `from` to every other replica. */
  broadcast(from: ReplicaId, ops: AnyOp[]): void {
    if (ops.length === 0) return;
    for (const to of this.docs.keys()) if (to !== from) this.send(from, to, { kind: 'ops', ops });
  }

  /** Every replica tells every peer what it has; peers answer with the gap. */
  antiEntropy(): void {
    for (const [from, doc] of this.docs) {
      for (const to of this.docs.keys()) {
        if (to !== from) this.send(from, to, { kind: 'sync', version: doc.version() });
      }
    }
  }

  /** Resolve exactly one packet, including when multiple deadlines tie. */
  stepPacket(): Delivery | undefined {
    if (!this.inFlight.length) return;
    let first = 0;
    for (let i = 1; i < this.inFlight.length; i++) {
      if (deliveryOrder(this.inFlight[i], this.inFlight[first]) < 0) first = i;
    }
    const [packet] = this.inFlight.splice(first, 1);
    this.now = Math.max(this.now, packet.deliverAt);
    return this.deliver(packet);
  }

  /** Move time forward and deliver what is due. */
  advance(dt: number): Delivery[] {
    this.now += dt;
    const due = this.inFlight.filter((p) => p.deliverAt <= this.now).sort(deliveryOrder);
    if (due.length === 0) return [];
    const dueSet = new Set(due);
    this.inFlight = this.inFlight.filter((p) => !dueSet.has(p));
    return due.map((p) => this.deliver(p));
  }

  /** Run until nothing is in flight. */
  drain(step = 50, limit = 1e7): Delivery[] {
    const all: Delivery[] = [];
    const stop = this.now + limit;
    while (this.inFlight.length > 0 && this.now < stop) all.push(...this.advance(step));
    return all;
  }

  /**
   * Heal the network and gossip until every replica has every op.
   * Returns the number of anti-entropy rounds it took.
   */
  settle(maxRounds = 50): number {
    for (let round = 1; round <= maxRounds; round++) {
      this.drain();
      if (this.converged()) return round - 1;
      this.antiEntropy();
    }
    this.drain();
    if (!this.converged()) throw new Error('did not converge');
    return maxRounds;
  }

  converged(): boolean {
    let first: string | null = null;
    let firstVersion: string | null = null;
    for (const doc of this.docs.values()) {
      if (doc.pendingCount > 0) return false;
      const text = doc.text();
      const version = JSON.stringify(sortKeys(doc.version()));
      if (first === null) {
        first = text;
        firstVersion = version;
      } else if (text !== first || version !== firstVersion) {
        return false;
      }
    }
    return true;
  }

  private send(from: ReplicaId, to: ReplicaId, msg: Message): void {
    const { minLatency, maxLatency, dropRate, dupRate } = this.settings;
    const copies = this.rng.chance(dupRate) ? 2 : 1;
    if (copies === 2) this.counters.duplicated++;
    for (let i = 0; i < copies; i++) {
      this.counters.sent++;
      this.inFlight.push({
        seq: this.seq++,
        from,
        to,
        sentAt: this.now,
        deliverAt: this.now + this.rng.range(minLatency, maxLatency),
        msg,
        lost: this.rng.chance(dropRate),
      });
    }
  }

  private deliver(p: Packet): Delivery {
    if (this.isCut(p.from, p.to)) {
      this.counters.cut++;
      return { packet: p, outcome: 'cut', changes: [] };
    }
    if (p.lost) {
      this.counters.dropped++;
      return { packet: p, outcome: 'dropped', changes: [] };
    }
    this.counters.delivered++;
    const doc = this.doc(p.to);
    if (p.msg.kind === 'ops') {
      return { packet: p, outcome: 'delivered', changes: doc.receive(p.msg.ops) };
    }
    // A sync request: answer with what the asker is missing.
    const missing = doc.opsSince(p.msg.version);
    if (missing.length > 0) this.send(p.to, p.from, { kind: 'ops', ops: missing });
    return { packet: p, outcome: 'delivered', changes: [] };
  }
}

function sortKeys(v: VersionVector): VersionVector {
  const out: VersionVector = Object.create(null);
  for (const k of Object.keys(v).sort()) out[k] = v[k];
  return out;
}
