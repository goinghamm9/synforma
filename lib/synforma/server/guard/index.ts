import { DailyBudget, limitFromEnv } from "./budget";

export { tokensSpent } from "./budget";
export { refuseForeignOrigin } from "./origin";
export { RequestLimiter } from "./rate-limit";
export type { Refusal } from "./types";

/**
 * Protection of the routes that call a paid model: POST /api/planner, POST /api/decide and
 * GET /api/decide/status?probe=1. Server only. docs/OPERATIONS.md, "Protecting the model routes", says what each
 * layer does and does not do.
 */

/** The defaults in the documentation and .env.example must match these. */
export const plannerBudget = new DailyBudget("planner", () => ({
  tokens: limitFromEnv("PLANNER_DAILY_TOKEN_LIMIT", 1_500_000),
  calls: limitFromEnv("PLANNER_DAILY_CALL_LIMIT", 600),
}));

export const decisionBudget = new DailyBudget("decision", () => ({ calls: limitFromEnv("DECIDE_DAILY_CALL_LIMIT", 6_000) }));
