// Textareas and both document implementations use UTF-16 offsets. An edit
// boundary between the two halves of a supplementary character would give
// concurrent replacements a shared half-character to delete or duplicate.
export function splitsPair(text: string, offset: number): boolean {
  const before = text.charCodeAt(offset - 1);
  const after = text.charCodeAt(offset);
  return before >= 0xd800 && before <= 0xdbff && after >= 0xdc00 && after <= 0xdfff;
}

export function deletionSpan(text: string, at: number, length: number) {
  const end = Math.min(text.length, at + length);
  const start = splitsPair(text, at) ? at - 1 : at;
  return { start, length: end - start + Number(splitsPair(text, end)) };
}

// A longest-prefix diff cannot tell which "o" disappeared from "book".
// Try the browser's post-input caret first, but only for a single pure
// insertion/deletion that reproduces the entire value at safe boundaries.
// Replacements, stale selections and scripted scenarios use the diff below.
export function textEdit(previous: string, next: string, caret?: number) {
  const delta = next.length - previous.length;
  if (caret !== undefined && Number.isInteger(caret) && delta !== 0) {
    const start = caret - Math.max(delta, 0);
    const removed = Math.max(-delta, 0);
    const end = start + removed;
    if (start >= 0 && caret <= next.length &&
        !splitsPair(previous, start) && !splitsPair(previous, end) &&
        !splitsPair(next, start) && !splitsPair(next, caret) &&
        previous.slice(0, start) === next.slice(0, start) &&
        previous.slice(end) === next.slice(caret)) {
      return { start, removed, added: next.slice(start, caret) };
    }
  }

  let start = 0;
  const max = Math.min(previous.length, next.length);
  while (start < max && previous[start] === next[start]) start++;
  if (splitsPair(previous, start) || splitsPair(next, start)) start--;

  let suffix = 0;
  while (suffix < max - start && previous[previous.length - 1 - suffix] === next[next.length - 1 - suffix]) suffix++;
  if (splitsPair(previous, previous.length - suffix) || splitsPair(next, next.length - suffix)) suffix--;
  return { start, removed: previous.length - start - suffix, added: next.slice(start, next.length - suffix) };
}

/** Shift a caret position past a remote change. */
export function transform(pos: number, c: import('../core/doc.ts').Change): number {
  if (c.kind === 'insert') return c.index < pos ? pos + c.text.length : pos;
  return c.index < pos ? pos - Math.min(c.length, pos - c.index) : pos;
}
