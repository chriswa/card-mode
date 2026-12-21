#!/usr/bin/env node
// Card Mode's built-in spawner: starts a Claude Code session in a detached tmux session, its first prompt
// `/card-mode …`, so the new agent registers itself on the board. See README.md beside this file for the
// contract a replacement (~/.card-mode/spawn) must keep.
//
//   spawn.mjs --dir <dir> [--project <name>] [--name <agent>] [--fork <claude-session-id>] [--permission-mode <mode>]
//   spawn.mjs revive        after a reboot: bring back the sessions it started (claude --resume)
//   spawn.mjs kill --session <claude-session-id>   end a session it started, and forget it (not revived)
//   spawn.mjs sleep --session <claude-session-id>  end a session it started, but keep it (asleep: true) to wake later
//   spawn.mjs wake --session <claude-session-id>   bring an asleep session back (claude --resume), as revive does
//
// Its registry, <board data>/spawned.json (BOARD_DATA, else ~/.card-mode), keeps one entry per session it
// started: { tmux, attach, dir, project, name, session, boot, created, forkOf, asleep, sleptAt }. `session` is the Claude
// session id (given with --session-id, so known from the start); `boot` is when the computer last booted,
// so `revive` can tell a session lost to a reboot (bring it back) from one someone closed (forget it).
// The board reads `attach` (matched by session id) for its "copy the attach command" button. An `asleep` entry
// was put to sleep by the board (auto-sleep, or Sleep now): its tmux session is gone on purpose, `revive` leaves
// it alone, and `wake` brings it back when something arrives for it.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync, spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const DATA_DIR = process.env.BOARD_DATA || path.join(os.homedir(), '.card-mode');
const REGISTRY = path.join(DATA_DIR, 'spawned.json');
const TMUX = process.env.SPAWN_TMUX || 'tmux';
// When this computer booted (seconds); SPAWN_BOOT stands in for it in tests.
const bootTime = () => Number(process.env.SPAWN_BOOT || Math.round(Date.now() / 1000 - os.uptime()));
const fail = (msg) => { process.stderr.write(msg.endsWith('\n') ? msg : msg + '\n'); process.exit(1); };

function args(list) {
  const o = {}, rest = [];
  for (let i = 0; i < list.length; i++) {
    if (list[i].startsWith('--')) o[list[i].slice(2)] = list[i + 1] !== undefined && !list[i + 1].startsWith('--') ? list[++i] : true;
    else rest.push(list[i]);
  }
  return [o, rest];
}

const readRegistry = () => { try { const r = JSON.parse(fs.readFileSync(REGISTRY, 'utf8')); return Array.isArray(r) ? r : []; } catch { return []; } };
function writeRegistry(list) {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  const tmp = `${REGISTRY}.${process.pid}`;
  fs.writeFileSync(tmp, JSON.stringify(list, null, 1) + '\n');
  fs.renameSync(tmp, REGISTRY);
}

const tmux = (...a) => execFileSync(TMUX, a, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
const hasSession = (name) => { try { tmux('has-session', '-t', `=${name}`); return true; } catch { return false; } };
const q = (s) => `'${String(s).replace(/'/g, `'\\''`)}'`; // one shell word

// Where `claude` is, as the user's own login shell finds it (the board may run under launchd with a bare PATH).
const SHELL = process.env.SHELL || '/bin/zsh';
function findClaude() {
  if (process.env.SPAWN_CLAUDE) return process.env.SPAWN_CLAUDE;
  try { return execFileSync(SHELL, ['-ilc', 'command -v claude'], { encoding: 'utf8', timeout: 15000, stdio: ['ignore', 'pipe', 'ignore'] }).trim().split('\n').pop() || 'claude'; }
  catch { return 'claude'; }
}

// A Claude session started from inside another (a board started by an agent) inherits variables that
// break a nested interactive session (CLAUDE_CODE_CHILD_SESSION above all): the whole family is dropped, both
// ours and the tmux server's (whoever started it), before the login shell, whose own settings then apply.
const CLAUDE_VAR = (k) => /^(CLAUDE|ANTHROPIC)/.test(k) || k === 'AI_AGENT';
function scrub() {
  let global = [];
  try { global = tmux('show-environment', '-g').split('\n').map((l) => l.replace(/^-/, '').split('=')[0]); } catch {}
  return [...new Set([...Object.keys(process.env), ...global].filter(CLAUDE_VAR))];
}

// The shell line tmux runs: those variables dropped, then the user's login shell (their PATH, as in a
// terminal), then claude.
function command(claudeArgs) {
  const line = ['exec', findClaude(), ...claudeArgs].map(q).join(' ');
  return ['exec', 'env', ...scrub().flatMap((k) => ['-u', k]), SHELL, '-ilc', line].map(q).join(' ');
}

// Starts tmux session `name` in `dir` running claude, and checks it is still up a moment later. If claude
// exited at once, its last words are the error.
function start(name, dir, claudeArgs) {
  const env = ['BOARD_PORT', 'BOARD_DATA'].filter((k) => process.env[k]).flatMap((k) => ['-e', `${k}=${process.env[k]}`]);
  try { tmux('new-session', '-d', '-s', name, '-c', dir, '-x', '200', '-y', '50', ...env, command(claudeArgs)); }
  catch (e) { fail(`tmux could not start the session: ${String(e.stderr || e.message).trim()}`); }
  try { tmux('set-option', '-t', `=${name}`, 'remain-on-exit', 'on'); } catch {}
  execFileSync('sleep', [process.env.SPAWN_SETTLE || '2']);
  let dead = !hasSession(name), out = '';
  if (!dead) {
    try { dead = tmux('display-message', '-p', '-t', `=${name}`, '#{pane_dead}').trim() === '1'; } catch {}
    if (dead) { try { out = tmux('capture-pane', '-p', '-t', `=${name}:`).trim(); } catch {} try { tmux('kill-session', '-t', `=${name}`); } catch {} }
    else try { tmux('set-option', '-t', `=${name}`, 'remain-on-exit', 'off'); } catch {}
  }
  if (dead) fail(`claude exited at once${out ? `:\n${out.split('\n').slice(-12).join('\n')}` : ''}`);
}

// Does Claude Code have a transcript for this session (so `claude --resume` can open it)?
function hasTranscript(session) {
  const projects = path.join(process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude'), 'projects');
  try { return fs.readdirSync(projects).some((d) => fs.existsSync(path.join(projects, d, `${session}.jsonl`))); } catch { return false; }
}

// The new session's first prompt: the skill, told who to be. (A fork carries its parent's conversation, so it is
// told plainly that it is someone new, and not to rename its parent by registering with the parent's --agent.)
function firstPrompt({ name, project, fork }) {
  const who = `${name ? `as ${name}` : 'under a name of your own'}${project ? `, project ${project}` : ''}`;
  if (fork) {
    return `/card-mode You are a fork: the conversation above is another board agent's, copied into this new session. ` +
      `You are a new agent, not that one. Register ${who} (a name no agent on the board has; run board register ` +
      `without --agent and without BOARD_AGENT, or you would rename the agent you were forked from), leave the other ` +
      `agent's cards and listener to it, then give the user your link and listen for them on the board.`;
  }
  return `/card-mode Register ${who}.`;
}

// How a registry entry comes back (revive, wake): its conversation resumed, or, if it never got as far as a
// transcript, a fresh start under the same session id.
function resumeArgs(e) {
  const mode = e.permissionMode ? ['--permission-mode', e.permissionMode] : [];
  return hasTranscript(e.session) ? ['--resume', e.session, ...mode] : [...mode, '--session-id', e.session, firstPrompt(e)];
}

const slug = (s) => String(s).toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 30);
function uniqueName(base) {
  for (let i = 1; ; i++) { const n = i === 1 ? base : `${base}-${i}`; if (!hasSession(n) && !readRegistry().some((e) => e.tmux === n)) return n; }
}

// Claude Code's first-run questions, answered so a spawned session gets straight to /card-mode: the user chose the
// directory on the board, which is the trust the folder dialog asks for. Each is matched on its screen text and
// answered once; anything unrecognised is left for the user (`tmux attach`). Runs detached for a minute and a half.
const DIALOGS = [
  { name: 'trust', seen: /Yes, I trust this folder/, keys: ['Down', 'Enter'] }, // 'No, exit' is the default: down to 'Yes, I trust this folder'
  { name: 'bypass', seen: /Bypass Permissions mode/i, keys: ['2'] }, // 2. Yes, I accept
  { name: 'auto-mode', seen: /Teach auto mode about your environment/i, keys: ['2'] }, // 2. Not now
];
function answerLater(name) {
  try { spawn(process.execPath, [fileURLToPath(import.meta.url), 'answer', name], { detached: true, stdio: 'ignore', env: process.env }).unref(); } catch {}
}

const [cmd] = process.argv.slice(2);
if (cmd === 'answer') {
  const name = process.argv[3], done = new Set(), until = Date.now() + 90000;
  let started = false;
  while (Date.now() < until) {
    if (!hasSession(name)) { if (started) break; execFileSync('sleep', ['1']); continue; } // not up yet, or gone
    started = true;
    let screen = '';
    try { screen = tmux('capture-pane', '-p', '-t', `=${name}:`); } catch { break; }
    for (const d of DIALOGS) {
      if (done.has(d.name) || !d.seen.test(screen)) continue;
      try { tmux('send-keys', '-t', `=${name}:`, ...d.keys); done.add(d.name); } catch {}
    }
    execFileSync('sleep', ['1']);
  }
  process.exit(0);
}
if (cmd === 'revive') {
  // After a reboot: every entry whose tmux session is gone comes back (`claude --resume <session>`, or a fresh
  // start under the same session id if it never got as far as a transcript). Gone in this same boot means someone
  // closed it: forgotten.
  const boot = bootTime();
  const keep = [];
  for (const e of readRegistry()) {
    if (e.asleep) { keep.push(e); console.log(`left ${e.tmux} asleep (it wakes when something arrives for it)`); continue; }
    if (hasSession(e.tmux)) { keep.push(e); continue; }
    if (Math.abs(boot - (e.boot ?? boot)) < 120) { console.log(`forgot ${e.tmux} (closed)`); continue; }
    if (!fs.existsSync(e.dir)) { console.log(`forgot ${e.tmux} (${e.dir} is gone)`); continue; }
    const claudeArgs = resumeArgs(e);
    try {
      tmux('new-session', '-d', '-s', e.tmux, '-c', e.dir, '-x', '200', '-y', '50',
        ...['BOARD_PORT', 'BOARD_DATA'].filter((k) => process.env[k]).flatMap((k) => ['-e', `${k}=${process.env[k]}`]), command(claudeArgs));
      answerLater(e.tmux);
      console.log(`revived ${e.tmux} (${claudeArgs[0] === '--resume' ? `claude --resume ${e.session}` : 'started again: no transcript yet'})`);
      keep.push({ ...e, boot });
    } catch (err) {
      console.log(`could not revive ${e.tmux}: ${String(err.stderr || err.message).trim()}`);
      keep.push(e); // try again at the next start
    }
  }
  writeRegistry(keep);
  process.exit(0);
}

if (cmd === 'kill') {
  // The board's Kill button: end the tmux session holding this Claude session and drop it from the registry, so
  // a reboot doesn't bring it back. Already gone: just forgotten.
  const [k] = args(process.argv.slice(3));
  if (typeof k.session !== 'string' || !k.session) fail('usage: spawn kill --session <claude-session-id>');
  const list = readRegistry(), e = list.find((x) => x.session === k.session);
  if (!e) fail(`no session ${k.session} among the ones this spawner started`);
  if (hasSession(e.tmux)) {
    try { tmux('kill-session', '-t', `=${e.tmux}`); }
    catch (err) { fail(`tmux could not kill ${e.tmux}: ${String(err.stderr || err.message).trim()}`); }
  }
  writeRegistry(readRegistry().filter((x) => x.session !== k.session));
  console.log(`killed ${e.tmux}`);
  process.exit(0);
}

if (cmd === 'sleep') {
  // The board's auto-sleep (or Sleep now): end the tmux session like kill, but keep the entry, marked asleep, so
  // `wake` can resume it and `revive` leaves it be. Already gone: just marked.
  const [k] = args(process.argv.slice(3));
  if (typeof k.session !== 'string' || !k.session) fail('usage: spawn sleep --session <claude-session-id>');
  const e = readRegistry().find((x) => x.session === k.session);
  if (!e) fail(`no session ${k.session} among the ones this spawner started`);
  if (hasSession(e.tmux)) {
    try { tmux('kill-session', '-t', `=${e.tmux}`); }
    catch (err) { fail(`tmux could not end ${e.tmux}: ${String(err.stderr || err.message).trim()}`); }
  }
  writeRegistry(readRegistry().map((x) => (x.session === k.session ? { ...x, asleep: true, sleptAt: new Date().toISOString() } : x)));
  console.log(`asleep ${e.tmux}`);
  process.exit(0);
}

if (cmd === 'wake') {
  // Bring an asleep session back: `claude --resume <session>` in a new tmux session of the same name, in its
  // directory, as revive does after a reboot (the plugin's reconnect gets it listening again). Its tmux session
  // already up (someone resumed it by hand): just no longer asleep.
  const [k] = args(process.argv.slice(3));
  if (typeof k.session !== 'string' || !k.session) fail('usage: spawn wake --session <claude-session-id>');
  const e = readRegistry().find((x) => x.session === k.session);
  if (!e) fail(`no session ${k.session} among the ones this spawner started`);
  const awake = (x) => { const { asleep: _a, sleptAt: _s, ...rest } = x; return { ...rest, boot: bootTime() }; };
  if (hasSession(e.tmux)) {
    writeRegistry(readRegistry().map((x) => (x.session === k.session ? awake(x) : x)));
    console.log(`${e.tmux} was already up`);
    process.exit(0);
  }
  if (!fs.existsSync(e.dir)) fail(`its directory ${e.dir} is gone`);
  answerLater(e.tmux);
  start(e.tmux, e.dir, resumeArgs(e));
  writeRegistry(readRegistry().map((x) => (x.session === k.session ? awake(x) : x)));
  console.log(`woke ${e.tmux}: ${e.attach ?? `tmux attach -t ${e.tmux}`}`);
  process.exit(0);
}

const [o] = args(process.argv.slice(2));
if (typeof o.dir !== 'string') fail('usage: spawn --dir <dir> [--project <name>] [--name <agent>] [--fork <claude-session-id>] [--permission-mode <mode>]');
const dir = path.resolve(o.dir.replace(/^~(?=\/|$)/, os.homedir()));
if (!fs.statSync(dir, { throwIfNoEntry: false })?.isDirectory()) fail(`no such directory: ${dir}`);
try { tmux('-V'); } catch { fail('tmux is not installed (brew install tmux), or write your own spawner: see spawn/README.md'); }
const name = typeof o.name === 'string' && o.name.trim() ? o.name.trim() : undefined;
const project = typeof o.project === 'string' && o.project.trim() ? o.project.trim() : undefined;
const fork = typeof o.fork === 'string' && o.fork.trim() ? o.fork.trim() : undefined;
const permissionMode = typeof o['permission-mode'] === 'string' && o['permission-mode'].trim() ? o['permission-mode'].trim() : undefined; // claude --permission-mode
const modeArgs = (m) => (m ? ['--permission-mode', m] : []);

const session = crypto.randomUUID();
const tmuxName = uniqueName(`cm-${(name && slug(name)) || `agent-${session.slice(0, 4)}`}`);
const claudeArgs = [...(fork ? ['--resume', fork, '--fork-session'] : []), ...modeArgs(permissionMode), '--session-id', session, firstPrompt({ name, project, fork })];
answerLater(tmuxName); // before start's wait: a trust dialog shows within its settle time
start(tmuxName, dir, claudeArgs);
const attach = `tmux attach -t ${tmuxName}`;
writeRegistry([...readRegistry(), { tmux: tmuxName, attach, dir, ...(project ? { project } : {}), ...(name ? { name } : {}), session,
  boot: bootTime(), created: new Date().toISOString(), ...(fork ? { forkOf: fork } : {}), ...(permissionMode ? { permissionMode } : {}) }]);
console.log(`started ${tmuxName}: ${attach}`);
