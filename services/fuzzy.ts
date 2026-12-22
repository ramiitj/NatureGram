/** Close spellings: "cocal" finds "coucal". Used only when a search finds nothing as typed. */
import { wordsOf } from './searchTokens';

/** Letters to add, drop, change or swap to turn a into b, or `max + 1` as soon as it is more than max. */
export function editDistance(a: string, b: string, max = 2): number {
  if (Math.abs(a.length - b.length) > max) return max + 1;
  let before: number[] = [];
  let prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const row = [i];
    for (let j = 1; j <= b.length; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      row[j] = Math.min(prev[j] + 1, row[j - 1] + 1, prev[j - 1] + cost);
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) row[j] = Math.min(row[j], before[j - 2] + 1);
    }
    if (Math.min(...row) > max) return max + 1;
    before = prev; prev = row;
  }
  return prev[b.length];
}

/** How many slips a word of this length may have: none under 4 letters, one to 5, two from 6. */
const allowed = (w: string) => (w.length < 4 ? 0 : w.length < 6 ? 1 : 2);

/** 0 when every word typed is close to a word of the sighting (lower is closer), or null. */
export function closeness(typed: string[], text: unknown[]): number | null {
  const words = Array.from(new Set(text.flatMap(wordsOf)));
  let sum = 0;
  for (const t of typed) {
    const max = allowed(t);
    let best = max + 1;
    for (const w of words) {
      if (w.startsWith(t)) { best = 0; break; }
      // Someone still typing: compare with the start of a longer word too
      best = Math.min(best, editDistance(t, w, max), w.length > t.length + max && t.length >= 5 ? editDistance(t, w.slice(0, t.length), 1) + (max < 1 ? 1 : 0) : max + 1);
      if (best === 0) break;
    }
    if (best > max) return null;
    sum += best;
  }
  return sum;
}
