import { PLANNER_JOBS, type PlannerTask } from "../../models/jobs";
import { defaultProvider, registeredModels } from "../../models/server/registry";
import { providerForTask } from "../../models/server/routing";
import type { ModelStatus, PlannerStatus } from "../protocol";
import type { LLMProvider } from "./provider";

export type { LLMProvider, GenerateJSONInput, GenerateJSONResult, TokenUsage } from "./provider";
export { credibleUsage, MAX_OUTPUT_COUNT, ProviderError, redact } from "./provider";

/**
 * The planner's view of the models. Server only. lib/synforma/models/server/registry.ts holds the providers and says
 * how to add one; routing.ts next to it gives each job its model.
 */

/** The provider for a job, or the default provider when no job is named. Null: the rules do the work. */
export function getProvider(task?: PlannerTask): LLMProvider | null {
  return task ? providerForTask(task) : defaultProvider();
}

function modelStatus(p: LLMProvider | null): ModelStatus {
  return p ? { configured: true, provider: p.name, model: p.model } : { configured: false, provider: "heuristic" };
}

/** The default provider. Never includes a key. */
export function describeProvider(): ModelStatus {
  return modelStatus(defaultProvider());
}

/**
 * What the status endpoint may reveal: which model does each job, and which models there are. Every entry holds
 * `configured`, `provider` and `model` only: no key, no address, no variable name, and no reason why a job has no model.
 */
export function describePlanner(): PlannerStatus {
  const jobs = Object.fromEntries(PLANNER_JOBS.map(({ id }) => [id, modelStatus(providerForTask(id))])) as Record<PlannerTask, ModelStatus>;
  const routed = Object.values(jobs).filter((job) => job.configured);
  const own = describeProvider();
  const models = [...registeredModels().map((m): ModelStatus => ({ configured: true, ...m })), ...routed];
  return {
    ...(routed.length === 0 ? modelStatus(null) : own.configured ? own : routed[0]),
    jobs,
    models: models.filter((m, i) => models.findIndex((other) => other.provider === m.provider && other.model === m.model) === i),
  };
}
