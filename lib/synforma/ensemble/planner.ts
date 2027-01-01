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
import { alsoChanged, isAPersons, look } from "./changes";
import { decideMapping, givenUp, sortRulings, type MappingDecision } from "./decide";
import { gather, type Settled } from "./gather";
import { leanFor } from "./lean";
import { readObjective, wordedAsJudgment } from "./objective";
import { Positions } from "./positions";
import { decisionAnswers, isProbability, modelAnswers, namesAnswers, optionsAnswers, rulesAnswers, type Answers } from "./readers";
import { callRecord, heard, MappingReader, objectiveReader, type HeardModel, type Reader } from "./replies";
import { composeReport, flagItems, itemsStillTrue, modelEntries, originOf, valuesOf, type JobEntry, type JobResult } from "./report";
import type { EnsembleBudget, EnsembleItem, EnsembleJob, EnsembleOptions, EnsembleReport } from "./types";

/** The request as it goes over the wire. Each member gets its own copy, so none can write into another's. */
const wireCopy = (request: PlannerRequest): PlannerRequest => JSON.parse(JSON.stringify(request)) as PlannerRequest;

/** Whether what `decidePlan` asked got any answer, and whether all of it did. What is no probability is no answer: nothing is made of it. */
function answeredIn(decisions: PlanDecisions, fieldIds: Set<string>): { some: boolean; all: boolean } {
  const mappings = decisions.mappings.filter((m) => isProbability(m.probability));
  const judgment = decisions.judgment.filter((j) => isProbability(j.probability) && fieldIds.has(j.requirementId));
  const answers = mappings.length + new Set(judgment.map((j) => j.requirementId)).size;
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

/** A reading of an objective that this planner handed out, and what it knows about it. */
interface HandedOut {
  input: ParseObjectiveInput;
  parsed: ParsedObjective;
  /** The same without anything of a model in it but the list itself: what the members of the mapping job are told. */
  neutral: ParsedObjective;
  job: JobResult;
  kind: PlannerKind;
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
  /** By their values, the newest last: a caller can read several objectives and then map any of them. */
  private readonly readings = new Map<string, HandedOut>();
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
   * Asks the models the budget allows, all at once, and accounts for their calls. The replies are read only when the
   * caller asks for them, which it does when nobody is waited for any more: the time one takes to read is not time
   * another member took to answer.
   */
  private async askModels<T>(request: PlannerRequest & { task: EnsembleJob }, reader: Reader<T>, deadlineMs: number): Promise<{ roll: Roll; read: () => HeardModel<T>[]; waitedMs: number }> {
    const { task } = request;
    const roll = this.roll(task);
    // Until it has run. After that the word is about the job that the report is about.
    if (!this.did.has(task)) this.did.set(task, roll.asked.length ? "ensemble" : "heuristic");
    if (!roll.asked.length) return { roll, read: () => [], waitedMs: 0 };
    this.used.calls += roll.asked.length;
    const since = this.now();
    this.announce({ kind: "ensemble", task, since, deadlineMs });
    const { results, waitedMs } = await gather(
      roll.asked.map((member) => (signal: AbortSignal): Promise<unknown> => this.options.call({ ...member }, wireCopy(request), signal)),
      deadlineMs,
      this.now,
    );
    this.announce(null);
    const readOne = (settled: Settled<unknown>, i: number): HeardModel<T> => {
      const answer = heard(roll.asked[i], settled, request, reader);
      this.used.tokens += answer.tokens;
      this.calls.push(callRecord(task, since, answer));
      return answer;
    };
    return { roll, read: () => results.map(readOne), waitedMs };
  }

  /** What the decision model says about a copy of the input, or why it says nothing. It is a member too, so it sees no model's answer either. */
  private async askDecider(input: InferWorkflowInput, objective: ParseObjectiveInput | undefined, deadlineMs: number): Promise<{ decisions: PlanDecisions; entries: Map<string, JobEntry>; waitedMs: number }> {
    const { decider } = this.options;
    if (!decider) return { decisions: NO_PLAN_DECISIONS, entries: new Map(), waitedMs: 0 };
    const nothing = (entry: JobEntry, waitedMs: number) => ({ decisions: NO_PLAN_DECISIONS, entries: new Map([["decision", entry]]), waitedMs });
    if (this.used.waitedMs >= this.limit.maxWallClockMs) return nothing({ status: "dropped", reason: "budget: time" }, 0);
    const context = objective && { objective: objective.objectiveText, appName: objective.appName };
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
    const base = await this.rules.parseObjective(input);
    const { roll, read, waitedMs } = await this.askModels({ task: "parseObjective", ...input }, objectiveReader(base), jobDeadline(this.callDeadlineMs, this.limit, this.used));
    this.used.waitedMs += waitedMs;

    const answers = read();
    const readings = answers.flatMap((a) => (a.answer ? [{ member: a.member.id, parsed: a.answer }] : []));
    const { parsed, neutral, items } = readObjective(base, readings, input.objectiveText);

    const members = new Map<string, JobEntry>([["rules", { status: "answered" }], ...modelEntries(roll, answers)]);
    const judgment = parsed.requirements.filter((r) => r.judgment).map((r) => r.id);
    const job: JobResult = { members, items, disputes: [], rulings: { applied: [], ignored: [], unmet: [] }, judgment, onCommit: [] };
    const values = valuesOf(parsed);
    const kind = values === valuesOf(base) ? "heuristic" : "ensemble";
    this.readings.delete(values);
    this.readings.set(values, { input: { ...input }, ...structuredClone({ parsed, neutral }), job, kind });
    this.jobs.parseObjective = job;
    // A mapping table made for another objective is about other requirements, though their ids may be the same.
    delete this.jobs.mapFields;
    this.did.delete("mapFields");
    this.did.set("parseObjective", kind);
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
    // The report and the decision model's context are about the objective that is mapped now, not about the last one read.
    const own = this.readings.get(valuesOf(input.parsed));
    const from = own ?? originOf([...this.readings.values()], input.parsed);
    const objectiveJob = (): JobResult | undefined => {
      if (own) return own.job;
      if (from) return { ...from.job, items: itemsStillTrue(from.job.items, from.parsed, input.parsed) };
      // An objective nobody read here: what the members said about another is not about this one.
      return this.jobs.parseObjective && { ...this.jobs.parseObjective, items: [] };
    };
    // Only what this planner returned itself can be told apart into the rules' part and the models'.
    const neutral = own?.neutral ?? input.parsed;
    const deadlineMs = jobDeadline(this.callDeadlineMs, this.limit, this.used);
    const [models, decision] = await Promise.all([this.askModels({ task: "mapFields", parsed: neutral, states: offered }, MappingReader, deadlineMs), this.askDecider({ ...input, parsed: neutral }, from?.input, deadlineMs)]);
    this.used.waitedMs += Math.max(models.waitedMs, decision.waitedMs);
    const answers = models.read();

    // The plan of reference: the rules' own from the input as it is, on a graph of its own.
    const dryRun = (parsed: ParsedObjective) => this.rules.inferWorkflow({ ...input, parsed, graph: createGraph("planner-dry-run") });
    const positions = new Positions(states);
    const lean = leanFor(states);
    const reference = await dryRun({ ...input.parsed, requirements: lean(input.parsed.requirements) });

    // Normalise. The decision model's flags count from here on: they can only make a requirement more careful.
    const flags = new Map(decision.decisions.judgment.filter((j) => isProbability(j.probability) && j.probability >= JUDGMENT_PROBABILITY).map((j) => [j.requirementId, j.probability]));
    const requirements = input.parsed.requirements.map((r) => ({ ...r, judgment: r.judgment || flags.has(r.id) }));
    const fields = requirements.filter((r) => r.kind === "field");
    const rulesOwn = look(reference, requirements, positions);
    const said: Answers[] = [
      rulesAnswers(lean(fields), rulesOwn.placed),
      namesAnswers(fields, positions),
      optionsAnswers(fields, positions),
      ...answers.map((a) => modelAnswers(a.member.id, a.answer?.mappings ?? [], fields, states, positions)),
      decisionAnswers(decision.decisions, states, positions),
    ];

    // Decide, one requirement at a time.
    const endsOn = endOf(reference);
    const decided = fields.map((r) => decideMapping(r, said.flatMap((answers) => answers.get(r.id) ?? []), { inForce: rulesOwn.placed.get(r.id)?.position, endsOn }, rulings, positions));

    // Apply. The rules plan again for each position that is not theirs, and keep what breaks no rule. What a person took on
    // is a judgment requirement, and so is what a person ruled into a field that asks for one.
    const personal = new Set(decided.filter((d) => d.personal).map((d) => d.item.subject));
    const confirmed = new Map(decided.flatMap((d) => (d.item.outcome === "ruled" && d.item.applied && !d.wanted ? [[d.item.subject, d.item.applied] as const] : [])));
    const ruled = new Set(decided.filter((d) => d.wanted?.by === "ruling").map((d) => d.item.subject));
    const asksFor = (id: string, hints: Hints) => isAPersons(confirmed.get(id) ?? (ruled.has(id) ? hints.get(id) : undefined), positions);
    const careful = (hints: Hints) => requirements.map((r) => ({ ...r, judgment: r.judgment || personal.has(r.id) || asksFor(r.id, hints) }));
    const short = lean(requirements);
    const planned = (hints: Hints): ParsedObjective => {
      const judged = new Set(careful(hints).filter((r) => r.judgment).map((r) => r.id));
      return { ...input.parsed, requirements: withHints(short.map((r) => ({ ...r, judgment: judged.has(r.id) })), hints, positions) };
    };
    const tryOut = async (hints: Hints) => {
      const plan = await dryRun(planned(hints));
      capModes(plan.steps, reference.steps);
      return plan;
    };
    // The rules ask about a judgment requirement in more fields than they fill for another. So where a flag was added, what
    // it changes is told apart from what a move changes.
    const unmoved = careful(new Map());
    const flagged = new Set(unmoved.filter((r, i) => r.judgment && !input.parsed.requirements[i].judgment).map((r) => r.id));
    const start = flagged.size ? await tryOut(new Map()) : reference;
    const result = await follow(decided.flatMap((d) => d.wanted ?? []), unmoved, reference, positions, tryOut, [...confirmed.values()], start);
    const wf = await this.rules.inferWorkflow({ ...input, parsed: planned(result.hints) });
    capModes(wf.steps, reference.steps);
    const modeItems = setModes(wf.steps, reference.steps, answers.map((a) => ({ member: a.member.id, stepModes: a.answer?.stepModes ?? [] })), states);
    // The graph was written while the workflow was built; it must show what holds now.
    for (const step of wf.steps) annotateNode(input.graph, nodeId("step", wf.id, step.id), { description: step.modeRationale, data: { mode: step.mode, judgment: step.judgment } });
    const judgment = careful(result.hints).filter((r) => r.judgment).map((r) => r.id);
    for (const id of judgment) annotateNode(input.graph, nodeId("requirement", id), { data: { judgment: true } });

    // Report.
    const final = look(wf, withHints(requirements, result.hints, positions), positions);
    const atStart = look(start, unmoved, positions);
    const also = (id: string) => alsoChanged(id, rulesOwn, atStart, final, positions);
    /** What a move or a flag brings along, and what a person's ruling makes the person's own. */
    const withNotes = (d: MappingDecision): MappingDecision => {
      const id = d.item.subject;
      const notes = [...(result.hints.has(id) || flagged.has(id) ? also(id) : []), ...(asksFor(id, result.hints) ? ["the field asks for a judgment"] : [])];
      return notes.length ? { ...d, item: { ...d.item, note: [d.item.note ?? [], ...notes].flat().join("; ") } } : d;
    };
    /** A flag on a requirement that is none for a field: no mapping item says where it is asked about. */
    const withFields = (x: EnsembleItem): EnsembleItem => {
      const notes = flagged.has(x.subject) && !fields.some((r) => r.id === x.subject) ? also(x.subject) : [];
      return notes.length ? { ...x, note: [x.note ?? [], ...notes].flat().join("; ") } : x;
    };
    const decisions = decided.map((d) => withNotes(result.givenUp.has(d.item.subject) ? givenUp(d, result.givenUp.get(d.item.subject)!) : d));
    const mappingItems = decisions.map((d) => d.item);
    // By the words alone: who set a flag that is already in the parse cannot be told from the parse.
    const byRules = new Set(requirements.filter(wordedAsJudgment).map((r) => r.id));
    const readers = ["rules", "rules:names", "rules:options"].map((id) => [id, { status: "answered" }] as [string, JobEntry]);
    // Both at once: while the members were waited for, the report was about the job before.
    this.jobs.parseObjective = objectiveJob();
    if (from) this.did.set("parseObjective", from.kind);
    this.jobs.mapFields = {
      members: new Map([...readers, ...modelEntries(models.roll, answers), ...decision.entries]),
      items: [...flagItems(flags, input.parsed.requirements, byRules).map(withFields), ...mappingItems, ...modeItems],
      disputes: decisions.flatMap((d) => (d.item.outcome === "disputed" && d.dispute ? [d.dispute] : [])),
      rulings: sortRulings(rulings, decisions),
      judgment: [...new Set(judgment)],
      onCommit: judgment.filter((id) => final.deeds.some((d) => d.means === "value" && d.holder === id && d.step.commit)),
    };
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
