import type { Decider } from "../decisions/types";
import type { ModelStatus, PlannerJobs, PlannerRequest } from "../planner/protocol";

/** The public types of the planning ensemble. The words "member", "position", "item" and "dispute" are explained in ./index.ts. */

/** What the injected call says a member answered. The core validates `result` and trusts nothing else about it. */
export type MemberReply = { ok: true; result: unknown; meta?: unknown } | { ok: false; error: string; meta?: unknown };

/** Asks one model for one job. The core never fetches; it is handed this. */
export type MemberCall = (member: { id: string; provider: string; model?: string }, request: PlannerRequest, signal: AbortSignal) => Promise<MemberReply>;

export interface EnsembleBudget {
  /** Models only. */
  maxMembers: number;
  /** 1 in this stage: no reader sees another's answer. */
  maxRounds: number;
  /** 1 in this stage. */
  maxDepth: number;
  /** Model calls over both jobs. */
  maxCalls: number;
  maxTokens: number;
  /** Time spent waiting for members, over both jobs. */
  maxWallClockMs: number;
}

/** What a person decided earlier about a dispute. */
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
  | string; // one of the route's own error texts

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
  /** False when the member was not confident: listed, and decides nothing. */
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
  /** Item ids of the rulings in force. One that settled its item but that the plan could not follow is in neither list; its item has no `applied` and says why. */
  rulingsApplied: string[];
  rulingsIgnored: string[];
  budget: { limit: EnsembleBudget; calls: number; tokens: number; waitedMs: number };
}

export interface EnsembleOptions {
  models: ModelStatus[];
  call: MemberCall;
  /** Which model the server gives each job. A job with `configured: false` is asked of no model. */
  jobs?: PlannerJobs;
  decider?: Decider | null;
  rulings?: Ruling[];
  budget?: Partial<EnsembleBudget>;
  callDeadlineMs?: number;
  now?: () => number;
}
