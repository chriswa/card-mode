// Decker's pure parts: speakable text, speech parts, what was heard, reply parsing and checking, news.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spoken, speechParts, joined, heardOf } from '../speech.mjs';
import { parseReply, check, unbacked, optionMenu, snoozeUntil, Decker } from '../decker.mjs';
import { renderTurn, clockLine } from '../prompt.mjs';
import { classify, fromBoard, stances, queueOrder } from '../news.mjs';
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
  const r = parseReply('{"tools":[{"tool":"start_card","agent":"a","text":"x"},{"tool":"reply_to_card","card":"c1","text":"y"},{"name":"list_cards"}],"say":[]}');
  assert.deepEqual(r.tools.map((t) => t.tool), ['new_topic', 'reply', 'list_cards']);
  const bad = check(parseReply('{"tools":[{"tool":"tell"}],"say":[]}'), { state: { agents: {}, cards: [] }, cards: [] });
  assert.match(bad[0], /new_topic with "agent" and "text"/);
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
  assert.equal(unbacked([{ text: 'Okay. Told Marlow.' }], [])[0].needs, 'reply, new_topic, ask_agent, ask_helper or summarize');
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
