// What Decker says, as speech: card text made speakable, a reply's parts, and how much of a
// reply the user heard when they cut it off. Pure functions (decker.test.mjs).

// Card text is written for a screen (markdown). Make it something a voice can read: no markup, no code, no
// tables, no addresses; each line a sentence. The prompt asks the model for plain speech too; this is the floor.
export function spoken(text) {
  let s = String(text ?? '');
  s = s.replace(/```[\s\S]*?```/g, '\nThere is some code on the card.\n');
  s = s.replace(/(?:^[ \t]*\|.*\|[ \t]*(?:\n|$))+/gm, 'There is a table on the card.\n');
  s = s.replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1');
  s = s.replace(/\[([^\]]+)\]\([^)]*\)/g, '$1');
  s = s.replace(/<?https?:\/\/[^\s>)]+>?/g, 'a link');
  s = s.replace(/`([^`]*)`/g, '$1');
  s = s.replace(/^\s{0,3}#{1,6}\s+/gm, '');
  s = s.replace(/^\s{0,3}>\s?/gm, '');
  s = s.replace(/^\s*(?:[-*+]|\d+[.)])\s+/gm, '');
  s = s.replace(/^\s*(?:-{3,}|\*{3,}|_{3,})\s*$/gm, '');
  s = s.replace(/(\*\*|__)(?=\S)([\s\S]*?\S)\1/g, '$2');
  s = s.replace(/(^|[\s(])[*_](?=\S)([^*_\n]*?\S)[*_](?=$|[\s.,;:!?)])/gm, '$1$2');
  s = s.replace(/~~(.*?)~~/g, '$1');
  // Each line its own sentence, then one paragraph.
  const lines = s.split('\n').map((l) => l.trim()).filter(Boolean);
  return lines.map((l, i) => (i < lines.length - 1 && !/[.!?:;,…]$/.test(l) ? `${l}.` : l)).join(' ').replace(/\s+/g, ' ').trim();
}

// A reply's `say` as speech parts: { who, name, text, card? }. All in Decker's one voice, so an agent's part
// opens with "<Name> says:" whenever the speaker changes to it. Text is made speakable; empty parts are dropped.
export function speechParts(say, names) {
  const out = [];
  let last = 'decker';
  for (const p of say ?? []) {
    const who = p.from ?? 'decker';
    let text = spoken(p.text);
    if (!text) continue;
    const name = who === 'decker' ? 'Decker' : names[who] ?? who;
    if (who !== 'decker' && who !== last) text = `${name} says: ${text}`;
    last = who;
    out.push({ who, name, text, ...(p.card ? { card: p.card } : {}) });
  }
  return out;
}

// The parts as one string, as Voice Operator joins them (single spaces); its offsets are UTF-16 indexes
// into this, as JavaScript's are.
export const joined = (parts) => parts.map((p) => p.text).join(' ');

// What the user heard of `parts`, cut off at `offset` (end-exclusive, into `joined`): the heard text with
// the word in progress replaced by *INTERRUPTED*, the rest unheard (and, part by part, `pieces`: { text, card }),
// and which parts they heard whole.
export function heardOf(parts, offset) {
  const all = joined(parts);
  if (offset >= all.length) return { heard: all, unheard: '', pieces: [], whole: parts.map((_, i) => i), cut: false };
  const whole = [];
  let start = 0;
  parts.forEach((p, i) => { if (start + p.text.length <= offset) whole.push(i); start += p.text.length + 1; });
  // Back to the start of the word in progress (a cut on a space keeps the word before it).
  let end = Math.max(0, offset);
  if (end > 0 && !/\s/.test(all[end] ?? ' ')) while (end > 0 && !/\s/.test(all[end - 1])) end--;
  const heard = all.slice(0, end).trimEnd();
  const pieces = [];
  start = 0;
  for (const p of parts) {
    const text = p.text.slice(Math.max(0, end - start)).trim();
    if (text && start + p.text.length > end) pieces.push({ text, ...(p.card ? { card: p.card } : {}) });
    start += p.text.length + 1;
  }
  return { heard: heard ? `${heard} *INTERRUPTED*` : '*INTERRUPTED*', unheard: all.slice(end).trim(), pieces, whole, cut: true };
}
