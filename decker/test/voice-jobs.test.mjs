// Speech jobs Decker leaves in Voice Operator's hands (it exited mid-speech, or Voice Operator held the speech
// while the user talked) are stopped: by stopAll() on the way out, or by the next Decker when it starts.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fakeVoiceOperator } from './fake-voice-operator.mjs';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'decker-jobs-'));
const vo = await fakeVoiceOperator(dir, { charsPerSecond: 5 });
process.env.VOICEOP_DISCOVERY = vo.discovery;
const { voiceSpeaker } = await import('../voice-operator.mjs');
const jobsFile = path.join(dir, 'speech-jobs.json');
const until = async (cond, ms = 3000) => { for (let t = 0; t < ms && !cond(); t += 25) await new Promise((r) => setTimeout(r, 25)); return cond(); };
const listed = () => { try { return JSON.parse(fs.readFileSync(jobsFile, 'utf8')); } catch { return []; } };

test.after(() => { vo.close(); fs.rmSync(dir, { recursive: true, force: true }); });

test('a job left behind by a Decker that died is stopped when the next one starts', async () => {
  const first = voiceSpeaker({ jobsFile });
  first.speak([{ text: 'A long piece of news that was still waiting to be played.' }]);
  assert.ok(await until(() => listed().length === 1), 'the job is listed while Voice Operator has it');
  const [id] = listed();
  voiceSpeaker({ jobsFile }); // the first one died without cleaning up; the next starts
  assert.ok(await until(() => vo.deletes.some((d) => d.id === id)), 'the next Decker stops it');
});

test('stopAll stops what is still playing, and a finished job leaves the list', async () => {
  const s = voiceSpeaker({ jobsFile });
  const { done } = s.speak([{ text: 'Another long piece of news, still playing when Decker leaves.' }]);
  assert.ok(await until(() => listed().length === 1));
  const [id] = listed();
  await s.stopAll();
  assert.ok(vo.deletes.some((d) => d.id === id), 'stopped on the way out');
  await done;
  assert.ok(await until(() => listed().length === 0), 'and no longer listed');
});
