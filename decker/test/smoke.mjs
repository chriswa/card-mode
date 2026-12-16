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
// Starting agents: the board names them with a stand-in for Claude, and a fake spawner (<data>/spawn) logs its
// arguments and registers the agent half a second later, as a real session would (not "Ghost": it never joins).
const SPAWN_LOG = path.join(DATA, 'spawn-args.jsonl');
fs.writeFileSync(path.join(DATA, 'namer'), `#!${process.execPath}\nconsole.log('Zephyrine');\n`, { mode: 0o755 });
fs.writeFileSync(path.join(DATA, 'spawn'), `#!${process.execPath}
const a = process.argv.slice(2), name = a[a.indexOf('--name') + 1];
require('fs').appendFileSync(${JSON.stringify(SPAWN_LOG)}, JSON.stringify(a) + '\\n');
if (name !== 'Ghost') require('child_process').spawn('/bin/sh', ['-c', 'sleep 0.5; exec "$0" "$1" register --name "$2" --project alpha', process.execPath, ${JSON.stringify(path.join(ROOT, 'tools/board.mjs'))}, name],
  { detached: true, stdio: 'ignore', env: { ...process.env, BOARD_AGENT: '' } }).unref();
console.log('started fake');
`, { mode: 0o755 });
const env = { ...process.env, BOARD_PORT: String(PORT), BOARD_DATA: DATA, CLAUDE_SESSION_ID: '', CLAUDE_CODE_SESSION_ID: '', BOARD_NAME_CMD: path.join(DATA, 'namer') };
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
    env: { ...env, DECKER_MODEL_CMD: path.join(ROOT, 'decker/test/fake-model.mjs'), FAKE_LOG: LOG, DECKER_SETTLE_MS: '300', DECKER_QUIET_MS: '0', DECKER_TEXT_WPS: '0', DECKER_START_TIMEOUT_MS: '3000' },
    stdio: ['pipe', 'pipe', 'pipe'] });
  let out = '', err = '';
  decker.stdout.on('data', (d) => { out += d; });
  decker.stderr.on('data', (d) => { err += d; });
  const say = (line) => decker.stdin.write(line + '\n');
  await until(() => err.includes('listening'));

  // A card that needs the user: Decker asks whether they're ready, and on a yes reads it, the agent's part
  // introduced by name, markdown gone.
  const c1 = board('alice', 'create', '--title', 'Pick a colour', '--needs-you', 'Red or blue?');
  ok(await until(() => out.includes('Decker: Ready for the next one?')), 'a card that needs the user: Decker asks if they are ready for it');
  ok(!prompts().length, '…by itself, with no model turn');
  say('yes');
  ok(await until(() => out.includes('Alice: Alice says: Which one do you want?')), "…and on a yes reads it, the agent's part introduced by name");
  const first = prompts()[0] ?? '';
  ok(first.includes('EVENTS:') && first.includes(c1) && first.includes('You just asked the user "Ready for the next one?"'), '…the model was given the card with the yes');
  ok(!prompts().some((p) => p.includes('NOT YET HEARD')) , '…and once heard through, it is not listed as unheard');

  // The user answers by voice: a reply on the card, as the user.
  say(`tell alice go with b on ${c1}`);
  ok(await until(() => out.includes('Decker: Told Alice.')), 'a spoken answer is confirmed');
  const c = JSON.parse(board(null, 'user', 'read', c1));
  ok(c.thread.at(-1)?.by === 'user' && c.thread.at(-1)?.text === 'Go with B', '…and lands on the card as the user’s reply');
  ok(board('alice', 'inbox').includes('Go with B'), '…which the agent hears');

  // Lookups are silent: the model gets the results and answers.
  say("what's new");
  ok(await until(() => out.includes('Decker: Looked: cards listed.')), 'a lookup runs silently and the answer follows');

  // Starting an agent: in Settings' permission mode for new agents (Bypass by default), named by the
  // board, said aloud by name; the user's first message becomes a card with it once it joins.
  fs.mkdirSync(path.join(DATA, 'alpha'));
  board(null, 'project', 'alpha', '--dir', path.join(DATA, 'alpha'));
  say('start an agent in alpha');
  ok(await until(() => out.includes('Decker: Starting Zephyrine in alpha.')), 'start_agent: Decker says it is starting the agent, by the name the board gave it');
  const spawned = JSON.parse(fs.readFileSync(SPAWN_LOG, 'utf8').trim().split('\n')[0]);
  ok(spawned.join(' ') === `--dir ${path.join(DATA, 'alpha')} --project alpha --name Zephyrine --permission-mode bypassPermissions`, "…the spawner got the project's directory, the name and the permission mode");
  const firstCard = async () => (JSON.parse(board(null, 'cards')).find((c) => c.agent === 'zephyrine'));
  ok(await until(() => { try { return execFileSync(process.execPath, [path.join(ROOT, 'tools/board.mjs'), 'cards'], { env, encoding: 'utf8' }).includes('"zephyrine"'); } catch { return false; } }), '…and once it joins, a card with it');
  const fc = await firstCard();
  ok(fc?.thread?.[0]?.text === 'Look at the logs' || fc?.body === 'Look at the logs', "…carrying the user's first message");
  say('start ghost');
  ok(await until(() => out.includes('Decker: Starting Ghost in alpha.')), 'a name the user gives is used');
  const asked = () => (out.match(/Decker: Ready for the next one\?/g) ?? []).length;
  const asksBefore = asked();
  ok(await until(() => asked() > asksBefore, 6000), '…an agent that never joins: after the timeout, Decker asks to move on');
  say('yes');
  ok(await until(() => prompts().some((p) => p.includes('Ghost, the agent you started in alpha, has not joined the board') && p.includes('THE USER SAYS: yes'))), '…and on a yes the model is told');

  // Dismissing beside a lookup (what happened on c2174: the dismiss was dropped, then "Dismissed the last one." was
  // said of a card left open): the dismiss is done, and its confirmation comes with the results.
  const dm = board('alice', 'create', '--title', 'Dismiss me', '--working', 'x');
  say(`dismiss ${dm} and move on`);
  ok(await until(() => out.includes('Decker: Dismissed the last one.')), 'a dismiss beside a lookup: confirmed once the results are in');
  ok(JSON.parse(board(null, 'user', 'read', dm)).dismissed === true, '…and the card really is dismissed');
  // A confirmation with no action behind it is never spoken; the model is told and says what is true.
  const keep = board('alice', 'create', '--title', 'Keep me', '--working', 'x');
  say(`pretend to dismiss ${keep}`);
  ok(await until(() => out.includes('Decker: That was not done.')), '"Dismissed it." with no dismiss: not spoken, the model corrects itself');
  ok(!out.includes('Decker: Dismissed it.') && JSON.parse(board(null, 'user', 'read', keep)).dismissed !== true, '…and the card stays open');
  ok(prompts().some((p) => p.startsWith('NOTHING YOU SAID WAS SPOKEN') && p.includes('"Dismissed it."')), '…the model was told which confirmation had nothing behind it');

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
  ok(cut && /They heard: "Here is a long one\. Alice says: one two three four.*\*INTERRUPTED\*"/.test(cut) && /They did not hear: ".*twenty"/.test(cut), '…and the model is told exactly what was heard, and what was not');
  ok(cut && cut.includes('you stopped talking') && cut.includes('THE USER SAYS: what was that'), '…in the same message as what the user said next');
  const conv = fs.readFileSync(path.join(DATA, 'decker', 'conversation.jsonl'), 'utf8');
  ok(conv.includes('*INTERRUPTED*'), 'the conversation record keeps only what was heard');
  ok(JSON.parse(fs.readFileSync(path.join(DATA, 'decker', 'session.json'), 'utf8')).sessionId === 'fake-session', 'the model session is kept for next time');
  ok(fs.existsSync(path.join(DATA, 'decker', 'cursor.json')), 'so is its place in the feed');

  // One topic at a time: news comes one card at a time, top priority first, only after the user has been quiet
  // for DECKER_QUIET_MS since the last thing either said; never with their words, unless they ask for the next.
  decker.kill();
  await sleep(200);
  const QUIET = 1500;
  out = '';
  const stamped = []; // [ms, line]
  decker = spawn(process.execPath, [path.join(ROOT, 'decker/decker.mjs'), '--text'], {
    env: { ...env, DECKER_MODEL_CMD: path.join(ROOT, 'decker/test/fake-model.mjs'), FAKE_LOG: LOG, DECKER_SETTLE_MS: '300', DECKER_QUIET_MS: String(QUIET), DECKER_TEXT_WPS: '0' },
    stdio: ['pipe', 'pipe', 'pipe'] });
  let part = '';
  decker.stdout.on('data', (d) => { out += d; const lines = (part + d).split('\n'); part = lines.pop(); for (const l of lines.filter(Boolean)) stamped.push([Date.now(), l]); });
  await sleep(QUIET + 500);
  const told = (id) => stamped.find(([, l]) => l.includes(`News on ${id}.`))?.[0];
  const low = board('alice', 'create', '--title', 'Low', '--working', 'x', '--priority', '7');
  const high = board('alice', 'create', '--title', 'High', '--working', 'x', '--priority', '4');
  board('alice', 'reply', low, 'Low is done', '--done', 'finished');
  board('alice', 'reply', high, 'High is done', '--done', 'finished');
  const asks = () => stamped.filter(([, l]) => l.includes('Decker: Ready for the next one?')).length;
  ok(await until(() => asks() === 1), 'two cards done at once: once the user is quiet, Decker asks if they are ready');
  await sleep(QUIET * 2);
  ok(!told(high) && !told(low), '…silence is not a yes: no card is told');
  ok(asks() === 1, '…and it does not ask again while they stay quiet');
  say('yes');
  ok(await until(() => told(high)), 'a yes: the higher-priority card is told');
  await sleep(300);
  ok(!told(low), '…alone');
  ok(prompts().some((p) => p.includes(`card ${high}`) && !p.includes(`card ${low}`) && p.includes('HELD: 1 more card')), '…with the other held, as a count');
  // Talking within the quiet time holds everything, and no ask comes; news arriving meanwhile is held too.
  for (let i = 0; i < 4; i++) { say(`hmm ${i}`); await sleep(QUIET / 2); }
  const third = board('alice', 'create', '--title', 'Third', '--done', 'finished', '--priority', '5');
  say('and another thing'); await sleep(QUIET / 2);
  ok(!told(low) && !told(third) && asks() === 1, 'while the user keeps talking, no other card is told and nothing is asked');
  ok(!prompts().some((p) => p.includes('THE USER SAYS: hmm') && p.includes('EVENTS:')) && !prompts().some((p) => p.includes('THE USER SAYS: and another') && p.includes('EVENTS:')), '…and no news goes to the model with their words');
  ok(await until(() => asks() === 2), 'quiet again: asked again');
  say('no');
  await sleep(QUIET / 2);
  ok(!told(low) && !told(third), 'a no: nothing is told');
  // "next" gives the next one at once, by priority (P5 before P7).
  say('next');
  ok(await until(() => told(third), QUIET - 300), '"next" releases the next card at once, by priority');
  say('next');
  ok(await until(() => told(low), QUIET - 300) && asks() === 2, '…and again, with no ask in between');
} finally {
  decker?.kill();
  server.kill();
  fs.rmSync(DATA, { recursive: true, force: true });
}
console.log(failures ? `${failures} failed` : 'all passed');
process.exit(failures ? 1 : 0);
