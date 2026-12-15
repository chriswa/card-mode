// What a board feed event means for the user (see `board feed`): news to tell soon (`urgent`), news for the
// next check-in (`digest`), or nothing (the user did it, or it doesn't matter to them). `handled`: the user
// dealt with this card at the screen, so news about it that hasn't been told yet is dropped.
const clip = (s, n = 600) => { s = String(s ?? '').replace(/\s+/g, ' ').trim(); return s.length > n ? `${s.slice(0, n)}…` : s; };
const who = (e) => `${e.agentName ?? e.agent ?? 'an agent'} (${e.agent ?? '?'})`;
const on = (e) => `card ${e.card} "${e.title || 'untitled'}"`;

export function classify(e) {
  switch (e.type) {
    case 'card-new': {
      if (e.by === 'user') return { handled: e.card };
      const level = e.status === 'needs-you' ? 'urgent' : 'digest';
      return { level, card: e.card, line: `${who(e)} made a new ${on(e)}${e.needs ? `, needs you: ${clip(e.needs, 300)}` : ''}${e.body ? `. Body: ${clip(e.body)}` : ''}` };
    }
    case 'message': {
      if (e.by === 'user') return { handled: e.card };
      const level = e.status === 'needs-you' ? 'urgent' : 'digest';
      const where = { 'needs-you': 'needs you', working: 'still working', done: 'done', 'waiting-on-agent': 'has more of your messages to answer' }[e.status] ?? 'replied';
      return { level, card: e.card, line: `${who(e)} on ${on(e)} [${e.msg}], ${where}: ${clip(e.text)}` };
    }
    case 'card-changed': {
      const c = e.changes ?? {};
      if ('priority' in c || ('pendingEdit' in c && c.pendingEdit === null)) return { handled: e.card }; // the user set it, or took the update
      if (c.needs) return { level: 'urgent', card: e.card, line: `${who(e)} on ${on(e)} needs you: ${clip(c.needs, 300)}` };
      if (c.pendingEdit) return { level: 'digest', card: e.card, line: `${who(e)} proposed an update to ${on(e)}${c.pendingEdit.title ? `, retitled "${c.pendingEdit.title}"` : ''}` };
      return {};
    }
    case 'dismissed': case 'deleted': return { handled: e.card };
    case 'revived': return { level: 'digest', card: e.card, line: `${on(e)} (${who(e)}) is back from the dismissed cards` };
    case 'agent-status':
      if (e.status === 'asking') return { level: 'urgent', agent: e.agent, line: `${e.name} (${e.agent}) is waiting on a prompt in its terminal: ${e.asking?.tool ?? 'a tool'}${e.asking?.summary ? `, ${clip(e.asking.summary, 200)}` : ''}. Only the user can answer it, at that terminal` };
      if (e.was === 'asking') return { done: e.agent };
      if (e.status === 'disconnected') return { level: 'digest', agent: e.agent, gone: true, line: `${e.name} (${e.agent}) disconnected: it isn't listening to the board` };
      if (e.status === 'unresponsive') return { level: 'digest', agent: e.agent, line: `${e.name} (${e.agent}) hasn't picked up the user's last message for two minutes` };
      return {};
    default: return {};
  }
}

// The board as Decker first finds it (no place in the feed yet): what the user would want to hear about,
// as news. Cards that need them, then cards the agent spoke last on (done, or a reply the user hasn't answered).
export function fromBoard(state) {
  const out = [];
  for (const c of state.cards) {
    if (c.snooze) continue;
    const e = { card: c.id, title: c.title, agent: c.agent, agentName: state.agents[c.agent]?.name };
    const last = c.thread.at(-1);
    if (c.needs) out.push({ level: 'urgent', card: c.id, line: `${who(e)} on ${on(e)} needs you: ${clip(c.needs, 300)} (on the board when you started)` });
    else if (!c.waiting && (last?.role === 'agent' || (!last && c.body))) out.push({ level: 'digest', card: c.id, line: `${who(e)} on ${on(e)}${c.dismissProposal ? ', done' : ''}: ${clip(last?.text ?? c.body)} (on the board when you started)` });
  }
  return out;
}
