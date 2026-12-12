// Markdown in card bodies and thread messages (agents' and the user's). markdown-it and DOMPurify were
// already in the bundle (A2UI's Text renderer uses them), so this costs almost nothing in size.
// Safety, in layers: markdown-it with html off escapes every raw tag (<script> shows as text); links
// only for http(s)/mailto (anything else stays plain text); images off (no remote fetches); then our own
// DOMPurify instance, limited to the tags and attributes below, forces target/rel on every link.
import markdownit from 'markdown-it';
import DOMPurify from 'dompurify';

// GFM-ish: tables and ~~strike~~ are markdown-it defaults; breaks keeps a single newline a line break,
// as the old pre-wrap text did; linkify turns bare URLs into links.
const md = markdownit({ html: false, breaks: true, linkify: true, typographer: false });
// Only addresses with a scheme (https://…) become links: 'fuzzy' linking would turn file names like SKILL.md or
// build.sh into links to made-up websites (.md and .sh are real top-level domains).
md.linkify.set({ fuzzyLink: false, fuzzyEmail: false });
md.disable('image');
const SAFE_URL = /^(https?:|mailto:)/i;
md.validateLink = (url) => SAFE_URL.test(url.trim());

const purify = DOMPurify(window); // our own instance: its hooks mustn't touch A2UI's
const TAGS = ['p', 'br', 'strong', 'em', 's', 'del', 'code', 'pre', 'blockquote', 'hr', 'ul', 'ol', 'li',
  'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'a', 'table', 'thead', 'tbody', 'tr', 'th', 'td'];
purify.addHook('uponSanitizeAttribute', (_node, data) => {
  // Table column alignment is the only inline style markdown-it writes.
  if (data.attrName === 'style') data.keepAttr = /^text-align:(left|right|center)$/.test(data.attrValue);
});
purify.addHook('afterSanitizeAttributes', (node) => {
  if (node.tagName !== 'A') return;
  if (!SAFE_URL.test(node.getAttribute('href') ?? '')) { node.removeAttribute('href'); return; }
  node.setAttribute('target', '_blank');
  node.setAttribute('rel', 'noopener noreferrer');
});
const CONFIG = { ALLOWED_TAGS: TAGS, ALLOWED_ATTR: ['href', 'target', 'rel', 'start', 'style'], ALLOW_DATA_ATTR: false };

// Where the dim " (5m)" goes: the end of the last line of text, inside the last paragraph, heading or
// list item. After a code block, table or rule it goes on its own line below.
const INLINE_END = new Set(['P', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6']);
const DESCEND = new Set(['UL', 'OL', 'BLOCKQUOTE']);
function markEnd(root: DocumentFragment) {
  let el = root.lastElementChild;
  while (el) {
    if (INLINE_END.has(el.tagName)) break;
    if (DESCEND.has(el.tagName)) { el = el.lastElementChild; continue; }
    if (el.tagName === 'LI') {
      // A tight item's text sits in the li itself; a loose one's, or one ending in a sublist, in a block.
      let last = el.lastChild;
      while (last && last.nodeType === Node.TEXT_NODE && !last.textContent!.trim()) last = last.previousSibling;
      if (last instanceof Element && /^(P|UL|OL|BLOCKQUOTE|PRE|TABLE|HR|H\d)$/.test(last.tagName)) { el = last; continue; }
      break;
    }
    el = null;
  }
  (el ?? root).append(document.createComment('when'));
}

export const WHEN_MARK = '<!--when-->';
const cache = new Map<string, string>();
// Sanitised HTML for some markdown, with WHEN_MARK where the time suffix belongs.
export function markdownHtml(text: string): string {
  let out = cache.get(text);
  if (out !== undefined) return out;
  const tpl = document.createElement('template');
  tpl.innerHTML = purify.sanitize(md.render(text), CONFIG) as string;
  markEnd(tpl.content);
  out = tpl.innerHTML;
  if (cache.size > 1000) cache.delete(cache.keys().next().value!);
  cache.set(text, out);
  return out;
}
