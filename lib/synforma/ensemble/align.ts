import { phraseOf, phraseSimilarity, type Phrase } from "../interaction/text";

/** Which texts of two lists say the same. Pure. */

/** Two texts at or above this similarity say the same. */
const SAME = 0.6;

/** What a text gets at most for being part of another (`phraseSimilarity`). Only worth looking at when the words alone come this close. */
const CONTAINED = 0.15;

/**
 * Index in `list` → index in `other`, one to one, the best pair first. One to one, because what one reader lists as two
 * is two, however alike.
 *
 * The result is that of `similarity` over every pair. But a reply can list two thousand texts, so each text is split
 * once, shared words are counted over an index, and only a pair that can reach the threshold is compared as text.
 */
export function align(list: string[], other: string[]): Map<number, number> {
  const [own, theirs] = [list.map(phraseOf), other.map(phraseOf)];
  const words = (p: Phrase) => new Set(p.tokens);
  const [ownWords, theirWords] = [own.map(words), theirs.map(words)];
  const holders = new Map<string, number[]>();
  theirWords.forEach((set, j) => set.forEach((w) => void (holders.get(w)?.push(j) ?? holders.set(w, [j]))));

  // An abbreviation can stand for the words of the other text, and a text without words of its own is compared as it is.
  const initials = (p: Phrase) => p.tokens.map((t) => t[0]).join("");
  const [ownInitials, theirInitials] = [own.map(initials), theirs.map(initials)];
  const special = (i: number, j: number) =>
    !own[i].tokens.length || !theirs[j].tokens.length || own[i].acronyms.some((a) => theirInitials[j].includes(a)) || theirs[j].acronyms.some((a) => ownInitials[i].includes(a));

  // By score, and within a score in the order of the lists: nothing else decides between equal pairs.
  const pairs = new Map<number, [number, number][]>();
  const shared = new Uint32Array(theirs.length);
  own.forEach((a, i) => {
    shared.fill(0);
    for (const w of ownWords[i]) for (const j of holders.get(w) ?? []) shared[j] += 1;
    theirs.forEach((b, j) => {
      const [n, x, y] = [shared[j], ownWords[i].size, theirWords[j].size];
      const near = n > 0 && 0.55 * (n / Math.min(x, y)) + 0.35 * (n / (x + y - n)) + CONTAINED >= SAME - 1e-9;
      if (!near && !special(i, j)) return;
      const score = phraseSimilarity(a, b);
      if (score >= SAME) void (pairs.get(score)?.push([i, j]) ?? pairs.set(score, [[i, j]]));
    });
  });
  const aligned = new Map<number, number>();
  const taken = new Set<number>();
  for (const score of [...pairs.keys()].sort((a, b) => b - a)) {
    for (const [i, j] of pairs.get(score)!) {
      if (aligned.has(i) || taken.has(j)) continue;
      aligned.set(i, j);
      taken.add(j);
    }
  }
  return aligned;
}
