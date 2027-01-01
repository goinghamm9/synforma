import { decidePlan, NO_PLAN_DECISIONS, type PlanDecisions } from "../decisions/planning";
import { JUDGMENT_PROBABILITY, type Decider } from "../decisions/types";
import { annotateNode, createGraph, nodeId } from "../graph/work-graph";
import type { PlannerTask } from "../models/jobs";
import { REMOTE_DEADLINE_MS } from "../planner/deadlines";
import { HeuristicPlanner } from "../planner/heuristic";
import { alsoChanged, capModes, endOf, isAPersons, look, withHints, type Hints } from "../planner/plan-guard";
import { Positions } from "../planner/positions";
import type { PlannerRequest } from "../planner/protocol";
import type { AssistanceContent, ComposeAssistanceInput, DiagnoseInput, DiagnoseOutput, InferWorkflowInput, ParseObjectiveInput, Planner, PlannerWait } from "../planner/types";
import type { ParsedObjective, PlannerCallRecord, PlannerKind, Workflow } from "../types";
import { follow, setModes } from "./apply";
import { budgetWith, callRoll, jobDeadline, modelMembers, type ModelMember, type Roll, type Usage } from "./budget";
import { decideMapping, givenUp, sortRulings, type MappingDecision } from "./decide";
import { decideDestination, plansOf, withLead, type Basis, type Way } from "./destination";
import { gather, type Settled } from "./gather";
import { leanFor } from "./lean";
import { names, readObjective, wordedAsJudgment, type Lead } from "./objective";
import { decisionAnswers, isProbability, modelAnswers, namesAnswers, optionsAnswers, rulesAnswers, type Answers, type FieldMapping } from "./readers";
import { callRecord, heard, MappingReader, objectiveReader, type HeardModel, type Reader } from "./replies";
import { composeReport, earlierItems, flagItems, itemsStillTrue, modelEntries, originOf, valuesOf, type JobEntry, type JobResult } from "./report";
import type { EnsembleBudget, EnsembleItem, EnsembleJob, EnsembleOptions, EnsembleReport, Ruling } from "./types";

/** The request as it goes over the wire. Each member gets its own copy, so none can write into another's. */
const wireCopy = (request: PlannerRequest): PlannerRequest => JSON.parse(JSON.stringify(request)) as PlannerRequest;

/** Whether what `decidePlan` asked got any answer, and whether all of it did. What is no probability is no answer: nothing is made of it. */
function answeredIn(decisions: PlanDecisions, fieldIds: Set<string>): { some: boolean; all: boolean } {
  const mappings = decisions.mappings.filter((m) => isProbability(m.probability));
  const judgment = decisions.judgment.filter((j) => isProbability(j.probability) && fieldIds.has(j.requirementId));
  const answers = mappings.length + new Set(judgment.map((j) => j.requirementId)).size;
  return { some: answers > 0, all: answers >= decisions.asked };
}

/** The decision model, silent once its time is up: an abandoned planning pass then asks it nothing more. `onAsk` is told of each call. */
function untilAborted(decider: Decider, signal: AbortSignal, onAsk: () => void): Decider {
  const ask = <I, O>(method: (input: I) => Promise<O | null>) => async (input: I) => {
    if (signal.aborted) return null;
    onAsk();
    return method.call(decider, input);
  };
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
  /** The same without anything of a model in it: what the members of the mapping job are told. */
  neutral: ParsedObjective;
  /** What models say the objective is about, where the rules say something else. */
  leads: Lead[];
  job: JobResult;
  kind: PlannerKind;
}

/** What this planner knows about the objective it maps. */
interface Background {
  /** The reading it was made from, unless nobody read it here. */
  from?: HandedOut;
  /** The parse is that reading as it was handed out. */
  isOwn: boolean;
  /** What the report says of the objective job. */
  job?: JobResult;
}

/** All that was said in a mapping job: what is needed to make its plan again with other rulings. */
interface Heard {
  /** The input, as text or as a copy, since its owner may change it. */
  requirements: ParsedObjective["requirements"];
  states: string;
  /** Of the whole parse. */
  values: string;
  background: Background;
  answers: HeardModel<FieldMapping>[];
  decisions: PlanDecisions;
  /** How the job went for each member. */
  members: Map<string, JobEntry>;
  /** Every requirement that a report of this job called a judgment: its caller writes these flags into the requirements. */
  reported: Set<string>;
}

const placesOf = (states: InferWorkflowInput["states"]): string => JSON.stringify(states.map((s) => [s.id, s.route]));
/** Why no model was asked to read an objective that has its list. */
export const READ_BEFORE = "the list of an unchanged objective is kept";
const OTHER_JOBS = ["diagnose", "composeAssistance"] as const;
const isOther = (task: string): task is (typeof OTHER_JOBS)[number] => (OTHER_JOBS as readonly string[]).includes(task);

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

  private readonly used: Usage = { calls: 0, tokens: 0, tokensBy: new Map(), waitedMs: 0, decisions: 0 };
  private readonly jobs: Partial<Record<EnsembleJob, JobResult>> = {};
  private readonly did = new Map<PlannerTask, PlannerKind>();
  private calls: PlannerCallRecord[] = [];
  /** The names that models without one in the status answered under. */
  private readonly names = new Map<string, string>();
  /** By their values, the newest last: a caller can read several objectives and then map any of them. */
  private readonly readings = new Map<string, HandedOut>();
  private rulings: Ruling[];
  /** Requirements that an earlier plan of the same objective called a judgment. */
  private kept: ReadonlySet<string> = new Set();
  private heard?: Heard;
  /** Settles when the job before has returned. */
  private turn: Promise<unknown> = Promise.resolve();

  constructor(options: EnsembleOptions) {
    const { models, jobs, rulings = [], delegate } = options;
    this.options = { ...options, ...structuredClone({ models, jobs }) };
    this.rulings = structuredClone(rulings);
    // Whoever shows this planner's waits is told of the delegate's too, unless somebody listens to it already.
    if (delegate && !delegate.onWait) delegate.onWait = (wait) => this.announce(wait);
    this.limit = budgetWith(options.budget);
    this.models = modelMembers(models);
    this.callDeadlineMs = options.callDeadlineMs ?? REMOTE_DEADLINE_MS;
    if (!(this.callDeadlineMs >= 0)) throw new RangeError("callDeadlineMs must be a number, zero or more");
    this.now = options.now ?? Date.now;
  }

  kindFor(task: PlannerTask): PlannerKind {
    const { delegate } = this.options;
    if (isOther(task)) return delegate?.kindFor?.(task) ?? delegate?.kind ?? "heuristic";
    return this.did.get(task) ?? (this.roll(task).asked.length ? "ensemble" : "heuristic");
  }

  takeCalls(): PlannerCallRecord[] {
    const taken = this.calls;
    this.calls = [];
    return [...taken, ...(this.options.delegate?.takeCalls?.() ?? []).filter((c) => isOther(c.task))];
  }

  /** The report of the jobs done so far, as a copy. */
  takeEnsemble(): EnsembleReport {
    return composeReport(this.models.map((m) => (this.names.has(m.id) ? { ...m, model: this.names.get(m.id) } : m)), Boolean(this.options.decider), this.jobs, this.limit, this.used);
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
      const { id } = answer.member;
      this.used.tokens += answer.tokens;
      this.used.tokensBy.set(id, (this.used.tokensBy.get(id) ?? 0) + answer.tokens);
      const record = callRecord(task, since, answer);
      this.calls.push(record);
      if (!answer.member.model && !answer.reason && record.modelReported) this.names.set(id, record.modelReported);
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
      return (await decidePlan(untilAborted(decider, signal, () => (this.used.decisions += 1)), parsed, states, context)).decisions;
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

  /**
   * The mapping job again, from the answers this planner already has, with these rulings in place of the earlier ones.
   * Nobody is asked and nothing is spent. Without such answers, or for another input, it is the job in full. `kept` are ids
   * of requirements that stay judgments, because an earlier plan of the same objective had them so; no member is told.
   */
  replan(input: InferWorkflowInput, rulings: Ruling[], kept: readonly string[] = []): Promise<Workflow> {
    const given = structuredClone(rulings);
    const flags = new Set(kept);
    return this.inTurn(() => {
      this.rulings = given;
      this.kept = flags;
      const { heard } = this;
      const requirements = heard && placesOf(input.states) === heard.states ? this.requirementsOf(heard, input.parsed) : undefined;
      return heard && requirements ? this.planFrom({ ...input, parsed: { ...input.parsed, requirements } }, heard) : this.mapTheFields(input);
    });
  }

  /** The requirements of that job, when these are the same: value for value, or with flags that only its own report put there. */
  private requirementsOf({ requirements, reported }: Heard, parsed: ParsedObjective): ParsedObjective["requirements"] | undefined {
    const unmarked = parsed.requirements.map((r, i) => (r.judgment && reported.has(r.id) ? { ...r, judgment: requirements[i]?.judgment } : r));
    return valuesOf(unmarked) === valuesOf(requirements) ? structuredClone(requirements) : undefined;
  }

  private async readTheObjective(input: ParseObjectiveInput): Promise<ParsedObjective> {
    const base = await this.rules.parseObjective(input);
    const { roll, read, waitedMs } = await this.askModels({ task: "parseObjective", ...input }, objectiveReader(base), jobDeadline(this.callDeadlineMs, this.limit, this.used));
    this.used.waitedMs += waitedMs;

    const answers = read();
    const readings = answers.flatMap((a) => (a.answer ? [{ member: a.member.id, parsed: a.answer }] : []));
    const { parsed, neutral, leads, proposals, items } = readObjective(base, readings, input.objectiveText);

    const members = new Map<string, JobEntry>([["rules", { status: "answered" }], ...modelEntries(roll, answers)]);
    const judgment = parsed.requirements.filter((r) => r.judgment).map((r) => r.id);
    const objective = { readBy: readings.map((r) => r.member), leads, proposals };
    const job: JobResult = { members, items, disputes: [], rulings: { applied: [], ignored: [], unmet: [] }, judgment, onCommit: [], objective };
    return this.handOut(input, parsed, neutral, leads, job, valuesOf(parsed) === valuesOf(base) && !proposals.length ? "heuristic" : "ensemble");
  }

  /**
   * Goes on from a list that stands already: the objective has not changed since readers read it, or a person accepted a
   * reading of it. No model is asked to read it again. `parsed` is what is planned from, `earlier` what the readers said of it then.
   */
  resume(input: ParseObjectiveInput, parsed: ParsedObjective, earlier?: { items: EnsembleItem[]; objective?: EnsembleReport["objective"] }): Promise<ParsedObjective> {
    const given = structuredClone({ parsed, earlier });
    return this.inTurn(async () => {
      const items = earlierItems(given.earlier?.items ?? [], given.parsed);
      // A flag that one of them set is the plan's from the start, as it was then.
      const flagged = new Set(items.flatMap((x) => (x.kind === "judgment" && x.applied !== undefined ? [x.subject] : [])));
      const neutral = { ...given.parsed, requirements: given.parsed.requirements.map((r) => ({ ...r, judgment: r.judgment || wordedAsJudgment(r) })) };
      const all = { ...neutral, requirements: neutral.requirements.map((r) => ({ ...r, judgment: r.judgment || flagged.has(r.id) })) };
      const members = new Map<string, JobEntry>([["rules", { status: "answered" }], ...this.models.map((m): [string, JobEntry] => [m.id, { status: "not_asked", reason: READ_BEFORE }])]);
      const { readBy = [], leads = [] } = given.earlier?.objective ?? {};
      const job: JobResult = { members, items, disputes: [], rulings: { applied: [], ignored: [], unmet: [] }, judgment: all.requirements.filter((r) => r.judgment).map((r) => r.id), onCommit: [], objective: { readBy, leads, proposals: [] } };
      return this.handOut(input, all, neutral, leads, job, items.some((x) => x.kind !== "reading" && x.answers.some((a) => a.member !== "rules")) ? "ensemble" : "heuristic");
    });
  }

  private handOut(input: ParseObjectiveInput, parsed: ParsedObjective, neutral: ParsedObjective, leads: Lead[], job: JobResult, kind: PlannerKind): ParsedObjective {
    const values = valuesOf(parsed);
    this.readings.delete(values);
    this.readings.set(values, { input: { ...input }, ...structuredClone({ parsed, neutral }), leads, job, kind });
    this.jobs.parseObjective = job;
    // A mapping table made for another objective is about other requirements, though their ids may be the same.
    delete this.jobs.mapFields;
    this.did.delete("mapFields");
    this.did.set("parseObjective", kind);
    return parsed;
  }

  private backgroundOf(parsed: ParsedObjective): Background {
    // The report and the decision model's context are about the objective that is mapped now, not about the last one read.
    const own = this.readings.get(valuesOf(parsed));
    if (own) return { from: own, isOwn: true, job: own.job };
    const from = originOf([...this.readings.values()], parsed);
    if (from) return { from, isOwn: false, job: { ...from.job, items: itemsStillTrue(from.job.items, from.parsed, parsed) } };
    // An objective nobody read here: what the members said about another is not about this one.
    return { isOwn: false, job: this.jobs.parseObjective && { ...this.jobs.parseObjective, items: [] } };
  }

  /** Gathers what the members say, and plans from it. */
  private async mapTheFields(input: InferWorkflowInput): Promise<Workflow> {
    const { states } = input;
    // The states as RemotePlanner sends them.
    const offered = states
      .filter((s) => s.page.fields.length)
      .map((s) => ({
        id: s.id,
        label: s.label,
        route: s.route,
        fields: s.page.fields.map((f) => ({ key: f.key, name: f.name, role: f.role, options: f.options, region: f.region, required: f.required })),
      }));
    const background = this.backgroundOf(input.parsed);
    const { from, isOwn } = background;
    // Only what this planner returned itself can be told apart into the rules' part and the models'.
    const neutral = from && isOwn ? from.neutral : input.parsed;
    const deadlineMs = jobDeadline(this.callDeadlineMs, this.limit, this.used);
    const [models, decision] = await Promise.all([this.askModels({ task: "mapFields", parsed: neutral, states: offered }, MappingReader, deadlineMs), this.askDecider({ ...input, parsed: neutral }, from?.input, deadlineMs)]);
    this.used.waitedMs += Math.max(models.waitedMs, decision.waitedMs);
    const answers = models.read();
    const readers = ["rules", "rules:names", "rules:options"].map((id) => [id, { status: "answered" }] as [string, JobEntry]);
    this.heard = {
      requirements: structuredClone(input.parsed.requirements),
      states: placesOf(states),
      values: valuesOf(input.parsed),
      background,
      answers,
      decisions: decision.decisions,
      members: new Map([...readers, ...modelEntries(models.roll, answers), ...decision.entries]),
      reported: new Set(),
    };
    return this.planFrom(input, this.heard);
  }

  /** From what was said to the plan and the report. Asks nobody. */
  private async planFrom(input: InferWorkflowInput, heard: Heard): Promise<Workflow> {
    const { states } = input;
    const { rulings } = this;
    const { answers, decisions } = heard;
    const background = valuesOf(input.parsed) === heard.values ? heard.background : this.backgroundOf(input.parsed);
    const { from } = background;

    const dryRun = (parsed: ParsedObjective) => this.rules.inferWorkflow({ ...input, parsed, graph: createGraph("planner-dry-run") });
    const positions = new Positions(states);
    const lean = leanFor(states);

    // Normalise. The decision model's flags count from here on: they can only make a requirement more careful. It is asked
    // about field requirements only, and what it says of another is no answer: a flag there would put a new question into the plan.
    const askedAbout = new Set(input.parsed.requirements.filter((r) => r.kind === "field").map((r) => r.id));
    const flags = new Map(decisions.judgment.filter((j) => askedAbout.has(j.requirementId) && isProbability(j.probability) && j.probability >= JUDGMENT_PROBABILITY).map((j) => [j.requirementId, j.probability]));
    const requirements = input.parsed.requirements.map((r) => ({ ...r, judgment: r.judgment || flags.has(r.id) || this.kept.has(r.id) }));
    const fields = requirements.filter((r) => r.kind === "field");
    const short = lean(requirements);
    const others: Answers[] = [
      namesAnswers(fields, positions),
      optionsAnswers(fields, positions),
      ...answers.map((a) => modelAnswers(a.member.id, a.answer?.mappings ?? [], fields, states, positions)),
      decisionAnswers(decisions, states, positions),
    ];

    // Decide, one requirement at a time, against the plan that all is held to. What that plan has only because somebody
    // gave the position is no answer of the rules.
    const decideOn = ({ plan, hints }: Basis) => {
      const rulesOwn = look(plan, requirements, positions, hints);
      const said = [rulesAnswers(lean(fields.filter((r) => !hints.has(r.id))), rulesOwn.placed), ...others];
      const endsOn = endOf(plan);
      const decided = fields.map((r) => decideMapping(r, said.flatMap((list) => list.get(r.id) ?? []), { inForce: rulesOwn.placed.get(r.id)?.position, endsOn }, rulings, positions));
      return { rulesOwn, decided };
    };

    // The plan of reference: the rules' own from the input as it is. But another reading of what the objective is about, or
    // positions where the rules place nothing, can lead to another form, and then a person may rule for that one.
    const basisOf = async (parsed: ParsedObjective, hints: Hints = new Map()): Promise<Basis> => ({ parsed, hints, plan: await dryRun({ ...parsed, requirements: withHints(lean(input.parsed.requirements), hints, positions) }) });
    const rulesBasis = await basisOf(input.parsed);
    const ways: [Way, ...Way[]] = [{ member: "rules", basis: rulesBasis }];
    const sameHints = from && valuesOf([from.parsed.objectHints, from.parsed.entryHints]) === valuesOf([input.parsed.objectHints, input.parsed.entryHints]);
    for (const lead of sameHints ? from.leads.filter(names) : []) ways.push({ member: lead.member, lead, basis: await basisOf({ ...input.parsed, objectHints: lead.objectHints, entryHints: lead.entryHints }) });
    if (!rulesBasis.plan.steps.length) {
      const { decided } = decideOn(rulesBasis);
      const planWith = async (hints: Hints) => (await basisOf(input.parsed, hints)).plan;
      for (const { hints, plan } of await plansOf(decided.flatMap((d) => d.wanted ?? []), requirements, positions, planWith)) {
        const behind = new Set(decided.flatMap((d) => d.item.answers.filter((a) => a.counted && a.answer === hints.get(d.item.subject)).map((a) => a.member)));
        for (const member of behind) ways.push({ member, basis: { parsed: input.parsed, hints, plan } });
      }
    }
    const order = ["rules", "rules:names", "rules:options", ...this.models.map((m) => m.id), "decision"];
    ways.sort((a, b) => order.indexOf(a.member) - order.indexOf(b.member));
    const destination = decideDestination(ways, rulings, states);
    const { basis, lead } = destination?.way ?? ways[0];
    const reference = basis.plan;
    const { rulesOwn, decided } = decideOn(basis);

    // Apply. The rules plan again for each position that is not theirs, and keep what breaks no rule. What a person took on
    // is a judgment requirement, and so is what a person ruled into a field that asks for one.
    const personal = new Set(decided.filter((d) => d.personal).map((d) => d.item.subject));
    const confirmed = new Map(decided.flatMap((d) => (d.item.outcome === "ruled" && d.item.applied && !d.wanted ? [[d.item.subject, d.item.applied] as const] : [])));
    const ruled = new Set(decided.filter((d) => d.wanted?.by === "ruling").map((d) => d.item.subject));
    const asksFor = (id: string, hints: Hints) => isAPersons(confirmed.get(id) ?? (ruled.has(id) ? hints.get(id) : undefined) ?? basis.hints.get(id), positions);
    const careful = (hints: Hints) => requirements.map((r) => ({ ...r, judgment: r.judgment || personal.has(r.id) || asksFor(r.id, hints) }));
    const planned = (hints: Hints): ParsedObjective => {
      const judged = new Set(careful(hints).filter((r) => r.judgment).map((r) => r.id));
      return { ...basis.parsed, requirements: withHints(short.map((r) => ({ ...r, judgment: judged.has(r.id) })), new Map([...basis.hints, ...hints]), positions) };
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
    const final = look(wf, requirements, positions, new Map([...basis.hints, ...result.hints]));
    /** What a move or a flag brings along, and what a person's ruling makes the person's own. */
    const withNotes = (d: MappingDecision): MappingDecision => {
      const id = d.item.subject;
      const notes = [...alsoChanged(id, rulesOwn, final, positions), ...(asksFor(id, result.hints) ? ["the field asks for a judgment"] : [])];
      return notes.length ? { ...d, item: { ...d.item, note: [d.item.note ?? [], ...notes].flat().join("; ") } } : d;
    };
    const settled = decided.map((d) => withNotes(result.givenUp.has(d.item.subject) ? givenUp(d, result.givenUp.get(d.item.subject)!, result.commitStep.get(d.item.subject)) : d));
    const mappingItems = settled.map((d) => d.item);
    // By the words alone: who set a flag that is already in the parse cannot be told from the parse.
    const byRules = new Set(requirements.filter(wordedAsJudgment).map((r) => r.id));
    for (const id of judgment) heard.reported.add(id);
    // Both at once: while the members were waited for, the report was about the job before.
    this.jobs.parseObjective = background.job && { ...background.job, items: withLead(background.job.items, lead) };
    if (from) this.did.set("parseObjective", from.kind);
    this.jobs.mapFields = {
      members: heard.members,
      items: [...(destination ? [destination.item] : []), ...flagItems(flags, input.parsed.requirements, byRules, this.kept), ...mappingItems, ...modeItems],
      disputes: [...(destination ? [destination] : []), ...settled].flatMap((d) => (d.item.outcome === "disputed" && d.dispute ? [d.dispute] : [])),
      rulings: sortRulings(rulings, [...(destination ? [destination] : []), ...settled]),
      judgment: [...new Set(judgment)],
      onCommit: judgment.filter((id) => final.deeds.some((d) => d.means === "value" && d.holder === id && d.step.commit)),
    };
    const changed = JSON.stringify(wf.steps) !== JSON.stringify(reference.steps) || [...(destination ? [destination.item] : []), ...mappingItems].some((x) => x.outcome === "disputed" || x.outcome === "ruled") || judgment.some((id) => !byRules.has(id));
    this.did.set("mapFields", changed ? "ensemble" : "heuristic");
    return wf;
  }

  /** The two other jobs belong to the delegate, or to the rules. */
  diagnose(input: DiagnoseInput): Promise<DiagnoseOutput> {
    return (this.options.delegate ?? this.rules).diagnose(input);
  }

  composeAssistance(input: ComposeAssistanceInput): Promise<AssistanceContent> {
    return (this.options.delegate ?? this.rules).composeAssistance(input);
  }
}
