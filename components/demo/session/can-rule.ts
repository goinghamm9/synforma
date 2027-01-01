import { afterEdit, readerName, reportOf } from "@/lib/synforma/engine/disputes";
import { listIn, storedReading } from "@/lib/synforma/engine/own-list";
import { readsObjective } from "@/lib/synforma/engine/plan-program";
import { askedFor, modelName, READER_JOBS } from "@/lib/synforma/models/participants";
import { programPlannerKind, resolvePlannerKind } from "@/lib/synforma/planner";
import type { PlannerStatus } from "@/lib/synforma/planner/protocol";
import type { AcceptedReading, PlannerKind, Program, SynformaSettings } from "@/lib/synforma/types";
import { lastPlanOf } from "./last-plan";

/** What a ruling needs to take effect: the last plan on this page, or everybody who read for it. */
export interface ReadersNow {
  /** Null while it is not known. */
  plannerStatus: PlannerStatus | null;
  preference: SynformaSettings["plannerPreference"];
  /** The decision model can be asked: the server has one and the person has not switched it off. */
  hasDecider: boolean;
}

/**
 * Why a ruling could not take effect now, as a sentence; null when it can. A plan made again without one of its readers would
 * lose what that one said: the option a person ruled for, or a question that nobody has settled.
 */
export function whyNoRuling(program: Program, { plannerStatus, preference, hasDecider }: ReadersNow): string | null {
  if (program.workflow?.origin === "demonstration") return "This plan was demonstrated, and a ruling would replace it. Plan again from the objective to rule on the readers' plan.";
  if (lastPlanOf(program)?.report) return null;
  if (!plannerStatus) return "Synforma does not know yet which models the server has, so it cannot say who would be asked. You can rule as soon as it does.";
  // What a reader said of the objective is kept with the program; where it put the requirements is not.
  const gone = (reportOf(program)?.members ?? []).filter((m) => {
    if (m.kind === "rules" || m.jobs.mapFields?.status !== "answered") return false;
    if (m.kind === "decision") return !hasDecider;
    return preference === "heuristic" || !askedFor(plannerStatus, "mapFields").some((a) => a.id === m.id);
  });
  if (!gone.length) return null;
  const names = gone.map((m) => readerName(m.id, [m])).join(", ");
  const why = preference === "heuristic" && gone.some((m) => m.kind === "model") ? "Settings say that only the rules plan" : "the server or Settings no longer offer it";
  return `This page no longer holds what the readers said, and ${names} cannot be asked again: ${why}. Without ${gone.length === 1 ? "that reader" : "those readers"} a ruling could not take effect, so the plan and its questions stay as they are.`;
}

/** Why a reading of the objective could not be accepted now; null when it can. Its readers need not be there any more: it is the person's list from then on. */
export const whyNoAccepting = ({ plannerStatus }: Pick<ReadersNow, "plannerStatus">): string | null => (plannerStatus ? null : "Synforma does not know yet which models the server has, so it cannot say who would be asked. You can accept a list as soon as it does.");

/** What a plan is made with: its planner, what the server has as far as that one is told, and the jobs in which it asks. */
export interface Planning {
  kind: PlannerKind;
  /** Null under "Heuristic only": then no model is one of the readers. */
  status: PlannerStatus | null;
  /** The jobs a model is asked for. */
  jobs: (typeof READER_JOBS)[number][];
  /** The decision model is asked as well, where there is one. */
  decides: boolean;
}

/**
 * How a program is planned, from the program as it will be when its plan is made. Every button that has a plan made goes by
 * this, and the page names whom it asks from the very same answer. `again`: after a ruling or an accepted list, by what planned
 * it before; otherwise by the settings, as from the objective.
 */
export function planningFor(program: Program, { plannerStatus, preference }: Pick<ReadersNow, "plannerStatus" | "preference">, again: boolean): Planning {
  const now: PlannerStatus = plannerStatus ?? { configured: false, provider: "none" };
  const kind = again ? (program.ensemble ? "ensemble" : programPlannerKind(program, preference, plannerStatus)) : resolvePlannerKind(preference, now);
  const list = [listIn(program.objectiveText), storedReading(program)?.requirements ?? []].find((l) => l.length) ?? [];
  // Without a list there is nothing to match with fields.
  const jobs = kind === "heuristic" ? [] : READER_JOBS.filter((job) => (job === "parseObjective" ? readsObjective(kind, program) : list.length > 0));
  return { kind, status: again && preference === "heuristic" ? null : plannerStatus, jobs, decides: list.some((r) => r.kind === "field") };
}

/** Everybody such a plan sends the objective or its list to, by name. */
export function askedBy({ kind, status, jobs, decides }: Planning, { hasDecider }: Pick<ReadersNow, "hasDecider">, deciderName: string | null): string[] {
  const models = jobs.flatMap((job) => {
    if (kind === "ensemble") return askedFor(status, job).map(modelName);
    const model = status?.jobs?.[job] ?? status;
    return model?.configured ? [modelName(model)] : [];
  });
  return [...new Set([...models, ...(decides && hasDecider && deciderName ? [deciderName] : [])])];
}

/** Who reads again when a person rules now: nobody while the last plan is on this page. */
export const asksAgain = (program: Program, now: ReadersNow, deciderName: string | null): "nobody" | string[] => (lastPlanOf(program)?.report ? "nobody" : askedBy(planningFor(program, now, true), now, deciderName));

/** Who is asked when the person accepts this reading. */
export const asksOnAccepting = (program: Program, accepted: AcceptedReading, now: ReadersNow, deciderName: string | null): string[] => askedBy(planningFor({ ...program, accepted }, now, true), now, deciderName);

/** Who is asked when a program is planned for these words, where several readers would plan it; null where one planner would, or nobody knows yet. */
export function asksForWording(program: Program | null, objectiveText: string, now: ReadersNow, deciderName: string | null): string[] | null {
  if (!now.plannerStatus || resolvePlannerKind(now.preference, now.plannerStatus) !== "ensemble") return null;
  const then = program && objectiveText === program.objectiveText ? program : { ...(program ? { ...toBeRead(program), ...afterEdit(program, objectiveText).kept } : ({} as Program)), objectiveText };
  return asksForNewPlan(then, now, deciderName);
}

/** The program as it is when the person has its objective read anew: with nothing that was read or decided before. */
export const toBeRead = (program: Program): Program => ({ ...program, ...afterEdit(program, null).kept, parsed: undefined, ensemble: undefined, proposals: undefined });

/** Who reads when the person plans again from the objective, or has it read anew; null while the server's models are not known. */
export const asksForNewPlan = (program: Program, now: ReadersNow, deciderName: string | null): string[] | null => now.plannerStatus && askedBy(planningFor(program, now, false), now, deciderName);
