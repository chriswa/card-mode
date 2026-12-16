// What a board feed event means for the user (see `board feed`). Decker hears of a card only when it turns to
// wait on the user: finished (done, or a dismiss proposal: the agent's summary is the news) or asking them
// something (needs-you, or an open form), from anything else. Interim messages, check-ins, proposed updates and
// agents coming and going are not news. Besides cards: an agent waiting on a prompt in its terminal (urgent).
// `handled`: the user dealt with this card at the screen, so news about it that hasn't been told yet is dropped.
//
// Each card's last stance ('done', 'needs-you' or 'busy') is kept in `seen` (a Map, card -> stance) to see the
// turn: seed it from the board (stances) at start and after a reset, so what was already so isn't news again.
const clip = (s, n = 600) => { s = String(s ?? '').replace(/\s+/g, ' ').trim(); return s.length > n ? `${s.slice(0, n)}…` : s; };
const who = (e) => `${e.agentName ?? e.agent ?? 'an agent'} (${e.agent ?? '?'})`;
const on = (e) => `card ${e.card} "${e.title || 'untitled'}"`;

// The feed's one-word status (server.mjs cardStatus) and whether a form is open, as a stance.
const stance = (status, ask) => status === 'needs-you' || (ask && status !== 'waiting-on-agent') ? 'needs-you' : status === 'done' ? 'done' : 'busy';
const statusOf = (c) => c.needs ? 'needs-you' : c.waiting ? 'waiting-on-agent' : c.working ? 'working' : c.dismissProposal ? 'done' : null;
const asks = new WeakMap(); // seen -> Map card -> form open (the feed says so only when it changes)

// Every open card's stance on the board, for `seen`.
export function stances(state, seen = new Map()) {
  seen.clear();
  const open = new Map();
  for (const c of state.cards) { const ask = !!(c.ask && !c.ask.answered); open.set(c.id, ask); seen.set(c.id, stance(statusOf(c), ask)); }
  asks.set(seen, open);
  return seen;
}

export function classify(e, seen = new Map()) {
  if (!asks.has(seen)) asks.set(seen, new Map());
  const ask = asks.get(seen);
  // The card's stance now; news when it turned to done or needs-you.
  const turn = () => {
    const was = seen.get(e.card), now = stance(e.status, ask.get(e.card));
    seen.set(e.card, now);
    return now !== was && now !== 'busy' ? now : null;
  };
  switch (e.type) {
    case 'card-new': {
      if (e.by === 'user') { seen.set(e.card, 'busy'); return { handled: e.card }; }
      const t = turn();
      if (!t) return {};
      const last = e.msgs?.filter((m) => m.by === 'agent').at(-1)?.text;
      return { level: 'urgent', card: e.card, line: t === 'done'
        ? `${who(e)} made a new ${on(e)}, finished: ${clip(last ?? e.body)}`
        : `${who(e)} made a new ${on(e)}, needs you: ${clip(e.needs, 300)}${e.body ? `. Body: ${clip(e.body)}` : ''}` };
    }
    case 'message': {
      if (e.by === 'user') { turn(); return { handled: e.card }; }
      const t = turn();
      if (!t) return {};
      return { level: 'urgent', card: e.card, line: `${who(e)} on ${on(e)} [${e.msg}], ${t === 'done' ? 'finished' : 'needs you'}: ${clip(e.text)}` };
    }
    case 'card-changed': {
      const c = e.changes ?? {};
      if ('ask' in c) ask.set(e.card, c.ask === 'open');
      if (c.snooze) { turn(); return { handled: e.card }; } // snoozed: what it had to say waits for it to wake
      if ('snooze' in c && c.snooze === null) { // back from snooze, still waiting on the user: news, like turning done
        const now = turn() ?? (seen.get(e.card) !== 'busy' ? seen.get(e.card) : null);
        if (now) return { level: 'urgent', card: e.card, line: `${who(e)} on ${on(e)} is back from snooze, ${now === 'done' ? 'finished' : 'and needs you'}` };
      }
      const t = turn();
      if (t === 'done') return { level: 'urgent', card: e.card, line: `${who(e)} marked ${on(e)} finished${c.dismissProposal ? `: ${clip(c.dismissProposal, 300)}` : ''}${c.body ? `. Body: ${clip(c.body)}` : ''}` };
      if (t) return { level: 'urgent', card: e.card, line: `${who(e)} on ${on(e)} needs you: ${c.needs ? clip(c.needs, 300) : 'an answer to the form on the card, which you cannot read'}` };
      if ('priority' in c || ('pendingEdit' in c && c.pendingEdit === null)) return { handled: e.card }; // the user set it, or took the update
      return {};
    }
    case 'dismissed': case 'deleted': seen.delete(e.card); ask.delete(e.card); return { handled: e.card };
    // An agent's answer to the user's side question (start: ask_agent): said now, it is what they asked for.
    case 'decker-message': return { level: 'answer', agent: e.agent, line: `${who(e)} answers the user's question: ${clip(e.text, 1200)}` };
    case 'agent-status':
      if (e.status === 'asking') return { level: 'urgent', agent: e.agent, line: `${e.name} (${e.agent}) is waiting on a prompt in its terminal: ${e.asking?.tool ?? 'a tool'}${e.asking?.summary ? `, ${clip(e.asking.summary, 200)}` : ''}. Only the user can answer it, at that terminal` };
      if (e.was === 'asking') return { done: e.agent };
      return {};
    default: return {};
  }
}

// One card as news, as it stands now (a skipped card coming back): `why` says how it comes up.
export function cardLine(c, state, why) {
  const e = { card: c.id, title: c.title, agent: c.agent, agentName: state.agents[c.agent]?.name };
  const s = stance(statusOf(c), !!(c.ask && !c.ask.answered));
  const last = c.thread.filter((m) => m.role === 'agent').at(-1);
  return `${who(e)} on ${on(e)}, ${why}: ${s === 'needs-you' ? `needs you: ${c.needs ? clip(c.needs, 300) : 'an answer to the form on the card'}` : s === 'done' ? `finished: ${clip(last?.text ?? c.body)}` : clip(last?.text ?? c.body)}`;
}

// The board as Decker first finds it (no place in the feed yet): cards already finished or waiting on the user,
// as news.
export function fromBoard(state) {
  const out = [];
  for (const c of state.cards) {
    if (c.snooze) continue;
    const e = { card: c.id, title: c.title, agent: c.agent, agentName: state.agents[c.agent]?.name };
    const s = stance(statusOf(c), !!(c.ask && !c.ask.answered));
    const last = c.thread.filter((m) => m.role === 'agent').at(-1);
    if (s === 'done') out.push({ level: 'urgent', card: c.id, line: `${who(e)} on ${on(e)}, finished: ${clip(last?.text ?? c.body)} (on the board when you started)` });
    else if (s === 'needs-you') out.push({ level: 'urgent', card: c.id, line: `${who(e)} on ${on(e)} needs you: ${c.needs ? clip(c.needs, 300) : 'an answer to the form on the card'} (on the board when you started)` });
  }
  return out;
}

// ---------- the queue ----------
// One queue of the open cards waiting on the user (finished, or asking them something), the order Decker takes them
// in. Not snoozed ones (they rejoin on waking), nor ones an agent is working on or the user has answered (they join
// when they turn back to the user). A card joins in priority order, after the cards already there of its priority;
// a skipped card goes to the back (the caller moves it and adds it to `skipped`), and newcomers slot in ahead of the
// skipped ones too; the user changing a card's priority slots it again.
export const waitsOnUser = (c, now = Date.now()) => !(c.snooze && Date.parse(c.snooze.until) > now) && stance(statusOf(c), !!(c.ask && !c.ask.answered)) !== 'busy';

// `queue`: card ids, `prio`: Map card -> its priority when it joined, `skipped`: a Set of cards skipped. Returns the
// new queue (prio and skipped updated in place).
export function syncQueue(queue, prio, state, now = Date.now(), skipped = new Set()) {
  const byId = new Map(state.cards.map((c) => [c.id, c]));
  const member = (id) => { const c = byId.get(id); return !!c && waitsOnUser(c, now); };
  // Gone, no longer waiting on the user, or its priority changed (it slots in again below).
  let q = queue.filter((id) => member(id) && prio.get(id) === byId.get(id).priority);
  for (const id of prio.keys()) if (!q.includes(id)) prio.delete(id);
  for (const id of skipped) if (!q.includes(id)) skipped.delete(id);
  // Newcomers in priority order, then reading order (a card not in it yet, after).
  const at = (id) => { const i = state.order.indexOf(id); return i < 0 ? Infinity : i; };
  const fresh = state.cards.filter((c) => !q.includes(c.id) && waitsOnUser(c, now))
    .sort((a, b) => a.priority - b.priority || at(a.id) - at(b.id));
  for (const c of fresh) {
    const i = q.findIndex((id) => prio.get(id) > c.priority || skipped.has(id));
    q = i < 0 ? [...q, c.id] : [...q.slice(0, i), c.id, ...q.slice(i)];
    prio.set(c.id, c.priority);
  }
  return q;
}
