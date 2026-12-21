// Decker's model: one long-lived Sonnet session through claude-print-daemon (chriswa-devkit), as Spaceterm's
// Control does: kept warm for an hour, compacted 55 minutes after the last turn while the cache is still warm
// (--auto-compact), and compacted in the background as soon as a turn ends above COMPACT_ABOVE tokens, so the
// context never grows large. A request that arrives mid-compaction waits for it.
// DECKER_MODEL_CMD: a stand-in (the tests' fake model): given {prompt, systemPrompt, sessionId} as JSON on
// stdin, it prints the daemon's answer ({result, session_id, context_tokens}).
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

export const MODEL = { model: 'sonnet', effort: 'low' };
export const COMPACT_ABOVE = Number(process.env.DECKER_COMPACT_ABOVE || 80000);

export class Busy extends Error {}

function run(cmd, args, stdin) {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { stdio: ['pipe', 'pipe', 'pipe'] });
    let out = '', err = '';
    child.stdout.setEncoding('utf8').on('data', (d) => { out += d; });
    child.stderr.setEncoding('utf8').on('data', (d) => { err += d; });
    child.on('error', reject);
    child.on('close', (code) => {
      if (code !== 0) return reject(/409 Conflict/.test(err) ? new Busy(err.trim()) : new Error(`${cmd} exited ${code}: ${(err || out).trim().slice(0, 500)}`));
      try { resolve(JSON.parse(out)); } catch { reject(new Error(`${cmd} printed no JSON: ${out.slice(0, 300)}`)); }
    });
    child.stdin.end(stdin);
  });
}

export function makeModel({ dir }) {
  const fake = process.env.DECKER_MODEL_CMD;
  const bin = process.env.CLAUDE_PRINT_DAEMON_BIN || 'claude-print-daemon';
  return {
    async ask({ prompt, systemPrompt, sessionId }) {
      if (fake) return run(fake, [], JSON.stringify({ prompt, systemPrompt, sessionId }));
      const args = ['ask', '--tag', 'decker', '-m', MODEL.model, '-e', MODEL.effort, '--keep-alive', '60m', '--priority', '--auto-compact', '--compact-above', String(COMPACT_ABOVE)];
      if (sessionId) args.push('-s', sessionId);
      if (systemPrompt !== undefined) {
        // A file named by its contents: the daemon reads it when the process starts.
        const f = path.join(dir, `system-${crypto.createHash('sha256').update(systemPrompt).digest('hex').slice(0, 12)}.txt`);
        if (!fs.existsSync(f)) fs.writeFileSync(f, systemPrompt);
        args.push('--system-file', f);
      }
      const r = await run(bin, args, prompt);
      if (r.is_error) throw new Error(`claude reported an error: ${r.result}`);
      return r;
    },
    // A fresh Claude process for the session: compacting it resumes it in a new process, which picks up the current
    // login (a long-lived process can hold one that expired). Used once after a login error.
    async refresh(sessionId) {
      if (fake || !sessionId) return;
      await run(bin, ['compact', '-s', sessionId, '-m', MODEL.model, '-e', MODEL.effort, '--tag', 'decker'], '');
    },
  };
}
