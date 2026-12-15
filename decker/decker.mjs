#!/usr/bin/env node
// Decker: Card Mode's voice receptionist. It follows the board's feed (`board feed`), tells the user what
// came in, reads cards aloud in the agents' own voices, and carries the user's answers back as replies on
// the cards (`board user`). A Sonnet session (model.mjs) decides what to say; this driver owns everything
// that must not be left to it: what the user actually heard, holding news while they talk, checking every
// card and agent it names before anything is done or said, and when to speak up.
//
//   node decker/decker.mjs --text      type to Decker; it "speaks" by printing (text-speaker.mjs)
//
// Its files are in <board data>/decker: session.json (the model session), cursor.json (where it is in the
// feed), conversation.jsonl (everything said, never trimmed: `recall` searches it), log.jsonl (every turn).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import readline from 'node:readline';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { SYSTEM_PROMPT, renderTurn } from './prompt.mjs';
import { speechParts, heardOf } from './speech.mjs';
import { classify, fromBoard } from './news.mjs';
import { makeModel, Busy } from './model.mjs';
import { textSpeaker } from './text-speaker.mjs';

const PROMPT_HASH = crypto.createHash('sha256').update(SYSTEM_PROMPT).digest('hex').slice(0, 16);
const MAX_STEPS = 5;
const RECAP = 10; // exchanges carried into a new session
const LOOKUPS = new Set(['list_cards', 'read_card', 'list_agents', 'recall', 'current_time']);
const ACTIONS = new Set(['reply', 'new_topic', 'dismiss', 'accept', 'set_priority', 'summarize']);
const clip = (s, n) => { s = String(s ?? ''); return s.length > n ? `${s.slice(0, n)}…` : s; };
const cardStatus = (c) => c.needs ? 'needs you' : c.waiting ? 'waiting on the agent' : c.working ? `working: ${c.working}` : c.dismissProposal ? 'done' : 'open';

// ---------- the board ----------
export function boardClient({ port = Number(process.env.BOARD_PORT || 48231), dataDir }) {
  const base = `http://127.0.0.1:${port}`;
  const token = () => { try { return fs.readFileSync(path.join(dataDir, 'token'), 'utf8').trim(); } catch { return ''; } };
  const call = async (p, init = {}) => {
    const r = await fetch(base + p, { ...init, headers: { ...(init.headers || {}), 'x-card-mode-token': token() } });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(j.error || `${r.status}`);
    return j;
  };
  return {
    get: (p) => call(p),
    post: (p, b = {}) => call(p, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(b) }),
    // The feed, forever: onEvents(events, cursor); a missed stretch (the board restarted) comes as a 'reset' event.
    async follow(cursor, onEvents, stopped = () => false) {
      let { boot, seq } = cursor ?? {};
      let down = false;
      while (!stopped()) {
        try {
          const r = await call(seq === undefined ? '/api/feed' : `/api/feed?since=${seq}&wait=50${boot ? `&boot=${boot}` : ''}`);
          down = false;
          const events = r.reset ? [{ type: 'reset' }] : r.events;
          boot = r.boot; seq = r.seq;
          onEvents(events, { boot, seq });
        } catch (e) {
          if (!down) onEvents([{ type: 'unreachable', error: e.message }], { boot, seq });
          down = true;
          await new Promise((r) => setTimeout(r, 3000));
        }
      }
    },
  };
}

// ---------- Decker's files ----------
export function store(dir) {
  fs.mkdirSync(dir, { recursive: true });
  const read = (f) => { try { return JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8')); } catch { return undefined; } };
  const write = (f, v) => fs.writeFileSync(path.join(dir, f), JSON.stringify(v, null, 1));
  const append = (f, v) => fs.appendFileSync(path.join(dir, f), JSON.stringify({ at: new Date().toISOString(), ...v }) + '\n');
  return {
    dir,
    session: () => read('session.json'), saveSession: (s) => write('session.json', s),
    cursor: () => read('cursor.json'), saveCursor: (c) => write('cursor.json', c),
    record: (role, text) => append('conversation.jsonl', { role, text }),
    log: (v) => append('log.jsonl', v),
    conversation: () => { try { return fs.readFileSync(path.join(dir, 'conversation.jsonl'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)); } catch { return []; } },
  };
}

// ---------- the receptionist ----------
export class Decker {
  constructor({ board, speaker, model, files, settleMs = 2000, quietMs = 15000, digestCount = 3, digestAgeMs = 5 * 60000, onError = () => {} }) {
    Object.assign(this, { board, speaker, model, files, settleMs, quietMs, digestCount, digestAgeMs, onError });
    this.words = [];        // what the user said, not yet given to the model
    this.news = [];         // classified feed events, not yet given to the model: { level, card?, agent?, line, at, seq }
    this.notes = [];        // things the model must be told at the start of its next message
    this.untold = new Map(); // news given to the model that the user hasn't heard: key (card or agent:key) -> { line, seq, level }
    this.seq = 0;           // numbers news, so hearing a card's part marks only news older than that reply
    this.busy = false; this.turn = null; this.speech = null; this.lastTalk = 0; this.timer = null;
    this.compacting = 0;    // when a compaction for size started (0: none known)
  }

  // ---------- inputs ----------
  hear(text) {
    text = String(text).trim();
    if (!text) return;
    this.lastTalk = Date.now();
    // Talking over Decker cuts it off; talking while it thinks makes its answer stale (dropped, nothing done).
    if (this.speech) this.speech.cancel(Date.now());
    if (this.turn) this.turn.superseded = true;
    this.words.push(text);
    this.files.record('user', text);
    this.kick();
  }

  feed(events) {
    for (const e of events) {
      if (e.type === 'reset') { this.notes.push('THE BOARD RESTARTED: events may have been missed. Look with list_cards before relying on what you knew.'); continue; }
      if (e.type === 'unreachable') { this.files.log({ kind: 'board-unreachable', error: e.error }); continue; }
      const c = classify(e);
      // The user dealt with it at the screen: news about it they haven't heard is dropped.
      if (c.handled) { this.news = this.news.filter((n) => n.card !== c.handled); this.untold.delete(c.handled); }
      if (c.done) { this.news = this.news.filter((n) => n.agent !== c.done); this.untold.delete(`agent:${c.done}`); }
      if (c.level) this.news.push({ ...c, at: Date.now(), seq: ++this.seq });
    }
    this.kick();
  }

  // The first time Decker runs on a board (no place in the feed yet), what is already there is news.
  seed(state) {
    for (const n of fromBoard(state)) this.news.push({ ...n, at: Date.now() - this.settleMs, seq: ++this.seq });
    this.kick();
  }

  // ---------- when to take a turn ----------
  kick() {
    clearTimeout(this.timer);
    if (this.busy) return;
    if (this.words.length) { this.runTurn(); return; }
    if (!this.news.length) return;
    const now = Date.now();
    const settled = this.news.filter((n) => now - n.at >= this.settleMs);
    const quiet = now - this.lastTalk >= this.quietMs;
    const urgent = settled.some((n) => n.level === 'urgent');
    const enough = settled.length >= this.digestCount || settled.some((n) => now - n.at >= this.digestAgeMs);
    if (quiet && (urgent || enough)) { this.runTurn(); return; }
    this.timer = setTimeout(() => this.kick(), 500);
  }

  // ---------- a turn ----------
  async runTurn() {
    this.busy = true;
    const turn = { superseded: false };
    this.turn = turn;
    const words = this.words.splice(0), notes = this.notes.splice(0);
    let news = this.news.splice(0);
    const upTo = this.seq;
    try {
      const state = await this.board.get('/api/state');
      const cards = await this.board.get('/api/agent/cards');
      // An agent that stopped listening matters only while it has open cards.
      news = news.filter((n) => !n.gone || state.cards.some((c) => c.agent === n.agent));
      for (const n of news) this.untold.set(n.card ?? `agent:${n.agent}`, n);
      if (!words.length && !news.length) { this.notes.unshift(...notes); return; }
      const ctx = { state, cards, names: Object.fromEntries(Object.entries(state.agents).map(([k, a]) => [k, a.name])) };
      if (words.length && this.compacting && Date.now() - this.compacting < 120000) this.speakNow([{ from: 'decker', text: 'Compacting.' }], ctx, upTo);
      let prompt = renderTurn({ notes, events: news.map((n) => n.line), words, waiting: this.waiting(state), untold: this.untoldLines(news) });
      for (let step = 0; step < MAX_STEPS; step++) {
        const answer = await this.ask(prompt);
        this.files.log({ kind: 'step', step, prompt, reply: answer.result, context: answer.context_tokens });
        if (turn.superseded) { this.dropped(answer.result); return; }
        const parsed = parseReply(answer.result);
        if (parsed.error) { prompt = `YOUR REPLY WAS NOT VALID (${parsed.error}). NOTHING WAS DONE OR SAID. Reply with exactly one JSON object.`; continue; }
        const bad = check(parsed, ctx);
        if (bad.length) { prompt = `NOTHING WAS DONE AND NOTHING YOU SAID WAS SPOKEN: ${bad.join('; ')}.`; continue; }
        const lookups = parsed.tools.filter((t) => LOOKUPS.has(t.tool));
        if (lookups.length) {
          const results = await Promise.all(lookups.map((t) => this.lookup(t, ctx).catch((e) => `${t.tool} failed: ${e.message}`)));
          const ignored = parsed.tools.length > lookups.length || parsed.say.length;
          prompt = `TOOL RESULTS:\n${results.join('\n\n')}${ignored ? '\n\n(The rest of that reply was not done or said: call lookups on their own, with an empty "say".)' : ''}`;
          continue;
        }
        if (turn.superseded) { this.dropped(answer.result); return; }
        const done = [];
        const failed = [];
        for (const t of parsed.tools) {
          try { done.push(await this.act(t, ctx)); } catch (e) { failed.push(`${describe(t)} failed: ${e.message}`); }
        }
        if (failed.length) {
          prompt = `${done.length ? `DONE: ${done.join('; ')}.\n` : ''}FAILED: ${failed.join('; ')}.\nNothing you said was spoken. Reply again with what the user should hear (do not repeat what was done).`;
          continue;
        }
        if (done.length) this.notes.push(`DONE: ${done.join('; ')}.`);
        await this.say(parsed.say, ctx, upTo);
        return;
      }
      this.notes.push('Your last turn ran out of steps: nothing more was said.');
    } catch (e) {
      this.files.log({ kind: 'error', error: String(e.stack || e) });
      this.onError(e);
      // The words are not lost: they wait for the next turn.
      if (e instanceof Busy) this.words.unshift(...words);
      else this.notes.push(`Your last turn failed (${e.message}); the user heard nothing from it.`);
    } finally {
      this.busy = false; this.turn = null;
      setTimeout(() => this.kick(), 0);
    }
  }

  // The user spoke before the answer was heard: none of it is done or said, and the model is told so.
  dropped(text) {
    const parsed = parseReply(text);
    const actions = parsed.error ? [] : parsed.tools.filter((t) => ACTIONS.has(t.tool));
    this.notes.push(`NOT DONE: the user spoke before your last reply was heard, so none of it was said${actions.length ? ` or done. Actions not done: ${actions.map((t) => JSON.stringify(t)).join(' ')}` : ''}.`);
  }

  async ask(prompt) {
    const saved = this.files.session();
    const fresh = !saved || saved.promptHash !== PROMPT_HASH;
    if (fresh) {
      const recap = this.files.conversation().filter((m) => m.role === 'user' || m.role === 'decker').slice(-RECAP * 2);
      if (recap.length) prompt = `EARLIER CONVERSATION:\n${recap.map((m) => `${m.role === 'user' ? 'USER' : 'YOU'}: ${m.text}`).join('\n')}\n\n${prompt}`;
    }
    let answer;
    for (let tries = 0; ; tries++) {
      try { answer = await this.model.ask({ prompt, systemPrompt: fresh ? SYSTEM_PROMPT : undefined, sessionId: fresh ? undefined : saved.sessionId }); break; }
      catch (e) { if (!(e instanceof Busy) || tries >= 5) throw e; await new Promise((r) => setTimeout(r, 1000)); }
    }
    this.files.saveSession({ sessionId: answer.session_id, promptHash: PROMPT_HASH });
    this.compacting = answer.next_compaction?.trigger === 'size' ? Date.now() : 0;
    if (answer.compaction) this.files.log({ kind: 'compaction', ...answer.compaction });
    return answer;
  }

  // ---------- speaking ----------
  // Said while the turn goes on (not awaited); what the turn says next waits for it.
  speakNow(say, ctx, upTo) { this.say(say, ctx, upTo); }

  async say(say, ctx, upTo) {
    const parts = speechParts(say, ctx.names);
    if (!parts.length) return;
    const before = this.speaking;
    let finished;
    this.speaking = new Promise((r) => { finished = r; });
    try { await before; return await this.sayParts(parts, upTo); } finally { finished(); }
  }

  async sayParts(parts, upTo) {
    const speech = this.speaker.speak(parts);
    this.speech = speech;
    const result = await speech.done;
    if (this.speech === speech) this.speech = null;
    this.lastTalk = Date.now();
    const h = heardOf(parts, result.completed ? Infinity : result.offset);
    // A card's news is heard once its agent's part is heard to the end (only news older than this reply).
    for (const i of h.whole) {
      const k = parts[i].card;
      if (k && (this.untold.get(k)?.seq ?? Infinity) <= upTo) this.untold.delete(k);
    }
    this.files.record('decker', h.heard);
    if (h.cut) this.notes.push(`THE USER CUT YOU OFF. They heard: "${h.heard}". They did not hear: "${h.unheard}".`);
  }

  // ---------- what the model sees ----------
  waiting(state) {
    const out = state.cards.filter((c) => c.needs && !c.snooze).map((c) => `${c.id} ${state.agents[c.agent]?.name ?? c.agent} (${c.agent}): "${c.title}", needs: ${clip(c.needs, 200)}`);
    for (const [k, a] of Object.entries(state.agents)) if (a.asking) out.push(`${a.name} (${k}) is waiting on a prompt in its terminal: ${a.asking.tool}${a.asking.summary ? `, ${a.asking.summary}` : ''}`);
    return out;
  }
  untoldLines(fresh) {
    const items = [...this.untold.values()].filter((n) => !fresh.includes(n));
    return items.slice(-8).map((n) => n.line).concat(items.length > 8 ? [`and ${items.length - 8} more`] : []);
  }

  async lookup(t, { state, cards }) {
    switch (t.tool) {
      case 'list_cards': {
        const open = state.cards;
        const ids = [...state.order.filter((x) => open.some((c) => c.id === x)), ...open.filter((c) => !state.order.includes(c.id)).map((c) => c.id)];
        if (!ids.length) return 'list_cards: no open cards.';
        return `list_cards (${ids.length} open):\n${ids.map((x) => { const c = open.find((y) => y.id === x);
          return `${c.id} · ${state.agents[c.agent]?.name ?? c.agent} (${c.agent}) · P${c.priority} · ${cardStatus(c)}${c.snooze ? ' · snoozed' : ''}${c.pendingEdit ? ' · update proposed' : ''} · "${c.title || 'untitled'}"`; }).join('\n')}`;
      }
      case 'read_card': {
        const c = cards.find((x) => x.id === t.card);
        const p = c.pendingEdit;
        let thread = c.thread;
        if (t.since) { const i = thread.findIndex((m) => m.id === t.since); if (i >= 0) thread = thread.slice(i + 1); }
        const shown = thread.slice(-12);
        return [`read_card ${c.id}: "${p?.title ?? c.title}" — ${state.agents[c.agent]?.name ?? c.agent} (${c.agent}), P${c.priority}, ${c.dismissed ? 'dismissed' : cardStatus(c)}`,
          c.needs ? `Needs from the user: ${c.needs}` : '', p ? 'The agent proposed an update (shown applied below; accept takes it).' : '',
          c.ask && !c.ask.answered ? 'It has a form to answer on the page, which you cannot read.' : '',
          `Body:\n${clip(p?.body ?? c.body, 6000) || '(empty)'}`,
          thread.length > shown.length || c.history.length ? `(${c.history.length + thread.length - shown.length} earlier messages not shown)` : '',
          shown.length ? `Thread:\n${shown.map((m) => `[${m.id}] ${m.role === 'agent' ? 'AGENT' : 'USER'}: ${clip(m.text, 2000)}`).join('\n')}` : 'No messages.'].filter(Boolean).join('\n');
      }
      case 'list_agents': {
        const rows = Object.entries(state.agents).map(([k, a]) => `${a.name} (${k}) · ${a.status}${a.project ? ` · project ${a.project}` : ''} · ${state.cards.filter((c) => c.agent === k).length} open cards`);
        return rows.length ? `list_agents:\n${rows.join('\n')}` : 'list_agents: no agents.';
      }
      case 'recall': {
        const words = String(t.search ?? '').toLowerCase().split(/\s+/).filter(Boolean);
        const hits = this.files.conversation().filter((m) => words.every((w) => String(m.text).toLowerCase().includes(w))).slice(-8);
        return hits.length ? `recall "${t.search}":\n${hits.map((m) => `${m.at} ${m.role.toUpperCase()}: ${clip(m.text, 400)}`).join('\n')}` : `recall "${t.search}": nothing found.`;
      }
      case 'current_time': return `current_time: ${execFileSync('date', ['+%A, %B %-d %Y, %-I:%M %p (%Z)']).toString().trim()}`;
    }
  }

  async act(t, { state }) {
    const name = (k) => state.agents[k]?.name ?? k;
    const cardAgent = (id) => name(state.cards.find((c) => c.id === id)?.agent);
    switch (t.tool) {
      case 'reply': await this.board.post(`/api/user/reply/${t.card}`, { text: t.text, dismiss: !!t.dismiss }); return `replied on ${t.card} (to ${cardAgent(t.card)})${t.dismiss ? ' and dismissed it' : ''}`;
      case 'new_topic': { const r = await this.board.post('/api/user/new', { agent: t.agent, text: t.text, dismiss: !!t.dismiss }); return `started card ${r.id} with ${name(t.agent)}`; }
      case 'dismiss': await this.board.post(`/api/user/dismiss/${t.card}`); return `dismissed ${t.card}`;
      case 'accept': await this.board.post(`/api/user/takeEdit/${t.card}`); await this.board.post(`/api/user/takePriority/${t.card}`); return `accepted the update on ${t.card}`;
      case 'set_priority': await this.board.post(`/api/user/setPriority/${t.card}`, { priority: t.priority }); return `set ${t.card} to P${t.priority}`;
      case 'summarize': await this.board.post(`/api/user/summarize/${t.card}`); return `asked ${cardAgent(t.card)} to summarize ${t.card}`;
    }
  }
}

// ---------- the reply ----------
// One JSON object, {"tools": [...], "say": [...]}; tolerates a code fence or words around it.
export function parseReply(text) {
  const s = String(text ?? '');
  const a = s.indexOf('{'), b = s.lastIndexOf('}');
  if (a < 0 || b < a) return { error: 'no JSON object' };
  let j;
  try { j = JSON.parse(s.slice(a, b + 1)); } catch (e) { return { error: `not JSON: ${e.message}` }; }
  const tools = j.tools ?? [], say = j.say ?? [];
  if (!Array.isArray(tools) || !Array.isArray(say)) return { error: '"tools" and "say" must be lists' };
  if (tools.some((t) => !t || typeof t.tool !== 'string')) return { error: 'every tool needs a "tool" name' };
  if (say.some((p) => !p || typeof p.text !== 'string')) return { error: 'every "say" part needs "text"' };
  return { tools, say };
}

const describe = (t) => `${t.tool}${t.card ? ` ${t.card}` : ''}${t.agent ? ` ${t.agent}` : ''}`;

// Every card id and agent key the reply names must exist, before anything is done or said.
export function check({ tools, say }, { state, cards }) {
  const bad = [];
  const agent = (k) => Object.hasOwn(state.agents, k);
  const anyCard = (id) => cards.some((c) => c.id === id);
  const near = (id) => { const open = state.cards.map((c) => c.id); return open.length ? ` (open cards: ${open.slice(0, 12).join(', ')})` : ''; };
  for (const t of tools) {
    if (!LOOKUPS.has(t.tool) && !ACTIONS.has(t.tool)) { bad.push(`there is no tool "${t.tool}"`); continue; }
    if (['read_card', 'reply', 'dismiss', 'accept', 'set_priority', 'summarize'].includes(t.tool) && !anyCard(t.card)) bad.push(`no card "${t.card}"${near()}`);
    if (t.tool === 'new_topic' && !agent(t.agent)) bad.push(`no agent "${t.agent}" (agents: ${Object.keys(state.agents).join(', ')})`);
    if ((t.tool === 'reply' || t.tool === 'new_topic') && !String(t.text ?? '').trim()) bad.push(`${t.tool} needs "text"`);
    if (t.tool === 'set_priority' && !(Number.isInteger(t.priority) && t.priority >= 0 && t.priority <= 9)) bad.push('set_priority needs "priority" 0-9');
  }
  for (const p of say) {
    const from = p.from ?? 'decker';
    if (from !== 'decker' && !agent(from)) bad.push(`no agent "${from}" to speak (agents: ${Object.keys(state.agents).join(', ')})`);
    if (p.card !== undefined && !anyCard(p.card)) bad.push(`no card "${p.card}"`);
  }
  return bad;
}

// ---------- run it ----------
if (process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  if (!args.includes('--text')) { console.error('decker: only text mode so far: node decker/decker.mjs --text'); process.exit(2); }
  const dataDir = process.env.BOARD_DATA || path.join(os.homedir(), '.card-mode');
  const files = store(path.join(dataDir, 'decker'));
  const board = boardClient({ dataDir });
  const num = (k, d) => (process.env[k] !== undefined ? Number(process.env[k]) : d);
  const decker = new Decker({ board, files, model: makeModel({ dir: files.dir }), speaker: textSpeaker(),
    settleMs: num('DECKER_SETTLE_MS', 2000), quietMs: num('DECKER_QUIET_MS', 15000), digestCount: num('DECKER_DIGEST_COUNT', 3), digestAgeMs: num('DECKER_DIGEST_AGE_MS', 5 * 60000),
    onError: (e) => console.error(`decker: ${e.message}`) });
  const cursor = files.cursor();
  if (!cursor) board.get('/api/state').then((state) => decker.seed(state), () => {});
  board.follow(cursor, (events, c) => { files.saveCursor(c); decker.feed(events); });
  const rl = readline.createInterface({ input: process.stdin });
  rl.on('line', (line) => decker.hear(line));
  rl.on('close', () => setTimeout(() => process.exit(0), Number(process.env.DECKER_LINGER_MS || 0)));
  console.error('Decker is listening (type to talk; Ctrl+D to leave).');
}
