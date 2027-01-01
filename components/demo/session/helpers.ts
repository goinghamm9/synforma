import { useSynforma } from "@/lib/synforma/store";
import { bumpVersion } from "@/lib/synforma/engine/demonstration";
import { mappingCall } from "@/lib/synforma/engine/model-activity";
import { plannerKindOf, plannerLabel, plannerWord } from "@/lib/synforma/planner";
import type { PlannerStatus } from "@/lib/synforma/planner/protocol";
import type { PageModel, PlannerKind, Program, WorkGraph, Workflow } from "@/lib/synforma/types";
import type { ConnectionInfo, LogLevel, LogLine, PhaseId } from "../types";
import type { DiscoveryState } from "../phases/discover-panel";
import type { ActState } from "../phases/act-panel";
import type { SynthState } from "../phases/guide-panel";

/** Pure helpers and initial states shared by the Mission Control session hooks. */

export const EMPTY_COUNTERS = { screens: 0, actions: 0, fields: 0, objects: 0, states: 0 };

export const INITIAL_DISCOVERY: DiscoveryState = { status: "idle", log: [], counters: EMPTY_COUNTERS, stats: null, error: null, startedAt: null, planned: null };
export const INITIAL_ACT: ActState = { status: "idle", runId: null, log: [], result: null, currentStepId: null, stepStatus: {}, startedAt: null, endedAt: null, error: null, regroundings: 0, uiVariant: null, changes: [], trustStop: null, judgmentStop: false };
export const INITIAL_SYNTH: SynthState = { status: "idle", currentPersonaId: null, completed: 0, error: null };

export const MAX_LOG = 400;

let logSeq = 0;

/** A log line with a session-unique id (discovery and act logs share one sequence). */
export function mkLine(level: LogLevel, message: string): LogLine {
  return { id: ++logSeq, t: Date.now(), level, message };
}

/** Append a line, keeping the log bounded to MAX_LOG entries. */
export function appendLog(log: LogLine[], line: LogLine): LogLine[] {
  return log.length >= MAX_LOG ? [...log.slice(log.length - MAX_LOG + 1), line] : [...log, line];
}

export function errorMessage(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

export function summarizePage(page: PageModel): ConnectionInfo {
  return {
    url: page.url,
    title: page.title,
    heading: page.heading,
    headings: page.headings,
    landmarks: page.landmarks,
    actions: page.actions.length,
    fields: page.fields.length,
    elements: page.elements.length,
    tables: page.tables.length,
    sampleActions: Array.from(new Set(page.actions.map((a) => a.name))).slice(0, 10),
  };
}

/**
 * What planned the program, or before there is a plan, what would. A plan is labelled from its own call record: the
 * server's models can have changed since, and "open" covers every named endpoint.
 */
export function plannerLabelFor(kind: PlannerKind | null, status: PlannerStatus | null, program: Program | null): string {
  if (!kind) return "Resolving planner…";
  const call = program?.workflow ? mappingCall(program) : undefined;
  const answered = call !== undefined && call.fallbackReason === undefined;
  // How many readers a plan had is in its report and not in the status, which can have changed since.
  if (kind === "ensemble") return plannerLabel(kind, program?.workflow ? null : status);
  if (kind !== "heuristic") {
    if (answered && plannerKindOf(call.provider) === kind) return plannerLabel(kind, { configured: true, provider: call.provider, model: call.model });
    if (program?.workflow && kind === "open") return plannerLabel(kind);
    return plannerLabel(kind, (program && status?.jobs?.mapFields) || status);
  }
  if (call) return answered ? "Heuristic planner — the model's answer changed nothing" : "Heuristic planner — the model gave no answer to use";
  if (status?.configured && status.jobs?.mapFields?.configured === false) return "Heuristic planner — no model maps the fields";
  return status?.configured ? "Heuristic planner — by preference" : "Heuristic planner — no API key configured";
}

export function maxPhaseIndex(program: Program | null, connected: boolean): number {
  if (!program) return connected ? 1 : 0;
  if (program.status === "discovering" || program.status === "draft" || program.status === "paused") return 2;
  if (program.status === "understood") return 3;
  return 7;
}

export function defaultPhaseFor(program: Program): PhaseId {
  if (program.status === "active") return "act";
  if (program.status === "understood") return "understand";
  if (program.status === "discovering") return "discover";
  return "objective";
}

export function patchProgram(id: string, patch: Partial<Program>) {
  const s = useSynforma.getState();
  const current = s.programs[id];
  if (!current) return;
  s.upsertProgram({ ...current, ...patch });
}

/**
 * Workflow versioning: "1.0" with a changelog entry at first planning; bumped on every re-plan
 * (the previous changelog is carried over). Machine-discovered process knowledge starts as "discovered".
 */
export function versionWorkflow(workflow: Workflow, previous: Workflow | undefined, planner: PlannerKind, replanned: boolean): Workflow {
  const version = previous?.version ? bumpVersion(previous.version) : "1.0";
  const reason = previous ? (replanned ? `Re-planned from the existing discovery by the ${plannerWord(planner)} planner` : `Re-discovered and re-planned by the ${plannerWord(planner)} planner`) : `Inferred from discovery by the ${plannerWord(planner)} planner`;
  return {
    ...workflow,
    version,
    origin: "discovery",
    changelog: [...(previous?.changelog ?? []), { version, at: Date.now(), reason, source: previous ? "re-plan" : "discovery" }],
    governance: { status: "discovered" },
  };
}

/** Remove planner-produced nodes so a re-plan starts from the discovered structure only. */
export function stripPlan(graph: WorkGraph): WorkGraph {
  const drop = new Set(graph.nodes.filter((n) => n.type === "workflow" || n.type === "step" || n.type === "requirement").map((n) => n.id));
  return { ...graph, nodes: graph.nodes.filter((n) => !drop.has(n.id)), edges: graph.edges.filter((e) => !drop.has(e.from) && !drop.has(e.to)) };
}
