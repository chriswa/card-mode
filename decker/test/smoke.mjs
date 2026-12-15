#!/usr/bin/env node
// Decker end to end, in text mode, on a private board (its own port and data folder) with a fake model
// (fake-model.mjs): it speaks up when a card needs the user, carries a reply back as the user, looks things
// up silently, refuses a card that doesn't exist, and knows what the user heard when cut off.
import { spawn, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const PORT = 48297;
const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'card-mode-decker-'));
const LOG = path.join(DATA, 'fake-model.jsonl');
const env = { ...process.env, BOARD_PORT: String(PORT), BOARD_DATA: DATA, CLAUDE_SESSION_ID: '', CLAUDE_CODE_SESSION_ID: '' };
let failures = 0;
const ok = (cond, what) => { console.log(`${cond ? 'ok  ' : 'FAIL'} ${what}`); if (!cond) failures++; };
const board = (agent, ...args) => execFileSync(process.execPath, [path.join(ROOT, 'tools/board.mjs'), ...args], { env: { ...env, BOARD_AGENT: agent ?? '' }, encoding: 'utf8' }).trim();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const prompts = () => { try { return fs.readFileSync(LOG, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l).prompt); } catch { return []; } };
const until = async (cond, ms = 8000) => { for (let t = 0; t < ms && !cond(); t += 50) await sleep(50); return cond(); };

const server = spawn(process.execPath, [path.join(ROOT, 'server.mjs')], { env, stdio: 'ignore' });
let decker;
try {
  for (let i = 0; i < 50; i++) { try { await fetch(`http://127.0.0.1:${PORT}/`); break; } catch { await sleep(100); } }
  board(null, 'register', '--name', 'Alice');
  decker = spawn(process.execPath, [path.join(ROOT, 'decker/decker.mjs'), '--text'], {
    env: { ...env, DECKER_MODEL_CMD: path.join(ROOT, 'decker/test/fake-model.mjs'), FAKE_LOG: LOG, DECKER_SETTLE_MS: '300', DECKER_QUIET_MS: '0', DECKER_TEXT_WPS: '0' },
    stdio: ['pipe', 'pipe', 'pipe'] });
  let out = '', err = '';
  decker.stdout.on('data', (d) => { out += d; });
  decker.stderr.on('data', (d) => { err += d; });
  const say = (line) => decker.stdin.write(line + '\n');
  await until(() => err.includes('listening'));

  // A card that needs the user: Decker speaks up on its own, in the agent's voice, markdown gone.
  const c1 = board('alice', 'create', '--title', 'Pick a colour', '--needs-you', 'Red or blue?');
  ok(await until(() => out.includes('Alice: Alice here. Which one do you want?')), 'a card that needs the user: Decker speaks up, the agent in its own voice');
  const first = prompts()[0] ?? '';
  ok(first.includes('EVENTS:') && first.includes(c1) && first.includes('has not said anything'), '…the model was given the event, unprompted');
  ok(!prompts().some((p) => p.includes('NOT YET HEARD')) , '…and once heard through, it is not listed as unheard');

  // The user answers by voice: a reply on the card, as the user.
  say('tell alice go with b');
  ok(await until(() => out.includes('Decker: Told Alice.')), 'a spoken answer is confirmed');
  const c = JSON.parse(board(null, 'user', 'read', c1));
  ok(c.thread.at(-1)?.by === 'user' && c.thread.at(-1)?.text === 'Go with B', '…and lands on the card as the user’s reply');
  ok(board('alice', 'inbox').includes('Go with B'), '…which the agent hears');

  // Lookups are silent: the model gets the results and answers.
  say("what's new");
  ok(await until(() => out.includes('Decker: Looked: cards listed.')), 'a lookup runs silently and the answer follows');

  // A card that does not exist: nothing done, nothing said, the model told.
  say('bad card');
  ok(await until(() => out.includes('Decker: Sorry, I could not find that card.')), 'a reply naming a missing card is refused');
  ok(!out.includes('Dismissed.') && prompts().some((p) => p.startsWith('NOTHING WAS DONE') && p.includes('c99999')), '…nothing of it was said, and the model was told why');

  // What the user does at the screen is not news.
  const before = prompts().length;
  board('alice', 'reply', c1, 'Blue it is', '--done', 'chosen');
  board(null, 'user', 'dismiss', c1);
  await sleep(1200);
  ok(prompts().length === before, 'news the user dealt with at the screen before it settled is dropped');

  // Cut off mid-sentence: the model hears exactly what was heard.
  decker.kill();
  await sleep(200);
  out = '';
  decker = spawn(process.execPath, [path.join(ROOT, 'decker/decker.mjs'), '--text'], {
    env: { ...env, DECKER_MODEL_CMD: path.join(ROOT, 'decker/test/fake-model.mjs'), FAKE_LOG: LOG, DECKER_SETTLE_MS: '300', DECKER_QUIET_MS: '0', DECKER_TEXT_WPS: '10' },
    stdio: ['pipe', 'pipe', 'pipe'] });
  decker.stdout.on('data', (d) => { out += d; });
  await sleep(500);
  board('alice', 'create', '--title', 'Long one', '--working', 'writing');
  decker.stdin.write('read it long\n');
  await until(() => out.includes('four'));
  decker.stdin.write('stop\n');
  await sleep(300);
  ok(!out.includes('Decker: Okay.') && out.includes(' —'), '"stop" over Decker cuts it off, with no answer of its own');
  decker.stdin.write('what was that\n');
  ok(await until(() => out.includes('Decker: Okay.')), '…and it answers what comes next');
  const cut = prompts().find((p) => p.includes('THE USER CUT YOU OFF'));
  ok(cut && /They heard: "Here is a long one\. Alice here\. one two three four.*\*INTERRUPTED\*"/.test(cut) && /They did not hear: ".*twenty"/.test(cut), '…and the model is told exactly what was heard, and what was not');
  ok(cut && cut.includes('you stopped talking') && cut.includes('THE USER SAYS: what was that'), '…in the same message as what the user said next');
  const conv = fs.readFileSync(path.join(DATA, 'decker', 'conversation.jsonl'), 'utf8');
  ok(conv.includes('*INTERRUPTED*'), 'the conversation record keeps only what was heard');
  ok(JSON.parse(fs.readFileSync(path.join(DATA, 'decker', 'session.json'), 'utf8')).sessionId === 'fake-session', 'the model session is kept for next time');
  ok(fs.existsSync(path.join(DATA, 'decker', 'cursor.json')), 'so is its place in the feed');
} finally {
  decker?.kill();
  server.kill();
  fs.rmSync(DATA, { recursive: true, force: true });
}
console.log(failures ? `${failures} failed` : 'all passed');
process.exit(failures ? 1 : 0);
