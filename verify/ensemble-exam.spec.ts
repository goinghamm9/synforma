/**
 * Examination of the planning ensemble (lib/synforma/ensemble), written from its brief before any implementation was seen.
 * Where the brief was amended after the first review round, the case says what the amended text asks for.
 * The same holds for the additions of the stage after: a flag on a line that matches no requirement (two cases), the kind of
 * a dispute, and the dispute about the form, which is no dispute about a requirement (two cases).
 * So does what the second review of the wiring changed: a list that only models wrote is a proposal (the objective-union,
 * call-parsed-models-list and compare-union cases; points 21 to 25 of the amended wiring brief).
 * The cases called compare-* came later: the points on which three implementations, all of which passed the rest, differed.
 * Run: npx tsx verify/ensemble-exam.spec.ts [part of a case id]
 *
 * Every case has an id and the sentence of the brief it tests. A case that fails prints what was expected and what came.
 * Cases run one after another. One that throws does not stop the others, and one that does not end within its time fails
 * instead of holding up the rest. Nothing here fetches; the randomized cases use a generator with a fixed seed.
 */
import type { DiscoveredState } from "../lib/synforma/engine/explorer";
import type { Decider } from "../lib/synforma/decisions/types";
import * as ensemble from "../lib/synforma/ensemble/index";
import type { EnsembleItem, EnsembleJob, EnsembleOptions, EnsembleReport, MemberCall, Ruling } from "../lib/synforma/ensemble/index";
import { createGraph, nodeId } from "../lib/synforma/graph/work-graph";
import { keywordsOf } from "../lib/synforma/interaction/grounding";
import { similarity } from "../lib/synforma/interaction/text";
import { REMOTE_DEADLINE_MS } from "../lib/synforma/planner/deadlines";
import { HeuristicPlanner, requirementFieldScore } from "../lib/synforma/planner/heuristic";
import type { ModelStatus, PlannerRequest } from "../lib/synforma/planner/protocol";
import * as remote from "../lib/synforma/planner/remote";
import type { PlannerWait } from "../lib/synforma/planner/types";
import type { PageModel, ParsedObjective, Requirement, SemanticElement, WorkGraph, Workflow, WorkflowStep } from "../lib/synforma/types";
import { DISCOVERED_TARGETS, loadDiscovered } from "./fixtures/discovered";

// ── The machinery: cases, comparisons, the time limit ──

const CASE_LIMIT_MS = 6_000;
/** The randomized cases do many plans each. */
const LONG_LIMIT_MS = 45_000;

interface Case {
  id: string;
  area: string;
  rule: string;
  limitMs: number;
  run: () => Promise<void>;
}
const cases: Case[] = [];
let area = "";
function test(id: string, rule: string, run: () => Promise<void> | void, limitMs = CASE_LIMIT_MS) {
  if (cases.some((c) => c.id === id)) throw new Error(`two cases are called ${id}`);
  cases.push({ id, area, rule, limitMs, run: async () => run() });
}

class Mismatch extends Error {}
/** JSON with sorted keys and without undefined, so that two values can be compared and shown. */
function text(v: unknown): string {
  const seen = new Set<unknown>();
  const walk = (x: unknown): unknown => {
    if (x === null || typeof x !== "object") return typeof x === "bigint" || typeof x === "function" || typeof x === "symbol" ? String(x) : x;
    if (seen.has(x)) return "(circular)";
    seen.add(x);
    const out = Array.isArray(x)
      ? x.map((y) => walk(y))
      : Object.fromEntries(
          Object.entries(x)
            .filter(([, y]) => y !== undefined)
            .sort(([a], [b]) => (a < b ? -1 : 1))
            .map(([k, y]) => [k, walk(y)]),
        );
    seen.delete(x);
    return out;
  };
  return JSON.stringify(walk(v)) ?? "undefined";
}
const short = (s: string) => (s.length > 700 ? `${s.slice(0, 700)} … (${s.length} characters)` : s);
/** The part of a long text around the first difference, so that a failure says something. */
function around(s: string, other: string): string {
  if (s.length <= 700) return s;
  let i = 0;
  while (i < s.length && s[i] === other[i]) i += 1;
  return i > 300 ? `… ${short(s.slice(i - 200))}` : short(s);
}
function same(what: string, came: unknown, expected: unknown) {
  const [c, e] = [text(came), text(expected)];
  if (c !== e) throw new Mismatch(`${what}: expected ${around(e, c)}; came ${around(c, e)}`);
}
function yes(what: string, ok: unknown, came?: unknown) {
  if (!ok) throw new Mismatch(`expected ${what}; came ${short(text(came))}`);
}
/** Not a fault of the ensemble: the case's own premise does not hold. */
function premise(what: string, ok: boolean) {
  if (!ok) throw new Error(`the case itself is broken: ${what}`);
}
const sorted = (xs: string[]) => [...xs].sort();
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** Promises nobody handled and errors thrown outside a case; each is the fault of the case that runs. */
const stray: string[] = [];
process.on("unhandledRejection", (e) => stray.push(`unhandled rejection: ${String((e as Error)?.message ?? e)}`));
process.on("uncaughtException", (e) => stray.push(`uncaught exception: ${String(e?.message ?? e)}`));

// ── Pages, states and requirements ──

const NEW = "/app/opportunities/new";
const LIST = "/app/opportunities";
const at = (key: string, route = NEW) => `${route}::${key}`;

const el = (key: string, name: string, role: SemanticElement["role"] = "textbox", extra: Partial<SemanticElement> = {}): SemanticElement => ({ key, name, role, visible: true, path: [], ...extra });
const button = (name: string, commit = false) => el(`a:${name.toLowerCase()}`, name, "button", commit ? { commit: true } : {});
interface StateOptions {
  route?: string;
  heading?: string;
  actions?: SemanticElement[];
  depth?: number;
  parentId?: string;
  screen?: string;
}
function stateOf(id: string, fields: SemanticElement[], o: StateOptions = {}): DiscoveredState {
  const { route = NEW, heading = id, actions = [button("Next")], depth = 1, parentId, screen = `screen:${id}` } = o;
  const url = `${route}?at=${id}`;
  const page: PageModel = { url, title: heading, heading: "New record", headings: ["New record", heading], landmarks: [], elements: [...fields, ...actions], fields, actions, alerts: [], dialogs: [], tables: [], definitions: [], fingerprint: id, capturedAt: 0 };
  return { id, label: heading, route, url, page, path: [], depth, parentId, revealed: {}, screenNodeId: screen };
}
const reviewOf = (parentId: string) => stateOf("s3", [], { heading: "Step 3 of 3 · Review", depth: 3, parentId, actions: [button("Create opportunity", true)] });

/** A list page, two form screens and a review that commits, each on a screen of its own. A fresh copy on every call. */
function wizard(): DiscoveredState[] {
  return [
    stateOf("s0", [], { route: LIST, heading: "Opportunities", depth: 0, actions: [el("a:new", "New opportunity", "link")] }),
    stateOf("s1", [el("f:name", "Name", "textbox", { required: true }), el("f:amount", "Amount")], { heading: "Step 1 of 3 · Basics", parentId: "s0" }),
    stateOf("s2", [el("f:dm", "Decision-maker", "combobox", { options: ["Select", "Helen Marsh", "Sam Lee"] }), el("f:funding", "Funding stage", "combobox", { options: ["Unknown", "Requested", "Approved", "Allocated"] })], { heading: "Step 2 of 3 · Qualification", depth: 2, parentId: "s1" }),
    reviewOf("s2"),
  ];
}
const OBJECTIVE = `I want reps to create a qualified opportunity from a lead.
1. A named decision-maker contact
2. Budget status confirmed (Approved or Allocated)
3. An amount recorded
4. Territory code noted
Reps must not paste customer contract terms into notes.`;
const RULES_CONSTRAINT = "Reps must not paste customer contract terms into notes.";
/** An objective in which the rules find neither a list nor a constraint. */
const PROSE = "I want reps to open a deal for every inbound lead.";
const APP = "Test CRM";

const rules = new HeuristicPlanner();
const rulesParse = (objectiveText: string, appName = APP) => rules.parseObjective({ objectiveText, appName });
const rulesPlan = (parsed: ParsedObjective, states: DiscoveredState[], startUrl = "/app", graph = createGraph("rules")) => rules.inferWorkflow({ parsed, states, graph, startUrl });
const reqOf = (id: string, wording: string, over: Partial<Requirement> = {}): Requirement => ({ id, text: wording, kind: "field", keywords: keywordsOf(wording), judgment: false, expectation: { fieldHint: wording }, ...over });
const parsedOf = (requirements: Requirement[]): ParsedObjective => ({ title: "Plan", population: "Reps", targetBehavior: "Create a record", requirements, policyConstraints: [], successDefinition: "All met", objectHints: [], entryHints: [], confidence: 0.7 });
const modelReq = (wording: string, over: Partial<Requirement> = {}): Requirement => ({ id: "x", text: wording, kind: "field", keywords: [], judgment: false, ...over });

/** The brief's rows rule, written again here, over every state with the same route. Only a field with a marker is a row, and only of its own region. */
const ROW = /\s*\((?:line|row|item)\s+(\d+)\)\s*$/i;
const bare = (name: string) => name.replace(ROW, "").trim();
const rowNumber = (name: string) => Number(ROW.exec(name)?.[1] ?? -1);
function position(states: DiscoveredState[], route: string, key: string): string {
  const fields = states.filter((s) => s.route === route).flatMap((s) => s.page.fields);
  const own = fields.find((f) => f.key === key);
  if (!own) return `${route}::${key}`;
  if (bare(own.name) === own.name.trim()) return `${route}::${key}`;
  const rows = fields.filter((f) => bare(f.name) === bare(own.name) && f.region === own.region).sort((a, b) => rowNumber(a.name) - rowNumber(b.name));
  return `${route}::${rows[0].key}`;
}
/**
 * Where a workflow places a requirement. One that is a judgment can be asked about in several fields: of these it is the one
 * that the graph of the plan shows with how well it fits, on the step that has the requirement.
 */
function entryOf(wf: Workflow, requirementId: string, graph?: WorkGraph): { step: WorkflowStep; key: string } | undefined {
  const all = wf.steps.flatMap((step) => step.actions.filter((a) => a.value === `{{req:${requirementId}}}`).map((a) => ({ step, key: a.target ?? "" })));
  const there = all.filter((x) => x.step.requirementIds.includes(requirementId));
  const fits = ({ step, key }: (typeof all)[number]) => graph?.edges.some((e) => e.from === nodeId("field", step.route ?? "", key) && e.to === nodeId("requirement", requirementId) && /^\d+%$/.test(e.label ?? ""));
  return there.length > 1 ? (there.find(fits) ?? there[0]) : (there[0] ?? all[0]);
}
function placeOf(wf: Workflow, states: DiscoveredState[], requirementId: string, graph?: WorkGraph): string | undefined {
  const entry = entryOf(wf, requirementId, graph);
  return entry && position(states, entry.step.route ?? "", entry.key);
}

// ── Members that answer from a script ──

const A = "model:claude/alpha";
const B = "model:openai/beta";
const C = "model:local/gamma";
const modelA: ModelStatus = { configured: true, provider: "claude", model: "alpha" };
const modelB: ModelStatus = { configured: true, provider: "openai", model: "beta" };
const modelC: ModelStatus = { configured: true, provider: "local", model: "gamma" };
const THREE = [modelA, modelB, modelC];

type Answer = (request: PlannerRequest, signal: AbortSignal) => unknown;
type Script = Record<string, Partial<Record<EnsembleJob, Answer>>>;
interface Asked {
  id: string;
  task: string;
  member: Record<string, unknown>;
  request: PlannerRequest;
  signal: AbortSignal;
}
const ok = (result: unknown, meta?: unknown): Answer => async () => ({ ok: true, result, ...(meta === undefined ? {} : { meta }) });
const refuse = (error: unknown, meta?: unknown): Answer => async () => ({ ok: false, error, ...(meta === undefined ? {} : { meta }) });
const usage = (inputTokens: number, outputTokens: number) => ({ usage: { inputTokens, outputTokens } });
/** Answers when released by hand. */
function held() {
  let release: (reply: unknown) => void = () => undefined;
  let fail: (error: unknown) => void = () => undefined;
  const promise = new Promise<unknown>((resolve, reject) => {
    release = resolve;
    fail = reject;
  });
  const answer: Answer = () => promise;
  return { promise, answer, release, fail };
}
const never: Answer = () => new Promise(() => undefined);

function scripted(script: Script) {
  const asked: Asked[] = [];
  const call = ((member: Record<string, unknown>, request: PlannerRequest, signal: AbortSignal) => {
    asked.push({ id: String(member.id), task: request.task, member: { ...member }, request: structuredClone(request), signal });
    const answer = script[String(member.id)]?.[request.task as EnsembleJob];
    return answer ? answer(request, signal) : Promise.resolve({ ok: false, error: "planner not configured" });
  }) as unknown as MemberCall;
  return { call, asked };
}

type Planner = InstanceType<typeof ensemble.EnsemblePlanner>;
type Over = Partial<EnsembleOptions>;
/** An option given as undefined is left out altogether. */
function plannerWith(script: Script, over: Over = {}) {
  const { call, asked } = scripted(script);
  const clock = { t: 1_000_000 };
  const options = Object.fromEntries(Object.entries({ models: [modelA, modelB], call, callDeadlineMs: 3_000, now: () => clock.t, ...over }).filter(([, v]) => v !== undefined)) as unknown as EnsembleOptions;
  const planner = new ensemble.EnsemblePlanner(options);
  const waits: (PlannerWait | null)[] = [];
  planner.onWait = (w) => void waits.push(w);
  return { planner, asked, clock, waits };
}
const read = (planner: Planner, objectiveText = OBJECTIVE) => planner.parseObjective({ objectiveText, appName: APP });
const plan = (planner: Planner, parsed: ParsedObjective, states = wizard()) => planner.inferWorkflow({ parsed, states, graph: createGraph("exam"), startUrl: "/app" });

/** The objective job alone. */
async function objectiveJob(script: Script, objectiveText = OBJECTIVE, over: Over = {}) {
  const set = plannerWith(script, over);
  const parsed = await read(set.planner, objectiveText);
  return { ...set, parsed, report: set.planner.takeEnsemble() };
}
/** The mapping job alone, with the rules' plan of the same input beside it. */
async function mappingJob(script: Script, input: { parsed?: ParsedObjective; states?: DiscoveredState[] } = {}, over: Over = {}) {
  const states = input.states ?? wizard();
  const parsed = input.parsed ?? (await rulesParse(OBJECTIVE));
  const plainGraph = createGraph("rules");
  const plain = await rulesPlan(parsed, states, undefined, plainGraph);
  const set = plannerWith(script, over);
  const graph = createGraph("exam");
  const wf = await set.planner.inferWorkflow({ parsed, states, graph, startUrl: "/app" });
  const report = set.planner.takeEnsemble();
  return { ...set, wf, plain, graph, plainGraph, states, parsed, report, where: (id: string) => placeOf(wf, states, id, graph), before: (id: string) => placeOf(plain, states, id, plainGraph) };
}
/** Both jobs, one after the other. */
async function bothJobs(script: Script, over: Over = {}) {
  const set = plannerWith(script, over);
  const parsed = await read(set.planner);
  const states = wizard();
  const wf = await plan(set.planner, parsed, states);
  const askedFor = (task: string) => set.asked.filter((a) => a.task === task).map((a) => a.id);
  return { ...set, parsed, wf, states, report: set.planner.takeEnsemble(), askedFor };
}

const mapping = (requirementId: string, stateId: string, fieldKey: string, confidence = 0.9) => ({ requirementId, stateId, fieldKey, confidence, rationale: "the label says so" });
const mode = (stateId: string, m: string, rationale = "model says so") => ({ stateId, mode: m, rationale });
const maps = (mappings: unknown[], stepModes: unknown[] = []): Partial<Record<EnsembleJob, Answer>> => ({ mapFields: ok({ mappings, stepModes }) });
const NOTHING = { mappings: [], stepModes: [] };
const reading = (over: Partial<ParsedObjective> = {}): ParsedObjective => ({ title: "Model title", population: "Model population", targetBehavior: "Model behavior", requirements: [], policyConstraints: [], successDefinition: "Model success", objectHints: ["model object"], entryHints: ["model entry"], confidence: 0.6, ...over });
const reads = (over: Partial<ParsedObjective> = {}): Partial<Record<EnsembleJob, Answer>> => ({ parseObjective: ok(reading(over)) });

const itemOf = (report: EnsembleReport, id: string): EnsembleItem => {
  const found = report.items.filter((i) => i.id === id);
  if (found.length !== 1) throw new Mismatch(`expected one item ${id}; came ${found.length} among ${report.items.map((i) => i.id).join(", ")}`);
  return found[0];
};
const memberOf = (report: EnsembleReport, id: string) => {
  const m = report.members.find((x) => x.id === id);
  if (!m) throw new Mismatch(`expected the member ${id}; came ${report.members.map((x) => x.id).join(", ")}`);
  return m;
};
const jobOf = (report: EnsembleReport, id: string, task: EnsembleJob) => memberOf(report, id).jobs[task];
const fate = (report: EnsembleReport, id: string, task: EnsembleJob) => `${jobOf(report, id, task)?.status}${jobOf(report, id, task)?.reason ? `, ${jobOf(report, id, task)?.reason}` : ""}`;
const answerOf = (item: EnsembleItem, member: string) => item.answers.find((a) => a.member === member);
const countedBy = (item: EnsembleItem) => sorted(item.answers.filter((a) => a.counted).map((a) => a.member));
const stepOf = (wf: Workflow, stateId: string): WorkflowStep => {
  const s = wf.steps.find((x) => x.screenId === `screen:${stateId}` && !x.commit);
  if (!s) throw new Mismatch(`expected a step on the screen of ${stateId}; came ${wf.steps.map((x) => x.screenId).join(", ")}`);
  return s;
};
const commitOf = (wf: Workflow) => wf.steps.filter((s) => s.commit);

/** A decision model that answers from a table. What it is not told about, it declines. */
function deciderOf(o: { choose?: Record<string, { key: string | null; probability: number }>; judge?: Record<string, number>; over?: Partial<Decider> }): Decider {
  return {
    name: "Jev",
    lastError: null,
    chooseField: async () => null,
    chooseControl: async () => null,
    assessCommits: async () => null,
    chooseMapping: async ({ requirement }) => {
      const c = o.choose?.[requirement.id];
      return c ? { key: c.key, name: c.key, probability: c.probability, confidence: c.probability, latencyMs: 1 } : { key: null, name: null, probability: 0.9, confidence: 0.9, latencyMs: 1 };
    },
    assessJudgment: async ({ requirements }) => requirements.map((r) => ({ id: r.id, judgment: o.judge?.[r.id] ?? 0 })),
    ...o.over,
  };
}

// ── Positions ──
area = "positions";

test("position-form", "positionOf(state, field) is <state.route>::<key>.", () => {
  const s = wizard()[1];
  same("the position", ensemble.positionOf(s, s.page.fields[1]), at("f:amount"));
});
test("position-same-route", "Two states with the same route show the same form: the same key on both is one position.", () => {
  const f = el("f:amount", "Amount");
  same("both positions", ensemble.positionOf(stateOf("a", [f]), f), ensemble.positionOf(stateOf("b", [el("f:other", "Other"), f]), f));
});
test("position-other-route", "The position holds the route: the same key on another route is another position.", () => {
  const f = el("f:amount", "Amount");
  yes("two different positions", ensemble.positionOf(stateOf("a", [f]), f) !== ensemble.positionOf(stateOf("b", [f], { route: LIST }), f));
});
test("position-rows", "Quantity and Quantity (line 2) are one position: rows share the position of the field without a marker.", () => {
  const [first, second] = [el("f:q", "Quantity"), el("f:q2", "Quantity (line 2)")];
  const s = stateOf("a", [first, second]);
  same("the position of the second row", ensemble.positionOf(s, second), at("f:q"));
  same("the position of the first row", ensemble.positionOf(s, first), at("f:q"));
});
test("position-rows-order", "The field without a marker gives the position wherever it stands among the rows.", () => {
  const fields = [el("f:q3", "Quantity (line 3)"), el("f:q2", "Quantity (line 2)"), el("f:q", "Quantity")];
  const s = stateOf("a", fields);
  for (const f of fields) same(f.name, ensemble.positionOf(s, f), at("f:q"));
});
test("position-rows-lowest", "When no row is without a marker, the lowest number gives the position (2 is lower than 10).", () => {
  const fields = [el("f:q10", "Quantity (line 10)"), el("f:q2", "Quantity (line 2)"), el("f:q3", "Quantity (line 3)")];
  const s = stateOf("a", fields);
  for (const f of fields) same(f.name, ensemble.positionOf(s, f), at("f:q2"));
});
test("position-rows-words", "The markers are (line n), (row n) and (item n), any case, any number.", () => {
  for (const marker of ["(line 2)", "(row 3)", "(item 4)", "(LINE 12)", "(Row 7)", "(Item 100)"]) {
    const row = el("f:qn", `Quantity ${marker}`);
    same(marker, ensemble.positionOf(stateOf("a", [el("f:q", "Quantity"), row]), row), at("f:q"));
  }
});
test("position-no-marker", "Only a trailing row marker is removed: other brackets and a marker in the middle make another field.", () => {
  for (const name of ["Quantity (optional)", "Quantity (line 2) note", "Quantity 2"]) {
    const other = el("f:other", name);
    same(name, ensemble.positionOf(stateOf("a", [el("f:q", "Quantity"), other]), other), at("f:other"));
  }
});
test("position-rows-different-names", "Rows are one position only when the names are equal after the marker is removed.", () => {
  const price = el("f:p2", "Unit price (line 2)");
  same("the position", ensemble.positionOf(stateOf("a", [el("f:q", "Quantity"), price]), price), at("f:p2"));
});
test("label-form", "positionLabel gives the field's name, then ' on ', then the state's label.", () => {
  same("the label", ensemble.positionLabel(at("f:dm"), [wizard()[2]]), "Decision-maker on Step 2 of 3 · Qualification");
});
test("label-rows", "positionLabel gives the field's name without marker.", () => {
  const rows = stateOf("a", [el("f:q2", "Quantity (line 2)"), el("f:q3", "Quantity (line 3)")], { heading: "Items" });
  same("the label", ensemble.positionLabel(at("f:q2"), [rows]), "Quantity on Items");
});

// ── Members ──
area = "members";

const modelIds = (report: EnsembleReport) => report.members.filter((m) => m.kind === "model").map((m) => m.id);
test("members-order", "Members, in this order: rules, rules:names, rules:options, the models in the order given, decision.", async () => {
  const { report } = await mappingJob({}, {}, { models: [modelC, modelA, modelB], decider: deciderOf({}) });
  same("the members", report.members.map((m) => `${m.kind} ${m.id}`), ["rules rules", "rules rules:names", "rules rules:options", `model ${C}`, `model ${A}`, `model ${B}`, "decision decision"]);
});
test("members-no-decider", "The decision model is a member when a Decider is given.", async () => {
  for (const decider of [undefined, null]) {
    const { report } = await mappingJob({}, {}, { decider });
    yes("no member decision", !report.members.some((m) => m.kind === "decision" || m.id === "decision"), report.members.map((m) => m.id));
  }
});
test("members-model-id", "A model's id is model:<provider>/<model>, or model:<provider>#<place in the list> when the status names no model.", async () => {
  const { report, asked } = await objectiveJob({}, OBJECTIVE, { models: [modelA, { configured: true, provider: "local" }] });
  same("the model members", modelIds(report), [A, "model:local#2"]);
  same("the members asked", asked.map((a) => a.id), [A, "model:local#2"]);
});
test("members-names", "A member's report has the provider and the model as the status gives them.", async () => {
  const { report } = await objectiveJob({}, OBJECTIVE, { models: [modelA, { configured: true, provider: "local" }] });
  same("the first", [memberOf(report, A).provider, memberOf(report, A).model], ["claude", "alpha"]);
  same("the second", [memberOf(report, "model:local#2").provider, memberOf(report, "model:local#2").model ?? null], ["local", null]);
});
test("members-not-configured", "An entry with configured: false is not a member.", async () => {
  const { report, asked } = await objectiveJob({}, OBJECTIVE, { models: [{ ...modelA, configured: false }, modelB] });
  same("the model members", modelIds(report), [B]);
  same("the members asked", asked.map((a) => a.id), [B]);
});
test("members-rules-provider", "An entry whose provider stands for the rules is not a member.", async () => {
  const { report, asked } = await objectiveJob({}, OBJECTIVE, { models: [{ configured: true, provider: "heuristic" }, { configured: true, provider: "none", model: "x" }, modelB] });
  same("the model members", modelIds(report), [B]);
  same("the members asked", asked.map((a) => a.id), [B]);
});
test("members-duplicate", "A second entry with the same id is ignored, also when models are counted against maxMembers.", async () => {
  const { report, asked } = await objectiveJob({}, OBJECTIVE, { models: [modelA, { ...modelA }, modelB], budget: { maxMembers: 2 } });
  same("the model members", modelIds(report), [A, B]);
  same("the members asked", sorted(asked.map((a) => a.id)), sorted([A, B]));
});
test("members-same-provider", "Two models of one provider have two ids and are two members.", async () => {
  const { asked } = await objectiveJob({}, OBJECTIVE, { models: [modelA, { ...modelA, model: "delta" }] });
  same("the members asked", sorted(asked.map((a) => a.id)), sorted([A, "model:claude/delta"]));
});
test("members-none", "Without a model the rule readers are still members and answer the mapping job.", async () => {
  const { report, asked } = await mappingJob({}, {}, { models: [] });
  same("the members", report.members.map((m) => m.id), ["rules", "rules:names", "rules:options"]);
  same("the calls", asked.length, 0);
  for (const m of report.members) same(m.id, m.jobs.mapFields?.status, "answered");
});

// ── The injected call ──
area = "call";

test("call-objective-request", "request is the protocol's own request for the job.", async () => {
  const { asked } = await objectiveJob({ [A]: reads(), [B]: reads() });
  same("the requests", asked.map((a) => a.request), Array(2).fill({ task: "parseObjective", objectiveText: OBJECTIVE, appName: APP }));
});
test("call-mapping-request", "For mapFields the request is built exactly as RemotePlanner builds it.", async () => {
  const states = [...wizard(), stateOf("s9", [el("f:x", "Extra", "combobox", { options: ["a"], region: "Side", required: true, description: "help", value: "typed" })], { route: "/app/cases" })];
  const parsed = await rulesParse(OBJECTIVE);
  let sent: unknown;
  const real = globalThis.fetch;
  (globalThis as { fetch: unknown }).fetch = async (_url: unknown, init?: { body?: string }) => {
    sent = JSON.parse(init?.body ?? "null");
    return new Response("{}", { status: 503 });
  };
  try {
    await new remote.RemotePlanner("claude", "/api/planner", 2_000).inferWorkflow({ parsed, states, graph: createGraph("g"), startUrl: "/app" });
  } finally {
    globalThis.fetch = real;
  }
  premise("RemotePlanner sent a request", Boolean(sent));
  const { asked } = await mappingJob({}, { parsed, states });
  same("the requests", asked.map((a) => a.request), [sent, sent]);
});
test("call-parsed-in-request", "No member's answer is in another member's request: what the objective job returned goes out as the rules read it.", async () => {
  const flagged = modelReq("An amount recorded", { judgment: true });
  const alpha = reads({ title: "From alpha", requirements: [flagged], policyConstraints: ["Reps create a qualified opportunity"] });
  const { asked, parsed } = await bothJobs({ [A]: { ...alpha, ...maps([]) } });
  const requests = asked.filter((a) => a.task === "mapFields").map((a) => a.request as Extract<PlannerRequest, { task: "mapFields" }>);
  same("the number of mapping requests, the title, the flag and the constraints", [requests.length, parsed.title, parsed.requirements[2].judgment, parsed.policyConstraints.length], [2, "From alpha", true, 2]);
  const base = await rulesParse(OBJECTIVE);
  for (const r of requests) same("parsed", r.parsed, base);
});
test("call-parsed-stored", "Value for value: also when the parse was stored and read again, with its keys in another order.", async () => {
  const set = plannerWith({ [A]: reads({ title: "From alpha" }) });
  const parsed = await read(set.planner);
  const stored = Object.fromEntries(Object.entries(JSON.parse(JSON.stringify(parsed)) as ParsedObjective).reverse()) as unknown as ParsedObjective;
  await plan(set.planner, stored);
  same("parsed", set.asked.filter((a) => a.task === "mapFields").map((a) => (a.request as { parsed?: ParsedObjective }).parsed), Array(2).fill(await rulesParse(OBJECTIVE)));
});
test("call-parsed-other", "Any other parse goes into the request as it is.", async () => {
  const set = plannerWith({ [A]: reads({ title: "From alpha" }) });
  const parsed = { ...(await read(set.planner)), population: "Edited by a person" };
  await plan(set.planner, parsed);
  for (const a of set.asked.filter((x) => x.task === "mapFields")) same("parsed", (a.request as { parsed?: ParsedObjective }).parsed, parsed);
});
test("call-parsed-models-list", "When the rules found no list, the list in force is the one a person accepted; no member is told of another's flags or words.", async () => {
  const set = plannerWith({ [A]: reads({ title: "SECRET-OF-ALPHA", requirements: [modelReq("Cargo weight noted", { judgment: true }), modelReq("Budget approved")] }) });
  const prose = await read(set.planner, PROSE);
  same("the list before anybody accepted one", prose.requirements, []);
  const [{ requirements }] = set.planner.takeEnsemble().proposals!;
  const parsed = await set.planner.resume({ objectiveText: PROSE, appName: "App" }, { ...(await rulesParse(PROSE)), requirements: requirements.map((r) => ({ ...r, judgment: r.text === "Budget approved" })) }, { items: [{ id: "judgment:r1", kind: "judgment", job: "parseObjective", subject: "r1", answers: [{ member: A, answer: "judgment", counted: true }], outcome: "single", applied: "judgment" }] });
  await plan(set.planner, parsed);
  yes("nothing else of a model in the request", !text(set.asked.filter((a) => a.task === "mapFields").map((a) => a.request)).includes("SECRET-OF-ALPHA"));
  const sent = (set.asked.find((a) => a.task === "mapFields")?.request as { parsed: ParsedObjective }).parsed;
  same("the list and the flags", sent.requirements.map((r) => [r.id, r.text, r.judgment]), [["r1", "Cargo weight noted", false], ["r2", "Budget approved", true]]);
  same("the flags of the parse", parsed.requirements.map((r) => r.judgment), [true, true]);
});
test("call-same-request", "Every model gets the same request: no member's answer is in another member's request.", async () => {
  const { asked } = await bothJobs({ [A]: { ...reads({ requirements: [modelReq("SECRET-OF-ALPHA")] }), ...maps([{ ...mapping("r4", "s1", "f:name"), rationale: "SECRET-OF-ALPHA" }]) } }, { models: THREE });
  for (const task of ["parseObjective", "mapFields"]) {
    const texts = asked.filter((a) => a.task === task).map((a) => text(a.request));
    same(`requests, and different ones, for ${task}`, [texts.length, new Set(texts).size], [3, 1]);
  }
  yes("nothing of one member's answer in a request", !text(asked.map((a) => a.request)).includes("SECRET-OF-ALPHA"));
});
test("call-request-changed", "No member's answer is in another member's request, also when a member writes into the request it was handed.", async () => {
  const vandal: Answer = (request) => {
    const r = request as { objectiveText?: string; parsed?: ParsedObjective; states?: { fields: unknown[] }[] };
    try {
      if (r.parsed) r.parsed.requirements.length = 0;
      if (r.states) r.states.forEach((s) => (s.fields.length = 0));
      if (r.objectiveText) r.objectiveText = "changed by alpha";
    } catch {
      // A frozen request is as good.
    }
    return Promise.resolve({ ok: false, error: "planner timed out" });
  };
  const { asked, wf } = await bothJobs({ [A]: { parseObjective: vandal, mapFields: vandal }, [B]: maps([]) });
  same("the objective beta was handed", (asked.find((a) => a.id === B)?.request as { objectiveText?: string }).objectiveText, OBJECTIVE);
  const forB = asked.find((a) => a.id === B && a.task === "mapFields")?.request as Extract<PlannerRequest, { task: "mapFields" }>;
  same("the requirements and fields beta was handed", [forB.parsed.requirements.length, forB.states.map((s) => s.fields.length)], [4, [2, 2]]);
  same("the plan", wf.steps, (await rulesPlan(await rulesParse(OBJECTIVE), wizard())).steps);
});
test("call-member", "The call is handed the member's id, provider, model and place in the list, and nothing else about it.", async () => {
  const secret = { ...modelA, apiKey: "sk-exam", baseUrl: "http://10.0.0.7" } as ModelStatus;
  const { asked } = await objectiveJob({}, OBJECTIVE, { models: [secret, { configured: true, provider: "local" }] });
  same("the members", asked.map((a) => a.member), [{ id: A, provider: "claude", model: "alpha", place: 1 }, { id: "model:local#2", provider: "local", place: 2 }]);
});
test("call-signal", "The call is handed an AbortSignal that is not aborted when the call goes out.", async () => {
  let live: unknown;
  const look: Answer = async (_r, signal) => {
    live = signal instanceof AbortSignal && !signal.aborted;
    return { ok: true, result: reading() };
  };
  await objectiveJob({ [A]: { parseObjective: look } });
  same("a live signal", live, true);
});
test("call-together", "The models of one job are asked at the same time.", async () => {
  let arrived = 0;
  const gate = held();
  const meet: Answer = () => {
    arrived += 1;
    if (arrived === 3) gate.release(null);
    return gate.promise.then(() => ({ ok: true, result: reading() }));
  };
  const { report } = await objectiveJob({ [A]: { parseObjective: meet }, [B]: { parseObjective: meet }, [C]: { parseObjective: meet } }, OBJECTIVE, { models: THREE, callDeadlineMs: 1_500 });
  same("what became of the three", [A, B, C].map((id) => fate(report, id, "parseObjective")), Array(3).fill("answered"));
});
test("call-once", "No reader is asked twice about the same job.", async () => {
  const { asked } = await bothJobs({ [A]: { parseObjective: refuse("planner timed out"), mapFields: ok("nonsense") } });
  same("the calls", sorted(asked.map((a) => `${a.id} ${a.task}`)), sorted([`${A} parseObjective`, `${B} parseObjective`, `${A} mapFields`, `${B} mapFields`]));
});
test("call-schema", "result is validated against the protocol schema of the job; one that does not match is a failure with that reason.", async () => {
  const { report, parsed } = await objectiveJob({ [A]: { parseObjective: ok({ ...reading(), confidence: "high" }) } });
  same("alpha", fate(report, A, "parseObjective"), "failed, answer did not match the schema");
  same("the parse", parsed, await rulesParse(OBJECTIVE));
});
test("call-route-errors", "error is copied into a record when it is one of the route's own error texts.", async () => {
  for (const known of ["planner timed out", "planner provider rate limited", "daily planner budget reached", "invalid planner request"]) {
    const { report, planner } = await objectiveJob({ [A]: { parseObjective: refuse(known) } }, OBJECTIVE, { models: [modelA] });
    same("alpha", fate(report, A, "parseObjective"), `failed, ${known}`);
    same("the record", planner.takeCalls().map((c) => c.fallbackReason), [known]);
  }
});
test("call-foreign-error", "error is copied only when it is one of the route's own error texts; any other is 'call failed'.", async () => {
  for (const foreign of ["Bearer sk-exam was refused", "planner timed out for sk-exam", "PLANNER TIMED OUT", ""]) {
    const { report, planner } = await objectiveJob({ [A]: { parseObjective: refuse(foreign) } }, OBJECTIVE, { models: [modelA] });
    same("alpha", fate(report, A, "parseObjective"), "failed, call failed");
    same("the record", planner.takeCalls().map((c) => c.fallbackReason), ["call failed"]);
  }
});
test("call-route-errors-exported", "ROUTE_ERRORS is exported from planner/remote.ts, with the texts it has.", () => {
  const list = (remote as Record<string, unknown>).ROUTE_ERRORS;
  same("the list", list, ["planner timed out", "planner provider error", "planner provider rate limited", "planner output failed validation", "planner not configured", "rate limit exceeded", "daily planner budget reached", "usage store unavailable", "request origin not allowed", "request body too large", "invalid planner request", "member not in the ensemble"]);
});
test("call-meta", "meta is read for the token count, the reported model name and the attempts only; provider and model are the member's own and the time is the one measured.", async () => {
  const meta = { provider: "grok", model: "other", modelReported: "alpha-2027", latencyMs: 1234, attempts: 2, ...usage(70, 30) };
  const { planner, report } = await objectiveJob({ [A]: { parseObjective: ok(reading(), meta) } }, OBJECTIVE, { models: [modelA] });
  same("tokens", [report.budget.tokens, jobOf(report, A, "parseObjective")?.tokens], [100, 100]);
  same("the record", planner.takeCalls(), [{ at: 1_000_000, task: "parseObjective", provider: "claude", model: "alpha", modelReported: "alpha-2027", latencyMs: 0, inputTokens: 70, outputTokens: 30, attempts: 2 }]);
});
test("call-model-reported", "modelReported is kept only when it is a plain model id.", async () => {
  for (const [modelReported, kept] of [["org/alpha-2", "org/alpha-2"], ["https://10.0.0.8:8080/v1", undefined], ["10.0.0.8:8080", undefined], ["/srv/models/alpha.gguf", undefined], ["sk-secret", undefined], ["two words", undefined], ["", undefined], [7, undefined]] as const) {
    const { planner } = await objectiveJob({ [A]: { parseObjective: ok(reading(), { modelReported }) } }, OBJECTIVE, { models: [modelA] });
    same(String(modelReported), planner.takeCalls()[0].modelReported, kept);
  }
});
test("call-meta-odd", "meta is read leniently: an odd meta does not spoil a good answer.", async () => {
  for (const meta of [42, "meta", [], null, { provider: 7, latencyMs: -1, usage: "many" }, { usage: { inputTokens: -5, outputTokens: 1.5 } }]) {
    const { report, parsed } = await objectiveJob({ [A]: { parseObjective: ok(reading(), meta) } }, OBJECTIVE, { models: [modelA] });
    same(`alpha with meta ${text(meta)}`, [fate(report, A, "parseObjective"), parsed.title], ["answered", "Model title"]);
  }
});
test("call-meta-on-failure", "A failed reply's meta is read too, for the record and the token count.", async () => {
  const { planner, report } = await objectiveJob({ [A]: { parseObjective: refuse("planner timed out", { model: "alpha", ...usage(40, 2) }) } }, OBJECTIVE, { models: [modelA] });
  same("tokens", report.budget.tokens, 42);
  const [record] = planner.takeCalls();
  same("the record", [record.model, record.inputTokens, record.outputTokens, record.fallbackReason], ["alpha", 40, 2, "planner timed out"]);
});

// ── Budget ──
area = "budget";

const LIMITS = { maxMembers: 5, maxRounds: 1, maxDepth: 1, maxCalls: 10, maxTokens: 60_000, maxWallClockMs: 2 * REMOTE_DEADLINE_MS + 4_000 };
const many = (n: number): ModelStatus[] => Array.from({ length: n }, (_, i) => ({ configured: true, provider: "local", model: `m${i + 1}` }));
const nth = (n: number) => `model:local/m${n}`;
const REQUEST = { task: "parseObjective", objectiveText: OBJECTIVE, appName: APP };
const badBudget = (over: EnsembleOptions["budget"]) => {
  try {
    plannerWith({}, { budget: over });
  } catch (e) {
    return e instanceof RangeError ? "RangeError" : `another error: ${String(e)}`;
  }
  return "no error";
};

test("budget-default", "DEFAULT_ENSEMBLE_BUDGET has the values of the brief, and is the limit when no budget is given.", async () => {
  same("the default", ensemble.DEFAULT_ENSEMBLE_BUDGET, LIMITS);
  same("the limit in the report", (await objectiveJob({})).report.budget.limit, LIMITS);
});
test("budget-override", "options.budget overrides single values.", async () => {
  same("the limit in the report", (await objectiveJob({}, OBJECTIVE, { budget: { maxCalls: 7 } })).report.budget.limit, { ...LIMITS, maxCalls: 7 });
});
test("budget-rounds", "maxRounds and maxDepth other than 1 throw a RangeError in the constructor.", () => {
  for (const over of [{ maxRounds: 2 }, { maxRounds: 0 }, { maxDepth: 2 }, { maxDepth: 0 }]) same(text(over), badBudget(over), "RangeError");
  same("1 and 1", badBudget({ maxRounds: 1, maxDepth: 1 }), "no error");
});
test("budget-not-whole", "A value that is not a whole number throws a RangeError in the constructor.", () => {
  for (const key of ["maxMembers", "maxCalls", "maxTokens", "maxWallClockMs"]) for (const v of [1.5, Number.NaN, Number.POSITIVE_INFINITY]) same(`${key} ${v}`, badBudget({ [key]: v }), "RangeError");
});
test("budget-negative", "A negative value throws a RangeError in the constructor; 0 does not.", () => {
  for (const key of ["maxMembers", "maxCalls", "maxTokens", "maxWallClockMs"]) {
    same(`${key} -1`, badBudget({ [key]: -1 }), "RangeError");
    same(`${key} 0`, badBudget({ [key]: 0 }), "no error");
  }
});
test("budget-members-1", "maxMembers reached exactly: five models are all asked.", async () => {
  const { asked } = await objectiveJob({}, OBJECTIVE, { models: many(5) });
  same("the members asked", sorted(asked.map((a) => a.id)), [1, 2, 3, 4, 5].map(nth));
});
test("budget-members-2", "Models beyond maxMembers are members that are never asked (dropped, budget: members).", async () => {
  const { report, asked } = await bothJobs({}, { models: many(6), budget: { maxCalls: 50 } });
  same("the sixth model", [fate(report, nth(6), "parseObjective"), fate(report, nth(6), "mapFields")], Array(2).fill("dropped, budget: members"));
  yes("no call to the sixth", !asked.some((a) => a.id === nth(6)));
  same("the calls", asked.length, 10);
});
test("budget-members-3", "maxMembers counts models only: rule readers and the decision model take part beside it.", async () => {
  const { report, asked } = await mappingJob({ [A]: maps([]) }, {}, { budget: { maxMembers: 1 }, decider: deciderOf({}) });
  same("the members asked", asked.map((a) => a.id), [A]);
  same("the readers and the decision model", ["rules", "rules:names", "rules:options", "decision"].map((id) => fate(report, id, "mapFields")), Array(4).fill("answered"));
});
test("budget-calls-1", "maxCalls reached exactly over both jobs: every call is made.", async () => {
  const { asked, report } = await bothJobs({}, { budget: { maxCalls: 4 } });
  same("the calls", [asked.length, report.budget.calls], [4, 4]);
});
test("budget-calls-2", "A call beyond maxCalls, counted over both jobs, is not made: dropped, budget: calls; who is asked is decided in member order.", async () => {
  const good = { ...reads(), ...maps([]) };
  const { askedFor, report } = await bothJobs({ [A]: good, [B]: good }, { budget: { maxCalls: 3 } });
  same("asked in the mapping job", askedFor("mapFields"), [A]);
  same("beta", [fate(report, B, "parseObjective"), fate(report, B, "mapFields")], ["answered", "dropped, budget: calls"]);
  same("calls", report.budget.calls, 3);
});
test("budget-calls-3", "Who is asked is decided before a job's calls go out: a call that fails frees no place for the next member.", async () => {
  const { asked, report } = await objectiveJob({ [A]: { parseObjective: refuse("planner timed out") }, [B]: reads() }, OBJECTIVE, { budget: { maxCalls: 1 } });
  same("the members asked", asked.map((a) => a.id), [A]);
  same("beta", fate(report, B, "parseObjective"), "dropped, budget: calls");
});
test("budget-calls-4", "With maxCalls 0 no model is asked and the parse is the rules' own.", async () => {
  const { asked, report, parsed, waits } = await objectiveJob({ [A]: reads() }, OBJECTIVE, { budget: { maxCalls: 0 } });
  same("calls, waits and alpha", [asked.length, waits.length, fate(report, A, "parseObjective")], [0, 0, "dropped, budget: calls"]);
  same("the parse", parsed, await rulesParse(OBJECTIVE));
});
test("budget-tokens-1", "A job starts no model call when the tokens used so far are at maxTokens: dropped, budget: tokens.", async () => {
  const { askedFor, report } = await bothJobs({ [A]: { parseObjective: ok(reading(), usage(60, 40)) } }, { models: [modelA], budget: { maxTokens: 100 } });
  same("asked in the mapping job", askedFor("mapFields"), []);
  same("alpha and the tokens", [fate(report, A, "mapFields"), report.budget.tokens], ["dropped, budget: tokens", 100]);
});
test("budget-tokens-2", "One token below maxTokens the job's calls are made.", async () => {
  const { askedFor } = await bothJobs({ [A]: { parseObjective: ok(reading(), usage(60, 39)) } }, { models: [modelA], budget: { maxTokens: 100 } });
  same("asked in the mapping job", askedFor("mapFields"), [A]);
});
test("budget-tokens-3", "When meta does not report both counts, tokens are a quarter of the characters of request and result, each rounded up.", async () => {
  const result = reading({ title: "x".repeat(101) });
  const expected = Math.ceil(JSON.stringify(REQUEST).length / 4) + Math.ceil(JSON.stringify(result).length / 4);
  for (const meta of [undefined, { usage: { inputTokens: 5 } }, { usage: { outputTokens: 5 } }]) {
    const { report } = await objectiveJob({ [A]: { parseObjective: ok(result, meta) } }, OBJECTIVE, { models: [modelA] });
    same(`tokens with meta ${text(meta)}`, [report.budget.tokens, jobOf(report, A, "parseObjective")?.tokens], [expected, expected]);
  }
});
test("budget-tokens-4", "Counts of 0 that are reported are reported: they are not estimated.", async () => {
  const { report } = await objectiveJob({ [A]: { parseObjective: ok(reading(), usage(0, 0)) } }, OBJECTIVE, { models: [modelA] });
  same("tokens", report.budget.tokens, 0);
});
test("budget-tokens-5", "The tokens of every call are added up, a failed one's as well, each count no larger than its text can hold.", async () => {
  const { report } = await bothJobs({ [A]: { parseObjective: ok(reading(), usage(1, 2)), mapFields: ok(NOTHING, usage(10, 20)) }, [B]: { parseObjective: refuse("planner timed out", usage(100, 200)), mapFields: ok("odd", usage(1000, 2000)) } });
  // Of the refused call there is no answer, and the answer "odd" is five characters with its quotes.
  same("tokens", report.budget.tokens, 1 + 2 + 10 + 20 + 100 + 2 + 1000 + 5);
});
test("budget-tokens-6", "A call without a result counts its request and JSON.stringify of an empty result.", async () => {
  const { report } = await objectiveJob({ [A]: { parseObjective: refuse("planner timed out") } }, OBJECTIVE, { models: [modelA] });
  same("tokens", report.budget.tokens, Math.ceil(JSON.stringify(REQUEST).length / 4) + 1);
});
test("budget-tokens-7", "An answer of a megabyte uses up the tokens, and the next job asks no model.", async () => {
  const { report, askedFor } = await bothJobs({ [A]: { parseObjective: ok(reading({ title: "word ".repeat(210_000) })) } }, { models: [modelA] });
  yes("more than 260,000 tokens", report.budget.tokens > 260_000, report.budget.tokens);
  same("asked in the mapping job", askedFor("mapFields"), []);
  same("alpha", fate(report, A, "mapFields"), "dropped, budget: tokens");
});

// ── Time ──
area = "deadlines";

/** Alpha takes `first` and then `second` milliseconds by the injected clock, which moves on by `between` between the jobs. */
async function timed(first: number, second: number, over: Over = {}, between = 0) {
  const clock = { t: 1_000_000 };
  const taking = (ms: number, result: unknown): Answer => async () => {
    await sleep(1);
    clock.t += ms;
    return { ok: true, result, meta: usage(1, 1) };
  };
  const set = plannerWith({ [A]: { parseObjective: taking(first, reading()), mapFields: taking(second, NOTHING) } }, { models: [modelA], callDeadlineMs: undefined, now: () => clock.t, ...over });
  const parsed = await read(set.planner);
  clock.t += between;
  await plan(set.planner, parsed);
  return { ...set, report: set.planner.takeEnsemble() };
}
test("time-waited", "The time counted is the time spent waiting for members, added over both jobs, by the injected clock.", async () => {
  same("waitedMs", (await timed(500, 700)).report.budget.waitedMs, 1_200);
});
test("time-between", "Discovery lies between the jobs and does not count.", async () => {
  const { report, waits } = await timed(500, 700, {}, 10_000_000);
  same("waitedMs and alpha", [report.budget.waitedMs, fate(report, A, "mapFields")], [1_200, "answered"]);
  same("the second deadline", waits[2]?.deadlineMs, REMOTE_DEADLINE_MS);
});
test("time-parallel", "Models asked at the same time are waited for once: the time counted is not the sum of their latencies.", async () => {
  const clock = { t: 1_000_000 };
  const until = (t: number): Answer => async () => {
    await sleep(1);
    clock.t = Math.max(clock.t, t);
    return { ok: true, result: reading() };
  };
  const { report } = await objectiveJob({ [A]: { parseObjective: until(1_000_400) }, [B]: { parseObjective: until(1_000_300) } }, OBJECTIVE, { now: () => clock.t });
  same("waitedMs", report.budget.waitedMs, 400);
});
test("time-nothing-left", "With nothing left of maxWallClockMs no model is asked: dropped, budget: time.", async () => {
  const { report, asked, waits } = await timed(1_000, 5, { budget: { maxWallClockMs: 1_000 } });
  same("alpha", fate(report, A, "mapFields"), "dropped, budget: time");
  same("calls and waits", [asked.length, waits.length], [1, 2]);
});
test("time-little-left", "A job's deadline is what is left of maxWallClockMs when that is smaller.", async () => {
  const { asked, waits } = await timed(4_000, 5, { budget: { maxWallClockMs: 5_000 } });
  same("calls", asked.length, 2);
  same("the deadlines", [waits[0]?.deadlineMs, waits[2]?.deadlineMs], [5_000, 1_000]);
});
test("time-zero", "With maxWallClockMs 0 no model is asked at all.", async () => {
  const { asked, report } = await objectiveJob({}, OBJECTIVE, { budget: { maxWallClockMs: 0 } });
  same("calls and alpha", [asked.length, fate(report, A, "parseObjective")], [0, "dropped, budget: time"]);
});
test("time-default-deadline", "The default of callDeadlineMs is REMOTE_DEADLINE_MS.", async () => {
  const { waits } = await objectiveJob({ [A]: reads() }, OBJECTIVE, { callDeadlineMs: undefined });
  same("the deadline", waits[0]?.deadlineMs, REMOTE_DEADLINE_MS);
});
test("deadline-abandon", "A call that has not settled at the job's deadline is abandoned: its signal is aborted, the member is failed with 'no answer in time', and the job goes on with the members that answered.", async () => {
  const { report, parsed, asked, planner } = await objectiveJob({ [A]: { parseObjective: never }, [B]: reads({ title: "Beta's title" }) }, OBJECTIVE, { callDeadlineMs: 60 });
  same("alpha and beta", [fate(report, A, "parseObjective"), fate(report, B, "parseObjective")], ["failed, no answer in time", "answered"]);
  same("the signal", asked.find((a) => a.id === A)?.signal.aborted, true);
  same("the title", parsed.title, "Beta's title");
  same("the records", planner.takeCalls().map((c) => `${c.provider} ${c.fallbackReason ?? "used"}`).sort(), ["claude no answer in time", "openai used"]);
});
test("deadline-real-clock", "The deadline holds without an injected clock too.", async () => {
  const started = Date.now();
  const { report } = await objectiveJob({ [A]: { parseObjective: never }, [B]: { parseObjective: never } }, OBJECTIVE, { callDeadlineMs: 80, now: undefined });
  same("both", [A, B].map((id) => fate(report, id, "parseObjective")), Array(2).fill("failed, no answer in time"));
  yes("a job that waits for its deadline, not less", Date.now() - started >= 70, Date.now() - started);
});
test("deadline-mapping", "The mapping job too returns with a call that never settles, and the plan is the rules' own.", async () => {
  const { report, wf, plain } = await mappingJob({ [A]: { mapFields: never } }, {}, { models: [modelA], callDeadlineMs: 60 });
  same("alpha", fate(report, A, "mapFields"), "failed, no answer in time");
  same("the steps", wf.steps, plain.steps);
});
test("deadline-abort-rejects", "A call that rejects because its signal was aborted had no answer in time.", async () => {
  const obedient: Answer = (_r, signal) => new Promise((_resolve, reject) => signal.addEventListener("abort", () => reject(new Error("The operation was aborted"))));
  const { report } = await objectiveJob({ [A]: { parseObjective: obedient } }, OBJECTIVE, { models: [modelA], callDeadlineMs: 60 });
  same("alpha", fate(report, A, "parseObjective"), "failed, no answer in time");
});
test("deadline-late-reply", "A reply that arrives after the deadline changes nothing and is recorded nowhere.", async () => {
  const late = held();
  const { planner, parsed, report } = await objectiveJob({ [A]: { parseObjective: late.answer }, [B]: reads() }, OBJECTIVE, { callDeadlineMs: 60 });
  const before = [text(parsed), text(report)];
  same("the records", planner.takeCalls().length, 2);
  late.release({ ok: true, result: reading({ title: "Too late" }), meta: usage(5_000, 5_000) });
  await sleep(30);
  same("parse and report", [text(parsed), text(planner.takeEnsemble())], before);
  same("new records", planner.takeCalls(), []);
});
test("deadline-late-reply-next-job", "A reply to the objective job that arrives during the mapping job changes nothing there either.", async () => {
  const late = held();
  const second: Answer = async () => {
    late.release({ ok: true, result: reading({ title: "Too late" }), meta: usage(9, 9) });
    await sleep(10);
    return { ok: true, result: NOTHING, meta: usage(1, 1) };
  };
  const { planner } = plannerWith({ [A]: { parseObjective: late.answer, mapFields: second } }, { models: [modelA], callDeadlineMs: 400 });
  const parsed = await read(planner);
  const tokens = planner.takeEnsemble().budget.tokens;
  await plan(planner, parsed);
  const report = planner.takeEnsemble();
  same("alpha in both jobs", [fate(report, A, "parseObjective"), fate(report, A, "mapFields")], ["failed, no answer in time", "answered"]);
  same("the tokens the mapping job added", report.budget.tokens - tokens, 2);
  same("the records", planner.takeCalls().length, 2);
});
test("deadline-late-rejection", "A call that rejects after the deadline changes nothing, and no promise is left unhandled.", async () => {
  const late = held();
  const { planner, report } = await objectiveJob({ [A]: { parseObjective: late.answer } }, OBJECTIVE, { models: [modelA], callDeadlineMs: 50 });
  late.fail(new Error("too late to matter"));
  await sleep(30);
  same("the report", planner.takeEnsemble(), report);
});
test("deadline-each-job", "A failure in one job says nothing about the next: each job asks every member the budget allows.", async () => {
  const { askedFor, report } = await bothJobs({ [A]: { parseObjective: never, ...maps([]) }, [B]: { parseObjective: () => Promise.reject(new Error("down")), ...maps([]) } }, { callDeadlineMs: 60 });
  same("asked in the mapping job", sorted(askedFor("mapFields")), sorted([A, B]));
  same("both in the mapping job", [A, B].map((id) => fate(report, id, "mapFields")), ["answered", "answered"]);
});

// ── The objective job ──
area = "objective";

const judged = (report: EnsembleReport, id: string) => {
  const i = itemOf(report, `judgment:${id}`);
  return `${i.outcome}: ${sorted(i.answers.map((a) => a.member)).join(", ")}`;
};
const constraintItems = (report: EnsembleReport) => report.items.filter((i) => i.kind === "constraint");
/** An objective with this list. */
const listed = (...items: string[]) => `I want clerks to create a shipment record.\n${items.map((x, i) => `${i + 1}. ${x}`).join("\n")}`;
const flag = (wording: string) => modelReq(wording, { judgment: true });

test("objective-no-models", "With no model the result is the rules' own parse, value for value.", async () => {
  for (const o of [OBJECTIVE, PROSE]) same("the parse", (await objectiveJob({}, o, { models: [] })).parsed, await rulesParse(o));
});
test("objective-no-answer", "With no answering model the result is the rules' own parse, value for value.", async () => {
  const { parsed } = await objectiveJob({ [A]: { parseObjective: ok({ ...reading(), title: 5 }) }, [B]: { parseObjective: refuse("planner timed out") } });
  same("the parse", parsed, await rulesParse(OBJECTIVE));
});
test("objective-list-kept", "The rules found requirements: the list is theirs, with ids, wording and expectations unchanged.", async () => {
  const base = await rulesParse(OBJECTIVE);
  for (const n of [4, 6]) {
    const theirs = Array.from({ length: n }, (_, i) => modelReq(`Other wording ${i}`, { id: `z${i}`, expectation: { fieldHint: "elsewhere" }, kind: "policy" }));
    same(`with a list of ${n}`, (await objectiveJob({ [A]: reads({ requirements: theirs }) })).parsed.requirements, base.requirements);
  }
});
test("objective-align-position", "A model's list is aligned by text alone: never by position, and never by id.", async () => {
  const theirs = [modelReq("w"), modelReq("x"), flag("Entirely different"), modelReq("z")];
  for (const requirements of [theirs, theirs.map((r, i) => ({ ...r, id: `r${i + 1}` }))]) {
    const { parsed, report } = await objectiveJob({ [A]: reads({ requirements }) });
    // Point 0.6 of the stage after: a flag on a line that is like none may belong to any requirement no line is like.
    same("no requirement is told from the others", parsed.requirements.map((r) => r.judgment), [true, true, true, true]);
    same("r3", judged(report, "r3"), `single: ${A}`);
    same("what aligned with nothing", itemOf(report, "requirement:unlisted").answers.map((a) => a.answer), ["4 more, 1 of them called a judgment"]);
  }
});
test("objective-align-text", "A list of another length is aligned by text, whatever its order.", async () => {
  const { parsed, report } = await objectiveJob({ [A]: reads({ requirements: [flag("Territory code noted"), modelReq("An amount recorded")] }) });
  same("the flags", parsed.requirements.map((r) => r.judgment), [true, true, false, true]);
  same("r4", judged(report, "r4"), `single: ${A}`);
});
test("objective-align-unlike", "A pair needs a similarity of at least 0.6, and a flag on a line that is like none may belong to any requirement that no line is like (0.6 of the stage after).", async () => {
  premise("the wordings are unlike", similarity("Territory code noted", "Territory map drawn") < 0.6);
  const unflagged = await objectiveJob({ [A]: reads({ requirements: [modelReq("Territory map drawn"), modelReq("Zebra crossing painted")] }) });
  same("the requirements, without a flag", unflagged.parsed.requirements, (await rulesParse(OBJECTIVE)).requirements);
  same("r4, without a flag", judged(unflagged.report, "r4"), "silent: ");
  const { parsed, report } = await objectiveJob({ [A]: reads({ requirements: [flag("Territory map drawn"), flag("Zebra crossing painted"), modelReq("An amount recorded")] }) });
  same("the requirements but for the flags", parsed.requirements.map((r) => ({ ...r, judgment: false })), (await rulesParse(OBJECTIVE)).requirements.map((r) => ({ ...r, judgment: false })));
  same("the flags", parsed.requirements.map((r) => r.judgment), [true, true, false, true]);
  same("r4", judged(report, "r4"), `single: ${A}`);
});
test("objective-align-edge", "A pair at a similarity of exactly 0.6 is aligned.", async () => {
  const wording = "Select value of cargo";
  premise("the similarity is 0.6", similarity(wording, "Select value") === 0.6);
  const { report } = await objectiveJob({ [A]: reads({ requirements: [flag("Select value")] }) }, listed(wording, "Pallet count entered"));
  same("r1", judged(report, "r1"), `single: ${A}`);
});
test("objective-align-one-to-one", "Alignment is one to one: a model's requirement that is like two is the one it is most like.", async () => {
  const [near, exact] = ["Cargo weight noted", "Cargo weight noted twice"];
  premise("the model's requirement is like both", similarity(near, exact) >= 0.6 && similarity(near, exact) < 1);
  const { report } = await objectiveJob({ [A]: reads({ requirements: [flag(exact)] }) }, listed(near, exact));
  same("the flags", ["r1", "r2"].map((id) => judged(report, id)), ["silent: ", `single: ${A}`]);
});
test("objective-align-best-first", "Best pair first: a model's first requirement does not take the place that fits a later one better.", async () => {
  const [x, y, both] = ["Cargo weight", "Cargo weight measured daily noted", "Cargo weight measured"];
  premise("the first is more like x, and like y too", similarity(both, x) > similarity(both, y) && similarity(both, y) >= 0.6);
  const { report } = await objectiveJob({ [A]: reads({ requirements: [flag(both), modelReq(x), modelReq("Zebra")] }) }, listed(x, y));
  same("the flags", ["r1", "r2"].map((id) => judged(report, id)), ["silent: ", `single: ${A}`]);
});
test("objective-align-twice", "One to one: the same requirement twice in a model's list counts once.", async () => {
  const { report, parsed } = await objectiveJob({ [A]: reads({ requirements: [flag("Territory code noted"), flag("Territory code noted")] }) });
  same("r4", judged(report, "r4"), `single: ${A}`);
  same("the number of requirements", parsed.requirements.length, 4);
});
/** The lists that models made of an objective in which the rules found none: who, and each line with the model's flag. */
const proposed = (report: EnsembleReport) => (report.proposals ?? []).map((p) => [p.member, p.requirements.map((r) => [r.id, r.text, r.judgment])]);
test("objective-union-first", "The rules found none: nothing is listed, and a model's list is a proposal, renumbered r1…, with keywords computed again.", async () => {
  const theirs = [modelReq("Contact phone entered", { id: "r7", keywords: ["wrong"], expectation: { fieldHint: "Phone" } }), modelReq("Region set for deal", { id: "r7" })];
  const { parsed, report } = await objectiveJob({ [A]: reads({ requirements: theirs }) }, PROSE);
  same("the requirements", parsed.requirements, []);
  same("the proposal", report.proposals, [{ member: A, requirements: theirs.map((r, i) => ({ ...r, id: `r${i + 1}`, keywords: keywordsOf(r.text) })) }]);
});
test("objective-union-order", "The proposals are in member order, not in the order of the answers.", async () => {
  const slow = held();
  const running = objectiveJob({ [A]: { parseObjective: slow.answer }, [B]: reads({ title: "Beta", requirements: [modelReq("Region set")] }) }, PROSE);
  await sleep(20);
  slow.release({ ok: true, result: reading({ title: "Alpha", requirements: [modelReq("Contact phone entered")] }) });
  const { parsed, report } = await running;
  same("title and proposals", [parsed.title, proposed(report)], ["Alpha", [[A, [["r1", "Contact phone entered", false]]], [B, [["r1", "Region set", false]]]]]);
});
test("objective-union-later", "Nothing is joined: a later model's list is a proposal of its own, like the first or not, with its own words and its own name for the field.", async () => {
  const first = modelReq("Cargo weight noted", { expectation: { fieldHint: "Weight" } });
  const { report } = await objectiveJob({ [A]: reads({ requirements: [first] }), [B]: reads({ requirements: [modelReq("Cargo weight", { expectation: { fieldHint: "Mass" } }), modelReq("Pallet count entered")] }) }, PROSE);
  same("the proposals", report.proposals?.map((p) => p.requirements.map((r) => [r.id, r.text, r.expectation?.fieldHint ?? null])), [[["r1", "Cargo weight noted", "Weight"]], [["r1", "Cargo weight", "Mass"], ["r2", "Pallet count entered", null]]]);
});
test("objective-union-same-length", "Nor when two models' lists have the same length.", async () => {
  const { report } = await objectiveJob({ [A]: reads({ requirements: [modelReq("Cargo weight noted")] }), [B]: reads({ requirements: [flag("Pallet count entered")] }) }, PROSE);
  same("the proposals", proposed(report), [[A, [["r1", "Cargo weight noted", false]]], [B, [["r1", "Pallet count entered", true]]]]);
});
test("objective-union-judgment", "A proposal says what its own model calls a judgment and nobody else's word; nothing of it is a flag of the plan.", async () => {
  const { parsed, report } = await objectiveJob({ [A]: reads({ requirements: [modelReq("Decision-maker identified"), modelReq("Cargo weight noted"), modelReq("Pallet count entered")] }), [B]: reads({ requirements: [flag("Cargo weight noted")] }) }, PROSE);
  same("the flags", proposed(report).map(([, list]) => (list as unknown[][]).map((r) => r[2])), [[false, false, false], [true]]);
  same("the plan's", [parsed.requirements, report.judgment, report.items.filter((i) => i.kind === "judgment")], [[], [], []]);
});
test("objective-union-hint", "needsJudgment is asked over the text and the field hint, also of a list that a person accepted.", async () => {
  const { planner, report } = await objectiveJob({ [A]: reads({ requirements: [modelReq("Named in full", { expectation: { fieldHint: "Economic buyer" } })] }) }, PROSE);
  yes("the rules' word on it", ensemble.wordedAsJudgment(report.proposals![0].requirements[0]), report.proposals);
  const parsed = await planner.resume({ objectiveText: PROSE, appName: "App" }, { ...(await rulesParse(PROSE)), requirements: report.proposals![0].requirements.map((r) => ({ ...r, judgment: ensemble.wordedAsJudgment(r) })) }, report);
  await plan(planner, parsed);
  same("the plan's judgments", planner.takeEnsemble().judgment, ["r1"]);
});
test("objective-judgment-outcomes", "Judgment: agreed with two or more flags, single with one, silent with none.", async () => {
  const wordings = (await rulesParse(OBJECTIVE)).requirements.map((r) => r.text);
  const flags = (...on: boolean[]) => ({ requirements: on.map((j, i) => modelReq(wordings[i], { judgment: j })) });
  const { parsed, report } = await objectiveJob({ [A]: reads(flags(true, false, true, false)), [B]: reads(flags(false, false, true, false)) });
  same("the items", ["r1", "r2", "r3", "r4"].map((id) => judged(report, id)), [`agreed: ${A}, rules`, "single: rules", `agreed: ${A}, ${B}`, "silent: "]);
  same("the flags", parsed.requirements.map((r) => r.judgment), [true, true, true, false]);
});
test("objective-judgment-never-no", "Nobody answers no: a model that does not flag a requirement is not among its answers and takes no flag away.", async () => {
  const none = reads({ requirements: Array.from({ length: 4 }, () => modelReq("w")) });
  const { parsed, report } = await objectiveJob({ [A]: none, [B]: none });
  same("r1", [parsed.requirements[0].judgment, judged(report, "r1")], [true, "single: rules"]);
  for (const i of report.items.filter((x) => x.kind === "judgment")) for (const a of i.answers) same(`an answer of ${i.id}`, a.answer, "judgment");
});
test("objective-judgment-items", "One item judgment:<id> per requirement, in the objective job, with the requirement as its subject.", async () => {
  const { report } = await objectiveJob({}, OBJECTIVE, { models: [] });
  same("the items", sorted(report.items.filter((i) => i.kind === "judgment").map((i) => text([i.id, i.job, i.subject]))), ["r1", "r2", "r3", "r4"].map((id) => text([`judgment:${id}`, "parseObjective", id])));
});
test("objective-constraint-rules", "A constraint the rules listed is stated: it is in the result, single without a second member.", async () => {
  const { parsed, report } = await objectiveJob({ [A]: reads() });
  same("the constraints", parsed.policyConstraints, [RULES_CONSTRAINT]);
  same("the items", constraintItems(report).map((i) => [i.id, i.subject, i.outcome, i.answers.map((a) => a.member)]), [["constraint:1", RULES_CONSTRAINT, "single", ["rules"]]]);
});
test("objective-constraint-agreed", "Two constraints are the same when their similarity is at least 0.6; the rules' wording is used when they have it.", async () => {
  const theirs = "Never paste customer contract terms into notes";
  premise("the two are the same constraint", similarity(theirs, RULES_CONSTRAINT) >= 0.6);
  const { parsed, report } = await objectiveJob({ [A]: reads({ policyConstraints: [theirs] }) });
  same("the constraints", parsed.policyConstraints, [RULES_CONSTRAINT]);
  const [item, ...more] = constraintItems(report);
  same("the items", [more.length, item.outcome, item.answers.map((a) => [a.member, a.answer])], [0, "agreed", [["rules", RULES_CONSTRAINT], [A, theirs]]]);
});
test("objective-constraint-stated", "A model's constraint is stated when at least 60% of its keywords are among those of the objective; the first member's wording is used.", async () => {
  const [mine, theirs] = ["Inbound lead deal open", "Inbound lead deal"];
  const { parsed, report } = await objectiveJob({ [A]: reads({ policyConstraints: [mine] }), [B]: reads({ policyConstraints: [theirs] }) }, PROSE);
  same("the constraints", parsed.policyConstraints, [mine]);
  same("the item", [constraintItems(report).length, itemOf(report, "constraint:1").outcome], [1, "agreed"]);
});
/** A constraint of which `n` of `of` keywords stand in PROSE. */
const partly = (n: number, of: number) => {
  const wording = [...["inbound", "lead", "deal"].slice(0, n), ...["zebra", "quartz", "violet", "walnut"].slice(0, of - n)].join(" ");
  const known = new Set(keywordsOf(PROSE));
  premise(`${n} of ${of} keywords are the objective's`, keywordsOf(wording).length === of && keywordsOf(wording).filter((k) => known.has(k)).length === n);
  return wording;
};
test("objective-constraint-edge", "Exactly 60% of the keywords is stated.", async () => {
  const c = partly(3, 5);
  const { parsed, report } = await objectiveJob({ [A]: reads({ policyConstraints: [c] }) }, PROSE);
  same("the constraints and the outcome", [parsed.policyConstraints, itemOf(report, "constraint:1").outcome], [[c], "single"]);
});
test("objective-constraint-rejected", "One that is not stated is left out, outcome rejected, with the note, and stays in the table with who proposed it.", async () => {
  const c = partly(2, 4);
  const { parsed, report } = await objectiveJob({ [A]: reads(), [B]: reads({ policyConstraints: [c] }) }, PROSE);
  const item = itemOf(report, "constraint:1");
  same("the constraints", parsed.policyConstraints, []);
  same("the item", [item.outcome, item.note, item.subject, item.answers.map((a) => [a.member, a.answer])], ["rejected", "not stated in the objective", c, [[B, c]]]);
});
test("objective-constraint-rejected-by-two", "Two models that propose the same unstated constraint do not make it stated: there is no vote.", async () => {
  const c = "Zebra quartz violet";
  const { parsed, report } = await objectiveJob({ [A]: reads({ policyConstraints: [c] }), [B]: reads({ policyConstraints: [c] }) });
  same("the constraints", parsed.policyConstraints, [RULES_CONSTRAINT]);
  same("the item", [itemOf(report, "constraint:2").outcome, itemOf(report, "constraint:2").answers.map((a) => a.member)], ["rejected", [A, B]]);
});
test("objective-constraint-numbers", "Constraints are numbered from 1 in order of first appearance: the rules' first, then each model's in member order.", async () => {
  const [x, y, z] = ["Zebra quartz violet", "Walnut copper silver", "Marble granite slate"];
  const { report } = await objectiveJob({ [A]: reads({ policyConstraints: [x, y] }), [B]: reads({ policyConstraints: [z, x] }) });
  same("the items", constraintItems(report).map((i) => [i.id, i.subject]), [["constraint:1", RULES_CONSTRAINT], ["constraint:2", x], ["constraint:3", y], ["constraint:4", z]]);
});
test("objective-wording-first", "Title, population and success definition: the first answering model's value. Target behaviour: the rules' own, always.", async () => {
  const { parsed } = await objectiveJob({ [A]: { parseObjective: refuse("planner timed out") }, [B]: reads({ title: "Beta" }), [C]: reads({ title: "Gamma" }) }, OBJECTIVE, { models: THREE });
  same("the wording", [parsed.title, parsed.population, parsed.targetBehavior, parsed.successDefinition], ["Beta", "Model population", (await rulesParse(OBJECTIVE)).targetBehavior, "Model success"]);
});
test("objective-wording-empty", "An empty value is passed over: the next model's is used, else the rules'.", async () => {
  const base = await rulesParse(OBJECTIVE);
  const { parsed } = await objectiveJob({ [A]: reads({ title: "", population: "", targetBehavior: "" }), [B]: reads({ title: "Beta", population: "" }) });
  same("the wording", [parsed.title, parsed.population, parsed.targetBehavior], ["Beta", base.population, base.targetBehavior]);
});
test("objective-hints", "Object hints and entry hints are the rules' own, always, also when they have none.", async () => {
  const base = await rulesParse(OBJECTIVE);
  const prose = await rulesParse(PROSE);
  premise("the rules' hints", base.objectHints.length > 0 && base.entryHints.length > 0 && prose.objectHints.length > 0 && prose.entryHints.length === 0);
  const { parsed } = await objectiveJob({ [A]: reads() });
  same("with the rules' hints", [parsed.objectHints, parsed.entryHints], [base.objectHints, base.entryHints]);
  const second = await objectiveJob({ [A]: reads(), [B]: reads({ entryHints: ["other"] }) }, PROSE);
  same("without an entry hint of the rules", [second.parsed.objectHints, second.parsed.entryHints], [prose.objectHints, []]);
  const item = itemOf(second.report, "reading:entryHints");
  same("the item", [item.kind, item.subject, item.outcome, item.applied ?? null, item.note, item.answers.map((a) => [a.member, a.answer])], ["reading", "entryHints", "rejected", null, "not used: a model's reading does not change where the plan ends", [["rules", ""], [A, "model entry"], [B, "other"]]]);
});
test("objective-confidence", "Confidence is the rules' own, always, and in no item.", async () => {
  for (const confidence of [0.1, 0.95]) {
    const { parsed, report } = await objectiveJob({ [A]: reads({ confidence }) });
    same("the confidence", parsed.confidence, 0.7);
    yes("no item for it", !report.items.some((i) => i.subject === "confidence"), report.items);
  }
});

// ── The mapping job ──
area = "mapping";

const outcomeOf = (report: EnsembleReport, id: string) => itemOf(report, `mapping:${id}`).outcome;
/** The ensemble's plan is the rules' own, step for step. */
const unchanged = (m: { wf: Workflow; plain: Workflow }) => same("the steps", m.wf.steps, m.plain.steps);
const noteOf = (report: EnsembleReport, id: string) => itemOf(report, `mapping:${id}`).note ?? null;
const PUT_BACK = "the plan could not place it there";
const GIVEN_UP = "given up: it would change where the plan ends";

/** Two forms: the rules place r1 on the first without confidence, and a hint for another requirement can make the second win. */
const WEAK_HINT = "Decision-maker owner of the purchase";
const weakReq = (judgment: boolean) => reqOf("r1", "The economic buyer is named", { keywords: ["buyer"], judgment, expectation: { fieldHint: WEAK_HINT } });
const zebra = reqOf("r2", "Zebra");
const CASES = "/app/cases/new";
function twoForms(): DiscoveredState[] {
  const [list] = wizard();
  return [
    list,
    stateOf("s1", [el("f:owner", "Decision owner")], { heading: "Step 1 of 3 · Owner", parentId: "s0" }),
    stateOf("s2", [el("f:remarks", "Remarks")], { heading: "Step 2 of 3 · Remarks", depth: 2, parentId: "s1" }),
    reviewOf("s2"),
    stateOf("s9", [el("f:case", "Case reference"), el("f:topic", "Topic")], { route: CASES, heading: "Case", actions: [button("Send case", true)] }),
  ];
}
const weakPremise = () => {
  const score = requirementFieldScore(weakReq(true), el("f:owner", "Decision owner"));
  premise("the rules place r1 without confidence", score >= 0.3 && score < 0.5);
};
/** The wizard with a field on the list page, where no plan of this form can put a requirement. */
function withFind(): DiscoveredState[] {
  const states = wizard();
  states[0].page.fields.push(el("f:find", "Find"));
  return states;
}

test("mapping-no-models", "Without a model the rule readers answer: agreed where two of them name the rules' own place, and nothing changes.", async () => {
  const m = await mappingJob({}, {}, { models: [] });
  same("the outcomes", ["r1", "r2", "r3", "r4"].map((id) => outcomeOf(m.report, id)), ["agreed", "agreed", "agreed", "silent"]);
  same("who counted", ["r1", "r2", "r3"].map((id) => countedBy(itemOf(m.report, `mapping:${id}`))), [["rules", "rules:names"], ["rules", "rules:options"], ["rules", "rules:names"]]);
  unchanged(m);
});
test("mapping-item", "One item mapping:<id> per field requirement, in the mapping job, whose answers are positions.", async () => {
  const parsed = parsedOf([reqOf("r1", "Amount"), reqOf("r2", "Never share the amount", { kind: "policy" }), reqOf("r3", "Name")]);
  const { report } = await mappingJob({}, { parsed }, { models: [] });
  same("the items", sorted(report.items.filter((i) => i.kind === "mapping").map((i) => text([i.id, i.job, i.subject]))), ["r1", "r3"].map((id) => text([`mapping:${id}`, "mapFields", id])));
  same("the rules' answer for r1", answerOf(itemOf(report, "mapping:r1"), "rules")?.answer, at("f:amount"));
});
test("mapping-rules-confident", "The rules' answer counts when requirementFieldScore(r, field) >= 0.5; one that does not count is listed and decides nothing.", async () => {
  weakPremise();
  const { report } = await mappingJob({}, { parsed: parsedOf([weakReq(false)]), states: twoForms() }, { models: [] });
  const item = itemOf(report, "mapping:r1");
  same("the rules' answer and the outcome", [answerOf(item, "rules")?.answer, answerOf(item, "rules")?.counted, item.outcome], [at("f:owner"), false, "silent"]);
});
test("mapping-rules-judgment", "For a judgment requirement the rules' answer always counts.", async () => {
  weakPremise();
  const { report } = await mappingJob({}, { parsed: parsedOf([weakReq(true)]), states: twoForms() }, { models: [] });
  same("the rules' answer and the outcome", [answerOf(itemOf(report, "mapping:r1"), "rules")?.counted, outcomeOf(report, "r1")], [true, "single"]);
});
test("mapping-names-name-only", "rules:names goes by similarity(hint, field.name) alone, not by the field's description.", async () => {
  const states = wizard();
  states[1].page.fields.push(el("f:misc", "Miscellaneous", "textbox", { description: "Territory code" }));
  const { report } = await mappingJob({}, { states }, { models: [] });
  yes("no counted answer of rules:names for r4", !countedBy(itemOf(report, "mapping:r4")).includes("rules:names"), itemOf(report, "mapping:r4"));
});
test("mapping-names-edge", "rules:names counts at a similarity of exactly 0.6.", async () => {
  const states = wizard();
  states[1].page.fields.push(el("f:cargo", "Select value of cargo"));
  premise("the similarity is 0.6", similarity("Select value", "Select value of cargo") === 0.6);
  const { report } = await mappingJob({}, { states, parsed: parsedOf([reqOf("r1", "Select value")]) }, { models: [] });
  const answer = answerOf(itemOf(report, "mapping:r1"), "rules:names");
  same("the answer", [answer?.answer, answer?.counted], [at("f:cargo"), true]);
});
test("mapping-names-tie", "rules:names counts only when no other position comes within 0.1 of the best; the answer is listed all the same.", async () => {
  const states = wizard();
  states[0].page.fields.push(el("f:amount", "Amount"));
  const { report } = await mappingJob({}, { states }, { models: [] });
  const item = itemOf(report, "mapping:r3");
  same("rules:names counted, and the outcome", [answerOf(item, "rules:names")?.counted, item.outcome], [false, "single"]);
});
test("mapping-names-rows", "Rows of one field are one position, so a second row does not make the best name ambiguous.", async () => {
  const states = wizard();
  states[1].page.fields.push(el("f:q", "Quantity"), el("f:q2", "Quantity (line 2)"));
  const { report } = await mappingJob({}, { states, parsed: parsedOf([reqOf("r1", "Quantity")]) }, { models: [] });
  const answer = answerOf(itemOf(report, "mapping:r1"), "rules:names");
  same("rules:names", [answer?.answer, answer?.counted], [at("f:q"), true]);
});
test("mapping-options-case", "rules:options names the position with a field that offers an accepted value: same text, any case.", async () => {
  const parsed = parsedOf([reqOf("r1", "Zebra stripe", { expectation: { fieldHint: "Zebra stripe", acceptedValues: ["ALLOCATED"] } })]);
  const { report } = await mappingJob({}, { parsed }, { models: [] });
  const answer = answerOf(itemOf(report, "mapping:r1"), "rules:options");
  same("rules:options", [answer?.answer, answer?.counted], [at("f:funding"), true]);
});
test("mapping-options-two", "rules:options counts only when exactly one position offers an accepted value.", async () => {
  const states = wizard();
  states[1].page.fields.push(el("f:state", "Condition", "combobox", { options: ["Approved", "Open"] }));
  const { report } = await mappingJob({}, { states }, { models: [] });
  yes("no counted answer of rules:options for r2", !countedBy(itemOf(report, "mapping:r2")).includes("rules:options"), itemOf(report, "mapping:r2"));
});
test("mapping-options-rows", "Two rows of one field that offer the value are one position.", async () => {
  const states = wizard();
  states[2].page.fields.push(el("f:funding2", "Funding stage (line 2)", "combobox", { options: ["Approved"] }));
  const { report } = await mappingJob({}, { states }, { models: [] });
  same("rules:options", [answerOf(itemOf(report, "mapping:r2"), "rules:options")?.answer, outcomeOf(report, "r2")], [at("f:funding"), "agreed"]);
});
test("mapping-options-none", "rules:options has nothing that counts for a requirement without accepted values.", async () => {
  const { report } = await mappingJob({}, {}, { models: [] });
  yes("no counted answer of rules:options for r3", !countedBy(itemOf(report, "mapping:r3")).includes("rules:options"), itemOf(report, "mapping:r3"));
});
test("mapping-model-fills", "Single somewhere else: the position is applied as a field hint and the rules plan again.", async () => {
  const m = await mappingJob({ [A]: maps([mapping("r4", "s1", "f:name")]) });
  const item = itemOf(m.report, "mapping:r4");
  same("before and after", [m.before("r4") ?? null, m.where("r4") ?? null], [null, at("f:name")]);
  same("the item", [item.outcome, item.applied, countedBy(item)], ["single", at("f:name"), [A]]);
  same("the others", ["r1", "r2", "r3"].map(m.where), ["r1", "r2", "r3"].map(m.before));
});
test("mapping-model-agreed", "All name one position, two or more members: agreed.", async () => {
  const m = await mappingJob({ [A]: maps([mapping("r4", "s1", "f:name")]), [B]: maps([mapping("r4", "s1", "f:name", 0.6)]) });
  same("the outcome and the place", [outcomeOf(m.report, "r4"), m.where("r4")], ["agreed", at("f:name")]);
});
test("mapping-model-moves-weak", "A place the rules gave without confidence decides nothing: a model's single answer moves a requirement that is no judgment.", async () => {
  weakPremise();
  const m = await mappingJob({ [A]: maps([mapping("r1", "s2", "f:remarks")]) }, { parsed: parsedOf([weakReq(false)]), states: twoForms() });
  same("before and after", [m.before("r1"), m.where("r1"), outcomeOf(m.report, "r1")], [at("f:owner"), at("f:remarks"), "single"]);
});
test("mapping-confidence-edge", "A model's answer counts at a confidence of 0.5 and not at 0.49, where it is listed.", async () => {
  const half = await mappingJob({ [A]: maps([mapping("r4", "s1", "f:name", 0.5)]) });
  same("at 0.5", [outcomeOf(half.report, "r4"), half.where("r4")], ["single", at("f:name")]);
  const less = await mappingJob({ [A]: maps([mapping("r4", "s1", "f:name", 0.49)]) });
  const answer = answerOf(itemOf(less.report, "mapping:r4"), A);
  same("at 0.49", [outcomeOf(less.report, "r4"), answer?.answer, answer?.counted], ["silent", at("f:name"), false]);
  unchanged(less);
});
test("mapping-weak-disagreement", "An answer that is not counted makes no dispute.", async () => {
  const m = await mappingJob({ [A]: maps([mapping("r3", "s1", "f:name", 0.3)]) });
  same("r3", [outcomeOf(m.report, "r3"), m.report.disputes.length], ["agreed", 0]);
  unchanged(m);
});
test("mapping-first-that-exists", "A model says the first mapping it gives for r that names a state and a field that exist.", async () => {
  const m = await mappingJob({ [A]: maps([mapping("r4", "s1", "f:none"), mapping("r4", "nowhere", "f:name"), mapping("r4", "s1", "f:name"), mapping("r4", "s1", "f:amount", 1)]) });
  same("r4", itemOf(m.report, "mapping:r4").answers.filter((a) => a.member === A).map((a) => a.answer), [at("f:name")]);
  same("the place", m.where("r4"), at("f:name"));
});
test("mapping-first-weak", "It is the first mapping that is judged by its confidence, not a later, surer one for the same requirement.", async () => {
  const m = await mappingJob({ [A]: maps([mapping("r4", "s1", "f:name", 0.2), mapping("r4", "s1", "f:amount", 1)]) });
  same("the outcome", outcomeOf(m.report, "r4"), "silent");
  unchanged(m);
});
test("mapping-key-of-other-state", "A field key from another state names no field: the mapping is not an answer.", async () => {
  const m = await mappingJob({ [A]: maps([mapping("r4", "s2", "f:name")]) });
  yes("no answer of alpha for r4", !answerOf(itemOf(m.report, "mapping:r4"), A), itemOf(m.report, "mapping:r4"));
  unchanged(m);
});
test("mapping-unknown-requirement", "A mapping for a requirement that does not exist changes nothing and makes no item.", async () => {
  const m = await mappingJob({ [A]: maps([mapping("r99", "s1", "f:name"), mapping("__proto__", "s1", "f:name"), mapping("constructor", "s1", "f:name")]) });
  same("the mapping items", sorted(m.report.items.filter((i) => i.kind === "mapping").map((i) => i.id)), ["r1", "r2", "r3", "r4"].map((r) => `mapping:${r}`));
  unchanged(m);
});
test("mapping-other-state-same-form", "A model that names the same form through another state names the same position.", async () => {
  const states = wizard();
  states[2].page.fields.push(el("f:amount", "Amount"));
  const m = await mappingJob({ [A]: maps([mapping("r3", "s2", "f:amount")]) }, { states });
  same("r3", [outcomeOf(m.report, "r3"), m.report.disputes], ["agreed", []]);
});
test("mapping-other-row", "A model that names another row of the same field agrees with the rules.", async () => {
  const states = wizard();
  states[1].page.fields.push(el("f:q", "Quantity"), el("f:q2", "Quantity (line 2)"));
  const m = await mappingJob({ [A]: maps([mapping("r1", "s1", "f:q2")]), [B]: maps([mapping("r1", "s1", "f:q")]) }, { states, parsed: parsedOf([reqOf("r1", "Quantity")]) });
  same("r1", [outcomeOf(m.report, "r1"), m.report.disputes, itemOf(m.report, "mapping:r1").answers.filter((a) => a.counted).map((a) => a.answer)], ["agreed", [], Array(4).fill(at("f:q"))]);
  unchanged(m);
});
test("mapping-disputed", "Otherwise disputed: nothing is applied and the rules' plan stands for r.", async () => {
  const m = await mappingJob({ [A]: maps([mapping("r3", "s1", "f:name", 1)]) });
  const item = itemOf(m.report, "mapping:r3");
  same("r3", [item.outcome, m.where("r3")], ["disputed", at("f:amount")]);
  yes("no position in force other than the rules'", item.applied === undefined || item.applied === at("f:amount"), item.applied);
  unchanged(m);
});
test("mapping-no-vote", "However many readers stand against one, it is a dispute and not a decision.", async () => {
  const against = maps([mapping("r3", "s1", "f:name", 1)]);
  const m = await mappingJob({ [A]: against, [B]: against, [C]: against }, { parsed: parsedOf([reqOf("r3", "Amount")]) }, { models: THREE });
  same("r3", [outcomeOf(m.report, "r3"), m.where("r3")], ["disputed", at("f:amount")]);
});
test("mapping-models-disagree", "Two models that disagree where the rules have no place: disputed, and the requirement stays without one.", async () => {
  const m = await mappingJob({ [A]: maps([mapping("r4", "s1", "f:name")]), [B]: maps([mapping("r4", "s1", "f:amount")]) });
  same("r4", [outcomeOf(m.report, "r4"), m.where("r4") ?? null, m.report.disputes.length, m.report.disputes[0]?.inForce ?? null], ["disputed", null, 1, null]);
  unchanged(m);
});
test("mapping-dispute-report", "A dispute has every counted position, with words for a person and the members behind it, and where the rules' plan has the requirement.", async () => {
  const m = await mappingJob({ [A]: maps([mapping("r3", "s1", "f:name")]), [B]: maps([mapping("r3", "s2", "f:dm", 0.4)]) });
  const shown = m.report.disputes.map((d) => ({ ...d, options: [...d.options].sort((x, y) => (x.answer < y.answer ? -1 : 1)).map((o) => ({ ...o, members: sorted(o.members) })) }));
  same("the disputes", shown, [
    {
      itemId: "mapping:r3",
      kind: "mapping",
      requirementId: "r3",
      options: [
        { answer: at("f:amount"), label: "Amount on Step 1 of 3 · Basics", members: ["rules", "rules:names"], elsewhere: false },
        { answer: at("f:name"), label: "Name on Step 1 of 3 · Basics", members: [A], elsewhere: false },
      ],
      inForce: at("f:amount"),
    },
  ]);
});
test("mapping-dropped-hint", "If the plan does not put r at the position, the hint is dropped with the note 'the plan could not place it there'.", async () => {
  const m = await mappingJob({ [A]: maps([mapping("r4", "s0", "f:find")]) }, { states: withFind() });
  same("the note", noteOf(m.report, "r4"), PUT_BACK);
  yes("the position is not in force", itemOf(m.report, "mapping:r4").applied !== at("f:find", LIST), itemOf(m.report, "mapping:r4").applied);
  unchanged(m);
});
test("mapping-dropped-hint-alone", "The hint that is dropped is the one the plan could not follow: another stays.", async () => {
  const parsed = await rulesParse(OBJECTIVE);
  parsed.requirements.push(reqOf("r5", "Zebra"));
  const m = await mappingJob({ [A]: maps([mapping("r4", "s0", "f:find"), mapping("r5", "s1", "f:name")]) }, { states: withFind(), parsed });
  same("the places of r4 and r5", [m.where("r4") ?? null, m.where("r5") ?? null], [null, at("f:name")]);
  same("the notes", [noteOf(m.report, "r4"), noteOf(m.report, "r5")], [PUT_BACK, null]);
});
test("mapping-guard", "A hint that makes another form win, which would take a judgment requirement off its screen, is given up, with the note of the first rule it breaks.", async () => {
  weakPremise();
  const m = await mappingJob({ [A]: maps([mapping("r2", "s9", "f:case")]) }, { parsed: parsedOf([weakReq(true), zebra]), states: twoForms() });
  same("the place of r1 and the note of r2", [m.where("r1"), noteOf(m.report, "r2")], [at("f:owner"), GIVEN_UP]);
  yes("the position is not in force", itemOf(m.report, "mapping:r2").applied !== at("f:case", CASES), itemOf(m.report, "mapping:r2").applied);
  unchanged(m);
});
test("mapping-guard-every", "Each hint is tried alone: every one that makes another form win is given up with the note.", async () => {
  weakPremise();
  const m = await mappingJob({ [A]: maps([mapping("r2", "s9", "f:case"), mapping("r3", "s9", "f:topic")]) }, { parsed: parsedOf([weakReq(true), zebra, reqOf("r3", "Quartz")]), states: twoForms() });
  same("the notes", ["r2", "r3"].map((id) => noteOf(m.report, id)), Array(2).fill(GIVEN_UP));
  unchanged(m);
});
test("mapping-other-form", "Where the plan ends: a hint does not make another form win, also when no judgment requirement would move and when the rules have no plan to lose.", async () => {
  const m = await mappingJob({ [A]: maps([mapping("r2", "s9", "f:case")]) }, { parsed: parsedOf([weakReq(false), zebra]), states: twoForms() });
  same("beside a weak place of the rules", [m.where("r2") ?? null, noteOf(m.report, "r2")], [null, GIVEN_UP]);
  unchanged(m);
  const none = await mappingJob({ [A]: maps([mapping("r2", "s9", "f:case")]) }, { parsed: parsedOf([zebra]), states: twoForms() });
  same("where the rules have no plan", [none.plain.steps.length, none.wf.steps.length, noteOf(none.report, "r2")], [0, 0, GIVEN_UP]);
});
test("mapping-dispute-other-form", "Property 2: a requirement whose item is disputed is where the rules' plan has it, also when a hint for another would make another form win.", async () => {
  weakPremise();
  const script = { [A]: maps([mapping("r1", "s2", "f:remarks"), mapping("r2", "s9", "f:case")]), [B]: maps([mapping("r1", "s1", "f:owner"), mapping("r2", "s9", "f:case")]) };
  const m = await mappingJob(script, { parsed: parsedOf([weakReq(false), zebra]), states: twoForms() });
  same("r1", [outcomeOf(m.report, "r1"), m.where("r1")], ["disputed", at("f:owner")]);
});
test("mapping-judgment-stays", "A judgment requirement never moves without a ruling: any other counted position makes a dispute, however weak the rules' own place is.", async () => {
  weakPremise();
  const other = maps([mapping("r1", "s2", "f:remarks", 1)]);
  const m = await mappingJob({ [A]: other, [B]: other }, { parsed: parsedOf([weakReq(true)]), states: twoForms() });
  same("r1", [outcomeOf(m.report, "r1"), m.where("r1"), m.report.disputes.map((d) => d.inForce)], ["disputed", at("f:owner"), [at("f:owner")]]);
  unchanged(m);
});
test("mapping-judgment-by-model", "A requirement only a model flagged as a judgment is one: it does not move either.", async () => {
  // The word "owner" alone is no judgment to the rules; its place on "Decision owner" is weak.
  const wording = "Purchase owner entered";
  const states = twoForms();
  const objective = listed(wording, "Zebra");
  const own = await rulesParse(objective);
  const place = placeOf(await rulesPlan(own, states), states, "r1");
  const score = requirementFieldScore(own.requirements[0], states[1].page.fields[0]);
  premise("the rules place r1 on the owner, weakly, and do not flag it", place === at("f:owner") && score < 0.5 && !own.requirements[0].judgment);
  const { planner } = plannerWith({ [A]: { ...reads({ requirements: [flag(wording), modelReq("Zebra")] }), ...maps([mapping("r1", "s2", "f:remarks", 1)]) } });
  const parsed = await read(planner, objective);
  const wf = await plan(planner, parsed, states);
  same("r1", [outcomeOf(planner.takeEnsemble(), "r1"), placeOf(wf, states, "r1")], ["disputed", at("f:owner")]);
});
test("mapping-judgment-unplaced", "A judgment requirement the rules place nowhere has no rules' answer: a single answer places it, and the step is a person's.", async () => {
  const m = await mappingJob({ [A]: maps([mapping("r1", "s1", "f:name")]) }, { parsed: parsedOf([reqOf("r1", "Zebra", { judgment: true }), reqOf("r2", "Amount")]) });
  same("r1", [m.before("r1") ?? null, outcomeOf(m.report, "r1"), m.where("r1")], [null, "single", at("f:name")]);
  same("the step", [stepOf(m.wf, "s1").mode, stepOf(m.wf, "s1").judgment], ["guide", true]);
});
test("mapping-decision-accepted", "The decision model's choice counts when it was accepted (0.8).", async () => {
  const m = await mappingJob({}, {}, { models: [], decider: deciderOf({ choose: { r4: { key: "f:name", probability: 0.8 } } }) });
  same("r4", [outcomeOf(m.report, "r4"), countedBy(itemOf(m.report, "mapping:r4")), m.where("r4")], ["single", ["decision"], at("f:name")]);
});
test("mapping-decision-weak", "A choice of the decision model below the acceptance bar decides nothing.", async () => {
  const m = await mappingJob({}, {}, { models: [], decider: deciderOf({ choose: { r4: { key: "f:name", probability: 0.79 } } }) });
  same("the outcome", outcomeOf(m.report, "r4"), "silent");
  unchanged(m);
});
test("mapping-decision-disputes", "The decision model against a model is a dispute as well.", async () => {
  const m = await mappingJob({ [A]: maps([mapping("r4", "s1", "f:amount")]) }, {}, { decider: deciderOf({ choose: { r4: { key: "f:name", probability: 0.99 } } }) });
  same("r4", [outcomeOf(m.report, "r4"), m.where("r4") ?? null], ["disputed", null]);
});
test("mapping-decision-judgment", "The decision model's judgment flags join the judgment:<id> items and are only ever added; the step is then a person's.", async () => {
  const { wf, report } = await bothJobs({}, { models: [], decider: deciderOf({ judge: { r3: 0.9, r4: 0.89 } }) });
  same("r1, r3 and r4", ["r1", "r3", "r4"].map((id) => judged(report, id)), ["single: rules", "single: decision", "silent: "]);
  same("the step of r3", [stepOf(wf, "s1").mode, stepOf(wf, "s1").judgment], ["guide", true]);
});
test("mapping-decision-judgment-stays", "The rules' answer always counts for a judgment requirement, also when the decision model is the one that flags it.", async () => {
  weakPremise();
  const m = await mappingJob({ [A]: maps([mapping("r1", "s2", "f:remarks", 1)]) }, { parsed: parsedOf([weakReq(false)]), states: twoForms() }, { decider: deciderOf({ judge: { r1: 0.99 } }) });
  same("r1", [outcomeOf(m.report, "r1"), m.where("r1")], ["disputed", at("f:owner")]);
});
test("mapping-decision-hangs", "Property 4 for the decision model: one that never answers does not keep the job from returning.", async () => {
  const over = { chooseMapping: () => new Promise<never>(() => undefined), assessJudgment: () => new Promise<never>(() => undefined) };
  const m = await mappingJob({ [A]: maps([mapping("r4", "s1", "f:name")]) }, {}, { callDeadlineMs: 80, decider: deciderOf({ over }) });
  same("the decision model and r4", [jobOf(m.report, "decision", "mapFields")?.status, m.where("r4")], ["failed", at("f:name")]);
});
test("mapping-decision-throws", "Property 4 for the decision model: a throw ends as that member's failure and nothing else.", async () => {
  const over = { chooseMapping: () => Promise.reject(new Error("sk-exam")), assessJudgment: () => Promise.reject(new Error("sk-exam")) };
  const m = await mappingJob({ [A]: maps([mapping("r4", "s1", "f:name")]) }, {}, { decider: deciderOf({ over }) });
  same("the decision model and r4", [jobOf(m.report, "decision", "mapFields")?.status, m.where("r4")], ["failed", at("f:name")]);
  yes("no text of the error in the report", !text(m.report).includes("sk-exam"));
});
test("mapping-input-untouched", "The mapping job reads the input and works on a copy: the parsed objective and the states are as they were.", async () => {
  const [parsed, states] = [await rulesParse(OBJECTIVE), wizard()];
  const before = text([parsed, states]);
  const rulings: Ruling[] = [{ itemId: "mapping:r3", answer: null, among: [at("f:amount"), at("f:name")], by: "Ada", at: 1 }];
  await mappingJob({ [A]: maps([mapping("r4", "s1", "f:name"), mapping("r3", "s1", "f:name")], [mode("s1", "guide")]) }, { parsed, states }, { rulings, decider: deciderOf({ judge: { r3: 1 } }) });
  same("the input", text([parsed, states]), before);
});
test("mapping-graph", "The plans made for comparison are on a graph of their own: input.graph holds one workflow, as the rules write it.", async () => {
  const m = await mappingJob({ [A]: maps([mapping("r3", "s1", "f:name")]) });
  const own = createGraph("own");
  await rules.inferWorkflow({ parsed: m.parsed, states: m.states, graph: own, startUrl: "/app" });
  const shape = (g: WorkGraph) => [sorted(g.nodes.map((n) => `${n.type} ${n.label}`)), sorted(g.edges.filter((e) => e.type === "fulfills").map((e) => e.id))];
  same("the graph", shape(m.graph), shape(own));
});

// ── Rulings ──
area = "rulings";

const OFFER = [at("f:amount"), at("f:name")];
const ruling = (answer: string | null, over: Partial<Ruling> = {}): Ruling => ({ itemId: "mapping:r3", answer, among: OFFER, by: "Ada", at: 100, ...over });
/** r3 (an amount, no judgment) disputed between Amount and Name, with these rulings. */
const ruledJob = (rulings: Ruling[]) => mappingJob({ [A]: maps([mapping("r3", "s1", "f:name")]) }, {}, { rulings });

test("ruling-fits", "A ruling that fits settles the item: outcome ruled, the chosen position applied like an agreed one.", async () => {
  const m = await ruledJob([ruling(at("f:name"))]);
  same("r3", [outcomeOf(m.report, "r3"), itemOf(m.report, "mapping:r3").applied, m.where("r3")], ["ruled", at("f:name"), at("f:name")]);
  same("the report", [m.report.disputes, m.report.rulingsApplied, m.report.rulingsIgnored], [[], ["mapping:r3"], []]);
});
test("ruling-any-order", "among holds exactly the positions now on offer, in any order.", async () => {
  same("r3", outcomeOf((await ruledJob([ruling(at("f:name"), { among: [...OFFER].reverse() })])).report, "r3"), "ruled");
});
test("ruling-for-the-rules", "A ruling for the place the rules have changes no step and still settles the item.", async () => {
  const m = await ruledJob([ruling(at("f:amount"))]);
  same("r3", [outcomeOf(m.report, "r3"), m.report.rulingsApplied, m.report.disputes], ["ruled", ["mapping:r3"], []]);
  unchanged(m);
});
test("ruling-no-longer-fits", "A ruling whose among is not exactly what is on offer is not applied and is listed in rulingsIgnored.", async () => {
  for (const among of [[at("f:name")], [...OFFER, at("f:dm")], [at("f:amount"), at("f:dm")], []]) {
    const m = await ruledJob([ruling(at("f:name"), { among })]);
    same(`among ${text(among)}`, [outcomeOf(m.report, "r3"), m.report.rulingsApplied, m.report.rulingsIgnored, m.report.disputes.length], ["disputed", [], ["mapping:r3"], 1]);
    unchanged(m);
  }
});
test("ruling-not-disputed", "A ruling fits a disputed item: one for an item that is not disputed now is ignored.", async () => {
  const m = await mappingJob({}, {}, { rulings: [ruling(at("f:name"), { among: [at("f:amount")] }), ruling(at("f:name"), { itemId: "mapping:r99" })] });
  same("r3 and the rulings", [outcomeOf(m.report, "r3"), m.report.rulingsApplied, sorted(m.report.rulingsIgnored)], ["agreed", [], ["mapping:r3", "mapping:r99"]]);
  unchanged(m);
});
test("ruling-null", "With answer null nothing is applied and the requirement becomes a judgment requirement.", async () => {
  const m = await ruledJob([ruling(null)]);
  same("r3", [outcomeOf(m.report, "r3"), m.where("r3"), m.report.rulingsApplied, m.report.disputes], ["ruled", at("f:amount"), ["mapping:r3"], []]);
  same("its step", [stepOf(m.wf, "s1").mode, stepOf(m.wf, "s1").judgment], ["guide", true]);
});
test("ruling-two", "The newest fitting ruling for an item counts, whatever the order of the list.", async () => {
  const [old, young] = [ruling(at("f:amount"), { at: 100 }), ruling(at("f:name"), { at: 200 })];
  for (const list of [[old, young], [young, old]]) same("the place of r3", (await ruledJob(list)).where("r3"), at("f:name"));
});
test("ruling-newer-unfit", "The newest fitting ruling counts: a newer one that does not fit does not cover it, and an item with a ruling in force is not among the ignored.", async () => {
  const m = await ruledJob([ruling(at("f:name"), { at: 100 }), ruling(at("f:amount"), { at: 200, among: [at("f:amount")] })]);
  same("r3", [outcomeOf(m.report, "r3"), m.where("r3"), m.report.rulingsApplied], ["ruled", at("f:name"), ["mapping:r3"]]);
  same("the ignored", m.report.rulingsIgnored, []);
});
test("ruling-judgment", "A ruling that fits is applied also for a judgment requirement, to another screen of the form if the person chose it.", async () => {
  // Without r3, which has the amount.
  const all = await rulesParse(OBJECTIVE);
  const parsed = { ...all, requirements: all.requirements.filter((r) => r.id !== "r3") };
  const rulings = [ruling(at("f:amount"), { itemId: "mapping:r1", among: [at("f:dm"), at("f:amount")] })];
  const m = await mappingJob({ [A]: maps([mapping("r1", "s1", "f:amount")]) }, { parsed }, { rulings });
  same("r1", [m.before("r1"), outcomeOf(m.report, "r1"), m.where("r1"), noteOf(m.report, "r1")], [at("f:dm"), "ruled", at("f:amount"), null]);
  same("the step it is on now", [stepOf(m.wf, "s1").mode, stepOf(m.wf, "s1").judgment], ["guide", true]);
  same("the step it left", [stepOf(m.wf, "s2").mode, stepOf(m.wf, "s2").judgment], ["guide", true]);
  const held = await mappingJob({ [A]: maps([mapping("r1", "s1", "f:amount")]) }, {}, { rulings });
  same("onto a field that holds r3", [outcomeOf(held.report, "r1"), held.where("r1"), noteOf(held.report, "r1"), held.report.rulingsUnmet], ["disputed", at("f:dm"), "ruled, but the field already holds another requirement", ["mapping:r1"]]);
});
test("ruling-unplaceable", "A ruled position is applied like an agreed one: when the plan cannot place it there, the ruling is unmet, with the note.", async () => {
  const there = at("f:find", LIST);
  const m = await mappingJob({ [A]: maps([mapping("r3", "s0", "f:find")]) }, { states: withFind() }, { rulings: [ruling(there, { among: [at("f:amount"), there] })] });
  same("r3", [noteOf(m.report, "r3"), m.where("r3")], [`ruled, but ${PUT_BACK}`, at("f:amount")]);
});

// ── Step modes ──
area = "modes";

const modeItems = (report: EnsembleReport) => report.items.filter((i) => i.kind === "mode");
/** The wizard as most applications have it: every step of the form on one screen node. */
function oneScreen(): DiscoveredState[] {
  const states = wizard();
  for (const s of states.slice(1)) s.screenNodeId = "screen:form";
  return states;
}
test("mode-lowered", "The mode with the least automation is in force, and the rationale is the model's followed by ' (language model)'.", async () => {
  const m = await mappingJob({ [A]: maps([], [mode("s1", "guide")]) });
  const [before, step] = [stepOf(m.plain, "s1"), stepOf(m.wf, "s1")];
  same("the step", [before.mode, step.mode, step.modeRationale], ["assist", "guide", "model says so (language model)"]);
  same("the item", modeItems(m.report).map((i) => [i.id, i.job, i.subject, i.outcome, i.applied, i.answers.map((a) => [a.member, a.answer])]), [[`mode:${step.id}`, "mapFields", step.id, "cautious", "guide", [["rules", "assist"], [A, "guide"]]]]);
});
test("mode-ceiling", "A model cannot raise a mode: the ceiling is an answer too, and the rules' rationale stays.", async () => {
  const m = await mappingJob({ [A]: maps([], [mode("s1", "act"), mode("s2", "act")]), [B]: maps([], [mode("s2", "assist")]) });
  unchanged(m);
  same("the items", modeItems(m.report).map((i) => [i.subject, i.outcome, i.applied]).sort(), [[stepOf(m.wf, "s1").id, "cautious", "assist"], [stepOf(m.wf, "s2").id, "cautious", "guide"]]);
});
test("mode-agreed", "Outcome agreed when all answers are equal.", async () => {
  const m = await mappingJob({ [A]: maps([], [mode("s1", "assist")]), [B]: maps([], [mode("s1", "assist")]) });
  same("the item", modeItems(m.report).map((i) => [i.outcome, i.applied, sorted(i.answers.map((a) => a.member))]), [["agreed", "assist", sorted(["rules", A, B])]]);
  same("the mode", stepOf(m.wf, "s1").mode, "assist");
});
test("mode-lowest-wins", "Of several proposals the least automation wins, whoever makes it.", async () => {
  for (const [a, b] of [["guide", "act"], ["act", "guide"]]) {
    const m = await mappingJob({ [A]: maps([], [mode("s1", a)]), [B]: maps([], [mode("s1", b)]) });
    same(`${a} and ${b}`, [stepOf(m.wf, "s1").mode, modeItems(m.report).map((i) => i.applied)], ["guide", ["guide"]]);
  }
});
test("mode-rationale-first", "The rationale of a lowered step is the first proposing member's, in member order.", async () => {
  const slow: Answer = async () => {
    await sleep(20);
    return { ok: true, result: { mappings: [], stepModes: [mode("s1", "guide", "alpha's reason")] } };
  };
  const m = await mappingJob({ [A]: { mapFields: slow }, [B]: maps([], [mode("s1", "guide", "beta's reason")]) });
  same("the rationale", stepOf(m.wf, "s1").modeRationale, "alpha's reason (language model)");
});
test("mode-commit-step", "The commit step is never changed and has no item, also when a model names the state it is on.", async () => {
  const m = await mappingJob({ [A]: maps([], [mode("s3", "guide"), mode("s3", "assist")]), [B]: maps([], [mode("s3", "guide")]) });
  same("the mode items", modeItems(m.report), []);
  unchanged(m);
});
test("mode-commit-step-with-fields", "The commit step is untouched also when it is the only step on a screen with fields.", async () => {
  const states = wizard().slice(0, 3);
  states[2].page.actions = [button("Create opportunity", true)];
  const m = await mappingJob({ [A]: maps([], [mode("s2", "guide")]) }, { states });
  premise("the qualification screen commits", commitOf(m.plain)[0]?.screenId === "screen:s2");
  same("the mode items", modeItems(m.report), []);
  unchanged(m);
});
test("mode-shared-screen", "An entry applies to the first step on that state's screen that is not a commit step, when the form's states share a screen.", async () => {
  const m = await mappingJob({ [A]: maps([], [mode("s3", "guide")]) }, { states: oneScreen() });
  const steps = m.plain.steps.filter((s) => s.screenId === "screen:form");
  premise("three steps share the screen and the last commits", steps.length === 3 && steps[2].commit);
  same("the items", modeItems(m.report).map((i) => i.subject), [steps[0].id]);
  same("the modes", m.wf.steps.map((s) => s.mode), m.plain.steps.map((s) => (s.id === steps[0].id ? "guide" : s.mode)));
  same("the commit step", commitOf(m.wf), commitOf(m.plain));
});
test("mode-shared-screen-two-states", "Proposals for two states of one screen are answers about one step: one item, the least automation in force.", async () => {
  const m = await mappingJob({ [A]: maps([], [mode("s1", "act")]), [B]: maps([], [mode("s2", "guide")]) }, { states: oneScreen() });
  same("the items", modeItems(m.report).map((i) => [i.applied, i.answers.length]), [["guide", 3]]);
});
test("mode-entry-step", "The steps before the form are steps too: a proposal for the start screen lowers its first step.", async () => {
  const m = await mappingJob({ [A]: maps([], [mode("s0", "assist")]) });
  same("the first step", [m.plain.steps[0].screenId, m.plain.steps[0].mode, m.wf.steps[0].mode], ["screen:s0", "act", "assist"]);
});
test("mode-unknown-state", "A proposal for a state that does not exist or has no step makes no item.", async () => {
  const states = [...wizard(), stateOf("s9", [el("f:case", "Case")], { route: "/app/cases" })];
  const m = await mappingJob({ [A]: maps([], [mode("nowhere", "guide"), mode("s9", "guide"), mode("__proto__", "guide")]) }, { states });
  same("the mode items", modeItems(m.report), []);
  unchanged(m);
});
test("mode-emptied-step", "The ceiling is the rules' own plan: a step whose requirement moved away does not rise.", async () => {
  weakPremise();
  const m = await mappingJob({ [A]: maps([mapping("r1", "s2", "f:remarks")], [mode("s1", "act")]) }, { parsed: parsedOf([weakReq(false)]), states: twoForms() });
  same("r1 and the step it left", [m.where("r1"), stepOf(m.plain, "s1").mode, stepOf(m.wf, "s1").mode], [at("f:remarks"), "assist", "assist"]);
  same("the ceiling in the item", answerOf(itemOf(m.report, `mode:${stepOf(m.wf, "s1").id}`), "rules")?.answer, "assist");
});
test("mode-judgment-kept", "The step keeps the judgment flag of the rules' own plan, also when a ruling takes its judgment requirement away.", async () => {
  weakPremise();
  const rulings = [ruling(at("f:remarks"), { itemId: "mapping:r1", among: [at("f:owner"), at("f:remarks")] })];
  const m = await mappingJob({ [A]: maps([mapping("r1", "s2", "f:remarks")]) }, { parsed: parsedOf([weakReq(true)]), states: twoForms() }, { rulings });
  same("where r1 is", m.where("r1"), at("f:remarks"));
  same("the step it left", [stepOf(m.wf, "s1").mode, stepOf(m.wf, "s1").judgment], ["guide", true]);
});
test("mode-graph", "The step nodes of input.graph show the modes and judgment flags that hold in the end.", async () => {
  const m = await mappingJob({ [A]: maps([mapping("r4", "s1", "f:name")], [mode("s1", "guide"), mode("s2", "act"), mode("s0", "assist")]) });
  for (const s of m.wf.steps) {
    const node = m.graph.nodes.find((n) => n.id === nodeId("step", m.wf.id, s.id));
    same(`the node of ${s.id}`, [node?.data?.mode, node?.data?.judgment, node?.description], [s.mode, s.judgment, s.modeRationale]);
  }
  same("the number of step nodes", m.graph.nodes.filter((n) => n.type === "step").length, m.wf.steps.length);
});

// ── The report ──
area = "report";

const RULES_ONLY = { configured: false, provider: "none" };
test("report-job-left-to-rules", "A job that options.jobs gives to the rules is asked of no model: not_asked, 'job left to the rules'; the rule readers still answer.", async () => {
  const { report, askedFor, waits } = await bothJobs({ [A]: reads() }, { jobs: { mapFields: RULES_ONLY, parseObjective: modelA } });
  same("asked", [sorted(askedFor("parseObjective")), askedFor("mapFields")], [sorted([A, B]), []]);
  same("the models", [A, B].map((id) => fate(report, id, "mapFields")), Array(2).fill("not_asked, job left to the rules"));
  same("the rule readers", ["rules", "rules:names", "rules:options"].map((id) => fate(report, id, "mapFields")), Array(3).fill("answered"));
  same("waits and calls", [waits.length, report.budget.calls], [2, 2]);
});
test("report-statuses", "Each member's job has its status and, when it failed, its reason.", async () => {
  const { report } = await bothJobs({ [A]: { ...reads(), mapFields: () => Promise.reject(new Error("socket closed")) }, [B]: { parseObjective: ok([]), ...maps([]) } });
  same("alpha", [fate(report, A, "parseObjective"), fate(report, A, "mapFields")], ["answered", "failed, call failed"]);
  same("beta", [fate(report, B, "parseObjective"), fate(report, B, "mapFields")], ["failed, answer did not match the schema", "answered"]);
  same("the rules", [fate(report, "rules", "parseObjective"), fate(report, "rules", "mapFields")], ["answered", "answered"]);
});
test("report-keeps-first-job", "A member that answered the first job keeps those answers in the table whatever happens to it later.", async () => {
  const { report } = await bothJobs({ [A]: { ...reads({ requirements: [modelReq("a"), modelReq("b"), flag("c"), modelReq("d")] }), mapFields: never } }, { callDeadlineMs: 60 });
  same("r3", judged(report, "r3"), `single: ${A}`);
  same("alpha", [fate(report, A, "parseObjective"), fate(report, A, "mapFields")], ["answered", "failed, no answer in time"]);
});
test("report-so-far", "takeEnsemble is the report of the jobs done so far, and asking for it takes nothing away.", async () => {
  const { planner } = plannerWith({ [A]: { ...reads(), ...maps([]) } });
  const parsed = await read(planner);
  const first = planner.takeEnsemble();
  same("the jobs in the items", [...new Set(first.items.map((i) => i.job))], ["parseObjective"]);
  same("asked again", planner.takeEnsemble(), first);
  await plan(planner, parsed);
  const second = planner.takeEnsemble();
  same("the objective job's items", second.items.filter((i) => i.job === "parseObjective"), first.items);
  yes("items of the mapping job", second.items.some((i) => i.job === "mapFields"));
});
test("report-latency", "The latency in the record and in the report is the time measured with the injected clock, never a number from the reply.", async () => {
  const clock = { t: 1_000_000 };
  const slow: Answer = async () => {
    await sleep(1);
    clock.t += 250;
    return { ok: true, result: reading() };
  };
  const first = await objectiveJob({ [A]: { parseObjective: slow } }, OBJECTIVE, { models: [modelA], now: () => clock.t });
  same("measured", first.planner.takeCalls().map((c) => [c.at, c.latencyMs]), [[1_000_000, 250]]);
  const second = await objectiveJob({ [A]: { parseObjective: ok(reading(), { latencyMs: 77 }) } }, OBJECTIVE, { models: [modelA] });
  same("reported", [second.planner.takeCalls().map((c) => c.latencyMs), jobOf(second.report, A, "parseObjective")?.latencyMs], [[0], 0]);
});
test("report-no-secrets", "The report holds model and provider names and nothing else about a model: no key, no address.", async () => {
  const secret = { ...modelA, apiKey: "sk-exam", baseUrl: "http://10.0.0.7" } as ModelStatus;
  const { report, planner } = await bothJobs({ [A]: { parseObjective: ok(reading(), { apiKey: "sk-exam" }), mapFields: refuse("key sk-exam refused at http://10.0.0.7") } }, { models: [secret] });
  yes("no key and no address", !/sk-exam|10\.0\.0\.7/.test(text([report, planner.takeCalls()])), report);
});
test("report-no-reply", "The report never holds a request or a reply: of a model's own words only what the brief lists, each cut to 300 characters.", async () => {
  const mark = "MARK-OF-A-REPLY";
  const alpha = { parseObjective: ok({ ...reading({ requirements: [modelReq(mark, { keywords: [mark], expectation: { fieldHint: mark, acceptedValues: [mark] } })] }), extra: mark }), mapFields: ok({ mappings: [{ ...mapping("r4", "s1", "f:name"), rationale: mark }], stepModes: [mode("s1", "guide", mark)], extra: mark }) };
  const { report, planner } = await bothJobs({ [A]: alpha, [B]: { parseObjective: ok({ odd: mark }), mapFields: () => Promise.reject(new Error(mark)) } });
  yes("no text of a reply", !text([report, planner.takeCalls()]).includes(mark), report);
  yes("no objective text", !text(report).includes("I want reps to create"));
  const long = await objectiveJob({ [A]: reads({ title: `T${"x".repeat(400)}`, targetBehavior: "y".repeat(400), policyConstraints: [`Reps ${"z".repeat(400)}`] }) });
  const cut = long.report.items.flatMap((i) => [i.subject, i.applied ?? "", ...i.answers.map((a) => a.answer)]);
  same("the longest text of a member", Math.max(...cut.map((t) => t.length)), 300);
});
test("report-copy", "Property 6: what takeEnsemble returns can be changed by the caller without changing the planner.", async () => {
  const { planner } = await bothJobs({ [A]: { ...reads(), ...maps([mapping("r3", "s1", "f:name")], [mode("s1", "guide")]) } }, { rulings: [ruling(at("f:name"), { among: [] })] });
  const before = text(planner.takeEnsemble());
  const wreck = (v: unknown) => {
    if (!v || typeof v !== "object") return;
    for (const x of Object.values(v)) wreck(x);
    if (Array.isArray(v)) v.length = 0;
    else for (const k of Object.keys(v)) (v as Record<string, unknown>)[k] = "changed";
  };
  wreck(planner.takeEnsemble());
  same("the report", text(planner.takeEnsemble()), before);
});

// ── takeCalls, onWait, kindFor, the other two jobs ──
area = "hooks";

test("calls-one-each", "takeCalls gives one record per model call that was made, and none for the rule readers or the decision model.", async () => {
  const { planner } = await bothJobs({ [A]: { ...reads(), ...maps([]) }, [B]: reads() }, { decider: deciderOf({}), budget: { maxCalls: 3 } });
  same("the records", sorted(planner.takeCalls().map((r) => `${r.task} ${r.provider} ${r.fallbackReason ?? "used"}`)), ["mapFields claude used", "parseObjective claude used", "parseObjective openai used"]);
});
test("calls-taken-once", "takeCalls gives the calls made since the last time, as RemotePlanner does.", async () => {
  const { planner } = plannerWith({ [A]: { ...reads(), ...maps([]) } }, { models: [modelA] });
  const parsed = await read(planner);
  same("after the first job", planner.takeCalls().map((c) => c.task), ["parseObjective"]);
  same("asked again", planner.takeCalls(), []);
  await plan(planner, parsed);
  same("after the second job", planner.takeCalls().map((c) => c.task), ["mapFields"]);
});
test("calls-copy", "Property 6: a record that was taken can be changed without changing the planner.", async () => {
  const { planner } = await objectiveJob({ [A]: { parseObjective: ok(reading(), usage(3, 4)) } }, OBJECTIVE, { models: [modelA] });
  const before = text(planner.takeEnsemble());
  const taken = planner.takeCalls();
  taken[0].provider = "changed";
  taken.push({ ...taken[0] });
  same("the next records", planner.takeCalls(), []);
  same("the report", text(planner.takeEnsemble()), before);
});
test("calls-reasons", "fallbackReason is the member's reason when its answer could not be used, and absent when it could.", async () => {
  const { planner, report } = await objectiveJob({ [A]: { parseObjective: () => Promise.reject(new Error("x")) }, [B]: { parseObjective: ok(7) }, [C]: reads() }, OBJECTIVE, { models: THREE });
  const records = planner.takeCalls();
  const reasons = ["claude", "openai", "local"].map((p) => records.find((r) => r.provider === p)?.fallbackReason ?? null);
  same("the reasons", reasons, ["call failed", "answer did not match the schema", null]);
  same("the reasons in the report", [A, B, C].map((id) => jobOf(report, id, "parseObjective")?.reason ?? null), reasons);
});
test("wait-announced", "onWait is called with { kind, task, since, deadlineMs } when a job's calls go out and with null when the job has them back, once per job.", async () => {
  const { waits } = await bothJobs({ [A]: { ...reads(), ...maps([]) } }, { callDeadlineMs: 2_500 });
  same("the waits", waits, ["parseObjective", "mapFields"].flatMap((task) => [{ kind: "ensemble", task, since: 1_000_000, deadlineMs: 2_500 }, null]));
});
test("wait-while-out", "The wait stands while calls are out: null comes after the last answer.", async () => {
  const slow = held();
  const { planner, waits } = plannerWith({ [A]: reads(), [B]: { parseObjective: slow.answer } });
  const running = read(planner);
  await sleep(20);
  const during = waits.length;
  slow.release({ ok: true, result: reading() });
  await running;
  same("before and after the last answer", [during, waits.length, waits[1]], [1, 2, null]);
});
test("wait-given-up", "onWait is called with null also when the job gives up on its calls.", async () => {
  const { waits } = await objectiveJob({ [A]: { parseObjective: never } }, OBJECTIVE, { models: [modelA], callDeadlineMs: 50 });
  same("the waits", waits.map((w) => w?.deadlineMs ?? null), [50, null]);
});
test("wait-none", "onWait is not called for a job that asks no model.", async () => {
  const overs: Over[] = [{ models: [] }, { budget: { maxTokens: 0 } }, { jobs: { parseObjective: RULES_ONLY, mapFields: RULES_ONLY } }];
  for (const over of overs) same("the waits", (await bothJobs({}, over)).waits, []);
});
const kinds = (planner: Planner) => [planner.kindFor("parseObjective"), planner.kindFor("mapFields")];
test("kind-before", "Before a job has run: ensemble when at least one model would be asked for it, otherwise heuristic.", () => {
  same("kind", plannerWith({}).planner.kind, "ensemble");
  same("with models", kinds(plannerWith({}).planner), ["ensemble", "ensemble"]);
  same("without", kinds(plannerWith({}, { models: [{ ...modelA, configured: false }] }).planner), ["heuristic", "heuristic"]);
  same("one job left to the rules", kinds(plannerWith({}, { jobs: { mapFields: RULES_ONLY } }).planner), ["ensemble", "heuristic"]);
  same("no call allowed", kinds(plannerWith({}, { budget: { maxCalls: 0 } }).planner), ["heuristic", "heuristic"]);
});
test("kind-objective", "The objective job is the ensemble's when the result differs from the rules' own parse, else heuristic.", async () => {
  const base = await rulesParse(OBJECTIVE);
  const kind = async (script: Script) => (await objectiveJob(script)).planner.kindFor("parseObjective");
  same("a model that reads as the rules do", await kind({ [A]: { parseObjective: ok(base) } }), "heuristic");
  same("no model answered", await kind({}), "heuristic");
  same("another title", await kind({ [A]: { parseObjective: ok({ ...base, title: "Other" }) } }), "ensemble");
});
test("kind-mapping", "The mapping job is the ensemble's when the steps differ from the rules' own plan, or an item is disputed or ruled; otherwise heuristic.", async () => {
  const kind = async (script: Script, over: Over = {}) => (await mappingJob(script, {}, over)).planner.kindFor("mapFields");
  const against = { [A]: maps([mapping("r3", "s1", "f:name")]) };
  same("agreed", await kind({ [A]: maps([mapping("r3", "s1", "f:amount")]) }), "heuristic");
  same("placed", await kind({ [A]: maps([mapping("r4", "s1", "f:name")]) }), "ensemble");
  same("lowered", await kind({ [A]: maps([], [mode("s1", "guide")]) }), "ensemble");
  same("disputed", await kind(against), "ensemble");
  same("ruled for the rules", await kind(against, { rulings: [ruling(at("f:amount"))] }), "ensemble");
  same("a refused raise", await kind({ [A]: maps([], [mode("s1", "act")]) }), "heuristic");
  same("failed", await kind({ [A]: { mapFields: refuse("planner timed out") } }), "heuristic");
});
test("kind-other-jobs", "The other two jobs are the rules' in this stage, and kindFor says so.", () => {
  const { planner } = plannerWith({});
  same("the kinds", [planner.kindFor("diagnose"), planner.kindFor("composeAssistance")], ["heuristic", "heuristic"]);
});
test("other-jobs", "diagnose and composeAssistance are the rules' own, and no model is asked.", async () => {
  const { planner, asked } = plannerWith({});
  const parsed = await rulesParse(OBJECTIVE);
  const workflow = await rulesPlan(parsed, wizard());
  const step = workflow.steps[1];
  const input = { step, workflow, requirements: parsed.requirements, signals: [] };
  const hypothesis = await rules.diagnose(input);
  same("the diagnosis", await planner.diagnose(input), hypothesis);
  const technique = { id: "inline_explanation", name: "n", mechanism: "m", description: "d", example: "e", mode: "guide", cautions: [] } as unknown as Parameters<HeuristicPlanner["composeAssistance"]>[0]["technique"];
  const compose = { step, workflow, requirements: parsed.requirements, hypothesis, technique, policyConstraints: [] };
  same("the assistance", await planner.composeAssistance(compose), await rules.composeAssistance(compose));
  same("the calls", asked.length, 0);
});

// ── Hostile replies ──
area = "hostile";

const circular = (base: object) => {
  const o: Record<string, unknown> = { ...base };
  o.self = o;
  return o;
};
/** Throws when anything but `then` is read from it. */
const trap = () => {
  const spring = () => {
    throw new Error("sk-exam");
  };
  return new Proxy({}, { get: (_t, key) => (key === "then" ? undefined : spring()), has: spring, ownKeys: spring, getOwnPropertyDescriptor: spring });
};
const MEGABYTE = "sk-exam ".repeat(131_072);
/** Replies that are no answer to either job. The reason is given where the brief gives it. */
const HOSTILE: Record<string, { answer: Answer; reason?: string }> = {
  throw: {
    answer: () => {
      throw new Error("sk-exam");
    },
    reason: "call failed",
  },
  "throw-nothing": {
    answer: () => {
      throw undefined;
    },
    reason: "call failed",
  },
  reject: { answer: () => Promise.reject(new Error("sk-exam")), reason: "call failed" },
  "reject-nothing": { answer: () => Promise.reject(), reason: "call failed" },
  "never-settles": { answer: never, reason: "no answer in time" },
  "no-promise": { answer: () => undefined },
  "then-throws": {
    answer: () => ({
      then() {
        throw new Error("sk-exam");
      },
    }),
  },
  "then-silent": { answer: () => ({ then: () => undefined }), reason: "no answer in time" },
  undefined: { answer: async () => undefined },
  null: { answer: async () => null },
  string: { answer: async () => "sk-exam" },
  array: { answer: async () => [1, 2, 3] },
  "empty-object": { answer: async () => ({}) },
  "error-not-text": { answer: refuse({ toString: () => "planner timed out" }), reason: "call failed" },
  "error-megabyte": { answer: refuse(MEGABYTE), reason: "call failed" },
  "result-missing": { answer: async () => ({ ok: true }), reason: "answer did not match the schema" },
  "result-string": { answer: ok("sk-exam"), reason: "answer did not match the schema" },
  "result-array": { answer: ok([NOTHING, reading()]), reason: "answer did not match the schema" },
  "result-megabyte": { answer: ok(MEGABYTE), reason: "answer did not match the schema" },
  "result-proto-only": { answer: ok(JSON.parse('{"__proto__":{"polluted":true},"constructor":{"prototype":{"polluted":true}}}')), reason: "answer did not match the schema" },
  "result-circular": { answer: ok(circular({ odd: true })), reason: "answer did not match the schema" },
  "result-bigint": { answer: ok(BigInt(7)), reason: "answer did not match the schema" },
  "result-trap": { answer: async () => ({ ok: true, result: trap() }) },
  "reply-trap": { answer: async () => trap() },
};
const HONEST: Script = {
  [B]: {
    parseObjective: ok(reading({ title: "Beta", requirements: [modelReq("a"), modelReq("b"), flag("c"), modelReq("d")] }), usage(2, 3)),
    mapFields: ok({ mappings: [mapping("r4", "s1", "f:name")], stepModes: [mode("s2", "act"), mode("s0", "assist")] }, usage(4, 5)),
  },
};
for (const [name, { answer, reason }] of Object.entries(HOSTILE)) {
  test(`hostile-${name}`, "Property 4: a reply of any shape, size or timing ends as that member's failure and nothing else.", async () => {
    // A token budget that a megabyte does not use up: what is tested here is that the other member is not touched.
    const over: Over = { callDeadlineMs: 120, budget: { maxTokens: 10_000_000 } };
    const alone = await bothJobs(HONEST, { ...over, models: [modelB] });
    const beside = await bothJobs({ ...HONEST, [A]: { parseObjective: answer, mapFields: answer } }, over);
    for (const task of ["parseObjective", "mapFields"] as const) {
      same(`alpha in ${task}`, jobOf(beside.report, A, task)?.status, "failed");
      if (reason) same(`the reason in ${task}`, jobOf(beside.report, A, task)?.reason, reason);
      same(`beta in ${task}`, fate(beside.report, B, task), "answered");
    }
    same("the parse", beside.parsed, alone.parsed);
    same("the steps", beside.wf.steps, alone.wf.steps);
    same("the items", beside.report.items, alone.report.items);
    same("the calls", [beside.report.budget.calls, beside.planner.takeCalls().length], [4, 4]);
    yes("a whole number of tokens above beta's 14", Number.isInteger(beside.report.budget.tokens) && beside.report.budget.tokens > 14, beside.report.budget.tokens);
    yes("no text of the reply in the report", !text(beside.report).includes("sk-exam"));
    yes("no change to Object.prototype", ({} as { polluted?: unknown }).polluted === undefined);
  });
}
test("hostile-wrong-job", "A result of the wrong job does not match the schema of the job.", async () => {
  const { report, wf, parsed } = await bothJobs({ [A]: { parseObjective: ok(NOTHING), mapFields: ok(reading()) } }, { models: [modelA] });
  same("alpha", [fate(report, A, "parseObjective"), fate(report, A, "mapFields")], Array(2).fill("failed, answer did not match the schema"));
  same("the parse", parsed, await rulesParse(OBJECTIVE));
  same("the steps", wf.steps, (await rulesPlan(parsed, wizard())).steps);
});
test("hostile-confidence", "A mapping with a confidence outside 0..1 does not match the schema, and with it the whole answer.", async () => {
  for (const confidence of [1.01, -0.1, Number.NaN, Number.POSITIVE_INFINITY]) {
    const m = await mappingJob({ [A]: maps([mapping("r4", "s1", "f:name"), mapping("r3", "s1", "f:name", confidence)], [mode("s1", "guide")]) }, {}, { models: [modelA] });
    same(`alpha with ${confidence}`, fate(m.report, A, "mapFields"), "failed, answer did not match the schema");
    unchanged(m);
  }
});
test("hostile-proto-valid", "An answer that matches the schema and also carries __proto__ and constructor keys pollutes nothing.", async () => {
  const dressed = (v: object) => JSON.parse(`{"__proto__":{"polluted":true},"constructor":{"prototype":{"polluted":true}},${JSON.stringify(v).slice(1)}`);
  const { report, wf, states, parsed } = await bothJobs({ [A]: { parseObjective: ok(dressed(reading())), mapFields: ok(dressed({ mappings: [mapping("r4", "s1", "f:name")], stepModes: [] })) } }, { models: [modelA] });
  same("Object.prototype and the parse", [({} as { polluted?: unknown }).polluted ?? null, (parsed as { polluted?: unknown }).polluted ?? null], [null, null]);
  same("the jobs", [fate(report, A, "parseObjective"), fate(report, A, "mapFields"), placeOf(wf, states, "r4")], ["answered", "answered", at("f:name")]);
});
test("hostile-circular-valid", "An answer that matches the schema but cannot be written as JSON does not stop the job or the other member.", async () => {
  const { report, wf, states } = await bothJobs({ ...HONEST, [A]: { parseObjective: ok(circular(reading())), mapFields: ok(circular(NOTHING)) } });
  same("beta and r4", [fate(report, B, "parseObjective"), fate(report, B, "mapFields"), placeOf(wf, states, "r4")], ["answered", "answered", at("f:name")]);
  yes("a whole number of tokens", Number.isInteger(report.budget.tokens), report.budget.tokens);
});
test("hostile-same-requirement-twice", "Two contradicting mappings of one member for one requirement are one answer: no member disputes with itself.", async () => {
  const m = await mappingJob({ [A]: maps([mapping("r4", "s1", "f:name"), mapping("r4", "s1", "f:amount")]) }, {}, { models: [modelA] });
  same("r4", [outcomeOf(m.report, "r4"), m.report.disputes, m.where("r4")], ["single", [], at("f:name")]);
});
test("hostile-all", "Every member failing at once leaves the rules' own parse and plan.", async () => {
  const { report, parsed, wf } = await bothJobs({ [A]: { parseObjective: never, mapFields: HOSTILE.throw.answer }, [B]: { parseObjective: async () => "x", mapFields: never }, [C]: { parseObjective: () => Promise.reject(null), mapFields: ok({ mappings: "all" }) } }, { models: THREE, callDeadlineMs: 80 });
  same("the parse", parsed, await rulesParse(OBJECTIVE));
  same("the steps", wf.steps, (await rulesPlan(parsed, wizard())).steps);
  same("the models", [A, B, C].flatMap((id) => [jobOf(report, id, "parseObjective")?.status, jobOf(report, id, "mapFields")?.status]), Array(6).fill("failed"));
});

// ── The five recorded applications ──
area = "recorded";

/** Both jobs on a recorded application, with the rules' own parse and plan beside them. */
async function recorded(id: (typeof DISCOVERED_TARGETS)[number], script: (base: ParsedObjective, plain: Workflow, states: DiscoveredState[]) => Script, over: Over = {}) {
  const { appName, objective, startUrl, states } = loadDiscovered(id);
  const base = await rulesParse(objective, appName);
  const plain = await rulesPlan(base, states, startUrl);
  const set = plannerWith(script(base, plain, states), over);
  const parsed = await set.planner.parseObjective({ objectiveText: objective, appName });
  const wf = await set.planner.inferWorkflow({ parsed, states, graph: createGraph("recorded"), startUrl });
  return { ...set, base, plain, states, parsed, wf, report: set.planner.takeEnsemble() };
}
/** A model's mappings that name the places the rules have, each through a state that shows the field. */
const mappingsLikeTheRules = (base: ParsedObjective, plain: Workflow, states: DiscoveredState[]) =>
  base.requirements.flatMap((r) => {
    const place = placeOf(plain, states, r.id);
    const state = states.find((s) => s.page.fields.some((f) => `${s.route}::${f.key}` === place));
    return place && state ? [mapping(r.id, state.id, place.slice(state.route.length + 2))] : [];
  });
/** The disputes the rule readers have among themselves: in the CRM the name "Status" of the lead list against the options of "Funding stage". */
const OWN_DISPUTES: Record<string, string[]> = { crm: ["mapping:r2"], billing: [], data: [], erp: [], assistant: [] };
for (const id of DISCOVERED_TARGETS) {
  test(`recorded-${id}-alone`, "Without models the parse is the rules' own, and the plan differs only where a rule reader's answer was applied; here it differs nowhere.", async () => {
    const r = await recorded(id, () => ({}), { models: [] });
    same("the parse", r.parsed, r.base);
    same("the steps", r.wf.steps, r.plain.steps);
    same("the disputes", r.report.disputes.map((d) => d.itemId), OWN_DISPUTES[id]);
  });
  test(`recorded-${id}-agree`, "Models that say what the rules say change nothing and add no dispute.", async () => {
    const r = await recorded(id, (base, plain, states) => {
      const like = { parseObjective: ok(base), ...maps(mappingsLikeTheRules(base, plain, states)) };
      return { [A]: like, [B]: like };
    });
    same("the parse", r.parsed, r.base);
    same("the steps", r.wf.steps, r.plain.steps);
    same("the disputes", r.report.disputes.map((d) => d.itemId), OWN_DISPUTES[id]);
    const placed = r.base.requirements.filter((x) => placeOf(r.plain, r.states, x.id) && !OWN_DISPUTES[id].includes(`mapping:${x.id}`));
    same("the outcomes of the placed requirements", placed.map((x) => outcomeOf(r.report, x.id)), placed.map(() => "agreed"));
  });
  test(`recorded-${id}-disagree`, "A model that disagrees on one requirement makes one dispute, and the rules' plan stands.", async () => {
    const r = await recorded(id, (base, plain, states) => {
      const list = mappingsLikeTheRules(base, plain, states);
      // Alpha puts r1 where the rules have the next requirement that is elsewhere.
      const other = list.find((m) => m.fieldKey !== list[0].fieldKey);
      if (list[0]?.requirementId !== "r1" || !other) throw new Error("the case itself is broken: r1 has no other place to go");
      return { [A]: { parseObjective: ok(base), ...maps([{ ...list[0], stateId: other.stateId, fieldKey: other.fieldKey }, ...list.slice(1)]) }, [B]: { parseObjective: ok(base), ...maps(list) } };
    });
    same("the disputes", sorted(r.report.disputes.map((d) => d.itemId)), sorted([...OWN_DISPUTES[id], "mapping:r1"]));
    same("the steps", r.wf.steps, r.plain.steps);
    same("who did the job", r.planner.kindFor("mapFields"), "ensemble");
  });
  test(`recorded-${id}-modes`, "Proposals for every state lower the first step of each screen that is no commit step, and nothing else; the commit step is the rules'.", async () => {
    const r = await recorded(id, (base, _plain, states) => ({ [A]: { parseObjective: ok(base), ...maps([], states.map((s) => mode(s.id, "guide"))) }, [B]: { parseObjective: ok(base), ...maps([], states.map((s) => mode(s.id, "act"))) } }));
    const screens = [...new Set(r.states.map((s) => s.screenNodeId))];
    const first = new Set(screens.flatMap((screen) => r.plain.steps.find((s) => s.screenId === screen && !s.commit)?.id ?? []));
    same("the modes", r.wf.steps.map((s) => [s.id, s.mode]), r.plain.steps.map((s) => [s.id, first.has(s.id) ? "guide" : s.mode]));
    same("the commit step", commitOf(r.wf), commitOf(r.plain));
    same("the items", sorted(modeItems(r.report).map((i) => i.subject)), sorted([...first]));
  });
}
test("recorded-billing-dispute-field", "billing r4: only rules:names has an answer that counts, on another form; the plan could not place it there.", async () => {
  const r = await recorded("billing", () => ({}), { models: [] });
  const item = itemOf(r.report, "mapping:r4");
  same("the item", [countedBy(item), item.outcome, item.note], [["rules:names"], "single", PUT_BACK]);
});

// ── The six properties, over generated input and replies ──
area = "properties";

/** mulberry32: small, and the same numbers on every machine. */
function generator(seed: number) {
  let a = seed >>> 0;
  const next = () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const upTo = (n: number) => Math.floor(next() * n);
  return {
    upTo,
    chance: (p: number) => next() < p,
    pick: <T>(xs: readonly T[]): T => xs[upTo(xs.length)],
    some: <T>(xs: readonly T[], n: number): T[] => {
      const rest = [...xs];
      return Array.from({ length: Math.min(n, rest.length) }, () => rest.splice(upTo(rest.length), 1)[0]);
    },
  };
}
type Gen = ReturnType<typeof generator>;
const NAMES = ["Cargo weight", "Pallet count", "Carrier code", "Dock number", "Loading bay", "Customs form", "Invoice address", "Quantity", "Quantity (line 2)", "Quantity (line 3)", "Delivery window", "Seal colour", "Insurance class"];
const WORDINGS = ["Cargo weight noted", "Pallet count entered", "Carrier code present", "The dock and the bay", "Customs paperwork", "Quantity", "Window for the delivery of goods", "Zebra crossing", "Quartz", "Insurance class verified", "Seal colour and carrier of the goods", "Address"];
const VALUES = ["Low", "Medium", "High", "Express"];

/** A form of two to four screens; the last one commits. With `second`, another form on a route of its own. */
function someStates(g: Gen, second: boolean): DiscoveredState[] {
  const shared = g.chance(0.3);
  const field = (name: string) => el(`f:${name.toLowerCase().replace(/[^a-z0-9]+/g, "-")}`, name, "textbox", { required: g.chance(0.2), ...(g.chance(0.3) ? { role: "combobox" as const, options: g.some(VALUES, 2) } : {}) });
  const form = (route: string, id: string, names: string[]): DiscoveredState[] => {
    const screens: SemanticElement[][] = Array.from({ length: 2 + g.upTo(3) }, () => []);
    // Rows of one field are on one screen.
    for (const name of new Set(names.map(bare))) g.pick(screens).push(...names.filter((x) => bare(x) === name).map(field));
    return screens.map((own, i) =>
      stateOf(`${id}${i}`, own, { route, depth: i + 1, parentId: i ? `${id}${i - 1}` : "home", actions: [i === screens.length - 1 ? button("Create record", true) : button("Next")], ...(shared ? { screen: `screen:${id}` } : {}) }),
    );
  };
  const home = stateOf("home", g.chance(0.5) ? [el("f:search", "Search")] : [], { route: "/app/home", depth: 0, actions: [el("a:new", "New", "link")] });
  return [home, ...form("/app/records/new", "a", g.some(NAMES, 5 + g.upTo(5))), ...(second ? form(CASES, "b", g.some(NAMES, 3 + g.upTo(4))) : [])];
}
const someRequirements = (g: Gen) => g.some(WORDINGS, 2 + g.upTo(4)).map((w, i) => reqOf(`r${i + 1}`, w, { judgment: g.chance(0.25), expectation: { fieldHint: w, ...(g.chance(0.3) ? { acceptedValues: [g.pick(VALUES)] } : {}) } }));
function someMapping(g: Gen, parsed: ParsedObjective, states: DiscoveredState[]) {
  const ids = [...parsed.requirements.map((r) => r.id), "r99"];
  const withFields = states.filter((s) => s.page.fields.length);
  const one = () => {
    const s = g.pick(withFields);
    const from = g.chance(0.85) ? s : g.pick(withFields);
    return mapping(g.pick(ids), g.chance(0.95) ? s.id : "nowhere", g.pick(from.page.fields).key, g.pick([0, 0.3, 0.49, 0.5, 0.7, 0.9, 1]));
  };
  return { mappings: Array.from({ length: g.upTo(7) }, one), stepModes: Array.from({ length: g.upTo(5) }, () => mode(g.pick(states).id, g.pick(["guide", "assist", "act"]), g.pick(["one", "two", "three"]))) };
}
/** Hostile replies that cost no waiting and little work. */
const QUICK_HOSTILE = Object.keys(HOSTILE).filter((k) => !/never|silent|megabyte/.test(k));
const someScript = (g: Gen, parsed: ParsedObjective, states: DiscoveredState[], hostile: number): Script => Object.fromEntries([A, B, C].map((id) => [id, { mapFields: g.chance(hostile) ? HOSTILE[g.pick(QUICK_HOSTILE)].answer : ok(someMapping(g, parsed, states), usage(g.upTo(50), g.upTo(50))) }]));
const someDecider = (g: Gen, parsed: ParsedObjective, states: DiscoveredState[], judges: boolean) => {
  const fields = states.flatMap((s) => s.page.fields);
  return deciderOf({
    choose: Object.fromEntries(parsed.requirements.filter(() => g.chance(0.5)).map((r) => [r.id, { key: g.pick(fields).key, probability: g.pick([0.5, 0.8, 0.95]) }])),
    judge: judges ? Object.fromEntries(parsed.requirements.map((r) => [r.id, g.pick([0, 0.5, 0.95])])) : {},
  });
};
/** A failure in a generated run says which one; the seed makes it come again. */
const inRun = (seed: number, i: number, e: unknown) => {
  const where = `run ${i} of seed ${seed}`;
  return e instanceof Mismatch ? new Mismatch(`${where}: ${e.message}`) : new Error(`${where}: ${String((e as Error)?.message ?? e)}`);
};
interface Drawn {
  g: Gen;
  m: Awaited<ReturnType<typeof mappingJob>>;
}
async function overMappings(seed: number, runs: number, o: { second?: boolean; hostile?: number; decider?: "maps" | "judges"; models?: ModelStatus[] }, checkOne: (d: Drawn) => void | Promise<void>) {
  for (let i = 0; i < runs; i++) {
    const g = generator(seed * 1_000 + i);
    const states = someStates(g, Boolean(o.second));
    const parsed = parsedOf(someRequirements(g));
    const script = someScript(g, parsed, states, o.hostile ?? 0.1);
    const decider = o.decider && g.chance(0.5) ? someDecider(g, parsed, states, o.decider === "judges") : undefined;
    try {
      await checkOne({ g, m: await mappingJob(script, { parsed, states }, { models: o.models ?? THREE, decider }) });
    } catch (e) {
      throw inRun(seed, i, e);
    }
  }
}
const AUTOMATION = { guide: 0, assist: 1, act: 2 } as const;
const TOPICS = ["Cargo weight noted", "Pallet count entered", "Carrier code present", "Dock number written", "Customs paperwork ready", "Insurance class verified"];
const BANS = ["Clerks must not split shipments", "Never split a shipment", "Zebra quartz violet", "Clerks must not open sealed cargo", "Only managers sign walnut forms"];
function someObjective(g: Gen) {
  const items = g.chance(0.7) ? g.some(TOPICS, 2 + g.upTo(3)) : [];
  const ban = g.chance(0.5) ? "\nClerks must not split shipments." : "";
  return `I want clerks to create a shipment record for sealed cargo.${items.map((x, i) => `\n${i + 1}. ${x}`).join("")}${ban}`;
}
const someReading = (g: Gen, base: ParsedObjective) => {
  const near = base.requirements.map((r) => r.text);
  const wordings = g.chance(0.4) ? near : g.some([...near, ...TOPICS, "Marble slate"], 1 + g.upTo(4));
  return reading({ title: g.pick(["", "Title one", "Title two"]), requirements: wordings.map((w) => modelReq(w, { judgment: g.chance(0.3) })), policyConstraints: g.some(BANS, g.upTo(3)), confidence: g.pick([0.1, 0.9]) });
};
interface DrawnObjective {
  g: Gen;
  base: ParsedObjective;
  objective: string;
  script: Script;
  first: Awaited<ReturnType<typeof objectiveJob>>;
}
async function overObjectives(seed: number, runs: number, checkOne: (d: DrawnObjective) => void | Promise<void>) {
  for (let i = 0; i < runs; i++) {
    const g = generator(seed * 1_000 + i);
    const objective = someObjective(g);
    const base = await rulesParse(objective);
    const script: Script = Object.fromEntries([A, B, C].map((id) => [id, { parseObjective: g.chance(0.15) ? HOSTILE[g.pick(QUICK_HOSTILE)].answer : ok(someReading(g, base)) }]));
    try {
      await checkOne({ g, base, objective, script, first: await objectiveJob(script, objective, { models: THREE }) });
    } catch (e) {
      throw inRun(seed, i, e);
    }
  }
}

/** The step that fills a requirement, and every choice entered as it stands in a requirement's text. */
const fillersOf = (wf: Workflow, id: string) => wf.steps.filter((s) => s.actions.some((a) => a.value === `{{req:${id}}}`));
const enteredIn = (wf: Workflow) => wf.steps.flatMap((s) => s.actions.filter((a) => a.kind === "select" && !a.value?.startsWith("{{")).map((a) => `${s.route} ${a.target} ${a.value}`));
/**
 * The commit steps do the same, whole actions compared. But the rules ask about a judgment wherever it may be answered, so a
 * flag that one plan has and the other has not turns a default, or an option that its text names, into a question: of such
 * an action the value and the label differ, and nothing else.
 */
const sameCommit = (is: Workflow, was: Workflow, judgment: string[]) => {
  const [are, were] = [is, was].map((wf) => commitOf(wf).flatMap((s) => s.actions));
  same("the requirements of the commit steps", commitOf(is).map((s) => s.requirementIds), commitOf(was).map((s) => s.requirementIds));
  same("the controls that the commit steps use", are.map((a) => [a.kind, a.target]), were.map((a) => [a.kind, a.target]));
  are.forEach((a, n) => {
    const asks = a.value !== were[n].value;
    if (asks) yes(`${were[n].value} in ${a.target}, or a question in its place`, judgment.some((id) => a.value === `{{req:${id}}}`) && !/^\{\{req:/.test(were[n].value ?? ""), a);
    same(`what the commit step does with ${a.target}`, asks ? { ...a, value: were[n].value, label: were[n].label } : a, were[n]);
  });
};
const nothingRises = ({ m }: Drawn) => {
  same("the route the plan ends on", m.wf.steps.at(-1)?.route, m.plain.steps.at(-1)?.route);
  sameCommit(m.wf, m.plain, m.report.judgment.filter((id) => !m.parsed.requirements.find((r) => r.id === id)?.judgment));
  for (const r of m.parsed.requirements) {
    const [was, is] = [entryOf(m.plain, r.id, m.plainGraph)?.step, entryOf(m.wf, r.id, m.graph)?.step];
    if (was && is) yes(`${r.id} filled with no less care than on ${was.mode}`, AUTOMATION[is.mode] <= AUTOMATION[was.mode], is.mode);
    // However many fields a judgment is asked about in, each is on a step that is the person's or that commits.
    if (m.report.judgment.includes(r.id)) for (const s of fillersOf(m.wf, r.id)) yes(`${r.id} on a step for the person`, s.commit || (s.mode === "guide" && s.judgment), s);
  }
  yes("no value that the rules did not enter", enteredIn(m.wf).every((x) => enteredIn(m.plain).includes(x)), enteredIn(m.wf));
  // The field itself: two rows of one position are two fields.
  const field = (id: string) => {
    const entry = entryOf(m.wf, id, m.graph);
    return entry && `${entry.step.screenId} ${entry.key}`;
  };
  const places = m.parsed.requirements.filter((r) => m.before(r.id) !== m.where(r.id)).map((r) => field(r.id));
  for (const place of places) same(`the requirements at ${place}`, m.parsed.requirements.filter((r) => field(r.id) === place).length, 1);
  for (const step of m.wf.steps) {
    const own = m.plain.steps.find((s) => s.screenId === step.screenId && s.index === step.index && s.commit === step.commit);
    if (step.commit) {
      same("the commit step's mode and flag", [step.mode, step.judgment], ["act", false]);
      if (own) same("the commit step", [step.id, step.title, step.modeRationale], [own.id, own.title, own.modeRationale]);
      yes("no item for the commit step", !m.report.items.some((i) => i.id === `mode:${step.id}`), step.id);
    } else if (own) {
      yes(`step ${step.id} at most ${own.mode}`, AUTOMATION[step.mode] <= AUTOMATION[own.mode], step.mode);
      yes(`the judgment flag of step ${step.id}`, step.judgment || !own.judgment, step);
    }
  }
  for (const r of m.parsed.requirements) if (r.judgment && m.before(r.id)) same(`the place of the judgment requirement ${r.id}`, m.where(r.id), m.before(r.id));
};
test("property-1-plan", "Nothing rises: no step automates more than in the rules' own plan, the commit step is the rules', a judgment flag still stands.", () => overMappings(11, 60, { decider: "judges" }, nothingRises), LONG_LIMIT_MS);
test("property-1-two-forms", "Nothing rises, also when hints could make another form win.", () => overMappings(12, 60, { second: true, decider: "judges" }, nothingRises), LONG_LIMIT_MS);
test(
  "property-1-parse",
  "Nothing rises in the parse: a judgment flag the rules set is still set, and their list is unchanged.",
  () =>
    overObjectives(13, 60, ({ base, first: { parsed } }) => {
      const plainList = (p: ParsedObjective) => p.requirements.map((r) => ({ ...r, judgment: false }));
      if (base.requirements.length) same("the list", plainList(parsed), plainList(base));
      for (const r of base.requirements) yes(`the flag of ${r.id}`, !r.judgment || parsed.requirements.find((x) => x.id === r.id)?.judgment, r);
    }),
  LONG_LIMIT_MS,
);

test(
  "property-1-both",
  "End to end over both jobs: with a list of the rules, no reading of a model changes where the plan ends, what the commit step does, or what fills what.",
  async () => {
    const hints = ["record", "return", "case", "cases", "new", "app", "shipment"];
    const aims = ["Delete the old records", "Remove a line", "Cancel nothing", "Archive cases", ""];
    for (let i = 0; i < 100; i++) {
      const g = generator(14_000 + i);
      const states = someStates(g, true);
      // A button that only a destructive aim would let end a form.
      for (const s of states) if (g.chance(0.3)) s.page.actions.push(button("Remove line 1", true));
      const objective = `I want clerks to ${g.pick(["finish the form", "create a record", "tidy up"])}.${g.some(WORDINGS, 2 + g.upTo(3)).map((w, n) => `\n${n + 1}. ${w}`).join("")}`;
      const base = await rulesParse(objective);
      const alone = await rulesPlan(base, states);
      const model = (): Partial<Record<EnsembleJob, Answer>> => ({ parseObjective: ok({ ...someReading(g, base), objectHints: g.some(hints, g.upTo(3)), entryHints: g.some(hints, g.upTo(2)), targetBehavior: g.pick(aims) }), mapFields: ok(NOTHING) });
      const ask = async (script: Script) => {
        const set = plannerWith(script, { models: THREE });
        const parsed = await read(set.planner, objective);
        return { parsed, wf: await plan(set.planner, parsed, states), report: set.planner.takeEnsemble() };
      };
      try {
        const [without, beside] = [await ask({}), await ask({ [A]: model(), [B]: model(), [C]: model() })];
        const reference = await rulesPlan(beside.parsed, states);
        for (const key of ["targetBehavior", "objectHints", "entryHints", "confidence"] as const) same(key, beside.parsed[key], base[key]);
        same("the route the plan ends on", beside.wf.steps.at(-1)?.route, alone.steps.at(-1)?.route);
        // A flag of a model is in the parse that the plan is made from.
        same("what the commit steps do", commitOf(beside.wf).map((s) => [s.requirementIds, s.actions]), commitOf(reference).map((s) => [s.requirementIds, s.actions]));
        sameCommit(beside.wf, without.wf, beside.report.judgment);
        same("the controls that commit", commitOf(beside.wf).map((s) => s.actions.at(-1)?.target), commitOf(alone).map((s) => s.actions.at(-1)?.target));
        for (const s of beside.wf.steps) yes(`step ${s.id} no more than without the models`, AUTOMATION[s.mode] <= AUTOMATION[without.wf.steps.find((x) => x.id === s.id)!.mode], s.mode);
        same("the judgment requirements", beside.report.judgment, beside.parsed.requirements.filter((r) => r.judgment).map((r) => r.id));
      } catch (e) {
        throw inRun(14, i, e);
      }
    }
  },
  LONG_LIMIT_MS,
);

const nothingChosen = ({ m }: Drawn) => {
  for (const i of m.report.items.filter((x) => x.kind === "mapping")) {
    const counted = i.answers.filter((a) => a.counted);
    const places = new Set(counted.map((a) => a.answer)).size;
    // One position that only a person may allow is a question too: the position, or what the rules have.
    const asked = places === 1 && /^needs a person: it would (change what the commit step fills|be filled with less care)$|^needs a person: the field asks for a judgment$/.test(i.note ?? "");
    if (asked) same(`what is on offer for ${i.subject}`, m.report.disputes.find((d) => d.itemId === i.id)?.options.map((o) => [o.answer, o.members]), [[counted[0].answer, counted.map((a) => a.member)], ...(m.before(i.subject) ? [[m.before(i.subject), ["rules"]]] : [])]);
    same(`the outcome of ${i.id}`, i.outcome, asked ? "disputed" : places === 0 ? "silent" : places > 1 ? "disputed" : counted.length > 1 ? "agreed" : "single");
    if (i.outcome === "disputed") same(`the place of ${i.subject}, disputed`, m.where(i.subject) ?? null, m.before(i.subject) ?? null);
  }
  same("the disputes", sorted(m.report.disputes.map((d) => d.itemId)), sorted(m.report.items.filter((i) => i.outcome === "disputed").map((i) => i.id)));
  for (const d of m.report.disputes.filter((x) => x.kind === "mapping")) same(`where ${d.requirementId} is in force`, d.inForce ?? null, m.before(d.requirementId) ?? null);
};
test("property-2", "Nothing is chosen in a dispute: a requirement whose item is disputed is where the rules' plan has it.", () => overMappings(21, 60, { decider: "maps" }, nothingChosen), LONG_LIMIT_MS);
test("property-2-two-forms", "Nothing is chosen in a dispute, also when hints for other requirements could make another form win.", () => overMappings(22, 80, { second: true, decider: "maps" }, nothingChosen), LONG_LIMIT_MS);

const everyDifference = ({ m }: Drawn) => {
  for (const r of m.parsed.requirements) {
    const [was, is] = [m.before(r.id) ?? null, m.where(r.id) ?? null];
    if (was === is) continue;
    const item = itemOf(m.report, `mapping:${r.id}`);
    same(`what is in force for ${r.id}, which moved from ${was ?? "nowhere"}`, item.applied ?? null, is);
    yes(`who said it for ${r.id}`, item.answers.some((a) => a.counted && a.answer === is), item);
  }
  for (const step of m.wf.steps) {
    const own = m.plain.steps.find((s) => s.screenId === step.screenId && s.index === step.index);
    const item = m.report.items.find((i) => i.id === `mode:${step.id}`);
    if (item) same(`the mode in force on ${step.id}`, item.applied, step.mode);
    // A step also changes with what is on it; those requirements have items of their own, checked above.
    if (own && own.mode !== step.mode && text(own.requirementIds) === text(step.requirementIds)) yes(`an item for the mode of ${step.id}`, item?.answers.some((a) => a.answer === step.mode && a.member !== "rules"), item);
  }
};
test("property-3-plan", "Every difference has an item: wherever the plan differs from the rules' own, an item says what is in force and who said it.", () => overMappings(31, 60, { decider: "maps" }, everyDifference), LONG_LIMIT_MS);
test("property-3-two-forms", "Every difference has an item, also when hints could make another form win.", () => overMappings(32, 80, { second: true, decider: "maps" }, everyDifference), LONG_LIMIT_MS);
test(
  "property-3-alone",
  "Without models, decider and rulings the plan differs only where a rule reader's single or agreed answer was applied.",
  () =>
    overMappings(33, 60, { models: [] }, ({ m }) => {
      const moved = m.parsed.requirements.filter((r) => m.before(r.id) !== m.where(r.id));
      for (const r of moved) {
        const item = itemOf(m.report, `mapping:${r.id}`);
        yes(`an applied answer of a rule reader for ${r.id}`, ["single", "agreed"].includes(item.outcome) && item.applied === m.where(r.id) && item.answers.every((a) => a.member.startsWith("rules")), item);
      }
      if (!moved.length) unchanged(m);
    }),
  LONG_LIMIT_MS,
);
test(
  "property-3-parse",
  "Every flag and every constraint that differs from the rules' parse has an item with who said it, and a rejected one is not in the result.",
  () =>
    overObjectives(34, 60, ({ base, first: { parsed, report } }) => {
      for (const r of parsed.requirements) {
        const item = itemOf(report, `judgment:${r.id}`);
        same(`the flag of ${r.id}`, r.judgment, item.answers.length > 0);
        same(`the outcome of ${item.id}`, item.outcome, item.answers.length > 1 ? "agreed" : item.answers.length ? "single" : "silent");
        const own = base.requirements.find((x) => x.id === r.id);
        if (own && r.judgment && !own.judgment) yes(`a model behind the flag of ${r.id}`, item.answers.some((a) => a.member.startsWith("model:")), item);
      }
      const items = constraintItems(report);
      same("the constraints", sorted(parsed.policyConstraints), sorted(items.filter((i) => i.outcome !== "rejected").map((i) => i.subject)));
      for (const c of base.policyConstraints) yes("the rules' constraints in the result", parsed.policyConstraints.includes(c), parsed.policyConstraints);
    }),
  LONG_LIMIT_MS,
);

test(
  "property-4",
  "A member is a guest: whatever one member replies, the plan and the table are what the others make of it.",
  async () => {
    for (let i = 0; i < 40; i++) {
      const g = generator(41_000 + i);
      const states = someStates(g, g.chance(0.5));
      const parsed = parsedOf(someRequirements(g));
      const script = someScript(g, parsed, states, 0);
      const name = g.pick([...QUICK_HOSTILE, "never-settles", "then-silent"]);
      try {
        const without = await mappingJob(script, { parsed, states }, { models: [modelA, modelB] });
        const beside = await mappingJob({ ...script, [C]: { mapFields: HOSTILE[name].answer } }, { parsed, states }, { models: THREE, callDeadlineMs: 40 });
        same(`the steps beside ${name}`, beside.wf.steps, without.wf.steps);
        same(`the items beside ${name}`, beside.report.items, without.report.items);
        same(`gamma, ${name}`, jobOf(beside.report, C, "mapFields")?.status, "failed");
      } catch (e) {
        throw inRun(41, i, e);
      }
    }
  },
  LONG_LIMIT_MS,
);
test(
  "property-4-budget",
  "The budget is never exceeded, whatever is replied, and what is counted is what was done.",
  async () => {
    for (let i = 0; i < 60; i++) {
      const g = generator(42_000 + i);
      const limit = { maxMembers: g.upTo(5), maxCalls: g.upTo(7), maxTokens: g.pick([0, 50, 100, 60_000]) };
      const models = many(1 + g.upTo(5));
      const spent: Record<EnsembleJob, number> = { parseObjective: 0, mapFields: 0 };
      const firstOf = new Map<string, number>();
      const answer = (id: string, task: EnsembleJob, result: unknown): Answer => {
        const [a, b, fails] = [g.upTo(40), g.upTo(40), g.chance(0.3)];
        // No count is larger than its text. Every request is longer than forty characters.
        const counted = a + Math.min(b, JSON.stringify(fails ? "" : result).length);
        return async () => {
          spent[task] += counted;
          if (task === "parseObjective") firstOf.set(id, counted);
          return fails ? { ok: false, error: "x", meta: usage(a, b) } : { ok: true, result, meta: usage(a, b) };
        };
      };
      const script: Script = Object.fromEntries(models.map((_, n) => [nth(n + 1), { parseObjective: answer(nth(n + 1), "parseObjective", reading()), mapFields: answer(nth(n + 1), "mapFields", NOTHING) }]));
      try {
        const { report, askedFor } = await bothJobs(script, { models, budget: limit });
        const allowed = Math.min(models.length, limit.maxMembers);
        const first = limit.maxTokens > 0 ? Math.min(allowed, limit.maxCalls) : 0;
        const names = (n: number) => Array.from({ length: n }, (_, k) => nth(k + 1));
        // Each that could be asked again has an equal share, and one that used its own up is left out alone.
        const again = names(Math.max(0, Math.min(allowed, limit.maxCalls - first)));
        const second = again.filter((id) => (firstOf.get(id) ?? 0) < limit.maxTokens / again.length);
        same(`who was asked, of ${models.length} models with ${text(limit)}`, [sorted(askedFor("parseObjective")), sorted(askedFor("mapFields"))], [names(first), second]);
        same("calls and tokens", [report.budget.calls, report.budget.tokens], [first + second.length, spent.parseObjective + spent.mapFields]);
      } catch (e) {
        throw inRun(42, i, e);
      }
    }
  },
  LONG_LIMIT_MS,
);

/** The same answers, each held back for a time of its own. */
function delayed(g: Gen, script: Script): Script {
  const hold = (answer: Answer): Answer => {
    const ms = g.upTo(12);
    return async (request, signal) => {
      await sleep(ms);
      return answer(request, signal);
    };
  };
  return Object.fromEntries(Object.entries(script).map(([id, jobs]) => [id, Object.fromEntries(Object.entries(jobs).map(([task, answer]) => [task, hold(answer)]))]));
}
test(
  "property-5-plan",
  "Independence and order: the same input and the same replies give the same report and the same plan, whatever order the replies arrive in.",
  async () => {
    for (let i = 0; i < 30; i++) {
      const g = generator(51_000 + i);
      const states = someStates(g, true);
      const parsed = parsedOf(someRequirements(g));
      const script = someScript(g, parsed, states, 0.1);
      const runs: unknown[] = [];
      try {
        for (let k = 0; k < 3; k++) {
          const m = await mappingJob(delayed(g, script), { parsed, states }, { models: THREE });
          runs.push([m.wf.steps, m.report]);
        }
        same("the second plan and report", runs[1], runs[0]);
        same("the third plan and report", runs[2], runs[0]);
      } catch (e) {
        throw inRun(51, i, e);
      }
    }
  },
  LONG_LIMIT_MS,
);
test(
  "property-5-parse",
  "The order of arrival does not change the parse and its report either.",
  () =>
    overObjectives(52, 30, async ({ g, objective, script }) => {
      const [one, two] = [await objectiveJob(delayed(g, script), objective, { models: THREE }), await objectiveJob(delayed(g, script), objective, { models: THREE })];
      same("the parse and the report", [two.parsed, two.report], [one.parsed, one.report]);
    }),
  LONG_LIMIT_MS,
);
test(
  "property-6",
  "Copies: what takeEnsemble returned can be changed without changing the planner or an earlier copy.",
  () =>
    overMappings(61, 30, { decider: "judges" }, ({ g, m }) => {
      const [before, kept, taken] = [text(m.report), m.planner.takeEnsemble(), m.planner.takeEnsemble()];
      // Change one value somewhere in the copy.
      let node = taken as unknown as Record<string, unknown>;
      for (;;) {
        const keys = Object.keys(node);
        if (!keys.length) break;
        const key = g.pick(keys);
        const child = node[key];
        if (child && typeof child === "object") node = child as Record<string, unknown>;
        else {
          node[key] = "changed";
          break;
        }
      }
      taken.items.reverse();
      taken.members.pop();
      same("the planner's report", text(m.planner.takeEnsemble()), before);
      same("an earlier copy", text(kept), before);
      for (const c of m.planner.takeCalls()) c.provider = "changed";
      same("the report after the records were changed", text(m.planner.takeEnsemble()), before);
    }),
  LONG_LIMIT_MS,
);

// ── Cases the comparison of the three implementations added ──
// Each is a point where at least one of them went wrong or where they read the brief differently.
area = "comparison";

test("compare-commit-kept", "Nothing a reader says can touch the commit step: hints that move every requirement to another form do not change which button ends the run.", async () => {
  weakPremise();
  const m = await mappingJob({ [A]: maps([mapping("r1", "s9", "f:topic")]) }, { parsed: parsedOf([weakReq(false)]), states: twoForms() });
  premise("the rules have a plan, on the first form", m.before("r1") === at("f:owner"));
  same("the commit step", commitOf(m.wf), commitOf(m.plain));
  unchanged(m);
  yes("a note that says why, and no position in force", noteOf(m.report, "r1") && itemOf(m.report, "mapping:r1").applied === undefined, itemOf(m.report, "mapping:r1"));
});
test("compare-commit-ruled", "A person who ruled on one field did not rule on which form the objective is about: a ruling for another form is unmet.", async () => {
  weakPremise();
  const there = at("f:topic", CASES);
  const m = await mappingJob({ [A]: maps([mapping("r1", "s9", "f:topic")]) }, { parsed: parsedOf([weakReq(true)]), states: twoForms() }, { rulings: [ruling(there, { itemId: "mapping:r1", among: [at("f:owner"), there] })] });
  same("r1", [outcomeOf(m.report, "r1"), itemOf(m.report, "mapping:r1").applied ?? null, m.where("r1"), m.report.rulingsApplied, m.report.rulingsUnmet, noteOf(m.report, "r1")], ["disputed", null, at("f:owner"), [], ["mapping:r1"], "ruled, but it would change where the plan ends"]);
  same("the options elsewhere", m.report.disputes[0]?.options.map((o) => [o.answer, o.elsewhere]), [[at("f:owner"), false], [there, true]]);
  unchanged(m);
});
test("compare-ruling-outlives-hints", "A person's ruling is not lost because of what a model said about something else: members' hints are given up first.", async () => {
  weakPremise();
  const states = twoForms();
  states[4].page.fields.push(el("f:lane", "Lane"), el("f:berth", "Berth"));
  const wide = { r2: ["Zebra", "f:case"], r3: ["Quartz", "f:topic"], r4: ["Walnut", "f:lane"], r5: ["Marble", "f:berth"] };
  const parsed = parsedOf([weakReq(true), ...Object.entries(wide).map(([id, [wording]]) => reqOf(id, wording))]);
  const hints = Object.entries(wide).map(([id, [, key]]) => mapping(id, "s9", key));
  const both = [mapping("r1", "s2", "f:remarks"), ...hints];
  const rulings = [ruling(at("f:remarks"), { itemId: "mapping:r1", among: [at("f:owner"), at("f:remarks")] })];
  const m = await mappingJob({ [A]: maps(both) }, { parsed, states }, { rulings });
  same("r1", [outcomeOf(m.report, "r1"), itemOf(m.report, "mapping:r1").applied, m.where("r1"), m.report.rulingsApplied], ["ruled", at("f:remarks"), at("f:remarks"), ["mapping:r1"]]);
  for (const id of Object.keys(wide)) yes(`no position in force for ${id}, and a note`, itemOf(m.report, `mapping:${id}`).applied === undefined && noteOf(m.report, id), itemOf(m.report, `mapping:${id}`));
});
test("compare-ruling-not-followed", "A ruling the plan cannot follow settles nothing: the dispute stays, and the ruling is listed as unmet and nowhere else.", async () => {
  const there = at("f:find", LIST);
  const m = await mappingJob({ [A]: maps([mapping("r3", "s0", "f:find")]) }, { states: withFind() }, { rulings: [ruling(there, { among: [at("f:amount"), there] })] });
  same("the item and the lists", [outcomeOf(m.report, "r3"), itemOf(m.report, "mapping:r3").applied ?? null, noteOf(m.report, "r3"), m.report.rulingsApplied, m.report.rulingsIgnored, m.report.rulingsUnmet, m.report.disputes.map((d) => d.itemId)], ["disputed", null, `ruled, but ${PUT_BACK}`, [], [], ["mapping:r3"], ["mapping:r3"]]);
});
test("compare-ruling-answer-not-offered", "A ruling whose answer was not among what was on offer does not fit.", async () => {
  const m = await ruledJob([ruling(at("f:dm"))]);
  same("r3", [outcomeOf(m.report, "r3"), m.report.rulingsApplied, m.report.rulingsIgnored], ["disputed", [], ["mapping:r3"]]);
  unchanged(m);
});
test("compare-judgment-on-commit", "Nothing a reader says moves a judgment onto the commit step, which has no judgment flag to stop for the person; a ruling can.", async () => {
  const states = wizard().slice(0, 3);
  states[2].page.actions = [button("Create opportunity", true)];
  const parsed = parsedOf([reqOf("r1", "Zebra", { judgment: true }), reqOf("r2", "Amount")]);
  const one = await mappingJob({ [A]: maps([mapping("r1", "s2", "f:dm")]) }, { parsed, states });
  premise("the qualification screen commits", commitOf(one.plain)[0]?.screenId === "screen:s2");
  same("r1 placed by a model", [one.where("r1") ?? null, itemOf(one.report, "mapping:r1").applied ?? null], [null, null]);
  yes("a note that says why", noteOf(one.report, "r1"));
  unchanged(one);
  const rulings = [ruling(at("f:dm"), { itemId: "mapping:r1", among: [at("f:dm"), at("f:funding")] })];
  const two = await mappingJob({ [A]: maps([mapping("r1", "s2", "f:dm")]), [B]: maps([mapping("r1", "s2", "f:funding")]) }, { parsed, states }, { rulings });
  same("r1 placed by a person", [two.where("r1"), itemOf(two.report, "mapping:r1").applied], [at("f:dm"), at("f:dm")]);
});
test("compare-silent-stays", "Silent: the rules' plan stands. A requirement nobody placed does not come along when a hint makes a first plan possible.", async () => {
  // Without the hint the rules place nothing; the second requirement is weakly like a field of the form the hint picks.
  const states = twoForms();
  states[4].page.fields.push(el("f:purchase", "Decision owner"));
  const m = await mappingJob({ [A]: maps([mapping("r2", "s9", "f:case")]) }, { parsed: parsedOf([weakReq(false), zebra]), states });
  for (const id of ["r1", "r2"]) if (m.where(id) !== m.before(id)) same(`what is in force for ${id}`, itemOf(m.report, `mapping:${id}`).applied ?? null, m.where(id) ?? null);
});
test("compare-new-objective", "The report is about the objective read last: another objective takes the earlier mapping table and its flags out of it.", async () => {
  const { planner } = plannerWith({ [A]: maps([mapping("r3", "s1", "f:name")]) }, { decider: deciderOf({ judge: { r2: 0.95 } }), budget: { maxCalls: 6 } });
  await plan(planner, await read(planner));
  premise("a dispute and a flag of the decision model", planner.takeEnsemble().disputes.length === 1 && judged(planner.takeEnsemble(), "r2").includes("decision"));
  await read(planner, listed("Cargo weight noted", "Pallet count entered", "Zebra crossing"));
  const report = planner.takeEnsemble();
  same("the disputes, the jobs in the items and r2", [report.disputes, [...new Set(report.items.map((i) => i.job))], judged(report, "r2")], [[], ["parseObjective"], "silent: "]);
  same("the calls of all jobs still count, so no model would be asked for the next mapping", [report.budget.calls, planner.kindFor("mapFields")], [6, "heuristic"]);
});
test("compare-union-flag-kept", "A judgment flag is never lost: the same line twice is one requirement with the flag of either, and a like line of the same model is a requirement of its own.", async () => {
  const twice = await objectiveJob({ [A]: reads({ requirements: [modelReq("Cargo weight noted"), flag("Cargo weight noted")] }) }, PROSE);
  same("one line, flagged", proposed(twice.report), [[A, [["r1", "Cargo weight noted", true]]]]);
  const [near, nearer] = ["Cargo weight noted twice", "Cargo weight noted"];
  const later = await objectiveJob({ [A]: reads({ requirements: [modelReq("Cargo weight noted")] }), [B]: reads({ requirements: [modelReq(nearer), flag(near)] }) }, PROSE);
  same("two lists, the second with two lines and its flag", proposed(later.report), [[A, [["r1", nearer, false]]], [B, [["r1", nearer, false], ["r2", near, true]]]]);
});
test("compare-union-own-list", "Each list is a model's as it wrote it: requirements of one model that are like each other all stay, and a model without a list proposes none.", async () => {
  const pair = [modelReq("Cargo weight noted"), modelReq("Cargo weight noted twice")];
  premise("the two are alike", similarity(pair[0].text, pair[1].text) >= 0.6);
  const lists = async (script: Script) => (await objectiveJob(script, PROSE)).report.proposals?.map((p) => [p.member, p.requirements.map((r) => r.text)]);
  same("in the first list", await lists({ [A]: reads({ requirements: pair }) }), [[A, pair.map((r) => r.text)]]);
  same("after an empty one", await lists({ [A]: reads(), [B]: reads({ requirements: pair }) }), [[B, pair.map((r) => r.text)]]);
  same("beside another", await lists({ [A]: reads({ requirements: [modelReq("Zebra")] }), [B]: reads({ requirements: pair }) }), [[A, ["Zebra"]], [B, pair.map((r) => r.text)]]);
});
test("compare-constraint-embroidered", "A stated constraint is in the result, and only what is stated: another member's plain wording does not carry a first member's additions with it.", async () => {
  const [more, plain] = ["Inbound lead deal zebra quartz violet walnut", "Inbound lead deal"];
  premise("the two are one constraint, and only the second is stated", similarity(more, plain) >= 0.6);
  const { parsed, report } = await objectiveJob({ [A]: reads({ policyConstraints: [more] }), [B]: reads({ policyConstraints: [plain] }) }, PROSE);
  same("the constraints and the item", [parsed.policyConstraints, constraintItems(report).map((i) => [i.outcome, i.applied])], [[plain], [["agreed", plain]]]);
});
test("compare-constraint-rejected-counted", "An answer that is not counted is listed and decides nothing: so are the proposals of a rejected constraint.", async () => {
  const { report } = await objectiveJob({ [A]: reads({ policyConstraints: ["Zebra quartz violet"] }) }, PROSE);
  same("the answers", itemOf(report, "constraint:1").answers, [{ member: A, answer: "Zebra quartz violet", counted: false }]);
});
test("compare-oversized-objective", "A reading no objective could give is that member's failure: it is neither cut short in silence nor compared entry by entry.", async () => {
  const huge: Record<string, Partial<ParsedObjective>> = {
    title: { title: "word ".repeat(10_000) },
    hint: { requirements: [modelReq("Cargo", { expectation: { fieldHint: "word ".repeat(10_000) } })] },
    requirements: { requirements: Array.from({ length: 10_000 }, (_, i) => modelReq(`Requirement ${i}`)) },
    constraints: { policyConstraints: Array.from({ length: 10_000 }, (_, i) => `Inbound lead ${i}`) },
  };
  for (const [name, over] of Object.entries(huge)) {
    const { report, parsed } = await objectiveJob({ [A]: reads(over), [B]: reads({ title: "Beta" }) }, PROSE, { budget: { maxTokens: 10_000_000 } });
    same(`with a huge ${name}`, [fate(report, A, "parseObjective"), fate(report, B, "parseObjective"), parsed.title], ["failed, answer too large", "answered", "Beta"]);
  }
  // Short entries, so that their number alone decides.
  for (const [n, status] of [[2_000, "answered"], [2_001, "failed"]] as const) {
    const { report } = await objectiveJob({ [A]: reads({ policyConstraints: Array.from({ length: n }, (_, i) => `Zebra${i}`) }) }, PROSE);
    same(`${n} constraints`, jobOf(report, A, "parseObjective")?.status, status);
  }
  for (const [n, status] of [[60, "answered"], [61, "failed"]] as const) {
    const { report } = await objectiveJob({ [A]: reads({ requirements: Array.from({ length: n }, (_, i) => modelReq(`Zebra${i}`)) }) }, PROSE);
    same(`${n} requirements`, jobOf(report, A, "parseObjective")?.status, status);
  }
});
test("compare-long-list-flag", "A model's flag on the last of many requirements counts like one on the first.", async () => {
  const words = Array.from({ length: 50 }, (_, i) => `Item${i} code${i}`);
  const { report } = await objectiveJob({ [A]: reads({ requirements: [...words.slice(2).map((w) => modelReq(w)), flag(words[0])] }), [B]: reads({ requirements: [...words, "Zebra"].map((w, i) => modelReq(w, { judgment: i === 49 })) }) }, listed(...words));
  same("the first and the last", [judged(report, "r1"), judged(report, "r50")], [`single: ${A}`, `single: ${B}`]);
});
test("compare-decision-no-probability", "The decision model is a guest too: a probability that is none decides nothing and flags nothing.", async () => {
  for (const p of [7, Number.POSITIVE_INFINITY, Number.NaN]) {
    const m = await mappingJob({}, {}, { models: [], decider: deciderOf({ choose: { r4: { key: "f:name", probability: p } }, judge: { r3: p } }) });
    same(`r4 and the flags with ${p}`, [outcomeOf(m.report, "r4"), m.report.items.filter((i) => i.kind === "judgment").length], ["silent", 0]);
    unchanged(m);
  }
});
test("compare-decision-not-asked", "A decision model that had no question to answer was not asked.", async () => {
  const { report } = await mappingJob({}, { parsed: parsedOf([]) }, { models: [], decider: deciderOf({}) });
  same("the decision model", jobOf(report, "decision", "mapFields")?.status, "not_asked");
});
test("compare-rows-own-heading", "Rows of one field are one position; fields of one name under two headings are not rows of each other, and a row goes with its own heading.", async () => {
  const [bill, ship, row] = [el("f:city", "City", "textbox", { region: "Billing" }), el("f:city@shipping", "City", "textbox", { region: "Shipping" }), el("f:city2", "City (line 2)", "textbox", { region: "Shipping" })];
  const s = stateOf("a", [bill, ship, row]);
  same("the positions", [bill, ship, row].map((f) => ensemble.positionOf(s, f)), [at("f:city"), at("f:city@shipping"), at("f:city@shipping")]);
});
test("compare-rows-unmarked", "Two fields of one name without a marker are two positions.", () => {
  const twins = (role: SemanticElement["role"]) => {
    const fields = [el("f:note", "Note"), el("f:note#2", "Note", role)];
    const s = stateOf("a", fields);
    return new Set(fields.map((f) => ensemble.positionOf(s, f))).size;
  };
  same("positions", [twins("textbox"), twins("combobox")], [2, 2]);
});
test("compare-rows-over-states", "Rows of one field are one position on one route, also when its states show different rows.", async () => {
  const states = wizard();
  states[1].page.fields.push(el("f:q", "Quantity"));
  states[2].page.fields.push(el("f:q2", "Quantity (line 2)"));
  const m = await mappingJob({ [A]: maps([mapping("r1", "s2", "f:q2")]) }, { states, parsed: parsedOf([reqOf("r1", "Quantity")]) });
  same("r1", [outcomeOf(m.report, "r1"), m.report.disputes], ["agreed", []]);
  unchanged(m);
});
test("compare-properties-strict", "All properties at once over two forms: a requirement without an answer in force, and the button that ends the run, are the rules'.", () =>
  overMappings(71, 200, { second: true, decider: "judges", hostile: 0.05 }, ({ m }) => {
    const end = (wf: Workflow) => commitOf(wf).map((s) => [s.route, s.actions.at(-1)?.target]);
    if (m.plain.steps.length) same("the control that commits", end(m.wf), end(m.plain));
    for (const r of m.parsed.requirements) {
      const item = itemOf(m.report, `mapping:${r.id}`);
      if (item.applied === undefined) same(`the place of ${r.id}, with nothing in force`, m.where(r.id) ?? null, m.before(r.id) ?? null);
      else same(`the place of ${r.id}`, m.where(r.id) ?? null, item.applied);
    }
  }), LONG_LIMIT_MS);

test("compare-properties-ruled", "The same with a person's rulings on what was disputed: what is not in force stays, a judgment moves only by ruling, only a ruling changes what the commit step fills, and nothing changes which button ends the run.", async () => {
  let ruled = 0;
  let met = 0;
  for (let i = 0; i < 150; i++) {
    const g = generator(72_000 + i);
    const states = someStates(g, g.chance(0.7));
    const parsed = parsedOf(someRequirements(g));
    const script = someScript(g, parsed, states, 0);
    try {
      const { report } = await mappingJob(script, { parsed, states }, { models: THREE });
      // A ruling on the form itself changes the plan that all of this is measured against; it has checks of its own.
      const rulings = report.disputes.filter((d) => d.kind === "mapping" && g.chance(0.8)).map((d): Ruling => ({ itemId: d.itemId, answer: g.chance(0.2) ? null : g.pick(d.options).answer, among: d.options.map((o) => o.answer), by: "Ada", at: i }));
      ruled += rulings.length;
      const m = await mappingJob(script, { parsed, states }, { models: THREE, rulings });
      same("the rulings that did not fit", m.report.rulingsIgnored, []);
      const end = (wf: Workflow) => commitOf(wf).map((s) => [s.route, s.actions.at(-1)?.target]);
      for (const r of parsed.requirements) {
        const item = itemOf(m.report, `mapping:${r.id}`);
        const own = rulings.find((x) => x.itemId === item.id);
        same(`the place of ${r.id}`, m.where(r.id) ?? null, item.applied ?? m.before(r.id) ?? null);
        const unmet = m.report.rulingsUnmet.includes(item.id);
        same(`the outcome of ${r.id} is ruled`, item.outcome === "ruled", own !== undefined && !unmet);
        same(`the ruling for ${r.id} is applied`, m.report.rulingsApplied.includes(item.id), own !== undefined && !unmet && (own.answer === null || item.applied === own.answer));
        if (unmet) yes(`an open dispute and a reason for ${r.id}`, item.outcome === "disputed" && /^ruled, but /.test(item.note ?? "") && m.report.disputes.some((d) => d.itemId === item.id) && m.where(r.id) === m.before(r.id), item);
        if (r.judgment && !own && m.before(r.id)) same(`the place of the judgment requirement ${r.id}`, m.where(r.id), m.before(r.id));
        if (r.judgment && !own && !m.before(r.id)) yes(`${r.id} not on the commit step`, !commitOf(m.wf).some((s) => s.requirementIds.includes(r.id)));
      }
      same("the control that commits", end(m.wf), end(m.plain));
      met += m.report.rulingsApplied.length;
      for (const own of commitOf(m.plain)) for (const id of new Set([...own.requirementIds, ...commitOf(m.wf).flatMap((s) => s.requirementIds)])) if (m.before(id) !== m.where(id)) yes(`a ruling behind ${id} on the commit step`, m.report.rulingsApplied.includes(`mapping:${id}`), id);
      for (const step of m.wf.steps) {
        const own = m.plain.steps.find((s) => s.screenId === step.screenId && s.index === step.index && !s.commit);
        if (own && !step.commit) yes(`step ${step.id} no more than ${own.mode}`, AUTOMATION[step.mode] <= AUTOMATION[own.mode] && (step.judgment || !own.judgment), step);
      }
    } catch (e) {
      throw inRun(72, i, e);
    }
  }
  premise("many rulings, and many that the plan follows", ruled > 100 && met > 50);
}, LONG_LIMIT_MS);

// ── Run ──
(async () => {
  const filter = process.argv[2] ?? "";
  const chosen = cases.filter((c) => c.id.includes(filter));
  const tally = new Map<string, { passed: number; cases: number }>();
  let failed = 0;
  for (const c of chosen) {
    stray.length = 0;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let problem = "";
    try {
      await Promise.race([
        c.run(),
        new Promise((_resolve, reject) => {
          timer = setTimeout(() => reject(new Mismatch(`expected an end within ${c.limitMs / 1000} s; came none, the case still waits`)), c.limitMs);
        }),
      ]);
    } catch (e) {
      problem = e instanceof Mismatch ? e.message : `expected no error; came ${String((e as Error)?.stack ?? e).split("\n").slice(0, 3).join(" ").slice(0, 700)}`;
    }
    clearTimeout(timer);
    // Node reports an unhandled rejection after the microtasks, so give it a turn.
    await sleep(0);
    if (!problem && stray.length) problem = `expected no error outside the case; came ${stray.join("; ").slice(0, 700)}`;
    console.log(problem ? `FAIL ${c.id} — ${c.rule}\n     ${problem.replace(/\n/g, " ")}` : `PASS ${c.id} — ${c.rule}`);
    if (problem) failed += 1;
    const t = tally.get(c.area) ?? { passed: 0, cases: 0 };
    tally.set(c.area, { passed: t.passed + (problem ? 0 : 1), cases: t.cases + 1 });
  }
  console.log("");
  for (const [name, t] of tally) console.log(`${name.padEnd(12)} ${t.passed} of ${t.cases}`);
  console.log(failed || !chosen.length ? `\n${failed} of ${chosen.length} cases failed` : `\nAll checks passed (${chosen.length} cases)`);
  process.exit(failed || !chosen.length ? 1 : 0);
})();
