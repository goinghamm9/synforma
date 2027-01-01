import { mappingCall } from "../engine/model-activity";
import type { PlannerCallRecord, PlannerKind, Program, SynformaSettings } from "../types";
import type { Decider } from "../decisions/types";
import { EnsemblePlanner, type Ruling } from "../ensemble";
import { DEFAULT_ENSEMBLE_BUDGET, modelMembers, type ModelMember } from "../ensemble/budget";
import { createMemberCall } from "./member-call";
import { RemotePlanner } from "./remote";
import { HeuristicPlanner } from "./heuristic";
import { PlannerStatusSchema, plannerKindOf, type PlannerStatus } from "./protocol";
import type { Planner } from "./types";

export type { Planner } from "./types";
export { HeuristicPlanner } from "./heuristic";
export { createMemberCall } from "./member-call";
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
export function configuredLlmKind(status: PlannerStatus | null | undefined): Exclude<PlannerKind, "heuristic" | "ensemble"> | null {
  const kind = status?.configured ? plannerKindOf(status.provider) : "heuristic";
  return kind === "heuristic" || kind === "ensemble" ? null : kind;
}

/** The rules, the rules reading names only, and the rules reading options only: they read whether or not a model does. */
const RULE_READERS = 3;

/**
 * The models an ensemble would ask for at least one of its two jobs. None when the server names no participant, and none
 * when it leaves both jobs to the rules, because that holds for the participants too.
 */
function askedReaders(status: PlannerStatus | null | undefined): ModelMember[] {
  const open = (["parseObjective", "mapFields"] as const).some((job) => status?.jobs?.[job]?.configured !== false);
  return open ? modelMembers(status?.ensemble ?? []).slice(0, DEFAULT_ENSEMBLE_BUDGET.maxMembers) : [];
}

export function resolvePlannerKind(pref: SynformaSettings["plannerPreference"], status: PlannerStatus): PlannerKind {
  if (pref === "heuristic" || pref === "ensemble") return pref;
  if (pref === "auto" && askedReaders(status).length) return "ensemble";
  return configuredLlmKind(status) ?? "heuristic";
}

/** What says how a program was planned. */
export type PlannedProgram = Pick<Program, "planner" | "plannerCalls" | "workflow" | "discovery">;

/**
 * The kind to work on with a program that exists. "Heuristic only" in the settings holds for it too, whatever planned it.
 * Otherwise its `planner` says what mapped its fields. When the server leaves that
 * job, and perhaps only that one, to the rules, or a model's answer changed nothing, "heuristic" says nothing
 * about the other jobs: the settings decide again. A program planned by the ensemble stays with it while the server names
 * participants or the settings ask for several readers; otherwise the settings decide. Where the settings ask for several
 * readers, or would give them, a plan of theirs that came out as the rules' own says "heuristic" as well, and so does one
 * for which a reader failed: neither is a reason to ask only the rules from then on.
 */
export function programPlannerKind(program: PlannedProgram, pref: SynformaSettings["plannerPreference"], status: PlannerStatus | null = cachedStatus): PlannerKind {
  if (pref === "heuristic") return "heuristic";
  if (pref === "ensemble" && program.planner === "heuristic") return "ensemble";
  if (program.planner !== "heuristic" && program.planner !== "ensemble") return program.planner;
  if (!status) return program.planner;
  const now = resolvePlannerKind(pref, status);
  if (program.planner === "ensemble") return askedReaders(status).length ? "ensemble" : now;
  const call = mappingCall(program);
  return status.jobs?.mapFields?.configured === false || (call && (call.fallbackReason === undefined || now === "ensemble")) ? now : "heuristic";
}

export interface EnsembleExtras {
  /** The decision model, as one more reader. */
  decider?: Decider | null;
  /** What a person decided about earlier disputes of this program. */
  rulings?: Ruling[];
}

export function createPlanner(kind: "ensemble", status?: PlannerStatus | null, extras?: EnsembleExtras): EnsemblePlanner;
export function createPlanner(kind: PlannerKind, status?: PlannerStatus | null, extras?: EnsembleExtras): Planner;
export function createPlanner(kind: PlannerKind, status: PlannerStatus | null = cachedStatus, { decider, rulings }: EnsembleExtras = {}): Planner {
  if (kind === "heuristic") return new HeuristicPlanner();
  if (kind !== "ensemble") return new RemotePlanner(kind, undefined, undefined, status?.jobs);
  // The two jobs the ensemble does not do are done by what would do them without it.
  const delegate = createPlanner(configuredLlmKind(status) ?? "heuristic", status);
  return new EnsemblePlanner({ models: status?.ensemble ?? [], jobs: status?.jobs, call: createMemberCall(), decider, rulings, delegate });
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

/** How many would read for a plan now: the rules in three ways, the models that are asked, and the decision model where there is one. */
export const readersNow = (status: PlannerStatus | null | undefined, hasDecider = false): number => RULE_READERS + askedReaders(status).length + (hasDecider ? 1 : 0);

/** Honest planner label ("Claude planner · claude-opus-5-6", "Open model planner · local · qwen3", "Ensemble planner · 3 readers", "Heuristic planner"). The model is shown only when the status matches the kind. Of an ensemble, `readers` is how many a plan had; without it the status says how many there would be, the decision model not counted, and without either no number is given. */
export function plannerLabel(kind: PlannerKind | null | undefined, status?: PlannerStatus | null, readers = status ? readersNow(status) : undefined): string {
  if (!kind || kind === "heuristic") return "Heuristic planner";
  if (kind === "ensemble") return readers === undefined ? "Ensemble planner" : `Ensemble planner · ${readers} readers`;
  if (!status || plannerKindOf(status.provider) !== kind) return `${plannerVendor(kind)} planner`;
  return [`${plannerVendor(kind)} planner`, ...(kind === "open" ? [status.provider] : []), ...(status.model ? [status.model] : [])].join(" · ");
}
