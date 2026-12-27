import { newReplicaId, type Op } from '../core/doc.ts';
import { Room } from '../core/room.ts';
import { textEdit, transform } from './text-edit.ts';
import './room.css';

export function setupRoom() {
  const dialog = document.querySelector<HTMLDialogElement>('#room')!;
  const toggle = document.querySelector<HTMLButtonElement>('#room-toggle')!;
  const launch = document.querySelector<HTMLButtonElement>('#open-room')!;
  const link = document.querySelector<HTMLAnchorElement>('#room-link')!;
  const status = document.querySelector('#room-status')!;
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

  function render() {
    const now = Date.now();
    const { peers, confirmed, unconfirmed } = room.status(now);
    const message = !channel ? offline.get(room) ?? 'Disconnected · edits stay in this tab'
      : !peers ? 'Waiting for another tab'
      : confirmed ? 'Version counters match' : 'Exchanging edits…';
    if (status.textContent !== message) status.textContent = message;
    status.classList.toggle('confirmed', confirmed);
    toggle.textContent = channel ? 'Disconnect' : 'Reconnect';
    stats.textContent = `${peers} other tab${peers === 1 ? '' : 's'} · ${unconfirmed} local operation${unconfirmed === 1 ? '' : 's'} unconfirmed · ${room.received} received`;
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

  function commit() {
    if (composing) return;
    const { start, removed, added } = textEdit(room.doc.text(), editor.value);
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
    connect();
  }
  launch.onclick = () => open(roomId || crypto.randomUUID());
  dialog.onclose = () => {
    if (dialog.open) return;
    finish();
    disconnect();
    editor.remove();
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
