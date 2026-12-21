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
// when they turn back to the user). Cards not skipped first, by priority, then reading order (cards not in it yet
// after, oldest first); then the skipped ones (`skipped`: card -> when it was skipped), by priority, then oldest skip
// first. So a new card, or one whose agent wrote again (its skip is dropped), comes before every skipped card.
export const waitsOnUser = (c, now = Date.now()) => !(c.snooze && Date.parse(c.snooze.until) > now) && stance(statusOf(c), !!(c.ask && !c.ask.answered)) !== 'busy';

// Waits on an answer from the user: a question (needs-you) or an unanswered form. Not a card merely finished and
// ready to dismiss: dismissing is optional, and agents sometimes park a card as done while they carry on. The cue's count.
export const asksUser = (c, now = Date.now()) => !(c.snooze && Date.parse(c.snooze.until) > now) && (statusOf(c) === 'needs-you' || !!(c.ask && !c.ask.answered));

export function queueOrder(state, skipped = new Map(), now = Date.now()) {
  const at = (id) => { const i = state.order.indexOf(id); return i < 0 ? Infinity : i; };
  const num = (id) => Number(String(id).replace(/\D/g, '')) || 0;
  const cards = state.cards.filter((c) => waitsOnUser(c, now));
  const fresh = cards.filter((c) => !skipped.has(c.id)).sort((a, b) => a.priority - b.priority || at(a.id) - at(b.id) || num(a.id) - num(b.id));
  const later = cards.filter((c) => skipped.has(c.id)).sort((a, b) => a.priority - b.priority || skipped.get(a.id) - skipped.get(b.id));
  return [...fresh, ...later].map((c) => c.id);
}
