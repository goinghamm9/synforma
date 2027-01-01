/**
 * The examination of the swarm runtime's core, written from the brief alone before any implementation was seen. The
 * cases called differ-… were added when three implementations were compared, one for each point where they behaved
 * differently. Run from synforma/:
 *   npx --yes tsx@4 verify/swarm-exam.spec.ts            # every case
 *   npx --yes tsx@4 verify/swarm-exam.spec.ts frames-    # cases whose id contains a word
 *   npx --yes tsx@4 verify/swarm-exam.spec.ts --list     # ids, sentences and assumptions, nothing run
 * Every case names the sentence of the brief it tests. A case that fails prints its id, what was expected and what
 * came. Cases run in a child process: a case that waits forever fails after a few real seconds, and one that blocks
 * the process is stopped from outside and counted as failed, so every other case still gets a result.
 * Swarms run on a clock the test advances; only the cases about the defaults use the real one, for a few milliseconds.
 */
import { fork } from "node:child_process";
import { isDeepStrictEqual } from "node:util";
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
  type AgentEventKind,
  type AgentHandle,
  type AgentOutcome,
  type AgentRecord,
  type AgentRole,
  type AgentSpec,
  type FrameProvider,
  type HandoffInput,
  type RefusalReason,
  type SwarmLimits,
  type SwarmRecord,
  type Timers,
} from "../lib/synforma/swarm/index";

// ── Cases and checks ──

interface Case { id: string; says: string; assumes?: string; slow?: boolean; run: () => Promise<void> | void }
const cases: Case[] = [];
/** `says` is the sentence of the brief; `assumes` is set where the case reads more into it than its words. */
function add(id: string, says: string, run: Case["run"], assumes?: string) {
  cases.push({ id, says, run, assumes });
}

/** Short enough that a swarm that hangs in every case is still through within the unit runner's ten minutes. */
const CASE_MS = 2_000;
const SLOW_CASE_MS = 120_000;
const WATCHDOG_MS = 20_000;

class Mismatch extends Error {}
/** Objects as plain data: no undefined members, no prototypes. NaN and functions keep a visible form. */
function plain(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(plain);
  if (v && typeof v === "object") return Object.fromEntries(Object.entries(v).filter(([, x]) => x !== undefined).map(([k, x]) => [k, plain(x)]));
  return typeof v === "function" ? "[function]" : v;
}
function show(v: unknown): string {
  let s: string;
  try {
    s = v instanceof Error ? `${v.name}: ${v.message}` : typeof v === "string" ? JSON.stringify(v) : typeof v === "number" || v === undefined ? String(v) : JSON.stringify(plain(v)) ?? String(v);
  } catch {
    s = Object.prototype.toString.call(v);
  }
  return s.length > 600 ? `${s.slice(0, 600)}… (${s.length} characters)` : s;
}
function eq(came: unknown, expected: unknown, what: string) {
  if (!isDeepStrictEqual(plain(came), plain(expected))) throw new Mismatch(`${what}: expected ${show(expected)}, came ${show(came)}`);
}
function ok(cond: boolean, expected: string, came: unknown) {
  if (!cond) throw new Mismatch(`expected ${expected}, came ${show(came)}`);
}
function throwsRange(fn: () => unknown, what: string) {
  let came: unknown = "no error";
  try { fn(); } catch (e) { came = e; }
  ok(came instanceof RangeError, `a RangeError for ${what}`, came);
}
/** Runs something and gives back its error, or null. */
async function errorOf(fn: () => unknown): Promise<unknown> {
  try { await fn(); return null; } catch (e) { return e ?? "an empty error"; }
}

// ── A clock the test advances, and the timers on it ──

const T0 = 1_000;
const turn = () => new Promise<void>((r) => setImmediate(r));
class Clock {
  t = T0;
  private last = 0;
  private due = new Map<number, { at: number; fn: () => void }>();
  /** Called whenever everything that could run at this moment has run. */
  quiet: () => void = () => {};
  now = () => this.t;
  timers: Timers = {
    set: (fn, ms) => { this.last += 1; this.due.set(this.last, { at: this.t + (ms > 0 ? ms : 0), fn }); return this.last; },
    clear: (h) => { this.due.delete(h as number); },
  };
  sleep = (ms: number) => new Promise<void>((r) => { this.timers.set(r, ms); });
  async settle() { await turn(); await turn(); this.quiet(); }
  /** Fires what falls due, one timer at a time in order of time, and lets promises run in between. */
  async advance(ms: number) {
    const end = this.t + ms;
    await this.settle();
    for (let fired = 0; ; fired += 1) {
      if (fired > 50_000) throw new Mismatch("expected timers that come to an end, came more than 50000 of them");
      let next: number | null = null;
      for (const [k, d] of this.due) if (d.at <= end && (next === null || d.at < this.due.get(next)!.at)) next = k;
      if (next === null) break;
      const d = this.due.get(next)!;
      this.due.delete(next);
      this.t = Math.max(this.t, d.at);
      d.fn();
      await this.settle();
    }
    this.t = end;
    await this.settle();
  }
}

// ── Fake frames that count ──

interface Frame { n: number; disposed: number; holder: string | null }
class Frames implements FrameProvider<Frame> {
  made: Frame[] = [];
  calls: number[] = [];
  faults: string[] = [];
  mostInUse = 0;
  /** What the nth call of create does instead of making a frame at once. */
  instead: (call: number) => Promise<void> | void = () => {};
  onDispose: (f: Frame) => Promise<void> | void = () => {};
  create(index: number): Promise<Frame> | Frame {
    const call = this.calls.push(index) - 1;
    const make = () => { const f = { n: this.made.length, disposed: 0, holder: null }; this.made.push(f); return f; };
    const first = this.instead(call);
    return first ? first.then(make) : make();
  }
  dispose(f: Frame) { f.disposed += 1; f.holder = null; return this.onDispose(f); }
  alive() { return this.made.filter((f) => !f.disposed); }
  /** An agent's use of a frame, watched. */
  async use<T>(ctx: AgentContext, body: (f: Frame) => Promise<T>): Promise<T> {
    return ctx.withFrame(async (given) => {
      const f = given as Frame;
      if (f.holder) this.faults.push(`frame ${f.n} given to ${ctx.id} while ${f.holder} has it`);
      if (f.disposed) this.faults.push(`frame ${f.n} given to ${ctx.id} after it was disposed of`);
      f.holder = ctx.id;
      this.mostInUse = Math.max(this.mostInUse, this.made.filter((x) => x.holder).length);
      try { return await body(f); } finally { if (f.holder === ctx.id) f.holder = null; }
    });
  }
}

// ── A swarm on that clock ──

type Limits = Partial<Omit<SwarmLimits, "budget">> & { budget?: Partial<AgentBudget> };
const BASE = { concurrency: 2, maxAgents: 12, maxDepth: 3, graceMs: 50, budget: { steps: 100, modelCalls: 10, tokens: 1_000, wallClockMs: 1_000 } };
interface RigOptions { limits?: Limits; frames?: Frames | null; onEvent?: (e: AgentEvent, s: Swarm<Frame>) => void; onRecord?: (r: SwarmRecord, s: Swarm<Frame>) => void }
class Rig {
  clock = new Clock();
  frames = new Frames();
  events: AgentEvent[] = [];
  records: SwarmRecord[] = [];
  limits: SwarmLimits;
  swarm: Swarm<Frame>;
  constructor(o: RigOptions = {}) {
    this.limits = { ...BASE, ...o.limits, budget: { ...BASE.budget, ...o.limits?.budget } };
    if (o.frames) this.frames = o.frames;
    this.swarm = new Swarm<Frame>({
      id: "s1",
      limits: this.limits,
      ...(o.frames === null ? {} : { frames: this.frames }),
      now: this.clock.now,
      timers: this.clock.timers,
      onEvent: (e) => { this.events.push(e); o.onEvent?.(e, this.swarm); },
      onRecord: (r) => { this.records.push(r); o.onRecord?.(r, this.swarm); },
    });
  }
  /** The latest moment the brief allows `run` to resolve. */
  get latest() { return T0 + this.limits.budget.wallClockMs + this.limits.graceMs; }
  kinds(kind: AgentEventKind, agentId?: string) { return this.events.filter((e) => e.kind === kind && (agentId === undefined || e.agentId === agentId)); }
  agent(id: string): AgentRecord {
    const a = this.swarm.record().agents.find((x) => x.id === id);
    if (!a) throw new Mismatch(`expected an agent ${id} in the record, came ${show(this.swarm.record().agents.map((x) => x.id))}`);
    return a;
  }
}
type Root<R> = Omit<AgentSpec<R>, "budget"> & { budget?: Partial<AgentBudget> };
interface Played<R> { outcome: AgentOutcome<R>; record: SwarmRecord; at: number }
/** Starts the run without advancing the clock. */
function start<R>(r: Rig, role: AgentRole, task: (ctx: AgentContext) => Promise<R>, more: Partial<Root<R>> = {}) {
  const box: { ended: Played<R> | null; error: unknown } = { ended: null, error: null };
  r.swarm.run<R>({ role, goal: "the root", task, ...more }).then((v) => { box.ended = { ...v, at: r.clock.t }; }, (e) => { box.error = e; });
  return {
    box,
    /** Advances to the latest moment allowed and expects the run to have resolved by then. */
    async finish(): Promise<Played<R>> {
      await r.clock.advance(Math.max(0, r.latest - r.clock.t));
      if (box.error) throw new Mismatch(`expected run to resolve, came a rejection: ${show(box.error)}`);
      if (!box.ended) throw new Mismatch(`expected run to resolve by the root's deadline plus graceMs (${r.latest}), came nothing; agents: ${show(r.swarm.record().agents.map((a) => `${a.id} ${a.status}`))}`);
      return box.ended;
    },
  };
}
const play = <R>(r: Rig, role: AgentRole, task: (ctx: AgentContext) => Promise<R>, more: Partial<Root<R>> = {}) => start(r, role, task, more).finish();
/** Plays a root whose task is the test's own, and expects it to get through. */
async function through<R>(r: Rig, role: AgentRole, task: (ctx: AgentContext) => Promise<R>, more: Partial<Root<R>> = {}): Promise<Played<R> & { value: R }> {
  const p = await play(r, role, task, more);
  if (p.outcome.status !== "done") throw new Mismatch(`expected the root to be done, came ${show(p.outcome)}`);
  return { ...p, value: p.outcome.result };
}
function child<R>(ctx: AgentContext, role: AgentRole, task: (ctx: AgentContext) => Promise<R>, budget: AgentSpec["budget"] = { steps: 10 }, goal = "a child"): AgentHandle<R> {
  const h = ctx.spawn<R>({ role, goal, budget, task });
  if (!h) throw new Mismatch(`expected a handle for "${goal}", came a refusal`);
  return h;
}
const never = () => new Promise<never>(() => {});
const aborted = (ctx: AgentContext) => new Promise<void>((r) => { if (ctx.signal.aborted) r(); else ctx.signal.addEventListener("abort", () => r()); });
const idle = async () => {};
/** A value the types forbid. */
const wrong = (v: unknown) => v as never;
const MEGA = "x".repeat(1_000_000);
const carved = (b: { steps: number; modelCalls: number; tokens: number }) => ({ steps: b.steps, modelCalls: b.modelCalls, tokens: b.tokens });
const byId = (rec: SwarmRecord, id: string): AgentRecord => {
  const a = rec.agents.find((x) => x.id === id);
  if (!a) throw new Mismatch(`expected an agent ${id} in the record, came ${show(rec.agents.map((x) => x.id))}`);
  return a;
};

// ── Limits ──

const S_LIMIT = "A value that is not a whole number, a negative value, and a concurrency, maxAgents or wallClockMs below 1 throw a RangeError in the constructor.";
const FIELDS: [string, (v: number) => Limits][] = [
  ["concurrency", (v) => ({ concurrency: v })], ["maxAgents", (v) => ({ maxAgents: v })], ["maxDepth", (v) => ({ maxDepth: v })], ["graceMs", (v) => ({ graceMs: v })],
  ["steps", (v) => ({ budget: { steps: v } })], ["modelCalls", (v) => ({ budget: { modelCalls: v } })], ["tokens", (v) => ({ budget: { tokens: v } })], ["wallClockMs", (v) => ({ budget: { wallClockMs: v } })],
];
/** The limits a swarm says it has, once it has run. */
const limitsOf = async (o: ConstructorParameters<typeof Swarm>[0]) => (await new Swarm(o).run({ role: "reader", goal: "g", task: idle })).record.limits;
add("limits-default", "DEFAULT_SWARM_LIMITS: concurrency 4, maxAgents 12, maxDepth 3, budget 800/24/60000/120000, graceMs 2000.", () => {
  eq(DEFAULT_SWARM_LIMITS, { concurrency: 4, maxAgents: 12, maxDepth: 3, budget: { steps: 800, modelCalls: 24, tokens: 60_000, wallClockMs: 120_000 }, graceMs: 2_000 }, "the defaults");
});
add("limits-default-used", "options.limits overrides single values: with none given the defaults hold.", async () => {
  eq(await limitsOf({ id: "x" }), DEFAULT_SWARM_LIMITS, "the record's limits");
});
add("limits-override-one", "options.limits overrides single values.", async () => {
  eq(await limitsOf({ id: "x", limits: { concurrency: 2, maxDepth: 0 } }), { ...DEFAULT_SWARM_LIMITS, concurrency: 2, maxDepth: 0 }, "the record's limits");
});
add("limits-override-budget", "… budget value by value.", async () => {
  eq(await limitsOf({ id: "x", limits: { budget: { tokens: 7 } } }), { ...DEFAULT_SWARM_LIMITS, budget: { ...DEFAULT_SWARM_LIMITS.budget, tokens: 7 } }, "the record's limits");
});
for (const [name, bad] of [["fraction", 1.5], ["negative", -1], ["nan", NaN], ["infinity", Infinity], ["text", "4"]] as [string, unknown][]) {
  add(`limits-${name}`, S_LIMIT, () => { for (const [field, make] of FIELDS) throwsRange(() => new Swarm({ id: "x", limits: make(wrong(bad)) }), `${field} = ${show(bad)}`); });
}
add("limits-below-one", S_LIMIT, () => { for (const [field, make] of FIELDS) if (["concurrency", "maxAgents", "wallClockMs"].includes(field)) throwsRange(() => new Swarm({ id: "x", limits: make(0) }), `${field} = 0`); });
add("limits-zero-allowed", "Only concurrency, maxAgents and wallClockMs may not be 0.", () => {
  for (const [field, make] of FIELDS) if (!["concurrency", "maxAgents", "wallClockMs"].includes(field)) eq(new Swarm({ id: "x", limits: make(0) }) instanceof Swarm, true, `a swarm with ${field} = 0`);
});
add("limits-fixed-at-start", "Every limit is a number given at the start. Nothing grows them later.", async () => {
  const given = { ...BASE, maxAgents: 2, budget: { ...BASE.budget, steps: 30 } };
  const clock = new Clock();
  const swarm = new Swarm({ id: "x", limits: given, now: clock.now, timers: clock.timers });
  given.maxAgents = 50; given.budget.steps = 5_000;
  let handles = -1; let steps = -1;
  const run = swarm.run({ role: "coordinator", goal: "g", task: async (ctx) => { swarm.record().limits.maxAgents = 50; steps = ctx.remaining().steps; handles = [1, 2, 3].filter(() => ctx.spawn({ role: "reader", goal: "r", budget: { steps: 1 }, task: idle })).length; } });
  await clock.advance(1_100);
  eq((await run).record.limits, { ...BASE, maxAgents: 2, budget: { ...BASE.budget, steps: 30 } }, "the record's limits");
  eq([steps, handles], [30, 1], "the root's steps and the agents it could spawn");
}, "Reads 'Nothing grows them later' as covering a caller who changes the object it passed in.");
add("roles-profiles", "ROLE_PROFILES: what a role may do. Fixed.", () => {
  const p = (frame: boolean, models: boolean, spawn: boolean) => ({ frame, models, spawn });
  eq(ROLE_PROFILES, { coordinator: p(false, false, true), explorer: p(true, true, true), verifier: p(true, true, false), planner: p(false, true, true), reader: p(false, true, false) }, "the profiles");
});

// ── The root and run ──

add("root-record", "The root is a0 and has depth 0; AgentRecord lists its fields.", async () => {
  const r = new Rig();
  const p = await through(r, "planner", async (ctx) => { await r.clock.sleep(7); return [ctx.id, ctx.role, ctx.depth, ctx.signal.aborted]; }, { goal: "the whole", area: "/app" });
  eq(p.value, ["a0", "planner", 0, false], "what the context says");
  const a = byId(p.record, "a0");
  eq({ id: a.id, swarmId: a.swarmId, parentId: a.parentId, role: a.role, goal: a.goal, area: a.area, depth: a.depth, status: a.status, budget: a.budget, startedAt: a.startedAt, endedAt: a.endedAt, deadlineAt: a.deadlineAt, children: a.children, waited: a.frameWaitMs, held: a.frameHeldMs },
    { id: "a0", swarmId: "s1", parentId: null, role: "planner", goal: "the whole", area: "/app", depth: 0, status: "done", budget: BASE.budget, startedAt: T0, endedAt: T0 + 7, deadlineAt: T0 + 1_000, children: [], waited: 0, held: 0 }, "the root's record");
});
add("root-any-role", "The root may have any role.", async () => {
  for (const role of Object.keys(ROLE_PROFILES) as AgentRole[]) eq((await through(new Rig(), role, async (ctx) => ctx.role)).value, role, "the root's role");
});
add("root-outcome", "run resolves with { outcome, record }; done carries the result.", async () => {
  const p = await play(new Rig(), "reader", async () => ({ n: 3 }));
  eq(p.outcome, { id: "a0", status: "done", result: { n: 3 } }, "the outcome");
});
add("root-budget-default", "The root's budget is the limits' budget.", async () => {
  eq((await through(new Rig(), "reader", async (ctx) => ctx.remaining())).value, BASE.budget, "what the root has");
});
add("root-budget-lowered", "The root's budget is the limits' budget, lowered by what run is given.", async () => {
  const p = await through(new Rig(), "reader", async (ctx) => ctx.remaining(), { budget: { steps: 10, wallClockMs: 200 } });
  eq(p.value, { ...BASE.budget, steps: 10, wallClockMs: 200 }, "what the root has");
  eq(byId(p.record, "a0").deadlineAt, T0 + 200, "the root's deadline");
}, "A value run is not given stays the limits' value; no default share is taken for the root, which has no parent.");
add("root-budget-not-raised", "… lowered by what run is given: a larger value does not raise it.", async () => {
  eq((await through(new Rig(), "reader", async (ctx) => ctx.remaining(), { budget: { steps: 5_000, modelCalls: 11, tokens: 1_001, wallClockMs: 9_999 } })).value, BASE.budget, "what the root has");
});
add("run-twice", "run: once. A second call rejects with a RangeError.", async () => {
  const r = new Rig();
  const s = start(r, "reader", async () => { await r.clock.sleep(10); return 1; });
  let second = 0;
  const e = await errorOf(() => r.swarm.run({ role: "reader", goal: "again", task: async () => { second += 1; } }));
  ok(e instanceof RangeError, "a RangeError from the second run", e);
  eq((await s.finish()).outcome, { id: "a0", status: "done", result: 1 }, "the first run's outcome");
  eq([second, r.swarm.record().agents.length], [0, 1], "runs of the second task, and agents");
});
add("run-twice-after-end", "run: once. A second call rejects with a RangeError, also after the first has ended.", async () => {
  const r = new Rig();
  await play(r, "reader", idle);
  let thrown: unknown = null; let p: Promise<unknown> | null = null;
  try { p = r.swarm.run({ role: "reader", goal: "again", task: idle }); } catch (e) { thrown = e; }
  ok(thrown === null, "a rejection and not a throw", thrown);
  const e = await errorOf(() => p);
  ok(e instanceof RangeError, "a RangeError", e);
});
add("record-run", "SwarmRecord: id, limits, startedAt, endedAt, agents, conflicts, refusals; cancelled only when the whole run was cancelled.", async () => {
  const r = new Rig();
  const p = await play(r, "reader", () => r.clock.sleep(12));
  eq({ ...p.record, agents: p.record.agents.length }, { id: "s1", limits: BASE, startedAt: T0, endedAt: T0 + 12, agents: 1, conflicts: [], conflictsNotListed: 0, refusals: [], refusalsNotListed: 0 }, "the record");
  eq(p.at, T0 + 12, "when run resolved");
});
add("default-clock", "now: default Date.now; timers: default setTimeout and clearTimeout.", async () => {
  const before = Date.now();
  const s = new Swarm({ id: "x", limits: { budget: { wallClockMs: 40 }, graceMs: 40 } });
  const p = await s.run({ role: "coordinator", goal: "g", task: async (ctx) => { const h = child(ctx, "reader", never); return (await ctx.join([h]))[0].status; } });
  ok(p.record.startedAt >= before && p.record.startedAt <= Date.now(), "a start in real time", p.record.startedAt);
  eq([p.outcome.status, p.record.agents.map((a) => a.status)], ["stopped", ["stopped", "stopped"]], "what the real deadline did");
});
add("default-clock-long", "When an agent's deadline passes, its signal is aborted: not before, however long the time given is.", async () => {
  const s = new Swarm({ id: "x", limits: { budget: { wallClockMs: 3_000_000_000 } } });
  const p = await s.run({ role: "reader", goal: "g", task: async (ctx) => { await new Promise((r) => setTimeout(r, 40)); return ctx.signal.aborted; } });
  eq(p.outcome, { id: "a0", status: "done", result: false }, "the outcome of 40 ms under a deadline 35 days away");
}, "A timer cannot hold more than 2^31-1 ms and fires at once when given more; any whole wallClockMs is a valid limit.");

// ── Spawning, ids, join ──

add("ids-order", "A parent's children are <parent id>.1, .2, … in the order of its spawn calls.", async () => {
  const p = await through(new Rig(), "coordinator", async (ctx) => [1, 2, 3].map(() => child(ctx, "reader", idle).id));
  eq(p.value, ["a0.1", "a0.2", "a0.3"], "the handles' ids");
  eq(byId(p.record, "a0").children, ["a0.1", "a0.2", "a0.3"], "the record's children");
});
add("ids-nested", "A parent's children are <parent id>.1, .2, ….", async () => {
  const p = await through(new Rig(), "coordinator", async (ctx) => {
    const ids: string[] = [];
    const mid = child(ctx, "explorer", async (c) => { const g = child(c, "explorer", async (d) => { ids.push(d.id, String(d.depth)); }, { steps: 2 }); await c.join([g]); });
    await ctx.join([mid]);
    return ids;
  });
  eq(p.value, ["a0.1.1", "2"], "the grandchild's id and depth");
  const g = byId(p.record, "a0.1.1");
  eq([g.parentId, g.depth, byId(p.record, "a0.1").children], ["a0.1", 2, ["a0.1.1"]], "its place in the record");
});
add("ids-skip-refused", "… in the order of its spawn calls that were not refused.", async () => {
  const p = await through(new Rig(), "coordinator", async (ctx) => {
    const a = child(ctx, "reader", idle).id;
    const no = ctx.spawn({ role: "reader", goal: "too much", budget: { steps: 1_000 }, task: idle });
    return [a, no, child(ctx, "reader", idle).id];
  });
  eq(p.value, ["a0.1", null, "a0.2"], "the ids");
});
add("ids-not-by-end", "Ids never depend on when anything ended.", async () => {
  const ids = async (times: number[]) => {
    const r = new Rig();
    return (await through(r, "coordinator", async (ctx) => {
      const out: string[] = [];
      const a = child(ctx, "reader", () => r.clock.sleep(times[0])); const b = child(ctx, "reader", () => r.clock.sleep(times[1]));
      out.push(a.id, b.id);
      await ctx.join([a, b]);
      out.push(child(ctx, "reader", idle).id);
      return out;
    })).value;
  };
  eq(await ids([5, 50]), ["a0.1", "a0.2", "a0.3"], "ids when the first ends first");
  eq(await ids([50, 5]), ["a0.1", "a0.2", "a0.3"], "ids when the second ends first");
});
add("spawn-later-microtask", "A spawned agent's task starts at once, in a later microtask.", async () => {
  const r = new Rig();
  const p = await through(r, "coordinator", async (ctx) => {
    const log: string[] = [];
    child(ctx, "reader", async () => { log.push(`child at ${r.clock.t}`); });
    log.push("after spawn");
    await turn();
    return log;
  });
  eq(p.value, ["after spawn", `child at ${T0}`], "the order");
});
add("spawn-without-frame", "Being allowed to exist is not the same as having a frame: frames are the only thing agents queue for.", async () => {
  const r = new Rig({ limits: { concurrency: 1 } });
  const p = await through(r, "coordinator", async (ctx) => {
    const started: string[] = [];
    const hs = [1, 2, 3, 4].map(() => child(ctx, "explorer", async (c) => { started.push(c.id); await r.clock.sleep(5); }));
    await turn(); await turn();
    const now = [...started];
    await ctx.join(hs);
    return now;
  });
  eq(p.value, ["a0.1", "a0.2", "a0.3", "a0.4"], "the agents started before any time passed");
});
add("spawn-record", "AgentRecord of a child: role, goal, area, depth, parentId, startedAt, status running while it lives.", async () => {
  const r = new Rig();
  const s = start(r, "coordinator", async (ctx) => { await r.clock.sleep(20); await ctx.join([ctx.spawn({ role: "verifier", goal: "check it", area: "/app/x", budget: { steps: 4, modelCalls: 2, tokens: 30, wallClockMs: 100 }, task: () => r.clock.sleep(30) })!]); });
  await r.clock.advance(25);
  const a = r.agent("a0.1");
  eq({ swarmId: a.swarmId, parentId: a.parentId, role: a.role, goal: a.goal, area: a.area, depth: a.depth, status: a.status, startedAt: a.startedAt, endedAt: a.endedAt, deadlineAt: a.deadlineAt, budget: carved(a.budget), spent: a.spent },
    { swarmId: "s1", parentId: "a0", role: "verifier", goal: "check it", area: "/app/x", depth: 1, status: "running", startedAt: T0 + 20, deadlineAt: T0 + 120, budget: { steps: 4, modelCalls: 2, tokens: 30 }, spent: { steps: 0, modelCalls: 0, tokens: 0 } }, "the running child");
  const e = byId((await s.finish()).record, "a0.1");
  eq([e.status, e.endedAt], ["done", T0 + 50], "the ended child");
});
add("spawn-area-absent", "area? is optional.", async () => {
  const p = await through(new Rig(), "coordinator", async (ctx) => { child(ctx, "reader", idle); });
  eq(byId(p.record, "a0.1").area, undefined, "the area of a child that was given none");
});
add("join-order", "join resolves with one outcome per handle, in the order given, when all of them have ended.", async () => {
  const r = new Rig();
  const p = await through(r, "coordinator", async (ctx) => {
    const hs = [30, 10, 20].map((ms) => child(ctx, "reader", async () => { await r.clock.sleep(ms); return ms; }));
    const out = await ctx.join([hs[2], hs[0], hs[1]]);
    return { out, at: r.clock.t };
  });
  eq(p.value.out, [{ id: "a0.3", status: "done", result: 20 }, { id: "a0.1", status: "done", result: 30 }, { id: "a0.2", status: "done", result: 10 }], "the outcomes");
  eq(p.value.at, T0 + 30, "when join resolved");
});
add("join-failed", "It never rejects because a child failed.", async () => {
  const p = await through(new Rig(), "coordinator", async (ctx) => ctx.join([child(ctx, "reader", async () => { throw new Error("no such page"); }), child(ctx, "reader", async () => 2)]));
  eq(p.value, [{ id: "a0.1", status: "failed", reason: "failed: no such page" }, { id: "a0.2", status: "done", result: 2 }], "the outcomes");
});
add("join-stopped-partial", "A stopped agent whose task still returned a value within the grace period has that value as result.", async () => {
  const r = new Rig();
  const p = await through(r, "coordinator", async (ctx) => {
    const h = child(ctx, "reader", async (c) => { await aborted(c); await r.clock.sleep(20); return ["half"]; });
    await r.clock.sleep(5); r.swarm.cancel("seen enough", h.id);
    return ctx.join([h]);
  });
  eq(p.value, [{ id: "a0.1", status: "stopped", reason: "seen enough", result: ["half"] }], "the outcome");
});
add("join-empty", "join resolves with one outcome per handle: none for none.", async () => {
  eq((await through(new Rig(), "coordinator", (ctx) => ctx.join([]))).value, [], "the outcomes");
});
add("join-after-end", "join resolves when all of them have ended, also when they ended before it was called.", async () => {
  const r = new Rig();
  const p = await through(r, "coordinator", async (ctx) => { const h = child(ctx, "reader", async () => 9); await r.clock.sleep(40); return [await ctx.join([h]), r.clock.t]; });
  eq(p.value, [[{ id: "a0.1", status: "done", result: 9 }], T0 + 40], "the outcome and the time");
});
add("join-twice", "An outcome can be changed by the caller without changing the swarm.", async () => {
  const p = await through(new Rig(), "coordinator", async (ctx) => {
    const h = child(ctx, "reader", async () => 9);
    const [a, b] = await ctx.join([h, h]);
    Object.assign(a, { id: "zz", status: "failed", reason: "spoiled" });
    return [b, (await ctx.join([h]))[0]];
  });
  const good = { id: "a0.1", status: "done", result: 9 };
  eq(p.value, [good, good], "the other outcomes of the same child");
  eq(byId(p.record, "a0.1").status, "done", "its record");
});
add("join-waits-for-grandchildren", "An agent ends when its task has settled and all its children have ended.", async () => {
  const r = new Rig();
  const p = await through(r, "coordinator", async (ctx) => {
    await ctx.join([child(ctx, "explorer", async (c) => { child(c, "reader", async (d) => { await aborted(d); await r.clock.sleep(20); }, { steps: 1 }); await r.clock.sleep(5); return "ok"; })]);
    return r.clock.t;
  });
  eq(p.value, T0 + 25, "when the join resolved (the grandchild needs 20 ms after it is cancelled, and has 25)");
  eq([byId(p.record, "a0.1").endedAt, byId(p.record, "a0.1").status], [T0 + 25, "done"], "the child's end and status");
});

// ── Refusals ──

/** Asks canSpawn and then spawn, and checks that the first leaves no trace and the second leaves exactly one. */
function askBoth(r: Rig, ctx: AgentContext, reason: RefusalReason, budget: AgentSpec["budget"] = { steps: 1 }, what = "") {
  const before = JSON.stringify([r.events, r.swarm.record()]);
  eq(ctx.canSpawn(budget), { ok: false, reason }, `canSpawn ${what}`);
  ok(JSON.stringify([r.events, r.swarm.record()]) === before, "canSpawn to record nothing", "a change in the events or the record");
  const events = r.events.length; const refusals = r.swarm.record().refusals.length; const agents = r.swarm.record().agents.length;
  eq(ctx.spawn({ role: "reader", goal: "one more", budget, task: async () => { throw new Error("must not run"); } }), null, `spawn ${what}`);
  eq(r.events.slice(events).map((e) => [e.kind, e.agentId, e.label, e.data?.reason]), [["refused", ctx.id, "one more", reason]], `the events of the refusal ${what}`);
  eq(r.swarm.record().refusals.slice(refusals), [{ agentId: ctx.id, reason, goal: "one more", at: r.clock.t }], `the record of the refusal ${what}`);
  eq(r.swarm.record().agents.length, agents, "the number of agents");
}
const S_ORDER = "The reasons, in the order they are checked: ended, cancelled, role, depth, agents, budget.";
const TOO_MUCH = { steps: 100_000 };
/** Plays a root whose body collects checks; a failed check inside the task is the case's failure. */
async function asked(r: Rig, role: AgentRole, body: (ctx: AgentContext) => Promise<void>) { await through(r, role, body); }

add("refuse-role", "role: its role may not spawn.", async () => {
  for (const role of ["verifier", "reader"] as const) { const r = new Rig(); await asked(r, role, async (ctx) => askBoth(r, ctx, "role")); }
});
add("refuse-role-allowed", "ROLE_PROFILES: coordinator, explorer and planner may spawn.", async () => {
  for (const role of ["coordinator", "explorer", "planner"] as const) {
    const p = await through(new Rig(), role, async (ctx) => [ctx.canSpawn({ steps: 1 }), child(ctx, "reader", idle).id]);
    eq(p.value, [{ ok: true }, "a0.1"], `a ${role}`);
  }
});
add("refuse-depth", "depth: the child would be deeper than maxDepth.", async () => {
  const r = new Rig({ limits: { maxDepth: 2 } });
  await asked(r, "coordinator", async (ctx) => {
    let inner: unknown = "never ran";
    const a = child(ctx, "explorer", async (c) => { await c.join([child(c, "explorer", async (d) => { inner = await errorOf(() => askBoth(r, d, "depth")); }, { steps: 3 })]); });
    await ctx.join([a]);
    if (inner) throw inner;
  });
});
add("refuse-depth-zero", "depth: with maxDepth 0 the root has no child.", async () => {
  const r = new Rig({ limits: { maxDepth: 0 } });
  await asked(r, "coordinator", async (ctx) => askBoth(r, ctx, "depth"));
});
add("refuse-agents", "agents: the run already has maxAgents, the root included.", async () => {
  const r = new Rig({ limits: { maxAgents: 3 } });
  await asked(r, "coordinator", async (ctx) => { child(ctx, "reader", idle); eq(ctx.canSpawn({ steps: 1 }), { ok: true }, "the third agent"); child(ctx, "reader", idle); askBoth(r, ctx, "agents"); });
});
add("refuse-agents-one", "maxAgents: agents in the whole run, the root included.", async () => {
  const r = new Rig({ limits: { maxAgents: 1 } });
  await asked(r, "coordinator", async (ctx) => askBoth(r, ctx, "agents"));
});
add("refuse-agents-ended-count", "maxAgents: agents in the whole run; one that has ended still counts.", async () => {
  const r = new Rig({ limits: { maxAgents: 2 } });
  await asked(r, "coordinator", async (ctx) => { await ctx.join([child(ctx, "reader", idle)]); askBoth(r, ctx, "agents"); });
});
add("refuse-agents-whole-run", "maxAgents counts the whole run, not one parent's children.", async () => {
  const r = new Rig({ limits: { maxAgents: 3 } });
  await asked(r, "coordinator", async (ctx) => { await ctx.join([child(ctx, "explorer", async (c) => { child(c, "reader", idle, { steps: 1 }); })]); askBoth(r, ctx, "agents"); });
});
add("refuse-budget-steps", "A spawn that asks for more than the parent has left in a carved dimension is refused with budget.", async () => {
  const r = new Rig();
  await asked(r, "planner", async (ctx) => { eq(ctx.canSpawn({ steps: 100 }), { ok: true }, "all it has"); askBoth(r, ctx, "budget", { steps: 101 }, "for one step too many"); });
});
add("refuse-budget-calls", "… in a carved dimension: modelCalls.", async () => {
  const r = new Rig();
  await asked(r, "planner", async (ctx) => { eq(ctx.canSpawn({ steps: 1, modelCalls: 10 }), { ok: true }, "all it has"); askBoth(r, ctx, "budget", { steps: 1, modelCalls: 11 }); });
});
add("refuse-budget-tokens", "… in a carved dimension: tokens.", async () => {
  const r = new Rig();
  await asked(r, "planner", async (ctx) => { eq(ctx.canSpawn({ steps: 1, tokens: 1_000 }), { ok: true }, "all it has"); askBoth(r, ctx, "budget", { steps: 1, tokens: 1_001 }); });
});
add("refuse-budget-left", "… more than the parent has left: what it spent and what its children hold is gone.", async () => {
  const r = new Rig();
  await asked(r, "planner", async (ctx) => { ctx.step("one"); child(ctx, "reader", () => r.clock.sleep(5), { steps: 60 }); eq(ctx.canSpawn({ steps: 39 }), { ok: true }, "what is left"); askBoth(r, ctx, "budget", { steps: 40 }); });
});
const WRONG_AMOUNTS: [string, unknown][] = [["a fraction", 1.5], ["a negative value", -1], ["NaN", NaN], ["Infinity", Infinity], ["text", "1"]];
for (const dim of ["steps", "modelCalls", "tokens", "wallClockMs"] as const) {
  add(`refuse-budget-wrong-${dim}`, "… or for a value that is not a whole number or is negative, is refused with budget. Nothing throws.", async () => {
    const r = new Rig();
    await asked(r, "planner", async (ctx) => { for (const [what, v] of WRONG_AMOUNTS) askBoth(r, ctx, "budget", { steps: 1, [dim]: wrong(v) }, `with ${what} for ${dim}`); });
  });
}
add("refuse-budget-no-steps", "steps must be given.", async () => {
  const r = new Rig();
  await asked(r, "planner", async (ctx) => {
    for (const b of [{}, { tokens: 5 }]) eq(ctx.spawn({ role: "reader", goal: "g", budget: wrong(b), task: idle }), null, `spawn with ${show(b)}`);
    eq(r.swarm.record().refusals.map((x) => x.reason), ["budget", "budget"], "the reasons");
  });
}, "A budget without steps is refused with budget like any value that is not a whole number ('steps must be given', 'Nothing throws').");
add("refuse-cancelled", "cancelled: its signal is aborted.", async () => {
  const r = new Rig(); let e: unknown = "never ran";
  await play(r, "coordinator", async (ctx) => { await r.clock.sleep(5); r.swarm.cancel("stop"); e = await errorOf(() => askBoth(r, ctx, "cancelled")); });
  if (e) throw e;
});
/** An abandoned child whose task is still there, and the root beside it. */
async function withEnded(role: AgentRole, limits: Limits, body: (r: Rig, ended: AgentContext) => void) {
  const r = new Rig({ limits });
  await through(r, "coordinator", async (ctx) => {
    let held: AgentContext | null = null;
    const h = child(ctx, role, async (c) => { held = c; });
    await ctx.join([h]);
    body(r, held!);
  });
}
add("refuse-ended", "ended: this agent has ended.", async () => { await withEnded("explorer", {}, (r, c) => askBoth(r, c, "ended")); });
add("refuse-order-ended-cancelled", S_ORDER, async () => {
  const r = new Rig();
  await through(r, "coordinator", async (ctx) => {
    let held: AgentContext | null = null;
    const h = child(ctx, "explorer", async (c) => { held = c; await never(); });
    await r.clock.sleep(5); r.swarm.cancel("stop", h.id); await ctx.join([h]);
    ok(held!.signal.aborted, "an aborted signal", held!.signal.aborted);
    askBoth(r, held!, "ended");
  });
});
add("refuse-order-ended-role", S_ORDER, async () => { await withEnded("reader", {}, (r, c) => askBoth(r, c, "ended")); });
add("refuse-order-ended-depth", S_ORDER, async () => { await withEnded("explorer", { maxDepth: 1 }, (r, c) => askBoth(r, c, "ended")); });
add("refuse-order-ended-agents", S_ORDER, async () => { await withEnded("explorer", { maxAgents: 2 }, (r, c) => askBoth(r, c, "ended", TOO_MUCH)); });
const cancelledFirst = (id: string, role: AgentRole, limits: Limits, budget: AgentSpec["budget"]) => add(id, S_ORDER, async () => {
  const r = new Rig({ limits }); let e: unknown = "never ran";
  await play(r, role, async (ctx) => { await r.clock.sleep(5); r.swarm.cancel("stop"); e = await errorOf(() => askBoth(r, ctx, "cancelled", budget)); });
  if (e) throw e;
});
cancelledFirst("refuse-order-cancelled-role", "reader", {}, { steps: 1 });
cancelledFirst("refuse-order-cancelled-depth", "explorer", { maxDepth: 0 }, { steps: 1 });
cancelledFirst("refuse-order-cancelled-agents", "explorer", { maxAgents: 1 }, { steps: 1 });
cancelledFirst("refuse-order-cancelled-budget", "explorer", {}, TOO_MUCH);
const firstOf = (id: string, role: AgentRole, limits: Limits, budget: AgentSpec["budget"], reason: RefusalReason) => add(id, S_ORDER, async () => { const r = new Rig({ limits }); await asked(r, role, async (ctx) => askBoth(r, ctx, reason, budget)); });
firstOf("refuse-order-role-depth", "verifier", { maxDepth: 0 }, { steps: 1 }, "role");
firstOf("refuse-order-role-agents", "reader", { maxAgents: 1 }, { steps: 1 }, "role");
firstOf("refuse-order-role-budget", "reader", {}, TOO_MUCH, "role");
firstOf("refuse-order-depth-agents", "explorer", { maxDepth: 0, maxAgents: 1 }, { steps: 1 }, "depth");
firstOf("refuse-order-depth-budget", "explorer", { maxDepth: 0 }, TOO_MUCH, "depth");
firstOf("refuse-order-agents-budget", "explorer", { maxAgents: 1 }, TOO_MUCH, "agents");
add("can-spawn-no-budget", "canSpawn(budget?) answers the same question without a budget.", async () => {
  const say = async (role: AgentRole, limits: Limits) => (await through(new Rig({ limits }), role, async (ctx) => ctx.canSpawn())).value;
  eq([await say("planner", {}), await say("reader", {}), await say("planner", { maxDepth: 0 }), await say("planner", { maxAgents: 1 })],
    [{ ok: true }, { ok: false, reason: "role" }, { ok: false, reason: "depth" }, { ok: false, reason: "agents" }], "the answers");
}, "The parameter is optional, so a call without a budget asks about everything but the budget.");
add("can-spawn-changes-nothing", "canSpawn answers without recording anything or changing anything.", async () => {
  const r = new Rig();
  const p = await through(r, "planner", async (ctx) => {
    const before = ctx.remaining();
    for (let i = 0; i < 30; i += 1) ctx.canSpawn({ steps: 50, modelCalls: 5, tokens: 500 });
    return [before, ctx.remaining(), child(ctx, "reader", idle).id];
  });
  eq(p.value, [BASE.budget, BASE.budget, "a0.1"], "what is left before and after, and the next id");
});

// ── Budgets: carving ──

add("budget-step-charges-one", "ctx.step(label) charges one step.", async () => {
  const p = await through(new Rig(), "reader", async (ctx) => [ctx.step("a"), ctx.step("b"), carved(ctx.remaining())]);
  eq(p.value, [true, true, { steps: 98, modelCalls: 10, tokens: 1_000 }], "the answers and what is left");
  eq(byId(p.record, "a0").spent, { steps: 2, modelCalls: 0, tokens: 0 }, "what the record says was spent");
});
add("budget-charge", "ctx.charge({ modelCalls, tokens }) charges those.", async () => {
  const p = await through(new Rig(), "reader", async (ctx) => [ctx.charge({ modelCalls: 2, tokens: 300 }), ctx.charge({ tokens: 50 }), ctx.charge({ modelCalls: 1 }), carved(ctx.remaining())]);
  eq(p.value, [true, true, true, { steps: 100, modelCalls: 7, tokens: 650 }], "the answers and what is left");
  eq(byId(p.record, "a0").spent, { steps: 0, modelCalls: 3, tokens: 350 }, "what the record says was spent");
});
add("budget-steps-exact", "Each returns false when what is left does not cover it: the last step is covered, the next is not.", async () => {
  const p = await through(new Rig({ limits: { budget: { steps: 3 } } }), "reader", async (ctx) => [ctx.step("1"), ctx.step("2"), ctx.step("3"), ctx.step("4"), ctx.remaining().steps]);
  eq(p.value, [true, true, true, false, 0], "the answers and what is left");
});
add("budget-steps-zero", "step returns false when what is left does not cover it: a budget of no steps covers none.", async () => {
  eq((await through(new Rig({ limits: { budget: { steps: 0 } } }), "reader", async (ctx) => ctx.step("1"))).value, false, "the first step");
});
for (const [dim, all] of [["modelCalls", 10], ["tokens", 1_000]] as const) {
  add(`budget-${dim}-exact`, "Each returns false, charges nothing … when what is left does not cover it.", async () => {
    const p = await through(new Rig(), "reader", async (ctx) => [ctx.charge({ [dim]: all + 1 }), ctx.remaining()[dim], ctx.charge({ [dim]: all }), ctx.remaining()[dim], ctx.charge({ [dim]: 1 })]);
    eq(p.value, [false, all, true, 0, false], "one too many, all of it, one more");
  });
}
add("budget-charge-all-or-nothing", "Each returns false, charges nothing: a charge with one amount too large takes neither.", async () => {
  const p = await through(new Rig(), "reader", async (ctx) => [ctx.charge({ modelCalls: 1, tokens: 1_001 }), ctx.charge({ modelCalls: 11, tokens: 1 }), carved(ctx.remaining())]);
  eq(p.value, [false, false, { steps: 100, modelCalls: 10, tokens: 1_000 }], "the answers and what is left");
});
add("budget-event-once", "… records one budget event for that agent and dimension (the first time only).", async () => {
  const r = new Rig({ limits: { budget: { steps: 1 } } });
  await through(r, "reader", async (ctx) => { for (let i = 0; i < 5; i += 1) { ctx.step("s"); ctx.charge({ tokens: 2_000 }); ctx.charge({ modelCalls: 20 }); } });
  const b = r.kinds("budget").map((e) => Object.values(e.data ?? {}).find((v) => v === "steps" || v === "tokens" || v === "modelCalls"));
  eq([...b].sort(), ["modelCalls", "steps", "tokens"], "the dimensions in the budget events");
});
add("budget-event-per-agent", "… one budget event for that agent and dimension.", async () => {
  const r = new Rig();
  await through(r, "coordinator", async (ctx) => { const t = async (c: AgentContext) => { c.step("1"); c.step("2"); c.step("3"); }; await ctx.join([child(ctx, "reader", t, { steps: 1 }), child(ctx, "reader", t, { steps: 1 })]); });
  eq(r.kinds("budget").map((e) => e.agentId).sort(), ["a0.1", "a0.2"], "the agents with a budget event");
});
add("budget-event-not-on-success", "records one budget event when what is left does not cover it: never when it does.", async () => {
  const r = new Rig({ limits: { budget: { steps: 2, tokens: 5 } } });
  await through(r, "reader", async (ctx) => { ctx.step("1"); ctx.step("2"); ctx.charge({ tokens: 5 }); });
  eq(r.kinds("budget").length, 0, "budget events after spending exactly everything");
});
add("budget-charge-after-refusal", "Each returns false, charges nothing: a smaller amount is still covered.", async () => {
  eq((await through(new Rig(), "reader", async (ctx) => [ctx.charge({ tokens: 1_001 }), ctx.charge({ tokens: 999 }), ctx.remaining().tokens])).value, [false, true, 1], "the answers and what is left");
});
for (const dim of ["modelCalls", "tokens"] as const) {
  add(`budget-charge-wrong-${dim}`, "An amount that is not a whole number or is negative is refused the same way.", async () => {
    const r = new Rig();
    const p = await through(r, "reader", async (ctx) => { const a = WRONG_AMOUNTS.map(([, v]) => ctx.charge({ [dim]: wrong(v) })); return [a, carved(ctx.remaining())]; });
    eq(p.value, [WRONG_AMOUNTS.map(() => false), { steps: 100, modelCalls: 10, tokens: 1_000 }], "the answers and what is left");
    eq(r.kinds("budget").length, 1, "budget events for this dimension");
  });
}
add("budget-charge-coordinator", "A role without models is refused every charge of more than nothing. A charge of nothing succeeds and records nothing.", async () => {
  const p = await through(new Rig(), "coordinator", async (ctx) => [ctx.charge({ modelCalls: 1 }), ctx.charge({ tokens: 1 }), ctx.charge({ modelCalls: 0, tokens: 0 }), carved(ctx.remaining())]);
  eq(p.value, [false, false, true, { steps: 100, modelCalls: 10, tokens: 1_000 }], "the answers and what is left");
});
add("budget-charge-roles", "ROLE_PROFILES: explorer, verifier, planner and reader may charge.", async () => {
  for (const role of ["explorer", "verifier", "planner", "reader"] as const) eq((await through(new Rig(), role, async (ctx) => ctx.charge({ modelCalls: 1, tokens: 1 }))).value, true, `a charge by a ${role}`);
});
add("carve-explicit", "A child's carved budget is taken out of what its parent has left at the moment of the spawn.", async () => {
  const r = new Rig();
  const p = await through(r, "planner", async (ctx) => {
    let has: unknown;
    child(ctx, "reader", async (c) => { has = carved(c.remaining()); await r.clock.sleep(5); }, { steps: 30, modelCalls: 4, tokens: 500 });
    await turn();
    return [has, carved(ctx.remaining())];
  });
  eq(p.value, [{ steps: 30, modelCalls: 4, tokens: 500 }, { steps: 70, modelCalls: 6, tokens: 500 }], "what the child and the parent have");
});
add("carve-at-once", "… taken out of what its parent has left at the moment of the spawn, not when the task starts.", async () => {
  eq((await through(new Rig(), "planner", async (ctx) => { child(ctx, "reader", idle, { steps: 30 }); return ctx.remaining().steps; })).value, 70, "the parent's steps right after spawn");
});
/** The budget a child gets, for a parent with these amounts. */
const sharedOut = async (has: Partial<AgentBudget>, ask: AgentSpec["budget"], first: (ctx: AgentContext) => void = () => {}) => {
  const p = await through(new Rig({ limits: { budget: has } }), "planner", async (ctx) => { first(ctx); child(ctx, "reader", idle, ask); });
  return carved(byId(p.record, "a0.1").budget);
};
add("carve-default-share", "A carved dimension that is not given is the parent's remaining amount times steps / (the parent's remaining steps).", async () => {
  eq(await sharedOut({}, { steps: 50 }), { steps: 50, modelCalls: 5, tokens: 500 }, "half the steps");
  eq(await sharedOut({}, { steps: 100 }), { steps: 100, modelCalls: 10, tokens: 1_000 }, "all the steps");
});
add("carve-default-share-down", "… rounded down.", async () => {
  eq(await sharedOut({}, { steps: 25 }), { steps: 25, modelCalls: 2, tokens: 250 }, "a quarter of 10 calls");
  eq(await sharedOut({ steps: 7, modelCalls: 3, tokens: 100 }, { steps: 6 }), { steps: 6, modelCalls: 2, tokens: 85 }, "six sevenths");
});
add("carve-default-share-exact", "… times steps / (the parent's remaining steps), rounded down: a whole share is not lost to floating point.", async () => {
  for (const n of [29, 57, 58]) eq(await sharedOut({ steps: 100, modelCalls: 100, tokens: 100 }, { steps: n }), { steps: n, modelCalls: n, tokens: n }, `${n} of 100`);
});
add("carve-default-share-remaining", "… of the parent's remaining amount, after what it spent and gave away.", async () => {
  eq(await sharedOut({}, { steps: 10 }, (ctx) => { for (let i = 0; i < 80; i += 1) ctx.step("s"); ctx.charge({ modelCalls: 2, tokens: 600 }); }), { steps: 10, modelCalls: 4, tokens: 200 }, "half of what remained");
});
add("carve-default-share-mixed", "A carved dimension that is not given takes the share; one that is given is what it says.", async () => {
  eq(await sharedOut({}, { steps: 50, tokens: 1 }), { steps: 50, modelCalls: 5, tokens: 1 }, "tokens given, calls not");
  eq(await sharedOut({}, { steps: 50, modelCalls: 0 }), { steps: 50, modelCalls: 0, tokens: 500 }, "no calls given, tokens not");
});
add("carve-default-share-zero", "… (0 when the parent has no steps left).", async () => {
  eq(await sharedOut({ steps: 0 }, { steps: 0 }), { steps: 0, modelCalls: 0, tokens: 0 }, "a child of a parent without steps");
});
add("carve-zero-steps", "… times steps / (the parent's remaining steps): no steps, no share.", async () => {
  eq(await sharedOut({}, { steps: 0 }), { steps: 0, modelCalls: 0, tokens: 0 }, "a child that asks for no steps");
});
add("carve-two-children", "… what its parent has left at the moment of the spawn: the second child's share is of what the first left.", async () => {
  const r = new Rig();
  const p = await through(r, "planner", async (ctx) => { child(ctx, "reader", () => r.clock.sleep(5), { steps: 50 }); child(ctx, "reader", () => r.clock.sleep(5), { steps: 25 }); return carved(ctx.remaining()); });
  eq(carved(byId(p.record, "a0.2").budget), { steps: 25, modelCalls: 2, tokens: 250 }, "the second child's budget");
  eq(p.value, { steps: 25, modelCalls: 3, tokens: 250 }, "what the parent has left");
});
add("return-one-level", "When the child has ended, what it did not spend goes back to the parent.", async () => {
  const p = await through(new Rig(), "planner", async (ctx) => {
    await ctx.join([child(ctx, "reader", async (c) => { c.step("1"); c.step("2"); c.charge({ modelCalls: 1, tokens: 90 }); }, { steps: 30, modelCalls: 4, tokens: 500 })]);
    return carved(ctx.remaining());
  });
  eq(p.value, { steps: 98, modelCalls: 9, tokens: 910 }, "what the parent has after the child");
  const c = byId(p.record, "a0.1");
  eq([c.spent, c.returned], [{ steps: 2, modelCalls: 1, tokens: 90 }, { steps: 28, modelCalls: 3, tokens: 410 }], "what the child spent and returned");
});
add("return-two-levels", "When the child has ended and all its own children have ended, what it did not spend goes back to the parent.", async () => {
  const p = await through(new Rig(), "planner", async (ctx) => {
    await ctx.join([child(ctx, "planner", async (c) => { c.step("1"); await c.join([child(c, "reader", async (d) => { d.step("1"); d.step("2"); d.charge({ tokens: 7 }); }, { steps: 20 })]); }, { steps: 40 })]);
    return carved(ctx.remaining());
  });
  eq(p.value, { steps: 97, modelCalls: 10, tokens: 993 }, "what the root has after both");
  eq([byId(p.record, "a0.1.1").returned, byId(p.record, "a0.1").returned], [{ steps: 18, modelCalls: 2, tokens: 198 }, { steps: 37, modelCalls: 4, tokens: 393 }], "what each returned");
});
add("return-not-before-end", "When the child has ended and all its own children have ended: not when its task has settled.", async () => {
  const r = new Rig(); const seen: number[] = [];
  await through(r, "planner", async (ctx) => {
    const h = child(ctx, "explorer", async (c) => { child(c, "reader", async (d) => { await aborted(d); await r.clock.sleep(20); }, { steps: 5 }); await r.clock.sleep(5); }, { steps: 40 });
    await r.clock.sleep(10); seen.push(ctx.remaining().steps);
    await ctx.join([h]); seen.push(ctx.remaining().steps);
  });
  eq(seen, [60, 100], "the root's steps while the grandchild still runs, and after");
});
add("return-failed-child", "What it did not spend goes back to the parent, whatever way the child ended: a child that fails.", async () => {
  const p = await through(new Rig(), "planner", async (ctx) => { await ctx.join([child(ctx, "reader", async (c) => { c.step("1"); throw new Error("x"); }, { steps: 30 })]); return carved(ctx.remaining()); });
  eq(p.value, { steps: 99, modelCalls: 10, tokens: 1_000 }, "what the parent has");
  eq(byId(p.record, "a0.1").returned, { steps: 29, modelCalls: 3, tokens: 300 }, "what the child returned");
});
add("return-abandoned-child", "What it did not spend goes back to the parent: a child that was abandoned, whose task still tries to spend.", async () => {
  const r = new Rig(); const late: boolean[] = [];
  const p = await through(r, "planner", async (ctx) => {
    const h = child(ctx, "explorer", async (c) => { c.step("1"); await r.clock.sleep(200); late.push(c.step("late"), c.charge({ tokens: 1 })); }, { steps: 30 });
    await r.clock.sleep(5); r.swarm.cancel("stop", h.id); await ctx.join([h]);
    const then = carved(ctx.remaining()); await r.clock.sleep(300);
    return [then, carved(ctx.remaining())];
  });
  const left = { steps: 99, modelCalls: 10, tokens: 1_000 };
  eq([p.value, late], [[left, left], [false, false]], "what the parent has before and after the late calls, and their answers");
  eq(byId(p.record, "a0.1").spent, { steps: 1, modelCalls: 0, tokens: 0 }, "what the child spent");
});
add("return-reused", "What was not spent goes back: it can be given again.", async () => {
  const p = await through(new Rig(), "coordinator", async (ctx) => { let n = 0; for (let i = 0; i < 5; i += 1) { const h = ctx.spawn({ role: "reader", goal: "all", budget: { steps: 100 }, task: idle }); if (h) { n += 1; await ctx.join([h]); } } return n; });
  eq(p.value, 5, "children that each got everything, one after the other");
});

// ── The deadline ──

add("deadline-child-own", "A child's deadline is its own wallClockMs from its start.", async () => {
  const r = new Rig(); const at: number[] = [];
  const p = await through(r, "coordinator", async (ctx) => {
    await r.clock.sleep(100);
    const h = child(ctx, "reader", async (c) => { await aborted(c); at.push(r.clock.t); return c.signal.reason; }, { steps: 1, wallClockMs: 200 });
    return [await ctx.join([h]), ctx.signal.aborted];
  });
  eq(p.value, [[{ id: "a0.1", status: "stopped", reason: "budget: time", result: "budget: time" }], false], "the child's outcome, and the parent's signal");
  eq([at, byId(p.record, "a0.1").deadlineAt], [[T0 + 300], T0 + 300], "when its signal was aborted, and its deadline");
});
add("deadline-cut-to-parent", "… and never later than its parent's deadline.", async () => {
  const r = new Rig();
  const p = await play(r, "coordinator", async (ctx) => { await r.clock.sleep(300); await ctx.join([child(ctx, "reader", aborted, { steps: 1, wallClockMs: 5_000 })]); });
  eq(byId(p.record, "a0.1").deadlineAt, T0 + 1_000, "the child's deadline");
  eq([p.outcome.status, byId(p.record, "a0.1").status], ["stopped", "stopped"], "both statuses");
});
add("deadline-cut-two-levels", "A child's deadline is never later than its parent's deadline, which was itself cut.", async () => {
  const r = new Rig();
  const p = await through(r, "coordinator", async (ctx) => { await ctx.join([child(ctx, "explorer", async (c) => { await r.clock.sleep(50); await c.join([child(c, "reader", idle, { steps: 1, wallClockMs: 900 })]); }, { steps: 5, wallClockMs: 300 })]); });
  eq(byId(p.record, "a0.1.1").deadlineAt, T0 + 300, "the grandchild's deadline");
});
add("deadline-default", "wallClockMs not given is what is left until the parent's deadline.", async () => {
  const r = new Rig();
  const p = await through(r, "coordinator", async (ctx) => { let left = 0; await r.clock.sleep(300); await ctx.join([child(ctx, "reader", async (c) => { left = c.remaining().wallClockMs; })]); return left; });
  eq([p.value, byId(p.record, "a0.1").deadlineAt], [700, T0 + 1_000], "the child's time and deadline");
});
add("deadline-not-carved", "Time is not taken out of the parent's.", async () => {
  const r = new Rig();
  const p = await through(r, "coordinator", async (ctx) => { child(ctx, "reader", idle, { steps: 1, wallClockMs: 900 }); child(ctx, "reader", idle, { steps: 1, wallClockMs: 900 }); await r.clock.sleep(100); return ctx.remaining().wallClockMs; });
  eq(p.value, 900, "the parent's time after two children were given 900 ms each");
});
add("deadline-root", "When an agent's deadline passes, its signal is aborted with the reason budget: time.", async () => {
  const r = new Rig(); let c: AgentContext | null = null;
  const s = start(r, "reader", async (ctx) => { c = ctx; await aborted(ctx); return "part"; });
  await r.clock.advance(999);
  eq(c!.signal.aborted, false, "the signal one millisecond before");
  await r.clock.advance(1);
  eq([c!.signal.aborted, c!.signal.reason], [true, "budget: time"], "the signal at the deadline");
  eq((await s.finish()).outcome, { id: "a0", status: "stopped", reason: "budget: time", result: "part" }, "the outcome");
});
add("deadline-refuses", "… and it is treated as cancelled from then on.", async () => {
  const r = new Rig(); let got: unknown;
  await play(r, "explorer", async (ctx) => { await aborted(ctx); got = [ctx.step("s"), ctx.charge({ tokens: 1 }), ctx.observe("k", "v"), ctx.canSpawn({ steps: 1 }), ctx.spawn({ role: "reader", goal: "g", budget: { steps: 1 }, task: idle }), ctx.remaining().wallClockMs]; });
  eq(got, [false, false, "refused", { ok: false, reason: "cancelled" }, null, 0], "step, charge, observe, canSpawn, spawn, the time left");
});
add("deadline-remaining-floor", "remaining().wallClockMs: what is left until the deadline, never below 0.", async () => {
  const r = new Rig(); const seen: number[] = [];
  await play(r, "reader", async (ctx) => { await r.clock.sleep(400); seen.push(ctx.remaining().wallClockMs); await r.clock.sleep(630); seen.push(ctx.remaining().wallClockMs); });
  eq(seen, [600, 0], "the time left after 400 ms and 30 ms past the deadline");
});
add("deadline-child-spares-sibling", "An agent's deadline is its own: a sibling and the parent go on.", async () => {
  const r = new Rig();
  const p = await through(r, "coordinator", async (ctx) => {
    await ctx.join<unknown>([child(ctx, "reader", aborted, { steps: 1, wallClockMs: 100 }), child(ctx, "reader", async (c) => { await r.clock.sleep(300); return c.signal.aborted; })]);
    return ctx.signal.aborted;
  });
  eq([p.value, byId(p.record, "a0.1").endedAt, byId(p.record, "a0.2").status, byId(p.record, "a0.2").endedAt], [false, T0 + 100, "done", T0 + 300], "the parent's signal, the end of the child out of time, the sibling");
});
add("deadline-takes-descendants", "It is treated as cancelled: cancelling reaches every descendant.", async () => {
  const r = new Rig();
  const p = await through(r, "coordinator", async (ctx) => { await ctx.join([child(ctx, "explorer", async (c) => { child(c, "reader", aborted, { steps: 1 }); await aborted(c); }, { steps: 5, wallClockMs: 100 })]); });
  eq(["a0.1", "a0.1.1"].map((id) => [byId(p.record, id).status, byId(p.record, id).endedAt]), [["stopped", T0 + 100], ["stopped", T0 + 100]], "the child and the grandchild");
});
add("deadline-bound", "No task keeps run from resolving later than the root's deadline plus graceMs.", async () => {
  const r = new Rig();
  const p = await play(r, "coordinator", async (ctx) => { child(ctx, "explorer", async (c) => { child(c, "reader", never, { steps: 1 }); await never(); }, { steps: 5 }); await never(); });
  eq([p.at, p.record.endedAt], [r.latest, r.latest], "when run resolved, and the record's end");
  eq(p.record.agents.map((a) => [a.id, a.status, a.reason]), ["a0", "a0.1", "a0.1.1"].map((id) => [id, "stopped", "no end in time"]), "the agents");
});

// ── What ends an agent ──

add("end-failed", "failed: the reason is failed: and the error's message.", async () => {
  eq((await play(new Rig(), "reader", async () => { throw new TypeError("the page is gone"); })).outcome, { id: "a0", status: "failed", reason: "failed: the page is gone" }, "the outcome");
});
add("end-failed-record", "AgentRecord.reason: why it stopped or failed.", async () => {
  const a = byId((await play(new Rig(), "reader", async () => { throw new Error("x1"); })).record, "a0");
  eq([a.status, a.reason], ["failed", "failed: x1"], "the record");
});
add("end-failed-cut", "… and the error's message, cut to 200 characters.", async () => {
  const o = (await play(new Rig(), "reader", async () => { throw new Error(MEGA); })).outcome;
  ok(o.status === "failed" && o.reason.startsWith("failed: xxx") && o.reason.length >= 200 && o.reason.length <= 208, "a reason of 200 characters, with or without failed: in the count", o);
});
add("end-done-no-reason", "done: the task returned, and the agent was never cancelled.", async () => {
  const p = await play(new Rig(), "reader", async () => undefined);
  eq([p.outcome.status, byId(p.record, "a0").status, byId(p.record, "a0").reason], ["done", "done", undefined], "the outcome, the record and no reason");
});
add("end-throw-after-cancel", "stopped: it was cancelled, by whatever cause; the reason is that cause.", async () => {
  const r = new Rig();
  const p = await play(r, "reader", async (ctx) => { await r.clock.sleep(5); r.swarm.cancel("enough"); ctx.signal.throwIfAborted(); });
  ok(p.outcome.status === "stopped" && p.outcome.reason === "enough" && p.outcome.result === undefined, "stopped, enough, without a result", p.outcome);
});
add("end-cancelled-while-children-end", "done: the task returned, and the agent was never cancelled. A stopped agent whose task returned a value has it as result.", async () => {
  const r = new Rig();
  const s = start(r, "coordinator", async (ctx) => { child(ctx, "reader", never); await r.clock.sleep(5); return "mine"; });
  await r.clock.advance(20);
  eq(r.agent("a0").status, "running", "the root while its child has not ended");
  r.swarm.cancel("enough");
  eq((await s.finish()).outcome, { id: "a0", status: "stopped", reason: "enough", result: "mine" }, "the outcome");
}, "An agent whose task returned has not ended while a child lives, so it can still be cancelled ('An agent ends when its task has settled and all its children have ended').");
add("parent-ended-children", "Children that were not joined when the task settles are cancelled with the reason parent ended.", async () => {
  const r = new Rig(); const reasons: unknown[] = [];
  const p = await through(r, "coordinator", async (ctx) => { child(ctx, "reader", async (c) => { await aborted(c); reasons.push(c.signal.reason); return 1; }); await r.clock.sleep(5); return "mine"; });
  const a = byId(p.record, "a0.1");
  eq([reasons, a.status, a.reason, a.endedAt, p.value], [["parent ended"], "stopped", "parent ended", T0 + 5, "mine"], "the signal's reason, the child's record, and the parent's result");
});
add("parent-failed-children", "… when the task settles: also when it threw.", async () => {
  const r = new Rig();
  const p = await play(r, "coordinator", async (ctx) => { child(ctx, "reader", aborted); await r.clock.sleep(5); throw new Error("x"); });
  eq([p.outcome, byId(p.record, "a0.1").status, byId(p.record, "a0.1").reason], [{ id: "a0", status: "failed", reason: "failed: x" }, "stopped", "parent ended"], "the parent and the child");
});
add("parent-ended-descendants", "Cancels that agent and all its descendants: a child cancelled with parent ended takes its own children with it.", async () => {
  const r = new Rig();
  const p = await through(r, "coordinator", async (ctx) => { child(ctx, "explorer", async (c) => { child(c, "reader", aborted, { steps: 1 }); await never(); }); await r.clock.sleep(5); });
  eq([byId(p.record, "a0.1.1").status, byId(p.record, "a0.1.1").endedAt], ["stopped", T0 + 5], "the grandchild");
});
add("parent-ended-spares-joined", "Children that were not joined are cancelled: a joined one that ended keeps its status.", async () => {
  const p = await through(new Rig(), "coordinator", async (ctx) => { const a = child(ctx, "reader", idle); child(ctx, "reader", aborted); await ctx.join([a]); });
  eq([byId(p.record, "a0.1").status, byId(p.record, "a0.2").status], ["done", "stopped"], "the joined and the other child");
});
add("parent-waits-for-stubborn-child", "An agent ends when its task has settled and all its children have ended; a child that does not end is abandoned after its share of graceMs.", async () => {
  const r = new Rig();
  const p = await through(r, "coordinator", async (ctx) => { child(ctx, "reader", never); await r.clock.sleep(5); return 1; });
  eq([p.at, byId(p.record, "a0.1").reason, byId(p.record, "a0").endedAt], [T0 + 42, "no end in time", T0 + 42], "when run resolved, the child's reason, the root's end");
});

// ── Cancelling ──

add("cancel-subtree", "swarm.cancel(reason, agentId) cancels that agent and all its descendants.", async () => {
  const r = new Rig();
  const p = await through(r, "coordinator", async (ctx) => {
    const a = child(ctx, "explorer", async (c) => { child(c, "reader", aborted, { steps: 1 }); child(c, "reader", aborted, { steps: 1 }); await aborted(c); });
    const b = child(ctx, "reader", async (c) => { await r.clock.sleep(40); return c.signal.aborted; });
    await r.clock.sleep(5); r.swarm.cancel("not needed", a.id);
    return ctx.join<unknown>([a, b]);
  });
  eq([p.value[0].status, p.value[1]], ["stopped", { id: "a0.2", status: "done", result: false }], "the cancelled child and its sibling");
  eq(["a0.1", "a0.1.1", "a0.1.2"].map((id) => [byId(p.record, id).status, byId(p.record, id).reason, byId(p.record, id).endedAt]), [1, 2, 3].map(() => ["stopped", "not needed", T0 + 5]), "the subtree");
  eq(p.record.cancelled, undefined, "cancelled, which is for the whole run only");
});
add("cancel-everything", "… or everything; SwarmRecord.cancelled: the reason, when the whole run was cancelled.", async () => {
  const r = new Rig();
  const s = start(r, "coordinator", async (ctx) => { child(ctx, "reader", aborted); child(ctx, "explorer", aborted); await aborted(ctx); });
  await r.clock.advance(10); r.swarm.cancel("the person stopped it");
  const p = await s.finish();
  eq(p.record.agents.map((a) => [a.status, a.reason]), [1, 2, 3].map(() => ["stopped", "the person stopped it"]), "the agents");
  eq([p.record.cancelled, p.at], ["the person stopped it", T0 + 10], "cancelled, and when run resolved");
});
add("cancel-signal", "A cancelled agent: its signal is aborted with the reason.", async () => {
  const r = new Rig(); let c: AgentContext | null = null;
  const s = start(r, "reader", async (ctx) => { c = ctx; await aborted(ctx); });
  await r.clock.advance(10); r.swarm.cancel("why not");
  eq([c!.signal.aborted, c!.signal.reason], [true, "why not"], "the signal right after cancel");
  await s.finish();
});
add("cancel-reason-cut", "The reason is a text for a person, cut to 200 characters.", async () => {
  const r = new Rig();
  const s = start(r, "reader", aborted);
  await r.clock.advance(10); r.swarm.cancel(MEGA);
  const p = await s.finish();
  ok(p.outcome.status === "stopped" && p.outcome.reason.length === 200 && p.record.cancelled?.length === 200, "a reason of 200 characters in the outcome and the record", [p.outcome, p.record.cancelled?.length]);
});
add("cancel-ended", "Cancelling an agent that has ended does nothing.", async () => {
  const r = new Rig();
  await through(r, "coordinator", async (ctx) => {
    await ctx.join([child(ctx, "reader", idle)]);
    const before = JSON.stringify([r.events, r.swarm.record()]);
    r.swarm.cancel("too late", "a0.1");
    await r.clock.sleep(60);
    eq(JSON.stringify([r.events, r.swarm.record()]), before, "the events and the record after cancelling an ended child");
  });
});
add("cancel-after-run", "Cancelling an agent that has ended does nothing: nor does cancelling a run that is over.", async () => {
  const r = new Rig();
  await through(r, "reader", idle);
  const before = JSON.stringify([r.events, r.swarm.record()]);
  r.swarm.cancel("too late"); r.swarm.cancel("too late", "a0");
  await r.clock.advance(5_000);
  eq(JSON.stringify([r.events, r.swarm.record()]), before, "the events and the record");
});
add("cancel-unknown", "… or an id that does not exist, does nothing.", async () => {
  const r = new Rig();
  const p = await through(r, "coordinator", async (ctx) => {
    const h = child(ctx, "reader", async (c) => { await r.clock.sleep(20); return c.signal.aborted; });
    for (const id of ["a1", "a0.2", "a0.1.1", "a", "", "a0.", "constructor", "__proto__"]) r.swarm.cancel("nobody", id);
    return [await ctx.join([h]), ctx.signal.aborted];
  });
  eq(p.value, [[{ id: "a0.1", status: "done", result: false }], false], "the child and the root");
});
add("cancel-id-is-not-a-prefix", "cancels that agent and all its descendants: a0.1 is not an ancestor of a0.10.", async () => {
  const r = new Rig();
  const p = await through(r, "coordinator", async (ctx) => {
    const hs = Array.from({ length: 10 }, () => child(ctx, "reader", () => r.clock.sleep(20), { steps: 1 }));
    await r.clock.sleep(5); r.swarm.cancel("one", "a0.1");
    return (await ctx.join(hs)).filter((o) => o.status !== "done").map((o) => o.id);
  });
  eq(p.value, ["a0.1"], "the children that were stopped");
});
add("cancel-first-cause", "The reason is that cause: a second cancel does not change it.", async () => {
  const r = new Rig(); let c: AgentContext | null = null;
  const s = start(r, "reader", async (ctx) => { c = ctx; await aborted(ctx); await r.clock.sleep(20); });
  await r.clock.advance(10); r.swarm.cancel("first", "a0"); await r.clock.advance(5); r.swarm.cancel("second", "a0");
  const o = (await s.finish()).outcome;
  eq([o.status, "reason" in o && o.reason, c!.signal.reason], ["stopped", "first", "first"], "the status, its reason, the signal's reason");
}, "A signal can be aborted once, so the first cause is the one its reason names; the outcome says the same.");
add("cancel-grace-not-restarted", "A task that has not settled graceMs after its agent was cancelled is abandoned: a second cancel does not give more time.", async () => {
  const r = new Rig();
  const s = start(r, "reader", never);
  await r.clock.advance(10); r.swarm.cancel("first"); await r.clock.advance(40); r.swarm.cancel("second");
  eq((await s.finish()).at, T0 + 60, "when run resolved");
});
add("cancel-refusals", "step, charge and observe return their refusal; spawn is refused with cancelled.", async () => {
  const r = new Rig(); let got: unknown;
  const p = await play(r, "explorer", async (ctx) => { await r.clock.sleep(5); r.swarm.cancel("stop"); got = [ctx.step("s"), ctx.charge({ tokens: 1 }), ctx.charge({}), ctx.observe("k", "v"), ctx.spawn({ role: "reader", goal: "g", budget: { steps: 1 }, task: idle })]; });
  eq(got, [false, false, false, "refused", null], "the answers");
  eq([p.record.refusals.map((x) => x.reason), byId(p.record, "a0").spent, r.swarm.observations(), r.kinds("step").length], [["cancelled"], { steps: 0, modelCalls: 0, tokens: 0 }, [], 0], "what they left behind");
});
add("cancel-frame-wait", "Its wait for a frame is rejected with a SwarmCancelled error.", async () => {
  const r = new Rig({ limits: { concurrency: 1 } }); const log: unknown[] = [];
  await through(r, "coordinator", async (ctx) => {
    const a = child(ctx, "explorer", (c) => r.frames.use(c, () => r.clock.sleep(100)));
    const b = child(ctx, "explorer", async (c) => { const e = await errorOf(() => r.frames.use(c, async () => { log.push("got a frame"); })); log.push(e instanceof SwarmCancelled, r.clock.t); });
    const d = child(ctx, "explorer", (c) => r.frames.use(c, async () => { log.push(c.id, r.clock.t); }));
    await r.clock.sleep(10); r.swarm.cancel("stop", b.id);
    await ctx.join<unknown>([a, b, d]);
  });
  eq(log, [true, T0 + 10, "a0.3", T0 + 100], "the rejection at once, then the next in the queue");
});
add("cancel-lane-wait", "Its wait for a lane is rejected with a SwarmCancelled error.", async () => {
  const r = new Rig(); const log: unknown[] = [];
  await through(r, "coordinator", async (ctx) => {
    const hs = [1, 2, 3].map((n) => child(ctx, "reader", async (c) => { const e = await errorOf(() => c.exclusive("l", async () => { log.push(`in ${n} ${r.clock.t - T0}`); await r.clock.sleep(20); })); if (e) log.push(`${n} ${e instanceof SwarmCancelled} ${r.clock.t - T0}`); }));
    await r.clock.sleep(10); r.swarm.cancel("stop", hs[1].id);
    await ctx.join(hs);
  });
  eq(log, ["in 1 0", "2 true 10", "in 3 20"], "who was inside, and the one cancelled while waiting");
});
add("cancel-then-frame", "A cancelled agent's wait for a frame or a lane is rejected with a SwarmCancelled error, also one that begins after it was cancelled.", async () => {
  const r = new Rig(); const log: unknown[] = [];
  await play(r, "explorer", async (ctx) => {
    await r.clock.sleep(5); r.swarm.cancel("stop");
    log.push((await errorOf(() => r.frames.use(ctx, async () => { log.push("frame"); }))) instanceof SwarmCancelled);
    log.push((await errorOf(() => ctx.exclusive("l", async () => { log.push("lane"); }))) instanceof SwarmCancelled);
  });
  eq(log, [true, true], "both asked after the cancel, and nothing run");
}, "'It is treated as cancelled from then on' and 'its wait … is rejected' read as covering a wait that begins later.");

// ── Grace and abandoned tasks ──

add("grace-returned-in-time", "A task that still returned within the grace period is not abandoned.", async () => {
  const r = new Rig();
  const s = start(r, "reader", async (ctx) => { await aborted(ctx); await r.clock.sleep(49); return "just"; });
  await r.clock.advance(10); r.swarm.cancel("stop");
  const p = await s.finish();
  eq([p.outcome, p.at], [{ id: "a0", status: "stopped", reason: "stop", result: "just" }, T0 + 59], "the outcome and when");
});
add("grace-abandoned", "A task that has not settled graceMs after its agent was cancelled is abandoned: stopped with the reason no end in time.", async () => {
  const r = new Rig();
  const s = start(r, "reader", never);
  await r.clock.advance(10); r.swarm.cancel("stop"); await r.clock.advance(49);
  eq([r.agent("a0").status, s.box.ended], ["running", null], "one millisecond before the grace period ends");
  await r.clock.advance(1);
  eq([r.agent("a0").status, r.agent("a0").reason, r.agent("a0").endedAt], ["stopped", "no end in time", T0 + 60], "at its end");
  const o = (await s.finish()).outcome;
  ok(o.status === "stopped" && o.reason === "no end in time" && o.result === undefined, "stopped, no end in time, no result", o);
});
for (const way of ["returns", "throws"] as const) {
  add(`grace-late-${way}`, "… and whatever it returns or throws later is ignored and recorded nowhere.", async () => {
    const r = new Rig();
    const p = await through(r, "coordinator", async (ctx) => {
      const h = child(ctx, "explorer", async (c) => { await r.clock.sleep(200); c.step("late"); c.observe("late", "late"); if (way === "throws") throw new Error("late"); return "late"; });
      await r.clock.sleep(5); r.swarm.cancel("stop", h.id);
      const [o] = await ctx.join([h]);
      const before = JSON.stringify([r.events, r.swarm.record(), r.swarm.observations()]);
      await r.clock.sleep(300);
      eq(JSON.stringify([r.events, r.swarm.record(), r.swarm.observations()]), before, "events, record and observations after the late end");
      return [o.status, (await ctx.join([h]))[0]];
    });
    const again = p.value[1] as AgentOutcome<string>;
    ok(p.value[0] === "stopped" && again.status === "stopped" && again.result === undefined, "the same outcome, without a late result", p.value);
  });
}
add("grace-after-run", "… recorded nowhere: also when it ends after run has resolved.", async () => {
  const r = new Rig();
  const p = await play(r, "explorer", async (ctx) => { await r.clock.sleep(3_000); ctx.step("late"); ctx.charge({ tokens: 1 }); ctx.observe("k", "v"); throw new Error("late"); });
  eq([p.outcome.status, p.at], ["stopped", r.latest], "the run");
  const before = JSON.stringify([r.events, r.swarm.record(), r.swarm.observations()]);
  await r.clock.advance(5_000);
  eq(JSON.stringify([r.events, r.swarm.record(), r.swarm.observations()]), before, "everything after the late end");
});
add("grace-frame-revoked", "A frame it holds is revoked (disposed of, never handed to another agent).", async () => {
  const r = new Rig({ limits: { concurrency: 1 } });
  const p = await through(r, "coordinator", async (ctx) => {
    const a = child<unknown>(ctx, "explorer", (c) => r.frames.use(c, never));
    const b = child(ctx, "explorer", (c) => r.frames.use(c, async (f) => [f.n, r.clock.t - T0]));
    await r.clock.sleep(10); r.swarm.cancel("stop", a.id); await r.clock.sleep(36);
    const before = r.frames.made.map((f) => f.disposed);
    const out = await ctx.join([a, b]);
    return [before, out[1], r.frames.made.map((f) => f.disposed)];
  });
  eq(p.value, [[0], { id: "a0.2", status: "done", result: [1, 47] }, [1, 0]], "frames disposed of before, the next agent's frame and time, frames disposed of after");
  eq([r.frames.faults, r.frames.calls.length], [[], 2], "frames given wrongly, and calls of create");
});
add("grace-frame-late-settle", "… never handed to another agent, also when the abandoned task lets go of it later.", async () => {
  const r = new Rig({ limits: { concurrency: 1 } });
  await through(r, "coordinator", async (ctx) => {
    const a = child(ctx, "explorer", (c) => r.frames.use(c, () => r.clock.sleep(100)));
    await r.clock.sleep(10); r.swarm.cancel("stop", a.id);
    // The abandoned use ends at 100, while the second agent holds its frame and two more wait.
    const hs = [1, 2, 3].map(() => child(ctx, "explorer", (c) => r.frames.use(c, () => r.clock.sleep(60))));
    await ctx.join(hs);
  });
  eq([r.frames.faults, r.frames.mostInUse, r.frames.made.map((f) => f.disposed)], [[], 1, [1, 1]], "frames given wrongly, the most in use, times each was disposed of");
});
add("grace-lane-released", "… its lanes are released.", async () => {
  const r = new Rig(); const log: string[] = [];
  await through(r, "coordinator", async (ctx) => {
    const a = child(ctx, "reader", (c) => c.exclusive("l", () => r.clock.sleep(100)));
    const hs = [2, 3].map((n) => child(ctx, "reader", (c) => c.exclusive("l", async () => { log.push(`${n} in ${r.clock.t - T0}`); await r.clock.sleep(60); log.push(`${n} out ${r.clock.t - T0}`); })));
    await r.clock.sleep(10); r.swarm.cancel("stop", a.id);
    await ctx.join(hs);
  });
  eq(log, ["2 in 47", "2 out 107", "3 in 107", "3 out 167"], "the lane after its agent was abandoned (the abandoned use ends at 100)");
});
add("grace-zero", "graceMs 0: a task that has not settled by then is abandoned, and run still resolves at the deadline.", async () => {
  const r = new Rig({ limits: { graceMs: 0 } });
  const p = await play(r, "coordinator", async (ctx) => { child(ctx, "reader", never); await never(); });
  eq([p.at, p.record.agents.map((a) => a.status)], [T0 + 1_000, ["stopped", "stopped"]], "when run resolved, and the agents");
});

// ── Frames ──

add("frames-lazy", "Frames are made when first needed.", async () => {
  const r = new Rig();
  await through(r, "coordinator", async (ctx) => { await ctx.join([child(ctx, "explorer", idle)]); });
  eq(r.frames.calls, [], "calls of create when nobody asked for a frame");
});
add("frames-reused", "Frames are made when first needed and reused.", async () => {
  const r = new Rig();
  await through(r, "explorer", async (ctx) => { for (let i = 0; i < 5; i += 1) await r.frames.use(ctx, () => r.clock.sleep(1)); });
  eq([r.frames.calls, r.frames.made.map((f) => f.disposed)], [[0], [1]], "calls of create for five uses in a row, and disposals");
});
add("frames-index", "create is called with 0, 1, ….", async () => {
  const r = new Rig({ limits: { concurrency: 3 } });
  await through(r, "coordinator", async (ctx) => { await ctx.join([1, 2, 3, 4, 5].map(() => child(ctx, "explorer", (c) => r.frames.use(c, () => r.clock.sleep(10)), { steps: 1 }))); });
  eq([r.frames.calls, r.frames.mostInUse, r.frames.faults], [[0, 1, 2], 3, []], "the indexes, the most in use, frames given wrongly");
});
add("frames-value", "ctx.withFrame(fn) runs fn with a frame and resolves with what fn gives.", async () => {
  const r = new Rig();
  eq((await through(r, "verifier", (ctx) => ctx.withFrame(async (f) => [(f as Frame).n, "seen"]))).value, [0, "seen"], "the value");
});
add("frames-order", "Agents get frames in the order they asked.", async () => {
  const r = new Rig({ limits: { concurrency: 1 } }); const order: string[] = [];
  await through(r, "coordinator", async (ctx) => { await ctx.join([4, 2, 3, 1].map((ms) => child(ctx, "explorer", async (c) => { await r.clock.sleep(ms); await r.frames.use(c, async () => { order.push(`${c.id} ${r.clock.t - T0}`); await r.clock.sleep(10); }); }))); });
  eq(order, ["a0.4 1", "a0.2 11", "a0.3 21", "a0.1 31"], "who got the frame, and when");
});
add("frames-concurrency", "At most concurrency frames are in use at once.", async () => {
  const r = new Rig({ limits: { concurrency: 2 } }); const order: string[] = [];
  await through(r, "coordinator", async (ctx) => { await ctx.join([30, 10, 20, 10, 5].map((ms) => child(ctx, "explorer", (c) => r.frames.use(c, async () => { order.push(`${c.id} ${r.clock.t - T0}`); await r.clock.sleep(ms); })))); });
  eq(order, ["a0.1 0", "a0.2 0", "a0.3 10", "a0.4 30", "a0.5 30"].sort(), "who got a frame, and when");
  eq([r.frames.mostInUse, r.frames.calls.length, r.frames.faults], [2, 2, []], "the most in use, calls of create, frames given wrongly");
});
add("frames-slow-create", "create is never called more than concurrency times for frames that are alive at once, also while one is being made.", async () => {
  const r = new Rig({ limits: { concurrency: 1 } });
  r.frames.instead = () => r.clock.sleep(15);
  const at: number[] = [];
  await through(r, "coordinator", async (ctx) => { await ctx.join([1, 2, 3].map(() => child(ctx, "explorer", (c) => r.frames.use(c, async () => { at.push(r.clock.t - T0); await r.clock.sleep(10); })))); });
  eq([r.frames.calls, at], [[0], [15, 25, 35]], "calls of create, and when each got the frame");
});
add("frames-back-on-throw", "… gives the frame back when fn settles: also when it rejects, and withFrame rejects with that error.", async () => {
  const r = new Rig({ limits: { concurrency: 1 } }); const boom = new Error("boom");
  const p = await through(r, "explorer", async (ctx) => [(await errorOf(() => r.frames.use(ctx, async () => { throw boom; }))) === boom, (await errorOf(() => ctx.withFrame((() => { throw boom; }) as never))) === boom, await r.frames.use(ctx, async (f) => f.n)]);
  eq([p.value, r.frames.calls.length], [[true, true, 0], 1], "the same error twice, then the same frame; calls of create");
});
for (const way of ["rejects", "throws"] as const) {
  add(`frames-create-${way}`, "create rejecting: that agent's withFrame rejects with the same error, the slot is free again, and the next agent in the queue is tried.", async () => {
    const r = new Rig({ limits: { concurrency: 1 } }); const boom = new Error("no frame today"); const log: number[] = []; const met: unknown[] = [];
    r.frames.instead = (n) => { if (n !== 0) return; if (way === "throws") throw boom; return Promise.reject(boom); };
    await through(r, "coordinator", async (ctx) => { await ctx.join([1, 2, 3].map((n) => child(ctx, "explorer", async (c) => { const e = await errorOf(() => r.frames.use(c, async () => { log.push(n); await r.clock.sleep(5); })); if (e) met.push([n, e === boom ? "the same error" : e]); }))); });
    eq([log, met], [[2, 3], [[1, "the same error"]]], "who got the frame in turn, and who met an error");
    eq([r.frames.made.length, r.frames.faults], [1, []], "frames made, and given wrongly");
  });
}
add("frames-create-fails-always", "create rejecting: … the next agent in the queue is tried. Nobody waits for a frame that cannot be made.", async () => {
  const r = new Rig({ limits: { concurrency: 2 } });
  r.frames.instead = () => Promise.reject(new Error("none"));
  const p = await through(r, "coordinator", async (ctx) => (await ctx.join([1, 2, 3, 4, 5].map(() => child(ctx, "explorer", (c) => r.frames.use(c, idle))))).map((o) => "reason" in o && o.reason));
  eq([p.value, p.at], [[1, 2, 3, 4, 5].map(() => "failed: none"), T0], "the reasons, and when it was over");
});
add("frames-disposed-at-end", "When the root has ended, every frame is disposed of.", async () => {
  const r = new Rig({ limits: { concurrency: 3 } });
  const s = start(r, "coordinator", async (ctx) => { await ctx.join([1, 2, 3].map(() => child(ctx, "explorer", (c) => r.frames.use(c, () => r.clock.sleep(5))))); await r.clock.sleep(20); });
  await r.clock.advance(20);
  eq(r.frames.made.map((f) => f.disposed), [0, 0, 0], "disposals while the root still runs");
  await s.finish();
  eq(r.frames.made.map((f) => f.disposed), [1, 1, 1], "disposals after it ended");
});
add("frames-late-create", "When the root has ended, every frame is disposed of: also one that was still being made when its agent was stopped.", async () => {
  const r = new Rig(); let e: unknown;
  r.frames.instead = () => r.clock.sleep(3_000);
  const p = await play(r, "explorer", async (ctx) => { e = await errorOf(() => r.frames.use(ctx, idle)); });
  ok(e instanceof SwarmCancelled, "a SwarmCancelled error for the one who waited", e);
  eq([p.outcome.status, p.at], ["stopped", T0 + 1_000], "the outcome, and when run resolved");
  await r.clock.advance(5_000);
  eq(r.frames.made.map((f) => f.disposed), [1], "disposals of the frame that came late");
});
add("frames-late-create-alive", "create is never called more than concurrency times for frames that are alive at once: a frame that comes after its agent was stopped counts.", async () => {
  const r = new Rig({ limits: { concurrency: 1 } }); let most = 0;
  r.frames.instead = () => r.clock.sleep(30);
  r.clock.quiet = () => { most = Math.max(most, r.frames.alive().length); };
  await through(r, "coordinator", async (ctx) => {
    const a = child(ctx, "explorer", (c) => r.frames.use(c, idle));
    await r.clock.sleep(10); r.swarm.cancel("stop", a.id);
    eq((await ctx.join([child(ctx, "explorer", (c) => r.frames.use(c, () => r.clock.sleep(50)))])).map((o) => o.status), ["done"], "the next agent");
  });
  eq([most, r.frames.alive().length, r.frames.faults], [1, 0, []], "the most frames alive at once, alive at the end, given wrongly");
});
add("frames-create-never", "No task keeps run from resolving: a frame that never comes ends with the wait for it.", async () => {
  const r = new Rig({ limits: { concurrency: 1 } });
  r.frames.instead = () => never();
  const p = await play(r, "coordinator", async (ctx) => { await ctx.join([1, 2].map(() => child(ctx, "explorer", (c) => r.frames.use(c, idle)))); });
  eq([p.at <= r.latest, p.record.agents.map((a) => a.status)], [true, ["stopped", "stopped", "stopped"]], "run in time, and the agents");
});
for (const way of ["throws", "rejects", "never settles"] as const) {
  add(`frames-dispose-${way.replace(" ", "-")}`, "run resolves when the root has ended; every frame is disposed of.", async () => {
    const r = new Rig();
    r.frames.onDispose = (f) => { if (f.n !== 0) return; if (way === "throws") throw new Error("stuck"); return way === "rejects" ? Promise.reject(new Error("stuck")) : never(); };
    const p = await through(r, "coordinator", async (ctx) => { await ctx.join([1, 2].map(() => child(ctx, "explorer", (c) => r.frames.use(c, () => r.clock.sleep(5))))); return "ok"; });
    eq([p.value, r.frames.made.map((f) => f.disposed)], ["ok", [1, 1]], "the result, and disposals of both frames");
  }, `A dispose that ${way} changes neither the outcome nor the disposal of the other frames ('run resolves when the root has ended').`);
}
add("frames-wait-and-held", "frameWaitMs, frameHeldMs: milliseconds it waited for frames, and held them.", async () => {
  const r = new Rig({ limits: { concurrency: 1 } });
  const p = await through(r, "coordinator", async (ctx) => { await ctx.join([1, 2].map(() => child(ctx, "explorer", async (c) => { await r.frames.use(c, () => r.clock.sleep(20)); await r.clock.sleep(50); await r.frames.use(c, () => r.clock.sleep(3)); }))); });
  // 1: 0-20, 70-73. 2: waits 0-20, 20-40, then 90-93.
  eq(["a0.1", "a0.2"].map((id) => [byId(p.record, id).frameWaitMs, byId(p.record, id).frameHeldMs]), [[0, 23], [20, 23]], "what each waited and held");
});
add("frames-events", "frame_wait when an agent does not get a frame at once (also while one is being made for it), frame when it gets one (with the time it waited), frame_released.", async () => {
  const r = new Rig({ limits: { concurrency: 1 } });
  await through(r, "coordinator", async (ctx) => { await ctx.join([1, 2].map(() => child(ctx, "explorer", (c) => r.frames.use(c, () => r.clock.sleep(20))))); });
  const of = (id: string) => r.events.filter((e) => e.agentId === id && e.kind.startsWith("frame")).map((e) => [e.kind, e.t - T0]);
  eq([of("a0.1"), of("a0.2")], [[["frame_wait", 0], ["frame", 0], ["frame_released", 20]], [["frame_wait", 0], ["frame", 20], ["frame_released", 40]]], "the frame events of both");
  const got = r.kinds("frame", "a0.2")[0];
  ok(got.durationMs === 20 || Object.values(got.data ?? {}).includes(20), "the 20 ms it waited in the event", got);
});

// ── Misuse ──

const misused = async (r: Rig, role: AgentRole, act: (ctx: AgentContext) => Promise<unknown>) => {
  const p = await through(r, role, async (ctx) => errorOf(() => act(ctx)));
  ok(p.value instanceof SwarmMisuse && p.value instanceof Error, "a SwarmMisuse error", p.value);
};
const S_MISUSE = "Misuse throws a SwarmMisuse error inside the task";
add("misuse-role", `${S_MISUSE}: withFrame by a role without frame.`, async () => {
  for (const role of ["coordinator", "planner", "reader"] as const) { const r = new Rig(); await misused(r, role, (ctx) => ctx.withFrame(idle)); eq(r.frames.calls.length, 0, "calls of create"); }
});
add("misuse-second-frame", `${S_MISUSE}: withFrame while this agent already holds a frame.`, async () => {
  const r = new Rig();
  await misused(r, "explorer", (ctx) => ctx.withFrame(() => ctx.withFrame(idle)));
  eq([r.frames.calls.length, r.frames.made.map((f) => f.disposed)], [1, [1]], "calls of create, and disposals");
});
add("misuse-join-frame", `${S_MISUSE}: join while it holds a frame.`, async () => {
  const r = new Rig({ limits: { concurrency: 1 } });
  await misused(r, "explorer", async (ctx) => { const h = child(ctx, "explorer", (c) => c.withFrame(idle)); await ctx.withFrame(() => ctx.join([h])); });
});
add("misuse-join-lane", `${S_MISUSE}: join while it holds a lane.`, async () => {
  const r = new Rig();
  await misused(r, "explorer", async (ctx) => { const h = child(ctx, "reader", (c) => c.exclusive("l", idle)); await ctx.exclusive("l", () => ctx.join([h])); });
});
add("misuse-no-provider", `${S_MISUSE}: withFrame with no provider.`, async () => { await misused(new Rig({ frames: null }), "explorer", (ctx) => ctx.withFrame(idle)); });
add("misuse-fails-task", "… which then fails or handles it.", async () => {
  const o = (await play(new Rig(), "reader", async (ctx) => { await ctx.withFrame(idle); })).outcome;
  ok(o.status === "failed" && o.reason.startsWith("failed: "), "a failed agent", o);
});
add("misuse-handled-goes-on", "… fails or handles it: the frame it holds is still its own, and join works once it is given back.", async () => {
  const r = new Rig({ limits: { concurrency: 1 } });
  const p = await through(r, "explorer", async (ctx) => {
    const h = child(ctx, "explorer", (c) => r.frames.use(c, async () => "after"));
    const n = await r.frames.use(ctx, async (f) => { await errorOf(() => ctx.withFrame(idle)); await errorOf(() => ctx.join([h])); await r.clock.sleep(5); return f.holder; });
    return [n, (await ctx.join([h]))[0]];
  });
  eq([p.value, r.frames.faults], [["a0", { id: "a0.1", status: "done", result: "after" }], []], "the holder, the child's outcome, frames given wrongly");
});

// ── Lanes ──

add("lane-order", "At most one agent is inside a lane of a given name at a time, in the order they asked.", async () => {
  const r = new Rig(); const log: string[] = [];
  await through(r, "coordinator", async (ctx) => { await ctx.join([3, 1, 2].map((ms) => child(ctx, "reader", async (c) => { await r.clock.sleep(ms); await c.exclusive("version", async () => { log.push(`+${c.id} ${r.clock.t - T0}`); await r.clock.sleep(10); log.push(`-${c.id}`); }); }))); });
  eq(log, ["+a0.2 1", "-a0.2", "+a0.3 11", "-a0.3", "+a0.1 21", "-a0.1"], "who was inside, and when");
});
add("lane-names", "… a lane of a given name: another name is another lane, whatever the name.", async () => {
  const r = new Rig(); const at: number[] = [];
  const names = ["a", "b", "", "constructor", "__proto__", "toString"];
  await through(r, "coordinator", async (ctx) => { await ctx.join(names.map((n) => child(ctx, "reader", (c) => c.exclusive(n, async () => { at.push(r.clock.t - T0); await r.clock.sleep(10); }), { steps: 1 }))); });
  eq(at, names.map(() => 0), "when each got its lane");
});
add("lane-value-and-throw", "A lane is released when fn settles; exclusive gives what fn gives.", async () => {
  const boom = new Error("boom");
  const p = await through(new Rig(), "reader", async (ctx) => [await ctx.exclusive("l", async () => 4), (await errorOf(() => ctx.exclusive("l", async () => { throw boom; }))) === boom, (await errorOf(() => ctx.exclusive("l", (() => { throw boom; }) as never))) === boom, await ctx.exclusive("l", async () => 5)]);
  eq(p.value, [4, true, true, 5], "a value, a rejection, a throw, and the lane still there");
});
add("lane-any-role", "ctx.exclusive(lane, fn): any role may.", async () => {
  for (const role of Object.keys(ROLE_PROFILES) as AgentRole[]) eq((await through(new Rig(), role, (ctx) => ctx.exclusive("l", async () => role))).value, role, "the value");
}, "ROLE_PROFILES names frame, models and spawn, and the brief restricts lanes for no role.");

// ── Observations ──

add("observe-first-same", "The first value for a key stays; the same value again adds the agent to agents (once).", async () => {
  const r = new Rig();
  const p = await through(r, "coordinator", async (ctx) => { const a = [ctx.observe("k", "v"), ctx.observe("k", "v")]; const t = async (c: AgentContext) => [c.observe("k", "v"), c.observe("k", "v")]; return [a, ...(await ctx.join([child(ctx, "reader", t), child(ctx, "reader", t)])).map((o) => "result" in o && o.result)]; });
  eq(p.value, [["first", "same"], ["same", "same"], ["same", "same"]], "the answers");
  eq([r.swarm.observations(), p.record.conflicts, r.kinds("conflict").length], [[{ key: "k", value: "v", agents: ["a0", "a0.1", "a0.2"] }], [], 0], "the board, and no conflict");
});
add("observe-conflict", "A different value is a conflict: recorded with both sources, and a conflict event. The first value is never replaced.", async () => {
  const r = new Rig();
  const p = await through(r, "coordinator", async (ctx) => { ctx.observe("p/s/1", "Save"); await r.clock.sleep(5); return ctx.join([child(ctx, "verifier", async (c) => c.observe("p/s/1", "Keep"))]); });
  eq(p.value, [{ id: "a0.1", status: "done", result: "conflict" }], "the answer");
  eq(p.record.conflicts, [{ key: "p/s/1", first: { agentId: "a0", value: "Save" }, second: { agentId: "a0.1", value: "Keep" }, at: T0 + 5 }], "the conflicts");
  eq(r.swarm.observations(), [{ key: "p/s/1", value: "Save", agents: ["a0"] }], "the board");
  eq(r.kinds("conflict").map((e) => [e.agentId, e.label, e.t]), [["a0.1", "p/s/1", T0 + 5]], "the events");
});
add("observe-conflict-once", "… recorded once for each (key, other value).", async () => {
  const r = new Rig();
  const p = await through(r, "coordinator", async (ctx) => { ctx.observe("k", "1"); const t = (v: string) => async (c: AgentContext) => [c.observe("k", v), c.observe("k", v)]; return (await ctx.join([child(ctx, "reader", t("2")), child(ctx, "reader", t("2")), child(ctx, "reader", t("3"))])).map((o) => "result" in o && o.result); });
  eq(p.value, [1, 2, 3].map(() => ["conflict", "conflict"]), "the answers");
  eq(p.record.conflicts.map((c) => [c.first, c.second]), [["a0.1", "2"], ["a0.3", "3"]].map(([agentId, value]) => [{ agentId: "a0", value: "1" }, { agentId, value }]), "the conflicts");
  eq(r.kinds("conflict").length, 2, "conflict events");
});
add("observe-conflict-first-returns", "The first value is never replaced: after a conflict the first is still the same and the other still a conflict.", async () => {
  const r = new Rig();
  eq((await through(r, "reader", async (ctx) => [ctx.observe("k", "1"), ctx.observe("k", "2"), ctx.observe("k", "1"), ctx.observe("k", "2")])).value, ["first", "conflict", "same", "conflict"], "the answers");
  eq(r.swarm.observations(), [{ key: "k", value: "1", agents: ["a0"] }], "the board");
});
add("observe-keys-apart", "… recorded once for each (key, other value): two pairs are never taken for one.", async () => {
  const p = await through(new Rig(), "reader", async (ctx) => { for (const sep of ["|", ":", "/", ",", " ", "\n", "\t", "\0", "::", "=", "→", '","', "\u001f"]) { ctx.observe(`a${sep}b`, "-"); ctx.observe("a", "-"); ctx.observe(`a${sep}b`, "c"); ctx.observe("a", `b${sep}c`); } });
  eq(p.record.conflicts.length, 26, "conflicts for 13 separators, two each");
});
add("observe-odd-keys", "The first value for a key stays: also for keys that JavaScript objects already have.", async () => {
  const keys = ["__proto__", "constructor", "toString", "hasOwnProperty", "", "1", "0"];
  const r = new Rig();
  eq((await through(r, "reader", async (ctx) => keys.map((k) => [ctx.observe(k, "v"), ctx.observe(k, "v"), ctx.observe(k, "w")]))).value, keys.map(() => ["first", "same", "conflict"]), "the answers");
  eq(r.swarm.observations().map((o) => o.key), keys, "the keys, in the order they first appeared");
});
add("observe-order", "swarm.observations(): in the order keys first appeared.", async () => {
  const r = new Rig();
  await through(r, "reader", async (ctx) => { for (const k of ["z", "a", "m", "a", "z", "b"]) ctx.observe(k, "1"); });
  eq(r.swarm.observations().map((o) => o.key), ["z", "a", "m", "b"], "the keys");
});
add("observe-lengths", "A key over 200 characters, a value over 2,000 are refused and recorded nowhere.", async () => {
  const r = new Rig(); const k = (n: number) => "k".repeat(n); const v = (n: number) => "v".repeat(n);
  const p = await through(r, "reader", async (ctx) => [ctx.observe(k(200), v(2_000)), ctx.observe(k(201), "v"), ctx.observe("k", v(2_001)), ctx.observe(MEGA, MEGA), ctx.observe(k(200), v(2_001))]);
  eq(p.value, ["first", "refused", "refused", "refused", "refused"], "the answers");
  eq([r.swarm.observations(), p.record.conflicts], [[{ key: k(200), value: v(2_000), agents: ["a0"] }], []], "the board and the conflicts");
});
add("observe-wrong-kinds", "… and anything that is not a string are refused and recorded nowhere.", async () => {
  const r = new Rig(); const bad: unknown[] = [undefined, null, 1, NaN, true, {}, [], ["a"], Symbol("s"), () => "a", BigInt(10), { toString: () => "a", length: 1 }, { get length(): number { throw new Error("read"); } }];
  const p = await through(r, "reader", async (ctx) => [...bad.map((b) => ctx.observe(wrong(b), "v")), ...bad.map((b) => ctx.observe("k", wrong(b)))]);
  eq(p.value, [...bad, ...bad].map(() => "refused"), "the answers");
  eq([r.swarm.observations(), r.events.filter((e) => e.kind === "conflict").length], [[], 0], "the board and conflict events");
});
add("observe-ended", "So is an observation by an agent that was cancelled or has ended.", async () => { await withEnded("explorer", {}, (r, c) => { eq(c.observe("k", "v"), "refused", "the answer"); eq(r.swarm.observations(), [], "the board"); }); });

// ── planHandoff ──

const LIM: SwarmLimits = { ...BASE, concurrency: 4, maxAgents: 12 };
const items = (...n: unknown[]) => n.map((e, i) => ({ key: `i${i}`, estimateSteps: e as number }));
const hand = (o: Partial<HandoffInput> & { est: unknown[] }): HandoffInput => { const { est, ...rest } = o; return { items: items(...est), remaining: { steps: 1_000, modelCalls: 100, tokens: 10_000, wallClockMs: 777 }, depth: 0, role: "coordinator", limits: LIM, agents: 1, ...rest }; };
/** A plan by keys: what is kept, each gift's keys, the backlog, and why. */
const shape = (i: HandoffInput) => { const p = planHandoff(i); return [p.keep.map((x) => x.key).join(), p.give.map((g) => g.items.map((x) => x.key).join()), p.backlog.map((x) => x.key).join(), p.why]; };
add("handoff-nothing-to-split", "Everything is kept when there are fewer than two items: nothing to split.", () => {
  eq([shape(hand({ est: [] })), shape(hand({ est: [500] }))], [["", [], "", "nothing to split"], ["i0", [], "", "nothing to split"]], "no item and one item");
});
add("handoff-role", "Everything is kept when the role may not spawn: this role does not spawn.", () => {
  for (const role of ["verifier", "reader"] as const) eq(shape(hand({ est: [30, 30], role })), ["i0,i1", [], "", "this role does not spawn"], role);
  for (const role of ["coordinator", "explorer", "planner"] as const) eq(shape(hand({ est: [30, 30], role })), ["i0", ["i1"], "", "split"], role);
});
add("handoff-depth", "… when a child would be deeper than maxDepth: depth limit.", () => {
  eq([shape(hand({ est: [30, 30], depth: 2 })), shape(hand({ est: [30, 30], depth: 3 }))], [["i0", ["i1"], "", "split"], ["i0,i1", [], "", "depth limit"]], "a child at the last depth, and one deeper");
});
add("handoff-agents", "… when the run has maxAgents already: agent limit.", () => {
  eq([shape(hand({ est: [30, 30], agents: 11 })), shape(hand({ est: [30, 30], agents: 12 }))], [["i0", ["i1"], "", "split"], ["i0,i1", [], "", "agent limit"]], "one slot left, and none");
});
add("handoff-groups", "A group is closed as soon as its estimates add up to at least minStepsPerAgent.", () => {
  eq(shape(hand({ est: [5, 10, 10, 19, 1, 25, 20] })), ["i0", ["i1,i2", "i3,i4", "i5", "i6"], "", "split"], "groups with the default of 20");
});
add("handoff-min-given", "minStepsPerAgent: the smallest estimate worth an agent of its own.", () => {
  eq(shape(hand({ est: [5, 3, 3, 6, 5, 1], minStepsPerAgent: 6 })), ["i0", ["i1,i2", "i3", "i4,i5"], "", "split"], "groups with 6");
});
add("handoff-min-default", "minStepsPerAgent: default 20.", () => {
  eq([shape(hand({ est: [5, 20] })), shape(hand({ est: [5, 19] }))], [["i0", ["i1"], "", "split"], ["i0,i1", [], "", "nothing worth an agent of its own"]], "20 and 19");
});
add("handoff-last-joins", "A last group that stays below it joins the group before it.", () => {
  const i = hand({ est: [5, 20, 20, 3, 4] });
  eq(shape(i), ["i0", ["i1", "i2,i3,i4"], "", "split"], "the groups");
  eq(planHandoff(i).give.map((g) => g.budget.steps), [30, 41], "their steps (27 times 1.5, rounded up)");
});
add("handoff-last-kept", "… or, when there is none, is kept by the agent: nothing worth an agent of its own.", () => {
  eq(shape(hand({ est: [50, 5, 5, 5] })), ["i0,i1,i2,i3", [], "", "nothing worth an agent of its own"], "the plan");
});
add("handoff-zero-estimates", "An estimate is a whole number of at least 0.", () => {
  eq(shape(hand({ est: [0, 0, 20, 0] })), ["i0", ["i1,i2,i3"], "", "split"], "the plan");
});
add("handoff-steps", "Its steps are its estimates times 1.5, rounded up.", () => {
  const p = planHandoff(hand({ est: [0, 21, 11, 11], minStepsPerAgent: 21 }));
  eq(p.give.map((g) => g.budget.steps), [32, 33], "21 and 11 + 11 times 1.5");
});
add("handoff-fits-exactly", "What is left for the agent after all gifts so far must still cover its own kept estimates times 1.5, rounded up.", () => {
  const at = (steps: number, est: number[]) => shape(hand({ est, remaining: { steps, modelCalls: 0, tokens: 0, wallClockMs: 1 } }))[3];
  eq([at(45, [10, 20]), at(44, [10, 20])], ["split", "no budget for a split"], "15 kept and 30 given out of 45 and of 44");
  eq([at(34, [1, 21]), at(33, [1, 21])], ["split", "no budget for a split"], "2 kept and 32 given out of 34 and of 33");
});
add("handoff-no-budget", "A group that is not given goes to the backlog; why is the first reason nothing was: no budget for a split.", () => {
  eq(shape(hand({ est: [10, 20, 20, 5], remaining: { steps: 20, modelCalls: 9, tokens: 9, wallClockMs: 9 } })), ["i0", [], "i1,i2,i3", "no budget for a split"], "the plan");
});
add("handoff-budget-so-far", "… after all gifts so far.", () => {
  const at = (steps: number) => shape(hand({ est: [10, 20, 20, 20], remaining: { steps, modelCalls: 0, tokens: 0, wallClockMs: 1 } }));
  eq([at(75), at(74), at(105)], [["i0", ["i1", "i2"], "i3", "split"], ["i0", ["i1"], "i2,i3", "split"], ["i0", ["i1", "i2", "i3"], "", "split"]], "75, 74 and 105 steps");
});
add("handoff-later-group-fits", "A group is given when its budget fits: a smaller group after one that does not fit.", () => {
  eq(shape(hand({ est: [10, 100, 20], remaining: { steps: 60, modelCalls: 0, tokens: 0, wallClockMs: 1 } })), ["i0", ["i2"], "i1", "split"], "the plan");
}, "The rule is stated for each group by itself ('A group is given when …'), so one that does not fit does not end the giving.");
add("handoff-shares", "modelCalls and tokens are the agent's remaining amounts times the group's share of the agent's remaining steps, rounded down.", () => {
  const b = (remaining: AgentBudget, est: number[]) => planHandoff(hand({ est, remaining })).give.map((g) => g.budget);
  eq(b({ steps: 100, modelCalls: 9, tokens: 1_001, wallClockMs: 500 }, [10, 20]), [{ steps: 30, modelCalls: 2, tokens: 300, wallClockMs: 500 }], "30 of 100 steps");
  eq(b({ steps: 100, modelCalls: 100, tokens: 1_000, wallClockMs: 500 }, [10, 20, 20]), [1, 2].map(() => ({ steps: 30, modelCalls: 30, tokens: 300, wallClockMs: 500 })), "two gifts of 30 of 100 steps");
});
add("handoff-shares-exact", "… rounded down: a whole share is not lost to floating point.", () => {
  const p = planHandoff(hand({ est: [1, 19], minStepsPerAgent: 19, remaining: { steps: 100, modelCalls: 100, tokens: 100, wallClockMs: 1 } }));
  eq(p.give[0]?.budget, { steps: 29, modelCalls: 29, tokens: 29, wallClockMs: 1 }, "29 of 100 steps");
});
add("handoff-time", "wallClockMs is the agent's remaining time.", () => {
  eq(planHandoff(hand({ est: [5, 30, 30] })).give.map((g) => g.budget.wallClockMs), [777, 777], "the time of both gifts");
});
add("handoff-slots", "A group is given when there is still an agent slot (maxAgents - agents, counting the groups given so far).", () => {
  eq(shape(hand({ est: [5, 20, 20, 10, 10], agents: 10 })), ["i0", ["i1", "i2"], "i3,i4", "split"], "two slots");
  eq(shape(hand({ est: [5, 20, 20, 10, 10], agents: 11 })), ["i0", ["i1"], "i2,i3,i4", "split"], "one slot, and the backlog in order");
});
add("handoff-concurrency", "… when fewer than concurrency groups were given so far.", () => {
  eq(shape(hand({ est: [5, 20, 20, 20], limits: { ...LIM, concurrency: 2 } })), ["i0", ["i1", "i2"], "i3", "split"], "concurrency 2");
});
add("handoff-nothing-lost", "A group that is not given goes to the backlog: every item is in exactly one place.", () => {
  const rnd = generator(77);
  for (let n = 0; n < 500; n += 1) {
    const i = hand({ est: Array.from({ length: rnd.int(0, 9) }, () => rnd.int(0, 40)), agents: rnd.int(1, 12), depth: rnd.int(0, 3), minStepsPerAgent: rnd.int(1, 40), remaining: { steps: rnd.int(0, 300), modelCalls: rnd.int(0, 30), tokens: rnd.int(0, 900), wallClockMs: 5 } });
    const p = planHandoff(i);
    const all = [...p.keep, ...p.give.flatMap((g) => g.items), ...p.backlog].map((x) => x.key).sort();
    eq(all, i.items.map((x) => x.key).sort(), `the items of ${show(i)}`);
    const given = (d: "steps" | "modelCalls" | "tokens") => p.give.reduce((s, g) => s + g.budget[d], 0);
    ok(given("steps") <= i.remaining.steps && given("modelCalls") <= i.remaining.modelCalls && given("tokens") <= i.remaining.tokens, "gifts within what remains", [i, p]);
  }
});
add("handoff-pure", "The same input gives the same plan; the rule is a pure function.", () => {
  const i = hand({ est: [5, 20, 10, 10, 3] }); const before = JSON.stringify(i);
  for (const x of [i.items, ...i.items, i.remaining, i.limits, i]) Object.freeze(x);
  eq(planHandoff(i), planHandoff(i), "two plans of one frozen input");
  eq(JSON.stringify(i), before, "the input afterwards");
});
add("handoff-estimate-wrong", "An estimate that is not a whole number of at least 0 throws a RangeError.", () => {
  for (const v of [-1, 1.5, NaN, Infinity, "5", undefined, null]) { throwsRange(() => planHandoff(hand({ est: [5, v] })), `an estimate of ${show(v)}`); throwsRange(() => planHandoff(hand({ est: [v, 30, 30] })), `a first estimate of ${show(v)}`); }
});
add("handoff-estimate-wrong-kept", "An estimate that is not a whole number throws a RangeError: also where everything is kept.", () => {
  throwsRange(() => planHandoff(hand({ est: [NaN] })), "one item");
  throwsRange(() => planHandoff(hand({ est: [30, -1], role: "reader" })), "a role that does not spawn");
}, "The last rule names no exception for the cases of the first.");

// ── Events and the record ──

add("events-seq", "seq: 1, 2, 3, … over the whole run; it rises by one with every event; t is now(); swarmId.", async () => {
  const r = new Rig();
  await through(r, "coordinator", async (ctx) => { await ctx.join([1, 2].map((n) => child(ctx, "explorer", async (c) => { c.step("a"); await r.clock.sleep(n); c.step("b"); await r.frames.use(c, idle); }))); });
  eq(r.events.map((e) => e.seq), r.events.map((_, i) => i + 1), "the numbers");
  ok(r.events.length >= 12 && r.events.every((e, i) => e.swarmId === "s1" && e.t >= (r.events[i - 1]?.t ?? T0) && e.t <= T0 + 2), "the swarm's id and rising times", r.events);
});
add("events-spawned", "spawned (the child's id; label its goal; data its role, depth and steps).", async () => {
  const r = new Rig();
  await through(r, "coordinator", async (ctx) => { await r.clock.sleep(3); child(ctx, "verifier", idle, { steps: 12 }, "look"); });
  const e = r.kinds("spawned", "a0.1");
  eq(e.map((x) => [x.agentId, x.parentId, x.label, x.t, x.data?.role, x.data?.depth, x.data?.steps]), [["a0.1", "a0", "look", T0 + 3, "verifier", 1, 12]], "the event");
});
add("events-step", "step (label, ok, durationMs).", async () => {
  const r = new Rig();
  await through(r, "reader", async (ctx) => { ctx.step("click Save", { ok: false, durationMs: 31 }); ctx.step("plain"); });
  eq(r.kinds("step").map((e) => [e.agentId, e.parentId, e.label, e.ok, e.durationMs]), [["a0", null, "click Save", false, 31], ["a0", null, "plain", undefined, undefined]], "the events");
});
add("events-ended", "ended (data the status and the reason).", async () => {
  const r = new Rig();
  await through(r, "coordinator", async (ctx) => { await ctx.join([child(ctx, "reader", idle), child(ctx, "reader", async () => { throw new Error("x"); }), child(ctx, "reader", aborted, { steps: 1, wallClockMs: 10 })]); });
  const of = (id: string) => r.kinds("ended", id).map((e) => [e.data?.status, e.data?.reason]);
  eq([of("a0.1")[0]?.[0], of("a0.2"), of("a0.3"), of("a0")[0]?.[0]], ["done", [["failed", "failed: x"]], [["stopped", "budget: time"]], "done"], "the events");
});
add("events-ended-order", "An agent ends when all its children have ended: its event comes after theirs, and the root's is the last.", async () => {
  const r = new Rig();
  await through(r, "coordinator", async (ctx) => { child(ctx, "explorer", async (c) => { child(c, "reader", idle, { steps: 1 }); await never(); }); await r.clock.sleep(5); });
  eq(r.kinds("ended").map((e) => e.agentId), ["a0.1.1", "a0.1", "a0"], "the order of the ends");
  eq(r.events.at(-1)?.kind, "ended", "the last event");
});
add("events-label-cut", "label: cut to 120 characters; goal and area cut to 200.", async () => {
  const r = new Rig(); let live = "";
  const p = await through(r, "coordinator", async (ctx) => {
    ctx.step(MEGA); live = r.agent("a0").current ?? "";
    ctx.observe("k".repeat(200), "1"); ctx.observe("k".repeat(200), "2");
    ctx.spawn({ role: "reader", goal: MEGA, area: MEGA, budget: { steps: 1 }, task: idle });
    ctx.spawn({ role: "reader", goal: MEGA, budget: { steps: 9_999 }, task: idle });
  });
  eq(["step", "conflict", "spawned", "refused"].map((k) => r.kinds(k as AgentEventKind).at(-1)?.label?.length), [120, 120, 120, 120], "the lengths of the labels");
  const a = byId(p.record, "a0.1");
  eq([a.goal.length, a.area?.length], [200, 200], "the lengths of the goal and the area");
  ok(live.length >= 120 && live.length <= 200 && p.record.refusals[0].goal.length <= 200, "a cut current and a cut goal of the refusal", [live.length, p.record.refusals[0].goal.length]);
});
add("record-current", "current: the label of its last step, while it runs.", async () => {
  const r = new Rig(); const seen: unknown[] = [];
  const p = await through(r, "reader", async (ctx) => { seen.push(r.agent("a0").current); ctx.step("one"); seen.push(r.agent("a0").current); ctx.step("two"); seen.push(r.agent("a0").current); });
  eq([seen, byId(p.record, "a0").current], [[undefined, "one", "two"], undefined], "current before and after steps, and after the end");
}, "'While it runs' is read as: absent once the agent has ended.");
add("record-order", "agents: in id order: a0, a0.1, a0.1.1, a0.2, ….", async () => {
  const r = new Rig();
  const p = await through(r, "coordinator", async (ctx) => { const a = child(ctx, "explorer", async (c) => { await r.clock.sleep(5); child(c, "reader", idle, { steps: 1 }); child(c, "reader", idle, { steps: 1 }); }); const b = child(ctx, "explorer", async (c) => { child(c, "reader", idle, { steps: 1 }); }); await ctx.join([a, b]); });
  eq(p.record.agents.map((a) => a.id), ["a0", "a0.1", "a0.1.1", "a0.1.2", "a0.2", "a0.2.1"], "the order");
});
add("record-order-ten", "agents: in id order: a0.10 comes after a0.9.", async () => {
  const p = await through(new Rig(), "coordinator", async (ctx) => { for (let i = 0; i < 11; i += 1) child(ctx, "reader", idle, { steps: 1 }); });
  eq(p.record.agents.map((a) => a.id), ["a0", ...Array.from({ length: 11 }, (_, i) => `a0.${i + 1}`)], "the order");
}, "'In id order' is read by number, as the ids count the spawn calls, not as text (a0.10 before a0.2).");
add("record-refusals", "refusals: { agentId, reason, goal, at }.", async () => {
  const r = new Rig();
  const p = await through(r, "coordinator", async (ctx) => { await r.clock.sleep(4); await ctx.join([child(ctx, "reader", async (c) => { c.spawn({ role: "reader", goal: "mine", budget: { steps: 1 }, task: idle }); })]); ctx.spawn({ role: "reader", goal: "big", budget: { steps: 999 }, task: idle }); });
  eq(p.record.refusals, [{ agentId: "a0.1", reason: "role", goal: "mine", at: T0 + 4 }, { agentId: "a0", reason: "budget", goal: "big", at: T0 + 4 }], "the refusals");
});
add("on-record-calls", "onRecord is called with a copy after every spawn and every end.", async () => {
  const r = new Rig(); let afterSpawn: string[] = [];
  await through(r, "coordinator", async (ctx) => { const h = child(ctx, "reader", () => r.clock.sleep(5)); afterSpawn = (r.records.at(-1)?.agents ?? []).map((a) => `${a.id} ${a.status}`); await ctx.join([h]); await r.clock.sleep(5); });
  eq(afterSpawn, ["a0 running", "a0.1 running"], "the last record right after the spawn");
  ok(r.records.some((x) => x.agents.length === 2 && x.agents[0].status === "running" && x.agents[1].status === "done"), "a record after the child's end, before the root's", r.records.length);
  eq(r.records.at(-1)?.agents.map((a) => a.status), ["done", "done"], "the last record");
});
add("on-event-throws", "onEvent and onRecord may throw: it is swallowed.", async () => {
  const say = async (bad: boolean) => { const boom = () => { if (bad) throw new Error("listener"); }; const r = new Rig({ onEvent: boom, onRecord: boom }); const p = await scene(r, "coordinator"); return JSON.stringify([p, r.events, r.swarm.observations()]); };
  eq(await say(true), await say(false), "the run with throwing listeners, next to the run without");
});
/** A run that leaves an event of every kind. */
async function scene(r: Rig, role: AgentRole): Promise<Played<unknown>> {
  return play(r, role, async (ctx) => {
    const work = (v: string) => async (c: AgentContext) => {
      c.step("look"); c.observe("k", v); c.charge({ tokens: 5_000 });
      c.spawn({ role: "reader", goal: "too much", budget: { steps: 500 }, task: idle });
      await errorOf(() => r.frames.use(c, () => r.clock.sleep(10)));
      await errorOf(() => c.exclusive("l", () => r.clock.sleep(3)));
      return v;
    };
    return ctx.join([child(ctx, "explorer", work("1")), child(ctx, "explorer", work("2")), child(ctx, "explorer", work("3"))]);
  });
}
/** What must be true after any run, however it was disturbed. */
function soundEnd(r: Rig, p: Played<unknown>) {
  eq(p.record.agents.filter((a) => a.status === "running" || a.endedAt === undefined).map((a) => a.id), [], "agents without an end");
  eq(p.record.agents.map((a) => r.kinds("ended", a.id).length), p.record.agents.map(() => 1), "ended events for each agent");
  eq(r.events.map((e) => e.seq).sort((a, b) => a - b), r.events.map((_, i) => i + 1), "the numbers of the events");
  eq([r.frames.faults, r.frames.made.map((f) => f.disposed)], [[], r.frames.made.map(() => 1)], "frames given wrongly, and disposals of each");
  ok(p.at <= r.latest, `an end by ${r.latest}`, p.at);
}
for (const kind of ["spawned", "refused", "step", "budget", "frame_wait", "frame", "frame_released", "conflict", "ended"] as const) {
  add(`on-event-cancel-${kind}`, "onEvent and onRecord may call cancel.", async () => {
    let fired = false;
    const r = new Rig({ limits: { concurrency: 1 }, onEvent: (e, s) => { if (e.kind === kind && e.agentId !== "a0" && !fired) { fired = true; s.cancel("enough"); } } });
    const p = await scene(r, "coordinator");
    ok(fired, `an event of the kind ${kind}`, r.events.map((e) => e.kind));
    soundEnd(r, p);
    eq([p.outcome.status, "reason" in p.outcome && p.outcome.reason, p.record.cancelled], ["stopped", "enough", "enough"], "the root's status and reason, and the record's");
  });
}
add("on-event-cancel-own", "They may call cancel: for the very agent whose spawn is being told.", async () => {
  const r = new Rig({ onEvent: (e, s) => { if (e.kind === "spawned" && e.agentId === "a0.1") s.cancel("not this one", "a0.1"); } });
  const p = await through(r, "coordinator", async (ctx) => { const h = ctx.spawn({ role: "reader", goal: "g", budget: { steps: 10 }, task: aborted }); return [h?.id, h && (await ctx.join([h]))[0].status, ctx.remaining().steps, ctx.signal.aborted]; });
  eq(p.value, ["a0.1", "stopped", 100, false], "the handle, its outcome, the steps back, and the parent untouched");
  eq(byId(p.record, "a0.1").reason, "not this one", "its reason");
  soundEnd(r, p);
});
add("on-event-cancel-at-end", "Cancelling an agent that has ended does nothing: also from inside its own ended event.", async () => {
  const r = new Rig({ onEvent: (e, s) => { if (e.kind === "ended") s.cancel("late", e.agentId); } });
  const p = await through(r, "coordinator", async (ctx) => (await ctx.join([child(ctx, "reader", async () => 1)]))[0]);
  eq([p.value, p.record.agents.map((a) => a.status)], [{ id: "a0.1", status: "done", result: 1 }, ["done", "done"]], "the outcome and the record");
  soundEnd(r, p);
});
add("on-record-cancel", "onRecord may call cancel.", async () => {
  const r = new Rig({ onRecord: (x, s) => { if (x.agents.length === 3) s.cancel("enough"); } });
  const p = await scene(r, "coordinator");
  soundEnd(r, p);
  eq([p.outcome.status, p.record.cancelled], ["stopped", "enough"], "the root's status, and the record's reason");
});
add("copies-record", "What record gives can be changed by the caller without changing the swarm.", async () => {
  const r = new Rig();
  await through(r, "coordinator", async (ctx) => {
    ctx.observe("k", "1"); ctx.observe("k", "2"); child(ctx, "reader", () => r.clock.sleep(5), { steps: 10 }); ctx.spawn({ role: "reader", goal: "no", budget: { steps: 999 }, task: idle });
    const before = JSON.stringify([r.swarm.record(), ctx.remaining()]);
    spoil(r.swarm.record()); spoil(r.records.at(-1)); spoil(ctx.remaining());
    eq(JSON.stringify([r.swarm.record(), ctx.remaining()]), before, "the record after a copy was spoiled");
  });
  const end = JSON.stringify(r.swarm.record());
  spoil(r.records.at(-1)); spoil(r.swarm.record());
  eq(JSON.stringify(r.swarm.record()), end, "the record after the end");
});
add("copies-run-record", "The record run resolves with can be changed by the caller without changing the swarm.", async () => {
  const r = new Rig();
  const p = await scene(r, "coordinator");
  const before = JSON.stringify(r.swarm.record());
  spoil(p.record); (p.outcome as { status: string }).status = "failed";
  eq(JSON.stringify(r.swarm.record()), before, "the swarm's record");
});
add("copies-observations", "What observations gives can be changed by the caller without changing the swarm.", async () => {
  const r = new Rig();
  await through(r, "reader", async (ctx) => { ctx.observe("k", "1"); spoil(r.swarm.observations()); eq(ctx.observe("k", "1"), "same", "the same value again"); });
  eq(r.swarm.observations(), [{ key: "k", value: "1", agents: ["a0"] }], "the board");
});
add("copies-stay", "onRecord is called with a copy: what happens later does not change it.", async () => {
  const r = new Rig();
  await through(r, "coordinator", async (ctx) => {
    await ctx.join([child(ctx, "reader", idle)]);
    const kept = r.swarm.record(); const text = JSON.stringify(kept);
    ctx.step("more"); ctx.observe("k", "1"); ctx.observe("k", "2"); child(ctx, "reader", idle); ctx.spawn({ role: "reader", goal: "no", budget: { steps: 999 }, task: idle });
    eq(JSON.stringify(kept), text, "a copy taken earlier");
  });
});
/** Overwrites everything in a value, as deep as it goes. */
function spoil(v: unknown) {
  if (!v || typeof v !== "object") return;
  for (const k of Object.keys(v)) { const o = v as Record<string, unknown>; spoil(o[k]); try { o[k] = typeof o[k] === "number" ? -7 : "spoiled"; } catch { /* frozen is a way of keeping it */ } }
  if (Array.isArray(v)) { try { v.push("spoiled"); } catch { /* frozen */ } }
}

// ── Hostile tasks ──

const S_GUEST = "A task is a guest: whatever it does ends as that agent's failure or refusal and as nothing else. run still resolves in time.";
/** Plays a hostile child beside a good one, and expects the good one and the root to be untouched. */
async function beside(task: (ctx: AgentContext, r: Rig) => unknown, limits: Limits = {}) {
  const r = new Rig({ limits });
  const p = await play(r, "coordinator", async (ctx) => {
    const bad = child(ctx, "explorer", wrong((c: AgentContext) => task(c, r)), { steps: 40, wallClockMs: 200 });
    const good = child(ctx, "explorer", async (c) => { c.step("s"); await r.clock.sleep(20); return "good"; });
    return ctx.join<unknown>([bad, good]);
  });
  if (p.outcome.status !== "done") throw new Mismatch(`expected the root to be done, came ${show(p.outcome)}`);
  eq(p.outcome.result[1], { id: "a0.2", status: "done", result: "good" }, "the good child beside it");
  soundEnd(r, p);
  return { r, p, bad: p.outcome.result[0] };
}
const failedWith = (o: AgentOutcome<unknown>) => ok(o.status === "failed" && o.reason.startsWith("failed:"), "a failed agent", o);
add("hostile-throw-at-once", `${S_GUEST} It throws at once.`, async () => { eq((await beside(() => { throw new Error("at once"); })).bad, { id: "a0.1", status: "failed", reason: "failed: at once" }, "the outcome"); });
add("hostile-reject-later", `${S_GUEST} It rejects later.`, async () => { eq((await beside(async (_c, r) => { await r.clock.sleep(5); throw new Error("later"); })).bad, { id: "a0.1", status: "failed", reason: "failed: later" }, "the outcome"); });
add("hostile-odd-errors", `${S_GUEST} It throws things that are not errors.`, async () => {
  const poisoned = { get message(): string { throw new Error("read"); }, toString() { throw new Error("read"); } };
  for (const thrown of [undefined, null, 5, "text", Symbol("s"), Object.create(null), poisoned, { message: 7 }, { message: { a: 1 } }]) failedWith((await beside(() => { throw thrown; })).bad);
});
add("hostile-not-a-promise", `${S_GUEST} It returns something that is not a promise.`, async () => {
  for (const v of [5, undefined, null, "text", { a: 1 }]) {
    const { bad } = await beside(() => v);
    ok(bad.status === "failed" || (bad.status === "done" && isDeepStrictEqual(bad.result, v)), `done with ${show(v)}, or failed`, bad);
  }
}, "Property 5 lists this under failures, 'done (the task returned …)' would make it a result; either is accepted, nothing else.");
add("hostile-thenable", `${S_GUEST} It returns an object whose then throws, or never answers.`, async () => {
  failedWith((await beside(() => ({ then() { throw new Error("then"); } }))).bad);
  eq((await beside(() => ({ then() { /* never answers */ } }))).bad.status, "stopped", "one that never answers");
});
add("hostile-never", `${S_GUEST} It never settles.`, async () => {
  const { bad, p } = await beside(never);
  eq([bad.status, "reason" in bad && bad.reason, byId(p.record, "a0.1").endedAt], ["stopped", "no end in time", T0 + 237], "the outcome, and when");
});
add("hostile-holds-frame", `${S_GUEST} It ignores its signal while holding a frame.`, async () => {
  const { bad, r } = await beside((c, rig) => rig.frames.use(c, async () => { for (;;) await rig.clock.sleep(400); }));
  eq([bad.status, r.frames.made.map((f) => f.disposed)], ["stopped", [1]], "the outcome, and the frame");
});
add("hostile-holds-lane", `${S_GUEST} It ignores its signal inside a lane another agent needs.`, async () => {
  const r = new Rig();
  const p = await through(r, "coordinator", async (ctx) => { const bad = child(ctx, "reader", (c) => c.exclusive("l", never), { steps: 1, wallClockMs: 100 }); const next = child(ctx, "reader", (c) => c.exclusive("l", async () => r.clock.t - T0)); return (await ctx.join([bad, next]))[1]; });
  eq(p.value, { id: "a0.2", status: "done", result: 137 }, "the next agent in the lane");
});
add("hostile-spawn-loop", `${S_GUEST} It spawns in a loop until refused.`, async () => {
  const { bad, p } = await beside(async (c) => { let n = 0; while (n < 500 && c.spawn({ role: "reader", goal: `n${n}`, budget: { steps: 0 }, task: never })) n += 1; return n; }, { maxAgents: 6 });
  eq(bad, { id: "a0.1", status: "done", result: 3 }, "how many it got");
  eq([p.record.agents.length, p.record.refusals.map((x) => x.reason)], [6, ["agents"]], "agents in the record, and refusals");
});
add("hostile-spawn-flood", `${S_GUEST} It goes on asking: a request to spawn ends as an agent or as a recorded refusal.`, async () => {
  const { p } = await beside(async (c) => { for (let n = 0; n < 300; n += 1) c.spawn({ role: "explorer", goal: "more", budget: { steps: 1 }, task: idle }); }, { maxAgents: 5 });
  eq([p.record.agents.length, p.record.refusals.length, p.record.refusalsNotListed], [5, 200, 98], "agents, refusals listed and refusals counted");
});
add("hostile-spawn-recursive", `${S_GUEST} Every agent spawns another.`, async () => {
  const deep = async (c: AgentContext): Promise<number> => { const h = c.spawn({ role: "explorer", goal: "deeper", budget: { steps: c.remaining().steps }, task: deep }); return h ? 1 + (await c.join([h])).map((o) => (o.status === "done" ? o.result : -100))[0] : 0; };
  const { bad, p } = await beside(deep);
  eq([bad, p.record.refusals.map((x) => [x.agentId, x.reason])], [{ id: "a0.1", status: "done", result: 2 }, [["a0.1.1.1", "depth"]]], "the depth reached, and the refusal");
});
add("hostile-calls-after-end", `${S_GUEST} It calls its context after it has ended.`, async () => {
  const r = new Rig(); const got: unknown[] = []; let ran = 0;
  const p = await through(r, "coordinator", async (ctx) => {
    let c: AgentContext | null = null;
    await ctx.join([child(ctx, "explorer", async (x) => { c = x; x.step("in time"); })]);
    const x = c!;
    const left = ctx.remaining(); const board = r.swarm.observations(); const steps = r.kinds("step").length;
    got.push(x.step("late"), x.charge({ tokens: 1 }), x.observe("k", "v"), x.canSpawn({ steps: 0 }), x.spawn({ role: "reader", goal: "late", budget: { steps: 0 }, task: async () => { ran += 1; } }));
    got.push((await errorOf(() => x.withFrame(async () => { ran += 1; }))) !== null, (await errorOf(() => x.exclusive("l", async () => { ran += 1; }))) !== null);
    eq([ctx.remaining(), r.swarm.observations(), r.kinds("step").length], [left, board, steps], "the parent's budget, the board and the step events");
  });
  eq(got, [false, false, "refused", { ok: false, reason: "ended" }, null, true, true], "the answers: step, charge, observe, canSpawn, spawn, then withFrame and exclusive rejecting");
  eq([ran, p.record.agents.length, byId(p.record, "a0.1").spent.steps, p.record.refusals.map((x) => x.reason)], [0, 2, 1, ["ended"]], "functions run, agents, the child's steps, refusals");
  soundEnd(r, p);
}, "'Calls its context after it has ended … ends as that agent's … refusal' is read for withFrame and exclusive as a rejection, whatever its error, without running fn.");
add("hostile-after-run", `${S_GUEST} It calls its context after run has resolved.`, async () => {
  const r = new Rig(); let c: AgentContext | null = null; let ran = 0;
  await through(r, "explorer", async (ctx) => { c = ctx; await r.frames.use(ctx, idle); });
  const got = [c!.step("x"), c!.charge({ tokens: 1 }), c!.observe("k", "v"), c!.spawn({ role: "reader", goal: "g", budget: { steps: 0 }, task: async () => { ran += 1; } })];
  const e = await Promise.race([errorOf(() => c!.withFrame(async () => { ran += 1; })), turn().then(turn).then(() => "no answer")]);
  await r.clock.advance(5_000);
  eq([got, ran, r.swarm.record().agents.length, r.frames.made.map((f) => f.disposed)], [[false, false, "refused", null], 0, 1, [1]], "the answers, functions run, agents, and frames all gone");
  ok(e !== null && e !== "no answer", "withFrame to reject", e);
}, "As in hostile-calls-after-end: after the end withFrame rejects without running fn.");
add("swarms-apart", "Lanes, frames, ids and the board belong to one run: two swarms at the same time do not meet.", async () => {
  const both = [new Rig({ limits: { concurrency: 1 } }), new Rig({ limits: { concurrency: 1 } })];
  const runs = both.map((r, i) => start(r, "explorer", async (ctx) => { const said = ctx.observe("k", String(i)); await r.frames.use(ctx, () => ctx.exclusive("l", () => r.clock.sleep(10))); return [ctx.id, said, r.clock.t - T0]; }));
  for (const r of both) await r.clock.settle();
  for (const s of runs) eq((await s.finish()).outcome, { id: "a0", status: "done", result: ["a0", "first", 10] }, "each swarm's outcome");
}, "Vocabulary and properties speak of one run ('over the whole run'); nothing is said to be shared between swarms.");
add("hostile-spawn-after-settle", `${S_GUEST} A context kept by someone else spawns after the task has settled.`, async () => {
  const r = new Rig();
  const s = start(r, "coordinator", async (ctx) => {
    child(ctx, "reader", async () => { await r.clock.sleep(20); for (let i = 0; i < 3; i += 1) ctx.spawn({ role: "reader", goal: "late", budget: { steps: 0 }, task: never }); await never(); });
    await r.clock.sleep(5);
  });
  const p = await s.finish();
  soundEnd(r, p);
  eq(p.record.agents.length - 2 + p.record.refusals.length, 3, "the three late requests, as agents or refusals");
});
add("hostile-labels", `${S_GUEST} It passes labels and goals of every wrong kind.`, async () => {
  const odd: unknown[] = [undefined, null, 5, {}, [], Symbol("s"), Object.create(null), { toString() { throw new Error("read"); } }];
  for (const v of odd) {
    const { bad } = await beside(async (c) => { await errorOf(() => c.step(wrong(v))); await errorOf(() => c.spawn({ role: "reader", goal: wrong(v), area: wrong(v), budget: { steps: 1 }, task: idle })); await errorOf(() => c.step("s", wrong(v))); return "on"; });
    ok(["done", "failed"].includes(bad.status), "an end as done or failed", bad);
  }
});
add("hostile-specs", `${S_GUEST} It spawns with a spec that is not one.`, async () => {
  const { bad } = await beside(async (c) => { for (const s of [undefined, null, {}, { role: "king", goal: "g", budget: { steps: 1 }, task: idle }, { role: "reader", goal: "g", budget: { steps: 1 } }, { role: "reader", goal: "g", budget: { steps: 1 }, task: 5 }, { role: "reader", goal: "g", budget: null, task: idle }]) await errorOf(() => c.spawn(wrong(s))); return "on"; });
  ok(["done", "failed"].includes(bad.status), "an end as done or failed", bad);
});
add("hostile-amounts", `${S_GUEST} It charges odd amounts.`, async () => {
  const { bad, p } = await beside(async (c) => { const got = [-1, 0.5, NaN, Infinity, -Infinity, "3", "", {}, [], true, 1e300, 2 ** 53].map((v) => c.charge(wrong({ tokens: v, modelCalls: v }))); await errorOf(() => c.charge(wrong(null))); await errorOf(() => c.charge(wrong(5))); return got; });
  eq([bad.status === "done" && bad.result, byId(p.record, "a0.1").spent, byId(p.record, "a0.1").returned], [Array(12).fill(false), { steps: 0, modelCalls: 0, tokens: 0 }, { steps: 40, modelCalls: 4, tokens: 400 }], "the answers, and what it spent and returned");
});
add("hostile-joins", `${S_GUEST} It joins what it cannot wait for: itself, its parent, nobody.`, async () => {
  for (const id of ["a0.1", "a0", "a0.9", "", "constructor"]) { const { bad } = await beside((c) => c.join([{ id }])); ok(bad.status !== "done" || isDeepStrictEqual(bad.id, "a0.1"), "an end", bad); }
  await beside((c) => c.join(wrong([null, undefined, 5])));
  await beside((c) => c.join(wrong(undefined)));
});
add("hostile-nested-lane", `${S_GUEST} It asks for the lane it is in.`, async () => {
  const { r } = await beside((c) => c.exclusive("l", () => c.exclusive("l", async () => "twice")));
  eq(r.swarm.record().agents.length, 3, "the agents");
});
add("hostile-deadlock", "No standing still: two agents that each hold what the other needs end at their deadlines, and run in time.", async () => {
  const r = new Rig({ limits: { concurrency: 1 } });
  const p = await play(r, "coordinator", async (ctx) => {
    await ctx.join([
      child(ctx, "explorer", (c) => c.exclusive("l", async () => { await r.clock.sleep(5); await r.frames.use(c, idle); })),
      child(ctx, "explorer", (c) => r.frames.use(c, async () => { await r.clock.sleep(5); await c.exclusive("l", idle); })),
    ]);
  });
  soundEnd(r, p);
});
add("hostile-frame-not-awaited", `${S_GUEST} It returns without waiting for its use of a frame.`, async () => {
  const { r } = await beside(async (c, rig) => { void errorOf(() => rig.frames.use(c, never)); });
  eq(r.frames.alive().length, 0, "frames alive at the end");
});
add("hostile-listener-on-signal", "A cancelled agent's signal is aborted: what its listener does then reaches nobody else.", async () => {
  const { bad } = await beside(async (c, r) => { c.signal.addEventListener("abort", () => { c.step("x"); c.observe("k", "v"); c.spawn({ role: "reader", goal: "g", budget: { steps: 1 }, task: never }); r.swarm.cancel("again", "a0.1"); }); await aborted(c); return "out"; });
  eq(bad, { id: "a0.1", status: "stopped", reason: "budget: time", result: "out" }, "the outcome");
});

// ── Where the three candidates behaved differently ──

/** Moves the clock without firing a timer, as a page in the background or a task that kept the thread does. */
const jump = (r: Rig, ms: number) => { r.clock.t += ms; };
add("differ-late-timer-grace", "No task, whatever it does, keeps run from resolving later than the root's deadline plus graceMs, measured on the injected clock and timers.", async () => {
  const r = new Rig();
  const s = start(r, "coordinator", async (ctx) => { await ctx.join([child(ctx, "reader", never)]); return never(); });
  await r.clock.advance(990);
  jump(r, 40);
  const p = await s.finish();
  eq([p.outcome, p.at], [{ id: "a0", status: "stopped", reason: "no end in time" }, r.latest], "the outcome, and when");
}, "A deadline noticed late does not move the end: the grace period counts from the deadline. 'graceMs after its agent was cancelled' alone would allow more.");
add("differ-late-timer-settle", "When an agent's deadline passes … it is treated as cancelled from then on.", async () => {
  const r = new Rig();
  const s = start(r, "coordinator", async (ctx) => (await ctx.join([child(ctx, "reader", async () => { jump(r, 30); return "late"; }, { steps: 1, wallClockMs: 20 })]))[0]);
  eq((await s.finish()).outcome, { id: "a0", status: "done", result: { id: "a0.1", status: "stopped", reason: "budget: time", result: "late" } }, "the outcome of a child that returned after its deadline, before its timer");
}, "The deadline passes when the clock says so, not when the timer gets its turn.");
add("differ-late-timer-turn", "When an agent's deadline passes … its wait for a frame or a lane is rejected with a SwarmCancelled error.", async () => {
  for (const what of ["frame", "lane"]) {
    const r = new Rig({ limits: { concurrency: 1 } }); let ran = false; let e: unknown;
    const use = <T,>(c: AgentContext, fn: () => Promise<T>) => (what === "frame" ? r.frames.use(c, fn) : c.exclusive("l", fn));
    await through(r, "coordinator", async (ctx) => ctx.join([
      child(ctx, "explorer", (c) => use(c, async () => { await r.clock.sleep(10); jump(r, 100); })),
      child(ctx, "explorer", async (c) => { e = await errorOf(() => use(c, async () => { ran = true; })); }, { steps: 1, wallClockMs: 50 }),
    ]));
    ok(e instanceof SwarmCancelled && !ran, `SwarmCancelled for a ${what} whose turn came after the deadline, and no work in it`, [e, ran]);
  }
});
add("differ-clamped-timers", "… measured on the injected clock and timers: also with timers that never fire sooner than some milliseconds, as a browser's nested ones.", async () => {
  const r = new Rig();
  const { set } = r.clock.timers;
  r.clock.timers.set = (fn, ms) => set(fn, Math.max(4, ms));
  const hang = async (c: AgentContext): Promise<unknown> => { const h = c.spawn({ role: "explorer", goal: "deeper", budget: { steps: 1 }, task: hang }); if (h) await c.join([h]); return never(); };
  const p = await play(r, "explorer", hang);
  eq([p.at, p.record.agents.map((a) => a.reason)], [r.latest, Array(4).fill("no end in time")], "when run resolved, and the four agents");
});
add("differ-parent-of-a-hanging-child", "A stopped agent whose task still returned a value within the grace period has that value as result: a partial result is a result.", async () => {
  const r = new Rig();
  const p = await play(r, "coordinator", async (ctx) => (await ctx.join([child(ctx, "reader", async () => "found"), child(ctx, "explorer", async (c) => String((await c.join([child(c, "reader", never, { steps: 1 })])).length))])).map((o) => o.status));
  eq([p.outcome, p.at], [{ id: "a0", status: "stopped", reason: "budget: time", result: ["done", "stopped"] }, T0 + 1_025], "the outcome of a parent that only waited, and when");
}, "A deeper agent has less grace: the one that hangs, at depth 2, is given up after 25 of the 50 ms, and its parents answer in time of their own.");
add("differ-create-fails-for-one-who-left", "create rejecting: that agent's withFrame rejects with the same error, the slot is free again, and the next agent in the queue is tried.", async () => {
  const r = new Rig({ limits: { concurrency: 1 } });
  r.frames.instead = (n) => (n === 0 ? r.clock.sleep(100).then(() => { throw new Error("no frame"); }) : undefined);
  const p = await through(r, "coordinator", async (ctx) => (await ctx.join([
    child(ctx, "explorer", (c) => r.frames.use(c, async () => "too late"), { steps: 1, wallClockMs: 50 }),
    child(ctx, "explorer", (c) => r.frames.use(c, async () => "served")),
  ]))[1]);
  eq(p.value, { id: "a0.2", status: "done", result: "served" }, "the one who waited behind an agent that left");
});
add("differ-create-hangs-for-one-who-left", "No standing still: a frame that never comes holds up nobody while there is room for another.", async () => {
  const r = new Rig({ limits: { concurrency: 2 } });
  r.frames.instead = (n) => (n === 0 ? never() : undefined);
  const p = await through(r, "coordinator", async (ctx) => {
    await ctx.join([child(ctx, "explorer", (c) => r.frames.use(c, idle), { steps: 1, wallClockMs: 50 })]);
    return (await ctx.join([child(ctx, "explorer", (c) => r.frames.use(c, async () => r.clock.t - T0))]))[0];
  });
  eq(p.value, { id: "a0.2", status: "done", result: 50 }, "the next one, and when it was served");
});
add("differ-frame-not-to-the-stopped", "Children that were not joined when the task settles are cancelled … A cancelled agent's wait for a frame is rejected.", async () => {
  const r = new Rig({ limits: { concurrency: 1 } });
  await through(r, "explorer", async (ctx) => { void errorOf(() => r.frames.use(ctx, never)); child(ctx, "explorer", (c) => r.frames.use(c, idle)); await r.clock.sleep(10); });
  eq([r.kinds("frame").map((e) => e.agentId), r.frames.calls.length], [["a0"], 1], "who was given a frame, and frames made");
});
add("differ-spec-that-throws", "Every spawn call ends as an agent in the record or as a refusal in it.", async () => {
  const trap = () => { throw new Error("trap"); };
  const whole = { role: "reader", goal: "g", area: "a", budget: { steps: 0 }, task: idle };
  for (const field of Object.keys(whole)) {
    const r = new Rig(); let after = false;
    await through(r, "coordinator", async (ctx) => { await errorOf(() => ctx.spawn(wrong(Object.defineProperty({ ...whole }, field, { get: trap })))); after = true; });
    const rec = r.swarm.record();
    eq([after, rec.agents.length - 1 + rec.refusals.length], [true, 1], `agents and refusals for a spec whose ${field} cannot be read`);
  }
});
add("differ-detail-that-throws", "ctx.step charges one step, and is an event: what was charged and what was reported agree.", async () => {
  const r = new Rig();
  const p = await through(r, "reader", async (ctx) => { await errorOf(() => ctx.step("s", { get ok(): boolean { throw new Error("trap"); } })); });
  eq(byId(p.record, "a0").spent.steps, r.kinds("step").length, "steps spent, and step events");
});
add("differ-cost-that-cancels", "A cancelled agent: charge returns its refusal.", async () => {
  const r = new Rig();
  const p = await play(r, "reader", async (ctx) => ctx.charge({ get tokens() { r.swarm.cancel("stop"); return 5; } }));
  eq([p.outcome, byId(p.record, "a0").spent.tokens], [{ id: "a0", status: "stopped", reason: "stop", result: false }, 0], "the answer, and what was charged");
});
add("differ-join-of-nobody", "Misuse: join while it holds a frame or a lane; withFrame while it already holds a frame. A join with nobody left to wait for is neither.", async () => {
  const r = new Rig();
  const p = await through(r, "explorer", async (ctx) => {
    const h = child(ctx, "reader", idle);
    await ctx.join([h]);
    const joins = [ctx.join([]), ctx.join([h])];
    const used = r.frames.use(ctx, () => ctx.exclusive("l", async () => "in"));
    return [...(await Promise.all(joins)), "used", await used];
  });
  eq(p.value.slice(2), ["used", "in"], "the frame and the lane");
});
add("differ-join-then-frame", "A parent cannot wait for a child while holding a frame or a lane.", async () => {
  const r = new Rig({ limits: { concurrency: 1 } });
  const p = await through(r, "explorer", async (ctx) => {
    const waiting = ctx.join([child(ctx, "explorer", async (c) => { await r.clock.sleep(10); return r.frames.use(c, async () => "used"); })]);
    const errors = [await errorOf(() => r.frames.use(ctx, () => waiting)), await errorOf(() => ctx.exclusive("l", () => waiting))];
    return [errors.map((e) => e instanceof SwarmMisuse), await waiting];
  });
  eq(p.value, [[true, true], [{ id: "a0.1", status: "done", result: "used" }]], "a frame and a lane asked for during a join, and the join");
}, "The list of misuse names only the other order. Property 4 forbids the state itself, whichever came first.");
add("differ-clock-with-fractions", "wallClockMs not given is what is left until the parent's deadline: also on a clock with fractions, such as performance.now.", async () => {
  const r = new Rig();
  r.clock.t += 0.3;
  const p = await through(r, "coordinator", async (ctx) => {
    await r.clock.sleep(10.4);
    const time = ctx.remaining().wallClockMs;
    await r.clock.sleep(1.1);
    return [ctx.spawn({ role: "reader", goal: "default", budget: { steps: 1 }, task: idle }), ctx.spawn({ role: "reader", goal: "handed on", budget: { steps: 1, wallClockMs: time }, task: idle })].map((h) => h?.id);
  });
  eq(p.value, ["a0.1", "a0.2"], "a child with the default time, and one given what remaining() had said");
}, "What remaining() and planHandoff give has to be a budget that spawn takes, and that is a whole number.");
add("differ-share-exact", "… times steps / (the parent's remaining steps), rounded down: for every whole number a limit can be.", async () => {
  const tokens = Number.MAX_SAFE_INTEGER;
  const r = new Rig({ limits: { budget: { steps: 7, tokens } } });
  const expected = Number((BigInt(tokens) * BigInt(3)) / BigInt(7));
  eq((await through(r, "coordinator", async (ctx) => { child(ctx, "reader", idle, { steps: 3 }); return ctx.remaining().tokens; })).value, tokens - expected, "what the parent has left");
});
add("differ-cancel-before-run", "swarm.cancel(reason) cancels everything; a person can stop any of it.", async () => {
  const r = new Rig(); let steps = 0;
  r.swarm.cancel("not today");
  const p = await play(r, "coordinator", async (ctx) => { if (ctx.step("act")) steps += 1; return ctx.spawn({ role: "reader", goal: "g", budget: { steps: 1 }, task: idle }); });
  eq([p.outcome.status, "reason" in p.outcome && p.outcome.reason, p.record.cancelled, steps, p.record.agents.length], ["stopped", "not today", "not today", 0, 1], "a run that was stopped before it began");
}, "The brief is silent. Decided by 'Not forgiving of loss': a person's stop is not dropped because it came early.");
add("differ-provider-calls-back", "They may call cancel: a frame provider that does finds the swarm between two changes as well.", async () => {
  for (const where of ["create", "dispose"]) {
    const r = new Rig({ limits: { concurrency: 1 } });
    if (where === "create") r.frames.instead = () => { r.swarm.cancel("from create", "a0.1"); };
    else r.frames.onDispose = () => r.swarm.cancel("from dispose");
    const s = start(r, "coordinator", async (ctx) => (await ctx.join([child(ctx, "explorer", (c) => r.frames.use(c, never), { steps: 1, wallClockMs: 50 }), child(ctx, "explorer", (c) => r.frames.use(c, idle))])).map((o) => o.status));
    const p = await s.finish();
    soundEnd(r, p);
    eq(p.outcome.status === "failed", false, `a failure of the root after a cancel from ${where}`);
  }
});

// ── The eight properties over generated trees ──

interface Generator { int(lo: number, hi: number): number; chance(p: number): boolean; pick<T>(of: readonly T[]): T }
/** mulberry32: small, and the same everywhere for the same seed. */
function generator(seed: number): Generator {
  let a = seed >>> 0;
  const next = () => { a = (a + 0x6d2b79f5) >>> 0; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
  const int = (lo: number, hi: number) => lo + Math.floor(next() * (hi - lo + 1));
  return { int, chance: (p) => next() < p, pick: (of) => of[int(0, of.length - 1)] };
}
type Op =
  | { do: "sleep"; ms: number } | { do: "step" } | { do: "charge"; modelCalls: number; tokens: number }
  | { do: "spawn"; plan: Plan; budget: AgentSpec["budget"] } | { do: "join" } | { do: "frame"; ms: number; then: "back" | "throw" | "never" | "join" }
  | { do: "lane"; name: string; ms: number } | { do: "observe"; key: string; value: string };
interface Plan { role: AgentRole; ops: Op[]; polite: boolean; end: "return" | "throw" | "never" }
function makePlan(g: Generator, depth: number): Plan {
  const role = g.pick(depth < 2 ? (["coordinator", "explorer", "explorer", "planner", "verifier"] as const) : (["explorer", "verifier", "reader", "planner"] as const));
  const ops: Op[] = [];
  for (let n = g.int(depth ? 2 : 4, 9); n > 0; n -= 1) {
    const k = g.int(0, 99);
    if (k < 22) ops.push({ do: "sleep", ms: g.int(0, 25) });
    else if (k < 32) ops.push({ do: "step" });
    else if (k < 40) ops.push({ do: "charge", modelCalls: g.int(-1, 3), tokens: g.int(0, 90) });
    else if (k < 68 && depth < 4) ops.push({ do: "spawn", plan: makePlan(g, depth + 1), budget: { steps: g.int(0, 14), ...(g.chance(0.3) ? { tokens: g.int(0, 150) } : {}), ...(g.chance(0.3) ? { wallClockMs: g.int(5, 90) } : {}) } });
    else if (k < 75) ops.push({ do: "join" });
    else if (k < 87) ops.push({ do: "frame", ms: g.int(0, 20), then: g.pick(["back", "back", "back", "throw", "never", "never", "join"] as const) });
    else if (k < 93) ops.push({ do: "lane", name: g.pick(["l", "m"]), ms: g.int(0, 12) });
    else ops.push({ do: "observe", key: g.pick(["a", "b"]), value: g.pick(["1", "2", "3"]) });
  }
  if (depth < 3 && g.chance(0.8)) ops.push({ do: "join" });
  return { role, ops, polite: g.chance(0.75), end: g.pick(["return", "return", "return", "return", "throw", "never"] as const) };
}
interface Tree { seed: number; limits: Limits; plan: Plan; createMs: number; createFails: boolean; cancels: { at: number; id?: string }[] }
function makeTree(seed: number): Tree {
  const g = generator(seed);
  return {
    seed,
    limits: { concurrency: g.int(1, 3), maxAgents: g.int(3, 12), maxDepth: g.int(0, 3) || 3, graceMs: g.int(0, 25), budget: { steps: g.int(8, 90), modelCalls: g.int(0, 8), tokens: g.int(0, 500), wallClockMs: g.int(60, 400) } },
    plan: { ...makePlan(g, 0), role: g.pick(["coordinator", "explorer", "planner"] as const) },
    createMs: g.chance(0.3) ? g.int(1, 6) : 0,
    createFails: g.chance(0.1),
    cancels: g.chance(0.4) ? Array.from({ length: g.int(1, 2) }, () => ({ at: g.int(1, 80), id: g.pick([undefined, "a0.1", "a0.2", "a0.1.1", "a0.3"]) })) : [],
  };
}
type Faults = Record<number, string[]>;
type Dim = "steps" | "modelCalls" | "tokens";
const DIMS: Dim[] = ["steps", "modelCalls", "tokens"];
/** Plays a tree and holds the swarm against what the test itself counted. `vandal`: every copy it can get is spoiled. */
async function playTree(tree: Tree, vandal: boolean): Promise<{ faults: Faults; text: string; counts: Record<string, number> }> {
  const faults: Faults = {};
  const fault = (property: number, what: string) => { (faults[property] ??= []).push(`tree ${tree.seed}: ${what}`); };
  const ctxs = new Map<string, AgentContext>(); const abortedAt = new Map<string, number>();
  const spent = new Map<string, Record<Dim, number>>();
  const spawned = new Map<string, { got: string[]; refused: number }>();
  const asks: { id: string; queue: string; granted: boolean }[] = [];
  const inside: { id: string; lane: string }[] = [];
  const board = new Map<string, { value: string; agents: Set<string>; others: Set<string> }>();
  const trace: unknown[] = [];
  const counts: Record<string, number> = {};
  const count = (what: string) => { counts[what] = (counts[what] ?? 0) + 1; };
  const r = new Rig({ limits: tree.limits, onRecord: (x) => { if (vandal) spoil(x); } });
  const { clock, frames, swarm } = r;
  if (tree.createMs) frames.instead = () => clock.sleep(tree.createMs);
  if (tree.createFails) frames.instead = (n) => (n % 2 ? Promise.reject(new Error("no frame")) : undefined);
  const own = (id: string) => spent.get(id) ?? { steps: 0, modelCalls: 0, tokens: 0 };
  const overdue = (id: string) => abortedAt.has(id) && clock.t >= abortedAt.get(id)! + r.limits.graceMs;

  const account = (when: string) => {
    const rec = swarm.record();
    if (vandal) { spoil(swarm.record()); spoil(swarm.observations()); }
    const at = new Map(rec.agents.map((a) => [a.id, a]));
    const under = (id: string, d: Dim): number => own(id)[d] + (at.get(id)?.children ?? []).reduce((s, k) => s + under(k, d), 0);
    for (const a of rec.agents) {
      const c = ctxs.get(a.id);
      if (a.status !== "running" || !c) continue;
      const left = c.remaining();
      for (const d of DIMS) {
        const out = a.children.reduce((s, k) => s + (at.get(k)!.status === "running" ? at.get(k)!.budget[d] : under(k, d)), 0);
        if (left[d] !== a.budget[d] - own(a.id)[d] - out) fault(1, `${when}: ${a.id} has ${left[d]} ${d} left of ${a.budget[d]}, spent ${own(a.id)[d]}, its children hold or spent ${out}`);
        if (left[d] < 0) fault(1, `${when}: ${a.id} has ${left[d]} ${d} left`);
      }
    }
    for (const d of DIMS) if (rec.agents.length && under("a0", d) > r.limits.budget[d]) fault(1, `${when}: all agents spent ${under("a0", d)} ${d} of ${r.limits.budget[d]}`);
    if (rec.agents.length > r.limits.maxAgents) fault(2, `${rec.agents.length} agents, ${r.limits.maxAgents} allowed`);
    if (rec.agents.some((a) => a.depth > r.limits.maxDepth)) fault(2, `an agent deeper than ${r.limits.maxDepth}`);
  };
  clock.quiet = () => {
    if (frames.alive().length > r.limits.concurrency) fault(2, `${frames.alive().length} frames alive, ${r.limits.concurrency} allowed`);
    account(`at ${clock.t - T0}`);
  };
  /** Queues are served in order: whoever asked before must have been served, or have been cancelled. */
  const granted = (ask: { id: string; queue: string; granted: boolean }) => {
    ask.granted = true;
    // Where making a frame takes time or fails, a later agent may be handed a reused one while the first still waits.
    if (ask.queue === "frame" && (tree.createFails || tree.createMs)) return;
    for (const other of asks) {
      if (other === ask) return;
      if (other.queue === ask.queue && !other.granted && !ctxs.get(other.id)!.signal.aborted) fault(4, `${ask.id} was served in ${ask.queue} before ${other.id}, who asked first`);
    }
  };

  const perform = (plan: Plan) => async (ctx: AgentContext): Promise<string> => {
    const id = ctx.id;
    ctxs.set(id, ctx); spent.set(id, { steps: 0, modelCalls: 0, tokens: 0 });
    const mark = () => { if (!abortedAt.has(id)) abortedAt.set(id, clock.t); };
    if (ctx.signal.aborted) mark(); else ctx.signal.addEventListener("abort", mark);
    const mine = { got: [] as string[], refused: 0 }; spawned.set(id, mine);
    const handles: AgentHandle<string>[] = [];
    const rest = async (ms: number) => { await (plan.polite ? Promise.race([clock.sleep(ms), aborted(ctx)]) : clock.sleep(ms)); };
    const over = () => overdue(id) && r.kinds("ended", id).length > 0;
    for (const op of plan.ops) {
      if (plan.polite && ctx.signal.aborted) return "partial";
      let said: unknown;
      if (op.do === "sleep") await rest(op.ms);
      else if (op.do === "step") {
        const had = ctx.remaining().steps; const dead = ctx.signal.aborted;
        said = ctx.step("s");
        if (said) spent.get(id)!.steps += 1;
        if (said !== (had >= 1 && !dead)) fault(1, `${id} had ${had} steps, aborted ${dead}, and step said ${said}`);
      } else if (op.do === "charge") {
        const had = ctx.remaining(); const dead = ctx.signal.aborted;
        said = ctx.charge({ modelCalls: op.modelCalls, tokens: op.tokens });
        if (said) { spent.get(id)!.modelCalls += op.modelCalls; spent.get(id)!.tokens += op.tokens; }
        const should = !dead && ROLE_PROFILES[ctx.role].models && op.modelCalls >= 0 && op.modelCalls <= had.modelCalls && op.tokens <= had.tokens;
        if (said !== should) fault(1, `${id} had ${show(had)}, aborted ${dead}, and charge of ${op.modelCalls}/${op.tokens} said ${said}`);
      } else if (op.do === "spawn") {
        const could = ctx.canSpawn(op.budget);
        const h = ctx.spawn<string>({ role: op.plan.role, goal: "g", budget: op.budget, task: perform(op.plan) });
        said = h ? h.id : could;
        if (could.ok !== (h !== null)) fault(3, `${id}: canSpawn said ${show(could)} and spawn gave ${show(h)}`);
        if (h) { mine.got.push(h.id); handles.push(h); if (h.id !== `${id}.${mine.got.length}`) fault(6, `${id}'s spawn number ${mine.got.length} is called ${h.id}`); } else { mine.refused += 1; count(could.ok ? "?" : could.reason); }
      } else if (op.do === "join") {
        const out = await ctx.join(handles);
        said = out.map((o) => [o.id, o.status]);
        if (!over() && !isDeepStrictEqual(out.map((o) => o.id), handles.map((h) => h.id))) fault(6, `${id} joined ${show(handles.map((h) => h.id))} and got ${show(out.map((o) => o.id))}`);
        if (vandal) spoil(out);
      } else if (op.do === "frame") {
        const may = ROLE_PROFILES[ctx.role].frame;
        const ask = { id, queue: "frame", granted: !may }; asks.push(ask);
        const e = await errorOf(() => frames.use(ctx, async () => {
          granted(ask); count("frame");
          if (op.then === "join") { const j = await errorOf(() => ctx.join(handles)); if (!(j instanceof SwarmMisuse)) fault(4, `${id} joined while holding a frame and got ${show(j)}`); }
          await rest(op.ms);
          if (op.then === "never" && !plan.polite) { count("held for good"); await never(); }
          if (op.then === "throw") throw new Error("in frame");
        }));
        ask.granted = true;
        // An agent that was cancelled is told so first: the brief names both errors and does not order them.
        if (!may && !(e instanceof SwarmMisuse) && !(e instanceof SwarmCancelled && ctx.signal.aborted)) fault(5, `a ${ctx.role} asked for a frame and got ${show(e)}`);
        said = e instanceof SwarmMisuse ? "misuse" : e instanceof SwarmCancelled ? "cancelled" : e instanceof Error ? e.message : "used";
      } else if (op.do === "lane") {
        const ask = { id, queue: `lane ${op.name}`, granted: false }; asks.push(ask);
        const e = await errorOf(() => ctx.exclusive(op.name, async () => {
          granted(ask); count("lane");
          const other = inside.find((x) => x.lane === op.name && !overdue(x.id));
          if (other) fault(2, `${id} is in lane ${op.name} with ${other.id}`);
          const me = { id, lane: op.name }; inside.push(me);
          await rest(op.ms);
          inside.splice(inside.indexOf(me), 1);
        }));
        ask.granted = true;
        said = e instanceof SwarmCancelled ? "cancelled" : e === null ? "used" : show(e);
      } else {
        said = ctx.observe(op.key, op.value);
        const have = board.get(op.key);
        const should = ctx.signal.aborted ? "refused" : !have ? "first" : have.value === op.value ? "same" : "conflict";
        if (said !== should) fault(7, `${id} observed ${op.key}=${op.value}: ${show(said)}, should be ${should}`);
        if (should === "first") board.set(op.key, { value: op.value, agents: new Set([id]), others: new Set() });
        if (should === "same") have!.agents.add(id);
        if (should === "conflict") have!.others.add(op.value);
      }
      trace.push([clock.t - T0, id, op.do, said]);
      account(`after ${id} did ${op.do}`);
    }
    if (plan.end === "throw") throw new Error("the plan ends so");
    if (plan.end === "never") { if (plan.polite) await aborted(ctx); else await never(); }
    return "whole";
  };

  const s = start(r, tree.plan.role, perform(tree.plan));
  for (const c of tree.cancels) clock.timers.set(() => swarm.cancel("from outside", c.id), c.at);
  await clock.advance(r.latest - T0);
  const p = s.box.ended;
  if (!p) { fault(s.box.error ? 3 : 5, `run ${s.box.error ? `rejected: ${show(s.box.error)}` : "did not resolve by the root's deadline plus graceMs"}`); return { faults, text: "", counts }; }
  const text = JSON.stringify([p.outcome, p.record, r.events, swarm.observations(), trace, p.at]);
  await clock.advance(200);
  const rec = swarm.record();
  // A task that outlived its agent may still ask to spawn, and that is a recorded refusal ("ended") like any other.
  const late = JSON.stringify([{ ...rec, refusals: [] }, swarm.observations()]);
  if (late !== JSON.stringify([{ ...p.record, refusals: [] }, JSON.parse(text)[3]])) fault(5, "the record or the board changed after run had resolved");

  for (const a of rec.agents) {
    count(a.status);
    if (a.status === "running" || a.endedAt === undefined || a.endedAt > p.at) fault(3, `${a.id} is ${a.status}, ended at ${a.endedAt}, and run resolved at ${p.at}`);
    if (r.kinds("ended", a.id).length !== 1) fault(3, `${a.id} has ${r.kinds("ended", a.id).length} ended events`);
    const did = spawned.get(a.id) ?? { got: [], refused: 0 };
    if (!isDeepStrictEqual(a.children, did.got)) fault(3, `${a.id} spawned ${show(did.got)}, the record says ${show(a.children)}`);
    if (rec.refusals.filter((x) => x.agentId === a.id).length !== did.refused || r.kinds("refused", a.id).length !== did.refused) fault(3, `${a.id} was refused ${did.refused} times, the record and the events say otherwise`);
    if (a.parentId !== null) {
      const parent = byId(rec, a.parentId);
      if (a.deadlineAt > parent.deadlineAt) fault(1, `${a.id}'s deadline is after its parent's`);
      if ((parent.endedAt ?? 0) < (a.endedAt ?? 0)) fault(3, `${a.id} ended after its parent`);
      const under = (id: string, d: Dim): number => own(id)[d] + byId(rec, id).children.reduce((n, k) => n + under(k, d), 0);
      for (const d of DIMS) if (a.returned?.[d] !== a.budget[d] - under(a.id, d)) fault(1, `${a.id} returned ${a.returned?.[d]} ${d} of ${a.budget[d]}, ${under(a.id, d)} were spent`);
    }
  }
  // `spent` may be the agent's own, or its own with what its ended children spent: the brief's two sentences differ.
  const inclusive = (id: string, d: Dim): number => own(id)[d] + byId(rec, id).children.reduce((n, k) => n + inclusive(k, d), 0);
  if (!rec.agents.every((a) => DIMS.every((d) => a.spent[d] === own(a.id)[d])) && !rec.agents.every((a) => DIMS.every((d) => a.spent[d] === inclusive(a.id, d)))) fault(1, "the record's spent is not what the agents were charged");
  if (frames.faults.length) fault(2, frames.faults.join("; "));
  if (frames.mostInUse > r.limits.concurrency) fault(2, `${frames.mostInUse} frames in use, ${r.limits.concurrency} allowed`);
  if (frames.made.some((f) => f.disposed !== 1)) fault(4, `frames disposed of ${show(frames.made.map((f) => f.disposed))} times`);
  if (!isDeepStrictEqual(r.events.map((e) => e.seq), r.events.map((_, i) => i + 1))) fault(6, "the events are not numbered 1, 2, 3, …");
  if (!isDeepStrictEqual(plain(swarm.observations()), [...board].map(([key, o]) => ({ key, value: o.value, agents: [...o.agents] })))) fault(7, `the board is ${show(swarm.observations())}`);
  const others = [...board].flatMap(([key, o]) => [...o.others].map((v) => `${key}=${v}`)).sort();
  if (!isDeepStrictEqual(rec.conflicts.map((c) => `${c.key}=${c.second.value}`).sort(), others)) fault(7, `conflicts ${show(rec.conflicts)}, should be ${show(others)}`);
  if (rec.conflicts.some((c) => c.first.value !== board.get(c.key)?.value || !c.first.agentId || !c.second.agentId)) fault(7, `a conflict without its first source: ${show(rec.conflicts)}`);
  return { faults, text, counts };
}

const TREES = 600;
let played: Promise<{ faults: Faults; counts: Record<string, number> }> | null = null;
/** All trees, played once for the eight cases: each tree three times, plainly twice and once with every copy spoiled. */
function allTrees() {
  return (played ??= (async () => {
    const faults: Faults = {}; const counts: Record<string, number> = {}; let hung = 0;
    const take = (p: number, what: string[]) => { (faults[p] ??= []).push(...what); };
    for (let seed = 1; seed <= TREES; seed += 1) {
      const tree = makeTree(seed);
      const before = strays.length;
      const turns: { faults: Faults; text: string; counts: Record<string, number> }[] = [];
      for (const vandal of [false, false, true]) {
        const ran = await within(playTree(tree, vandal), CASE_MS).catch((e: unknown) => String(e instanceof Error ? e.message : e));
        if (typeof ran === "string") { take(5, [`tree ${seed}: ${ran}`]); hung += 1; break; }
        turns.push(ran);
      }
      if (turns[0]) for (const [p, f] of Object.entries(turns[0].faults)) take(Number(p), f);
      if (turns[0]) for (const [k, n] of Object.entries(turns[0].counts)) counts[k] = (counts[k] ?? 0) + n;
      if (turns[1] && turns[0].text !== turns[1].text) take(6, [`tree ${seed}: two runs of the same tasks differ${firstDifference(turns[0].text, turns[1].text)}`]);
      if (turns[2] && turns[0].text !== turns[2].text) take(8, [`tree ${seed}: a run whose copies were spoiled differs${firstDifference(turns[0].text, turns[2].text)}`]);
      if (strays.length > before) take(5, [`tree ${seed}: an error that reached the process: ${strays[before]}`]);
      if (hung >= 5 || Object.values(faults).reduce((n, f) => n + f.length, 0) > 2_000) break;
    }
    return { faults, counts };
  })());
}
function firstDifference(a: string, b: string) { let i = 0; while (i < a.length && a[i] === b[i]) i += 1; return ` at …${a.slice(Math.max(0, i - 60), i + 40)}… / …${b.slice(Math.max(0, i - 20), i + 40)}…`; }
const PROPERTIES: [string, string][] = [
  ["budgets", "Budgets hold: the accounting is true after every operation, no charge succeeds beyond a budget, what was not spent goes back."],
  ["limits", "Limits hold: agents, depth, frames in use, never a frame with two agents, never a lane with two."],
  ["nothing-lost", "Nothing is lost: every spawn call ends as an agent or a refusal, every agent ends once, run resolves after all of them."],
  ["no-standing-still", "No standing still: no join while holding, queues are served in order, every frame is disposed of at the end."],
  ["guest", "A task is a guest: run still resolves in time, and nothing else is touched."],
  ["order", "Order and ids: ids by spawn calls alone, join in the order asked, the same tasks give the same record and events."],
  ["observations", "Observations are kept: a first value is never replaced, a different one is a conflict with both sources."],
  ["copies", "Copies: what the swarm gives can be changed by the caller without changing the swarm."],
];
PROPERTIES.forEach(([name, says], i) => {
  add(`property-${i + 1}-${name}`, says, async () => {
    const { faults, counts } = await allTrees();
    const f = faults[i + 1] ?? [];
    ok(f.length === 0, `no fault in ${TREES} generated trees`, `${f.length}: ${f.slice(0, 3).join(" | ")}`);
    // A swarm that did nothing would have no faults either.
    for (const what of ["done", "failed", "stopped", "role", "depth", "agents", "budget", "cancelled", "frame", "lane", "held for good"]) ok((counts[what] ?? 0) >= 10, `trees in which "${what}" happens`, counts);
  });
  cases[cases.length - 1].slow = true;
});

// ── Running them ──

/** Errors that reached the process. A swarm that lets a task's rejection escape is not keeping it to that agent. */
const strays: string[] = [];
function within<T>(p: Promise<T>, ms: number): Promise<T> {
  let t: ReturnType<typeof setTimeout>;
  return Promise.race([p, new Promise<never>((_, reject) => { t = setTimeout(() => reject(new Mismatch(`expected an end, came nothing within ${ms / 1_000} real seconds`)), ms); })]).finally(() => clearTimeout(t));
}
async function runCase(c: Case): Promise<string | null> {
  const before = strays.length;
  try {
    await within(Promise.resolve().then(c.run), c.slow ? SLOW_CASE_MS : CASE_MS);
    await turn(); await turn();
    return strays.length > before && !c.slow ? `expected no error outside the swarm, came ${strays[before]}` : null;
  } catch (e) {
    return e instanceof Mismatch ? e.message : `expected no error, came ${e instanceof Error ? `${e.name}: ${e.message}` : show(e)}`;
  }
}
type Word = { start: number } | { end: number; fault: string | null };
const wanted = process.argv.slice(2).filter((a) => !a.startsWith("--"));
const chosen = cases.filter((c) => wanted.length === 0 || wanted.some((w) => c.id.includes(w)));

/** The child: runs the cases from a number on and reports each. */
async function work(from: number) {
  process.on("unhandledRejection", (e) => { strays.push(show(e)); });
  process.on("uncaughtException", (e) => { strays.push(show(e)); });
  const say = (w: Word) => new Promise<void>((r) => { process.send!(w, () => r()); });
  for (let i = from; i < chosen.length; i += 1) { await say({ start: i }); await say({ end: i, fault: await runCase(chosen[i]) }); }
  process.exit(0);
}
/** The parent: prints, and starts a new child behind a case that blocked or killed the last one. */
async function examine() {
  const twice = cases.map((c) => c.id).filter((id, i, all) => all.indexOf(id) !== i);
  if (twice.length) throw new Error(`case ids used twice: ${twice.join(", ")}`);
  const failed: string[] = [];
  const report = (i: number, fault: string | null) => {
    if (fault) failed.push(chosen[i].id);
    console.log(`${fault ? "FAIL" : "PASS"} ${chosen[i].id} — ${chosen[i].says}${fault ? `\n     ${fault.replace(/\n/g, "\\n")}` : ""}`);
  };
  let next = 0;
  while (next < chosen.length) {
    const began = next;
    await new Promise<void>((done) => {
      const childProcess = fork(process.argv[1], [...process.argv.slice(2)], { env: { ...process.env, SWARM_EXAM_FROM: String(next) } });
      let current = -1; let timer: ReturnType<typeof setTimeout> | undefined; let blocked = false;
      const watch = (ms: number) => { clearTimeout(timer); timer = setTimeout(() => { blocked = true; childProcess.kill("SIGKILL"); }, ms); };
      watch(WATCHDOG_MS * 3);
      childProcess.on("message", (w: Word) => {
        if ("start" in w) { current = w.start; watch(WATCHDOG_MS + (chosen[current].slow ? SLOW_CASE_MS : 0)); } else { report(w.end, w.fault); next = w.end + 1; current = -1; }
      });
      childProcess.on("close", (code) => {
        clearTimeout(timer);
        if (current >= 0) { report(current, blocked ? "expected an end, came a process that no longer answers" : `expected an end, came the end of the process (exit ${code})`); next = current + 1; }
        done();
      });
    });
    if (next === began) { console.log(`FAIL the cases cannot be started from ${chosen[next].id} on`); process.exit(1); }
  }
  console.log(`\n${chosen.length - failed.length} of ${chosen.length} cases passed`);
  console.log(failed.length ? `${failed.length} check(s) failed: ${failed.join(", ")}` : "All checks passed");
  process.exit(failed.length ? 1 : 0);
}

if (process.argv.includes("--list")) {
  for (const c of chosen) console.log(`${c.id} — ${c.says}${c.assumes ? `\n     assumes: ${c.assumes}` : ""}`);
  console.log(`${chosen.length} cases`);
} else if (process.env.SWARM_EXAM_FROM !== undefined && process.send) {
  void work(Number(process.env.SWARM_EXAM_FROM));
} else {
  void examine();
}
