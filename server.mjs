// Topic board server: one board of topic cards that an agent curates and the user answers.
//
// The browser gets the whole state and live updates (SSE). The user acts through /api/user/*.
// The agent acts through /api/agent/* and hears the user through a long-poll inbox
// (/api/agent/inbox) — see tools/board.mjs, the agent's CLI.
//
// Rule the server keeps, not the agent: nothing the agent does moves or removes a card the user
// may be reading. New cards wait behind "N new", reorders and dismissals are proposals, and
// content edits are held until the user takes them.
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { execFile, execFileSync, spawn } from 'node:child_process';

export const PORT = Number(process.env.BOARD_PORT || 48231);
const ROOT = path.dirname(fileURLToPath(import.meta.url));
// The board's data lives outside the code, so updating or reinstalling the plugin keeps it.
// BOARD_DATA: another data folder (the smoke test runs a private board this way).
const DATA_DIR = process.env.BOARD_DATA || path.join(os.homedir(), '.card-mode');
const DATA = path.join(DATA_DIR, 'board.json');
fs.mkdirSync(DATA_DIR, { recursive: true });

// Every API call carries this token (header `x-card-mode-token`, or `?t=` where a header can't go:
// the event stream, images). A web page you visit can reach 127.0.0.1 too, but can't know the token,
// so it can neither post as you nor read the board. Made once; delete the file to change it.
const TOKEN_FILE = path.join(DATA_DIR, 'token');
if (!fs.existsSync(TOKEN_FILE)) fs.writeFileSync(TOKEN_FILE, crypto.randomBytes(24).toString('hex') + '\n', { mode: 0o600 });
const TOKEN = fs.readFileSync(TOKEN_FILE, 'utf8').trim();

// Settings (`board config`): `lan: true` offers the board to a phone, through Tailscale (see tailnetAddresses).
const CONFIG_FILE = path.join(DATA_DIR, 'config.json');
const config = (() => { try { return JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8')); } catch { return {}; } })();
// The settings the Settings panel shows. `restart`: the server must restart to take it up. Settings are
// on/off, except `kind: 'agent'`: an agent's key, or null for nobody; `kind: 'choice'`: one of `choices`
// ([value, label, tip]), `default` until set; and `kind: 'text'`: a line of text, `default` until set (null resets).
const SETTINGS = {
  lan: { label: 'Reachable from my phone (through Tailscale)', restart: false },
  cardIcons: { label: 'Stamp each card with a small symbol (uses Claude)', restart: false },
  teeth: { label: 'Show scroll-lock teeth (beside what the board is holding still)', restart: false },
  bugAgent: { label: 'Send bug reports to', restart: false, kind: 'agent' },
  spawnMode: { label: 'Permission mode', restart: false, kind: 'choice', default: 'bypassPermissions', // Claude Code's --permission-mode for every agent the board starts ('': its own default)
    choices: [['', 'Ask', 'Claude Code asks before risky steps (its own default)'], ['acceptEdits', 'Accept edits', 'File edits without asking; commands still ask'],
      ['auto', 'Auto', 'A classifier approves or refuses each step'], ['bypassPermissions', 'Bypass', 'Never asks (bypassPermissions)']] },
  // Decker and Follow are on unless turned off (the bar's bullhorn and walking person). Until Dec 2026 they were
  // opt-in, as `decker` and `follow`: those old keys are dropped (from the file at the next write), so both
  // came back on once.
  deckerMuted: { label: 'Mute Decker, the voice receptionist (the bullhorn button): it tells you what comes in and reads cards aloud (needs Voice Operator)', restart: false },
  helpersDir: { label: 'Helpers folder', restart: false, kind: 'text', default: '~/decker-helpers' }, // where Decker's ask_helper runs (decker/helper.mjs), made if missing
  followOff: { label: 'Don\'t follow Decker (the walking-person button): pages stay put instead of jumping to the card it is talking about', restart: false },
};
delete config.decker; delete config.follow;
const isChoice = (key, v) => SETTINGS[key].choices.some(([c]) => c === v);
const settingValue = (key) => SETTINGS[key].kind === 'agent' ? (typeof config[key] === 'string' ? config[key] : null)
  : SETTINGS[key].kind === 'text' ? (typeof config[key] === 'string' && config[key].trim() ? config[key] : SETTINGS[key].default)
  : SETTINGS[key].kind === 'choice' ? (isChoice(key, config[key]) ? config[key] : SETTINGS[key].default) : config[key] === true;
// Per-agent settings. Each entry is BOTH a row in an agent's own Settings… (its ⋯ menu in the filter list) and a
// default under Settings → New agents (config.json `agentDefaults`), copied into an agent when it first registers;
// changing a default never touches agents already on the board. Adding an entry here is all it takes: no second
// place to edit. Like a `kind: 'choice'` setting: `choices` ([value, label, tip]), `default` until set, and `help`
// (shown under it). Values are kept on the agent in board.json (`settings`).
const AGENT_SETTINGS = {
  autoCompactEarly: { label: 'Auto-compact early', kind: 'choice', default: 0,
    choices: [[0, 'Off — Claude Code decides', 'Only Claude Code\'s own auto-compact'],
      ...[9, 8, 7, 6, 5, 4, 3, 2, 1].map((n) => [n * 100000, `${n * 100}k`, `Compact once its context passes ${n * 100}k tokens`])],
    help: 'Card Mode compacts this agent once its context passes the number (checked after each turn); Claude Code\'s own auto-compact still applies at its usual point.' },
  // `ownedOnly`: means something only for agents the board started (spawned.json); the page shows it disabled for others.
  autoSleep: { label: 'Auto-sleep after 60 idle minutes', kind: 'choice', default: true, ownedOnly: true,
    choices: [[true, 'On', 'Card Mode closes its session after an idle hour and resumes it when something arrives for it'],
      [false, 'Off', 'Its session stays open however long it idles']],
    help: 'Idle: no turn running, no working line on its cards, nothing unread, no prompt in its terminal, no compact. Asleep, its session is closed; your next card or reply, a message, or Wake in its ⋯ menu resumes it (claude --resume).' },
};
const isAgentChoice = (key, v) => Object.hasOwn(AGENT_SETTINGS, key) && AGENT_SETTINGS[key].choices.some(([c]) => c === v);
const agentDefault = (key) => (isAgentChoice(key, config.agentDefaults?.[key]) ? config.agentDefaults[key] : AGENT_SETTINGS[key].default);
const agentDefaults = () => Object.fromEntries(Object.keys(AGENT_SETTINGS).map((key) => [key, agentDefault(key)]));
const agentSettingsTable = (value) => Object.entries(AGENT_SETTINGS).map(([key, s]) => ({ key, ...s, ...(value ? { value: value(key) } : {}) }));
const VERSION = JSON.parse(fs.readFileSync(path.join(ROOT, '.claude-plugin', 'plugin.json'), 'utf8')).version;
// Running as the login service (launchd sets this in the service's environment).
const AS_SERVICE = process.env.CARD_MODE_SERVICE === '1';
const PLIST = path.join(os.homedir(), 'Library', 'LaunchAgents', 'com.card-mode.board.plist');

// The Tailscale CLI's JSON answer to `args` (the CLI on PATH, else the macOS app's own), or undefined.
async function tailscaleJson(args) {
  const read = (cmd) => new Promise((resolve) => execFile(cmd, args, { timeout: 5000, maxBuffer: 1 << 20 },
    (err, stdout) => { try { resolve(err ? undefined : JSON.parse(stdout)); } catch { resolve(undefined); } }));
  let got = await read('tailscale');
  if (got === undefined && process.platform === 'darwin') got = await read('/Applications/Tailscale.app/Contents/MacOS/Tailscale');
  return got;
}

// This computer's Tailscale control server, when it isn't Tailscale's own (Headscale, say): null otherwise, or
// when there's no Tailscale CLI. Read once from `tailscale debug prefs` (ControlURL); a failed read is tried
// again a minute later. Only the server's address, never a key.
const DEFAULT_CONTROL = 'https://controlplane.tailscale.com';
let tsControl; // { url: string | null, at: number }
async function tailscaleControl() {
  if (tsControl && (tsControl.ok || Date.now() - tsControl.at < 60000)) return tsControl.url;
  const prefs = await tailscaleJson(['debug', 'prefs']);
  const got = prefs === undefined ? undefined : prefs.ControlURL ?? null;
  const url = typeof got === 'string' && got.replace(/\/+$/, '') !== DEFAULT_CONTROL && /^https?:\/\//.test(got) ? got.replace(/\/+$/, '') : null;
  tsControl = { url, ok: got !== undefined, at: Date.now() };
  return url;
}

// The board only ever listens on 127.0.0.1: plain HTTP carrying the token must never reach a café's Wi-Fi.
// A phone reaches it through Tailscale, which forwards the tailnet's port to loopback (tailnet only, not Funnel):
//   tailscale serve --bg --tcp 48231 tcp://127.0.0.1:48231
// Every forwarded request then arrives from 127.0.0.1, so nothing here may trust loopback: the token is the only
// gate, for every caller alike. tailnetAddresses: this computer's Tailscale IPv4s (100.64.0.0/10), for the QR code.
const tailnetAddresses = () => Object.values(os.networkInterfaces()).flat()
  .filter((a) => a && a.family === 'IPv4' && !a.internal)
  .map((a) => a.address).filter((ip) => { const [x, y] = ip.split('.').map(Number); return x === 100 && y >= 64 && y < 128; });
// Whether Tailscale forwards the tailnet's PORT here (the command above): true / false, or null when unknown (no CLI).
async function tailnetForward() {
  const st = await tailscaleJson(['serve', 'status', '--json']);
  if (st === undefined) return null;
  return st?.TCP?.[PORT]?.TCPForward === `127.0.0.1:${PORT}`;
}

// ---------- state ----------
let state = load();
// Agents: a name, and a colour only when the user gave it one (no icons: only projects have those). Cards belong to
// one; older cards were Juniper's.
state.agents ??= {};
for (const a of Object.values(state.agents)) delete a.icon; // agents once had icons (~/.card-mode/icons/<key>.png, left alone)
for (const c of state.cards) c.agent ??= 'juniper';
// Cards from before `seenThrough`: take everything already said as read, unless it's still queued.
for (const c of state.cards) {
  if ('seenThrough' in c) continue;
  const queued = new Set(state.inbox.filter((e) => e.card === c.id && e.msg).map((e) => e.msg));
  const all = [...(c.history ?? []), ...(c.thread ?? [])].filter((m) => !queued.has(m.id));
  c.seenThrough = all.at(-1)?.id ?? null;
}
// The old scale (0–100, higher first) becomes P-numbers (lower first).
if (!state.pScale) {
  for (const c of state.cards) {
    c.priority = Math.min(10, Math.max(4, Math.round(10 - (c.priority ?? 50) / 15)));
    c.proposedPriority = null;
  }
  state.pScale = true;
}
// Colours (the page's THEMES): every project has one; an agent has one only when the user set it, else it wears its
// project's (effectiveColor). Agents never choose: register ignores a colour.
// Order matters only for a new project's pick on a tie (freshColor): the first six were the original palette.
const COLORS = ['blue', 'green', 'purple', 'orange', 'pink', 'teal', 'red', 'amber', 'lime', 'cyan', 'indigo', 'brown'];
const isColor = (c) => COLORS.includes(c);
// Every project known by name (its record, an agent's, a card's).
const projectNames = () => new Set([...Object.keys(state.projects ?? {}), ...Object.values(state.agents).map((a) => a.project),
  ...state.cards.map((c) => c.project)].filter((p) => typeof p === 'string' && p));
// A new project's colour: the one fewest projects have (in palette order on a tie), so it differs where it can.
function freshColor() {
  const n = Object.fromEntries(COLORS.map((c) => [c, 0]));
  for (const p of Object.values(state.projects ?? {})) if (isColor(p.color)) n[p.color]++;
  return COLORS.reduce((best, c) => (n[c] < n[best] ? c : best));
}
// Gives every project a record and a colour (a new one, from an agent's or a card's --project, a spawn or Add
// project, too). Returns whether it changed anything.
function colorProjects() {
  let dirty = false;
  for (const name of projectNames()) {
    if (isColor(state.projects?.[name]?.color)) continue;
    state.projects ??= {};
    state.projects[name] = { ...state.projects[name], name, color: freshColor() };
    dirty = true;
  }
  return dirty;
}
const effectiveColor = (a) => (a ? (isColor(a.color) ? a.color : state.projects?.[a.project]?.color) : undefined);
const migrated = []; // what the one-time colour move did, for events.log (note() comes later)
// Once: agents used to pick their own colours. Each project takes its longest-standing agent's (the first on the board)
// and that agent's is cleared to follow it; the project's other agents keep theirs as set by the user (unless it's
// the same). Projects with no agents get a fresh colour (colorProjects).
if (!state.projectColors) {
  state.projects ??= {};
  for (const name of projectNames()) {
    if (isColor(state.projects[name]?.color)) continue;
    const mine = Object.values(state.agents).filter((a) => a.project === name && isColor(a.color));
    if (!mine.length) continue;
    const color = mine[0].color;
    state.projects[name] = { ...state.projects[name], name, color };
    for (const a of mine) if (a.color === color) delete a.color;
    migrated.push(`project ${name} takes ${mine[0].key}'s colour, ${color}${mine.length > 1 ? `; ${mine.filter((a) => a.color).map((a) => `${a.key} keeps ${a.color}`).join(', ')}` : ''}`);
  }
  for (const a of Object.values(state.agents)) if (a.color !== undefined && !a.project && !isColor(a.color)) delete a.color;
  colorProjects();
  state.projectColors = true;
  migrated.push('agents now wear their project\'s colour unless the user gives them one');
}
function load() {
  try { return JSON.parse(fs.readFileSync(DATA, 'utf8')); }
  catch { return { seq: 1, cards: [], inbox: [], order: [] }; }
}
function save() {
  fs.mkdirSync(path.dirname(DATA), { recursive: true });
  fs.writeFileSync(DATA, JSON.stringify(state, null, 1));
}
const id = (p) => `${p}${state.seq++}`;
const now = () => new Date().toISOString();
const agentKey = (name) => String(name || '').toLowerCase().replace(/[^a-z0-9-]/g, '');
const card = (cid) => state.cards.find((c) => c.id === cid);
// An agent's own value of a per-agent setting (AGENT_SETTINGS); agents from before it have the table's default.
const agentSetting = (k, key) => { const v = state.agents[k]?.settings?.[key]; return isAgentChoice(key, v) ? v : AGENT_SETTINGS[key].default; };

// What the browser sees. `order` is the order the user is reading in; it changes only when the
// user takes "new cards" or "reorder".
function publicState() {
  const agents = state.agents;
  // The last 10 dismissed, newest first: shown collapsed at the bottom, revived by a reply.
  const dismissed = state.cards.filter((c) => c.dismissed).sort((a, b) => (b.dismissedAt ?? '').localeCompare(a.dismissedAt ?? '')).slice(0, 50);
  // color: the colour it wears (its own, else its project's; none: neutral); ownColor: its own, when the user set one.
  const agentsOut = Object.fromEntries(Object.entries(agents).map(([k, a]) => [k, { ...a, color: effectiveColor(a), ...(isColor(a.color) ? { ownColor: a.color } : {}), status: agentStatus(k), lastSeen: new Date(liveOf(k).seen).toISOString(),
    ...((liveOf(k).context ?? a.context) !== undefined ? { context: liveOf(k).context ?? a.context } : {}),
    ...(liveOf(k).compact ? { compact: liveOf(k).compact.phase } : {}), ...(liveOf(k).compactError ? { compactError: liveOf(k).compactError.text } : {}),
    ...(asking(k) ? { asking: { tool: liveOf(k).asking.tool, ...(liveOf(k).asking.summary ? { summary: liveOf(k).asking.summary } : {}), since: new Date(liveOf(k).asking.since).toISOString() } } : {}),
    ...(liveOf(k).waking ? { waking: true } : {}), ...(liveOf(k).sleeping ? { sleeping: true } : {}), ...(liveOf(k).wakeError ? { wakeError: liveOf(k).wakeError.text } : {}) }]));
  // owned: the board started it (its session is in the spawner's registry), so the page offers to kill it;
  // attach: how to reach its terminal, from the same registry.
  const spawnedBy = spawnedSessions();
  for (const a of Object.values(agentsOut)) if (a.session && spawnedBy.has(a.session)) { a.owned = true; if (spawnedBy.get(a.session).attach) a.attach = spawnedBy.get(a.session).attach; }
  return { cards: state.cards.filter((c) => !c.dismissed), order: state.order, dismissed, agents: agentsOut, projects: state.projects ?? {}, filterOrder: state.filterOrder ?? { projects: [], agents: {} }, home: os.homedir(),
    settings: { cardIcons: config.cardIcons === true, teeth: config.teeth === true, bugAgent: settingValue('bugAgent'), deckerMuted: config.deckerMuted === true, followOff: config.followOff === true },
    deckerAway: deckerAway(),
    deckerState: deckerState(),
    agentSettings: agentSettingsTable(),
    stamping: [...drawing],
    projectIcons: [...iconing],
    ...(deckerFocus && Date.now() - deckerFocus.at < FOCUS_MS ? { deckerFocus: { card: deckerFocus.card, at: new Date(deckerFocus.at).toISOString(),
      age: Date.now() - deckerFocus.at, sinceAge: Date.now() - deckerFocus.since, intent: deckerFocus.intent } } : {}),
    starting: [...starting.values()].map(({ key, name, project, at }) => ({ key, name, ...(project ? { project } : {}), at: new Date(at).toISOString() })) };
}

// ---------- live updates ----------
const streams = new Set();
// Development: the page reloads itself when its files change or this server restarts (BOOT changes).
const BOOT = String(Date.now());
let reloadTimer;
for (const f of ['app.js', 'index.html']) {
  fs.watchFile(path.join(ROOT, 'public', f), { interval: 300 }, () => {
    clearTimeout(reloadTimer);
    reloadTimer = setTimeout(() => {
      // Not while a git merge has left conflict markers in the built page: reloading into that is a blank page.
      try { if (/^<{7} /m.test(fs.readFileSync(path.join(ROOT, 'public', 'app.js'), 'utf8'))) return; } catch {}
      for (const res of streams) res.write('event: reload\ndata: {}\n\n');
    }, 150);
  });
}
function changed() {
  colorProjects();
  save();
  drawIcons();
  broadcast();
}
function broadcast() {
  if (colorProjects()) save(); // a project that just appeared (a spawn's, say) gets its colour before anyone sees it
  feedDiff();
  trackWorking();
  const data = `data: ${JSON.stringify(publicState())}\n\n`;
  for (const res of streams) res.write(data);
}

// ---------- the user's feed ----------
// What changed on the board, as typed events, for a client on the user's side (Decker, the voice
// receptionist): /api/feed?since=N&boot=B&wait=S, `board feed`. Worked out by comparing the board before and
// after every broadcast, so every path that changes the board is covered without each having to announce
// itself. Who did it follows from what changed (only agents write agent messages, set needs or working lines,
// propose; only the user dismisses, sets priorities, takes updates). In memory: numbered from 1 per server
// start (`boot`); a client that comes back with another boot, or from before the oldest kept event, is told
// to `reset` (read the board afresh).
const FEED_KEEP = 2000;
const FEED_TEXT_MAX = 4000;
const feed = { seq: 0, events: [], waiters: [], cards: null, agents: null };
// An event for the user side that no state diff shows (an agent's answer to Decker: /api/agent/message to "decker").
function feedPush(e) {
  feed.events.push({ seq: ++feed.seq, at: new Date().toISOString(), ...e });
  if (feed.events.length > FEED_KEEP) feed.events.splice(0, feed.events.length - FEED_KEEP);
  while (feed.waiters.length) feed.waiters.shift()();
}
const clip = (s) => { s = String(s ?? ''); return s.length > FEED_TEXT_MAX ? { text: s.slice(0, FEED_TEXT_MAX), truncated: true } : { text: s }; };
// Where a card stands, in one word: what the user would want to hear first.
const cardStatus = (c) => c.needs ? 'needs-you' : c.waiting ? 'waiting-on-agent' : c.working ? 'working' : c.dismissProposal ? 'done' : null;
const cardView = (c) => ({ dismissed: !!c.dismissed, title: c.title, body: c.body, kind: c.kind, priority: c.priority, priorityLocked: !!c.priorityLocked, proposedPriority: c.proposedPriority,
  needs: c.needs, working: c.working ?? null, dismissProposal: c.dismissProposal?.reason ?? (c.dismissProposal ? '' : null), pendingEdit: c.pendingEdit,
  ask: c.ask ? (c.ask.answered ? 'answered' : 'open') : null, summarizing: !!c.summarizing, snooze: c.snooze?.until ?? null, agent: c.agent,
  msgs: [...(c.history ?? []), ...(c.thread ?? [])].map((m) => m.id) });
const agentView = (k) => { const a = state.agents[k], l = live.get(k);
  return { name: a.name, project: a.project ?? null, session: a.session ?? null, status: agentStatus(k),
    asking: asking(k) ? { tool: l.asking.tool, ...(l.asking.summary ? { summary: l.asking.summary } : {}) } : null }; };
function feedSnapshot() {
  return { cards: new Map(state.cards.map((c) => [c.id, cardView(c)])), agents: new Map(Object.keys(state.agents).map((k) => [k, agentView(k)])) };
}
function feedDiff() {
  const now = feedSnapshot();
  if (!feed.cards) { Object.assign(feed, now); return; }
  const out = [];
  const about = (c) => ({ card: c.id, title: c.title, agent: c.agent ?? null, ...(c.agent && state.agents[c.agent] ? { agentName: state.agents[c.agent].name } : {}) });
  // Agents first: a new agent is introduced before its first card.
  for (const [k, a] of now.agents) {
    const was = feed.agents.get(k);
    if (!was) {
      const from = a.session && [...feed.agents].find(([ok, oa]) => !now.agents.has(ok) && oa.session === a.session)?.[0];
      out.push(from ? { type: 'agent-renamed', agent: k, from, name: a.name } : { type: 'agent-new', agent: k, name: a.name, project: a.project, status: a.status });
      continue;
    }
    if (was.status !== a.status || JSON.stringify(was.asking) !== JSON.stringify(a.asking)) out.push({ type: 'agent-status', agent: k, name: a.name, status: a.status, was: was.status, ...(a.asking ? { asking: a.asking } : {}) });
  }
  for (const [k, a] of feed.agents) if (!now.agents.has(k) && !out.some((e) => e.type === 'agent-renamed' && e.from === k)) out.push({ type: 'agent-forgotten', agent: k, name: a.name });
  for (const c of state.cards) {
    const was = feed.cards.get(c.id), v = now.cards.get(c.id);
    if (!was) {
      out.push({ type: 'card-new', ...about(c), by: c.byUser ? 'user' : 'agent', kind: c.kind, priority: c.priority, status: cardStatus(c), needs: c.needs,
        working: c.working ?? null, dismissed: !!c.dismissed, ...(c.body ? { body: clip(c.body).text } : {}),
        ...(c.thread.length ? { msgs: c.thread.map((m) => ({ msg: m.id, by: m.role, ...clip(m.text) })) } : {}) });
      continue;
    }
    // New messages, in order (ids survive the thread folding into the history).
    const seen = new Set(was.msgs);
    const all = [...(c.history ?? []), ...(c.thread ?? [])];
    for (const m of all) if (!seen.has(m.id)) out.push({ type: 'message', ...about(c), by: m.role, msg: m.id, ...clip(m.text), ...(m.structured ? { structured: m.structured } : {}), status: cardStatus(c) });
    if (was.dismissed !== v.dismissed) out.push({ type: v.dismissed ? 'dismissed' : 'revived', ...about(c) });
    // Everything else that changed, with its new value.
    const changes = {};
    for (const f of ['title', 'body', 'kind', 'priority', 'proposedPriority', 'needs', 'working', 'dismissProposal', 'ask', 'summarizing', 'snooze', 'agent']) {
      if (was[f] !== v[f]) changes[f] = f === 'body' ? clip(v[f]).text : v[f];
    }
    if (JSON.stringify(was.pendingEdit) !== JSON.stringify(v.pendingEdit)) {
      const p = v.pendingEdit;
      // The proposed update (an A2UI body is only named), or null: taken (its fields are in `changes`) or dropped.
      changes.pendingEdit = p ? { ...(p.title !== undefined && { title: p.title }), ...(p.body !== undefined && { body: clip(p.body).text }),
        ...(p.kind !== undefined && { kind: p.kind }), ...(p.bodyUi && { bodyUi: true }) } : null;
    }
    if (Object.keys(changes).length) out.push({ type: 'card-changed', ...about(c), changes, status: cardStatus(c) });
  }
  for (const [cid, was] of feed.cards) if (!now.cards.has(cid)) out.push({ type: 'deleted', card: cid, title: was.title, agent: was.agent ?? null });
  Object.assign(feed, now);
  if (!out.length) return;
  const at = new Date().toISOString();
  for (const e of out) feed.events.push({ seq: ++feed.seq, at, ...e });
  if (feed.events.length > FEED_KEEP) feed.events.splice(0, feed.events.length - FEED_KEEP);
  while (feed.waiters.length) feed.waiters.shift()();
}
// A keepalive on every page's stream. A connection that dies quietly (a laptop or phone asleep, a network
// change) never errors on the page; hearing nothing for a while is how the page knows to reconnect.
setInterval(() => { for (const res of streams) res.write('event: ping\ndata: \n\n'); }, Number(process.env.BOARD_PING_MS || 15000)).unref();

// ---------- agents: alive or not ----------
// An agent's listener (`board next`) long-polls its inbox, back to back: that's its heartbeat. Connected
// while a poll is open, one ended under a minute ago, or it was handed events in the last 5 minutes (it's
// working on them); otherwise disconnected. A connected agent that has left a message of yours unread for
// 2 minutes is unresponsive.
// Disconnected agents with no open cards are forgotten after 10 minutes; `board leave` says goodbye now.
// An agent whose session is showing a prompt in its terminal (a permission dialog, an app-access request, an MCP
// form) is `asking`: it isn't gone or ignoring you, it's waiting for you to answer there. The hooks module says
// so (/api/agent/permission) and repeats it every 30s while the prompt is up; unrepeated for 90s (the session
// closed with the prompt open, or the board restarted), it lapses.
const live = new Map(); // agent key -> { polls, seen (ms), acted (ms), context (tokens), compact, compactError, asking }
const STARTED = Date.now();
const ASKING_LAPSE_MS = Number(process.env.BOARD_ASKING_LAPSE_MS || 90000);
// Agents the board has just started (/api/user/spawn) that haven't registered yet: the page shows each as a
// placeholder under its project at once. Gone when that key registers, or after STARTING_MS (the session never
// joined). In memory only: after a board restart they're simply not shown (the agents still join).
const starting = new Map(); // agent key -> { key, name, project, at (ms) }
const STARTING_MS = Number(process.env.BOARD_STARTING_MS || 3 * 60000);
// The card Decker is talking about (/api/user/focus, each card it speaks of or acts on): every page draws closing-in
// lines beside it, and pages with Follow on (setting `follow`) jump to it. In memory only. `since`: when this card
// became the focus (a repeat reference keeps it, so the lines don't close in again); `at`: the latest reference.
// Shown for FOCUS_MS after `at`; the page counts down from `age` (no clock skew between machines). `intent`: why
// (mention; reply or dismiss: Decker is about to, so a following page shows the card first, for a reply with its
// reply box at the bottom of the screen so the message is seen arriving).
let deckerFocus = null; // { card, since (ms), at (ms), intent }
const FOCUS_INTENTS = ['mention', 'reply', 'dismiss'];
const FOCUS_MS = 5 * 60000;
const liveOf = (k) => live.get(k) ?? live.set(k, { polls: 0, seen: STARTED, acted: STARTED }).get(k);
// A compact for agent k, queued until its session's hooks module takes it (GET /api/agent/compact): the compact
// button's (/api/user/compact) and Auto-compact early's alike. `auto`: Auto-compact early asked.
function queueCompact(k, why, auto = false) {
  const l = liveOf(k);
  l.compact = { id: id('x'), at: Date.now(), phase: 'queued', ...(auto ? { auto: true } : {}) };
  delete l.compactError;
  idleReset(k, 'a compact was asked for');
  note(why);
  broadcast();
}
// Auto-compact early (the agent's `autoCompactEarly`): decided when the session reports its size after each main
// turn (/api/agent/context; the hooks module then takes it at once, between turns). Loop guards, in memory:
// `autoSpent` once it has asked, until a report at or under the threshold (a compact that leaves it above, or one
// the user called off, isn't asked for again); a failed or abandoned auto compact backs off for AUTO_BACKOFF_MS.
const AUTO_BACKOFF_MS = Number(process.env.BOARD_AUTO_COMPACT_BACKOFF_MS || 10 * 60000);
function autoCompact(k, tokens) {
  const limit = agentSetting(k, 'autoCompactEarly'), l = liveOf(k);
  if (!limit || tokens <= limit) { delete l.autoSpent; return; }
  if (l.autoSpent || l.compact || Date.now() < (l.autoBackoff ?? 0)) return;
  l.autoSpent = true;
  queueCompact(k, `auto-compact asked for ${k}: ${Math.round(tokens / 1000)}k tokens, past its ${limit / 1000}k`, true);
}
// A compact ended without compacting (an error, or given up on): an auto one backs off before asking again.
function compactFailed(l) {
  if (l.compact?.auto) { l.autoBackoff = Date.now() + AUTO_BACKOFF_MS; delete l.autoSpent; }
  delete l.compact;
}
const asking = (k) => { const a = live.get(k)?.asking; return !!a && Date.now() - a.heard < ASKING_LAPSE_MS; };
function agentStatus(k) {
  const l = liveOf(k), t = Date.now();
  if (state.agents[k]?.asleep) return 'asleep'; // put to sleep by the board (auto-sleep): not gone, wakes on demand
  if (l.left) return 'disconnected';
  if (asking(k)) return 'asking';
  // (after handing it events, give it 5 minutes to work before expecting its listener back)
  if (!l.polls && t - Math.max(l.seen, l.acted) > 60000 && t > (l.busyUntil ?? 0)) return 'disconnected';
  // Something you sent has sat unread in its inbox for 2 minutes: it isn't picking up. (Read but not yet
  // answered is just an agent at work.)
  // (The board's own reminders and other agents' messages don't count: an agent deep in a long job hasn't stopped
  // listening to you.)
  const stuck = state.inbox.some((e) => e.agent === k && e.type !== 'stale-working' && e.type !== 'message' && e.type !== 'renamed' && t - Date.parse(e.at) > 120000);
  return stuck ? 'unresponsive' : 'connected';
}
let lastStatuses = '';
// A diary of the board's own decisions that are hard to see afterwards (why the bug button vanished, an agent
// forgotten), in ~/.card-mode/events.log, local time.
const EVENTS_LOG = path.join(DATA_DIR, 'events.log');
// Local time from the OS's own offset (`date +%z`; Node's bundled time-zone data can be stale), re-read hourly.
let osOffset = { min: 0, at: 0 };
const localStamp = () => {
  if (Date.now() - osOffset.at > 3600000) {
    try { const o = execFileSync('date', ['+%z']).toString().trim(); osOffset = { min: (o[0] === '-' ? -1 : 1) * (Number(o.slice(1, 3)) * 60 + Number(o.slice(3, 5))), at: Date.now() }; } catch {}
  }
  return new Date(Date.now() + osOffset.min * 60000).toISOString().slice(0, 19).replace('T', ' ');
};
const note = (msg) => { try { fs.appendFileSync(EVENTS_LOG, `${localStamp()} ${msg}\n`); } catch {} };
if (migrated.length) { for (const m of migrated) note(m); save(); }
// The bug button shows only while the chosen agent is there: say whenever that changes, and why.
let lastBug;
function bugAvailability() {
  const k = settingValue('bugAgent');
  if (!k) return 'hidden: no agent chosen in Settings';
  if (!state.agents[k]) return `hidden: ${k} is not registered (forgotten?)`;
  const st = agentStatus(k), l = liveOf(k);
  if (st === 'disconnected') return `hidden: ${k} disconnected (listening ${l.polls}, last poll ${Math.round((Date.now() - l.seen) / 1000)}s ago, last action ${Math.round((Date.now() - l.acted) / 1000)}s ago${l.left ? ', said leave' : ''})`;
  return `shown: ${k} ${st}`;
}
// A snooze that has run out is cleared, so the card's wake shows in the feed (card-changed, snooze null): news for
// Decker, like a card turning done.
setInterval(() => {
  let woke = false;
  for (const c of state.cards) if (c.snooze && Date.parse(c.snooze.until) <= Date.now()) { c.snooze = null; woke = true; }
  if (woke) changed();
}, Number(process.env.BOARD_SNOOZE_CHECK_MS || 5000)).unref();
setInterval(() => {
  const t = Date.now();
  const bug = bugAvailability();
  if (bug !== lastBug) { note(`bug button ${bug}`); lastBug = bug; }
  for (const k of Object.keys(state.agents)) {
    const l = liveOf(k);
    const open = state.cards.some((c) => !c.dismissed && c.agent === k);
    if (agentStatus(k) === 'disconnected' && !open && (l.left || t - l.seen > 10 * 60000)) { note(`forgot agent ${k} (no open cards${l.left ? ', said leave' : ', quiet 10 min'})`); delete state.agents[k]; live.delete(k); for (const [o, v] of Object.entries(state.aliases ?? {})) if (v.to === k) delete state.aliases[o]; save(); }
  }
  // A compact nobody picked up (the session's hooks module isn't running: an old plugin, or the session
  // closed) or never reported back gives up after 10 minutes; a failure is shown for 2.
  let expired = false;
  for (const [k, l] of live) {
    if (l.compact && t - l.compact.at > 10 * 60000) {
      l.compactError = { text: l.compact.phase === 'queued' ? 'its session never picked the request up' : 'its session never said how it went', at: t };
      note(`compact for ${k} gave up: ${l.compactError.text}`);
      compactFailed(l); expired = true;
    }
    if (l.compactError && t - l.compactError.at > 2 * 60000) { delete l.compactError; expired = true; }
    if (l.asking && t - l.asking.heard >= ASKING_LAPSE_MS) { note(`${k} stopped asking for permission (not heard for ${Math.round((t - l.asking.heard) / 1000)}s)`); delete l.asking; expired = true; }
  }
  if (sleepHousekeeping(t)) expired = true;
  for (const [k, s] of starting) if (t - s.at > STARTING_MS) { note(`${k} never joined (started ${Math.round(STARTING_MS / 60000)} min ago); placeholder dropped`); starting.delete(k); expired = true; }
  staleWorking(t);
  const now = JSON.stringify(Object.keys(state.agents).map((k) => [k, agentStatus(k)]));
  if (now !== lastStatuses || expired) { lastStatuses = now; broadcast(); }
}, 5000).unref();

// A forgotten working line: a card still says the agent is on it, but the agent hasn't touched the card
// (reply, working, propose…) for 5 minutes. Its inbox gets a `stale-working` event, so its listener wakes
// it; again every 5 minutes, up to 10 times, then the board gives up (the user can prompt it on the card).
// Touching the card restarts the clock and the count. In memory only: after a restart the
// clock starts from the restart. Agents that are disconnected aren't told (they'd find it on return, stale).
const STALE_WORKING_MS = Number(process.env.BOARD_STALE_WORKING_MS || 5 * 60000);
const STALE_WORKING_TRIES = 10;
const touched = new Map(); // card id -> { at (ms): last touch or reminder, told: reminders since the last touch }
const touch = (c) => touched.set(c.id, { at: Date.now(), told: 0 });
function staleWorking(t) {
  for (const c of state.cards) {
    if (c.dismissed || !c.working || !c.agent || !state.agents[c.agent]) continue;
    const s = touched.get(c.id) ?? touched.set(c.id, { at: STARTED, told: 0 }).get(c.id);
    if (s.told >= STALE_WORKING_TRIES || t - s.at < STALE_WORKING_MS || ['disconnected', 'asleep'].includes(agentStatus(c.agent))) continue;
    s.told++; s.at = t;
    const mins = Math.round(STALE_WORKING_MS / 60000);
    const quiet = mins >= 1 ? `${mins} minute${mins === 1 ? '' : 's'}` : `${Math.round(STALE_WORKING_MS / 1000)} seconds`;
    toAgent({ type: 'stale-working', card: c.id, title: c.title,
      text: `still marked working ("${c.working}") with no update for over ${quiet}${s.told > 1 ? ` (reminder ${s.told} of ${STALE_WORKING_TRIES})` : ''}: reply, or refresh the line with board working` });
    note(`stale-working ${s.told}/${STALE_WORKING_TRIES} sent to ${c.agent} for ${c.id} (working "${c.working}")`);
  }
}

// ---------- auto-sleep (agents the board started) ----------
// An agent the board started (its session in the spawner's registry: `owned`), with its `autoSleep` setting on, is
// put to sleep once it has been idle for SLEEP_MS (an hour): the spawner's `sleep --session` ends its session but
// keeps it registered, asleep. Idle means ALL of these held the whole time: no turn running (its hooks module
// reports turns: /api/agent/turn; a session that doesn't, an old or missing module, never sleeps), no working line on
// any of its open cards, nothing waiting in its inbox, no prompt in its terminal (`asking`), no compact. Anything
// that breaks one starts the clock again. Asleep (`asleep` on the agent, kept in board.json; never forgotten, status
// 'asleep', not 'disconnected'), it is woken (`spawn wake --session`: claude --resume) as soon as something arrives
// for it (toAgent), or by the user's Wake; it is awake again once its session registers or resumes. The idle clock and
// turn state are in memory: after a board restart the clock starts afresh, and the turn state comes with the
// module's next report (it repeats it every minute).
const SLEEP_MS = Number(process.env.BOARD_SLEEP_MS || 60 * 60000);
const SLEEP_CHECK_MS = Number(process.env.BOARD_SLEEP_CHECK_MS || 15000);
const TURN_LAPSE_MS = Number(process.env.BOARD_TURN_LAPSE_MS || 3 * 60000); // turn state not repeated for this long: unknown
const WAKE_MS = Number(process.env.BOARD_WAKE_MS || 3 * 60000); // woken but not back on the board after this: failed
const QUIET_EVENTS = new Set(['dismissed', 'renamed', 'stale-working']);
// The lifecycle diary: every sleep, wake and working-state change, to events.log (a line) and to
// agent-lifecycle.jsonl (one JSON object per event, for piecing stories together later).
const LIFECYCLE_LOG = path.join(DATA_DIR, 'agent-lifecycle.jsonl');
function lifecycle(event, k, data, line) {
  note(line);
  try { fs.appendFileSync(LIFECYCLE_LOG, JSON.stringify({ at: now(), local: localStamp(), event, agent: k, ...(state.agents[k] ? { name: state.agents[k].name } : {}), ...data }) + '\n'); } catch {}
}
const mins = (ms) => Math.round(ms / 60000);
// Claude Code's transcript of a session (~/.claude/projects/<dir slug>/<session>.jsonl), if it can be found.
function transcriptOf(session, cwd) {
  if (!session) return null;
  const projects = path.join(process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude'), 'projects');
  if (cwd) { const f = path.join(projects, cwd.replace(/[^A-Za-z0-9]/g, '-'), `${session}.jsonl`); if (fs.existsSync(f)) return f; }
  try { for (const d of fs.readdirSync(projects)) { const f = path.join(projects, d, `${session}.jsonl`); if (fs.existsSync(f)) return f; } } catch {}
  return null;
}
const agentBySession = (session) => (session ? Object.keys(state.agents).find((k) => state.agents[k].session === session) : undefined);
const openCardsOf = (k) => state.cards.filter((c) => !c.dismissed && c.agent === k).map((c) => ({ card: c.id, title: c.title }));
// What keeps agent k awake right now (empty: it's idle).
function sleepBlockers(k) {
  const l = liveOf(k), t = Date.now(), out = [];
  if (!l.turn || t - l.turn.heard > TURN_LAPSE_MS) out.push('its session reports no turns (hooks module old or missing)');
  else if (l.turn.active) out.push('a turn is running');
  const working = state.cards.filter((c) => !c.dismissed && c.agent === k && c.working);
  if (working.length) out.push(`working on ${working.map((c) => c.id).join(', ')}`);
  if (state.inbox.some((e) => e.agent === k)) out.push('events wait in its inbox');
  if (asking(k)) out.push('a prompt waits in its terminal');
  if (l.compact) out.push('a compact is under way');
  return out;
}
const IDLE_SATISFIED = ['no turn running', 'no working lines', 'inbox empty', 'no terminal prompt', 'no compact'];
// Whether agent k is one auto-sleep looks after at all.
function sleepEligible(k) {
  const a = state.agents[k], l = liveOf(k);
  return !!(a?.session && spawnedSessions().has(a.session) && !a.asleep && agentSetting(k, 'autoSleep') && !l.left && !l.sleeping && !l.waking
    && Date.now() >= (l.sleepBackoff ?? 0));
}
// The idle clock starts again (`why`). Noted only once it had run past half the wait, to keep the log terse.
function idleReset(k, why) {
  const l = live.get(k);
  if (!l?.idleSince) return;
  if (l.idleHalf) lifecycle('idle-reset', k, { reason: why, idleMinutes: mins(Date.now() - l.idleSince) }, `${k}'s idle clock reset after ${mins(Date.now() - l.idleSince)} min: ${why}`);
  l.idleSince = null; l.idleHalf = false;
}
function sleepCheck() {
  const t = Date.now();
  for (const k of Object.keys(state.agents)) {
    const l = liveOf(k);
    if (!sleepEligible(k)) { if (l.idleSince && !l.sleeping) { l.idleSince = null; l.idleHalf = false; } continue; }
    const why = sleepBlockers(k);
    if (why.length) { idleReset(k, why[0]); continue; }
    if (!l.idleSince) { l.idleSince = t; continue; }
    const idle = t - l.idleSince;
    if (!l.idleHalf && idle >= SLEEP_MS / 2) { l.idleHalf = true; lifecycle('idle', k, { idleMinutes: mins(idle), sleepsInMinutes: mins(SLEEP_MS - idle) }, `${k} idle ${mins(idle)} min (sleeps at ${mins(SLEEP_MS)} unless something happens)`); }
    if (idle >= SLEEP_MS) void sleepAgent(k, 'idle');
  }
}
setInterval(sleepCheck, SLEEP_CHECK_MS).unref();
// Puts agent k to sleep (`by`: 'idle', or 'user': Sleep now). Resolves to the spawner's { ok, error?, output? }.
async function sleepAgent(k, by) {
  const a = state.agents[k], l = liveOf(k);
  if (!a?.session) return { ok: false, error: `${a?.name ?? k}'s Claude session isn't known` };
  if (a.asleep) return { ok: true, already: true };
  if (l.sleeping) return { ok: true, pending: true };
  l.sleeping = true;
  const session = a.session, idleMinutes = l.idleSince ? mins(Date.now() - l.idleSince) : null, lastTurn = l.turn ? new Date(l.turn.since).toISOString() : null;
  const r = await runSpawner(['sleep', '--session', session]);
  l.sleeping = false;
  const key = agentBySession(session) ?? k; // (renamed meanwhile: the same session)
  const transcript = transcriptOf(session, state.agents[key]?.cwd);
  if (!r.ok) {
    liveOf(key).sleepBackoff = Date.now() + SLEEP_MS; liveOf(key).idleSince = null; liveOf(key).idleHalf = false;
    lifecycle('sleep-failed', key, { by, session, error: r.error, spawner: spawner().own ? SPAWN_OVERRIDE : 'built-in' },
      `sleep for ${key} (session ${session}) failed: ${r.error}${spawner().own ? ` (your spawner ${SPAWN_OVERRIDE} needs \`sleep --session <id>\`; not tried again for ${mins(SLEEP_MS)} min)` : ''}`);
    broadcast();
    return r;
  }
  const b = state.agents[key];
  if (!b) return r;
  const lk = liveOf(key);
  b.asleep = { since: now(), session, ...(transcript ? { transcript } : {}) };
  lk.idleSince = null; lk.idleHalf = false; delete lk.turn; delete lk.asking; delete lk.compact; delete lk.wakeError;
  const open = openCardsOf(key);
  lifecycle('sleep', key, { by, session, transcript, idleMinutes, lastTurnChange: lastTurn, ...(by === 'idle' ? { satisfied: IDLE_SATISFIED } : {}), openCards: open },
    `${key} put to sleep (${by === 'idle' ? `idle ${idleMinutes} min: ${IDLE_SATISFIED.join(', ')}` : 'the user asked'}); session ${session}${transcript ? `, transcript ${transcript}` : ''}; open cards: ${open.map((c) => `${c.card} "${c.title}"`).join(', ') || 'none'}`);
  changed();
  // Something arrived while it was going to sleep: wake it straight away.
  const waiting = state.inbox.find((e) => e.agent === key && !QUIET_EVENTS.has(e.type));
  if (waiting) void wakeAgent(key, `${wakeTrigger(waiting)} (arrived while it was going to sleep)`);
  return r;
}
// What woke it, in words, from the inbox event that did.
const wakeTrigger = (e) => `${e.type}${e.card ? ` on ${e.card} "${card(e.card)?.title || e.title || 'untitled'}"` : ''}${e.from ? ` from ${e.from}` : ''}${e.msg ? ` (${e.msg})` : ''}`;
// Wakes agent k (`trigger`: why, for the diary). One wake at a time; a failure is kept on the agent (wakeError,
// shown on the page) and noted. Resolves to the spawner's { ok, error?, output? }.
async function wakeAgent(k, trigger) {
  const a = state.agents[k], l = liveOf(k);
  if (!a?.asleep) return { ok: true, already: true };
  if (l.waking) return { ok: true, pending: true };
  const session = a.asleep.session ?? a.session;
  l.waking = { at: Date.now(), trigger };
  delete l.wakeError;
  const transcript = transcriptOf(session, a.cwd);
  lifecycle('wake', k, { trigger, session, transcript, asleepMinutes: mins(Date.now() - Date.parse(a.asleep.since)) },
    `waking ${k} (asleep ${mins(Date.now() - Date.parse(a.asleep.since))} min): ${trigger}; session ${session}${transcript ? `, transcript ${transcript}` : ''}`);
  broadcast();
  const r = await runSpawner(['wake', '--session', session]);
  const key = agentBySession(session) ?? k, lk = liveOf(key);
  if (!r.ok) {
    delete lk.waking;
    lk.wakeError = { text: r.error, at: Date.now() };
    lifecycle('wake-failed', key, { trigger, session, error: r.error }, `waking ${key} failed: ${r.error}`);
    broadcast();
    return r;
  }
  if (state.agents[key]?.asleep && lk.waking) note(`${key}'s session is starting again${r.output ? ` (${r.output.split('\n')[0]})` : ''}; awake once it is back on the board`);
  return r;
}
// Agent k is back (its session registered, resumed or reported a turn): no longer asleep.
function awoke(k, how) {
  const a = state.agents[k];
  if (!a?.asleep) return;
  const l = liveOf(k);
  lifecycle('awake', k, { how, session: a.asleep.session, asleepMinutes: mins(Date.now() - Date.parse(a.asleep.since)), ...(l.waking ? { trigger: l.waking.trigger, wakeSeconds: Math.round((Date.now() - l.waking.at) / 1000) } : {}) },
    `${k} is awake again (${how}${l.waking ? `, ${Math.round((Date.now() - l.waking.at) / 1000)}s after waking it for ${l.waking.trigger}` : ''})`);
  delete a.asleep; delete l.waking; delete l.wakeError;
}
// From the 5-second loop: a wake that never came back, a wake error that has been shown long enough, and an asleep
// agent the spawner no longer knows (it can't be woken: it goes back to the usual rules). True if anything changed.
function sleepHousekeeping(t) {
  let changedAny = false;
  for (const [k, l] of live) {
    if (l.waking && t - l.waking.at > WAKE_MS) {
      lifecycle('wake-failed', k, { trigger: l.waking.trigger, error: 'never came back to the board' }, `waking ${k} failed: its session never came back to the board (${mins(WAKE_MS)} min)`);
      l.wakeError = { text: `its session was started again but never came back to the board`, at: t };
      delete l.waking; changedAny = true;
    }
    if (l.wakeError && t - l.wakeError.at > 10 * 60000 && !state.agents[k]?.asleep) { delete l.wakeError; changedAny = true; }
  }
  for (const [k, a] of Object.entries(state.agents)) {
    if (a.asleep && !spawnedSessions().has(a.asleep.session ?? a.session) && !liveOf(k).waking) {
      lifecycle('asleep-dropped', k, { session: a.asleep.session }, `${k} no longer asleep: its session ${a.asleep.session} isn't in the spawner's registry any more`);
      delete a.asleep; liveOf(k).left = true; liveOf(k).seen = 0; save(); changedAny = true;
    }
  }
  return changedAny;
}
// Working-state changes per agent, for the diary: its first card starting to work (none → some), and its last one
// stopping (some → none). Worked out on every broadcast, like the feed.
let workingBy = null; // agent key -> Map(card id -> working line)
function trackWorking() {
  const nowBy = new Map();
  for (const c of state.cards) if (!c.dismissed && c.working && c.agent) (nowBy.get(c.agent) ?? nowBy.set(c.agent, new Map()).get(c.agent)).set(c.id, c.working);
  const list = (m) => [...m].map(([cid, line]) => ({ card: cid, title: card(cid)?.title ?? '', line }));
  if (workingBy) {
    for (const [k, m] of nowBy) if (!workingBy.has(k)) lifecycle('working-start', k, { cards: list(m) }, `${k} started working: ${list(m).map((c) => `${c.card} "${c.line}"`).join(', ')}`);
    for (const [k, m] of workingBy) if (!nowBy.has(k)) lifecycle('working-stop', k, { cards: list(m) }, `${k} stopped working (last: ${list(m).map((c) => `${c.card} "${c.line}"`).join(', ')})`);
  }
  workingBy = nowBy;
}

// ---------- the agent's inbox ----------
const waiters = [];
function toAgent(event) {
  const e = { id: id('e'), at: now(), agent: card(event.card)?.agent, ...event };
  state.inbox.push(e);
  while (waiters.length) waiters.shift()();
  // Something for it: its idle clock starts again, and an agent the board put to sleep wakes (not for a dismissal,
  // a rename or the board's own reminder: nothing to do now; it finds them when it next wakes).
  if (e.agent && state.agents[e.agent]) {
    idleReset(e.agent, `${e.type} event`);
    if (state.agents[e.agent].asleep && !QUIET_EVENTS.has(e.type)) void wakeAgent(e.agent, wakeTrigger(e));
  }
}

// ---------- renaming agents ----------
// An agent renames itself by registering under a new name (/api/agent/register); the user renames one from the page
// (/api/user/renameAgent). Either way its cards, inbox, liveness, context, directory, settings and place in the
// filter list move to the new key and the old agent is gone. (Ownership, spawned.json, goes by Claude session, so it follows.)
// Returns the old agent's record.
function moveAgent(from, key) {
  for (const c of state.cards) if (c.agent === from) { c.agent = key; delete c.iconFor; }
  for (const e of state.inbox) if (e.agent === from) e.agent = key;
  if (live.has(from)) { if (!live.has(key)) live.set(key, live.get(from)); live.delete(from); } // the new name's own listener wins
  if (state.agents[from].context && !state.agents[key]) state.agents[key] = { context: state.agents[from].context };
  if (state.agents[from].cwd && !state.agents[key]?.cwd) state.agents[key] = { ...state.agents[key], cwd: state.agents[from].cwd };
  if (state.agents[from].settings && !state.agents[key]?.settings) state.agents[key] = { ...state.agents[key], settings: state.agents[from].settings };
  for (const l of Object.values(state.filterOrder?.agents ?? {})) { const i = l.indexOf(from); if (i >= 0) { if (l.includes(key)) l.splice(i, 1); else l[i] = key; } }
  if (config.bugAgent === from) { config.bugAgent = key; fs.writeFileSync(CONFIG_FILE, JSON.stringify(config, null, 1) + '\n'); }
  for (const a of Object.values(state.aliases ?? {})) if (a.to === from) a.to = key; // older names follow too
  const old = state.agents[from];
  delete state.agents[from];
  return { old };
}
// An agent the user renamed doesn't know its new key: its session keeps calling with the old one (`--agent`, its
// `board next`, its hooks module's link). `state.aliases`: old key -> { to, session? }, so the old key still means
// it, while no agent holds that key and the agent is on the board (dropped when it's forgotten).
const resolveAgent = (k) => typeof k === 'string' && !Object.hasOwn(state.agents, k) && state.aliases?.[k] && Object.hasOwn(state.agents, state.aliases[k].to) ? state.aliases[k].to : k;

// ---------- user actions ----------
const user = {
  reply(c, { text = '', dismiss = false }) {
    c.summarizing = false; // you wrote again: the summary you asked for is overtaken (ask again once the agent answers)
    text = text.trim();
    const revived = c.dismissed && !dismiss;
    if (text) {
      c.thread.push({ id: id('m'), role: 'user', text, at: now() });
      c.waiting = !dismiss;
    }
    c.dismissProposal = null; // the user has given the agent something to do
    c.needs = null; // …and answered what it asked
    if (c.dismissed && !dismiss) { c.dismissed = false; state.order = [c.id, ...state.order.filter((x) => x !== c.id)]; } // revived
    if (dismiss) { c.dismissed = true; c.dismissedAt = now(); }
    toAgent({ type: dismiss ? 'reply-and-dismiss' : revived ? 'revived' : 'reply', card: c.id, title: c.title, text,
      msg: c.thread.at(-1)?.id, ...(c.working && { whileWorking: c.working }) });
  },
  dismiss(c) {
    c.dismissed = true;
    c.dismissedAt = now();
    toAgent({ type: 'dismissed', card: c.id, title: c.title });
  },
  // Snooze (Decker, `board user snooze`): as the agent's snooze, the agent not told. Wakes on its own (the snooze timer clears it).
  snooze(c, b) { agent.snooze(c, b); },
  summarize(c) {
    c.waiting = true;
    c.summarizing = true;
    c.dismissProposal = null; // like a reply: the agent offers dismissal again afterwards if it still fits
    toAgent({ type: 'summarize', card: c.id, title: c.title, through: c.thread.at(-1)?.id, ...(c.working && { whileWorking: c.working }) });
  },
  // The user takes the agent's proposed update: the card changes, and the thread it folded in
  // (up to `through`) moves to the card's history. Anything said since stays in the thread.
  // The user sets a card's priority on the page (P0 to P9). Only the user's sorting cares, so the agent
  // isn't told; a pending agent proposal is dropped. A priority the user set is locked: agents can't propose
  // another (no way to unlock it yet).
  setPriority(c, { priority }) {
    const n = Number(priority);
    if (!Number.isInteger(n) || n < 0 || n > 9) return;
    c.priority = n;
    c.proposedPriority = null;
    c.priorityLocked = true;
  },
  // Backspace on the badge: the priority stays, the lock goes (agents may propose again).
  unlockPriority(c) { c.priorityLocked = false; },
  takePriority(c) {
    if (c.proposedPriority === null) return;
    c.priority = c.proposedPriority;
    c.proposedPriority = null;
  },
  takeEdit(c) {
    if (!c.pendingEdit) return;
    const { through, ...fields } = c.pendingEdit;
    Object.assign(c, fields);
    fold(c, through);
    c.pendingEdit = null;
  },
  // An A2UI action from the card's structured ask.
  answer(c, { action }) {
    // From the card's ask (which is then answered) or from a control drawn in its body.
    if (c.ask && String(action?.surfaceId) === c.ask.surfaceId) c.ask.answered = { at: now(), action };
    const summary = action?.userMessage || `${action?.name ?? 'answer'}: ${JSON.stringify(action?.context ?? {})}`;
    c.thread.push({ id: id('m'), role: 'user', text: summary, structured: action, at: now() });
    c.waiting = true;
    c.dismissProposal = null;
    toAgent({ type: 'answer', card: c.id, title: c.title, action, msg: c.thread.at(-1)?.id });
  },
};

// ---------- agent actions ----------
class BadRequest extends Error {}
const agent = {
  // Priorities are integers, lower first: P1 is the most urgent, P5 the default (not shown). Agents pick P4–P10 themselves
  // (tools/board.mjs enforces it); anything else is the user's call.
  // `needs`: what the agent is asking the user for (--needs-you "<the ask>"), shown as a bar at the card's bottom
  // until the user answers.
  create({ kind = 'update', title, body = '', priority = 5, agent, project, needs }) {
    const c = { id: id('c'), agent, ...(project ? { project: String(project) } : {}), kind, title, body, priority, proposedPriority: null, thread: [], history: [],
      waiting: false, summarizing: false, dismissProposal: null, pendingEdit: null, ask: null, needs: needs ? String(needs) : null,
      dismissed: false, created: now() };
    state.cards.push(c);
    return c;
  },
  // `working`: the agent is still on it (a check-in, not an answer) — what it's doing, shown on the card.
  // A reply answers what the agent has read. If the user wrote again after that (while the agent
  // was busy), the card is still waiting on the agent.
  // While a summary is asked for (`summarizing`), every reply also rewrites the card (`body`): the thread up
  // to just before the reply folds into it, the reply stays below it. The ask holds until a reply that isn't
  // a check-in (`working`): a summary asked for mid-work is kept current until the work is done.
  // On a dismissed card (Send & dismiss above all: "just do it, unless something needs me") the agent must say
  // whether this update is worth the user's attention (`resurface`): yes brings the card back, no leaves it
  // dismissed. Never defaulted. Needing the user always counts as yes.
  reply(c, { text, working, needs, body, resurface }) {
    if (c.dismissed && typeof resurface !== 'boolean') {
      throw new BadRequest('this card is dismissed: say whether this update is worth the user\'s attention: --resurface (a surprise, a question, or something they asked to hear: the card comes back) or --stay-dismissed (it stays gone)');
    }
    if (c.dismissed && needs && resurface === false) throw new BadRequest('--needs-you on a dismissed card brings it back: use --resurface');
    if (c.summarizing && (body === undefined || body === null || body === '')) {
      throw new BadRequest('this card has a summary pending: reply with --body "<the card rewritten with the whole thread, this reply included>"');
    }
    if (c.summarizing) { fold(c, c.thread.at(-1)?.id); c.body = String(body); if (!working) c.summarizing = false; }
    c.thread.push({ id: id('m'), role: 'agent', text, at: now() });
    c.waiting = unread(c);
    c.working = working || null;
    c.needs = needs ? String(needs) : null;
    if (c.dismissed && resurface) { c.dismissed = false; c.dismissProposal = null; note(`resurfaced ${c.id}: ${c.agent}'s update on a dismissed card`); }
  },
  working(c, { text }) { c.working = text || null; },
  // Bring a dismissed card back (the user asked for it later, e.g. "bring this back after X").
  revive(c) { c.dismissed = false; c.dismissProposal = null; },
  // Snooze until a time (`until`, ISO). `relative`: the user said "for 15 minutes", so the badge counts
  // down; otherwise it names the time. No `until`: wake it now.
  snooze(c, { until, relative }) { c.snooze = until ? { until, relative: !!relative } : null; },
  // Proposals: never applied to what the user is reading without them.
  propose(c, { priority, dismiss, reason, title, body, kind, through, bodyUi }) {
    // A body drawn with A2UI: the agent's messages, on a surface of its own.
    if (bodyUi) { const surfaceId = `${c.id}-body-${state.seq++}`; bodyUi = { surfaceId, messages: bodyUi.map((m) => retarget(m, surfaceId)) }; }
    if (priority !== undefined && c.priorityLocked) throw new BadRequest(`the user set this card's priority (P${c.priority}); it's locked: propose again without --priority`);
    if (priority !== undefined) c.proposedPriority = Math.round(priority);
    if (dismiss) c.dismissProposal = { reason: reason || '' };
    if (dismiss === false) c.dismissProposal = null;
    // An untitled card has nothing to lose: its first title lands at once.
    if (title !== undefined && !c.title) { c.title = title; title = undefined; }
    if (title !== undefined || body !== undefined || kind !== undefined || bodyUi) {
      c.pendingEdit = { ...(c.pendingEdit || {}), ...(title !== undefined && { title }),
        ...(body !== undefined && { body }), ...(kind !== undefined && { kind }), ...(through && { through }),
        ...(bodyUi && { bodyUi }) };
    }
    // A proposal is not an answer: a card waiting on the agent stays waiting until it replies.
  },
  // An A2UI v1.0 structured ask: the agent sends the surface's messages; the server names the surface.
  ask(c, { messages }) {
    const surfaceId = `${c.id}-ask-${state.seq++}`;
    c.ask = { surfaceId, messages: messages.map((m) => retarget(m, surfaceId)), answered: null };
    c.waiting = false;
  },
  // The agent's answer to "summarize": the card's body becomes the summary; the thread folds away.
  // Where the card stands comes with it, as with a reply (`working`, `needs`; done is a dismiss proposal), so its
  // foot says what the user is to do with it.
  summarized(c, { body, through, title, working, needs }) {
    fold(c, through ?? c.thread.at(-1)?.id);
    c.body = body;
    if (title) c.title = title; // the user asked for this rewrite
    if (working !== undefined || needs !== undefined) { c.working = working || null; c.needs = needs ? String(needs) : null; }
    c.summarizing = !!c.working; // mid-work, the ask holds: each reply until the work is done rewrites the card too
    // Still the agent's turn if you wrote again after the point the summary covers.
    c.waiting = c.thread.at(-1)?.role === 'user';
  },
};
// Where a message sits in the card's whole conversation (history, then thread); -1 if absent.
function position(c, msgId) {
  if (!msgId) return -1;
  return [...c.history, ...c.thread].findIndex((m) => m.id === msgId);
}
// Whether the user said something the agent hasn't read yet (written after the last event it took).
function unread(c) {
  const all = [...c.history, ...c.thread];
  const seen = position(c, c.seenThrough);
  return all.some((m, i) => i > seen && m.role === 'user');
}

// Move the thread up to and including message `through` into the card's history.
function fold(c, through) {
  const i = through ? c.thread.findIndex((m) => m.id === through) : -1;
  if (i < 0) return;
  c.history.push(...c.thread.splice(0, i + 1));
}

function retarget(message, surfaceId) {
  const m = structuredClone(message);
  for (const k of ['createSurface', 'updateComponents', 'updateDataModel', 'deleteSurface']) {
    if (m[k]) m[k].surfaceId = surfaceId;
  }
  return m;
}

// ---------- card stamps (setting cardIcons) ----------
// A stamp is a one-colour symbol for the card's title. The page draws it as a mask in its own ink, so
// it is monochrome whatever the SVG's colours; the prompt asks for a silhouette so the mask reads.
const STAMP_VERSION = 3; // bump to redraw every stamp (v1 were colourful; v2 drew rubber stamps)
// Each card gets a small SVG icon drawn by Claude from its title, redrawn when the title changes.
// Shown through <img src="data:…">, where an SVG can't run script or load anything.
const drawing = new Set();
let claudeCmd; // found once: claude-print-daemon (fast, keeps Claude warm), else claude
function findClaude() {
  if (claudeCmd !== undefined) return claudeCmd;
  try {
    const shell = process.env.SHELL || '/bin/zsh';
    const out = execFileSync(shell, ['-ilc', 'command -v claude-print-daemon || command -v claude'], { encoding: 'utf8', timeout: 10000 });
    claudeCmd = out.trim().split('\n').pop() || null;
  } catch { claudeCmd = null; }
  return claudeCmd;
}
function drawIcons() {
  if (config.cardIcons !== true) return;
  for (const c of state.cards) {
    if (c.dismissed || !c.title || (c.iconFor === c.title && c.iconV === STAMP_VERSION) || drawing.has(c.id)) continue;
    drawing.add(c.id);
    queueMicrotask(broadcast); // the page shows a spinner while it draws
    drawIcon(c.title).then((svg) => {
      drawing.delete(c.id);
      if (!svg) broadcast();
      c.iconFor = c.title; c.iconV = STAMP_VERSION; // a failure isn't retried for this title
      if (!svg) return;
      c.icon = svg;
      changed();
    });
  }
}
function drawIcon(title) {
  const prompt = 'Draw a small pictogram that depicts the subject of a card titled: ' + JSON.stringify(title) +
    '. Reply with only one <svg> element (viewBox="0 0 24 24", at most 6 shapes, no text, no script, no external ' +
    'references). Monochrome: every shape solid black (fill="#000" or stroke="#000"), on a transparent background, ' +
    'one bold silhouette that reads at 24px; use gaps or strokes, not a second colour, for detail.';
  return askClaude(prompt, 'card-mode-icon').then((text) => (text == null ? null : safeSvg(text)));
}
// One quick question to Claude (haiku): its reply's text, or null if there's no Claude or it failed. `cmd`: a
// stand-in given the prompt as its one argument (tests).
function askClaude(prompt, tag, cmd) {
  if (cmd) return new Promise((resolve) => execFile(cmd, [prompt], { timeout: 60000 }, (err, stdout) => resolve(err ? null : String(stdout))));
  cmd = findClaude();
  if (!cmd) return Promise.resolve(null);
  const file = path.join(os.tmpdir(), `card-mode-ask-${crypto.randomUUID()}.txt`);
  fs.writeFileSync(file, prompt);
  const args = cmd.endsWith('claude-print-daemon')
    ? ['ask', '--tag', tag, '-m', 'haiku', '--no-thinking', file]
    : ['-p', '--model', 'haiku', '--output-format', 'json', prompt];
  return new Promise((resolve) => {
    execFile(cmd, args, { timeout: 60000, maxBuffer: 1 << 20 }, (err, stdout) => {
      fs.rmSync(file, { force: true });
      if (err) return resolve(null);
      let text = stdout;
      try { text = JSON.parse(stdout).result ?? stdout; } catch {}
      resolve(String(text));
    });
  });
}

// ---------- naming new agents ----------
// An agent the board starts without a name gets one here, so names stay unique without the agent looking: Claude
// picks one word that sounds like no name the board knows (Decker says them aloud), opening like the project's name if it can: every agent in every project,
// the spawner's sessions (spawned.json) and agents named on cards (so a recently forgotten one isn't reused).
// Checked; asked once more; then the first free one of a fixed list. BOARD_NAME_CMD stands in for Claude (tests).
const FALLBACK_NAMES = ['Juniper', 'Marlow', 'Tobias', 'Odessa', 'Kestrel', 'Ignatius', 'Delphine', 'Barnaby', 'Saffron', 'Lazarus', 'Winona', 'Fitzgerald'];
function namesInUse() {
  const used = new Set();
  for (const [k, a] of Object.entries(state.agents)) { used.add(k); if (a.name) used.add(String(a.name).toLowerCase()); }
  for (const c of state.cards) if (c.agent) used.add(String(c.agent).toLowerCase());
  for (const k of starting.keys()) used.add(k);
  try { for (const e of JSON.parse(fs.readFileSync(path.join(DATA_DIR, 'spawned.json'), 'utf8'))) if (e?.name) used.add(String(e.name).toLowerCase()); } catch {}
  return used;
}
// `project`: the new agent's project (or its folder's name): the name should open with the same sound, so you can tell
// from the name where it works (radio → Raiden).
async function pickName(project = '') {
  const used = namesInUse();
  const free = (n) => /^[A-Z][a-z]{2,13}$/.test(n) && !used.has(n.toLowerCase());
  const tried = [];
  for (let i = 0; i < 2; i++) {
    const prompt = 'Name a new AI coding agent. A voice assistant says these names aloud, so the new one must be different ' +
      'from every name already in use and easy to tell apart from them by ear (not the same, not rhyming with one, not ' +
      `one sound away): ${[...used].sort().join(', ') || '(none yet)'}${tried.length ? `, ${tried.join(', ')}` : ''}. ` +
      (project ? `It works on the project "${project}": if you can, pick a name that starts with the same sound as the project's name (a project "radio" might get Raiden). ` : '') +
      'One word, two or three syllables, a person-like name of either gender, easy to say and spell. Reply with only the name.';
    const reply = await askClaude(prompt, 'card-mode-name', process.env.BOARD_NAME_CMD);
    const word = String(reply ?? '').trim().replace(/^["'*`]+|["'*`.!]+$/g, '');
    const n = word.charAt(0).toUpperCase() + word.slice(1).toLowerCase();
    if (free(n)) return n;
    if (word) tried.push(word.slice(0, 30));
  }
  for (const n of FALLBACK_NAMES) if (free(n)) return n;
  for (let i = 2; ; i++) if (!used.has(`agent${i}`)) return `Agent${i}`;
}

// The first <svg> in some text, if it's small and can't run or fetch anything; else null.
function safeSvg(text) {
  const svg = /<svg[\s\S]*?<\/svg>/i.exec(text)?.[0];
  return svg && svg.length < 20000 && !/<script|<foreignObject|\son\w+=|href=["']?(https?:|\/\/)/i.test(svg) ? svg : null;
}

// A project's badge icon as the page shows it (a data: URL), from an SVG (made safe as stamps are) or a PNG's
// base64: { icon } or { error }. `board project --icon` and the icon agent both come through here.
function projectIconData({ svg, png }) {
  if (svg) {
    const safe = safeSvg(String(svg));
    return safe ? { icon: `data:image/svg+xml;charset=utf-8,${encodeURIComponent(safe)}` } : { error: 'not a usable SVG (under 20 KB, no scripts, handlers or external links)' };
  }
  if (png) {
    if (String(png).length > 300000) return { error: 'PNG too big (keep it under 200 KB)' };
    return { icon: `data:image/png;base64,${String(png).replace(/[^A-Za-z0-9+/=]/g, '')}` };
  }
  return {};
}

// ---------- project icons (Add project) ----------
// A project added from the page gets its icon from a throwaway headless Claude run in its directory, with only the
// read-only file tools: it draws what the user described, else finds the project's own app icon or favicon (its
// path), else guesses one from the name. In memory while it works (`projectIcons` in the state: the page spins
// that project's icon); a failure keeps the folder and is noted in events.log. BOARD_ICON_CMD stands in (tests): run
// in the project's directory with the prompt as its one argument, its stdout taken as the reply.
const iconing = new Set();
const ICON_TOOLS = 'Read,Glob,Grep';
const ICON_MS = Number(process.env.BOARD_ICON_MS ?? 150000);
let claudeCliCmd; // the claude CLI itself (claude-print-daemon has no tools)
function findClaudeCli() {
  if (claudeCliCmd !== undefined) return claudeCliCmd;
  try { claudeCliCmd = execFileSync(process.env.SHELL || '/bin/zsh', ['-ilc', 'command -v claude'], { encoding: 'utf8', timeout: 10000 }).trim().split('\n').pop() || null; }
  catch { claudeCliCmd = null; }
  return claudeCliCmd;
}
function iconPrompt(name, desc) {
  const draw = 'Reply with only one <svg> element: viewBox="0 0 64 64", a rounded square filling it in one mid-tone colour ' +
    'with one simple white symbol on it (at most 8 shapes, no text, no script, no external references, no gradients), ' +
    'bold enough to read at 20px.';
  if (desc) return `Draw an icon for a software project called ${JSON.stringify(name)}. It should show: ${JSON.stringify(desc)}. ${draw}`;
  return `You are in the directory of a software project called ${JSON.stringify(name)}. Find the project's own app icon, logo ` +
    'or favicon to use as its icon. Look in the likely places first (favicon.*, icon.*, logo.*, public/, static/, assets/, ' +
    'resources/, images/, res/, build/, docs/, web/, *.xcassets/AppIcon.appiconset/, mipmap-*/), never inside node_modules, ' +
    '.git, vendor or dependency folders. Prefer an SVG, then a square PNG (the largest up to 512px), then ICO or ICNS; not a ' +
    "screenshot or a photo, and not some library's logo. If you find one, reply with only: FILE: <its path relative to this " +
    `directory>. If there is none, guess an icon from the project's name (a quick look at its README may help). ${draw}`;
}
function runIconAgent(prompt, dir) {
  const stub = process.env.BOARD_ICON_CMD;
  const cmd = stub || findClaudeCli();
  if (!cmd) return Promise.resolve({ error: 'no claude command found' });
  const args = stub ? [prompt] : ['-p', '--model', 'haiku', '--restricted', '--safe-mode', '--strict-mcp-config', '--tools', ICON_TOOLS,
    '--allowedTools', ICON_TOOLS, '--permission-mode', 'dontAsk', '--no-session-persistence', '--output-format', 'json', prompt];
  // Not as a child of whatever Claude Code session started this board.
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(CLAUDE|ANTHROPIC)/.test(k) && k !== 'AI_AGENT'));
  return new Promise((resolve) => execFile(cmd, args, { cwd: dir, env, timeout: ICON_MS, maxBuffer: 1 << 22 }, (err, stdout, stderr) => {
    if (err) return resolve({ error: err.killed ? 'timed out' : String(stderr || err.message).trim().split('\n')[0].slice(0, 200) });
    let text = String(stdout);
    if (!stub) { try { const j = JSON.parse(text); if (j.is_error) return resolve({ error: String(j.result ?? 'failed').slice(0, 200) }); text = String(j.result ?? ''); } catch {} }
    resolve({ text });
  }));
}
// sips (macOS) makes a 128px PNG of an image it can read (ICO, ICNS, a big PNG, JPEG…).
function toPng(file) {
  if (process.platform !== 'darwin') return Promise.resolve(null);
  const out = path.join(os.tmpdir(), `card-mode-icon-${crypto.randomUUID()}.png`);
  return new Promise((resolve) => execFile('/usr/bin/sips', ['-s', 'format', 'png', '-Z', '128', file, '--out', out], { timeout: 20000 }, (err) => {
    let b = null;
    try { if (!err) b = fs.readFileSync(out); } catch {}
    fs.rmSync(out, { force: true });
    resolve(b);
  }));
}
// The agent's reply as an icon: FILE: <path> (inside the project, an image), or an SVG. { icon } or { error }.
async function iconFromReply(text, dir) {
  const file = /^\s*FILE:\s*(.+?)\s*$/m.exec(text)?.[1]?.replace(/^[`"']+|[`"']+$/g, '');
  if (file) {
    let real, root;
    try { real = fs.realpathSync(path.resolve(dir, file)); root = fs.realpathSync(dir); } catch { return { error: `no such file: ${file}` }; }
    if (real !== root && !real.startsWith(root + path.sep)) return { error: `outside the project: ${file}` };
    const st = fs.statSync(real);
    if (!st.isFile() || st.size > 5 * 1024 * 1024) return { error: `not a usable file: ${file}` };
    const ext = path.extname(real).toLowerCase();
    if (ext === '.svg') return projectIconData({ svg: fs.readFileSync(real, 'utf8') });
    if (!['.png', '.ico', '.icns', '.jpg', '.jpeg', '.gif', '.webp', '.bmp', '.tiff'].includes(ext)) return { error: `not an image: ${file}` };
    let png = ext === '.png' && st.size <= 200000 ? fs.readFileSync(real) : await toPng(real);
    if (!png) return { error: `couldn't read ${file} as an image` };
    if (png.subarray(1, 4).toString() !== 'PNG') return { error: `not a PNG: ${file}` };
    return projectIconData({ png: png.toString('base64') });
  }
  if (/<svg/i.test(text)) return projectIconData({ svg: text });
  return { error: `no FILE: line or SVG in the reply (${JSON.stringify(text.trim().slice(0, 80))})` };
}
// Why a directory can't be added as a project by Decker (add_project), or null: the home folder or the root, one
// with nothing that marks a project (PROJECT_MARKS, an .xcodeproj, a README), or one a project already has.
const PROJECT_MARKS = ['.git', 'package.json', 'Package.swift', 'go.mod', 'Cargo.toml', 'pyproject.toml', 'Makefile'];
function notAProject(dir) {
  const real = (d) => { try { return fs.realpathSync(d); } catch { return path.resolve(d); } };
  const r = real(dir);
  if (r === real(os.homedir()) || r === path.parse(r).root) return `${dir} is not a project folder (it is the ${r === path.parse(r).root ? 'root' : 'home folder'})`;
  let names = [];
  try { names = fs.readdirSync(dir); } catch (e) { return `can't read ${dir}: ${e.code ?? e.message}`; }
  if (!names.some((n) => PROJECT_MARKS.includes(n) || n.endsWith('.xcodeproj') || /^readme/i.test(n))) return `${dir} doesn't look like a project (no .git, package.json, Package.swift, go.mod, Cargo.toml, pyproject.toml, .xcodeproj, Makefile or README in it)`;
  const had = Object.values(state.projects ?? {}).find((p) => p.dir && real(p.dir) === r);
  if (had) return `${dir} is already the project ${had.name}`;
  return null;
}
function drawProjectIcon(name, dir, desc) {
  iconing.add(name);
  broadcast();
  runIconAgent(iconPrompt(name, desc), dir)
    .then((r) => (r.error ? r : iconFromReply(r.text, dir)))
    .catch((e) => ({ error: String(e?.message ?? e) }))
    .then((r) => {
      iconing.delete(name);
      const p = state.projects?.[name];
      const use = r.icon && p && p.dir === dir && !p.icon; // not if it was removed, or given an icon meanwhile
      if (use) p.icon = r.icon;
      note(`project icon for ${name} (${desc ? `drawn from ${JSON.stringify(desc)}` : 'found or guessed'}): ${use ? 'done' : r.icon ? 'not used (the project changed meanwhile)' : `failed: ${r.error}`}`);
      if (use) save();
      broadcast();
    });
}

// ---------- restarting itself ----------
// After a setting that needs it: under launchd, exiting is enough (it starts us again); otherwise
// start a fresh copy once this one has let go of the port.
// ---------- Decker ----------
// The voice receptionist (decker/decker.mjs): unless the `deckerMuted` setting is on, the board runs it as its
// child and starts it again if it stops (waiting longer each time it fails quickly, up to 30s). Its stdin is a
// pipe from here, so it leaves when the board does. Output: <data>/decker/decker.log. Over its IPC channel it
// tells why nobody can hear it (`{ away: [reason, …] }`, empty when they can) and what it is doing (`{ state }`, its
// state(): see decker.mjs), both kept here in memory; deckerState() is what the page draws on its bullhorn.
// Stopping it is a handshake (stopDecker), never a plain kill: `{ prepareStop, deadlineMs }`; Decker finishes what it is
// in the middle of (a turn, a sentence, the user's words), saves the rest for the next Decker, answers
// `{ readyToStop }` and exits. Killed only if it hasn't gone DECKER_STOP_MS + 5s later. Every stop goes this way: muting,
// `board decker restart` (/api/decker/restart: stopped, then started again from the code on disk), `board restart`
// (/api/decker/stop with hold, first), and the board's own SIGTERM/SIGINT.
let deckerChild = null, deckerTimer = null, deckerFails = 0, deckerAwayWhy = null; // null: not heard from yet
let deckerSays = null; // Decker's last state() ({ state, card?, agent?, held, skipped, stack, detail? }), null: none yet
const DECKER_STOP_MS = Number(process.env.BOARD_DECKER_STOP_MS || 30000);
let deckerHeldUntil = 0; // the board is about to restart: Decker, stopped for it, isn't started again here meanwhile
const AWAY_SAYS = { 'Voice Operator is not running': "Voice Operator isn't running", 'speaker off': "Voice Operator's speaker is off", 'hands-free is off': 'hands-free is off everywhere' };
// Why Decker can't be heard, for the page (the bar greys its buttons out), or null: it can be, or it's muted.
function deckerAway() {
  if (config.deckerMuted === true) return null;
  if (!deckerChild) return "it isn't running (starting it again)";
  if (!deckerAwayWhy) return "it's starting";
  return deckerAwayWhy.length ? deckerAwayWhy.map((w) => AWAY_SAYS[w] ?? w).join('; ') : null;
}
// What Decker is doing, for the page's bullhorn: the board's own view first (muted, not running, stopping by the
// handshake, starting: no word from it yet, away: the reasons it was sent, which only clear once a fresh hands-free
// check agrees), then Decker's own state(). The states and their colours: CLAUDE.md (Decker) and the page's legend.
function deckerState() {
  if (config.deckerMuted === true) return { state: 'muted' };
  if (!deckerChild) return { state: 'off', detail: "it isn't running (starting it again)" };
  const counts = deckerSays ? { held: deckerSays.held ?? 0, skipped: deckerSays.skipped ?? 0, stack: deckerSays.stack ?? 0 } : {};
  if (deckerChild.stopping) return { state: 'stopping', detail: `asked to stop (${deckerChild.stopWhy}): finishing what it was doing, then saving it for the next Decker`, ...counts };
  if (!deckerAwayWhy || !deckerSays) return { state: 'starting', detail: "it's starting" };
  if (deckerAwayWhy.length) return { ...deckerSays, state: 'away', detail: deckerAway() };
  if (deckerSays.state === 'away') return { ...deckerSays, detail: "checking it can be heard" };
  return deckerSays;
}
// Ask Decker to stop (the handshake above); resolves once it has exited. Started again afterwards unless muted or held.
function stopDecker(why) {
  const c = deckerChild;
  if (!c) return Promise.resolve(false);
  if (c.stopping) return c.stopping;
  note(`decker: asked to stop (${why})`);
  c.stopWhy = why;
  c.stopping = new Promise((resolve) => {
    const kill = setTimeout(() => { note(`decker did not stop within ${(DECKER_STOP_MS + 5000) / 1000}s: killed`); c.kill('SIGKILL'); }, DECKER_STOP_MS + 5000);
    c.once('exit', () => { clearTimeout(kill); resolve(true); });
    c.on('message', (m) => { if (m?.readyToStop) note('decker saved what it was in the middle of and is stopping'); });
    try { c.send({ prepareStop: true, deadlineMs: DECKER_STOP_MS }); } catch { c.kill(); }
  });
  broadcast(); // the bullhorn shows it stopping
  return c.stopping;
}
function superviseDecker() {
  if (config.deckerMuted === true) {
    clearTimeout(deckerTimer); deckerTimer = null;
    if (deckerChild) stopDecker('muted');
    return;
  }
  if (deckerHeldUntil === Infinity) return; // the board is stopping
  if (Date.now() < deckerHeldUntil) { clearTimeout(deckerTimer); deckerTimer = setTimeout(() => { deckerTimer = null; superviseDecker(); }, deckerHeldUntil - Date.now() + 50); return; }
  if (deckerChild || deckerTimer) return;
  fs.mkdirSync(path.join(DATA_DIR, 'decker'), { recursive: true });
  const log = fs.openSync(path.join(DATA_DIR, 'decker', 'decker.log'), 'a');
  const child = spawn(process.execPath, [path.join(ROOT, 'decker', 'decker.mjs')], { cwd: ROOT, stdio: ['pipe', log, log, 'ipc'],
    env: { ...process.env, CARD_MODE_DECKER_CHILD: '1', BOARD_PORT: String(PORT), BOARD_DATA: DATA_DIR } });
  fs.closeSync(log);
  deckerChild = child;
  const started = Date.now();
  note(`decker started (pid ${child.pid})`);
  child.on('message', (m) => {
    if (deckerChild !== child) return;
    if (m?.state && typeof m.state === 'object') { deckerSays = m.state; broadcast(); return; }
    if (!Array.isArray(m?.away)) return;
    deckerAwayWhy = m.away.map(String);
    broadcast();
  });
  child.on('error', () => {});
  child.on('exit', (code, signal) => {
    if (deckerChild !== child) return;
    deckerChild = null; deckerAwayWhy = null; deckerSays = null;
    broadcast();
    // Stopped by the handshake: muted (stays off), held for a board restart, or a restart (started again at once).
    if (child.stopping) {
      note(child.stopWhy === 'muted' ? 'decker stopped (muted)' : `decker stopped (${child.stopWhy})`);
      superviseDecker();
      return;
    }
    deckerFails = Date.now() - started > 60000 ? 0 : deckerFails + 1;
    const wait = Math.min(30000, 1000 * 2 ** Math.max(0, deckerFails - 1));
    note(`decker exited (${signal ?? code}); starting it again in ${wait / 1000}s`);
    deckerTimer = setTimeout(() => { deckerTimer = null; superviseDecker(); }, wait);
  });
}
process.on('exit', () => deckerChild?.kill());
// Stopping the board (launchd's kickstart, `board restart`, Ctrl+C): Decker first, by the handshake. A second
// signal doesn't wait.
for (const sig of ['SIGTERM', 'SIGINT']) {
  process.on(sig, () => {
    if (deckerHeldUntil === Infinity) process.exit(0);
    deckerHeldUntil = Infinity;
    stopDecker(`the board is stopping (${sig})`).finally(() => process.exit(0));
  });
}

function restartSoon() {
  deckerHeldUntil = Infinity;
  stopDecker('the board is restarting').finally(() => setTimeout(() => {
    if (!AS_SERVICE) {
      const log = fs.openSync(path.join(DATA_DIR, 'server.log'), 'a');
      spawn(process.execPath, ['-e', `setTimeout(()=>require('child_process').spawn(process.argv[1],[process.argv[2]],{detached:true,stdio:'ignore',env:process.env}).unref(),800)`,
        process.execPath, path.join(ROOT, 'server.mjs')], { detached: true, stdio: ['ignore', log, log], env: process.env }).unref();
    }
    server.close();
    process.exit(0);
  }, 200));
}

// ---------- spawning agents from the board ----------
// The page's project + and fork buttons run a spawner: `<data>/spawn` (~/.card-mode/spawn) if it is an
// executable file, else the built-in tmux one in spawn/. Contract (spawn/README.md): `spawn --dir <dir>
// [--project <name>] [--name <agent>] [--fork <claude-session-id>]`, exit 0 = started (stdout shown), else
// stderr is the error. Fire and forget: the new session registers itself through /card-mode. `spawn kill
// --session <claude-session-id>` ends one it started (and keeps it from coming back after a reboot).
const SPAWN_OVERRIDE = path.join(DATA_DIR, 'spawn');
const SPAWN_BUILTIN = path.join(ROOT, 'spawn', 'spawn.mjs');
function spawner() {
  try { if (fs.statSync(SPAWN_OVERRIDE).isFile()) { fs.accessSync(SPAWN_OVERRIDE, fs.constants.X_OK); return { cmd: SPAWN_OVERRIDE, pre: [], own: true }; } } catch {}
  return { cmd: process.execPath, pre: [SPAWN_BUILTIN], own: false };
}
// One spawner call at a time: each reads and rewrites the registry (spawned.json), so two at once (agents falling
// asleep in the same tick, a wake during a spawn) could lose one's change.
let spawnerChain = Promise.resolve();
function runSpawner(args, cwd) {
  const run = spawnerChain.then(() => runSpawnerNow(args, cwd));
  spawnerChain = run.catch(() => {});
  return run;
}
function runSpawnerNow(args, cwd) {
  const s = spawner();
  return new Promise((resolve) => execFile(s.cmd, [...s.pre, ...args], { cwd: cwd ?? os.homedir(), timeout: 60000, maxBuffer: 1 << 20, env: process.env },
    (err, stdout, stderr) => resolve(err ? { ok: false, error: String(stderr || '').trim() || (err.killed ? 'the spawner timed out' : `the spawner failed (${err.code ?? err.message})`) }
      : { ok: true, output: String(stdout).trim() })));
}
// The built-in spawner's registry (spawned.json): which tmux session holds which Claude session. An agent whose
// session is listed was started by the board, so the board "owns" it: the page offers to kill it, and copies its
// `attach` command. A replacement spawner may write the same file. Re-read when it changes.
let spawnedCache = { mtime: -1, map: new Map() };
function spawnedSessions() { // Claude session id -> { attach? }
  const f = path.join(DATA_DIR, 'spawned.json');
  let mtime = 0;
  try { mtime = fs.statSync(f).mtimeMs; } catch {}
  if (mtime !== spawnedCache.mtime) {
    let list = [];
    try { list = mtime ? JSON.parse(fs.readFileSync(f, 'utf8')) : []; } catch {}
    spawnedCache = { mtime, map: new Map((Array.isArray(list) ? list : []).filter((e) => e?.session)
      .map((e) => [String(e.session), e.attach ? { attach: String(e.attach) } : {}])) };
  }
  return spawnedCache.map;
}
const expandHome = (p) => String(p).replace(/^~(?=\/|$)/, os.homedir());
// The Add project explorer: one directory's subdirectories (/api/dirs?path=~/code; `~` is home). Every one, hidden
// ones too (the page shows those only once a dot is typed), up to 2000. `shown`: the path with home as ~.
function listDirs(typed) {
  const full = path.resolve(expandHome(typed || '~'));
  const home = os.homedir();
  const shown = full === home || full.startsWith(home + '/') ? '~' + full.slice(home.length) : full;
  const out = { path: full, shown, parent: full === '/' ? null : path.dirname(full), dirs: [] };
  try {
    out.dirs = fs.readdirSync(full, { withFileTypes: true })
      .filter((d) => d.isDirectory() || (d.isSymbolicLink() && fs.statSync(path.join(full, d.name), { throwIfNoEntry: false })?.isDirectory()))
      .map((d) => d.name).sort((a, b) => a.localeCompare(b, undefined, { sensitivity: 'base' })).slice(0, 2000);
  } catch (e) {
    out.error = e.code === 'ENOENT' || e.code === 'ENOTDIR' ? 'no such directory' : e.code === 'EACCES' || e.code === 'EPERM' ? 'permission denied' : String(e.message);
  }
  return out;
}
// After a reboot, the built-in spawner brings back the sessions it started (a replacement looks after its own).
setTimeout(() => {
  if (spawner().own || !fs.existsSync(path.join(DATA_DIR, 'spawned.json'))) return;
  execFile(process.execPath, [SPAWN_BUILTIN, 'revive'], { timeout: 120000, env: process.env }, (err, stdout, stderr) => {
    for (const line of String(stdout).trim().split('\n').filter(Boolean)) note(`spawner: ${line}`);
    if (err) note(`spawner revive failed: ${String(stderr || err.message).trim()}`);
  });
}, Number(process.env.BOARD_REVIVE_DELAY_MS ?? 3000)).unref();

// ---------- HTTP ----------
const MIME = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.map': 'application/json', '.svg': 'image/svg+xml', '.png': 'image/png', '.webmanifest': 'application/manifest+json' };
const MAX_BODY = 2 * 1024 * 1024; // icons are the largest thing posted
function body(req) {
  return new Promise((resolve, reject) => {
    let s = '';
    req.on('data', (d) => {
      s += d;
      if (s.length > MAX_BODY) { reject(Object.assign(new Error('too large'), { status: 413 })); req.destroy(); }
    });
    // An agent's calls under a key the user renamed it away from mean the agent it is now (resolveAgent).
    const agentCall = req.url.startsWith('/api/agent/') && !req.url.startsWith('/api/agent/register');
    const remap = (b) => { if (agentCall && b && typeof b.agent === 'string') b.agent = resolveAgent(b.agent); return b; };
    req.on('end', () => { try { resolve(remap(s ? JSON.parse(s) : {})); } catch { resolve({}); } });
  });
}
const authorized = (req, url) => {
  const given = String(req.headers['x-card-mode-token'] || url.searchParams.get('t') || '');
  return given.length === TOKEN.length && crypto.timingSafeEqual(Buffer.from(given), Buffer.from(TOKEN));
};
const own = (obj, key) => Object.hasOwn(obj, key) && typeof obj[key] === 'function';
// Settings → Voice → Decker transcript: everything Decker and the user said (decker/conversation.jsonl, never
// trimmed), a page at a time. An item's index is its place among the file's lines (append-only, so it stays put).
// The file is read whole when it changes (about 200 bytes a line: months of talk are well under a few MB), then
// served from memory while its size and mtime hold.
let transcriptCache = null;
function deckerTranscript(before, limit) {
  const file = path.join(DATA_DIR, 'decker', 'conversation.jsonl');
  let st;
  try { st = fs.statSync(file); } catch { return { items: [], total: 0, older: false, newer: false }; }
  if (!transcriptCache || transcriptCache.size !== st.size || transcriptCache.mtimeMs !== st.mtimeMs) {
    const items = [];
    for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
      if (!line.trim()) continue;
      try { const m = JSON.parse(line); if (m && typeof m.text === 'string') items.push({ at: typeof m.at === 'string' ? m.at : null, role: String(m.role ?? ''), text: m.text }); } catch {}
    }
    transcriptCache = { size: st.size, mtimeMs: st.mtimeMs, items };
  }
  const all = transcriptCache.items, total = all.length;
  const end = before !== null && before >= 0 ? Math.min(before, total) : total;
  const start = Math.max(0, end - limit);
  return { items: all.slice(start, end).map((m, i) => ({ index: start + i, ...m })), total, older: start > 0, newer: end < total };
}

const json = (res, code, obj) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(obj)); };

// Voice Operator (a separate macOS app: dictation, speech) serves a transcription API on loopback only,
// at the port it writes here while it runs. The iPhone app (card-mode-mobile) can't reach that, so the
// board relays its routes, behind the board's token: /api/voice/transcriptions[/<id>[/audio|/finish]]
// → /v1/transcriptions[…] (open with {sample_rate}, POST raw s16le PCM to /audio, POST /finish for
// {text}, DELETE to discard). Bodies and answers pass through unchanged.
const VOICE_OPERATOR = path.join(os.homedir(), 'Library', 'Application Support', 'VoiceOperator', 'speech-service.json');
function voiceRelay(req, res, rest) {
  const ok = rest[0] === 'transcriptions' && rest.length <= 3 && (rest.length < 3 || rest[2] === 'audio' || rest[2] === 'finish');
  if (!ok) return json(res, 404, { error: 'no such voice route' });
  let port;
  try { port = JSON.parse(fs.readFileSync(VOICE_OPERATOR, 'utf8')).port; } catch {}
  if (!port) return json(res, 503, { error: 'voice_operator_not_running' });
  const headers = { 'content-type': req.headers['content-type'] || 'application/octet-stream' };
  if (req.headers['content-length']) headers['content-length'] = req.headers['content-length'];
  const up = http.request({ host: '127.0.0.1', port, method: req.method, path: '/v1/' + rest.map(encodeURIComponent).join('/'), headers }, (answer) => {
    res.writeHead(answer.statusCode, { 'content-type': answer.headers['content-type'] || 'application/json' });
    answer.pipe(res);
  });
  // Finishing waits for the transcript; Voice Operator gives up on its own after a while.
  up.setTimeout(60_000, () => up.destroy(new Error('timed out')));
  up.on('error', () => { if (!res.headersSent) json(res, 503, { error: 'voice_operator_not_running' }); else res.destroy(); });
  req.pipe(up);
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  const parts = url.pathname.split('/').filter(Boolean);
  try {
    // The page itself (no data in it) is open; the board's data and actions need the token.
    if (parts[0] === 'api' && !authorized(req, url)) return json(res, 401, { error: 'token required' });
    if (url.pathname.startsWith('/api/agent/') && url.searchParams.has('agent')) url.searchParams.set('agent', resolveAgent(url.searchParams.get('agent')));
    if (url.pathname === '/api/state') return json(res, 200, publicState());
    // The user's feed (see feedDiff): events after `since`, waiting up to `wait` seconds (55 at most) for some.
    // Without `since`: no events, just where the feed is now. `reset`: the client missed some (another boot, or
    // older than the oldest kept), so it should read the board afresh and carry on from `seq`.
    if (url.pathname === '/api/feed' && req.method === 'GET') {
      feed.polledAt = Date.now(); // Decker (or another user-side follower) is listening: agents can message "decker"
      const since = url.searchParams.has('since') ? Number(url.searchParams.get('since')) : null;
      const boot = url.searchParams.get('boot');
      const oldest = feed.events[0]?.seq ?? feed.seq + 1;
      if (since === null || !Number.isInteger(since) || (boot && boot !== BOOT) || since > feed.seq || since < oldest - 1) {
        return json(res, 200, { boot: BOOT, seq: feed.seq, events: [], ...(since !== null ? { reset: true } : {}) });
      }
      const deadline = Date.now() + Math.min(Number(url.searchParams.get('wait') || 0), 55) * 1000;
      let gone = false, wake = () => {};
      res.on('close', () => { if (!res.writableEnded) { gone = true; wake(); } });
      while (!gone && feed.seq === since && Date.now() < deadline) {
        await new Promise((r) => { const t = setTimeout(r, deadline - Date.now()); wake = () => { clearTimeout(t); r(); }; feed.waiters.push(wake); });
      }
      if (gone) return;
      if (feed.events[0] && since < feed.events[0].seq - 1) return json(res, 200, { boot: BOOT, seq: feed.seq, events: [], reset: true });
      return json(res, 200, { boot: BOOT, seq: feed.seq, events: feed.events.filter((e) => e.seq > since) });
    }
    // Dictation from the iPhone app (card-mode-mobile), relayed to Voice Operator on this Mac.
    if (parts[0] === 'api' && parts[1] === 'voice') return voiceRelay(req, res, parts.slice(2));
    // Which server this is: `board serve` restarts one started from other code (an older plugin version).
    // build: when the page's code last changed (a woken-up page compares it with its own, see client.ts).
    if (url.pathname === '/api/info') return json(res, 200, { root: ROOT, version: VERSION, service: AS_SERVICE, pid: process.pid,
      build: fs.statSync(path.join(ROOT, 'public', 'app.js')).mtimeMs });
    // The Settings panel.
    if (url.pathname === '/api/settings' && req.method === 'GET') {
      return json(res, 200, { settings: Object.entries(SETTINGS).map(([key, s]) => ({ key, ...s, value: settingValue(key) })),
        agentDefaults: agentSettingsTable(agentDefault),
        service: AS_SERVICE, serviceInstalled: fs.existsSync(PLIST), platform: process.platform });
    }
    if (url.pathname === '/api/settings' && req.method === 'POST') {
      const b = await body(req);
      // `agentDefault`: a per-agent setting's default for agents that join from now on (AGENT_SETTINGS).
      if (b.agentDefault !== undefined) {
        if (!Object.hasOwn(AGENT_SETTINGS, b.agentDefault)) return json(res, 400, { error: 'unknown agent setting' });
        if (!isAgentChoice(b.agentDefault, b.value)) return json(res, 400, { error: 'bad value' });
        config.agentDefaults = { ...config.agentDefaults, [b.agentDefault]: b.value };
        note(`new agents' ${b.agentDefault} = ${JSON.stringify(b.value)} (from the page)`);
        fs.writeFileSync(CONFIG_FILE, JSON.stringify(config, null, 1) + '\n');
        json(res, 200, {});
        return changed();
      }
      if (!Object.hasOwn(SETTINGS, b.key)) return json(res, 400, { error: 'unknown setting' });
      const kind = SETTINGS[b.key].kind;
      if (kind === 'agent' ? b.value !== null && typeof b.value !== 'string' : kind === 'text' ? b.value !== null && (typeof b.value !== 'string' || b.value.length > 500) : kind === 'choice' ? !isChoice(b.key, b.value) : typeof b.value !== 'boolean') return json(res, 400, { error: 'bad value' });
      if (b.value === null || (kind === 'text' && !b.value.trim())) delete config[b.key]; else config[b.key] = kind === 'text' ? b.value.trim() : b.value;
      note(`setting ${b.key} = ${JSON.stringify(b.value)} (from the page)`);
      fs.writeFileSync(CONFIG_FILE, JSON.stringify(config, null, 1) + '\n');
      json(res, 200, { restarting: SETTINGS[b.key].restart });
      if (b.key === 'deckerMuted') superviseDecker();
      if (SETTINGS[b.key].restart) restartSoon(); else changed();
      return;
    }
    // Decker's handshake from outside (tools/board.mjs): restart it (deploying Decker changes: the new Decker runs the
    // code on disk), or stop it before the board restarts (`hold`: not started again by this board for a minute).
    if (url.pathname === '/api/decker/restart' && req.method === 'POST') {
      if (config.deckerMuted === true) return json(res, 409, { error: 'Decker is muted (Settings): nothing to restart' });
      const was = deckerChild?.pid ?? null;
      if (deckerChild) await stopDecker('restart asked for (board decker restart)');
      else superviseDecker();
      return json(res, 200, { stopped: was, pid: deckerChild?.pid ?? null });
    }
    if (url.pathname === '/api/decker/stop' && req.method === 'POST') {
      const b = await body(req).catch(() => ({}));
      if (b?.hold) deckerHeldUntil = Math.max(deckerHeldUntil, Date.now() + 60000);
      const was = deckerChild?.pid ?? null;
      await stopDecker(b?.hold ? 'the board is about to restart' : 'stop asked for');
      return json(res, 200, { stopped: was });
    }
    // Run at login (macOS): install or remove the launchd service. tools/board.mjs does the work from
    // outside, since it has to stop this very process.
    if (url.pathname === '/api/service' && req.method === 'POST') {
      const b = await body(req);
      if (process.platform !== 'darwin') return json(res, 400, { error: 'login service is macOS only' });
      const log = fs.openSync(path.join(DATA_DIR, 'server.log'), 'a');
      spawn(process.execPath, [path.join(ROOT, 'tools', 'board.mjs'), 'service', b.install ? 'install' : 'uninstall'],
        { detached: true, stdio: ['ignore', log, log], env: { ...process.env, CARD_MODE_SERVICE: '' } }).unref();
      return json(res, 202, { ok: true });
    }
    if (url.pathname === '/api/connect') {
      // For the page's phone QR code, when `lan` is on: this board's tailnet addresses (never the Wi-Fi's), whether
      // Tailscale forwards the port to it (`forward`, see tailnetAddresses), and this computer's Tailscale control
      // server when it isn't Tailscale's own (the QR carries it, so the phone app joins the same tailnet with
      // nothing to type).
      const lan = settingValue('lan') || process.env.BOARD_LAN === '1';
      return json(res, 200, { lan, port: PORT, urls: lan ? tailnetAddresses().map((ip) => `http://${ip}:${PORT}/?t=${TOKEN}`) : [],
        forward: lan ? await tailnetForward() : null, tailscaleControl: lan ? await tailscaleControl() : null });
    }
    if (url.pathname === '/api/events') {
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive' });
      res.write(`event: boot\ndata: ${BOOT}\n\n`);
      res.write(`data: ${JSON.stringify(publicState())}\n\n`);
      streams.add(res);
      req.on('close', () => streams.delete(res));
      return;
    }
    // The Add project explorer's listing (listDirs).
    if (url.pathname === '/api/dirs' && req.method === 'GET') return json(res, 200, listDirs(url.searchParams.get('path') ?? ''));
    // Settings → Voice → Decker transcript (deckerTranscript): `limit` items (10 by default, 50 at most) before
    // index `before` (none: the newest), in the order they were said.
    if (url.pathname === '/api/user/decker/transcript' && req.method === 'GET') {
      const b = url.searchParams.get('before'), l = Number(url.searchParams.get('limit') ?? 10);
      const before = b !== null && /^\d+$/.test(b) ? Number(b) : null;
      return json(res, 200, deckerTranscript(before, Number.isInteger(l) ? Math.min(50, Math.max(1, l)) : 10));
    }
    // /api/user/<action>/<card?>
    if (parts[0] === 'api' && parts[1] === 'user' && req.method === 'POST') {
      const b = await body(req);
      // Start a new agent (a project's + in the filter list), or fork one (`fork`: the agent's key; its session, directory and
      // project are used). Runs the spawner (runSpawner) and says how it went.
      if (parts[2] === 'spawn') {
        let name = b.name ? String(b.name).trim() : '';
        if (name && !/^[A-Za-z][A-Za-z0-9 _-]{0,29}$/.test(name)) return json(res, 400, { error: 'an agent name is letters, digits, spaces, - or _ (up to 30), starting with a letter' });
        let dir, project = b.project ? String(b.project).trim() : '', fork;
        if (project && !/^[\w. -]{1,40}$/.test(project)) return json(res, 400, { error: 'a project name is letters, digits, spaces, ., - or _ (up to 40)' });
        if (b.fork !== undefined) {
          const a = typeof b.fork === 'string' && Object.hasOwn(state.agents, b.fork) ? state.agents[b.fork] : null;
          if (!a) return json(res, 404, { error: 'unknown agent' });
          if (!a.session) return json(res, 400, { error: `${a.name}'s Claude session id isn't known (it registered without one)` });
          fork = a.session;
          project = a.project ?? '';
          dir = a.cwd ?? state.projects?.[project]?.dir;
          if (!dir) return json(res, 400, { error: `${a.name}'s directory isn't known yet` });
        } else {
          if (!b.dir) return json(res, 400, { error: 'choose a project or a directory' });
          dir = path.resolve(expandHome(String(b.dir)));
          if (!fs.statSync(dir, { throwIfNoEntry: false })?.isDirectory()) return json(res, 400, { error: `no such directory: ${dir}` });
          project ||= path.basename(dir);
        }
        const mode = settingValue('spawnMode') || undefined; // Settings → New agents' permission mode, for every spawn ('': Claude Code's own)
        if (!name) name = await pickName(project || path.basename(dir || '')); // never left to the agent: the board knows every name in use
        const args = ['--dir', dir, ...(project ? ['--project', project] : []), ...(name ? ['--name', name] : []), ...(fork ? ['--fork', fork] : []), ...(mode ? ['--permission-mode', mode] : [])];
        const r = await runSpawner(args, dir);
        note(`spawn ${r.ok ? 'started' : 'failed'}: ${args.join(' ')}${r.ok ? (r.output ? ` (${r.output.split('\n')[0]})` : '') : `: ${r.error}`}`);
        if (!r.ok) return json(res, 500, { error: r.error });
        // A new project's directory is the one it was started in.
        if (project && !state.projects?.[project]?.dir) { state.projects ??= {}; state.projects[project] = { ...state.projects[project], name: project, dir }; save(); }
        // Shown as a placeholder until it registers under this name (an agent already listed under it needs none).
        const key = agentKey(name);
        if (key && !state.agents[key]) starting.set(key, { key, name, project, at: Date.now() });
        broadcast();
        return json(res, 200, { ok: true, output: r.output, name, permissionMode: mode ?? null });
      }
      // Add a project (the Add project button at the foot of the filter list): a name and its directory, then its icon
      // drawn in the background (drawProjectIcon; `icon`: what to draw, else its own icon is looked for). `strict`
      // (Decker's add_project): the directory must also look like a project and not be one already (notAProject).
      if (parts[2] === 'addProject') {
        const name = String(b.name ?? '').trim(), desc = String(b.icon ?? '').trim().slice(0, 300);
        if (!/^[\w. -]{1,40}$/.test(name)) return json(res, 400, { error: 'a project name is letters, digits, spaces, ., - or _ (up to 40)' });
        if (Object.hasOwn(state.projects ?? {}, name) || Object.values(state.agents).some((a) => a.project === name)) return json(res, 409, { error: `there's already a project called ${name}` });
        if (!b.dir || typeof b.dir !== 'string') return json(res, 400, { error: 'choose a directory' });
        const dir = path.resolve(expandHome(b.dir));
        if (!fs.statSync(dir, { throwIfNoEntry: false })?.isDirectory()) return json(res, 400, { error: `no such directory: ${dir}` });
        if (b.strict) { const why = notAProject(dir); if (why) return json(res, 400, { error: why }); }
        state.projects ??= {};
        state.projects[name] = { name, dir };
        note(`project ${name} added (${dir})`);
        changed();
        drawProjectIcon(name, dir, desc);
        return json(res, 200, { name, dir });
      }
      if (parts[2] === 'restamp') { // draw this card's stamp again (the user clicked it)
        const c = card(parts[3]);
        if (!c) return json(res, 404, { error: 'unknown' });
        delete c.iconFor; delete c.iconV;
        changed();
        return json(res, 200, {});
      }
      // Rename an agent (Rename… in its ⋯ menu, `board user rename`): as when it renames itself (moveAgent), but it
      // isn't asked: its old key stays an alias for it (resolveAgent), so its session carries on unchanged, and its
      // inbox gets a `renamed` event saying the new key. A key another agent holds, or keeps as an alias, is refused.
      if (parts[2] === 'renameAgent') {
        const k = parts[3];
        if (!k || !Object.hasOwn(state.agents, k)) return json(res, 404, { error: 'unknown agent' });
        const name = String(b.name ?? '').trim(), key = agentKey(name), a = state.agents[k];
        if (!/^[A-Za-z][A-Za-z0-9 _-]{0,29}$/.test(name)) return json(res, 400, { error: 'a name is letters, digits, spaces, - or _ (up to 30), starting with a letter' });
        if (name === a.name) return json(res, 200, { key: k, name });
        const holder = Object.hasOwn(state.agents, key) && key !== k ? state.agents[key] : null;
        const kept = state.aliases?.[key] && state.aliases[key].to !== k && Object.hasOwn(state.agents, state.aliases[key].to) ? state.agents[state.aliases[key].to] : null;
        if (holder || kept || (starting.has(key) && key !== k)) {
          return json(res, 409, { error: holder ? `${holder.name} is already another agent's name` : kept ? `${name} was ${kept.name}'s name: it still answers to it this session` : `an agent called ${name} is starting` });
        }
        if (key !== k) {
          const { old } = moveAgent(k, key);
          state.agents[key] = { ...old, ...state.agents[key], key, name };
          state.aliases ??= {};
          delete state.aliases[key]; // its own old name, taken back
          state.aliases[k] = { to: key, ...(old.session ? { session: old.session } : {}) };
        } else state.agents[k].name = name; // only the capitals change: the key stays
        note(`the user renamed agent ${a.name} (${k}) to ${name} (${key})`);
        toAgent({ type: 'renamed', agent: key, from: k, key, name,
          text: `The user renamed you to ${name} (key ${key}). Use --agent ${key} from now on (BOARD_AGENT too); your old key keeps working for this session.` });
        changed();
        return json(res, 200, { key, name });
      }
      // Colours, only ever the user's: an agent's own (Colour… in its ⋯ menu, `board user color`; null: its project's
      // again) and a project's (Colour… in the project's ⋯ menu).
      if (parts[2] === 'agentColor') {
        const k = resolveAgent(parts[3]);
        if (!k || !Object.hasOwn(state.agents, k)) return json(res, 404, { error: 'unknown agent' });
        if (b.color !== null && !isColor(b.color)) return json(res, 400, { error: `a colour is one of ${COLORS.join(', ')}, or null for its project's` });
        if (b.color) state.agents[k].color = b.color; else delete state.agents[k].color;
        note(`the user set ${k}'s colour to ${b.color ?? "its project's"}`);
        changed();
        return json(res, 200, { color: effectiveColor(state.agents[k]) ?? null });
      }
      if (parts[2] === 'projectColor') {
        const name = decodeURIComponent(parts.slice(3).join('/'));
        if (!projectNames().has(name)) return json(res, 404, { error: 'unknown project' });
        if (!isColor(b.color)) return json(res, 400, { error: `a colour is one of ${COLORS.join(', ')}` });
        state.projects ??= {};
        state.projects[name] = { ...state.projects[name], name, color: b.color };
        note(`the user set project ${name}'s colour to ${b.color}`);
        changed();
        return json(res, 200, {});
      }
      // One of an agent's own settings (AGENT_SETTINGS), from its Settings… in the ⋯ menu.
      if (parts[2] === 'agentSettings') {
        const k = parts[3];
        if (!k || !Object.hasOwn(state.agents, k)) return json(res, 404, { error: 'unknown agent' });
        if (!Object.hasOwn(AGENT_SETTINGS, b.key)) return json(res, 400, { error: 'unknown agent setting' });
        if (!isAgentChoice(b.key, b.value)) return json(res, 400, { error: 'bad value' });
        state.agents[k].settings = { ...state.agents[k].settings, [b.key]: b.value };
        const l = liveOf(k);
        if (b.key === 'autoCompactEarly') { delete l.autoSpent; delete l.autoBackoff; } // a new threshold starts afresh
        note(`${k}'s ${b.key} = ${JSON.stringify(b.value)} (from the page)`);
        changed();
        return json(res, 200, {});
      }
      // Compact an agent's session (like typing /compact there): queued here until the session's hooks module,
      // which polls between turns, takes it (/api/agent/compact). `cancel` drops one not yet taken.
      if (parts[2] === 'compact') {
        const k = parts[3];
        if (!k || !Object.hasOwn(state.agents, k)) return json(res, 404, { error: 'unknown agent' });
        const l = liveOf(k);
        if (b.cancel) {
          if (l.compact?.phase === 'queued') { delete l.compact; broadcast(); }
          return json(res, 200, {});
        }
        if (agentStatus(k) === 'disconnected') return json(res, 400, { error: 'that agent is disconnected' });
        // Asleep: wake it and compact it in one go (the compact waits in the queue; its hooks module takes it once the
        // resumed session is between turns).
        const asleep = agentStatus(k) === 'asleep';
        if (!l.compact) queueCompact(k, `compact asked for ${k}${asleep ? ' (asleep: waking it first)' : ''}`);
        if (asleep) void wakeAgent(k, 'compact asked for by the user');
        return json(res, 200, { id: l.compact.id });
      }
      // Kill an agent the board started (its session is in the spawner's registry): the spawner ends the session
      // (`spawn kill --session <id>`) and forgets it, so it isn't revived after a reboot. The agent is then gone at
      // once, like `board leave`: its open cards get the disconnected treatment. Agents started elsewhere: refused.
      if (parts[2] === 'kill') {
        const k = parts[3];
        if (!k || !Object.hasOwn(state.agents, k)) return json(res, 404, { error: 'unknown agent' });
        const a = state.agents[k];
        if (!a.session || !spawnedSessions().has(a.session)) return json(res, 403, { error: `${a.name} wasn't started by Card Mode, so the board won't kill it: close its session yourself` });
        const r = await runSpawner(['kill', '--session', a.session]);
        note(`kill ${a.name} (${k}, session ${a.session}) ${r.ok ? `done${r.output ? `: ${r.output.split('\n')[0]}` : ''}` : `failed: ${r.error}`}`);
        if (!r.ok) return json(res, 500, { error: spawner().own
          ? `Your spawner (${SPAWN_OVERRIDE}) couldn't kill ${a.name}: ${r.error}. A spawner ends a session it started with \`spawn kill --session <id>\` (see spawn/README.md).`
          : `Couldn't kill ${a.name}: ${r.error}` });
        const l = liveOf(k);
        l.left = true; l.seen = 0; delete l.compact; delete l.asking; // (its open poll, if any, ends as the session dies)
        if (a.asleep) { note(`${k} was asleep when killed`); delete a.asleep; delete l.waking; }
        changed();
        return json(res, 200, { ok: true, output: r.output });
      }
      // Put an agent the board started to sleep now (Sleep now in its ⋯ menu, `board user sleep`), or wake one that is
      // asleep (Wake, `board user wake`): see auto-sleep. Agents started elsewhere: refused.
      if (parts[2] === 'sleep' || parts[2] === 'wake') {
        const k = resolveAgent(parts[3]);
        if (!k || !Object.hasOwn(state.agents, k)) return json(res, 404, { error: 'unknown agent' });
        const a = state.agents[k];
        if (parts[2] === 'wake') {
          if (!a.asleep) return json(res, 200, { already: true });
          const r = await wakeAgent(k, 'the user (Wake)');
          return r.ok ? json(res, 200, { ok: true, ...(r.pending ? { pending: true } : {}) }) : json(res, 500, { error: `Couldn't wake ${a.name}: ${r.error}` });
        }
        if (!a.session || !spawnedSessions().has(a.session)) return json(res, 403, { error: `${a.name} wasn't started by Card Mode, so the board can't put it to sleep` });
        if (a.asleep) return json(res, 200, { already: true });
        const r = await sleepAgent(k, 'user');
        return r.ok ? json(res, 200, { ok: true }) : json(res, 500, { error: spawner().own
          ? `Your spawner (${SPAWN_OVERRIDE}) couldn't put ${a.name} to sleep: ${r.error}. A spawner does it with \`spawn sleep --session <id>\` (see spawn/README.md).`
          : `Couldn't put ${a.name} to sleep: ${r.error}` });
      }
      // Decker is talking about this card (it spoke of it or acted on it): see deckerFocus.
      if (parts[2] === 'focus') {
        const cid = String(b.card ?? '');
        if (!card(cid)) return json(res, 404, { error: 'unknown card' });
        const intent = b.intent ?? 'mention';
        if (!FOCUS_INTENTS.includes(intent)) return json(res, 400, { error: `intent is one of ${FOCUS_INTENTS.join(', ')}` });
        const t = Date.now();
        const same = deckerFocus?.card === cid && t - deckerFocus.at < FOCUS_MS;
        deckerFocus = { card: cid, since: same ? deckerFocus.since : t, at: t, intent };
        broadcast();
        return json(res, 200, {});
      }
      // The filter list's order (the sidebar / Agents screen, dragged by the user), shared by every browser:
      // { projects: [names] } orders the projects; { project, agents: [keys] } orders one project's agents
      // ('' or null: the agents with no project). Names not listed come after, in the default order. Agents never hear of it.
      if (parts[2] === 'filterOrder') {
        const list = (v) => Array.isArray(v) && v.length <= 500 && v.every((x) => typeof x === 'string' && x.length <= 100) ? [...new Set(v)] : null;
        const fo = state.filterOrder ??= { projects: [], agents: {} };
        if (b.projects !== undefined) {
          const l = list(b.projects);
          if (!l) return json(res, 400, { error: 'projects is a list of names' });
          fo.projects = l;
        } else if (b.agents !== undefined) {
          const l = list(b.agents), p = b.project == null ? '' : String(b.project);
          if (!l || p.length > 100) return json(res, 400, { error: 'agents is a list of agent keys, project a name' });
          fo.agents = { ...fo.agents, [p]: l };
        } else return json(res, 400, { error: 'send projects, or a project and its agents' });
        save();
        broadcast();
        return json(res, 200, { filterOrder: fo });
      }
      if (parts[2] === 'take-new') {
        const fresh = state.cards.filter((c) => !c.dismissed && !state.order.includes(c.id)).map((c) => c.id);
        state.order.push(...fresh);
        sortOrder(false);
        changed();
        return json(res, 200, {});
      }
      // The page's bug button: save its log (the last 3 s of events, and a snapshot) to a file, and give the
      // agent chosen in Settings (`bugAgent`) a card about it, waiting on them.
      if (parts[2] === 'bug') {
        const to = settingValue('bugAgent');
        if (!to || !state.agents[to]) return json(res, 400, { error: 'no agent chosen for bug reports (Settings)' });
        if (agentStatus(to) === 'disconnected') return json(res, 400, { error: 'the bug-report agent is disconnected' });
        const dir = path.join(os.tmpdir(), 'card-mode-bugs');
        fs.mkdirSync(dir, { recursive: true });
        const c = agent.create({ kind: 'concern', title: 'Bug report filed', body: '', agent: to });
        const file = path.join(dir, `${c.id}-${Date.now()}.json`);
        fs.writeFileSync(file, JSON.stringify({ log: b.log ?? [], snapshot: b.snapshot ?? {} }, null, 1));
        c.thread.push({ id: id('m'), role: 'user', text: `Bug report: the page's last 3 seconds of events are in ${file}`, at: now() });
        c.waiting = true;
        c.byUser = true;
        state.order.unshift(c.id);
        toAgent({ type: 'bug-report', card: c.id, title: c.title, text: `A bug was reported on the page. The last 3 seconds of events (pointer, scroll, focus, renders, holds, animations) and a snapshot of the page are in ${file}. Work out what went wrong; if you can't tell, ask the user on the card. Then retitle the card and fill it in as usual.`, msg: c.thread.at(-1).id });
        changed();
        return json(res, 200, { id: c.id, file });
      }
      if (parts[2] === 'new') {
        // A topic the user starts: it goes straight to the top of what they're reading.
        const text = String(b.text || '').trim();
        if (!text) return json(res, 400, { error: 'empty' });
        if (!state.agents[b.agent]) return json(res, 400, { error: 'pick an agent' });
        if (agentStatus(b.agent) === 'disconnected') return json(res, 400, { error: 'that agent is disconnected' });
        // Untitled until the agent names it (its first job on a new topic).
        const c = agent.create({ kind: 'topic', title: '', body: '', priority: 5, agent: b.agent });
        c.thread.push({ id: id('m'), role: 'user', text, at: now() });
        c.byUser = true;
        // "Start & dismiss": something for the agent to just do; the card goes straight to Recently dismissed.
        if (b.dismiss) { c.dismissed = true; c.dismissedAt = now(); }
        else { c.waiting = true; state.order.unshift(c.id); }
        toAgent({ type: b.dismiss ? 'new-topic-and-dismiss' : 'new-topic', card: c.id, title: c.title, text, msg: c.thread.at(-1).id });
        changed();
        return json(res, 200, { id: c.id });
      }
      // Delete a card whose agent is gone (disconnected, or forgotten): the only way a card is ever deleted.
      if (parts[2] === 'deleteCard') {
        const c = card(parts[3]);
        if (!c) return json(res, 404, { error: 'unknown' });
        if (c.agent && state.agents[c.agent] && agentStatus(c.agent) !== 'disconnected') return json(res, 400, { error: 'only cards of disconnected agents can be deleted' });
        state.cards = state.cards.filter((x) => x.id !== c.id);
        state.order = state.order.filter((x) => x !== c.id);
        state.inbox = state.inbox.filter((e) => e.card !== c.id);
        changed();
        return json(res, 200, {});
      }
      if (parts[2] === 'update-all') {
        for (const c of state.cards) if (!c.dismissed && c.pendingEdit && state.order.includes(c.id)) user.takeEdit(c);
        changed();
        return json(res, 200, {});
      }
      if (parts[2] === 'reorder') { sortOrder(true); changed(); return json(res, 200, {}); }
      // The user's side question to an agent, through Decker ("tell me more"): a message in its inbox, not on the
      // card, so the card's thread stays as it is; the agent answers with `board message decker`.
      if (parts[2] === 'message') {
        const k = parts[3];
        if (!k || !Object.hasOwn(state.agents, k)) return json(res, 404, { error: 'unknown agent' });
        const text = String(b.text ?? '').trim();
        if (!text) return json(res, 400, { error: 'the message is empty' });
        if (agentStatus(k) === 'disconnected') return json(res, 400, { error: `${state.agents[k].name} is disconnected (not listening), so it would not hear the question` });
        const c = b.card ? card(String(b.card)) : null;
        toAgent({ type: 'message', agent: k, from: 'decker', fromName: 'Decker', text: `${c ? `About card ${c.id} "${c.title || 'untitled'}": ` : ''}${text} ` +
          '(The user asks this through Decker, their voice receptionist, as a side question: answer with board message decker <your answer>, in a sentence or two they can hear, not on the card.)' });
        note(`message from the user (Decker) to ${k}`);
        save();
        return json(res, 200, { to: k, name: state.agents[k].name });
      }
      const c = card(parts[3]);
      if (!c || !own(user, parts[2])) return json(res, 404, { error: 'unknown' });
      user[parts[2]](c, b);
      changed();
      return json(res, 200, {});
    }
    // /api/agent/inbox?wait=N[&agent=key]: that agent's events (all of them without `agent`).
    if (url.pathname === '/api/agent/inbox') {
      const who = url.searchParams.get('agent');
      const mine = (e) => !who || e.agent === resolveAgent(who); // (renamed by the user mid-wait: still its events)
      const wait = Math.min(Number(url.searchParams.get('wait') || 0), 55) * 1000;
      const deadline = Date.now() + wait;
      const l = who ? liveOf(who) : null;
      if (l) { l.polls++; l.seen = Date.now(); delete l.left; }
      // A listener killed mid-wait (its `board next` stopped) must not be handed events: they'd be lost.
      let gone = false, wake = () => {};
      res.on('close', () => { if (!res.writableEnded) { gone = true; wake(); } });
      try {
        while (!gone && !state.inbox.some(mine) && Date.now() < deadline) {
          await new Promise((r) => { const t = setTimeout(r, deadline - Date.now()); wake = () => { clearTimeout(t); r(); }; waiters.push(wake); });
        }
      } finally { if (l) { l.polls--; l.seen = Date.now(); } }
      if (gone) return;
      const events = state.inbox.filter(mine);
      if (l && events.length) { l.busyUntil = Date.now() + 5 * 60000; idleReset(resolveAgent(who), 'it took events from its inbox'); }
      state.inbox = state.inbox.filter((e) => !mine(e));
      // What the agent has now read, per card: its replies answer up to here (`unread`).
      for (const e of events) {
        const c = card(e.card);
        if (c && e.msg && position(c, e.msg) > position(c, c.seenThrough)) c.seenThrough = e.msg;
      }
      save();
      return json(res, 200, { events });
    }
    if (url.pathname === '/api/agent/register' && req.method === 'POST') {
      const b = await body(req);
      let key = agentKey(b.name);
      if (!key) return json(res, 400, { error: 'name required' });
      // A name the user renamed this agent away from (state.aliases): its own session registering under it again (or
      // one that doesn't say its session) is that agent re-registering, so it keeps the user's name, and is told so.
      // Another session taking the old name is a new agent: the alias goes.
      let mapped = null;
      const alias = !Object.hasOwn(state.agents, key) && state.aliases?.[key];
      if (alias) {
        const to = state.agents[alias.to], s = b.session ? String(b.session) : undefined;
        if (to && (!s || !to.session || to.session === s)) {
          note(`${key} registered again under its old name; kept the user's name ${to.name} (${alias.to})`);
          mapped = { from: key, name: to.name };
          key = alias.to; b.name = to.name;
        } else delete state.aliases[key];
      }
      // project: optional, what the agent is working on (a repo name); shown on its cards before the agent.
      let project = b.project === undefined ? state.agents[key]?.project : String(b.project || '') || undefined;
      // A rename (`from`: the key this session registered under before): the old agent's cards, context
      // and liveness move to the new name, and the old one is gone at once, not left behind as a ghost.
      // Without `from`, the same Claude session (`session`, its CLAUDE_SESSION_ID) registering under another name is
      // a rename too: agents often re-register without saying who they were. (One session, one agent.)
      const session = b.session ? String(b.session) : undefined;
      const fromKey = b.from ? resolveAgent(String(b.from)) : session ? Object.keys(state.agents).find((k) => k !== key && state.agents[k].session === session) : undefined;
      const from = fromKey && fromKey !== key && Object.hasOwn(state.agents, fromKey) ? fromKey : null;
      // A name another connected agent holds (a different Claude session) is refused: a new agent picks its own name
      // rather than taking over someone else's cards. The same session again, `from` that very key (it says it is that
      // agent: --agent), or a name whose agent is disconnected is fine.
      const held = state.agents[key];
      if (held && !(session && held.session === session) && b.from !== key && agentStatus(key) !== 'disconnected' && (from || (session && held.session))) {
        note(`refused registering ${key}: another connected agent's name`);
        return json(res, 409, { error: `${held.name} is already another agent's name on the board (a different Claude session, still connected). Choose another name: board agents lists every agent, in every project. (If you are ${held.name}, in a new session, register with --agent ${key}.)` });
      }
      // (An `icon` from an older client is ignored: agents have only names.)
      let r;
      if (from) {
        r = moveAgent(from, key);
        if (b.project === undefined && !project) project = r.old.project;
        note(`renamed agent ${from} to ${key}`);
      }
      awoke(key, 'its session registered');
      const prev = state.agents[key];
      // A colour is the user's to give (/api/user/agentColor): one sent here is ignored; a set one is kept (a rename's too).
      const ownColor = prev?.color ?? (from ? r.old.color : undefined);
      state.agents[key] = { key, name: b.name, ...(isColor(ownColor) ? { color: ownColor } : {}),
        ...(project ? { project } : {}), ...(prev?.context ? { context: prev.context } : {}), ...(prev?.cwd ? { cwd: prev.cwd } : {}), ...((session ?? prev?.session) ? { session: session ?? prev.session } : {}), // a re-register without one keeps the known session (Fork needs it)
        // Its own settings: kept (a rename's too); a new agent takes Settings → New agents' defaults as they are now.
        ...(prev?.settings ? { settings: prev.settings } : prev || from ? {} : { settings: agentDefaults() }) };
      // Registering is a sign of life: a new agent must not count as quiet since the board started (it would be
      // forgotten within seconds, before it has made a card or started listening).
      { const l = liveOf(key); l.seen = l.acted = Date.now(); delete l.left; }
      starting.delete(key); // the placeholder the board showed for it, if it started it
      changed();
      return json(res, 200, { key, ...(mapped ? { name: mapped.name, note: `The user renamed you to ${mapped.name}: you are still ${mapped.name} (key ${key}), not ${mapped.from}. Use --agent ${key}; to take another name, register with the name you want.` } : {}) });
    }
    // A project's badge icon (any colours): an agent sets it when the user asks (`board project`).
    if (url.pathname === '/api/agent/project' && req.method === 'POST') {
      const b = await body(req);
      const name = String(b.name || '').trim();
      if (!name) return json(res, 400, { error: 'name required' });
      const { icon, error } = projectIconData(b);
      if (error) return json(res, 400, { error });
      // dir: the project's directory (absolute), where its + in the filter list starts agents.
      if (b.dir !== undefined && (typeof b.dir !== 'string' || !path.isAbsolute(b.dir))) return json(res, 400, { error: 'dir must be an absolute path' });
      // color: the user asked for it (`board project --color`), as Colour… in the project's ⋯ menu.
      if (b.color !== undefined && !isColor(b.color)) return json(res, 400, { error: `a colour is one of ${COLORS.join(', ')}` });
      state.projects ??= {};
      const color = b.color ?? state.projects[name]?.color;
      if (b.clear) state.projects[name] = { name, ...(color ? { color } : {}) }; // its colour stays (its agents wear it)
      else state.projects[name] = { ...state.projects[name], name, ...(icon ? { icon } : {}), ...(b.dir ? { dir: path.resolve(b.dir) } : {}), ...(color ? { color } : {}) };
      if (b.color) note(`project ${name}'s colour = ${b.color} (board project)`);
      changed();
      return json(res, 200, {});
    }
    // A compact the user asked for (/api/user/compact): the agent's session's hooks module polls for it
    // (GET), then says it started, and how it went (`done` with the new context size, or `error`).
    if (url.pathname === '/api/agent/compact') {
      if (req.method === 'GET') {
        const k = url.searchParams.get('agent');
        const c = k && Object.hasOwn(state.agents, k) ? live.get(k)?.compact : undefined;
        return json(res, 200, { request: c ? { id: c.id } : null });
      }
      const b = await body(req);
      if (typeof b.agent !== 'string' || !Object.hasOwn(state.agents, b.agent)) return json(res, 404, { error: 'unknown agent' });
      const l = liveOf(b.agent);
      if (!l.compact || l.compact.id !== b.id) return json(res, 200, { stale: true }); // cancelled, or given up on
      if (b.phase === 'started') l.compact.phase = 'compacting';
      else {
        const auto = l.compact.auto ? 'auto-' : '';
        if (b.error) { l.compactError = { text: String(b.error).slice(0, 300), at: Date.now() }; note(`${auto}compact for ${b.agent} failed: ${l.compactError.text}`); compactFailed(l); }
        else { delete l.compact; note(`${auto}compact for ${b.agent} done${Number.isFinite(b.tokens) ? ` (${Math.round(b.tokens)} tokens)` : ''}`); }
        if (Number.isFinite(b.tokens) && b.tokens >= 0) { l.context = Math.round(b.tokens); state.agents[b.agent].context = l.context; save(); autoCompact(b.agent, l.context); }
      }
      broadcast();
      return json(res, 200, {});
    }
    // The agent's session reports how full its context window is (tokens), after each turn: the plugin's
    // hooks module does it, not the agent (hooks/register.ts). In memory only, like liveness.
    if (url.pathname === '/api/agent/context' && req.method === 'POST') {
      const b = await body(req);
      if (typeof b.agent !== 'string' || !Object.hasOwn(state.agents, b.agent)) return json(res, 404, { error: 'unknown agent' });
      const hasTokens = b.tokens !== undefined;
      if (hasTokens && (!Number.isFinite(b.tokens) || b.tokens < 0)) return json(res, 400, { error: 'tokens must be a number' });
      if (b.cwd !== undefined && (typeof b.cwd !== 'string' || !path.isAbsolute(b.cwd) || b.cwd.length > 1000)) return json(res, 400, { error: 'cwd must be an absolute path' });
      if (!hasTokens && b.cwd === undefined) return json(res, 400, { error: 'tokens or cwd required' });
      const a = state.agents[b.agent], l = liveOf(b.agent);
      let dirty = false;
      // Kept with the agent too (saved), so a board restart doesn't blank it until the agent's next turn.
      if (hasTokens && l.context !== Math.round(b.tokens)) { l.context = Math.round(b.tokens); a.context = l.context; dirty = true; }
      // Where its session runs (forks start there); a project with no directory yet takes its agent's.
      if (b.cwd !== undefined && a.cwd !== b.cwd) { a.cwd = b.cwd; dirty = true; }
      if (a.cwd && a.project && !state.projects?.[a.project]?.dir) { state.projects ??= {}; state.projects[a.project] = { ...state.projects[a.project], name: a.project, dir: a.cwd }; dirty = true; }
      if (dirty) { save(); broadcast(); }
      if (hasTokens) autoCompact(b.agent, l.context);
      // The agent's threshold (0: off), and whether a compact waits for it: the hooks module then takes it at once.
      return json(res, 200, { autoCompactEarly: agentSetting(b.agent, 'autoCompactEarly'), compactQueued: !!l.compact });
    }
    // The agent's session started a turn of its main loop (`active: true`) or ended one (`false`), repeated every minute
    // while nothing changes: the hooks module does it, not the agent. Auto-sleep goes by it (a session that never
    // reports, or stopped reporting for TURN_LAPSE_MS, is never put to sleep). A report also says the session is
    // alive, so an asleep agent reporting is awake.
    if (url.pathname === '/api/agent/turn' && req.method === 'POST') {
      const b = await body(req);
      const k = typeof b.agent === 'string' ? resolveAgent(b.agent) : undefined;
      if (!k || !Object.hasOwn(state.agents, k)) return json(res, 404, { error: 'unknown agent' });
      if (typeof b.active !== 'boolean') return json(res, 400, { error: 'active must be true or false' });
      const l = liveOf(k), t = Date.now(), was = l.turn;
      l.turn = { active: b.active, heard: t, since: was && was.active === b.active ? was.since : t };
      if (b.active || was?.active) idleReset(k, b.active ? 'a turn is running' : 'a turn ended');
      if (state.agents[k].asleep) { awoke(k, 'its session reported a turn'); changed(); }
      return json(res, 200, { autoSleep: agentSetting(k, 'autoSleep') });
    }
    // An agent turning its own auto-sleep on or off (`board autosleep on|off`): the same setting as in its Settings….
    if (url.pathname === '/api/agent/autosleep' && req.method === 'POST') {
      const b = await body(req);
      const k = typeof b.agent === 'string' ? resolveAgent(b.agent) : undefined;
      if (!k || !Object.hasOwn(state.agents, k)) return json(res, 404, { error: 'unknown agent: say which agent you are (--agent)' });
      if (typeof b.on !== 'boolean') return json(res, 400, { error: 'on must be true or false' });
      state.agents[k].settings = { ...state.agents[k].settings, autoSleep: b.on };
      note(`${k}'s autoSleep = ${b.on} (board autosleep, from the agent)`);
      changed();
      const a = state.agents[k], owned = !!(a.session && spawnedSessions().has(a.session));
      return json(res, 200, { autoSleep: b.on, owned });
    }
    // The agent's session is showing a prompt in its terminal that waits for the user (`asking: true`, with the
    // tool and a one-line summary), or no longer is (`asking: false`). From the hooks module, not the agent.
    if (url.pathname === '/api/agent/permission' && req.method === 'POST') {
      const b = await body(req);
      if (typeof b.agent !== 'string' || !Object.hasOwn(state.agents, b.agent)) return json(res, 404, { error: 'unknown agent' });
      if (typeof b.asking !== 'boolean') return json(res, 400, { error: 'asking must be true or false' });
      const l = liveOf(b.agent), t = Date.now();
      if (b.asking) {
        const tool = String(b.tool || 'a tool').slice(0, 100), summary = b.summary ? String(b.summary).replace(/\s+/g, ' ').slice(0, 200) : undefined;
        const same = l.asking && l.asking.tool === tool && l.asking.summary === summary;
        if (!same) note(`${b.agent} is asking for permission: ${tool}${summary ? ` (${summary})` : ''}`);
        l.asking = { tool, ...(summary ? { summary } : {}), since: same ? l.asking.since : t, heard: t };
        idleReset(b.agent, 'a prompt is waiting in its terminal');
        l.seen = Math.max(l.seen, t); // a sign of life: once the prompt is answered it isn't counted as long gone
        if (!same) broadcast();
      } else if (l.asking) {
        note(`${b.agent} stopped asking for permission (${l.asking.tool}, after ${Math.round((t - l.asking.since) / 1000)}s)`);
        delete l.asking;
        l.seen = Math.max(l.seen, t);
        broadcast();
      }
      return json(res, 200, {});
    }
    // Which agent a Claude session is (`session`, its CLAUDE_SESSION_ID, which `board register` sends), or an agent
    // by key: { agent: { key, name, color, project?, session?, status } } or { agent: null }. The hooks module asks
    // when a session it doesn't know as an agent is resumed, in case it registered before the module kept notes.
    const agentOut = (k) => ({ key: k, name: state.agents[k].name, color: effectiveColor(state.agents[k]),
      ...(state.agents[k].project ? { project: state.agents[k].project } : {}), ...(state.agents[k].session ? { session: state.agents[k].session } : {}), status: agentStatus(k) });
    const bySession = (s) => (s ? Object.keys(state.agents).find((k) => state.agents[k].session === s) : undefined);
    if (url.pathname === '/api/agent/whois' && req.method === 'GET') {
      const a = url.searchParams.get('agent');
      const k = bySession(url.searchParams.get('session')) ?? (a && Object.hasOwn(state.agents, a) ? a : undefined);
      return json(res, 200, { agent: k ? agentOut(k) : null });
    }
    // Every agent on the board, for agents looking for each other (`board agents`): who, where (its session's
    // directory, else its project's), its Claude session and how many open cards it has.
    if (url.pathname === '/api/agent/agents' && req.method === 'GET') {
      return json(res, 200, { agents: Object.keys(state.agents).map((k) => {
        const a = state.agents[k], dir = a.cwd ?? (a.project ? state.projects?.[a.project]?.dir : undefined);
        return { ...agentOut(k), ...(dir ? { dir } : {}), openCards: state.cards.filter((c) => c.agent === k && !c.dismissed).length };
      }) });
    }
    // One agent messaging another (`board message`): a `message` event in the target's inbox, which its `board next`
    // prints. `to` is a key or a name. Refused when the target isn't listening (disconnected): it would sit unheard.
    if (url.pathname === '/api/agent/message' && req.method === 'POST') {
      const b = await body(req);
      const from = typeof b.agent === 'string' && Object.hasOwn(state.agents, b.agent) ? b.agent : undefined;
      if (!from) return json(res, 400, { error: 'say which agent you are (--agent): only a registered agent can send messages' });
      const want = String(b.to ?? '').trim().toLowerCase();
      const to = Object.hasOwn(state.agents, resolveAgent(want)) ? resolveAgent(want) : Object.keys(state.agents).find((k) => state.agents[k].name.toLowerCase() === want);
      // To Decker (the user's side question, /api/user/message): onto the user-side feed, for Decker to say.
      if (!to && want === 'decker') {
        if (!deckerChild && !(Date.now() - (feed.polledAt ?? 0) < 90000)) return json(res, 404, { error: 'Decker is not running, so nobody would hear it: answer on the card instead' });
        const text = String(b.text ?? '').trim();
        if (!text) return json(res, 400, { error: 'the message is empty' });
        feedPush({ type: 'decker-message', agent: from, agentName: state.agents[from].name, text });
        liveOf(from).acted = Date.now();
        note(`message from ${from} to decker`);
        return json(res, 200, { to: 'decker', name: 'Decker' });
      }
      if (!to) return json(res, 404, { error: `no agent "${b.to}" on the board (board agents lists them)` });
      if (to === from) return json(res, 400, { error: 'that is you' });
      const text = String(b.text ?? '').trim();
      if (!text) return json(res, 400, { error: 'the message is empty' });
      if (agentStatus(to) === 'disconnected') return json(res, 400, { error: `${state.agents[to].name} is disconnected (not listening), so it would not hear the message` });
      toAgent({ type: 'message', agent: to, from, fromName: state.agents[from].name, text });
      liveOf(from).acted = Date.now();
      note(`message from ${from} to ${to}`);
      save();
      return json(res, 200, { to, name: state.agents[to].name });
    }
    // A Claude session that was an agent came back (`claude --resume`): its listener died with the old process, and
    // the hooks module is about to get the agent listening again. The agent is found by session (it may have renamed
    // itself since the module's notes), else by key; one the board forgot meanwhile is brought back under the same
    // key, name and colour (and project) the module kept. A sign of life, so it isn't forgotten before it listens.
    if (url.pathname === '/api/agent/resume' && req.method === 'POST') {
      const b = await body(req);
      const session = b.session ? String(b.session) : undefined;
      let k = bySession(session) ?? (typeof b.agent === 'string' && Object.hasOwn(state.agents, b.agent) ? b.agent : undefined);
      let recreated = false;
      if (!k) {
        const key = typeof b.agent === 'string' ? b.agent.toLowerCase().replace(/[^a-z0-9-]/g, '') : '';
        if (!key || !b.name) return json(res, 404, { error: 'unknown agent' });
        state.agents[key] = { key, name: String(b.name), // (no colour: the one it sends is only what it wore)
          ...(b.project ? { project: String(b.project) } : {}), settings: agentDefaults() };
        k = key; recreated = true;
      }
      if (session) state.agents[k].session = session;
      awoke(k, 'its session resumed');
      const l = liveOf(k);
      l.seen = l.acted = Date.now(); delete l.left;
      note(`agent ${k} resumed (its Claude session came back${recreated ? '; brought back after being forgotten' : ''})`);
      changed();
      return json(res, 200, { agent: agentOut(k), recreated });
    }
    // /api/agent/<action>/<card?>
    if (parts[0] === 'api' && parts[1] === 'agent' && req.method === 'POST') {
      const b = await body(req);
      if (parts[2] === 'leave') { // a clean goodbye: disconnected at once, forgotten once its cards are gone
        if (b.agent && state.agents[b.agent]) { liveOf(b.agent).left = true; liveOf(b.agent).seen = 0; }
        changed();
        return json(res, 200, {});
      }
      if (parts[2] === 'create') { const c = agent.create(b); if (b.agent) { liveOf(b.agent).acted = Date.now(); idleReset(b.agent, 'it made a card'); } changed(); return json(res, 200, { id: c.id }); }
      const c = card(parts[3]);
      if (!c || !own(agent, parts[2])) return json(res, 404, { error: 'unknown' });
      if (c.agent) { liveOf(c.agent).acted = Date.now(); idleReset(c.agent, `it used ${parts[2]} on ${c.id}`); }
      touch(c);
      try { agent[parts[2]](c, b); } catch (e) { if (e instanceof BadRequest) return json(res, 400, { error: e.message }); throw e; }
      changed();
      return json(res, 200, {});
    }
    if (url.pathname === '/api/agent/cards') return json(res, 200, state.cards);
    // The manifest, asked for with the key: its start address carries the key (after the #), so an installed
    // or home-screen copy of the page can open the board. Without the key, the plain one.
    if (url.pathname === '/manifest.webmanifest' && url.searchParams.has('t') && authorized(req, url)) {
      const m = JSON.parse(fs.readFileSync(path.join(ROOT, 'public', 'manifest.webmanifest'), 'utf8'));
      m.start_url = `/?t=${encodeURIComponent(TOKEN)}`;
      res.writeHead(200, { 'content-type': MIME['.webmanifest'], 'cache-control': 'no-store' });
      return res.end(JSON.stringify(m));
    }
    // The page, asked for with the key: link the keyed manifest from the start (a phone reads it at load).
    if ((url.pathname === '/' || url.pathname === '/index.html') && url.searchParams.has('t') && authorized(req, url)) {
      const page = fs.readFileSync(path.join(ROOT, 'public', 'index.html'), 'utf8')
        .replace('href="/manifest.webmanifest"', `href="/manifest.webmanifest?t=${encodeURIComponent(TOKEN)}"`);
      res.writeHead(200, { 'content-type': MIME['.html'], 'cache-control': 'no-store', 'referrer-policy': 'no-referrer' });
      return res.end(page);
    }
    // static
    const file = path.join(ROOT, 'public', url.pathname === '/' ? 'index.html' : url.pathname);
    if (!file.startsWith(path.join(ROOT, 'public')) || !fs.existsSync(file)) { res.writeHead(404); return res.end('not found'); }
    // no-cache: revalidate every load, so a reload (or the iPhone app's web view) never runs an old build.
    res.writeHead(200, { 'content-type': MIME[path.extname(file)] || 'application/octet-stream', 'cache-control': 'no-cache' });
    fs.createReadStream(file).pipe(res);
  } catch (e) {
    json(res, e?.status || 500, { error: String(e?.message || e) });
  }
});

// The user's reading order: cards they have taken, in the order they took them; `byPriority`
// re-sorts it by the agent's proposed priorities (the "reorder" button).
function sortOrder(byPriority) {
  const live = new Set(state.cards.filter((c) => !c.dismissed).map((c) => c.id));
  state.order = state.order.filter((x) => live.has(x));
  if (byPriority) {
    for (const c of state.cards) if (c.proposedPriority !== null) { c.priority = c.proposedPriority; c.proposedPriority = null; }
    state.order.sort((a, b) => card(a).priority - card(b).priority);
  }
}

feedDiff(); // the feed starts from the board as it is now
trackWorking(); // …and so does the working-state diary
server.listen(PORT, '127.0.0.1', () => {
  console.log(`card mode on http://127.0.0.1:${PORT}/`);
  drawIcons(); // stamps missing or out of date (STAMP_VERSION)
  superviseDecker();
});
