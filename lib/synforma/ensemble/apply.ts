import type { DiscoveredState } from "../engine/explorer";
import type { ExecutionMode, Requirement, Workflow, WorkflowStep } from "../types";
import { fillsAPersonsField, isAPersons, look, refusal, type Planned, type Refusal } from "./changes";
import { NEEDS_A_PERSON, type Wanted } from "./decide";
import type { Positions } from "./positions";
import type { FieldMapping } from "./readers";
import type { EnsembleItem, ItemAnswer } from "./types";

/** Putting decisions into a plan: wanted positions, the rules each must keep to, and step modes. */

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

/** The route a plan ends on. */
export const endOf = (plan: Workflow): string | undefined => plan.steps.at(-1)?.route;
/** Where a plan ends and with which control. */
const ending = ({ plan }: Planned) => JSON.stringify([endOf(plan), plan.steps.filter((s) => s.commit).map((s) => [s.screenId, s.actions.at(-1)?.target])]);
/** All that the commit step does. */
const commits = ({ deeds }: Planned) => JSON.stringify(deeds.filter((d) => d.step.commit).map((d) => d.id));

const ENDS_ELSEWHERE = "given up: it would change where the plan ends";
const RULED_ON = "given up: a person ruled on this";

interface Trial {
  added: readonly Wanted[];
  kept: readonly Wanted[];
  requirements: Requirement[];
  positions: Positions;
  reference: Planned;
  before: Planned;
  after: Planned;
}

/** Why something was given up. */
type Stop = { note: string } & Partial<Refusal>;

/**
 * The first rule that the plan made with the `added` positions breaks. Those that bind a person too come first, so that
 * nobody is asked about a position no ruling can reach.
 */
function broken({ added, kept, requirements, positions, reference, before, after }: Trial): Stop | undefined {
  const all = [...kept, ...added];
  // A judgment requirement can be asked about in more than one field.
  if (all.some((w) => !after.deeds.some((d) => d.means === "value" && d.holder === w.requirementId && d.position === w.position))) return { note: "the plan could not place it there" };
  if (ending(after) !== ending(reference)) return { note: ENDS_ELSEWHERE };
  const ruled = new Set(all.filter((w) => w.by === "ruling").map((w) => w.requirementId));
  const screenOf = (p: Planned, id: string) => p.placed.get(id)?.step.screenId;
  // One that is only asked about leaves when another requirement takes the field; that is told below.
  const isTaken = (id: string) => after.deeds.some((d) => d.place === reference.placed.get(id)?.place && d.holder !== undefined && d.holder !== id);
  if (requirements.some((r) => r.judgment && !ruled.has(r.id) && reference.placed.has(r.id) && screenOf(reference, r.id) !== screenOf(after, r.id) && !isTaken(r.id))) return { note: "given up: it would move a judgment requirement" };
  const judged = new Set(requirements.filter((r) => r.judgment || all.some((w) => w.requirementId === r.id && w.by === "ruling" && isAPersons(w.position, positions))).map((r) => r.id));
  const refused = refusal(new Set(added.map((w) => w.requirementId)), judged, before, after, positions);
  if (refused) return refused;

  const hinted = added.filter((w) => w.by === "members").map((w) => w.requirementId);
  if (!hinted.length) return undefined;
  if (commits(after) !== commits(before)) return { note: `${NEEDS_A_PERSON}it would change what the commit step fills` };
  const automates = (p: Planned, id: string) => AUTOMATION[p.placed.get(id)!.step.mode];
  // The plan before, because a ruling may just have made the step the person's. It never automates more than the plan of reference.
  const lessCare = (id: string) => before.placed.has(id) && automates(after, id) > automates(before, id);
  if (hinted.some(lessCare)) return { note: `${NEEDS_A_PERSON}it would be filled with less care` };
  if (hinted.some((id) => fillsAPersonsField(after, id))) return { note: `${NEEDS_A_PERSON}the field asks for a judgment` };
  return undefined;
}

/** Plans made to try positions in one mapping job. A reply can name a position for every requirement, and each plan reads the whole form again. */
const MAX_PLANS = 30;
const NOT_TRIED = "not tried: the job's planning limit was reached";

/**
 * Tries each wanted position on top of those kept before it, rulings first, so that none is lost to what the members
 * say. `planWith` lets the rules plan with some hints, held to the modes of the plan of reference. What breaks a rule is
 * given up alone, and the plan without it stands. `requirements` are those of every kind, with the flags that hold before
 * anything is moved, and `start` is the plan of reference with these flags: what a flag changes, no move did. `confirmed` are positions a person ruled for that the rules have anyway.
 */
export async function follow(
  wanted: Wanted[],
  requirements: Requirement[],
  reference: Workflow,
  positions: Positions,
  planWith: (hints: Hints) => Promise<Workflow>,
  confirmed: string[] = [],
  start: Workflow = reference,
): Promise<{ hints: Hints; givenUp: Map<string, string> }> {
  const hintsOf = (list: Wanted[]): Hints => new Map(list.map((w) => [w.requirementId, w.position]));
  const first = look(reference, requirements, positions);
  // A plan that exists only because members placed its requirements would end on a form nobody chose.
  if (!first.placed.size) return { hints: new Map(), givenUp: new Map(wanted.map((w) => [w.requirementId, ENDS_ELSEWHERE])) };
  const rulings = wanted.filter((w) => w.by === "ruling");
  const kept: Wanted[] = [];
  /** Requirement id → why what was wanted for it was given up when it was last tried, and how many were kept by then. */
  const stopped = new Map<string, Stop & { after: number }>();
  let current = look(start, requirements, positions);
  let plans = 0;

  /** Keeps all of them, or gives all of them up. */
  const attempt = async (added: Wanted[]): Promise<boolean> => {
    if (plans >= MAX_PLANS) {
      // What was tried before keeps what was said of it then.
      for (const { requirementId: id } of added) if (!stopped.has(id)) stopped.set(id, { note: NOT_TRIED, after: kept.length });
      return false;
    }
    plans += 1;
    const hints = hintsOf([...kept, ...added]);
    const after = look(await planWith(hints), withHints(requirements, hints, positions), positions);
    const stop = broken({ added, kept, requirements, positions, reference: first, before: current, after });
    if (!stop) {
      kept.push(...added);
      current = after;
    }
    for (const { requirementId: id } of added) {
      if (stop) stopped.set(id, { ...stop, after: kept.length });
      else stopped.delete(id);
    }
    return !stop;
  };

  for (const w of rulings) await attempt([w]);

  // A field may have become free since. With nothing kept in between, the plan would be the same one.
  for (let again = true; again; ) {
    again = false;
    for (const w of rulings) {
      const stop = stopped.get(w.requirementId);
      if (stop?.rule && stop.after < kept.length) again = (await attempt([w])) || again;
    }
  }

  // Rulings that each wait for the field of another hold only together: two that swap, or a longer ring.
  for (const ring of ringsIn(rulings, stopped)) await attempt(ring);

  const ruledOn = new Set([...confirmed, ...rulings.map((w) => w.position)]);
  for (const w of wanted) {
    if (w.by === "ruling") continue;
    // A hint neither takes a field that a person ruled on nor frees one.
    if (ruledOn.has(w.position) || current.deeds.some((d) => d.holder === w.requirementId && ruledOn.has(d.position))) stopped.set(w.requirementId, { note: RULED_ON, after: kept.length });
    else await attempt([w]);
  }
  return { hints: hintsOf(kept), givenUp: new Map([...stopped].map(([id, { note }]) => [id, note])) };
}

/**
 * The closed groups among rulings that were given up because a field is taken: each of a group waits, over the others, for
 * all the others, and none for anything else. In the order of their first items.
 */
function ringsIn(rulings: Wanted[], stopped: ReadonlyMap<string, Stop>): Wanted[][] {
  const waiting = new Map(rulings.filter((w) => stopped.get(w.requirementId)?.rule === "field taken").map((w) => [w.requirementId, [...stopped.get(w.requirementId)!.holders!]]));
  /** All that a ruling waits for; undefined when one of these waits for nothing that a ruling could move. */
  const reach = (id: string): Set<string> | undefined => {
    const found = new Set<string>();
    for (const open = [id]; open.length; ) {
      const next = waiting.get(open.pop()!);
      if (!next) return undefined;
      open.push(...next.filter((x) => !found.has(x)));
      for (const x of next) found.add(x);
    }
    return found;
  };
  const rings: Wanted[][] = [];
  const seen = new Set<string>();
  for (const { requirementId: id } of rulings) {
    const ring = seen.has(id) ? undefined : reach(id);
    if (!ring || ![...ring].every((x) => reach(x)?.has(id))) continue;
    for (const x of ring) seen.add(x);
    rings.push(rulings.filter((w) => ring.has(w.requirementId)));
  }
  return rings;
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
    // Nobody said this mode, and no flag explains it: the rules plan the step with more in it than before.
    const filled = !flagged && answers.every((a) => a.answer !== step.mode);
    const note = flagged ? "lowered by a judgment flag" : filled ? "the rules give this mode now that a requirement is filled here" : undefined;
    const outcome = answers.every((a) => a.answer === planned) ? "agreed" : "cautious";
    return [{ id: `mode:${step.id}`, kind: "mode", job: "mapFields", subject: step.id, answers, outcome, applied: step.mode, ...(note && { note }) }];
  });
}
