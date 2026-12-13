/**
 * How close two people's names are, as written by different sources (a profile, an ID card, a
 * bank). Sources order names differently (surname first), drop middle names and shorten others
 * (Abdul / Abdulrahman), so this compares words, not strings. Accents and dots below are ignored
 * (Adébáyọ̀ = ADEBAYO).
 *
 * - `match`: the same words, in any order.
 * - `partial`: at least two words agree (one may be a shortened form of the other), or every word
 *   of a single-word name agrees, but the names are not the same. A person should look.
 * - `mismatch`: otherwise. Treat as a different person until shown otherwise.
 */
export type NameMatch = 'match' | 'partial' | 'mismatch';

export function nameWords(s: string): string[] {
  return [
    ...new Set(
      s
        .normalize('NFD')
        .replace(/[̀-ͯ]/g, '')
        .toUpperCase()
        .split(/[^A-Z]+/)
        .filter((w) => w.length >= 2),
    ),
  ];
}

export function compareNames(a: string, b: string): NameMatch {
  const x = nameWords(a);
  const y = nameWords(b);
  if (!x.length || !y.length) return 'mismatch';
  if (x.length === y.length && x.every((w) => y.includes(w))) return 'match';
  // Each word pairs with at most one word on the other side: exact, or one starts the other (3+ letters).
  const free = [...y];
  let hits = 0;
  for (const w of x) {
    const i = free.findIndex((v) => v === w || (Math.min(v.length, w.length) >= 3 && (v.startsWith(w) || w.startsWith(v))));
    if (i >= 0) {
      hits++;
      free.splice(i, 1);
    }
  }
  return hits >= Math.min(2, x.length, y.length) ? 'partial' : 'mismatch';
}
