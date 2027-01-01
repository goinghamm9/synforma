/**
 * The swarm's one source of truth: an ordered log of small facts, and the state folded from it.
 *
 * `apply` is the only function that changes a State. The budgets that are left, the queues, the board, the events
 * and the record are all read from that state, so what is reported and what happened cannot differ. Folding the same
 * facts again gives the same state and the same events (`replay`).
 */
import type {
  AgentBudget,
  AgentEvent,
  AgentEventKind,
  AgentRecord,
  AgentRole,
  AgentStatus,
  Carved,
  Observed,
  RefusalReason,
  SwarmConflict,
  SwarmLimits,
  SwarmRecord,
} from "./types";
import { cut } from "./values";

export const ROOT = "a0";
export const OUT_OF_TIME = "budget: time";
export const NO_END = "no end in time";

export type Dimension = keyof Carved;

/** What can happen. Each names the agent it happened to, except what happens to the frames themselves. */
export type Happening =
  | { type: "agent_spawned"; agentId: string; parentId: string | null; role: AgentRole; goal: string; area?: string; budget: AgentBudget; deadlineAt: number }
  | { type: "spawn_refused"; agentId: string; reason: RefusalReason; goal: string }
  | { type: "step_charged"; agentId: string; label: string; ok?: boolean; durationMs?: number }
  | { type: "models_charged"; agentId: string; modelCalls: number; tokens: number }
  | { type: "charge_refused"; agentId: string; dimension: Dimension }
  | { type: "join_asked"; agentId: string; children: string[] }
  // Frames. An agent asks and is given one, or leaves the queue without (cancelled, or its frame could not be made).
  | { type: "frame_asked"; agentId: string }
  | { type: "frame_making"; index: number }
  | { type: "frame_made"; index: number }
  | { type: "frame_failed"; index: number }
  | { type: "frame_given"; agentId: string }
  | { type: "frame_left"; agentId: string }
  | { type: "frame_released"; agentId: string }
  | { type: "frame_revoked"; agentId: string }
  | { type: "frame_disposed"; index: number }
  // Lanes. The first in a line is inside; leaving lets the next one in.
  | { type: "lane_asked"; agentId: string; lane: string }
  | { type: "lane_left"; agentId: string; lane: string }
  | { type: "observed"; agentId: string; key: string; value: string }
  | { type: "conflict_found"; agentId: string; key: string; value: string }
  // Ending. Both of the first two cancel the agent and everything below it.
  | { type: "cancel_asked"; agentId: string; reason: string }
  | { type: "deadline_passed"; agentId: string }
  | { type: "task_settled"; agentId: string; how: "returned" }
  | { type: "task_settled"; agentId: string; how: "threw"; message: string }
  | { type: "task_abandoned"; agentId: string }
  /** The final status, its reason and what goes back to the parent follow from what came before. */
  | { type: "agent_ended"; agentId: string };

export type Fact = Happening & { t: number };

export interface AgentState {
  id: string;
  parentId: string | null;
  role: AgentRole;
  goal: string;
  area?: string;
  depth: number;
  budget: AgentBudget;
  startedAt: number;
  deadlineAt: number;
  spent: Carved;
  refused: Dimension[];
  current?: string;
  children: string[];
  /** The children named by each join it asked for. */
  joins: string[][];
  frameWaitMs: number;
  frameHeldMs: number;
  task: "open" | "returned" | "threw" | "abandoned";
  message?: string;
  /** The first cause it was cancelled for. Set means: its signal is aborted. */
  cancelled?: string;
  /** When its task is given up on, once it was cancelled. */
  abandonAt?: number;
  status: AgentStatus;
  reason?: string;
  returned?: Carved;
  endedAt?: number;
}

export interface State {
  swarmId: string;
  limits: SwarmLimits;
  startedAt: number;
  seq: number;
  agents: Map<string, AgentState>;
  refusals: SwarmRecord["refusals"];
  conflicts: SwarmConflict[];
  /** By key: the first value, who gave it, and the other values already recorded as conflicts. */
  board: Map<string, { value: string; agents: string[]; others: Set<string> }>;
  /** Agents waiting for a frame, in the order they asked. */
  queue: { agentId: string; since: number }[];
  /** Frames being made, and made frames that nobody uses. The n-th being made is meant for the n-th in the queue. */
  making: number[];
  idle: number[];
  /** Frames in use, by agent. */
  held: Map<string, { index: number; since: number }>;
  /** Frames asked of the provider so far: the index of the next one. */
  framesAsked: number;
  lanes: Map<string, string[]>;
}

export const emptyState = (swarmId: string, limits: SwarmLimits, startedAt: number): State => ({
  swarmId,
  limits,
  startedAt,
  seq: 0,
  agents: new Map(),
  refusals: [],
  conflicts: [],
  board: new Map(),
  queue: [],
  making: [],
  idle: [],
  held: new Map(),
  framesAsked: 0,
  lanes: new Map(),
});

// ── Reading the state ──

export function agentOf(s: State, id: string): AgentState {
  const a = s.agents.get(id);
  if (!a) throw new Error(`no agent ${id}`); // a mistake in the core, never in a task
  return a;
}

const hasEnded = (a: AgentState): boolean => a.status !== "running";

/** An agent and its living descendants that were not cancelled yet, parents first. */
export function reach(s: State, id: string): string[] {
  const a = s.agents.get(id);
  if (!a || hasEnded(a)) return [];
  return [...(a.cancelled === undefined ? [id] : []), ...a.children.flatMap((c) => reach(s, c))];
}

/**
 * What an agent has left: its budget, less what it spent, less what its living children hold, less what its ended
 * children did not give back. Nothing once it has ended: it went back to the parent.
 */
export function left(s: State, a: AgentState): Carved {
  if (hasEnded(a)) return { steps: 0, modelCalls: 0, tokens: 0 };
  const of = (d: Dimension): number =>
    a.children.reduce((n, id) => {
      const child = agentOf(s, id);
      return n - child.budget[d] + (child.returned?.[d] ?? 0);
    }, a.budget[d] - a.spent[d]);
  return { steps: of("steps"), modelCalls: of("modelCalls"), tokens: of("tokens") };
}

export const isJoining = (s: State, a: AgentState): boolean => a.joins.some((ids) => ids.some((id) => !hasEnded(agentOf(s, id))));
export const isQueued = (s: State, id: string): boolean => s.queue.some((w) => w.agentId === id);
export const lanesHeld = (s: State, id: string): string[] => [...s.lanes].filter(([, line]) => line[0] === id).map(([lane]) => lane);
export const lanesAwaited = (s: State, id: string): string[] => [...s.lanes].filter(([, line]) => line.indexOf(id) > 0).map(([lane]) => lane);
export const framesAlive = (s: State): number => s.making.length + s.idle.length + s.held.size;

/** What an observation would be. */
export function judge(s: State, key: string, value: string): Exclude<Observed, "refused"> {
  const first = s.board.get(key);
  return !first ? "first" : first.value === value ? "same" : "conflict";
}

/** An agent's final status, from how its task ended and whether it was ever cancelled. */
function verdict(a: AgentState): { status: AgentStatus; reason?: string } {
  if (a.task === "abandoned") return { status: "stopped", reason: NO_END };
  if (a.cancelled !== undefined) return { status: "stopped", reason: a.cancelled };
  if (a.task === "threw") return { status: "failed", reason: `failed: ${a.message}` };
  return { status: "done" };
}

// ── Changing it ──

/** Takes one fact into the state and returns the event people see of it, if it has one. */
export function apply(s: State, f: Fact): AgentEvent | undefined {
  const tell = (agentId: string, kind: AgentEventKind, more: Partial<AgentEvent> = {}): AgentEvent => {
    s.seq += 1;
    return { seq: s.seq, swarmId: s.swarmId, agentId, parentId: agentOf(s, agentId).parentId, t: f.t, kind, ...more };
  };
  const leaveQueue = (agentId: string): number => {
    const i = s.queue.findIndex((w) => w.agentId === agentId);
    const [waiter] = s.queue.splice(i, 1);
    const waited = Math.max(0, f.t - waiter.since);
    agentOf(s, agentId).frameWaitMs += waited;
    return waited;
  };
  const putDown = (agentId: string): { index: number; used: number } => {
    const { index, since } = s.held.get(agentId)!;
    s.held.delete(agentId);
    const used = Math.max(0, f.t - since);
    agentOf(s, agentId).frameHeldMs += used;
    return { index, used };
  };
  const cancel = (agentId: string, reason: string): void => {
    for (const id of reach(s, agentId)) {
      const a = agentOf(s, id);
      a.cancelled = reason;
      // Counted from the deadline when the clock is already past it, so that a late timer does not add to the grace.
      a.abandonAt = Math.min(f.t, a.deadlineAt) + s.limits.graceMs;
    }
  };

  switch (f.type) {
    case "agent_spawned": {
      const parent = f.parentId === null ? undefined : agentOf(s, f.parentId);
      if (parent) parent.children.push(f.agentId);
      else s.startedAt = f.t;
      const depth = parent ? parent.depth + 1 : 0;
      s.agents.set(f.agentId, {
        id: f.agentId,
        parentId: f.parentId,
        role: f.role,
        goal: f.goal,
        ...(f.area === undefined ? {} : { area: f.area }),
        depth,
        budget: { ...f.budget },
        startedAt: f.t,
        deadlineAt: f.deadlineAt,
        spent: { steps: 0, modelCalls: 0, tokens: 0 },
        refused: [],
        children: [],
        joins: [],
        frameWaitMs: 0,
        frameHeldMs: 0,
        task: "open",
        status: "running",
      });
      return tell(f.agentId, "spawned", { label: cut(f.goal, 120), data: { role: f.role, depth, steps: f.budget.steps } });
    }
    case "spawn_refused":
      s.refusals.push({ agentId: f.agentId, reason: f.reason, goal: f.goal, at: f.t });
      return tell(f.agentId, "refused", { label: cut(f.goal, 120), data: { reason: f.reason } });
    case "step_charged": {
      const a = agentOf(s, f.agentId);
      a.spent.steps += 1;
      a.current = f.label;
      return tell(f.agentId, "step", {
        label: f.label,
        ...(f.ok === undefined ? {} : { ok: f.ok }),
        ...(f.durationMs === undefined ? {} : { durationMs: f.durationMs }),
      });
    }
    case "models_charged": {
      const a = agentOf(s, f.agentId);
      a.spent.modelCalls += f.modelCalls;
      a.spent.tokens += f.tokens;
      return undefined;
    }
    case "charge_refused":
      agentOf(s, f.agentId).refused.push(f.dimension);
      return tell(f.agentId, "budget", { data: { dimension: f.dimension } });
    case "join_asked":
      agentOf(s, f.agentId).joins.push([...f.children]);
      return undefined;

    case "frame_asked": {
      // Served at once from an idle frame or from one that can still be made; otherwise it has to queue.
      const free = s.limits.concurrency - s.held.size;
      const queues = s.queue.length >= free;
      s.queue.push({ agentId: f.agentId, since: f.t });
      return queues ? tell(f.agentId, "frame_wait") : undefined;
    }
    case "frame_making":
      s.making.push(f.index);
      s.framesAsked += 1;
      return undefined;
    case "frame_made":
      s.making = s.making.filter((i) => i !== f.index);
      s.idle.push(f.index);
      return undefined;
    case "frame_failed":
      s.making = s.making.filter((i) => i !== f.index);
      return undefined;
    case "frame_given": {
      const waited = leaveQueue(f.agentId);
      s.held.set(f.agentId, { index: s.idle.shift()!, since: f.t });
      return tell(f.agentId, "frame", { durationMs: waited });
    }
    case "frame_left":
      leaveQueue(f.agentId);
      return undefined;
    case "frame_released": {
      const { index, used } = putDown(f.agentId);
      s.idle.push(index);
      return tell(f.agentId, "frame_released", { durationMs: used });
    }
    case "frame_revoked":
      return tell(f.agentId, "frame_released", { durationMs: putDown(f.agentId).used, data: { revoked: true } });
    case "frame_disposed":
      s.idle = s.idle.filter((i) => i !== f.index);
      return undefined;

    case "lane_asked":
      s.lanes.set(f.lane, [...(s.lanes.get(f.lane) ?? []), f.agentId]);
      return undefined;
    case "lane_left": {
      const line = (s.lanes.get(f.lane) ?? []).filter((id) => id !== f.agentId);
      if (line.length > 0) s.lanes.set(f.lane, line);
      else s.lanes.delete(f.lane);
      return undefined;
    }

    case "observed": {
      const first = s.board.get(f.key);
      if (first) first.agents.push(f.agentId);
      else s.board.set(f.key, { value: f.value, agents: [f.agentId], others: new Set() });
      return undefined;
    }
    case "conflict_found": {
      const first = s.board.get(f.key)!;
      first.others.add(f.value);
      s.conflicts.push({
        key: f.key,
        first: { agentId: first.agents[0], value: first.value },
        second: { agentId: f.agentId, value: f.value },
        at: f.t,
      });
      return tell(f.agentId, "conflict", { label: cut(f.key, 120) });
    }

    case "cancel_asked":
      cancel(f.agentId, f.reason);
      return undefined;
    case "deadline_passed":
      cancel(f.agentId, OUT_OF_TIME);
      return undefined;
    case "task_settled": {
      const a = agentOf(s, f.agentId);
      a.task = f.how;
      if (f.how === "threw") a.message = f.message;
      return undefined;
    }
    case "task_abandoned":
      agentOf(s, f.agentId).task = "abandoned";
      return undefined;
    case "agent_ended": {
      const a = agentOf(s, f.agentId);
      const end = verdict(a);
      a.returned = left(s, a);
      a.status = end.status;
      a.reason = end.reason;
      a.endedAt = f.t;
      return tell(f.agentId, "ended", { data: { status: end.status, ...(end.reason === undefined ? {} : { reason: end.reason }) } });
    }
  }
}

/** State and events from facts alone. */
export function replay(empty: State, facts: readonly Fact[]): { state: State; events: AgentEvent[] } {
  const events = facts.map((f) => apply(empty, f)).filter((e) => e !== undefined);
  return { state: empty, events };
}

// ── Reporting it. Everything here is a copy. ──

function agentRecord(s: State, a: AgentState): AgentRecord {
  return {
    id: a.id,
    swarmId: s.swarmId,
    parentId: a.parentId,
    role: a.role,
    goal: a.goal,
    ...(a.area === undefined ? {} : { area: a.area }),
    depth: a.depth,
    status: a.status,
    ...(a.reason === undefined ? {} : { reason: a.reason }),
    budget: { ...a.budget },
    spent: { ...a.spent },
    // The root has no parent for anything to go back to.
    ...(a.returned === undefined || a.parentId === null ? {} : { returned: { ...a.returned } }),
    startedAt: a.startedAt,
    ...(a.endedAt === undefined ? {} : { endedAt: a.endedAt }),
    deadlineAt: a.deadlineAt,
    ...(a.current === undefined || hasEnded(a) ? {} : { current: a.current }),
    frameWaitMs: a.frameWaitMs,
    frameHeldMs: a.frameHeldMs,
    children: [...a.children],
  };
}

export function recordOf(s: State): SwarmRecord {
  const root = s.agents.get(ROOT);
  // Each agent before its children, and those in the order they were spawned, is id order.
  const inOrder = (a: AgentState | undefined): AgentState[] => (a ? [a, ...a.children.flatMap((id) => inOrder(agentOf(s, id)))] : []);
  return {
    id: s.swarmId,
    limits: { ...s.limits, budget: { ...s.limits.budget } },
    startedAt: s.startedAt,
    ...(root?.endedAt === undefined ? {} : { endedAt: root.endedAt }),
    agents: inOrder(root).map((a) => agentRecord(s, a)),
    conflicts: s.conflicts.map((c) => ({ key: c.key, first: { ...c.first }, second: { ...c.second }, at: c.at })),
    refusals: s.refusals.map((r) => ({ ...r })),
    // Whoever cancels the root cancels everything, its own deadline included.
    ...(root?.cancelled === undefined ? {} : { cancelled: root.cancelled }),
  };
}

export const observationsOf = (s: State): { key: string; value: string; agents: string[] }[] =>
  [...s.board].map(([key, o]) => ({ key, value: o.value, agents: [...o.agents] }));
