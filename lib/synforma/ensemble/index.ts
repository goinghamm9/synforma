/**
 * A stand-in for the planning ensemble: the brief's names and types, and methods that do nothing but throw.
 * It exists so that verify/ensemble-exam.spec.ts compiles and runs before there is an implementation.
 */
import type { DiscoveredState } from "../engine/explorer";
import type { Decider } from "../decisions";
import type { PlannerTask } from "../models/jobs";
import { REMOTE_DEADLINE_MS } from "../planner/deadlines";
import type { ModelStatus, PlannerJobs, PlannerRequest } from "../planner/protocol";
import type { AssistanceContent, ComposeAssistanceInput, DiagnoseInput, DiagnoseOutput, InferWorkflowInput, ParseObjectiveInput, Planner, PlannerWait } from "../planner/types";
import type { ParsedObjective, PlannerCallRecord, PlannerKind, SemanticElement, Workflow } from "../types";

export type MemberReply = { ok: true; result: unknown; meta?: unknown } | { ok: false; error: string; meta?: unknown };

export type MemberCall = (member: { id: string; provider: string; model?: string }, request: PlannerRequest, signal: AbortSignal) => Promise<MemberReply>;

export interface EnsembleBudget {
  maxMembers: number;
  maxRounds: number;
  maxDepth: number;
  maxCalls: number;
  maxTokens: number;
  maxWallClockMs: number;
}

export const DEFAULT_ENSEMBLE_BUDGET: EnsembleBudget = { maxMembers: 5, maxRounds: 1, maxDepth: 1, maxCalls: 10, maxTokens: 60_000, maxWallClockMs: 2 * REMOTE_DEADLINE_MS + 4_000 };

export interface Ruling {
  itemId: string;
  answer: string | null;
  among: string[];
  by: string;
  at: number;
}

export type EnsembleJob = "parseObjective" | "mapFields";
export type MemberStatus = "answered" | "failed" | "dropped" | "not_asked";
export type MemberReason = string;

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
  counted: boolean;
}

export interface EnsembleItem {
  id: string;
  kind: "judgment" | "constraint" | "mapping" | "mode";
  job: EnsembleJob;
  subject: string;
  answers: ItemAnswer[];
  outcome: ItemOutcome;
  applied?: string;
  note?: string;
}

export interface Dispute {
  itemId: string;
  requirementId: string;
  options: { answer: string; label: string; members: string[] }[];
  inForce?: string;
}

export interface EnsembleReport {
  members: MemberReport[];
  items: EnsembleItem[];
  disputes: Dispute[];
  rulingsApplied: string[];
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

const missing = (): never => {
  throw new Error("not implemented");
};

/* eslint-disable @typescript-eslint/no-unused-vars -- the signatures are the point */
export function positionOf(state: DiscoveredState, field: SemanticElement): string {
  return missing();
}

export function positionLabel(position: string, states: DiscoveredState[]): string {
  return missing();
}

export class EnsemblePlanner implements Planner {
  readonly kind = "ensemble" as const;
  onWait?: (wait: PlannerWait | null) => void;
  constructor(options: EnsembleOptions) {}
  async parseObjective(input: ParseObjectiveInput): Promise<ParsedObjective> {
    return missing();
  }
  async inferWorkflow(input: InferWorkflowInput): Promise<Workflow> {
    return missing();
  }
  async diagnose(input: DiagnoseInput): Promise<DiagnoseOutput> {
    return missing();
  }
  async composeAssistance(input: ComposeAssistanceInput): Promise<AssistanceContent> {
    return missing();
  }
  takeCalls(): PlannerCallRecord[] {
    return missing();
  }
  kindFor(task: PlannerTask): PlannerKind {
    return missing();
  }
  takeEnsemble(): EnsembleReport {
    return missing();
  }
}
