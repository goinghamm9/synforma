import type { z } from "zod";
import { decidePlan, type PlanDecisions } from "../decisions/planning";
import type { Decider } from "../decisions/types";
import { FieldMappingSchema, ParsedObjectiveSchema, PlannerCallMetaSchema, plannerKindOf, type ModelStatus, type PlannerJobs, type PlannerRequest } from "../planner/protocol";
import { ROUTE_ERRORS } from "../planner/remote";
import type { InferWorkflowInput } from "../planner/types";
import type { PlannerCallRecord } from "../types";
import type { Guest, Outcome } from "./gather";
import type { EnsembleEvent } from "./log";
import type { EnsembleBudget, EnsembleJob, MemberCall, MemberReason, MemberReport } from "./types";

/** Who sits at the table, who is asked, and how a reply is read. */

export interface ModelMember {
  id: string;
  provider: string;
  model?: string;
}

/** The models of the status, in its order: configured, not the rules under another name, each once. */
export function modelMembers(models: ModelStatus[]): ModelMember[] {
  const members = new Map<string, ModelMember>();
  for (const { configured, provider, model } of models) {
    if (!configured || plannerKindOf(provider) === "heuristic") continue;
    const id = model ? `model:${provider}/${model}` : `model:${provider}`;
    if (!members.has(id)) members.set(id, { id, provider, ...(model ? { model } : {}) });
  }
  return [...members.values()];
}

export function rosterOf(models: readonly ModelMember[], decider: Decider | null | undefined): Omit<MemberReport, "jobs">[] {
  return [
    ...["rules", "rules:names", "rules:options"].map((id) => ({ id, kind: "rules" as const })),
    ...models.map((m) => ({ ...m, kind: "model" as const })),
    ...(decider ? [{ id: "decision", kind: "decision" as const }] : []),
  ];
}

/** Why the model at `index` is not asked for a job now, or null when it is. */
export function whyNotAsked(
  index: number,
  job: EnsembleJob,
  jobs: PlannerJobs | undefined,
  limit: EnsembleBudget,
  used: { calls: number; tokens: number; waitedMs: number },
): { status: "dropped" | "not_asked"; reason: MemberReason } | null {
  if (jobs?.[job]?.configured === false) return { status: "not_asked", reason: "job left to the rules" };
  if (index >= limit.maxMembers) return { status: "dropped", reason: "budget: members" };
  if (used.waitedMs >= limit.maxWallClockMs) return { status: "dropped", reason: "budget: time" };
  if (used.tokens >= limit.maxTokens) return { status: "dropped", reason: "budget: tokens" };
  if (used.calls >= limit.maxCalls) return { status: "dropped", reason: "budget: calls" };
  return null;
}

// ─────────────── a model's reply ───────────────

/** An objective is at most this long, so nothing stated in it is longer. */
const MAX_TEXT = 8_000;
/** Lists are compared pair by pair; these keep a hostile answer from holding the page up. */
const MAX_LIST = 60;
const MAX_LIST_TEXT = 4 * MAX_TEXT;

function boundedList(texts: string[]): boolean {
  return texts.length <= MAX_LIST && texts.every((t) => t.length <= MAX_TEXT) && texts.reduce((n, t) => n + t.length, 0) <= MAX_LIST_TEXT;
}

/** The protocol's schema, and no larger than an answer about an objective can be. */
export const ObjectiveAnswerSchema = ParsedObjectiveSchema.refine(
  (p) => [p.title, p.population, p.targetBehavior, p.successDefinition].every((t) => t.length <= MAX_TEXT) && boundedList(p.policyConstraints) && boundedList(p.requirements.map((r) => r.text)),
  "larger than an objective",
);
export const MappingAnswerSchema = FieldMappingSchema;

export type MappingAnswer = z.infer<typeof FieldMappingSchema>;

export interface Reading<T> {
  /** Absent when the reply cannot be used. */
  answer?: T;
  reason?: MemberReason;
  meta?: z.infer<typeof PlannerCallMetaSchema>;
  tokens: number;
}

function chars(value: unknown): number {
  try {
    return JSON.stringify(value)?.length ?? 0;
  } catch {
    return 0; // not JSON, so it was never sent as text
  }
}

function estimate(request: PlannerRequest, result: unknown): number {
  return Math.ceil(chars(request) / 4) + Math.ceil(chars(result ?? "") / 4);
}

function attempt<T>(read: () => T): T | undefined {
  try {
    return read();
  } catch {
    return undefined;
  }
}

/** One model as a guest: its own copy of the request goes out, and only validated data comes back. */
export function modelGuest<T>(member: ModelMember, request: PlannerRequest, schema: z.ZodType<T>, call: MemberCall): Guest<Reading<T>> {
  return {
    ask: (signal) => call({ ...member }, structuredClone(request), signal),
    read(reply) {
      const { ok, result, error, meta: rawMeta } = Object(reply) as { ok?: unknown; result?: unknown; error?: unknown; meta?: unknown };
      const meta = attempt(() => PlannerCallMetaSchema.safeParse(rawMeta).data);
      const { inputTokens, outputTokens } = meta?.usage ?? {};
      const tokens = inputTokens !== undefined && outputTokens !== undefined ? inputTokens + outputTokens : estimate(request, result);
      if (ok !== true) return { reason: ROUTE_ERRORS.find((known) => known === error) ?? "call failed", meta, tokens };
      const answer = attempt(() => schema.safeParse(result).data);
      return answer === undefined ? { reason: "answer did not match the schema", meta, tokens } : { answer, meta, tokens };
    },
  };
}

/** What a model's outcome puts in the log: the member's status, its tokens and the record of the call. */
export function modelEvent<T>(member: ModelMember, job: EnsembleJob, request: PlannerRequest, outcome: Outcome<Reading<T>>, at: number, deadlineMs: number): EnsembleEvent {
  const reading: Reading<T> =
    outcome.state === "answered" ? outcome.value : { reason: outcome.state === "late" ? "no answer in time" : "call failed", tokens: estimate(request, undefined) };
  const { meta, tokens, reason } = reading;
  const latencyMs = meta?.latencyMs ?? (outcome.state === "late" ? deadlineMs : outcome.latencyMs);
  const call: PlannerCallRecord = {
    at,
    task: job,
    provider: meta?.provider ?? member.provider,
    model: meta?.model ?? member.model,
    modelReported: meta?.modelReported,
    latencyMs,
    inputTokens: meta?.usage?.inputTokens,
    outputTokens: meta?.usage?.outputTokens,
    attempts: meta?.attempts,
    fallbackReason: reason,
  };
  return reason === undefined ? { type: "member answered", member: member.id, latencyMs, tokens, call } : { type: "member failed", member: member.id, reason, latencyMs, tokens, call };
}

// ─────────────── the decision model ───────────────

/** The decision model as a guest. `decidePlan` asks one question after another: once the job has given up, no further one goes out. */
export function decisionGuest(decider: Decider, input: InferWorkflowInput): Guest<PlanDecisions> {
  return {
    ask: async (signal) => {
      const whileWanted = <I, O>(ask: (input: I) => Promise<O | null>) => async (question: I) => (signal.aborted ? null : ask(question));
      const guarded: Decider = {
        name: decider.name,
        get lastError() {
          return decider.lastError;
        },
        chooseField: whileWanted((q) => decider.chooseField(q)),
        chooseControl: whileWanted((q) => decider.chooseControl(q)),
        assessCommits: whileWanted((q) => decider.assessCommits(q)),
        chooseMapping: whileWanted((q) => decider.chooseMapping(q)),
        assessJudgment: whileWanted((q) => decider.assessJudgment(q)),
      };
      return (await decidePlan(guarded, structuredClone(input.parsed), structuredClone(input.states))).decisions;
    },
    // Plain data by now; the copy cuts what the decider may still hold.
    read: (decisions) => structuredClone(decisions as PlanDecisions),
  };
}

export function decisionEvent(outcome: Outcome<PlanDecisions>): EnsembleEvent {
  const member = "decision";
  if (outcome.state === "late") return { type: "member failed", member, reason: "no answer in time" };
  const { latencyMs } = outcome;
  if (outcome.state === "threw") return { type: "member failed", member, reason: "call failed", latencyMs };
  const { asked, mappings, judgment, unavailable } = outcome.value;
  if (!asked) return { type: "member skipped", member, status: "not_asked" };
  if (unavailable !== null && !mappings.length && !judgment.length) return { type: "member failed", member, reason: "call failed", latencyMs };
  return { type: "member answered", member, latencyMs };
}
