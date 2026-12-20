import { Doc } from './doc.ts';
import { NaiveDoc } from './naive.ts';

export const scenarios = ['dependency', 'collision'] as const;
export type Scenario = typeof scenarios[number];

export const eventLabels: Record<Scenario, readonly string[]> = {
  dependency: [
    'Both replicas start empty.',
    'Alice types A.',
    'Alice types B after A.',
    'Bob receives B first.',
    'Bob receives the missing A.',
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

function run<Op>(scenario: Scenario, alice: Replica<Op>, bob: Replica<Op>) {
  const snapshot = () => ({ alice: alice.text(), bob: bob.text(), heldByBob: bob.pendingCount });
  const frames = [snapshot()];
  const first = alice.insert(0, 'A');
  frames.push(snapshot());
  const second = scenario === 'dependency' ? alice.insert(alice.length, 'B') : bob.insert(0, 'B');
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

export function replay(scenario: Scenario) {
  const tandem = run(scenario, new Doc('alice'), new Doc('bob'));
  const naive = run(scenario, new NaiveDoc('alice'), new NaiveDoc('bob'));
  return eventLabels[scenario].map((event, index) => ({ event, tandem: tandem[index], naive: naive[index] }));
}
