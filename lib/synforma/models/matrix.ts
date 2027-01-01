import { resolvePlannerKind } from "../planner";
import { plannerKindOf, type ModelStatus, type PlannerStatus } from "../planner/protocol";
import type { SynformaSettings } from "../types";
import { PLANNER_JOBS, type PlannerTask } from "./jobs";
import { askedFor, participantsOf, READER_JOBS } from "./participants";

/**
 * Which model does which planner job, as rows and columns. Pure: the server's status and this browser's preference in,
 * cells out. It holds no scores: nothing here has been measured.
 */

/** "active" does the job; "fallback" is the rules in a job a model does; "reader" is one of several that do it side by side; "none" has no part in the job. */
export type MatrixRole = "active" | "fallback" | "reader" | "none";

export interface MatrixColumn {
  /** "heuristic" for the rules, else the provider's or the endpoint's name. */
  provider: string;
  /** Absent for the rules, and for a model the server gave no id for. */
  model?: string;
  rules: boolean;
  /** The server names it as one of several readers, whether or not this browser plans with them. */
  participant?: true;
}

export interface MatrixRow {
  job: PlannerTask;
  label: string;
  purpose: string;
  /** One role per column, in column order. */
  roles: MatrixRole[];
}

export interface ModelMatrix {
  columns: MatrixColumn[];
  rows: MatrixRow[];
  /** With this preference several readers plan. Without a participant they are the rules alone. */
  severalReaders: boolean;
}

const isModel = (s: ModelStatus | undefined): s is ModelStatus => Boolean(s?.configured) && plannerKindOf(s!.provider) !== "heuristic";

/** The rules come first, then the models in the order the server lists them. An older server names one model for everything. */
export function buildModelMatrix(status: PlannerStatus, preference: SynformaSettings["plannerPreference"]): ModelMatrix {
  const assigned = PLANNER_JOBS.map(({ id }) => (status.jobs ? status.jobs[id] : status));
  const columns: MatrixColumn[] = [{ provider: "heuristic", rules: true }];
  const same = (c: MatrixColumn, m: ModelStatus) => !c.rules && c.provider === m.provider && c.model === m.model;
  const participants = participantsOf(status).map((m): ModelStatus => ({ configured: true, provider: m.provider, model: m.model }));
  for (const m of [...(status.models ?? []), ...assigned, ...participants]) {
    if (isModel(m) && !columns.some((c) => same(c, m))) columns.push({ provider: m.provider, model: m.model, rules: false, ...(participants.some((p) => same({ ...m, rules: false }, p)) && { participant: true }) });
  }
  const severalReaders = resolvePlannerKind(preference, status) === "ensemble";
  const rows = PLANNER_JOBS.map(({ id, label, purpose }, i): MatrixRow => {
    if (severalReaders && (READER_JOBS as readonly PlannerTask[]).includes(id)) {
      // The model a route names is asked only when it is a participant too. Without one the rules do the job by themselves.
      const asked = askedFor(status, id);
      return { job: id, label, purpose, roles: columns.map((c) => (c.rules ? (asked.length ? "reader" : "active") : asked.some((m) => c.provider === m.provider && c.model === m.model) ? "reader" : "none")) };
    }
    const model = preference !== "heuristic" && isModel(assigned[i]) ? assigned[i] : null;
    return { job: id, label, purpose, roles: columns.map((c) => (c.rules ? (model ? "fallback" : "active") : model && same(c, model) ? "active" : "none")) };
  });
  return { columns, rows, severalReaders };
}
