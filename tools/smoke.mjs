#!/usr/bin/env node
// End-to-end check of the board and its agent CLI, on a private board (its own port and data
// folder), so it never touches the real one.   node tools/smoke.mjs
import { spawn, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const PORT = 48299;
const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'card-mode-smoke-'));
// The board names agents it starts with Claude; here a stand-in answers with the next line of $DATA/names (empty:
// no answer) and logs each prompt to names.log.
const NAMES = path.join(DATA, 'names');
fs.writeFileSync(path.join(DATA, 'namer'), `#!${process.execPath}
const fs = require('fs'), f = ${JSON.stringify(NAMES)};
fs.appendFileSync(f + '.log', JSON.stringify(process.argv[2]) + '\\n');
const l = fs.existsSync(f) ? fs.readFileSync(f, 'utf8').split('\\n').filter(Boolean) : [];
console.log(l.shift() ?? ''); fs.writeFileSync(f, l.join('\\n'));
`, { mode: 0o755 });
fs.writeFileSync(path.join(DATA, 'iconer'), `#!${process.execPath}
const fs = require('fs'), f = ${JSON.stringify(path.join(DATA, 'iconreply'))};
fs.appendFileSync(f + '.log', JSON.stringify({ prompt: process.argv[2], cwd: process.cwd() }) + '\\n');
process.stdout.write(fs.existsSync(f) ? fs.readFileSync(f, 'utf8') : '');
`, { mode: 0o755 });
// Decker runs unless muted; muted here (it gets its own board at the end), and never near the real Voice Operator.
fs.writeFileSync(path.join(DATA, 'config.json'), JSON.stringify({ deckerMuted: true }));
const NO_VOICEOP = { VOICEOP_DISCOVERY: path.join(DATA, 'no-voice-operator.json'), DECKER_MODEL_CMD: '/usr/bin/false' };
const env = { ...process.env, ...NO_VOICEOP, BOARD_PORT: String(PORT), BOARD_DATA: DATA, CLAUDE_SESSION_ID: '', CLAUDE_CODE_SESSION_ID: '', BOARD_ASKING_LAPSE_MS: '1500', BOARD_AUTO_COMPACT_BACKOFF_MS: '1200', BOARD_SNOOZE_CHECK_MS: '300', BOARD_NAME_CMD: path.join(DATA, 'namer'), BOARD_ICON_CMD: path.join(DATA, 'iconer') }; // several test agents from one session: no renames
const base = `http://127.0.0.1:${PORT}`;
let failures = 0;
const ok = (cond, what) => { console.log(`${cond ? 'ok  ' : 'FAIL'} ${what}`); if (!cond) failures++; };
const board = (agent, ...args) => {
  try { return execFileSync(process.execPath, [path.join(ROOT, 'tools/board.mjs'), ...args], { env: { ...env, BOARD_AGENT: agent ?? '' }, encoding: 'utf8' }).trim(); }
  catch (e) { return { failed: true, err: String(e.stderr || e.message) }; }
};
const token = () => fs.readFileSync(path.join(DATA, 'token'), 'utf8').trim();
const authed = (init = {}) => ({ ...init, headers: { ...(init.headers || {}), 'x-card-mode-token': token() } });
const post = (p, b) => fetch(base + p, authed({ method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(b) }));
const card = async (id) => (await (await fetch(base + '/api/agent/cards', authed())).json()).find((c) => c.id === id);
const state = async () => (await fetch(base + '/api/state', authed())).json();

const server = spawn(process.execPath, [path.join(ROOT, 'server.mjs')], { env, stdio: 'ignore' });
try {
  for (let i = 0; i < 50; i++) { try { await fetch(base + '/'); break; } catch { await new Promise((r) => setTimeout(r, 100)); } }

  // The token: nothing on the API without it, so a web page can't post as the user or read the board
  ok((fs.statSync(path.join(DATA, 'token')).mode & 0o777) === 0o600, 'the token file is private (600)');
  ok((await fetch(base + '/api/state')).status === 401, 'the API refuses a request without the token');
  ok((await fetch(base + '/api/user/new', { method: 'POST', body: '{"text":"x","agent":"a"}' })).status === 401, '…including posting as the user');
  ok((await fetch(base + '/api/state?t=wrong')).status === 401, '…and with a wrong one');
  ok((await fetch(`${base}/api/state?t=${token()}`)).status === 200, 'the token works as ?t= (for the event stream)');
  ok((await fetch(base + '/')).status === 200, 'the page itself needs no token');
  ok((await post('/api/agent/__proto__/c1', {})).status === 404, 'no prototype lookups as actions');
  ok(String(board(null, 'url', '--agent', 'alice')).startsWith(`${base}/?t=${token()}&agent=alice`), 'board url gives the link with the token');

  // Settings → Voice → Decker transcript: conversation.jsonl a page at a time, newest page first, each in order
  {
    const tx = async (q = '') => (await fetch(`${base}/api/user/decker/transcript${q}`, authed())).json();
    ok((await fetch(base + '/api/user/decker/transcript')).status === 401, 'the Decker transcript needs the token');
    const none = await tx();
    ok(none.total === 0 && none.items.length === 0 && !none.older && !none.newer, '…and with no conversation yet it is empty');
    fs.mkdirSync(path.join(DATA, 'decker'), { recursive: true });
    const lines = Array.from({ length: 25 }, (_, i) => JSON.stringify({ at: new Date(Date.UTC(2026, 11, 20, 10, i)).toISOString(), role: i % 2 ? 'decker' : 'user', text: `line ${i}` }));
    lines.splice(5, 0, 'not json');
    fs.writeFileSync(path.join(DATA, 'decker', 'conversation.jsonl'), lines.join('\n') + '\n');
    const p1 = await tx();
    ok(p1.total === 25 && p1.items.length === 10 && p1.items[0].index === 15 && p1.items[9].text === 'line 24' && p1.older && !p1.newer,
      'the newest page is the last 10, oldest first, with older ones (a bad line skipped)');
    ok(p1.items[0].role === 'decker' && typeof p1.items[0].at === 'string', '…each with who said it and when');
    const p3 = await tx('?before=5&limit=10');
    ok(p3.items.length === 5 && p3.items[0].index === 0 && !p3.older && p3.newer, 'the oldest page holds what is left, with newer ones');
    ok((await tx('?limit=1000')).items.length === 25 && (await tx('?before=999')).items.length === 10, '…limit is capped, and before past the end is the newest');
    fs.appendFileSync(path.join(DATA, 'decker', 'conversation.jsonl'), JSON.stringify({ at: new Date().toISOString(), role: 'decker', text: 'new *INTERRUPTED*' }) + '\n');
    const p4 = await tx();
    ok(p4.total === 26 && p4.items.at(-1).text === 'new *INTERRUPTED*', 'a line appended later shows up');
  }

  // Settings and identity
  const info = await (await fetch(base + '/api/info', authed())).json();
  ok(info.root === ROOT && typeof info.version === 'string', '/api/info names the code the server runs');
  ok((await post('/api/settings', { key: 'nope', value: true })).status === 400, 'unknown settings are refused');
  ok((await post('/api/settings', { key: 'cardIcons', value: 'yes' })).status === 400, 'settings take true/false only');
  const st = await (await fetch(base + '/api/settings', authed())).json();
  ok(st.settings.some((x) => x.key === 'lan') && st.settings.some((x) => x.key === 'cardIcons'), 'the settings list lan and cardIcons');
  ok(st.settings.find((x) => x.key === 'deckerMuted')?.value === true && st.settings.find((x) => x.key === 'followOff')?.value === false, 'the settings list deckerMuted and followOff');
  ok((await post('/api/settings', { key: 'lan', value: true })).status === 200, 'lan can be turned on');
  const conn = await (await fetch(base + '/api/connect', authed())).json();
  ok(conn.lan === true && conn.urls.every((u) => /^http:\/\/100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(u)), 'the phone links are tailnet addresses only, never the Wi-Fi');
  await post('/api/settings', { key: 'lan', value: false });
  ok((await fetch(base + '/manifest.webmanifest')).headers.get('content-type') === 'application/manifest+json', 'the web app manifest is served');

  // Projects
  ok((await post('/api/agent/project', { name: 'demo', svg: '<svg onload="x()"></svg>' })).status === 400, 'a project icon with a script hook is refused');
  ok((await post('/api/agent/project', { name: 'demo', svg: '<svg viewBox="0 0 24 24"><path d="M0 0h24v24z" fill="red"/></svg>' })).status === 200, 'a plain SVG project icon is taken');

  // Agents
  // Agents have only names: an old caller's --icon is ignored (a note on stderr), not an error, and nothing is served.
  ok(board(null, 'register', '--name', 'Alice', '--color', 'green', '--icon', path.join(DATA, 'no-such.png')) === 'alice', 'register Alice (an old --icon is ignored)');
  ok(board(null, 'register', '--name', 'Bob', '--color', 'purple') === 'bob', 'register Bob');
  ok((await post('/api/agent/register', { name: 'Alice', color: 'green', icon: 'iVBORw0KGgo=' })).status === 200 && !('icon' in (await state()).agents.alice)
    && !fs.existsSync(path.join(DATA, 'icons')) && (await fetch(`${base}/icons/alice.png?t=${token()}`)).status === 404, "an old client's icon field is ignored: no agent icons kept or served");
  ok(board(null, 'create', '--title', 'x', '--needs-you', 'Look at this?').failed, 'create without an agent is refused');

  // Cards and replies
  const a1 = board('alice', 'create', '--kind', 'question', '--title', 'Alice asks', '--needs-you', 'Look at this?');
  const b1 = board('bob', 'create', '--title', 'Bob reports', '--priority', '7', '--needs-you', 'Look at this?');
  ok(/^c\d+$/.test(a1) && /^c\d+$/.test(b1), 'agents create cards');
  ok(board('bob', 'create', '--title', 'too urgent', '--priority', '2', '--needs-you', 'Look at this?').failed, 'agents cannot pick P2 on their own');
  ok(typeof board('bob', 'create', '--title', 'urgent', '--priority', '2', '--user-asked', '--needs-you', 'Look at this?') === 'string', '…unless the user asked');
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

  // Decker's focus (/api/user/focus): the card it's talking about, broadcast to every page, in memory.
  ok((await state()).deckerFocus === undefined, 'no focus until Decker mentions a card');
  ok((await post('/api/user/focus', { card: 'c99999' })).status === 404, 'focusing a card that does not exist is refused');
  {
    const ctl = new AbortController();
    const stream = (await fetch(`${base}/api/events?t=${token()}`, { signal: ctl.signal })).body.getReader();
    let seen = '';
    const heard = (async () => { for (;;) { const { value, done } = await stream.read(); if (done) return false; seen += Buffer.from(value).toString();
      if (seen.split('\n').some((l) => l.startsWith('data: ') && JSON.parse(l.slice(6)).deckerFocus?.card === a1)) return true; } })();
    await new Promise((r) => setTimeout(r, 100));
    ok((await post('/api/user/focus', { card: a1 })).status === 200, 'Decker focuses a card');
    ok(await Promise.race([heard, new Promise((r) => setTimeout(() => r(false), 2000))]), '…and the live feed carries it to every page');
    ctl.abort();
  }
  const f1 = (await state()).deckerFocus;
  ok(f1?.card === a1 && !isNaN(Date.parse(f1.at)) && f1.age >= 0 && f1.sinceAge >= f1.age && Object.keys(f1).sort().join() === 'age,at,card,intent,sinceAge', '…with when, as ages (no clock to skew)');
  await new Promise((r) => setTimeout(r, 60));
  await post('/api/user/focus', { card: a1 });
  const f2 = (await state()).deckerFocus;
  ok(f2.at > f1.at && f2.sinceAge >= 60 && f2.age < 60, 'a repeat mention refreshes the time but keeps when it began (the lines close in once)');
  await post('/api/user/focus', { card: b1 });
  const f3 = (await state()).deckerFocus;
  ok(f3.card === b1 && f3.sinceAge === f3.age && f3.intent === 'mention', 'another card takes the focus, from scratch (a mention unless said)');
  ok((await post('/api/user/focus', { card: b1, intent: 'reply' })).status === 200 && (await state()).deckerFocus.intent === 'reply', 'a focus says why: reply (Decker is about to reply on it)');
  ok((await post('/api/user/focus', { card: b1, intent: 'sing' })).status === 400, '…one of mention, reply, dismiss');
  ok(!board('alice', 'inbox').includes('focus') && !board('bob', 'inbox').includes('focus'), 'agents are not told');
  ok((await state()).settings.followOff === false, 'Follow is on by default');
  ok((await post('/api/settings', { key: 'followOff', value: true })).status === 200 && (await state()).settings.followOff === true, 'Follow is one setting, shared by every page');
  await post('/api/settings', { key: 'followOff', value: false });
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
  board('alice', 'reply', a1, 'answering first', '--needs-you', 'Look at this?');
  ok((await card(a1)).waiting, 'a message the agent has not read keeps the card waiting');
  board('alice', 'inbox');                                  // …then reads "second"
  board('alice', 'reply', a1, 'answering second', '--needs-you', 'Look at this?');
  ok(!(await card(a1)).waiting, 'once the agent has read it and replied, the card is no longer waiting');

  // Updates fold the thread only up to the message they name
  board('bob', 'reply', b1, 'answer', '--needs-you', 'Look at this?');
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

  // Summarize clears a dismissal offer (the agent offers it again after, if it still fits)
  board('bob', 'propose', n.id, '--dismiss', '--reason', 'done here');
  ok((await card(n.id)).dismissProposal, 'a dismissal is on offer');
  await post(`/api/user/summarize/${n.id}`, {});
  ok(!(await card(n.id)).dismissProposal, 'Summarize takes the dismissal offer back');

  // A summary that covers only part of the thread leaves the card waiting on what you said after it
  const s1 = await (await post('/api/user/new', { text: 'first', agent: 'bob' })).json();
  board('bob', 'reply', s1.id, 'ok', '--done', 'x');
  await post(`/api/user/summarize/${s1.id}`, {});
  const sumThrough = (await card(s1.id)).thread.at(-1).id;
  await post(`/api/user/reply/${s1.id}`, { text: 'one more thing' });
  ok(board('bob', 'summarized', s1.id, 'summary', '--through', sumThrough).failed, 'a summary must say where the card stands');
  board('bob', 'summarized', s1.id, 'summary', '--through', sumThrough, '--needs-you', 'Which one?');
  ok((await card(s1.id)).waiting, 'a partial summary keeps the card waiting on your later message');
  ok((await card(s1.id)).needs === 'Which one?', '…and its needs-you ask shows at the card\'s foot');
  board('bob', 'summarized', s1.id, 'summary again', '--done', 'All settled');
  ok((await card(s1.id)).dismissProposal?.reason === 'All settled' && !(await card(s1.id)).needs, 'a summary --done proposes dismissal and clears the ask');

  // The user sets priorities on the page, 0–9, without telling the agent
  board('bob', 'inbox');
  await post(`/api/user/setPriority/${n.id}`, { priority: 0 });
  ok((await card(n.id)).priority === 0, 'the user can set P0');
  await post(`/api/user/setPriority/${n.id}`, { priority: 12 });
  ok((await card(n.id)).priority === 0, 'priorities above 9 are refused');
  ok(!board('bob', 'inbox').includes(n.id), 'the agent is not told about a priority change');
  ok((await card(n.id)).priorityLocked === true, 'a priority the user set is locked');
  ok(board('bob', 'propose', n.id, '--priority', '6').failed && (await card(n.id)).proposedPriority === null, 'the agent cannot propose a priority on a locked card');
  ok(!board('bob', 'propose', n.id, '--kind', 'decision').failed, '…but can still propose other changes');
  await post(`/api/user/unlockPriority/${n.id}`, {});
  ok((await card(n.id)).priorityLocked === false && (await card(n.id)).priority === 0, 'unlocking keeps the priority and drops the lock');
  ok(!board('bob', 'propose', n.id, '--priority', '6').failed, '…and the agent may propose one again');

  // The filter list's drag order: kept on the board for every browser, the agents not told
  ok(JSON.stringify((await state()).filterOrder) === '{"projects":[],"agents":{}}', 'the filter order starts empty');
  board('bob', 'inbox');
  ok((await post('/api/user/filterOrder', { projects: ['zeta', 'alpha', 'zeta'] })).status === 200, 'the user orders the projects');
  ok((await post('/api/user/filterOrder', { project: 'zeta', agents: ['bob', 'alice'] })).status === 200, '…and one project\'s agents');
  ok((await post('/api/user/filterOrder', { project: null, agents: ['carol'] })).status === 200, '…and the agents with no project');
  const fo = (await state()).filterOrder;
  ok(JSON.stringify(fo) === '{"projects":["zeta","alpha"],"agents":{"zeta":["bob","alice"],"":["carol"]}}', 'the order is in the state (duplicates dropped)');
  ok((await post('/api/user/filterOrder', { projects: 'zeta' })).status === 400, 'a malformed order is refused');
  ok((await post('/api/user/filterOrder', {})).status === 400, '…and an empty one');
  ok(JSON.parse(fs.readFileSync(path.join(DATA, 'board.json'), 'utf8')).filterOrder?.projects?.[0] === 'zeta', 'the order is saved with the board');
  ok(!board('bob', 'inbox').includes('filterOrder') && !board('alice', 'inbox').includes('zeta'), 'agents are not told about the order');

  // Context usage: the session's hooks module reports it; the page shows it in the agent filter
  ok(!('context' in (await state()).agents.alice), 'no context figure until the session reports one');
  ok((await post('/api/agent/context', { agent: 'alice', tokens: 125432 })).status === 200, 'a session reports its context usage');
  ok((await state()).agents.alice.context === 125432, '…and the state carries it on the agent');
  ok((await post('/api/agent/context', { agent: 'nobody', tokens: 5 })).status === 404, 'context for an unknown agent is refused');
  ok((await post('/api/agent/context', { agent: 'alice', tokens: 'lots' })).status === 400, '…and a figure that is not a number');
  ok((await fetch(base + '/api/agent/context', { method: 'POST', body: '{"agent":"alice","tokens":1}' })).status === 401, '…and a report without the token');

  // A prompt waiting in the agent's terminal: the session's hooks module says so; the agent shows as asking
  ok((await state()).agents.alice.status !== 'asking' && !('asking' in (await state()).agents.alice), 'not asking until the session says so');
  ok((await post('/api/agent/permission', { agent: 'alice', asking: true, tool: 'Bash', summary: 'rm -rf build' })).status === 200, 'a session says a permission prompt is up');
  { const a = (await state()).agents.alice;
    ok(a.status === 'asking' && a.asking?.tool === 'Bash' && a.asking?.summary === 'rm -rf build' && typeof a.asking?.since === 'string', '…the agent is asking, with the tool and what it would do'); }
  ok((await post('/api/agent/permission', { agent: 'nobody', asking: true, tool: 'Bash' })).status === 404, 'a prompt for an unknown agent is refused');
  ok((await post('/api/agent/permission', { agent: 'alice', asking: 'yes' })).status === 400, '…and one that is not true/false');
  ok((await fetch(base + '/api/agent/permission', { method: 'POST', body: '{"agent":"alice","asking":false}' })).status === 401, '…and one without the token');
  ok((await post('/api/agent/permission', { agent: 'alice', asking: false })).status === 200 && (await state()).agents.alice.status !== 'asking' && !('asking' in (await state()).agents.alice), 'answered: no longer asking');
  await post('/api/agent/permission', { agent: 'alice', asking: true, tool: 'mcp__computer-use__request_access', summary: 'System Settings' });
  await new Promise((r) => setTimeout(r, 1700));
  ok((await state()).agents.alice.status !== 'asking', 'a prompt the session stops repeating lapses');
  ok(/alice is asking for permission: Bash \(rm -rf build\)/.test(fs.readFileSync(path.join(DATA, 'events.log'), 'utf8')) && /alice stopped asking for permission \(Bash/.test(fs.readFileSync(path.join(DATA, 'events.log'), 'utf8')), 'events.log says when it asked and stopped');

  // Compacting from the board: the page asks, the session's hooks module polls, starts, reports
  const pollCompact = async (k) => (await (await fetch(`${base}/api/agent/compact?agent=${k}`, authed())).json()).request;
  ok((await pollCompact('alice')) === null, 'no compact waiting until the user asks');
  ok((await fetch(base + '/api/user/compact/alice', { method: 'POST', body: '{}' })).status === 401, 'asking for a compact needs the token');
  ok((await post('/api/user/compact/nobody', {})).status === 404, '…and a known agent');
  const compactAsked = await (await post('/api/user/compact/alice', {})).json();
  ok((await state()).agents.alice.compact === 'queued', 'a compact asked for shows as queued on the agent');
  ok((await pollCompact('alice'))?.id === compactAsked.id && (await pollCompact('bob')) === null, "the agent's session sees it (only that agent's)");
  ok((await (await post('/api/user/compact/alice', {})).json()).id === compactAsked.id, 'asking again while one waits queues no second');
  await post('/api/agent/compact', { agent: 'alice', id: compactAsked.id, phase: 'started' });
  ok((await state()).agents.alice.compact === 'compacting', 'started: the state says compacting');
  await post('/api/user/compact/alice', { cancel: true });
  ok((await state()).agents.alice.compact === 'compacting', 'a compact already under way is not cancelled');
  await post('/api/agent/compact', { agent: 'alice', id: compactAsked.id, done: true, tokens: 31000 });
  ok(!('compact' in (await state()).agents.alice) && (await state()).agents.alice.context === 31000, 'done: no longer pending, and the new context size is shown');
  const again = await (await post('/api/user/compact/alice', {})).json();
  await post('/api/agent/compact', { agent: 'alice', id: again.id, error: 'skipped: busy' });
  ok((await state()).agents.alice.compactError === 'skipped: busy' && !('compact' in (await state()).agents.alice), 'a failure is reported on the agent');
  const third = await (await post('/api/user/compact/alice', {})).json();
  ok(!('compactError' in (await state()).agents.alice), 'asking again clears the failure');
  await post('/api/user/compact/alice', { cancel: true });
  ok((await pollCompact('alice')) === null && !('compact' in (await state()).agents.alice), 'a queued compact can be cancelled');
  ok((await (await post('/api/agent/compact', { agent: 'alice', id: third.id, done: true })).json()).stale === true, "a cancelled request's late report changes nothing");

  // Per-agent settings (AGENT_SETTINGS): one table drives the agent's Settings… and Settings → New agents' defaults
  { const st = await (await fetch(base + '/api/settings', authed())).json();
    const ace = st.agentDefaults?.find((x) => x.key === 'autoCompactEarly');
    ok(ace && ace.value === 0 && ace.choices[0][0] === 0 && ace.choices.some(([v]) => v === 100000) && ace.choices.length === 10 && ace.help,
      'Settings lists every agent setting as a New agents default (Auto-compact early: off, 900k…100k)');
    const table = (await state()).agentSettings;
    ok(table?.length === st.agentDefaults.length && table[0].key === 'autoCompactEarly' && !('value' in table[0]), '…and the page state carries the same table, for the per-agent modal'); }
  ok((await state()).agents.alice.settings?.autoCompactEarly === 0, 'an agent took the defaults as they were when it joined (off)');
  ok((await post('/api/settings', { agentDefault: 'autoCompactEarly', value: 123 })).status === 400, 'a default that is not one of the choices is refused');
  ok((await post('/api/settings', { agentDefault: 'nope', value: 0 })).status === 400, '…and an unknown agent setting');
  ok((await post('/api/settings', { agentDefault: 'autoCompactEarly', value: 500000 })).status === 200, 'the user sets a default for new agents');
  ok(JSON.parse(fs.readFileSync(path.join(DATA, 'config.json'), 'utf8')).agentDefaults?.autoCompactEarly === 500000, '…kept in config.json');
  ok((await (await fetch(base + '/api/settings', authed())).json()).agentDefaults.find((x) => x.key === 'autoCompactEarly').value === 500000, '…and shown as the default');
  board('newbie', 'register', '--name', 'Newbie');
  ok((await state()).agents.newbie.settings?.autoCompactEarly === 500000, 'a new agent takes the defaults when it first registers');
  ok((await state()).agents.alice.settings.autoCompactEarly === 0, '…an agent already there is untouched');
  await post('/api/settings', { agentDefault: 'autoCompactEarly', value: 0 });
  board('newbie', 'register', '--name', 'Newbie');
  ok((await state()).agents.newbie.settings?.autoCompactEarly === 500000, 'changing the default later never touches an agent that has joined, even when it registers again');
  ok((await fetch(base + '/api/user/agentSettings/newbie', { method: 'POST', body: '{"key":"autoCompactEarly","value":0}' })).status === 401, "setting an agent's own value needs the token");
  ok((await post('/api/user/agentSettings/nobody', { key: 'autoCompactEarly', value: 0 })).status === 404, '…and a known agent');
  ok((await post('/api/user/agentSettings/newbie', { key: 'autoCompactEarly', value: 'big' })).status === 400, '…and one of the choices');
  ok((await post('/api/user/agentSettings/newbie', { key: 'nope', value: 0 })).status === 400, '…and a known setting');
  ok((await post('/api/user/agentSettings/alice', { key: 'autoCompactEarly', value: 200000 })).status === 200, "the user sets one agent's own value");
  ok((await state()).agents.alice.settings?.autoCompactEarly === 200000 && (await state()).agents.newbie.settings.autoCompactEarly === 500000, '…only that agent changes');
  ok(JSON.parse(fs.readFileSync(path.join(DATA, 'board.json'), 'utf8')).agents.alice.settings?.autoCompactEarly === 200000, '…kept in board.json (survives a restart)');

  // Auto-compact early: decided when the hooks module reports the size after a turn; the same compact path as the button
  { const report = async (tokens) => (await post('/api/agent/context', { agent: 'alice', tokens })).json();
    let r = await report(150000);
    ok(r.autoCompactEarly === 200000 && r.compactQueued === false && (await pollCompact('alice')) === null, "the context report hands the agent's side its threshold; under it, nothing queued");
    r = await report(210000);
    const auto = await pollCompact('alice');
    ok(r.compactQueued === true && auto?.id && (await state()).agents.alice.compact === 'queued', 'past it: a compact is queued, the response says so (the hooks module takes it at once)');
    ok((await report(220000)).compactQueued === true && (await pollCompact('alice')).id === auto.id, '…and a second report queues no second one');
    await post('/api/agent/compact', { agent: 'alice', id: auto.id, phase: 'started' });
    ok((await state()).agents.alice.compact === 'compacting', '…started: shown as compacting, like the button');
    await post('/api/agent/compact', { agent: 'alice', id: auto.id, done: true, tokens: 205000 });
    ok((await state()).agents.alice.context === 205000 && (await pollCompact('alice')) === null, 'a compact that leaves it above the threshold is not asked for again at once');
    ok((await report(230000)).compactQueued === false, '…nor on the next turn (no loop)');
    await report(40000);
    r = await report(250000);
    ok(r.compactQueued === true, 'once it has dropped under and risen past again, it compacts again');
    const second = await pollCompact('alice');
    await post('/api/agent/compact', { agent: 'alice', id: second.id, error: 'boom' });
    ok((await state()).agents.alice.compactError === 'boom', 'an auto compact that fails shows its error, as the button\'s does');
    ok((await report(260000)).compactQueued === false, '…and backs off: not asked for again right away');
    await new Promise((res) => setTimeout(res, 1300));
    r = await report(260000);
    ok(r.compactQueued === true, '…but is, after the back-off');
    await post('/api/user/compact/alice', { cancel: true });
    ok((await report(270000)).compactQueued === false, 'one the user called off is not asked for again until it drops under');
    await post('/api/user/agentSettings/alice', { key: 'autoCompactEarly', value: 0 });
    ok((await report(900000)).autoCompactEarly === 0 && (await pollCompact('alice')) === null, 'off: never auto-compacted');
    const log = fs.readFileSync(path.join(DATA, 'events.log'), 'utf8');
    ok(/auto-compact asked for alice: 210k tokens, past its 200k/.test(log) && /auto-compact for alice done \(205000 tokens\)/.test(log) && /auto-compact for alice failed: boom/.test(log), 'events.log notes auto-compactions'); }

  // A newly registered agent isn't forgotten before it has made a card or listened (the board may have been up for hours).
  board('fresh', 'register', '--name', 'Fresh');
  ok((await (await fetch(base + '/api/state', authed())).json()).agents.fresh?.status === 'connected', 'a newly registered agent counts as connected');
  // An FYI created with --done arrives ready to dismiss.
  const fyi = board('fresh', 'create', '--kind', 'update', '--title', 'FYI', '--done', 'Just so you know');
  ok((await card(fyi))?.dismissProposal?.reason === 'Just so you know', 'board create --done proposes dismissal');
  ok(board('fresh', 'create', '--kind', 'update', '--title', 'No status').failed, 'board create without a status is refused');
  ok(board('fresh', 'create', '--kind', 'update', '--title', 'Bare ask', '--needs-you').failed, '--needs-you without the ask is refused');
  const asked = board('fresh', 'create', '--kind', 'question', '--title', 'Asking', '--needs-you', 'Go ahead with X?');
  ok((await card(asked))?.needs === 'Go ahead with X?', 'the ask is kept on the card');
  await post(`/api/user/reply/${asked}`, { text: 'yes' });
  ok(!(await card(asked))?.needs, 'answering clears the ask');

  // Agents that leave: disconnected at once, no new cards for them, and their cards can be deleted
  board('carl', 'register', '--name', 'Carl');
  const carlCard = board('carl', 'create', '--kind', 'update', '--title', 'Carl was here', '--needs-you', 'Look at this?');
  ok((await post(`/api/user/deleteCard/${carlCard}`, {})).status === 400, "a connected agent's card can't be deleted");
  board('carl', 'leave');
  const agentsNow = (await (await fetch(base + '/api/state', authed())).json()).agents;
  ok(agentsNow.carl?.status === 'disconnected', 'board leave shows the agent as disconnected');
  ok((await post('/api/user/new', { text: 'hi', agent: 'carl' })).status === 400, 'no new cards for a disconnected agent');
  ok((await post(`/api/user/deleteCard/${carlCard}`, {})).status === 200 && !(await card(carlCard)), "a disconnected agent's card can be deleted");

  // The bug button: reports go to the agent chosen in Settings (bugAgent), and only while it's connected
  board('bob', 'inbox');
  const bugLog = { log: [{ t: 1, e: 'scroll', y: 0 }], snapshot: { scrollY: 0 } };
  ok((await state()).settings.bugAgent === null, 'no agent gets bug reports by default');
  ok((await post('/api/user/bug', bugLog)).status === 400, 'a bug report with no agent chosen is refused');
  ok((await post('/api/settings', { key: 'bugAgent', value: true })).status === 400, 'bugAgent takes an agent key or null');
  await post('/api/settings', { key: 'bugAgent', value: 'carl' });
  ok((await post('/api/user/bug', bugLog)).status === 400, 'a bug report for a disconnected agent is refused');
  await post('/api/settings', { key: 'bugAgent', value: 'bob' }); // not the first agent (Alice)
  ok((await state()).settings.bugAgent === 'bob', 'the chosen bug agent is in the state');
  const bug = await (await post('/api/user/bug', bugLog)).json();
  ok((await card(bug.id))?.title === 'Bug report filed' && (await card(bug.id)).waiting, 'the bug button makes a waiting "Bug report filed" card');
  ok((await card(bug.id)).agent === 'bob', '…for the agent chosen in Settings');
  ok(JSON.parse(fs.readFileSync(bug.file, 'utf8')).log.length === 1, '…and saves the log to a file');
  ok(board('bob', 'inbox').includes('bug-report'), '…and the agent hears it as bug-report');
  fs.rmSync(bug.file, { force: true });

  // Start & dismiss
  board('bob', 'inbox');
  const sd = await (await post('/api/user/new', { text: 'just do it', agent: 'bob', dismiss: true })).json();
  ok((await card(sd.id))?.dismissed, 'Start & dismiss puts the card away at once');
  ok(board('bob', 'inbox').includes('new-topic-and-dismiss'), '…and the agent hears it as new-topic-and-dismiss');
  // Updating a dismissed card: the agent must say whether it's worth the user's attention
  ok(board('bob', 'reply', sd.id, 'done it', '--working', 'x')?.failed, 'a reply on a dismissed card must say --resurface or --stay-dismissed');
  ok(!board('bob', 'reply', sd.id, 'routine', '--working', 'x', '--stay-dismissed')?.failed && (await card(sd.id))?.dismissed, '--stay-dismissed leaves it dismissed');
  ok(board('bob', 'reply', sd.id, 'q', '--needs-you', 'A or B?', '--stay-dismissed')?.failed, '…but not with --needs-you');
  ok(!board('bob', 'reply', sd.id, 'all done, and a surprise', '--done', 'done', '--resurface')?.failed, '--resurface is accepted');
  const resurfaced = await card(sd.id);
  ok(!resurfaced?.dismissed && resurfaced?.dismissProposal, '--resurface brings it back, with --done marked done');

  // A resumed session finds its agent again (the hooks module asks; see hooks/register.ts rejoin)
  const reg = (name, color, session) => execFileSync(process.execPath, [path.join(ROOT, 'tools/board.mjs'), 'register', '--name', name, '--color', color],
    { env: { ...env, BOARD_AGENT: '', CLAUDE_SESSION_ID: session, CLAUDE_CODE_SESSION_ID: '' }, encoding: 'utf8' }).trim();
  ok(reg('Rowan', 'orange', 'sess-rowan') === 'rowan', 'register Rowan from a session');
  const whois = async (q) => (await (await fetch(`${base}/api/agent/whois?${q}`, authed())).json()).agent;
  ok((await whois('session=sess-rowan'))?.key === 'rowan' && !('color' in (await whois('session=sess-rowan'))), 'whois finds the agent by its session (no colour: no project, and register ignores one)');
  ok((await whois('session=nobody')) === null, '…and nobody for a session that never registered');
  board('rowan', 'leave');
  const back = await (await post('/api/agent/resume', { session: 'sess-rowan', agent: 'rowan' })).json();
  ok(back.agent?.key === 'rowan' && !back.recreated && (await state()).agents.rowan.status !== 'disconnected', 'resume finds it by session and counts as a sign of life');
  // A name a connected agent holds can't be taken by another Claude session; its own session, --agent that key,
  // or the name of a disconnected agent can.
  const regAs = (name, session, agent = '') => { try { return execFileSync(process.execPath, [path.join(ROOT, 'tools/board.mjs'), 'register', '--name', name],
    { env: { ...env, BOARD_AGENT: agent, CLAUDE_SESSION_ID: session, CLAUDE_CODE_SESSION_ID: '' }, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim(); } catch (e) { return `ERR ${e.stderr}`; } };
  const taken = regAs('Rowan', 'sess-intruder');
  ok(taken.startsWith('ERR board: Rowan is already another agent') && taken.includes('board agents'), "another session can't take a connected agent's name (409, told to pick another)");
  ok((await state()).agents.rowan.session === 'sess-rowan' && (await state()).agents.rowan.color === undefined, '…and the agent is untouched');
  ok(regAs('Rowan', 'sess-rowan') === 'rowan', '…its own session registers again as before');
  ok(regAs('Rowan', 'sess-rowan2', 'rowan') === 'rowan' && (await state()).agents.rowan.session === 'sess-rowan2', '…and with --agent rowan, a new session of it takes its name back');
  board('rowan', 'leave');
  ok(regAs('Rowan', 'sess-rowan') === 'rowan', "a disconnected agent's name is free to take");
  await post('/api/agent/resume', { session: 'sess-gone', agent: 'sage', name: 'Sage', color: 'pink', project: 'demo' });
  const sage = (await state()).agents.sage;
  ok(sage?.name === 'Sage' && sage.color === (await state()).projects.demo.color && !sage.ownColor && sage.project === 'demo' && sage.session === 'sess-gone', "resume brings a forgotten agent back under its name and project (wearing the project's colour)");
  ok((await post('/api/agent/resume', { session: 'x', agent: 'ghost' })).status === 404, '…but not one it knows nothing about');

  // The user renames an agent (/api/user/renameAgent, board user rename): everything moves; the agent isn't asked,
  // its old key keeps working for its session, and its inbox says so.
  { const wait = async (cond, ms = 8000) => { for (let t = 0; t < ms; t += 100) { if (await cond()) return true; await new Promise((r) => setTimeout(r, 100)); } return false; };
    const regP = (name, session, agent = '') => { try { return execFileSync(process.execPath, [path.join(ROOT, 'tools/board.mjs'), 'register', '--name', name, '--project', 'earwig'],
      { env: { ...env, BOARD_AGENT: agent, CLAUDE_SESSION_ID: session, CLAUDE_CODE_SESSION_ID: '' }, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim(); } catch (e) { return `ERR ${e.stderr}`; } };
    ok(regP('Primary', 'sess-primary') === 'primary', 'register Primary (to be renamed)');
    const pc = board('primary', 'create', '--title', 'Radio check', '--needs-you', 'Hear me?');
    await post('/api/user/agentSettings/primary', { key: 'autoCompactEarly', value: 200000 });
    await post('/api/user/filterOrder', { project: 'earwig', agents: ['primary'] });
    await post('/api/agent/context', { agent: 'primary', tokens: 42000 });
    // Its listener, armed before the rename, under the old key.
    let heard = '';
    const listener = spawn(process.execPath, [path.join(ROOT, 'tools/board.mjs'), 'next'], { env: { ...env, BOARD_AGENT: 'primary' } });
    listener.stdout.on('data', (d) => { heard += d; });
    await wait(async () => (await state()).agents.primary?.status === 'connected');
    ok((await post('/api/user/renameAgent/primary', { name: '1abc' })).status === 400, 'a rename to an invalid name is refused');
    ok((await post('/api/user/renameAgent/primary', { name: 'Alice' })).status === 409, "…and to another agent's name (409)");
    ok((await post('/api/user/renameAgent/nobody', { name: 'Zed' })).status === 404, '…and of an unknown agent');
    ok(board(null, 'user', 'rename', 'primary', 'Raiden') === 'raiden', 'board user rename renames it (prints the new key)');
    let s = await state();
    ok(s.agents.raiden?.name === 'Raiden' && !s.agents.primary && s.agents.raiden.project === 'earwig' && s.agents.raiden.session === 'sess-primary', 'the agent is now Raiden (key raiden), same project and session; Primary is gone');
    ok(s.cards.find((c) => c.id === pc)?.agent === 'raiden', '…its cards moved');
    ok(s.agents.raiden.settings?.autoCompactEarly === 200000 && s.agents.raiden.context === 42000, '…its settings and context moved');
    ok(JSON.stringify(s.filterOrder.agents.earwig) === '["raiden"]', '…and its place in the filter order');
    ok(/the user renamed agent Primary \(primary\) to Raiden \(raiden\)/.test(fs.readFileSync(path.join(DATA, 'events.log'), 'utf8')), '…noted in events.log');
    ok(await wait(() => heard.includes('BOARD renamed: The user renamed you to Raiden (key raiden). Use --agent raiden')), `the listener armed under the old key hears it (${JSON.stringify(heard.trim())})`);
    listener.kill();
    // The old key still works for everything its session does.
    const pc2 = board('primary', 'create', '--title', 'Still me', '--needs-you', 'Hear me now?');
    ok(typeof pc2 === 'string' && (await card(pc2))?.agent === 'raiden', 'the old key still creates cards, as Raiden');
    ok(!board('primary', 'reply', pc, 'over', '--done', 'checked').failed && (await card(pc)).thread.at(-1).text === 'over', '…and replies');
    await post(`/api/user/reply/${pc}`, { text: 'roger' });
    ok(board('primary', 'inbox').includes('roger'), "…and reads Raiden's inbox");
    ok((await post('/api/agent/context', { agent: 'primary', tokens: 43000 })).status === 200 && (await state()).agents.raiden.context === 43000, "…and its hooks module's context report lands on Raiden");
    await post('/api/user/compact/raiden', {});
    ok((await pollCompact('primary'))?.id, '…and its compact poll sees Raiden\'s');
    await post('/api/user/compact/raiden', { cancel: true });
    ok((await post('/api/user/renameAgent/bob', { name: 'Primary' })).status === 409, "another agent can't be renamed to the old name while it still means Raiden");
    // Registering under the old name again (its own session) keeps the user's name.
    ok(regP('Primary', 'sess-primary', 'primary') === 'raiden' && (await state()).agents.raiden?.name === 'Raiden' && !(await state()).agents.primary, "re-registering under the old name keeps the user's name (prints raiden)");
    // Another session taking the old name is a new agent; the alias goes.
    ok(regP('Primary', 'sess-other') === 'primary' && (await state()).agents.raiden && (await state()).agents.primary?.session === 'sess-other', 'another session can take the old name: a new agent');
    ok((await card(board('primary', 'create', '--title', 'New one', '--done', 'x'))).agent === 'primary', "…and the old key is its, not Raiden's, from then on");
    // Renaming back to its own old name, and a change of capitals only.
    board('primary', 'leave'); board('raiden', 'leave');
    ok((await post('/api/user/renameAgent/raiden', { name: 'RAIDEN' })).status === 200 && (await state()).agents.raiden?.name === 'RAIDEN', 'a change of capitals keeps the key'); }

  // Spawning agents from the board. A fake spawner at <data>/spawn (the private board's stand-in for
  // ~/.card-mode/spawn) records its arguments; "--name Fail" makes it fail.
  const spawnLog = path.join(DATA, 'spawn-args.jsonl');
  fs.writeFileSync(path.join(DATA, 'spawn'), `#!${process.execPath}
const a = process.argv.slice(2);
require('fs').appendFileSync(${JSON.stringify(spawnLog)}, JSON.stringify(a) + '\\n');
if (a.includes('Fail')) { console.error('no luck'); process.exit(3); }
console.log('started fake');
`, { mode: 0o755 });
  const lastSpawn = () => JSON.parse(fs.readFileSync(spawnLog, 'utf8').trim().split('\n').at(-1));
  const projDir = path.join(fs.realpathSync(DATA), 'projects');
  for (const d of ['alpha', 'beta', '.hidden']) fs.mkdirSync(path.join(projDir, d), { recursive: true });
  const dirs = async (p) => (await fetch(`${base}/api/dirs?path=${encodeURIComponent(p)}`, authed())).json();
  ok((await fetch(`${base}/api/dirs?path=/`)).status === 401, 'the directory explorer needs the token');
  const pl = await dirs(projDir);
  ok(JSON.stringify(pl.dirs) === JSON.stringify(['.hidden', 'alpha', 'beta']) && pl.path === projDir && pl.parent === path.dirname(projDir) && !pl.error, 'the explorer lists a directory\'s subdirectories (hidden ones too: the page filters), with its parent');
  ok((await dirs(projDir + '/')).path === projDir, '…a trailing slash is the same directory');
  ok((await dirs(path.join(projDir, 'nope'))).error === 'no such directory', '…a missing one says so');
  const home = await dirs('~');
  ok(home.shown === '~' && home.path === os.homedir(), '~ stands for the home directory, shown as ~');
  ok((await dirs('/')).parent === null, '/ has no parent');
  if (process.getuid?.() !== 0) {
    const locked = path.join(projDir, 'locked'); fs.mkdirSync(locked); fs.chmodSync(locked, 0);
    ok((await dirs(locked)).error === 'permission denied', '…and an unreadable one says permission denied');
    fs.chmodSync(locked, 0o755); fs.rmdirSync(locked);
  }
  // Add project: a name and a directory; its icon then comes from an agent (BOARD_ICON_CMD's stand-in here: it
  // answers with $DATA/iconreply, logging its prompt and directory to iconreply.log).
  const iconReply = path.join(DATA, 'iconreply');
  const added = (n) => state().then((s) => s.projects[n]);
  const waitIcon = async (n) => { for (let i = 0; i < 50; i++) { const s = await state(); if (!s.projectIcons.includes(n)) return s.projects[n]; await new Promise((r) => setTimeout(r, 100)); } };
  fs.writeFileSync(iconReply, 'FILE: public/favicon.png');
  fs.mkdirSync(path.join(projDir, 'beta', 'public'), { recursive: true });
  const png = Buffer.from('89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d4944415478da63f8ffff3f0005fe02fea7d6a4ab0000000049454e44ae426082', 'hex');
  fs.writeFileSync(path.join(projDir, 'beta', 'public', 'favicon.png'), png);
  ok((await post('/api/user/addProject', { name: 'Ghost', dir: path.join(projDir, 'nope') })).status === 400, 'adding a project in a missing directory is refused');
  ok((await post('/api/user/addProject', { name: '../x', dir: projDir })).status === 400, '…and an odd name');
  const ap = await post('/api/user/addProject', { name: 'Beta', dir: path.join(projDir, 'beta') });
  const apState = await state();
  ok(ap.status === 200 && apState.projects.Beta?.dir === path.join(projDir, 'beta') && apState.projectIcons.includes('Beta'), 'adding a project: it is there at once, its icon being drawn');
  const beta = await waitIcon('Beta');
  const iconLog = fs.readFileSync(iconReply + '.log', 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  ok(beta?.icon === `data:image/png;base64,${png.toString('base64')}`, "…a FILE: answer is the project's own image, as its icon");
  ok(iconLog[0].cwd === path.join(projDir, 'beta') && /favicon/.test(iconLog[0].prompt), '…the agent ran in its directory, asked to look for its own icon (none described)');
  ok((await post('/api/user/addProject', { name: 'Beta', dir: projDir })).status === 409, 'a project name already taken is refused');
  fs.writeFileSync(iconReply, 'Here you go: <svg viewBox="0 0 64 64"><rect width="64" height="64" rx="12" fill="#357"/></svg>');
  await post('/api/user/addProject', { name: 'Gamma site', dir: '~', icon: 'a red rocket' });
  const gamma = await waitIcon('Gamma site');
  ok(gamma.dir === os.homedir() && gamma.icon?.startsWith('data:image/svg+xml') && JSON.parse(fs.readFileSync(iconReply + '.log', 'utf8').trim().split('\n').at(-1)).prompt.includes('a red rocket'),
    '…a described icon is drawn as an SVG (and ~ is home)');
  fs.writeFileSync(iconReply, 'FILE: ../../token');
  await post('/api/user/addProject', { name: 'Escape', dir: path.join(projDir, 'alpha') });
  ok(!(await waitIcon('Escape')).icon && fs.readFileSync(path.join(DATA, 'events.log'), 'utf8').includes('project icon for Escape (found or guessed): failed: outside the project'), "…a file outside the project isn't used: the folder stays, noted in events.log");
  fs.writeFileSync(iconReply, '<svg onload="x()"></svg>');
  await post('/api/user/addProject', { name: 'Bad', dir: path.join(projDir, 'alpha') });
  ok(!(await waitIcon('Bad')).icon, '…nor an SVG that could run script');
  await post('/api/agent/project', { name: 'Bad', clear: true });
  await post('/api/agent/project', { name: 'Escape', clear: true });
  ok((await fetch(base + '/api/user/spawn', { method: 'POST', body: JSON.stringify({ dir: projDir }) })).status === 401, 'spawning needs the token');
  ok((await post('/api/user/spawn', { dir: path.join(projDir, 'nope') })).status === 400, 'spawning in a missing directory is refused');
  ok((await post('/api/user/spawn', { dir: projDir, name: '../x' })).status === 400, '…and an odd agent name');
  // An agent started without a name is named by the board: Claude (here the stand-in) is given every name in use,
  // and a name already taken is asked for again, then a fixed list takes over.
  fs.writeFileSync(NAMES, 'alice\nZephyrine\n');
  const named = await (await post('/api/user/spawn', { dir: path.join(projDir, 'alpha') })).json();
  const namePrompts = fs.readFileSync(NAMES + '.log', 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  ok(named.name === 'Zephyrine' && lastSpawn().join(' ').includes('--name Zephyrine'), 'an unnamed agent is named by the board and started with --name');
  ok(namePrompts.length === 2 && /alice, bob/.test(namePrompts[0]) && namePrompts[1].includes('alice'), '…Claude was given every name in use, and asked again when it picked a taken one');
  ok((await (await post('/api/user/spawn', { dir: path.join(projDir, 'alpha') })).json()).name === 'Juniper', '…and with no usable answer, a free name from the fixed list');
  ok(lastSpawn().slice(-2).join(' ') === '--permission-mode bypassPermissions', "every spawn takes Settings → New agents' permission mode: Bypass by default");
  const sp = await post('/api/user/spawn', { dir: path.join(projDir, 'alpha'), name: 'Nova' });
  ok(sp.status === 200 && (await sp.json()).output === 'started fake', 'spawning runs the spawner and passes on what it said');
  ok(JSON.stringify(lastSpawn()) === JSON.stringify(['--dir', path.join(projDir, 'alpha'), '--project', 'alpha', '--name', 'Nova', '--permission-mode', 'bypassPermissions']), '…with --dir, the project (the directory\'s name by default) and --name');
  ok((await state()).projects.alpha?.dir === path.join(projDir, 'alpha'), '…and the new project keeps its directory');
  // Until a started agent registers, the page shows it as a placeholder under its project (state.starting).
  const startingNova = (await state()).starting?.find((x) => x.key === 'nova');
  ok(startingNova?.name === 'Nova' && startingNova.project === 'alpha' && !(await state()).agents.nova, 'a started agent is listed as starting, under its project, before it registers');
  await post('/api/agent/register', { name: 'Nova', color: 'green', project: 'alpha', session: 'sess-nova' });
  ok(!(await state()).starting.some((x) => x.key === 'nova') && (await state()).agents.nova, '…and is no longer once it has registered');
  const failed = await post('/api/user/spawn', { dir: path.join(projDir, 'beta'), project: 'Beta site', name: 'Fail' });
  ok(failed.status === 500 && (await failed.json()).error === 'no luck', "a spawner that fails: its stderr is the page's error");
  // An agent's directory, from its hooks module (the context report), fills its project's; forks start there.
  ok((await (await post('/api/agent/register', { name: 'Cora', color: 'teal', project: 'gamma', session: 'sess-cora' })).json()).key === 'cora', 'register Cora from a session');
  ok((await post('/api/agent/context', { agent: 'cora', cwd: 'relative/dir' })).status === 400, 'a relative cwd is refused');
  ok((await post('/api/agent/context', { agent: 'cora', cwd: path.join(projDir, 'beta') })).status === 200, 'a session reports its directory without a context figure');
  const s2 = await state();
  ok(s2.agents.cora.cwd === path.join(projDir, 'beta') && s2.projects.gamma?.dir === path.join(projDir, 'beta'), "…kept on the agent, and its project takes it as its directory");
  ok((await post('/api/user/spawn', { fork: 'cora', name: 'Dax' })).status === 200, 'forking an agent');
  ok(JSON.stringify(lastSpawn()) === JSON.stringify(['--dir', path.join(projDir, 'beta'), '--project', 'gamma', '--name', 'Dax', '--fork', 'sess-cora', '--permission-mode', 'bypassPermissions']), "…passes its directory, project and Claude session");
  ok((await post('/api/user/spawn', { fork: 'alice' })).status === 400, "…but not one whose session id isn't known");
  const setMode = (value) => post('/api/settings', { key: 'spawnMode', value });
  ok((await setMode('plan')).status === 400, 'the permission mode setting takes only its choices');
  await setMode('acceptEdits');
  await post('/api/user/spawn', { dir: path.join(projDir, 'alpha'), permissionMode: 'auto' });
  ok(lastSpawn().slice(-2).join(' ') === '--permission-mode acceptEdits' && JSON.parse(fs.readFileSync(path.join(DATA, 'config.json'), 'utf8')).spawnMode === 'acceptEdits', '…set, it is what spawns use (kept in config.json; a mode in the request is ignored)');
  await setMode('');
  await post('/api/user/spawn', { dir: path.join(projDir, 'alpha') });
  ok(!lastSpawn().includes('--permission-mode'), "…and Ask is Claude Code's own default (no flag)");
  fs.writeFileSync(path.join(DATA, 'spawned.json'), JSON.stringify([{ tmux: 'cm-cora', attach: 'tmux attach -t cm-cora', session: 'sess-cora' }]));
  ok((await state()).agents.cora.attach === 'tmux attach -t cm-cora', "the spawner's registry gives the agent its attach command");
  // Killing an agent the board started (its session in spawned.json): the spawner's `kill --session`, then it's gone
  // at once. The fake spawner fails for session "Fail".
  await post('/api/agent/register', { name: 'Kit', color: 'red', project: 'alpha', session: 'sess-kit' });
  await post('/api/agent/register', { name: 'Flop', color: 'blue', project: 'alpha', session: 'Fail' });
  fs.writeFileSync(path.join(DATA, 'spawned.json'), JSON.stringify([{ tmux: 'cm-cora', attach: 'tmux attach -t cm-cora', session: 'sess-cora' },
    { tmux: 'cm-kit', session: 'sess-kit' }, { tmux: 'cm-flop', session: 'Fail' }]));
  const kitCard = board('kit', 'create', '--title', 'Kit card', '--needs-you', 'x');
  const ks = await state();
  ok(ks.agents.cora.owned === true && ks.agents.kit.owned === true && !ks.agents.nova.owned, 'agents in the registry are marked as started by Card Mode (owned), others not');
  ok((await post('/api/user/kill/nova', {})).status === 403 && lastSpawn()[0] !== 'kill', "killing an agent the board didn't start is refused, the spawner not run");
  ok((await post('/api/user/kill/nobody', {})).status === 404, '…and an unknown one');
  const kr = await post('/api/user/kill/kit', {});
  ok(kr.status === 200 && JSON.stringify(lastSpawn()) === '["kill","--session","sess-kit"]', 'kill runs the spawner with kill --session <its Claude session>');
  ok((await state()).agents.kit.status === 'disconnected', '…and the agent is gone at once');
  ok(fs.readFileSync(path.join(DATA, 'events.log'), 'utf8').includes('kill Kit (kit, session sess-kit) done'), '…noted in events.log');
  ok((await post(`/api/user/deleteCard/${kitCard}`, {})).status === 200, '…and its open cards can be deleted, as any gone agent\'s');
  const kf = await post('/api/user/kill/flop', {});
  const kfe = (await kf.json()).error;
  ok(kf.status === 500 && kfe.includes('no luck') && kfe.includes('spawn kill --session'), "a spawner that can't kill: its error, and how a spawner kills, for the page");
  ok((await state()).agents.flop.status !== 'disconnected', '…and the agent is left as it was');

  // The user's side, for Decker: snoozing a card (it wakes by itself), and a side question to an agent.
  const zc = board('bob', 'create', '--title', 'Snooze me', '--done', 'x');
  board(null, 'user', 'snooze', zc, '--until', new Date(Date.now() + 1000).toISOString());
  ok(!!(await card(zc)).snooze, 'board user snooze snoozes a card');
  await new Promise((r) => setTimeout(r, 2000));
  ok((await card(zc)).snooze === null, '…and a snooze that ran out is cleared, so its wake shows in the feed');
  board('bob', 'inbox');
  board(null, 'user', 'message', 'bob', 'What else?', '--card', zc);
  const side = JSON.parse(board('bob', 'inbox')).events.find((e) => e.from === 'decker');
  ok(side?.type === 'message' && side.text.includes('What else?') && side.text.includes(zc) && side.text.includes('board message decker'), 'board user message: a side question in the agent\'s inbox, with how to answer');
  const noDecker = board('bob', 'message', 'decker', 'hi');
  ok(noDecker.failed && noDecker.err.includes('Decker is not running'), '…and with no Decker following the feed, a message to decker is refused');

  // Agents finding and messaging each other
  await post('/api/agent/context', { agent: 'bob', cwd: path.join(os.homedir(), 'card-mode-smoke-bob') });
  board(null, 'register', '--name', 'Carl');
  board('carl', 'create', '--kind', 'update', '--title', 'Carl again', '--needs-you', 'Look?'); // an open card: not forgotten on leaving
  board('carl', 'leave');
  const listed = String(board('alice', 'agents'));
  ok(listed.includes('Alice (alice) (you): no colour') && !listed.includes('Bob (bob) (you)'), 'board agents lists everyone, marking you');
  ok(listed.includes('dir ~/card-mode-smoke-bob') && listed.includes('session sess-cora') && /Carl \(carl\): [\w ]+, disconnected/.test(listed), '…with directory (~), session and status');
  const asJson = JSON.parse(board('alice', 'agents', '--json'));
  const coraJ = asJson.find((a) => a.key === 'cora');
  ok(coraJ?.dir === path.join(projDir, 'beta') && coraJ.project === 'gamma' && coraJ.openCards === 0 && asJson.find((a) => a.key === 'alice')?.you === true, '…and as JSON with --json');
  ok(asJson.find((a) => a.key === 'alice').openCards > 0, '…counting open cards');
  board('bob', 'inbox');
  ok(board('alice', 'message', 'Bob', 'hello', 'there') === 'sent to Bob (bob)', 'board message reaches an agent by name');
  ok(board('bob', 'next') === 'BOARD message from Alice (alice): hello there', "…and the target's board next prints who sent it");
  ok(board('alice', 'message', 'bob', 'by key') === 'sent to Bob (bob)' && board('bob', 'next').endsWith('by key'), '…or by key');
  ok(String(board('alice', 'message', 'carl', 'hi').err).includes('disconnected'), 'messaging a disconnected agent is refused');
  ok(String(board('alice', 'message', 'nobody', 'hi').err).includes('no agent'), '…and an unknown one');
  ok(board(null, 'message', 'bob', 'hi').failed, '…and a message from nobody');
  board(null, 'project', 'demo', '--dir', path.join(projDir, 'beta'));
  const demo = (await state()).projects.demo;
  ok(demo.dir === path.join(projDir, 'beta') && demo.icon?.startsWith('data:image/svg'), 'board project --dir sets a directory and keeps the icon');
  ok(board(null, 'project', 'demo', '--dir', path.join(projDir, 'nope')).failed, '…and refuses a missing one');

  // The built-in spawner's revive, with a fake tmux: after a reboot, sessions it started come back.
  {
    const rd = fs.mkdtempSync(path.join(os.tmpdir(), 'card-mode-revive-'));
    const tlog = path.join(rd, 'tmux.log');
    fs.writeFileSync(path.join(rd, 'tmux'), `#!/bin/sh\necho "$@" >> ${JSON.stringify(tlog)}\n[ "$1" = has-session ] && exit 1\nexit 0\n`, { mode: 0o755 });
    fs.mkdirSync(path.join(rd, 'claude', 'projects', '-x'), { recursive: true });
    fs.writeFileSync(path.join(rd, 'claude', 'projects', '-x', 'sid-a.jsonl'), '{}\n');
    fs.writeFileSync(path.join(rd, 'spawned.json'), JSON.stringify([
      { tmux: 'cm-a', dir: rd, session: 'sid-a', boot: 500, name: 'A' },
      { tmux: 'cm-b', dir: rd, session: 'sid-b', boot: 1000 },
      { tmux: 'cm-c', dir: rd, session: 'sid-c', boot: 500, name: 'C', project: 'p' },
    ]));
    execFileSync(process.execPath, [path.join(ROOT, 'spawn', 'spawn.mjs'), 'revive'], { encoding: 'utf8',
      env: { ...process.env, BOARD_DATA: rd, SPAWN_TMUX: path.join(rd, 'tmux'), SPAWN_BOOT: '1000', SPAWN_CLAUDE: 'claude', CLAUDE_CONFIG_DIR: path.join(rd, 'claude') } });
    const calls = fs.readFileSync(tlog, 'utf8').split('\n').filter((l) => l.startsWith('new-session'));
    const after = JSON.parse(fs.readFileSync(path.join(rd, 'spawned.json'), 'utf8'));
    ok(calls.length === 2 && calls[0].includes('-s cm-a') && calls[0].includes('--resume') && calls[0].includes('sid-a'), 'revive resumes a session lost to a reboot');
    ok(calls[1].includes('-s cm-c') && calls[1].includes('--session-id') && calls[1].includes('sid-c') && !calls[1].includes('--resume') && calls[1].includes('Register as C, project p'), '…starts one with no transcript afresh under the same id');
    ok(after.map((e) => e.tmux).join() === 'cm-a,cm-c' && after.every((e) => e.boot === 1000), '…and forgets one closed since the last boot');
    fs.rmSync(rd, { recursive: true, force: true });
  }
  // The built-in spawner's kill, with a fake tmux: ends the tmux session and forgets it (so it isn't revived).
  {
    const rd = fs.mkdtempSync(path.join(os.tmpdir(), 'card-mode-kill-'));
    const tlog = path.join(rd, 'tmux.log');
    fs.writeFileSync(path.join(rd, 'tmux'), `#!/bin/sh\necho "$@" >> ${JSON.stringify(tlog)}\nexit 0\n`, { mode: 0o755 });
    fs.writeFileSync(path.join(rd, 'spawned.json'), JSON.stringify([{ tmux: 'cm-k', dir: rd, session: 'sid-k' }, { tmux: 'cm-j', dir: rd, session: 'sid-j' }]));
    const env2 = { ...process.env, BOARD_DATA: rd, SPAWN_TMUX: path.join(rd, 'tmux') };
    const out = execFileSync(process.execPath, [path.join(ROOT, 'spawn', 'spawn.mjs'), 'kill', '--session', 'sid-k'], { encoding: 'utf8', env: env2 });
    const left = JSON.parse(fs.readFileSync(path.join(rd, 'spawned.json'), 'utf8'));
    ok(out.trim() === 'killed cm-k' && fs.readFileSync(tlog, 'utf8').includes('kill-session -t =cm-k') && left.map((e) => e.tmux).join() === 'cm-j', 'the built-in kill ends the tmux session and drops it from the registry');
    let err = '';
    try { execFileSync(process.execPath, [path.join(ROOT, 'spawn', 'spawn.mjs'), 'kill', '--session', 'sid-x'], { encoding: 'utf8', env: env2, stdio: ['ignore', 'pipe', 'pipe'] }); } catch (e) { err = String(e.stderr); }
    ok(err.includes('no session sid-x'), "…and refuses a session it didn't start");
    fs.rmSync(rd, { recursive: true, force: true });
  }

  // The user's feed (for Decker): what changed, as typed events, and the user's side of the CLI
  {
    const feedGet = async (q) => (await fetch(`${base}/api/feed${q}`, authed())).json();
    const start = await feedGet('');
    ok(typeof start.boot === 'string' && Number.isInteger(start.seq) && start.events.length === 0 && !start.reset, 'the feed without since says where it is');
    ok((await feedGet(`?since=${start.seq}&boot=other`)).reset, '…a client from another boot is told to reset');
    ok((await feedGet(`?since=${start.seq + 99}`)).reset, '…and one ahead of the feed');
    // A long poll wakes on a change.
    const waiting = feedGet(`?since=${start.seq}&boot=${start.boot}&wait=10`);
    const f1 = board('alice', 'create', '--title', 'Feed card', '--body', 'Some **body**', '--needs-you', 'Pick one?');
    const got = await waiting;
    const created = got.events.find((e) => e.type === 'card-new' && e.card === f1);
    ok(created && created.by === 'agent' && created.agentName === 'Alice' && created.status === 'needs-you' && created.needs === 'Pick one?' && created.body === 'Some **body**', 'a new card arrives on the feed: who, where it stands, its body');
    let seq = got.seq;
    const next = async () => { const r = await feedGet(`?since=${seq}&boot=${start.boot}`); seq = r.seq; return r.events; };
    board('alice', 'reply', f1, 'Here is more', '--working', 'checking');
    let ev = await next();
    const m1 = ev.find((e) => e.type === 'message');
    ok(m1 && m1.by === 'agent' && m1.text === 'Here is more' && m1.status === 'working' && /^m\d+$/.test(m1.msg), 'an agent reply arrives as a message, with the card status after it');
    ok(ev.some((e) => e.type === 'card-changed' && e.changes.needs === null && e.changes.working === 'checking'), '…and what else changed on the card');
    board(null, 'user', 'reply', f1, 'Go', 'with', 'B');
    ev = await next();
    ok(ev.some((e) => e.type === 'message' && e.by === 'user' && e.text === 'Go with B' && e.status === 'waiting-on-agent'), 'board user reply posts as the user, and the feed says so');
    ok(board('alice', 'inbox').includes('Go with B'), '…and the agent hears it like any reply');
    board('alice', 'propose', f1, '--title', 'Feed card, B chosen', '--body', 'B it is', '--priority', '6');
    ev = await next();
    const prop = ev.find((e) => e.type === 'card-changed');
    ok(prop && prop.changes.pendingEdit?.title === 'Feed card, B chosen' && prop.changes.proposedPriority === 6, 'a proposed update shows on the feed');
    const read1 = JSON.parse(board(null, 'user', 'read', f1));
    ok(read1.title === 'Feed card, B chosen' && read1.body === 'B it is' && read1.update && read1.agentName === 'Alice' && read1.thread.length === 2, 'board user read shows the card with its waiting update applied');
    ok(JSON.parse(board(null, 'user', 'read', f1, '--since', m1.msg)).thread.map((m) => m.text).join() === 'Go with B', '…and the thread after a message with --since');
    board(null, 'user', 'accept', f1);
    ev = await next();
    const took = Object.assign({}, ...ev.filter((e) => e.type === 'card-changed').map((e) => e.changes));
    ok(took.title === 'Feed card, B chosen' && took.pendingEdit === null && took.priority === 6, 'board user accept takes the update and the priority');
    board(null, 'user', 'priority', f1, '3');
    ev = await next();
    ok(ev.some((e) => e.type === 'card-changed' && e.changes.priority === 3), 'board user priority sets it');
    ok(board(null, 'user', 'priority', f1, '12').failed, '…0–9 only');
    const cards = JSON.parse(board(null, 'user', 'cards'));
    const mine = cards.find((c) => c.card === f1);
    ok(mine && mine.agentName === 'Alice' && mine.status === 'waiting-on-agent' && mine.last?.by === 'user' && mine.new, 'board user cards lists open cards, new ones marked');
    const t1 = board(null, 'user', 'new', 'Bob', 'Look into the feed');
    ev = await next();
    ok(/^c\d+$/.test(t1) && ev.some((e) => e.type === 'card-new' && e.card === t1 && e.by === 'user' && e.agent === 'bob' && e.msgs?.[0]?.text === 'Look into the feed'), 'board user new starts a topic (agent by name); the feed says the user did');
    ok(board(null, 'user', 'new', 'Nobody', 'x').failed, '…and refuses an unknown agent');
    board(null, 'user', 'dismiss', f1);
    ev = await next();
    ok(ev.some((e) => e.type === 'dismissed' && e.card === f1), 'board user dismiss: dismissed on the feed');
    ok(board(null, 'user', 'reply', 'c999999', 'x').failed, 'a reply to an unknown card fails');
    await post('/api/agent/permission', { agent: 'alice', asking: true, tool: 'Bash', summary: 'npm publish' });
    ev = await next();
    ok(ev.some((e) => e.type === 'agent-status' && e.agent === 'alice' && e.status === 'asking' && e.asking?.summary === 'npm publish'), 'an agent waiting on a terminal prompt shows on the feed');
    await post('/api/agent/permission', { agent: 'alice', asking: false });
    ev = await next();
    ok(ev.some((e) => e.type === 'agent-status' && e.agent === 'alice' && e.was === 'asking' && !e.asking), '…and when it stops');
    board(null, 'register', '--name', 'Feedy');
    ev = await next();
    ok(ev.some((e) => e.type === 'agent-new' && e.agent === 'feedy' && e.name === 'Feedy'), 'a new agent shows on the feed');
    // The CLI: a sync line, then events as JSON lines.
    const cli = spawn(process.execPath, [path.join(ROOT, 'tools/board.mjs'), 'feed'], { env });
    let out = '';
    cli.stdout.on('data', (d) => { out += d; });
    for (let i = 0; i < 50 && !out.includes('\n'); i++) await new Promise((r) => setTimeout(r, 100));
    board('bob', 'create', '--title', 'Via the CLI feed', '--done', 'fyi');
    for (let i = 0; i < 50 && !out.includes('"status":"done"'); i++) await new Promise((r) => setTimeout(r, 100));
    cli.kill();
    const lines = out.trim().split('\n').map((l) => JSON.parse(l));
    ok(lines[0].type === 'sync' && lines.some((e) => e.type === 'card-new' && e.title === 'Via the CLI feed') && lines.some((e) => e.type === 'card-changed' && e.title === 'Via the CLI feed' && e.status === 'done'), 'board feed prints a sync line, then events as JSON lines');
    ok(board(null, 'user').includes('agents must never use them'), 'board user prints its help');
  }

  // The page
  const page =await (await fetch(base + '/')).text();
  ok(page.includes('<title>Card Mode</title>'), 'the page is called Card Mode');
  ok((await fetch(base + '/app.js')).status === 200, 'the page script is served');
} finally {
  server.kill();
  fs.rmSync(DATA, { recursive: true, force: true });
}

// Decker on by default, on a board of its own: a config from when Decker and Follow were opt in (`decker`,
// `follow`) has them on again; with no Voice Operator, Decker says it can't be heard and the page is told why.
{
  const D2 = fs.mkdtempSync(path.join(os.tmpdir(), 'card-mode-smoke-decker-'));
  fs.writeFileSync(path.join(D2, 'config.json'), JSON.stringify({ decker: false, follow: false }));
  const env2 = { ...process.env, VOICEOP_DISCOVERY: path.join(D2, 'no-voice-operator.json'), DECKER_MODEL_CMD: '/usr/bin/false', BOARD_PORT: '48296', BOARD_DATA: D2, CLAUDE_SESSION_ID: '', CLAUDE_CODE_SESSION_ID: '' };
  const b2 = 'http://127.0.0.1:48296', t2 = () => fs.readFileSync(path.join(D2, 'token'), 'utf8').trim();
  const st2 = async () => (await fetch(b2 + '/api/state', { headers: { 'x-card-mode-token': t2() } })).json();
  const set2 = (key, value) => fetch(b2 + '/api/settings', { method: 'POST', headers: { 'content-type': 'application/json', 'x-card-mode-token': t2() }, body: JSON.stringify({ key, value }) });
  const until = async (cond, ms = 8000) => { for (let t = 0; t < ms; t += 100) { if (await cond()) return true; await new Promise((r) => setTimeout(r, 100)); } return false; };
  const s2 = spawn(process.execPath, [path.join(ROOT, 'server.mjs')], { env: env2, stdio: 'ignore' });
  try {
    for (let i = 0; i < 50; i++) { try { await fetch(b2 + '/'); break; } catch { await new Promise((r) => setTimeout(r, 100)); } }
    const s = await st2();
    ok(s.settings.deckerMuted === false && s.settings.followOff === false, 'Decker and Follow are on by default, even after the old opt-in settings said off');
    ok(await until(async () => (await st2()).deckerAway === "Voice Operator isn't running"), 'Decker runs, and tells the page it can\'t be heard: Voice Operator isn\'t running');
    ok(fs.existsSync(path.join(D2, 'decker', 'decker.pid')), '…as the board\'s child');
    ok(await until(async () => { const d = (await st2()).deckerState; return d?.state === 'away' && d.detail === "Voice Operator isn't running" && d.held === 0 && d.skipped === 0; }),
      'Decker\'s state reaches /api/state: away (the board\'s reasons), with its counts (held, skipped), which only Decker\'s own report carries');
    await set2('deckerMuted', true);
    ok((await st2()).deckerAway === null, 'muted: no away reason (nothing to hear)');
    ok((await st2()).deckerState?.state === 'muted', '…and its state is muted');
    ok(await until(() => !fs.existsSync(path.join(D2, 'decker', 'decker.pid'))), '…and Decker is stopped');
    // Every broadcast from unmuting on says Decker can't be heard (here it never can): none passes through "audible"
    // before Decker reports, which would flash the bar's buttons bright.
    const seen = [], ac = new AbortController();
    const events = await fetch(`${b2}/api/events?t=${t2()}`, { signal: ac.signal });
    (async () => { let buf = ''; try { for await (const chunk of events.body) { buf += Buffer.from(chunk).toString();
      for (let i; (i = buf.indexOf('\n\n')) >= 0; buf = buf.slice(i + 2)) { const d = buf.slice(0, i).split('\n').find((l) => l.startsWith('data: ')); if (d) { try { const j = JSON.parse(d.slice(6)); if (j.settings) seen.push(j); } catch {} } } } } catch {} })();
    await until(async () => seen.length > 0);
    const from = seen.length;
    await set2('deckerMuted', false);
    ok(await until(async () => seen.slice(from).some((x) => x.deckerAway === "Voice Operator isn't running")), 'unmuted: Decker starts again and reports');
    const after = seen.slice(from).filter((x) => x.settings.deckerMuted === false);
    ok(after.length > 0 && after[0].deckerAway && after.every((x) => x.deckerAway), `…and the unmute broadcast already says it can't be heard ("${after[0]?.deckerAway}"), as does every one after`);
    ok(after.every((x) => ['off', 'starting', 'away'].includes(x.deckerState?.state)), `…and its state never passes through one that can be heard (${[...new Set(after.map((x) => x.deckerState?.state))].join(', ')})`);
    ac.abort();
    await set2('deckerMuted', true);
    const cfg = JSON.parse(fs.readFileSync(path.join(D2, 'config.json'), 'utf8'));
    ok(cfg.deckerMuted === true && !('decker' in cfg) && !('follow' in cfg), 'the old keys leave the config file at its next write');
  } finally {
    s2.kill();
    await new Promise((r) => setTimeout(r, 300));
    fs.rmSync(D2, { recursive: true, force: true });
  }
}
// Colours, on a board of its own seeded like one from before projects had colours (agents picked their own):
// each project takes its first agent's colour, which then follows it; a second agent keeps its own; a project with
// no agents gets one no other project has. Agents never set colours (register ignores one); the user does.
{
  const D3 = fs.mkdtempSync(path.join(os.tmpdir(), 'card-mode-smoke-colours-'));
  fs.writeFileSync(path.join(D3, 'config.json'), JSON.stringify({ deckerMuted: true }));
  const ag = (key, name, color, project) => [key, { key, name, color, project }];
  fs.writeFileSync(path.join(D3, 'board.json'), JSON.stringify({ seq: 1, cards: [], inbox: [], order: [], pScale: true, agents: Object.fromEntries([
    ag('central', 'Central', 'pink', 'vibagame'), ag('iris', 'Iris', 'purple', 'vibagame'), ag('tamsin', 'Tamsin', 'teal', 'opProxy'),
    ag('wren', 'Wren', 'orange', 'card-mode'), ag('felix', 'Felix', 'pink', 'voiceop'), ag('raiden', 'Raiden', 'blue', 'earwig'), ag('rowan', 'Rowan', 'green', 'research')]),
  projects: Object.fromEntries(['card-mode', 'earwig', 'vibagame', 'laptop', 'voiceop', 'opProxy', 'research'].map((n) => [n, { name: n }])) }));
  const env3 = { ...env, BOARD_PORT: '48294', BOARD_DATA: D3 };
  const b3 = 'http://127.0.0.1:48294', t3 = () => fs.readFileSync(path.join(D3, 'token'), 'utf8').trim();
  const st3 = async () => (await fetch(b3 + '/api/state', { headers: { 'x-card-mode-token': t3() } })).json();
  const post3 = (p, b) => fetch(b3 + p, { method: 'POST', headers: { 'content-type': 'application/json', 'x-card-mode-token': t3() }, body: JSON.stringify(b) });
  const cli3 = (...args) => { try { return execFileSync(process.execPath, [path.join(ROOT, 'tools/board.mjs'), ...args], { env: { ...env3, BOARD_AGENT: '' }, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim(); } catch (e) { return { failed: true, err: String(e.stderr) }; } };
  const start3 = async () => { const s = spawn(process.execPath, [path.join(ROOT, 'server.mjs')], { env: env3, stdio: 'ignore' });
    for (let i = 0; i < 50; i++) { try { await fetch(b3 + '/'); break; } catch { await new Promise((r) => setTimeout(r, 100)); } } return s; };
  let s3 = await start3();
  try {
    const s = await st3(), disk = () => JSON.parse(fs.readFileSync(path.join(D3, 'board.json'), 'utf8'));
    const pc = Object.fromEntries(Object.entries(s.projects).map(([k, p]) => [k, p.color]));
    ok(pc.vibagame === 'pink' && pc.opProxy === 'teal' && pc['card-mode'] === 'orange' && pc.voiceop === 'pink' && pc.earwig === 'blue' && pc.research === 'green',
      `each project takes its first agent's colour (${JSON.stringify(pc)})`);
    ok(pc.laptop === 'purple', `…and a project with no agents one no other project has (${pc.laptop})`);
    const own = Object.fromEntries(Object.entries(disk().agents).filter(([, a]) => a.color).map(([k, a]) => [k, a.color]));
    ok(JSON.stringify(own) === '{"iris":"purple"}', `only Iris keeps a colour of her own; the rest follow their projects (${JSON.stringify(own)})`);
    ok(s.agents.central.color === 'pink' && !('ownColor' in s.agents.central) && s.agents.iris.color === 'purple' && s.agents.iris.ownColor === 'purple' && s.agents.wren.color === 'orange',
      'the page gets the colour each agent wears (ownColor only when it has its own)');
    ok(/project vibagame takes central's colour, pink; iris keeps purple/.test(fs.readFileSync(path.join(D3, 'events.log'), 'utf8')), 'the move is noted in events.log');
    s3.kill(); await new Promise((r) => setTimeout(r, 300));
    const before = fs.readFileSync(path.join(D3, 'board.json'), 'utf8');
    s3 = await start3();
    ok(fs.readFileSync(path.join(D3, 'board.json'), 'utf8') === before && (await st3()).agents.iris.ownColor === 'purple', 'a restart changes nothing (it happens once)');

    // Register: a colour sent is ignored (the CLI says so); a new project gets one of the colours fewest projects have.
    const r = execFileSync(process.execPath, [path.join(ROOT, 'tools/board.mjs'), 'register', '--name', 'Nell', '--color', 'blue', '--project', 'fresh'],
      { env: { ...env3, BOARD_AGENT: '' }, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
    const s2 = await st3();
    ok(r.trim() === 'nell' && !('color' in disk().agents.nell) && !s2.agents.nell.ownColor, 'register ignores --color');
    const others = Object.values(s2.projects).filter((p) => p.name !== 'fresh'), uses = (c) => others.filter((p) => p.color === c).length;
    ok(s2.projects.fresh?.color && uses(s2.projects.fresh.color) === Math.min(...['blue', 'green', 'purple', 'orange', 'pink', 'teal', 'red', 'amber', 'lime', 'cyan', 'indigo', 'brown'].map(uses)),
      `a new project gets a colour as few other projects have as any (${s2.projects.fresh?.color})`);
    ok(s2.agents.nell.color === s2.projects.fresh.color, '…which its agent wears');
    await post3('/api/agent/register', { name: 'Iris', color: 'green', project: 'vibagame' });
    ok((await st3()).agents.iris.color === 'purple', "an agent registering again with a colour can't change its own");

    // The user's colours: an agent's own (null: its project's again), a project's.
    ok((await post3('/api/user/agentColor/central', { color: 'mauve' })).status === 400 && (await post3('/api/user/agentColor/nobody', { color: 'blue' })).status === 404, 'agentColor refuses a colour not in the palette, or an unknown agent');
    ok((await post3('/api/user/agentColor/central', { color: 'teal' })).status === 200 && (await st3()).agents.central.ownColor === 'teal', 'the user gives Central a colour of its own');
    ok((await post3('/api/user/agentColor/central', { color: null })).status === 200 && (await st3()).agents.central.color === 'pink' && !disk().agents.central.color, '…and takes it back: the project\'s again');
    ok(cli3('user', 'color', 'Rowan', 'orange') === 'orange' && (await st3()).agents.rowan.ownColor === 'orange', 'board user color sets one');
    ok(cli3('user', 'color', 'rowan', 'none') === 'green' && !(await st3()).agents.rowan.ownColor, '…and none clears it (prints what it wears)');
    ok((await post3('/api/user/projectColor/vibagame', { color: 'blue' })).status === 200, 'the user sets a project\'s colour');
    { const x = await st3(); ok(x.projects.vibagame.color === 'blue' && x.agents.central.color === 'blue' && x.agents.iris.color === 'purple', '…its agents follow, except one with its own'); }
    ok((await post3('/api/user/projectColor/nowhere', { color: 'blue' })).status === 404 && (await post3('/api/user/projectColor/vibagame', { color: 'grey' })).status === 400, 'projectColor refuses an unknown project or colour');
    ok(cli3('project', 'laptop', '--color', 'teal') === '' && (await st3()).projects.laptop.color === 'teal', 'board project --color sets one');
    ok(cli3('user', 'color', 'Rowan', 'indigo') === 'indigo' && (await post3('/api/user/projectColor/laptop', { color: 'brown' })).status === 200 && cli3('user', 'color', 'rowan', 'none') === 'green', 'the newer colours (indigo, brown…) are in the palette');
    ok(typeof cli3('project', 'laptop', '--color', 'mauve') === 'object', '…but not one outside the palette');

    // Renames keep an agent's own colour: the user's (renameAgent) and its own (register --name with --agent).
    await post3('/api/user/renameAgent/iris', { name: 'Irene' });
    ok((await st3()).agents.irene.ownColor === 'purple', 'a rename by the user keeps its own colour');
    execFileSync(process.execPath, [path.join(ROOT, 'tools/board.mjs'), 'register', '--name', 'Ivy'], { env: { ...env3, BOARD_AGENT: 'irene' }, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
    ok((await st3()).agents.ivy?.ownColor === 'purple', '…and so does renaming itself');
  } finally {
    s3.kill();
    await new Promise((r) => setTimeout(r, 300));
    fs.rmSync(D3, { recursive: true, force: true });
  }
}
// Auto-sleep, on a board of its own with a stub spawner and a tiny idle wait: agents the board started sleep once idle
// (turn reported ended, nothing working, nothing unread, no prompt, no compact), each condition holds it off, and
// anything sent to an asleep agent wakes it (spawn wake), once.
{
  const D4 = fs.mkdtempSync(path.join(os.tmpdir(), 'card-mode-smoke-sleep-'));
  fs.writeFileSync(path.join(D4, 'config.json'), JSON.stringify({ deckerMuted: true }));
  const slog = path.join(D4, 'spawn-args.jsonl'), reg = path.join(D4, 'spawned.json');
  fs.writeFileSync(path.join(D4, 'spawn'), `#!${process.execPath}
const fs = require('fs'), a = process.argv.slice(2), f = ${JSON.stringify(reg)};
fs.appendFileSync(${JSON.stringify(slog)}, JSON.stringify(a) + '\\n');
if (a[0] === 'sleep' || a[0] === 'wake') {
  const s = a[2];
  if (a[0] === 'sleep' && s === 'sess-sfail') { console.error('no sleeping here'); process.exit(3); }
  if (a[0] === 'wake' && s === 'sess-wfail') { console.error('no tmux today'); process.exit(4); }
  if (a[0] === 'wake') Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 400);
  const l = JSON.parse(fs.readFileSync(f, 'utf8')).map((e) => e.session === s ? { ...e, asleep: a[0] === 'sleep' } : e);
  fs.writeFileSync(f, JSON.stringify(l));
  console.log(a[0] === 'sleep' ? 'asleep cm-x' : 'woke cm-x');
}
`, { mode: 0o755 });
  const owned = ['sam', 'quiet', 'busy', 'worker', 'unread', 'asker', 'compacter', 'nosleep', 'w1', 'w2', 'w3', 'w4', 'w5', 'wdis', 'wfail', 'sfail'];
  fs.writeFileSync(reg, JSON.stringify(owned.map((k) => ({ tmux: `cm-${k}`, attach: `tmux attach -t cm-${k}`, session: `sess-${k}` }))));
  const env4 = { ...env, BOARD_PORT: '48293', BOARD_DATA: D4, BOARD_SLEEP_MS: '1500', BOARD_SLEEP_CHECK_MS: '100', BOARD_REVIVE_DELAY_MS: '600000', BOARD_ASKING_LAPSE_MS: '60000' };
  const b4 = 'http://127.0.0.1:48293', t4 = () => fs.readFileSync(path.join(D4, 'token'), 'utf8').trim();
  const st4 = async () => (await fetch(b4 + '/api/state', { headers: { 'x-card-mode-token': t4() } })).json();
  const post4 = (p, b) => fetch(b4 + p, { method: 'POST', headers: { 'content-type': 'application/json', 'x-card-mode-token': t4() }, body: JSON.stringify(b) });
  const cli4 = (agent, ...args) => { try { return execFileSync(process.execPath, [path.join(ROOT, 'tools/board.mjs'), ...args], { env: { ...env4, BOARD_AGENT: agent ?? '' }, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim(); } catch (e) { return { failed: true, err: String(e.stderr) }; } };
  const until = async (cond, ms = 6000) => { for (let t = 0; t < ms; t += 100) { if (await cond()) return true; await new Promise((r) => setTimeout(r, 100)); } return false; };
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  const spawnCalls = () => (fs.existsSync(slog) ? fs.readFileSync(slog, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);
  const called = (what, k) => spawnCalls().filter((a) => a[0] === what && a[2] === `sess-${k}`).length;
  const lifeLog = () => (fs.existsSync(path.join(D4, 'agent-lifecycle.jsonl')) ? fs.readFileSync(path.join(D4, 'agent-lifecycle.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l)) : []);
  const turn = (k, active) => post4('/api/agent/turn', { agent: k, active });
  const asleep = async (k) => (await st4()).agents[k]?.status === 'asleep';
  const s4 = spawn(process.execPath, [path.join(ROOT, 'server.mjs')], { env: env4, stdio: 'ignore' });
  try {
    for (let i = 0; i < 50; i++) { try { await fetch(b4 + '/'); break; } catch { await wait(100); } }
    for (const k of [...owned, 'ext']) await post4('/api/agent/register', { name: k[0].toUpperCase() + k.slice(1), session: `sess-${k}` });
    const s0 = await st4();
    ok(s0.agents.sam.owned && !s0.agents.ext.owned && s0.agents.sam.settings.autoSleep === true, 'agents start with autoSleep on (the board started sam, not ext)');
    ok(s0.agentSettings.some((x) => x.key === 'autoSleep' && x.ownedOnly && x.label === 'Auto-sleep after 60 idle minutes'), 'autoSleep is in the per-agent settings table, marked owned-only');
    ok((await turn('nobody', false)).status === 404 && (await post4('/api/agent/turn', { agent: 'sam', active: 'x' })).status === 400, '/api/agent/turn refuses an unknown agent or a bad active');

    // Each condition holds sleep off; sam (all clear) sleeps meanwhile.
    const samCard = (await (await post4('/api/agent/create', { agent: 'sam', title: 'Sam card', kind: 'update' })).json()).id;
    const workCard = (await (await post4('/api/agent/create', { agent: 'worker', title: 'Long build', kind: 'update' })).json()).id;
    await post4(`/api/agent/working/${workCard}`, { text: 'building in the background' });
    await post4('/api/user/new', { agent: 'unread', text: 'are you there?' }); // sits in its inbox: nobody polls
    await post4('/api/agent/permission', { agent: 'asker', asking: true, tool: 'Bash', summary: 'rm -rf x' });
    await post4('/api/user/compact/compacter', {});
    await post4('/api/user/agentSettings/nosleep', { key: 'autoSleep', value: false });
    for (const k of ['sam', 'ext', 'worker', 'unread', 'asker', 'compacter', 'nosleep', 'sfail', 'w1', 'w2', 'w3', 'w4', 'w5', 'wdis', 'wfail']) await turn(k, false);
    await turn('busy', true);
    ok(await until(() => asleep('sam')), 'an idle agent the board started is put to sleep');
    ok(called('sleep', 'sam') === 1, '…by the spawner: sleep --session <its session>');
    const disk = JSON.parse(fs.readFileSync(path.join(D4, 'board.json'), 'utf8'));
    ok(typeof disk.agents.sam.asleep?.since === 'string' && disk.agents.sam.asleep.session === 'sess-sam', '…marked asleep in board.json');
    const sl = lifeLog().find((e) => e.event === 'sleep' && e.agent === 'sam');
    ok(sl && sl.session === 'sess-sam' && sl.by === 'idle' && sl.satisfied?.length === 5 && sl.openCards?.[0]?.card === samCard, 'agent-lifecycle.jsonl has the sleep: session, idle reasons satisfied, open cards');
    ok(/sam put to sleep \(idle \d+ min: no turn running/.test(fs.readFileSync(path.join(D4, 'events.log'), 'utf8')), '…and events.log a line');
    await wait(1800);
    const s1 = await st4();
    for (const [k, why] of [['ext', 'started elsewhere'], ['quiet', 'no turn reports (old hooks module)'], ['busy', 'a turn running'], ['worker', 'a working line'],
      ['unread', 'an unread event in its inbox'], ['asker', 'a terminal prompt'], ['compacter', 'a compact under way'], ['nosleep', 'autoSleep off']]) {
      ok(s1.agents[k].status !== 'asleep' && called('sleep', k) === 0, `no sleep with ${why}`);
    }
    ok(s1.agents.sfail.status !== 'asleep' && called('sleep', 'sfail') === 1 && lifeLog().some((e) => e.event === 'sleep-failed' && e.agent === 'sfail' && /no sleeping here/.test(e.error)), 'a spawner that can\'t sleep it: noted, not asleep, not tried again at once');
    ok(lifeLog().some((e) => e.event === 'working-start' && e.agent === 'worker' && e.cards[0].card === workCard && e.cards[0].line === 'building in the background'), 'working-start is logged with the card and its line');
    await post4(`/api/agent/working/${workCard}`, { text: '' });
    ok(lifeLog().some((e) => e.event === 'working-stop' && e.agent === 'worker' && e.cards[0].line === 'building in the background'), '…and working-stop with the last line');
    ok(await until(() => asleep('worker')), '…after which it can sleep');

    // Wake triggers. w1–w5, wdis, wfail asleep first.
    ok(await until(async () => { const s = await st4(); return ['w1', 'w2', 'w3', 'w4', 'w5', 'wdis', 'wfail'].every((k) => s.agents[k].status === 'asleep'); }), 'the others fall asleep too');
    const w2card = (await (await post4('/api/agent/create', { agent: 'w2', title: 'W2 card', kind: 'update' })).json()).id;
    ok(called('wake', 'w2') === 0 && await asleep('w2'), 'a card made on its behalf does not wake it');
    const wdisCard = (await (await post4('/api/agent/create', { agent: 'wdis', title: 'Wdis card', kind: 'update' })).json()).id;
    await post4(`/api/user/dismiss/${wdisCard}`, {});
    await wait(500);
    ok(called('wake', 'wdis') === 0 && await asleep('wdis'), 'dismissing its card does not wake it');
    ok((await post4('/api/user/new', { agent: 'w1', text: 'wake up for this' })).status === 200, "a new card for an asleep agent is accepted (it isn't disconnected)");
    await post4(`/api/user/reply/${w2card}`, { text: 'a reply' });
    await post4('/api/agent/message', { agent: 'ext', to: 'w3', text: 'hi from ext' });
    await post4('/api/user/message/w4', { text: 'a side question' });
    { const o = cli4(null, 'user', 'wake', 'W5'); ok(o === 'waking', `board user wake wakes one (${JSON.stringify(o)})`); }
    ok(await until(() => ['w1', 'w2', 'w3', 'w4', 'w5'].every((k) => called('wake', k) === 1)), 'a new card, a reply, an agent message, a Decker question, and Wake each run spawn wake --session');
    const wakes = Object.fromEntries(lifeLog().filter((e) => e.event === 'wake').map((e) => [e.agent, e.trigger]));
    ok(/^new-topic on c\d+/.test(wakes.w1) && /^reply on c\d+ "W2 card"/.test(wakes.w2) && /^message from ext/.test(wakes.w3) && /^message from decker/.test(wakes.w4) && wakes.w5 === 'the user (Wake)', `…each logged with its trigger (${JSON.stringify(wakes)})`);
    ok((await st4()).agents.w1.waking === true || called('wake', 'w1') === 1, 'the page sees it waking');
    // Twice at once: one wake.
    await post4(`/api/user/reply/${w2card}`, { text: 'another' });
    await post4('/api/user/message/w2', { text: 'and another' });
    await wait(600);
    ok(called('wake', 'w2') === 1, "messages while it's waking don't wake it twice");
    ok((await post4('/api/agent/resume', { session: 'sess-w1', agent: 'w1' })).status === 200 && !(await st4()).agents.w1.asleep, 'its session resuming: awake again');
    await post4('/api/agent/register', { name: 'W3', session: 'sess-w3' });
    await turn('w4', false);
    { const s = await st4(); ok(!s.agents.w3.asleep && !s.agents.w4.asleep && s.agents.w3.status !== 'asleep', 'registering, or a turn report, also says it is awake'); }
    ok(lifeLog().some((e) => e.event === 'awake' && e.agent === 'w1' && /resumed/.test(e.how) && /^new-topic/.test(e.trigger)), `awake is logged, with what woke it${lifeLog().some((e) => e.event === 'awake' && e.agent === 'w1' && /^new-topic/.test(e.trigger)) ? '' : ` ${JSON.stringify(lifeLog().filter((e) => e.agent === 'w1'))}`}`);
    ok(await until(async () => (await st4()).agents.wfail.status === 'asleep') && (await post4('/api/user/wake/wfail', {})).status === 500, "a wake that fails: the user's Wake gets the error");
    { const s = await st4(); ok(s.agents.wfail.wakeError === 'no tmux today' && s.agents.wfail.status === 'asleep' && lifeLog().some((e) => e.event === 'wake-failed' && e.agent === 'wfail'), '…kept on the agent for the page (still asleep), and logged'); }
    // Sleep now / autosleep from the CLI.
    ok(cli4(null, 'user', 'sleep', 'ext').failed, "board user sleep refuses an agent the board didn't start");
    { const o = cli4('nosleep', 'autosleep', 'on'); ok(o === 'auto-sleep on' && (await st4()).agents.nosleep.settings.autoSleep === true, `board autosleep on sets its own setting (${JSON.stringify(o)})`); }
    ok(String(cli4('ext', 'autosleep', 'off')).includes('started elsewhere'), '…and says when it means nothing (started elsewhere)');
    await turn('busy', true);
    ok(cli4(null, 'user', 'sleep', 'busy') === 'asleep' && await asleep('busy'), 'board user sleep puts one to sleep now, even mid-turn');
    ok((await post4('/api/user/compact/busy', {})).status === 200 && (await st4()).agents.busy.compact === 'queued', 'compacting an asleep agent queues the compact…');
    ok(await until(() => lifeLog().some((e) => e.event === 'wake' && e.agent === 'busy' && /compact/.test(e.trigger))), '…and wakes it to take it');
    ok((await post4('/api/user/kill/busy', {})).status === 200 && (await st4()).agents.busy.status === 'disconnected', 'killing an asleep agent: gone, no longer asleep');
  } finally {
    s4.kill();
    await new Promise((r) => setTimeout(r, 300));
    fs.rmSync(D4, { recursive: true, force: true });
  }
}
// The built-in spawner's sleep and wake, with a fake tmux, and revive leaving asleep entries alone.
{
  const rd = fs.mkdtempSync(path.join(os.tmpdir(), 'card-mode-sleepwake-'));
  const tlog = path.join(rd, 'tmux.log');
  // has-session: up only once a new-session for it was made (a marker file), down after kill-session.
  fs.writeFileSync(path.join(rd, 'tmux'), `#!/bin/sh
echo "$@" >> ${JSON.stringify(tlog)}
case "$1" in
  has-session) [ -f ${JSON.stringify(rd)}/up-"\${3#=}" ] && exit 0; exit 1;;
  new-session) touch ${JSON.stringify(rd)}/up-"$4"; exit 0;;
  kill-session) rm -f ${JSON.stringify(rd)}/up-"\${3#=}"; exit 0;;
esac
exit 0
`, { mode: 0o755 });
  fs.writeFileSync(path.join(rd, 'up-cm-s'), '');
  fs.mkdirSync(path.join(rd, 'claude', 'projects', '-x'), { recursive: true });
  fs.writeFileSync(path.join(rd, 'claude', 'projects', '-x', 'sid-s.jsonl'), '{}\n');
  fs.writeFileSync(path.join(rd, 'spawned.json'), JSON.stringify([{ tmux: 'cm-s', dir: rd, session: 'sid-s', boot: 500 }, { tmux: 'cm-z', dir: rd, session: 'sid-z', boot: 500, asleep: true }]));
  const env5 = { ...process.env, BOARD_DATA: rd, SPAWN_TMUX: path.join(rd, 'tmux'), SPAWN_BOOT: '1000', SPAWN_CLAUDE: 'claude', SPAWN_SETTLE: '0', CLAUDE_CONFIG_DIR: path.join(rd, 'claude') };
  const sp = (...a) => execFileSync(process.execPath, [path.join(ROOT, 'spawn', 'spawn.mjs'), ...a], { encoding: 'utf8', env: env5, stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  const regOf = () => JSON.parse(fs.readFileSync(path.join(rd, 'spawned.json'), 'utf8'));
  ok(sp('sleep', '--session', 'sid-s') === 'asleep cm-s' && fs.readFileSync(tlog, 'utf8').includes('kill-session -t =cm-s') && regOf().find((e) => e.session === 'sid-s')?.asleep === true, 'the built-in sleep ends the tmux session and keeps the entry, asleep');
  const revived = sp('revive');
  ok(!fs.readFileSync(tlog, 'utf8').includes('new-session') && /left cm-s asleep/.test(revived) && /left cm-z asleep/.test(revived) && regOf().length === 2, 'revive (after a reboot) leaves asleep entries alone, and keeps them');
  ok(/^woke cm-s/.test(sp('wake', '--session', 'sid-s')), 'the built-in wake starts it again');
  const nl = fs.readFileSync(tlog, 'utf8').split('\n').find((l) => l.startsWith('new-session'));
  const w = regOf().find((e) => e.session === 'sid-s');
  ok(nl?.includes('-s cm-s') && nl.includes('--resume') && nl.includes('sid-s') && !w.asleep && w.boot === 1000, '…with claude --resume in a tmux session of the same name; no longer asleep');
  ok(sp('wake', '--session', 'sid-s') === 'cm-s was already up', '…and waking one already up just clears the mark');
  fs.rmSync(rd, { recursive: true, force: true });
}
console.log(failures ? `${failures} failed` : 'all passed');
process.exit(failures ? 1 : 0);
