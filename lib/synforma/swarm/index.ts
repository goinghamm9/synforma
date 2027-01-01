/**
 * Throwaway stub: the names and types of the brief, so that verify/swarm-exam.spec.ts compiles. Nothing works here.
 * The examination copies the spec alone into an implementation, never this file.
 */
export type AgentRole = "coordinator" | "explorer" | "verifier" | "planner" | "reader";

/** What a role may do. Fixed: a page can show it, and no task can widen it. */
export const ROLE_PROFILES: Record<AgentRole, { frame: boolean; models: boolean; spawn: boolean }> = {
  coordinator: { frame: false, models: false, spawn: true },
  explorer:    { frame: true,  models: true,  spawn: true },
  verifier:    { frame: true,  models: true,  spawn: false },
  planner:     { frame: false, models: true,  spawn: true },
  reader:      { frame: false, models: true,  spawn: false },
};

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
export const DEFAULT_SWARM_LIMITS: SwarmLimits = {
  concurrency: 4, maxAgents: 12, maxDepth: 3,
  budget: { steps: 800, modelCalls: 24, tokens: 60_000, wallClockMs: 120_000 },
  graceMs: 2_000,
};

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

export interface WorkItem { key: string; estimateSteps: number }
export interface HandoffInput {
  /** In the order they are to be done. */
  items: WorkItem[];
  remaining: AgentBudget;
  depth: number;
  role: AgentRole;
  limits: SwarmLimits;
  /** Agents in the run so far, the root included. */
  agents: number;
  /** The smallest estimate worth an agent of its own. Default 20. */
  minStepsPerAgent?: number;
}
export interface HandoffPlan {
  keep: WorkItem[];
  give: { items: WorkItem[]; budget: AgentBudget }[];
  /** Work that could not be handed out now. The agent does it itself later, or asks again. */
  backlog: WorkItem[];
  /** One of the fixed sentences below. */
  why: string;
}

export type AgentStatus = "running" | "done" | "failed" | "stopped";

export interface AgentRecord {
  id: string; swarmId: string; parentId: string | null;
  role: AgentRole; goal: string; area?: string; depth: number;
  status: AgentStatus;
  /** Why it stopped or failed. */
  reason?: string;
  budget: AgentBudget;
  spent: { steps: number; modelCalls: number; tokens: number };
  /** What went back to the parent when it ended. */
  returned?: { steps: number; modelCalls: number; tokens: number };
  startedAt: number; endedAt?: number; deadlineAt: number;
  /** The label of its last step, while it runs. */
  current?: string;
  /** Milliseconds it waited for frames, and held them. */
  frameWaitMs: number; frameHeldMs: number;
  children: string[];
}

export type AgentEventKind =
  | "spawned" | "refused" | "step" | "budget" | "frame_wait" | "frame" | "frame_released" | "conflict" | "ended";

export interface AgentEvent {
  /** 1, 2, 3, … over the whole run. */
  seq: number; swarmId: string; agentId: string; parentId: string | null; t: number;
  kind: AgentEventKind;
  /** A step's label, a goal, a lane or an observation key. Cut to 120 characters. */
  label?: string;
  ok?: boolean; durationMs?: number;
  data?: Record<string, string | number | boolean>;
}

export interface SwarmRecord {
  id: string; limits: SwarmLimits; startedAt: number; endedAt?: number;
  agents: AgentRecord[];            // in id order: a0, a0.1, a0.1.1, a0.2, …
  conflicts: SwarmConflict[];
  refusals: { agentId: string; reason: RefusalReason; goal: string; at: number }[];
  cancelled?: string;               // the reason, when the whole run was cancelled
}

export interface Timers { set(fn: () => void, ms: number): unknown; clear(handle: unknown): void }


export interface AgentContext<F = unknown> {
  readonly id: string; readonly role: AgentRole; readonly depth: number; readonly signal: AbortSignal;
  remaining(): AgentBudget;         // wallClockMs: what is left until the deadline, never below 0
  step(label: string, detail?: { ok?: boolean; durationMs?: number }): boolean;
  charge(cost: { modelCalls?: number; tokens?: number }): boolean;
  canSpawn(budget?: Partial<AgentBudget>): { ok: true } | { ok: false; reason: RefusalReason };
  spawn<R>(spec: AgentSpec<R>): AgentHandle<R> | null;
  join<R>(handles: AgentHandle<R>[]): Promise<AgentOutcome<R>[]>;
  withFrame<T>(fn: (frame: F) => Promise<T>): Promise<T>;
  exclusive<T>(lane: string, fn: () => Promise<T>): Promise<T>;
  observe(key: string, value: string): "first" | "same" | "conflict" | "refused";
}

export class SwarmMisuse extends Error {}
export class SwarmCancelled extends Error {}

export function planHandoff(input: HandoffInput): HandoffPlan {
  throw new Error(`not implemented (${input.items.length} items)`);
}

export class Swarm<F = unknown> {
  constructor(readonly options: {
    id: string;
    limits?: Partial<Omit<SwarmLimits, "budget">> & { budget?: Partial<AgentBudget> };
    frames?: FrameProvider<F>;
    now?: () => number;
    timers?: Timers;
    onEvent?: (e: AgentEvent) => void;
    onRecord?: (r: SwarmRecord) => void;
  }) {}
  run<R>(root: Omit<AgentSpec<R>, "budget"> & { budget?: Partial<AgentBudget> }): Promise<{ outcome: AgentOutcome<R>; record: SwarmRecord }> {
    throw new Error(`not implemented (${root.goal})`);
  }
  cancel(reason: string, agentId?: string): void {
    throw new Error(`not implemented (${reason}, ${agentId})`);
  }
  record(): SwarmRecord {
    throw new Error("not implemented");
  }
  observations(): { key: string; value: string; agents: string[] }[] {
    throw new Error("not implemented");
  }
}
