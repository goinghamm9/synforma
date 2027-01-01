/**
 * The rules of the swarm as tables, to be read beside the brief. The class in swarm.ts looks its answers up here:
 * for a state and something that happens, the next state, or null when it changes nothing.
 */
import { share } from "./ledger";
import type { AgentStatus, RefusalReason, SwarmLimits } from "./types";

type Table<State extends string, Happening extends string> = Record<State, Record<Happening, State | null>>;

// ── The life of an agent ──

/**
 * open       its task runs and nobody cancelled it
 * stopping   cancelled; its task has until the end of the grace period
 * returned   its task returned or threw, never cancelled; its last children are ending
 * closing    cancelled, and its task returned or threw; its last children are ending
 * abandoned  cancelled, and its task did not settle in time; its last children are ending
 * ended      final
 */
export type AgentPhase = "open" | "stopping" | "returned" | "closing" | "abandoned" | "ended";
export type AgentHappening = "cancel" | "deadline" | "task_settled" | "grace_passed" | "children_ended";

/** "children_ended" means: every child it has, if any, has ended. It is asked after every other change. */
export const AGENT_LIFE: Table<AgentPhase, AgentHappening> = {
  open:      { cancel: "stopping", deadline: "stopping", task_settled: "returned", grace_passed: null,        children_ended: null },
  stopping:  { cancel: null,       deadline: null,       task_settled: "closing",  grace_passed: "abandoned", children_ended: null },
  returned:  { cancel: "closing",  deadline: "closing",  task_settled: null,       grace_passed: null,        children_ended: "ended" },
  closing:   { cancel: null,       deadline: null,       task_settled: null,       grace_passed: null,        children_ended: "ended" },
  abandoned: { cancel: null,       deadline: null,       task_settled: null,       grace_passed: null,        children_ended: "ended" },
  ended:     { cancel: null,       deadline: null,       task_settled: null,       grace_passed: null,        children_ended: null },
};

/**
 * How long an agent has to end after it was cancelled. The root has all of graceMs and each level below it one share
 * less, so a parent still has time of its own when a child that hangs is abandoned. At least 1 ms, but never more than
 * graceMs: that is the bound on the whole run, also when it is 0.
 */
export function graceOf(depth: number, { graceMs, maxDepth }: Pick<SwarmLimits, "graceMs" | "maxDepth">): number {
  return Math.min(graceMs, Math.max(1, share(graceMs, maxDepth - depth + 1, maxDepth + 1)));
}

/**
 * What the task left behind when it settled: "failure" when it threw before anything cancelled its agent, "error" when
 * it threw afterwards, "nothing" when it never settled.
 */
export type Verdict = "value" | "failure" | "error" | "nothing";

/** The final status, by the phase an agent ends from. The other phases never lead to "ended". */
export const FINAL_STATUS: Record<"returned" | "closing" | "abandoned", Record<Verdict, AgentStatus>> = {
  returned:  { value: "done",    failure: "failed", error: "failed",  nothing: "failed" },
  closing:   { value: "stopped", failure: "failed", error: "stopped", nothing: "stopped" },
  abandoned: { value: "stopped", failure: "failed", error: "stopped", nothing: "stopped" },
};

// ── What an agent may do in each phase ──

export type Operation = "step" | "charge" | "observe" | "spawn" | "withFrame" | "exclusive" | "join";
export type Permission = "allowed" | "cancelled" | "ended";

/**
 * A task that has settled can only act through something it left running, so "returned" and "closing" answer
 * like "ended".
 * join is allowed longer than the rest: it only reads how children ended. It ends with the agent, so that a task
 * that was abandoned is refused everything.
 */
export const PERMISSIONS: Record<AgentPhase, Record<Operation, Permission>> = {
  open:      { step: "allowed",   charge: "allowed",   observe: "allowed",   spawn: "allowed",   withFrame: "allowed",   exclusive: "allowed",   join: "allowed" },
  stopping:  { step: "cancelled", charge: "cancelled", observe: "cancelled", spawn: "cancelled", withFrame: "cancelled", exclusive: "cancelled", join: "allowed" },
  returned:  { step: "ended",     charge: "ended",     observe: "ended",     spawn: "ended",     withFrame: "ended",     exclusive: "ended",     join: "allowed" },
  closing:   { step: "ended",     charge: "ended",     observe: "ended",     spawn: "ended",     withFrame: "ended",     exclusive: "ended",     join: "allowed" },
  abandoned: { step: "cancelled", charge: "cancelled", observe: "cancelled", spawn: "cancelled", withFrame: "cancelled", exclusive: "cancelled", join: "cancelled" },
  ended:     { step: "ended",     charge: "ended",     observe: "ended",     spawn: "ended",     withFrame: "ended",     exclusive: "ended",     join: "ended" },
};

// ── Spawning ──

export interface SpawnQuestion {
  permission: Permission;
  /** The asking role may spawn, and the role asked for exists. */
  roles: boolean;
  childDepth: number;
  maxDepth: number;
  agents: number;
  maxAgents: number;
  /** What is left covers what is asked for. */
  covered: boolean;
}

/** The reasons to refuse a spawn, in the order they are checked. The first that applies is the answer. */
export const SPAWN_REFUSALS: readonly { reason: RefusalReason; applies: (q: SpawnQuestion) => boolean }[] = [
  { reason: "ended",     applies: (q) => q.permission === "ended" },
  { reason: "cancelled", applies: (q) => q.permission === "cancelled" },
  { reason: "role",      applies: (q) => !q.roles },
  { reason: "depth",     applies: (q) => q.childDepth > q.maxDepth },
  { reason: "agents",    applies: (q) => q.agents >= q.maxAgents },
  { reason: "budget",    applies: (q) => !q.covered },
];

// ── One use of a frame or of a lane, from asking to giving back ──

/** A use that is over stays over: a function that settles after its agent was abandoned gives nothing back twice. */
export type UseState = "waiting" | "inside" | "over";
export type UseHappening = "granted" | "dropped" | "given_back" | "revoked";

export const USE_LIFE: Table<UseState, UseHappening> = {
  waiting: { granted: "inside", dropped: "over", given_back: null,   revoked: null },
  inside:  { granted: null,     dropped: null,   given_back: "over", revoked: "over" },
  over:    { granted: null,     dropped: null,   given_back: null,   revoked: null },
};

// ── The life of a place for a frame. There are `concurrency` places. ──

/**
 * empty   no frame here
 * making  the provider is making one
 * idle    a frame nobody uses
 * held    a frame one agent uses
 * closed  the run is over; a frame that still arrives is disposed of
 */
export type SlotState = "empty" | "making" | "idle" | "held" | "closed";
export type SlotHappening = "needed" | "made" | "not_made" | "granted" | "given_back" | "revoked" | "run_over";

export const SLOT_LIFE: Record<SlotState, Record<SlotHappening, { to: SlotState; dispose?: true } | null>> = {
  empty:  { needed: { to: "making" }, made: null, not_made: null, granted: null, given_back: null, revoked: null, run_over: { to: "closed" } },
  making: { needed: null, made: { to: "idle" }, not_made: { to: "empty" }, granted: null, given_back: null, revoked: null, run_over: { to: "closed" } },
  idle:   { needed: null, made: null, not_made: null, granted: { to: "held" }, given_back: null, revoked: null, run_over: { to: "closed", dispose: true } },
  held:   { needed: null, made: null, not_made: null, granted: null, given_back: { to: "idle" }, revoked: { to: "empty", dispose: true }, run_over: { to: "closed", dispose: true } },
  closed: { needed: null, made: { to: "closed", dispose: true }, not_made: null, granted: null, given_back: null, revoked: null, run_over: null },
};

// ── The life of a lane ──

export type LaneState = "free" | "taken";
/** "left" covers both ways out: the function settled, or its agent was abandoned. */
export const LANE_LIFE: Table<LaneState, "granted" | "left"> = {
  free:  { granted: "taken", left: null },
  taken: { granted: null,    left: "free" },
};
