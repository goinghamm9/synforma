import { CONSENT_RE, needsJudgment } from "../planner/heuristic";
import type { Action, Requirement, SemanticElement, Workflow, WorkflowStep } from "../types";
import type { Positions } from "./positions";

/**
 * Everything a plan does, as one list, and what of it may change when requirements are moved. Pure.
 *
 * Following a hint or a ruling makes the rules plan again, and the new plan can differ in more than was asked for: a date
 * beside the field, a switch in front of it, an option that is free again. So the list leaves nothing out, and what a
 * move may change is said in full: whatever is not said here stops the move. Every rule and every note reads this list.
 */

/**
 * What an action is to the requirements. `default` is the value of a required field nobody asks for. `option` is a fixed
 * value, in most cases an option that a requirement's text names. `switch` turns a control that holds a value, for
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
  action: Action;
  /** The requirement it is done for. What turns a switch on is done for the field it brings up. */
  holder?: string;
  step: WorkflowStep;
}

/** A plan with the list of what it does. */
export interface Planned {
  plan: Workflow;
  deeds: Deed[];
  /** Requirement id → what fills it, for the requirements the plan places. */
  placed: ReadonlyMap<string, Deed>;
}

/** An option as the rules look for it in a requirement's text. */
const names = (text: string, option: string): boolean => new RegExp(`\\b${option.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`, "i").test(text);

/**
 * Does expanding a control only show more? It must be a tab, or something that itself says whether it is expanded, and in
 * no state may it hold a value or commit. A button that says nothing of the kind may be a toggle.
 */
const onlyOpens = (shown: SemanticElement[]): boolean => shown.length > 0 && shown.every((e) => (e.role === "tab" || e.expanded !== undefined) && e.checked === undefined && !e.commit);

export function look(plan: Workflow, requirements: Requirement[], positions: Positions): Planned {
  const entered = new Map(requirements.flatMap((r) => (["value", "date"] as const).map((means) => [means === "value" ? `{{req:${r.id}}}` : `{{req:${r.id}:date}}`, { means, holder: r.id }] as const)));
  const meaning = ({ kind, target, value }: Action, { screenId }: WorkflowStep, isField: boolean): { means: Means; holder?: string } => {
    const own = value === undefined ? undefined : entered.get(value);
    if (own && isField) return own;
    if (kind === "check") return { means: /^\{\{field:/.test(value ?? "") ? "default" : "switch" };
    if ((kind === "type" || kind === "select") && isField) {
      if (/^\{\{field:/.test(value ?? "")) return { means: "default" };
      return { means: "option", holder: kind === "select" ? requirements.find((r) => names(r.text, value ?? ""))?.id : undefined };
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
        ...meaning(action, step, hit !== undefined),
        id: JSON.stringify([step.route, step.screenId, step.index, action.kind, control, action.value, action.url]),
        place: JSON.stringify([step.screenId, control]),
        position: hit?.position ?? `${step.route}::${control}`,
        fields: hit?.fields ?? [],
        action,
        step,
      };
    });
    // The rules bring a field up right before they fill it.
    return list.map((d, i) => (d.means === "switch" && list[i + 1]?.means !== "switch" ? { ...d, holder: list[i + 1]?.holder } : d));
  });
  const placed = new Map<string, Deed>();
  for (const d of deeds) if (d.means === "value" && !placed.has(d.holder!)) placed.set(d.holder!, d);
  return { plan, deeds, placed };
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

/** What a plan does for one requirement in the one field that is its own. */
const isOwn = (d: Deed, holder?: string): boolean => (d.means === "value" || d.means === "date") && (holder === undefined || d.holder === holder);

/** A default only where the form asks for a value. */
const isRequiredDefault = (d: Deed): boolean => d.means === "default" && d.fields.some((f) => f.required);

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
const REORDERS = "given up: it would change the order of what the plan does";

function inWords(d: Deed, positions: Positions): string {
  const label = d.fields.length ? positions.label(d.position) : (d.action.targetName ?? d.action.label);
  if (d.means === "switch") return `${label} would be switched on`;
  if (d.means === "option") return `${label} would be set to ${d.action.value}`;
  return d.means === "other" || d.means === "opening" ? d.action.label : `${label} would be filled`;
}

/**
 * Rules 4 and 7: what stands in the way of moving these requirements, or what else the plan does then. Undefined when the
 * two plans differ only in this:
 * - a requirement that moves is entered where it goes, and no longer where it was; its date likewise;
 * - a required field that it left takes a default, and the default of the one it takes is gone;
 * - what only opens a part of the screen is done, or is no longer done.
 */
export function refusal(moving: ReadonlySet<string>, before: Planned, after: Planned, positions: Positions): Refusal | undefined {
  const [added, removed] = [minus(after.deeds, before.deeds), minus(before.deeds, after.deeds)];
  const moves = (d: Deed) => d.holder !== undefined && moving.has(d.holder);

  // One requirement a field. A group that changes places is no obstacle to itself.
  // But an option stays its requirement's when that one moves: its text still names it.
  const inTheWayOf = (d: Deed): Deed[] => [...after.deeds, ...removed.filter((x) => !moves(x) || x.means === "option")].filter((x) => x.place === d.place && x.holder !== undefined && x.holder !== d.holder);
  for (const means of ["value", "date", "switch"] as const) {
    const met = added.filter((d) => d.means === means).flatMap(inTheWayOf);
    if (met.length) return { rule: "field taken", note: TAKEN[means]!, holders: new Set(met.map((d) => d.holder!).filter((id) => !moving.has(id))) };
  }

  /** Entered once: the value where the requirement goes, and the date on the same step. */
  const isMove = (d: Deed): boolean => {
    if (!moves(d) || !isOwn(d)) return false;
    const goesTo = after.placed.get(d.holder!);
    return d.means === "value" ? d === goesTo : d.step === goesTo?.step && d === after.deeds.find((x) => x.means === "date" && x.holder === d.holder);
  };
  const taken = new Set(added.filter(isMove).map((d) => d.place));
  const left = new Set(removed.filter((d) => moves(d) && d.means === "value").map((d) => d.place));
  const stop = (note: string, d: Deed): Refusal => ({ rule: "changes more", note: `${note}: ${inWords(d, positions)}`, holders: new Set() });
  // Of its own, all that the plan has counts: it may be in no second field, nor stay where it was.
  const extra = [...added, ...after.deeds.filter((d) => moves(d) && isOwn(d))].find((d) => !isMove(d) && d.means !== "opening" && !(isRequiredDefault(d) && left.has(d.place)));
  if (extra) return stop(ADDS, extra);
  // An option that was entered for the requirement gives way to the requirement itself. Any other was met above.
  const gone = removed.find((d) => !(moves(d) && (isOwn(d) || (d.means === "option" && taken.has(d.place)))) && d.means !== "opening" && !(d.means === "default" && taken.has(d.place)));
  if (gone) return { ...stop(DROPS, gone), note: gone.holder !== undefined && !moves(gone) ? TAKEN.value! : `${DROPS}: ${gone.action.label}` };
  // What brings a field up comes right before the first field that needs it, which may be another one now.
  const rest = (all: Deed[], changed: Deed[]) => JSON.stringify(all.filter((d) => !changed.includes(d) && d.means !== "opening" && d.means !== "switch").map((d) => d.id));
  if (rest(before.deeds, removed) !== rest(after.deeds, added)) return { rule: "changes more", note: REORDERS, holders: new Set() };
  return undefined;
}

/** What else changed with a requirement that was moved, in words for a person: no member named any of it. */
export function alsoChanged(requirementId: string, reference: Planned, final: Planned, positions: Positions): string[] {
  const own = (p: Planned, means: Means) => p.deeds.filter((d) => d.means === means && d.holder === requirementId);
  const [dateWas, dateIs] = [own(reference, "date")[0], own(final, "date")[0]];
  const left = new Set(own(reference, "value").map((d) => d.place));
  const known = new Set(reference.deeds.map((d) => d.id));
  return [
    ...(dateIs && dateIs.place !== dateWas?.place ? [`its date goes into ${positions.label(dateIs.position)}`] : []),
    ...(dateWas && !dateIs ? ["its date is no longer entered"] : []),
    ...final.deeds.filter((d) => isRequiredDefault(d) && !known.has(d.id) && left.has(d.place)).map((d) => `${positions.label(d.position)} is required and now takes a default`),
  ];
}

/**
 * Does a field ask for what only a person can know or answer for: a judgment, by its name or the group it stands in, or a
 * box whose words are a consent or a statement? A box has its group in its description.
 */
export function asksAPerson(f: SemanticElement): boolean {
  const isBox = f.role === "checkbox" || f.role === "switch";
  const words = isBox ? `${f.name} ${f.description ?? ""}` : f.name;
  return needsJudgment(`${words} ${f.region ?? ""}`) || (isBox && CONSENT_RE.test(words));
}

/** Does a plan put a requirement into such a field? */
export const fillsAPersonsField = (p: Planned, requirementId: string): boolean => p.deeds.some((d) => isOwn(d, requirementId) && d.fields.some(asksAPerson));
