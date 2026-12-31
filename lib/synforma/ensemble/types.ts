import type { Decider } from "../decisions/types";
import type { ModelStatus, PlannerJobs, PlannerRequest } from "../planner/protocol";

/** What the planning ensemble is given and what it reports. The rules that use these types are in ./tables.ts. */

export type MemberReply =
  | { ok: true; result: unknown; meta?: unknown }
  | { ok: false; error: string; meta?: unknown };

/** Asks one member one job. The core never fetches: whoever builds the planner hands this in. */
export type MemberCall = (
  member: { id: string; provider: string; model?: string },
  request: PlannerRequest,
  signal: AbortSignal,
) => Promise<MemberReply>;

export interface EnsembleBudget {
  /** Language models that take part; the rule readers and the decision model do not count. */
  maxMembers: number;
  maxRounds: number;
  maxDepth: number;
  /** Model calls over both jobs. */
  maxCalls: number;
  /** A job starts no model call once this many tokens are used. */
  maxTokens: number;
  /** Time spent waiting for members, added over both jobs. */
  maxWallClockMs: number;
}

/** A person's earlier decision about a dispute. */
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

export interface MemberJobReport {
  status: MemberStatus;
  reason?: MemberReason;
  latencyMs?: number;
  tokens?: number;
}

export interface MemberReport {
  id: string;
  kind: "rules" | "model" | "decision";
  provider?: string;
  model?: string;
  jobs: Partial<Record<EnsembleJob, MemberJobReport>>;
}

export type ItemOutcome = "agreed" | "single" | "disputed" | "ruled" | "silent" | "rejected" | "cautious";

export interface ItemAnswer {
  member: string;
  answer: string;
  confidence?: number;
  /** False for an answer that is shown and decides nothing. */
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
  /** Items whose ruling is in force. */
  rulingsApplied: string[];
  /** Items with a ruling that no longer fits what is on offer. */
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
  /** Longest wait for one job's members. Default REMOTE_DEADLINE_MS. */
  callDeadlineMs?: number;
  now?: () => number;
}
