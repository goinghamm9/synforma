import { keywordsOf } from "../interaction/grounding";
import { similarity } from "../interaction/text";
import { needsJudgment } from "../planner/heuristic";
import type { ParsedObjective, Requirement } from "../types";
import { flag, judgmentItem, outcomeOf } from "./items";
import { NOT_STATED, SAME_TEXT, STATED_SHARE, WORDING } from "./tables";
import type { EnsembleItem, ItemAnswer } from "./types";

/** The objective job: the models' readings laid over the rules' own parse. */

export interface Reading {
  member: string;
  parsed: ParsedObjective;
}

/** The protocol accepts an objective of up to this many characters (PlannerRequestSchema). */
const LONGEST_OBJECTIVE = 8_000;
const MOST_ENTRIES = 100;

/** Every requirement and constraint is compared with every other, so a list no objective could contain is not a reading of one. */
export function plausibleReading(parsed: ParsedObjective): boolean {
  return parsed.requirements.length <= MOST_ENTRIES && parsed.policyConstraints.length <= MOST_ENTRIES;
}

const hintText = (r: Requirement) => `${r.text} ${r.expectation?.fieldHint ?? ""}`;

/** Pairs of (index in `list`, index in `other`): by position when both have one length, else by text, one to one, best pair first. */
function align(list: Requirement[], other: Requirement[]): [number, number][] {
  if (list.length === other.length) return list.map((_, i) => [i, i]);
  const pairs = list.flatMap((a, i) => other.map((b, j) => ({ i, j, score: similarity(a.text, b.text) }))).filter((p) => p.score >= SAME_TEXT);
  pairs.sort((a, b) => b.score - a.score || a.i - b.i || a.j - b.j);
  const taken: [number, number][] = [];
  for (const { i, j } of pairs) if (!taken.some(([a, b]) => a === i || b === j)) taken.push([i, j]);
  return taken.sort((a, b) => a[0] - b[0]);
}

/** Index of the entry most similar to `text`, the first one on a tie, or -1 when none says the same. */
function sameAs(text: string, entries: string[]): number {
  let best = -1;
  let score = 0;
  entries.forEach((entry, i) => {
    const s = similarity(entry, text);
    if (s >= SAME_TEXT && s > score) {
      best = i;
      score = s;
    }
  });
  return best;
}

interface Listed {
  requirement: Requirement;
  flags: ItemAnswer[];
}

/** The rules' list, unchanged; a model can only flag what its own list aligns with. */
function overRulesList(base: ParsedObjective, readings: Reading[]): Listed[] {
  const listed = base.requirements.map((r) => {
    // Without a model the parse is the rules' own, so only their own flag speaks.
    const flagged = r.judgment || (readings.length > 0 && needsJudgment(hintText(r)));
    return { requirement: r, flags: flagged ? [flag("rules")] : [] };
  });
  for (const { member, parsed } of readings) {
    for (const [i, j] of align(base.requirements, parsed.requirements)) if (parsed.requirements[j].judgment) listed[i].flags.push(flag(member));
  }
  return listed;
}

/** The rules found nothing: the first model's list, then what later models add to it. */
function fromModels(readings: Reading[]): Listed[] {
  const listed: Listed[] = [];
  for (const { member, parsed } of readings) {
    // The first list there is, is taken as it is; only later ones are compared with what is there.
    const first = !listed.length;
    for (const r of parsed.requirements) {
      // Blank, or longer than any objective: not a requirement anyone could have read there.
      if (!r.text.trim() || hintText(r).length > 2 * LONGEST_OBJECTIVE) continue;
      const known = first ? -1 : sameAs(r.text, listed.map((l) => l.requirement.text));
      const entry = known >= 0 ? listed[known] : { requirement: r, flags: needsJudgment(hintText(r)) ? [flag("rules")] : [] };
      if (known < 0) listed.push(entry);
      if (r.judgment && !entry.flags.some((f) => f.member === member)) entry.flags.push(flag(member));
    }
  }
  return listed.map((l, i) => ({ ...l, requirement: { ...l.requirement, id: `r${i + 1}`, keywords: keywordsOf(l.requirement.text) } }));
}

function constraintItems(base: ParsedObjective, readings: Reading[], objectiveText: string): EnsembleItem[] {
  const said = new Set(keywordsOf(objectiveText));
  const stated = (text: string) => {
    const words = keywordsOf(text);
    return words.length > 0 && words.filter((w) => said.has(w)).length / words.length >= STATED_SHARE;
  };
  const groups: { text: string; answers: { member: string; answer: string }[] }[] = [];
  for (const { member, parsed } of [{ member: "rules", parsed: base }, ...readings]) {
    for (const answer of parsed.policyConstraints) {
      if (!answer.trim()) continue;
      const known = sameAs(answer, groups.map((g) => g.text));
      if (known < 0) groups.push({ text: answer, answers: [{ member, answer }] });
      else if (!groups[known].answers.some((a) => a.member === member)) groups[known].answers.push({ member, answer });
    }
  }
  return groups.map(({ text, answers }, i) => {
    const isStated = answers[0].member === "rules" || stated(text);
    const counted = answers.map((a) => ({ ...a, counted: isStated }));
    const outcome = outcomeOf("constraint", counted, { stated: isStated });
    return { id: `constraint:${i + 1}`, kind: "constraint", job: "parseObjective", subject: text, answers: counted, outcome, ...(isStated ? { applied: text } : { note: NOT_STATED }) };
  });
}

/** Reads the WORDING table. */
function wordingOf(base: ParsedObjective, readings: Reading[]): Pick<ParsedObjective, keyof typeof WORDING> {
  const filled = (v: unknown) => (Array.isArray(v) ? v : [v]).some((x) => typeof x === "string" && x.trim() !== "");
  const pick = <K extends keyof typeof WORDING>(key: K): ParsedObjective[K] => {
    const own = base[key];
    const theirs = readings.map((r) => r.parsed[key]);
    if (WORDING[key] === "the largest") return Math.max(...([own, ...theirs] as number[])) as ParsedObjective[K];
    const order = WORDING[key] === "first model, else the rules" ? [...theirs, own] : [own, ...theirs];
    return order.find(filled) ?? own;
  };
  return Object.fromEntries((Object.keys(WORDING) as (keyof typeof WORDING)[]).map((key) => [key, pick(key)])) as Pick<ParsedObjective, keyof typeof WORDING>;
}

export function mergeObjective(base: ParsedObjective, readings: Reading[], objectiveText: string): { parsed: ParsedObjective; items: EnsembleItem[] } {
  const listed = base.requirements.length ? overRulesList(base, readings) : fromModels(readings);
  const constraints = constraintItems(base, readings, objectiveText);
  const items = [...listed.map((l) => judgmentItem(l.requirement.id, l.flags, "parseObjective")), ...constraints];
  if (!readings.length) return { parsed: base, items };
  // Every constraint the rules listed stays word for word, also two that count as one item: a similar sentence can still name another case.
  const added = constraints.filter((c) => c.applied !== undefined && c.answers[0].member !== "rules").map((c) => c.subject);
  return {
    parsed: {
      ...base,
      ...wordingOf(base, readings),
      requirements: listed.map((l) => ({ ...l.requirement, judgment: l.flags.length > 0 })),
      policyConstraints: [...base.policyConstraints, ...added],
    },
    items,
  };
}
