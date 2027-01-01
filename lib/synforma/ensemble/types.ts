import type { Decider } from "../decisions/types";
import type { ModelStatus, PlannerJobs, PlannerRequest } from "../planner/protocol";
import type { Planner } from "../planner/types";
import type { Lead, ProposedList } from "./objective";

/** The public types of the planning ensemble. The words "member", "position", "item" and "dispute" are explained in ./index.ts. */

/** What the injected call says a member answered. The core validates `result` and trusts nothing else about it. */
export type MemberReply = { ok: true; result: unknown; meta?: unknown } | { ok: false; error: string; meta?: unknown };

/**
 * Asks one model for one job. The core never fetches; it is handed this. What it returns or throws is the member's own
 * affair, but a listener it puts on `signal` must not throw: that error has no caller and reaches the whole process.
 */
export type MemberCall = (member: { id: string; provider: string; model?: string; place: number }, request: PlannerRequest, signal: AbortSignal) => Promise<MemberReply>;

export interface EnsembleBudget {
  /** Models only. */
  maxMembers: number;
  /** 1 in this stage: no reader sees another's answer. */
  maxRounds: number;
  /** 1 in this stage. */
  maxDepth: number;
  /** Model calls over both jobs. */
  maxCalls: number;
  /** Each model that is asked has an equal share of it. */
  maxTokens: number;
  /** Time spent waiting for members, over both jobs. */
  maxWallClockMs: number;
}

/** What a person decided earlier about a dispute. */
export interface Ruling {
  itemId: string;
  /**
   * The position chosen, or null: none of these, I do this myself. That is about the person and not about the options, so it
   * holds whatever is on offer. For the item "destination" one of the destinations; null does not answer that.
   */
  answer: string | null;
  /** Every position, or destination, that was on offer when the person ruled. */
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
  | "answer too large"
  | "some questions got no answer" // the decision model, `answered`, when it left a question it was asked open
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
  /** The id the status gives, or the name it answered under. */
  model?: string;
  jobs: Partial<Record<EnsembleJob, { status: MemberStatus; reason?: MemberReason; latencyMs?: number; tokens?: number }>>;
}

export type ItemOutcome = "agreed" | "single" | "disputed" | "ruled" | "silent" | "rejected" | "cautious" | "first";

export interface ItemAnswer {
  member: string;
  answer: string;
  confidence?: number;
  /** False when the member was not confident: listed, and decides nothing. */
  counted: boolean;
}

export interface EnsembleItem {
  id: string;
  kind: "judgment" | "constraint" | "mapping" | "mode" | "requirement" | "wording" | "reading" | "destination";
  job: EnsembleJob;
  /** The requirement id, the step id, the constraint's text, the name of the parse's field, or "destination". */
  subject: string;
  answers: ItemAnswer[];
  outcome: ItemOutcome;
  /** The answer in force, when one is. */
  applied?: string;
  note?: string;
}

export interface Dispute {
  itemId: string;
  /** `mapping`: where a requirement goes. `destination`: which form the objective is about, and there can be one. */
  kind: "mapping" | "destination";
  /** Empty for a destination. */
  requirementId: string;
  /**
   * Every counted position, or the place where each counted plan would end, with words for a person and the members behind it. `elsewhere`: on another route than the
   * plan of reference ends on. This plan cannot fill it, and a ruling for it is unmet. `destructive`: the plan would end with a
   * control that is not plainly a commit, because it destroys, sends or pays or its name does not say, so nobody can rule for
   * it; never set where the rules' own plan ends.
   */
  options: { answer: string; label: string; members: string[]; elsewhere: boolean; destructive?: true }[];
  /** Where the rules' plan has the requirement now, if anywhere; of a destination, where the rules' plan ends ("" when they have none). */
  inForce?: string;
  /** When the question is open because the commit step would change: which way the requirement would go. */
  commitStep?: "onto" | "off" | "within";
}

export interface EnsembleReport {
  members: MemberReport[];
  items: EnsembleItem[];
  disputes: Dispute[];
  /** Item ids, as in the two lists below. */
  rulingsApplied: string[];
  /** Rulings that do not answer the question as it stands now. */
  rulingsIgnored: string[];
  /** Rulings that fit but that the plan could not follow. Their disputes are still open. */
  rulingsUnmet: string[];
  /**
   * Every requirement that is a judgment requirement, whoever flagged it: after the objective job, those of the parse it
   * returned; after the mapping job, those that hold in the end. The caller writes these flags into the program's
   * requirements: the returned workflow cannot carry one on its commit step.
   */
  judgment: string[];
  /**
   * The lists that models made of an objective in which the rules read none, in member order. None of them is in the parse,
   * and nothing is planned from one until a person accepts it.
   */
  proposals?: ProposedList[];
  /** Of the objective job, for a later plan of the same objective: who read it, and what leads the rules to another form. */
  objective?: { readBy: string[]; leads: Lead[] };
  /** `decisions`: questions put to the decision model, which no limit but the time holds for. Absent without one. */
  budget: { limit: EnsembleBudget; calls: number; tokens: number; waitedMs: number; decisions?: number };
}

export interface EnsembleOptions {
  models: ModelStatus[];
  call: MemberCall;
  /** Which model the server gives each job. A job with `configured: false` is asked of no model. */
  jobs?: PlannerJobs;
  decider?: Decider | null;
  rulings?: Ruling[];
  /** Does the two other jobs, `diagnose` and `composeAssistance`. Without one the rules do. */
  delegate?: Planner;
  budget?: Partial<EnsembleBudget>;
  callDeadlineMs?: number;
  now?: () => number;
}
