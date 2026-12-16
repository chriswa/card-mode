// Decker's pure parts: speakable text, speech parts, what was heard, reply parsing and checking, news.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spoken, speechParts, joined, heardOf } from '../speech.mjs';
import { parseReply, check, unbacked, optionMenu, snoozeUntil } from '../decker.mjs';
import { renderTurn } from '../prompt.mjs';
import { classify, fromBoard, stances, syncQueue } from '../news.mjs';

test('spoken: markdown becomes plain sentences', () => {
  assert.equal(spoken('# Title\n- **bold** item\n- see [the docs](https://x.y) and `code`'), 'Title. bold item. see the docs and code');
  assert.equal(spoken('Before\n```js\nlet x = 1\n```\nAfter'), 'Before. There is some code on the card. After');
  assert.equal(spoken('Look\n| a | b |\n|---|---|\n| 1 | 2 |\nDone.'), 'Look. There is a table on the card. Done.');
  assert.equal(spoken('Go to https://example.com/x now'), 'Go to a link now');
  assert.equal(spoken('snake_case_name stays'), 'snake_case_name stays');
});

test('speechParts: an agent part opens with "<Name> says:" when the speaker changes', () => {
  const parts = speechParts([{ from: 'decker', text: 'On the sidebar.' }, { from: 'juniper', text: 'Done.', card: 'c1' }, { from: 'juniper', text: 'More.' }], { juniper: 'Juniper' });
  assert.deepEqual(parts.map((p) => p.text), ['On the sidebar.', 'Juniper says: Done.', 'More.']);
  assert.equal(parts[1].card, 'c1');
  assert.equal(speechParts([{ from: 'decker', text: '  ' }], {}).length, 0);
});

test('heardOf: cut at an offset, the word in progress marked', () => {
  const parts = [{ text: 'Hello there.' }, { text: 'Juniper here. The tests pass now.' }];
  const all = joined(parts);
  const whole = heardOf(parts, Infinity);
  assert.equal(whole.cut, false); assert.deepEqual(whole.whole, [0, 1]);
  const mid = heardOf(parts, all.indexOf('tests') + 2);
  assert.equal(mid.heard, 'Hello there. Juniper here. The *INTERRUPTED*');
  assert.equal(mid.unheard, 'tests pass now.');
  assert.deepEqual(mid.whole, [0]);
  assert.equal(heardOf(parts, 0).heard, '*INTERRUPTED*');
});

test('parseReply and check', () => {
  assert.ok(parseReply('nope').error);
  assert.ok(parseReply('{"tools": 3}').error);
  const r = parseReply('```json\n{"tools":[{"tool":"reply","card":"c1","text":"hi"}],"say":[{"from":"juniper","text":"x","card":"c2"}]}\n```');
  assert.equal(r.tools.length, 1);
  const ctx = { state: { agents: { juniper: { name: 'Juniper' } }, cards: [{ id: 'c1' }] }, cards: [{ id: 'c1' }] };
  assert.deepEqual(check(r, ctx), ['no card "c2"']);
  assert.equal(check({ tools: [{ tool: 'explode' }], say: [{ from: 'bob', text: 'x' }] }, ctx).length, 2);
  assert.equal(check({ tools: [{ tool: 'set_priority', card: 'c1', priority: 12 }], say: [] }, ctx).length, 1);
});

test('unbacked: a confirmation needs an action this turn', () => {
  assert.deepEqual(unbacked([{ from: 'decker', text: 'Dismissed the last one. Next is Marlow.' }], []), [{ said: 'Dismissed the last one.', needs: 'dismiss' }]);
  assert.deepEqual(unbacked([{ from: 'decker', text: 'Dismissed the last one.' }], [{ tool: 'dismiss', card: 'c1' }]), []);
  assert.deepEqual(unbacked([{ text: 'Told Juniper. Dismissed it.' }], [{ tool: 'reply', card: 'c1', dismiss: true }]), []);
  assert.equal(unbacked([{ text: 'Okay. Told Marlow.' }], [])[0].needs, 'reply, new_topic, ask_agent or summarize');
  assert.deepEqual(unbacked([{ text: 'Welcome back. I told Wren about it, and Juniper\'s card is dismissed. I have not dismissed the other.' }], []), [], 'recaps and denials are not confirmations');
  assert.deepEqual(unbacked([{ from: 'wren', text: 'Dismissed the old plan.' }], []), [], "an agent's own words are its own");
});

test('check: start_agent', () => {
  const ctx = { state: { agents: { juniper: { name: 'Juniper' } }, cards: [], projects: { alpha: { name: 'alpha', dir: '/x/alpha' }, nodir: { name: 'nodir' } } }, cards: [] };
  const bad = (t) => check({ tools: [{ tool: 'start_agent', ...t }], say: [] }, ctx);
  assert.deepEqual(bad({ project: 'alpha' }), []);
  assert.deepEqual(bad({ project: 'alpha', name: 'Rowan', text: 'hi' }), []);
  assert.deepEqual(bad({ dir: '~/code/x' }), []);
  assert.equal(bad({}).length, 1);
  assert.equal(bad({ project: 'alpha', dir: '/y' }).length, 1);
  assert.match(bad({ project: 'nodir' })[0], /no project "nodir".*alpha/);
  assert.equal(bad({ dir: 'relative' }).length, 1);
  assert.match(bad({ project: 'alpha', name: 'juniper' })[0], /already an agent named Juniper/);
  assert.equal(bad({ project: 'alpha', name: '../x' }).length, 1);
});

test('classify: a card is news only when it turns to wait on the user', () => {
  const seen = new Map();
  const msg = (status, extra = {}) => classify({ type: 'message', by: 'agent', card: 'c1', msg: 'm', text: 'Summary', status, ...extra }, seen);
  assert.equal(classify({ type: 'card-new', by: 'agent', card: 'c1', status: 'working' }, seen).level, undefined, 'a new working card: silent');
  assert.equal(msg('working').level, undefined, 'working to working: silent');
  const done = msg('done');
  assert.equal(done.level, 'urgent', 'working to done: urgent news');
  assert.match(done.line, /finished: Summary/);
  assert.equal(msg('done').level, undefined, 'another done message while done: silent');
  assert.equal(classify({ type: 'message', by: 'user', card: 'c1', status: 'waiting-on-agent' }, seen).handled, 'c1', "the user's reply is theirs");
  assert.equal(msg('needs-you').level, 'urgent', 'then a question: urgent');
  assert.equal(msg('needs-you').level, undefined, '…once');
  const fresh = new Map();
  assert.equal(classify({ type: 'message', by: 'agent', card: 'c2', status: 'done', text: 'Did it' }, fresh).level, 'urgent', 'a done message with no working before: news, once');
  assert.equal(classify({ type: 'message', by: 'agent', card: 'c2', status: 'done', text: 'Also' }, fresh).level, undefined);
  assert.equal(classify({ type: 'card-new', by: 'agent', card: 'c3', status: 'needs-you', needs: 'Pick?' }, fresh).level, 'urgent', 'a new card that needs the user');
  assert.equal(classify({ type: 'card-changed', card: 'c4', status: 'working', changes: { working: 'x' } }, fresh).level, undefined);
  assert.equal(classify({ type: 'card-changed', card: 'c4', status: 'working', changes: { ask: 'open' } }, fresh).level, 'urgent', 'an open form is a question');
  assert.equal(classify({ type: 'card-changed', card: 'c4', status: 'working', changes: { pendingEdit: { title: 'T' } } }, fresh).level, undefined, 'proposed updates: silent');
  assert.equal(classify({ type: 'card-changed', card: 'c5', status: 'done', changes: { priority: 3 } }, new Map([['c5', 'done']])).handled, 'c5');
  assert.equal(classify({ type: 'revived', card: 'c1' }, seen).level, undefined, 'revived: silent');
  assert.equal(classify({ type: 'agent-status', agent: 'a', name: 'A', status: 'disconnected', was: 'connected' }, seen).level, undefined, 'disconnected: silent');
  assert.equal(classify({ type: 'agent-status', agent: 'a', name: 'A', status: 'asking', asking: { tool: 'Bash' } }).level, 'urgent');
  assert.equal(classify({ type: 'agent-status', agent: 'a', name: 'A', status: 'connected', was: 'asking' }).done, 'a');
});

test('stances and fromBoard: what was already so', () => {
  const state = { agents: { a: { name: 'A' } }, cards: [
    { id: 'c1', agent: 'a', title: 'Fin', dismissProposal: { reason: 'x' }, thread: [{ role: 'agent', text: 'All done' }] },
    { id: 'c2', agent: 'a', title: 'Q', needs: 'Which?', thread: [] },
    { id: 'c3', agent: 'a', title: 'W', working: 'busy', thread: [{ role: 'agent', text: 'on it' }] }] };
  const seen = stances(state);
  assert.deepEqual([...seen], [['c1', 'done'], ['c2', 'needs-you'], ['c3', 'busy']]);
  assert.equal(classify({ type: 'message', by: 'agent', card: 'c1', status: 'done', text: 'more' }, seen).level, undefined, 'already done at start: silent');
  const news = fromBoard(state);
  assert.deepEqual(news.map((n) => n.card), ['c1', 'c2']);
  assert.match(news[0].line, /finished: All done/);
});

test('classify: snooze, waking and answers', () => {
  const seen = new Map([['c1', 'done']]);
  assert.equal(classify({ type: 'card-changed', card: 'c1', status: 'done', changes: { snooze: '2026-12-16T00:00:00Z' } }, seen).handled, 'c1', 'snoozed: its news waits');
  const woke = classify({ type: 'card-changed', card: 'c1', status: 'done', changes: { snooze: null } }, seen);
  assert.equal(woke.level, 'urgent'); assert.match(woke.line, /back from snooze, finished/);
  assert.equal(classify({ type: 'card-changed', card: 'c2', status: 'working', changes: { snooze: null } }, new Map([['c2', 'busy']])).level, undefined, 'a working card waking: nothing for the user');
  const a = classify({ type: 'decker-message', agent: 'a', agentName: 'A', text: 'More here.' });
  assert.equal(a.level, 'answer'); assert.match(a.line, /A \(a\) answers the user's question: More here\./);
});

test('snoozeUntil and renderTurn', () => {
  const s = snoozeUntil({ for: '15m' });
  assert.ok(s.relative && Math.abs(Date.parse(s.until) - Date.now() - 15 * 60e3) < 5000);
  assert.equal(snoozeUntil({ for: 'soon' }), null);
  assert.equal(snoozeUntil({ until: '2001-01-01 09:00' }), null, 'not in the past');
  assert.equal(snoozeUntil({ until: new Date(Date.now() + 60e3).toISOString() }).relative, false);
  const t = renderTurn({ words: ['hmm'], waiting: true, current: 'c7' });
  assert.match(t, /A NEW CARD IS WAITING \(you are on card c7\)/);
  assert.doesNotMatch(t, /\d+ more/);
});

test('optionMenu: Decker never reads out the user\'s choices unless asked', () => {
  const menu = [{ from: 'decker', text: 'That one looks finished. Dismiss, reply, more details, or skip?' }];
  assert.equal(optionMenu(menu, ['okay']), 'Dismiss, reply, more details, or skip?');
  assert.equal(optionMenu(menu, ['what can I say here?']), null);
  assert.equal(optionMenu(menu, ['how do I deal with this card']), null);
  assert.equal(optionMenu([{ from: 'decker', text: 'Dismiss it?' }], []), null);
  assert.equal(optionMenu([{ from: 'decker', text: 'You can reply or skip it.' }], []), null); // two is not a menu
  assert.equal(optionMenu([{ from: 'juniper', text: 'Dismiss, reply, or skip: your call.' }], []), null); // an agent's own words
});

test('the queue: open cards waiting on the user, by priority; newcomers slot in; skip to the back; answered and snoozed leave', () => {
  const card = (id, priority, x = {}) => ({ id, priority, thread: [], needs: x.working || x.waiting ? undefined : 'Ok?', ...x });
  let cards = [card('c1', 5), card('c2', 4), card('c3', 5), card('c4', 6, { working: 'busy' }), card('c5', 5, { snooze: { until: new Date(Date.now() + 60000).toISOString() } })];
  const st = () => ({ cards, order: cards.map((c) => c.id) });
  const prio = new Map(), skipped = new Set();
  let q = syncQueue([], prio, st(), undefined, skipped);
  assert.deepEqual(q, ['c2', 'c1', 'c3'], 'priority, then reading order; working and snoozed cards are not in it');
  q = [...q.filter((x) => x !== 'c2'), 'c2']; skipped.add('c2'); // skip c2
  assert.deepEqual(syncQueue(q, prio, st(), undefined, skipped), ['c1', 'c3', 'c2'], 'a skipped card stays at the back');
  cards = [...cards, card('c6', 5), card('c7', 3)];
  q = syncQueue(q, prio, st(), undefined, skipped);
  assert.deepEqual(q, ['c7', 'c1', 'c3', 'c6', 'c2'], 'newcomers slot in by priority, after the cards of their own priority, ahead of skipped ones');
  cards = cards.map((c) => c.id === 'c4' ? card('c4', 6) : c.id === 'c1' ? card('c1', 5, { waiting: true }) : c);
  q = syncQueue(q, prio, st(), undefined, skipped);
  assert.deepEqual(q, ['c7', 'c3', 'c6', 'c4', 'c2'], 'a replied card leaves; a card the agent hands over joins by priority');
  cards = cards.map((c) => c.id === 'c1' ? card('c1', 5) : c.id === 'c5' ? card('c5', 5) : c);
  q = syncQueue(q, prio, st(), undefined, skipped);
  assert.deepEqual(q, ['c7', 'c3', 'c6', 'c1', 'c5', 'c4', 'c2'], 'handed back, and woken from snooze: in again by priority');
  cards = cards.map((c) => c.id === 'c4' ? card('c4', 2) : c);
  assert.deepEqual(syncQueue(q, prio, st(), undefined, skipped), ['c4', 'c7', 'c3', 'c6', 'c1', 'c5', 'c2'], "the user's new priority slots it again");
  cards = cards.filter((c) => c.id !== 'c7');
  assert.ok(!syncQueue(q, prio, st(), undefined, skipped).includes('c7'), 'a dismissed card leaves');
});
