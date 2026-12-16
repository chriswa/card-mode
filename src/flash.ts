// Changed text flashes: when a card's title, body or a message is rewritten in place, the runs that are new
// (see textdiff.ts) start as a solid bar in the text's own colour (white on white in the dark theme, black on
// black in the light one) and fade to nothing, the text emerging. Drawn with the CSS Custom Highlight API
// (::highlight over Ranges), so the DOM, the layout and the markdown cache are never touched: nothing can move.
// Without the API (Safari before 17.2) there's simply no flash.
import { insertedRuns } from './textdiff';

const OK = typeof CSS !== 'undefined' && 'highlights' in CSS && typeof Highlight !== 'undefined';
// How long the fade takes; ?flashms=N in the URL overrides it (slow motion, for testing).
export const FLASH_MS = Number(new URLSearchParams(location.search).get('flashms')) || 1200;
const reduced = matchMedia('(prefers-reduced-motion: reduce)');

// A handful of highlight names, used in turn, so changes landing close together each fade on their own clock
// (and in their own element's text colour). A ninth flash within the fade takes over the oldest slot.
const SLOTS = 8;
const name = (i: number) => `cm-flash-${i}`;
let rules: CSSStyleRule[] = [];
export function setupFlash(root: ShadowRoot) {
  if (!OK || rules.length) return;
  const sheet = new CSSStyleSheet();
  sheet.replaceSync(Array.from({ length: SLOTS }, (_, i) => `::highlight(${name(i)}) { background-color: transparent; }`).join('\n'));
  root.adoptedStyleSheets = [...root.adoptedStyleSheets, sheet];
  rules = [...sheet.cssRules] as CSSStyleRule[];
}

// The text of an element as it reads on screen, with where each text node starts in it. The " (5m)" times,
// the untitled placeholder and the fold mark aren't text that changes; a "\n" stands between blocks, so the
// last word of one paragraph and the first of the next never run together into one word.
const SKIP = 'rel-time, .untitled, .fold-mark';
const BLOCK = 'p, li, h1, h2, h3, h4, h5, h6, pre, blockquote, td, th';
export type Rendered = { text: string; nodes: { node: Text; start: number }[] };
export function renderedText(root: Node): Rendered {
  const walk = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  const nodes: Rendered['nodes'] = [];
  let text = '', block: Element | null | undefined;
  for (let n = walk.nextNode() as Text | null; n; n = walk.nextNode() as Text | null) {
    const parent = n.parentElement;
    if (parent?.closest(SKIP)) continue;
    const b = parent?.closest(BLOCK) ?? null;
    if (block !== undefined && b !== block) text += '\n';
    block = b;
    nodes.push({ node: n, start: text.length });
    text += n.data;
  }
  return { text, nodes };
}
// The same for some HTML that isn't on the page (the old version of a markdown text).
export function htmlText(html: string): string {
  const tpl = document.createElement('template');
  tpl.innerHTML = html;
  return renderedText(tpl.content).text;
}

type Fade = { start: number; ms: number; from: number; ink: string };
const fades = new Map<number, Fade>();
let next = 0, frame = 0;

// Flash what's new in `el` compared with the text it had (`was`, as renderedText reads it). Returns what it lit.
export function flashChange(el: Element, was: string): { runs: number; chars: number } | null {
  if (!OK || !rules.length) return null;
  const now = renderedText(el);
  const runs = insertedRuns(was, now.text);
  if (!runs.length) return null;
  const ranges: Range[] = [];
  for (const [s, e] of runs) {
    for (const { node, start } of now.nodes) {
      const a = Math.max(s, start), b = Math.min(e, start + node.length);
      if (a >= b) continue;
      const r = new Range();
      r.setStart(node, a - start);
      r.setEnd(node, b - start);
      ranges.push(r);
    }
  }
  if (!ranges.length) return null;
  const slot = next++ % SLOTS;
  CSS.highlights.set(name(slot), new Highlight(...ranges));
  // Reduced motion: no solid bar, just a light tint of the same colour fading away.
  const f = { start: performance.now(), ms: FLASH_MS, from: reduced.matches ? 25 : 100, ink: getComputedStyle(el).color };
  fades.set(slot, f);
  rules[slot]!.style.backgroundColor = `color-mix(in srgb, ${f.ink} ${f.from}%, transparent)`; // from this very paint
  if (!frame) frame = requestAnimationFrame(paint);
  return { runs: runs.length, chars: runs.reduce((n, [s, e]) => n + e - s, 0) };
}

// One frame of every fade: its slot's background goes from `from`% of the ink to transparent, linearly.
function paint(t: number) {
  frame = 0;
  for (const [slot, f] of fades) {
    const k = Math.min(1, Math.max(0, (t - f.start) / f.ms));
    if (k >= 1) {
      fades.delete(slot);
      CSS.highlights.delete(name(slot));
      rules[slot]!.style.backgroundColor = 'transparent';
      continue;
    }
    rules[slot]!.style.backgroundColor = `color-mix(in srgb, ${f.ink} ${(f.from * (1 - k)).toFixed(1)}%, transparent)`;
  }
  if (fades.size && !frame) frame = requestAnimationFrame(paint);
}
