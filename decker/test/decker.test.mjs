// Decker's pure parts: speakable text, speech parts, what was heard, reply parsing and checking, news.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spoken, speechParts, joined, heardOf } from '../speech.mjs';
import { parseReply, check } from '../decker.mjs';
import { classify } from '../news.mjs';

test('spoken: markdown becomes plain sentences', () => {
  assert.equal(spoken('# Title\n- **bold** item\n- see [the docs](https://x.y) and `code`'), 'Title. bold item. see the docs and code');
  assert.equal(spoken('Before\n```js\nlet x = 1\n```\nAfter'), 'Before. There is some code on the card. After');
  assert.equal(spoken('Look\n| a | b |\n|---|---|\n| 1 | 2 |\nDone.'), 'Look. There is a table on the card. Done.');
  assert.equal(spoken('Go to https://example.com/x now'), 'Go to a link now');
  assert.equal(spoken('snake_case_name stays'), 'snake_case_name stays');
});

test('speechParts: an agent part opens with its name when the voice changes', () => {
  const parts = speechParts([{ from: 'decker', text: 'On the sidebar.' }, { from: 'juniper', text: 'Done.', card: 'c1' }, { from: 'juniper', text: 'More.' }], { juniper: 'Juniper' });
  assert.deepEqual(parts.map((p) => p.text), ['On the sidebar.', 'Juniper here. Done.', 'More.']);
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

test('classify: what the user did is not news; what needs them is urgent', () => {
  assert.equal(classify({ type: 'card-new', by: 'agent', card: 'c1', status: 'needs-you', needs: 'Pick?' }).level, 'urgent');
  assert.equal(classify({ type: 'message', by: 'agent', card: 'c1', status: 'done', text: 'Did it' }).level, 'digest');
  assert.equal(classify({ type: 'message', by: 'user', card: 'c1' }).handled, 'c1');
  assert.equal(classify({ type: 'card-changed', card: 'c1', changes: { priority: 3 } }).handled, 'c1');
  assert.equal(classify({ type: 'card-changed', card: 'c1', changes: { working: 'x' } }).level, undefined);
  assert.equal(classify({ type: 'agent-status', agent: 'a', name: 'A', status: 'asking', asking: { tool: 'Bash' } }).level, 'urgent');
  assert.equal(classify({ type: 'agent-status', agent: 'a', name: 'A', status: 'connected', was: 'asking' }).done, 'a');
});
