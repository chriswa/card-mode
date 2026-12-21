// The topic board in the browser: hand-written Lit, with A2UI only inside each card's "ask" slot.
import { LitElement, html, svg, css, nothing } from 'lit';
import { unsafeSVG } from 'lit/directives/unsafe-svg.js';
import { repeat } from 'lit/directives/repeat.js';
import { unsafeHTML } from 'lit/directives/unsafe-html.js';
import qrcode from 'qrcode-generator';
import { MessageProcessor } from '@a2ui/web_core';
import { basicCatalog, setMarkdownRenderer } from '@a2ui/web_core/catalogs/basic/v1';
import { renderMarkdown } from '@a2ui/markdown-it';
import '@a2ui/lit';
import { runAnimSelfTest } from './selftest';
import { markdownHtml, WHEN_MARK } from './markdown';
import { setupFlash, flashChange, htmlText } from './flash';
import { untilReached, BoardUnreachable } from './retry';

type Msg = { id: string; role: 'user' | 'agent'; text: string; at: string; structured?: unknown };
type Card = {
  id: string; agent?: string; project?: string; kind: string; title: string; body: string; priority: number; priorityLocked?: boolean; proposedPriority: number | null; created?: string;
  thread: Msg[]; history: Msg[]; waiting: boolean; summarizing: boolean; working?: string | null;
  dismissProposal: { reason: string } | null; pendingEdit: Partial<Card> | null; needs?: string | null;
  ask: { surfaceId: string; messages: unknown[]; answered: unknown } | null;
  bodyUi?: { surfaceId: string; messages: unknown[] } | null;
  snooze?: { until: string; relative: boolean } | null;
  iconFor?: string; // the title the stamp was drawn for
  icon?: string; // the card's stamp: an SVG Claude drew from the title (setting cardIcons)
};
// color: the colour it wears (its own, else its project's; none: the page's neutral grey); ownColor: its own, which only
// the user sets (Colour… in its ⋯ menu).
type Agent = { key: string; name: string; color?: string; ownColor?: string; project?: string;
  status?: 'connected' | 'disconnected' | 'unresponsive' | 'asking' | 'asleep'; lastSeen?: string;
  asleep?: { since: string; session?: string }; // the board put it to sleep (auto-sleep, or Sleep now): anything sent to it wakes it
  waking?: boolean; sleeping?: boolean; // its session is being started again / closed
  wakeError?: string; // the last wake failed
  asking?: { tool: string; summary?: string; since: string }; // its terminal is waiting for you on a prompt (status 'asking')
  context?: number; // tokens in its session's context window, as its hooks module last reported
  compact?: 'queued' | 'compacting'; // a compact the user asked for: waiting for its session to take it, or under way
  compactError?: string; // the last compact failed (shown for 2 minutes)
  session?: string; // its Claude session id (forks start from it)
  cwd?: string; // the directory its session runs in, as its hooks module reports
  owned?: boolean; // the board started it (its session is in the spawner's registry), so it can be killed from here
  attach?: string; // the command that reaches its terminal (an agent the board started: tmux attach -t …)
  settings?: Record<string, AgentSettingValue> }; // its own per-agent settings (AgentSetting), set in its Settings…
// A per-agent setting, from the server's AGENT_SETTINGS: a row in an agent's Settings… and a New agents default in Settings.
type AgentSettingValue = string | number | boolean;
type AgentSetting = { key: string; label: string; kind: 'choice'; default: AgentSettingValue; choices: [AgentSettingValue, string, string][]; help?: string; value?: AgentSettingValue;
  ownedOnly?: boolean }; // only for agents the board started: shown disabled for the others
type Settings = { settings: { key: string; label: string; restart: boolean; kind?: 'agent' | 'choice' | 'text'; default?: string; choices?: [string, string, string][]; value: boolean | string | null }[];
  agentDefaults?: AgentSetting[]; service: boolean; serviceInstalled: boolean;
  platform: string; connect: { lan: boolean; port?: number; urls: string[]; forward?: boolean | null; tailscaleControl?: string | null } | null };
type Page = 'agents' | 'cards' | 'dismissed'; // phone width: the pages you swipe between, left to right
type State = { cards: Card[]; order: string[]; dismissed?: Card[]; agents?: Record<string, Agent>;
  projects?: Record<string, { name: string; icon?: string; dir?: string; color?: string }>; home?: string;
  settings?: { cardIcons: boolean; teeth?: boolean; bugAgent?: string | null; deckerMuted?: boolean; followOff?: boolean }; stamping?: string[]; projectIcons?: string[]; // projects whose icon an agent is drawing
  deckerAway?: string | null; // why Decker can't be heard (it's allowed but away, starting or stopped), else null
  deckerState?: DeckerState; // what Decker is doing (server.mjs deckerState, decker.mjs state()): its bullhorn's colour
  deckerFocus?: { card: string; at: string; age: number; sinceAge: number; intent?: 'mention' | 'reply' | 'dismiss' }; // the card Decker is talking about (age, sinceAge: ms ago)
  starting?: { key: string; name: string; project?: string; at: string }[]; // agents the board just started, not yet registered
  filterOrder?: FilterOrder; // the filter list's order, as the user dragged it (shared by every browser)
  agentSettings?: AgentSetting[] }; // the per-agent settings table (no values: each agent's are on it)
// Projects by name, and each project's agents by key ('': the agents with no project). Anything not listed comes after, in the default order.
type FilterOrder = { projects: string[]; agents: Record<string, string[]> };
// The list in its saved order: the saved ones first, as saved; the rest after them, as they were.
function byOrder<T>(list: T[], key: (t: T) => string, saved: string[] | undefined): T[] {
  if (!saved?.length) return list;
  const at = new Map(saved.map((k, i) => [k, i]));
  const known = list.filter((t) => at.has(key(t))).sort((a, b) => at.get(key(a))! - at.get(key(b))!);
  return [...known, ...list.filter((t) => !at.has(key(t)))];
}

// The colour themes (server.mjs COLORS): every project has one, and an agent wears its project's unless the user gave it
// its own. A theme is its messages' background, and its card outlines.
const THEMES: Record<string, { bg: string; line: string }> = {
  red: { bg: 'light-dark(#f6e4e4, #3d2728)', line: '#e05a5a' },
  orange: { bg: 'light-dark(#f6e8dc, #3a2c22)', line: '#e08a45' },
  amber: { bg: 'light-dark(#f4eedc, #3c331e)', line: '#d6a21e' },
  lime: { bg: 'light-dark(#eaf1df, #2f3723)', line: '#8db83a' },
  green: { bg: 'light-dark(#e2efe4, #233528)', line: '#4fae6a' },
  teal: { bg: 'light-dark(#ddf0ef, #20363a)', line: '#3fb0aa' },
  cyan: { bg: 'light-dark(#dff0f6, #20373f)', line: '#35b8e0' },
  blue: { bg: 'light-dark(#e3e9f3, #26303f)', line: '#5b8ff0' },
  indigo: { bg: 'light-dark(#e6e6f5, #28293e)', line: '#6366d9' },
  purple: { bg: 'light-dark(#ece6f5, #2f2840)', line: '#9a78e0' },
  pink: { bg: 'light-dark(#f5e3ec, #3b2632)', line: '#e06aa0' },
  brown: { bg: 'light-dark(#efe9e3, #332c26)', line: '#a5794f' },
};
const COLOR_NAMES = Object.keys(THEMES); // in the picker's order (by hue, two rows of six); the server's COLORS order is its own
// The page has no colours of its own (its --accent is a neutral grey): inside a card, its agent's colour is the accent.
// An agent with no colour (no project, and none of its own) is drawn in the page's neutral greys, set outright so it
// doesn't inherit the colour of whatever it sits in.
const themeStyle = (a?: Agent) => {
  if (!a) return '';
  const t = a.color ? THEMES[a.color] : undefined;
  return t ? `--agent-bg: ${t.bg}; --agent-line: ${t.line}; --card-tint: ${t.bg}; --accent: ${t.line}; --on-accent: #fff;`
    : '--agent-bg: var(--chip); --agent-line: var(--line); --card-tint: var(--card); --accent: light-dark(#55555a, #b4b4ba); --on-accent: light-dark(#fff, #161618);';
};
// The focus teeth (12px each) beside the part of the card the user is on: a section inside it (a
// message, the body, the reply box…) or the whole card. As many whole teeth as fit that part's
// height, at least one, centred on it.
function setTeeth(card: HTMLElement, part?: HTMLElement | null) {
  const top = part ? part.getBoundingClientRect().top - card.getBoundingClientRect().top : 4;
  const height = part ? part.offsetHeight : card.offsetHeight - 8;
  const teeth = Math.max(1, Math.floor(height / 12)) * 12;
  card.style.setProperty('--teeth-top', `${top + (height - teeth) / 2}px`);
  card.style.setProperty('--teeth-h', `${teeth}px`);
}

// When you last scrolled the page yourself (wheel, touch, scrolling keys): see hold().
let lastUserScroll = -Infinity;
// When you last did anything at all (moved the mouse, touched, scrolled, clicked, typed): it ends the hold on the card
// Decker focused (focusAnchor). A pointermove counts only if the pointer really moved: the browser sends one, at the
// same place, after the page scrolls under a still mouse.
let lastUserInput = -Infinity;
{
  let px = -1, py = -1;
  addEventListener('pointermove', (e) => { if (Math.abs(e.clientX - px) + Math.abs(e.clientY - py) > 2) { if (px >= 0) lastUserInput = performance.now(); px = e.clientX; py = e.clientY; } }, { passive: true, capture: true });
  for (const ev of ['pointerdown', 'wheel', 'touchstart', 'keydown'] as const) addEventListener(ev, () => { lastUserInput = performance.now(); }, { passive: true, capture: true });
}
for (const ev of ['wheel', 'touchmove'] as const) addEventListener(ev, () => { lastUserScroll = performance.now(); }, { passive: true, capture: true });
addEventListener('keydown', (e) => {
  if (['PageUp', 'PageDown', 'Home', 'End', 'ArrowUp', 'ArrowDown', ' '].includes(e.key) && (e.target as HTMLElement | null)?.tagName !== 'TEXTAREA') lastUserScroll = performance.now();
}, { capture: true });

// The flight recorder: the last 3 seconds of what happened on the page (pointer, scrolling, focus, renders,
// holds, animations), kept for the bug button, which files it with the board for an agent to look at. Typed
// text is never recorded (only named keys like Enter or Escape).
const LOG_MS = 3000;
const flight: { t: number; e: string; [k: string]: unknown }[] = [];
function rec(e: string, data: Record<string, unknown> = {}) {
  const t = Math.round(performance.now());
  flight.push({ t, e, ...data });
  while (flight.length && t - flight[0]!.t > LOG_MS) flight.shift();
}
const cardOf = (ev: Event) => (ev.composedPath().find((n) => n instanceof HTMLElement && n.tagName === 'ARTICLE' && n.id) as HTMLElement | undefined)?.id.slice(5);
const secOf = (ev: Event) => (ev.composedPath().find((n) => n instanceof HTMLElement && n.dataset?.sec) as HTMLElement | undefined)?.dataset.sec;
addEventListener('pointermove', (e) => rec('pointermove', { x: e.clientX, y: e.clientY, card: cardOf(e), sec: secOf(e) }), { passive: true, capture: true });
addEventListener('pointerdown', (e) => rec('pointerdown', { x: e.clientX, y: e.clientY, card: cardOf(e), sec: secOf(e) }), { capture: true });
addEventListener('wheel', (e) => rec('wheel', { dy: e.deltaY }), { passive: true, capture: true });
addEventListener('scroll', () => rec('scroll', { y: Math.round(scrollY * 10) / 10 }), { passive: true });
addEventListener('keydown', (e) => { if (e.key.length > 1 || e.metaKey || e.ctrlKey || e.altKey) rec('key', { key: e.key, alt: e.altKey, meta: e.metaKey }); }, { capture: true });
addEventListener('focusin', (e) => rec('focus', { card: cardOf(e), sec: secOf(e) }), { capture: true });
addEventListener('resize', () => rec('resize', { w: innerWidth, h: innerHeight }));
// Every 100ms: where each card on screen is (top and bottom), so a jump shows up in the log.
setInterval(() => {
  const root = document.querySelector('topic-board')?.shadowRoot;
  if (!root) return;
  const cards: [string, number, number][] = [];
  for (const el of root.querySelectorAll<HTMLElement>('main article.card[id]')) {
    const r = el.getBoundingClientRect();
    if (r.bottom > 0 && r.top < innerHeight) cards.push([el.id.slice(5), Math.round(r.top), Math.round(r.bottom)]);
  }
  rec('cards', { y: Math.round(scrollY), cards });
}, 100);

// Card heights ease when content comes and goes (see animateHeights); false switches it off.
const ANIMATE_HEIGHTS = true;
// How long height animations take. ?animms=N in the URL overrides it (slow motion, for testing).
const HEIGHT_MS = Number(new URLSearchParams(location.search).get('animms')) || 400;
// A dismissed card flies off in a quarter of that (100ms at the normal speed; slowed along with ?animms).
const FLY_MS = HEIGHT_MS / 4;
// Dragging the filter list into order: the others sliding out of the way, and the drop settling (?animms= slows it too).
const FDRAG_MS = 180 * (HEIGHT_MS / 400);
// Ease in and out (slow start, quick middle, slow finish). ?ease=linear for testing: constant speed makes
// a jump easy to see and to measure.
const EASE_LINEAR = new URLSearchParams(location.search).get('ease') === 'linear';
// Decker's focus lines (see focusLines): they close in on the card over FOCUS_IN_MS (?focusms=N slows them, for
// testing), stay FOCUS_MS after Decker last spoke of it, then fade out over FOCUS_FADE_MS.
const FOCUS_IN_MS = Number(new URLSearchParams(location.search).get('focusms')) || 800;
const FOCUS_MS = 5 * 60000, FOCUS_FADE_MS = 600;

// A six-toothed cogwheel: spinning, it means "being worked on" (a card, a stamp being drawn).
const COG_PATH = (() => {
  const R = 11, r = 8.2, hole = 3.4, c = 12, pt = (rad: number, deg: number) => {
    const a = (deg - 90) * Math.PI / 180;
    return `${(c + rad * Math.cos(a)).toFixed(2)} ${(c + rad * Math.sin(a)).toFixed(2)}`;
  };
  let d = '';
  for (let i = 0; i < 6; i++) {
    const a = i * 60; // each tooth: up the flank, across the top, down, then along the rim to the next
    d += `${i ? 'L' : 'M'}${pt(r, a - 17)} L${pt(R, a - 10)} A${R} ${R} 0 0 1 ${pt(R, a + 10)} L${pt(r, a + 17)} A${r} ${r} 0 0 1 ${pt(r, a + 43)} `;
  }
  return `${d}Z M${c + hole} ${c} A${hole} ${hole} 0 1 0 ${c - hole} ${c} A${hole} ${hole} 0 1 0 ${c + hole} ${c} Z`;
})();
const refreshIcon = html`<svg class="cog" viewBox="0 0 24 24" aria-hidden="true"><path fill="currentColor" fill-rule="evenodd" stroke="currentColor" stroke-width="1" stroke-linejoin="round" d=${COG_PATH}></path></svg>`;

// Collapse all / expand all, the way VS Code draws them: a stack of boxes with a minus or a plus.
const foldAllIcon = (expand: boolean) => svg`<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.3">
  <path d="M4.5 2.5h8a1 1 0 0 1 1 1v8"/><rect x="2.5" y="4.5" width="9" height="9" rx="1"/>
  <path d="M4.8 9h4.4${expand ? 'M7 6.8v4.4' : ''}"/></svg>`;

// Decker's bullhorn, filled: back cap, flared bell, rim and a slanted handle (our own drawing; it echoes the
// bullhorn Voice Operator shows in the menu bar, but Apple's symbol itself can't ship here).
const bullhornIcon = svg`<svg class="bullhorn" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M7.5 7.6H5.2A3 3 0 0 0 2.2 10.6v2.4A3 3 0 0 0 5.2 16h2.3ZM8.6 7.6Q12.6 7 16.5 5v13.6q-3.9-2-7.9-2.6ZM19.15 3a1.6 1.6 0 0 1 1.6 1.6v14.8a1.6 1.6 0 0 1-3.2 0V4.6A1.6 1.6 0 0 1 19.15 3ZM5.5 16.9l4.3.2.5 2.6a1.3 1.3 0 0 1-1.28 1.55h-.32a1.5 1.5 0 0 1-1.36-.86Z"/></svg>`;

// What Decker is doing, as its bullhorn shows it: a colour per state (an exception to "no page colours", at the
// owner's ask; tokens --ds-* in index.html, for both themes) and, for colour-blind eyes, a mark: thinking breathes,
// speaking throbs, the states that hold news (on a card, asking) have a bar under the bell, asking pulses a ring,
// and the ones where it can't be heard are greyed. Server and Decker decide the state (precedence: decker.mjs state()).
type DeckerState = { state: DeckerStateName; card?: string; agent?: string; held?: number; skipped?: number; stack?: number; detail?: string };
type DeckerStateName = 'muted' | 'off' | 'starting' | 'stopping' | 'away' | 'listening' | 'speaking' | 'thinking' | 'asking' | 'on-card' | 'idle' | 'down';
// Settings → Voice → Decker transcript: messages per page; a message's time (with the date when not today); its
// text, where Decker was cut off ("*INTERRUPTED*" in conversation.jsonl) drawn as a dim "— cut off".
const TRANSCRIPT_PAGE = 10;
function txTime(iso: string) {
  const t = new Date(iso), now = new Date();
  const time = t.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' }).replace(/\s/g, ' ').toLowerCase();
  if (t.toDateString() === now.toDateString()) return time;
  return `${t.toLocaleDateString([], { month: 'short', day: 'numeric', ...(t.getFullYear() === now.getFullYear() ? {} : { year: 'numeric' }) })}, ${time}`;
}
function txText(m: TranscriptItem) {
  if (m.role === 'user' && m.text === '(unheard)') return html`<span class="tx-cut">(words Decker didn't catch)</span>`;
  const parts = m.text.split('*INTERRUPTED*');
  return parts.map((p, i) => html`${p.trim()}${i < parts.length - 1 ? html`<span class="tx-cut">${p.trim() ? ' — cut off' : '— cut off before a word was heard'}</span>` : nothing}`);
}
const DECKER_STATES: [DeckerStateName, string, string][] = [ // state, name, what it means (the legend, and the tooltip's)
  ['idle', 'Free', 'nothing in hand: news is told as it arrives, once you have been quiet a few seconds'],
  ['listening', 'Listening', "you're talking to it (or just cut it off): it waits for your words"],
  ['thinking', 'Thinking', 'a turn is running: the model, its lookups and actions'],
  ['speaking', 'Speaking', "it's talking"],
  ['asking', 'Waiting for your answer', 'its question holds the floor: nothing else comes in until you answer, or 15 seconds pass'],
  ['on-card', 'On a card', 'other news is held until this card moves forward (a reply, dismiss, skip or snooze) or you say "next"'],
  ['stopping', 'Stopping', 'the board asked it to stop (a restart): it finishes what it is doing and saves the rest for the next Decker'],
  ['away', "Can't be heard", "Voice Operator isn't running, its speaker is off, or hands-free is off everywhere: news waits"],
  ['starting', 'Starting', 'just started, not heard from yet'],
  ['off', 'Not running', 'it stopped: the board starts it again'],
  ['muted', 'Muted', "off by your choice: nothing is said, news isn't followed"],
];
const deckerStateName = (s: DeckerStateName) => DECKER_STATES.find((x) => x[0] === s)?.[1] ?? s;
// What the bullhorn shows, the owner's three: primed (it will tell you new events), holding (on a card or waiting for
// your answer: new events wait until that card moves forward, counted), can't tell you (muted, not running, starting,
// stopping, can't be heard: greyed; muted keeps its slash). Listening, speaking and thinking count as holding while a
// card is in hand, else primed.
type DeckerLook = 'primed' | 'holding' | 'cant';
const deckerLook = (d: DeckerState): DeckerLook =>
  ['muted', 'off', 'starting', 'stopping', 'away', 'down'].includes(d.state) ? 'cant'
    : d.state === 'on-card' || d.state === 'asking' || (d.card && d.state !== 'idle') ? 'holding' : 'primed';
const DECKER_LOOKS: [DeckerLook, string, string][] = [
  ['primed', 'Primed', 'it will tell you new events as they come in'],
  ['holding', 'Holding', "it's on a card or waiting for your answer: new events wait until that card moves forward (the number counts them)"],
  ['cant', "Can't tell you", "muted (slashed), not running, restarting, or it can't be heard (Voice Operator, its speaker or hands-free is off)"],
];
// ?deckerstate=<state>[:held] draws the bullhorn in that state on the first card (testing the colours).
const DECKER_STATE_TEST = new URLSearchParams(location.search).get('deckerstate');

// A bin with a lid and ribs, for the Dismissed view (drawn like the funnel and fold-all icons).
const trashIcon = svg`<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linejoin="round" stroke-linecap="round">
  <path d="M2.3 4.2h11.4M6.1 4.2V2.5h3.8v1.7M3.7 4.2l.8 9.3a1 1 0 0 0 1 .9h5a1 1 0 0 0 1-.9l.8-9.3M6.6 6.8v5M9.4 6.8v5"/></svg>`;

// Muted / off: a slash through a bar icon, SF Symbols style. The icon is cut away in a band along the diagonal
// (a CSS mask on .cut), and this line drawn in it, so a small gap rings the slash.
const slashed = (icon: unknown) => html`<span class="slashed"><span class="cut">${icon}</span><svg class="slash" viewBox="0 0 24 24" aria-hidden="true">
  <path d="M3.5 3.5 20.5 20.5" stroke="currentColor" stroke-width="2" stroke-linecap="round" fill="none"/></svg></span>`;


// ?agent=juniper shows one agent's cards; without it, everyone's.
const only = new URLSearchParams(location.search).get('agent');
// Wider than a phone: the top bar is a left sidebar, the filter always shown in it (the CSS's twin query).
// The sidebar layout needs room for the sidebar plus the full-width cards column (260 + 30 + 760 + 30); any
// narrower and the cards would start to shrink, so the phone layout takes over.
const WIDE = 1110;
const desktop = () => matchMedia(`(width > ${WIDE}px)`).matches;

// The board's token: from the link an agent gave (?t=…, or an older #t=…), else remembered in this browser.
// Every API call carries it. The address keeps it (?t=…): a home-screen or installed app has storage of its
// own and starts from the manifest's start address, so the key has to travel in the link. When the page is
// served for an address with a valid key, the server bakes the keyed manifest link into it (see server.mjs),
// so a phone reading the manifest at load gets a start address that carries the key.
const TOKEN = (() => {
  const params = new URLSearchParams(location.search);
  const hash = new URLSearchParams(location.hash.slice(1));
  let token = params.get('t') || hash.get('t') || '';
  if (token) { try { localStorage.setItem('cardModeToken', token); } catch {} }
  else { try { token = localStorage.getItem('cardModeToken') ?? ''; } catch {} }
  if (token && (params.get('t') !== token || hash.has('t'))) {
    params.set('t', token);
    hash.delete('t');
    // An address without the key in it can't have had the keyed manifest baked in: load it again with the key.
    if (!new URLSearchParams(location.search).has('t')) { location.replace(`${location.pathname}?${params}${hash.size ? `#${hash}` : ''}`); }
    else history.replaceState(null, '', `${location.pathname}?${params}${hash.size ? `#${hash}` : ''}`);
  }
  return token;
})();
// Inside the Card Mode iPhone app (card-mode-mobile), the page is told so: the app's user script sets
// window.cardModeApp = { platform, board } before this runs, on every load (so the board's own reloads keep it);
// ?app=ios&board=<name> does the same, for trying it in a browser. Embedded, the title is the board's name and
// Settings shows which board this is and a way back to the app's boards list, in place of phone access (toggle and
// QR code), which is for connecting a phone in the first place.
const APP = (() => {
  const w = (window as unknown as { cardModeApp?: { platform?: unknown; board?: unknown } }).cardModeApp;
  if (w?.platform) return { platform: String(w.platform), board: String(w.board ?? '') };
  const params = new URLSearchParams(location.search);
  const platform = params.get('app');
  return platform ? { platform, board: params.get('board') ?? '' } : null;
})();
// A message to the app's native side (WKWebView's script message handler `cardModeApp`).
const toApp = (message: { type: string; [k: string]: unknown }) =>
  (window as unknown as { webkit?: { messageHandlers?: { cardModeApp?: { postMessage(m: unknown): void } } } })
    .webkit?.messageHandlers?.cardModeApp?.postMessage(message);
// The app's compose sheet follows the page's theme choice (light, dark, or the system's): told on load and on change.
const themeToApp = () => { if (!APP) return; let t = 'system'; try { t = localStorage.getItem('theme') || 'system'; } catch {} toApp({ type: 'theme', theme: t }); };
themeToApp();
// A phone that opened the Tailscale QR code in its browser: the code's &tsc= (the tailnet's control server) is
// for the Card Mode app, not the page. Drop it from the address.
if (new URLSearchParams(location.search).has('tsc')) {
  const params = new URLSearchParams(location.search);
  params.delete('tsc');
  history.replaceState(null, '', `${location.pathname}?${params}${location.hash}`);
}
const withToken = (url: string) => `${url}${url.includes('?') ? '&' : '?'}t=${encodeURIComponent(TOKEN)}`;

// What a user action was doing, for the toast when the board couldn't be reached to do it.
const DOING: Record<string, string> = {
  spawn: 'starting an agent', reply: 'sending your reply', new: 'starting your new card', dismiss: 'dismissing the card',
  setPriority: 'setting the priority', unlockPriority: 'unlocking the priority', renameAgent: 'renaming the agent',
  agentColor: "changing the agent's colour", projectColor: "changing the project's colour", answer: 'sending your answer',
  takeEdit: "taking the agent's edit", takePriority: "taking the agent's priority", summarize: 'summarizing the card',
  deleteCard: 'deleting the card', compact: 'compacting the agent', agentSettings: "changing the agent's setting",
  kill: 'stopping the agent', addProject: 'adding the project', filterOrder: 'saving the order', bug: 'filing the bug report',
  restamp: 'redrawing the stamp', settings: 'changing the setting', service: 'changing the login service',
};
const doing = (url: string, body: unknown) => {
  const what = url.replace(/^\/api\/(user\/)?/, '').split(/[/?]/)[0]!;
  const b = body as { text?: string; dismiss?: boolean } | null;
  if (what === 'reply' && b?.dismiss) return b.text?.trim() ? 'sending your reply and dismissing the card' : 'dismissing the card';
  return DOING[what] ?? 'that';
};
// Every user action goes through here. While the board is down (restarting: it can take half a minute), the
// action waits for it, tried again with backoff for up to a minute (retry.ts: only when it never reached the
// board), a "Waiting for the board…" pill showing; after that a toast says it wasn't done and the promise
// rejects as a failed fetch did. The same action (same URL and body) asked again while one waits joins it,
// so it's never sent twice. Each caller gets its own copy of the answer to read.
const posting = new Map<string, Promise<Response>>();
let waitingPosts = 0;
const post = (url: string, body: unknown = {}): Promise<Response> => {
  const json = JSON.stringify(body);
  const key = `${url} ${json}`;
  const joined = posting.get(key);
  if (joined) { rec('post-join', { url }); return joined.then((r) => r.clone()); }
  const sent = Date.now();
  let waiting = false;
  const p = untilReached(() => fetch(url, { method: 'POST', headers: { 'content-type': 'application/json', 'x-card-mode-token': TOKEN }, body: json }), {
    onRetry: ({ attempt, wait, why }) => {
      rec('post-retry', { url, attempt, wait, why });
      if (!waiting) { waiting = true; waitingPosts++; liveFeed.waiting(true); }
    },
  }).then((res) => {
    if (waiting) rec('post-reached', { url, status: res.status });
    // Every user action changes the board, so the live feed should echo it within moments. If it doesn't, the
    // feed has died quietly (the card you just made would never show): reconnect, which brings the whole state.
    if (url.startsWith('/api/user/') && res.ok) setTimeout(() => liveFeed.checkEcho(sent), 2500);
    return res;
  }, (err) => {
    if (err instanceof BoardUnreachable) { rec('post-gave-up', { url }); toast(`Couldn't reach the board for a minute: ${doing(url, body)} wasn't done.`, 6000); }
    throw err;
  }).finally(() => {
    posting.delete(key);
    if (waiting && !--waitingPosts) liveFeed.waiting(false);
  });
  posting.set(key, p);
  return p.then((r) => r.clone());
};

// A2UI Text is markdown; without a renderer it shows the raw ** and _.
setMarkdownRenderer(renderMarkdown);

// One A2UI processor for the page; each card's ask is its own surface.
const surfaces = new Map<string, unknown>();
const fed = new Set<string>();
const processor = new MessageProcessor([basicCatalog], undefined, {
  unifiedOutbound: true,
  outboundListener: (msg: any) => {
    const action = msg?.action;
    if (!action) return;
    const cardId = String(action.surfaceId).split(/-(?:ask|body)-/)[0];
    void post(`/api/user/answer/${cardId}`, { action });
  },
});
processor.onSurfaceCreated((s: any) => { surfaces.set(s.id, s); board?.requestUpdate(); });
function feed(c: Card) {
  for (const ui of [c.ask, c.bodyUi]) {
    if (!ui || fed.has(ui.surfaceId)) continue;
    fed.add(ui.surfaceId);
    try { processor.processMessages(ui.messages as any); }
    catch (e) { console.error('A2UI rejected a surface on', c.id, e); }
  }
}

let board: TopicBoard | undefined;

const snoozed = (c: Card) => !!c.snooze && Date.parse(c.snooze.until) > Date.now();
// "for 14m" (counting down) or "until 9am" / "until tmrw 9am" / "until Tue 9am" / "until Dec 12".
function snoozeLabel(s: { until: string; relative: boolean }) {
  const t = new Date(s.until);
  if (s.relative) return `snoozed for ${age(new Date(2 * Date.now() - t.getTime()).toISOString())}`;
  const now = new Date();
  const time = t.toLocaleTimeString([], { hour: 'numeric', minute: t.getMinutes() ? '2-digit' : undefined }).replace(/\s/g, '').toLowerCase();
  const days = Math.round((new Date(t.toDateString()).getTime() - new Date(now.toDateString()).getTime()) / 86400e3);
  const day = days === 0 ? '' : days === 1 ? 'tmrw ' : days < 7 ? `${t.toLocaleDateString([], { weekday: 'short' })} ` : '';
  return days >= 7 ? `snoozed until ${t.toLocaleDateString([], { month: 'short', day: 'numeric' })}` : `snoozed until ${day}${time}`;
}

// How long ago something was said, as a quiet suffix on it: " (5m)", the full time on hover. Each one
// keeps itself current: it wakes exactly when its label would change, and redraws only itself.
const when = (iso?: string) => (iso ? html`<rel-time class="when" at=${iso} data-tip=${new Date(iso).toLocaleString()}></rel-time>` : nothing);

// Markdown text (a card body, a message) with its " (5m)" at the end of its last line: the same
// <rel-time> as when(), written into the sanitised HTML at the spot markdownHtml() marked.
const escAttr = (v: string) => v.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;');
const mdText = (text: string, iso?: string) => unsafeHTML(markdownHtml(text).replace(WHEN_MARK, () => iso
  ? `<rel-time class="when" at="${escAttr(iso)}" data-tip="${escAttr(new Date(iso).toLocaleString())}"></rel-time>` : ''));

// Seconds until a duration of `s` seconds next changes its label (<1m, 5m, 3h, 2d).
function untilNextLabel(s: number) {
  if (s < 60) return 60 - s;
  if (s < 3600) return 60 - (s % 60);
  if (s < 86400) return 3600 - (s % 3600);
  return 86400 - (s % 86400);
}

class RelTime extends HTMLElement {
  static observedAttributes = ['at'];
  private timer?: number;
  connectedCallback() { this.tick(); }
  disconnectedCallback() { clearTimeout(this.timer); }
  attributeChangedCallback() { if (this.isConnected) this.tick(); }
  private tick() {
    clearTimeout(this.timer);
    const at = this.getAttribute('at');
    if (!at) return;
    this.textContent = ` (${age(at)})`;
    const s = Math.max(0, (Date.now() - Date.parse(at)) / 1000);
    this.timer = window.setTimeout(() => this.tick(), untilNextLabel(s) * 1000 + 50);
  }
}
customElements.define('rel-time', RelTime);

// How long ago, in the single coarsest unit: <1m, 5m, 3h, 2d, 1y.

function age(iso: string) {
  const s = (Date.now() - Date.parse(iso)) / 1000;
  if (!(s >= 60)) return '<1m';
  if (s < 3600) return `${Math.floor(s / 60)}m`;
  if (s < 86400) return `${Math.floor(s / 3600)}h`;
  if (s < 365 * 86400) return `${Math.floor(s / 86400)}d`;
  return `${Math.floor(s / (365 * 86400))}y`;
}

// An asleep agent's tip: since when (the time, and how long ago), and what wakes it.
function asleepTip(a: Agent) {
  if (a.waking) return `Waking ${a.name}…`;
  const since = a.asleep ? new Date(a.asleep.since) : null;
  const at = since ? since.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' }) : '';
  return `Asleep since ${at}${since ? ` (${age(a.asleep!.since)} ago)` : ''}; wakes when you write to it`;
}

// Whether the card is blocked on the user: the agent isn't busy with it, and it has asked or answered
// something (its last word, an open structured ask, or a decision/question nobody has touched yet).
function yourTurn(c: Card) {
  if (c.waiting || c.working || c.summarizing || c.dismissProposal) return false;
  const last = c.thread.at(-1);
  if (last) return last.role === 'agent';
  return !!(c.ask && !c.ask.answered) || c.kind === 'decision' || c.kind === 'question';
}

// What you've typed in each box (card id, or 'new'), kept apart from the text boxes themselves: folding a
// card removes its box, and the draft must outlive that.
const drafts = new Map<string, string>();

// Everything survives a reload. Lasting choices (folded cards, filters, the agent picked for the next card,
// whether the filter rows and Recently dismissed are open) live in localStorage as they change. The rest of
// the moment (drafts, scroll position, what's focused or locked) is saved to sessionStorage as the page goes
// away, however it goes (an automatic reload after a new build, ⌘R, closing the tab), and put back when it comes back.
// The fork form (`fork` is the agent's key; the permission mode is a setting, spawnMode).
type SpawnForm = { fork: string; name: string; busy?: boolean; error?: string; done?: string };
// The Add project form: the explorer's path box as typed, the picked row (-1: none), the name (`named`: typed, else
// the folder's), what the icon should show.
type RenameForm = { key: string; name: string; busy?: boolean; error?: string };
type AddProjectForm = { path: string; sel: number; name: string; named: boolean; icon: string; busy?: boolean; error?: string };
type DirList = { path: string; shown: string; parent: string | null; dirs: string[]; error?: string }; // /api/dirs
// Settings → Voice → Decker transcript (/api/user/decker/transcript): one page; `before` is what was asked for (null:
// the newest page, which follows along as Decker and the user talk).
type TranscriptItem = { index: number; at: string | null; role: string; text: string };
type Transcript = { before: number | null; items: TranscriptItem[]; total: number; older: boolean; newer: boolean; error?: string };
type PageMoment = { drafts: Record<string, string>; y: number; focus: { key: string; start: number; end: number } | null;
  locked: { card: string; key: string | null } | null; settings?: { y: number; boardY: number; qr?: boolean; tx?: { before: number | null } | null } | null;
  pages?: { agents: boolean; y: Record<string, number> }; // phone width: on the Agents page, and each page's scroll
  compact?: string | null; // the compact confirmation open for this agent
  kill?: string | null; // the kill confirmation open for this agent
  agentSettings?: string | null; // this agent's Settings… open
  rename?: RenameForm | null; // an agent's Rename… open, as typed so far
  reorder?: boolean; // the filter list in reorder mode
  spawn?: SpawnForm | null; // the fork form open, as filled in so far
  addProject?: AddProjectForm | null }; // the Add project form open, as filled in so far
function saveMoment() {
  const root = board?.shadowRoot;
  if (!root) return;
  root.querySelectorAll<HTMLTextAreaElement>('textarea:not(.peek textarea)').forEach((ta) => { if (ta.value) drafts.set(ta.dataset.key!, ta.value); else drafts.delete(ta.dataset.key!); });
  const active = root.activeElement as HTMLTextAreaElement | null;
  const focus = active?.tagName === 'TEXTAREA' && active.dataset.key ? { key: active.dataset.key, start: active.selectionStart, end: active.selectionEnd } : null;
  const b = board as unknown as { locked_: PageMoment['locked']; settingsOpen: unknown; agentsOpen: boolean; boardY: number; confirmCompact: string | null; confirmKill: string | null; agentSettingsFor: string | null; reorder: boolean;
    pageY: Record<string, number>; page(): string };
  const moment: PageMoment = { drafts: Object.fromEntries([...drafts].filter(([, v]) => v)), y: scrollY, focus, locked: b.locked_ ?? null,
    settings: b.settingsOpen ? { y: scrollY, boardY: b.boardY, qr: !!(b as unknown as { qrShown: boolean }).qrShown,
      tx: (b as unknown as { transcriptOpen: boolean }).transcriptOpen ? { before: (b as unknown as { transcript: Transcript | null }).transcript?.before ?? null } : null } : null, // Settings open (a board restart reloads the page): reopen it
    pages: { agents: b.agentsOpen, y: { ...b.pageY, [b.page()]: b.settingsOpen ? b.boardY : scrollY } },
    compact: b.confirmCompact, kill: b.confirmKill, agentSettings: b.agentSettingsFor, rename: (b as unknown as { renameForm: RenameForm | null }).renameForm, reorder: b.reorder || undefined, spawn: (b as unknown as { spawnForm: SpawnForm | null }).spawnForm,
    addProject: (b as unknown as { addProject: AddProjectForm | null }).addProject };
  try { sessionStorage.setItem('moment', JSON.stringify(moment)); } catch {}
}
// A page woken up (phone unlocked, app switched back to) checks whether the page's code changed while it
// slept (it missed the live 'reload' then) and reloads if so.
let build: number | undefined;
const fetchBuild = async () => {
  try { return (await (await fetch('/api/info', { headers: { 'x-card-mode-token': TOKEN } })).json()).build as number; } catch { return undefined; }
};
void fetchBuild().then((b) => { build = b; });
const checkBuild = async () => {
  const now = await fetchBuild();
  if (now !== undefined && build !== undefined && now !== build) reloadPage();
};
document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') { void checkBuild(); liveFeed.wake(); } });
addEventListener('pageshow', (e) => { if (e.persisted) { void checkBuild(); liveFeed.wake(); } });

// The live feed (/api/events): the whole state first, then every change, a `ping` every 15s. A connection
// can die without an error (a laptop or phone asleep, a network change, a proxy dropping it), leaving the
// page frozen on old state. So: hearing nothing for 40s, waking up after missing a ping, or a user action
// that the feed doesn't echo, closes it and opens a fresh one. While it's down for more than a few seconds,
// a small "Reconnecting…" says what's on screen may be old. Reconnecting to the same server doesn't reload
// the page; a new `boot` (the server restarted) still does.
const liveFeed = (() => {
  const SILENT_MS = 40000, MISSED_PING_MS = 20000, DOWN_MS = 3000;
  let es: EventSource | null = null;
  let started = 0; // when the page first opened it
  let opened = 0; // when the current EventSource was made
  let heard = 0; // when anything last arrived on it
  let boot: string | undefined;
  let onState: (s: string) => void = () => {};
  let onLocked: () => void = () => {};
  const note = document.createElement('div');
  note.className = 'reconnecting';
  note.textContent = 'Reconnecting…';
  // The same pill says "Waiting for the board…" while a user action waits for it to come back (post()).
  let down = false, waiting = false;
  const showPill = () => {
    note.textContent = waiting ? 'Waiting for the board…' : 'Reconnecting…';
    if (down || waiting) { if (!note.isConnected) document.body.append(note); } else note.remove();
  };
  const showDown = (d: boolean) => {
    if (d === down) return;
    rec('feed', { down: d });
    down = d; showPill();
  };
  const isUp = () => !!es && es.readyState === EventSource.OPEN && Date.now() - heard < MISSED_PING_MS;
  const heardNow = () => { heard = Date.now(); showDown(false); };
  function open(why: string) {
    rec('feed', { open: why });
    es?.close();
    const s = es = new EventSource(withToken('/api/events'));
    opened = Date.now();
    s.onopen = heardNow;
    // A wrong or missing token: the stream can't open, and the board says how to get in.
    s.onerror = async () => {
      if (s !== es || s.readyState !== EventSource.CLOSED) return; // CONNECTING: the browser retries itself
      const r = await fetch('/api/state', { headers: { 'x-card-mode-token': TOKEN } }).catch(() => null);
      if (r?.status === 401) { onLocked(); s.close(); es = null; }
    };
    // A new build or a restarted server: reload straight away (drafts, scroll, focus and the rest are kept),
    // with a toast saying so.
    s.addEventListener('boot', (e) => {
      heardNow();
      const next = (e as MessageEvent).data;
      if (boot && boot !== next) reloadPage();
      boot = next;
    });
    s.addEventListener('reload', () => reloadPage());
    s.addEventListener('ping', heardNow);
    s.onmessage = (e) => { heardNow(); onState(e.data); };
  }
  const restart = (why: string) => { if (es || why === 'start') open(why); };
  setInterval(() => {
    if (!es) return; // never started, or locked out
    const t = Date.now();
    started ||= opened;
    const quiet = t - Math.max(heard, opened);
    if (es.readyState === EventSource.CLOSED && t - opened > 5000) restart('closed');
    else if (quiet > SILENT_MS) restart(`silent ${Math.round(quiet / 1000)}s`);
    showDown(!isUp() && t - started > DOWN_MS && t - heard > DOWN_MS);
  }, 1000);
  return {
    start(state: (s: string) => void, locked: () => void) { onState = state; onLocked = locked; restart('start'); },
    // The page came back (unlocked, switched to, out of the back-forward cache): if it missed a ping while
    // away, its connection may be dead without knowing it.
    wake() { if (es && !isUp()) restart('wake'); },
    // A user action at `sent`: if nothing has arrived since, the feed missed the change.
    checkEcho(sent: number) { if (es && heard < sent) restart('no echo'); },
    waiting(w: boolean) { waiting = w; showPill(); },
  };
})();
// A user action still waiting for the board (post()) holds the reload off until it's done, so the restarted
// board's new `boot` doesn't throw the action away.
function reloadPage() {
  if (posting.size) { rec('reload-held', { posts: posting.size }); void Promise.allSettled([...posting.values()]).then(() => setTimeout(reloadPage, 50)); return; }
  try { sessionStorage.setItem('reloadToast', '1'); } catch {}
  location.reload(); // pagehide saves the moment
}
function afterReload(root: ShadowRoot) {
  let saved: PageMoment | undefined;
  let toastToo = false;
  try {
    saved = JSON.parse(sessionStorage.getItem('moment') || 'null') ?? undefined;
    toastToo = !!sessionStorage.getItem('reloadToast');
    sessionStorage.removeItem('moment'); sessionStorage.removeItem('reloadToast');
  } catch {}
  if (!saved) { // a fresh visit: start with the new-card box just under the top bar (desktop: near the top), the headroom above it
    requestAnimationFrame(() => { // once laid out
      const box = root.getElementById('card-starter');
      if (box) scrollTo(0, Math.max(0, box.getBoundingClientRect().top + scrollY - (desktop() ? 24 : 70)));
    });
    return;
  }
  for (const [k, v] of Object.entries(saved.drafts)) drafts.set(k, v);
  root.querySelectorAll('textarea').forEach((ta) => { const v = saved!.drafts[ta.dataset.key!]; if (v) { ta.value = v; fit(ta); } });
  // Phone width: each page's scroll, and the Agents page if that was the one showing (under Settings, maybe).
  const b = board as unknown as { toggleSettings(tx?: { before: number | null } | null): Promise<void>; goPage(p: string): Promise<void>; qrShown: boolean;
    updateComplete: Promise<unknown>; pageY: Record<string, number>; page(): string } | undefined;
  if (b && saved.pages && !desktop()) Object.assign(b.pageY, saved.pages.y);
  const agentsToo = !!(b && saved.pages?.agents && !desktop());
  if (b && (saved.settings || agentsToo)) {
    void (async () => {
      if (agentsToo) { scrollTo(0, b.pageY.cards ?? 0); await b.goPage('agents'); }
      if (saved!.settings) {
        const { y, boardY, qr, tx } = saved!.settings;
        scrollTo(0, boardY);
        await b.toggleSettings(tx ?? null); // the transcript as it was, if it was open
        b.qrShown = !!qr; await b.updateComplete; scrollTo(0, y);
      }
    })();
  } else scrollTo(0, saved.y);
  if (saved.compact && board) (board as unknown as { confirmCompact: string | null }).confirmCompact = saved.compact;
  if (saved.kill && board) (board as unknown as { confirmKill: string | null }).confirmKill = saved.kill;
  if (saved.agentSettings && board) (board as unknown as { agentSettingsFor: string | null }).agentSettingsFor = saved.agentSettings;
  if (saved.rename && board) (board as unknown as { renameForm: RenameForm | null }).renameForm = { ...saved.rename, busy: false };
  if (saved.reorder && board) (board as unknown as { reorder: boolean }).reorder = true;
  if (saved.spawn?.fork && board) (board as unknown as { spawnForm: SpawnForm | null }).spawnForm = { ...saved.spawn, busy: false };
  if (saved.addProject && board) { const b = board as unknown as { addProject: AddProjectForm | null; loadDirs(p: string): Promise<void>; apSplit(p: string): { base: string } };
    b.addProject = { ...saved.addProject, busy: false }; void b.loadDirs(b.apSplit(saved.addProject.path).base);
    void board.updateComplete.then(() => root.querySelector<HTMLInputElement>('.ap-path')?.focus()); }
  if (saved.locked && board) { (board as unknown as { locked_: PageMoment['locked'] }).locked_ = saved.locked; board.refocus(); }
  if (saved.focus) {
    const ta = [...root.querySelectorAll<HTMLTextAreaElement>('textarea')].find((t) => t.dataset.key === saved!.focus!.key);
    if (ta) { ta.focus({ preventScroll: true }); ta.setSelectionRange(saved.focus.start, saved.focus.end); }
  }
  if (toastToo) toast('Reloaded with the latest changes');
}
// A short note at the top of the page (index.html's .toast), gone after 2 seconds (or ms).
function toast(text: string, ms = 2000) {
  const t = document.createElement('div');
  t.className = 'toast';
  t.textContent = text;
  t.style.animationDuration = `${ms}ms`;
  document.body.append(t);
  setTimeout(() => t.remove(), ms);
}

// Draw the eye to something (an empty reply box, the agent picker): one quick flash in the text colour
// (white in the dark theme, near-black in the light one), 200ms.
function flash(el: HTMLElement, grow = false) {
  const on = { background: 'var(--fg)', color: 'var(--bg)', borderColor: 'var(--fg)', transform: grow ? 'scale(1.08)' : 'none' };
  const off = { background: getComputedStyle(el).backgroundColor, color: getComputedStyle(el).color, borderColor: getComputedStyle(el).borderTopColor, transform: 'none' };
  el.animate([off, { ...on, offset: 0.5 }, off].map((k) => ({ ...k, easing: 'ease-in-out' })), 200);
}

// A finger doesn't hover: a tap must not make a card "the one you're on" (it would stay that way after the
// finger lifts). On touch, the hold follows what you type in, else the middle of the screen (midAnchor).
const touch = (e: PointerEvent) => e.pointerType === 'touch';
const COARSE = matchMedia('(pointer: coarse)').matches; // a touchscreen is the main pointer

// The reply box grows with its text, up to eight lines, then scrolls; and shrinks back.
function fit(ta: HTMLTextAreaElement) {
  // At phone width a box with text in it puts its buttons on a line of their own (CSS), which changes its
  // width: so this comes before measuring.
  ta.closest('form')?.toggleAttribute('data-text', !!ta.value);
  ta.style.height = 'auto';
  const line = parseFloat(getComputedStyle(ta).lineHeight) || 20;
  const pad = ta.offsetHeight - ta.clientHeight + parseFloat(getComputedStyle(ta).paddingTop) + parseFloat(getComputedStyle(ta).paddingBottom);
  const max = line * 8 + pad;
  ta.style.height = `${Math.min(ta.scrollHeight + (ta.offsetHeight - ta.clientHeight), max)}px`;
  ta.style.overflowY = ta.scrollHeight + (ta.offsetHeight - ta.clientHeight) > max ? 'auto' : 'hidden';
}

class TopicBoard extends LitElement {
  static properties = { state: { state: true }, selected: { state: true }, sticky: { state: true }, starterAgent: { state: true }, pickerOpen: { state: true }, projectFilter: { state: true }, agentFilter: { state: true }, dismissedView: { state: true }, confirmDelete: { state: true }, confirmCompact: { state: true }, confirmKill: { state: true }, agentSettingsFor: { state: true }, colorFor: { state: true }, renameForm: { state: true }, reorder: { state: true }, agentMenu: { state: true }, spawnForm: { state: true }, addProject: { state: true }, quickSpawning: { state: true }, qrShown: { state: true }, undim: { state: true }, locked: { state: true }, settingsOpen: { state: true }, transcriptOpen: { state: true }, transcript: { state: true }, agentsOpen: { state: true }, peek: { state: true } };
  // `declare`, not initialized fields: a class field would shadow Lit's reactive accessor.
  declare state: State;
  declare shown: Map<string, number>; // how many folded messages each card is showing
  declare collapsed: Set<string>; // cards shown as just their title row
  declare selected: string | null; // the card under the mouse, or being typed in: it doesn't move
  declare locked: boolean; // the token is missing or wrong
  declare settingsOpen: Settings | null; // the settings sheet, when open
  declare agentsOpen: boolean; // phone width: the Agents screen (the desktop sidebar's projects and agents) is showing
  declare peek: Page | null; // phone width, mid-swipe: the page being dragged in beside the current one
  private frozenPriority?: number;
  private hovered: string | null = null; // the card under the mouse
  declare sticky: boolean;
  declare starterAgent: string | null; // who the next new topic goes to
  declare projectFilter: string | null; // show only this project's cards (null: all)
  declare agentFilter: string | null; // show only this agent's cards, and send new ones to it (null: all)
  declare dismissedView: boolean; // the Dismissed view is showing instead of the board
  private shownCards: Card[] = []; // the cards on screen as of the last render (for the fold-all hotkey)
  declare pickerOpen: boolean; // the focus came from a click or a form control, not just the mouse passing
  private pinned: string | null = null; // a topic the user just started: on top until focus leaves it
  private topSpace = 0; // room borrowed above the board so the selected card needn't move up
  // frac: hold the point that far down the element (0 top, 1 bottom) at `at` (used for a dismissed card's gap).
  private bottomSpace = 0;
  // Give back borrowed room below the deck as far as it's out of view (never moving what you see).
  private giveBackBelow() {
    if (!this.bottomSpace || this.anims.size) return;
    const below = this.shadowRoot?.getElementById('bottom-space');
    if (!below) return;
    const unseen = document.documentElement.scrollHeight - (scrollY + innerHeight); // page below the window
    const give = Math.min(this.bottomSpace, Math.max(0, unseen));
    if (give < 1) return;
    this.bottomSpace -= give;
    below.style.height = `${this.bottomSpace}px`;
  }
  // near: the card's other sections, nearest first (those below, then those above), each with its offset from
  // `at`: if the held one disappears (a thread folded away), the nearest that's still there is held instead.
  private anchor?: { id: string; key?: string; edge: 'top' | 'bottom'; at: number; frac?: number; near?: { key: string; off: number }[] };
  constructor() {
    super();
    this.state = { cards: [], order: [] };
    this.shown = new Map();
    let saved: string[] = [];
    try { saved = JSON.parse(localStorage.getItem('collapsed') || '[]'); } catch {}
    this.collapsed = new Set(saved);
    this.selected = null;
    this.sticky = false;
    this.locked = false;
    this.settingsOpen = null;
    this.agentsOpen = false;
    this.peek = null;
    try { this.starterAgent = localStorage.getItem('starterAgent') || null; } catch { this.starterAgent = null; } // survives a reload, like the draft
    this.pickerOpen = false;
    try { this.projectFilter = localStorage.getItem('projectFilter') || null; } catch { this.projectFilter = null; }
    try { this.agentFilter = localStorage.getItem('agentFilter') || null; } catch { this.agentFilter = null; }
    // Open unless this browser has closed it (never chosen: open).
    try { this.dismissedView = !!localStorage.getItem('dismissedView'); } catch { this.dismissedView = false; }
    try { this.undim = !!localStorage.getItem('undim'); } catch { this.undim = false; } // Settings → Outline busy cards: outlined, not dimmed
    this.transcriptOpen = false; // Settings → Voice → Decker transcript: closed every time Settings opens
    this.transcript = null;
    this.confirmDelete = null;
    this.confirmCompact = null;
    this.confirmKill = null;
    this.agentSettingsFor = null;
    this.renameForm = null;
    this.reorder = false;
    this.agentMenu = null;
    this.spawnForm = null;
    this.addProject = null;
    this.quickSpawning = [];
    this.qrShown = false;
    // A click outside every card takes the cursor out of any reply box (which held its card).
    addEventListener('pointerdown', (e) => {
      if (e.composedPath().some((n) => n instanceof HTMLElement && n.tagName === 'ARTICLE' && n.id)) return;
      // Nor a tap in a modal (the fork or Add project form): on a phone, letting go of its focused field drops the
      // keyboard between the tap's pointerdown and its click, the modal re-centres in the taller window, and
      // the click lands on the backdrop (closing it) instead of the button that was under the finger.
      if (e.composedPath().some((n) => n instanceof HTMLElement && n.classList.contains('modal-back'))) return;
      // A click outside the cards lets go of everything: the lock, the typing, and the hover (the mouse
      // is out here, not on the card it last left).
      (this.shadowRoot?.activeElement as HTMLElement | null)?.blur();
      this.locked_ = null;
      this.hovered = null;
      this.section = null;
      this.refocus();
    });
  }

  // Tooltips: our own, for anything with data-tip. Shown after a short rest (at once when moving from
  // one tip to the next), below the element (above it near the bottom), gone on click or scroll.
  private tipFor?: Element;
  private tipTimer?: number;
  private tipShownAt = 0;
  private setupTips() {
    const root = this.shadowRoot!;
    const hide = () => {
      clearTimeout(this.tipTimer);
      const tip = root.getElementById('tip');
      if (tip?.classList.contains('on')) this.tipShownAt = Date.now();
      tip?.classList.remove('on');
      this.tipFor = undefined;
    };
    root.addEventListener('pointerover', (e) => {
      const el = (e.target as Element).closest?.('[data-tip]');
      if (el === this.tipFor) return;
      hide();
      const text = el?.getAttribute('data-tip');
      if (!el || !text) return;
      this.tipFor = el;
      const show = () => {
        const tip = root.getElementById('tip');
        if (!tip || this.tipFor !== el || !el.isConnected) return;
        tip.textContent = text;
        const r = el.getBoundingClientRect(), t = tip.getBoundingClientRect();
        const below = r.bottom + 6 + t.height < innerHeight;
        tip.style.top = `${below ? r.bottom + 6 : r.top - 6 - t.height}px`;
        tip.style.left = `${Math.max(6, Math.min(innerWidth - t.width - 6, r.left + r.width / 2 - t.width / 2))}px`;
        tip.classList.add('on');
      };
      this.tipTimer = window.setTimeout(show, Date.now() - this.tipShownAt < 400 ? 0 : 450);
    });
    root.addEventListener('pointerout', (e) => {
      const to = (e as PointerEvent).relatedTarget as Element | null;
      if (this.tipFor && !(to && this.tipFor.contains(to))) hide();
    });
    root.addEventListener('pointerdown', hide);
    addEventListener('scroll', hide, { passive: true });
  }
  // The phone's top bar's height, as --bar-h (0 on desktop, where it's the sidebar).
  private barHeight = () => {
    const bar = this.shadowRoot?.querySelector<HTMLElement>('header.bar');
    this.style.setProperty('--bar-h', `${bar && !desktop() ? bar.getBoundingClientRect().height : 0}px`);
  };
  firstUpdated() {
    this.setupTips();
    setupFlash(this.shadowRoot!);
    const bar = this.shadowRoot!.querySelector('header.bar');
    if (bar) new ResizeObserver(this.barHeight).observe(bar);
    addEventListener('resize', this.barHeight, { passive: true });
    // The Agents screen is the phone's stand-in for the desktop sidebar: a window widened past WIDE leaves it.
    matchMedia(`(width > ${WIDE}px)`).addEventListener('change', (e) => { if (e.matches && this.agentsOpen) void this.closeScreen(); });
    this.setupSwipe();
    this.setupFilterDrag();
    // The agent picker behaves like a pull-down: anything outside it (a click, focusing a field, Escape) closes it.
    const root = this.shadowRoot!;
    const outside = (e: Event) => { if (this.pickerOpen && !e.composedPath().some((n) => n instanceof HTMLElement && n.classList.contains('picker'))) this.pickerOpen = false; };
    addEventListener('pointerdown', outside); // the window, not the shadow root: a tap on bare page outside the board counts too
    // The ⋯ menu likewise (its own button toggles it), and scrolling or resizing moves it off its button: closed.
    addEventListener('pointerdown', (e) => { if (this.agentMenu && !e.composedPath().some((n) => n instanceof HTMLElement && n.matches('.agent-menu, .more-act'))) this.agentMenu = null; });
    const unmenu = () => { if (this.agentMenu) this.agentMenu = null; };
    root.addEventListener('scroll', unmenu, { capture: true, passive: true });
    addEventListener('scroll', unmenu, { passive: true });
    addEventListener('resize', unmenu, { passive: true });
    root.addEventListener('focusin', outside);
    addEventListener('keydown', (e) => { if (e.key === 'Escape') { this.pickerOpen = false; this.confirmDelete = null; this.confirmCompact = null; this.confirmKill = null; this.agentSettingsFor = null; this.colorFor = null; if (!this.renameForm?.busy) this.renameForm = null; this.agentMenu = null; if (!this.spawnForm?.busy) this.spawnForm = null; if (!this.addProject?.busy) this.addProject = null; } });
    // The general rule: with nothing locked or being typed in, the hold follows the pointer. Cards and
    // sections do that through hovering; a closing gap (a dismissed card's ghost) has no hover of its own,
    // so moving over it re-aims the hold at the gap's point under the pointer, and moving off it hands the
    // hold back to whatever you're now over.
    addEventListener('pointermove', (e) => {
      if (e.pointerType === 'touch') { this.pointerY = undefined; return; } // a finger doesn't hover: see touch()
      this.pointerY = e.clientY;
      const g = this.ghostHold;
      if (!g || this.locked_ || this.typing()) return;
      const el = this.shadowRoot?.getElementById(`card-${g.id}`);
      const r = el?.getBoundingClientRect();
      if (r && r.height > 0 && e.clientY >= r.top && e.clientY <= r.bottom) {
        g.at = e.clientY;
        g.frac = (e.clientY - r.top) / r.height;
        this.heldAtY = scrollY;
      } else {
        this.ghostHold = undefined;
        this.takeAnchor();
      }
    }, { passive: true });
    addEventListener('pagehide', saveMoment);
    addEventListener('scroll', () => this.giveBackBelow(), { passive: true });
    // The mouse in the side gutters (or the gaps between cards) hovers whatever is at the same height in the
    // middle of the column, as if the pointer were centred: the section there, else the nearest card. Only
    // for hovering: clicks in the gutter still let go of everything, and a lock or typing wins.
    addEventListener('pointermove', (e) => {
      if (this.locked_ || this.typing() || this.settingsOpen || this.agentsOpen) return;
      const path = e.composedPath();
      if (path.some((n) => n instanceof HTMLElement && (n.tagName === 'ARTICLE' || n.tagName === 'HEADER'))) return;
      const main = this.shadowRoot?.querySelector('main');
      if (!main) return;
      const m = main.getBoundingClientRect();
      if (e.clientY < m.top || e.clientY > m.bottom) return;
      const hit = this.shadowRoot!.elementFromPoint(m.left + m.width / 2, e.clientY);
      let card = hit?.closest<HTMLElement>('article.card[id]') ?? null;
      let key: string | null = null;
      if (card) key = hit?.closest<HTMLElement>('[data-sec]')?.dataset.sec ?? null;
      else { // a gap: the nearer card, whole
        let best = Infinity;
        for (const c of main.querySelectorAll<HTMLElement>(':scope > article.card[id]')) {
          const r = c.getBoundingClientRect();
          const d = e.clientY < r.top ? r.top - e.clientY : e.clientY > r.bottom ? e.clientY - r.bottom : 0;
          if (d < best) { best = d; card = c; }
        }
      }
      const id = card ? card.id.slice(5) : null;
      if (id === this.hovered && (key ?? null) === (this.section?.card === id ? this.section.key : null)) return;
      this.hovered = id;
      this.section = id && key ? { card: id, key } : null;
      this.refocus();
      if (card && this.selected === id) setTeeth(card, this.focusPart(card));
    }, { passive: true });
    // ⌥B: the bug button, from anywhere (the moment you see something wrong). Only while the button is there.
    addEventListener('keydown', (e) => {
      if (!e.altKey || e.metaKey || e.ctrlKey || e.code !== 'KeyB' || !this.bugAgent) return;
      e.preventDefault();
      void this.reportBug();
    });
    // ⌥F (Option-F; Alt-F elsewhere): the collapse/expand-all button, from anywhere, even while typing or
    // with a card locked, so folding can be tried against the scroll lock.
    addEventListener('keydown', (e) => {
      if (!e.altKey || e.metaKey || e.ctrlKey || e.code !== 'KeyF') return;
      e.preventDefault();
      const shown = this.shownCards;
      this.setCollapsed(shown, !(shown.length > 0 && shown.every((c) => this.collapsed.has(c.id))));
    });
  }

  connectedCallback() {
    super.connectedCallback();
    board = this;
    liveFeed.start((data) => {
      const before = this.state?.agents;
      this.state = JSON.parse(data);
      // A wake that just failed (an automatic one too: the user wrote to an asleep agent): say so.
      for (const a of Object.values(this.state.agents ?? {})) if (a.wakeError && before && before[a.key]?.wakeError !== a.wakeError) toast(`Couldn't wake ${a.name}: ${a.wakeError}`, 8000);
      rec('state', { cards: this.state.cards.map((c) => `${c.id}${c.waiting ? '*' : ''}`).join(' ') });
      this.takeFocus();
    }, () => { this.locked = true; });
  }

  // Whatever changes above the selected card, it stays where it is on screen: its top, or its
  // bottom while the user is typing in it (so the reply box under their cursor never moves).
  willUpdate(changed: Map<string, unknown>) {
    rec('render', { changed: [...changed.keys()].join(','), selected: this.selected, hovered: this.hovered, section: this.section, locked: this.locked_ });
    this.catchLeavers();
    this.measureHeights();
    this.tops = new Map(this.cardEls().map((el) => [el.id, el.getBoundingClientRect().top]));
    // Until the new heights are locked in (updated), keep the page from getting shorter: measuring the new
    // layout would otherwise let the browser pull the scroll up (a card shrank under you), a jump.
    const below = this.shadowRoot?.getElementById('bottom-space');
    if (below) below.style.height = `${this.bottomSpace + document.documentElement.scrollHeight}px`;
    this.heldAtY = scrollY; // the anchor below is measured now
    if (changed.has('selected') && this.pinned && changed.get('selected') === this.pinned && this.selected !== this.pinned) this.pinned = null;
    if (changed.has('selected')) this.frozenPriority = this.state.cards.find((c) => c.id === this.selected)?.priority;
    this.takeAnchor();
  }
  // What to hold still through the coming change: the part the user is on (see focusPart; while typing,
  // the reply box's bottom), or with nothing focused, whatever is at the middle of the window.
  private takeAnchor() {
    this.heldAtY = scrollY;
    if (this.ghostHold && this.leaving.has(this.ghostHold.id)) { this.anchor = this.ghostHold; return; }
    this.ghostHold = undefined;
    const followed = this.focusAnchor();
    if (followed) { this.anchor = followed; rec('anchor', { follow: true, ...followed }); return; }
    const el = this.selected && !this.leaving.has(this.selected) ? this.shadowRoot?.getElementById(`card-${this.selected}`) : null;
    if (!el) {
      this.anchor = this.edgeAnchor() ?? this.midAnchor();
      if (this.anchor) this.anchor.at -= this.flyDy(this.anchor.id);
      rec('anchor', { mid: true, ...this.anchor });
      return;
    }
    const part = this.focusPart(el);
    const typing = part?.dataset.sec === 'reply' && !!(this.shadowRoot!.activeElement && el.contains(this.shadowRoot!.activeElement));
    const r = (part ?? el).getBoundingClientRect();
    this.anchor = { id: this.selected!, key: part?.dataset.sec, edge: typing ? 'bottom' : 'top', at: (typing ? r.bottom : r.top) - this.flyDy(this.selected!) };
    if (part) {
      const secs = [...el.querySelectorAll<HTMLElement>('[data-sec]')], i = secs.indexOf(part);
      const off = (s: HTMLElement) => ({ key: s.dataset.sec!, off: s.getBoundingClientRect().top - this.anchor!.at });
      this.anchor.near = [...secs.slice(i + 1).map(off), ...secs.slice(0, Math.max(0, i)).reverse().map(off)];
    }
    rec('anchor', { ...this.anchor, near: this.anchor.near?.length, locked: this.locked_, sticky: this.sticky });
  }

  private restored = false;
  private taking = new Set<string>();
  // The focus teeth (12px each) fill the largest whole number of teeth the card's height allows,
  // centred, so none is cut off; kept up to date as the card grows or shrinks.
  private teethFor?: Element;
  private teethWatch = new ResizeObserver((entries) => { for (const e of entries) setTeeth(e.target as HTMLElement, this.focusPart(e.target as HTMLElement)); });
  private watchTeeth() {
    const el = this.selected ? this.shadowRoot!.getElementById(`card-${this.selected}`) : null;
    if (el !== this.teethFor) {
      if (this.teethFor) this.teethWatch.unobserve(this.teethFor);
      this.teethFor = el ?? undefined;
      if (el) this.teethWatch.observe(el);
    }
    if (el) setTeeth(el, this.focusPart(el));
  }

  // The part of the focused card that holds still: the reply box while typing, else the section
  // under the mouse, else (null) the whole card.
  private section: { card: string; key: string } | null = null;
  private focusPart(card: HTMLElement): HTMLElement | null {
    // The latest click wins: a click on the body while the reply box still has the focus (it only loses it
    // after the click) locks the body, not the box.
    if (this.locked_?.card === card.id.slice(5)) {
      return this.locked_.key ? card.querySelector(`[data-sec="${CSS.escape(this.locked_.key)}"]`) : null;
    }
    if (this.typing() && card.contains(this.shadowRoot!.activeElement)) return card.querySelector('[data-sec="reply"]');
    if (this.section?.card !== card.id.slice(5)) return null;
    return card.querySelector(`[data-sec="${CSS.escape(this.section.key)}"]`);
  }
  hoverSection(cardId: string, e: PointerEvent) {
    const part = (e.target as Element).closest?.('[data-sec]') as HTMLElement | null;
    const key = part?.dataset.sec ?? null;
    if (key === (this.section?.card === cardId ? this.section.key : null)) return;
    this.section = key ? { card: cardId, key } : null;
    const card = this.shadowRoot!.getElementById(`card-${cardId}`);
    if (card && this.selected === cardId && !this.locked_) setTeeth(card, this.focusPart(card));
  }
  // Scroll by delta so what's held stays put; when it would have to move up further than the page can
  // scroll, make room above it with the spacer.
  scrollToHold(delta: number) {
    const spacer = this.shadowRoot!.getElementById('top-space');
    if (!spacer) return;
    // Holding needs the page to scroll further down than it can (the deck got shorter at the bottom, say a
    // dismissed last card closing up): borrow room below, given back once it's out of view (giveBackBelow).
    if (delta > 0) {
      const max = document.documentElement.scrollHeight - innerHeight;
      const below = this.shadowRoot!.getElementById('bottom-space');
      if (below && scrollY + delta > max) { this.bottomSpace += scrollY + delta - max; below.style.height = `${this.bottomSpace}px`; }
    }
    if (Math.abs(delta) > 0.5) rec('hold-scroll', { delta: Math.round(delta * 10) / 10, y: Math.round(scrollY), anchor: this.anchor && { ...this.anchor }, spacer: this.topSpace });
    if (delta < 0 && scrollY + delta < 0) {
      this.topSpace += -(scrollY + delta);
      spacer.style.height = `${this.topSpace}px`;
      delta = -scrollY;
    }
    if (Math.abs(delta) > 0.5) scrollBy(0, delta);
  }
  // Snoozes are the board's only other clock: redraw when one ends, or when a label on one changes
  // ("snoozed for 14m" counting down; "until tmrw 9am" at midnight). One timer, set for the soonest.
  private clock?: number;
  private setClock() {
    clearTimeout(this.clock);
    const now = Date.now();
    let next = Infinity;
    for (const c of this.state.cards) {
      if (!snoozed(c)) continue;
      const until = Date.parse(c.snooze!.until);
      next = Math.min(next, until);
      if (c.snooze!.relative) { // counting down: the label drops when the time left crosses a whole unit
        const r = (until - now) / 1000;
        const unit = r < 3600 ? 60 : r < 86400 ? 3600 : 86400;
        next = Math.min(next, now + ((r % unit) || unit) * 1000);
      }
      else { const midnight = new Date(); midnight.setHours(24, 0, 0, 0); next = Math.min(next, midnight.getTime()); }
    }
    if (next < Infinity) this.clock = window.setTimeout(() => this.requestUpdate(), Math.max(0, next - now) + 50);
  }
  // With nothing held, the view still shouldn't jump: hold whatever is at the middle of the window (the
  // section under that point, else its card). Not while the spacer above is borrowed (it is being given back).
  // With the pointer above the deck (over the headroom) hold the new-card box's top; below the deck, the
  // last card's bottom: what's next to the pointer stays where it is.
  private edgeAnchor(): typeof this.anchor {
    const y = this.pointerY;
    if (y === undefined || this.dismissedView || !this.shadowRoot) return undefined;
    const starter = this.shadowRoot.getElementById('card-starter');
    if (starter && y < starter.getBoundingClientRect().top) return { id: 'starter', edge: 'top', at: starter.getBoundingClientRect().top };
    const cards = [...this.shadowRoot.querySelectorAll<HTMLElement>('main article.card[id]:not([data-ghost])')];
    const last = cards.at(-1);
    if (last && y > last.getBoundingClientRect().bottom) return { id: last.id.slice(5), edge: 'bottom', at: last.getBoundingClientRect().bottom };
    return undefined;
  }
  private midAnchor(): typeof this.anchor {
    if (this.topSpace || !this.shadowRoot) return undefined;
    const y = innerHeight / 2;
    const main = this.shadowRoot.querySelector('main')?.getBoundingClientRect(); // the cards column's middle (the sidebar takes the left)
    let hit = this.shadowRoot.elementFromPoint(main ? main.left + main.width / 2 : innerWidth / 2, y);
    let card = hit?.closest<HTMLElement>('article.card[id]');
    if (!card) { // the middle falls in a gap or margin: the card nearest it
      let best = Infinity;
      for (const c of this.shadowRoot.querySelectorAll<HTMLElement>('main article.card[id]:not([data-ghost])')) {
        const r = c.getBoundingClientRect();
        const d = y < r.top ? r.top - y : y > r.bottom ? y - r.bottom : 0;
        if (d < best) { best = d; card = c; hit = c; }
      }
    }
    if (!card) return undefined;
    // The section there, else the card's title row (not the card's own edge: its padding changes as it folds).
    const found = hit?.closest<HTMLElement>('[data-sec]');
    const part = found && card.contains(found) ? found : card.querySelector<HTMLElement>('[data-sec="head"]');
    const at = (part ?? card).getBoundingClientRect().top;
    return { id: card.id.slice(5), key: part?.dataset.sec, edge: 'top', at };
  }

  // Hold the anchored part where it was (see willUpdate). Run after every render, and every frame while
  // card heights animate.
  private heldAtY?: number; // scrollY right after our last correction (or when the anchor was taken)
  private hold() {
    if (!this.anchor) return;
    // You scrolled since then (mid-animation): that's yours, not drift. Move the hold point with you. Only a
    // real scroll of yours counts (wheel, touch, keys): the browser also moves the page itself when it gets
    // shorter at the bottom, and that's exactly the drift to undo.
    if (this.heldAtY !== undefined && scrollY !== this.heldAtY && performance.now() - lastUserScroll < 400) this.anchor.at -= scrollY - this.heldAtY;
    const card = this.shadowRoot!.getElementById(`card-${this.anchor.id}`);
    if (!card) return;
    const sec = (key: string) => card.querySelector<HTMLElement>(`[data-sec="${CSS.escape(key)}"]`);
    // The part that was held; if it has gone (a message folded away), the nearest part still there, kept
    // where it is now (so what's beside it on screen stays put); else the card itself.
    if (this.anchor.key && !sec(this.anchor.key)) {
      const n = this.anchor.near?.find((x) => sec(x.key));
      rec('anchor-gone', { key: this.anchor.key, to: n?.key ?? 'card' });
      if (n) this.anchor = { id: this.anchor.id, key: n.key, edge: 'top', at: this.anchor.at + n.off };
    }
    const el = (this.anchor.key && sec(this.anchor.key)) || card;
    const r = el.getBoundingClientRect();
    const y = (this.anchor.frac !== undefined ? r.top + this.anchor.frac * r.height : this.anchor.edge === 'top' ? r.top : r.bottom) - this.flyDy(this.anchor.id);
    this.scrollToHold(y - this.anchor.at);
    this.heldAtY = scrollY;
  }

  // Card heights animate (200ms, our own frames rather than CSS, so the scroll lock can correct every
  // frame): a card that grows or shrinks is clipped to its old height and eased to the new one; a new
  // card grows from nothing. The held card animates too: clipping moves nothing inside it, and its reply
  // box rides the bottom edge, so a held reply box stays put while the card grows upward around it.
  // Set ANIMATE_HEIGHTS to false to switch it all off.
  private heights = new Map<string, number>(); // card id -> height before this render
  // Dismissed cards closing up (see render and closeGhosts), in their old place in the list.
  private leaving = new Map<string, { index: number; h: number; started: boolean; snoozed?: boolean }>();
  private lastShownIds: string[] = [];
  private lastSnoozedIds: string[] = [];
  private ghostHold?: { id: string; edge: 'top'; at: number; frac: number };
  private pointerY?: number;
  // When you last started a topic: the new-topic box's height, and where its reply bar's bottom was on screen.
  private startedFrom?: { h: number; at: number; replyBottom: number };
  private holdNew?: { id: string; at: number }; // the card just started: hold its reply bar there (see updated)
  // pFrom/pTo: the card's top and bottom padding, which also differs between open (12px) and folded (4px).
  private anims = new Map<HTMLElement, { from: number; to: number; start: number; done?: () => void; pFrom?: number; pTo?: number }>();
  private pads = new Map<string, number>(); // card id -> top padding before this render
  private frame = 0;
  private cardEls() { return [...this.shadowRoot?.querySelectorAll<HTMLElement>('main article.card[id]:not(#card-starter)') ?? []]; }
  private measureHeights() {
    if (!ANIMATE_HEIGHTS) return;
    this.heights = new Map(this.cardEls().map((el) => [el.id, el.getBoundingClientRect().height]));
    this.pads = new Map(this.cardEls().map((el) => [el.id, parseFloat(getComputedStyle(el).paddingTop)]));
  }
  private instant = new Set<string>(); // cards whose next height change just happens (a card Decker unfolds)
  private quietRender = false; // a view switch: everything is new on screen, nothing should grow or flash
  // Reordering: every card that jumped to a new place (a priority changed, say) glides there from where it was
  // drawn, on a curve (out to the left on the way down, to the right on the way up), behind the card you're
  // holding, which stays put. `tops` is where each card was drawn before the render; `flights` the glides.
  private tops = new Map<string, number>();
  private flights = new Map<HTMLElement, Animation>();
  // How far a card is currently drawn from its place (mid-glide): the scroll lock works on places, not drawings.
  private flyDy(id: string) {
    const el = this.shadowRoot?.getElementById(`card-${id}`);
    if (!el || !this.flights.has(el)) return 0;
    return new DOMMatrixReadOnly(getComputedStyle(el).transform).m42;
  }
  private glide(quiet: boolean) {
    if (!ANIMATE_HEIGHTS || quiet || !this.tops.size) return;
    const held = this.anchor ? `card-${this.anchor.id}` : null;
    const els = this.cardEls().filter((el) => el.id !== held && !el.dataset.ghost && this.tops.has(el.id));
    for (const el of els) this.flights.get(el)?.cancel(); // measure where each now sits
    // Where every card was and is (the held one too: cards pass it), to see who overtakes whom.
    const moves = this.cardEls().filter((el) => !el.dataset.ghost && this.tops.has(el.id))
      .map((el) => { const now = el.getBoundingClientRect().top; return { id: el.id, was: this.tops.get(el.id)!, now, dy: this.tops.get(el.id)! - now }; });
    // A card swings out to the side only if it overtakes another card on the way (the one travelling further
    // of a pair that swapped places; on a tie, the one going up). Cards just making room slide straight.
    const overtakes = (m: (typeof moves)[number]) => moves.some((o) => o !== m && (m.was < o.was) !== (m.now < o.now)
      && (Math.abs(m.dy) > Math.abs(o.dy) + 1 || (Math.abs(Math.abs(m.dy) - Math.abs(o.dy)) <= 1 && m.dy > 0)));
    for (const el of els) {
      const m = moves.find((x) => x.id === el.id)!;
      const dy = m.dy;
      if (Math.abs(dy) < 2) { this.flights.delete(el); el.style.zIndex = ''; continue; }
      const side = dy < 0 ? -1 : 1; // moving down: out to the left; up: to the right
      // How far out: half the distance travelled, up to the edge of the window on that side.
      const box = el.getBoundingClientRect(), room = Math.max(0, (side < 0 ? box.left : innerWidth - box.right) - 8);
      const reach = overtakes(m) ? Math.min(room, Math.abs(dy) * 0.5) : 0;
      const frames: Keyframe[] = [];
      for (let i = 0; i <= 20; i++) {
        const k = i / 20, e = EASE_LINEAR ? k : k < 0.5 ? 4 * k ** 3 : 1 - (-2 * k + 2) ** 3 / 2;
        frames.push({ transform: `translate(${(side * reach * Math.sin(Math.PI * e)).toFixed(1)}px, ${(dy * (1 - e)).toFixed(1)}px)` });
      }
      el.style.zIndex = '1'; // above the cards it passes, below the held one (z-index 3)
      const a = el.animate(frames, { duration: Math.max(HEIGHT_MS, 300) });
      this.flights.set(el, a);
      rec('glide', { card: el.id.slice(5), dy: Math.round(dy) });
      a.onfinish = () => { if (this.flights.get(el) === a) { this.flights.delete(el); el.style.zIndex = ''; } };
    }
  }
  private animateHeights() {
    const quiet = this.quietRender; // a view switch: cards new to the view just appear; known ones still animate
    this.quietRender = false;
    if (!ANIMATE_HEIGHTS || !this.heights.size) return; // the first render just appears
    const now = performance.now();
    for (const el of this.cardEls()) {
      if (this.instant.delete(el.id.slice(5))) { this.anims.delete(el); this.settle(el); continue; }
      if (this.anims.get(el)?.done) continue; // folding (see setCollapsed) or closing (a ghost): leave it to finish
      if (el.hasAttribute('data-ghost')) continue;
      // A brand-new card grows from nothing, except the one you just started from the new-topic box: that one
      // grows from the box's height (it's your message, moving into a card of its own).
      let before = this.heights.get(el.id);
      if (before === undefined && quiet) continue;
      if (before === undefined) {
        // A new card flashes: its background starts brighter (mixed toward its agent's colour) and eases back.
        el.style.setProperty('--flash-ms', `${HEIGHT_MS * 2.5}ms`); // 1000ms at the normal speed
        el.removeAttribute('data-flash');
        void el.offsetWidth;
        el.setAttribute('data-flash', '');
        const done = (e: AnimationEvent) => { if (e.animationName !== 'card-flash') return; el.removeAttribute('data-flash'); el.removeEventListener('animationend', done); };
        el.addEventListener('animationend', done);
        const from = this.startedFrom && performance.now() - this.startedFrom.at < 5000 ? this.startedFrom : undefined;
        if (from) { this.startedFrom = undefined; this.holdNew = { id: el.id.slice(5), at: from.replyBottom }; }
        before = from ? from.h : 0;
        // A card an agent raised (not one you started here) flies in from the left, the way dismissed ones leave.
        if (!from) {
          const r = el.getBoundingClientRect();
          el.animate([{ transform: `translateX(${-(r.right + 60)}px)` }, { transform: 'translateX(0)' }],
            { duration: FLY_MS, easing: 'cubic-bezier(.1, .55, .45, 1)' });
        }
      }
      el.style.height = '';
      el.style.paddingTop = el.style.paddingBottom = '';
      // Measure with the reply box back in the flow (while pinned it doesn't count toward the height).
      const wasPinned = el.hasAttribute('data-growing');
      el.removeAttribute('data-growing');
      const after = el.getBoundingClientRect().height;
      const running = this.anims.get(el);
      if (running && Math.abs(running.to - after) < 1) { // same target: let it run on
        el.style.height = `${before}px`;
        if (wasPinned) el.setAttribute('data-growing', '');
        if (running.pFrom !== undefined) el.style.paddingTop = el.style.paddingBottom = `${this.pads.get(el.id)}px`;
        continue;
      }
      if (Math.abs(after - before) < 1) { if (running) { this.anims.delete(el); this.settle(el); } continue; }
      const padBefore = this.pads.get(el.id);
      const padAfter = parseFloat(getComputedStyle(el).paddingTop);
      rec('anim', { card: el.id.slice(5), from: Math.round(before), to: Math.round(after) });
      this.anims.set(el, { from: before, to: after, start: now,
        ...(padBefore !== undefined && Math.abs(padBefore - padAfter) > 0.5 ? { pFrom: padBefore, pTo: padAfter } : {}) });
      if (padBefore !== undefined && Math.abs(padBefore - padAfter) > 0.5) el.style.paddingTop = el.style.paddingBottom = `${padBefore}px`;
      el.style.overflowY = 'clip'; // vertical only: the teeth sit outside the card's sides
      el.style.boxSizing = 'border-box'; // heights here are measured border to border
      // The reply box rides the card's bottom edge (CSS). An attribute, not a class: Lit rewrites the class
      // attribute whenever the card re-renders, which would drop it mid-animation.
      el.setAttribute('data-growing', '');
      el.style.height = `${before}px`;
    }
    for (const el of this.anims.keys()) if (!el.isConnected) this.anims.delete(el);
    this.clipPinned();
    if (this.anims.size && !this.frame) this.frame = requestAnimationFrame((t) => this.step(t));
  }
  // A card being dismissed flies off to the right: before the render that removes it, copy it as it looks
  // now; once the render is done, float the copy where the card was and send it off (slow start, then
  // faster and faster, as if it'll keep going). Its empty place closes up after it has gone (closeGhosts).
  private flyers = new Map<string, { clone: HTMLElement; rect: DOMRect }>();
  private catchLeavers() {
    if (!ANIMATE_HEIGHTS || !this.lastShownIds.length) return;
    const still = new Set(this.state.cards.map((c) => c.id));
    for (const id of this.lastShownIds) {
      if (still.has(id) || this.flyers.has(id) || this.leaving.has(id) || !this.state.dismissed?.some((d) => d.id === id)) continue;
      const el = this.shadowRoot?.getElementById(`card-${id}`);
      if (!el) continue;
      const clone = el.cloneNode(true) as HTMLElement;
      el.querySelectorAll('textarea').forEach((ta, i) => { const t = clone.querySelectorAll('textarea')[i]; if (t) t.value = ta.value; });
      this.flyers.set(id, { clone, rect: el.getBoundingClientRect() });
    }
  }
  private flyOff(clone: HTMLElement, rect: DOMRect) {
    clone.removeAttribute('id');
    clone.removeAttribute('data-growing');
    clone.classList.add('flyer');
    Object.assign(clone.style, { position: 'fixed', top: `${rect.top}px`, left: `${rect.left}px`, width: `${rect.width}px`,
      height: `${rect.height}px`, margin: '0', boxSizing: 'border-box', pointerEvents: 'none', zIndex: '4' });
    this.shadowRoot!.append(clone);
    const a = clone.animate([{ transform: 'translateX(0)' }, { transform: `translateX(${innerWidth - rect.left + 60}px)` }],
      { duration: FLY_MS, easing: 'cubic-bezier(.55, 0, .9, .45)' }); // ease-in: slow start, accelerating out
    a.onfinish = a.oncancel = () => clone.remove();
  }

  // A dismissed card's ghost shrinks from the card's height (plus the gap after it, which its negative top
  // margin takes back) to nothing, then goes. If the mouse was over the card, the point under it stays put
  // (the gap closes where the card was), else the usual hold applies.
  private closeGhosts() {
    for (const [id, g] of this.leaving) {
      if (g.started) continue;
      const el = this.shadowRoot?.getElementById(`card-${id}`);
      if (!el) { this.leaving.delete(id); continue; }
      g.started = true;
      // The click that dismissed it locked it (and the mouse is "on" it): let go of both, or the lock would
      // keep pointing at a card that's gone and nothing you hover afterwards would take over.
      if (this.locked_?.card === id) this.locked_ = null;
      if (this.hovered === id) this.hovered = null;
      if (this.section?.card === id) this.section = null;
      this.refocus();
      const from = g.h + 14; // main's gap is 14px
      el.style.boxSizing = 'border-box';
      el.style.overflowY = 'clip';
      el.style.height = `${from}px`;
      const r = el.getBoundingClientRect();
      // Where the gap closes: the point under the mouse, if it's over the card. Otherwise, if the hold was on
      // this very card (the middle of the screen fell in it, as it does on a phone, where a finger doesn't
      // hover; or you were typing in it, or had it locked) or there's no hold at all, the middle of the card's
      // part on screen. Holding the card's own section instead would pin the gap's top where that section
      // was: a card taller than the screen would snap its far-off top to there (a jump of its whole height).
      const inset = this.topInset(), seenTop = Math.max(r.top, inset), seenBottom = Math.min(r.bottom, innerHeight);
      const at = this.pointerY !== undefined && this.pointerY >= r.top && this.pointerY <= r.bottom && !this.typing() ? this.pointerY
        : (!this.anchor || this.anchor.id === id) && seenBottom > seenTop ? (seenTop + seenBottom) / 2 : undefined;
      if (at !== undefined) {
        this.ghostHold = { id, edge: 'top', at, frac: (at - r.top) / r.height };
        this.anchor = this.ghostHold;
        this.heldAtY = scrollY;
        rec('ghost-hold', { card: id, at: Math.round(at), frac: Math.round(this.ghostHold.frac * 1000) / 1000 });
      }
      // It flies off first (if we caught it), and its place closes once it has gone.
      const flyer = this.flyers.get(id);
      this.flyers.delete(id);
      if (flyer) this.flyOff(flyer.clone, flyer.rect);
      this.anims.set(el, { from, to: 0, start: performance.now() + (flyer ? FLY_MS : 0), done: () => { this.leaving.delete(id); this.requestUpdate(); } });
    }
    if (this.anims.size && !this.frame) this.frame = requestAnimationFrame((t) => this.step(t));
  }
  // Text rewritten in place flashes where it changed (see flash.ts): a card's title, its body, a message. Only
  // once it's on screen: the text last drawn for each is kept here (the source: markdown, for body and
  // messages), so a folded card's new body flashes when you unfold it, and a focused card's update when it
  // lands. Not on the first render (a reload), a view switch, or a message just added (that's new, not changed).
  private seenText = new Map<string, string>(); // `${card}|title`, `${card}|body`, `${card}|m:${msg}` -> text
  private flashTexts(quiet: boolean) {
    const all = new Map([...this.state.cards, ...(this.state.dismissed ?? [])].map((c) => [c.id, c]));
    for (const el of this.cardEls()) {
      const c = !el.dataset.ghost && all.get(el.id.slice(5));
      if (!c) continue;
      const parts: [string, Element | null, string, boolean][] = [[`${c.id}|title`, el.querySelector(':scope > .head .title-text'), c.title ?? '', false]];
      if (!this.collapsed.has(c.id)) parts.push([`${c.id}|body`, el.querySelector(':scope > .body'), c.body ?? '', true]);
      const msgs = new Map([...c.history, ...c.thread].map((m) => [m.id, m.text]));
      for (const li of el.querySelectorAll<HTMLElement>('li[data-sec^="m:"]')) {
        const id = li.dataset.sec!.slice(2);
        if (msgs.has(id)) parts.push([`${c.id}|m:${id}`, li, msgs.get(id)!, true]);
      }
      for (const [key, node, text, md] of parts) {
        const was = this.seenText.get(key);
        this.seenText.set(key, text);
        if (was === undefined || was === text || quiet || !node) continue;
        const lit = flashChange(node, md ? htmlText(markdownHtml(was)) : was);
        rec('flash', { card: c.id, sec: key.slice(c.id.length + 1), ...(lit ?? { runs: 0 }) });
      }
    }
    for (const key of this.seenText.keys()) if (!all.has(key.slice(0, key.indexOf('|')))) this.seenText.delete(key);
  }
  private settle(el: HTMLElement) {
    el.style.height = ''; el.style.overflowY = ''; el.style.boxSizing = ''; el.style.paddingTop = el.style.paddingBottom = '';
    el.removeAttribute('data-growing');
  }
  private step(t: number) {
    this.frame = 0;
    for (const [el, a] of this.anims) {
      // (a frame's timestamp can be a little before the moment the animation was set up: clamp at 0)
      const k = Math.min(1, Math.max(0, (t - a.start) / HEIGHT_MS));
      const e = EASE_LINEAR ? k : k < 0.5 ? 4 * k ** 3 : 1 - (-2 * k + 2) ** 3 / 2; // cubic ease-in-out
      if (k >= 1) {
        this.anims.delete(el);
        if (a.done) { el.style.height = `${a.to}px`; if (a.pTo !== undefined) el.style.paddingTop = el.style.paddingBottom = `${a.pTo}px`; a.done(); }
        else this.settle(el);
      }
      else {
        el.style.height = `${a.from + (a.to - a.from) * e}px`;
        if (a.pFrom !== undefined) el.style.paddingTop = el.style.paddingBottom = `${a.pFrom + (a.pTo! - a.pFrom) * e}px`;
      }
    }
    this.hold();
    this.stripeHeights(); // the title row moves within the card as padding eases
    this.clipPinned();
    if (this.anims.size) this.frame = requestAnimationFrame((t2) => this.step(t2));
    else this.keepInSight();
  }
  // Where the window's visible part starts: below the phone's sticky top bar (when it's shown), else 0.
  private topInset() {
    if (desktop()) return 0;
    const bar = this.shadowRoot?.querySelector<HTMLElement>('header.bar');
    if (!bar || getComputedStyle(bar).display === 'none') return 0;
    return Math.max(0, Math.min(innerHeight, bar.getBoundingClientRect().bottom));
  }
  // Never leave you in an empty stretch of page: when the cards have moved away from the window (a card
  // shrank, and you were holding a spot below it), scroll so at least a tenth of the window shows them,
  // counting from below the phone's top bar (a tenth of the window can sit entirely under the bar).
  private keepInSight() {
    const main = this.shadowRoot?.querySelector('main');
    if (!main || this.anims.size) return;
    const content = [...main.children].filter((el) => !['top-space', 'bottom-space'].includes(el.id) && !el.classList.contains('headroom'));
    if (!content.length) return;
    const top = content[0]!.getBoundingClientRect().top, bottom = content.at(-1)!.getBoundingClientRect().bottom;
    const inset = this.topInset(), margin = (innerHeight - inset) * 0.1;
    const by = bottom < inset + margin ? bottom - (inset + margin) : top > innerHeight - margin ? top - (innerHeight - margin) : 0;
    if (Math.abs(by) < 1) return;
    rec('keep-in-sight', { by: Math.round(by), y: Math.round(scrollY) });
    scrollBy({ top: by, behavior: 'smooth' });
  }

  // A card's top wins over its bottom: while a short, animating card has its reply box pinned to its bottom
  // edge, the box never covers the title row; whatever part of it would is cut away.
  private clipPinned() {
    for (const el of this.cardEls()) {
      const form = el.querySelector<HTMLElement>(':scope > form.reply');
      if (!form) continue;
      if (!el.hasAttribute('data-growing')) { if (form.style.clipPath) form.style.clipPath = ''; continue; }
      const head = el.querySelector<HTMLElement>(':scope > .head');
      const over = head ? head.getBoundingClientRect().bottom - form.getBoundingClientRect().top : 0;
      form.style.clipPath = over > 0 ? `inset(${over.toFixed(1)}px 0 0 0)` : '';
    }
  }
  private stripeHeights() {
    for (const el of this.cardEls()) {
      if (!el.classList.contains('proposed')) continue;
      const head = el.querySelector('.head');
      if (head) el.style.setProperty('--stripe-h', `${head.getBoundingClientRect().bottom - el.getBoundingClientRect().top + 6}px`);
    }
  }
  updated() {
    this.shadowRoot!.querySelectorAll('.peek [id]').forEach((el) => el.removeAttribute('id')); // see peekPage
    const quiet = this.quietRender;
    // A box re-created with a draft in it (a card unfolded) gets its full height back.
    this.shadowRoot!.querySelectorAll('textarea').forEach((ta) => { if (ta.value && ta.scrollHeight > ta.clientHeight + 2) fit(ta); });
    this.stripeHeights();
    this.setClock();
    this.watchTeeth();
    this.animateHeights();
    this.closeGhosts();
    this.flashTexts(quiet);
    // The card you just started appeared: from this very frame, its reply bar takes the new-topic box's
    // reply bar's place (and stays held there), so it never jumps, however soon the server answered.
    if (this.holdNew) {
      const { id, at } = this.holdNew;
      this.holdNew = undefined;
      this.locked_ = { card: id, key: 'reply' };
      this.anchor = { id, key: 'reply', edge: 'bottom', at };
      this.heldAtY = scrollY;
    }
    const spacer = this.shadowRoot!.getElementById('top-space');
    if (this.anchor && spacer) {
      this.hold();
    } else if (!this.selected && this.topSpace && spacer) {
      // Nothing to hold still any more: give the borrowed room back.
      const give = this.topSpace;
      this.topSpace = 0;
      spacer.style.height = '0px';
      scrollBy(0, -give);
    }
    // The heights are locked and the hold is done: drop the padding added in willUpdate.
    const below = this.shadowRoot!.getElementById('bottom-space');
    if (below) below.style.height = `${this.bottomSpace}px`;
    this.giveBackBelow();
    if (this.pendingFollow) { const { id, reply } = this.pendingFollow; this.pendingFollow = undefined; this.followJump(id, reply); }
    this.focusUpdated();
    this.keepInSight();
    this.glide(quiet);
    // Everything but the selected card takes the agent's proposals as they come.
    for (const c of this.state.cards) {
      if (c.id === this.selected || this.taking.has(c.id)) continue;
      const kinds = [c.pendingEdit && 'takeEdit', c.proposedPriority !== null && c.proposedPriority !== undefined && 'takePriority'].filter(Boolean) as string[];
      if (!kinds.length) continue;
      this.taking.add(c.id);
      void Promise.all(kinds.map((k) => post(`/api/user/${k}/${c.id}`))).finally(() => this.taking.delete(c.id));
    }
    if (!this.restored && this.state.cards.length) {
      this.restored = true;
      afterReload(this.shadowRoot!);
      if (new URLSearchParams(location.search).get('selftest') === 'anim') setTimeout(() => void runAnimSelfTest(this as never, HEIGHT_MS), 500);
    }
  }

  render() {
    // Highest priority first, newest first among equals. The selected card keeps the priority it had
    // when it was selected, so it doesn't jump; the rest reorder freely around it.
    // A topic the user just started sits on top until their focus first leaves it.
    const prio = (c: Card) => (c.id === this.pinned ? -Infinity : c.id === this.selected ? this.frozenPriority ?? c.priority : c.priority);
    const shown = this.state.cards
      .filter((c) => !this.onlyAgent || c.agent === this.onlyAgent || c.id === this.selected)
      .filter((c) => !this.projectFilter || this.cardProject(c) === this.projectFilter || c.id === this.selected)
      .sort((a, b) => prio(a) - prio(b) || (b.created ?? '').localeCompare(a.created ?? ''));
    shown.forEach(feed);
    this.shownCards = shown;
    // Cards that just left (dismissed) stay a moment as empty "ghosts" in their old place, closing up.
    // (Positions are kept per section, the main list and Snoozed, so a snoozed card's ghost closes up in
    // the Snoozed section where it was.)
    const nowIds = new Set(shown.map((c) => c.id));
    for (const [i, id] of this.lastShownIds.entries()) {
      if (!nowIds.has(id) && !this.leaving.has(id) && this.state.dismissed?.some((d) => d.id === id) && ANIMATE_HEIGHTS) {
        const inSnoozed = this.lastSnoozedIds.includes(id);
        const index = inSnoozed ? this.lastSnoozedIds.indexOf(id) : this.lastShownIds.filter((x) => !this.lastSnoozedIds.includes(x)).indexOf(id);
        this.leaving.set(id, { index, h: this.heights.get(`card-${id}`) ?? 0, started: false, snoozed: inSnoozed });
      }
    }
    this.lastShownIds = shown.map((c) => c.id);
    this.lastSnoozedIds = shown.filter(snoozed).map((c) => c.id);
    const listed: (Card | { ghost: string })[] = shown.filter((c) => !snoozed(c));
    const listedSnoozed: (Card | { ghost: string })[] = shown.filter(snoozed);
    for (const [id, g] of [...this.leaving].sort((a, b) => a[1].index - b[1].index)) {
      const into = g.snoozed ? listedSnoozed : listed;
      into.splice(Math.min(g.index, into.length), 0, { ghost: id });
    }
    // A ghost is born at its card's full height (plus the gap its negative margin takes back), so the page
    // never sees it at nothing: at the bottom of the page, even one frame shorter makes the browser scroll up.
    // Keyed: a card keeps its element when the order changes (so it can glide to its new place, see glide).
    const key = (c: Card | { ghost: string }) => ('ghost' in c ? `ghost:${c.ghost}` : c.id);
    const item = (c: Card | { ghost: string }) => ('ghost' in c
      ? html`<article class="card ghost" id="card-${c.ghost}" data-ghost
          style="height: ${(this.leaving.get(c.ghost)?.h ?? 0) + 14}px; box-sizing: border-box; overflow-y: clip"></article>`
      : this.card(c));
    // The no-key strip: in the top bar at phone width, at the top of the cards column on desktop (CSS picks).
    const lockedNote = html`<p class="locked">This browser doesn't have the board's key yet. Ask any Claude session in Card
      Mode for the board's link (or type <code>/card-mode</code> in one), and open that once: this browser remembers it.</p>`;
    const screen = !!this.settingsOpen || this.agentsOpen; // Settings or Agents in place of the cards
    return html`
      <div class="tip" id="tip" role="tooltip"></div>
      ${this.deleteModal()}
      ${this.compactModal()}
      ${this.killModal()}
      ${this.agentSettingsModal()}
      ${this.colorModal()}
      ${this.renameModal()}
      ${this.agentMenuView()}
      ${this.spawnModal()}
      ${this.addProjectModal()}
      <header class="bar ${APP ? 'app' : ''}">
        <h1 class="board-title">${this.logoButton()}<span class="title-name">${APP?.board || 'Card Mode'}</span></h1>
        ${screen ? nothing : this.dismissedView ? html`<h1 class="page-title"><span class="page-title-icon">${trashIcon}</span>Dismissed cards</h1>` : this.filterTitle()}
        <span class="spacer"></span>
        <span class="bar-buttons">${screen ? nothing : html`
          <!-- Follow left of Decker. -->
          ${this.followButton()}
          ${this.deckerButton()}
          ${(() => {
            // One button: "+" (expand all) while every card shown is folded; otherwise "−" (collapse all).
            const allFolded = shown.length > 0 && shown.every((c) => this.collapsed.has(c.id));
            const label = allFolded ? 'Expand all (⌥F)' : 'Collapse all (⌥F)';
            return html`<button class="fold-all-btn" data-tip=${label} aria-label=${label} @pointerdown=${(e: Event) => e.preventDefault()}
              @click=${() => this.setCollapsed(shown, !allFolded)}>${foldAllIcon(allFolded)}</button>`;
          })()}
          <button class="fold-all-btn ${this.dismissedView ? 'inverted' : ''}" data-tip=${this.dismissedView ? 'Back to your board' : 'Dismissed cards'}
            aria-label="Dismissed cards" @pointerdown=${(e: Event) => e.preventDefault()}
            @click=${() => this.showDismissed(!this.dismissedView)}>${trashIcon}</button>
          ${this.bugAgent ? html`<button class="fold-all-btn" data-tip="Report a bug: sends the last 3 seconds of what happened on the page to ${this.bugAgent.name} (⌥B)" aria-label="Report a bug"
            @pointerdown=${(e: Event) => e.preventDefault()} @click=${() => void this.reportBug()}><span class="msym bug">bug_report</span></button>` : nothing}
`}
        <button class="fold-all-btn gear ${this.settingsOpen ? 'inverted' : ''}" data-tip="Settings" aria-label="Settings" aria-pressed=${!!this.settingsOpen}
          @click=${() => this.toggleSettings()}><span class="msym">settings</span></button></span>
        ${this.settingsOpen ? nothing : this.sideFilters()}
        ${this.locked ? lockedNote : nothing}
      </header>
      ${this.locked ? html`<div class="main-note">${lockedNote}</div>` : nothing}
      ${this.settingsOpen ? this.settingsSheet() : this.agentsOpen ? this.agentsScreen() : html`
      <main class="page ${this.state.settings?.teeth ? '' : 'no-teeth'} ${this.undim ? 'undim' : ''} ${this.dismissedView ? 'dismissed-page' : ''}" @pointermove=${(e: PointerEvent) => this.gapMove(e)}
        @pointerleave=${(e: PointerEvent) => { if (!touch(e) && !this.locked_) { this.hovered = null; this.section = null; this.refocus(); } }}>
        <div id="top-space"></div>
        ${this.dismissedView ? html`
          ${this.dismissedHead()}
          ${this.dismissedList().length ? repeat(this.dismissedList(), (c) => c.id, (c) => this.card(c, true)) : html`<p class="view-note">Nothing dismissed yet.</p>`}` : html`
          <div class="headroom"></div>
          ${this.starter()}
          ${this.promptCards()}
          ${repeat(listed, key, item)}
          ${listedSnoozed.length ? html`<h3 class="section">Snoozed</h3>${repeat(listedSnoozed, key, item)}` : nothing}`}
        <div id="bottom-space"></div>
      </main>`}
      ${this.peek ? this.peekPage(this.peek, listed, listedSnoozed) : nothing}`;
  }
  dismissedHead() {
    return html`<h2 class="view-title">Dismissed cards</h2>
      <p class="view-note">Reply to one to bring it back to your board.</p>`;
  }
  // Mid-swipe (phone width): the page coming in, drawn as it will look (at its own scroll), beside the current
  // one. Not interactive, and its ids are stripped after each render (updated), so nothing finds its cards.
  peekPage(p: Page, listed: (Card | { ghost: string })[], listedSnoozed: (Card | { ghost: string })[]) {
    const real = (l: (Card | { ghost: string })[]) => l.filter((c): c is Card => !('ghost' in c));
    const content = p === 'agents' ? this.agentsScreen(true)
      : html`<div class="peek-main ${this.undim ? 'undim' : ''} ${p === 'dismissed' ? 'dismissed-page' : ''}">
        <div style="height: ${this.topSpace}px"></div>
        ${p === 'dismissed' ? html`${this.dismissedHead()}${this.dismissedList().map((c) => this.card(c, true))}` : html`
          <div class="headroom"></div>
          ${this.starter()}
          ${real(listed).map((c) => this.card(c))}
          ${listedSnoozed.length ? html`<h3 class="section">Snoozed</h3>${real(listedSnoozed).map((c) => this.card(c))}` : nothing}`}
      </div>`;
    return html`<div class="peek ${this.peekSide < 0 ? 'left' : ''}" inert aria-hidden="true"><div class="peek-col" style="transform: translateY(${-(this.pageY[p] ?? 0)}px)">
      <div class="peek-bar-room"></div>${content}</div></div>`;
  }

  // ---------- Decker's focus ----------
  // The card Decker is talking about (state.deckerFocus), in this page's clock: `since` when it became the focus
  // (the lines close in from then), `until` when they go (FOCUS_MS after its latest mention). Worked out from the
  // server's ages, so every device agrees whatever its clock says, and a reload picks up where the lines are.
  private focus: { card: string; since: number; until: number } | null = null;
  private focusAt?: string; // the latest mention seen: a newer one is a new mention (Follow jumps)
  private hadState = false; // the first state (a load) is no mention: what was said before isn't followed
  private focusAnimated?: string; // `${card}@${since}`: its lines have closed in (or were already in)
  private focusClock?: number;
  private takeFocus() {
    const f = this.state.deckerFocus, now = Date.now();
    if (!f) this.focus = null;
    else {
      const since = now - f.sinceAge;
      // The same stretch on the same card keeps its start (each state's ages differ by the trip's few ms).
      const same = this.focus?.card === f.card && Math.abs(this.focus.since - since) < 2000;
      this.focus = { card: f.card, since: same ? this.focus!.since : since, until: now - f.age + FOCUS_MS };
    }
    const mention = f && this.hadState && f.at !== this.focusAt;
    this.focusAt = f?.at;
    this.hadState = true;
    if (!mention) return;
    // A folded card Decker mentions opens, at once (no height animation), on every screen, Follow or not: kept like
    // any unfold. Not on a load: what was said before then doesn't undo a fold made since.
    if (this.collapsed.has(f.card)) { this.instant.add(f.card); this.foldNow([{ id: f.card } as Card], null, false); rec('focus-unfold', { card: f.card }); }
    // Held still from now on (focusAnchor), from this very render: if it's on screen, or Follow is about to jump to it.
    const el = this.shadowRoot?.querySelector<HTMLElement>(`main > #card-${CSS.escape(f.card)}:not([data-ghost])`);
    const r = el?.getBoundingClientRect();
    const seen = !!r && r.bottom > this.topInset() && r.top < innerHeight;
    if (seen || !this.state.settings?.followOff) this.focusHold = { id: f.card, edge: f.intent === 'reply' ? 'bottom' : 'top', since: performance.now() };
    this.follow(f.card, f.intent === 'reply');
  }
  // The lines beside the card Decker is talking about: on every device, whether or not Follow is on.
  focusLines(c: Card) {
    const f = this.focus, now = Date.now();
    if (!f || f.card !== c.id || now >= f.until + FOCUS_FADE_MS) return nothing;
    return html`<span class="focus-lines ${now >= f.until ? 'fading' : ''}" aria-hidden="true"></span>`;
  }
  // After a render: the lines close in once per stretch (not again on a repeat mention, nor when they appear
  // later than FOCUS_IN_MS after it began), and the page redraws when they're due to fade and to go.
  private focusUpdated() {
    const f = this.focus;
    clearTimeout(this.focusClock);
    if (!f) return;
    const now = Date.now();
    const next = now < f.until ? f.until : now < f.until + FOCUS_FADE_MS ? f.until + FOCUS_FADE_MS : 0;
    if (next) this.focusClock = window.setTimeout(() => this.requestUpdate(), next - now + 20);
    const key = `${f.card}@${f.since}`;
    const el = this.shadowRoot?.querySelector<HTMLElement>(`main > #card-${CSS.escape(f.card)} > .focus-lines`);
    if (!el || this.focusAnimated === key) return;
    this.focusAnimated = key;
    const age = now - f.since;
    if (age >= FOCUS_IN_MS) return;
    // From 16px outside the card, 4px thick, to the resting place in the CSS (1.5px, just outside the card).
    const out = 'calc(-1.5px - var(--bar-gap) - var(--bar-w) - 18px)'; // 18px further out than they rest (the CSS)
    el.animate([{ left: out, right: out, offset: 0 }], // the start (offset 0): it ends where the CSS rests them
      { duration: FOCUS_IN_MS, delay: -age, easing: EASE_LINEAR ? 'linear' : 'cubic-bezier(.2, .7, .3, 1)' });
    rec('focus-lines', { card: f.card, age });
  }
  // Follow (the walking-person button, one setting for every device): Decker mentioned a card, so jump to it.
  // Not while you type, nor over Settings. From the Dismissed or Agents page, back to the cards for a card that's
  // on the board (a card on the Dismissed page is followed only while you're there). A card a filter hides, or
  // one that's gone, isn't followed: the filter stays yours. A folded card was opened (takeFocus).
  private follow(id: string, reply = false) {
    if (this.state.settings?.followOff) return;
    const skip = (why: string) => rec('follow', { card: id, skipped: why });
    if (this.settingsOpen) return skip('settings');
    if (this.typing()) return skip('typing');
    if (this.swipe?.on) return skip('swiping');
    const onBoard = this.state.cards.some((c) => c.id === id);
    if (onBoard && (this.dismissedView || this.agentsOpen)) { void this.goPage('cards').then(() => this.followJump(id, reply)); return; }
    if (!onBoard && !(this.dismissedView && this.state.dismissed?.some((c) => c.id === id))) return skip('not on this page');
    this.pendingFollow = { id, reply }; // once this state is drawn (updated)
  }
  private pendingFollow?: { id: string; reply: boolean };
  // The scroll lock on the card Decker focused (on screen, or jumped to): whatever changes above it or in it, its
  // top stays put (its title row: what's added below grows downward), or for a reply its reply box's bottom (as
  // typing holds it: the message lands above and the card grows upward). It wins over what the mouse rests on, and
  // ends the moment you move the mouse, touch, scroll, click or type (lastUserInput), or when the card goes.
  private focusHold?: { id: string; edge: 'top' | 'bottom'; since: number };
  private focusAnchor(): typeof this.anchor {
    const fh = this.focusHold;
    if (!fh) return undefined;
    if (lastUserInput > fh.since || !this.state.cards.some((c) => c.id === fh.id)) { this.focusHold = undefined; rec('focus-hold', { card: fh.id, end: true }); return undefined; }
    if (this.locked_ || this.typing() || this.leaving.has(fh.id)) return undefined;
    const el = this.shadowRoot?.querySelector<HTMLElement>(`main > #card-${CSS.escape(fh.id)}:not([data-ghost])`);
    if (!el) return undefined;
    const part = el.querySelector<HTMLElement>(`[data-sec="${fh.edge === 'bottom' ? 'reply' : 'head'}"]`);
    const r = (part ?? el).getBoundingClientRect();
    return { id: fh.id, key: part?.dataset.sec, edge: fh.edge, at: (fh.edge === 'bottom' ? r.bottom : r.top) - this.flyDy(fh.id) };
  }
  // Instantly (no smooth scroll): the card centred in what you can see (below the phone's top bar), or its top at
  // the top when it's taller than that. A card mid-animation counts at the height it's going to. Then the hold
  // starts over from there, so animations under way keep this card still rather than pulling the page back.
  // For a reply (Decker is about to send one), a tall card goes the other way: its bottom (the reply box) at the
  // bottom of what you can see. Either way the card is held there (focusHold) until you move.
  private followJump(id: string, reply = false) {
    const el = this.shadowRoot?.querySelector<HTMLElement>(`main > #card-${CSS.escape(id)}:not([data-ghost])`);
    if (!el) { rec('follow', { card: id, skipped: 'not shown' }); return; }
    const inset = this.topInset(), room = innerHeight - inset, r = el.getBoundingClientRect();
    const h = this.anims.get(el)?.to ?? r.height;
    const top = h <= room ? inset + (room - h) / 2 : reply ? innerHeight - 8 - h : inset; // where the card's top goes
    const from = scrollY, y = Math.max(0, scrollY + r.top - top);
    scrollTo({ top: y, behavior: 'instant' });
    // Everything moved on screen by the jump, not by the change being drawn: nothing glides for it (glide compares).
    for (const [k, v] of this.tops) this.tops.set(k, v - (scrollY - from));
    this.focusHold = { id, edge: reply ? 'bottom' : 'top', since: performance.now() };
    this.anchor = this.focusAnchor();
    this.heldAtY = scrollY;
    rec('follow', { card: id, reply, from: Math.round(from), y: Math.round(scrollY), h: Math.round(h), tall: h > room });
  }
  // Phone width: the logo at the bar's top left is the Agents button, drawn inverted (a silhouette) while Agents is
  // open; tinted magenta while an agent waits on a prompt in its terminal. Desktop: just the logo (the sidebar is
  // Agents; CSS makes it inert there).
  logoButton() {
    const open = this.agentsOpen && !this.settingsOpen, asking = this.anyAsking();
    const tip = open ? 'Back to your cards' : asking ? 'Agents (one is waiting for you to approve something in its terminal)' : 'Agents';
    return html`<button class="logo-btn agents-btn ${open ? 'inverted' : ''} ${asking ? 'asking' : ''}" data-tip=${tip} aria-label=${tip} aria-pressed=${open}
      @pointerdown=${(e: Event) => e.preventDefault()} @click=${() => void this.toggleAgents()}><img class="logo" src="/favicon.svg" alt=""><span class="logo-solid"></span></button>`;
  }
  // What Decker is doing (DECKER_STATES), from the server; muted and away also follow the older fields.
  deckerNow(): DeckerState {
    if (DECKER_STATE_TEST) {
      const [state, held] = DECKER_STATE_TEST.split(':'), c = this.state.cards[0];
      return { state: state as DeckerStateName, held: Number(held) || 0, ...(c ? { card: c.id, ...(c.agent ? { agent: c.agent } : {}) } : {}),
        ...(state === 'away' ? { detail: "Voice Operator's speaker is off" } : {}) };
    }
    if (this.state.settings?.deckerMuted) return { state: 'muted' };
    const d = this.state.deckerState;
    if (d) return d;
    return this.state.deckerAway ? { state: 'away', detail: this.state.deckerAway } : { state: 'idle' };
  }
  // Decker's state in a sentence: "Decker: waiting for your answer on Wren's card "Rename agents"; 2 news held".
  deckerTip(d: DeckerState) {
    const look = deckerLook(d), held = d.held ?? 0;
    const c = d.card ? this.state.cards.find((x) => x.id === d.card) : undefined;
    const who = d.agent ? this.state.agents?.[d.agent]?.name ?? d.agent : undefined;
    const on = d.card ? ` on ${who ? `${who}'s card` : 'a card'} "${c?.title || d.card}"` : '';
    const click = ` Click to ${d.state === 'muted' ? 'unmute' : 'mute'}.`;
    if (look === 'primed') return `Decker: primed, it will tell you new events as they come in.${click}`;
    if (look === 'holding') return `Decker: holding${on}${d.state === 'asking' ? ', waiting for your answer' : ''}; ${held ? `${held} new event${held === 1 ? '' : 's'} waiting` : 'new events will wait'} until it moves forward.${click}`;
    const why = d.state === 'muted' ? 'muted' : d.state === 'down' ? `it can't think (${d.detail ?? 'its model calls are failing'})` : d.state === 'away' ? `it can't be heard (${d.detail ?? 'Voice Operator is off'})` : d.state === 'stopping' ? 'it is restarting' : d.state === 'starting' ? 'it is starting' : 'it is not running';
    return `Decker can't tell you anything: ${why}${held ? `; ${held} new event${held === 1 ? '' : 's'} waiting` : ''}.${click}`;
  }
  // Decker's bullhorn: muted is slashed and inverted; otherwise drawn in its state's colour (and mark), greyed while it
  // can't be heard, with a badge counting news not told yet.
  deckerButton() {
    const d = this.deckerNow(), muted = d.state === 'muted', look = deckerLook(d);
    const held = d.held ?? 0;
    return html`<button class="fold-all-btn decker-btn ds-${look} ${muted ? 'inverted' : ''} ${look === 'cant' && !muted ? 'greyed' : ''}" aria-pressed=${muted} aria-label="Mute Decker"
      data-tip=${this.deckerTip(d)} @pointerdown=${(e: Event) => e.preventDefault()} @click=${() => this.toggleSetting('deckerMuted')}>${muted ? slashed(bullhornIcon) : bullhornIcon}${
      look === 'holding' && held ? html`<span class="ds-held">${held > 9 ? '9+' : held}</span>` : nothing}</button>`;
  }
  // Settings → Voice: every state Decker can be in, drawn as its bullhorn, so the colours can be learned.
  deckerLegend() {
    const now = deckerLook(this.deckerNow());
    return html`<ul class="ds-legend">${DECKER_LOOKS.map(([k, name, what]) => html`<li class=${k === now ? 'now' : ''}>
      <span class="fold-all-btn decker-btn ds-${k} ${k === 'cant' ? 'greyed' : ''}">${bullhornIcon}</span>
      <span><b>${name}</b>${k === now ? html` <span class="muted">(now)</span>` : nothing}: ${what}</span></li>`)}</ul>`;
  }
  // Settings → Voice → Decker transcript: an accordion, closed every time Settings opens (a reload with it open keeps
  // it, as part of the moment). TRANSCRIPT_PAGE messages at a time, the newest page first, each page oldest at top.
  // Loaded fresh when it opens; on the newest page it follows along, polling while it's showing.
  declare transcriptOpen: boolean;
  declare transcript: Transcript | null;
  private txPoll = 0;
  async loadTranscript(before: number | null, quiet = false) {
    clearTimeout(this.txPoll);
    let next: Transcript;
    try {
      const r = await fetch(`/api/user/decker/transcript?limit=${TRANSCRIPT_PAGE}${before === null ? '' : `&before=${before}`}`, { headers: { 'x-card-mode-token': TOKEN } });
      if (!r.ok) throw new Error(`the board said ${r.status}`);
      next = { before, ...(await r.json()) };
    } catch (e) {
      if (quiet) next = this.transcript!; // a missed poll: keep what's shown
      else next = { before, items: [], total: 0, older: false, newer: false, error: `Couldn't load the transcript (${(e as Error).message}).` };
    }
    if (!this.transcriptOpen || !this.settingsOpen) return;
    const old = this.transcript;
    if (quiet && old && next.total === old.total && !next.error) { this.schedulePoll(); return; }
    // Nothing the user is looking at moves: a message arriving drops the oldest off the top, so the first message
    // still shown keeps its place on screen.
    const keep = quiet && old ? old.items.find((m) => next.items.some((n) => n.index === m.index)) : undefined;
    const el = keep ? this.shadowRoot?.querySelector<HTMLElement>(`[data-tx="${keep.index}"]`) : null;
    const top = el?.getBoundingClientRect().top;
    this.transcript = next;
    rec('transcript', { before, total: next.total, quiet });
    if (el && top !== undefined) {
      await this.updateComplete;
      const now = this.shadowRoot?.querySelector<HTMLElement>(`[data-tx="${keep!.index}"]`);
      if (now) scrollBy(0, now.getBoundingClientRect().top - top);
    }
    this.schedulePoll();
  }
  private schedulePoll() {
    clearTimeout(this.txPoll);
    if (this.transcript?.before === null) this.txPoll = window.setTimeout(() => {
      if (this.transcriptOpen && this.settingsOpen && this.transcript?.before === null) void this.loadTranscript(null, true);
    }, 5000);
  }
  toggleTranscript(open: boolean) {
    if (open === this.transcriptOpen) return;
    this.transcriptOpen = open;
    rec('transcript', { open });
    if (open) void this.loadTranscript(null);
    else { clearTimeout(this.txPoll); this.transcript = null; }
  }
  transcriptBlock() {
    const t = this.transcript, open = this.transcriptOpen;
    const go = (before: number | null) => void this.loadTranscript(before);
    let body: unknown = nothing;
    if (open && !t) body = html`<p class="muted">Loading…</p>`;
    else if (open && t?.error) body = html`<p class="muted">${t.error}</p>`;
    else if (open && t && !t.total) body = html`<p class="muted">Nothing said yet.</p>`;
    else if (open && t) {
      const first = t.items[0]?.index ?? 0, end = first + t.items.length;
      const pages = Math.max(1, Math.ceil(t.total / TRANSCRIPT_PAGE)), page = Math.ceil((t.total - end) / TRANSCRIPT_PAGE) + 1;
      body = html`<div class="tx-nav">
          <button class="quiet-pill" ?disabled=${!t.older} data-tip="Earlier messages" @click=${() => go(first)}>Older</button>
          <span class="muted" data-tip=${`Messages ${first + 1}–${end} of ${t.total}`}>Page ${page} of ${pages}</span>
          <button class="quiet-pill" ?disabled=${!t.newer} data-tip="Later messages" @click=${() => go(end + TRANSCRIPT_PAGE)}>Newer</button>
          <button class="quiet-pill" ?disabled=${!t.newer} data-tip="The most recent messages" @click=${() => go(null)}>Latest</button>
        </div>
        <ol class="tx-list">${t.items.map((m) => html`<li data-tx=${m.index} class="tx-${m.role === 'user' ? 'you' : m.role === 'decker' ? 'decker' : 'other'}">
          <div class="tx-head"><b>${m.role === 'user' ? 'You' : m.role === 'decker' ? 'Decker' : m.role || 'Unknown'}</b>${m.at ? html`
            <span class="tx-when" data-tip=${new Date(m.at).toLocaleString()}>${txTime(m.at)}</span>` : nothing}</div>
          <div class="tx-text">${txText(m)}</div></li>`)}</ol>`;
    }
    return html`<div class="tx ${open ? 'open' : ''}">
      <button class="tx-summary" aria-expanded=${open} @click=${() => this.toggleTranscript(!open)}>
        <span class="msym tx-chev">chevron_right</span>Decker transcript</button>
      ${body}</div>`;
  }
  // Follow Decker (the walking person): on unless turned off (slashed, inverted); greyed out with Decker's button.
  followButton() {
    const off = !!this.state.settings?.followOff, muted = !!this.state.settings?.deckerMuted, away = muted ? null : this.state.deckerAway ?? null;
    const why = muted ? 'Decker is muted' : away ? `Decker can't be heard: ${away}` : '';
    const tip = off ? `Not following Decker${why ? ` (${why})` : ''}: click to jump to the card it's talking about`
      : `Following Decker: every screen jumps to the card it's talking about${why ? `, but ${why}` : ''} (click to stop)`;
    const walk = html`<span class="msym walk">directions_walk</span>`;
    return html`<button class="fold-all-btn ${off ? 'inverted' : ''} ${why ? 'greyed' : ''}" aria-pressed=${off} aria-label="Don't follow Decker" data-tip=${tip}
      @pointerdown=${(e: Event) => e.preventDefault()} @click=${() => this.toggleSetting('followOff')}>${off ? slashed(walk) : walk}</button>`;
  }
  // The bar's Decker and Follow buttons: flip the board-wide setting.
  private toggleSetting(key: 'followOff' | 'deckerMuted') {
    const on = !this.state.settings?.[key];
    rec(`${key}-toggle`, { on });
    // At once; the server confirms. Unmuted, Decker isn't heard until it says so (else Follow flashes bright first).
    this.state = { ...this.state, settings: { cardIcons: false, ...this.state.settings, [key]: on },
      ...(key === 'deckerMuted' ? { deckerState: { state: on ? 'muted' : 'starting' } as DeckerState } : {}),
      ...(key === 'deckerMuted' && !on ? { deckerAway: "it's starting" } : {}) };
    void post('/api/settings', { key, value: on }).catch(() => {});
  }

  card(c: Card, gone = false) {
    const proposing = !gone && !!c.dismissProposal;
    // One reserved corner, in order of what matters most: Dismiss, Update, Summarize.
    // The corner: Dismiss or Update (whichever applies, Dismiss first), and Summarize beside it
    // whenever there's a thread to fold.
    // Dismiss: in the title row (right of Summarize) and on the ready banner at the bottom.
    const primary = gone ? nothing : proposing
      ? html`<button class="corner" @click=${() => post(`/api/user/dismiss/${c.id}`)}>Dismiss</button>`
      : c.pendingEdit
        ? html`<button class="corner update" data-tip="The agent has rewritten this card: take it" @click=${() => post(`/api/user/takeEdit/${c.id}`)}>Update</button>`
        : nothing;
    // Summarize whenever there's a thread to fold (even while the agent is busy with the card), but not for a
    // lone message of yours (a card you just started, waiting on the agent): nothing to fold yet.
    const foldable = c.thread.length > 1 || (c.thread.length === 1 && c.thread[0].role !== 'user');
    const summarize = !gone && foldable && !c.summarizing
      ? html`<button class="corner quiet" data-tip="Fold this thread into the card" @click=${() => post(`/api/user/summarize/${c.id}`)}>Summarize</button>`
      : nothing;
    // A card whose agent is gone can be deleted (red; asks first).
    const del = !gone && this.agentState(c.agent) === 'gone'
      ? html`<button class="corner danger" data-tip="Delete this card (its agent is gone)" @click=${() => { this.confirmDelete = c.id; }}>Delete</button>`
      : nothing;
    const corner = html`${summarize}${primary}${del}`;
    const surface = c.ask ? surfaces.get(c.ask.surfaceId) : undefined;
    return html`
      <article id="card-${c.id}" @focusin=${() => this.refocus()} @focusout=${() => setTimeout(() => this.refocus())}
        @pointerenter=${(e: PointerEvent) => { if (touch(e)) return; this.hovered = c.id; this.refocus(); }}
        @pointerleave=${(e: PointerEvent) => { if (touch(e)) return; this.hovered = this.cardNear(e); this.section = null; this.refocus(); }}
        @pointermove=${(e: PointerEvent) => { if (!touch(e)) this.hoverSection(c.id, e); }}
        @pointerdown=${(e: PointerEvent) => this.clickLock(c.id, e)}
        class="card ${this.selected === c.id ? 'selected' : ''} ${this.selected === c.id && this.sticky ? 'sticky' : ''} ${this.collapsed.has(c.id) ? 'collapsed' : ''} ${gone ? 'dismissed' : ''} ${proposing ? 'proposed' : ''} ${!gone && yourTurn(c) ? 'turn' : ''} ${c.working || c.waiting ? 'busy' : ''} ${c.summarizing ? 'summarizing' : ''}" data-kind=${c.kind} style=${themeStyle(this.state.agents?.[c.agent ?? ''])}>
        ${this.stamp(c, gone)}
        ${this.focusLines(c)}
        ${snoozed(c) ? html`<div class="snooze-bar" data-tip=${new Date(c.snooze!.until).toLocaleString()}>${snoozeLabel(c.snooze!)}</div>` : nothing}
        <div class="head" data-sec="head">
          <h2><span class="title-hit" @click=${(e: MouseEvent) => this.titleClick(c.id, e)}><span class="badges">${this.prioBadge(c)}${this.filtered() ? nothing : this.projectBadge(c)}${this.onlyAgent ? this.agentWarn(c.agent) : this.agentBadge(c.agent)}${(c.working || c.waiting || c.summarizing) && !gone
            ? html`<span class="working-spin" data-tip=${c.waiting ? (c.summarizing ? 'Summarizing' : 'Waiting for the agent') : c.working ? `Working: ${c.working}` : 'Waiting for the agent'}>${refreshIcon}</span>` : nothing}</span><span class="title-text ${!c.title || c.title.length <= 18 ? 'short' : ''}">${c.title || html`<span class="untitled">Choosing a title…</span>`}</span></span></h2>
          <span class="slot">${corner}</span>
        </div>
        ${this.collapsed.has(c.id) ? nothing : this.cardBody(c, gone, proposing, surface)}
      </article>`;
  }

  // The ready-to-dismiss banner, with its Dismiss button: at the bottom of the card, just above the reply box.
  readyBanner(c: Card, where: 'bottom') {
    return html`<div class="ready ${where}" data-sec="ready"><button class="corner ready-dismiss"
      @click=${() => post(`/api/user/dismiss/${c.id}`)}>Dismiss</button><span class="ready-tag">✓ Ready to dismiss</span>${
      c.dismissProposal!.reason ? html`<span class="ready-why">${c.dismissProposal!.reason}</span>` : nothing}</div>`;
  }
  cardBody(c: Card, gone: boolean, proposing: boolean, surface: unknown) {
    return html`
        ${c.body ? html`<div class="body md" data-sec="body">${mdText(c.body, c.created)}</div>` : nothing}
        ${c.bodyUi && surfaces.get(c.bodyUi.surfaceId) ? html`<div class="body-ui" data-sec="body-ui"><a2ui-surface .surface=${surfaces.get(c.bodyUi.surfaceId)}></a2ui-surface></div>` : nothing}
        ${this.history(c)}
        ${this.thread(c.thread)}
        ${c.ask && !c.ask.answered && surface ? html`<div class="ask" data-sec="ask"><a2ui-surface .surface=${surface}></a2ui-surface></div>` : nothing}
        ${c.waiting || c.working ? html`<p class="waiting" data-sec="waiting"><span class="working-spin small">${refreshIcon}</span>${
          // what the user is waiting for: an unanswered ask (a summary, a message) first, else the agent's work. A summary
          // already given while the agent works is kept current by its replies: that's not something to wait for.
          c.waiting ? (c.summarizing ? 'Summarizing…' : 'Waiting for the agent…') : `Working: ${c.working}`}</p>` : nothing}
        ${proposing ? this.readyBanner(c, 'bottom') : nothing}
        ${c.needs && !gone && !proposing ? html`<div class="needs" data-sec="needs"><span class="needs-tag">Needs you</span><span class="needs-ask">${c.needs}</span></div>` : nothing}
        ${this.composer(c, gone)}`;
  }

  // The last few dismissed cards, collapsed at the bottom; replying to one revives it.
  // Starting a card needs an agent that's still there.
  startBlock(): string | null {
    const to = this.onlyAgent ?? this.starterAgent;
    if (!to) return 'Pick an agent first';
    return this.agentState(to) === 'gone' ? 'That agent is disconnected' : null;
  }
  canStart() { return this.startBlock() === null; }
  // Sending with no agent picked: flash the agent picker, so you see why nothing happened.
  flashPicker() {
    const pick = this.shadowRoot?.querySelector<HTMLElement>('#card-starter .pick');
    rec('flash-picker');
    if (pick) flash(pick, true);
  }
  // The delete confirmation (a modal over the board).
  declare confirmDelete: string | null;
  declare undim: boolean; // Settings → Outline busy cards (this browser): busy cards get a dashed outline instead of being dimmed
  declare qrShown: boolean; // the phone QR code in Settings is showing (hidden until asked for)
  deleteModal() {
    const id = this.confirmDelete;
    if (!id) return nothing;
    const c = this.state.cards.find((x) => x.id === id);
    const close = () => { this.confirmDelete = null; };
    return html`<div class="modal-back" @click=${close}>
      <div class="modal" role="dialog" aria-modal="true" @click=${(e: Event) => e.stopPropagation()}>
        <h3>Delete this card?</h3>
        <p>"${c?.title || 'Untitled'}" belongs to ${this.state.agents?.[c?.agent ?? '']?.name ?? 'an agent'} that's disconnected. Deleting it removes it and its thread for good; this can't be undone.</p>
        <div class="modal-buttons">
          <button class="quiet-pill" @click=${close}>Cancel</button>
          <button class="danger-btn" @click=${async () => { close(); await post(`/api/user/deleteCard/${id}`); }}>Delete card</button>
        </div>
      </div></div>`;
  }
  // Compacting an agent's session (like typing /compact there), from the compact button on its filter chip.
  // The board queues it; the session's hooks module takes it between turns. While it waits you can call it off.
  declare confirmCompact: string | null;
  private compactShown?: Agent['compact']; // the phase the open compact dialog last showed
  compactModal() {
    const a = this.state.agents?.[this.confirmCompact ?? ''];
    const close = () => { this.confirmCompact = null; };
    // Left open through the compaction: once it ends, the dialog goes (rather than offering another).
    const was = this.compactShown;
    this.compactShown = a?.compact;
    if (!a || (was === 'compacting' && !a.compact)) { if (this.confirmCompact) queueMicrotask(close); this.compactShown = undefined; return nothing; }
    if (a.compact === 'compacting') return html`<div class="modal-back" @click=${close}>
      <div class="modal" role="dialog" aria-modal="true" @click=${(e: Event) => e.stopPropagation()}>
        <h3>Compacting ${a.name}'s context…</h3>
        <p>Its session is compacting now (this can't be called off); the new size shows on its chip when it's done.</p>
        <div class="modal-buttons"><button class="quiet-pill" @click=${close}>Close</button></div>
      </div></div>`;
    const ask = async (body: object) => { close(); rec('compact', { agent: a.key, ...body }); await post(`/api/user/compact/${a.key}`, body); };
    const size = a.context === undefined ? '' : ` (now ${Math.round(a.context / 1000)}k tokens)`;
    return html`<div class="modal-back" @click=${close}>
      <div class="modal" role="dialog" aria-modal="true" @click=${(e: Event) => e.stopPropagation()}>
        <h3>Compact ${a.name}'s context?</h3>
        ${a.compact === 'queued'
          ? html`<p>Already asked: waiting for ${a.name}'s session to pick it up, which it does between turns.</p>
            <div class="modal-buttons">
              <button class="quiet-pill" @click=${close}>Keep waiting</button>
              <button class="quiet-pill" @click=${() => void ask({ cancel: true })}>Don't compact</button>
            </div>`
          : html`<p>Like typing /compact in its session: the conversation so far is replaced by a summary, freeing room${size}. It happens between turns; ${a.name} carries on afterwards.</p>
            <div class="modal-buttons">
              <button class="quiet-pill" @click=${close}>Cancel</button>
              <button class="modal-go" @click=${() => void ask({})}>Compact</button>
            </div>`}
      </div></div>`;
  }
  // An agent row's ⋯ menu (the filter list): compact, fork, copy the terminal command (desktop), kill (only agents the
  // board started). Fixed, beside the button, above it when there's no room below; a click outside, Escape, scrolling
  // or picking an item closes it.
  // A project's ⋯ (its row in the filter list) opens the same kind of menu: `project` is then its name, in `key`.
  // `merged`: the row is a one-line project (one agent, or none), so the menu also holds the project's items (New agent
  // in it, its colour), after a divider.
  declare agentMenu: { key: string; project?: boolean; merged?: boolean; right: number; top?: number; bottom?: number } | null;
  toggleAgentMenu(key: string, btn: HTMLElement, project = false, merged = false) {
    if (this.agentMenu?.key === key && !!this.agentMenu.project === project) { this.agentMenu = null; return; }
    const r = btn.getBoundingClientRect();
    const below = r.bottom + (merged && !project ? 340 : 190) < innerHeight;
    this.agentMenu = { key, ...(project ? { project } : {}), ...(merged ? { merged } : {}), right: Math.max(8, innerWidth - r.right), ...(below ? { top: r.bottom + 4 } : { bottom: innerHeight - r.top + 4 }) };
    rec('agent-menu', project ? { project: key } : { agent: key });
  }
  agentMenuView() {
    const m = this.agentMenu;
    const close = () => { this.agentMenu = null; };
    const place = m ? `right:${m.right}px;${m.top !== undefined ? `top:${m.top}px` : `bottom:${m.bottom}px`}` : '';
    type Item = { icon: string; label: string; why?: string | null; sw?: [string | undefined]; act: () => void };
    const list = (label: string, items: Item[], who: Record<string, string>) => html`<ul class="agent-menu" role="menu" aria-label=${label} style=${place}>
      ${items.map((it) => it.icon === '-' ? html`<li class="sep" role="separator"></li>` : html`<li role="menuitem" aria-disabled=${!!it.why} class=${it.why ? 'off' : ''} data-tip=${it.why ?? nothing}
        @click=${() => { if (it.why) return; close(); rec('agent-menu', { ...who, pick: it.icon }); it.act(); }}><span class="msym">${it.icon}</span>${it.label}${it.sw ? this.swatch(it.sw[0]) : nothing}</li>`)}
    </ul>`;
    // A project's items: its colour; on a one-line project (no + of its own), starting an agent in it too.
    const projectItems = (p: string, merged: boolean): Item[] => [
      ...(merged ? [{ icon: 'add', label: `New agent in ${p}`, act: () => void this.quickSpawn(p),
        why: !this.state.projects?.[p]?.dir ? `${p} has no directory yet, so the board can't start an agent there` : this.quickSpawning.includes(p) ? 'Starting one…' : null }] : []),
      { icon: 'palette', label: merged ? 'Project colour…' : 'Colour…', sw: [this.state.projects?.[p]?.color], act: () => { this.colorFor = { project: p }; } },
    ];
    if (m?.project) return list(m.key, projectItems(m.key, !!m.merged), { project: m.key });
    const a = this.state.agents?.[m?.key ?? ''];
    if (!m || !a) return nothing;
    const gone = a.status === 'disconnected', asleep = !!a.asleep;
    const forkWhy = !a.session ? `Its Claude session id isn't known`
      : !(a.cwd ?? this.state.projects?.[a.project ?? '']?.dir) ? `Its directory isn't known yet` : null;
    const items: Item[] = [
      ...(a.owned ? [asleep
        ? { icon: 'wb_sunny', label: a.waking ? 'Waking…' : 'Wake', why: a.waking ? 'Already waking' : null, act: () => void this.sleepWake(a.key, 'wake') }
        : { icon: 'bedtime', label: a.sleeping ? 'Going to sleep…' : 'Sleep now', why: a.sleeping ? 'Already going to sleep' : null, act: () => void this.sleepWake(a.key, 'sleep') }] : []),
      { icon: 'compress', label: a.compact ? 'Compacting…' : 'Compact context…', why: gone ? `${a.name} is disconnected` : asleep ? `${a.name} is asleep` : a.compact ? 'Already under way' : null,
        act: () => { this.confirmCompact = a.key; } },
      { icon: 'fork_right', label: 'Fork…', why: forkWhy, act: () => this.openSpawn(a.key) },
      { icon: 'edit', label: 'Rename…', why: null, act: () => this.openRename(a.key) },
      { icon: 'palette', label: 'Colour…', why: null, sw: [a.color], act: () => { this.colorFor = { agent: a.key }; } },
      { icon: 'tune', label: 'Settings…', why: null, act: () => { this.agentSettingsFor = a.key; } },
      ...(a.attach && desktop() ? [{ icon: 'terminal', label: 'Copy terminal command', why: asleep ? `Asleep: ${a.name} has no terminal until it wakes` : null,
        act: () => void navigator.clipboard.writeText(a.attach!).then(() => toast(`Copied: ${a.attach}`), () => toast(a.attach!)) }] : []),
      ...(a.owned ? [{ icon: 'power_settings_new', label: 'Kill…', why: null, act: () => { this.confirmKill = a.key; } }] : []),
    ];
    if (m.merged && a.project) items.push({ icon: '-', label: '', act: () => {} }, ...projectItems(a.project, true));
    return list(a.name, items, { agent: a.key });
  }
  // Sleep now / Wake (an agent's ⋯ menu, agents the board started): the board closes or resumes its session.
  async sleepWake(key: string, what: 'sleep' | 'wake') {
    rec('sleep-wake', { agent: key, what });
    const r = await post(`/api/user/${what}/${key}`, {});
    if (!r.ok) toast(String((await r.json().catch(() => ({}))).error ?? (what === 'wake' ? "Couldn't wake it" : "Couldn't put it to sleep")), 8000);
  }
  // A colour as a small dot (none: an empty ring, the page's neutral).
  swatch(color?: string) {
    const t = color ? THEMES[color] : undefined;
    return html`<span class="swatch ${t ? '' : 'none'}" style=${t ? `--sw: ${t.line}` : ''}></span>`;
  }
  // Colour… (an agent's or a project's ⋯ menu): the palette, saved on a click. An agent can also go back to its
  // project's colour (its own cleared); a project always has one.
  declare colorFor: { agent?: string; project?: string } | null;
  colorModal() {
    const f = this.colorFor;
    if (!f) return nothing;
    const close = () => { this.colorFor = null; };
    const a = f.agent ? this.state.agents?.[f.agent] : undefined;
    if (f.agent ? !a : !f.project) { queueMicrotask(close); return nothing; }
    const projectColor = (a ? this.state.projects?.[a.project ?? '']?.color : undefined);
    const current = a ? a.ownColor ?? null : this.state.projects?.[f.project!]?.color ?? null;
    const pick = async (color: string | null) => {
      close();
      rec('color', { ...f, color });
      const r = a ? await post(`/api/user/agentColor/${a.key}`, { color }) : await post(`/api/user/projectColor/${encodeURIComponent(f.project!)}`, { color });
      if (!r.ok) toast(String((await r.json().catch(() => ({}))).error ?? "Couldn't save the colour"), 8000);
    };
    const name = (c: string) => c[0].toUpperCase() + c.slice(1);
    return html`<div class="modal-back" @click=${close}>
      <div class="modal color-modal" role="dialog" aria-modal="true" aria-label=${a ? `${a.name}'s colour` : `${f.project}'s colour`} @click=${(e: Event) => e.stopPropagation()}>
        <h3>${a ? `${a.name}'s colour` : html`${this.projectMark(f.project)}${f.project}'s colour`}</h3>
        <div class="swatches" role="radiogroup">
          ${COLOR_NAMES.map((c) => html`<button class="swatch-btn ${current === c ? 'on' : ''}" role="radio" aria-checked=${current === c} aria-label=${name(c)}
            data-tip=${name(c)} style=${`--sw: ${THEMES[c].line}; --sw-bg: ${THEMES[c].bg}`} @click=${() => void pick(c)}></button>`)}
        </div>
        ${a ? html`<button class="chip project-color ${current === null ? 'on' : ''}" role="radio" aria-checked=${current === null} @click=${() => void pick(null)}>
          ${this.swatch(projectColor)}${a.project ? `${a.project}'s colour` : 'No colour (it has no project)'}</button>` : nothing}
        <p class="muted">${a ? (a.project ? `Without a colour of its own, ${a.name} wears its project's.` : `${a.name} has no project, so without a colour of its own it's grey.`)
          : `Its agents wear it, except any given a colour of their own.`}</p>
        <div class="modal-buttons"><button class="quiet-pill" @click=${close}>Close</button></div>
      </div></div>`;
  }
  // Per-agent settings (the server's AGENT_SETTINGS, every entry): rows of choice chips with their help. The same
  // rows serve an agent's Settings… (its own values) and Settings → New agents (the defaults).
  // `off(row)`: why a row can't be changed here (shown under it, its chips disabled), or null.
  agentSettingRows(rows: AgentSetting[], set: (key: string, v: AgentSettingValue) => void, off: (x: AgentSetting) => string | null = () => null) {
    return rows.map((x) => { const why = off(x); return html`<div class="row ${why ? 'muted' : ''}">${x.label}</div>
      <nav class="filter-bar setting-choice ${why ? 'disabled' : ''}" role="radiogroup" aria-label=${x.label} aria-disabled=${!!why}>${x.choices.map(([v, label, tip]) => html`<button role="radio" aria-checked=${x.value === v}
        ?disabled=${!!why} class="chip ${x.value === v ? 'on' : ''}" data-tip=${why ? nothing : tip} @click=${() => { if (why) return; x.value = v; this.requestUpdate(); set(x.key, v); }}>${label}</button>`)}</nav>
      ${why ? html`<p class="muted">${why}</p>` : x.help ? html`<p class="muted">${x.help}</p>` : nothing}`; });
  }
  // An agent's own settings (Settings… in its ⋯ menu): saved on every change.
  declare agentSettingsFor: string | null;
  agentSettingsModal() {
    const a = this.state.agents?.[this.agentSettingsFor ?? ''];
    const close = () => { this.agentSettingsFor = null; };
    if (!a) { if (this.agentSettingsFor) queueMicrotask(close); return nothing; }
    const rows = (this.state.agentSettings ?? []).map((t) => ({ ...t, value: a.settings?.[t.key] ?? t.default }));
    const set = async (key: string, value: AgentSettingValue) => {
      a.settings = { ...a.settings, [key]: value };
      rec('agent-setting', { agent: a.key, key, value });
      const r = await post(`/api/user/agentSettings/${a.key}`, { key, value });
      if (!r.ok) toast(String((await r.json().catch(() => ({}))).error ?? `Couldn't save ${a.name}'s setting`), 8000);
    };
    return html`<div class="modal-back" @click=${close}>
      <div class="modal agent-settings" role="dialog" aria-modal="true" aria-label=${`${a.name}'s settings`} @click=${(e: Event) => e.stopPropagation()}>
        <h3>${a.name}</h3>
        <div class="settings">${this.agentSettingRows(rows, (k, v) => void set(k, v),
          (x) => x.ownedOnly && !a.owned ? `Only for agents Card Mode started: ${a.name} was started elsewhere, so the board can't close and resume its session.` : null)}</div>
        <div class="modal-buttons"><button class="quiet-pill" @click=${close}>Done</button></div>
      </div></div>`;
  }
  // Renaming an agent (Rename… in its ⋯ menu): the board moves its cards and settings to the new name. The
  // agent isn't asked: it's told, and its old key keeps working for its session. This browser's filter and new-card
  // agent follow it to the new key.
  declare renameForm: RenameForm | null;
  openRename(key: string) {
    const a = this.state.agents?.[key];
    if (!a) return;
    this.renameForm = { key, name: a.name };
    rec('rename-open', { agent: key });
    void this.updateComplete.then(() => { const i = this.shadowRoot?.querySelector<HTMLInputElement>('.rename-name'); i?.focus(); i?.select(); });
  }
  renameProblem(f: RenameForm) {
    const name = f.name.trim(), key = name.toLowerCase().replace(/[^a-z0-9-]/g, '');
    if (!name) return 'Type a name';
    if (!/^[A-Za-z][A-Za-z0-9 _-]{0,29}$/.test(name)) return 'A name is letters, digits, spaces, - or _ (up to 30), starting with a letter';
    const other = Object.values(this.state.agents ?? {}).find((x) => x.key !== f.key && (x.key === key || x.name.toLowerCase() === name.toLowerCase()));
    return other ? `${other.name} is already another agent's name` : null;
  }
  async submitRename() {
    const f = this.renameForm, a = this.state.agents?.[f?.key ?? ''];
    if (!f || !a || f.busy || this.renameProblem(f)) return;
    const name = f.name.trim();
    if (name === a.name) { this.renameForm = null; return; }
    this.renameForm = { ...f, busy: true, error: undefined };
    rec('rename', { agent: f.key, name });
    try {
      const r = await post(`/api/user/renameAgent/${f.key}`, { name });
      const j = await r.json().catch(() => ({})) as { key?: string; error?: string };
      if (!r.ok || !j.key) { this.renameForm = { ...f, busy: false, error: j.error || `The board said ${r.status}` }; return; }
      const to = j.key;
      if (this.agentFilter === f.key) { this.agentFilter = to; try { localStorage.setItem('agentFilter', to); } catch {} }
      if (this.starterAgent === f.key) { this.starterAgent = to; try { localStorage.setItem('starterAgent', to); } catch {} }
      this.renameForm = null;
    } catch (err) { this.renameForm = { ...f, busy: false, error: `Couldn't reach the board (${err instanceof Error ? err.message : err})` }; }
  }
  renameModal() {
    const f = this.renameForm, a = this.state.agents?.[f?.key ?? ''];
    const close = () => { if (!f?.busy) this.renameForm = null; };
    if (!f) return nothing;
    if (!a) { if (!f.busy) queueMicrotask(close); return nothing; }
    const problem = this.renameProblem(f), error = f.error ?? (f.name.trim() ? problem : null);
    const canGo = !f.busy && !problem;
    return html`<div class="modal-back" @click=${close}>
      <form class="modal spawn rename" role="dialog" aria-modal="true" aria-label=${`Rename ${a.name}`} @click=${(e: Event) => e.stopPropagation()}
        @submit=${(e: Event) => { e.preventDefault(); void this.submitRename(); }}>
        <h3>Rename ${a.name}</h3>
        <label class="spawn-row"><span>Name</span>
          <input class="rename-name" .value=${f.name} autocomplete="off" data-1p-ignore spellcheck="false" maxlength="30"
            @input=${(e: Event) => { this.renameForm = { ...f, name: (e.target as HTMLInputElement).value, error: undefined }; }}></label>
        ${error ? html`<p class="spawn-result bad"><span class="msym">error</span>${error}</p>` : nothing}
        <p class="muted">${a.name} is told its new name; its old one keeps working for this session.</p>
        <div class="modal-buttons">
          <button type="button" class="quiet-pill" @click=${close}>Cancel</button>
          <button type="submit" class="modal-go ${canGo ? '' : 'off'}" aria-disabled=${!canGo}>${f.busy ? 'Renaming…' : 'Save'}</button>
        </div>
      </form></div>`;
  }
  // Killing an agent the board started (the kill button on its filter chip, offered only for those): the spawner
  // ends its session for good (not revived after a reboot); its open cards are then a gone agent's.
  declare confirmKill: string | null;
  killModal() {
    const a = this.state.agents?.[this.confirmKill ?? ''];
    const close = () => { this.confirmKill = null; };
    if (!a || !a.owned) { if (this.confirmKill) queueMicrotask(close); return nothing; }
    const kill = async () => {
      close(); rec('kill', { agent: a.key });
      const r = await post(`/api/user/kill/${a.key}`);
      if (!r.ok) toast(String((await r.json().catch(() => ({}))).error ?? `Couldn't kill ${a.name}`), 8000);
    };
    return html`<div class="modal-back" @click=${close}>
      <div class="modal" role="dialog" aria-modal="true" @click=${(e: Event) => e.stopPropagation()}>
        <h3>Kill ${a.name}?</h3>
        <p>Card Mode started ${a.name}, so it can end its Claude Code session: whatever it's doing stops, and it won't come back after a restart. Its open cards stay, to read or delete.</p>
        <div class="modal-buttons">
          <button class="quiet-pill" @click=${close}>Cancel</button>
          <button class="danger-btn" @click=${() => void kill()}>Kill ${a.name}</button>
        </div>
      </div></div>`;
  }
  // Forking an agent (Fork… in its ⋯ menu). The server runs the spawner (spawn/README.md) and says how it went;
  // the new session registers itself, so it shows up in the list a little later.
  declare spawnForm: SpawnForm | null;
  tilde(p?: string) { const h = this.state.home; return p && h && (p === h || p.startsWith(h + '/')) ? '~' + p.slice(h.length) : p ?? ''; }
  openSpawn(fork: string) {
    this.spawnForm = { fork, name: '' };
    rec('spawn-open', { fork });
    void this.updateComplete.then(() => this.shadowRoot?.querySelector<HTMLInputElement>('.spawn-name')?.focus());
  }
  setSpawn(patch: Partial<SpawnForm>) { if (this.spawnForm) this.spawnForm = { ...this.spawnForm, ...patch }; }
  // What a fork, or a project's + in the filter list, asks the server for, and asking it.
  async spawn(f: { fork?: string; project?: string; name?: string }): Promise<{ ok: true; output: string; name?: string } | { ok: false; error: string }> {
    const project = f.project ? this.state.projects?.[f.project] : undefined;
    const name = f.name?.trim() || undefined;
    const body = f.fork ? { fork: f.fork, name } : { dir: project?.dir, project: project?.name, name };
    rec('spawn', body);
    try {
      const r = await post('/api/user/spawn', body);
      const j = await r.json().catch(() => ({})) as { error?: string; output?: string; name?: string };
      return r.ok ? { ok: true, output: j.output || '', name: j.name } : { ok: false, error: j.error || `The board said ${r.status}` };
    } catch (err) { return { ok: false, error: `Couldn't reach the board (${err instanceof Error ? err.message : err})` }; }
  }
  async submitSpawn() {
    const f = this.spawnForm;
    if (!f || f.busy) return;
    this.setSpawn({ busy: true, error: undefined, done: undefined });
    const r = await this.spawn(f);
    this.setSpawn(r.ok ? { busy: false, done: r.output } : { busy: false, error: r.error });
  }
  // A project's + in the filter list: start an agent there with no name (the board names it), without a form; how
  // it went is a toast. One at a time per project (a double tap starts one).
  declare quickSpawning: string[];
  async quickSpawn(p: string) {
    if (this.quickSpawning.includes(p) || !this.state.projects?.[p]?.dir) return;
    this.quickSpawning = [...this.quickSpawning, p];
    const r = await this.spawn({ project: p });
    this.quickSpawning = this.quickSpawning.filter((x) => x !== p);
    toast(r.ok ? `Started ${r.name ?? 'a new agent'} in ${p}: it joins the board once it has registered`
      : `Couldn't start an agent in ${p}: ${r.error}`, r.ok ? 4000 : 8000);
  }
  spawnModal() {
    const f = this.spawnForm;
    if (!f) return nothing;
    const close = () => { if (!f.busy) this.spawnForm = null; };
    const from = this.state.agents?.[f.fork];
    if (!from) { queueMicrotask(() => { this.spawnForm = null; }); return nothing; }
    const canGo = !f.busy && f.done === undefined;
    const fromDir = from.cwd ?? this.state.projects?.[from.project ?? '']?.dir;
    return html`<div class="modal-back" @click=${close}>
      <form class="modal spawn" role="dialog" aria-modal="true" @click=${(e: Event) => e.stopPropagation()}
        @submit=${(e: Event) => { e.preventDefault(); if (canGo) void this.submitSpawn(); }}>
        <h3>Fork ${from.name}</h3>
        <p>A new agent that starts from a copy of ${from.name}'s conversation, in the same project${from.project ? ` (${from.project})` : ''}
          and directory (${this.tilde(fromDir)}).</p>
        <label class="spawn-row"><span>Agent name</span>
          <input class="spawn-name" .value=${f.name} placeholder="Leave blank: the board picks one" autocomplete="off" maxlength="30"
            @input=${(e: Event) => this.setSpawn({ name: (e.target as HTMLInputElement).value, error: undefined })}></label>
        ${f.error ? html`<p class="spawn-result bad"><span class="msym">error</span>${f.error}</p>` : nothing}
        ${f.done !== undefined ? html`<p class="spawn-result"><span class="msym">check_circle</span><span>Started: it joins the board once it has registered.<span class="spawn-out">${f.done}</span></span></p>` : nothing}
        <div class="modal-buttons">
          <button type="button" class="quiet-pill" @click=${close}>${f.done !== undefined ? 'Close' : 'Cancel'}</button>
          ${f.done !== undefined ? nothing : html`<button type="submit" class="modal-go ${canGo ? '' : 'off'}" aria-disabled=${!canGo}>${f.busy ? 'Starting…' : 'Fork'}</button>`}
        </div>
      </form></div>`;
  }
  // Add project (the button at the foot of the filter list): a directory explorer, a name and what its icon should
  // show. The path box is the explorer: what's after its last slash filters the directory's subdirectories (listed
  // below it; hidden ones once a dot is typed), "/" or Enter or a click goes into the picked one, Tab completes,
  // Backspace on an empty segment (or "..") goes up, the arrows move the pick; Enter with nothing picked adds. The
  // server then has an agent draw (or find) its icon, the project's icon spinning meanwhile.
  declare addProject: AddProjectForm | null;
  private dirCache = new Map<string, DirList>(); // this opening's listings, by directory as typed (~/x/)
  openAddProject() {
    let start = '~/';
    try { start = localStorage.getItem('addProjectParent') || start; } catch {}
    this.addProject = { path: start, sel: -1, name: '', named: false, icon: '' };
    this.dirCache.clear();
    rec('add-project-open', { start });
    void this.loadDirs(start);
    void this.updateComplete.then(() => { const i = this.shadowRoot?.querySelector<HTMLInputElement>('.ap-path'); i?.focus(); i?.setSelectionRange(i.value.length, i.value.length); });
  }
  setAdd(patch: Partial<AddProjectForm>) { if (this.addProject) this.addProject = { ...this.addProject, ...patch }; }
  // The path box split at its last slash: the directory being listed (as typed, ending in /) and the filter after it.
  apSplit(p: string) {
    const typed = /^[~/]/.test(p) ? p : `~/${p}`;
    const i = typed.lastIndexOf('/');
    return i < 0 ? { base: `${typed}/`, seg: '' } : { base: typed.slice(0, i + 1), seg: typed.slice(i + 1) };
  }
  async loadDirs(base: string) {
    if (this.dirCache.has(base)) return;
    try {
      const r = await (await fetch(`/api/dirs?path=${encodeURIComponent(base)}`, { headers: { 'x-card-mode-token': TOKEN } })).json() as DirList;
      this.dirCache.set(base, r);
    } catch { this.dirCache.set(base, { path: base, shown: base, parent: null, dirs: [], error: "couldn't reach the board" }); }
    this.requestUpdate();
  }
  // The listed rows for the box as it stands: ".." (to go up) while nothing but dots is typed, then the
  // subdirectories that match what's typed: starting with it first, then containing it, then its letters in order.
  apRows(f: AddProjectForm) {
    const { base, seg } = this.apSplit(f.path);
    const list = this.dirCache.get(base);
    const q = seg.toLowerCase();
    const dots = q.startsWith('.');
    const fuzzy = (n: string) => { let i = 0; for (const ch of n) if (ch === q[i]) i++; return i === q.length; };
    const names = (list?.dirs ?? []).filter((d) => dots || !d.startsWith('.')).map((d) => [d, d.toLowerCase()] as const);
    const rank = (n: string) => (n.startsWith(q) ? 0 : n.includes(q) ? 1 : fuzzy(n) ? 2 : 3);
    const dirs = !q ? names.map(([d]) => d) : names.map(([d, n]) => [d, rank(n)] as const).filter(([, r]) => r < 3).sort((a, b) => a[1] - b[1]).map(([d]) => d);
    const up = list?.parent && /^\.{0,2}$/.test(seg) ? ['..'] : [];
    return { base, seg, list, rows: [...up, ...dirs.filter((d) => d !== '..' && d !== '.')] };
  }
  // The directory the project would be: the listed one when nothing is typed after its slash, else the subdirectory
  // named exactly, else the picked one.
  apChosen(f: AddProjectForm) {
    const { list, seg } = this.apRows(f);
    if (!list || list.error) return null;
    const join = (d: string) => (list.path === '/' ? `/${d}` : `${list.path}/${d}`);
    if (!seg) return list.path;
    return list.dirs.includes(seg) ? join(seg) : null;
  }
  apGo(path: string, sel = -1) {
    this.setAdd({ path, sel, error: undefined });
    void this.loadDirs(this.apSplit(path).base);
  }
  // Into a listed row (".." goes up).
  apEnter(row: string) {
    const { base, list } = this.apRows(this.addProject!);
    if (row !== '..') return this.apGo(`${base}${row}/`);
    if (!list?.parent) return;
    const up = list.parent === '/' ? '/' : `${this.tilde(list.parent)}/`;
    const from = list.path.split('/').pop() ?? '';
    this.apGo(up);
    void this.loadDirs(up).then(() => { const f = this.addProject; if (f) this.setAdd({ sel: Math.max(-1, this.apRows(f).rows.indexOf(from)) }); });
  }
  apKey(e: KeyboardEvent) {
    const f = this.addProject;
    if (!f) return;
    const { seg, rows } = this.apRows(f);
    const input = e.target as HTMLInputElement;
    const atEnd = input.selectionStart === input.value.length && input.selectionEnd === input.value.length;
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      const n = rows.length;
      if (!n) return;
      const sel = e.key === 'ArrowDown' ? (f.sel + 1 >= n ? -1 : f.sel + 1) : (f.sel - 1 < -1 ? n - 1 : f.sel - 1);
      this.setAdd({ sel });
      void this.updateComplete.then(() => this.shadowRoot?.querySelector('.ap-row.on')?.scrollIntoView({ block: 'nearest' }));
    } else if (e.key === 'Enter' && !e.metaKey && !e.ctrlKey && f.sel >= 0 && rows[f.sel]) {
      e.preventDefault();
      this.apEnter(rows[f.sel]);
    } else if (e.key === '/' && atEnd && seg) {
      if (seg === '..') { e.preventDefault(); this.apEnter('..'); return; }
      const row = f.sel >= 0 ? rows[f.sel] : undefined;
      if (row && row !== '..') { e.preventDefault(); this.apEnter(row); }
    } else if (e.key === 'Tab' && !e.shiftKey && atEnd && rows.length) {
      e.preventDefault();
      const cands = rows.filter((r) => r !== '..' && r.toLowerCase().startsWith(seg.toLowerCase()));
      if (cands.length === 1 || (!cands.length && f.sel >= 0)) return this.apEnter(cands[0] ?? rows[f.sel]);
      if (!cands.length) return;
      let common = cands[0];
      for (const c of cands) while (!c.toLowerCase().startsWith(common.toLowerCase())) common = common.slice(0, -1);
      if (common.length > seg.length) this.apGo(this.apSplit(f.path).base + common, 0);
      else if (f.sel >= 0 && rows[f.sel] !== '..') this.apEnter(rows[f.sel]);
    } else if (e.key === 'Backspace' && atEnd && !seg && this.apSplit(f.path).base.length > 1) {
      e.preventDefault();
      this.apEnter('..');
    }
  }
  // Typing: the first match is picked (nothing while the box ends in a slash or a lone dot).
  apInput(v: string) {
    this.setAdd({ path: v, sel: -1, error: undefined });
    const { base, seg } = this.apSplit(v);
    void this.loadDirs(base).then(() => { const g = this.addProject; if (g?.path === v && seg && seg !== '.' && this.apRows(g).rows.length) this.setAdd({ sel: 0 }); });
  }
  async submitAddProject() {
    const f = this.addProject;
    const dir = f && this.apChosen(f);
    if (!f || f.busy || !dir) return;
    const name = (f.named ? f.name : dir.split('/').pop() || '').trim();
    this.setAdd({ busy: true, error: undefined });
    rec('add-project', { dir, name, icon: f.icon });
    try {
      const r = await post('/api/user/addProject', { dir, name, icon: f.icon.trim() });
      const j = await r.json().catch(() => ({})) as { error?: string };
      if (!r.ok) return this.setAdd({ busy: false, error: j.error || `The board said ${r.status}` });
    } catch (err) { return this.setAdd({ busy: false, error: `Couldn't reach the board (${err instanceof Error ? err.message : err})` }); }
    const parent = dir.slice(0, dir.lastIndexOf('/')) || '/';
    try { localStorage.setItem('addProjectParent', parent === '/' ? '/' : `${this.tilde(parent)}/`); } catch {}
    this.addProject = null;
    toast(`Added ${name}: its icon is on its way`, 3000);
  }
  addProjectModal() {
    const f = this.addProject;
    if (!f) return nothing;
    const close = () => { if (!f.busy) this.addProject = null; };
    const { list, rows } = this.apRows(f);
    const dir = this.apChosen(f);
    const auto = dir ? dir.split('/').pop() || '' : '';
    const name = (f.named ? f.name : auto).trim();
    const taken = !!name && (Object.hasOwn(this.state.projects ?? {}, name) || Object.values(this.state.agents ?? {}).some((a) => a.project === name));
    const badName = !!name && !/^[\w. -]{1,40}$/.test(name);
    const canGo = !f.busy && !!dir && !!name && !taken && !badName;
    const note = !list ? '' : list.error ? `${list.shown}: ${list.error}` : !dir ? (f.sel >= 0 ? 'Enter goes into the picked folder' : 'No such folder: pick one below') : '';
    return html`<div class="modal-back" @click=${close}>
      <form class="modal spawn add-project" role="dialog" aria-modal="true" aria-label="Add project" @click=${(e: Event) => e.stopPropagation()}
        @submit=${(e: Event) => { e.preventDefault(); if (canGo) void this.submitAddProject(); }}>
        <h3>Add project</h3>
        <label class="ap-label" for="ap-path">Folder</label>
        <input id="ap-path" class="ap-path" .value=${f.path} autocomplete="off" spellcheck="false" autocapitalize="off" role="combobox"
          aria-expanded="true" aria-controls="ap-list" aria-activedescendant=${f.sel >= 0 ? `ap-row-${f.sel}` : nothing}
          @keydown=${(e: KeyboardEvent) => this.apKey(e)} @input=${(e: Event) => this.apInput((e.target as HTMLInputElement).value)}>
        <div class="ap-list" id="ap-list" role="listbox">
          ${!list ? html`<p class="ap-empty">…</p>` : list.error ? nothing : rows.length ? rows.map((r, i) => html`<button type="button" tabindex="-1" id=${`ap-row-${i}`}
            role="option" aria-selected=${i === f.sel} class="ap-row ${i === f.sel ? 'on' : ''}" @pointerdown=${(e: Event) => e.preventDefault()}
            @click=${() => this.apEnter(r)}><span class="msym">${r === '..' ? 'arrow_upward' : 'folder'}</span><span>${r}</span></button>`) : nothing}
          ${list && !list.error && !rows.some((r) => r !== '..') ? html`<p class="ap-empty">${this.apSplit(f.path).seg ? 'No folders match' : 'No folders in here'}</p>` : nothing}
        </div>
        <p class="ap-note ${list?.error ? 'bad' : ''}">${dir ? html`<span class="msym">check</span>${this.tilde(dir)}` : note}</p>
        <label class="spawn-row"><span>Name</span>
          <input class="ap-name" .value=${f.named ? f.name : auto} placeholder="the folder’s name" autocomplete="off" maxlength="40"
            @input=${(e: Event) => this.setAdd({ name: (e.target as HTMLInputElement).value, named: true, error: undefined })}></label>
        ${taken ? html`<p class="spawn-result bad"><span class="msym">error</span>There's already a project called ${name}</p>`
          : badName ? html`<p class="spawn-result bad"><span class="msym">error</span>A project name is letters, digits, spaces, ., - or _</p>` : nothing}
        <label class="spawn-row"><span>Icon</span>
          <input class="ap-icon" .value=${f.icon} placeholder="Describe it, or leave blank" autocomplete="off" maxlength="300"
            @input=${(e: Event) => this.setAdd({ icon: (e.target as HTMLInputElement).value })}></label>
        ${f.error ? html`<p class="spawn-result bad"><span class="msym">error</span>${f.error}</p>` : nothing}
        <div class="modal-buttons">
          <button type="button" class="quiet-pill" @click=${close}>Cancel</button>
          <button type="submit" class="modal-go ${canGo ? '' : 'off'}" aria-disabled=${!canGo}>${f.busy ? 'Adding…' : 'Add'}</button>
        </div>
      </form></div>`;
  }
  // The Dismissed view's cards; one you're bringing back stays in its place until the view switches.
  private reviving?: { id: string; index: number };
  dismissedList(): Card[] {
    const list = [...(this.state.dismissed ?? [])];
    const r = this.reviving;
    if (r && !list.some((c) => c.id === r.id)) {
      const back = this.state.cards.find((c) => c.id === r.id);
      if (back) list.splice(Math.min(r.index, list.length), 0, back);
    }
    return list;
  }
  // The Dismissed view (the trash button): its own page of dismissed cards. Kept across reloads.
  showDismissed(on: boolean) { void this.goPage(on ? 'dismissed' : 'cards'); }
  // Phone width, the pages side by side (swipe between them, or the buttons): Agents ← Cards → Dismissed. Cards
  // keeps its scroll; the other two open at the top each time. Settings is no page: it covers whichever page you're on, and going to a page closes it.
  // Desktop has Cards and Dismissed only, each opening at the top, as before.
  page(): Page { return this.agentsOpen ? 'agents' : this.dismissedView ? 'dismissed' : 'cards'; }
  pageY: Record<Page, number> = { agents: 0, cards: 0, dismissed: 0 };
  async goPage(to: Page) {
    const from = this.page();
    if (from === to && !this.settingsOpen) return;
    rec('page', { from, to, settings: !!this.settingsOpen });
    // Only Cards keeps its place; Agents and Dismissed always open at the top.
    this.pageY[from] = from === 'cards' ? (this.settingsOpen ? this.boardY : scrollY) : 0;
    this.settingsOpen = null;
    this.qrShown = false;
    this.transcriptOpen = false; this.transcript = null; clearTimeout(this.txPoll);
    this.quietRender = true;
    this.agentsOpen = to === 'agents';
    this.dismissedView = to === 'dismissed';
    try { localStorage.setItem('dismissedView', this.dismissedView ? '1' : ''); } catch {}
    this.locked_ = null; this.hovered = null; this.section = null;
    this.refocus();
    await this.updateComplete;
    scrollTo(0, desktop() ? 0 : this.pageY[to]);
  }
  // Phone width: swiping sideways pages between Agents, Cards and Dismissed, the pages following the finger and
  // snapping on release. Touch only, and only once the finger has clearly gone sideways (vertical scrolling is
  // the browser's: the page is touch-action: pan-y). Never from a text box, the priority pad, a menu, a modal,
  // something that scrolls sideways itself (code, tables) or A2UI; nor while text is selected, after a long
  // press (that's selecting), or with Settings open (it's no page).
  private swipe: { id: number; x0: number; y0: number; t0: number; from: Page; to: Page | null; on: boolean; dx: number; v: number; lx: number; lt: number } | null = null;
  private swipeAnim = false; // a release is animating: no new swipe until it's done
  private eatClick = 0; // a swipe just ended: the click it would make is not a tap
  private peekSide: 1 | -1 = 1; // the peek comes in from the right (1) or the left (-1)
  private neighbour(from: Page, dx: number): Page | null {
    if (from === 'cards') return dx > 0 ? 'agents' : 'dismissed';
    if (from === 'agents') return dx < 0 ? 'cards' : null;
    return dx > 0 ? 'cards' : null;
  }
  private swipeable(e: PointerEvent) {
    if (e.pointerType !== 'touch' || !e.isPrimary || desktop() || this.settingsOpen || this.swipeAnim) return false;
    if (this.confirmDelete || this.confirmCompact || this.confirmKill || this.pickerOpen) return false;
    const sel = getSelection();
    if (sel && !sel.isCollapsed) return false;
    for (const n of e.composedPath()) {
      if (!(n instanceof HTMLElement)) continue;
      if (n.matches('textarea, input, select, [contenteditable], .prio-pad, .menu, .agent-menu, .more-act, .modal-back, pre, table, header.bar, .grip') || n.tagName.startsWith('A2UI-')) return false;
      if (n.scrollWidth > n.clientWidth + 1 && /auto|scroll/.test(getComputedStyle(n).overflowX)) return false;
    }
    return true;
  }
  private setupSwipe() {
    const els = () => ({ page: this.shadowRoot?.querySelector<HTMLElement>('.page') ?? null, peek: this.shadowRoot?.querySelector<HTMLElement>('.peek') ?? null });
    const place = (dx: number) => {
      const { page, peek } = els();
      const w = innerWidth, sw = this.swipe;
      if (page) page.style.transform = dx ? `translateX(${dx}px)` : '';
      if (peek && sw?.to) peek.style.transform = `translateX(${dx + (sw.to === this.neighbour(sw.from, 1) ? -w : w)}px)`;
    };
    addEventListener('pointerdown', (e) => {
      this.swipe = null;
      if (!this.swipeable(e)) return;
      this.swipe = { id: e.pointerId, x0: e.clientX, y0: e.clientY, t0: e.timeStamp, from: this.page(), to: null, on: false, dx: 0, v: 0, lx: e.clientX, lt: e.timeStamp };
    }, { passive: true });
    addEventListener('pointermove', (e) => {
      const sw = this.swipe;
      if (!sw || e.pointerId !== sw.id) return;
      const dx = e.clientX - sw.x0, dy = e.clientY - sw.y0;
      if (!sw.on) {
        if (Math.hypot(dx, dy) < 10) return;
        // Clearly sideways, and not after a long press (that's the start of a text selection).
        if (Math.abs(dx) < Math.abs(dy) * 1.5 || e.timeStamp - sw.t0 > 500) { this.swipe = null; return; }
        sw.on = true;
        sw.to = this.neighbour(sw.from, dx);
        rec('swipe', { from: sw.from, to: sw.to });
        this.locked_ = null; this.hovered = null; this.section = null;
        if (sw.to) { this.peekSide = sw.to === this.neighbour(sw.from, 1) ? -1 : 1; this.peek = sw.to; }
      }
      const dt = e.timeStamp - sw.lt;
      if (dt > 0) sw.v = 0.7 * ((e.clientX - sw.lx) / dt) + 0.3 * sw.v;
      sw.lx = e.clientX; sw.lt = e.timeStamp;
      // No page that way: a little give, nothing more.
      sw.dx = sw.to && Math.sign(dx) === Math.sign(this.neighbour(sw.from, 1) === sw.to ? 1 : -1) ? dx : dx * 0.2;
      place(sw.dx);
    }, { passive: true });
    const end = async (e: PointerEvent, cancelled: boolean) => {
      const sw = this.swipe;
      if (!sw || e.pointerId !== sw.id) return;
      this.swipe = null;
      if (!sw.on) return;
      this.eatClick = e.timeStamp;
      const w = innerWidth, dir = sw.to === this.neighbour(sw.from, 1) ? 1 : -1;
      const go = !cancelled && !!sw.to && Math.sign(sw.dx) === dir && (Math.abs(sw.dx) > w * 0.3 || (Math.abs(sw.dx) > 30 && sw.v * dir > 0.4));
      rec('swipe', { end: go ? sw.to : 'back', dx: Math.round(sw.dx), v: Math.round(sw.v * 100) / 100 });
      this.swipeAnim = true;
      await this.updateComplete; // the peek is drawn
      const { page, peek } = els();
      const to = go ? dir * w : 0;
      const ms = ANIMATE_HEIGHTS ? Math.max(120, Math.min(260, Math.abs(to - sw.dx) / Math.max(0.8, Math.abs(sw.v)))) * (HEIGHT_MS / 400) : 0;
      const slide = (el: HTMLElement | null, from: number, at: number) => el?.animate([{ transform: `translateX(${from}px)` }, { transform: `translateX(${at}px)` }],
        { duration: ms, easing: 'cubic-bezier(.2,.7,.3,1)', fill: 'forwards' });
      const off = sw.to === this.neighbour(sw.from, 1) ? -w : w;
      const anims = [slide(page, sw.dx, to), sw.to ? slide(peek, sw.dx + off, to + off) : undefined];
      if (page) page.style.transform = '';
      if (peek) peek.style.transform = '';
      if (ms) await Promise.all(anims.map((a) => a?.finished.catch(() => {})));
      if (go && sw.to) await this.goPage(sw.to);
      this.peek = null;
      await this.updateComplete;
      anims.forEach((a) => a?.cancel());
      for (const el of this.shadowRoot!.querySelectorAll<HTMLElement>('.page')) el.style.transform = '';
      this.swipeAnim = false;
    };
    addEventListener('pointerup', (e) => void end(e, false), { passive: true });
    addEventListener('pointercancel', (e) => void end(e, true), { passive: true });
    // A swipe that started on a button or a card's title isn't a tap on it.
    addEventListener('click', (e) => { if (e.timeStamp - this.eatClick < 400) { e.stopPropagation(); e.preventDefault(); } }, { capture: true });
  }

  // Reorder mode (the toggle at the "All projects" row's end; Escape or the toggle again leaves): the filter list
  // (the desktop sidebar, the phone's Agents screen) shows each project and agent with a grip and nothing else to
  // click, and they drag into order: a project (with its agents) among the projects, an agent among its project's
  // agents. "All projects" and "No project" stay put. The mouse drags a row from anywhere on it, a finger from its
  // grip (touch-action: none there, so the rest of the list still scrolls and swipes). The row follows the pointer,
  // the others slide out of its way; a drop takes at once and tells the board (filterOrder).
  declare reorder: boolean;
  setReorder(on: boolean) {
    if (this.fdrag?.on) void this.filterDrop(true);
    this.fdrag = null;
    this.agentMenu = null;
    this.reorder = on;
    rec('reorder', { on });
  }
  private fdrag: { id: number; x0: number; y0: number; el: HTMLElement; kind: 'project' | 'agent'; group: string;
    on: boolean; sibs: HTMLElement[]; rects: DOMRect[]; from: number; to: number; step: number } | null = null;
  filterDown(e: PointerEvent) {
    if (!this.reorder || this.fdrag || e.button !== 0 || !e.isPrimary) return;
    let el: HTMLElement | null = null, grip = false;
    for (const n of e.composedPath()) {
      if (!(n instanceof HTMLElement)) continue;
      if (n.matches('.grip')) grip = true;
      if (n.matches('.tree-row[data-key]')) { el = n; break; }
      if (n.matches('.pgroup-head')) { el = n.closest<HTMLElement>('.pgroup[data-key]'); break; }
      if (n.matches('nav')) break;
    }
    if (!el || (e.pointerType === 'touch' && !grip)) return;
    if (grip) e.preventDefault(); // no text selection or focus from the grip
    this.fdrag = { id: e.pointerId, x0: e.clientX, y0: e.clientY, el, kind: el.matches('.pgroup') ? 'project' : 'agent', group: el.dataset.group ?? '',
      on: false, sibs: [], rects: [], from: 0, to: 0, step: 0 };
  }
  private filterDragStart() {
    const d = this.fdrag!;
    const parent = d.el.parentElement!;
    d.sibs = [...parent.querySelectorAll<HTMLElement>(d.kind === 'project' ? ':scope > .pgroup[data-key]' : ':scope > .tree-row[data-key]')];
    d.from = d.to = d.sibs.indexOf(d.el);
    if (d.from < 0 || d.sibs.length < 2) { this.fdrag = null; return; } // nothing to sort it among
    d.on = true;
    this.swipe = null; // a pick-up is no page swipe
    getSelection()?.removeAllRanges();
    d.rects = d.sibs.map((s) => s.getBoundingClientRect());
    // How far the others slide to make room: its height and the gap after it (before it, for the last).
    const i = d.from, r = d.rects;
    d.step = r[i]!.height + (i < r.length - 1 ? r[i + 1]!.top - r[i]!.bottom : r[i]!.top - r[i - 1]!.bottom);
    for (const s of d.sibs) s.style.transition = s === d.el ? 'none' : `transform ${FDRAG_MS}ms ease`;
    d.el.dataset.dragging = '';
    this.toggleAttribute('data-filter-drag', true);
    rec('filter-drag', { kind: d.kind, key: d.el.dataset.key, group: d.group, from: d.from });
  }
  private filterDragMove(y: number) {
    const d = this.fdrag!, r = d.rects, i = d.from, me = r[i]!;
    const dy = Math.max(r[0]!.top - me.top - 6, Math.min(r.at(-1)!.bottom - me.bottom + 6, y - d.y0));
    d.el.style.transform = `translateY(${dy}px)`;
    // Its leading edge passing another's middle takes that one's place (rows differ in height: a project with its agents).
    let to = i;
    for (let k = i + 1; k < r.length; k++) if (me.bottom + dy > r[k]!.top + r[k]!.height / 2) to = k;
    for (let k = i - 1; k >= 0; k--) if (me.top + dy < r[k]!.top + r[k]!.height / 2) to = k;
    d.to = to;
    d.sibs.forEach((s, k) => {
      if (k === i) return;
      const shift = i < k && k <= to ? -d.step : to <= k && k < i ? d.step : 0;
      s.style.transform = shift ? `translateY(${shift}px)` : '';
    });
  }
  private async filterDrop(cancel: boolean) {
    const d = this.fdrag!;
    this.fdrag = null;
    const to = cancel ? d.from : d.to;
    rec('filter-drop', { kind: d.kind, key: d.el.dataset.key, group: d.group, from: d.from, to, cancel });
    this.toggleAttribute('data-filter-drag', false);
    // FLIP: where each row is drawn now, then the new order without the shifts, then each eases from there to its place.
    const before = d.sibs.map((s) => s.getBoundingClientRect().top);
    for (const s of d.sibs) { s.style.transition = 'none'; s.style.transform = ''; }
    if (to !== d.from) {
      const keys = d.sibs.map((s) => s.dataset.key!);
      keys.splice(to, 0, ...keys.splice(d.from, 1));
      const fo: FilterOrder = { projects: [], agents: {}, ...this.state.filterOrder };
      const merge = (saved: string[] | undefined) => [...keys, ...(saved ?? []).filter((k) => !keys.includes(k))]; // hidden ones keep a place, after
      if (d.kind === 'project') {
        fo.projects = merge(fo.projects);
        void post('/api/user/filterOrder', { projects: fo.projects }).then((r) => { if (!r.ok) toast("Couldn't save the order"); }, () => toast("Couldn't save the order"));
      } else {
        const now = merge(Object.hasOwn(fo.agents, d.group) ? fo.agents[d.group] : undefined);
        fo.agents = { ...fo.agents, [d.group]: now };
        void post('/api/user/filterOrder', { project: d.group, agents: now }).then((r) => { if (!r.ok) toast("Couldn't save the order"); }, () => toast("Couldn't save the order"));
      }
      this.state = { ...this.state, filterOrder: fo }; // at once; the board confirms
      await this.updateComplete;
    }
    d.sibs.forEach((s, k) => {
      const off = before[k]! - s.getBoundingClientRect().top;
      if (Math.abs(off) < 0.5) return;
      s.style.transform = `translateY(${off}px)`;
      void s.offsetHeight;
      s.style.transition = `transform ${FDRAG_MS}ms ease`;
      s.style.transform = '';
    });
    setTimeout(() => { for (const s of d.sibs) { s.style.transition = ''; s.style.transform = ''; } delete d.el.dataset.dragging; }, FDRAG_MS + 20);
  }
  private setupFilterDrag() {
    addEventListener('pointermove', (e) => {
      const d = this.fdrag;
      if (!d || e.pointerId !== d.id) return;
      if (!d.on) {
        if (Math.hypot(e.clientX - d.x0, e.clientY - d.y0) < 4) return;
        this.filterDragStart();
        if (!this.fdrag?.on) return;
      }
      this.filterDragMove(e.clientY);
    }, { passive: true });
    const end = (e: PointerEvent, cancel: boolean) => {
      const d = this.fdrag;
      if (!d || e.pointerId !== d.id) return;
      if (!d.on) { this.fdrag = null; return; } // a click that never moved: nothing (rows don't filter in reorder mode)
      this.eatClick = e.timeStamp; // the drop is no click
      void this.filterDrop(cancel);
    };
    addEventListener('pointerup', (e) => end(e, false), { passive: true });
    addEventListener('pointercancel', (e) => end(e, true), { passive: true });
    // Escape drops a drag where it started; with none, it leaves reorder mode.
    addEventListener('keydown', (e) => { if (e.key !== 'Escape' || !this.reorder) return; if (this.fdrag?.on) void this.filterDrop(true); else this.setReorder(false); });
    // While dragging, the finger is ours: no scrolling, no long-press menu.
    addEventListener('touchmove', (e) => { if (this.fdrag?.on) e.preventDefault(); }, { passive: false });
    addEventListener('contextmenu', (e) => { if (this.fdrag) e.preventDefault(); });
  }
  // You replied to a dismissed card in the Dismissed view: it's back on your board. Everything else in the
  // Dismissed view flies off to the right, the board comes back with its cards flying in from the left, and
  // the card you revived stays exactly where it is on screen (its reply box held), so you follow it home.
  async reviveFlow(id: string, replyBottom: number) {
    for (const el of this.cardEls()) {
      if (el.id === `card-${id}`) continue;
      const r = el.getBoundingClientRect();
      if (r.bottom < 0 || r.top > innerHeight) continue;
      this.flyOff(el.cloneNode(true) as HTMLElement, r);
    }
    for (let i = 0; i < 20 && !this.state.cards.some((c) => c.id === id); i++) await new Promise((r) => setTimeout(r, 50));
    this.quietRender = true;
    this.dismissedView = false;
    try { localStorage.setItem('dismissedView', ''); } catch {}
    this.pinned = id;
    this.locked_ = { card: id, key: 'reply' };
    await this.updateComplete;
    this.anchor = { id, key: 'reply', edge: 'bottom', at: replyBottom };
    this.heldAtY = scrollY;
    this.hold();
    const el = this.shadowRoot!.getElementById(`card-${id}`);
    for (const other of this.cardEls()) {
      if (other === el) continue;
      const r = other.getBoundingClientRect();
      if (r.bottom < 0 || r.top > innerHeight) continue;
      other.animate([{ transform: `translateX(${-(r.right + 60)}px)` }, { transform: 'translateX(0)' }],
        { duration: FLY_MS * 2, easing: 'cubic-bezier(.1, .55, .45, 1)' }); // ease-out: in fast, settling
    }
    this.locked_ = null;
    this.reviving = undefined;
    el?.querySelector('textarea')?.focus({ preventScroll: true });
  }


  // Typing somewhere: the selection is sticky, and the mouse passing over other cards doesn't move it.
  typing() { return this.shadowRoot?.activeElement?.tagName === 'TEXTAREA'; }

  // Which card is focused: one with a form control focused (reply box, a button reached with Tab) —
  // it holds until the control loses focus — else the one under the mouse. Clicking does nothing.
  refocus() {
    const active = this.shadowRoot?.activeElement;
    const formCard = active?.closest('article')?.id.replace(/^card-/, '') || null;
    const realFormCard = formCard && (formCard === 'starter' || this.state.cards.some((c) => c.id === formCard)) ? formCard : null;
    this.selected = realFormCard ?? this.locked_?.card ?? this.hovered;
    this.sticky = !!(realFormCard || this.locked_);
  }

  // A click locks the part of the card under it (or the whole card) until a click outside the cards:
  // the teeth close in and bite, every click, even on what's already locked.
  private locked_: { card: string; key: string | null } | null = null;
  // The gaps between cards belong to the nearer card, so the mouse is always on one: leaving a card
  // into a gap keeps it (or the card on the gap's other side) focused, as a whole card.
  cardNear(e: PointerEvent): string | null {
    const main = this.shadowRoot!.querySelector('main');
    const r = main?.getBoundingClientRect();
    if (!main || !r || e.clientX < r.left - 30 || e.clientX > r.right + 30 || e.clientY < r.top || e.clientY > r.bottom) return null;
    let best: string | null = null, dist = Infinity;
    for (const el of main.querySelectorAll<HTMLElement>(':scope > article.card[id]')) {
      const b = el.getBoundingClientRect();
      const d = e.clientY < b.top ? b.top - e.clientY : e.clientY > b.bottom ? e.clientY - b.bottom : 0;
      if (d < dist) { dist = d; best = el.id.slice(5); }
    }
    return dist <= 30 ? best : null;
  }
  gapMove(e: PointerEvent) {
    if (touch(e) || (e.target as Element).closest?.('article')) return;
    const near = this.cardNear(e);
    if (near !== this.hovered) { this.hovered = near; this.section = null; this.refocus(); }
  }

  clickLock(cardId: string, e: PointerEvent) {
    this.focusHold = undefined; // a click of yours ends holding the card Decker focused
    if ((e.target as Element).closest?.('.title-hit')) return; // folding isn't looking at it
    // A click holds a card in place only while the teeth show you where the hold is (Settings); without
    // them a lock you can't see is just confusing. Hovering and typing still hold.
    if (!this.state.settings?.teeth) return;
    const part = (e.target as Element).closest?.('[data-sec]') as HTMLElement | null;
    this.locked_ = { card: cardId, key: part?.dataset.sec ?? null };
    this.refocus();
    void this.updateComplete.then(() => {
      const card = this.shadowRoot!.getElementById(`card-${cardId}`);
      if (!card) return;
      setTeeth(card, this.focusPart(card));
      card.removeAttribute('data-bite');
      void card.offsetWidth; // restart the animation
      card.setAttribute('data-bite', '');
    });
  }

  // Settings opens at its top, over whichever page you're on; closing it (the gear again) puts that page back
  // where you were. Agents (phone width) is the page left of the cards: the robot button goes there, or back to
  // the cards. The cards button (shown on Agents and Settings) goes to the cards.
  private boardY = 0;
  async toggleSettings(tx: { before: number | null } | null = null) {
    if (this.settingsOpen) {
      this.settingsOpen = null;
      this.transcriptOpen = false; this.transcript = null; clearTimeout(this.txPoll);
      this.qrShown = false;
      await this.updateComplete;
      scrollTo(0, this.boardY);
      return;
    }
    this.boardY = scrollY;
    await this.showSettings();
    if (!this.settingsOpen) return; // couldn't load it
    if (tx) { this.transcriptOpen = true; await this.loadTranscript(tx.before); } // only after a reload with it open
    rec('page', { settings: true });
    await this.updateComplete;
    scrollTo(0, 0);
  }
  toggleAgents() { return this.goPage(this.agentsOpen && !this.settingsOpen ? 'cards' : 'agents'); }
  closeScreen() { return this.goPage('cards'); }
  async showSettings() {
    const headers = { 'x-card-mode-token': TOKEN };
    const [r, c] = await Promise.all([fetch('/api/settings', { headers }), fetch('/api/connect', { headers })]);
    this.settingsOpen = r.ok ? { ...(await r.json()), connect: c.ok ? await c.json() : null } : null;
  }

  // Settings: kept in ~/.card-mode/config.json (agents use `board config`). Some restart the board,
  // which the page rides out: it reconnects and offers Reload.
  // Settings is a view of its own, in place of the cards: phone access (with its QR code), card
  // icons, the login service, installing as an app. Kept in ~/.card-mode/config.json (agents use
  // `board config`). A setting that restarts the board is ridden out: the page reconnects.
  settingsSheet() {
    const st = this.settingsOpen!;
    const set = async (key: string, value: boolean | string | null) => {
      await post('/api/settings', { key, value }).catch(() => {});
      setTimeout(() => void this.showSettings(), 1500);
    };
    const service = async (install: boolean) => {
      await post('/api/service', { install }).catch(() => {});
      setTimeout(() => void this.showSettings(), 2500);
    };
    const toggle = (key: string, note?: unknown) => {
      const x = st.settings.find((y) => y.key === key);
      if (!x) return nothing;
      return html`<label class="row"><input type="checkbox" .checked=${x.value === true}
        @change=${(e: Event) => set(x.key, (e.target as HTMLInputElement).checked)}> ${x.label}${x.restart ? html` <span class="muted">(restarts the board)</span>` : nothing}</label>${note ?? nothing}`;
    };
    // A choice setting: its options as chips, the chosen one on.
    const choice = (key: string, note?: unknown) => {
      const x = st.settings.find((y) => y.key === key);
      if (!x?.choices) return nothing;
      return html`<div class="row">${x.label}</div>
        <nav class="filter-bar setting-choice" role="radiogroup" aria-label=${x.label}>${x.choices.map(([v, label, tip]) => html`<button role="radio" aria-checked=${x.value === v}
          class="chip ${x.value === v ? 'on' : ''}" data-tip=${tip} @click=${() => { x.value = v; this.requestUpdate(); void set(key, v); }}>${label}</button>`)}</nav>${note ?? nothing}`;
    };
    // A text setting: one line, saved when it changes (Enter or leaving it); emptied, back to its default.
    const textSetting = (key: string, note?: unknown) => {
      const x = st.settings.find((y) => y.key === key);
      if (!x) return nothing;
      return html`<label class="row text-setting">${x.label} <input type="text" spellcheck="false" .value=${String(x.value ?? '')} placeholder=${x.default ?? ''}
        @change=${(e: Event) => { const v = (e.target as HTMLInputElement).value.trim(); x.value = v || (x.default ?? ''); void set(key, v || null); }}></label>${note ?? nothing}`;
    };
    const phone = st.connect;
    let qrBlock: unknown = nothing;
    if (phone?.lan && !phone.urls.length) {
      qrBlock = html`<p class="muted"><b>Tailscale not detected</b> on this computer: the board reaches a phone only through
        Tailscale (it never listens on the Wi-Fi). Start Tailscale here, then reopen Settings.</p>`;
    } else if (phone?.lan) {
      // Only the tailnet address (100.64.0.0/10): the board listens on 127.0.0.1 alone, and Tailscale forwards the
      // tailnet's port to it (server.mjs, tailnetAddresses). Without that forward the code would lead nowhere.
      const url = phone.urls[0]!;
      // A tailnet with its own control server (Headscale, say): the code names it (&tsc=…), so the phone app
      // joins that tailnet with nothing to type but the sign-in. Only in the code, nowhere else.
      const coded = phone.tailscaleControl ? `${url}&tsc=${encodeURIComponent(phone.tailscaleControl)}` : url;
      const qr = qrcode(0, 'M');
      qr.addData(coded);
      qr.make();
      const { hostname, port } = new URL(url);
      const others = phone.urls.slice(1);
      const forward = phone.forward === false ? html`<p class="muted"><b>Not forwarded yet:</b> Tailscale must pass port ${port} on to
        the board. Run this once on this computer (it stays on, tailnet only):<br><code>tailscale serve --bg --tcp ${port} tcp://127.0.0.1:${port}</code></p>` : nothing;
      const how = html`Works anywhere, through Tailscale (${hostname}). In the Card Mode app, scan it and sign in to the tailnet when asked; the tailnet must let the phone reach this computer on port ${port}.`;
      // Behind a button: the code carries the board's key, and onlookers could scan it off the screen.
      qrBlock = this.qrShown ? html`${forward}<div class="qr">${unsafeSVG(qr.createSvgTag({ cellSize: 5, margin: 2, scalable: true }))}</div>
        <button class="quiet-pill qr-btn" @click=${() => { this.qrShown = false; }}>Hide QR code</button>
        <p class="muted">${how} The code carries the board's key: treat it like a password.
        ${others.length ? html`Other addresses: ${others.map((u) => new URL(u).host).join(', ')}.` : nothing}</p>`
        : html`${forward}<button class="quiet-pill qr-btn" @click=${() => { this.qrShown = true; }}>Show QR code</button>
        <p class="muted">The code carries the board's key, so it stays hidden until you ask for it.</p>`;
    }
    return html`<section class="settings">
      ${APP ? html`<h3>Board</h3>
      <div class="row app-board">You're on <b>${APP.board || 'this board'}</b>.
        <button class="quiet-pill switch-board" @click=${() => toApp({ type: 'switchBoard' })}>Switch board</button></div>` : html`
      <h3>On your phone</h3>
      ${toggle('lan', qrBlock)}
      ${phone?.lan ? nothing : html`<p class="muted">The board only ever listens on this computer. On, a QR code appears here for
        your phone, holding the board's Tailscale address (Tailscale forwards it here, tailnet only; never the Wi-Fi).</p>`}`}
      <h3>Theme</h3>
      ${this.themePicker()}
      <h3>Cards</h3>
      ${toggle('cardIcons')}
      ${toggle('teeth')}
      <label class="row"><input type="checkbox" .checked=${this.undim}
        @change=${(e: Event) => { this.undim = (e.target as HTMLInputElement).checked; try { localStorage.setItem('undim', this.undim ? '1' : ''); } catch {} }}>
        Outline busy cards instead of dimming them <span class="muted">(this browser only)</span></label>
      ${this.bugAgentPicker(set)}
      <h3>Voice</h3>
      <p class="muted">Decker is muted and unmuted with the bullhorn, and following it with the walking person, both at the top. Unmuted,
        it talks only while Voice Operator's hands-free is on somewhere (the Mac or its phone app): with hands-free off nobody is
        listening, so news waits until it's back on.</p>
      ${this.state.settings?.deckerMuted && !DECKER_STATE_TEST ? nothing : html`<h4>What Decker is doing</h4>${this.deckerLegend()}`}
      ${this.transcriptBlock()}
      ${textSetting('helpersDir', html`<p class="muted">Where Decker's helper works when it looks something up for you, such as where a project's
        folder is: it may read anything in your home folder but is told never to change anything. Made if missing.</p>`)}
      <h3>New agents</h3>
      ${choice('spawnMode', html`<p class="muted">How much Claude Code asks before acting, for every agent started from the board: a project's +,
        the fork buttons, and Decker.</p>`)}
      ${st.agentDefaults?.length ? html`<p class="muted">The settings every agent has (⋯ → Settings… on its row) start as these, for agents that
        join from now on; agents already here keep their own.</p>
        ${this.agentSettingRows(st.agentDefaults, (key, value) => void post('/api/settings', { agentDefault: key, value }).catch(() => {}))}` : nothing}
      ${st.platform === 'darwin' ? html`<h3>Running</h3>
        <div class="row">${st.serviceInstalled
          ? html`Runs at login (launchd service). <button class="quiet-pill" @click=${() => service(false)}>Uninstall login service</button>`
          : html`Starts when an agent needs it. <button class="quiet-pill" @click=${() => service(true)}>Run at login</button>`}</div>` : nothing}
      <h3>As an app</h3>
      <p class="muted">Its own window, in the Dock and ⌘-Tab: in Chrome, ⋮ → Cast, save and share → Install page as app.
        On a phone: Share → Add to Home Screen.</p>
    </section>`;
  }


  // Collapsed cards are just their title row; remembered in this browser.
  toggle(id: string) { this.setCollapsed([{ id } as Card], !this.collapsed.has(id)); }
  setCollapsed(cards: Card[], on: boolean) {
    // Folding removes the card's content at once, which would leave nothing to animate: so first shrink
    // each open card (content still there, clipped) to its folded height, and fold it when that's done.
    if (on && ANIMATE_HEIGHTS) {
      this.takeAnchor(); // no render until the folds land: hold from here
      // Folding the held card itself: hold its title (which survives the fold), not a part that's going away.
      const heldCard = this.anchor && cards.some((c) => c.id === this.anchor!.id) && this.shadowRoot?.getElementById(`card-${this.anchor.id}`);
      const heldHead = heldCard ? heldCard.querySelector<HTMLElement>('.head') : null;
      if (heldHead && this.anchor!.key !== 'head') this.anchor = { id: this.anchor!.id, key: 'head', edge: 'top', at: heldHead.getBoundingClientRect().top };
      const later: Card[] = [];
      for (const c of cards) {
        const el = this.shadowRoot?.getElementById(`card-${c.id}`);
        const head = el?.querySelector<HTMLElement>('.head');
        if (!el || !head || this.collapsed.has(c.id)) continue;
        later.push(c);
        const from = el.getBoundingClientRect().height;
        const to = head.getBoundingClientRect().height + 8 + 3; // folded: 4px padding top and bottom, 1.5px borders
        // (the head itself doesn't move: the padding above it eases from 12px to 4px along with the height)
        el.style.overflowY = 'clip'; // vertical only: the teeth sit outside the card's sides
        el.style.boxSizing = 'border-box';
        el.style.height = `${from}px`;
        const pad = parseFloat(getComputedStyle(el).paddingTop);
        this.anims.set(el, { from, to, start: performance.now(), done: () => this.foldNow([c], el), pFrom: pad, pTo: 4 });
      }
      if (this.anims.size && !this.frame) this.frame = requestAnimationFrame((t) => this.step(t));
      cards = cards.filter((c) => !later.includes(c));
      if (!cards.length) return;
    }
    this.foldNow(cards, null, on);
  }
  private foldNow(cards: Card[], el: HTMLElement | null, on = true) {
    for (const c of cards) on ? this.collapsed.add(c.id) : this.collapsed.delete(c.id);
    try { localStorage.setItem('collapsed', JSON.stringify([...this.collapsed])); } catch {}
    this.requestUpdate();
    if (el) void this.updateComplete.then(() => this.settle(el)); // folded now: its natural height is the one we shrank to
  }

  // Clicking the title folds the card, unless the click is selecting text: the end of a drag, or a
  // double/triple-click on words. A single click waits a moment to be sure no second one follows.
  private foldTimer?: number;
  titleClick(id: string, e: MouseEvent) {
    clearTimeout(this.foldTimer);
    if (e.detail > 1 || this.selectingText()) return;
    this.foldTimer = window.setTimeout(() => { if (!this.selectingText()) this.toggle(id); }, 220);
  }
  // A click that ends a text selection (a drag, a double-click on a word) is selecting, not folding.
  selectingText() {
    const sel = (this.shadowRoot as ShadowRoot & { getSelection?: () => Selection | null }).getSelection?.() ?? getSelection();
    return !!sel && !sel.isCollapsed && sel.toString().trim() !== '';
  }

  // Settings → Send bug reports to: nobody (no bug button), or one of the agents. Read from the live state, so
  // the agents listed and the choice stay current while Settings is open.
  bugAgentPicker(set: (key: string, value: string | null) => Promise<void>) {
    const chosen = this.state.settings?.bugAgent ?? null;
    const agents = Object.values(this.state.agents ?? {});
    const pick = (key: string | null) => {
      this.state = { ...this.state, settings: { cardIcons: false, ...this.state.settings, bugAgent: key } }; // at once; the server confirms
      void set('bugAgent', key);
    };
    const note = (t: string) => html`<span class="note">(${t})</span>`;
    return html`<h3>Bug reports</h3>
      <div class="row">Send bug reports to</div>
      <nav class="filter-bar bug-to">
        <button class="chip ${chosen ? '' : 'on'}" @click=${() => pick(null)}>Nobody</button>
        ${agents.map((a) => html`<button class="chip agent-chip ${chosen === a.key ? 'on' : ''}" style=${themeStyle(a)}
          @click=${() => pick(a.key)}>${a.name}${a.status === 'disconnected' ? note('disconnected') : nothing}</button>`)}
        ${chosen && !this.state.agents?.[chosen] ? html`<button class="chip on">${chosen}${note('gone')}</button>` : nothing}
      </nav>
      <p class="muted">The bug button (⌥B) files the page's last 3 seconds with this agent. It's there only
        while the agent is connected.</p>`;
  }

  // The agent bug reports go to (Settings), while it's registered and not disconnected: the bug button shows.
  get bugAgent() {
    const a = this.state.agents?.[this.state.settings?.bugAgent ?? ''];
    return a && a.status !== 'disconnected' ? a : null;
  }

  // The bug button: snapshot the flight recorder and the page's state, and file it; the board makes a
  // "Bug report filed" card for the agent chosen in Settings and tells it where the log is.
  async reportBug() {
    if (!this.bugAgent) return;
    const cards = [...(this.shadowRoot?.querySelectorAll<HTMLElement>('main article.card[id]') ?? [])].map((el) => {
      const r = el.getBoundingClientRect();
      return { id: el.id.slice(5), top: Math.round(r.top), height: Math.round(r.height), cls: el.className.replace(/\s+/g, ' ').trim(), styleHeight: el.style.height };
    });
    const snapshot = { now: Math.round(performance.now()), scrollY, innerHeight, innerWidth, selected: this.selected, hovered: this.hovered,
      section: this.section, locked: this.locked_, anchor: this.anchor, topSpace: this.topSpace, collapsed: [...this.collapsed],
      animating: [...this.anims.keys()].map((el) => el.id), animMs: HEIGHT_MS, cards, userAgent: navigator.userAgent };
    await post('/api/user/bug', { log: flight.slice(), snapshot });
  }

  // The priority badge, always shown. Click it and type a digit (0 is the most urgent) to set it: the card
  // re-sorts at once and the badge closes. Escape or clicking elsewhere closes it unchanged.
  private editingPrio: string | null = null;
  prioBadge(c: Card) {
    const editing = this.editingPrio === c.id;
    const close = () => { if (this.editingPrio === c.id) { this.editingPrio = null; this.requestUpdate(); } };
    return html`<span class="prio ${editing ? 'editing' : ''}" tabindex="0" role="button"
      data-tip=${editing ? (c.priorityLocked ? 'Type 0–9 (0 is most urgent), Backspace to unlock' : 'Type 0–9 (0 is most urgent)') : c.priorityLocked ? 'Priority (you set it, so the agent can\'t change it): lower comes first. Click to change' : 'Priority: lower comes first. Click to change'}
      @click=${(e: Event) => { e.stopPropagation(); if (!editing) { this.editingPrio = c.id; this.requestUpdate(); void this.updateComplete.then(() => (this.shadowRoot!.querySelector(`#card-${c.id} .prio`) as HTMLElement | null)?.focus({ preventScroll: true })); } }}
      @blur=${close}
      @keydown=${(e: KeyboardEvent) => {
        if (!editing) { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); this.editingPrio = c.id; this.requestUpdate(); } return; }
        if (e.key === 'Escape') { e.preventDefault(); close(); (e.target as HTMLElement).blur(); return; }
        if (e.key === 'Backspace' || e.key === 'Delete') { e.preventDefault(); this.unlockPrio(c); close(); (e.target as HTMLElement).blur(); return; }
        if (/^[0-9]$/.test(e.key)) {
          e.preventDefault();
          const n = Number(e.key);
          if (this.selected === c.id) this.frozenPriority = n; // re-sort now, even though you're on it
          c.priority = n;
          c.priorityLocked = true;
          this.editingPrio = null;
          (e.target as HTMLElement).blur();
          this.requestUpdate();
          void post(`/api/user/setPriority/${c.id}`, { priority: n });
        }
      }}>${editing ? html`P<span class="prio-digit prio-caret">_</span>` : html`P<span class="prio-digit">${c.priority}</span>${c.priorityLocked ? html`<span class="prio-lock">!</span>` : nothing}`}${COARSE ? this.prioPad(c, close) : nothing}</span>`;
  }
  // On a touchscreen the badge has no keyboard of its own: an invisible digits-only field over it brings up the
  // number pad (tapped directly, so iOS allows it). One digit sets the priority and puts the pad away. Once the
  // pad is up, the badge is scrolled to the middle of the space left above it.
  // Backspace on the badge: keeps the priority, drops your lock on it.
  unlockPrio(c: Card) {
    if (!c.priorityLocked) return;
    c.priorityLocked = false;
    this.requestUpdate();
    void post(`/api/user/unlockPriority/${c.id}`, {});
  }
  prioPad(c: Card, close: () => void) {
    return html`<input class="prio-pad" type="text" inputmode="numeric" pattern="[0-9]*" autocomplete="off" aria-label="Priority, 0 to 9"
      @click=${(e: Event) => e.stopPropagation()}
      @keydown=${(e: KeyboardEvent) => { if (e.key === 'Backspace' || e.key === 'Delete') { e.preventDefault(); this.unlockPrio(c); this.editingPrio = null; (e.target as HTMLElement).blur(); this.requestUpdate(); } }}
      @focus=${(e: Event) => {
        this.editingPrio = c.id; this.requestUpdate();
        const el = e.target as HTMLInputElement, vv = visualViewport;
        if (!vv) return;
        const centre = () => { const r = el.getBoundingClientRect(); scrollBy({ top: r.top + r.height / 2 - (vv.offsetTop + vv.height / 2) }); };
        vv.addEventListener('resize', centre, { once: true });
        setTimeout(() => vv.removeEventListener('resize', centre), 1500);
      }}
      @blur=${(e: Event) => { (e.target as HTMLInputElement).value = ''; close(); }}
      @input=${(e: Event) => {
        const el = e.target as HTMLInputElement, d = el.value.match(/[0-9]/)?.[0];
        el.value = '';
        if (d === undefined) return;
        const n = Number(d);
        if (this.selected === c.id) this.frozenPriority = n;
        c.priority = n;
        c.priorityLocked = true;
        this.editingPrio = null;
        el.blur();
        this.requestUpdate();
        void post(`/api/user/setPriority/${c.id}`, { priority: n });
      }}>`;
  }

  // Theme: follow the system (default), or always light or dark. Kept in this browser (localStorage), and
  // applied before the page draws (a line in index.html). Each choice has a little preview of the board.
  themePicker() {
    let current = 'system';
    try { current = localStorage.getItem('theme') || 'system'; } catch {}
    const pick = (t: string) => {
      try { localStorage.setItem('theme', t === 'system' ? '' : t); } catch {}
      if (t === 'system') delete document.documentElement.dataset.theme; else document.documentElement.dataset.theme = t;
      themeToApp();
      this.requestUpdate();
    };
    const preview = (mode: string) => html`<span class="theme-preview ${mode}"><i class="tp-bar"></i><i class="tp-card one"></i><i class="tp-card two"></i></span>`;
    return html`<div class="themes">${['system', 'light', 'dark'].map((t) => html`
      <button class="theme-choice ${current === t ? 'on' : ''}" @click=${() => pick(t)}>
        ${t === 'system' ? html`<span class="theme-split">${preview('light')}${preview('dark')}</span>` : preview(t)}
        <span>${t === 'system' ? 'System' : t === 'light' ? 'Light' : 'Dark'}</span></button>`)}</div>`;
  }

  // The card's stamp (setting cardIcons), top-right. Click it for a new one. While one is being drawn
  // (or there isn't one yet), a spinning refresh arrow.
  stamp(c: Card, gone: boolean) {
    if (!this.state.settings?.cardIcons) return nothing; // stamps off: none shown, even ones already drawn
    if (gone || !c.title) return c.icon && !gone ? this.stampMark(c) : nothing;
    // Busy while drawing, or before the server has got to it; a failed drawing leaves a still arrow to retry.
    const busy = this.state.stamping?.includes(c.id) || (!c.icon && c.iconFor !== c.title);
    const arrow = refreshIcon;
    const again = (e: Event) => { e.stopPropagation(); if (!busy) void post(`/api/user/restamp/${c.id}`); };
    return html`<button class="stamp-btn" data-tip=${busy ? 'Drawing a stamp…' : 'Draw a new stamp'}
      @pointerdown=${(e: Event) => e.preventDefault()} @click=${again}>${busy
        ? html`<span class="stamp-spin">${arrow}</span>`
        : c.icon ? this.stampMark(c) : html`<span class="stamp-spin still">${arrow}</span>`}</button>`;
  }
  stampMark(c: Card) {
    return html`<span class="stamp" role="img" aria-label="stamp"
      style="--stamp: url(&quot;data:image/svg+xml;charset=utf-8,${encodeURIComponent(c.icon!)}&quot;)"></span>`;
  }

  // The one agent new cards go to while the agent filter (or ?agent=) is on: shown, not pickable.
  get onlyAgent(): string | null {
    const a = only ?? this.agentFilter;
    return a && this.state.agents?.[a] ? a : only ?? null;
  }
  fixedAgent(key: string) {
    const a = this.state.agents?.[key];
    return html`<span class="pick fixed" style=${themeStyle(a)} data-tip="New cards go to this agent while the filter is on">${this.projectMark(a?.project)}${a?.name ?? key}</span>`;
  }

  // A project's icon alone (its name on hover): on cards, and in the agent picker. Without an icon, a folder.
  projectMark(p?: string) {
    if (!p) return nothing;
    const icon = this.state.projects?.[p]?.icon;
    if (this.state.projectIcons?.includes(p)) return html`<span class="project-badge drawing" data-tip=${`${p} (drawing its icon…)`}><span class="msym">progress_activity</span></span>`;
    return html`<span class="project-badge" data-tip=${p}>${icon ? html`<img src=${icon} alt="">`
      : svg`<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round"><path d="M3 6.5a1.5 1.5 0 0 1 1.5-1.5h4.6l2 2.2h8.4A1.5 1.5 0 0 1 21 8.7v9.8a1.5 1.5 0 0 1-1.5 1.5h-15A1.5 1.5 0 0 1 3 18.5z"/></svg>`}</span>`;
  }

  cardProject(c: Card) { return c.project ?? this.state.agents?.[c.agent ?? '']?.project; }
  // The filter's data, shared by the phone's funnel rows and the desktop sidebar's list: every project
  // (known, an agent's, or a card's), the agents, how to pick, and the chips.
  // Picking an agent shows only its cards (and its project's) and fixes the new-card box's recipient to it.
  filterModel() {
    const names = new Set<string>(Object.keys(this.state.projects ?? {}));
    const agents = Object.values(this.state.agents ?? {});
    for (const a of agents) if (a.project) names.add(a.project);
    const starting = (this.state.starting ?? []).filter((s) => !this.state.agents?.[s.key]);
    for (const s of starting) if (s.project) names.add(s.project);
    for (const c of this.state.cards) { const p = this.cardProject(c); if (p) names.add(p); }
    const set = (p: string | null, a: string | null) => this.setFilter(p, a);
    // The context figure after the name; while a compact is pending, that instead (until the new figure arrives).
    // (A spinner, not words: the sidebar has no room for "compacting…" beside a name.)
    const ctx = (a: (typeof agents)[number]) => a.compact
      ? html`<span class="ctx compacting" data-tip=${a.compact === 'queued' ? `Compacting… (waiting for ${a.name}'s session to be between turns)` : `Compacting… (${a.name}'s session is on it)`}><span class="msym">progress_activity</span></span>`
      : html`${a.context === undefined ? nothing
        : html`<span class="ctx" data-tip=${`${a.name}'s context: ${a.context.toLocaleString()} tokens`}>${Math.round(a.context / 1000)}k</span>`}${a.compactError
        ? html`<span class="ctx compact-failed" data-tip=${`Compact failed: ${a.compactError}`}><span class="msym">error</span></span>` : nothing}`;
    // New card for this agent: picks it in New Card and puts the cursor there, ready to type. Shown beside the chip.
    const newCardButton = (a: (typeof agents)[number]) => a.status === 'disconnected' ? nothing
      : html`<button class="chip-act new-card-act" aria-label=${`New card for ${a.name}`} data-tip=${`New card for ${a.name}`}
        @click=${() => void this.newCardFor(a.key)}><span class="msym">add</span></button>`;
    // Started outside Card Mode (not in the spawner's registry): a quiet mark, as the board can't kill it.
    const outsideMark = (a: (typeof agents)[number]) => a.owned ? nothing
      : html`<span class="ctx outside" data-tip="Started outside Card Mode (can't be killed from here)"><span class="msym">login</span></span>`;
    // Asleep (the board closed its session after an idle hour): a moon; waking, a spinner; a wake that failed, an error.
    const sleepMark = (a: (typeof agents)[number]) => a.waking
      ? html`<span class="ctx compacting" data-tip=${`Waking ${a.name}…`}><span class="msym">progress_activity</span></span>`
      : a.wakeError ? html`<span class="ctx compact-failed" data-tip=${`Couldn't wake ${a.name}: ${a.wakeError}`}><span class="msym">error</span></span>`
      : a.asleep ? html`<span class="ctx asleep-mark" data-tip=${asleepTip(a)}><span class="msym">bedtime</span></span>` : nothing;
    const dim = (a: (typeof agents)[number]) => a.status === 'disconnected' || a.status === 'asleep';
    const agentChip = (a: (typeof agents)[number]) => html`<span class="agent-item ${this.agentFilter === a.key ? 'on' : ''}"><button
      class="chip agent-chip ${this.agentFilter === a.key ? 'on' : ''} ${dim(a) ? 'off' : ''}" style=${themeStyle(a)}
      data-tip=${a.status === 'disconnected' ? 'Disconnected: its listener stopped' : a.asleep ? asleepTip(a) : nothing}
      @click=${() => (this.agentFilter === a.key ? set(null, null) : set(a.project ?? null, a.key))}><span class="chip-name">${a.name}</span></button>${newCardButton(a)}</span>`;
    // The row's right end: the started-elsewhere mark, then one slot that is both the context size and ⋯ (compact,
    // fork, terminal, kill: agentMenu). The size shows until the mouse is over the row, when ⋯ takes its place (same
    // slot, nothing moves); on touch, tapping the size opens the menu. With no size known: nothing until hovered (dim ⋯ on touch).
    // merged: the agent is its project's only one, on one line, so its ⋯ also holds the project's items (New agent, colour).
    const moreButton = (a: (typeof agents)[number], merged = false) => {
      const has = a.compact || a.context !== undefined || a.compactError;
      const size = a.context !== undefined ? `${a.name}'s context: ${a.context.toLocaleString()} tokens. ` : '';
      const open = this.agentMenu?.key === a.key && !this.agentMenu.project;
      return html`<button class="more-act ${has ? 'has-ctx' : ''} ${open ? 'open' : ''}"
        aria-label=${`${size}More for ${a.name}`} aria-haspopup="menu" aria-expanded=${open}
        data-tip=${`${size}Compact, fork${a.attach && desktop() ? ', terminal' : ''}${a.owned ? ', kill' : ''}${merged ? `, new agent in ${a.project}` : ''}…`}
        @click=${(e: Event) => this.toggleAgentMenu(a.key, e.currentTarget as HTMLElement, false, merged)}><span class="slot-ctx">${ctx(a)}</span><span class="msym slot-dots">more_horiz</span></button>`;
    };
    const agentEnd = (a: (typeof agents)[number], merged = false) => html`<span class="row-end">${merged ? spawningMark(a.project!) : nothing}${sleepMark(a)}${outsideMark(a)}${moreButton(a, merged)}</span>`;
    // A one-line project (no + of its own) starting an agent from its ⋯: a spinner at the row's end until the board has it.
    const spawningMark = (p: string) => this.quickSpawning.includes(p)
      ? html`<span class="ctx compacting" data-tip=${`Starting an agent in ${p}…`}><span class="msym">progress_activity</span></span>` : nothing;
    // A project with only one agent, on one line: the project (icon, name) and its agent's badge. Picking it picks the
    // agent (which shows its project too, and fixes the new-card box's recipient); it reads as on with either picked.
    const singleOn = (p: string, a: (typeof agents)[number]) => this.agentFilter === a.key || (this.projectFilter === p && !this.agentFilter);
    const singleLabel = (p: string, a: (typeof agents)[number]) => html`${this.projectMark(p)}<span class="chip-name">${p}</span><span
      class="agent-badge ${dim(a) ? 'off' : ''}" style=${themeStyle(a)}><span class="chip-name">${a.name}</span></span>`;
    const singleItem = (p: string, a: (typeof agents)[number]) => html`<span class="agent-item single-item ${singleOn(p, a) ? 'on' : ''}"><button
      class="chip single-chip ${singleOn(p, a) ? 'on' : ''}"
      data-tip=${a.status === 'disconnected' ? `${a.name} is disconnected: its listener stopped` : a.asleep ? asleepTip(a) : this.state.projects?.[p]?.dir ? this.tilde(this.state.projects[p].dir) : nothing}
      @click=${() => (singleOn(p, a) ? set(null, null) : set(p, a.key))}>${singleLabel(p, a)}</button>${newCardButton(a)}</span>`;
    const singleRow = (p: string, a: (typeof agents)[number]) => html`<div class="pgroup-head"><span class="chip single-chip">${singleLabel(p, a)}</span>${grip(p)}</div>`;
    const projectChip = (p: string) => html`<button class="chip ${this.projectFilter === p && !this.agentFilter ? 'on' : ''}"
      data-tip=${this.state.projects?.[p]?.dir ? this.tilde(this.state.projects[p].dir) : nothing}
      @click=${() => (this.projectFilter === p && !this.agentFilter ? set(null, null) : set(p, null))}>${this.projectMark(p)}<span class="chip-name">${p}</span></button>`;
    const projectItem = (p: string) => html`<span class="agent-item project-item">${projectChip(p)}${projectNew(p)}</span>`;
    // The project row's ⋯ (Colour…), shown while the mouse is over the row, like an agent's.
    // merged: a project with no agents, on one line with no +, so its ⋯ starts one too.
    const projectMore = (p: string, merged = false) => html`<span class="row-end">${merged ? spawningMark(p) : nothing}<button class="more-act ${this.agentMenu?.project && this.agentMenu.key === p ? 'open' : ''}"
      aria-label=${`More for ${p}`} aria-haspopup="menu" aria-expanded=${!!this.agentMenu?.project && this.agentMenu.key === p} data-tip=${merged ? 'New agent, colour…' : 'Colour…'}
      @click=${(e: Event) => this.toggleAgentMenu(p, e.currentTarget as HTMLElement, true, merged)}><span class="msym slot-dots">more_horiz</span></button></span>`;
    // Reorder mode: the bare chips (nothing to click, no buttons or marks), each row with a grip at its end.
    const grip = (what: string) => html`<span class="grip" aria-label=${`Drag to move ${what}`}><span class="msym">drag_handle</span></span>`;
    const projectRow = (p: string) => html`<div class="pgroup-head"><span class="chip">${this.projectMark(p)}<span class="chip-name">${p}</span></span>${grip(p)}</div>`;
    const agentRow = (a: (typeof agents)[number]) => html`<span class="agent-item"><span class="chip agent-chip ${dim(a) ? 'off' : ''}" style=${themeStyle(a)}><span class="chip-name">${a.name}</span></span></span>${grip(a.name)}`;
    // Start a new agent in this project (only one with a directory).
    const projectNew = (p: string) => only || !this.state.projects?.[p]?.dir ? nothing : this.quickSpawning.includes(p)
      ? html`<button class="chip-act new-card-act off spawning" aria-label=${`Starting an agent in ${p}…`} aria-disabled="true"
        data-tip=${`Starting an agent in ${p}…`}><span class="msym">progress_activity</span></button>`
      : html`<button class="chip-act new-card-act" aria-label=${`Start a new agent in ${p}`} data-tip=${`Start a new agent in ${p}`}
        @click=${(e: Event) => { e.stopPropagation(); void this.quickSpawn(p); }}><span class="msym">add</span></button>`;
    const allChip = html`<button class="chip all ${this.projectFilter || this.agentFilter ? '' : 'on'}" @click=${() => set(null, null)}>All projects</button>`;
    // An agent the board has just started, until it registers: its name, dimmed, no colour yet, not a filter.
    const startingChip = (s: (typeof starting)[number]) => html`<span class="agent-item"><span class="chip agent-chip starting"
      data-tip="Starting…" aria-label=${`${s.name}: starting…`}><span class="msym starting-spin">progress_activity</span><span class="chip-name">${s.name}</span></span></span>`;
    // In the order the user dragged them into (filterOrder), else projects by name and agents as they came.
    const order = this.state.filterOrder;
    const agentsIn = (p: string | null) => byOrder(agents.filter((a) => (a.project ?? null) === p), (a) => a.key,
      order && Object.hasOwn(order.agents, p ?? '') ? order.agents[p ?? ''] : undefined);
    return { projects: byOrder([...names].sort(), (p) => p, order?.projects), agents, agentsIn, loose: agentsIn(null), starting, startingChip, agentChip, agentEnd, projectChip, projectItem, projectMore, allChip, projectRow, agentRow, singleItem, singleRow };
  }
  // The filter as a list: "All projects", then each project on its own line with its agents one per line
  // indented below it; agents without a project under "No project". Desktop: in the sidebar, always shown.
  // Phone width: the Agents screen (screen = true), where there's room to say an agent is gone or not answering.
  sideFilters(screen = false) {
    const { projects, agentsIn, loose, starting, startingChip, agentChip, agentEnd, projectChip, projectItem, projectMore, allChip, projectRow, agentRow, singleItem, singleRow } = this.filterModel();
    const re = this.reorder;
    // Each agent on its own line under its project, joined to it by a drawn tree line (down the indent, then across);
    // agents still starting after them. In reorder mode each project (with its agents) and each agent drags into place
    // (filterDown); keyed, so a drop moves the very rows that were dragged.
    const agentLines = (group: string, list: ReturnType<typeof agentsIn>, coming: typeof starting) => only ? nothing : html`${repeat(list, (a) => a.key,
      (a, i) => html`<div class="tree-row ${i === list.length - 1 && !coming.length ? 'last' : ''}" data-key=${a.key} data-group=${group}>${re ? agentRow(a)
        : html`${agentChip(a)}${screen && a.status !== 'asleep' ? this.agentWarn(a.key) : this.askMark(a)}${agentEnd(a)}`}</div>`)}${coming.map(
      (s, i) => html`<div class="tree-row ${i === coming.length - 1 ? 'last' : ''}">${startingChip(s)}</div>`)}`;
    const looseStarting = starting.filter((s) => !s.project);
    const toggle = html`<button class="chip-act reorder-toggle ${re ? 'on' : ''}" aria-pressed=${re} aria-label=${re ? 'Done reordering' : 'Reorder projects and agents'}
      data-tip=${re ? 'Done' : 'Reorder'} @click=${() => this.setReorder(!re)}><span class="msym">${re ? 'check' : 'swap_vert'}</span></button>`;
    return html`<nav class="side-filters ${re ? 'reordering' : ''}" @pointerdown=${(e: PointerEvent) => this.filterDown(e)} @dragstart=${(e: Event) => e.preventDefault()}>
      <div class="all-row">${allChip}${toggle}</div>
      ${repeat(projects, (p) => p, (p) => {
        // A project with one agent is one line (project and agent); with none, one line with no +: their ⋯ holds New agent.
        // One starting beside the one it has makes it a group at once; the first starting shows under the empty line.
        const list = agentsIn(p), coming = starting.filter((s) => s.project === p);
        const one = !only && list.length === 1 && !coming.length ? list[0]! : null, none = !only && !list.length && coming.length < 2;
        if (one) return html`<div class="pgroup single" data-key=${p}>${re ? singleRow(p, one)
          : html`<div class="pgroup-line">${singleItem(p, one)}${screen && one.status !== 'asleep' ? this.agentWarn(one.key) : this.askMark(one)}${agentEnd(one, true)}</div>`}</div>`;
        return html`<div class="pgroup ${none ? 'single' : ''}" data-key=${p}>${re ? projectRow(p) : html`<div class="pgroup-line">${none
          ? html`<span class="agent-item project-item">${projectChip(p)}</span>` : projectItem(p)}${only ? nothing : projectMore(p, none)}</div>`}${agentLines(p, list, coming)}</div>`;
      })}
      ${(loose.length || looseStarting.length) && !only ? html`<div class="pgroup loose"><span class="filter-none">No project</span>${agentLines('', loose, looseStarting)}</div>` : nothing}
      ${only || re ? nothing : html`<button class="chip add-project" @click=${() => this.openAddProject()}><span class="msym">add</span>Add project</button>`}
    </nav>`;
  }

  setFilter(p: string | null, a: string | null) {
    this.projectFilter = p;
    this.agentFilter = a;
    try { localStorage.setItem('projectFilter', p ?? ''); localStorage.setItem('agentFilter', a ?? ''); } catch {}
    rec('filter', { project: p, agent: a });
  }
  // Phone width: the Agents screen (the robot button), in place of the cards like Settings: the desktop
  // sidebar's list of projects and agents, with their context sizes and compact buttons. Tapping one filters
  // the board; the screen stays open (the cards button goes back).
  agentsScreen(peek = false) {
    return html`<section class="agents-screen ${peek ? '' : 'page'}">
      <h2 class="view-title">Agents</h2>
      <p class="view-note">${this.reorder ? 'Drag a project or an agent by its grip to move it; tap the check when done.' : 'Tap a project or an agent to show only its cards; tap it again for everything.'}</p>
      ${this.sideFilters(true)}
    </section>`;
  }
  // Phone width, on the board: a filter that's on takes the board name's place, right of the logo (the Agents
  // button), so a filtered board says so. Tapping it opens the Agents screen too; the × drops the filter (not ?agent=, which is
  // the address's own).
  filterTitle() {
    const a = this.state.agents?.[this.onlyAgent ?? ''];
    const p = this.projectFilter ?? a?.project ?? null;
    if (!a && !p) return nothing;
    const what = a ? `${a.name}'s cards` : `${p}'s cards`;
    return html`<h1 class="filter-title"><button class="filter-name" data-tip=${`Showing only ${what} (tap for Agents)`} aria-label=${`Showing only ${what}. Open Agents`}
        @pointerdown=${(e: Event) => e.preventDefault()} @click=${() => void this.toggleAgents()}>${p ? this.projectMark(p) : nothing}${a
        ? html`<span class="agent-badge" style=${themeStyle(a)}><span class="chip-name">${a.name}</span></span>`
        : html`<span class="chip-name">${p}</span>`}</button>${this.projectFilter || this.agentFilter
        ? html`<button class="filter-x" data-tip="Show all cards" aria-label="Show all cards" @pointerdown=${(e: Event) => e.preventDefault()}
          @click=${() => this.setFilter(null, null)}><span class="msym">close</span></button>` : nothing}</h1>`;
  }

  // The card's project (its own, else its agent's), when there is one: before the agent badge.
  projectBadge(c: Card) { return this.projectMark(this.cardProject(c)); }
  // An agent's badge; a warning beside it when the agent is gone (its listener stopped, or it was forgotten)
  // or listening but not answering.
  // With a project or an agent picked in the filter, every card shown shares it: don't repeat its badge on
  // each card (the agent's own badge is dropped under an agent filter, but its warning stays).
  filtered() { return !this.dismissedView && !!(this.projectFilter || this.onlyAgent); }
  agentWarn(key?: string) { return this.agentBadge(key, true); }
  // One card per agent stuck on a prompt in its terminal (the whole agent is paused, not one card): drawn by the
  // page, not stored, at the top of the board under New Card until the prompt is answered.
  promptCards() {
    const asking = Object.values(this.state.agents ?? {}).filter((a) => a.status === 'asking' && a.asking);
    return asking.map((a) => html`<div class="card prompt-card" style=${themeStyle(a)}>
      <div class="head"><h2><span class="badges">${this.agentBadge(a.key)}</span><span class="title-text">Waiting for you in its terminal</span></h2></div>
      ${this.askNotice(a)}</div>`);
  }
  anyAsking() { return Object.values(this.state.agents ?? {}).some((a) => a.status === 'asking'); }
  agentBadge(key?: string, warnOnly = false) {
    const a = this.state.agents?.[key ?? ''];
    const st = this.agentState(key);
    const warn = st === 'gone' ? html`<span class="agent-warn bad" data-tip=${a ? `${a.name}'s listener stopped ${age(a.lastSeen ?? '')} ago` : 'This agent is gone'}><span class="msym">error</span>disconnected</span>`
      : st === 'unresponsive' ? html`<span class="agent-warn" data-tip=${`${a!.name} hasn't responded to your last message`}><span class="msym">warning</span>no response</span>`
      : st === 'asking' ? this.askMark(a)
      : st === 'asleep' ? html`<span class="asleep-badge" data-tip=${asleepTip(a!)} aria-label=${asleepTip(a!)}><span class="msym">bedtime</span></span>` : nothing;
    if (warnOnly) return warn;
    return html`<span class="agent-badge" style=${themeStyle(a)}>${a?.name ?? key ?? '?'}</span>${warn}`;
  }
  agentState(key?: string): 'ok' | 'gone' | 'unresponsive' | 'asking' | 'asleep' {
    const a = this.state.agents?.[key ?? ''];
    if (!key) return 'ok';
    if (!a || a.status === 'disconnected') return 'gone';
    return a.status === 'unresponsive' ? 'unresponsive' : a.status === 'asking' ? 'asking' : a.status === 'asleep' ? 'asleep' : 'ok';
  }
  // An agent whose terminal is showing a prompt (a permission dialog, an app-access request, a question): a
  // magenta hand beside it, saying what it waits for. Its hooks module tells the board (hooks/register.ts).
  askMark(a?: Agent) {
    if (!a?.asking) return nothing;
    const t = a.asking.tool, mcp = /^mcp__(.+?)__(.+)$/.exec(t);
    const what = t === 'AskUserQuestion' ? 'answer its question' : t === 'ExitPlanMode' ? 'approve its plan'
      : `approve ${mcp ? `${mcp[2]} (${mcp[1]})` : t.replace(/^mcp__/, '')}`;
    const tip = `${a.name} is waiting for you to ${what} in its terminal${a.asking.summary ? `: ${a.asking.summary}` : ''} (${age(a.asking.since)})`;
    return html`<span class="ask-mark" data-tip=${tip} aria-label=${tip}><span class="msym">front_hand</span></span>`;
  }

  // In place of the reply box while the agent waits on a prompt in its terminal: go there and answer it.
  askNotice(a: Agent) {
    const t = a.asking!.tool, mcp = /^mcp__(.+?)__(.+)$/.exec(t);
    const what = t === 'AskUserQuestion' ? 'answer its question' : t === 'ExitPlanMode' ? 'approve its plan'
      : `approve ${mcp ? `${mcp[2]} (${mcp[1]})` : t.replace(/^mcp__/, '')}`;
    const session = (a as Agent & { session?: string }).session;
    return html`<div class="ask-notice"><span class="msym">front_hand</span><div>
      <b>${a.name} is paused on a prompt.</b> Go to its terminal to ${what}${a.asking!.summary ? html`: <span class="ask-what">${a.asking!.summary}</span>` : nothing}.
      <span class="muted">${age(a.asking!.since)}${session ? html` · session ${session.slice(0, 8)}` : nothing}</span></div></div>`;
  }

  // The + beside an agent: New Card for that agent, all of it in view, with the cursor in it. A draft already in
  // New Card keeps its agent (it was meant for someone): the card is shown and its box flashes instead.
  async newCardFor(key: string) {
    const draft = !!drafts.get('new')?.trim();
    if (!draft) this.pickStarter(key);
    this.pickerOpen = false;
    if (this.agentsOpen || this.settingsOpen || this.dismissedView) await this.goPage('cards');
    await this.updateComplete;
    const card = this.shadowRoot?.getElementById('card-starter');
    const ta = this.shadowRoot?.querySelector<HTMLTextAreaElement>('textarea[data-key="new"]');
    if (!card || !ta) return;
    const r = card.getBoundingClientRect(), barBottom = Math.max(0, this.shadowRoot?.querySelector('header.bar')?.getBoundingClientRect().bottom ?? 0);
    const dy = r.top < barBottom + 12 ? r.top - barBottom - 12 : r.bottom > innerHeight - 12 ? Math.min(r.bottom - innerHeight + 12, r.top - barBottom - 12) : 0;
    if (dy) scrollBy({ top: dy, behavior: 'smooth' });
    ta.focus({ preventScroll: true });
    if (draft) setTimeout(() => flash(ta), dy ? 350 : 0); // once the scroll has brought it into view
  }
  pickStarter(key: string | null) {
    this.starterAgent = key;
    try { localStorage.setItem('starterAgent', key ?? ''); } catch {}
  }
  // Which agent a new topic goes to: always chosen, never defaulted.
  agentPicker() {
    const agents = Object.values(this.state.agents ?? {});
    const chosen = this.state.agents?.[this.starterAgent ?? ''];
    return html`
      <div class="picker">
        <button type="button" class="pick ${chosen ? '' : 'empty'}" @click=${() => { this.pickerOpen = !this.pickerOpen; }}>
          ${chosen ? html`${this.projectMark(chosen.project)}${chosen.name}` : 'Select agent'} ▾</button>
        ${this.pickerOpen ? html`<ul class="menu"><li class="none" @click=${() => { this.pickStarter(null); this.pickerOpen = false; }}>Select agent</li>${agents.map((a) => a.status === 'disconnected'
          ? html`<li class="off" style=${themeStyle(a)} data-tip="Disconnected: its listener stopped">${this.projectMark(a.project)}${a.name}<span class="msym off-icon">error</span></li>`
          : html`<li style=${themeStyle(a)} @click=${() => { this.pickStarter(a.key); this.pickerOpen = false; }}>
            ${this.projectMark(a.project)}${a.name}</li>`)}</ul>` : nothing}
      </div>`;
  }

  // The blank card at the top: what's typed here starts a new topic, and it is blank again.
  starter() {
    const send = async (e: Event, dismiss = false) => {
      const ta = (e.target as HTMLElement).closest('form')!.querySelector('textarea')!;
      // Nothing to send to, or nothing to send: point at what's missing.
      const noAgent = !this.canStart(), empty = !ta.value.trim();
      if (noAgent) this.flashPicker();
      if (empty) flash(ta);
      if (noAgent || empty) return;
      const to = (this.onlyAgent ?? this.starterAgent)!;
      // The box becomes the new card: the new card's reply box lands exactly where this box's text field
      // and Send were, and the card grows upward from there (its reply box pinned to its bottom while it
      // animates). Until the card arrives, hold the box still, whatever the mouse is over.
      const starterEl = this.shadowRoot!.getElementById('card-starter')!;
      const replyBottom = starterEl.querySelector('form.reply')!.getBoundingClientRect().bottom;
      this.locked_ = { card: 'starter', key: null };
      this.refocus();
      if (!dismiss) this.startedFrom = { h: starterEl.getBoundingClientRect().height, at: performance.now(), replyBottom };
      // Start & dismiss: what you wrote flies off to the right (a copy of the box), as a dismissed card does.
      if (dismiss && ANIMATE_HEIGHTS) {
        const clone = starterEl.cloneNode(true) as HTMLElement;
        const t = clone.querySelector('textarea');
        if (t) t.value = ta.value;
        this.flyOff(clone, starterEl.getBoundingClientRect());
      }
      const { id } = await (await post('/api/user/new', { text: ta.value, agent: to, dismiss })).json();
      this.pickStarter(null); // every new topic names its agent afresh
      ta.value = '';
      drafts.delete(ta.dataset.key!);
      fit(ta);
      ta.blur();
      // A fresh New Card box: it fades in from nothing (what you wrote has moved on, or flown off).
      if (ANIMATE_HEIGHTS) starterEl.animate([{ opacity: 0 }, { opacity: 1 }], { duration: HEIGHT_MS, easing: 'ease-in' }); // slow start, fast finish
      if (dismiss) { this.locked_ = null; this.refocus(); return; } // it went straight to Recently dismissed
      // Then put the cursor in the new card's reply box (it is right under the box, on top until you leave it).
      for (let i = 0; i < 20 && !this.shadowRoot!.getElementById(`card-${id}`); i++) await new Promise((r) => setTimeout(r, 50));
      this.pinned = id;
      await this.updateComplete;
      this.locked_ = null;
      const el = this.shadowRoot!.getElementById(`card-${id}`);
      if (!el) { this.refocus(); return; }
      this.anchor = { id, key: 'reply', edge: 'bottom', at: replyBottom };
      this.heldAtY = scrollY;
      this.hold();
      el.querySelector('textarea')?.focus({ preventScroll: true });
    };
    return html`
      <article id="card-starter" class="card starter ${this.selected === 'starter' ? 'selected' : ''} ${this.selected === 'starter' && this.sticky ? 'sticky' : ''}"
        style=${themeStyle(this.state.agents?.[this.onlyAgent ?? this.starterAgent ?? ''])}
        @focusin=${() => this.refocus()} @focusout=${() => setTimeout(() => this.refocus())}
        @pointerenter=${(e: PointerEvent) => { if (touch(e)) return; this.hovered = 'starter'; this.refocus(); }}
        @pointerleave=${(e: PointerEvent) => { if (touch(e)) return; this.hovered = this.cardNear(e); this.section = null; this.refocus(); }}
        @pointerdown=${(e: PointerEvent) => this.clickLock('starter', e)}>
        <div class="starter-head" data-sec="head">${this.onlyAgent ? this.fixedAgent(this.onlyAgent) : this.agentPicker()}<h2>New Card</h2></div>
        <form class="reply" data-sec="reply" ?data-text=${!!drafts.get('new')} @submit=${(e: Event) => { e.preventDefault(); void send(e); }}>
          <textarea rows="1" data-key="new" placeholder="Start a new topic…" .value=${drafts.get('new') ?? ''}
            @input=${(e: Event) => { const t = e.target as HTMLTextAreaElement; drafts.set('new', t.value); fit(t); }}
            @keydown=${(e: KeyboardEvent) => { if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); void send(e); } }}></textarea>
          <button type="submit" class=${this.canStart() ? '' : 'off'} aria-disabled=${!this.canStart()} data-tip=${this.startBlock() ?? ''}>Send</button>
          <button type="button" class="quiet ${this.canStart() ? '' : 'off'}" aria-disabled=${!this.canStart()}
            data-tip=${this.startBlock() ?? 'Send it to the agent and put the card away: for things it can just do'}
            @click=${(e: Event) => void send(e, true)}>Send & dismiss</button>
        </form>
      </article>`;
  }

  // Messages already folded into the card: revealed one at a time, newest first, shown faded,
  // and hidden again all at once.
  history(c: Card) {
    const total = c.history.length;
    if (!total) return nothing;
    const shown = Math.min(this.shown.get(c.id) ?? 0, total);
    const set = (n: number) => { this.shown.set(c.id, n); this.requestUpdate(); };
    return html`
      <div class="history">
        <span class="fold-line">
          ${shown < total ? html`<button class="fold" @click=${() => set(shown + 1)}>▲ Show an earlier message (${total - shown} folded into the card)</button>`
                          : html`<span class="fold-note">All ${total} earlier messages shown</span>`}
          ${shown ? html`<button class="fold" @click=${() => set(0)}>Hide them</button>` : nothing}
        </span>
        ${shown ? html`<ol class="thread folded">${c.history.slice(total - shown).map((m) => html`<li class="${m.role} md" data-sec="m:${m.id}">${mdText(m.text, m.at)}</li>`)}</ol>` : nothing}
      </div>`;
  }

  thread(msgs: Msg[]) {
    if (!msgs.length) return nothing;
    return html`<ol class="thread">${msgs.map((m) => html`<li class="${m.role} md" data-sec="m:${m.id}">${mdText(m.text, m.at)}</li>`)}</ol>`;
  }

  composer(c: Card, gone = false) {
    const send = async (dismiss: boolean, e: Event) => {
      const form = (e.target as HTMLElement).closest('form')!;
      const ta = form.querySelector('textarea')!;
      // Bringing a dismissed card back from the Dismissed view: fly back to the board with it (reviveFlow).
      if (!dismiss && !ta.value.trim()) { flash(ta); return; } // Send with nothing written (Send & dismiss alone just dismisses)
      const reviving = gone && this.dismissedView && !dismiss;
      const replyBottom = form.getBoundingClientRect().bottom;
      if (reviving) this.reviving = { id: c.id, index: (this.state.dismissed ?? []).findIndex((d) => d.id === c.id) };
      await post(`/api/user/reply/${c.id}`, { text: ta.value, dismiss });
      ta.value = '';
      drafts.delete(ta.dataset.key!);
      fit(ta);
      if (dismiss) return;
      if (reviving) { await this.reviveFlow(c.id, replyBottom); return; }
      // Ready for the next message: the box back in view, with the cursor in it.
      await this.updateComplete;
      ta.focus({ preventScroll: true });
      ta.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
    };
    return html`
      <form class="reply" data-sec="reply" ?data-text=${!!drafts.get(c.id)} @submit=${(e: Event) => { e.preventDefault(); void send(false, e); }}>
        <textarea rows="1" data-key=${c.id} placeholder=${gone ? 'Reply to bring this back…' : yourTurn(c) ? 'Your turn — reply…' : ''}
          .value=${drafts.get(c.id) ?? ''}
          @input=${(e: Event) => { const t = e.target as HTMLTextAreaElement; drafts.set(c.id, t.value); fit(t); }}
          @keydown=${(e: KeyboardEvent) => { if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); void send(false, e); } }}></textarea>
        <button type="submit">Send</button>
        <button type="button" class="quiet" @click=${(e: Event) => send(true, e)}>Send &amp; dismiss</button>
      </form>`;
  }

  static styles = css`
    :host { display: block; max-width: 760px; margin: 0 auto; padding: 0 30px 70vh; } /* room for the focus teeth */
    /* Wider than the cards, so a focused card's side marks (just outside its edges) scroll under
       the bar instead of showing beside it. */
    .bar { position: sticky; top: 0; z-index: 5; display: flex; flex-wrap: wrap; align-items: center; gap: 8px;
      margin: 0 -30px; padding: 12px 30px; background: var(--bg); border-bottom: 1px solid var(--line); }
    h1 { font-size: 18px; margin: 0; display: flex; align-items: center; gap: 8px; }
    .logo { width: 26px; height: 26px; flex: none; }
    /* The logo is the Agents button (phone width; inert on desktop). Inverted, it's a solid silhouette of itself. */
    .logo-btn { flex: none; display: flex; align-items: center; justify-content: center; width: 32px; height: 32px; margin: -3px 0 -3px -3px;
      padding: 0; border: 0; border-radius: 7px; background: none; color: var(--fg); cursor: pointer; }
    @media (hover: hover) and (pointer: fine) { .logo-btn:hover { background: var(--card); } }
    .logo-solid { display: none; width: 26px; height: 26px; background: currentColor; -webkit-mask: url(/favicon.svg) center / contain no-repeat; mask: url(/favicon.svg) center / contain no-repeat; }
    .logo-btn.inverted { background: var(--fg); color: var(--bg); }
    .logo-btn.inverted .logo { display: none; }
    .logo-btn.inverted .logo-solid { display: block; }
    .spacer { flex: 1; }
    .pill { border-radius: 999px; padding: 4px 12px; background: var(--accent); color: var(--on-accent); border: 0; cursor: pointer; }
    main, .peek-main { display: flex; flex-direction: column; gap: 14px; margin-top: 14px; }
    .empty { color: var(--muted); }
    /* A card is tinted with its agent's colour; the messages inside are neutral. */
    .card { border: 1.5px solid var(--line); border-radius: 10px; padding: 12px 14px; background: var(--card-tint, var(--card)); }
    /* Blocked on the user: a bar down the left edge. Being worked on: quieter. */
    /* Blocked on the user: the card's outline and its reply box light up, inviting the reply. */
    .card.turn, .card.proposed { border-color: color-mix(in srgb, var(--accent) 55%, var(--line)); } /* a proposed dismissal waits on the user too */
    .card.turn .reply textarea { border-color: var(--accent); box-shadow: 0 0 0 3px color-mix(in srgb, var(--accent) 18%, transparent); }
    /* Only cards waiting on the user are at full strength (and whichever one is focused). */
    /* Dimming fades the card's contents and blends its colours toward the page, but the card itself stays opaque,
       so a card gliding behind it never shows through. */
    :is(main, .peek-main) > .card, :is(main, .peek-main) > .card > * { transition: opacity .2s ease, background-color .2s ease, border-color .2s ease; } /* fade, not snap */
    /* Dim only while the agent is on it: you wrote and it hasn't answered (waiting), it said it's working, or it's
       summarizing. A card it raised and left with you (an update, a question) stays at full strength. */
    :is(main, .peek-main) > .card.busy:not(.proposed), :is(main, .peek-main) > .card.summarizing {
      background-color: color-mix(in srgb, var(--card-tint, var(--card)) 45%, var(--bg));
      border-color: transparent; outline: 4px dotted color-mix(in srgb, var(--accent) 80%, var(--bg)); outline-offset: -4px; } /* a thick dotted border in the agent's colour, drawn over the solid one so nothing shifts */
    :is(main, .peek-main) > .card.busy:not(.proposed) > *, :is(main, .peek-main) > .card.summarizing > * { opacity: .6; } /* the background dims fully (above); the text only a little, so it stays readable */
    /* Settings → Outline busy cards: no dimming, a dashed outline instead, so a busy card stays easy to read. */
    :is(main, .peek-main).undim > .card.busy:not(.proposed), :is(main, .peek-main).undim > .card.summarizing { background-color: var(--card-tint, var(--card)); border-color: var(--line); outline: 1.5px dashed var(--muted); outline-offset: 3px; }
    :is(main, .peek-main).undim > .card.busy:not(.proposed) > *, :is(main, .peek-main).undim > .card.summarizing > * { opacity: 1; }
    /* Decker is talking about this card (focusLines): a bar down each side, the card's full height, a rounded
       rectangle with the card's own corners (20px wide carries its 10px radius), in the card's own colour and border at full strength (never dimmed with a busy
       card: opacity is what dims its contents; they fade out by colour). They rest --bar-gap off the card, outside
       the scroll-lock teeth (which reach 10px out) and the busy-card outline, and close in from further out (focusUpdated).
       The span spans both bars; each bar is a pseudo-element. */
    .card > .focus-lines { --bar-w: 20px; --bar-gap: 14px; position: absolute; top: -1.5px; bottom: -1.5px; pointer-events: none;
      left: calc(-1.5px - var(--bar-gap) - var(--bar-w)); right: calc(-1.5px - var(--bar-gap) - var(--bar-w)); opacity: 1 !important; }
    .card > .focus-lines::before, .card > .focus-lines::after { content: ''; position: absolute; top: 0; bottom: 0; width: var(--bar-w);
      border-radius: 10px; box-sizing: border-box; border: 1.5px solid var(--line); background-color: var(--card-tint, var(--card));
      transition: background-color .6s, border-color .6s; }
    :is(.card.turn, .card.proposed) > .focus-lines::before, :is(.card.turn, .card.proposed) > .focus-lines::after { border-color: color-mix(in srgb, var(--accent) 55%, var(--line)); } /* the card's own border */
    .card > .focus-lines::before { left: 0; } .card > .focus-lines::after { right: 0; }
    .card > .focus-lines.fading::before, .card > .focus-lines.fading::after { background-color: transparent; border-color: transparent; }
    /* Focused (hovered or typed in): a column of triangles down each side, pointing in. */
    .card { position: relative; }
    .card.selected { z-index: 3; } /* gliding cards pass behind the one you're on */
    main.no-teeth .card::before, main.no-teeth .card::after { display: none; } /* Settings → Show scroll-lock teeth */
    .card.selected::before, .card.selected::after {
      content: ''; position: absolute; top: var(--teeth-top, 4px); height: var(--teeth-h, 0px); width: 7.5px;
      background: light-dark(#8a8a90, #dcdce0); opacity: .28;
      -webkit-mask-size: 7.5px 12px; mask-size: 7.5px 12px; -webkit-mask-repeat: repeat-y; mask-repeat: repeat-y; }
    /* Small, dim teeth: under the mouse they sit 4px off the card; locked (a click, or typing) they touch it. */
    .card.selected::before { left: -11.5px;
      -webkit-mask-image: url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='7.5' height='12'%3E%3Cpolygon points='0,0 7.5,6 0,12'/%3E%3C/svg%3E");
      mask-image: url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='7.5' height='12'%3E%3Cpolygon points='0,0 7.5,6 0,12'/%3E%3C/svg%3E"); }
    .card.selected.sticky::before { left: -9px; opacity: .45; }
    .card.selected.sticky::after { right: -9px; opacity: .45; }
    /* The bite: the teeth close straight in from where they hovered and stop at the card. No overshoot. */
    .card[data-bite].selected.sticky::before { animation: bite-left .14s ease-in; }
    .card[data-bite].selected.sticky::after { animation: bite-right .14s ease-in; }
    @keyframes bite-left { from { transform: translateX(-2.5px); } }
    @keyframes bite-right { from { transform: translateX(2.5px); } }
    /* Hover looks only where there's a real pointer: on a touch screen a tap leaves :hover stuck. Every :hover rule
       is wrapped in (hover: hover) and (pointer: fine). */
    /* Collapse all / expand all, in the top bar. */
    .fold-all { display: flex; gap: 2px; }
    .fold-all-btn { width: 32px; height: 28px; padding: 0; border: 0; border-radius: 6px; background: none; cursor: pointer;
      color: var(--muted); display: flex; align-items: center; justify-content: center; }
    @media (hover: hover) and (pointer: fine) { .fold-all-btn:hover { color: var(--fg); background: var(--card); } }
    .fold-all-btn svg { width: 20px; height: 20px; }
    .fold-all-btn svg.bullhorn { width: 23px; height: 23px; }
    .fold-all-btn.gear .msym, .fold-all-btn .msym.bug, .fold-all-btn .msym.walk { font-size: 24px; }
    .fold-all-btn.inverted { background: var(--fg); color: var(--bg); }
    /* Decker is on but can't be heard (its buttons; the tip says why). Still tappable. */
    .fold-all-btn.greyed { opacity: .38; }
    /* Decker's state on its bullhorn (DECKER_STATES): a colour each, and a mark for when colours aren't enough. */
    .decker-btn { position: relative; }
    .decker-btn { --ds: var(--muted); color: var(--ds); }
    .decker-btn.ds-primed { --ds: var(--ds-primed); }
    .decker-btn.ds-holding { --ds: var(--ds-holding); }
    .decker-btn.inverted { color: var(--bg); }
    @media (hover: hover) and (pointer: fine) { .decker-btn:not(.inverted):hover { color: var(--ds); } }
    /* For eyes that can't tell the colours apart: holding has a bar under the bell. */
    .decker-btn.ds-holding::after { content: ''; position: absolute; left: 9px; right: 9px; bottom: 1px; height: 2.5px;
      border-radius: 2px; background: currentColor; }
    .ds-held { position: absolute; top: -4px; right: -4px; box-shadow: 0 0 0 2px var(--bg); min-width: 15px; height: 15px; padding: 0 3px; box-sizing: border-box; border-radius: 8px;
      background: var(--ds); color: var(--bg); font: 700 10px/15px system-ui, sans-serif; text-align: center; }
    .ds-legend { list-style: none; padding: 0; margin: 6px 0; display: grid; gap: 6px; }
    .ds-legend li { display: flex; gap: 10px; align-items: center; font-size: 14px; }
    .ds-legend li.now { font-weight: 500; }
    .ds-legend .decker-btn { flex: none; cursor: default; }
    /* A slashed icon (slashed()): the icon cut away along the diagonal, the slash drawn in the gap. */
    .slashed { display: grid; width: 24px; height: 24px; }
    .slashed > * { grid-area: 1 / 1; }
    .slashed > .cut { display: grid; place-items: center; overflow: hidden;
      -webkit-mask: linear-gradient(to top right, #000 calc(50% - 2.5px), transparent 0 calc(50% + 2.5px), #000 0);
      mask: linear-gradient(to top right, #000 calc(50% - 2.5px), transparent 0 calc(50% + 2.5px), #000 0); }
    .fold-all-btn .slashed svg.slash { width: 24px; height: 24px; }
    .fold-all-btn.active { color: var(--accent); } /* a project filter is on (row closed) */
    .filter-bar { display: flex; flex-wrap: wrap; gap: 6px; margin-top: 12px; }
    .chip { display: inline-flex; align-items: center; gap: 6px; height: 30px; padding: 0 10px; border-radius: 15px; font-size: 13px;
      border: 1px solid var(--line); background: none; color: var(--fg); cursor: pointer; }
    @media (hover: hover) and (pointer: fine) { .chip:hover { border-color: var(--muted); } }
    .chip.on { background: var(--fg); color: var(--bg); border-color: var(--fg); }
    /* An agent's chip wears its colour; chosen, it inverts like any chosen chip (text colour fill, page-colour text). */
    .agent-chip { background: var(--agent-bg); border-color: var(--agent-line); }
    @media (hover: hover) and (pointer: fine) { .agent-chip:hover { background: color-mix(in srgb, var(--agent-line) 40%, var(--agent-bg)); border-color: var(--agent-line); } }
    .agent-chip.on { background: var(--fg); color: var(--bg); border-color: var(--fg); }
    @media (hover: hover) and (pointer: fine) { .agent-chip.on:hover { background: var(--fg); color: var(--bg); border-color: var(--fg); } }
    /* An agent row's right end (filter list): started-elsewhere mark, context size, ⋯. */
    .row-end { margin-left: auto; padding-left: 6px; flex: none; display: inline-flex; align-items: center; gap: 4px; }
    .row-end .ctx { font-size: 12px; color: var(--muted); opacity: .75; font-variant-numeric: tabular-nums; }
    /* The size / ⋯ slot: both in one grid cell, right-aligned; which one shows is visibility only, so nothing moves. */
    .more-act { display: inline-grid; justify-items: end; align-items: center; min-width: 32px; height: 24px; padding: 0; margin: 0;
      border: 0; background: none; color: var(--muted); cursor: pointer; font: inherit; }
    .more-act > * { grid-area: 1 / 1; }
    .more-act .slot-ctx { padding-right: 4px; }
    /* ⋯ is its own fixed round button at the slot's right edge, whatever width the size it covers. */
    .more-act .slot-dots { width: 24px; height: 24px; border-radius: 50%; display: grid; place-items: center; font-size: 17px; visibility: hidden; }
    .more-act.open .slot-ctx { visibility: hidden; }
    @media (hover: hover) and (pointer: fine) { :is(.tree-row, .pgroup-line):hover .more-act .slot-ctx { visibility: hidden; } }
    .more-act.open .slot-dots { visibility: visible; }
    @media (hover: hover) and (pointer: fine) { :is(.tree-row, .pgroup-line):hover .more-act .slot-dots { visibility: visible; } }
    .side-filters .pgroup-line { width: 100%; display: flex; align-items: center; }
    .more-act.open .slot-dots { background: var(--chip); color: var(--fg); }
    @media (hover: hover) and (pointer: fine) { .more-act:hover .slot-dots { background: var(--chip); color: var(--fg); } }
    @media not all and (hover: hover) and (pointer: fine) {
      .more-act:not(.has-ctx) .slot-dots { visibility: visible; opacity: .55; }
    }
    .agents-screen .more-act { min-width: 42px; height: 34px; }
    .agents-screen .more-act .slot-dots { width: 34px; height: 34px; font-size: 20px; }
    .agents-screen .more-act .slot-ctx { padding-right: 8px; }
    .agents-screen .row-end .ctx { font-size: 13px; }
    .agent-menu { position: fixed; z-index: 40; list-style: none; margin: 0; padding: 4px; min-width: 190px;
      background: var(--card); border: 1px solid var(--line); border-radius: 8px; box-shadow: 0 6px 20px rgba(0,0,0,.25); font-size: 13px; }
    .agent-menu li { display: flex; align-items: center; gap: 8px; padding: 6px 10px 6px 8px; border-radius: 6px; cursor: pointer; white-space: nowrap; }
    @media (hover: hover) and (pointer: fine) { .agent-menu li:hover { background: var(--chip); } }
    .agent-menu li .msym { font-size: 18px; color: var(--muted); }
    .agent-menu li.sep { height: 0; padding: 0; margin: 4px 6px; border-top: 1px solid var(--line); cursor: default; border-radius: 0; }
    @media (hover: hover) and (pointer: fine) { .agent-menu li.sep:hover { background: none; } }
    .agent-menu li.off { opacity: .45; cursor: default; }
    @media (hover: hover) and (pointer: fine) { .agent-menu li.off:hover { background: none; } }
    @media (hover: none) { .agent-menu li { padding: 10px 12px 10px 10px; font-size: 15px; } }
    /* An agent's chip and its compact button (on hover/focus/picked, always on touch screens). */
    .agent-item { display: inline-flex; align-items: center; gap: 2px; max-width: 100%; min-width: 0; }
    .chip-act { flex: none; width: 24px; height: 24px; padding: 0; border: 0; border-radius: 50%; background: none; color: var(--muted);
      display: inline-grid; place-items: center; cursor: pointer; opacity: 0; }
    .chip-act .msym { font-size: 17px; }
    .agent-item.on .chip-act, .chip-act:focus-visible { opacity: 1; }
    @media (hover: hover) and (pointer: fine) { .agent-item:hover .chip-act { opacity: 1; } }
    @media (hover: hover) and (pointer: fine) { .chip-act:hover { background: var(--chip); color: var(--fg); } }
    .chip-act.new-card-act { opacity: 1; } /* always shown, not only on hover */
    .row-end .ctx.compacting { display: inline-grid; place-items: center; opacity: 1; }
    .row-end .ctx.compact-failed { display: inline-grid; place-items: center; }
    .row-end .ctx.compact-failed .msym { font-size: 15px; }
    .row-end .ctx.outside { display: inline-grid; place-items: center; opacity: .55; }
    .row-end .ctx.asleep-mark { display: inline-grid; place-items: center; }
    .row-end .ctx.asleep-mark .msym { font-size: 15px; }
    .asleep-badge { display: inline-flex; align-items: center; justify-content: center; flex: none; width: 22px; height: 22px; margin-right: 7px; color: var(--muted); }
    .asleep-badge .msym { font-size: 16px; }
    .side-filters .asleep-badge, .agents-screen .asleep-badge { margin: 0 0 0 4px; }
    .setting-choice.disabled .chip { opacity: .45; cursor: default; }
    .row-end .ctx.outside .msym { font-size: 14px; }
    .row-end .ctx.compacting .msym { font-size: 15px; animation: stamp-spin 1.2s linear infinite; }
    @media (hover: none) { .chip-act { opacity: .85; } }
    .filter-bar + .filter-bar { margin-top: 6px; }
    .filter-none { height: 30px; display: flex; align-items: center; padding: 0 10px; font-size: 13px; color: var(--muted); }
    /* The filter list: the desktop sidebar's, and the phone's Agents screen. Agents well in from their project,
       joined to it by tree lines: a line down the indent from the project and across to each agent; the last
       one's line turns the corner (rounded) instead of carrying on. */
    .side-filters { flex-basis: 100%; min-width: 0; display: flex; flex-direction: column; align-items: flex-start; gap: 5px; margin-top: 14px; }
    .side-filters .chip { max-width: 100%; box-sizing: border-box; flex: none; }
    /* Buttons don't inherit the page's font (Chrome draws them in its own, Arial here): the list's chips are buttons
       normally and spans in reorder mode, so every name must be in the page's font, the same in both. */
    .side-filters button { font-family: inherit; line-height: inherit; }
    /* A project with its agents: dragged as one (filterDown). Its own column, spaced as the list is. */
    .side-filters .all-row { width: 100%; display: flex; align-items: center; gap: 2px; }
    .side-filters .reorder-toggle { margin-left: auto; opacity: .55; } /* over the ⋯ buttons below */
    .side-filters.reordering .reorder-toggle { margin-right: 5px; } /* centred over the (wider) grips */
    .side-filters .reorder-toggle.on { opacity: 1; }
    @media (hover: hover) and (pointer: fine) { .side-filters .reorder-toggle:hover { opacity: 1; } }
    .side-filters .reorder-toggle.on { background: var(--fg); color: var(--bg); border-radius: 50%; }
    /* Reorder mode: bare chips, a grip at each row's right end; nothing filters. */
    .side-filters.reordering { -webkit-user-select: none; user-select: none; -webkit-touch-callout: none; }
    .side-filters.reordering .chip.all { opacity: .45; pointer-events: none; }
    .side-filters.reordering .chip { cursor: grab; }
    @media (hover: hover) and (pointer: fine) { .side-filters.reordering .chip:hover { border-color: var(--line); } }
    @media (hover: hover) and (pointer: fine) { .side-filters.reordering .agent-chip:hover { background: var(--agent-bg); border-color: var(--agent-line); } }
    .side-filters .pgroup-head { width: 100%; display: flex; align-items: center; }
    .side-filters .grip { margin-left: auto; flex: none; width: 34px; height: 30px; display: grid; place-items: center; color: var(--muted); cursor: grab; touch-action: none; }
    .agents-screen .side-filters .grip { width: 44px; height: 36px; }
    .side-filters .pgroup { position: relative; width: 100%; display: flex; flex-direction: column; align-items: flex-start; gap: inherit; }
    /* The row being dragged is lifted: an opaque panel with a soft shadow, over the rows it passes. */
    .side-filters [data-dragging] { z-index: 3; background: var(--bg); border-radius: 12px;
      box-shadow: 0 0 0 5px var(--bg), 0 6px 18px 4px rgba(0, 0, 0, .18); }
    .side-filters .tree-row[data-dragging]::before, .side-filters .tree-row[data-dragging]::after { opacity: 0; }
    :host([data-filter-drag]), :host([data-filter-drag]) * { cursor: grabbing !important; }
    :host([data-filter-drag]) .tip { display: none; }
    .side-filters .chip-name { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; min-width: 0; }
    .side-filters .chip > :not(.chip-name) { flex: none; }
    .side-filters .tree-row { --tree-line: color-mix(in srgb, var(--muted) 55%, var(--bg)); position: relative; box-sizing: border-box; width: 100%; padding-left: 36px; display: flex; align-items: center; }
    .side-filters .tree-row .agent-chip { max-width: 100%; }
    .side-filters .agent-item .chip { flex: 0 1 auto; min-width: 0; }
    .side-filters .tree-row::before { content: ''; position: absolute; left: 18px; top: -6px; bottom: -1px; border-left: 1.5px solid var(--tree-line); }
    .side-filters .tree-row::after { content: ''; position: absolute; left: 18px; top: 50%; width: 14px; border-top: 1.5px solid var(--tree-line); }
    .side-filters .tree-row.last::before { bottom: auto; height: calc(50% + 6px); border-bottom: 1.5px solid var(--tree-line); border-bottom-left-radius: 7px; width: 14px; }
    .side-filters .tree-row.last::after { display: none; }
    .side-filters .agent-chip.off { opacity: .5; }
    /* A one-agent project on one line: the project's chip with its agent's badge inside, after the name. */
    .side-filters .single-chip .agent-badge { margin: 0 -4px 0 2px; height: 20px; line-height: 18px; flex: 0 1 auto; min-width: 0; max-width: 60%; display: inline-flex; }
    .side-filters .single-chip .agent-badge.off { opacity: .5; }
    .side-filters .single-chip.on .agent-badge { color: var(--fg); }
    .agents-screen .single-chip .agent-badge { height: 24px; line-height: 22px; font-size: 13px; }
    /* An agent starting up (not registered yet): no colour of its own, dashed, dimmed, a spinner before its name. */
    .agent-chip.starting { background: none; border: 1px dashed var(--muted); color: var(--muted); cursor: default; }
    @media (hover: hover) and (pointer: fine) { .agent-chip.starting:hover { background: none; border: 1px dashed var(--muted); color: var(--muted); cursor: default; } }
    .agent-chip.starting .starting-spin { font-size: 15px; animation: stamp-spin 1.2s linear infinite; }
    .side-filters > .chip:not(.agent-chip, .all), .side-filters > .pgroup { margin-top: 7px; }
    .chip-act.spawning .msym { opacity: 1; animation: stamp-spin 1.2s linear infinite; }
    .side-filters .filter-none { padding: 0 2px; height: 26px; }
    /* The Agents screen (phone width): the same list, with room for bigger chips and each agent's warning. */
    .agents-screen { padding-bottom: 24px; }
    .agents-screen .side-filters { gap: 8px; margin-top: 18px; }
    .agents-screen .chip { height: 36px; border-radius: 18px; font-size: 14px; padding: 0 12px; }
    .agents-screen .tree-row::before { top: -8px; }
    .agents-screen .tree-row.last::before { height: calc(50% + 8px); }
    .agents-screen .chip-act { width: 34px; height: 34px; opacity: .85; }
    .agents-screen .chip-act .msym { font-size: 20px; }
    .agents-screen .agent-warn { margin: 0 0 0 4px; flex: none; }
    .agents-screen > .side-filters > .chip:not(.agent-chip, .all), .agents-screen > .side-filters > .pgroup { margin-top: 10px; }
    .bug-to, .setting-choice { margin-top: -4px; }
    .bug-to .note { opacity: .65; }
    .pick.fixed { cursor: default; padding: 0 10px; }
    .chip .project-badge { margin: 0; width: 18px; height: 18px; vertical-align: 0; }
    .chip .project-badge img, .chip .project-badge svg { width: 18px; height: 18px; }
    .card.selected::after { right: -11.5px;
      -webkit-mask-image: url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='7.5' height='12'%3E%3Cpolygon points='7.5,0 0,6 7.5,12'/%3E%3C/svg%3E");
      mask-image: url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='7.5' height='12'%3E%3Cpolygon points='7.5,0 0,6 7.5,12'/%3E%3C/svg%3E"); }
    .gone { margin-top: 18px; display: flex; flex-direction: column; gap: 10px; }
    .gone .fold { align-self: flex-start; font-size: 13px; color: var(--muted); }
    .card.dismissed { background-color: color-mix(in srgb, var(--card-tint, var(--card)) 60%, var(--bg)); }
    .card.dismissed > * { opacity: .6; }
    .settings { display: flex; flex-direction: column; align-items: flex-start; gap: 10px; margin-top: 18px; }
    .settings h3 { margin: 10px 0 0; font-size: 15px; }
    .themes { display: flex; gap: 12px; }
    .theme-choice { display: flex; flex-direction: column; align-items: center; gap: 6px; padding: 6px; border-radius: 10px; font: inherit;
      font-size: 13px; color: var(--fg); background: none; border: 2px solid transparent; cursor: pointer; }
    .theme-choice.on { border-color: var(--fg); }
    .theme-preview { position: relative; display: block; width: 96px; height: 64px; border-radius: 6px; overflow: hidden; border: 1px solid #8884; }
    .theme-preview.light { background: #f7f7f5; } .theme-preview.dark { background: #161618; }
    .theme-preview i { position: absolute; left: 10px; right: 10px; border-radius: 3px; box-sizing: border-box; }
    .theme-preview .tp-bar { top: 7px; height: 5px; right: 50px; }
    .theme-preview .tp-card.one { top: 18px; height: 19px; } .theme-preview .tp-card.two { top: 41px; height: 15px; }
    .theme-preview.light .tp-bar { background: #1d1d1f; } .theme-preview.dark .tp-bar { background: #ececee; }
    .theme-preview.light .tp-card { background: #e2efe4; border: 1px solid #4fae6a; } .theme-preview.dark .tp-card { background: #233528; border: 1px solid #4fae6a; }
    .theme-split { position: relative; display: block; width: 96px; height: 64px; }
    .theme-split .theme-preview { position: absolute; inset: 0; }
    .theme-split .theme-preview.dark { clip-path: polygon(100% 0, 100% 100%, 0 100%); }
    .settings h3:first-child { margin-top: 0; }
    .quiet-pill.inverted { background: var(--fg); color: var(--bg); border-color: var(--fg); }
    .settings .row { display: flex; align-items: center; gap: 8px; font-size: 14px; }
    /* Settings → Voice → Decker transcript */
    .tx { align-self: stretch; display: flex; flex-direction: column; gap: 8px; }
    .tx-summary { align-self: flex-start; display: flex; align-items: center; gap: 2px; padding: 2px 6px 2px 0; border: 0; background: none;
      font: inherit; font-size: 14px; color: var(--fg); cursor: pointer; }
    .tx-chev { font-size: 20px; color: var(--muted); transition: transform .15s; }
    .tx.open .tx-chev { transform: rotate(90deg); }
    .tx-nav { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; }
    .tx-nav .quiet-pill:disabled { opacity: .4; cursor: default; }
    .tx-list { list-style: none; margin: 0; padding: 0; display: flex; flex-direction: column; gap: 6px; }
    .tx-list li { padding: 8px 10px; border: 1px solid var(--line); border-radius: 8px; font-size: 14px; overflow-wrap: anywhere; }
    .tx-list li.tx-you { background: var(--card); }
    .tx-head { display: flex; align-items: baseline; gap: 8px; margin-bottom: 2px; font-size: 13px; }
    .tx-when, .tx-cut { color: var(--muted); }
    .tx-when { font-size: 12px; }
    .tx-cut { font-style: italic; }
    .settings .text-setting input { flex: 1; min-width: 0; font: inherit; font-size: 14px; color: var(--fg); background: var(--bg);
      border: 1px solid var(--line); border-radius: 6px; padding: 4px 8px; }
    /* A card's stamp (setting cardIcons): top-right, in one ink whatever colours the SVG has. */
    .stamp-btn { flex: none; display: flex; align-items: center; justify-content: center; padding: 0;
      border: 0; border-radius: 6px; background: none; cursor: pointer; color: var(--muted); }
    @media (hover: hover) and (pointer: fine) { .stamp-btn:hover .stamp { background: var(--fg); } }
    .stamp-spin.still { animation: none; }
    .stamp-spin { display: flex; width: 20px; height: 20px; animation: stamp-spin 2.4s linear infinite; }
    @keyframes stamp-spin { to { transform: rotate(360deg); } }
    /* Before the title while the agent has the card: a small spinning arrow, in the title's colour (white in the dark theme). */
    .working-spin { display: inline-flex; width: 22px; height: 22px; margin-right: 6px; vertical-align: -5px; color: var(--fg);
      animation: stamp-spin 2.4s linear infinite; }
    .msym { font-family: 'Material Symbols Outlined'; font-weight: 500; font-style: normal; line-height: 1; letter-spacing: normal;
      text-transform: none; white-space: nowrap; direction: ltr; font-feature-settings: 'liga'; -webkit-font-smoothing: antialiased;
      display: inline-block; }
    .working-spin { align-items: center; justify-content: center; }
    .cog { width: 100%; height: 100%; display: block; }
    .working-spin.small { width: 16px; height: 16px; margin-right: 5px; vertical-align: -3px; color: var(--muted); }
    .stamp-spin { align-items: center; justify-content: center; }
    /* The stamp floats at the card's top right, so the title row and the body flow beside it: 60px while
       the card is open, 40px (no taller than the title row) while folded. It may overlap the ready strip. */
    .card { display: flow-root; }
    .card > .stamp-btn, .card > .stamp { float: right; margin: -4px -4px 4px 10px; width: 60px; height: 60px; position: relative; z-index: 1; }
    .card > .stamp-btn .stamp { width: 60px; height: 60px; }
    .card.collapsed > .stamp-btn, .card.collapsed > .stamp { width: 40px; height: 40px; margin: -4px -4px -8px 10px; }
    .card.collapsed > .stamp-btn .stamp { width: 40px; height: 40px; }
    .stamp { flex: none; width: 40px; height: 40px; margin: -4px 0; background: var(--muted);
      -webkit-mask: var(--stamp) center / contain no-repeat; mask: var(--stamp) center / contain no-repeat; }
    .sheet { margin: 12px 0; padding: 12px 14px; border: 1px solid var(--line); border-radius: 10px; background: var(--card); }
    /* No key: a loud strip across the top bar (white on magenta, like the old Reload pill), full width. */
    .locked { flex-basis: 100%; margin: 8px 0 4px; padding: 10px 14px; border-radius: 8px; background: #d1209a; color: #fff; font-weight: 600; }
    .locked code { color: #fff; background: rgb(0 0 0 / .2); }
    .sheet { display: flex; flex-direction: column; align-items: flex-start; gap: 8px; }
    .qr { width: 220px; height: 220px; background: #fff; border-radius: 8px; padding: 6px; }
    .qr svg { width: 100%; height: 100%; }
    .muted { color: var(--muted); font-size: 13px; margin: 0; }
    .quiet-pill.on { color: var(--fg); border-color: var(--fg); }
    .quiet-pill { border-radius: 999px; padding: 4px 10px; background: none; color: var(--muted); border: 1px solid var(--line); cursor: pointer; font: inherit; font-size: 12px; }
    .card.collapsed { padding-top: 4px; padding-bottom: 4px; }
    /* Room above the new-card box: scrolled all the way up, the box sits mid-window, so a card you start can
       grow upward without going above the fold. A fresh page opens scrolled past it (see afterReload). */
    .headroom { height: max(0px, calc(50vh - 150px)); }
    .card[data-flash] { animation: card-flash var(--flash-ms, 400ms) cubic-bezier(.2, .7, .3, 1); }
    /* Starts bright and fully opaque, then settles to the card's own look: a new card is the agent's to work on,
       so that's dimmed. */
    @keyframes card-flash { from { opacity: 1; background-color: color-mix(in srgb, var(--card-tint, var(--card)) 55%, var(--agent-line, #8a8a90)); } }
    .agent-warn { display: inline-flex; align-items: center; gap: 3px; height: 22px; box-sizing: border-box; padding: 0 7px 0 4px; margin-right: 7px; border-radius: 5px;
      font-size: 12px; font-weight: 600; vertical-align: -1.5px; border: 1px solid #d99a2b; color: #d99a2b; }
    .agent-warn.bad { border-color: #e05252; color: #e05252; }
    .agent-warn .msym { font-size: 15px; }
    /* Waiting for you in its terminal (a permission prompt): the one magenta on the page, so it's seen. */
    .ask-mark { --ask: #d633c4; display: inline-flex; align-items: center; justify-content: center; flex: none; width: 22px; height: 22px; margin-right: 7px;
      vertical-align: -5px; border-radius: 5px; color: var(--ask); background: color-mix(in srgb, var(--ask) 14%, transparent); }
    .ask-mark .msym { font-size: 16px; }
    .side-filters .ask-mark, .agents-screen .ask-mark { margin: 0 0 0 4px; }
    .agents-btn.asking { --ask: #d633c4; }
    .prompt-card { margin-bottom: 12px; border-color: color-mix(in srgb, #d633c4 60%, var(--line)); }
    .ask-notice { display: flex; gap: 10px; align-items: flex-start; margin-top: 10px; padding: 10px 12px; border-radius: 8px; font-size: 14px; line-height: 1.4;
      border: 1px solid color-mix(in srgb, #d633c4 55%, transparent); background: color-mix(in srgb, #d633c4 10%, transparent); }
    .ask-notice > .msym { font-size: 30px; color: #d633c4; flex: none; }
    .ask-notice .ask-what { font-family: ui-monospace, monospace; font-size: 12.5px; word-break: break-word; }
    .ask-notice .muted { display: block; font-size: 12px; margin-top: 2px; }
    .agents-btn.asking:not(.inverted) { color: var(--ask); background: color-mix(in srgb, var(--ask) 14%, transparent); }
    .agents-btn.asking.inverted { background: var(--ask); color: #fff; }
    .corner.danger, .danger-btn { background: #c93c3c; color: #fff; border: 0; }
    .modal-go { background: var(--fg); color: var(--bg); border: 0; height: 32px; padding: 0 14px; border-radius: 6px; font: inherit; font-size: 13px; cursor: pointer; }
    .danger-btn { height: 32px; padding: 0 14px; border-radius: 6px; font: inherit; font-size: 13px; cursor: pointer; }
    .menu li.off { opacity: .5; cursor: not-allowed; }
    .menu li.off .off-icon { margin-left: auto; font-size: 16px; color: #e05252; }
    .modal-back { position: fixed; inset: 0; z-index: 20; background: rgb(0 0 0 / .78); backdrop-filter: blur(2px); display: flex; align-items: center; justify-content: center; }
    .modal { width: min(440px, calc(100vw - 32px)); padding: 18px 20px; border-radius: 12px; background: var(--card); border: 2px solid rgb(255 255 255 / .9); box-shadow: 0 12px 40px rgb(0 0 0 / .5); }
    .modal h3 { margin: 0 0 8px; font-size: 17px; }
    .modal p { margin: 0 0 16px; font-size: 14px; line-height: 1.45; }
    .modal-buttons { display: flex; justify-content: flex-end; gap: 8px; }
    .modal.agent-settings .settings { margin: 4px 0 16px; }
    /* Colour… : the palette as round swatches (the chosen one ringed), then an agent's "its project's colour". */
    .color-modal h3 { display: flex; align-items: center; gap: 6px; }
    .color-modal .swatches { display: grid; grid-template-columns: repeat(6, 36px); gap: 10px; margin: 10px 0 14px; }
    .swatch-btn { width: 36px; height: 36px; padding: 0; border-radius: 50%; cursor: pointer; background: var(--sw-bg); border: 3px solid var(--sw);
      box-shadow: 0 0 0 2px var(--card); }
    .swatch-btn.on { box-shadow: 0 0 0 2px var(--card), 0 0 0 4px var(--fg); }
    @media (hover: hover) and (pointer: fine) { .swatch-btn:hover { background: var(--sw); } }
    .color-modal .project-color { display: inline-flex; align-items: center; gap: 7px; margin-bottom: 12px; }
    .color-modal p { margin: 0 0 14px; }
    .swatch { flex: none; width: 10px; height: 10px; border-radius: 50%; background: var(--sw); margin-left: auto; }
    .swatch.none { background: none; border: 1.5px solid var(--muted); box-sizing: border-box; }
    .agent-menu li .swatch { margin-left: auto; }
    .project-color .swatch { margin-left: 0; }
    .modal.agent-settings .settings p { margin: 0; }
    /* The fork and Add project forms. */
    .modal.spawn { display: flex; flex-direction: column; gap: 10px; }
    .modal.spawn h3, .modal.spawn p { margin-bottom: 0; }
    .spawn-row { display: grid; grid-template-columns: 104px 1fr; align-items: center; gap: 8px; font-size: 13px; color: var(--muted); }
    .spawn-row input, .spawn-row select { min-width: 0; height: 32px; box-sizing: border-box; padding: 0 8px; border-radius: 6px; border: 1px solid var(--line);
      background: var(--bg); color: var(--fg); font: inherit; font-size: 14px; }
    .spawn-row input:focus, .spawn-row select:focus { outline: none; border-color: var(--fg); }
    .spawn-result .msym { font-size: 15px; }
    .spawn-result { display: flex; align-items: flex-start; gap: 6px; font-size: 13px !important; overflow-wrap: anywhere; }
    .spawn-result .msym { margin-top: 1px; }
    .spawn-out { display: block; margin-top: 2px; color: var(--muted); font: 12px ui-monospace, Menlo, monospace; white-space: pre-wrap; }
    .spawn-result.bad { color: #e05252; white-space: pre-wrap; }
    .modal-go.off { opacity: .4; cursor: default; }
    .chip.add-project { margin-top: 10px; gap: 4px; color: var(--muted); border-style: dashed; }
    .chip.add-project .msym { font-size: 17px; }
    .project-badge.drawing .msym { font-size: 16px; color: var(--muted); animation: stamp-spin 1.2s linear infinite; }
    .modal.add-project { width: min(520px, calc(100vw - 32px)); }
    .ap-label { font-size: 13px; color: var(--muted); margin-bottom: -6px; }
    .ap-path { height: 34px; box-sizing: border-box; padding: 0 8px; border-radius: 6px; border: 1px solid var(--line); background: var(--bg); color: var(--fg);
      font: 13px ui-monospace, Menlo, monospace; min-width: 0; }
    .ap-path:focus { outline: none; border-color: var(--fg); }
    .ap-list { height: min(260px, 36vh); overflow-y: auto; border: 1px solid var(--line); border-radius: 6px; padding: 3px; margin-top: -4px; overscroll-behavior: contain; }
    .ap-row { display: flex; align-items: center; gap: 6px; width: 100%; border: 0; background: none; color: var(--fg); text-align: left; padding: 4px 6px; border-radius: 4px;
      font: 13px ui-monospace, Menlo, monospace; cursor: pointer; }
    .ap-row span:last-child { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .ap-row .msym { font-size: 16px; color: var(--muted); }
    .ap-row.on { background: var(--fg); color: var(--bg); }
    .ap-row.on .msym { color: var(--bg); }
    @media (hover: hover) and (pointer: fine) { .ap-row:not(.on):hover { background: var(--chip); } }
    .ap-empty { color: var(--muted); font-size: 13px !important; padding: 4px 6px; }
    .ap-note { display: flex; align-items: center; gap: 4px; min-height: 18px; font-size: 12px !important; color: var(--muted); overflow-wrap: anywhere; margin-top: -4px !important; }
    .ap-note .msym { font-size: 15px; }
    .ap-note.bad { color: #e05252; }
    .chip-act.off { cursor: default; }
    .chip-act.off .msym { opacity: .4; }
    .view-title { font-size: 26px; margin: 22px 0 0; }
    .view-note { color: var(--muted); margin: 0 0 6px; font-size: 14px; }
    .card.ghost { padding: 0; border: 0; background: none; margin-top: -14px; pointer-events: none; } /* see closeGhosts */
    article { scroll-margin-top: 64px; }
    /* The new-topic box: dashed, and tinted with the chosen agent's colour (the colour the new card will be). */
    .card.starter { background: var(--card-tint, var(--bg)); border-style: dashed; padding: 8px 10px; margin-bottom: 14px; } /* twice the usual gap below it */
    .card.starter .reply { margin-top: 0; }
    .head { display: flex; align-items: flex-start; gap: 8px; min-height: 30px; }
    .head h2 { font-size: 15px; margin: 0; flex: 1; line-height: 24px; padding-top: 4px; }
    /* The title's first line is centred on the 32px corner buttons; every chip in the row sits on the title's
       baseline, so their words line up with the title's (an inline-flex badge's baseline is its text's). */
    .head h2 > * { vertical-align: baseline; }
    .head h2 .kind { margin-right: 6px; }
    .untitled { color: var(--muted); font-style: italic; font-weight: normal; }
    .head h2 .prio { margin-right: 4px; cursor: pointer; }
    .prio.editing { color: var(--fg); border-color: var(--accent); outline: none; box-shadow: 0 0 0 2px color-mix(in srgb, var(--accent) 35%, transparent); }
    .prio { position: relative; }
    .prio-pad { position: absolute; inset: -6px; width: calc(100% + 12px); opacity: 0; font-size: 16px; border: 0; padding: 0; background: transparent; color: transparent; caret-color: transparent; }
    .prio-digit { display: inline-block; width: 1ch; text-align: center; } /* the digit and the edit caret take the same width: editing doesn't resize the badge */
    .prio-caret { animation: prio-blink 1s steps(1) infinite; }
    @keyframes prio-blink { 50% { opacity: 0; } }
    /* Not ".agent": the thread's agent messages already have that class. */
    /* inline-block, not flex: its baseline is then its text's, so "Juniper" sits on the title's baseline. */
    .agent-badge { display: inline-block; vertical-align: 1.5px; line-height: 20px; height: 22px; box-sizing: border-box; font-size: 12px; font-weight: 600;
      padding: 0 7px; border-radius: 5px; background: var(--agent-bg); color: var(--fg); border: 1px solid var(--agent-line); margin-right: 7px; }
    /* A project: icon only (its name is the tooltip). Coloured icons welcome; without one, a folder. */
    .project-badge { display: inline-flex; align-items: center; justify-content: center; width: 22px; height: 22px;
      vertical-align: -5px; margin-right: 7px; color: var(--muted); }
    .project-badge img, .project-badge svg { width: 22px; height: 22px; border-radius: 4px; }
    /* Our own tooltips (no browser ones): any element with data-tip. */
    .tip { position: fixed; z-index: 50; max-width: 320px; padding: 5px 9px; border-radius: 6px; font-size: 12px; line-height: 1.35;
      background: var(--fg); color: var(--bg); pointer-events: none; opacity: 0; transition: opacity .1s; white-space: pre-line; }
    .tip.on { opacity: 1; }
    .title-hit { cursor: pointer; } /* the title and its badges fold the card; the blank rest of the row doesn't */
    /* A long title wraps under its own first line, not back under the badges. */
    .head h2 .title-hit { display: inline-flex; align-items: flex-start; max-width: 100%; vertical-align: top; }
    .head h2 .badges { display: inline-flex; align-items: center; height: 24px; flex: none; }
    .head h2 .badges > * { vertical-align: 0; }
    .head h2 .title-text { min-width: 0; }
    .pick img, .menu img { width: 20px; height: 20px; }
    .picker { position: relative; }
    .pick { height: 32px; display: inline-flex; align-items: center; gap: 5px; border-radius: 6px; border: 1px solid var(--agent-line, var(--line));
      background: var(--agent-bg, var(--bg)); color: var(--fg); font: inherit; font-size: 13px; padding: 0 10px; cursor: pointer; white-space: nowrap; }
    .pick.empty { border-style: dashed; border-color: var(--line); background: none; color: var(--muted); }
    .menu { position: absolute; z-index: 10; top: 36px; left: 0; list-style: none; margin: 0; padding: 4px; min-width: 160px;
      background: var(--card); border: 1px solid var(--line); border-radius: 8px; box-shadow: 0 6px 20px rgba(0,0,0,.3); }
    .menu li { display: flex; align-items: center; gap: 6px; padding: 5px 8px; border-radius: 6px; cursor: pointer; background: var(--agent-bg); }
    .menu li + li { margin-top: 2px; }
    @media (hover: hover) and (pointer: fine) { .menu li:hover { background: color-mix(in srgb, var(--agent-line) 40%, var(--agent-bg)); } }
    @media (hover: hover) and (pointer: fine) { .menu li.off:hover { background: var(--agent-bg); } }
    .menu li.none { color: var(--muted); background: none; }
    @media (hover: hover) and (pointer: fine) { .menu li.none:hover { background: var(--chip); } }
    .starter-head { display: flex; align-items: center; gap: 10px; margin-bottom: 8px; }
    .starter-head h2 { font-size: 15px; margin: 0; }
    .menu .project-badge, .pick .project-badge { margin: 0; width: 20px; height: 20px; }
    .menu .project-badge img, .menu .project-badge svg, .pick .project-badge img, .pick .project-badge svg { width: 20px; height: 20px; }
    .card.starter { border-color: var(--agent-line, var(--line)); }
    .reply button:disabled, .reply button.off { opacity: .4; cursor: not-allowed; }
    /* A snoozed card wears a full-width bar across its top saying until when, in the text colour (white in the
       dark theme, near-black in the light one) with the page colour on it. */
    .snooze-bar { margin: -12px -14px 10px; padding: 4px 14px; border-radius: 8px 8px 0 0; background: var(--fg); color: var(--bg);
      font-size: 12px; font-weight: 600; }
    .card.collapsed .snooze-bar { margin: -4px -14px 4px; }
    .section { font-size: 13px; color: var(--muted); font-weight: 600; margin: 14px 0 0; }
    .when { font-size: 11.5px; color: var(--muted); opacity: .75; white-space: nowrap; }
    .prio { vertical-align: 1.5px; font-size: 11px; padding: 1px 2px 1px 0; border-radius: 4px; border: 1px solid transparent; border-left-width: 0;
      color: var(--muted); white-space: nowrap; font-variant-numeric: tabular-nums; } /* no outline until you edit it */
    .kind { font-size: 11px; text-transform: uppercase; letter-spacing: .04em; padding: 2px 6px; border-radius: 4px;
      background: var(--chip); color: var(--muted); }
    .prio { font-size: 12px; color: var(--muted); }
    /* Reserved so Dismiss / Summarize appear without moving anything. */
    .slot { display: flex; justify-content: flex-end; gap: 6px; } /* the age sits right before the buttons */
    .slot:empty { display: none; }
    /* Same size as the reply box's buttons. */
    .corner, .reply button { height: 32px; padding: 0 12px; font: inherit; font-size: 13px; border-radius: 6px; cursor: pointer; }
    /* Two kinds of button on a card: the main action (Send) filled with the agent's colour; everything else
       (Summarize, Dismiss, Send & dismiss) tonal: no outline, filled with a darker shade of the card's own
       colour, a touch lighter on hover. */
    .card { --btn-tonal: light-dark(color-mix(in srgb, var(--card-tint, var(--card)) 88%, #000), color-mix(in srgb, var(--card-tint, var(--card)) 62%, #000));
      --btn-tonal-hover: light-dark(color-mix(in srgb, var(--card-tint, var(--card)) 80%, #000), color-mix(in srgb, var(--card-tint, var(--card)) 80%, #fff)); }
    .corner { border: 0; background: var(--btn-tonal, var(--chip)); color: var(--fg); }
    @media (hover: hover) and (pointer: fine) { .corner:not(.danger):not(.update):hover, .reply button.quiet:not(.off):hover { background: var(--btn-tonal-hover, var(--chip)); } }
    .corner.update { border: 1px solid var(--accent); color: var(--accent); }
    .head { min-height: 32px; }
    /* Ready to dismiss: a hatched strip across the whole card, like a ticket stub — not a message. */
    /* A plain block (not flex), so its stripes run the card's full width under a floating stamp; only its words wrap around it. */
    .ready { display: block; margin: 8px -14px 4px; padding: 7px 14px;
      border-block: 1px dashed var(--line); font-size: 13px;
      background: repeating-linear-gradient(135deg, transparent 0 7px, color-mix(in srgb, var(--muted) 12%, transparent) 7px 14px); }
    .ready-tag { margin-right: 10px; font-size: 10.5px; font-weight: 700; letter-spacing: .08em; text-transform: uppercase; color: var(--agent-line, var(--accent)); white-space: nowrap; }
    .ready-why { color: var(--fg); }
    /* What the agent is asking you for (--needs-you "<ask>"): a plain bar at the card's bottom until you answer. */
    .needs { display: block; margin: 8px -14px 4px; padding: 7px 14px; font-size: 13px; border-block: 1px solid color-mix(in srgb, var(--agent-line, var(--accent)) 45%, transparent);
      background: color-mix(in srgb, var(--agent-line, var(--accent)) 14%, transparent); }
    .needs-tag { margin-right: 10px; font-size: 10.5px; font-weight: 700; letter-spacing: .08em; text-transform: uppercase; color: var(--agent-line, var(--accent)); white-space: nowrap; }
    .needs-ask { color: var(--fg); font-weight: 600; }
    /* Ready to dismiss: the title row gets the banner's stripes too, edge to edge (the height comes from
       updated(), as --stripe-h: the card's top edge to just below the title row). */
    .card.proposed { background-image: repeating-linear-gradient(135deg, transparent 0 7px, color-mix(in srgb, var(--muted) 12%, transparent) 7px 14px);
      background-size: 100% var(--stripe-h, 0px); background-repeat: no-repeat; }
    .ready-dismiss { float: right; margin: -6px 0 -6px 10px; height: 32px; } /* Send's size; the banner keeps its height */
    .ready.bottom { margin: 10px -14px 0; }
    .body { margin: 8px 0; line-height: 1.45; }
    .edit, .fold { font-size: 12px; background: none; border: 0; color: var(--accent); cursor: pointer; padding: 0; }
    .fold-line { display: flex; gap: 14px; align-items: baseline; margin-top: 4px; }
    .fold-note { font-size: 12px; color: var(--muted); }
    .thread.folded { opacity: .55; border-left: 2px dashed var(--line); padding-left: 8px; margin-bottom: 0; }
    .thread { list-style: none; padding: 0; margin: 8px 0; display: flex; flex-direction: column; gap: 6px; }
    .thread > li { padding: 6px 10px; border-radius: 8px; max-width: 85%; font-size: 14px; min-width: 0; }
    /* Rendered markdown (src/markdown.ts): compact, so a plain message looks as it did as pre-wrap text. */
    .md { overflow-wrap: anywhere; }
    .md > :first-child { margin-top: 0; } .md > :last-child { margin-bottom: 0; }
    .md p, .md ul, .md ol, .md pre, .md blockquote, .md table, .md h1, .md h2, .md h3, .md h4, .md h5, .md h6 { margin: 0 0 .55em; }
    .md li > p, .md li > ul, .md li > ol { margin: 0; }
    .md ul, .md ol { padding-left: 1.4em; } .md ul { list-style: disc; } .md ul ul { list-style: circle; } .md ol { list-style: decimal; }
    .md li + li { margin-top: .15em; }
    .md h1, .md h2, .md h3, .md h4, .md h5, .md h6 { font-weight: 650; line-height: 1.3; }
    .md h1 { font-size: 1.2em; } .md h2 { font-size: 1.12em; } .md h3 { font-size: 1.06em; } .md h4, .md h5, .md h6 { font-size: 1em; }
    .md a { color: var(--accent); text-decoration: underline; text-underline-offset: 2px; }
    .md code { font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; font-size: .88em;
      background: color-mix(in srgb, var(--fg) 8%, transparent); border-radius: 4px; padding: .1em .3em; }
    .md pre { background: color-mix(in srgb, var(--fg) 7%, transparent); border-radius: 6px; padding: 6px 9px;
      overflow-x: auto; white-space: pre; line-height: 1.4; }
    .md pre code { background: none; padding: 0; font-size: .86em; }
    .md blockquote { padding-left: 9px; border-left: 3px solid color-mix(in srgb, var(--fg) 20%, transparent); color: var(--muted); }
    .md hr { border: 0; border-top: 1px solid color-mix(in srgb, var(--fg) 20%, transparent); }
    .md table { display: block; max-width: 100%; overflow-x: auto; border-collapse: collapse; font-size: .93em; }
    .md th, .md td { border: 1px solid color-mix(in srgb, var(--fg) 20%, transparent); padding: 2px 8px; text-align: left; vertical-align: top; overflow-wrap: normal; }
    .md th { font-weight: 600; background: color-mix(in srgb, var(--fg) 5%, transparent); }
    /* The user's words are always neutral; the agent's take its theme (blue for now — per agent later). */
    .thread > li.agent { background: var(--card); align-self: flex-start; }
    .thread > li.user { background: var(--bg); align-self: flex-end; } /* the page's own colour: yours stand apart from the agent's */
    .body-ui { margin: 8px 0; }
    /* A2UI theming. Its borderless (link-style) Button colours itself but not the Text inside it, so
       its label came out in body colour; give it the link colour, as a link. */
    .body-ui, .ask { --a2ui-color-primary: var(--accent); }
    .a2ui-button.a2ui-button-borderless { --_a2ui-text-color: var(--accent); }
    @media (hover: hover) and (pointer: fine) { .a2ui-button.a2ui-button-borderless:hover { text-decoration: underline; } }
    .ask { border-top: 1px solid var(--line); margin-top: 8px; padding-top: 8px; }
    .waiting { font-size: 13px; color: var(--muted); margin: 6px 0; }
    .dots::before { content: '●'; animation: pulse 1.2s infinite; }
    @keyframes pulse { 50% { opacity: .2; } }
    .reply { display: flex; gap: 6px; margin-top: 8px; }
    /* While a card's height animates, its reply box stays pinned to the card's bottom edge and the
       content above is revealed (or hidden) behind it. */
    .card[data-growing] > form.reply { position: absolute; left: 0; right: 0; bottom: 0; margin: 0; padding: 8px 14px 12px;
      background-color: inherit; border-radius: 0 0 9px 9px; z-index: 1; } /* covers the whole strip to the card's edges, in the card's own (maybe dimmed) colour */
    .reply { align-items: flex-end; }
    .reply button { height: 32px; }
    .reply textarea { flex: 1; resize: none; overflow-y: hidden; box-sizing: border-box; font: inherit; line-height: 20px; min-height: 32px; padding: 5px 8px; border-radius: 6px;
      border: 1px solid var(--line); background: var(--bg); color: var(--fg); }
    .reply button { border-radius: 6px; border: 0; padding: 0 12px; background: var(--accent); color: var(--on-accent); cursor: pointer; }
    .reply button.quiet, .corner.quiet { background: var(--btn-tonal, var(--chip)); border: 0; color: var(--fg); }
    /* Phone width: the cards take (nearly) the whole width, and the title row and reply boxes rearrange
       rather than squeeze. Desktop is untouched. */
    @media (width <= 1110px) { /* WIDE */
      .bar-buttons { display: contents; }
      /* The room below the last card lets it scroll up the screen, but never so far that what's left of it
         is hidden under the top bar: at most nine tenths of the window below the bar (--bar-h, see barHeight), less
         main's 14px gap before #bottom-space. */
      .card > .focus-lines { --bar-w: 4.5px; --bar-gap: 1px; } /* 7px to the window's edge: a slim pill in it (over the busy-card outline) */
      :host { padding: 0 7px min(70vh, calc((100vh - var(--bar-h, 0px)) * .9 - 14px)); overflow-x: clip; } /* the teeth would poke past the window's edge */
      .bar { margin: 0 -7px; padding: 10px 7px; gap: 4px; }
      .bar h1 { margin-right: 4px; }
      .fold-all-btn { width: 30px; }
      /* iOS zooms the page into any text field under 16px when it's focused: keep the boxes at 16px here. */
      .card .reply textarea, textarea, input[type="text"], input:not([type]) { font-size: 16px; } /* .card .reply: beats the reply box's own font rule */
      /* Cards: less room between their edge and the messages (8px, not 14), and what's tied to that edge with it. */
      :is(main, .peek-main) > .card:not(.starter):not(.ghost) { padding-left: 8px; padding-right: 8px; }
      .snooze-bar, .card.collapsed .snooze-bar, .ready, .needs { margin-left: -8px; margin-right: -8px; padding-left: 8px; padding-right: 8px; }
      .card[data-growing] > form.reply { padding-left: 8px; padding-right: 8px; }
      /* The corner buttons share the title's line only while the whole title fits beside them; else a line
         of their own below it, still at the right. The badges may wrap, and the title drops under them when
         they leave it less than ~12em (beside them, it still hangs under its own first line). */
      .head { flex-wrap: wrap; row-gap: 6px; }
      .head h2 { flex: 1 1 auto; min-width: 0; }
      .slot { margin-left: auto; }
      .head h2 .title-hit { flex-wrap: wrap; }
      .head h2 .badges { flex: 0 1 auto; flex-wrap: wrap; height: auto; min-height: 24px; row-gap: 4px; }
      .head h2 .title-text { flex: 1 1 12em; }
      .head h2 .title-text.short { flex-basis: auto; } /* a short title (or 'Choosing a title…') stays beside the badges whenever it fits whole */
      .card > .stamp-btn, .card > .stamp, .card > .stamp-btn .stamp { width: 40px; height: 40px; }
      .card > .stamp-btn, .card > .stamp { margin: -4px -4px 4px 8px; }
      /* A reply box with something in it: the text gets the whole width, the buttons a line below it. */
      .reply[data-text] { flex-wrap: wrap; justify-content: flex-end; }
      .reply[data-text] textarea { flex-basis: 100%; }
      .bar .side-filters, .main-note { display: none; }
      /* The top bar is one row, always shown: the logo and the board's name (in the app, the board's name;
         either cut short with an ellipsis rather than wrapping), or the filter that's on, then the buttons. */
      .bar { flex-wrap: nowrap; }
      .bar h1 { flex: 1 1 0; min-width: 0; }
      .bar h1 .title-name { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
      .bar .spacer { display: none; }
      /* A filter that's on, or the Dismissed page's name, takes the board name's place, right of the logo. */
      .bar:has(.filter-title, .page-title) .title-name { display: none; }
      .bar:has(.filter-title, .page-title) .board-title { flex: none; }
      .filter-title { gap: 2px; font-size: 15px; }
      .filter-name { display: flex; align-items: center; min-width: 0; height: 30px; padding: 0 4px 0 0; border: 0; background: none;
        color: var(--fg); font: inherit; cursor: pointer; }
      .filter-name .project-badge { flex: none; margin-right: 6px; }
      .filter-name > .chip-name { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-weight: 600; }
      .filter-name .agent-badge { display: flex; align-items: center; min-width: 0; height: 26px; line-height: 24px; font-size: 14px; margin: 0; padding: 0 8px; }
      .filter-name .agent-badge .chip-name { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
      .filter-x { flex: none; width: 28px; height: 28px; padding: 0; border: 0; border-radius: 50%; background: none; color: var(--muted);
        display: grid; place-items: center; cursor: pointer; }
      @media (hover: hover) and (pointer: fine) { .filter-x:hover { background: var(--card); color: var(--fg); } }
      .filter-x .msym { font-size: 20px; }
      /* The Dismissed page says so: its name in the bar (in place of the board's), and every card on it has a
         thick dashed border (not the thin dashed busy-card outline). */
      .page-title { font-size: 17px; gap: 7px; min-width: 0; white-space: nowrap; overflow: hidden; }
      .page-title-icon { display: flex; flex: none; }
      .page-title-icon svg { width: 22px; height: 22px; }
      :is(main, .peek-main).dismissed-page > .card:not(.ghost) { border: 3px dashed color-mix(in srgb, var(--muted) 75%, var(--bg)); }
      /* Swiping between the pages (setupSwipe): sideways is ours, up and down the browser's. */
      .page { touch-action: pan-y pinch-zoom; }
      /* The page coming in, mid-swipe: a copy of its column, fixed under the top bar, scrolled where it was. */
      .peek { position: fixed; inset: 0; z-index: 4; overflow: hidden; background: var(--bg); pointer-events: none; transform: translateX(100%); }
      .peek.left { transform: translateX(-100%); }
      .peek-col { max-width: 760px; margin: 0 auto; padding: 0 7px; }
      .peek-bar-room { height: var(--bar-h, 0px); }
    }
    /* Desktop: the top bar is a left sidebar (fixed, full height, scrolling on its own): logo and name, the
       buttons, then the filter list, always shown (so no funnel). The cards column stays centred in the room
       to its right: the sidebar's width is added to the host's left padding, and the auto margins centre the
       lot. Phone width keeps the top bar (above). */
    @media (width > 1110px) { /* WIDE */
      :host { --side: 290px; padding-left: calc(var(--side) + 30px); }
      .bar { position: fixed; top: 0; bottom: 0; left: 0; width: var(--side); box-sizing: border-box; margin: 0; padding: 16px 14px 24px;
        align-content: flex-start; gap: 4px; overflow-y: auto; overscroll-behavior: contain; border-bottom: 0; border-right: 1px solid var(--line); }
      .bar h1 { flex-basis: 100%; margin: 0 0 10px 2px; }
      /* The buttons float in the window's top-right corner, like the phone's menu button. */
      .bar-buttons { position: fixed; top: 12px; right: 16px; z-index: 6; display: flex; gap: 4px; padding: 3px; border-radius: 9px;
        background: color-mix(in srgb, var(--bg) 88%, transparent); }
      .bar .spacer, .bar .locked, .filter-title { display: none; } /* the sidebar is the Agents screen here */
      .logo-btn { pointer-events: none; width: auto; height: auto; margin: 0; background: none !important; } /* just the logo */
      /* The no-key strip heads the cards column, sticky so a fresh visit (scrolled past the headroom) still shows it. */
      .main-note { position: sticky; top: 0; z-index: 5; padding: 14px 0 8px; background: var(--bg); }
      .main-note .locked { margin: 0; }
      article { scroll-margin-top: 16px; } /* no top bar to clear */
    }
  `;
}
customElements.define('topic-board', TopicBoard);
