/** The vocabulary of the swarm runtime. Declarations and fixed values only. */

export type AgentRole = "coordinator" | "explorer" | "verifier" | "planner" | "reader";

export interface RoleProfile { frame: boolean; models: boolean; spawn: boolean }

/** What a role may do. Frozen: a page can show it, and no task can widen it. */
export const ROLE_PROFILES: Record<AgentRole, RoleProfile> = Object.freeze({
  coordinator: Object.freeze({ frame: false, models: false, spawn: true }),
  explorer: Object.freeze({ frame: true, models: true, spawn: true }),
  verifier: Object.freeze({ frame: true, models: true, spawn: false }),
  planner: Object.freeze({ frame: false, models: true, spawn: true }),
  reader: Object.freeze({ frame: false, models: true, spawn: false }),
});

export interface AgentBudget { steps: number; modelCalls: number; tokens: number; wallClockMs: number }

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

export type RefusalReason = "role" | "depth" | "agents" | "budget" | "cancelled" | "ended";

export interface AgentHandle<R> { readonly id: string; readonly __result?: R }

export type AgentOutcome<R> =
  | { id: string; status: "done"; result: R }
  | { id: string; status: "failed"; reason: string }
  | { id: string; status: "stopped"; reason: string; result?: R };

export type SpawnAnswer = { ok: true } | { ok: false; reason: RefusalReason };

export type ObserveAnswer = "first" | "same" | "conflict" | "refused";

export interface FrameProvider<F> {
  /** Makes one frame. May reject. */
  create(index: number): Promise<F> | F;
  /** Takes one away for good. */
  dispose(frame: F): Promise<void> | void;
}

export interface SwarmObservation { key: string; value: string; agents: string[] }

export interface SwarmConflict {
  key: string;
  first: { agentId: string; value: string };
  second: { agentId: string; value: string };
  at: number;
}

export type AgentStatus = "running" | "done" | "failed" | "stopped";

/** The dimensions that are taken out of a parent's budget and go back to it. Time is not one of them. */
export interface CarvedBudget { steps: number; modelCalls: number; tokens: number }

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
  /** What this agent itself spent. What its children spent is in their own records. */
  spent: CarvedBudget;
  /** What went back to the parent when it ended. The root has no parent and no such field. */
  returned?: CarvedBudget;
  startedAt: number;
  endedAt?: number;
  deadlineAt: number;
  /** The label of its last step, while it runs. */
  current?: string;
  /** Milliseconds it waited for frames, and held them. Counted when a wait or a use is over. */
  frameWaitMs: number;
  frameHeldMs: number;
  children: string[];
}

export type AgentEventKind =
  | "spawned" | "refused" | "step" | "budget" | "frame_wait" | "frame" | "frame_released" | "conflict" | "ended";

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
  durationMs?: number;
  data?: Record<string, string | number | boolean>;
}

export interface SwarmRefusal { agentId: string; reason: RefusalReason; goal: string; at: number }

export interface SwarmRecord {
  id: string;
  limits: SwarmLimits;
  startedAt: number;
  endedAt?: number;
  /** In id order: a0, a0.1, a0.1.1, a0.2, … */
  agents: AgentRecord[];
  conflicts: SwarmConflict[];
  refusals: SwarmRefusal[];
  /** The reason, when the whole run was cancelled. */
  cancelled?: string;
}

export interface Timers { set(fn: () => void, ms: number): unknown; clear(handle: unknown): void }

export interface SwarmOptions<F = unknown> {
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
  /** False: the step is not paid for and the action must not be performed. */
  step(label: string, detail?: { ok?: boolean; durationMs?: number }): boolean;
  charge(cost: { modelCalls?: number; tokens?: number }): boolean;
  canSpawn(budget?: Partial<AgentBudget>): SpawnAnswer;
  spawn<R>(spec: AgentSpec<R>): AgentHandle<R> | null;
  join<R>(handles: AgentHandle<R>[]): Promise<AgentOutcome<R>[]>;
  withFrame<T>(fn: (frame: F) => Promise<T>): Promise<T>;
  exclusive<T>(lane: string, fn: () => Promise<T>): Promise<T>;
  observe(key: string, value: string): ObserveAnswer;
}

/** A task asked for something that is never right: it is a mistake in the task, not a matter of budget or turn. */
export class SwarmMisuse extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SwarmMisuse";
  }
}

/** A wait that ended because the agent was cancelled or has ended. The message is the reason. */
export class SwarmCancelled extends Error {
  constructor(readonly reason: string) {
    super(reason);
    this.name = "SwarmCancelled";
  }
}
