import { z } from "zod";
import { keywordsOf } from "../interaction/grounding";
import { wordedAsJudgment } from "../ensemble/objective";
import { parseRequirements } from "../planner/heuristic";
import { RequirementSchema } from "../planner/protocol";
import type { AcceptedReading, KeptFlag, PlanEnd, Program, ProposedReading, Requirement } from "../types";

/**
 * Whose list a program is planned from. A list is the person's when the rules read it out of the objective's own words, or
 * when the person accepted what a reader made of an objective that has none. Every other list is a proposal: while there is
 * nothing else, the program has no plan in force (./disputes.ts makes that an open question, and nothing runs).
 */

/** What the rules read in the objective's own words, as the planner does: an outcome is measured and entered nowhere. */
export function listIn(objectiveText: string): Requirement[] {
  return parseRequirements(objectiveText.trim()).filter((r) => r.kind !== "outcome" || r.judgment);
}

// What was stored can have been edited in a file. Ids, keywords and the exact field are never taken from it.
const Line = RequirementSchema.pick({ text: true, kind: true, judgment: true, expectation: true }).refine((r) => r.text.trim() !== "");
const Lines = z.array(Line).transform((lines) => lines.map((r, i): Requirement => ({ ...r, id: `r${i + 1}`, keywords: keywordsOf(r.text) })));
const Proposed = z.object({ reader: z.string().min(1), requirements: Lines, tooLong: z.number().positive().optional() });
const End = z.object({ answer: z.string(), label: z.string() }) satisfies z.ZodType<PlanEnd>;
const Accepted = z.object({ reader: z.string().min(1), requirements: Lines.refine((list) => list.length > 0), by: z.string().min(1), at: z.number().positive(), about: z.string(), end: End, moved: End.optional(), imported: z.literal(true).optional() });

export function storedProposals(program: { proposals?: unknown }): ProposedReading[] {
  return (Array.isArray(program.proposals) ? program.proposals : []).flatMap((x) => Proposed.safeParse(x).data ?? []);
}

/** The reading a person accepted for the objective as it is now. None for another wording, for one that cannot be read, and where the objective has a list of its own. */
export function storedReading(program: { accepted?: unknown; objectiveText: string }): AcceptedReading | undefined {
  const read = Accepted.safeParse(program.accepted).data;
  return read && read.about === program.objectiveText && !listIn(program.objectiveText).length ? read : undefined;
}

/** A reader's list as the plan takes it: what the rules call a judgment is one, whoever wrote it. */
export const asPlanned = (requirements: readonly Requirement[]): Requirement[] => requirements.map((r) => ({ ...r, judgment: r.judgment || wordedAsJudgment(r) }));

/** The person's choice as it is stored: a list, and where the rules' plan from it ends, which is what they were shown. */
export const acceptedFrom = ({ reader, requirements }: Pick<ProposedReading, "reader" | "requirements">, { answer, label }: PlanEnd, about: string, by: string, at = Date.now()): AcceptedReading => ({ reader, requirements, by, at, about, end: { answer, label } });

/** What its reader called a judgment in a list that a person accepted: flags like any other, from the moment it was accepted. */
export const flagsIn = ({ reader, requirements, at }: Pick<AcceptedReading, "reader" | "requirements" | "at">): KeptFlag[] => [...new Set(requirements.filter((r) => r.judgment).map((r) => r.text))].map((text) => ({ text, by: [reader], at }));

/**
 * Why there is no plan in force from a list of the person's. `waiting`: a reader's list, or one that was accepted in a file,
 * or whose plan ends elsewhere now, waits to be accepted · `none`: the objective has no list and no reader gave one · `foreign`:
 * the objective has a list, and the program's has lines that are not in it. `isPlanned`: false when one was accepted and the
 * plan was not made from it yet.
 */
export interface ListQuestion {
  why: "waiting" | "none" | "foreign";
  accepted?: AcceptedReading;
  isPlanned: boolean;
  /** Of `foreign`. */
  lines?: string[];
}

export function listInQuestion(program: Pick<Program, "objectiveText" | "parsed" | "proposals" | "accepted" | "workflow">): ListQuestion | null {
  const list = program.parsed?.requirements ?? [];
  const own = new Set(listIn(program.objectiveText).map((r) => r.text));
  if (own.size) {
    const lines = list.filter((r) => !own.has(r.text)).map((r) => r.text);
    return lines.length ? { why: "foreign", isPlanned: false, lines } : null;
  }
  const accepted = storedReading(program);
  const isPlanned = accepted !== undefined && accepted.requirements.length === list.length && accepted.requirements.every((r, i) => r.text === list[i].text && sameExpectation(r, list[i]));
  if (accepted) return accepted.imported || accepted.moved || !isPlanned ? { why: "waiting", accepted, isPlanned } : null;
  const isThere = (x: unknown) => x !== undefined && x !== null;
  if (list.length || isThere(program.accepted) || (isThere(program.proposals) && !(Array.isArray(program.proposals) && !program.proposals.length))) return { why: "waiting", isPlanned: false };
  // What a person demonstrated is their own plan, whatever the objective says.
  return program.workflow?.origin === "demonstration" ? null : { why: "none", isPlanned: false };
}

/** What a requirement says beyond its words, without what a plan adds: the decision model's field is kept apart from it. */
const sameExpectation = (a: Requirement, b: Requirement): boolean => a.kind === b.kind && (["acceptedValues", "rejectedValues", "withinDays", "atLeastDays", "atMostDays"] as const).every((key) => JSON.stringify(a.expectation?.[key] ?? null) === JSON.stringify(b.expectation?.[key] ?? null));
