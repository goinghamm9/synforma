import type { DiscoveredState } from "../engine/explorer";
import { CONSENT_RE, needsJudgment } from "../planner/heuristic";
import type { ExecutionMode, Requirement, SemanticElement, Workflow, WorkflowStep } from "../types";
import { NEEDS_A_PERSON, type Wanted } from "./decide";
import type { Positions } from "./positions";
import { entriesIn, placementsIn, type Entry, type FieldMapping, type Placements } from "./readers";
import type { EnsembleItem, ItemAnswer } from "./types";

/** Putting decisions into a plan: wanted positions, the rules each must keep to, and step modes. */

/** requirement id → the position its field hint names. */
export type Hints = ReadonlyMap<string, string>;

/** Does a field ask for what only a person can know or answer for: a judgment by its name, or a box that attests something? */
const asksAPerson = (f: SemanticElement): boolean =>
  needsJudgment(f.name) || (["checkbox", "switch", "radio"].includes(f.role) && CONSENT_RE.test(`${f.name} ${f.description ?? ""}`));

/**
 * Requirements with the hints written the way RemotePlanner writes a model's mapping: the field's name becomes the field
 * hint. What is put into a field that asks for a judgment is a judgment: the rules read the flag from the hint as well.
 */
export function withHints(requirements: Requirement[], hints: Hints, positions: Positions): Requirement[] {
  return requirements.map((r) => {
    const field = positions.get(hints.get(r.id) ?? "")?.field;
    return r.kind === "field" && field ? { ...r, judgment: r.judgment || asksAPerson(field), expectation: { ...(r.expectation ?? { fieldHint: r.text }), fieldHint: field.name } } : r;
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
  entries: Entry[];
  /** The ids of the entries. */
  has: ReadonlySet<string>;
  placed: Placements;
}

export function look(plan: Workflow, requirements: Requirement[], positions: Positions): Planned {
  const entries = entriesIn(plan, requirements, positions);
  return { plan, entries, has: new Set(entries.map((e) => e.id)), placed: placementsIn(entries) };
}

/** The route a plan ends on. */
export const endOf = (plan: Workflow): string | undefined => plan.steps.at(-1)?.route;
/** Where a plan ends and with which control. */
const ending = ({ plan }: Planned) => JSON.stringify([endOf(plan), plan.steps.filter((s) => s.commit).map((s) => [s.screenId, s.actions.at(-1)?.target])]);
/** All that the commit step does. */
const commits = ({ plan }: Planned) => JSON.stringify(plan.steps.filter((s) => s.commit).map((s) => [s.requirementIds, s.actions]));

const ENDS_ELSEWHERE = "given up: it would change where the plan ends";
const HOLDS_ANOTHER = "given up: the field already holds another requirement";
const BRINGS_ANOTHER = "given up: a field that comes with it already holds another requirement";
const TURNED_ON = "given up: the plan turns the field on by itself";
const NEW_VALUE = "given up: it would add a value the rules did not enter";
const RULED_FOR_ANOTHER = "given up: a person ruled the field for another requirement";

/** Why something was given up. */
interface Stop {
  note: string;
  /** What would have to change before it is worth another try: these requirements move, or something is put at these positions. */
  holders?: ReadonlySet<string>;
  positions?: ReadonlySet<string>;
}

/**
 * What those that move meet at the fields the plan fills for them: another requirement, one that lost what was entered
 * for it, or a box that the plan turns on by itself (to reach a required field, or because the form ends with it).
 * What the plan of reference does in full is the rules' own affair. Undefined when nothing is in the way.
 */
function inTheWay(moving: ReadonlyMap<string, string>, reference: Planned, before: Planned, after: Planned): Stop | undefined {
  const at = new Map<string, Entry[]>();
  for (const e of after.entries) if (e.holder !== undefined || e.means === "switch") at.set(e.position, [...(at.get(e.position) ?? []), e]);
  const shared = [...at.values()].filter((held) => held.some((e) => e.holder !== held[0].holder || (e.means === "switch") !== (held[0].means === "switch")) && held.some((e) => !reference.has.has(e.id)));
  // A switch that is no longer turned on holds nothing any more: what it revealed has moved.
  const pushedOut = before.entries.filter((e) => e.holder !== undefined && e.means !== "switch" && !moving.has(e.holder) && !after.has.has(e.id));
  const met = [...shared.flat(), ...pushedOut];
  if (!met.length) return undefined;
  const holders = new Set(met.flatMap((e) => (e.holder === undefined || moving.has(e.holder) ? [] : [e.holder])));
  const wanted = new Set(moving.values());
  if (!pushedOut.length && shared.every((held) => new Set(held.flatMap((e) => e.holder ?? [])).size < 2)) return { note: TURNED_ON, holders };
  return { note: met.some((e) => wanted.has(e.position)) ? HOLDS_ANOTHER : BRINGS_ANOTHER, holders };
}

interface Trial {
  added: readonly Wanted[];
  kept: readonly Wanted[];
  requirements: Requirement[];
  /** Position → the requirements that a ruling asks it for and that are not there. */
  asked: ReadonlyMap<string, string>;
  reference: Planned;
  before: Planned;
  after: Planned;
}

/**
 * The first rule that the plan made with the `added` positions breaks. What the commit step fills and what a field holds
 * are compared with the plan before, because what was kept earlier may have changed it; all else with the plan of
 * reference. The rules that a person may set aside come last: nobody is asked about a position that no ruling can reach.
 */
function broken({ added, kept, requirements, asked, reference, before, after }: Trial): Stop | undefined {
  const all = [...kept, ...added];
  const byMembers = new Set(added.filter((w) => w.by === "members").map((w) => w.requirementId));
  const fresh = after.entries.filter((e) => !reference.has.has(e.id));

  if (all.some((w) => after.placed.get(w.requirementId)?.position !== w.position)) return { note: "the plan could not place it there" };
  if (ending(after) !== ending(reference)) return { note: ENDS_ELSEWHERE };
  const ruled = new Set(all.filter((w) => w.by === "ruling").map((w) => w.requirementId));
  const leaves = (r: Requirement) => reference.placed.has(r.id) && reference.placed.get(r.id)!.step.screenId !== after.placed.get(r.id)?.step.screenId;
  if (requirements.some((r) => r.judgment && !ruled.has(r.id) && leaves(r))) return { note: "given up: it would move a judgment requirement" };
  const met = inTheWay(new Map(added.map((w) => [w.requirementId, w.position])), reference, before, after);
  if (met) return met;
  if (fresh.some((e) => byMembers.has(e.holder ?? "") && asked.has(e.position))) return { note: RULED_FOR_ANOTHER };
  const values = fresh.filter((e) => e.means === "option" || e.means === "switch");
  if (values.length) return { note: NEW_VALUE, positions: new Set(values.map((e) => e.position)) };

  if (!byMembers.size) return undefined;
  if (commits(after) !== commits(before)) return { note: `${NEEDS_A_PERSON}it would change what the commit step fills` };
  const lessCare = (id: string) => reference.placed.has(id) && AUTOMATION[after.placed.get(id)!.step.mode] > AUTOMATION[reference.placed.get(id)!.step.mode];
  if ([...byMembers].some(lessCare)) return { note: `${NEEDS_A_PERSON}it would be filled with less care` };
  const judged = new Set(requirements.filter((r) => r.judgment).map((r) => r.id));
  if (fresh.some((e) => byMembers.has(e.holder ?? "") && !judged.has(e.holder!) && e.fields.some(asksAPerson))) return { note: `${NEEDS_A_PERSON}the field asks for a judgment` };
  return undefined;
}

/** Plans made to try positions in one mapping job. A reply can name a position for every requirement, and each plan reads the whole form again. */
const MAX_PLANS = 30;
/** One plan looks at every requirement with every field and every option. Beyond this many looks a job makes fewer plans: a count and not a time, so that the same input always gives the same plan. */
const MAX_LOOKS = 15_000_000;

/** How many plans a job may make to try positions. */
export function plansFor(requirements: Requirement[], states: DiscoveredState[]): number {
  const looks = requirements.length * states.flatMap((s) => s.page.fields).reduce((n, f) => n + 1 + (f.options?.length ?? 0), 0);
  return Math.max(1, Math.min(MAX_PLANS, Math.floor(MAX_LOOKS / Math.max(1, looks))));
}
const NOT_TRIED = "not tried: the job's planning limit was reached";

/**
 * Tries each wanted position on top of those kept before it, rulings first, so that none is lost to what the members
 * say. `planWith` lets the rules plan with some hints, held to the modes of the plan of reference. What breaks a rule is
 * given up alone, and the plan without it stands.
 *
 * A ruling that another requirement stopped is tried again once that one has moved, and together with the rulings for
 * those in its way: two that swap their fields hold in no other way. So what is said of an unmet ruling in the end is
 * true of the final plan, and a ruling that holds in no plan costs no other one.
 */
export async function follow(
  wanted: Wanted[],
  requirements: Requirement[],
  reference: Workflow,
  positions: Positions,
  planWith: (hints: Hints) => Promise<Workflow>,
  maxPlans = MAX_PLANS,
): Promise<{ hints: Hints; givenUp: Map<string, string> }> {
  const hintsOf = (list: Wanted[]): Hints => new Map(list.map((w) => [w.requirementId, w.position]));
  const first = look(reference, requirements, positions);
  // A plan that exists only because members placed its requirements would end on a form nobody chose.
  if (!first.placed.size) return { hints: new Map(), givenUp: new Map(wanted.map((w) => [w.requirementId, ENDS_ELSEWHERE])) };
  const rulings = wanted.filter((w) => w.by === "ruling");
  const kept: Wanted[] = [];
  /** Requirement id → why what was wanted for it was given up, and how many were kept by then. */
  const stopped = new Map<string, Stop & { after: number }>();
  let current = first;
  let plans = 0;

  /** Keeps all that is added, or says what stops it. */
  const attempt = async (added: Wanted[]): Promise<Stop | undefined> => {
    if (plans >= maxPlans) return { note: NOT_TRIED };
    plans += 1;
    const after = look(await planWith(hintsOf([...kept, ...added])), requirements, positions);
    const asked = new Map(rulings.filter((w) => stopped.has(w.requirementId)).map((w) => [w.position, w.requirementId]));
    const stop = broken({ added, kept, requirements, asked, reference: first, before: current, after });
    if (stop) return stop;
    kept.push(...added);
    for (const w of added) stopped.delete(w.requirementId);
    current = after;
    return undefined;
  };
  const alone = async (w: Wanted): Promise<boolean> => {
    const stop = await attempt([w]);
    if (stop) stopped.set(w.requirementId, { ...stop, after: kept.length });
    return !stop;
  };

  /** Is what stopped a ruling no longer as it was? */
  const changed = ({ requirementId }: Wanted): boolean => {
    const stop = stopped.get(requirementId);
    return stop !== undefined && kept.slice(stop.after).some((w) => stop.holders?.has(w.requirementId) || stop.positions?.has(w.position));
  };
  /** A ruling with those for all the requirements in its way; undefined when one of these has none that could move it. */
  const withThoseInItsWay = (w: Wanted): Wanted[] | undefined => {
    const group = new Map([[w.requirementId, w]]);
    for (const { requirementId } of group.values()) {
      for (const holder of stopped.get(requirementId)?.holders ?? []) {
        const ruling = rulings.find((x) => x.requirementId === holder);
        const stop = stopped.get(holder);
        if (!ruling || !(stop?.holders || stop?.positions)) return undefined;
        group.set(holder, ruling);
      }
    }
    // Two rulings for one field hold in no plan.
    return new Set([...group.values()].map((x) => x.position)).size === group.size ? [...group.values()] : undefined;
  };
  const together = new Set<string>();
  const settle = async (): Promise<void> => {
    for (let again = true; again; ) {
      again = false;
      for (const w of rulings) if (changed(w)) again = (await alone(w)) || again;
      if (again) continue;
      for (const w of rulings) {
        const group = stopped.get(w.requirementId)?.holders && withThoseInItsWay(w);
        if (!group || group.length < 2) continue;
        // In the order of the items, so that the same set is the same whichever of them it was found from.
        const members = rulings.filter((x) => group.includes(x));
        const key = JSON.stringify(members.map((x) => [x.requirementId, stopped.get(x.requirementId)?.after]));
        if (together.has(key)) continue;
        together.add(key);
        // Given up again, each keeps the reason it was given up for alone.
        if ((await attempt(members)) === undefined) {
          again = true;
          break;
        }
      }
    }
  };

  for (const w of rulings) await alone(w);
  await settle();
  for (const w of wanted) if (w.by === "members" && (await alone(w))) await settle();
  return { hints: hintsOf(kept), givenUp: new Map([...stopped].map(([id, { note }]) => [id, note])) };
}

/**
 * What else changes with a requirement that was moved, in words for a person: its date, an option or a switch that went
 * with it, and what the field it left takes now. No member named any of these.
 */
export function alsoChanged(requirementId: string, reference: Planned, final: Planned, positions: Positions): string[] {
  const own = (p: Planned) => p.entries.filter((e) => e.holder === requirementId);
  const [was, is] = [own(reference), own(final)];
  const datesOf = (list: Entry[]) => new Set(list.filter((e) => e.means === "date").map((e) => e.position));
  const [datesWere, dates] = [datesOf(was), datesOf(is)];
  const gone = was.filter((e) => !final.has.has(e.id) && !is.some((x) => x.position === e.position));
  const left = new Set(was.filter((e) => !final.has.has(e.id)).map((e) => e.place));
  return [
    ...new Set([
      ...[...dates].filter((p) => !datesWere.has(p)).map((p) => `its date goes into ${positions.label(p)}`),
      ...gone.flatMap((e) => {
        if (e.means === "date") return [`its date is no longer entered into ${positions.label(e.position)}`];
        if (e.means === "option") return [`"${e.value}" is no longer entered into ${positions.label(e.position)}`];
        return e.means === "switch" ? [`"${e.name}" is no longer turned on`] : [];
      }),
      ...final.entries.filter((e) => e.means === "default" && !reference.has.has(e.id) && left.has(e.place)).map((e) => `${positions.label(e.position)} takes its default value`),
    ]),
  ];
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
