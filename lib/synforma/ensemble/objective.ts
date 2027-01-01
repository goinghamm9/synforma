import { keywordsOf } from "../interaction/grounding";
import { normalizeText } from "../interaction/text";
import { needsJudgment } from "../planner/heuristic";
import type { ParsedObjective, Requirement } from "../types";
import { align } from "./align";
import type { EnsembleItem, EnsembleJob, ItemAnswer, ItemOutcome } from "./types";

/** The objective job: what becomes of the members' readings of the objective text. Pure. */

/** The least share of a proposed constraint's keywords that the objective must contain. */
const STATED = 0.6;
/** Longest text of a member in the table. */
const MAX_SHOWN = 300;

/** What a model that answered made of the objective. */
export interface Reading {
  member: string;
  parsed: ParsedObjective;
}

/** A model's word on what the objective is about, where it differs from the rules'. */
export interface Lead {
  member: string;
  objectHints: string[];
  entryHints: string[];
}

/** Whether a model named an object at all. One that answered with nothing named nothing, and leads to no form. */
export const names = ({ objectHints }: Pick<Lead, "objectHints">): boolean => objectHints.length > 0;

/** The list that one model made of an objective in which the rules read none. It is in no parse: a person accepts one, or writes their own. */
export interface ProposedList {
  member: string;
  /** As the plan would have them: numbered, each line once. `judgment` is the model's word. */
  requirements: Requirement[];
}

export interface ObjectiveResult {
  parsed: ParsedObjective;
  /** In member order. Nothing of them is in `parsed`. */
  leads: Lead[];
  /** In member order, and then `parsed` has no requirement. */
  proposals: ProposedList[];
  /** The same requirements with the rules' flags only: what the members of the mapping job are told. */
  neutral: ParsedObjective;
  items: EnsembleItem[];
}

const isBlank = (text: string) => !text.trim();
/** A member's text as the table shows it. */
export const shown = (text: string) => text.slice(0, MAX_SHOWN);
const said = (member: string, text: string, counted = true): ItemAnswer => ({ member, answer: shown(text), counted });
const agreement = (answers: unknown[]): ItemOutcome => (answers.length > 1 ? "agreed" : answers.length ? "single" : "silent");

/** Whether the rules call these words a judgment, whatever flag came with them. */
export const wordedAsJudgment = (r: Requirement): boolean => needsJudgment(`${r.text} ${r.expectation?.fieldHint ?? ""}`);
/** The same for a requirement whose flag is the rules' own. */
const rulesFlag = (r: Requirement): boolean => r.judgment || wordedAsJudgment(r);

/** A requirement of the rules' list and the models that call it a judgment. */
interface Listed {
  requirement: Requirement;
  flaggedBy: string[];
  /** Of those, the ones that may mean another: a line they flagged matched no requirement, and the number of lines they flagged. */
  perhaps?: { member: string; lines: number }[];
  /** What each model that listed it says of what it accepts, and whether that is what the rules say. */
  accepts: { member: string; text: string; isSame: boolean }[];
}

export const expectationId = (requirementId: string): string => `requirement:${requirementId}:expectation`;

/** What a requirement accepts, rejects and limits, in words for a person. */
export function acceptsOf({ expectation: e }: Pick<Requirement, "expectation">): string {
  const list = (words: string, values: string[] | undefined) => (values?.length ? [`${words}: ${values.join(", ")}`] : []);
  const days = (words: string, n: number | undefined) => (n ? [`${words} ${n} days`] : []);
  const parts = [...list("accepted", e?.acceptedValues), ...list("not accepted", e?.rejectedValues), ...days("within", e?.withinDays), ...days("at least", e?.atLeastDays), ...days("at most", e?.atMostDays)];
  return parts.join("; ") || "nothing beyond its words";
}

/** A value by its words: "Net 30" and "net-30" are one. */
const valueKey = (value: string): string => (value.normalize("NFKC").toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [value.trim()]).join(" ");
/** The same as a whole, to compare two readings by: the order of the values says nothing. */
function meaningOf({ expectation: e }: Requirement): string {
  const values = (list: string[] | undefined) => [...new Set((list ?? []).filter((v) => !isBlank(v)).map(valueKey))].sort();
  return JSON.stringify([values(e?.acceptedValues), values(e?.rejectedValues), e?.withinDays || 0, e?.atLeastDays || 0, e?.atMostDays || 0]);
}

const textsOf = (requirements: Requirement[]) => requirements.map((r) => r.text);
const inverted = (aligned: Map<number, number>) => new Map([...aligned].map(([i, j]) => [j, i]));

/**
 * The rules' list as it is. Only what a model's own list aligns with it counts, and that by its words alone: a model never
 * sees the rules' ids and numbers its own list, so one line more at the top moves every id and every place. A flag on a
 * line that matches nothing may belong to any requirement this member's list matched no line to, so each of those is a
 * judgment: asking a person once too often is the cheap mistake. What a model says a requirement accepts is compared with
 * what the rules read, as a whole, and is merged into nothing. Of the rest the table says how much there was, and in which
 * members' lists, because a person may want to look at the objective again; the lines themselves are no part of the plan
 * and stay out of the report.
 */
function overRulesList(list: Requirement[], readings: Reading[]): { list: Listed[]; unlisted: ItemAnswer[] } {
  const listed = list.map((requirement): Listed => ({ requirement, flaggedBy: [], accepts: [] }));
  const unlisted: ItemAnswer[] = [];
  const own = list.map(meaningOf);
  for (const { member, parsed } of readings) {
    const aligned = align(textsOf(list), textsOf(parsed.requirements));
    const taken = new Set(aligned.values());
    const left = parsed.requirements.filter((_, j) => !taken.has(j));
    for (const [i, j] of aligned) {
      // A line too many that repeats this one says the same, so its flag and its reading count too.
      const lines = [parsed.requirements[j], ...left.filter((r) => normalizeText(r.text) === normalizeText(parsed.requirements[j].text))];
      if (lines.some((r) => r.judgment)) listed[i].flaggedBy.push(member);
      const other = lines.find((r) => meaningOf(r) !== own[i]);
      listed[i].accepts.push({ member, text: acceptsOf(other ?? lines[0]), isSame: !other });
    }
    if (left.some((r) => r.judgment)) {
      const lines = parsed.requirements.filter((r) => r.judgment).length;
      listed.forEach((entry, i) => {
        if (aligned.has(i)) return;
        entry.flaggedBy.push(member);
        (entry.perhaps ??= []).push({ member, lines });
      });
    }
    const rest = distinctLines(left);
    const flagged = rest.filter((r) => r.judgment).length;
    if (rest.length) unlisted.push(said(member, `${rest.length} more${flagged ? `, ${flagged} of them called a judgment` : ""}`, false));
  }
  return { list: listed, unlisted };
}

/** A model's own list. The same line twice is one requirement, and a flag on either counts. */
function distinctLines(requirements: Requirement[]): Requirement[] {
  const lines = new Map<string, Requirement>();
  for (const r of requirements) {
    const line = normalizeText(r.text);
    const first = lines.get(line);
    if (line) lines.set(line, first ? { ...first, judgment: first.judgment || r.judgment } : r);
  }
  return [...lines.values()];
}

/** What a model wrote as the plan would take it, and nothing else of it: ids and keywords are made here. */
export function proposedList(requirements: Requirement[]): Requirement[] {
  return distinctLines(requirements).map(({ text, kind, judgment, expectation: e }, i): Requirement => {
    const values = (list: string[] | undefined) => (list ?? []).filter((v) => !isBlank(v));
    const [acceptedValues, rejectedValues] = [values(e?.acceptedValues), values(e?.rejectedValues)];
    const line = text.replace(/\s+/g, " ").trim();
    return {
      id: `r${i + 1}`,
      text: line,
      kind,
      keywords: keywordsOf(line),
      judgment,
      ...(e && {
        expectation: {
          fieldHint: isBlank(e.fieldHint) ? line : e.fieldHint,
          ...(acceptedValues.length && { acceptedValues }),
          ...(rejectedValues.length && { rejectedValues }),
          ...(e.withinDays && { withinDays: e.withinDays }),
          ...(e.atLeastDays && { atLeastDays: e.atLeastDays }),
          ...(e.atMostDays && { atMostDays: e.atMostDays }),
        },
      }),
    };
  });
}

/** What a requirement accepts, where a model reads it in another way: what each said. What the rules read is in force. */
function acceptsItem({ requirement: r, accepts }: Listed): EnsembleItem[] {
  if (accepts.every((a) => a.isSame)) return [];
  const own = acceptsOf(r);
  return [{ id: expectationId(r.id), kind: "requirement", job: "parseObjective", subject: r.id, answers: [said("rules", own), ...accepts.map((a) => said(a.member, a.text, a.isSame))], outcome: "cautious", applied: shown(own), note: "what the rules read in the objective is used, and a person decides the value" }];
}

const unlistedItem = (answers: ItemAnswer[]): EnsembleItem => ({
  id: "requirement:unlisted",
  kind: "requirement",
  job: "parseObjective",
  subject: "unlisted",
  answers,
  outcome: "rejected",
  note: "not used: the rules found a list, and these are not in it",
});

/** Only ever a flag: nobody answers "no", so there is nothing to dispute. */
export function judgmentItem(requirementId: string, job: EnsembleJob, answers: ItemAnswer[]): EnsembleItem {
  return { id: `judgment:${requirementId}`, kind: "judgment", job, subject: requirementId, answers, outcome: agreement(answers), ...(answers.length && { applied: "judgment" }) };
}

export const flag = (member: string, confidence?: number): ItemAnswer => ({ member, answer: "judgment", ...(confidence !== undefined && { confidence }), counted: true });

function readRequirements(base: ParsedObjective, readings: Reading[]): { requirements: Requirement[]; unflagged: Requirement[]; items: EnsembleItem[] } {
  const { list, unlisted } = overRulesList(base.requirements, readings);
  // With no model the parse is the rules' own, so their item says what that parse says.
  const byRules = list.map(({ requirement: r }) => (readings.length ? rulesFlag(r) : r.judgment));
  const judgments = list.map(({ requirement: r, flaggedBy, perhaps = [], accepts }, i): EnsembleItem => {
    const differ = accepts.filter((a) => !a.isSame);
    const torn = differ.length ? [`readers differ about what it accepts: the rules say ${shown(acceptsOf(r))}; ${differ.map((a) => `${a.member} says ${shown(a.text)}`).join("; ")}`] : [];
    const notes = [...torn, ...perhaps.map(({ member, lines }) => `${perhaps.length > 1 ? `${member}: ` : ""}one of ${lines} lines this member called a judgment matched no requirement; it may be this one`)];
    return { ...judgmentItem(r.id, "parseObjective", [...(byRules[i] ? ["rules"] : []), ...flaggedBy].map((member) => flag(member))), ...(torn.length && { applied: "judgment" }), ...(notes.length && { note: notes.join("; ") }) };
  });
  return {
    requirements: list.map(({ requirement }, i) => ({ ...requirement, judgment: judgments[i].applied !== undefined })),
    unflagged: list.map(({ requirement }, i) => ({ ...requirement, judgment: byRules[i] })),
    items: [...list.flatMap(acceptsItem), ...(unlisted.length ? [unlistedItem(unlisted)] : []), ...judgments],
  };
}

/** The rules' constraints as they are, then those a model proposes. One that the objective does not state is shown and left out. */
function readConstraints(own: string[], readings: Reading[], objectiveText: string): { constraints: string[]; items: EnsembleItem[] } {
  const objective = new Set(keywordsOf(objectiveText));
  const isStated = (text: string) => {
    const keywords = keywordsOf(text);
    return keywords.length > 0 && keywords.filter((k) => objective.has(k)).length >= STATED * keywords.length;
  };
  const distinct = [...new Set(own)].map((text) => ({ byRules: true, said: [{ member: "rules", text }] }));
  for (const { member, parsed } of readings) {
    // One that is like another of the same model is one of its own; the same line again is not.
    const lines = new Set([""]);
    const theirs = parsed.policyConstraints.filter((t) => !lines.has(normalizeText(t)) && lines.add(normalizeText(t)));
    const known = inverted(align(distinct.map((x) => x.said[0].text), theirs));
    theirs.forEach((text, j) => {
      const entry = distinct[known.get(j) ?? -1];
      if (entry) entry.said.push({ member, text });
      else distinct.push({ byRules: false, said: [{ member, text }] });
    });
  }
  const constraints = [...own];
  const items = distinct.map(({ byRules, said: wordings }, i): EnsembleItem => {
    // The first wording that the objective states: one may embroider what another says plainly.
    const inForce = byRules ? wordings[0].text : wordings.find((w) => isStated(w.text))?.text;
    const answers = wordings.map((w) => said(w.member, w.text, inForce !== undefined));
    const item = { id: `constraint:${i + 1}`, kind: "constraint" as const, job: "parseObjective" as const, subject: shown(inForce ?? wordings[0].text), answers };
    if (inForce === undefined) return { ...item, outcome: "rejected", note: "not stated in the objective" };
    if (!byRules) constraints.push(inForce);
    return { ...item, outcome: agreement(answers), applied: shown(inForce) };
  });
  return { constraints, items };
}

/** The texts only a person reads: the first model's that is not empty. They decide nothing, so a difference is no dispute. */
function readWording(field: "title" | "population" | "successDefinition", base: ParsedObjective, readings: Reading[]): { value: string; items: EnsembleItem[] } {
  const given = readings.map(({ member, parsed }) => ({ member, text: parsed[field] })).filter((g) => !isBlank(g.text));
  const value = given[0]?.text ?? base[field];
  if (given.every((g) => g.text === base[field])) return { value, items: [] };
  const outcome = given.length === 1 ? "single" : given.every((g) => g.text === value) ? "agreed" : "first";
  const answers = [said("rules", base[field]), ...given.map((g) => said(g.member, g.text))];
  return { value, items: [{ id: `wording:${field}`, kind: "wording", job: "parseObjective", subject: field, answers, outcome, applied: shown(value) }] };
}

/** Said of a model's reading of what the objective is about. */
export const NOT_USED = "not used: a model's reading does not change where the plan ends";

/** Hints that mean the same whatever their order and case. */
const asSet = (hints: string[]): string => JSON.stringify([...new Set(hints.filter((t) => !isBlank(t)).map(normalizeText))].sort());

/** As the rules write their own: small letters, and no longer than the table shows. */
const asHints = (hints: string[]): string[] => hints.filter((t) => !isBlank(t)).slice(0, MAX_HINTS).map((t) => shown(t.trim().toLowerCase()));
/** The rules read the first of each; a program keeps what it was told, and not a list of any length. */
const MAX_HINTS = 5;

/**
 * What the rules plan with is theirs, always: it decides which form a plan ends on and which button may commit. An item
 * shows a model's reading of it that differs. An empty text says nothing, and neither does a list without hints.
 */
function readingItem(field: "targetBehavior" | "objectHints" | "entryHints", base: ParsedObjective, readings: Reading[]): EnsembleItem[] {
  const textsIn = (parsed: ParsedObjective): string[] => [parsed[field]].flat().filter((t) => !isBlank(t));
  const meaning = (texts: string[]) => (field === "targetBehavior" ? texts[0] : asSet(texts));
  const own = textsIn(base);
  const given = readings.map(({ member, parsed }) => ({ member, texts: textsIn(parsed) })).filter((g) => g.texts.length);
  if (given.every((g) => meaning(g.texts) === meaning(own))) return [];
  const answers = [{ member: "rules", texts: own }, ...given].map((g) => said(g.member, g.texts.join(", "), g.member === "rules"));
  return [{ id: `reading:${field}`, kind: "reading", job: "parseObjective", subject: field, answers, outcome: "rejected", note: NOT_USED }];
}

/**
 * `readings` are the models that answered, in member order. With none, `parsed` is the rules' own parse. Where the rules read
 * no list, neither has `parsed` one: what models make of such an objective is a proposal each, and joined to nothing.
 */
export function readObjective(base: ParsedObjective, readings: Reading[], objectiveText: string): ObjectiveResult {
  const hasList = base.requirements.length > 0;
  const { requirements, unflagged, items: ofRequirements } = readRequirements(base, hasList ? readings : []);
  const { constraints, items: ofConstraints } = readConstraints(base.policyConstraints, readings, objectiveText);
  const [title, population, successDefinition] = (["title", "population", "successDefinition"] as const).map((field) => readWording(field, base, readings));
  const ofReadings = (["targetBehavior", "objectHints", "entryHints"] as const).flatMap((field) => readingItem(field, base, readings));
  return {
    parsed: readings.length ? { ...base, title: title.value, population: population.value, successDefinition: successDefinition.value, requirements, policyConstraints: constraints } : base,
    leads: readings
      .filter((r) => asSet(r.parsed.objectHints) !== asSet(base.objectHints))
      .map(({ member, parsed: p }) => ({ member, objectHints: asHints(p.objectHints), entryHints: asHints(p.entryHints) }))
      .filter(names),
    proposals: hasList ? [] : readings.map(({ member, parsed }) => ({ member, requirements: proposedList(parsed.requirements) })).filter((p) => p.requirements.length),
    neutral: readings.length ? { ...base, requirements: unflagged } : base,
    items: [...ofRequirements, ...ofConstraints, ...title.items, ...population.items, ...successDefinition.items, ...ofReadings],
  };
}
