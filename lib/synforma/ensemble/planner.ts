import { decidePlan, NO_PLAN_DECISIONS, type PlanDecisions } from "../decisions/planning";
import { JUDGMENT_PROBABILITY, type Decider } from "../decisions/types";
import { annotateNode, createGraph, nodeId } from "../graph/work-graph";
import type { PlannerTask } from "../models/jobs";
import { REMOTE_DEADLINE_MS } from "../planner/deadlines";
import { HeuristicPlanner } from "../planner/heuristic";
import type { PlannerRequest } from "../planner/protocol";
import type { AssistanceContent, ComposeAssistanceInput, DiagnoseInput, DiagnoseOutput, InferWorkflowInput, ParseObjectiveInput, Planner, PlannerWait } from "../planner/types";
import type { ParsedObjective, PlannerCallRecord, PlannerKind, Workflow } from "../types";
import { capModes, endOf, follow, setModes, withHints, type Hints } from "./apply";
import { budgetWith, callRoll, jobDeadline, modelMembers, type ModelMember, type Roll, type Usage } from "./budget";
import { decideMapping, givenUp, sortRulings } from "./decide";
import { gather } from "./gather";
import { readObjective, rulesFlag } from "./objective";
import { Positions } from "./positions";
import { decisionAnswers, isProbability, modelAnswers, namesAnswers, optionsAnswers, placementsIn, rulesAnswers, type Answers } from "./readers";
import { callRecord, heard, MappingReader, objectiveReader, type HeardModel, type Reader } from "./replies";
import { composeReport, flagItems, modelEntries, type JobEntry, type JobResult } from "./report";
import type { EnsembleBudget, EnsembleJob, EnsembleOptions, EnsembleReport } from "./types";

/** The request as it goes over the wire. Each member gets its own copy, so none can write into another's. */
const wireCopy = (request: PlannerRequest): PlannerRequest => JSON.parse(JSON.stringify(request)) as PlannerRequest;

/** JSON with sorted keys: two parses with the same values have the same text, also after one was stored and read again. */
const valuesOf = (value: unknown): string =>
  JSON.stringify(value, (_key, v: unknown) => (v && typeof v === "object" && !Array.isArray(v) ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => (a < b ? -1 : 1))) : v));

/** What `decidePlan` asked that got no answer, and whether anything did. */
function answeredIn(decisions: PlanDecisions, fieldIds: Set<string>): { some: boolean; all: boolean } {
  const answers = decisions.mappings.length + new Set(decisions.judgment.map((j) => j.requirementId).filter((id) => fieldIds.has(id))).size;
  return { some: answers > 0, all: answers >= decisions.asked };
}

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
  /** What the objective job returned, as text, and the same without anything of a model in it. */
  private reading: { returned: string; neutral: ParsedObjective } | undefined;
  /** Settles when the job before has returned. */
  private turn: Promise<unknown> = Promise.resolve();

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

  /** One job at a time, so that two started together cannot both spend what is left of the budget. */
  private inTurn<T>(job: () => Promise<T>): Promise<T> {
    const result = this.turn.then(job);
    this.turn = result.catch(() => undefined);
    return result;
  }

  /** A fault in the display of the wait, thrown or rejected, does not cost the plan. */
  private announce(wait: PlannerWait | null): void {
    new Promise<unknown>((done) => done(this.onWait?.(wait))).catch(() => undefined);
  }

  /**
   * The parse as the models of the mapping job see it. What this planner's own objective job returned has words, flags
   * and constraints of models in it, and no member's answer may reach another member.
   */
  private neutral(parsed: ParsedObjective): ParsedObjective {
    return this.reading && this.reading.returned === valuesOf(parsed) ? this.reading.neutral : parsed;
  }

  /** Asks the models the budget allows, all at once, and accounts for their calls. */
  private async askModels<T>(request: PlannerRequest & { task: EnsembleJob }, reader: Reader<T>, deadlineMs: number): Promise<{ roll: Roll; answers: HeardModel<T>[]; waitedMs: number }> {
    const { task } = request;
    const roll = this.roll(task);
    this.did.set(task, roll.asked.length ? "ensemble" : "heuristic");
    if (!roll.asked.length) return { roll, answers: [], waitedMs: 0 };
    this.used.calls += roll.asked.length;
    const since = this.now();
    this.announce({ kind: "ensemble", task, since, deadlineMs });
    const { results, waitedMs } = await gather(
      roll.asked.map((member) => (signal: AbortSignal): Promise<unknown> => this.options.call({ ...member }, wireCopy(request), signal)),
      deadlineMs,
      this.now,
    );
    this.announce(null);
    // Read only now: the time one reply takes to read is not time another member took to answer.
    const answers = results.map((settled, i) => heard(roll.asked[i], settled, request, reader));
    for (const a of answers) {
      this.used.tokens += a.tokens;
      this.calls.push(callRecord(task, since, a));
    }
    return { roll, answers, waitedMs };
  }

  /** What the decision model says about a copy of the input, or why it says nothing. It is a member too, so it sees no model's answer either. */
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
    if (settled.state === "threw") return nothing({ status: "failed", reason: "call failed", latencyMs }, waitedMs);
    if (!settled.value.asked) return nothing({ status: "not_asked" }, waitedMs);
    const answered = answeredIn(settled.value, new Set(input.parsed.requirements.filter((r) => r.kind === "field").map((r) => r.id)));
    if (!answered.some) return nothing({ status: "failed", reason: "call failed", latencyMs }, waitedMs);
    const entry: JobEntry = { status: "answered", ...(!answered.all && { reason: "some questions got no answer" }), latencyMs };
    return { decisions: settled.value, entries: new Map([["decision", entry]]), waitedMs };
  }

  parseObjective(input: ParseObjectiveInput): Promise<ParsedObjective> {
    return this.inTurn(() => this.readTheObjective(input));
  }

  inferWorkflow(input: InferWorkflowInput): Promise<Workflow> {
    return this.inTurn(() => this.mapTheFields(input));
  }

  private async readTheObjective(input: ParseObjectiveInput): Promise<ParsedObjective> {
    this.objective = { ...input };
    const base = await this.rules.parseObjective(input);
    const { roll, answers, waitedMs } = await this.askModels({ task: "parseObjective", ...input }, objectiveReader(base), jobDeadline(this.callDeadlineMs, this.limit, this.used));
    this.used.waitedMs += waitedMs;

    const readings = answers.flatMap((a) => (a.answer ? [{ member: a.member.id, parsed: a.answer }] : []));
    const { parsed, neutral, items } = readObjective(base, readings, input.objectiveText);
    this.reading = { returned: valuesOf(parsed), neutral: structuredClone(neutral) };

    const members = new Map<string, JobEntry>([["rules", { status: "answered" }], ...modelEntries(roll, answers)]);
    const judgment = parsed.requirements.filter((r) => r.judgment).map((r) => r.id);
    this.jobs.parseObjective = { members, items, disputes: [], rulings: { applied: [], ignored: [], unmet: [] }, judgment, onCommit: [] };
    // A mapping table made for another objective is about other requirements, though their ids may be the same.
    delete this.jobs.mapFields;
    this.did.delete("mapFields");
    this.did.set("parseObjective", valuesOf(parsed) === valuesOf(base) ? "heuristic" : "ensemble");
    return parsed;
  }

  private async mapTheFields(input: InferWorkflowInput): Promise<Workflow> {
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
    const neutral = this.neutral(input.parsed);
    const deadlineMs = jobDeadline(this.callDeadlineMs, this.limit, this.used);
    const [models, decision] = await Promise.all([this.askModels({ task: "mapFields", parsed: neutral, states: offered }, MappingReader, deadlineMs), this.askDecider({ ...input, parsed: neutral }, deadlineMs)]);
    this.used.waitedMs += Math.max(models.waitedMs, decision.waitedMs);

    // The plan of reference: the rules' own from the input as it is, on a graph of its own.
    const dryRun = (parsed: ParsedObjective) => this.rules.inferWorkflow({ ...input, parsed, graph: createGraph("planner-dry-run") });
    const positions = new Positions(states);
    const reference = await dryRun(input.parsed);

    // Normalise. The decision model's flags count from here on: they can only make a requirement more careful.
    const flags = new Map(decision.decisions.judgment.filter((j) => isProbability(j.probability) && j.probability >= JUDGMENT_PROBABILITY).map((j) => [j.requirementId, j.probability]));
    const requirements = input.parsed.requirements.map((r) => ({ ...r, judgment: r.judgment || flags.has(r.id) }));
    const fields = requirements.filter((r) => r.kind === "field");
    const placed = placementsIn(reference, fields, positions);
    const said: Answers[] = [
      rulesAnswers(fields, placed),
      namesAnswers(fields, positions),
      optionsAnswers(fields, positions),
      ...models.answers.map((a) => modelAnswers(a.member.id, a.answer?.mappings ?? [], fields, states, positions)),
      decisionAnswers(decision.decisions, states, positions),
    ];

    // Decide, one requirement at a time.
    const endsOn = endOf(reference);
    const decided = fields.map((r) => decideMapping(r, said.flatMap((answers) => answers.get(r.id) ?? []), { inForce: placed.get(r.id)?.position, endsOn }, rulings, positions));

    // Apply. The rules plan again for each position that is not theirs, and keep what breaks no rule.
    const personal = new Set(decided.filter((d) => d.personal).map((d) => d.item.subject));
    const careful = requirements.map((r) => ({ ...r, judgment: r.judgment || personal.has(r.id) }));
    const planned = (hints: Hints): ParsedObjective => ({ ...input.parsed, requirements: withHints(careful, hints, positions) });
    const tryOut = async (hints: Hints) => {
      const plan = await dryRun(planned(hints));
      capModes(plan.steps, reference.steps);
      return plan;
    };
    const result = await follow(decided.flatMap((d) => d.wanted ?? []), careful.filter((r) => r.kind === "field"), reference, positions, tryOut);
    const wf = await this.rules.inferWorkflow({ ...input, parsed: planned(result.hints) });
    capModes(wf.steps, reference.steps);
    const modeItems = setModes(wf.steps, reference.steps, models.answers.map((a) => ({ member: a.member.id, stepModes: a.answer?.stepModes ?? [] })), states);
    // The graph was written while the workflow was built; it must show what holds now.
    for (const step of wf.steps) annotateNode(input.graph, nodeId("step", wf.id, step.id), { description: step.modeRationale, data: { mode: step.mode, judgment: step.judgment } });
    const judgment = careful.filter((r) => r.judgment).map((r) => r.id);
    for (const id of judgment) annotateNode(input.graph, nodeId("requirement", id), { data: { judgment: true } });

    // Report.
    const decisions = decided.map((d) => (result.givenUp.has(d.item.subject) ? givenUp(d, result.givenUp.get(d.item.subject)!) : d));
    const mappingItems = decisions.map((d) => d.item);
    const final = placementsIn(wf, fields, positions);
    const readers = ["rules", "rules:names", "rules:options"].map((id) => [id, { status: "answered" }] as [string, JobEntry]);
    this.jobs.mapFields = {
      members: new Map([...readers, ...modelEntries(models.roll, models.answers), ...decision.entries]),
      items: [...flagItems(flags, input.parsed), ...mappingItems, ...modeItems],
      disputes: decisions.flatMap((d) => (d.item.outcome === "disputed" && d.dispute ? [d.dispute] : [])),
      rulings: sortRulings(rulings, decisions),
      judgment: [...new Set(judgment)],
      onCommit: judgment.filter((id) => final.get(id)?.step.commit),
    };
    const byRules = new Set(neutral.requirements.filter(rulesFlag).map((r) => r.id));
    const changed = JSON.stringify(wf.steps) !== JSON.stringify(reference.steps) || mappingItems.some((x) => x.outcome === "disputed" || x.outcome === "ruled") || judgment.some((id) => !byRules.has(id));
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
