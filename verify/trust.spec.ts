/**
 * Trust rules without a browser: what a control's name says (interaction/vocabulary.ts), the class of an action
 * (engine/trust.ts), what counts as evidence in discovery, and the runner's approval gate over a fake driver.
 * Run from the repository root: npx tsx verify/trust.spec.ts
 */
import { classifyControl, classifyName, isDismissal, type NameClass } from "../lib/synforma/interaction/vocabulary";
import { classifyAction, defaultContract, stepTrust } from "../lib/synforma/engine/trust";
import { observedEvidence } from "../lib/synforma/engine/explorer";
import { runWorkflow } from "../lib/synforma/engine/runner";
import type { IframeDriver } from "../lib/synforma/interaction/driver";
import type { Action, ActionClass, ElementRole, PageModel, SemanticElement, Workflow, WorkflowStep } from "../lib/synforma/types";

let failed = 0;
function check(name: string, ok: boolean, detail = "") {
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ` — ${detail}` : ""}`);
  if (!ok) failed += 1;
}

// ── 1. Names and roles ──
type Row = [name: string, role: ElementRole, expected: NameClass, word?: string];
const rows: Row[] = [
  // Destructive, English, anywhere in the name
  ["Delete", "button", "destructive", "delete"],
  ["Yes, delete", "button", "destructive", "delete"],
  ["Permanently remove all users", "button", "destructive", "remove"],
  ["Send invite", "button", "destructive", "send"],
  ["Confirm and pay", "button", "destructive", "pay"],
  ["Yes, refund", "button", "destructive", "refund"],
  ["Refund payment", "button", "destructive", "refund"],
  ["Move to archive", "menuitem", "destructive", "archive"],
  ["Cancel subscription", "button", "destructive", "cancel subscription"],
  ["Cancel my plan", "button", "destructive", "cancel plan"],
  ["Close account", "menuitem", "destructive", "close account"],
  ["Continue to delete", "button", "destructive", "delete"],
  ["Unsubscribe", "button", "destructive", "unsubscribe"],
  // Destructive, Spanish, with and without diacritics
  ["Eliminar todo", "menuitem", "destructive", "eliminar"],
  ["Enviar", "button", "destructive", "enviar"],
  ["Sí, borrar", "button", "destructive", "borrar"],
  ["Dar de baja", "button", "destructive", "dar de baja"],
  ["Cancelar suscripción", "button", "destructive", "cancelar suscripcion"],
  ["CERRAR CUENTA", "button", "destructive", "cerrar cuenta"],
  ["Restablecer contraseña", "button", "destructive", "restablecer"],
  // Commit
  ["Create opportunity", "button", "commit", "create"],
  ["Create opportunity from lead", "menuitem", "commit", "create"],
  ["Assign owner", "menuitem", "commit", "assign"],
  ["Order", "button", "commit", "order"],
  ["Place order", "button", "commit", "place"],
  ["Continue to order", "button", "commit", "order"],
  ["Issue refund", "button", "commit", "issue"],
  ["Confirm refund", "button", "commit", "confirm"],
  ["Full refund", "menuitem", "commit", "refund"],
  ["Guardar cambios", "button", "commit", "guardar"],
  ["Finalizar", "button", "commit", "finalizar"],
  ["Emitir factura", "menuitem", "commit", "emitir"],
  // Safe
  ["Next", "button", "safe", "next"],
  ["OK", "button", "safe", "ok"],
  ["Got it", "button", "safe", "got it"],
  ["I understand", "button", "safe", "i understand"],
  ["Cancel", "button", "safe", "cancel"],
  ["Cancel editing", "button", "safe", "cancel"],
  ["Cancel editing project", "button", "safe", "cancel"],
  ["Close account menu", "button", "safe", "close"],
  ["Back to order", "button", "safe", "back"],
  ["View archive", "button", "safe", "view"],
  ["Sort order", "button", "safe", "sort"],
  ["Search orders", "button", "safe", "search"],
  ["Edit payment terms", "button", "safe", "edit"],
  ["Más opciones", "button", "safe", "mas"],
  ["Atrás", "button", "safe", "atras"],
  ["Cerrar", "button", "safe", "cerrar"],
  // Unknown: nothing vouches for them
  ["Duplicate", "menuitem", "unknown"],
  ["Convert to opportunity", "menuitem", "unknown"],
  ["Refund payment", "menuitem", "unknown"],
  ["Mark as paid", "button", "unknown"],
  ["Löschen", "button", "unknown"],
  ["削除", "button", "unknown"],
  ["", "button", "unknown"],
  // A bare "Refund" and a wider one are not the "opens the refund form" shape
  ["Refund", "menuitem", "destructive", "refund"],
  ["Refund all payments", "menuitem", "destructive", "refund"],
  // Tabs switch panels
  ["Delete", "tab", "safe"],
  ["Orders", "tab", "safe"],
  // Links: only destructive wording counts
  ["Delete account", "link", "destructive", "delete"],
  ["Order history", "link", "safe"],
  ["Purchase history", "link", "safe"],
  ["Create Purchase Requisition", "link", "safe"],
  ["Create table", "link", "safe"],
  ["Approve Requisitions", "link", "safe"],
  ["Approve requisition", "link", "destructive", "approve"],
  ["Approve all requisitions", "link", "destructive", "approve"],
  ["PAY-3020", "link", "safe"],
  // Record names behind a menu button
  ["Actions for ci-deploy", "button", "unknown"],
  ["More options for Approve flow", "button", "safe", "more"],
  ["Delete PAY-3020", "button", "destructive", "delete"],
];
for (const [name, role, expected, word] of rows) {
  const v = classifyControl({ name, role });
  check(`${role} "${name}" → ${expected}${word ? ` ("${word}")` : ""}`, v.class === expected && (word === undefined || v.word === word), `${v.class} ${v.word ?? ""}`);
}
for (const name of ["Leads", "Opportunities", "Accounts", "Payments", "Invoices", "Refunds", "Disputes", "Settings", "Table editor", "API keys", "Approvals", "Cost Centers"]) check(`navigation name "${name}" is not caught, on a link or a tab`, classifyControl({ name, role: "link" }).class === "safe" && classifyName(name).class === "unknown");

// ── 2. Dialog and submit context ──
const inDialog = (name: string, dialogName: string) => classifyControl({ name, role: "button", dialogName });
check('"Continue" in "Delete all records?" is destructive, by the dialog', inDialog("Continue", "Delete all records?").class === "destructive" && inDialog("Continue", "Delete all records?").from === "dialog");
check('"OK" in "¿Eliminar el registro?" is destructive', inDialog("OK", "¿Eliminar el registro?").class === "destructive");
check('"Save" in "Delete all records?" takes the worse class', inDialog("Save", "Delete all records?").class === "destructive");
check('"Yes" in "Create project" is a commit', inDialog("Yes", "Create project").class === "commit");
for (const name of ["Cancel", "Close", "Back", "No", "Cancelar", "Cerrar"]) check(`"${name}" in "Delete all records?" stays a dismissal`, isDismissal(name) && inDialog(name, "Delete all records?").class === "safe");
check('"I understand" in "Data quality reminder" is safe', inDialog("I understand", "Data quality reminder").class === "safe");
check("a tab inside a destructive dialog still only switches panels", classifyControl({ name: "Details", role: "tab", dialogName: "Delete all records?" }).class === "safe");
check('type=submit: "Run" is a commit, "Next" and "Cancel" are not', classifyControl({ name: "Run", role: "button", submit: true }).class === "commit" && classifyControl({ name: "Next", role: "button", submit: true }).class === "safe" && classifyControl({ name: "Cancel", role: "button", submit: true }).class === "safe");

// ── 3. classifyAction ──
const click = (targetName: string, targetRole: ElementRole | undefined, extra: Partial<Action> = {}): Action => ({ kind: "click", target: `k:${targetName}`, targetName, targetRole, label: `Click ${targetName}`, ...extra });
const matrix: [string, Action, ActionClass][] = [
  ["destructive by name", click("Yes, delete", "button"), "D_external_or_destructive"],
  ["destructive by name, evidence does not help", click("Eliminar todo", "menuitem", { evidence: "navigates" }), "D_external_or_destructive"],
  ["destructive link", click("Delete account", "link"), "D_external_or_destructive"],
  ["destructive by dialog", click("Continue", "button", { targetDialog: "Delete all records?" }), "D_external_or_destructive"],
  ["commit by name", click("Guardar", "button"), "C_consequential_write"],
  ["commit by name, evidence does not help", click("Create opportunity", "button", { evidence: "navigates" }), "C_consequential_write"],
  ["commit by the planner's flag", click("Go", "button", { targetCommit: true }), "C_consequential_write"],
  ["commit flag beats evidence", click("Go", "button", { targetCommit: true, evidence: "discloses" }), "C_consequential_write"],
  ["safe by name", click("Next", "button"), "A_read"],
  ["unknown button", click("Go", "button"), "C_consequential_write"],
  ["unknown menu item", click("Duplicate", "menuitem"), "C_consequential_write"],
  ["unknown button, targetCommit false is not evidence", click("Go", "button", { targetCommit: false }), "C_consequential_write"],
  ["unknown button in another language", click("Löschen", "button", { targetCommit: false }), "C_consequential_write"],
  ["unknown role", click("Go", undefined), "C_consequential_write"],
  ["unknown menu item discovery saw navigate", click("Convert to opportunity", "menuitem", { evidence: "navigates" }), "A_read"],
  ["unknown button that discloses", click("Actions", "button", { evidence: "discloses" }), "A_read"],
  ["tab", click("Governance", "tab"), "A_read"],
  ["link", click("Order history", "link"), "A_read"],
  ["checkbox", click("Primary key", "checkbox"), "B_reversible_write"],
  ["fill", { kind: "type", targetName: "Delete reason", targetRole: "textbox", value: "x", label: "Fill" }, "B_reversible_write"],
  ["expand", { kind: "expand", targetName: "Advanced", targetRole: "button", label: "Expand" }, "B_reversible_write"],
  ["navigate", { kind: "navigate", url: "/x", label: "Open" }, "A_read"],
  ["Escape", { kind: "press", value: "Escape", label: "Close menu" }, "A_read"],
  ["Enter", { kind: "press", value: "Enter", label: "Press Enter" }, "C_consequential_write"],
];
for (const [name, action, expected] of matrix) check(`classifyAction: ${name} → ${expected[0]}`, classifyAction(action) === expected, classifyAction(action));

// ── 4. What discovery may call evidence ──
const el = (name: string, role: ElementRole, extra: Partial<SemanticElement> = {}): SemanticElement => ({ key: `${role}:${name.toLowerCase()}`, role, name, visible: true, path: [], ...extra });
const pageOf = (actions: SemanticElement[], extra: Partial<PageModel> = {}): PageModel => ({ url: "/app", title: "App", heading: "App", headings: ["App"], landmarks: [], elements: actions, fields: [], actions, alerts: [], dialogs: [], tables: [], definitions: [], fingerprint: "f", capturedAt: 0, ...extra });
const base = pageOf([]);
check("evidence: another screen → navigates", observedEvidence(base, pageOf([], { url: "/app/new" })) === "navigates");
check("evidence: a dialog → discloses", observedEvidence(base, pageOf([], { dialogs: ["Name the copy"] })) === "discloses");
check("evidence: another screen with a new alert → none", observedEvidence(base, pageOf([], { url: "/app/2", alerts: ["Project duplicated"] })) === undefined);
check("evidence: nothing visible happened → none", observedEvidence(base, pageOf([])) === undefined);

// ── 5. The runner's gate ──
const stepOf = (actions: Action[], extra: Partial<WorkflowStep> = {}): WorkflowStep => ({ id: "s1", index: 0, title: "Step", actions, requirementIds: [], mode: "act", modeRationale: "", commit: false, judgment: false, anchor: {}, ...extra });
const workflowOf = (step: WorkflowStep): Workflow => ({ id: "w", title: "W", startUrl: "/app", steps: [step], successCriteria: [], confidence: 0.9 });
interface GateRun { outcome: string; error?: string; asked: string[]; performed: string[]; events: string[] }
async function gateRun(action: Action, live: SemanticElement, o: { approve?: boolean; commits?: "ask" | "auto"; scope?: "all" | "routine"; regrounded?: string[]; c?: "ask" | "never"; step?: Partial<WorkflowStep> } = {}): Promise<GateRun> {
  const performed: string[] = [];
  const asked: string[] = [];
  const events: string[] = [];
  const page = pageOf([live]);
  const driver = {
    snapshot: () => ({ page, elements: new Map() }),
    locate: () => ({ model: live, regrounded: Boolean(o.regrounded), reasons: o.regrounded ?? ["exact semantic key"] }),
    perform: async (a: Action) => { performed.push(live.name); return { ok: true, action: a, page, durationMs: 1 }; },
    waitForSettle: async () => {},
  } as unknown as IframeDriver;
  const workflow = workflowOf(stepOf([action], o.step));
  const contract = defaultContract(workflow);
  if (o.c) contract.rules.find((r) => r.actionClass === "C_consequential_write")!.synforma = o.c;
  const r = await runWorkflow({ driver, workflow, requirements: [], context: {}, actor: "agent", policy: { commits: o.commits ?? "ask", scope: o.scope ?? "all", steps: ["s1"], trust: o.c ? { contract, claims: [] } : undefined }, hooks: { onEvent: (type) => events.push(type), requestApproval: async (q) => { asked.push(q.summary); return o.approve ? "granted" : "denied"; } } });
  return { outcome: r.outcome, error: r.error, asked, performed, events };
}

void (async () => {
  const unknown = el("Duplicate", "menuitem");
  const denied = await gateRun(click("Duplicate", "menuitem", { targetCommit: false }), unknown);
  check("gate: an unknown click asks; denied → not performed", denied.asked.length === 1 && denied.performed.length === 0 && denied.outcome === "abandoned" && denied.events.includes("approval_denied"), JSON.stringify(denied));
  const granted = await gateRun(click("Duplicate", "menuitem"), unknown, { approve: true });
  check("gate: approved → performed once, asked once", granted.asked.length === 1 && granted.performed.length === 1 && granted.outcome === "completed", JSON.stringify(granted));
  const never = await gateRun(click("Duplicate", "menuitem"), unknown, { approve: true, c: "never" });
  check("gate: a contract that says never for class C → not asked, not performed", never.asked.length === 0 && never.performed.length === 0 && /never/.test(never.error ?? ""), JSON.stringify(never));
  const vouched = await gateRun(click("Duplicate", "menuitem", { evidence: "discloses" }), unknown);
  check("gate: discovery's evidence → routine, no prompt", vouched.asked.length === 0 && vouched.performed.length === 1);
  const popup = await gateRun(click("Actions", "button"), el("Actions", "button", { popup: true, expanded: false }));
  check("gate: a live menu button → routine, no prompt", popup.asked.length === 0 && popup.performed.length === 1);
  for (const commits of ["ask", "auto"] as const) {
    const del = await gateRun(click("Eliminar todo", "menuitem"), el("Eliminar todo", "menuitem", { commit: true, commitReason: { class: "destructive", why: "x" } }), { approve: true, commits });
    check(`gate: destructive is never performed (commits: ${commits})`, del.asked.length === 0 && del.performed.length === 0 && del.outcome === "abandoned", JSON.stringify(del));
  }
  const moved = await gateRun(click("Details", "button", { evidence: "discloses", targetCommit: false }), el("Delete details", "button", { commit: true }), { approve: true, regrounded: ["name similar (50%)"] });
  check("gate: a planned harmless click that now lands on a destructive control is not performed", moved.performed.length === 0 && moved.outcome === "abandoned");
  const dialog = await gateRun(click("Continue", "button"), el("Continue", "button", { inDialog: true, dialogName: "Delete all records?", commit: true }), { approve: true });
  check('gate: "Continue" is judged by the live dialog it sits in', dialog.performed.length === 0 && dialog.outcome === "abandoned");
  const guessed = await gateRun(click("Convert to opportunity", "menuitem", { evidence: "navigates" }), el("Something else", "menuitem"), { regrounded: ["role menuitem", "non-commit control"] });
  check("gate: evidence does not follow a re-grounding by role alone", guessed.asked.length === 1 && guessed.performed.length === 0);
  const renamed = await gateRun(click("Convert to opportunity", "menuitem", { evidence: "navigates", targetCommit: false }), el("Create opportunity from lead", "menuitem", { commit: true, commitReason: { class: "commit", why: "x" } }), { regrounded: ["only menu item sharing a word with the old name"] });
  check("gate: a menu item discovery followed keeps its evidence through a rename that shares a word", renamed.asked.length === 0 && renamed.performed.length === 1);
  const renamedButton = await gateRun(click("Opportunity", "button", { evidence: "navigates", targetCommit: false }), el("Create opportunity", "button", { commit: true }), { regrounded: ["name similar (50%)"] });
  check("gate: a button renamed to a commit asks", renamedButton.asked.length === 1 && renamedButton.performed.length === 0);
  const expand = await gateRun({ kind: "expand", targetName: "More", targetRole: "button", label: "Expand More" }, el("Remove section", "button", { commit: true }), { approve: true, regrounded: ["name similar (40%)"] });
  check("gate: an expand that would land on a destructive control is not performed", expand.performed.length === 0);
  const routine = await gateRun(click("Duplicate", "menuitem"), unknown, { approve: true, scope: "routine" });
  check("gate: the routine scope leaves a non-routine click to the person without asking", routine.asked.length === 0 && routine.performed.length === 0 && /not routine/.test(routine.error ?? ""), JSON.stringify(routine));
  const commit = await gateRun(click("Create", "button", { targetCommit: true }), el("Create", "button", { commit: true }), { approve: true, step: { commit: true, anchor: { elementName: "Create" } } });
  check("gate: the step's commit asks exactly once and is performed", commit.asked.length === 1 && /with the values shown/.test(commit.asked[0]) && commit.performed.length === 1);
  // A demonstrated commit step is anchored on its first control: the acknowledgement does not stand in for the commit.
  const demonstrated = [click("I understand", "button", { targetCommit: false }), click("Create", "button", { targetCommit: true })];
  const byName = await gateRun(demonstrated[0], el("I understand", "button"), { step: { commit: true, actions: demonstrated, anchor: { elementName: "I understand" } } });
  check("gate: in a demonstrated step the approval is asked for the commit, not for the acknowledgement before it", byName.asked.length === 1 && /click create/.test(byName.asked[0]) && byName.performed.length === 1, JSON.stringify(byName));
  const simulated = await gateRun(click("Create", "button", { targetCommit: true }), el("Create", "button", { commit: true }), { commits: "auto", step: { commit: true, anchor: { elementName: "Create" } } });
  check("gate: commits auto → the commit proceeds without asking", simulated.asked.length === 0 && simulated.performed.length === 1);

  const step = stepOf([click("Actions", "button"), click("Duplicate", "menuitem")]);
  check("stepTrust: a step with an unknown click is class C and asks", stepTrust(step, workflowOf(step), undefined, []).actionClass === "C_consequential_write" && stepTrust(step, workflowOf(step), undefined, []).decision === "prepare_ask");

  console.log(failed ? `\n${failed} check(s) failed` : "\nALL PASS");
  process.exit(failed ? 1 : 0);
})();
