/** Small helpers for values and calls that come from tasks and callers, and can be anything. */
import type { AgentRole, CarvedBudget, Timers } from "./types";
import { ROLE_PROFILES } from "./types";

export const CARVED = ["steps", "modelCalls", "tokens"] as const satisfies readonly (keyof CarvedBudget)[];

/** A whole number of at least 0 that can be added up without losing any of it. */
export const isCount = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v) && v >= 0;

/** hasOwn, so that "constructor" is not a role. */
export const isRole = (v: unknown): v is AgentRole => typeof v === "string" && Object.hasOwn(ROLE_PROFILES, v);

/** `total` times `part / whole`, rounded down; nothing when there is no whole to take a part of. */
export const shareOf = (total: number, part: number, whole: number): number =>
  whole > 0 ? Math.min(total, Math.floor((total * part) / whole)) : 0;

/** A text for a person. Objects are not turned into text: that would run code of theirs. */
export function cut(v: unknown, max: number): string {
  if (typeof v === "string") return v.slice(0, max);
  return typeof v === "number" || typeof v === "boolean" ? String(v).slice(0, max) : "";
}

/** The message of whatever was thrown. Reading it may itself throw. */
export function messageOf(error: unknown): string {
  try {
    const message = typeof error === "object" && error !== null ? (error as { message?: unknown }).message : undefined;
    return typeof message === "string" ? message : String(error);
  } catch {
    return "an error without a message";
  }
}

/** Calls fn now and gives its result as a promise, whether it returns, throws, or returns a promise or anything else. */
export const attempt = <T>(fn: () => T | PromiseLike<T>): Promise<T> => new Promise<T>((resolve) => resolve(fn()));

/** Keeps a rejection nobody waits for from becoming an unhandled one. Whoever does wait still gets it. */
export function handled<T>(promise: Promise<T>): Promise<T> {
  promise.catch(() => {});
  return promise;
}

/** setTimeout fires at once when it is given more than this. */
const LONGEST_TIMER_MS = 2 ** 31 - 1;

/** Runs fn once after `ms`, in pieces when that is longer than a timer can be. Returns the way to call it off. */
export function after(timers: Timers, ms: number, fn: () => void): () => void {
  let off = false;
  let handle: unknown;
  const arm = (left: number) => {
    const piece = Math.min(left, LONGEST_TIMER_MS);
    handle = timers.set(() => {
      if (off) return;
      if (left > piece) return arm(left - piece);
      off = true;
      fn();
    }, piece);
  };
  arm(ms);
  return () => {
    if (off) return;
    off = true;
    timers.clear(handle);
  };
}
