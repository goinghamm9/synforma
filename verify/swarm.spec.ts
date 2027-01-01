/**
 * The core of the swarm runtime (no browser, no key, no real time). Run from synforma/:
 *   npx --yes tsx@4 verify/swarm.spec.ts
 * Everything runs on a clock the test moves. The cases follow the sections of the brief; the seeded schedules at the
 * end run generated trees of well and badly behaved tasks and check the eight properties after each. The ledger is
 * audited after every event of every run.
 */
import {
  DEFAULT_SWARM_LIMITS, planHandoff, ROLE_PROFILES, Swarm, SwarmCancelled, SwarmMisuse,
  type AgentBudget, type AgentContext, type AgentEvent, type AgentHandle, type AgentOutcome, type AgentRecord, type AgentRole,
  type AgentSpec, type FrameProvider, type HandoffInput, type SwarmLimits, type SwarmRecord, type Timers,
} from "../lib/synforma/swarm/index";
import { auditLedger, type Account } from "../lib/synforma/swarm/ledger";
import { AGENT_LIFE, graceOf, PERMISSIONS, SLOT_LIFE, USE_LIFE } from "../lib/synforma/swarm/tables";

let failed = 0;
function check(name: string, ok: boolean, detail = "") {
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${!ok && detail ? ` — ${detail}` : ""}`);
  if (!ok) failed += 1;
}
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
const show = (x: unknown) => JSON.stringify(x)?.slice(0, 600);

// ── A clock the test moves ──

/** Lets every microtask that is due run. No time passes on the test's clock. */
const settle = () => new Promise<void>((resolve) => setImmediate(resolve));

class Clock {
  t = 1_000;
  private next = 1;
  private waiting = new Map<number, { at: number; fn: () => void }>();
  /** The swarm's own timers, counted apart from those of the tasks. */
  swarmTimers = new Set<unknown>();
  longest = 0;
  /** How long a timer of the swarm really takes: one of a host can be early, or late. */
  takes = (ms: number) => ms;
  /** What the next readings say; the clock stands at the last of them afterwards. */
  readings: number[] = [];
  /** How far the clock moves on by itself at a reading. */
  tick = () => 0;
  /** How far what the clock says is behind what its timers count. */
  behind = 0;
  now = () => (this.t = this.readings.shift() ?? this.t + this.tick()) - this.behind;
  set = (fn: () => void, ms: number) => {
    const id = this.next++;
    this.waiting.set(id, { at: this.t + Math.max(0, ms), fn });
    return id;
  };
  timers: Timers = {
    set: (fn, ms) => {
      this.longest = Math.max(this.longest, ms);
      const id = this.set(() => (this.swarmTimers.delete(id), fn()), this.takes(ms));
      this.swarmTimers.add(id);
      return id;
    },
    clear: (id) => {
      this.swarmTimers.delete(id);
      this.waiting.delete(id as number);
    },
  };
  sleep = (ms: number) => new Promise<void>((resolve) => void this.set(resolve, ms));
  /** Fires everything due in one go, as a host that runs its timers in a loop: no promise moves on in between. */
  async advanceAtOnce(ms: number) {
    this.t += ms;
    for (let round = 0; round < 50; round++) {
      await settle();
      for (let due = this.due(); due; due = this.due()) { this.waiting.delete(due[0]); due[1].fn(); }
    }
  }
  /** Of timers due at the same moment, the one set last fires first. */
  lastFirst = false;
  private due(until = this.t) {
    return [...this.waiting].filter(([, w]) => w.at <= until).sort((a, b) => a[1].at - b[1].at || (this.lastFirst ? b[0] - a[0] : a[0] - b[0]))[0];
  }
  /** Fires what is due, in the order of time and then of asking, and lets the tasks react after each. */
  async advance(ms: number) {
    const until = this.t + ms;
    await settle();
    for (;;) {
      const due = this.due(until);
      if (!due) break;
      this.waiting.delete(due[0]);
      this.t = Math.max(this.t, due[1].at);
      due[1].fn();
      await settle();
    }
    this.t = Math.max(this.t, until);
  }
}

interface Frame { n: number; disposed: number }
class Frames implements FrameProvider<Frame> {
  made: Frame[] = [];
  asked: number[] = [];
  mostAlive = 0;
  constructor(private how: (index: number, make: () => Frame) => Promise<Frame> | Frame = (_i, make) => make()) {}
  create(index: number) {
    this.asked.push(index);
    return this.how(index, () => {
      const frame = { n: index, disposed: 0 };
      this.made.push(frame);
      this.mostAlive = Math.max(this.mostAlive, this.made.filter((f) => !f.disposed).length);
      return frame;
    });
  }
  dispose(frame: Frame) {
    frame.disposed += 1;
  }
  get allGone() {
    return this.made.every((f) => f.disposed === 1);
  }
}

type Limits = Partial<Omit<SwarmLimits, "budget">> & { budget?: Partial<AgentBudget> };
interface Options { limits?: Limits; frames?: FrameProvider<Frame>; onEvent?: (e: AgentEvent, swarm: Swarm<Frame>) => void; onRecord?: (r: SwarmRecord) => void }
type Root = Omit<AgentSpec<unknown>, "budget"> & { budget?: Partial<AgentBudget> };

const unsound: string[] = [];
function setup(options: Options = {}) {
  const clock = new Clock();
  const events: AgentEvent[] = [];
  const audit = () => {
    const root = (swarm as unknown as { root: Account | null }).root;
    if (root) unsound.push(...auditLedger(root));
  };
  const swarm: Swarm<Frame> = new Swarm<Frame>({
    id: "s",
    limits: options.limits,
    frames: options.frames,
    now: clock.now,
    timers: clock.timers,
    onEvent: (e) => {
      events.push(e);
      audit();
      return options.onEvent?.(e, swarm);
    },
    onRecord: options.onRecord,
  });
  return { clock, events, swarm, audit };
}
type World = ReturnType<typeof setup>;

/** Runs a root to its end, however long that takes on the test's clock, and says when it ended. */
async function runRoot(world: World, root: Root, during?: (w: World) => Promise<void>) {
  let end: { outcome: AgentOutcome<unknown>; record: SwarmRecord } | undefined;
  let at = 0;
  void world.swarm.run(root).then((r) => ((end = r), (at = world.clock.t)));
  await settle();
  await during?.(world);
  for (let i = 0; i < 400 && !end; i++) await world.clock.advance(500);
  if (!end) throw new Error("the run did not end");
  const ended = end as { outcome: AgentOutcome<unknown>; record: SwarmRecord };
  return { ...ended, at, agent: (id: string) => ended.record.agents.find((a) => a.id === id) as AgentRecord };
}
const agent = <R>(role: AgentRole, task: (ctx: AgentContext) => unknown, budget: Partial<AgentBudget> & { steps: number } = { steps: 10 }, goal = "work"): AgentSpec<R> =>
  ({ role, goal, budget, task: task as AgentSpec<R>["task"] });
const coordinator = (task: (ctx: AgentContext) => unknown, budget?: Partial<AgentBudget>): Root => ({ role: "coordinator", goal: "lead", budget, task: task as Root["task"] });
const never = () => new Promise<never>(() => {});
const aborted = (ctx: AgentContext) => new Promise<void>((resolve) => (ctx.signal.aborted ? resolve() : ctx.signal.addEventListener("abort", () => resolve())));
const errorOf = async (p: Promise<unknown>) => p.then(() => null, (e: unknown) => e);
const handlesOf = (list: (AgentHandle<unknown> | null)[]) => list.filter((h): h is AgentHandle<unknown> => h !== null);
const kinds = (events: AgentEvent[], kind: string) => events.filter((e) => e.kind === kind);

async function limitsAndVocabulary() {
  const bad: [string, Limits][] = [
    ["a fraction", { maxDepth: 1.5 }], ["a negative value", { graceMs: -1 }], ["concurrency 0", { concurrency: 0 }],
    ["maxAgents 0", { maxAgents: 0 }], ["wallClockMs 0", { budget: { wallClockMs: 0 } }], ["NaN", { budget: { tokens: NaN } }],
    ["Infinity", { budget: { steps: Infinity } }], ["a text", { maxAgents: "3" as unknown as number }], ["null", { graceMs: null as unknown as number }],
    ["a negative budget", { budget: { modelCalls: -1 } }],
  ];
  for (const [name, limits] of bad) {
    let error: unknown;
    try { setup({ limits }); } catch (e) { error = e; }
    check(`limits: ${name} throws a RangeError`, error instanceof RangeError);
  }
  const { swarm } = setup({ limits: { concurrency: 2, maxDepth: 0, graceMs: 0, budget: { tokens: 5, steps: undefined } } });
  const expected = { ...DEFAULT_SWARM_LIMITS, concurrency: 2, maxDepth: 0, graceMs: 0, budget: { ...DEFAULT_SWARM_LIMITS.budget, tokens: 5 } };
  const { limits } = swarm.record();
  check("limits: single values are overridden, the budget value by value", (Object.keys(expected) as (keyof SwarmLimits)[]).every((k) => same(limits[k], expected[k])), show(limits));
  check("defaults are those of the brief", same(DEFAULT_SWARM_LIMITS, { concurrency: 4, maxAgents: 12, maxDepth: 3, budget: { steps: 800, modelCalls: 24, tokens: 60000, wallClockMs: 120000 }, graceMs: 2000 }));
  try { (ROLE_PROFILES.reader as { spawn: boolean }).spawn = true; } catch { /* strict code throws, other code is ignored */ }
  check("a role profile cannot be widened", !ROLE_PROFILES.reader.spawn);
  const profiles = Object.entries(ROLE_PROFILES).map(([r, p]) => `${r}:${+p.frame}${+p.models}${+p.spawn}`).join(" ");
  check("the profiles are those of the brief", profiles === "coordinator:001 explorer:111 verifier:110 planner:011 reader:010", profiles);
  check("an ended agent and a use that is over change no more", Object.values(AGENT_LIFE.ended).every((n) => n === null) && Object.values(USE_LIFE.over).every((n) => n === null) && Object.entries(SLOT_LIFE.closed).every(([h, n]) => n === null || (h === "made" && n.dispose === true)));
  check("nothing a task does after it was abandoned counts", AGENT_LIFE.abandoned.task_settled === null);
  check("only an open agent may act", Object.entries(PERMISSIONS).every(([phase, row]) => Object.entries(row).every(([op, p]) => op === "join" || (p === "allowed") === (phase === "open"))));
}

/** What the other two candidates did better, brought in when the three were judged, and what the judging turned up. */
async function grafts() {
  // A person's stop before the run.
  const early = setup();
  early.swarm.cancel("not today");
  early.swarm.cancel("again");
  const before = early.swarm.record().cancelled;
  const er = await runRoot(early, coordinator(async (ctx) => [ctx.signal.aborted, ctx.step("act")]));
  check("a cancel before run holds, with its first reason", before === "not today" && same(er.outcome, { id: "a0", status: "stopped", reason: "not today", result: [true, false] }) && er.record.cancelled === "not today", show(er.outcome));
  const other = setup();
  other.swarm.cancel("nobody", "a0");
  check("a cancel of one agent before run does nothing", (await runRoot(other, coordinator(async () => 1))).outcome.status === "done");

  // Values that throw when they are read.
  const trap = { get(): never { throw new Error("trap"); } };
  const spec = (field: string) => Object.defineProperty({ ...agent("reader", async () => 1, { steps: 1 }), area: "a" }, field, trap);
  const t = setup();
  const tr = await runRoot(t, coordinator(async (ctx) => ["role", "goal", "area", "budget", "task"].map((f) => ctx.spawn(spec(f))?.id ?? null)));
  check("a spec with a part that cannot be read is an agent or a refusal", same((tr.outcome as { result: unknown }).result, [null, "a0.1", "a0.2", null, "a0.3"]) && same(tr.record.refusals.map((r) => r.reason), ["role", "budget"]) && same([tr.agent("a0.3").status, tr.agent("a0.3").reason], ["failed", "failed: the task is not a function"]), show([tr.outcome, tr.record.refusals, tr.agent("a0.3")]));
  const d = setup();
  const dr = await runRoot(d, { role: "reader", goal: "x", task: async (ctx) => {
    const stepped = ctx.step("s", Object.defineProperty({}, "ok", trap));
    const unread = ctx.charge(Object.defineProperty({ modelCalls: 1 }, "tokens", trap));
    return [stepped, unread, ctx.charge({ get tokens() { d.swarm.cancel("meanwhile"); return 5; } })];
  } });
  check("a step whose detail cannot be read is a step, a cost that cannot be read or that cancels is refused", same((dr.outcome as { result: unknown }).result, [true, false, false]) && same(dr.agent("a0").spent, { steps: 1, modelCalls: 0, tokens: 0 }) && kinds(d.events, "step").length === 1, show([dr.outcome, dr.agent("a0").spent]));
  const m = setup();
  const mr = await runRoot(m, coordinator(async () => { throw { message: "no error class" }; }));
  check("the message of a thrown object that is no Error is kept", same(mr.outcome, { id: "a0", status: "failed", reason: "failed: no error class" }), show(mr.outcome));

  // A refusal is seen, also when no budget is short.
  const c = setup();
  await runRoot(c, coordinator(async (ctx) => [ctx.charge({ tokens: 1 }), ctx.charge({ tokens: 2 }), ctx.charge({ modelCalls: 1 }), ctx.charge({})]));
  check("a charge by a role without models is reported once for each dimension", same(kinds(c.events, "budget").map((e) => e.data), [{ dimension: "tokens" }, { dimension: "modelCalls" }]), show(kinds(c.events, "budget")));

  // A deadline noticed late, on a clock that ticks at every reading while the timers count from one moment, as in
  // Node. Every grace timer counts from one reading. Its first part is over at once, so that the second, for what is
  // left by then, is set after the task was told. The deepest agent has the least.
  const k = new Clock();
  let ticks = 0;
  const waits: number[] = [];
  const ends: string[] = [];
  const ticking = new Swarm({ id: "t", limits: { graceMs: 100, budget: { wallClockMs: 1_000 } }, now: () => k.t + ticks++, timers: { set: (fn, ms) => (waits.push(ms), k.timers.set(fn, ms)), clear: k.timers.clear }, onEvent: (e) => { if (e.kind === "ended") ends.push(e.agentId); } });
  const deeper = async (ctx: AgentContext): Promise<unknown> => { const h = ctx.spawn(agent("explorer", deeper, { steps: 0 })); return h ? ctx.join([h]) : never(); };
  void ticking.run({ role: "explorer", goal: "x", task: async (ctx) => {
    const all = deeper(ctx);
    await k.sleep(10);
    k.t += 990;
    ctx.step("too late");
    return all;
  } });
  await k.advance(3_000);
  const ended = ticking.record().agents;
  check("grace periods that start together end children first on a ticking clock", waits.length === 12 && waits.slice(4, 8).every((ms) => ms === 0) && waits.slice(8).every((ms, i) => ms > (i ? waits[7 + i] : 0)) && same(ended.map((x) => x.reason), ["budget: time", "budget: time", "budget: time", "no end in time"]) && same(ends, ["a0.1.1.1", "a0.1.1", "a0.1", "a0"]), show([waits, ended.map((x) => x.reason)]));

  // A clock with fractions, such as performance.now.
  const f = setup();
  f.clock.t += 0.3;
  const fr = await runRoot(f, coordinator(async (ctx) => {
    await f.clock.sleep(10.4);
    const time = ctx.remaining().wallClockMs;
    return [Number.isInteger(time), ctx.spawn(agent("reader", async () => 1)) !== null, ctx.spawn(agent("reader", async () => 1, { steps: 1, wallClockMs: time })) !== null];
  }));
  check("what is left is whole milliseconds, and can be given to a child", same((fr.outcome as { result: unknown }).result, [true, true, true]) && fr.record.agents.every((a) => a.deadlineAt <= fr.agent("a0").deadlineAt), show(fr.outcome));
}

async function endings() {
  const one = async (task: (ctx: AgentContext, w: World) => unknown, during?: (w: World) => Promise<void>) => {
    const w = setup();
    return { ...(await runRoot(w, coordinator((ctx) => task(ctx, w)), during)), events: w.events, w };
  };
  const done = await one(async () => 7);
  check("a task that returns is done with its result", same(done.outcome, { id: "a0", status: "done", result: 7 }) && done.agent("a0").status === "done" && done.agent("a0").reason === undefined, show(done.outcome));
  check("a root that ends says so once, and leaves no timer", kinds(done.events, "ended").length === 1 && done.w.clock.swarmTimers.size === 0 && done.record.endedAt === done.agent("a0").endedAt);
  check("a spawned event carries role, depth and steps", same(done.events[0], { seq: 1, swarmId: "s", agentId: "a0", parentId: null, t: 1000, kind: "spawned", label: "lead", data: { role: "coordinator", depth: 0, steps: 800 } }), show(done.events[0]));
  const threw = await one(async () => { throw new Error("x".repeat(500)); });
  check("a task that throws has failed, its reason cut", threw.outcome.status === "failed" && threw.outcome.reason === `failed: ${"x".repeat(192)}`, show(threw.outcome));
  const sync = await one(() => { throw new Error("at once"); });
  check("a task that throws at once has failed", same(sync.outcome, { id: "a0", status: "failed", reason: "failed: at once" }), show(sync.outcome));
  check("an ended event carries the status and the reason", same(sync.events.at(-1)?.data, { status: "failed", reason: "failed: at once" }));
  const plain = await one(() => 5);
  check("a task that returns no promise is done with that value", same(plain.outcome, { id: "a0", status: "done", result: 5 }));
  const noTask = setup();
  check("a task that is no function is a failure", (await runRoot(noTask, { role: "reader", goal: "x", task: 3 as never })).outcome.status === "failed");
  for (const [name, thrown] of [["nothing", undefined], ["an object without text", Object.create(null)], ["an error whose message throws", Object.defineProperty(new Error(), "message", { get() { throw new Error("no"); } })]] as const) {
    check(`throwing ${name} is a failure`, (await one(async () => { throw thrown; })).outcome.status === "failed");
  }
  const thenable = await one(() => ({ get then() { throw new Error("then"); } }));
  check("a result whose then throws is a failure", thenable.outcome.status === "failed");

  const partial = await one(async (ctx, w) => { await aborted(ctx); await w.clock.sleep(1_999); return "half"; }, async (w) => w.swarm.cancel("stop it"));
  check("a stopped agent keeps what its task returned within the grace period", same(partial.outcome, { id: "a0", status: "stopped", reason: "stop it", result: "half" }), show(partial.outcome));
  check("the record says why the whole run was cancelled", partial.record.cancelled === "stop it" && partial.agent("a0").reason === "stop it");
  const threwLate = await one(async (ctx) => { await aborted(ctx); throw new Error("x"); }, async (w) => w.swarm.cancel("stop it"));
  check("a stopped agent whose task threw is stopped, without a result", same(threwLate.outcome, { id: "a0", status: "stopped", reason: "stop it" }), show(threwLate.outcome));
  const late = await one(async (_ctx, w) => { await w.clock.sleep(2_500); return "late"; }, async (w) => { w.swarm.cancel("stop it"); await w.clock.advance(5_000); });
  check("a task that settles after the grace period is abandoned and its result ignored", same(late.outcome, { id: "a0", status: "stopped", reason: "no end in time" }) && late.at === 3_000 && kinds(late.events, "ended").length === 1, show([late.outcome, late.at]));
  check("nothing of it is recorded later", same(late.w.swarm.record(), late.record));

  const hung = await one(never);
  check("a root that never settles ends at its deadline plus the grace period", hung.outcome.status === "stopped" && hung.at === 1_000 + 120_000 + 2_000, String(hung.at));
  const timed = await one(async (ctx) => { await aborted(ctx); return ctx.signal.reason; });
  check("a deadline aborts with its reason", same(timed.outcome, { id: "a0", status: "stopped", reason: "budget: time", result: "budget: time" }) && timed.record.cancelled === undefined && timed.at === 121_000, show([timed.outcome, timed.at]));

  const both = await one(async (ctx) => aborted(ctx), async (w) => { w.clock.set(() => w.swarm.cancel("by hand"), 120_000); });
  check("a deadline and a cancel at the same instant end it once, with the first cause", kinds(both.events, "ended").length === 1 && (both.outcome as { reason: string }).reason === "budget: time" && both.record.cancelled === undefined, show(both.outcome));

  const w = setup();
  await runRoot(w, coordinator(async () => 1));
  w.swarm.cancel("too late");
  w.swarm.cancel("nobody", "a0.9");
  check("cancelling after the end or an unknown id does nothing", w.swarm.record().cancelled === undefined && w.swarm.record().agents[0].status === "done");
  check("a second run rejects with a RangeError", (await errorOf(w.swarm.run(coordinator(async () => 1)))) instanceof RangeError);

  const lowered = await runRoot(setup(), coordinator(async () => 1, { steps: 5, tokens: 1_000_000 }));
  check("the root's budget is the limits' lowered by what run is given", same(lowered.agent("a0").budget, { steps: 5, modelCalls: 24, tokens: 60_000, wallClockMs: 120_000 }), show(lowered.agent("a0").budget));
  check("a root budget that is no count rejects", (await errorOf(setup().swarm.run(coordinator(async () => 1, { steps: -1 })))) instanceof RangeError);

  const long = setup({ limits: { budget: { wallClockMs: 2 ** 32 } } });
  const longRun = long.swarm.run(coordinator(async () => { await long.clock.sleep(1_000); return "ok"; }));
  await long.clock.advance(1_000);
  check("a deadline beyond the host's longest timer does not fire at once", (await longRun).outcome.status === "done" && long.clock.longest <= 2 ** 31 - 1);
  const far = setup({ limits: { graceMs: 0, budget: { wallClockMs: 2 ** 32 } } });
  let farAt = 0;
  void far.swarm.run(coordinator(never)).then(() => (farAt = far.clock.t));
  await far.clock.advance(2 ** 32 + 10);
  check("and it does fire when it is due", farAt === 1_000 + 2 ** 32, String(farAt));
}

async function budgets() {
  const seen: unknown[] = [];
  const w = setup({ limits: { budget: { steps: 3, modelCalls: 2, tokens: 10 } } });
  const r = await runRoot(w, { role: "planner", goal: "count", task: async (ctx) => {
    seen.push(ctx.step("a"), ctx.step("b", { ok: false, durationMs: 4 }), ctx.step("c"), ctx.step("d"), ctx.step("e"));
    seen.push(ctx.charge({ modelCalls: 3 }), ctx.charge({ modelCalls: 2, tokens: 11 }), ctx.charge({ modelCalls: 2, tokens: 10 }), ctx.charge({ tokens: 1 }), ctx.charge({ modelCalls: 0 }));
    seen.push(ctx.charge({ tokens: -1 }), ctx.charge({ tokens: 0.5 }), ctx.charge({ tokens: NaN }), ctx.charge({ tokens: "1" as unknown as number }), ctx.charge(null as never), ctx.charge(4 as never));
    return ctx.remaining();
  } });
  check("steps and charges succeed up to the budget and not beyond", same(seen, [true, true, true, false, false, false, false, true, false, true, false, false, false, false, false, false]), show(seen));
  check("a refused charge charges nothing, and the spending is recorded", same(r.agent("a0").spent, { steps: 3, modelCalls: 2, tokens: 10 }) && same((r.outcome as { result: AgentBudget }).result, { steps: 0, modelCalls: 0, tokens: 0, wallClockMs: 120_000 }));
  check("one budget event for each dimension", same(kinds(w.events, "budget").map((e) => e.data), [{ dimension: "steps" }, { dimension: "modelCalls" }, { dimension: "tokens" }]), show(kinds(w.events, "budget")));
  check("a step event carries label, ok and durationMs; a refused step leaves none", same(kinds(w.events, "step").map((e) => [e.label, e.ok, e.durationMs]), [["a", undefined, undefined], ["b", false, 4], ["c", undefined, undefined]]));

  const c = setup();
  let charged: unknown;
  await runRoot(c, coordinator(async (ctx) => { charged = [ctx.charge({ tokens: 1 }), ctx.charge({})]; }));
  check("a role without models is refused every charge of more than nothing", same(charged, [false, true]) && c.swarm.record().agents[0].spent.tokens === 0);

  const d = setup({ limits: { budget: { steps: 100, modelCalls: 10, tokens: 999 } } });
  const notes: Record<string, unknown> = {};
  const dr = await runRoot(d, coordinator(async (ctx) => {
    const a = ctx.spawn(agent("planner", async (c1) => {
      c1.step("x");
      c1.charge({ tokens: 5 });
      const g = c1.spawn(agent("reader", async (c2) => { c2.step("y"); await d.clock.sleep(50); throw new Error("gone"); }, { steps: 10, modelCalls: 1, tokens: 20 }));
      notes.childLeft = c1.remaining();
      await c1.join([g!]);
      notes.childBack = c1.remaining();
    }, { steps: 33 }));
    notes.rootLeft = ctx.remaining();
    await ctx.join([a!]);
    notes.rootBack = ctx.remaining();
  }));
  check("a dimension not given is the parent's rest times the share of steps, rounded down", same(dr.agent("a0.1").budget, { steps: 33, modelCalls: 3, tokens: 329, wallClockMs: 120_000 }), show(dr.agent("a0.1").budget));
  check("a child's budget is taken out of the parent's", same(notes.rootLeft, { steps: 67, modelCalls: 7, tokens: 670, wallClockMs: 120_000 }) && same(notes.childLeft, { steps: 22, modelCalls: 2, tokens: 304, wallClockMs: 120_000 }), show(notes));
  check("what was not spent goes back up two levels, also from a child that failed", same(notes.childBack, { steps: 31, modelCalls: 3, tokens: 324, wallClockMs: 119_950 }) && same(notes.rootBack, { steps: 98, modelCalls: 10, tokens: 994, wallClockMs: 119_950 }), show(notes));
  check("the record says what went back", same(dr.agent("a0.1.1").returned, { steps: 9, modelCalls: 1, tokens: 20 }) && same(dr.agent("a0.1").returned, { steps: 31, modelCalls: 3, tokens: 324 }) && dr.agent("a0").returned === undefined);

  const spawns = setup({ limits: { maxAgents: 50, budget: { steps: 49, modelCalls: 49, tokens: 7 } } });
  const sr = await runRoot(spawns, coordinator(async (ctx) => {
    const idle = async () => {};
    const tries: [string, unknown][] = [
      ["one more step than is left", { steps: 50 }], ["one more token", { steps: 1, tokens: 8 }], ["one more call", { steps: 1, modelCalls: 50 }],
      ["a fraction", { steps: 1.5 }], ["a negative", { steps: 1, tokens: -1 }], ["no steps", { tokens: 1 }], ["a bad time", { steps: 1, wallClockMs: -5 }],
      ["NaN", { steps: NaN }], ["null", null], ["null inside", { steps: 1, tokens: null }], ["a text", { steps: "5" }],
    ];
    for (const [name, budget] of tries) {
      const can = ctx.canSpawn(budget === null ? {} : (budget as AgentBudget));
      const handle = ctx.spawn({ role: "reader", goal: name, budget: budget as AgentBudget, task: idle });
      check(`a spawn that asks for ${name} is refused with budget`, handle === null && !can.ok && can.reason === "budget");
    }
    notes.one = ctx.canSpawn({ steps: 1 });
    const exact = ctx.spawn(agent("reader", idle, { steps: 49, tokens: 7 }));
    notes.emptied = ctx.remaining();
    const zero = ctx.spawn(agent("reader", idle, { steps: 0 }));
    notes.step = ctx.step("none left");
    await ctx.join([exact!, zero!]);
    notes.single = ctx.spawn(agent("reader", idle, { steps: 1 }))?.id;
  }));
  check("exactly all that is left can be given; then there is nothing", same(notes.emptied, { steps: 0, modelCalls: 0, tokens: 0, wallClockMs: 120_000 }) && notes.step === false && same(sr.agent("a0.2").budget, { steps: 0, modelCalls: 0, tokens: 0, wallClockMs: 120_000 }), show(notes));
  check("a share of 1 in 49 of 49 is 1", sr.agent("a0.3").budget.modelCalls === 1 && notes.single === "a0.3", show(sr.agent("a0.3")));
  check("refused spawns are in the record with their goal and use up no id", sr.record.refusals.length === 11 && sr.record.refusals[0].goal === "one more step than is left" && sr.record.refusals.every((x) => x.reason === "budget" && x.agentId === "a0"));

  const t = setup();
  const tr = await runRoot(t, coordinator(async (ctx) => {
    await t.clock.sleep(100);
    const short = ctx.spawn(agent("reader", aborted, { steps: 1, wallClockMs: 300 }));
    const greedy = ctx.spawn(agent("reader", aborted, { steps: 1, wallClockMs: 999_999 }));
    notes.time = ctx.remaining().wallClockMs;
    notes.outcomes = await ctx.join([short!, greedy!]);
  }, { wallClockMs: 1_000 }));
  check("a child reaches its own deadline before its parent", tr.agent("a0.1").deadlineAt === 1_400 && tr.agent("a0.1").endedAt === 1_400 && tr.agent("a0.1").reason === "budget: time");
  check("a child's deadline is cut to its parent's, and time is not taken from the parent", tr.agent("a0.2").deadlineAt === tr.agent("a0").deadlineAt && tr.agent("a0.2").budget.wallClockMs === 900 && notes.time === 900, show(tr.agent("a0.2")));

  const o = setup();
  const or = await runRoot(o, coordinator(async (ctx) => {
    o.clock.t += 120_500; // the clock moved on, the timers have not fired yet
    notes.overdue = [ctx.canSpawn(), o.events.length, ctx.signal.aborted, ctx.step("late"), ctx.signal.aborted];
    return never();
  }));
  check("after its deadline an agent is stopped even when the timer is late", same(notes.overdue, [{ ok: false, reason: "cancelled" }, 1, true, false, true]), show(notes.overdue));
  check("and a late timer does not add to the grace period", or.agent("a0").endedAt === 1_000 + 120_000 + 2_000, String(or.agent("a0").endedAt));
}

async function spawning() {
  const notes: Record<string, unknown> = {};
  const w = setup({ limits: { maxAgents: 5, budget: { steps: 100 } } });
  const ids: (string | undefined)[] = [];
  const r = await runRoot(w, coordinator(async (ctx) => {
    let started = false;
    const a = ctx.spawn(agent("explorer", async (c1) => {
      started = true;
      const b = c1.spawn(agent("explorer", async (c2) => {
        const c = c2.spawn(agent("explorer", async (c3) => {
          notes.deep = [c3.canSpawn(), c3.spawn(agent("reader", async () => 1, { steps: 0 }, "too deep"))];
          return c3.depth;
        }, { steps: 1 }));
        return c2.join([c!]);
      }, { steps: 5 }));
      ids.push(b?.id);
      return c1.join([b!]);
    }, { steps: 50 }, "g".repeat(300)));
    notes.started = started;
    const q = ctx.spawn(agent("reader", async (c) => { notes.reader = [c.canSpawn(), c.spawn(agent("reader", async () => 1, { steps: 0 }, "not mine"))]; }, { steps: 1 }));
    ids.push(a?.id, q?.id);
    await ctx.join([a!, q!]);
    notes.many = [ctx.canSpawn(), ctx.spawn(agent("reader", async () => 1, { steps: 0 }, "one more"))];
    notes.unknown = ctx.spawn(agent("boss" as AgentRole, async () => 1));
    notes.proto = ctx.spawn(agent("constructor" as AgentRole, async () => 1));
    notes.nothing = ctx.spawn(null as never);
  }));
  check("a task starts in a later microtask, not inside spawn", notes.started === false);
  check("ids follow the tree and the order of the spawns", same(ids, ["a0.1", "a0.2", "a0.1.1"]) && same(r.record.agents.map((x) => x.id), ["a0", "a0.1", "a0.1.1", "a0.1.1.1", "a0.2"]), show(ids));
  check("the record knows parents, children and depths", r.agent("a0.1.1").parentId === "a0.1" && same(r.agent("a0").children, ["a0.1", "a0.2"]) && r.agent("a0.1.1.1").depth === 3);
  check("a spawn one deeper than allowed is refused with depth", same(notes.deep, [{ ok: false, reason: "depth" }, null]), show(notes.deep));
  check("a role that may not spawn is refused with role", same(notes.reader, [{ ok: false, reason: "role" }, null]));
  check("one agent more than allowed is refused with agents, ended ones counted", same(notes.many, [{ ok: false, reason: "agents" }, null]));
  check("an unknown role or no specification at all is refused", notes.unknown === null && notes.proto === null && notes.nothing === null);
  check("every refusal is recorded with its reason and has an event", same(r.record.refusals.map((x) => x.reason).sort(), ["agents", "depth", "role", "role", "role", "role"]) && same(kinds(w.events, "refused").map((e) => e.data?.reason), r.record.refusals.map((x) => x.reason)) && kinds(w.events, "refused").some((e) => e.label === "one more" && e.agentId === "a0"), show(r.record.refusals));
  check("a goal is cut to 200 characters in the record and 120 in an event", r.agent("a0.1").goal.length === 200 && w.events.find((e) => e.agentId === "a0.1")?.label?.length === 120);

  // Two reasons apply at once: the first in the brief's order is the answer.
  const order = setup({ limits: { maxAgents: 2, maxDepth: 1, budget: { steps: 10 } } });
  const or = await runRoot(order, coordinator(async (ctx) => {
    const child = ctx.spawn(agent("explorer", async (c) => { c.spawn(agent("reader", async () => 1, { steps: 99 }, "depth first")); }, { steps: 1 }));
    await ctx.join([child!]);
    ctx.spawn(agent("reader", async () => 1, { steps: 99 }, "agents first"));
    order.swarm.cancel("stop");
    ctx.spawn(agent("nobody" as AgentRole, async () => 1, { steps: 99 }, "cancelled first"));
    leaked = ctx;
  }));
  check("reasons are checked in the order of the brief", same(or.record.refusals.map((x) => x.reason), ["depth", "agents", "cancelled"]), show(or.record.refusals));
  const roleFirst = setup({ limits: { maxDepth: 0 } });
  check("role comes before depth", same((await runRoot(roleFirst, { role: "reader", goal: "r", task: async (c) => c.canSpawn() })).outcome, { id: "a0", status: "done", result: { ok: false, reason: "role" } }));

  const after = leaked!;
  const before = order.events.length;
  const late = [after.step("x"), after.charge({ tokens: 1 }), after.observe("k", "v"), after.spawn(agent("reader", async () => 1)), after.canSpawn()];
  check("a context used after the end is refused everything", same(late, [false, false, "refused", null, { ok: false, reason: "ended" }]) && order.events.length === before + 1 && order.swarm.record().refusals.at(-1)?.reason === "ended", show(late));
  check("and its waits are rejected", (await errorOf(after.withFrame(async () => 1))) instanceof SwarmCancelled && (await errorOf(after.exclusive("l", async () => 1))) instanceof SwarmCancelled);
}
let leaked: AgentContext | undefined;

async function joining() {
  const w = setup({ limits: { budget: { steps: 100 } } });
  let outcomes: AgentOutcome<unknown>[] = [];
  let again: AgentOutcome<unknown>[] = [];
  const errors: unknown[] = [];
  await runRoot(w, coordinator(async (ctx) => {
    const slow = ctx.spawn(agent("reader", async () => { await w.clock.sleep(300); return { n: 1 }; }))!;
    const bad = ctx.spawn(agent("reader", async () => { throw new Error("no"); }))!;
    const quick = ctx.spawn(agent("reader", async () => 3))!;
    outcomes = await ctx.join([slow, quick, bad, quick]);
    (outcomes[1] as { result: unknown }).result = "changed";
    again = await ctx.join([quick]);
    errors.push(await errorOf(ctx.join([null as never])), await errorOf(ctx.join([{ id: "a0" }])), await errorOf(ctx.join("a0.1" as never)));
    check("joining nobody answers at once", same(await ctx.join([]), []));
  }));
  check("join answers in the order asked, whatever ended first, and does not reject", same(outcomes.map((o) => [o.id, o.status]), [["a0.1", "done"], ["a0.3", "done"], ["a0.2", "failed"], ["a0.3", "done"]]), show(outcomes));
  check("a second join gives the same, untouched by what the caller changed", same(again, [{ id: "a0.3", status: "done", result: 3 }]), show(again));
  check("joining what is no child of one's own is misuse", errors.length === 3 && errors.every((e) => e instanceof SwarmMisuse));

  const p = setup();
  const pr = await runRoot(p, coordinator(async (ctx) => {
    ctx.spawn(agent("explorer", async (c) => { c.spawn(agent("reader", never, { steps: 1 })); c.step("x"); return never(); }, { steps: 5 }));
    ctx.spawn(agent("reader", async (c) => { await aborted(c); return "partial"; }, { steps: 5 }));
    return "early";
  }));
  check("children not joined are cancelled when the task settles, and the parent waits for them", same(pr.outcome, { id: "a0", status: "done", result: "early" }) && pr.at === 2_500 && pr.agent("a0.1.1").endedAt === 2_000 && pr.agent("a0.2").reason === "parent ended" && pr.agent("a0.1").reason === "no end in time" && pr.agent("a0.1.1").reason === "no end in time", show(pr.record.agents.map((a) => [a.id, a.reason, a.endedAt])));
  check("their budget comes back after the task has returned", same(pr.agent("a0.1").returned, { steps: 4, modelCalls: 0, tokens: 375 }), show(pr.agent("a0.1").returned));

  const f = setup();
  const fr = await runRoot(f, coordinator(async (ctx) => { ctx.spawn(agent("reader", never)); throw new Error("fell"); }), async () => { await f.clock.advance(10); f.swarm.cancel("by hand"); });
  check("an agent that failed and is cancelled while its last children end has failed; the cancel is in the record", same(fr.outcome, { id: "a0", status: "failed", reason: "failed: fell" }) && fr.record.cancelled === "by hand", show(fr.outcome));

  // The same with a clock that ticks at every reading, as a real one may.
  const tick = new Clock();
  let ticks = 0;
  const ticking = new Swarm({ id: "t", limits: { graceMs: 100, budget: { wallClockMs: 1_000 } }, now: () => tick.t + ticks++, timers: tick.timers });
  let answer: unknown;
  let timersLeft = -1;
  void ticking.run(coordinator(async (ctx) => (await ctx.join(handlesOf([ctx.spawn(agent("reader", async () => "found")), ctx.spawn(agent("explorer", async (c) => c.join(handlesOf([c.spawn(agent("explorer", async (cc) => cc.join(handlesOf([cc.spawn(agent("reader", never, { steps: 1 }))])), { steps: 2 }))]))))]))).map((x) => x.status))).then((x) => { answer = x.outcome; timersLeft = tick.swarmTimers.size; });
  await tick.advance(5_000);
  const lines = ticking.record().agents.map((a) => a.deadlineAt);
  check("no child's deadline is later than the root's because the clock ticked", lines.length === 5 && lines.every((d) => d <= lines[0]), show(lines));
  check("a parent is never abandoned before its child because the clock ticked", timersLeft === 0 && same(answer, { id: "a0", status: "stopped", reason: "budget: time", result: ["done", "stopped"] }), show(answer));

  const g = setup();
  const gr = await runRoot(g, coordinator(async (ctx) => { ctx.spawn(agent("reader", never)); return "kept"; }, { wallClockMs: 500 }));
  check("a deadline that passes while the last children end stops the agent, its result kept", same(gr.outcome, { id: "a0", status: "stopped", reason: "budget: time", result: "kept" }) && gr.at === 2_500, show([gr.outcome, gr.at]));

  // The child that hangs is abandoned first, so the parent still gets to use what the others found.
  const j = setup();
  const jr = await runRoot(j, coordinator(async (ctx) => {
    const list = [ctx.spawn(agent("reader", async () => "found")), ctx.spawn(agent("reader", never))];
    return (await ctx.join(handlesOf(list))).map((x) => x.status);
  }, { wallClockMs: 1_000 }));
  check("a parent that waits for a hanging child gets the others' results at the end", same(jr.outcome, { id: "a0", status: "stopped", reason: "budget: time", result: ["done", "stopped"] }) && jr.at === 3_500, show([jr.outcome, jr.at]));
}

async function cancelling() {
  const notes: Record<string, unknown> = {};
  const w = setup({ limits: { budget: { steps: 100 } } });
  const r = await runRoot(w, coordinator(async (ctx) => {
    const a = ctx.spawn(agent("explorer", async (c) => {
      const inner = c.spawn(agent("reader", async (cc) => { await aborted(cc); notes.inner = cc.signal.reason; return "i"; }, { steps: 2 }));
      await aborted(c);
      notes.refused = [c.step("x"), c.charge({ tokens: 1 }), c.observe("k", "v"), c.spawn(agent("reader", async () => 1)), c.canSpawn()];
      notes.frame = await errorOf(c.withFrame(async () => 1));
      return c.join([inner!]);
    }, { steps: 20 }));
    const b = ctx.spawn(agent("reader", async () => { await w.clock.sleep(500); return "fine"; }));
    return ctx.join<unknown>([a!, b!]);
  }), async () => { await w.clock.advance(50); w.swarm.cancel("r".repeat(300), "a0.1"); w.swarm.cancel("second", "a0.1"); });
  check("cancelling one subtree leaves its sibling and its parent alone", r.outcome.status === "done" && r.agent("a0.1").status === "stopped" && r.agent("a0.1.1").status === "stopped" && r.agent("a0.2").status === "done" && r.record.cancelled === undefined, show(r.record.agents.map((a) => a.status)));
  check("the reason is cut, reaches the descendants, and the first one stays", notes.inner === "r".repeat(200) && r.agent("a0.1").reason === "r".repeat(200));
  check("a cancelled agent is refused everything", same(notes.refused, [false, false, "refused", null, { ok: false, reason: "cancelled" }]) && notes.frame instanceof SwarmCancelled && w.swarm.observations().length === 0, show(notes.refused));

  const states: unknown[] = [];
  const mid = setup();
  await runRoot(mid, coordinator(never), async () => { mid.swarm.cancel("soon"); const a = mid.swarm.record().agents[0]; states.push(a.status, a.reason); });
  check("an agent that is stopping still counts as running, without a reason", same(states, ["running", undefined]));
  let nested = 0;
  let deepest = 0;
  let mine: AgentContext | undefined;
  const again = setup({ onEvent: (e, swarm) => {
    nested += 1;
    deepest = Math.max(deepest, nested);
    if (e.kind === "step") { swarm.cancel("from inside", "a0.1"); mine?.step("once more"); }
    nested -= 1;
  } });
  await runRoot(again, coordinator(async (ctx) => { mine = ctx; ctx.spawn(agent("reader", async (c) => { await aborted(c); return 1; })); ctx.step("x"); }, { steps: 20 }));
  check("a listener that acts is not called again before it has returned, and events stay in order", deepest === 1 && kinds(again.events, "step").length === 10 && again.events.every((e, i) => e.seq === i + 1));

  for (const at of ["spawned", "step", "frame", "frame_wait", "ended"] as const) {
    const frames = new Frames();
    let once = false;
    let started = 0;
    const inside = setup({ frames, limits: { concurrency: 1 }, onEvent: (e, swarm) => {
      if (once || e.kind !== at || e.agentId === "a0") return;
      once = true;
      swarm.cancel("from inside");
      swarm.cancel("again");
      throw new Error("a listener that fails");
    }, onRecord: () => { throw new Error("another"); } });
    const ir = await runRoot(inside, coordinator(async (ctx) => {
      const hs = [1, 2].map(() => ctx.spawn(agent("explorer", async (c) => { c.step("s"); return c.withFrame(async () => { started += 1; await inside.clock.sleep(10); }); })));
      return (await ctx.join(handlesOf(hs))).length;
    }));
    check(`cancelling everything from inside onEvent (${at})`, ir.record.cancelled === "from inside" && ir.outcome.status === "stopped" && frames.allGone && inside.events.every((e, i) => e.seq === i + 1) && kinds(inside.events, "ended").length === ir.record.agents.length, show(ir.record));
    if (at === "frame") check("a frame whose agent was cancelled as it got it is not used", started === 0);
  }
  const inRecord = setup({ onRecord: (x) => { if (x.agents.length === 2) inRecord.swarm.cancel("from onRecord"); } });
  const rr = await runRoot(inRecord, coordinator(async (ctx) => { ctx.spawn(agent("reader", aborted)); await aborted(ctx); }));
  check("cancelling from inside onRecord", rr.record.cancelled === "from onRecord" && rr.at === 1_000);
  const asyncListener = setup({ onEvent: (async () => { throw new Error("later"); }) as never });
  check("a listener that rejects is swallowed", (await runRoot(asyncListener, coordinator(async () => 1))).outcome.status === "done");

  const abort = setup();
  const ar = await runRoot(abort, coordinator(async (ctx) => {
    ctx.signal.addEventListener("abort", () => { notes.during = [ctx.step("x"), ctx.canSpawn(), abort.swarm.record().cancelled]; abort.swarm.cancel("nested"); });
    ctx.spawn(agent("reader", aborted));
    await aborted(ctx);
  }), async () => abort.swarm.cancel("outer"));
  check("a listener of the signal finds the agent already cancelled", same(notes.during, [false, { ok: false, reason: "cancelled" }, "outer"]) && ar.record.cancelled === "outer" && ar.agent("a0.1").reason === "outer");
}

async function framesInTurn() {
  const frames = new Frames();
  const w = setup({ frames, limits: { concurrency: 2, budget: { steps: 100 } } });
  const got: string[] = [];
  const r = await runRoot(w, coordinator(async (ctx) => {
    const hs = [1, 2, 3, 4, 5].map((n) => ctx.spawn(agent("explorer", (c) => c.withFrame(async (f) => { got.push(`${n}:${(f as Frame).n}`); await w.clock.sleep(n * 100); return n; }))));
    return (await ctx.join(handlesOf(hs))).map((o) => (o as { result: unknown }).result);
  }));
  check("more agents than frames get them in the order they asked, and frames are reused", same(got, ["1:0", "2:1", "3:0", "4:1", "5:0"]) && same(frames.asked, [0, 1]) && frames.mostAlive === 2, show(got));
  check("the results come in the order of the join", same((r.outcome as { result: unknown }).result, [1, 2, 3, 4, 5]));
  check("waits and holds are measured and reported", same(["a0.1", "a0.3", "a0.5"].map((id) => [r.agent(id).frameWaitMs, r.agent(id).frameHeldMs]), [[0, 100], [100, 300], [400, 500]]) && same(kinds(w.events, "frame_wait").map((e) => e.agentId), ["a0.1", "a0.2", "a0.3", "a0.4", "a0.5"]) && same(kinds(w.events, "frame").map((e) => e.durationMs), [0, 0, 100, 200, 400]) && same(kinds(w.events, "frame_released").map((e) => e.durationMs), [100, 200, 300, 400, 500]), show(r.record.agents.map((a) => [a.frameWaitMs, a.frameHeldMs])));
  check("every frame is disposed of once at the end", frames.allGone);

  const boom = new Error("no frame");
  for (const [name, fail] of [["rejects", async () => Promise.reject(boom)], ["throws", () => { throw boom; }]] as const) {
    const broken = new Frames((i, make) => (i === 0 ? (fail() as Promise<Frame>) : make()));
    const b = setup({ frames: broken, limits: { concurrency: 1 } });
    const errors: unknown[] = [];
    const br = await runRoot(b, coordinator(async (ctx) => {
      const first = ctx.spawn(agent("explorer", async (c) => { errors.push(await errorOf(c.withFrame(async () => 1))); return c.withFrame(async (f) => (f as Frame).n); }));
      const second = ctx.spawn(agent("explorer", (c) => c.withFrame(async (f) => (f as Frame).n)));
      return ctx.join([first!, second!]);
    }));
    check(`create that ${name}: its asker gets that error and the next in the queue is tried`, errors[0] === boom && same((br.outcome as { result: unknown }).result, [{ id: "a0.1", status: "done", result: 1 }, { id: "a0.2", status: "done", result: 1 }]) && same(broken.asked, [0, 1]) && broken.allGone, show([br.outcome, broken.asked]));
  }

  const once = new Frames((i, make) => { if (i === 0) throw boom; return make(); });
  const on = setup({ frames: once, limits: { concurrency: 1 } });
  const onr = await runRoot(on, coordinator(async (ctx) => ctx.join(handlesOf([1, 2].map(() => ctx.spawn(agent("explorer", (c) => c.withFrame(async () => on.clock.t))))))));
  check("the next in the queue is tried though nobody asks again", same((onr.outcome as { result: unknown }).result, [{ id: "a0.1", status: "failed", reason: "failed: no frame" }, { id: "a0.2", status: "done", result: 1_000 }]), show(onr.outcome));

  // An agent that never lets go of its frame.
  const held = new Frames();
  const h = setup({ frames: held, limits: { concurrency: 1 } });
  const users: string[] = [];
  let finishLate = noopFn;
  const hr = await runRoot(h, coordinator(async (ctx) => {
    const stuck = ctx.spawn(agent("explorer", (c) => c.withFrame(async (f) => { users.push(`stuck:${(f as Frame).n}`); await new Promise<void>((res) => (finishLate = res)); return "late"; }), { steps: 5, wallClockMs: 500 }));
    const next = ctx.spawn(agent("explorer", (c) => c.withFrame(async (f) => { users.push(`next:${(f as Frame).n}:${held.made[0].disposed}`); finishLate(); await h.clock.sleep(5); return held.made[1].disposed; })));
    return ctx.join([stuck!, next!]);
  }));
  check("a frame of an abandoned task is revoked, disposed of and never handed on", same(users, ["stuck:0", "next:1:1"]) && same(held.asked, [0, 1]) && held.mostAlive === 1 && held.allGone && same((hr.outcome as { result: unknown }).result, [{ id: "a0.1", status: "stopped", reason: "no end in time" }, { id: "a0.2", status: "done", result: 0 }]), show([users, hr.outcome]));
  check("the hold is counted up to the revocation", hr.agent("a0.1").frameHeldMs === 2_000 && hr.agent("a0.2").frameWaitMs === 2_000);

  // Cancelled while it waits in the queue.
  const q = setup({ frames: new Frames(), limits: { concurrency: 1 } });
  const waits: unknown[] = [];
  const qr = await runRoot(q, coordinator(async (ctx) => {
    const use = (c: AgentContext) => c.withFrame(async () => { waits.push(c.id); await q.clock.sleep(100); });
    const hs = [ctx.spawn(agent("explorer", use)), ctx.spawn(agent("explorer", async (c) => { waits.push(await errorOf(use(c))); return "gave up"; })), ctx.spawn(agent("explorer", use))];
    return ctx.join(handlesOf(hs));
  }), async () => { await q.clock.advance(30); q.swarm.cancel("not you", "a0.2"); });
  check("an agent cancelled in the queue gets SwarmCancelled and its place goes to the next", waits[0] === "a0.1" && waits[1] instanceof SwarmCancelled && (waits[1] as Error).message === "not you" && waits[2] === "a0.3" && qr.agent("a0.3").frameWaitMs === 100 && qr.agent("a0.2").frameWaitMs === 30 && qr.agent("a0.2").endedAt === 1_030, show([waits, qr.record.agents]));

  // A frame that is made slowly.
  const slow = new Frames(async (i, make) => { await s.clock.sleep(i === 0 ? 500 : 100); return make(); });
  const s = setup({ frames: slow, limits: { concurrency: 2 } });
  const turns: string[] = [];
  await runRoot(s, coordinator(async (ctx) => ctx.join(handlesOf([1, 2].map((n) => ctx.spawn(agent("explorer", (c) => c.withFrame(async (f) => { turns.push(`${n}:${(f as Frame).n}@${s.clock.t}`); await s.clock.sleep(1_000); }))))))));
  check("the frame that is ready first goes to the one who asked first", same(turns, ["1:1@1100", "2:0@1500"]), show(turns));

  const lateFail = new Frames(async (i, make) => { await lf.clock.sleep(i === 0 ? 500 : 100); if (i === 0) throw boom; return make(); });
  const lf = setup({ frames: lateFail, limits: { concurrency: 2 } });
  const lfr = await runRoot(lf, coordinator(async (ctx) => ctx.join(handlesOf([1, 2].map(() => ctx.spawn(agent("explorer", (c) => c.withFrame(async () => { await lf.clock.sleep(1_000); return lf.clock.t; }))))))));
  check("a frame that could not be made for an agent already served costs nobody else", same((lfr.outcome as { result: AgentOutcome<unknown>[] }).result.map((x) => x.status), ["done", "done"]) && lateFail.mostAlive === 2, show(lfr.outcome));

  const hang = new Frames((i, make) => (i === 0 ? new Promise<Frame>((res) => hg.clock.set(() => res(make()), 10_000)) : make()));
  const hg = setup({ frames: hang, limits: { concurrency: 1 } });
  const hgr = await runRoot(hg, coordinator(async (ctx) => { const c1 = ctx.spawn(agent("explorer", (c) => c.withFrame(async () => 1))); return ctx.join([c1!]); }, { wallClockMs: 1_000 }));
  const before = hang.made.length;
  await hg.clock.advance(20_000);
  check("a frame that arrives after the end is disposed of", hgr.at === 2_000 && before === 0 && hang.made.length === 1 && hang.allGone, show([hgr.at, hang]));

  // A wait left behind by a task that returned, and a use left running.
  const left = new Frames();
  const l = setup({ frames: left, limits: { concurrency: 1 } });
  const seen: string[] = [];
  const lr = await runRoot(l, coordinator(async (ctx) => ctx.join(handlesOf([
    ctx.spawn(agent("explorer", async (c) => { void c.withFrame(never); await l.clock.sleep(10); })),
    ctx.spawn(agent("explorer", async (c) => { void c.withFrame(async () => seen.push("ghost")); })),
    ctx.spawn(agent("explorer", (c) => c.withFrame(async (f) => seen.push(`third:${(f as Frame).n}`)))),
  ]))));
  check("what a task left running ends with it: its frame is revoked, its wait dropped", same(seen, ["third:1"]) && lr.at === 1_010 && left.allGone && left.made[0].disposed === 1, show([seen, lr.at]));

  const child = new Frames();
  const ch = setup({ frames: child, limits: { concurrency: 1 } });
  await runRoot(ch, { role: "explorer", goal: "x", task: async (c) => { void c.withFrame(never); c.spawn(agent("explorer", (c1) => c1.withFrame(async () => 1))); await ch.clock.sleep(10); } });
  check("a frame taken back from a parent does not go to the children that stop with it", child.asked.length === 1 && kinds(ch.events, "frame").every((e) => e.agentId === "a0"));

  const rejecting = setup({ frames: { create: (n) => ({ n, disposed: 0 }), dispose: async () => { throw new Error("stuck"); } } });
  check("a dispose that fails is swallowed", (await runRoot(rejecting, { role: "explorer", goal: "x", task: (c) => c.withFrame(async () => 1) })).outcome.status === "done");
  const fnFails = setup({ frames: new Frames() });
  const ff = await runRoot(fnFails, { role: "explorer", goal: "x", task: async (c) => [await errorOf(c.withFrame(() => { throw boom; })), await errorOf(c.withFrame(3 as never)), await c.withFrame((() => 4) as never)] });
  const ffResult = (ff.outcome as { result: unknown[] }).result;
  check("a function that throws gives its frame back", ffResult[0] === boom && ffResult[1] instanceof TypeError && ffResult[2] === 4);
}
const noopFn = () => {};

async function misuse() {
  const caught: unknown[] = [];
  const w = setup({ frames: new Frames() });
  const r = await runRoot(w, { role: "explorer", goal: "x", task: async (ctx) => {
    const spawned = ctx.spawn(agent("reader", async () => w.clock.sleep(10)))!;
    await ctx.withFrame(async () => {
      caught.push(await errorOf(ctx.withFrame(async () => 1)), await errorOf(ctx.join([spawned])));
    });
    await ctx.exclusive("lane", async () => {
      caught.push(await errorOf(ctx.join([spawned])), await errorOf(ctx.exclusive("lane", async () => 1)));
    });
    const joined = ctx.join([spawned]);
    caught.push(await errorOf(ctx.withFrame(async () => 1)), await errorOf(ctx.exclusive("lane", async () => 1)));
    await joined;
    caught.push(await errorOf(ctx.exclusive(4 as never, async () => 1)));
    return ctx.withFrame(async () => ctx.exclusive("lane", async () => "fine"));
  } });
  check("a second frame, a join inside a frame or a lane, a lane inside itself, and a frame or a lane during a join are misuse", caught.length === 7 && caught.every((e) => e instanceof SwarmMisuse), show(caught.map(String)));
  check("the task may handle it and go on; a lane inside a frame is allowed", same(r.outcome, { id: "a0", status: "done", result: "fine" }), show(r.outcome));
  const roles: string[] = [];
  for (const role of ["coordinator", "planner", "reader"] as const) {
    const o = (await runRoot(setup({ frames: new Frames() }), { role, goal: "x", task: (c) => c.withFrame(async () => 1) })).outcome;
    roles.push(o.status);
  }
  check("a frame for a role without one is misuse, and unhandled it fails the task", same(roles, ["failed", "failed", "failed"]));
  const bare = setup();
  check("a frame without a provider is misuse", ((await runRoot(bare, { role: "explorer", goal: "x", task: async (c) => errorOf(c.withFrame(async () => 1)) })).outcome as { result: unknown }).result instanceof SwarmMisuse);
}

async function lanes() {
  const w = setup({ limits: { budget: { steps: 100 } } });
  const log: string[] = [];
  const r = await runRoot(w, coordinator(async (ctx) => {
    const enter = (c: AgentContext) => c.exclusive("switch", async () => { log.push(`in ${c.id}@${w.clock.t}`); await w.clock.sleep(100); log.push(`out ${c.id}`); return c.id; });
    const hs = [1, 2, 3, 4].map((n) => ctx.spawn(agent("reader", async (c) => (n === 3 ? errorOf(enter(c)) : enter(c)))));
    const other = ctx.spawn(agent("reader", (c) => c.exclusive("other", async () => { log.push(`other@${w.clock.t}`); })));
    return ctx.join<unknown>(handlesOf([...hs, other]));
  }), async () => { await w.clock.advance(50); w.swarm.cancel("out", "a0.3"); });
  check("a lane admits one at a time in the order asked, a cancelled waiter left out", same(log, ["in a0.1@1000", "other@1000", "out a0.1", "in a0.2@1100", "out a0.2", "in a0.4@1200", "out a0.4"]), show(log));
  const outcomes = (r.outcome as { result: AgentOutcome<unknown>[] }).result;
  check("the cancelled waiter got SwarmCancelled", (outcomes[2] as { result?: unknown }).result instanceof SwarmCancelled && outcomes[2].status === "stopped");

  const a = setup({ limits: { budget: { steps: 100 } } });
  const order: string[] = [];
  const ar = await runRoot(a, coordinator(async (ctx) => ctx.join(handlesOf([
    ctx.spawn(agent("reader", (c) => c.exclusive("l", never), { steps: 1, wallClockMs: 100 })),
    ctx.spawn(agent("reader", (c) => c.exclusive("l", async () => { order.push(`second@${a.clock.t}`); throw new Error("inside"); }))),
    ctx.spawn(agent("reader", (c) => c.exclusive("l", async () => order.push(`third@${a.clock.t}`)))),
  ]))));
  check("a lane is released when its agent is abandoned and when its function fails", same(order, ["second@2600", "third@2600"]) && ar.agent("a0.2").status === "failed", show(order));

  let ran = false;
  const c = setup();
  await runRoot(c, coordinator(async (ctx) => { const p = ctx.exclusive("l", async () => { ran = true; }); c.swarm.cancel("now"); await errorOf(p); }));
  check("an agent cancelled between getting a lane and using it does not use it", !ran);
}

async function observing() {
  const w = setup();
  const said: unknown[] = [];
  const hr = await runRoot(w, coordinator(async (ctx) => {
    const see = (value: string) => agent("reader", async (c) => { said.push(c.observe("p/1", value)); });
    for (const value of ["Save", "Save", "Store", "Keep", "Store"]) await ctx.join([ctx.spawn(see(value))!]);
    said.push(ctx.observe("p/2", "x"), ctx.observe("p/2", "x"), ctx.observe("p/2", "y"));
    said.push(ctx.observe("k".repeat(200), "v".repeat(2_000)));
    for (const [k, v] of [["k".repeat(201), "v"], ["k", "v".repeat(2_001)], [1, "v"], ["k", null], [undefined, undefined]]) said.push(ctx.observe(k as string, v as string));
    said.push(ctx.observe("__proto__", "v"));
  }));
  check("observe answers first, same, conflict and refused", same(said, ["first", "same", "conflict", "conflict", "conflict", "first", "same", "conflict", "first", "refused", "refused", "refused", "refused", "refused", "first"]), show(said));
  const board = w.swarm.observations();
  check("the first value stays with all who gave it, in the order the keys appeared", same(board.slice(0, 2), [{ key: "p/1", value: "Save", agents: ["a0.1", "a0.2"] }, { key: "p/2", value: "x", agents: ["a0"] }]) && board.length === 4, show(board.slice(0, 2)));
  check("each other value is one conflict with both sources", same(hr.record.conflicts.map((c) => [c.key, c.first, c.second, c.at]), [
    ["p/1", { agentId: "a0.1", value: "Save" }, { agentId: "a0.3", value: "Store" }, 1000],
    ["p/1", { agentId: "a0.1", value: "Save" }, { agentId: "a0.4", value: "Keep" }, 1000],
    ["p/2", { agentId: "a0", value: "x" }, { agentId: "a0", value: "y" }, 1000],
  ]) && same(kinds(w.events, "conflict").map((e) => [e.agentId, e.label]), [["a0.3", "p/1"], ["a0.4", "p/1"], ["a0", "p/2"]]), show(hr.record.conflicts));
}

async function reporting() {
  const records: SwarmRecord[] = [];
  const w = setup({ onRecord: (r) => records.push(r) });
  const live: unknown[] = [];
  const r = await runRoot(w, coordinator(async (ctx) => {
    const h = ctx.spawn({ ...agent("reader", async () => 1), area: "/app".repeat(100) });
    ctx.step("l".repeat(300));
    live.push(w.swarm.record().agents[0].current?.length, w.swarm.record().agents[0].status);
    ctx.step(Symbol("x") as never, { ok: "yes" as never, durationMs: NaN });
    await ctx.join([h!]);
  }));
  check("onRecord gets a record after every spawn and every end", same(records.map((x) => x.agents.map((a) => a.status)), [["running"], ["running", "running"], ["running", "done"], ["done", "done"]]), show(records.map((x) => x.agents.map((a) => a.status))));
  check("current is the cut label of the last step, only while it runs", same(live, [120, "running"]) && r.agent("a0").current === undefined);
  check("an area is cut, and a detail of the wrong kind is left out", r.agent("a0.1").area?.length === 200 && same(Object.keys(kinds(w.events, "step")[1]).sort(), ["agentId", "kind", "label", "parentId", "seq", "swarmId", "t"]));
  const kept = JSON.stringify(w.swarm.record());
  for (const copy of [w.swarm.record(), records.at(-1)!, r.record]) {
    copy.agents[0].children.push("x"); copy.agents[0].budget.steps = -1; copy.agents[0].spent.steps = -1; copy.agents[1].returned!.steps = -1;
    copy.agents.pop(); copy.limits.budget.steps = -1; copy.limits.maxAgents = -1; copy.refusals.push({} as never); copy.conflicts.push({} as never);
  }
  check("a record can be changed without changing the swarm", JSON.stringify(w.swarm.record()) === kept);
  const o = setup();
  let spec: AgentSpec | undefined;
  let frozen = false;
  const or = await runRoot(o, coordinator(async (ctx) => {
    frozen = Object.isFrozen(ctx);
    ctx.spawn(agent("reader", async () => 1, { steps: -1 }, "refused"));
    ctx.observe("k", "v"); ctx.observe("k", "w"); ctx.step("s");
    const rest = ctx.remaining(); rest.steps = 1e9;
    spec = agent("reader", async () => "mine");
    const h = ctx.spawn(spec); spec.budget.steps = 999; spec.task = async () => "other"; spec.goal = "other";
    return ctx.join([h!]);
  }));
  const seen = o.swarm.observations(); seen[0].agents.push("x"); seen[0].value = "z"; seen.pop();
  const rec = o.swarm.record(); rec.conflicts[0].first.value = "z"; rec.conflicts[0].second.agentId = "z"; rec.refusals[0].goal = "z";
  check("refusals are copies, and a context cannot be changed", o.swarm.record().refusals[0].goal === "refused" && frozen);
  const swapped = setup();
  const root = coordinator(async () => "mine");
  const going = swapped.swarm.run(root);
  root.task = async () => "other";
  check("the root's specification is read once too", ((await going).outcome as { result: unknown }).result === "mine");
  check("observations and conflicts are copies, and a specification is read once", same(o.swarm.observations(), [{ key: "k", value: "v", agents: ["a0"] }]) && o.swarm.record().conflicts[0].first.value === "v" && or.agent("a0.1").budget.steps === 10 && or.agent("a0.1").goal === "work" && same((or.outcome as { result: unknown }).result, [{ id: "a0.1", status: "done", result: "mine" }]), show(or.outcome));
}

// ── What review round 1 showed, by cause ──

/** A promise the test settles by hand, when the clock has moved and no timer has fired. */
function byHand<T = unknown>() {
  let give: (value: T) => void = noopFn;
  const promise = new Promise<T>((resolve) => (give = resolve));
  return { promise, give };
}
const SHORT: Limits = { graceMs: 100, budget: { steps: 10_000, wallClockMs: 1_000 } };

/** Every question of being in time is judged by the clock at the moment something looks, whatever timer fired. */
async function theClockDecides() {
  const settledAt = async (cancelAt: number | null, at: number, join = false) => {
    const w = setup({ limits: SHORT });
    const late = byHand();
    const r = await runRoot(w, coordinator(async (ctx) => { if (join) await ctx.join(handlesOf([ctx.spawn(agent("reader", async () => 1))])); return late.promise; }), async () => {
      if (cancelAt !== null) { w.clock.t = cancelAt; w.swarm.cancel("by hand"); }
      w.clock.t = at;
      late.give("late");
      await settle();
    });
    return [r.outcome, r.agent("a0").endedAt];
  };
  const inTime = (reason: string) => ({ id: "a0", status: "stopped", reason, result: "late" });
  const tooLate = { id: "a0", status: "stopped", reason: "no end in time" };
  const ends = [await settledAt(1_500, 1_600), await settledAt(1_500, 1_601), await settledAt(null, 2_100), await settledAt(null, 2_101), await settledAt(null, 7_000, true)];
  check("a task that settles exactly at the end of its grace period is in time, one a moment later is abandoned, whatever timer is late", same(ends, [[inTime("by hand"), 1_600], [tooLate, 1_601], [inTime("budget: time"), 2_100], [tooLate, 2_101], [tooLate, 7_000]]), show(ends));

  // The same moment, by timers: the task's own timer was set after the swarm's.
  const e = setup({ limits: SHORT });
  const er = await runRoot(e, coordinator(async (ctx) => { await aborted(ctx); await e.clock.sleep(100); return "just"; }));
  check("a task that takes exactly the grace period after it was told is in time", same([er.outcome, er.at], [{ id: "a0", status: "stopped", reason: "budget: time", result: "just" }, 2_100]), show([er.outcome, er.at]));

  const c = setup({ limits: SHORT });
  const last = byHand();
  const cr = await runRoot(c, coordinator(async (ctx) => { ctx.spawn(agent("reader", () => last.promise)); await c.clock.sleep(500); return "kept"; }), async () => { await c.clock.advance(500); c.clock.t = 2_050; last.give(1); await settle(); });
  check("an agent whose last child ends after its deadline is stopped, though no timer fired", same([cr.outcome, cr.agent("a0").endedAt], [{ id: "a0", status: "stopped", reason: "budget: time", result: "kept" }, 2_050]), show(cr.outcome));

  // Of two causes the first on the clock.
  for (const [when, reason, cancelled] of [[2_050, "budget: time", "person"], [1_999, "person", "person"]] as const) {
    const x = setup({ limits: SHORT });
    const xr = await runRoot(x, coordinator(async (ctx) => { await aborted(ctx); return 1; }), async () => { x.clock.t = when; x.swarm.cancel("person"); });
    check(`a cancel at ${when} under a deadline of 2000: the reason is ${reason}, and the cancel is in the record`, same([(xr.outcome as { reason: string }).reason, xr.record.cancelled], [reason, cancelled]), show([xr.outcome, xr.record.cancelled]));
  }
  const d = setup({ limits: SHORT });
  const dr = await runRoot(d, coordinator(async (ctx) => { ctx.spawn(agent("reader", aborted, { steps: 1, wallClockMs: 10 })); ctx.spawn(agent("reader", aborted, { steps: 1 })); await settle(); d.clock.t += 50; return 1; }));
  check("a child whose deadline had passed unnoticed when its parent ended keeps the deadline as its reason", same(["a0.1", "a0.2"].map((id) => dr.agent(id).reason), ["budget: time", "parent ended"]), show(dr.record.agents));
  // All of it in one look: whoever asks first after a long silence finds everybody ended, children first.
  const v = setup({ limits: SHORT });
  const nest = async (ctx: AgentContext): Promise<unknown> => { ctx.spawn(agent("explorer", nest, { steps: 1 })); return never(); };
  let running = -1;
  const vr = await runRoot(v, coordinator(nest), async () => { v.clock.t = 9_000; v.swarm.cancel("anything", "nobody"); running = v.swarm.record().agents.filter((x) => x.status === "running").length; });
  check("one look ends a whole tree whose time has passed", running === 0 && vr.at === 9_000 && same(kinds(v.events, "ended").map((x) => [x.agentId, x.t, x.data?.reason]), ["a0.1.1.1", "a0.1.1", "a0.1", "a0"].map((id) => [id, 9_000, "no end in time"])), show([vr.at, kinds(v.events, "ended")]));
  const plain = setup({ limits: SHORT });
  const pr = await runRoot(plain, coordinator(never));
  check("a deadline alone is not in record.cancelled", (pr.outcome as { reason: string }).reason === "no end in time" && pr.record.cancelled === undefined);

  // A frame or a lane given back late goes to nobody whose own time was up by then.
  for (const what of ["frame", "lane"] as const) {
    const q = setup({ limits: { ...SHORT, concurrency: 1 }, frames: new Frames() });
    const hold = byHand();
    const used: string[] = [];
    const use = (ctx: AgentContext, fn: () => Promise<unknown>) => (what === "frame" ? ctx.withFrame(fn) : ctx.exclusive("l", fn));
    await runRoot(q, coordinator(async (ctx) => ctx.join(handlesOf([
      ctx.spawn(agent("explorer", (x) => use(x, () => hold.promise))),
      ctx.spawn(agent("explorer", (x) => use(x, async () => used.push(x.id)), { steps: 1, wallClockMs: 50 })),
      ctx.spawn(agent("explorer", (x) => use(x, async () => used.push(x.id)))),
    ]))), async () => { q.clock.t += 200; hold.give(1); await settle(); });
    check(`a ${what} given back late goes past a waiter whose deadline has passed`, same(used, ["a0.3"]) && same(kinds(q.events, what).map((x) => x.agentId), ["a0.1", "a0.3"]) && kinds(q.events, `${what}_failed`).length === 1, show([used, q.events]));
  }

  // A loop that lets no timer run, held to its time by whichever call it makes. It ends by itself long after.
  const calls: [string, (ctx: AgentContext) => unknown][] = [
    ["step", (x) => x.step("a")], ["charge", (x) => x.charge({ tokens: 1 })], ["a charge that is no object", (x) => x.charge(null as never)], ["observe", (x) => x.observe("k", "v")],
    ["spawn", (x) => x.spawn(agent("reader", never, { steps: 99_999 }))], ["canSpawn", (x) => x.canSpawn()], ["remaining", (x) => x.remaining()],
    ["join", (x) => x.join([])], ["withFrame", (x) => x.withFrame(async () => 1)], ["exclusive", (x) => x.exclusive("l", async () => 1)],
  ];
  for (const [name, call] of calls) {
    const h = setup({ limits: SHORT, frames: new Frames() });
    let over = 0;
    let stop = false;
    let held: unknown;
    void h.swarm.run({ role: "explorer", goal: "x", task: async (ctx) => {
      for (let i = 0; i < 3_000 && !stop; i++) { await null; h.clock.t += 1; await Promise.resolve(call(ctx)).catch(noopFn); }
      return "by itself";
    } }).then((x) => { over = h.clock.t; stop = true; held = x.outcome; });
    for (let i = 0; i < 20 && !over; i++) await settle();
    check(`a loop over resolved promises that only calls ${name} does not hold the run`, over > 2_100 && over < 2_200 && same(held, tooLate), show([over, held]));
  }
  // Nor does a parent that was answered because its child was given up, and not one agent's loop another agent.
  const g = setup({ limits: SHORT });
  let over = 0;
  void g.swarm.run(coordinator(async (ctx) => {
    await ctx.join(handlesOf([ctx.spawn(agent("reader", never))]));
    for (let i = 0; i < 3_000 && !over; i++) { await null; g.clock.t += 1; ctx.step("a"); }
  })).then(() => (over = g.clock.t));
  for (let i = 0; i < 10 && !over; i++) await g.clock.advance(300);
  check("a parent that goes on in a loop after its child was given up does not hold the run", over > 0 && g.swarm.record().endedAt === 2_101, String(g.swarm.record().endedAt));
}

/** A parent that waited in a join for a child that was abandoned uses the answer in what is left of its own time. */
async function parentsOutlast() {
  const tree = (w: World, after: (statuses: string[]) => unknown) => coordinator(async (ctx) => {
    const middle = ctx.spawn(agent("explorer", async (c) => { c.spawn(agent("reader", never, { steps: 1 })); await aborted(c); return "middle"; }));
    const leaf = ctx.spawn(agent("reader", never));
    return after((await ctx.join(handlesOf([middle, leaf]))).map((x) => x.status));
  });
  const answer = { id: "a0", status: "stopped", reason: "stop", result: ["stopped", "stopped"] };
  for (const lastFirst of [false, true]) {
    const a = setup({ limits: SHORT });
    a.clock.lastFirst = lastFirst;
    const ar = await runRoot(a, tree(a, (x) => x), async () => a.swarm.cancel("stop"));
    check(`the parent uses the answer, equal timers ${lastFirst ? "last" : "first"} in first out`, same([ar.outcome, ar.at], [answer, 1_075]), show([ar.outcome, ar.at]));
  }
  const late = { id: "a0", status: "stopped", reason: "no end in time" };
  const b = setup({ limits: SHORT });
  const br = await runRoot(b, tree(b, (x) => x), async () => { b.swarm.cancel("stop"); await settle(); await b.clock.advanceAtOnce(90); });
  check("the same when all timers fire before any promise moves on", same([br.outcome, br.at], [answer, 1_090]), show([br.outcome, br.at]));
  const far = setup({ limits: SHORT });
  const fr = await runRoot(far, tree(far, (x) => x), async () => { far.swarm.cancel("stop"); await settle(); await far.clock.advanceAtOnce(101); });
  check("but not when the clock is past the parent's own time as well", same([fr.outcome, fr.at], [late, 1_101]), show([fr.outcome, fr.at]));
  // Node's timers can fire a moment before Date.now() says so.
  const ahead = new Clock();
  let off = 0;
  const early = new Swarm({ id: "e", limits: SHORT, now: () => ahead.t + off, timers: ahead.timers, onEvent: (e) => { if (e.kind === "ended" && e.agentId === "a0.1") off = 1; } });
  let used: unknown;
  void early.run(coordinator(async (ctx) => (await ctx.join(handlesOf([ctx.spawn(agent("reader", never))]))).length)).then((x) => (used = x.outcome));
  await settle();
  early.cancel("stop");
  off = -1;
  await ahead.advance(200);
  check("the same when the timers are a moment ahead of the clock", same(used, { id: "a0", status: "stopped", reason: "stop", result: 1 }), show(used));
  const t = setup({ limits: SHORT });
  const tr = await runRoot(t, tree(t, never), async () => t.swarm.cancel("stop"));
  check("a parent that does not use the answer is abandoned at the end of its own time", same([tr.outcome, tr.at, t.clock.swarmTimers.size], [late, 1_100, 0]), show([tr.outcome, tr.at]));
  const uses = async (ms: number) => { const s = setup({ limits: SHORT }); const sr = await runRoot(s, tree(s, async (x) => { await s.clock.sleep(ms); return x; }), async () => s.swarm.cancel("stop")); return [sr.outcome, sr.at]; };
  const withRest = [await uses(24), await uses(26)];
  check("it has what is left of its own time for that, and no more", same(withRest, [[answer, 1_099], [late, 1_100]]), show(withRest));

  // Who hangs at which depth, and how long everybody above has.
  const chain = async (limits: Limits, task: (ctx: AgentContext, below: unknown, w: World) => unknown) => {
    const w = setup({ limits: { ...SHORT, ...limits } });
    const down = async (ctx: AgentContext): Promise<unknown> => { const h = ctx.spawn(agent("explorer", down, { steps: 0 })); return task(ctx, h && (await ctx.join([h])), w); };
    const r = await runRoot(w, { role: "explorer", goal: "x", task: down }, async () => w.swarm.cancel("stop"));
    return r.record.agents.map((a) => [a.reason, a.endedAt! - 1_000]);
  };
  const hang = await chain({}, never);
  check("each level has one share of the grace period less than the one above it", same(hang, [["no end in time", 100], ["no end in time", 75], ["no end in time", 50], ["no end in time", 25]]), show(hang));
  const work = await chain({}, (_ctx, below, w) => (below ? w.clock.sleep(20) : never()));
  check("one that hangs at the bottom costs nobody above it the work it still does", same(work, [["stop", 85], ["stop", 65], ["stop", 45], ["no end in time", 25]]), show(work));
  const graces = [[2_000, 3], [3, 3], [1, 3], [0, 3], [50, 3], [100, 0], [Number.MAX_SAFE_INTEGER, 1]].map(([graceMs, maxDepth]) => Array.from({ length: maxDepth + 1 }, (_, depth) => graceOf(depth, { graceMs, maxDepth })));
  check("the shares are rounded down, at least 1 ms, and never more than the whole", same(graces, [[2_000, 1_500, 1_000, 500], [3, 2, 1, 1], [1, 1, 1, 1], [0, 0, 0, 0], [50, 37, 25, 12], [100], [Number.MAX_SAFE_INTEGER, 4503599627370495]]), show(graces));
  const none = setup({ limits: { ...SHORT, graceMs: 0 } });
  const no = await runRoot(none, coordinator(async (ctx) => ctx.join(handlesOf([ctx.spawn(agent("reader", never))]))));
  check("without a grace period the run ends at the deadline", no.at === 2_000 && no.record.agents.every((a) => a.endedAt === 2_000), show(no.record.agents));

  // A clock that was ahead for a moment when the child was cancelled, and no timer that runs.
  const q = setup({ limits: SHORT });
  let ends = 0;
  void q.swarm.run(coordinator(async (ctx) => { ctx.spawn(agent("reader", never)); return never(); })).then(() => (ends = q.clock.t));
  await settle();
  q.clock.t = 1_500; q.swarm.cancel("one", "a0.1");
  q.clock.t = 1_010; q.swarm.cancel("all");
  q.clock.t = 1_111; q.swarm.record();
  await settle();
  check("a child never holds its parent beyond the parent's own time", ends === 1_111 && same(kinds(q.events, "ended").map((e) => e.agentId), ["a0.1", "a0"]), show([ends, q.events]));
  const n = setup({ limits: SHORT });
  const nr = await runRoot(n, coordinator(async (ctx) => { ctx.spawn(agent("reader", never)); await aborted(ctx); await n.clock.sleep(101); return "late"; }), async () => n.swarm.cancel("stop"));
  check("a parent that was not waiting in a join has the same time; its child is abandoned first", (nr.outcome as { reason: string }).reason === "no end in time" && same(kinds(n.events, "ended").map((e) => e.agentId), ["a0.1", "a0"]), show(nr.outcome));
}

/** A frame, then one lane inside it, one wait at a time. */
async function oneOrder() {
  const misused = async (name: string, task: (ctx: AgentContext, w: World) => Promise<unknown>) => {
    const w = setup({ frames: new Frames(), limits: { ...SHORT, concurrency: 1 } });
    const r = await runRoot(w, { role: "explorer", goal: "x", task: (ctx) => task(ctx, w) });
    check(`misuse: ${name}`, r.outcome.status === "done" && r.outcome.result instanceof SwarmMisuse && r.at === 1_000, show([r.outcome, r.at]));
  };
  const one = async () => 1;
  await misused("a frame inside a lane", (c) => c.exclusive("l", () => errorOf(c.withFrame(one))));
  await misused("a second lane inside a lane", (c) => c.exclusive("l", () => errorOf(c.exclusive("m", one))));
  await misused("the same lane asked for twice at once", async (c) => { const first = c.exclusive("l", one); const e = await errorOf(c.exclusive("l", one)); await first; return e; });
  await misused("a lane while it waits for a frame", async (c) => { const first = c.withFrame(one); const e = await errorOf(c.exclusive("l", () => first)); await first; return e; });
  await misused("a lane while it waits for another", async (ctx, w) => {
    const errors: unknown[] = [];
    const a = ctx.spawn(agent("reader", (c) => c.exclusive("l", () => settle())));
    const b = ctx.spawn(agent("reader", async (c) => { const wait = c.exclusive("l", one); errors.push(await errorOf(c.exclusive("m", one)), await errorOf(c.withFrame(one))); await wait; }));
    await ctx.join(handlesOf([a, b]));
    return errors.every((e) => e instanceof SwarmMisuse) && w.clock.t === 1_000 ? errors[0] : errors;
  });

  // The crossings that stood still until the deadline. Whoever keeps the order gets through.
  const crossing = async (first: (c: AgentContext, pause: () => Promise<void>) => Promise<unknown>, second: typeof first) => {
    const w = setup({ frames: new Frames(), limits: { ...SHORT, concurrency: 1 } });
    const r = await runRoot(w, coordinator(async (ctx) => (await ctx.join(handlesOf([first, second].map((f) => ctx.spawn(agent("explorer", (c) => f(c, () => w.clock.sleep(10)))))))).map((x) => x.status)));
    return [r.at <= 1_050, (r.outcome as { result: unknown }).result];
  };
  const ordered = (c: AgentContext, pause: () => Promise<void>) => c.withFrame(async () => { await pause(); return c.exclusive("l", one); });
  const all = [
    await crossing(ordered, (c, pause) => c.exclusive("l", async () => { await pause(); return c.withFrame(one); })),
    await crossing(ordered, (c) => { const f = c.withFrame(one); return c.exclusive("l", () => f); }),
    await crossing((c, pause) => c.exclusive("a", async () => { await pause(); return c.exclusive("b", one); }), (c, pause) => c.exclusive("b", async () => { await pause(); return c.exclusive("a", one); })),
  ];
  check("two agents that cross a frame and a lane, or two lanes, do not wait for each other", same(all, [[true, ["done", "failed"]], [true, ["done", "failed"]], [true, ["failed", "failed"]]]), show(all));
}

/** A wait is an event when it begins and when it ends, with or without what was waited for. */
async function waitsAreSeen() {
  const of = (w: World, id: string, what: string) => w.events.filter((e) => e.agentId === id && e.kind.startsWith(what)).map((e) => [e.kind, e.t - 1_000, e.label, e.durationMs, e.data]);
  const w = setup({ limits: SHORT });
  const long = "switch ".repeat(30);
  await runRoot(w, coordinator(async (ctx) => ctx.join(handlesOf([
    ctx.spawn(agent("reader", (c) => c.exclusive(long, () => w.clock.sleep(50)))),
    ctx.spawn(agent("reader", (c) => c.exclusive(long, never), { steps: 1, wallClockMs: 300 })),
    ctx.spawn(agent("reader", (c) => c.exclusive(long, never), { steps: 1, wallClockMs: 70 })),
  ]))));
  const label = long.slice(0, 120);
  check("a lane that is free: inside at once, then released, by its name", same(of(w, "a0.1", "lane"), [["lane", 0, label, 0, undefined], ["lane_released", 50, label, 50, undefined]]), show(of(w, "a0.1", "lane")));
  check("a lane that is taken: a wait, the time it took, and the release of an abandoned agent", same(of(w, "a0.2", "lane"), [["lane_wait", 0, label, undefined, undefined], ["lane", 50, label, 50, undefined], ["lane_released", 375, label, 325, { revoked: true }]]), show(of(w, "a0.2", "lane")));
  check("a wait for a lane that is given up", same(of(w, "a0.3", "lane"), [["lane_wait", 0, label, undefined, undefined], ["lane_failed", 70, label, undefined, undefined]]), show(of(w, "a0.3", "lane")));

  const h = setup({ limits: { ...SHORT, concurrency: 1 }, frames: new Frames(() => never()) });
  const hr = await runRoot(h, { role: "explorer", goal: "x", task: (c) => c.withFrame(async () => 1) });
  check("an agent that waits for a frame being made is seen to wait, and to have waited in vain", same(of(h, "a0", "frame"), [["frame_wait", 0, undefined, undefined, undefined], ["frame_failed", 1_000, undefined, undefined, { reason: "cancelled" }]]) && hr.agent("a0").frameWaitMs === 1_000, show(of(h, "a0", "frame")));
  const b = setup({ frames: new Frames(async (i, make) => { await b.clock.sleep(20); if (i === 0) throw new Error("no"); return make(); }) });
  await runRoot(b, { role: "explorer", goal: "x", task: async (c) => { await errorOf(c.withFrame(async () => 1)); await c.withFrame(async () => 2); await c.withFrame(async () => 3); } });
  check("a frame that could not be made ends the wait; one that is idle needs none", same(of(b, "a0", "frame").map((x) => [x[0], x[1], x[4]]), [["frame_wait", 0, undefined], ["frame_failed", 20, { reason: "not made" }], ["frame_wait", 20, undefined], ["frame", 40, undefined], ["frame_released", 40, undefined], ["frame", 40, undefined], ["frame_released", 40, undefined]]), show(of(b, "a0", "frame")));

  // What the record says while it is still going on.
  const r = setup({ limits: { concurrency: 1 }, frames: new Frames() });
  let mid: unknown;
  await runRoot(r, coordinator(async (ctx) => ctx.join(handlesOf([1, 2].map(() => ctx.spawn(agent("explorer", (c) => c.withFrame(() => r.clock.sleep(100)))))))), async () => { await r.clock.advance(30); r.clock.t += 5; mid = r.swarm.record().agents.slice(1).map((a) => [a.frameWaitMs, a.frameHeldMs]); });
  check("the record counts a wait and a hold that are still going on", same(mid, [[0, 35], [35, 0]]), show(mid));
}

/** Nothing a task repeats makes the record or the board grow without end. */
async function bounded() {
  const w = setup({ limits: { budget: { steps: 1 } } });
  const answers: unknown[] = [];
  const r = await runRoot(w, { role: "explorer", goal: "x", task: async (c) => {
    for (let i = 0; i < 450; i++) c.spawn(agent("reader", async () => 1, { steps: 2 }, `n${i}`));
    for (let k = 0; k < 15; k++) { c.observe(`k${k}`, "first"); for (let i = 0; i < 25; i++) c.observe(`k${k}`, `v${i}`); }
    answers.push(c.observe("k0", "v24"), c.observe("k0", "v3"), c.observe("k0", "first"));
    for (let i = 15; i < 1_999; i++) c.observe(`k${i}`, "first");
    answers.push(c.observe("last", "v"), c.observe("one more", "v"), c.observe("last", "v"), c.observe("last", "w"), c.observe("k1999", "v"));
  } });
  const { refusals, refusalsNotListed, conflicts, conflictsNotListed } = r.record;
  check("the first 200 refusals are listed, the rest counted, each with its event", same([refusals.length, refusals[199].goal, refusalsNotListed, kinds(w.events, "refused").length], [200, "n199", 250, 450]), show([refusals.length, refusalsNotListed]));
  // 15 keys with 20 remembered values each make 300 that could be listed; 15 * 5 more, one repeated, and one on the last key.
  check("the first 200 conflicts are listed, the rest counted, each with its event", same([conflicts.length, conflicts[199].key, conflicts[199].second.value, conflictsNotListed, kinds(w.events, "conflict").length], [200, "k9", "v19", 177, 377]), show([conflicts.length, conflicts[199], conflictsNotListed]));
  check("a value beyond the 20 remembered is still a conflict, and the first value still stands", same(answers.slice(0, 3), ["conflict", "conflict", "same"]) && w.swarm.observations()[0].value === "first", show(answers));
  check("the board takes 2000 keys, refuses a new one and goes on with the old", same(answers.slice(3), ["first", "refused", "same", "conflict", "refused"]) && w.swarm.observations().length === 2_000, show(answers));
  const one = setup();
  const or = await runRoot(one, coordinator(async (c) => { for (let i = 0; i < 30; i++) c.observe("k", `v${i}`); }));
  check("for one key 20 other values are listed", same([or.record.conflicts.length, or.record.conflictsNotListed], [20, 9]), show(or.record.conflictsNotListed));

  for (const [name, most] of [["concurrency", 64], ["maxAgents", 256], ["maxDepth", 16]] as const) {
    let error: unknown;
    try { new Swarm({ id: "x", limits: { [name]: most } }); new Swarm({ id: "x", limits: { [name]: most + 1 } }); } catch (e) { error = e; }
    check(`${name} may be ${most} and not more`, error instanceof RangeError && error.message.includes(String(most)), String(error));
  }
  const deep = setup({ limits: { maxAgents: 256, maxDepth: 16, graceMs: 100 } });
  const down = async (c: AgentContext): Promise<unknown> => { const h = c.spawn(agent("explorer", down, { steps: 0 })); return h ? c.join([h]) : never(); };
  const dr = await runRoot(deep, { role: "explorer", goal: "x", task: down }, async () => deep.swarm.cancel("stop"));
  check("the deepest tree ends in time, every parent with its answer", dr.at === 1_005 && dr.record.agents.length === 17 && dr.record.agents.filter((a) => a.reason === "no end in time").length === 1, show([dr.at, dr.record.agents.map((a) => a.reason)]));
}

/** A frame is the pool's only once, and no more are made than somebody waits for. */
async function framesOnce() {
  const box = { n: 0, disposed: 0 };
  for (const [name, make] of [["an object", () => box], ["a plain value", () => "frame"]] as const) {
    const gone: unknown[] = [];
    const w = setup({ limits: { ...SHORT, concurrency: 2 }, frames: { create: make as () => Frame, dispose: (f) => void gone.push(f) } });
    let inside = 0;
    let most = 0;
    const r = await runRoot(w, coordinator(async (ctx) => ctx.join(handlesOf([1, 2].map(() => ctx.spawn(agent("explorer", (c) => c.withFrame(async () => { most = Math.max(most, ++inside); await w.clock.sleep(10); inside -= 1; }))))))));
    const got = (r.outcome as { result: AgentOutcome<unknown>[] }).result;
    check(`${name} that comes twice is in one pair of hands and disposed of once; the other asker is told`, most === 1 && gone.length === 1 && got[0].status === "done" && same(got[1], { id: "a0.2", status: "failed", reason: "failed: the same frame twice" }), show([most, gone.length, got]));
  }
  // A pool that hands out again what was taken from an agent that never let go.
  const pool = { n: 0, disposed: 0 };
  const p = setup({ limits: { ...SHORT, concurrency: 1 }, frames: { create: () => pool, dispose: (f) => void (f.disposed += 1) } });
  let reused = false;
  const pr = await runRoot(p, coordinator(async (ctx) => ctx.join(handlesOf([ctx.spawn(agent("explorer", (c) => c.withFrame(never), { steps: 1, wallClockMs: 50 })), ctx.spawn(agent("explorer", (c) => c.withFrame(async () => { reused = true; })))]))));
  // The same frame from two creations that arrive after the end.
  const late = { n: 0, disposed: 0 };
  const z = setup({ limits: { ...SHORT, concurrency: 2 }, frames: { create: async () => { await z.clock.sleep(5_000); return late; }, dispose: (f) => void (f.disposed += 1) } });
  await runRoot(z, coordinator(async (ctx) => ctx.join(handlesOf([1, 2].map(() => ctx.spawn(agent("explorer", (c) => c.withFrame(async () => 1))))))));
  await z.clock.advance(10_000);
  check("a frame that arrives twice after the end is disposed of once", late.disposed === 1, String(late.disposed));
  check("a frame that was disposed of is not handed out again", !reused && pool.disposed === 1 && pr.agent("a0.2").reason === "failed: the same frame twice", show(pr.record.agents));

  // Holds by compiling: a task is given frames of its swarm's own type, a spawned one too.
  const typed = new Swarm<Frame>({ id: "typed", frames: new Frames() });
  const numbers = await typed.run({ role: "explorer", goal: "x", task: async (c) => {
    const own = await c.withFrame(async (f) => f.n);
    return [own, (await c.join(handlesOf([c.spawn({ role: "verifier", goal: "y", budget: { steps: 1 }, task: (d) => d.withFrame(async (f) => f.disposed) })])))[0].status];
  } });
  check("a task's context carries the frame's type", numbers.outcome.status === "done" && same(numbers.outcome.result, [0, "done"]), show(numbers.outcome));

  // The second creation is ready first and goes to the first agent; the first creation is then the second agent's.
  for (const firstFails of [false, true]) {
    const slow: Frames = new Frames(async (i, make) => { await s.clock.sleep(i === 0 ? 50 : 10); if (i === 0 && firstFails) throw new Error("no"); return make(); });
    const s = setup({ limits: { ...SHORT, concurrency: 3 }, frames: slow });
    const sr = await runRoot(s, coordinator(async (ctx) => (await ctx.join(handlesOf([1, 2].map(() => ctx.spawn(agent("explorer", (c) => c.withFrame(() => s.clock.sleep(100)))))))).map((x) => x.status)));
    check(firstFails ? "when that one fails, it was not made for the agent that took it over: another is made" : "no more frames are made than agents ask for", same([slow.asked.length, (sr.outcome as { result: unknown }).result], [firstFails ? 3 : 2, ["done", "done"]]) && slow.allGone, show([slow.asked, sr.outcome]));
  }
}

/** What a task passes, throws or does to its signal stays with that one agent. */
async function guests() {
  const s = setup({ limits: SHORT });
  let thrown: unknown;
  let told = false;
  const sr = await runRoot(s, coordinator(async (ctx) => ctx.join(handlesOf([
    ctx.spawn(agent("reader", async (c) => { c.signal.dispatchEvent = () => { throw new Error("D"); }; return never(); })),
    ctx.spawn(agent("reader", async (c) => { await aborted(c); return "told"; })),
  ]))), async () => { try { s.swarm.cancel("x"); } catch (e) { thrown = e; } await settle(); told = s.swarm.record().agents[2].status === "stopped"; });
  check("a signal whose abort throws does not reach the caller of cancel or keep others from being told", thrown === undefined && told && sr.at === 1_075, show([String(thrown), told, sr.at]));

  for (const below of [false, true]) {
    const m = setup({ limits: SHORT });
    const bad = async () => { throw { get message() { m.swarm.cancel("person stop"); return "boom"; } }; };
    const mr = await runRoot(m, coordinator(async (ctx) => (below ? ctx.join(handlesOf([ctx.spawn(agent("reader", bad))])) : bad())));
    check(`a message that cancels when it is read does not replace the cause (${below ? "a child" : "the root"})`, mr.agent(below ? "a0.1" : "a0").reason === "person stop" && mr.record.cancelled === "person stop", show(mr.record.agents));
  }
  const o = setup();
  const or = await runRoot(o, coordinator(async () => { throw { secret: "typed" }; }));
  check("of a thrown object without a message nothing of its content is kept, and a failed outcome has a reason and no more", same(or.outcome, { id: "a0", status: "failed", reason: "failed: [object Object]" }) && Object.keys(or.outcome).length === 3, show(or.outcome));

  const k = setup({ limits: SHORT });
  let kept: AgentContext | undefined;
  await runRoot(k, coordinator(async (ctx) => { kept = ctx; return never(); }));
  check("an abandoned task is refused a join like everything else", (await errorOf(kept!.join([]))) instanceof SwarmCancelled);

  for (const part of ["role", "goal", "area", "task", "budget"]) {
    const u = setup();
    const spec = { ...coordinator(async () => "fine"), get [part]() { throw new Error("unreadable"); } } as Root;
    const error = await errorOf(u.swarm.run(spec));
    const before = [u.swarm.record().agents.length, u.clock.swarmTimers.size, u.events.length];
    const again = await runRoot(u, coordinator(async () => "fine"));
    check(`a root whose ${part} cannot be read rejects and leaves nothing behind`, error instanceof Error && error.message === "unreadable" && same(before, [0, 0, 0]) && again.outcome.status === "done", show([String(error), before]));
  }

  const n = setup();
  const nr = await runRoot(n, coordinator(async (c) => [c.charge({}), c.charge({ tokens: 0, modelCalls: 0 }), c.canSpawn(), c.canSpawn({}), c.charge({ tokens: NaN }), c.charge(null as never)]));
  check("a charge of nothing succeeds without an event; canSpawn without an argument leaves the budget out", same((nr.outcome as { result: unknown }).result, [true, true, { ok: true }, { ok: false, reason: "budget" }, false, false]) && same(kinds(n.events, "budget").map((e) => e.data), [{ dimension: "tokens" }]), show([nr.outcome, n.events]));
}

// ── What review round 2 showed, by cause ──

/** Whatever wakes the swarm looks at the clock for everybody: each part of a timer, and a question like any call. */
async function everyLook() {
  // The first timer after a jump, which is only the first part of a split one.
  const jumped = async (limits: Limits, cancelAt: number | null, to: number) => {
    const w = setup({ limits });
    let at = 0;
    let left = 0;
    void w.swarm.run(coordinator(never)).then(() => ((at = w.clock.t), (left = w.clock.swarmTimers.size)));
    await settle();
    if (cancelAt !== null) { await w.clock.advance(cancelAt - w.clock.t); w.swarm.cancel("stop"); }
    w.clock.t = to;
    await w.clock.advance(0);
    const first = at;
    await w.clock.advance(5_000);
    return left ? "a timer is left" : [first, at];
  };
  check("the first timer after a jump past the grace period ends the run", same(await jumped(SHORT, 1_010, 1_170), [1_170, 1_170]));
  check("a first part that is late shortens the second", same(await jumped(SHORT, 1_010, 1_090), [0, 1_110]));
  check("and so does one that comes exactly at the end", same(await jumped(SHORT, 1_010, 1_110), [1_110, 1_110]));
  const weeks = 2 ** 31 + 1_000;
  check("the same for a deadline longer than the host's longest timer", same(await jumped({ graceMs: 100, budget: { wallClockMs: weeks } }, null, 1_000 + weeks + 101), [1_000 + weeks + 101, 1_000 + weeks + 101]));

  // A clock set back: the timers still count what was to come, and no more.
  const host = new Clock();
  let off = 0;
  let ended = 0;
  const back = new Swarm({ id: "b", limits: SHORT, now: () => host.t + off, timers: host.timers });
  void back.run(coordinator(never)).then(() => (ended = host.t));
  await settle();
  back.cancel("stop");
  off = -50_000;
  await host.advance(500);
  check("a clock that is set back does not make a grace period longer", ended === 1_100, String(ended));

  // A question answers what the next call will find.
  const q = setup({ limits: { graceMs: 10, budget: { steps: 10 } } });
  let answers: unknown;
  await runRoot(q, coordinator(async (ctx) => {
    ctx.spawn(agent("reader", never, { steps: 10, wallClockMs: 20 }));
    await settle();
    q.clock.t += 50;
    const left = ctx.remaining().steps;
    const can = ctx.canSpawn({ steps: 5 });
    answers = [left, can, ctx.spawn(agent("reader", async () => 1, { steps: 5 }))?.id];
  }));
  check("remaining and canSpawn count what an overdue child brings back, as spawn does", same(answers, [10, { ok: true }, "a0.2"]), show(answers));
  const first = setup({ limits: { graceMs: 10, budget: { steps: 10 } } });
  let can: unknown;
  await runRoot(first, coordinator(async (ctx) => {
    ctx.spawn(agent("reader", never, { steps: 10, wallClockMs: 20 }));
    await settle();
    first.clock.t += 50;
    can = [ctx.canSpawn({ steps: 5 }), ctx.spawn(agent("reader", async () => 1, { steps: 5 }))?.id];
  }));
  check("canSpawn says so also when it is the first to look", same(can, [{ ok: true }, "a0.2"]), show(can));

  const questions: [string, (ctx: AgentContext) => unknown][] = [["remaining", (x) => x.remaining()], ["canSpawn", (x) => x.canSpawn()]];
  for (const [name, ask] of questions) {
    const t = setup({ limits: SHORT });
    const tr = await runRoot(t, coordinator(async (ctx) => { for (let i = 0; i < 3_000 && !ctx.signal.aborted; i++) { t.clock.t += 1; ask(ctx); await null; } return "partial"; }));
    check(`a task that waits for its signal over ${name} is told at its deadline`, same([tr.outcome, tr.at], [{ id: "a0", status: "stopped", reason: "budget: time", result: "partial" }, 2_000]), show([tr.outcome, tr.at]));

    // All that moves the run is the task of an agent that was abandoned long ago.
    const z = setup({ limits: { graceMs: 100, budget: { wallClockMs: 5_000 } } });
    let over = 0;
    void z.swarm.run(coordinator(async (ctx) => {
      await ctx.join(handlesOf([ctx.spawn(agent("reader", async (c) => { for (let i = 0; i < 9_000 && !over; i++) { z.clock.t += 1; if (i === 10) z.swarm.cancel("stop"); ask(c); await null; } }))]));
      return never();
    })).then(() => (over = z.clock.t));
    for (let i = 0; i < 20 && !over; i++) await settle();
    check(`an abandoned task that only calls ${name} does not hold the run after a cancel`, over > 1_110 && over <= 1_115, String(over));
  }
}

/** Nobody gets more time because a child was given up: the bound on the run is the same at every depth. */
async function noExtraTime() {
  // Every parent in a chain goes on in a loop after its join. Only who has not ended moves the clock.
  const chain = async (levels: number, call: (ctx: AgentContext) => unknown) => {
    const w = setup({ limits: { ...SHORT, maxDepth: 16, maxAgents: 20 } });
    let over = 0;
    const task = async (ctx: AgentContext): Promise<unknown> => {
      if (ctx.depth === levels) return never();
      await ctx.join(handlesOf([ctx.spawn(agent("explorer", task, { steps: ctx.remaining().steps - 1 }))]));
      for (let i = 0; i < 3_000 && !over; i++) {
        if (w.swarm.record().agents[ctx.depth].status === "running") w.clock.t += 1;
        await Promise.resolve(call(ctx)).catch(noopFn);
      }
      return "late";
    };
    void w.swarm.run({ role: "explorer", goal: "x", task }).then(() => (over = w.clock.t));
    await w.clock.advance(1_100);
    for (let i = 0; i < 20 && !over; i++) await settle();
    return { over, reasons: w.swarm.record().agents.map((a) => a.reason) };
  };
  const calls: [string, (ctx: AgentContext) => unknown][] = [["step", (x) => x.step("a")], ["observe", (x) => x.observe("k", "v")], ["remaining", (x) => x.remaining()], ["join", (x) => x.join([])]];
  for (const levels of [1, 2, 4, 16]) for (const [name, call] of calls) {
    const { over, reasons } = await chain(levels, call);
    check(`${levels} levels of parents that loop over ${name} after their joins end with the grace period`, over >= 2_100 && over <= 2_101 && reasons.length === levels + 1 && reasons.every((x) => x === "no end in time"), show([over, reasons]));
  }

  // The child is given up at 1075, while the parent, cancelled later, has until 1160.
  const early = async (settleAt: number, loop = false) => {
    const w = setup({ limits: SHORT });
    const end = byHand();
    let over = 0;
    const r = await runRoot(w, coordinator(async (ctx) => {
      await ctx.join(handlesOf([ctx.spawn(agent("reader", never))]));
      for (let i = 0; loop && i < 3_000 && !over; i++) { w.clock.t += 1; ctx.step("a"); over = w.swarm.record().endedAt ?? 0; await null; }
      return end.promise;
    }), async () => {
      w.swarm.cancel("one", "a0.1");
      await w.clock.advance(60);
      w.swarm.cancel("all");
      await w.clock.advance(40);
      if (loop) return;
      w.clock.t = settleAt;
      end.give("value");
      await settle();
    });
    return [r.outcome, r.agent("a0").endedAt];
  };
  const late = { id: "a0", status: "stopped", reason: "no end in time" };
  const kept = { id: "a0", status: "stopped", reason: "all", result: "value" };
  const ends = [await early(1_160), await early(1_161), await early(1_190), await early(0, true)];
  check("a parent that was answered with time of its own left has that time and no more", same(ends, [[kept, 1_160], [late, 1_161], [late, 1_190], [late, 1_161]]), show(ends));

  // A first look that comes after everybody's time finds nobody in time, whoever was waiting for whom.
  const w = setup({ limits: SHORT });
  const r = await runRoot(w, coordinator(async (ctx) => (await ctx.join(handlesOf([ctx.spawn(agent("reader", never))]))).length), async () => { w.swarm.cancel("all"); w.clock.t = 1_101; w.swarm.cancel("whatever", "nobody"); await settle(); });
  check("a parent whose own time is over does not get to use the answer", same([r.outcome, r.at], [late, 1_101]), show([r.outcome, r.at]));
}

// ── The third amendment ──

/** The swarm's own methods look at the clock like any call of a task, and no record is behind it. */
async function ownersLook() {
  const calls: [string, (s: Swarm<Frame>) => unknown][] = [["record", (s) => s.record()], ["observations", (s) => s.observations()], ["cancel", (s) => s.cancel("x", "nobody")]];
  for (const [name, call] of calls) {
    const copies: SwarmRecord[] = [];
    const w = setup({ limits: SHORT, onRecord: (x) => void copies.push(x) });
    let signal: AbortSignal | undefined;
    let over = 0;
    const nest = async (ctx: AgentContext): Promise<unknown> => { signal ??= ctx.signal; ctx.observe("k", "v"); ctx.spawn(agent("explorer", nest, { steps: 1 })); return never(); };
    void w.swarm.run({ role: "explorer", goal: "x", task: nest }).then(() => (over = w.clock.t));
    await settle();
    w.clock.t = 1_999;
    call(w.swarm);
    const before = signal?.aborted;
    w.clock.t = 2_000;
    call(w.swarm);
    check(`${name} aborts the signal of an agent whose deadline has passed, and not before`, before === false && signal?.aborted === true && signal.reason === "budget: time", show([before, signal?.reason]));
    w.clock.t = 2_060;
    call(w.swarm);
    const some = kinds(w.events, "ended").map((e) => e.agentId);
    w.clock.t = 2_101;
    copies.length = 0;
    const said = call(w.swarm);
    await settle();
    check(`${name} ends whoever is past the grace period, though no timer fired`, same(some, ["a0.1.1.1", "a0.1.1"]) && over === 2_101 && kinds(w.events, "ended").length === 4, show([some, over]));
    if (name === "record") check("the record it gives shows nobody running whom the clock has ended", (said as SwarmRecord).agents.every((a) => a.status === "stopped") && (said as SwarmRecord).endedAt === 2_101, show(said));
    check(`nor does one that onRecord gets for ${name}, one for each end`, copies.length === 2 && copies.every((x) => x.agents.every((a) => a.status !== "running")) && copies[0] !== copies[1] && copies[0].agents !== copies[1].agents, show(copies));
  }
}

/** Of a throw and a cancel the one that came first says how the agent ended. */
async function failuresStay() {
  const failed = (id: string) => ({ id, status: "failed", reason: "failed: fell" });
  const fall = async (ctx: AgentContext) => { ctx.spawn(agent("reader", never, { steps: 1 })); throw new Error("fell"); };
  const d = setup({ limits: SHORT });
  let signal: AbortSignal | undefined;
  const dr = await runRoot(d, coordinator((ctx) => { signal = ctx.signal; return fall(ctx); }, { wallClockMs: 50 }));
  check("an agent that failed before its deadline has failed, though its last child ends after it", same([dr.outcome, dr.at, dr.agent("a0").reason, kinds(d.events, "ended").at(-1)?.data], [failed("a0"), 1_075, "failed: fell", { status: "failed", reason: "failed: fell" }]), show([dr.outcome, dr.at]));
  check("what it left running is told of the deadline all the same", signal?.reason === "budget: time", String(signal?.reason));
  for (const whom of ["a0.1", "a0"]) {
    const c = setup({ limits: SHORT });
    let seen: unknown;
    const cr = await runRoot(c, coordinator(async (ctx) => { seen = await ctx.join(handlesOf([ctx.spawn(agent("explorer", fall))])); }), async () => { c.swarm.cancel("person", whom); });
    check(`and so has one that is cancelled meanwhile, ${whom === "a0" ? "with its parent" : "by itself"}`, same([seen, cr.agent("a0.1").status], [[failed("a0.1")], "failed"]), show([seen, cr.record.agents]));
  }
  const s = setup({ limits: SHORT });
  const sr = await runRoot(s, coordinator(async (ctx) => { await aborted(ctx); return fall(ctx); }, { wallClockMs: 50 }));
  check("one that throws after its deadline was stopped", same(sr.outcome, { id: "a0", status: "stopped", reason: "budget: time" }), show(sr.outcome));
}

/** A task that has settled asks for nothing any more, whatever happened before or after. */
async function settledIsEnded() {
  const ways: [string, (w: World, ctx: AgentContext) => Promise<unknown>, string | null][] = [
    ["returned", async () => 1, null],
    ["returned and was then cancelled", async () => 1, "person"],
    ["was cancelled and then returned", async (w) => { w.swarm.cancel("person"); return 1; }, null],
    ["threw and was then cancelled", async () => { throw new Error("fell"); }, "person"],
  ];
  for (const [name, settles, then] of ways) {
    const w = setup({ limits: SHORT, frames: new Frames() });
    let kept: AgentContext | undefined;
    let child: AgentHandle<unknown> | null = null;
    void w.swarm.run({ role: "explorer", goal: "x", task: async (ctx) => { kept = ctx; child = ctx.spawn(agent("reader", never)); await settle(); return settles(w, ctx); } });
    for (let i = 0; i < 4; i++) await settle();
    if (then) w.swarm.cancel(then);
    const c = kept!;
    const running = w.swarm.record().agents[0].status;
    const said = [c.canSpawn(), c.spawn(agent("reader", never)), c.step("x"), c.charge({ tokens: 1 }), c.observe("k", "v")];
    const waits = [await errorOf(c.withFrame(async () => 1)), await errorOf(c.exclusive("l", async () => 1))];
    check(`an agent whose task ${name} is refused with "ended" while its child is still ending`, running === "running" && same(said, [{ ok: false, reason: "ended" }, null, false, false, "refused"]) && same(w.swarm.record().refusals.map((x) => x.reason), ["ended"]) && waits.every((e) => e instanceof SwarmCancelled && e.message === "this agent has ended"), show([running, said, w.swarm.record().refusals, waits.map(String)]));
    let read: unknown;
    void c.join([child!]).then((x) => (read = x));
    await w.clock.advance(5_000);
    check(`and may still read how that child ended (${name})`, same(read, [{ id: "a0.1", status: "stopped", reason: "no end in time" }]), show(read));
  }
}

/** What is decided and what follows from it is one change, however the clock moves and whoever cancels meanwhile. */
async function oneChange() {
  for (const what of ["frame", "lane"] as const) {
    const use = (ctx: AgentContext, fn: () => Promise<unknown>) => (what === "frame" ? ctx.withFrame(fn) : ctx.exclusive("l", fn));
    const of = (w: World, id: string) => w.events.filter((e) => e.agentId === id && e.kind !== "spawned").map((e) => [e.kind, e.t - 1_000]);
    const asked = async (how: "the clock" | "a cancel") => {
      const w: World = setup({ limits: { ...SHORT, concurrency: 1 }, frames: new Frames(), onEvent: (e, swarm) => { if (how === "a cancel" && e.kind === "ended" && e.agentId === "a0.3") swarm.cancel("person", "a0.2"); } });
      const r = await runRoot(w, coordinator(async (ctx) => ctx.join(handlesOf([
        ctx.spawn(agent("explorer", (c) => use(c, () => w.clock.sleep(500)))),
        ctx.spawn(agent("explorer", async (c) => {
          await settle();
          if (how === "the clock") w.clock.readings = [1_049, 1_050]; else w.clock.t = 1_140;
          const e = await errorOf(use(c, async () => 1));
          return [e instanceof SwarmCancelled, w.clock.t - 1_000];
        }, { steps: 1, ...(how === "the clock" && { wallClockMs: 50 }) })),
        ctx.spawn(agent("reader", how === "the clock" ? async () => 1 : never, { steps: 1, wallClockMs: 20 })),
      ]))));
      return [(r.outcome as { result: AgentOutcome<unknown>[] }).result?.[1], of(w, "a0.2")];
    };
    const byClock = await asked("the clock");
    check(`a ${what} asked for a moment before the deadline is waited for until the deadline`, same(byClock, [{ id: "a0.2", status: "stopped", reason: "budget: time", result: [true, 50] }, [[`${what}_wait`, 49], [`${what}_failed`, 50], ["ended", 50]]]), show(byClock));
    const byCancel = await asked("a cancel");
    check(`a cancel from onEvent while an agent asks for a ${what} ends its wait at once`, same(byCancel, [{ id: "a0.2", status: "stopped", reason: "person", result: [true, 140] }, [[`${what}_wait`, 140], [`${what}_failed`, 140], ["ended", 140]]]), show(byCancel));

    // The whole run ends between two readings.
    const frames = new Frames();
    const e = setup({ limits: SHORT, frames });
    await runRoot(e, { role: "explorer", goal: "x", task: async (ctx) => { e.clock.readings = [1_999, 2_101]; await use(ctx, async () => 1); } });
    await e.clock.advance(5_000);
    check(`nothing about a ${what} comes after the end, and no frame is left`, e.events.at(-1)?.kind === "ended" && frames.allGone, show([e.events, frames.made]));
    const c = setup({ limits: { graceMs: 0 }, frames: new Frames(), onEvent: (x, swarm) => { if (x.kind === "ended" && x.agentId === "a0.1") { swarm.cancel("one is lost"); c.clock.t += 1; } } });
    await runRoot(c, { role: "explorer", goal: "x", task: async (ctx) => { ctx.spawn(agent("reader", never, { steps: 1, wallClockMs: 10 })); await settle(); c.clock.t += 20; await use(ctx, async () => 1); } });
    check(`nor when a cancel from onEvent ends the run while a ${what} is asked for`, c.events.at(-1)?.kind === "ended" && kinds(c.events, "ended").length === 2, show(c.events));

    // The look right before the function starts finds a sibling overdue, and a person cancels at that.
    let started = false;
    const f = setup({ frames: new Frames(), onEvent: (x, swarm) => { if (x.kind === "ended" && x.agentId === "a0.1") swarm.cancel("one is lost"); if (x.kind === what) f.clock.t = 4_000; } });
    const fr = await runRoot(f, { role: "explorer", goal: "x", task: async (ctx) => { ctx.spawn(agent("reader", never, { steps: 1, wallClockMs: 10 })); await settle(); await use(ctx, async () => { started = true; }); } });
    check(`the function in a ${what} does not start for an agent cancelled by the look before it`, !started && (fr.outcome as { reason: string }).reason === "one is lost", show([started, fr.outcome]));

    // A list whose entry asks for something when it is read.
    const g = setup({ limits: { ...SHORT, concurrency: 1 }, frames: new Frames() });
    const gr = await runRoot(g, { role: "explorer", goal: "x", task: async (ctx) => {
      const handle = ctx.spawn(agent("explorer", (x) => use(x, async () => 1)));
      const list = Object.defineProperty([null], 0, { get: () => { void use(ctx, () => settle()); return handle; } });
      return errorOf(ctx.join(list as never));
    } });
    check(`a list that takes a ${what} while join reads it is misuse`, gr.at === 1_000 && (gr.outcome as { result: unknown }).result instanceof SwarmMisuse, show([gr.at, gr.outcome]));
  }

  for (const look of [true, false]) {
    const s = setup({ limits: { graceMs: 10 } });
    let ran = false;
    const sr = await runRoot(s, coordinator(async (ctx) => { const h = ctx.spawn(agent("reader", async () => { ran = true; }, { steps: 1, wallClockMs: 5 })); s.clock.t += 50; if (look) ctx.step("a"); return h?.id; }));
    check(`the task of an agent whose time is over before it starts is not started (${look ? "somebody" : "nobody"} looked before)`, !ran && sr.agent("a0.1").reason === "no end in time", show([ran, sr.agent("a0.1")]));
  }
  const b = setup({ limits: SHORT });
  const br = await runRoot(b, coordinator(async (ctx) => { const h = ctx.spawn(agent("reader", async (c) => c.signal.reason)); b.swarm.cancel("early", "a0.1"); return ctx.join([h!]); }));
  check("the task of an agent cancelled before it starts is started and finds its signal aborted", same((br.outcome as { result: unknown }).result, [{ id: "a0.1", status: "stopped", reason: "early", result: "early" }]), show(br.outcome));

  // One reading for one change: on a clock that moves at every reading the record and the events say the same.
  const k = setup({ limits: SHORT });
  k.clock.tick = () => 1;
  const kr = await runRoot(k, coordinator(async (ctx) => ctx.join(handlesOf([ctx.spawn(agent("reader", async () => 1))]))));
  check("an end has one time in the record and in its event", same(kinds(k.events, "ended").map((e) => e.t), ["a0.1", "a0"].map((id) => kr.agent(id).endedAt)) && kr.record.endedAt === kr.agent("a0").endedAt, show([kr.record, k.events]));
}

/** What a task passes is taken for what it is, or refused; numbers are exact wherever they are counts. */
async function takenLiterally() {
  const other = setup();
  let foreign: AgentHandle<unknown> | null = null;
  await runRoot(other, coordinator(async (ctx) => { foreign = ctx.spawn(agent("reader", async () => 1)); }));
  const w = setup();
  const r = await runRoot(w, coordinator(async (ctx) => {
    const [a, b] = handlesOf([1, 2].map(() => ctx.spawn(agent("reader", async () => 1))));
    const sparse = [a, , b]; // eslint-disable-line no-sparse-arrays
    const lists: unknown[] = [sparse, [{ id: "a0.1" }], [foreign], [a, null], ["a0.1"], "a0.1"];
    const errors = [];
    for (const list of lists) errors.push((await errorOf(ctx.join(list as never))) instanceof SwarmMisuse);
    return [errors, (await ctx.join([b, a, b])).map((x) => x.id)];
  }));
  check("join takes the handles that spawn gave, each in its place, and nothing that looks like one", same((r.outcome as { result: unknown }).result, [[true, true, true, true, true, true], ["a0.2", "a0.1", "a0.2"]]), show(r.outcome));

  const c = setup();
  const cr = await runRoot(c, { role: "planner", goal: "x", task: async (ctx) => [
    ctx.charge({ steps: 5 } as never), ctx.charge({ token: 5 } as never), ctx.charge({ tokens: 5, modelCall: 1 } as never), ctx.charge({ tokens: 5, other: undefined, steps: 0 } as never), ctx.charge(new Proxy({}, { ownKeys() { throw new Error("no"); } })),
  ] });
  check("a charge that names an amount charge does not know is refused whole, without an event", same((cr.outcome as { result: unknown }).result, [false, false, false, true, false]) && same(cr.agent("a0").spent, { steps: 0, modelCalls: 0, tokens: 5 }) && kinds(c.events, "budget").length === 0, show([cr.outcome, cr.agent("a0").spent, c.events]));

  const n = setup();
  const nr = await runRoot(n, coordinator(async (ctx) => [ctx.canSpawn({ steps: 1, wallClockMs: null as never }), ctx.spawn(agent("reader", async () => 1, { steps: 1, wallClockMs: null as never }))]));
  check("null is not a time that was not given", same((nr.outcome as { result: unknown }).result, [{ ok: false, reason: "budget" }, null]), show(nr.outcome));

  const most = Number.MAX_SAFE_INTEGER;
  const big = setup({ limits: { budget: { steps: 50, tokens: most } } });
  const bigRun = await runRoot(big, coordinator(async (ctx) => { ctx.spawn(agent("reader", async () => 1, { steps: 30 })); }));
  check("a share of a very large amount is exact", bigRun.agent("a0.1").budget.tokens === 5404319552844594, String(bigRun.agent("a0.1").budget.tokens));
  for (const estimateSteps of [3002399751580331, 3002399751580335, 7, 0]) {
    const steps = planHandoff({ items: [{ key: "a", estimateSteps: 0 }, { key: "b", estimateSteps }], remaining: { steps: most, modelCalls: 1, tokens: 1, wallClockMs: 1 }, depth: 0, role: "planner", limits: DEFAULT_SWARM_LIMITS, agents: 1, minStepsPerAgent: 0 }).give[0].budget.steps;
    check(`handoff: 1.5 times ${estimateSteps} is rounded up`, BigInt(steps) * BigInt(2) - BigInt(estimateSteps) * BigInt(3) === BigInt(estimateSteps % 2), String(steps));
  }

  // The one place where the sum of a start and a whole number of milliseconds comes out past the parent's deadline.
  const f = setup({ limits: { budget: { wallClockMs: 1_600 } } });
  f.clock.t = 2 ** -42;
  const fr = await runRoot(f, coordinator(async (ctx) => { f.clock.t = 575 + 3 * 2 ** -43; ctx.spawn(agent("reader", async () => 1, { steps: 1, wallClockMs: 1_025 })); }));
  check("a child's deadline is its parent's at most, to the last digit", fr.agent("a0.1").deadlineAt === fr.agent("a0").deadlineAt, show(fr.record.agents.map((a) => a.deadlineAt)));

  const o = setup();
  const secret = { typed: "secret" } as never;
  const or = await runRoot(o, { role: "coordinator", goal: secret, area: secret, task: async (ctx) => {
    ctx.step(secret);
    ctx.spawn({ role: "reader", goal: secret, area: secret, budget: { steps: 1 }, task: aborted as never });
    ctx.spawn({ role: "reader", goal: secret, budget: { steps: -1 }, task: never });
    o.swarm.cancel(secret, "a0.1");
  } });
  check("of an object given as a label, a goal or a reason nothing is stored", !/secret|typed/.test(JSON.stringify([or.record, o.events])) && or.agent("a0.1").reason === "cancelled", show([or.record, o.events]));
}

// ── What review round 3 showed, by cause ──

/** A timer that fires is no proof that the time is over, and the very end of a grace period is still in it. */
async function timersOnlyWake() {
  for (const by of [1, 2, 5]) for (const how of ["timers that are early", "a clock that is behind"] as const) {
    const shift = (w: World) => { if (how === "timers that are early") w.clock.takes = (ms) => Math.max(0, ms - by); else w.clock.behind = by; };
    const own = how === "timers that are early" ? 0 : by;
    const d = setup({ limits: SHORT });
    const dr = await runRoot(d, coordinator(async (ctx) => { shift(d); await aborted(ctx); return ctx.remaining().wallClockMs; }));
    check(`${how} by ${by} ms: nobody is stopped before the deadline on the clock`, same([dr.outcome, dr.record.endedAt], [{ id: "a0", status: "stopped", reason: "budget: time", result: 0 }, 2_000]), show([dr.outcome, dr.record.endedAt]));
    const grace = async (ms: number) => {
      const g = setup({ limits: SHORT });
      const gr = await runRoot(g, coordinator(async (ctx) => { await aborted(ctx); await g.clock.sleep(ms + own); return "kept"; }), async () => { g.swarm.cancel("stop"); shift(g); });
      return [(gr.outcome as { result?: unknown }).result, gr.record.endedAt];
    };
    const ends = [await grace(99), await grace(100), await grace(5_000)];
    check(`${how} by ${by} ms: nobody is given up before the grace period is over on the clock, nor later`, same(ends, [["kept", 1_099], ["kept", 1_100], [undefined, 1_100]]), show(ends));
  }
  // What is further behind was set back, and one that stands still will not get there: the timers decide.
  const b = setup({ limits: SHORT });
  const br = await runRoot(b, coordinator(async () => { b.clock.behind = 300; return never(); }));
  check("a clock set back before the deadline makes neither the deadline nor the grace period later", br.at === 2_100 && br.record.endedAt === 1_800, show([br.at, br.record.endedAt]));
  const s = setup({ limits: SHORT });
  s.clock.tick = () => ((s.clock.behind = Math.max(0, s.clock.t - 1_990)), 0);
  const sr = await runRoot(s, coordinator(never));
  check("a clock that stands still just before the deadline does not hold the run", sr.at > 2_000 && sr.at <= 2_200, String(sr.at));

  const last = async (limits: Limits, sleeps: number[]) => {
    const w = setup({ limits: { ...SHORT, ...limits } });
    const depth = limits.maxDepth ?? 0;
    const task = async (ctx: AgentContext): Promise<unknown> => {
      if (ctx.depth < depth) return ctx.join(handlesOf([ctx.spawn(agent("explorer", task, { steps: 0 }))]));
      await aborted(ctx);
      for (const ms of sleeps) await w.clock.sleep(ms);
      return "just";
    };
    const r = await runRoot(w, { role: "explorer", goal: "x", task }, async () => w.swarm.cancel("stop"));
    return [r.record.agents[depth].reason, r.record.agents[depth].endedAt! - 1_000, w.clock.swarmTimers.size];
  };
  const inTime: [Limits, number[]][] = [
    [{ maxDepth: 0, graceMs: 50 }, [50]], [{ maxDepth: 0, graceMs: 50 }, [25, 25]], [{ maxDepth: 0, graceMs: 50 }, [49, 1]], [{ maxDepth: 0, graceMs: 50 }, [10, 20, 20]],
    [{ maxDepth: 0, graceMs: 1 }, [1]], [{ maxDepth: 3, graceMs: 4 }, [1]], [{ maxDepth: 3, graceMs: 50 }, [5, 7]], [{ maxDepth: 0, graceMs: 0 }, [0]],
  ];
  for (const [limits, sleeps] of inTime) {
    const sum = sleeps.reduce((a, ms) => a + ms, 0);
    const got = [await last(limits, sleeps), await last(limits, [...sleeps, 1])];
    check(`of ${limits.graceMs} ms at depth ${limits.maxDepth}: a task that sleeps ${sleeps.join(" and ")} ends in time, 1 ms more is too late`, same(got, [["stop", sum, 0], ["no end in time", sum, 0]]), show(got));
  }

  // The same moment for a task that lets no timer run: at it a call is in time, and the first reading after it is not.
  for (const [name, call] of [["step", (x: AgentContext) => x.step("x")], ["remaining", (x: AgentContext) => x.remaining()]] as const) {
    const w = setup({ limits: { ...SHORT, maxDepth: 0 } });
    w.clock.tick = () => 1;
    let over = 0;
    void w.swarm.run(coordinator(async (ctx) => { for (let i = 0; i < 3_000 && !over; i++) { call(ctx); await null; } })).then((x) => (over = x.record.endedAt!));
    for (let i = 0; i < 20 && !over; i++) await settle();
    const { deadlineAt } = w.swarm.record().agents[0];
    check(`a loop over ${name} ends at the first reading of the clock after the grace period`, over === deadlineAt + 101, show([over, deadlineAt]));
  }

  // A hidden tab: timers fire on whole seconds only. A share of a second is then enough to outlast a child.
  let lost = 0;
  let late = 0;
  for (let at = 0; at < 1_000; at += 50) {
    const w = setup({ limits: { graceMs: 4_000 } });
    w.clock.takes = (ms) => Math.ceil((w.clock.t + ms) / 1_000) * 1_000 - w.clock.t;
    const down = async (ctx: AgentContext): Promise<unknown> => { const h = ctx.spawn(agent("explorer", down, { steps: 0 })); return h ? ctx.join([h]) : never(); };
    const r = await runRoot(w, { role: "explorer", goal: "x", task: down }, async () => { await w.clock.advance(at); w.swarm.cancel("stop"); });
    lost += r.record.agents.filter((a) => a.reason === "no end in time").length - 1;
    if (r.at > 1_000 + at + 4_000) late += 1;
  }
  check("no parent is lost with its child when timers are as coarse as one share", lost === 0 && late === 0, show([lost, late]));
}

/** What is stored of a task's own values is a text it gave as one, whole characters of it. */
async function onlyItsWords() {
  const typed = "secret typed";
  const reasonOf = async (thrown: unknown) => { const w = setup(); const r = await runRoot(w, coordinator(async () => { throw thrown; })); return [(r.outcome as { reason: string }).reason, JSON.stringify([r.record, w.events])]; };
  class Own { toString() { return typed; } }
  const things: [string, unknown][] = [
    ["an array", [typed]], ["an object with its own toString", { toString: () => typed }], ["one of a class", new Own()], ["one that becomes a text another way", { [Symbol.toPrimitive]: () => typed }],
    ["a function", () => "secret typed"], ["a symbol", Symbol(typed)], ["an object whose message is no text", { message: [typed] }],
  ];
  for (const [name, thing] of things) {
    const [reason, all] = await reasonOf(thing);
    check(`of ${name} that is thrown nothing is stored`, /^failed: ./.test(reason) && !/secret|typed/.test(all), reason);
  }
  const plain = [await reasonOf("a text"), await reasonOf(7), await reasonOf(false), await reasonOf(new Error("a message"))].map((x) => x[0]);
  check("a thrown text, number or truth value is its own reason, an error gives its message", same(plain, ["failed: a text", "failed: 7", "failed: false", "failed: a message"]), show(plain));

  // A pair of code units is one character: here the cut would fall between the two.
  const face = "\u{1F600}";
  const long = (max: number) => "a".repeat(max - 1) + face;
  const w = setup();
  const r = await runRoot(w, { role: "coordinator", goal: long(200), area: long(200), task: async (ctx) => {
    ctx.step(long(120));
    const { current } = w.swarm.record().agents[0];
    ctx.spawn(agent("reader", never, { steps: -1 }, long(200)));
    ctx.spawn(agent("reader", never, { steps: -1 }, long(120)));
    ctx.observe(long(120), "v"); ctx.observe(long(120), "w");
    const h = ctx.spawn(agent("reader", aborted));
    w.swarm.cancel(long(200), "a0.1");
    await ctx.join([h!]);
    check("the current label is cut the same way", current === "a".repeat(119), current);
    throw new Error("a".repeat(191) + face);
  } });
  // Half a character is written as an escape by JSON.stringify, a whole one is not.
  const stored = JSON.stringify([r.outcome, r.record, w.events]);
  check("a text is never cut inside a character", !/\\ud[89a-f]/i.test(stored) && r.agent("a0").goal === "a".repeat(199) && r.agent("a0.1").reason === "a".repeat(199) && r.agent("a0").reason === `failed: ${"a".repeat(191)}`, stored.match(/.{30}\\ud[89a-f].{5}/i)?.[0]);
  const fits = setup();
  check("and a character that fits stays", (await runRoot(fits, { role: "reader", goal: "a".repeat(198) + face, task: async () => 1 })).agent("a0").goal === "a".repeat(198) + face);

  class Cost { tokens = 5; }
  const costs: [string, unknown, boolean][] = [
    ["a map", new Map([["tokens", 5]]), false], ["an inherited amount it does not know", Object.create({ token: 5 }), false], ["an inherited amount it knows", Object.create({ tokens: 5 }), false],
    ["an amount that is not listed", Object.defineProperty({}, "token", { value: 5 }), false], ["an amount named by a symbol", { [Symbol("token")]: 5 }, false], ["an array", [], false], ["an object of a class", new Cost(), false],
    ["an object that hides its prototype", new Proxy({}, { getPrototypeOf() { throw new Error("no"); } }), false], ["a plain object", { tokens: 5 }, true], ["one without a prototype", Object.assign(Object.create(null), { tokens: 5 }), true],
  ];
  for (const [name, cost, charged] of costs) {
    const c = setup();
    const cr = await runRoot(c, { role: "planner", goal: "x", task: async (ctx) => ctx.charge(cost as never) });
    check(`a charge with ${name} is ${charged ? "charged" : "refused whole"}`, same([(cr.outcome as { result: unknown }).result, cr.agent("a0").spent.tokens, kinds(c.events, "budget").length], [charged, charged ? 5 : 0, 0]), show([cr.outcome, cr.agent("a0").spent]));
  }
}

/** A question is answered for the clock as it is when its own look, callbacks included, is over. */
async function askedAgain() {
  const jumps = new Map([["a0.1", 1_300], ["a0.2", 2_080]]);
  const w = setup({ limits: { ...SHORT, budget: { wallClockMs: 1_000 } }, onEvent: (e) => { if (e.kind === "ended") w.clock.t = Math.max(w.clock.t, jumps.get(e.agentId) ?? 0); } });
  let said: unknown;
  await runRoot(w, coordinator(async (ctx) => {
    for (const wallClockMs of [10, 100]) ctx.spawn(agent("reader", never, { steps: 1, wallClockMs }));
    ctx.spawn(agent("reader", never, { steps: 1 }));
    await never();
  }), async () => { w.clock.t = 1_086; said = w.swarm.record().agents.map((a) => a.status); });
  check("a record shows nobody running whom the clock ended during the callbacks of the same look", same(said, ["running", "stopped", "stopped", "stopped"]) && w.events.filter((e) => e.kind === "ended")[1].t === 1_300, show([said, kinds(w.events, "ended")]));
}

/** Rules that held but that nothing here would have missed. */
async function notHeldBefore() {
  // The first look comes after the deadline and after the grace period.
  const a = setup({ limits: { maxDepth: 0, graceMs: 10, budget: { wallClockMs: 100 } } });
  let signal: AbortSignal | undefined;
  await runRoot(a, coordinator(async (ctx) => { signal = ctx.signal; return never(); }), async () => { a.clock.t += 500; a.swarm.record(); });
  check("an agent that is told and given up in one look still has its signal aborted", signal?.aborted === true && signal.reason === "budget: time", String(signal?.reason));

  // A has the lane and is given up in the same look that finds the deadline of B, who waits for it.
  const b = setup({ limits: { maxDepth: 1, graceMs: 100 } });
  await runRoot(b, coordinator(async (ctx) => ctx.join(handlesOf([
    ctx.spawn(agent("reader", (c) => c.exclusive("L", never))),
    ctx.spawn(agent("reader", (c) => c.exclusive("L", async () => 1), { steps: 1, wallClockMs: 200 })),
  ]))), async () => { b.swarm.cancel("one", "a0.1"); await settle(); b.clock.t += 210; b.swarm.record(); });
  check("every deadline is noticed before a lane is freed: a waiter past its own gets none", same(b.events.filter((e) => e.agentId === "a0.2" && /^lane/.test(e.kind)).map((e) => e.kind), ["lane_wait", "lane_failed"]), show(b.events));

  const c = setup();
  await runRoot(c, coordinator(async (ctx) => { for (let i = 0; i < 50; i++) await ctx.exclusive(`lane ${i}`, async () => 1); }));
  check("a lane nobody uses is forgotten", (c.swarm as unknown as { lanes: Map<string, unknown> }).lanes.size === 0);

  const r = setup({ limits: SHORT });
  const rr = await runRoot(r, coordinator(aborted), async () => r.swarm.cancel("by id", "a0"));
  check("a cancel of the root by its id is a cancel of the run", rr.record.cancelled === "by id", show(rr.record.cancelled));
  check("a stopped agent whose task returned nothing has no result at all", same(Object.keys(rr.outcome), ["id", "status", "reason"]), show(Object.keys(rr.outcome)));

  const h = setup({ frames: new Frames() });
  let held: unknown;
  await runRoot(h, { role: "explorer", goal: "x", task: (ctx) => ctx.withFrame(() => ctx.exclusive("l", async () => { await h.clock.sleep(40); held = h.swarm.record().agents[0].frameHeldMs; })) });
  check("a hold is counted while its agent is inside a lane too", held === 40, String(held));

  // Set back during a wait and during a hold.
  const n = setup({ frames: new Frames(), limits: { concurrency: 1 } });
  const live: number[] = [];
  const nr = await runRoot(n, coordinator(async (ctx) => ctx.join(handlesOf([1, 2].map(() => ctx.spawn(agent("explorer", (x) => x.withFrame(async () => { await n.clock.sleep(10); n.clock.behind += 500; live.push(...n.swarm.record().agents.flatMap((y) => [y.frameHeldMs, y.frameWaitMs])); }))))))));
  check("no wait and no hold is less than nothing when the clock is set back", [...live, ...nr.record.agents.flatMap((y) => [y.frameHeldMs, y.frameWaitMs]), ...n.events.map((e) => e.durationMs ?? 0)].every((ms) => ms >= 0) && live.length === 12, show([live, n.events.map((e) => e.durationMs)]));

  // onEvent changes the swarm before the copy that belongs to its event is given out.
  const copies: SwarmRecord[] = [];
  const o = setup({ onRecord: (x) => void copies.push(x), onEvent: (e, swarm) => { if (e.agentId === "a0.1" && e.kind === "spawned") swarm.cancel("at once", "a0.1"); if (e.kind === "ended" && e.agentId === "a0.1") later?.step("after it"); } });
  let later: AgentContext | undefined;
  await runRoot(o, coordinator(async (ctx) => { later = ctx; await ctx.join([ctx.spawn(agent("reader", async () => 1))!]); }));
  check("a copy for onRecord is of the change it belongs to, not of what came after", same(copies.map((x) => x.agents[0].spent.steps), [0, 0, 0, 1]), show(copies.map((x) => x.agents.map((y) => [y.status, y.spent.steps]))));

  // A creation that hangs. It counts for the next in the queue, and holds it until the provider gives up.
  let giveUp: (e: Error) => void = noopFn;
  const frames = new Frames((i, make) => (i === 0 ? new Promise<Frame>((_res, reject) => (giveUp = reject)) : make()));
  const f = setup({ limits: { ...SHORT, concurrency: 3 }, frames });
  f.clock.set(() => giveUp(new Error("too slow")), 300);
  const fr = await runRoot(f, coordinator(async (ctx) => (await ctx.join(handlesOf([1, 2].map(() => ctx.spawn(agent("explorer", (x) => x.withFrame(async () => { const at = f.clock.t - 1_000; await f.clock.sleep(600); return at; }))))))).map((x) => (x as { result: unknown }).result)));
  check("a creation that hangs holds the next in the queue no longer than its provider does", same([(fr.outcome as { result: unknown }).result, frames.asked], [[0, 300], [0, 1, 2]]), show([fr.outcome, frames.asked]));

  const p = setup({ limits: SHORT });
  const pr = await runRoot(p, coordinator(async (ctx) => { ctx.spawn(agent("reader", async (x) => { await aborted(x); await p.clock.sleep(20); })); await p.clock.sleep(40); return 1; }, { wallClockMs: 50 }));
  check("a child stopped because its parent returned keeps that reason when the parent's deadline passes", same(pr.record.agents.map((x) => [x.status, x.reason, x.endedAt]), [["stopped", "budget: time", 1_060], ["stopped", "parent ended", 1_060]]), show(pr.record.agents));
}

function handoff() {
  const limits: SwarmLimits = { ...DEFAULT_SWARM_LIMITS, concurrency: 3, maxAgents: 6 };
  const items = (...n: number[]) => n.map((estimateSteps, i) => ({ key: `i${i}`, estimateSteps }));
  const plan = (more: Partial<HandoffInput>) => planHandoff({ items: items(10, 20, 20), remaining: { steps: 1_000, modelCalls: 10, tokens: 1_000, wallClockMs: 77 }, depth: 0, role: "explorer", limits, agents: 1, ...more });
  const brief = (p: ReturnType<typeof plan>) => [p.keep.map((i) => i.key).join(), p.give.map((g) => g.items.map((i) => i.key).join()).join("|"), p.backlog.map((i) => i.key).join(), p.why];
  const is = (name: string, more: Partial<HandoffInput>, expected: string[]) => check(`handoff: ${name}`, same(brief(plan(more)), expected), show(brief(plan(more))));
  is("fewer than two items", { items: items(50), role: "reader" }, ["i0", "", "", "nothing to split"]);
  is("no items", { items: [] }, ["", "", "", "nothing to split"]);
  is("a role that does not spawn", { role: "verifier", depth: 3 }, ["i0,i1,i2", "", "", "this role does not spawn"]);
  is("the depth limit", { depth: 3, agents: 6 }, ["i0,i1,i2", "", "", "depth limit"]);
  is("one level above it", { depth: 2 }, ["i0", "i1|i2", "", "split"]);
  is("the agent limit", { agents: 6 }, ["i0,i1,i2", "", "", "agent limit"]);
  is("groups close at the minimum, the last small one joins the one before", { items: items(5, 10, 9, 1, 20, 19) }, ["i0", "i1,i2,i3|i4,i5", "", "split"]);
  is("nothing worth an agent", { items: items(50, 10, 9) }, ["i0,i1,i2", "", "", "nothing worth an agent of its own"]);
  is("another minimum", { items: items(50, 10, 9), minStepsPerAgent: 10 }, ["i0", "i1,i2", "", "split"]);
  is("the last agent slot", { items: items(1, 20, 20, 20), agents: 5 }, ["i0", "i1", "i2,i3", "split"]);
  is("no more groups than frames", { items: items(1, 20, 20, 20, 20), agents: 1 }, ["i0", "i1|i2|i3", "i4", "split"]);
  const at = (steps: number) => ({ items: items(3, 21, 20), remaining: { steps, modelCalls: 10, tokens: 1_000, wallClockMs: 77 } });
  is("the budget covers both groups and the agent's own exactly", at(5 + 32 + 30), ["i0", "i1|i2", "", "split"]);
  is("one step less leaves the second group", at(5 + 32 + 29), ["i0", "i1", "i2", "split"]);
  is("a smaller group may still fit after a larger one did not", at(5 + 30), ["i0", "i2", "i1", "split"]);
  is("no budget at all", at(5 + 29), ["i0", "", "i1,i2", "no budget for a split"]);
  const budget = plan(at(67)).give[0].budget;
  check("handoff: a group's budget is its steps and its share of the rest", same(budget, { steps: 32, modelCalls: 4, tokens: 477, wallClockMs: 77 }), show(budget));
  const second = plan(at(67)).give[1].budget;
  check("handoff: also of the second group, a share of what the agent had at the start", same(second, { steps: 30, modelCalls: 4, tokens: 447, wallClockMs: 77 }), show(second));
  for (const bad of [-1, 1.5, NaN, Infinity, "3" as unknown as number]) {
    let error: unknown;
    try { plan({ items: items(bad) }); } catch (e) { error = e; }
    check(`handoff: an estimate of ${bad} throws a RangeError`, error instanceof RangeError);
  }
  // Checked before anything is decided: also where the plan would not have needed the number.
  for (const bad of [-1, 0.5, NaN, Infinity, null as never, "3" as never]) {
    const rest = { steps: 1_000, modelCalls: 10, tokens: 1_000, wallClockMs: 77 };
    const places: Partial<HandoffInput>[] = [
      ...(["steps", "modelCalls", "tokens", "wallClockMs"] as const).map((d) => ({ remaining: { ...rest, [d]: bad } })),
      { depth: bad }, { agents: bad }, { minStepsPerAgent: bad },
    ];
    const errors = places.flatMap((place) => [place, { ...place, items: [] }]).map((place) => { try { plan(place); return "no error"; } catch (e) { return e; } });
    check(`handoff: ${bad} as any other number throws a RangeError that names it`, errors.every((e) => e instanceof RangeError && !/BigInt/.test(e.message)), show(errors.map(String)));
  }
  is("when nothing was given the budget is the reason, never the agent limit", { items: items(1, 30), limits: { ...limits, concurrency: 0 } }, ["i0", "", "i1", "no budget for a split"]);
  const input: HandoffInput = { items: items(5, 30, 30), remaining: { steps: 500, modelCalls: 5, tokens: 5, wallClockMs: 5 }, depth: 0, role: "planner", limits, agents: 1 };
  const before = JSON.stringify(input);
  const first = planHandoff(input);
  const text = JSON.stringify(first);
  first.keep[0].key = "changed";
  check("handoff: the same input gives the same plan and is not changed", JSON.stringify(planHandoff(input)) === text && JSON.stringify(input) === before);
}

// ── Seeded schedules ──

/** mulberry32: small, and the same everywhere. */
function seeded(seed: number) {
  let a = seed >>> 0;
  const next = () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), a | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const upTo = (n: number) => Math.floor(next() * n);
  return { upTo, chance: (p: number) => next() < p, pick: <T>(list: readonly T[]) => list[upTo(list.length)] };
}
const ROLES = ["coordinator", "explorer", "explorer", "explorer", "explorer", "verifier", "planner", "reader"] as const;

/** "jumps": the clock runs ahead of the timers at times. "ticks": it also moves between two readings.
 * "early": the timers of the swarm fire some milliseconds before their time. */
async function schedule(seed: number, clock: "timers" | "jumps" | "ticks" | "early" = "timers") {
  const jumps = clock === "jumps" || clock === "ticks";
  const ticks = clock === "ticks";
  const wrong: string[] = [];
  const must = (ok: boolean, what: string) => { if (!ok) wrong.push(what); };
  const shape = seeded(seed);
  const limits: SwarmLimits = {
    concurrency: shape.pick([1, 1, 2, 3]), maxAgents: 2 + shape.upTo(12), maxDepth: shape.pick([0, 1, 2, 3, 3, 3]), graceMs: shape.pick([0, 50, 200]),
    budget: { steps: shape.pick([10, 200, 600]), modelCalls: shape.upTo(20), tokens: shape.upTo(500), wallClockMs: 300 + shape.upTo(2_500) },
  };
  const listener = seeded(seed + 1_000_000);
  const maker = seeded(seed + 2_000_000);
  const frames = new Frames((_i, make) => {
    const delay = maker.upTo(4) * 10;
    const bad = maker.chance(0.15);
    if (!delay) { if (bad) throw new Error("no frame"); return make(); }
    return w.clock.sleep(delay).then(() => { if (bad) throw new Error("no frame"); return make(); });
  });
  const w = setup({
    limits, frames,
    onEvent: (e, swarm) => {
      if (listener.chance(0.01)) swarm.cancel("listener", listener.chance(0.3) ? undefined : e.agentId);
      if (listener.chance(0.05)) throw new Error("listener");
    },
  });
  const ticker = seeded(seed + 4_000_000);
  if (ticks) w.clock.tick = () => (ticker.chance(0.1) ? 1 + ticker.upTo(4) : 0);
  if (clock === "early") w.clock.takes = (ms) => Math.max(0, ms - 1 - (seed % 5));
  const phaseOf = (id: string) => (w.swarm as unknown as { agents: Map<string, { phase: string }> }).agents.get(id)?.phase;
  const inFrame = new Map<Frame, string>();
  const inLane = new Map<string, string>();
  const contexts: AgentContext[] = [];
  let calls = 0;
  let handles = 0;
  const wanted = new Map<string, string[]>();

  const work = (number: string) => async (ctx: AgentContext): Promise<unknown> => {
    // Its own numbers, by its id alone: what the others do must not change what it does.
    const r = seeded([...number].reduce((h, c) => Math.imul(h, 31) + c.charCodeAt(0), seed));
    contexts.push(ctx);
    const ignores = r.chance(0.3);
    const open: AgentHandle<unknown>[] = [];
    const deed = async (inside: boolean): Promise<void> => {
      const drawn = r.upTo(inside ? 8 : 11);
      const act = inside && drawn === 7 ? 9 : drawn;
      if (act <= 1) { const before = ctx.remaining().steps; const ok = ctx.step("do"); const after = ctx.remaining().steps; must(ticks || after === before - (ok ? 1 : 0), "a step costs one"); must(ticks || !ok || before > 0, "a step beyond the budget"); }
      if (act === 2) { const before = ctx.remaining(); const n = r.pick([1, 5, 40, 600, -1, 0.5, NaN]); const ok = ctx.charge({ tokens: n, modelCalls: r.upTo(3) }); must(!ok || (n >= 0 && Number.isInteger(n) && (ticks || n <= before.tokens) && ROLE_PROFILES[ctx.role].models), "a charge that must not succeed"); }
      if (jumps && r.chance(0.1)) w.clock.t += r.upTo(300); // the timers do not know yet
      if (act === 3) await w.clock.sleep(r.upTo(12) * 10);
      if (act === 4 || act === 5) {
        calls += 1;
        const name = `${number}.${calls}`;
        const budget = { steps: r.pick([0, 5, 20, 40, 60, 90, 300, -1]), ...(r.chance(0.3) && { tokens: r.upTo(100) }), ...(r.chance(0.5) && { wallClockMs: r.upTo(800) }) };
        const role = r.pick(ROLES);
        const can = ctx.canSpawn(budget);
        const handle = ctx.spawn({ role, goal: name, budget, task: work(`${number}/${open.length}`) });
        must(ticks || can.ok === (handle !== null), "canSpawn and spawn disagree");
        if (handle) { handles += 1; open.push(handle); wanted.set(ctx.id, [...(wanted.get(ctx.id) ?? []), name]); }
      }
      if (act === 6) ctx.observe(`k${r.upTo(4)}`, `v${r.upTo(3)}`);
      // Mostly as the rules want it: a task that fails at its first misuse tests little else.
      const mayHaveFrame = ROLE_PROFILES[ctx.role].frame || r.chance(0.05);
      if ((act === 7 || act === 8) && mayHaveFrame) {
        const use = ctx.withFrame(async (given) => {
          const frame = given as Frame;
          must(!frame.disposed, "a frame was given out after it was disposed of");
          must(!inFrame.has(frame), `a frame with two agents: ${inFrame.get(frame)} and ${ctx.id}`);
          inFrame.set(frame, ctx.id);
          if (r.chance(0.08)) await never();
          try { for (let i = r.upTo(3); i >= 0; i--) await deed(true); } finally { inFrame.delete(frame); }
        });
        if (r.chance(0.95)) await use.catch((e: unknown) => { if (!ignores) throw e; });
      }
      if (act === 9) {
        const lane = r.pick(["x", "y"]);
        const use = ctx.exclusive(lane, async () => {
          const other = inLane.get(lane);
          must(!other || !["open", "stopping"].includes(phaseOf(other) ?? ""), `a lane with two agents: ${other} and ${ctx.id}`);
          inLane.set(lane, ctx.id);
          if (r.chance(0.05)) await never();
          await w.clock.sleep(r.upTo(5) * 10);
          if (inLane.get(lane) === ctx.id) inLane.delete(lane);
        });
        await use.catch((e: unknown) => { if (!ignores) throw e; });
      }
      if (act === 10 && open.length) {
        const order = r.chance(0.5) ? [...open].reverse() : [...open];
        const answers = await ctx.join(order);
        must(same(answers.map((a) => a.id), order.map((h) => h.id)), "join answered in another order");
      }
      w.audit();
    };
    for (let i = r.upTo(20); i > 0; i--) {
      if (ctx.signal.aborted && !ignores) break;
      await deed(false);
    }
    if (r.chance(0.08)) return never();
    if (r.chance(0.1)) throw new Error("fell");
    if (open.length && r.chance(0.7)) await ctx.join(open);
    return number;
  };

  const outside = seeded(seed + 3_000_000);
  if (outside.chance(0.3)) w.clock.set(() => w.swarm.cancel("outside", outside.pick([undefined, "a0.1", "a0.2", "a0.1.1"])), outside.upTo(40) * 10);
  const unsoundBefore = unsound.length;
  const r = await runRoot(w, { role: shape.pick(["coordinator", "explorer", "explorer", "planner"]), goal: "root", task: work("r") });
  const final = JSON.stringify(r.record);
  const deadline = r.agent("a0").deadlineAt;
  must(frames.allGone, "a frame was not disposed of when the run resolved");
  must(w.clock.swarmTimers.size === 0, "a timer was left");

  // After the end: late tasks, and contexts used by whoever kept them.
  const events = w.events.length;
  for (const ctx of contexts) must(!ctx.step("late") && !ctx.charge({ tokens: 1 }) && ctx.observe("late", "x") === "refused" && !ctx.canSpawn().ok, "an ended agent did something");
  await w.clock.advance(5_000);
  const lateEvents = w.events.slice(events);
  must(lateEvents.every((e) => e.kind === "refused"), `something happened after the end: ${show(lateEvents)}`);
  must(same(w.swarm.record().agents, JSON.parse(final).agents), "the record of an ended run changed");

  // 1. Budgets.
  must(unsound.length === unsoundBefore, `the ledger: ${unsound.slice(unsoundBefore)[0]}`);
  const { agents } = r.record;
  const byId = new Map(agents.map((a) => [a.id, a]));
  for (const d of ["steps", "modelCalls", "tokens"] as const) {
    must(agents.reduce((sum, a) => sum + a.spent[d], 0) <= agents[0].budget[d], `more ${d} spent than the root had`);
    for (const a of agents) {
      const gone = a.children.reduce((sum, id) => sum + byId.get(id)!.budget[d] - byId.get(id)!.returned![d], a.spent[d]);
      must(a.id === "a0" ? gone <= a.budget[d] : a.returned![d] === a.budget[d] - gone, `${a.id} did not give back its ${d}`);
    }
    const stepped = new Map<string, number>();
    for (const e of kinds(w.events, "step")) stepped.set(e.agentId, (stepped.get(e.agentId) ?? 0) + 1);
    must(agents.every((a) => a.spent.steps === (stepped.get(a.id) ?? 0)), "steps spent and steps reported differ");
  }
  // 2. Limits.
  must(agents.length <= limits.maxAgents && agents.every((a) => a.depth <= limits.maxDepth), "too many agents or too deep");
  const holding = new Set<string>();
  for (const e of w.events) {
    if (e.kind === "frame") { must(!holding.has(e.agentId), "two frames for one agent"); holding.add(e.agentId); }
    if (e.kind === "frame_released") must(holding.delete(e.agentId), "a frame released that was not held");
    must(holding.size <= limits.concurrency, "more frames in use than allowed");
  }
  must(holding.size === 0 && frames.mostAlive <= limits.concurrency, "frames left in use, or too many alive");
  // 3. Nothing is lost.
  // The live record: something a task left running may ask once more after the run has ended.
  must(calls === handles + w.swarm.record().refusals.length && agents.length === handles + 1, "a spawn without a trace");
  const ends = kinds(w.events, "ended").map((e) => e.agentId);
  must(ends.length === agents.length && new Set(ends).size === ends.length && agents.every((a) => a.status !== "running" && a.endedAt !== undefined), "an agent did not end exactly once");
  must(agents.every((a) => a.parentId === null || ends.indexOf(a.id) < ends.indexOf(a.parentId)), "a parent ended before its child");
  // 4. No standing still.
  const waits = kinds(w.events, "frame_wait");
  const grants = kinds(w.events, "frame");
  const turns = waits.map((e) => grants.find((g) => g.agentId === e.agentId && g.seq > e.seq && !waits.some((x) => x.agentId === e.agentId && x.seq > e.seq && x.seq < g.seq) && !kinds(w.events, "ended").some((x) => x.agentId === e.agentId && x.seq < g.seq))).filter((g) => g !== undefined);
  const spoiled = frames.asked.length !== frames.made.length; // an asker whose frame was not made may ask again without waiting
  must(spoiled || turns.every((g, i) => i === 0 || g.seq > turns[i - 1].seq), "the queue was not served in order");
  // Every wait and every use that begins has its end, and a lane never has two.
  for (const what of ["frame", "lane"] as const) {
    const now = new Map<string, string>();
    const taken = new Map<string, string>();
    for (const e of w.events) {
      const key = `${e.agentId} ${e.label ?? ""}`;
      if (e.kind === `${what}_wait`) { must(!now.has(key), `${what}: two waits at once`); now.set(key, "waits"); }
      if (e.kind === `${what}_failed`) must(now.get(key) === "waits" && now.delete(key), `${what}: a wait failed that had not begun`);
      if (e.kind === what) { must(now.get(key) !== "inside", `${what}: inside twice`); now.set(key, "inside"); }
      if (e.kind === `${what}_released`) must(now.get(key) === "inside" && now.delete(key), `${what}: released by nobody inside`);
      if (e.kind === "lane") { must(!taken.has(e.label!), "a lane with two agents in the events"); taken.set(e.label!, e.agentId); }
      if (e.kind === "lane_released") taken.delete(e.label!);
      if (e.kind === "ended") must(![...now.keys()].some((k) => k.startsWith(`${e.agentId} `)), `${what}: ${e.agentId} ended with a wait or a use open`);
    }
  }
  // 5. In time. By the clock alone nobody can be held to it while neither a timer fires nor a task acts.
  if (!jumps) {
    must(r.at <= deadline + limits.graceMs && r.record.endedAt === r.at, `ended at ${r.at}, deadline ${deadline}`);
    must(agents.every((a) => a.endedAt! <= a.deadlineAt + graceOf(a.depth, limits) && a.deadlineAt <= deadline), "an agent outlived its deadline and grace");
  }
  must(agents.every((a) => a.status === "stopped" || a.endedAt! < a.deadlineAt), "done or failed after its deadline");
  must(agents.every((a) => a.reason !== "budget: time" || a.endedAt! >= a.deadlineAt), "stopped for time that was not over");
  // 6. Order and ids.
  for (const a of agents) must(a.children.every((id, i) => id === `${a.id}.${i + 1}`) && same(a.children.map((id) => byId.get(id)!.goal), wanted.get(a.id) ?? []), "ids do not follow the spawns");
  must(w.events.every((e, i) => e.seq === i + 1 && (i === 0 || e.t >= w.events[i - 1].t)), "events out of order");
  // 7. Observations.
  const board = new Map(w.swarm.observations().map((o) => [o.key, o]));
  const pairs = r.record.conflicts.map((c) => `${c.key}=${c.second.value}`);
  must(new Set(pairs).size === pairs.length && r.record.conflicts.every((c) => board.get(c.key)!.value === c.first.value && board.get(c.key)!.agents[0] === c.first.agentId && c.second.value !== c.first.value), "a conflict without its sources");
  // 8. Copies.
  const copy = w.swarm.record();
  const kept = JSON.stringify(copy);
  copy.agents.forEach((a) => { a.status = "running"; a.children.length = 0; a.spent.steps = -1; });
  w.swarm.observations().forEach((o) => o.agents.push("x"));
  must(JSON.stringify(w.swarm.record()) === kept && w.swarm.observations().every((o) => !o.agents.includes("x")), "a copy reached into the swarm");
  return { wrong, trace: JSON.stringify([r.outcome, r.record, w.events]), record: r.record, events: w.events };
}

async function schedules() {
  const count = 400;
  const bad: string[] = [];
  const tally: Record<string, number> = {};
  const note = (what: string) => (tally[what] = (tally[what] ?? 0) + 1);
  let differ = 0;
  for (let seed = 1; seed <= count; seed++) {
    const s = await schedule(seed);
    bad.push(...s.wrong.map((x) => `seed ${seed}: ${x}`));
    if (seed % 10 === 0 && (await schedule(seed)).trace !== s.trace) differ += 1;
    const mode = seed % 2 === 0 ? "jumps" : "ticks";
    const jumped = await schedule(seed, mode);
    bad.push(...jumped.wrong.map((x) => `seed ${seed}, a clock that ${mode}: ${x}`));
    bad.push(...(await schedule(seed, "early")).wrong.map((x) => `seed ${seed}, timers that are early: ${x}`));
    for (const e of [...s.events, ...jumped.events]) if (/^lane/.test(e.kind)) note(e.kind);
    for (const a of s.record.agents) { note(a.status); if (a.reason) note(a.reason); if (a.parentId) note(`depth ${a.depth}`); }
    for (const x of s.record.refusals) note(`refused ${x.reason}`);
    for (const e of s.events) if (e.data?.revoked || /^frame_wait$|^frame_failed$|^conflict$/.test(e.kind)) note(e.data?.revoked ? "revoked" : e.kind);
  }
  check(`${count} generated schedules keep the eight properties`, bad.length === 0, `${bad.length} broken: ${bad.slice(0, 5).join("; ")}`);
  check("the same schedule gives the same outcome, record and events", differ === 0);
  // A generator that stopped producing the hard cases would pass without testing anything.
  const needed = ["done", "failed: fell", "no end in time", "budget: time", "parent ended", "outside", "listener", "depth 3", "refused role", "refused depth", "refused agents", "refused budget", "refused cancelled", "revoked", "frame_wait", "frame_failed", "lane_wait", "lane", "lane_released", "lane_failed", "conflict"];
  check("the schedules reach every kind of end, refusal and wait", needed.every((n) => (tally[n] ?? 0) >= 5), show(tally));
}

(async () => {
  const stray: unknown[] = [];
  process.on("unhandledRejection", (e) => stray.push(e));
  await limitsAndVocabulary();
  await endings();
  await budgets();
  await spawning();
  await joining();
  await cancelling();
  await framesInTurn();
  await misuse();
  await lanes();
  await observing();
  await reporting();
  await grafts();
  await theClockDecides();
  await parentsOutlast();
  await oneOrder();
  await waitsAreSeen();
  await bounded();
  await framesOnce();
  await guests();
  await everyLook();
  await noExtraTime();
  await oneChange();
  await ownersLook();
  await failuresStay();
  await settledIsEnded();
  await takenLiterally();
  await timersOnlyWake();
  await onlyItsWords();
  await askedAgain();
  await notHeldBefore();
  handoff();
  await schedules();
  await settle();
  check("no rejection was left without a handler", stray.length === 0, String(stray[0]));
  check("the ledger was sound after every event of every run", unsound.length === 0, unsound.slice(0, 3).join("; "));
  console.log(failed ? `\n${failed} check(s) failed` : "\nAll checks passed");
  process.exit(failed ? 1 : 0);
})().catch((e) => {
  console.log(`FAIL the spec itself: ${e instanceof Error ? e.stack : String(e)}`);
  process.exit(1);
});
