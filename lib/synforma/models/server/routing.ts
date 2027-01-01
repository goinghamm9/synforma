import type { LLMProvider } from "../../planner/server/provider";
import type { PlannerTask } from "../jobs";
import { isModelId } from "./model-id";
import { defaultProvider, providerFor, warnOnce, type ModelRef } from "./registry";

/**
 * Which model does a job, and which ones read side by side in the planning ensemble. Server only.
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

/** Null when the value is not `provider` or `provider/model`. A comma is refused: this is one model and never a list. */
function parseRoute(value: string): ModelRef | null {
  if (value.includes(",")) return null;
  const slash = value.indexOf("/");
  if (slash === -1) return { provider: value };
  const provider = value.slice(0, slash).trim();
  const model = value.slice(slash + 1).trim();
  return provider && isModelId(model) ? { provider, model } : null;
}

const NOT_CONFIGURED = "names a provider that is not configured, or a key or a host in place of a model";

export function providerForTask(task: PlannerTask): LLMProvider | null {
  const variable = ROUTE_VARIABLES[task];
  const value = (process.env[variable] ?? "").trim();
  if (!value) return defaultProvider();
  if (value.toLowerCase() === "rules") return null;
  const ref = parseRoute(value);
  const provider = ref && providerFor(ref);
  if (!provider) warnOnce(`${variable} ${ref ? NOT_CONFIGURED : "is not a valid route"}; the rules do this job`);
  return provider;
}

// ─────────────────────────── The planning ensemble ───────────────────────────

/** The jobs that several readers do side by side. What the two others send (signals, steps) goes to no participant. */
const ENSEMBLE_JOBS: readonly PlannerTask[] = ["parseObjective", "mapFields"];

/**
 * The models PLANNER_ENSEMBLE lists, each once, in its order. Empty when it is unset or `off`, or names nothing usable.
 * An entry that is wrong is left out and the others stay: no other model takes its place.
 */
export function participants(): LLMProvider[] {
  const value = (process.env.PLANNER_ENSEMBLE ?? "").trim();
  if (value.toLowerCase() === "off") return [];
  const found: LLMProvider[] = [];
  value.split(",").forEach((entry, i) => {
    if (!entry.trim()) return;
    const ref = parseRoute(entry);
    const provider = ref && providerFor(ref);
    if (!provider) warnOnce(`PLANNER_ENSEMBLE: entry ${i + 1} ${ref ? NOT_CONFIGURED : "is not a valid model"}; left out`);
    else if (found.some((p) => p.name === provider.name && p.model === provider.model)) return;
    else found.push(provider);
  });
  return found;
}

/** Provider and place, as `memberText` writes them. */
const MEMBER_FORM = /^([a-z][a-z0-9-]{0,23})#([1-9]\d?)$/;

/**
 * The participant a request names for a job, or null when it names none. A caller can send any text, so it is only
 * compared with the list and never makes a provider of its own. The place alone would say which it is; the provider has to
 * agree, so that a page that still has an older list sends nothing to a provider it did not name.
 */
export function participantFor(task: PlannerTask, member: unknown): LLMProvider | null {
  const [, provider, place] = (typeof member === "string" && ENSEMBLE_JOBS.includes(task) && MEMBER_FORM.exec(member)) || [];
  const named = provider ? participants()[Number(place) - 1] : undefined;
  return named?.name === provider ? (named ?? null) : null;
}
