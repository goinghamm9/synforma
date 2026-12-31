/**
 * How long a planner call may take, shared by the route, the browser client and the reliability script.
 *
 *   PLANNER_TIMEOUT_MS  <  the route's reply  <  REMOTE_DEADLINE_MS  <  HOST_LIMIT_MS
 *
 * The route answers 504 by itself, the browser gives up a little later, and the host never has to cut a request.
 * docs/OPERATIONS.md, "Time limits of a planner call", has the measurement behind HOST_LIMIT_MS.
 */

/** Netlify cuts a request at 30 s: measured on 2026-12-31, 28 s was answered and 35 s was cut after 30.2 s. */
export const HOST_LIMIT_MS = 30_000;

/** The route's deadline for all attempts of one request together: the default, and the range PLANNER_TIMEOUT_MS is clamped to. */
export const ROUTE_DEADLINE_MS = { default: 20_000, min: 5_000, max: 25_000 } as const;

/** Longest wait of the browser for one planner call. The 3 s above the route's largest deadline are for the budget update (1.5 s at most) and the network. */
export const REMOTE_DEADLINE_MS = ROUTE_DEADLINE_MS.max + 3_000;

/** The route's deadline from the value of PLANNER_TIMEOUT_MS: a whole number of milliseconds, clamped. Anything else means the default. */
export function routeDeadlineMs(value: string | undefined): number {
  const text = (value ?? "").trim();
  if (!/^\d+$/.test(text)) return ROUTE_DEADLINE_MS.default;
  return Math.min(ROUTE_DEADLINE_MS.max, Math.max(ROUTE_DEADLINE_MS.min, Number(text)));
}
