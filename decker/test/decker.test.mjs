// Decker's pure parts: speakable text, speech parts, what was heard, reply parsing and checking, news.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spoken, speechParts, joined, heardOf } from '../speech.mjs';
import { modelTrouble, primedCue, cueText, moreText, CUE_END, parseReply, check, unbacked, optionMenu, snoozeUntil, Decker } from '../decker.mjs';
import { renderTurn, clockLine, SYSTEM_PROMPT, reminder, unsaidNote } from '../prompt.mjs';
import { TOOLS, ALIASES, problems, usageLine, shortList, example } from '../tools.mjs';
import { classify, fromBoard, stances, queueOrder, asksUser } from '../news.mjs';
import { nameFromDir, helperLine } from '../project-tools.mjs';
import { askHelper, helpersDir, helperPrompt } from '../helper.mjs';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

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

test('guessed tool names: aliases map to the real tools, unknown ones list the real names', () => {
  const r = parseReply('{"tools":[{"tool":"start_card","agent":"a","text":"x"},{"tool":"reply_to_card","card":"c1","text":"y"},{"name":"list_cards"},{"tool":"new_topic","agent":"a","text":"z"},{"tool":"answer","card":"c1","text":"w"}],"say":[]}');
  assert.deepEqual(r.tools.map((t) => t.tool), ['new_card', 'reply', 'list_cards', 'new_card', 'reply'], 'new_topic is new_card now, kept as an alias');
  const bad = check(parseReply('{"tools":[{"tool":"tell"}],"say":[]}'), { state: { agents: {}, cards: [] }, cards: [] });
  assert.match(bad[0], /new_card with "agent" and "text"/);
  assert.match(bad[0], /\{"tool": "help"\}/);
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
  assert.equal(unbacked([{ text: 'Okay. Told Marlow.' }], [])[0].needs, 'reply, new_card, ask_agent, ask_helper or summarize');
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

test('check: start_agent where an agent already is takes a new card instead, unless the user asked for a new agent', () => {
  // Dec 21, 11:03: "a new card" to look into something in card-mode started a second agent there.
  const state = { agents: { rowan: { name: 'Rowan', project: 'card-mode', status: 'connected' }, iris: { name: 'Iris', project: 'beta', status: 'disconnected' }, juno: { name: 'Juno', project: 'gamma', status: 'asleep' } },
    cards: [], projects: { 'card-mode': { name: 'card-mode', dir: '/x/card-mode' }, beta: { name: 'beta', dir: '/x/beta' }, gamma: { name: 'gamma', dir: '/x/gamma' } } };
  const bad = (t, words) => problems({ tool: 'start_agent', ...t }, { state, cards: [], words });
  const [r] = bad({ project: 'card-mode', text: 'look into it' }, ['make a new card to investigate the feed in card mode']);
  assert.match(r, /^NOTHING WAS DONE: Rowan \(rowan\) is already on the board in card-mode.*new_card with "agent": "rowan"/);
  assert.equal(bad({ dir: '/x/card-mode/' }, ['look into it']).length, 1, 'by its folder too');
  assert.equal(bad({ project: 'gamma' }, ['work on gamma']).length, 1, 'asleep counts: it wakes');
  assert.deepEqual(bad({ project: 'beta' }, ['work on beta']), [], 'a disconnected agent cannot take a card');
  for (const w of ['start another agent in card mode', 'spin up a fresh agent there', 'I want a second agent on card-mode', 'start an agent in card-mode'])
    assert.deepEqual(bad({ project: 'card-mode' }, [w]), [], w);
  // The driver: the last turn's words count when Decker asked back (which project?).
  const d = mkDecker();
  d.prevTurn = { words: 'start a new agent', askedBack: true, at: Date.now() };
  assert.deepEqual(problems({ tool: 'start_agent', project: 'card-mode' }, { state, cards: [], newAgentAsked: () => d.newAgentAsked(['card mode']) }), []);
  d.prevTurn.askedBack = false;
  assert.equal(problems({ tool: 'start_agent', project: 'card-mode' }, { state, cards: [], newAgentAsked: () => d.newAgentAsked(['card mode']) }).length, 1);
});

test('resync: after a feed reset, a card that turned to the user meanwhile is queued as news; nothing known or queued twice', async () => {
  // Dec 21, 2:33 pm: Rowan's needs-you landed during a board and Decker restart, and nothing told it.
  const d = mkDecker();
  d.kick = () => {};
  const cards = [qcard('c1'), qcard('c2'), qcard('c3', 5, { working: 'building' }), qcard('c4'), qcard('c5', 5, { dismissProposal: 'Done', needs: undefined })];
  const state = qstate(cards);
  d.seen = new Map([['c1', 'busy'], ['c2', 'needs-you'], ['c3', 'busy'], ['c4', 'busy'], ['c5', 'busy']]);
  d.news.push({ level: 'urgent', card: 'c4', line: 'already queued', at: 0, seq: ++d.seq });
  assert.deepEqual(d.resync(state), ['c1', 'c5'], 'c1 turned (needs you), c5 turned (finished); c2 was known, c3 is busy, c4 already queued');
  assert.equal(d.news.filter((n) => n.card === 'c4').length, 1);
  assert.match(d.news.find((n) => n.card === 'c1').line, /card c1 .*needs you: Ok\?/);
  assert.equal(d.seen.get('c1'), 'needs-you', 'stances taken from the board');
  assert.deepEqual(d.resync(state), [], 'again: nothing new');
  // Through the feed: a reset fetches the board and resyncs; the model is told.
  const e = mkDecker(); e.kick = () => {};
  e.board = { get: async () => qstate([qcard('c9')]) };
  e.seen = new Map([['c9', 'busy']]);
  e.feed([{ type: 'reset' }]);
  await new Promise((r) => setTimeout(r, 0));
  assert.ok(e.news.some((n) => n.card === 'c9'));
  assert.ok(e.notes.some((n) => n.startsWith('THE BOARD RESTARTED')));
  // A restore that saved the same card's news does not queue it twice.
  e.apply({ news: [{ level: 'urgent', card: 'c9', line: 'saved' }, { level: 'urgent', card: 'c8', line: 'other' }] });
  assert.equal(e.news.filter((n) => n.card === 'c9').length, 1);
  assert.ok(e.news.some((n) => n.card === 'c8'));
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

const qcard = (id, priority = 5, x = {}) => ({ id, priority, title: id, agent: 'a', thread: [], needs: x.working || x.waiting ? undefined : 'Ok?', ...x });
const qstate = (cards) => ({ cards, order: cards.map((c) => c.id), agents: { a: { name: 'A' } } });

test('queueOrder: by priority then reading order; skipped cards behind, by priority then oldest skip; working, answered and snoozed out', () => {
  const later = new Date(Date.now() + 60000).toISOString();
  const cards = [qcard('c1'), qcard('c2', 4), qcard('c3'), qcard('c4', 6, { working: 'x' }), qcard('c5', 5, { snooze: { until: later } }), qcard('c6', 5, { waiting: true })];
  assert.deepEqual(queueOrder(qstate(cards)), ['c2', 'c1', 'c3']);
  assert.deepEqual(queueOrder(qstate(cards), new Map([['c2', 1]])), ['c1', 'c3', 'c2'], 'a skipped card behind every other');
  const more = [...cards, qcard('c7', 7), qcard('c8', 3)];
  assert.deepEqual(queueOrder(qstate(more), new Map([['c2', 1]])), ['c8', 'c1', 'c3', 'c7', 'c2'], 'new cards, even low priority ones, ahead of skipped ones');
  assert.deepEqual(queueOrder(qstate(cards), new Map([['c3', 1], ['c1', 2]])), ['c2', 'c3', 'c1'], 'skipped: oldest skip first');
});

// Decker's own queue rules, on a stub (no board, no model: busy, so nothing runs a turn).
const mkDecker = (files = { log() {} }, o = {}) => { const d = new Decker({ board: {}, speaker: {}, model: {}, files, settleMs: 0, ...o }); d.busy = true; return d; };
const take = (d, state, o = { next: true }) => { const r = d.release(state, o); const id = r.lines[0]?.match(/card (c\d+)/)?.[1]; if (id) d.heardCard(id); return { id, notes: r.notes }; };

test('the queue as Decker walks it: "next" is a skip; one rule after a dismiss; skipped-only rotation; a priority change keeps the skip', () => {
  const base = [qcard('c1'), qcard('c2'), qcard('c3')];
  const a = mkDecker(); take(a, qstate(base));
  assert.equal(take(a, qstate(base), { next: true, skipCurrent: true }).id, 'c2', '"next" on c1 takes c2');
  assert.ok(a.skipped.has('c1'), '…and skips c1');
  const b = mkDecker(); take(b, qstate(base)); b.current = null; // c1 dismissed: the action clears the current card
  assert.equal(take(b, qstate(base.slice(1))).id, 'c2', 'moving on after a dismiss: the same rule, the same card');
  // Only skipped cards left: oldest skip first, and skipping again goes behind.
  const r = mkDecker();
  const seen = [take(r, qstate(base)).id];
  for (let i = 0; i < 4; i++) seen.push(take(r, qstate(base), { next: true, skipCurrent: true }).id);
  assert.deepEqual(seen, ['c1', 'c2', 'c3', 'c1', 'c2'], 'a full round of skips, then the oldest skip comes back');
  // A priority change on a skipped card reorders it among skipped cards only.
  const p = mkDecker(); p.skip('c1'); p.skipped.set('c1', 1); p.skip('c2'); p.skipped.set('c2', 2);
  const raised = [qcard('c1'), qcard('c2', 2), qcard('c3')];
  assert.deepEqual(queueOrder(qstate(raised), p.skipped), ['c3', 'c2', 'c1'], 'c2 raised to P2: first among the skipped, still behind c3');
  p.release(qstate(raised));
  assert.ok(p.skipped.has('c2'), '…and still skipped');
});

test('a new event clears a skip; a skip lasts while the card waits and survives a restart', () => {
  let saved;
  const files = { log() {}, queue: () => saved, saveQueue: (q) => { saved = JSON.parse(JSON.stringify(q)); } };
  const d = mkDecker(files);
  d.skip('c1'); d.skip('c2');
  assert.deepEqual(new Decker({ board: {}, speaker: {}, model: {}, files }).skipped.size, 2, 'a restarted Decker remembers the skips');
  d.feed([{ type: 'message', by: 'agent', card: 'c1', msg: 'm1', text: 'One more thing', status: 'needs-you' }]);
  assert.ok(!d.skipped.has('c1') && d.skipped.has('c2'), 'its agent wrote again: c1 is skipped no more');
  d.release(qstate([qcard('c1'), qcard('c2', 5, { waiting: true })]));
  assert.ok(!d.skipped.has('c2'), 'answered (no longer waiting on the user): the skip is gone, so it comes back new');
  assert.deepEqual(saved.skipped, [], '…and saved');
});

test('jumping to a card by name, then back: the card left waits on the stack; it is dropped after a long silence', () => {
  const cards = [qcard('c1'), qcard('c2'), qcard('c3'), qcard('c4', 3)];
  const d = mkDecker();
  take(d, qstate(cards)); // c4, the top priority
  d.heardCard('c2'); // the user asked for c2 by name
  assert.deepEqual(d.stack, ['c4'], 'c4 is put by, not skipped');
  assert.ok(!d.skipped.has('c4'));
  d.current = null; // c2 moved forward (dismissed)
  const back = take(d, qstate(cards.filter((c) => c.id !== 'c2')));
  assert.equal(back.id, 'c4', 'after it moves forward, back to the card they left');
  const e = mkDecker({ log() {}, record() {} }, { stackMs: 50 });
  take(e, qstate(cards)); e.heardCard('c2');
  e.lastTalk = Date.now() - 100;
  e.hear('dismiss it');
  assert.deepEqual(e.stack, [], 'after a long silence the stack is dropped');
});

test('the clock: every turn can open with the time, read aloud as "Friday, December 18, 3:45 pm, Vancouver time"', () => {
  assert.match(clockLine(), /^[A-Z][a-z]+day, [A-Z][a-z]+ \d{1,2}, \d{1,2}:\d\d [ap]m, .+ time$/);
  assert.ok(renderTurn({ words: ['hi'], now: 'X' }).startsWith('Now: X.'));
  assert.equal(parseReply('{"tools":[{"tool":"get_time"}],"say":[]}').tools[0].tool, 'current_time');
});

test('ask_helper and add_project: checked before anything is done', () => {
  const ctx = { state: { agents: {}, cards: [], projects: { alpha: { name: 'alpha', dir: '/x/alpha' } } }, cards: [] };
  const bad = (t) => check(parseReply(JSON.stringify({ tools: [t], say: [] })), ctx);
  assert.deepEqual(bad({ tool: 'ask_helper', question: 'where is laser printer?' }), []);
  assert.deepEqual(bad({ tool: 'ask_helper' }), ['ask_helper needs "question"']);
  assert.deepEqual(bad({ tool: 'ask_helper', question: '  ' }), ['ask_helper needs "question"']);
  assert.deepEqual(bad({ tool: 'add_project', dir: '/Users/x/research/laser-printer' }), []);
  assert.deepEqual(bad({ tool: 'add_project', dir: '~/code/y', name: 'Why Not', icon: 'a printer' }), []);
  assert.match(bad({ tool: 'add_project' })[0], /needs "dir", a full path/);
  assert.match(bad({ tool: 'add_project', dir: 'research/x' })[0], /full path/);
  assert.match(bad({ tool: 'add_project', dir: '/x/y', name: '../evil' })[0], /letters, digits/);
  assert.match(bad({ tool: 'add_project', dir: '/x/y', name: 'alpha' })[0], /already a project called alpha/);
  assert.match(bad({ tool: 'add_project', dir: '/x/y', icon: 3 })[0], /"icon" must be text/);
  assert.deepEqual(unbacked([{ text: 'Asked the helper.' }], [{ tool: 'ask_helper', question: 'q' }]), []);
});

test('project tools: names from folders, the helper\'s answers as Decker hears them, its prompt and folder', () => {
  assert.equal(nameFromDir('/Users/x/research/laser-printer'), 'laser-printer');
  assert.equal(nameFromDir('/Users/x/My App (old)!'), 'My App -old');
  assert.match(helperLine('where is it?', { text: '/a/b' }), /^THE HELPER ANSWERS your question "where is it\?": \/a\/b$/);
  assert.match(helperLine('q', { error: 'timed out', timedOut: true }), /^THE HELPER TIMED OUT/);
  assert.match(helperLine('q', { error: 'boom' }), /^THE HELPER FAILED on your question "q": boom/);
  const p = helperPrompt('Where is laser printer?', 'Friday, December 18, 3:45 pm, Vancouver time');
  assert.ok(p.includes('It is now Friday, December 18, 3:45 pm, Vancouver time') && p.includes('never change anything') && p.endsWith('Where is laser printer?'));
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'decker-helpers-'));
  assert.equal(helpersDir(path.join(tmp, 'a/b')), path.join(tmp, 'a/b'));
  assert.ok(fs.statSync(path.join(tmp, 'a/b')).isDirectory(), 'made if missing');
  assert.equal(helpersDir('~/x-y-z-not-made').startsWith(os.homedir()), true);
  fs.rmSync(path.join(os.homedir(), 'x-y-z-not-made'), { recursive: true, force: true });
});

test('askHelper: the stand-in runs in the helpers folder with the prompt; out of time, it is killed', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'decker-helper-'));
  const stub = path.join(tmp, 'stub');
  fs.writeFileSync(stub, `#!/bin/sh\ncase "$1" in *slow*) sleep 5;; esac\necho "in $(pwd -P): $(printf %s "$1" | tail -c 8)"\n`, { mode: 0o755 });
  const r = await askHelper('find it?', { dir: tmp, now: 'now', cmd: stub });
  assert.equal(r.text, `in ${fs.realpathSync(tmp)}: find it?`);
  const t = Date.now();
  const slow = await askHelper('be slow', { dir: tmp, now: 'now', cmd: stub, ms: 300 });
  assert.deepEqual(slow, { error: 'timed out', timedOut: true });
  assert.ok(Date.now() - t < 3000);
});

test('the helper\'s answer is news for Decker alone, told as soon as the user is not talking', () => {
  const d = mkDecker();
  d.helperAnswered('where is x?', { text: '/a/x' });
  d.helperAnswered('where is y?', { error: 'timed out', timedOut: true });
  assert.deepEqual(d.news.map((n) => [n.level, n.agent]), [['answer', 'helper:1'], ['answer', 'helper:2']]);
  assert.match(d.news[1].line, /TIMED OUT on your question "where is y\?"/);
});

// ---------- the tool registry (A) ----------
test('registry: every tool has its kind, fields, help and short line; the instructions and the reminder list every one', () => {
  for (const [k, t] of Object.entries(TOOLS)) {
    assert.ok(t.kind === 'lookup' || t.kind === 'action', `${k}: kind`);
    assert.equal(typeof t.fields, 'object', `${k}: fields`);
    assert.ok(typeof t.help === 'string' && t.help.length > 10, `${k}: help`);
    assert.ok(typeof t.short === 'string' && t.short.length > 5, `${k}: short`);
    assert.equal(typeof t.run, 'function', `${k}: run`);
    for (const [f, spec] of Object.entries(t.fields)) assert.ok(spec.type && spec.example !== undefined, `${k}.${f}: type and example`);
    assert.ok(SYSTEM_PROMPT.includes(example(k)), `the instructions list ${k}`);
    assert.ok(shortList().includes(`- ${k}`), `the reminder lists ${k}`);
  }
  for (const a of ['start_card', 'new_topic', 'reply_to_card', 'answer', 'time', 'get_time', 'clock', 'now']) assert.ok(TOOLS[ALIASES[a]], `alias ${a}`);
  assert.ok(TOOLS.new_card && !TOOLS.new_topic, 'new_topic is new_card');
});

test('registry: one tool checked at a time; missing fields name the field; usage lists required and optional', () => {
  const ctx = { state: { agents: { wren: { name: 'Wren' } }, cards: [{ id: 'c1' }] }, cards: [{ id: 'c1' }, { id: 'c9', dismissed: true }] };
  assert.deepEqual(problems({ tool: 'reply', card: 'c1', text: 'hi' }, ctx), []);
  assert.deepEqual(problems({ tool: 'reply', card: 'c9', text: 'hi' }, ctx), [], 'a dismissed card can be replied to (it comes back)');
  assert.deepEqual(problems({ tool: 'reply', card: 'c1' }, ctx), ['reply needs "text"']);
  assert.match(problems({ tool: 'reply', card: 'c2', text: 'x' }, ctx)[0], /no card "c2" \(open cards: c1\)/);
  assert.deepEqual(problems({ tool: 'new_card', agent: 'nobody', text: 'x' }, ctx), ['no agent "nobody" (agents: wren)']);
  assert.deepEqual(problems({ tool: 'reply', card: 'c1', text: 'x', dismiss: 'yes' }, ctx), ['reply "dismiss" must be true or false']);
  assert.match(usageLine('reply'), /^- \{"tool": "reply", "card": "<id>", "text": "\.\.\.", "dismiss": false\} \(required: card, text; optional: dismiss\) replies on a card/);
  assert.match(usageLine('list_agents'), /^- \{"tool": "list_agents"\} every agent/);
});

test('help: every tool with its fields', async () => {
  const out = await TOOLS.help.run({}, {}, {});
  for (const k of Object.keys(TOOLS)) assert.ok(out.includes(`{"tool": "${k}"`), k);
  assert.match(out, /\(required: card, text; optional: dismiss\)/);
});

// ---------- dismissing is the user's call (B2) ----------
test('the dismiss guard: only when the user asked this turn, or said yes to "Dismiss it?" on that card', () => {
  const ctx = (d, words) => ({ state: { agents: {}, cards: [{ id: 'c1' }, { id: 'c2' }] }, cards: [{ id: 'c1' }, { id: 'c2' }], dismissAllowed: (card) => d.dismissAllowed(card, words) });
  const d = mkDecker();
  assert.match(problems({ tool: 'dismiss', card: 'c1' }, ctx(d, ['okay thanks']))[0], /^NOTHING WAS DONE: the user did not ask to dismiss c1\. Ask "Dismiss it\?"/);
  assert.deepEqual(problems({ tool: 'dismiss', card: 'c1' }, ctx(d, ['yeah get rid of that one'])), []);
  assert.deepEqual(problems({ tool: 'dismiss', card: 'c1' }, ctx(d, ['clear it'])), []);
  assert.equal(problems({ tool: 'reply', card: 'c1', text: 'thanks', dismiss: true }, ctx(d, ['tell him thanks'])).length, 1, 'a reply with dismiss: true too');
  assert.deepEqual(problems({ tool: 'reply', card: 'c1', text: 'thanks' }, ctx(d, ['tell him thanks'])), [], '…but not a plain reply');
  assert.equal(problems({ tool: 'dismiss', card: 'c1' }, ctx(d, ['yes'])).length, 1, 'yes to nothing');
  d.offeredDismiss = { card: 'c1', at: Date.now() };
  assert.deepEqual(problems({ tool: 'dismiss', card: 'c1' }, ctx(d, ['yes please'])), [], 'yes, right after "Dismiss it?" on c1');
  assert.equal(problems({ tool: 'dismiss', card: 'c2' }, ctx(d, ['yes please'])).length, 1, '…not another card');
  const e = mkDecker();
  e.prevTurn = { words: 'dismiss the one from wren', askedBack: true, dropped: false, at: Date.now() };
  assert.deepEqual(problems({ tool: 'dismiss', card: 'c2' }, ctx(e, ['the second one'])), [], 'asked last turn, Decker asked which: the answer dismisses');
});

test('Decker remembers "Dismiss it?" and any open question from what the user heard', async () => {
  const d = mkDecker({ log() {}, record() {} }, { speaker: { speak: () => ({ done: Promise.resolve({ completed: true }), cancel() {} }) }, board: { post: async () => ({}) } });
  await d.say([{ from: 'wren', text: 'All done with the sidebar.', card: 'c1' }, { from: 'decker', text: 'Dismiss it?' }], { names: { wren: 'Wren' } }, 0);
  assert.deepEqual([d.offeredDismiss?.card, d.openQuestion?.text], ['c1', 'Dismiss it?']);
  await d.say([{ from: 'decker', text: 'Told Wren.' }], { names: {} }, 0);
  assert.equal(d.offeredDismiss, null); assert.equal(d.openQuestion, null);
});

// ---------- lapses: the unsaid part sticks (B1), missed words (C1), the floor (C4) ----------
const cutSpeaker = (offset) => ({ speak: () => ({ done: Promise.resolve({ completed: false, offset }), cancel() {} }) });
test('cut off: what they never heard is kept, merged with an earlier cut, cleared by "stop"', async () => {
  const files = { log() {}, record() {} };
  const d = mkDecker(files, { speaker: cutSpeaker(10), board: { post: async () => ({}) } });
  await d.say([{ from: 'decker', text: 'First part. The important bit about the deploy.' }], { names: {} }, 0);
  assert.match(d.unheard.text, /The important bit about the deploy\./);
  assert.ok(d.notes.some((n) => n.startsWith('THE USER CUT YOU OFF')));
  await d.say([{ from: 'decker', text: 'Answering you. And something else entirely.' }], { names: {} }, 0);
  assert.match(d.unheard.text, /deploy\..*… .*something else/, 'the first remainder survives the second cut');
  const nothing = mkDecker(files, { speaker: cutSpeaker(0), board: { post: async () => ({}) } });
  await nothing.say([{ from: 'decker', text: 'All of it.' }], { names: {} }, 0);
  assert.ok(nothing.unheard.nothing);
  assert.match(unsaidNote(nothing.unheard), /they heard none of your last reply: "All of it\."/);
  assert.match(unsaidNote(d.unheard), /^STILL UNSAID \(they never heard it\): .*Answer what they just said; then, if they stayed on the same thing, bring back what mattered from it in a sentence, unless their words made it moot\.$/);
  d.hear('stop');
  await d.speaking; await new Promise((r) => setTimeout(r, 0));
  assert.equal(d.unheard, null, '"stop": not brought back');
});

// A whole Decker on a fake board and model: each turn's prompt kept, each reply scripted, each speech cut at its offset
// (Infinity: heard through). Turns run by hand (kick is off).
const scripted = (cards, replies, offsets) => {
  const prompts = [], spoken = [];
  const state = { cards, order: cards.map((c) => c.id), dismissed: [], agents: { wren: { name: 'Wren' }, central: { name: 'Central' }, iris: { name: 'Iris' } } };
  const board = { get: async (u) => (u === '/api/agent/cards' ? state.cards : state),
    post: async (u) => { const m = u.match(/^\/api\/user\/reply\/(\w+)/); if (m) Object.assign(state.cards.find((c) => c.id === m[1]), { needs: undefined, working: true }); return {}; } };
  const model = { ask: async ({ prompt }) => { prompts.push(prompt); return { result: JSON.stringify(replies.shift()), session_id: 's1' }; } };
  const speaker = { speak: (parts) => { spoken.push(parts.map((p) => p.text).join(' ')); const offset = offsets.shift() ?? Infinity; return { done: Promise.resolve(offset === Infinity ? { completed: true } : { completed: false, offset }), cancel() {} }; } };
  const files = { log() {}, record() {}, session: () => ({ sessionId: 's1', promptHash: 'x' }), conversation: () => [], saveSession() {} };
  const d = new Decker({ board, speaker, model, files, settleMs: 0, quietMs: 5000 });
  d.kick = () => {};
  return { d, prompts, spoken, state };
};

test('cut off before a word of a new card, then asked about another: the repeat never brings that card in; it waits, and comes back first', async () => {
  // Dec 21, 2:01 pm: Wren's c3469 news, cut at once; the user asks about Central's c3410.
  const cards = [qcard('c3469', 5, { agent: 'wren', title: 'Decker missing from Voice Operator' }), qcard('c3410', 2, { agent: 'central', title: 'Money database' }), qcard('c1956', 1, { agent: 'iris', title: 'Review' })];
  const { d, prompts, spoken } = scripted(cards, [
    { tools: [], say: [{ from: 'decker', text: 'On Decker missing from Voice Operator.', card: 'c3469' }, { from: 'wren', text: 'Unmuted.', card: 'c3469' }] },
    { tools: [], say: [{ from: 'decker', text: 'In plain terms: the money jobs cannot reach their database. Central needs your yes or no.', card: 'c3410' }] },
    { tools: [{ tool: 'reply', card: 'c3410', text: 'Yes, approved.' }], say: [{ from: 'decker', text: 'Told Central yes.' }] },
    { tools: [], say: [{ from: 'wren', text: 'Unmuted.', card: 'c3469' }] },
  ], [0]);
  // Its retries already used up: the cut-off turn alone would lose it.
  d.news.push({ level: 'urgent', card: 'c3469', line: 'Wren (wren) marked card c3469 "Decker missing from Voice Operator" finished: Unmuted', at: 0, seq: ++d.seq, tries: 2 });
  await d.runTurn({ release: 'idle' });
  assert.equal(d.current, null, 'nothing of c3469 heard: not the card being talked about');
  assert.ok(!d.news.some((n) => n.card === 'c3469'), '(the turn itself gave up on its news)');
  d.words.push('explain the production money database issue');
  await d.runTurn();
  const p = prompts[1];
  assert.match(p, /THE USER CUT YOU OFF\. They heard: "\*INTERRUPTED\*"\. What they did not hear was about another card: it waits its turn, so leave it\./);
  assert.doesNotMatch(p, /Unmuted|bring back/, "c3469's text is not there to be said");
  assert.match(p, /A NEW CARD IS WAITING/);
  assert.doesNotMatch(spoken[1], /Watching cards/, 'answering what they asked after the cut: holding, not watching');
  assert.equal(d.current, 'c3410');
  assert.equal(d.unheard, null);
  assert.ok(d.news.some((n) => n.card === 'c3469'), "c3469's news is queued again");
  assert.equal(d.state().state, 'on-card');
  d.words.push('yes, approved');
  await d.runTurn();
  assert.equal(d.advance, true, 'c3410 moved forward: on to the next');
  await d.runTurn({ release: 'next' });
  assert.match(prompts[3], /EVENTS:\n- Wren \(wren\) marked card c3469/, 'the interrupted card comes back first, ahead of a higher-priority one');
  assert.doesNotMatch(prompts[3], /c1956/);
});

test('cut off, then the user asks about something else with no card in hand: holding until it settles, not watching', async () => {
  const { d, prompts, spoken } = scripted([qcard('c7', 5, { agent: 'wren' })], [
    { tools: [], say: [{ from: 'wren', text: 'The build is green.', card: 'c7' }] },
    { tools: [], say: [{ from: 'decker', text: 'It is three in the afternoon.' }] },
  ], [0]);
  d.news.push({ level: 'urgent', card: 'c7', line: 'Wren (wren) marked card c7 finished', at: 0, seq: ++d.seq });
  await d.runTurn({ release: 'idle' });
  d.words.push('what time is it');
  await d.runTurn();
  assert.doesNotMatch(prompts[1], /green/);
  assert.doesNotMatch(spoken[1], /Watching cards/);
  assert.equal(d.current, null);
  const now = Date.now();
  assert.equal(d.state(now).state, 'on-card', 'holding: what they asked is the subject');
  assert.match(d.state(now).detail, /held until what you asked about is settled; it knows a new card waits/);
  assert.equal(d.state(now + 6000).state, 'idle', '…until a quiet spell settles it');
});

test('cut off on the card in hand, or asked "what?": what they missed is brought back', async () => {
  const { d, prompts } = scripted([qcard('c1', 5, { agent: 'wren' })], [
    { tools: [], say: [{ from: 'wren', text: 'The tests pass. The deploy needs your yes.', card: 'c1' }] },
    { tools: [], say: [{ from: 'decker', text: 'Yes, all of them.' }] },
  ], [10]);
  d.board_ = { cards: [qcard('c1', 5, { agent: 'wren' })] };
  d.heardCard('c1');
  d.turnNews = [];
  await d.say([{ from: 'wren', text: 'The tests pass. The deploy needs your yes.', card: 'c1' }], { names: { wren: 'Wren' } }, 0);
  d.words.push('all of them?');
  await d.runTurn();
  assert.match(prompts[0], /They did not hear: ".*deploy needs your yes\."\. Answer what they just said; then, if they stayed on the same thing or only asked what you said, bring back/);
  const other = scripted([qcard('c3469', 5, { agent: 'wren' })], [
    { tools: [], say: [{ from: 'wren', text: 'Unmuted.', card: 'c3469' }] }, { tools: [], say: [{ from: 'wren', text: 'Unmuted.', card: 'c3469' }] }], [0]);
  other.d.news.push({ level: 'urgent', card: 'c3469', line: 'c3469 finished', at: 0, seq: ++other.d.seq });
  await other.d.runTurn({ release: 'idle' });
  other.d.words.push('what?');
  await other.d.runTurn();
  assert.match(other.prompts[1], /They did not hear: "Wren says: Unmuted\."\. Answer what they just said; then, if they stayed on the same thing or only asked what you said, bring back/, '"what?": they only asked what it said');
});

test('missed words: "(unheard)" recorded; Decker says it did not catch that, repeating its open question', async () => {
  const said = [], recorded = [];
  const d = mkDecker({ log() {}, record: (r, t) => recorded.push([r, t]) }, { speaker: { speak: (parts) => { said.push(parts.map((p) => p.text).join(' ')); return { done: Promise.resolve({ completed: true }), cancel() {} }; } }, board: { post: async () => ({}) } });
  d.busy = false;
  d.openQuestion = { text: 'Dismiss it?', at: Date.now() };
  d.missed();
  await new Promise((r) => setTimeout(r, 10));
  assert.deepEqual(said, ["Sorry, I didn't catch that. Dismiss it?"]);
  assert.deepEqual(recorded[0], ['user', '(unheard)']);
});

test('an open question holds the floor: news waits until the user answers or quietMs×3', () => {
  const d = mkDecker({ log() {} }, { quietMs: 1000 });
  d.busy = false;
  let ran = 0; d.runTurn = () => { ran++; };
  d.news.push({ level: 'answer', agent: 'a', line: 'x', at: 0, seq: 1 });
  d.openQuestion = { text: 'Which one?', at: Date.now() };
  d.kick();
  assert.equal(ran, 0, 'held');
  d.openQuestion.at = Date.now() - 3500;
  d.kick();
  assert.equal(ran, 1, 'unanswered for quietMs×3: let through');
  clearTimeout(d.timer);
});

// ---------- the user's own changes on the board (D2), read_card says dismissed (D3) ----------
test('board changes the user made ride along; Decker\'s own are not theirs', async () => {
  const d = mkDecker();
  d.feed([{ type: 'dismissed', card: 'c5', title: 'Old plan' }, { type: 'message', by: 'user', card: 'c6', title: 'Tool list', msg: 'm1', text: 'yes' },
    { type: 'card-changed', card: 'c7', title: 'T', changes: { priority: 2 }, status: null }, { type: 'card-new', by: 'user', card: 'c8', title: '', agent: 'wren', agentName: 'Wren' },
    { type: 'card-changed', card: 'c9', title: 'S', changes: { snooze: '2030-01-01T00:00:00Z' } }, { type: 'message', by: 'agent', card: 'c6', msg: 'm2', text: 'ok', status: 'working' }]);
  assert.deepEqual(d.boardChanges, ['dismissed c5 "Old plan"', 'replied on c6 "Tool list"', 'set c7 "T" to P2', 'started c8 with Wren', 'snoozed c9 "S"']);
  d.boardChanges = [];
  d.ownActs.set('c5', Date.now());
  d.feed([{ type: 'dismissed', card: 'c5', title: 'Old plan' }]);
  assert.deepEqual(d.boardChanges, [], 'Decker dismissed it itself');
  d.current = 'c10'; d.feed([{ type: 'dismissed', card: 'c10' }]);
  assert.equal(d.current, null, 'the card being talked about, dismissed on the board: settled');
  assert.match(renderTurn({ words: ['hi'], board: ['dismissed c5 "Old plan"'] }), /Since then, the user on the board: dismissed c5 "Old plan"\./);
});

test('read_card says dismissed; list_cards lists dismissed ones when asked', () => {
  const c = { id: 'c3', agent: 'a', title: 'Gone', body: 'b', thread: [], history: [], priority: 5, dismissed: true, dismissedAt: '2026-12-18T20:00:00Z' };
  const d = mkDecker(); d.focusCard = () => {};
  const out = TOOLS.read_card.run({ card: 'c3' }, d, { state: { agents: { a: { name: 'A' } }, cards: [] }, cards: [c] });
  assert.match(out, /DISMISSED/); assert.match(out, /This card is dismissed/);
  const list = TOOLS.list_cards.run({ dismissed: true }, d, { state: { agents: { a: { name: 'A' } }, cards: [], order: [], dismissed: [c] } });
  assert.match(list, /recently dismissed.*\nc3 · A \(a\) · dismissed .* · "Gone"/);
});

// ---------- compaction reminder (A5) ----------
test('after a compaction the next message carries the reminder: format, tools, rules, the last three messages, what is unsaid', async () => {
  const logs = [], asked = [];
  const conv = [{ role: 'user', text: 'one' }, { role: 'decker', text: 'two *INTERRUPTED*' }, { role: 'user', text: '(unheard)' }, { role: 'decker', text: 'four' }];
  let answer = { result: '{}', session_id: 's', context_tokens: 50000, next_compaction: { trigger: 'size' } };
  const files = { log: (v) => logs.push(v), session: () => ({ sessionId: 's', promptHash: (globalThis.__h ??= null) }), saveSession() {}, conversation: () => conv };
  const d = mkDecker(files, { model: { ask: async (a) => { asked.push(a.prompt); return answer; } } });
  // a matching prompt hash, so the session continues
  const { createHash } = await import('node:crypto');
  files.session = () => ({ sessionId: 's', promptHash: createHash('sha256').update(SYSTEM_PROMPT).digest('hex').slice(0, 16) });
  await d.ask('first');
  assert.equal(asked[0], 'first');
  answer = { result: '{}', session_id: 's', context_tokens: 9000, compaction: { trigger: 'size' } };
  d.unheard = { text: 'the deploy bit', turns: 0, shown: 0 };
  await d.ask('second');
  assert.match(asked[1], /^REMINDER \(your memory was compacted\)/);
  assert.match(asked[1], /- reply \{card, text, dismiss\?\}/);
  assert.match(asked[1], /last three messages:\nYOU \(cut off where marked\): two \*INTERRUPTED\*\nUSER: \(unheard\)\nYOU \(heard\): four/);
  assert.match(asked[1], /STILL UNSAID \(they never heard it\): "the deploy bit"/);
  assert.ok(asked[1].endsWith('second'));
  answer = { result: '{}', session_id: 's', context_tokens: 9500 };
  await d.ask('third');
  assert.equal(asked[2], 'third', 'reminded already for that compaction: not again');
  answer = { result: '{}', session_id: 's', context_tokens: 3000 };
  d.lastContext = 40000;
  await d.ask('fourth');
  assert.ok(logs.some((l) => l.kind === 'memory-loss' && /context dropped/.test(l.why)), 'a big drop in context is seen, and logged');
  await d.ask('fifth');
  assert.match(asked[4], /^REMINDER/);
  assert.ok(logs.filter((l) => l.kind === 'memory-loss').length >= 2);
  assert.ok(reminder().length < 2600, 'short');
});

// ---------- stopping and starting again (C2, C3) ----------
test('prepareStop saves pending words and news; a new Decker replays them', async () => {
  let saved;
  const files = { log() {}, record() {}, saveStop: (s) => { saved = JSON.parse(JSON.stringify(s)); }, stopState: () => saved, clearStop: () => {} };
  const d = mkDecker(files);
  d.busy = false;
  d.words.push('dismiss the old one');
  d.news.push({ level: 'urgent', card: 'c4', line: 'news', at: 0, seq: 1 });
  d.stopping = null;
  // a turn would start for those words: prepareStop stops new turns first
  const p = d.prepareStop({ deadlineMs: 3000 });
  d.kick();
  await p;
  assert.deepEqual(saved.words, ['dismiss the old one']);
  assert.equal(saved.news[0].card, 'c4');
  const e = mkDecker(files);
  let turns = 0; e.busy = false; e.runTurn = () => { turns++; };
  e.restore();
  assert.deepEqual(e.words, ['dismiss the old one'], 'replayed');
  assert.equal(turns, 1, '…as a turn, at once');
  assert.equal(e.news[0].card, 'c4');
});

test('state(): one state for the page, the first that holds (stopping > away > listening > speaking > thinking > asking > on-card > idle)', () => {
  const d = new Decker({ board: {}, speaker: {}, model: {}, files: { log() {} }, quietMs: 5000 });
  const now = 1e12;
  assert.deepEqual(d.state(now), { state: 'idle', held: 0, skipped: 0, stack: 0, detail: 'news is told as it arrives' });
  d.news.push({ level: 'urgent', card: 'c9', seq: 1 });
  assert.equal(d.state(now).held, 1);
  assert.match(d.state(now).detail, /quiet 5s/, 'idle with news: about to be told');
  d.board_ = { cards: [{ id: 'c1', agent: 'wren' }] };
  d.current = 'c1';
  let s = d.state(now);
  assert.equal(s.state, 'on-card'); assert.equal(s.card, 'c1'); assert.equal(s.agent, 'wren');
  assert.match(s.detail, /held until this card moves forward/); assert.doesNotMatch(s.detail, /knows/);
  d.flaggedSeq = 1;
  assert.match(d.state(now).detail, /knows a new card waits/, 'on a card, the model told a card waits');
  d.openQuestion = { text: 'Dismiss it?', card: 'c1', at: now - 1000 };
  assert.equal(d.state(now).state, 'asking', 'a fresh question holds the floor');
  assert.equal(d.state(now + 15000).state, 'on-card', '…until quietMs×3 has passed');
  d.busy = true; assert.equal(d.state(now).state, 'thinking');
  d.speech = {}; assert.equal(d.state(now).state, 'speaking');
  d.cutAt = now - 1000; assert.equal(d.state(now).state, 'listening', 'just cut off: their words follow');
  d.cutAt = 0; d.dictating = true; assert.equal(d.state(now).state, 'listening');
  d.away = 'speaker off'; s = d.state(now);
  assert.equal(s.state, 'away'); assert.equal(s.detail, 'speaker off');
  d.stopping = Promise.resolve(); assert.equal(d.state(now).state, 'stopping');
});

test('the "Watching cards." cue: only when primed, not after a question, never twice', () => {
  const p = (text) => [{ who: 'decker', text }];
  assert.equal(primedCue(p('Told Wren.'), {}), true);
  assert.equal(primedCue(p('Dismiss it?'), {}), false);
  assert.equal(primedCue(p('Told Wren.'), { current: 'c1' }), false);
  assert.equal(primedCue(p('Told Wren.'), { away: 'speaker off' }), false);
  assert.equal(primedCue(p('Done. Watching cards.'), {}), false);
  assert.equal(primedCue(p('Done. Watching cards; two wait for you.'), {}), false);
});

test('the cue counts the cards waiting on the user', async () => {
  assert.equal(cueText(0), 'Watching cards.');
  assert.equal(cueText(1), 'Watching cards; one waits for you.');
  assert.equal(cueText(2), 'Watching cards; two wait for you.');
  assert.equal(cueText(12), 'Watching cards; 12 wait for you.');
  assert.equal('Told Wren. Watching cards; three wait for you.'.replace(CUE_END, ''), 'Told Wren.');
  assert.equal('Told Wren. Watching cards.'.replace(CUE_END, ''), 'Told Wren.');
  // Said: counted from the board at speak time (working and snoozed cards don't wait on the user).
  const spoken = [];
  const later = new Date(Date.now() + 60000).toISOString();
  const state = qstate([qcard('c1'), qcard('c2'), qcard('c3', 5, { working: 'x' }), qcard('c4', 5, { snooze: { until: later } })]);
  const d = mkDecker({ log() {}, record() {} }, { board: { get: async () => state, post: async () => ({}) },
    speaker: { speak: (parts) => { spoken.push(parts.map((x) => x.text).join(' ')); return { done: Promise.resolve({ completed: true }), cancel() {} }; } } });
  await d.say([{ from: 'decker', text: 'Told Wren.' }], { names: {} }, 0);
  assert.equal(spoken[0], 'Told Wren. Watching cards; two wait for you.');
  assert.equal(d.endedPrimed, true);
  state.cards = [];
  d.endedPrimed = false;
  await d.say([{ text: 'Watching cards.', cue: true }], { names: {} }, 0, { sticky: false });
  assert.equal(spoken[1], 'Watching cards.');
});

test('the cue on its own: primed without having said so, once quiet; not twice, not before speaking at all', async () => {
  const said = [];
  const d = Object.create(Decker.prototype);
  Object.assign(d, { endedPrimed: false, busy: false, speech: null, words: [], dictating: false, stopping: false, away: null,
    lastTalk: 0, quietMs: 5000, news: [], current: null, openQuestion: null, skipped: new Set(), stack: [],
    say: async (parts) => { said.push(parts[0].text); } });
  d.cueIfPrimed(100000); assert.deepEqual(said, []);              // never spoke since starting
  d.lastTalk = 98000; d.cueIfPrimed(100000); assert.deepEqual(said, []); // not quiet long enough
  d.cueIfPrimed(104000); assert.deepEqual(said, ['Watching cards.']);
  d.cueIfPrimed(110000); assert.equal(said.length, 1);          // once
  d.endedPrimed = false; d.current = 'c1'; d.cueIfPrimed(120000); assert.equal(said.length, 1); // holding: no cue
});

test('model failures in words the user can act on', () => {
  assert.match(modelTrouble('claude reported an error: Failed to authenticate: this login reached its time limit and cannot be renewed. Run `claude auth login`'), /login has expired.*claude auth login/);
  assert.match(modelTrouble('429 rate limit'), /usage limit/);
  assert.equal(modelTrouble('weird'), 'my model call failed');
});

test('a login error: one fresh process and a retry; if it still fails, Decker says why aloud and keeps the words', async () => {
  const said = [], logs = [];
  let refreshed = 0, asks = 0;
  const files = { log: (e) => logs.push(e), session: () => ({ sessionId: 's1', promptHash: 'x' }), conversation: () => [], saveSession() {}, record() {} };
  const model = { ask: async () => { asks++; throw new Error('claude reported an error: Failed to authenticate: this login reached its time limit and cannot be renewed.'); }, refresh: async () => { refreshed++; } };
  const board = { get: async () => ({ agents: {}, cards: [], dismissed: [] }), post: async () => ({}) };
  const d = new Decker({ board, speaker: {}, model, files, settleMs: 0 });
  d.say = async (parts) => { said.push(parts[0].text); };
  d.words.push('can you hear me?');
  await d.runTurn();
  clearTimeout(d.retryTimer);
  assert.equal(refreshed, 1); assert.equal(asks, 2);
  assert.match(said[0], /can't answer right now: my Claude login has expired/);
  assert.deepEqual(d.failedWords, ['can you hear me?']);
  assert.equal(d.state().state, 'down');
});

test('the cue counts only cards that ask the user something, not finished ones', () => {
  assert.equal(asksUser({ needs: 'Go?' }), true);
  assert.equal(asksUser({ ask: { answered: false } }), true);
  assert.equal(asksUser({ dismissProposal: { reason: 'parked, back later' } }), false);
  assert.equal(asksUser({ needs: 'Go?', snooze: { until: new Date(Date.now() + 60000).toISOString() } }), false);
});

test('the "N more" line: its words, stripped from what was unheard like the cue', () => {
  assert.equal(moreText(1), 'One more waits for you.');
  assert.equal(moreText(2), 'Two more wait for you.');
  assert.equal(moreText(12), '12 more wait for you.');
  assert.equal('Unlock it, then say done. One more waits for you.'.replace(CUE_END, ''), 'Unlock it, then say done.');
});

// Dec 25, 3:50–3:57 pm: "…Please unlock it, then say done. Watching cards; one waits for you." The one was that card.
test('the cue never counts the card just told: still asking the user, the others as "N more", or nothing; the note names what it counted', async () => {
  const cards = [qcard('c3898', 5, { agent: 'central', title: 'Unlock 1Password' }), qcard('c10', 5, { agent: 'wren', title: 'Pick a port' })];
  const { d, prompts, spoken } = scripted(cards, [
    { tools: [], say: [{ from: 'decker', text: 'On the load-test database deletion.', card: 'c3898' }, { from: 'central', text: '1Password on this Mac is locked. Please unlock it, then say done.', card: 'c3898' }] },
    { tools: [], say: [{ from: 'decker', text: 'Which port do you want?' }] },
    { tools: [], say: [{ from: 'decker', text: 'Fine.' }] },
  ], []);
  d.words.push('what about the database');
  await d.runTurn();
  assert.equal(spoken[0], 'On the load-test database deletion. Central says: 1Password on this Mac is locked. Please unlock it, then say done. One more waits for you.');
  assert.equal(d.endedPrimed, false, 'on a card, not watching');
  d.words.push('which one waits');
  await d.runTurn();
  assert.match(prompts[1], /THE LAST "One more waits for you\." YOU SAID COUNTED: card c10 "Pick a port" \(Wren\)\./);
  assert.doesNotMatch(prompts[1], /COUNTED: [^\n]*c3898/);
  d.words.push('later');
  await d.runTurn();
  assert.doesNotMatch(prompts[2], /YOU SAID COUNTED/, 'told once');
  // Alone: nothing at all.
  const one = scripted([qcard('c3898', 5, { agent: 'central', title: 'Unlock 1Password' })], [
    { tools: [], say: [{ from: 'central', text: 'Please unlock it, then say done.', card: 'c3898' }] },
  ], []);
  one.d.words.push('what about the database');
  await one.d.runTurn();
  assert.equal(one.spoken[0], 'Central says: Please unlock it, then say done.');
  assert.ok(!one.d.notes.some((n) => n.includes('YOU SAID COUNTED')));
});

// "Asked Central to explain. In short, … Watching cards; one waits for you." The one was the card just asked about.
test('the cue never counts a card a tool in this turn acted on', async () => {
  const cards = [qcard('c5', 5, { agent: 'central', title: 'Cloudflare limit emails' }), qcard('c10', 5, { agent: 'wren', title: 'Pick a port' })];
  const { d, spoken } = scripted(cards, [
    { tools: [{ tool: 'ask_agent', card: 'c5', text: 'Explain the limit emails?' }], say: [{ from: 'decker', text: 'Asked Central to explain.' }] },
  ], []);
  d.words.push('more details');
  await d.runTurn();
  assert.equal(spoken[0], 'Asked Central to explain. Watching cards; one waits for you.');
  assert.equal(d.endedPrimed, true);
  assert.ok(d.notes.some((n) => /THE LAST "Watching cards; one waits for you\." YOU SAID COUNTED: card c10 "Pick a port" \(Wren\)\.$/.test(n)));
});
