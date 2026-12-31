import { REMOTE_DEADLINE_MS } from "../planner/deadlines";
import type { EnsembleBudget } from "./types";

export const DEFAULT_ENSEMBLE_BUDGET: EnsembleBudget = {
  maxMembers: 5,
  maxRounds: 1,
  maxDepth: 1,
  maxCalls: 10,
  maxTokens: 60_000,
  maxWallClockMs: 2 * REMOTE_DEADLINE_MS + 4_000,
};

/** One round, no member that asks members of its own: this stage can do nothing else, so it does not accept anything else. */
const FIXED = { maxRounds: 1, maxDepth: 1 } as const;

export function resolveBudget(over: Partial<EnsembleBudget> = {}): EnsembleBudget {
  const budget = { ...DEFAULT_ENSEMBLE_BUDGET };
  for (const key of Object.keys(budget) as (keyof EnsembleBudget)[]) {
    const value = over[key];
    if (value === undefined) continue;
    if (!Number.isInteger(value) || value < 0) throw new RangeError(`Ensemble budget: ${key} must be a whole number that is not negative`);
    if (key in FIXED && value !== 1) throw new RangeError(`Ensemble budget: ${key} can only be 1`);
    budget[key] = value;
  }
  return budget;
}

/** A misread deadline would make a timer fire at once, and every model would look slow. */
export function resolveDeadline(ms: number = REMOTE_DEADLINE_MS): number {
  if (typeof ms !== "number" || Number.isNaN(ms) || ms < 0) throw new RangeError("Ensemble: callDeadlineMs must be a number that is not negative");
  return ms;
}
