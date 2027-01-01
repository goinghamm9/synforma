import { readerName, storedReport } from "@/lib/synforma/engine/disputes";
import { askedFor, modelName, READER_JOBS } from "@/lib/synforma/models/participants";
import { programPlannerKind, resolvePlannerKind } from "@/lib/synforma/planner";
import type { PlannerStatus } from "@/lib/synforma/planner/protocol";
import type { PlannerKind, Program, SynformaSettings } from "@/lib/synforma/types";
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

/** What a plan is made with: its planner, and what the server has as far as that one is told. */
export interface Planning {
  kind: PlannerKind;
  /** Null under "Heuristic only": then no model is one of the readers. */
  status: PlannerStatus | null;
}

/** What plans the program again after a ruling, when its last plan is not on this page. What the block says and what is done both come from here. */
export const planningAfterRuling = (program: Program, { plannerStatus, preference }: Pick<ReadersNow, "plannerStatus" | "preference">): Planning => ({
  kind: program.ensemble ? "ensemble" : programPlannerKind(program, preference, plannerStatus),
  status: preference === "heuristic" ? null : plannerStatus,
});

/** Everybody such a plan sends the objective to, by name. */
function askedBy({ kind, status }: Planning, { hasDecider }: Pick<ReadersNow, "hasDecider">, deciderName: string | null): string[] {
  const models = READER_JOBS.flatMap((job) => {
    if (kind === "heuristic") return [];
    if (kind === "ensemble") return askedFor(status, job).map(modelName);
    const model = status?.jobs?.[job] ?? status;
    return model?.configured ? [modelName(model)] : [];
  });
  return [...new Set([...models, ...(hasDecider && deciderName ? [deciderName] : [])])];
}

/** Who reads again when a person rules now: nobody while the last plan is on this page. */
export const asksAgain = (program: Program, now: ReadersNow, deciderName: string | null): "nobody" | string[] => (lastPlanOf(program)?.report ? "nobody" : askedBy(planningAfterRuling(program, now), now, deciderName));

/** Who reads when the person plans again from the objective; null while the server's models are not known. */
export const asksForNewPlan = (now: ReadersNow, deciderName: string | null): string[] | null => now.plannerStatus && askedBy({ kind: resolvePlannerKind(now.preference, now.plannerStatus), status: now.plannerStatus }, now, deciderName);
