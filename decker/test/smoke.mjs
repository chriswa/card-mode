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
// The board's own Decker stays muted: this test runs one in text mode (and never near the real Voice Operator).
// Its helper (ask_helper) works in a folder in the test's data folder, and is a stand-in: it names the laser-printer
// project there (and where it ran, for the test), or for a slow question outlasts DECKER_HELPER_MS.
fs.writeFileSync(path.join(DATA, 'config.json'), JSON.stringify({ deckerMuted: true, helpersDir: path.join(DATA, 'helpers') }));
fs.writeFileSync(path.join(DATA, 'helper'), `#!/bin/sh
pwd -P > ${JSON.stringify(path.join(DATA, 'helper-cwd'))}
case "$1" in *slow*) sleep 10;; esac
echo "Confident: ${path.join(DATA, 'laser-printer')}"
`, { mode: 0o755 });
const env = { ...process.env, VOICEOP_DISCOVERY: path.join(DATA, 'no-voice-operator.json'), BOARD_PORT: String(PORT), BOARD_DATA: DATA, CLAUDE_SESSION_ID: '', CLAUDE_CODE_SESSION_ID: '', BOARD_NAME_CMD: path.join(DATA, 'namer'), BOARD_SNOOZE_CHECK_MS: '300', DECKER_FOCUS_BEAT_MS: '50', DECKER_HELPER_CMD: path.join(DATA, 'helper'), DECKER_HELPER_MS: '1500' };
let failures = 0;
const ok = (cond, what) => { console.log(`${cond ? 'ok  ' : 'FAIL'} ${what}`); if (!cond) failures++; };
const board = (agent, ...args) => execFileSync(process.execPath, [path.join(ROOT, 'tools/board.mjs'), ...args], { env: { ...env, BOARD_AGENT: agent ?? '' }, encoding: 'utf8' }).trim();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const prompts = () => { try { return fs.readFileSync(LOG, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l).prompt); } catch { return []; } };
const until = async (cond, ms = 8000) => { for (let t = 0; t < ms && !cond(); t += 50) await sleep(50); return cond(); };
const untilAsync = async (cond, ms = 8000) => { for (let t = 0; t < ms; t += 50) { if (await cond()) return true; await sleep(50); } return cond(); };
// The card Decker last mentioned, as the board shows every page (/api/user/focus).
const focused = async () => (await (await fetch(`http://127.0.0.1:${PORT}/api/state`, { headers: { 'x-card-mode-token': fs.readFileSync(path.join(DATA, 'token'), 'utf8').trim() } })).json()).deckerFocus?.card;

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

  // A card that needs the user, with nothing else being talked about: Decker tells it, the agent's part
  // introduced by name, markdown gone.
  const c1 = board('alice', 'create', '--title', 'Pick a colour', '--needs-you', 'Red or blue?');
  ok(await until(() => out.includes('Alice: Alice says: Which one do you want?')), "a card that needs the user: Decker tells it, the agent's part introduced by name");
  const first = prompts()[0] ?? '';
  ok(first.includes('EVENTS:') && first.includes(c1) && first.includes('has not said anything'), '…the model was given the card, unprompted');
  ok(!prompts().some((p) => p.includes('NOT YET HEARD')) , '…and once heard through, it is not listed as unheard');
  ok(await untilAsync(async () => (await focused()) === c1), '…and the card it spoke of is focused on the board (every page draws its lines)');

  // The user answers by voice: a reply on the card, as the user.
  say(`tell alice go with b on ${c1}`);
  ok(await until(() => out.includes('Decker: Told Alice.')), 'a spoken answer is confirmed');
  const c = JSON.parse(board(null, 'user', 'read', c1));
  ok(c.thread.at(-1)?.by === 'user' && c.thread.at(-1)?.text === 'Go with B', '…and lands on the card as the user’s reply');
  ok(board('alice', 'inbox').includes('Go with B'), '…which the agent hears');
  { const s = await (await fetch(`http://127.0.0.1:${PORT}/api/state`, { headers: { 'x-card-mode-token': fs.readFileSync(path.join(DATA, 'token'), 'utf8').trim() } })).json();
    ok(s.deckerFocus?.card === c1 && s.deckerFocus.intent === 'reply', '…the card focused first, for a reply (following screens are on it as the message lands)'); }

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
  ok(await untilAsync(async () => (await focused()) === fc?.id), '…which Decker focuses as soon as it is made');
  say('start another agent, Ghost');
  ok(await until(() => out.includes('Decker: Starting Ghost in alpha.')), 'a name the user gives is used');
  ok(await until(() => prompts().some((p) => p.includes('Ghost, the agent you started in alpha, has not joined the board')), 6000), '…and an agent that never joins: after the timeout, the model is told');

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
  ok(await until(() => told(high)), 'two cards done at once, nothing being talked about: the higher-priority one is told');
  await sleep(QUIET * 2);
  ok(!told(low), '…alone: while it is being talked about, the other waits, even through silence');
  ok(!prompts().some((p) => /HELD|more (?:card|are) wait/.test(p)), '…and no count of waiting cards');
  const flags = () => prompts().filter((p) => p.includes(`A NEW CARD IS WAITING (you are on card ${high})`));
  ok(flags().length === 1 && !flags()[0].includes(`card ${low}`), '…the model hears once, after the quiet, that a card waits (not what it says)');
  // Talking holds it too; the model still only hears that a card waits.
  for (let i = 0; i < 3; i++) { say(`hmm ${i}`); await sleep(QUIET / 2); }
  ok(!told(low) && !prompts().some((p) => p.includes('THE USER SAYS: hmm') && (p.includes('EVENTS:') || p.includes(`card ${low} `))), 'while the user talks, no other card is told or given to the model');
  ok(prompts().filter((p) => p.includes('THE USER SAYS: hmm')).every((p) => p.includes('A NEW CARD IS WAITING')), '…each of their turns says a card waits');
  // Moving the card forward (a dismiss) goes straight on to the next one, no waiting.
  say(`dismiss ${high} now`);
  ok(await until(() => told(low), QUIET - 300), 'the current card dismissed: the next one comes at once');
  // "next": the next card at once, by priority.
  const third = board('alice', 'create', '--title', 'Third', '--done', 'finished', '--priority', '5');
  await sleep(500);
  ok(!told(third), 'a new card while on another: not told');
  say('next');
  ok(await until(() => told(third), QUIET - 300), '"next" brings it at once');
  // Skip: to the back, after the others; coming back to it opens with "Coming back to".
  const fourth = board('alice', 'create', '--title', 'Fourth', '--done', 'finished', '--priority', '6');
  await sleep(500);
  say(`skip ${third}`);
  ok(await until(() => told(fourth), QUIET - 300) && JSON.parse(board(null, 'user', 'read', third)).dismissed !== true, 'skip: the next card comes, the skipped one stays open');
  say(`dismiss ${fourth} too`);
  const timesTold = (id) => stamped.filter(([, l]) => l.includes(`News on ${id}.`)).length;
  // Only skipped cards are left: Low ("next" skipped it) and Third. By priority among them (Third is P5, Low P7).
  ok(await until(() => timesTold(third) === 2, QUIET), 'once the others are done, the skipped cards come back (by priority among them)');
  ok(prompts().some((p) => p.includes(`card ${third}`) && p.includes('still open: the user heard it earlier') && p.includes('open with "Coming back to"')), '…with the model told to open with "Coming back to" and what they heard');
  ok(timesTold(low) === 1, '…Low, skipped with "next", still waits');
  say(`dismiss ${low} as well`); // another card than the one being talked about: no moving on
  await until(() => prompts().some((p) => p.includes(`dismiss ${low}`)));
  await sleep(QUIET);
  ok(timesTold(third) === 2, '…and dismissing another card mid-card does not move on');
  // "Next" takes the head of the queue, heard before or not (it once said nothing was waiting, with a heard card open).
  const fifth = board('alice', 'create', '--title', 'Fifth', '--done', 'finished', '--priority', '5');
  await sleep(500);
  say('next');
  ok(await until(() => timesTold(fifth) === 1, QUIET), '"next": the new card, the one the user was on going to the back');
  say('next');
  ok(await until(() => timesTold(third) === 3, QUIET), '"next" again: the card they heard before, at the head now, told again');
  ok(prompts().filter((p) => p.includes('THE USER SAYS: next') && p.includes(`card ${third}`)).at(-1)?.includes('open with "Coming back to"'), '…opening with "Coming back to"');
  say(`dismiss ${fifth} quietly`); // another card than the one being talked about: no moving on
  await until(() => prompts().some((p) => p.includes(`dismiss ${fifth}`)));
  await sleep(QUIET);
  // Snooze: hidden from list_cards, back as news when it wakes.
  say(`snooze ${third}`);
  ok(await until(() => out.includes('Decker: Snoozed it.')) && JSON.parse(board(null, 'user', 'read', third)).snoozedUntil, 'snooze: the card is snoozed');
  say("what's new");
  await until(() => prompts().some((p) => p.startsWith('TOOL RESULTS') && p.includes('list_cards')));
  const listed = prompts().filter((p) => p.startsWith('TOOL RESULTS') && p.includes('list_cards')).at(-1);
  ok(listed && !listed.includes(third), '…left out of list_cards');
  ok(await until(() => timesTold(third) === 4, 8000) && prompts().some((p) => p.includes(`card ${third}`) && p.includes('back from snooze')), '…and when it wakes, it is news again');
  // More details: a question to the agent, off the card; its answer is said in its part.
  const threadLen = JSON.parse(board(null, 'user', 'read', third)).thread.length;
  say(`tell me more about ${third}`);
  ok(await until(() => out.includes('Decker: Asked Alice.')), 'more details: Decker asks the agent');
  const q = JSON.parse(board('alice', 'inbox')).events.find((e) => e.type === 'message' && e.from === 'decker');
  ok(q && q.fromName === 'Decker' && q.text.includes('What else is there?') && q.text.includes(third) && q.text.includes('board message decker'), '…in its inbox, off the card, told how to answer');
  ok(JSON.parse(board(null, 'user', 'read', third)).thread.length === threadLen, '…the card thread untouched');
  board('alice', 'message', 'decker', 'It was trickier than it looked.');
  ok(await until(() => out.includes('Alice: Alice says: It was trickier than it looked.')), "…and the agent's answer is said in its part");
  // Each way of moving the card forward: a short confirmation, then the next card in the queue, unasked.
  const ca = board('alice', 'create', '--title', 'Queue A', '--done', 'finished', '--priority', '5');
  const cb = board('alice', 'create', '--title', 'Queue B', '--done', 'finished', '--priority', '5');
  const cc = board('alice', 'create', '--title', 'Queue C', '--done', 'finished', '--priority', '5');
  await sleep(800);
  const after = (said, id, n) => until(() => { const i = stamped.findLastIndex(([, l]) => l.includes(said)); return i >= 0 && timesTold(id) === n && stamped.findLastIndex(([, l]) => l.includes(`News on ${id}.`)) > i; }, QUIET + 2000);
  say(`summarize ${third}`);
  ok(await after('Asked Alice to summarize it.', ca, 1), 'summarize: confirmed, then the next card, without "next"');
  say(`tell alice go with b on ${ca}`);
  ok(await after('Told Alice.', cb, 1), 'reply: confirmed, then the next card');
  say(`skip ${cb}`);
  ok(await after('Skipped it.', cc, 1), 'skip: confirmed, then the next card');
  say(`dismiss ${cc} for good`);
  ok(await after('Dismissed the last one.', cb, 2), 'dismiss: confirmed, then the next card (the skipped one; the summarized one is with its agent)');
  // An aside in the middle of a card is no skip: done, confirmed, and back to the card, in the same reply.
  const before2 = stamped.length;
  say('aside start a topic with alice');
  ok(await until(() => stamped.slice(before2).some(([, l]) => l.includes('Back to the card you were on.'))), 'an aside: confirmed, then "Back to" the card, in the same reply');
  const asideAt = stamped.slice(before2).findIndex(([, l]) => l.includes('Started the card.'));
  ok(asideAt >= 0 && stamped[before2 + asideAt + 1]?.[1].includes('Back to the card you were on.'), '…straight after the confirmation');
  ok(prompts().find((p) => p.includes('THE USER SAYS: aside'))?.includes(`(You are on card ${cb}.)`), '…the model knowing which card that is');
  await sleep(QUIET);
  ok(!stamped.slice(before2).some(([, l]) => l.includes('News on')), '…and no other card comes up: the card was not skipped');
  // Finding and adding a project: ask_helper returns at once; the helper's answer arrives as an event Decker acts on
  // (add_project, which the board checks); a helper that takes too long comes back as a time-out.
  fs.mkdirSync(path.join(DATA, 'laser-printer'));
  fs.writeFileSync(path.join(DATA, 'laser-printer', 'README.md'), '# Laser printer\n');
  say('find the laser printer project');
  ok(await until(() => out.includes('Decker: Asked the helper.')), 'ask_helper: confirmed at once');
  ok(await until(() => out.includes('Decker: Added laser-printer.'), 8000), "…its answer arrives as an event, and Decker adds the project it names");
  ok(prompts().some((p) => p.includes('THE HELPER ANSWERS your question "Where is the laser printer project?"')), '…tagged as the helper\'s answer to that question');
  ok(fs.readFileSync(path.join(DATA, 'helper-cwd'), 'utf8').trim() === fs.realpathSync(path.join(DATA, 'helpers')), '…the helper ran in the helpers folder (made for it)');
  { const s = await (await fetch(`http://127.0.0.1:${PORT}/api/state`, { headers: { 'x-card-mode-token': fs.readFileSync(path.join(DATA, 'token'), 'utf8').trim() } })).json();
    ok(s.projects?.['laser-printer']?.dir === path.join(DATA, 'laser-printer'), '…on the board, in its folder'); }
  say(`add project ${path.join(DATA, 'laser-printer')} as laser two`);
  ok(await until(() => out.includes('Decker: Refused: ') && out.includes('is already the project laser-printer')), 'add_project: a folder that is a project already is refused, with the reason');
  fs.mkdirSync(path.join(DATA, 'empty'));
  say(`add project ${path.join(DATA, 'empty')} as empty one`);
  ok(await until(() => out.includes("doesn't look like a project")), '…and one that does not look like a project');
  say('find the slow project');
  ok(await until(() => prompts().some((p) => p.includes('THE HELPER TIMED OUT on your question "be slow"')), 8000) && await until(() => out.includes('Decker: The helper timed out.')), 'a helper that takes too long: Decker hears it timed out');

  // One bad tool fails alone: the good one in the same reply runs; the model hears what ran and what failed (with
  // the bad one's usage), and nothing of the first reply is spoken.
  decker.kill();
  await sleep(200);
  out = '';
  const fresh = (wps = '0', extra = {}) => {
    const d = spawn(process.execPath, [path.join(ROOT, 'decker/decker.mjs'), '--text'], {
      env: { ...env, DECKER_MODEL_CMD: path.join(ROOT, 'decker/test/fake-model.mjs'), FAKE_LOG: LOG, DECKER_SETTLE_MS: '300', DECKER_QUIET_MS: '0', DECKER_TEXT_WPS: wps, ...extra },
      stdio: ['pipe', 'pipe', 'pipe', 'ipc'] });
    d.stdout.on('data', (x) => { out += x; });
    return d;
  };
  decker = fresh();
  await sleep(500);
  const ob = board('alice', 'create', '--title', 'One bad', '--needs-you', 'Fine?');
  await until(() => out.includes('A card needs you.'));
  decker.stdin.write(`one bad tool ${ob}\n`);
  ok(await until(() => out.includes('Decker: Told Alice fine on that card.')), 'one bad tool in a reply: the model replies again');
  ok(JSON.parse(board(null, 'user', 'read', ob)).thread.at(-1)?.text === 'Fine', '…the good one (the reply) ran');
  const obp = prompts().filter((p) => p.includes('FAILED (not done):\n- dismiss c99999')).at(-1);
  ok(obp && obp.startsWith('DONE: replied on') && obp.includes('Its usage: {"tool": "dismiss", "card": "<id>"}') && obp.includes('Nothing you said was spoken'), '…told what ran, what failed with its usage, and that nothing was spoken');
  ok(!out.includes('Decker: Done both.'), '…and the first reply\'s "say" was never spoken');

  // The dismiss guard: a dismiss the user didn't ask for is refused; "yes" to "Dismiss it?" dismisses.
  const dg = board('alice', 'create', '--title', 'Guarded', '--done', 'finished');
  await sleep(800);
  decker.stdin.write(`thanks for ${dg}\n`);
  ok(await until(() => out.includes('Decker: Dismiss it?')), 'a dismiss the user never asked for: refused, and Decker asks "Dismiss it?"');
  ok(JSON.parse(board(null, 'user', 'read', dg)).dismissed !== true, '…the card stays');
  ok(prompts().some((p) => p.includes(`NOTHING WAS DONE: the user did not ask to dismiss ${dg}. Ask "Dismiss it?"`)), '…the model told why');
  await sleep(300);
  decker.stdin.write(`yes ${dg}\n`);
  ok(await until(() => JSON.parse(board(null, 'user', 'read', dg)).dismissed === true), '"yes" right after "Dismiss it?": dismissed');

  // The stop handshake (what the board does before a restart): speech cut by the stop is saved, and the next Decker
  // says it restarted mid-sentence, with what was heard.
  decker.kill();
  await sleep(200);
  out = '';
  decker = fresh('10');
  await sleep(500);
  decker.stdin.write('read it long\n');
  await until(() => out.includes('three'));
  let ready = false;
  decker.on('message', (m) => { if (m?.readyToStop) ready = true; });
  let gone = false; decker.on('exit', () => { gone = true; });
  decker.send({ prepareStop: true, deadlineMs: 1800 });
  ok(await until(() => ready && gone, 6000), 'prepareStop: Decker answers readyToStop and leaves');
  const saved = JSON.parse(fs.readFileSync(path.join(DATA, 'decker', 'restart.json'), 'utf8'));
  ok(saved.cut && /\*INTERRUPTED\*/.test(saved.cut.heard) && /twenty/.test(saved.cut.unheard), '…the speech it was cut off in, saved: what was heard, what was not');
  ok(fs.existsSync(path.join(DATA, 'decker', 'exited.json')), '…and when it left');
  const before3 = prompts().length;
  decker = fresh('0');
  ok(await until(() => out.includes('Decker: Where was I. Picking up.')), 'the next Decker speaks first: it restarted mid-sentence');
  const rp = prompts().slice(before3).find((p) => p.includes('YOU RESTARTED mid-sentence'));
  ok(rp && /they heard ".*\*INTERRUPTED\*", not ".*twenty"/.test(rp), '…told what the user heard and what they did not');
  ok(!fs.existsSync(path.join(DATA, 'decker', 'restart.json')), '…and the saved state is used once');

  // A turn still thinking finishes before the stop; words the user says meanwhile are saved and replayed next time.
  await sleep(500);
  ready = false; gone = false;
  decker.on('message', (m) => { if (m?.readyToStop) ready = true; });
  decker.on('exit', () => { gone = true; });
  const n0 = prompts().length;
  decker.stdin.write('slow thought\n');
  await until(() => prompts().length > n0);
  decker.send({ prepareStop: true, deadlineMs: 8000 });
  await sleep(200);
  decker.stdin.write('and another thing\n');
  ok(await until(() => ready && gone, 8000), 'a stop while the model thinks: it waits for the turn, then leaves');
  ok(!prompts().slice(n0).some((p) => p.includes('THE USER SAYS: and another thing')), '…no new turn started while stopping');
  ok(JSON.parse(fs.readFileSync(path.join(DATA, 'decker', 'restart.json'), 'utf8')).words.includes('and another thing'), '…the words said meanwhile, saved');
  const n1 = prompts().length;
  decker = fresh('0');
  ok(await until(() => prompts().slice(n1).some((p) => p.includes('THE USER SAYS: and another thing'))), 'the next Decker replays them as a turn at once');
} finally {
  decker?.kill();
  server.kill();
  if (process.env.KEEP) console.log(DATA); else fs.rmSync(DATA, { recursive: true, force: true });
}
console.log(failures ? `${failures} failed` : 'all passed');
process.exit(failures ? 1 : 0);
