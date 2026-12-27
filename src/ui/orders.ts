import { authors, cases, explore, choices, customCase, parseOrderLink, presets } from '../core/orders.ts';
import './orders.css';

export function setupOrders(pause: HTMLButtonElement, paused: () => boolean) {
  const dialog = document.querySelector<HTMLDialogElement>('#orders')!;
  const range = dialog.querySelector<HTMLInputElement>('#batch')!;
  const get = (id: string) => dialog.querySelector<HTMLElement>('#' + id)!;
  const picks = [1, 1, 1];
  const custom = get('custom-edits');
  const link = get('order-link') as HTMLAnchorElement;
  let scenario = cases[0];
  let runs = explore(scenario);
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
    const explanation = scenario.why || (picks.every(id => id === 1)
      ? 'Everyone deleted b. Position 1 points to c, then d, after the first delete. All six orders agree on the wrong text. Stable IDs remove b just once.'
      : count('naive') > 1
      ? 'The same three edits gave ' + count('naive') + ' results by position. Move back one batch to see which letters shifted.'
      : frames[0].naive !== frames[0].stable
        ? 'Both methods agree across orders but produce different text. Agreement alone cannot tell you which edits were intended.'
        : 'Both methods agree here. Try inserting before a letter another author deletes.');
    const suffix = custom.hidden ? '' : '/' + picks.join('-');
    link.href = location.pathname + '#orders/' + presets[selected] + '/' + step + suffix;
    get('why').textContent = step === 3 ? explanation :
      'At this point the copies may have received different edits. Move to step 3 to compare the same set of changes.';
  }

  function select(index: number, step = 3) {
    selected = index;
    const building = index === cases.length;
    custom.hidden = !building;
    get('edits').hidden = building;
    scenario = building ? customCase(picks) : cases[index];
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
    range.value = String(step);
    paint();
  }

  const inputs = authors.map((name, author) => {
    const label = document.createElement('label');
    label.dataset.author = String(author);
    label.textContent = name;
    const input = document.createElement('select');
    for (const choice of choices[author]) input.add(new Option(choice.label));
    input.selectedIndex = picks[author];
    input.onchange = () => {
      picks[author] = input.selectedIndex;
      select(cases.length, range.valueAsNumber);
    };
    label.append(input);
    custom.append(label);
    return input;
  });

  [...cases, customCase(picks)].forEach((scenario, i) => {
    const btn = document.createElement('button');
    btn.textContent = scenario.title;
    btn.onclick = () => select(i);
    get('presets').append(btn);
  });
  range.oninput = paint;
  function open(index = selected, step = 3) {
    if (!dialog.open) {
      resume = !paused();
      if (resume) pause.click();
      dialog.showModal();
    }
    select(index, step);
  }
  document.getElementById('compare')!.onclick = () => open();
  dialog.onclose = () => {
    if (resume && paused()) pause.click();
    if (location.hash.startsWith('#orders')) history.replaceState(null, '', location.pathname + location.search);
  };
  function navigate() {
    const parsed = parseOrderLink(location.hash);
    if (parsed) {
      if (parsed.index === cases.length) {
        parsed.picks.forEach((id, i) => inputs[i].selectedIndex = picks[i] = id);
      }
      open(parsed.index, parsed.step);
    } else if (location.hash === '#orders') open(0);
    else if (dialog.open) dialog.close();
  }
  navigate();
  window.addEventListener('hashchange', navigate);
}
