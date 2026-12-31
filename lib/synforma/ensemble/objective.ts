import { keywordsOf } from "../interaction/grounding";
import { normalizeText, similarity } from "../interaction/text";
import { needsJudgment } from "../planner/heuristic";
import type { ParsedObjective, Requirement } from "../types";
import type { EnsembleItem, EnsembleJob, ItemAnswer } from "./types";

/** The objective job: every answering model's reading laid over the rules' own. Pure. */

/** From here on two texts mean the same requirement or the same constraint. */
const SAME = 0.6;
/** Share of a constraint's keywords that must be in the objective for it to count as stated there. */
const STATED = 0.6;

export interface Reading {
  member: string;
  /** Validated (./replies.ts). */
  parsed: ParsedObjective;
}

const isBlank = (text: string) => !text.trim();

/** What the rules call a judgment: their own flag, or their words in the text or the field hint. */
export const rulesFlag = (r: Requirement): boolean => r.judgment || needsJudgment(`${r.text} ${r.expectation?.fieldHint ?? ""}`);

/**
 * Index in `list` → index in `other`, for the requirements that are the same: by place when the lists have the same
 * length, else by text, one to one, the best pair first.
 */
function align(list: Requirement[], other: Requirement[]): Map<number, number> {
  if (list.length === other.length) return new Map(list.map((_, i) => [i, i]));
  const pairs = list.flatMap((a, i) => other.map((b, j) => ({ i, j, score: similarity(a.text, b.text) })));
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

/** A list of requirements, and for each of them the models that call it a judgment. */
interface Listed {
  requirement: Requirement;
  flaggedBy: string[];
}

/** The rules' list as it is. Only what a model's own list aligns with it counts. */
function overRulesList(list: Requirement[], readings: Reading[]): Listed[] {
  const alignments = readings.map(({ member, parsed }) => ({ member, theirs: parsed.requirements, aligned: align(list, parsed.requirements) }));
  return list.map((requirement, i) => ({
    requirement,
    flaggedBy: alignments.filter(({ theirs, aligned }) => theirs[aligned.get(i) ?? -1]?.judgment).map((x) => x.member),
  }));
}

/**
 * The list when the rules found none: the first model's that has one, then what later models add to it. A requirement
 * that is not listed again leaves its flag with the one that is, so that no model's caution is lost.
 */
function listFromModels(readings: Reading[]): Listed[] {
  const list: Listed[] = [];
  for (const { member, parsed } of readings) {
    // A model's own requirements are compared with what was there before it, not with each other: like ones are still two.
    const before = list.slice();
    for (const r of parsed.requirements) {
      if (isBlank(r.text)) continue;
      const [closest] = before.map((entry) => ({ entry, score: similarity(entry.requirement.text, r.text) })).sort((a, b) => b.score - a.score);
      // The same line twice from one model is one requirement.
      let entry = closest?.score >= SAME ? closest.entry : list.find((x) => normalizeText(x.requirement.text) === normalizeText(r.text));
      if (!entry) list.push((entry = { requirement: r, flaggedBy: [] }));
      if (r.judgment && !entry.flaggedBy.includes(member)) entry.flaggedBy.push(member);
    }
  }
  // Their flag is the model's, not the rules': it is in `flaggedBy`.
  return list.map(({ requirement: r, flaggedBy }, i) => ({ requirement: { ...r, id: `r${i + 1}`, keywords: keywordsOf(r.text), judgment: false }, flaggedBy }));
}

/** Only ever a flag: nobody answers "no", so there is nothing to dispute. */
export function judgmentItem(requirementId: string, job: EnsembleJob, answers: ItemAnswer[]): EnsembleItem {
  const outcome = answers.length > 1 ? "agreed" : answers.length ? "single" : "silent";
  return { id: `judgment:${requirementId}`, kind: "judgment", job, subject: requirementId, answers, outcome, ...(answers.length && { applied: "judgment" }) };
}

export const flag = (member: string, confidence?: number): ItemAnswer => ({ member, answer: "judgment", ...(confidence !== undefined && { confidence }), counted: true });

function readRequirements(base: ParsedObjective, readings: Reading[]): { requirements: Requirement[]; items: EnsembleItem[] } {
  const list = base.requirements.length ? overRulesList(base.requirements, readings) : listFromModels(readings);
  const items = list.map(({ requirement: r, flaggedBy }) => {
    // Without a model's answer the rules' parse stands value for value, their flags included.
    const byRules = readings.length ? rulesFlag(r) : r.judgment;
    return judgmentItem(r.id, "parseObjective", [...(byRules ? ["rules"] : []), ...flaggedBy].map((member) => flag(member)));
  });
  return { requirements: list.map(({ requirement }, i) => ({ ...requirement, judgment: items[i].answers.length > 0 })), items };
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
    for (const text of parsed.policyConstraints.filter((t) => !isBlank(t))) {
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
    // Listed with who proposed it, and like every answer that decides nothing not counted.
    if (wording === undefined) return { ...item, answers: answers.map((a) => ({ ...a, counted: false })), outcome: "rejected", note: "not stated in the objective" };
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
  const hints = (key: "objectHints" | "entryHints") => (base[key].length ? base[key] : (readings.map((r) => r.parsed[key].filter((t) => !isBlank(t))).find((list) => list.length) ?? []));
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
