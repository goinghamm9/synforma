/**
 * What Undo may claim (no browser). Run from synforma/:
 *   npx --yes tsx@4 verify/undo.spec.ts
 * Verifies the undo scope of a run: fills count only while nothing consequential followed them, an action of class C
 * or D is reported and never restorable, and a planned step that holds one is marked as not undoable.
 */
import { makeLedgerEntry, stepCannotBeUndone, undoScope } from "../lib/synforma/engine/ledger";
import type { Action, ActionClass, LedgerEntry, WorkflowStep } from "../lib/synforma/types";

let failed = 0;
function check(name: string, ok: boolean, detail = "") {
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ` — ${detail}` : ""}`);
  if (!ok) failed += 1;
}

const entry = (action: Action, actionClass: ActionClass, over: { before?: { key: string; value: string }; result?: LedgerEntry["result"] } = {}) =>
  makeLedgerEntry({ runId: "run_1", programId: "p_1", stepId: "s1", requestedBy: "agent", intent: "test", reliedOn: [], decidedBy: "rule", actionClass, action, approval: "not_required", result: over.result ?? "ok", before: over.before });
const fill = (name: string, result?: LedgerEntry["result"]) => entry({ kind: "type", target: `f:${name}`, targetName: name, targetRole: "textbox", label: `Fill ${name}`, value: "x" }, "B_reversible_write", { before: { key: `f:${name}`, value: "" }, result });
const next = () => entry({ kind: "click", targetName: "Next", targetRole: "button", label: "Click Next" }, "A_read");
const submit = (result?: LedgerEntry["result"]) => entry({ kind: "click", targetName: "Create opportunity", targetRole: "button", label: "Click Create opportunity" }, "C_consequential_write", { result });
const names = (list: LedgerEntry[]) => list.map((e) => e.action.targetName).join(",");

const open = undoScope([fill("Name"), next(), fill("Amount")]);
check("a run that submitted nothing: its fills are restorable, navigation is not", names(open.restorable) === "Name,Amount" && open.consequential.length === 0, names(open.restorable));
const done = undoScope([fill("Name"), fill("Amount"), submit()]);
check("a run that submitted a record: nothing is restorable and the submission is reported", done.restorable.length === 0 && names(done.consequential) === "Create opportunity");
const after = undoScope([fill("Name"), submit(), fill("Note")]);
check("fills made after a consequential action are restorable, those before it are not", names(after.restorable) === "Note" && after.consequential.length === 1, names(after.restorable));
const missed = undoScope([fill("Name"), submit("failed")]);
check("a consequential click that did not go through changes nothing", names(missed.restorable) === "Name" && missed.consequential.length === 0);
check("a failed fill is not offered", undoScope([fill("Name", "failed")]).restorable.length === 0);
check("an entry already rolled back is not offered again", undoScope([{ ...fill("Name"), rolledBackAt: 1 }]).restorable.length === 0);
check("a fill whose previous value was not captured is not offered", undoScope([entry({ kind: "type", targetName: "Name", label: "Fill" }, "B_reversible_write")]).restorable.length === 0);
check("no entries: nothing to offer, nothing to report", undoScope([]).restorable.length === 0 && undoScope([]).consequential.length === 0);

const step = (actions: Action[], commit = false) => ({ id: "s", index: 0, title: "t", actions, requirementIds: [], mode: "act", modeRationale: "", commit, judgment: false, anchor: {} }) as unknown as WorkflowStep;
check("plan: a commit step cannot be undone", stepCannotBeUndone(step([], true)));
check("plan: a step with a consequential click cannot be undone", stepCannotBeUndone(step([{ kind: "click", targetName: "Submit", targetRole: "button", label: "Click Submit" }])));
check("plan: a step with a destructive click cannot be undone", stepCannotBeUndone(step([{ kind: "click", targetName: "Delete table", targetRole: "menuitem", label: "Click Delete table" }])));
check("plan: fills and Next carry no such mark", !stepCannotBeUndone(step([{ kind: "type", targetName: "Name", label: "Fill Name" }, { kind: "click", targetName: "Next", targetRole: "button", label: "Click Next" }])));

console.log(failed ? `\n${failed} check(s) failed` : "\nAll checks passed");
process.exit(failed ? 1 : 0);
