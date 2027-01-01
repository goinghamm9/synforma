/**
 * The runtime: runs tasks, and appends what happens to the log.
 *
 * Every operation has the same shape. It decides from the state, appends facts inside `op`, and only when that is
 * done does `op` call anything outside the core (signals, timers, the frame provider, onEvent, onRecord). So a
 * callback or a listener that calls back into the swarm always finds it consistent, never halfway through a change.
 */
import { apply, agentOf, emptyState, framesAlive, isJoining, isQueued, judge, lanesAwaited, lanesHeld, left, observationsOf, reach, recordOf, ROOT } from "./log";
import type { AgentState, Dimension, Fact, Happening, State } from "./log";
import { ROLE_PROFILES, SwarmCancelled, SwarmMisuse } from "./types";
import type {
  AgentBudget,
  AgentContext,
  AgentHandle,
  AgentOutcome,
  AgentSpec,
  FrameProvider,
  Observed,
  RefusalReason,
  SwarmOptions,
  SwarmRecord,
  Timers,
} from "./types";
import { carve, cut, isRole, isWhole, lowerBudget, messageOf, read, resolveLimits } from "./values";

/** A promise with its two ends. */
interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (error: unknown) => void;
}
function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}

/** What cannot be in a log of facts: the live objects that belong to an agent. */
interface Guest {
  id: string;
  task: unknown;
  controller: AbortController;
  /** What the task returned, if it did. */
  result?: unknown;
  /** The one timer of this agent: its deadline, or after it was cancelled the end of its grace period. */
  alarm?: { handle: unknown };
  ended: Deferred<void>;
  frameAsk?: Deferred<void>;
  laneAsks: Map<string, Deferred<void>>;
}

const defaultTimers: Timers = {
  set: (fn, ms) => setTimeout(fn, ms),
  clear: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
};
/** setTimeout fires at once when asked for more than this, so a longer wait is made of several. */
const LONGEST_TIMER = 2 ** 31 - 1;

/** A promise a task may forget about: its rejection reaches whoever awaits it, and nobody else. */
function forgettable<T>(promise: Promise<T>): Promise<T> {
  promise.catch(() => {});
  return promise;
}

/** Calls something of the application's whose failure is not the swarm's: thrown at once or later, it is swallowed. */
function swallow(call: () => unknown): void {
  forgettable(new Promise((resolve) => resolve(call())));
}

export class Swarm<F = unknown> {
  private readonly state: State;
  private readonly facts: Fact[] = [];
  private readonly guests = new Map<string, Guest>();
  private readonly frames = new Map<number, F>();
  private readonly provider?: FrameProvider<F>;
  private readonly now: () => number;
  private readonly timers: Timers;
  private readonly onEvent?: SwarmOptions<F>["onEvent"];
  private readonly onRecord?: SwarmOptions<F>["onRecord"];
  /** Resolved when the root has ended. Its presence says that run was called. */
  private finished?: Deferred<void>;
  /** A cancel of everything that came before run. A person's stop is not lost because it was early. */
  private stoppedEarly?: string;

  constructor(options: SwarmOptions<F>) {
    const limits = resolveLimits(options.limits);
    this.provider = options.frames;
    this.now = options.now ?? Date.now;
    this.timers = options.timers ?? defaultTimers;
    this.onEvent = options.onEvent;
    this.onRecord = options.onRecord;
    this.state = emptyState(options.id, limits, this.now());
  }

  /** Once. A second call rejects with a RangeError. */
  async run<R>(root: Omit<AgentSpec<R>, "budget"> & { budget?: Partial<AgentBudget> }): Promise<{ outcome: AgentOutcome<R>; record: SwarmRecord }> {
    if (this.finished) throw new RangeError("a swarm runs once");
    const role = read(root, "role");
    if (!isRole(role)) throw new RangeError("the root needs a role");
    const budget = lowerBudget(this.state.limits.budget, read(root, "budget"));
    const finished = (this.finished = deferred<void>());
    const words = this.wordsOf(root);
    const task = read(root, "task");
    this.op(() => {
      this.admit({ agentId: ROOT, parentId: null, role, ...words, budget, deadlineAt: this.now() + budget.wallClockMs }, task);
      if (this.stoppedEarly !== undefined) this.stop(ROOT, this.stoppedEarly);
    });
    await finished.promise;
    return { outcome: this.outcomeOf<R>(ROOT), record: this.record() };
  }

  cancel(reason: string, agentId?: string): void {
    const why = cut(reason, 200, "cancelled");
    if (!this.finished) {
      if (agentId === undefined) this.stoppedEarly ??= why;
      return;
    }
    const target = agentId === undefined ? ROOT : agentId;
    // Whoever is past its deadline already stopped for that reason, whichever of the two is heard of first.
    for (const id of reach(this.state, target)) this.expire(id);
    this.op(() => this.stop(target, why));
  }

  record(): SwarmRecord {
    return recordOf(this.state);
  }

  observations(): { key: string; value: string; agents: string[] }[] {
    return observationsOf(this.state);
  }

  // ── Operations ──

  private depth = 0;
  /** Calls that make a decision take hold: signals, timers, the frame provider. Made as soon as an operation is done. */
  private readonly effects: (() => void)[] = [];
  /** Calls of onEvent and onRecord, in the order things happened. One is over before the next begins. */
  private readonly news: (() => unknown)[] = [];
  private telling = false;

  private op<T>(change: () => T): T {
    this.depth += 1;
    try {
      const result = change();
      if (this.depth === 1) this.serve();
      return result;
    } finally {
      this.depth -= 1;
      if (this.depth === 0) this.callOut();
    }
  }

  private callOut(): void {
    while (this.effects.length > 0) this.effects.shift()!();
    if (this.telling) return; // called from inside a callback: the loop below is already running and goes on
    this.telling = true;
    while (this.news.length > 0) swallow(this.news.shift()!);
    this.telling = false;
  }

  private append(happening: Happening): void {
    const fact: Fact = { ...happening, t: this.now() };
    this.facts.push(fact);
    const event = apply(this.state, fact);
    const { onEvent, onRecord } = this;
    if (event && onEvent) this.news.push(() => onEvent(event));
    if (onRecord && (fact.type === "agent_spawned" || fact.type === "agent_ended")) {
      const record = this.record();
      this.news.push(() => onRecord(record));
    }
  }

  private agent(id: string): AgentState {
    return agentOf(this.state, id);
  }

  private guest(id: string): Guest {
    return this.guests.get(id)!;
  }

  /** Why an agent may do nothing more, or null. Its task being over counts as ended: only its children are left. */
  private over(id: string): "ended" | "cancelled" | null {
    const a = this.agent(id);
    if (a.task !== "open") return "ended";
    return a.cancelled !== undefined ? "cancelled" : null;
  }

  // ── Spawning ──

  private wordsOf(spec: unknown): { goal: string; area?: string } {
    const area = read(spec, "area");
    return { goal: cut(read(spec, "goal"), 200), ...(typeof area === "string" ? { area: cut(area, 200) } : {}) };
  }

  /** What an agent has left, in the shape a child's budget is carved from. */
  private remaining(id: string): AgentBudget {
    const a = this.agent(id);
    return { ...left(this.state, a), wallClockMs: Math.max(0, a.deadlineAt - this.now()) };
  }

  /** The checks every spawn has to pass before its budget is looked at, in the order the brief gives them. */
  private barrier(id: string, childRole?: unknown): RefusalReason | null {
    const a = this.agent(id);
    const over = this.over(id) ?? (this.now() >= a.deadlineAt ? "cancelled" : null);
    if (over) return over;
    if (!ROLE_PROFILES[a.role].spawn || (childRole !== undefined && !isRole(childRole))) return "role";
    if (a.depth + 1 > this.state.limits.maxDepth) return "depth";
    if (this.state.agents.size >= this.state.limits.maxAgents) return "agents";
    return null;
  }

  private canSpawn(id: string, asked?: unknown): { ok: true } | { ok: false; reason: RefusalReason } {
    const reason = this.barrier(id) ?? (asked !== undefined && !carve(this.remaining(id), asked) ? "budget" : null);
    return reason ? { ok: false, reason } : { ok: true };
  }

  private spawn(id: string, spec: unknown): AgentHandle<never> | null {
    // Everything is read from the spec first: reading may run the task's own getters, deciding must not.
    const role = read(spec, "role") ?? null;
    const words = this.wordsOf(spec);
    const task = read(spec, "task");
    const given = read(spec, "budget");
    const asked = Object.fromEntries(["steps", "modelCalls", "tokens", "wallClockMs"].map((name) => [name, read(given, name)]));
    this.expire(id);
    const reason = this.barrier(id, role);
    const budget = reason ? null : carve(this.remaining(id), asked);
    if (reason || !budget || !isRole(role)) {
      this.op(() => this.append({ type: "spawn_refused", agentId: id, reason: reason ?? "budget", goal: words.goal }));
      return null;
    }
    const a = this.agent(id);
    const childId = `${id}.${a.children.length + 1}`;
    const deadlineAt = Math.min(this.now() + budget.wallClockMs, a.deadlineAt);
    this.op(() => this.admit({ agentId: childId, parentId: id, role, ...words, budget, deadlineAt }, task));
    return Object.freeze({ id: childId });
  }

  private admit(spawned: Omit<Extract<Happening, { type: "agent_spawned" }>, "type">, task: unknown): void {
    const id = spawned.agentId;
    const guest: Guest = { id, task, controller: new AbortController(), ended: deferred(), laneAsks: new Map() };
    this.guests.set(id, guest);
    this.append({ type: "agent_spawned", ...spawned });
    this.effects.push(() => this.setAlarm(id));
    const ctx = this.contextOf(id);
    void Promise.resolve()
      .then(() => (task as AgentSpec["task"])(ctx)) // a task that is not a function fails here, as its agent's failure
      .then(
        (result) => this.settled(id, { how: "returned", result }),
        (thrown) => this.settled(id, { how: "threw", message: cut(messageOf(thrown), 200) }),
      );
  }

  private contextOf(id: string): AgentContext<F> {
    const { role, depth } = this.agent(id);
    return Object.freeze<AgentContext<F>>({
      id,
      role,
      depth,
      signal: this.guest(id).controller.signal,
      remaining: () => this.remaining(id),
      step: (label, detail) => this.step(id, label, detail),
      charge: (cost) => this.charge(id, cost),
      canSpawn: (budget) => this.canSpawn(id, budget),
      spawn: (spec) => this.spawn(id, spec),
      join: <R>(handles: AgentHandle<R>[]) => forgettable(this.join<R>(id, handles)),
      withFrame: (fn) => forgettable(this.withFrame(id, fn)),
      exclusive: (lane, fn) => forgettable(this.exclusive(id, lane, fn)),
      observe: (key, value) => this.observe(id, key, value),
    });
  }

  private async join<R>(id: string, handles: AgentHandle<R>[]): Promise<AgentOutcome<R>[]> {
    const a = this.agent(id);
    const ids = Array.isArray(handles) ? Array.from(handles, (h) => read(h, "id")) : [undefined];
    const children = ids.filter((child): child is string => typeof child === "string" && a.children.includes(child));
    // Anyone else's agent may be waiting for this one, and null is a spawn that was refused.
    if (children.length !== ids.length) throw new SwarmMisuse("join takes the handles of this agent's own children");
    // Waiting counts as holding, or the answer would depend on how busy the frames are at this moment.
    if (this.state.held.has(id) || isQueued(this.state, id)) throw new SwarmMisuse("join while this agent holds or waits for a frame");
    if (lanesHeld(this.state, id).length + lanesAwaited(this.state, id).length > 0) throw new SwarmMisuse("join while this agent is in a lane or waits for one");
    if (!this.over(id)) this.op(() => this.append({ type: "join_asked", agentId: id, children }));
    await Promise.all(children.map((child) => this.guest(child).ended.promise));
    return children.map((child) => this.outcomeOf<R>(child));
  }

  private outcomeOf<R>(id: string): AgentOutcome<R> {
    const { status, reason = "", task } = this.agent(id);
    const result = this.guest(id).result as R;
    if (status === "done") return { id, status, result };
    if (status === "failed") return { id, status, reason };
    return { id, status: "stopped", reason, ...(task === "returned" && result !== undefined ? { result } : {}) };
  }

  // ── Charging and observing ──

  private step(id: string, label: unknown, detail: unknown): boolean {
    const ok = read(detail, "ok");
    const durationMs = read(detail, "durationMs");
    this.expire(id);
    if (this.over(id)) return false;
    if (left(this.state, this.agent(id)).steps < 1) return this.refuseCharge(id, ["steps"]);
    this.op(() =>
      this.append({
        type: "step_charged",
        agentId: id,
        label: cut(label, 120),
        ...(typeof ok === "boolean" ? { ok } : {}),
        ...(typeof durationMs === "number" && Number.isFinite(durationMs) ? { durationMs } : {}),
      }),
    );
    return true;
  }

  private charge(id: string, cost: unknown): boolean {
    const isCost = typeof cost === "object" && cost !== null;
    const modelCalls = isCost ? read(cost, "modelCalls") : null;
    const tokens = isCost ? read(cost, "tokens") : null;
    this.expire(id);
    if (this.over(id)) return false;
    const a = this.agent(id);
    const has = left(this.state, a);
    const allowed = ROLE_PROFILES[a.role].models;
    // Both or nothing: one dimension that does not fit refuses the whole charge.
    const misfits = (["modelCalls", "tokens"] as const).filter((d) => {
      const amount = d === "modelCalls" ? modelCalls : tokens;
      return amount !== undefined && !(allowed && isWhole(amount) && amount <= has[d]);
    });
    if (misfits.length > 0 || !allowed) return this.refuseCharge(id, misfits);
    this.op(() => this.append({ type: "models_charged", agentId: id, modelCalls: (modelCalls as number) ?? 0, tokens: (tokens as number) ?? 0 }));
    return true;
  }

  /** Always false. Recorded the first time for each dimension. */
  private refuseCharge(id: string, dimensions: Dimension[]): false {
    const news = dimensions.filter((d) => !this.agent(id).refused.includes(d));
    this.op(() => news.forEach((dimension) => this.append({ type: "charge_refused", agentId: id, dimension })));
    return false;
  }

  private observe(id: string, key: unknown, value: unknown): Observed {
    this.expire(id);
    if (this.over(id)) return "refused";
    if (typeof key !== "string" || typeof value !== "string" || key.length > 200 || value.length > 2_000) return "refused";
    const answer = judge(this.state, key, value);
    const known = this.state.board.get(key);
    // Only what is new is appended: a first value, another agent that agrees, another value.
    const isNew = !known || (answer === "same" ? !known.agents.includes(id) : !known.others.has(value));
    if (isNew) this.op(() => this.append({ type: answer === "conflict" ? "conflict_found" : "observed", agentId: id, key, value }));
    return answer;
  }

  // ── Frames and lanes ──

  /** Throws when the agent may not start or go on with something it has to wait for. */
  private insist(id: string): void {
    this.expire(id);
    const over = this.over(id);
    if (over) throw new SwarmCancelled(this.agent(id).cancelled ?? over);
  }

  private async withFrame<T>(id: string, fn: (frame: F) => Promise<T>): Promise<T> {
    this.insist(id);
    const guest = this.guest(id);
    if (!ROLE_PROFILES[this.agent(id).role].frame) throw new SwarmMisuse("this role does not use frames");
    if (!this.provider) throw new SwarmMisuse("this swarm has no frames");
    if (this.state.held.has(id) || isQueued(this.state, id)) throw new SwarmMisuse("withFrame while this agent holds or waits for a frame");
    if (isJoining(this.state, this.agent(id))) throw new SwarmMisuse("withFrame while this agent waits for a child");
    const ask = (guest.frameAsk = deferred<void>());
    this.op(() => this.append({ type: "frame_asked", agentId: id }));
    await ask.promise;
    try {
      this.insist(id);
      return await fn(this.frames.get(this.state.held.get(id)!.index) as F);
    } finally {
      // Not when it was revoked meanwhile: then it is gone, and no other agent gets it.
      if (this.state.held.has(id)) this.op(() => this.append({ type: "frame_released", agentId: id }));
    }
  }

  private async exclusive<T>(id: string, lane: string, fn: () => Promise<T>): Promise<T> {
    this.insist(id);
    const guest = this.guest(id);
    if (typeof lane !== "string") throw new SwarmMisuse("a lane needs a name");
    if (this.state.lanes.get(lane)?.includes(id)) throw new SwarmMisuse("exclusive while this agent is in this lane or waits for it");
    if (isJoining(this.state, this.agent(id))) throw new SwarmMisuse("exclusive while this agent waits for a child");
    const ask = deferred<void>();
    guest.laneAsks.set(lane, ask);
    this.op(() => this.append({ type: "lane_asked", agentId: id, lane }));
    await ask.promise;
    try {
      this.insist(id);
      return await fn();
    } finally {
      if (this.state.lanes.get(lane)?.[0] === id) this.op(() => this.append({ type: "lane_left", agentId: id, lane }));
    }
  }

  /** Hands out what is free to whoever asked first. Runs at the end of every operation. */
  private serve(): void {
    const s = this.state;
    for (const [lane, line] of s.lanes) {
      this.guest(line[0]).laneAsks.get(lane)?.resolve();
      this.guest(line[0]).laneAsks.delete(lane);
    }
    while (s.queue.length > 0 && s.idle.length > 0) {
      const { agentId } = s.queue[0];
      this.append({ type: "frame_given", agentId });
      this.guest(agentId).frameAsk!.resolve();
    }
    while (s.queue.length > s.making.length && framesAlive(s) < s.limits.concurrency) {
      const index = s.framesAsked;
      this.append({ type: "frame_making", index });
      this.effects.push(() => this.makeFrame(index));
    }
  }

  private makeFrame(index: number): void {
    new Promise<F>((resolve) => resolve(this.provider!.create(index))).then(
      (frame) => {
        if (this.agent(ROOT).status !== "running") return this.dispose(frame); // it came too late for anyone
        this.op(() => {
          this.frames.set(index, frame);
          this.append({ type: "frame_made", index });
        });
      },
      (error) => {
        if (this.agent(ROOT).status !== "running") return;
        this.op(() => {
          const waiter = this.state.queue[this.state.making.indexOf(index)];
          this.append({ type: "frame_failed", index });
          if (!waiter) return; // whoever it was meant for has left the queue
          this.append({ type: "frame_left", agentId: waiter.agentId });
          this.guest(waiter.agentId).frameAsk!.reject(error);
        });
      },
    );
  }

  private dispose(frame: F): void {
    swallow(() => this.provider!.dispose(frame));
  }

  private discard(index: number): void {
    const frame = this.frames.get(index) as F;
    this.frames.delete(index);
    this.effects.push(() => this.dispose(frame));
  }

  private leaveQueues(id: string): void {
    const guest = this.guest(id);
    const error = new SwarmCancelled(this.agent(id).cancelled ?? "ended");
    if (isQueued(this.state, id)) {
      this.append({ type: "frame_left", agentId: id });
      guest.frameAsk!.reject(error);
    }
    for (const lane of lanesAwaited(this.state, id)) {
      this.append({ type: "lane_left", agentId: id, lane });
      guest.laneAsks.get(lane)!.reject(error);
      guest.laneAsks.delete(lane);
    }
  }

  // ── Cancelling and ending ──

  /** Cancels an agent and everything below it. Inside an operation. */
  private stop(id: string, reason?: string): void {
    const reached = reach(this.state, id);
    if (reached.length === 0) return;
    this.append(reason === undefined ? { type: "deadline_passed", agentId: id } : { type: "cancel_asked", agentId: id, reason });
    for (const each of reached) {
      const why = this.agent(each).cancelled!;
      this.leaveQueues(each);
      this.effects.push(() => this.setAlarm(each));
      this.effects.push(() => this.guest(each).controller.abort(why));
    }
  }

  /**
   * Notices a deadline the clock has passed but the timer has not reported yet, as when a task kept the thread busy.
   * Every operation of an agent starts with it, so nothing is allowed on borrowed time.
   */
  private expire(id: string): void {
    const a = this.agent(id);
    if (a.status === "running" && a.cancelled === undefined && this.now() >= a.deadlineAt) this.op(() => this.stop(id));
  }

  /** Sets the one timer an agent needs in its present state, and clears the one it had. */
  private setAlarm(id: string): void {
    const guest = this.guest(id);
    if (guest.alarm) this.timers.clear(guest.alarm.handle);
    guest.alarm = undefined;
    const a = this.agent(id);
    if (a.status !== "running") return;
    if (a.cancelled === undefined) this.ringAt(guest, a.deadlineAt, () => this.op(() => this.stop(id)));
    else if (a.task === "open") this.ringAt(guest, a.abandonAt!, () => this.abandon(id));
  }

  private ringAt(guest: Guest, at: number, ring: () => void): void {
    const wait = Math.max(0, at - this.now());
    const lap = Math.min(wait, LONGEST_TIMER);
    const alarm: { handle: unknown } = { handle: undefined };
    guest.alarm = alarm;
    alarm.handle = this.timers.set(() => {
      if (guest.alarm !== alarm) return; // replaced meanwhile
      if (lap < wait) this.ringAt(guest, at, ring);
      else ring();
    }, lap);
  }

  private settled(id: string, how: { how: "returned"; result: unknown } | { how: "threw"; message: string }): void {
    if (this.agent(id).task !== "open") return; // abandoned: nobody is listening any more
    this.expire(id);
    this.op(() => {
      if (how.how === "returned") {
        this.guest(id).result = how.result;
        this.append({ type: "task_settled", agentId: id, how: "returned" });
      } else {
        this.append({ type: "task_settled", agentId: id, how: "threw", message: how.message });
      }
      this.takeBack(id);
    });
  }

  private abandon(id: string): void {
    if (this.agent(id).task !== "open") return;
    this.op(() => {
      this.append({ type: "task_abandoned", agentId: id });
      this.takeBack(id);
    });
  }

  /**
   * A task is over. Whatever it still waits for or holds is taken from it: code it left running may still use the
   * frame, so the frame is not handed on.
   */
  private takeBack(id: string): void {
    this.leaveQueues(id);
    const held = this.state.held.get(id);
    if (held) {
      this.append({ type: "frame_revoked", agentId: id });
      this.discard(held.index);
    }
    for (const lane of lanesHeld(this.state, id)) this.append({ type: "lane_left", agentId: id, lane });
    for (const child of this.agent(id).children) this.stop(child, "parent ended");
    this.endIfOver(id);
  }

  /** An agent ends when its task is over and all its children have ended; then the same is asked of its parent. */
  private endIfOver(id: string): void {
    const a = this.agent(id);
    if (a.task === "open" || a.children.some((child) => this.agent(child).status === "running")) return;
    this.append({ type: "agent_ended", agentId: id });
    this.effects.push(() => this.setAlarm(id));
    this.guest(id).ended.resolve();
    if (a.parentId !== null) return this.endIfOver(a.parentId);
    for (const index of [...this.state.idle]) {
      this.append({ type: "frame_disposed", index });
      this.discard(index);
    }
    this.finished!.resolve();
  }
}
