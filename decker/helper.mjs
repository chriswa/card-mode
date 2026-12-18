// Decker's helper: a short-lived headless Claude that answers one question by looking around the user's files,
// such as where a project lives. "Soft" read-only, at the owner's choice: it has the ordinary file tools and Bash,
// never asks (bypassPermissions), and its prompt tells it plainly to only investigate and never change anything.
// No web tools, no MCP servers, no customizations (--safe-mode). Run in the helpers folder (Settings → Voice →
// Helpers folder). DECKER_HELPER_CMD stands in (tests): run in that folder with the prompt as its one argument,
// its stdout taken as the answer.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, execFileSync } from 'node:child_process';

export const HELPER_MODEL = 'sonnet';
export const HELPER_MS = Number(process.env.DECKER_HELPER_MS ?? 180000);
export const HELPER_TOOLS = 'Read,Glob,Grep,Bash';

export function helperPrompt(question, now) {
  return `You help Decker, a voice assistant, answer one question by looking at the user's computer. It is now ${now}. ` +
    `The user's home folder is ${os.homedir()}. Only investigate: you may use any tools and commands that just look, such as ls, find, ` +
    'date and git log, show, status or diff, but never change anything: no writing, moving or deleting files, no commits or other git ' +
    'changes, no installs, nothing over the network. ' +
    'Look quickly: you have about two minutes. Start with ls of the home folder, then the likely folders in it (such as research, ' +
    'projects, src, code, dev, Developer, repos, work), a level or two deep. Never search the whole home folder or disk at once ' +
    '(it is huge and takes minutes): keep every find to one folder with -maxdepth 3 or less, and skip Library, node_modules, ' +
    '.Trash and other dependency or cache folders. A project folder usually has .git, package.json, ' +
    'Package.swift, go.mod, Cargo.toml, pyproject.toml, an .xcodeproj, a Makefile or a README. Names may be misheard by dictation: ' +
    'match loosely (spaces, dashes, similar sounds). Answer in a few short plain sentences that Decker can read aloud or act on: ' +
    'if you are confident, the one absolute path; if several are plausible, up to four candidates, each an absolute path with a ' +
    'one-line reason; if nothing fits, say "not found" and where you looked. No markdown.\n\nThe question: ' + question;
}

let cli;
function findClaudeCli() {
  if (cli !== undefined) return cli;
  try { cli = execFileSync(process.env.SHELL || '/bin/zsh', ['-ilc', 'command -v claude'], { encoding: 'utf8', timeout: 10000 }).trim().split('\n').pop() || null; }
  catch { cli = null; }
  return cli;
}

export function helperArgs(prompt) {
  return ['-p', '--model', HELPER_MODEL, '--safe-mode', '--strict-mcp-config', '--add-dir', os.homedir(), '--tools', HELPER_TOOLS,
    '--permission-mode', 'bypassPermissions', '--no-session-persistence', '--output-format', 'json', '--', prompt];
}

// The helpers folder: Settings' value (~ expanded), else ~/decker-helpers; made if missing.
export function helpersDir(setting) {
  const dir = path.resolve(String(setting || '~/decker-helpers').replace(/^~(?=$|\/)/, os.homedir()));
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

// Ask once: resolves { text } or { error }, with timedOut set when it ran out of time. Never rejects. In its own
// process group, so running out of time also ends whatever commands it left running (a find over the whole disk).
export function askHelper(question, { dir, now, ms = HELPER_MS, cmd = process.env.DECKER_HELPER_CMD } = {}) {
  const prompt = helperPrompt(question, now);
  const stub = cmd;
  cmd = stub || findClaudeCli();
  if (!cmd) return Promise.resolve({ error: 'no claude command found' });
  const args = stub ? [prompt] : helperArgs(prompt);
  // Not as a child of whatever Claude Code session started this. A slow command fails after 30s rather than going
  // on in the background (which would keep the helper from ending).
  const env = { ...Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(CLAUDE|ANTHROPIC)/.test(k) && k !== 'AI_AGENT')),
    BASH_DEFAULT_TIMEOUT_MS: '30000', BASH_MAX_TIMEOUT_MS: '60000', CLAUDE_CODE_DISABLE_BACKGROUND_TASKS: '1' };
  return new Promise((resolve) => {
    let out = '', err = '', timedOut = false;
    let child;
    try { child = spawn(cmd, args, { cwd: dir, env, detached: true, stdio: ['ignore', 'pipe', 'pipe'] }); } catch (e) { return resolve({ error: String(e.message) }); }
    const kill = () => { try { process.kill(-child.pid, 'SIGKILL'); } catch { try { child.kill('SIGKILL'); } catch {} } };
    const timer = setTimeout(() => { timedOut = true; kill(); }, ms);
    child.stdout.on('data', (d) => { if (out.length < 1 << 22) out += d; });
    child.stderr.on('data', (d) => { if (err.length < 1 << 16) err += d; });
    child.on('error', (e) => { clearTimeout(timer); resolve({ error: String(e.message) }); });
    child.on('close', (code) => {
      clearTimeout(timer);
      kill(); // anything it started that is still running
      if (timedOut) return resolve({ error: 'timed out', timedOut: true });
      if (code !== 0) return resolve({ error: String(err || `exited with ${code}`).trim().split('\n')[0].slice(0, 200) });
      let text = out;
      if (!stub) { try { const j = JSON.parse(text); if (j.is_error) return resolve({ error: String(j.result ?? 'failed').slice(0, 200) }); text = String(j.result ?? ''); } catch {} }
      resolve({ text: text.trim() });
    });
  });
}
