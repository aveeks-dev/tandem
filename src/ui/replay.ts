import { replay, scenarios, type Scenario } from '../core/replay.ts';

const select = document.querySelector<HTMLSelectElement>('#replay-scenario')!;
const slider = document.querySelector<HTMLInputElement>('#replay-step')!;
const prev = document.querySelector<HTMLButtonElement>('#replay-prev')!;
const next = document.querySelector<HTMLButtonElement>('#replay-next')!;
const link = document.querySelector<HTMLAnchorElement>('#replay-link')!;
const event = document.querySelector('#replay-event')!;
const states = document.querySelector('#replay-states')!;
const note = document.querySelector('#replay-note')!;
const params = new URLSearchParams(location.search);
const requested = params.get('trace');
if (scenarios.some(scenario => scenario === requested)) select.value = requested!;
let frames = replay(select.value as Scenario);
slider.max = String(frames.length - 1);
const requestedStep = params.get('step') ?? '0';
slider.value = /^\d+$/.test(requestedStep) ? requestedStep : '0';

function render() {
  const index = slider.valueAsNumber;
  const { event: action, tandem, naive } = frames[index];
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
    for (const text of [snapshot.alice, snapshot.bob]) {
      const cell = row.insertCell();
      cell.className = same ? 'matched' : 'different';
      cell.textContent = text || '∅';
      if (!text) cell.setAttribute('aria-label', 'Empty');
    }
    const status = row.insertCell();
    status.textContent = snapshot.heldByBob ? 'Buffered' : same ? 'Equal' : 'Differ';
    return row;
  }));
  note.textContent = tandem.heldByBob
    ? `Bob’s CRDT is holding ${tandem.heldByBob} operation until its anchor arrives.`
    : index === frames.length - 1
      ? select.value === 'dependency'
        ? 'Tandem releases the buffered edit. The index baseline accepts B first and treats the earlier operation as already seen.'
        : 'Stable character IDs give both Tandem replicas the same order. In the baseline, each remote insert goes before its local character.'
      : 'The trace shows the document immediately after each event.';
  const url = new URL(location.href);
  url.searchParams.set('trace', select.value);
  url.searchParams.set('step', slider.value);
  url.hash = 'packet-replay';
  link.href = url.href;
}

select.addEventListener('change', () => {
  frames = replay(select.value as Scenario);
  slider.max = String(frames.length - 1);
  slider.value = '0';
  render();
});
slider.addEventListener('input', render);
prev.addEventListener('click', () => { slider.stepDown(); render(); });
next.addEventListener('click', () => { slider.stepUp(); render(); });
render();
