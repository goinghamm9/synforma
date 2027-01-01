import type { z, ZodType } from "zod";
import { FieldMappingSchema, ParsedObjectiveSchema, PlannerCallMetaSchema, type PlannerRequest } from "../planner/protocol";
import { ROUTE_ERRORS } from "../planner/remote";
import { isReportableModelId } from "../models/model-id";
import type { ParsedObjective, PlannerCallRecord } from "../types";
import type { ModelMember } from "./budget";
import type { Settled } from "./gather";
import type { FieldMapping } from "./readers";
import type { MemberReason } from "./types";

/** Reading a reply. It may be anything, so every look at it is guarded, and nothing of it is kept but what is returned here. */

/** How the answers of a job are read: what is refused unread, and the protocol's schema for the rest. */
export interface Reader<T> {
  schema: ZodType<T>;
  tooLarge: (result: unknown) => boolean;
}

/** Entries in one list of a reply. The schema collects every fault of every entry, so a million bad ones would use up the memory. */
const MAX_LIST = 2_000;
/** Keywords of the requirements, all together. The keywords of a whole objective are fewer. */
const MAX_KEYWORDS = 20_000;
/** Accepted values, and rejected ones, of one requirement. Each is compared with every option of a form. */
const MAX_VALUES = 20;
const MAX_VALUE_TEXT = 100;
/** Requirements in a reading, unless the rules themselves found more. */
const MAX_REQUIREMENTS = 60;
/** The protocol takes an objective of up to this many characters, and no wording of one is longer. */
const MAX_WORDING = 8_000;
/** Characters in all the texts of one list: what a list of two thousand lines can need, and split into words in no time. */
const MAX_LIST_TEXT = 64_000;

const LISTS = ["requirements", "policyConstraints", "objectHints", "entryHints", "mappings", "stepModes"];
const entries = (value: unknown): number => (Array.isArray(value) ? value.length : 0);
const textIn = (value: unknown): number => (Array.isArray(value) ? value.reduce<number>((n, x) => n + (typeof x === "string" ? x.length : 0), 0) : 0);
const fieldsOf = (value: unknown): Record<string, unknown> => (value && typeof value === "object" ? (value as Record<string, unknown>) : {});
const overlong = (result: unknown): boolean => LISTS.some((list) => entries(fieldsOf(result)[list]) > MAX_LIST);

/** Longest rationale kept. It is only shown, with a step, and nothing is read from it. */
const MAX_RATIONALE = 500;
const withShortRationale = <T extends { rationale: string }>(list: T[]): T[] => list.map((x) => ({ ...x, rationale: x.rationale.slice(0, MAX_RATIONALE) }));

export const MappingReader: Reader<FieldMapping> = {
  schema: FieldMappingSchema.transform(({ mappings, stepModes }) => ({ mappings: withShortRationale(mappings), stepModes: withShortRationale(stepModes) })),
  tooLarge: overlong,
};

/**
 * No larger than a reading of an objective can be, next to what the rules found in it. A larger one is refused as a
 * whole: cut short, it could lose a judgment flag or turn a constraint around, and nobody would see it.
 */
export function objectiveReader(base: ParsedObjective): Reader<ParsedObjective> {
  const longest = Math.max(MAX_REQUIREMENTS, base.requirements.length);
  const tooLarge = (result: unknown): boolean => {
    const p = fieldsOf(result);
    if (overlong(p) || entries(p.requirements) > longest) return true;
    const requirements = (Array.isArray(p.requirements) ? p.requirements : []).map(fieldsOf);
    const expected = requirements.map((r) => fieldsOf(r.expectation));
    const values = expected.flatMap((e) => [e.acceptedValues, e.rejectedValues]);
    const keywords = requirements.map((r) => r.keywords);
    return (
      values.some((list) => entries(list) > MAX_VALUES || (Array.isArray(list) && list.some((v) => textIn([v]) > MAX_VALUE_TEXT))) ||
      keywords.reduce<number>((n, list) => n + entries(list), 0) > MAX_KEYWORDS ||
      ["title", "population", "targetBehavior", "successDefinition"].some((key) => textIn([p[key]]) > MAX_WORDING) ||
      [requirements.map((r) => r.text), expected.map((e) => e.fieldHint), keywords.flat(), p.policyConstraints, p.objectHints, p.entryHints].some((texts) => textIn(texts) > MAX_LIST_TEXT || (Array.isArray(texts) && texts.some((t) => textIn([t]) > MAX_WORDING)))
    );
  };
  return { schema: ParsedObjectiveSchema, tooLarge };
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

const bytes = (value: unknown): number => attempt(() => new TextEncoder().encode(JSON.stringify(value ?? "")).length) ?? 0;

/**
 * As reported when both counts are there, else about four characters to a token. What a model reports about itself is cut to
 * what its request and its answer could hold: no token is shorter than a byte.
 */
function tokensOf(request: PlannerRequest, result: unknown, meta: CallMeta | undefined): number {
  const { inputTokens, outputTokens } = meta?.usage ?? {};
  if (inputTokens !== undefined && outputTokens !== undefined) return Math.min(inputTokens, bytes(request)) + Math.min(outputTokens, bytes(result));
  return Math.ceil(chars(request) / 4) + Math.ceil(chars(result) / 4);
}

function readReply<T>(raw: unknown, request: PlannerRequest, { schema, tooLarge }: Reader<T>): ReadReply<T> {
  const reply = attempt(() => (raw && typeof raw === "object" ? { ...(raw as Record<string, unknown>) } : undefined));
  const meta = attempt(() => PlannerCallMetaSchema.safeParse(reply?.meta).data);
  const tokens = tokensOf(request, reply?.result, meta);
  if (reply?.ok !== true) return { reason: ROUTE_ERRORS.find((known) => known === reply?.error) ?? "call failed", meta, tokens };
  if (attempt(() => tooLarge(reply.result))) return { reason: "answer too large", meta, tokens };
  const parsed = attempt(() => schema.safeParse(reply.result));
  return parsed?.success ? { answer: parsed.data, meta, tokens } : { reason: "answer did not match the schema", meta, tokens };
}

/** A settled call as the job uses it: a call that threw or never answered is that member's failure. The time is the one measured here. */
export function heard<T>(member: ModelMember, settled: Settled<unknown>, request: PlannerRequest, reader: Reader<T>): HeardModel<T> {
  const read: ReadReply<T> =
    settled.state === "done" ? readReply(settled.value, request, reader) : { reason: settled.state === "late" ? "no answer in time" : "call failed", tokens: tokensOf(request, undefined, undefined) };
  return { ...read, member, latencyMs: settled.elapsedMs };
}

/** Dots belong to version numbers ("gemini-2.5-pro"). Everywhere else they make a host name. */
const HOST_DOT = /(^|\D)\.|\.(\D|$)|(\d+\.){3}\d/;
/** A family name this short says nothing without its number: "o3", and not "o". */
const SHORT_FAMILY = 2;

/**
 * A name that a reply claims for its model, when it is plainly one of the model that was asked: the id itself, or a plain
 * id that begins with the same family name after its last slash ("claude-opus-latest", answered by "claude-opus-4"). No
 * list of forms is complete, and a key or a host name cannot be told from an id by its looks.
 */
function reportable(claimed: string | undefined, { model }: ModelMember): string | undefined {
  if (!claimed || claimed === model) return claimed || undefined;
  // Nobody knows its name yet, so there is none to compare with: the route hands on only what an endpoint answered under.
  if (!model) return isReportableModelId(claimed) ? claimed : undefined;
  const lastPart = (id: string) => id.toLowerCase().split("/").at(-1)!;
  const [, letters = "", digits = ""] = /^([a-z]+)(\d*)/.exec(lastPart(model)) ?? [];
  const short = letters.length <= SHORT_FAMILY;
  const family = short ? letters + digits : letters;
  const rest = lastPart(claimed).startsWith(family) ? lastPart(claimed).slice(family.length) : undefined;
  const own = family !== "" && rest !== undefined && !(short ? /^[a-z\d]/ : /^[a-z]/).test(rest);
  return own && isReportableModelId(claimed) && !HOST_DOT.test(claimed) ? claimed : undefined;
}

/** How often the vendor was asked for one call. More is no count of a planner route. */
const isAttempts = (n: number | undefined): n is number => Number.isInteger(n) && n! >= 1 && n! <= 5;

/** The member is who was asked, whatever the reply says about it. Of the reply's own account, the record keeps the tokens, the attempts and the model's name. */
export function callRecord(task: PlannerCallRecord["task"], at: number, { member, meta, latencyMs, reason }: HeardModel<unknown>): PlannerCallRecord {
  return {
    at,
    task,
    provider: member.provider,
    model: member.model,
    ...(member.model === undefined && { place: member.place }),
    modelReported: reportable(meta?.modelReported, member),
    latencyMs,
    inputTokens: meta?.usage?.inputTokens,
    outputTokens: meta?.usage?.outputTokens,
    attempts: isAttempts(meta?.attempts) ? meta?.attempts : undefined,
    fallbackReason: reason,
  };
}
