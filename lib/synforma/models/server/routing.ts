import type { LLMProvider } from "../../planner/server/provider";
import type { PlannerTask } from "../jobs";
import { isModelId } from "./model-id";
import { memberText } from "../../planner/protocol";
import { canonicalProvider, defaultProvider, modelShown, providerFor, warnOnce, type ModelRef } from "./registry";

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
    // A browser names a participant by what it was told of it, so two cannot go by the same.
    else if (found.some((p) => textOf(p) === textOf(provider))) warnOnce(`PLANNER_ENSEMBLE: entry ${i + 1} cannot be told from an earlier one, because the names of both models are withheld; left out`);
    else found.push(provider);
  });
  return found;
}

/** A participant as the status names it, and so as a request does. */
const textOf = (p: LLMProvider): string => memberText({ provider: p.name, model: modelShown(p) });

/**
 * The participant a request names for a job, or null when it names none. A caller can send any text, so it is only
 * compared with the list and never makes a provider of its own.
 */
export function participantFor(task: PlannerTask, member: unknown): LLMProvider | null {
  const ref = typeof member === "string" && ENSEMBLE_JOBS.includes(task) ? parseRoute(member) : null;
  if (!ref) return null;
  const named = participants();
  const text = memberText({ provider: canonicalProvider(ref.provider), model: ref.model });
  // By the provider alone it is the one with the provider's own model.
  return named.find((p) => textOf(p) === text) ?? (ref.model ? null : (named.find((p) => p.name === canonicalProvider(ref.provider) && p.model === providerFor({ provider: ref.provider })?.model) ?? null));
}
