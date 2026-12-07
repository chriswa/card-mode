#!/usr/bin/env node
// End-to-end check of the board and its agent CLI, on a private board (its own port and data
// folder), so it never touches the real one.   node tools/smoke.mjs
import { spawn, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const ROOT = path.join(path.dirname(new URL(import.meta.url).pathname), '..');
const PORT = 48299;
const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'card-mode-smoke-'));
const env = { ...process.env, BOARD_PORT: String(PORT), BOARD_DATA: DATA };
const base = `http://127.0.0.1:${PORT}`;
let failures = 0;
const ok = (cond, what) => { console.log(`${cond ? 'ok  ' : 'FAIL'} ${what}`); if (!cond) failures++; };
const board = (agent, ...args) => {
  try { return execFileSync(process.execPath, [path.join(ROOT, 'tools/board.mjs'), ...args], { env: { ...env, BOARD_AGENT: agent ?? '' }, encoding: 'utf8' }).trim(); }
  catch (e) { return { failed: true, err: String(e.stderr || e.message) }; }
};
const post = (p, b) => fetch(base + p, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(b) });
const card = async (id) => (await (await fetch(base + '/api/agent/cards')).json()).find((c) => c.id === id);
const state = async () => (await fetch(base + '/api/state')).json();

const server = spawn(process.execPath, [path.join(ROOT, 'server.mjs')], { env, stdio: 'ignore' });
try {
  for (let i = 0; i < 50; i++) { try { await fetch(base + '/api/state'); break; } catch { await new Promise((r) => setTimeout(r, 100)); } }

  // Agents
  ok(board(null, 'register', '--name', 'Alice', '--color', 'green', '--icon', path.join(ROOT, 'samples/juniper.png')) === 'alice', 'register Alice with an icon');
  ok(board(null, 'register', '--name', 'Bob', '--color', 'purple') === 'bob', 'register Bob without one');
  ok((await fetch(base + '/icons/alice.png')).status === 200, "Alice's icon is served");
  ok(board(null, 'create', '--title', 'x').failed, 'create without an agent is refused');

  // Cards and replies
  const a1 = board('alice', 'create', '--kind', 'question', '--title', 'Alice asks');
  const b1 = board('bob', 'create', '--title', 'Bob reports', '--priority', '7');
  ok(/^c\d+$/.test(a1) && /^c\d+$/.test(b1), 'agents create cards');
  ok(board('bob', 'create', '--title', 'too urgent', '--priority', '2').failed, 'agents cannot pick P2 on their own');
  ok(typeof board('bob', 'create', '--title', 'urgent', '--priority', '2', '--user-asked') === 'string', '…unless the user asked');
  ok(board('alice', 'reply', a1, 'hi').failed, 'a reply must say where the card stands');
  board('alice', 'reply', a1, 'done here', '--done', 'nothing left');
  ok((await card(a1)).dismissProposal?.reason === 'nothing left', '--done proposes dismissal');
  board('alice', 'reply', a1, 'still going', '--working', 'testing');
  ok((await card(a1)).working === 'testing', '--working marks the card in progress');

  // The user, and per-agent inboxes
  await post(`/api/user/reply/${a1}`, { text: 'to Alice' });
  await post(`/api/user/reply/${b1}`, { text: 'to Bob' });
  ok((await card(a1)).waiting && !(await card(a1)).dismissProposal, "the user's reply sets waiting and clears the dismiss proposal");
  const aliceSees = board('alice', 'inbox');
  ok(aliceSees.includes('to Alice') && !aliceSees.includes('to Bob'), 'Alice only hears about her cards');
  ok(board('bob', 'inbox').includes('to Bob'), 'Bob hears about his');
  ok((await post('/api/user/new', { text: 'nobody' })).status === 400, 'a new topic needs an agent');
  const n = await (await post('/api/user/new', { text: 'for Bob', agent: 'bob' })).json();
  ok((await card(n.id)).title === '' && (await card(n.id)).agent === 'bob', 'a new topic starts untitled, with its agent');
  board('bob', 'propose', n.id, '--title', 'Named');
  ok((await card(n.id)).title === 'Named', "an untitled card's first title lands at once");
  ok((await card(n.id)).waiting, 'naming a card does not clear waiting');

  // A reply answers what the agent has read: a message written meanwhile keeps the card waiting
  await post(`/api/user/reply/${a1}`, { text: 'first' });
  board('alice', 'inbox');                                  // Alice reads "first"…
  await post(`/api/user/reply/${a1}`, { text: 'second, while Alice was busy' });
  board('alice', 'reply', a1, 'answering first', '--needs-you');
  ok((await card(a1)).waiting, 'a message the agent has not read keeps the card waiting');
  board('alice', 'inbox');                                  // …then reads "second"
  board('alice', 'reply', a1, 'answering second', '--needs-you');
  ok(!(await card(a1)).waiting, 'once the agent has read it and replied, the card is no longer waiting');

  // Updates fold the thread only up to the message they name
  board('bob', 'reply', b1, 'answer', '--needs-you');
  const through = (await card(b1)).thread.at(-1).id;
  await post(`/api/user/reply/${b1}`, { text: 'said after' });
  board('bob', 'propose', b1, '--body', 'folded', '--through', through);
  await post(`/api/user/takeEdit/${b1}`, {});
  const b1c = await card(b1);
  ok(b1c.body === 'folded' && b1c.thread.length === 1 && b1c.thread[0].text === 'said after', 'an update folds the thread up to --through');

  // A2UI: an ask, answered from the page
  board('alice', 'ask', a1, path.join(ROOT, 'samples/ask-decision.json'));
  const ask = (await card(a1)).ask;
  ok(ask?.surfaceId.startsWith(`${a1}-ask-`), 'an ask gets a surface of its own');
  await post(`/api/user/answer/${a1}`, { action: { name: 'decide', surfaceId: ask.surfaceId, context: { choice: ['B'] } } });
  ok((await card(a1)).ask.answered && board('alice', 'inbox').includes('"B"'), 'the answer is recorded and reaches Alice');
  board('alice', 'body-ui', a1, path.join(ROOT, 'samples/body-compare.json'));
  ok((await card(a1)).pendingEdit?.bodyUi?.surfaceId.startsWith(`${a1}-body-`), 'a drawn body is an update like any other');

  // Snooze, dismiss, revive
  ok(String(board('bob', 'snooze', b1, '--for', '15m')).startsWith('snoozed until'), 'snooze for a while');
  ok((await card(b1)).snooze?.relative === true, '…counting down');
  board('bob', 'snooze', b1, '--until', '2030-01-02T09:00');
  ok((await card(b1)).snooze?.relative === false, 'snooze until a time');
  board('bob', 'snooze', b1, '--wake');
  ok(!(await card(b1)).snooze, 'wake');
  await post(`/api/user/dismiss/${b1}`, {});
  ok((await state()).dismissed.some((c) => c.id === b1), 'a dismissed card is listed as recently dismissed');
  board('bob', 'revive', b1);
  ok(!(await card(b1)).dismissed, 'an agent can revive it');

  // The page
  const page = await (await fetch(base + '/')).text();
  ok(page.includes('<title>Card Mode</title>'), 'the page is called Card Mode');
  ok((await fetch(base + '/app.js')).status === 200, 'the page script is served');
} finally {
  server.kill();
  fs.rmSync(DATA, { recursive: true, force: true });
}
console.log(failures ? `${failures} failed` : 'all passed');
process.exit(failures ? 1 : 0);
