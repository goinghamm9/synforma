/**
 * One agent, as a scope that owns what it holds: its children, its frame and lanes (held or waited for), its timers
 * and its share of each budget. Three ways lead through it, and each is one method:
 *
 *   cancel   goes down the tree: marks the scope and every living descendant, ends their waits, starts their grace
 *   settle   the task has returned, thrown or been abandoned: everything it still held is taken back
 *   end      no child is left: the budget goes back up, the final status is fixed, the parent is asked to end too
 *
 * A scope passes settle and end exactly once, whatever the reason, and nothing outside it has to be cleaned up.
 */
import type { Board } from "./board";
import { after, attempt, CARVED, cut, handled, isCount, isRole, messageOf, shareOf } from "./guard";
import type { Journal } from "./journal";
import type { FramePool, Lanes, Source, Want } from "./turns";
import { ROLE_PROFILES, SwarmCancelled, SwarmMisuse } from "./types";
import type { AgentBudget, AgentContext, AgentHandle, AgentOutcome, AgentRecord, AgentRole, AgentSpec, CarvedBudget, ObserveAnswer, RefusalReason, SpawnAnswer, SwarmLimits, SwarmRefusal, Timers } from "./types";

export const MAX_TEXT = 200;
const OUT_OF_TIME = "budget: time";
const PARENT_ENDED = "parent ended";
const NO_END = "no end in time";

/** What all scopes of a run share. The counters only ever grow. */
export interface Shared<F> {
  swarmId: string;
  limits: SwarmLimits;
  now: () => number;
  timers: Timers;
  journal: Journal;
  board: Board;
  lanes: Lanes;
  frames: FramePool<F> | null;
  agents: number;
  refusals: SwarmRefusal[];
}

/** A spec as it was read, once: its fields may be getters, or missing, or anything. */
export interface SpecRead { role: unknown; goal: string; area?: string; budget: unknown; task: (ctx: unknown) => unknown }

export function readSpec(spec: unknown): SpecRead {
  try {
    const s = spec as AgentSpec;
    const { role, goal, area, budget, task } = s;
    return {
      role,
      goal: cut(goal, MAX_TEXT),
      ...(area === undefined ? {} : { area: cut(area, MAX_TEXT) }),
      budget: readBudget(budget),
      task: (ctx) => {
        if (typeof task !== "function") throw new TypeError("the task is not a function");
        return task.call(s, ctx as AgentContext);
      },
    };
  } catch {
    return { role: undefined, goal: "", budget: undefined, task: () => undefined };
  }
}

export function readBudget(budget: unknown): Partial<Record<keyof AgentBudget, unknown>> | undefined {
  if (typeof budget !== "object" || budget === null) return undefined;
  const { steps, modelCalls, tokens, wallClockMs } = budget as Partial<Record<keyof AgentBudget, unknown>>;
  return { steps, modelCalls, tokens, wallClockMs };
}

/** A frame or a lane that a scope waits for or has. */
interface Hold {
  /** Undefined for the frame. */
  lane?: { name: unknown };
  /** Since when it waits, then since when it has it. */
  since: number;
  held: boolean;
  /** Ends the wait with an error. */
  refuse(error: unknown): void;
  /** Gives it back to where it came from. */
  leave(clean: boolean): void;
}

type Settled = { how: "returned"; value: unknown } | { how: "threw"; error: unknown } | { how: "abandoned" };

export class AgentScope<F> {
  readonly parentId: string | null;
  readonly depth: number;
  readonly startedAt: number;
  readonly deadlineAt: number;
  readonly children: AgentScope<F>[] = [];
  /** Resolves when the agent has ended; never rejects. */
  readonly whenEnded: Promise<void>;

  /** Why it was cancelled. The first cause stays. */
  cause: string | undefined;
  endedAt: number | undefined;

  private settled: Settled | undefined;
  private outcomeKept: AgentOutcome<unknown> | undefined;
  private announceEnd!: () => void;

  private readonly left: CarvedBudget;
  private readonly spent: CarvedBudget = { steps: 0, modelCalls: 0, tokens: 0 };
  private returned: CarvedBudget | undefined;
  private readonly reportedDimensions = new Set<string>();

  private readonly holds = new Set<Hold>();
  private joining = 0;
  private frameWaitMs = 0;
  private frameHeldMs = 0;
  private current: string | undefined;

  private readonly controller = new AbortController();
  private readonly stopDeadline: () => void;
  private stopGrace: () => void = () => {};

  constructor(
    private readonly shared: Shared<F>,
    private readonly parent: AgentScope<F> | null,
    readonly id: string,
    readonly role: AgentRole,
    private readonly spec: SpecRead,
    private readonly budget: AgentBudget,
  ) {
    this.parentId = parent?.id ?? null;
    this.depth = parent ? parent.depth + 1 : 0;
    this.startedAt = shared.now();
    // The clock may have moved on since the budget was worked out, and the parent's deadline still holds.
    this.deadlineAt = Math.min(this.startedAt + budget.wallClockMs, parent?.deadlineAt ?? Infinity);
    this.left = { steps: budget.steps, modelCalls: budget.modelCalls, tokens: budget.tokens };
    this.whenEnded = new Promise((resolve) => (this.announceEnd = resolve));
    shared.agents += 1;
    parent?.children.push(this);
    this.stopDeadline = after(shared.timers, budget.wallClockMs, () => this.cancel(OUT_OF_TIME));
    shared.journal.event(this, "spawned", { label: spec.goal, data: { role, depth: this.depth, steps: budget.steps } });
    // In a later microtask, so that the one who spawned it has its handle before the task runs.
    void Promise.resolve().then(() => this.start());
  }

  private start(): void {
    if (this.settled) return;
    attempt(() => this.spec.task(this.context())).then(
      (value) => this.settle({ how: "returned", value }),
      (error) => this.settle({ how: "threw", error }),
    );
  }

  // ── The way down, and the two steps of ending ──

  cancel(reason: string): void {
    if (this.endedAt !== undefined || this.cause !== undefined) return;
    this.shared.journal.atomic(() => {
      const stopped = this.living().filter((s) => s.cause === undefined);
      // All are marked before any code of a task can run: a listener on one signal finds its whole subtree cancelled.
      for (const s of stopped) s.cause = reason;
      for (const s of stopped) for (const h of s.holds) if (!h.held) s.release(h, new SwarmCancelled(reason));
      // Children first, so that a parent that only waits for a child which never ends gets its answer before its own
      // grace is over, and can still return what it has.
      for (const s of [...stopped].reverse()) if (!s.settled) s.stopGrace = after(s.shared.timers, s.shared.limits.graceMs, () => s.settle({ how: "abandoned" }));
      for (const s of stopped) s.controller.abort(reason);
    });
  }

  private settle(settled: Settled): void {
    if (this.settled) return;
    this.shared.journal.atomic(() => {
      this.settled = settled;
      this.stopGrace();
      // Left over from calls the task did not wait for, or from a task that did not end. What was in use is not clean.
      for (const h of this.holds) this.release(h, new SwarmCancelled(this.cause ?? "ended"), false);
      for (const child of this.children) child.cancel(PARENT_ENDED);
      this.endIfAlone();
    });
  }

  private endIfAlone(): void {
    if (!this.settled || this.endedAt !== undefined || this.children.some((c) => c.endedAt === undefined)) return;
    const outcome = this.conclude(this.settled);
    this.outcomeKept = outcome;
    this.endedAt = this.shared.now();
    this.stopDeadline();
    if (this.parent) {
      this.returned = { ...this.left };
      for (const d of CARVED) {
        this.parent.left[d] += this.left[d];
        this.left[d] = 0;
      }
    }
    this.shared.journal.event(this, "ended", { data: { status: outcome.status, ...("reason" in outcome ? { reason: outcome.reason } : {}) } });
    this.shared.journal.changed();
    this.announceEnd();
    if (this.parent) this.parent.endIfAlone();
    else this.shared.frames?.close();
  }

  private conclude(settled: Settled): AgentOutcome<unknown> {
    const { id, cause } = this;
    if (settled.how === "abandoned") return { id, status: "stopped", reason: NO_END };
    if (cause !== undefined) return { id, status: "stopped", reason: cause, ...(settled.how === "returned" && settled.value !== undefined ? { result: settled.value } : {}) };
    if (settled.how === "threw") return { id, status: "failed", reason: `failed: ${messageOf(settled.error).slice(0, MAX_TEXT)}` };
    return { id, status: "done", result: settled.value };
  }

  /** This scope and its descendants that have not ended, parents before children. */
  private living(): AgentScope<F>[] {
    return this.endedAt !== undefined ? [] : [this, ...this.children.flatMap((c) => c.living())];
  }

  // ── What a task may do ──

  /** "ended" from the moment the task settled: what runs after that is nobody's work. Changes nothing. */
  private closedBy(): "ended" | "cancelled" | null {
    if (this.settled) return "ended";
    return this.cause !== undefined || this.shared.now() >= this.deadlineAt ? "cancelled" : null;
  }

  /** The same, for an operation. A deadline counts from the moment the clock shows it, also when its timer is late. */
  private refusesWork(): "ended" | "cancelled" | null {
    const closed = this.closedBy();
    if (closed === "cancelled") this.cancel(OUT_OF_TIME);
    return closed;
  }

  private remaining(): AgentBudget {
    return { ...this.left, wallClockMs: Math.max(0, this.deadlineAt - this.shared.now()) };
  }

  private step(label: unknown, detail?: { ok?: unknown; durationMs?: unknown }): boolean {
    const ok = detail?.ok;
    const durationMs = detail?.durationMs;
    if (this.refusesWork() || !this.pay({ steps: 1 })) return false;
    this.current = cut(label, 120);
    this.shared.journal.event(this, "step", {
      label: this.current,
      ...(typeof ok === "boolean" ? { ok } : {}),
      ...(typeof durationMs === "number" && Number.isFinite(durationMs) && durationMs >= 0 ? { durationMs } : {}),
    });
    return true;
  }

  private charge(cost: unknown): boolean {
    if (typeof cost !== "object" || cost === null) return false;
    const { modelCalls, tokens } = cost as { modelCalls?: unknown; tokens?: unknown };
    if (this.refusesWork()) return false;
    return this.pay({ modelCalls, tokens }, ROLE_PROFILES[this.role].models);
  }

  /** All of it or nothing. A dimension that stands in the way is reported once. */
  private pay(cost: Partial<Record<keyof CarvedBudget, unknown>>, allowed = true): boolean {
    const asked = CARVED.filter((d) => cost[d] !== undefined);
    const short = asked.filter((d) => !allowed || !isCount(cost[d]) || (cost[d] as number) > this.left[d]);
    for (const dimension of short) {
      if (this.reportedDimensions.has(dimension)) continue;
      this.reportedDimensions.add(dimension);
      this.shared.journal.event(this, "budget", { data: { dimension } });
    }
    if (!allowed || short.length > 0) return false;
    for (const d of asked) {
      this.left[d] -= cost[d] as number;
      this.spent[d] += cost[d] as number;
    }
    return true;
  }

  /** What a child would get, or why there can be none. Changes nothing. The order of the checks is the brief's. */
  private offer(roleFits: boolean, budget: unknown): { ok: true; budget: AgentBudget } | { ok: false; reason: RefusalReason } {
    const { limits, agents } = this.shared;
    const closed = this.closedBy();
    if (closed) return { ok: false, reason: closed };
    if (!ROLE_PROFILES[this.role].spawn || !roleFits) return { ok: false, reason: "role" };
    if (this.depth + 1 > limits.maxDepth) return { ok: false, reason: "depth" };
    if (agents >= limits.maxAgents) return { ok: false, reason: "agents" };
    const portion = this.portion(budget);
    return portion ? { ok: true, budget: portion } : { ok: false, reason: "budget" };
  }

  private portion(budget: unknown): AgentBudget | null {
    const asked = readBudget(budget);
    const left = this.remaining();
    const steps = asked?.steps;
    if (!asked || !isCount(steps) || steps > left.steps) return null;
    const {
      modelCalls = shareOf(left.modelCalls, steps, left.steps),
      tokens = shareOf(left.tokens, steps, left.steps),
      wallClockMs = left.wallClockMs,
    } = asked;
    if (!isCount(modelCalls) || modelCalls > left.modelCalls || !isCount(tokens) || tokens > left.tokens) return null;
    // Never past this agent's own deadline. Asking for more time than that is not refused, only cut.
    if (wallClockMs !== left.wallClockMs && !isCount(wallClockMs)) return null;
    return { steps, modelCalls, tokens, wallClockMs: Math.min(wallClockMs as number, left.wallClockMs) };
  }

  private canSpawn(budget?: unknown): SpawnAnswer {
    // Without a budget the question is about everything else, and a child of no steps always fits.
    const offer = this.offer(true, budget === undefined ? { steps: 0 } : budget);
    return offer.ok ? { ok: true } : offer;
  }

  private spawn(given: unknown): AgentHandle<unknown> | null {
    const spec = readSpec(given);
    return this.shared.journal.atomic(() => {
      this.refusesWork();
      const { role } = spec;
      const offer = this.offer(isRole(role), spec.budget);
      if (!offer.ok || !isRole(role)) {
        const reason = offer.ok ? "role" : offer.reason;
        this.shared.refusals.push({ agentId: this.id, reason, goal: spec.goal, at: this.shared.now() });
        this.shared.journal.event(this, "refused", { label: spec.goal, data: { reason } });
        return null;
      }
      for (const d of CARVED) this.left[d] -= offer.budget[d];
      const child = new AgentScope<F>(this.shared, this, `${this.id}.${this.children.length + 1}`, role, spec, offer.budget);
      this.shared.journal.changed();
      return Object.freeze({ id: child.id });
    });
  }

  /**
   * Waits for children of this agent only: agents that could wait for each other could stand still. A cancelled agent
   * may still join, because its children are cancelled too and it may want what they have.
   */
  private async join(handles: unknown): Promise<AgentOutcome<unknown>[]> {
    if (this.settled) throw new SwarmCancelled(this.cause ?? "ended");
    if (this.holds.size > 0) throw new SwarmMisuse("join while holding or waiting for a frame or a lane");
    if (!Array.isArray(handles)) throw new SwarmMisuse("join takes a list of handles");
    const children = Array.from(handles, (h: { id?: unknown } | null | undefined) => {
      const id = h?.id;
      const child = this.children.find((c) => c.id === id);
      if (!child) throw new SwarmMisuse("join of something that is not a child of this agent");
      return child;
    });
    this.joining += 1;
    try {
      await Promise.all(children.map((c) => c.whenEnded));
    } finally {
      this.joining -= 1;
    }
    return children.map((c) => c.outcome());
  }

  private async withFrame<T>(fn: (frame: F) => Promise<T>): Promise<T> {
    if (this.refusesWork()) throw new SwarmCancelled(this.cause ?? "ended");
    if (!ROLE_PROFILES[this.role].frame) throw new SwarmMisuse(`withFrame by a ${this.role}, a role without a frame`);
    if (!this.shared.frames) throw new SwarmMisuse("withFrame in a swarm without a frame provider");
    if ([...this.holds].some((h) => !h.lane)) throw new SwarmMisuse("withFrame while this agent already has or waits for a frame");
    return this.during(this.shared.frames, undefined, fn);
  }

  private async exclusive<T>(name: unknown, fn: () => Promise<T>): Promise<T> {
    if (this.refusesWork()) throw new SwarmCancelled(this.cause ?? "ended");
    // It would wait for itself.
    if ([...this.holds].some((h) => h.lane && Object.is(h.lane.name, name))) throw new SwarmMisuse("exclusive in a lane this agent is already in or waits for");
    return this.during(this.shared.lanes.lane(name), { name }, fn);
  }

  /** Waits for a turn, runs fn in it, gives it back. The hold is on the scope's list from the first moment on. */
  private async during<V, T>(source: Source<V>, lane: Hold["lane"], fn: (value: V) => Promise<T>): Promise<T> {
    if (this.joining > 0) throw new SwarmMisuse("a frame or a lane while waiting for a child, which may need it");
    const { journal, now } = this.shared;
    let hold!: Hold;
    const turn = new Promise<V>((resolve, refuse) => {
      const want: Want<V> = {
        grant: (value) => {
          const waited = this.sinceOf(hold);
          hold.held = true;
          hold.since = now();
          if (!lane) {
            this.frameWaitMs += waited;
            journal.event(this, "frame", { durationMs: waited });
          }
          resolve(value);
        },
        refuse: (error) => this.release(hold, error),
      };
      hold = { lane, since: now(), held: false, refuse, leave: (clean) => source.leave(want, clean) };
      this.holds.add(hold);
      journal.atomic(() => {
        if (source.ask(want) && !lane) journal.event(this, "frame_wait");
      });
    });
    try {
      const value = await turn;
      // Cancelled between its turn and now: the work has not begun, so it does not begin.
      if (this.settled || this.cause !== undefined) throw new SwarmCancelled(this.cause ?? "ended");
      return await fn(value);
    } finally {
      this.release(hold);
    }
  }

  /** The one way a hold leaves the scope. The second call for the same hold does nothing. */
  private release(hold: Hold, error?: unknown, clean = true): void {
    if (!this.holds.delete(hold)) return;
    this.shared.journal.atomic(() => {
      const ms = this.sinceOf(hold);
      if (!hold.lane && hold.held) {
        this.frameHeldMs += ms;
        this.shared.journal.event(this, "frame_released", { durationMs: ms, ...(clean ? {} : { data: { revoked: true } }) });
      } else if (!hold.lane) {
        this.frameWaitMs += ms;
      }
      if (!hold.held) hold.refuse(error);
      hold.leave(clean);
    });
  }

  private sinceOf(hold: Hold): number {
    return Math.max(0, this.shared.now() - hold.since);
  }

  private observe(key: unknown, value: unknown): ObserveAnswer {
    if (this.refusesWork()) return "refused";
    const { answer, isNew } = this.shared.board.add(this.id, key, value, this.shared.now());
    if (isNew) this.shared.journal.event(this, "conflict", { label: key as string });
    return answer;
  }

  /** What the task gets. Plain functions, frozen: a task can take them apart but not change them. */
  private context(): AgentContext<F> {
    const { atomic } = this.shared.journal;
    return Object.freeze({
      id: this.id,
      role: this.role,
      depth: this.depth,
      signal: this.controller.signal,
      remaining: () => this.remaining(),
      step: (label: string, detail?: { ok?: boolean; durationMs?: number }) => atomic(() => this.step(label, detail)),
      charge: (cost: unknown) => atomic(() => this.charge(cost)),
      canSpawn: (budget?: unknown) => this.canSpawn(budget),
      spawn: <R>(spec: AgentSpec<R>) => this.spawn(spec) as AgentHandle<R> | null,
      join: <R>(handles: AgentHandle<R>[]) => handled(this.join(handles)) as Promise<AgentOutcome<R>[]>,
      withFrame: <T>(fn: (frame: F) => Promise<T>) => handled(this.withFrame(fn)),
      exclusive: <T>(lane: string, fn: () => Promise<T>) => handled(this.exclusive(lane, fn)),
      observe: (key: string, value: string) => atomic(() => this.observe(key, value)),
    });
  }

  // ── What others read: copies ──

  /** Only after the end. The result is the task's own value and is handed on as it is. */
  outcome(): AgentOutcome<unknown> {
    return { ...this.outcomeKept! };
  }

  find(id: string): AgentScope<F> | undefined {
    return this.tree().find((s) => s.id === id);
  }

  /** This scope and every descendant, in id order. */
  tree(): AgentScope<F>[] {
    return [this, ...this.children.flatMap((c) => c.tree())];
  }

  record(): AgentRecord {
    const end = this.outcomeKept;
    return {
      id: this.id,
      swarmId: this.shared.swarmId,
      parentId: this.parentId,
      role: this.role,
      goal: this.spec.goal,
      ...(this.spec.area === undefined ? {} : { area: this.spec.area }),
      depth: this.depth,
      status: end?.status ?? "running",
      ...(end && "reason" in end ? { reason: end.reason } : {}),
      budget: { ...this.budget },
      spent: { ...this.spent },
      ...(this.returned ? { returned: { ...this.returned } } : {}),
      startedAt: this.startedAt,
      ...(this.endedAt === undefined ? {} : { endedAt: this.endedAt }),
      deadlineAt: this.deadlineAt,
      ...(end || this.current === undefined ? {} : { current: this.current }),
      frameWaitMs: this.frameWaitMs,
      frameHeldMs: this.frameHeldMs,
      children: this.children.map((c) => c.id),
    };
  }
}
