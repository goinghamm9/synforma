import type { Decider } from "../decisions/types";
import { REMOTE_DEADLINE_MS } from "../planner/deadlines";
import type { ModelStatus, PlannerJobs, PlannerRequest } from "../planner/protocol";

/** What a member's call may answer. The core trusts none of it: see ./members.ts. */
export type MemberReply =
  | { ok: true; result: unknown; meta?: unknown }
  | { ok: false; error: string; meta?: unknown };

export type MemberCall = (
  member: { id: string; provider: string; model?: string },
  request: PlannerRequest,
  signal: AbortSignal,
) => Promise<MemberReply>;

export interface EnsembleBudget {
  /** Counts models only. */
  maxMembers: number;
  /** One round, one level: no reader sees another's answer. Other values are refused. */
  maxRounds: number;
  maxDepth: number;
  maxCalls: number;
  maxTokens: number;
  /** Time spent waiting for members, over both jobs. */
  maxWallClockMs: number;
}

export const DEFAULT_ENSEMBLE_BUDGET: EnsembleBudget = {
  maxMembers: 5,
  maxRounds: 1,
  maxDepth: 1,
  maxCalls: 10,
  maxTokens: 60_000,
  maxWallClockMs: 2 * REMOTE_DEADLINE_MS + 4_000,
};

/** What a person decided about a disputed mapping. */
export interface Ruling {
  itemId: string;
  /** The position chosen, or null: none of these, I do this myself. */
  answer: string | null;
  /** Every position that was on offer when the person ruled. */
  among: string[];
  by: string;
  at: number;
}

export type EnsembleJob = "parseObjective" | "mapFields";
export type MemberStatus = "answered" | "failed" | "dropped" | "not_asked";
export type MemberReason =
  | "no answer in time"
  | "call failed"
  | "answer did not match the schema"
  | "budget: members"
  | "budget: calls"
  | "budget: tokens"
  | "budget: time"
  | "job left to the rules"
  // One of the route's own error texts. `& {}` keeps the names above in an editor's suggestions.
  | (string & {});

export interface MemberReport {
  id: string;
  kind: "rules" | "model" | "decision";
  provider?: string;
  model?: string;
  jobs: Partial<Record<EnsembleJob, { status: MemberStatus; reason?: MemberReason; latencyMs?: number; tokens?: number }>>;
}

export type ItemOutcome = "agreed" | "single" | "disputed" | "ruled" | "silent" | "rejected" | "cautious";

export interface ItemAnswer {
  member: string;
  answer: string;
  confidence?: number;
  /** False when the member is not confident enough: the answer is listed and decides nothing. */
  counted: boolean;
}

export interface EnsembleItem {
  id: string;
  kind: "judgment" | "constraint" | "mapping" | "mode";
  job: EnsembleJob;
  /** The requirement id, the step id, or the constraint's text. */
  subject: string;
  answers: ItemAnswer[];
  outcome: ItemOutcome;
  /** The answer in force, when one is. */
  applied?: string;
  note?: string;
}

export interface Dispute {
  itemId: string;
  requirementId: string;
  /** Every counted position, with words for a person and the members behind it. */
  options: { answer: string; label: string; members: string[] }[];
  /** Where the rules' plan has the requirement now, if anywhere. */
  inForce?: string;
}

export interface EnsembleReport {
  members: MemberReport[];
  items: EnsembleItem[];
  disputes: Dispute[];
  /** Items settled by a ruling. The item's note says when the plan could not follow it. */
  rulingsApplied: string[];
  /** Items with a ruling that does not fit what is on offer now. */
  rulingsIgnored: string[];
  budget: { limit: EnsembleBudget; calls: number; tokens: number; waitedMs: number };
}

export interface EnsembleOptions {
  models: ModelStatus[];
  call: MemberCall;
  jobs?: PlannerJobs;
  decider?: Decider | null;
  rulings?: Ruling[];
  budget?: Partial<EnsembleBudget>;
  callDeadlineMs?: number;
  now?: () => number;
}
