/**
 * What Undo may claim (no browser). Run from synforma/:
 *   npx --yes tsx@4 verify/undo.spec.ts
 * Verifies the undo scope of a run: fills count only while nothing consequential followed them, an action of class C
 * or D is reported and never restorable, and a planned step that holds one is marked as not undoable. Then the real
 * runner over a fake application: the ledger says what was performed, and Undo writes only into the form it came from.
 */
import { afterLeavingTheForm, formStillOpen, keptFormOpen, makeLedgerEntry, performedControls, rollbackEntries, stepCannotBeUndone, undoScope } from "../lib/synforma/engine/ledger";
import { runWorkflow } from "../lib/synforma/engine/runner";
import type { Decider } from "../lib/synforma/decisions/types";
import { parseRequirements } from "../lib/synforma/planner/heuristic";
import { element, fakeApp, pageWith, type FakeApp } from "./fixtures/fake-app";
import type { Action, ActionClass, LedgerEntry, Requirement, SemanticElement, WorkflowStep } from "../lib/synforma/types";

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
check("what a run performed: a click that failed is not in it", performedControls([fill("Name"), submit("failed"), next()]).length === 0 && performedControls([submit()]).map((c) => c.name).join() === "Create opportunity");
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

// ── The real runner ──
const CREATE = "Create opportunity";
const form = (extra: SemanticElement[] = [element(CREATE, "button")], name = "") => [element("Name", "textbox", { value: name }), ...extra];
const type = (name: string, value: string): Action => ({ kind: "type", target: `textbox:${name.toLowerCase()}`, targetName: name, targetRole: "textbox", value, label: `Fill ${name}` });
const press = (name: string, targetCommit = false): Action => ({ kind: "click", target: `button:${name.toLowerCase().replace(/ /g, "-")}`, targetName: name, targetRole: "button", targetCommit, label: `Click ${name}` });
const created = (app: FakeApp) => app.show([], { url: "/app/opportunities/O-1", definitions: [{ label: "Name", value: "Ada" }, { label: "Stage", value: "New" }, { label: "Owner", value: "You" }] });
const FORM = { url: "/app/new?lead=L-1" };
/** What binds the field: an agent enters nothing else. */
const NAME: Requirement = { ...parseRequirements("1. Name")[0], id: "n1", judgment: false, expectation: { fieldHint: "Name", acceptedValues: ["Ada"] } };

async function run(app: FakeApp, actions: Action[], o: { deny?: boolean; decider?: Decider } = {}) {
  const ledger: LedgerEntry[] = [];
  const s = { id: "s1", index: 0, title: "Create", route: "/app/new?lead=:v", actions, requirementIds: [], mode: "act", modeRationale: "", commit: true, judgment: false, anchor: {} } as unknown as WorkflowStep;
  const r = await runWorkflow({ driver: app.driver, workflow: { id: "w", title: "W", startUrl: "/app", steps: [s], successCriteria: [], confidence: 0.9 }, requirements: [NAME], context: {}, actor: "agent", decider: o.decider, ledger: { runId: "r", programId: "p" }, hooks: { onEvent: () => {}, requestApproval: async (q) => (o.deny ? "denied" : { decision: "granted", ticked: (q.boxes ?? []).map((b) => b.key) }), onLedger: (e) => ledger.push(e) } });
  const scope = undoScope(ledger);
  return { r, ledger, scope, rows: ledger.map((e) => `${e.action.label}:${e.result}:${e.actionClass[0]}:${e.approval}${e.keptFormOpen ? ":kept open" : ""}`).join(" | ") };
}

void (async () => {
  const plan = [type("Name", "{{req:n1}}"), press(CREATE, true)];
  const normal = await run(fakeApp(pageWith(form(), FORM), (_n, app) => created(app)), plan);
  check("runner: a plain commit → nothing restorable, the commit reported", normal.r.outcome === "completed" && normal.scope.restorable.length === 0 && names(normal.scope.consequential) === CREATE, normal.rows);

  const standing = pageWith(form(), { ...FORM, alerts: ["Check the name"] });
  const button = { key: "button:create-opportunity", name: CREATE };
  check("a form is kept open only at its own address", keptFormOpen(pageWith(form(), FORM), standing, button, []) && !keptFormOpen(pageWith(form(), FORM), { ...standing, url: "/app/new?lead=L-2" }, button, []));

  let busy = true;
  const retried = await run(fakeApp(pageWith(form(), FORM), (_n, app) => { if (busy) { busy = false; return "the page was busy"; } created(app); }), plan);
  check("runner: a commit that succeeds on the retry has its own entry, with class and approval, and closes the fills", retried.r.outcome === "completed" && /opportunity:failed:C:granted \| Click Create opportunity:ok:C:granted/.test(retried.rows) && retried.scope.restorable.length === 0 && names(retried.scope.consequential) === CREATE, retried.rows);

  const save = element("Finalise the deal", "button", { commit: true, commitReason: { class: "commit", why: "x" } });
  const pick = { name: "Jev", lastError: null, chooseField: async () => null, chooseControl: async () => ({ key: save.key, name: save.name, probability: 0.95, confidence: 0.9, latencyMs: 1 }) } as unknown as Decider;
  const decided = await run(fakeApp(pageWith(form([save, element("Assign owner", "button")]), FORM), (_n, app) => created(app)), plan, { decider: pick });
  const last = decided.ledger[decided.ledger.length - 1];
  check("runner: a commit the decision model found counts as performed, under the planned name and the live one", decided.r.outcome === "completed" && last.result === "ok" && last.approval === "granted" && last.regrounded === true && last.action.targetName === CREATE && last.action.liveName === save.name && decided.scope.restorable.length === 0, `${decided.rows} on ${last.action.liveName}`);

  const box = (extra: Partial<SemanticElement> = {}) => element("Keep a copy", "checkbox", extra);
  const repaired = await run(fakeApp(pageWith(form([box(), element(CREATE, "button")]), FORM), (_n, app) => { if (app.page.fields[1].checked) created(app); else app.show(form([box({ invalid: true }), element(CREATE, "button")], "Ada"), { alerts: ["Keep a copy"] }); }), plan);
  check("runner: rejected, repaired, committed: every attempt is in the ledger and the second commit counts", repaired.ledger.length === 4 && repaired.ledger[1].keptFormOpen === true && repaired.ledger[2].action.kind === "check" && repaired.ledger[3].result === "ok" && !repaired.ledger[3].keptFormOpen && repaired.scope.restorable.length === 0 && repaired.scope.consequential.length === 1 && repaired.scope.keptOpen.length === 0, repaired.rows);

  const stay = (alert: string) => (_n: string, app: FakeApp) => { app.page = { ...app.page, alerts: [alert] }; };
  const rejectedApp = fakeApp(pageWith(form(), FORM), stay("You do not have permission to do this"));
  const rejected = await run(rejectedApp, plan);
  check("runner: the application refuses the commit and keeps the form → the entry says so, the fills stay restorable", rejected.r.outcome === "failed" && rejected.ledger[1].keptFormOpen === true && names(rejected.scope.restorable) === "Name" && rejected.scope.consequential.length === 0 && names(rejected.scope.keptOpen) === CREATE, rejected.rows);
  const back = await rollbackEntries(rejectedApp.driver, rejected.scope.restorable, rejected.scope.screens);
  check("rollback: that Undo works", back.restored.length === 1 && rejectedApp.page.fields[0].value === "", String(rejectedApp.page.fields[0].value));
  for (const said of ["Opportunity created", "Settings saved", "Registro guardado"]) {
    const inline = await run(fakeApp(pageWith(form(), FORM), stay(said)), plan);
    check(`runner: "${said}" on the open form is a submission, not a refusal`, !inline.ledger[1].keptFormOpen && inline.scope.restorable.length === 0 && inline.scope.consequential.length === 1, inline.rows);
  }
  for (const said of ["Not saved", "The opportunity could not be created", "The amount must be approved first"]) check(`runner: "${said}" is a refusal`, (await run(fakeApp(pageWith(form(), FORM), stay(said)), plan)).ledger[1].keptFormOpen === true);
  const banner = await run(fakeApp(pageWith(form(), { ...FORM, alerts: ["Your trial ends in 3 days"] })), plan);
  check("runner: a banner that was there before is no answer: the commit counts", !banner.ledger[1].keptFormOpen && banner.scope.restorable.length === 0, banner.rows);

  const missing = await run(fakeApp(pageWith(form([]), FORM)), plan);
  check("runner: a commit that is nowhere is one failed entry, and changes nothing", missing.ledger.length === 2 && missing.ledger[1].result === "failed" && missing.ledger[1].approval === "not_required" && names(missing.scope.restorable) === "Name", missing.rows);

  // ── Undo and the form it belongs to ──
  const denied = async () => { const app = fakeApp(pageWith(form(), FORM)); return { app, ...(await run(app, plan, { deny: true })) }; };
  const d = await denied();
  check("undo: after a denied run the form is open, Undo is offered and works", formStillOpen(d.app.page, d.scope) && (await rollbackEntries(d.app.driver, d.scope.restorable, d.scope.screens)).restored.length === 1 && d.app.page.fields[0].value === "");
  const gone: [string, (app: FakeApp) => void][] = [
    ["the interface moved to another screen", (app) => app.show([element("Theme", "textbox")], { url: "/app/settings?ui=v2" })],
    ["the same form is open for another record", (app) => app.show(form([element(CREATE, "button")], "typed by a person"), { url: "/app/new?lead=L-2" })],
    ["the same form was opened afresh", (app) => app.show(form())],
    ["a person typed something else into the field", (app) => app.show(form([element(CREATE, "button")], "typed by a person"))],
  ];
  for (const [what, change] of gone) {
    const x = await denied();
    change(x.app);
    const was = x.app.page.fields[0].value;
    const undone = await rollbackEntries(x.app.driver, x.scope.restorable, x.scope.screens);
    check(`undo: ${what} → not offered, and nothing is written`, !formStillOpen(x.app.page, x.scope) && undone.restored.length === 0 && undone.skipped.length === 1 && x.app.page.fields[0].value === was, String(was));
  }
  const left = afterLeavingTheForm(d.scope);
  check("undo: a scope whose form was left offers nothing and counts what that concerns", left.restorable.length === 0 && left.left === 1 && afterLeavingTheForm(normal.scope).left === undefined);

  // A wizard: the filled field is n screens back.
  const wizard = async (n: number, backName = "Back") => {
    let at = n;
    const screen = () => (at === 0 ? form([], "Ada") : [element(`Field ${at}`, "textbox"), element(backName, "button")]);
    const app = fakeApp(pageWith(screen(), FORM), (_n, a) => { at -= 1; a.show(screen()); });
    const e = { ...fill("Name"), before: { key: "textbox:name", value: "" }, after: { key: "textbox:name", value: "Ada" }, screens: { before: FORM.url, after: FORM.url } };
    const out = await rollbackEntries(app.driver, [e]);
    return { restored: out.restored.length, clicks: app.clicked.length };
  };
  for (const [n, restored] of [[0, 1], [3, 1], [4, 1], [5, 0]]) {
    const w = await wizard(n);
    check(`undo: a field ${n} screen(s) back is ${restored ? "restored" : "out of reach"} after ${Math.min(n, 4)} click(s) on Back`, w.restored === restored && w.clicks === Math.min(n, 4), JSON.stringify(w));
  }
  const backup = await wizard(1, "Back up database");
  check('undo: "Back up database" is not the way back', backup.clicks === 0 && backup.restored === 0, JSON.stringify(backup));
  const old = { ...fill("Name"), after: { key: "f:Name", value: "Ada" } };
  check("undo: an entry that does not say where it was made is not written back", (await rollbackEntries(fakeApp(pageWith(form([], "Ada"), FORM)).driver, [old])).restored.length === 0);

  console.log(failed ? `\n${failed} check(s) failed` : "\nAll checks passed");
  process.exit(failed ? 1 : 0);
})();
