import type { ZodType } from "zod";
import { PlannerCallMetaSchema, type PlannerRequest } from "../planner/protocol";
import { ROUTE_ERRORS } from "../planner/remote";
import type { ParsedObjective, PlannerCallRecord } from "../types";
import type { ModelMember } from "./budget";
import type { Settled } from "./gather";
import type { MemberReason } from "./types";

/** Reading a reply. It may be anything, so every look at it is guarded, and nothing of it is kept but what is returned here. */

/** Longest text taken from a reply, and most entries of a list. Comparing texts costs time, and a reply can be of any size. */
export const MAX_TEXT = 1_000;
export const MAX_ENTRIES = 40;

export const clip = (text: string): string => text.slice(0, MAX_TEXT);

type CallMeta = { [K in keyof ReturnType<typeof PlannerCallMetaSchema.parse>]: ReturnType<typeof PlannerCallMetaSchema.parse>[K] };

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

/** A model's reading of the objective with every text and list held to a size. The requirement list keeps its length, which says whether it is the rules' list. */
export function boundedObjective(p: ParsedObjective): ParsedObjective {
  const texts = (list: string[]) => list.slice(0, MAX_ENTRIES).map(clip).filter((t) => t.trim());
  return {
    ...p,
    title: clip(p.title),
    population: clip(p.population),
    targetBehavior: clip(p.targetBehavior),
    successDefinition: clip(p.successDefinition),
    policyConstraints: texts(p.policyConstraints),
    objectHints: texts(p.objectHints),
    entryHints: texts(p.entryHints),
    requirements: p.requirements.map((r) => {
      const { expectation: e, ...rest } = r;
      const values = (list: string[] | undefined) => list && texts(list);
      return { ...rest, text: clip(r.text), ...(e && { expectation: { ...e, fieldHint: clip(e.fieldHint), acceptedValues: values(e.acceptedValues), rejectedValues: values(e.rejectedValues) } }) };
    }),
  };
}
