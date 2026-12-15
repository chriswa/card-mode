// Each agent's voice: a Kokoro voice of Voice Operator's, given the first time the agent speaks and kept
// (<board data>/decker/voices.json). Voices nobody has yet go first, then the least used. af_heart is left
// out (Voice Operator's clipboard reader), and so is Decker's own.
import fs from 'node:fs';
import path from 'node:path';

export const FEMALE = ['af_alloy', 'af_aoede', 'af_bella', 'af_jessica', 'af_kore', 'af_nova', 'af_river', 'af_sarah', 'af_sky', 'bf_alice', 'bf_emma', 'bf_isabella', 'bf_lily'];
export const MALE = ['am_adam', 'am_echo', 'am_eric', 'am_fenrir', 'am_liam', 'am_michael', 'am_onyx', 'am_puck', 'bm_daniel', 'bm_fable', 'bm_george', 'bm_lewis'];

// Alternating, so agents one after another sound different.
const ALL = FEMALE.flatMap((f, i) => [f, MALE[i]]).filter(Boolean);

export function voices(dir) {
  const file = path.join(dir, 'voices.json');
  const data = (() => { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return {}; } })();
  data.agents ??= {};
  const save = () => fs.writeFileSync(file, JSON.stringify(data, null, 1));
  const pick = (pool, not) => {
    const uses = (v) => Object.values(data.agents).filter((x) => x === v).length;
    const free = pool.filter((v) => v !== data.decker && v !== not);
    return free.sort((a, b) => uses(a) - uses(b))[0] ?? pool[0];
  };
  return {
    decker: () => data.decker,
    setDecker(v) { if (v && v !== data.decker) { data.decker = v; save(); } },
    of(who) {
      if (who === 'decker') return data.decker;
      if (!data.agents[who]) { data.agents[who] = pick(ALL); save(); }
      return data.agents[who];
    },
    // A new voice for an agent: "female", "male", or any (a different one from the same pool).
    change(who, kind) {
      const now = data.agents[who];
      const pool = kind === 'female' ? FEMALE : kind === 'male' ? MALE : (FEMALE.includes(now) ? FEMALE : MALE);
      data.agents[who] = pick(pool, now);
      save();
      return data.agents[who];
    },
  };
}
