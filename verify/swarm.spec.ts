/**
 * The core of the swarm runtime (no browser, no key, no real time). Run from synforma/:
 *   npx --yes tsx@4 verify/swarm.spec.ts
 * Every case runs on a manual clock whose timers fire only when the case advances it. Verifies each rule of the
 * brief: budgets and deadlines, spawning and its refusals, ending and cancelling, tasks that never end, frames,
 * lanes, observations, the handoff rule, the events and the record; then runs generated trees of tasks from a
 * seeded generator and checks the eight properties after each. The last property of all is this design's own: the
 * log folded again gives the same state and the same events.
 */
import {
  DEFAULT_SWARM_LIMITS,
  planHandoff,
  ROLE_PROFILES,
  Swarm,
  SwarmCancelled,
  SwarmMisuse,
  type AgentBudget,
  type AgentContext,
  type AgentEvent,
  type AgentHandle,
  type AgentOutcome,
  type AgentRecord,
  type AgentRole,
  type AgentSpec,
  type FrameProvider,
  type HandoffInput,
  type SwarmLimits,
  type SwarmRecord,
} from "../lib/synforma/swarm/index";
import { emptyState, recordOf, replay, type Fact, type State } from "../lib/synforma/swarm/log";

let failed = 0;
let count = 0;
function check(name: string, ok: boolean, detail: unknown = "") {
  count += 1;
  const text = typeof detail === "string" ? detail : JSON.stringify(detail);
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${!ok && text ? ` — ${text}` : ""}`);
  if (!ok) failed += 1;
}
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

// Nothing a task does may reach the process.
const strays: string[] = [];
process.on("unhandledRejection", (e) => strays.push(String(e)));

// ── A clock that moves when it is told to ──
/** Lets every microtask that can run, run. */
const flush = () => new Promise<void>((r) => setImmediate(r));
class Clock {
  t = 1_000;
  private next = 1;
  private waiting = new Map<number, { due: number; fn: () => void }>();
  delays: number[] = [];
  now = () => this.t;
  timers = {
    set: (fn: () => void, ms: number) => {
      this.delays.push(ms);
      this.waiting.set(this.next, { due: this.t + ms, fn });
      return this.next++;
    },
    clear: (h: unknown) => void this.waiting.delete(h as number),
  };
  get pending() { return this.waiting.size; }
  sleep = (ms: number) => new Promise<void>((r) => void this.timers.set(r, ms));
  async advance(ms: number) {
    const end = this.t + ms;
    await flush();
    for (;;) {
      const due = [...this.waiting].filter(([, w]) => w.due <= end).sort((a, b) => a[1].due - b[1].due || a[0] - b[0])[0];
      if (!due) break;
      this.waiting.delete(due[0]);
      this.t = Math.max(this.t, due[1].due);
      due[1].fn();
      await flush();
    }
    this.t = end;
    await flush();
  }
}

interface Frame { n: number }
class Frames implements FrameProvider<Frame> {
  created: number[] = [];
  disposed: number[] = [];
  most = 0;
  constructor(private make: (n: number) => Promise<Frame> | Frame = (n) => ({ n })) {}
  create(n: number) {
    this.created.push(n);
    this.most = Math.max(this.most, this.created.length - this.disposed.length);
    return this.make(n);
  }
  dispose(f: Frame) { this.disposed.push(f.n); }
}

type Ctx = AgentContext;
type Task = (ctx: Ctx) => unknown;
type Limits = ConstructorParameters<typeof Swarm>[0]["limits"];
const spec = (role: AgentRole, steps: number, task: Task, more: Record<string, unknown> = {}) =>
  ({ role, goal: `${role} work`, task, ...more, budget: { steps, ...(more.budget as object) } }) as unknown as AgentSpec<never>;
const never = () => new Promise<never>(() => {});

function world(limits: Limits = {}, more: { frames?: Frames | null; onEvent?: (e: AgentEvent, s: Swarm<Frame>) => void; onRecord?: (r: SwarmRecord, s: Swarm<Frame>) => void } = {}) {
  const clock = new Clock();
  const frames = more.frames === undefined ? new Frames() : more.frames;
  const events: AgentEvent[] = [];
  const records: SwarmRecord[] = [];
  const swarm: Swarm<Frame> = new Swarm<Frame>({
    id: "s", limits, frames: frames ?? undefined, now: clock.now, timers: clock.timers,
    onEvent: (e) => { events.push(e); return more.onEvent?.(e, swarm); },
    onRecord: (r) => { records.push(r); return more.onRecord?.(r, swarm); },
  });
  type End = { outcome: AgentOutcome<unknown>; record: SwarmRecord };
  const out: { end?: End; at?: number } = {};
  /** Starts the root; `w.out.end` is there once run has resolved. */
  const start = (task: Task, root: Record<string, unknown> = {}) => {
    void swarm.run({ role: "explorer", goal: "root", task, ...root } as never).then((end) => { out.end = end as End; out.at = clock.t; });
  };
  const run = async (task: Task, ms = 0, root: Record<string, unknown> = {}) => {
    start(task, root);
    await clock.advance(ms);
    return out.end as End;
  };
  const rec = (id: string) => swarm.record().agents.find((a) => a.id === id) as AgentRecord;
  const kinds = (kind: string) => events.filter((e) => e.kind === kind);
  return { clock, frames: frames as Frames, events, records, swarm, start, run, out, rec, kinds };
}
const throwsRange = (fn: () => unknown) => { try { fn(); return false; } catch (e) { return e instanceof RangeError; } };
const caught = async (p: Promise<unknown>): Promise<unknown> => p.then(() => undefined, (e) => e);

// ── Limits and vocabulary ──
async function limitsAndRoles() {
  const make = (limits: unknown) => () => new Swarm({ id: "x", limits: limits as Limits });
  const merged = new Swarm({ id: "x", limits: { concurrency: 2, budget: { tokens: 5 } } }).record().limits;
  check("limits override single values, the budget value by value", same(merged, { ...DEFAULT_SWARM_LIMITS, concurrency: 2, budget: { ...DEFAULT_SWARM_LIMITS.budget, tokens: 5 } }), merged);
  check("the defaults are the brief's", same(DEFAULT_SWARM_LIMITS, { concurrency: 4, maxAgents: 12, maxDepth: 3, budget: { steps: 800, modelCalls: 24, tokens: 60000, wallClockMs: 120000 }, graceMs: 2000 }));
  const bad: unknown[] = [{ concurrency: 0 }, { maxAgents: 0 }, { budget: { wallClockMs: 0 } }, { maxDepth: -1 }, { graceMs: 1.5 }, { budget: { steps: -1 } }, { budget: { tokens: NaN } }, { budget: { modelCalls: Infinity } }, { budget: { steps: 2 ** 53 } }, { concurrency: "2" }, { maxAgents: null }];
  for (const b of bad) check(`the constructor refuses ${JSON.stringify(b)} with a RangeError`, throwsRange(make(b)));
  check("zero is a limit where the brief allows it", !throwsRange(make({ maxDepth: 0, graceMs: 0, budget: { steps: 0, modelCalls: 0, tokens: 0 } })));
  const w = world();
  await w.run((ctx) => { (ROLE_PROFILES.reader as { spawn: boolean }).spawn = true; return ctx.id; });
  check("no task can widen a role", !ROLE_PROFILES.reader.spawn);
  const roles = Object.entries(ROLE_PROFILES).map(([r, p]) => `${r}:${+p.frame}${+p.models}${+p.spawn}`).join(" ");
  check("the roles may do what the brief says", roles === "coordinator:001 explorer:111 verifier:110 planner:011 reader:010", roles);
}

// ── How an agent ends ──
async function endings() {
  const value = { n: 1 };
  let w = world();
  let end = await w.run(async () => value);
  check("a task that returns is done, with its result", end.outcome.status === "done" && end.outcome.result === value);
  check("the record of a run has its end and nobody running", end.record.endedAt === w.clock.t && end.record.agents.every((a) => a.status === "done") && end.record.cancelled === undefined);
  check("no timer is left behind", w.clock.pending === 0);
  check("a second run rejects with a RangeError", (await caught(w.swarm.run({ role: "reader", goal: "", task: async () => 1 }))) instanceof RangeError);
  end = await world().run(() => 7);
  check("a value that is not a promise is a result", same(end.outcome, { id: "a0", status: "done", result: 7 }), end.outcome);

  const thrown: [string, Task, string][] = [
    ["throws at once", () => { throw new Error("now"); }, "failed: now"],
    ["rejects", async () => { throw new Error("x".repeat(300)); }, `failed: ${"x".repeat(200)}`],
    ["throws a text", () => { throw "plain"; }, "failed: plain"],
    ["throws nothing", () => { throw undefined; }, "failed: no message"],
    ["throws something that throws when read", () => { throw { get message() { throw new Error("trap"); } }; }, "failed: no message"],
    ["returns a thenable that throws", () => ({ then() { throw new Error("then"); } }), "failed: then"],
  ];
  for (const [name, task, reason] of thrown) {
    end = await world().run(task);
    check(`a task that ${name} has failed`, same(end?.outcome, { id: "a0", status: "failed", reason }), end?.outcome);
  }
  end = await world().run(undefined as unknown as Task);
  check("a task that is no function is its agent's failure", end.outcome.status === "failed");

  // The order of join, and children that fail.
  w = world();
  end = await w.run(async (ctx) => {
    const hs = [30, 10, 20].map((ms, i) => ctx.spawn(spec("reader", 1, async () => { await w.clock.sleep(ms); if (i === 1) throw new Error("no"); return ms; })) as AgentHandle<unknown>);
    return ctx.join([hs[2], hs[0], hs[1], hs[2]]);
  }, 50);
  check("join answers in the order asked, whatever ended first, and does not reject", same(end.outcome.status === "done" && end.outcome.result, [
    { id: "a0.3", status: "done", result: 20 }, { id: "a0.1", status: "done", result: 30 }, { id: "a0.2", status: "failed", reason: "failed: no" }, { id: "a0.3", status: "done", result: 20 }]), end.outcome);
  w = world();
  end = await w.run(async (ctx) => {
    const h = ctx.spawn(spec("reader", 1, async () => 1));
    return [await ctx.join([]), await caught(ctx.join([h, null] as never)), await caught(ctx.join(null as never)), await caught(ctx.join([{ id: "a0" }] as never))].map((x) => x instanceof SwarmMisuse || same(x, []));
  });
  check("join of nothing is nothing; of something that is not this agent's child, misuse", same(end.outcome.status === "done" && end.outcome.result, [true, true, true, true]), end.outcome);

  // Children nobody joined.
  w = world();
  w.start(async (ctx) => {
    ctx.spawn(spec("explorer", 9, async (c) => { c.spawn(spec("reader", 1, async (g) => { await w.clock.sleep(100); return g.step("late"); })); await w.clock.sleep(50); return "partial"; }));
    await w.clock.sleep(10);
    return "mine";
  });
  await w.clock.advance(20);
  check("run does not resolve while a child lives", w.out.end === undefined && w.rec("a0").status === "running" && w.rec("a0").endedAt === undefined);
  await w.clock.advance(100);
  const ids = w.out.end!.record.agents.map((a) => `${a.id} ${a.status} ${a.reason ?? ""} ${a.endedAt! - 1000}`);
  check("children that were not joined are cancelled and waited for", same(ids, ["a0 done  100", "a0.1 stopped parent ended 100", "a0.1.1 stopped parent ended 100"]), ids);

  // A parent cancelled after its task returned, while its child still lives.
  w = world();
  w.start(async (ctx) => { ctx.spawn(spec("reader", 1, () => w.clock.sleep(100))); return "mine"; });
  await w.clock.advance(5);
  w.swarm.cancel("stop");
  await w.clock.advance(200);
  check("an agent cancelled before it ended is stopped, and keeps its result", same(w.out.end!.outcome, { id: "a0", status: "stopped", reason: "stop", result: "mine" }), w.out.end!.outcome);

  // The context used by code that outlived its task.
  w = world();
  let late!: Ctx;
  await w.run(async (ctx) => { late = ctx; return 1; });
  const before = JSON.stringify(w.swarm.record());
  const answers = [late.step("x"), late.charge({ tokens: 1 }), late.observe("k", "v"), late.canSpawn({ steps: 1 })];
  check("an ended agent is refused everything", same(answers, [false, false, "refused", { ok: false, reason: "ended" }]), answers);
  const noted = (w.swarm as unknown as { facts: Fact[] }).facts.length;
  check("a join of nothing is still answered, and noted nowhere", same(await late.join([]), []) && (w.swarm as unknown as { facts: Fact[] }).facts.length === noted);
  check("none of it changes the record", JSON.stringify(w.swarm.record()) === before && late.remaining().steps === 0);
  check("its waits are rejected", (await caught(late.withFrame(async () => 1))) instanceof SwarmCancelled && (await caught(late.exclusive("l", async () => 1))) instanceof SwarmCancelled);
  check("its spawn is a recorded refusal", late.spawn(spec("reader", 1, never)) === null && same(w.swarm.record().refusals.map((r) => [r.agentId, r.reason]), [["a0", "ended"]]));
  w = world();
  let asked: unknown;
  await w.run(async (ctx) => { ctx.spawn(spec("reader", 1, () => w.clock.sleep(20))); void Promise.resolve().then(async () => { await w.clock.sleep(5); asked = [ctx.step("x"), ctx.canSpawn({ steps: 1 })]; }); return 1; }, 50);
  check("a task that is over does nothing more, even while a child still lives", same(asked, [false, { ok: false, reason: "ended" }]), asked);
}

// ── Budgets ──
async function budgets() {
  const small: Limits = { budget: { steps: 10, modelCalls: 4, tokens: 100, wallClockMs: 1000 } };
  let w = world(small);
  let seen: unknown[] = [];
  await w.run((ctx) => { for (let i = 0; i < 12; i++) seen.push(ctx.step(`s${i}`)); });
  check("steps end exactly at the budget", same(seen, [...Array(10).fill(true), false, false]) && w.rec("a0").spent.steps === 10);
  check("and the refusal is recorded once", same(w.kinds("budget").map((e) => [e.agentId, e.data]), [["a0", { dimension: "steps" }]]));

  w = world(small);
  seen = [];
  await w.run((ctx) => {
    seen.push(ctx.charge({ modelCalls: 4, tokens: 99 }), ctx.charge({ tokens: 2 }), ctx.charge({ tokens: 1 }), ctx.charge({ tokens: 1 }), ctx.charge({ modelCalls: 1 }), ctx.charge({}));
    return seen.push(ctx.remaining());
  });
  check("calls and tokens end exactly at the budget", same(seen, [true, false, true, false, false, true, { steps: 10, modelCalls: 0, tokens: 0, wallClockMs: 1000 }]), seen);
  check("one budget event for each dimension", same(w.kinds("budget").map((e) => e.data?.dimension), ["tokens", "modelCalls"]));
  w = world(small);
  seen = [];
  await w.run((ctx) => {
    seen.push(ctx.charge({ modelCalls: 1, tokens: 101 }));
    for (const v of [-1, 0.5, NaN, Infinity, "3", null, 2 ** 60]) seen.push(ctx.charge({ tokens: v as number }));
    for (const v of [null, undefined, 3, "x"]) seen.push(ctx.charge(v as never));
    seen.push(ctx.charge({ get tokens(): number { throw new Error("trap"); }, modelCalls: 9 }));
  });
  check("a charge of which one part does not fit, or that is no amount, charges nothing", seen.length === 13 && seen.every((x) => x === false) && same(w.rec("a0").spent, { steps: 0, modelCalls: 0, tokens: 0 }), seen);
  w = world(small);
  seen = [];
  await w.run((ctx) => seen.push(ctx.charge({ tokens: 0 }), ctx.charge({}), ctx.charge({ tokens: 1 })), 0, { role: "coordinator" });
  check("a role without models is refused every charge", same(seen, [false, false, false]) && same(w.kinds("budget").map((e) => e.data), [{ dimension: "tokens" }]), seen);

  // Carving.
  w = world({ budget: { steps: 100, modelCalls: 24, tokens: 100, wallClockMs: 1000 } });
  seen = [];
  await w.run(async (ctx) => {
    const a = ctx.spawn(spec("reader", 29, async (c) => void seen.push(c.remaining())));
    seen.push(ctx.remaining());
    const b = ctx.spawn(spec("reader", 71, async (c) => void seen.push(c.remaining()), { budget: { tokens: 1, modelCalls: 0, wallClockMs: 10 } }));
    const c = ctx.spawn(spec("reader", 0, async (x) => void seen.push(x.remaining())));
    await ctx.join([a, b, c] as never);
    seen.push(ctx.remaining());
  });
  check("a child's share is carved out of what is left, rounded down and exactly", same(seen, [
    { steps: 71, modelCalls: 18, tokens: 71, wallClockMs: 1000 },
    { steps: 29, modelCalls: 6, tokens: 29, wallClockMs: 1000 },
    { steps: 71, modelCalls: 0, tokens: 1, wallClockMs: 10 },
    { steps: 0, modelCalls: 0, tokens: 0, wallClockMs: 1000 },
    { steps: 100, modelCalls: 24, tokens: 100, wallClockMs: 1000 }]), seen);

  // Refused for budget.
  w = world(small);
  seen = [];
  await w.run((ctx) => {
    ctx.step("one");
    const asks: unknown[] = [{ steps: 10 }, { steps: -1 }, { steps: 1.5 }, {}, { steps: 1, tokens: 101 }, { steps: 1, modelCalls: NaN }, { steps: 1, wallClockMs: -1 }, { steps: 1, wallClockMs: 0.5 }, null, undefined, { steps: "1" }];
    for (const budget of asks) {
      if (budget !== undefined) seen.push((ctx.canSpawn(budget as never) as { reason?: string }).reason);
      seen.push(ctx.spawn({ role: "reader", goal: "g", budget, task: never } as never));
    }
    seen.push(ctx.canSpawn({ steps: 9 }).ok, ctx.canSpawn().ok);
  });
  const reasons = w.swarm.record().refusals.map((r) => r.reason);
  check("a spawn that asks for more than is left, or for no amount, is refused", reasons.length === 11 && reasons.every((r) => r === "budget") && seen.filter((x) => x === "budget").length === 10 && seen.filter((x) => x === null).length === 11 && same(seen.slice(-2), [true, true]), seen);
  check("and nothing was spent or spawned by asking", w.rec("a0").spent.steps === 1 && w.swarm.record().agents.length === 1);

  // Two levels up, ending in any order, a child that fails.
  w = world(small);
  seen = [];
  const end = await w.run(async (ctx) => {
    ctx.step("r");
    const h = ctx.spawn(spec("explorer", 8, async (c) => {
      c.step("c");
      const gs = [c.spawn(spec("reader", 3, async (g) => { g.step("g"); await w.clock.sleep(20); throw new Error("x"); })), c.spawn(spec("reader", 4, async (g) => { await w.clock.sleep(5); g.step("g"); g.step("g"); }))];
      seen.push(c.remaining().steps);
      await c.join([gs[1]] as never);
      seen.push(c.remaining().steps);
      await c.join(gs as never);
      seen.push(c.remaining().steps);
    }, { budget: { tokens: 50 } }));
    seen.push(ctx.remaining().steps);
    await ctx.join([h] as never);
    seen.push(ctx.remaining().steps, ctx.remaining().tokens);
  }, 100);
  check("what was not spent comes back through two levels", same(seen, [1, 0, 2, 4, 5, 100]), seen);
  const back = end.record.agents.map((a) => [a.id, a.spent.steps, a.returned?.steps]);
  check("the record says what each spent and gave back", same(back, [["a0", 1, undefined], ["a0.1", 1, 4], ["a0.1.1", 1, 2], ["a0.1.2", 2, 2]]), back);

  w = world();
  await w.run(() => 1, 0, { budget: { steps: 5, tokens: 1e9 } });
  check("the root's budget is the limits' lowered, never raised", w.rec("a0").budget.steps === 5 && w.rec("a0").budget.tokens === 60000);
  check("a root budget that is no budget rejects", (await caught(new Swarm({ id: "x" }).run({ role: "reader", goal: "", budget: { steps: -1 }, task: async () => 1 }))) instanceof RangeError);
  w = world({ budget: { steps: Number.MAX_SAFE_INTEGER, tokens: Number.MAX_SAFE_INTEGER } });
  seen = [];
  await w.run((ctx) => { ctx.step("x"); ctx.spawn(spec("reader", 2, never)); seen.push(ctx.remaining().steps, ctx.remaining().tokens); });
  check("the largest budgets are still counted exactly", same(seen, [Number.MAX_SAFE_INTEGER - 3, Number.MAX_SAFE_INTEGER - 2]), seen);
  w.swarm.cancel("done");
}

// ── Deadlines ──
async function deadlines() {
  let w = world({ budget: { wallClockMs: 100 }, graceMs: 10 });
  let reason: unknown;
  w.start(async (ctx) => { ctx.signal.addEventListener("abort", () => { reason = ctx.signal.reason; }); await w.clock.sleep(105); return "partial"; });
  await w.clock.advance(99);
  check("nothing is aborted before the deadline", reason === undefined);
  await w.clock.advance(1);
  check("at the deadline the signal is aborted with its reason", reason === "budget: time");
  await w.clock.advance(5);
  check("a value returned in the grace period is a partial result", same(w.out.end?.outcome, { id: "a0", status: "stopped", reason: "budget: time", result: "partial" }), w.out.end?.outcome);

  w = world({ budget: { wallClockMs: 100 }, graceMs: 10 });
  w.start(async (ctx) => ctx.join([
    ctx.spawn(spec("reader", 1, never, { budget: { wallClockMs: 30 } })), ctx.spawn(spec("reader", 1, never, { budget: { wallClockMs: 900 } })), ctx.spawn(spec("reader", 1, async () => 1))] as never));
  await w.clock.advance(40);
  const deadlinesAt = w.swarm.record().agents.map((a) => a.deadlineAt - 1000);
  check("a child's deadline is its own and never later than its parent's", same(deadlinesAt, [100, 30, 100, 100]) && w.rec("a0.2").budget.wallClockMs === 100, deadlinesAt);
  const ticking = { t: 0 };
  const late = new Swarm({ id: "t", now: () => ticking.t++, limits: { budget: { wallClockMs: 1000 } } });
  const { record: ticked } = await late.run({ role: "explorer", goal: "", task: async (ctx) => { ctx.spawn(spec("reader", 1, async () => 1)); } });
  check("not even when the clock moves during the spawn", ticked.agents[1].deadlineAt === ticked.agents[0].deadlineAt, ticked.agents);
  check("a child stops at its deadline while its parent goes on", w.rec("a0.1").status === "stopped" && w.rec("a0.1").endedAt === 1040 && w.rec("a0").status === "running");
  await w.clock.advance(69);
  check("run is still open just before deadline plus grace", w.out.end === undefined);
  await w.clock.advance(1);
  check("run resolves at the root's deadline plus the grace period", w.out.at === 1110 && w.out.end!.outcome.status === "stopped");

  // The clock is past the deadline and no timer has said so: the task kept the thread busy.
  w = world({ budget: { wallClockMs: 100 }, graceMs: 10 });
  const seen: unknown[] = [];
  w.start(async (ctx) => { w.clock.t += 104; seen.push(ctx.canSpawn({ steps: 1 }), ctx.step("x"), ctx.signal.aborted, ctx.charge({ tokens: 1 }), ctx.observe("k", "v"), ctx.remaining().wallClockMs, ctx.spawn(spec("reader", 1, never))); return never(); });
  await flush();
  check("nothing is allowed on borrowed time", same(seen, [{ ok: false, reason: "cancelled" }, false, true, false, "refused", 0, null]), seen);
  await w.clock.advance(6);
  check("and the grace period is counted from the deadline", w.out.at === 1110, w.out.at);
  w = world({ budget: { wallClockMs: 100 } });
  w.start(async () => { w.clock.t += 200; return 1; });
  await flush();
  check("a task that returns after its deadline was stopped", same(w.out.end?.outcome, { id: "a0", status: "stopped", reason: "budget: time", result: 1 }), w.out.end?.outcome);

  // The same instant.
  for (const first of ["cancel", "deadline"]) {
    w = world({ budget: { wallClockMs: 100 }, graceMs: 10 });
    if (first === "cancel") w.clock.timers.set(() => w.swarm.cancel("person"), 100);
    w.start(never);
    if (first === "deadline") w.clock.timers.set(() => w.swarm.cancel("person"), 100);
    await w.clock.advance(100);
    const at = w.swarm.record().cancelled;
    await w.clock.advance(10);
    check(`a cancel and a deadline at one instant give one reason and one end (${first} first)`, at === "budget: time" && w.kinds("ended").length === 1 && w.out.at === 1110, at);
  }

  w = world({ budget: { wallClockMs: 3_000_000_000 }, graceMs: 0 });
  w.start(never);
  await w.clock.advance(2 ** 31);
  check("a deadline further away than a timer can wait does not pass early", w.rec("a0").status === "running" && w.clock.delays.every((d) => d < 2 ** 31));
  await w.clock.advance(3_000_000_000 - 2 ** 31);
  check("and passes in time", w.out.at === 3_000_001_000, w.out.at);
}

// ── Spawning ──
async function spawning() {
  let w = world({ maxAgents: 5, maxDepth: 3 });
  const seen: unknown[] = [];
  const down = (depth: number): Task => async (ctx) => {
    seen.push([ctx.id, ctx.depth, (ctx.canSpawn({ steps: 1 }) as { reason?: string }).reason ?? "ok"]);
    const h = ctx.spawn(spec("explorer", 1 + 10 * (3 - depth), down(depth + 1)));
    if (h) await ctx.join([h]);
    return depth;
  };
  await w.run(async (ctx) => { await down(0)(ctx); return [ctx.spawn(spec("reader", 1, async () => 1)), ctx.spawn(spec("reader", 1, async () => 1))]; });
  check("a tree goes to maxDepth and not one deeper", same(seen, [["a0", 0, "ok"], ["a0.1", 1, "ok"], ["a0.1.1", 2, "ok"], ["a0.1.1.1", 3, "depth"]]), seen);
  const refusals = w.swarm.record().refusals.map((r) => `${r.agentId} ${r.reason}`);
  check("one agent more than allowed is refused, ended ones counted", same(refusals, ["a0.1.1.1 depth", "a0 agents"]) && w.swarm.record().agents.length === 5, refusals);

  w = world();
  await w.run((ctx) => { ctx.spawn(spec("reader", 1, never)); }, 0, { role: "verifier" });
  check("a role that may not spawn is refused", same(w.swarm.record().refusals, [{ agentId: "a0", reason: "role", goal: "reader work", at: 1000 }]));
  const refused = w.kinds("refused")[0];
  check("the refusal is an event of the asking agent", same([refused.agentId, refused.label, refused.data], ["a0", "reader work", { reason: "role" }]));

  // The order of the reasons: each agent fails every later check as well.
  w = world({ maxAgents: 1, maxDepth: 0, budget: { steps: 1 } });
  await w.run((ctx) => void ctx.spawn(spec("reader", 9, never)), 0, { role: "reader" });
  const w2 = world({ maxAgents: 1, maxDepth: 0, budget: { steps: 1 } });
  await w2.run((ctx) => void ctx.spawn(spec("reader", 9, never)));
  const w3 = world({ maxAgents: 1, budget: { steps: 1 } });
  await w3.run((ctx) => void ctx.spawn(spec("reader", 9, never)));
  const w4 = world({ maxAgents: 1, maxDepth: 0, budget: { steps: 1 } });
  let ctx4!: Ctx;
  await w4.run((ctx) => { ctx4 = ctx; w4.swarm.cancel("c"); ctx.spawn(spec("reader", 9, never)); }, 0, { role: "reader" });
  ctx4.spawn(spec("reader", 9, never));
  const order = [w, w2, w3, w4].map((x) => x.swarm.record().refusals.map((r) => r.reason).join());
  check("the reasons are checked in order", same(order, ["role", "depth", "agents", "cancelled,ended"]), order);

  // Hostile specs.
  w = world();
  const trap = new Proxy({}, { get() { throw new Error("trap"); } });
  const given: unknown[] = [null, undefined, 5, {}, trap, { role: "constructor", budget: { steps: 1 }, task: never }, { role: "reader", goal: 7, area: 7, budget: { steps: 1 }, task: 7 }];
  const end = await w.run((ctx) => given.map((s) => ctx.spawn(s as never)?.id ?? null));
  check("a spec of any kind ends as an agent or as a refusal", same(end.outcome.status === "done" && end.outcome.result, [null, null, null, null, null, null, "a0.1"]) && same(end.record.refusals.map((r) => r.reason), Array(6).fill("role")), end.outcome);
  check("and a task that is no function as that agent's failure or stop", w.rec("a0.1").status !== "done" && w.rec("a0.1").goal === "" && !("area" in w.rec("a0.1")));

  // Ids, texts and when a task starts.
  w = world({ maxAgents: 20 });
  const order2: string[] = [];
  await w.run(async (ctx) => {
    const hs = [];
    for (let i = 0; i < 11; i++) {
      hs.push(ctx.spawn(spec("reader", 1, async (c) => { order2.push(c.id); await w.clock.sleep(50 - i); }, { goal: "g".repeat(300), area: "a".repeat(300) })));
      if (i === 4) hs.push(...[ctx.spawn(spec("reader", 10_000, never))].filter(Boolean));
    }
    order2.push("parent first");
    await ctx.join(hs as never);
  }, 100);
  const expected = ["parent first", ...Array.from({ length: 11 }, (_, i) => `a0.${i + 1}`)];
  check("tasks start later, in the order they were spawned, and a refusal takes no number", same(order2, expected), order2);
  check("the record is in id order, 10 after 9", same(w.swarm.record().agents.map((a) => a.id), ["a0", ...expected.slice(1)]) && same(w.rec("a0").children, expected.slice(1)));
  check("goals and areas are cut to 200, labels to 120", w.rec("a0.1").goal.length === 200 && w.rec("a0.1").area!.length === 200 && w.kinds("spawned")[1].label!.length === 120);
}

// ── Cancelling ──
async function cancelling() {
  let w = world({ graceMs: 20 });
  const seen: Record<string, unknown> = {};
  w.start(async (ctx) => {
    const branch = ctx.spawn(spec("explorer", 20, async (c) => {
      c.spawn(spec("reader", 1, async (g) => { await new Promise<void>((r) => g.signal.addEventListener("abort", () => r())); seen.grand = g.signal.reason; return "part"; }));
      await new Promise<void>((r) => c.signal.addEventListener("abort", () => r()));
      seen.after = [c.step("x"), c.charge({ tokens: 1 }), c.observe("k", "v"), c.spawn(spec("reader", 1, never)), c.canSpawn({ steps: 1 })];
      seen.waits = [(await caught(c.withFrame(async () => 1))) instanceof SwarmCancelled, (await caught(c.exclusive("l", async () => 1))) instanceof SwarmCancelled];
      throw new Error("gave up");
    }));
    const sibling = ctx.spawn(spec("reader", 5, async (c) => { await w.clock.sleep(50); return c.step("x"); }));
    return ctx.join([branch, sibling] as never);
  });
  await w.clock.advance(10);
  w.swarm.cancel("r".repeat(300), "a0.1");
  w.swarm.cancel("second", "a0.1");
  w.swarm.cancel("nobody", "a0.9");
  await w.clock.advance(50);
  const why = "r".repeat(200);
  check("a cancelled subtree is stopped for the first reason, cut to 200, while its sibling goes on", same(w.out.end?.outcome, { id: "a0", status: "done", result: [{ id: "a0.1", status: "stopped", reason: why }, { id: "a0.2", status: "done", result: true }] }), w.out.end?.outcome);
  check("every descendant hears the same reason", seen.grand === why && w.rec("a0.1.1").reason === why);
  check("a cancelled agent is refused everything", same(seen.after, [false, false, "refused", null, { ok: false, reason: "cancelled" }]) && same(seen.waits, [true, true]), seen.after);
  check("refusals after a cancel are not budget events", w.kinds("budget").length === 0 && w.swarm.record().refusals[0].reason === "cancelled");
  check("cancelling one branch is not cancelling the run", w.swarm.record().cancelled === undefined);
  const before = JSON.stringify(w.swarm.record());
  w.swarm.cancel("too late");
  w.swarm.cancel("too late", "a0.2");
  check("cancelling what has ended does nothing", JSON.stringify(w.swarm.record()) === before);

  w = world();
  w.start(async (ctx) => { ctx.spawn(spec("reader", 1, never)); return never(); });
  w.swarm.cancel("stop");
  check("everything can be cancelled, even before a task has started", w.swarm.record().cancelled === "stop");
  await w.clock.advance(1999);
  check("a task that ignores it has until the grace period is over", w.out.end === undefined);
  await w.clock.advance(1);
  check("then it is abandoned", same(w.out.end?.outcome, { id: "a0", status: "stopped", reason: "no end in time" }) && w.out.end?.record.cancelled === "stop", w.out.end?.outcome);

  w = world();
  w.swarm.cancel("early");
  w.swarm.cancel("later");
  const end = await w.run(async (ctx) => [ctx.signal.aborted, ctx.step("x")]);
  check("a stop that came before run holds", same(end.outcome, { id: "a0", status: "stopped", reason: "early", result: [true, false] }), end.outcome);

  // From inside the callbacks, which also throw.
  w = world({ graceMs: 20 }, { onEvent: (e, s) => { if (e.kind === "step") s.cancel("from onEvent", "a0.1"); throw new Error("callback"); }, onRecord: () => Promise.reject(new Error("callback")) as never });
  w.start(async (ctx) => ctx.join([ctx.spawn(spec("reader", 5, async (c) => [c.step("one"), c.signal.aborted, c.step("two")])), ctx.spawn(spec("reader", 5, async () => 2))] as never));
  await w.clock.advance(5);
  check("cancelling from inside onEvent takes hold at once", same(w.out.end?.outcome, { id: "a0", status: "done", result: [{ id: "a0.1", status: "stopped", reason: "from onEvent", result: [true, true, false] }, { id: "a0.2", status: "done", result: 2 }] }), w.out.end?.outcome);
  w = world({ graceMs: 20 }, { onRecord: (r, s) => { if (r.agents.length === 2) s.cancel("from onRecord"); } });
  w.start(async (ctx) => { const h = ctx.spawn(spec("reader", 5, never)); return h && ctx.spawn(spec("reader", 5, never)); });
  await w.clock.advance(20);
  check("cancelling from inside onRecord stops the next spawn", w.out.end?.record.cancelled === "from onRecord" && w.out.end.record.agents.length === 2 && w.out.end.record.refusals[0]?.reason === "cancelled", w.out.end?.record);

  // The same operations again from inside onEvent.
  let ctx!: Ctx;
  let inside = 0;
  let deepest = 0;
  const order: number[] = [];
  w = world({ budget: { steps: 6 }, maxAgents: 4 }, {
    onEvent: (e) => {
      inside += 1;
      deepest = Math.max(deepest, inside);
      order.push(e.seq);
      if (e.kind === "step") ctx.step("again");
      if (e.kind === "spawned" && e.agentId !== "a0") ctx.spawn(spec("reader", 1, async () => 1));
      if (e.kind === "ended" && e.agentId !== "a0") ctx.observe("k", e.agentId);
      inside -= 1;
    },
  });
  await w.run(async (c) => { ctx = c; const h = c.spawn(spec("reader", 1, async () => 1)); c.step("first"); await c.join([h] as never); await w.clock.sleep(1); }, 5);
  const r = w.swarm.record();
  check("calling back from inside onEvent keeps budgets and limits", r.agents.length === 4 && r.agents.reduce((n, a) => n + a.spent.steps, 0) === 3 && r.refusals.length === 1, r);
  check("one callback is over before the next begins, in the order of seq", deepest === 1 && order.every((s, i) => s === i + 1), order);

  // A listener that calls back while the cancel is being carried out.
  w = world({ graceMs: 20 });
  const heard: unknown[] = [];
  w.start(async (c) => {
    c.signal.addEventListener("abort", () => { heard.push(c.step("x"), c.spawn(spec("reader", 1, never)), w.swarm.record().cancelled); w.swarm.cancel("again"); });
    c.spawn(spec("reader", 1, async (k) => { k.signal.addEventListener("abort", () => heard.push(k.signal.reason)); return never(); }));
    return never();
  });
  await flush();
  w.swarm.cancel("stop");
  check("an abort listener finds the swarm consistent", same(heard, ["stop", false, null, "stop"]), heard);
  await w.clock.advance(20);
  check("and the run ends once", w.kinds("ended").length === 2 && w.out.at === 1020);
}

// ── Tasks that do not end ──
async function guests() {
  let release!: () => void;
  let w = world({ concurrency: 1, graceMs: 20 });
  const got: unknown[] = [];
  w.start(async (ctx) => {
    const bad = ctx.spawn(spec("explorer", 5, (c) => c.exclusive("lane", () => c.withFrame(async () => { await new Promise<void>((r) => { release = r; }); got.push(c.step("late")); return "late"; }))));
    const next = ctx.spawn(spec("explorer", 5, async (c) => [await c.exclusive("lane", async () => w.clock.t - 1000), await c.withFrame(async (f) => [(f as Frame).n, w.clock.t - 1000])]));
    return ctx.join([bad, next] as never);
  });
  await w.clock.advance(5);
  w.swarm.cancel("stop", "a0.1");
  await w.clock.advance(19);
  check("a frame and a lane stay with a cancelled agent during its grace period", w.frames.disposed.length === 0 && w.rec("a0.2").status === "running");
  await w.clock.advance(1);
  check("when it is abandoned its frame is disposed of and never handed on, and its lane is free", same(w.out.end?.outcome, { id: "a0", status: "done", result: [{ id: "a0.1", status: "stopped", reason: "no end in time" }, { id: "a0.2", status: "done", result: [25, [1, 25]] }] }) && same(w.frames.created, [0, 1]) && same(w.frames.disposed, [0, 1]), w.out.end?.outcome);
  const givenBack = w.kinds("frame_released").map((e) => [e.agentId, e.durationMs, e.data]);
  check("a frame that was taken away says so", same(givenBack, [["a0.1", 25, { revoked: true }], ["a0.2", 0, undefined]]), givenBack);
  const before = JSON.stringify([w.swarm.record(), w.events.length]);
  release();
  await w.clock.advance(5);
  check("what it does and returns later is recorded nowhere", same(got, [false]) && JSON.stringify([w.swarm.record(), w.events.length]) === before);
  check("the record counts the frame it held", w.rec("a0.1").frameHeldMs === 25 && w.rec("a0.2").frameWaitMs === 0 && w.rec("a0.2").endedAt === 1025);

  w = world({ graceMs: 20 });
  w.start(async (ctx) => { await caught(new Promise((_, no) => ctx.signal.addEventListener("abort", () => no(new Error("x"))))); await w.clock.sleep(30); throw new Error("much later"); });
  await flush();
  w.swarm.cancel("stop");
  await w.clock.advance(100);
  check("a task that throws after it was abandoned changes nothing", same(w.out.end?.outcome, { id: "a0", status: "stopped", reason: "no end in time" }) && w.out.at === 1020);

  // A whole tree of them, and a provider that never answers.
  w = world({ budget: { wallClockMs: 100 }, graceMs: 20, concurrency: 1 }, { frames: new Frames(() => never()) });
  const stuck: Task = async (ctx) => { ctx.spawn(spec("explorer", 20, stuck)); ctx.spawn(spec("explorer", 5, stuck)); void ctx.withFrame(never); return never(); };
  w.start(stuck);
  await w.clock.advance(120);
  check("run resolves at deadline plus grace when nothing ever settles", w.out.at === 1120 && w.out.end!.record.agents.length > 6 && w.out.end!.record.agents.every((a) => a.reason === "no end in time"), w.out.at);
  check("and leaves no timer", w.clock.pending === 0);

  w = world({ graceMs: 20 });
  w.start(async (ctx) => { ctx.spawn(spec("reader", 1, never)); return 1; });
  await w.clock.advance(20);
  check("each record is of its moment, when two agents end at once too", same(w.records.slice(2).map((r) => r.agents.map((a) => a.status).join()), ["running,stopped", "done,stopped"]), w.records.length);

  // Code a task left running, holding a frame and a lane, when it returned.
  w = world({ concurrency: 1 });
  const end = await w.run(async (ctx) => {
    const first = ctx.spawn(spec("explorer", 1, async (c) => { void c.withFrame(() => c.exclusive("l", never)); await w.clock.sleep(1); return 1; }));
    await ctx.join([first] as never);
    return ctx.exclusive("l", () => ctx.withFrame(async (f) => (f as Frame).n));
  }, 10);
  check("a frame whose task is over is taken away, not handed on", end?.outcome.status === "done" && end.outcome.result === 1 && same(w.frames.disposed, [0, 1]), end?.outcome);
}

// ── Frames ──
async function framesCases() {
  let w = world({ concurrency: 2 });
  let order: string[] = [];
  const use = (ms: number): Task => (c) => c.withFrame(async (f) => { order.push(`${c.id}:${(f as Frame).n}@${w.clock.t - 1000}`); await w.clock.sleep(ms); return ms; });
  await w.run((ctx) => ctx.join([30, 10, 10, 10, 10].map((ms) => ctx.spawn(spec("explorer", 1, use(ms)))) as never), 100);
  check("agents get frames in the order they asked, and frames are reused", same(order, ["a0.1:0@0", "a0.2:1@0", "a0.3:1@10", "a0.4:1@20", "a0.5:0@30"]) && same(w.frames.created, [0, 1]), order);
  check("every frame is disposed of at the end, once", same([...w.frames.disposed].sort(), [0, 1]));
  check("only those that had to queue have a frame_wait", same(w.kinds("frame_wait").map((e) => e.agentId), ["a0.3", "a0.4", "a0.5"]));
  check("a frame event says how long the wait was, a release how long the use", same(w.kinds("frame").map((e) => e.durationMs), [0, 0, 10, 20, 30]) && same(w.kinds("frame_released").map((e) => e.durationMs), [10, 10, 30, 10, 10]), w.kinds("frame_released"));
  check("the record adds them up", w.rec("a0.5").frameWaitMs === 30 && w.rec("a0.1").frameHeldMs === 30);

  // Frames that cannot be made.
  const fault = new Error("no frame");
  const faults: [string, (n: number) => Promise<Frame> | Frame][] = [["rejects", (n) => (n === 0 ? Promise.reject(fault) : { n })], ["throws", (n) => { if (n === 0) throw fault; return { n }; }]];
  for (const [name, make] of faults) {
    w = world({ concurrency: 1 }, { frames: new Frames(make) });
    const end = await w.run(async (ctx) => {
      const a = ctx.spawn(spec("explorer", 1, async (c) => (await caught(c.withFrame(async () => 1))) === fault));
      const b = ctx.spawn(spec("explorer", 1, (c) => c.withFrame(async (f) => (f as Frame).n)));
      return (await ctx.join([a, b] as never)).map((o) => (o as { result: unknown }).result);
    });
    check(`when create ${name}, that agent gets the same error and the next one is tried`, end.outcome.status === "done" && same(end.outcome.result, [true, 1]) && same(w.frames.disposed, [1]), end.outcome);
  }

  // Frames that take time, the later one being ready first.
  const ready: Record<number, (f: Frame) => void> = {};
  const fail: Record<number, (e: unknown) => void> = {};
  const slow = () => new Frames((n) => new Promise((yes, no) => { ready[n] = yes; fail[n] = no; }));
  w = world({ concurrency: 2 }, { frames: slow() });
  order = [];
  w.start((ctx) => ctx.join([1, 2, 3].map(() => ctx.spawn(spec("explorer", 1, use(10)))) as never));
  await flush();
  ready[1]({ n: 1 });
  await w.clock.advance(5);
  ready[0]({ n: 0 });
  await w.clock.advance(50);
  check("the first to ask gets the first frame that is ready", same(order, ["a0.1:1@0", "a0.2:0@5", "a0.3:1@10"]), order);

  w = world({ concurrency: 2 }, { frames: slow() });
  let halves = w.run(async (ctx) => {
    const both = [1, 2].map(() => ctx.spawn(spec("explorer", 1, async (c) => c.withFrame(async (f) => (f as Frame).n).catch((e) => e === fault))));
    return (await ctx.join(both as never)).map((o) => (o as { result: unknown }).result);
  }, 5);
  await flush();
  fail[1](fault);
  ready[0]({ n: 0 });
  halves = halves.then(() => w.out.end!);
  check("a frame that cannot be made fails the agent it was made for, not the first in the queue", same(((await halves).outcome as { result: unknown }).result, [0, true]), (await halves).outcome);

  // Cancelled while its frame is being made, and while it queues.
  w = world({ concurrency: 1, graceMs: 20 }, { frames: slow() });
  order = [];
  w.start((ctx) => ctx.join([1, 2, 3].map(() => ctx.spawn(spec("explorer", 1, use(10)))) as never));
  await w.clock.advance(3);
  w.swarm.cancel("stop", "a0.1");
  w.swarm.cancel("stop", "a0.2");
  await flush();
  check("an agent cancelled while it waits for a frame stops waiting at once", w.rec("a0.1").status === "stopped" && w.rec("a0.2").status === "stopped" && w.rec("a0.2").endedAt === 1003 && w.rec("a0.2").frameWaitMs === 3);
  ready[0]({ n: 0 });
  await w.clock.advance(20);
  check("the frame that was being made goes to the next in the queue", same(order, ["a0.3:0@3"]) && same(w.frames.created, [0]) && w.out.end?.outcome.status === "done", order);

  w = world({ concurrency: 1, graceMs: 20 }, { frames: slow() });
  w.start((ctx) => ctx.withFrame(async () => 1));
  await flush();
  w.swarm.cancel("stop");
  await flush();
  check("run does not wait for a frame nobody wants any more", w.out.end?.outcome.status === "stopped" && w.frames.disposed.length === 0);
  ready[0]({ n: 0 });
  await flush();
  check("a frame that is ready after the run is disposed of", same(w.frames.disposed, [0]));
  w = world({ concurrency: 1 }, { frames: slow() });
  w.start((ctx) => ctx.withFrame(async () => 1));
  await flush();
  w.swarm.cancel("stop");
  await flush();
  const facts = (w.swarm as unknown as { facts: Fact[] }).facts.length;
  fail[0](fault);
  await flush();
  check("one that fails after the run changes nothing", (w.swarm as unknown as { facts: Fact[] }).facts.length === facts);

  const sulky = new Frames();
  sulky.dispose = (f) => { sulky.disposed.push(f.n); if (f.n === 0) throw new Error("dispose"); return never() as never; };
  w = world({ concurrency: 2 }, { frames: sulky });
  let end = await w.run((ctx) => ctx.join([1, 2].map(() => ctx.spawn(spec("explorer", 1, use(1)))) as never), 5);
  check("a dispose that throws or never ends keeps nobody waiting", end?.outcome.status === "done" && sulky.disposed.length === 2);

  w = world({ concurrency: 1 });
  end = await w.run(async (ctx) => [(await caught(ctx.withFrame(() => { throw fault; }))) === fault, await ctx.withFrame((() => 5) as never), (await caught(ctx.withFrame(7 as never))) instanceof TypeError, await ctx.withFrame(async (f) => (f as Frame).n)]);
  check("a frame comes back however the function ends", end.outcome.status === "done" && same(end.outcome.result, [true, 5, true, 0]) && same(w.frames.created, [0]), end.outcome);

  // Misuse.
  const misuse = async (p: Promise<unknown>) => (await caught(p)) instanceof SwarmMisuse;
  w = world();
  end = await w.run(async (ctx) => {
    const h = ctx.spawn(spec("reader", 5, async (c) => c.withFrame(async () => 1))) as AgentHandle<unknown>;
    const seen: unknown[] = [
      await ctx.withFrame(() => misuse(ctx.withFrame(async () => 1))),
      await ctx.withFrame(() => misuse(ctx.join([h]))),
      await ctx.exclusive("l", () => misuse(ctx.join([h]))),
      await ctx.exclusive("l", () => misuse(ctx.exclusive("l", async () => 1))),
      await ctx.exclusive("l", () => ctx.exclusive("m", async () => "two lanes")),
    ];
    const long = ctx.spawn(spec("reader", 1, () => w.clock.sleep(5))) as AgentHandle<unknown>;
    const joining = ctx.join([long]);
    seen.push(await misuse(ctx.withFrame(async () => joining)), await misuse(ctx.exclusive("l", async () => joining)));
    await joining;
    return [...seen, (await ctx.join([h]))[0]];
  }, 10);
  check("the misuses that could never end are refused inside the task", same(end?.outcome.status === "done" && end.outcome.result, [true, true, true, true, "two lanes", true, true, { id: "a0.1", status: "failed", reason: "failed: this role does not use frames" }]), end?.outcome);
  w = world({ concurrency: 1 });
  end = await w.run(async (ctx) => {
    const h = ctx.spawn(spec("explorer", 5, (c) => c.withFrame(() => c.exclusive("l", () => w.clock.sleep(5))))) as AgentHandle<unknown>;
    await w.clock.sleep(1);
    const frame = ctx.withFrame(async () => "frame");
    const seen: unknown[] = [await misuse(ctx.withFrame(async () => 1)), await misuse(ctx.join([h])), await frame];
    const next = ctx.spawn(spec("reader", 1, (c) => c.exclusive("l", () => w.clock.sleep(5)))) as AgentHandle<unknown>;
    await w.clock.sleep(1);
    const lane = ctx.exclusive("l", async () => "lane");
    return [...seen, await misuse(ctx.exclusive("l", async () => 1)), await misuse(ctx.join([next])), await lane];
  }, 20);
  check("waiting for a frame or a lane counts as holding it", end?.outcome.status === "done" && same(end.outcome.result, [true, true, "frame", true, true, "lane"]), end?.outcome);

  // Cancelled after the frame or the lane was given and before the function has started.
  w = world({ graceMs: 20 });
  let ran = 0;
  const given: unknown[] = [];
  w.start(async (ctx) => {
    await ctx.withFrame(async () => 1);
    const waits = [ctx.withFrame(async () => { ran += 1; }), ctx.exclusive("l", async () => { ran += 1; })];
    w.swarm.cancel("stop");
    for (const p of waits) given.push((await caught(p)) instanceof SwarmCancelled);
  });
  await flush();
  check("nothing is started with a frame or a lane after a cancel", ran === 0 && same(given, [true, true]) && w.kinds("frame").length === w.kinds("frame_released").length && w.out.end?.outcome.status === "stopped", [ran, given]);

  w = world({}, { frames: null });
  end = await w.run((ctx) => ctx.withFrame(async () => 1));
  check("so is a frame in a swarm without frames", same(end.outcome, { id: "a0", status: "failed", reason: "failed: this swarm has no frames" }), end.outcome);

  w = world({ concurrency: 1, graceMs: 20 });
  w.start(async (ctx) => { void ctx.withFrame(async () => 1); void ctx.join([null] as never); void ctx.exclusive(5 as never, async () => 1); return 1; });
  w.swarm.cancel("x");
  await w.clock.advance(20);
  check("a promise a task forgot about rejects nobody else", w.out.end?.outcome.status === "stopped" && strays.length === 0, strays);
}

// ── Lanes ──
async function lanes() {
  const w = world({ graceMs: 20 });
  const order: string[] = [];
  let inside = 0;
  let most = 0;
  w.start((ctx) => ctx.join([1, 2, 3, 4].map((n) => ctx.spawn(spec("reader", 1, (c) => c.exclusive(n === 4 ? "other" : "menu", async () => {
    if (n !== 4) { inside += 1; most = Math.max(most, inside); }
    order.push(`${c.id}@${w.clock.t - 1000}`);
    await w.clock.sleep(10);
    if (n !== 4) inside -= 1;
    if (n === 1) throw new Error("in the lane");
    return c.signal.aborted;
  })))) as never));
  await w.clock.advance(5);
  w.swarm.cancel("stop", "a0.2");
  await flush();
  check("a waiter that is cancelled leaves the lane at once", w.rec("a0.2").status === "stopped" && w.rec("a0.2").endedAt === 1005);
  await w.clock.advance(30);
  check("a lane holds one agent at a time, in the order they asked, and is free after a failure", same(order, ["a0.1@0", "a0.4@0", "a0.3@10"]) && most === 1, order);
  check("the waiter's reason is the cancel's", same((w.out.end?.outcome as { result: unknown[] }).result[1], { id: "a0.2", status: "stopped", reason: "stop" }));
}

// ── Observations ──
async function observing() {
  const w = world();
  const seen: unknown[] = [];
  const end = await w.run(async (ctx) => {
    const other = (fn: Task) => ctx.join([ctx.spawn(spec("reader", 1, fn))] as never);
    seen.push(ctx.observe("k", "v"), ctx.observe("k", "v"));
    await other((c) => seen.push(c.observe("k", "v"), c.observe("k", "w"), c.observe("k", "w"), c.observe("__proto__", "x")));
    await other((c) => seen.push(c.observe("k", "w"), c.observe("k", "z"), c.observe("k", "v")));
    for (const [k, v] of [["x".repeat(201), "v"], ["l", "x".repeat(2001)], [5, "v"], ["l", null], [{ toString: () => "k" }, "v"]]) seen.push(ctx.observe(k as string, v as string));
    seen.push(ctx.observe("x".repeat(200), "x".repeat(2000)));
  });
  check("an observation is the first, the same, a conflict or refused", same(seen, ["first", "same", "same", "conflict", "conflict", "first", "conflict", "conflict", "same", ...Array(5).fill("refused"), "first"]), seen);
  const board = w.swarm.observations();
  check("the first value stays, with everyone who agreed, in the order keys appeared", same(board.slice(0, 2), [{ key: "k", value: "v", agents: ["a0", "a0.1", "a0.2"] }, { key: "__proto__", value: "x", agents: ["a0.1"] }]) && board.length === 3, board);
  check("each other value is one conflict with both sources", same(end.record.conflicts, [
    { key: "k", first: { agentId: "a0", value: "v" }, second: { agentId: "a0.1", value: "w" }, at: 1000 },
    { key: "k", first: { agentId: "a0", value: "v" }, second: { agentId: "a0.2", value: "z" }, at: 1000 }]), end.record.conflicts);
  check("and one event", same(w.kinds("conflict").map((e) => [e.agentId, e.label]), [["a0.1", "k"], ["a0.2", "k"]]));
}

// ── Events, the record, copies ──
async function reporting() {
  const w = world({ budget: { steps: 10 } });
  let cutTo = 0;
  const end = await w.run(async (ctx) => {
    ctx.step("s".repeat(200), { ok: false, durationMs: 12 });
    ctx.step(5 as never, { ok: "yes", durationMs: NaN } as never);
    ctx.step("plain", null as never);
    cutTo = w.events[1].label!.length;
    (w.events[1] as { label: string }).label = "changed";
    await ctx.join([ctx.spawn(spec("reader", 2, async () => { throw new Error("no"); }, { area: "/x" }))] as never);
  }, 0, { area: "home" });
  const e = w.events;
  check("a step's label is cut to 120", cutTo === 120);
  check("seq counts every event from 1", same(e.map((x) => x.seq), e.map((_, i) => i + 1)) && e.every((x) => x.swarmId === "s" && x.t === 1000));
  const shapes = e.map((x) => [x.kind, x.agentId, x.parentId, x.label, x.ok, x.durationMs, x.data]);
  check("each kind of event has what the brief gives it", same(shapes, [
    ["spawned", "a0", null, "root", undefined, undefined, { role: "explorer", depth: 0, steps: 10 }],
    ["step", "a0", null, "changed", false, 12, undefined],
    ["step", "a0", null, "", undefined, undefined, undefined],
    ["step", "a0", null, "plain", undefined, undefined, undefined],
    ["spawned", "a0.1", "a0", "reader work", undefined, undefined, { role: "reader", depth: 1, steps: 2 }],
    ["ended", "a0.1", "a0", undefined, undefined, undefined, { status: "failed", reason: "failed: no" }],
    ["ended", "a0", null, undefined, undefined, undefined, { status: "done" }]]), shapes);
  check("a record comes after every spawn and every end", same(w.records.map((r) => r.agents.map((a) => a.status).join()), ["running", "running,running", "running,failed", "done,failed"]));
  check("the label of the last step is shown while an agent runs", w.records[1].agents[0].current === "plain" && end.record.agents[0].current === undefined);

  const before = JSON.stringify([w.swarm.record(), w.swarm.observations()]);
  const spoil = (r: SwarmRecord) => { r.agents[0].budget.steps = 99; r.agents[0].spent.steps = 99; r.agents[0].children.push("x"); r.agents.length = 1; r.limits.budget.steps = 99; r.limits.maxAgents = 99; r.refusals.push({} as never); r.conflicts.push({} as never); };
  [end.record, w.swarm.record(), ...w.records].forEach(spoil);
  end.outcome.status = "stopped" as never;
  w.swarm.observations().push({} as never);
  check("everything handed out is a copy", JSON.stringify([w.swarm.record(), w.swarm.observations()]) === before);
  const w2 = world({ budget: { steps: 3 }, maxAgents: 2 }, { onRecord: spoil });
  const seen: unknown[] = [];
  const end2 = await w2.run(async (ctx) => {
    ctx.observe("k", "v"); ctx.observe("k", "w");
    const o = w2.swarm.observations(); o[0].value = "z"; o[0].agents.push("z");
    w2.swarm.record().conflicts[0].first.value = "z";
    const h = ctx.spawn(spec("reader", 1, async () => 1)) as AgentHandle<unknown>;
    (await ctx.join([h]))[0].status = "failed" as never;
    for (let i = 0; i < 4; i++) seen.push(ctx.step("x"));
    return (await ctx.join([h]))[0].status;
  });
  check("changing a copy during the run changes no budget, board or outcome", same(seen, [true, true, true, false]) && end2.outcome.status === "done" && end2.outcome.result === "done" && same(w2.swarm.observations(), [{ key: "k", value: "v", agents: ["a0"] }]) && end2.record.conflicts[0].first.value === "v", seen);
  const given = { concurrency: 1, budget: { steps: 3 } };
  const w3 = world(given);
  given.concurrency = 9; given.budget.steps = 9;
  check("the limits given cannot be changed afterwards", w3.swarm.record().limits.concurrency === 1 && w3.swarm.record().limits.budget.steps === 3);
}

// ── The handoff rule ──
function handoff() {
  const limits: SwarmLimits = { ...DEFAULT_SWARM_LIMITS, concurrency: 2, maxAgents: 5, maxDepth: 2 };
  const items = (...n: number[]) => n.map((estimateSteps, i) => ({ key: `k${i}`, estimateSteps }));
  const remaining: AgentBudget = { steps: 200, modelCalls: 10, tokens: 1000, wallClockMs: 500 };
  const plan = (n: number[], more: Partial<HandoffInput> = {}) => planHandoff({ items: items(...n), remaining, depth: 0, role: "explorer", limits, agents: 1, ...more });
  const show = (p: ReturnType<typeof planHandoff>) => `${p.keep.map((i) => i.key)}|${p.give.map((g) => `${g.items.map((i) => i.key)}:${g.budget.steps}`).join(" ")}|${p.backlog.map((i) => i.key)}|${p.why}`;
  const cases: [string, number[], Partial<HandoffInput>, string][] = [
    ["nothing to split", [50], {}, "k0|||nothing to split"],
    ["no items", [], {}, "|||nothing to split"],
    ["a role that does not spawn", [50, 50], { role: "verifier" }, "k0,k1|||this role does not spawn"],
    ["a role that does not exist", [50, 50], { role: "wizard" as AgentRole }, "k0,k1|||this role does not spawn"],
    ["a budget that the first gift used up", [5, 20, 20], { remaining: { ...remaining, steps: 67 } }, "k0|k1:30|k2|split"],
    ["the last depth", [50, 50], { depth: 2 }, "k0,k1|||depth limit"],
    ["one above the last depth", [20, 20], { depth: 1 }, "k0|k1:30||split"],
    ["a full run", [50, 50], { agents: 5 }, "k0,k1|||agent limit"],
    ["the role before the depth before the agents", [1, 1], { role: "reader", depth: 9, agents: 9 }, "k0,k1|||this role does not spawn"],
    ["the depth before the agents", [1, 1], { depth: 9, agents: 9 }, "k0,k1|||depth limit"],
    ["groups closed at the minimum, a small rest joining the last", [5, 19, 1, 20, 3, 4], {}, "k0|k1,k2:30 k3,k4,k5:41||split"],
    ["nothing that reaches the minimum", [5, 19], {}, "k0,k1|||nothing worth an agent of its own"],
    ["a minimum of its own", [5, 3, 3], { minStepsPerAgent: 3 }, "k0|k1:5 k2:5||split"],
    ["no more groups than frames", [5, 20, 20, 20], {}, "k0|k1:30 k2:30|k3|split"],
    ["no more groups than free agent slots", [5, 20, 20], { agents: 4 }, "k0|k1:30|k2|split"],
    ["a budget that fits exactly", [5, 21], { remaining: { ...remaining, steps: 40 } }, "k0|k1:32||split"],
    ["one step too few", [5, 21], { remaining: { ...remaining, steps: 39 } }, "k0||k1|no budget for a split"],
    ["a later, smaller group that still fits", [5, 100, 20], { remaining: { ...remaining, steps: 50 } }, "k0|k2:30|k1|split"],
  ];
  for (const [name, n, more, expected] of cases) {
    const got = show(plan(n, more));
    check(`handoff: ${name}`, got === expected, got);
  }
  const budget = plan([5, 29], { remaining: { steps: 100, modelCalls: 7, tokens: 100, wallClockMs: 77 } }).give[0].budget;
  check("handoff: the other amounts follow the share of the steps, rounded down", same(budget, { steps: 44, modelCalls: 3, tokens: 44, wallClockMs: 77 }), budget);
  check("handoff: an estimate that is no whole number throws, whatever else holds", [[-1], [0.5], [NaN], [1, 2, Infinity]].every((n) => throwsRange(() => plan(n, { role: "reader" }))));
  const input = { items: items(5, 20, 30), remaining, depth: 0, role: "explorer" as const, limits, agents: 1 };
  const before = JSON.stringify(input);
  check("handoff: the same input gives the same plan and is not changed", same(planHandoff(input), planHandoff(input)) && JSON.stringify(input) === before);
}

// ── Generated trees ──
function random(seed: number) {
  let s = seed >>> 0;
  const next = () => { s = (s + 0x6d2b79f5) >>> 0; let t = s; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
  return { upTo: (n: number) => Math.floor(next() * (n + 1)), chance: (p: number) => next() < p };
}
type Problem = (rule: string, detail: string) => void;

/** One generated run. Each task draws from a generator of its own, so that timing does not change what it does. */
async function schedule(seed: number, problem: Problem) {
  const r = random(seed);
  const limits = { concurrency: 1 + r.upTo(2), maxAgents: 2 + r.upTo(12), maxDepth: r.upTo(4), graceMs: r.upTo(30), budget: { steps: 20 + r.upTo(200), modelCalls: r.upTo(20), tokens: r.upTo(2000), wallClockMs: 100 + r.upTo(500) } };
  const clock = new Clock();
  const inFrame = new Map<Frame, string>();
  const gone = new Set<Frame>();
  const alive = new Set<Frame>();
  const provider: FrameProvider<Frame> = {
    create: async (n) => {
      const mine = random(seed * 31 + n);
      await clock.sleep(mine.upTo(5));
      if (mine.chance(0.15)) throw new Error("no frame");
      const f = { n };
      alive.add(f);
      if (alive.size > limits.concurrency) problem("2", "more frames alive than concurrency");
      return f;
    },
    dispose: (f) => { if (gone.has(f)) problem("4", "disposed of twice"); gone.add(f); alive.delete(f); },
  };
  const events: AgentEvent[] = [];
  const swarm: Swarm<Frame> = new Swarm<Frame>({ id: `g${seed}`, limits, frames: provider, now: clock.now, timers: clock.timers, onEvent: (e) => { events.push(e); if (e.seq % 7 === 0) accounts(); } });
  const state = (swarm as unknown as { state: State }).state;
  const facts = (swarm as unknown as { facts: Fact[] }).facts;
  const inLane = new Map<string, string>();
  let spawnCalls = 0;
  const firsts = new Map<string, string>();
  const values = new Map<string, Set<string>>();

  const D = ["steps", "modelCalls", "tokens"] as const;
  /** The accounting sentence, from the record alone. */
  const leftOf = (rec: SwarmRecord, a: AgentRecord, d: (typeof D)[number]) =>
    a.budget[d] - a.spent[d] - rec.agents.filter((c) => c.parentId === a.id).reduce((n, c) => n + c.budget[d] - (c.returned?.[d] ?? 0), 0);
  const accounts = () => {
    const rec = swarm.record();
    for (const d of D) {
      if (rec.agents.some((a) => leftOf(rec, a, d) < 0)) problem("1", `less than nothing left of ${d}`);
      if (rec.agents.reduce((n, a) => n + a.spent[d], 0) > limits.budget[d]) problem("1", `more ${d} spent than there were`);
    }
    if (rec.agents.length > limits.maxAgents || rec.agents.some((a) => a.depth > limits.maxDepth)) problem("2", "too many or too deep");
    return rec;
  };

  const task = (mySeed: number): Task => async (ctx) => {
    const my = random(mySeed);
    const deaf = my.chance(0.2); // ignores its signal
    const hs: AgentHandle<unknown>[] = [];
    const pause = (ms: number) => deaf ? clock.sleep(ms) : Promise.race([clock.sleep(ms), new Promise<void>((_, no) => { if (ctx.signal.aborted) no(new Error("aborted")); ctx.signal.addEventListener("abort", () => no(new Error("aborted"))); })]);
    const mine = () => {
      const rec = accounts();
      const me = rec.agents.find((a) => a.id === ctx.id)!;
      const has = ctx.remaining();
      if (me.status === "running" && D.some((d) => has[d] !== leftOf(rec, me, d))) problem("1", "remaining() and the record differ");
    };
    for (let i = ctx.depth === 0 ? 6 + my.upTo(6) : my.upTo(7); i >= 0; i--) {
      const what = my.upTo(14);
      if (what <= 1) await pause(my.upTo(40));
      else if (what === 2) { for (let n = my.upTo(20); n >= 0; n--) ctx.step(`s${n}`); }
      else if (what === 3) ctx.charge({ modelCalls: my.upTo(3), tokens: my.chance(0.1) ? 0.5 : my.upTo(300) });
      else if (what <= 6 || what >= 12) {
        const has = ctx.remaining().steps;
        const role = (["explorer", "explorer", "planner", "reader", "verifier", "coordinator"] as const)[my.upTo(5)];
        const budget = { steps: my.chance(0.1) ? has + 1 : my.upTo(has), ...(my.chance(0.3) ? { tokens: my.upTo(400) } : {}), ...(my.chance(0.3) ? { wallClockMs: my.upTo(200) } : {}) };
        const childSeed = mySeed * 7 + i + 1;
        const could = ctx.canSpawn(budget);
        const h = ctx.spawn(spec(role, budget.steps, task(childSeed), { budget }));
        spawnCalls += 1;
        if (could.ok !== (h !== null)) problem("3", "canSpawn and spawn differ");
        if (h) hs.push(h);
      } else if (what <= 8) {
        const ms = my.upTo(30);
        await ctx.withFrame(async (f) => {
          const frame = f as Frame;
          if (inFrame.has(frame) || gone.has(frame)) problem("2", "a frame with two agents, or one that was taken away");
          inFrame.set(frame, ctx.id);
          if ([...inFrame.keys()].filter((x) => !gone.has(x)).length > limits.concurrency) problem("2", "more frames in use than concurrency");
          ctx.step("in frame");
          try { if (my.chance(0.05)) await never(); await pause(ms); } finally { inFrame.delete(frame); }
        }).catch((e) => { if (e instanceof SwarmMisuse && ROLE_PROFILES[ctx.role].frame) problem("4", String(e)); });
      } else if (what === 9) {
        const lane = `l${my.upTo(1)}`;
        await ctx.exclusive(lane, async () => {
          const other = inLane.get(lane);
          if (other && state.agents.get(other)!.task === "open") problem("2", "a lane with two agents");
          inLane.set(lane, ctx.id);
          try { if (my.chance(0.05)) await never(); await pause(my.upTo(20)); } finally { if (inLane.get(lane) === ctx.id) inLane.delete(lane); }
        }).catch(() => {});
      } else if (what === 10) {
        const key = `k${my.upTo(2)}`;
        const value = `v${my.upTo(2)}`;
        const answer = ctx.observe(key, value);
        if (answer !== "refused") {
          const expected = !firsts.has(key) ? "first" : firsts.get(key) === value ? "same" : "conflict";
          if (answer !== expected) problem("7", `${answer}, not ${expected}`);
          if (expected === "first") firsts.set(key, value);
          if (expected === "conflict") values.set(key, (values.get(key) ?? new Set()).add(value));
        }
      } else if (hs.length > 0) {
        const some = hs.slice(0, 1 + my.upTo(hs.length - 1)).reverse();
        const got = await ctx.join(some);
        if (!same(got.map((o) => o.id), some.map((h) => h.id))) problem("6", "join out of order");
      }
      mine();
    }
    if (my.chance(0.08)) return never();
    if (my.chance(0.1)) throw new Error("gave up");
    if (my.chance(0.7)) await ctx.join(hs);
    return my.upTo(9);
  };

  if (r.chance(0.3)) clock.timers.set(() => swarm.cancel("person"), r.upTo(300));
  if (r.chance(0.4)) clock.timers.set(() => swarm.cancel("branch", "a0.1"), r.upTo(200));
  let at: number | undefined;
  let end: { outcome: AgentOutcome<unknown>; record: SwarmRecord } | undefined;
  void swarm.run({ role: "explorer", goal: "root", task: task(seed * 101) as never }).then((e) => { at = clock.t; end = e; });
  await clock.advance(limits.budget.wallClockMs + limits.graceMs);
  if (!end) { problem("5", "run has not resolved at deadline plus grace"); return ""; }
  const atEnd = JSON.stringify([end, events]);
  await clock.advance(1000); // whatever was abandoned goes on for a while

  const rec = accounts();
  const spentBelow = (a: AgentRecord, d: (typeof D)[number]): number => a.spent[d] + rec.agents.filter((c) => c.parentId === a.id).reduce((n, c) => n + spentBelow(c, d), 0);
  for (const a of rec.agents) {
    if (a.parentId !== null && D.some((d) => a.returned![d] !== a.budget[d] - spentBelow(a, d))) problem("1", `${a.id} gave back something else than it had left`);
    if (a.status === "running" || a.endedAt === undefined) problem("3", `${a.id} never ended`);
    if (events.filter((e) => e.kind === "ended" && e.agentId === a.id).length !== 1) problem("3", `${a.id} did not end once`);
    if (a.endedAt! > a.deadlineAt + limits.graceMs) problem("5", `${a.id} ended too late`);
    const parent = rec.agents.find((p) => p.id === a.parentId);
    if (parent && (a.endedAt! > parent.endedAt! || a.deadlineAt > parent.deadlineAt)) problem("3", `${a.id} outlived its parent`);
    if (!same(a.children, a.children.map((_, i) => `${a.id}.${i + 1}`))) problem("6", `children of ${a.id}`);
  }
  if (rec.agents.length - 1 + rec.refusals.length !== spawnCalls) problem("3", "a spawn call was lost");
  if (rec.refusals.length !== events.filter((e) => e.kind === "refused").length) problem("3", "a refusal without its event");
  if (alive.size > 0) problem("4", "a frame was not disposed of");
  if (state.queue.length + state.held.size + state.lanes.size > 0) problem("4", "someone is still in a queue");
  // In the order they asked: when one is given a frame, everyone who asked before it has one or has left.
  const line: string[] = [];
  for (const f of facts) {
    if (f.type === "frame_asked") line.push(f.agentId);
    if (f.type === "frame_left") line.splice(line.indexOf(f.agentId), 1);
    if (f.type === "frame_given" && line.shift() !== f.agentId) problem("4", "a frame out of turn");
  }
  if (!events.every((e, i) => e.seq === i + 1)) problem("6", "seq");
  if (!same(swarm.observations().map((o) => [o.key, o.value]), [...firsts])) problem("7", "a first value is gone");
  if (rec.conflicts.length !== [...values.values()].reduce((n, v) => n + v.size, 0)) problem("7", "a conflict is missing or double");
  end.record.agents.length = 0;
  rec.agents[0].spent.steps = -1;
  if (swarm.record().agents[0].spent.steps < 0) problem("8", "the record is not a copy");
  // This design's own: nothing is reported that the log does not say.
  const again = replay(emptyState(`g${seed}`, swarm.record().limits, 0), facts);
  if (!same(recordOf(again.state), swarm.record()) || !same(again.events, events)) problem("log", "folding the log again gives something else");
  if (clock.pending > 0 && at === undefined) problem("5", "a timer is left");
  return atEnd;
}

async function schedules() {
  const RUNS = 400;
  const problems: Record<string, string[]> = {};
  let agents = 0;
  const reasons = new Set<string>();
  for (let seed = 1; seed <= RUNS; seed++) {
    const problem: Problem = (rule, detail) => void (problems[rule] ??= []).push(`seed ${seed}: ${detail}`);
    const first = await schedule(seed, problem);
    if (first !== (await schedule(seed, problem))) problem("6", "the same tasks and timing gave another record");
    if (!first) continue;
    const { record } = (JSON.parse(first) as [{ record: SwarmRecord }])[0];
    agents += record.agents.length;
    for (const a of record.agents) reasons.add(a.reason ?? a.status);
    for (const f of record.refusals) reasons.add(f.reason);
  }
  const rules: [string, string][] = [["1", "budgets hold"], ["2", "limits hold"], ["3", "nothing is lost"], ["4", "no standing still"], ["5", "a task is a guest"], ["6", "order and ids"], ["7", "observations are kept"], ["8", "copies"], ["log", "the log alone gives the record and the events"]];
  for (const [rule, name] of rules) check(`${RUNS} generated trees: ${name}`, !problems[rule], (problems[rule] ?? []).slice(0, 3).join("; "));
  const wanted = ["done", "failed: gave up", "budget: time", "no end in time", "parent ended", "person", "branch", "role", "depth", "agents", "budget"];
  check("the generated trees reach every way to end and to be refused", agents > RUNS * 3 && wanted.every((x) => reasons.has(x)), `${agents} agents, missing: ${wanted.filter((x) => !reasons.has(x))}`);
}

void (async () => {
  const parts = [limitsAndRoles, endings, budgets, deadlines, spawning, cancelling, guests, framesCases, lanes, observing, reporting, handoff, schedules];
  for (const part of parts) {
    try { await part(); } catch (e) { check(`${part.name} ran to its end`, false, String((e as Error)?.stack ?? e)); }
  }
  await flush();
  check("nothing a task did reached the process", strays.length === 0, strays);
  console.log(failed ? `\n${failed} of ${count} check(s) failed` : `\n${count} checks\nAll checks passed`);
  process.exit(failed ? 1 : 0);
})();
