import { phraseOf, phraseSimilarity, type Phrase } from "../interaction/text";

/** Which texts of two lists say the same. Pure. */

/** Two texts at or above this similarity say the same. */
const SAME = 0.6;

/** What a text gets at most for being part of another (`phraseSimilarity`). Only worth looking at when the words alone come this close. */
const CONTAINED = 0.15;

/**
 * An abbreviation can stand for words of the other text, and looking for that takes a step for each abbreviation and each
 * word of a pair. A list made of abbreviations would take minutes, so beyond this many steps for two lists an
 * abbreviation is only a word like the others. Sixty requirements with a few abbreviations each need a tenth of it. A
 * count and not a time: the same lists always give the same result.
 */
const MAX_STEPS = 2_000_000;
/** What looking at one pair costs besides. */
const STEPS_A_PAIR = 30;

/** For each text of `list`, the texts of `other` with which it can only be compared word by word, abbreviations read out. Undefined when that is too much work. */
function throughAbbreviations(list: Phrase[], other: Phrase[]): Set<number>[] | undefined {
  const found = list.map(() => new Set<number>());
  if (!list.some((p) => p.acronyms.length) && !other.some((p) => p.acronyms.length)) return found;
  let steps = 0;
  /** Runs of three to five initials → the texts that have them; the abbreviations of `from` are looked up there. */
  const lookUp = (from: Phrase[], into: Phrase[], note: (i: number, j: number) => void): boolean => {
    const wanted = new Set(from.flatMap((p) => p.acronyms));
    const holders = new Map<string, Set<number>>();
    into.forEach((p, j) => {
      const initials = p.tokens.map((t) => t[0]).join("");
      for (let at = 0; at < initials.length; at++) {
        for (const n of [3, 4, 5]) {
          const run = initials.slice(at, at + n);
          if (run.length === n && wanted.has(run)) void (holders.get(run)?.add(j) ?? holders.set(run, new Set([j])));
        }
      }
    });
    return from.every((p, i) =>
      p.acronyms.every((a) => {
        for (const j of holders.get(a) ?? []) {
          steps += STEPS_A_PAIR + p.acronyms.length * into[j].tokens.length + into[j].acronyms.length * p.tokens.length;
          if (steps > MAX_STEPS) return false;
          note(i, j);
        }
        return true;
      }),
    );
  };
  const all = lookUp(list, other, (i, j) => found[i].add(j)) && lookUp(other, list, (j, i) => found[i].add(j));
  return all ? found : undefined;
}

/**
 * Index in `list` → index in `other`, one to one, the best pair first. One to one, because what one reader lists as two
 * is two, however alike.
 *
 * The result is that of `similarity` over every pair (but see MAX_STEPS). A reply can list two thousand texts, so each
 * text is split once, shared words are counted over an index, and the score is made from the counts.
 */
export function align(list: string[], other: string[]): Map<number, number> {
  const [own, theirs] = [list.map(phraseOf), other.map(phraseOf)];
  const [ownWords, theirWords] = [own.map((p) => p.words), theirs.map((p) => p.words)];
  const holders = new Map<string, number[]>();
  theirWords.forEach((set, j) => set.forEach((w) => void (holders.get(w)?.push(j) ?? holders.set(w, [j]))));
  const special = throughAbbreviations(own, theirs);

  // By score, and within a score in the order of the lists: nothing else decides between equal pairs.
  const pairs = new Map<number, number[]>();
  const shared = new Uint32Array(theirs.length);
  own.forEach((a, i) => {
    shared.fill(0);
    for (const w of ownWords[i]) for (const j of holders.get(w) ?? []) shared[j] += 1;
    const within = (b: Phrase) => a.normalized.includes(b.normalized) || b.normalized.includes(a.normalized);
    const scoreOf = (b: Phrase, j: number): number => {
      if (!a.normalized || !b.normalized) return 0;
      if (a.normalized === b.normalized) return 1;
      if (special?.[i].has(j)) return phraseSimilarity(a, b);
      const [n, x, y] = [shared[j], ownWords[i].size, theirWords[j].size];
      // Without words of its own a text is compared as it is.
      if (!x || !y) return within(b) ? SAME : 0;
      const alike = 0.55 * (n / Math.min(x, y)) + 0.35 * (n / (x + y - n));
      return n && alike + CONTAINED >= SAME - 1e-9 ? Math.min(1, alike + (within(b) ? CONTAINED : 0)) : 0;
    };
    theirs.forEach((b, j) => {
      const score = scoreOf(b, j);
      if (score >= SAME) void (pairs.get(score)?.push(i * theirs.length + j) ?? pairs.set(score, [i * theirs.length + j]));
    });
  });
  const aligned = new Map<number, number>();
  const taken = new Set<number>();
  for (const score of [...pairs.keys()].sort((a, b) => b - a)) {
    for (const pair of pairs.get(score)!) {
      const [i, j] = [Math.floor(pair / theirs.length), pair % theirs.length];
      if (aligned.has(i) || taken.has(j)) continue;
      aligned.set(i, j);
      taken.add(j);
    }
  }
  return aligned;
}

/**
 * Of pairs made by something else than their texts, those that the texts do not speak against: neither line has more
 * words in common with another line that `aligned` leaves over than with its own partner.
 */
export function withoutBetter(pairs: [number, number][], list: string[], other: string[], aligned: ReadonlyMap<number, number>): [number, number][] {
  if (!pairs.length) return pairs;
  const taken = new Set(aligned.values());
  const holders = new Map<string, number[]>();
  other.forEach((text, j) => !taken.has(j) && phraseOf(text).words.forEach((w) => void (holders.get(w)?.push(j) ?? holders.set(w, [j]))));
  /** Words in common, by line of each list: with every line of the other, and the most with any. */
  const shared = new Map<number, Map<number, number>>();
  const [mostOf, mostWith] = [new Map<number, number>(), new Map<number, number>()];
  list.forEach((text, i) => {
    if (aligned.has(i)) return;
    const counts = new Map<number, number>();
    for (const w of phraseOf(text).words) for (const j of holders.get(w) ?? []) counts.set(j, (counts.get(j) ?? 0) + 1);
    shared.set(i, counts);
    for (const [j, n] of counts) {
      mostOf.set(i, Math.max(mostOf.get(i) ?? 0, n));
      mostWith.set(j, Math.max(mostWith.get(j) ?? 0, n));
    }
  });
  return pairs.filter(([i, j]) => (shared.get(i)?.get(j) ?? 0) >= Math.max(mostOf.get(i) ?? 0, mostWith.get(j) ?? 0));
}
