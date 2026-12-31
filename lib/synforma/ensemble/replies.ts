import type { z, ZodType } from "zod";
import { ParsedObjectiveSchema, PlannerCallMetaSchema, type PlannerRequest } from "../planner/protocol";
import { ROUTE_ERRORS } from "../planner/remote";
import type { PlannerCallRecord } from "../types";
import type { ModelMember } from "./budget";
import type { Settled } from "./gather";
import type { MemberReason } from "./types";

/** Reading a reply. It may be anything, so every look at it is guarded, and nothing of it is kept but what is returned here. */

/** The protocol takes an objective of up to this many characters, so nothing stated in one is longer. */
const MAX_TEXT = 8_000;
/** Lists are compared entry by entry; these keep an endless one from holding the page up. */
const MAX_ENTRIES = 100;
const MAX_LIST_TEXT = 3 * MAX_TEXT;

function plausibleList(texts: string[]): boolean {
  return texts.length <= MAX_ENTRIES && texts.reduce((n, t) => n + t.length, 0) <= MAX_LIST_TEXT;
}

/**
 * The protocol's schema, and no larger than a reading of an objective can be. A larger one is refused as a whole: cut
 * short, it could lose a judgment flag or turn a constraint around, and nobody would see it.
 */
export const ObjectiveAnswerSchema = ParsedObjectiveSchema.refine(
  (p) =>
    [p.title, p.population, p.targetBehavior, p.successDefinition, ...p.policyConstraints, ...p.requirements.map((r) => r.text)].every((t) => t.length <= MAX_TEXT) &&
    [p.policyConstraints, p.objectHints, p.entryHints].every(plausibleList) &&
    plausibleList(p.requirements.map(({ text, expectation: e }) => [text, e?.fieldHint, ...(e?.acceptedValues ?? []), ...(e?.rejectedValues ?? [])].join(" "))),
  "larger than a reading of an objective",
);

type CallMeta = z.infer<typeof PlannerCallMetaSchema>;

export interface ReadReply<T> {
  /** The validated answer; absent when there is a reason. */
  answer?: T;
  reason?: MemberReason;
  meta?: CallMeta;
  tokens: number;
}

/** An outcome of one asked model, with what the record and the report need. */
export interface HeardModel<T> extends ReadReply<T> {
  member: ModelMember;
  latencyMs: number;
}

/** The value, or undefined when looking at it throws. */
function attempt<T>(look: () => T): T | undefined {
  try {
    return look();
  } catch {
    return undefined;
  }
}

const chars = (value: unknown): number => attempt(() => JSON.stringify(value ?? "")?.length) ?? 0;

/** As reported when both counts are there, else about four characters to a token. */
function tokensOf(request: PlannerRequest, result: unknown, meta: CallMeta | undefined): number {
  const { inputTokens, outputTokens } = meta?.usage ?? {};
  if (inputTokens !== undefined && outputTokens !== undefined) return inputTokens + outputTokens;
  return Math.ceil(chars(request) / 4) + Math.ceil(chars(result) / 4);
}

export function readReply<T>(raw: unknown, request: PlannerRequest, schema: ZodType<T>): ReadReply<T> {
  const reply = attempt(() => (raw && typeof raw === "object" ? { ...(raw as Record<string, unknown>) } : undefined));
  const meta = attempt(() => PlannerCallMetaSchema.safeParse(reply?.meta).data);
  const tokens = tokensOf(request, reply?.result, meta);
  if (reply?.ok !== true) return { reason: ROUTE_ERRORS.find((known) => known === reply?.error) ?? "call failed", meta, tokens };
  const parsed = attempt(() => schema.safeParse(reply.result));
  return parsed?.success ? { answer: parsed.data, meta, tokens } : { reason: "answer did not match the schema", meta, tokens };
}

/** A settled call as the job uses it: a call that threw or never answered is that member's failure. */
export function heard<T>(member: ModelMember, settled: Settled<ReadReply<T>>, request: PlannerRequest): HeardModel<T> {
  const read: ReadReply<T> =
    settled.state === "done" ? settled.value : { reason: settled.state === "late" ? "no answer in time" : "call failed", tokens: tokensOf(request, undefined, undefined) };
  return { ...read, member, latencyMs: read.meta?.latencyMs ?? settled.elapsedMs };
}

export function callRecord(task: PlannerCallRecord["task"], at: number, { member, meta, latencyMs, reason }: HeardModel<unknown>): PlannerCallRecord {
  return {
    at,
    task,
    provider: meta?.provider ?? member.provider,
    model: meta?.model ?? member.model,
    modelReported: meta?.modelReported,
    latencyMs,
    inputTokens: meta?.usage?.inputTokens,
    outputTokens: meta?.usage?.outputTokens,
    attempts: meta?.attempts,
    fallbackReason: reason,
  };
}
