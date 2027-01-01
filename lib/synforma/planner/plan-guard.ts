import type { Action, ExecutionMode, Requirement, SemanticElement, Workflow, WorkflowStep } from "../types";
import { asksForJudgment, CONSENT_RE, hintedAt, isStatement, requirementFieldScore } from "./heuristic";
import type { Positions } from "./positions";

/**
 * What may change in a plan when somebody other than the rules says where a requirement goes: the one guard of the
 * single-model planner (./remote.ts) and of the planning ensemble. Everything a plan does, as one list, and what of it
 * may change when requirements are moved. Pure, and it does not know who wants the move.
 *
 * Moving a requirement makes the rules plan again, and the new plan can differ in more than was asked for: a date
 * beside the field, a switch in front of it, an option that is free again. So the list leaves nothing out, and what a
 * move may change is said in full: whatever is not said here stops the move. Every rule and every note reads this list.
 */

/**
 * What an action is to the requirements. `value` enters a requirement; where that one is a judgment it is a question to the
 * person, and there can be several. `default` is the value of a required field nobody asks for. `option` is a fixed value,
 * in most cases an option that a requirement's text names. `switch` turns a control that holds a value, for
 * whatever reason. `opening` shows more of the screen and holds no value. `other` is all the rest.
 */
type Means = "value" | "date" | "option" | "default" | "switch" | "opening" | "other";

/** One action of a plan. */
export interface Deed {
  means: Means;
  /** The same in another plan of the form that does the same there. */
  id: string;
  /** The field itself: its screen and its key. Rows have keys of their own. */
  place: string;
  /** What the table calls the field; for a control that is none, something no field has. */
  position: string;
  /** The field as the states of the step's screen show it; empty for a control that is none. */
  fields: SemanticElement[];
  /** The heading of the page in each of these states. */
  headings: string[];
  /** Where the field stands among those of its route. */
  nth: number;
  action: Action;
  /** The requirement it is done for. What turns a switch on is done for the field it brings up. */
  holder?: string;
  step: WorkflowStep;
}

/** A plan with the list of what it does. */
export interface Planned {
  plan: Workflow;
  deeds: Deed[];
  /** Requirement id → the entry in the field it is placed in. A judgment requirement can be asked about in others as well. */
  placed: ReadonlyMap<string, Deed>;
  /** Those that are placed nowhere: the rules only ask about them, and any one of these fields stands for them. */
  onlyAsked: ReadonlySet<string>;
}

/** requirement id → the position its field hint names. */
export type Hints = ReadonlyMap<string, string>;

/** Requirements with the hints written the way RemotePlanner writes a model's mapping: the field's name becomes the field hint, and the field is named exactly. */
export function withHints(requirements: Requirement[], hints: Hints, positions: Positions): Requirement[] {
  return requirements.map((r) => {
    const hit = positions.get(hints.get(r.id) ?? "");
    return r.kind === "field" && hit ? hintedAt(r, hit.field, hit.state.route) : r;
  });
}

/** An option as the rules look for it in a requirement's text. */
const names = (text: string, option: string): boolean => new RegExp(`\\b${option.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`, "i").test(text);

/**
 * Does expanding a control only show more? It must be a tab, or a button that itself says whether it is expanded, and in
 * no state may it hold a value or commit. A button that says nothing of the kind may be a toggle.
 */
const onlyOpens = (shown: SemanticElement[]): boolean => shown.length > 0 && shown.every((e) => (e.role === "tab" || (e.role === "button" && e.expanded !== undefined)) && e.checked === undefined && !e.commit);

/**
 * Of all the entries of a requirement, the one in the field the rules placed it in: on the step that says it has the
 * requirement, in the field that fits best. But where a hint names a position that has an entry, that entry is meant.
 */
function placeOf(r: Requirement, entries: Deed[], wanted: string | undefined): Deed | undefined {
  const there = [entries.filter((d) => d.position === wanted), entries.filter((d) => d.step.requirementIds.includes(r.id)), entries].find((list) => list.length) ?? [];
  const fit = (d: Deed) => Math.max(...d.fields.map((f) => requirementFieldScore(r, f)));
  if (there.length < 2) return there[0];
  return there.map((d) => ({ d, fit: fit(d) })).reduce((best, x) => (x.fit > best.fit || (x.fit === best.fit && x.d.nth < best.d.nth) ? x : best)).d;
}

/** `requirements` are those of every kind that the plan was made from, and `hints` the hints that were written into them. */
export function look(plan: Workflow, requirements: Requirement[], positions: Positions, hints: Hints = new Map()): Planned {
  const entered = new Map(requirements.flatMap((r) => (["value", "date"] as const).map((means) => [means === "value" ? `{{req:${r.id}}}` : `{{req:${r.id}:date}}`, { means, holder: r.id }] as const)));
  // The rules take options from the text of a field requirement only.
  const naming = requirements.filter((r) => r.kind === "field");
  const meaning = ({ kind, target, value }: Action, { screenId }: WorkflowStep, fields: SemanticElement[]): { means: Means; holder?: string } => {
    const isField = fields.length > 0;
    const own = value === undefined ? undefined : entered.get(value);
    if (own && isField) return own;
    // A statement that the form requires is ticked like any other required field nobody asks for.
    if (kind === "check") return { means: /^\{\{field:/.test(value ?? "") || (value === "true" && fields.some((f) => f.required && isStatement(f))) ? "default" : "switch" };
    if ((kind === "type" || kind === "select") && isField) {
      if (/^\{\{field:/.test(value ?? "")) return { means: "default" };
      return { means: "option", holder: kind === "select" ? naming.find((r) => names(r.text, value ?? ""))?.id : undefined };
    }
    const shown = positions.controls(screenId, target);
    if (kind === "expand") return { means: !isField && onlyOpens(shown) ? "opening" : "switch" };
    return { means: (kind === "click" || kind === "press") && (isField || shown.some((e) => e.checked !== undefined)) ? "switch" : "other" };
  };
  const deeds = plan.steps.flatMap((step) => {
    const list = step.actions.map((action): Deed => {
      const hit = positions.at(step.route, action.target, step.screenId);
      const control = action.target ?? action.targetName;
      return {
        ...meaning(action, step, hit?.fields ?? []),
        id: JSON.stringify([step.route, step.screenId, step.index, action.kind, control, action.value, action.url]),
        place: JSON.stringify([step.screenId, control]),
        position: hit?.position ?? `${step.route}::${control}`,
        fields: hit?.fields ?? [],
        headings: hit?.headings ?? [],
        nth: hit?.nth ?? -1,
        action,
        step,
      };
    });
    // The rules bring a field up right before they fill it.
    return list.map((d, i) => (d.means === "switch" && list[i + 1]?.means !== "switch" ? { ...d, holder: list[i + 1]?.holder } : d));
  });
  const placed = new Map<string, Deed>();
  const onlyAsked = new Set<string>();
  for (const r of withHints(requirements, hints, positions)) {
    const place = placeOf(r, deeds.filter((d) => d.means === "value" && d.holder === r.id), hints.get(r.id));
    if (!place) continue;
    placed.set(r.id, place);
    if (place.position !== hints.get(r.id) && !place.step.requirementIds.includes(r.id)) onlyAsked.add(r.id);
  }
  return { plan, deeds, placed, onlyAsked };
}

/** What `list` has and `other` has not. Something done twice is there twice. */
function minus(list: Deed[], other: Deed[]): Deed[] {
  const counts = new Map<string, number>();
  for (const { id } of other) counts.set(id, (counts.get(id) ?? 0) + 1);
  return list.filter(({ id }) => {
    const n = counts.get(id) ?? 0;
    counts.set(id, n - 1);
    return n <= 0;
  });
}

/** The value or the date of a requirement. */
const isOwn = (d: Deed, holder?: string): boolean => (d.means === "value" || d.means === "date") && (holder === undefined || d.holder === holder);

/** In a field that the form asks a value for. */
const isRequired = (d: Deed): boolean => d.fields.some((f) => f.required);
const isRequiredDefault = (d: Deed): boolean => d.means === "default" && isRequired(d);

/** Why a move is refused. */
export interface Refusal {
  rule: "field taken" | "changes more";
  note: string;
  /** The requirements that hold the fields the move needs. */
  holders: ReadonlySet<string>;
}

const TAKEN: Partial<Record<Means, string>> = {
  value: "given up: the field already holds another requirement",
  date: "given up: the date field beside it already holds another requirement",
  switch: "given up: the switch in front of it holds another requirement",
};
const ADDS = "given up: it would add a value the rules did not enter";
const DROPS = "given up: it would take away what the rules do";
const TURNED = "given up: the rules turn this control on for something else";
const REORDERS = "given up: it would change the order of what the plan does";

/** Words for the field that something is entered in, or for the control that is none. */
const nameOf = (d: Deed, positions: Positions) => (d.fields.length ? positions.labelAt(d.step.route, d.action.target, d.step.screenId) : (d.action.targetName ?? d.action.label));
const numberOf = (requirementId: string) => requirementId.replace("r", "");

function inWords(d: Deed, positions: Positions, asks: boolean): string {
  const label = nameOf(d, positions);
  if (asks) return `${label} would be asked for requirement ${numberOf(d.holder!)}`;
  if (d.means === "switch" || (d.action.kind === "check" && d.action.value === "true")) return `${label} would be switched on`;
  if (d.means === "option") return `${label} would be set to ${d.action.value}`;
  return d.means === "other" || d.means === "opening" ? d.action.label : `${label} would be filled`;
}

/**
 * Rules 4 and 7: what stands in the way of moving these requirements, or what else the plan does then. Undefined when the
 * two plans differ only in this:
 * - a requirement that moves is entered where it goes, and no longer where it was; its date likewise. But not in a control
 *   that the plan turns on besides;
 * - one that is a judgment is asked about wherever the rules now ask, as long as no other requirement has the field;
 * - a required field that it left takes a default or the question of another judgment, and the default of the one it
 *   takes is gone;
 * - what only opens a part of the screen is done, or is no longer done;
 * - a switch that was turned on only to reach the field it left is no longer turned on. Turning one is not on this list,
 *   unless the plan of reference turns it on too: then an earlier move had made it idle.
 */
export function refusal(moving: ReadonlySet<string>, judged: ReadonlySet<string>, reference: Planned, before: Planned, after: Planned, positions: Positions): Refusal | undefined {
  const [added, removed] = [minus(after.deeds, before.deeds), minus(before.deeds, after.deeds)];
  const moves = (d: Deed) => d.holder !== undefined && moving.has(d.holder);

  // One requirement a field. A group that changes places is no obstacle to itself.
  // But an option stays its requirement's when that one moves: its text still names it. So does a field that a judgment is
  // asked about in besides its own: moving it does not free that one for the next.
  const isItsPlace = (d: Deed, p: Planned) => p.placed.get(d.holder!) === d;
  const staysIts = (x: Deed, d: Deed) => x.means === "option" || (x.means === "value" && !isItsPlace(x, before) && moves(d) && isItsPlace(d, after));
  const inTheWayOf = (d: Deed): Deed[] => [...after.deeds, ...removed.filter((x) => !moves(x) || staysIts(x, d))].filter((x) => x.place === d.place && x.holder !== undefined && x.holder !== d.holder);
  for (const means of ["value", "date", "switch"] as const) {
    const met = added.filter((d) => d.means === means).flatMap(inTheWayOf);
    if (met.length) return { rule: "field taken", note: TAKEN[means]!, holders: new Set(met.map((d) => d.holder!).filter((id) => !moving.has(id))) };
  }

  // A switch or a box that holds a requirement is set to that requirement's value and turned on for nothing besides. So where
  // the plan fills something behind it, the requirement may leave that out of reach.
  const isNeeded = (d: Deed) => after.deeds.some((x) => x !== d && ((x.place === d.place && x.means === "switch") || (d.action.kind === "check" && x.step.screenId === d.step.screenId && positions.isBehind(d.step.screenId, d.action.target, x.action.target))));
  const onTop = added.find((d) => moves(d) && isOwn(d) && isNeeded(d));
  if (onTop) return { rule: "changes more", note: `${TURNED}: ${nameOf(onTop, positions)}`, holders: new Set() };

  /** The value where the requirement goes, once unless it is a question, and the date on the same step. */
  const isMove = (d: Deed): boolean => {
    if (!moves(d) || !isOwn(d)) return false;
    const goesTo = after.placed.get(d.holder!);
    return d.means === "value" ? d === goesTo || judged.has(d.holder!) : d.step === goesTo?.step && d === after.deeds.find((x) => x.means === "date" && x.holder === d.holder);
  };
  const taken = new Set(added.filter(isMove).map((d) => d.place));
  const left = new Set(removed.filter((d) => moves(d) && d.means === "value").map((d) => d.place));
  /** Put to the person for a requirement that stays where it is. */
  const isQuestion = (d: Deed) => d.means === "value" && !moves(d) && judged.has(d.holder!);
  const stop = (note: string, d: Deed): Refusal => ({ rule: "changes more", note: `${note}: ${inWords(d, positions, isQuestion(d))}`, holders: new Set() });
  // Of its own, all that the plan has counts: it may be in no second field, nor stay where it was.
  const isBack = (d: Deed) => d.means === "switch" && reference.deeds.some((x) => x.id === d.id);
  const extra = [...added, ...after.deeds.filter((d) => moves(d) && isOwn(d))].find((d) => !isMove(d) && d.means !== "opening" && !isBack(d) && !(left.has(d.place) && (isRequiredDefault(d) || (isQuestion(d) && isRequired(d)))));
  if (extra) return stop(ADDS, extra);
  const isIdle = (d: Deed): boolean => {
    const reached = d.means === "switch" && (d.action.kind === "check" || d.action.kind === "expand") ? before.deeds[before.deeds.indexOf(d) + 1] : undefined;
    return reached !== undefined && moves(reached) && isOwn(reached) && removed.includes(reached);
  };
  // An option that was entered for the requirement gives way to the requirement itself. Any other was met above.
  const gone = removed.find((d) => !(moves(d) && (isOwn(d) || (d.means === "option" && taken.has(d.place)))) && d.means !== "opening" && !isIdle(d) && !(d.means === "default" && taken.has(d.place)));
  if (gone && isQuestion(gone)) return { ...stop(DROPS, gone), note: `${DROPS}: ${nameOf(gone, positions)} would no longer be asked for requirement ${numberOf(gone.holder!)}` };
  if (gone) return { ...stop(DROPS, gone), note: gone.holder !== undefined && !moves(gone) ? TAKEN.value! : `${DROPS}: ${gone.action.label}` };
  // What brings a field up comes right before the first field that needs it, which may be another one now.
  // And where a judgment that moves is still asked about, the rules ask in another turn.
  const rest = (all: Deed[], changed: Deed[]) => JSON.stringify(all.filter((d) => !changed.includes(d) && !(moves(d) && isOwn(d)) && d.means !== "opening" && d.means !== "switch").map((d) => d.id));
  if (rest(before.deeds, removed) !== rest(after.deeds, added)) return { rule: "changes more", note: REORDERS, holders: new Set() };
  return undefined;
}

/**
 * What else changed for a requirement when this one or another was moved or flagged, in words for a person: no member named
 * any of it.
 */
export function alsoChanged(requirementId: string, reference: Planned, final: Planned, positions: Positions): string[] {
  const own = (p: Planned, means: Means) => p.deeds.filter((d) => d.means === means && d.holder === requirementId);
  const places = (deeds: Deed[]) => new Set(deeds.map((d) => d.place));
  const labels = (deeds: Deed[]) => [...new Set(deeds.map((d) => nameOf(d, positions)))].join(", ");
  /** Where the rules placed a requirement, not one of the fields they only ask about it in. */
  const isItsPlace = (d: Deed, p: Planned) => !p.onlyAsked.has(d.holder!) && p.placed.get(d.holder!) === d;
  const besides = (p: Planned) => own(p, "value").filter((d) => !isItsPlace(d, p));

  const [dateWas, dateIs] = [own(reference, "date")[0], own(final, "date")[0]];
  const [asked, has] = [places(besides(reference)), places(own(final, "value"))];
  const alsoAsked = besides(final).filter((d) => !asked.has(d.place));
  const notAsked = besides(reference).filter((d) => !has.has(d.place));
  const left = places(own(reference, "value").filter((d) => !has.has(d.place)));
  const known = new Set(reference.deeds.map((d) => d.id));
  const used = places(final.deeds);
  const idle = own(reference, "switch").filter((d) => !used.has(d.place));
  const inItsPlace = final.deeds.filter((d) => isRequired(d) && !known.has(d.id) && left.has(d.place));
  return [
    ...(dateIs && dateIs.place !== dateWas?.place ? [`its date goes into ${nameOf(dateIs, positions)}`] : []),
    ...(dateWas && !dateIs ? ["its date is no longer entered"] : []),
    ...(idle.length ? [`${labels(idle)} is no longer switched on`] : []),
    ...(alsoAsked.length ? [`also asked in ${labels(alsoAsked)}`] : []),
    ...(notAsked.length ? [`no longer asked in ${labels(notAsked)}`] : []),
    ...inItsPlace.flatMap((d) => {
      const label = `${nameOf(d, positions)} is required and`;
      if (d.means === "default") return [`${label} now takes a default`];
      // One that was moved here itself has an item of its own that says so.
      return d.means === "value" && !isItsPlace(d, final) ? [`${label} is now asked for requirement ${numberOf(d.holder!)}`] : [];
    }),
  ];
}

/**
 * Does a field ask for what only a person can know or answer for: a judgment, as the runner reads it (`asksForJudgment`),
 * or a box whose words are a consent or a statement? A box has its group in its description.
 */
const asksAPerson = (f: SemanticElement): boolean =>
  asksForJudgment(f) || ((f.role === "checkbox" || f.role === "switch") && CONSENT_RE.test(`${f.name} ${f.description ?? ""}`));

/** Does a plan put a requirement into such a field? */
export const fillsAPersonsField = (p: Planned, requirementId: string): boolean => p.deeds.some((d) => isOwn(d, requirementId) && d.fields.some((f) => asksAPerson(f)));

/** The same of a position: a person who rules a requirement there makes it a judgment requirement. */
export const isAPersons = (position: string | undefined, positions: Positions): boolean => positions.shownAt(position).some(({ field }) => asksAPerson(field));

/** How much each mode automates. */
export const AUTOMATION: Record<ExecutionMode, number> = { guide: 0, assist: 1, act: 2 };

/** The step of another plan of the same form that stands in the same place. */
export const counterpart = (step: WorkflowStep, steps: WorkflowStep[]) => steps.find((x) => x.screenId === step.screenId && x.index === step.index && !x.commit);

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

export const ENDS_ELSEWHERE = "given up: it would change where the plan ends";
/** How the note of something only a person may allow begins. */
export const NEEDS_A_PERSON = "needs a person: ";

/** One requirement placed at a position, on top of others. */
export interface Placement {
  /** Requirement id → position: what is placed now, in most cases one, and what was before and holds. */
  added: Hints;
  kept: Hints;
  /** Those of them that a person placed there. */
  byPerson: ReadonlySet<string>;
  /** Of every kind, as the plans were made from them. */
  requirements: Requirement[];
  positions: Positions;
  /** What the rules plan alone; the plan with what is kept; the plan with all of it. All held to the modes of the first. */
  reference: Planned;
  before: Planned;
  after: Planned;
}

/** Why a placement is given up. */
export type Stop = {
  note: string;
  /** Of a move that the commit step would show: which way the requirement goes. Absent when something else there would change. */
  commitStep?: "onto" | "off" | "within";
} & Partial<Refusal>;

/**
 * The first rule that a plan breaks, or none. Those that bind a person too come first, so that nobody is asked about a
 * place that no person's word can reach. The others begin with NEEDS_A_PERSON.
 */
export function brokenBy({ added, kept, byPerson, requirements, positions, reference, before, after }: Placement): Stop | undefined {
  const all = new Map([...kept, ...added]);
  if ([...all].some(([id, position]) => after.placed.get(id)?.position !== position)) return { note: "the plan could not place it there" };
  if (ending(after) !== ending(reference)) return { note: ENDS_ELSEWHERE };
  const screenOf = (p: Planned, id: string) => p.placed.get(id)?.step.screenId;
  // While its field still holds it, a judgment has not left: it is asked about in one more field, which may fit it better.
  // And one that is only asked about leaves when another requirement takes the field. Both are told below.
  const isHeld = (id: string) => after.deeds.some((d) => d.place === reference.placed.get(id)?.place && d.holder !== undefined && (d.holder !== id || d.means === "value"));
  const placedByPerson = (id: string) => all.has(id) && byPerson.has(id);
  if (requirements.some((r) => r.judgment && !placedByPerson(r.id) && reference.placed.has(r.id) && screenOf(reference, r.id) !== screenOf(after, r.id) && !isHeld(r.id))) return { note: "given up: it would move a judgment requirement" };
  const judged = new Set(requirements.filter((r) => r.judgment || (placedByPerson(r.id) && isAPersons(all.get(r.id), positions))).map((r) => r.id));
  const refused = refusal(new Set(added.keys()), judged, reference, before, after, positions);
  if (refused) return refused;

  const alone = [...added.keys()].filter((id) => !byPerson.has(id));
  if (!alone.length) return undefined;
  if (commits(after) !== commits(before)) {
    const ways = alone.flatMap((id) => {
      const [was, is] = [before, after].map((p) => Boolean(p.placed.get(id)?.step.commit));
      return was && is ? ["within" as const] : is ? ["onto" as const] : was ? ["off" as const] : [];
    });
    return { note: `${NEEDS_A_PERSON}it would change what the commit step fills`, ...(ways.length && { commitStep: ways[0] }) };
  }
  const automates = (p: Planned, id: string) => AUTOMATION[p.placed.get(id)!.step.mode];
  // The plan before, because a person may just have made the step theirs. It never automates more than the plan of reference.
  const lessCare = (id: string) => before.placed.has(id) && automates(after, id) > automates(before, id);
  if (alone.some(lessCare)) return { note: `${NEEDS_A_PERSON}it would be filled with less care` };
  if (alone.some((id) => fillsAPersonsField(after, id))) return { note: `${NEEDS_A_PERSON}the field asks for a judgment` };
  return undefined;
}
