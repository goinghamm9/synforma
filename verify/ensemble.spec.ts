/**
 * The core of the planning ensemble (lib/synforma/ensemble), without a browser, a key or a network. Run from synforma/:
 *   npx tsx verify/ensemble.spec.ts
 * Members are stand-ins with prepared replies. Time is virtual: `setTimeout` is replaced for the whole file and moves
 * only when a test says so, so a call that never settles costs nothing.
 */
import type { Decider, MappingChoiceInput } from "../lib/synforma/decisions/types";
import type { DiscoveredState } from "../lib/synforma/engine/explorer";
import { DEFAULT_ENSEMBLE_BUDGET, EnsemblePlanner, positionLabel, positionOf, type EnsembleItem, type EnsembleOptions, type EnsembleReport, type MemberReply, type Ruling } from "../lib/synforma/ensemble";
import { createGraph } from "../lib/synforma/graph/work-graph";
import { createPlanner, plannerLabel, plannerVendor, plannerWord } from "../lib/synforma/planner";
import { REMOTE_DEADLINE_MS } from "../lib/synforma/planner/deadlines";
import { HeuristicPlanner, requirementFieldScore } from "../lib/synforma/planner/heuristic";
import type { ModelStatus, PlannerRequest } from "../lib/synforma/planner/protocol";
import { RemotePlanner, ROUTE_ERRORS } from "../lib/synforma/planner/remote";
import type { PlannerWait } from "../lib/synforma/planner/types";
import type { PageModel, ParsedObjective, Requirement, SemanticElement, Workflow } from "../lib/synforma/types";
import { DISCOVERED_TARGETS, loadDiscovered } from "./fixtures/discovered";

let failed = 0;
let count = 0;
function check(name: string, ok: boolean, detail = "") {
  count += 1;
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ` — ${detail.slice(0, 400)}` : ""}`);
  if (!ok) failed += 1;
}
const json = (v: unknown) => JSON.stringify(v);

// ── Virtual time ──
let clock = 1_000;
const timers = new Map<number, { at: number; run: () => void }>();
let timerId = 0;
Object.assign(globalThis, {
  setTimeout: (run: () => void, ms = 0) => (timers.set(++timerId, { at: clock + ms, run }), timerId),
  clearTimeout: (id: number) => void timers.delete(id),
});
const flush = () => new Promise<void>((resolve) => setImmediate(resolve));
async function tick(ms: number) {
  await flush();
  clock += ms;
  for (const [id, t] of [...timers]) if (t.at <= clock && timers.delete(id)) t.run();
  await flush();
}
function deferred<T>() {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((a, b) => ((resolve = a), (reject = b)));
  return { promise, resolve, reject };
}
const never = () => new Promise<MemberReply>(() => {});
async function isDone(p: Promise<unknown>) {
  let done = false;
  void p.then(() => (done = true));
  await flush();
  return done;
}

// ── A list, a form in three steps, and another form ──
const el = (key: string, name: string, role: SemanticElement["role"], extra: Partial<SemanticElement> = {}): SemanticElement => ({ key, name, role, visible: true, path: [], ...extra }) as SemanticElement;
const pageOf = (url: string, heading: string, fields: SemanticElement[], actions: SemanticElement[]): PageModel =>
  ({ url, title: heading, heading: "New order", headings: ["New order", heading], landmarks: [], elements: [...fields, ...actions], fields, actions, alerts: [], dialogs: [], tables: [], definitions: [], fingerprint: heading, capturedAt: 0 }) as PageModel;
const stateOf = (id: string, route: string, label: string, fields: SemanticElement[], actions: SemanticElement[], depth: number, parentId?: string): DiscoveredState =>
  ({ id, label, route, url: `${route}#${id}`, page: pageOf(`${route}#${id}`, label, fields, actions), path: [], depth, parentId, revealed: {}, screenNodeId: `screen:${id}` }) as DiscoveredState;

const FORM = "/app/orders/new";
const next = [el("button:next", "Next", "button")];
const s0 = stateOf("s0", "/app/orders", "Orders", [], [el("link:new", "New order", "link")], 0);
const s1 = stateOf("s1", FORM, "Basics", [el("f:amount", "Amount", "textbox"), el("f:quantity", "Quantity", "textbox"), el("f:quantity-2", "Quantity (line 2)", "textbox"), el("f:remarks", "Remarks", "textbox")], next, 1, "s0");
const s2 = stateOf("s2", FORM, "Owner", [el("f:owner", "Decision owner", "textbox"), el("f:priority", "Priority", "combobox", { options: ["Select", "Urgent", "Low"] }), el("f:shipping", "Shipping", "textbox")], next, 2, "s1");
const s3 = stateOf("s3", FORM, "Review", [el("f:reference", "Reference", "textbox")], [el("button:create", "Create order", "button", { commit: true })], 3, "s2");
const s9 = stateOf("s9", "/app/cases/new", "Case", [el("f:case", "Stripe case", "textbox"), el("f:topic", "Topic", "textbox")], [el("button:send", "Send case", "button", { commit: true })], 1);
const states = [s0, s1, s2, s3];
const at = (key: string, route = FORM) => `${route}::${key}`;

const need = (id: string, text: string, over: Partial<Requirement> = {}): Requirement => ({ id, text, kind: "field", keywords: [], judgment: false, expectation: { fieldHint: text }, ...over });
/** The rules place it on Decision owner with a score between 0.3 and 0.5. */
const buyer = need("r1", "The economic buyer is named", { keywords: ["buyer"], judgment: true, expectation: { fieldHint: "Decision-maker owner of the purchase" } });
const parsedOf = (...requirements: Requirement[]): ParsedObjective => ({ title: "Create an order", population: "Employees", targetBehavior: "Create an order", requirements, policyConstraints: [], successDefinition: "An order", objectHints: ["order"], entryHints: [], confidence: 0.7 });

type Mapping = { requirementId: string; fieldKey: string; stateId: string; confidence: number; rationale: string };
const map = (requirementId: string, stateId: string, fieldKey: string, confidence = 0.9): Mapping => ({ requirementId, stateId, fieldKey, confidence, rationale: "" });
const mode = (stateId: string, m: string, rationale = `${stateId} ${m}`) => ({ stateId, mode: m, rationale });
const mapped = (mappings: unknown[], stepModes: unknown[] = []): MemberReply => ({ ok: true, result: { mappings, stepModes } });

const A: ModelStatus = { configured: true, provider: "claude", model: "a" };
const B: ModelStatus = { configured: true, provider: "openai", model: "b" };
const C: ModelStatus = { configured: true, provider: "local", model: "c" };
const D: ModelStatus = { configured: true, provider: "gemini", model: "d" };
const ID = { A: "model:claude/a", B: "model:openai/b", C: "model:local/c", D: "model:gemini/d" };

type Answer = (request: PlannerRequest, signal: AbortSignal, member: { id: string; provider: string; model?: string }) => unknown;
/** A planner whose members answer by the model's letter. */
function ensemble(replies: Record<string, unknown>, options: Partial<EnsembleOptions> = {}) {
  const asked: { id: string; request: PlannerRequest; signal: AbortSignal }[] = [];
  const planner = new EnsemblePlanner({
    models: [A, B, C, D].filter((m) => m.model! in replies),
    call: ((member, request, signal) => {
      asked.push({ id: member.id, request, signal });
      const reply = replies[member.model!];
      return typeof reply === "function" ? (reply as Answer)(request, signal, member) : Promise.resolve(reply);
    }) as EnsembleOptions["call"],
    now: () => clock,
    ...options,
  });
  return { planner, asked };
}
const itemOf = (r: EnsembleReport, id: string): EnsembleItem | undefined => r.items.find((i) => i.id === id);
const jobOf = (r: EnsembleReport, id: string, job: "parseObjective" | "mapFields") => r.members.find((m) => m.id === id)?.jobs[job];

/** requirement → position, read from the plan. */
function placed(wf: Workflow, over: DiscoveredState[] = states): Record<string, string> {
  const out: Record<string, string> = {};
  for (const s of wf.steps) {
    for (const id of s.requirementIds) {
      const key = s.actions.find((a) => a.value === `{{req:${id}}}`)?.target;
      const state = over.find((x) => x.screenNodeId === s.screenId && x.page.fields.some((f) => f.key === key))!;
      out[id] = positionOf(state, state.page.fields.find((f) => f.key === key)!);
    }
  }
  return out;
}
const heuristic = new HeuristicPlanner();
const planWith = async (planner: { inferWorkflow: HeuristicPlanner["inferWorkflow"] }, parsed: ParsedObjective, over: DiscoveredState[] = states) => {
  const graph = createGraph("g");
  const wf = await planner.inferWorkflow({ parsed, states: over, graph, startUrl: "/app" });
  return { wf, graph, at: placed(wf, over), step: (id: string) => wf.steps.find((s) => s.screenId === `screen:${id}` && !s.commit), commit: wf.steps.find((s) => s.commit) };
};
async function mapJob(replies: Record<string, unknown>, parsed: ParsedObjective, options: Partial<EnsembleOptions> = {}, over: DiscoveredState[] = states) {
  const e = ensemble(replies, options);
  const plan = await planWith(e.planner, parsed, over);
  const report = e.planner.takeEnsemble();
  return { ...e, ...plan, report, item: (id: string) => itemOf(report, id) };
}
const answersOf = (item?: EnsembleItem) => (item?.answers ?? []).map((a) => `${a.member}${a.counted ? "" : "?"}=${a.answer.split("::").pop()}`).join(" ");

function deciderOf(o: { mapping?: (i: MappingChoiceInput) => unknown; judgment?: (ids: string[]) => unknown; lastError?: string }): Decider {
  return {
    name: "Jev",
    lastError: o.lastError ?? null,
    chooseField: async () => null,
    chooseControl: async () => null,
    assessCommits: async () => null,
    chooseMapping: async (i: MappingChoiceInput) => (o.mapping ? o.mapping(i) : null),
    assessJudgment: async (i: { requirements: Requirement[] }) => (o.judgment ? o.judgment(i.requirements.map((r) => r.id)) : null),
  } as Decider;
}

const objective = `I want staff to create an order.
1. An amount recorded
2. The economic buyer named
3. Priority set (Urgent or Low)
Never share the discount table with customers.`;
const input = { objectiveText: objective, appName: "Orders" };
const reading = (over: Partial<ParsedObjective> = {}): ParsedObjective => ({ title: "", population: "", targetBehavior: "", requirements: [], policyConstraints: [], successDefinition: "", objectHints: [], entryHints: [], confidence: 0.2, ...over });
const read = (over: Partial<ParsedObjective> = {}): MemberReply => ({ ok: true, result: reading(over) });
async function parseJob(replies: Record<string, unknown>, options: Partial<EnsembleOptions> = {}, over = input) {
  const e = ensemble(replies, options);
  const parsed = await e.planner.parseObjective(over);
  const report = e.planner.takeEnsemble();
  return { ...e, parsed, report, item: (id: string) => itemOf(report, id) };
}

async function positions() {
  check("positions: route and key", positionOf(s1, s1.page.fields[0]) === `${FORM}::f:amount`);
  check("positions: a row shares the position of the field without a marker", positionOf(s1, s1.page.fields[2]) === at("f:quantity"));
  const rows = stateOf("s", FORM, "Lines", [el("k3", "Quantity (LINE 3)", "textbox"), el("k2", "Quantity (row 2)", "textbox"), el("k10", "Quantity (Item 10)", "textbox"), el("p", "Price (line 1)", "textbox"), el("n", "Quantity (net)", "textbox")], [], 1);
  check("positions: without an unmarked field the lowest number stands, whatever the marker's word and case", rows.page.fields.slice(0, 3).every((f) => positionOf(rows, f) === at("k2")));
  check("positions: another field and another bracket are left alone", positionOf(rows, rows.page.fields[3]) === at("p") && positionOf(rows, rows.page.fields[4]) === at("n"));
  const twins = stateOf("t", FORM, "Twins", [el("a", "Name", "textbox"), el("b", "Name", "combobox"), el("m1", "(line 1)", "textbox"), el("m2", "(line 2)", "textbox")], [], 1);
  check("positions: two unmarked fields of one name are two fields, and a bare marker is a name", new Set(twins.page.fields.map((f) => positionOf(twins, f))).size === 4);
  check("positions: the label has the name without marker and the state", positionLabel(at("k2"), [rows]) === "Quantity on Lines" && positionLabel(at("f:quantity"), states) === "Quantity on Basics");
  check("positions: a position no state shows is its own label", positionLabel("/x::y", states) === "/x::y");
}

async function membersAndBudget() {
  const plan = parsedOf(need("r1", "Amount"));
  const none = await mapJob({}, plan, { models: [{ configured: false, provider: "claude", model: "x" }, { configured: true, provider: "heuristic" }, { configured: true, provider: "none" }] });
  check("members: unconfigured entries and the rules' own providers are no members", json(none.report.members.map((m) => m.id)) === json(["rules", "rules:names", "rules:options"]) && none.asked.length === 0);
  const mixed = await mapJob({ b: mapped([]) }, plan, { models: [{ ...B, configured: false }, B, { configured: true, provider: "local" }, B, A], call: async () => mapped([]), decider: deciderOf({}) });
  check("members: in order, one per id, the provider alone when no model is named, the decision model last", json(mixed.report.members.map((m) => m.id)) === json(["rules", "rules:names", "rules:options", ID.B, "model:local", ID.A, "decision"]), json(mixed.report.members.map((m) => m.id)));
  check("members: provider and model as the status gives them", json(mixed.report.members[3]).startsWith('{"id":"model:openai/b","provider":"openai","model":"b","kind":"model"') && !("model" in mixed.report.members[4]));
  check("members: the rule readers of names and options take no part in the objective", (await parseJob({})).report.members.map((m) => Object.keys(m.jobs).join()).join("|") === "parseObjective||");

  check("budget: the default", json(DEFAULT_ENSEMBLE_BUDGET) === json({ maxMembers: 5, maxRounds: 1, maxDepth: 1, maxCalls: 10, maxTokens: 60_000, maxWallClockMs: 2 * REMOTE_DEADLINE_MS + 4_000 }));
  const refused = (budget: object, more: object = {}) => {
    try {
      new EnsemblePlanner({ models: [], call: never, budget, ...more });
      return false;
    } catch (e) {
      return e instanceof RangeError;
    }
  };
  check("budget: other rounds and depths, fractions, negatives and non-numbers are refused", [{ maxRounds: 2 }, { maxRounds: 0 }, { maxDepth: 2 }, { maxDepth: 0 }, { maxCalls: 1.5 }, { maxTokens: -1 }, { maxMembers: NaN }, { maxWallClockMs: Infinity }, { maxCalls: "3" }].every((b) => refused(b)));
  check("budget: single values are taken over, zero included", !refused({ maxRounds: 1, maxDepth: 1, maxCalls: 0, maxTokens: undefined }) && ensemble({}, { budget: { maxCalls: 3 } }).planner.takeEnsemble().budget.limit.maxTokens === 60_000);
  check("budget: a deadline that is not a time is refused", refused({}, { callDeadlineMs: NaN }) && refused({}, { callDeadlineMs: -1 }));

  const four = { a: mapped([]), b: mapped([]), c: mapped([]), d: mapped([]) };
  const exact = await mapJob(four, plan, { budget: { maxMembers: 4 } });
  const over = await mapJob(four, plan, { budget: { maxMembers: 3 } });
  check("budget: maxMembers reached exactly and exceeded by one", exact.asked.length === 4 && over.asked.length === 3 && json(jobOf(over.report, ID.D, "mapFields")) === json({ status: "dropped", reason: "budget: members" }));

  const twoJobs = async (options: Partial<EnsembleOptions>, reply: Answer) => {
    const e = ensemble({ a: reply, b: reply }, options);
    await e.planner.parseObjective(input);
    await planWith(e.planner, plan);
    const report = e.planner.takeEnsemble();
    return { ...e, report, second: [ID.A, ID.B].map((id) => jobOf(report, id, "mapFields")) };
  };
  const quick: Answer = (r) => (r.task === "parseObjective" ? read() : mapped([]));
  const calls4 = await twoJobs({ budget: { maxCalls: 4 } }, quick);
  const calls3 = await twoJobs({ budget: { maxCalls: 3 } }, quick);
  check("budget: maxCalls counts over both jobs, in member order", calls4.asked.length === 4 && calls3.asked.length === 3 && calls3.second[0]?.status === "answered" && json(calls3.second[1]) === json({ status: "dropped", reason: "budget: calls" }) && calls3.report.budget.calls === 3);

  const metered: Answer = (r) => ({ ...(r.task === "parseObjective" ? read() : mapped([])), meta: { usage: { inputTokens: 40, outputTokens: 10 } } });
  const under = await twoJobs({ budget: { maxTokens: 101 } }, metered);
  const reached = await twoJobs({ budget: { maxTokens: 100 } }, metered);
  check("budget: a job starts below maxTokens and not at it", under.asked.length === 4 && under.report.budget.tokens === 200 && reached.asked.length === 2 && reached.second.every((j) => json(j) === json({ status: "dropped", reason: "budget: tokens" })));
  const half = await parseJob({ a: { ...read(), meta: { usage: { inputTokens: 7 } } }, b: { ok: false, error: "x" } });
  const sent = Math.ceil(json({ task: "parseObjective", ...input }).length / 4);
  check("budget: tokens that are not both reported are estimated, also for a failure", jobOf(half.report, ID.A, "parseObjective")?.tokens === sent + Math.ceil(json(reading()).length / 4) && jobOf(half.report, ID.B, "parseObjective")?.tokens === sent + 1 && half.report.budget.tokens === jobOf(half.report, ID.A, "parseObjective")!.tokens! + sent + 1);

  const slow = (ms: number): Answer => (r) => {
    if (r.task === "parseObjective") clock += ms / 2; // two members, asked one after the other
    return quick(r, new AbortController().signal, { id: "", provider: "" });
  };
  const timeLeft = await twoJobs({ budget: { maxWallClockMs: 1001 } }, slow(1000));
  const timeUp = await twoJobs({ budget: { maxWallClockMs: 1000 } }, slow(1000));
  check("budget: time is asked for until nothing is left", timeLeft.asked.length === 4 && timeUp.asked.length === 2 && timeUp.second.every((j) => json(j) === json({ status: "dropped", reason: "budget: time" })) && timeUp.report.budget.waitedMs === 1000);
  check("budget: with no time left the decision model is not asked either", json((await mapJob({}, plan, { decider: deciderOf({}), budget: { maxWallClockMs: 0 } })).report.members[3].jobs) === json({ mapFields: { status: "dropped", reason: "budget: time" } }));
  const between = ensemble({ a: quick });
  await between.planner.parseObjective(input);
  clock += 10_000_000;
  await planWith(between.planner, plan);
  check("budget: the time between the jobs does not count", between.asked.length === 2 && between.planner.takeEnsemble().budget.waitedMs === 0);

  const left = ensemble({ a: quick }, { jobs: { mapFields: { configured: false, provider: "none" } }, budget: { maxMembers: 0 } });
  await planWith(left.planner, plan);
  check("a job left to the rules is asked of no model, and the rule readers answer", left.asked.length === 0 && json(jobOf(left.planner.takeEnsemble(), ID.A, "mapFields")) === json({ status: "not_asked", reason: "job left to the rules" }) && jobOf(left.planner.takeEnsemble(), "rules:names", "mapFields")?.status === "answered");
}

async function guests() {
  const base = await heuristic.parseObjective(input);
  // Never settles.
  const signals: AbortSignal[] = [];
  const waits: (PlannerWait | null)[] = [];
  const e = ensemble({ a: (_r: PlannerRequest, s: AbortSignal) => (signals.push(s), never()), b: (_r: PlannerRequest, s: AbortSignal) => (signals.push(s), Promise.resolve(read({ title: "From B" }))) }, { callDeadlineMs: 500 });
  e.planner.onWait = (w) => waits.push(w);
  const since = clock;
  const job = e.planner.parseObjective(input);
  await tick(499);
  const early = await isDone(job);
  await tick(1);
  const parsed = await job;
  const report = e.planner.takeEnsemble();
  check("guest: a call that never settles is given up at the deadline, not before, and the others count", !early && parsed.title === "From B" && json(jobOf(report, ID.A, "parseObjective")).startsWith('{"status":"failed","reason":"no answer in time","latencyMs":500'), json(report.members));
  check("guest: only the abandoned call's signal is aborted", signals[0].aborted && !signals[1].aborted);
  check("guest: the wait is announced once with the deadline and ended", json(waits) === json([{ kind: "ensemble", task: "parseObjective", since, deadlineMs: 500 }, null]));
  check("guest: the time waited is the deadline", report.budget.waitedMs === 500);
  const calls = e.planner.takeCalls();
  check("guest: a call given up is recorded with its reason", calls.length === 2 && calls[0].fallbackReason === "no answer in time" && calls[0].provider === "claude" && calls[1].fallbackReason === undefined && calls[0].at === since);

  // Late, and late by the clock while no timer has fired.
  const late = deferred<MemberReply>();
  const e2 = ensemble({ a: () => late.promise }, { callDeadlineMs: 500 });
  const job2 = e2.planner.parseObjective(input);
  await tick(500);
  const result2 = await job2;
  const before = json([result2, e2.planner.takeEnsemble()]);
  e2.planner.takeCalls();
  late.resolve(read({ title: "Too late" }));
  await flush();
  check("guest: a reply after the deadline changes nothing and is recorded nowhere", json([result2, e2.planner.takeEnsemble()]) === before && e2.planner.takeCalls().length === 0 && json(result2) === json(base));
  const slowClock = await parseJob({ a: () => ((clock += 501), read({ title: "Late" })), b: never }, { callDeadlineMs: 500 });
  check("guest: a reply past the deadline by the clock is late although no timer fired", json(slowClock.parsed) === json(base) && slowClock.report.budget.waitedMs === 500);
  const onTime = await parseJob({ a: () => ((clock += 500), read({ title: "On time" })) }, { callDeadlineMs: 500 });
  check("guest: a reply at the deadline is in time", onTime.parsed.title === "On time");
  const lateReject = deferred<MemberReply>();
  const e3 = ensemble({ a: () => lateReject.promise }, { callDeadlineMs: 5 });
  const job3 = e3.planner.parseObjective(input);
  await tick(5);
  await job3;
  lateReject.reject(new Error("late"));
  await flush();
  check("guest: a late rejection goes nowhere", e3.planner.takeEnsemble().members[3].jobs.parseObjective?.reason === "no answer in time");
  const capped = ensemble({ a: never }, { callDeadlineMs: 500, budget: { maxWallClockMs: 700 } });
  const firstJob = capped.planner.parseObjective(input);
  await tick(500);
  await firstJob;
  const deadlines: number[] = [];
  capped.planner.onWait = (w) => w && deadlines.push(w.deadlineMs);
  const secondJob = planWith(capped.planner, base);
  await tick(200);
  await secondJob;
  check("guest: the second job's deadline is what is left of the time", deadlines[0] === 200 && capped.planner.takeEnsemble().budget.waitedMs === 700);
  const huge = ensemble({ a: read({ title: "T" }) }, { callDeadlineMs: Number.MAX_SAFE_INTEGER, budget: { maxWallClockMs: Number.MAX_SAFE_INTEGER } });
  const delays: number[] = [];
  const original = globalThis.setTimeout;
  Object.assign(globalThis, { setTimeout: (run: () => void, ms: number) => (delays.push(ms), original(run, ms)) });
  await huge.planner.parseObjective(input);
  Object.assign(globalThis, { setTimeout: original });
  check("guest: no timer is longer than a timer can be", delays.length === 1 && delays[0] === 2 ** 31 - 1);
  check("guest: no timer is left behind", timers.size === 0, String(timers.size));

  // Shapes.
  const circular: Record<string, unknown> = { ...reading(), title: "Round" };
  circular.self = circular;
  const trap = new Proxy({}, { get: () => { throw new Error("trap"); } });
  const shapes: [string, unknown, string][] = [
    ["throws", () => { throw new Error("secret text"); }, "call failed"],
    ["rejects", () => Promise.reject(new Error("secret text")), "call failed"],
    ["nothing", () => undefined, "call failed"],
    ["null", () => null, "call failed"],
    ["a string", () => "secret text", "call failed"],
    ["ok that is not true", () => ({ ok: "yes", result: reading() }), "call failed"],
    ["a reply that throws when read", () => ({ ok: true, get result() { throw new Error("secret text"); } }), "answer did not match the schema"],
    ["a trap", () => trap, "call failed"],
    ["a thenable that throws", () => ({ then() { throw new Error("secret text"); } }), "call failed"],
    ["no result", () => ({ ok: true }), "answer did not match the schema"],
    ["a misfit", () => ({ ok: true, result: { title: "secret text" } }), "answer did not match the schema"],
    ["a confidence of 2", () => read({ confidence: 2 }), "answer did not match the schema"],
    ["ten thousand requirements", () => read({ requirements: Array.from({ length: 10_000 }, (_, i) => need(`x${i}`, `thing ${i}`)) }), "answer did not match the schema"],
    ["ten thousand constraints", () => read({ policyConstraints: Array.from({ length: 10_000 }, (_, i) => `never thing ${i}`) }), "answer did not match the schema"],
    ["a foreign error text", () => ({ ok: false, error: "secret text" }), "call failed"],
    ...ROUTE_ERRORS.map((error): [string, unknown, string] => [`the route's "${error}"`, () => ({ ok: false, error }), error]),
  ];
  for (const [name, reply, reason] of shapes) {
    const r = await parseJob({ a: reply });
    const record = r.planner.takeCalls();
    const own = jobOf(r.report, ID.A, "parseObjective");
    check(`guest: ${name} is that member's failure and nothing else`, own?.status === "failed" && own.reason === reason && json(r.parsed) === json(base) && record.length === 1 && record[0].fallbackReason === reason && !json([record, r.report]).includes("secret text"), json(own));
  }
  const odd = await parseJob({ a: { ok: true, result: circular }, b: { ok: true, result: JSON.parse(`{"__proto__":{"polluted":1},${json(reading({ title: "P" })).slice(1)}`) }, c: read({ title: "x".repeat(2_000_000) }) });
  check("guest: a circular extra, __proto__ and a huge text are read for what they are", odd.parsed.title === "Round" && [ID.A, ID.B, ID.C].every((id) => jobOf(odd.report, id, "parseObjective")?.status === "answered") && ({} as { polluted?: number }).polluted === undefined && odd.report.budget.tokens > 500_000);
  const changing = reading({ title: "First" });
  const slowOther = deferred<MemberReply>();
  const e4 = ensemble({ a: { ok: true, result: changing }, b: () => slowOther.promise });
  const job4 = e4.planner.parseObjective(input);
  await flush();
  changing.title = "Changed afterwards";
  slowOther.resolve(read());
  check("guest: a reply is read when it arrives", (await job4).title === "First");

  // Requests.
  const bad = await mapJob({ a: (r: PlannerRequest) => { if (r.task === "mapFields") { r.parsed.requirements.length = 0; r.states.length = 0; } return mapped([]); }, b: mapped([]) }, base);
  let remoteBody = "";
  (globalThis as { fetch: unknown }).fetch = async (_u: unknown, init: { body: string }) => ((remoteBody = init.body), new Response("{}", { status: 503 }));
  await planWith(new RemotePlanner("claude", "/api/planner"), base);
  check("request: every model gets what RemotePlanner sends, whatever another does to its copy", json(bad.asked[1].request) === remoteBody && base.requirements.length === 3, remoteBody);
  const objectiveAsk = await parseJob({ a: read() });
  check("request: the objective is sent as it is", json(objectiveAsk.asked[0].request) === json({ task: "parseObjective", ...input }));
  const gate = deferred<void>();
  let out = 0;
  const together = ensemble({ a: async () => (out++, await gate.promise, read()), b: async () => (out++, await gate.promise, read()) });
  const job5 = together.planner.parseObjective(input);
  await flush();
  check("request: the models of a job are asked at the same time", out === 2);
  gate.resolve();
  await job5;

  // Records.
  const meta = { provider: "claude", model: "a", modelReported: "a-2", latencyMs: 812, attempts: 2, usage: { inputTokens: 900, outputTokens: 120 } };
  const rec = await parseJob({ a: { ...read(), meta }, b: { ...read(), meta: { model: 7, latencyMs: "fast" } }, c: { ok: false, error: "planner timed out", meta } });
  const records = rec.planner.takeCalls();
  check("records: one per call with what the meta says, in member order", records.length === 3 && json(records[0]) === json({ at: clock, task: "parseObjective", provider: "claude", model: "a", modelReported: "a-2", latencyMs: 812, inputTokens: 900, outputTokens: 120, attempts: 2 }) && records[1].model === "b" && records[1].latencyMs === 0 && records[2].fallbackReason === "planner timed out" && records[2].outputTokens === 120, json(records));
  check("records: handed over once", rec.planner.takeCalls().length === 0);
  const quiet = ensemble({}, { decider: deciderOf({ judgment: () => [] }) });
  let waited = 0;
  quiet.planner.onWait = () => (waited += 1);
  await quiet.planner.parseObjective(input);
  await planWith(quiet.planner, base);
  check("records: none for the rules and the decision model, and no wait is announced for them", quiet.planner.takeCalls().length === 0 && waited === 0);
  const again = ensemble({ a: (r: PlannerRequest) => (r.task === "parseObjective" ? { ok: false, error: "" } : mapped([])), b: (r: PlannerRequest) => (r.task === "parseObjective" ? read({ policyConstraints: ["Never share the discount table"] }) : Promise.reject(new Error())) });
  await again.planner.parseObjective(input);
  await planWith(again.planner, base);
  const after = again.planner.takeEnsemble();
  check("a failure says nothing about the next job, and earlier answers stay", jobOf(after, ID.A, "mapFields")?.status === "answered" && jobOf(after, ID.B, "mapFields")?.status === "failed" && itemOf(after, "constraint:1")?.answers.some((a) => a.member === ID.B) === true);
}

async function objectiveJob() {
  const base = await heuristic.parseObjective(input);
  check("fixture: three requirements, the second a judgment, one constraint", json(base.requirements.map((r) => r.judgment)) === "[false,true,false]" && base.policyConstraints.length === 1, json(base.policyConstraints));
  const alone = await parseJob({});
  check("objective: without a model the parse is the rules' own", json(alone.parsed) === json(base) && alone.planner.kindFor("parseObjective") === "heuristic");
  check("objective: and its items say what the rules said", json(alone.report.items.map((i) => [i.id, i.outcome, i.applied])) === json([["judgment:r1", "silent", undefined], ["judgment:r2", "single", "judgment"], ["judgment:r3", "silent", undefined], ["constraint:1", "single", base.policyConstraints[0]]]));

  const model = (texts: [string, boolean][]) => texts.map(([text, judgment], i) => need(`m${i}`, text, { judgment, expectation: { fieldHint: "elsewhere" } }));
  const same = await parseJob({ a: read({ requirements: model([["zebra", true], ["zebra", true], ["zebra", false]]) }) });
  check("objective: a list of the same length is aligned by position, and only flags", json(same.parsed.requirements) === json(base.requirements.map((r, i) => ({ ...r, judgment: i < 2 }))) && same.item("judgment:r1")?.outcome === "single" && same.item("judgment:r2")?.outcome === "agreed" && answersOf(same.item("judgment:r2")) === `rules=judgment ${ID.A}=judgment`);
  const other = await parseJob({ a: read({ requirements: model([["Priority", true], ["The economic buyer named", false]]) }), b: read({ requirements: model([["zebra", true], ["giraffe", true]]) }) });
  check("objective: a list of another length is aligned by text; what aligns with nothing is ignored", json(other.parsed.requirements.map((r) => r.judgment)) === "[false,true,true]" && answersOf(other.item("judgment:r3")) === `${ID.A}=judgment` && answersOf(other.item("judgment:r2")) === "rules=judgment", json(other.report.items));
  const weak = await parseJob({ a: read({ requirements: model([["Priority penguin zebra", true]]) }) });
  check("objective: a pair below 0.6 is no pair", weak.parsed.requirements[2].judgment === false);
  const hidden = { objectiveText: "Create an order.\n1. Decision of a maker noted\n2. An amount recorded", appName: "Orders" };
  const hiddenBase = await heuristic.parseObjective(hidden);
  const [hiddenAlone, hiddenRead] = [await parseJob({}, {}, hidden), await parseJob({ a: read() }, {}, hidden)];
  check("objective: the rules also flag by the field hint once a model has answered; alone, only their own flag speaks", hiddenBase.requirements[0].judgment === false && hiddenAlone.item("judgment:r1")?.outcome === "silent" && json(hiddenAlone.parsed) === json(hiddenBase) && hiddenRead.parsed.requirements[0].judgment === true && answersOf(hiddenRead.item("judgment:r1")) === "rules=judgment", json(hiddenBase.requirements[0]));
  const doubled = await parseJob({ a: read({ requirements: model([["An amount recorded", false], ["An amount recorded today", true]]) }) });
  check("objective: text alignment is one to one, best pair first", doubled.parsed.requirements[0].judgment === false);

  const prose = { objectiveText: "Staff open an order for every customer and mark it with a colour.", appName: "Orders" };
  const proseBase = await heuristic.parseObjective(prose);
  const found = await parseJob(
    { a: read(), b: read({ requirements: [need("x", "Colour marked"), need("x", "Colour marked"), need("y", "  ")] }), c: read({ requirements: [need("q", "Colour is marked", { judgment: true }), need("q2", "Buyer known"), need("q3", "Buyer known")] }) },
    {},
    prose,
  );
  check("objective: the rules found none, so the first list is taken and later ones add what is new", proseBase.requirements.length === 0 && json(found.parsed.requirements.map((r) => [r.id, r.text])) === json([["r1", "Colour marked"], ["r2", "Colour marked"], ["r3", "Buyer known"]]), json(found.parsed.requirements));
  check("objective: keywords are computed again, and the rules flag what they would call a judgment", found.parsed.requirements[0].keywords.length > 0 && json(found.parsed.requirements.map((r) => r.judgment)) === "[true,false,true]" && answersOf(found.item("judgment:r3")) === "rules=judgment" && answersOf(found.item("judgment:r1")) === `${ID.C}=judgment`);

  const ruleText = base.policyConstraints[0];
  const constraints = await parseJob({ a: read({ policyConstraints: ["Never share the discount table", "All refunds go through the finance portal", " "] }), b: read({ policyConstraints: ["Refunds go through the finance portal", "Economic buyer named"] }), c: read({ policyConstraints: ["The economic buyer is named", "The economic buyer is named"] }) });
  check("constraints: numbered by first appearance, the rules' first", json([1, 2, 3].map((n) => constraints.item(`constraint:${n}`)?.outcome)) === json(["agreed", "rejected", "agreed"]) && constraints.item("constraint:1")?.subject === ruleText && !constraints.item("constraint:4"), json(constraints.report.items));
  check("constraints: a stated one is in the result in the first member's words", json(constraints.parsed.policyConstraints) === json([ruleText, "Economic buyer named"]));
  const rejected = constraints.item("constraint:2");
  check("constraints: one nobody stated is left out and stays in the table with who proposed it", rejected?.note === "not stated in the objective" && rejected.applied === undefined && json(rejected.answers) === json([{ member: ID.A, answer: "All refunds go through the finance portal", counted: false }, { member: ID.B, answer: "Refunds go through the finance portal", counted: false }]));
  const share = await parseJob({ a: read({ policyConstraints: ["amount buyer priority giraffe zebra", "discount customers giraffe zebra lion"] }) });
  check("constraints: three keywords in five are stated, two in five are not", share.item("constraint:2")?.outcome === "single" && share.item("constraint:3")?.outcome === "rejected", json(share.report.items.slice(3)));
  const alike = { objectiveText: `${objective}\nNever share the discount table with suppliers.`, appName: "Orders" };
  const kept = await parseJob({ a: read() }, {}, alike);
  check("constraints: two similar sentences of the rules are one item and both stay in the result", kept.parsed.policyConstraints.length === 2 && kept.report.items.filter((i) => i.kind === "constraint").length === 1);

  const words = await parseJob({ a: read({ title: " ", population: "Clerks", objectHints: ["thing"], entryHints: [], confidence: 0.95 }), b: read({ title: "B title", population: "Others", successDefinition: "Done", targetBehavior: "Do it", entryHints: ["mail"], confidence: 0.3 }) });
  check("wording: the first value that is not empty, else the rules'; hints are the rules' when they have any; the largest confidence", words.parsed.title === "B title" && words.parsed.population === "Clerks" && words.parsed.successDefinition === "Done" && words.parsed.targetBehavior === "Do it" && json(words.parsed.objectHints) === json(base.objectHints) && json(words.parsed.entryHints) === '["mail"]' && words.parsed.confidence === 0.95);
  const fromMail = { objectiveText: `${objective}\nStart from a request.`, appName: "Orders" };
  check("wording: entry hints of the rules stay", json((await parseJob({ a: read({ entryHints: ["mail"], objectHints: ["thing"] }) }, {}, fromMail)).parsed.entryHints) === '["request"]');
  const blank = await parseJob({ a: read() });
  check("wording: an empty reading changes nothing", json(blank.parsed) === json(base) && blank.planner.kindFor("parseObjective") === "heuristic" && words.planner.kindFor("parseObjective") === "ensemble");
}

async function mappingJob() {
  const amount = need("r2", "Amount");
  const gap = need("r3", "Zebra");
  const parsed = parsedOf(buyer, amount, gap);
  const rules = await planWith(heuristic, parsed);
  const score = requirementFieldScore(buyer, s2.page.fields[0]);
  check("fixture: the rules place the judgment weakly, the amount firmly, and the gap nowhere", score >= 0.3 && score < 0.5 && json(rules.at) === json({ r2: at("f:amount"), r1: at("f:owner") }), json(rules.at));

  const silent = await mapJob({ a: mapped([]) }, parsed);
  check("mapping: nobody answers for the gap, and the plan is the rules'", silent.item("mapping:r3")?.outcome === "silent" && silent.item("mapping:r3")?.applied === undefined && json(silent.wf.steps) === json(rules.wf.steps) && silent.planner.kindFor("mapFields") === "heuristic");
  check("mapping: the rules' answer counts for a judgment requirement at any score", silent.item("mapping:r1")?.answers[0].counted === true && silent.item("mapping:r1")?.answers[0].confidence === score && silent.item("mapping:r1")?.applied === at("f:owner"));
  const routine = await mapJob({}, parsedOf({ ...buyer, judgment: false }));
  check("mapping: for a routine one only from 0.5", routine.item("mapping:r1")?.answers[0].member === "rules" && routine.item("mapping:r1")?.answers[0].counted === false, answersOf(routine.item("mapping:r1")));

  const filled = await mapJob({ a: mapped([map("r3", "s1", "f:remarks")]), b: mapped([map("r3", "s1", "f:remarks")]) }, parsed);
  check("mapping: models that agree fill the gap", filled.item("mapping:r3")?.outcome === "agreed" && filled.item("mapping:r3")?.applied === at("f:remarks") && filled.at.r3 === at("f:remarks") && filled.planner.kindFor("mapFields") === "ensemble");
  check("mapping: and the others stay where they were", filled.at.r1 === rules.at.r1 && filled.at.r2 === rules.at.r2);
  const one = await mapJob({ a: mapped([map("r3", "s1", "f:remarks", 0.5)]), b: mapped([map("r3", "s2", "f:shipping", 0.49)]) }, parsed);
  check("mapping: a confidence of 0.5 counts, one below is listed and decides nothing", one.item("mapping:r3")?.outcome === "single" && one.at.r3 === at("f:remarks") && answersOf(one.item("mapping:r3")) === `${ID.A}=f:remarks ${ID.B}?=f:shipping`, answersOf(one.item("mapping:r3")));
  const split = await mapJob({ a: mapped([map("r3", "s1", "f:remarks")]), b: mapped([map("r3", "s2", "f:shipping")]), c: mapped([map("r3", "s1", "f:remarks")]) }, parsed);
  check("dispute: two against one is not a decision", split.item("mapping:r3")?.outcome === "disputed" && split.item("mapping:r3")?.applied === undefined && split.at.r3 === undefined && json(split.wf.steps) === json(rules.wf.steps) && split.planner.kindFor("mapFields") === "ensemble");
  check("dispute: reported with every position, words for a person and who said it", json(split.report.disputes) === json([{ itemId: "mapping:r3", requirementId: "r3", options: [{ answer: at("f:remarks"), label: "Remarks on Basics", members: [ID.A, ID.C] }, { answer: at("f:shipping"), label: "Shipping on Owner", members: [ID.B] }] }]), json(split.report.disputes));
  const against = await mapJob({ a: mapped([map("r2", "s1", "f:remarks")]) }, parsed);
  check("dispute: a model against confident rules; the rules' plan stands and is named", against.report.disputes[0]?.inForce === at("f:amount") && against.at.r2 === at("f:amount") && json(against.report.disputes[0].options[0].members) === json(["rules", "rules:names"]));
  const judged = await mapJob({ a: mapped([map("r1", "s1", "f:remarks")]), b: mapped([map("r1", "s1", "f:remarks")]) }, parsed);
  check("dispute: a judgment requirement does not move, whoever agrees", judged.item("mapping:r1")?.outcome === "disputed" && judged.at.r1 === at("f:owner"));
  const weaklyMoved = await mapJob({ a: mapped([map("r1", "s1", "f:remarks")]) }, parsedOf({ ...buyer, judgment: false }));
  check("mapping: a routine requirement the rules place weakly is moved", weaklyMoved.at.r1 === at("f:remarks") && weaklyMoved.item("mapping:r1")?.outcome === "single");
  check("mapping: the step it left keeps the rules' mode as its ceiling", weaklyMoved.step("s2")?.mode === "assist");

  const unreal = await mapJob({ a: mapped([map("r3", "s1", "f:nowhere"), map("r3", "s7", "f:remarks"), map("r3", "s2", "f:remarks"), map("r3", "s1", "f:remarks", 0.6), map("r3", "s2", "f:shipping", 1), map("r9", "s1", "f:remarks")]) }, parsed);
  check("mapping: the first one that names a state and a field that exist is the member's answer", answersOf(unreal.item("mapping:r3")) === `${ID.A}=f:remarks` && !unreal.item("mapping:r9"));
  const quantity = need("r4", "Zebra stripes");
  const s1b = { ...s1, id: "s1b", screenNodeId: "screen:s1b", parentId: "s1", depth: 2 };
  const twice = await mapJob({ a: mapped([map("r4", "s1", "f:quantity")]), b: mapped([map("r4", "s1b", "f:quantity")]), c: mapped([map("r4", "s1", "f:quantity-2")]) }, parsedOf(quantity), {}, [s0, s1, s1b, s2, s3]);
  check("mapping: the same form through another state and another row of one field are one position", twice.item("mapping:r4")?.outcome === "agreed" && twice.item("mapping:r4")?.answers.length === 3 && twice.at.r4 === at("f:quantity") && twice.report.disputes.length === 0, answersOf(twice.item("mapping:r4")));
  const lineA = stateOf("la", FORM, "Line one", [el("q1", "Pieces (line 1)", "textbox")], next, 1, "s0");
  const lineB = stateOf("lb", FORM, "Line two", [el("q2", "Pieces (line 2)", "textbox")], [el("button:create", "Create order", "button", { commit: true })], 2, "la");
  const spread = await mapJob({ a: mapped([map("r4", "la", "q1")]), b: mapped([map("r4", "lb", "q2")]) }, parsedOf(quantity), {}, [s0, lineA, lineB]);
  check("mapping: also when the rows are in different states of one route", spread.item("mapping:r4")?.outcome === "agreed" && spread.report.disputes.length === 0);
  const policy = await mapJob({ a: mapped([map("p1", "s1", "f:remarks")]) }, parsedOf(amount, need("p1", "Never do it", { kind: "policy" })));
  check("mapping: only field requirements have an item", policy.report.items.filter((i) => i.kind === "mapping").length === 1);

  // The two other rule readers.
  const names = await mapJob({}, parsedOf(need("r5", "Remarks", { text: "Something else" })));
  check("names: the hint and nothing else is compared", names.item("mapping:r5")?.answers.some((a) => a.member === "rules:names" && a.counted && a.confidence === 1 && a.answer === at("f:remarks")) === true);
  const near = stateOf("n", FORM, "Near", [el("x", "Zebra", "textbox"), el("y", "zebra", "textbox")], [el("button:create", "Create order", "button", { commit: true })], 1, "s0");
  check("names: two positions that close are undecided", (await mapJob({}, parsedOf(gap), {}, [s0, near])).item("mapping:r3")?.answers.find((a) => a.member === "rules:names")?.counted === false);
  // Two words of three in common: 0.54.
  const third = stateOf("n", FORM, "Third", [el("x", "giraffe lion tiger", "textbox")], [el("button:create", "Create order", "button", { commit: true })], 1, "s0");
  const partly = (await mapJob({}, parsedOf(need("r3", "zebra giraffe lion")), {}, [s0, third])).item("mapping:r3")?.answers.find((a) => a.member === "rules:names");
  const apart = await parseJob({ a: read({ policyConstraints: ["zebra giraffe lion", "giraffe lion tiger"] }) });
  check("names and constraints: 0.54 is not the same", partly?.counted === false && partly.confidence! > 0.5 && apart.report.items.filter((i) => i.kind === "constraint").length === 3, json(partly));
  // 0.9 against 0.8475 and against 0.8: five words in another order, with one and with two more.
  const words = "zebra giraffe lion tiger otter";
  const closeTo = async (extra: string) => {
    const pair = stateOf("n", FORM, "Near", [el("x", "otter tiger lion giraffe zebra", "textbox"), el("y", `otter tiger lion giraffe zebra ${extra}`, "textbox")], [el("button:create", "Create order", "button", { commit: true })], 1, "s0");
    return (await mapJob({}, parsedOf(need("r3", words)), {}, [s0, pair])).item("mapping:r3")?.answers.find((a) => a.member === "rules:names");
  };
  const margins = [await closeTo("panda"), await closeTo("panda koala"), await closeTo("panda koala badger")];
  check("names: within 0.1 is undecided, at exactly 0.1 too, beyond it is not", margins.map((a) => a?.counted).join() === "false,false,true" && margins.every((a) => a?.answer === at("x")), json(margins));
  const low = (await mapJob({}, parsedOf(need("r5", "Shipping giraffe lion")))).item("mapping:r5");
  check("names: below 0.6 nothing counts, and no word in common is no answer", low?.answers.every((a) => a.member !== "rules:names" || (a.confidence! >= 0.6) === a.counted) === true && !(silent.item("mapping:r3")?.answers.length), json(low));
  const urgent = need("r6", "Zebra", { expectation: { fieldHint: "Zebra", acceptedValues: ["urgent", "Immediate"] } });
  const byOption = await mapJob({}, parsedOf(urgent));
  check("options: the one position that offers an accepted value, in any case", byOption.item("mapping:r6")?.answers.some((a) => a.member === "rules:options" && a.counted && a.answer === at("f:priority")) === true, answersOf(byOption.item("mapping:r6")));
  const speed = { ...s1, page: { ...s1.page, fields: [...s1.page.fields, el("f:speed", "Speed", "combobox", { options: ["Urgent"] })] } };
  check("options: two positions decide nothing", (await mapJob({}, parsedOf(urgent), {}, [s0, speed, s2, s3])).item("mapping:r6")?.answers.some((a) => a.member === "rules:options" && a.counted) === false);

  // What the plan does with a hint.
  const dialog = { ...stateOf("sd", FORM, "Dialog", [el("f:inside", "Inside", "textbox")], [], 2, "s1") };
  dialog.page.dialogs = ["Dialog"];
  const dropped = await mapJob({ a: mapped([map("r3", "sd", "f:inside"), map("r1", "s1", "f:remarks")]) }, parsedOf(gap, { ...buyer, judgment: false }), {}, [s0, s1, dialog, s2, s3]);
  check("hints: one the plan cannot follow is dropped with its note, the other stays", dropped.item("mapping:r3")?.note === "the plan could not place it there" && dropped.item("mapping:r3")?.applied === undefined && dropped.at.r3 === undefined && dropped.at.r1 === at("f:remarks"), json(dropped.report.items));

  // The decision model.
  const pick = (key: string | null, probability: number) => () => ({ key, name: key, probability, confidence: 0.9, latencyMs: 1 });
  const decided = await mapJob({}, parsedOf(gap), { decider: deciderOf({ mapping: pick("f:remarks", 0.8), judgment: () => [{ id: "r3", judgment: 0.89 }] }) });
  check("decision: an accepted choice counts", decided.item("mapping:r3")?.outcome === "single" && decided.at.r3 === at("f:remarks") && answersOf(decided.item("mapping:r3")) === "decision=f:remarks" && jobOf(decided.report, "decision", "mapFields")?.status === "answered" && !decided.item("judgment:r3"));
  const unsure = await mapJob({}, parsedOf(gap), { decider: deciderOf({ mapping: pick("f:remarks", 0.79) }) });
  check("decision: one below ACCEPT_PROBABILITY is listed", answersOf(unsure.item("mapping:r3")) === "decision?=f:remarks" && unsure.at.r3 === undefined);
  const absurd = await mapJob({}, parsedOf(gap, amount), { decider: deciderOf({ mapping: pick("f:remarks", 7), judgment: () => [{ id: "r2", judgment: 7 }] }) });
  check("decision: a probability that is none decides nothing", absurd.at.r3 === undefined && absurd.step("s1")?.judgment === false);
  const flagged = await mapJob({ a: mapped([map("r8", "s1", "f:remarks")]) }, parsedOf(need("r8", "Decision-maker owner of the purchase", { keywords: ["buyer"] }), amount), { decider: deciderOf({ judgment: (ids) => ids.map((id) => ({ id, judgment: 0.9 })) }) });
  check("decision: its flag makes the rules' weak answer count, so the requirement stays", flagged.item("mapping:r8")?.outcome === "disputed" && flagged.at.r8 === at("f:owner") && flagged.step("s2")?.mode === "guide" && flagged.step("s2")?.judgment === true, json(flagged.report.items));
  check("decision: and joins the judgment items, made here for an objective read elsewhere", answersOf(flagged.item("judgment:r2")) === "decision=judgment" && flagged.item("judgment:r2")?.outcome === "single" && answersOf(flagged.item("judgment:r8")) === "rules=judgment decision=judgment");
  const both = ensemble({}, { decider: deciderOf({ judgment: () => [{ id: "r2", judgment: 0.95 }, { id: "r1", judgment: 0.95 }, { id: "zz", judgment: 1 }] }) });
  const readParsed = await both.planner.parseObjective(input);
  await planWith(both.planner, readParsed);
  await planWith(both.planner, readParsed);
  const bothReport = both.planner.takeEnsemble();
  check("decision: its flags join the objective's items once, and an unknown id none", itemOf(bothReport, "judgment:r2")?.outcome === "agreed" && itemOf(bothReport, "judgment:r1")?.answers.length === 1 && bothReport.items.filter((i) => i.kind === "judgment").length === 3);
  let certain = 0.95;
  const changes = ensemble({}, { decider: deciderOf({ judgment: () => [{ id: "r2", judgment: certain }] }) });
  await planWith(changes.planner, parsed);
  certain = 0;
  await planWith(changes.planner, parsed);
  check("decision: planning again leaves nothing of its earlier flags", !changes.planner.takeEnsemble().items.some((i) => i.kind === "judgment"));
  const hangs = ensemble({ a: mapped([map("r3", "s1", "f:remarks")]) }, { decider: { ...deciderOf({}), chooseMapping: () => new Promise(() => {}) } as Decider, callDeadlineMs: 50 });
  let deciderAsked = 0;
  const waits: (PlannerWait | null)[] = [];
  hangs.planner.onWait = (w) => waits.push(w);
  const hanging = planWith(hangs.planner, parsedOf(gap));
  await flush();
  const modelsBack = waits.length === 2;
  await tick(50);
  const hung = await hanging;
  check("decision: one that never answers is given up like any member", hung.at.r3 === at("f:remarks") && json(jobOf(hangs.planner.takeEnsemble(), "decision", "mapFields")) === json({ status: "failed", reason: "no answer in time", latencyMs: 50 }) && modelsBack);
  const release = deferred<null>();
  const slowDecider = ensemble({}, { decider: { ...deciderOf({}), chooseMapping: () => (deciderAsked++, release.promise), assessJudgment: async () => (deciderAsked++, null) } as Decider, callDeadlineMs: 50 });
  const slowJob = planWith(slowDecider.planner, parsedOf(gap, need("r4", "Giraffe")));
  await tick(50);
  await slowJob;
  release.resolve(null);
  await flush();
  check("decision: once given up it is asked nothing more", deciderAsked === 1);
  const throws = await mapJob({}, parsed, { decider: deciderOf({ judgment: () => { throw new Error(); } }) });
  const down = await mapJob({}, parsed, { decider: deciderOf({ lastError: "secret text" }) });
  check("decision: a throw and no answer at all are its failure", [throws, down].every((x) => jobOf(x.report, "decision", "mapFields")?.reason === "call failed" && json(x.wf.steps) === json(rules.wf.steps)) && !json(down.report).includes("secret text"));
  const vandal = await mapJob({}, parsedOf(gap), { decider: deciderOf({ mapping: (i) => { i.requirement.text = "changed"; i.candidates[0].field.name = "changed"; return null; } }) });
  check("decision: it works on a copy", gap.text === "Zebra" && s1.page.fields[0].name === "Amount" && vandal.at.r3 === undefined);
}

async function rulings() {
  const gap = need("r3", "Zebra");
  const parsed = parsedOf(buyer, need("r2", "Amount"), gap);
  const offers = { a: mapped([map("r3", "s1", "f:remarks"), map("r1", "s1", "f:remarks")]), b: mapped([map("r3", "s2", "f:shipping")]) };
  const rule = (over: Partial<Ruling> = {}): Ruling => ({ itemId: "mapping:r3", answer: at("f:shipping"), among: [at("f:shipping"), at("f:remarks")], by: "Ada", at: 10, ...over });
  const run = (...given: Ruling[]) => mapJob(offers, parsed, { rulings: given });
  const fit = await run(rule());
  check("ruling: one that fits settles the item, in any order of the positions", fit.item("mapping:r3")?.outcome === "ruled" && fit.item("mapping:r3")?.applied === at("f:shipping") && fit.at.r3 === at("f:shipping") && json(fit.report.rulingsApplied) === '["mapping:r3"]' && fit.report.rulingsIgnored.length === 0 && json(fit.report.disputes.map((d) => d.requirementId)) === '["r1"]' && fit.planner.kindFor("mapFields") === "ensemble");
  for (const [name, over] of [["another position was on offer", { among: [at("f:shipping"), at("f:remarks"), at("f:amount")] }], ["another took the place of one", { among: [at("f:shipping"), at("f:amount")] }], ["one is missing", { among: [at("f:shipping")] }], ["it chose something not on offer", { answer: at("f:amount") }], ["the item is not there", { itemId: "mapping:r77" }], ["the item is not disputed", { itemId: "mapping:r2", among: [at("f:amount")], answer: at("f:amount") }]] as [string, Partial<Ruling>][]) {
    const stale = await run(rule(over));
    check(`ruling: not applied and listed when ${name}`, stale.item("mapping:r3")?.outcome === "disputed" && stale.at.r3 === undefined && json(stale.report.rulingsIgnored) === json([over.itemId ?? "mapping:r3"]) && stale.report.rulingsApplied.length === 0);
  }
  const mine = await run(rule({ answer: null }));
  check("ruling: none of these makes it a judgment requirement and applies nothing", mine.item("mapping:r3")?.outcome === "ruled" && mine.item("mapping:r3")?.applied === undefined && mine.at.r3 === undefined && json(mine.report.rulingsApplied) === '["mapping:r3"]');
  const amountDispute = { a: mapped([map("r2", "s1", "f:remarks")]) };
  const mineAmount = await mapJob(amountDispute, parsed, { rulings: [rule({ itemId: "mapping:r2", answer: null, among: [at("f:amount"), at("f:remarks")] })] });
  check("ruling: and its step is guided", mineAmount.at.r2 === at("f:amount") && mineAmount.step("s1")?.mode === "guide" && mineAmount.step("s1")?.judgment === true && parsed.requirements[1].judgment === false);
  const keep = await mapJob(amountDispute, parsed, { rulings: [rule({ itemId: "mapping:r2", answer: at("f:amount"), among: [at("f:amount"), at("f:remarks")] })] });
  check("ruling: for where the rules have it", keep.item("mapping:r2")?.applied === at("f:amount") && json(keep.wf.steps) === json((await planWith(heuristic, parsed)).wf.steps) && keep.planner.kindFor("mapFields") === "ensemble");
  const two = await run(rule({ at: 20, answer: at("f:remarks") }), rule({ at: 10 }), rule({ at: 30, among: [] }));
  check("ruling: the newest that fits counts; a newer one that does not fit is listed", two.at.r3 === at("f:remarks") && json(two.report.rulingsIgnored) === '["mapping:r3"]' && json(two.report.rulingsApplied) === '["mapping:r3"]');
  const judged = await run(rule({ itemId: "mapping:r1", answer: at("f:remarks"), among: [at("f:owner"), at("f:remarks")] }));
  check("ruling: a person can move a judgment requirement; both steps stay guided", judged.at.r1 === at("f:remarks") && judged.step("s1")?.mode === "guide" && judged.step("s2")?.mode === "guide" && judged.step("s2")?.judgment === true && judged.step("s2")?.requirementIds.length === 0);
}

async function guard() {
  const zebra = need("r2", "Zebra");
  const giraffe = need("r4", "Giraffe");
  const over = [...states, s9];
  const start = { ...parsedOf({ ...buyer }, zebra, giraffe), objectHints: [] };
  const hints = [map("r2", "s9", "f:case"), map("r4", "s9", "f:topic")];
  const rules = await planWith(heuristic, start, over);
  const forced = await planWith(heuristic, { ...start, requirements: [buyer, need("r2", "Stripe case"), need("r4", "Topic")] }, over);
  check("fixture: the two hints together make the other form win", rules.at.r1 === at("f:owner") && forced.at.r1 === undefined && forced.at.r4 === at("f:topic", s9.route), json([rules.at, forced.at]));
  const held = await mapJob({ a: mapped(hints) }, start, {}, over);
  check("guard: every hint is given up when a judgment requirement would leave its screen", json(held.wf.steps) === json(rules.wf.steps) && ["mapping:r2", "mapping:r4"].every((id) => held.item(id)?.note === "given up: it would move a judgment requirement" && held.item(id)?.applied === undefined && held.item(id)?.outcome === "single"), json(held.report.items));
  const firm = need("r5", "Amount");
  const settled = await mapJob({ a: mapped([...hints, map("r6", "s9", "f:topic")]) }, { ...start, requirements: [...start.requirements, firm, need("r6", "Walrus")] }, {}, over);
  check("guard: an answer the rules' plan already has is no hint and is not given up", settled.item("mapping:r5")?.applied === at("f:amount") && settled.item("mapping:r5")?.note === undefined && /judgment requirement$/.test(settled.item("mapping:r2")?.note ?? ""), json(settled.report.items.map((i) => [i.id, i.note])));
  const overruled = await mapJob({ a: mapped(hints), b: mapped([map("r2", "s1", "f:remarks")]) }, start, { rulings: [{ itemId: "mapping:r2", answer: at("f:case", s9.route), among: [at("f:case", s9.route), at("f:remarks")], by: "Ada", at: 1 }] }, over);
  check("guard: a ruling given up with the hints is ruled, but not listed as applied", overruled.item("mapping:r2")?.outcome === "ruled" && /judgment requirement$/.test(overruled.item("mapping:r2")?.note ?? "") && overruled.report.rulingsApplied.length === 0 && overruled.report.rulingsIgnored.length === 0 && json(overruled.at) === json(rules.at), json(overruled.report));
  const routine = { ...start, requirements: [{ ...buyer, judgment: false }, zebra, giraffe] };
  const quiet = await mapJob({ a: mapped(hints) }, routine, {}, over);
  check("guard: nor does a requirement nobody asked to move leave its field", quiet.at.r1 === at("f:owner") && /^given up: /.test(quiet.item("mapping:r2")?.note ?? "") && quiet.item("mapping:r2")?.note !== held.item("mapping:r2")?.note);
  const all = await mapJob({ a: mapped([...hints, map("r1", "s9", "f:case")]) }, routine, {}, over);
  check("guard: a form that every requirement was asked to move to may win", all.at.r4 === at("f:topic", s9.route) && all.at.r1 === at("f:case", s9.route), json([all.at, all.report.items.map((i) => i.note)]));
  const ruled = await mapJob({ a: mapped([...hints, map("r1", "s1", "f:remarks")]) }, start, { rulings: [{ itemId: "mapping:r1", answer: at("f:remarks"), among: [at("f:owner"), at("f:remarks")], by: "Ada", at: 1 }] }, over);
  check("guard: a plan never leaves a requirement where neither the rules nor its item have it", [at("f:owner"), at("f:remarks")].includes(ruled.at.r1), json([ruled.at, ruled.report.items.map((i) => [i.id, i.applied, i.note])]));
}

async function modes() {
  const parsed = parsedOf(buyer, need("r2", "Amount"));
  const rules = await planWith(heuristic, parsed);
  check("fixture: act to open, assist, guide, commit", json(rules.wf.steps.map((s) => s.mode)) === '["act","assist","guide","act"]' && rules.commit?.screenId === "screen:s3", json(rules.wf.steps.map((s) => [s.screenId, s.mode])));
  const raised = await mapJob({ a: mapped([], states.map((s) => mode(s.id, "act"))) }, parsed);
  check("modes: nothing is raised, the rules' rationale stays, and the item is cautious", json(raised.wf.steps) === json(rules.wf.steps) && raised.report.items.filter((i) => i.kind === "mode").map((i) => i.outcome).join() === "agreed,cautious,cautious", json(raised.report.items));
  const lowered = await mapJob({ a: mapped([], [mode("s1", "act", "easy")]), b: mapped([], [mode("s1", "guide", "careful")]), c: mapped([], [mode("s1", "guide", "also careful")]) }, parsed);
  const step = lowered.step("s1")!;
  const item = lowered.item(`mode:${step.id}`);
  check("modes: the least automation is in force, with the words of the first member that proposed it", step.mode === "guide" && step.modeRationale === "careful (language model)" && item?.outcome === "cautious" && item.applied === "guide" && item.subject === step.id && json(item.answers.map((a) => a.answer)) === '["assist","act","guide","guide"]' && item.answers[0].member === "rules");
  const node = lowered.graph.nodes.find((n) => n.type === "step" && n.id.endsWith(`/${step.id}`));
  check("modes: the graph shows what holds", node?.data?.mode === "guide" && node.description === "careful (language model)");
  const equal = await mapJob({ a: mapped([], [mode("s1", "assist", "mine")]) }, parsed);
  check("modes: a proposal equal to the ceiling changes nothing", json(equal.wf.steps) === json(rules.wf.steps) && equal.report.items.some((i) => i.kind === "mode" && i.outcome === "agreed") && equal.planner.kindFor("mapFields") === "heuristic");
  const commit = await mapJob({ a: mapped([], [mode("s3", "guide"), mode("s77", "guide")]) }, parsed);
  check("modes: the commit step is not changed and has no item, nor has an unknown state", json(commit.wf.steps) === json(rules.wf.steps) && !commit.report.items.some((i) => i.kind === "mode"));
  const entry = await mapJob({ a: mapped([], [mode("s0", "guide")]) }, parsed);
  check("modes: an entry applies to its own state's step", json(entry.wf.steps.map((s) => s.mode)) === '["guide","assist","guide","act"]');
  const graphNodes = (await mapJob({ a: mapped([map("r9", "s1", "f:remarks")]) }, parsedOf(need("r9", "Zebra")))).graph.nodes.filter((n) => n.type === "workflow").length;
  check("modes: only the final plan is in the caller's graph", graphNodes === 1);
}

async function whole() {
  // Order of arrival.
  const parsed = parsedOf(buyer, need("r2", "Amount"), need("r3", "Zebra"));
  const mappings = [mapped([map("r3", "s1", "f:remarks")], [mode("s1", "guide", "A")]), mapped([map("r3", "s2", "f:shipping")], [mode("s1", "guide", "B")]), mapped([map("r2", "s1", "f:remarks")])];
  const readings = [read({ title: "A", policyConstraints: ["Economic buyer named"] }), read({ title: "B", policyConstraints: ["Priority amount"] }), read({ title: "C" })];
  const inOrder = async (order: number[]) => {
    const pending: ReturnType<typeof deferred<MemberReply>>[] = [];
    const wait: Answer = () => (pending.push(deferred<MemberReply>()), pending[pending.length - 1].promise);
    const e = ensemble({ a: wait, b: wait, c: wait });
    const settle = async (replies: MemberReply[]) => {
      await flush();
      const now = pending.splice(0);
      for (const i of order) {
        now[i].resolve(replies[i]);
        await flush();
      }
    };
    const first = e.planner.parseObjective(input);
    await settle(readings);
    const objectiveResult = await first;
    const second = planWith(e.planner, parsed);
    await settle(mappings);
    return json([objectiveResult, (await second).wf.steps, e.planner.takeEnsemble(), e.planner.takeCalls()]);
  };
  const outcomes = [];
  for (const order of [[0, 1, 2], [2, 1, 0], [1, 2, 0]]) outcomes.push(await inOrder(order));
  check("order: the replies' order leaves no trace in plan, report or records", new Set(outcomes).size === 1);

  const e = await mapJob({ a: mappings[0], b: mappings[1] }, parsed);
  const untouched = json(e.report);
  const copy = e.planner.takeEnsemble();
  copy.items[0].answers.length = 0;
  copy.members[0].id = "changed";
  copy.budget.limit.maxCalls = 0;
  copy.disputes[0].options[0].members.push("changed");
  copy.items.push(copy.items[0]);
  check("copies: what the caller does to a report stays with the caller", json(e.planner.takeEnsemble()) === untouched);
  check("the inputs are not changed", json(parsed) === json(parsedOf(buyer, need("r2", "Amount"), need("r3", "Zebra"))));
  const fresh = ensemble({ a: read() });
  check("kind: before a job, the ensemble when a model would be asked", fresh.planner.kind === "ensemble" && fresh.planner.kindFor("parseObjective") === "ensemble" && ensemble({}).planner.kindFor("mapFields") === "heuristic" && ensemble({ a: read() }, { budget: { maxCalls: 0 } }).planner.kindFor("mapFields") === "heuristic" && ensemble({ a: read() }, { jobs: { mapFields: { configured: false, provider: "none" } } }).planner.kindFor("mapFields") === "heuristic");
  check("kind: the other two jobs are the rules'", fresh.planner.kindFor("diagnose") === "heuristic" && fresh.planner.kindFor("composeAssistance") === "heuristic");
  const step = e.wf.steps[1];
  check("the other two jobs are answered by the rules", json(await fresh.planner.diagnose({ step, workflow: e.wf, requirements: [], signals: [] })) === json(await heuristic.diagnose({ step, workflow: e.wf, requirements: [], signals: [] })) && fresh.asked.length === 0);
  check("labels: the new kind has its words, and no planner is built for it by default", plannerVendor("ensemble") === "Ensemble" && plannerWord("ensemble") === "ensemble" && plannerLabel("ensemble") === "Ensemble planner" && !(createPlanner("ensemble") instanceof EnsemblePlanner));
  await e.planner.parseObjective(input);
  check("another objective starts another table", e.planner.takeEnsemble().items.every((i) => i.job === "parseObjective") && e.planner.takeEnsemble().disputes.length === 0);
}

const AUTOMATION = { guide: 0, assist: 1, act: 2 } as const;
/** The properties of the brief on one plan. Returns what is broken. */
function broken(plan: Workflow, rules: Workflow, report: EnsembleReport, over: DiscoveredState[], rulesParsed: ParsedObjective): string[] {
  const out: string[] = [];
  const own = placed(rules, over);
  const now = placed(plan, over);
  for (const s of plan.steps) {
    const r = rules.steps.find((x) => x.screenId === s.screenId && x.index === s.index);
    if (r && !s.commit && (AUTOMATION[s.mode] > AUTOMATION[r.mode] || (r.judgment && !s.judgment))) out.push(`${s.id} rose`);
    if (s.commit && (!r?.commit || r.mode !== s.mode || r.modeRationale !== s.modeRationale || r.judgment !== s.judgment || json(r.actions.at(-1)) !== json(s.actions.at(-1)))) out.push("commit step");
    if (r && !s.commit && r.mode !== s.mode && itemOf(report, `mode:${s.id}`)?.applied !== s.mode && !s.requirementIds.some((id) => ["judgment", "mapping"].some((k) => itemOf(report, `${k}:${id}`)))) out.push(`${s.id} differs without an item`);
  }
  for (const r of rulesParsed.requirements.filter((x) => x.kind === "field")) {
    const item = itemOf(report, `mapping:${r.id}`);
    if (!item) out.push(`no item for ${r.id}`);
    if (item?.outcome === "disputed" && now[r.id] !== own[r.id]) out.push(`${r.id} moved in a dispute`);
    if (now[r.id] !== own[r.id] && item?.applied !== now[r.id]) out.push(`${r.id} moved without an item`);
    if (item?.applied !== undefined && item.applied !== now[r.id]) out.push(`${r.id}: the item says what is not in force`);
    if (r.judgment && own[r.id] && now[r.id] !== own[r.id] && item?.outcome !== "ruled") out.push(`${r.id} is a judgment and moved`);
  }
  return out;
}

async function recorded() {
  let seed = 7;
  const random = (n: number) => (seed = (seed * 48271) % 2147483647) % n;
  for (const id of DISCOVERED_TARGETS) {
    const { appName, startUrl, objective: text, states: found } = loadDiscovered(id);
    const own = await heuristic.parseObjective({ objectiveText: text, appName });
    const plan = (p: { inferWorkflow: HeuristicPlanner["inferWorkflow"] }, parsed: ParsedObjective) => p.inferWorkflow({ parsed, states: found, graph: createGraph("g"), startUrl });
    const rules = await plan(heuristic, own);
    const { planner } = ensemble({});
    const parsed = await planner.parseObjective({ objectiveText: text, appName });
    const wf = await plan(planner, parsed);
    const report = planner.takeEnsemble();
    const items = report.items.filter((i) => i.kind === "mapping");
    const before = placed(rules, found);
    const after = placed(wf, found);
    const moved = own.requirements.filter((r) => before[r.id] !== after[r.id]).map((r) => `${r.id}: ${before[r.id] ? positionLabel(before[r.id], found) : "nowhere"} → ${after[r.id] ? positionLabel(after[r.id], found) : "nowhere"}`);
    const steps = wf.steps.filter((s, i) => json(s) !== json(rules.steps[i])).length;
    console.log(`MEASURE ${id}: ${items.length} mapping items (${items.map((i) => `${i.subject} ${i.outcome}`).join(", ")}), ${report.disputes.length} disputes, ${moved.length} requirements elsewhere than in the rules' plan, ${steps} steps differ${moved.length ? ` | ${moved.join("; ")}` : ""}${report.disputes.map((d) => ` | ${d.requirementId}: ${d.options.map((o) => `${o.label} (${o.members.join(", ")})`).join(" vs ")}`).join("")}${items.filter((i) => i.note).map((i) => ` | ${i.id}: ${i.note}`).join("")}`);
    check(`${id}: without models the parse is the rules' own and the properties hold`, json(parsed) === json(own) && broken(wf, rules, report, found, parsed).length === 0, broken(wf, rules, report, found, parsed).join("; "));

    // Replies at random, among them impossible ones.
    const faults = new Set<string>();
    const outcomes = new Set<string>();
    const forms = found.filter((s) => s.page.fields.length);
    const pickState = () => (random(12) === 0 ? { id: "nowhere", page: { fields: [el("none", "None", "textbox")] } } : forms[random(forms.length)]);
    for (let round = 0; round < 40; round++) {
      const reply = (): MemberReply => {
        if (random(9) === 0) return { ok: false, error: "planner timed out" };
        const pairs = Array.from({ length: random(9) }, () => {
          const s = pickState();
          // Half of the time a field of the form in the plan, so that answers meet.
          const onForm = forms.filter((x) => x.route === rules.steps.at(-1)?.route);
          const chosen = random(2) ? s : onForm[random(onForm.length)];
          return map(`r${1 + random(6)}`, chosen.id, chosen.page.fields[random(chosen.page.fields.length)].key, random(11) / 10);
        });
        return mapped(pairs, Array.from({ length: random(6) }, () => mode(found[random(found.length)].id, ["guide", "assist", "act"][random(3)])));
      };
      const replies = { a: reply(), b: reply(), c: reply() };
      const judged = { ...own, requirements: own.requirements.map((r) => ({ ...r, judgment: r.judgment || random(4) === 0 })) };
      const first = ensemble(replies);
      await plan(first.planner, judged);
      const rulingsNow = first.planner.takeEnsemble().disputes.map((d, i): Ruling => ({ itemId: d.itemId, answer: random(4) ? d.options[random(d.options.length)].answer : null, among: d.options.map((o) => o.answer).slice(random(5) ? 0 : 1), by: "Ada", at: i }));
      const e = ensemble(replies, { rulings: random(2) ? rulingsNow : [], decider: random(2) ? deciderOf({ judgment: (ids) => ids.map((x) => ({ id: x, judgment: random(4) ? 0.1 : 0.95 })) }) : null });
      const rulesNow = await plan(heuristic, judged);
      const planned = await plan(e.planner, judged);
      const r = e.planner.takeEnsemble();
      for (const i of r.items) outcomes.add(i.outcome);
      for (const fault of broken(planned, rulesNow, r, found, judged)) faults.add(`round ${round}: ${fault}`);
    }
    check(`${id}: the properties hold for 40 rounds of random replies`, faults.size === 0, [...faults].slice(0, 5).join("; ") || [...outcomes].join(", "));
  }
}

(async () => {
  for (const part of [positions, membersAndBudget, guests, objectiveJob, mappingJob, rulings, guard, modes, whole, recorded]) await part();
  console.log(failed ? `\n${failed} of ${count} check(s) failed` : `\nAll checks passed (${count})`);
  process.exit(failed ? 1 : 0);
})();
