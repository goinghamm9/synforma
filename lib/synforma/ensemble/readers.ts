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

/** What an entry is to the requirement it is made for; `default` is the value of a required field that no requirement fills. */
type Means = "value" | "date" | "option" | "switch" | "default";

/** One thing a plan enters in a field. */
export interface Entry {
  /** The same in another plan of the form that enters anything in this field on this step. */
  place: string;
  /** The same in another plan of the form that enters the same there. */
  id: string;
  position: string;
  /** The field as the states of the step's screen show it. */
  fields: SemanticElement[];
  name: string;
  value: string;
  means: Means;
  /** The requirement it is entered for. A switch is turned on for the requirement whose field it reveals. */
  holder?: string;
  step: WorkflowStep;
}

/** An option as the rules look for it in a requirement's text. */
const names = (text: string, option: string): boolean => new RegExp(`\\b${option.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`, "i").test(text);

/**
 * All that a plan enters: what it fills for a requirement, the date that goes with it (`{{req:<id>:date}}`), an option
 * that a requirement's text names, the defaults of required fields, and the switches and boxes it turns on, most of
 * them to reach a field behind one. The rules of `./apply.ts` and the notes are all made from this one list, so that
 * nothing a plan enters is overlooked by one of them.
 */
export function entriesIn(plan: Workflow, requirements: Requirement[], positions: Positions): Entry[] {
  const known = new Map<string, { means: Means; holder: string }>(
    requirements.flatMap((r) => [[`{{req:${r.id}}}`, { means: "value" as const, holder: r.id }] as const, [`{{req:${r.id}:date}}`, { means: "date" as const, holder: r.id }] as const]),
  );
  const isSwitch = (a: Action | undefined): a is Action => a?.kind === "check" && a.value === "true";
  const read = (a: Action | undefined): { means: Means; holder?: string } | undefined => {
    if (!a?.value) return undefined;
    if (known.has(a.value)) return known.get(a.value);
    if (/^\{\{(req|field):.*\}\}$/.test(a.value)) return { means: "default" };
    if (a.kind === "select") return { means: "option", holder: requirements.find((r) => names(r.text, a.value!))?.id };
    return undefined;
  };
  return plan.steps.flatMap((step) =>
    step.actions.flatMap((a, i): Entry[] => {
      // The rules turn a switch on right before they fill what it reveals.
      const is = isSwitch(a) ? { means: "switch" as const, holder: isSwitch(step.actions[i + 1]) ? undefined : read(step.actions[i + 1])?.holder } : read(a);
      if (!is || a.target === undefined) return [];
      const hit = positions.at(step.route, a.target, step.screenId) ?? (is.means === "switch" ? { position: `${step.route}::${a.target}`, fields: [] } : undefined);
      if (!hit) return [];
      const place = JSON.stringify([step.route, step.screenId, step.index, a.target]);
      return [{ ...hit, ...is, place, id: `${place}=${a.value}`, name: a.targetName ?? hit.fields[0]?.name ?? "", value: a.value!, step }];
    }),
  );
}

export type Placements = Map<string, Entry>;

/** Requirement id → where a plan fills it, for the requirements it places. */
export function placementsIn(entries: Entry[]): Placements {
  const placed: Placements = new Map();
  for (const e of entries) if (e.means === "value" && !placed.has(e.holder!)) placed.set(e.holder!, e);
  return placed;
}

/** `rules`: where their own plan has it. Always counted for a judgment requirement, so that none moves without a person. */
export function rulesAnswers(requirements: Requirement[], placed: Placements): Answers {
  const answers: Answers = new Map();
  for (const r of requirements) {
    const hit = placed.get(r.id);
    if (!hit) continue;
    // Of the states of one screen the rules took the one where the field fits best.
    const score = Math.max(...hit.fields.map((field) => requirementFieldScore(r, field)));
    answers.set(r.id, [{ member: "rules", answer: hit.position, confidence: score, counted: r.judgment || score >= CONFIDENT }]);
  }
  return answers;
}

/** `rules:names`: the field whose name is most like the hint, when no other position comes close. */
export function namesAnswers(requirements: Requirement[], positions: Positions): Answers {
  const answers: Answers = new Map();
  const named = positions.all().map(({ position, fields }) => ({ position, names: [...new Set(fields.map((f) => f.name))] }));
  for (const r of requirements) {
    const hint = r.expectation?.fieldHint ?? r.text;
    const best = named.map(({ position, names }) => [position, Math.max(...names.map((name) => similarity(hint, name)))] as const);
    const [first, second] = best.sort((a, b) => b[1] - a[1]);
    if (!first || first[1] === 0) continue;
    const alone = !second || first[1] - second[1] > NAME_LEAD + ROUNDING;
    answers.set(r.id, [{ member: "rules:names", answer: first[0], confidence: first[1], counted: first[1] >= NAME_SIMILARITY && alone }]);
  }
  return answers;
}

/** `rules:options`: the field that offers an accepted value. Several positions that do are all listed, and none counts. */
export function optionsAnswers(requirements: Requirement[], positions: Positions): Answers {
  const answers: Answers = new Map();
  const offers = positions.all().map(({ position, fields }) => ({ position, options: [...new Set(fields.flatMap((f) => f.options ?? []).map(normalizeText))] }));
  for (const r of requirements) {
    const accepted = new Set((r.expectation?.acceptedValues ?? []).map(normalizeText).filter(Boolean));
    if (!accepted.size) continue;
    const offering = offers.filter(({ options }) => options.some((o) => accepted.has(o)));
    if (offering.length) answers.set(r.id, offering.map(({ position: answer }) => ({ member: "rules:options", answer, counted: offering.length === 1 })));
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
