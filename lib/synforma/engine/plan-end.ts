import type { PlanDecisions } from "../decisions/planning";
import { destinationOf, endsPlainly, wordsForEnds } from "../ensemble";
import { cloneGraph, createGraph } from "../graph/work-graph";
import type { HeuristicPlanner } from "../planner/heuristic";
import type { Planner } from "../planner/types";
import type { EndQuestion, ParsedObjective, StoredRuling, WorkGraph, Workflow } from "../types";
import type { DiscoveredState } from "./explorer";
import { rulingForEnd } from "./disputes";

/**
 * Where a plan of one planner may end. One rule for whoever plans: a plan is in force only when it ends where the rules alone
 * end it from the person's list. Several readers are held to it in their core (../ensemble/destination.ts); here it is held
 * for one model and for the rules with the decision model, on the finished plan. What ends elsewhere, or is a plan where the
 * rules make none, is one of the ends a person chooses from.
 */

/** A finished plan, with the graph that holds its nodes. */
export interface Candidate {
  /** Absent for the plan that stands without a ruling. */
  by?: { kind: "model" | "decision"; name: string };
  parsed: ParsedObjective;
  decisions: PlanDecisions;
  workflow: Workflow;
  graph: WorkGraph;
}

export interface Candidates {
  /** Ends where the rules end it. First in the list. */
  standing: Candidate;
  others: Candidate[];
}

interface Input {
  planner: Planner;
  rules: HeuristicPlanner;
  states: DiscoveredState[];
  /** The discovered structure, without a plan. It is not changed. */
  graph: WorkGraph;
  startUrl: string;
  /** The person's list, with the flags that are kept. */
  careful: ParsedObjective;
  /** The same with what the decision model said. */
  decided: { parsed: ParsedObjective; decisions: PlanDecisions; by: string };
  /** The name of the model behind `planner`, once it has answered. */
  reader: () => string;
}

export async function candidatesOf({ planner, rules, states, graph, startUrl, careful, decided, reader }: Input): Promise<Candidates> {
  const planned = async (by: Planner, parsed: ParsedObjective) => {
    const own = cloneGraph(graph);
    const workflow = await by.inferWorkflow({ parsed, states, graph: own, startUrl });
    return { parsed, workflow, graph: own };
  };
  const endOf = async (parsed: ParsedObjective) => destinationOf(await rules.inferWorkflow({ parsed, states, graph: createGraph("end"), startUrl }));
  const end = await endOf(careful);
  const others: Candidate[] = [];

  // The decision model may place a requirement on the form the rules' plan ends on. All its placements together may lead to
  // another one, or make a plan where there is none: then that is an end on offer, and here only those stay that do not.
  let { parsed, decisions } = decided;
  if (decisions.mappings.some((m) => m.accepted) && (await endOf(parsed)) !== end) {
    others.push({ by: { kind: "decision", name: decided.by }, decisions, ...(await planned(rules, parsed)) });
    const placedOnly = (ids: ReadonlySet<string>): ParsedObjective => ({ ...decided.parsed, requirements: decided.parsed.requirements.map((r, i) => (ids.has(r.id) ? r : withoutPlacement(r, careful.requirements[i]))) });
    const kept = new Set<string>();
    if (end) for (const { requirementId } of decisions.mappings.filter((m) => m.accepted)) if ((await endOf(placedOnly(new Set([...kept, requirementId])))) === end) kept.add(requirementId);
    parsed = placedOnly(kept);
    decisions = { ...decisions, mappings: decisions.mappings.map((m) => (m.accepted && !kept.has(m.requirementId) ? { ...m, accepted: false } : m)) };
  }

  const made = await planned(planner, parsed);
  if (destinationOf(made.workflow) === end) return { standing: { decisions, ...made }, others };
  others.unshift({ by: { kind: "model", name: reader() }, decisions, ...made });
  return { standing: { decisions, ...(await planned(rules, parsed)) }, others };
}

type Listed = ParsedObjective["requirements"][number];
/** A requirement as it was before the decision model placed it. What that model said of the judgment stays. */
function withoutPlacement(r: Listed, before: Listed): Listed {
  const { expectation, ...rest } = r;
  void expectation;
  const decided = r.decided && { by: r.decided.by, ...(r.decided.judgmentProbability !== undefined && { judgmentProbability: r.decided.judgmentProbability, judgmentApplied: r.decided.judgmentApplied }) };
  return { ...rest, ...(before.expectation && { expectation: before.expectation }), ...(decided && { decided }) };
}

/** The plan in force, by what the person ruled, and what there was to choose from. Without another end there is no question. */
export function inForceOf({ standing, others }: Candidates, rulings: readonly StoredRuling[], objectiveText: string, states: readonly DiscoveredState[]): { chosen: Candidate; end?: EndQuestion } {
  if (!others.length) return { chosen: standing };
  const all = [standing, ...others];
  const labels = wordsForEnds(all.map((c) => c.workflow), states);
  const inForce = destinationOf(standing.workflow);
  const options = [...labels].map(([answer, label]) => {
    const behind = all.filter((c) => destinationOf(c.workflow) === answer);
    const isHarmful = answer !== inForce && behind.some((c) => !endsPlainly(c.workflow, states));
    return { answer, label, readers: behind.map((c) => c.by?.name ?? "the rules"), ...(isHarmful && { destructive: true as const }) };
  });
  const question: Omit<EndQuestion, "workflowId"> = { options, inForce, by: others.map((c) => c.by!.kind) };
  const answer = rulingForEnd(question, rulings, objectiveText)?.answer;
  const chosen = all.find((c) => destinationOf(c.workflow) === answer) ?? standing;
  return { chosen, end: { ...question, workflowId: chosen.workflow.id } };
}
