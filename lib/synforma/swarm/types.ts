/**
 * The words of the swarm runtime: roles, budgets, limits, what an agent is given and what the swarm reports.
 * Nothing here decides anything; the rules are in tables.ts, ledger.ts and handoff.ts.
 */

export type AgentRole = "coordinator" | "explorer" | "verifier" | "planner" | "reader";

/** What a role may do. Fixed, and frozen so that a task cannot widen it. */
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

export interface SwarmLimits {
  /** Frames in use at once. */
  concurrency: number;
  /** Agents in the whole run, the root included. */
  maxAgents: number;
  /** The largest depth an agent may have. The root has depth 0. */
  maxDepth: number;
  /** The root's budget. */
  budget: AgentBudget;
  /**
   * How long the root has to end after its signal was aborted, before it is abandoned. A deeper agent has less, so that
   * its parent can still use the answer.
   */
  graceMs: number;
}

export const DEFAULT_SWARM_LIMITS: SwarmLimits = Object.freeze({
  concurrency: 4,
  maxAgents: 12,
  maxDepth: 3,
  budget: Object.freeze({ steps: 800, modelCalls: 24, tokens: 60_000, wallClockMs: 120_000 }),
  graceMs: 2_000,
});

export interface AgentSpec<R = unknown, F = unknown> {
  role: AgentRole;
  /** What the agent is for, in a few words for a person. Cut to 200 characters. */
  goal: string;
  /** The part of the work it owns, for a person: a route, an application. Cut to 200 characters. */
  area?: string;
  budget: Partial<AgentBudget> & { steps: number };
  task: (ctx: AgentContext<F>) => Promise<R>;
}

export type RefusalReason = "role" | "depth" | "agents" | "budget" | "cancelled" | "ended";

export interface AgentHandle<R> {
  readonly id: string;
  readonly __result?: R;
}

/** The outcome is a copy; the result in it is the task's own value, handed on as it is. */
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
  /** What this agent itself spent; what its children spent stands in their own records. */
  spent: { steps: number; modelCalls: number; tokens: number };
  /** What went back to the parent when it ended. */
  returned?: { steps: number; modelCalls: number; tokens: number };
  startedAt: number;
  endedAt?: number;
  deadlineAt: number;
  /** The label of its last step, while it runs. */
  current?: string;
  /** Milliseconds it waited for frames, and held them. */
  frameWaitMs: number;
  frameHeldMs: number;
  children: string[];
}

export type AgentEventKind =
  | "spawned" | "refused" | "step" | "budget" | "frame_wait" | "frame" | "frame_released" | "frame_failed"
  | "lane_wait" | "lane" | "lane_released" | "lane_failed" | "conflict" | "ended";

export interface AgentEvent {
  /** 1, 2, 3, … over the whole run. */
  seq: number;
  swarmId: string;
  agentId: string;
  parentId: string | null;
  t: number;
  kind: AgentEventKind;
  /** A step's label, a goal, a lane or an observation key. Cut to 120 characters. */
  label?: string;
  ok?: boolean;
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
  /** The first 200; the rest is counted. */
  conflicts: SwarmConflict[];
  conflictsNotListed: number;
  /** The first 200; the rest is counted. */
  refusals: { agentId: string; reason: RefusalReason; goal: string; at: number }[];
  refusalsNotListed: number;
  /** The reason, when the whole run or the root was cancelled. A deadline is in the root's own reason. */
  cancelled?: string;
}

export interface Timers {
  set(fn: () => void, ms: number): unknown;
  clear(handle: unknown): void;
}

export interface AgentContext<F = unknown> {
  readonly id: string;
  readonly role: AgentRole;
  readonly depth: number;
  /** A listener put on it must not throw: in some hosts that error reaches the process, past the swarm. */
  readonly signal: AbortSignal;
  /** wallClockMs: what is left until the deadline, never below 0. */
  remaining(): AgentBudget;
  step(label: string, detail?: { ok?: boolean; durationMs?: number }): boolean;
  charge(cost: { modelCalls?: number; tokens?: number }): boolean;
  canSpawn(budget?: Partial<AgentBudget>): { ok: true } | { ok: false; reason: RefusalReason };
  spawn<R>(spec: AgentSpec<R, F>): AgentHandle<R> | null;
  join<R>(handles: AgentHandle<R>[]): Promise<AgentOutcome<R>[]>;
  withFrame<T>(fn: (frame: F) => Promise<T>): Promise<T>;
  exclusive<T>(lane: string, fn: () => Promise<T>): Promise<T>;
  observe(key: string, value: string): "first" | "same" | "conflict" | "refused";
}

/** A task used its context in a way that could never work. */
export class SwarmMisuse extends Error {
  override name = "SwarmMisuse";
}

/** A wait ended because the agent was cancelled; the message is the reason. */
export class SwarmCancelled extends Error {
  override name = "SwarmCancelled";
}
