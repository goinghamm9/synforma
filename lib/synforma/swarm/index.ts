/**
 * The core of the swarm runtime: agents with budgets that come out of their parent's, frames and lanes in turn,
 * observations that keep a disagreement, and a record of who did what. Pure: no page, driver, store or React.
 */
export { planHandoff } from "./handoff";
export type { HandoffInput, HandoffPlan, WorkItem } from "./handoff";
export { Swarm } from "./swarm";
export { DEFAULT_SWARM_LIMITS, ROLE_PROFILES, SwarmCancelled, SwarmMisuse } from "./types";
export type {
  AgentBudget, AgentContext, AgentEvent, AgentEventKind, AgentHandle, AgentOutcome, AgentRecord, AgentRole, AgentSpec,
  AgentStatus, FrameProvider, RefusalReason, SwarmConflict, SwarmLimits, SwarmRecord, Timers,
} from "./types";
