#!/usr/bin/env node
// Decker with Voice Operator, end to end: the board runs it unless the `deckerMuted` setting is on (muting stops it); it registers
// with a fake Voice Operator (fake-voice-operator.mjs) under its trigger word, never taking the microphone;
// speaks in Decker's one voice; hears transcripts; a cut-in stops its speech at the moment the user
// began and the model is told what was heard; with the speaker off news waits, and coming back it catches up.
import { spawn, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { fakeVoiceOperator } from './fake-voice-operator.mjs';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const PORT = 48295;
const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'card-mode-decker-voice-'));
const LOG = path.join(DATA, 'fake-model.jsonl');
const vo = await fakeVoiceOperator(DATA, { taken: { docker: 'someone' } });
fs.writeFileSync(path.join(DATA, 'config.json'), JSON.stringify({ deckerMuted: true })); // muted until the test unmutes it
const env = { ...process.env, BOARD_PORT: String(PORT), BOARD_DATA: DATA, CLAUDE_SESSION_ID: '', CLAUDE_CODE_SESSION_ID: '', VOICEOP_DISCOVERY: vo.discovery,
  DECKER_MODEL_CMD: path.join(ROOT, 'decker/test/fake-model.mjs'), FAKE_LOG: LOG, DECKER_SETTLE_MS: '300', DECKER_QUIET_MS: '0', DECKER_HANDS_FREE_POLL_MS: '100' };
let failures = 0;
const ok = (cond, what) => { console.log(`${cond ? 'ok  ' : 'FAIL'} ${what}`); if (!cond) failures++; };
const board = (agent, ...args) => execFileSync(process.execPath, [path.join(ROOT, 'tools/board.mjs'), ...args], { env: { ...env, BOARD_AGENT: agent ?? '' }, encoding: 'utf8' }).trim();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const prompts = () => { try { return fs.readFileSync(LOG, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l).prompt); } catch { return []; } };
const until = async (cond, ms = 8000) => { for (let t = 0; t < ms && !cond(); t += 50) await sleep(50); return cond(); };
const token = () => fs.readFileSync(path.join(DATA, 'token'), 'utf8').trim();
const setting = (key, value) => fetch(`http://127.0.0.1:${PORT}/api/settings`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-card-mode-token': token() }, body: JSON.stringify({ key, value }) });
const pidFile = path.join(DATA, 'decker', 'decker.pid');
// Why the page is told Decker can't be heard (state.deckerAway), polled until it is `want`.
const awayIs = async (want, ms = 8000) => { let got; for (let t = 0; t < ms; t += 50) { got = (await (await fetch(`http://127.0.0.1:${PORT}/api/state`, { headers: { 'x-card-mode-token': token() } })).json()).deckerAway; if (got === want) return true; await sleep(50); } console.log(`     (deckerAway: ${JSON.stringify(got)})`); return false; };
const spoken = (b) => b.parts.map((p) => p.text).join(' ');

const server = spawn(process.execPath, [path.join(ROOT, 'server.mjs')], { env, stdio: 'ignore' });
try {
  for (let i = 0; i < 50; i++) { try { await fetch(`http://127.0.0.1:${PORT}/`); break; } catch { await sleep(100); } }
  board(null, 'register', '--name', 'Alice');
  ok(!vo.hellos.length, 'Decker is off while muted');
  await setting('deckerMuted', false);
  ok(await until(() => vo.connected()), 'unmuted: the board starts Decker, and it registers with Voice Operator');
  ok(await awayIs(null), '…and the page is told it can be heard (deckerAway null)');
  const hello = vo.hellos.at(-1);
  ok(hello.client === 'decker' && hello.trigger === 'decker' && hello.aliases.includes('dekker') && hello.description, '…as "decker", with its mishearings and a description');
  ok(vo.hellos.length >= 2 && vo.hellos[0].aliases.includes('docker') && !hello.aliases.includes('docker'), '…dropping an alias another client already has');
  ok(fs.existsSync(pidFile), 'it runs as one process (decker.pid)');

  // A card that needs the user: spoken through Voice Operator, all in Decker's voice.
  const c1 = board('alice', 'create', '--title', 'Pick a colour', '--needs-you', 'Red or blue?');
  ok(await until(() => vo.speeches.length >= 1), 'a card that needs the user: Decker speaks up');
  const s1 = vo.speeches[0];
  ok(s1.client === 'decker' && hello.voice === 'af_bella' && s1.parts.every((p) => p.voice === 'af_bella') && /^Alice says: /.test(s1.parts[1].text), '…tagged as Decker, every part in its one voice (af_bella), Alice\'s introduced by name');
  await until(() => prompts().length >= 1 && vo.speeches.length >= 1, 3000);
  await sleep(1500); // let it finish playing

  // A transcript: the user's words, without the trigger word.
  vo.say(`Decker, tell alice go with b on ${c1}`);
  ok(await until(() => vo.speeches.some((b) => spoken(b) === 'Told Alice.')), 'a transcript reaches Decker and it answers');
  ok(JSON.parse(board(null, 'user', 'read', c1)).thread.at(-1)?.text === 'Go with B', '…and the reply lands on the card');

  // Cut off: stopped as of when the user began; the model told what was heard.
  await sleep(500);
  const n = vo.speeches.length;
  vo.say('read it long');
  await until(() => vo.speeches.length > n);
  await sleep(1200);
  vo.cutIn(200);
  ok(await until(() => vo.deletes.length >= 1), 'a cut-in stops the speech');
  ok(Math.abs(vo.deletes[0].at - (Date.now() - 200)) < 1500, '…as of when the user began talking (heard_until)');
  vo.say('stop');
  await sleep(500);
  vo.say('what was that');
  ok(await until(() => prompts().some((p) => p.includes('THE USER CUT YOU OFF'))), 'the next turn says the user cut it off');
  const cut = prompts().find((p) => p.includes('THE USER CUT YOU OFF'));
  ok(/They heard: "Here is a long one\. Alice says: .*\*INTERRUPTED\*"/.test(cut) && /did not hear: ".*twenty"/.test(cut), '…with what they heard and what they did not');
  ok(cut.includes('The user said "stop" and you stopped talking') && !prompts().some((p) => p.includes('THE USER SAYS: stop')), '"stop" just stops it: no turn of its own');

  // Speaker off: news waits; back on: a catch-up.
  await sleep(1500);
  vo.speaker(false);
  ok(await awayIs("Voice Operator's speaker is off"), 'speaker off: the page is told Decker can\'t be heard, and why');
  const before = vo.speeches.length;
  const wa = board('alice', 'create', '--title', 'While away', '--needs-you', 'Ship it?');
  await sleep(1500);
  ok(vo.speeches.length === before, 'with the speaker off, news waits');
  vo.speaker(true);
  ok(await awayIs(null), '…and when it can be again');
  ok(await until(() => vo.speeches.length > before), 'speaker back on: the news is spoken (nothing being talked about after the cut-off)');

  // Hands-free off everywhere (no sessions in /v1/status): nobody listening, so news waits; a session starts: spoken.
  // Done with that card (by voice), so nothing is being talked about.
  await sleep(1500);
  const beforeDismiss = vo.speeches.length;
  vo.say(`dismiss ${wa}`);
  await until(() => vo.speeches.length > beforeDismiss);
  await sleep(1500);
  vo.handsFree = [];
  ok(await awayIs('hands-free is off everywhere'), 'hands-free off everywhere: the page is told');
  const beforeHf = vo.speeches.length;
  const h1 = board('alice', 'create', '--title', 'Nobody listening', '--needs-you', 'Merge it?');
  const h2 = board('alice', 'create', '--title', 'Nobody listening either', '--needs-you', 'Tag it?');
  await sleep(1500);
  ok(vo.speeches.length === beforeHf, 'with hands-free off, news waits');
  const promptsHf = prompts().length;
  vo.handsFree = [{ source: 'phone', client: 'operator' }];
  ok(await until(() => vo.speeches.length > beforeHf), 'a hands-free session starts: the news is spoken');
  const backTurn = prompts().slice(promptsHf).find((p) => p.includes('THE USER IS BACK'));
  ok(backTurn && backTurn.includes(h1) !== backTurn.includes(h2), '…one card, not the backlog (the queue rules)');
  const jl = () => { try { return fs.readFileSync(path.join(DATA, 'decker', 'log.jsonl'), 'utf8'); } catch { return ''; } };
  ok(jl().includes('"hands-free is off"'), '…and log.jsonl has the away and back');

  // Voice Operator restarting: a dropped connection that comes back within the grace is not "went away".
  const deckerLog = () => { try { return fs.readFileSync(path.join(DATA, 'decker', 'decker.log'), 'utf8'); } catch { return ''; } };
  const logBefore = deckerLog().length, hellosBefore = vo.hellos.length;
  vo.drop();
  ok(await until(() => vo.hellos.length > hellosBefore && vo.connected()), 'a dropped connection: Decker reconnects');
  await sleep(500);
  ok(!deckerLog().slice(logBefore).includes('went away'), '…without taking Voice Operator for gone (it may only be restarting)');

  // The user spoke and no words were caught: an empty transcript that cut nothing off (older Voice Operator), or one
  // flagged unheard. Decker says so, with no turn; the record says "(unheard)".
  await sleep(1500);
  const conv = () => fs.readFileSync(path.join(DATA, 'decker', 'conversation.jsonl'), 'utf8');
  const sorry = () => vo.speeches.filter((b) => spoken(b).startsWith("Sorry, I didn't catch that.")).length;
  const p0 = prompts().length;
  vo.send({ type: 'transcript', text: '', body: '', trigger: null, interrupted: false, reason: 'silence', command: null });
  ok(await until(() => sorry() === 1), "an empty transcript: \"Sorry, I didn't catch that.\"");
  await sleep(1200);
  vo.send({ type: 'transcript', text: '', body: '', trigger: null, interrupted: false, reason: 'silence', command: null, unheard: true, speechMs: 640 });
  ok(await until(() => sorry() === 2), '…and one Voice Operator flags unheard');
  ok(prompts().length === p0, '…with no turn for the model');
  ok((conv().match(/"\(unheard\)"/g) ?? []).length === 2, '…and "(unheard)" in the conversation record');

  // Deploying Decker changes: board decker restart stops it with the handshake and starts it again; coming back so
  // soon is a restart, not "the user is back".
  await sleep(1500);
  const oldPid = Number(fs.readFileSync(pidFile, 'utf8'));
  const p1 = prompts().length, hellos1 = vo.hellos.length;
  const said = board(null, 'decker', 'restart');
  ok(/Decker restarted \(pid \d+ → \d+\)/.test(said), `board decker restart (${said})`);
  ok(await until(() => vo.hellos.length > hellos1 && vo.connected() && Number(fs.readFileSync(pidFile, 'utf8')) !== oldPid), '…a new Decker, connected again');
  ok(fs.readFileSync(path.join(DATA, 'decker', 'log.jsonl'), 'utf8').includes('"saved-for-restart"'), '…the old one saved its state first (the handshake, not a kill)');
  ok(fs.readFileSync(path.join(DATA, 'events.log'), 'utf8').includes('decker saved what it was in the middle of'), '…and answered readyToStop');
  await sleep(1000);
  ok(!prompts().slice(p1).some((p) => p.includes('THE USER IS BACK')), '…and coming back so soon is not "the user is back"');

  // Muted: the board stops it.
  const pid = Number(fs.readFileSync(pidFile, 'utf8'));
  await setting('deckerMuted', true);
  ok(await until(() => { try { process.kill(pid, 0); return false; } catch { return true; } }), 'muted: Decker stops');
  ok(fs.readFileSync(path.join(DATA, 'events.log'), 'utf8').includes('decker stopped (muted)'), '…and events.log says so');
  ok(fs.readFileSync(path.join(DATA, 'events.log'), 'utf8').includes('decker: asked to stop (muted)'), '…by the handshake, not a kill');

  // Unmuted with hands-free off: Voice Operator connects (speaker on) before the hands-free check, yet the page is
  // never told Decker can be heard in between (the bar's buttons would flash bright).
  vo.handsFree = [];
  const seen = [], ac = new AbortController();
  const events = await fetch(`http://127.0.0.1:${PORT}/api/events?t=${token()}`, { signal: ac.signal });
  (async () => { let buf = ''; try { for await (const chunk of events.body) { buf += Buffer.from(chunk).toString();
    for (let i; (i = buf.indexOf('\n\n')) >= 0; buf = buf.slice(i + 2)) { const d = buf.slice(0, i).split('\n').find((l) => l.startsWith('data: ')); if (d) { try { const j = JSON.parse(d.slice(6)); if (j.settings) seen.push(j); } catch {} } } } } catch {} })();
  await until(() => seen.length > 0);
  const from = seen.length, hellos = vo.hellos.length;
  await setting('deckerMuted', false);
  ok(await until(() => vo.hellos.length > hellos) && await awayIs('hands-free is off everywhere'), 'unmuted with hands-free off: Decker reconnects and says hands-free is off');
  await sleep(500);
  const unmuted = seen.slice(from).filter((x) => x.settings.deckerMuted === false);
  ok(unmuted.length > 0 && unmuted.every((x) => x.deckerAway), `…never "can be heard" on the way (${unmuted.map((x) => JSON.stringify(x.deckerAway)).join(' → ')})`);
  ac.abort();
  await setting('deckerMuted', true);
} finally {
  await setting('deckerMuted', true).catch(() => {});
  server.kill();
  vo.close();
  await sleep(200);
  fs.rmSync(DATA, { recursive: true, force: true });
}
console.log(failures ? `${failures} failed` : 'all passed');
process.exit(failures ? 1 : 0);
