import { Doc, type Change, type Op, type VersionVector } from './doc.ts';

type Message =
  | { kind: 'hello' | 'pulse'; from: string; version: VersionVector }
  | { kind: 'edits'; from: string; ops: Op[] }
  | { kind: 'leave'; from: string };

const tabId = /^tab-[a-f0-9]{12}$/;
const starter = new Doc('starter').insert(0, 'Let’s meet at noon.');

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
  }

  pulse() {
    if (this.online) this.send({ kind: 'pulse', from: this.doc.replica, version: this.doc.version() });
  }

  publish(ops: Op[]) {
    if (!this.online || !ops.length) return;
    this.send({ kind: 'edits', from: this.doc.replica, ops });
    this.sent += ops.length;
  }

  receive(data: unknown, now: number): Change[] {
    const message = data as Message;
    if (!this.online || !message || typeof message.from !== 'string' ||
        !tabId.test(message.from) || message.from === this.doc.replica) return [];
    if (message.kind === 'leave') {
      this.peers.delete(message.from);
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
      // Idle heartbeats scale with the number of authors, not the edit log.
      if (Object.keys(version).some(id => version[id] > (v[id] ?? 0))) {
        this.publish(this.doc.opsSince(v));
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
