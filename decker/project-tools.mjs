// Decker's project tools: finding a project the board doesn't know (ask_helper, a headless Claude that looks around
// the user's files: helper.mjs) and adding it (add_project, the board's Add project). Each tool's name, help line,
// check and action live here together, so they move as one; prompt.mjs puts the help lines and the flow into
// Decker's instructions, decker.mjs calls check and act (act gets `now`, the clock line, from it: prompt.mjs imports
// this file, so this one can't import it back).
import os from 'node:os';
import path from 'node:path';
import { askHelper, helpersDir } from './helper.mjs';

const PROJECT_NAME = /^[\w. -]{1,40}$/; // the board's rule (/api/user/addProject)
const clip = (s, n) => { s = String(s ?? ''); return s.length > n ? `${s.slice(0, n)}…` : s; };
// A project's name from its folder, when the user gave none: the folder's name, made to fit the board's rule.
export const nameFromDir = (dir) => path.basename(String(dir)).replace(/[^\w. -]+/g, '-').replace(/^[-. ]+|[-. ]+$/g, '').slice(0, 40) || 'project';

export const PROJECT_TOOLS = {
  ask_helper: {
    help: '{"tool": "ask_helper", "question": "..."} puts a question about the user\'s computer to a helper that looks through their files without changing anything, such as where a project\'s folder is. It answers in a minute or two, as an event (THE HELPER ANSWERS); the action itself returns at once. Never use it for development work, which is for agents.',
    check(t) {
      return String(t.question ?? '').trim() ? [] : ['ask_helper needs "question"'];
    },
    async act(t, decker, { now }) {
      const question = String(t.question).trim();
      let setting;
      try { setting = (await decker.board.get('/api/settings')).settings?.find((s) => s.key === 'helpersDir')?.value; } catch {}
      const dir = helpersDir(setting);
      const ms = decker.helperMs;
      askHelper(question, { dir, now: now(), ...(ms ? { ms } : {}) }).then((r) => decker.helperAnswered(question, r));
      return 'asked the helper; its answer comes as an event in a minute or two';
    },
  },
  add_project: {
    help: '{"tool": "add_project", "dir": "<full path>", "name": "...", "icon": "..."} adds that folder to the board as a project, so agents can be started in it. "name" only if the user gave one (else the folder\'s name); "icon" only if they described one (else the board finds or draws it). The board refuses a folder that does not look like a project or is one already, and says why.',
    check(t, { state }) {
      const bad = [];
      if (typeof t.dir !== 'string' || !/^[~/]/.test(t.dir)) bad.push('add_project needs "dir", a full path');
      if (t.name !== undefined && !PROJECT_NAME.test(String(t.name))) bad.push('a project "name" is letters, digits, spaces, ., - or _ (up to 40)');
      else if (t.name !== undefined && Object.hasOwn(state.projects ?? {}, t.name)) bad.push(`there is already a project called ${t.name}`);
      if (t.icon !== undefined && typeof t.icon !== 'string') bad.push('add_project "icon" must be text');
      return bad;
    },
    async act(t, decker) {
      const dir = path.resolve(String(t.dir).replace(/^~(?=$|\/)/, os.homedir()));
      const name = t.name ?? nameFromDir(dir);
      // strict: the board checks the folder looks like a project and isn't one already (the page's button doesn't).
      const r = await decker.board.post('/api/user/addProject', { name, dir, strict: true, ...(t.icon ? { icon: t.icon } : {}) });
      return `added the project ${r.name} (${r.dir}); its icon is being ${t.icon ? 'drawn' : 'found'}; agents can be started in it now`;
    },
  },
};

// What Decker hears when the helper is done: { line } for its news.
export function helperLine(question, r) {
  const q = `your question "${clip(question, 200)}"`;
  if (r.timedOut) return `THE HELPER TIMED OUT on ${q}: it found nothing in time.`;
  if (r.error) return `THE HELPER FAILED on ${q}: ${r.error}.`;
  return `THE HELPER ANSWERS ${q}: ${clip(r.text, 1500) || '(nothing)'}`;
}

export const PROJECT_FLOW = 'When the user asks to add a project, or names one the board does not have (look with list_agents first) and wants an agent there, ask_helper where it is, tell the user you are looking, and wait for the answer. When it names one folder with confidence, add_project it and tell the user it is added. When it gives several candidates or is unsure, read them briefly (each by its folder name and where it is, in plain words) and ask the user which, or ask for a hint and ask the helper again; never guess. When it is not found, say so and ask for a hint. Once a project is added, start_agent there only if the user wants work done in it, with what they said they want as its first message; adding a project never starts an agent by itself. The helper\'s answers are for you: tell the user what it found in your own words, never reading out a path.';
