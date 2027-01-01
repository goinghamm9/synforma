import { slug } from "../interaction/text";
import { asksForJudgment, judgmentAnsweredBy, sectionsOf } from "../planner/heuristic";
import type { PageModel, Requirement, SemanticElement, Workflow } from "../types";
import { wordsOf } from "./judgment";

/**
 * Choices an application builds from tabs or toggle buttons instead of a field, read as one field each; and which fields
 * of a screen ask for a judgment, for whoever reads the screen outside a run.
 */

export interface Choice {
  field: SemanticElement;
  members: SemanticElement[];
  requirements: Requirement[];
}

/** A field known by its name only. */
export const asField = (name: string, role: SemanticElement["role"] = "textbox", key = ""): SemanticElement => ({ key, name, role, visible: true, path: [] });

export const isAcceptedValue = (r: Requirement, name: string) => Boolean(r.judgment && r.expectation?.acceptedValues?.some((v) => wordsOf(v).join(" ") === wordsOf(name).join(" ")));

/** What stands around a value in the name of a control that sets it. */
const CHOOSING = new Set("choose select pick set mark as to is use elegir seleccionar escoger marcar como poner usar".split(" "));
/**
 * The same for a control that is not one of a group: the name may say that it sets the value ("Mark as Approved"), for what
 * ("Status: Approved"), and how many have it ("Approved (3)"). "Approved requests" is a list.
 */
export function choosesValue(r: Requirement, name: string): boolean {
  const words = wordsOf(name.replace(/^[^:]*:\s*(?=\S)/, "")).filter((w) => !/^\d+$/.test(w));
  const from = words.findIndex((w) => !CHOOSING.has(w));
  return from >= 0 && isAcceptedValue(r, words.slice(from).join(" "));
}

/** The tabs, or the toggle buttons, that stand in one place with this one. */
export const besides = (a: SemanticElement, on: PageModel) => on.actions.filter((x) => x.role === a.role && (x.role === "tab" || x.pressed !== undefined) && x.dialogName === a.dialogName && x.region === a.region);
const choiceName = (members: SemanticElement[]) => members[0].region ?? members.map((m) => m.name).join(" or ");
export const choiceKey = (members: SemanticElement[]) => `choice:${members[0].role}:${slug(choiceName(members))}`;

/**
 * Judgment fields built from tabs or toggle buttons: a group of them in one place whose section asks for what a flagged
 * requirement asks for or has a judgment word of its own, or of which one is a value that requirement accepts. Each is
 * read as one field with choices. The screen's own heading is no name of a group, and tabs with panels of their own are parts
 * of the screen, whatever stands above them. `doubtful`: keys that count as well.
 */
export function choicesOf(on: PageModel, requirements: Requirement[], doubtful: ReadonlySet<string> = new Set()): Choice[] {
  const groups = on.actions.filter((a) => (a.role === "tab" || a.pressed !== undefined) && besides(a, on)[0] === a).map((a) => besides(a, on));
  return groups.flatMap((members) => {
    const [{ region, role, dialogName }] = members;
    const field: SemanticElement = { ...asField(choiceName(members), "radio", choiceKey(members)), region, dialogName, inForm: members.some((m) => m.inForm), options: members.map((m) => m.name), disabledOptions: members.filter((m) => m.disabled).map((m) => m.name), value: members.find((m) => (role === "tab" ? m.expanded : m.pressed))?.name ?? "" };
    const named = region !== undefined && sectionsOf(members[0]).includes(region) && !members.some((m) => m.panel);
    const asked = requirements.filter((r) => members.some((m) => isAcceptedValue(r, m.name)) || (named && judgmentAnsweredBy([r], field).length > 0));
    const byItself = named && asksForJudgment({ ...field, name: "" });
    return members.length > 1 && (asked.length || byItself || doubtful.has(field.key)) ? [{ field, members, requirements: asked }] : [];
  });
}

/**
 * For every control of a screen that is one choice of several, or holds a value by being pressed or ticked: the field it
 * stands for. Where somebody points is recorded under that name, because the choice itself can be their answer.
 */
export function choiceFieldsOf(page: PageModel, requirements: Requirement[]): Map<string, { key: string; name: string }> {
  const judged = choicesOf(page, requirements).flatMap((c) => c.members.map((m) => [m.key, { key: c.field.key, name: c.field.name }] as const));
  const held = page.elements.filter((e) => e.pressed !== undefined || e.role === "option" || (e.role === "menuitem" && e.checked !== undefined)).map((e) => [e.key, { key: `choice:${e.role}:${slug(e.region ?? "")}`, name: e.region ?? "a choice" }] as const);
  return new Map([...held, ...judged]);
}

/** The fields of a screen that ask for a judgment: by what they ask, by their own words, or because the plan fills them for a flagged requirement. */
export function judgmentFieldsOn(page: PageModel, requirements: Requirement[], workflow?: Workflow): SemanticElement[] {
  const flagged = new Set(requirements.filter((r) => r.judgment).map((r) => r.id));
  const planned = (workflow?.steps ?? []).flatMap((s) => s.actions).filter((a) => flagged.has(/^\{\{req:(\w+)/.exec(a.value ?? "")?.[1] ?? ""));
  const fields = page.fields.filter((f) => judgmentAnsweredBy(requirements, f).length || asksForJudgment(f) || planned.some((a) => a.target === f.key || a.targetName === f.name));
  return [...fields, ...choicesOf(page, requirements).map((c) => c.field)];
}
