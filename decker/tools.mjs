// Every tool Decker's model can call, in one table: its kind (a lookup, instant and silent, or an action, done as the
// user), its fields, a help line for the instructions, a short line for the reminder after a compaction, the names the
// model reaches for instead (aliases), an optional check beyond the fields, and what it does (run). The instructions'
// tool section (prompt.mjs), the reminder's tool list, the help tool, each tool's usage when it is called wrong, and
// the checking before anything runs all come from here: a tool is added in one place.
//
// Fields: { type, required, example, show }. Types: card (an id the board has, open or dismissed), agent (a key the
// board has), text (non-empty words), string, bool, priority (0-9), path (a full path, / or ~). `example` is how the
// field is written in the tool's usage; `show: false` leaves it out of the instructions' example (its help says when).
import os from 'node:os';
import path from 'node:path';
import { clockLine, localTime, snoozeUntil } from './clock.mjs';
import { PROJECT_TOOLS } from './project-tools.mjs';

const clip = (s, n) => { s = String(s ?? ''); return s.length > n ? `${s.slice(0, n)}…` : s; };
export const cardStatus = (c) => c.needs ? 'needs you' : c.waiting ? 'waiting on the agent' : c.working ? `working: ${c.working}` : c.dismissProposal ? 'done' : 'open';
export const AGENT_NAME = /^[A-Za-z][A-Za-z0-9 _-]{0,29}$/; // the board's rule (/api/user/spawn)
export const keyOf = (name) => String(name).toLowerCase().replace(/[^a-z0-9-]/g, '');
const asleep = (c) => !!c.snooze && Date.parse(c.snooze.until) > Date.now();
const CARD = { type: 'card', required: true, example: '"<id>"' };

export const TOOLS = {
  // ---------- lookups ----------
  list_cards: {
    kind: 'lookup',
    fields: { snoozed: { type: 'bool', example: 'true', show: false }, dismissed: { type: 'bool', example: 'true', show: false } },
    short: 'every open card, a line each',
    help: 'every open card, in the user\'s reading order, a line each: id, agent, priority, where it stands, title. Snoozed cards are left out; "snoozed": true lists only those, when the user asks for them; "dismissed": true lists the recently dismissed ones.',
    run(t, decker, { state }) {
      if (t.dismissed) {
        const gone = (state.dismissed ?? []).slice(0, 15);
        if (!gone.length) return 'list_cards: no dismissed cards.';
        return `list_cards (${gone.length} recently dismissed, newest first):\n${gone.map((c) => `${c.id} · ${state.agents[c.agent]?.name ?? c.agent} (${c.agent}) · dismissed${c.dismissedAt ? ` ${localTime(c.dismissedAt)}` : ''} · "${c.title || 'untitled'}"`).join('\n')}`;
      }
      const open = state.cards.filter((c) => asleep(c) === !!t.snoozed);
      const ids = [...state.order.filter((x) => open.some((c) => c.id === x)), ...open.filter((c) => !state.order.includes(c.id)).map((c) => c.id)];
      if (!ids.length) return t.snoozed ? 'list_cards: no snoozed cards.' : 'list_cards: no open cards.';
      return `list_cards (${ids.length} ${t.snoozed ? 'snoozed' : 'open'}):\n${ids.map((x) => { const c = open.find((y) => y.id === x);
        return `${c.id} · ${state.agents[c.agent]?.name ?? c.agent} (${c.agent}) · P${c.priority} · ${cardStatus(c)}${t.snoozed ? ` · snoozed until ${localTime(c.snooze.until)}` : ''}${c.pendingEdit ? ' · update proposed' : ''} · "${c.title || 'untitled'}"`; }).join('\n')}`;
    },
  },
  next_card: {
    kind: 'lookup',
    fields: {},
    short: 'the next card in the queue',
    help: 'the next card in the queue, for when the current card is settled and you move on.',
    async run(t, decker) {
      const r = decker.release(await decker.board.get('/api/state'), { next: true, tellEmpty: true }); // as it is now, after this reply's actions
      return r.lines.length ? `next_card:\n${r.lines.join('\n')}${r.notes.length ? `\n${r.notes.join('\n')}` : ''}` : `next_card: ${r.notes.join(' ') || 'nothing is waiting.'}`;
    },
  },
  read_card: {
    kind: 'lookup',
    fields: { card: CARD, since: { type: 'string', example: '"<message id>"', show: false } },
    short: 'one card in full, with its thread',
    help: 'one card in full: where it stands, what the agent needs, its body (with any update the agent proposed applied), and its recent thread with message ids. Add "since": "<message id>" for only what came after that message.',
    run(t, decker, { state, cards }) {
      const c = cards.find((x) => x.id === t.card);
      decker.focusCard(c.id);
      const p = c.pendingEdit;
      let thread = c.thread;
      if (t.since) { const i = thread.findIndex((m) => m.id === t.since); if (i >= 0) thread = thread.slice(i + 1); }
      const shown = thread.slice(-12);
      return [`read_card ${c.id}: "${p?.title ?? c.title}" — ${state.agents[c.agent]?.name ?? c.agent} (${c.agent}), P${c.priority}, ${c.dismissed ? 'DISMISSED' : cardStatus(c)}`,
        c.dismissed ? 'This card is dismissed: it is off the board (a reply on it brings it back).' : '',
        c.needs ? `Needs from the user: ${c.needs}` : '', p ? 'The agent proposed an update (shown applied below; accept takes it).' : '',
        c.ask && !c.ask.answered ? 'It has a form to answer on the page, which you cannot read.' : '',
        asleep(c) ? `Snoozed until ${localTime(c.snooze.until)}.` : '',
        decker.presented.has(c.id) && c.id !== decker.current ? `(${decker.backTo(c.id)})` : '',
        `Body:\n${clip(p?.body ?? c.body, 6000) || '(empty)'}`,
        thread.length > shown.length || c.history.length ? `(${c.history.length + thread.length - shown.length} earlier messages not shown)` : '',
        shown.length ? `Thread:\n${shown.map((m) => `[${m.id}] ${m.role === 'agent' ? 'AGENT' : 'USER'}: ${clip(m.text, 2000)}`).join('\n')}` : 'No messages.'].filter(Boolean).join('\n');
    },
  },
  list_agents: {
    kind: 'lookup',
    fields: {},
    short: 'every agent, and the projects to start agents in',
    help: 'every agent: key, name, project, whether it is connected, how many open cards; and the projects you can start agents in.',
    run(t, decker, { state }) {
      const rows = Object.entries(state.agents).map(([k, a]) => `${a.name} (${k}) · ${a.status}${a.project ? ` · project ${a.project}` : ''} · ${state.cards.filter((c) => c.agent === k).length} open cards`);
      const projects = Object.values(state.projects ?? {}).filter((p) => p.dir).map((p) => p.name).sort();
      return `${rows.length ? `list_agents:\n${rows.join('\n')}` : 'list_agents: no agents.'}\nProjects to start agents in: ${projects.join(', ') || 'none yet'}`;
    },
  },
  recall: {
    kind: 'lookup',
    fields: { search: { type: 'text', required: true, example: '"words"' } },
    short: 'searches the full record of your conversation with the user',
    help: 'searches the full record of your conversation with the user, including what your memory has since lost.',
    run(t, decker) {
      const words = String(t.search ?? '').toLowerCase().split(/\s+/).filter(Boolean);
      const hits = decker.files.conversation().filter((m) => words.every((w) => String(m.text).toLowerCase().includes(w))).slice(-8);
      return hits.length ? `recall "${t.search}":\n${hits.map((m) => `${m.at} ${m.role.toUpperCase()}: ${clip(m.text, 400)}`).join('\n')}` : `recall "${t.search}": nothing found.`;
    },
  },
  current_time: {
    kind: 'lookup',
    fields: {},
    aliases: ['time', 'get_time', 'clock', 'now'],
    short: 'the date and time where the user is',
    help: 'the date and time where the user is. Every message to you also opens with "Now:" and the time, so you always know it: never say you have no clock.',
    run: () => `current_time: ${clockLine()}`,
  },
  help: {
    kind: 'lookup',
    fields: {},
    short: 'every tool with its fields',
    help: 'every tool with its fields, when you are unsure how to call one.',
    run: () => `help: every tool ("required" fields must be given; the rest are optional):\n${Object.keys(TOOLS).map(usageLine).join('\n')}`,
  },

  // ---------- actions ----------
  reply: {
    kind: 'action',
    fields: { card: CARD, text: { type: 'text', required: true, example: '"..."' }, dismiss: { type: 'bool', example: 'false' } },
    aliases: ['reply_card', 'reply_to_card', 'answer_card', 'answer', 'respond'],
    short: 'replies on a card as the user',
    help: 'replies on a card. Write it as the user\'s own words, in their first person; never mention yourself. "dismiss": true also dismisses the card, only when the user asked for that too. A reply on a dismissed card brings it back.',
    check: (t, ctx) => (t.dismiss && ctx.dismissAllowed && !ctx.dismissAllowed(t.card) ? [dismissRefusal(t.card)] : []),
    async run(t, decker, { state }) {
      await decker.board.post(`/api/user/reply/${t.card}`, { text: t.text, dismiss: !!t.dismiss });
      return `replied on ${t.card} (to ${cardAgent(state, t.card)})${t.dismiss ? ' and dismissed it' : ''}`;
    },
  },
  new_card: {
    kind: 'action',
    fields: { agent: { type: 'agent', required: true, example: '"<key>"' }, text: { type: 'text', required: true, example: '"..."' } },
    aliases: ['new_topic', 'start_card', 'create_card', 'start_topic', 'create_topic', 'new_card_for'],
    short: 'starts a new card with an agent',
    help: 'starts a new card with an agent, as the user\'s first message. A disconnected agent cannot take one.',
    async run(t, decker, { state }) {
      const r = await decker.creating(() => decker.board.post('/api/user/new', { agent: t.agent, text: t.text, dismiss: !!t.dismiss }));
      if (!t.dismiss) decker.focusCard(r.id);
      return `started card ${r.id} with ${state.agents[t.agent]?.name ?? t.agent}`;
    },
  },
  dismiss: {
    kind: 'action',
    fields: { card: CARD },
    short: 'dismisses a card, only when the user asks',
    help: 'dismisses a card. Only when the user asks for it: "dismiss", "clear", "archive", "we\'re done with that", "get rid of it". If they name an agent with several open cards, ask which.',
    check: (t, ctx) => (ctx.dismissAllowed && !ctx.dismissAllowed(t.card) ? [dismissRefusal(t.card)] : []),
    async run(t, decker) { await decker.board.post(`/api/user/dismiss/${t.card}`); return `dismissed ${t.card}`; },
  },
  accept: {
    kind: 'action',
    fields: { card: CARD },
    short: 'takes the update and priority the agent proposed',
    help: 'takes the update and priority the agent proposed for the card.',
    async run(t, decker) { await decker.board.post(`/api/user/takeEdit/${t.card}`); await decker.board.post(`/api/user/takePriority/${t.card}`); return `accepted the update on ${t.card}`; },
  },
  set_priority: {
    kind: 'action',
    fields: { card: CARD, priority: { type: 'priority', required: true, example: '0-9' } },
    short: 'sets a card\'s priority (0-9, lower is more urgent)',
    help: 'lower is more urgent; 5 is normal.',
    async run(t, decker) { await decker.board.post(`/api/user/setPriority/${t.card}`, { priority: t.priority }); return `set ${t.card} to P${t.priority}`; },
  },
  summarize: {
    kind: 'action',
    fields: { card: CARD },
    short: 'asks the agent to fold the card\'s thread into its body',
    help: 'asks the agent to fold the card\'s thread into its body; like a reply, the card leaves the queue until the agent hands it back.',
    async run(t, decker, { state }) { await decker.board.post(`/api/user/summarize/${t.card}`); return `asked ${cardAgent(state, t.card)} to summarize ${t.card}`; },
  },
  skip: {
    kind: 'action',
    fields: { card: CARD },
    short: 'sets a card aside: it comes up again after the others',
    help: 'sets the card aside: it comes up again after all the others. Nothing on the board changes.',
    run(t, decker) { decker.skip(t.card); return `skipped ${t.card}: it comes back after the other cards`; },
  },
  snooze: {
    kind: 'action',
    fields: { card: CARD, for: { type: 'string', example: '"15m"' }, until: { type: 'string', example: '"2026-12-16 09:00"', show: false } },
    short: 'hides a card until then ("for": 15m, 2h, 3d; or "until": a local time)',
    help: 'hides the card until then ("for": minutes m, hours h or days d; or "until": a local time like "2026-12-16 09:00"). It comes back as news when it wakes.',
    check: (t) => (snoozeUntil(t) ? [] : ['snooze needs "for" (like 15m, 2h or 3d) or "until" (a future local time, like 2026-12-16 09:00)']),
    async run(t, decker) {
      const s = snoozeUntil(t);
      await decker.board.post(`/api/user/snooze/${t.card}`, s);
      return `snoozed ${t.card} until ${localTime(s.until)}`;
    },
  },
  ask_agent: {
    kind: 'action',
    fields: { card: CARD, text: { type: 'text', required: true, example: '"..."' } },
    short: 'the user\'s side question to a card\'s agent, off the card; answered later as an event',
    help: 'the user\'s question about the card to its agent, off the card, so the card stays as it is: for "tell me more" and "more details". Write it as the user\'s own question. The answer comes back as an event, which you say in the agent\'s part. A disconnected agent cannot take one.',
    async run(t, decker, { cards }) {
      const c = cards.find((x) => x.id === t.card) ?? { agent: t.agent };
      const r = await decker.board.post(`/api/user/message/${c.agent}`, { text: t.text, card: t.card });
      return `asked ${r.name} about ${t.card}, off the card; its answer comes as an event`;
    },
  },
  start_agent: {
    kind: 'action',
    fields: { project: { type: 'string', example: '"<project>"' }, dir: { type: 'path', example: '"<full path>"', show: false }, name: { type: 'string', example: '"..."' }, text: { type: 'string', example: '"..."' } },
    short: 'starts a new agent in a project (its first message optional)',
    help: 'starts a new agent in that project\'s directory (or "dir": "<full path>" instead of "project", only when the user gives a directory). Leave "name" out unless the user gives one: the board names it. "text" is the user\'s first message to it, which becomes a card with it once it joins the board, a minute or so later; leave it out if they gave none. Its confirmation, naming the agent, is said for you: add nothing about it.',
    check(t, ctx) {
      const { state } = ctx, bad = [];
      if (!t.project === !t.dir) bad.push('start_agent needs "project" or "dir", not both');
      else if (t.project && !state.projects?.[t.project]?.dir) bad.push(`no project "${t.project}" to start an agent in (projects: ${Object.values(state.projects ?? {}).filter((p) => p.dir).map((p) => p.name).join(', ') || 'none'})`);
      if (t.name !== undefined && !AGENT_NAME.test(String(t.name))) bad.push('an agent "name" is letters, digits, spaces, - or _, starting with a letter');
      else if (t.name !== undefined && Object.hasOwn(state.agents, keyOf(t.name))) bad.push(`there is already an agent named ${state.agents[keyOf(t.name)].name}: choose another name, or leave "name" out`);
      // An agent already on the board in that project (connected, or asleep: it wakes) takes new work as a new card,
      // unless the user asked for another agent (Dec 21: "a new card" became a second agent).
      if (!bad.length && !newAgentAsked(ctx)) {
        const there = agentsIn(state, t);
        if (there.length) bad.push(`NOTHING WAS DONE: ${there.map(([k, a]) => `${a.name} (${k})`).join(' and ')} ${there.length > 1 ? 'are' : 'is'} already on the board in ${projectOf(state, t)}, and the user did not ask for a new agent. For new work there, new_card with "agent": "${there[0][0]}"; start_agent only when the user asks for a new or another agent`);
      }
      return bad;
    },
    async run(t, decker, { state }) {
      // In the permission mode Settings gives new agents (the board applies it); named by the board unless the
      // user gave a name.
      const project = t.project ?? path.basename(path.resolve(String(t.dir).replace(/^~(?=$|\/)/, os.homedir())));
      const body = { project, dir: t.project ? state.projects[t.project].dir : t.dir, ...(t.name ? { name: t.name } : {}) };
      const r = await decker.board.post('/api/user/spawn', body);
      const name = r.name ?? t.name, key = keyOf(name);
      decker.expectAgent(key, { name, project, text: t.text ? String(t.text) : undefined });
      return { done: `started a new agent, ${name} (${key}), in ${project}${t.text ? '; the user\'s first message becomes a card with it once it joins the board' : ''}; it joins in a minute or so`, say: `Starting ${name} in ${project}.` };
    },
  },
  ...PROJECT_TOOLS,
};

// start_agent's project: the one named, else the one whose folder that is, else the folder's name (as run does).
const expand = (d) => path.resolve(String(d).replace(/^~(?=$|\/)/, os.homedir()));
const projectOf = (state, t) => t.project ?? Object.values(state.projects ?? {}).find((p) => p.dir && expand(p.dir) === expand(t.dir))?.name ?? path.basename(expand(t.dir));
// Agents on the board in start_agent's project that can take a card: anything but disconnected (asleep wakes).
const agentsIn = (state, t) => { const p = projectOf(state, t); return Object.entries(state.agents).filter(([, a]) => a.project === p && a.status !== 'disconnected'); };
// The user's words ask for a new agent, not just new work. `ctx.newAgentAsked()` (the driver: this turn's words, or
// the last turn's when Decker asked back) else `ctx.words`.
export const NEW_AGENT = /\b(?:new|another|second|fresh|extra|other)\s+agent\b|\bstart (?:up )?(?:an |a )?agent\b|\bspin up\b/i;
const newAgentAsked = (ctx) => (ctx.newAgentAsked ? ctx.newAgentAsked() : NEW_AGENT.test((ctx.words ?? []).join(' ')));

const cardAgent = (state, id) => { const k = (state.cards.find((c) => c.id === id) ?? {}).agent; return state.agents[k]?.name ?? k; };
export const dismissRefusal = (card) => `NOTHING WAS DONE: the user did not ask to dismiss ${card}. Ask "Dismiss it?"`;

export const LOOKUPS = new Set(Object.keys(TOOLS).filter((k) => TOOLS[k].kind === 'lookup'));
export const ACTIONS = new Set(Object.keys(TOOLS).filter((k) => TOOLS[k].kind === 'action'));
export const ALIASES = Object.fromEntries(Object.entries(TOOLS).flatMap(([k, t]) => (t.aliases ?? []).map((a) => [a, k])));

// ---------- usage, as the model reads it ----------
// The instructions' example: {"tool": "reply", "card": "<id>", "text": "...", "dismiss": false}.
export function example(name) {
  const f = Object.entries(TOOLS[name].fields).filter(([, s]) => s.show !== false);
  return `{${[`"tool": "${name}"`, ...f.map(([k, s]) => `"${k}": ${s.example}`)].join(', ')}}`;
}
// The full usage (help, and a tool called wrong): every field, which are required, and the help line.
export function usageLine(name) {
  const t = TOOLS[name], f = Object.entries(t.fields);
  const all = `{${[`"tool": "${name}"`, ...f.map(([k, s]) => `"${k}": ${s.example}`)].join(', ')}}`;
  const req = f.filter(([, s]) => s.required).map(([k]) => k), opt = f.filter(([, s]) => !s.required).map(([k]) => k);
  return `- ${all}${f.length ? ` (${[req.length ? `required: ${req.join(', ')}` : '', opt.length ? `optional: ${opt.join(', ')}` : ''].filter(Boolean).join('; ')})` : ''} ${t.help}`;
}
// The instructions' tool section: lookups, then actions, each line its example and help.
export function toolSection() {
  const line = (k) => `- ${example(k)} ${TOOLS[k].help}`;
  return ['Tools. Lookups are instant: call them with an empty "say", and you get the results and reply again. Never announce one. Actions in the same reply as lookups are done at once; you are told so with the results, and confirm them in your next reply.',
    ...[...LOOKUPS].map(line), 'Actions act as the user, exactly as the user would on the board:', ...[...ACTIONS].map(line)].join('\n');
}
// One line per tool, for the reminder after a compaction: reply {card, text, dismiss?}: replies on a card as the user.
export function shortList() {
  return Object.entries(TOOLS).map(([k, t]) => { const f = Object.entries(t.fields).map(([n, s]) => (s.required ? n : `${n}?`));
    return `- ${k}${f.length ? ` {${f.join(', ')}}` : ''}: ${t.short}`; }).join('\n');
}

// ---------- checking one tool ----------
// What is wrong with one tool call, before anything runs: [] when it can run. ctx: { state, cards, dismissAllowed? }.
export function problems(t, { state, cards, ...rest }) {
  const spec = TOOLS[t.tool];
  if (!spec) return [`there is no tool "${t.tool}" (the tools are: ${Object.keys(TOOLS).join(', ')}; a new card is new_card with "agent" and "text"; {"tool": "help"} lists them with their fields)`];
  const bad = [];
  const open = () => { const ids = state.cards.map((c) => c.id); return ids.length ? ` (open cards: ${ids.slice(0, 12).join(', ')})` : ''; };
  for (const [k, f] of Object.entries(spec.fields)) {
    const v = t[k];
    const missing = v === undefined || v === null || (f.type === 'text' && !String(v).trim());
    if (missing) {
      if (f.required) bad.push(f.type === 'path' ? `${t.tool} needs "${k}", a full path` : `${t.tool} needs "${k}"`);
      continue;
    }
    if (f.type === 'card' && !cards.some((c) => c.id === v)) bad.push(`no card "${v}"${open()}`);
    else if (f.type === 'agent' && !Object.hasOwn(state.agents, v)) bad.push(`no agent "${v}" (agents: ${Object.keys(state.agents).join(', ')})`);
    else if (f.type === 'text' && typeof v !== 'string') bad.push(`${t.tool} "${k}" must be text`);
    else if (f.type === 'string' && typeof v !== 'string') bad.push(`${t.tool} "${k}" must be text`);
    else if (f.type === 'bool' && typeof v !== 'boolean') bad.push(`${t.tool} "${k}" must be true or false`);
    else if (f.type === 'priority' && !(Number.isInteger(v) && v >= 0 && v <= 9)) bad.push(`${t.tool} needs "${k}" 0-9`);
    else if (f.type === 'path' && (typeof v !== 'string' || !/^[~/]/.test(v))) bad.push(`${t.tool} needs "${k}", a full path`);
  }
  // The tool's own rules, once its fields are sound (they may rely on them).
  if (!bad.length && spec.check) bad.push(...spec.check(t, { state, cards, ...rest }));
  return bad;
}
