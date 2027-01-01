/// <reference types="vite/client" />
import { setupRoom } from './room.ts';
import { setupOrders } from "./orders.ts";
import './style.css';
import { deletionSpan, splitsPair, textEdit, trackReplacement, type Replacement, transform } from './text-edit.ts';
import { Doc, type Change, type TreeSnapshot } from '../core/doc.ts';
import { agreement } from '../core/agreement.ts';
import { NaiveDoc } from '../core/naive.ts';
import { Network, type Delivery, type Packet } from '../core/net.ts';
import { Rng } from '../core/rng.ts';

// ------------------------------------------------------------------ setup

type AnyDoc = Doc | NaiveDoc;
type Algo = 'tandem' | 'naive';

const PEOPLE = [
  { id: 'alice', name: 'Alice', color: '#ff6b5b' },
  { id: 'bob', name: 'Bob', color: '#3dd6c6' },
  { id: 'carol', name: 'Carol', color: '#ffc145' },
];
const IDS = PEOPLE.map((p) => p.id);
const COLOR: Record<string, string> = Object.fromEntries(PEOPLE.map((p) => [p.id, p.color]));
const LINKS: [number, number][] = [
  [0, 1],
  [1, 2],
  [0, 2],
];

// Each robot writes in its own voice so you can tell them apart without colour.
const BOT_LINES: Record<string, string[]> = {
  alice: ['ship it on friday. ', 'the parser handles unicode now. ', 'who moved my semicolon? ', 'todo: more tests. ', 'naming things is hard. '],
  bob: ['LGTM WITH NITS. ', 'CACHE INVALIDATION AGAIN. ', 'WORKS ON MY MACHINE. ', 'RENAME THIS VARIABLE. ', 'ROLL BACK? '],
  carol: ['~coffee break~ ', '~merge conflicts are a myth~ ', '~one more deploy~ ', '~trust the gossip~ ', '~ship small~ '],
};

const MAX_DOC = 420;
const GOSSIP_EVERY = 1500;
const rng = new Rng((Date.now() ^ 0x5bd1e995) >>> 0);

const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches;

const $ = <T extends HTMLElement>(sel: string) => document.querySelector(sel) as T;

const state = {
  algo: 'tandem' as Algo,
  net: null as unknown as Network<AnyDoc>,
  paused: false,
  speed: 1,
  chaos: true,
  gossip: true,
  sinceGossip: 0,
  gossipRounds: 0,
  treeWho: 'alice',
  dirty: new Set<string>(),
  treeDirty: true,
  effects: [] as Effect[],
  hoverLink: -1,
  mouse: { x: 0, y: 0 },
};

interface Bot {
  cursor: number;
  line: number;
  pos: number;
  wait: number;
}
const bots: Record<string, Bot> = {};

interface Effect {
  x: number;
  y: number;
  color: string;
  born: number;
  kind: 'ring' | 'cross';
}

// ------------------------------------------------------------------ controls

const sliders = {
  latency: $<HTMLInputElement>('#latency'),
  loss: $<HTMLInputElement>('#loss'),
  dup: $<HTMLInputElement>('#dup'),
  speed: $<HTMLInputElement>('#speed'),
};

function readSettings() {
  const max = Number(sliders.latency.value);
  return {
    minLatency: Math.round(max * 0.25),
    maxLatency: max,
    dropRate: Number(sliders.loss.value),
    dupRate: Number(sliders.dup.value),
  };
}

function syncOutputs() {
  $('#latencyOut').textContent = `${Math.round(Number(sliders.latency.value) * 0.25)}–${sliders.latency.value} ms`;
  $('#lossOut').textContent = `${Math.round(Number(sliders.loss.value) * 100)}%`;
  $('#dupOut').textContent = `${Math.round(Number(sliders.dup.value) * 100)}%`;
  $('#speedOut').textContent = `${Number(sliders.speed.value).toFixed(2)}×`;
  state.speed = Number(sliders.speed.value);
  if (state.net) state.net.settings = readSettings();
}

function setSliders(v: Partial<Record<keyof typeof sliders, number>>) {
  for (const [k, val] of Object.entries(v)) sliders[k as keyof typeof sliders].value = String(val);
  syncOutputs();
}

for (const s of Object.values(sliders)) s.addEventListener('input', syncOutputs);

const chaosBox = $<HTMLInputElement>('#chaos');
const gossipBox = $<HTMLInputElement>('#gossip');
function setChaos(on: boolean) {
  state.chaos = on;
  chaosBox.checked = on;
}
chaosBox.addEventListener('change', () => (state.chaos = chaosBox.checked));
gossipBox.addEventListener('change', () => (state.gossip = gossipBox.checked));

const pauseBtn = $<HTMLButtonElement>('#pause');
pauseBtn.addEventListener('click', () => {
  state.paused = !state.paused;
  pauseBtn.textContent = state.paused ? 'Play' : 'Pause';
  pauseBtn.setAttribute('aria-expanded', String(state.paused));
  $('#packet-tools').hidden = !state.paused;
  if (state.paused) {
    state.effects = [];
    for (const id of IDS) views[id].pulseUntil = 0;
    packetNote.textContent = packetHint;
  }
  restartClock();
});
$('#heal').addEventListener('click', () => {
  state.net.healAll();
  refreshIsolation();
});
$('#reset').addEventListener('click', () => {
  cancelScenario();
  lastScenario = null;
  reset(state.algo);
  caption('Fresh start. Type in any box, or <strong>click a link</strong> on the map to cut it.');
});

const algoSeg = $('#algo');
algoSeg.addEventListener('click', (e) => {
  const algo = (e.target as HTMLElement).closest('button')?.dataset.algo as Algo | undefined;
  if (!algo || algo === state.algo) return;
  if (lastScenario) {
    runScenario(lastScenario, algo);
    return;
  }
  cancelScenario();
  reset(algo);
  caption(
    algo === 'naive'
      ? 'Now every edit is sent as <strong>“insert this text at index i”</strong>. Watch the hashes under each box: once edits cross on the wire, the replicas stop agreeing.'
      : 'Back to the CRDT. Every character has a unique id and a place in a tree, so replicas agree no matter what order edits arrive in.',
  );
});

function setAlgoButtons() {
  algoSeg.querySelectorAll('button').forEach((b) => {
    b.classList.toggle('on', b.dataset.algo === state.algo);
    b.setAttribute('aria-pressed', String(b.dataset.algo === state.algo));
  });
}

function caption(html: string) {
  $('#caption').innerHTML = html;
}

const packetHint = 'Type in a copy and follow the packets. Once the queue is empty, send counters to repair gaps. Robots wait for Play.';
const packetNote = $('#packet-note');
const nextPacket = $<HTMLButtonElement>('#next-packet');
const sendCounters = $<HTMLButtonElement>('#send-counters');

const packetHistory = $<HTMLDetailsElement>('#packet-history');
const receipts = packetHistory.querySelector('ol')!;

function recordPacket(now: number, description: string) {
  const item = document.createElement('li');
  const time = document.createElement('time');
  time.dateTime = 'PT' + (now / 1000).toFixed(3) + 'S';
  time.textContent = Math.round(now) + ' ms';
  item.append(time, description);
  receipts.append(item);
  if (receipts.childElementCount > 24) receipts.firstElementChild!.remove();
  $('#receipt-count').textContent = receipts.childElementCount === 24
    ? 'last 24' : String(receipts.childElementCount);
  packetHistory.hidden = false;
}

function showQueue() {
  const count = state.net.packets.length;
  $('#queue-count').textContent = count + (count === 1 ? ' packet queued' : ' packets queued');
  const focus = document.activeElement;
  nextPacket.disabled = !count;
  sendCounters.disabled = count > 0;
  if (focus === sendCounters && count) nextPacket.focus({ preventScroll: true });
  if (focus === nextPacket && !count) packetNote.focus({ preventScroll: true });
}

nextPacket.onclick = () => {
  if (!state.paused || composing) return;
  const net = state.net;
  const sent = net.counters.sent;
  const start = net.now;
  const counts = IDS.map(id => net.doc(id).appliedCount);
  const event = net.stepPacket();
  if (!event) return;
  // Manual deliveries advance packet timestamps, not scenario deadlines.
  for (const waiter of waiters) waiter.at += net.now - start;
  const { packet, changes, outcome } = event;
  const { msg, from, to } = packet;
  const name = (id: string) => PEOPLE[IDS.indexOf(id)].name;
  const label = msg.kind === 'sync' ? 'counters' : msg.ops.length + (msg.ops.length === 1 ? ' operation' : ' operations');
  if (changes.length) {
    applyRemote(to, changes);
    views[to].pulseUntil = 0;
  }
  const result = outcome === 'cut' ? 'Blocked by a cut link.'
    : outcome === 'dropped' ? 'Lost in transit.'
    : msg.kind === 'sync' ? (net.counters.sent > sent ? 'Repair queued.' : 'No missing edits to send.')
    : changes.length ? 'Text updated.'
    : state.algo === 'tandem' && net.doc(to).appliedCount === counts[IDS.indexOf(to)] && !net.doc(to).pendingCount
      ? 'Already applied. No duplicate text.'
      : 'Delivered without changing the text.';
  const held = net.doc(to).pendingCount;
  let summary = '';
  if (!net.packets.length) {
    const phase = agreement(IDS.map(id => net.doc(id))).phase;
    summary = phase === 'agreed' ? ' All three copies agree.'
      : phase === 'diverged' || phase === 'skipped' ? ' Check the replica histories below.'
      : LINKS.some(([a,b]) => net.isCut(IDS[a], IDS[b])) ? ' Heal links, then send counters.'
      : ' Send counters to check for gaps.';
  }
  const description = '#' + (packet.seq + 1) + ' · ' + name(from) + ' → ' + name(to) + ' · ' + label +
    '. ' + result + (held ? ' ' + name(to) + ' has ' + held + ' pending.' : '');
  recordPacket(net.now, description);
  packetNote.textContent = description + summary;
};

sendCounters.onclick = () => {
  if (!state.paused || state.net.packets.length || composing) return;
  state.net.antiEntropy();
  state.gossipRounds++;
  packetNote.textContent = 'Each replica sent its counters to both peers. Deliver a report to check for missing edits.';
};

// ------------------------------------------------------------------ editors

interface View {
  id: string;
  root: HTMLElement;
  ta: HTMLTextAreaElement;
  back: HTMLElement;
  meta: HTMLElement;
  foot: HTMLElement;
  iso: HTMLButtonElement;
  pulseUntil: number;
}
const views: Record<string, View> = {};
// Give the native input method temporary ownership of the textarea. The
// simulator clock stops while a draft is open, independently of manual pause.
let composing: string | null = null;

function buildEditors() {
  const host = $('#replicas');
  for (const p of PEOPLE) {
    const root = document.createElement('section');
    root.className = 'replica';
    root.style.setProperty('--c', p.color);
    root.innerHTML = `
      <header><span class="dot"></span><b>${p.name}</b><span class="meta"></span><button type="button" class="iso">Go offline</button></header>
      <div class="editor"><div class="backdrop" aria-hidden="true"></div><textarea spellcheck="false" aria-label="${p.name}'s copy of the document"></textarea></div>
      <footer></footer>`;
    host.appendChild(root);
    const view: View = {
      id: p.id,
      root,
      ta: root.querySelector('textarea')!,
      back: root.querySelector('.backdrop')!,
      meta: root.querySelector('.meta')!,
      foot: root.querySelector('footer')!,
      iso: root.querySelector('.iso')!,
      pulseUntil: 0,
    };
    const takeReplacement = trackReplacement(view.ta);
    const commitInput = () => {
      const { value, selectionStart, selectionEnd } = view.ta;
      localEdit(p.id, value, selectionStart === selectionEnd ? selectionEnd : undefined, takeReplacement());
    };
    view.ta.addEventListener('compositionstart', () => {
      composing = p.id;
      root.classList.add('composing');
    });
    const finishComposition = () => {
      if (composing !== p.id) return;
      composing = null;
      root.classList.remove('composing');
      commitInput();
    };
    view.ta.addEventListener('compositionend', finishComposition);
    view.ta.addEventListener('blur', finishComposition);
    view.ta.addEventListener('input', () => {
      if (composing !== p.id) commitInput();
    });
    view.ta.addEventListener('scroll', () => (view.back.scrollTop = view.ta.scrollTop));
    view.iso.addEventListener('click', () => {
      state.net.isolate(p.id, !isIsolated(p.id));
      refreshIsolation();
    });
    views[p.id] = view;
  }
}

/** Turn whatever the textarea now holds into CRDT ops by diffing. */
function localEdit(id: string, next: string, caret?: number, selection?: Replacement) {
  const doc = state.net.doc(id);
  const prev = doc.text();
  if (prev === next) return;
  if (state.paused) packetNote.textContent = 'Local edit queued. Choose Next packet to follow it.';
  const { start: p, removed, added } = textEdit(prev, next, caret, selection);
  const bot = bots[id];
  if (bot) {
    if (removed) bot.cursor = transform(bot.cursor, { kind: 'delete', index: p, length: removed, by: id });
    if (added) bot.cursor = transform(bot.cursor, { kind: 'insert', index: p, text: added, by: id });
  }
  const ops: { id: { r: string; c: number } }[] = [];
  if (removed > 0) ops.push(...doc.delete(p, removed));
  if (added) ops.push(...doc.insert(p, added));
  state.net.broadcast(id, ops);
  markDirty(id);
}

function applyRemote(id: string, changes: Change[]) {
  if (changes.length === 0) return;
  const view = views[id];
  let start = view.ta.selectionStart;
  let end = view.ta.selectionEnd;
  for (const c of changes) {
    start = transform(start, c);
    end = transform(end, c);
    if (bots[id]) bots[id].cursor = transform(bots[id].cursor, c);
  }
  const focused = document.activeElement === view.ta;
  view.ta.value = state.net.doc(id).text();
  if (focused) view.ta.setSelectionRange(start, end);
  view.pulseUntil = performance.now() + 260;
  markDirty(id);
}

function markDirty(id: string) {
  state.dirty.add(id);
  if (id === state.treeWho) state.treeDirty = true;
}

const escapeHtml = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

function renderEditor(id: string) {
  if (composing === id) return;
  const view = views[id];
  const doc = state.net.doc(id);
  const text = doc.text();
  if (view.ta.value !== text) view.ta.value = text;
  const authors = doc.authors();
  let html = '';
  let i = 0;
  while (i < text.length) {
    let j = i;
    while (j < text.length && authors[j] === authors[i]) j++;
    html += `<span style="color:${COLOR[authors[i]] ?? 'inherit'}">${escapeHtml(text.slice(i, j))}</span>`;
    i = j;
  }
  view.back.innerHTML = html + '​';
  view.back.scrollTop = view.ta.scrollTop;
}

function isIsolated(id: string) {
  return IDS.filter((o) => o !== id).every((o) => state.net.isCut(id, o));
}

function refreshIsolation() {
  for (const id of IDS) {
    const off = isIsolated(id);
    views[id].iso.textContent = off ? 'Reconnect' : 'Go offline';
    views[id].iso.setAttribute('aria-label', views[id].iso.textContent + ' · ' + PEOPLE[IDS.indexOf(id)].name);
    views[id].iso.classList.toggle('on', off);
    views[id].root.classList.toggle('isolated', off);
  }
}

// ------------------------------------------------------------------ robots

function newBot(): Bot {
  return { cursor: 0, line: rng.int(0, 4), pos: 0, wait: rng.range(0, 600) };
}

function botType(id: string, text: string) {
  const doc = state.net.doc(id);
  const bot = bots[id];
  bot.cursor = Math.min(bot.cursor, doc.length);
  const ops = doc.insert(bot.cursor, text);
  bot.cursor += text.length;
  state.net.broadcast(id, ops);
  markDirty(id);
}

function botDelete(id: string, at: number, len: number) {
  const doc = state.net.doc(id);
  ({ start: at, length: len } = deletionSpan(doc.text(), at, len));
  if (len <= 0) return;
  const ops = doc.delete(at, len);
  const bot = bots[id];
  bot.cursor = transform(bot.cursor, { kind: 'delete', index: at, length: len, by: id });
  state.net.broadcast(id, ops);
  markDirty(id);
}

function botStep(id: string, dt: number) {
  const bot = bots[id];
  bot.wait -= dt;
  if (bot.wait > 0) return;
  bot.wait = rng.range(60, 240);
  if (document.activeElement === views[id].ta) return; // never fight a human
  const doc = state.net.doc(id);
  const text = doc.text();
  bot.cursor = Math.min(bot.cursor, text.length);
  if (splitsPair(text, bot.cursor)) bot.cursor++;
  const roll = rng.next();
  if (text.length > MAX_DOC && roll < 0.3) {
    // Keep documents short enough to read: cut a phrase somewhere.
    const at = rng.int(0, text.length - 20);
    botDelete(id, at, rng.int(8, 20));
  } else if (roll < 0.04 && text.length > 0) {
    // Jump to just after a random space (or the end).
    const spaces: number[] = [];
    for (let i = 0; i < text.length; i++) if (text[i] === ' ') spaces.push(i + 1);
    bot.cursor = spaces.length && rng.chance(0.7) ? rng.pick(spaces) : text.length;
  } else if (roll < 0.1 && bot.cursor > 0) {
    botDelete(id, bot.cursor - 1, 1);
  } else {
    const lines = BOT_LINES[id];
    const line = lines[bot.line % lines.length];
    botType(id, line[bot.pos]);
    bot.pos++;
    if (bot.pos >= line.length) {
      bot.pos = 0;
      bot.line = rng.int(0, lines.length - 1);
    }
  }
}

// ------------------------------------------------------------------ network map

const canvas = $<HTMLCanvasElement>('#net');
const ctx = canvas.getContext('2d')!;
let W = 0;
let H = 0;
let stacked = false;
let centers: number[] = [];

function resizeCanvas() {
  const r = canvas.getBoundingClientRect();
  const dpr = window.devicePixelRatio || 1;
  W = r.width;
  H = r.height;
  canvas.width = Math.round(W * dpr);
  canvas.height = Math.round(H * dpr);
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  stacked = W < 720;
  centers = IDS.map(id => {
    const rect = views[id].root.getBoundingClientRect();
    return rect.left - r.left + rect.width / 2;
  });
}

const linkBtns = LINKS.map(([a, b]) => {
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = 'link-btn';
  btn.addEventListener('click', () => {
    state.net.setCut(IDS[a], IDS[b], !state.net.isCut(IDS[a], IDS[b]));
    refreshIsolation();
  });
  $('#linkBtns').appendChild(btn);
  return btn;
});

/** Keep the HTML cut/reconnect buttons on each link's midpoint. */
function placeLinkButtons() {
  LINKS.forEach(([a, b], i) => {
    const m = linkPoint(a, b, 0.5);
    const cut = state.net.isCut(IDS[a], IDS[b]);
    const btn = linkBtns[i];
    btn.style.left = `${m.x}px`;
    btn.style.top = `${m.y}px`;
    btn.textContent = cut ? 'reconnect' : '✂ cut';
    btn.setAttribute('aria-pressed', String(cut));
    btn.setAttribute('aria-label', `${PEOPLE[a].name}–${PEOPLE[b].name} link: ${cut ? 'cut, press to reconnect' : 'connected, press to cut'}`);
  });
}

function nodePos(i: number): { x: number; y: number } {
  if (stacked) {
    const pts = [
      { x: W * 0.18, y: H * 0.72 },
      { x: W * 0.5, y: H * 0.24 },
      { x: W * 0.82, y: H * 0.72 },
    ];
    return pts[i];
  }
  return { x: centers[i], y: H - 40 };
}

/** Control point for the curve of link a-b. */
function linkCtrl(a: number, b: number) {
  const p = nodePos(a);
  const q = nodePos(b);
  // How high the curve peaks above the nodes; a quadratic Bézier's control
  // point sits at twice that height.
  const lift = stacked ? 0 : Math.abs(a - b) === 2 ? H - 62 : 40;
  return { x: (p.x + q.x) / 2, y: (p.y + q.y) / 2 - lift * 2 };
}

/** Point at t along the link from a to b, offset sideways by `lane` pixels. */
function linkPoint(a: number, b: number, t: number, lane = 0) {
  const p = nodePos(a);
  const q = nodePos(b);
  const c = linkCtrl(Math.min(a, b), Math.max(a, b));
  const u = 1 - t;
  const x = u * u * p.x + 2 * u * t * c.x + t * t * q.x;
  const y = u * u * p.y + 2 * u * t * c.y + t * t * q.y;
  if (!lane) return { x, y };
  const dx = 2 * u * (c.x - p.x) + 2 * t * (q.x - c.x);
  const dy = 2 * u * (c.y - p.y) + 2 * t * (q.y - c.y);
  const len = Math.hypot(dx, dy) || 1;
  return { x: x - (dy / len) * lane, y: y + (dx / len) * lane };
}

function hitLink(x: number, y: number): number {
  let best = -1;
  let bestD = 12;
  LINKS.forEach(([a, b], i) => {
    // Skip the ends, which sit inside the node circles where links overlap.
    for (let k = 8; k <= 92; k++) {
      const pt = linkPoint(a, b, k / 100);
      const d = Math.hypot(pt.x - x, pt.y - y);
      if (d < bestD) {
        bestD = d;
        best = i;
      }
    }
  });
  return best;
}

canvas.addEventListener('mousemove', (e) => {
  const r = canvas.getBoundingClientRect();
  state.mouse = { x: e.clientX - r.left, y: e.clientY - r.top };
  state.hoverLink = hitLink(state.mouse.x, state.mouse.y);
  canvas.style.cursor = state.hoverLink >= 0 ? 'pointer' : 'default';
});
canvas.addEventListener('mouseleave', () => (state.hoverLink = -1));
canvas.addEventListener('click', (e) => {
  const r = canvas.getBoundingClientRect();
  const i = hitLink(e.clientX - r.left, e.clientY - r.top);
  if (i < 0) return;
  const [a, b] = LINKS[i];
  state.net.setCut(IDS[a], IDS[b], !state.net.isCut(IDS[a], IDS[b]));
  refreshIsolation();
});

function packetT(p: Packet) {
  const span = p.deliverAt - p.sentAt || 1;
  return Math.max(0, Math.min(1, (state.net.now - p.sentAt) / span));
}

function draw(now: number) {
  ctx.clearRect(0, 0, W, H);
  const net = state.net;

  // Links.
  LINKS.forEach(([a, b], i) => {
    const cut = net.isCut(IDS[a], IDS[b]);
    const p = nodePos(a);
    const q = nodePos(b);
    const c = linkCtrl(a, b);
    ctx.beginPath();
    ctx.moveTo(p.x, p.y);
    ctx.quadraticCurveTo(c.x, c.y, q.x, q.y);
    ctx.setLineDash(cut ? [5, 6] : []);
    ctx.lineWidth = state.hoverLink === i ? 3 : 1.5;
    ctx.strokeStyle = cut ? 'rgba(255,77,109,0.7)' : state.hoverLink === i ? '#e8e6e1' : '#6b7380';
    ctx.stroke();
    ctx.setLineDash([]);
  });

  // Packets.
  for (const p of net.packets) {
    const a = IDS.indexOf(p.from);
    const b = IDS.indexOf(p.to);
    const t = packetT(p);
    const cut = net.isCut(p.from, p.to);
    if (cut && t > 0.5) continue; // stopped at the break
    let alpha = 1;
    if (p.lost && t > 0.5) alpha = Math.max(0, 1 - (t - 0.5) * 5);
    if (alpha <= 0) continue;
    const pt = linkPoint(a, b, t, a < b ? 4 : -4);
    ctx.globalAlpha = alpha;
    if (p.msg.kind === 'ops') {
      const r = 3 + Math.min(4, Math.log2(p.msg.ops.length + 1));
      ctx.fillStyle = COLOR[p.from];
      ctx.shadowColor = COLOR[p.from];
      ctx.shadowBlur = reducedMotion ? 0 : 10;
      ctx.beginPath();
      ctx.arc(pt.x, pt.y, r, 0, Math.PI * 2);
      ctx.fill();
      ctx.shadowBlur = 0;
    } else {
      ctx.strokeStyle = '#8b929c';
      ctx.lineWidth = 1.2;
      ctx.beginPath();
      ctx.arc(pt.x, pt.y, 3, 0, Math.PI * 2);
      ctx.stroke();
    }
    if (p.lost && t > 0.5 && t < 0.75) {
      ctx.strokeStyle = '#ff4d6d';
      ctx.lineWidth = 1.5;
      ctx.beginPath();
      ctx.moveTo(pt.x - 4, pt.y - 4);
      ctx.lineTo(pt.x + 4, pt.y + 4);
      ctx.moveTo(pt.x + 4, pt.y - 4);
      ctx.lineTo(pt.x - 4, pt.y + 4);
      ctx.stroke();
    }
    ctx.globalAlpha = 1;
  }

  // Delivery ripples.
  state.effects = reducedMotion ? [] : state.effects.filter((e) => now - e.born < 600);
  for (const e of state.effects) {
    const k = (now - e.born) / 600;
    ctx.globalAlpha = 1 - k;
    ctx.strokeStyle = e.color;
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.arc(e.x, e.y, 22 + k * 18, 0, Math.PI * 2);
    ctx.stroke();
    ctx.globalAlpha = 1;
  }

  // Replicas.
  IDS.forEach((id, i) => {
    const { x, y } = nodePos(i);
    const off = isIsolated(id);
    ctx.beginPath();
    ctx.arc(x, y, 20, 0, Math.PI * 2);
    ctx.fillStyle = '#151920';
    ctx.fill();
    ctx.setLineDash(off ? [4, 4] : []);
    ctx.lineWidth = 2;
    ctx.strokeStyle = COLOR[id];
    ctx.stroke();
    ctx.setLineDash([]);
    ctx.fillStyle = COLOR[id];
    ctx.font = '700 14px JetBrains Mono, monospace';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(PEOPLE[i].name[0], x, y + 1);
    ctx.textBaseline = 'alphabetic';
    const held = net.doc(id).pendingCount;
    ctx.font = '11px JetBrains Mono, monospace';
    ctx.fillStyle = held > 0 ? '#ffb347' : '#8b929c';
    ctx.fillText(held > 0 ? `${PEOPLE[i].name} · ${held} held` : PEOPLE[i].name, x, y + 34);
  });

  if (state.hoverLink >= 0) {
    const [a, b] = LINKS[state.hoverLink];
    ctx.font = '11px JetBrains Mono, monospace';
    ctx.fillStyle = '#e8e6e1';
    const flip = state.mouse.x > W - 180;
    ctx.textAlign = flip ? 'right' : 'left';
    ctx.fillText(net.isCut(IDS[a], IDS[b]) ? 'click to reconnect' : 'click to cut this link', state.mouse.x + (flip ? -12 : 12), state.mouse.y - 10);
  }
}

// ------------------------------------------------------------------ tree view

const treeSvg = document.getElementById('tree') as unknown as SVGSVGElement;
const treeWho = $('#treeWho');
treeWho.innerHTML = PEOPLE.map((p) => `<button data-who="${p.id}">${p.name}</button>`).join('');
treeWho.addEventListener('click', (e) => {
  const who = (e.target as HTMLElement).closest('button')?.dataset.who;
  if (!who) return;
  state.treeWho = who;
  state.treeDirty = true;
});

const TREE_LIMIT = 600;
let tracked = '';
let displayed: string[] = [];
const tracker = $('#tracker');
const scroller = $('.tree-scroll');
const previous = $<HTMLButtonElement>('#track-prev');
const next = $<HTMLButtonElement>('#track-next');
const copies = PEOPLE.map(({ name }) => {
  const cell = document.createElement('div');
  const value = document.createElement('strong');
  cell.append(name, value);
  $('#track-copies').append(cell);
  return value;
});

function updateTracker() {
  if (tracker.hidden) return;
  let info = '';
  PEOPLE.forEach(({ id }, i) => {
    const doc = state.net.doc(id);
    const node = doc instanceof Doc ? doc.inspect(tracked) : null;
    const value = !node ? 'Not applied' : node.index === null ? 'Deleted' : 'Pos ' + (node.index + 1);
    if (copies[i].textContent !== value) copies[i].textContent = value;
    if (node && !info) {
      const ch = node.text === ' ' ? 'Space' : JSON.stringify(node.text);
      info = ch + ' · ' + tracked + ' · parent ' + node.parent;
    }
  });
  const label = $('#track-id');
  if (label.textContent !== info) label.textContent = info;
}

function follow(index: number, reveal = true) {
  if (displayed[index]) tracked = displayed[index];
  tracker.hidden = !tracked;
  if (tracker.hidden) return;
  treeSvg.querySelector('.tracked')?.classList.remove('tracked');
  const item = treeSvg.querySelector<SVGGElement>(`[data-index="${index}"]`);
  item?.classList.add('tracked');
  previous.disabled = !displayed.length || index === 0;
  next.disabled = !displayed.length || index === displayed.length - 1;
  updateTracker();
  if (!reveal || !item) return;
  // Announce deliberate navigation without reading every robot keystroke.
  $('#track-announcement').textContent = $('#track-id').textContent + '. ' +
    PEOPLE.map((p, i) => p.name + ' ' + copies[i].textContent).join(', ');
  const bounds = item.getBoundingClientRect();
  const box = scroller.getBoundingClientRect();
  if (bounds.left < box.left + 8 || bounds.right > box.right - 8) scroller.scrollLeft += bounds.left - box.left - box.width / 2;
  if (bounds.top < box.top + 8 || bounds.bottom > box.bottom - 8) scroller.scrollTop += bounds.top - box.top - box.height / 2;
}

function move(direction: number) {
  const i = displayed.indexOf(tracked);
  const to = i < 0 && direction < 0 ? displayed.length - 1 : i + direction;
  if (displayed[to]) follow(to);
}
previous.onclick = () => move(-1);
next.onclick = () => move(1);
scroller.addEventListener('keydown', event => {
  if (event.altKey || event.metaKey || event.ctrlKey) return;
  if (!['ArrowLeft','ArrowRight','Home','End'].includes(event.key)) return;
  event.preventDefault();
  if (event.key === 'Home') follow(0);
  else if (event.key === 'End') follow(displayed.length - 1);
  else move(event.key === 'ArrowLeft' ? -1 : 1);
});
treeSvg.addEventListener('click', event => {
  const target = (event.target as Element).closest('[data-index]');
  if (target) follow(Number(target.getAttribute('data-index')));
});

function renderTree() {
  treeWho.querySelectorAll('button').forEach((b) => {
    const selected = b.dataset.who === state.treeWho;
    b.classList.toggle('on', selected);
    b.setAttribute('aria-pressed', String(selected));
  });
  displayed = [];
  const doc = state.net.doc(state.treeWho);
  $('#track-hint').hidden = !(doc instanceof Doc);
  tracker.hidden = !(doc instanceof Doc);
  if (!(doc instanceof Doc)) {
    treeSvg.setAttribute('width', '560');
    treeSvg.setAttribute('height', '90');
    treeSvg.innerHTML = `<text x="16" y="40" fill="#8b929c">The naive algorithm has no structure to show: just a string and indices.</text>
      <text x="16" y="62" fill="#8b929c">Concurrent edits can make those positions disagree.</text>`;
    return;
  }
  const root = doc.snapshot(TREE_LIMIT);
  const pos = new Map<TreeSnapshot, { x: number; row: number }>();
  const edges: [TreeSnapshot, TreeSnapshot][] = [];
  let x = 0;
  let maxRow = 0;
  // Rows: a lone right child (forward typing) stays on its parent's row;
  // left children and extra right siblings step down.
  const walk = (n: TreeSnapshot, row: number) => {
    if (x > TREE_LIMIT) return;
    n.left.forEach((c, i) => {
      edges.push([n, c]);
      walk(c, row + 1 + i);
    });
    pos.set(n, { x: x++, row });
    maxRow = Math.max(maxRow, row);
    n.right.forEach((c, i) => {
      edges.push([n, c]);
      walk(c, row + i);
    });
  };
  walk(root, 0);
  const DX = 15;
  const DY = 26;
  const PAD = 18;
  const width = PAD * 2 + x * DX;
  const height = PAD * 2 + (maxRow + 1) * DY;
  treeSvg.setAttribute('width', String(Math.max(width, 300)));
  treeSvg.setAttribute('height', String(height));
  const px = (n: TreeSnapshot) => PAD + pos.get(n)!.x * DX;
  const py = (n: TreeSnapshot) => PAD + pos.get(n)!.row * DY;
  let out = '';
  for (const [p, c] of edges) {
    if (!pos.has(p) || !pos.has(c)) continue;
    const dash = c.side === 0 ? ' stroke-dasharray="3 3"' : '';
    out += `<path d="M${px(p)},${py(p)} L${px(c)},${py(c)}" stroke="#323a46" fill="none"${dash}/>`;
  }
  for (const [n] of pos) {
    const cx = px(n);
    const cy = py(n);
    if (n.key === 'root') {
      out += `<rect x="${cx - 6}" y="${cy - 6}" width="12" height="12" fill="#e8e6e1"/><text x="${cx + 10}" y="${cy - 9}" fill="#5a616b">root</text>`;
      continue;
    }
    const col = COLOR[n.by] ?? '#e8e6e1';
    const ch = n.ch === ' ' ? '·' : n.ch === '\n' ? '↵' : escapeHtml(n.ch);
    const index = displayed.push(n.key) - 1;
    out += `<g data-index="${index}"><rect x="${cx-7.5}" y="${cy-8}" width="15" height="26" fill="transparent"/><title>${escapeHtml(n.key)}${n.deleted ? ' (deleted)' : ''}</title>`;
    out += n.deleted
      ? `<circle cx="${cx}" cy="${cy}" r="6.5" fill="none" stroke="${col}" stroke-opacity=".55"/>`
      : `<circle cx="${cx}" cy="${cy}" r="6.5" fill="${col}"/>`;
    out += `<text x="${cx}" y="${cy + 18}" text-anchor="middle" fill="${n.deleted ? '#7d848e' : '#e8e6e1'}">${ch}</text></g>`;
  }
  if (doc.nodeCount > TREE_LIMIT) out += `<text x="${width - 200}" y="14" fill="#8b929c">first ${TREE_LIMIT} nodes shown</text>`;
  treeSvg.innerHTML = out;
  follow(tracked ? displayed.indexOf(tracked) : 0, false);
}

// ------------------------------------------------------------------ status

function fnv(s: string) {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0).toString(16).padStart(8, '0').slice(0, 6);
}

function renderStatus() {
  updateTracker();
  const net = state.net;
  const { texts, applied, total, held, phase, distinct, gaps, skipped } = agreement(IDS.map(id => net.doc(id)));
  const hashes = texts.map(fnv);
  const inFlight = net.packets.filter((p) => p.msg.kind === 'ops').length;
  const cuts = LINKS.filter(([a, b]) => net.isCut(IDS[a], IDS[b])).length;
  const el = $('#status');
  let cls = 'sync';
  let html = '';
  if (phase === 'skipped') {
    cls = 'bad';
    html = `Skipped edits · ${gaps} gap${gaps === 1 ? '' : 's'} in replica histories`;
  } else if (phase === 'agreed') {
    cls = 'good';
    html = `Converged · all 3 replicas agree <span class="hash">#${hashes[0]}</span>`;
  } else if (phase === 'diverged') {
    cls = 'bad';
    html = `Diverged · all edits applied, yet ${distinct} different documents`;
  } else {
    html = `Syncing · ${inFlight} edit packet${inFlight === 1 ? '' : 's'} in flight${cuts ? ` · ${cuts} link${cuts === 1 ? '' : 's'} cut` : ''}${held ? ` · ${held} held` : ''}`;
  }
  const report = document.querySelector('#run-result');
  const message = phase === 'agreed' ? 'All replicas applied every edit and agree.'
    : phase === 'skipped' ? 'A later edit arrived first. The index algorithm now treats missing earlier edits as duplicates.'
    : phase === 'diverged' ? 'All edits were applied, but the replicas disagree.'
    : cuts ? 'Still syncing. Heal links to restore direct connections.'
    : !state.gossip ? 'Still syncing. Enable gossip repair to request missing edits.'
    : 'Still syncing. Gossip repair is enabled.';
  if (report && report.textContent !== message) report.textContent = message;
  if (el.dataset.phase !== phase) {
    el.dataset.phase = phase;
    $('#statusSr').textContent = message;
  }
  el.className = `status ${cls}`;
  el.innerHTML = `<span class="pip"></span><span>${html}</span>`;

  // Hashes are display labels only. Compare the actual documents.
  IDS.forEach((id, i) => {
    const doc = net.doc(id);
    const agree = distinct === 1;
    views[id].meta.textContent = `${doc.length} chars`;
    views[id].foot.innerHTML = `<span>hash <span class="h" style="color:${agree ? 'var(--good)' : 'var(--warn)'}">#${hashes[i]} ${agree ? '✓' : '≠'}</span></span><span>${
      doc instanceof Doc ? `${doc.stats.tombstones} tombstones · ${doc.pendingCount} held` : `${skipped[i]} skipped`
    }</span>`;
    views[id].root.classList.toggle('pulse', performance.now() < views[id].pulseUntil);
  });
  placeLinkButtons();

  const c = net.counters;
  $('#netStats').innerHTML = [
    ['packets sent', c.sent],
    ['delivered', c.delivered],
    ['lost (random)', c.dropped],
    ['lost (cut link)', c.cut],
    ['duplicated', c.duplicated],
    ['in flight', net.packets.length],
    ['gossip rounds', state.gossipRounds],
    ['simulated time', `${(net.now / 1000).toFixed(1)} s`],
  ]
    .map(([k, v]) => `<dt>${k}</dt><dd>${typeof v === 'number' ? v.toLocaleString() : v}</dd>`)
    .join('');

  const rows = IDS.map((id, i) => {
    const doc = net.doc(id);
    const s = doc instanceof Doc ? doc.stats : null;
    return `<tr><td style="color:${COLOR[id]}">${PEOPLE[i].name}</td><td>${doc.length}</td><td>${s ? s.nodes : '—'}</td><td>${s ? s.tombstones : '—'}</td><td>${applied[i]}/${total}</td><td>${s ? s.pending : '—'}</td></tr>`;
  }).join('');
  $('#replicaStats').innerHTML = `<tr><th>replica</th><th>chars</th><th>nodes</th><th>tomb.</th><th>applied</th><th>held</th></tr>${rows}`;
}

// ------------------------------------------------------------------ simulation

function handleDelivery(d: Delivery, now: number) {
  if (d.outcome !== 'delivered') return;
  if (d.changes.length > 0) {
    applyRemote(d.packet.to, d.changes);
    const i = IDS.indexOf(d.packet.to);
    const { x, y } = nodePos(i);
    state.effects.push({ x, y, color: COLOR[d.packet.from], born: now, kind: 'ring' });
  }
}

function reset(algo: Algo, opts: { chaos?: boolean; seedText?: string | null; seed?: number } = {}) {
  receipts.replaceChildren();
  packetHistory.hidden = true;
  packetHistory.open = false;
  if (state.paused) packetNote.textContent = packetHint;
  tracked = '';
  tracker.hidden = true;
  displayed = [];
  state.algo = algo;
  setAlgoButtons();
  const seed = opts.seed ?? rng.int(1, 2 ** 30);
  state.net = new Network<AnyDoc>(IDS, seed, readSettings(), (r) => (algo === 'tandem' ? new Doc(r) : new NaiveDoc(r)));
  state.gossipRounds = 0;
  state.sinceGossip = 0;
  state.effects = [];
  for (const id of IDS) bots[id] = newBot();
  const seedText = opts.seedText === undefined ? 'Three replicas, one document. ' : opts.seedText;
  if (seedText) {
    const ops = state.net.doc('alice').insert(0, seedText);
    for (const id of IDS) if (id !== 'alice') state.net.doc(id).receive(ops as never);
  }
  for (const id of IDS) {
    bots[id].cursor = state.net.doc(id).length;
    markDirty(id);
  }
  if (opts.chaos !== undefined) setChaos(opts.chaos);
  refreshIsolation();
  state.treeDirty = true;
}

// Scenario scripts wait in simulated time, so the speed slider applies.
let scenarioToken = 0;
let lastScenario: string | null = null;
let waiters: { at: number; resolve: () => void; reject: (e: Error) => void }[] = [];

function wait(ms: number, token: number): Promise<void> {
  if (token !== scenarioToken) return Promise.reject(new Error('cancelled'));
  return new Promise((resolve, reject) => {
    waiters.push({ at: state.net.now + ms, resolve, reject });
  });
}

function cancelScenario() {
  scenarioToken++;
  const dropped = waiters;
  waiters = [];
  dropped.forEach((w) => w.reject(new Error('cancelled')));
  document.querySelectorAll<HTMLButtonElement>('#scenarios button').forEach((b) => {
    b.classList.remove('on');
    b.setAttribute('aria-pressed', 'false');
  });
}

const DEFAULTS = { latency: 700, loss: 0.05, dup: 0.05 };

/** Leave the live demo running again after a scenario. */
function resumeLive() {
  cancelScenario();
  lastScenario = null;
  setSliders(DEFAULTS);
  // The repair link seeds only the initial page load. A visitor can also
  // pause after a scenario finishes, so resume explicitly in either case.
  if (state.paused) pauseBtn.click();
  reset('tandem', { chaos: !reducedMotion });
  caption('Live again. Type in any box, or <strong>cut a link</strong> on the map.');
}

/** Final caption of a scenario, with one-click follow-ups. */
function finish(name: string, algo: Algo) {
  const other: Algo = algo === 'tandem' ? 'naive' : 'tandem';
  const label = other === 'tandem' ? 'Tandem CRDT' : 'Naive indices';
  caption(
    `<strong id="run-result"></strong><br><button type="button" data-replay="${name}" data-algo="${other}">Replay with ${label}</button><button type="button" data-resume>Resume live demo</button>`,
  );
}

$('#caption').addEventListener('click', (e) => {
  const btn = (e.target as HTMLElement).closest('button');
  if (!btn) return;
  if (btn.dataset.resume !== undefined) resumeLive();
  else if (btn.dataset.replay) runScenario(btn.dataset.replay, btn.dataset.algo as Algo);
});

async function typeConcurrently(jobs: { id: string; text: string }[], every: number, token: number) {
  const longest = Math.max(...jobs.map((j) => j.text.length));
  for (let k = 0; k < longest; k++) {
    for (const j of jobs) if (k < j.text.length) botType(j.id, j.text[k]);
    await wait(every, token);
  }
}

type Scenario = { algo: Algo | null; run: (token: number, algo: Algo) => Promise<void> };

const scenarios: Record<string, Scenario> = {
  sameSpot: {
    algo: null,
    async run(token, algo) {
      setSliders({ latency: 2200, loss: 0, dup: 0 });
      reset(algo, { chaos: false, seedText: 'Lunch: meet at the cafe at noon.' });
      state.treeWho = 'alice';
      caption('Alice and Bob put their cursors after <strong>“cafe”</strong> and type at the same moment, each unaware of the other for about two seconds.');
      await wait(1200, token);
      const at = state.net.doc('alice').text().indexOf(' at noon');
      bots.alice.cursor = at;
      bots.bob.cursor = at;
      await typeConcurrently(
        [
          { id: 'alice', text: ' or the park' },
          { id: 'bob', text: ' OR THE LIBRARY' },
        ],
        140,
        token,
      );
      caption('Their edits cross on the wire. Watch the boxes as the packets land…');
      await wait(3500, token);
      finish('sameSpot', algo);
    },
  },
  splitBrain: {
    algo: 'tandem',
    async run(token, algo) {
      setSliders({ latency: 600, loss: 0.02, dup: 0.02 });
      reset(algo, { chaos: true });
      caption('Everyone is online and typing.');
      await wait(2500, token);
      state.net.isolate('carol', true);
      refreshIsolation();
      caption('<strong>Carol drops off the network</strong> but keeps writing. Alice and Bob keep going too. The two sides drift apart.');
      await wait(7000, token);
      state.net.healAll();
      refreshIsolation();
      setChaos(false);
      caption('Carol reconnects. Watch for missing edits as the replicas exchange updates.');
      await wait(4500, token);
      finish('splitBrain', algo);
    },
  },
  storm: {
    algo: 'tandem',
    async run(token, algo) {
      setSliders({ latency: 1800, loss: 0.4, dup: 0.3 });
      reset(algo, { chaos: true });
      caption('<strong>40% loss and 30% duplication settings</strong>, with up to 1.8 s of latency, out of order. Ops that arrive before what they depend on are <strong>held</strong> (see the labels under each replica).');
      await wait(9000, token);
      setChaos(false);
      caption('The typists stop. Watch the applied counts below as packets arrive.');
      await wait(9000, token);
      finish('storm', algo);
    },
  },
  naive: {
    algo: 'naive',
    async run(token, algo) {
      setSliders({ latency: 900, loss: 0, dup: 0 });
      reset(algo, { chaos: true });
      caption(
        algo === 'naive'
          ? 'Same network, but every edit is now sent as <strong>“insert this at index i”</strong>. Network loss and duplication are both set to zero. Watch what happens when edits arrive out of order.'
          : 'The same busy, lossless network, now running the Tandem CRDT.',
      );
      await wait(6000, token);
      setChaos(false);
      caption('The typists stop. Compare the text as the remaining packets arrive…');
      await wait(2500, token);
      finish('naive', algo);
    },
  },
};

function runScenario(name: string, algo?: Algo) {
  const scenario = scenarios[name];
  if (!scenario) return;
  cancelScenario();
  lastScenario = name;
  const btn = document.querySelector<HTMLButtonElement>(`#scenarios [data-scenario="${name}"]`);
  btn?.classList.add('on');
  btn?.setAttribute('aria-pressed', 'true');
  if (state.paused) pauseBtn.click();
  const token = scenarioToken;
  scenario
    .run(token, algo ?? scenario.algo ?? state.algo)
    .catch(() => {})
    .finally(() => {
      if (token === scenarioToken) {
        btn?.classList.remove('on');
        btn?.setAttribute('aria-pressed', 'false');
        renderStatus();
      }
    });
}

$('#scenarios').addEventListener('click', (e) => {
  const name = (e.target as HTMLElement).closest('button')?.dataset.scenario;
  if (name) runScenario(name);
});

// ------------------------------------------------------------------ main loop

let last = performance.now();
let lastStatus = 0;
let lastTree = 0;

/**
 * Advance the simulation by `dt` simulated ms, in small steps so robots,
 * gossip and scenario timers behave the same whether frames arrive at 120 Hz
 * or the browser has throttled a background tab to a few per second.
 */
function simulate(dt: number, now: number) {
  while (dt > 0) {
    const step = Math.min(dt, 40);
    dt -= step;
    simulateStep(step, now);
  }
}

// A modal suspends the live simulation without changing the user's pause
// setting. Hash navigation can switch dialogs before the old close event.
const dialogs = [...document.querySelectorAll('dialog')];
let pendingFrame: number | undefined;
function suspended() {
  return document.hidden || dialogs.some(dialog => dialog.open);
}

function scheduleFrame() {
  if (pendingFrame === undefined && !suspended()) pendingFrame = requestAnimationFrame(frame);
}

function restartClock() {
  if (pendingFrame !== undefined) cancelAnimationFrame(pendingFrame);
  pendingFrame = undefined;
  last = performance.now();
  scheduleFrame();
}

function frame(now: number) {
  pendingFrame = undefined;
  if (suspended()) return;
  const realDt = Math.max(0, Math.min(1000, now - last));
  last = now;
  if (!state.paused && composing === null) simulate(realDt * state.speed, now);
  render(now);
  if (!state.paused) scheduleFrame();
  else showQueue();
}

function simulateStep(dt: number, now: number) {
  {
    if (state.chaos) for (const id of IDS) botStep(id, dt);
    if (state.gossip) {
      state.sinceGossip += dt;
      if (state.sinceGossip >= GOSSIP_EVERY) {
        state.sinceGossip = 0;
        state.gossipRounds++;
        state.net.antiEntropy();
      }
    }
    for (const d of state.net.advance(dt)) handleDelivery(d, now);
    const due = waiters.filter((w) => w.at <= state.net.now);
    if (due.length) {
      waiters = waiters.filter((w) => w.at > state.net.now);
      due.forEach((w) => w.resolve());
    }
  }
}

function render(now: number) {
  for (const id of state.dirty) renderEditor(id);
  state.dirty.clear();
  draw(now);
  if (state.paused || now - lastStatus > 120) {
    lastStatus = now;
    renderStatus();
  }
  if (state.treeDirty && (state.paused || now - lastTree > 300)) {
    lastTree = now;
    state.treeDirty = false;
    renderTree();
  }
}

// Dev-only handle for scripted checks: step the simulation without waiting
// on real frames. Stripped from production builds.
if (import.meta.env.DEV) {
  (window as unknown as Record<string, unknown>).__tandem = {
    async step(ms: number) {
      for (let t = 0; t < ms; t += 200) {
        simulate(200, performance.now());
        await Promise.resolve(); // let scenario scripts continue
        await Promise.resolve();
      }
      lastStatus = 0;
      lastTree = 0;
      render(performance.now());
    },
    texts: () => IDS.map((id) => state.net.doc(id).text()),
  };
}

buildEditors();
syncOutputs();
const lab = new URLSearchParams(location.search).get('lab');
if (lab === 'repair' || lab === 'race') {
  // Same edit, different delays. Seed 22 lets Carol answer Bob's stale
  // counter before Alice's original repair reaches him.
  const race = lab === 'race';
  setSliders({ latency: 700, loss: 0, dup: 0 });
  reset('tandem', { chaos: false, seedText: 'Let’s meet at noon.', seed: race ? 22 : 1 });
  pauseBtn.click();
  state.net.isolate('alice', true);
  refreshIsolation();
  localEdit('alice', 'Let’s meet outside at noon.');
  packetNote.textContent = 'Alice added “outside” while offline. Choose Next packet twice to see what reaches Bob and Carol.';
  caption('After both packets are blocked, choose <strong>Heal links</strong>, then <strong>Send counters</strong>. ' +
    (race
      ? 'Step until the queue empties. Why do three repairs reach just two peers? Check Manual deliveries for Carol’s reply. <a href="?lab=repair" target="_blank" rel="noopener">Compare two repairs in a new tab ↗</a>'
      : 'Step through six reports and two repairs. <a href="?lab=race" target="_blank" rel="noopener">Try the same edit with a late reply in a new tab ↗</a>'));
} else {
  reset('tandem', { chaos: !reducedMotion });
}
resizeCanvas();
new ResizeObserver(() => {
  resizeCanvas();
  placeLinkButtons();
  scheduleFrame();
}).observe(canvas);
// Paused edits still need one paint. Hidden pages and modal experiments
// have their own lifecycles and never need the simulator animation loop.
for (const event of ['input', 'change', 'click', 'compositionend']) {
  document.addEventListener(event, scheduleFrame);
}
canvas.addEventListener('mousemove', scheduleFrame);
canvas.addEventListener('mouseleave', scheduleFrame);
const visibility = new MutationObserver(restartClock);
for (const dialog of dialogs) visibility.observe(dialog, { attributes: true, attributeFilter: ['open'] });
document.addEventListener('visibilitychange', restartClock);
scheduleFrame();
setupOrders();
setupRoom();

const adjust = $<HTMLButtonElement>('.adjust');
adjust.addEventListener('click', () => {
  adjust.setAttribute('aria-expanded', String(adjust.getAttribute('aria-expanded') !== 'true'));
});
