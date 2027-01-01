import type { z, ZodType } from "zod";
import { ParsedObjectiveSchema, PlannerCallMetaSchema, type PlannerRequest } from "../planner/protocol";
import { ROUTE_ERRORS } from "../planner/remote";
import { isReportableModelId } from "../models/model-id";
import type { ParsedObjective, PlannerCallRecord } from "../types";
import type { ModelMember } from "./budget";
import type { Settled } from "./gather";
import type { MemberReason } from "./types";

/** Reading a reply. It may be anything, so every look at it is guarded, and nothing of it is kept but what is returned here. */

/** How the answers of a job are read: the protocol's schema, and what no honest answer exceeds. */
export interface Reader<T> {
  schema: ZodType<T>;
  fits?: (answer: T) => boolean;
}

/**
 * Entries in all the lists of a reply together. The schema collects every fault of every entry, so a reply of a million
 * bad ones would hold the job for seconds and can use up the memory. No form has nearly as many fields.
 */
const MAX_LISTED = 60_000;

/** Counts without looking at more than it has to; the schema runs only on what passes. */
function isReadable(result: unknown): boolean {
  const open = [result];
  const seen = new Set<unknown>();
  let listed = 0;
  while (open.length) {
    const value = open.pop();
    if (!value || typeof value !== "object" || seen.has(value)) continue;
    seen.add(value);
    if (Array.isArray(value) && (listed += value.length) > MAX_LISTED) return false;
    for (const x of Object.values(value)) if (x && typeof x === "object") open.push(x);
  }
  return true;
}

/** The protocol takes an objective of up to this many characters, so what is stated in one is no longer than that. */
const MAX_TEXT = 8_000;
/** An objective has some dozens of entries at most, unless the rules themselves found more. */
const MAX_ENTRIES = 60;
/** Lists are compared entry by entry, so a very long one is taken only when it is as long as the rules' own. */
const MAX_COMPARED = 500;

/**
 * No larger than a reading of an objective can be, next to what the rules found in it. A larger one is refused as a
 * whole: cut short, it could lose a judgment flag or turn a constraint around, and nobody would see it.
 */
export function objectiveReader(base: ParsedObjective): Reader<ParsedObjective> {
  const size = (texts: string[]) => texts.reduce((n, t) => n + t.length, 0);
  const count = (n: number, own: number) => n === own || n <= Math.min(Math.max(own, MAX_ENTRIES), MAX_COMPARED);
  const fits = (p: ParsedObjective) => {
    // A value in quotes stands in the hint and among the accepted values.
    const expected = p.requirements.map(({ expectation: e }) => [e?.fieldHint, ...(e?.acceptedValues ?? []), ...(e?.rejectedValues ?? [])].join(" "));
    return (
      count(p.requirements.length, base.requirements.length) &&
      count(p.policyConstraints.length, base.policyConstraints.length) &&
      p.objectHints.length <= MAX_ENTRIES &&
      p.entryHints.length <= MAX_ENTRIES &&
      size(expected) <= 2 * MAX_TEXT &&
      [[p.title], [p.population], [p.targetBehavior], [p.successDefinition], p.policyConstraints, p.requirements.map((r) => r.text), p.objectHints, p.entryHints].every((texts) => size(texts) <= MAX_TEXT)
    );
  };
  return { schema: ParsedObjectiveSchema, fits };
}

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

export function readReply<T>(raw: unknown, request: PlannerRequest, { schema, fits }: Reader<T>): ReadReply<T> {
  const reply = attempt(() => (raw && typeof raw === "object" ? { ...(raw as Record<string, unknown>) } : undefined));
  const meta = attempt(() => PlannerCallMetaSchema.safeParse(reply?.meta).data);
  const tokens = tokensOf(request, reply?.result, meta);
  if (reply?.ok !== true) return { reason: ROUTE_ERRORS.find((known) => known === reply?.error) ?? "call failed", meta, tokens };
  if (attempt(() => isReadable(reply.result)) === false) return { reason: "answer too large", meta, tokens };
  const parsed = attempt(() => schema.safeParse(reply.result));
  if (!parsed?.success) return { reason: "answer did not match the schema", meta, tokens };
  return fits && !fits(parsed.data) ? { reason: "answer too large", meta, tokens } : { answer: parsed.data, meta, tokens };
}

/** A settled call as the job uses it: a call that threw or never answered is that member's failure. */
export function heard<T>(member: ModelMember, settled: Settled<unknown>, request: PlannerRequest, reader: Reader<T>, deadlineMs: number): HeardModel<T> {
  const read: ReadReply<T> =
    settled.state === "done" ? readReply(settled.value, request, reader) : { reason: settled.state === "late" ? "no answer in time" : "call failed", tokens: tokensOf(request, undefined, undefined) };
  // The route's own measure is the better one, but no call took longer than it was waited for.
  const reported = read.meta?.latencyMs;
  return { ...read, member, latencyMs: reported !== undefined && reported <= deadlineMs ? reported : settled.elapsedMs };
}

/** The usual forms of an API key; some of them would pass for a model id. */
const KEY_FORM = /^(sk-|xai-|gsk_|AIza)/;

/** The member is who was asked, whatever the reply says about it. */
export function callRecord(task: PlannerCallRecord["task"], at: number, { member, meta, latencyMs, reason }: HeardModel<unknown>): PlannerCallRecord {
  const claimed = meta?.modelReported;
  return {
    at,
    task,
    provider: member.provider,
    model: member.model,
    modelReported: claimed !== undefined && (claimed === member.model || (isReportableModelId(claimed) && !KEY_FORM.test(claimed))) ? claimed : undefined,
    latencyMs,
    inputTokens: meta?.usage?.inputTokens,
    outputTokens: meta?.usage?.outputTokens,
    attempts: meta?.attempts,
    fallbackReason: reason,
  };
}
