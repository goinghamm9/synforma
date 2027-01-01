/**
 * The swarm's vocabulary: roles, budgets, limits, what an agent is given and what the swarm reports.
 * The rules behind each name are in the files beside this one; nothing here runs.
 */

export type AgentRole = "coordinator" | "explorer" | "verifier" | "planner" | "reader";

/** What a role may do. Fixed: a page can show it, and no task can widen it. */
export const ROLE_PROFILES: Record<AgentRole, { frame: boolean; models: boolean; spawn: boolean }> = Object.freeze({
  coordinator: Object.freeze({ frame: false, models: false, spawn: true }),
  explorer: Object.freeze({ frame: true, models: true, spawn: true }),
  verifier: Object.freeze({ frame: true, models: true, spawn: false }),
  planner: Object.freeze({ frame: false, models: true, spawn: true }),
  reader: Object.freeze({ frame: false, models: true, spawn: false }),
});

export interface AgentBudget {
  steps: number;
  modelCalls: number;
  tokens: number;
  wallClockMs: number;
}

/** The dimensions that are taken out of the parent's budget. The fourth, wallClockMs, is a deadline. */
export type Carved = Pick<AgentBudget, "steps" | "modelCalls" | "tokens">;

export interface SwarmLimits {
  /** Frames in use at once. */
  concurrency: number;
  /** Agents in the whole run, the root included. */
  maxAgents: number;
  /** The largest depth an agent may have. The root has depth 0. */
  maxDepth: number;
  /** The root's budget. */
  budget: AgentBudget;
  /** How long an agent has to end after its signal was aborted, before it is abandoned. */
  graceMs: number;
}

export const DEFAULT_SWARM_LIMITS: SwarmLimits = Object.freeze({
  concurrency: 4,
  maxAgents: 12,
  maxDepth: 3,
  budget: Object.freeze({ steps: 800, modelCalls: 24, tokens: 60_000, wallClockMs: 120_000 }),
  graceMs: 2_000,
});

export interface AgentSpec<R = unknown> {
  role: AgentRole;
  /** What the agent is for, in a few words for a person. Cut to 200 characters. */
  goal: string;
  /** The part of the work it owns, for a person: a route, an application. Cut to 200 characters. */
  area?: string;
  budget: Partial<AgentBudget> & { steps: number };
  task: (ctx: AgentContext) => Promise<R>;
}

/** In the order they are checked: ended, cancelled, role, depth, agents, budget. */
export type RefusalReason = "role" | "depth" | "agents" | "budget" | "cancelled" | "ended";

export interface AgentHandle<R> {
  readonly id: string;
  readonly __result?: R;
}

export type AgentOutcome<R> =
  | { id: string; status: "done"; result: R }
  | { id: string; status: "failed"; reason: string }
  | { id: string; status: "stopped"; reason: string; result?: R };

export interface FrameProvider<F> {
  /** Makes one frame. May reject. */
  create(index: number): Promise<F> | F;
  /** Takes one away for good. */
  dispose(frame: F): Promise<void> | void;
}

export type Observed = "first" | "same" | "conflict" | "refused";

export interface SwarmConflict {
  key: string;
  first: { agentId: string; value: string };
  second: { agentId: string; value: string };
  at: number;
}

export type AgentStatus = "running" | "done" | "failed" | "stopped";

export interface AgentRecord {
  id: string;
  swarmId: string;
  parentId: string | null;
  role: AgentRole;
  goal: string;
  area?: string;
  depth: number;
  status: AgentStatus;
  /** Why it stopped or failed. */
  reason?: string;
  budget: AgentBudget;
  /** What it spent itself. What its children spent is in their records. */
  spent: Carved;
  /** What went back to the parent when it ended. The root has no parent and no such value. */
  returned?: Carved;
  startedAt: number;
  endedAt?: number;
  deadlineAt: number;
  /** The label of its last step, while it runs. */
  current?: string;
  /** Milliseconds it waited for frames, and held them. Counted when the wait or the use is over. */
  frameWaitMs: number;
  frameHeldMs: number;
  children: string[];
}

export type AgentEventKind = "spawned" | "refused" | "step" | "budget" | "frame_wait" | "frame" | "frame_released" | "conflict" | "ended";

export interface AgentEvent {
  /** 1, 2, 3, … over the whole run. */
  seq: number;
  swarmId: string;
  agentId: string;
  parentId: string | null;
  t: number;
  kind: AgentEventKind;
  /** A step's label, a goal or an observation key. Cut to 120 characters. */
  label?: string;
  ok?: boolean;
  /** A step's own duration; the wait, for `frame`; the use, for `frame_released`. */
  durationMs?: number;
  data?: Record<string, string | number | boolean>;
}

export interface SwarmRecord {
  id: string;
  limits: SwarmLimits;
  startedAt: number;
  endedAt?: number;
  /** In id order: a0, a0.1, a0.1.1, a0.2, … */
  agents: AgentRecord[];
  conflicts: SwarmConflict[];
  refusals: { agentId: string; reason: RefusalReason; goal: string; at: number }[];
  /** The reason, when the whole run was cancelled. */
  cancelled?: string;
}

export interface Timers {
  set(fn: () => void, ms: number): unknown;
  clear(handle: unknown): void;
}

export interface SwarmOptions<F> {
  id: string;
  limits?: Partial<Omit<SwarmLimits, "budget">> & { budget?: Partial<AgentBudget> };
  frames?: FrameProvider<F>;
  /** Default Date.now. */
  now?: () => number;
  /** Default setTimeout and clearTimeout. */
  timers?: Timers;
  onEvent?: (e: AgentEvent) => void;
  onRecord?: (r: SwarmRecord) => void;
}

export interface AgentContext<F = unknown> {
  readonly id: string;
  readonly role: AgentRole;
  readonly depth: number;
  readonly signal: AbortSignal;
  /** wallClockMs: what is left until the deadline, never below 0. */
  remaining(): AgentBudget;
  step(label: string, detail?: { ok?: boolean; durationMs?: number }): boolean;
  charge(cost: { modelCalls?: number; tokens?: number }): boolean;
  canSpawn(budget?: Partial<AgentBudget>): { ok: true } | { ok: false; reason: RefusalReason };
  spawn<R>(spec: AgentSpec<R>): AgentHandle<R> | null;
  join<R>(handles: AgentHandle<R>[]): Promise<AgentOutcome<R>[]>;
  withFrame<T>(fn: (frame: F) => Promise<T>): Promise<T>;
  exclusive<T>(lane: string, fn: () => Promise<T>): Promise<T>;
  observe(key: string, value: string): Observed;
}

/** A task used its context in a way that could never end well. Thrown inside the task. */
export class SwarmMisuse extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SwarmMisuse";
  }
}

/** A wait for a frame or a lane was given up because the agent was cancelled or is over. The message is the reason. */
export class SwarmCancelled extends Error {
  constructor(reason: string) {
    super(reason);
    this.name = "SwarmCancelled";
  }
}
