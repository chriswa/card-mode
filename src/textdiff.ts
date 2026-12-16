// What changed between two versions of some text, as the runs of the new text that weren't there before
// (deleted text has no place in the new text, so it isn't reported). Word-wise: the texts are cut into words,
// runs of spaces and single punctuation marks, and the longest common sequence of those is kept. A word swapped
// for a similar one ("color" for "colour", "4" for "42") is narrowed to the letters that changed, when that
// leaves at most half the word lit; a word that only lost letters is reported whole (else nothing would show).
// Runs are trimmed of surrounding space, and runs of nothing but space are dropped.

const TOKEN = /\s+|[\p{L}\p{N}_]+|[^\s\p{L}\p{N}_]/gu;
const WORD = /^[\p{L}\p{N}_]+$/u;
const tokens = (s: string) => s.match(TOKEN) ?? [];

// Longest common subsequence of a and b, as pairs [i, j] of matching indexes, in order. Above `limit` cells
// it gives up (returns null) rather than spend the memory: the caller treats the whole middle as changed.
function lcs<T>(a: T[], b: T[], limit = 400_000): [number, number][] | null {
  const n = a.length, m = b.length;
  if (n * m > limit) return null;
  const w = m + 1, t = new Uint32Array((n + 1) * w);
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      t[i * w + j] = a[i] === b[j] ? t[(i + 1) * w + j + 1]! + 1 : Math.max(t[(i + 1) * w + j]!, t[i * w + j + 1]!);
    }
  }
  const out: [number, number][] = [];
  let i = 0, j = 0;
  while (i < n && j < m) {
    if (a[i] === b[j]) { out.push([i, j]); i++; j++; }
    else if (t[(i + 1) * w + j]! >= t[i * w + j + 1]!) i++;
    else j++;
  }
  return out;
}

// The [start, end) character ranges of `next` that are new relative to `prev`.
export function insertedRuns(prev: string, next: string): [number, number][] {
  if (prev === next) return [];
  const a = tokens(prev), b = tokens(next);
  // Common start and end first: usually all that's left is a small middle.
  let lo = 0;
  while (lo < a.length && lo < b.length && a[lo] === b[lo]) lo++;
  let hiA = a.length, hiB = b.length;
  while (hiA > lo && hiB > lo && a[hiA - 1] === b[hiB - 1]) { hiA--; hiB--; }
  const midA = a.slice(lo, hiA), midB = b.slice(lo, hiB);
  const pairs = (lcs(midA, midB) ?? []).map(([i, j]) => [i + lo, j + lo] as [number, number]);
  pairs.push([hiA, hiB]); // a sentinel match at the end of the middle
  const at: number[] = []; // where each token of next starts
  let pos = 0;
  for (const tk of b) { at.push(pos); pos += tk.length; }
  at.push(pos);
  const runs: [number, number][] = [];
  let i = lo, j = lo;
  for (const [pi, pj] of pairs) {
    if (pj > j) {
      // b[j..pj) replaced a[i..pi). One word for one word: maybe only some of its letters changed.
      const oldW = pi - i === 1 ? a[i]! : '', newW = b[j]!;
      if (pj - j === 1 && WORD.test(oldW) && WORD.test(newW)) {
        const keep = lcs([...oldW], [...newW]) ?? [];
        const lit = [...newW].length - keep.length;
        if (lit > 0 && lit * 2 <= [...newW].length) {
          // The letters of the new word not in the common part (by code unit offsets).
          const kept = new Set(keep.map(([, y]) => y));
          let off = at[j]!, k = 0, start = -1;
          for (const ch of newW) {
            if (!kept.has(k) && start < 0) start = off;
            if (kept.has(k) && start >= 0) { runs.push([start, off]); start = -1; }
            off += ch.length; k++;
          }
          if (start >= 0) runs.push([start, off]);
        } else runs.push([at[j]!, at[pj]!]);
      } else runs.push([at[j]!, at[pj]!]);
    }
    i = pi + 1; j = pj + 1;
  }
  // Trim space off each run's ends; merge runs that touch.
  const out: [number, number][] = [];
  for (let [s, e] of runs) {
    while (s < e && /\s/.test(next[s]!)) s++;
    while (e > s && /\s/.test(next[e - 1]!)) e--;
    if (s >= e) continue;
    const last = out.at(-1);
    if (last && /^\s*$/.test(next.slice(last[1], s))) last[1] = e;
    else out.push([s, e]);
  }
  return out;
}
