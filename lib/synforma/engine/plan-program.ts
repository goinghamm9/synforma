import type { Decider } from "../decisions/types";
import { annotatePlanDecisions, decidePlan, NO_PLAN_DECISIONS, type PlanDecisions } from "../decisions/planning";
import { destinationOf, endingWords, endsPlainly, EnsemblePlanner, expectationId, proposedList, shown, type EnsembleItem, type EnsembleReport } from "../ensemble";
import { annotateNode, cloneGraph, createGraph, nodeId } from "../graph/work-graph";
import { HeuristicPlanner } from "../planner/heuristic";
import type { Planner } from "../planner/types";
import type { AcceptedReading, EndQuestion, KeptFlag, ParsedObjective, PlanEnd, PlannerKind, Program, ProposedReading, Requirement, StoredEnsemble, StoredRuling, WorkGraph, Workflow } from "../types";
import { readerName, reportOf, rulingsToPlanWith, takenOn, wordsFor, type StoredReport } from "./disputes";
import type { DiscoveredState } from "./explorer";
import { asPlanned, listIn, storedReading } from "./own-list";
import { candidatesOf, inForceOf, type Candidate, type Candidates } from "./plan-end";

/**
 * From an objective and a discovery to a plan, the same way wherever a program is planned. One planner has the decision
 * model asked beside it (`decidePlan`). In an ensemble the decision model is a reader like the others: whoever builds the
 * planner hands it over there, and it is not asked a second time.
 *
 * The list a plan is made from is the person's (./own-list.ts): what the rules read in the objective, or a reading that a
 * person accepted. Where there is neither, no plan is made: what readers make of the objective is a proposal. And two things
 * outlive a plan, whoever makes the next one: what a person took on, and what a reader called a judgment.
 *
 * And a plan is in force only when it ends where the rules alone end it from that list, whoever planned (./plan-end.ts, and
 * the core for several readers). Any other end is the person's to choose.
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
  /** What readers of an earlier plan of this list called a judgment (`storedFlags(program)`). */
  flagged?: readonly KeptFlag[];
  /** The reading of this objective that a person accepted (`storedReading(program)`). */
  accepted?: AcceptedReading;
  /** What several readers said of this very objective in the plan before (`earlierReading(program)`). */
  earlier?: EarlierReading;
  /** The name of the model that a single planner asks. Read when it has answered, because it may have a name only then. */
  reader?: () => string;
}

/** What a program knows from an earlier plan of the same objective, in which several readers read it. */
export interface EarlierReading {
  parsed: ParsedObjective;
  report: StoredReport;
}

/** None when no reader answered then: in that case they can still be asked. */
export function earlierReading(program: Pick<Program, "ensemble" | "parsed" | "objectiveText" | "rulings" | "workflow" | "planner">): EarlierReading | undefined {
  const report = reportOf(program);
  return report?.objective?.readBy.length && program.parsed ? { parsed: program.parsed, report } : undefined;
}

/** Whether a plan of this objective asks its models to read it, or goes on from the list that stands. What is done and what a page says beforehand both come from here. */
export function readsObjective(kind: PlannerKind, program: Pick<Program, "ensemble" | "parsed" | "objectiveText" | "rulings" | "workflow" | "planner" | "accepted">): boolean {
  if (kind === "heuristic" || storedReading(program)) return false;
  return kind !== "ensemble" || !listIn(program.objectiveText).length || !earlierReading(program);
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
  /** What a reader called a judgment, in this plan or an earlier one of the list. Not what only a person took on, nor what the rules flag by themselves: they will again. */
  flagged: KeptFlag[];
  /** What it was made with of that. */
  earlier: { flagged: readonly KeptFlag[]; at: number; /** What the report before had left out already. */ cut: number; /** Readers were asked to read the objective for this plan, and did not go on from what they said before. */ isReadNow: boolean };
  /** The list is a reading that the person accepted. */
  accepted?: AcceptedReading;
  /** Of one planner whose plan, or the decision model's, ends elsewhere than the rules': the question and all plans it is about. */
  end?: EndQuestion;
  candidates?: Candidates;
  /** What the person had taken on when it was made. */
  takenOn?: string;
  /** The plan in force is the rules', whatever the planner made. */
  isByRules?: true;
  /** What one model wrote of the parse, for a program without a report. */
  worded?: Program["worded"];
  /** Of an ensemble. */
  report?: StoredEnsemble;
  /** What readers made of an objective without a list. Then there is no plan. */
  proposals?: ProposedReading[];
}

const marked = (requirements: Requirement[], taken: ReturnType<typeof takenOn>): Requirement[] => requirements.map((r) => (taken.has(r.id) ? { ...r, judgment: true, takenOn: taken.get(r.id) } : r));

/** Which requirements stay judgments because a reader called them one before. By their words, as all that was decided. */
function keptFlags(requirements: Requirement[], flagged: readonly KeptFlag[]): Map<string, KeptFlag[]> {
  return new Map(requirements.flatMap((r) => ((own) => (own.length ? [[r.id, own] as const] : []))(flagged.filter((f) => f.text === r.text))));
}

/**
 * The flags to keep with the program, and the mark on each requirement that is a judgment only because of an earlier plan.
 * `now`: who flagged what in this one. A flag that is kept stays as it was given, with its reader and its date, also when the
 * same reader gives it again. One that is part of the list the person accepted needs no mark: the list says so.
 */
function rememberFlags(requirements: Requirement[], kept: Map<string, KeptFlag[]>, now: Map<string, string[]>, at: number, accepted?: AcceptedReading): { flagged: KeptFlag[]; mark: (r: Requirement) => Requirement } {
  const byText = new Map<string, KeptFlag[]>();
  for (const r of requirements) {
    const before = byText.get(r.text) ?? kept.get(r.id) ?? [];
    const fresh = (now.get(r.id) ?? []).filter((name) => !before.some((f) => f.by.includes(name)));
    byText.set(r.text, [...before, ...(fresh.length ? [{ text: r.text, by: fresh, at }] : [])]);
  }
  const inList = new Set(accepted?.requirements.filter((r) => r.judgment).map((r) => r.text));
  const mark = (r: Requirement): Requirement => {
    const [flag] = now.has(r.id) || inList.has(r.text) ? [] : (kept.get(r.id) ?? []);
    return flag ? { ...r, flaggedBefore: { by: flag.by, at: flag.at } } : r;
  };
  return { flagged: [...byText.values()].flat(), mark };
}

/** What a plan rests on besides its readers: after another choice of these it has to be made in full. */
const takenOnIn = (rulings: StoredRuling[], requirements: Requirement[]): string => JSON.stringify([...takenOn(rulings, requirements).keys()]);

/** The texts of a parse that the one model wrote which read the objective, and its name. */
function wordedBy(own: ParsedObjective, read: ParsedObjective, reader: string): Program["worded"] {
  const texts = [...(["title", "population", "successDefinition"] as const).flatMap((key) => (read[key] !== own[key] ? [read[key]] : [])), ...read.policyConstraints.filter((text) => !own.policyConstraints.includes(text))];
  return texts.length ? { by: reader, texts } : undefined;
}

/** The rules' definition of success counts the requirements they found. */
const withCount = (parsed: ParsedObjective, n: number): string => parsed.successDefinition.replace(/\ball 0 requirements\b/, `all ${n} requirements`);

export async function planProgram({ planner, objectiveText, appName, states, graph, startUrl, decider, rulings = [], flagged = [], accepted, earlier: before, reader = () => "the language model" }: PlanInput): Promise<PlannedProgram> {
  const input = { objectiveText, appName };
  const rules = new HeuristicPlanner();
  const own = await rules.parseObjective(input);
  const isOwn = own.requirements.length > 0;
  const given = isOwn ? undefined : accepted;
  const list = isOwn ? own.requirements : given && asPlanned(given.requirements);
  const standing: ParsedObjective = { ...own, requirements: list ?? [], successDefinition: withCount(own, list?.length ?? 0) };
  // Where the rules alone end a plan from this list. The person who accepted it was shown that; the application can have changed since.
  const end = list && endIn(await rules.inferWorkflow({ parsed: standing, states, graph: createGraph("end"), startUrl }), states);
  const reading = given && end && seenAgain(given, end);
  const isEnsemble = planner instanceof EnsemblePlanner;
  const goesOn = isEnsemble && list !== undefined && (before !== undefined || reading !== undefined);
  const earlier = { flagged, at: Date.now(), cut: before?.report.cut ?? 0, isReadNow: !goesOn };

  let read: ParsedObjective;
  if (goesOn) {
    // The words that readers gave it stay with the items that say whose they are.
    const { title, population, successDefinition, policyConstraints } = before?.parsed ?? standing;
    read = await planner.resume(input, { ...standing, title, population, successDefinition: withCount({ ...standing, successDefinition }, standing.requirements.length), policyConstraints }, before?.report);
  } else read = reading ? standing : await planner.parseObjective(input);
  const worded = isEnsemble ? undefined : wordedBy(standing, read, reader());

  if (!list || !end) {
    // The rules read no list, and nobody accepted one. What the planner made of it is not the objective's own.
    const report = isEnsemble ? planner.takeEnsemble() : undefined;
    const lists = report ? (report.proposals ?? []).map((p) => ({ reader: readerName(p.member, report.members), requirements: p.requirements })) : read.requirements.length ? [{ reader: reader(), requirements: proposedList(read.requirements) }] : [];
    const parsed = { ...read, requirements: [], objectHints: own.objectHints, entryHints: own.entryHints, targetBehavior: own.targetBehavior, confidence: own.confidence };
    const workflow = await rules.inferWorkflow({ parsed, states, graph, startUrl });
    const kept = withinLimit(own, parsed, lists, report, 0);
    return { planner, objectiveText, startUrl, read: parsed, parsed: kept.parsed, workflow, decisions: NO_PLAN_DECISIONS, decidedBy: decider?.name, flagged: [], earlier, ...(worded && { worded }), ...(kept.report && { report: { ...kept.report, workflowId: workflow.id } }), ...(lists.length && { proposals: kept.proposals }) };
  }
  if (isEnsemble) return withReaders({ planner, objectiveText, startUrl, read, decidedBy: decider?.name, earlier, end: end.answer, ...(reading && { accepted: reading }) }, states, graph, rulings);

  const taken = takenOn(rulings, read.requirements);
  const kept = keptFlags(read.requirements, flagged);
  // What the rules plan with is theirs, whatever the planner made of the objective.
  const careful = { ...read, objectHints: standing.objectHints, entryHints: standing.entryHints, targetBehavior: standing.targetBehavior, requirements: read.requirements.map((r) => ({ ...r, judgment: r.judgment || taken.has(r.id) || kept.has(r.id) })) };
  // Where the rules are weak, the decision model places requirements and flags judgment, each with its probability.
  const by = decider?.name ?? "the decision model";
  const decided = { ...(await decidePlan(decider, careful, states, { objective: objectiveText, appName })), by };
  // What the rules flag they flag again, and what a person accepted as a judgment is in their list.
  const byList = new Set(list.filter((r) => r.judgment).map((r) => r.id));
  const now = new Map(
    read.requirements.flatMap((r) => {
      const names = [...(r.judgment && !byList.has(r.id) ? [reader()] : []), ...(decided.decisions.judgment.some((j) => j.applied && j.requirementId === r.id) ? [by] : [])];
      return names.length ? [[r.id, names] as const] : [];
    }),
  );
  const { flagged: remembered, mark } = rememberFlags(read.requirements, kept, now, earlier.at, reading);
  const found = await candidatesOf({ planner, rules, states, graph, startUrl, careful, decided, reader });
  const finished = ({ parsed, ...rest }: Candidate): Candidate => ({ ...rest, parsed: { ...parsed, requirements: marked(parsed.requirements, taken).map(mark) } });
  const candidates = { standing: finished(found.standing), others: found.others.map(finished) };
  return ofOnePlanner({ planner, objectiveText, startUrl, read, decidedBy: decider?.name, flagged: remembered, earlier, takenOn: takenOnIn(rulings, read.requirements), ...(worded && { worded }), ...(reading && { accepted: reading }) }, candidates, rulings, states, graph);
}

type OfOnePlanner = Omit<PlannedProgram, "parsed" | "workflow" | "decisions" | "end" | "candidates" | "isByRules">;

/** The plan in force among those that one planner made, by what the person ruled about where it ends. */
function ofOnePlanner(made: OfOnePlanner, candidates: Candidates, rulings: StoredRuling[], states: DiscoveredState[], graph: WorkGraph): PlannedProgram {
  const { chosen, end } = inForceOf(candidates, rulings, made.objectiveText, states);
  Object.assign(graph, cloneGraph(chosen.graph), { id: graph.id });
  annotatePlanDecisions(graph, chosen.decisions, made.decidedBy);
  if (made.accepted) markAccepted(graph, made.read.requirements, made.accepted);
  // Somebody's other end is open or was ruled out, or it is the decision model's: then the plan is not the planner's.
  const isByRules = candidates.others.some((c) => c.by?.kind === "model") ? chosen.by?.kind !== "model" : chosen.by !== undefined;
  return { ...made, parsed: chosen.parsed, workflow: chosen.workflow, decisions: chosen.decisions, ...(end && { end, candidates }), ...(isByRules && { isByRules: true as const }) };
}

const endIn = (plan: Workflow, states: DiscoveredState[]): PlanEnd => ({ answer: destinationOf(plan), label: endingWords(plan, states) });

/** An accepted list, marked when a plan from it ends elsewhere now than the person was shown. */
function seenAgain({ moved, ...reading }: AcceptedReading, end: PlanEnd): AcceptedReading {
  void moved;
  return end.answer === reading.end.answer ? reading : { ...reading, moved: end };
}

/** Where a plan that the rules make from a reader's list ends. `isPlain`: with a control that is a plain commit, or with none; only then can a person accept the list with a button. */
export interface ReadingEnd extends PlanEnd {
  isPlain: boolean;
}

export async function readingEnd(requirements: readonly Requirement[], { objectiveText, appName, states, startUrl }: Pick<PlanInput, "objectiveText" | "appName" | "states" | "startUrl">): Promise<ReadingEnd> {
  const rules = new HeuristicPlanner();
  const own = await rules.parseObjective({ objectiveText, appName });
  const plan = await rules.inferWorkflow({ parsed: { ...own, requirements: asPlanned(requirements) }, states, graph: createGraph("reading"), startUrl });
  return { ...endIn(plan, states), isPlain: endsPlainly(plan, states) };
}

/** A requirement of a list that a person accepted is no word of the organization's objective, and the graph says whose it is. */
function markAccepted(graph: WorkGraph, requirements: readonly Requirement[], { by, at, imported }: AcceptedReading): void {
  for (const r of requirements) {
    const node = graph.nodes.find((n) => n.id === nodeId("requirement", r.id));
    if (!node) continue;
    node.provenance = imported ? { source: "planner_inference", trust: "MODEL_INFERRED", observedAt: at, by: "ensemble" } : { source: "human_confirmation", trust: "ORGANIZATION_APPROVED", observedAt: at };
    annotateNode(graph, node.id, { data: { acceptedBy: by } });
  }
}

/** The most characters of readers' texts that a program keeps, over its proposals, its words and its report. */
const MAX_READERS_TEXT = 40_000;
const sizeOf = (value: unknown): number => JSON.stringify(value ?? "").length;

/**
 * What of the readers' texts a program keeps. One limit for all of it: the limits of a reply are each reader's own, and
 * several readers together would fill the browser's storage. What decides something is kept whole or left out whole, and is
 * never cut short; what is left out is counted, and the page says so.
 */
function withinLimit(own: ParsedObjective, parsed: ParsedObjective, lists: Omit<ProposedReading, "tooLong">[], report: EnsembleReport | undefined, leftOut: number): { parsed: ParsedObjective; proposals: ProposedReading[]; report?: Omit<StoredEnsemble, "proposals"> } {
  let room = MAX_READERS_TEXT;
  let cut = leftOut;
  const fits = (value: unknown): boolean => {
    const size = sizeOf(value);
    if (size > room) return false;
    room -= size;
    return true;
  };
  // What leads to another form decides a question in every later plan, and a reply's own limit keeps it small: it is counted first and always kept.
  room -= sizeOf(report?.objective?.leads);
  const proposals = lists.map(({ reader, requirements }): ProposedReading => (fits(requirements) ? { reader, requirements } : { reader, requirements: [], tooLong: sizeOf(requirements) }));
  // A text of a reader goes with the item that says whose it is, or not at all: alone it would pass for the objective's own.
  const written = new Map<string, EnsembleItem>();
  for (const x of report?.items ?? []) if ((x.kind === "wording" || x.kind === "constraint") && x.applied !== undefined) written.set(`${x.kind === "wording" ? x.subject : ""}:${x.applied}`, x);
  const dropped = new Set<EnsembleItem>();
  const paid = new Set<EnsembleItem>();
  const stays = (field: string, text: string): boolean => {
    const item = written.get(`${field}:${shown(text)}`);
    const fit = fits([text, item]);
    if (item) (fit ? paid : dropped).add(item);
    return fit;
  };
  const words = { ...parsed };
  for (const key of ["title", "population", "successDefinition"] as const) if (parsed[key] !== own[key] && !stays(key, parsed[key])) words[key] = own[key];
  words.policyConstraints = parsed.policyConstraints.filter((text) => own.policyConstraints.includes(text) || stays("", text));
  if (!report) return { parsed: words, proposals };
  const rest = { ...report };
  delete rest.proposals;
  const items = rest.items.flatMap((x): EnsembleItem[] => {
    // Where something goes and who flagged it is always kept: these are bounded by the plan, and questions hang on them.
    if (x.kind === "mapping" || x.kind === "destination" || x.kind === "mode" || paid.has(x)) return [x];
    if (!dropped.has(x) && fits(x)) return [x];
    cut += 1;
    return x.kind === "judgment" ? [{ ...x, ...(x.note !== undefined && { note: "the reason is too long to be kept" }) }] : [];
  });
  return { parsed: words, proposals, report: { ...rest, items, ...(cut && { cut }) } };
}

/** Whether a ruling can be followed from what was said for this plan, so that nobody has to be asked. */
export const holdsAnswers = (plan: PlannedProgram | undefined): boolean => plan !== undefined && !plan.proposals && (plan.report !== undefined || plan.candidates !== undefined);

/** The same plan with other rulings, from what its readers already said about these states: nobody is asked. Null when it has to be made in full. */
export async function planAgain(plan: PlannedProgram, states: DiscoveredState[], graph: WorkGraph, rulings: StoredRuling[]): Promise<PlannedProgram | null> {
  if (!holdsAnswers(plan)) return null;
  if (plan.planner instanceof EnsemblePlanner) return withReaders({ ...plan, planner: plan.planner, end: undefined }, states, graph, rulings);
  if (takenOnIn(rulings, plan.read.requirements) !== plan.takenOn) return null;
  const { planner, objectiveText, startUrl, read, decidedBy, flagged, earlier, accepted, worded } = plan;
  return ofOnePlanner({ planner, objectiveText, startUrl, read, decidedBy, flagged, earlier, takenOn: plan.takenOn, ...(worded && { worded }), ...(accepted && { accepted }) }, plan.candidates!, rulings, states, graph);
}

type ReadBySeveral = Pick<PlannedProgram, "objectiveText" | "startUrl" | "read" | "decidedBy" | "earlier" | "accepted"> & { planner: EnsemblePlanner; /** Where the rules alone end the plan; not told when it was checked before. */ end?: string };

async function withReaders({ planner, objectiveText, startUrl, read, decidedBy, earlier, accepted, end }: ReadBySeveral, states: DiscoveredState[], graph: WorkGraph, rulings: StoredRuling[]): Promise<PlannedProgram> {
  // Which ruling is about which requirement can only be said once the objective is read, so they are handed over here.
  const kept = keptFlags(read.requirements, earlier.flagged);
  const workflow = await planner.replan(
    { parsed: read, states, graph, startUrl },
    rulingsToPlanWith(rulings, { objectiveText, parsed: read }),
    [...kept.keys()],
  );
  const report = planner.takeEnsemble();
  // The core holds its plan to that; whoever changes the core finds out here and not on a form.
  if (end !== undefined && destinationOf(workflow) !== end && report.items.find((x) => x.kind === "destination")?.outcome !== "ruled") throw new Error("the plan ends elsewhere than the rules end it, and nobody ruled for that");
  const by = decidedBy ?? "the decision model";
  const decisions = decisionsIn(report, states);
  annotatePlanDecisions(graph, decisions, by);
  const words = Object.fromEntries(report.items.flatMap((x) => (x.outcome === "ruled" && x.applied !== undefined && (x.kind === "mapping" || x.kind === "destination") ? [[x.applied, wordsFor(x.id, x.applied, states) ?? x.applied]] : [])));
  const name = (member: string) => (member === "decision" ? by : readerName(member, report.members));
  const now = new Map(
    report.items.flatMap((x) => {
      if (x.kind !== "judgment" || x.applied === undefined) return [];
      // Those who called it one, and those who read what it accepts in another way than the rules.
      const differing = report.items.find((i) => i.id === expectationId(x.subject))?.answers.filter((a) => !a.counted) ?? [];
      const flaggedBy = [...new Set([...x.answers, ...differing].map((a) => a.member))].filter((m) => m !== "rules" && (earlier.isReadNow || m === "decision"));
      return flaggedBy.length ? [[x.subject, flaggedBy.map(name)] as const] : [];
    }),
  );
  const { flagged, mark } = rememberFlags(read.requirements, kept, now, earlier.at, accepted);
  if (accepted) markAccepted(graph, read.requirements, accepted);
  const own = await new HeuristicPlanner().parseObjective({ objectiveText, appName: "" });
  const stored = withinLimit(own, withFlags(read, report, decisions, by), [], report, earlier.cut);
  const { parsed } = stored;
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
    ...(accepted && { accepted }),
    report: { ...stored.report!, workflowId: workflow.id, ...(Object.keys(words).length && { words }) },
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
