// Decker's connection to Voice Operator (a separate macOS app: speech and hands-free listening), through its
// standard client interface, the one Spaceterm's Control uses, and nothing more:
//
// - Hands-free: a control connection on its Unix socket says hello as client "decker" with the trigger word
//   "decker" and its common mishearings. Decker never takes the microphone (no `start`): the user turns
//   hands-free on (Ctrl+Fn on the Mac, or Voice Operator's phone app) and says "Operator, call Decker"; from
//   then on everything they say comes here until "Operator, hang up". Outside a call, "Decker, …" reaches it.
//   Voice Operator sends `transcript`s, `cut-in` (the user talked over Decker: when they began), `speaker`
//   (on/off: "Operator, lock", Mute Speech) and a `quiet` transcript when the speaker goes off.
// - Speech: POST /v1/speech with parts in Decker's voice, tagged client "decker"; followed by long-poll until it
//   ends; stopped with DELETE ?heard_until=<when the user began>, which answers how far the user heard
//   (character_offset, into the parts joined by single spaces, as speech.mjs joins them).
//
// Voice Operator writes where it is (port, socket, pid) to its discovery file while it runs; read on every use.
import fs from 'node:fs';
import os from 'node:os';
import net from 'node:net';
import path from 'node:path';

export const CLIENT = 'decker';
// Decker's voice, for everything it says, agents' parts too: Kokoro's af_bella, its second-best graded voice
// (A-, after af_heart, which Spaceterm's receptionist and Voice Operator's clipboard reader use).
export const VOICE = 'af_bella';
export const TRIGGER = 'decker';
// One spoken word each. Voice Operator refuses a registration naming a word another client has; the one it
// names is dropped and the rest registered (`refused` below).
export const ALIASES = ['dekker', 'decca', 'docker', 'becker', 'dacker', 'deckard', 'decor', 'decked', 'dexter', 'tucker'];
export const DESCRIPTION = 'Decker, the Card Mode receptionist: tells you what came in on the board of agent cards, reads cards aloud, and carries your answers back to the agents.';
export const DISCOVERY = process.env.VOICEOP_DISCOVERY || path.join(os.homedir(), 'Library', 'Application Support', 'VoiceOperator', 'speech-service.json');

const discovery = () => { try { return JSON.parse(fs.readFileSync(DISCOVERY, 'utf8')); } catch { return undefined; } };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// One HTTP call to Voice Operator: { status, body }, or undefined when it isn't running or didn't answer.
export async function request(endpoint, { method = 'GET', body, timeoutMs = 3000 } = {}) {
  const port = discovery()?.port;
  if (!(port > 0)) return undefined;
  try {
    const r = await fetch(`http://127.0.0.1:${port}${endpoint}`, { method, headers: { 'content-type': 'application/json' },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}), signal: AbortSignal.timeout(timeoutMs) });
    return { status: r.status, body: await r.json().catch(() => undefined) };
  } catch { return undefined; }
}

// A finished (or stopped) job, as the speaker interface reports it. Status codes are outcomes here (a stop
// answers 410 with the offset), so the body decides, never the code.
const outcome = (r) => {
  const b = r?.body;
  if (b?.state === 'completed') return { completed: true };
  return { completed: false, offset: Number.isFinite(b?.character_offset) ? b.character_offset : 0, ...(b?.state ? { state: b.state } : { failed: 'no answer from Voice Operator' }) };
};

// The speaker: the same interface as text mode's (text-speaker.mjs). speak(parts) → { done, cancel(at) };
// done → { completed } or { completed: false, offset, muted?, failed? }.
export function voiceSpeaker() {
  return {
    speak(parts) {
      let settle, id, stopAt, stopped = false;
      const done = new Promise((r) => { settle = r; });
      const stop = async (at) => { stopped = true; settle(outcome(await request(`/v1/speech/${encodeURIComponent(id)}?heard_until=${Math.round(at)}`, { method: 'DELETE' }))); };
      (async () => {
        const r = await request('/v1/speech', { method: 'POST', body: { parts: parts.map((p) => ({ text: p.text, ...(p.voice ? { voice: p.voice } : {}) })), client: CLIENT } });
        if (!r) return settle({ completed: false, offset: 0, failed: 'Voice Operator is not running' });
        if (r.status === 503) return settle({ completed: false, offset: 0, muted: true });
        if (!r.body?.id) return settle({ completed: false, offset: 0, failed: `Voice Operator refused the speech (${r.status} ${r.body?.error ?? ''})` });
        id = r.body.id;
        if (stopAt !== undefined) return stop(stopAt); // cut off before Voice Operator had even taken it
        for (let misses = 0; !stopped;) {
          const s = await request(`/v1/speech/${encodeURIComponent(id)}?wait=25`, { timeoutMs: 30000 });
          if (stopped) return;
          if (!s?.body?.state) { if (++misses >= 5) return settle({ completed: false, offset: 0, failed: 'lost track of the speech' }); await sleep(1000); continue; }
          misses = 0;
          if (s.body.state !== 'in_progress') return settle(outcome(s));
        }
      })().catch((e) => settle({ completed: false, offset: 0, failed: e.message }));
      return {
        done,
        cancel(at = Date.now()) { if (!stopped) { if (id) stop(at); else stopAt = at; } return done; },
      };
    },
  };
}

// The hands-free control connection, kept up while Voice Operator runs (reconnected when it restarts, which
// changes its pid). onEvent gets Voice Operator's messages, plus { type: 'connected', voice } once welcomed
// and { type: 'disconnected' } when the connection goes.
export class HandsFree {
  constructor({ voice, onEvent, log = () => {} }) {
    Object.assign(this, { voice, onEvent, log });
    this.aliases = [...ALIASES];
    this.socket = null; this.pid = null; this.welcomed = false; this.holdUntil = 0;
  }
  start() { this.check(); this.timer = setInterval(() => this.check(), 2000); this.timer.unref?.(); }
  stop() { clearInterval(this.timer); this.socket?.destroy(); }

  check() {
    if (Date.now() < this.holdUntil) return;
    const d = discovery();
    if (this.socket && d?.pid === this.pid) return;
    if (this.socket) { const old = this.socket; this.socket = null; old.destroy(); }
    if (this.welcomed) { this.welcomed = false; this.onEvent({ type: 'disconnected' }); }
    if (typeof d?.hands_free_socket !== 'string') return;
    this.pid = d.pid;
    const socket = net.createConnection(d.hands_free_socket);
    this.socket = socket;
    let buffer = '';
    socket.setEncoding('utf8');
    socket.on('connect', () => socket.write(JSON.stringify({ type: 'hello', protocol: 1, client: CLIENT, trigger: TRIGGER, aliases: this.aliases,
      voice: this.voice ?? 'male', description: DESCRIPTION }) + '\n'));
    socket.on('data', (chunk) => {
      buffer += chunk;
      for (let i; (i = buffer.indexOf('\n')) >= 0;) {
        const line = buffer.slice(0, i); buffer = buffer.slice(i + 1);
        let m; try { m = JSON.parse(line); } catch { continue; }
        this.message(m);
      }
    });
    const gone = () => {
      if (this.socket !== socket) return;
      this.socket = null;
      if (this.welcomed) { this.welcomed = false; this.onEvent({ type: 'disconnected' }); }
    };
    socket.on('error', gone);
    socket.on('close', gone);
  }

  message(m) {
    if (m.type === 'welcome') {
      this.welcomed = true;
      if (m.voice) this.voice = m.voice;
      this.log(`registered with Voice Operator as "${TRIGGER}" (${this.aliases.join(', ')}), voice ${this.voice}`);
      this.onEvent({ type: 'connected', voice: this.voice });
      return;
    }
    if (m.type === 'refused') {
      this.log(`Voice Operator refused the registration: ${m.error} ${m.detail ?? ''}`);
      const taken = String(m.detail ?? '').match(/^"([^"]+)"/)?.[1];
      if (m.error === 'trigger_taken' && taken && taken !== TRIGGER) { this.aliases = this.aliases.filter((a) => a !== taken); return; } // reconnect at once without it
      if (m.error === 'invalid_voice') { this.voice = 'female'; return; }
      this.holdUntil = Date.now() + 30000; // "decker" taken, or another Decker connected: try again later
      return;
    }
    this.onEvent(m);
  }
}
