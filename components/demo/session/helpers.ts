import { useSynforma } from "@/lib/synforma/store";
import { bumpVersion } from "@/lib/synforma/engine/demonstration";
import { reportOf } from "@/lib/synforma/engine/disputes";
import { mappingCalls } from "@/lib/synforma/engine/model-activity";
import { plannerKindOf, plannerLabel, plannerWord, readersNow } from "@/lib/synforma/planner";
import type { PlannerStatus } from "@/lib/synforma/planner/protocol";
import type { PageModel, PlannerKind, Program, WorkGraph, Workflow } from "@/lib/synforma/types";
import type { ConnectionInfo, LogLevel, LogLine, PhaseId } from "../types";
import { plannedBy } from "../readers/words";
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

/** A demonstrated workflow has taken the place of the one that several readers planned. */
export const isDemonstrated = (program: Program): boolean => program.workflow?.origin === "demonstration" && (program.planner === "ensemble" || Boolean(program.ensemble));

/**
 * What planned the program, or before there is a plan, what would. A plan is labelled from its own call record: the
 * server's models can have changed since, and "open" covers every named endpoint.
 */
export function plannerLabelFor(kind: PlannerKind | null, status: PlannerStatus | null, program: Program | null, hasDecider = false): string {
  if (!kind) return "Resolving planner…";
  if (program && isDemonstrated(program)) return "Demonstrated by a person";
  const report = program?.workflow ? reportOf(program) : undefined;
  // Who planned is in the plan's report and not in the status, which can have changed since.
  if (kind === "ensemble") return plannerLabel(kind, null, program?.workflow ? report && plannedBy(report).length : status ? readersNow(status, hasDecider) : undefined);
  const calls = program?.workflow ? mappingCalls(program) : [];
  if (kind !== "heuristic") {
    const call = calls.findLast((c) => c.fallbackReason === undefined && plannerKindOf(c.provider) === kind);
    if (call) return plannerLabel(kind, { configured: true, provider: call.provider, model: call.model ?? call.modelReported });
    if (program?.workflow && kind === "open") return plannerLabel(kind);
    return plannerLabel(kind, (program && status?.jobs?.mapFields) || status);
  }
  if (report) return "Heuristic planner — the other readers changed nothing";
  if (calls.length) return calls.some((c) => c.fallbackReason === undefined) ? "Heuristic planner — the model's answer changed nothing" : "Heuristic planner — the model gave no answer to use";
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
 * Why a program is planned another time. After a ruling, or one that was taken back: `said` from what the readers had
 * already said, `asked` when a model was asked once more, `rules` when only the rules read again.
 */
export type Replanned = "rediscovered" | "replanned" | `${"ruling" | "taken-back" | "accepted"}:${"said" | "asked" | "rules"}`;
const AGAIN = { said: "no reader was asked again", asked: "the readers were asked again", rules: "the rules read again and no model was asked" };
function reasonFor(how: Replanned, by: string): string {
  if (how === "rediscovered") return `Re-discovered and re-planned by the ${by}`;
  if (how === "replanned") return `Re-planned from the existing discovery by the ${by}`;
  const [why, who] = how.split(":") as ["ruling" | "taken-back" | "accepted", keyof typeof AGAIN];
  return `Planned again after a person ${why === "ruling" ? "ruled" : why === "accepted" ? "accepted a reading of the objective" : "took a ruling back"}; ${AGAIN[who]}`;
}

/**
 * Workflow versioning: "1.0" with a changelog entry at first planning; bumped on every re-plan
 * (the previous changelog is carried over). Machine-discovered process knowledge starts as "discovered".
 */
export function versionWorkflow(workflow: Workflow, previous: Workflow | undefined, planner: PlannerKind, how: Replanned): Workflow {
  const version = previous?.version ? bumpVersion(previous.version) : "1.0";
  const reason = previous ? reasonFor(how, `${plannerWord(planner)} planner`) : `Inferred from discovery by the ${plannerWord(planner)} planner`;
  return {
    ...workflow,
    version,
    origin: "discovery",
    changelog: [...(previous?.changelog ?? []), { version, at: Date.now(), reason, source: !previous ? "discovery" : how.endsWith(":said") ? "ruling" : "re-plan" }],
    governance: { status: "discovered" },
  };
}

/** Remove planner-produced nodes so a re-plan starts from the discovered structure only. */
export function stripPlan(graph: WorkGraph): WorkGraph {
  const drop = new Set(graph.nodes.filter((n) => n.type === "workflow" || n.type === "step" || n.type === "requirement").map((n) => n.id));
  return { ...graph, nodes: graph.nodes.filter((n) => !drop.has(n.id)), edges: graph.edges.filter((e) => !drop.has(e.from) && !drop.has(e.to)) };
}
