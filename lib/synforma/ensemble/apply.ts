import type { DiscoveredState } from "../engine/explorer";
import type { ExecutionMode, Requirement, Workflow, WorkflowStep } from "../types";
import { NEEDS_A_PERSON, type Fate, type MappingDecision, type Wanted } from "./decide";
import type { Positions } from "./positions";
import { holdersIn, isOption, placementsIn, type FieldMapping, type Placements } from "./readers";
import type { EnsembleItem, ItemAnswer, Ruling } from "./types";

/** Putting decisions into a plan: one wanted position at a time, the rules each must keep to, and step modes. */

/** requirement id → the position its field hint names. */
export type Hints = ReadonlyMap<string, string>;

/** Requirements with the hints written the way RemotePlanner writes a model's mapping: the field's name becomes the field hint. */
export function withHints(requirements: Requirement[], hints: Hints, positions: Positions): Requirement[] {
  return requirements.map((r) => {
    const field = positions.get(hints.get(r.id) ?? "")?.field;
    return r.kind === "field" && field ? { ...r, expectation: { ...(r.expectation ?? { fieldHint: r.text }), fieldHint: field.name } } : r;
  });
}

/** How much each mode automates. */
const AUTOMATION: Record<ExecutionMode, number> = { guide: 0, assist: 1, act: 2 };

/** The step of another plan of the same form that stands in the same place. */
const counterpart = (step: WorkflowStep, steps: WorkflowStep[]) => steps.find((x) => x.screenId === step.screenId && x.index === step.index && !x.commit);

/** Holds every step to what the plan of reference gives its counterpart, in place. The commit step stays as it is. */
export function capModes(steps: WorkflowStep[], reference: WorkflowStep[]): void {
  for (const step of steps) {
    const rule = step.commit ? undefined : counterpart(step, reference);
    if (!rule) continue;
    if (AUTOMATION[rule.mode] < AUTOMATION[step.mode]) {
      step.mode = rule.mode;
      step.modeRationale = rule.modeRationale;
    }
    step.judgment ||= rule.judgment;
  }
}

interface Planned {
  plan: Workflow;
  placed: Placements;
  /** Position → the requirements something is entered for there. */
  holders: Map<string, Set<string>>;
}

/** The route a plan ends on. */
export const endOf = (plan: Workflow): string | undefined => plan.steps.at(-1)?.route;
/** Where a plan ends and with which control. */
const ending = ({ plan }: Planned) => JSON.stringify([endOf(plan), plan.steps.filter((s) => s.commit).map((s) => [s.screenId, s.actions.at(-1)?.target])]);
/** All that the commit step does. */
const commits = ({ plan }: Planned) => JSON.stringify(plan.steps.filter((s) => s.commit).map((s) => [s.requirementIds, s.actions]));
/** Options entered as they stand in a requirement's text. */
const options = ({ plan }: Planned) => plan.steps.flatMap((s) => s.actions.filter(isOption).map((a) => JSON.stringify([s.route, a.target, a.value])));

/** Does a field now take something for two requirements that the rules do not both enter there, or nothing any more for one that had it? */
function crowded(id: string, reference: Planned, before: Planned, after: Planned): boolean {
  const twoInOne = [...after.holders].some(([position, held]) => held.size > 1 && [...held].some((r) => !reference.holders.get(position)?.has(r)));
  const pushedOut = [...before.holders].some(([position, held]) => [...held].some((r) => r !== id && !after.holders.get(position)?.has(r)));
  return twoInOne || pushedOut;
}

const ENDS_ELSEWHERE = "given up: it would change where the plan ends";

/**
 * The first rule that the plan made with one more wanted position breaks, as the note for its item. What the commit step
 * fills and what a field holds are compared with the plan before, because what was kept earlier may have changed it; all
 * else with the plan of reference.
 */
function broken(wanted: Wanted, kept: readonly Wanted[], requirements: Requirement[], reference: Planned, before: Planned, after: Planned): string | undefined {
  const id = wanted.requirementId;
  const [was, is] = [reference.placed.get(id), after.placed.get(id)];
  const byMembers = wanted.by === "members";

  if (!is || [...kept, wanted].some((w) => after.placed.get(w.requirementId)?.position !== w.position)) return "the plan could not place it there";
  if (ending(after) !== ending(reference)) return ENDS_ELSEWHERE;
  const ruled = new Set([...kept, wanted].filter((w) => w.by === "ruling").map((w) => w.requirementId));
  const leaves = (r: Requirement) => reference.placed.has(r.id) && reference.placed.get(r.id)!.step.screenId !== after.placed.get(r.id)?.step.screenId;
  if (requirements.some((r) => r.judgment && !ruled.has(r.id) && leaves(r))) return "given up: it would move a judgment requirement";
  if (crowded(id, reference, before, after)) return "given up: the field already holds another requirement";
  if (byMembers && commits(after) !== commits(before)) return `${NEEDS_A_PERSON}it would change what the commit step fills`;
  if (byMembers && was && AUTOMATION[is.step.mode] > AUTOMATION[was.step.mode]) return `${NEEDS_A_PERSON}it would be filled with less care`;
  const entered = new Set(options(reference));
  if (options(after).some((value) => !entered.has(value))) return "given up: it would add a value the rules did not enter";
  return undefined;
}

/** Plans made for one mapping job besides the plan of reference. A reply can name a position for every requirement, and each plan reads the whole form again. */
const MAX_PLANS = 30;
const NOT_TRIED = "not tried: the job's planning limit was reached";

/**
 * Tries each wanted position on top of those kept before it: first what a person ruled on, then what the members say, so
 * that no ruling is lost to a hint. `planWith` lets the rules plan with some hints, held to the modes of the plan of
 * reference. What breaks a rule is given up alone, and the plan without it stands.
 *
 * Whether a hint needs a person shows only when it is tried, so the ruling on such a hint is read here: it answers the
 * question if the question is still there, and counts for nothing if the members may do it by themselves.
 */
export async function follow(
  decisions: Pick<MappingDecision, "wanted" | "question">[],
  requirements: Requirement[],
  reference: Workflow,
  positions: Positions,
  planWith: (hints: Hints, personal: ReadonlySet<string>) => Promise<Workflow>,
): Promise<{ hints: Hints; personal: ReadonlySet<string>; fates: Map<string, Fate> }> {
  const look = (plan: Workflow): Planned => ({ plan, placed: placementsIn(plan, requirements, positions), holders: holdersIn(plan, requirements, positions) });
  const hintsOf = (list: Wanted[]): Hints => new Map(list.map((w) => [w.requirementId, w.position]));
  const first = look(reference);
  const fates = new Map<string, Fate>();
  const personal = new Set<string>();
  const kept: Wanted[] = [];
  const plans = new Map<string, Planned>();
  let current = first;

  /** The plan with these hints, or undefined when the job has planned often enough. */
  const planned = async (list: Wanted[]): Promise<Planned | undefined> => {
    const key = JSON.stringify([...hintsOf(list), [...personal]]);
    if (!plans.has(key)) {
      if (plans.size >= MAX_PLANS) return undefined;
      plans.set(key, look(await planWith(hintsOf(list), personal)));
    }
    return plans.get(key);
  };
  const keep = (w: Wanted, plan: Planned) => {
    kept.push(w);
    current = plan;
  };
  const attempt = async (wanted: Wanted, ruling: Ruling | undefined, last: boolean): Promise<void> => {
    const id = wanted.requirementId;
    const next = await planned([...kept, wanted]);
    const check = (w: Wanted) => (next ? broken(w, kept, careful(), first, current, next) : NOT_TRIED);
    const note = check(wanted);
    // With no plan left to try it with, a person's answer stands for the question it was given to.
    if (ruling && (!next || note?.startsWith(NEEDS_A_PERSON))) {
      if (ruling.answer === null) personal.add(id);
      if (ruling.answer !== wanted.position) return void fates.set(id, { ruling });
      const byRuling: Wanted = { ...wanted, by: "ruling" };
      const reason = check(byRuling);
      if (reason === undefined) keep(byRuling, next!);
      return void fates.set(id, { ruling, note: reason });
    }
    if (!last) return;
    if (note === undefined) keep(wanted, next!);
    else fates.set(id, { note });
  };
  const careful = () => requirements.map((r) => (personal.has(r.id) ? { ...r, judgment: true } : r));

  const open = decisions.flatMap(({ wanted, question }) => (wanted ? [{ wanted, ruling: question?.ruling }] : []));
  if (!first.placed.size) {
    // A plan that exists only because members placed its requirements would end on a form nobody chose.
    for (const { wanted } of open) fates.set(wanted.requirementId, { note: ENDS_ELSEWHERE });
    return { hints: new Map(), personal, fates };
  }
  for (const { wanted, ruling } of open) if (wanted.by === "ruling" || ruling) await attempt(wanted, ruling, wanted.by === "ruling");
  for (const { wanted, ruling } of open) if (wanted.by === "members" && !fates.has(wanted.requirementId)) await attempt(wanted, ruling, true);
  return { hints: hintsOf(kept), personal, fates };
}

/** Longest rationale shown with a step; a reply can be of any size. */
const MAX_RATIONALE = 1_000;

export interface Proposals {
  member: string;
  stepModes: FieldMapping["stepModes"];
}

/**
 * Sets the proposed modes on the final plan's steps, in place, and returns one item per step that a model said something
 * about. The mode with the least automation is in force, so a proposal can only lower a mode.
 */
export function setModes(steps: WorkflowStep[], reference: WorkflowStep[], proposals: Proposals[], states: DiscoveredState[]): EnsembleItem[] {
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
    const planned = step.mode;
    const byRules = counterpart(step, reference)?.mode ?? planned;
    const answers: ItemAnswer[] = [{ member: "rules", answer: byRules, counted: true }, ...list.map(({ member, mode }) => ({ member, answer: mode as string, counted: true }))];
    const lowest = list.reduce((a, b) => (AUTOMATION[b.mode] < AUTOMATION[a.mode] ? b : a));
    const lowered = AUTOMATION[lowest.mode] < AUTOMATION[planned];
    if (lowered) {
      step.mode = lowest.mode;
      // The first member that proposed the mode now in force: its words explain that mode.
      step.modeRationale = `${lowest.rationale.slice(0, MAX_RATIONALE).trim() || "A more careful mode was proposed"} (language model)`;
    }
    const flagged = !lowered && step.judgment && AUTOMATION[planned] < AUTOMATION[byRules];
    const outcome = answers.every((a) => a.answer === planned) ? "agreed" : "cautious";
    return [{ id: `mode:${step.id}`, kind: "mode", job: "mapFields", subject: step.id, answers, outcome, applied: step.mode, ...(flagged && { note: "lowered by a judgment flag" }) }];
  });
}
