#!/usr/bin/env node
// Starts a private board (its own port and data, nothing touches yours), seeds it with cards of
// different heights, and prints a link that runs the in-browser animation checks (src/selftest.ts):
//
//   node tools/anim-test.mjs [animms]     # animms: animation length for the run (default 2000, linear)
//
// Open the link in Chrome; the results appear in a panel on the page (and in window.__animTest).
// The board keeps running until you press Ctrl-C.
import { spawn, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PORT = 48297;
const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'card-mode-anim-'));
fs.writeFileSync(path.join(DATA, 'config.json'), JSON.stringify({ deckerMuted: true })); // no Decker on a test board
const env = { ...process.env, VOICEOP_DISCOVERY: path.join(DATA, 'no-voice-operator.json'), BOARD_PORT: String(PORT), BOARD_DATA: DATA, CLAUDE_SESSION_ID: '', CLAUDE_CODE_SESSION_ID: '' }; // several test agents from one session: no renames
const ms = Number(process.argv[2]) || 2000;

const server = spawn(process.execPath, [path.join(ROOT, 'server.mjs')], { env, stdio: 'ignore' });
process.on('SIGINT', () => { server.kill(); fs.rmSync(DATA, { recursive: true, force: true }); process.exit(0); });
for (let i = 0; i < 50; i++) {
  try { await fetch(`http://127.0.0.1:${PORT}/`); break; } catch { await new Promise((r) => setTimeout(r, 100)); }
}

const board = (...args) => execFileSync(process.execPath, [path.join(ROOT, 'tools/board.mjs'), ...args], { env: { ...env, BOARD_AGENT: 'tess' }, encoding: 'utf8' }).trim();
board('register', '--name', 'Tess', '--color', 'teal', '--project', 'demo');
const lorem = (n) => Array.from({ length: n }, (_, i) => `Line ${i + 1} of a reply long enough to wrap across the card at its usual width, so heights differ.`).join(' ');
for (const [title, replies] of [['Short one', 0], ['Two replies', 2], ['Long thread', 5], ['Medium', 1], ['Another long one', 4], ['Last card', 2], ['Tail', 1]]) {
  const id = board('create', '--kind', 'update', '--title', title, '--body', `The body of "${title}".`, '--needs-you', 'Look at this?');
  for (let i = 0; i < replies; i++) board('reply', id, lorem(1 + (i % 3)), '--done', 'seeded');
}
// Tess keeps listening, so the board counts her as connected (new cards can go to her).
const listener = spawn(process.execPath, [path.join(ROOT, 'tools/board.mjs'), 'watch'], { env: { ...env, BOARD_AGENT: 'tess' }, stdio: 'ignore' });
process.on('exit', () => listener.kill());
const token = fs.readFileSync(path.join(DATA, 'token'), 'utf8').trim();
console.log(`http://127.0.0.1:${PORT}/?t=${token}&selftest=anim&animms=${ms}&ease=linear`);
console.log('(Keep the mouse off the page while it runs: resting on it counts as hovering. Ctrl-C stops the test board and deletes its data)');
