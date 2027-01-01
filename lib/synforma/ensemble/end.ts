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

/** What the shared reader of control names makes of a control's own name, and what discovery saw it to be. */
type Ending = { name?: string; role?: string; dialogName?: string; href?: string };
const isPlain = (control: Ending, seen: readonly (string | undefined)[]): boolean => !seen.includes("destructive") && classifyControl({ ...control, name: control.name ?? "" }).class === "commit";

/**
 * Whether a plan ends with a control whose name the shared reader takes for a plain commit, or commits nothing. That a button
 * sends its form says that it commits, and not what that does. So one that destroys, sends or pays is no plain end, and
 * neither is one whose name the reader does not know: only the rules, from a list a person wrote, lead to such an end.
 */
export function endsPlainly(plan: Workflow, states: readonly DiscoveredState[]): boolean {
  const step = lastStep(plan);
  const last = step?.commit ? step.actions.at(-1) : undefined;
  if (!last) return true;
  const seen = states.filter((s) => s.route === step?.route).flatMap((s) => s.page.actions.filter((a) => a.key === last.target).map((a) => a.commitReason?.class));
  return isPlain({ name: last.targetName ?? last.label, role: last.targetRole, dialogName: last.targetDialog, href: last.targetHref }, seen);
}

/** The same for an end that is only named, as a ruling names it: read from the discovered screens, and what they do not show is not plain. */
export function isPlainEnd(answer: string, states: readonly DiscoveredState[]): boolean {
  const at = answer.indexOf("::");
  const [route, key] = at < 0 ? [answer, ""] : [answer.slice(0, at), answer.slice(at + 2)];
  if (!key) return true;
  const controls = states.filter((s) => s.route === route).flatMap((s) => s.page.actions.filter((a) => a.key === key));
  return controls.length > 0 && controls.every((a) => isPlain({ name: a.name, role: a.role, dialogName: a.dialogName, href: a.href }, [a.commitReason?.class]));
}
