import type { ModelMember } from "../ensemble/budget";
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
  /** Of a reader the server gave no id for: its place in the list of readers, which tells it from the others. */
  place?: number;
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
  const same = (c: MatrixColumn, m: Pick<ModelStatus, "provider" | "model">) => !c.rules && c.place === undefined && c.provider === m.provider && c.model === m.model;
  const participants = participantsOf(status);
  const isReader = (c: MatrixColumn, m: ModelMember) => (m.model === undefined ? c.place === m.place && c.provider === m.provider : same(c, m));
  for (const m of [...(status.models ?? []), ...assigned]) {
    if (isModel(m) && !columns.some((c) => same(c, m))) columns.push({ provider: m.provider, model: m.model, rules: false });
  }
  // One without a name can be the same model as one that does a job, or another: nobody can say, so it has a column of its own.
  for (const m of participants) {
    const column = columns.find((c) => isReader(c, m));
    if (column) column.participant = true;
    else columns.push({ provider: m.provider, model: m.model, ...(m.model === undefined && { place: m.place }), rules: false, participant: true });
  }
  const severalReaders = resolvePlannerKind(preference, status) === "ensemble";
  const rows = PLANNER_JOBS.map(({ id, label, purpose }, i): MatrixRow => {
    if (severalReaders && (READER_JOBS as readonly PlannerTask[]).includes(id)) {
      // The model a route names is asked only when it is a participant too. Without one the rules do the job by themselves.
      const asked = askedFor(status, id);
      return { job: id, label, purpose, roles: columns.map((c) => (c.rules ? (asked.length ? "reader" : "active") : asked.some((m) => isReader(c, m)) ? "reader" : "none")) };
    }
    const model = preference !== "heuristic" && isModel(assigned[i]) ? assigned[i] : null;
    return { job: id, label, purpose, roles: columns.map((c) => (c.rules ? (model ? "fallback" : "active") : model && same(c, model) ? "active" : "none")) };
  });
  return { columns, rows, severalReaders };
}
