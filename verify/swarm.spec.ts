/**
 * The core of the swarm runtime (no browser, no key). Run from synforma/:
 *   npx --yes tsx@4 verify/swarm.spec.ts
 * Verifies lib/synforma/swarm rule by rule: budgets that are carved and come back, spawning and its refusals, the three
 * final statuses, cancelling and abandoning, frames, lanes, observations, the handoff rule, the events and the record.
 * Then runs seeded schedules of random tasks and checks the eight properties of the brief on each of them.
 * Every run has its own clock and timers, which only move when a test moves them.
 */
import assert from "node:assert/strict";
import { DEFAULT_SWARM_LIMITS, planHandoff, ROLE_PROFILES, Swarm, SwarmCancelled, SwarmMisuse } from "../lib/synforma/swarm/index";
import type { AgentBudget, AgentContext, AgentEvent, AgentHandle, AgentOutcome, AgentRecord, AgentRole, AgentSpec, FrameProvider, HandoffInput, RefusalReason, SwarmLimits, SwarmRecord, Timers } from "../lib/synforma/swarm/index";

let failed = 0;
function check(name: string, ok: boolean, detail = "") {
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail && !ok ? ` — ${detail}` : ""}`);
  if (!ok) failed += 1;
}
const show = (v: unknown) => JSON.stringify(v) ?? String(v);
function same(name: string, actual: unknown, expected: unknown) {
  let ok = true;
  try { assert.deepStrictEqual(actual, expected); } catch { ok = false; }
  check(name, ok, `got ${show(actual)}, wanted ${show(expected)}`);
}

// A promise nobody handles would be the swarm's fault: every rejection it hands out must be safe to ignore.
const unhandled: string[] = [];
process.on("unhandledRejection", (e) => unhandled.push(String(e)));

/** Lets every microtask that is due run. Moves no clock. */
const settle = () => new Promise<void>((r) => setImmediate(r));

class Clock {
  t = 1_000;
  private n = 0;
  private timers = new Map<number, { at: number; fn: () => void }>();
  readonly now = () => this.t;
  readonly api: Timers = {
    set: (fn, ms) => { this.timers.set(++this.n, { at: this.t + ms, fn }); return this.n; },
    clear: (h) => void this.timers.delete(h as number),
  };
  get pending() { return this.timers.size; }
  sleep = (ms: number) => new Promise<void>((r) => void this.api.set(r, ms));
  /** Fires what is due in the order of time, then of setting, with the microtasks of each before the next. */
  async advance(ms: number) {
    const end = this.t + ms;
    await settle();
    for (;;) {
      let next: [number, { at: number; fn: () => void }] | undefined;
      for (const e of this.timers) if (e[1].at <= end && (!next || e[1].at < next[1].at)) next = e;
      if (!next) break;
      this.timers.delete(next[0]);
      this.t = Math.max(this.t, next[1].at);
      next[1].fn();
      await settle();
    }
    this.t = end;
  }
}

interface Frame { n: number; disposed: number }
class Frames implements FrameProvider<Frame> {
  made: Frame[] = [];
  asked: number[] = [];
  peak = 0;
  constructor(private how: (n: number, make: () => Frame) => Promise<Frame> | Frame = (_n, make) => make()) {}
  get alive() { return this.made.filter((f) => !f.disposed).length; }
  create(n: number) {
    this.asked.push(n);
    return this.how(n, () => {
      const f = { n, disposed: 0 };
      this.made.push(f);
      this.peak = Math.max(this.peak, this.alive);
      return f;
    });
  }
  dispose(f: Frame) { f.disposed += 1; }
}

type Ctx = AgentContext<Frame>;
type Options = ConstructorParameters<typeof Swarm<Frame>>[0];
type Run = { outcome: AgentOutcome<unknown>; record: SwarmRecord };
/** A swarm on its own clock, with its events kept. */
function world(options: Partial<Options> = {}) {
  const clock = new Clock();
  const events: AgentEvent[] = [];
  const swarm = new Swarm<Frame>({ id: "s", now: clock.now, timers: clock.api, ...options, onEvent: (e) => { events.push(e); return options.onEvent?.(e); } });
  const state: { run?: Run; at?: number; error?: unknown } = {};
  const start = (task: (ctx: Ctx) => unknown, root: { role?: AgentRole; budget?: Partial<AgentBudget>; goal?: string } = {}) => {
    swarm.run({ role: "explorer", goal: "root", ...root, task: task as AgentSpec["task"] }).then((r) => { state.run = r; state.at = clock.t; }, (e) => { state.error = e; });
    return settle();
  };
  const agent = (id: string) => (state.run?.record ?? swarm.record()).agents.find((a) => a.id === id) as AgentRecord;
  const kinds = (kind: string, id?: string) => events.filter((e) => e.kind === kind && (id === undefined || e.agentId === id));
  return { clock, events, swarm, state, start, agent, kinds };
}
const spec = (task: (ctx: Ctx) => unknown, budget: unknown = { steps: 1 }, extra: object = {}) => ({ role: "explorer", goal: "child", budget, task: task as AgentSpec["task"], ...extra }) as AgentSpec;
const never = () => new Promise<never>(() => {});
const aborted = (ctx: Ctx) => new Promise<void>((r) => (ctx.signal.aborted ? r() : ctx.signal.addEventListener("abort", () => r())));
const errorOf = (p: Promise<unknown>) => p.then(() => null, (e: unknown) => e as Error);
const carved = (b: { steps: number; modelCalls: number; tokens: number }) => [b.steps, b.modelCalls, b.tokens];

async function limitsAndStart() {
  same("the defaults are the brief's", DEFAULT_SWARM_LIMITS, { concurrency: 4, maxAgents: 12, maxDepth: 3, budget: { steps: 800, modelCalls: 24, tokens: 60_000, wallClockMs: 120_000 }, graceMs: 2_000 });
  same("the role profiles are the brief's", ROLE_PROFILES, {
    coordinator: { frame: false, models: false, spawn: true }, explorer: { frame: true, models: true, spawn: true }, verifier: { frame: true, models: true, spawn: false },
    planner: { frame: false, models: true, spawn: true }, reader: { frame: false, models: true, spawn: false },
  });
  check("no task can widen a role", Object.isFrozen(ROLE_PROFILES) && Object.values(ROLE_PROFILES).every(Object.isFrozen));
  const merged = new Swarm({ id: "s", limits: { maxDepth: 1, graceMs: undefined, budget: { tokens: 5 } } }).record().limits;
  same("limits override single values, the budget value by value", merged, { ...DEFAULT_SWARM_LIMITS, maxDepth: 1, budget: { ...DEFAULT_SWARM_LIMITS.budget, tokens: 5 } });
  const throws = (limits: unknown) => { try { new Swarm({ id: "s", limits: limits as Options["limits"] }); return false; } catch (e) { return e instanceof RangeError; } };
  const bad: unknown[] = [-1, 1.5, NaN, Infinity, "3", null];
  check("a limit that is not a whole number of at least 0 throws", bad.every((v) => ["concurrency", "maxAgents", "maxDepth", "graceMs"].every((k) => throws({ [k]: v })) && ["steps", "modelCalls", "tokens", "wallClockMs"].every((k) => throws({ budget: { [k]: v } }))));
  check("concurrency, maxAgents and wallClockMs of 0 throw, the others do not", throws({ concurrency: 0 }) && throws({ maxAgents: 0 }) && throws({ budget: { wallClockMs: 0 } }) && !throws({ maxDepth: 0, graceMs: 0, budget: { steps: 0, modelCalls: 0, tokens: 0 } }));

  const w = world();
  let inTask = false;
  const first = w.swarm.run({ role: "reader", goal: "g".repeat(300), area: "a".repeat(300), budget: { steps: 10, tokens: 10 ** 9 }, task: async () => { inTask = true; return 7; } });
  check("the root's task starts in a later microtask", !inTask);
  const second = await errorOf(w.swarm.run({ role: "reader", goal: "", task: async () => 1 }));
  check("a second run rejects with a RangeError", second instanceof RangeError);
  const { outcome, record } = await first;
  same("the root may have any role, and its outcome is its result", outcome, { id: "a0", status: "done", result: 7 });
  same("the root's budget is the limits', only ever lowered", record.agents[0].budget, { steps: 10, modelCalls: 24, tokens: 60_000, wallClockMs: 120_000 });
  check("goal and area are cut to 200 characters", record.agents[0].goal.length === 200 && record.agents[0].area?.length === 200);
  check("nothing goes back from the root, which has no parent", record.agents[0].returned === undefined && record.agents[0].parentId === null);
  const rejects = async (root: object) => (await errorOf(new Swarm({ id: "s" }).run({ role: "reader", goal: "", task: async () => 1, ...root } as never))) instanceof RangeError;
  check("a root with an unsound budget or role rejects with a RangeError", (await rejects({ budget: { steps: -1 } })) && (await rejects({ budget: { tokens: NaN } })) && (await rejects({ role: "constructor" })));
  const real = await new Swarm({ id: "s" }).run({ role: "reader", goal: "", task: async () => 1 });
  check("without a clock and timers the real ones are used", real.outcome.status === "done" && Math.abs(real.record.startedAt - Date.now()) < 600_000);
}

async function budgets() {
  const w = world({ limits: { budget: { steps: 100, modelCalls: 10, tokens: 1_000, wallClockMs: 5_000 } } });
  const got: Record<string, unknown> = {};
  await w.start(async (ctx) => {
    for (let i = 0; i < 10; i++) ctx.step("warm up");
    const before = ctx.remaining();
    const a = ctx.spawn(spec(async (c) => {
      got.child = c.remaining();
      c.step("one"); c.charge({ modelCalls: 2, tokens: 30 });
      const g = c.spawn(spec(async (d) => { d.step("x"); d.step("y"); d.charge({ tokens: 7 }); }, { steps: 20, modelCalls: 1, tokens: 50 }));
      got.held = carved(c.remaining());
      await c.join([g!]);
      got.after = carved(c.remaining());
      throw new Error("with budget left");
    }, { steps: 30 }));
    got.parent = carved(ctx.remaining());
    got.before = carved(before);
    got.join = await ctx.join([a!]);
    got.end = carved(ctx.remaining());
  });
  same("a child's missing dimensions are the parent's remainder times its share of the steps, rounded down", got.child, { steps: 30, modelCalls: 3, tokens: 333, wallClockMs: 5_000 });
  same("a child's budget is taken from what the parent has left", [got.before, got.parent], [[90, 10, 1_000], [60, 7, 667]]);
  same("what a grandchild did not spend comes back to the child", [got.held, got.after], [[9, 0, 253], [27, 1, 296]]);
  same("and what the child did not spend comes back to the root, though it failed", got.end, [87, 8, 963]);
  same("a failed child is an outcome, not a rejection", got.join, [{ id: "a0.1", status: "failed", reason: "failed: with budget left" }]);
  same("the record says what went back", [w.agent("a0.1").returned, w.agent("a0.1.1").returned], [{ steps: 27, modelCalls: 1, tokens: 296 }, { steps: 18, modelCalls: 1, tokens: 43 }]);
  same("spent is what the agent itself spent", ["a0", "a0.1", "a0.1.1"].map((id) => carved(w.agent(id).spent)), [[10, 0, 0], [1, 2, 30], [2, 0, 7]]);

  const big = world({ limits: { budget: { steps: 319, tokens: 9_007_199_254_740_704 } } });
  let bigShare: unknown;
  await big.start(async (ctx) => { const h = ctx.spawn(spec(async (c) => c.remaining().tokens, { steps: 319 })); bigShare = h && (await ctx.join([h]))[0]; });
  same("a child given all the steps gets exactly the rest of everything, at any size", bigShare, { id: "a0.1", status: "done", result: 9_007_199_254_740_704 });

  const x = world({ limits: { budget: { steps: 2, modelCalls: 2, tokens: 10 } } });
  const r: unknown[] = [];
  await x.start(async (ctx) => {
    r.push(ctx.step("1"), ctx.step("2"), ctx.step("3"), ctx.step("4"));
    r.push(ctx.charge({ modelCalls: 3, tokens: 1 }), ctx.charge({ modelCalls: 2, tokens: 10 }), ctx.charge({ tokens: 1 }), ctx.charge({ tokens: 1 }), ctx.charge({ tokens: 0 }));
    r.push(carved(ctx.remaining()));
  });
  same("each budget is reached exactly and not exceeded by one; a charge is all or nothing", r, [true, true, false, false, false, true, false, false, true, [0, 0, 0]]);
  same("one budget event per dimension, the first time", x.kinds("budget").map((e) => e.data), [{ dimension: "steps" }, { dimension: "modelCalls" }, { dimension: "tokens" }]);

  const y = world();
  const odd: unknown[] = [];
  await y.start(async (ctx) => {
    for (const v of [-1, 0.5, NaN, Infinity, "1", null, {}]) odd.push(ctx.charge({ tokens: v as number }));
    odd.push(ctx.charge(null as never), ctx.charge(5 as never), ctx.charge({}));
    odd.push(carved(ctx.remaining()));
  });
  same("an amount that is not a whole number is refused and charges nothing", odd, [...Array(9).fill(false), true, [800, 24, 60_000]]);
  same("and is reported once like a budget that is used up", y.kinds("budget").map((e) => e.data), [{ dimension: "tokens" }]);
  const z = world();
  let none: unknown;
  await z.start(async (ctx) => { none = [ctx.charge({ tokens: 1 }), ctx.charge({ modelCalls: 0 }), ctx.charge({}), ctx.step("ok")]; }, { role: "coordinator" });
  same("a role without models is refused every charge, and may still step", none, [false, false, false, true]);
  same("nothing was charged to it", carved(z.agent("a0").spent), [1, 0, 0]);
}

async function spawning() {
  const reasons: unknown[] = [];
  const ask = (ctx: Ctx, budget: unknown, extra: object = {}) => {
    const can = ctx.canSpawn(budget as AgentBudget);
    const before = show(ctx.remaining());
    const h = ctx.spawn(spec(async () => 1, budget, extra));
    reasons.push(h ? h.id : [can.ok ? null : can.reason, before === show(ctx.remaining())]);
    return h;
  };
  const w = world({ limits: { maxAgents: 6, maxDepth: 3, budget: { steps: 50, modelCalls: 5, tokens: 100 } } });
  let late: Ctx | undefined;
  await w.start(async (ctx) => {
    for (const b of [{ steps: 51 }, { steps: 1, modelCalls: 6 }, { steps: 1, tokens: 101 }, {}, undefined, null, 7, { steps: -1 }, { steps: 1.5 }, { steps: "1" }, { steps: 1, tokens: null }, { steps: 1, wallClockMs: -1 }, { steps: 1, wallClockMs: NaN }]) {
      if (b === undefined) ctx.spawn(spec(async () => 1, null)); else ask(ctx, b);
    }
    ctx.spawn(null as never);
    ctx.spawn(spec(async () => 1, { steps: 1 }, { role: "toString" }));
    const deep = ctx.spawn(spec(async (c) => c.join([c.spawn(spec(async (d) => d.join([d.spawn(spec(async (e) => { ask(e, { steps: 1 }); }, { steps: 1 }))!]), { steps: 2 }))!]), { steps: 4 }));
    await ctx.join([deep!]);
    await ctx.join([ctx.spawn(spec(async (c) => { late = c; ask(c, { steps: 1 }); }, { steps: 1 }, { role: "verifier" }))!]);
    await ctx.join([ask(ctx, { steps: 50, modelCalls: 5, tokens: 100, wallClockMs: 10 ** 9 })!]);
    ask(ctx, { steps: 1 });
  });
  const b = ["budget", true];
  same("canSpawn and spawn agree on every refusal, and a refusal changes nothing", reasons, [...Array(12).fill(b), ["depth", true], ["role", true], "a0.3", ["agents", true]]);
  const order: RefusalReason[] = [...Array<RefusalReason>(13).fill("budget"), "role", "role", "depth", "role", "agents"];
  same("every refusal is in the record with its reason, in order", w.swarm.record().refusals.map((r) => r.reason), order);
  same("and is one event of the asking agent", w.kinds("refused").map((e) => e.data?.reason), order);
  check("with the goal and the time", w.swarm.record().refusals.every((r) => r.at === 1_000) && w.swarm.record().refusals[0].goal === "child" && w.kinds("refused")[0].label === "child");
  same("the record lists agents in id order", w.state.run?.record.agents.map((a) => [a.id, a.parentId, a.depth, a.children.length]), [["a0", null, 0, 3], ["a0.1", "a0", 1, 1], ["a0.1.1", "a0.1", 2, 1], ["a0.1.1.1", "a0.1.1", 3, 0], ["a0.2", "a0", 1, 0], ["a0.3", "a0", 1, 0]]);
  check("an agent that has ended is refused with ended, before every other reason", late!.spawn(spec(async () => 1)) === null && w.swarm.record().refusals.at(-1)?.reason === "ended" && show(late!.canSpawn()) === show({ ok: false, reason: "ended" }));

  const o = world({ limits: { maxDepth: 0, maxAgents: 1 } });
  const answers: unknown[] = [];
  await o.start(async (ctx) => { answers.push(ctx.canSpawn(), ctx.canSpawn({ steps: 10 ** 6 })); o.swarm.cancel("x"); answers.push(ctx.canSpawn()); ctx.spawn(spec(never)); });
  same("the reasons are checked in the brief's order", answers, [{ ok: false, reason: "depth" }, { ok: false, reason: "depth" }, { ok: false, reason: "cancelled" }]);
  same("canSpawn records nothing", o.swarm.record().refusals.map((r) => r.reason), ["cancelled"]);
  const c = world();
  await c.start(async (ctx) => { answers.push(ctx.canSpawn(), ctx.canSpawn({}), ctx.canSpawn({ steps: 1 })); });
  same("canSpawn without a budget asks about everything else", answers.slice(3), [{ ok: true }, { ok: false, reason: "budget" }, { ok: true }]);

  const t = world();
  await t.start(async (ctx) => { const own = { ...spec(never), goal: "mine", async task(this: { goal: string }) { return this.goal; } } as AgentSpec; return (await ctx.join([ctx.spawn(own)!]))[0]; });
  same("a task written as a method keeps its object", t.state.run?.outcome.status === "done" && t.state.run.outcome.result, { id: "a0.1", status: "done", result: "mine" });

  const j = world({ limits: { maxAgents: 20, budget: { steps: 100 } } });
  const seen: unknown[] = [];
  await j.start(async (ctx) => {
    const hs = [30, 10, 20, 0].map((ms, i) => ctx.spawn(spec(async () => { seen.push(i); await j.clock.sleep(ms); return i; }))!);
    seen.push("spawned");
    const [a, b2, c2] = hs;
    const out = await ctx.join([c2, a, b2, a]);
    seen.push(out.map((o2) => (o2.status === "done" ? o2.result : o2.status)));
    out[1].id = "changed";
    seen.push((await ctx.join([a]))[0].id, await ctx.join([]));
    for (let i = 0; i < 8; i++) await ctx.join([ctx.spawn(spec(async () => i))!]);
    for (const bad of [null, [null], [{ id: "a0" }], [{ id: "a0.99" }], "x"]) seen.push((await errorOf(ctx.join(bad as never))) instanceof SwarmMisuse);
  });
  await j.clock.advance(50);
  same("tasks start after the spawn calls; join answers in the order asked, not of ending, again and again, as copies", seen, ["spawned", 0, 1, 2, 3, [2, 0, 1, 0], "a0.1", [], true, true, true, true, true]);
  same("id order is by number, not by letter", j.state.run?.record.agents.map((a) => a.id), ["a0", ...Array.from({ length: 12 }, (_, i) => `a0.${i + 1}`)]);
}

async function endings() {
  const w = world();
  const long = "m".repeat(500);
  const hostile = { get message() { throw new Error("no"); } };
  let outs: AgentOutcome<unknown>[] = [];
  await w.start(async (ctx) => {
    const tasks: unknown[] = [() => { throw new Error("at once"); }, async () => { throw new Error(long); }, () => 5, () => undefined, () => { throw hostile; }, async () => { throw "text"; }, 42, () => Promise.reject(undefined), () => ({ then() { throw new Error("thenable"); } })];
    outs = await ctx.join(tasks.map((t) => ctx.spawn(spec(t as never))!));
  });
  same("a task ends as its agent's result or failure, whatever it throws or returns", outs.map((o) => (o.status === "done" ? [o.status, o.result] : [o.status, o.reason])), [
    ["failed", "failed: at once"], ["failed", `failed: ${"m".repeat(200)}`], ["done", 5], ["done", undefined], ["failed", "failed: an error without a message"], ["failed", "failed: text"], ["failed", "failed: the task is not a function"], ["failed", "failed: undefined"], ["failed", "failed: thenable"]]);

  const u = world();
  let childReason: unknown;
  await u.start(async (ctx) => { ctx.spawn(spec(async (c) => { await aborted(c); childReason = c.signal.reason; await u.clock.sleep(100); return "partial"; })); return "root"; });
  check("a parent whose task returned has not ended while a child lives", u.state.run === undefined && u.agent("a0").status === "running");
  await u.clock.advance(100);
  same("a child nobody joined is cancelled, and its late value is a partial result", [childReason, u.agent("a0.1").status, u.agent("a0.1").reason, u.state.run?.outcome], ["parent ended", "stopped", "parent ended", { id: "a0", status: "done", result: "root" }]);
  same("the child ends before its parent", u.kinds("ended").map((e) => [e.agentId, e.data]), [["a0.1", { status: "stopped", reason: "parent ended" }], ["a0", { status: "done" }]]);

  const v = world();
  await v.start(async (ctx) => { ctx.spawn(spec(never)); return 1; });
  await v.clock.advance(500);
  v.swarm.cancel("person");
  await v.clock.advance(1_500);
  same("an agent cancelled while it waits for its children is stopped and keeps its result", v.state.run?.outcome, { id: "a0", status: "stopped", reason: "person", result: 1 });

  // The context after the end, and after the task settled while children still wind down.
  const k = world({ frames: new Frames() });
  let old!: Ctx;
  const late: unknown[] = [];
  const poke = async (c: Ctx) => {
    const r = [c.step("l"), c.charge({ tokens: 1 }), c.observe("k", "v"), c.spawn(spec(never))];
    for (const p of [c.withFrame(async () => 1), c.exclusive("l", async () => 1), c.join([])]) r.push((await errorOf(p)) instanceof SwarmCancelled as never);
    return r;
  };
  await k.start(async (ctx) => {
    old = ctx;
    ctx.spawn(spec(never));
  });
  late.push(await poke(old));
  await k.clock.advance(2_000);
  const ended = k.events.length;
  late.push(await poke(old));
  const no = [false, false, "refused", null, true, true, true];
  same("a context is closed from the moment its task settled", late, [no, no]);
  same("after the end only the refused spawn is recorded", k.events.slice(ended).map((e) => e.kind), ["refused"]);
  same("and nothing was spent or observed", [carved(k.agent("a0").spent), k.swarm.observations()], [[0, 0, 0], []]);
  same("what an ended child has left is its parent's", carved(old.remaining()), [800, 24, 60_000]);

  const deep = world();
  let frozen = false;
  await deep.start(async (ctx) => { const { step } = ctx; step("taken apart"); frozen = !Reflect.set(ctx, "role", "x") && ctx.role === "explorer"; });
  check("a context can be taken apart but not changed", frozen && deep.agent("a0").spent.steps === 1);
}

async function time() {
  const w = world({ limits: { budget: { wallClockMs: 1_000, steps: 10 } } });
  const seen: unknown[] = [];
  await w.start(async (ctx) => {
    await w.clock.sleep(100);
    const a = ctx.spawn(spec(async (c) => { seen.push(c.remaining().wallClockMs); await aborted(c); seen.push([w.clock.t, c.signal.reason, c.step("x"), c.charge({ tokens: 0 }), c.observe("k", "v")]); return "part"; }, { steps: 1, wallClockMs: 300 }))!;
    ctx.spawn(spec(async (c) => { seen.push(c.remaining().wallClockMs); await never(); }, { steps: 1, wallClockMs: 99_999 }));
    seen.push(ctx.remaining().wallClockMs, await ctx.join([a]));
    await aborted(ctx);
    w.clock.api.set(() => seen.push(ctx.remaining().wallClockMs), 10);
  });
  await w.clock.advance(5_000);
  same("a child's deadline is its own time, never past its parent's, and passes before the parent's", seen, [300, 900, [1_400, "budget: time", false, false, "refused"], 900, [{ id: "a0.1", status: "stopped", reason: "budget: time", result: "part" }], 0]);
  same("the budget in the record says what time the child really got", [w.agent("a0.1").budget.wallClockMs, w.agent("a0.2").budget.wallClockMs], [300, 900]);
  same("deadlines and reasons in the record", ["a0", "a0.1", "a0.2"].map((id) => [w.agent(id).deadlineAt, w.agent(id).reason]), [[2_000, "budget: time"], [1_400, "budget: time"], [2_000, "no end in time"]]);
  same("run resolves at the root's deadline plus the grace period, not later", w.state.at, 4_000);
  check("no timer is left behind", w.clock.pending === 0);

  // A clock that moves between any two looks at it.
  let tick = 0;
  const ticking = world({ now: () => tick++ });
  await ticking.start(async (ctx) => ctx.join([ctx.spawn(spec(async () => 1))!]));
  check("a child's deadline is not past its parent's, however the clock moves", ticking.agent("a0.1").deadlineAt === ticking.agent("a0").deadlineAt);

  const quick = world();
  await quick.start(async (ctx) => { ctx.spawn(spec(aborted)); return 1; });
  check("an agent that ends in time leaves no timer running, nor its cancelled child", quick.state.run !== undefined && quick.clock.pending === 0);

  // Every timer fires before the task had its first microtask.
  const due: (() => void)[] = [];
  let ran = false;
  const hasty = world({ timers: { set: (fn) => due.push(fn), clear: () => {} } });
  const starting = hasty.start(() => { ran = true; });
  while (due.length) due.shift()!();
  await starting;
  check("a task whose agent ended before it began does not begin", !ran && hasty.state.run?.outcome.status === "stopped");

  // The clock shows the deadline before its timer has fired.
  const late = world({ limits: { budget: { wallClockMs: 1_000 } }, frames: new Frames() });
  const r: unknown[] = [];
  await late.start(async (ctx) => {
    ctx.step("x");
    late.clock.t += 1_000;
    r.push(ctx.canSpawn(), ctx.signal.aborted, ctx.step("y"), ctx.signal.reason, ctx.spawn(spec(never)), (await errorOf(ctx.withFrame(async () => 1))) instanceof SwarmCancelled);
  });
  same("a deadline counts as soon as the clock shows it", r, [{ ok: false, reason: "cancelled" }, false, false, "budget: time", null, true]);
  same("and is the reason", late.state.run?.outcome, { id: "a0", status: "stopped", reason: "budget: time" });

  for (const first of ["cancel", "deadline"]) {
    const s = world({ limits: { budget: { wallClockMs: 1_000 } } });
    if (first === "cancel") s.clock.api.set(() => s.swarm.cancel("person"), 1_000);
    await s.start(async (ctx) => { ctx.spawn(spec(never)); await never(); });
    if (first === "deadline") s.clock.api.set(() => s.swarm.cancel("person"), 1_000);
    await s.clock.advance(2_999);
    const early = s.state.run;
    await s.clock.advance(1);
    same(`a deadline and a cancel at the same instant, ${first} first: one end, one cause`, [early, s.kinds("ended").length, s.state.at, s.state.run?.record.cancelled], [undefined, 2, 4_000, first === "cancel" ? "person" : "budget: time"]);
  }

  const long = world({ limits: { budget: { wallClockMs: 2 ** 31 + 5 } } });
  const asked: number[] = [];
  const { set } = long.clock.api;
  long.clock.api.set = (fn, ms) => { asked.push(ms); return set(fn, ms); };
  await long.start((ctx) => aborted(ctx));
  await long.clock.advance(2 ** 31 + 4);
  const still = long.state.run === undefined;
  await long.clock.advance(1);
  check("a time longer than a timer can be is waited for in pieces", still && long.state.run !== undefined && Math.max(...asked) < 2 ** 31);
}

async function cancelling() {
  const w = world();
  const live = (c: Ctx) => aborted(c).then(() => c.signal.reason);
  let tree: AgentHandle<unknown>[] = [];
  let outs: unknown;
  await w.start(async (ctx) => {
    tree = [ctx.spawn(spec(async (c) => { const g = c.spawn(spec(live, { steps: 1 }))!; return (await c.join([g]))[0]; }, { steps: 5 }))!, ctx.spawn(spec(async () => { await w.clock.sleep(50); return "went on"; }))!];
    outs = await ctx.join(tree);
  });
  w.swarm.cancel("s".repeat(300), "a0.1");
  w.swarm.cancel("second", "a0.1");
  w.swarm.cancel("none", "a0.7");
  await w.clock.advance(50);
  const s200 = "s".repeat(200);
  same("cancelling a subtree reaches every descendant with the reason, cut, and leaves the sibling alone; the first cause stays", outs, [{ id: "a0.1", status: "stopped", reason: s200, result: { id: "a0.1.1", status: "stopped", reason: s200, result: s200 } }, { id: "a0.2", status: "done", result: "went on" }]);
  const before = show(w.swarm.record());
  w.swarm.cancel("too late", "a0.1");
  w.swarm.cancel("too late");
  check("cancelling what has ended does nothing", show(w.swarm.record()) === before && w.state.run?.record.cancelled === undefined && w.state.run?.outcome.status === "done");

  const a = world();
  await a.start(async (ctx) => { ctx.step("before"); ctx.spawn(spec(async (c) => { await aborted(c); throw new Error("x"); })); await aborted(ctx); await a.clock.sleep(1_999); return "just in time"; });
  a.swarm.cancel("stop all");
  await a.clock.advance(1_999);
  same("cancelling everything", [a.state.run?.outcome, a.agent("a0.1").reason, a.state.run?.record.cancelled], [{ id: "a0", status: "stopped", reason: "stop all", result: "just in time" }, "stop all", "stop all"]);

  const two = world();
  await two.start(async (ctx) => { ctx.spawn(spec(async (c) => { await aborted(c); await two.clock.sleep(20); return 1; })); await aborted(ctx); });
  two.swarm.cancel("first", "a0.1");
  two.swarm.cancel("second");
  await two.clock.advance(20);
  same("a child that was cancelled before its parent keeps its own cause", two.state.run?.record.agents.map((x) => x.reason), ["second", "first"]);

  // Never settles, ignores its signal, holds a frame and a lane, and comes back when nobody waits any more.
  const frames = new Frames();
  let whenTold: string | undefined;
  const g = world({ frames, limits: { concurrency: 1 }, onEvent: (e) => { if (e.data?.revoked) whenTold = g.agent("a0.1").status; } });
  const order: string[] = [];
  let back!: (v: string) => void;
  await g.start(async (ctx) => {
    const bad = ctx.spawn(spec((c) => c.exclusive("menu", () => c.withFrame((f) => { order.push(`bad ${f.n}`); return new Promise((r) => (back = r)); }))))!;
    const good = ctx.spawn(spec((c) => c.exclusive("menu", () => c.withFrame(async (f) => { order.push(`good ${f.n}`); return f.n; }))))!;
    return ctx.join([bad, good]);
  });
  g.swarm.cancel("enough", "a0.1");
  await g.clock.advance(1_999);
  const held = [order.length, frames.alive, g.agent("a0.1").status];
  await g.clock.advance(1);
  same("until the grace period is over a cancelled agent keeps what it uses", held, [1, 1, "running"]);
  same("then it is abandoned, its frame is disposed of and never handed on, and its lane is free", [g.state.run?.outcome, order, frames.asked], [{ id: "a0", status: "done", result: [{ id: "a0.1", status: "stopped", reason: "no end in time" }, { id: "a0.2", status: "done", result: 1 }] }, ["bad 0", "good 1"], [0, 1]]);
  same("the revoked frame is a released one in the events", g.kinds("frame_released", "a0.1").map((e) => [e.durationMs, e.data]), [[2_000, { revoked: true }]]);
  same("a listener is never called in the middle of a change", whenTold, "stopped");
  const was = [show(g.swarm.record()), g.events.length];
  back("late");
  await settle();
  same("what an abandoned task returns later is recorded nowhere", [show(g.swarm.record()), g.events.length], was);
  check("every frame is disposed of once", frames.made.length === 2 && frames.made.every((f) => f.disposed === 1));

  // A parent that only waits for a child which never ends is not to blame for it.
  const p = world();
  await p.start(async (ctx) => (await ctx.join([ctx.spawn(spec(never))!])).map((o) => o.status));
  p.swarm.cancel("stop");
  await p.clock.advance(2_000);
  same("a parent that waited for an abandoned child still returns what it has", p.state.run?.outcome, { id: "a0", status: "stopped", reason: "stop", result: ["stopped"] });

  const q = world({ limits: { graceMs: 0 } });
  await q.start(never);
  q.swarm.cancel("now");
  await q.clock.advance(0);
  same("a grace period of 0 ends at once", q.state.run?.outcome, { id: "a0", status: "stopped", reason: "no end in time" });

  const nothing = new Swarm({ id: "s" });
  nothing.cancel("before the run");
  check("before the run there is nothing to cancel", (await nothing.run({ role: "reader", goal: "", task: async () => 1 })).outcome.status === "done");

  // A listener on the parent's signal finds its children cancelled too, and cannot start new work.
  const l = world();
  const inListener: unknown[] = [];
  await l.start(async (ctx) => {
    let child!: Ctx;
    ctx.spawn(spec(async (c) => { child = c; await aborted(c); }));
    ctx.signal.addEventListener("abort", () => inListener.push(ctx.spawn(spec(never)), child.step("x"), child.canSpawn()));
    await aborted(ctx);
  });
  l.swarm.cancel("stop");
  await settle();
  same("code on an abort signal finds the whole subtree cancelled", inListener, [null, false, { ok: false, reason: "cancelled" }]);
}

async function framesInTurn() {
  const frames = new Frames();
  const w = world({ frames, limits: { concurrency: 2 } });
  const got: string[] = [];
  await w.start(async (ctx) => {
    const use = (i: number) => ctx.spawn(spec((c) => c.withFrame(async (f) => { got.push(`${i}:${f.n}`); await w.clock.sleep(i === 1 ? 50 : 20); })))!;
    await ctx.join([1, 2, 3, 4, 5].map(use));
  });
  await w.clock.advance(100);
  same("agents get frames in the order they asked, and frames are reused", [got, frames.asked], [["1:0", "2:1", "3:1", "4:1", "5:0"], [0, 1]]);
  same("only those who had to queue have a frame_wait", w.kinds("frame_wait").map((e) => e.agentId), ["a0.3", "a0.4", "a0.5"]);
  same("frame says how long it waited, frame_released how long it was held", ["frame", "frame_released"].map((k) => w.kinds(k).map((e) => [e.agentId, e.durationMs])), [[["a0.1", 0], ["a0.2", 0], ["a0.3", 20], ["a0.4", 40], ["a0.5", 50]], [["a0.2", 20], ["a0.3", 20], ["a0.1", 50], ["a0.4", 20], ["a0.5", 20]]]);
  same("the record adds them up", [w.agent("a0.4").frameWaitMs, w.agent("a0.1").frameHeldMs], [40, 50]);
  check("every frame is disposed of when the root has ended", frames.made.every((f) => f.disposed === 1));

  const broken = new Frames((n, make) => { if (n === 0) return Promise.reject(new Error("no frame")); if (n === 1) throw new Error("at once"); return make(); });
  const b = world({ frames: broken, limits: { concurrency: 1 } });
  let outs: unknown;
  await b.start(async (ctx) => { outs = (await ctx.join([1, 2, 3].map(() => ctx.spawn(spec((c) => c.withFrame(async (f) => f.n)))!))).map((o) => (o.status === "done" ? o.result : o.status === "failed" && o.reason)); });
  same("a frame that cannot be made rejects for its agent, and the next in the queue is tried", [outs, broken.asked], [["failed: no frame", "failed: at once", 2], [0, 1, 2]]);

  // The first frame is slow: the one that arrives first still goes to whoever asked first.
  const slow = new Frames((n, make) => s.clock.sleep(n === 0 ? 100 : 10).then(make));
  const s = world({ frames: slow, limits: { concurrency: 2 } });
  const turn: string[] = [];
  await s.start(async (ctx) => { await ctx.join(["a", "b"].map((x) => ctx.spawn(spec((c) => c.withFrame(async (f) => { turn.push(`${x}${f.n}`); await s.clock.sleep(500); })))!)); });
  await s.clock.advance(1_000);
  same("the order of asking holds when frames take different times to make", turn, ["a1", "b0"]);

  const err: unknown[] = [];
  const m = world({ frames: new Frames(), limits: { concurrency: 1 } });
  await m.start(async (ctx) => {
    const h = ctx.spawn(spec((c) => c.withFrame(async () => 1)))!;
    await ctx.withFrame(async () => { err.push(await errorOf(ctx.withFrame(async () => 1)), await errorOf(ctx.join([h]))); });
    await ctx.exclusive("l", async () => { err.push(await errorOf(ctx.join([h])), await errorOf(ctx.exclusive("l", async () => 1)), await ctx.exclusive("other", async () => "nested")); });
    const waiting = ctx.join([h]);
    err.push(...(await Promise.all([errorOf(ctx.withFrame(async () => 1)), errorOf(ctx.exclusive("l", async () => 1))])));
    await waiting;
    err.push(await ctx.withFrame(async () => "free again"));
    const twice = [ctx.withFrame(async () => 1), ctx.withFrame(async () => 2)];
    err.push(await twice[0], await errorOf(twice[1]));
    await ctx.join([ctx.spawn(spec(async (c) => { err.push(await errorOf(c.withFrame(async () => 1))); return c.withFrame(never); }, { steps: 1 }, { role: "reader" }))!]);
  });
  same("misuse is a SwarmMisuse inside the task, which may go on", err.map((e) => (e instanceof SwarmMisuse && e.name === "SwarmMisuse" ? "misuse" : e)), ["misuse", "misuse", "misuse", "misuse", "nested", "misuse", "misuse", "free again", 1, "misuse", "misuse"]);
  check("or fails with it", m.agent("a0.2").status === "failed");
  const n = world();
  await n.start((ctx) => ctx.withFrame(async () => 1));
  check("withFrame without a provider is misuse", n.state.run?.outcome.status === "failed");

  // Waits that end by cancelling, and frames that arrive for somebody who has gone.
  const f3 = new Frames((_n, make) => c3.clock.sleep(100).then(make));
  const c3 = world({ frames: f3, limits: { concurrency: 1 } });
  const ends: unknown[] = [];
  await c3.start(async (ctx) => { await ctx.join([1, 2, 3].map((i) => ctx.spawn(spec(async (c) => { const e = await errorOf(c.withFrame(async (f) => ends.push(`${i}:${f.n}`))); if (e) ends.push([i, e instanceof SwarmCancelled && e.message, c3.clock.t]); })))  as AgentHandle<unknown>[]); });
  await c3.clock.advance(10);
  c3.swarm.cancel("away", "a0.1");
  c3.swarm.cancel("gone", "a0.2");
  await c3.clock.advance(200);
  same("a cancelled wait is rejected at once, and the frame made for it goes to the next", [ends, f3.asked], [[[1, "away", 1_010], [2, "gone", 1_010], "3:0"], [0]]);
  same("a wait that came to nothing still counts as waiting", c3.agent("a0.2").frameWaitMs, 10);
  const f7 = new Frames((n, make) => (n === 0 ? c7.clock.sleep(100).then(() => { throw new Error("for the first"); }) : make()));
  const c7 = world({ frames: f7, limits: { concurrency: 1 } });
  await c7.start(async (ctx) => ctx.join([1, 2].map(() => ctx.spawn(spec((c) => c.withFrame(async (f) => f.n)))!)));
  c7.swarm.cancel("away", "a0.1");
  await c7.clock.advance(100);
  same("when the frame of somebody who has gone cannot be made, the next is tried and not failed", [c7.agent("a0.1").reason, c7.agent("a0.2").status, f7.asked], ["away", "done", [0, 1]]);
  const f8 = new Frames((n, make) => (n === 0 ? never() : make()));
  const c8 = world({ frames: f8, limits: { concurrency: 2 } });
  await c8.start(async (ctx) => {
    const a = ctx.spawn(spec((c) => c.withFrame(async () => 1)))!;
    await ctx.join([a]);
    return (await ctx.join([ctx.spawn(spec((c) => c.withFrame(async (f) => f.n)))!]))[0];
  });
  c8.swarm.cancel("away", "a0.1");
  await settle();
  same("a frame that never gets made holds up nobody while there is room for another", c8.state.run?.outcome, { id: "a0", status: "done", result: { id: "a0.2", status: "done", result: 1 } });
  const lateFrames = new Frames((_n, make) => d.clock.sleep(9_000).then(make));
  const d = world({ frames: lateFrames });
  await d.start((ctx) => ctx.withFrame(never));
  d.swarm.cancel("stop");
  await settle();
  const ended = d.state.run !== undefined;
  await d.clock.advance(9_000);
  check("a frame that arrives after the run is disposed of", ended && lateFrames.made[0].disposed === 1);

  // Released and cancelled in one go: the waiter has the frame but has not begun.
  const g = world({ frames: new Frames(), limits: { concurrency: 1 }, onEvent: (e) => { if (e.kind === "frame" && e.agentId === "a0.1") g.swarm.cancel("between", "a0.1"); } });
  let began = false;
  await g.start(async (ctx) => ctx.join([ctx.spawn(spec((c) => c.withFrame(async () => { began = true; })))!]));
  check("work does not begin for an agent cancelled between its turn and its start", !began && g.agent("a0.1").reason === "between" && g.kinds("frame_released").length === 1);

  // A frame still in use by a call the task did not wait for.
  const f4 = new Frames();
  const h = world({ frames: f4, limits: { concurrency: 1 } });
  await h.start(async (ctx) => { await ctx.join([ctx.spawn(spec(async (c) => { void c.withFrame(never); void c.exclusive("l", never); await h.clock.sleep(5); }))!]); return ctx.exclusive("l", () => ctx.withFrame(async (f) => f.n)); });
  await h.clock.advance(5);
  same("what a task left in use when it returned is taken back, the frame not for reuse", [h.state.run?.outcome, f4.made[0].disposed], [{ id: "a0", status: "done", result: 1 }, 1]);

  const f5: FrameProvider<Frame> = { create: (i) => ({ n: i, disposed: 0 }), dispose: () => never() };
  const f6: FrameProvider<Frame> = { create: (i) => ({ n: i, disposed: 0 }), dispose: () => { throw new Error("x"); } };
  for (const f of [f5, f6]) { const x = world({ frames: f }); await x.start((ctx) => ctx.withFrame(async () => 1)); check("a dispose that throws or never settles holds nobody up", x.state.run?.outcome.status === "done"); }
}

async function lanes() {
  const w = world();
  const log: unknown[] = [];
  let inside = 0;
  await w.start(async (ctx) => {
    const go = (i: number, lane: string) => ctx.spawn(spec(async (c) => {
      const e = await errorOf(c.exclusive(lane, async () => { inside += lane === "m" ? 1 : 0; log.push([i, inside, w.clock.t - 1_000]); await w.clock.sleep(10); inside -= lane === "m" ? 1 : 0; if (i === 1) throw new Error("inside"); }));
      if (e) log.push([i, e.message, e instanceof SwarmCancelled]);
    }))!;
    await ctx.join([go(1, "m"), go(2, "m"), go(3, "m"), go(4, "m"), go(5, "__proto__")]);
  });
  w.swarm.cancel("out", "a0.3");
  await w.clock.advance(100);
  same("one at a time, in order, past a waiter that was cancelled and a use that threw; another lane is another matter", log, [[1, 1, 0], [5, 1, 0], [3, "out", true], [2, 1, 10], [1, "inside", false], [4, 1, 20]]);
}

async function observations() {
  const w = world();
  const a: unknown[] = [];
  await w.start(async (ctx) => {
    a.push(ctx.observe("k", "1"), ctx.observe("k", "1"), ctx.observe("j", ""), ctx.observe("k", "2"));
    await ctx.join([ctx.spawn(spec(async (c) => { await w.clock.sleep(5); a.push(c.observe("k", "1"), c.observe("k", "2"), c.observe("k", "3"), c.observe("__proto__", "p")); }))!]);
    a.push(ctx.observe("x".repeat(201), "v"), ctx.observe("k", "v".repeat(2_001)), ctx.observe(1 as never, "v"), ctx.observe("k", null as never), ctx.observe("x".repeat(200), "v".repeat(2_000)));
  });
  await w.clock.advance(5);
  same("first, same, conflict and refused", a, ["first", "same", "first", "conflict", "same", "conflict", "conflict", "first", "refused", "refused", "refused", "refused", "first"]);
  same("the first value stays, with everyone who gave it, in the order keys appeared", w.swarm.observations().slice(0, 3), [{ key: "k", value: "1", agents: ["a0", "a0.1"] }, { key: "j", value: "", agents: ["a0"] }, { key: "__proto__", value: "p", agents: ["a0.1"] }]);
  same("each other value is one conflict with both sources", w.state.run?.record.conflicts, [{ key: "k", first: { agentId: "a0", value: "1" }, second: { agentId: "a0", value: "2" }, at: 1_000 }, { key: "k", first: { agentId: "a0", value: "1" }, second: { agentId: "a0.1", value: "3" }, at: 1_005 }]);
  same("and one event", w.kinds("conflict").map((e) => [e.agentId, e.label]), [["a0", "k"], ["a0.1", "k"]]);
}

async function reporting() {
  const records: SwarmRecord[] = [];
  const w = world({ onRecord: (r) => { records.push(structuredClone(r)); r.agents.length = 0; r.limits.budget.steps = 0; throw new Error("listener"); }, onEvent: (e) => { if (e.data) e.data.reason = "changed"; return Promise.reject(new Error("async listener")) as never; } });
  let current: unknown;
  await w.start(async (ctx) => {
    await w.clock.sleep(7);
    ctx.step("s".repeat(300), { ok: false, durationMs: 12 });
    current = w.agent("a0").current?.length;
    ctx.step({ toString: () => { throw new Error("x"); } } as never, { ok: "yes", durationMs: NaN } as never);
    ctx.step("last", null as never);
    current = [current, w.agent("a0").current];
    await ctx.join([ctx.spawn(spec(async () => 1, { steps: 3 }, { goal: "g".repeat(150), area: "here", role: "reader" }))!]);
  });
  await w.clock.advance(7);
  check("seq rises by one over the whole run, and t is the clock", w.events.every((e, i) => e.seq === i + 1 && e.swarmId === "s" && e.t === (i === 0 ? 1_000 : 1_007)));
  same("the events of a small run", w.events.map((e) => [e.kind, e.agentId, e.parentId]), [["spawned", "a0", null], ["step", "a0", null], ["step", "a0", null], ["step", "a0", null], ["spawned", "a0.1", "a0"], ["ended", "a0.1", "a0"], ["ended", "a0", null]]);
  same("a step event has the label, cut, ok and the duration, and nothing unsound", w.kinds("step").map((e) => [e.label, e.ok, e.durationMs]), [["s".repeat(120), false, 12], ["", undefined, undefined], ["last", undefined, undefined]]);
  check("spawned has the goal, the role, the depth and the steps", (({ label, data }) => label === "g".repeat(120) && data?.role === "reader" && data.depth === 1 && data.steps === 3)(w.kinds("spawned")[1]));
  same("the current step is there while the agent runs and gone after", [current, w.agent("a0").current], [[120, "last"], undefined]);
  same("onRecord is called after every spawn and every end", records.map((r) => r.agents.map((a) => a.status).join()), ["running", "running,running", "running,done", "done,done"]);
  const r = w.swarm.record();
  check("listeners that throw, reject or change their copy change nothing", r.agents.length === 2 && r.limits.budget.steps === 800 && w.state.run?.outcome.status === "done");
  same("the whole record of an agent", r.agents[1], { id: "a0.1", swarmId: "s", parentId: "a0", role: "reader", goal: "g".repeat(150), area: "here", depth: 1, status: "done", budget: { steps: 3, modelCalls: 0, tokens: 225, wallClockMs: 119_993 }, spent: { steps: 0, modelCalls: 0, tokens: 0 }, returned: { steps: 3, modelCalls: 0, tokens: 225 }, startedAt: 1_007, endedAt: 1_007, deadlineAt: 121_000, frameWaitMs: 0, frameHeldMs: 0, children: [] });
  same("the run has its start and end", [r.id, r.startedAt, r.endedAt], ["s", 1_000, 1_007]);

  const trail: string[] = [];
  const e2 = world({ onRecord: (x) => trail.push(x.agents.map((a) => a.status).join()) });
  await e2.start(async (ctx) => { ctx.spawn(spec(aborted)); return 1; });
  same("each copy shows the run as it was at that point, also when two agents end together", trail, ["running", "running,running", "running,stopped", "done,stopped"]);

  // Calls back into the swarm from its listeners.
  const nested: unknown[] = [];
  let self!: Ctx;
  const again = world({ onEvent: (e) => { if (e.kind === "step" && e.label === "1") nested.push(self.step("2"), self.remaining().steps, self.spawn(spec(async () => 1, { steps: 0 }))?.id); nested.push(e.seq); } });
  await again.start(async (ctx) => { self = ctx; ctx.step("1"); });
  same("an operation called again from inside onEvent is done at once and told afterwards, in order", nested, [1, true, 798, "a0.1", 2, 3, 4, 5, 6]);
  const order: number[] = [];
  const c = world({ onEvent: (e) => { if (e.kind === "step") c.swarm.cancel("from onEvent", "a0.1"); if (e.kind === "ended") c.swarm.cancel("again"); order.push(e.seq); } });
  let inner: unknown;
  await c.start(async (ctx) => { inner = await ctx.join([ctx.spawn(spec(async (x) => { ctx.step("go"); return x.step("no"); }, { steps: 2 }))!]); });
  same("a cancel from inside onEvent holds from then on", inner, [{ id: "a0.1", status: "stopped", reason: "from onEvent", result: false }]);
  check("events reach the listener in order, also when it calls back", order.every((s, i) => s === i + 1) && order.length === c.events.length);
  const d = world({ onRecord: (r2) => { if (r2.agents.length === 2) d.swarm.cancel("from onRecord"); } });
  await d.start(async (ctx) => { const h = ctx.spawn(spec(async (x) => x.signal.aborted)); return h?.id; });
  same("a cancel from inside onRecord finds the agent that was just spawned", [d.state.run?.outcome, d.agent("a0.1").reason], [{ id: "a0", status: "stopped", reason: "from onRecord", result: "a0.1" }, "from onRecord"]);
}

function handoff() {
  const limits: SwarmLimits = DEFAULT_SWARM_LIMITS;
  const base: HandoffInput = { items: [], remaining: { steps: 300, modelCalls: 10, tokens: 1_000, wallClockMs: 777 }, depth: 0, role: "explorer", limits, agents: 1 };
  const plan = (est: number[], over: Partial<HandoffInput> = {}) => {
    const p = planHandoff({ ...base, items: est.map((estimateSteps, i) => ({ key: `i${i}`, estimateSteps })), ...over });
    const keys = (items: { key: string }[]) => items.map((i) => i.key.slice(1)).join("");
    return [keys(p.keep), p.give.map((g) => [keys(g.items), ...Object.values(g.budget)]), keys(p.backlog), p.why];
  };
  same("fewer than two items", [plan([]), plan([50])], [["", [], "", "nothing to split"], ["0", [], "", "nothing to split"]]);
  same("a role that does not spawn", plan([50, 50], { role: "verifier", depth: 3 }), ["01", [], "", "this role does not spawn"]);
  same("the depth limit, at its boundary", [plan([50, 50], { depth: 3, agents: 12 }), plan([20, 20], { depth: 2 })[3]], [["01", [], "", "depth limit"], "split"]);
  same("the agent limit, at its boundary", [plan([50, 50], { agents: 12 }), plan([20, 20], { agents: 11 })[3]], [["01", [], "", "agent limit"], "split"]);
  same("groups close at the smallest estimate, and a short last group joins the one before", plan([5, 10, 10, 19, 1, 20, 3]), ["0", [["12", 30, 1, 100, 777], ["34", 30, 1, 100, 777], ["56", 35, 1, 116, 777]], "", "split"]);
  same("a short group with none before it is kept", plan([5, 10, 9]), ["012", [], "", "nothing worth an agent of its own"]);
  same("another smallest estimate", plan([5, 3, 3], { minStepsPerAgent: 3 }), ["0", [["1", 5, 0, 16, 777], ["2", 5, 0, 16, 777]], "", "split"]);
  const tight = (steps: number) => plan([7, 21, 21], { remaining: { ...base.remaining, steps } });
  same("the budget arithmetic at its boundary: 32 for each group and 11 kept", [tight(75), tight(74), tight(43), tight(42)], [
    ["0", [["1", 32, 4, 426, 777], ["2", 32, 4, 426, 777]], "", "split"], ["0", [["1", 32, 4, 432, 777]], "2", "split"], ["0", [["1", 32, 7, 744, 777]], "2", "split"], ["0", [], "12", "no budget for a split"]]);
  same("a smaller group after one that does not fit is still given", plan([1, 300, 20]), ["0", [["2", 30, 1, 100, 777]], "1", "split"]);
  same("no more groups than agent slots, the gifts counted", plan([1, 20, 20, 20], { agents: 10 }).slice(2), ["3", "split"]);
  same("no more groups than frames", plan([1, 20, 20, 20], { limits: { ...limits, concurrency: 2 } }).slice(2), ["3", "split"]);
  const bad = [NaN, -1, 1.5, "3"].every((e) => { try { planHandoff({ ...base, items: [{ key: "a", estimateSteps: e as number }] }); return false; } catch (x) { return x instanceof RangeError; } });
  check("an estimate that is not a whole number of at least 0 throws", bad);
  const items = [{ key: "a", estimateSteps: 20 }, { key: "b", estimateSteps: 20 }];
  const input = structuredClone({ ...base, items });
  check("the same input gives the same plan and is not changed", show(planHandoff(input)) === show(planHandoff(input)) && show(input) === show({ ...base, items }));
  same("no steps at all", plan([0, 0], { minStepsPerAgent: 0, remaining: { ...base.remaining, steps: 0 } }), ["0", [["1", 0, 0, 0, 777]], "", "split"]);
}

// ── Seeded schedules ──

/** mulberry32: small, and the same everywhere. */
function randomOf(seed: number) {
  let a = seed;
  const next = () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32;
  };
  const int = (n: number) => Math.floor(next() * n);
  return { int, chance: (p: number) => next() < p, pick: <T>(list: readonly T[]) => list[int(list.length)] };
}

/** One generated run. Returns the broken properties, and the run as a text to compare with a second one. */
async function schedule(seed: number): Promise<{ broken: string[]; trace: string; agents: number }> {
  const rnd = randomOf(seed);
  const broken: string[] = [];
  const must = (ok: boolean, what: string) => { if (!ok && broken.length < 5) broken.push(what); };
  const limits = { concurrency: 1 + rnd.int(3), maxAgents: 1 + rnd.int(14), maxDepth: rnd.int(4), graceMs: rnd.int(60), budget: { steps: rnd.int(120), modelCalls: rnd.int(12), tokens: rnd.int(900), wallClockMs: 1 + rnd.int(500) } };
  const contexts = new Map<string, Ctx>();
  const inUse = new Map<Frame, string>();
  const inLane = new Map<string, string>();
  const first = new Map<string, string>();
  const others = new Set<string>();
  const lastLeft = new Map<string, number>();
  let spawnCalls = 0;

  const frames = new Frames((n, make) => {
    const ms = rnd.int(15);
    if (rnd.chance(0.1)) return w.clock.sleep(ms).then(() => { throw new Error(`frame ${n}`); });
    return rnd.chance(0.5) ? make() : w.clock.sleep(ms).then(make);
  });
  /** Property 1, for the whole tree, from the record and what the contexts say they have left. */
  const account = () => {
    const agents = w.swarm.record().agents;
    const byId = new Map(agents.map((a) => [a.id, a]));
    for (const d of ["steps", "modelCalls", "tokens"] as const) {
      must(agents.reduce((n, a) => n + a.spent[d], 0) <= limits.budget[d], `1: the run spent more ${d} than the root had`);
      for (const a of agents) {
        const ctx = contexts.get(a.id);
        if (!ctx) continue;
        const children = a.children.map((id) => byId.get(id)!);
        const out = children.reduce((n, c) => n + c.budget[d] - (c.returned?.[d] ?? 0), 0);
        const left = ctx.remaining()[d] + (a.returned?.[d] ?? 0);
        must(a.spent[d] + out + left === a.budget[d], `1: ${a.id} ${d}: ${a.spent[d]} + ${out} + ${left} is not ${a.budget[d]}`);
        must(left >= 0, `1: ${a.id} owes ${d}`);
        if (a.parentId === null) lastLeft.set(d, left);
      }
    }
    must(agents.length <= limits.maxAgents && agents.every((a) => a.depth <= limits.maxDepth || a.depth === 0), "2: too many agents or too deep");
  };
  const w = world({
    limits, frames,
    onEvent: () => { account(); if (rnd.chance(0.01)) w.swarm.cancel("from onEvent", rnd.chance(0.5) ? undefined : "a0.1"); },
    onRecord: (r) => { account(); r.agents.forEach((a) => { a.budget.steps = -1; a.children.push("x"); }); r.refusals.length = 0; },
  });
  const odd = [-1, 1.5, NaN, "4", null, undefined, {}];

  const task = (root: boolean) => async (ctx: Ctx): Promise<unknown> => {
    contexts.set(ctx.id, ctx);
    const heeds = rnd.chance(0.7);
    const nap = (ms: number) => (heeds ? Promise.race([w.clock.sleep(ms), aborted(ctx)]) : w.clock.sleep(ms));
    const handles: AgentHandle<unknown>[] = [];
    const tolerant = async (p: Promise<unknown>) => { const e = await errorOf(p); if (e && rnd.chance(0.3)) throw e; };
    for (let n = (root ? 6 : 2) + rnd.int(8); n > 0 && !(heeds && ctx.signal.aborted); n--) {
      const before = ctx.remaining();
      const aborting = ctx.signal.aborted;
      switch (rnd.int(9)) {
        case 0: case 1: must(ctx.step("s") === (!aborting && before.steps >= 1 && before.wallClockMs > 0), "1: step"); break;
        case 2: {
          const cost = { modelCalls: rnd.chance(0.1) ? (rnd.pick(odd) as number) : rnd.int(3), tokens: rnd.int(60) };
          const fits = (cost.modelCalls === undefined || (Number.isInteger(cost.modelCalls) && cost.modelCalls >= 0 && cost.modelCalls <= before.modelCalls)) && cost.tokens <= before.tokens;
          must(ctx.charge(cost) === (fits && !aborting && before.wallClockMs > 0 && ROLE_PROFILES[ctx.role].models), "1: charge");
          break;
        }
        case 3: case 4: for (let k = 1 + rnd.int(3); k > 0; k--) {
          const steps = rnd.chance(0.05) ? (rnd.pick(odd) as number) : rnd.int(25);
          const child = spec(task(false), { steps, ...(rnd.chance(0.3) ? { wallClockMs: rnd.int(200) } : {}), ...(rnd.chance(0.2) ? { tokens: rnd.int(100) } : {}) }, { role: rnd.pick(["explorer", "explorer", "planner", "verifier", "reader", "coordinator"]) });
          const can = ctx.canSpawn(child.budget);
          spawnCalls += 1;
          const at = ctx.remaining();
          const h = ctx.spawn(child);
          must(can.ok === (h !== null), "3: canSpawn and spawn disagree");
          if (!h) must(show(at) === show(ctx.remaining()), "1: a refused spawn cost something");
          if (h) { must(h.id === `${ctx.id}.${handles.length + 1}`, "6: id out of order"); handles.push(h); }
        } break;
        case 5: {
          const some = handles.filter(() => rnd.chance(0.7)).reverse();
          const out = await ctx.join(some);
          must(show(out.map((o) => o.id)) === show(some.map((h) => h.id)), "6: join out of order");
          break;
        }
        case 6: if (rnd.chance(0.9) || !handles.length) await tolerant(ctx.withFrame(async (f) => {
          must(!inUse.has(f) && !f.disposed, "2: a frame with two agents, or handed on after it was revoked");
          must(![...inUse].some(([g, id]) => id === ctx.id && !g.disposed), "2: an agent with two frames");
          inUse.set(f, ctx.id);
          must([...inUse.keys()].filter((g) => !g.disposed).length <= limits.concurrency, "2: too many frames in use");
          if (handles.length) must((await errorOf(ctx.join(handles))) instanceof Error, "4: joined with a frame");
          if (rnd.chance(0.06)) await never();
          await nap(rnd.int(30));
          inUse.delete(f);
        })); else void ctx.withFrame(async () => {}); break;
        case 7: {
          const lane = rnd.pick(["x", "y"]);
          await tolerant(ctx.exclusive(lane, async () => {
            const other = inLane.get(lane);
            must(other === undefined || w.agent(other).status !== "running", "2: a lane with two agents");
            inLane.set(lane, ctx.id);
            if (rnd.chance(0.04)) await never();
            await nap(rnd.int(20));
            if (inLane.get(lane) === ctx.id) inLane.delete(lane);
          }));
          break;
        }
        default: {
          const key = `k${rnd.int(4)}`, value = `v${rnd.int(3)}`;
          const known = first.get(key);
          const closed = aborting || before.wallClockMs === 0;
          const got = ctx.observe(key, value);
          const want = closed ? "refused" : known === undefined ? "first" : known === value ? "same" : "conflict";
          must(got === want, `7: ${got} instead of ${want}`);
          if (got === "first") first.set(key, value);
          if (got === "conflict") others.add(`${key} ${value}`);
        }
      }
      account();
      if (rnd.chance(0.6)) await nap(rnd.int(25));
    }
    if (rnd.chance(0.06)) return never();
    if (rnd.chance(0.12)) throw new Error("gives up");
    if (rnd.chance(0.5) && handles.length) return (await ctx.join(handles)).length;
    return ctx.id;
  };
  for (let n = rnd.int(3); n > 0; n--) w.clock.api.set(() => w.swarm.cancel("person", rnd.pick([undefined, "a0.1", "a0.2", "a0.1.1", "nobody"])), rnd.int(400));
  await w.start(task(true), { role: rnd.pick(["explorer", "explorer", "coordinator", "planner"]) });
  const latest = 1_000 + limits.budget.wallClockMs + limits.graceMs;
  await w.clock.advance(latest - w.clock.t);
  const run = w.state.run;
  must(run !== undefined && w.state.at! <= latest, "5: run did not resolve in time");
  if (!run) return { broken, trace: "", agents: 0 };
  account();
  const { record } = run;
  must(w.clock.pending >= 0 && record.agents.every((a) => a.status !== "running" && a.endedAt !== undefined), "3: an agent still runs");
  must(record.agents.every((a) => w.kinds("ended", a.id).length === 1 && w.kinds("ended", a.id)[0].data?.status === a.status), "3: an agent ended twice or never");
  must(record.agents.length - 1 + w.swarm.record().refusals.length === spawnCalls, "3: a spawn call was lost");
  must(w.events.every((e, i) => e.seq === i + 1), "6: events out of order");
  must(record.agents.every((a) => { const own = w.events.filter((e) => e.agentId === a.id && e.kind !== "refused"); return own.at(-1)?.kind === "ended"; }), "3: an event after the end");
  must(record.agents.every((a) => w.kinds("frame", a.id).length === w.kinds("frame_released", a.id).length), "4: a frame was not released");
  must(frames.peak <= limits.concurrency && frames.asked.every((n, i) => n === i), "2: too many frames alive");
  const all = w.swarm.observations();
  must(all.length === first.size && all.every((o) => first.get(o.key) === o.value), "7: a first value was replaced");
  must(record.conflicts.length === others.size && record.conflicts.every((c) => c.first.value === first.get(c.key) && others.has(`${c.key} ${c.second.value}`)), "7: a conflict is missing or double");
  const text = show([w.swarm.record(), all]);
  const copy = w.swarm.record();
  copy.agents.forEach((a) => { a.spent.steps = -5; if (a.returned) a.returned.steps = -5; a.status = "running"; a.children.length = 0; });
  copy.conflicts.forEach((c) => { c.first.value = "x"; });
  copy.refusals.forEach((r) => { r.goal = "x"; });
  copy.limits.budget.steps = -1;
  all.forEach((o) => { o.value = "x"; o.agents.length = 0; });
  run.outcome.id = "x";
  must(show([w.swarm.record(), w.swarm.observations()]) === text, "8: a copy was not a copy");
  const trace = show([record, w.events]);
  await w.clock.advance(1_000);
  must(frames.made.every((f) => f.disposed === 1), "4: a frame was not disposed of, or twice");
  must(w.clock.pending === 0, "4: a timer was left behind");
  must(show(w.swarm.record().agents) === show(record.agents), "5: something changed after the end");
  return { broken, trace, agents: record.agents.length };
}

async function schedules() {
  const runs = 400;
  const broken: string[] = [];
  let agents = 0, different = 0;
  const statuses = new Set<string>();
  for (let seed = 1; seed <= runs; seed++) {
    const r = await schedule(seed);
    agents += r.agents;
    for (const m of r.trace.matchAll(/"reason":"([^"]{0,30})/g)) statuses.add(m[1]);
    broken.push(...r.broken.map((b) => `seed ${seed}: ${b}`));
    if (seed % 4 === 0 && (await schedule(seed)).trace !== r.trace) different += 1;
  }
  for (let p = 1; p <= 8; p++) {
    const of = broken.filter((b) => b.includes(`: ${p}: `));
    check(`property ${p} holds in ${runs} seeded schedules`, of.length === 0, `${of.length} broken, first ${of[0]}`);
  }
  check("the same schedule gives the same record and the same events", different === 0, `${different} differ`);
  const wanted = ["budget: time", "no end in time", "parent ended", "person", "from onEvent", "failed: gives up", "role", "depth", "agents", "budget", "cancelled"];
  check("the schedules are mixed enough to mean something", agents > runs * 2 && wanted.every((r) => statuses.has(r)), `${agents} agents, missing ${wanted.filter((r) => !statuses.has(r))}`);
}

(async () => {
  await limitsAndStart();
  await budgets();
  await spawning();
  await endings();
  await time();
  await cancelling();
  await framesInTurn();
  await lanes();
  await observations();
  await reporting();
  handoff();
  await schedules();
  await settle();
  check("no rejection was left unhandled", unhandled.length === 0, unhandled[0]);
  console.log(failed ? `\n${failed} check(s) failed` : "\nAll checks passed");
  process.exit(failed ? 1 : 0);
})();
