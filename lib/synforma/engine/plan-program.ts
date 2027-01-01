import type { Decider } from "../decisions/types";
import { annotatePlanDecisions, decidePlan, NO_PLAN_DECISIONS, type PlanDecisions } from "../decisions/planning";
import { EnsemblePlanner, type EnsembleReport } from "../ensemble";
import { nodeId } from "../graph/work-graph";
import { HeuristicPlanner, needsJudgment } from "../planner/heuristic";
import type { Planner } from "../planner/types";
import type { KeptFlag, ParsedObjective, Requirement, StoredEnsemble, StoredRuling, WorkGraph, Workflow } from "../types";
import { readerName, rulingsToPlanWith, takenOn, wordsFor } from "./disputes";
import type { DiscoveredState } from "./explorer";

/**
 * From an objective and a discovery to a plan, the same way wherever a program is planned. One planner has the decision
 * model asked beside it (`decidePlan`). In an ensemble the decision model is a reader like the others: whoever builds the
 * planner hands it over there, and it is not asked a second time.
 *
 * Two things outlive a plan, whoever makes the next one: what a person took on, and what a reader of the same objective
 * called a judgment.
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
  /** Every ruling on record. Which of them a plan can follow is for the readers; what a person took on holds in any plan. */
  rulings?: StoredRuling[];
  /** What readers of an earlier plan of this objective called a judgment (`storedFlags(program)`). */
  flagged?: readonly KeptFlag[];
  /** The words of every requirement of that plan, where they are still known. */
  listed?: readonly string[];
}

/** What is known of earlier plans of the same objective. */
interface Earlier {
  flagged: readonly KeptFlag[];
  listed: readonly string[];
  /** When the plan at hand was made: a flag set in it has this time. */
  at: number;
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
  /** What a reader called a judgment, in this plan or an earlier one of the objective. Not what only a person took on, nor what the rules flag in their own list: they will again. */
  flagged: KeptFlag[];
  earlier: Earlier;
  /** Of an ensemble. */
  report?: StoredEnsemble;
}

const marked = (requirements: Requirement[], taken: ReturnType<typeof takenOn>): Requirement[] => requirements.map((r) => (taken.has(r.id) ? { ...r, judgment: true, takenOn: taken.get(r.id) } : r));

/** The most lines kept that no plan has any more. One is enough for every new line to be asked about. */
const MAX_GONE = 60;

/**
 * Which requirements stay judgments because a reader called them one in an earlier plan of the same objective. A flag is known
 * by the requirement's words. Where the rules find no list a model writes these words, and another way each time: a flag whose
 * line is gone may then belong to any line that no earlier plan had, so each of those is a judgment. Asking a person once too
 * often is the cheap mistake. `gone` are the flags whose line this plan does not have.
 */
function keptFlags(requirements: Requirement[], { flagged, listed }: Earlier): { kept: Map<string, KeptFlag>; gone: KeptFlag[] } {
  const byText = new Map(flagged.map((f) => [f.text, f]));
  const gone = flagged.filter((f) => !f.for && !requirements.some((r) => r.text === f.text)).slice(-MAX_GONE);
  const standsIn = (text: string): KeptFlag => ({ text, by: [...new Set(gone.flatMap((f) => f.by))], at: Math.max(...gone.map((f) => f.at)), for: gone.slice(0, 3).map((f) => f.text) });
  const kept = requirements.flatMap((r) => {
    const flag = byText.get(r.text) ?? (gone.length && !listed.includes(r.text) ? standsIn(r.text) : undefined);
    return flag ? [[r.id, flag] as const] : [];
  });
  return { kept: new Map(kept), gone };
}

/** The flags to keep with the program, and the mark on each requirement that is a judgment only because of an earlier plan. `now`: who flagged what in this one. */
function rememberFlags(requirements: Requirement[], { kept, gone }: ReturnType<typeof keptFlags>, now: Map<string, string[]>, at: number): { flagged: KeptFlag[]; mark: (r: Requirement) => Requirement } {
  const flagged = [...gone, ...requirements.flatMap((r) => (now.has(r.id) ? [{ text: r.text, by: now.get(r.id)!, at }] : (kept.get(r.id) ?? [])))];
  const mark = (r: Requirement): Requirement => {
    const flag = now.has(r.id) ? undefined : kept.get(r.id);
    return flag ? { ...r, flaggedBefore: { by: flag.by, at: flag.at, ...(flag.for && { for: flag.for }) } } : r;
  };
  return { flagged, mark };
}

export async function planProgram({ planner, objectiveText, appName, states, graph, startUrl, decider, rulings = [], flagged = [], listed = [] }: PlanInput): Promise<PlannedProgram> {
  const read = await planner.parseObjective({ objectiveText, appName });
  const earlier: Earlier = { flagged, listed, at: Date.now() };
  if (planner instanceof EnsemblePlanner) return withReaders({ planner, objectiveText, startUrl, read, decidedBy: decider?.name, earlier }, states, graph, rulings);
  const taken = takenOn(rulings, read.requirements);
  const before = keptFlags(read.requirements, earlier);
  const careful = { ...read, requirements: read.requirements.map((r) => ({ ...r, judgment: r.judgment || taken.has(r.id) || before.kept.has(r.id) })) };
  // Where the rules are weak, the decision model places requirements and flags judgment, each with its probability.
  const { parsed, decisions } = await decidePlan(decider, careful, states, { objective: objectiveText, appName });
  const workflow = await planner.inferWorkflow({ parsed, states, graph, startUrl });
  annotatePlanDecisions(graph, decisions, decider?.name);
  // What the rules flag in their own list they flag again. In words that a model wrote they may not the next time.
  const own = planner.kind === "heuristic" ? read : await new HeuristicPlanner().parseObjective({ objectiveText, appName });
  const now = new Map(
    read.requirements.flatMap((r) => {
      const byRules = needsJudgment(`${r.text} ${r.expectation?.fieldHint ?? ""}`);
      const isOwn = own.requirements.some((x) => x.text === r.text && (x.judgment || byRules));
      const by = [...(r.judgment && !isOwn ? [byRules ? "the rules" : "the language model"] : []), ...(decisions.judgment.some((j) => j.applied && j.requirementId === r.id) ? [decider?.name ?? "the decision model"] : [])];
      return by.length ? [[r.id, by] as const] : [];
    }),
  );
  const { flagged: remembered, mark } = rememberFlags(read.requirements, before, now, earlier.at);
  return { planner, objectiveText, startUrl, read, parsed: { ...parsed, requirements: marked(parsed.requirements, taken).map(mark) }, workflow, decisions, decidedBy: decider?.name, flagged: remembered, earlier };
}

/** The same plan with other rulings, from what its readers already said about these states: nobody is asked. Null when one planner made it. */
export async function planAgain(plan: PlannedProgram, states: DiscoveredState[], graph: WorkGraph, rulings: StoredRuling[]): Promise<PlannedProgram | null> {
  return plan.planner instanceof EnsemblePlanner ? withReaders({ ...plan, planner: plan.planner }, states, graph, rulings) : null;
}

type ReadBySeveral = Pick<PlannedProgram, "objectiveText" | "startUrl" | "read" | "decidedBy" | "earlier"> & { planner: EnsemblePlanner };

async function withReaders({ planner, objectiveText, startUrl, read, decidedBy, earlier }: ReadBySeveral, states: DiscoveredState[], graph: WorkGraph, rulings: StoredRuling[]): Promise<PlannedProgram> {
  // Which ruling is about which requirement can only be said once the objective is read, so they are handed over here.
  const before = keptFlags(read.requirements, earlier);
  const workflow = await planner.replan(
    { parsed: read, states, graph, startUrl },
    rulingsToPlanWith(rulings, { objectiveText, parsed: read }),
    [...before.kept.keys()],
  );
  const report = planner.takeEnsemble();
  const by = decidedBy ?? "the decision model";
  const decisions = decisionsIn(report, states);
  annotatePlanDecisions(graph, decisions, by);
  const words = Object.fromEntries(report.items.flatMap((x) => (x.outcome === "ruled" && x.applied !== undefined && (x.kind === "mapping" || x.kind === "destination") ? [[x.applied, wordsFor(x.id, x.applied, states) ?? x.applied]] : [])));
  const name = (member: string) => (member === "decision" ? by : readerName(member, report.members));
  const writers = new Map(report.items.flatMap((x) => (x.kind === "requirement" && x.id === `requirement:${x.subject}` ? [[x.subject, x.answers.map((a) => a.member)] as const] : [])));
  const now = new Map(
    report.items.flatMap((x) => {
      if (x.kind !== "judgment" || x.applied === undefined) return [];
      // Without an answer it is kept from an earlier plan, or what those who wrote the line say of it does not hold together.
      if (!x.answers.length && before.kept.has(x.subject)) return [];
      const flaggedBy = x.answers.length ? x.answers.map((a) => a.member) : (writers.get(x.subject) ?? []);
      // What the rules flag in their own list they flag again. In words that a model wrote they may not the next time.
      const isOwn = !writers.has(x.subject) && flaggedBy.every((m) => m === "rules");
      return isOwn ? [] : [[x.subject, flaggedBy.map(name)] as const];
    }),
  );
  const { flagged, mark } = rememberFlags(read.requirements, before, now, earlier.at);
  const parsed = withFlags(read, report, decisions, by);
  // A requirement that only models listed is no word of the organization's.
  for (const [id] of writers) {
    const node = graph.nodes.find((n) => n.id === nodeId("requirement", id));
    if (node) Object.assign(node, { confidence: read.confidence, status: "hypothesis", provenance: { source: "planner_inference", trust: "MODEL_INFERRED", observedAt: node.discoveredAt, by: "ensemble" } } satisfies Partial<typeof node>);
  }
  return {
    planner,
    objectiveText,
    startUrl,
    read,
    parsed: { ...parsed, requirements: marked(parsed.requirements, takenOn(rulings, read.requirements)).map(mark) },
    workflow,
    decisions,
    decidedBy,
    flagged,
    earlier,
    report: { ...report, workflowId: workflow.id, ...(Object.keys(words).length && { words }) },
  };
}

/**
 * What the decision model decided in a report: where the plan has a requirement because that model placed it there, and what
 * it flagged. Where the rules have the requirement in the same field by themselves, or a person ruled for it, it decided nothing.
 */
export function decisionsIn(report: EnsembleReport, states: DiscoveredState[]): PlanDecisions {
  const said = (kind: "mapping" | "judgment") =>
    report.items.flatMap((item) => {
      const answer = item.kind === kind ? item.answers.find((a) => a.member === "decision" && a.counted) : undefined;
      return answer?.confidence === undefined ? [] : [{ item, answer: answer.answer, probability: answer.confidence }];
    });
  const fields = new Map<string, { stateId: string; fieldKey: string; fieldName: string }>(states.flatMap((s) => s.page.fields.map((f) => [`${s.route}::${f.key}`, { stateId: s.id, fieldKey: f.key, fieldName: f.name }] as const)));
  const mappings = said("mapping").flatMap(({ item, answer, probability }) => {
    const isWhy = (item.outcome === "agreed" || item.outcome === "single") && item.applied === answer && !item.answers.some((a) => a.member === "rules" && a.answer === answer);
    const field = fields.get(answer);
    return field && isWhy ? [{ requirementId: item.subject, ...field, probability, accepted: true }] : [];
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
