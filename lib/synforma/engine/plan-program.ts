import type { Decider } from "../decisions/types";
import { annotatePlanDecisions, decidePlan, NO_PLAN_DECISIONS, type PlanDecisions } from "../decisions/planning";
import { EnsemblePlanner, type EnsembleReport, type Ruling } from "../ensemble";
import type { Planner } from "../planner/types";
import type { ParsedObjective, StoredRuling, WorkGraph, Workflow } from "../types";
import { rulingsToPlanWith } from "./disputes";
import type { DiscoveredState } from "./explorer";

/**
 * From an objective and a discovery to a plan, the same way wherever a program is planned. One planner has the decision
 * model asked beside it (`decidePlan`). In an ensemble the decision model is a reader like the others: whoever builds the
 * planner hands it over there, and it is not asked a second time.
 */

export interface PlanInput {
  planner: Planner;
  objectiveText: string;
  appName: string;
  states: DiscoveredState[];
  /** Gets the plan's nodes, and the marks of who decided what. */
  graph: WorkGraph;
  startUrl: string;
  /** Asked beside a single planner. An ensemble was given it when it was built; here it only gives its name to what it decided. */
  decider?: Decider | null;
  rulings?: StoredRuling[];
}

export interface PlannedProgram {
  planner: Planner;
  objectiveText: string;
  startUrl: string;
  /** As the planner handed it out. Planning again asks nobody only for this very reading. */
  read: ParsedObjective;
  /** For the program: with every judgment flag of the report, and with what the decision model contributed. */
  parsed: ParsedObjective;
  workflow: Workflow;
  decisions: PlanDecisions;
  /** The decision model's name. */
  decidedBy?: string;
  /** Of an ensemble. */
  report?: EnsembleReport;
}

export async function planProgram({ planner, objectiveText, appName, states, graph, startUrl, decider, rulings = [] }: PlanInput): Promise<PlannedProgram> {
  const read = await planner.parseObjective({ objectiveText, appName });
  if (planner instanceof EnsemblePlanner) return withReaders({ planner, objectiveText, startUrl, read, decidedBy: decider?.name }, states, graph, rulings);
  // Where the rules are weak, the decision model places requirements and flags judgment, each with its probability.
  const { parsed, decisions } = await decidePlan(decider, read, states, { objective: objectiveText, appName });
  const workflow = await planner.inferWorkflow({ parsed, states, graph, startUrl });
  annotatePlanDecisions(graph, decisions, decider?.name);
  return { planner, objectiveText, startUrl, read, parsed, workflow, decisions, decidedBy: decider?.name };
}

/** The same plan with other rulings, from what its readers already said about these states: nobody is asked. Null when one planner made it. */
export async function planAgain(plan: PlannedProgram, states: DiscoveredState[], graph: WorkGraph, rulings: StoredRuling[]): Promise<PlannedProgram | null> {
  return plan.planner instanceof EnsemblePlanner ? withReaders({ ...plan, planner: plan.planner }, states, graph, rulings) : null;
}

async function withReaders({ planner, objectiveText, startUrl, read, decidedBy }: Pick<PlannedProgram, "objectiveText" | "startUrl" | "read" | "decidedBy"> & { planner: EnsemblePlanner }, states: DiscoveredState[], graph: WorkGraph, rulings: StoredRuling[]): Promise<PlannedProgram> {
  // Which ruling is about which requirement can only be said once the objective is read, so they are handed over here.
  const counting: Ruling[] = rulingsToPlanWith(rulings, { objectiveText, parsed: read });
  const workflow = await planner.replan({ parsed: read, states, graph, startUrl }, counting);
  const report = planner.takeEnsemble();
  const by = decidedBy ?? "the decision model";
  const decisions = decisionsIn(report, states);
  annotatePlanDecisions(graph, decisions, by);
  return { planner, objectiveText, startUrl, read, parsed: withFlags(read, report, decisions, by), workflow, decisions, decidedBy, report };
}

/** What the decision model decided in a report: where the plan has a requirement where the model placed it, and what it flagged. */
export function decisionsIn(report: EnsembleReport, states: DiscoveredState[]): PlanDecisions {
  const said = (kind: "mapping" | "judgment") =>
    report.items.flatMap((item) => {
      const answer = item.kind === kind ? item.answers.find((a) => a.member === "decision" && a.counted) : undefined;
      return answer?.confidence === undefined ? [] : [{ item, answer: answer.answer, probability: answer.confidence }];
    });
  const fields = new Map<string, { stateId: string; fieldKey: string; fieldName: string }>(states.flatMap((s) => s.page.fields.map((f) => [`${s.route}::${f.key}`, { stateId: s.id, fieldKey: f.key, fieldName: f.name }] as const)));
  const mappings = said("mapping").flatMap(({ item, answer, probability }) => {
    const inForce = item.applied ?? report.disputes.find((d) => d.itemId === item.id)?.inForce;
    const field = fields.get(answer);
    return field && answer === inForce ? [{ requirementId: item.subject, ...field, probability, accepted: true }] : [];
  });
  const judgment = said("judgment").map(({ item, probability }) => ({ requirementId: item.subject, probability, applied: !item.answers.some((a) => a.member !== "decision") }));
  // How many questions it was asked is not in the report, so no number is given.
  return { ...NO_PLAN_DECISIONS, mappings, judgment };
}

/**
 * A commit step carries no flag of its own, and the engine's guard for judgment fields reads the program's requirements. So
 * every flag of the report is written there, whoever set it. Planning again after a ruling starts from the same answers, so
 * every flag of a reader is in that report too; what can be missing is only what the ruling taken back had put there.
 */
function withFlags(read: ParsedObjective, report: EnsembleReport, decisions: PlanDecisions, by: string): ParsedObjective {
  const flagged = new Set(report.judgment);
  return {
    ...read,
    requirements: read.requirements.map((r) => {
      const placed = decisions.mappings.find((m) => m.requirementId === r.id);
      const judged = decisions.judgment.find((j) => j.requirementId === r.id);
      return {
        ...r,
        judgment: r.judgment || flagged.has(r.id),
        ...((placed || judged) && {
          decided: {
            by,
            ...(placed && { fieldKey: placed.fieldKey ?? undefined, fieldName: placed.fieldName ?? undefined, probability: placed.probability }),
            ...(judged && { judgmentProbability: judged.probability, judgmentApplied: judged.applied }),
          },
        }),
      };
    }),
  };
}
