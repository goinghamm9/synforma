import type { DiscoveredState } from "../engine/explorer";
import { classifyControl } from "../interaction/vocabulary";
import type { Workflow } from "../types";

/** Where a plan ends, as the destination question, a ruling about it and a proposed reading name it. */

/** The step a plan ends with: the one that commits, if any does. */
export const lastStep = (plan: Workflow) => plan.steps.findLast((s) => s.commit) ?? plan.steps.at(-1);

/** `<route>::<key of the commit control>`; without a key when the plan commits nothing, and empty for an empty plan. */
export function destinationOf(plan: Workflow): string {
  const step = lastStep(plan);
  return step ? `${step.route}::${step.commit ? (step.actions.at(-1)?.target ?? "") : ""}` : "";
}

/** Where a plan ends, in words for a person: "Save on Leads". */
export function endingWords(plan: Workflow, states: readonly DiscoveredState[]): string {
  const step = lastStep(plan);
  if (!step) return "No plan: the rules place nothing";
  const on = states.find((s) => s.screenNodeId === step.screenId && s.route === step.route)?.label ?? step.title;
  return step.commit ? `${step.actions.at(-1)?.targetName ?? "The last button"} on ${on}` : `${on}, nothing is submitted`;
}

/**
 * Whether a plan ends with a control that the shared reader of control names takes for a plain commit, or commits nothing.
 * Anything else, one that destroys, sends or pays as well as one whose name says nothing, is an end that only a list a
 * person wrote or accepted can lead to.
 */
export function endsPlainly(plan: Workflow, states: readonly DiscoveredState[]): boolean {
  const step = lastStep(plan);
  const last = step?.commit ? step.actions.at(-1) : undefined;
  if (!last) return true;
  // Discovery read the control itself: a button that sends a form is a commit whatever it is called, which its name alone does not say.
  const seen = states.filter((s) => s.route === step?.route).flatMap((s) => s.page.actions.filter((a) => a.key === last.target).map((a) => a.commitReason?.class));
  const byName = classifyControl({ name: last.targetName ?? last.label, role: last.targetRole, dialogName: last.targetDialog, href: last.targetHref }).class;
  return !seen.includes("destructive") && (byName === "commit" || (byName === "unknown" && seen.includes("commit")));
}
