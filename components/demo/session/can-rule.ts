import { disputesOf, readerName, storedReport } from "@/lib/synforma/engine/disputes";
import { askedFor, modelName, READER_JOBS } from "@/lib/synforma/models/participants";
import type { PlannerStatus } from "@/lib/synforma/planner/protocol";
import type { Program, SynformaSettings } from "@/lib/synforma/types";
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
  const gone = (storedReport(program)?.members ?? []).filter((m) => {
    if (m.kind === "rules") return false;
    const answered = READER_JOBS.filter((job) => m.jobs[job]?.status === "answered");
    if (m.kind === "decision") return answered.length > 0 && !hasDecider;
    return answered.some((job) => preference === "heuristic" || !askedFor(plannerStatus, job).some((a) => a.id === m.id));
  });
  if (!gone.length) return null;
  const names = gone.map((m) => readerName(m.id, [m])).join(", ");
  const why = preference === "heuristic" && gone.some((m) => m.kind === "model") ? "Settings say that only the rules plan" : "the server or Settings no longer offer it";
  return `This page no longer holds what the readers said, and ${names} cannot be asked again: ${why}. Without ${gone.length === 1 ? "that reader" : "those readers"} a ruling could not take effect, so the plan and its questions stay as they are.`;
}

/** Who reads again when a person rules now: nobody while the last plan is on this page, else the models that are asked, by name, and the decision model. */
export function asksAgain(program: Program, { plannerStatus, preference, hasDecider }: ReadersNow, deciderName: string | null): "nobody" | string[] {
  if (lastPlanOf(program)?.report) return "nobody";
  const models = preference === "heuristic" ? [] : program.ensemble ? READER_JOBS.flatMap((job) => askedFor(plannerStatus, job).map(modelName)) : program.planner === "heuristic" ? [] : READER_JOBS.flatMap((job) => { const m = plannerStatus?.jobs?.[job] ?? plannerStatus; return m?.configured ? [modelName(m)] : []; });
  return [...new Set([...models, ...(hasDecider && deciderName ? [deciderName] : [])])];
}

/** Whether the plan has anything for a person to settle or to take back. */
export const hasRulings = (program: Program): boolean => disputesOf(program).length > 0;
