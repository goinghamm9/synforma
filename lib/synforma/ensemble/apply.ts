import type { DiscoveredState } from "../engine/explorer";
import type { ExecutionMode, Requirement, Workflow, WorkflowStep } from "../types";
import type { Placements, FieldMapping } from "./readers";
import type { MappingDecision } from "./decide";
import type { Positions } from "./positions";
import type { EnsembleItem, ItemAnswer } from "./types";

/** Putting decisions into a plan: hints for the rules, the guards that take hints back, and step modes. Pure, but for `setModes`. */

/** requirement id → the position it should move to, and who says so. */
export type Hints = Map<string, NonNullable<MappingDecision["hint"]>>;

/** Requirements with the hints written the way RemotePlanner writes a model's mapping: the field's name becomes the field hint. */
export function withHints(requirements: Requirement[], hints: Hints, positions: Positions): Requirement[] {
  return requirements.map((r) => {
    const field = positions.get(hints.get(r.id)?.position ?? "")?.field;
    return r.kind === "field" && field ? { ...r, expectation: { ...(r.expectation ?? { fieldHint: r.text }), fieldHint: field.name } } : r;
  });
}

const NOT_PLACED = "the plan could not place it there";
const MOVES_JUDGMENT = "given up: it would move a judgment requirement";
const MOVES_ANOTHER = "given up: it would move a requirement that nobody asked to move";
const CHANGES_COMMIT = "given up: it would change the commit step";
const JUDGMENT_ON_COMMIT = "the commit step takes no judgment requirement without a person";

/** The control that ends a plan's form. */
function commitOf(plan: Workflow): { route?: string; control?: string } {
  const step = plan.steps.find((s) => s.commit);
  return { route: step?.route, control: step?.actions.at(-1)?.target };
}

/** Why these hints as a whole may not be used, if so: they make another form win, and with it moves what nobody moved. */
function objection(requirements: Requirement[], hints: Hints, before: { plan: Workflow; placed: Placements }, after: { plan: Workflow; placed: Placements }, positions: Positions): string | undefined {
  const moved = requirements.filter((r) => !hints.has(r.id) && before.placed.get(r.id)?.position !== after.placed.get(r.id)?.position);
  if (moved.some((r) => r.judgment && before.placed.has(r.id))) return MOVES_JUDGMENT;
  if (moved.length) return MOVES_ANOTHER;
  const [was, is] = [commitOf(before.plan), commitOf(after.plan)];
  const ruledOnto = [...hints.values()].some((h) => h.by === "ruling" && positions.get(h.position)?.state.route === is.route);
  // With no plan of the rules there is no commit step to keep, and a person may rule for a field of another form.
  if (before.plan.steps.length && !ruledOnto && (was.route !== is.route || was.control !== is.control)) return CHANGES_COMMIT;
  return undefined;
}

/**
 * One look at the plan the rules make with some hints: the hints to take back, each with the note for its item. The
 * caller plans again without them until none is taken back.
 */
export function hintsToDrop(
  requirements: Requirement[],
  hints: Hints,
  before: { plan: Workflow; placed: Placements },
  after: { plan: Workflow; placed: Placements },
  positions: Positions,
): Map<string, string> {
  // The whole before the single hint: while another form wins, a hint may be out of place through no fault of its own.
  const note = objection(requirements, hints, before, after, positions);
  if (note !== undefined) {
    // What a person ruled is given up last: only if the plan is still not acceptable without the members' hints.
    const members = [...hints].filter(([, h]) => h.by === "members");
    return new Map((members.length ? members : [...hints]).map(([id]) => [id, note]));
  }
  // The commit step has no judgment flag, so nothing would stop for the person there.
  const judgments = new Set(requirements.filter((r) => r.judgment).map((r) => r.id));
  return new Map(
    [...hints].flatMap(([id, h]): [string, string][] => {
      const place = after.placed.get(id);
      if (place?.position !== h.position) return [[id, NOT_PLACED]];
      return h.by === "members" && place.commit && judgments.has(id) ? [[id, JUDGMENT_ON_COMMIT]] : [];
    }),
  );
}

/** An item whose hint was taken back: its answer is not in force. */
export function withoutHint(item: EnsembleItem, note: string): EnsembleItem {
  const without = { ...item, note };
  delete without.applied;
  return without;
}

/** Longest rationale shown with a step; a reply can be of any size. */
const MAX_RATIONALE = 1_000;

/** How much each mode automates. */
const AUTOMATION: Record<ExecutionMode, number> = { guide: 0, assist: 1, act: 2 };

export interface Proposals {
  member: string;
  stepModes: FieldMapping["stepModes"];
}

/** Holds every step to what the rules' own plan gives the step with the same screen and index. The commit step stays as it is. */
function capModes(steps: WorkflowStep[], rules: WorkflowStep[]): void {
  for (const step of steps) {
    const rule = rules.find((x) => x.screenId === step.screenId && x.index === step.index && !x.commit);
    if (!rule || step.commit) continue;
    if (AUTOMATION[rule.mode] < AUTOMATION[step.mode]) {
      step.mode = rule.mode;
      step.modeRationale = rule.modeRationale;
    }
    step.judgment ||= rule.judgment;
  }
}

/**
 * Sets modes and judgment flags on the final plan's steps, in place, and returns one item per step that a model said
 * something about. A proposal can only lower a mode.
 */
export function setModes(steps: WorkflowStep[], rules: WorkflowStep[], proposals: Proposals[], states: DiscoveredState[]): EnsembleItem[] {
  capModes(steps, rules);
  const screens = new Map(states.map((s) => [s.id, s.screenNodeId]));
  const said = new Map<WorkflowStep, { member: string; mode: ExecutionMode; rationale: string }[]>();
  for (const { member, stepModes } of proposals) {
    for (const { stateId, mode, rationale } of stepModes) {
      const step = screens.has(stateId) ? steps.find((x) => x.screenId === screens.get(stateId) && !x.commit) : undefined;
      if (!step) continue;
      const list = said.get(step) ?? [];
      // The same mode again from the same member says nothing new.
      if (!list.some((p) => p.member === member && p.mode === mode)) list.push({ member, mode, rationale });
      said.set(step, list);
    }
  }
  return steps.flatMap((step): EnsembleItem[] => {
    const list = said.get(step);
    if (!list) return [];
    const answers: ItemAnswer[] = [{ member: "rules", answer: step.mode, counted: true }, ...list.map(({ member, mode }) => ({ member, answer: mode as string, counted: true }))];
    const outcome = answers.every((a) => a.answer === step.mode) ? "agreed" : "cautious";
    const lowest = list.reduce((a, b) => (AUTOMATION[b.mode] < AUTOMATION[a.mode] ? b : a));
    if (AUTOMATION[lowest.mode] < AUTOMATION[step.mode]) {
      step.mode = lowest.mode;
      // The first member that proposed the mode now in force: its words explain that mode.
      step.modeRationale = `${lowest.rationale.slice(0, MAX_RATIONALE).trim() || "A more careful mode was proposed"} (language model)`;
    }
    return [{ id: `mode:${step.id}`, kind: "mode", job: "mapFields", subject: step.id, answers, outcome, applied: step.mode }];
  });
}
