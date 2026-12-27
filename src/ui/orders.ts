import { authors, cases, explore } from '../core/orders.ts';
import './orders.css';

export function setupOrders(pause: HTMLButtonElement, paused: () => boolean) {
  const dialog = document.querySelector<HTMLDialogElement>('#orders')!;
  const range = dialog.querySelector<HTMLInputElement>('#batch')!;
  const get = (id: string) => dialog.querySelector<HTMLElement>('#' + id)!;
  let runs = explore(cases[0]);
  let selected = 0;
  let resume = false;

  function paint() {
    const step = range.valueAsNumber;
    get('batch-label').textContent = 'Batches delivered · ' + step + ' / 3';
    const frames = runs.map(run => run.frames[step]);
    get('results').replaceChildren(...runs.map(({ order }, i) => {
      const row = document.createElement('div');
      row.className = 'order-row';
      const sequence = document.createElement('span');
      sequence.setAttribute('aria-label', order.map(id => authors[id]).join(', '));
      for (const [j, id] of order.entries()) {
        const badge = document.createElement('b');
        badge.textContent = authors[id][0];
        badge.dataset.author = String(id);
        if (j >= step) badge.className = 'waiting';
        sequence.append(badge);
      }
      row.append(sequence);
      for (const value of [frames[i].naive, frames[i].stable]) {
        const cell = document.createElement('span');
        cell.textContent = value || '∅';
        row.append(cell);
      }
      return row;
    }));
    const count = (key: 'naive' | 'stable') => new Set(frames.map(f => f[key])).size;
    get('summary').textContent = 'Distinct texts by position: ' + count('naive') + ' · By ID: ' + count('stable');
    get('why').textContent = step === 3 ? cases[selected].why :
      'At this point the copies may have received different edits. Move to step 3 to compare the same set of changes.';
  }

  function select(index: number) {
    selected = index;
    const scenario = cases[index];
    runs = explore(scenario);
    get('seed').textContent = scenario.initial;
    get('presets').querySelectorAll('button').forEach((btn, i) => btn.setAttribute('aria-pressed', String(i === index)));
    get('edits').replaceChildren(...scenario.edits.map((edit, i) => {
      const el = document.createElement('span');
      el.dataset.author = String(i);
      el.textContent = authors[i] + ('insert' in edit ? ' + “' + edit.insert.trim() + '”' :
        ' − “' + scenario.initial.slice(edit.at, edit.at + edit.remove) + '”');
      return el;
    }));
    range.value = '3';
    paint();
  }

  cases.forEach((scenario, i) => {
    const btn = document.createElement('button');
    btn.textContent = scenario.title;
    btn.onclick = () => select(i);
    get('presets').append(btn);
  });
  range.oninput = paint;
  function open() {
    if (dialog.open) return;
    resume = !paused();
    if (resume) pause.click();
    select(selected);
    dialog.showModal();
  }
  document.getElementById('compare')!.onclick = open;
  dialog.onclose = () => {
    if (resume && paused()) pause.click();
    if (location.hash === '#orders') history.replaceState(null, '', location.pathname + location.search);
  };
  if (location.hash === '#orders') open();
  window.addEventListener('hashchange', () => {
    if (location.hash === '#orders') open();
  });
}
