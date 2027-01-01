/**
 * The planning ensemble's core (no browser, no key, no network). Run from synforma/:
 *   npx tsx verify/ensemble.spec.ts
 * Several readers answer alone; where their counted answers agree the answer is used, where they differ nothing is
 * chosen. Verifies every rule of that: positions, the budget, a member as a guest whatever it does, the objective job,
 * the mapping job with its hints, guards and rulings, step modes, the report, and the five recorded applications.
 *
 * Time is a clock and timers of this file (`time`), so no check waits for a deadline.
 */
import type { Decider, JudgmentAssessment, MappingChoice } from "../lib/synforma/decisions/types";
import type { DiscoveredState } from "../lib/synforma/engine/explorer";
import { DEFAULT_ENSEMBLE_BUDGET, EnsemblePlanner, positionLabel, positionOf } from "../lib/synforma/ensemble";
import type { EnsembleItem, EnsembleOptions, MemberCall, MemberReply, Ruling } from "../lib/synforma/ensemble";
import { align } from "../lib/synforma/ensemble/align";
import { capModes, follow } from "../lib/synforma/ensemble/apply";
import { gather } from "../lib/synforma/ensemble/gather";
import { Positions } from "../lib/synforma/ensemble/positions";
import { createGraph, nodeId, upsertNode } from "../lib/synforma/graph/work-graph";
import { similarity } from "../lib/synforma/interaction/text";
import { plannerLabel } from "../lib/synforma/planner";
import { REMOTE_DEADLINE_MS } from "../lib/synforma/planner/deadlines";
import { HeuristicPlanner } from "../lib/synforma/planner/heuristic";
import type { ModelStatus, PlannerRequest } from "../lib/synforma/planner/protocol";
import { RemotePlanner } from "../lib/synforma/planner/remote";
import type { PlannerWait } from "../lib/synforma/planner/types";
import type { PageModel, ParsedObjective, Requirement, SemanticElement, Workflow } from "../lib/synforma/types";
import { DISCOVERED_TARGETS, loadDiscovered } from "./fixtures/discovered";

let failed = 0;
let count = 0;
function check(name: string, ok: boolean, detail = "") {
  count += 1;
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail && !ok ? ` — ${detail}` : ""}`);
  if (!ok) failed += 1;
}
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

// ── Time: a clock and timers that move only when a check says so ──
const realSetTimeout = globalThis.setTimeout;
const time = {
  now: 1_000_000,
  timers: new Map<number, { at: number; run: () => void }>(),
  next: 1,
  clock: () => time.now,
  /** Lets every promise that can settle do so. */
  settle: () => new Promise<void>((resolve) => setImmediate(() => setImmediate(resolve))),
  /** Moves the clock; `fire: false` is a machine too busy to run its timers. */
  async advance(ms: number, fire = true) {
    time.now += ms;
    if (fire) for (const [id, t] of [...time.timers]) if (t.at <= time.now && time.timers.delete(id)) t.run();
    await time.settle();
  },
};
Object.assign(globalThis, {
  setTimeout: (run: () => void, ms = 0) => {
    time.timers.set(time.next, { at: time.now + ms, run });
    return time.next++;
  },
  clearTimeout: (id: number) => void time.timers.delete(id),
});
const unhandled: unknown[] = [];
process.on("unhandledRejection", (e) => unhandled.push(e));

// ── An application with two forms: an order in two wizard screens, and a return on one ──
const el = (key: string, name: string, role: SemanticElement["role"], extra: Partial<SemanticElement> = {}): SemanticElement => ({ key, name, role, visible: true, path: [], ...extra }) as SemanticElement;
const stateOf = (id: string, route: string, heading: string, fields: SemanticElement[], actions: SemanticElement[], parentId?: string, extra: Partial<DiscoveredState> = {}): DiscoveredState =>
  ({
    id,
    label: heading,
    route,
    url: route,
    page: { url: route, title: heading, heading, headings: [heading], landmarks: [], elements: [...fields, ...actions], fields, actions, alerts: [], dialogs: [], tables: [], definitions: [], fingerprint: id, capturedAt: 0 } as unknown as PageModel,
    path: [],
    depth: parentId ? 1 : 0,
    parentId,
    revealed: {},
    screenNodeId: `screen:${id}`,
    ...extra,
  }) as DiscoveredState;
const ORDER = "/app/orders/new";
const RETURN = "/app/returns/new";
const appStates = (): DiscoveredState[] => [
  stateOf("home", "/app", "Home", [], [el("link:new", "New order", "link")]),
  stateOf("o1", ORDER, "Goods", [el("f:item", "Item code", "textbox"), el("f:quantity", "Quantity", "textbox"), el("f:quantity-line-2", "Quantity (line 2)", "textbox"), el("f:color", "Paint", "combobox", { options: ["Red", "Blue"] })], [el("b:next", "Next", "button")], "home"),
  stateOf("o2", ORDER, "Delivery", [el("f:warehouse", "Warehouse", "textbox"), el("f:carrier", "Carrier", "textbox"), el("f:notes", "Notes", "textarea")], [el("b:next", "Next", "button")], "o1", { depth: 2 }),
  stateOf("o3", ORDER, "Finish", [el("f:signature", "Signature", "textbox")], [el("b:create", "Create order", "button", { commit: true })], "o2", { depth: 3 }),
  stateOf("r1", RETURN, "New return", [el("f:receipt", "Receipt", "textbox"), el("f:damage", "Damage", "textbox"), el("f:shelf", "Shelf", "textbox")], [el("b:return", "Submit return", "button", { commit: true })], "home"),
];
const at = (key: string, route = ORDER) => `${route}::${key}`;
const reqOf = (id: string, hint: string, extra: Partial<Requirement> = {}): Requirement => ({ id, text: hint, kind: "field", keywords: [], judgment: false, expectation: { fieldHint: hint }, ...extra });
const parsedOf = (...requirements: Requirement[]): ParsedObjective => ({ title: "Order goods", population: "Buyers", targetBehavior: "Order goods", requirements, policyConstraints: [], successDefinition: "Done", objectHints: [], entryHints: [], confidence: 0.7 });
/** The rules place r1 and r2; r3 means nothing to them, and r4 is weak. */
const usual = () => parsedOf(reqOf("r1", "Item code"), reqOf("r2", "Warehouse"), reqOf("r3", "zzz qqq"));

// ── Members ──
const A: ModelStatus = { configured: true, provider: "claude", model: "a" };
const B: ModelStatus = { configured: true, provider: "local", model: "b" };
const C: ModelStatus = { configured: true, provider: "grok" };
const [idA, idB, idC] = ["model:claude/a", "model:local/b", "model:grok"];
const map = (requirementId: string, stateId: string, fieldKey: string, confidence = 0.9) => ({ requirementId, stateId, fieldKey, confidence, rationale: "because" });
const mode = (stateId: string, m: "guide" | "assist" | "act", rationale = "why") => ({ stateId, mode: m, rationale });
const mapping = (mappings: unknown[] = [], stepModes: unknown[] = []): MemberReply => ({ ok: true, result: { mappings, stepModes } });
/** Every model answers with what `replies` has for it, at once. */
const answering =
  (replies: Record<string, unknown>): MemberCall =>
  async (member) =>
    replies[member.id] as MemberReply;
const never: MemberCall = () => new Promise(() => {});
const planner = (options: Partial<EnsembleOptions>) => new EnsemblePlanner({ models: [A], call: async () => mapping(), now: time.clock, ...options });
const inputOf = (parsed: ParsedObjective, states = appStates()) => ({ parsed, states, graph: createGraph("g"), startUrl: "/app" });
const rulesPlan = (parsed: ParsedObjective, states = appStates()) => new HeuristicPlanner().inferWorkflow(inputOf(parsed, states));

interface Mapped {
  p: EnsemblePlanner;
  wf: Workflow;
  rules: Workflow;
  item: (id: string) => EnsembleItem | undefined;
  report: ReturnType<EnsemblePlanner["takeEnsemble"]>;
  graph: ReturnType<typeof createGraph>;
}
/** Runs the mapping job with members that answer at once. */
async function mapped(parsed: ParsedObjective, replies: Record<string, unknown>, options: Partial<EnsembleOptions> = {}, states = appStates()): Promise<Mapped> {
  const p = planner({ models: [A, B, C].filter((m) => (m.model ? `model:${m.provider}/${m.model}` : `model:${m.provider}`) in replies), call: answering(replies), ...options });
  const input = inputOf(parsed, states);
  const wf = await p.inferWorkflow(input);
  const report = p.takeEnsemble();
  return { p, wf, rules: await rulesPlan(parsed, states), report, item: (id) => report.items.find((x) => x.id === id), graph: input.graph };
}
/** The field key a plan fills for a requirement. */
const fieldOf = (wf: Workflow, id: string) => wf.steps.flatMap((s) => s.actions).find((a) => a.value === `{{req:${id}}}`)?.target;
const stepOn = (wf: Workflow, screen: string) => wf.steps.find((s) => s.screenId === `screen:${screen}` && !s.commit);
const deciderOf = (over: Partial<Decider>): Decider => ({ name: "Jev", lastError: null, chooseField: async () => null, chooseControl: async () => null, assessCommits: async () => null, chooseMapping: async () => null, assessJudgment: async () => [], ...over });
const choice = (key: string | null, probability: number): MappingChoice => ({ key, name: null, probability, confidence: probability, latencyMs: 1 });

async function positions() {
  const [, o1] = appStates();
  const [, quantity, line2] = o1.page.fields;
  check("position: route and key", positionOf(o1, o1.page.fields[0]) === at("f:item"));
  check("position: a row shares the position of the field without a marker", positionOf(o1, quantity) === at("f:quantity") && positionOf(o1, line2) === at("f:quantity"));
  const rows = (...names: string[]) => stateOf("x", "/x", "Lines", names.map((n, i) => el(`k${i}`, n, "textbox")), []);
  const keys = (s: DiscoveredState) => s.page.fields.map((f) => positionOf(s, f).split("::")[1]).join();
  check("position: without one, the lowest number, as a number", keys(rows("Price (line 10)", "Price (line 9)")) === "k1,k1");
  check("position: line, row and item in any case", keys(rows("Price", "Price (Row 3)", "PRICE", "Price (ITEM 12)")) === "k0,k0,k2,k0");
  check("position: other brackets, and a marker inside the name, are no rows", keys(rows("Price", "Price (net)", "Price (line 2) total", "(line 2)", "(line 3)")) === "k0,k1,k2,k3,k4");
  const cities = stateOf("x", "/x", "Addresses", [el("c1", "City", "textbox", { region: "Billing" }), el("c2", "City", "textbox", { region: "Shipping" }), el("c3", "City (line 2)", "textbox", { region: "Shipping" }), el("c4", "City", "textbox", { region: "Shipping" })], []);
  check("position: equal names under different headings are two fields, and so are two under one; a row goes with its own heading", keys(cities) === "c1,c2,c2,c4");
  check("position: another route is another position", positionOf(stateOf("y", "/y", "Y", [quantity], []), quantity) === "/y::f:quantity");
  check("label: the name without marker, then the state", positionLabel(at("f:quantity"), appStates()) === "Quantity on Goods" && positionLabel("/x::k1", [rows("Price (line 3)", "Price (line 2)")]) === "Price on Lines");
  const words = (...states: DiscoveredState[]) => states.flatMap((s) => s.page.fields.map((f) => positionLabel(positionOf(s, f), states)));
  const city = (route: string, ...regions: (string | undefined)[]) => stateOf(route, route, "Goods", regions.map((region, i) => el(`c${i}`, "City", "textbox", { region })), []);
  check("label: two with the same words get their region", same(words(city("/x", "Billing", "Shipping")), ["City (Billing) on Goods", "City (Shipping) on Goods"]));
  check("label: or their route, when the regions are equal or missing", same(words(city("/x", "Billing"), city("/y", "Billing")), ["City on Goods (/x)", "City on Goods (/y)"]) && same(words(city("/x", undefined), city("/y", undefined)), ["City on Goods (/x)", "City on Goods (/y)"]));
  check("label: or both", same(words(city("/x", "Billing", "Shipping"), city("/y", "Billing")), ["City (Billing) on Goods (/x)", "City (Shipping) on Goods (/x)", "City (Billing) on Goods (/y)"]));
  check("label: never the same, also when nothing tells them apart", same(words(city("/x", undefined, undefined, undefined)), ["City on Goods", "City on Goods (2)", "City on Goods (3)"]), words(city("/x", undefined, undefined, undefined)).join());
  check("label: one that is alone keeps its plain words", same(words(stateOf("x", "/x", "Goods", [el("a", "City", "textbox", { region: "Billing" })], [])), ["City on Goods"]));
  check("label: a position nobody has is given back", positionLabel("/gone::k", appStates()) === "/gone::k");
}

async function members() {
  const off: ModelStatus = { configured: false, provider: "openai", model: "x" };
  const ids = planner({ models: [A, off, { configured: true, provider: "heuristic" }, { configured: true, provider: "none" }, B, { ...A }, C], decider: deciderOf({}) })
    .takeEnsemble()
    .members.map((m) => `${m.id}|${m.kind}`);
  check("members: the rule readers, the models in order and once, the decision model", same(ids, ["rules|rules", "rules:names|rules", "rules:options|rules", `${idA}|model`, `${idB}|model`, `${idC}|model`, "decision|decision"]), ids.join());
  check("members: no decision model without a decider", !planner({ models: [] }).takeEnsemble().members.some((m) => m.id === "decision"));
  const before = planner({}).takeEnsemble();
  check("report: before any job it is empty", same([before.items, before.disputes, before.rulingsApplied, before.rulingsIgnored, before.rulingsUnmet, before.judgment], [[], [], [], [], [], []]) && before.members.every((m) => same(m.jobs, {})) && same(before.budget, { limit: DEFAULT_ENSEMBLE_BUDGET, calls: 0, tokens: 0, waitedMs: 0 }));
  check("label: the new kind has a name", plannerLabel("ensemble") === "Ensemble planner");
}

async function budget() {
  check("budget: the defaults", same(DEFAULT_ENSEMBLE_BUDGET, { maxMembers: 5, maxRounds: 1, maxDepth: 1, maxCalls: 10, maxTokens: 60_000, maxWallClockMs: 2 * REMOTE_DEADLINE_MS + 4_000 }));
  const refuses = (options: Partial<EnsembleOptions>) => {
    try {
      planner(options);
      return false;
    } catch (e) {
      return e instanceof RangeError;
    }
  };
  check("budget: rounds and depth can only be 1", refuses({ budget: { maxRounds: 2 } }) && refuses({ budget: { maxDepth: 0 } }) && !refuses({ budget: { maxRounds: 1, maxDepth: 1 } }));
  check("budget: a fraction, a negative number, NaN, infinity and a text are refused", [1.5, -1, NaN, Infinity, "3" as unknown as number].every((maxCalls) => refuses({ budget: { maxCalls } })) && !refuses({ budget: { maxCalls: 0 } }));
  check("budget: a call deadline that is no time is refused", refuses({ callDeadlineMs: NaN }) && refuses({ callDeadlineMs: -1 }));

  /** Both jobs, with the models of `asked` in the order they were called. */
  const both = async (options: Partial<EnsembleOptions>, reply: (task: string, id: string) => unknown = () => mapping()) => {
    const asked: string[] = [];
    const p = planner({ models: [A, B, C], ...options, call: async (m, r) => (asked.push(`${r.task}|${m.id}`), reply(r.task, m.id) as MemberReply) });
    const expected = p.kindFor("mapFields");
    const parsed = await p.parseObjective({ objectiveText: TEXT, appName: "App" });
    await p.inferWorkflow(inputOf(parsed));
    const { members: list, budget: used } = p.takeEnsemble();
    return { p, asked, used, expected, job: (id: string, job: "parseObjective" | "mapFields") => list.find((m) => m.id === id)?.jobs[job] };
  };
  const two = await both({ budget: { maxMembers: 2 } });
  check("budget: a model beyond maxMembers is never asked", two.asked.length === 4 && !two.asked.some((x) => x.endsWith(idC)) && same(two.job(idC, "mapFields"), { status: "dropped", reason: "budget: members" }) && same(two.job(idC, "parseObjective"), two.job(idC, "mapFields")));
  check("budget: maxMembers does not count the rules", two.job("rules", "mapFields")?.status === "answered");
  const five = await both({ budget: { maxCalls: 5 } });
  check("budget: calls count over both jobs, in member order", same(five.asked, [`parseObjective|${idA}`, `parseObjective|${idB}`, `parseObjective|${idC}`, `mapFields|${idA}`, `mapFields|${idB}`]) && same(five.job(idC, "mapFields"), { status: "dropped", reason: "budget: calls" }) && five.used.calls === 5, five.asked.join());
  check("budget: exactly enough calls drop nobody", (await both({ budget: { maxCalls: 6 } })).asked.length === 6);

  const usage = (inputTokens?: number, outputTokens?: number) => () => ({ ...mapping(), meta: { usage: { inputTokens, outputTokens } } });
  const spent = await both({ models: [A], budget: { maxTokens: 100 } }, usage(60, 40));
  check("budget: at maxTokens the next job starts no model call", spent.asked.length === 1 && same(spent.job(idA, "mapFields"), { status: "dropped", reason: "budget: tokens" }) && spent.used.tokens === 100);
  check("budget: one token below it does", (await both({ models: [A], budget: { maxTokens: 100 } }, usage(60, 39))).asked.length === 2);
  const reasons = async (limit: Partial<EnsembleOptions["budget"]>) => {
    const m = await both({ budget: limit }, usage(60, 40));
    return [idA, idB, idC].map((id) => m.job(id, "mapFields")?.reason);
  };
  check("budget: of several limits the reason is the first of members, calls, tokens, time", same(await reasons({ maxMembers: 2, maxCalls: 3, maxTokens: 200 }), ["budget: tokens", "budget: calls", "budget: members"]) && same(await reasons({ maxCalls: 4, maxTokens: 300 }), ["budget: tokens", "budget: calls", "budget: calls"]) && same(await reasons({ maxCalls: 9, maxTokens: 0, maxWallClockMs: 0 }), ["budget: tokens", "budget: tokens", "budget: tokens"]));
  const estimated = async (meta: unknown) => {
    const p = planner({ call: async () => ({ ...mapping([], [mode("nowhere", "act", "w".repeat(1000))]), meta }) as MemberReply });
    let request: PlannerRequest | undefined;
    const spy = planner({ call: async (_m, r) => ((request = r), mapping()) });
    await spy.inferWorkflow(inputOf(usual()));
    await p.inferWorkflow(inputOf(usual()));
    const result = { mappings: [], stepModes: [mode("nowhere", "act", "w".repeat(1000))] };
    return [p.takeEnsemble().budget.tokens, Math.ceil(JSON.stringify(request).length / 4) + Math.ceil(JSON.stringify(result).length / 4)];
  };
  const [none, half] = [await estimated(undefined), await estimated({ usage: { inputTokens: 5 } })];
  check("budget: tokens are estimated when not both counts are reported", none[0] === none[1] && half[0] === half[1], `${none} ${half}`);
  const broken = await both({ models: [A] }, () => {
    throw new Error("down");
  });
  check("budget: a failed call costs its request", broken.used.tokens > 2 && broken.job(idA, "parseObjective")!.tokens! + broken.job(idA, "mapFields")!.tokens! === broken.used.tokens);

  // Time: 1000 ms in all, 600 for one call.
  const timed = planner({ call: never, callDeadlineMs: 600, budget: { maxWallClockMs: 1000 } });
  const waits: (PlannerWait | null)[] = [];
  timed.onWait = (w) => waits.push(w);
  const first = timed.parseObjective({ objectiveText: TEXT, appName: "App" });
  await time.settle();
  await time.advance(600);
  const parsed = await first;
  await time.advance(50_000); // discovery
  const second = timed.inferWorkflow(inputOf(parsed));
  await time.settle();
  await time.advance(400);
  await second;
  check("budget: a job waits for what is left, and discovery does not count", waits[0]?.deadlineMs === 600 && waits[2]?.deadlineMs === 400 && timed.takeEnsemble().budget.waitedMs === 1000, JSON.stringify(waits));
  await timed.inferWorkflow(inputOf(parsed));
  check("budget: with no time left no model is asked", timed.takeEnsemble().budget.calls === 2 && same(timed.takeEnsemble().members[3].jobs.mapFields, { status: "dropped", reason: "budget: time" }));
  let consulted = 0;
  const spentTime = planner({ models: [], budget: { maxWallClockMs: 0 }, decider: deciderOf({ assessJudgment: async () => (consulted++, []) }) });
  await spentTime.inferWorkflow(inputOf(usual()));
  check("budget: nor the decision model", consulted === 0 && spentTime.takeEnsemble().members.at(-1)?.jobs.mapFields?.reason === "budget: time");

  const left = await both({ jobs: { mapFields: { configured: false, provider: "none" } } });
  check("jobs: one left to the rules is asked of no model, and the rules still answer", left.asked.every((x) => x.startsWith("parseObjective")) && same(left.job(idA, "mapFields"), { status: "not_asked", reason: "job left to the rules" }) && left.job("rules:names", "mapFields")?.status === "answered" && left.expected === "heuristic");
  const flaky = await both({ models: [A] }, (task) => (task === "parseObjective" ? { ok: false, error: "planner timed out" } : mapping()));
  check("jobs: a failure in one says nothing about the next", flaky.job(idA, "parseObjective")?.status === "failed" && flaky.job(idA, "mapFields")?.status === "answered");
}

async function guests() {
  const parsed = usual();
  const alone = await rulesPlan(parsed);
  /** One hostile model beside one that answers. */
  const beside = (reply: MemberCall) =>
    planner({ models: [A, B], callDeadlineMs: 500, call: (m, r, s) => (m.id === idA ? reply(m, r, s) : Promise.resolve(mapping([map("r3", "o2", "f:carrier")]))) });
  const hostile = (over: object) => Object.defineProperty({ ok: true, result: { mappings: [], stepModes: [] } }, ...(Object.entries(over)[0] as [string, PropertyDescriptor]));
  const cyclic: Record<string, unknown> = { mappings: "x" };
  cyclic.self = cyclic;
  const cases: [string, MemberCall, string][] = [
    ["throws before it returns a promise", () => { throw new Error("secret text"); }, "call failed"],
    ["rejects", () => Promise.reject(new Error("secret text")), "call failed"],
    ["answers undefined", (async () => undefined) as unknown as MemberCall, "call failed"],
    ["answers no promise at all", (() => 7) as unknown as MemberCall, "call failed"],
    ["answers a text", (async () => "secret text") as unknown as MemberCall, "call failed"],
    ["says ok in another way", (async () => ({ ok: "true", result: { mappings: [], stepModes: [] } })) as unknown as MemberCall, "call failed"],
    ["fails with a text of its own", async () => ({ ok: false, error: "secret text" }), "call failed"],
    ["fails with a text of the route", async () => ({ ok: false, error: "planner provider rate limited" }), "planner provider rate limited"],
    ["has no result", (async () => ({ ok: true })) as unknown as MemberCall, "answer did not match the schema"],
    ["does not match the schema", async () => ({ ok: true, result: { mappings: [map("r3", "o2", "f:notes", 7)], stepModes: [] } }), "answer did not match the schema"],
    ["answers in circles", async () => ({ ok: true, result: cyclic }), "answer did not match the schema"],
    ["throws when its reply is read", async () => hostile({ ok: { enumerable: true, get() { throw new Error("secret text"); } } }) as MemberReply, "call failed"],
  ];
  for (const [name, call, reason] of cases) {
    const p = beside(call);
    const wf = await p.inferWorkflow(inputOf(parsed));
    const report = p.takeEnsemble();
    const [a, b] = p.takeCalls();
    check(`guest: a member that ${name} fails alone`, report.members[3].jobs.mapFields?.reason === reason && report.members[3].jobs.mapFields.status === "failed" && fieldOf(wf, "r3") === "f:carrier" && a.fallbackReason === reason && b.fallbackReason === undefined && !/secret/.test(JSON.stringify([report, a])), JSON.stringify(report.members[3]));
  }

  // Never settles, and answers when it is over.
  let late: (r: MemberReply) => void = () => {};
  const signals: Record<string, AbortSignal> = {};
  const slow = planner({ models: [A, B, C], callDeadlineMs: 500, call: (m, _r, s) => ((signals[m.id] = s), m.id === idA ? new Promise((r) => (late = r)) : m.id === idC ? never(m, _r, s) : Promise.resolve(mapping([map("r3", "o2", "f:carrier")]))) });
  let done = false;
  const job = slow.inferWorkflow(inputOf(parsed)).then((wf) => ((done = true), wf));
  await time.settle();
  await time.advance(499);
  check("deadline: before it the job waits", !done && !signals[idA].aborted);
  await time.advance(1);
  const wf = await job;
  const report = slow.takeEnsemble();
  const calls = slow.takeCalls();
  check("deadline: a call that has not settled is abandoned, its signal aborted, and the others are used", report.members[3].jobs.mapFields?.reason === "no answer in time" && report.members[5].jobs.mapFields?.reason === "no answer in time" && signals[idA].aborted && signals[idC].aborted && !signals[idB].aborted && fieldOf(wf, "r3") === "f:carrier");
  check("deadline: the wait is what the job waited", report.budget.waitedMs === 500 && report.members[3].jobs.mapFields?.latencyMs === 500 && calls[0].latencyMs === 500);
  const text = JSON.stringify([wf, report]);
  late(mapping([map("r3", "o2", "f:notes")]));
  await time.settle();
  check("deadline: a reply after it changes nothing and is recorded nowhere", JSON.stringify([wf, slow.takeEnsemble()]) === text && slow.takeCalls().length === 0 && calls.length === 3);
  check("deadline: no timer is left behind", time.timers.size === 0);

  // The timer is late: the clock decides.
  for (const [ms, status] of [[500, "answered"], [501, "failed"]] as const) {
    const busy = planner({ models: [A, C], callDeadlineMs: 500, call: (m) => (m.id === idA ? new Promise((r) => (late = r)) : m.id === idC && ms === 501 ? new Promise(() => {}) : Promise.resolve(mapping())) });
    const waiting = busy.inferWorkflow(inputOf(parsed));
    await time.settle();
    await time.advance(ms, false);
    late(mapping());
    await waiting;
    check(`deadline: a reply after ${ms} of 500 ms counts as ${status}`, busy.takeEnsemble().members[3].jobs.mapFields?.status === status && busy.takeEnsemble().budget.waitedMs === 500);
    time.timers.clear();
  }

  const backwards = planner({ now: () => (time.now -= 5) });
  await backwards.parseObjective({ objectiveText: TEXT, appName: "App" });
  await backwards.inferWorkflow(inputOf(parsed));
  check("deadline: a clock that runs backwards takes no time off", backwards.takeEnsemble().budget.waitedMs === 0);

  const patient = planner({ call: never, callDeadlineMs: 1e13, budget: { maxWallClockMs: 1e13 } });
  void patient.inferWorkflow(inputOf(parsed));
  await time.settle();
  check("deadline: a very long one does not overflow the timer", [...time.timers.values()].every((t) => t.at - time.now < 2 ** 31) && time.timers.size === 1);
  time.timers.clear();

  const rejecting = planner({ callDeadlineMs: 10, call: (_m, _r, s) => new Promise((_, no) => s.addEventListener("abort", () => no(new Error("aborted")))) });
  const abandoned = rejecting.inferWorkflow(inputOf(parsed));
  await time.settle();
  await time.advance(10);
  await abandoned;
  await time.settle();
  check("deadline: a call that rejects after it was abandoned disturbs nobody", unhandled.length === 0);

  // Size and names.
  const huge = "word ".repeat(400_000);
  const started = process.hrtime.bigint();
  const big = planner({
    models: [A, B],
    budget: { maxTokens: 1e12 },
    call: async (m, r) =>
      r.task === "mapFields"
        ? mapping(Array.from({ length: 2_000 }, () => map("r1", "o1", huge.slice(0, 5))), [mode("o1", "guide", huge)])
        : { ok: true, result: { ...reading({ title: huge, objectHints: Array.from({ length: 5_000 }, () => "thing"), policyConstraints: Array.from({ length: 5_000 }, (_, i) => `never order the thing ${m.id} ${i} ${huge.slice(0, 1000)}`), requirements: Array.from({ length: 5_000 }, (_, i) => reqOf(`x${i}`, `thing ${i}`)) }) } },
  });
  const bigParsed = await big.parseObjective({ objectiveText: "Order goods.", appName: "App" });
  const bigPlan = await big.inferWorkflow(inputOf(parsed));
  const seconds = Number(process.hrtime.bigint() - started) / 1e9;
  check("size: a mapping reply at its limit is read, a reading beyond it is not", big.takeEnsemble().members[3].jobs.mapFields?.status === "answered" && stepOn(bigPlan, "o1")?.mode === "guide" && big.takeEnsemble().members[3].jobs.parseObjective?.reason === "answer too large" && bigParsed.title === (await new HeuristicPlanner().parseObjective({ objectiveText: "Order goods.", appName: "App" })).title, JSON.stringify(big.takeEnsemble().members[3]));
  check("size: a huge reply neither stalls the job nor gets into the plan", seconds < 60 && JSON.stringify([bigParsed, bigPlan, big.takeEnsemble()]).length < 1_000_000, `${seconds} s`);
  const proto = JSON.parse('{"ok":true,"__proto__":{"polluted":1},"result":{"__proto__":{"polluted":1},"mappings":[{"requirementId":"__proto__","stateId":"__proto__","fieldKey":"constructor","confidence":1,"rationale":"x"}],"stepModes":[{"stateId":"__proto__","mode":"guide","rationale":"x"}]},"meta":{"__proto__":{"polluted":1}}}');
  const odd = await mapped(parsed, { [idA]: proto });
  check("names: __proto__ and constructor are names like any other", ({} as { polluted?: number }).polluted === undefined && same(odd.wf.steps, alone.steps) && odd.report.members[3].jobs.mapFields?.status === "answered");

  // Independence: what one member does to its request does not reach another.
  const seen: string[] = [];
  const input = inputOf(parsed);
  const frozen = JSON.stringify([input.parsed, input.states]);
  const vandal = planner({ models: [A, B], call: async (m, r) => (seen.push(JSON.stringify(r)), (r as { states: unknown[] }).states.splice(0), ((r as { parsed: ParsedObjective }).parsed.title = m.id), (m.id = "x"), mapping()) });
  await vandal.inferWorkflow(input);
  let sent = "";
  (globalThis as { fetch: unknown }).fetch = async (_u: unknown, init: { body: string }) => ((sent = init.body), { ok: false, status: 503, json: async () => ({}) });
  await new RemotePlanner("claude", "/api/planner").inferWorkflow(inputOf(parsed));
  check("request: every model gets the same one, whatever another does to its own", seen.length === 2 && seen[0] === seen[1] && JSON.stringify([input.parsed, input.states]) === frozen && vandal.takeEnsemble().members[3].id === idA);
  check("request: it is the one RemotePlanner sends", seen[0] === sent);
  time.timers.clear();
}

const TEXT = `Buyers create an order for goods.
1. An item code
2. A warehouse chosen
3. A manager approval recorded
Never order without a signed contract.`;
const reading = (over: Partial<ParsedObjective> = {}): ParsedObjective => ({ title: "", population: "", targetBehavior: "", requirements: [], policyConstraints: [], successDefinition: "", objectHints: [], entryHints: [], confidence: 0.2, ...over });

async function objectives() {
  const base = await new HeuristicPlanner().parseObjective({ objectiveText: TEXT, appName: "App" });
  const read = async (text: string, replies: Record<string, Partial<ParsedObjective> | null>) => {
    const wrapped = Object.fromEntries(Object.entries(replies).map(([id, r]) => [id, r ? { ok: true, result: reading(r) } : { ok: false, error: "x" }]));
    const p = planner({ models: [A, B, C].filter((_, i) => [idA, idB, idC][i] in replies), call: answering(wrapped) });
    const parsed = await p.parseObjective({ objectiveText: text, appName: "App" });
    const items = p.takeEnsemble().items;
    return { p, parsed, items, item: (id: string) => items.find((x) => x.id === id) };
  };
  check("the test's objective: three requirements, the third a judgment, one constraint", base.requirements.length === 3 && same(base.requirements.map((r) => r.judgment), [false, false, true]) && base.policyConstraints.length === 1);

  const silent = await read(TEXT, { [idA]: null });
  check("objective: with no answering model it is the rules' parse, value for value", same(silent.parsed, base) && silent.p.kindFor("parseObjective") === "heuristic");
  check("objective: and still has its items", same(silent.items.map((x) => [x.id, x.outcome]), [["judgment:r1", "silent"], ["judgment:r2", "silent"], ["judgment:r3", "single"], ["constraint:1", "single"]]), JSON.stringify(silent.items));
  check("objective: a judgment nobody flagged has nothing in force", silent.item("judgment:r1")?.applied === undefined && silent.item("judgment:r3")?.applied === "judgment");

  const theirs = (flags: boolean[], texts = ["one", "two", "three"]) => flags.map((judgment, i) => reqOf(`m${i}`, texts[i], { judgment, expectation: { fieldHint: "model hint" } }));
  const placed = await read(TEXT, { [idA]: { requirements: theirs([true, false, false]) }, [idB]: { requirements: theirs([true, false, true]) } });
  check("objective: the rules' list stays; a list of the same length adds flags by place", same(placed.parsed.requirements, base.requirements.map((r, i) => ({ ...r, judgment: i !== 1 }))), JSON.stringify(placed.parsed.requirements));
  check("objective: who flagged is in the item, and nobody says no", same(placed.item("judgment:r1")?.answers, [{ member: idA, answer: "judgment", counted: true }, { member: idB, answer: "judgment", counted: true }]) && placed.item("judgment:r1")?.outcome === "agreed" && same(placed.item("judgment:r3")?.answers.map((a) => a.member), ["rules", idB]) && placed.item("judgment:r2")?.outcome === "silent");
  const byText = await read(TEXT, { [idA]: { requirements: theirs([true, true], ["A warehouse chosen", "Something else entirely"]) } });
  check("objective: a list of another length is aligned by text", same(byText.parsed.requirements.map((r) => r.judgment), [false, true, true]) && byText.parsed.requirements.length === 3);
  const twice = await read(TEXT, { [idA]: { requirements: theirs([false, true], ["A warehouse chosen", "The warehouse chosen earlier"]) } });
  check("objective: one to one, the best pair first", twice.parsed.requirements[1].judgment === false && twice.item("judgment:r2")?.outcome === "silent");
  const reversed = await read(TEXT, { [idA]: { requirements: theirs([true, false], ["The warehouse chosen earlier", "A warehouse chosen"]) } });
  check("objective: whatever the order of the list", reversed.parsed.requirements[1].judgment === false);

  // No list in the text.
  const bare = "Order goods for the store.";
  const none = await read(bare, {
    [idA]: { requirements: [reqOf("z", "Item code", { keywords: ["wrong"] }), reqOf("z", "Item code"), reqOf("z", "Delivery address", { judgment: true }), reqOf("z", "  ")] },
    [idB]: { requirements: [reqOf("z", "The item code", { judgment: true, expectation: { fieldHint: "other" } }), reqOf("z", "Budget approved"), reqOf("z", "Budget approved")] },
  });
  check("objective: the rules found none, so the lists of the models are joined and numbered", same(none.parsed.requirements.map((r) => [r.id, r.text]), [["r1", "Item code"], ["r2", "Delivery address"], ["r3", "Budget approved"]]), JSON.stringify(none.parsed.requirements));
  check("objective: wording and expectation are the first member's, keywords are computed again", none.parsed.requirements[0].expectation?.fieldHint === "Item code" && !none.parsed.requirements[0].keywords.includes("wrong") && none.parsed.requirements[0].keywords.length > 0);
  check("objective: flags come from every member with the requirement, and from the rules' words", same(none.items.filter((x) => x.kind === "judgment").map((x) => x.answers.map((a) => a.member)), [[idB], [idA], ["rules"]]) && none.parsed.requirements.every((r) => r.judgment), JSON.stringify(none.items));
  const list = (...texts: string[]) => ({ requirements: texts.map((t, i) => reqOf(`z${i}`, t, { judgment: i === 0 })) });
  const apart = await read(bare, { [idA]: list("Item code", "Item weight"), [idB]: list("Item colour") });
  check("objective: requirements that only share a word are different ones", same(apart.parsed.requirements.map((r) => r.text), ["Item code", "Item weight", "Item colour"]));
  const shuffled = await read(bare, { [idA]: { requirements: list("Shelf height", "Item code").requirements.map((r) => ({ ...r, judgment: false })) }, [idB]: list("Item code", "Shelf height") });
  check("objective: two models' lists are compared by text, whatever their length", same(shuffled.parsed.requirements.map((r) => [r.text, r.judgment]), [["Shelf height", false], ["Item code", true]]));
  check("objective: the first model's list is taken as it is, near repeats included", (await read(bare, { [idA]: list("Item code", "Item code number") })).parsed.requirements.length === 2);
  const pair = await read("1. Shelf height\n2. Shelf height recorded by hand", { [idA]: list("Shelf height") });
  check("objective: one line of a model speaks for one requirement", same(pair.parsed.requirements.map((r) => r.judgment), [true, false]), JSON.stringify(pair.items));
  const secondOnly = await read(bare, { [idA]: null, [idB]: { requirements: [reqOf("z", "Item code")] } });
  check("objective: the first model that answered gives the list", secondOnly.parsed.requirements.length === 1);

  // Constraints.
  const own = base.policyConstraints[0];
  const stated = await read(TEXT, {
    [idA]: { policyConstraints: ["Never order goods without a contract that is signed", "Buyers create an order", "Pay suppliers in cash on Fridays", " "] },
    [idB]: { policyConstraints: ["Suppliers get cash on Fridays", "Buyers create an order", "Buyers create the order"] },
  });
  check("constraints: the rules' first in their wording, then what the objective states", same(stated.parsed.policyConstraints, [own, "Buyers create an order", "Buyers create the order"]), JSON.stringify(stated.parsed.policyConstraints));
  check("constraints: one item each, numbered as they appear", same(stated.items.filter((x) => x.kind === "constraint").map((x) => [x.id, x.outcome, x.answers.map((a) => a.member), x.applied]), [["constraint:1", "agreed", ["rules", idA], own], ["constraint:2", "agreed", [idA, idB], "Buyers create an order"], ["constraint:3", "rejected", [idA, idB], undefined], ["constraint:4", "single", [idB], "Buyers create the order"]]), JSON.stringify(stated.items));
  check("constraints: one that nobody stated is out, however many propose it, and stays in the table", stated.item("constraint:3")?.note === "not stated in the objective" && stated.item("constraint:3")?.answers[1].answer === "Suppliers get cash on Fridays" && stated.item("constraint:3")?.subject === "Pay suppliers in cash on Fridays");
  const share = async (constraint: string) => (await read("alpha beta gamma delta epsilon", { [idA]: { policyConstraints: [constraint] } })).parsed.policyConstraints.length;
  check("constraints: stated from three words of five", (await share("alpha beta gamma xxxx yyyy")) === 1 && (await share("alpha beta wwww xxxx yyyy")) === 0 && (await share("the of")) === 0);
  const embroidered = await read("alpha beta gamma delta epsilon", { [idA]: { policyConstraints: ["alpha beta gamma vvvv wwww xxxx yyyy"] }, [idB]: { policyConstraints: ["alpha beta gamma"] } });
  check("constraints: the wording in force is one that the objective states", same(embroidered.parsed.policyConstraints, ["alpha beta gamma"]), JSON.stringify(embroidered.items));

  // Wording.
  const words = await read(TEXT, { [idA]: { title: " ", population: "Purchasers", confidence: 0.4 }, [idB]: { title: "Order well", population: "Others", targetBehavior: "Order", successDefinition: "All right", objectHints: ["thing"], entryHints: ["ticket"], confidence: 0.9 } });
  check("wording: the first model's text that is not empty, else the rules'; the target behaviour is the rules'", same([words.parsed.title, words.parsed.population, words.parsed.targetBehavior, words.parsed.successDefinition], ["Order well", "Purchasers", base.targetBehavior, "All right"]) && (await read(TEXT, { [idA]: {} })).parsed.title === base.title);
  check("reading: hints and confidence are the rules' own, whatever a model says", same([words.parsed.objectHints, words.parsed.entryHints, words.parsed.confidence], [base.objectHints, base.entryHints, base.confidence]) && base.objectHints.length > 0 && base.entryHints.length === 0);
  check("kind: ensemble when the parse differs from the rules', heuristic when it does not", words.p.kindFor("parseObjective") === "ensemble" && (await read(TEXT, { [idA]: {} })).p.kindFor("parseObjective") === "heuristic");
}

async function mappings() {
  const parsed = usual();
  const plain = await mapped(parsed, {}, { models: [] });
  check("the test's application: the rules place r1 and r2 on the order form and not r3", fieldOf(plain.rules, "r1") === "f:item" && fieldOf(plain.rules, "r2") === "f:warehouse" && fieldOf(plain.rules, "r3") === undefined && plain.rules.steps.at(-1)?.commit === true);
  check("mapping: members that name the rules' position agree, and nothing changes", plain.item("mapping:r1")?.outcome === "agreed" && plain.item("mapping:r1")?.applied === at("f:item") && same(plain.wf.steps, plain.rules.steps) && plain.p.kindFor("mapFields") === "heuristic");
  check("mapping: a requirement nobody places is silent, and nothing is in force", plain.item("mapping:r3")?.outcome === "silent" && plain.item("mapping:r3")?.applied === undefined && !("note" in plain.item("mapping:r3")!));

  const one = await mapped(parsed, { [idA]: mapping([map("r3", "o2", "f:carrier")]) });
  check("mapping: one confident member is used", one.item("mapping:r3")?.outcome === "single" && one.item("mapping:r3")?.applied === at("f:carrier") && fieldOf(one.wf, "r3") === "f:carrier" && one.p.kindFor("mapFields") === "ensemble");
  check("mapping: a non-field requirement has no item", (await mapped(parsedOf(reqOf("r1", "Item code"), reqOf("r2", "Carrier", { kind: "policy" })), { [idA]: mapping([map("r2", "o2", "f:notes")]) })).item("mapping:r2") === undefined);
  const weak = await mapped(parsed, { [idA]: mapping([map("r3", "o2", "f:carrier", 0.49), map("r3", "o2", "f:notes", 0.99)]) });
  check("mapping: a model's first mapping is its answer; below 0.5 it is listed and decides nothing", weak.item("mapping:r3")?.outcome === "silent" && same(weak.item("mapping:r3")?.answers, [{ member: idA, answer: at("f:carrier"), confidence: 0.49, counted: false }]) && same(weak.wf.steps, weak.rules.steps));
  check("mapping: 0.5 counts", (await mapped(parsed, { [idA]: mapping([map("r3", "o2", "f:carrier", 0.5)]) })).item("mapping:r3")?.outcome === "single");
  const ghosts = await mapped(parsed, { [idA]: mapping([map("r3", "gone", "f:carrier"), map("r3", "o1", "f:carrier"), map("r3", "o2", "gone"), map("r9", "o2", "f:notes"), map("r3", "o2", "f:notes")]) });
  check("mapping: a state or a field that does not exist, or a field of another state, is passed over", fieldOf(ghosts.wf, "r3") === "f:notes" && ghosts.report.items.filter((x) => x.kind === "mapping").length === 3);

  const split = await mapped(parsed, { [idA]: mapping([map("r3", "o2", "f:carrier")]), [idB]: mapping([map("r3", "o2", "f:notes")]), [idC]: mapping([map("r3", "o2", "f:notes")]) });
  check("dispute: two against one is one, and nothing is chosen", split.item("mapping:r3")?.outcome === "disputed" && split.item("mapping:r3")?.applied === undefined && same(split.wf.steps, split.rules.steps) && split.p.kindFor("mapFields") === "ensemble");
  check("dispute: it is reported with words and members", same(split.report.disputes, [{ itemId: "mapping:r3", requirementId: "r3", options: [{ answer: at("f:carrier"), label: "Carrier on Delivery", members: [idA], elsewhere: false }, { answer: at("f:notes"), label: "Notes on Delivery", members: [idB, idC], elsewhere: false }] }]), JSON.stringify(split.report.disputes));
  const against = await mapped(parsed, { [idA]: mapping([map("r2", "o2", "f:notes")]), [idB]: mapping([map("r2", "o2", "f:notes")]) });
  check("dispute: with the rules, their plan stays in force", against.report.disputes[0]?.inForce === at("f:warehouse") && fieldOf(against.wf, "r2") === "f:warehouse");
  const hidden = await mapped(parsed, { [idA]: mapping([map("r3", "o2", "f:carrier")]), [idB]: mapping([map("r3", "o2", "f:notes", 0.2)]) });
  check("dispute: an answer that does not count makes none", hidden.item("mapping:r3")?.outcome === "single" && hidden.item("mapping:r3")?.answers.length === 2);

  // Rows, and one form in two states.
  const rows = await mapped(parsedOf(reqOf("r1", "Item code"), reqOf("r2", "Quantity")), { [idA]: mapping([map("r2", "o1", "f:quantity-line-2")]) });
  check("rows: Quantity and Quantity (line 2) are one answer", rows.item("mapping:r2")?.outcome === "agreed" && rows.report.disputes.length === 0 && same(rows.wf.steps, rows.rules.steps));
  const later = appStates();
  later[1].page.fields = later[1].page.fields.filter((f) => f.key !== "f:quantity-line-2");
  later[2].page.fields.push(el("f:quantity-line-2", "Quantity (line 2)", "textbox"));
  const across = await mapped(parsedOf(reqOf("r1", "Item code"), reqOf("r2", "Quantity")), { [idA]: mapping([map("r2", "o2", "f:quantity-line-2")]) }, {}, later);
  check("rows: also when only a later state of the route shows the second line", across.report.disputes.length === 0 && across.item("mapping:r2")?.outcome === "agreed");
  const again = [...appStates(), stateOf("o1b", ORDER, "Goods again", appStates()[1].page.fields, [], "o1")];
  check("rows: the same form through another state is the same answer", (await mapped(parsed, { [idA]: mapping([map("r1", "o1b", "f:item")]) }, {}, again)).item("mapping:r1")?.outcome === "agreed");

  // The rule readers.
  const names = await mapped(parsedOf(reqOf("r1", "Item code"), reqOf("r2", "Warehouse")), {}, { models: [] });
  check("rules:names: the most similar name, with its similarity", same(names.item("mapping:r1")?.answers[1], { member: "rules:names", answer: at("f:item"), confidence: 1, counted: true }));
  const twins = appStates();
  twins[4].page.fields.push(el("f:item-return", "Item code", "textbox"));
  const close = await mapped(parsedOf(reqOf("r1", "Item code"), reqOf("r2", "Warehouse")), {}, { models: [] }, twins);
  check("rules:names: another position as similar, and it does not count", close.item("mapping:r1")?.answers[1].counted === false && close.item("mapping:r1")?.outcome === "single");
  const nearly = appStates();
  nearly[4].page.fields.push(el("f:item-number", "Item code number", "textbox"));
  check("rules:names: a position less than 0.1 behind is too close", (await mapped(parsedOf(reqOf("r1", "Item code")), {}, { models: [] }, nearly)).item("mapping:r1")?.answers[1].counted === false);
  const tenth = (name: string) => [stateOf("x", ORDER, "X", [el("a", "alpha beta gamma delta", "textbox"), el("b", name, "textbox")], [])];
  const lead = async (name: string) => (await mapped(parsedOf(reqOf("r1", "alpha beta gamma delta")), {}, { models: [] }, tenth(name))).item("mapping:r1")?.answers.find((a) => a.member === "rules:names")?.counted;
  check("rules:names: so is one exactly 0.1 behind, and one farther is not", (await lead("alpha beta gamma delta epsi zeta iota")) === false && (await lead("alpha beta gamma delta epsi zeta iota kapp lamb")) === true);
  check("rules:names: it reads the field hint, not the text", (await mapped(parsedOf(reqOf("r1", "Item code", { text: "Warehouse" })), {}, { models: [] })).item("mapping:r1")?.answers.find((a) => a.member === "rules:names")?.answer === at("f:item"));
  const paint = (hint: string, ...acceptedValues: string[]) => reqOf("r3", hint, { expectation: { fieldHint: hint, acceptedValues } });
  const options = await mapped(parsedOf(reqOf("r1", "Item code"), reqOf("r2", "Warehouse"), paint("zzz qqq", "bLUE")), {}, { models: [] });
  check("rules:options: the one field that offers an accepted value, in any case", options.item("mapping:r3")?.outcome === "single" && same(options.item("mapping:r3")?.answers.at(-1), { member: "rules:options", answer: at("f:color"), counted: true }), JSON.stringify(options.item("mapping:r3")));
  const offers = appStates();
  offers[2].page.fields.push(el("f:lid", "Lid", "combobox", { options: ["Blue"] }));
  const several = await mapped(parsedOf(reqOf("r1", "Item code"), reqOf("r2", "Warehouse"), paint("zzz qqq", "Blue")), {}, { models: [] }, offers);
  check("rules:options: two fields that offer one, and none counts", several.item("mapping:r3")?.answers.filter((a) => a.member === "rules:options").every((a) => !a.counted) === true);

  // Hints and guards.
  const far = await mapped(parsed, { [idA]: mapping([map("r3", "r1", "f:shelf")]) });
  check("hints: one for a form that does not win is dropped, and the rules' plan stands", far.item("mapping:r3")?.note === "the plan could not place it there" && far.item("mapping:r3")?.outcome === "single" && far.item("mapping:r3")?.applied === undefined && same(far.wf.steps, far.rules.steps));
  const mixed = await mapped(parsedOf(reqOf("r1", "Item code"), reqOf("r2", "Warehouse"), reqOf("r3", "zzz qqq"), reqOf("r4", "xxx vvv")), { [idA]: mapping([map("r3", "r1", "f:shelf"), map("r4", "o2", "f:notes")]) });
  check("hints: the others stay", mixed.item("mapping:r3")?.applied === undefined && fieldOf(mixed.wf, "r4") === "f:notes" && mixed.item("mapping:r4")?.note === undefined);
  // Only r1 is placed by the rules; three hints for the other form outweigh it.
  const pulled = (first: Requirement) => parsedOf(first, reqOf("r2", "zzz qqq"), reqOf("r3", "xxx vvv"), reqOf("r4", "kkk jjj"));
  const pull = [map("r2", "r1", "f:receipt"), map("r3", "r1", "f:damage"), map("r4", "r1", "f:shelf")];
  const guarded = await mapped(pulled(reqOf("r1", "Signature", { judgment: true })), { [idA]: mapping(pull) });
  const notKept = (m: Mapped, id: string) => m.item(`mapping:${id}`)?.applied === undefined && /^(the plan could not place it there|given up: it would change where the plan ends)$/.test(m.item(`mapping:${id}`)?.note ?? "");
  check("guard: hints that together make another form win are each given up", ["r2", "r3", "r4"].every((id) => notKept(guarded, id)) && same(guarded.wf.steps, guarded.rules.steps), JSON.stringify(guarded.report.items));
  const dragged = await mapped(pulled(reqOf("r1", "Signature")), { [idA]: mapping([...pull, map("r1", "o2", "f:notes")]) });
  check("guard: nor do they move a requirement in dispute", dragged.item("mapping:r1")?.outcome === "disputed" && same(dragged.wf.steps, dragged.rules.steps) && notKept(dragged, "r2"));
  // The rules' only placement is weak, and the model moves it too: nothing is left behind, but the form ends in another commit.
  const weakly = reqOf("r1", "code zzz qqq ppp nnn", {});
  const whole = await mapped(parsedOf(weakly, reqOf("r2", "zzz qqq"), reqOf("r3", "xxx vvv")), { [idA]: mapping([map("r1", "r1", "f:shelf"), ...pull.slice(0, 2)]) });
  check("guard: nor change which button ends the run", fieldOf(whole.rules, "r1") === "f:item" && whole.item("mapping:r1")?.note === "given up: it would change where the plan ends" && same(whole.wf.steps, whole.rules.steps), JSON.stringify(whole.report.items));
  const lost = await mapped(parsedOf(reqOf("r1", "zzz qqq")), { [idA]: mapping([map("r1", "r1", "f:shelf")]) });
  check("hints: where the rules have no plan at all, a member's position does not make one", lost.rules.steps.length === 0 && lost.wf.steps.length === 0 && lost.item("mapping:r1")?.note === "given up: it would change where the plan ends");

  const judged = await mapped(parsedOf(reqOf("r1", "code zzz qqq ppp nnn", { judgment: true }), reqOf("r2", "Warehouse")), { [idA]: mapping([map("r1", "o2", "f:notes")]) });
  check("judgment: the rules' answer always counts, so any other is a dispute", judged.item("mapping:r1")?.answers[0].counted === true && judged.item("mapping:r1")!.answers[0].confidence! < 0.5 && judged.item("mapping:r1")?.outcome === "disputed" && fieldOf(judged.wf, "r1") === "f:item");
  const free = await mapped(parsedOf(weakly, reqOf("r2", "Warehouse")), { [idA]: mapping([map("r1", "o2", "f:notes")]) });
  check("judgment: without one, a weak place of the rules gives way", free.item("mapping:r1")?.answers[0].counted === false && fieldOf(free.wf, "r1") === "f:notes");
  check("graph: the plans made on the way leave nothing in it", free.graph.edges.filter((e) => e.type === "fulfills" && e.to.endsWith("r1")).length === 1);
}

async function decisionModel() {
  const parsed = usual();
  const asks: unknown[] = [];
  const jev = (key: string | null, p: number, assessed: JudgmentAssessment[] = []) => deciderOf({ chooseMapping: async (q) => (asks.push(q), choice(key, p)), assessJudgment: async () => assessed });
  const run = (decider: Decider, over: ParsedObjective = parsed, replies: Record<string, unknown> = {}) => mapped(over, replies, { decider, ...(Object.keys(replies).length ? {} : { models: [] }) });
  const placed = await run(jev("f:carrier", 0.8));
  check("decision: an accepted choice counts, and is asked only where the rules are weak", placed.item("mapping:r3")?.outcome === "single" && same(placed.item("mapping:r3")?.answers, [{ member: "decision", answer: at("f:carrier"), confidence: 0.8, counted: true }]) && fieldOf(placed.wf, "r3") === "f:carrier" && asks.length === 1);
  check("decision: it leaves no call record and uses no call of the budget", placed.p.takeCalls().length === 0 && placed.report.budget.calls === 0);
  const unsure = await run(jev("f:carrier", 0.79));
  check("decision: below the acceptance it is listed only", unsure.item("mapping:r3")?.outcome === "silent" && unsure.item("mapping:r3")?.answers[0].counted === false);
  check("decision: none of these is no answer", (await run(jev(null, 0.99))).item("mapping:r3")?.answers.length === 0);
  const clash = await run(jev("f:carrier", 0.9), parsed, { [idA]: mapping([map("r3", "o2", "f:notes")]) });
  check("decision: against a model it is a dispute", clash.item("mapping:r3")?.outcome === "disputed");

  const flagged = await run(jev(null, 0, [{ id: "r1", judgment: 0.9 }, { id: "r2", judgment: 0.89 }]));
  check("decision: a judgment flag from 0.9, with its item", stepOn(flagged.wf, "o1")?.mode === "guide" && stepOn(flagged.wf, "o1")?.judgment === true && stepOn(flagged.wf, "o2")?.judgment === false && same(flagged.item("judgment:r1"), { id: "judgment:r1", kind: "judgment", job: "mapFields", subject: "r1", answers: [{ member: "decision", answer: "judgment", confidence: 0.9, counted: true }], outcome: "single", applied: "judgment" }) && !flagged.item("judgment:r2"), JSON.stringify(flagged.report.items));
  const worded = await run(jev(null, 0, [{ id: "r1", judgment: 1 }]), parsedOf(reqOf("r1", "Manager approval", { judgment: true }), reqOf("r2", "Warehouse")));
  check("decision: without an objective job the rules' own words are in the item too", same(worded.item("judgment:r1")?.answers.map((a) => a.member), ["rules", "decision"]));
  const newly = await run(jev(null, 0, [{ id: "r1", judgment: 1 }]), parsedOf(reqOf("r1", "code zzz qqq ppp nnn"), reqOf("r2", "Warehouse")), { [idA]: mapping([map("r1", "o2", "f:notes")]) });
  check("decision: a requirement it flags does not move without a ruling either", newly.item("mapping:r1")?.outcome === "disputed" && fieldOf(newly.wf, "r1") === "f:item");
  const p = planner({ call: async () => ({ ok: true, result: reading() }), decider: jev(null, 0, [{ id: "r1", judgment: 0.95 }, { id: "r3", judgment: 0.95 }]) });
  const both = await p.parseObjective({ objectiveText: TEXT, appName: "App" });
  await p.inferWorkflow(inputOf(both));
  await p.inferWorkflow(inputOf(both));
  const flags = p.takeEnsemble().items.filter((x) => x.kind === "judgment");
  check("decision: its flags join the items of the objective job, once", same(flags.map((x) => [x.id, x.job, x.answers.map((a) => a.member), x.outcome]), [["judgment:r1", "parseObjective", ["decision"], "single"], ["judgment:r2", "parseObjective", [], "silent"], ["judgment:r3", "parseObjective", ["rules", "decision"], "agreed"]]), JSON.stringify(flags));

  // A guest like the others.
  const status = (m: Mapped) => m.report.members.find((x) => x.id === "decision")?.jobs.mapFields;
  const thrown = await run(deciderOf({ chooseMapping: async () => { throw new Error("secret text"); } }));
  check("decision: one that throws fails alone", status(thrown)?.reason === "call failed" && same(thrown.wf.steps, thrown.rules.steps));
  const gone = await run(deciderOf({ lastError: "secret text", assessJudgment: async () => null }));
  check("decision: one that cannot be reached failed, in fixed words", status(gone)?.status === "failed" && status(gone)?.reason === "call failed" && !/secret/.test(JSON.stringify(gone.report)));
  let assessments = 0;
  let answer: (c: MappingChoice | null) => void = () => {};
  const waits: unknown[] = [];
  const stuck = planner({ models: [], callDeadlineMs: 300, decider: deciderOf({ chooseMapping: () => new Promise((r) => (answer = r)), assessJudgment: async () => (assessments++, []) }) });
  stuck.onWait = (w) => waits.push(w);
  const job = stuck.inferWorkflow(inputOf(parsed));
  await time.settle();
  await time.advance(300);
  const wf = await job;
  answer(choice("f:carrier", 1));
  await time.settle();
  const report = stuck.takeEnsemble();
  check("decision: one that never answers does not hold the job, and is asked nothing more", same(wf.steps, (await rulesPlan(parsed)).steps) && report.members.at(-1)?.jobs.mapFields?.reason === "no answer in time" && report.budget.waitedMs === 300 && assessments === 0);
  check("wait: a job that asks no model announces none", waits.length === 0);
  const input = inputOf(parsed);
  const text = JSON.stringify([input.parsed, input.states]);
  await planner({ models: [], decider: deciderOf({ chooseMapping: async (q) => ((q.requirement.text = "x"), (q.candidates[0].field.name = "x"), null) }) }).inferWorkflow(input);
  check("decision: it works on a copy of the input", JSON.stringify([input.parsed, input.states]) === text);
}

async function rulings() {
  const [carrier, notes] = [at("f:carrier"), at("f:notes")];
  const replies = { [idA]: mapping([map("r3", "o2", "f:carrier")]), [idB]: mapping([map("r3", "o2", "f:notes")]) };
  const ruling = (over: Partial<Ruling> = {}): Ruling => ({ itemId: "mapping:r3", answer: notes, among: [notes, carrier], by: "Ada", at: 5, ...over });
  const run = (...list: Ruling[]) => mapped(usual(), replies, { rulings: list });
  const fitting = await run(ruling());
  check("ruling: one that fits settles the item", fitting.item("mapping:r3")?.outcome === "ruled" && fitting.item("mapping:r3")?.applied === notes && fieldOf(fitting.wf, "r3") === "f:notes" && fitting.report.disputes.length === 0 && same([fitting.report.rulingsApplied, fitting.report.rulingsIgnored], [["mapping:r3"], []]));
  for (const [name, bad] of [
    ["fewer positions", ruling({ among: [notes] })],
    ["more positions", ruling({ among: [notes, carrier, at("f:item")] })],
    ["other positions", ruling({ among: [notes, at("f:item")] })],
    ["a choice that was not on offer", ruling({ answer: at("f:item") })],
    ["no list of positions", ruling({ among: undefined as unknown as string[] })],
    ["a number for the positions", ruling({ among: 7 as unknown as string[] })],
    ["another item", ruling({ itemId: "mapping:r1" })],
    ["an item that does not exist", ruling({ itemId: "mapping:r77" })],
  ] as const) {
    const m = await run(bad);
    check(`ruling: with ${name} it is ignored and named`, m.item("mapping:r3")?.outcome === "disputed" && same([m.report.rulingsApplied, m.report.rulingsIgnored], [[], [bad.itemId]]) && same(m.wf.steps, m.rules.steps), JSON.stringify(m.report.rulingsIgnored));
  }
  const newest = await run(ruling({ at: 9, answer: carrier }), ruling({ at: 7 }), ruling({ at: 20, among: [notes] }));
  check("ruling: the newest that fits counts", fieldOf(newest.wf, "r3") === "f:carrier" && same([newest.report.rulingsApplied, newest.report.rulingsIgnored], [["mapping:r3"], []]));
  check("ruling: also when it is the later in the list", fieldOf((await run(ruling({ at: 7 }), ruling({ at: 9, answer: carrier }))).wf, "r3") === "f:carrier");
  check("ruling: an item is named once, however many of its rulings do not fit", same((await run(ruling({ among: [] }), ruling({ among: [notes] }))).report.rulingsIgnored, ["mapping:r3"]));
  check("ruling: an older one that it replaced is not called ignored", same((await run(ruling({ at: 7 }), ruling({ at: 9, answer: carrier }))).report.rulingsIgnored, []));
  const mine = await run(ruling({ answer: null }));
  check("ruling: none of these applies nothing", mine.item("mapping:r3")?.outcome === "ruled" && mine.item("mapping:r3")?.applied === undefined && fieldOf(mine.wf, "r3") === undefined && mine.p.kindFor("mapFields") === "ensemble");
  const onR2 = { [idA]: mapping([map("r2", "o2", "f:notes")]) };
  const own = await mapped(usual(), onR2, { rulings: [ruling({ itemId: "mapping:r2", answer: null, among: [notes, at("f:warehouse")] })] });
  check("ruling: and makes the requirement a judgment, where the rules have it", fieldOf(own.wf, "r2") === "f:warehouse" && stepOn(own.wf, "o2")?.judgment === true && stepOn(own.wf, "o2")?.mode === "guide" && stepOn(own.rules, "o2")?.mode === "assist");
  const keep = await mapped(usual(), onR2, { rulings: [ruling({ itemId: "mapping:r2", answer: at("f:warehouse"), among: [notes, at("f:warehouse")] })] });
  check("ruling: for the rules' own place it changes no step, and the kind says a person ruled", same(keep.wf.steps, keep.rules.steps) && keep.item("mapping:r2")?.outcome === "ruled" && keep.p.kindFor("mapFields") === "ensemble");

  const judged = parsedOf(reqOf("r1", "Item code", { judgment: true }), reqOf("r2", "Warehouse"));
  const toNotes = { [idA]: mapping([map("r1", "o2", "f:notes")]) };
  const moved = await mapped(judged, toNotes, { rulings: [ruling({ itemId: "mapping:r1", among: [at("f:item"), notes] })] });
  check("ruling: it moves a judgment requirement to another screen, and both screens stay with the person", fieldOf(moved.wf, "r1") === "f:notes" && moved.item("mapping:r1")?.outcome === "ruled" && stepOn(moved.wf, "o2")?.mode === "guide" && stepOn(moved.wf, "o1")?.judgment === true && stepOn(moved.wf, "o1")?.mode === "guide", JSON.stringify(moved.item("mapping:r1")));
  check("ruling: without it the requirement stays", fieldOf((await mapped(judged, toNotes)).wf, "r1") === "f:item");

  const shelf = at("f:shelf", RETURN);
  const away = await mapped(usual(), { [idA]: mapping([map("r1", "r1", "f:shelf")]) }, { rulings: [ruling({ itemId: "mapping:r1", answer: shelf, among: [at("f:item"), shelf] })] });
  check("ruling: one the plan cannot follow settles nothing", away.item("mapping:r1")?.outcome === "disputed" && away.item("mapping:r1")?.note === "ruled, but the plan could not place it there" && away.item("mapping:r1")?.applied === undefined && same(away.wf.steps, away.rules.steps) && same([away.report.rulingsApplied, away.report.rulingsIgnored, away.report.rulingsUnmet], [[], [], ["mapping:r1"]]) && same(away.report.disputes.map((d) => d.options.map((o) => o.elsewhere)), [[false, true]]));
  // Members pull towards the other form, a person has ruled within this one.
  const both = parsedOf(reqOf("r1", "Signature", { judgment: true }), reqOf("r2", "zzz qqq"), reqOf("r3", "xxx vvv"), reqOf("r4", "kkk jjj"), reqOf("r5", "Item code"));
  const pull = [map("r2", "r1", "f:receipt"), map("r3", "r1", "f:damage"), map("r4", "r1", "f:shelf"), map("r5", "o2", "f:notes")];
  const last = await mapped(both, { [idA]: mapping(pull) }, { rulings: [ruling({ itemId: "mapping:r5", among: [at("f:item"), notes] })] });
  check("ruling: what a person ruled outlasts members' hints that are given up", fieldOf(last.wf, "r5") === "f:notes" && fieldOf(last.wf, "r1") === "f:signature" && fieldOf(last.wf, "r2") === undefined, JSON.stringify(last.report.items.map((x) => [x.id, x.outcome, x.note])));
  const alone = await mapped(parsedOf(reqOf("r1", "code zzz qqq")), { [idA]: mapping([map("r1", "r1", "f:shelf")]), [idB]: mapping([map("r1", "r1", "f:damage")]) }, { rulings: [ruling({ itemId: "mapping:r1", answer: shelf, among: [shelf, at("f:damage", RETURN)] })] });
  check("ruling: who ruled on one field did not rule on the form", alone.item("mapping:r1")?.note === "ruled, but it would change where the plan ends" && same(alone.wf.steps, alone.rules.steps) && same(alone.report.rulingsUnmet, ["mapping:r1"]), JSON.stringify(alone.report.items));
}

async function modes() {
  const parsed = parsedOf(reqOf("r1", "Item code approval", { judgment: true, expectation: { fieldHint: "Item code" } }), reqOf("r2", "Warehouse"), reqOf("r3", "Signature"));
  const quiet = await mapped(parsed, { [idA]: mapping() });
  const commit = quiet.rules.steps.at(-1)!;
  check("the test's plan: guide, assist, then the commit", stepOn(quiet.rules, "o1")?.mode === "guide" && stepOn(quiet.rules, "o2")?.mode === "assist" && commit.commit && commit.screenId === "screen:o3");
  check("modes: no proposal, no item", quiet.report.items.every((x) => x.kind !== "mode"));
  const s2 = stepOn(quiet.rules, "o2")!;
  const raise = await mapped(parsed, { [idA]: mapping([], [mode("o1", "act"), mode("o2", "act"), mode("o3", "guide")]) });
  check("modes: a proposal never raises a step, and the item shows it", same(raise.wf.steps, raise.rules.steps) && same(raise.item(`mode:${s2.id}`), { id: `mode:${s2.id}`, kind: "mode", job: "mapFields", subject: s2.id, answers: [{ member: "rules", answer: "assist", counted: true }, { member: idA, answer: "act", counted: true }], outcome: "cautious", applied: "assist" }), JSON.stringify(raise.item(`mode:${s2.id}`)));
  check("modes: the commit step is not changed and has no item", !raise.item(`mode:${commit.id}`) && raise.report.items.filter((x) => x.kind === "mode").length === 2 && raise.p.kindFor("mapFields") === "heuristic");
  const lower = await mapped(parsed, { [idA]: mapping([], [mode("o2", "act", "no")]), [idB]: mapping([], [mode("o2", "guide", "ask a person")]), [idC]: mapping([], [mode("o2", "guide", "me too")]) });
  check("modes: the least automation is in force, in the words of the first who proposed it", stepOn(lower.wf, "o2")?.mode === "guide" && stepOn(lower.wf, "o2")?.modeRationale === "ask a person (language model)" && lower.item(`mode:${s2.id}`)?.outcome === "cautious" && lower.item(`mode:${s2.id}`)?.applied === "guide" && lower.p.kindFor("mapFields") === "ensemble");
  const node = lower.graph.nodes.find((n) => n.type === "step" && n.data?.mode === "guide" && n.description === "ask a person (language model)");
  check("modes: the graph shows what holds in the end", Boolean(node) && lower.wf.steps.every((s) => lower.graph.nodes.some((n) => n.type === "step" && n.id.endsWith(`/${s.id}`) && n.data?.mode === s.mode && n.data?.judgment === s.judgment && n.description === s.modeRationale)));
  const equal = await mapped(parsed, { [idA]: mapping([], [mode("o2", "assist", "same")]) });
  check("modes: all equal is agreed, and the rules' words stay", equal.item(`mode:${s2.id}`)?.outcome === "agreed" && same(equal.wf.steps, equal.rules.steps));
  const twice = await mapped(parsed, { [idA]: mapping([], [mode("o2", "guide", "first"), mode("o2", "act", "second"), mode("gone", "guide")]) });
  check("modes: a member that says two things gets the careful one", stepOn(twice.wf, "o2")?.mode === "guide" && stepOn(twice.wf, "o2")?.modeRationale === "first (language model)" && twice.report.items.filter((x) => x.kind === "mode").length === 1);
  // o1's only requirement moves away. A step with nothing to fill would be "act", which the rules did not give it.
  const emptied = await mapped(parsedOf(reqOf("r1", "code zzz qqq ppp nnn"), reqOf("r2", "Warehouse")), { [idA]: mapping([map("r1", "o2", "f:notes")]) });
  check("modes: a step whose requirement moved away automates no more than before", stepOn(emptied.rules, "o1")?.mode === "assist" && stepOn(emptied.wf, "o1")?.requirementIds.length === 0 && stepOn(emptied.wf, "o1")?.mode === "assist" && stepOn(emptied.wf, "o1")?.modeRationale === stepOn(emptied.rules, "o1")?.modeRationale);
}

async function reports() {
  const p = planner({ models: [A, B, C] });
  const waits: (PlannerWait | null)[] = [];
  p.onWait = (w) => waits.push(w);
  check("kind: before a job, ensemble when a model would be asked", p.kindFor("parseObjective") === "ensemble" && p.kindFor("mapFields") === "ensemble" && p.kindFor("diagnose") === "heuristic" && p.kindFor("composeAssistance") === "heuristic" && planner({ models: [], decider: deciderOf({}) }).kindFor("mapFields") === "heuristic" && planner({ budget: { maxCalls: 0 } }).kindFor("mapFields") === "heuristic");
  const since = time.now;
  await p.inferWorkflow(inputOf(usual()));
  check("wait: announced when the calls go out and ended once", same(waits, [{ kind: "ensemble", task: "mapFields", since, deadlineMs: REMOTE_DEADLINE_MS }, null]), JSON.stringify(waits));

  const release: Record<string, (r: MemberReply) => void> = {};
  const meta = { provider: "other", model: "c", modelReported: "b-1", latencyMs: 77, attempts: 2, usage: { inputTokens: 10, outputTokens: 4 }, note: "secret text" };
  const replies: Record<string, MemberReply> = { [idA]: { ok: false, error: "planner timed out" }, [idB]: { ...mapping([map("r3", "o2", "f:carrier")], [mode("o2", "guide", "secret text")]), meta }, [idC]: mapping([map("r3", "o2", "f:notes")]) };
  const inOrder = async (order: string[]) => {
    const q = planner({ models: [A, B, C], call: (m) => new Promise((r) => (release[m.id] = r)) });
    const job = q.inferWorkflow(inputOf(usual()));
    await time.settle();
    const together = Object.keys(release).length;
    for (const id of order) {
      release[id](replies[id]);
      await time.settle();
    }
    return { q, steps: (await job).steps, report: q.takeEnsemble(), calls: q.takeCalls(), together };
  };
  const one = await inOrder([idA, idB, idC]);
  const two = await inOrder([idC, idB, idA]);
  check("order: the models are asked at the same time", one.together === 3);
  check("order: whoever answers first, plan, report and records are the same", same([one.steps, one.report], [two.steps, two.report]) && same(one.calls.map((c) => ({ ...c, at: 0 })), two.calls.map((c) => ({ ...c, at: 0 }))));
  const [a, b, c] = one.calls;
  check("calls: one record each, with the member as it was asked and the time as it was measured", one.calls.length === 3 && a.fallbackReason === "planner timed out" && a.provider === "claude" && a.model === "a" && same({ ...b, at: 0 }, { at: 0, task: "mapFields", provider: "local", model: "b", modelReported: "b-1", latencyMs: 0, inputTokens: 10, outputTokens: 4, attempts: 2 }) && c.fallbackReason === undefined && c.provider === "grok", JSON.stringify(b));
  check("calls: handed over once", one.q.takeCalls().length === 0);
  check("report: a member's job with its status, time and tokens", same(one.report.members.find((m) => m.id === idB), { id: idB, provider: "local", model: "b", kind: "model", jobs: { mapFields: { status: "answered", latencyMs: 0, tokens: 14 } } }));
  check("report: no request and no reply is in it", !/secret text|because|startUrl/.test(JSON.stringify(one.report)));

  const text = JSON.stringify(one.q.takeEnsemble());
  const copy = one.q.takeEnsemble();
  copy.items[0].answers.push({ member: "x", answer: "x", counted: true });
  copy.disputes[0].options[0].members.push("x");
  copy.members[0].jobs.mapFields!.status = "failed";
  copy.budget.limit.maxCalls = 0;
  copy.rulingsIgnored.push("x");
  check("copies: changing a report changes nothing in the planner", JSON.stringify(one.q.takeEnsemble()) === text && DEFAULT_ENSEMBLE_BUDGET.maxCalls === 10);
  const options: EnsembleOptions = { models: [{ ...A }], call: async () => mapping(), now: time.clock, rulings: [] };
  const holder = new EnsemblePlanner(options);
  options.models[0].provider = "x";
  options.rulings!.push(null as unknown as Ruling);
  await holder.inferWorkflow(inputOf(usual()));
  check("copies: nor does changing the options afterwards", holder.takeEnsemble().members[3].provider === "claude" && holder.takeEnsemble().rulingsIgnored.length === 0);
  const talker = planner({ call: async () => ({ ok: true, result: reading({ title: "New title" }) }) });
  const parsed = await talker.parseObjective({ objectiveText: TEXT, appName: "App" });
  const objective = JSON.stringify(talker.takeEnsemble());
  const handedOut = structuredClone(parsed);
  parsed.requirements.splice(0);
  await talker.inferWorkflow(inputOf(handedOut));
  check("report: the objective job's items are still there after the mapping job, whatever that one did", talker.takeEnsemble().items.filter((x) => x.job === "parseObjective").length === (JSON.parse(objective) as { items: unknown[] }).items.length && talker.takeEnsemble().members[3].jobs.parseObjective?.status === "answered" && talker.takeEnsemble().members[3].jobs.mapFields?.status === "failed");
  check("the other two jobs are the rules'", same(await p.diagnose({ step: (await rulesPlan(usual())).steps[0], workflow: await rulesPlan(usual()), requirements: [], signals: [] }), await new HeuristicPlanner().diagnose({ step: (await rulesPlan(usual())).steps[0], workflow: await rulesPlan(usual()), requirements: [], signals: [] })));
}

/** What the first review round demonstrated (docs/review/ensemble-core-round-1.md), under the reviewers' ids. */
async function reviewed() {
  // A requirement the rules place without confidence: it shares one word with a name of two.
  const weak = (id: string, word: string, extra: Partial<Requirement> = {}) => reqOf(id, `${word} zzz qqq ppp nnn`, extra);
  const renamed = () => {
    const names: Record<string, string> = { "f:quantity": "Ordered quantity", "f:quantity-line-2": "Ordered quantity (line 2)", "f:color": "Paint tone", "f:warehouse": "Main warehouse", "f:signature": "Buyer signature" };
    const states = appStates();
    for (const f of states.flatMap((x) => x.page.fields)) f.name = names[f.key] ?? f.name;
    return states;
  };
  const note = (m: Mapped, id: string) => m.item(`mapping:${id}`)?.note;
  const quiet = (m: Mapped, id: string, why: string) => note(m, id) === why && m.item(`mapping:${id}`)?.applied === undefined && same(m.wf.steps, m.rules.steps);
  const FILLS = "needs a person: it would change what the commit step fills";
  const HOLDS = "given up: the field already holds another requirement";
  const VALUE = "given up: it would add a value the rules did not enter";
  const commit = (wf: Workflow) => wf.steps.find((s) => s.commit);

  // The commit step: onto it, off it, within it.
  const onto = await mapped(parsedOf(weak("r1", "warehouse"), reqOf("r2", "Item code"), reqOf("r3", "zzz")), { [idA]: mapping([map("r1", "o3", "f:signature", 0.5), map("r3", "o3", "f:signature")]) }, {}, renamed());
  check("rules-1, safety-4: a hint puts nothing on the commit step, from elsewhere or from nowhere", fieldOf(onto.rules, "r1") === "f:warehouse" && quiet(onto, "r1", FILLS) && quiet(onto, "r3", FILLS), JSON.stringify(onto.report.items));
  const off = await mapped(parsedOf(weak("r1", "signature"), reqOf("r2", "Item code")), { [idA]: mapping([map("r1", "o2", "f:notes")]) }, {}, renamed());
  check("rules-1: nor does it take anything off", commit(off.rules)?.requirementIds.join() === "r1" && quiet(off, "r1", FILLS));
  const page = (...fields: SemanticElement[]) => [stateOf("p", ORDER, "Order", fields, [el("b:create", "Create order", "button", { commit: true })])];
  const within = await mapped(parsedOf(weak("r1", "price")), { [idA]: mapping([map("r1", "p", "b")]) }, {}, page(el("a", "Unit price", "textbox"), el("b", "Memo", "textbox")));
  check("rules-1: nor move it within", quiet(within, "r1", FILLS));
  const byHand = (itemId: string, answer: string | null, ...among: string[]): Ruling => ({ itemId, answer, among, by: "Ada", at: 1 });
  const split = { [idA]: mapping([map("r3", "o3", "f:signature")]), [idB]: mapping([map("r3", "o2", "f:notes")]) };
  const person = await mapped(usual(), split, { rulings: [byHand("mapping:r3", at("f:signature"), at("f:signature"), at("f:notes"))] });
  check("a person's ruling puts a requirement on the commit step", commit(person.wf)?.requirementIds.join() === "r3" && same(person.report.rulingsApplied, ["mapping:r3"]) && commit(person.wf)?.actions.at(-1)?.target === "b:create");

  const beside = await mapped(parsedOf(reqOf("r1", "Item code"), reqOf("r2", "kkk jjj"), reqOf("r3", "zzz qqq")), { [idA]: mapping([map("r2", "o2", "f:carrier"), map("r3", "o3", "f:signature")]), [idB]: mapping([map("r3", "o2", "f:notes")]) }, { rulings: [byHand("mapping:r3", at("f:signature"), at("f:signature"), at("f:notes"))] });
  check("and a hint for another step is still followed after it", fieldOf(beside.wf, "r2") === "f:carrier" && fieldOf(beside.wf, "r3") === "f:signature", JSON.stringify(beside.report.items));

  // Care.
  const care = await mapped(parsedOf(reqOf("r1", "Item code", { judgment: true }), weak("r2", "quantity")), { [idA]: mapping([map("r2", "o2", "f:carrier")]) }, {}, renamed());
  check("a hint does not move a requirement to a step that automates more", stepOn(care.rules, "o1")?.mode === "guide" && fieldOf(care.rules, "r2") === "f:quantity" && quiet(care, "r2", "needs a person: it would be filled with less care"), JSON.stringify(care.report.items));

  const careless = await mapped(parsedOf(reqOf("r1", "Item code", { judgment: true }), weak("r2", "quantity")), { [idA]: mapping([map("r2", "o2", "f:carrier")]), [idB]: mapping([map("r2", "o2", "f:notes")]) }, { rulings: [byHand("mapping:r2", at("f:carrier"), at("f:carrier"), at("f:notes"))] }, renamed());
  check("a person's ruling does", fieldOf(careless.wf, "r2") === "f:carrier" && stepOn(careless.wf, "o2")?.mode === "assist");

  // `follow` with plans made up here, for what the rules' own planner never does: it has no way to move what no hint names.
  const invented = (at1: string, at2: string): Workflow => ({ steps: ["f:item", "f:carrier"].map((_, i) => ({ id: `s${i}`, index: i, screenId: `screen:o${i + 1}`, route: ORDER, mode: "assist", commit: false, judgment: false, requirementIds: [], actions: [["r1", at1], ["r2", at2]].filter(([, key]) => appStates()[i + 1].page.fields.some((f) => f.key === key)).map(([id, key]) => ({ kind: "type", target: key, value: `{{req:${id}}}` })) })) }) as unknown as Workflow;
  const two = (judgment: boolean) => [reqOf("r1", "one", { judgment }), reqOf("r2", "two")];
  const wants = (requirementId: string, key: string) => ({ wanted: { requirementId, position: at(key), by: "members" as const } });
  const shoved = await follow([wants("r2", "f:notes")], two(true), invented("f:item", "f:carrier"), new Positions(appStates()), async () => invented("f:warehouse", "f:notes"));
  check("judgment stays: a hint that moves a judgment requirement off its screen is given up", shoved.fates.get("r2")?.note === "given up: it would move a judgment requirement" && shoved.hints.size === 0);
  const pushed = await follow([wants("r1", "f:quantity"), wants("r2", "f:notes")], two(false), invented("f:item", "f:carrier"), new Positions(appStates()), async (hints) => (hints.size === 1 ? invented("f:quantity", "f:carrier") : invented("f:item", "f:notes")));
  check("placed: a hint that pushes out what was kept before it is given up", pushed.fates.get("r2")?.note === "the plan could not place it there" && same([...pushed.hints], [["r1", at("f:quantity")]]));

  // One requirement a field.
  const held = await mapped(usual(), { [idA]: mapping([map("r3", "o2", "f:warehouse", 0.5)]) });
  check("rules-8: a hint does not fill a field that holds another requirement", quiet(held, "r3", HOLDS));
  const heldRuling = await mapped(usual(), { [idA]: mapping([map("r3", "o2", "f:warehouse")]), [idB]: mapping([map("r3", "o2", "f:notes")]) }, { rulings: [byHand("mapping:r3", at("f:warehouse"), at("f:warehouse"), at("f:notes"))] });
  check("rules-8: nor does a ruling, and its dispute stays open", heldRuling.item("mapping:r3")?.outcome === "disputed" && note(heldRuling, "r3") === "ruled, but the field already holds another requirement" && heldRuling.report.disputes.length === 1 && same(heldRuling.report.rulingsUnmet, ["mapping:r3"]) && heldRuling.p.kindFor("mapFields") === "ensemble");
  const both = parsedOf(reqOf("r1", "Item code"), reqOf("r2", "kkk jjj"), reqOf("r3", "zzz qqq"));
  const clash = { [idA]: mapping([map("r2", "o2", "f:notes"), map("r3", "o2", "f:notes")]), [idB]: mapping([map("r3", "o2", "f:carrier")]) };
  const first = await mapped(both, clash, { rulings: [byHand("mapping:r3", at("f:notes"), at("f:notes"), at("f:carrier"))] });
  check("rules-4: a ruling comes before the hint of an earlier requirement", fieldOf(first.wf, "r3") === "f:notes" && fieldOf(first.wf, "r2") === undefined && note(first, "r2") === HOLDS && same(first.report.rulingsApplied, ["mapping:r3"]));

  // Each hint below costs its form a little against the other one, because its field there has a description.
  const long = { description: "aaaa bbbb cccc dddd eeee" };
  const rivals = [
    stateOf("o", ORDER, "Order", [el("item", "Item code", "textbox"), el("carrier", "Carrier", "textbox", long), el("notes", "Notes", "textbox", long)], [el("b:next", "Next", "button")]),
    stateOf("z", ORDER, "Finish", [], [el("b:create", "Create order", "button", { commit: true })], "o"),
    stateOf("x", RETURN, "Return", [el("number", "Item code number", "textbox"), el("carrier", "Carrier", "textbox"), el("notes", "Notes", "textbox")], [el("b:return", "Submit return", "button", { commit: true })]),
  ];
  const three = parsedOf(reqOf("r1", "Item code"), reqOf("r2", "zzz qqq"), reqOf("r3", "kkk jjj"));
  const pulls = (...ids: string[]) => ({ [idA]: mapping(ids.map((id) => map(id, "o", id === "r2" ? "carrier" : "notes"))) });
  const [just2, just3, together] = [await mapped(three, pulls("r2"), {}, rivals), await mapped(three, pulls("r3"), {}, rivals), await mapped(three, pulls("r2", "r3"), {}, rivals)];
  check("two hints that only together move the plan's end: the first stays", fieldOf(just2.wf, "r2") === "carrier" && fieldOf(just3.wf, "r3") === "notes" && fieldOf(together.wf, "r2") === "carrier" && fieldOf(together.wf, "r3") === undefined && together.wf.steps.at(-1)?.route === ORDER && note(together, "r3") !== undefined, JSON.stringify(together.report.items));
  const overruled = await mapped(three, { [idA]: mapping([map("r2", "o", "carrier"), map("r3", "o", "notes")]), [idB]: mapping([map("r3", "x", "notes")]) }, { rulings: [byHand("mapping:r3", at("notes"), at("notes"), at("notes", RETURN))] }, rivals);
  check("rules-4: a ruling and a hint that cannot both hold: the ruling stays", fieldOf(overruled.wf, "r3") === "notes" && fieldOf(overruled.wf, "r2") === undefined && same(overruled.report.rulingsApplied, ["mapping:r3"]), JSON.stringify(overruled.report.items));

  // Values.
  const freed = parsedOf(weak("r1", "tone"), reqOf("r2", "Manager approval (Blue)", { judgment: true, expectation: { fieldHint: "Manager approval" } }), reqOf("r3", "Main warehouse"));
  const value = await mapped(freed, { [idA]: mapping([map("r1", "o1", "f:quantity")]) }, {}, renamed());
  check("safety-6: a hint does not free a choice for a value the rules did not enter", fieldOf(value.rules, "r1") === "f:color" && quiet(value, "r1", VALUE), JSON.stringify(value.report.items));
  const valued = await mapped(freed, { [idA]: mapping([map("r1", "o1", "f:quantity")]), [idB]: mapping([map("r1", "o2", "f:notes")]) }, { rulings: [byHand("mapping:r1", at("f:quantity"), at("f:quantity"), at("f:notes"))] }, renamed());
  check("safety-6: nor does a ruling", note(valued, "r1") === "ruled, but it would add a value the rules did not enter" && same(valued.wf.steps, valued.rules.steps));

  // "I do this myself", and flags, on the commit step.
  const COMMIT_NOTE = "the commit step fills it, the flag is in the report";
  const onePage = page(el("a", "Price", "textbox"), el("b", "Memo", "textbox"));
  const price = { [idA]: mapping([map("r1", "p", "b")]) };
  const mine = await mapped(parsedOf(reqOf("r1", "Price")), price, { rulings: [byHand("mapping:r1", null, at("a"), at("b"))] }, onePage);
  check("rules-3, safety-3, honesty-1: a null ruling on the commit step reaches the caller, and the item says where it is", same(mine.report.judgment, ["r1"]) && note(mine, "r1") === `left to the person; ${COMMIT_NOTE}` && same(mine.wf.steps, mine.rules.steps) && mine.p.kindFor("mapFields") === "ensemble" && mine.graph.nodes.find((n) => n.type === "requirement")?.data?.judgment === true, JSON.stringify(mine.report));
  const flagging = (probability: number) => deciderOf({ assessJudgment: async () => [{ id: "r1", judgment: probability }] });
  const seen = await mapped(parsedOf(reqOf("r1", "Price")), {}, { models: [], decider: flagging(0.99) }, onePage);
  check("safety-3: so does a flag of the decision model", same(seen.report.judgment, ["r1"]) && seen.item("judgment:r1")?.note === COMMIT_NOTE && note(seen, "r1") === COMMIT_NOTE && seen.p.kindFor("mapFields") === "ensemble");
  const elsewhere = await mapped(usual(), {}, { models: [], decider: flagging(0.99) });
  check("a flag on another step is in the plan and in the report, without such a note", same(elsewhere.report.judgment, ["r1"]) && stepOn(elsewhere.wf, "o1")?.mode === "guide" && note(elsewhere, "r1") === undefined);

  const noted = inputOf(usual());
  upsertNode(noted.graph, { id: nodeId("requirement", "r3"), type: "requirement", label: "zzz", data: { judgment: false } });
  await planner({ models: [A, B], call: answering(split), rulings: [byHand("mapping:r3", null, at("f:signature"), at("f:notes"))] }).inferWorkflow(noted);
  check("graph: a requirement the plan fills nowhere shows the flag too", noted.graph.nodes.find((n) => n.id === nodeId("requirement", "r3"))?.data?.judgment === true);
  const planless = await mapped(parsedOf(reqOf("r1", "zzz")), { [idA]: mapping([map("r1", "r1", "f:shelf")]), [idB]: mapping([map("r1", "r1", "f:damage")]) });
  check("dispute: where the rules have no plan, every option is elsewhere", planless.rules.steps.length === 0 && same(planless.report.disputes[0]?.options.map((o) => o.elsewhere), [true, true]));

  // The same field names under two headings: both options have words of their own, and a ruling the plan cannot follow stays open.
  const cities = appStates();
  cities[2].page.fields.push(el("cb", "City", "textbox", { region: "Billing" }), el("cs", "City", "textbox", { region: "Shipping" }));
  const towns = { [idA]: mapping([map("r3", "o2", "cb")]), [idB]: mapping([map("r3", "o2", "cs")]) };
  const town = await mapped(usual(), towns, {}, cities);
  check("rules-6, honesty-4: two options never have the same words", same(town.report.disputes[0]?.options.map((o) => o.label), ["City (Billing) on Delivery", "City (Shipping) on Delivery"]));
  const shipping = await mapped(usual(), towns, { rulings: [byHand("mapping:r3", at("cs"), at("cb"), at("cs"))] }, cities);
  check("honesty-3: a ruling the plan cannot follow is unmet, its dispute is open and nothing is applied", same([shipping.report.rulingsApplied, shipping.report.rulingsIgnored, shipping.report.rulingsUnmet], [[], [], ["mapping:r3"]]) && shipping.report.disputes.length === 1 && fieldOf(shipping.wf, "r3") === undefined && note(shipping, "r3") === "ruled, but the plan could not place it there");

  // Which rulings are named.
  const notes = [at("f:carrier"), at("f:notes")];
  const open = { [idA]: mapping([map("r3", "o2", "f:carrier")]), [idB]: mapping([map("r3", "o2", "f:notes")]) };
  const named = async (...rulings: Ruling[]) => {
    const m = await mapped(usual(), open, { rulings });
    return { at: fieldOf(m.wf, "r3"), lists: [m.report.rulingsApplied, m.report.rulingsIgnored] };
  };
  const older = { ...byHand("mapping:r3", notes[0], notes[0]), at: 0 };
  check("honesty-12: an older ruling that does not fit is not named beside the one in force", same(await named(byHand("mapping:r3", notes[0], ...notes), older), { at: "f:carrier", lists: [["mapping:r3"], []] }));
  check("ruling: a position listed twice counts once; of two with the same time the later counts", same(await named(byHand("mapping:r3", notes[0], ...notes), byHand("mapping:r3", notes[1], ...notes, notes[1])), { at: "f:notes", lists: [["mapping:r3"], []] }));

  // Modes.
  const lowered = await mapped(usual(), { [idA]: mapping([], [mode("o1", "act")]) }, { decider: flagging(0.95) });
  const item = lowered.report.items.find((x) => x.kind === "mode");
  check("honesty-5: a mode item shows the rules' own mode, and says when a flag lowered it", item?.answers[0].answer === "assist" && item.applied === "guide" && item.outcome === "cautious" && item.note === "lowered by a judgment flag", JSON.stringify(item));
  const plainly = (await mapped(usual(), { [idA]: mapping([], [mode("o1", "assist")]) }, { decider: flagging(0.95) })).report.items.find((x) => x.kind === "mode");
  check("honesty-5: also when every member says what the rules say", plainly?.outcome === "cautious" && plainly.applied === "guide" && plainly.note === "lowered by a judgment flag");
  const filled = await mapped(parsedOf(reqOf("r1", "Item code"), reqOf("r3", "zzz")), { [idA]: mapping([map("r3", "o2", "f:carrier")], [mode("o2", "act")]) });
  const filledMode = filled.report.items.find((x) => x.kind === "mode");
  check("honesty-5: a step that a hint made more careful was not lowered by a flag", stepOn(filled.rules, "o2")?.mode === "act" && filledMode?.applied === "assist" && filledMode.outcome === "cautious" && filledMode.note === undefined, JSON.stringify(filledMode));
  const repeated = await mapped(usual(), { [idA]: mapping([], [mode("o1", "guide"), mode("o1", "guide", "again")]) });
  check("modes: the same mode twice from one member is one answer, and a member's lowering has no such note", same(repeated.report.items.filter((x) => x.kind === "mode").map((x) => [x.answers.length, x.note]), [[2, undefined]]));
  const step = (screenId: string, index: number, m: "guide" | "assist" | "act", judgment = false) => ({ id: "s", title: "", screenId, index, mode: m, modeRationale: m, judgment, commit: false, actions: [], requirementIds: [], anchor: {} }) as unknown as Workflow["steps"][number];
  const capped = [step("a", 0, "act"), step("b", 1, "assist")];
  capModes(capped, [step("b", 0, "guide", true), step("a", 1, "guide", true), step("b", 1, "guide", true)]);
  check("modes: the ceiling is the step with the same screen and the same index", same(capped.map((x) => [x.mode, x.judgment]), [["act", false], ["guide", true]]));
  const left = await mapped(parsedOf(reqOf("r1", "Item code", { judgment: true }), reqOf("r2", "Warehouse")), { [idA]: mapping([map("r1", "o2", "f:notes")]) }, { rulings: [byHand("mapping:r1", at("f:notes"), at("f:item"), at("f:notes"))] });
  const vacated = stepOn(left.wf, "o1");
  check("graph: a step that only the ceiling keeps with the person is shown so", vacated?.judgment === true && vacated.requirementIds.length === 0 && left.graph.nodes.some((n) => n.type === "step" && n.id.endsWith(`/${vacated.id}`) && n.data?.judgment === true && n.data.mode === "guide"));

  // Thresholds, exactly at them and just below.
  const W = "alpha bravo charl delta echoo foxtr golfo hotel india julie kiloo limao mikeo novem oscar".split(" ");
  const words = (from: number, to: number) => W.slice(from, to).join(" ");
  const half = async (name: string) => (await mapped(parsedOf(reqOf("r1", words(0, 4), { expectation: { fieldHint: words(0, 4), acceptedValues: ["Blue"] } })), {}, { models: [] }, [stateOf("x", ORDER, "X", [el("k", name, "combobox", { options: ["Blue"] })], [])])).item("mapping:r1")?.answers[0];
  const [exact, below] = [await half(words(3, 12)), await half(words(3, 13))];
  check("rules: a score of exactly 0.5 counts, one just below does not", exact?.confidence === 0.5 && exact.counted && below!.confidence! < 0.5 && below!.confidence! > 0.48 && !below!.counted, JSON.stringify([exact, below]));
  const unhinted = await mapped(parsedOf(reqOf("r1", "Item code", { expectation: undefined })), {}, { models: [] });
  check("rules:names: without a field hint it reads the text", unhinted.item("mapping:r1")?.answers.some((a) => a.member === "rules:names" && a.answer === at("f:item") && a.counted) === true);
  const spaced = appStates();
  spaced[1].page.fields[3].options = ["Dark  blue "];
  check("rules:options: spaces do not matter", (await mapped(parsedOf(reqOf("r1", "zzz", { expectation: { fieldHint: "zzz", acceptedValues: ["dark blue"] } })), {}, { models: [] }, spaced)).item("mapping:r1")?.answers.some((a) => a.member === "rules:options" && a.counted) === true);
  const [eleven, alike, unlike] = [words(0, 11), words(3, 14), words(3, 15)];
  check("align: at least 0.6", similarity(eleven, alike) === 0.6 && align([eleven], [alike]).size === 1 && similarity(eleven, unlike) < 0.6 && align([eleven], [unlike]).size === 0);
  check("align: the best pair first, not the first pair", same([...align(["Shelf height", "Shelf height in metres"], ["Shelf height in metres"])], [[1, 0]]));

  // `align` takes short cuts; what it finds must be what comparing every pair finds.
  const random = numbers(99);
  const VOCABULARY = ["RLS", "row level security", "SKU", "stock keeping unit", "the", "of", "order", "date", "next step", "follow-up", "Budget", "funding", "a", "code", "item", "", "!", "delivery", "ID"];
  const phrase = () => Array.from({ length: Math.floor(random() * 5) }, () => VOCABULARY[Math.floor(random() * VOCABULARY.length)]).join(" ");
  const odd: string[] = [];
  for (let n = 0; n < 400; n++) {
    const [a, b] = [Array.from({ length: 6 }, phrase), Array.from({ length: 6 }, phrase)];
    const pairs = a.flatMap((x, i) => b.map((y, j) => ({ i, j, score: similarity(x, y) }))).filter((p) => p.score >= 0.6).sort((p, q) => q.score - p.score);
    const plain = new Map<number, number>();
    for (const { i, j } of pairs) if (!plain.has(i) && ![...plain.values()].includes(j)) plain.set(i, j);
    if (!same([...align(a, b)].sort(), [...plain].sort())) odd.push(JSON.stringify([a, b]));
  }
  check("align: the same as comparing every pair", odd.length === 0, odd[0]);
}

/** The first review round, the objective job and what a member may cost. */
async function reviewedReadings() {
  const rules = (text: string) => new HeuristicPlanner().parseObjective({ objectiveText: text, appName: "App" });
  const read = async (text: string, replies: Record<string, Partial<ParsedObjective>>) => {
    const p = planner({ models: [A, B].filter((_, i) => [idA, idB][i] in replies), call: async (m, q) => (q.task === "mapFields" ? mapping() : { ok: true, result: reading(replies[m.id]) }) });
    const parsed = await p.parseObjective({ objectiveText: text, appName: "App" });
    const report = p.takeEnsemble();
    return { p, parsed, report, item: (id: string) => report.items.find((x) => x.id === id), reason: (id: string) => report.members.find((m) => m.id === id)?.jobs.parseObjective?.reason };
  };
  const listOf = (...texts: string[]): Partial<ParsedObjective> => ({ requirements: texts.map((t, i) => reqOf(`z${i}`, t)) });
  const bare = "I want reps to open a deal for every inbound lead.";

  const dates = await read(bare, { [idA]: listOf("Date"), [idB]: listOf("Order date", "Delivery date", "Delivery date") });
  check("rules-5: two requirements of a later model are not one of the first's", dates.parsed.requirements.length === 2 && dates.parsed.requirements[0].text === "Date", JSON.stringify(dates.parsed.requirements));
  const again = await read(bare, { [idA]: listOf("The item code"), [idB]: listOf("Item code", "Item code") });
  check("rules-5: the same line twice from one member is one requirement", again.parsed.requirements.length === 1);
  const origin = await read(bare, { [idA]: listOf("Shelf height"), [idB]: listOf("The shelf height", "Receipt number") });
  check("honesty-8: a requirement the rules did not list names who did, in their own words", same(origin.item("requirement:r1"), { id: "requirement:r1", kind: "requirement", job: "parseObjective", subject: "r1", answers: [{ member: idA, answer: "Shelf height", counted: true }, { member: idB, answer: "The shelf height", counted: true }], outcome: "agreed", applied: "Shelf height" }) && origin.item("requirement:r2")?.outcome === "single" && !(await read(TEXT, { [idA]: {} })).report.items.some((x) => x.kind === "requirement"), JSON.stringify(origin.report.items));

  const numbered = (n: number) => `Buyers order goods.\n${Array.from({ length: n }, (_, i) => `${i + 1}. Part ${i}x code`).join("\n")}`;
  const mirror = async (n: number, extra = 0) => {
    const own = (await rules(numbered(n))).requirements;
    return read(numbered(n), { [idA]: { requirements: [...own.map((q, i) => ({ ...q, judgment: i === 0 })), ...listOf(...Array.from({ length: extra }, (_, i) => `More ${i}`)).requirements!] } });
  };
  const [sixtyOne, tooMany, sixty] = [await mirror(61), await mirror(61, 1), await mirror(3, 57)];
  check("rules-7, honesty-6: a list as long as the rules' own is read; one longer than that and than 60 is too large", sixtyOne.reason(idA) === undefined && same(sixtyOne.report.judgment, ["r1"]) && tooMany.reason(idA) === "answer too large" && sixty.reason(idA) === undefined && (await mirror(3, 58)).reason(idA) === "answer too large");

  const ask = "Please keep margins private from the customer and keep prices private from the customer.";
  const private2 = await read(ask, { [idA]: { policyConstraints: ["Keep margins private from the customer", "Keep prices private from the customer"] } });
  check("honesty-7: two constraints of one model are two", private2.parsed.policyConstraints.length === 2 && private2.report.items.filter((x) => x.kind === "constraint").length === 2);
  const W = "alpha bravo charl delta echoo foxtr golfo hotel india julie kiloo limao mikeo novem".split(" ");
  const close = await read(`Say ${W.join(" ")} again.`, { [idA]: { policyConstraints: [W.slice(0, 11).join(" ")] }, [idB]: { policyConstraints: [W.slice(3).join(" ")] } });
  check("constraints: a similarity of exactly 0.6 is the same constraint", close.item("constraint:1")?.outcome === "agreed" && close.item("constraint:2") === undefined);
  const plain = await read("alpha beta gamma delta epsilon", { [idA]: { policyConstraints: ["alpha beta gamma vvvv wwww xxxx yyyy"] }, [idB]: { policyConstraints: ["alpha beta gamma"] } });
  check("constraints: the subject is the wording in force", plain.item("constraint:1")?.subject === "alpha beta gamma");
  const twice = await read("Create an order.\nNever split an order.\nNever split an order.", {});
  check("constraints: the same sentence twice of the rules is one item, and the parse is theirs", twice.parsed.policyConstraints.length === 2 && twice.report.items.filter((x) => x.kind === "constraint").length === 1);

  // Wording and readings.
  const base = await rules(TEXT);
  const words = await read(TEXT, { [idA]: { title: "One", population: "People", successDefinition: base.successDefinition, objectHints: base.objectHints.map((h) => h.toUpperCase()) }, [idB]: { title: "Two", population: "People", targetBehavior: "Delete orders", objectHints: ["return", "case"], entryHints: ["Ticket"], confidence: 1 } });
  check("honesty-2: wording has an item with everyone's words", same(words.item("wording:title"), { id: "wording:title", kind: "wording", job: "parseObjective", subject: "title", answers: [{ member: "rules", answer: base.title, counted: true }, { member: idA, answer: "One", counted: true }, { member: idB, answer: "Two", counted: true }], outcome: "first", applied: "One" }) && words.item("wording:population")?.outcome === "agreed" && !words.item("wording:successDefinition") && (await read(TEXT, { [idA]: { title: "One" } })).item("wording:title")?.outcome === "single", JSON.stringify(words.report.items));
  check("honesty-2: a reading that is not used has one too", same(["targetBehavior", "objectHints", "entryHints"].map((f) => [words.item(`reading:${f}`)?.outcome, words.item(`reading:${f}`)?.applied, words.item(`reading:${f}`)?.answers.at(-1)?.answer]), [["rejected", undefined, "Delete orders"], ["rejected", undefined, "return, case"], ["rejected", undefined, "Ticket"]]) && words.item("reading:targetBehavior")?.note === "not used: a model's reading does not change where the plan ends");
  check("reading: hints are compared as sets, in any case, and confidence has no item", !(await read(TEXT, { [idA]: { objectHints: [...base.objectHints, ...base.objectHints.map((h) => h.toUpperCase())], confidence: 1 } })).report.items.some((x) => x.kind === "reading"));

  // End to end: what a model says about the objective does not change where the plan ends.
  const ends = async (text: string, states: DiscoveredState[], over: Partial<ParsedObjective>) => {
    const own = await rulesPlan(await rules(text), states);
    const p = planner({ call: async (_m, q) => (q.task === "mapFields" ? mapping() : { ok: true, result: reading(over) }) });
    const wf = await p.inferWorkflow(inputOf(await p.parseObjective({ objectiveText: text, appName: "App" }), states));
    return same(wf.steps, own.steps) && own.steps.length > 0;
  };
  const single = (id: string, route: string, heading: string, fields: string[], ...buttons: [string, boolean][]) => stateOf(id, route, heading, fields.map((f) => el(`f:${f}`, f, "textbox")), buttons.map(([b, commit]) => el(`b:${b}`, b, "button", { commit })));
  const forms = [single("i", "/invoices/new", "New invoice", ["Budget owner"], ["Create invoice", true]), single("t", "/returns/new", "New return", ["Budget owner"], ["Submit return", true])];
  check("safety-1, honesty-2: an object hint makes no other form win", await ends("I want clerks to finish the form.\n1. Budget owner", forms, { objectHints: ["return"], entryHints: ["ticket"], title: "Return", confidence: 1 }));
  const destroy = (button: string, field: string) => [single("n", "/orders/new", "Order", [field], [button, true], ["Back", false])];
  check("safety-2: no wording of a model turns a delete button into the commit", await ends("I want reps to log an order note.\n1. Order note", destroy("Delete order", "Order note"), { targetBehavior: "Log an order note without having to cancel anything", title: "Delete orders" }));
  check("rules-2: nor a remove button", await ends("I want staff to tidy the order.\n1. Item code", destroy("Remove line 1", "Item code"), { targetBehavior: "Remove old lines from the order" }));

  // Size.
  const sized = async (result: unknown) => {
    const p = planner({ call: async () => ({ ok: true, result }) as MemberReply, budget: { maxTokens: 1e12 } });
    const started = process.hrtime.bigint();
    await p.inferWorkflow(inputOf(usual()));
    return { reason: p.takeEnsemble().members[3].jobs.mapFields?.reason, seconds: Number(process.hrtime.bigint() - started) / 1e9 };
  };
  const million = await sized({ mappings: Array.from({ length: 1_000_000 }, () => ({})), stepModes: [] });
  check("safety-5: a million empty entries are refused unread", million.reason === "answer too large" && million.seconds < 5, `${million.seconds} s`);
  check("safety-5: 2000 entries are read, 2001 are not, in either list", (await sized({ mappings: Array.from({ length: 2_000 }, () => map("r1", "o1", "x")), stepModes: [] })).reason === undefined && (await sized({ mappings: Array.from({ length: 2_001 }, () => map("r1", "o1", "x")), stepModes: [] })).reason === "answer too large" && (await sized({ mappings: [], stepModes: Array.from({ length: 2_001 }, () => mode("o1", "act")) })).reason === "answer too large");
  const inner = await read(bare, { [idA]: { requirements: [{ ...reqOf("z", "Shelf"), keywords: Array.from({ length: 1_000_000 }, () => 7) as unknown as string[] }] } });
  check("safety-5: nor is a million inside one requirement", inner.reason(idA) === "answer too large");
  const wordy = (length: number) => read(bare, { [idA]: { policyConstraints: Array.from({ length }, (_, i) => `word${i} `.padEnd(64, "x")) } });
  check("size: the texts of one list have a limit together", (await wordy(1_000)).reason(idA) === undefined && (await wordy(1_001)).reason(idA) === "answer too large");
  const lines = Array.from({ length: 1_900 }, (_, i) => `- x${i % 10}`).join("\n");
  const many = Array.from({ length: 5 }, (_, i): ModelStatus => ({ configured: true, provider: "local", model: `m${i}` }));
  const heavy = (i: number): Partial<ParsedObjective> => ({
    requirements: Array.from({ length: 1_800 }, (_, n) => reqOf(`z${n}`, `x${n % 10} word${n} m${i}`)),
    policyConstraints: Array.from({ length: 2_000 }, (_, n) => `shared word ${i}a${n} b${n}`),
  });
  const replies = new Map(many.map((m, i) => [`model:local/${m.model}`, { ok: true as const, result: reading(heavy(i)) }]));
  const worst = planner({ models: many, budget: { maxTokens: 1e12 }, call: async (m) => replies.get(m.id)! });
  const started = process.hrtime.bigint();
  await worst.parseObjective({ objectiveText: lines, appName: "App" });
  const seconds = Number(process.hrtime.bigint() - started) / 1e9;
  console.log(`MEASURED the longest lists: five models, 1900 requirements, 2000 constraints each: ${seconds.toFixed(2)} s`);
  check("safety-7: the longest lists of five models are compared in little time", worst.takeEnsemble().members.slice(3).every((m) => m.jobs.parseObjective?.status === "answered") && seconds < 20, `${seconds} s`);

  // The budget, the clock and the caller's own hooks.
  const pair = planner({ call: never, callDeadlineMs: 80, budget: { maxWallClockMs: 100 } });
  const jobs = [pair.parseObjective({ objectiveText: TEXT, appName: "App" }), pair.inferWorkflow(inputOf(usual())), pair.inferWorkflow(inputOf(usual()))];
  for (const ms of [80, 20, 1]) {
    await time.settle();
    await time.advance(ms);
  }
  await Promise.all(jobs);
  check("safety-8: jobs started together run one after the other, and never spend the time twice", pair.takeEnsemble().budget.waitedMs === 100 && pair.takeEnsemble().budget.calls === 2);
  for (const [how, fault] of [["throws", () => { throw new Error("ui"); }], ["rejects", async () => { throw new Error("ui"); }]] as const) {
    const p = planner({});
    p.onWait = fault as (w: PlannerWait | null) => void;
    check(`safety-9: an onWait that ${how} does not cost the plan`, same((await p.inferWorkflow(inputOf(usual()))).steps, (await rulesPlan(usual())).steps));
  }
  const reader = Object.defineProperty({ ok: true }, "result", { enumerable: true, get: () => ((time.now += 2_000), { mappings: [], stepModes: [] }) }) as MemberReply;
  const slowRead = planner({ models: [A, B], callDeadlineMs: 1_000, call: answering({ [idA]: reader, [idB]: mapping() }) });
  await slowRead.inferWorkflow(inputOf(usual()));
  check("honesty-11: the time one reply takes to read is not time another member took", slowRead.takeEnsemble().members.slice(3).every((m) => same([m.jobs.mapFields?.status, m.jobs.mapFields?.latencyMs], ["answered", 0])), JSON.stringify(slowRead.takeEnsemble().members.slice(3)));
  let answer: (x: number) => void = () => {};
  const late = gather([() => new Promise<number>((done) => (answer = done))], 500, time.clock);
  await time.settle();
  await time.advance(501, false);
  answer(1);
  await time.settle();
  time.timers.clear();
  check("deadline: an answer after it by the clock is late, though the timer has not fired", same(await Promise.race([late, Promise.resolve("open")]), { results: [{ state: "late", elapsedMs: 500 }], waitedMs: 500 }));
  const claims = planner({ call: async () => ({ ...mapping(), meta: { provider: "grok", model: "https://10.0.0.8:8080/v1 sk-secret", modelReported: "sk-secret", latencyMs: 9e9 } }) });
  await claims.inferWorkflow(inputOf(usual()));
  const [record] = claims.takeCalls();
  check("honesty-10: a record names the member that was asked, and repeats no address, key or time", record.provider === "claude" && record.model === "a" && record.modelReported === undefined && record.latencyMs === 0 && claims.takeEnsemble().members[3].jobs.mapFields?.latencyMs === 0);

  const local = planner({ models: [{ configured: true, provider: "local", model: "/srv/x.gguf" }], call: async () => ({ ...mapping(), meta: { modelReported: "/srv/x.gguf" } }) });
  await local.inferWorkflow(inputOf(usual()));
  check("calls: the id that was asked for may be reported, whatever it looks like", local.takeCalls()[0].modelReported === "/srv/x.gguf");
  const told: string[] = [];
  const overheard = planner({ call: async (_m, q) => (q.task === "mapFields" ? mapping() : { ok: true, result: reading({ requirements: [true, true, true].map((judgment, i) => reqOf(`z${i}`, "x", { judgment })) }) }), decider: deciderOf({ assessJudgment: async (q) => (told.push(...q.requirements.map((x) => `${x.id} ${x.judgment}`)), []) }) });
  await overheard.inferWorkflow(inputOf(await overheard.parseObjective({ objectiveText: TEXT, appName: "App" })));
  check("request: the decision model does not see the models' flags either", same(told, ["r1 false", "r2 false", "r3 true"]) && same(overheard.takeEnsemble().judgment, ["r1", "r2", "r3"]), told.join());

  // The decision model that answers in part; both kinds of members waiting.
  const decided = async (over: Partial<Decider>) => (await mapped(usual(), {}, { models: [], decider: deciderOf(over) })).report.members.at(-1)?.jobs.mapFields;
  const all: JudgmentAssessment[] = ["r1", "r2", "r3"].map((id) => ({ id, judgment: 0.1 }));
  check("honesty-9: a question without an answer is named", same(await decided({ lastError: "down", assessJudgment: async () => all }), { status: "answered", reason: "some questions got no answer", latencyMs: 0 }) && same(await decided({ chooseMapping: async () => choice(null, 0.9), assessJudgment: async () => null }), { status: "answered", reason: "some questions got no answer", latencyMs: 0 }));
  check("honesty-9: with every answer there is no reason, with none it failed", same(await decided({ chooseMapping: async () => choice(null, 0.9), assessJudgment: async () => all }), { status: "answered", latencyMs: 0 }) && same(await decided({}), { status: "failed", reason: "call failed", latencyMs: 0 }));
  let [model, decision]: (() => void)[] = [() => {}, () => {}];
  const waiting = planner({ call: () => new Promise((done) => (model = () => done(mapping()))), decider: deciderOf({ chooseMapping: () => new Promise((done) => (decision = () => done(choice(null, 1)))) }) });
  const job = waiting.inferWorkflow(inputOf(usual()));
  await time.settle();
  await time.advance(30);
  model();
  await time.settle();
  await time.advance(20);
  decision();
  await job;
  check("budget: models and the decision model wait side by side, and the longer wait counts", waiting.takeEnsemble().budget.waitedMs === 50);
}

const LEVEL = { guide: 0, assist: 1, act: 2 };
/** A repeatable source of numbers in [0, 1). */
function numbers(seed: number) {
  return () => {
    seed = (Math.imul(seed ^ (seed >>> 15), 2246822507) + 0x9e3779b9) | 0;
    return ((seed ^ (seed >>> 13)) >>> 0) / 4294967296;
  };
}

/** The five applications as discovery recorded them: what the ensemble makes of them, and that no reply breaks its promises. */
async function applications() {
  for (const id of DISCOVERED_TARGETS) {
    const { objective, appName, startUrl, states } = loadDiscovered(id);
    const plan = (p: EnsemblePlanner | HeuristicPlanner, parsed: ParsedObjective) => p.inferWorkflow({ parsed, states, graph: createGraph("g"), startUrl });
    const alone = planner({ models: [] });
    const parsed = await alone.parseObjective({ objectiveText: objective, appName });
    const rules = await plan(new HeuristicPlanner(), parsed);
    const wf = await plan(alone, parsed);
    const { items, disputes } = alone.takeEnsemble();
    const maps = items.filter((x) => x.kind === "mapping");
    const differs = maps.filter((x) => fieldOf(wf, x.subject) !== fieldOf(rules, x.subject));
    console.log(`MEASURED ${id}: ${maps.length} mapping items (${maps.map((x) => `${x.subject} ${x.outcome}${x.note ? ` [${x.note}]` : ""}`).join(", ")}); ${disputes.length} dispute(s) without models${disputes.map((d) => ` ${d.requirementId}: ${d.options.map((o) => `${o.label} (${o.members.join(", ")})`).join(" or ")}`).join(";")}; ${differs.length} difference(s) to the rules' plan`);
    check(`${id}: without models the parse is the rules' own`, same(parsed, await new HeuristicPlanner().parseObjective({ objectiveText: objective, appName })));
    check(`${id}: and the plan differs only where an item applied a position`, differs.every((x) => x.applied !== undefined) && (differs.length > 0 || same(wf.steps, rules.steps)));

    // Promises under replies made up from the application's own names, some of them impossible.
    const fields = states.flatMap((s) => s.page.fields.map((f) => ({ s: s.id, k: f.key })));
    const broken: string[] = [];
    for (let seed = 1; seed <= 12; seed++) {
      const random = numbers(seed * 7919);
      const pick = <T>(list: T[]) => list[Math.floor(random() * list.length)];
      // Every other round the models favour one form, so that forms compete.
      const route = pick(states.filter((s) => s.page.fields.length)).route;
      const pool = seed % 2 ? fields : fields.filter((f) => states.find((s) => s.id === f.s)?.route === route);
      const reply = (): MemberReply => mapping([...parsed.requirements, { id: "r99" }].filter(() => random() < 0.8).map((r) => { const f = pick(pool); return map(r.id, random() < 0.1 ? "gone" : f.s, f.k, random()); }), states.filter(() => random() < 0.5).map((s) => mode(s.id, pick(["guide", "assist", "act"]))));
      const replies = { [idA]: reply(), [idB]: reply(), [idC]: reply() };
      const input = { ...parsed, requirements: parsed.requirements.map((r) => ({ ...r, judgment: random() < 0.3 })) };
      const own = await plan(new HeuristicPlanner(), input);
      const p = planner({ models: [A, B, C], call: answering(replies) });
      const got = await plan(p, input);
      const report = p.takeEnsemble();
      const item = (r: string) => report.items.find((x) => x.id === `mapping:${r}`);
      const [c1, c2] = [own, got].map((w) => w.steps.find((s) => s.commit));
      const fault = (name: string, bad: boolean) => bad && broken.push(`${seed}: ${name}`);
      fault("a step rose", got.steps.some((s, i) => !s.commit && (LEVEL[s.mode] > LEVEL[own.steps[i]?.mode] || (own.steps[i]?.judgment && !s.judgment))));
      fault("the commit step changed", own.steps.at(-1)?.route !== got.steps.at(-1)?.route || !same([c1?.requirementIds, c1?.actions], [c2?.requirementIds, c2?.actions]) || c1?.mode !== c2?.mode || c1?.modeRationale !== c2?.modeRationale || c1?.judgment !== c2?.judgment);
      fault("a judgment requirement moved", input.requirements.some((r) => r.judgment && fieldOf(own, r.id) !== undefined && fieldOf(own, r.id) !== fieldOf(got, r.id)));
      fault("something was chosen in a dispute", report.disputes.some((d) => fieldOf(own, d.requirementId) !== fieldOf(got, d.requirementId)));
      fault("a difference without an item", input.requirements.some((r) => fieldOf(own, r.id) !== fieldOf(got, r.id) && !item(r.id)?.applied?.endsWith(`::${fieldOf(got, r.id)}`)));
      fault("a mode without an item", got.steps.some((s, i) => /language model/.test(s.modeRationale) && report.items.find((x) => x.id === `mode:${s.id}`)?.applied !== s.mode && s.mode !== own.steps[i].mode));
      fault("an item says what is not so", report.items.some((x) => x.kind === "mapping" && x.applied !== undefined && !x.applied.endsWith(`::${fieldOf(got, x.subject)}`)));
    }
    check(`${id}: no made-up reply raises a step, moves a judgment, touches the commit or decides a dispute`, broken.length === 0, broken.join("; "));
  }
}

(async () => {
  for (const part of [positions, members, budget, guests, objectives, mappings, decisionModel, rulings, modes, reports, reviewed, reviewedReadings, applications]) await part();
  check("nothing was rejected behind the checks' back", unhandled.length === 0, String(unhandled[0]));
  globalThis.setTimeout = realSetTimeout;
  console.log(failed ? `\n${failed} of ${count} check(s) failed` : `\nAll checks passed (${count})`);
  process.exit(failed ? 1 : 0);
})();
