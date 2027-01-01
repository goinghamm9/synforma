import type { z } from "zod";
import type { PlanDecisions } from "../decisions/planning";
import { normalizeText, similarity } from "../interaction/text";
import { requirementFieldScore } from "../planner/heuristic";
import type { FieldMappingSchema } from "../planner/protocol";
import type { DiscoveredState } from "../engine/explorer";
import type { Action, Requirement, SemanticElement, Workflow, WorkflowStep } from "../types";
import type { Positions } from "./positions";
import type { ItemAnswer } from "./types";

/**
 * What each member says about where a requirement goes, in positions. One function per member, all with the same
 * result: the answers by requirement id. An answer that is not counted is shown and decides nothing.
 */
export type Answers = Map<string, ItemAnswer[]>;
export type FieldMapping = z.infer<typeof FieldMappingSchema>;

/** From here on an answer of the rules or of a model counts. */
const CONFIDENT = 0.5;
/** `rules:names`: the least similarity, and how far every other position must stay behind. */
const NAME_SIMILARITY = 0.6;
const NAME_LEAD = 0.1;
/** Differences of similarities are rarely exact: 0.8 - 0.7 is a little more than 0.1. */
const ROUNDING = 1e-9;

/** The decision model is a guest too: what it calls a probability may be none. */
export const isProbability = (p: unknown): p is number => typeof p === "number" && p >= 0 && p <= 1;

export type Placements = Map<string, { position: string; field: SemanticElement; step: WorkflowStep }>;

/** Requirement id → where a plan fills it, for the requirements it places. */
export function placementsIn(plan: Workflow, requirements: Requirement[], positions: Positions): Placements {
  const placed: Placements = new Map();
  const wanted = new Map(requirements.map((r) => [`{{req:${r.id}}}`, r.id]));
  for (const step of plan.steps) {
    for (const action of step.actions) {
      const id = wanted.get(action.value ?? "");
      const hit = positions.at(step.route, action.target);
      if (id !== undefined && hit && !placed.has(id)) placed.set(id, { ...hit, step });
    }
  }
  return placed;
}

/** Requirement id → where a plan enters the date that goes with the requirement's value. */
export function datesIn(plan: Workflow, requirements: Requirement[], positions: Positions): Map<string, string> {
  const dates = new Map<string, string>();
  const ids = new Map(requirements.map((r) => [`{{req:${r.id}:date}}`, r.id]));
  for (const step of plan.steps) {
    for (const action of step.actions) {
      const id = ids.get(action.value ?? "");
      const hit = id === undefined ? undefined : positions.at(step.route, action.target);
      if (hit) dates.set(id!, hit.position);
    }
  }
  return dates;
}

/** An option as the rules look for it in a requirement's text. */
const names = (text: string, option: string): boolean => new RegExp(`\\b${option.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`, "i").test(text);

/**
 * Position → the requirements a plan enters something for there: a value, the date that goes with a value
 * (`{{req:<id>:date}}`), or an option that the requirement's text names.
 */
export function holdersIn(plan: Workflow, requirements: Requirement[], positions: Positions): Map<string, Set<string>> {
  const holders = new Map<string, Set<string>>();
  const ids = new Map(requirements.flatMap((r) => [[`{{req:${r.id}}}`, r.id], [`{{req:${r.id}:date}}`, r.id]]));
  for (const step of plan.steps) {
    for (const action of step.actions) {
      const hit = positions.at(step.route, action.target);
      const id = ids.get(action.value ?? "") ?? (isOption(action) ? requirements.find((r) => names(r.text, action.value!))?.id : undefined);
      if (!hit || id === undefined) continue;
      holders.set(hit.position, (holders.get(hit.position) ?? new Set()).add(id));
    }
  }
  return holders;
}

/** A choice entered as it stands in a requirement's text, not by reference to a requirement or a field. */
export const isOption = ({ kind, value }: Action): boolean => kind === "select" && Boolean(value) && !/^\{\{(req|field):.*\}\}$/.test(value!);

/** `rules`: where their own plan has it. Always counted for a judgment requirement, so that none moves without a person. */
export function rulesAnswers(requirements: Requirement[], placed: Placements): Answers {
  const answers: Answers = new Map();
  for (const r of requirements) {
    const hit = placed.get(r.id);
    if (!hit) continue;
    const score = requirementFieldScore(r, hit.field);
    answers.set(r.id, [{ member: "rules", answer: hit.position, confidence: score, counted: r.judgment || score >= CONFIDENT }]);
  }
  return answers;
}

/** `rules:names`: the field whose name is most like the hint, when no other position comes close. */
export function namesAnswers(requirements: Requirement[], positions: Positions): Answers {
  const answers: Answers = new Map();
  const fields = positions.all();
  for (const r of requirements) {
    const hint = r.expectation?.fieldHint ?? r.text;
    const best = new Map<string, number>();
    for (const { position, field } of fields) best.set(position, Math.max(best.get(position) ?? 0, similarity(hint, field.name)));
    const [first, second] = [...best].sort((a, b) => b[1] - a[1]);
    if (!first || first[1] === 0) continue;
    const alone = !second || first[1] - second[1] > NAME_LEAD + ROUNDING;
    answers.set(r.id, [{ member: "rules:names", answer: first[0], confidence: first[1], counted: first[1] >= NAME_SIMILARITY && alone }]);
  }
  return answers;
}

/** `rules:options`: the field that offers an accepted value. Several positions that do are all listed, and none counts. */
export function optionsAnswers(requirements: Requirement[], positions: Positions): Answers {
  const answers: Answers = new Map();
  const fields = positions.all();
  for (const r of requirements) {
    const accepted = new Set((r.expectation?.acceptedValues ?? []).map(normalizeText).filter(Boolean));
    if (!accepted.size) continue;
    const offering = new Set(fields.filter(({ field }) => field.options?.some((o) => accepted.has(normalizeText(o)))).map((x) => x.position));
    if (offering.size) answers.set(r.id, [...offering].map((answer) => ({ member: "rules:options", answer, counted: offering.size === 1 })));
  }
  return answers;
}

/** A model: its first mapping for a requirement that names a state and a field of that state. */
export function modelAnswers(member: string, mappings: FieldMapping["mappings"], requirements: Requirement[], states: DiscoveredState[], positions: Positions): Answers {
  const answers: Answers = new Map();
  const ids = new Set(requirements.map((r) => r.id));
  const byId = new Map(states.map((s) => [s.id, { route: s.route, keys: new Set(s.page.fields.map((f) => f.key)) }]));
  for (const m of mappings) {
    if (!ids.has(m.requirementId) || answers.has(m.requirementId)) continue;
    const state = byId.get(m.stateId);
    const hit = state?.keys.has(m.fieldKey) ? positions.at(state.route, m.fieldKey) : undefined;
    if (hit) answers.set(m.requirementId, [{ member, answer: hit.position, confidence: m.confidence, counted: m.confidence >= CONFIDENT }]);
  }
  return answers;
}

/** `decision`: the field the decision model chose. "None of these" is no answer. */
export function decisionAnswers(decisions: PlanDecisions, states: DiscoveredState[], positions: Positions): Answers {
  const answers: Answers = new Map();
  for (const m of decisions.mappings) {
    const hit = positions.at(states.find((s) => s.id === m.stateId)?.route, m.fieldKey ?? undefined);
    if (hit && isProbability(m.probability)) answers.set(m.requirementId, [{ member: "decision", answer: hit.position, confidence: m.probability, counted: m.accepted }]);
  }
  return answers;
}
