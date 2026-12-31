import type { LLMProvider } from "../../planner/server/provider";
import type { PlannerTask } from "../jobs";
import { isModelId } from "./model-id";
import { defaultProvider, providerFor, warnOnce, type ModelRef } from "./registry";

/**
 * Which model does a job. Server only.
 *
 * One variable per job: empty (the default provider), `rules` (no model), `provider`, or `provider/model`, split at the
 * first slash because open-weight model ids contain slashes. A route comes before PLANNER_PROVIDER. A route that is
 * wrong, or names something that is not configured, leaves its job to the rules: the data of a job is never sent to a
 * provider nobody chose for it.
 */

export const ROUTE_VARIABLES: Record<PlannerTask, string> = {
  parseObjective: "PLANNER_ROUTE_PARSE_OBJECTIVE",
  mapFields: "PLANNER_ROUTE_MAP_FIELDS",
  diagnose: "PLANNER_ROUTE_DIAGNOSE",
  composeAssistance: "PLANNER_ROUTE_COMPOSE_ASSISTANCE",
};

/** Null when the value is not `provider` or `provider/model`. A comma is refused: lists of models do not exist yet. */
function parseRoute(value: string): ModelRef | null {
  if (value.includes(",")) return null;
  const slash = value.indexOf("/");
  if (slash === -1) return { provider: value };
  const provider = value.slice(0, slash).trim();
  const model = value.slice(slash + 1).trim();
  return provider && isModelId(model) ? { provider, model } : null;
}

export function providerForTask(task: PlannerTask): LLMProvider | null {
  const variable = ROUTE_VARIABLES[task];
  const value = (process.env[variable] ?? "").trim();
  if (!value) return defaultProvider();
  if (value.toLowerCase() === "rules") return null;
  const ref = parseRoute(value);
  const provider = ref && providerFor(ref);
  if (!provider) warnOnce(`${variable} ${ref ? "names a provider that is not configured, or an endpoint's own host or key as its model" : "is not a valid route"}; the rules do this job`);
  return provider;
}
