import { plannerKindOf, type ModelStatus, type PlannerStatus } from "../planner/protocol";
import type { SynformaSettings } from "../types";
import { PLANNER_JOBS, type PlannerTask } from "./jobs";

/**
 * Which model does which planner job, as rows and columns. Pure: the server's status and this browser's preference in,
 * cells out. It holds no scores: nothing here has been measured.
 */

/** "active" does the job; "fallback" is the rules in a job a model does; "none" has no part in the job. */
export type MatrixRole = "active" | "fallback" | "none";

export interface MatrixColumn {
  /** "heuristic" for the rules, else the provider's or the endpoint's name. */
  provider: string;
  /** Absent for the rules, and for a model the server gave no id for. */
  model?: string;
  rules: boolean;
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
}

const isModel = (s: ModelStatus | undefined): s is ModelStatus => Boolean(s?.configured) && plannerKindOf(s!.provider) !== "heuristic";

/** The rules come first, then the models in the order the server lists them. An older server names one model for everything. */
export function buildModelMatrix(status: PlannerStatus, preference: SynformaSettings["plannerPreference"]): ModelMatrix {
  const assigned = PLANNER_JOBS.map(({ id }) => (status.jobs ? status.jobs[id] : status));
  const columns: MatrixColumn[] = [{ provider: "heuristic", rules: true }];
  const same = (c: MatrixColumn, m: ModelStatus) => !c.rules && c.provider === m.provider && c.model === m.model;
  for (const m of [...(status.models ?? []), ...assigned]) {
    if (isModel(m) && !columns.some((c) => same(c, m))) columns.push({ provider: m.provider, model: m.model, rules: false });
  }
  const rows = PLANNER_JOBS.map(({ id, label, purpose }, i): MatrixRow => {
    const model = preference !== "heuristic" && isModel(assigned[i]) ? assigned[i] : null;
    return { job: id, label, purpose, roles: columns.map((c) => (c.rules ? (model ? "fallback" : "active") : model && same(c, model) ? "active" : "none")) };
  });
  return { columns, rows };
}
