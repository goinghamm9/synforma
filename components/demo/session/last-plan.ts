import type { PlannedProgram } from "@/lib/synforma/engine/plan-program";

/**
 * The last plan that was made on this page, with its planner and so with everything its readers said. A ruling plans again
 * from it. One is kept, also while the person looks at another page of the product; a reload forgets it.
 */
let last: { programId: string; plan: PlannedProgram } | null = null;

export function keepPlan(programId: string, plan: PlannedProgram): void {
  last = { programId, plan };
}

/** Undefined when it is another program's, or was made for another objective. */
export function lastPlanOf(program: { id: string; objectiveText: string }): PlannedProgram | undefined {
  return last?.programId === program.id && last.plan.objectiveText === program.objectiveText ? last.plan : undefined;
}

export function forgetPlan(): void {
  last = null;
}
