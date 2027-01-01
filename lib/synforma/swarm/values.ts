/** Checks on numbers and texts that come from outside. None of these throws, except resolveLimits, which is meant to. */
import { DEFAULT_SWARM_LIMITS, ROLE_PROFILES, type AgentBudget, type AgentRole, type SwarmLimits, type SwarmOptions } from "./types";

/** A whole number of at least 0 that can be counted exactly: above 2^53 a budget could no longer go down by one. */
export const isWhole = (v: unknown): v is number => Number.isSafeInteger(v) && (v as number) >= 0;

/** Own names only, so that "constructor" is not a role. */
export const isRole = (v: unknown): v is AgentRole => typeof v === "string" && Object.hasOwn(ROLE_PROFILES, v);

/** floor(amount * part / whole), exactly: 100 * (29 / 100) is 28.99… in floating point. 0 when whole is 0. */
export const share = (amount: number, part: number, whole: number): number =>
  whole === 0 ? 0 : Number((BigInt(amount) * BigInt(part)) / BigInt(whole));

/** One property of a value a task passed in. A missing object and a getter that throws both read as "not given". */
export function read(from: unknown, name: string): unknown {
  try {
    return (from as Record<string, unknown> | null | undefined)?.[name];
  } catch {
    return undefined;
  }
}

/** A text cut to a length; anything that is not a string becomes the fallback. */
export const cut = (v: unknown, length: number, fallback = ""): string => (typeof v === "string" ? v : fallback).slice(0, length);

/** The message of whatever a task threw, which need not be an Error. */
export function messageOf(thrown: unknown): string {
  if (typeof thrown === "string") return thrown;
  const message = read(thrown, "message");
  if (typeof message === "string") return message;
  return typeof thrown === "number" || typeof thrown === "boolean" ? String(thrown) : "no message";
}

/** The defaults with single values replaced. A value that cannot be a limit throws a RangeError. */
export function resolveLimits(given: SwarmOptions<unknown>["limits"] = {}): SwarmLimits {
  const pick = (name: string, value: number | undefined, fallback: number, least: number): number => {
    if (value === undefined) return fallback;
    if (!isWhole(value) || value < least) throw new RangeError(`swarm limit ${name} must be a whole number of at least ${least}`);
    return value;
  };
  const d = DEFAULT_SWARM_LIMITS;
  const b = given.budget ?? {};
  return {
    concurrency: pick("concurrency", given.concurrency, d.concurrency, 1),
    maxAgents: pick("maxAgents", given.maxAgents, d.maxAgents, 1),
    maxDepth: pick("maxDepth", given.maxDepth, d.maxDepth, 0),
    budget: {
      steps: pick("budget.steps", b.steps, d.budget.steps, 0),
      modelCalls: pick("budget.modelCalls", b.modelCalls, d.budget.modelCalls, 0),
      tokens: pick("budget.tokens", b.tokens, d.budget.tokens, 0),
      wallClockMs: pick("budget.wallClockMs", b.wallClockMs, d.budget.wallClockMs, 1),
    },
    graceMs: pick("graceMs", given.graceMs, d.graceMs, 0),
  };
}

/** The limits' budget lowered by what run() was given. A value that is not a budget throws a RangeError. */
export function lowerBudget(budget: AgentBudget, given: unknown): AgentBudget {
  const lower = (name: keyof AgentBudget): number => {
    const value = read(given, name);
    if (value === undefined) return budget[name];
    if (!isWhole(value)) throw new RangeError(`the root's ${name} must be a whole number of at least 0`);
    return Math.min(budget[name], value);
  };
  return { steps: lower("steps"), modelCalls: lower("modelCalls"), tokens: lower("tokens"), wallClockMs: lower("wallClockMs") };
}

/** What a child gets out of what its parent has left, or null when that does not cover what was asked for. */
export function carve(left: AgentBudget, asked: unknown): AgentBudget | null {
  const steps = read(asked, "steps");
  if (!isWhole(steps) || steps > left.steps) return null;
  const amount = (name: "modelCalls" | "tokens"): number | null => {
    const value = read(asked, name);
    if (value === undefined) return share(left[name], steps, left.steps);
    return isWhole(value) && value <= left[name] ? value : null;
  };
  const modelCalls = amount("modelCalls");
  const tokens = amount("tokens");
  const time = read(asked, "wallClockMs");
  if (modelCalls === null || tokens === null || (time !== undefined && !isWhole(time))) return null;
  // Time is not taken out of the parent's, so asking for more than the parent has is cut, not refused.
  return { steps, modelCalls, tokens, wallClockMs: time === undefined ? left.wallClockMs : Math.min(time, left.wallClockMs) };
}
