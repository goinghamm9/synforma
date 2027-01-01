import { keywordsOf } from "../interaction/grounding";
import { normalizeText, phraseOf, phraseSimilarity } from "../interaction/text";
import { needsJudgment, terminalCommit } from "../planner/heuristic";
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
 * Index in `list` → index in `other`, for the texts that say the same: one to one, the best pair first. One to one,
 * because what one reader lists as two is two, however alike.
 */
function align(list: string[], other: string[]): Map<number, number> {
  const [own, theirs] = [list.map(phraseOf), other.map(phraseOf)];
  const pairs: { i: number; j: number; score: number }[] = [];
  own.forEach((a, i) =>
    theirs.forEach((b, j) => {
      const score = phraseSimilarity(a, b);
      if (score >= SAME) pairs.push({ i, j, score });
    }),
  );
  const aligned = new Map<number, number>();
  const taken = new Set<number>();
  // Equal scores stay in list order, so the result does not depend on anything but the two lists.
  for (const { i, j } of pairs.sort((a, b) => b.score - a.score)) {
    if (aligned.has(i) || taken.has(j)) continue;
    aligned.set(i, j);
    taken.add(j);
  }
  return aligned;
}

const inverted = (aligned: Map<number, number>) => new Map([...aligned].map(([i, j]) => [j, i]));
const textsOf = (requirements: Requirement[]) => requirements.map((r) => r.text);

/** A requirement, the models that listed it when the rules did not, and those that call it a judgment. */
interface Listed {
  requirement: Requirement;
  listedBy: string[];
  flaggedBy: string[];
}

/** The rules' list as it is. Only what a model's own list aligns with it counts: by place when it is as long, else by text. */
function overRulesList(list: Requirement[], readings: Reading[]): Listed[] {
  const alignments = readings.map(({ member, parsed: { requirements: theirs } }) => ({
    member,
    theirs,
    aligned: theirs.length === list.length ? new Map(list.map((_, i) => [i, i])) : align(textsOf(list), textsOf(theirs)),
  }));
  return list.map((requirement, i) => ({
    requirement,
    listedBy: [],
    flaggedBy: alignments.filter(({ theirs, aligned }) => theirs[aligned.get(i) ?? -1]?.judgment).map((x) => x.member),
  }));
}

/** The list when the rules found none: the first model's that has one, then what later models have that is not in it. */
function listFromModels(readings: Reading[]): Listed[] {
  const list: Listed[] = [];
  for (const { member, parsed } of readings) {
    const own = parsed.requirements.filter((r) => !isBlank(r.text));
    // Compared with what was there before this model, not with each other.
    const known = inverted(align(list.map((x) => x.requirement.text), textsOf(own)));
    const before = list.slice();
    own.forEach((r, j) => {
      // The same line twice from one model is one requirement, and a flag on either counts.
      let entry = before[known.get(j) ?? -1] ?? list.find((x) => normalizeText(x.requirement.text) === normalizeText(r.text));
      if (!entry) list.push((entry = { requirement: r, listedBy: [], flaggedBy: [] }));
      if (!entry.listedBy.includes(member)) entry.listedBy.push(member);
      if (r.judgment && !entry.flaggedBy.includes(member)) entry.flaggedBy.push(member);
    });
  }
  // Their flag is the model's, not the rules': it is in `flaggedBy`.
  return list.map(({ requirement: r, ...by }, i) => ({ ...by, requirement: { ...r, id: `r${i + 1}`, keywords: keywordsOf(r.text), judgment: false } }));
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
  const requirements = list.map(({ requirement }, i) => ({ ...requirement, judgment: items[i].answers.length > 0 }));
  // Who listed a requirement that the rules did not find.
  const origins = list.flatMap(({ requirement: r, listedBy }): EnsembleItem[] => {
    const answers = listedBy.map((member) => ({ member, answer: "listed", counted: true }));
    return answers.length ? [{ id: `requirement:${r.id}`, kind: "requirement", job: "parseObjective", subject: r.id, answers, outcome: answers.length > 1 ? "agreed" : "single", applied: "listed" }] : [];
  });
  return { requirements, items: [...origins, ...items] };
}

/** Two wordings that differ in nothing but an article. */
const sameLine = (a: string, b: string) => {
  const [x, y] = [a, b].map((t) => normalizeText(t).replace(/\b(a|an|the) /g, ""));
  return x === y;
};

/** The rules' constraints as they are, then those a model proposes. One that the objective does not state is shown and left out. */
function readConstraints(own: string[], readings: Reading[], objectiveText: string): { constraints: string[]; items: EnsembleItem[] } {
  const objective = new Set(keywordsOf(objectiveText));
  const isStated = (text: string) => {
    const words = keywordsOf(text);
    return words.length > 0 && words.filter((w) => objective.has(w)).length / words.length >= STATED;
  };
  const distinct = [...new Set(own)].map((text) => ({ text, ownedByRules: true, answers: [{ member: "rules", answer: text, counted: true }] as ItemAnswer[] }));
  for (const { member, parsed } of readings) {
    const theirs = parsed.policyConstraints.filter((t) => !isBlank(t));
    const known = inverted(align(distinct.map((x) => x.text), theirs));
    const before = distinct.slice();
    theirs.forEach((text, j) => {
      const answer = { member, answer: text, counted: true };
      const entry = before[known.get(j) ?? -1];
      if (entry) entry.answers.push(answer);
      // One that is like another constraint of the same model is one of its own, unless it is the same line again.
      else if (!distinct.some((x) => x.answers.some((a) => sameLine(a.answer, text)))) distinct.push({ text, ownedByRules: false, answers: [answer] });
    });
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

const LEFT_OUT = "left out: it could change which form or button ends the run";

/** The rules let a row's remove button end a run when the target behaviour speaks of removing. Asked of the rules themselves. */
function mayEndInRemoval(parsed: ParsedObjective): boolean {
  return terminalCommit([{ key: "remove", name: "Remove", role: "button", visible: true, path: [], commit: true }], parsed) !== undefined;
}

type ParseField = "title" | "population" | "targetBehavior" | "successDefinition" | "objectHints" | "entryHints" | "confidence";
interface Proposal {
  member: string;
  value: ParsedObjective[ParseField];
  allowed: boolean;
}

/**
 * Who gave a field of the parse its value, when it is not the rules', and whose value was left out. The words are in the
 * parse, not in the table: an answer says only that the member had a value of its own.
 */
function valueItem(field: ParseField, own: Proposal["value"], inForce: Proposal["value"], proposals: Proposal[]): EnsembleItem[] {
  const text = (value: unknown) => JSON.stringify(value);
  const others = proposals.filter((p) => text(p.value) !== text(own));
  const leftOut = others.some((p) => !p.allowed);
  if (text(inForce) === text(own) && !leftOut) return [];
  const answers = others.map(({ member, value }): ItemAnswer => ({ member, answer: "own value", ...(typeof value === "number" && { confidence: value }), counted: text(value) === text(inForce) }));
  const counted = answers.filter((a) => a.counted).length;
  const outcome = counted > 1 ? "agreed" : counted ? "single" : "rejected";
  return [{ id: `value:${field}`, kind: "value", job: "parseObjective", subject: field, answers, outcome, ...(counted && { applied: "own value" }), ...(leftOut && { note: LEFT_OUT }) }];
}

/** `readings` are the models that answered, in member order. With none, `parsed` is the rules' own parse. */
export function readObjective(base: ParsedObjective, readings: Reading[], objectiveText: string): { parsed: ParsedObjective; items: EnsembleItem[] } {
  const { requirements, items: ofRequirements } = readRequirements(base, readings);
  const { constraints, items: ofConstraints } = readConstraints(base.policyConstraints, readings, objectiveText);
  if (!readings.length) return { parsed: base, items: [...ofRequirements, ...ofConstraints] };

  const parsed: ParsedObjective = { ...base, requirements, policyConstraints: constraints };
  const values: EnsembleItem[] = [];
  for (const field of ["title", "population", "targetBehavior", "successDefinition"] as const) {
    // The one wording that decides something: with it a remove button could become the commit, or the commit be lost.
    const allowed = (value: string) => field !== "targetBehavior" || mayEndInRemoval({ ...base, targetBehavior: value }) === mayEndInRemoval(base);
    const proposals = readings.map(({ member, parsed: p }) => ({ member, value: p[field], allowed: allowed(p[field]) })).filter((p) => !isBlank(p.value));
    parsed[field] = proposals.find((p) => p.allowed)?.value ?? base[field];
    values.push(...valueItem(field, base[field], parsed[field], proposals));
  }
  for (const field of ["objectHints", "entryHints"] as const) {
    if (base[field].length) continue;
    // Entry hints only name steps. An object hint makes a form win, and with it a button: no single reader decides that.
    const proposals = readings.map(({ member, parsed: p }) => ({ member, value: p[field].filter((t) => !isBlank(t)), allowed: field === "entryHints" })).filter((p) => p.value.length);
    parsed[field] = proposals.find((p) => p.allowed)?.value ?? [];
    values.push(...valueItem(field, [], parsed[field], proposals));
  }
  parsed.confidence = Math.max(base.confidence, ...readings.map((r) => r.parsed.confidence));
  values.push(...valueItem("confidence", base.confidence, parsed.confidence, readings.map(({ member, parsed: p }) => ({ member, value: p.confidence, allowed: true }))));
  return { parsed, items: [...ofRequirements, ...ofConstraints, ...values] };
}
