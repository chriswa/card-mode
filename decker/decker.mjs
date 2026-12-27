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
// feed), conversation.jsonl (everything said, never trimmed: `recall` searches it), log.jsonl (every turn),
// restart.json (what it was in the middle of when the board stopped it: prepareStop), exited.json (when it last left).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';
import { SYSTEM_PROMPT, renderTurn, clockLine, reminder, unsaidNote } from './prompt.mjs';
import { speechParts, heardOf, joined } from './speech.mjs';
import { classify, fromBoard, stances, cardLine, queueOrder, waitsOnUser, asksUser } from './news.mjs';
import { makeModel, Busy } from './model.mjs';
import { textSpeaker } from './text-speaker.mjs';
import { helperLine } from './project-tools.mjs';
import { TOOLS, LOOKUPS, ACTIONS, ALIASES, NEW_AGENT, problems, usageLine } from './tools.mjs';
import { localTime, snoozeUntil } from './clock.mjs';
export { localTime, snoozeUntil };

const PROMPT_HASH = crypto.createHash('sha256').update(SYSTEM_PROMPT).digest('hex').slice(0, 16);
const MAX_STEPS = 5;
const FOCUS_BEAT_MS = Number(process.env.DECKER_FOCUS_BEAT_MS ?? 700); // focus, then reply or dismiss (see act)
const RECAP = 10; // exchanges carried into a new session
// Actions that move the card forward: done on the card being talked about (or with none being talked about), Decker
// confirms and goes straight on to the next one in the queue.
const PROGRESS = new Set(['reply', 'dismiss', 'skip', 'snooze', 'summarize']);
// Said to Decker on their own, these only stop it talking: no turn, nothing for the model to answer.
// "Next", "go on", "what's new": the user asks for the next card, so one held card's news comes with their words.
const NEXT = /\b(?:next|go on|move on|keep going|carry on|what'?s new|anything (?:else|new))\b/i;
const HUSH = /^(?:ok(?:ay)?[, ]+)?(?:stop|stop talking|stop it|quiet|be quiet|silence|hush|shush|shut up|enough|that's enough|thats enough|that'll do|never ?mind|cancel)[.!]*$/i;
// Dismissing is the user's call (B2): the words that ask for it, and the yes that answers "Dismiss it?".
const DISMISS_ASK = /\b(?:dismiss\w*|clear|archive\w*|arcade|done with|finished with|get rid of|close (?:it|that|this|them|the card|that card|this card)|trash|bin it|delete|remove)\b/i;
// Only asking what Decker said, after cutting it off: what they missed may be repeated, whatever it was about.
const AGAIN = /^\W*(?:what|huh|sorry|pardon|excuse me|come again|say (?:that|it) again|repeat(?: that)?|what was that|what did you say|i missed that)\W*$/i;
const YES = /^\W*(?:yes|yeah|yep|yup|ya|sure|ok(?:ay)?|please|do it|go ahead|go for it|sounds good|absolutely|definitely|right|correct|uh[- ]huh|mm[- ]hmm|fine|that'?s fine)\b/i;
const UNSAID_TURNS = 3, UNSAID_MS = 5 * 60000; // how long the part of a reply the user never heard rides along (B1)
const RESTORE_MS = 10 * 60000; // saved state older than this (Decker was off a while) is not replayed
const QUICK_RESTART_MS = 60000; // back within this of the last exit: a restart, not "the user is back"
const clip = (s, n) => { s = String(s ?? ''); return s.length > n ? `${s.slice(0, n)}…` : s; };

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
    stopState: () => read('restart.json'), saveStop: (v) => write('restart.json', v), clearStop: () => fs.rmSync(path.join(dir, 'restart.json'), { force: true }),
    exited: () => read('exited.json'), stampExit: () => write('exited.json', { at: new Date().toISOString() }),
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
    this.failedWords = []; this.modelDown = null; // a model call that failed: the user's words kept for the next turn, and why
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
    this.remind = null;      // why the model's memory was (or is about to be) compacted: the next ask carries a reminder
    this.lastContext = 0;    // the context the last turn ended on (tokens), to see a big drop
    this.autoCompactAt = 0;  // when the daemon's idle compaction is due (ms)
    this.unheard = null;     // the part of a reply the user never heard: { text, pieces: [{ text, card }], news, cut, at, turns, shown, nothing, merged }
    this.cutHold = 0;        // cut off, then asked something (when): that is the subject, held like a card until settled
    this.openQuestion = null; // the question Decker's last reply ended on, while unanswered: { text, card, at }
    this.offeredDismiss = null; // Decker's last reply asked "Dismiss it?": { card, at }
    this.prevTurn = null;    // the last turn with the user's words: { words, dropped, askedBack, at }
    this.boardChanges = [];  // what the user did on the board themselves since Decker's last message (lines)
    this.ownActs = new Map(); // cards Decker just acted on (card -> ms): their feed events are its own, not the user's
    this.making = 0; this.madeAt = 0; // new cards Decker is making (their card-new events are its own)
    this.stopping = null;    // prepareStop's promise, once the board asked it to stop
    this.dictating = false; this.cutAt = 0; // the user is talking to Decker (Voice Operator's state), or cut in lately
    this.restartCut = null;  // speech cut off by the stop itself: { heard, unheard }
    this.quietBack = false;  // started within a minute of the last exit: coming back is a restart, not the user back
    this.pendingRestore = null; // restored state waiting for Voice Operator (applied when it can be heard)
  }

  // ---------- inputs ----------
  hear(text, { at = Date.now() } = {}) {
    text = String(text).trim();
    if (!text) return;
    if (this.stack.length && Date.now() - this.lastTalk > this.stackMs) { this.files.log?.({ kind: 'stack-dropped', stack: this.stack }); this.stack = []; }
    this.lastTalk = Date.now();
    this.openQuestion = null; this.cutAt = 0; this.dictating = false;
    // Talking over Decker cuts it off; talking while it thinks makes its answer stale (dropped, nothing done).
    if (this.speech) this.speech.cancel(at);
    if (HUSH.test(text)) {
      // Just "stop": it stopped. Whatever it was about to say goes too; the model hears of it next time.
      if (this.turn) this.turn.superseded = true;
      this.files.record('user', text);
      // After the cut-off itself is noted (the speech settles first), so the model reads them in order.
      // Stopped on purpose: what it didn't get to say isn't brought back.
      Promise.resolve(this.speaking).then(() => { this.notes.push(`The user said "${text}" and you stopped talking.`); this.unheard = null; });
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
        this.notes.push('THE BOARD RESTARTED: events may have been missed (cards that turned to wait on the user meanwhile come to you as news). Look with list_cards before relying on what you knew.');
        this.board.get('/api/state').then((state) => this.resync(state), () => {});
        continue;
      }
      if (e.type === 'unreachable') { this.files.log({ kind: 'board-unreachable', error: e.error }); continue; }
      if (e.type === 'agent-new') this.agentJoined(e.agent);
      // What the user did on the board themselves rides along with Decker's next message (never a turn of its own).
      const mine = this.ownEvent(e);
      const change = !mine && userChange(e);
      if (change && this.boardChanges.length < 12) this.boardChanges.push(change);
      if (e.type === 'dismissed' || e.type === 'deleted') {
        if (this.current === e.card) this.current = null;
        this.stack = this.stack.filter((x) => x !== e.card);
        if (this.offeredDismiss?.card === e.card) this.offeredDismiss = null;
      }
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
      const r = await this.creating(() => this.board.post('/api/user/new', { agent: key, text }));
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
  cutIn(at) { this.cutAt = Date.now(); if (this.speech) this.speech.cancel(at); }

  // The user spoke but no words were caught (an empty transcript that didn't just cut Decker off, or one Voice
  // Operator flags `unheard`): no turn; Decker says it didn't catch that, with its open question again if it just
  // asked one (briefly), and the record says "(unheard)".
  missed({ interrupted = false } = {}) {
    this.cutAt = 0; this.dictating = false;
    this.lastTalk = Date.now();
    this.files.record('user', '(unheard)');
    this.files.log({ kind: 'unheard-words', interrupted });
    if (this.busy || this.stopping) { this.notes.push('The user said something you could not make out (no words were caught).'); return; }
    const q = this.openQuestion && Date.now() - this.openQuestion.at < 120000 ? this.openQuestion.text : '';
    const again = q && q.split(/\s+/).length <= 25 ? ` ${q}` : '';
    // A cut-off settles first (its note is written), then this is said.
    Promise.resolve(this.speaking).then(() => this.say([{ from: 'decker', text: `Sorry, I didn't catch that.${again}` }], { names: {} }, this.seq, { sticky: false }));
  }

  // A feed event Decker caused itself (it acted on that card a moment ago, or is making a card).
  ownEvent(e) {
    if (!e.card) return false;
    const at = this.ownActs.get(e.card);
    if (at && Date.now() - at < 15000) return true;
    return e.type === 'card-new' && (this.making > 0 || Date.now() - this.madeAt < 3000);
  }
  async creating(fn) {
    this.making++;
    try { const r = await fn(); if (r?.id) this.ownActs.set(r.id, Date.now()); return r; } finally { this.making--; this.madeAt = Date.now(); }
  }

  // Whether the user asked to dismiss `card`: this turn's words ask for it, or they said yes right after Decker asked
  // "Dismiss it?" about that card, or they asked in their last turn and Decker asked back (which one?) or that turn
  // was dropped (they spoke over it).
  dismissAllowed(card, words) {
    const said = words.join(' ');
    if (DISMISS_ASK.test(said)) return true;
    const o = this.offeredDismiss;
    if (o && YES.test(said) && (!o.card || o.card === card)) return true;
    const p = this.prevTurn;
    return !!p && (p.dropped || p.askedBack) && Date.now() - p.at < 180000 && DISMISS_ASK.test(p.words);
  }

  // Whether the user asked for a new agent (start_agent's guard, tools.mjs): this turn's words, or their last turn's
  // when Decker asked back (which project?) or that turn was dropped.
  newAgentAsked(words) {
    if (NEW_AGENT.test(words.join(' '))) return true;
    const p = this.prevTurn;
    return !!p && (p.dropped || p.askedBack) && Date.now() - p.at < 180000 && NEW_AGENT.test(p.words);
  }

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
    // Just restarted: Voice Operator connecting is not the user coming back.
    if (this.quietBack) this.quietBack = false;
    else this.notes.push(`THE USER IS BACK${mins >= 1 ? ` after ${mins} minute${mins === 1 ? '' : 's'}` : ''}: they could not hear you meanwhile.`);
    if (this.pendingRestore) { const s = this.pendingRestore; this.pendingRestore = null; this.apply(s); }
    this.kick();
  }

  // Primed without having said so (its question lapsed, the card was settled on the page): "Watching cards." on its
  // own, once the user and Decker have been quiet a while, so that the last thing said always tells the state.
  cueIfPrimed(now = Date.now()) {
    if (this.endedPrimed || this.busy || this.speech || this.words.length || this.dictating || this.stopping || this.away) return;
    if (!this.lastTalk || now - this.lastTalk < this.quietMs) return; // not before it has said anything since starting
    if (this.state(now).state !== 'idle' || this.news.length) return;
    this.endedPrimed = true;
    this.say([{ text: CUE, cue: true }], { names: {} }, 0, { sticky: false }).catch(() => {});
  }

  // The cue as said now: how many cards ask the user something (a finished card doesn't), from the board as it is
  // (else as last read), leaving out `exclude`: the cards this reply is about (named in its parts, acted on this turn)
  // and the one in hand. If the reply told the user a card that still asks them something, Decker is on that card,
  // not watching: only the others are counted, "One more waits for you." (nothing at all with none). Any count over
  // zero is noted for the next turn with the cards it meant, so "which one?" gets a true answer.
  async cueLine(exclude = new Set(), told = []) {
    let state = this.board_;
    try { state = await this.board.get('/api/state'); } catch {}
    const cards = state?.cards ?? [];
    const counted = cards.filter((c) => asksUser(c) && !exclude.has(c.id));
    const onCard = told.some((id) => cards.some((c) => c.id === id && asksUser(c)));
    if (onCard && !counted.length) return null;
    const text = onCard ? moreText(counted.length) : cueText(counted.length);
    this.notes = this.notes.filter((n) => !n.startsWith('THE LAST "'));
    if (counted.length) this.notes.push(`THE LAST "${text}" YOU SAID COUNTED: ${counted.map((c) => `card ${c.id} "${c.title || 'untitled'}" (${state.agents?.[c.agent]?.name ?? c.agent})`).join('; ')}.`);
    return { who: 'decker', text, cue: onCard ? 'more' : true };
  }

  // ---------- what Decker is doing, for the page ----------
  // One state, the first that holds, in this order (the board's bullhorn draws it; server.mjs puts muted, not running,
  // starting and its own stop handshake in front, and replaces `away` with the reasons it has been sent):
  //   stopping   this.stopping                          the board asked it to stop: finishing, then saving for the next Decker
  //   away       this.away                              nobody can hear it (reasons in detail); news waits for them
  //   listening  this.dictating, or cutAt < 15s ago     the user is talking to it (or just cut it off: their words follow)
  //   speaking   this.speech                            it is talking
  //   thinking   this.busy                              a turn is running: the model, its lookups and actions
  //   asking     openQuestion, < quietMs×3 old          its question holds the floor: nothing else comes in until answered
  //   on-card    this.current, or answering()           a card is being talked about (or what the user asked after cutting
  //                                                     it off): other news is held until it moves forward (reply, dismiss,
  //                                                     skip, snooze, summarize) or "next"
  //   idle       otherwise                              free: news is told once it settles and the user is quiet a while
  // held: news not told yet (this.news: on a card or away, held; idle, about to be told); skipped and stack: counts.
  state(now = Date.now()) {
    const held = this.news.length;
    const asking = !!this.openQuestion && now - this.openQuestion.at < this.quietMs * 3;
    const card = (asking ? this.openQuestion.card : null) ?? this.current ?? undefined;
    const agent = card ? this.board_?.cards.find((c) => c.id === card)?.agent : undefined;
    const s = (state, detail) => ({ state, ...(card ? { card } : {}), ...(agent ? { agent } : {}), held, skipped: this.skipped.size, stack: this.stack.length, ...(detail ? { detail } : {}) });
    const flagged = held > 0 && Math.max(...this.news.map((n) => n.seq)) <= this.flaggedSeq;
    if (this.stopping) return s('stopping', 'finishing what it was doing, then saving it for the next Decker');
    if (this.away) return s('away', this.away);
    if (this.modelDown) return s('down', this.modelDown.why);
    if (this.dictating || (this.cutAt && now - this.cutAt < 15000)) return s('listening');
    if (this.speech) return s('speaking');
    if (this.busy) return s('thinking');
    if (asking) return s('asking', `nothing else comes in until you answer (or ${Math.round(this.quietMs * 3 / 1000)}s pass)`);
    if (!this.current && this.answering(now)) return s('on-card', `other news is held until what you asked about is settled${flagged ? '; it knows a new card waits' : ''}`);
    if (this.current) return s('on-card', `other news is held until this card moves forward (a reply, dismiss, skip or snooze) or you say "next"${flagged ? '; it knows a new card waits' : ''}`);
    return s('idle', held ? `news is told once you've been quiet ${Math.round(this.quietMs / 1000)}s` : 'news is told as it arrives');
  }

  // Cut off, then asked something: what they asked is the subject, held like a card (no other news, no "Watching
  // cards.") until it's settled: an action moves it forward, or the user and Decker are quiet quietMs, as kick's idle
  // release waits for anyway.
  answering(now = Date.now()) {
    if (this.cutHold && !this.busy && now - Math.max(this.cutHold, this.lastTalk) >= this.quietMs) this.cutHold = 0;
    return !!this.cutHold;
  }

  // Where every card stands now (at start, and after the board restarted), so only a change from here is news.
  know(state) { stances(state, this.seen); }

  // Back on the feed after a gap (a feed reset, or starting from a saved place): events may have been missed, so the
  // board is compared with what Decker knew. Every open card waiting on the user in a stance Decker didn't know it in
  // (it turned meanwhile) is news, unless its news is already queued or being told; then the stances are taken from
  // the board. Done here, not left to the model, which once looked, saw a card needing the user, and said nothing.
  resync(state) {
    const now = Date.now(), was = new Map(this.seen);
    stances(state, this.seen);
    const queued = new Set([...this.news.map((n) => n.card), ...this.untold.keys(), ...this.turnNews.map((n) => n.card)].filter(Boolean));
    const missed = state.cards.filter((c) => waitsOnUser(c, now) && was.get(c.id) !== this.seen.get(c.id) && !queued.has(c.id));
    for (const c of missed) this.news.push({ level: 'urgent', card: c.id, at: now - this.settleMs, seq: ++this.seq, line: cardLine(c, state, 'turned to the user while you were not following the board') });
    this.files.log?.({ kind: 'resync', missed: missed.map((c) => c.id) });
    if (missed.length) this.kick();
    return missed.map((c) => c.id);
  }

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
    if (this.busy || this.stopping) return;
    if (this.words.length) { this.runTurn(); return; }
    if (this.away) return; // news waits for the user to be back
    if (this.force) { this.force = false; this.runTurn(); return; }
    if (this.advance && !this.news.length && !this.board_?.cards.some((c) => waitsOnUser(c))) this.advance = false;
    if (!this.news.length && !this.advance) return;
    const now = Date.now();
    // Decker's question to the user holds the floor: nothing else comes in until they answer or it has gone unanswered
    // a while.
    const holding = this.openQuestion && now - this.openQuestion.at < this.quietMs * 3;
    if (!this.speech && !holding) {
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
      else pick = [...this.stack].reverse().find((id) => waits(id) && !not.has(id) && settled.some((n) => n.card === id));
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
    const turn = { superseded: false, dropped: false, askedBack: false };
    this.turn = turn;
    const words = [...this.failedWords.splice(0), ...this.words.splice(0)], notes = this.notes.splice(0), board = this.boardChanges.splice(0);
    turn.words = words;
    const news = this.turnNews = [];
    const upTo = this.seq;
    const began = Date.now();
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
      if (this.unheard) this.keepToSubject(news.find((n) => n.card && n.level !== 'answer')?.card ?? this.current, words, state, notes);
      if (words.length && notes.some((n) => n.startsWith('THE USER CUT YOU OFF'))) this.cutHold = Date.now();
      const waiting = this.news.length > 0 && news.length === answers.length;
      if (waiting) this.flaggedSeq = Math.max(...this.news.map((n) => n.seq));
      if (!words.length && !news.length && !waiting && !notes.some((n) => /^(?:THE USER (IS BACK|CUT YOU OFF)|YOU RESTARTED)/.test(n))) { this.notes.unshift(...notes); this.boardChanges.unshift(...board); return; }
      // acted: the cards this turn's tools ran on (the cue leaves them out of its count).
      const ctx = { acted: new Set(), state, cards, names: Object.fromEntries(Object.entries(state.agents).map(([k, a]) => [k, a.name])), dismissAllowed: (card) => this.dismissAllowed(card, words), newAgentAsked: () => this.newAgentAsked(words) };
      if (words.length && this.compacting && Date.now() - this.compacting < 120000) this.speakNow([{ from: 'decker', text: 'Compacting.' }], ctx, upTo);
      // What the user never heard of an earlier reply rides along until it has been said (or 3 turns, or 5 minutes).
      // On the turn right after the cut-off, its own note (heard / not heard) says it; after that, STILL UNSAID.
      let unsaid = null;
      const u = this.unheard;
      if (u && (u.turns >= UNSAID_TURNS || Date.now() - u.at > UNSAID_MS)) { this.files.log({ kind: 'unsaid-dropped', text: u.text, turns: u.turns }); this.unheard = null; }
      else if (u) {
        u.turns++; u.shown++;
        const i = notes.findIndex((n) => /^(?:THE USER CUT YOU OFF|YOU RESTARTED)/.test(n));
        if (i >= 0 && !u.merged) notes[i] += words.length ? ' Answer what they just said; then, if they stayed on the same thing or only asked what you said, bring back what mattered from the unheard part in a sentence. If they moved to another card or topic, follow them: it waits.' : '';
        else unsaid = unsaidNote(u, words.length > 0);
      }
      let prompt = renderTurn({ notes, events, words, waiting, current: this.current, now: clockLine(), board, unsaid });
      // What this turn's actions did, over all its steps: a confirmation the user hears must be backed by one.
      const done = [], ran = [];
      const doneLine = () => `DONE: ${done.map((d) => d.done ?? d).join('; ')}.`;
      const runActions = async (tools) => {
        const failed = [];
        for (const t of tools) {
          try { done.push(await this.act(t, ctx)); ran.push(t); if (t.card) ctx.acted.add(t.card); if (PROGRESS.has(t.tool) && t.card && (!this.current || t.card === this.current)) { progressed = true; this.movedOn = t.card; } } catch (e) { failed.push(`- ${describe(t)} failed: ${e.message}`); }
        }
        return failed;
      };
      for (let step = 0; step < MAX_STEPS; step++) {
        const answer = await this.ask(prompt);
        this.files.log({ kind: 'step', step, prompt, reply: answer.result, context: answer.context_tokens });
        if (turn.superseded) { this.dropped(answer.result); return; }
        const parsed = parseReply(answer.result);
        if (parsed.error) { prompt = `YOUR REPLY WAS NOT VALID (${parsed.error}). NOTHING WAS DONE OR SAID. Reply with exactly one JSON object.`; continue; }
        // Each tool is checked on its own: the sound ones run, each bad one is reported with how to call it.
        const refused = [], sound = [];
        for (const t of parsed.tools) {
          const bad = problems(t, ctx);
          if (!bad.length) { sound.push(t); continue; }
          const guard = bad.every((b) => b.startsWith('NOTHING WAS DONE'));
          refused.push(`- ${describe(t)}: ${bad.join('; ')}${guard || !TOOLS[t.tool] ? '' : `. Its usage: ${usageLine(t.tool).slice(2)}`}`);
        }
        const sayBad = checkSay(parsed.say, ctx);
        const lookups = sound.filter((t) => LOOKUPS.has(t.tool));
        const actions = sound.filter((t) => ACTIONS.has(t.tool));
        for (const t of lookups) if (t.card) ctx.acted.add(t.card);
        const before = done.length;
        // Actions alongside lookups (or beside a bad tool) run too (dropping them once let "Dismissed it." be said of a
        // card left open); only what it said waits, for the reply that has the results.
        const failed = [...refused, ...(actions.length ? await runActions(actions) : [])];
        if (failed.length || sayBad.length || lookups.length) {
          const results = lookups.length ? await Promise.all(lookups.map((t) => this.lookup(t, ctx).catch((e) => `${t.tool} failed: ${e.message}`))) : [];
          const out = [];
          if (done.length > before) out.push(doneLine());
          else if (failed.length) out.push('NOTHING WAS DONE AND NOTHING YOU SAID WAS SPOKEN.');
          if (failed.length) out.push(`FAILED (not done):\n${failed.join('\n')}`);
          if (sayBad.length) out.push(`Your "say" was not spoken: ${sayBad.join('; ')}.`);
          if (results.length) out.push(`TOOL RESULTS:\n${results.join('\n\n')}`);
          if (failed.length || sayBad.length) out.push(`Nothing you said was spoken. Reply again with what the user should hear: confirm only what was done (do not do it again), and fix or drop what failed.`);
          else if (parsed.say.length) out.push('(What you said was not spoken: a reply with lookups is not heard. Say it in your next reply.)');
          prompt = out.join('\n');
          continue;
        }
        if (turn.superseded) { this.dropped(answer.result); return; }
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
        // A card the user dismissed on the board while the model was thinking: its news is not told (checked now, as
        // it would be spoken, not when it came in).
        const gone = await this.dismissedMeanwhile(parsed.say, state, ran);
        if (gone.length) {
          this.news = this.news.filter((n) => !gone.includes(n.card));
          for (const id of gone) this.untold.delete(id);
          prompt = `${done.length ? `${doneLine()}\n` : ''}NOTHING YOU SAID WAS SPOKEN: the user dismissed ${gone.join(', ')} on the board meanwhile. Reply again without its news.`;
          continue;
        }
        if (done.length) this.notes.push(doneLine());
        // start_agent's confirmation names the agent, which only the board's answer knows: said here, first.
        const spoken = done.filter((d) => d.say).map((d) => ({ from: 'decker', text: d.say }));
        const h = await this.say([...spoken, ...parsed.say], ctx, upTo);
        if (h && !h.cut) {
          turn.askedBack = /\?["”']?\s*$/.test(parsed.say.at(-1)?.text ?? '');
          // The unheard part was in front of the model and it has spoken since, uncut: taken as said.
          if (this.unheard && this.unheard.at < began && this.unheard.shown > 0) { this.files.log({ kind: 'unsaid-said', text: this.unheard.text }); this.unheard = null; }
        }
        return;
      }
      if (done.length) this.notes.push(doneLine());
      this.notes.push('Your last turn ran out of steps: nothing more was said.');
    } catch (e) {
      this.files.log({ kind: 'error', error: String(e.stack || e) });
      this.onError(e);
      // The words are not lost: they wait for the next turn.
      if (e instanceof Busy) this.words.unshift(...words);
      else {
        this.notes.push(`Your last turn failed (${e.message}); the user heard nothing from it.`);
        // Said without the model (Voice Operator needs none), so a failure is never silent; what they said is kept
        // and given to the next turn that works (one tried a minute later).
        this.failedWords.push(...words);
        this.modelDown = { why: modelTrouble(e.message), at: Date.now() };
        if (Date.now() - (this.toldDownAt ?? 0) > 120000) {
          this.toldDownAt = Date.now();
          this.say([{ text: `I can't answer right now: ${this.modelDown.why}. I heard you, and I'll answer once it works again.` }], { names: {} }, 0, { sticky: false }).catch(() => {});
        }
        clearTimeout(this.retryTimer);
        if (this.failedWords.length) this.retryTimer = setTimeout(() => { if (!this.busy) this.runTurn(); }, 60000);
      }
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
      if (progressed) { this.current = null; this.cutHold = 0; if (!news.some((n) => n.card && n.level !== 'answer')) this.advance = true; }
      if (!this.advance) this.movedOn = null;
      if (words.length) this.prevTurn = { words: words.join(' '), dropped: turn.dropped, askedBack: turn.askedBack, at: Date.now() };
      this.busy = false; this.turn = null;
      setTimeout(() => this.kick(), 0);
    }
  }

  // What the user never heard of an earlier reply is brought back only on the subject in hand: the card this turn
  // brings up, else the one being talked about (with neither, nothing to keep it from; asking what Decker said keeps
  // it all). Another card's unheard part is never shown to the model: that card goes back in line, first (the stack),
  // its news queued again even when its retries ran out, to come as a card waiting once this subject is settled.
  keepToSubject(subject, words, state, notes) {
    const u = this.unheard;
    if (words.length ? AGAIN.test(words.join(' ')) : !subject) return;
    const off = (u.pieces ?? []).filter((p) => p.card && p.card !== subject);
    if (!off.length) return;
    const now = Date.now(), ids = [...new Set(off.map((p) => p.card))];
    for (const id of ids) {
      const c = state.cards.find((x) => x.id === id);
      if (!c || !waitsOnUser(c, now)) continue;
      if (!this.news.some((n) => n.card === id)) this.news.push(...(u.news ?? []).filter((n) => n.card === id).map((n) => ({ ...n, at: now - this.settleMs })));
      this.stack = [...this.stack.filter((x) => x !== id), id].slice(-5);
    }
    u.pieces = u.pieces.filter((p) => !off.includes(p));
    const kept = u.pieces.map((p) => p.text).join(' ');
    const i = notes.findIndex((n) => n.startsWith('THE USER CUT YOU OFF'));
    if (i >= 0) notes[i] = notes[i].replace(` They did not hear: "${u.cut}".`, () => (kept ? ` They did not hear: "${kept}".` : ' What they did not hear was about another card: it waits its turn, so leave it.'));
    this.files.log({ kind: 'unsaid-held', cards: ids, subject: subject ?? null });
    if (kept) u.text = kept; else this.unheard = null;
  }

  // The cards a reply speaks of that were open when the turn began and are dismissed now, not by this turn's actions.
  async dismissedMeanwhile(say, state, ran) {
    const ids = [...new Set(say.map((p) => p.card).filter((id) => id && state.cards.some((c) => c.id === id)))];
    if (!ids.length) return [];
    const own = new Set(ran.filter((t) => t.tool === 'dismiss' || (t.tool === 'reply' && t.dismiss)).map((t) => t.card));
    let now;
    try { now = await this.board.get('/api/state'); } catch { return []; }
    return ids.filter((id) => !own.has(id) && !now.cards.some((c) => c.id === id));
  }

  // The user spoke before the answer was heard: none of it is done or said, and the model is told so.
  dropped(text) {
    if (this.turn) this.turn.dropped = true;
    const parsed = parseReply(text);
    const actions = parsed.error ? [] : parsed.tools.filter((t) => ACTIONS.has(t.tool));
    this.notes.push(`NOT DONE: the user spoke before your last reply was heard, so none of it was said${actions.length ? ` or done. Actions not done: ${actions.map((t) => JSON.stringify(t)).join(' ')}` : ''}.`);
  }

  // After a compaction (or a cold resume) the model has only a summary of the conversation: the next message opens
  // with a short reminder (prompt.mjs reminder). Known before the ask when the daemon said one is under way (size)
  // or due (its idle compaction), else seen in the answer (`compaction`, `source: 'resume'`, or a big drop in the
  // context), for the message after. Every sighting goes in log.jsonl.
  reminderText() {
    const recent = this.files.conversation().filter((m) => m.role === 'user' || m.role === 'decker').slice(-3);
    return reminder({ recent, unsaid: this.unheard ? unsaidNote(this.unheard, true) : null });
  }
  async ask(prompt) {
    const saved = this.files.session();
    const fresh = !saved || saved.promptHash !== PROMPT_HASH;
    if (this.autoCompactAt && Date.now() >= this.autoCompactAt && !this.remind) { this.remind = 'idle compaction due'; this.files.log({ kind: 'memory-loss', why: this.remind }); }
    this.autoCompactAt = 0;
    const reminded = !fresh && this.remind;
    if (fresh) {
      const recap = this.files.conversation().filter((m) => m.role === 'user' || m.role === 'decker').slice(-RECAP * 2);
      if (recap.length) prompt = `EARLIER CONVERSATION:\n${recap.map((m) => `${m.role === 'user' ? 'USER' : 'YOU'}: ${m.text}`).join('\n')}\n\n${prompt}`;
    } else if (reminded) prompt = `${this.reminderText()}\n\n${prompt}`;
    this.remind = null;
    let answer;
    for (let tries = 0; ; tries++) {
      // The instructions go with every ask, not only a new session's: a session compacted while idle and then resumed
      // cold by a new process comes back from the summary alone, without them (seen Dec 15–18). The daemon takes the
      // same prompt on a continuing ask (it refuses only a different one).
      try { answer = await this.model.ask({ prompt, systemPrompt: SYSTEM_PROMPT, sessionId: fresh ? undefined : saved.sessionId }); break; }
      catch (e) {
        // A login error: once, a fresh Claude process for the session (it may hold an expired login), then again.
        if (!(e instanceof Busy) && LOGIN_ERROR.test(e.message) && !this.refreshed && this.model.refresh) {
          this.refreshed = true; this.files.log({ kind: 'model-refresh', why: e.message });
          try { await this.model.refresh(fresh ? undefined : saved.sessionId); } catch (r) { this.files.log({ kind: 'model-refresh-failed', error: r.message }); }
          continue;
        }
        if (!(e instanceof Busy) || tries >= 5) throw e; await new Promise((r) => setTimeout(r, 1000));
      }
    }
    this.refreshed = false; this.modelDown = null;
    this.files.saveSession({ sessionId: answer.session_id, promptHash: PROMPT_HASH });
    this.compacting = answer.next_compaction?.trigger === 'size' ? Date.now() : 0;
    if (answer.compaction) this.files.log({ kind: 'compaction', ...answer.compaction });
    // Seen in this answer: the memory went before it, so the next message reminds (unless this one already did).
    const ctxNow = Number(answer.context_tokens) || 0;
    const why = answer.compaction && !answer.compaction.error ? `compaction (${answer.compaction.trigger ?? '?'})`
      : answer.source === 'resume' && !fresh ? 'session resumed cold'
      : this.lastContext > 15000 && ctxNow && ctxNow < this.lastContext / 2 ? `context dropped from ${this.lastContext} to ${ctxNow} tokens` : null;
    if (ctxNow) this.lastContext = ctxNow;
    if (why) this.files.log({ kind: 'memory-loss', why, reminded: !!reminded });
    if (why && !reminded) this.remind = why;
    // Under way or due: the next message reminds.
    if (answer.next_compaction?.trigger === 'size') { this.remind = 'size compaction started'; this.files.log({ kind: 'memory-loss', why: this.remind }); }
    else if (answer.next_compaction?.trigger === 'auto') this.autoCompactAt = Date.parse(answer.next_compaction.at) || 0;
    return answer;
  }

  // ---------- speaking ----------
  // Said while the turn goes on (not awaited); what the turn says next waits for it.
  speakNow(say, ctx, upTo) { this.say(say, ctx, upTo, { sticky: false }); }

  // sticky: what the user doesn't hear of it is brought back later (B1); not for "Compacting." and the like.
  async say(say, ctx, upTo, { sticky = true } = {}) {
    const parts = speechParts(say, ctx.names);
    if (!parts.length) return;
    // Primed (free to tell new events: no card in hand, no question asked): every reply ends with the cue, added here,
    // not left to the model, so it's always there. It never counts the card this reply is about (cueLine); a reply
    // that told a card still asking the user something ends "One more waits for you." instead, or with nothing.
    const cue = sticky && primedCue(parts, this);
    const before = this.speaking;
    let finished;
    this.speaking = new Promise((r) => { finished = r; });
    try {
      await before;
      if (cue) {
        const told = parts.map((p) => p.card).filter(Boolean);
        const line = await this.cueLine(new Set([...told, ...(ctx.acted ?? []), this.current, this.movedOn].filter(Boolean)), told);
        if (line) parts.push(line);
      }
      // On its own (cueIfPrimed): the count as it is now, leaving out only the card in hand.
      else if (parts.length === 1 && parts[0].cue) parts[0] = { ...parts[0], text: (await this.cueLine(new Set([this.current].filter(Boolean)))).text };
      return await this.sayParts(parts, upTo, { sticky });
    } finally { finished(); }
  }

  // Decker mentions a card (speaks of it, reads it, acts on it, starts it): the board draws lines beside it on every
  // screen, and screens following Decker jump to it (/api/user/focus). Never in the way: a failure is only logged.
  focusCard(card, intent = 'mention') {
    if (!card) return Promise.resolve();
    return this.board.post('/api/user/focus', { card, intent }).catch((e) => this.files.log({ kind: 'focus-failed', card, error: e.message }));
  }

  // What the user didn't hear of a reply (cut off, or none of it): kept until said. A second cut while the first is
  // still unsaid keeps the first.
  // `pieces`: the unheard text part by part, with the card each was about; `news`: this turn's news for those cards,
  // to queue again if the subject has moved on (keepToSubject).
  setUnheard(text, { nothing = false, pieces = [{ text }] } = {}) {
    text = String(text).replace(CUE_END, '');
    if (!text.trim()) return;
    pieces = pieces.map((p) => ({ ...p, text: p.text.replace(CUE_END, '') })).filter((p) => p.text.trim());
    const cards = new Set(pieces.map((p) => p.card).filter(Boolean));
    const news = this.turnNews.filter((n) => cards.has(n.card)).map(({ level, card, line, seq, tries, queued }) => ({ level, card, line, seq, tries, queued }));
    const old = this.unheard;
    this.unheard = { text: old ? `${clip(old.text, 500)} … ${clip(text, 500)}` : clip(text, 800), pieces: [...(old?.pieces ?? []), ...pieces], news: [...(old?.news ?? []), ...news],
      cut: text, at: Date.now(), turns: 0, shown: 0, nothing: nothing && !old, merged: !!old };
  }

  async sayParts(parts, upTo, { sticky = true } = {}) {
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
      if (sticky) this.setUnheard(joined(parts), { nothing: true, pieces: parts.filter((p) => !p.cue).map((p) => ({ text: p.text, ...(p.card ? { card: p.card } : {}) })) });
      if (result.muted) this.setAway('speaker off');
      return;
    }
    const h = heardOf(parts, result.completed ? Infinity : result.offset);
    // The cue is the driver's, not something the model said: never part of what it's told was unheard.
    if (parts.at(-1)?.cue && h.unheard) h.unheard = h.unheard.replace(CUE_END, '');
    const heardSome = !!h.heard.replace('*INTERRUPTED*', '').trim();
    if (heardSome) this.heardAny = true;
    // A card's news is heard once its agent's part is heard to the end (only news older than this reply).
    for (const i of h.whole) {
      const k = parts[i].card;
      if (!k) continue;
      this.heardCard(k);
      this.presented.set(k, parts[i].text);
      if ((this.untold.get(k)?.seq ?? Infinity) <= upTo) this.untold.delete(k);
      this.news = this.news.filter((n) => n.card !== k || n.seq > upTo); // told in the conversation: no need to queue it
    }
    // What Decker last asked: "Dismiss it?" (the only yes that dismisses), and any question, which holds the floor.
    if (heardSome) {
      const offer = h.whole.map((i) => parts[i]).filter((p) => p.who === 'decker' && /\bdismiss\b[^.!?]*\?/i.test(p.text)).at(-1);
      this.offeredDismiss = offer ? { card: offer.card ?? this.current, at: Date.now() } : null;
      const last = parts.at(-1).text.trim();
      this.openQuestion = !h.cut && /\?["”']?$/.test(last) ? { text: last.split(/(?<=[.!])\s+/).at(-1), card: this.current, at: Date.now() } : null;
    }
    // The cue heard to the end: the user knows it's watching. Anything else said since (the "N more" line too: that
    // says it's on a card): they assume it holds.
    this.endedPrimed = !h.cut && (parts.at(-1)?.cue === true || WATCHING_END.test(parts.at(-1)?.text ?? ''));
    this.files.record('decker', h.heard);
    if (h.cut && this.stopCut) {
      // Cut off by the restart itself, not by the user: the next Decker says so (restore).
      this.restartCut = { heard: h.heard, unheard: h.unheard };
      if (sticky) this.setUnheard(h.unheard, { nothing: !heardSome, pieces: h.pieces });
    } else if (h.cut) {
      this.notes.push(`THE USER CUT YOU OFF. They heard: "${h.heard}". They did not hear: "${h.unheard}".`);
      if (sticky) this.setUnheard(h.unheard, { nothing: !heardSome, pieces: h.pieces });
    }
    return h;
  }

  lookup(t, ctx) { return Promise.resolve(TOOLS[t.tool].run(t, this, ctx)); }

  // A reply or a dismiss: the card is focused first and the change waits a beat (FOCUS_BEAT_MS), so following
  // screens are on it when it changes: the user sees the message land (the card growing up from its reply box)
  // or the card fly away. Other actions on a card focus it as they're done.
  async act(t, ctx) {
    if (t.card) this.ownActs.set(t.card, Date.now()); // its feed events are Decker's, not the user's
    const before = (t.tool === 'reply' || t.tool === 'dismiss') && t.card;
    if (before) { await this.focusCard(t.card, t.tool); await new Promise((r) => setTimeout(r, FOCUS_BEAT_MS)); }
    const r = await this.actOn(t, ctx);
    if (t.card) this.ownActs.set(t.card, Date.now());
    if (t.card && !before && t.tool !== 'new_card' && t.tool !== 'start_agent') this.focusCard(t.card);
    return r;
  }
  actOn(t, ctx) { return TOOLS[t.tool].run(t, this, { ...ctx, now: clockLine }); }

  // ---------- stopping and starting again ----------
  // The board is about to stop Decker (a restart, a mute): no new turns; the running one finishes (its model call, its
  // actions, what it says); the user, if they're talking, is let finish; then what it was in the middle of is saved
  // (restart.json) for the next Decker. By the deadline it saves anyway: speech still going is stopped (and what was
  // heard saved), a turn still running is let go (its words saved).
  prepareStop({ deadlineMs = 30000 } = {}) {
    if (this.stopping) return this.stopping;
    clearTimeout(this.timer);
    const until = Date.now() + deadlineMs;
    this.files.log({ kind: 'prepare-stop', deadlineMs });
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    const talking = () => this.dictating || (this.cutAt && Date.now() - this.cutAt < 15000);
    this.stopping = (async () => {
      while (Date.now() < until - 1500 && (this.busy || this.speech || talking())) await sleep(100);
      if (this.speech) { this.stopCut = true; this.speech.cancel(Date.now()); await Promise.race([this.speaking, sleep(1000)]); }
      if (this.busy && this.turn) this.turn.superseded = true;
      this.saveStop();
    })();
    return this.stopping;
  }
  saveStop() {
    const words = [...(this.busy && this.turn ? this.turn.words ?? [] : []), ...this.words];
    const s = { at: new Date().toISOString(), words, notes: this.notes, cut: this.restartCut, current: this.current,
      presented: this.current && this.presented.has(this.current) ? [[this.current, this.presented.get(this.current)]] : [],
      news: this.news.map(({ level, card, agent, line }) => ({ level, card, agent, line })), unheard: this.unheard,
      openQuestion: this.openQuestion, offeredDismiss: this.offeredDismiss, boardChanges: this.boardChanges };
    this.files.saveStop?.(s);
    this.files.log({ kind: 'saved-for-restart', words: words.length, news: s.news.length, cut: !!s.cut, unheard: !!s.unheard });
  }
  // At start: what the last Decker saved, taken up (once Voice Operator can hear it: `later`). Its words are replayed
  // as a turn at once; speech the restart cut off is a turn too, the model told what was heard.
  restore({ later = false } = {}) {
    const s = this.files.stopState?.();
    if (!s) return;
    this.files.clearStop?.();
    if (!(Date.now() - Date.parse(s.at) < RESTORE_MS)) { this.files.log({ kind: 'restore-stale', at: s.at }); return; }
    if (later) this.pendingRestore = s; else this.apply(s);
  }
  apply(s) {
    this.files.log({ kind: 'restored', words: s.words?.length ?? 0, news: s.news?.length ?? 0, cut: !!s.cut });
    this.notes.push(...(s.notes ?? []));
    for (const n of s.news ?? []) if (!n.card || !this.news.some((m) => m.card === n.card)) this.news.push({ ...n, at: Date.now() - this.settleMs, seq: ++this.seq });
    if (s.current) this.current = s.current;
    for (const [k, v] of s.presented ?? []) this.presented.set(k, v);
    if (s.unheard) this.unheard = { ...s.unheard, at: Date.now() };
    if (s.openQuestion) this.openQuestion = { ...s.openQuestion, at: Date.now() };
    if (s.offeredDismiss) this.offeredDismiss = s.offeredDismiss;
    this.boardChanges.push(...(s.boardChanges ?? []));
    if (s.cut) { this.notes.push(`YOU RESTARTED mid-sentence (the board restarted you, not the user): they heard "${s.cut.heard}", not "${s.cut.unheard}".`); this.force = true; }
    if (s.words?.length) this.words.push(...s.words);
    this.kick();
  }
}

// What the user did on the board themselves, as a line for Decker's next message, or null (not theirs, or not worth it).
export function userChange(e) {
  const t = e.title ? ` "${clip(e.title, 60)}"` : '';
  switch (e.type) {
    case 'card-new': return e.by === 'user' ? `started ${e.card}${t} with ${e.agentName ?? e.agent}` : null;
    case 'message': return e.by === 'user' ? `replied on ${e.card}${t}` : null;
    case 'dismissed': return `dismissed ${e.card}${t}`;
    case 'deleted': return `deleted ${e.card}${t}`;
    case 'card-changed': {
      const c = e.changes ?? {};
      if (c.snooze) return `snoozed ${e.card}${t}`;
      if ('priority' in c) return `set ${e.card}${t} to P${c.priority}`;
      return null;
    }
    default: return null;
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
  { re: /(?:^|[.!?]\s+)(?:told|asked)\b/i, needs: 'reply, new_card, ask_agent, ask_helper or summarize', by: (t) => t.tool === 'reply' || t.tool === 'new_card' || t.tool === 'ask_agent' || t.tool === 'summarize' || t.tool === 'ask_helper' },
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

// The "Watching cards." cue ("Watching cards; two wait for you." while cards ask the user something) ends a reply when Decker will be free to tell new events once it's said: no card in hand,
// not stopping or away, the reply doesn't end on a question (which holds the floor) and doesn't already say it.
// Model failures, in words the user can act on.
const LOGIN_ERROR = /authenticat|log ?in|credential|oauth|401/i;
export function modelTrouble(msg = '') {
  if (/time limit and cannot be renewed|run `?claude auth login/i.test(msg)) return 'my Claude login has expired and can\'t be renewed. Run claude auth login on the Mac';
  if (LOGIN_ERROR.test(msg)) return 'my Claude login was refused. Run claude auth login on the Mac';
  if (/rate.?limit|usage limit|429/i.test(msg)) return 'Claude says I have hit a usage limit';
  if (/overloaded|529|5\d\d/i.test(msg)) return 'Claude is overloaded or down';
  if (/ENOENT|not found|exited/i.test(msg)) return 'the Claude helper on the Mac is not running properly';
  return 'my model call failed';
}
export const CUE = 'Watching cards.';
// "Watching cards." with nothing waiting on the user, else "Watching cards; two wait for you."
const WORDS = ['no', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine'];
export const cueText = (n) => (n > 0 ? `Watching cards; ${WORDS[n] ?? n} wait${n === 1 ? 's' : ''} for you.` : CUE);
// On a card that still asks the user something: the others only, "One more waits for you." (none: nothing said).
export const moreText = (n) => `${(WORDS[n] ?? String(n)).replace(/^./, (x) => x.toUpperCase())} more wait${n === 1 ? 's' : ''} for you.`;
const WATCHING_END = /\s*Watching cards(?:; \w+ waits? for you)?\.\s*$/;
// Either cue line at the end of a text: the driver's, stripped from what the user is told they didn't hear.
export const CUE_END = /\s*(?:Watching cards(?:; \w+ waits? for you)?|\w+ more waits? for you)\.\s*$/;
export function primedCue(parts, d) {
  if (!parts.length || d.current || d.answering?.() || d.stopping || d.away) return false;
  const last = parts.at(-1).text.trim();
  return !/\?["”']?$/.test(last) && !/\bwatching (the )?cards\b/i.test(last);
}

const describe = (t) => `${t.tool}${t.card ? ` ${t.card}` : ''}${t.agent ? ` ${t.agent}` : ''}${t.project ? ` ${t.project}` : ''}${t.name ? ` ${t.name}` : ''}`;

// The "say" parts: every agent that speaks and card named must exist.
export function checkSay(say, { state, cards }) {
  const bad = [];
  for (const p of say) {
    const from = p.from ?? 'decker';
    if (from !== 'decker' && !Object.hasOwn(state.agents, from)) bad.push(`no agent "${from}" to speak (agents: ${Object.keys(state.agents).join(', ')})`);
    if (p.card !== undefined && !cards.some((c) => c.id === p.card)) bad.push(`no card "${p.card}"`);
  }
  return bad;
}
// Everything wrong with a reply, its tools (tools.mjs problems) and its "say", in one list.
export function check({ tools, say }, ctx) {
  return [...tools.flatMap((t) => problems(t, ctx)), ...checkSay(say, ctx)];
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
    // Leaving without the handshake (a signal, the board gone): what it was in the middle of is saved all the same.
    const leave = () => { try { if (!decker.stopping) decker.saveStop(); } catch {} return Promise.race([speaker.stopAll(), new Promise((r) => setTimeout(r, 1500))]).finally(() => process.exit(0)); };
    for (const sig of ['SIGTERM', 'SIGINT']) process.on(sig, leave);
    speaker.leave = leave;
  }
  const decker = new Decker({ board, files, voice: VOICE, model: makeModel({ dir: files.dir }), speaker: speaker ?? textSpeaker(),
    settleMs: num('DECKER_SETTLE_MS', 2000), quietMs: num('DECKER_QUIET_MS', 5000), reaskMs: num('DECKER_REASK_MS', 10 * 60000), startTimeoutMs: num('DECKER_START_TIMEOUT_MS', 180000), helperMs: num('DECKER_HELPER_MS', 180000), stackMs: num('DECKER_STACK_MS', 30 * 60000),
    onError: (e) => (text ? console.error(`decker: ${e.message}`) : say(`error: ${e.message}`)),
    onAway: (reasons) => tellBoard(reasons) });
  // The board stops Decker with a handshake (server.mjs stopDecker): { prepareStop } over IPC; Decker finishes what it
  // is in the middle of, saves the rest, answers { readyToStop } and leaves.
  if (process.send) process.on('message', (m) => {
    if (!m?.prepareStop) return;
    decker.prepareStop({ deadlineMs: Number(m.deadlineMs) || 30000 }).then(() => {
      const bye = () => (speaker?.leave ? speaker.leave() : process.exit(0));
      try { process.send({ readyToStop: true }, bye); } catch { bye(); }
    });
  });
  // What it is doing (state()), sent to the board whenever it changes: looked at every 100ms (some states end by the
  // clock: a question stops holding the floor), so a change reaches the page within 100ms and flickers don't pile up.
  if (process.send) {
    let last = '';
    setInterval(() => {
      decker.cueIfPrimed();
      const s = decker.state(), j = JSON.stringify(s);
      if (j !== last && process.connected) { last = j; process.send({ state: s }, () => {}); }
    }, 100).unref();
  }
  process.on('exit', () => { try { files.stampExit(); } catch {} });
  // Back within a minute of the last exit: a restart, so Voice Operator connecting is not "the user is back".
  { const ex = files.exited(); decker.quietBack = !!ex && Date.now() - Date.parse(ex.at) < QUICK_RESTART_MS; }
  decker.restore({ later: !text });
  const cursor = files.cursor();
  // The cards' stances are kept with the place in the feed, so news missed while Decker was away still counts.
  // Starting from a saved place, the board may have moved on unseen (a card turned to the user during the restart):
  // compared with those stances, what turned is news (resync), as after a feed reset.
  if (cursor?.stances) for (const [k, v] of cursor.stances) decker.seen.set(k, v);
  { const state = await board.get('/api/state').catch(() => null); if (state) { if (cursor?.stances) decker.resync(state); else if (cursor) decker.know(state); else decker.seed(state); } }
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
      // The user is talking to Decker (a dictation addressed to it): a stop waits for their words.
      if (m.type === 'state') { decker.dictating = m.to === 'decker'; return; }
      if (m.type === 'transcript') {
        if (m.command === 'quiet') { decker.cutIn(Date.now()); return; }
        const words = String(m.body || m.text || '').trim();
        if (!words) {
          // The user spoke and no words were caught: Voice Operator says so (`unheard`, since Dec 18), and an older one
          // sends an empty transcript that didn't cut Decker off. Empty after a cut-in, unflagged: a cough, carry on.
          if (m.unheard === true || !m.interrupted) decker.missed({ interrupted: !!m.interrupted });
          else { decker.cutAt = 0; decker.resume(); }
          return;
        }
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
