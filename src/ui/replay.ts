import { replay, scenarios, type Scenario } from '../core/replay.ts';

const select = document.querySelector<HTMLSelectElement>('#replay-scenario')!;
const slider = document.querySelector<HTMLInputElement>('#replay-step')!;
const prev = document.querySelector<HTMLButtonElement>('#replay-prev')!;
const next = document.querySelector<HTMLButtonElement>('#replay-next')!;
const link = document.querySelector<HTMLAnchorElement>('#replay-link')!;
const event = document.querySelector('#replay-event')!;
const states = document.querySelector('#replay-states')!;
const note = document.querySelector('#replay-note')!;
const intro = document.querySelector('#replay-intro')!;
const character = document.querySelector<HTMLSelectElement>('#replay-character')!;
const position = document.querySelector('#replay-position')!;
const params = new URLSearchParams(location.search);
const requested = params.get('trace');
if (scenarios.some(scenario => scenario === requested)) select.value = requested!;
let frames = replay(select.value as Scenario);
slider.max = String(frames.length - 1);
const requestedStep = params.get('step') ?? '0';
slider.value = /^\d+$/.test(requestedStep) ? requestedStep : '0';

function populateCharacters(requested: string | null) {
  intro.textContent = select.value === 'meeting'
    ? 'Two people edit a sentence offline. Step through the merge to see why the order of arrival matters.'
    : 'Follow one packet at a time. Both algorithms receive the same edits. The ∅ symbol marks an empty document.';
  const letters = frames.at(-1)!.characters;
  character.replaceChildren(...letters.map(({ key, text }) =>
    new Option((text === ' ' ? 'Space' : text) + ' · ' + key, key)));
  const fallback = select.value === 'meeting' ? '1@bob' : letters.at(-1)!.key;
  character.value = letters.find(c => c.key === requested)?.key ?? fallback;
}
populateCharacters(params.get('track'));

function render() {
  const index = slider.valueAsNumber;
  const { event: action, tandem, naive, characters } = frames[index];
  const tracked = characters.find(c => c.key === character.value);
  const describe = (offset: number | null) => offset === null ? 'absent' : 'index ' + offset;
  position.textContent = tracked
    ? 'Parent ' + tracked.parent + ' · Alice ' + describe(tracked.alice) + ' · Bob ' + describe(tracked.bob)
    : 'Neither editor has inserted this character yet.';
  const label = `Step ${index + 1} of ${frames.length}. ${action}`;
  event.textContent = label;
  slider.setAttribute('aria-valuetext', label);
  prev.disabled = index === 0;
  next.disabled = index === frames.length - 1;
  states.replaceChildren(...([['Tandem CRDT', tandem], ['Naive indices', naive]] as const).map(([name, snapshot]) => {
    const row = document.createElement('tr');
    const heading = document.createElement('th');
    heading.scope = 'row';
    heading.textContent = name;
    row.append(heading);
    const same = snapshot.alice === snapshot.bob;
    for (const peer of ['alice', 'bob'] as const) {
      const text = snapshot[peer];
      const cell = row.insertCell();
      cell.className = same ? 'matched' : 'different';
      cell.dataset.peer = peer === 'alice' ? 'Alice' : 'Bob';
      const offset = snapshot === tandem ? tracked?.[peer] : null;
      if (offset != null) {
        const mark = document.createElement('mark');
        mark.textContent = text[offset];
        cell.append(text.slice(0, offset), mark, text.slice(offset + 1));
      } else cell.textContent = text || '∅';
      if (!text) cell.setAttribute('aria-label', 'Empty');
    }
    const status = row.insertCell();
    status.textContent = snapshot.heldByBob ? 'Buffered' : same ? 'Equal' : 'Differ';
    return row;
  }));
  if (select.value === 'meeting') {
    note.textContent = index < 3
      ? 'Both authors type before “today” at index 11. Follow the “a” in “at noon” as their copies reconnect.'
      : 'Both phrases attach to the “t” in “today”. Tandem sorts the two branches by author ID, keeping each phrase intact. The index algorithm puts the newest arrival first.';
  } else if (tandem.heldByBob) {
    note.textContent = 'Bob’s CRDT is holding one operation until its anchor arrives.';
  } else if (index === frames.length - 1) {
    note.textContent = select.value === 'dependency'
      ? 'Tandem releases the buffered edit. The index baseline accepts B first and treats the earlier operation as already seen.'
      : 'Stable character IDs give both Tandem replicas the same order. In the baseline, each remote insert goes before its local character.';
  } else {
    note.textContent = 'The trace shows the document immediately after each event.';
  }
  const url = new URL(location.href);
  url.searchParams.set('trace', select.value);
  url.searchParams.set('step', slider.value);
  url.searchParams.set('track', character.value);
  url.hash = 'packet-replay';
  link.href = url.href;
}

select.addEventListener('change', () => {
  frames = replay(select.value as Scenario);
  slider.max = String(frames.length - 1);
  populateCharacters(null);
  slider.value = '0';
  render();
});
character.addEventListener('change', render);
slider.addEventListener('input', render);
prev.addEventListener('click', () => { slider.stepDown(); render(); });
next.addEventListener('click', () => { slider.stepUp(); render(); });
render();
