// Text mode's stand-in for Voice Operator: "speaks" a reply by printing it a word at a time, at about the pace
// of speech, so that typing over it cuts it off exactly as talking over Voice Operator does, and says how far
// the reader got (an offset into the joined parts, as Voice Operator's character_offset is).
import { joined } from './speech.mjs';

export function textSpeaker({ write = (s) => process.stdout.write(s), wordsPerSecond = Number(process.env.DECKER_TEXT_WPS ?? 4) } = {}) {
  return {
    speak(parts) {
      const all = joined(parts);
      // Where each part starts in the joined text, to label it when its first word is printed.
      const starts = [];
      { let at = 0; for (const p of parts) { starts.push(at); at += p.text.length + 1; } }
      const words = [...all.matchAll(/\S+/g)].map((m) => ({ at: m.index, end: m.index + m[0].length, text: m[0] }));
      let i = 0, offset = 0, timer, settle, cut = false;
      const done = new Promise((resolve) => { settle = resolve; });
      const step = () => {
        if (cut) return;
        if (i >= words.length) { write('\n'); settle({ completed: true, offset: all.length }); return; }
        const w = words[i++];
        const part = starts.findLastIndex((s) => s <= w.at);
        const first = starts[part] === w.at;
        write(first ? `${part === 0 ? '' : '\n'}${parts[part].name}: ${w.text}` : ` ${w.text}`);
        offset = w.end;
        if (wordsPerSecond <= 0) step(); else timer = setTimeout(step, 1000 / wordsPerSecond);
      };
      step();
      return {
        done,
        // Cut off: what has been printed is what was heard.
        cancel() { clearTimeout(timer); if (!cut && offset < all.length) { cut = true; write(' —\n'); settle({ completed: false, offset }); } return done; },
      };
    },
  };
}
