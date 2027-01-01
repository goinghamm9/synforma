/**
 * Lexical utilities for semantic matching.
 *
 * Synforma never addresses interface elements by DOM ids or CSS classes. It
 * matches on meaning: accessible names, roles, surrounding headings and a
 * small enterprise-work synonym lexicon. A live LLM planner improves on this;
 * the heuristic planner relies on it entirely.
 */

const STOPWORDS = new Set([
  "a", "an", "the", "of", "to", "in", "on", "for", "and", "or", "with", "at", "by", "is", "are", "be",
  "this", "that", "it", "as", "from", "into", "must", "should", "need", "needs", "they", "their", "we",
  "our", "you", "your", "have", "has", "not", "no", "any", "all", "least", "one", "than", "then",
  "when", "if", "please", "select", "enter", "choose", "field", "value", "set", "record", "recorded",
  "properly", "system", "within", "these", "five", "complete", "required", "requirement", "requirements",
]);

/** Small synonym lexicon for enterprise work vocabulary. Each group is an equivalence class. */
export const SYNONYM_GROUPS: string[][] = [
  ["budget", "funding", "financial", "spend", "money"],
  ["decision-maker", "decisionmaker", "decision maker", "economic buyer", "buyer", "champion", "stakeholder", "sponsor", "approver"],
  ["timeline", "timeframe", "time frame", "schedule", "horizon", "when"],
  ["next step", "next action", "follow-up", "followup", "follow up", "action item"],
  ["competitor", "competitors", "competition", "alternative", "alternatives", "rival", "incumbent"],
  ["convert", "create", "new", "start", "open", "add", "make"],
  ["opportunity", "deal", "opp"],
  ["lead", "prospect", "inquiry"],
  ["actions", "more options", "options", "menu", "more"],
  ["advanced", "additional", "more details", "extra", "details", "other"],
  ["continue", "next", "proceed"],
  ["save", "submit", "confirm"],
  ["contact", "person", "name"],
  ["confirmed", "approved", "allocated", "committed"],
  ["date", "day", "scheduled", "schedule"],
  ["amount", "value", "size", "revenue"],
  ["close", "closing", "expected close"],
  ["qualification", "qualify", "qualified", "qualifying"],
  ["review", "summary", "check"],
  ["employee", "employees", "rep", "reps", "user", "users", "people", "staff"],
  ["account executive", "account executives", "ae", "aes", "sales rep", "sales reps", "seller", "sellers"],
];

const CANONICAL = new Map<string, string>();
for (const group of SYNONYM_GROUPS) {
  const canon = group[0];
  for (const term of group) CANONICAL.set(term, canon);
}

/** The terms of more than one word, which are looked for before a text is split. Compiled once: every comparison of two texts needs them. */
const MULTIWORD = [...CANONICAL].filter(([term]) => /[ -]/.test(term)).map(([term, canon]) => ({ pattern: new RegExp(term.replace(/[-/\\^$*+?.()|[\]{}]/g, "\\$&"), "g"), canon: canon.replace(/[\s-]+/g, "_") }));

/**
 * What somebody sees of a text: characters nobody sees are gone, and full-width or ligature forms are ordinary letters. A
 * number of another kind ("⑤", "²") stays what it is, because it is not read as a plain one.
 */
export const visible = (s: string) => s.replace(/[^\p{No}]+/gu, (part) => part.normalize("NFKC")).replace(/[\p{Cf}\p{Default_Ignorable_Code_Point}]+/gu, "");
const LOOKALIKES: Record<string, string> = Object.fromEntries([..."аaеeоoрpсcуyхxіiѕsјjԁdАAВBЕEКKМMНHОOРPСCТTХXІIЅSЈJαaοoρpΑAΒBΕEΗHΙIΚKΜMΝNΟOΡPΤTΧXΥYΖZ"].reduce<[string, string][]>((all, c, i, from) => (i % 2 ? all : [...all, [c, from[i + 1]]]), []));
/** A word of Latin letters with a Cyrillic or Greek one among them that looks the same, as somebody reads it. */
export const asItLooks = (s: string) => s.replace(/\p{L}+/gu, (w) => (/\p{Script=Latin}/u.test(w) ? w.replace(/[\p{Script=Cyrillic}\p{Script=Greek}]/gu, (c) => LOOKALIKES[c] ?? c) : w));
/** "DELETEAll", "Delete2", "v1delete": a word ends where the capitals or the digits change. */
export const apart = (s: string) => s.replace(/(\p{Lu})(\p{Lu}\p{Ll})/gu, "$1 $2").replace(/(\p{L})(?=\p{N})/gu, "$1 ").replace(/(\p{N})(?=\p{L})/gu, "$1 ");
/** "deleteUser": the same where a capital follows a small letter. */
export const unjoined = (s: string) => apart(s).replace(/(\p{Ll})(\p{Lu})/gu, "$1 $2");

export function normalizeText(s: string): string {
  return s
    .toLowerCase()
    .replace(/[‘’]/g, "'")
    .replace(/[“”]/g, '"')
    .replace(/\s+/g, " ")
    .trim();
}

/** Where a slug is cut, and with it the key of a control. */
export const SLUG_LENGTH = 48;

export function slug(s: string): string {
  return normalizeText(s)
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, SLUG_LENGTH);
}

/**
 * What was made of a text the last time. Planning the same form again compares the same texts again, and the ensemble
 * plans once for each position it tries. Emptied when full, so that it holds no more than about a million characters.
 */
function keeping<T>(make: (text: string) => T): (text: string) => T {
  const MAX_CHARACTERS = 1_000_000;
  const made = new Map<string, T>();
  let characters = 0;
  return (text) => {
    const known = made.get(text);
    if (known !== undefined) return known;
    const value = make(text);
    if (characters + text.length > MAX_CHARACTERS) {
      made.clear();
      characters = 0;
    }
    // One more for each, so that many very short texts fill it too.
    characters += text.length + 1;
    made.set(text, value);
    return value;
  };
}

const splitOnce = keeping<readonly string[]>(split);

/** Tokenize with synonym canonicalization (multi-word synonyms are matched first). */
export function tokenize(s: string): string[] {
  return [...splitOnce(s)];
}

function split(s: string): string[] {
  let text = normalizeText(s);
  // Replace multi-word synonyms with their canonical form joined by underscore.
  for (const { pattern, canon } of MULTIWORD) text = text.replace(pattern, canon);
  return text
    .split(/[^a-z0-9_]+/)
    .filter((t) => t.length > 1 && !STOPWORDS.has(t))
    .map((t) => {
      const plain = t.replace(/_/g, " ");
      const canon = CANONICAL.get(plain) ?? CANONICAL.get(t) ?? plain;
      return canon.replace(/[\s-]+/g, "_");
    })
    .map(stem);
}

/** Very small stemmer: strips common English suffixes. */
export function stem(t: string): string {
  if (t.length <= 4) return t;
  return t.replace(/(ings|ing|ies|ed|es|s)$/u, (m) => (m === "ies" ? "y" : ""));
}

export function jaccard(a: string[], b: string[]): number {
  if (!a.length || !b.length) return 0;
  const sa = new Set(a);
  const sb = new Set(b);
  let inter = 0;
  for (const t of sa) if (sb.has(t)) inter++;
  return inter / (sa.size + sb.size - inter);
}

/** Overlap coefficient — how much of the smaller set is covered. */
export function overlap(a: string[], b: string[]): number {
  if (!a.length || !b.length) return 0;
  const sa = new Set(a);
  const sb = new Set(b);
  let inter = 0;
  for (const t of sa) if (sb.has(t)) inter++;
  return inter / Math.min(sa.size, sb.size);
}

/** Uppercase abbreviations of three to five letters as written ("RLS", "SKU"), lowercased. Two-letter ones ("ID") are too ambiguous. */
export function acronymsIn(s: string): string[] {
  return Array.from(new Set(Array.from(s.matchAll(/\b([A-Z]{3,5})\b/g), (m) => m[1].toLowerCase())));
}

/** Replace a run of tokens whose initials spell one of the acronyms with that acronym ("row level security" → "rls"). */
export function collapseAcronyms(tokens: readonly string[], acronyms: readonly string[]): readonly string[] {
  let out = tokens;
  // The initials as one text, so that an acronym nobody spells costs one search and not a step for each token.
  let initials = tokens.map((t) => t[0]).join("");
  for (const acronym of acronyms) {
    const i = initials.indexOf(acronym);
    if (i < 0 || out.includes(acronym)) continue;
    const end = i + acronym.length;
    out = [...out.slice(0, i), acronym, ...out.slice(end)];
    initials = initials.slice(0, i) + acronym[0] + initials.slice(end);
  }
  return out;
}

/**
 * Similarity between two phrases in [0, 1].
 * Combines exact match, substring containment, token overlap and Jaccard.
 * An uppercase abbreviation on one side matches the phrase whose initials it spells on the other
 * ("RLS protection" ≈ "Row level security"), so a renamed control keeps its meaning.
 */
export function similarity(a: string, b: string): number {
  return phraseSimilarity(phraseOf(a), phraseOf(b));
}

/** A text made ready for comparing. Worth keeping when one text is compared with many: splitting it is the slow part. */
export interface Phrase {
  readonly normalized: string;
  readonly tokens: readonly string[];
  /** The tokens, each once. */
  readonly words: ReadonlySet<string>;
  readonly acronyms: readonly string[];
}

export const phraseOf: (text: string) => Phrase = keeping((text) => {
  const normalized = normalizeText(text);
  const tokens = tokenize(normalized);
  return { normalized, tokens, words: new Set(tokens), acronyms: acronymsIn(text) };
});

/** What two phrases with abbreviations scored: reading those out is slow, and every plan of a form compares the same pairs again. Gone with the phrases. */
const scored = new WeakMap<Phrase, WeakMap<Phrase, number>>();

/** `similarity` of two texts that are ready. */
export function phraseSimilarity(a: Phrase, b: Phrase): number {
  if (!a.acronyms.length && !b.acronyms.length) return compare(a, b);
  const known = scored.get(a) ?? new WeakMap<Phrase, number>();
  if (!scored.has(a)) scored.set(a, known);
  const score = known.get(b) ?? compare(a, b);
  known.set(b, score);
  return score;
}

function compare(a: Phrase, b: Phrase): number {
  const [na, nb] = [a.normalized, b.normalized];
  if (!na || !nb) return 0;
  if (na === nb) return 1;
  // With the other text's abbreviations read into its own words.
  const wordsWith = (p: Phrase, acronyms: readonly string[]) => {
    const tokens = acronyms.length ? collapseAcronyms(p.tokens, acronyms) : p.tokens;
    return tokens === p.tokens ? p.words : new Set(tokens);
  };
  const [wa, wb] = [wordsWith(a, b.acronyms), wordsWith(b, a.acronyms)];
  if (!wa.size || !wb.size) return na.includes(nb) || nb.includes(na) ? 0.6 : 0;
  const [fewer, more] = wa.size < wb.size ? [wa, wb] : [wb, wa];
  let inter = 0;
  for (const t of fewer) if (more.has(t)) inter++;
  // The overlap and the Jaccard index of the two sets, from one count.
  const contains = na.includes(nb) || nb.includes(na) ? 0.15 : 0;
  return Math.min(1, 0.55 * (inter / fewer.size) + 0.35 * (inter / (wa.size + wb.size - inter)) + contains);
}

export function hashString(s: string): string {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return (h >>> 0).toString(36);
}
