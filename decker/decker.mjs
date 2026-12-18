#!/usr/bin/env node
// Decker: Card Mode's voice receptionist. It follows the board's feed (`board feed`), tells the user what
// came in, reads cards aloud (in its own voice, each agent's part introduced by name), and carries the user's answers back as replies on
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
import { SYSTEM_PROMPT, renderTurn, clockLine } from './prompt.mjs';
import { speechParts, heardOf } from './speech.mjs';
import { classify, fromBoard, stances, cardLine, queueOrder, waitsOnUser } from './news.mjs';
import { makeModel, Busy } from './model.mjs';
import { textSpeaker } from './text-speaker.mjs';
import { PROJECT_TOOLS, helperLine } from './project-tools.mjs';

const PROMPT_HASH = crypto.createHash('sha256').update(SYSTEM_PROMPT).digest('hex').slice(0, 16);
const MAX_STEPS = 5;
const FOCUS_BEAT_MS = Number(process.env.DECKER_FOCUS_BEAT_MS ?? 700); // focus, then reply or dismiss (see act)
const RECAP = 10; // exchanges carried into a new session
const LOOKUPS = new Set(['list_cards', 'read_card', 'list_agents', 'recall', 'current_time', 'next_card']);
const ACTIONS = new Set(['reply', 'new_topic', 'dismiss', 'accept', 'set_priority', 'summarize', 'start_agent', 'skip', 'snooze', 'ask_agent', ...Object.keys(PROJECT_TOOLS)]);
// Names the model reaches for instead of the real ones (it has guessed these, and one wrong name sinks the whole reply).
const ALIASES = { new_card: 'new_topic', start_card: 'new_topic', create_card: 'new_topic', start_topic: 'new_topic', create_topic: 'new_topic', new_card_for: 'new_topic',
  reply_card: 'reply', reply_to_card: 'reply', answer_card: 'reply', answer: 'reply', respond: 'reply',
  time: 'current_time', get_time: 'current_time', clock: 'current_time', now: 'current_time' };
// Actions that move the card forward: done on the card being talked about (or with none being talked about), Decker
// confirms and goes straight on to the next one in the queue.
const PROGRESS = new Set(['reply', 'dismiss', 'skip', 'snooze', 'summarize']);
const AGENT_NAME = /^[A-Za-z][A-Za-z0-9 _-]{0,29}$/; // the board's rule (/api/user/spawn)
const keyOf = (name) => String(name).toLowerCase().replace(/[^a-z0-9-]/g, '');
// Said to Decker on their own, these only stop it talking: no turn, nothing for the model to answer.
// "Next", "go on", "what's new": the user asks for the next card, so one held card's news comes with their words.
const NEXT = /\b(?:next|go on|move on|keep going|carry on|what'?s new|anything (?:else|new))\b/i;
const HUSH = /^(?:ok(?:ay)?[, ]+)?(?:stop|stop talking|stop it|quiet|be quiet|silence|hush|shush|shut up|enough|that's enough|thats enough|that'll do|never ?mind|cancel)[.!]*$/i;
// A time as the user's local wall time, from the OS's UTC offset (Node's zone data can be stale).
const OFFSET = (() => { try { const o = execFileSync('date', ['+%z']).toString().trim(); return (o[0] === '-' ? -1 : 1) * (Number(o.slice(1, 3)) * 60 + Number(o.slice(3, 5))); } catch { return 0; } })();
export const localTime = (iso) => { const t = new Date(Date.parse(iso) + OFFSET * 60e3); const h = t.getUTCHours(), m = t.getUTCMinutes();
  return `${t.toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric', timeZone: 'UTC' })}, ${h % 12 || 12}:${String(m).padStart(2, '0')} ${h < 12 ? 'AM' : 'PM'}`; };
// snooze's "for" (15m, 2h, 3d) or "until" (local, "2026-12-16 09:00", or with a zone) as { until (ISO), relative }, or null.
export function snoozeUntil({ for: dur, until }) {
  if (dur !== undefined) {
    const m = String(dur).trim().match(/^(\d+)\s*(m|h|d)$/);
    return m ? { until: new Date(Date.now() + Number(m[1]) * { m: 60e3, h: 3600e3, d: 86400e3 }[m[2]]).toISOString(), relative: true } : null;
  }
  let text = String(until ?? '').trim();
  if (!text) return null;
  if (!/[zZ]|[+-]\d\d:?\d\d$/.test(text)) {
    if (!text.includes('T')) text = text.replace(' ', 'T');
    const a = Math.abs(OFFSET);
    text += `${OFFSET < 0 ? '-' : '+'}${String(Math.floor(a / 60)).padStart(2, '0')}:${String(a % 60).padStart(2, '0')}`;
  }
  const t = new Date(text);
  return isNaN(t) || t <= Date.now() ? null : { until: t.toISOString(), relative: false };
}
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
    queue: () => read('queue.json'), saveQueue: (q) => write('queue.json', q), // the cards the user skipped
    record: (role, text) => append('conversation.jsonl', { role, text }),
    log: (v) => append('log.jsonl', v),
    conversation: () => { try { return fs.readFileSync(path.join(dir, 'conversation.jsonl'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)); } catch { return []; } },
  };
}

// ---------- the receptionist ----------
export class Decker {
  // quietMs: the user's silence, after the last thing either said, before Decker brings up a card while none is
  // being talked about, or tells the model (not the user) that a new one waits.
  // stackMs: how long the cards the user was interrupted on are kept, with nothing said.
  // onAway(reasons): told every time why nobody can hear Decker changes ([] once they can again).
  constructor({ board, speaker, model, files, voice, settleMs = 2000, quietMs = 5000, startTimeoutMs = 180000, stackMs = 30 * 60000, helperMs, onError = () => {}, onAway = () => {} }) {
    Object.assign(this, { board, speaker, model, files, voice, settleMs, quietMs, startTimeoutMs, stackMs, helperMs, onError, onAway });
    this.helpers = 0;        // ask_helper questions so far (each answer's news is its own)
    this.seen = new Map();     // each open card's stance (news.mjs): a card is news only when it turns to wait on the user
    this.starting = new Map(); // agents Decker started that haven't joined yet: key -> { name, project, text?, timer }
    this.joined = new Map();   // agents that joined the board lately (key -> when), in case one beats its start's answer
    this.away = null;       // why nobody can hear Decker (Voice Operator gone, its speaker off, hands-free off), or null
    this.awayWhy = new Map(); // the reasons, by source (setAway)
    this.awaySince = 0;
    this.force = false;     // a turn is due without new words or news (back from away, carry on after a cough)
    this.words = [];        // what the user said, not yet given to the model
    this.news = [];         // classified feed events, not yet given to the model: { level, card?, agent?, line, at, seq }
    this.notes = [];        // things the model must be told at the start of its next message
    this.untold = new Map(); // news given to the model that the user hasn't heard: key (card or agent:key) -> { line, seq, level }
    this.seq = 0;           // numbers news, so hearing a card's part marks only news older than that reply
    this.busy = false; this.turn = null; this.speech = null; this.lastTalk = 0; this.timer = null;
    this.current = null;     // the card being talked about: the last one the user heard an agent's part of
    this.presented = new Map(); // cards the user heard about this session: card -> what they heard of it last
    // The queue is worked out from the board each time (news.mjs queueOrder); Decker keeps only which cards the user
    // skipped (card -> when), kept in queue.json so a restart remembers them.
    this.skipped = new Map(files.queue?.()?.skipped ?? []);
    this.stack = [];         // cards the user was on when something interrupted (a card they asked for): newest last
    this.board_ = null;      // the board as last read (a turn's start), for whether a card still waits on the user
    this.movedOn = null;     // the card just moved forward (skipped, summarized…): not brought straight back up
    this.flaggedSeq = 0;     // news up to here the model has been told is waiting
    this.advance = false;    // the current card moved forward: go on to the next one now
    this.turnNews = [];      // news given out in the running turn
    this.compacting = 0;    // when a compaction for size started (0: none known)
  }

  // ---------- inputs ----------
  hear(text, { at = Date.now() } = {}) {
    text = String(text).trim();
    if (!text) return;
    if (this.stack.length && Date.now() - this.lastTalk > this.stackMs) { this.files.log?.({ kind: 'stack-dropped', stack: this.stack }); this.stack = []; }
    this.lastTalk = Date.now();
    // Talking over Decker cuts it off; talking while it thinks makes its answer stale (dropped, nothing done).
    if (this.speech) this.speech.cancel(at);
    if (HUSH.test(text)) {
      // Just "stop": it stopped. Whatever it was about to say goes too; the model hears of it next time.
      if (this.turn) this.turn.superseded = true;
      this.files.record('user', text);
      // After the cut-off itself is noted (the speech settles first), so the model reads them in order.
      Promise.resolve(this.speaking).then(() => this.notes.push(`The user said "${text}" and you stopped talking.`));
      return;
    }
    if (this.turn) this.turn.superseded = true;
    this.words.push(text);
    this.files.record('user', text);
    this.kick();
  }

  feed(events) {
    for (const e of events) {
      if (e.type === 'reset') {
        this.notes.push('THE BOARD RESTARTED: events may have been missed. Look with list_cards before relying on what you knew.');
        this.board.get('/api/state').then((state) => this.know(state), () => {});
        continue;
      }
      if (e.type === 'unreachable') { this.files.log({ kind: 'board-unreachable', error: e.error }); continue; }
      if (e.type === 'agent-new') this.agentJoined(e.agent);
      const c = classify(e, this.seen);
      // Its agent wrote again, or it turned back to the user: a skipped card is skipped no more.
      if (e.card && this.skipped.has(e.card) && (c.level || (e.type === 'message' && e.by === 'agent'))) this.unskip(e.card);
      // The user dealt with it at the screen: news about it they haven't heard is dropped.
      if (c.handled) { this.news = this.news.filter((n) => n.card !== c.handled); this.untold.delete(c.handled); }
      if (c.done) { this.news = this.news.filter((n) => n.agent !== c.done); this.untold.delete(`agent:${c.done}`); }
      if (c.level) this.news.push({ ...c, at: Date.now(), seq: ++this.seq });
    }
    this.kick();
  }

  // ---------- agents Decker started ----------
  // start_agent's agent has its name before it joins (the board names it), so its first message, if any, waits for
  // that key to show up in the feed; it becomes a card with it. Not joined in time: the user is told.
  expectAgent(key, { name, project, text }) {
    if (this.joined.has(key)) { this.joined.delete(key); this.deliverFirst(key, { name, project, text }); return; }
    const timer = setTimeout(() => {
      if (!this.starting.delete(key)) return;
      this.news.push({ level: 'urgent', agent: key, at: Date.now() - this.settleMs, seq: ++this.seq,
        line: `${name}, the agent you started in ${project}, has not joined the board after ${Math.round(this.startTimeoutMs / 60000) || 1} minutes: it may be stuck at its terminal${text ? `, and your first message to it was not delivered: ${clip(text, 300)}` : ''}` });
      this.kick();
    }, this.startTimeoutMs);
    timer.unref?.();
    this.starting.set(key, { name, project, text, timer });
  }
  agentJoined(key) {
    const s = this.starting.get(key);
    if (!s) { this.joined.set(key, Date.now()); for (const [k, at] of this.joined) if (Date.now() - at > 600000) this.joined.delete(k); return; }
    clearTimeout(s.timer);
    this.starting.delete(key);
    this.deliverFirst(key, s);
  }
  async deliverFirst(key, { name, project, text }) {
    if (!text) { this.notes.push(`${name} (${key}), the agent you started in ${project}, joined the board.`); return; }
    try {
      const r = await this.board.post('/api/user/new', { agent: key, text });
      this.focusCard(r.id);
      this.notes.push(`DONE: ${name} (${key}), the agent you started in ${project}, joined the board; card ${r.id} carries the user's first message to it.`);
    } catch (e) {
      this.news.push({ level: 'urgent', agent: key, at: Date.now() - this.settleMs, seq: ++this.seq,
        line: `${name} (${key}), the agent you started in ${project}, joined the board, but the user's first message could not be given to it (${e.message}): ${clip(text, 300)}` });
      this.kick();
    }
  }

  // The helper (ask_helper) is done: its answer, a time-out or a failure, as news like an agent's answer to the
  // user's question (told as soon as the user isn't talking), for Decker alone: it acts on it or tells the user.
  helperAnswered(question, r) {
    this.files.log({ kind: 'helper', question, ...r });
    this.news.push({ level: 'answer', agent: `helper:${++this.helpers}`, at: Date.now(), seq: ++this.seq, line: helperLine(question, r) });
    this.kick();
  }

  // Voice Operator cut Decker off: the user began talking `at` (ms). Their words follow as a transcript.
  cutIn(at) { if (this.speech) this.speech.cancel(at); }

  // Cut off, then no words came (a cough, a noise): carry on from where it stopped.
  resume() {
    const i = this.notes.findIndex((n) => n.startsWith('THE USER CUT YOU OFF'));
    if (i < 0) return;
    this.notes[i] += ' The user then said nothing (it was a noise, not them): carry on from where you stopped, without repeating what they heard.';
    this.force = true;
    this.kick();
  }

  // Nobody can hear Decker (`why`), or they can again (null). News waits meanwhile; coming back, a catch-up.
  // Reasons come from separate sources (`slot`): 'voice' (Voice Operator not running, its speaker off) and
  // 'handsFree' (hands-free off everywhere: nobody listening). Away while any slot holds one.
  setAway(why, slot = 'voice') {
    if (why) this.awayWhy.set(slot, why); else this.awayWhy.delete(slot);
    const now = [...this.awayWhy.values()].join('; ') || null;
    if (now === this.away) return;
    this.onAway([...this.awayWhy.values()]);
    if (now && !this.away) { this.away = now; this.awaySince = Date.now(); this.files.log({ kind: 'away', why: now }); if (this.speech) this.speech.cancel(Date.now()); return; }
    if (now) { this.away = now; this.files.log({ kind: 'away', why: now }); return; } // still away, for another reason
    const mins = Math.round((Date.now() - this.awaySince) / 60000);
    this.files.log({ kind: 'back', after: this.away });
    this.away = null;
    this.notes.push(`THE USER IS BACK${mins >= 1 ? ` after ${mins} minute${mins === 1 ? '' : 's'}` : ''}: they could not hear you meanwhile.`);
    this.kick();
  }

  // Where every card stands now (at start, and after the board restarted), so only a change from here is news.
  know(state) { stances(state, this.seen); }

  // The first time Decker runs on a board (no place in the feed yet), what is already there is news.
  seed(state) {
    this.know(state);
    for (const n of fromBoard(state)) this.news.push({ ...n, at: Date.now() - this.settleMs, seq: ++this.seq });
    this.kick();
  }

  // ---------- when to take a turn ----------
  // One card at a time, the user driving. News never interrupts a card being talked about: the model only hears
  // that a new card waits (not what it says), after the user's turn or once they've been quiet, and decides whether
  // to move on. With no card being talked about, the top card is told once they've been quiet. When the current
  // card moves forward (a reply, dismiss, skip or snooze), the next one comes at once. An agent's answer to the
  // user's own question comes as soon as they aren't talking.
  kick() {
    clearTimeout(this.timer);
    if (this.busy) return;
    if (this.words.length) { this.runTurn(); return; }
    if (this.away) return; // news waits for the user to be back
    if (this.force) { this.force = false; this.runTurn(); return; }
    if (this.advance && !this.news.length && !this.board_?.cards.some((c) => waitsOnUser(c))) this.advance = false;
    if (!this.news.length && !this.advance) return;
    const now = Date.now();
    if (!this.speech) {
      if (this.news.some((n) => n.level === 'answer') && now - this.lastTalk >= this.settleMs) { this.runTurn(); return; }
      if (this.advance) { this.advance = false; this.runTurn({ release: 'next' }); return; }
      const latest = Math.max(...this.news.map((n) => n.at));
      if (now - latest >= this.settleMs && now - this.lastTalk >= this.quietMs) {
        if (!this.current) { this.runTurn({ release: 'idle' }); return; }
        if (Math.max(...this.news.map((n) => n.seq)) > this.flaggedSeq) { this.runTurn(); return; }
      }
    }
    this.timer = setTimeout(() => this.kick(), 250);
  }

  // The one card to tell now: an agent waiting on a terminal prompt first. Then, asked for ("next", next_card, or
  // going on after a card moved forward): back to the card the user was on before they jumped to another (the stack,
  // newest first), else the queue's head (queueOrder), heard before or not; "next" said on a card skips it first.
  // Told unprompted (idle): the first card in the queue with news the user hasn't heard. All its news goes into this
  // turn's; returns { lines, notes }. `tellEmpty`: asked, with nothing waiting, the model is told so.
  release(state, { next = false, tellEmpty = false, skipCurrent = false } = {}) {
    const now = Date.now();
    this.board_ = state;
    const waits = (id) => { const c = state.cards.find((x) => x.id === id); return !!c && waitsOnUser(c, now); };
    // A skip lasts until the card stops waiting on the user (dismissed, answered, snoozed): it comes back new.
    for (const id of this.skipped.keys()) if (!waits(id)) this.unskip(id);
    // News of a card no longer waiting on the user is dropped: it comes again if it turns back.
    this.news = this.news.filter((n) => n.level === 'answer' || !n.card || waits(n.card));
    const settled = this.news.filter((n) => n.level !== 'answer' && now - n.at >= this.settleMs);
    let out = [];
    const agentNews = settled.filter((n) => !n.card);
    if (agentNews.length) {
      const top = agentNews.sort((a, b) => a.seq - b.seq)[0];
      out = this.news.filter((n) => !n.card && n.agent === top.agent);
      this.news = this.news.filter((n) => n.card || n.agent !== top.agent);
    } else {
      if (skipCurrent && this.current && waits(this.current)) this.skip(this.current);
      const not = new Set([this.current, this.movedOn].filter(Boolean));
      let pick;
      if (next) while (!pick && this.stack.length) { const id = this.stack.pop(); if (waits(id) && !not.has(id)) pick = id; }
      pick ??= queueOrder(state, this.skipped, now).find((id) => !not.has(id) && (next || settled.some((n) => n.card === id)));
      if (pick) {
        out = this.news.filter((n) => n.card === pick);
        this.news = this.news.filter((n) => n.card !== pick);
        const c = state.cards.find((x) => x.id === pick);
        if (!out.length) out = [{ level: 'urgent', card: pick, queued: true, seq: this.seq, at: now, line: cardLine(c, state, this.presented.has(pick) ? 'still open: the user heard it earlier' : 'still open, waiting on the user') }];
      }
    }
    this.movedOn = null;
    this.turnNews.push(...out);
    for (const n of out) this.untold.set(n.card ?? `agent:${n.agent}`, n);
    const notes = out.filter((n) => n.card && this.presented.has(n.card)).map((n) => this.backTo(n.card));
    if (!out.length && tellEmpty) {
      const busy = state.cards.filter((c) => (c.working || c.waiting) && !waits(c.id)).slice(0, 3)
        .map((c) => `${state.agents[c.agent]?.name ?? c.agent} on "${c.title || 'untitled'}"`);
      notes.push(`NOTHING${this.current ? ' ELSE' : ''} IS WAITING ON THE USER${this.current ? ` besides card ${this.current}` : ''}: say so plainly.${busy.length ? ` Agents still working: ${busy.join('; ')}.` : ''}`);
    }
    return { lines: out.map((n) => n.line), notes };
  }
  // A skip (the skip tool, or "next" said on the card): behind every card not skipped; skipping again, behind the
  // other skipped ones too. Kept until the card stops waiting on the user or its agent writes again.
  skip(id) { this.skipped.set(id, Date.now()); this.saveQueue(); }
  unskip(id) { if (this.skipped.delete(id)) this.saveQueue(); }
  saveQueue() { this.files.saveQueue?.({ skipped: [...this.skipped] }); }
  // The user heard this card through: it's the one being talked about now. If they were on another that still waits
  // on them and wasn't skipped, they jumped away from it (they asked for this one): it waits on the stack, to come
  // back to once this one has moved forward. Coming back to a stacked card takes it off.
  heardCard(id) {
    const was = this.current;
    if (was && was !== id && !this.skipped.has(was) && this.board_?.cards.some((c) => c.id === was && waitsOnUser(c))) {
      this.stack = [...this.stack.filter((x) => x !== was), was].slice(-5);
    }
    this.stack = this.stack.filter((x) => x !== id);
    this.current = id;
  }
  backTo(id) {
    return `You told the user about card ${id} earlier; what they last heard of it: "${clip(this.presented.get(id), 400)}". Coming back to it: open with "Coming back to" and its subject, one sentence of what they have probably heard, then what is new.`;
  }

  // ---------- a turn ----------
  // release: 'next' (the next card, asked for or going on) or 'idle' (only a card with news the user hasn't heard).
  async runTurn({ release = false } = {}) {
    this.busy = true;
    const turn = { superseded: false };
    this.turn = turn;
    const words = this.words.splice(0), notes = this.notes.splice(0);
    const news = this.turnNews = [];
    const upTo = this.seq;
    this.heardAny = false;
    let progressed = false;
    try {
      const state = await this.board.get('/api/state');
      const cards = await this.board.get('/api/agent/cards');
      // An agent's answer to the user's question, always; one card's news when it's due or the user asks for the
      // next one; otherwise, with news held, only word that a card waits.
      const answers = this.news.filter((n) => n.level === 'answer');
      this.news = this.news.filter((n) => n.level !== 'answer');
      news.push(...answers);
      let events = answers.map((n) => n.line);
      this.board_ = state;
      const asked = words.length > 0 && NEXT.test(words.join(' '));
      if (release || asked) { const r = this.release(state, { next: asked || release === 'next', tellEmpty: asked, skipCurrent: asked }); events.push(...r.lines); notes.push(...r.notes); }
      const waiting = this.news.length > 0 && news.length === answers.length;
      if (waiting) this.flaggedSeq = Math.max(...this.news.map((n) => n.seq));
      if (!words.length && !news.length && !waiting && !notes.some((n) => /^THE USER (IS BACK|CUT YOU OFF)/.test(n))) { this.notes.unshift(...notes); return; }
      const ctx = { state, cards, names: Object.fromEntries(Object.entries(state.agents).map(([k, a]) => [k, a.name])) };
      if (words.length && this.compacting && Date.now() - this.compacting < 120000) this.speakNow([{ from: 'decker', text: 'Compacting.' }], ctx, upTo);
      let prompt = renderTurn({ notes, events, words, waiting, current: this.current, now: clockLine() });
      // What this turn's actions did, over all its steps: a confirmation the user hears must be backed by one.
      const done = [], ran = [];
      const doneLine = () => `DONE: ${done.map((d) => d.done ?? d).join('; ')}.`;
      const runActions = async (tools) => {
        const failed = [];
        for (const t of tools) {
          try { done.push(await this.act(t, ctx)); ran.push(t); if (PROGRESS.has(t.tool) && t.card && (!this.current || t.card === this.current)) { progressed = true; this.movedOn = t.card; } } catch (e) { failed.push(`${describe(t)} failed: ${e.message}`); }
        }
        return failed;
      };
      for (let step = 0; step < MAX_STEPS; step++) {
        const answer = await this.ask(prompt);
        this.files.log({ kind: 'step', step, prompt, reply: answer.result, context: answer.context_tokens });
        if (turn.superseded) { this.dropped(answer.result); return; }
        const parsed = parseReply(answer.result);
        if (parsed.error) { prompt = `YOUR REPLY WAS NOT VALID (${parsed.error}). NOTHING WAS DONE OR SAID. Reply with exactly one JSON object.`; continue; }
        const bad = check(parsed, ctx);
        if (bad.length) { prompt = `NOTHING WAS DONE AND NOTHING YOU SAID WAS SPOKEN: ${bad.join('; ')}.`; continue; }
        const lookups = parsed.tools.filter((t) => LOOKUPS.has(t.tool));
        const actions = parsed.tools.filter((t) => ACTIONS.has(t.tool));
        if (lookups.length) {
          // Actions alongside lookups run too (dropping them once let "Dismissed it." be said of a card left open);
          // only what it said waits, for the reply that has the results.
          const failed = actions.length ? await runActions(actions) : [];
          const results = await Promise.all(lookups.map((t) => this.lookup(t, ctx).catch((e) => `${t.tool} failed: ${e.message}`)));
          prompt = `${actions.length && done.length ? `${doneLine()}\n` : ''}${failed.length ? `FAILED: ${failed.join('; ')}.\n` : ''}TOOL RESULTS:\n${results.join('\n\n')}` +
            `${parsed.say.length ? '\n\n(What you said was not spoken: a reply with lookups is not heard. Say it in your next reply.)' : ''}`;
          continue;
        }
        if (turn.superseded) { this.dropped(answer.result); return; }
        const failed = await runActions(actions);
        if (failed.length) {
          prompt = `${done.length ? `${doneLine()}\n` : ''}FAILED: ${failed.join('; ')}.\nNothing you said was spoken. Reply again with what the user should hear (do not repeat what was done).`;
          continue;
        }
        // A confirmation of something this turn didn't do is never spoken.
        const claims = unbacked(parsed.say, ran);
        if (claims.length) {
          prompt = `${done.length ? `${doneLine()}\n` : ''}NOTHING YOU SAID WAS SPOKEN: you said ${claims.map((c) => `"${c.said}"`).join(', ')}, but no ${claims.map((c) => c.needs).join(' or ')} was done in this turn. Do it in your reply, or tell the user it was not done.`;
          continue;
        }
        // The user's choices are never read out as a menu unless they asked what they can say.
        const menu = optionMenu(parsed.say, words);
        if (menu) {
          prompt = `${done.length ? `${doneLine()}\n` : ''}NOTHING YOU SAID WAS SPOKEN: you listed the user's options ("${menu}"). Never list them unless the user asks what they can say or how to deal with a card. If the card clearly just needs dismissing, ask only "Dismiss it?"; otherwise stop after the card and let them decide. Reply again without the list.`;
          continue;
        }
        if (done.length) this.notes.push(doneLine());
        // start_agent's confirmation names the agent, which only the board's answer knows: said here, first.
        const spoken = done.filter((d) => d.say).map((d) => ({ from: 'decker', text: d.say }));
        await this.say([...spoken, ...parsed.say], ctx, upTo);
        return;
      }
      if (done.length) this.notes.push(doneLine());
      this.notes.push('Your last turn ran out of steps: nothing more was said.');
    } catch (e) {
      this.files.log({ kind: 'error', error: String(e.stack || e) });
      this.onError(e);
      // The words are not lost: they wait for the next turn.
      if (e instanceof Busy) this.words.unshift(...words);
      else this.notes.push(`Your last turn failed (${e.message}); the user heard nothing from it.`);
    } finally {
      // News given this turn that the user didn't hear through goes back in the queue (twice at most): a card's
      // until its agent's part is heard to the end, an agent's until anything of the reply is heard.
      for (const n of news.slice().reverse()) {
        const k = n.card ?? `agent:${n.agent}`;
        const unheard = n.card ? this.untold.get(k) === n : !this.heardAny;
        if (this.untold.get(k) === n) this.untold.delete(k);
        if (!unheard) continue;
        if (n.queued) continue; // nothing new in it: the card is still in the queue
        if ((n.tries ?? 0) < 2) this.news.unshift({ ...n, tries: (n.tries ?? 0) + 1 });
      }
      // The card talked about moved forward: on to the next (unless this turn already brought one up).
      if (progressed) { this.current = null; if (!news.some((n) => n.card && n.level !== 'answer')) this.advance = true; }
      if (!this.advance) this.movedOn = null;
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
      // The instructions go with every ask, not only a new session's: a session compacted while idle and then resumed
      // cold by a new process comes back from the summary alone, without them (seen Dec 15–18). The daemon takes the
      // same prompt on a continuing ask (it refuses only a different one).
      try { answer = await this.model.ask({ prompt, systemPrompt: SYSTEM_PROMPT, sessionId: fresh ? undefined : saved.sessionId }); break; }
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

  // Decker mentions a card (speaks of it, reads it, acts on it, starts it): the board draws lines beside it on every
  // screen, and screens following Decker jump to it (/api/user/focus). Never in the way: a failure is only logged.
  focusCard(card, intent = 'mention') {
    if (!card) return Promise.resolve();
    return this.board.post('/api/user/focus', { card, intent }).catch((e) => this.files.log({ kind: 'focus-failed', card, error: e.message }));
  }

  async sayParts(parts, upTo) {
    // Voice Operator doesn't say when each part starts, so the first card spoken of is focused as the reply goes
    // to speech (Decker talks about one card at a time).
    this.focusCard(parts.find((p) => p.card)?.card);
    if (this.voice) parts = parts.map((p) => ({ ...p, voice: this.voice })); // one voice: Decker's
    const speech = this.speaker.speak(parts);
    this.speech = speech;
    const result = await speech.done;
    if (this.speech === speech) this.speech = null;
    this.lastTalk = Date.now();
    if (result.muted || result.failed) {
      // Nobody heard any of it: its news stays unheard, and the model is told.
      this.files.log({ kind: 'unheard', why: result.muted ? 'speaker off' : result.failed });
      this.notes.push(`THE USER DID NOT HEAR YOUR LAST REPLY (${result.muted ? 'their speaker is off' : result.failed}). Anything in it that matters must be said again once they can hear you.`);
      if (result.muted) this.setAway('speaker off');
      return;
    }
    const h = heardOf(parts, result.completed ? Infinity : result.offset);
    if (h.heard.replace('*INTERRUPTED*', '').trim()) this.heardAny = true;
    // A card's news is heard once its agent's part is heard to the end (only news older than this reply).
    for (const i of h.whole) {
      const k = parts[i].card;
      if (!k) continue;
      this.heardCard(k);
      this.presented.set(k, parts[i].text);
      if ((this.untold.get(k)?.seq ?? Infinity) <= upTo) this.untold.delete(k);
      this.news = this.news.filter((n) => n.card !== k || n.seq > upTo); // told in the conversation: no need to queue it
    }
    this.files.record('decker', h.heard);
    if (h.cut) this.notes.push(`THE USER CUT YOU OFF. They heard: "${h.heard}". They did not hear: "${h.unheard}".`);
    return h;
  }

  async lookup(t, { state, cards }) {
    switch (t.tool) {
      case 'next_card': {
        const r = this.release(await this.board.get('/api/state'), { next: true, tellEmpty: true }); // as it is now, after this reply's actions
        return r.lines.length ? `next_card:\n${r.lines.join('\n')}${r.notes.length ? `\n${r.notes.join('\n')}` : ''}` : `next_card: ${r.notes.join(' ') || 'nothing is waiting.'}`;
      }
      case 'list_cards': {
        // Snoozed cards only when asked for ("snoozed": true lists just those).
        const asleep = (c) => !!c.snooze && Date.parse(c.snooze.until) > Date.now();
        const open = state.cards.filter((c) => asleep(c) === !!t.snoozed);
        const ids = [...state.order.filter((x) => open.some((c) => c.id === x)), ...open.filter((c) => !state.order.includes(c.id)).map((c) => c.id)];
        if (!ids.length) return t.snoozed ? 'list_cards: no snoozed cards.' : 'list_cards: no open cards.';
        return `list_cards (${ids.length} ${t.snoozed ? 'snoozed' : 'open'}):\n${ids.map((x) => { const c = open.find((y) => y.id === x);
          return `${c.id} · ${state.agents[c.agent]?.name ?? c.agent} (${c.agent}) · P${c.priority} · ${cardStatus(c)}${t.snoozed ? ` · snoozed until ${localTime(c.snooze.until)}` : ''}${c.pendingEdit ? ' · update proposed' : ''} · "${c.title || 'untitled'}"`; }).join('\n')}`;
      }
      case 'read_card': {
        const c = cards.find((x) => x.id === t.card);
        if (c) this.focusCard(c.id);
        const p = c.pendingEdit;
        let thread = c.thread;
        if (t.since) { const i = thread.findIndex((m) => m.id === t.since); if (i >= 0) thread = thread.slice(i + 1); }
        const shown = thread.slice(-12);
        return [`read_card ${c.id}: "${p?.title ?? c.title}" — ${state.agents[c.agent]?.name ?? c.agent} (${c.agent}), P${c.priority}, ${c.dismissed ? 'dismissed' : cardStatus(c)}`,
          c.needs ? `Needs from the user: ${c.needs}` : '', p ? 'The agent proposed an update (shown applied below; accept takes it).' : '',
          c.ask && !c.ask.answered ? 'It has a form to answer on the page, which you cannot read.' : '',
          c.snooze && Date.parse(c.snooze.until) > Date.now() ? `Snoozed until ${localTime(c.snooze.until)}.` : '',
          this.presented.has(c.id) && c.id !== this.current ? `(${this.backTo(c.id)})` : '',
          `Body:\n${clip(p?.body ?? c.body, 6000) || '(empty)'}`,
          thread.length > shown.length || c.history.length ? `(${c.history.length + thread.length - shown.length} earlier messages not shown)` : '',
          shown.length ? `Thread:\n${shown.map((m) => `[${m.id}] ${m.role === 'agent' ? 'AGENT' : 'USER'}: ${clip(m.text, 2000)}`).join('\n')}` : 'No messages.'].filter(Boolean).join('\n');
      }
      case 'list_agents': {
        const rows = Object.entries(state.agents).map(([k, a]) => `${a.name} (${k}) · ${a.status}${a.project ? ` · project ${a.project}` : ''} · ${state.cards.filter((c) => c.agent === k).length} open cards`);
        const projects = Object.values(state.projects ?? {}).filter((p) => p.dir).map((p) => p.name).sort();
        return `${rows.length ? `list_agents:\n${rows.join('\n')}` : 'list_agents: no agents.'}\nProjects to start agents in: ${projects.join(', ') || 'none yet'}`;
      }
      case 'recall': {
        const words = String(t.search ?? '').toLowerCase().split(/\s+/).filter(Boolean);
        const hits = this.files.conversation().filter((m) => words.every((w) => String(m.text).toLowerCase().includes(w))).slice(-8);
        return hits.length ? `recall "${t.search}":\n${hits.map((m) => `${m.at} ${m.role.toUpperCase()}: ${clip(m.text, 400)}`).join('\n')}` : `recall "${t.search}": nothing found.`;
      }
      case 'current_time': return `current_time: ${clockLine()}`;
    }
  }

  // A reply or a dismiss: the card is focused first and the change waits a beat (FOCUS_BEAT_MS), so following
  // screens are on it when it changes: the user sees the message land (the card growing up from its reply box)
  // or the card fly away. Other actions on a card focus it as they're done.
  async act(t, ctx) {
    const before = (t.tool === 'reply' || t.tool === 'dismiss') && t.card;
    if (before) { await this.focusCard(t.card, t.tool); await new Promise((r) => setTimeout(r, FOCUS_BEAT_MS)); }
    const r = await this.actOn(t, ctx);
    if (t.card && !before && t.tool !== 'new_topic' && t.tool !== 'start_agent') this.focusCard(t.card);
    return r;
  }
  async actOn(t, ctx) {
    if (Object.hasOwn(PROJECT_TOOLS, t.tool)) return PROJECT_TOOLS[t.tool].act(t, this, { ...ctx, now: clockLine });
    const { state } = ctx;
    const name = (k) => state.agents[k]?.name ?? k;
    const cardAgent = (id) => name(state.cards.find((c) => c.id === id)?.agent);
    switch (t.tool) {
      case 'reply': await this.board.post(`/api/user/reply/${t.card}`, { text: t.text, dismiss: !!t.dismiss }); return `replied on ${t.card} (to ${cardAgent(t.card)})${t.dismiss ? ' and dismissed it' : ''}`;
      case 'new_topic': { const r = await this.board.post('/api/user/new', { agent: t.agent, text: t.text, dismiss: !!t.dismiss }); if (!t.dismiss) this.focusCard(r.id); return `started card ${r.id} with ${name(t.agent)}`; }
      case 'dismiss': await this.board.post(`/api/user/dismiss/${t.card}`); return `dismissed ${t.card}`;
      case 'accept': await this.board.post(`/api/user/takeEdit/${t.card}`); await this.board.post(`/api/user/takePriority/${t.card}`); return `accepted the update on ${t.card}`;
      case 'set_priority': await this.board.post(`/api/user/setPriority/${t.card}`, { priority: t.priority }); return `set ${t.card} to P${t.priority}`;
      case 'summarize': await this.board.post(`/api/user/summarize/${t.card}`); return `asked ${cardAgent(t.card)} to summarize ${t.card}`;
      case 'skip': {
        this.skip(t.card);
        return `skipped ${t.card}: it comes back after the other cards`;
      }
      case 'snooze': {
        const s = snoozeUntil(t);
        await this.board.post(`/api/user/snooze/${t.card}`, s);
        return `snoozed ${t.card} until ${localTime(s.until)}`;
      }
      case 'ask_agent': { // the user's side question, off the card: the answer comes back as an event
        const c = state.cards.find((x) => x.id === t.card) ?? { agent: t.agent };
        const r = await this.board.post(`/api/user/message/${c.agent}`, { text: t.text, card: t.card });
        return `asked ${r.name} about ${t.card}, off the card; its answer comes as an event`;
      }
      case 'start_agent': {
        // In the permission mode Settings gives new agents (the board applies it); named by the board unless the
        // user gave a name.
        const project = t.project ?? path.basename(path.resolve(String(t.dir).replace(/^~(?=$|\/)/, os.homedir())));
        const body = { project, dir: t.project ? state.projects[t.project].dir : t.dir, ...(t.name ? { name: t.name } : {}) };
        const r = await this.board.post('/api/user/spawn', body);
        const name = r.name ?? t.name, key = keyOf(name);
        this.expectAgent(key, { name, project, text: t.text ? String(t.text) : undefined });
        return { done: `started a new agent, ${name} (${key}), in ${project}${t.text ? '; the user\'s first message becomes a card with it once it joins the board' : ''}; it joins in a minute or so`, say: `Starting ${name} in ${project}.` };
      }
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
  for (const t of tools) if (t && typeof t.tool !== 'string' && typeof t.name === 'string' && (LOOKUPS.has(t.name) || ACTIONS.has(t.name) || ALIASES[t.name])) { t.tool = t.name; delete t.name; }
  if (tools.some((t) => !t || typeof t.tool !== 'string')) return { error: 'every tool needs a "tool" name' };
  for (const t of tools) if (ALIASES[t.tool]) t.tool = ALIASES[t.tool];
  if (say.some((p) => !p || typeof p.text !== 'string')) return { error: 'every "say" part needs "text"' };
  return { tools, say };
}

// Confirmations in Decker's own voice that no action this turn backs: { said, needs }. Only the confirmation form
// the prompt asks for, a sentence that starts "Dismissed", "Told", "Asked" or "Accepted": recaps of earlier turns
// ("I told Wren about it", "Juniper's card is dismissed") are left alone.
const CLAIMS = [
  { re: /(?:^|[.!?]\s+)dismissed\b/i, needs: 'dismiss', by: (t) => t.tool === 'dismiss' || (t.tool === 'reply' && t.dismiss) },
  { re: /(?:^|[.!?]\s+)(?:told|asked)\b/i, needs: 'reply, new_topic, ask_agent, ask_helper or summarize', by: (t) => t.tool === 'reply' || t.tool === 'new_topic' || t.tool === 'ask_agent' || t.tool === 'summarize' || t.tool === 'ask_helper' },
  { re: /(?:^|[.!?]\s+)accepted\b/i, needs: 'accept', by: (t) => t.tool === 'accept' },
  { re: /(?:^|[.!?]\s+)snoozed\b/i, needs: 'snooze', by: (t) => t.tool === 'snooze' },
  { re: /(?:^|[.!?]\s+)skipped\b/i, needs: 'skip', by: (t) => t.tool === 'skip' },
];
export function unbacked(say, ran) {
  const out = [];
  for (const p of say) {
    if ((p.from ?? 'decker') !== 'decker') continue;
    for (const c of CLAIMS) {
      const m = c.re.exec(p.text);
      if (m && !ran.some(c.by) && !out.some((o) => o.needs === c.needs)) out.push({ said: p.text.slice(m.index).replace(/^[.!?]\s+/, '').split(/(?<=[.!?])\s/)[0], needs: c.needs });
    }
  }
  return out;
}

// A sentence in Decker's own voice that offers three or more of the user's choices on a card ("Dismiss, reply,
// more details, or skip?"), unless the user's words asked for them: returns that sentence, else null.
const CHOICES = [/\bdismiss/i, /\brepl(?:y|ies)\b/i, /\bmore details?\b|\btell you more\b|\bask (?:the agent|it|them) for more\b/i, /\bskip/i, /\bsplit/i, /\bsnooze/i];
const ASKED_OPTIONS = /\bwhat (?:can|should|do) i (?:say|do)\b|\boptions?\b|\bchoices\b|\bhow (?:do|should|can) i (?:deal|handle|respond)\b|\bwhat are my\b/i;
export function optionMenu(say, words = []) {
  if (ASKED_OPTIONS.test(words.join(' '))) return null;
  for (const p of say) {
    if ((p.from ?? 'decker') !== 'decker') continue;
    for (const sentence of p.text.split(/(?<=[.!?])\s+/)) if (CHOICES.filter((re) => re.test(sentence)).length >= 3) return sentence.trim();
  }
  return null;
}

const describe = (t) => `${t.tool}${t.card ? ` ${t.card}` : ''}${t.agent ? ` ${t.agent}` : ''}${t.project ? ` ${t.project}` : ''}${t.name ? ` ${t.name}` : ''}`;

// Every card id and agent key the reply names must exist, before anything is done or said.
export function check({ tools, say }, { state, cards }) {
  const bad = [];
  const agent = (k) => Object.hasOwn(state.agents, k);
  const anyCard = (id) => cards.some((c) => c.id === id);
  const near = (id) => { const open = state.cards.map((c) => c.id); return open.length ? ` (open cards: ${open.slice(0, 12).join(', ')})` : ''; };
  for (const t of tools) {
    if (!LOOKUPS.has(t.tool) && !ACTIONS.has(t.tool)) { bad.push(`there is no tool "${t.tool}" (the tools are: ${[...LOOKUPS, ...ACTIONS].join(', ')}; a new card is new_topic with "agent" and "text")`); continue; }
    if (['read_card', 'reply', 'dismiss', 'accept', 'set_priority', 'summarize'].includes(t.tool) && !anyCard(t.card)) bad.push(`no card "${t.card}"${near()}`);
    if (t.tool === 'new_topic' && !agent(t.agent)) bad.push(`no agent "${t.agent}" (agents: ${Object.keys(state.agents).join(', ')})`);
    if ((t.tool === 'reply' || t.tool === 'new_topic') && !String(t.text ?? '').trim()) bad.push(`${t.tool} needs "text"`);
    if (['skip', 'snooze', 'ask_agent'].includes(t.tool) && !anyCard(t.card)) bad.push(`no card "${t.card}"${near()}`);
    if (t.tool === 'snooze' && !snoozeUntil(t)) bad.push('snooze needs "for" (like 15m, 2h or 3d) or "until" (a future local time, like 2026-12-16 09:00)');
    if (t.tool === 'ask_agent' && !String(t.text ?? '').trim()) bad.push('ask_agent needs "text"');
    if (t.tool === 'start_agent') {
      if (!t.project === !t.dir) bad.push('start_agent needs "project" or "dir", not both');
      else if (t.project && !state.projects?.[t.project]?.dir) bad.push(`no project "${t.project}" to start an agent in (projects: ${Object.values(state.projects ?? {}).filter((p) => p.dir).map((p) => p.name).join(', ') || 'none'})`);
      else if (t.dir !== undefined && (typeof t.dir !== 'string' || !/^[~/]/.test(t.dir))) bad.push('start_agent "dir" must be a full path');
      if (t.name !== undefined && !AGENT_NAME.test(String(t.name))) bad.push('an agent "name" is letters, digits, spaces, - or _, starting with a letter');
      else if (t.name !== undefined && Object.hasOwn(state.agents, keyOf(t.name))) bad.push(`there is already an agent named ${state.agents[keyOf(t.name)].name}: choose another name, or leave "name" out`);
      if (t.text !== undefined && typeof t.text !== 'string') bad.push('start_agent "text" must be text');
    }
    if (Object.hasOwn(PROJECT_TOOLS, t.tool)) bad.push(...PROJECT_TOOLS[t.tool].check(t, { state, cards }));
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
//   --text    in this terminal: type to Decker, it prints
//   (default) with Voice Operator: how the board's `decker` setting runs it (server.mjs keeps it running)
if (process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const text = process.argv.includes('--text');
  const dataDir = process.env.BOARD_DATA || path.join(os.homedir(), '.card-mode');
  const files = store(path.join(dataDir, 'decker'));
  const board = boardClient({ dataDir });
  const num = (k, d) => (process.env[k] !== undefined ? Number(process.env[k]) : d);
  const say = (msg) => console.log(`${new Date().toISOString()} ${msg}`);
  let speaker, VOICE;
  // Started by the board: it shows why Decker can't be heard (its bar buttons grey out). "Can be heard" only once a
  // fresh hands-free check agrees (pollNow, set below), so the page never flashes it between two reasons, as when
  // Voice Operator connects with hands-free off.
  let pollNow = async () => {};
  const send = (reasons) => { if (process.connected) process.send({ away: reasons }, () => {}); };
  const tellBoard = (reasons) => (reasons.length ? send(reasons) : pollNow().then(() => send([...decker.awayWhy.values()])));
  if (!text) {
    // One Decker per board: a second one (the board restarted and started another) leaves at once.
    const pidFile = path.join(files.dir, 'decker.pid');
    const other = (() => { try { return Number(fs.readFileSync(pidFile, 'utf8').trim()) || 0; } catch { return 0; } })();
    if (other && other !== process.pid) { try { process.kill(other, 0); say(`another Decker is running (pid ${other})`); process.exit(0); } catch {} }
    fs.writeFileSync(pidFile, String(process.pid));
    process.on('exit', () => { try { if (fs.readFileSync(pidFile, 'utf8').trim() === String(process.pid)) fs.rmSync(pidFile); } catch {} });
    const vo = await import('./voice-operator.mjs');
    VOICE = vo.VOICE;
    speaker = vo.voiceSpeaker({ jobsFile: path.join(files.dir, 'speech-jobs.json') });
    // Leaving mid-speech: stop it, so it can't play later, after the user's next words (Voice Operator holds
    // speech while they talk).
    const leave = () => Promise.race([speaker.stopAll(), new Promise((r) => setTimeout(r, 1500))]).finally(() => process.exit(0));
    for (const sig of ['SIGTERM', 'SIGINT']) process.on(sig, leave);
    speaker.leave = leave;
  }
  const decker = new Decker({ board, files, voice: VOICE, model: makeModel({ dir: files.dir }), speaker: speaker ?? textSpeaker(),
    settleMs: num('DECKER_SETTLE_MS', 2000), quietMs: num('DECKER_QUIET_MS', 5000), reaskMs: num('DECKER_REASK_MS', 10 * 60000), startTimeoutMs: num('DECKER_START_TIMEOUT_MS', 180000), helperMs: num('DECKER_HELPER_MS', 180000), stackMs: num('DECKER_STACK_MS', 30 * 60000),
    onError: (e) => (text ? console.error(`decker: ${e.message}`) : say(`error: ${e.message}`)),
    onAway: (reasons) => tellBoard(reasons) });
  const cursor = files.cursor();
  // The cards' stances are kept with the place in the feed, so news missed while Decker was away still counts.
  if (cursor?.stances) for (const [k, v] of cursor.stances) decker.seen.set(k, v);
  else { const state = await board.get('/api/state').catch(() => null); if (state) { if (cursor) decker.know(state); else decker.seed(state); } }
  board.follow(cursor, (events, c) => { decker.feed(events); files.saveCursor({ ...c, stances: [...decker.seen] }); });
  if (text) {
    const rl = readline.createInterface({ input: process.stdin });
    rl.on('line', (line) => decker.hear(line));
    rl.on('close', () => setTimeout(() => process.exit(0), Number(process.env.DECKER_LINGER_MS || 0)));
    console.error('Decker is listening (type to talk; Ctrl+D to leave).');
  } else {
    // Started by the board: when the board goes, so does Decker (its stdin is the board's pipe).
    if (process.env.CARD_MODE_DECKER_CHILD) { process.stdin.resume(); process.stdin.on('end', () => speaker.leave()); }
    const { HandsFree, request } = await import('./voice-operator.mjs');
    decker.setAway('Voice Operator is not running');
    const hf = new HandsFree({ voice: VOICE, log: say, onEvent: (m) => {
      if (m.type === 'connected') { decker.voice = m.voice; return; } // `speaker` follows at once and says whether it can be heard
      if (m.type === 'disconnected') { say('Voice Operator went away'); decker.setAway('Voice Operator is not running'); return; }
      if (m.type === 'speaker') { say(`speaker ${m.on ? 'on' : 'off'}`); decker.setAway(m.on ? null : 'speaker off'); return; }
      if (m.type === 'cut-in') { decker.cutIn(Number.isFinite(m.at) ? m.at : Date.now() - (m.msAgo ?? 0)); return; }
      if (m.type === 'transcript') {
        if (m.command === 'quiet') { decker.cutIn(Date.now()); return; }
        const words = String(m.body || m.text || '').trim();
        if (!words) { if (m.interrupted) decker.resume(); return; }
        decker.hear(words);
      }
    } });
    hf.start();
    // Hands-free off on every source (Voice Operator's /v1/status: no sessions): nobody can talk to Decker or is
    // listening, so it's away too. Only a status that says so counts: no answer (Voice Operator gone or
    // restarting) is the hands-free connection's business, and an older Voice Operator without the field is ignored.
    const pollMs = num('DECKER_HANDS_FREE_POLL_MS', 3000);
    let handsFreeOff;
    pollNow = async () => {
      const sessions = (await request('/v1/status', { timeoutMs: 2000 }))?.body?.hands_free?.sessions;
      if (Array.isArray(sessions) && (sessions.length === 0) !== handsFreeOff) {
        handsFreeOff = sessions.length === 0;
        say(`hands-free ${handsFreeOff ? 'off: nobody listening' : 'on'}`);
        decker.setAway(handsFreeOff ? 'hands-free is off' : null, 'handsFree');
      }
    };
    const poll = async () => { await pollNow(); setTimeout(poll, pollMs).unref?.(); };
    poll();
    say('Decker started: say "Operator, call Decker", or "Decker, …"');
  }
}
