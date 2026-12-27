import { Doc, idKey } from './doc.ts';
import { NaiveDoc } from './naive.ts';

export const scenarios = ['dependency', 'collision', 'meeting'] as const;
export type Scenario = typeof scenarios[number];

export const eventLabels: Record<Scenario, readonly string[]> = {
  dependency: [
    'Both replicas start empty.',
    'Alice types A.',
    'Alice types B after A.',
    'Bob receives B first.',
    'Bob receives the missing A.',
  ],
  meeting: [
    'Both editors start with “Let’s meet today.”',
    'Alice adds “outside” before “today”.',
    'Offline, Bob adds “at noon” at the same spot.',
    'Bob receives Alice’s phrase.',
    'Alice receives Bob’s phrase.',
  ],
  collision: [
    'Both replicas start empty.',
    'Alice inserts A at position zero.',
    'Bob independently inserts B at position zero.',
    'Bob receives Alice’s edit.',
    'Alice receives Bob’s edit.',
  ],
};

interface Replica<Op> {
  text(): string;
  pendingCount: number;
  length: number;
  insert(index: number, text: string): Op[];
  receive(ops: readonly Op[]): unknown;
}

function run<Op>(scenario: Scenario, alice: Replica<Op>, bob: Replica<Op>, seed: Replica<Op>, capture?: () => void) {
  const meeting = scenario === 'meeting';
  const prefix = meeting ? 'Let’s meet ' : '';
  if (meeting) {
    const start = seed.insert(0, prefix + 'today.');
    alice.receive(start);
    bob.receive(start);
  }
  const snapshot = () => {
    capture?.();
    return { alice: alice.text(), bob: bob.text(), heldByBob: bob.pendingCount };
  };
  const frames = [snapshot()];
  const first = alice.insert(prefix.length, meeting ? 'outside ' : 'A');
  frames.push(snapshot());
  const second = scenario === 'dependency'
    ? alice.insert(alice.length, 'B')
    : bob.insert(prefix.length, meeting ? 'at noon ' : 'B');
  frames.push(snapshot());
  if (scenario === 'dependency') {
    bob.receive(second);
    frames.push(snapshot());
    bob.receive(first);
  } else {
    bob.receive(first);
    frames.push(snapshot());
    alice.receive(second);
  }
  frames.push(snapshot());
  return frames;
}

// Inspect the replicas at each delivery, before later edits move the letters.
function positions(alice: Doc, bob: Doc) {
  const keys = new Set([...alice.opsSince({}), ...bob.opsSince({})].map(op => idKey(op.id)));
  return [...keys].map(key => {
    const a = alice.inspect(key);
    const b = bob.inspect(key);
    const node = (a ?? b)!;
    return { key, text: node.text, parent: node.parent, alice: a?.index ?? null, bob: b?.index ?? null };
  });
}

export function replay(scenario: Scenario) {
  const alice = new Doc('alice');
  const bob = new Doc('bob');
  const characters: ReturnType<typeof positions>[] = [];
  const tandem = run(scenario, alice, bob, new Doc('seed'), () => characters.push(positions(alice, bob)));
  const naive = run(scenario, new NaiveDoc('alice'), new NaiveDoc('bob'), new NaiveDoc('seed'));
  return eventLabels[scenario].map((event, index) => ({
    event, tandem: tandem[index], naive: naive[index], characters: characters[index],
  }));
}
