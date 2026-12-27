import { Doc, idKey, type Change, type Op, type VersionVector } from './doc.ts';

type Message =
  | { kind: 'hello' | 'pulse'; from: string; version: VersionVector }
  | { kind: 'edits'; from: string; ops: Op[] }
  | { kind: 'leave'; from: string };

type LossTrial =
  | { phase: 'idle' }
  | { phase: 'armed' }
  | { phase: 'dropped'; first: number; last: number }
  | { phase: 'resent'; first: number; last: number; seen: number; batch: number }
  | { phase: 'confirmed'; first: number; last: number; seen: number; batch: number; peer: string };

const tabId = /^tab-[a-f0-9]{12}$/;
const invitation = 'Let’s meet at noon.';
const starter = new Doc('starter').insert(0, invitation);
// Keep the identity of each original o even after other text moves or replaces it.
export const noonIds = starter.slice(invitation.indexOf('oo'), invitation.indexOf('oo') + 2)
  .map(op => idKey(op.id));

// One in-memory document per tab. The transport may stop at any point.
// Periodic version exchanges repair missed edits in either direction.
export class Room {
  readonly doc: Doc;
  private readonly send: (message: Message) => void;
  private readonly peers = new Map<string, { at: number; version: VersionVector }>();
  private online = false;
  sent = 0;
  received = 0;
  private lastShared = 0;
  private trial: LossTrial = { phase: 'idle' };

  recovery(): Readonly<LossTrial> {
    return this.trial;
  }

  toggleLoss(now: number) {
    if (this.trial.phase === 'armed') {
      this.trial = { phase: 'idle' };
    } else if ((this.trial.phase === 'idle' || this.trial.phase === 'confirmed') &&
               this.online && this.status(now).confirmed) {
      this.trial = { phase: 'armed' };
    }
  }

  constructor(id: string, send: (message: Message) => void) {
    if (!tabId.test(id)) throw new TypeError('Invalid tab ID');
    this.send = send;
    this.doc = new Doc(id);
    this.doc.receive(starter);
  }

  connect() {
    this.online = true;
    this.send({ kind: 'hello', from: this.doc.replica, version: this.doc.version() });
  }

  disconnect() {
    if (this.online) this.send({ kind: 'leave', from: this.doc.replica });
    this.online = false;
    this.peers.clear();
    if (this.trial.phase === 'armed') this.trial = { phase: 'idle' };
  }

  pulse() {
    if (this.online) this.send({ kind: 'pulse', from: this.doc.replica, version: this.doc.version() });
  }

  publish(ops: Op[]) {
    if (!this.online || !ops.length) return;
    // Skip exactly one local input batch. A repair bypasses this hook,
    // including when a third tab asks for older operations while armed.
    if (this.trial.phase === 'armed') {
      const first = ops[0].id.c;
      this.trial = { phase: 'dropped', first, last: ops[ops.length - 1].id.c };
      return;
    }
    this.broadcast(ops);
  }

  private broadcast(ops: Op[]) {
    this.send({ kind: 'edits', from: this.doc.replica, ops });
    this.sent += ops.length;
  }

  receive(data: unknown, now: number): Change[] {
    const message = data as Message;
    if (!this.online || !message || typeof message.from !== 'string' ||
        !tabId.test(message.from) || message.from === this.doc.replica) return [];
    if (message.kind === 'leave') {
      this.peers.delete(message.from);
      this.expire(now);
    } else if (message.kind === 'hello' || message.kind === 'pulse') {
      const v = message.version;
      if (!v || typeof v !== 'object' || Array.isArray(v) ||
          Object.entries(v).some(([id,n]) => (id !== 'starter' && !tabId.test(id)) || !Number.isSafeInteger(n) || n < 0)) return [];
      this.peers.set(message.from, { at: now, version: v });
      const version = this.doc.version();
      const own = version[this.doc.replica] ?? 0;
      // A peer can acknowledge a prefix while we are still typing. Delayed
      // reports must never erase a receipt or acknowledge future operations.
      const seen = v[this.doc.replica] ?? 0;
      if (seen <= own) this.lastShared = Math.max(this.lastShared, seen);
      const trial = this.trial;
      if (trial.phase === 'resent' && seen >= trial.last && seen <= own) {
        this.trial = { ...trial, phase: 'confirmed', peer: message.from };
      }
      // Idle heartbeats scale with the number of authors, not the edit log.
      if (Object.keys(version).some(id => version[id] > (v[id] ?? 0))) {
        const ops = this.doc.opsSince(v);
        this.broadcast(ops);
        if (trial.phase === 'dropped' && seen < trial.last) {
          this.trial = { ...trial, phase: 'resent', seen, batch: ops.length };
        }
      }
      if (message.kind === 'hello') this.pulse();
    } else if (message.kind === 'edits' && Array.isArray(message.ops)) {
      const before = this.doc.appliedCount;
      const changes = this.doc.receive(message.ops);
      const applied = this.doc.appliedCount - before;
      this.received += applied;
      if (applied) this.pulse();
      return changes;
    }
    return [];
  }

  /** Snapshot only the counters, never the document or its operation log. */
  copies(now: number) {
    this.expire(now);
    return [
      { id: this.doc.replica, version: this.doc.version() },
      ...Array.from(this.peers, ([id, peer]) => ({ id, version: { ...peer.version } })),
    ];
  }

  private expire(now: number) {
    for (const [id, peer] of this.peers) if (now - peer.at > 10000) this.peers.delete(id);
    if (!this.peers.size && this.trial.phase === 'armed') this.trial = { phase: 'idle' };
  }

  status(now: number) {
    this.expire(now);
    const version = this.doc.version();
    const confirmed = this.peers.size > 0 && !this.doc.pendingCount &&
      [...this.peers.values()].every(peer =>
        Object.keys(peer.version).length === Object.keys(version).length &&
        Object.keys(version).every(id => peer.version[id] === version[id]));
    const unconfirmed = (version[this.doc.replica] ?? 0) - this.lastShared;
    return { peers: this.peers.size, confirmed, unconfirmed };
  }
}
