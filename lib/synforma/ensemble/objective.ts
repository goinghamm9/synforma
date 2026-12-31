import { keywordsOf } from "../interaction/grounding";
import { normalizeText, similarity } from "../interaction/text";
import { needsJudgment } from "../planner/heuristic";
import type { ParsedObjective, Requirement } from "../types";
import { MAX_ENTRIES } from "./replies";
import type { EnsembleItem, EnsembleJob, ItemAnswer } from "./types";

/** The objective job: every answering model's reading laid over the rules' own. Pure. */

/** From here on two texts mean the same requirement or the same constraint. */
const SAME = 0.6;
/** Share of a constraint's keywords that must be in the objective for it to count as stated there. */
const STATED = 0.6;

export interface Reading {
  member: string;
  /** Validated and bounded (./replies.ts). */
  parsed: ParsedObjective;
}

const isBlank = (text: string) => !text.trim();

/** What the rules call a judgment: their own flag, or their words in the text or the field hint. */
export const rulesFlag = (r: Requirement): boolean => r.judgment || needsJudgment(`${r.text} ${r.expectation?.fieldHint ?? ""}`);

/**
 * Index in `list` → index in `other`, for the requirements that are the same: by place when the lists have the same
 * length, else by text, one to one, the best pair first.
 */
export function align(list: Requirement[], other: Requirement[], byPlace: boolean): Map<number, number> {
  if (byPlace && list.length === other.length) return new Map(list.map((_, i) => [i, i]));
  const pairs = list.flatMap((a, i) => other.slice(0, MAX_ENTRIES).map((b, j) => ({ i, j, score: similarity(a.text, b.text) })));
  const aligned = new Map<number, number>();
  const taken = new Set<number>();
  // Equal scores stay in list order, so the result does not depend on anything but the two lists.
  for (const { i, j } of pairs.filter((p) => p.score >= SAME).sort((a, b) => b.score - a.score)) {
    if (aligned.has(i) || taken.has(j)) continue;
    aligned.set(i, j);
    taken.add(j);
  }
  return aligned;
}

/** The list when the rules found none: the first model's, then what later models add to it. */
function listFromModels(readings: Reading[]): Requirement[] {
  const list: Requirement[] = [];
  readings.forEach(({ parsed }, n) => {
    for (const r of parsed.requirements.slice(0, MAX_ENTRIES)) {
      // A model that writes the same line twice means one requirement; otherwise the first list is taken as it is.
      const known = n === 0 ? list.some((x) => normalizeText(x.text) === normalizeText(r.text)) : list.some((x) => similarity(x.text, r.text) >= SAME);
      if (!known && !isBlank(r.text)) list.push(r);
    }
  });
  return list.map((r, i) => ({ ...r, id: `r${i + 1}`, keywords: keywordsOf(r.text) }));
}

/** Only ever a flag: nobody answers "no", so there is nothing to dispute. */
export function judgmentItem(requirementId: string, job: EnsembleJob, answers: ItemAnswer[]): EnsembleItem {
  const outcome = answers.length > 1 ? "agreed" : answers.length ? "single" : "silent";
  return { id: `judgment:${requirementId}`, kind: "judgment", job, subject: requirementId, answers, outcome, ...(answers.length && { applied: "judgment" }) };
}

export const flag = (member: string, confidence?: number): ItemAnswer => ({ member, answer: "judgment", ...(confidence !== undefined && { confidence }), counted: true });

function readRequirements(base: ParsedObjective, readings: Reading[]): { requirements: Requirement[]; items: EnsembleItem[] } {
  const own = base.requirements.length > 0;
  const list = own ? base.requirements : listFromModels(readings);
  const alignments = readings.map(({ member, parsed }) => ({ member, theirs: parsed.requirements, aligned: align(list, parsed.requirements, own) }));
  const items = list.map((r, i) => {
    // Without a model's answer the rules' parse stands value for value, their flags included.
    const answers = (readings.length ? rulesFlag(own ? r : { ...r, judgment: false }) : r.judgment) ? [flag("rules")] : [];
    for (const { member, theirs, aligned } of alignments) if (theirs[aligned.get(i) ?? -1]?.judgment) answers.push(flag(member));
    return judgmentItem(r.id, "parseObjective", answers);
  });
  return { requirements: list.map((r, i) => ({ ...r, judgment: items[i].answers.length > 0 })), items };
}

/** The rules' constraints as they are, then those a model proposes. One that the objective does not state is shown and left out. */
function readConstraints(own: string[], readings: Reading[], objectiveText: string): { constraints: string[]; items: EnsembleItem[] } {
  const objective = new Set(keywordsOf(objectiveText));
  const isStated = (text: string) => {
    const words = keywordsOf(text);
    return words.length > 0 && words.filter((w) => objective.has(w)).length / words.length >= STATED;
  };
  const distinct = [...new Set(own)].map((text) => ({ text, ownedByRules: true, answers: [{ member: "rules", answer: text, counted: true }] as ItemAnswer[] }));
  for (const { member, parsed } of readings) {
    for (const text of parsed.policyConstraints.slice(0, MAX_ENTRIES)) {
      const [closest] = distinct.map((entry) => ({ entry, score: similarity(entry.text, text) })).sort((a, b) => b.score - a.score);
      const answer = { member, answer: text, counted: true };
      if (!closest || closest.score < SAME) distinct.push({ text, ownedByRules: false, answers: [answer] });
      else if (!closest.entry.answers.some((a) => a.member === member)) closest.entry.answers.push(answer);
    }
  }
  const constraints = [...own];
  const items = distinct.map(({ text, ownedByRules, answers }, i): EnsembleItem => {
    // The first wording that the objective states: a member's embroidery of the same constraint does not get in with it.
    const wording = ownedByRules ? text : answers.map((a) => a.answer).find(isStated);
    if (wording !== undefined && !ownedByRules) constraints.push(wording);
    const item = { id: `constraint:${i + 1}`, kind: "constraint" as const, job: "parseObjective" as const, subject: wording ?? text, answers };
    if (wording === undefined) return { ...item, outcome: "rejected", note: "not stated in the objective" };
    return { ...item, outcome: answers.length > 1 ? "agreed" : "single", applied: wording };
  });
  return { constraints, items };
}

/** `readings` are the models that answered, in member order. With none, `parsed` is the rules' own parse. */
export function readObjective(base: ParsedObjective, readings: Reading[], objectiveText: string): { parsed: ParsedObjective; items: EnsembleItem[] } {
  const { requirements, items: judgments } = readRequirements(base, readings);
  const { constraints, items: stated } = readConstraints(base.policyConstraints, readings, objectiveText);
  const items = [...judgments, ...stated];
  if (!readings.length) return { parsed: base, items };
  const wording = (key: "title" | "population" | "targetBehavior" | "successDefinition") => readings.map((r) => r.parsed[key]).find((text) => !isBlank(text)) ?? base[key];
  const hints = (key: "objectHints" | "entryHints") => (base[key].length ? base[key] : (readings.map((r) => r.parsed[key]).find((list) => list.length) ?? []));
  const parsed: ParsedObjective = {
    ...base,
    title: wording("title"),
    population: wording("population"),
    targetBehavior: wording("targetBehavior"),
    requirements,
    policyConstraints: constraints,
    successDefinition: wording("successDefinition"),
    objectHints: hints("objectHints"),
    entryHints: hints("entryHints"),
    confidence: Math.max(base.confidence, ...readings.map((r) => r.parsed.confidence)),
  };
  return { parsed, items };
}
