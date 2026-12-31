import { mappingCall } from "../engine/model-activity";
import type { PlannerCallRecord, PlannerKind, Program, SynformaSettings } from "../types";
import { RemotePlanner } from "./remote";
import { HeuristicPlanner } from "./heuristic";
import { PlannerStatusSchema, plannerKindOf, type PlannerStatus } from "./protocol";
import type { Planner } from "./types";

export type { Planner } from "./types";
export { HeuristicPlanner } from "./heuristic";
export { RemotePlanner } from "./remote";
export { plannerKindOf } from "./protocol";

let cachedStatus: PlannerStatus | null = null;

/** Ask the server whether a live LLM planner is configured. Never exposes the key. */
export async function fetchPlannerStatus(): Promise<PlannerStatus> {
  if (cachedStatus) return cachedStatus;
  try {
    const res = await fetch(`${process.env.NEXT_PUBLIC_BASE_PATH ?? ""}/api/planner/status`, { cache: "no-store" });
    if (!res.ok) throw new Error(String(res.status));
    cachedStatus = PlannerStatusSchema.parse(await res.json());
  } catch {
    cachedStatus = { configured: false, provider: "none" };
  }
  return cachedStatus;
}

/** The language-model kind the server reports, or null when none is configured. */
export function configuredLlmKind(status: PlannerStatus | null | undefined): Exclude<PlannerKind, "heuristic"> | null {
  const kind = status?.configured ? plannerKindOf(status.provider) : "heuristic";
  return kind === "heuristic" ? null : kind;
}

export function resolvePlannerKind(pref: SynformaSettings["plannerPreference"], status: PlannerStatus): PlannerKind {
  if (pref === "heuristic") return "heuristic";
  return configuredLlmKind(status) ?? "heuristic";
}

/** What says how a program was planned. */
export type PlannedProgram = Pick<Program, "planner" | "plannerCalls" | "workflow" | "discovery">;

/**
 * The kind to work on with a program that exists. "Heuristic only" in the settings holds for it too, whatever planned it.
 * Otherwise its `planner` says what mapped its fields. When the server leaves that
 * job, and perhaps only that one, to the rules, or a model's answer changed nothing, "heuristic" says nothing
 * about the other jobs: the settings decide again.
 */
export function programPlannerKind(program: PlannedProgram, pref: SynformaSettings["plannerPreference"], status: PlannerStatus | null = cachedStatus): PlannerKind {
  if (pref === "heuristic") return "heuristic";
  if (program.planner !== "heuristic" || !status) return program.planner;
  const call = mappingCall(program);
  return status.jobs?.mapFields?.configured === false || (call && call.fallbackReason === undefined) ? resolvePlannerKind(pref, status) : "heuristic";
}

export function createPlanner(kind: PlannerKind, status: PlannerStatus | null = cachedStatus): Planner {
  return kind === "heuristic" ? new HeuristicPlanner() : new RemotePlanner(kind, undefined, undefined, status?.jobs);
}

const VENDOR = { claude: "Claude", openai: "OpenAI", gemini: "Gemini", grok: "Grok", open: "Open model", ensemble: "Ensemble", heuristic: "Heuristic" } as const;

/** Vendor name for prose ("Claude", "OpenAI", "Gemini", "Grok", "Open model", "Ensemble", "Heuristic"). */
export function plannerVendor(kind: PlannerKind | null | undefined): (typeof VENDOR)[PlannerKind] {
  return VENDOR[kind ?? "heuristic"] ?? "Heuristic";
}

/** The kind as a word in a sentence ("claude planner", "open model planner"). */
export function plannerWord(kind: PlannerKind): string {
  return kind === "open" ? "open model" : kind;
}

/** One readable line about a server planner call, for the event timeline. */
export function plannerCallSummary(c: PlannerCallRecord): string {
  const who = c.modelReported ?? c.model ?? c.provider;
  return c.fallbackReason ? `Planner ${c.task}: heuristic result used (${c.fallbackReason})` : `Planner ${c.task}: ${who} answered in ${Math.round(c.latencyMs)} ms`;
}

/** Honest planner label ("Claude planner · claude-opus-5-6", "Open model planner · local · qwen3", "Heuristic planner"). The model is shown only when the status matches the kind. */
export function plannerLabel(kind: PlannerKind | null | undefined, status?: PlannerStatus | null): string {
  if (!kind || kind === "heuristic") return "Heuristic planner";
  if (!status || plannerKindOf(status.provider) !== kind) return `${plannerVendor(kind)} planner`;
  return [`${plannerVendor(kind)} planner`, ...(kind === "open" ? [status.provider] : []), ...(status.model ? [status.model] : [])].join(" · ");
}
