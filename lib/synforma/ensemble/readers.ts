import type { PlanDecisions } from "../decisions/planning";
import type { DiscoveredState } from "../engine/explorer";
import { similarity } from "../interaction/text";
import { requirementFieldScore } from "../planner/heuristic";
import type { FieldMappingSchema } from "../planner/protocol";
import type { Requirement, Workflow } from "../types";
import type { z } from "zod";
import type { Positions } from "./positions";
import { COUNTED, type AnswerFacts, type Reader } from "./tables";
import type { ItemAnswer } from "./types";

/** What each member says about where a requirement goes. Whether it counts is the COUNTED table's business. */

export type FieldMapping = z.infer<typeof FieldMappingSchema>;

export interface Sources {
  states: DiscoveredState[];
  positions: Positions;
  /** The rules' own plan. */
  rules: Workflow;
  models: { member: string; mapping: FieldMapping }[];
  decision: PlanDecisions | null;
}

/** requirement id → the field a plan fills for it, read from the plan's own actions. */
export function placementsOf(wf: Workflow, positions: Positions): Map<string, { position: string; fieldKey: string; screenId?: string }> {
  const placed = new Map<string, { position: string; fieldKey: string; screenId?: string }>();
  for (const step of wf.steps) {
    for (const id of step.requirementIds) {
      const fieldKey = step.actions.find((a) => a.value === `{{req:${id}}}`)?.target;
      const position = positions.at(step.route, fieldKey);
      if (fieldKey && position) placed.set(id, { position: position.id, fieldKey, screenId: step.screenId });
    }
  }
  return placed;
}

const said = (reader: Reader, member: string, answer: string, facts: AnswerFacts, confidence?: number): ItemAnswer => ({
  member,
  answer,
  ...(confidence === undefined ? {} : { confidence }),
  counted: COUNTED[reader].holds(facts),
});

function rulesSay(r: Requirement, { rules, positions }: Sources): ItemAnswer[] {
  const placed = placementsOf(rules, positions).get(r.id);
  const field = placed && positions.get(placed.position)?.fields.find((f) => f.key === placed.fieldKey);
  if (!placed || !field) return [];
  const score = requirementFieldScore(r, field);
  return [said("rules", "rules", placed.position, { score, judgment: r.judgment }, score)];
}

function namesSay(r: Requirement, { positions }: Sources): ItemAnswer[] {
  const hint = r.expectation?.fieldHint ?? r.text;
  const ranked = positions.all.map((p) => ({ id: p.id, score: Math.max(...p.fields.map((f) => similarity(hint, f.name))) })).sort((a, b) => b.score - a.score);
  // No word in common with any field is no answer.
  if (!ranked.length || ranked[0].score === 0) return [];
  return [said("rules:names", "rules:names", ranked[0].id, { score: ranked[0].score, nextBest: ranked[1]?.score ?? 0 }, ranked[0].score)];
}

function optionsSay(r: Requirement, { positions }: Sources): ItemAnswer[] {
  const same = (text: string) => text.trim().toLowerCase();
  const accepted = new Set((r.expectation?.acceptedValues ?? []).map(same).filter(Boolean));
  const offering = positions.all.filter((p) => p.fields.some((f) => f.options?.some((o) => accepted.has(same(o)))));
  return offering.map((p) => said("rules:options", "rules:options", p.id, { offers: offering.length }));
}

function modelsSay(r: Requirement, { states, positions, models }: Sources): ItemAnswer[] {
  return models.flatMap(({ member, mapping }) => {
    for (const m of mapping.mappings) {
      if (m.requirementId !== r.id) continue;
      const state = states.find((s) => s.id === m.stateId);
      if (!state?.page.fields.some((f) => f.key === m.fieldKey)) continue;
      const position = positions.at(state.route, m.fieldKey);
      if (position) return [said("model", member, position.id, { score: m.confidence }, m.confidence)];
    }
    return [];
  });
}

function decisionSays(r: Requirement, { states, positions, decision }: Sources): ItemAnswer[] {
  const m = decision?.mappings.find((x) => x.requirementId === r.id);
  const position = m?.fieldKey ? positions.at(states.find((s) => s.id === m.stateId)?.route, m.fieldKey) : undefined;
  if (!m || !position || !isProbability(m.probability)) return [];
  return [said("decision", "decision", position.id, { probability: m.probability }, m.probability)];
}

export function isProbability(p: unknown): p is number {
  return typeof p === "number" && p >= 0 && p <= 1;
}

/** In member order. */
export function answersFor(r: Requirement, sources: Sources): ItemAnswer[] {
  return [rulesSay, namesSay, optionsSay, modelsSay, decisionSays].flatMap((reader) => reader(r, sources));
}
