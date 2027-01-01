import type { IframeDriver } from "../interaction/driver";
import type { Action, ActionClass, LedgerEntry, PageModel, RunActor, SemanticElement, WorkflowStep } from "../types";
import { shortId } from "@/lib/utils";
import { isFormStep } from "../interaction/vocabulary";
import { classifyAction, classifyEntry } from "./trust";

/**
 * Provenance + rollback ledger — git history for enterprise work.
 *
 * Every action Synforma performs records who requested it, what Synforma
 * believed the intent was, what it relied on, who decided, the before and
 * after state, the approval status and whether it can be undone.
 */

export interface LedgerDraft {
  runId: string;
  programId: string;
  stepId: string;
  requestedBy: RunActor;
  intent: string;
  reliedOn: string[];
  decidedBy: LedgerEntry["decidedBy"];
  actionClass: ActionClass;
  action: Action;
  before?: { key: string; value: string };
  after?: { key: string; value: string };
  approval: LedgerEntry["approval"];
  result: LedgerEntry["result"];
  source?: LedgerEntry["source"];
  regrounded?: boolean;
  /** The click made a person's choice among tabs or buttons. */
  choice?: boolean;
  /** What the control was called when it was activated. */
  liveName?: string;
  screens?: LedgerEntry["screens"];
  keptFormOpen?: boolean;
}

export function fieldValue(page: PageModel | null | undefined, key: string | undefined): string | undefined {
  if (!page || !key) return undefined;
  const f = page.fields.find((x) => x.key === key);
  if (!f) return undefined;
  if (f.role === "checkbox" || f.role === "switch") return f.checked ? "checked" : "unchecked";
  return f.value ?? "";
}

export function makeLedgerEntry(d: LedgerDraft): LedgerEntry {
  // An entry outside a form has taken effect: writing the old value back would be another change, not an undone one.
  const reversible = (d.action.kind === "type" || d.action.kind === "select" || d.action.kind === "check") && !cannotBeUndone(d.actionClass);
  const rollback: LedgerEntry["rollback"] = reversible
    ? { possible: d.before !== undefined, method: "restore_value", reason: d.before === undefined ? "previous value not captured" : undefined }
    : cannotBeUndone(d.actionClass)
      ? { possible: false, method: "compensating_action", reason: "cannot be undone here: it needs a compensating action in the application itself" }
      : d.choice
        ? { possible: false, method: "none", reason: "a choice made with a tab or a button is not put back here; make the other choice in the application" }
      : d.action.kind !== "click"
        ? { possible: false, method: "none", reason: "no state change to reverse" }
        : { possible: false, method: "none", reason: "navigation-only click" };
  return {
    id: shortId("ldg"),
    runId: d.runId,
    programId: d.programId,
    stepId: d.stepId,
    t: Date.now(),
    requestedBy: d.requestedBy,
    intent: d.intent,
    reliedOn: d.reliedOn,
    decidedBy: d.decidedBy,
    actionClass: d.actionClass,
    action: { kind: d.action.kind, label: d.action.label, targetName: d.action.targetName, targetRole: d.action.targetRole, ...(d.liveName && d.liveName !== d.action.targetName ? { liveName: d.liveName } : {}) },
    ...(d.screens ? { screens: d.screens } : {}),
    ...(d.keptFormOpen ? { keptFormOpen: true } : {}),
    before: d.before,
    after: d.after,
    approval: d.approval,
    result: d.result,
    ...(d.source ? { source: d.source } : {}),
    regrounded: d.regrounded,
    rollback,
  };
}

const cannotBeUndone = (cls: ActionClass) => cls === "C_consequential_write" || cls === "D_external_or_destructive";

/** Said wherever a person approves a class C or D action. */
export const CANNOT_BE_UNDONE = "This cannot be undone here. Whatever it saves stays in the application and has to be changed or removed there.";

/** True when a planned step holds an action of class C or D, which Synforma cannot take back once performed. */
export function stepCannotBeUndone(step: WorkflowStep): boolean {
  return step.commit || step.actions.some((a) => cannotBeUndone(classifyAction(a)));
}

const DONE_RE = /\b(created|added|placed|stored|recorded|registered|booked|published|issued|submitted|saved|sent|approved|completed|updated|success(ful(ly)?)?|cread[oa]s?|emitid[oa]s?|enviad[oa]s?|guardad[oa]s?|aprobad[oa]s?|completad[oa]s?|exito)\b/i;
const NOT_DONE_RE = /\b(not|cannot|could not|can't|couldn't|wasn't|unable|failed|must|before|no se|no pudo|debe)\b/i;

/** A message that says the application did what was asked ("Settings saved"), not "Not saved" or "Must be approved". */
export function saysDone(alert: string): boolean {
  const text = alert.normalize("NFD").replace(/\p{M}+/gu, "").replace(/’/g, "'");
  return DONE_RE.test(text) && !NOT_DONE_RE.test(text);
}

/**
 * Whether the application answered a consequential click with a new message and kept its form open: the same address,
 * the control still there, no field gone or emptied, and nothing in the message that says it was done. `known` are the
 * messages that were on the screen before the first attempt; a standing banner is no answer.
 */
export function keptFormOpen(before: PageModel, after: PageModel, control: { key: string; name: string }, known: string[]): boolean {
  const news = after.alerts.filter((a) => !known.includes(a));
  if (!news.length || news.some(saysDone) || after.url !== before.url) return false;
  if (!after.actions.some((a) => a.key === control.key && a.name === control.name)) return false;
  return before.fields.every((f) => fieldValue(after, f.key) === fieldValue(before, f.key));
}

/**
 * Whether answering a dialog led back to the form behind it and did nothing else that shows: the same address, the dialog
 * gone, no new message, and the control that submits the form still there. What the run filled before is still a draft.
 */
export function backOnForm(before: PageModel, after: PageModel): boolean {
  const news = [...after.alerts, ...(after.statuses ?? [])].some((a) => ![...before.alerts, ...(before.statuses ?? [])].includes(a));
  return !news && after.url === before.url && after.dialogs.length < before.dialogs.length && after.actions.some((a) => a.role === "button" && a.commit && !a.inDialog);
}

/** What undo can and cannot do for one run. */
export interface UndoScope {
  /** Fills whose previous value can still be put back, as long as their form is open. */
  restorable: LedgerEntry[];
  /** Actions of class C or D that were performed. Undo never touches what they did. */
  consequential: LedgerEntry[];
  /** Later clicks of class C or D after which the form was still open: refused with a message, or an answer to a dialog in front of it. */
  keptOpen: LedgerEntry[];
  /** Addresses the form had while the run filled it and moved through it; Undo works on these only. */
  screens: string[];
  /** Fills that could have been put back had the frame not left their form. */
  left?: number;
}

export const NOTHING_TO_UNDO: UndoScope = { restorable: [], consequential: [], keptOpen: [], screens: [] };

/**
 * Read the undo scope from the entries of ONE run, in the order they were recorded. Only fills made after the last
 * consequential action count: before it, the values belong to something already submitted, and writing the old ones
 * into whatever form is open now would not change that. A click the application answered with a message while it kept
 * the form open submitted nothing that is known, so it does not close the fills before it.
 */
export function undoScope(runEntries: LedgerEntry[]): UndoScope {
  const performed = runEntries.filter((e) => e.result === "ok");
  const last = performed.reduce((at, e, i) => (cannotBeUndone(e.actionClass) && !e.keptFormOpen ? i : at), -1);
  const open = performed.slice(last + 1);
  const firstFill = open.findIndex((e) => e.rollback.possible);
  return {
    restorable: open.filter((e) => e.rollback.possible && e.before && !e.rolledBackAt),
    consequential: performed.filter((e) => cannotBeUndone(e.actionClass) && !e.keptFormOpen),
    keptOpen: open.filter((e) => cannotBeUndone(e.actionClass)),
    screens: firstFill < 0 ? [] : screensOf(open.slice(firstFill)),
  };
}

/** What a run did that cannot be taken back: every consequential control it activated, by its live name, and whether the form stayed open. */
export function performedControls(runEntries: LedgerEntry[]): { name: string; keptFormOpen: boolean; /** A value that was entered outside a form, and not a click. */ entered?: boolean }[] {
  const { consequential } = undoScope(runEntries);
  return runEntries.filter((e) => e.result === "ok" && cannotBeUndone(e.actionClass)).map((e) => ({ name: e.action.liveName ?? e.action.targetName ?? e.action.label, keptFormOpen: !consequential.includes(e), ...(e.action.kind === "type" || e.action.kind === "select" || e.action.kind === "check" ? { entered: true } : {}) }));
}

const screensOf = (entries: LedgerEntry[]) => Array.from(new Set(entries.flatMap((e) => (e.screens ? [e.screens.before, e.screens.after] : []))));

/** The scope once the frame has left the form: nothing can be put back, and how many values that concerns. */
export function afterLeavingTheForm(scope: UndoScope): UndoScope {
  return scope.restorable.length ? { ...scope, restorable: [], left: scope.restorable.length } : scope;
}

/** The field a fill went into, when it is on this page and still holds what the fill left there. */
function untouchedField(page: PageModel, e: LedgerEntry): SemanticElement | undefined {
  const named = page.fields.filter((f) => f.name === e.action.targetName);
  const field = page.fields.find((f) => f.key === e.before?.key) ?? (named.length === 1 ? named[0] : undefined);
  return field && e.after !== undefined && fieldValue(page, field.key) === e.after.value ? field : undefined;
}

/**
 * Whether the form a run filled is still open in the frame: one of its own addresses, and either a field that still
 * holds what the run put there or a way back to it. The same form opened for another record has another address or
 * other values.
 */
export function formStillOpen(page: PageModel, scope: Pick<UndoScope, "restorable" | "screens">): boolean {
  return scope.screens.includes(page.url) && (scope.restorable.some((e) => untouchedField(page, e)) || Boolean(backControl(page)));
}

const MAX_BACK = 4;

/** The wizard's own way back: nothing that leaves the form or leads to another record. */
const backControl = (page: PageModel): SemanticElement | undefined => page.actions.find((a) => isFormStep(a, "back"));

/** Bring a fill's field back on screen by stepping back through a wizard (never forward, never a commit, never off the form's own screens). */
async function locateField(driver: IframeDriver, e: LedgerEntry, screens: string[]): Promise<SemanticElement | undefined> {
  for (let clicks = 0; ; clicks++) {
    const { page } = driver.snapshot();
    if (!screens.includes(page.url)) return undefined;
    if (page.fields.some((f) => f.key === e.before?.key || f.name === e.action.targetName)) return untouchedField(page, e);
    const back = backControl(page);
    if (!back || clicks === MAX_BACK) return undefined;
    const live = (l: { model: SemanticElement }) => (l.model.key === back.key && l.model.name === back.name && l.model.dialogName === back.dialogName && isFormStep(l.model, "back") ? null : `"${l.model.name}" is not the way back`);
    const r = await driver.perform({ kind: "click", target: back.key, targetName: back.name, targetRole: "button", targetCommit: false, label: `Undo: go back via ${back.name}` }, live);
    if (!r.ok) return undefined;
  }
}

/**
 * Undo fills (newest first) by restoring the previous value in the live interface. Submitted records are not touched:
 * see undoScope. A value is written only while the frame is on the form's own screens and the field still holds what the
 * run left in it, so another record's form, or something a person typed since, is never overwritten.
 */
export async function rollbackEntries(driver: IframeDriver, entries: LedgerEntry[], screens: string[] = screensOf(entries)): Promise<{ restored: LedgerEntry[]; skipped: LedgerEntry[] }> {
  const restored: LedgerEntry[] = [];
  const skipped: LedgerEntry[] = [];
  const ordered = [...entries].filter((e) => !e.rolledBackAt).sort((a, b) => b.t - a.t);
  for (const e of ordered) {
    if (!e.rollback.possible || !e.before) {
      skipped.push(e);
      continue;
    }
    const field = await locateField(driver, e, screens);
    // No option of a radio group means "none", so an unanswered one cannot be put back.
    if (!field || (field.role === "radio" && !e.before.value)) {
      skipped.push(e);
      continue;
    }
    const kind = e.action.kind;
    const value = e.before.value;
    const action: Action = {
      kind: kind === "check" ? "check" : kind === "select" ? "select" : "type",
      target: field.key,
      targetName: field.name,
      targetRole: field.role,
      value: kind === "check" ? (value === "checked" ? "true" : "false") : value,
      label: `Undo: restore ${e.action.targetName ?? e.before.key}`,
    };
    const isDraft = (f: SemanticElement) => classifyEntry(f).actionClass === "B_reversible_write";
    const r = await driver.perform(action, ({ model: m }) => (m.key === field.key && m.name === field.name && isDraft(m) ? null : `"${m.name}" is not the field that was filled, or its form is gone`));
    if (r.ok && fieldValue(r.page ?? driver.snapshot().page, field.key) === value) {
      e.rolledBackAt = Date.now();
      restored.push(e);
    } else skipped.push(e);
  }
  return { restored, skipped };
}
