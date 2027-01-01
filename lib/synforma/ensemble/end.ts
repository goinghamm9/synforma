import type { Workflow } from "../types";

/** Where a plan ends, as the destination question and a ruling about it name it. */

/** The step a plan ends with: the one that commits, if any does. */
export const lastStep = (plan: Workflow) => plan.steps.findLast((s) => s.commit) ?? plan.steps.at(-1);

/** `<route>::<key of the commit control>`; without a key when the plan commits nothing, and empty for an empty plan. */
export function destinationOf(plan: Workflow): string {
  const step = lastStep(plan);
  return step ? `${step.route}::${step.commit ? (step.actions.at(-1)?.target ?? "") : ""}` : "";
}
