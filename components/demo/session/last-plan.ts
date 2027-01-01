import type { PlannedProgram } from "@/lib/synforma/engine/plan-program";
import type { Program } from "@/lib/synforma/types";

/**
 * The last plan that was made on this page, with its planner and so with everything its readers said. A ruling plans again
 * from it. One is kept, also while the person looks at another page of the product; a reload forgets it.
 */
let last: { programId: string; plan: PlannedProgram } | null = null;

export function keepPlan(programId: string, plan: PlannedProgram): void {
  last = { programId, plan };
}

/** Undefined when it is another program's, or was made for another objective, or is not the plan that the program has now. */
export function lastPlanOf(program: Pick<Program, "id" | "objectiveText" | "workflow">): PlannedProgram | undefined {
  return last?.programId === program.id && last.plan.objectiveText === program.objectiveText && last.plan.workflow.id === program.workflow?.id ? last.plan : undefined;
}

export function forgetPlan(): void {
  last = null;
}
