import { decidePlan, NO_PLAN_DECISIONS, type PlanDecisions } from "../decisions/planning";
import { JUDGMENT_PROBABILITY, type Decider } from "../decisions/types";
import { annotateNode, createGraph, nodeId } from "../graph/work-graph";
import type { PlannerTask } from "../models/jobs";
import { REMOTE_DEADLINE_MS } from "../planner/deadlines";
import { HeuristicPlanner } from "../planner/heuristic";
import { FieldMappingSchema, type PlannerRequest } from "../planner/protocol";
import type { AssistanceContent, ComposeAssistanceInput, DiagnoseInput, DiagnoseOutput, InferWorkflowInput, ParseObjectiveInput, Planner, PlannerWait } from "../planner/types";
import type { ParsedObjective, PlannerCallRecord, PlannerKind, Workflow } from "../types";
import type { ZodType } from "zod";
import { hintsToDrop, setModes, withHints, withoutHint, type Hints } from "./apply";
import { budgetWith, callRoll, jobDeadline, modelMembers, type ModelMember, type Roll, type Usage } from "./budget";
import { decideMapping, sortRulings } from "./decide";
import { gather } from "./gather";
import { readObjective } from "./objective";
import { Positions } from "./positions";
import { decisionAnswers, isProbability, modelAnswers, namesAnswers, optionsAnswers, placementsIn, rulesAnswers, type Answers } from "./readers";
import { callRecord, heard, ObjectiveAnswerSchema, readReply, type HeardModel } from "./replies";
import { composeReport, flagItems, modelEntries, type JobEntry, type JobResult } from "./report";
import type { EnsembleBudget, EnsembleJob, EnsembleOptions, EnsembleReport } from "./types";

/** The request as it goes over the wire. Each member gets its own copy, so none can write into another's. */
const wireCopy = (request: PlannerRequest): PlannerRequest => JSON.parse(JSON.stringify(request)) as PlannerRequest;

/** The decision model, silent once its time is up: an abandoned planning pass then asks it nothing more. */
function untilAborted(decider: Decider, signal: AbortSignal): Decider {
  const ask = <I, O>(method: (input: I) => Promise<O | null>) => async (input: I) => (signal.aborted ? null : method.call(decider, input));
  return {
    name: decider.name,
    get lastError() {
      return decider.lastError;
    },
    chooseField: ask(decider.chooseField),
    chooseControl: ask(decider.chooseControl),
    assessCommits: ask(decider.assessCommits),
    chooseMapping: ask(decider.chooseMapping),
    assessJudgment: ask(decider.assessJudgment),
  };
}

/** Wires the stages of ./index.ts together and holds what lasts from one job to the next. It decides nothing itself. */
export class EnsemblePlanner implements Planner {
  readonly kind = "ensemble" as const;
  onWait?: (wait: PlannerWait | null) => void;

  private readonly rules = new HeuristicPlanner();
  private readonly options: EnsembleOptions;
  private readonly models: ModelMember[];
  private readonly limit: EnsembleBudget;
  private readonly callDeadlineMs: number;
  private readonly now: () => number;

  private readonly used: Usage = { calls: 0, tokens: 0, waitedMs: 0 };
  private readonly jobs: Partial<Record<EnsembleJob, JobResult>> = {};
  private readonly did = new Map<PlannerTask, PlannerKind>();
  private calls: PlannerCallRecord[] = [];
  /** Context for the decision model's questions; the mapping job's input does not have it. */
  private objective: ParseObjectiveInput | undefined;

  constructor(options: EnsembleOptions) {
    const { models, jobs, rulings } = options;
    this.options = { ...options, ...structuredClone({ models, jobs, rulings: rulings ?? [] }) };
    this.limit = budgetWith(options.budget);
    this.models = modelMembers(models);
    this.callDeadlineMs = options.callDeadlineMs ?? REMOTE_DEADLINE_MS;
    if (!(this.callDeadlineMs >= 0)) throw new RangeError("callDeadlineMs must be a number, zero or more");
    this.now = options.now ?? Date.now;
  }

  kindFor(task: PlannerTask): PlannerKind {
    if (task !== "parseObjective" && task !== "mapFields") return "heuristic";
    return this.did.get(task) ?? (this.roll(task).asked.length ? "ensemble" : "heuristic");
  }

  takeCalls(): PlannerCallRecord[] {
    const taken = this.calls;
    this.calls = [];
    return taken;
  }

  /** The report of the jobs done so far, as a copy. */
  takeEnsemble(): EnsembleReport {
    return composeReport(this.models, Boolean(this.options.decider), this.jobs, this.limit, this.used);
  }

  private roll(job: EnsembleJob): Roll {
    return callRoll(this.models, this.limit, this.used, this.options.jobs?.[job]?.configured === false);
  }

  /** Asks the models the budget allows, all at once, and accounts for their calls. */
  private async askModels<T>(request: PlannerRequest & { task: EnsembleJob }, schema: ZodType<T>, deadlineMs: number): Promise<{ roll: Roll; answers: HeardModel<T>[]; waitedMs: number }> {
    const { task } = request;
    const roll = this.roll(task);
    this.did.set(task, roll.asked.length ? "ensemble" : "heuristic");
    if (!roll.asked.length) return { roll, answers: [], waitedMs: 0 };
    // Counted before anything waits, so that a job started meanwhile sees them.
    this.used.calls += roll.asked.length;
    const since = this.now();
    this.onWait?.({ kind: "ensemble", task, since, deadlineMs });
    const { results, waitedMs } = await gather(
      roll.asked.map((member) => async (signal: AbortSignal) => readReply(await this.options.call({ ...member }, wireCopy(request), signal), request, schema)),
      deadlineMs,
      this.now,
    );
    this.onWait?.(null);
    const answers = results.map((settled, i) => heard(roll.asked[i], settled, request));
    for (const a of answers) {
      this.used.tokens += a.tokens;
      this.calls.push(callRecord(task, since, a));
    }
    return { roll, answers, waitedMs };
  }

  /** What the decision model says about a copy of the input, or why it says nothing. */
  private async askDecider(input: InferWorkflowInput, deadlineMs: number): Promise<{ decisions: PlanDecisions; entries: Map<string, JobEntry>; waitedMs: number }> {
    const { decider } = this.options;
    if (!decider) return { decisions: NO_PLAN_DECISIONS, entries: new Map(), waitedMs: 0 };
    const nothing = (entry: JobEntry, waitedMs: number) => ({ decisions: NO_PLAN_DECISIONS, entries: new Map([["decision", entry]]), waitedMs });
    if (this.used.waitedMs >= this.limit.maxWallClockMs) return nothing({ status: "dropped", reason: "budget: time" }, 0);
    const context = this.objective && { objective: this.objective.objectiveText, appName: this.objective.appName };
    const ask = async (signal: AbortSignal) => {
      const { parsed, states } = structuredClone({ parsed: input.parsed, states: input.states });
      return (await decidePlan(untilAborted(decider, signal), parsed, states, context)).decisions;
    };
    const { results, waitedMs } = await gather([ask], deadlineMs, this.now);
    const [settled] = results;
    const latencyMs = settled.elapsedMs;
    if (settled.state === "late") return nothing({ status: "failed", reason: "no answer in time", latencyMs }, waitedMs);
    const silent = settled.state === "done" && settled.value.unavailable !== null && !settled.value.mappings.length && !settled.value.judgment.length;
    if (settled.state === "threw" || silent) return nothing({ status: "failed", reason: "call failed", latencyMs }, waitedMs);
    if (!settled.value.asked) return nothing({ status: "not_asked" }, waitedMs);
    return { decisions: settled.value, entries: new Map([["decision", { status: "answered", latencyMs }]]), waitedMs };
  }

  async parseObjective(input: ParseObjectiveInput): Promise<ParsedObjective> {
    this.objective = { ...input };
    const base = await this.rules.parseObjective(input);
    const { roll, answers, waitedMs } = await this.askModels({ task: "parseObjective", ...input }, ObjectiveAnswerSchema, jobDeadline(this.callDeadlineMs, this.limit, this.used));
    this.used.waitedMs += waitedMs;

    const readings = answers.flatMap((a) => (a.answer ? [{ member: a.member.id, parsed: a.answer }] : []));
    const { parsed, items } = readObjective(base, readings, input.objectiveText);

    const members = new Map<string, JobEntry>([["rules", { status: "answered" }], ...modelEntries(roll, answers)]);
    this.jobs.parseObjective = { members, items, disputes: [], rulings: { applied: [], ignored: [] } };
    // A mapping table made for another objective is about other requirements, though their ids may be the same.
    delete this.jobs.mapFields;
    this.did.delete("mapFields");
    this.did.set("parseObjective", JSON.stringify(parsed) === JSON.stringify(base) ? "heuristic" : "ensemble");
    return parsed;
  }

  async inferWorkflow(input: InferWorkflowInput): Promise<Workflow> {
    const { states } = input;
    const rulings = this.options.rulings ?? [];

    // Gather. The states as RemotePlanner sends them.
    const offered = states
      .filter((s) => s.page.fields.length)
      .map((s) => ({
        id: s.id,
        label: s.label,
        route: s.route,
        fields: s.page.fields.map((f) => ({ key: f.key, name: f.name, role: f.role, options: f.options, region: f.region, required: f.required })),
      }));
    const deadlineMs = jobDeadline(this.callDeadlineMs, this.limit, this.used);
    const [models, decision] = await Promise.all([
      this.askModels({ task: "mapFields", parsed: input.parsed, states: offered }, FieldMappingSchema, deadlineMs),
      this.askDecider(input, deadlineMs),
    ]);
    this.used.waitedMs += Math.max(models.waitedMs, decision.waitedMs);

    // The rules' own plan from the input as it is, on a graph of its own: what holds until something else is decided.
    const dryRun = (parsed: ParsedObjective) => this.rules.inferWorkflow({ ...input, parsed, graph: createGraph("planner-dry-run") });
    const positions = new Positions(states);
    const rulesPlan = await dryRun(input.parsed);

    // Normalise. The decision model's flags count from here on: they can only make a requirement more careful.
    const flags = new Map(decision.decisions.judgment.filter((j) => isProbability(j.probability) && j.probability >= JUDGMENT_PROBABILITY).map((j) => [j.requirementId, j.probability]));
    const requirements = input.parsed.requirements.map((r) => ({ ...r, judgment: r.judgment || flags.has(r.id) }));
    const fields = requirements.filter((r) => r.kind === "field");
    const placed = placementsIn(rulesPlan, fields, positions);
    const said: Answers[] = [
      rulesAnswers(fields, placed),
      namesAnswers(fields, positions),
      optionsAnswers(fields, positions),
      ...models.answers.map((a) => modelAnswers(a.member.id, a.answer?.mappings ?? [], fields, states, positions)),
      decisionAnswers(decision.decisions, states, positions),
    ];

    // Decide, one requirement at a time.
    const decisions = fields.map((r) => decideMapping(r, said.flatMap((answers) => answers.get(r.id) ?? []), placed.get(r.id)?.position, rulings, positions));

    // Apply. The rules plan again with the hints, until they and the guards agree about every one that is left.
    const personal = new Set(decisions.filter((d) => d.personal).map((d) => d.item.subject));
    const careful = requirements.map((r) => ({ ...r, judgment: r.judgment || personal.has(r.id) }));
    const hints: Hints = new Map(decisions.flatMap((d) => (d.hint ? [[d.item.subject, d.hint] as const] : [])));
    const planned = (): ParsedObjective => ({ ...input.parsed, requirements: withHints(careful, hints, positions) });
    const notes = new Map<string, string>();
    while (hints.size) {
      const plan = await dryRun(planned());
      const drop = hintsToDrop(careful.filter((r) => r.kind === "field"), hints, { plan: rulesPlan, placed }, { plan, placed: placementsIn(plan, fields, positions) }, positions);
      if (!drop.size) break;
      for (const [id, note] of drop) {
        hints.delete(id);
        notes.set(id, note);
      }
    }
    const wf = await this.rules.inferWorkflow({ ...input, parsed: planned() });
    const modeItems = setModes(wf.steps, rulesPlan.steps, models.answers.map((a) => ({ member: a.member.id, stepModes: a.answer?.stepModes ?? [] })), states);
    // The graph was written while the workflow was built; it must show the modes that hold now.
    for (const step of wf.steps) annotateNode(input.graph, nodeId("step", wf.id, step.id), { description: step.modeRationale, data: { mode: step.mode, judgment: step.judgment } });

    // Report.
    const mappingItems = decisions.map(({ item }) => (notes.has(item.subject) ? withoutHint(item, notes.get(item.subject)!) : item));
    const disputes = decisions.flatMap((d) => (d.dispute ? [d.dispute] : []));
    const readers = ["rules", "rules:names", "rules:options"].map((id) => [id, { status: "answered" }] as [string, JobEntry]);
    const members = new Map([...readers, ...modelEntries(models.roll, models.answers), ...decision.entries]);
    this.jobs.mapFields = { members, items: [...flagItems(flags, input.parsed), ...mappingItems, ...modeItems], disputes, rulings: sortRulings(rulings, decisions, notes) };
    const changed = JSON.stringify(wf.steps) !== JSON.stringify(rulesPlan.steps) || mappingItems.some((x) => x.outcome === "disputed" || x.outcome === "ruled");
    this.did.set("mapFields", changed ? "ensemble" : "heuristic");
    return wf;
  }

  /** The other two jobs are the rules' in this stage. */
  diagnose(input: DiagnoseInput): Promise<DiagnoseOutput> {
    return this.rules.diagnose(input);
  }

  composeAssistance(input: ComposeAssistanceInput): Promise<AssistanceContent> {
    return this.rules.composeAssistance(input);
  }
}
