import { keywordsOf } from "../interaction/grounding";
import { normalizeText, similarity } from "../interaction/text";
import { needsJudgment } from "../planner/heuristic";
import type { ParsedObjective, Requirement } from "../types";
import { itemsOf, type EventLog } from "./log";
import type { EnsembleItem } from "./types";

/** Two texts say the same thing from here on: requirements, constraints, and the share of a constraint found in the objective. */
const SAME = 0.6;

/** What a model answered, validated. */
export interface ObjectiveReading {
  member: string;
  parsed: ParsedObjective;
}

/** Pairs of two lists that say the same thing, one to one, best pair first; equal pairs in list order. Index in `a` → index in `b`. */
function alignByText(a: string[], b: string[]): Map<number, number> {
  const pairs = a.flatMap((x, i) => b.map((y, j) => ({ i, j, score: similarity(x, y) }))).filter((p) => p.score >= SAME);
  pairs.sort((p, q) => q.score - p.score || p.i - q.i || p.j - q.j);
  const taken = new Map<number, number>();
  const used = new Set<number>();
  for (const { i, j } of pairs) {
    if (taken.has(i) || used.has(j)) continue;
    taken.set(i, j);
    used.add(j);
  }
  return taken;
}

type Listed = Omit<Requirement, "judgment">;

/** The requirement list, and for each requirement which models call it a judgment. */
function listRequirements(base: ParsedObjective, readings: ObjectiveReading[]): { list: Listed[]; flaggedBy: string[][] } {
  if (base.requirements.length) {
    const flaggedBy: string[][] = base.requirements.map(() => []);
    for (const { member, parsed } of readings) {
      const theirs = parsed.requirements;
      const aligned = theirs.length === base.requirements.length ? new Map(theirs.map((_, i) => [i, i])) : alignByText(base.requirements.map((r) => r.text), theirs.map((r) => r.text));
      for (const [i, j] of aligned) if (theirs[j].judgment) flaggedBy[i].push(member);
    }
    return { list: base.requirements, flaggedBy };
  }
  const list: Listed[] = [];
  const flaggedBy: string[][] = [];
  const add = (r: Requirement, member: string) => {
    list.push({ id: `r${list.length + 1}`, text: r.text, kind: r.kind, keywords: keywordsOf(r.text), ...(r.expectation ? { expectation: r.expectation } : {}) });
    flaggedBy.push(r.judgment ? [member] : []);
  };
  for (const { member, parsed } of readings) {
    // A blank requirement asks for nothing, and one written twice in the same words is one.
    const texts = parsed.requirements.map((r) => normalizeText(r.text));
    const theirs = parsed.requirements.filter((_, i) => texts[i] && texts.indexOf(texts[i]) === i);
    if (!list.length) {
      theirs.forEach((r) => add(r, member));
      continue;
    }
    const aligned = alignByText(list.map((r) => r.text), theirs.map((r) => r.text));
    for (const [i, j] of aligned) if (theirs[j].judgment) flaggedBy[i].push(member);
    for (const r of theirs) if (!list.some((known) => similarity(known.text, r.text) >= SAME)) add(r, member);
  }
  return { list, flaggedBy };
}

interface Constraint {
  answers: { member: string; text: string }[];
}

/** Distinct constraints in order of first appearance. The rules' own are never merged with each other: that would lose one. */
function listConstraints(base: ParsedObjective, readings: ObjectiveReading[]): Constraint[] {
  const constraints: Constraint[] = base.policyConstraints.map((text) => ({ answers: [{ member: "rules", text }] }));
  for (const { member, parsed } of readings) {
    for (const text of parsed.policyConstraints) {
      if (!text.trim()) continue;
      let same: Constraint | undefined;
      let best = 0;
      for (const c of constraints) {
        const score = similarity(c.answers[0].text, text);
        if (score >= SAME && score > best) [same, best] = [c, score];
      }
      if (!same) constraints.push({ answers: [{ member, text }] });
      else if (!same.answers.some((a) => a.member === member)) same.answers.push({ member, text });
    }
  }
  return constraints;
}

function isStated(constraint: string, objective: ReadonlySet<string>): boolean {
  const words = keywordsOf(constraint);
  return words.length > 0 && words.filter((w) => objective.has(w)).length / words.length >= SAME;
}

/** Lays the models' readings over the rules' parse. Judgment flags and constraints of the result are read back from the log. */
export function layOver(base: ParsedObjective, objectiveText: string, readings: ObjectiveReading[], log: EventLog, { run, emit }: ReturnType<EventLog["start"]>): ParsedObjective {
  const { list, flaggedBy } = listRequirements(base, readings);
  list.forEach((r, i) => {
    const itemId = `judgment:${r.id}`;
    // Without a model's answer the result is the rules' parse as it is, so only the flag it carries is reported.
    const own = base.requirements[i]?.judgment ?? false;
    const byRules = own || (readings.length > 0 && needsJudgment(`${r.text} ${r.expectation?.fieldHint ?? ""}`));
    const members = [...(byRules ? ["rules"] : []), ...flaggedBy[i]];
    emit({ type: "item opened", itemId, kind: "judgment", subject: r.id });
    for (const member of members) emit({ type: "answer given", itemId, answer: { member, answer: "judgment", counted: true } });
    emit({ type: "item decided", itemId, ...judgmentOutcome(members.length) });
  });

  const words = new Set(keywordsOf(objectiveText));
  listConstraints(base, readings).forEach(({ answers }, i) => {
    const itemId = `constraint:${i + 1}`;
    // The wording in force has to be a stated one itself: the rules' own, else the first member's that is.
    const applied = answers.find((a) => a.member === "rules" || isStated(a.text, words))?.text;
    emit({ type: "item opened", itemId, kind: "constraint", subject: applied ?? answers[0].text });
    for (const { member, text } of answers) emit({ type: "answer given", itemId, answer: { member, answer: text, counted: applied !== undefined } });
    if (applied === undefined) emit({ type: "item decided", itemId, outcome: "rejected", note: "not stated in the objective" });
    else emit({ type: "item decided", itemId, outcome: answers.length > 1 ? "agreed" : "single", applied });
  });
  if (!readings.length) return base;

  const items = itemsOf(log.events, [run]);
  const judgment = new Set(appliedItems(items, "judgment").map((item) => item.subject));
  const parses = readings.map((r) => r.parsed);
  const wording = (key: "title" | "population" | "targetBehavior" | "successDefinition") => parses.find((p) => p[key].trim())?.[key] ?? base[key];
  const hints = (key: "objectHints" | "entryHints") => (base[key].length ? base[key] : (parses.find((p) => p[key].length)?.[key] ?? base[key]));
  return {
    ...base,
    title: wording("title"),
    population: wording("population"),
    targetBehavior: wording("targetBehavior"),
    requirements: list.map((r) => ({ ...r, judgment: judgment.has(r.id) })),
    policyConstraints: appliedItems(items, "constraint").map((item) => item.applied),
    successDefinition: wording("successDefinition"),
    objectHints: hints("objectHints"),
    entryHints: hints("entryHints"),
    confidence: Math.max(base.confidence, ...parses.map((p) => p.confidence)),
  };
}

export function judgmentOutcome(members: number): { outcome: "agreed" | "single" | "silent"; applied?: string } {
  if (!members) return { outcome: "silent" };
  return { outcome: members > 1 ? "agreed" : "single", applied: "judgment" };
}

/** The items of a kind that have an answer in force. */
function appliedItems(items: EnsembleItem[], kind: EnsembleItem["kind"]): (EnsembleItem & { applied: string })[] {
  return items.flatMap((i) => (i.kind === kind && i.applied !== undefined ? [{ ...i, applied: i.applied }] : []));
}
