import type { z, ZodType } from "zod";
import { PlannerCallMetaSchema, type PlannerRequest } from "../planner/protocol";
import { ROUTE_ERRORS } from "../planner/remote";
import type { MemberReason } from "./types";

/**
 * Members are guests: what one of them does ends as its own answer or its own failure. Nothing here trusts the shape,
 * the size or the timing of what comes back.
 */

export type Heard<T> = { value: T } | { reason: MemberReason };
export type Settled<T> = Heard<T> & { latencyMs: number };

export interface Guest<T> {
  start: (signal: AbortSignal) => unknown;
  /** Reads what the guest settled with, at once: it could still change the object later. */
  read: (settled: unknown) => Heard<T>;
}

/** Node and browsers fire a longer timer immediately. */
const LONGEST_TIMER_MS = 2 ** 31 - 1;

/**
 * Asks all guests at the same time and resolves when each has settled, or at the deadline with whatever is there. The
 * timer only wakes the job up; by the clock given, a reply that settles after the deadline is late as well.
 */
export function gather<T>(guests: Guest<T>[], since: number, deadlineMs: number, now: () => number): Promise<Settled<T>[]> {
  if (!guests.length) return Promise.resolve([]);
  return new Promise((done) => {
    const heard: (Settled<T> | undefined)[] = guests.map(() => undefined);
    const controllers = guests.map(() => new AbortController());
    let closed = false;
    const close = () => {
      if (closed) return;
      closed = true;
      clearTimeout(timer);
      const late = guests.map((_, i) => i).filter((i) => !heard[i]);
      done(heard.map((h) => h ?? { reason: "no answer in time", latencyMs: deadlineMs }));
      for (const i of late) controllers[i].abort();
    };
    const settle = (i: number, read: () => Heard<T>) => {
      if (closed) return;
      const latencyMs = Math.max(0, now() - since);
      if (latencyMs > deadlineMs) return close();
      heard[i] = { ...attempt(read, { reason: "call failed" }), latencyMs };
      if (heard.every(Boolean)) close();
    };
    const timer = setTimeout(close, Math.min(deadlineMs, LONGEST_TIMER_MS));
    guests.forEach((guest, i) => {
      // Through a promise of our own: a call that throws, or returns something that only looks like a promise, is covered.
      new Promise<unknown>((resolve) => resolve(guest.start(controllers[i].signal))).then(
        (value) => settle(i, () => guest.read(value)),
        () => settle(i, () => ({ reason: "call failed" })),
      );
    });
  });
}

function attempt<T>(read: () => T, otherwise: T): T {
  try {
    return read();
  } catch {
    return otherwise;
  }
}

export type CallMeta = z.infer<typeof PlannerCallMetaSchema>;

/** One model call as it is counted and recorded, whether its answer could be used or not. */
export interface ModelReply<T> {
  answer: Heard<T>;
  meta?: CallMeta;
  tokens: number;
}

/** About four characters to a token. A value that cannot be written as JSON counts as empty. */
function estimateTokens(value: unknown): number {
  return Math.ceil(attempt(() => JSON.stringify(value ?? "") ?? "", "").length / 4);
}

export function tokensOf(request: PlannerRequest, result: unknown, meta?: CallMeta): number {
  const { inputTokens, outputTokens } = meta?.usage ?? {};
  if (inputTokens !== undefined && outputTokens !== undefined) return inputTokens + outputTokens;
  return estimateTokens(request) + estimateTokens(result);
}

/** Reads a model's reply. The error text is copied only when it is one of the route's own, so no foreign text gets into a record. */
export function readReply<T>(request: PlannerRequest, schema: ZodType<T>, fits: (value: T) => boolean): (reply: unknown) => Heard<ModelReply<T>> {
  return (reply) => {
    const get = (key: "ok" | "result" | "error" | "meta") => attempt(() => (reply as Record<string, unknown>)[key], undefined);
    const ok = get("ok");
    const result = ok === true ? get("result") : undefined;
    const meta = attempt(() => PlannerCallMetaSchema.safeParse(get("meta")).data, undefined);
    const tokens = tokensOf(request, result, meta);
    if (ok !== true) {
      const error = get("error");
      return { value: { answer: { reason: ROUTE_ERRORS.find((known) => known === error) ?? "call failed" }, meta, tokens } };
    }
    const parsed = attempt(() => schema.safeParse(result).data, undefined);
    const usable = parsed !== undefined && fits(parsed);
    return { value: { answer: usable ? { value: parsed } : { reason: "answer did not match the schema" }, meta, tokens } };
  };
}
