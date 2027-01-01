/**
 * The swarm: runs agents, hands out frames and lanes, and keeps the record.
 *
 * Every change goes the same way. A public operation runs inside `act`; it looks up in tables.ts what follows from
 * the state it finds, and changes the state. Code that is not ours (abort listeners, the frame provider, onEvent,
 * onRecord) is only called once the change is complete, so whatever it calls back finds a consistent swarm.
 *
 * The clock decides, not the timers. `act` reads it once and first does everything that had fallen due by then: all
 * agents past their deadline are stopped, then those past their grace period abandoned. Timers only see to it that
 * somebody looks, so every timer and every call goes through `act`: those of a task, questions included, and those
 * of the swarm's owner. A timer that fires too early is set again.
 *
 * What is decided and what follows from it is one change. Between two changes other code may run and the clock move,
 * so nothing that was found out in one of them still holds in the next.
 */
import { CARVED, carve, carvedOf, isCount, left, settleAccount, type Account, type Carved } from "./ledger";
import {
  AGENT_LIFE, FINAL_STATUS, LANE_LIFE, PERMISSIONS, SLOT_LIFE, SPAWN_REFUSALS, USE_LIFE, graceOf,
  type AgentPhase, type LaneState, type Operation, type SlotHappening, type SlotState, type UseState, type Verdict,
} from "./tables";
import {
  DEFAULT_SWARM_LIMITS, ROLE_PROFILES, SwarmCancelled, SwarmMisuse,
  type AgentBudget, type AgentContext, type AgentEvent, type AgentEventKind, type AgentHandle, type AgentOutcome,
  type AgentRecord, type AgentRole, type AgentSpec, type AgentStatus, type FrameProvider, type RefusalReason,
  type SwarmConflict, type SwarmLimits, type SwarmRecord, type Timers,
} from "./types";

const PERSON_TEXT = 200;
const LABEL = 120;
const KEY = 200;
const VALUE = 2_000;
/** What a task can make grow is bounded: keys on the board, other values remembered for one key, entries listed. */
const KEYS = 2_000;
const OTHER_VALUES = 20;
const LISTED = 200;
/** The most a caller may set. Trees and queues are walked whole, some of it by recursion. */
const MOST = { concurrency: 64, maxAgents: 256, maxDepth: 16 };
/** The longest delay setTimeout keeps; a longer one would fire at once. */
const LONGEST_TIMER = 2 ** 31 - 1;
/**
 * How many milliseconds a timer that fired before its time on the clock may be set again for, all in all. A clock that
 * is further behind was set back, and then the timers are what is left to go by.
 */
const EARLY_TIMER = 50;

const NO_END = "no end in time";
const PARENT_ENDED = "parent ended";
const TIME_UP = "budget: time";

interface Agent extends Account {
  id: string;
  parent: Agent | null;
  children: Agent[];
  role: AgentRole;
  goal: string;
  area?: string;
  depth: number;
  budget: AgentBudget;
  phase: AgentPhase;
  status: AgentStatus;
  /** Why it was cancelled, or why it failed. */
  reason?: string;
  verdict: Verdict;
  value?: unknown;
  startedAt: number;
  endedAt?: number;
  deadlineAt: number;
  current?: string;
  frameWaitMs: number;
  frameHeldMs: number;
  controller: AbortController;
  stopDeadline: () => void;
  /** When its grace period ends; set when it is stopped. */
  graceEndAt: number;
  stopGrace: () => void;
  /** Frames and lanes it waits for or is inside of. */
  uses: Set<Use>;
  /** Joins that still wait for a child. */
  joins: Set<{ waitingFor: Set<Agent>; finish: () => void }>;
  /** Dimensions whose refusal was already reported. */
  refusedDimensions: Set<string>;
}

/** One use of a frame (`lane` is null) or of a lane. */
interface Use {
  agent: Agent;
  lane: string | null;
  state: UseState;
  /** When it asked; once inside, when it got in. */
  since: number;
  ready: Promise<void>;
  admit: () => void;
  refuse: (error: unknown) => void;
}

interface Slot<F> {
  state: SlotState;
  frame?: F;
  /** The use that counts on the frame being made here, or the one that holds it. */
  use: Use | null;
  /** The use its making was started for; the one that is told when it fails. */
  startedFor: Use | null;
}

interface Lane {
  state: LaneState;
  queue: Use[];
}

const noop = () => {};

/** Keeps a promise nobody waits for from ending the process when it rejects. Whoever awaits it still sees the error. */
function quiet<T>(promise: Promise<T>): Promise<T> {
  promise.catch(noop);
  return promise;
}

/** Calls code of the caller whose failure must not matter, whether it throws or rejects. */
function swallow(fn: () => unknown): void {
  try {
    quiet(Promise.resolve(fn()));
  } catch {
    // The caller's own callback failed; the swarm goes on.
  }
}

/** The first `max` code units, without half a character at the end: such a text cannot be encoded. */
function cut(value: string, max: number): string {
  return value.slice(0, max).replace(/[\uD800-\uDBFF]$/, "");
}

/** A short text for a person. Only plain values become text: an object could carry anything. */
function text(value: unknown, max: number): string {
  if (typeof value === "string") return cut(value, max);
  return typeof value === "number" || typeof value === "boolean" ? String(value) : "";
}

/**
 * One property of a value a task passed in, which may be anything. One that throws when read gives null: unlike
 * undefined that is never "not given", so it is refused wherever a number or a role is needed.
 */
function read(from: unknown, name: PropertyKey): unknown {
  try {
    return (from as Record<PropertyKey, unknown> | null | undefined)?.[name];
  } catch {
    return null;
  }
}

/** The message of what a task threw, or the plain value itself. Of anything else only that it was thrown. */
function messageOf(error: unknown): string {
  if (typeof error === "function" || typeof error === "symbol") return "unknown error";
  if (typeof error !== "object" || error === null) return String(error);
  const message = read(error, "message");
  return typeof message === "string" ? message : "[object Object]";
}

function profileOf(role: unknown) {
  return typeof role === "string" && Object.hasOwn(ROLE_PROFILES, role) ? ROLE_PROFILES[role as AgentRole] : undefined;
}

/** Reads the four values once; what is not an object asks for nothing. */
function readBudget(budget: unknown): Partial<AgentBudget> {
  const value = (name: keyof AgentBudget) => read(budget, name) as number | undefined;
  return { steps: value("steps"), modelCalls: value("modelCalls"), tokens: value("tokens"), wallClockMs: value("wallClockMs") };
}

function readLimits(given: Partial<Omit<SwarmLimits, "budget">> & { budget?: Partial<AgentBudget> } = {}): SwarmLimits {
  const standard = DEFAULT_SWARM_LIMITS;
  const number = (name: string, value: number | undefined, otherwise: number, least: number, most = Infinity) => {
    const chosen = value === undefined ? otherwise : value;
    if (!isCount(chosen) || chosen < least) throw new RangeError(`${name} must be a whole number of at least ${least}`);
    if (chosen > most) throw new RangeError(`${name} must not be above ${most}`);
    return chosen;
  };
  const budget = readBudget(given.budget);
  return {
    concurrency: number("concurrency", given.concurrency, standard.concurrency, 1, MOST.concurrency),
    maxAgents: number("maxAgents", given.maxAgents, standard.maxAgents, 1, MOST.maxAgents),
    maxDepth: number("maxDepth", given.maxDepth, standard.maxDepth, 0, MOST.maxDepth),
    budget: {
      steps: number("budget.steps", budget.steps, standard.budget.steps, 0),
      modelCalls: number("budget.modelCalls", budget.modelCalls, standard.budget.modelCalls, 0),
      tokens: number("budget.tokens", budget.tokens, standard.budget.tokens, 0),
      wallClockMs: number("budget.wallClockMs", budget.wallClockMs, standard.budget.wallClockMs, 1),
    },
    graceMs: number("graceMs", given.graceMs, standard.graceMs, 0),
  };
}

export class Swarm<F = unknown> {
  private readonly id: string;
  private readonly limits: SwarmLimits;
  private readonly provider?: FrameProvider<F>;
  private readonly now: () => number;
  private readonly timers: Timers;
  private readonly onEvent?: (e: AgentEvent) => void;
  private readonly onRecord?: (r: SwarmRecord) => void;

  private readonly agents = new Map<string, Agent>();
  /** The handles given out. A handle is known by itself and not by its id, which another swarm's has too. */
  private readonly handles = new WeakMap<object, Agent>();
  private root: Agent | null = null;
  private finish: (agent: Agent) => void = noop;
  private startedAt: number;
  private cancelled?: string;
  /** The clock as it was read for the change under way. One reading, so that nothing changes order within a change. */
  private at: number;

  private slots: Slot<F>[] = [];
  private frameQueue: Use[] = [];
  private framesMade = 0;
  /** Every frame this pool was ever given: one that comes again would be in two hands, or was disposed of. */
  private readonly knownObjects = new WeakSet<object>();
  private readonly knownValues = new Set<unknown>();
  private readonly lanes = new Map<string, Lane>();

  private readonly board = new Map<string, { value: string; agents: string[]; others: Set<string> }>();
  private readonly conflicts: SwarmConflict[] = [];
  private conflictsNotListed = 0;
  private readonly refusals: SwarmRecord["refusals"] = [];
  private refusalsNotListed = 0;

  /** Whether a timer of 0 ms was seen to come at once. A browser's may take some milliseconds. */
  private promptTimers = false;

  private seq = 0;
  private depth = 0;
  private reporting = false;
  /** How many calls into code that is not ours were made so far. */
  private called = 0;
  /** Calls into code that is not ours, made as soon as the change under way is complete. */
  private readonly calls: (() => void)[] = [];
  /** Copies of the record that the change under way owes to onRecord. */
  private readonly recordsDue: (() => void)[] = [];
  /** Events and records, given out in order. */
  private readonly reports: (() => void)[] = [];

  constructor(options: {
    id: string;
    limits?: Partial<Omit<SwarmLimits, "budget">> & { budget?: Partial<AgentBudget> };
    frames?: FrameProvider<F>;
    now?: () => number;
    timers?: Timers;
    onEvent?: (e: AgentEvent) => void;
    onRecord?: (r: SwarmRecord) => void;
  }) {
    this.id = options.id;
    this.limits = readLimits(options.limits);
    this.provider = options.frames;
    this.now = options.now ?? (() => Date.now());
    this.timers = options.timers ?? {
      set: (fn, ms) => setTimeout(fn, ms),
      clear: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
    };
    this.onEvent = options.onEvent;
    this.onRecord = options.onRecord;
    this.startedAt = this.at = this.now();
  }

  // ── The public surface ──

  /** Once. A second call rejects with a RangeError. */
  async run<R>(root: Omit<AgentSpec<R, F>, "budget"> & { budget?: Partial<AgentBudget> }): Promise<{ outcome: AgentOutcome<R>; record: SwarmRecord }> {
    const once = () => {
      if (this.root) throw new RangeError("a swarm runs once");
    };
    once();
    // Read before anything is started: a specification that throws here rejects the run and leaves nothing behind.
    const { role, goal, area, task, budget: given } = root;
    const asked = readBudget(given);
    once();
    if (!profileOf(role)) throw new RangeError("the root needs a role the swarm knows");
    const lowered = (name: keyof AgentBudget) => {
      const value = asked[name];
      if (value === undefined) return this.limits.budget[name];
      if (!isCount(value)) throw new RangeError(`budget.${name} must be a whole number of at least 0`);
      return Math.min(value, this.limits.budget[name]);
    };
    const budget = { ...carvedOf(lowered), wallClockMs: lowered("wallClockMs") };
    return new Promise((resolve) => {
      this.finish = (agent) => resolve({ outcome: this.outcomeOf<R>(agent), record: this.recordNow() });
      this.act(() => {
        this.startedAt = this.at;
        const agent = this.addAgent(null, { role, goal, area, task }, budget);
        if (this.cancelled !== undefined) this.stop(agent, "cancel", this.cancelled);
      });
    });
  }

  cancel(reason: string, agentId?: string): void {
    this.act(() => {
      const why = text(reason, PERSON_TEXT) || "cancelled";
      // Before run there is nobody to stop yet. A person's stop is not lost because it came early: run starts stopped.
      if (!this.root && agentId === undefined) this.cancelled ??= why;
      const agent = agentId === undefined ? this.root : this.agents.get(agentId);
      if (!agent || agent.phase === "ended") return;
      // Also when something else had stopped the root already: that somebody asked for the end is worth keeping.
      if (agent === this.root) this.cancelled ??= why;
      this.stop(agent, "cancel", why);
    });
  }

  record(): SwarmRecord {
    return this.ask(() => this.recordNow());
  }

  private recordNow(): SwarmRecord {
    const agents: AgentRecord[] = [];
    const visit = (agent: Agent) => {
      agents.push(this.recordOf(agent));
      agent.children.forEach(visit);
    };
    if (this.root) visit(this.root);
    return {
      id: this.id,
      limits: { ...this.limits, budget: { ...this.limits.budget } },
      startedAt: this.startedAt,
      ...(this.root?.endedAt !== undefined && { endedAt: this.root.endedAt }),
      agents,
      conflicts: this.conflicts.map((c) => ({ ...c, first: { ...c.first }, second: { ...c.second } })),
      conflictsNotListed: this.conflictsNotListed,
      refusals: this.refusals.map((r) => ({ ...r })),
      refusalsNotListed: this.refusalsNotListed,
      ...(this.cancelled !== undefined && { cancelled: this.cancelled }),
    };
  }

  observations(): { key: string; value: string; agents: string[] }[] {
    return this.ask(() => [...this.board].map(([key, entry]) => ({ key, value: entry.value, agents: [...entry.agents] })));
  }

  // ── How a change is made ──

  private act<T>(change: () => T): T {
    const outermost = this.depth === 0;
    this.depth += 1;
    try {
      if (outermost) {
        this.at = this.now();
        this.catchUp();
      }
      return change();
    } finally {
      if (outermost) for (let take = this.recordsDue.shift(); take; take = this.recordsDue.shift()) take();
      this.depth -= 1;
      if (outermost) this.callOut();
    }
  }

  /** Does what has fallen due at the clock's reading. Every deadline first: the grace period counts from there. */
  private catchUp(): void {
    for (const a of this.agents.values()) if (this.overdue(a)) this.stop(a, "deadline", TIME_UP);
    // What settles at the very end of its grace period is in time, so only later is over.
    for (const a of this.agents.values()) if (a.phase === "stopping" && this.at > a.graceEndAt) this.abandon(a);
  }

  private overdue(agent: Agent): boolean {
    return AGENT_LIFE[agent.phase].deadline !== null && this.at >= agent.deadlineAt;
  }

  /**
   * A question changes nothing and leaves no trace of its own. What had fallen due happens first, as with any call:
   * the answer is the one the next call will find, and a loop of questions cannot hold the run. Code that a look calls
   * may take time, so it looks again until a look called nobody; each that did has stopped or ended an agent.
   */
  private ask<T>(answer: () => T): T {
    let before: number;
    do {
      before = this.called;
      this.act(noop);
    } while (this.called !== before);
    return answer();
  }

  private callOut(): void {
    for (let call = this.calls.shift(); call; call = this.calls.shift()) {
      this.called += 1;
      swallow(call);
    }
    // A callback that changes the swarm gets here again; its events wait until the ones before them were given out.
    if (this.reporting) return;
    this.reporting = true;
    for (let report = this.reports.shift(); report; report = this.reports.shift()) {
      this.called += 1;
      swallow(report);
    }
    this.reporting = false;
  }

  private emit(agent: Agent, kind: AgentEventKind, more: Pick<AgentEvent, "label" | "ok" | "durationMs" | "data"> = {}): void {
    const event: AgentEvent = { seq: ++this.seq, swarmId: this.id, agentId: agent.id, parentId: agent.parent?.id ?? null, t: this.at, kind, ...more };
    if (event.label !== undefined) event.label = text(event.label, LABEL);
    const { onEvent } = this;
    if (onEvent) this.reports.push(() => onEvent(event));
  }

  private reportRecord(): void {
    const { onRecord } = this;
    if (!onRecord) return;
    // Taken when the change is complete: in the middle of one look it would show agents running that are over by then.
    let record: SwarmRecord;
    this.recordsDue.push(() => void (record = this.recordNow()));
    this.reports.push(() => onRecord(record));
  }

  /**
   * A timer in parts: the host's timers can be too short for it. Each part looks at the clock when it fires, and the
   * next one covers what is left by then, so that lateness does not add up. When the last one fires before its time on
   * the clock, as Node's do by a millisecond, what is missing is waited for. `first` is the longest the first part may
   * be. Returns what stops it.
   */
  private after(ms: number, fn: () => void, first = LONGEST_TIMER): () => void {
    const end = this.at + ms;
    let rest = ms;
    let patience = EARLY_TIMER;
    /** By how much a timer set again was early itself. The first may also seem early because the clock was set back. */
    let early = 0;
    let handle: unknown;
    let stopped = false;
    const arm = (longest = LONGEST_TIMER) => {
      const from = this.at;
      const part = Math.min(rest, longest);
      rest -= part;
      handle = this.timers.set(() => this.act(() => {
        if (part === 0 && this.at === from) this.promptTimers = true;
        if (stopped) return;
        const missing = end - this.at;
        if (rest > 0) rest = Math.max(0, Math.min(rest, missing));
        else {
          if (patience < EARLY_TIMER) early = Math.max(early, part - (this.at - from));
          if (missing <= 0 || missing + early > patience) return fn();
          rest = missing + early;
          // At least 1 each time, so that a clock that stands still does not go on for ever.
          patience -= Math.max(1, rest);
        }
        arm();
      }), part);
    };
    arm(first);
    return () => {
      stopped = true;
      this.timers.clear(handle);
    };
  }

  // ── Agents: start, stop, settle, end ──

  private addAgent(parent: Agent | null, spec: Pick<AgentSpec<unknown, F>, "role" | "goal" | "area" | "task">, budget: AgentBudget): Agent {
    const agent: Agent = {
      id: parent ? `${parent.id}.${parent.children.length + 1}` : "a0",
      parent,
      children: [],
      role: spec.role,
      goal: text(spec.goal, PERSON_TEXT),
      depth: parent ? parent.depth + 1 : 0,
      budget,
      spent: { steps: 0, modelCalls: 0, tokens: 0 },
      returned: null,
      phase: "open",
      status: "running",
      verdict: "nothing",
      startedAt: this.at,
      // Cut here as well: on a clock with fractions the sum may be rounded up past it.
      deadlineAt: Math.min(this.at + budget.wallClockMs, parent?.deadlineAt ?? Infinity),
      frameWaitMs: 0,
      frameHeldMs: 0,
      controller: new AbortController(),
      stopDeadline: noop,
      graceEndAt: Infinity,
      stopGrace: noop,
      uses: new Set(),
      joins: new Set(),
      refusedDimensions: new Set(),
    };
    if (spec.area !== undefined) agent.area = text(spec.area, PERSON_TEXT);
    this.agents.set(agent.id, agent);
    if (parent) parent.children.push(agent);
    else this.root = agent;
    agent.stopDeadline = this.after(budget.wallClockMs, () => this.stop(agent, "deadline", TIME_UP));
    this.emit(agent, "spawned", { label: agent.goal, data: { role: agent.role, depth: agent.depth, steps: budget.steps } });
    this.reportRecord();

    const { task } = spec;
    const context = this.contextFor(agent);
    // In a later microtask, and through a promise: a task may throw at once or return something that is no promise.
    // One whose agent is over by then is not started: nothing it did would be in the record.
    Promise.resolve()
      .then(() => {
        if (!this.ask(() => AGENT_LIFE[agent.phase].task_settled)) return undefined;
        if (typeof task !== "function") throw new TypeError("the task is not a function");
        return task.call(spec, context);
      })
      .then(
        (value) => this.act(() => this.taskSettled(agent, "value", value)),
        (error) => {
          // Read before anything is decided: a message can be a getter that cancels this very agent.
          const message = messageOf(error);
          this.act(() => this.taskSettled(agent, "error", message));
        },
      );
    return agent;
  }

  /** Cancels an agent and all its descendants. Whoever was stopped or failed before keeps the first cause. */
  private stop(agent: Agent, happening: "cancel" | "deadline", reason: string): void {
    const stopped: Agent[] = [];
    // Children first, so that their timers fire before their parent's.
    const visit = (a: Agent) => {
      a.children.forEach(visit);
      const next = AGENT_LIFE[a.phase][happening];
      if (!next) return;
      a.phase = next;
      if (a.verdict !== "failure") a.reason = reason;
      a.stopDeadline();
      stopped.push(a);
    };
    visit(agent);
    for (const a of stopped) {
      this.dropWaits(a);
      if (a.phase === "stopping") {
        // From the deadline when that was noticed late, so that lateness does not add up.
        a.graceEndAt = Math.min(this.at, a.deadlineAt) + graceOf(a.depth, this.limits);
        // What settles at the very end is in time. A last timer, set only then, comes after all that the task has set
        // for that moment. Where even a timer of 0 ms takes time it would come too late; there the one for the end is at
        // least set after the task was told.
        a.stopGrace = this.after(Math.max(0, a.graceEndAt - this.at), () => {
          if (this.promptTimers) a.stopGrace = this.after(0, () => this.abandon(a));
          else this.abandon(a);
        }, 0);
      }
      this.calls.push(() => a.controller.abort(reason));
    }
  }

  /** `result` is what the task returned, or the message of what it threw. */
  private taskSettled(agent: Agent, how: "value" | "error", result: unknown): void {
    const next = AGENT_LIFE[agent.phase].task_settled;
    if (!next) return;
    // What came first decides: a throw before any cancel is a failure, and stays one.
    agent.verdict = how === "error" && agent.phase === "open" ? "failure" : how;
    agent.phase = next;
    if (how === "value") agent.value = result;
    else agent.reason ??= cut(`failed: ${result}`, PERSON_TEXT);
    this.taskOver(agent);
  }

  /** Children first, whatever their own time says: a parent ends only after them, and its own time is over. */
  private abandon(agent: Agent): void {
    for (const child of agent.children) this.abandon(child);
    const next = AGENT_LIFE[agent.phase].grace_passed;
    if (!next) return;
    agent.phase = next;
    agent.reason = NO_END;
    this.taskOver(agent);
  }

  /** The agent's own work is over, one way or the other. What it still holds is taken back, its children stop. */
  private taskOver(agent: Agent): void {
    agent.stopGrace();
    // The children first: a place given up here must not go to one of them.
    for (const child of agent.children) this.stop(child, "cancel", PARENT_ENDED);
    this.dropWaits(agent);
    for (const use of [...agent.uses]) this.leave(use, "revoked");
    this.endIfChildrenEnded(agent);
  }

  private endIfChildrenEnded(agent: Agent): void {
    if (agent.children.some((child) => child.phase !== "ended")) return;
    const from = agent.phase;
    const next = AGENT_LIFE[from].children_ended;
    if (!next) return;
    agent.status = FINAL_STATUS[from as keyof typeof FINAL_STATUS][agent.verdict];
    agent.phase = next;
    agent.stopDeadline();
    agent.endedAt = this.at;
    agent.current = undefined;
    settleAccount(agent);
    this.emit(agent, "ended", { data: { status: agent.status, ...(agent.reason !== undefined && { reason: agent.reason }) } });
    this.reportRecord();
    if (!agent.parent) {
      for (const slot of this.slots) this.moveSlot(slot, "run_over");
      this.finish(agent);
      return;
    }
    const { parent } = agent;
    for (const join of [...parent.joins]) {
      join.waitingFor.delete(agent);
      if (join.waitingFor.size) continue;
      join.finish();
    }
    this.endIfChildrenEnded(parent);
  }

  // ── What a task is given ──

  private contextFor(agent: Agent): AgentContext<F> {
    return Object.freeze<AgentContext<F>>({
      id: agent.id,
      role: agent.role,
      depth: agent.depth,
      signal: agent.controller.signal,
      remaining: () => this.ask(() => this.remaining(agent)),
      step: (label, detail) => this.step(agent, label, detail),
      charge: (cost) => this.charge(agent, cost),
      canSpawn: (budget) => {
        const asked = budget === undefined ? undefined : readBudget(budget);
        return this.ask(() => {
          const reason = this.spawnRefusal(agent, true, asked === undefined || this.carveFor(agent, asked) !== null);
          return reason ? { ok: false, reason } : { ok: true };
        });
      },
      spawn: (spec) => this.spawn(agent, spec),
      join: (handles) => quiet(this.join(agent, handles)),
      withFrame: (fn) => quiet(this.withFrame(agent, fn)),
      exclusive: (lane, fn) => quiet(this.exclusive(agent, lane, fn)),
      observe: (key, value) => this.act(() => this.observe(agent, key, value)),
    });
  }

  private allowed(agent: Agent, operation: Operation): boolean {
    return PERMISSIONS[agent.phase][operation] === "allowed";
  }

  /** In whole milliseconds, also on a clock with fractions: what this says must be a budget a child can be given. */
  private remaining(agent: Agent): AgentBudget {
    return { ...carvedOf((d) => left(agent, d)), wallClockMs: Math.max(0, Math.floor(agent.deadlineAt - this.at)) };
  }

  private step(agent: Agent, label: string, detail?: { ok?: boolean; durationMs?: number }): boolean {
    // Read before the change begins, here and in charge and spawn: reading can run code of the task.
    const ok = read(detail, "ok");
    const durationMs = read(detail, "durationMs");
    return this.act(() => {
      if (!this.allowed(agent, "step") || !this.spend(agent, { steps: 1 })) return false;
      agent.current = text(label, LABEL);
      this.emit(agent, "step", {
        label: agent.current,
        ...(typeof ok === "boolean" && { ok }),
        ...(typeof durationMs === "number" && Number.isFinite(durationMs) && { durationMs }),
      });
      return true;
    });
  }

  private charge(agent: Agent, cost: { modelCalls?: number; tokens?: number }): boolean {
    const readable = typeof cost === "object" && cost !== null && this.isCost(cost);
    const asked = { modelCalls: read(cost, "modelCalls"), tokens: read(cost, "tokens") } as Partial<Carved>;
    // Nothing is free for everybody, also for a role without models.
    const permitted = ROLE_PROFILES[agent.role].models || CARVED.every((d) => asked[d] === undefined || asked[d] === 0);
    return this.act(() => this.allowed(agent, "charge") && readable && this.spend(agent, asked, permitted));
  }

  /**
   * Whether a cost is a plain object that names no amount but the two charge knows. True for any other would say that
   * it was charged. Names that cannot be listed count too, and so would those of a prototype, so it must have none.
   */
  private isCost(cost: object): boolean {
    try {
      const prototype: unknown = Object.getPrototypeOf(cost);
      if (prototype !== Object.prototype && prototype !== null) return false;
      const others = Reflect.ownKeys(cost).filter((name) => name !== "modelCalls" && name !== "tokens");
      return others.map((name) => read(cost, name)).every((amount) => amount === undefined || amount === 0);
    } catch {
      return false;
    }
  }

  /**
   * All of it or nothing. A dimension that does not cover its part is reported the first time, and so is one the
   * role may not use at all: a refusal is always seen.
   */
  private spend(agent: Agent, cost: Partial<Carved>, permitted = true): boolean {
    const short = CARVED.filter((d) => cost[d] !== undefined && !(permitted && isCount(cost[d]) && cost[d] <= left(agent, d)));
    for (const dimension of short) {
      if (agent.refusedDimensions.has(dimension)) continue;
      agent.refusedDimensions.add(dimension);
      this.emit(agent, "budget", { data: { dimension } });
    }
    if (short.length) return false;
    for (const d of CARVED) agent.spent[d] += cost[d] ?? 0;
    return true;
  }

  private observe(agent: Agent, key: string, value: string): "first" | "same" | "conflict" | "refused" {
    if (!this.allowed(agent, "observe")) return "refused";
    if (typeof key !== "string" || typeof value !== "string" || key.length > KEY || value.length > VALUE) return "refused";
    const entry = this.board.get(key);
    if (!entry) {
      if (this.board.size >= KEYS) return "refused";
      this.board.set(key, { value, agents: [agent.id], others: new Set() });
      return "first";
    }
    if (entry.value === value) {
      if (!entry.agents.includes(agent.id)) entry.agents.push(agent.id);
      return "same";
    }
    if (!entry.others.has(value)) {
      // A value that is no longer remembered cannot be told from a new one, so it is counted each time.
      const remembered = entry.others.size < OTHER_VALUES;
      if (remembered) entry.others.add(value);
      if (remembered && this.conflicts.length < LISTED) {
        this.conflicts.push({ key, first: { agentId: entry.agents[0], value: entry.value }, second: { agentId: agent.id, value }, at: this.at });
      } else this.conflictsNotListed += 1;
      this.emit(agent, "conflict", { label: key });
    }
    return "conflict";
  }

  // ── Spawning and joining ──

  /** What a child would get. Its time is cut to its parent's deadline and is not taken from the parent. */
  private carveFor(agent: Agent, asked: Partial<AgentBudget>): AgentBudget | null {
    const rest = this.remaining(agent);
    const wallClockMs = asked.wallClockMs === undefined ? rest.wallClockMs : asked.wallClockMs;
    const carved = carve(rest, asked);
    return carved && isCount(wallClockMs) ? { ...carved, wallClockMs: Math.min(wallClockMs, rest.wallClockMs) } : null;
  }

  private spawnRefusal(agent: Agent, childRoleKnown: boolean, covered: boolean): RefusalReason | undefined {
    const question = {
      permission: PERMISSIONS[agent.phase].spawn,
      roles: ROLE_PROFILES[agent.role].spawn && childRoleKnown,
      childDepth: agent.depth + 1,
      maxDepth: this.limits.maxDepth,
      agents: this.agents.size,
      maxAgents: this.limits.maxAgents,
      covered,
    };
    return SPAWN_REFUSALS.find((refusal) => refusal.applies(question))?.reason;
  }

  private spawn<R>(agent: Agent, given: AgentSpec<R, F>): AgentHandle<R> | null {
    // Read once, each on its own: a task may pass anything here, and even a spec that throws ends as an agent or a refusal.
    const [role, goal, area, task] = ["role", "goal", "area", "task"].map((name) => read(given, name)) as [AgentRole, string, string | undefined, AgentSpec<R, F>["task"]];
    const asked = readBudget(read(given, "budget"));
    return this.act(() => {
      const budget = this.carveFor(agent, asked);
      const reason = this.spawnRefusal(agent, profileOf(role) !== undefined, budget !== null);
      if (reason || !budget) {
        const why = reason ?? "budget";
        if (this.refusals.length < LISTED) this.refusals.push({ agentId: agent.id, reason: why, goal: text(goal, PERSON_TEXT), at: this.at });
        else this.refusalsNotListed += 1;
        this.emit(agent, "refused", { label: text(goal, LABEL), data: { reason: why } });
        return null;
      }
      const child = this.addAgent(agent, { role, goal, area, task }, budget);
      const handle = Object.freeze({ id: child.id });
      this.handles.set(handle, child);
      return handle;
    });
  }

  private async join<R>(agent: Agent, handles: AgentHandle<R>[]): Promise<AgentOutcome<R>[]> {
    // Read before anything is decided, holes included: reading can run code of the task.
    const given: unknown[] | null = Array.isArray(handles) ? Array.from(handles) : null;
    const { children, answer } = this.act(() => {
      if (!this.allowed(agent, "join")) throw this.cancelledError(agent);
      if (agent.uses.size) throw new SwarmMisuse("join while this agent holds or waits for a frame or a lane");
      if (!given) throw new SwarmMisuse("join takes the handles of spawned agents");
      const children = given.map((handle) => {
        const child = this.handles.get(handle as object);
        if (!child || child.parent !== agent) throw new SwarmMisuse("join takes the handles of this agent's own children");
        return child;
      });
      const waitingFor = new Set(children.filter((child) => child.phase !== "ended"));
      const answer = waitingFor.size > 0 && new Promise<void>((resolve) => {
        const join = { waitingFor, finish: () => (agent.joins.delete(join), resolve()) };
        agent.joins.add(join);
      });
      return { children, answer };
    });
    if (answer) await answer;
    return children.map((child) => this.outcomeOf<R>(child));
  }

  private outcomeOf<R>(agent: Agent): AgentOutcome<R> {
    const { id, status } = agent;
    const result = agent.value as R;
    if (status === "done") return { id, status, result };
    const reason = agent.reason ?? "";
    if (status === "failed") return { id, status, reason };
    return { id, status: "stopped", reason, ...(result !== undefined && { result }) };
  }

  // ── Frames and lanes ──

  private async withFrame<T>(agent: Agent, fn: (frame: F) => Promise<T>): Promise<T> {
    const use = this.act(() => {
      this.admission(agent, "withFrame");
      if (!ROLE_PROFILES[agent.role].frame) throw new SwarmMisuse(`the role ${agent.role} has no frame`);
      if (!this.provider) throw new SwarmMisuse("this swarm has no frames");
      for (const use of agent.uses) throw new SwarmMisuse(`this agent already holds or waits for a ${use.lane === null ? "frame" : "lane"}`);
      const asked = this.newUse(agent, null);
      if (!this.idleSlot()) this.emit(agent, "frame_wait");
      this.frameQueue.push(asked);
      this.serveFrames();
      return asked;
    });
    return this.during(use, () => fn(this.slots.find((s) => s.state === "held" && s.use === use)?.frame as F));
  }

  private async exclusive<T>(agent: Agent, name: string, fn: () => Promise<T>): Promise<T> {
    const use = this.act(() => {
      this.admission(agent, "exclusive");
      if (typeof name !== "string") throw new SwarmMisuse("a lane is named by a text");
      // A frame first, then one lane inside it, and one wait at a time: so two agents cannot wait for each other.
      for (const use of agent.uses) {
        if (use.lane !== null) throw new SwarmMisuse("this agent already holds or waits for a lane");
        if (use.state === "waiting") throw new SwarmMisuse("a lane while this agent waits for a frame");
      }
      const asked = this.newUse(agent, name);
      const lane = this.lanes.get(name) ?? { state: "free", queue: [] };
      if (lane.state === "taken") this.emit(agent, "lane_wait", { label: name });
      this.lanes.set(name, lane);
      lane.queue.push(asked);
      this.serveLane(name);
      return asked;
    });
    return this.during(use, fn);
  }

  /** Whether an agent may ask for a frame or a lane, in the change that asks. The other half of the rule in join. */
  private admission(agent: Agent, operation: "withFrame" | "exclusive"): void {
    if (!this.allowed(agent, operation)) throw this.cancelledError(agent);
    if (agent.joins.size) throw new SwarmMisuse("a frame or a lane while this agent waits for its children");
  }

  private cancelledError(agent: Agent): SwarmCancelled {
    return new SwarmCancelled(PERMISSIONS[agent.phase].withFrame === "ended" ? "this agent has ended" : (agent.reason ?? ""));
  }

  private newUse(agent: Agent, lane: string | null): Use {
    let admit = noop;
    let refuse: (error: unknown) => void = noop;
    const ready = quiet(new Promise<void>((resolve, reject) => ((admit = resolve), (refuse = reject))));
    const use: Use = { agent, lane, state: "waiting", since: this.at, ready, admit, refuse };
    agent.uses.add(use);
    return use;
  }

  /** Waits for the turn, runs the function, gives back. */
  private async during<T>(use: Use, fn: () => Promise<T>): Promise<T> {
    await use.ready;
    try {
      // Cancelled between getting its turn and using it, also by this very look: the function must not start.
      if (!this.ask(() => this.allowed(use.agent, use.lane === null ? "withFrame" : "exclusive"))) throw this.cancelledError(use.agent);
      return await fn();
    } finally {
      this.act(() => this.leave(use, "given_back"));
    }
  }

  /** How long since the use asked or got in, and the clock started again. */
  private lap(use: Use): number {
    const ms = Math.max(0, this.at - use.since);
    use.since = this.at;
    return ms;
  }

  private grant(use: Use): void {
    const next = USE_LIFE[use.state].granted;
    if (!next) return;
    use.state = next;
    const waited = this.lap(use);
    if (use.lane === null) {
      use.agent.frameWaitMs += waited;
      this.emit(use.agent, "frame", { durationMs: waited });
    } else this.emit(use.agent, "lane", { label: use.lane, durationMs: waited });
    use.admit();
  }

  /** Ends a wait with an error. */
  private drop(use: Use, why: "cancelled" | "not made", error: unknown): void {
    const next = USE_LIFE[use.state].dropped;
    if (!next) return;
    use.state = next;
    use.agent.uses.delete(use);
    if (use.lane === null) {
      use.agent.frameWaitMs += this.lap(use);
      this.frameQueue = this.frameQueue.filter((u) => u !== use);
      for (const slot of this.slots) if (slot.use === use) slot.use = null;
      this.emit(use.agent, "frame_failed", { data: { reason: why } });
    } else {
      const lane = this.lanes.get(use.lane);
      if (lane) lane.queue = lane.queue.filter((u) => u !== use);
      this.emit(use.agent, "lane_failed", { label: use.lane });
    }
    use.refuse(error);
  }

  private dropWaits(agent: Agent): void {
    for (const use of [...agent.uses]) this.drop(use, "cancelled", this.cancelledError(agent));
  }

  /** Gives a frame or a lane back, or takes it away from a task that is over. */
  private leave(use: Use, how: "given_back" | "revoked"): void {
    const next = USE_LIFE[use.state][how];
    if (!next) return;
    use.state = next;
    use.agent.uses.delete(use);
    const held = this.lap(use);
    const more = { durationMs: held, ...(how === "revoked" && { data: { revoked: true } }) };
    if (use.lane !== null) {
      this.emit(use.agent, "lane_released", { label: use.lane, ...more });
      const lane = this.lanes.get(use.lane);
      if (lane) lane.state = LANE_LIFE[lane.state].left ?? lane.state;
      this.serveLane(use.lane);
      return;
    }
    use.agent.frameHeldMs += held;
    this.emit(use.agent, "frame_released", more);
    const slot = this.slots.find((s) => s.use === use);
    if (slot) this.moveSlot(slot, how);
    this.serveFrames();
  }

  private serveLane(name: string): void {
    const lane = this.lanes.get(name);
    const next = lane && LANE_LIFE[lane.state].granted;
    if (!lane || !next) return;
    const use = lane.queue.shift();
    if (!use) {
      this.lanes.delete(name);
      return;
    }
    lane.state = next;
    this.grant(use);
  }

  /** Idle frames go to those who asked first; then a frame is made for each of the next, while there is a place. */
  private serveFrames(): void {
    for (let idle = this.idleSlot(); idle && this.frameQueue.length; idle = this.idleSlot()) {
      const use = this.frameQueue.shift()!;
      // The frame that was being made for it is for the next one nobody makes a frame for.
      const spare = this.slots.find((s) => s.use === use);
      if (spare) spare.use = this.frameQueue.find((u) => !this.slots.some((s) => s.use === u)) ?? null;
      this.moveSlot(idle, "granted");
      idle.use = use;
      this.grant(use);
    }
    for (const use of this.frameQueue) {
      if (this.slots.some((s) => s.use === use)) continue;
      const slot = this.emptySlot();
      if (!slot) return;
      this.moveSlot(slot, "needed");
      slot.use = slot.startedFor = use;
      this.makeFrame(slot);
    }
  }

  private idleSlot(): Slot<F> | undefined {
    return this.slots.find((s) => s.state === "idle");
  }

  /** A place without a frame. Places are added as they are needed, up to the limit. */
  private emptySlot(): Slot<F> | undefined {
    const empty = this.slots.find((s) => s.state === "empty");
    if (empty || this.slots.length >= this.limits.concurrency) return empty;
    const added: Slot<F> = { state: "empty", use: null, startedFor: null };
    this.slots.push(added);
    return added;
  }

  private makeFrame(slot: Slot<F>): void {
    const { provider } = this;
    const index = this.framesMade++;
    this.calls.push(() => {
      new Promise<F>((resolve) => resolve(provider!.create(index))).then(
        (frame) => this.act(() => this.frameMade(slot, frame)),
        (error) => this.act(() => this.frameNotMade(slot, error)),
      );
    });
  }

  private frameMade(slot: Slot<F>, frame: F): void {
    const known = (typeof frame === "object" && frame !== null) || typeof frame === "function" ? this.knownObjects : this.knownValues;
    if (known.has(frame as object)) {
      // Not disposed of either: it may be in somebody's hands.
      this.frameNotMade(slot, new Error("the same frame twice"));
      return;
    }
    known.add(frame as object);
    slot.frame = frame;
    this.moveSlot(slot, "made");
    // It goes to whoever asked first, which need not be the one it was made for.
    this.serveFrames();
  }

  private frameNotMade(slot: Slot<F>, error: unknown): void {
    const { startedFor } = slot;
    this.moveSlot(slot, "not_made");
    // Nothing happens to one that was served otherwise or has left. One that only took its place gets a new try.
    if (startedFor) this.drop(startedFor, "not made", error);
    this.serveFrames();
  }

  private moveSlot(slot: Slot<F>, happening: SlotHappening): void {
    const next = SLOT_LIFE[slot.state][happening];
    if (!next) return;
    slot.state = next.to;
    if (next.to !== "held") slot.use = null;
    if (next.to !== "making") slot.startedFor = null;
    if (!next.dispose) return;
    const { provider } = this;
    const frame = slot.frame as F;
    slot.frame = undefined;
    this.calls.push(() => swallow(() => provider!.dispose(frame)));
  }

  // ── The record ──

  private recordOf(agent: Agent): AgentRecord {
    const ended = agent.status !== "running";
    const use = [...agent.uses].find((u) => u.lane === null);
    const soFar = use ? Math.max(0, this.at - use.since) : 0;
    return {
      id: agent.id,
      swarmId: this.id,
      parentId: agent.parent?.id ?? null,
      role: agent.role,
      goal: agent.goal,
      ...(agent.area !== undefined && { area: agent.area }),
      depth: agent.depth,
      status: agent.status,
      ...(ended && agent.reason !== undefined && { reason: agent.reason }),
      budget: { ...agent.budget },
      spent: { ...agent.spent },
      ...(agent.parent && agent.returned && { returned: { ...agent.returned } }),
      startedAt: agent.startedAt,
      ...(agent.endedAt !== undefined && { endedAt: agent.endedAt }),
      deadlineAt: agent.deadlineAt,
      ...(agent.current !== undefined && { current: agent.current }),
      // What is still going on counts up to now.
      frameWaitMs: agent.frameWaitMs + (use?.state === "waiting" ? soFar : 0),
      frameHeldMs: agent.frameHeldMs + (use?.state === "inside" ? soFar : 0),
      children: agent.children.map((child) => child.id),
    };
  }
}
