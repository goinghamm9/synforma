import type { z } from "zod";
import type { PlanDecisions } from "../decisions/planning";
import type { Decider } from "../decisions/types";
import { annotateNode, nodeId } from "../graph/work-graph";
import type { PlannerTask } from "../models/jobs";
import { REMOTE_DEADLINE_MS } from "../planner/deadlines";
import { HeuristicPlanner } from "../planner/heuristic";
import type { PlannerJobs, PlannerRequest } from "../planner/protocol";
import type { AssistanceContent, ComposeAssistanceInput, DiagnoseInput, DiagnoseOutput, InferWorkflowInput, ParseObjectiveInput, Planner, PlannerWait } from "../planner/types";
import type { ParsedObjective, PlannerCallRecord, PlannerKind, Workflow } from "../types";
import { gather, type Guest, type Outcome } from "./gather";
import { callRecords, doneByEnsemble, EventLog, reportOf, spent, type Emit } from "./log";
import { planFromTable, planOf } from "./mapping";
import { decisionEvent, decisionGuest, MappingAnswerSchema, modelEvent, modelGuest, modelMembers, ObjectiveAnswerSchema, rosterOf, whyNotAsked, type ModelMember, type Reading } from "./members";
import { layOver } from "./objective";
import { Positions } from "./positions";
import { DEFAULT_ENSEMBLE_BUDGET, type EnsembleBudget, type EnsembleJob, type EnsembleOptions, type EnsembleReport, type MemberCall, type Ruling } from "./types";

export { positionLabel, positionOf } from "./positions";
export { DEFAULT_ENSEMBLE_BUDGET } from "./types";
export type {
  Dispute,
  EnsembleBudget,
  EnsembleItem,
  EnsembleJob,
  EnsembleOptions,
  EnsembleReport,
  ItemAnswer,
  ItemOutcome,
  MemberCall,
  MemberReason,
  MemberReply,
  MemberReport,
  MemberStatus,
  Ruling,
} from "./types";

/**
 * EnsemblePlanner — several readers side by side for the two jobs that decide what a run does: reading the objective and
 * mapping requirements to fields. Each answers alone, once. Where they agree the answer is used; where they disagree
 * nothing is chosen, the dispute is reported for a person to rule on, and the rules' own plan stands until then.
 *
 * Everything that happens is appended to one log (./log.ts). The report, the call records, the budget spent and the
 * changes to the plan are computed from it. This module never fetches: `options.call` asks one member one job.
 */
export class EnsemblePlanner implements Planner {
  readonly kind = "ensemble" as const;
  onWait?: (wait: PlannerWait | null) => void;

  private readonly rules = new HeuristicPlanner();
  private readonly log = new EventLog();
  private readonly models: ModelMember[];
  private readonly call: MemberCall;
  private readonly jobs?: PlannerJobs;
  private readonly decider: Decider | null;
  private readonly rulings: Ruling[];
  private readonly limit: EnsembleBudget;
  private readonly callDeadlineMs: number;
  private readonly now: () => number;
  /** How many events `takeCalls` has already looked at. */
  private taken = 0;

  constructor(options: EnsembleOptions) {
    this.models = modelMembers(options.models);
    this.call = options.call;
    this.jobs = options.jobs && structuredClone(options.jobs);
    this.decider = options.decider ?? null;
    this.rulings = structuredClone(options.rulings ?? []);
    this.limit = budgetOf(options.budget);
    this.callDeadlineMs = Math.max(0, options.callDeadlineMs ?? REMOTE_DEADLINE_MS);
    if (Number.isNaN(this.callDeadlineMs)) throw new RangeError("ensemble callDeadlineMs is not a number");
    this.now = options.now ?? Date.now;
  }

  async parseObjective(input: ParseObjectiveInput): Promise<ParsedObjective> {
    const { run, emit } = this.log.start("parseObjective");
    // The calls go out first, then the rules read: a call may take long, the rules never do.
    const waiting = this.askMembers("parseObjective", { task: "parseObjective", ...input }, ObjectiveAnswerSchema, emit);
    const base = await this.rules.parseObjective(input);
    const { models, record } = await waiting;
    emit({ type: "member answered", member: "rules" });
    record();
    const parsed = layOver(base, input.objectiveText, models.map(({ member, answer }) => ({ member, parsed: answer })), this.log, { run, emit });
    emit({ type: "job done", differs: JSON.stringify(parsed) !== JSON.stringify(base) });
    return parsed;
  }

  async inferWorkflow(input: InferWorkflowInput): Promise<Workflow> {
    const { run, emit } = this.log.start("mapFields");
    // The same projection as the remote planner's: only states with fields, and of a field only what identifies it.
    const states = input.states
      .filter((s) => s.page.fields.length)
      .map((s) => ({
        id: s.id,
        label: s.label,
        route: s.route,
        fields: s.page.fields.map((f) => ({ key: f.key, name: f.name, role: f.role, options: f.options, region: f.region, required: f.required })),
      }));
    const waiting = this.askMembers("mapFields", { task: "mapFields", parsed: input.parsed, states }, MappingAnswerSchema, emit, this.decider && decisionGuest(this.decider, input));
    const rulesPlan = await planOf(this.rules, input, input.parsed);
    const { models, decision, record } = await waiting;
    for (const member of ["rules", "rules:names", "rules:options"]) emit({ type: "member answered", member });
    record();
    const plan = await planFromTable({ rules: this.rules, input, rulesPlan, positions: new Positions(input.states), readings: { models, decision }, rulings: this.rulings, log: this.log, run, emit });
    // The graph was written while the workflow was built; it must show the modes that hold now.
    for (const step of plan.steps) annotateNode(input.graph, nodeId("step", plan.id, step.id), { description: step.modeRationale, data: { mode: step.mode, judgment: step.judgment } });
    emit({ type: "job done", differs: JSON.stringify(plan.steps) !== JSON.stringify(rulesPlan.steps) });
    return plan;
  }

  /** The rules' in this stage, like `composeAssistance`. */
  diagnose(input: DiagnoseInput): Promise<DiagnoseOutput> {
    return this.rules.diagnose(input);
  }

  composeAssistance(input: ComposeAssistanceInput): Promise<AssistanceContent> {
    return this.rules.composeAssistance(input);
  }

  takeCalls(): PlannerCallRecord[] {
    const fresh = this.log.events.slice(this.taken);
    this.taken = this.log.events.length;
    return callRecords(fresh);
  }

  /** The report of the jobs done so far, as a copy. */
  takeEnsemble(): EnsembleReport {
    return structuredClone(reportOf(this.log.events, rosterOf(this.models, this.decider), this.limit));
  }

  kindFor(task: PlannerTask): PlannerKind {
    if (task !== "parseObjective" && task !== "mapFields") return "heuristic";
    const used = spent(this.log.events);
    const byEnsemble = doneByEnsemble(this.log.events, task) ?? this.models.some((_, i) => !whyNotAsked(i, task, this.jobs, this.limit, used));
    return byEnsemble ? "ensemble" : "heuristic";
  }

  /**
   * Asks every member the budget allows, all at once, and waits for them until the job's deadline at the latest.
   * Who is asked is logged right away, because it counts against the budget. What came back is logged by `record`,
   * in member order.
   */
  private async askMembers<T>(job: EnsembleJob, request: PlannerRequest, schema: z.ZodType<T>, emit: Emit, decision?: Guest<PlanDecisions> | null) {
    const asked: ModelMember[] = [];
    this.models.forEach((member, i) => {
      const refusal = whyNotAsked(i, job, this.jobs, this.limit, spent(this.log.events));
      if (refusal) return emit({ type: "member skipped", member: member.id, ...refusal });
      emit({ type: "member asked", member: member.id, kind: "model" });
      asked.push(member);
    });
    const left = this.limit.maxWallClockMs - spent(this.log.events).waitedMs;
    const deadlineMs = Math.min(this.callDeadlineMs, left);
    const consulted = left > 0 ? decision : null;
    if (decision) emit(consulted ? { type: "member asked", member: "decision", kind: "decision" } : { type: "member skipped", member: "decision", status: "dropped", reason: "budget: time" });

    // A copy that nobody else holds, for what is counted after the wait.
    const sent = asked.length ? structuredClone(request) : request;
    const guests: Guest<Reading<T> | PlanDecisions>[] = asked.map((member) => modelGuest(member, sent, schema, this.call));
    if (consulted) guests.push(consulted);

    const at = this.now();
    if (asked.length) this.onWait?.({ kind: "ensemble", task: job, since: at, deadlineMs });
    const { outcomes, waitedMs } = await gather(guests, deadlineMs, this.now);
    if (asked.length) this.onWait?.(null);
    if (guests.length) emit({ type: "waited", ms: waitedMs });

    const replies = outcomes.slice(0, asked.length) as Outcome<Reading<T>>[];
    const verdict = consulted ? (outcomes[asked.length] as Outcome<PlanDecisions>) : null;
    return {
      models: replies.flatMap((o, i) => (o.state === "answered" && o.value.answer !== undefined ? [{ member: asked[i].id, answer: o.value.answer }] : [])),
      decision: verdict?.state === "answered" ? verdict.value : null,
      record: () => {
        replies.forEach((o, i) => emit(modelEvent(asked[i], job, sent, o, at, deadlineMs)));
        if (verdict) emit(decisionEvent(verdict));
      },
    };
  }
}

/** The default budget with single values replaced. Rounds and depth exist so that a page can show them; only 1 is built. */
function budgetOf(given: Partial<EnsembleBudget> = {}): EnsembleBudget {
  const limit = { ...DEFAULT_ENSEMBLE_BUDGET };
  for (const key of Object.keys(limit) as (keyof EnsembleBudget)[]) {
    const value = given[key] ?? limit[key];
    if (!Number.isInteger(value) || value < 0) throw new RangeError(`ensemble budget: ${key} must be a whole number of at least 0`);
    if ((key === "maxRounds" || key === "maxDepth") && value !== 1) throw new RangeError(`ensemble budget: ${key} can only be 1 in this version`);
    limit[key] = value;
  }
  return limit;
}
