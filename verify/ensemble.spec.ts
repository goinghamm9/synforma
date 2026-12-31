/**
 * The planning ensemble (no browser, no key, no network). Run from synforma/:
 *   npx --yes tsx@4 verify/ensemble.spec.ts
 * Several readers answer the same two jobs side by side. Verified here: who is a member and who is asked; that a call
 * which throws, never settles, answers late or answers nonsense ends as that member's failure and nothing else; each
 * budget limit at its edge; what the table makes of answers that agree, differ, are weak or name something impossible;
 * that nothing is chosen in a dispute until a person rules; that no step ever automates more than the rules allow; that
 * the order of the replies changes nothing; and what the rule readers say about the five recorded applications.
 * Time is an injected clock and a stand-in for setTimeout, so no check waits for a deadline.
 */
import type { Decider } from "../lib/synforma/decisions/types";
import type { DiscoveredState } from "../lib/synforma/engine/explorer";
import {
  DEFAULT_ENSEMBLE_BUDGET,
  EnsemblePlanner,
  positionLabel,
  positionOf,
  type EnsembleItem,
  type EnsembleOptions,
  type EnsembleReport,
  type MemberCall,
  type MemberReply,
  type Ruling,
} from "../lib/synforma/ensemble";
import { createGraph, nodeId } from "../lib/synforma/graph/work-graph";
import { similarity } from "../lib/synforma/interaction/text";
import { createPlanner, plannerLabel } from "../lib/synforma/planner";
import { REMOTE_DEADLINE_MS } from "../lib/synforma/planner/deadlines";
import { HeuristicPlanner } from "../lib/synforma/planner/heuristic";
import { PlannerRequestSchema, type PlannerRequest } from "../lib/synforma/planner/protocol";
import { RemotePlanner, ROUTE_ERRORS } from "../lib/synforma/planner/remote";
import type { PlannerWait } from "../lib/synforma/planner/types";
import type { PageModel, ParsedObjective, Requirement, SemanticElement, Workflow } from "../lib/synforma/types";
import { DISCOVERED_TARGETS, loadDiscovered } from "./fixtures/discovered";

let failed = 0;
function check(name: string, ok: boolean, detail = "") {
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ` — ${detail}` : ""}`);
  if (!ok) failed += 1;
}
const text = (value: unknown) => JSON.stringify(value);
const same = (a: unknown, b: unknown) => text(a) === text(b);

// ── Time: a clock moved by hand, and timers fired by hand ──
const realSetTimeout = globalThis.setTimeout;
const realClearTimeout = globalThis.clearTimeout;
let timers: { fire: () => void; ms: number }[] = [];
function holdTimers() {
  timers = [];
  (globalThis as { setTimeout: unknown }).setTimeout = (fire: () => void, ms = 0) => {
    const timer = { fire, ms };
    timers.push(timer);
    return timer;
  };
  (globalThis as { clearTimeout: unknown }).clearTimeout = (timer: unknown) => void (timers = timers.filter((t) => t !== timer));
}
function releaseTimers() {
  globalThis.setTimeout = realSetTimeout;
  globalThis.clearTimeout = realClearTimeout;
}
/** Lets every promise that can move, move. */
const settle = () => new Promise<void>((resolve) => setImmediate(() => setImmediate(() => resolve())));

// ── Fixture: a three-step form, its list, and an unrelated form ──
const el = (key: string, name: string, role: SemanticElement["role"], extra: Partial<SemanticElement> = {}): SemanticElement => ({ key, name, role, visible: true, path: [], ...extra });
function stateOf(id: string, label: string, route: string, fields: SemanticElement[], actions: SemanticElement[], depth: number, parentId?: string): DiscoveredState {
  const page: PageModel = { url: route, title: label, heading: label, headings: [label], landmarks: [], elements: [...fields, ...actions], fields, actions, alerts: [], dialogs: [], tables: [], definitions: [], fingerprint: id, capturedAt: 0 };
  return { id, label, route, url: route, page, path: [], depth, parentId, revealed: {}, screenNodeId: `screen:${id}` };
}
const NEW = "/app/requests/new";
const basics = () =>
  stateOf("basics", "Basics", NEW, [el("f:title", "Request title", "textbox", { required: true }), el("f:amount", "Amount", "textbox"), el("f:zone", "Zone", "textbox")], [el("a:next", "Next", "button")], 1, "list");
const approval = () =>
  stateOf(
    "approval",
    "Approval",
    NEW,
    [el("f:dm", "Decision-maker", "combobox", { options: ["Select", "Helen Marsh", "Sam Lee"] }), el("f:funding", "Funding stage", "combobox", { options: ["Unknown", "Approved", "Allocated"] }), el("f:proxy", "Delegate", "textbox")],
    [el("a:next", "Next", "button")],
    2,
    "basics",
  );
const review = () => stateOf("review", "Review", NEW, [el("f:memo", "Memo", "textbox")], [el("a:create", "Create request", "button", { commit: true })], 3, "approval");
const suppliers = () => stateOf("suppliers", "Suppliers", "/app/suppliers", [el("f:rating", "Rating", "textbox"), el("f:contact", "Contact email", "textbox")], [el("a:save", "Save supplier", "button", { commit: true })], 1);
const list = () => stateOf("list", "Requests", "/app/requests", [], [el("a:new", "New request", "link")], 0);
const form = () => [basics(), approval(), review(), suppliers(), list()];
const at = (stateId: string, key: string, states = form()) => {
  const s = states.find((x) => x.id === stateId)!;
  return positionOf(s, s.page.fields.find((f) => f.key === key)!);
};

const OBJECTIVE = `I want staff to file a request for new equipment.
1. A named decision-maker contact
2. Funding stage (Approved or Allocated)
3. An amount recorded
4. Territory code noted
Staff must never share supplier prices outside the company.
Success is every request meeting all four.`;
const PROSE = "I want staff to file a request for new equipment.";
const appName = "Requests";

const heuristic = new HeuristicPlanner();
const rulesParse = (objectiveText = OBJECTIVE) => heuristic.parseObjective({ objectiveText, appName });
const rulesPlan = (parsed: ParsedObjective, states = form()) => heuristic.inferWorkflow({ parsed, states, graph: createGraph("rules"), startUrl: "/app" });

// ── Replies ──
const reading = (over: Partial<ParsedObjective> = {}): ParsedObjective => ({ title: "", population: "", targetBehavior: "", requirements: [], policyConstraints: [], successDefinition: "", objectHints: [], entryHints: [], confidence: 0.5, ...over });
const req = (t: string, over: Partial<Requirement> = {}): Requirement => ({ id: "x", text: t, kind: "field", keywords: ["wrong"], judgment: false, ...over });
type Map1 = [requirementId: string, stateId: string, fieldKey: string, confidence?: number];
type Mode1 = [stateId: string, mode: "guide" | "assist" | "act", rationale?: string];
const mapping = (maps: Map1[] = [], modes: Mode1[] = []) => ({
  mappings: maps.map(([requirementId, stateId, fieldKey, confidence = 0.9]) => ({ requirementId, stateId, fieldKey, confidence, rationale: "why" })),
  stepModes: modes.map(([stateId, mode, rationale = "because"]) => ({ stateId, mode, rationale })),
});
const ok = (result: unknown, meta?: unknown): MemberReply => ({ ok: true, result, meta });
const TOKENS = (n: number) => ({ usage: { inputTokens: n, outputTokens: 0 } });

const model = (name: string) => ({ configured: true, provider: "claude", model: name });
const ID = (name: string) => `model:claude/${name}`;
type Script = Record<string, (request: PlannerRequest, signal: AbortSignal) => unknown>;
/** Answers by model name; a model without a line answers with something empty and valid. */
const scripted =
  (script: Script): MemberCall =>
  (member, request, signal) =>
    (script[member.model ?? ""]?.(request, signal) ?? Promise.resolve(ok(request.task === "mapFields" ? mapping() : reading()))) as Promise<MemberReply>;

const planner = (over: Partial<EnsembleOptions> = {}) => new EnsemblePlanner({ models: [], call: scripted({}), now: () => 1_000, ...over });
const parseWith = (p: EnsemblePlanner, objectiveText = OBJECTIVE) => p.parseObjective({ objectiveText, appName });
const item = (report: EnsembleReport, id: string): EnsembleItem | undefined => report.items.find((i) => i.id === id);
const jobOf = (report: EnsembleReport, id: string, job: "parseObjective" | "mapFields") => report.members.find((m) => m.id === id)?.jobs[job];
const brief = (i: EnsembleItem | undefined) => (i ? `${i.outcome} ${i.applied ?? "-"} ${i.note ?? ""} ${text(i.answers)}` : "no item");

interface Mapped {
  planner: EnsemblePlanner;
  wf: Workflow;
  report: EnsembleReport;
  rules: Workflow;
}
/** One mapping job where each argument of `answers` is a model's answer. */
async function mapped(answers: unknown[], over: Partial<EnsembleOptions> = {}, opts: { states?: DiscoveredState[]; parsed?: ParsedObjective } = {}): Promise<Mapped> {
  const parsed = opts.parsed ?? (await rulesParse());
  const states = opts.states ?? form();
  const script: Script = Object.fromEntries(answers.map((a, i) => [`m${i + 1}`, async () => ok(a)]));
  const p = planner({ models: answers.map((_, i) => model(`m${i + 1}`)), call: scripted(script), ...over });
  const wf = await p.inferWorkflow({ parsed, states, graph: createGraph("own"), startUrl: "/app" });
  return { planner: p, wf, report: p.takeEnsemble(), rules: await rulesPlan(parsed, states) };
}
/** Where a plan has a requirement, as a position. */
function whereIs(wf: Workflow, id: string): string | undefined {
  for (const s of wf.steps) {
    const fill = s.actions.find((a) => a.value === `{{req:${id}}}`);
    if (fill) return `${s.route}::${fill.target}`;
  }
  return undefined;
}

const fakeDecider = (over: Partial<Decider> = {}): Decider => ({
  name: "Fake",
  lastError: null,
  chooseField: async () => null,
  chooseControl: async () => null,
  assessCommits: async () => null,
  chooseMapping: async () => ({ key: null, name: null, probability: 0.9, confidence: 0.9, latencyMs: 1 }),
  assessJudgment: async () => [],
  ...over,
});
const choosing = (key: string, probability: number): Decider["chooseMapping"] => async () => ({ key, name: key, probability, confidence: probability, latencyMs: 1 });

async function membersAndPositions() {
  // The fixture is worth something only when the rules leave a gap and place the rest.
  const base = await rulesParse();
  const wf = await rulesPlan(base);
  check("fixture: the rules place three requirements and leave the fourth", whereIs(wf, "r1") === at("approval", "f:dm") && whereIs(wf, "r2") === at("approval", "f:funding") && whereIs(wf, "r3") === at("basics", "f:amount") && whereIs(wf, "r4") === undefined, text(wf.steps.map((s) => [s.title, s.mode, s.requirementIds])));
  check("fixture: the commit is a step of its own and the decision-maker is a judgment", wf.steps.at(-1)?.commit === true && base.requirements[0].judgment && base.policyConstraints.length === 1, text(base.policyConstraints));

  const p = planner({
    models: [model("a"), { configured: false, provider: "openai", model: "off" }, { configured: true, provider: "none" }, { configured: true, provider: "heuristic", model: "x" }, model("a"), { configured: true, provider: "local" }],
    decider: fakeDecider(),
  });
  check("members: the three rule readers, then configured models once each, then the decision model", same(p.takeEnsemble().members, [
    { id: "rules", kind: "rules", jobs: {} },
    { id: "rules:names", kind: "rules", jobs: {} },
    { id: "rules:options", kind: "rules", jobs: {} },
    { id: "model:claude/a", provider: "claude", model: "a", kind: "model", jobs: {} },
    { id: "model:local", provider: "local", kind: "model", jobs: {} },
    { id: "decision", kind: "decision", jobs: {} },
  ]), text(p.takeEnsemble().members));

  const rows = stateOf("rows", "Items", "/i", [el("q1", "Quantity", "textbox"), el("q2", "Quantity (line 2)", "textbox"), el("q3", "QUANTITY (Row 13)", "textbox"), el("p3", "Price (item 3)", "textbox"), el("p2", "Price (Item 2)", "textbox"), el("n", "Quantity needed", "textbox"), el("s1", "Notes", "textbox"), el("s2", "Notes", "textbox")], [], 1);
  const pos = rows.page.fields.map((f) => positionOf(rows, f));
  check("a position is the route and the key", pos[0] === "/i::q1" && pos[5] === "/i::n");
  check("rows of one field share the position of the one without a marker", pos[1] === pos[0] && pos[2] === pos[0], text(pos));
  check("rows that all have a marker share the position of the lowest number", pos[3] === "/i::p2" && pos[4] === "/i::p2");
  check("two unmarked fields of one name are not rows of each other", pos[6] !== pos[7]);
  const mixed = stateOf("mixed", "Mixed", "/m", [el("a", "Notes", "textbox"), el("b", "Notes", "textbox"), el("c", "Notes (line 2)", "textbox")], [], 1);
  check("… also beside a row, which belongs to the first of them", same(mixed.page.fields.map((f) => positionOf(mixed, f)), ["/m::a", "/m::b", "/m::a"]));
  const other = { ...rows, id: "other", label: "Elsewhere" };
  check("the same key on another state of the route is the same position, on another route it is not", positionOf(other, other.page.fields[0]) === pos[0] && positionOf({ ...rows, route: "/j" }, rows.page.fields[0]) !== pos[0]);
  check("a label is the name without marker, then the state's label", positionLabel(pos[0], [rows]) === "Quantity on Items" && positionLabel(pos[3], [rows]) === "Price on Items", positionLabel(pos[3], [rows]));
  check("a position nobody has is its own label", positionLabel("/gone::x", [rows]) === "/gone::x");
}

async function requests() {
  const seen: { id: string; task: string; request: PlannerRequest }[] = [];
  const spy: MemberCall = async (member, request) => {
    seen.push({ id: member.id, task: request.task, request: structuredClone(request) });
    // A member that scribbles on what it was handed.
    if (request.task === "mapFields") {
      request.parsed.requirements.length = 0;
      request.states.length = 0;
    }
    return ok(request.task === "mapFields" ? mapping([["r4", "basics", "f:zone"]]) : reading({ title: `from ${member.model}` }));
  };
  const p = planner({ models: [model("a"), model("b")], call: spy });
  const parsed = await parseWith(p);
  const states = form();
  states.push(stateOf("empty", "No fields", "/app/empty", [], [], 1));
  const before = text([parsed, states]);
  await p.inferWorkflow({ parsed, states, graph: createGraph("g"), startUrl: "/app" });
  check("each model is asked once per job, in member order", same(seen.map((s) => [s.id, s.task]), [[ID("a"), "parseObjective"], [ID("b"), "parseObjective"], [ID("a"), "mapFields"], [ID("b"), "mapFields"]]));
  check("every model gets the same request, whatever another did with its copy", same(seen[0].request, seen[1].request) && same(seen[2].request, seen[3].request));
  check("a member cannot change the input", text([parsed, states]) === before);
  check("requests are the protocol's own", seen.every((s) => PlannerRequestSchema.safeParse(s.request).success));

  let remote: unknown;
  (globalThis as { fetch: unknown }).fetch = async (_url: unknown, init: { body: string }) => {
    remote = JSON.parse(init.body);
    return { ok: false, status: 503, json: async () => ({}) };
  };
  await new RemotePlanner("claude", "/api/planner").inferWorkflow({ parsed, states, graph: createGraph("g"), startUrl: "/app" });
  check("the mapping request is the remote planner's, field for field", same(remote, seen[2].request));
}

async function failures() {
  const base = await rulesParse();
  const good = async () => ok(reading({ title: "Good title" }), TOKENS(10));
  const evil = JSON.parse('{"__proto__": {"polluted": true}, "title": "x"}') as unknown;
  const circular: Record<string, unknown> = {};
  circular.self = circular;
  const cases: [string, () => unknown, string][] = [
    ["throws at once", () => { throw new Error("secret"); }, "call failed"],
    ["rejects", () => Promise.reject(new Error("secret")), "call failed"],
    ["answers nothing", async () => undefined, "call failed"],
    ["answers null", async () => null, "call failed"],
    ["answers a string", async () => "ok", "call failed"],
    ["says ok with a word", async () => ({ ok: "yes", result: reading() }), "call failed"],
    ["answers with a getter that throws", async () => ({ get ok() { throw new Error("secret"); } }), "call failed"],
    ["reports a known error", async () => ({ ok: false, error: "planner provider rate limited" }), "planner provider rate limited"],
    ["reports an unknown error", async () => ({ ok: false, error: "secret text" }), "call failed"],
    ["reports an error that is no text", async () => ({ ok: false, error: { secret: 1 } }), "call failed"],
    ["has no result", async () => ({ ok: true }), "answer did not match the schema"],
    ["answers another shape", async () => ok({ title: 7 }), "answer did not match the schema"],
    ["answers a circular object", async () => ok(circular), "answer did not match the schema"],
    ["answers a big number", async () => ok(BigInt(10)), "answer did not match the schema"],
    ["carries __proto__", async () => ok(evil), "answer did not match the schema"],
    ["answers a text longer than any objective", async () => ok(reading({ title: "x".repeat(2_000_000) })), "answer did not match the schema"],
    ["lists thousands of constraints", async () => ok(reading({ policyConstraints: Array.from({ length: 20_000 }, (_, i) => `never do ${i}`) })), "answer did not match the schema"],
  ];
  for (const [name, answer, reason] of cases) {
    const p = planner({ models: [model("bad"), model("good")], call: scripted({ bad: answer as Script[string], good }) });
    const parsed = await parseWith(p);
    const report = p.takeEnsemble();
    const job = jobOf(report, ID("bad"), "parseObjective");
    const [record] = p.takeCalls();
    check(`a member that ${name} has failed, and the others count`, job?.status === "failed" && job.reason === reason && record.fallbackReason === reason && parsed.title === "Good title" && parsed.requirements.length === base.requirements.length, text(job));
    check(`… and no foreign text is kept (${name})`, !/secret|xxxx|polluted/.test(text([report, record, parsed])));
  }
  check("nothing reached Object.prototype", ({} as { polluted?: unknown }).polluted === undefined);
  check("the route's error texts come from the remote planner", ROUTE_ERRORS.includes("planner timed out"));

  const alone = planner({ models: [model("bad")], call: scripted({ bad: cases[0][1] as Script[string] }) });
  check("with no answering model the parse is the rules' own", same(await parseWith(alone), base) && alone.kindFor("parseObjective") === "heuristic");
  const states = form();
  const after = await alone.inferWorkflow({ parsed: base, states, graph: createGraph("g"), startUrl: "/app" });
  check("a failure in one job does not keep the member from being asked in the next", alone.takeCalls().length === 2 && after.steps.length > 0);

  // Weak and impossible, but valid.
  const odd = await mapped([
    { mappings: [["__proto__", "basics", "f:zone"], ["r4", "basics", "f:gone"], ["r4", "__proto__", "f:zone"], ["r9", "basics", "f:zone"], ["constructor", "constructor", "constructor"]].map(([requirementId, stateId, fieldKey]) => ({ requirementId, stateId, fieldKey, confidence: 1, rationale: "x".repeat(500_000) })), stepModes: [{ stateId: "gone", mode: "guide", rationale: "x" }] },
  ]);
  check("mappings and modes that name nothing real change nothing", same(odd.wf.steps, odd.rules.steps) && item(odd.report, "mapping:r4")?.outcome === "silent" && odd.report.items.every((i) => i.kind === "mapping"), brief(item(odd.report, "mapping:r4")));
  check("… and the reply still counts as answered", jobOf(odd.report, ID("m1"), "mapFields")?.status === "answered" && odd.planner.kindFor("mapFields") === "heuristic");
}

async function time() {
  holdTimers();
  let clock = 0;
  const now = () => clock;
  const waits: (PlannerWait | null)[] = [];
  const signals: Record<string, AbortSignal> = {};
  const answerLate: ((r: MemberReply) => void)[] = [];
  const p = planner({
    models: [model("hangs"), model("quick")],
    now,
    callDeadlineMs: 5_000,
    budget: { maxWallClockMs: 8_000 },
    call: scripted({
      hangs: (request, signal) => {
        signals[request.task] = signal;
        return new Promise<MemberReply>((resolve) => answerLate.push(resolve));
      },
      quick: async (request, signal) => {
        signals.quick = signal;
        return ok(request.task === "mapFields" ? mapping([["r4", "basics", "f:zone"]]) : reading({ title: "Quick" }));
      },
    }),
  });
  p.onWait = (w) => waits.push(w);
  let done = false;
  const job = parseWith(p).then((r) => ((done = true), r));
  await settle();
  check("the job waits for a member that has not answered", !done && timers.length === 1 && timers[0].ms === 5_000);
  check("the wait is announced with the job's own deadline", same(waits, [{ kind: "ensemble", task: "parseObjective", since: 0, deadlineMs: 5_000 }]), text(waits));
  check("calls count as soon as they are made, and an unfinished job is not in the report", p.takeEnsemble().budget.calls === 2 && p.takeEnsemble().items.length === 0 && p.takeCalls().length === 0);
  clock = 5_000;
  timers[0].fire();
  const parsed = await job;
  const report = p.takeEnsemble();
  check("a call that never settles is abandoned at the deadline", same(jobOf(report, ID("hangs"), "parseObjective")?.reason, "no answer in time") && jobOf(report, ID("hangs"), "parseObjective")?.latencyMs === 5_000, text(jobOf(report, ID("hangs"), "parseObjective")));
  check("the job goes on with the members that answered", parsed.title === "Quick");
  check("only the abandoned call's signal is aborted", signals.parseObjective.aborted && !signals.quick.aborted);
  check("the end of the wait is announced", waits.length === 2 && waits[1] === null);
  check("the wait is counted, and no timer is left behind", report.budget.waitedMs === 5_000);
  const calls = p.takeCalls();
  answerLate[0](ok(reading({ title: "Too late" })));
  await settle();
  check("a reply after the deadline changes nothing and is recorded nowhere", same(p.takeEnsemble(), report) && p.takeCalls().length === 0 && calls.length === 2 && calls[0].fallbackReason === "no answer in time");

  // The second job has 3 s left of the 8.
  timers = [];
  const second = p.inferWorkflow({ parsed, states: form(), graph: createGraph("g"), startUrl: "/app" });
  await settle();
  check("a later job's deadline is what is left of the wall clock", timers.length === 1 && timers[0].ms === 3_000 && waits[2]?.deadlineMs === 3_000, text(timers));
  clock = 8_000;
  timers[0].fire();
  const wf = await second;
  check("the answering member's mapping is used", whereIs(wf, "r4") === at("basics", "f:zone"));
  check("the time budget is used up and not exceeded", p.takeEnsemble().budget.waitedMs === 8_000);
  check("with no time left nothing is configured to be asked", (await (async () => { await parseWith(p); return p.takeEnsemble(); })()).members.filter((m) => m.kind === "model").every((m) => m.jobs.parseObjective?.reason === "budget: time" && m.jobs.parseObjective.status === "dropped"));
  check("… and no wait is announced", waits.length === 4 && waits[3] === null);

  // The clock decides what is late, even when the timer has not fired.
  clock = 0;
  const resolvers: ((r: MemberReply) => void)[] = [];
  const edge = (reply: number) => {
    clock = 0;
    resolvers.length = 0;
    const q = planner({ models: [model("x"), model("silent")], now, callDeadlineMs: 100, call: () => new Promise((resolve) => resolvers.push(resolve)) });
    const run = parseWith(q);
    return { q, run, answer: () => ((clock = reply), resolvers[0](ok(reading({ title: "Edge" })))) };
  };
  const late = edge(101);
  late.answer();
  check("a reply the clock calls late is late, and ends the wait for everyone", (await late.run).title !== "Edge" && late.q.takeEnsemble().members.filter((m) => m.kind === "model").every((m) => m.jobs.parseObjective?.reason === "no answer in time") && late.q.takeEnsemble().budget.waitedMs === 100);
  timers = [];
  const exact = edge(100);
  exact.answer();
  await settle();
  timers[0].fire();
  check("a reply exactly at the deadline is in time", (await exact.run).title === "Edge" && jobOf(exact.q.takeEnsemble(), ID("x"), "parseObjective")?.latencyMs === 100);

  timers = [];
  const wide = planner({ models: [model("x")], callDeadlineMs: 1e15, budget: { maxWallClockMs: 1e14 }, call: () => new Promise(() => {}) });
  void parseWith(wide);
  check("a deadline longer than a timer can hold does not fire at once", timers[0].ms > 1e9 && timers[0].ms < 2 ** 31);
  timers = [];
  const plain = planner({ models: [model("x")], call: () => new Promise(() => {}) });
  void parseWith(plain);
  check("the default deadline is the remote planner's", timers[0].ms === REMOTE_DEADLINE_MS);

  // The decision model hangs.
  timers = [];
  let questions = 0;
  let release: (v: null) => void = () => {};
  const quietWaits: unknown[] = [];
  const d = planner({
    now,
    callDeadlineMs: 50,
    decider: fakeDecider({ chooseMapping: () => (questions++, new Promise((r) => (release = r))), assessJudgment: async () => (questions++, []) }),
  });
  d.onWait = (w) => quietWaits.push(w);
  const run = d.inferWorkflow({ parsed: await rulesParse(), states: form(), graph: createGraph("g"), startUrl: "/app" });
  await settle();
  timers[0].fire();
  await run;
  check("a decision model that never answers is given up as well", jobOf(d.takeEnsemble(), "decision", "mapFields")?.reason === "no answer in time");
  release(null);
  await settle();
  check("… and is asked nothing more afterwards", questions === 1, String(questions));
  check("onWait is not called for a job that asks no model, and the decision model leaves no record", quietWaits.length === 0 && d.takeCalls().length === 0);
  releaseTimers();
}

async function budgets() {
  check("the default budget", same(DEFAULT_ENSEMBLE_BUDGET, { maxMembers: 5, maxRounds: 1, maxDepth: 1, maxCalls: 10, maxTokens: 60_000, maxWallClockMs: 2 * REMOTE_DEADLINE_MS + 4_000 }));
  const refused = (budget: object) => {
    try {
      planner({ budget });
      return false;
    } catch (e) {
      return e instanceof RangeError;
    }
  };
  for (const budget of [{ maxRounds: 2 }, { maxRounds: 0 }, { maxDepth: 2 }, { maxCalls: 1.5 }, { maxTokens: -1 }, { maxMembers: NaN }, { maxWallClockMs: Infinity }, { maxCalls: "3" }]) check(`a budget of ${Object.entries(budget)[0].join(" ")} is refused`, refused(budget));
  check("a budget of zero and single values are accepted", !refused({ maxCalls: 0, maxTokens: 0, maxMembers: 0, maxWallClockMs: 0 }) && !refused({ maxRounds: 1, maxCalls: undefined }) && planner({ budget: { maxCalls: 3 } }).takeEnsemble().budget.limit.maxTokens === 60_000);

  const both = async (over: Partial<EnsembleOptions>, meta: unknown = TOKENS(10)) => {
    const asked: string[] = [];
    const p = planner({ models: [model("a"), model("b"), model("c")], call: async (m, r) => (asked.push(`${m.model} ${r.task}`), ok(r.task === "mapFields" ? mapping() : reading(), meta)), ...over });
    const parsed = await parseWith(p);
    const before = p.kindFor("mapFields");
    await p.inferWorkflow({ parsed, states: form(), graph: createGraph("g"), startUrl: "/app" });
    const report = p.takeEnsemble();
    const say = (name: string, job: "parseObjective" | "mapFields") => jobOf(report, ID(name), job)?.reason ?? jobOf(report, ID(name), job)?.status;
    return { asked, before, report, say };
  };
  const members = await both({ budget: { maxMembers: 2 } });
  check("models beyond maxMembers are never asked", members.asked.length === 4 && members.say("b", "mapFields") === "answered" && members.say("c", "parseObjective") === "budget: members" && jobOf(members.report, ID("c"), "mapFields")?.status === "dropped");
  const all = await both({ budget: { maxCalls: 6 } });
  check("calls up to the limit are made", all.asked.length === 6 && all.report.budget.calls === 6);
  const calls = await both({ budget: { maxCalls: 5 } });
  check("the call beyond maxCalls is not, counted over both jobs, in member order", calls.asked.length === 5 && calls.say("b", "mapFields") === "answered" && calls.say("c", "mapFields") === "budget: calls" && calls.report.budget.calls === 5);
  const under = await both({ budget: { maxTokens: 31 } });
  check("a job starts calls while the tokens are below the limit", under.asked.length === 6 && under.report.budget.tokens === 60, String(under.report.budget.tokens));
  const reached = await both({ budget: { maxTokens: 30 } });
  check("and none when they are at the limit", reached.asked.length === 3 && reached.say("a", "mapFields") === "budget: tokens" && reached.report.budget.tokens === 30 && reached.before === "heuristic");
  const none = await both({ budget: { maxWallClockMs: 0 } });
  check("with no time at all no model is asked", none.asked.length === 0 && none.say("a", "parseObjective") === "budget: time");

  // Tokens without a full count are estimated from the texts.
  const request = { task: "parseObjective", objectiveText: OBJECTIVE, appName };
  const answer = reading({ title: "Counted" });
  const estimate = Math.ceil(text(request).length / 4) + Math.ceil(text(answer).length / 4);
  const tokensOf = async (reply: unknown) => {
    const p = planner({ models: [model("a")], call: async () => reply as MemberReply });
    await parseWith(p);
    return p.takeEnsemble().budget.tokens;
  };
  check("tokens are the two reported counts", (await tokensOf(ok(answer, { usage: { inputTokens: 7, outputTokens: 5 } }))) === 12);
  check("one count alone, an odd one or none: a quarter of the characters", (await tokensOf(ok(answer, { usage: { inputTokens: 7 } }))) === estimate && (await tokensOf(ok(answer, { usage: { inputTokens: 7, outputTokens: -5 } }))) === estimate && (await tokensOf(ok(answer))) === estimate);
  const rounded = await Promise.all(["", "1", "12", "123"].map(async (tail) => {
    const p = planner({ models: [model("a")], call: async () => ok(answer) });
    await parseWith(p, OBJECTIVE + tail);
    return p.takeEnsemble().budget.tokens === Math.ceil(text({ ...request, objectiveText: OBJECTIVE + tail }).length / 4) + Math.ceil(text(answer).length / 4);
  }));
  check("each part of the estimate is rounded up", rounded.every(Boolean));
  check("a failed call used its request", (await tokensOf({ ok: false, error: "x" })) === Math.ceil(text(request).length / 4) + 1);

  const left = await both({ jobs: { mapFields: { configured: false, provider: "none" } } });
  check("a job left to the rules is asked of no model, and the rule readers still answer", left.asked.length === 3 && jobOf(left.report, ID("a"), "mapFields")?.status === "not_asked" && left.say("a", "mapFields") === "job left to the rules" && jobOf(left.report, "rules:names", "mapFields")?.status === "answered" && item(left.report, "mapping:r1") !== undefined);
  check("kindFor knows it beforehand", left.before === "heuristic");
}

async function objective() {
  const base = await rulesParse();
  const withModels = async (answers: ParsedObjective[], objectiveText = OBJECTIVE) => {
    const p = planner({ models: answers.map((_, i) => model(`m${i + 1}`)), call: scripted(Object.fromEntries(answers.map((a, i) => [`m${i + 1}`, async () => ok(a)]))) });
    const parsed = await parseWith(p, objectiveText);
    return { p, parsed, report: p.takeEnsemble() };
  };
  const flags = (parsed: ParsedObjective) => parsed.requirements.map((r) => (r.judgment ? "J" : "-")).join("");
  const own = flags(base);
  check("fixture: the first two requirements are judgments for the rules", own === "JJ--", own);

  const byPosition = await withModels([reading({ requirements: base.requirements.map((r, i) => req(`other words ${i}`, { judgment: i === 2, expectation: { fieldHint: "model hint" } })) })]);
  check("a list of the same length is aligned by position", flags(byPosition.parsed) === "JJJ-", flags(byPosition.parsed));
  check("ids, wording and expectations stay the rules'", same(byPosition.parsed.requirements.map((r) => ({ ...r, judgment: 0 })), base.requirements.map((r) => ({ ...r, judgment: 0 }))));
  check("flags by the rules and by a model, each on its own: single", item(byPosition.report, "judgment:r1")?.outcome === "single" && brief(item(byPosition.report, "judgment:r3")).startsWith("single judgment") && item(byPosition.report, "judgment:r3")?.answers[0].member === ID("m1"));
  check("nobody flags: silent, with no answer", same(item(byPosition.report, "judgment:r4"), { id: "judgment:r4", kind: "judgment", job: "parseObjective", subject: "r4", answers: [], outcome: "silent" }), text(item(byPosition.report, "judgment:r4")));

  const byText = await withModels([reading({ requirements: [req("Territory code noted", { judgment: true }), req("Something else entirely", { judgment: true }), req("An amount recorded", { judgment: false })] })]);
  check("a list of another length is aligned by text; what aligns with nothing does not count", flags(byText.parsed) === "JJ-J" && byText.parsed.requirements.length === 4, flags(byText.parsed));
  const twice = await withModels([reading({ requirements: [req("Territory noted code list", { judgment: true }), req("Territory code noted", { judgment: false })] })]);
  check("alignment is one to one, best pair first", similarity("Territory code noted", "Territory noted code list") >= 0.6 && flags(twice.parsed) === own, flags(twice.parsed));
  const once = await withModels([reading({ requirements: [req("Territory code noted, an amount recorded", { judgment: true })] })]);
  check("one requirement of a model stands for one of the list, not for two", ["An amount recorded", "Territory code noted"].every((t) => similarity(t, "Territory code noted, an amount recorded") >= 0.6) && flags(once.parsed) === "JJ-J", flags(once.parsed));
  const near = await withModels([reading({ requirements: [req("Territory code zone", { judgment: true })] })]);
  check("a text less than 0.6 alike does not align", similarity("Territory code zone", "Territory code noted") > 0.5 && similarity("Territory code zone", "Territory code noted") < 0.6 && flags(near.parsed) === own);
  const agreed = await withModels([reading({ requirements: base.requirements.map((r) => ({ ...r, judgment: true })) }), reading({ requirements: base.requirements.map((r) => ({ ...r, judgment: false })) })]);
  check("two flags agree, one is enough, and a member that does not flag removes nothing", item(agreed.report, "judgment:r1")?.outcome === "agreed" && flags(agreed.parsed) === "JJJJ");

  // No list from the rules.
  const prose = await rulesParse(PROSE);
  const lists = await withModels(
    [
      reading({ requirements: [req("A named decision-maker contact", { id: "z", expectation: { fieldHint: "Decision-maker" } }), req("Delivery address given"), req("delivery  address given"), req(" ")] }),
      reading({ requirements: [req("The delivery address given here", { judgment: true, expectation: { fieldHint: "second" } }), req("Warranty length chosen", { kind: "policy" })] }),
    ],
    PROSE,
  );
  check("the rules found none: the first model's list, then what a later one adds", prose.requirements.length === 0 && same(lists.parsed.requirements.map((r) => [r.id, r.text]), [["r1", "A named decision-maker contact"], ["r2", "Delivery address given"], ["r3", "Warranty length chosen"]]), text(lists.parsed.requirements));
  check("keywords are computed again, wording and expectation are the first member's", !lists.parsed.requirements.some((r) => r.keywords.includes("wrong") || !r.keywords.length) && lists.parsed.requirements[0].expectation?.fieldHint === "Decision-maker" && lists.parsed.requirements[1].expectation === undefined);
  check("the rules flag a judgment the models missed; a later model's flag counts on the first one's requirement", flags(lists.parsed) === "JJ-" && item(lists.report, "judgment:r1")?.answers[0].member === "rules" && item(lists.report, "judgment:r2")?.answers[0].member === ID("m2"));

  // Constraints.
  const stated = base.policyConstraints[0];
  const invented = "Managers get a weekly summary email";
  const constrained = await withModels([reading({ policyConstraints: ["Never share supplier prices outside", invented, "", "Request equipment only"] }), reading({ policyConstraints: [invented, "File a request for new equipment"] })]);
  const c = (n: number) => item(constrained.report, `constraint:${n}`);
  check("the rules' constraint comes first, in their wording, and a model that has it agrees", c(1)?.outcome === "agreed" && c(1)?.applied === stated && c(1)?.subject === stated && c(1)?.answers[1].answer === "Never share supplier prices outside", brief(c(1)));
  check("a constraint nobody stated is left out and stays in the table with who proposed it", c(2)?.outcome === "rejected" && c(2)?.note === "not stated in the objective" && c(2)?.applied === undefined && same(c(2)?.answers.map((a) => a.member), [ID("m1"), ID("m2")]) && !constrained.parsed.policyConstraints.includes(invented), brief(c(2)));
  check("a stated one of a single model is in the result; distinct ones are numbered by appearance", c(3)?.applied === "Request equipment only" && constrained.parsed.policyConstraints[1] === "Request equipment only", text(constrained.parsed.policyConstraints));
  check("the result holds exactly the constraints that are in force", same(constrained.parsed.policyConstraints, constrained.report.items.filter((i) => i.kind === "constraint" && i.applied).map((i) => i.applied)));
  const wordless = await withModels([reading({ policyConstraints: ["???"] })]);
  check("a constraint without a word is not stated", item(wordless.report, "constraint:2")?.outcome === "rejected");
  const repeats = await withModels([reading({ policyConstraints: ["Request equipment only", "Only request equipment"] })]);
  check("a member that says one constraint twice does not agree with itself", item(repeats.report, "constraint:2")?.outcome === "single" && item(repeats.report, "constraint:2")?.answers.length === 1 && repeats.parsed.policyConstraints.length === 2, brief(item(repeats.report, "constraint:2")));
  const terse = "File a request.\n1. An amount recorded\nYou must not.";
  check("what the rules listed counts as stated, whatever its words", same((await rulesParse(terse)).policyConstraints, ["You must not."]) && same((await withModels([reading({ title: "T" })], terse)).parsed.policyConstraints, ["You must not."]));
  const twins = "File it. Never share prices with staff. Never share prices with suppliers or staff.";
  const twinBase = await rulesParse(twins);
  const twinParsed = await withModels([reading({ title: "T" })], twins);
  check("two similar constraints of the rules both stay", twinBase.policyConstraints.length === 2 && same(twinParsed.parsed.policyConstraints, twinBase.policyConstraints), text(twinBase.policyConstraints));

  // Wording.
  const words = await withModels([reading({ title: " ", population: "Clerks", confidence: 0.2, entryHints: ["ticket"] }), reading({ title: "Second title", population: "Others", objectHints: ["other"], confidence: 0.9 })]);
  check("wording: the first model's value that is not empty, else the rules'", words.parsed.title === "Second title" && words.parsed.population === "Clerks" && words.parsed.targetBehavior === base.targetBehavior && words.parsed.successDefinition === base.successDefinition);
  check("hints: the rules' when they have any, else a model's; confidence: the largest", same(words.parsed.objectHints, base.objectHints) && base.objectHints.length > 0 && base.entryHints.length === 0 && same(words.parsed.entryHints, ["ticket"]) && words.parsed.confidence === 0.9);
  check("kindFor: ensemble when the result differs, heuristic when it does not", words.p.kindFor("parseObjective") === "ensemble" && (await withModels([{ ...base }])).p.kindFor("parseObjective") === "heuristic");
}

async function table() {
  // r4 is the gap the rules leave; r3 is confident for them; r1 is a judgment.
  const zone = at("basics", "f:zone");
  const amount = at("basics", "f:amount");
  const fills = await mapped([mapping([["r4", "basics", "f:zone"]])]);
  check("one confident answer where the rules have none: single, applied", brief(item(fills.report, "mapping:r4")).startsWith(`single ${zone}`) && whereIs(fills.wf, "r4") === zone, brief(item(fills.report, "mapping:r4")));
  check("the mapping job is the ensemble's then", fills.planner.kindFor("mapFields") === "ensemble");
  const two = await mapped([mapping([["r4", "basics", "f:zone"]]), mapping([["r4", "basics", "f:zone"]])]);
  check("two that agree: agreed", item(two.report, "mapping:r4")?.outcome === "agreed" && two.report.disputes.length === 0);
  const weak = await mapped([mapping([["r4", "basics", "f:zone", 0.49]])]);
  check("a weak answer is listed and decides nothing", item(weak.report, "mapping:r4")?.outcome === "silent" && item(weak.report, "mapping:r4")?.answers.some((a) => a.member === ID("m1") && !a.counted && a.confidence === 0.49) === true && whereIs(weak.wf, "r4") === undefined);
  check("0.5 is enough", item((await mapped([mapping([["r4", "basics", "f:zone", 0.5]])])).report, "mapping:r4")?.outcome === "single");
  const first = await mapped([mapping([["r4", "basics", "f:gone"], ["r4", "basics", "f:zone", 0.3], ["r4", "review", "f:memo", 1]])]);
  check("the first mapping that exists is the answer, not the strongest", item(first.report, "mapping:r4")?.answers.filter((a) => a.member === ID("m1")).map((a) => a.answer).join() === zone && item(first.report, "mapping:r4")?.outcome === "silent");
  check("rules and names agree where the plan has it: nothing changes, and the item says so", item(fills.report, "mapping:r3")?.outcome === "agreed" && item(fills.report, "mapping:r3")?.applied === amount && item(fills.report, "mapping:r3")?.note === undefined, brief(item(fills.report, "mapping:r3")));

  // A dispute: two against one is one as well.
  const against = await mapped([mapping([["r3", "basics", "f:zone"], ["r4", "basics", "f:zone"]]), mapping([["r3", "basics", "f:zone"]]), mapping([["r3", "basics", "f:zone"]])]);
  const dispute = against.report.disputes.find((d) => d.requirementId === "r3");
  check("a majority does not decide", item(against.report, "mapping:r3")?.outcome === "disputed" && item(against.report, "mapping:r3")?.applied === undefined && whereIs(against.wf, "r3") === amount, brief(item(against.report, "mapping:r3")));
  check("the dispute lists every counted position with words and members, and where it is now", same(dispute, { itemId: "mapping:r3", requirementId: "r3", options: [{ answer: amount, label: "Amount on Basics", members: ["rules", "rules:names"] }, { answer: zone, label: "Zone on Basics", members: [ID("m1"), ID("m2"), ID("m3")] }], inForce: amount }), text(dispute));
  check("an agreed item beside a dispute is still applied", whereIs(against.wf, "r4") === zone && against.report.disputes.length === 1);
  const split = await mapped([mapping([["r4", "basics", "f:zone"]]), mapping([["r4", "review", "f:memo"]])]);
  check("a dispute about something the rules place nowhere has no place in force", split.report.disputes.length === 1 && !("inForce" in split.report.disputes[0]) && whereIs(split.wf, "r4") === undefined && split.planner.kindFor("mapFields") === "ensemble" && same(split.wf.steps, split.rules.steps));
  const judgment = await mapped([mapping([["r1", "approval", "f:proxy"]])]);
  check("a judgment requirement never moves without a ruling", item(judgment.report, "mapping:r1")?.outcome === "disputed" && same(judgment.wf.steps, judgment.rules.steps));

  // A judgment requirement the rules place weakly: their answer counts all the same.
  const vague = await rulesParse();
  vague.requirements[0] = { ...vague.requirements[0], text: "Stage backdrop", keywords: [], judgment: true, expectation: { fieldHint: "Stage backdrop" } };
  const vagueRules = await rulesPlan(vague);
  const pulled = await mapped([mapping([["r1", "basics", "f:zone"]])], {}, { parsed: vague });
  const own = item(pulled.report, "mapping:r1")?.answers.find((a) => a.member === "rules");
  check("the rules' answer always counts for a judgment requirement", whereIs(vagueRules, "r1") !== undefined && (own?.confidence ?? 1) < 0.5 && own?.counted === true && item(pulled.report, "mapping:r1")?.outcome === "disputed", brief(item(pulled.report, "mapping:r1")));
  vague.requirements[0].judgment = false;
  const free = await mapped([mapping([["r1", "basics", "f:zone"]])], {}, { parsed: vague });
  check("… and not for another requirement as weak", item(free.report, "mapping:r1")?.outcome === "single" && whereIs(free.wf, "r1") === zone, brief(item(free.report, "mapping:r1")));

  // Positions, not keys.
  const again = form();
  again.push({ ...basics(), id: "basics-again", label: "Basics, expanded", depth: 2, parentId: "basics" });
  const sameForm = await mapped([mapping([["r3", "basics-again", "f:amount"]])], {}, { states: again });
  check("the same form through another state is one position", item(sameForm.report, "mapping:r3")?.outcome === "agreed", brief(item(sameForm.report, "mapping:r3")));
  const rows = form();
  rows[0].page.fields.push(el("f:amount2", "Amount (line 2)", "textbox"));
  const row = await mapped([mapping([["r3", "basics", "f:amount2"]])], {}, { states: rows });
  check("another row of the same field is no dispute", item(row.report, "mapping:r3")?.outcome === "agreed" && row.report.disputes.length === 0 && same(row.wf.steps, row.rules.steps), brief(item(row.report, "mapping:r3")));
  const spread = form();
  spread.push({ ...basics(), id: "more", label: "More rows", depth: 2, parentId: "basics", page: { ...basics().page, fields: [el("f:amount2", "Amount (line 2)", "textbox")] } });
  const acrossStates = await mapped([mapping([["r3", "more", "f:amount2"]])], {}, { states: spread });
  check("also when the other row shows only on another state of the route", item(acrossStates.report, "mapping:r3")?.outcome === "agreed", brief(item(acrossStates.report, "mapping:r3")));

  // The two narrow rule readers.
  const names = await rulesParse();
  names.requirements[3] = { ...names.requirements[3], expectation: { fieldHint: "Delegate" } };
  const near = form();
  near[3].page.fields.push(el("f:delegate", "Delegate", "textbox"));
  const byName = (report: EnsembleReport) => item(report, "mapping:r4")?.answers.find((a) => a.member === "rules:names");
  const clear = await mapped([], {}, { parsed: names });
  check("rules:names: the most similar name, alone", byName(clear.report)?.counted === true && byName(clear.report)?.answer === at("approval", "f:proxy"));
  const tied = await mapped([], {}, { parsed: names, states: near });
  check("rules:names: not counted when another position comes as close", byName(tied.report)?.counted === false && byName(tied.report)?.confidence === 1, text(byName(tied.report)));
  names.requirements[3].expectation = { fieldHint: "Delegate officer for regional export licences" };
  check("rules:names: not counted below 0.6", similarity("Delegate officer for regional export licences", "Delegate") >= 0.6 || byName((await mapped([], {}, { parsed: names })).report)?.counted === false);
  names.requirements[3].expectation = { fieldHint: "qqq www eee" };
  check("rules:names: nothing similar, no answer", byName((await mapped([], {}, { parsed: names })).report) === undefined);

  const accepts = await rulesParse();
  accepts.requirements[3] = { ...accepts.requirements[3], expectation: { fieldHint: "qqq", acceptedValues: ["sam LEE"] } };
  const byOption = (report: EnsembleReport) => item(report, "mapping:r4")?.answers.filter((a) => a.member === "rules:options") ?? [];
  const offered = await mapped([], {}, { parsed: accepts });
  check("rules:options: the one position that offers an accepted value, in any case", byOption(offered.report).length === 1 && byOption(offered.report)[0].counted && byOption(offered.report)[0].answer === at("approval", "f:dm"), brief(item(offered.report, "mapping:r4")));
  const twoOffer = form();
  twoOffer[0].page.fields.push(el("f:who", "Who", "combobox", { options: ["Sam Lee"] }));
  const both = await mapped([], {}, { parsed: accepts, states: twoOffer });
  check("rules:options: not counted when two positions offer one", byOption(both.report).length === 2 && byOption(both.report).every((a) => !a.counted));

  // Hints the plan cannot follow.
  const away = await mapped([mapping([["r4", "suppliers", "f:rating"]])]);
  check("a hint the plan cannot place is dropped with a note, and leaves no trace in the plan", item(away.report, "mapping:r4")?.note === "the plan could not place it there" && item(away.report, "mapping:r4")?.applied === undefined && item(away.report, "mapping:r4")?.outcome === "single" && same(away.wf.steps, away.rules.steps) && away.planner.kindFor("mapFields") === "heuristic", brief(item(away.report, "mapping:r4")));
  const mixed = await mapped([mapping([["r4", "basics", "f:zone"]]), mapping()], {}, { parsed: { ...(await rulesParse()), requirements: [...(await rulesParse()).requirements, req("Ledger page known", { id: "r5" })] } });
  check("one requirement's hint does not depend on another's silence", whereIs(mixed.wf, "r4") === zone && item(mixed.report, "mapping:r5")?.outcome === "silent");

  const policy = await rulesParse();
  policy.requirements[3] = { ...policy.requirements[3], kind: "policy" };
  const unmapped = await mapped([mapping([["r4", "basics", "f:zone"]])], {}, { parsed: policy });
  check("only field requirements are mapped", item(unmapped.report, "mapping:r4") === undefined && same(unmapped.wf.steps, unmapped.rules.steps));

  await guard();
}

/** Two forms and weak requirements, so that hints can make the other form win. */
async function guard() {
  const left = () => stateOf("left", "Left form", "/left", [el("l:sign", "Signatory person", "textbox"), el("l:a", "Alpha", "textbox")], [el("a:next", "Next", "button")], 1);
  const leftEnd = () => stateOf("left2", "Left end", "/left", [el("l:b", "Omega", "textbox")], [el("a:l", "Create left", "button", { commit: true })], 2, "left");
  const right = () => stateOf("right", "Right form", "/right", [el("r:a", "Kilo tango", "textbox"), el("r:b", "Lima", "textbox"), el("r:c", "Mike", "textbox")], [el("a:r", "Create right", "button", { commit: true })], 1);
  const states = () => [left(), leftEnd(), right()];
  const need = (id: string, hint: string, judgment = false): Requirement => ({ id, text: hint, kind: "field", keywords: [], judgment, expectation: { fieldHint: hint } });
  const parsedOf = (...requirements: Requirement[]) => reading({ requirements });
  const toRight = mapping([["r2", "right", "r:a"], ["r3", "right", "r:b"], ["r4", "right", "r:c"]]);
  const unknown = [need("r2", "zzqx"), need("r3", "wwqy"), need("r4", "vvqk")];

  const pulled = await mapped([toRight], {}, { states: states(), parsed: parsedOf(need("r1", "Signatory person", true), ...unknown) });
  check("hints that would take a judgment requirement off its screen are all given up", whereIs(pulled.rules, "r1") === "/left::l:sign" && same(pulled.wf.steps, pulled.rules.steps) && ["r2", "r3", "r4"].every((id) => item(pulled.report, `mapping:${id}`)?.note === "given up: it would move a judgment requirement" && item(pulled.report, `mapping:${id}`)?.applied === undefined), brief(item(pulled.report, "mapping:r2")));
  const other = await mapped([toRight], {}, { states: states(), parsed: parsedOf(need("r1", "Signatory person"), ...unknown) });
  check("no more than another requirement's place may change", same(other.wf.steps, other.rules.steps) && item(other.report, "mapping:r3")?.note === "given up: it would move another requirement", brief(item(other.report, "mapping:r3")));
  const all = await mapped([mapping([["r1", "right", "r:a"], ["r2", "right", "r:b"], ["r3", "right", "r:c"]])], {}, { states: states(), parsed: parsedOf(need("r1", "Signatory paper"), need("r2", "zzqx"), need("r3", "wwqy")) });
  check("nor the control the run ends with", all.rules.steps.at(-1)?.actions.at(-1)?.targetName === "Create left" && same(all.wf.steps, all.rules.steps) && item(all.report, "mapping:r1")?.note === "given up: it would change the commit step", brief(item(all.report, "mapping:r1")));
  const nothing = await mapped([mapping([["r2", "right", "r:a"]])], {}, { states: states(), parsed: parsedOf(need("r2", "zzqx")) });
  check("where the rules have no plan at all, an answer can make one", nothing.rules.steps.length === 0 && whereIs(nothing.wf, "r2") === "/right::r:a", brief(item(nothing.report, "mapping:r2")));

  const along = { ...parsedOf(need("r2", "zzqx"), need("r3", "Kilo paper")), objectHints: ["left"] };
  const opened = await mapped([mapping([["r2", "right", "r:b"]])], {}, { states: states(), parsed: along });
  check("… and what the rules can place on that form comes along", opened.rules.steps.length === 0 && whereIs(opened.wf, "r2") === "/right::r:b" && whereIs(opened.wf, "r3") === "/right::r:a", `${opened.rules.steps.length} ${brief(item(opened.report, "mapping:r2"))}`);

  const contested = await mapped([mapping([["r2", "right", "r:b"], ["r3", "right", "r:c"]]), mapping([["r3", "left", "l:a"]])], {}, { states: states(), parsed: along });
  check("… but not a disputed one: nothing is chosen for it", item(contested.report, "mapping:r3")?.outcome === "disputed" && contested.wf.steps.length === 0, brief(item(contested.report, "mapping:r2")));

  // One hint that cannot be placed must not cost the one that can.
  const one = await mapped([mapping([["r2", "left", "l:a"], ["r3", "right", "r:b"]])], {}, { states: states(), parsed: parsedOf(need("r1", "Signatory person", true), need("r2", "zzqx"), need("r3", "wwqy")) });
  check("a hint that cannot be placed is dropped alone", whereIs(one.wf, "r2") === "/left::l:a" && item(one.report, "mapping:r3")?.note === "the plan could not place it there", brief(item(one.report, "mapping:r3")));

  // A ruling moves its own judgment requirement, and the guard still holds for the next one.
  const sign = need("r1", "Signatory person", true);
  const moved = await mapped([mapping([["r1", "left", "l:a"]])], { rulings: [{ itemId: "mapping:r1", answer: "/left::l:a", among: ["/left::l:sign", "/left::l:a"], by: "p", at: 1 }] }, { states: states(), parsed: parsedOf(sign, need("r5", "Omega", true)) });
  check("a ruling moves the judgment requirement it is about", whereIs(moved.wf, "r1") === "/left::l:a" && whereIs(moved.wf, "r5") === "/left::l:b", brief(item(moved.report, "mapping:r1")));
}

async function decisions() {
  const zone = at("basics", "f:zone");
  const placed = await mapped([], { decider: fakeDecider({ chooseMapping: choosing("f:zone", 0.8) }) });
  check("an accepted choice of the decision model counts", item(placed.report, "mapping:r4")?.outcome === "single" && whereIs(placed.wf, "r4") === zone && jobOf(placed.report, "decision", "mapFields")?.status === "answered", brief(item(placed.report, "mapping:r4")));
  const unsure = await mapped([], { decider: fakeDecider({ chooseMapping: choosing("f:zone", 0.79) }) });
  check("one below the bar is listed only", item(unsure.report, "mapping:r4")?.outcome === "silent" && item(unsure.report, "mapping:r4")?.answers.some((a) => a.member === "decision" && !a.counted) === true);
  const odd = await mapped([], { decider: fakeDecider({ chooseMapping: choosing("f:zone", Infinity), assessJudgment: async () => [{ id: "r3", judgment: 7 }, { id: "r99", judgment: 1 }] }) });
  check("a probability that is none is not used", item(odd.report, "mapping:r4")?.outcome === "silent" && same(odd.wf.steps, odd.rules.steps));

  const assess = (r3: number): Decider["assessJudgment"] => async () => [{ id: "r1", judgment: 0.95 }, { id: "r3", judgment: r3 }];
  const parsed = await rulesParse();
  const p = planner({ decider: fakeDecider({ assessJudgment: assess(0.9) }) });
  await parseWith(p);
  const wf = await p.inferWorkflow({ parsed, states: form(), graph: createGraph("g"), startUrl: "/app" });
  const report = p.takeEnsemble();
  check("its judgment flags join the items of the objective job", item(report, "judgment:r1")?.outcome === "agreed" && item(report, "judgment:r3")?.outcome === "single" && item(report, "judgment:r3")?.job === "parseObjective" && report.items.filter((i) => i.id === "judgment:r3").length === 1, brief(item(report, "judgment:r1")));
  check("a flagged requirement is a judgment in the plan", wf.steps.find((s) => s.requirementIds.includes("r3"))?.mode === "guide" && wf.steps.find((s) => s.requirementIds.includes("r3"))?.judgment === true);
  await p.inferWorkflow({ parsed, states: form(), graph: createGraph("g"), startUrl: "/app" });
  check("a job done again is reported once", same(p.takeEnsemble().items, report.items));
  check("the input keeps its own flags", parsed.requirements[2].judgment === false);
  const below = await mapped([], { decider: fakeDecider({ assessJudgment: assess(0.89) }) });
  check("below the bar nothing is flagged; without an objective job the item is opened by this one", item(below.report, "judgment:r3") === undefined && item(below.report, "judgment:r1")?.job === "mapFields" && item(below.report, "judgment:r1")?.outcome === "agreed");
  const flagged = await mapped([mapping([["r3", "basics", "f:zone"]])], { decider: fakeDecider({ assessJudgment: assess(1) }) });
  check("a requirement it flags moves no more without a ruling", item(flagged.report, "mapping:r3")?.outcome === "disputed");

  for (const [name, decider] of [
    ["throws", fakeDecider({ chooseMapping: () => { throw new Error("secret"); } })],
    ["cannot be reached", fakeDecider({ chooseMapping: async () => null, assessJudgment: async () => null })],
    ["answers nonsense", fakeDecider({ assessJudgment: (async () => 7) as unknown as Decider["assessJudgment"] })],
  ] as const) {
    const down = await mapped([], { decider });
    check(`a decision model that ${name} changes nothing`, jobOf(down.report, "decision", "mapFields")?.reason === "call failed" && same(down.wf.steps, down.rules.steps) && !/secret/.test(text(down.report)), text(jobOf(down.report, "decision", "mapFields")));
  }
  const scribbles = await rulesParse();
  const before = text(scribbles);
  const states = form();
  await mapped([], { decider: fakeDecider({ chooseMapping: async ({ requirement, candidates }) => ((requirement.expectation!.fieldHint = "changed"), (candidates[0].field.name = "changed"), null) }) }, { parsed: scribbles, states });
  check("the decision model works on a copy of the input", text(scribbles) === before && same(states, form()));
  const broke = await mapped([], { decider: fakeDecider({ chooseMapping: choosing("f:zone", 1) }), budget: { maxWallClockMs: 0 } });
  check("with no time left the decision model is not asked either", jobOf(broke.report, "decision", "mapFields")?.reason === "budget: time");
}

async function rulings() {
  const zone = at("basics", "f:zone");
  const amount = at("basics", "f:amount");
  const dm = at("approval", "f:dm");
  const proxy = at("approval", "f:proxy");
  const rule = (over: Partial<Ruling> = {}): Ruling => ({ itemId: "mapping:r3", answer: zone, among: [zone, amount], by: "person", at: 10, ...over });
  const disputeR3 = mapping([["r3", "basics", "f:zone"]]);
  const run = (rulings: Ruling[], answer = disputeR3) => mapped([answer], { rulings });

  const fits = await run([rule()]);
  check("a ruling that fits settles the item and is applied", item(fits.report, "mapping:r3")?.outcome === "ruled" && item(fits.report, "mapping:r3")?.applied === zone && whereIs(fits.wf, "r3") === zone && fits.report.disputes.length === 0 && same(fits.report.rulingsApplied, ["mapping:r3"]) && fits.report.rulingsIgnored.length === 0);
  const keeps = await run([rule({ answer: amount })]);
  check("one for the place the rules have changes no step, and is still the ensemble's work", item(keeps.report, "mapping:r3")?.applied === amount && same(keeps.wf.steps, keeps.rules.steps) && keeps.planner.kindFor("mapFields") === "ensemble");
  for (const [name, bad] of [
    ["made among more positions", rule({ among: [zone, amount, dm] })],
    ["made among fewer", rule({ among: [zone] })],
    ["made among others", rule({ among: [zone, dm] })],
    ["whose answer was not on offer", rule({ answer: dm })],
    ["about an item that is not there", rule({ itemId: "mapping:r9" })],
    ["about an item that is not disputed", rule({ itemId: "mapping:r1", answer: dm, among: [dm] })],
  ] as const) {
    const stale = await run([bad]);
    check(`a ruling ${name} is ignored`, item(stale.report, "mapping:r3")?.outcome === "disputed" && same(stale.wf.steps, stale.rules.steps) && same(stale.report.rulingsIgnored, [bad.itemId]) && stale.report.rulingsApplied.length === 0, text(stale.report.rulingsIgnored));
  }
  const declined = await run([rule({ answer: null })]);
  const step = declined.wf.steps.find((s) => s.requirementIds.includes("r3"));
  check("none of these: nothing is moved and the requirement becomes a judgment", item(declined.report, "mapping:r3")?.outcome === "ruled" && item(declined.report, "mapping:r3")?.applied === undefined && whereIs(declined.wf, "r3") === amount && step?.mode === "guide" && step.judgment);
  const newest = await run([rule({ at: 5 }), rule({ answer: amount, at: 20 }), rule({ at: 7 })]);
  check("the newest fitting ruling counts, and an older one is not called ignored", item(newest.report, "mapping:r3")?.applied === amount && same(newest.report.rulingsApplied, ["mapping:r3"]) && newest.report.rulingsIgnored.length === 0);
  const staleNewest = await run([rule({ at: 5 }), rule({ answer: amount, among: [amount], at: 20 })]);
  check("a newer one that does not fit does not replace one that does", item(staleNewest.report, "mapping:r3")?.applied === zone && same(staleNewest.report.rulingsIgnored, ["mapping:r3"]));

  const toProxy = mapping([["r1", "approval", "f:proxy"]]);
  const judged = await run([rule({ itemId: "mapping:r1", answer: proxy, among: [dm, proxy] })], toProxy);
  const own = judged.wf.steps.find((s) => s.requirementIds.includes("r1"));
  check("a ruling moves a judgment requirement, which stays one", whereIs(judged.wf, "r1") === proxy && own?.judgment === true && own.mode === "guide");
  const off = at("suppliers", "f:rating");
  const unplaced = await run([rule({ answer: off, among: [amount, off] })], mapping([["r3", "suppliers", "f:rating"]]));
  check("a ruling the plan cannot follow says so", item(unplaced.report, "mapping:r3")?.outcome === "ruled" && item(unplaced.report, "mapping:r3")?.applied === undefined && item(unplaced.report, "mapping:r3")?.note === "the plan could not place it there" && same(unplaced.wf.steps, unplaced.rules.steps));
}

async function modes() {
  const stepOf = (wf: Workflow, stateId: string) => wf.steps.find((s) => s.screenId === `screen:${stateId}` && !s.commit);
  const base = await mapped([]);
  check("fixture: assist on the first screen, guide on the second, the commit on the third", stepOf(base.rules, "basics")?.mode === "assist" && stepOf(base.rules, "approval")?.mode === "guide" && base.rules.steps.at(-1)?.screenId === "screen:review");
  const lower = await mapped([mapping([], [["basics", "guide", "first"]]), mapping([], [["basics", "guide", "second"]])]);
  const id = stepOf(lower.wf, "basics")!.id;
  check("a model can lower a step, with the first proposing member's reason", stepOf(lower.wf, "basics")?.mode === "guide" && stepOf(lower.wf, "basics")?.modeRationale === "first (language model)");
  check("the item lists the ceiling and each proposal", same(item(lower.report, `mode:${id}`), { id: `mode:${id}`, kind: "mode", job: "mapFields", subject: id, answers: [{ member: "rules", answer: "assist", counted: true }, { member: ID("m1"), answer: "guide", counted: true }, { member: ID("m2"), answer: "guide", counted: true }], outcome: "cautious", applied: "guide" }), text(item(lower.report, `mode:${id}`)));
  const careful = await mapped([mapping([], [["basics", "act", "act"]]), mapping([], [["basics", "guide", "careful"]])]);
  check("the least automation is in force, with its own reason", stepOf(careful.wf, "basics")?.mode === "guide" && stepOf(careful.wf, "basics")?.modeRationale === "careful (language model)");
  const raise = await mapped([mapping([], [["basics", "act"], ["approval", "act"], ["approval", "assist"]])]);
  check("no proposal raises a step", same(raise.wf.steps, raise.rules.steps) && item(raise.report, `mode:${stepOf(raise.wf, "approval")!.id}`)?.outcome === "cautious" && item(raise.report, `mode:${stepOf(raise.wf, "approval")!.id}`)?.applied === "guide");
  const equal = await mapped([mapping([], [["basics", "assist"]])]);
  check("all equal: agreed, and the reason stays the rules'", item(equal.report, `mode:${id}`)?.outcome === "agreed" && same(equal.wf.steps, equal.rules.steps));
  check("no proposal, no item", equal.report.items.filter((i) => i.kind === "mode").length === 1);
  const commit = await mapped([mapping([], [["review", "guide"]])]);
  check("the commit step is never changed and has no item", same(commit.wf.steps, commit.rules.steps) && !commit.report.items.some((i) => i.kind === "mode"));

  const shared = form();
  for (const s of shared.slice(0, 3)) s.screenNodeId = "screen:one";
  const one = await mapped([mapping([], [["review", "guide"]])], {}, { states: shared });
  check("on a screen shared with the commit step, the first step that is not the commit is meant", one.wf.steps.findIndex((s) => s.modeRationale === "because (language model)") === one.wf.steps.findIndex((s) => s.screenId === "screen:one" && !s.commit) && same(one.wf.steps.at(-1), one.rules.steps.at(-1)));

  // Moving a requirement away empties a step; that must not raise it.
  const act = form();
  act[0].page.fields[0].required = false;
  const emptied = await mapped([mapping([["r3", "approval", "f:proxy"]])], { rulings: [{ itemId: "mapping:r3", answer: at("approval", "f:proxy"), among: [at("approval", "f:proxy"), at("basics", "f:amount")], by: "p", at: 1 }] }, { states: act });
  check("a step that loses its requirement keeps the rules' ceiling", whereIs(emptied.wf, "r3") === at("approval", "f:proxy") && stepOf(emptied.rules, "basics")?.mode === "assist" && stepOf(emptied.wf, "basics")?.mode === "assist", stepOf(emptied.wf, "basics")?.mode);

  const parsed = await rulesParse();
  const graph = createGraph("live");
  const p = planner({ models: [model("m1")], call: scripted({ m1: async () => ok(mapping([], [["basics", "guide", "shown"]])) }) });
  const wf = await p.inferWorkflow({ parsed, states: form(), graph, startUrl: "/app" });
  const nodes = wf.steps.map((s) => graph.nodes.find((n) => n.id === nodeId("step", wf.id, s.id)));
  check("the graph shows the modes and flags that hold in the end", wf.steps.every((s, i) => nodes[i]?.data?.mode === s.mode && nodes[i]?.data?.judgment === s.judgment && nodes[i]?.description === s.modeRationale));
  check("the graph holds one workflow: dry runs leave nothing in it", graph.nodes.filter((n) => n.type === "workflow").length === 1);
}

async function reporting() {
  const zoneMap = mapping([["r4", "basics", "f:zone"], ["r3", "basics", "f:zone"]], [["basics", "guide"]]);
  const meta = { provider: "claude", model: "asked", modelReported: "answered", latencyMs: 812, attempts: 2, usage: { inputTokens: 900, outputTokens: 120 } };
  const p = planner({ models: [model("m1"), model("m2")], call: scripted({ m1: async (r) => ok(r.task === "mapFields" ? zoneMap : reading({ policyConstraints: ["A made up thing"] }), meta), m2: async () => ({ ok: false, error: "planner timed out" }) }) });
  check("before a job, kindFor names what would do it", p.kindFor("parseObjective") === "ensemble" && p.kindFor("mapFields") === "ensemble" && planner().kindFor("mapFields") === "heuristic" && planner({ models: [model("x")], budget: { maxMembers: 0 } }).kindFor("mapFields") === "heuristic");
  check("the other two jobs are the rules'", p.kindFor("diagnose") === "heuristic" && p.kindFor("composeAssistance") === "heuristic");
  const parsed = await parseWith(p);
  const wf = await p.inferWorkflow({ parsed, states: form(), graph: createGraph("g"), startUrl: "/app" });
  const calls = p.takeCalls();
  check("one record per call, as the remote planner writes it", calls.length === 4 && same(calls[0], { at: 1_000, task: "parseObjective", provider: "claude", model: "asked", modelReported: "answered", latencyMs: 812, inputTokens: 900, outputTokens: 120, attempts: 2 }) && calls[1].fallbackReason === "planner timed out" && calls[1].model === "m2", text(calls.slice(0, 2)));
  check("records are handed over once", p.takeCalls().length === 0);
  const report = p.takeEnsemble();
  const kept = text(report);
  report.members[0].id = "changed";
  report.members.length = 1;
  report.items[0].answers.push({ member: "me", answer: "x", counted: true });
  report.budget.limit.maxCalls = 0;
  report.disputes[0].options.length = 0;
  check("what takeEnsemble returns is a copy, and can be taken again", text(p.takeEnsemble()) === kept);
  calls[0].provider = "changed";
  check("the budget line adds up", p.takeEnsemble().budget.calls === 4 && p.takeEnsemble().budget.tokens >= 2 * 1020);
  check("the report survives JSON", same(JSON.parse(kept), p.takeEnsemble()));
  check("no request or reply is in the report", !/why|because|objectiveText|Territory/.test(kept.replace(/"label":"[^"]*"/g, "")), kept.slice(0, 200));

  // The first two jobs are the only ones that change; the others are the rules' own.
  const step = wf.steps[1];
  const input = { step, workflow: wf, requirements: parsed.requirements, signals: [] };
  check("diagnose is the rules'", same(await p.diagnose(input), await heuristic.diagnose(input)));
  await parseWith(p, PROSE);
  check("a new objective takes the old one's mapping out of the report", !p.takeEnsemble().items.some((i) => i.kind === "mapping") && p.takeEnsemble().disputes.length === 0 && p.takeEnsemble().budget.calls === 6);

  check("the new kind has a label, and createPlanner does not build an ensemble", plannerLabel("ensemble") === "Ensemble planner" && !(createPlanner("ensemble") instanceof EnsemblePlanner));
}

/** Every permutation of the replies' arrival gives the same report, plan and records. */
async function order() {
  const parses = [reading({ title: "One", policyConstraints: ["Request equipment only"] }), reading({ title: "Two", policyConstraints: ["Never share supplier prices"], requirements: [req("An amount recorded", { judgment: true })] }), { nonsense: true }];
  const maps = [mapping([["r4", "basics", "f:zone"]], [["basics", "guide", "one"]]), mapping([["r4", "review", "f:memo"]], [["basics", "guide", "two"]]), mapping([["r3", "basics", "f:amount"]], [["basics", "act"]])];
  const results = new Set<string>();
  for (const arrival of [[0, 1, 2], [0, 2, 1], [1, 0, 2], [1, 2, 0], [2, 0, 1], [2, 1, 0]]) {
    const pending = new Map<number, (r: MemberReply) => void>();
    const p = planner({ models: [model("0"), model("1"), model("2")], call: (m) => new Promise((resolve) => pending.set(Number(m.model), resolve)) });
    const answerAll = async (answers: unknown[]) => {
      await settle();
      for (const i of arrival) {
        pending.get(i)!(ok(answers[i]));
        await settle();
      }
    };
    const parsing = parseWith(p);
    await answerAll(parses);
    const parsed = await parsing;
    const planning = p.inferWorkflow({ parsed, states: form(), graph: createGraph("g"), startUrl: "/app" });
    await answerAll(maps);
    const wf = await planning;
    results.add(text([parsed, wf.steps, p.takeEnsemble(), p.takeCalls()]));
  }
  check("the order in which replies arrive changes nothing", results.size === 1, `${results.size} result(s) of 6 orders`);

  // A member that changes its answer after giving it.
  const answer = reading({ title: "As given" });
  let finish: (r: MemberReply) => void = () => {};
  const p = planner({ models: [model("a"), model("b")], call: scripted({ a: async () => ok(answer), b: () => new Promise((r) => (finish = r)) }) });
  const run = parseWith(p);
  await settle();
  answer.title = "Changed later";
  finish(ok(reading()));
  check("an answer counts as it was when it arrived", (await run).title === "As given");
}

/** Many random valid replies: whatever they say, the promises of the brief hold. */
async function properties() {
  let seed = 7;
  const random = () => ((seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648), seed / 2_147_483_648);
  const pick = <T,>(list: readonly T[]): T => list[Math.floor(random() * list.length)];
  const level = { guide: 0, assist: 1, act: 2 };
  const broken: string[] = [];
  let disputes = 0;
  let changed = 0;
  const cases = [{ states: form(), parsed: await rulesParse(), rounds: 150 }];
  for (const id of ["crm", "billing", "erp"] as const) {
    const f = loadDiscovered(id);
    cases.push({ states: f.states, parsed: await heuristic.parseObjective({ objectiveText: f.objective, appName: f.appName }), rounds: 25 });
  }
  for (const { states, parsed, rounds } of cases) {
    const fields = states.flatMap((s) => s.page.fields.map((f) => [s.id, f.key] as const));
    const rules = await rulesPlan(parsed, states);
    for (let round = 0; round < rounds; round++) {
      const answers = Array.from({ length: 1 + Math.floor(random() * 3) }, () =>
        mapping(
          Array.from({ length: 6 }, (): Map1 => [pick(parsed.requirements).id, ...pick(fields), random()]),
          Array.from({ length: 3 }, (): Mode1 => [pick(states).id, pick(["guide", "assist", "act"] as const)]),
        ),
      );
      const { wf, report } = await mapped(answers, {}, { states, parsed });
      const say = (what: string) => broken.push(`${what}: ${text(answers)}`);
      for (const s of wf.steps) {
        const rule = rules.steps.find((x) => x.screenId === s.screenId && x.index === s.index);
        if (!rule || rule.commit !== s.commit || level[s.mode] > level[rule.mode]) say("a step rose");
        if (rule?.judgment && !s.judgment) say("a judgment flag went");
      }
      const [last, rulesLast] = [wf.steps.at(-1)!, rules.steps.at(-1)!];
      if (last.mode !== rulesLast.mode || last.modeRationale !== rulesLast.modeRationale || !same(last.actions.at(-1), rulesLast.actions.at(-1))) say("the commit step changed");
      for (const r of parsed.requirements) {
        const i = item(report, `mapping:${r.id}`);
        const [now, before] = [whereIs(wf, r.id), whereIs(rules, r.id)];
        if (now !== before && (i?.applied === undefined || (r.judgment && before !== undefined))) say(`${r.id} moved without an item`);
        if (i?.outcome === "disputed") disputes += 1;
        if (now !== before) changed += 1;
      }
      for (const [index, s] of wf.steps.entries()) if (s.mode !== rules.steps[index].mode && item(report, `mode:${s.id}`)?.applied !== s.mode && same(s.requirementIds, rules.steps[index].requirementIds)) say("a mode changed without an item");
    }
  }
  check("whatever valid replies say: nothing rises, nothing is chosen in a dispute, every move has an item", broken.length === 0 && disputes > 20 && changed > 20, broken[0] ?? `${disputes} disputes, ${changed} moves`);
}

/** Measurements: what the rule readers say among themselves about the five recorded applications. */
async function recorded() {
  const expected: Record<string, { items: number; disputes: string[]; dropped: string[] }> = {
    crm: { items: 5, disputes: ["mapping:r2"], dropped: [] },
    billing: { items: 5, disputes: [], dropped: ["mapping:r4"] },
    data: { items: 5, disputes: [], dropped: [] },
    erp: { items: 5, disputes: [], dropped: [] },
    assistant: { items: 5, disputes: [], dropped: [] },
  };
  for (const id of DISCOVERED_TARGETS) {
    const { objective: objectiveText, appName: app, states, startUrl } = loadDiscovered(id);
    const base = await heuristic.parseObjective({ objectiveText, appName: app });
    const rules = await heuristic.inferWorkflow({ parsed: base, states, graph: createGraph("r"), startUrl });
    const p = planner();
    const parsed = await p.parseObjective({ objectiveText, appName: app });
    const wf = await p.inferWorkflow({ parsed, states, graph: createGraph("e"), startUrl });
    const report = p.takeEnsemble();
    const items = report.items.filter((i) => i.kind === "mapping");
    const outcomes = items.map((i) => `${i.subject} ${i.outcome}${i.note ? ` (${i.note})` : ""}`).join(", ");
    const differences = rules.steps.filter((s, i) => !same(s, wf.steps[i])).length + Math.abs(rules.steps.length - wf.steps.length);
    check(`${id}: without models the parse is the rules' own, value for value`, same(parsed, base));
    check(`${id}: measured`, items.length === expected[id].items && same(report.disputes.map((d) => d.itemId), expected[id].disputes) && same(items.filter((i) => i.note).map((i) => i.id), expected[id].dropped), `${items.length} mapping items, ${report.disputes.length} dispute(s), ${differences} step(s) differ from the rules' plan: ${outcomes}`);
    check(`${id}: the plan is the rules' own, step for step`, differences === 0);
    for (const d of report.disputes) console.log(`     ${d.itemId}: ${d.options.map((o) => `${o.label} (${o.members.join(", ")})`).join(" / ")}`);
  }
}

(async () => {
  await membersAndPositions();
  await requests();
  await failures();
  await time();
  await budgets();
  await objective();
  await table();
  await decisions();
  await rulings();
  await modes();
  await reporting();
  await order();
  await properties();
  await recorded();

  console.log(failed ? `\n${failed} check(s) failed` : "\nAll checks passed");
  process.exit(failed ? 1 : 0);
})();
