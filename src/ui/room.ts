import { review } from '../core/review.ts';
import { newReplicaId, type Op } from '../core/doc.ts';
import { Room, noonIds } from '../core/room.ts';
import { textEdit, trackReplacement, transform } from './text-edit.ts';
import './room.css';

export function setupRoom() {
  const dialog = document.querySelector<HTMLDialogElement>('#room')!;
  const toggle = document.querySelector<HTMLButtonElement>('#room-toggle')!;
  const launch = document.querySelector<HTMLButtonElement>('#open-room')!;
  const link = document.querySelector<HTMLAnchorElement>('#room-link')!;
  const status = document.querySelector('#room-status')!;
  const drop = document.querySelector<HTMLButtonElement>('#room-drop')!;
  const recovery = document.querySelector('#room-recovery')!;
  const stats = document.querySelector('#room-stats')!;
  const versions = document.querySelector<HTMLDetailsElement>('#room-versions')!;
  const table = versions.querySelector('table')!;
  const editor = document.createElement('textarea');
  editor.id = 'room-text';
  editor.spellcheck = false;
  editor.maxLength = 4096;
  editor.autocomplete = 'off';
  let room: Room;
  let channel: BroadcastChannel | undefined;
  let timer: number | undefined;
  let composing = false;
  let roomId = '';
  // Keep each draft separate when navigating between invitations in one tab.
  const rooms = new Map<string, Room>();

  // Closing a panel temporarily suspends sync. An explicit disconnect or
  // transport error must survive navigation until this room is reconnected.
  const offline = new WeakMap<Room, string>();

  let lastSnapshot = '';
  function renderVersions(now: number) {
    if (!versions.open) return;
    const copies = room.copies(now);
    const snapshot = JSON.stringify(copies);
    if (lastSnapshot === snapshot) return;
    lastSnapshot = snapshot;
    const authors = new Set(copies.map(copy => copy.id));
    for (const copy of copies) {
      for (const id of Object.keys(copy.version)) if (id !== 'starter') authors.add(id);
    }
    const label = (id: string) => id === room.doc.replica ? 'You' : id.slice(-6);
    table.replaceChildren();
    const head = table.createTHead().insertRow();
    for (const title of ['Author', ...copies.map(copy => label(copy.id))]) {
      const cell = document.createElement('th');
      cell.scope = 'col';
      cell.textContent = title;
      head.append(cell);
    }
    const body = table.createTBody();
    for (const author of authors) {
      const row = body.insertRow();
      const name = document.createElement('th');
      name.scope = 'row';
      name.textContent = label(author);
      row.append(name);
      const values = copies.map(copy => copy.version[author] ?? 0);
      const highest = Math.max(...values);
      for (const value of values) {
        const cell = row.insertCell();
        cell.textContent = String(value);
        if (value < highest) {
          cell.className = 'behind';
          cell.setAttribute('aria-label', value + ', behind by ' + (highest - value));
        }
      }
    }
  }
  versions.ontoggle = () => { if (room) renderVersions(Date.now()); };

  function renderRecovery(confirmed: boolean) {
    const trial = room.recovery();
    drop.textContent = trial.phase === 'armed' ? 'Cancel test'
      : trial.phase === 'confirmed' ? 'Skip another edit' : 'Skip next edit';
    drop.disabled = trial.phase === 'dropped' || trial.phase === 'resent' ||
      (trial.phase !== 'armed' && !confirmed);
    let message = '';
    if (trial.phase === 'idle') {
      message = confirmed ? 'Ready. Start the test, then type a letter.'
        : 'Connect two tabs and wait for matching counters.';
    } else if (trial.phase === 'armed') {
      message = 'Ready to skip your next edit. Type in this tab.';
    } else {
      const range = trial.first === trial.last ? 'operation ' + trial.first
        : 'operations ' + trial.first + '–' + trial.last;
      message = 'Skipped ' + range + '. ';
      if (trial.phase === 'dropped') {
        message += 'Waiting for another tab to report its counter.';
      } else {
        message += 'A tab reported ' + trial.seen + '. Sent ' + trial.batch +
          (trial.batch === 1 ? ' operation' : ' operations') + ' to repair the gap. ';
        message += trial.phase === 'confirmed'
          ? 'Tab ' + trial.peer.slice(-6) + ' confirmed through operation ' + trial.last + '.'
          : 'Waiting for confirmation.';
      }
      if (!channel && trial.phase !== 'confirmed') message += ' Reconnect to continue.';
    }
    if (recovery.textContent !== message) recovery.textContent = message;
    recovery.classList.toggle('confirmed', trial.phase === 'confirmed');
  }

  drop.onclick = () => {
    room.toggleLoss(Date.now());
    render();
    if (room.recovery().phase === 'armed') editor.focus();
  };

  const historyPanel = dialog.querySelector<HTMLDetailsElement>('#room-history')!;
  const step = dialog.querySelector<HTMLInputElement>('#review-step')!;
  const notice = dialog.querySelector('#review-status')!;
  const body = dialog.querySelector<HTMLElement>('#review-body')!;
  const refresh = dialog.querySelector<HTMLButtonElement>('#review-refresh')!;
  let snapshot: ReturnType<typeof review> = null;

  const comparison = dialog.querySelector<HTMLElement>('#review-overlap')!;
  const beforeDelete = dialog.querySelector<HTMLButtonElement>('#before-delete')!;
  const firstDelete = dialog.querySelector<HTMLButtonElement>('#first-delete')!;
  const repeatDelete = dialog.querySelector<HTMLButtonElement>('#repeat-delete')!;
  const nextOverlap = dialog.querySelector<HTMLButtonElement>('#next-overlap')!;
  let overlapIndex = 0;

  function showOverlap() {
    const pair = snapshot?.overlaps[overlapIndex];
    comparison.hidden = !pair;
    if (!snapshot || !pair) return;
    const total = snapshot.overlaps.length;
    // JSON escaping keeps line breaks and isolated surrogate units legible.
    dialog.querySelector('#overlap-detail')!.textContent =
      (total > 1 ? (overlapIndex + 1) + ' of ' + total + ' · ' : '') +
      JSON.stringify(pair.unit) + ' · ' + pair.target + ' disappeared in step ' + pair.first +
      ' on this tab. Step ' + pair.again + ' targeted the same ID again.';
    firstDelete.textContent = 'First · ' + pair.first;
    repeatDelete.textContent = 'Again · ' + pair.again;
    beforeDelete.setAttribute('aria-pressed', String(step.valueAsNumber === pair.first - 1));
    firstDelete.setAttribute('aria-pressed', String(step.valueAsNumber === pair.first));
    repeatDelete.setAttribute('aria-pressed', String(step.valueAsNumber === pair.again));
    nextOverlap.hidden = total === 1;
  }

  function jumpToDelete(which: 'before' | 'first' | 'again') {
    if (!snapshot) return;
    const pair = snapshot.overlaps[overlapIndex];
    step.valueAsNumber = which === 'before' ? pair.first - 1 : pair[which];
    showStep();
  }

  beforeDelete.onclick = () => jumpToDelete('before');
  firstDelete.onclick = () => jumpToDelete('first');
  repeatDelete.onclick = () => jumpToDelete('again');
  nextOverlap.onclick = () => {
    if (!snapshot) return;
    overlapIndex = (overlapIndex + 1) % snapshot.overlaps.length;
    jumpToDelete('again');
  };

  function showStep() {
    if (!snapshot) return;
    const run = snapshot.at(step.valueAsNumber, snapshot.overlaps[overlapIndex]?.target);
    const author = run.author === 'starter' ? 'Starting text'
      : run.author === room.doc.replica ? 'You' : 'Tab ' + run.author.slice(-6);
    const count = run.end - run.start;
    const label = 'Step ' + step.value + ' of ' + snapshot.length + ' · ' + author +
      ' · ' + count + ' ' + run.action + (count === 1 ? '' : 's') + ' · ' + run.deleted + ' tombstone' + (run.deleted === 1 ? '' : 's');
    dialog.querySelector('#review-label')!.textContent = label;
    step.setAttribute('aria-valuetext', label);
    const preview = dialog.querySelector<HTMLElement>('#review-text')!;
    if (run.index === null) {
      preview.textContent = run.text || '(empty document)';
    } else {
      // Highlight the whole Unicode scalar even if the target is its low surrogate.
      const i = run.index;
      const start = i > 0 && run.text.codePointAt(i - 1)! > 0xffff ? i - 1 : i;
      const end = start + (run.text.codePointAt(start)! > 0xffff ? 2 : 1);
      const mark = document.createElement('mark');
      mark.textContent = run.text.slice(start, end);
      preview.replaceChildren(run.text.slice(0, start), mark, run.text.slice(end));
      preview.scrollTop = mark.offsetTop - preview.clientHeight / 2;
    }
    const removed = count - run.repeats;
    dialog.querySelector('#review-effect')!.textContent = run.action === 'insert' ? ''
      : removed === 0 ? 'No text changed. Every target was already deleted.'
      : 'Removed ' + removed + ' visible UTF-16 ' + (removed === 1 ? 'unit.' : 'units.') +
        (run.repeats ? ' ' + run.repeats + (run.repeats === 1 ? ' target was already gone.' : ' targets were already gone.') : '');
    showOverlap();
  }

  function capture() {
    snapshot = null;
    overlapIndex = 0;
    body.hidden = true;
    refresh.disabled = true;
    if (!historyPanel.open || !dialog.open) return;
    try {
      snapshot = review(room.doc);
    } catch {
      notice.textContent = 'Replay verification failed. The editor is unchanged.';
      return;
    }
    if (!snapshot) {
      notice.textContent = 'Replay is limited to 16,000 operations. Editing still works.';
      return;
    }
    body.hidden = false;
    step.max = String(snapshot.length);
    step.value = step.max;
    step.disabled = snapshot.length === 1;
    const fmt = (n: number) => n.toLocaleString('en-US');
    dialog.querySelector('#review-size')!.textContent =
      'Rebuilt and verified · ' + fmt(snapshot.operations) + ' operations · ' +
      fmt(snapshot.binary) + ' bytes in Tandem’s binary format vs ' + fmt(snapshot.json) + ' in JSON.';
    showStep();
    updateNotice();
  }

  function updateNotice() {
    if (!snapshot) return;
    const extra = room.doc.appliedCount - snapshot.operations;
    refresh.disabled = !extra;
    const message = extra ? extra + ' newer operation' + (extra === 1 ? '' : 's') + ' in the editor.'
      : snapshot.length === 1 ? 'Type in the editor to add a step.' : 'Replay is up to date.';
    if (notice.textContent !== message) notice.textContent = message;
  }
  historyPanel.ontoggle = capture;
  refresh.onclick = capture;
  step.oninput = showStep;

  const letters = dialog.querySelector<HTMLDetailsElement>('#room-letters')!;
  const picks = letters.querySelectorAll<HTMLButtonElement>('button');
  const result = letters.querySelector('#letter-result')!;
  function showLetters() {
    if (!room || !letters.open) return;
    let deleted = 0;
    picks.forEach((button, i) => {
      const id = noonIds[i];
      const index = room.doc.inspect(id)?.index;
      if (index == null) deleted++;
      button.disabled = index == null;
      const label = id + ' · ' + (index == null ? 'deleted' : 'position ' + (index + 1));
      const detail = button.querySelector('span')!;
      if (detail.textContent !== label) detail.textContent = label;
    });
    const message = [
      'Each button selects one original letter. Its position can change, but its ID stays the same.',
      'One original “o” is gone. Deleting that same ID twice only removes one letter.',
      'Both original IDs were deleted. Typing another “o” creates a new ID.',
    ][deleted];
    if (result.textContent !== message) result.textContent = message;
  }
  letters.ontoggle = showLetters;
  picks.forEach((button, i) => {
    button.onclick = () => {
      const index = room.doc.inspect(noonIds[i])?.index;
      if (index == null || composing) return;
      editor.focus();
      editor.setSelectionRange(index, index + 1);
    };
  });

  function render() {
    showLetters();
    updateNotice();
    const now = Date.now();
    const { peers, confirmed, unconfirmed } = room.status(now);
    const message = !channel ? offline.get(room) ?? 'Disconnected · edits stay in this tab'
      : !peers ? 'Waiting for another tab'
      : confirmed ? 'Version counters match' : 'Exchanging edits…';
    if (status.textContent !== message) status.textContent = message;
    status.classList.toggle('confirmed', confirmed);
    toggle.textContent = channel ? 'Disconnect' : 'Reconnect';
    stats.textContent = `${peers} other tab${peers === 1 ? '' : 's'} · ${unconfirmed} local operation${unconfirmed === 1 ? '' : 's'} unconfirmed · ${room.received} received`;
    renderRecovery(confirmed);
    renderVersions(now);
  }

  function disconnect(reason?: string) {
    if (reason) offline.set(room, reason);
    window.clearInterval(timer);
    room.disconnect();
    channel?.close();
    channel = undefined;
    render();
  }

  function connect() {
    if (channel) return;
    if (offline.has(room)) {
      render();
      return;
    }
    try {
      const bus = new BroadcastChannel('tandem:' + roomId);
      channel = bus;
      bus.onmessage = event => {
        // During composition, rely on the next vector exchange to catch up.
        if (channel !== bus || composing) return;
        try {
          const changes = room.receive(event.data, Date.now());
          if (changes.length) {
            let start = editor.selectionStart, end = editor.selectionEnd;
            const direction = editor.selectionDirection;
            for (const change of changes) {
              start = transform(start, change);
              end = transform(end, change);
            }
            editor.value = room.doc.text();
            editor.setSelectionRange(start, end, direction);
          }
          render();
        } catch {
          disconnect('Incompatible edit received. Disconnected to preserve this copy.');
        }
      };
      timer = window.setInterval(() => { room.pulse(); render(); }, 2000);
      room.connect();
      render();
    } catch {
      disconnect('Tab sync is unavailable in this browser. Edits stay in this tab.');
    }
  }

  const takeReplacement = trackReplacement(editor);
  function commit() {
    if (composing) return;
    const caret = editor.selectionStart === editor.selectionEnd ? editor.selectionEnd : undefined;
    const { start, removed, added } = textEdit(room.doc.text(), editor.value, caret, takeReplacement());
    const ops: Op[] = [];
    if (removed) ops.push(...room.doc.delete(start, removed));
    if (added) ops.push(...room.doc.insert(start, added));
    room.publish(ops);
    render();
  }
  editor.oninput = commit;
  editor.addEventListener('compositionstart', () => composing = true);
  function finish() {
    if (!composing) return;
    composing = false;
    commit();
    room.pulse();
  }
  editor.addEventListener('compositionend', finish);
  editor.addEventListener('blur', finish);
  toggle.onclick = () => {
    if (channel) {
      disconnect('Disconnected · edits stay here until you reconnect');
    } else {
      offline.delete(room);
      connect();
    }
  };

  function open(id: string) {
    if (dialog.open && id === roomId) return;
    if (roomId) {
      finish();
      disconnect();
    }
    if (id !== roomId) {
      roomId = id;
      room = rooms.get(id) ?? new Room(newReplicaId('tab'), message => {
        if (id === roomId) channel?.postMessage(message);
      });
      rooms.set(id, room);
      editor.value = room.doc.text();
      document.querySelector('#room-label')!.textContent = 'This tab · ' + room.doc.replica.slice(-6);
      link.href = location.pathname + '#tabs/' + roomId;
    }
    document.querySelector('#room-editor')!.append(editor);
    if (!dialog.open) dialog.showModal();
    capture();
    connect();
  }
  launch.onclick = () => {
    const id = roomId || crypto.randomUUID();
    // An unqualified #tabs entry would reopen the most recent invitation
    // on Back, silently hiding the original disconnected draft.
    if (!location.hash || location.hash === '#tabs') {
      history.replaceState(history.state, '', '#tabs/' + id);
    }
    open(id);
  };
  dialog.onclose = () => {
    if (dialog.open) return;
    finish();
    disconnect();
    editor.remove();
    capture();
    if (location.hash === '#tabs' || location.hash.startsWith('#tabs/')) history.replaceState(null, '', location.pathname + location.search);
  };
  function navigate() {
    const invited = /^#tabs\/([a-f0-9-]{36})$/.exec(location.hash);
    if (invited) open(invited[1]);
    else if (location.hash === '#tabs') launch.click();
    else if (dialog.open) dialog.close();
  }
  navigate();
  window.addEventListener('hashchange', navigate);

  // A page restored from the back/forward cache keeps its in-memory copy.
  let suspended: Room | undefined;
  window.addEventListener('pagehide', () => {
    suspended = channel ? room : undefined;
    if (suspended) disconnect();
  });
  window.addEventListener('pageshow', event => {
    if (event.persisted && suspended === room && dialog.open) connect();
    suspended = undefined;
  });
}
