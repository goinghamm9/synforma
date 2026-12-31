import { decidePlan, type PlanDecisions } from "../decisions/planning";
import { JUDGMENT_PROBABILITY, type Decider } from "../decisions/types";
import { annotateNode, createGraph, nodeId } from "../graph/work-graph";
import type { PlannerTask } from "../models/jobs";
import { HeuristicPlanner, needsJudgment } from "../planner/heuristic";
import { FieldMappingSchema, ParsedObjectiveSchema, plannerKindOf, type PlannerJobs, type PlannerRequest } from "../planner/protocol";
import type { AssistanceContent, ComposeAssistanceInput, DiagnoseInput, DiagnoseOutput, InferWorkflowInput, ParseObjectiveInput, Planner, PlannerWait } from "../planner/types";
import type { ParsedObjective, PlannerCallRecord, PlannerKind, Workflow } from "../types";
import type { ZodType } from "zod";
import { resolveBudget, resolveDeadline } from "./budget";
import { gather, readReply, tokensOf, type ModelReply } from "./guests";
import { flag, judgmentItem } from "./items";
import { settleHints, settleModes, tabulate, type Table } from "./mapping";
import { mergeObjective, plausibleReading } from "./objective";
import { Positions } from "./positions";
import { isProbability, type Sources } from "./readers";
import { ADMISSION, firstRow } from "./tables";
import type { EnsembleBudget, EnsembleItem, EnsembleJob, EnsembleOptions, EnsembleReport, ItemAnswer, MemberCall, MemberReport, Ruling } from "./types";

/**
 * EnsemblePlanner: several readers side by side for the two jobs that decide what a run does. Each answers alone and
 * once. Where they agree the answer is used; where they do not, nothing is chosen, the dispute is reported and the
 * rules' own plan stands. This class asks the members and keeps the books; what an answer is worth is in ./tables.ts.
 */

interface ModelMember {
  report: MemberReport;
  /** As the injected call gets it. */
  as: { id: string; provider: string; model?: string };
}

/** Requirement flags the decision model gave with enough certainty: id → probability. */
type Flags = Map<string, number>;

type MappingTable = Pick<Table, "items" | "disputes" | "rulingsIgnored"> & { rulingsApplied: string[] };
const NO_TABLE: MappingTable = { items: [], disputes: [], rulingsApplied: [], rulingsIgnored: [] };

export class EnsemblePlanner implements Planner {
  readonly kind = "ensemble" as const;
  onWait?: (wait: PlannerWait | null) => void;

  private readonly heuristic = new HeuristicPlanner();
  private readonly limit: EnsembleBudget;
  private readonly callDeadlineMs: number;
  private readonly now: () => number;
  private readonly call: MemberCall;
  private readonly jobs?: PlannerJobs;
  private readonly decider: Decider | null;
  private readonly rulings: Ruling[];

  private readonly models: ModelMember[];
  private readonly rules: MemberReport[] = (["rules", "rules:names", "rules:options"] as const).map((id) => ({ id, kind: "rules", jobs: {} }));
  private readonly decision: MemberReport = { id: "decision", kind: "decision", jobs: {} };

  private used = { calls: 0, tokens: 0, waitedMs: 0 };
  private calls: PlannerCallRecord[] = [];
  private objectiveItems: EnsembleItem[] = [];
  private flags: Flags = new Map();
  /** What the objective job was about; the decision model's questions quote it. */
  private about: { objective?: string; appName?: string } = {};
  private table: MappingTable = NO_TABLE;
  private readonly did = new Map<PlannerTask, PlannerKind>();

  constructor(options: EnsembleOptions) {
    this.limit = resolveBudget(options.budget);
    this.callDeadlineMs = resolveDeadline(options.callDeadlineMs);
    this.now = options.now ?? Date.now;
    this.call = options.call;
    this.jobs = options.jobs && structuredClone(options.jobs);
    this.decider = options.decider ?? null;
    this.rulings = structuredClone(options.rulings ?? []);
    const byId = new Map<string, ModelMember>();
    for (const { configured, provider, model } of options.models) {
      if (!configured || plannerKindOf(provider) === "heuristic") continue;
      const as = { id: `model:${provider}${model ? `/${model}` : ""}`, provider, ...(model ? { model } : {}) };
      if (!byId.has(as.id)) byId.set(as.id, { report: { ...as, kind: "model", jobs: {} }, as });
    }
    this.models = [...byId.values()];
  }

  // ── Asking ──

  /** Why this member would not be asked for the job now, or undefined when it would be. `calls` counts the ones made before it. */
  private refusal(job: EnsembleJob, kind: MemberReport["kind"], place: number, calls: number) {
    return firstRow(ADMISSION, {
      kind,
      place,
      calls,
      jobLeftToRules: this.jobs?.[job]?.configured === false,
      maxMembers: this.limit.maxMembers,
      maxCalls: this.limit.maxCalls,
      tokens: this.used.tokens,
      maxTokens: this.limit.maxTokens,
      leftMs: this.limit.maxWallClockMs - this.used.waitedMs,
    });
  }

  /** The models to ask, in member order. Decided for all before the first call goes out. */
  private admit(job: EnsembleJob) {
    let calls = this.used.calls;
    return this.models.map((member, place) => {
      const refusal = this.refusal(job, "model", place, calls);
      if (!refusal) calls += 1;
      return { member, refusal };
    });
  }

  /**
   * Asks every model the budget allows one job, and the decision model beside them when `decide` is given. All of them
   * share one deadline, and the wait counts once.
   */
  private async ask<T>(request: PlannerRequest & { task: EnsembleJob }, schema: ZodType<T>, fits: (value: T) => boolean, decide?: (signal: AbortSignal) => Promise<PlanDecisions>) {
    const job = request.task;
    const asked: ModelMember[] = [];
    for (const { member, refusal } of this.admit(job)) {
      if (refusal) member.report.jobs[job] = { ...refusal };
      else asked.push(member);
    }
    this.used.calls += asked.length;
    const deadlineMs = Math.min(this.callDeadlineMs, this.limit.maxWallClockMs - this.used.waitedMs);
    const noDecision = decide && this.refusal(job, "decision", 0, 0);
    if (noDecision) this.decision.jobs[job] = { ...noDecision };

    const since = this.now();
    if (asked.length) this.onWait?.({ kind: this.kind, task: job, since, deadlineMs });
    const deciding = decide && !noDecision ? this.askDecision(decide, since, deadlineMs) : null;
    const settled = await gather<ModelReply<T>>(
      // A copy of the request for each: what one of them does to it reaches neither the others nor the program.
      asked.map(({ as }) => ({ start: (signal) => this.call({ ...as }, structuredClone(request), signal), read: readReply(request, schema, fits) })),
      since,
      deadlineMs,
      this.now,
    );
    if (asked.length) this.onWait?.(null);
    const decision = await deciding;
    this.used.waitedMs += Math.max(0, decision?.latencyMs ?? 0, ...settled.map((s) => s.latencyMs));

    // In member order, so that the order of arrival leaves no trace.
    const answers: { member: string; value: T }[] = [];
    settled.forEach((s, i) => {
      const { report, as } = asked[i];
      const reply = "value" in s ? s.value : { answer: s, meta: undefined, tokens: tokensOf(request, undefined) };
      const reason = "reason" in reply.answer ? reply.answer.reason : undefined;
      if ("value" in reply.answer) answers.push({ member: as.id, value: reply.answer.value });
      const latencyMs = reply.meta?.latencyMs ?? s.latencyMs;
      this.used.tokens += reply.tokens;
      report.jobs[job] = { status: reason === undefined ? "answered" : "failed", ...(reason === undefined ? {} : { reason }), latencyMs, tokens: reply.tokens };
      this.calls.push({
        at: since,
        task: job,
        provider: reply.meta?.provider ?? as.provider,
        model: reply.meta?.model ?? as.model,
        modelReported: reply.meta?.modelReported,
        latencyMs,
        inputTokens: reply.meta?.usage?.inputTokens,
        outputTokens: reply.meta?.usage?.outputTokens,
        attempts: reply.meta?.attempts,
        fallbackReason: reason,
      });
    });
    return { answers, decision: decision?.value ?? null };
  }

  private async askDecision(decide: (signal: AbortSignal) => Promise<PlanDecisions>, since: number, deadlineMs: number): Promise<{ value: PlanDecisions | null; latencyMs: number }> {
    const [heard] = await gather<PlanDecisions>([{ start: decide, read: (value) => ({ value: value as PlanDecisions }) }], since, deadlineMs, this.now);
    const value = "value" in heard ? heard.value : null;
    const silent = value && value.unavailable !== null && !value.mappings.length && !value.judgment.length;
    this.decision.jobs.mapFields = !value
      ? { status: "failed", reason: "reason" in heard ? heard.reason : "call failed", latencyMs: heard.latencyMs }
      : silent
        ? { status: "failed", reason: "call failed", latencyMs: heard.latencyMs }
        : value.asked === 0
          ? { status: "not_asked" }
          : { status: "answered", latencyMs: heard.latencyMs };
    return { value, latencyMs: heard.latencyMs };
  }

  // ── The jobs ──

  async parseObjective(input: ParseObjectiveInput): Promise<ParsedObjective> {
    const base = await this.heuristic.parseObjective(input);
    this.rules[0].jobs.parseObjective = { status: "answered" };
    const { answers } = await this.ask({ task: "parseObjective", ...input }, ParsedObjectiveSchema, plausibleReading);
    const { parsed, items } = mergeObjective(base, answers.map((a) => ({ member: a.member, parsed: a.value })), input.objectiveText);
    this.objectiveItems = items;
    this.about = { objective: input.objectiveText, appName: input.appName };
    // A table of another objective's requirements would be about nothing.
    this.flags = new Map();
    this.table = NO_TABLE;
    this.did.set("parseObjective", JSON.stringify(parsed) === JSON.stringify(base) ? "heuristic" : this.kind);
    return parsed;
  }

  async inferWorkflow(input: InferWorkflowInput): Promise<Workflow> {
    const dryRun = (parsed: ParsedObjective) => this.heuristic.inferWorkflow({ ...input, parsed, graph: createGraph("planner-dry-run") });
    const rules = await dryRun(input.parsed);
    for (const member of this.rules) member.jobs.mapFields = { status: "answered" };

    const { answers, decision } = await this.ask(mappingRequest(input), FieldMappingSchema, () => true, this.decider ? (signal) => decideOn(this.decider!, input, this.about, signal) : undefined);
    this.flags = new Map((decision?.judgment ?? []).filter((j) => isProbability(j.probability) && j.probability >= JUDGMENT_PROBABILITY).map((j) => [j.requirementId, j.probability]));
    this.addMissingJudgmentItems(input.parsed);

    const flagged = withJudgment(input.parsed, this.flags);
    const sources: Sources = { states: input.states, positions: new Positions(input.states), rules, models: answers.map((a) => ({ member: a.member, mapping: a.value })), decision };
    const table = tabulate(flagged, sources, this.rulings);
    const parsed = await settleHints(withJudgment(flagged, table.toPerson), table, sources, dryRun);

    // Only the last plan is written to the caller's graph.
    const wf = await this.heuristic.inferWorkflow({ ...input, parsed });
    const modes = settleModes(wf, sources);
    for (const step of wf.steps) annotateNode(input.graph, nodeId("step", wf.id, step.id), { description: step.modeRationale, data: { mode: step.mode, judgment: step.judgment } });

    const ruled = table.items.filter((i) => i.outcome === "ruled");
    this.table = {
      items: [...table.items, ...modes],
      disputes: table.disputes,
      rulingsApplied: ruled.filter((i) => i.applied !== undefined || table.toPerson.has(i.subject)).map((i) => i.id),
      rulingsIgnored: table.rulingsIgnored,
    };
    const changed = JSON.stringify(wf.steps) !== JSON.stringify(rules.steps) || table.disputes.length > 0 || ruled.length > 0;
    this.did.set("mapFields", changed ? this.kind : "heuristic");
    return wf;
  }

  /** The program can bring an objective this planner did not read; a flag the decision model gives it still needs an item. */
  private addMissingJudgmentItems(parsed: ParsedObjective) {
    this.objectiveItems = this.objectiveItems.filter((i) => i.job === "parseObjective");
    for (const r of parsed.requirements) {
      if (!this.flags.has(r.id) || this.objectiveItems.some((i) => i.kind === "judgment" && i.subject === r.id)) continue;
      const byRules = r.judgment || needsJudgment(`${r.text} ${r.expectation?.fieldHint ?? ""}`);
      this.objectiveItems.push(judgmentItem(r.id, byRules ? [flag("rules")] : [], "mapFields"));
    }
  }

  diagnose(input: DiagnoseInput): Promise<DiagnoseOutput> {
    return this.heuristic.diagnose(input);
  }

  composeAssistance(input: ComposeAssistanceInput): Promise<AssistanceContent> {
    return this.heuristic.composeAssistance(input);
  }

  // ── The books ──

  kindFor(task: PlannerTask): PlannerKind {
    if (task !== "parseObjective" && task !== "mapFields") return "heuristic";
    return this.did.get(task) ?? (this.admit(task).some((a) => !a.refusal) ? this.kind : "heuristic");
  }

  takeCalls(): PlannerCallRecord[] {
    const taken = this.calls;
    this.calls = [];
    return taken;
  }

  /** The report of the jobs done so far, as a copy. */
  takeEnsemble(): EnsembleReport {
    const items = this.objectiveItems.map((item) => {
      const probability = item.kind === "judgment" ? this.flags.get(item.subject) : undefined;
      return probability === undefined ? item : judgmentItem(item.subject, [...item.answers, flag("decision", probability)] satisfies ItemAnswer[], item.job);
    });
    return structuredClone({
      members: [...this.rules, ...this.models.map((m) => m.report), ...(this.decider ? [this.decision] : [])],
      ...this.table,
      items: [...items, ...this.table.items],
      budget: { limit: this.limit, ...this.used },
    });
  }
}

/** Built as RemotePlanner builds it. */
function mappingRequest(input: InferWorkflowInput): PlannerRequest & { task: "mapFields" } {
  const states = input.states
    .filter((s) => s.page.fields.length)
    .map((s) => ({
      id: s.id,
      label: s.label,
      route: s.route,
      fields: s.page.fields.map((f) => ({ key: f.key, name: f.name, role: f.role, options: f.options, region: f.region, required: f.required })),
    }));
  return { task: "mapFields", parsed: input.parsed, states };
}

function withJudgment(parsed: ParsedObjective, ids: { has(id: string): boolean }): ParsedObjective {
  return { ...parsed, requirements: parsed.requirements.map((r) => (ids.has(r.id) && !r.judgment ? { ...r, judgment: true } : r)) };
}

/** decidePlan on a copy of the input. It asks one question after the other, so once the job has given up on it, the rest are not asked. */
async function decideOn(decider: Decider, input: InferWorkflowInput, about: { objective?: string; appName?: string }, signal: AbortSignal): Promise<PlanDecisions> {
  const { parsed, states } = structuredClone({ parsed: input.parsed, states: input.states });
  const patient = {
    name: decider.name,
    get lastError() {
      return decider.lastError;
    },
    chooseMapping: async (q: Parameters<Decider["chooseMapping"]>[0]) => (signal.aborted ? null : decider.chooseMapping(q)),
    assessJudgment: async (q: Parameters<Decider["assessJudgment"]>[0]) => (signal.aborted ? null : decider.assessJudgment(q)),
  } as Decider;
  return (await decidePlan(patient, parsed, states, about)).decisions;
}
