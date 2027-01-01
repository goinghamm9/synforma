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
import { leanFor } from "../lib/synforma/ensemble/lean";
import { MappingReader } from "../lib/synforma/ensemble/replies";
import { Positions } from "../lib/synforma/ensemble/positions";
import { createGraph, nodeId, upsertNode } from "../lib/synforma/graph/work-graph";
import { similarity } from "../lib/synforma/interaction/text";
import { plannerLabel } from "../lib/synforma/planner";
import { REMOTE_DEADLINE_MS } from "../lib/synforma/planner/deadlines";
import { HeuristicPlanner } from "../lib/synforma/planner/heuristic";
import type { ModelStatus, PlannerRequest } from "../lib/synforma/planner/protocol";
import { RemotePlanner } from "../lib/synforma/planner/remote";
import type { Planner, PlannerWait } from "../lib/synforma/planner/types";
import type { InterventionTechnique, PageModel, ParsedObjective, PlannerCallRecord, Requirement, SemanticElement, Workflow } from "../lib/synforma/types";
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
// A job that never returns leaves nothing to wait for, and the process would end as if all were well.
process.on("beforeExit", () => {
  console.log("FAIL the checks did not come to their end: something never returned");
  process.exit(1);
});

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
  rulesGraph: ReturnType<typeof createGraph>;
}
/** Runs the mapping job with members that answer at once. */
async function mapped(parsed: ParsedObjective, replies: Record<string, unknown>, options: Partial<EnsembleOptions> = {}, states = appStates()): Promise<Mapped> {
  const p = planner({ models: [A, B, C].filter((m) => (m.model ? `model:${m.provider}/${m.model}` : `model:${m.provider}`) in replies), call: answering(replies), ...options });
  const input = inputOf(parsed, states);
  const wf = await p.inferWorkflow(input);
  const report = p.takeEnsemble();
  const alone = inputOf(parsed, states);
  return { p, wf, rules: await new HeuristicPlanner().inferWorkflow(alone), rulesGraph: alone.graph, report, item: (id) => report.items.find((x) => x.id === id), graph: input.graph };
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
  const spent = await both({ models: [A], budget: { maxTokens: 90 } }, usage(60, 30));
  check("budget: at maxTokens the next job starts no model call", spent.asked.length === 1 && same(spent.job(idA, "mapFields"), { status: "dropped", reason: "budget: tokens" }) && spent.used.tokens === 90);
  check("budget: one token below it does", (await both({ models: [A], budget: { maxTokens: 90 } }, usage(60, 29))).asked.length === 2);
  // A model is held to its own share, whatever it says about itself, and no other pays for it.
  const greedy = await both({ budget: { maxTokens: 300 } }, (_job, id) => ({ ...mapping(), meta: { usage: { inputTokens: id === idA ? 1e9 : 50, outputTokens: id === idA ? 1e9 : 20 } } }));
  check("budget: one that used up its share is dropped alone", same(greedy.job(idA, "mapFields"), { status: "dropped", reason: "budget: tokens" }) && greedy.job(idB, "mapFields")?.status === "answered" && greedy.job(idC, "mapFields")?.status === "answered", greedy.asked.join());
  check("budget: a count is cut to what the request and the answer can hold", greedy.job(idA, "parseObjective")!.tokens! < 2_000 && greedy.job(idB, "parseObjective")?.tokens === 70, JSON.stringify(greedy.job(idA, "parseObjective")));
  const reasons = async (limit: Partial<EnsembleOptions["budget"]>) => {
    const m = await both({ budget: limit }, usage(60, 30));
    return [idA, idB, idC].map((id) => m.job(id, "mapFields")?.reason);
  };
  check("budget: of several limits the reason is the first of members, calls, tokens, time", same(await reasons({ maxMembers: 2, maxCalls: 3, maxTokens: 90 }), ["budget: tokens", "budget: calls", "budget: members"]) && same(await reasons({ maxCalls: 4, maxTokens: 90 }), ["budget: tokens", "budget: calls", "budget: calls"]) && same(await reasons({ maxCalls: 9, maxTokens: 0, maxWallClockMs: 0 }), ["budget: tokens", "budget: tokens", "budget: tokens"]));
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
    await Promise.race([waiting, time.settle()]);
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
  const own3 = base.requirements.map((r) => r.text);
  const placed = await read(TEXT, { [idA]: { requirements: theirs([true, false, false], own3) }, [idB]: { requirements: theirs([true, false, true], own3) } });
  check("objective: the rules' list stays, and the flags of a model's are added", same(placed.parsed.requirements, base.requirements.map((r, i) => ({ ...r, judgment: i !== 1 }))), JSON.stringify(placed.parsed.requirements));
  const unlike = await read(TEXT, { [idA]: { requirements: theirs([true, true, true]) } });
  const unlikeOne = await read(TEXT, { [idA]: { requirements: theirs([false, false, false]) } });
  check("objective: a list of the same length with other words says nothing of the rules'", same(unlikeOne.parsed.requirements, base.requirements));
  check("0.6: but one whose flagged lines match none may mean any of them", unlike.parsed.requirements.every((r) => r.judgment) && ["r1", "r2", "r3"].every((id) => same(unlike.item(`judgment:${id}`)?.answers.at(-1), { member: idA, answer: "judgment", counted: true }) && unlike.item(`judgment:${id}`)?.note === "one of 3 lines this member called a judgment matched no requirement; it may be this one") && unlike.item("requirement:unlisted")?.answers[0].answer === "3 more, 3 of them called a judgment");
  check("objective: who flagged is in the item, and nobody says no", same(placed.item("judgment:r1")?.answers, [{ member: idA, answer: "judgment", counted: true }, { member: idB, answer: "judgment", counted: true }]) && placed.item("judgment:r1")?.outcome === "agreed" && same(placed.item("judgment:r3")?.answers.map((a) => a.member), ["rules", idB]) && placed.item("judgment:r2")?.outcome === "silent");
  const byText = await read(TEXT, { [idA]: { requirements: theirs([true, true], ["A warehouse chosen", "Something else entirely"]) } });
  check("objective: a list of another length is aligned by text, and the flag that is left over is the others'", same(byText.parsed.requirements.map((r) => r.judgment), [true, true, true]) && byText.item("judgment:r2")?.note === undefined && byText.item("judgment:r1")?.note === "one of 2 lines this member called a judgment matched no requirement; it may be this one");
  const doubt = await read(TEXT, { [idA]: { requirements: theirs([true, false, false], ["one", own3[0], own3[2]]) }, [idB]: { requirements: theirs([true, true], ["one", "two"]) } });
  check("0.6: only those that this member's list matched no line to, each member named with its own count", same(doubt.parsed.requirements.map((r) => r.judgment), [true, true, true]) && doubt.item("judgment:r1")?.note === "one of 2 lines this member called a judgment matched no requirement; it may be this one" && doubt.item("judgment:r2")?.note === `${idA}: one of 1 lines this member called a judgment matched no requirement; it may be this one; ${idB}: one of 2 lines this member called a judgment matched no requirement; it may be this one`, JSON.stringify(doubt.items));
  const placedAll = await read(TEXT, { [idA]: { requirements: theirs([true, false, false, false], ["one", ...own3]) } });
  check("0.6: one whose list matches every requirement adds nothing with a line too many", same(placedAll.parsed.requirements, base.requirements));
  const repeated = await read(TEXT, { [idA]: { requirements: theirs([false, false, false, true], [...own3, own3[0]]) } });
  check("0.6: a flag on a line that is there twice is the requirement's, whichever of the two has it", same(repeated.parsed.requirements.map((r) => r.judgment), [true, false, true]));
  const handed = planner({ call: async (_m, q) => (q.task === "mapFields" ? ((asked06 = JSON.stringify(q)), mapping()) : { ok: true, result: reading({ requirements: theirs([true], ["one"]) }) }) });
  let asked06 = "";
  const marked = await handed.parseObjective({ objectiveText: TEXT, appName: "App" });
  await handed.inferWorkflow(inputOf(marked));
  check("0.6: the flags reach the report and the plan, and no member of the next job is told", same(handed.takeEnsemble().judgment, ["r1", "r2", "r3"]) && same((JSON.parse(asked06) as { parsed: ParsedObjective }).parsed.requirements.map((r) => r.judgment), [false, false, true]), asked06);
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
  check("dispute: it is reported with words and members", same(split.report.disputes, [{ itemId: "mapping:r3", kind: "mapping", requirementId: "r3", options: [{ answer: at("f:carrier"), label: "Carrier on Delivery", members: [idA], elsewhere: false }, { answer: at("f:notes"), label: "Notes on Delivery", members: [idB, idC], elsewhere: false }] }]), JSON.stringify(split.report.disputes));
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
  // It is about the person, so it holds whatever is on offer: other options, no question at all, nobody who answers.
  const taken = (itemId: string, over: Partial<Ruling> = {}) => ruling({ itemId, answer: null, among: ["gone"], ...over });
  const others = await mapped(usual(), onR2, { rulings: [taken("mapping:r2")] });
  const unasked = await mapped(usual(), {}, { rulings: [taken("mapping:r1")] });
  const unplaced = await mapped(usual(), {}, { rulings: [taken("mapping:r3")] });
  check("rules-3: what a person took on is theirs also when the options changed", others.item("mapping:r2")?.outcome === "ruled" && same(others.report.judgment, ["r2"]) && others.report.disputes.length === 0 && same([others.report.rulingsApplied, others.report.rulingsIgnored], [["mapping:r2"], []]), JSON.stringify(others.report));
  check("rules-3: and when nobody asks that question any more", unasked.item("mapping:r1")?.outcome === "ruled" && same(unasked.report.judgment, ["r1"]) && stepOn(unasked.wf, "o1")?.mode === "guide" && same(unasked.report.rulingsApplied, ["mapping:r1"]), JSON.stringify(unasked.report.items));
  check("rules-3: or nobody answers it", unplaced.item("mapping:r3")?.outcome === "ruled" && same(unplaced.report.judgment, ["r3"]), JSON.stringify(unplaced.report.items));
  const keep = await mapped(usual(), onR2, { rulings: [ruling({ itemId: "mapping:r2", answer: at("f:warehouse"), among: [notes, at("f:warehouse")] })] });
  check("ruling: for the rules' own place it changes no step, and the kind says a person ruled", same(keep.wf.steps, keep.rules.steps) && keep.item("mapping:r2")?.outcome === "ruled" && keep.p.kindFor("mapFields") === "ensemble");

  const judged = parsedOf(reqOf("r1", "Item code", { judgment: true }), reqOf("r2", "Warehouse"));
  const toNotes = { [idA]: mapping([map("r1", "o2", "f:notes")]) };
  const moved = await mapped(judged, toNotes, { rulings: [ruling({ itemId: "mapping:r1", among: [at("f:item"), notes] })] });
  check("ruling: it moves a judgment requirement to another screen, and both screens stay with the person", fieldOf(moved.wf, "r1") === "f:notes" && moved.item("mapping:r1")?.outcome === "ruled" && stepOn(moved.wf, "o2")?.mode === "guide" && stepOn(moved.wf, "o1")?.judgment === true && stepOn(moved.wf, "o1")?.mode === "guide", JSON.stringify(moved.item("mapping:r1")));
  check("ruling: without it the requirement stays", fieldOf((await mapped(judged, toNotes)).wf, "r1") === "f:item");

  const shelf = at("f:shelf", RETURN);
  const away = await mapped(usual(), { [idA]: mapping([map("r1", "r1", "f:shelf")]) }, { rulings: [ruling({ itemId: "mapping:r1", answer: shelf, among: [at("f:item"), shelf] })] });
  check("ruling: one the plan cannot follow settles nothing", away.item("mapping:r1")?.outcome === "disputed" && away.item("mapping:r1")?.note === "ruled, but it would change where the plan ends" && away.item("mapping:r1")?.applied === undefined && same(away.wf.steps, away.rules.steps) && same([away.report.rulingsApplied, away.report.rulingsIgnored, away.report.rulingsUnmet], [[], [], ["mapping:r1"]]) && same(away.report.disputes.map((d) => d.options.map((o) => o.elsewhere)), [[false, true]]));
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
  check("honesty-6: each question says which way the requirement would go", same([onto, onto, off, within].map((m, i) => m.report.disputes.find((d) => d.itemId === ["mapping:r1", "mapping:r3", "mapping:r1", "mapping:r1"][i])?.commitStep), ["onto", "onto", "off", "within"]), JSON.stringify(off.report.disputes));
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
  const wants = (requirementId: string, key: string) => ({ requirementId, position: at(key), by: "members" as const });
  const shoved = await follow([wants("r2", "f:notes")], two(true), invented("f:item", "f:carrier"), new Positions(appStates()), async () => invented("f:warehouse", "f:notes"));
  check("judgment stays: a hint that moves a judgment requirement off its screen is given up", shoved.givenUp.get("r2") === "given up: it would move a judgment requirement" && shoved.hints.size === 0);
  const pushed = await follow([wants("r1", "f:quantity"), wants("r2", "f:notes")], two(false), invented("f:item", "f:carrier"), new Positions(appStates()), async (hints) => (hints.size === 1 ? invented("f:quantity", "f:carrier") : invented("f:item", "f:notes")));
  check("placed: a hint that pushes out what was kept before it is given up", pushed.givenUp.get("r2") === "the plan could not place it there" && same([...pushed.hints], [["r1", at("f:quantity")]]));

  // One requirement a field.
  const held = await mapped(usual(), { [idA]: mapping([map("r3", "o2", "f:warehouse", 0.5)]) });
  check("rules-8: a hint does not fill a field that holds another requirement", quiet(held, "r3", HOLDS));
  const heldRuling = await mapped(usual(), { [idA]: mapping([map("r3", "o2", "f:warehouse")]), [idB]: mapping([map("r3", "o2", "f:notes")]) }, { rulings: [byHand("mapping:r3", at("f:warehouse"), at("f:warehouse"), at("f:notes"))] });
  check("rules-8: nor does a ruling, and its dispute stays open", heldRuling.item("mapping:r3")?.outcome === "disputed" && note(heldRuling, "r3") === "ruled, but the field already holds another requirement" && heldRuling.report.disputes.length === 1 && same(heldRuling.report.rulingsUnmet, ["mapping:r3"]) && heldRuling.p.kindFor("mapFields") === "ensemble");
  const both = parsedOf(reqOf("r1", "Item code"), reqOf("r2", "kkk jjj"), reqOf("r3", "zzz qqq"));
  const clash = { [idA]: mapping([map("r2", "o2", "f:notes"), map("r3", "o2", "f:notes")]), [idB]: mapping([map("r3", "o2", "f:carrier")]) };
  const first = await mapped(both, clash, { rulings: [byHand("mapping:r3", at("f:notes"), at("f:notes"), at("f:carrier"))] });
  check("rules-4: a ruling comes before the hint of an earlier requirement", fieldOf(first.wf, "r3") === "f:notes" && fieldOf(first.wf, "r2") === undefined && note(first, "r2") === "given up: a person ruled on this" && same(first.report.rulingsApplied, ["mapping:r3"]));

  // Each hint below costs its form a little against the other one: that one has a field of the same name, where the
  // requirement meant nothing before, and here it had a weak place of its own already.
  const rivals = [
    stateOf("o", ORDER, "Order", [el("item", "Item size zzz", "textbox"), el("dock", "Dock number", "textbox"), el("seal", "Seal colour", "textbox"), el("carrier", "Carrier", "textbox"), el("notes", "Notes", "textbox")], [el("b:next", "Next", "button")]),
    stateOf("z", ORDER, "Finish", [], [el("b:create", "Create order", "button", { commit: true })], "o"),
    stateOf("x", RETURN, "Return", [el("number", "Item code number size", "textbox"), el("carrier", "Carrier", "textbox"), el("notes", "Notes", "textbox")], [el("b:return", "Submit return", "button", { commit: true })]),
  ];
  const three = parsedOf(reqOf("r1", "Item code number size"), reqOf("r2", "dock vvv"), reqOf("r3", "seal vvv"));
  const pulls = (...ids: string[]) => ({ [idA]: mapping(ids.map((id) => map(id, "o", id === "r2" ? "carrier" : "notes"))) });
  const [just2, just3, together] = [await mapped(three, pulls("r2"), {}, rivals), await mapped(three, pulls("r3"), {}, rivals), await mapped(three, pulls("r2", "r3"), {}, rivals)];
  check("two hints that only together move the plan's end: the first stays", fieldOf(just2.wf, "r2") === "carrier" && fieldOf(just3.wf, "r3") === "notes" && fieldOf(together.wf, "r2") === "carrier" && fieldOf(together.wf, "r3") === "seal" && together.wf.steps.at(-1)?.route === ORDER && note(together, "r3") === "the plan could not place it there", JSON.stringify(together.report.items));
  const overruled = await mapped(three, { [idA]: mapping([map("r2", "o", "carrier"), map("r3", "o", "notes")]), [idB]: mapping([map("r3", "x", "notes")]) }, { rulings: [byHand("mapping:r3", at("notes"), at("notes"), at("notes", RETURN))] }, rivals);
  check("rules-4: a ruling and a hint that cannot both hold: the ruling stays", fieldOf(overruled.wf, "r3") === "notes" && fieldOf(overruled.wf, "r2") === "dock" && same(overruled.report.rulingsApplied, ["mapping:r3"]), JSON.stringify(overruled.report.items));

  // Values.
  const freed = parsedOf(weak("r1", "tone"), reqOf("r2", "Manager approval (Blue)", { judgment: true, expectation: { fieldHint: "Manager approval" } }), reqOf("r3", "Main warehouse"));
  const value = await mapped(freed, { [idA]: mapping([map("r1", "o1", "f:quantity")]) }, {}, renamed());
  check("safety-6: a hint does not free a choice for a value the rules did not enter", fieldOf(value.rules, "r1") === "f:color" && quiet(value, "r1", `${VALUE}: Paint tone on Goods would be asked for requirement 2`), JSON.stringify(value.report.items));
  const valued = await mapped(freed, { [idA]: mapping([map("r1", "o1", "f:quantity")]), [idB]: mapping([map("r1", "o2", "f:notes")]) }, { rulings: [byHand("mapping:r1", at("f:quantity"), at("f:quantity"), at("f:notes"))] }, renamed());
  check("safety-6: nor does a ruling", note(valued, "r1") === "ruled, but it would add a value the rules did not enter: Paint tone on Goods would be asked for requirement 2" && same(valued.wf.steps, valued.rules.steps));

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

  // The same field names under two headings: both options have words of their own, and a ruling for either is followed.
  const cities = appStates();
  cities[2].page.fields.push(el("cb", "City", "textbox", { region: "Billing" }), el("cs", "City", "textbox", { region: "Shipping" }));
  const towns = { [idA]: mapping([map("r3", "o2", "cb")]), [idB]: mapping([map("r3", "o2", "cs")]) };
  const town = await mapped(usual(), towns, {}, cities);
  check("rules-6, honesty-4: two options never have the same words", same(town.report.disputes[0]?.options.map((o) => o.label), ["City (Billing) on Delivery", "City (Shipping) on Delivery"]));
  const shipping = await mapped(usual(), towns, { rulings: [byHand("mapping:r3", at("cs"), at("cb"), at("cs"))] }, cities);
  check("0.4: a ruling for one of two fields of the same name is followed, in that very field", same([shipping.report.rulingsApplied, shipping.report.rulingsIgnored, shipping.report.rulingsUnmet], [["mapping:r3"], [], []]) && shipping.report.disputes.length === 0 && fieldOf(shipping.wf, "r3") === "cs" && shipping.item("mapping:r3")?.applied === at("cs"), JSON.stringify(shipping.report.items));
  const billing = await mapped(usual(), towns, { rulings: [byHand("mapping:r3", at("cb"), at("cb"), at("cs"))] }, cities);
  check("0.4: and one for the other in the other", fieldOf(billing.wf, "r3") === "cb");
  const hintedCity = await mapped(usual(), { [idA]: towns[idB] }, {}, cities);
  check("0.4: a hint names its field exactly too", fieldOf(hintedCity.wf, "r3") === "cs" && hintedCity.item("mapping:r3")?.applied === at("cs"), JSON.stringify(hintedCity.report.items));
  const abroad = await mapped(usual(), { [idA]: mapping([map("r3", "r1", "f:shelf")]), [idB]: mapping([map("r3", "o2", "cs")]) }, { rulings: [byHand("mapping:r3", at("f:shelf", RETURN), at("f:shelf", RETURN), at("cs"))] }, cities);
  check("honesty-3: a ruling the plan cannot follow is unmet, its dispute is open and nothing is applied", same([abroad.report.rulingsApplied, abroad.report.rulingsIgnored, abroad.report.rulingsUnmet], [[], [], ["mapping:r3"]]) && abroad.report.disputes.length === 1 && fieldOf(abroad.wf, "r3") === undefined && note(abroad, "r3") === "ruled, but the plan could not place it there", JSON.stringify(abroad.report.items));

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
  check("honesty-5: a step that a hint made more careful was not lowered by a flag", stepOn(filled.rules, "o2")?.mode === "act" && filledMode?.applied === "assist" && filledMode.outcome === "cautious" && filledMode.note === "the rules give this mode now that a requirement is filled here", JSON.stringify(filledMode));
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
  const overheard = planner({ call: async (_m, q) => (q.task === "mapFields" ? mapping() : { ok: true, result: reading({ requirements: ["An item code", "A warehouse chosen", "A manager approval recorded"].map((t, i) => reqOf(`z${i}`, t, { judgment: true })) }) }), decider: deciderOf({ assessJudgment: async (q) => (told.push(...q.requirements.map((x) => `${x.id} ${x.judgment}`)), []) }) });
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

/** What the second review round demonstrated (docs/review/ensemble-core-round-2.md), under the reviewers' ids: the mapping job. */
async function reviewedAgain() {
  const HOLDS = "given up: the field already holds another requirement";
  const BRINGS = "given up: the date field beside it already holds another requirement";
  const note = (m: Mapped, id: string) => m.item(`mapping:${id}`)?.note;
  const byHand = (itemId: string, answer: string | null, ...among: string[]): Ruling => ({ itemId, answer, among, by: "Ada", at: 1 });
  /** What a plan enters in a field, in order. */
  const entered = (wf: Workflow, key: string) => wf.steps.flatMap((s) => s.actions).filter((a) => a.target === key).map((a) => a.value);
  const quiet = (m: Mapped, id: string, why: string) => note(m, id) === why && m.item(`mapping:${id}`)?.applied === undefined && same(m.wf.steps, m.rules.steps);

  // One requirement a field, with the date that a requirement with a day limit brings along.
  const crm = loadDiscovered("crm");
  const form = crm.states.find((s) => s.page.fields.some((f) => f.key === "textbox:next-step"))!;
  const inCrm = async (objective: string, mappings: [string, string, number?][], options: Partial<EnsembleOptions> = {}) => {
    const parsed = await new HeuristicPlanner().parseObjective({ objectiveText: objective, appName: crm.appName });
    return mapped(parsed, { [idA]: mapping(mappings.map(([id, key, sure]) => map(id, form.id, key, sure))) }, options, loadDiscovered("crm").states);
  };
  const [STEP, DATE] = ["textbox:next-step", "textbox:next-step-date"];
  const called = await inCrm("Create an opportunity from a lead.\n1. The next step date confirmed with the buyer\n2. An agreed callback within 14 days", [["r2", STEP, 0.5]]);
  check("safety-r2-1: a hint does not put its date into the field of a judgment requirement", same(entered(called.rules, DATE), ["{{req:r1}}"]) && called.report.judgment.includes("r1") && quiet(called, "r2", BRINGS), JSON.stringify(called.report.items));
  const arranged = await inCrm("Create an opportunity.\n1. Budget status (confirmed or estimated)\n2. Next step date approved by the manager\n3. Reference arranged within 14 days", [["r3", STEP]]);
  check("honesty-1: nor into that of any other", same(entered(arranged.wf, DATE), ["{{req:r2}}"]) && quiet(arranged, "r3", BRINGS));
  const dated = (...ruling: Ruling[]) => inCrm(crm.objective, [["r1", DATE]], { rulings: ruling });
  const open = await dated();
  check("the recorded objective: one requirement fills the step and its date", entered(open.rules, DATE).length === 1 && /^\{\{req:r\d:date\}\}$/.test(entered(open.rules, DATE)[0] ?? "") && open.item("mapping:r1")?.outcome === "disputed");
  const offer = open.report.disputes.find((d) => d.requirementId === "r1")!.options.map((o) => o.answer);
  const late = await dated(byHand("mapping:r1", offer.find((p) => p.endsWith(DATE))!, ...offer));
  check("rules-10: a ruling for a field that takes another requirement's date is unmet", note(late, "r1") === `ruled, but ${HOLDS.replace("given up: ", "")}` && same(late.report.rulingsUnmet, ["mapping:r1"]) && same(late.wf.steps, late.rules.steps), JSON.stringify(late.item("mapping:r1")));
  const callback = (id: string) => reqOf(id, "zzz qqq", { expectation: { fieldHint: "zzz qqq", withinDays: 14 } });
  const visits = (commit = false) => [stateOf("v", ORDER, "Visits", [el("supplier", "Supplier", "textbox"), el("visit", "Site visit", "textbox"), el("date", "Site visit date", "textbox")], [commit ? el("b:create", "Create order", "button", { commit: true }) : el("b:next", "Next", "button")])];
  for (const [how, list] of [["before", [callback("r1"), reqOf("r2", "Site visit date", { judgment: true })]], ["after", [reqOf("r1", "Site visit date", { judgment: true }), callback("r2")]]] as const) {
    const id = how === "before" ? "r1" : "r2";
    check(`rules-10: also when the requirement stands ${how} the one that has the field`, quiet(await mapped(parsedOf(...list), { [idA]: mapping([map(id, "v", "visit", 0.5)]) }, {}, visits()), id, BRINGS));
  }
  const ruledDate = await mapped(parsedOf(reqOf("r1", "Site visit date"), callback("r2")), { [idA]: mapping([map("r2", "v", "visit")]), [idB]: mapping([map("r2", "v", "supplier")]) }, { rulings: [byHand("mapping:r2", at("visit"), at("visit"), at("supplier"))] }, visits(true));
  check("honesty-1: nor does a ruling fill a field of the commit step twice", same(ruledDate.report.rulingsUnmet, ["mapping:r2"]) && same(ruledDate.wf.steps, ruledDate.rules.steps));
  const free = await mapped(parsedOf(reqOf("r1", "Supplier"), callback("r2")), { [idA]: mapping([map("r2", "v", "visit")]) }, {}, visits());
  check("honesty-1: a date that goes into a free field is named in the item", fieldOf(free.wf, "r2") === "visit" && same(entered(free.wf, "date"), ["{{req:r2:date}}"]) && note(free, "r2") === "its date goes into Site visit date on Visits", JSON.stringify(free.item("mapping:r2")));
  const pairOfRules = await mapped(parsedOf(reqOf("r1", "Site visit", { expectation: { fieldHint: "Site visit", withinDays: 14 } }), reqOf("r2", "Site visit date"), reqOf("r3", "zzz")), { [idA]: mapping([map("r3", "v", "supplier")]) }, {}, visits());
  check("rules-10: two requirements that the rules themselves put into one field stop no hint for another", entered(pairOfRules.rules, "date").length === 2 && fieldOf(pairOfRules.wf, "r3") === "supplier" && note(pairOfRules, "r3") === undefined, JSON.stringify(pairOfRules.report.items));

  // An option that the rules entered for another requirement.
  const paint = el("color", "Paint", "combobox", { options: ["Crimson", "Cobalt"] });
  const shades = (commit: boolean) => [
    stateOf("o", ORDER, "Goods", [el("item", "Item code", "textbox"), ...(commit ? [] : [paint])], [el("b:next", "Next", "button")]),
    stateOf("w", ORDER, "Stock", [el("warehouse", "Warehouse", "textbox"), ...(commit ? [paint] : [])], [commit ? el("b:create", "Create order", "button", { commit: true }) : el("b:next", "Next", "button")], "o"),
  ];
  const crimson = parsedOf(reqOf("r1", "Item code"), reqOf("r2", "Warehouse holding Crimson stock", { expectation: { fieldHint: "Warehouse" } }), reqOf("r3", "zzz qqq"));
  const taken = await mapped(crimson, { [idA]: mapping([map("r3", "o", "color", 0.5)]) }, {}, shades(false));
  check("honesty-2: a hint does not replace an option entered for another requirement", same(entered(taken.rules, "color"), ["Crimson"]) && quiet(taken, "r3", HOLDS), JSON.stringify(taken.report.items));
  const takenByHand = await mapped(crimson, { [idA]: mapping([map("r3", "w", "color")]), [idB]: mapping([map("r3", "o", "item")]) }, { rulings: [byHand("mapping:r3", at("color"), at("color"), at("item"))] }, shades(true));
  check("honesty-2: nor does a ruling", same(entered(takenByHand.wf, "color"), ["Crimson"]) && same(takenByHand.report.rulingsUnmet, ["mapping:r3"]));
  const itsOwn = await mapped(parsedOf(reqOf("r1", "Item code"), reqOf("r2", "zzz Crimson qqq")), { [idA]: mapping([map("r2", "o", "color")]) }, {}, shades(false));
  check("honesty-2: the requirement the option was entered for may take the field itself", same(entered(itsOwn.rules, "color"), ["Crimson"]) && fieldOf(itsOwn.wf, "r2") === "color", JSON.stringify(itsOwn.report.items));
  // The rules enter "Crimson" in one field; the same option in a second one is a new value.
  const twoPaints = shades(false);
  twoPaints[1].page.fields.push(el("lid", "Lid tone", "combobox", { options: ["Crimson", "Cobalt"] }));
  twoPaints[0].page.fields.push(el("spare", "Spare", "textbox"));
  const lid = await mapped(parsedOf(reqOf("r1", "Item code"), reqOf("r2", "lid zzz qqq ppp nnn"), reqOf("r3", "Warehouse holding Crimson stock", { expectation: { fieldHint: "Warehouse" } })), { [idA]: mapping([map("r2", "o", "spare")]) }, {}, twoPaints);
  check("no new values: an option the rules enter in one field is a new value in another", same([entered(lid.rules, "color"), entered(lid.rules, "lid")], [["Crimson"], ["{{req:r2}}"]]) && quiet(lid, "r2", "given up: it would add a value the rules did not enter: Lid tone on Stock would be set to Crimson"), JSON.stringify(lid.report.items));

  // Labels.
  const goods = (route: string, ...regions: (string | undefined)[]) => stateOf(route, route, "Goods", regions.map((region, i) => el(`c${i}`, "City", "textbox", { region })), []);
  const words = (...states: DiscoveredState[]) => states.flatMap((s) => s.page.fields.map((f) => positionLabel(positionOf(s, f), states)));
  check("rules-11: a region stays in the words when a third field shares it", same(words(goods("/x", "Billing", "Shipping", "Shipping")), ["City (Billing) on Goods", "City (Shipping) on Goods", "City (Shipping) on Goods (2)"]), words(goods("/x", "Billing", "Shipping", "Shipping")).join());
  check("rules-11: and so do region and route", same(words(goods("/x", "Billing", "Shipping", "Shipping"), goods("/y", "Shipping")), ["City (Billing) on Goods (/x)", "City (Shipping) on Goods (/x)", "City (Shipping) on Goods (/x) (2)", "City (Shipping) on Goods (/y)"]));

  // An empty plan of reference.
  const ENDS = "given up: it would change where the plan ends";
  const nowhere = [stateOf("x", ORDER, "Order", [el("a", "Supplier", "textbox"), el("b", "Notes", "textbox")], [el("b:create", "Create", "button", { commit: true })]), stateOf("y", RETURN, "Return", [el("c", "Receipt", "textbox")], [el("b:return", "Submit return", "button", { commit: true })])];
  // The object hint alone makes the other form win, so neither position could be placed either.
  const none = await mapped({ ...parsedOf(reqOf("r1", "zzz"), reqOf("r2", "qqq")), objectHints: ["return"] }, { [idA]: mapping([map("r1", "x", "a"), map("r2", "x", "b")]), [idB]: mapping([map("r1", "x", "b")]) }, { rulings: [byHand("mapping:r1", at("a"), at("a"), at("b"))] }, nowhere);
  check("rules-12: with an empty plan of reference every hint and ruling is given up with the same reason", none.rules.steps.length === 0 && none.wf.steps.length === 0 && note(none, "r2") === ENDS && none.item("mapping:r2")?.outcome === "single" && note(none, "r1") === `ruled, but ${ENDS.replace("given up: ", "")}` && same(none.report.rulingsUnmet, ["mapping:r1"]));

  // What a hint may not do by itself, a person may allow.
  const page = (...names: [string, string][]) => [stateOf("p", ORDER, "Order", names.map(([key, name]) => el(key, name, "textbox")), [el("b:create", "Create order", "button", { commit: true })])];
  const onePage = page(["a", "Unit price"], ["b", "Memo"], ["c", "Code"]);
  const ask = (...rulings: Ruling[]) => mapped(parsedOf(reqOf("r1", "Unit price"), reqOf("r2", "zzz")), { [idA]: mapping([map("r2", "p", "b")]) }, { rulings }, onePage);
  const asked = await ask();
  const FILLS = "needs a person: it would change what the commit step fills";
  check("a hint onto the commit step becomes a question", quiet(asked, "r2", FILLS) && asked.item("mapping:r2")?.outcome === "disputed" && same(asked.report.disputes, [{ itemId: "mapping:r2", kind: "mapping", requirementId: "r2", options: [{ answer: at("b"), label: "Memo on Order", members: [idA], elsewhere: false }], commitStep: "onto" }]) && asked.p.kindFor("mapFields") === "ensemble", JSON.stringify(asked.report.disputes));
  const allowed = await ask(byHand("mapping:r2", at("b"), at("b")));
  check("and a ruling for it is applied", fieldOf(allowed.wf, "r2") === "b" && allowed.item("mapping:r2")?.outcome === "ruled" && allowed.item("mapping:r2")?.applied === at("b") && allowed.report.disputes.length === 0 && same([allowed.report.rulingsApplied, allowed.report.rulingsIgnored, allowed.report.rulingsUnmet], [["mapping:r2"], [], []]));
  const refused = await ask(byHand("mapping:r2", null, at("b")));
  check("a null ruling leaves it to the person", same(refused.wf.steps, refused.rules.steps) && refused.item("mapping:r2")?.outcome === "ruled" && refused.report.judgment.includes("r2"));
  check("a ruling on other positions does not answer it", same((await ask(byHand("mapping:r2", at("b"), at("b"), at("c")))).report.rulingsIgnored, ["mapping:r2"]));
  const among = [at("b"), at("a")];
  const inner = (...rulings: Ruling[]) => mapped(parsedOf(reqOf("r1", "price zzz qqq ppp nnn")), { [idA]: mapping([map("r1", "p", "b")]) }, { rulings }, onePage);
  const moved = await inner();
  check("within the commit step too, with the rules' own place as the other option", quiet(moved, "r1", FILLS) && same(moved.report.disputes[0]?.options.map((o) => [o.answer, o.members]), [[at("b"), [idA]], [at("a"), ["rules"]]]) && moved.report.disputes[0]?.inForce === at("a"), JSON.stringify(moved.report.disputes));
  check("a ruling for either settles it", fieldOf((await inner(byHand("mapping:r1", at("b"), ...among))).wf, "r1") === "b" && same((await inner(byHand("mapping:r1", at("a"), ...among))).report.rulingsApplied, ["mapping:r1"]) && fieldOf((await inner(byHand("mapping:r1", at("a"), ...among))).wf, "r1") === "a");
  // Nothing of this hint needs a person, but the person has answered the very question.
  const answered = await mapped(usual(), { [idA]: mapping([map("r3", "o2", "f:carrier")]) }, { rulings: [byHand("mapping:r3", null, at("f:carrier"))] });
  check("a hint does not overrule a person who said no to it", fieldOf(answered.wf, "r3") === undefined && same([answered.report.rulingsApplied, answered.report.judgment], [["mapping:r3"], ["r3"]]));

  // How often a job plans.
  const many = (n: number) => parsedOf(reqOf("r0", "Item code"), ...Array.from({ length: n }, (_, i) => reqOf(`r${i + 1}`, `zzz${i}`)));
  const wide = appStates();
  wide[1].page.fields.push(...Array.from({ length: 32 }, (_, i) => el(`w${i}`, `Wide${String.fromCharCode(97 + Math.floor(i / 26), 97 + (i % 26))}`, "textbox")));
  const limited = await mapped(many(31), { [idA]: mapping(Array.from({ length: 31 }, (_, i) => map(`r${i + 1}`, "o1", `w${i}`))) }, {}, wide);
  check("safety-r2-3: thirty positions are tried, and the next is not", fieldOf(limited.wf, "r30") === "w29" && fieldOf(limited.wf, "r31") === undefined && note(limited, "r31") === "not tried: the job's planning limit was reached" && limited.item("mapping:r31")?.outcome === "single" && limited.report.items.filter((x) => x.kind === "mapping" && x.note).length === 1, JSON.stringify(limited.item("mapping:r31")));
  const ruledLast = await mapped(many(31), { [idA]: mapping(Array.from({ length: 31 }, (_, i) => map(`r${i + 1}`, "o1", `w${i}`))), [idB]: mapping([map("r31", "o2", "f:notes")]) }, { rulings: [byHand("mapping:r31", at("w30"), at("w30"), at("f:notes"))] }, wide);
  check("safety-r2-3: a ruling is tried first", fieldOf(ruledLast.wf, "r31") === "w30" && fieldOf(ruledLast.wf, "r30") === undefined && /^not tried/.test(note(ruledLast, "r30") ?? ""));
  const lines = (word: (i: number) => string, n: number) => Array.from({ length: n }, (_, i) => `- ${word(i)}`).join("\n").slice(0, 8_000);
  const hurry = async (objective: string) => {
    const parsed = await new HeuristicPlanner().parseObjective({ objectiveText: objective, appName: "App" });
    const fields = crm.states.filter((s) => s.route === form.route).flatMap((s) => s.page.fields.map((f) => [s.id, f.key] as const));
    const reply = mapping(parsed.requirements.map((r, i) => map(r.id, ...fields[i % fields.length])));
    const started = process.hrtime.bigint();
    await mapped(parsed, { [idA]: reply }, { budget: { maxTokens: 1e12 } }, crm.states);
    return { n: parsed.requirements.length, seconds: Number(process.hrtime.bigint() - started) / 1e9 };
  };
  const [bare, named] = [await hurry(lines((i) => `q${i}`, 1_333)), await hurry(lines((i) => `k${i} name date`, 502))];
  console.log(`MEASURED a hint for every requirement: ${bare.n} lines ${bare.seconds.toFixed(2)} s, ${named.n} lines with field names ${named.seconds.toFixed(2)} s`);
  check("safety-r2-3: a hint for every one of the longest list takes little time", bare.seconds < 10 && named.seconds < 20, `${bare.seconds} ${named.seconds}`);

  // Rules that no check held.
  const two = parsedOf(reqOf("r1", "Item code", { judgment: true }), reqOf("r2", "Quantity", { judgment: true }), reqOf("r3", "Warehouse"));
  const apart = await mapped(two, { [idA]: mapping([map("r1", "o2", "f:carrier"), map("r2", "o2", "f:notes")]) }, { rulings: [byHand("mapping:r1", at("f:carrier"), at("f:carrier"), at("f:item")), byHand("mapping:r2", at("f:notes"), at("f:notes"), at("f:quantity"))] });
  check("judgment stays: two rulings can each move a judgment requirement to another screen", fieldOf(apart.wf, "r1") === "f:carrier" && fieldOf(apart.wf, "r2") === "f:notes" && same(apart.report.rulingsApplied, ["mapping:r1", "mapping:r2"]), JSON.stringify(apart.report.items));
  const secondValue = await mapped(parsedOf(reqOf("r1", "zzz", { expectation: { fieldHint: "zzz", acceptedValues: ["Green", "Blue"] } })), {}, { models: [] });
  check("rules:options: any of the accepted values counts, not only the first", secondValue.item("mapping:r1")?.answers.some((a) => a.member === "rules:options" && a.answer === at("f:color") && a.counted) === true);
  // Plans made up here: the rules' planner never ends on another route without another commit control, or the reverse.
  const endingOn = (route: string, control: string | undefined, placed: string): Workflow =>
    ({ steps: [
      { id: "s1", index: 0, screenId: "screen:o1", route: ORDER, mode: "assist", commit: false, judgment: false, requirementIds: [], actions: [{ kind: "type", target: placed, value: "{{req:r1}}" }] },
      { id: "s2", index: 1, screenId: "screen:end", route, mode: "act", commit: control !== undefined, judgment: false, requirementIds: [], actions: [{ kind: "click", target: control ?? "b:next" }] },
    ] }) as unknown as Workflow;
  const ends = async (before: Workflow, after: Workflow, by: "members" | "ruling") => (await follow([{ requirementId: "r1", position: at("f:quantity"), by }], [reqOf("r1", "one")], before, new Positions(appStates()), async () => after)).givenUp.get("r1");
  check("where the plan ends: another route alone is another end, also without a commit step", (await ends(endingOn(ORDER, undefined, "f:item"), endingOn(RETURN, undefined, "f:quantity"), "members")) === ENDS);
  check("where the plan ends: so is another commit control alone", (await ends(endingOn(ORDER, "b:create", "f:item"), endingOn(ORDER, "b:other", "f:quantity"), "ruling")) === ENDS && (await ends(endingOn(ORDER, "b:create", "f:item"), endingOn(ORDER, "b:create", "f:quantity"), "ruling")) === undefined);
  // r1 leaves the first screen by ruling. The ceiling keeps that screen with the person, so r2 loses no care by coming there.
  const names: Record<string, string> = { "f:warehouse": "Main warehouse" };
  const careful = appStates();
  for (const f of careful.flatMap((s) => s.page.fields)) f.name = names[f.key] ?? f.name;
  const held = await mapped(parsedOf(reqOf("r1", "Item code", { judgment: true }), reqOf("r2", "warehouse zzz qqq ppp nnn"), reqOf("r3", "Carrier", { judgment: true })), { [idA]: mapping([map("r1", "o2", "f:notes"), map("r2", "o1", "f:quantity")]) }, { rulings: [byHand("mapping:r1", at("f:notes"), at("f:notes"), at("f:item"))] }, careful);
  check("care: a step counts with the mode that the ceiling gives it", fieldOf(held.rules, "r2") === "f:warehouse" && stepOn(held.rules, "o2")?.mode === "guide" && fieldOf(held.wf, "r2") === "f:quantity" && stepOn(held.wf, "o1")?.mode === "guide", JSON.stringify(held.report.items));
}

/** The second review round: readings, flags, the decision model and the records. */
async function reviewedReadingsAgain() {
  const rules = (text: string) => new HeuristicPlanner().parseObjective({ objectiveText: text, appName: "App" });
  const LIST = "Create an order.\n1. Item code\n2. Delivery note\n3. Warehouse";
  const own = (await rules(LIST)).requirements;
  const read = async (text: string, replies: Record<string, Partial<ParsedObjective>>) => {
    const p = planner({ models: [A, B].filter((_, i) => [idA, idB][i] in replies), call: async (m, q) => (q.task === "mapFields" ? mapping() : { ok: true, result: reading(replies[m.id]) }) });
    const parsed = await p.parseObjective({ objectiveText: text, appName: "App" });
    const { items, judgment } = p.takeEnsemble();
    return { p, parsed, items, judgment, item: (id: string) => items.find((x) => x.id === id) };
  };
  check("the test's objective: three requirements, none a judgment", same(own.map((r) => [r.id, r.judgment]), [["r1", false], ["r2", false], ["r3", false]]));
  const flaggedBy = async (...theirs: Requirement[]) => (await read(LIST, { [idA]: { requirements: theirs } })).judgment;
  const flagged = (r: Requirement, over: Partial<Requirement> = {}) => ({ ...r, ...over, judgment: true });
  const back = [...own].reverse();
  check("rules-9, safety-r2-4, honesty-3: a list in another order", same(await flaggedBy(...back.map((r) => (r.id === "r1" ? flagged(r) : r))), ["r1"]));
  check("rules-9: with ids of its own, by text", same(await flaggedBy(...back.map((r, i) => ({ ...r, id: `x${i}`, judgment: r.id === "r1" }))), ["r1"]));
  check("rules-9: an id that occurs twice changes nothing", same(await flaggedBy({ ...own[2], id: "r1" }, { ...own[1], id: "r1" }, flagged(own[0], { id: "r3" })), ["r1"]));
  check("rules-9: also when every id of the rules is there beside it", same(await flaggedBy({ ...own[0], text: "Something else" }, flagged(own[0]), own[1], own[2]), ["r1"]));
  check("0.6, 23: what the texts leave over goes neither by place nor by id, but to the one requirement that no line is like", same(await flaggedBy(own[0], flagged(own[1], { text: "Papers to sign" }), own[2]), ["r2"]) && same(await flaggedBy({ ...own[2], id: "r2" }, flagged(own[1], { id: "r1", text: "Papers to sign" }), { ...own[0], id: "r3" }), ["r2"]));

  const more = await read(LIST, { [idA]: { requirements: [...own, reqOf("x", "Customs clearance handled", { judgment: true }), reqOf("y", "Seal number")] }, [idB]: { requirements: own } });
  check("honesty-9: what only a model lists is not used, and the table says that there was something", same(more.item("requirement:unlisted"), { id: "requirement:unlisted", kind: "requirement", job: "parseObjective", subject: "unlisted", answers: [{ member: idA, answer: "2 more, 1 of them called a judgment", counted: false }], outcome: "rejected", note: "not used: the rules found a list, and these are not in it" }) && more.parsed.requirements.length === 3 && more.p.kindFor("parseObjective") === "heuristic", JSON.stringify(more.items));

  const BUY = "I want buyers to create an order";
  const hints = (await rules(BUY)).objectHints;
  const without = await read(BUY, { [idA]: {} });
  check("rules-13: no object hint is another reading than the rules' one", hints.length === 1 && same(without.item("reading:objectHints")?.answers, [{ member: "rules", answer: hints[0], counted: true }, { member: idA, answer: "", counted: false }]) && !without.item("reading:entryHints") && !without.item("reading:targetBehavior"), JSON.stringify(without.items));

  // A list that the models wrote.
  const bare = "Please sort the goods out.";
  const comment = (expectation: Requirement["expectation"], over: Partial<Requirement> = {}): Partial<ParsedObjective> => ({ requirements: [reqOf("z", "A comment for the driver", { expectation, ...over })] });
  const painted = await read(bare, { [idA]: comment({ fieldHint: "Paint", acceptedValues: ["Blue"] }), [idB]: comment({ fieldHint: "Notes", withinDays: 5 }) });
  check("honesty-4: what each says of it is in the table, with what is in force of it and why the rest is not", same(painted.item("requirement:r1:expectation"), { id: "requirement:r1:expectation", kind: "requirement", job: "parseObjective", subject: "r1", answers: [{ member: idA, answer: "field: Paint; accepted: Blue", counted: false }, { member: idB, answer: "field: Notes; within 5 days", counted: false }], outcome: "rejected", applied: "nothing beyond its words", note: "not stated in the objective: Blue, within 5 days; no field is named, because they name several: Paint, Notes" }), JSON.stringify(painted.items));

  // What a requirement accepts: nothing of it is one model's choice.
  const urgent = async (text: string, ...given: Requirement["expectation"][]) => {
    const r = await read(text, Object.fromEntries(given.map((e, i) => [[idA, idB, idC][i], { requirements: [reqOf("z", "Priority", { expectation: e })] }])));
    const [q] = r.parsed.requirements;
    return { ...r, e: q.expectation, judgment: q.judgment, note: r.item("judgment:r1")?.note ?? "" };
  };
  const wants = (...acceptedValues: string[]) => ({ fieldHint: "Priority", acceptedValues });
  const refuses = (...rejectedValues: string[]) => ({ fieldHint: "Priority", rejectedValues });
  const stated = await urgent("Goods with priority HIGH go first, within 14 days.", { ...wants("High", "Urgent"), withinDays: 14 }, { ...wants("high"), atMostDays: 3 });
  check("safety-7: what the objective says is kept, whoever gave it, and nothing else", same(stated.e, { fieldHint: "Priority", acceptedValues: ["high"], withinDays: 14 }) && !stated.judgment && /not stated in the objective: Urgent, at most 3 days/.test(stated.item("requirement:r1:expectation")?.note ?? ""), JSON.stringify(stated.items));
  const opposite = await urgent("Goods have a priority, High or Low.", wants("High"), wants("Low"));
  check("safety-7: two models that accept different values make it a person's, and neither value is taken", opposite.judgment && opposite.e?.acceptedValues === undefined && opposite.note.includes(`${idA} accepts "High"`) && opposite.note.includes(`${idB} accepts "Low"`), JSON.stringify(opposite.items));
  const torn = await urgent("Goods have a priority, High or Low.", wants("High", "Low"), refuses("low"));
  check("safety-7: so does a value that one accepts and another does not", torn.judgment && same(torn.e, { fieldHint: "Priority", acceptedValues: ["High"] }) && torn.note.includes(`accepted by ${idA} and not accepted by ${idB}`) && torn.item("judgment:r1")?.applied === "judgment", JSON.stringify(torn.items));
  const days = await urgent("Goods arrive within 14 days or within 30 days.", { fieldHint: "Priority", withinDays: 14 }, { fieldHint: "Priority", withinDays: 30 });
  check("safety-7: and two numbers of days", days.judgment && days.e?.withinDays === undefined, JSON.stringify(days.items));
  check("safety-7: one model alone is held to the objective too, and a part of a word is not the word", same((await urgent("Highlight the goods.", wants("High"))).e, { fieldHint: "Priority" }) && !(await urgent("Highlight the goods.", wants("High"))).judgment);
  // Limits that cannot hold together, whichever of the three each is (safety-r2-3).
  const BETWEEN = "Goods arrive between 3 days and 14 days from now.";
  const limited = (...given: Record<string, number>[]) => urgent(BETWEEN, ...given.map((e) => ({ fieldHint: "Priority", ...e })));
  for (const [what, given] of [["within 3, at least 14", [{ withinDays: 3 }, { atLeastDays: 14 }]], ["within 3, at most 14", [{ withinDays: 3 }, { atMostDays: 14 }]], ["at most 3, at least 14", [{ atMostDays: 3 }, { atLeastDays: 14 }]], ["both from one model", [{ withinDays: 3, atLeastDays: 14 }]]] as const) {
    const r = await limited(...given);
    check(`safety-r2-3: ${what}: a person is asked, and no limit is taken`, r.judgment && same(r.e, { fieldHint: "Priority" }) && /cannot all hold/.test(r.note) && r.note.includes(idA) && (given.length < 2 || r.note.includes(idB)), JSON.stringify([r.e, r.note]));
  }
  const fits = await limited({ withinDays: 14 }, { atLeastDays: 3, atMostDays: 14 });
  check("safety-r2-3: limits that fit together are kept", !fits.judgment && same(fits.e, { fieldHint: "Priority", withinDays: 14, atLeastDays: 3, atMostDays: 14 }), JSON.stringify(fits.e));

  // The words of a value can stand in the objective because it does not count (safety-r2-4).
  for (const sentence of ["Goods have a priority that is not Low.", "Goods have a priority, never Urgent or Low.", "Low is not accepted as a priority.", "Goods have any priority except Low.", "Goods have a priority which isn't Low.", "La prioridad no es Low."]) {
    const r = await urgent(sentence, wants("Low"), { fieldHint: "Priority" });
    check(`safety-r2-4: a value the objective excludes is not believed: ${sentence}`, r.judgment && r.e?.acceptedValues === undefined && r.note.includes(`"Low" is accepted by ${idA}`), JSON.stringify([r.e, r.note]));
  }
  for (const sentence of ["Goods have priority High, not Low.", "The priority is High and not Low.", "Goods arrive no later than Friday with priority High.", "Do not wait: the priority is High."]) {
    const r = await urgent(sentence, { ...wants("High"), rejectedValues: ["Low"] });
    check(`safety-r2-4: and one that it accepts beside that is: ${sentence}`, !r.judgment && same(r.e?.acceptedValues, ["High"]), JSON.stringify([r.e, r.note]));
  }

  const long = (who: string) => ({ requirements: Array.from({ length: 40 }, (_, i) => reqOf("z", `${who} line ${who.repeat(3)}${i}`, { judgment: i === 39 })) });
  const room = await read(bare, { [idA]: long("amber"), [idB]: long("birch") });
  check("safety-r2-7: the lists of all models together have a limit, and what is left out is said", room.parsed.requirements.length === 60 && same(room.item("requirement:unlisted")?.answers, [{ member: idB, answer: "20 more, 1 of them called a judgment", counted: false }]) && /so this list is incomplete$/.test(room.item("requirement:unlisted")?.note ?? ""), JSON.stringify(room.item("requirement:unlisted")));
  const plainly = await read(bare, { [idA]: comment({ fieldHint: "a comment for the driver" }) });
  const policy = await read(bare, { [idA]: comment(undefined, { kind: "policy" }) });
  check("honesty-4: no such item when nothing is said beyond the words, and the kind is something", !plainly.item("requirement:r1:expectation") && policy.item("requirement:r1:expectation")?.applied === "kind: policy" && policy.item("requirement:r1:expectation")?.outcome === "single");

  // Abbreviations.
  const random = numbers(5);
  const capitals = () => Array.from({ length: 3 }, () => String.fromCharCode(65 + Math.floor(random() * 26))).join("");
  const abbreviations = () => Array.from({ length: 60 }, () => Array.from({ length: 260 }, capitals).join(" "));
  const shout = async (n: number, of: (texts: string[]) => Partial<ParsedObjective>) => {
    const models = Array.from({ length: n }, (_, i): ModelStatus => ({ configured: true, provider: "local", model: `m${i}` }));
    const replies = new Map(models.map((m) => [`model:local/${m.model}`, { ok: true as const, result: reading(of(abbreviations())) }]));
    const p = planner({ models, budget: { maxTokens: 1e12 }, call: async (m, q) => (q.task === "mapFields" ? mapping((q as { parsed: ParsedObjective }).parsed.requirements.map((r) => map(r.id, "o2", "f:notes"))) : replies.get(m.id)!) });
    const started = process.hrtime.bigint();
    const parsed = await p.parseObjective({ objectiveText: "Please create a new order for the office in this system.", appName: "App" });
    await p.inferWorkflow(inputOf(parsed));
    return { seconds: Number(process.hrtime.bigint() - started) / 1e9, answered: p.takeEnsemble().members.slice(3).every((m) => m.jobs.parseObjective?.status === "answered") };
  };
  const loud = [await shout(2, (texts) => ({ requirements: texts.map((t, i) => reqOf(`z${i}`, t)) })), await shout(5, (texts) => ({ requirements: texts.map((t, i) => reqOf(`z${i}`, t)) })), await shout(5, (texts) => ({ policyConstraints: texts }))];
  console.log(`MEASURED lists of abbreviations, both jobs: ${loud.map((x) => `${x.seconds.toFixed(2)} s`).join(", ")} (two models, five, five as constraints)`);
  check("safety-r2-2: lists made of abbreviations are read in little time", loud.every((x) => x.answered && x.seconds < 15), JSON.stringify(loud));
  const sets = align(["RLS protection", "Stock keeping unit"], ["SKU", "Row level security protection"]);
  check("safety-r2-2: and a few abbreviations still stand for the words they shorten", same([...sets].sort(), [[0, 1], [1, 0]]), JSON.stringify([...sets]));
  const shortened = (n: number) => align(Array.from({ length: n }, (_, i) => `RLS x${i}`), Array.from({ length: n }, (_, i) => `row level security x${i}`)).size;
  check("safety-r2-2: in lists that would take too long, an abbreviation is a word like the others", shortened(100) === 100 && shortened(1_000) === 0, `${shortened(100)} ${shortened(1_000)}`);
  const entryHints = (n: number) => planner({ call: async () => ({ ok: true, result: reading({ entryHints: Array.from({ length: n }, () => "x") }) }) });
  const [most, tooMany] = [entryHints(2_000), entryHints(2_001)];
  for (const p of [most, tooMany]) await p.parseObjective({ objectiveText: LIST, appName: "App" });
  check("size: 2000 entry hints are read, 2001 are not", most.takeEnsemble().members[3].jobs.parseObjective?.status === "answered" && tooMany.takeEnsemble().members[3].jobs.parseObjective?.reason === "answer too large");

  // The decision model.
  const decided = async (over: Partial<Decider>) => mapped(usual(), {}, { models: [], decider: deciderOf(over) });
  const last = (m: Mapped) => m.report.members.at(-1)?.jobs.mapFields;
  const texts = await decided({ chooseMapping: async () => choice("f:carrier", "0.95" as unknown as number), assessJudgment: async () => [{ id: "r1", judgment: "0.99" as unknown as number }] });
  check("safety-r2-5: a probability that is a text is none", fieldOf(texts.wf, "r3") === undefined && texts.report.judgment.length === 0 && texts.item("mapping:r3")?.answers.length === 0 && last(texts)?.status === "failed", JSON.stringify(last(texts)));
  for (const p of [1.5, NaN]) {
    const odd = await decided({ chooseMapping: async () => choice("f:carrier", p), assessJudgment: async () => ["r1", "r2", "r3"].map((id) => ({ id, judgment: 0.1 })) });
    check(`honesty-10: a probability of ${p} is a question without an answer`, same(last(odd), { status: "answered", reason: "some questions got no answer", latencyMs: 0 }));
  }
  const late = async (cost: number) => {
    const slow = Object.defineProperty({ ok: true }, "result", { enumerable: true, get: () => ((time.now += cost), { mappings: [], stepModes: [] }) }) as MemberReply;
    let wait = Promise.resolve();
    for (let i = 0; i < 30; i++) wait = wait.then(() => undefined);
    const p = planner({ callDeadlineMs: 100, call: async () => slow, decider: deciderOf({ assessJudgment: async () => (await wait, [{ id: "r2", judgment: 0.99 }]) }) });
    await p.inferWorkflow(inputOf(usual()));
    return [p.takeEnsemble().members.at(-1)?.jobs.mapFields?.status, p.takeEnsemble().judgment];
  };
  check("honesty-5: nor does reading a model's reply cost the decision model its time", same(await late(0), ["answered", ["r2"]]) && same(await late(200), ["answered", ["r2"]]), JSON.stringify(await late(200)));

  // Flags and where they came from.
  const HANDED_IN = "flagged in the objective as it was handed in";
  const stored = structuredClone((await read(LIST, { [idA]: { requirements: own.map((r) => ({ ...r, judgment: r.id === "r1" })) } })).parsed);
  const fresh = await mapped(stored, { [idA]: mapping() });
  check("honesty-6: a flag in a parse from elsewhere has an item, and is not put down to the rules", same(fresh.report.judgment, ["r1"]) && same(fresh.item("judgment:r1"), { id: "judgment:r1", kind: "judgment", job: "mapFields", subject: "r1", answers: [], outcome: "silent", applied: "judgment", note: HANDED_IN }) && fresh.p.kindFor("mapFields") === "ensemble", JSON.stringify(fresh.item("judgment:r1")));
  const edited = await read(LIST, { [idA]: {} });
  const changed = structuredClone(edited.parsed);
  changed.requirements[0].judgment = true;
  changed.requirements[1].text = "Delivery slip";
  await edited.p.inferWorkflow(inputOf(changed));
  const after = edited.p.takeEnsemble();
  check("honesty-6: also when the caller set it between the jobs, and what was said of a reworded requirement is gone", after.items.filter((x) => x.id === "judgment:r1").length === 1 && after.items.find((x) => x.id === "judgment:r1")?.note === HANDED_IN && !after.items.some((x) => x.id === "judgment:r2") && after.items.some((x) => x.id === "judgment:r3") && edited.p.kindFor("mapFields") === "ensemble", JSON.stringify(after.items.map((x) => x.id)));

  const OTHER = "Create a return.\n1. Receipt\n2. Damage noted";
  const sent: PlannerRequest[] = [];
  const contexts: (string | undefined)[] = [];
  const both = planner({
    decider: deciderOf({ assessJudgment: async (q) => (contexts.push(q.objective), []) }),
    call: async (_m, q) => {
      if (q.task === "mapFields") return sent.push(q), mapping();
      const first = (q as { objectiveText: string }).objectiveText === LIST;
      const list = (await rules(first ? LIST : OTHER)).requirements;
      return { ok: true, result: reading({ title: first ? "FIRST" : "SECOND", requirements: list.map((r) => ({ ...r, judgment: r.id === (first ? "r1" : "r2") })) }) };
    },
  });
  const one = await both.parseObjective({ objectiveText: LIST, appName: "App" });
  const other = await both.parseObjective({ objectiveText: OTHER, appName: "App" });
  await both.inferWorkflow(inputOf(one));
  const about = both.takeEnsemble();
  const flagItem = (id: string) => about.items.find((x) => x.id === `judgment:${id}`)?.answers.length;
  check("honesty-7: mapping the first of two objectives reports on the first, and tells the members nothing of a model", same(about.judgment, ["r1"]) && flagItem("r1") === 1 && flagItem("r2") === 0 && about.items.find((x) => x.id === "wording:title")?.applied === "FIRST" && !/FIRST|SECOND/.test(JSON.stringify(sent)) && (sent[0] as { parsed: ParsedObjective }).parsed.requirements.every((r) => !r.judgment), JSON.stringify(about.items));
  await both.inferWorkflow(inputOf(other));
  check("honesty-7: and the second the second, also for the decision model", same(contexts, [LIST, OTHER]) && both.takeEnsemble().items.find((x) => x.id === "wording:title")?.applied === "SECOND" && same(both.takeEnsemble().judgment, ["r2"]));
  await both.inferWorkflow(inputOf(parsedOf(reqOf("r1", "Receipt number", { judgment: true }))));
  const foreign = both.takeEnsemble();
  check("honesty-7: nothing said of them is reported next to an objective nobody read here", foreign.items.every((x) => x.job === "mapFields") && foreign.members[3].jobs.parseObjective?.status === "answered");

  // Records.
  const claims = async (modelReported: unknown, model: ModelStatus = A, attempts?: unknown) => {
    const p = planner({ models: [model], call: async () => ({ ...mapping(), meta: { modelReported, attempts } }) });
    await p.inferWorkflow(inputOf(usual()));
    return p.takeCalls()[0];
  };
  const keys = ["hf_abcdefghijklmnopqrstuvwx", "pplx-0123456789abcdef", "nvapi-abcdef", "AKIAIOSFODNN7EXAMPLE", "ghp_abcdef0123", "eyJhbGciOiJIUzI1NiJ9.e30.x", "models.internal.example.com", "sk-claude-1"];
  const opus: ModelStatus = { configured: true, provider: "claude", model: "claude-opus-latest" };
  const keptKeys: unknown[] = [];
  for (const key of keys) keptKeys.push((await claims(key, opus)).modelReported);
  check("honesty-8: a key or a host name is not recorded as the model", keptKeys.every((x) => x === undefined), JSON.stringify(keptKeys));
  check("honesty-8: another model of the same family is", (await claims("claude-sonnet-4", opus)).modelReported === "claude-sonnet-4" && (await claims("grok-4", C)).modelReported === "grok-4" && (await claims("org/llama3.3:70b", { configured: true, provider: "local", model: "llama3.3" })).modelReported === "org/llama3.3:70b");
  const tries: unknown[] = [];
  for (const n of [1, 5, 0, 6, 1.5, "2"]) tries.push((await claims("a", A, n)).attempts);
  check("calls: attempts are kept from 1 to 5", same(tries, [1, 5, null, null, null, null]), JSON.stringify(tries));
}

/** The last additions to the brief: rulings that only hold together are tried once more, together. */
async function ruledTogether() {
  const HOLDS = "given up: the field already holds another requirement";
  const unmet = `ruled, but ${HOLDS.replace("given up: ", "")}`;
  const note = (m: Mapped, id: string) => m.item(`mapping:${id}`)?.note;
  const lists = (m: Mapped) => [m.report.rulingsApplied, m.report.rulingsIgnored, m.report.rulingsUnmet];
  const ids = (...list: string[]) => list.map((id) => `mapping:${id}`);
  const where = (m: Mapped, ...list: string[]) => list.map((id) => fieldOf(m.wf, id));
  /** What one person ruled: requirement, where the rules have it, where it should go. */
  type Move = [id: string, from: string | undefined, screen: string, to: string];
  const say = (moves: Move[]) => ({ [idA]: mapping(moves.map(([id, , screen, to]) => map(id, screen, to))) });
  const rule = ([id, from, , to]: Move): Ruling => ({ itemId: `mapping:${id}`, answer: at(to), among: [at(to), ...(from ? [at(from)] : [])], by: "Ada", at: 1 });
  const run = (parsed: ParsedObjective, moves: Move[], ruled = moves, states = appStates()) => mapped(parsed, say(moves), { rulings: ruled.map(rule) }, states);

  // A reading that stands: nothing of the rules' moves here, and the screen stays with the person.
  const nowhere = await mapped(parsedOf(reqOf("r1", "Item code"), reqOf("r2", "zzz qqq", { judgment: true })), { [idA]: mapping([map("r2", "o2", "f:notes")]) });
  check("17: one member may place a judgment requirement that the rules place nowhere, and its step is the person's", fieldOf(nowhere.rules, "r2") === undefined && fieldOf(nowhere.wf, "r2") === "f:notes" && nowhere.item("mapping:r2")?.outcome === "single" && stepOn(nowhere.wf, "o2")?.mode === "guide" && stepOn(nowhere.wf, "o2")?.judgment === true, JSON.stringify(nowhere.report.items));

  // A swap, in one screen and across two.
  const two = () => parsedOf(reqOf("r1", "Item code"), reqOf("r2", "Warehouse"), reqOf("r3", "Carrier"));
  const swap: Move[] = [["r1", "f:item", "o2", "f:warehouse"], ["r2", "f:warehouse", "o1", "f:item"]];
  const swapped = await run(two(), swap);
  check("16: two requirements ruled into each other's fields are swapped", same(where(swapped, "r1", "r2", "r3"), ["f:warehouse", "f:item", "f:carrier"]) && same(lists(swapped), [ids("r1", "r2"), [], []]) && swapped.report.disputes.length === 0 && ["r1", "r2"].every((id) => swapped.item(`mapping:${id}`)?.outcome === "ruled" && note(swapped, id) === undefined) && swapped.item("mapping:r1")?.applied === at("f:warehouse"), JSON.stringify(swapped.report.items));
  const half = await run(two(), swap, swap.slice(0, 1));
  check("16: one half of a swap is unmet, and the other half is not assumed", same(half.wf.steps, half.rules.steps) && same(lists(half), [[], [], ids("r1")]) && note(half, "r1") === unmet, JSON.stringify(half.report.items));
  const judged = parsedOf(reqOf("r1", "Item code", { judgment: true }), reqOf("r2", "Warehouse"));
  const swappedJudgment = await run(judged, swap);
  check("16: a swap moves a judgment requirement to the other screen, as its own ruling says, and the flag goes with it", same(where(swappedJudgment, "r1", "r2"), ["f:warehouse", "f:item"]) && stepOn(swappedJudgment.wf, "o2")?.mode === "guide" && stepOn(swappedJudgment.wf, "o1")?.mode === "guide", JSON.stringify(swappedJudgment.report.items));
  const three: Move[] = [["r1", "f:item", "o2", "f:warehouse"], ["r2", "f:warehouse", "o2", "f:carrier"], ["r3", "f:carrier", "o1", "f:item"]];
  check("16: three in a ring change places too", same(where(await run(two(), three), "r1", "r2", "r3"), ["f:warehouse", "f:carrier", "f:item"]));
  // The second ruling holds alone and frees the field the first one asks for.
  const chain = await run(two(), [swap[0], ["r2", "f:warehouse", "o2", "f:notes"]]);
  check("16: a ruling whose field a later ruling frees is followed, on top of that one", same(where(chain, "r1", "r2"), ["f:warehouse", "f:notes"]) && same(lists(chain), [ids("r1", "r2"), [], []]), JSON.stringify(chain.report.items));
  const page = [stateOf("p", ORDER, "Order", [el("a", "Unit price", "textbox"), el("b", "Memo", "textbox")], [el("b:create", "Create order", "button", { commit: true })])];
  const onCommit = await run(parsedOf(reqOf("r1", "Unit price"), reqOf("r2", "Memo")), [["r1", "a", "p", "b"], ["r2", "b", "p", "a"]], undefined, page);
  check("16: also on the commit step", same(where(onCommit, "r1", "r2"), ["b", "a"]) && onCommit.wf.steps.at(-1)?.actions.at(-1)?.target === "b:create" && same(lists(onCommit)[0], ids("r1", "r2")), JSON.stringify(onCommit.report.items));

  // Those that hold together, whatever else was ruled.
  const four = () => parsedOf(reqOf("r1", "Item code"), reqOf("r2", "Warehouse"), reqOf("r3", "zzz qqq"), reqOf("r4", "Carrier"));
  const onto: Move = ["r3", undefined, "o2", "f:carrier"];
  const beyondHelp = await run(four(), [...swap, onto]);
  check("16, rules-r3-4: one ruling that holds in no plan is unmet alone, and the swap beside it is made", same(where(beyondHelp, "r1", "r2", "r3", "r4"), ["f:warehouse", "f:item", undefined, "f:carrier"]) && same(lists(beyondHelp), [ids("r1", "r2"), [], ids("r3")]) && note(beyondHelp, "r3") === unmet && beyondHelp.report.disputes.length === 1, JSON.stringify(beyondHelp.report.items));
  // Only what the field that holds another stopped is tried again: this one has no place in this plan.
  const beyond = await mapped(four(), { [idA]: mapping([...swap.map(([id, , screen, to]) => map(id, screen, to)), map("r4", "r1", "f:shelf")]) }, { rulings: [...swap.map(rule), { itemId: "mapping:r4", answer: at("f:shelf", RETURN), among: [at("f:shelf", RETURN), at("f:carrier")], by: "Ada", at: 1 }] });
  check("16: a ruling given up for another reason is not tried with them", same(where(beyond, "r1", "r2", "r4"), ["f:warehouse", "f:item", "f:carrier"]) && same(lists(beyond), [ids("r1", "r2"), [], ids("r4")]) && note(beyond, "r4") === "ruled, but the plan could not place it there", JSON.stringify(beyond.report.items));
  const besides = await run(four(), [...swap, ["r4", "f:carrier", "o2", "f:notes"]]);
  check("16: a swap is made on top of a ruling that was kept before", same(where(besides, "r1", "r2", "r4"), ["f:warehouse", "f:item", "f:notes"]) && same(lists(besides), [ids("r1", "r2", "r4"), [], []]), JSON.stringify(besides.report.items));
  // A ruling that was kept stays when those tried together are not.
  const beside = await run(four(), [["r4", "f:carrier", "o2", "f:notes"], ["r3", undefined, "o2", "f:warehouse"]]);
  check("16: what was kept before outlasts them", same(where(beside, "r4", "r3"), ["f:notes", undefined]) && same(lists(beside), [ids("r4"), [], ids("r3")]), JSON.stringify(beside.report.items));

  // A person's rulings only, and before any hint.
  const weak = (id: string, word: string) => reqOf(id, `${word} zzz qqq ppp nnn`);
  const plain = appStates();
  for (const f of plain.flatMap((s) => s.page.fields)) f.name = { "f:warehouse": "Main warehouse", "f:carrier": "Chosen carrier" }[f.key] ?? f.name;
  const hinted = await mapped(parsedOf(weak("r1", "warehouse"), weak("r2", "carrier"), reqOf("r3", "Item code")), { [idA]: mapping([map("r1", "o2", "f:carrier"), map("r2", "o2", "f:warehouse")]) }, {}, plain);
  check("16: two hints that swap are not tried together", same([fieldOf(hinted.rules, "r1"), fieldOf(hinted.rules, "r2")], ["f:warehouse", "f:carrier"]) && same(hinted.wf.steps, hinted.rules.steps) && note(hinted, "r1") === HOLDS && note(hinted, "r2") === HOLDS, JSON.stringify(hinted.report.items));
  // A chain of two rulings next to a hint: first for the field the chain leaves, then for the one it asks for.
  const raced = await mapped(four(), { [idA]: mapping([map("r1", "o2", "f:warehouse"), map("r2", "o2", "f:notes"), map("r3", "o1", "f:item")]) }, { rulings: [rule(swap[0]), rule(["r2", "f:warehouse", "o2", "f:notes"])] });
  check("16: they are tried before the hints, and a hint may use what they free", same(where(raced, "r1", "r2", "r3"), ["f:warehouse", "f:notes", "f:item"]), JSON.stringify(raced.report.items));
  const late = await mapped(four(), { [idA]: mapping([map("r1", "o2", "f:warehouse"), map("r2", "o2", "f:notes"), map("r3", "o2", "f:warehouse")]) }, { rulings: [rule(swap[0]), rule(["r2", "f:warehouse", "o2", "f:notes"])] });
  check("16: a hint does not take the field that they ask for", same(where(late, "r1", "r3"), ["f:warehouse", undefined]) && note(late, "r3") === "given up: a person ruled on this", JSON.stringify(late.report.items));

  // The plan with all of them is held to every rule. `follow` with plans made up here, by the hints they are made with.
  const fill = (id: string, key: string) => ({ kind: "type", target: key, value: `{{req:${id}}}` });
  const made = (first: unknown[], second: unknown[], control = "b:create"): Workflow =>
    ({ steps: [first, second].map((actions, i) => ({ id: `s${i}`, index: i, screenId: `screen:o${i + 1}`, route: ORDER, mode: "assist", commit: i === 1, judgment: false, requirementIds: [], actions: i ? [...actions, { kind: "click", target: control }] : actions })) }) as unknown as Workflow;
  const before = made([fill("r1", "f:item"), fill("r2", "f:quantity"), fill("r3", "f:color")], []);
  const both = [fill("r1", "f:quantity"), fill("r2", "f:item")];
  const wants = (requirementId: string, key: string) => ({ requirementId, position: at(key), by: "ruling" as const });
  const tried = async (together: Workflow, judgment = false) => {
    let plans = 0;
    const alone = (id: string, key: string) => made([fill("r1", "f:item"), fill("r2", "f:quantity"), fill("r3", "f:color")].map((a) => (a.value === `{{req:${id}}}` ? fill(id, key) : a)), []);
    const result = await follow([wants("r1", "f:quantity"), wants("r2", "f:item")], ["r1", "r2", "r3"].map((id) => reqOf(id, id === "r3" ? "Red" : id, { judgment: judgment && id === "r3" })), before, new Positions(appStates()), async (hints) => ((plans += 1), hints.size === 2 ? together : hints.has("r1") ? alone("r1", "f:quantity") : alone("r2", "f:item")));
    return { plans, kept: [...result.hints.keys()], notes: [...result.givenUp.values()] };
  };
  /** Both are given up with what was found when they were last tried: together. */
  const nothing = (why: string) => ({ plans: 3, kept: [], notes: [why, why] });
  const good = await tried(made([...both, fill("r3", "f:color")], []));
  check("16: made-up plans: a good plan with both is kept, after three plans", same(good, { plans: 3, kept: ["r1", "r2"], notes: [] }), JSON.stringify(good));
  for (const [name, together, judgment, why] of [
    ["the second of them is not at its place", made([both[0], fill("r3", "f:color")], [fill("r2", "f:notes")]), false, "the plan could not place it there"],
    ["the first of them is not at its place", made([both[1], fill("r3", "f:color")], [fill("r1", "f:notes")]), false, "the plan could not place it there"],
    ["the plan ends with another control", made([...both, fill("r3", "f:color")], [], "b:other"), false, "given up: it would change where the plan ends"],
    // The same field shown on the next screen: one position, another step.
    ["a judgment requirement leaves its screen", made(both, [fill("r3", "f:color")]), true, "given up: it would move a judgment requirement"],
    ["a third requirement loses its field", made(both, []), false, HOLDS],
    ["a field holds two", made([...both, fill("r3", "f:item")], []), false, HOLDS],
    ["a value is new", made([...both, fill("r3", "f:color")], [{ kind: "select", target: "f:carrier", value: "Green" }]), false, "given up: it would add a value the rules did not enter: Carrier on Delivery would be set to Green"],
  ] as const) {
    const result = await tried(together, judgment);
    check(`16: made-up plans: not when ${name}`, same(result, nothing(why)), JSON.stringify(result));
  }

  // The plan with all of them is one of the thirty.
  const wide = appStates();
  const key = (i: number) => `w${i}`;
  wide[1].page.fields.push(...Array.from({ length: 34 }, (_, i) => el(key(i), `Wide${String.fromCharCode(97 + Math.floor(i / 26), 97 + (i % 26))}`, "textbox")));
  const many = (n: number) => parsedOf(reqOf("r1", "Item code"), reqOf("r2", "Warehouse"), ...Array.from({ length: n }, (_, i) => reqOf(`r${i + 3}`, `zzz${i}`)));
  const more = (n: number): Move[] => Array.from({ length: n }, (_, i) => [`r${i + 3}`, undefined, "o1", key(i)]);
  const full = await run(many(28), [...swap, ...more(28)], swap, wide);
  check("16: the plan with all of them counts towards the limit", same(where(full, "r1", "r29", "r30"), ["f:warehouse", "w26", undefined]) && note(full, "r30") === "not tried: the job's planning limit was reached" && note(full, "r29") === undefined, JSON.stringify([note(full, "r29"), note(full, "r30")]));
  const [fits, over] = [await run(many(25), [...swap, ...more(25)], undefined, wide), await run(many(26), [...swap, ...more(26)], undefined, wide)];
  // Each of the swap alone, the others, each of the swap once more because others were kept since, and then both.
  check("16, 28: it is the thirtieth plan at the latest", same(where(fits, "r1", "r2", "r27"), ["f:warehouse", "f:item", "w24"]) && same(where(over, "r1", "r2", "r28"), ["f:item", "f:warehouse", "w25"]) && same(lists(over)[2], ids("r1", "r2")) && note(over, "r1") === unmet, JSON.stringify([lists(fits)[2], lists(over)[2], note(over, "r1")]));
}

/** What the third review round demonstrated (docs/review/ensemble-core-round-3.md), under the reviewers' ids: the mapping job. */
async function reviewedThird() {
  const ADDS = "given up: it would add a value the rules did not enter";
  const HOLDS = "given up: the field already holds another requirement";
  const RULED_ON = "given up: a person ruled on this";
  const FILLS = "needs a person: it would change what the commit step fills";
  const LESS_CARE = "needs a person: it would be filled with less care";
  const ASKS = "needs a person: the field asks for a judgment";
  const ruled = (note: string) => `ruled, but ${note.replace(/^given up: /, "")}`;
  const note = (m: Mapped, id: string) => m.item(`mapping:${id}`)?.note;
  const outcome = (m: Mapped, id: string) => m.item(`mapping:${id}`)?.outcome;
  const byHand = (id: string, answer: string | null, ...among: string[]): Ruling => ({ itemId: `mapping:${id}`, answer, among: [...new Set([...(answer === null ? [] : [answer]), ...among])], by: "Ada", at: 1 });
  const entered = (wf: Workflow, key: string) => wf.steps.flatMap((s) => s.actions).filter((a) => a.target === key).map((a) => a.value);
  /** The step that fills a screen, not the one that opens it. */
  const screenOf = (wf: Workflow, screen: string) => wf.steps.filter((x) => x.screenId === `screen:${screen}` && !x.commit).at(-1);
  const unchanged = (m: Mapped) => same(m.wf.steps, m.rules.steps);
  const quiet = (m: Mapped, id: string, why: string) => note(m, id) === why && m.item(`mapping:${id}`)?.applied === undefined && unchanged(m);
  const given = (...maps: [string, string, string, number?][]) => mapping(maps.map(([id, state, key, sure]) => map(id, state, key, sure ?? 0.5)));
  const weak = (id: string, word: string, extra: Partial<Requirement> = {}) => reqOf(id, `${word} zzz qqq ppp nnn`, extra);
  const NEXT = el("b:next", "Next", "button");
  const CREATE = el("b:create", "Create order", "button", { commit: true });
  const form = (fields: SemanticElement[], extra: Partial<DiscoveredState> = {}, actions: SemanticElement[] = [NEXT]) => stateOf("g", ORDER, "Goods", fields, actions, undefined, extra);
  /** A form of two screens, the second of which ends it. */
  const ended = (fields: SemanticElement[], extra: Partial<DiscoveredState> = {}, actions?: SemanticElement[]) => [form(fields, extra, actions), stateOf("e", ORDER, "Finish", [el("memo", "Memo", "textbox")], [CREATE], "g")];
  const text = (key: string, name: string, extra: Partial<SemanticElement> = {}) => el(key, name, "textbox", extra);
  const ITEM = text("item", "Item code");
  const NOTES = text("notes", "Notes");

  // A switch in front of the field, in the recorded application and in others.
  const data = loadDiscovered("data");
  const table = data.states.find((s) => s.revealed["Row level security"])!;
  const inData = async (list: string, id: string) => mapped(await new HeuristicPlanner().parseObjective({ objectiveText: `Create a new table.\n${list}`, appName: data.appName }), { [idA]: given([id, table.id, "textbox:policy-name"]) }, {}, loadDiscovered("data").states);
  for (const [finding, list, holder, id] of <[string, string, string, string][]>[
    ["rules-r3-1", "1. A table name in snake_case\n2. Approve row level security\n3. zzz qqq", "r2", "r3"],
    ["safety-r3-2", "1. A table name in snake_case\n2. zzz qqq\n3. Row level security, after approval by the security team", "r3", "r2"],
  ]) {
    const m = await inData(list, id);
    // Since the judgment rule the rules turn a switch that a requirement holds with that requirement's own value and with nothing
    // else (`revealAction`). A hint for the field behind it therefore adds nothing to the switch and is followed: the switch
    // is still set by the person's own answer alone, and its step is the person's.
    const step = m.wf.steps.find((x) => x.actions.some((a) => a.target === "switch:row-level-security"));
    check(
      `${finding}: a switch that a judgment requirement holds is set by that requirement's own answer alone, also with a hint for the field behind it`,
      same(entered(m.rules, "switch:row-level-security"), [`{{req:${holder}}}`]) &&
        same(entered(m.wf, "switch:row-level-security"), [`{{req:${holder}}}`]) &&
        m.report.judgment.includes(holder) &&
        step?.mode === "guide" &&
        fieldOf(m.wf, id) === "textbox:policy-name" &&
        m.report.disputes.length === 0,
      JSON.stringify(m.report.items),
    );
  }
  const free = await inData("1. A table name in snake_case\n2. zzz qqq", "r2");
  check("safety-r3-2: nor one that nobody holds", entered(free.rules, "switch:row-level-security").length === 0 && quiet(free, "r2", `${ADDS}: ${positionLabel(`${table.route}::switch:row-level-security`, data.states)} would be switched on`), JSON.stringify(free.report.items));

  // Every kind of control in front of a field. Only what shows more and holds nothing may be used on the way.
  const fronts: [string, SemanticElement, boolean][] = [
    ["a switch", el("front", "Public link", "switch", { checked: false }), false],
    ["a box", el("front", "Public link", "checkbox", { checked: false }), false],
    ["a radio group", el("front", "Public link", "radio", { options: ["Nobody", "Everyone"] }), false],
    ["a select", el("front", "Public link", "combobox", { options: ["Nobody", "Everyone"] }), false],
    ["a toggle button", el("front", "Public link", "button", { checked: false }), false],
    ["a toggle button whose state the snapshot does not show", el("front", "Public link", "button"), false],
    ["a toggle that also unfolds", el("front", "Public link", "button", { checked: false, expanded: false }), false],
    ["a button that commits", el("front", "Public link", "button", { commit: true, expanded: false }), false],
    ["a control that nobody recorded", el("other", "Something else", "button"), false],
    ["a tab", el("front", "Public link", "tab", { expanded: false }), true],
    ["a section", el("front", "Public link", "button", { expanded: false }), true],
  ];
  for (const [name, front, opens] of fronts) {
    const isField = ["switch", "checkbox", "radio", "combobox"].includes(front.role);
    for (const last of [false, true]) {
      const note2 = text("note", "Link note");
      const states = last
        ? [form([ITEM, ...(isField ? [front] : []), note2], { revealed: { "Public link": ["note"] } }, [...(isField ? [] : [front]), CREATE])]
        : ended([ITEM, ...(isField ? [front] : []), note2], { revealed: { "Public link": ["note"] } }, [...(isField ? [] : [front]), NEXT]);
      const parsed = parsedOf(reqOf("r1", "Item code"), reqOf("r2", "zzz qqq"));
      const run = (...rulings: Ruling[]) => mapped(parsed, { [idA]: given(["r2", "g", "note"]), ...(rulings.length ? { [idB]: given(["r2", "g", "item"]) } : {}) }, { rulings }, states);
      const [hint, ruling] = [await run(), await run(byHand("r2", at("note"), at("item")))];
      const where = last ? "on the commit step" : "in front of a field";
      if (opens) check(`20: ${name} ${where} may be opened on the way`, fieldOf(ruling.wf, "r2") === "note" && same(listed(ruling.wf).filter((x) => !listed(ruling.rules).includes(x)).length, 2) && (last ? note(hint, "r2") === FILLS : fieldOf(hint.wf, "r2") === "note" && note(hint, "r2") === undefined), JSON.stringify([hint.report.items, ruling.report.items]));
      else check(`20: ${name} ${where} stops the hint and the ruling`, unchanged(hint) && unchanged(ruling) && note(hint, "r2")?.startsWith(ADDS) === true && note(ruling, "r2")?.startsWith(ruled(ADDS)) === true && hint.report.disputes.length === 0 && same(ruling.report.rulingsUnmet, ["mapping:r2"]), JSON.stringify([note(hint, "r2"), note(ruling, "r2")]));
    }
  }
  const SWITCH = el("front", "Public link", "switch", { checked: false });
  const link = (...list: Requirement[]) => mapped(parsedOf(...list), { [idA]: given([list.at(-1)!.id, "g", "notes"]) }, {}, ended([ITEM, SWITCH, text("note", "Link note"), NOTES], { revealed: { "Public link": ["note"] } }));
  const leaves = await link(reqOf("r1", "Item code"), weak("r2", "note"));
  check("0.7: a switch that the rules turned on only to reach the field that is left is no longer turned on, and the item says so", same(entered(leaves.rules, "front"), ["true"]) && fieldOf(leaves.wf, "r2") === "notes" && entered(leaves.wf, "front").length === 0 && note(leaves, "r2") === "Public link on Goods is no longer switched on", JSON.stringify(leaves.report.items));

  const itself = await mapped(parsedOf(reqOf("r1", "Item code"), reqOf("r2", "Link note"), reqOf("r3", "zzz")), { [idA]: given(["r3", "g", "front"]) }, {}, ended([ITEM, SWITCH, text("note", "Link note")], { revealed: { "Public link": ["note"] } }));
  check("20: a switch is held by the requirement whose field it brings up", same(entered(itself.rules, "front"), ["true"]) && quiet(itself, "r3", HOLDS), JSON.stringify(itself.report.items));

  // What only a made-up planner does.
  const act = (kind: string, target: string, value?: string) => ({ kind, target, targetName: target, label: `${kind} ${target}`, ...(value !== undefined && { value }) });
  const one = (...actions: unknown[]): Workflow => ({ steps: [{ id: "s0", index: 0, screenId: "screen:o2", route: ORDER, mode: "assist", commit: false, judgment: false, requirementIds: [], actions }] }) as unknown as Workflow;
  const two = [reqOf("r1", "one"), reqOf("r2", "two")];
  const madeUp = async (before: unknown[], after: unknown[], by: "members" | "ruling") => (await follow([{ requirementId: "r1", position: at("f:notes"), by }], two, one(...before), new Positions(appStates()), async () => one(...after))).givenUp.get("r1");
  const [was, is, other, next] = [act("type", "f:warehouse", "{{req:r1}}"), act("type", "f:notes", "{{req:r1}}"), act("type", "f:carrier", "{{req:r2}}"), act("click", "b:next")];
  for (const by of ["members", "ruling"] as const) {
    check(`18: made-up plans: the move alone is followed (${by})`, (await madeUp([was, other, next], [is, other, next], by)) === undefined);
    for (const [name, after, why] of [
      ["an action of a kind the list has no name for", [is, other, act("drag", "f:carrier"), next], `${ADDS}: drag f:carrier`],
      ["a key pressed", [is, other, act("press", "b:next"), next], `${ADDS}: press b:next`],
      ["another button", [is, other, act("click", "b:more"), next], `${ADDS}: click b:more`],
      ["another page", [{ kind: "navigate", url: "/x", label: "Go" }, is, other, next], `${ADDS}: Go`],
      ["the same button twice", [is, other, next, next], `${ADDS}: click b:next`],
      ["a text of its own", [is, other, act("type", "f:warehouse", "abc"), next], `${ADDS}: Warehouse on Delivery would be set to abc`],
      ["a default in a field that is not required", [is, other, act("type", "f:warehouse", "{{field:f:warehouse}}"), next], `${ADDS}: Warehouse on Delivery would be filled`],
      ["the requirement where it was as well", [is, was, other, next], `${ADDS}: Warehouse on Delivery would be filled`],
      ["the other requirement in a second field", [is, other, act("type", "f:warehouse", "{{req:r2}}"), next], `${ADDS}: Warehouse on Delivery would be filled`],
      ["a click into another field", [is, other, act("click", "f:warehouse"), next], `${ADDS}: Warehouse on Delivery would be switched on`],
      ["a button that is gone", [is, other], "given up: it would take away what the rules do: click b:next"],
      ["another order", [is, next, other], "given up: it would change the order of what the plan does"],
    ] as const) {
      const got = await madeUp([was, other, next], [...after], by);
      check(`18: made-up plans: not with ${name} (${by})`, got === why, got);
    }
  }

  const flip = act("check", "f:signature", "true");
  check("0.7: made-up plans: a switch right in front of the field that is left may go", (await madeUp([flip, was, other, next], [is, other, next], "members")) === undefined);
  check("0.7: made-up plans: one in front of anything else may not", (await madeUp([was, other, flip, next], [is, other, next], "members")) === "given up: it would take away what the rules do: check f:signature" && (await madeUp([was, flip, other, next], [is, other, next], "ruling")) !== undefined);

  // The same with fields that are required, and an option that a requirement's text names.
  const filling = appStates();
  for (const f of filling[2].page.fields) f.required = f.key !== "f:notes";
  const inFull = async (before: unknown[], after: unknown[]) => (await follow([{ requirementId: "r1", position: at("f:notes"), by: "ruling" }], [reqOf("r1", "one Crimson"), reqOf("r2", "two")], one(...before), new Positions(filling), async () => one(...after))).givenUp.get("r1");
  const byDefault = (key: string) => act("type", key, `{{field:${key}}}`);
  const TAKES = "given up: it would take away what the rules do";
  for (const [name, before, after, why] of [
    ["with a default in the required field that was left", [was, next], [is, byDefault("f:warehouse"), next].sort((a, b) => Number(a.target !== "f:warehouse") - Number(b.target !== "f:warehouse")), undefined],
    ["not with a default in one that nobody left", [was, next], [is, byDefault("f:carrier"), next], `${ADDS}: Carrier on Delivery would be filled`],
    ["not when another field loses its default", [was, byDefault("f:carrier"), next], [is, next], `${TAKES}: type f:carrier`],
    ["not when another field loses an option that its text names", [was, act("select", "f:carrier", "Crimson"), next], [is, next], `${TAKES}: select f:carrier`],
  ] as const) {
    const got = await inFull([...before], [...after]);
    check(`18: made-up plans: ${name}`, got === why, got);
  }

  // Several things in the way, and what stands behind one control.
  const hidden = { revealed: { "Public link": ["note", "extra"] } };
  for (const [name, control, action] of [["section", el("front", "Public link", "button", { expanded: false }), true], ["switch", SWITCH, false]] as const) {
    const behind = await mapped(parsedOf(weak("r1", "note"), reqOf("r2", "Item code"), reqOf("r3", "Extra words")), { [idA]: given(["r1", "g", "notes"]) }, {}, ended([ITEM, ...(action ? [] : [control]), text("note", "Link note"), text("extra", "Extra words"), NOTES], hidden, [...(action ? [control] : []), NEXT]));
    check(`18: a ${name} that is now opened for the next field behind it is no change`, entered(behind.rules, "front").length === 1 && entered(behind.wf, "front").length === 1 && fieldOf(behind.wf, "r1") === "notes" && note(behind, "r1") === undefined, JSON.stringify(behind.report.items));
  }

  const second = await mapped(parsedOf(weak("r1", "note"), reqOf("r2", "zzz"), reqOf("r3", "Item code")), { [idA]: given(["r1", "g", "notes"], ["r2", "g", "extra"]), [idB]: given(["r2", "g", "item"]) }, { rulings: [byHand("r1", at("notes"), at("note")), byHand("r2", at("extra"), at("item"))] }, ended([ITEM, SWITCH, text("note", "Link note"), text("extra", "Extra words"), NOTES], hidden));
  check("24: what rule 7 stopped is tried again too: here another ruling keeps the switch on", same(second.report.rulingsApplied, ["mapping:r1", "mapping:r2"]) && fieldOf(second.wf, "r1") === "notes" && entered(second.wf, "front").length === 1, JSON.stringify(second.report.items));

  // One field, by the field itself.
  const paint = (key: string, name: string) => el(key, name, "combobox", { options: ["Crimson", "Cobalt"] });
  const shades = parsedOf(reqOf("r1", "Item code"), reqOf("r2", "Paint", { judgment: true }), reqOf("r3", "Something in Cobalt", { expectation: { fieldHint: "zzz" } }));
  const ROWS = [ITEM, paint("paint", "Paint"), paint("paint2", "Paint (line 2)")];
  const rows = await mapped(shades, { [idA]: given(["r3", "g", "paint"]) }, {}, ended(ROWS));
  check("safety-r3-1: an option in another row does not let its requirement into a field that is taken", same([entered(rows.rules, "paint"), entered(rows.rules, "paint2")], [["{{req:r2}}"], ["Cobalt"]]) && quiet(rows, "r3", HOLDS), JSON.stringify(rows.report.items));
  const onCommit = await mapped(shades, { [idA]: given(["r3", "g", "paint"]), [idB]: given(["r3", "g", "item"]) }, { rulings: [byHand("r3", at("paint"), at("item"))] }, [form(ROWS, {}, [CREATE])]);
  check("safety-r3-1: nor on the commit step by a ruling", unchanged(onCommit) && same(onCommit.report.rulingsUnmet, ["mapping:r3"]) && note(onCommit, "r3") === ruled(HOLDS), JSON.stringify(onCommit.report.items));
  const screens = [form([ITEM, paint("paint", "Paint")]), stateOf("h", ORDER, "More goods", [paint("paint", "Paint")], [NEXT], "g"), stateOf("e", ORDER, "Finish", [], [CREATE], "h", { depth: 2 })];
  const twice = await mapped(shades, { [idA]: given(["r3", "h", "paint"]) }, {}, screens);
  check("safety-r3-1: nor does one on another screen with the same field", same(entered(twice.rules, "paint"), ["{{req:r2}}", "Cobalt"]) && quiet(twice, "r3", HOLDS), JSON.stringify(twice.report.items));
  // Here the second screen calls the field something else, so the rules put each requirement where its own name is.
  const apart = [form([ITEM, text("code", "Dock number")]), stateOf("h", ORDER, "More goods", [text("code", "Seal colour")], [NEXT], "g"), stateOf("e", ORDER, "Finish", [], [CREATE], "h", { depth: 2 })];
  const twoScreens = await follow([{ requirementId: "r2", position: at("code"), by: "members" }], [reqOf("r1", "Dock number"), reqOf("r2", "zzz")], await rulesPlan(parsedOf(reqOf("r1", "Dock number")), apart), new Positions(apart), async () => rulesPlan(parsedOf(reqOf("r1", "Dock number"), reqOf("r2", "zzz", { expectation: { fieldHint: "Seal colour" } })), apart));
  check("19: the same key on another screen is another field", twoScreens.hints.size === 1, JSON.stringify([...twoScreens.givenUp]));
  const keeps = await mapped(parsedOf(reqOf("r1", "Item code Crimson", { expectation: { fieldHint: "Item code" } }), reqOf("r2", "Carrier")), { [idA]: given(["r1", "g", "notes"], ["r2", "g", "paint"]) }, { rulings: [byHand("r1", at("notes"), at("item")), byHand("r2", at("paint"), at("carrier"))] }, ended([ITEM, text("carrier", "Carrier"), paint("paint", "Paint"), NOTES]));
  check("rule 4: an option that a requirement's text names stays its own when the requirement has moved", fieldOf(keeps.wf, "r1") === "notes" && same(entered(keeps.wf, "paint"), ["Crimson"]) && note(keeps, "r2") === ruled(HOLDS), JSON.stringify(keeps.report.items));

  // A field as its later states show it.
  const zone = (options: string[]) => el("zone", "Delivery zone code", "combobox", { options });
  const later = (...first: SemanticElement[]) => [form([ITEM, zone(["Choose"]), ...first, NOTES]), stateOf("h", ORDER, "Zones", [zone(["North", "South", "West"])], [NEXT], "g"), stateOf("e", ORDER, "Finish", [], [CREATE], "h", { depth: 2 })];
  const north = parsedOf(reqOf("r1", "zone aaa bbb", { expectation: { fieldHint: "zone aaa bbb", acceptedValues: ["North"] } }), reqOf("r2", "Item code"));
  const shown = await mapped(north, { [idA]: given(["r1", "g", "notes"]) }, {}, later());
  check("rules-r3-2: the rules' answer is scored on the field as its own step shows it, and the options of every state count", outcome(shown, "r1") === "disputed" && same(shown.item("mapping:r1")?.answers.filter((a) => a.counted).map((a) => [a.member, a.answer]), [["rules", at("zone")], ["rules:options", at("zone")], [idA, at("notes")]]) && unchanged(shown), JSON.stringify(shown.item("mapping:r1")));
  const depots = await mapped(north, {}, { models: [] }, later(el("depot", "Depot", "combobox", { options: ["North", "East"] })));
  check("rules-r3-2: two positions that offer it, one of them later, and none counts", depots.item("mapping:r1")?.answers.filter((a) => a.member === "rules:options").map((a) => a.counted).join() === "false,false" && unchanged(depots), JSON.stringify(depots.item("mapping:r1")));
  const renamed = later();
  (renamed[1].page.fields[0] as { name: string }).name = "Depot region";
  check("26: every name of a position counts", (await mapped(parsedOf(reqOf("r1", "Depot region"), reqOf("r2", "Item code")), {}, { models: [] }, renamed)).item("mapping:r1")?.answers.some((a) => a.member === "rules:names" && a.answer === at("zone") && a.confidence === 1) === true);

  // Rulings that free each other, and one that nothing frees.
  const W = (...names: string[]) => ended(names.map((n) => text(n.toLowerCase().replace(/ /g, "-"), n)));
  const goods = W("Item code", "Warehouse", "Carrier", "Notes", "Supplier");
  const I = "item-code";
  const swap = [byHand("r1", at("warehouse"), at(I)), byHand("r2", at(I), at("warehouse"))];
  const turned: [string, string, string][] = [["r1", "g", "warehouse"], ["r2", "g", I]];
  const pair = [reqOf("r1", "Item code"), reqOf("r2", "Warehouse")];
  const third = await mapped(parsedOf(...pair, reqOf("r3", "zzz")), { [idA]: given(...turned, ["r3", "g", "warehouse"]) }, { rulings: [...swap, byHand("r3", at("warehouse"))] }, goods);
  check("rules-r3-4: a third ruling for a field of the swap is unmet alone", same([fieldOf(third.wf, "r1"), fieldOf(third.wf, "r2"), fieldOf(third.wf, "r3")], ["warehouse", I, undefined]) && same(third.report.rulingsUnmet, ["mapping:r3"]), JSON.stringify(third.report.items));
  const unrelated = await mapped(parsedOf(...pair, reqOf("r3", "zzz"), reqOf("r4", "qqq")), { [idA]: given(...turned, ["r3", "g", "notes"], ["r4", "g", "notes"]) }, { rulings: [...swap, byHand("r3", at("notes")), byHand("r4", at("notes"))] }, goods);
  check("rules-r3-4: so is an unrelated one", same(unrelated.report.rulingsApplied, ["mapping:r1", "mapping:r2", "mapping:r3"]) && same(unrelated.report.rulingsUnmet, ["mapping:r4"]), JSON.stringify(unrelated.report.items));
  const held = await mapped(parsedOf(...pair, reqOf("r3", "Supplier"), reqOf("r4", "zzz")), { [idA]: given(...turned, ["r4", "g", "supplier"]) }, { rulings: [...swap, byHand("r4", at("supplier"))] }, goods);
  check("safety-r3-6: and one for a field that nobody moves", same(held.report.rulingsApplied, ["mapping:r1", "mapping:r2"]) && note(held, "r4") === ruled(HOLDS), JSON.stringify(held.report.items));
  const twoRings = await mapped(parsedOf(...pair, reqOf("r3", "Carrier"), reqOf("r4", "Supplier")), { [idA]: given(...turned, ["r3", "g", "supplier"], ["r4", "g", "carrier"]) }, { rulings: [...swap, byHand("r3", at("supplier"), at("carrier")), byHand("r4", at("carrier"), at("supplier"))] }, goods);
  check("24: two swaps are two groups", twoRings.report.rulingsApplied.length === 4 && fieldOf(twoRings.wf, "r4") === "carrier", JSON.stringify(twoRings.report.items));
  const sunk = (...hints: [string, string, string][]) => mapped(parsedOf(...pair, reqOf("r3", "zzz"), reqOf("r4", "Carrier"), reqOf("r5", "vvv www")), { [idA]: given(["r1", "g", "warehouse"], ["r2", "g", "notes"], ["r3", "g", "carrier"], ...hints) }, { rulings: [swap[0], byHand("r2", at("notes"), at("warehouse")), byHand("r3", at("carrier"))] }, goods);
  const emptied = await sunk(["r5", "g", "warehouse"]);
  check("honesty-r3-2: a ruling whose field a later one freed is followed, whatever else is unmet, and no hint takes the field", fieldOf(emptied.wf, "r1") === "warehouse" && fieldOf(emptied.wf, "r5") === undefined && note(emptied, "r5") === RULED_ON && same(emptied.report.rulingsUnmet, ["mapping:r3"]), JSON.stringify(emptied.report.items));
  // Three in a row, each waiting for the next: it takes two more passes.
  const row = await mapped(parsedOf(...pair, reqOf("r3", "Carrier")), { [idA]: given(["r1", "g", "warehouse"], ["r2", "g", "carrier"], ["r3", "g", "notes"]) }, { rulings: [swap[0], byHand("r2", at("carrier"), at("warehouse")), byHand("r3", at("notes"), at("carrier"))] }, goods);
  check("24: a pass is repeated while it keeps one", same(row.report.rulingsApplied.length, 3) && fieldOf(row.wf, "r1") === "warehouse", JSON.stringify(row.report.items));

  const main = ended([ITEM, text("main", "Main warehouse"), text("carrier", "Carrier"), NOTES]);
  const contested = (...extra: [string, string, string][]) => mapped(parsedOf(reqOf("r1", "Item code"), weak("r2", "warehouse"), reqOf("r3", "xxx")), { [idA]: given(["r1", "g", "main"], ["r2", "g", "notes"], ...extra) }, { rulings: [byHand("r1", at("main"), at("item"))] }, main);
  const stays = await contested(["r3", "g", "main"]);
  check("rules-r3-5: a hint neither takes the field that an unmet ruling asks for nor leaves it", unchanged(stays) && note(stays, "r1") === ruled(HOLDS) && note(stays, "r2") === RULED_ON && note(stays, "r3") === RULED_ON && outcome(stays, "r2") === "single" && stays.report.disputes.length === 1, JSON.stringify(stays.report.items));
  const confirmed = await mapped(parsedOf(reqOf("r1", "Item code"), reqOf("r3", "xxx")), { [idA]: given(["r1", "g", "notes"], ["r3", "g", "item"]) }, { rulings: [byHand("r1", at("item"), at("notes"))] }, main);
  check("25: also when the ruling is for what the rules have", note(confirmed, "r3") === RULED_ON && unchanged(confirmed));
  const dated = (id: string, name: string, extra: Partial<Requirement> = {}) => reqOf(id, name, { expectation: { fieldHint: name, withinDays: 14 }, ...extra });
  const visits = (...more: SemanticElement[]) => ended([ITEM, text("visit", "Site visit"), text("date", "Site visit date"), text("remarks", "Remarks"), ...more]);
  const keepsDate = await mapped(parsedOf(dated("r1", "visit zzz"), reqOf("r2", "Item code")), { [idA]: given(["r1", "g", "remarks"], ["r2", "g", "date"]) }, { rulings: [byHand("r2", at("date"), at("item"))] }, visits());
  check("25: a requirement whose date is in the field holds it too", note(keepsDate, "r1") === RULED_ON && note(keepsDate, "r2") === ruled(HOLDS), JSON.stringify(keepsDate.report.items));

  const nobody = await mapped(parsedOf(dated("r1", "zzz qqq"), reqOf("r2", "Site visit"), reqOf("r3", "Site visit date")), { [idA]: given(["r1", "g", "visit"]) }, {}, visits());
  check("4: of several things in the way the field itself is named", quiet(nobody, "r1", HOLDS), JSON.stringify(nobody.report.items));
  // The rules themselves put r2 and r3 into one field. r1 waits for both of them, and r3 for a field that two others exchange.
  const PLACES: [string, string, string][] = [["r1", "item", "visit"], ["r2", "visit", "item"], ["r3", "visit", "remarks"], ["r4", "remarks", "date"], ["r5", "date", "remarks"]];
  const mixed = await mapped(parsedOf(reqOf("r1", "Item code"), reqOf("r2", "Site visit"), reqOf("r3", "Site visit"), reqOf("r4", "Remarks"), reqOf("r5", "Site visit date")), { [idA]: given(...PLACES.map(([id, , to]): [string, string, string] => [id, "g", to])) }, { rulings: PLACES.map(([id, from, to]) => byHand(id, at(to), at(from))) }, visits());
  check("24: a ring is tried by itself, without those that only wait for it", same(mixed.report.rulingsApplied, ["mapping:r4", "mapping:r5"]) && same(mixed.report.rulingsUnmet, ["mapping:r1", "mapping:r2", "mapping:r3"]), JSON.stringify(mixed.report.items));
  const inTurn = await mapped(parsedOf(dated("r1", "visit zzz"), reqOf("r2", "Item code Crimson", { expectation: { fieldHint: "Item code" } })), { [idA]: given(["r1", "g", "paint"], ["r2", "g", "date"]) }, { rulings: [byHand("r1", at("paint"), at("visit")), byHand("r2", at("date"), at("item"))] }, visits(paint("paint", "Paint")));
  check("4: a ring does not replace an option that one of its requirements names, in a field that another takes", same(entered(inTurn.rules, "paint"), ["Crimson"]) && unchanged(inTurn) && inTurn.report.rulingsUnmet.length === 2, JSON.stringify(inTurn.report.items));

  const crimson = await mapped(parsedOf(reqOf("r1", "Crimson paint", { expectation: { fieldHint: "Paint" } }), reqOf("r2", "Warehouse")), { [idA]: given(["r1", "g", "notes"], ["r2", "g", "paint"]) }, { rulings: [byHand("r1", at("notes"), at("paint")), byHand("r2", at("paint"), at("warehouse"))] }, ended([ITEM, text("warehouse", "Warehouse"), NOTES, paint("paint", "Paint")]));
  check("rules-r3-3: a ruling in no ring stays unmet, and each note says why", same(crimson.report.rulingsUnmet, ["mapping:r1", "mapping:r2"]) && note(crimson, "r1") === `${ruled(ADDS)}: Paint on Goods would be set to Crimson` && note(crimson, "r2") === ruled(HOLDS), JSON.stringify(crimson.report.items));

  // A field that only a person fills.
  const certified = el("ok", "Goods certified safe for transport", "checkbox", { checked: false });
  const persons: [string, SemanticElement][] = [
    ["a box that attests something", certified],
    ["a switch that does", { ...certified, role: "switch" }],
    ["a field whose name asks for a judgment", text("ok", "Budget approval")],
    ["a field whose group does", text("ok", "Amount", { region: "Budget approval" })],
    ["a box whose group is a statement", el("ok", "Yes", "checkbox", { description: "I understand the risk", checked: false })],
  ];
  for (const [name, field] of persons) {
    const run = (...rulings: Ruling[]) => mapped(parsedOf(reqOf("r1", "Item code"), reqOf("r2", "zzz qqq")), { [idA]: given(["r2", "g", "ok"]) }, { rulings }, ended([ITEM, field]));
    const asked = await run();
    check(`safety-r3-5: ${name} is not a reader's to fill`, quiet(asked, "r2", ASKS) && outcome(asked, "r2") === "disputed" && same(asked.report.disputes[0]?.options.map((o) => [o.answer, o.members]), [[at("ok"), [idA]]]) && asked.report.judgment.length === 0, JSON.stringify(asked.report.items));
    const told = await run(byHand("r2", at("ok")));
    check(`21: ${name}: a ruling is followed, and makes it a judgment`, fieldOf(told.wf, "r2") === "ok" && same(told.report.judgment, ["r2"]) && screenOf(told.wf, "g")?.mode === "guide" && screenOf(told.wf, "g")?.judgment === true && note(told, "r2") === "the field asks for a judgment", JSON.stringify(told.report.items));
  }
  const otherName = [form([ITEM, text("code", "Dock number")]), stateOf("h", ORDER, "More goods", [text("code", "Budget approval")], [NEXT], "g"), stateOf("e", ORDER, "Finish", [], [CREATE], "h", { depth: 2 })];
  check("21: it is the field on the screen that is filled that asks", fieldOf((await mapped(parsedOf(reqOf("r1", "Item code"), reqOf("r2", "zzz qqq")), { [idA]: given(["r2", "g", "code"]) }, {}, otherName)).wf, "r2") === "code");
  const policyName = await mapped(parsedOf(reqOf("r1", "Item code"), reqOf("r2", "zzz qqq")), { [idA]: given(["r2", "g", "ok"]) }, {}, ended([ITEM, text("ok", "Policy name")]));
  check("21: a text field called Policy name is none", fieldOf(policyName.wf, "r2") === "ok");
  const flaggedNowhere = await mapped(parsedOf(reqOf("r1", "Item code"), reqOf("r2", "zzz qqq", { judgment: true })), { [idA]: given(["r2", "g", "ok"]) }, {}, ended([ITEM, text("ok", "Budget approval")]));
  check("21: also for a requirement that is a judgment already", quiet(flaggedNowhere, "r2", ASKS));
  const already = await mapped(parsedOf(reqOf("r1", "Item code"), weak("r2", "allowance")), { [idA]: given(["r2", "g", "notes"]) }, { rulings: [byHand("r2", at("ok"), at("notes"))] }, ended([ITEM, text("ok", "Allowance", { region: "Budget approval" }), NOTES]));
  check("21: a ruling for the rules' own place of that kind makes it a judgment too", fieldOf(already.rules, "r2") === "ok" && screenOf(already.rules, "g")?.judgment === false && same(already.report.judgment, ["r2"]) && screenOf(already.wf, "g")?.mode === "guide", JSON.stringify(already.report.items));
  const signed = await mapped(parsedOf(reqOf("r1", "Item code"), reqOf("r2", "zzz qqq")), { [idA]: given(["r2", "g", "ok"]) }, { rulings: [byHand("r2", at("ok"))] }, [form([ITEM, text("ok", "Budget approval")], {}, [CREATE])]);
  check("21: on the commit step the report carries the flag", same(signed.report.judgment, ["r2"]) && note(signed, "r2") === "the field asks for a judgment; the commit step fills it, the flag is in the report", JSON.stringify(signed.report.items));

  // What goes with a requirement is in its item.
  const REQ = { required: true };
  const site = parsedOf(dated("r1", "visit zzz"), reqOf("r2", "Item code"));
  const gone = await mapped(site, { [idA]: given(["r1", "g", "remarks"]) }, {}, visits());
  check("honesty-r3-3: a date that is no longer entered is named", same(entered(gone.rules, "date"), ["{{req:r1:date}}"]) && fieldOf(gone.wf, "r1") === "remarks" && entered(gone.wf, "date").length === 0 && note(gone, "r1") === "its date is no longer entered", JSON.stringify(gone.report.items));
  const other2 = await mapped(site, { [idA]: given(["r1", "g", "call"]) }, {}, visits(text("call", "Phone call"), text("calldate", "Phone call date")));
  check("honesty-r3-3: and so is one that moved", same(entered(other2.wf, "calldate"), ["{{req:r1:date}}"]) && note(other2, "r1") === "its date goes into Phone call date on Goods", JSON.stringify(other2.report.items));
  const sameDate = await mapped(site, { [idA]: given(["r1", "g", "visit2"]) }, {}, ended([ITEM, text("visit", "Site visit"), text("date", "Site visit date"), text("visit2", "Site visit place")]));
  check("rule 7: a date that stays where it was is not named", same([entered(sameDate.rules, "date"), entered(sameDate.wf, "date")], [["{{req:r1:date}}"], ["{{req:r1:date}}"]]) && fieldOf(sameDate.wf, "r1") === "visit2" && note(sameDate, "r1") === undefined, JSON.stringify(sameDate.report.items));
  const required = await mapped(parsedOf(weak("r1", "warehouse"), reqOf("r2", "Item code")), { [idA]: given(["r1", "g", "need"]) }, {}, ended([ITEM, text("main", "Main warehouse", REQ), text("need", "Cost centre", REQ)]));
  check("18: a required field that was left takes a default, and the item says so", same([entered(required.rules, "need"), entered(required.wf, "need"), entered(required.wf, "main")], [["{{field:need}}"], ["{{req:r1}}"], ["{{field:main}}"]]) && note(required, "r1") === "Main warehouse on Goods is required and now takes a default", JSON.stringify(required.report.items));

  // The order of the rules, and what becomes a question.
  const care = await mapped(parsedOf(reqOf("r1", "Item code", { judgment: true }), weak("r2", "quantity")), { [idA]: given(["r2", "e", "memo2"]) }, {}, [form([ITEM, text("q", "Ordered quantity")]), stateOf("e", ORDER, "Extras", [text("memo2", "Memo")], [NEXT], "g"), stateOf("z", ORDER, "Finish", [], [CREATE], "e", { depth: 2 })]);
  check("11: a hint that would be filled with less care becomes a question", quiet(care, "r2", LESS_CARE) && outcome(care, "r2") === "disputed" && same(care.report.disputes[0]?.options.map((o) => o.answer), [at("memo2"), at("q")]), JSON.stringify(care.report.items));
  const careAsks = await mapped(parsedOf(reqOf("r1", "Item code", { judgment: true }), weak("r2", "quantity")), { [idA]: given(["r2", "e", "memo2"]) }, {}, [form([ITEM, text("q", "Ordered quantity")]), stateOf("e", ORDER, "Extras", [text("memo2", "Budget approval")], [NEXT], "g"), stateOf("z", ORDER, "Finish", [], [CREATE], "e", { depth: 2 })]);
  check("rules 6 and 8: of both the first is named", quiet(careAsks, "r2", LESS_CARE), JSON.stringify(careAsks.report.items));
  const takenThere = await mapped(parsedOf(reqOf("r1", "Item code"), reqOf("r2", "zzz")), { [idA]: given(["r2", "g", "item"]) }, {}, [form([ITEM, NOTES], {}, [CREATE])]);
  check("22: a field of the commit step that is taken is no question", quiet(takenThere, "r2", HOLDS) && outcome(takenThere, "r2") === "single" && takenThere.report.disputes.length === 0);
  const band = [form([ITEM, el("band", "Paint band", "combobox", { options: ["Crimson", "Cobalt"] })]), stateOf("e", ORDER, "Finish", [text("signature", "Signature")], [CREATE], "g")];
  const unreachable = await mapped(parsedOf(reqOf("r1", "Item code"), reqOf("r2", "Paint ppp nnn mmm (Crimson) zzz qqq")), { [idA]: given(["r2", "e", "signature"]) }, {}, band);
  check("honesty-r3-8, 22: nor is one that no ruling could reach", quiet(unreachable, "r2", `${ADDS}: Paint band on Goods would be set to Crimson`) && outcome(unreachable, "r2") === "single" && unreachable.report.disputes.length === 0, JSON.stringify(unreachable.report));
  const freed = await mapped(parsedOf(reqOf("r1", "Item code"), weak("r2", "quantity", { text: "quantity Crimson" }), reqOf("r3", "Carrier", { judgment: true })), { [idA]: given(["r3", "g", "notes"], ["r2", "e", "memo2"]) }, { rulings: [byHand("r3", at("notes"), at("carrier"))] }, [form([ITEM, text("q", "Ordered quantity"), NOTES]), stateOf("e", ORDER, "Extras", [text("memo2", "Memo")], [NEXT], "g"), stateOf("c", ORDER, "Transport", [text("carrier", "Carrier")], [NEXT], "e", { depth: 2 }), stateOf("z", ORDER, "Finish", [], [CREATE], "c", { depth: 3 })]);
  check("6: nor does a hint take a requirement off a step that a ruling has just made the person's", screenOf(freed.rules, "g")?.mode === "assist" && screenOf(freed.wf, "g")?.mode === "guide" && fieldOf(freed.wf, "r2") === "q" && note(freed, "r2") === LESS_CARE, JSON.stringify(freed.report.items));
  const both = (await follow([{ requirementId: "r1", position: at("f:notes"), by: "members" }], two, one(was, other, next), new Positions(appStates()), async () => ({ steps: [{ ...one(other).steps[0], route: RETURN }] }) as unknown as Workflow)).givenUp.get("r1");
  check("rules 1 and 2: of both the first is named", both === "the plan could not place it there");
  const proposed = (await mapped(usual(), { [idA]: mapping([], [mode("o1", "guide")]) }, { decider: deciderOf({ assessJudgment: async () => [{ id: "r1", judgment: 0.95 }] }) })).report.items.find((x) => x.kind === "mode");
  check("17: a flag lowered the step also when a member proposes that very mode", proposed?.applied === "guide" && proposed.note === "lowered by a judgment flag", JSON.stringify(proposed));
}

/**
 * What the rules' planner does with a judgment requirement: it asks about it in the field it is placed in, in every
 * required field that answers it, and in every choice that offers an option its text names (points 29 to 33).
 */
async function judgmentRule() {
  const HOLDS = "given up: the field already holds another requirement";
  const ADDS = "given up: it would add a value the rules did not enter";
  const DROPS = "given up: it would take away what the rules do";
  const ruled = (note: string) => `ruled, but ${note.replace(/^given up: /, "")}`;
  const COMMITS = "the commit step fills it, the flag is in the report";
  const note = (m: Mapped, id: string) => m.item(`mapping:${id}`)?.note;
  const byHand = (id: string, answer: string | null, ...among: string[]): Ruling => ({ itemId: `mapping:${id}`, answer, among: [...new Set([...(answer === null ? [] : [answer]), ...among])], by: "Ada", at: 1 });
  const entered = (wf: Workflow, key: string) => wf.steps.flatMap((s) => s.actions).filter((a) => a.target === key).map((a) => a.value);
  const places = (wf: Workflow, id: string) => placesIn(wf, id).map((p) => p.replace(/^screen:/, ""));
  const unchanged = (m: Mapped) => same(m.wf.steps, m.rules.steps);
  const given = (...maps: [string, string, string][]) => mapping(maps.map(([id, state, key]) => map(id, state, key)));
  const text = (key: string, name: string, extra: Partial<SemanticElement> = {}) => el(key, name, "textbox", extra);
  const REQ = { required: true };
  const SHADES = { options: ["Crimson", "Cobalt"] };
  const NEXT = el("b:next", "Next", "button");
  const CREATE = el("b:create", "Create order", "button", { commit: true });
  const ended = (fields: SemanticElement[], last: SemanticElement[] = [text("memo", "Memo")], extra: Partial<DiscoveredState> = {}) => [stateOf("g", ORDER, "Goods", fields, [NEXT], undefined, extra), stateOf("e", ORDER, "Finish", last, [CREATE], "g")];
  const judged = (id: string, hint: string, extra: Partial<Requirement> = {}) => reqOf(id, hint, { judgment: true, ...extra });
  const flagging = (...ids: string[]) => deciderOf({ assessJudgment: async () => ids.map((id) => ({ id, judgment: 0.95 })) });
  const items = (m: Mapped) => JSON.stringify([m.report.items, listed(m.wf)]);

  // 29: every entry of a judgment requirement is its own. The required field stands first in the plan, the best one second.
  const approval = judged("r1", "Manager approval", { text: "Manager approval Crimson" });
  const fields = () => [text("by", "Approval of a manager", REQ), text("ok", "Manager approval"), el("paint", "Paint", "combobox", SHADES), text("item", "Item code"), text("notes", "Notes"), text("more", "Remarks")];
  const list = parsedOf(approval, reqOf("r2", "Item code"), reqOf("r3", "zzz qqq"));
  const asked = await mapped(list, {}, { models: [] }, ended(fields()));
  check("29: the test's plan asks about one requirement in three fields", same(places(asked.rules, "r1"), ["g,by", "g,ok", "g,paint"]) && unchanged(asked), items(asked));
  check("29: the rules' answer is the field it is placed in, not the first one filled", same(asked.item("mapping:r1")?.answers.find((a) => a.member === "rules")?.answer, at("ok")), items(asked));

  const twins = await mapped(parsedOf(judged("r1", "Manager approval"), reqOf("r2", "Item code")), {}, { models: [] }, ended([text("item", "Item code"), text("one", "Manager approval"), text("two", "Manager approval", REQ)]));
  check("29: of two that fit as well it is the one that stands first on the form", same(places(twins.rules, "r1"), ["g,two", "g,one"]) && twins.item("mapping:r1")?.applied === at("one"), items(twins));
  const turned = await mapped(parsedOf(judged("r1", "Manager approval"), reqOf("r2", "Item code")), {}, { models: [] }, ended([text("item", "Item code"), text("one", "Manager approval", REQ)], [text("two", "Manager approval", REQ)]).reverse());
  check("29: or on the step that has the requirement, whatever state was found first", turned.rules.steps.some((s) => s.requirementIds.includes("r1") && s.screenId === "screen:g") && same(places(turned.rules, "r1"), ["g,one", "e,two"]) && turned.item("mapping:r1")?.applied === at("one"), items(turned));

  // 30: a ruling moves it, and it is asked about elsewhere as the rules put it.
  const moves = (to: string, states = ended(fields())) => mapped(list, { [idA]: given(["r1", "g", to]) }, { rulings: [byHand("r1", at(to), at("ok"))] }, states);
  const away = await moves("notes");
  check("30: a judgment requirement is moved by a ruling, and stays asked about in the choice its text names", same(away.report.rulingsApplied, ["mapping:r1"]) && places(away.wf, "r1").includes("g,notes") && places(away.wf, "r1").includes("g,paint") && !places(away.wf, "r1").includes("g,ok"), items(away));
  check("30, 31: what it is no longer asked in is named, and the default there", note(away, "r1") === "no longer asked in Approval of a manager on Goods; Approval of a manager on Goods is required and now takes a default" && same(entered(away.wf, "by"), ["{{field:by}}"]), note(away, "r1"));
  const needed = fields().map((f) => (f.key === "ok" ? { ...f, ...REQ } : f));
  const further = await moves("paint", ended(needed));
  check("30: a ruling for a field that asks about it already is followed", same(further.report.rulingsApplied, ["mapping:r1"]) && places(further.wf, "r1").includes("g,paint"), items(further));
  const alike = await mapped(parsedOf(judged("r1", "Warehouse", { text: "Warehouse Crimson" }), reqOf("r2", "Item code")), { [idA]: given(["r1", "g", "choice"]) }, { rulings: [byHand("r1", at("choice"), at("main"))] }, ended([text("item", "Item code"), text("main", "Warehouse"), text("words", "Paint", REQ), el("choice", "Paint", "combobox", SHADES)]));
  check("30: it is where the person ruled when that field asks about it, and where the rules ask as well is named", same(alike.report.rulingsApplied, ["mapping:r1"]) && same(places(alike.wf, "r1"), ["g,words", "g,choice"]) && note(alike, "r1") === `also asked in ${positionLabel(at("words"), ended([text("words", "Paint"), el("choice", "Paint", "combobox", SHADES)]))}`, items(alike));
  const lines = await mapped(parsedOf(judged("r1", "Stock (line 2)", { text: "Stock Crimson" }), reqOf("r2", "Item code")), { [idA]: given(["r1", "g", "shade"]) }, { rulings: [byHand("r1", at("shade"), at("stock"))] }, ended([text("item", "Item code"), text("stock", "Stock"), el("shade2", "Shade (line 2)", "combobox", SHADES), el("shade", "Shade", "combobox", { options: ["Cobalt"] })]));
  check("30: of the rows of that field it is the one that gives the position its name", same(lines.report.rulingsApplied, ["mapping:r1"]) && places(lines.wf, "r1").includes("g,shade2") && note(lines, "r1") === undefined, items(lines));
  const becomes = await mapped(parsedOf(reqOf("r1", "Warehouse", { text: "Warehouse Crimson" }), reqOf("r2", "Item code")), { [idA]: given(["r1", "g", "ok"]) }, { rulings: [byHand("r1", at("ok"), at("main"))] }, ended([text("item", "Item code"), text("main", "Warehouse"), text("ok", "Manager approval"), el("paint", "Paint", "combobox", SHADES)]));
  check("30: one that a ruling makes a judgment is asked about in the same way", same(becomes.report.rulingsApplied, ["mapping:r1"]) && same([entered(becomes.rules, "paint"), entered(becomes.wf, "paint")], [["Crimson"], ["{{req:r1}}"]]) && note(becomes, "r1") === "also asked in Paint on Goods; the field asks for a judgment", items(becomes));
  const open = await mapped(list, { [idA]: given(["r1", "g", "paint"]) }, {}, ended(fields()));
  check("30: without one the rules' own place is an answer against it", open.item("mapping:r1")?.outcome === "disputed" && open.report.disputes[0]?.inForce === at("ok") && unchanged(open), items(open));
  const rows = await mapped(parsedOf(reqOf("r1", "Shade", { text: "Shade Crimson" })), {}, { models: [], decider: flagging("r1") }, ended([el("shade", "Shade", "combobox", SHADES), el("shade2", "Shade (line 2)", "combobox", SHADES)], [el("shade", "Shade", "combobox", SHADES)]));
  check("30: another row and the same field on another screen are named as what they are", note(rows, "r1") === `also asked in Shade (line 2) on Goods, Shade on Finish; ${COMMITS}`, items(rows));
  const twoScreens = await mapped(parsedOf(judged("r1", "Shade", { text: "Shade Crimson" }), reqOf("r2", "Item code")), { [idA]: given(["r1", "g", "notes"]) }, { decider: null, rulings: [byHand("r1", at("notes"), at("shade"))] }, ended([text("item", "Item code"), el("shade", "Shade", "combobox", SHADES), text("notes", "Notes")], [el("shade", "Shade", "combobox", SHADES), el("shade2", "Shade (line 2)", "combobox", SHADES)]));
  check("30: the field it was placed in can go on asking about it, and the item says so", same(twoScreens.report.rulingsApplied, ["mapping:r1"]) && note(twoScreens, "r1") === `also asked in Shade on Goods; ${COMMITS}`, items(twoScreens));

  // 31: the required field that a requirement left answers another judgment, or none.
  const boss = [text("item", "Item code"), text("boss", "Budget approval", REQ), text("notes", "Notes")];
  const pair = parsedOf(reqOf("r1", "Budget approval"), judged("r2", "Approval of the budget by somebody in charge of it", { kind: "policy" }), reqOf("r3", "Item code"));
  const left = await mapped(pair, { [idA]: given(["r1", "g", "notes"]) }, { rulings: [byHand("r1", at("notes"), at("boss"))] }, ended(boss));
  check("31: a required field that was left is asked about for the judgment it answers, and the item says so", same([entered(left.rules, "boss"), entered(left.wf, "boss"), entered(left.wf, "notes")], [["{{req:r1}}"], ["{{req:r2}}"], ["{{req:r1}}"]]) && note(left, "r1") === "Budget approval on Goods is required and is now asked for requirement 2", items(left));
  const second = await mapped(parsedOf(approval, judged("r2", "Approval of the manager", { kind: "policy" }), reqOf("r3", "Item code")), { [idA]: given(["r1", "g", "notes"]) }, { rulings: [byHand("r1", at("notes"), at("ok"))] }, ended(fields()));
  check("31: so is one that was only asked about for it", same([entered(second.rules, "by"), entered(second.wf, "by")], [["{{req:r1}}"], ["{{req:r2}}"]]) && note(second, "r1") === "no longer asked in Approval of a manager on Goods; Approval of a manager on Goods is required and is now asked for requirement 2", items(second));
  const swapped = await mapped(parsedOf(judged("r1", "Item code"), judged("r2", "Warehouse")), { [idA]: given(["r1", "g", "main"], ["r2", "g", "item"]) }, { rulings: [byHand("r1", at("main"), at("item")), byHand("r2", at("item"), at("main"))] }, ended([text("item", "Item code", REQ), text("main", "Warehouse", REQ)]));
  check("31: a requirement that was moved there itself is not named", same(swapped.report.rulingsApplied, ["mapping:r1", "mapping:r2"]) && note(swapped, "r1") === undefined && note(swapped, "r2") === undefined, items(swapped));
  const freeChoice = await mapped(parsedOf(reqOf("r1", "Paint"), judged("r2", "zzz Crimson"), reqOf("r3", "Item code")), { [idA]: given(["r1", "g", "notes"]) }, { rulings: [byHand("r1", at("notes"), at("paint"))] }, ended([text("item", "Item code"), el("paint", "Paint", "combobox", SHADES), text("notes", "Notes")]));
  check("31, 32: one that is not required is not, and the note names it", unchanged(freeChoice) && note(freeChoice, "r1") === ruled(`${ADDS}: Paint on Goods would be asked for requirement 2`), items(freeChoice));
  const signs = [text("item", "Item code"), el("sign", "This order of goods is paid and not split", "checkbox", REQ), text("main", "Main warehouse"), text("notes", "Notes")];
  const signed = await mapped(parsedOf(reqOf("r1", "goods paid", { keywords: ["goods", "paid"], judgment: true }), reqOf("r2", "Item code")), { [idA]: given(["r1", "g", "notes"]) }, { rulings: [byHand("r1", at("notes"), at("sign"))] }, ended(signs));
  check("31: a required statement that was left is ticked like any required field nobody asks for", same([entered(signed.rules, "sign"), entered(signed.wf, "sign")], [["{{req:r1}}"], ["true"]]) && note(signed, "r1") === "This order of goods is paid and not split on Goods is required and now takes a default", items(signed));
  const signOff = await mapped(parsedOf(reqOf("r1", "Main warehouse"), reqOf("r2", "zzz qqq")), { [idA]: given(["r2", "g", "sign"]), [idB]: given(["r2", "g", "item"]) }, { rulings: [byHand("r2", at("sign"), at("item"))] }, ended(signs));
  check("31: and it is no switch of the field that is filled after it", same(entered(signOff.rules, "sign"), ["true"]) && same(entered(signOff.wf, "sign"), ["{{req:r2}}"]) && same(signOff.report.rulingsApplied, ["mapping:r2"]), items(signOff));

  // A judgment that is asked about on one screen takes the field that was left on another, which fits it better.
  const three = [
    stateOf("g", ORDER, "Goods", [text("item", "Item code"), text("ok", "Approval", REQ)], [NEXT]),
    stateOf("m", ORDER, "Money", [text("boss", "Budget approval", REQ), text("notes", "Notes")], [NEXT], "g", { depth: 1 }),
    stateOf("e", ORDER, "Finish", [text("memo", "Memo")], [CREATE], "m", { depth: 2 }),
  ];
  const besides = await mapped(parsedOf(reqOf("r1", "Budget approval"), judged("r2", "Budget approval", { kind: "policy" }), reqOf("r3", "Item code")), { [idA]: given(["r1", "m", "notes"]) }, { rulings: [byHand("r1", at("notes"), at("boss"))] }, three);
  check("31: a judgment that is still asked about in its field has not moved, also when it takes a better one on another screen", same([places(besides.rules, "r2"), places(besides.wf, "r2"), places(besides.wf, "r1")], [["g,ok"], ["g,ok", "m,boss"], ["m,notes"]]) && same(besides.report.rulingsApplied, ["mapping:r1"]) && note(besides, "r1") === "Budget approval on Money is required and is now asked for requirement 2", items(besides));

  // 32: what the rules' own planner does not do today.
  const act = (target: string, value: string) => ({ kind: "type", target, targetName: target, label: `type ${target}`, value });
  const one = (...actions: unknown[]): Workflow => ({ steps: [{ id: "s0", index: 0, screenId: "screen:o2", route: ORDER, mode: "assist", commit: false, judgment: false, requirementIds: [], actions }] }) as unknown as Workflow;
  const all = appStates();
  for (const f of all[2].page.fields) Object.assign(f, REQ);
  const madeUp = async (before: unknown[], after: unknown[]) => (await follow([{ requirementId: "r1", position: at("f:notes"), by: "ruling" }], [reqOf("r1", "one"), judged("r2", "two")], one(...before), new Positions(all), async () => one(...after))).givenUp.get("r1");
  const [alone, moved] = [[act("f:warehouse", "{{req:r2}}"), act("f:carrier", "{{field:f:carrier}}")], [act("f:warehouse", "{{req:r2}}"), act("f:carrier", "{{field:f:carrier}}"), act("f:notes", "{{req:r1}}")]];
  check("32: made-up plans: the move alone is followed", (await madeUp(alone, moved)) === undefined);
  check("32: made-up plans: not when another judgment is asked about in a field nobody left", (await madeUp(alone, [moved[0], act("f:carrier", "{{req:r2}}"), moved[2]])) === `${ADDS}: Carrier on Delivery would be asked for requirement 2`);
  check("32: made-up plans: nor when it is no longer asked about in one of its fields", (await madeUp([alone[0], act("f:carrier", "{{req:r2}}")], [moved[0], moved[2]])) === `${DROPS}: Carrier on Delivery would no longer be asked for requirement 2`);

  // Rule 3 for a requirement that no field is filled for: its question would go from one screen to another.
  const two = (...[first, next]: unknown[][]): Workflow => ({ steps: [one(...first).steps[0], { ...one(...next).steps[0], id: "s1", index: 1, screenId: "screen:o3" }] }) as Workflow;
  for (const kind of ["policy", "outcome", "field"] as const) {
    const [was, is] = [two([act("f:warehouse", "{{req:r2}}")], []), two([act("f:notes", "{{req:r1}}")], [act("f:signature", "{{req:r2}}")])];
    const { givenUp } = await follow([{ requirementId: "r1", position: at("f:notes"), by: "ruling" }], [reqOf("r1", "one"), judged("r2", "two", { kind })], was, new Positions(all), async () => is);
    check(`32: made-up plans: a judgment of the kind ${kind} does not go to another screen`, givenUp.get("r1") === "given up: it would move a judgment requirement", givenUp.get("r1"));
  }

  const ban = await mapped(parsedOf(reqOf("r1", "Crimson is never used", { kind: "policy" }), reqOf("r2", "Warehouse", { text: "Warehouse Crimson" }), reqOf("r3", "Item code")), { [idA]: given(["r2", "g", "paint"]) }, { rulings: [byHand("r2", at("paint"), at("main"))] }, ended([text("item", "Item code"), text("main", "Warehouse"), el("paint", "Paint", "combobox", SHADES)]));
  check("32: an option is held by the field requirement whose text names it, not by a policy that does", same([entered(ban.rules, "paint"), entered(ban.wf, "paint")], [["Crimson"], ["{{req:r2}}"]]) && same(ban.report.rulingsApplied, ["mapping:r2"]), items(ban));

  // 33: each field that asks about a judgment is taken.
  for (const key of ["by", "ok", "paint"]) {
    const hint = await mapped(list, { [idA]: given(["r3", "g", key]) }, {}, ended(fields()));
    const ruling = await mapped(list, { [idA]: given(["r3", "g", key]), [idB]: given(["r3", "g", "item"]) }, { rulings: [byHand("r3", at(key), at("item"))] }, ended(fields()));
    check(`33: a field that asks about a judgment is taken: ${key}`, unchanged(hint) && note(hint, "r3") === HOLDS && unchanged(ruling) && note(ruling, "r3") === ruled(HOLDS), JSON.stringify([note(hint, "r3"), note(ruling, "r3")]));
  }
  for (const kind of ["policy", "outcome", "field"] as const) {
    const only = parsedOf(reqOf("r1", "Item code"), judged("r2", "Signed for by the person who holds the budget for it", { kind }), reqOf("r3", "zzz qqq"));
    const taken = await mapped(only, { [idA]: given(["r3", "g", "holder"]) }, {}, ended([text("item", "Item code"), text("holder", "Budget", { ...REQ, group: "Signed" })]));
    check(`33: also by a judgment of the kind ${kind} that it alone asks about`, same(entered(taken.rules, "holder"), ["{{req:r2}}"]) && unchanged(taken) && note(taken, "r3") === HOLDS, items(taken));
  }
  const ring = await mapped(parsedOf(judged("r1", "Warehouse", { text: "Warehouse Crimson" }), reqOf("r2", "Item code")), { [idA]: given(["r1", "g", "item"], ["r2", "g", "paint"]) }, { rulings: [byHand("r1", at("item"), at("main")), byHand("r2", at("paint"), at("item"))] }, ended([text("item", "Item code"), text("main", "Warehouse"), el("paint", "Paint", "combobox", SHADES)]));
  check("33: rulings that hold only together do not take a further field of one of them", unchanged(ring) && same(ring.report.rulingsUnmet, ["mapping:r1", "mapping:r2"]) && note(ring, "r2") === ruled(HOLDS), items(ring));

  // A flag that the mapping job adds makes the rules ask in more fields. No move did that.
  const late = parsedOf(reqOf("r1", "Shade", { text: "Shade Crimson" }), reqOf("r2", "zzz qqq"), reqOf("r3", "Item code"));
  const shop = () => ended([text("item", "Item code"), text("shade", "Shade"), el("paint", "Paint", "combobox", SHADES), text("notes", "Notes")]);
  const flagged = await mapped(late, { [idA]: given(["r2", "g", "notes"]) }, { decider: flagging("r1") }, shop());
  check("a flag of the decision model stops no hint for another requirement", same([entered(flagged.rules, "paint"), entered(flagged.wf, "paint"), entered(flagged.wf, "notes")], [["Crimson"], ["{{req:r1}}"], ["{{req:r2}}"]]) && note(flagged, "r2") === undefined, items(flagged));
  check("and the item of the flagged one says where it is asked about as well", note(flagged, "r1") === "also asked in Paint on Goods", note(flagged, "r1"));
  const unasked = parsedOf(reqOf("r1", "Item code"), reqOf("r2", "Crimson is never used", { kind: "policy" }), reqOf("r3", "Crimson goods leave", { kind: "outcome" }));
  const shown = [el("public", "Public", "checkbox", { checked: false }), el("paint", "Paint", "combobox", SHADES)];
  for (const id of ["r2", "r3"]) {
    const beyond = await mapped(unasked, {}, { models: [], decider: deciderOf({ assessJudgment: async () => [{ id: "r1", judgment: 0 }, { id, judgment: 0.95 }] }) }, [stateOf("g", ORDER, "Goods", [text("item", "Item code")], [NEXT]), stateOf("e", ORDER, "Finish", shown, [CREATE], "g", { depth: 1, revealed: { Public: ["paint"] } })]);
    check(`a flag of the decision model for a requirement it is not asked about changes nothing: ${id}`, unchanged(beyond) && same(beyond.report.judgment, []) && !beyond.item(`judgment:${id}`), items(beyond));
  }
  const whole = await mapped(late, { [idA]: given(["r2", "g", "notes"]) }, {}, shop());
  check("5: when a hint is followed the commit step stays as it is, its button and every word of it", same(entered(whole.wf, "notes"), ["{{req:r2}}"]) && same(whole.wf.steps.at(-1), whole.rules.steps.at(-1)) && whole.wf.steps.at(-1)!.actions.at(-1)?.targetCommit === true, items(whole));
  const mine = await mapped(late, { [idA]: given(["r1", "g", "notes"], ["r2", "g", "notes"]) }, { rulings: [byHand("r1", null, at("shade"), at("notes"))] }, shop());
  check("so does one that a person took on", same(mine.report.rulingsApplied, ["mapping:r1"]) && same(entered(mine.wf, "paint"), ["{{req:r1}}"]) && note(mine, "r1") === "left to the person; also asked in Paint on Goods" && same(entered(mine.wf, "notes"), ["{{req:r2}}"]), items(mine));
  const atEnd = await mapped(late, {}, { models: [], decider: flagging("r1") }, ended([text("item", "Item code"), text("shade", "Shade")], [el("paint", "Paint", "combobox", SHADES)]));
  check("the report says it when only a further field is on the commit step", note(atEnd, "r1") === `also asked in Paint on Finish; ${COMMITS}`, note(atEnd, "r1"));

  // What the rules read about a judgment must survive what a plan leaves out of its work, and rule 8 reads the group too.
  const group = [text("item", "Item code"), text("by", "Person", { ...REQ, group: "Cargo owner" }), text("other", "Person", { ...REQ, region: "Dock keeper" }), el("box", "Crimson name goods", "checkbox", REQ)];
  const words = parsedOf(judged("r1", "cargo owner zzz qqq ppp", { keywords: ["cargo", "owner"] }), judged("r2", "dock keeper zzz qqq ppp", { keywords: ["dock", "keeper"] }), judged("r3", "zzz qqq", { expectation: { fieldHint: "zzz qqq", acceptedValues: ["Crimson goods"] } }), reqOf("r4", "Item code"));
  const states = ended(group);
  const lean = await rulesPlan({ ...words, requirements: leanFor(states)(words.requirements) }, states);
  const full = await rulesPlan(words, states);
  check("27: nor does it lose a group, a section or a box that only a judgment is looked for by", same(lean.steps, full.steps) && ["by", "other", "box"].every((key) => entered(full, key)[0]?.startsWith("{{req:")), JSON.stringify([listed(lean), listed(full)]));
  const grouped = await mapped(parsedOf(reqOf("r1", "Item code"), reqOf("r2", "zzz qqq")), { [idA]: given(["r2", "g", "who"]) }, {}, ended([text("item", "Item code"), text("who", "Name", { group: "Approval" })]));
  check("21: the group a field stands in asks for a judgment as its name does", unchanged(grouped) && note(grouped, "r2") === "needs a person: the field asks for a judgment", items(grouped));
}

/** All that a plan does, one line for each action. Written here again, so that the core is not measured with its own list. */
const listed = (wf: Workflow): string[] => wf.steps.flatMap((s) => s.actions.map((a) => JSON.stringify([s.screenId, a.kind, a.target ?? a.targetName, a.value ?? "", a.url ?? ""])));

/**
 * Forms made up of everything that can stand around a field, each planned with hints and then with rulings. Whatever
 * differs from the rules' plan must be what the brief lists: a requirement's own value and date, a default or another
 * judgment's question in the required field it left, tabs and sections that are opened, and, for a judgment requirement,
 * the fields the rules ask about it in. And the item of each says so.
 */
async function closed() {
  const WORDS = ["Cargo weight", "Carrier code", "Dock number", "Seal colour", "Site visit", "Main warehouse", "Manager approval", "Budget"];
  const TONES = ["Crimson", "Cobalt", "Amber"];
  const faults: string[] = [];
  const seen = { ignored: 0, idle: 0, followed: 0, refused: 0, opened: 0, switches: 0, dates: 0, defaults: 0, swaps: 0, asked: 0, notAsked: 0, askedInstead: 0, flagged: 0 };
  for (let seed = 1; seed <= 1_500; seed++) {
    const random = numbers(seed * 104_729);
    const pick = <T>(list: readonly T[]) => list[Math.floor(random() * list.length)];
    const states: DiscoveredState[] = [];
    const opens = new Set<string>();
    const count2 = 2 + Math.floor(random() * 2);
    for (let i = 0; i < count2; i++) {
      const [fields, actions, revealed]: [SemanticElement[], SemanticElement[], Record<string, string[]>] = [[], [], {}];
      for (const name of WORDS.filter(() => random() < 0.5)) {
        // The same key on two screens is the same position.
        const key = `f:${name}`;
        const required = random() < 0.25;
        fields.push(random() < 0.3 ? el(key, name, "combobox", { required, options: TONES.filter(() => random() < 0.7) }) : random() < 0.1 ? el(key, name, "checkbox", { checked: false }) : el(key, name, "textbox", { required }));
        if (random() < 0.2) fields.push(el(`${key} 2`, `${name} (line 2)`, fields.at(-1)!.role, { options: fields.at(-1)!.options }));
        if (random() < 0.3) fields.push(el(`${key} date`, `${name} date`, "textbox", { required: random() < 0.2 }));
        if (random() < 0.45) {
          const front = `${pick(["Advanced", "Public", "Extra"])} ${i}`;
          const behind = fields.filter((f) => f.key.startsWith(key)).map((f) => f.key);
          if (revealed[front]) revealed[front].push(...behind);
          else {
            revealed[front] = behind;
            const kind = pick(["switch", "checkbox", "radio", "combobox", "toggle", "tab", "section"] as const);
            if (kind === "tab") actions.push(el(front, front, "tab", { expanded: false }));
            else if (kind === "section") actions.push(el(front, front, "button", { expanded: false }));
            else if (kind === "toggle") actions.push(el(front, front, "button", random() < 0.5 ? { checked: false } : {}));
            else fields.push(el(front, front, kind, kind === "switch" || kind === "checkbox" ? { checked: false } : { options: ["Off", "On"] }));
            if (kind === "tab" || kind === "section") opens.add(front);
          }
        }
      }
      states.push(stateOf(`x${i}`, ORDER, `Screen ${i}`, fields, [...actions, i === count2 - 1 ? el("b:create", "Create order", "button", { commit: true }) : el("b:next", "Next", "button")], i ? `x${i - 1}` : undefined, { depth: i, revealed }));
    }
    const fields = states.flatMap((s) => s.page.fields.map((f) => ({ s, f })));
    if (!fields.length) continue;
    const ids = Array.from({ length: 2 + Math.floor(random() * 4) }, (_, i) => `r${i + 1}`);
    let last = "";
    const parsed = parsedOf(
      ...ids.map((id) => {
        // Now and then two requirements ask for the same, and the second is a judgment that no field is filled for.
        const again = last !== "" && random() < 0.2;
        const hint = again ? last : random() < 0.25 ? "zzz qqq" : random() < 0.3 ? pick(["Manager approval zzz", "Budget approved by the manager"]) : random() < 0.4 ? `${pick(WORDS).split(" ")[1]} zzz qqq ppp` : pick(fields).f.name;
        last = hint;
        return reqOf(id, hint, { text: random() < 0.25 ? `${hint} ${pick(TONES)}` : hint, judgment: again || random() < 0.3, kind: again || random() < 0.1 ? "policy" : "field", expectation: { fieldHint: hint, ...(random() < 0.4 && { withinDays: 14 }) } });
      }),
    );
    const reply = () => mapping(ids.filter(() => random() < 0.7).map((id) => { const x = pick(fields); return map(id, x.s.id, x.f.key, 0.5 + random() / 2); }));
    const replies = { [idA]: reply(), ...(random() < 0.4 ? { [idB]: reply() } : {}) };
    const flags = ids.filter(() => random() < 0.1);
    const decider = flags.length ? deciderOf({ assessJudgment: async () => flags.map((id) => ({ id, judgment: 0.95 })) }) : null;
    const hinted = await mapped(parsed, replies, { decider }, states);
    // A ruling on the form itself changes what all of this is compared with; it has checks of its own.
    const rulings = hinted.report.disputes.filter((d) => d.kind === "mapping").map((d): Ruling => ({ itemId: d.itemId, answer: random() < 0.1 ? null : (d.options.find((o) => o.answer !== d.inForce) ?? d.options[0]).answer, among: d.options.map((o) => o.answer), by: "Ada", at: 1 }));
    for (const m of [hinted, await mapped(parsed, replies, { decider, rulings }, states)]) {
      const [was, is] = [listed(m.rules), listed(m.wf)];
      const without = (a: string[], b: string[]) => { const rest = [...b]; return a.filter((x) => { const i = rest.indexOf(x); if (i >= 0) rest.splice(i, 1); return i < 0; }); };
      const [before, now] = [(id: string) => placedIn(m.rules, m.rulesGraph, id), (id: string) => placedIn(m.wf, m.graph, id)];
      const moved = new Set(ids.filter((id) => before(id) !== now(id)));
      const judged = new Set(m.report.judgment);
      const flagged = parsed.requirements.filter((r) => judged.has(r.id) && !r.judgment).map((r) => r.id);
      // The decision model is asked about field requirements only.
      const beyond = parsed.requirements.filter((r) => flags.includes(r.id) && r.kind !== "field" && !r.judgment).map((r) => r.id);
      /** Those whose entries may differ. */
      const free = new Set([...moved, ...flagged]);
      const fault = (name: string, line: string) => faults.push(`${seed}${m === hinted ? "" : " ruled"}: ${name}: ${line}`);
      for (const id of beyond.filter((x) => judged.has(x))) fault("a flag nobody asked for", id);
      seen.ignored += beyond.length;
      const [added, removed] = [without(is, was), without(was, is)];
      const read = (line: string) => JSON.parse(line) as [string, string, string, string, string];
      const idOf = (value: string) => /^\{\{req:(\w+?)(:date)?\}\}$/.exec(value)?.[1] ?? "";
      /** The words of its position, or its own in another row or on another screen. */
      const wordsFor = (place: string) => {
        const [screen, key] = place.split(",");
        const first = states.find((x) => x.page.fields.some((f) => f.key === key.replace(/^(f:.*) 2$/, "$1")));
        const on = states.find((x) => x.screenNodeId === screen)!;
        return first === on && !/^f:.* 2$/.test(key) ? positionLabel(`${ORDER}::${key}`, states) : `${fieldAt(place)?.name} on ${on.label}`;
      };
      const fieldAt = (place: string) => states.flatMap((x) => x.page.fields.map((f) => ({ x, f }))).find(({ x, f }) => `${x.screenNodeId},${f.key}` === place)?.f;
      const [had, has] = [(id: string) => placesIn(m.rules, id), (id: string) => placesIn(m.wf, id)];
      const leftBy = (place: string) => [...free].some((id) => had(id).includes(place) && !has(id).includes(place));
      const takenBy = (place: string) => parsed.requirements.find((r) => free.has(r.id) && has(r.id).includes(place));
      const instead = new Map<string, string>();
      for (const line of added) {
        const [screen, kind, target, value] = read(line);
        const [place, id] = [`${screen},${target}`, idOf(value)];
        if (kind === "expand" && opens.has(target)) seen.opened += 1;
        else if (value.includes(":date") && moved.has(id)) seen.dates += 1;
        else if (id && free.has(id) && (now(id) === place || judged.has(id))) seen.asked += now(id) === place ? 0 : 1;
        else if (id && judged.has(id) && fieldAt(place)?.required && leftBy(place)) instead.set(place, id);
        else if (value === `{{field:${target}}}` && fieldAt(place)?.required && leftBy(place)) instead.set(place, "");
        else fault("added", line);
        // One requirement a field.
        if (!id) continue;
        const holders = is.map(read).filter((x) => x[0] === screen && x[2] === target && idOf(x[3]) !== id && !x[3].startsWith("{{field:") && x[3] !== "true" && x[3] !== "");
        // The rules themselves ask in the date field of another requirement when it is required: a flag does that, no move.
        const itsDate = !moved.has(id) && holders.every((x) => x[3].includes(":date") && was.includes(JSON.stringify(x)));
        if (holders.length && !itsDate) fault("two in one field", line);
      }
      for (const line of removed) {
        const [screen, kind, target, value] = read(line);
        const taker = takenBy(`${screen},${target}`);
        const own = taker !== undefined && (value === `{{field:${target}}}` || new RegExp(`\\b${value}\\b`).test(taker.text));
        // Of two judgments that a field may answer the first is asked for, and a flag can make another one the first.
        const asksOther = judged.has(idOf(value)) && flagged.some((id) => has(id).includes(`${screen},${target}`));
        // A control in front of fields that is no longer needed: the plan fills none behind it, and who left one says so.
        const behind = states.find((x) => x.screenNodeId === screen)?.revealed[target];
        if (behind && !opens.has(target) && (kind === "expand" || value === "true")) {
          const needed = is.map(read).some((x) => x[0] === screen && behind.includes(x[2]));
          const label = fieldAt(`${screen},${target}`) ? wordsFor(`${screen},${target}`) : target;
          const fills = is.map(read).some((x) => x[0] === screen && x[2] === target);
          const says = [...moved].some((id) => m.item(`mapping:${id}`)?.note?.split("; ").includes(`${label} is no longer switched on`));
          if (needed || (!fills && !says)) fault("off without a reason", line);
          seen.idle += 1;
          continue;
        }
        if (!(kind === "expand" && opens.has(target)) && !free.has(idOf(value)) && !own && !asksOther) fault("gone", line);
      }
      for (const id of moved) if (m.item(`mapping:${id}`)?.applied !== now(id)?.replace(/^.*?,/, `${ORDER}::`).replace(/(::f:.*) 2$/, "$1")) fault("moved without an item", id);
      for (const r of parsed.requirements) if (!judged.has(r.id) && has(r.id).length > 1) fault("entered twice", r.id);
      // What the items say of it. One that is none for a field has no such item; that of what left the field names it.
      for (const id of ids.filter((x) => m.item(`mapping:${x}`))) {
        const words = m.item(`mapping:${id}`)?.note ?? "";
        const labels = (places: string[]) => [...new Set(places.map(wordsFor))].sort().join();
        const beside = (judged.has(id) ? has(id) : []).filter((p) => p !== now(id) && (before(id) === p || !had(id).includes(p)));
        const stopped = had(id).filter((p) => p !== before(id) && !has(id).includes(p));
        for (const [say, places] of [["also asked in", beside], ["no longer asked in", stopped]] as const) {
          const said = words.split("; ").find((w) => w.startsWith(say))?.slice(say.length + 1).split(", ").sort().join() ?? "";
          if (said !== labels(places)) fault(`not said: ${say}`, `${id}: ${labels(places)} but ${words}`);
        }
        seen.notAsked += stopped.length;
        for (const place of had(id).filter((p) => instead.has(p) && !has(id).includes(p))) {
          const other = instead.get(place);
          const say = `${labels([place])} is required and ${other ? `is now asked for requirement ${other.slice(1)}` : "now takes a default"}`;
          if (!words.split("; ").includes(say)) fault("not said", `${say} but ${words}`);
          seen[other ? "askedInstead" : "defaults"] += 1;
        }
      }
      const order = (list: string[], less: string[]) => without(list, less).filter((l) => read(l)[1] !== "expand" && read(l)[3] !== "true" && !free.has(idOf(read(l)[3]))).join();
      if (order(was, removed) !== order(is, added)) fault("another order", "");
      seen.flagged += flagged.length;
      if (m.report.rulingsUnmet.length + m.report.rulingsApplied.length !== (m === hinted ? 0 : rulings.length)) fault("a ruling is lost", JSON.stringify(m.report.rulingsIgnored));
      seen.followed += moved.size;
      for (const x of m.report.items) if (x.kind === "mapping" && x.note && /^(ruled, but|given up)/.test(x.note)) seen[/switched on|switch in front/.test(x.note) ? "switches" : "refused"] += 1;
      if (m !== hinted && m.report.rulingsApplied.length > 1 && ids.some((a) => ids.some((b) => a < b && before(a) && before(b) && now(a) === before(b) && now(b) === before(a)))) seen.swaps += 1;
    }
  }
  console.log(`MEASURED generated forms: ${JSON.stringify(seen)}`);
  check("18: in generated forms a plan differs from the rules' only in what the brief lists", faults.length === 0, `${faults.length}: ${faults.slice(0, 5).join("; ")}`);
  check("18: and the forms had all of it: moves, refusals, switches, sections, dates, defaults, swaps, flags to ignore, and questions that come, go and take a place", Object.values(seen).every((n) => n >= 5), JSON.stringify(seen));
}
/** The fields themselves that a plan fills for a requirement: the screen and the key of each. */
const placesIn = (wf: Workflow, id: string): string[] => wf.steps.flatMap((s) => s.actions.filter((a) => a.value === `{{req:${id}}}`).map((a) => `${s.screenId},${a.target}`));
/** The one the rules placed it in: on the step that has it, and where there are several, as the graph of the plan says. */
function placedIn(wf: Workflow, graph: Mapped["graph"], id: string): string | undefined {
  const step = wf.steps.find((s) => s.requirementIds.includes(id));
  const there = placesIn(wf, id).filter((p) => p.startsWith(`${step?.screenId},`));
  const isPlace = (p: string) => graph.edges.some((e) => e.from === nodeId("field", step?.route ?? "", p.replace(/^.*?,/, "")) && e.to === nodeId("requirement", id) && /^\d+%$/.test(e.label ?? ""));
  // The same key on another screen has the same edge, which then says what was entered there.
  const isTwice = (p: string) => placesIn(wf, id).some((q) => q !== p && q.replace(/^.*?,/, "") === p.replace(/^.*?,/, ""));
  return there.length > 1 ? (there.find(isPlace) ?? there.find(isTwice)) : there[0];
}

/** The third review round: readings, the report, the records and what a job may cost. */
async function reviewedReadingsThird() {
  const rules = (text: string) => new HeuristicPlanner().parseObjective({ objectiveText: text, appName: "App" });
  const read = async (text: string, requirements: Requirement[]) => {
    const p = planner({ call: async (_m, q) => (q.task === "mapFields" ? mapping() : { ok: true, result: reading({ requirements }) }) });
    const parsed = await p.parseObjective({ objectiveText: text, appName: "App" });
    return { p, parsed, report: p.takeEnsemble() };
  };
  /** A model's list as the prompt asks for it: numbered r1, r2, ... in its own order. */
  const own = (flagged: string, ...texts: string[]) => texts.map((t, i) => reqOf(`r${i + 1}`, t, { judgment: t === flagged }));

  // A list that the model numbered itself.
  const LIST = "I want buyers to create an order.\n1. Item code\n2. Delivery note\n3. Warehouse";
  const extra = await read(LIST, own("Item code", "An order is created", "Item code", "Delivery note", "Warehouse"));
  check("safety-r3-4, honesty-r3-1: one line more at the top moves no flag", same(extra.report.judgment, ["r1"]), JSON.stringify(extra.report.judgment));
  const lastOne = await read(LIST, own("Warehouse", "Create an order", "Item code", "Delivery note", "Warehouse"));
  check("honesty-r3-1: nor does it lose the last one", same(lastOne.report.judgment, ["r3"]) && lastOne.report.items.find((x) => x.id === "requirement:unlisted")?.answers[0].answer === "1 more");
  check("safety-r3-4: a list in another order, numbered by that order", same((await read(LIST, own("Item code", "Warehouse", "Delivery note", "Item code"))).report.judgment, ["r1"]));
  check("23: of two pairs as alike the one earlier in both lists comes first", same((await read("Create an order.\n1. Shelf height\n2. Shelf height", own("", "Shelf height", "Shelf height").map((r, i) => ({ ...r, judgment: i === 0 })))).report.judgment, ["r1"]));
  for (const id of DISCOVERED_TARGETS) {
    const { objective } = loadDiscovered(id);
    const base = await rules(objective);
    const wrong: string[] = [];
    for (const r of base.requirements) {
      const m = await read(objective, own(r.text, "The person opens the form first", ...base.requirements.map((x) => x.text)));
      const expected = base.requirements.filter((x) => x.judgment || x.id === r.id).map((x) => x.id);
      if (!same(m.report.judgment, expected)) wrong.push(`${r.id}: ${m.report.judgment}`);
    }
    check(`honesty-r3-1: ${id}: with one line more every flag is where the model put it`, wrong.length === 0, wrong.join("; "));
  }

  // What the caller changed between the jobs.
  const TITLED = { title: "Model title", policyConstraints: ["Buyers create an order"], requirements: [reqOf("z", "A comment for the driver", { expectation: { fieldHint: "Paint", acceptedValues: ["Blue"] } })] };
  const told = async (change: (p: ParsedObjective) => void) => {
    const p = planner({ call: async (_m, q) => (q.task === "mapFields" ? mapping() : { ok: true, result: reading(TITLED) }) });
    const parsed = structuredClone(await p.parseObjective({ objectiveText: "Buyers create an order.", appName: "App" }));
    change(parsed);
    await p.inferWorkflow(inputOf(parsed));
    return p.takeEnsemble().items.filter((x) => x.job === "parseObjective" && x.applied !== undefined).map((x) => x.id);
  };
  const ALL = ["requirement:r1", "requirement:r1:expectation", "constraint:1", "wording:title"];
  check("honesty-r3-4: the parse as it was handed out keeps its items", same(await told(() => {}), ALL), JSON.stringify(await told(() => {})));
  check("honesty-r3-4: an item goes when the caller replaced what it is about", same(await told((p) => (p.title = "My own title")), ALL.slice(0, 3)) && same(await told((p) => (p.policyConstraints = [])), [...ALL.slice(0, 2), ALL[3]]) && same(await told((p) => (p.requirements[0].expectation = { fieldHint: "Notes" })), [ALL[0], ...ALL.slice(2)]) && same(await told((p) => (p.requirements[0].kind = "policy")), [ALL[0], ...ALL.slice(2)]));

  // Two objectives, and a report that is taken in between.
  const [GOODS, MONEY] = ["Create an order.\n1. Item code", "Create an order.\n1. Budget approved by the manager"];
  let answer: (() => void) | undefined;
  let asked = 0;
  const between = planner({ models: [A], call: (_m, q) => (q.task === "mapFields" && ++asked === 2 ? new Promise((done) => (answer = () => done(mapping()))) : Promise.resolve(q.task === "mapFields" ? mapping() : { ok: true, result: reading() })) });
  const [goods, money] = [await between.parseObjective({ objectiveText: GOODS, appName: "App" }), await between.parseObjective({ objectiveText: MONEY, appName: "App" })];
  await between.inferWorkflow(inputOf(money));
  const before = JSON.stringify([between.takeEnsemble().items, between.takeEnsemble().judgment]);
  const waiting = between.inferWorkflow(inputOf(goods));
  await time.settle();
  check("honesty-r3-5: while the second job waits the report is about the first, whole", answer !== undefined && JSON.stringify([between.takeEnsemble().items, between.takeEnsemble().judgment]) === before);
  answer!();
  await waiting;
  check("honesty-r3-5: and about the second when it is done", between.takeEnsemble().judgment.length === 0 && between.takeEnsemble().items.find((x) => x.id === "judgment:r1")?.outcome === "silent");
  const broken = planner({ models: [] });
  await broken.inferWorkflow(inputOf(await broken.parseObjective({ objectiveText: MONEY, appName: "App" })));
  const kept = JSON.stringify(broken.takeEnsemble());
  const thrown = await broken.inferWorkflow({ ...inputOf(usual()), graph: null as never }).then(() => false, () => true);
  check("honesty-r3-5: a job that throws leaves the report as it was", thrown && JSON.stringify(broken.takeEnsemble()) === kept);

  const first = planner({ call: async (_m, q) => (q.task === "mapFields" ? mapping() : { ok: true, result: reading((q as { objectiveText: string }).objectiveText === GOODS ? { title: "Another" } : {}) }) });
  const [titled, plain] = [await first.parseObjective({ objectiveText: GOODS, appName: "App" }), await first.parseObjective({ objectiveText: MONEY, appName: "App" })];
  const kinds = [first.kindFor("parseObjective")];
  await first.inferWorkflow(inputOf(titled));
  kinds.push(first.kindFor("parseObjective"));
  await first.inferWorkflow(inputOf(plain));
  check("kind: for the objective job it is about the reading that was mapped last", same([...kinds, first.kindFor("parseObjective")], ["heuristic", "ensemble", "heuristic"]), kinds.join());
  let round = 0;
  const again = planner({ call: async (_m, q) => (q.task === "mapFields" ? mapping() : { ok: true, result: reading({ title: `Title ${++round}` }) }) });
  await again.parseObjective({ objectiveText: LIST, appName: "App" });
  const second = structuredClone(await again.parseObjective({ objectiveText: LIST, appName: "App" }));
  second.population = "Changed";
  await again.parseObjective({ objectiveText: MONEY, appName: "App" });
  await again.inferWorkflow(inputOf(second));
  check("report: a changed parse is traced to the newest of those it is as like", again.takeEnsemble().items.find((x) => x.id === "wording:title")?.applied === "Title 2");
  const sent: PlannerRequest[] = [];
  const copies = planner({ call: async (_m, q) => (sent.push(q), q.task === "mapFields" ? mapping() : { ok: true, result: reading({ title: "MODEL" }) }) });
  const handed = await copies.parseObjective({ objectiveText: LIST, appName: "App" });
  const pristine = structuredClone(handed);
  handed.requirements[0].text = "Scribbled over";
  handed.title = "Scribbled over";
  await copies.inferWorkflow(inputOf(pristine));
  check("copies: what the caller does to a parse does not reach the planner's own", !/MODEL|Scribbled/.test(JSON.stringify(sent[1])) && copies.takeEnsemble().items.some((x) => x.id === "wording:title"));
  handed.requirements[0].text = "Item code";
  handed.title = "Mine";
  await copies.inferWorkflow(inputOf(handed));
  check("copies: nor does it change what an edited parse is compared with", !copies.takeEnsemble().items.some((x) => x.id === "wording:title"));

  // Records.
  const claims = async (modelReported: string, model: string) => {
    const p = planner({ models: [{ configured: true, provider: "local", model }], call: async () => ({ ...mapping(), meta: { modelReported } }) });
    await p.inferWorkflow(inputOf(usual()));
    return p.takeCalls()[0].modelReported;
  };
  const leaks: string[] = [];
  for (const [model, claimed] of [["claude-opus-5", "claude.internal.example.com"], ["gpt-5", "gw/gpt.corp.example.com"], ["o3", "ghp_9o3xKq81LmZ2tVwR7"], ["o3", "hf_8o1abcdefghij"], ["o4-mini", "AKIA7O2QWERTYUIOP12"]]) if ((await claims(claimed, model)) !== undefined) leaks.push(claimed);
  check("honesty-r3-6: no host name and no key is recorded, also for a model with a short name", leaks.length === 0, leaks.join());
  const names = [["o3", "o3-2025-04-16"], ["claude-opus-latest", "claude-opus-4"], ["gemini-2.5-pro", "gemini-2.5-pro-002"]];
  const lost: string[] = [];
  for (const [model, claimed] of names) if ((await claims(claimed, model)) !== claimed) lost.push(claimed);
  check("honesty-r3-6: and a version of the model that was asked is", lost.length === 0, lost.join());

  // What a requirement may carry, and what a job then costs.
  const carrying = async (acceptedValues: string[], rejectedValues: string[] = []) => (await read("Order goods for the store.", [reqOf("z", "Item code", { expectation: { fieldHint: "Item code", acceptedValues, rejectedValues } })])).report.members[3].jobs.parseObjective;
  const values = (n: number, length = 3) => Array.from({ length: n }, (_, i) => `${i}`.padEnd(length, "v"));
  check("27: twenty accepted and twenty rejected values of a hundred characters are read", (await carrying(values(20, 100), values(20, 100)))?.status === "answered");
  check("27: one more, or one character more, is too large", (await carrying(values(21)))?.reason === "answer too large" && (await carrying([], values(21)))?.reason === "answer too large" && (await carrying([...values(1), "v".repeat(101)]))?.reason === "answer too large");

  const models = Array.from({ length: 5 }, (_, i): ModelStatus => ({ configured: true, provider: "local", model: `m${i}` }));
  const MOST = 40;
  for (const id of DISCOVERED_TARGETS) {
    const { objective, appName, startUrl, states } = loadDiscovered(id);
    const end = (await new HeuristicPlanner().inferWorkflow({ parsed: await new HeuristicPlanner().parseObjective({ objectiveText: objective, appName }), states, graph: createGraph("g"), startUrl })).steps.at(-1)!.route;
    const pool = states.filter((s) => s.route === end).flatMap((s) => s.page.fields.map((f) => ({ s: s.id, f })));
    const random = numbers(31);
    const letters = (n: number) => Array.from({ length: n }, () => String.fromCharCode(97 + Math.floor(random() * 26))).join("");
    const phrase = (words: number) => Array.from({ length: words }, () => letters(6)).join(" ");
    const largest = new Map(models.map((m) => [
      `model:local/${m.model}`,
      reading({ requirements: Array.from({ length: 60 }, (_, i) => reqOf(`z${i}`, `${i < 3 ? `${pool[i].f.name} ` : ""}${phrase(140)}`, { expectation: { fieldHint: `${i < 3 ? `${pool[i].f.name} ` : ""}${phrase(140)}`, acceptedValues: Array.from({ length: 20 }, () => phrase(14)), rejectedValues: Array.from({ length: 20 }, () => phrase(14)) } })) }),
    ]));
    const p = planner({
      models,
      budget: { maxTokens: 1e12, maxCalls: 1_000 },
      call: async (m, q) => {
        if (q.task === "parseObjective") return { ok: true, result: largest.get(m.id)! };
        const { requirements } = (q as { parsed: ParsedObjective }).parsed;
        return mapping(Array.from({ length: 2_000 }, (_, i) => map(requirements[i % requirements.length].id, pool[i % pool.length].s, pool[i % pool.length].f.key)), Array.from({ length: 2_000 }, (_, i) => mode(states[i % states.length].id, "assist")));
      },
    });
    const joined = await p.parseObjective({ objectiveText: "Please sort the goods out.", appName });
    check(`safety-r2-7: ${id}: what five such lists come to in the plan is limited, and the table says what was left out`, joined.requirements.length <= 60 && joined.requirements.reduce((n, r) => n + r.text.length + (r.expectation?.fieldHint.length ?? 0), 0) <= 16_000 && p.takeEnsemble().items.find((x) => x.id === "requirement:unlisted")?.answers.length === 5, String(joined.requirements.length));
    // A caller can still hand in a parse as long as all of them together.
    const parsed = { ...joined, requirements: [...largest.values()].flatMap((r) => r.requirements).map((r, i) => ({ ...r, id: `r${i + 1}` })) };
    const input = () => ({ parsed, states, graph: createGraph("g"), startUrl });
    const quickest = async (n: number, job: () => Promise<unknown>) => {
      const times: number[] = [];
      for (let i = 0; i < n; i++) {
        const started = process.hrtime.bigint();
        await job();
        times.push(Number(process.hrtime.bigint() - started) / 1e6);
      }
      return Math.min(...times);
    };
    await p.inferWorkflow(input());
    const [job, alone] = [await quickest(2, () => p.inferWorkflow(input())), await quickest(4, () => new HeuristicPlanner().inferWorkflow(input()))];
    const report = p.takeEnsemble();
    const untried = report.items.filter((x) => /^not tried/.test(x.note ?? "")).length;
    console.log(`MEASURED ${id}: the largest replies of five models, ${parsed.requirements.length} requirements: ${job.toFixed(0)} ms, ${(job / alone).toFixed(1)} times the rules' own plan`);
    check(`safety-r3-3, 27: ${id}: the largest replies cost at most ${MOST} times the rules' own plan`, parsed.requirements.length === 300 && report.members.slice(3, 8).every((m) => m.jobs.parseObjective?.status === "answered" && m.jobs.mapFields?.status === "answered") && untried > 200 && job <= MOST * alone, `${job} ms against ${alone} ms, ${untried} not tried`);
  }

  // The values and keywords that a plan leaves out of its work decide nothing in it.
  const differ: string[] = [];
  for (const id of DISCOVERED_TARGETS) {
    const { objective, appName, startUrl, states } = loadDiscovered(id);
    const fields = states.flatMap((s) => s.page.fields);
    const options = [...new Set(fields.flatMap((f) => f.options ?? []))];
    for (let seed = 1; seed <= 20; seed++) {
      const random = numbers(seed * 31);
      const pick = <T>(list: T[]) => list[Math.floor(random() * list.length)];
      const some = () => Array.from({ length: Math.floor(random() * 5) }, () => (random() < 0.3 ? pick(fields).name : options.length && random() < 0.7 ? pick(options) : "nothing known"));
      const parsed = await new HeuristicPlanner().parseObjective({ objectiveText: objective, appName });
      parsed.requirements = parsed.requirements.map((r) => ({ ...r, keywords: [...r.keywords, ...some()], expectation: { fieldHint: random() < 0.5 ? r.text : pick(fields).name, acceptedValues: some(), rejectedValues: some() } }));
      const plan = (requirements: Requirement[]) => new HeuristicPlanner().inferWorkflow({ parsed: { ...parsed, requirements }, states, graph: createGraph("g"), startUrl });
      if (!same((await plan(parsed.requirements)).steps, (await plan(leanFor(states)(parsed.requirements))).steps)) differ.push(`${id} ${seed}`);
    }
  }
  check("27: what a plan need not compare changes nothing in it", differ.length === 0, differ.join());
}

const LEVEL = { guide: 0, assist: 1, act: 2 };
/** A repeatable source of numbers in [0, 1). */
function numbers(seed: number) {
  return () => {
    seed = (Math.imul(seed ^ (seed >>> 15), 2246822507) + 0x9e3779b9) | 0;
    return ((seed ^ (seed >>> 13)) >>> 0) / 4294967296;
  };
}

/** Fields that a plan fills for two requirements where the rules do not, a date that goes with a value included, or whose option it replaced. */
function crowdedFields(own: Workflow, got: Workflow, requirements: Requirement[]): string[] {
  const fills = (w: Workflow) => {
    const by = new Map<string, Set<string>>();
    for (const a of w.steps.flatMap((x) => x.actions.map((y) => ({ ...y, at: `${x.route} ${y.target}` })))) {
      const id = /^\{\{req:(\w+)(:date)?\}\}$/.exec(a.value ?? "")?.[1] ?? (a.kind === "select" && a.value && !a.value.startsWith("{{") ? `=${a.value}` : undefined);
      if (id) by.set(a.at, (by.get(a.at) ?? new Set()).add(id));
    }
    return by;
  };
  const [was, is] = [fills(own), fills(got)];
  const twice = [...is].filter(([field, ids]) => ids.size > 1 && [...ids].some((id) => !was.get(field)?.has(id)));
  const replaced = [...was].filter(([field, ids]) => [...ids].some((id) => id.startsWith("=") && !is.get(field)?.has(id) && ![...(is.get(field) ?? [])].some((x) => requirements.some((r) => r.id === x && r.text.toLowerCase().includes(id.slice(1).toLowerCase())))));
  return [...twice, ...replaced].map(([field]) => field);
}

// ── Section 0 of the stage after the core: a delegate, planning again, where the plan ends, exact fields ──

/** An order and a return, each in two screens, with fields of the same names, and a record that can only be deleted. */
const forms = (): DiscoveredState[] => [
  stateOf("home", "/app", "Home", [], [el("link:new", "New order", "link")]),
  stateOf("o1", ORDER, "Goods", [el("note", "Goods note", "textbox"), el("count", "Number of pieces", "textbox"), el("lane", "Lane", "textbox")], [el("b:next", "Next", "button")], "home"),
  stateOf("o2", ORDER, "Finish order", [], [el("b:create", "Create order", "button", { commit: true })], "o1", { depth: 2 }),
  stateOf("r1", RETURN, "Returned goods", [el("note", "Goods note", "textbox"), el("count", "Number of pieces", "textbox"), el("reason", "Reason", "textbox"), el("bay", "Bay", "textbox")], [el("b:next", "Next", "button")], "home"),
  stateOf("r2", RETURN, "Finish return", [], [el("b:return", "Submit return", "button", { commit: true })], "r1", { depth: 2 }),
  stateOf("d1", "/app/records/new", "Stock record", [el("note", "Goods note", "textbox"), el("count", "Number of pieces", "textbox")], [el("b:delete", "Delete record", "button", { commit: true })], "home"),
];
const FORMS_TEXT = "Make sure goods that come back are handled.\n1. Goods note\n2. Number of pieces\n3. Zzz qqq";
const [ORDER_ENDS, RETURN_ENDS, RECORD_ENDS] = [`${ORDER}::b:create`, `${RETURN}::b:return`, "/app/records/new::"];

interface Ended extends Mapped {
  asked: string[];
  input: ReturnType<typeof inputOf>;
}
/** Both jobs, with what each model says in each, and the plan that the rules alone make of the same text. */
async function bothJobs(says: Record<string, { reads?: Partial<ParsedObjective>; maps?: unknown[] }>, options: Partial<EnsembleOptions> = {}, objectiveText = FORMS_TEXT, states = forms()): Promise<Ended> {
  const asked: string[] = [];
  const own = await new HeuristicPlanner().parseObjective({ objectiveText, appName: "App" });
  const models = [A, B, C].filter((m) => (m.model ? `model:${m.provider}/${m.model}` : `model:${m.provider}`) in says);
  const p = planner({ models, call: async (m, q) => (asked.push(`${q.task}|${m.id}`), q.task === "mapFields" ? mapping(says[m.id].maps) : { ok: true, result: { ...own, ...says[m.id].reads } }), ...options });
  const input = inputOf(await p.parseObjective({ objectiveText, appName: "App" }), states);
  const wf = await p.inferWorkflow(input);
  const report = p.takeEnsemble();
  const alone = inputOf(own, states);
  return { p, wf, input, asked, report, graph: input.graph, rules: await new HeuristicPlanner().inferWorkflow(alone), rulesGraph: alone.graph, item: (id) => report.items.find((x) => x.id === id) };
}
const endsAt = (wf: Workflow) => `${wf.steps.at(-1)?.route}::${wf.steps.at(-1)?.commit ? wf.steps.at(-1)?.actions.at(-1)?.target : ""}`;
const onForm = (answer: string | null, among: string[], at = 1): Ruling => ({ itemId: "destination", answer, among, by: "Ada", at });
const says = (objectHints: string[], maps: unknown[] = [], reads: Partial<ParsedObjective> = {}) => ({ reads: { objectHints, ...reads }, maps });

const TECHNIQUE = { id: "inline_explanation", name: "x", mechanism: "x", description: "x", example: "x", mode: "guide", cautions: [] } as unknown as InterventionTechnique;

async function delegates() {
  const calls: PlannerCallRecord[] = [{ at: 1, task: "diagnose", provider: "claude", latencyMs: 5 }, { at: 2, task: "mapFields", provider: "claude", latencyMs: 5 }] as PlannerCallRecord[];
  const done: string[] = [];
  const delegate: Planner = {
    kind: "claude",
    parseObjective: async () => (done.push("parse"), parsedOf()),
    inferWorkflow: async () => (done.push("infer"), {} as Workflow),
    diagnose: async (x) => (done.push("diagnose"), { stepId: x.step.id, barrier: "motivation_value", confidence: 0.77, evidence: ["the delegate"], alternatives: [] }),
    composeAssistance: async () => (done.push("compose"), { title: "From the delegate", body: "", offerAssist: false }),
    takeCalls: () => calls.splice(0),
    kindFor: (task) => (task === "diagnose" ? "grok" : task === "composeAssistance" ? "openai" : "gemini"),
  };
  const p = planner({ delegate });
  const wf = await p.inferWorkflow(inputOf(usual()));
  const diagnosis = { step: wf.steps[0], workflow: wf, requirements: [], signals: [] };
  const help = { step: wf.steps[0], workflow: wf, requirements: [], hypothesis: await new HeuristicPlanner().diagnose(diagnosis), technique: TECHNIQUE, policyConstraints: [] };
  check("0.1: the delegate does the two other jobs, and none of the ensemble's", (await p.diagnose(diagnosis)).evidence[0] === "the delegate" && (await p.composeAssistance(help)).title === "From the delegate" && same(done, ["diagnose", "compose"]), done.join());
  check("0.1: kindFor says what does each", same((["diagnose", "composeAssistance", "mapFields"] as const).map((t) => p.kindFor(t)), ["grok", "openai", "heuristic"]));
  const taken = p.takeCalls();
  check("0.1: its records for these two jobs are handed over with the ensemble's, once", same(taken.map((c) => [c.task, c.provider]), [["mapFields", "claude"], ["diagnose", "claude"]]) && p.takeCalls().length === 0, JSON.stringify(taken));
  const plainOne = planner({ delegate: { ...delegate, takeCalls: undefined, kindFor: undefined, onWait: undefined } });
  check("0.1: one that keeps no records and has one kind", plainOne.takeCalls().length === 0 && plainOne.kindFor("diagnose") === "claude");
  const bare = planner({});
  check("0.1: without one the rules do them", same(await bare.diagnose(diagnosis), await new HeuristicPlanner().diagnose(diagnosis)) && same(await bare.composeAssistance(help), await new HeuristicPlanner().composeAssistance(help)) && bare.kindFor("diagnose") === "heuristic");
  const waits: unknown[] = [];
  const quiet: Planner = { ...delegate, onWait: undefined };
  const heard = planner({ delegate: quiet });
  heard.onWait = (w) => waits.push(w);
  quiet.onWait?.({ kind: "claude", task: "diagnose", since: 1, deadlineMs: 2 });
  const listener = () => {};
  const taken2: Planner = { ...delegate, onWait: listener };
  planner({ delegate: taken2 });
  check("0.1: its waits are told to whoever listens to the ensemble, unless it has a listener", waits.length === 1 && taken2.onWait === listener);
}

async function again() {
  const [carrier, notes] = [at("f:carrier"), at("f:notes")];
  const split: Record<string, MemberReply> = { [idA]: mapping([map("r3", "o2", "f:carrier")], [mode("o1", "guide")]), [idB]: mapping([map("r3", "o2", "f:notes")]) };
  const rule = (answer: string | null, over: Partial<Ruling> = {}): Ruling => ({ itemId: "mapping:r3", answer, among: [carrier, notes], by: "Ada", at: 1, ...over });
  const setUp = (rulings: Ruling[] = []) => {
    const seen = { calls: 0, decider: 0, waits: 0 };
    const decider = deciderOf({ chooseMapping: async () => (seen.decider++, null), assessJudgment: async () => (seen.decider++, [{ id: "r2", judgment: 0.95 }]) });
    const p = planner({ models: [A, B], rulings, decider, call: async (m) => (seen.calls++, { ...split[m.id], meta: { usage: { inputTokens: 5, outputTokens: 5 } } }) });
    p.onWait = () => seen.waits++;
    return { p, seen };
  };
  const { p, seen } = setUp();
  const input = inputOf(usual());
  const first = await p.inferWorkflow(input);
  const report = p.takeEnsemble();
  const before = JSON.stringify(seen);
  check("0.2: the job itself asks both models and the decision model", seen.calls === 2 && seen.decider === 2 && p.takeCalls().length === 2 && report.disputes.length === 1);
  const twice = await p.replan(inputOf(usual()), []);
  check("0.2: with the same rulings it gives the same plan and the same report", same(twice.steps, first.steps) && same(p.takeEnsemble(), report), JSON.stringify(p.takeEnsemble()));
  const ruled = await p.replan(inputOf(usual()), [rule(notes)]);
  const after = p.takeEnsemble();
  check("0.2: nobody is asked, nothing is spent, recorded or announced, and no status changes", JSON.stringify(seen) === before && p.takeCalls().length === 0 && same(after.budget, report.budget) && same(after.members, report.members), JSON.stringify(seen));
  const fresh = setUp([rule(notes)]);
  const anew = await fresh.p.inferWorkflow(inputOf(usual()));
  check("0.2: a ruling is followed as if it had been there from the start", fieldOf(ruled, "r3") === "f:notes" && same(ruled.steps, anew.steps) && same(after, fresh.p.takeEnsemble()) && same(after.rulingsApplied, ["mapping:r3"]), JSON.stringify(after));
  const changed = await p.replan(inputOf(usual()), [rule(carrier)]);
  const back = await p.replan(inputOf(usual()), []);
  check("0.2: each time in place of the rulings before", fieldOf(changed, "r3") === "f:carrier" && same(back.steps, first.steps) && same(p.takeEnsemble(), report) && JSON.stringify(seen) === before);
  const stale = await p.replan(inputOf(usual()), [rule(notes, { among: [notes] })]);
  check("0.2: one that no longer fits is named", same(stale.steps, first.steps) && same(p.takeEnsemble().rulingsIgnored, ["mapping:r3"]));
  check("0.2: and the kind is that of the last plan", p.kindFor("mapFields") === "ensemble");

  // The caller writes the report's flags into the program, and plans from what it stored.
  await p.replan(inputOf(usual()), [rule(null)]);
  const flagged = p.takeEnsemble().judgment;
  const stored = usual();
  for (const r of stored.requirements) r.judgment ||= flagged.includes(r.id);
  const marked = await p.replan(inputOf(stored), [rule(notes)]);
  check("0.2: the flags of its own report in the requirements do not make it another input", same(flagged, ["r2", "r3"]) && JSON.stringify(seen) === before && same(marked.steps, ruled.steps) && same(p.takeEnsemble(), after));
  const given = [rule(notes)];
  const slow = p.replan(inputOf(usual()), given);
  given[0].answer = carrier;
  check("0.2: what the caller does to the rulings afterwards changes nothing", fieldOf(await slow, "r3") === "f:notes");

  const other = async (change: (i: ReturnType<typeof inputOf>) => void, run = setUp()) => {
    await run.p.inferWorkflow(inputOf(usual()));
    const next = inputOf(usual());
    change(next);
    await run.p.replan(next, [rule(notes)]);
    return [run.seen.calls, run.p.takeEnsemble().budget.calls];
  };
  const inFull: [string, (i: ReturnType<typeof inputOf>) => void][] = [
    ["another text", (i) => (i.parsed.requirements[0].text = "Item number")],
    ["a flag that is not from its report", (i) => (i.parsed.requirements[0].judgment = true)],
    ["one requirement less", (i) => i.parsed.requirements.pop()],
    ["another hint", (i) => (i.parsed.requirements[0].expectation!.fieldHint = "Paint")],
    ["a state less", (i) => i.states.pop()],
    ["a state with another id", (i) => (i.states[4].id = "r9")],
    ["a state on another route", (i) => (i.states[4].route = "/else")],
  ];
  for (const [name, change] of inFull) check(`0.2: with ${name} it is the job in full`, same(await other(change), [4, 4]));
  check("0.2: with what it was it is not, also when the objective's title is another", same(await other((i) => (i.parsed.title = "Another title")), [2, 2]));
  const never1 = setUp();
  const fromNothing = await never1.p.replan(inputOf(usual()), [rule(notes)]);
  const titled = await bothJobs({ [idA]: { reads: { title: "Take goods back" } } });
  await titled.p.replan({ ...titled.input, parsed: { ...titled.input.parsed, title: "Another title" } }, []);
  check("0.2: and the report says nothing of a title that the caller has replaced", titled.item("wording:title") !== undefined && !titled.p.takeEnsemble().items.some((x) => x.id === "wording:title") && titled.asked.length === 2);
  check("0.2: and so it is when there was no job before", never1.seen.calls === 2 && fieldOf(fromNothing, "r3") === "f:notes");
  const later = await never1.p.inferWorkflow(inputOf(usual()));
  check("0.2: the rulings stay for the job after", never1.seen.calls === 4 && fieldOf(later, "r3") === "f:notes");

  // Another objective read in between leaves the answers as they are, and the report is about the objective that is planned.
  const two = await bothJobs({ [idA]: says(["return"], [map("r3", "r1", "reason")]) });
  const was = two.p.takeEnsemble();
  await two.p.parseObjective({ objectiveText: "Order.\n1. Lane", appName: "App" });
  const asked = two.asked.length;
  const same2 = await two.p.replan(two.input, []);
  check("0.2: another objective read in between changes nothing", two.asked.length === asked && same(same2.steps, two.wf.steps) && same(two.p.takeEnsemble().items, was.items) && same(two.p.takeEnsemble().disputes, was.disputes));
  const moved = await two.p.replan(two.input, [onForm(RETURN_ENDS, [ORDER_ENDS, RETURN_ENDS])]);
  check("0.2: a ruling on the form is followed without asking too", two.asked.length === asked && endsAt(moved) === RETURN_ENDS && fieldOf(moved, "r3") === "reason");
}

async function destinations() {
  const A_RETURN = says(["return"], [map("r3", "r1", "reason")]);
  const open = await bothJobs({ [idA]: A_RETURN });
  check("the test's forms: the rules alone order", endsAt(open.rules) === ORDER_ENDS && open.input.parsed.requirements.length === 3 && same(open.input.parsed.objectHints, []));
  check("0.3: without a ruling the plan is the rules', whatever a model's hints say", same(open.wf.steps, open.rules.steps));
  check("0.3: the item has both answers, and the form is a dispute", same(open.item("destination"), { id: "destination", kind: "destination", job: "mapFields", subject: "destination", answers: [{ member: "rules", answer: ORDER_ENDS, counted: true }, { member: idA, answer: RETURN_ENDS, counted: true }], outcome: "disputed" }), JSON.stringify(open.item("destination")));
  check("0.3: with words for a person", same(open.report.disputes[0], { itemId: "destination", kind: "destination", requirementId: "", options: [{ answer: ORDER_ENDS, label: "Create order on Finish order", members: ["rules"], elsewhere: false }, { answer: RETURN_ENDS, label: "Submit return on Finish return", members: [idA], elsewhere: false }], inForce: ORDER_ENDS }), JSON.stringify(open.report.disputes));
  check("0.3: and the ensemble's work", open.p.kindFor("mapFields") === "ensemble" && open.item("reading:objectHints")?.outcome === "rejected" && open.item("mapping:r3")?.applied === undefined);

  const BOTH = [RETURN_ENDS, ORDER_ENDS];
  const ruled = await bothJobs({ [idA]: A_RETURN }, { rulings: [onForm(RETURN_ENDS, BOTH)] });
  check("0.3: with a ruling it ends on that form, and the report says who ruled", endsAt(ruled.wf) === RETURN_ENDS && ruled.item("destination")?.outcome === "ruled" && ruled.item("destination")?.applied === RETURN_ENDS && ruled.item("destination")?.note === "ruled by Ada" && same(ruled.report.rulingsApplied, ["destination"]) && ruled.report.disputes.length === 0 && ruled.report.rulingsIgnored.length === 0, JSON.stringify(ruled.report));
  check("0.3: it is the rules' plan of that form, and a member's position holds there", fieldOf(ruled.wf, "r1") === "note" && fieldOf(ruled.wf, "r3") === "reason" && ruled.item("mapping:r3")?.applied === at("reason", RETURN) && same(ruled.item("mapping:r1")?.answers[0], { member: "rules", answer: at("note", RETURN), confidence: ruled.item("mapping:r1")?.answers[0].confidence, counted: true }), JSON.stringify(ruled.report.items));
  check("0.3: the hints it was made with are in force, and the item says by whom", ruled.item("reading:objectHints")?.outcome === "ruled" && ruled.item("reading:objectHints")?.applied === "return" && ruled.item("reading:objectHints")?.note === "used: a person ruled where the plan ends" && same(ruled.item("reading:objectHints")?.answers.map((a) => a.counted), [true, true]), JSON.stringify(ruled.item("reading:objectHints")));
  check("0.3: the commit is still the commit, approved by a person", ruled.wf.steps.at(-1)?.commit === true && ruled.wf.steps.filter((x) => x.commit).length === 1 && ruled.p.kindFor("mapFields") === "ensemble");
  const kept = await bothJobs({ [idA]: A_RETURN }, { rulings: [onForm(ORDER_ENDS, BOTH)] });
  check("0.3: a ruling for the rules' form settles it and changes nothing", same(kept.wf.steps, kept.rules.steps) && same(kept.report.rulingsApplied, ["destination"]) && kept.report.disputes.length === 0 && kept.item("reading:objectHints")?.outcome === "rejected" && kept.p.kindFor("mapFields") === "ensemble");
  for (const [name, ruling] of [["none of these", onForm(null, BOTH)], ["one option fewer", onForm(RETURN_ENDS, [RETURN_ENDS])], ["a form that was not on offer", onForm(RECORD_ENDS, BOTH)]] as const) {
    const m = await bothJobs({ [idA]: A_RETURN }, { rulings: [ruling] });
    check(`0.3: ${name} does not fit, and is named`, same(m.wf.steps, m.rules.steps) && m.item("destination")?.outcome === "disputed" && same([m.report.rulingsApplied, m.report.rulingsIgnored, m.report.rulingsUnmet], [[], ["destination"], []]));
  }
  const newest = await bothJobs({ [idA]: A_RETURN }, { rulings: [onForm(RETURN_ENDS, BOTH, 2), onForm(ORDER_ENDS, BOTH, 1)] });
  check("0.3: the newest ruling counts", endsAt(newest.wf) === RETURN_ENDS);

  // A destructive button is never an option because of a model's words.
  const razed = { targetBehavior: "Delete the record", title: "Delete the record", successDefinition: "The record is deleted" };
  const destroy = await bothJobs({ [idA]: says(["record"], [], razed) });
  check("0.3: a model's wording of the target behaviour makes no destructive button an option", same(destroy.report.disputes[0]?.options.map((o) => [o.answer, o.label]), [[ORDER_ENDS, "Create order on Finish order"], [RECORD_ENDS, "Stock record, nothing is submitted"]]) && !/b:delete/.test(JSON.stringify(destroy.report.disputes)), JSON.stringify(destroy.report.disputes));
  const destroyed = await bothJobs({ [idA]: says(["record"], [], razed) }, { rulings: [onForm(RECORD_ENDS, [ORDER_ENDS, RECORD_ENDS])] });
  check("0.3: nor does a ruling for that form press it", endsAt(destroyed.wf) === RECORD_ENDS && !destroyed.wf.steps.some((s) => s.commit || s.actions.some((a) => a.target === "b:delete")));
  // Nor because of the form its hints lead to: such an end is named, and nobody can rule for it.
  for (const name of ["Deactivate account", "Close account", "Cancel subscription", "Archive account", "Void invoice", "Pay now"]) {
    const states = forms();
    states[4].page.actions[0].name = name;
    const harm = await bothJobs({ [idA]: A_RETURN }, {}, FORMS_TEXT, states);
    const pressed = await bothJobs({ [idA]: A_RETURN }, { rulings: [onForm(RETURN_ENDS, BOTH)] }, FORMS_TEXT, states);
    check(`safety-5: "${name}" is named as an end and cannot be ruled for`, same(harm.report.disputes[0]?.options.map((o) => [o.answer, o.destructive ?? false]), [[ORDER_ENDS, false], [RETURN_ENDS, true]]) && endsAt(pressed.wf) === ORDER_ENDS && pressed.item("destination")?.outcome === "disputed" && same(pressed.report.rulingsIgnored, ["destination"]), JSON.stringify(harm.report.disputes));
  }
  const ownEnd = forms();
  ownEnd[2].page.actions[0].name = "Pay now";
  const theirs = await bothJobs({ [idA]: A_RETURN }, {}, FORMS_TEXT, ownEnd);
  check("safety-5: where the rules' own plan ends, the end stays one that can be ruled for", same(theirs.report.disputes[0]?.options.map((o) => [o.answer, o.destructive ?? false]), [[ORDER_ENDS, false], [RETURN_ENDS, false]]), JSON.stringify([theirs.report.disputes, endsAt(theirs.rules)]));
  check("0.3: a model that only words the target behaviour otherwise asks nothing", (await bothJobs({ [idA]: { reads: razed } })).item("destination") === undefined);

  // When there is no question.
  const agreed = await bothJobs({ [idA]: says(["order"]) });
  check("0.3: hints that lead to the same place agree, and nothing changes", agreed.item("destination")?.outcome === "agreed" && agreed.item("destination")?.applied === ORDER_ENDS && agreed.report.disputes.length === 0 && same(agreed.wf.steps, agreed.rules.steps) && agreed.p.kindFor("mapFields") === "heuristic", JSON.stringify(agreed.item("destination")));
  check("0.3: no item without a model, nor where no model's hints differ", [await bothJobs({}), await bothJobs({ [idA]: {} }), await bothJobs({ [idA]: { reads: { objectHints: [" "], entryHints: ["clerk"] } } })].every((m) => m.item("destination") === undefined));
  const foreign = await mapped(parsedOf(reqOf("r1", "Goods note")), { [idA]: mapping() }, {}, forms());
  check("0.3: nor for an objective that this planner did not read", foreign.item("destination") === undefined);
  const edited = planner({ call: async (_m, q) => (q.task === "mapFields" ? mapping() : { ok: true, result: { ...(await new HeuristicPlanner().parseObjective({ objectiveText: FORMS_TEXT, appName: "App" })), objectHints: ["return"] } }) });
  const parse = await edited.parseObjective({ objectiveText: FORMS_TEXT, appName: "App" });
  const withFlag = { ...parse, requirements: parse.requirements.map((r) => ({ ...r, judgment: r.id === "r1" })) };
  await edited.inferWorkflow(inputOf(withFlag, forms()));
  check("0.3: a flag that the caller wrote into the parse does not take the question away", edited.takeEnsemble().disputes[0]?.kind === "destination");
  await edited.inferWorkflow(inputOf({ ...parse, objectHints: ["record"] }, forms()));
  check("0.3: hints that the caller wrote into it do", !edited.takeEnsemble().items.some((x) => x.id === "destination"));
  const empty = [...forms().slice(0, 3), stateOf("c1", "/app/cases/new", "Case", [el("other", "Something else", "textbox")], [el("b:case", "Create case", "button", { commit: true })], "home")];
  const none = await bothJobs({ [idA]: says(["case"]) }, {}, "Make sure that it is handled.\n1. Goods vvv", empty);
  check("0.3: a reading that leads to no plan is listed and does not count", none.rules.steps.length > 0 && same(none.item("destination")?.answers.at(-1), { member: idA, answer: "", counted: false }) && none.report.disputes.length === 0 && none.item("destination")?.outcome === "agreed", JSON.stringify(none.item("destination")));

  // Several models: one option each, and the first in member order gives the hints.
  const entry = (who: string) => says(["Return "], [], { entryHints: [who] });
  const crowd = { [idA]: says(["record"]), [idB]: entry("Customer"), [idC]: entry("clerk") };
  const many = await bothJobs(crowd);
  const ALL = [ORDER_ENDS, RECORD_ENDS, RETURN_ENDS];
  check("0.3: each form is one option with all behind it", same(many.report.disputes[0]?.options.map((o) => [o.answer, o.members]), [[ORDER_ENDS, ["rules"]], [RECORD_ENDS, [idA]], [RETURN_ENDS, [idB, idC]]]));
  const byFirst = await bothJobs(crowd, { rulings: [onForm(RETURN_ENDS, ALL)] });
  check("0.3: the plan is made with the hints of the first member behind the choice", endsAt(byFirst.wf) === RETURN_ENDS && byFirst.wf.steps[0].title === "Open the customer record" && byFirst.item("reading:entryHints")?.applied === "Customer", byFirst.wf.steps[0]?.title);

  const endless = await bothJobs({ [idA]: entry("c".repeat(900)) }, { rulings: [onForm(RETURN_ENDS, BOTH)] });
  check("0.3: a hint of any length gets no further than the table shows", endsAt(endless.wf) === RETURN_ENDS && endless.wf.steps[0].title.length < 330, String(endless.wf.steps[0].title.length));

  // A sentence without a list: the models' list, and their word on what it is about.
  const SENTENCE = "Get the goods in that came back.";
  const list = { requirements: [reqOf("x", "Goods note"), reqOf("y", "Number of pieces")] };
  const sentence = await bothJobs({ [idA]: says([], [], list), [idB]: says(["return"], [], list) }, {}, SENTENCE);
  // The rules alone plan nothing here, so that is what stands, and no form is put down to them (safety-r2-1).
  const THREE = ["", ORDER_ENDS, RETURN_ENDS];
  const offers = (m: Ended) => m.report.disputes.filter((d) => d.kind === "destination").flatMap((d) => d.options.map((o) => [o.answer, o.members, o.destructive ?? false]));
  check("0.3: a sentence about returns has its effect through a person", sentence.rules.steps.length === 0 && sentence.wf.steps.length === 0 && same(offers(sentence), [["", ["rules"], false], [ORDER_ENDS, [idA], false], [RETURN_ENDS, [idB], false]]), JSON.stringify(sentence.report.disputes));
  const ruledFor = async (answer: string) => bothJobs({ [idA]: says([], [], list), [idB]: says(["return"], [], list) }, { rulings: [onForm(answer, THREE)] }, SENTENCE);
  check("0.3: and only through a person", endsAt((await ruledFor(RETURN_ENDS)).wf) === RETURN_ENDS && endsAt((await ruledFor(ORDER_ENDS)).wf) === ORDER_ENDS && (await ruledFor("")).wf.steps.length === 0);

  // A list leads to a form as well, and nobody chooses between two (safety-r2-1).
  const only = (...names: string[]) => ({ requirements: names.map((n) => reqOf("x", n)) });
  const oneList = await bothJobs({ [idA]: says([], [], only("Lane", "Remarks")), [idB]: {} }, {}, SENTENCE);
  check("safety-r2-1: lists that lead to one form make the plan, and an item says whose they are", endsAt(oneList.wf) === ORDER_ENDS && oneList.report.disputes.length === 0 && same(oneList.item("destination"), { id: "destination", kind: "destination", job: "mapFields", subject: "destination", answers: [{ member: "rules", answer: "", counted: false }, { member: idA, answer: ORDER_ENDS, counted: true }], outcome: "single", applied: ORDER_ENDS }), JSON.stringify(oneList.item("destination")));
  const lists = { [idA]: says([], [], only("Lane", "Remarks")), [idB]: says([], [], only("Reason")) };
  const torn = await bothJobs(lists, {}, SENTENCE);
  check("safety-r2-1: lists that lead to two forms are a question, however many lines each has, and no plan stands until then", torn.wf.steps.length === 0 && same(offers(torn), [["", ["rules"], false], [ORDER_ENDS, [idA], false], [RETURN_ENDS, [idB], false]]), JSON.stringify(torn.report.disputes));
  const reason = await bothJobs(lists, { rulings: [onForm(RETURN_ENDS, THREE)] }, SENTENCE);
  check("safety-r2-1: ruled, the plan ends where the one with fewer lines leads", endsAt(reason.wf) === RETURN_ENDS && fieldOf(reason.wf, "r3") === "reason" && same(reason.report.rulingsApplied, ["destination"]), JSON.stringify(reason.wf.steps.map((s) => s.route)));
  const closing = (name: string) => forms().map((s) => ({ ...s, page: { ...s.page, actions: s.page.actions.map((x) => (x.name === "Submit return" ? { ...x, name } : x)) } }));
  for (const name of ["Close account", "Send payment", "Terminate contract"]) {
    const harm = await bothJobs({ [idA]: says([], [], only("Reason")), [idB]: {} }, {}, SENTENCE, closing(name));
    check(`safety-r2-1: no list of a model makes a plan end on "${name}", nor can anybody rule for it`, harm.wf.steps.length === 0 && same(offers(harm), [["", ["rules"], false], [RETURN_ENDS, [idA], true]]), JSON.stringify(harm.report.disputes));
    const tried = await bothJobs({ [idA]: says([], [], only("Reason")), [idB]: {} }, { rulings: [onForm(RETURN_ENDS, ["", RETURN_ENDS])] }, SENTENCE, closing(name));
    check(`safety-r2-1: a ruling for it is no answer ("${name}")`, tried.wf.steps.length === 0 && same(tried.report.rulingsIgnored, ["destination"]), JSON.stringify(tried.report.disputes));
  }

  // The rest of the job works against the ruled plan.
  const CARE = "Make sure goods that come back are handled.\n1. Goods note\n2. Approval of the number of pieces\n3. Zzz qqq";
  const careful = await bothJobs({ [idA]: says(["return"], [map("r2", "r1", "bay"), map("r3", "r1", "bay")]), [idB]: says([], [map("r3", "o1", "lane")]) }, { rulings: [onForm(RETURN_ENDS, BOTH)] }, CARE);
  check("0.3: on the ruled form a judgment still waits for a ruling, and a step is a person's", fieldOf(careful.wf, "r2") === "count" && careful.report.disputes.some((d) => d.requirementId === "r2" && d.inForce === at("count", RETURN)) && careful.wf.steps.find((s) => s.requirementIds.includes("r2"))?.mode === "guide", JSON.stringify(careful.report.items));
  check("0.3: and elsewhere is what is not on it", same(careful.report.disputes.find((d) => d.requirementId === "r3")?.options.map((o) => [o.answer, o.elsewhere]), [[at("bay", RETURN), false], [at("lane"), true]]), JSON.stringify(careful.report.disputes));

  // Two forms that end in the same words.
  const alike = forms();
  for (const i of [2, 4]) [alike[i].label, alike[i].page.actions[0].name] = ["Finish", "Create"];
  const twins = await bothJobs({ [idA]: says(["return"]) }, {}, FORMS_TEXT, alike);
  check("0.3: two destinations never have the same words", same(twins.report.disputes[0]?.options.map((o) => o.label), [`Create on Finish (${ORDER})`, `Create on Finish (${RETURN})`]), JSON.stringify(twins.report.disputes));
}

async function fromNothing() {
  const nothing = (...more: Requirement[]) => parsedOf(reqOf("r1", "zzz qqq"), ...more);
  const on = (answer: string | null, ...among: string[]) => onForm(answer, [...new Set([...(answer === null ? [] : [answer]), ...among])]);
  const onReason = { [idA]: mapping([map("r1", "r1", "reason")]) };
  const open = await mapped(nothing(), onReason, {}, forms());
  check("0.3: where the rules place nothing the plan stays empty and the form is offered", open.rules.steps.length === 0 && open.wf.steps.length === 0 && same(open.report.disputes, [{ itemId: "destination", kind: "destination", requirementId: "", options: [{ answer: "", label: "No plan: the rules place nothing", members: ["rules"], elsewhere: false }, { answer: RETURN_ENDS, label: "Submit return on Finish return", members: [idA], elsewhere: false }], inForce: "" }]) && open.item("mapping:r1")?.note === "given up: it would change where the plan ends" && open.p.kindFor("mapFields") === "ensemble", JSON.stringify(open.report.disputes));
  const ruled = await mapped(nothing(), onReason, { rulings: [on(RETURN_ENDS, "")] }, forms());
  check("0.3: a ruling for it makes that plan", endsAt(ruled.wf) === RETURN_ENDS && fieldOf(ruled.wf, "r1") === "reason" && same(ruled.report.rulingsApplied, ["destination"]) && ruled.report.disputes.length === 0);
  check("0.3: and the item still says whose position it is, not the rules'", same(ruled.item("mapping:r1"), { id: "mapping:r1", kind: "mapping", job: "mapFields", subject: "r1", answers: [{ member: idA, answer: at("reason", RETURN), confidence: 0.9, counted: true }], outcome: "single", applied: at("reason", RETURN) }), JSON.stringify(ruled.item("mapping:r1")));
  const refused = await mapped(nothing(), onReason, { rulings: [on("", RETURN_ENDS)] }, forms());
  check("0.3: one for no plan settles it too", refused.wf.steps.length === 0 && refused.report.disputes.length === 0 && same(refused.report.rulingsApplied, ["destination"]) && refused.item("destination")?.applied === "");
  check("0.3: with nothing that counts there is no question", (await mapped(nothing(), { [idA]: mapping([map("r1", "r1", "reason", 0.4)]) }, {}, forms())).item("destination") === undefined);

  const two = nothing(reqOf("r2", "kkk jjj"), reqOf("r3", "vvv www"));
  const apart = { [idA]: mapping([map("r1", "r1", "reason")]), [idB]: mapping([map("r2", "o1", "lane"), map("r3", "r1", "bay")]) };
  const choice = await mapped(two, apart, {}, forms());
  check("0.3: each form that members name is offered, with those behind it", same(choice.report.disputes[0]?.options.map((o) => [o.answer, o.members]).sort(), [["", ["rules"]], [ORDER_ENDS, [idB]], [RETURN_ENDS, [idA, idB]]]), JSON.stringify(choice.report.disputes));
  const inOrder = await mapped(two, { [idA]: mapping([map("r2", "r1", "bay")]), [idB]: mapping([map("r1", "r1", "reason")]) }, {}, forms());
  check("0.3: in member order, whichever requirement each speaks of", same(inOrder.report.disputes[0]?.options[1]?.members, [idA, idB]), JSON.stringify(inOrder.report.disputes));
  const among = ["", ORDER_ENDS, RETURN_ENDS];
  const toOrder = await mapped(two, apart, { rulings: [on(ORDER_ENDS, ...among)] }, forms());
  check("0.3: and a ruling makes the plan of the one that was chosen", endsAt(toOrder.wf) === ORDER_ENDS && fieldOf(toOrder.wf, "r2") === "lane" && fieldOf(toOrder.wf, "r1") === undefined && toOrder.item("mapping:r1")?.applied === undefined, JSON.stringify(toOrder.report.items));

  // What a plan may not do, one that only members make does not either.
  const crowded = await mapped(two, { [idA]: mapping([map("r1", "r1", "reason"), map("r2", "r1", "reason")]) }, { rulings: [on(RETURN_ENDS, "")] }, forms());
  check("0.3: one requirement a field", fieldOf(crowded.wf, "r1") === "reason" && fieldOf(crowded.wf, "r2") === undefined && crowded.item("mapping:r2")?.note === "given up: the field already holds another requirement", JSON.stringify(crowded.report.items));
  const DATED = forms();
  DATED[3].page.fields.push(el("bay date", "Bay date", "textbox"));
  const dates = await mapped(parsedOf(reqOf("r1", "zzz qqq"), reqOf("r2", "kkk jjj", { expectation: { fieldHint: "kkk jjj", withinDays: 14 } })), { [idA]: mapping([map("r1", "r1", "bay date"), map("r2", "r1", "bay")]) }, { rulings: [on(RETURN_ENDS, "")] }, DATED);
  check("0.3: nor its date in another's", fieldOf(dates.wf, "r1") === "bay date" && fieldOf(dates.wf, "r2") === undefined && dates.item("mapping:r2")?.note === "given up: the date field beside it already holds another requirement", JSON.stringify(dates.report.items));
  const hidden = forms();
  hidden[3].page.fields.push(el("front", "Public link", "switch", { checked: false }));
  hidden[3].revealed = { "Public link": ["bay"] };
  const behind = { [idA]: mapping([map("r1", "r1", "bay")]) };
  check("0.3: no switch is turned to make a plan", (await mapped(nothing(), behind, {}, hidden)).item("destination") === undefined);
  const beside = await mapped(two, { [idA]: mapping([map("r1", "r1", "bay"), map("r2", "r1", "reason")]) }, { rulings: [on(RETURN_ENDS, "")] }, hidden);
  check("0.3: nor beside one that needs none", fieldOf(beside.wf, "r2") === "reason" && fieldOf(beside.wf, "r1") === undefined && !beside.wf.steps.some((s) => s.actions.some((a) => a.target === "front")), JSON.stringify(beside.report.items));
  const personal = forms();
  personal[3].page.fields.push(el("ok", "Manager approval", "textbox"));
  const approve = await mapped(nothing(), { [idA]: mapping([map("r1", "r1", "ok")]) }, { rulings: [on(RETURN_ENDS, "")] }, personal);
  check("0.3: a requirement that this puts into a person's field is a judgment from then on", fieldOf(approve.wf, "r1") === "ok" && same(approve.report.judgment, ["r1"]) && approve.wf.steps.find((s) => s.requirementIds.includes("r1"))?.mode === "guide" && approve.item("mapping:r1")?.note === "the field asks for a judgment", JSON.stringify(approve.report.items));

  const bays = forms();
  bays[3].page.fields.push(el("bay2", "Bay", "textbox"));
  bays[3].page.fields[3].required = true;
  const second = await mapped(parsedOf(reqOf("r1", "zzz qqq", { judgment: true })), { [idA]: mapping([map("r1", "r1", "bay2")]) }, { rulings: [on(RETURN_ENDS, "")] }, bays);
  check("0.3: of two fields that ask about it the one a member named is its place, and no note says otherwise", second.item("mapping:r1")?.applied === at("bay2", RETURN) && second.item("mapping:r1")?.note === undefined && second.wf.steps.flatMap((s) => s.actions).filter((a) => a.value === "{{req:r1}}").length === 2, JSON.stringify(second.report.items));

  // Readers that disagree about the only requirement: a person says where it goes, and then that it is this form.
  const split = { [idA]: mapping([map("r1", "r1", "reason")]), [idB]: mapping([map("r1", "r1", "bay")]) };
  check("0.3: a position in dispute makes no form an option", (await mapped(nothing(), split, {}, forms())).item("destination") === undefined);
  const toBay: Ruling = { itemId: "mapping:r1", answer: at("bay", RETURN), among: [at("bay", RETURN), at("reason", RETURN)], by: "Ada", at: 1 };
  const half = await mapped(nothing(), split, { rulings: [toBay] }, forms());
  check("0.3: one that a person ruled for does", same(half.report.disputes.map((d) => d.itemId), ["destination", "mapping:r1"]) && same(half.report.disputes[0].options[1]?.members, [idB]) && same(half.report.rulingsUnmet, ["mapping:r1"]), JSON.stringify(half.report.disputes));
  const whole = await mapped(nothing(), split, { rulings: [toBay, on(RETURN_ENDS, "")] }, forms());
  check("0.3: and with both rulings the plan follows", fieldOf(whole.wf, "r1") === "bay" && same(whole.report.rulingsApplied, ["destination", "mapping:r1"]) && whole.report.disputes.length === 0, JSON.stringify(whole.report.items));
}

/** What no reply may do over both jobs, on the recorded applications: only a ruling on the form changes where a plan ends. */
async function destinationsRecorded() {
  for (const id of DISCOVERED_TARGETS) {
    const { objective, appName, startUrl, states } = loadDiscovered(id);
    const own = await new HeuristicPlanner().parseObjective({ objectiveText: objective, appName });
    const plan = (p: EnsemblePlanner | HeuristicPlanner, parsed: ParsedObjective) => p.inferWorkflow({ parsed, states, graph: createGraph("g"), startUrl });
    const rules = await plan(new HeuristicPlanner(), own);
    const nouns = [...new Set(states.filter((s) => s.page.fields.length).map((s) => s.route.split("/").filter((x) => x && !x.startsWith(":") && x !== "new").at(-1) ?? "app"))];
    const [moved, ends]: [string[], Set<string>] = [[], new Set()];
    for (const noun of nouns) {
      const make = (rulings: Ruling[]) => planner({ rulings, call: async (_m, q) => (q.task === "mapFields" ? mapping() : { ok: true, result: { ...own, objectHints: [noun], targetBehavior: "Delete, remove and cancel everything", title: "Delete it" } }) });
      const p = make([]);
      const wf = await plan(p, await p.parseObjective({ objectiveText: objective, appName }));
      if (endsAt(wf) !== endsAt(rules)) moved.push(noun);
      const dispute = p.takeEnsemble().disputes.find((d) => d.kind === "destination");
      for (const o of dispute?.options ?? []) {
        ends.add(o.label);
        const q = make([onForm(o.answer, dispute!.options.map((x) => x.answer))]);
        const there = await plan(q, await q.parseObjective({ objectiveText: objective, appName }));
        if (endsAt(there) !== o.answer || !same(q.takeEnsemble().rulingsApplied, ["destination"])) moved.push(`${noun}: ${endsAt(there)} and not ${o.answer}`);
      }
    }
    console.log(`MEASURED ${id}: with each of ${nouns.length} route names as a model's object hint, the ends on offer: ${[...ends].join(" | ") || "the rules' alone"}`);
    check(`0.3: ${id}: no hint moves the end without a ruling, and each ruling is followed`, moved.length === 0, moved.join("; "));
  }
}

/** The rules' own comparison, and how the guard reads a field and a reply. */
async function smaller() {
  const city = (key: string, region: string, extra: Partial<SemanticElement> = {}) => el(key, "City", "textbox", { region, ...extra });
  const towns = [stateOf("g", ORDER, "Goods", [city("c1", "Billing"), city("c2", "Shipping"), el("x", "Item code", "textbox")], [el("b:next", "Next", "button")]), stateOf("h", ORDER, "Finish", [], [el("b:create", "Create order", "button", { commit: true })], "g")];
  const named = (fieldKey: string, fieldRoute: string, hint = "City") => parsedOf(reqOf("r1", hint, { keywords: ["city"], expectation: { fieldHint: hint, fieldKey, fieldRoute } }), reqOf("r2", "Item code"));
  const where = async (p: ParsedObjective) => fieldOf(await rulesPlan(p, towns), "r1");
  check("0.4: the rules take the field that is named exactly, also where another fits its name as well", same([await where(named("c1", ORDER)), await where(named("c2", ORDER))], ["c1", "c2"]) && same(await where(named("c2", ORDER, "zzz")), "c2"));
  check("0.4: on that route only, and a key that no field has changes nothing", same([await where(named("c2", RETURN)), await where(named("gone", ORDER)), await where(named("c2", RETURN, "zzz"))], ["c1", "c1", undefined]));

  // Rule 8 reads a field as the runner does.
  const ASKS = "needs a person: the field asks for a judgment";
  const into = async (field: SemanticElement, heading = "Goods") => {
    const states = [stateOf("g", ORDER, heading, [el("x", "Item code", "textbox"), field], [el("b:next", "Next", "button")]), stateOf("h", ORDER, "Finish", [], [el("b:create", "Create order", "button", { commit: true })], "g")];
    const m = await mapped(parsedOf(reqOf("r1", "Item code"), reqOf("r2", "zzz qqq")), { [idA]: mapping([map("r2", "g", "f")]) }, {}, states);
    return m.item("mapping:r2")?.note ?? fieldOf(m.wf, "r2");
  };
  // As the snapshot gives them: `under` is what a field stands under without what stands over the whole screen.
  check("0.8: a heading over the whole screen makes no field of it a judgment", (await into(el("f", "Shelf", "textbox", { region: "Review", under: [] }))) === "f" && (await into(el("f", "Shelf", "textbox", { region: "Step 2 of 3 · Confirm", under: [] }))) === "f");
  check("0.8: nor does the heading of the page", (await into(el("f", "Shelf", "textbox", { region: "Budget approval", path: ["Budget approval"], under: [] }), "Budget approval")) === "f");
  check("0.8: a section over a part of the screen is read, as the runner reads it", (await into(el("f", "Shelf", "textbox", { region: "Review", under: ["Review"] }))) === ASKS);
  check("0.8: a section or a group that names a judgment does", (await into(el("f", "Shelf", "textbox", { region: "Budget approval" }))) === ASKS && (await into(el("f", "Shelf", "textbox", { group: "Budget approval" }))) === ASKS);
  check("0.8: and so does the help text", (await into(el("f", "Shelf", "textbox", { description: "As approved by the manager" }))) === ASKS);
  const byHand: Ruling = { itemId: "mapping:r2", answer: at("f"), among: [at("f"), at("x")], by: "Ada", at: 1 };
  const reviewed = [stateOf("g", ORDER, "Goods", [el("x", "Item code", "textbox"), el("f", "Shelf", "textbox", { region: "Review", under: [] })], [el("b:next", "Next", "button")]), stateOf("h", ORDER, "Finish", [], [el("b:create", "Create order", "button", { commit: true })], "g")];
  check("0.8: a ruling reads it the same way", (await mapped(parsedOf(reqOf("r1", "Item code"), reqOf("r2", "zzz qqq")), { [idA]: mapping([map("r2", "g", "f")]), [idB]: mapping([map("r2", "g", "x")]) }, { rulings: [byHand] }, reviewed)).report.judgment.length === 0);

  const wordy = await mapped(usual(), { [idA]: mapping([{ ...map("r3", "o2", "f:carrier"), rationale: "m".repeat(900) }], [mode("o1", "guide", `${"w".repeat(499)}xyz`)]) });
  check("0.9: a rationale is cut to 500 characters", stepOn(wordy.wf, "o1")?.modeRationale === `${"w".repeat(499)}x (language model)`, String(stepOn(wordy.wf, "o1")?.modeRationale.length));
  check("0.9: where the reply is read", (MappingReader.schema.parse({ mappings: [{ ...map("r3", "o2", "f"), rationale: "m".repeat(900) }], stepModes: [] }).mappings[0].rationale.length) === 500);

  // 0.7, 0.5: switches.
  const SWITCH = el("front", "Public link", "switch", { checked: false });
  const linked = (front: SemanticElement = SWITCH) => [stateOf("g", ORDER, "Goods", [el("x", "Item code", "textbox"), front, el("note", "Link note", "textbox"), el("extra", "Extra words", "textbox"), el("notes", "Notes", "textbox")], [el("b:next", "Next", "button")], undefined, { revealed: { "Public link": ["note", "extra"] } }), stateOf("h", ORDER, "Finish", [], [el("b:create", "Create order", "button", { commit: true })], "g")];
  const turned = (wf: Workflow) => wf.steps.flatMap((s) => s.actions).filter((a) => a.target === "front").map((a) => a.value);
  const weak = (id: string, word: string, extra: Partial<Requirement> = {}) => reqOf(id, `${word} zzz qqq ppp nnn`, extra);
  const both = await mapped(parsedOf(weak("r1", "note"), reqOf("r2", "Extra words"), reqOf("r3", "Item code")), { [idA]: mapping([map("r1", "g", "notes")]) }, {}, linked());
  check("0.7: a switch that another field still needs stays on", same(turned(both.wf), ["true"]) && fieldOf(both.wf, "r1") === "notes" && both.item("mapping:r1")?.note === undefined);
  const holds = await mapped(parsedOf(weak("r1", "note"), reqOf("r2", "Public link")), { [idA]: mapping([map("r1", "g", "notes")]) }, {}, linked());
  check("0.7: and one that holds a requirement's own value", turned(holds.rules).includes("{{req:r2}}") && turned(holds.wf).includes("{{req:r2}}"), JSON.stringify([turned(holds.rules), turned(holds.wf), holds.report.items]));
  const last = await mapped(parsedOf(weak("r1", "note"), reqOf("r2", "Item code")), { [idA]: mapping([map("r1", "g", "notes")]) }, { rulings: [] }, linked(el("front", "Public link", "checkbox", { checked: false })));
  check("0.7: a box is a switch here", turned(last.rules).length === 1 && turned(last.wf).length === 0 && last.item("mapping:r1")?.note === "Public link on Goods is no longer switched on", JSON.stringify(last.report.items));
  const needed = linked();
  needed[0].page.fields[3].required = true;
  const onto = await mapped(parsedOf(reqOf("r1", "Item code"), reqOf("r2", "zzz qqq")), { [idA]: mapping([map("r2", "g", "front")]) }, {}, needed);
  check("0.5: no requirement goes into a control that the rules turn on for a field behind it", same(turned(onto.rules), ["true"]) && same(onto.wf.steps, onto.rules.steps) && onto.item("mapping:r2")?.note === "given up: the rules turn this control on for something else: Public link on Goods", JSON.stringify(onto.report.items));
  const unfolds = [stateOf("g", ORDER, "Goods", [el("x", "Item code", "textbox"), el("note", "Link note", "textbox")], [el("front", "Public link", "link", { expanded: false }), el("b:next", "Next", "button")], undefined, { revealed: { "Public link": ["note"] } }), linked()[1]];
  check("0.5: only a tab or a button opens a part of the screen", same((await mapped(parsedOf(reqOf("r1", "Item code"), reqOf("r2", "zzz qqq")), { [idA]: mapping([map("r2", "g", "note")]) }, {}, unfolds)).item("mapping:r2")?.note, "given up: it would add a value the rules did not enter: Public link would be switched on"));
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
      // The same with a person's answer to most of what is open.
      const rulings = report.disputes.filter((d) => d.kind === "mapping" && random() < 0.8).map((d): Ruling => ({ itemId: d.itemId, answer: random() < 0.2 ? null : pick(d.options).answer, among: d.options.map((o) => o.answer), by: "Ada", at: seed }));
      const q = planner({ models: [A, B, C], call: answering(replies), rulings });
      const ruled = await plan(q, input);
      const lists = q.takeEnsemble();
      fault("a ruling is in no list, or in two", !same([...lists.rulingsApplied, ...lists.rulingsUnmet, ...lists.rulingsIgnored].sort(), rulings.map((r) => r.itemId).sort()));
      for (const w of [got, ruled]) fault("a field lost what the rules entered, or takes something for two", crowdedFields(own, w, input.requirements).length > 0);
    }
    check(`${id}: no made-up reply raises a step, moves a judgment, touches the commit or decides a dispute`, broken.length === 0, broken.join("; "));
  }
}

(async () => {
  for (const part of [positions, members, budget, guests, objectives, mappings, decisionModel, rulings, modes, reports, reviewed, reviewedReadings, reviewedAgain, reviewedReadingsAgain, ruledTogether, reviewedThird, reviewedReadingsThird, judgmentRule, closed, delegates, again, destinations, fromNothing, smaller, destinationsRecorded, applications]) await part();
  check("nothing was rejected behind the checks' back", unhandled.length === 0, String(unhandled[0]));
  globalThis.setTimeout = realSetTimeout;
  console.log(failed ? `\n${failed} of ${count} check(s) failed` : `\nAll checks passed (${count})`);
  process.exit(failed ? 1 : 0);
})();
