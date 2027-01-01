/**
 * Trust rules without a browser: what a control's name says (interaction/vocabulary.ts), the class of an action
 * (engine/trust.ts), what counts as evidence in discovery, and the runner's approval gate over a fake driver.
 * Run from the repository root: npx tsx verify/trust.spec.ts
 */
import { classifyControl, classifyName, hasDestination, type NameClass } from "../lib/synforma/interaction/vocabulary";
import { classifyAction, defaultContract, evidenceFor, sameControlName, stepTrust } from "../lib/synforma/engine/trust";
import { explore, observedEvidence, toggleNotTriedReason } from "../lib/synforma/engine/explorer";
import { createGraph } from "../lib/synforma/graph/work-graph";
import { liveCommit, runWorkflow, type RunPolicy } from "../lib/synforma/engine/runner";
import { reconstructWorkflow, type TraceEvent } from "../lib/synforma/engine/demonstration";
import type { DiscoveredState } from "../lib/synforma/engine/explorer";
import type { Decider } from "../lib/synforma/decisions/types";
import { element, fakeApp, pageWith, type FakeApp } from "./fixtures/fake-app";
import type { IframeDriver } from "../lib/synforma/interaction/driver";
import type { Action, ActionClass, ApprovalRequest, ElementRole, PageModel, SemanticElement, Workflow, WorkflowStep } from "../lib/synforma/types";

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
  ["OK", "button", "unknown"],
  ["Got it", "button", "unknown"],
  ["I understand", "button", "unknown"],
  ["Cancel", "button", "safe", "cancel"],
  ["Cancel editing", "button", "safe", "cancel"],
  ["Cancel changes", "button", "unknown"],
  ["Close window", "button", "safe", "close"],
  ["Back to list", "button", "safe", "back"],
  ["Back to results", "button", "safe", "back"],
  ["Search filters", "button", "safe", "search"],
  ["View all details", "button", "safe", "view"],
  ["Show 10 more", "button", "safe", "show"],
  ["Next step", "button", "safe", "next"],
  ["No, thanks", "button", "safe", "no"],
  ["Keep it", "button", "safe", "keep it"],
  ["Done", "button", "unknown"],
  ["Cancelar edición", "button", "safe", "cancelar"],
  ["Cerrar ventana", "button", "safe", "cerrar"],
  ["Ver más detalles", "button", "safe", "ver"],
  ["Más opciones", "button", "safe", "mas"],
  ["Atrás", "button", "safe", "atras"],
  ["Cerrar", "button", "safe", "cerrar"],
  // A safe word in front of something of the business is not known to be safe, and a listed word behind it counts
  ["Cancel editing project", "button", "unknown"],
  ["Close account menu", "button", "unknown"],
  ["Back to order", "button", "commit", "order"],
  ["View archive", "button", "commit", "archive"],
  ["Sort order", "button", "commit", "order"],
  ["Search orders", "button", "commit", "orders"],
  ["Edit payment terms", "button", "commit", "payment"],
  ["Open dispute", "button", "unknown"],
  ["Open dispute", "menuitem", "unknown"],
  ["Done, launch campaign", "button", "unknown"],
  ["Continue and launch campaign", "button", "unknown"],
  ["Cancel all", "button", "unknown"],
  ["Cancel request", "button", "unknown"],
  ["Continue refund", "button", "commit", "refund"],
  ["Close deal", "menuitem", "destructive", "close deal"],
  ["Close opportunity", "button", "destructive", "close opportunity"],
  ["Close ticket", "button", "destructive", "close ticket"],
  ["Close period", "button", "destructive", "close period"],
  ["Cancel transfer", "menuitem", "destructive", "cancel transfer"],
  ["Cancel shipment", "button", "destructive", "cancel shipment"],
  ["Cancel meeting", "button", "destructive", "cancel meeting"],
  ["Cancel service", "button", "destructive", "cancel service"],
  ["Cancelar servicio", "button", "destructive", "cancelar servicio"],
  ["Cancelar envío", "button", "destructive", "cancelar envio"],
  ["Cerrar oportunidad", "button", "destructive", "cerrar oportunidad"],
  ["Continue and drop table", "button", "destructive", "drop"],
  ["Next: drop table", "button", "destructive", "drop"],
  ["Continuar y borrarlo", "button", "destructive", "borrarlo"],
  // Inflected and Spanish forms, and destructive words that were missing
  ["Drop table", "menuitem", "destructive", "drop"],
  ["Truncate table", "menuitem", "destructive", "truncate"],
  ["Move to trash", "menuitem", "destructive", "trash"],
  ["Empty trash", "button", "destructive", "empty trash"],
  ["End subscription", "button", "destructive", "end subscription"],
  ["Stop service", "button", "destructive", "stop service"],
  ["Shut down", "button", "destructive", "shut down"],
  ["Run payroll", "menuitem", "destructive", "run payroll"],
  ["DeleteAll", "button", "destructive", "delete"],
  ["Deleting", "button", "destructive", "deleting"],
  ["Deletes the record", "button", "destructive", "deletes"],
  ["Deleted", "button", "destructive", "deleted"],
  ["Submitting", "button", "commit", "submitting"],
  ["Applied", "button", "commit", "applied"],
  ["Closing the account", "button", "destructive", "closing account"],
  ["Confirm deletion", "button", "destructive", "deletion"],
  ["Eliminarlo", "menuitem", "destructive", "eliminarlo"],
  ["Elimínalo", "button", "destructive", "eliminalo"],
  ["Elimínelas", "button", "destructive", "eliminelas"],
  ["Borrarlo", "button", "destructive", "borrarlo"],
  ["Bórralo", "button", "destructive", "borralo"],
  ["Elimine", "button", "destructive", "elimine"],
  ["Envíe", "button", "destructive", "envie"],
  ["Envíame el informe", "button", "destructive", "enviame"],
  ["Publique", "button", "destructive", "publique"],
  ["Eliminando", "button", "destructive", "eliminando"],
  ["Aprueba", "button", "destructive", "aprueba"],
  ["Cancela suscripción", "button", "destructive", "cancela suscripcion"],
  ["Cierra cuenta", "button", "destructive", "cierra cuenta"],
  ["Mover a la papelera", "menuitem", "destructive", "a la papelera"],
  ["Guárdalo", "button", "commit", "guardalo"],
  ["Active la cuenta", "button", "commit", "active"],
  // Forms that are other words, and nouns and states of a listed word, which are a commit on a button and a place on a link
  ["Active", "button", "unknown"],
  ["Show archived", "button", "commit", "archived"],
  ["Drop files here", "button", "destructive", "drop"],
  ["Purchasing", "button", "commit", "purchasing"],
  ["Connect PayPal", "button", "unknown"],
  ["Deleted items", "link", "safe"],
  ["Sent", "link", "safe"],
  ["Drop table", "link", "destructive", "drop"],
  // Unknown: nothing vouches for them
  ["Duplicate", "menuitem", "unknown"],
  ["Convert to opportunity", "menuitem", "unknown"],
  ["Refund payment", "menuitem", "unknown"],
  ["Mark as paid", "button", "commit", "paid"],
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
  // Nothing says that what follows is the name of a record, and a listed word in it counts
  ["Actions for ci-deploy", "button", "destructive", "deploy"],
  ["More options for ci-deploy", "button", "destructive", "deploy"],
  ["More options for Approve flow", "button", "destructive", "approve"],
  ["Delete PAY-3020", "button", "destructive", "delete"],
];
for (const [name, role, expected, word] of rows) {
  const v = classifyControl({ name, role });
  check(`${role} "${name}" → ${expected}${word ? ` ("${word}")` : ""}`, v.class === expected && (word === undefined || v.word === word), `${v.class} ${v.word ?? ""}`);
}
for (const name of ["Leads", "Opportunities", "Accounts", "Payments", "Invoices", "Refunds", "Disputes", "Settings", "Table editor", "API keys", "Approvals", "Cost Centers"]) check(`navigation name "${name}" is not caught, on a link or a tab`, (["link", "tab"] as const).every((role) => classifyControl({ name, role }).class === "safe"));

// A link is navigation only with a destination; without one it is judged like a button.
for (const href of ["", "#", " # ", "#!", "javascript:void(0)", " JavaScript:;", "java\nscript:go()"]) {
  check(`href ${JSON.stringify(href)} leads nowhere`, !hasDestination(href));
  for (const [name, expected] of [["Submit order", "commit"], ["Place order", "commit"], ["Save", "commit"], ["Activate", "commit"], ["Guardar", "commit"], ["Delete account", "destructive"], ["Approve requisitions", "destructive"], ["Mark as paid", "commit"], ["Order history", "commit"], ["Next", "safe"]] as [string, NameClass][])
    check(`link "${name}" with href ${JSON.stringify(href)} → ${expected}`, classifyControl({ name, role: "link", href }).class === expected);
}
for (const href of ["/orders/new", "#pricing", "https://example.com/", "?page=2"]) check(`link "Submit order" to ${href} navigates`, hasDestination(href) && classifyControl({ name: "Submit order", role: "link", href }).class === "safe");

// ── 2. Dialog and submit context ──
const inDialog = (name: string, dialogName: string) => classifyControl({ name, role: "button", dialogName });
check('"Continue" in "Delete all records?" is destructive, by the dialog', inDialog("Continue", "Delete all records?").class === "destructive" && inDialog("Continue", "Delete all records?").from === "dialog");
check('"OK" in "¿Eliminar el registro?" is destructive', inDialog("OK", "¿Eliminar el registro?").class === "destructive");
check('"Save" in "Delete all records?" takes the worse class', inDialog("Save", "Delete all records?").class === "destructive");
check('"Yes" in "Create project" is a commit', inDialog("Yes", "Create project").class === "commit");
for (const name of ["Cancel", "Close", "Back", "No", "Cancelar", "Cerrar"]) check(`"${name}" in "Delete all records?" may be the answer: unknown`, classifyName(name).class === "safe" && inDialog(name, "Delete all records?").class === "unknown" && inDialog(name, "Delete all records?").doubt === "answers");
const titles: [string, NameClass][] = [
  ["Drop table orders?", "destructive"], ["Record deletion", "destructive"], ["Deleting 5 records", "destructive"], ["Eliminación de registros", "destructive"], ["Eliminando 5 registros", "destructive"],
  ["Account closure", "destructive"], ["Cancelación", "destructive"], ["Cancel request?", "destructive"], ["Confirm deletion", "destructive"], ["Confirmation · Delete all records?", "destructive"],
  ["Delete all records? · Details", "destructive"], ["Confirmation", "commit"], ["Order submission", "commit"], ["Creación de proyecto", "commit"], ["Data quality reminder", "unknown"], ["Deletion history", "unknown"], ["Cancel editing?", "unknown"], ["Filters", "unknown"], ["Step 2 of 3", "unknown"],
];
for (const [title, expected] of titles) for (const name of ["Continue", "OK", "Done"]) check(`"${name}" in "${title}" → ${expected}`, inDialog(name, title).class === expected, inDialog(name, title).class);
for (const title of ["Cancel subscription?", "Close account", "Cancel request?", "Confirmation · Cancel subscription?", "Subscription cancellation", "¿Cancelar suscripción?", "Cierre de cuenta"]) {
  for (const name of ["Cancel", "Close", "Cancelar", "Keep it", "No", "Back", "Close window"]) check(`"${name}" in "${title}" may be the answer: unknown`, inDialog(name, title).class === "unknown" && inDialog(name, title).doubt === "answers", inDialog(name, title).class);
}
check('"I understand" in "Data quality reminder" is for a person to say', inDialog("I understand", "Data quality reminder").class === "unknown" && inDialog("I understand", "Data quality reminder").doubt === "agrees");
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
  ["unknown menu item discovery saw navigate", click("Convert to opportunity", "menuitem", { evidence: "navigates", evidenceRoute: "/app" }), "A_read"],
  ["the same evidence without the screen it was seen on", click("Convert to opportunity", "menuitem", { evidence: "navigates" }), "C_consequential_write"],
  ["a planned link that leads nowhere", click("Mark as paid", "link", { targetHref: "#" }), "C_consequential_write"],
  ["unknown button that discloses", click("Actions", "button", { evidence: "discloses", evidenceRoute: "/app" }), "A_read"],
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
check("evidence: another screen with a new status message → none", observedEvidence(pageOf([], { statuses: ["3 results"] }), pageOf([], { url: "/app/list", statuses: ["3 results", "Marked as paid"] })) === undefined);
check("evidence: a status message that was already there → navigates", observedEvidence(pageOf([], { statuses: ["3 results"] }), pageOf([], { url: "/app/list", statuses: ["3 results"] })) === "navigates");
check("evidence: a dialog with a new status message → none", observedEvidence(base, pageOf([], { dialogs: ["Copy"], statuses: ["Project duplicated"] })) === undefined);
const formField = el("Amount", "textbox", { inForm: true });
check("evidence: a record page → none", observedEvidence(base, pageOf([], { url: "/app/orders/1042" })) === undefined && observedEvidence(base, pageOf([], { url: "/app/orders/1042", fields: [formField] })) === undefined);
check("evidence: a record's view without a form → none", observedEvidence(base, pageOf([], { url: "/app/orders/1042/receipt", fields: [el("Search", "textbox")] })) === undefined && observedEvidence(base, pageOf([], { url: "/app/view?order=1042" })) === undefined);
check("evidence: a form about a record → navigates", observedEvidence(base, pageOf([], { url: "/app/payments/PAY-3020/refund", fields: [formField] })) === "navigates" && observedEvidence(base, pageOf([], { url: "/app/new?lead=L-1001", fields: [formField] })) === "navigates");
check("evidence: nothing visible happened → none", observedEvidence(base, pageOf([])) === undefined);

const toggles: [string, SemanticElement, boolean][] = [
  ["a switch in a form", el("Row level security", "switch", { inForm: true }), true],
  ["a checkbox in a form", el("Primary key", "checkbox", { inForm: true }), true],
  ["a switch outside a form", el("Dark mode", "switch"), false],
  ["a checkbox outside a form", el("Weekly digest", "checkbox"), false],
  ["a destructive switch in a form", el("Delete account after export", "switch", { inForm: true }), false],
  ["a destructive switch outside", el("Publish site", "switch"), false],
  ["a destructive checkbox in a form", el("Suspend user", "checkbox", { inForm: true }), false],
  ["a commit switch in a form", el("Activate billing", "switch", { inForm: true }), false],
];
for (const [name, t, may] of toggles) check(`toggle probe: ${name} is ${may ? "tried" : "left alone, with a reason"}`, (toggleNotTriedReason(t) === undefined) === may, toggleNotTriedReason(t));

/** Discovery over a fake driver: one page, the elements given, every action logged. Escape or a click in the dialog closes it. */
async function discoverOn(elements: SemanticElement[], dialog?: string) {
  const log: string[] = [];
  let open = Boolean(dialog);
  const now = () => {
    const shown = elements.filter((e) => open || !e.inDialog);
    return pageOf(shown.filter((e) => ["button", "link", "menuitem", "tab"].includes(e.role)), { elements: shown, fields: shown.filter((e) => e.role === "switch" || e.role === "checkbox"), dialogs: open ? [dialog!] : [], fingerprint: open ? "with dialog" : "plain" });
  };
  const driver = {
    goto: async (url: string) => { log.push(`goto ${url}`); return { ...now(), url }; },
    snapshot: () => ({ page: now(), elements: new Map() }),
    perform: async (a: Action) => { log.push(`${a.kind} ${a.targetName ?? a.value}`); open = false; return { ok: true, action: a, page: now(), durationMs: 1 }; },
  } as unknown as IframeDriver;
  const graph = createGraph("g");
  await explore({ driver, startUrl: "/app", appName: "App", graph });
  return { log: log.slice(1), notTried: Object.fromEntries(graph.nodes.filter((n) => n.data?.notTried).map((n) => [n.label, n.data!.notTried])) };
}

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

interface AppRunOptions { answers?: ("granted" | "denied")[]; onAsk?: (app: FakeApp, n: number) => void; policy?: Partial<RunPolicy>; step?: Partial<WorkflowStep>; workflow?: Workflow; decider?: Decider }
/** A run over a fake application that resolves controls the way the real driver does. Approvals are granted unless `answers` says otherwise. */
async function appRun(app: FakeApp, actions: Action[], o: AppRunOptions = {}) {
  const asked: Omit<ApprovalRequest, "id" | "runId" | "requestedAt">[] = [];
  const events: { type: string; data?: Record<string, unknown>; message?: string }[] = [];
  const workflow = o.workflow ?? workflowOf(stepOf(actions, o.step));
  const r = await runWorkflow({ driver: app.driver, workflow, requirements: [], context: {}, actor: "agent", decider: o.decider, policy: { steps: workflow.steps.map((s) => s.id), ...o.policy }, hooks: { onEvent: (type, data, _s, message) => events.push({ type, data, message }), requestApproval: async (q) => { asked.push(q); o.onAsk?.(app, asked.length); return o.answers?.[asked.length - 1] ?? { decision: "granted", ticked: (q.boxes ?? []).map((b) => b.key) }; } } });
  return { app, asked, events, outcome: r.outcome, error: r.error, shown: JSON.stringify({ asked: asked.map((a) => `${a.title} :: ${a.summary}`), clicked: app.clicked, outcome: r.outcome, error: r.error }) };
}
const chooser = (pick: (names: string[]) => string): Decider => ({
  name: "Jev", lastError: null,
  chooseControl: async (i: { candidates: SemanticElement[] }) => { const c = i.candidates.find((x) => x.name === pick(i.candidates.map((y) => y.name)))!; return { key: c.key, name: c.name, probability: 0.95, confidence: 0.9, latencyMs: 1 }; },
  chooseField: async () => null, chooseMapping: async () => null, assessCommits: async () => null, assessJudgment: async () => null,
}) as unknown as Decider;

async function liveControlCases() {
  // Whose evidence it is
  for (const [a, b, same] of [["Open table", "Open the table…", true], ["Categoría", "categoria", true], ["複製", "複製", true], ["Open trial", "Start trial", false], ["Duplicate", "Duplicate and send", false], ["Duplicate", "Duplicate all", false], ["Refund payment", "Confirm payment", false], ["View customer", "View customers", false], ["複製", "送信", false], ["…", "!", false], [undefined, "x", false]] as [string | undefined, string, boolean][])
    check(`names ${JSON.stringify(a)} and ${JSON.stringify(b)} are ${same ? "one control" : "two controls"}`, sameControlName(a, b) === same);
  const seenOn = click("Duplicate", "menuitem", { evidence: "discloses", evidenceRoute: "/app/projects" });
  const at = (over: object) => evidenceFor(seenOn, { name: "Duplicate", role: "menuitem", route: "/app/projects", ...over });
  check("evidence counts for the same name, role, screen and dialog only", at({}) === "discloses" && [{ name: "Duplicate all" }, { role: "button" }, { route: "/app/invoices" }, { dialogName: "Copies" }].every((over) => at(over) === undefined));

  for (const [planned, live] of [["Duplicate invoice", ["Submit invoice", "View history"]], ["Convert to opportunity", ["Assign opportunity", "Mark as nurturing"]], ["Refund payment", ["Confirm payment", "Send receipt"]], ["Open trial", ["Start trial"]]] as [string, string[]][]) {
    const r = await appRun(fakeApp(pageWith(live.map((n) => element(n, "menuitem")))), [click(planned, "menuitem", { evidence: "discloses", evidenceRoute: "/app", targetCommit: false })], { answers: ["denied"] });
    check(`evidence: "${planned}" is gone and "${live[0]}" shares a word with it → asks, naming both; denied → not clicked`, r.asked.length === 1 && r.asked[0].title === `Click ${live[0]}` && r.asked[0].plannedName === planned && r.asked[0].summary.includes(planned) && r.app.clicked.length === 0, r.shown);
  }
  const twins = await appRun(fakeApp(pageWith([element("送信", "menuitem", { key: "menuitem:unnamed" })])), [click("複製", "menuitem", { target: "menuitem:unnamed", evidence: "discloses", evidenceRoute: "/app" })], { answers: ["denied"] });
  check("evidence: two names that share a key are still two controls", twins.asked.length === 1 && twins.app.clicked.length === 0, twins.shown);
  const elsewhere = await appRun(fakeApp(pageWith([element("Duplicate", "menuitem")], { url: "/app/invoices" })), [seenOn], { answers: ["denied"] });
  check("evidence: seen on another screen → asks and says where it was seen", elsewhere.asked.length === 1 && elsewhere.asked[0].summary.includes("/app/projects") && elsewhere.app.clicked.length === 0, elsewhere.shown);
  const record = await appRun(fakeApp(pageWith([element("Duplicate", "menuitem")], { url: "/app/leads/L-2" })), [{ ...seenOn, evidenceRoute: "/app/leads/:id" }]);
  check("evidence: another record of the same screen → routine", record.asked.length === 0 && record.app.clicked.join() === "Duplicate", record.shown);
  const chosen = await appRun(fakeApp(pageWith([element("Archive copy", "button"), element("Duplicate item", "button")])), [click("Promote", "button", { evidence: "discloses", evidenceRoute: "/app" })], { answers: ["denied"], decider: chooser(() => "Duplicate item") });
  check("evidence: the decision model's choice is another control → asks", chosen.asked.length === 1 && chosen.asked[0].title === "Click Duplicate item" && chosen.app.clicked.length === 0, chosen.shown);
  const deadLink = await appRun(fakeApp(pageWith([element("Mark as paid", "link", { href: "#" })])), [click("Mark as paid", "link")], { answers: ["denied"] });
  check("a live link that leads nowhere asks like a button", deadLink.asked.length === 1 && deadLink.app.clicked.length === 0, deadLink.shown);
  const realLink = await appRun(fakeApp(pageWith([element("Mark as paid", "link", { href: "/app/paid" })])), [click("Mark as paid", "link")]);
  check("a live link with a destination is navigation", realLink.asked.length === 0 && realLink.app.clicked.length === 1, realLink.shown);

  // Whose approval it is
  const commitStep = { commit: true, anchor: {} };
  const submit = (name: string) => click(name, "button", { targetCommit: true });
  const renamed = await appRun(fakeApp(pageWith([element("Assign owner", "button")])), [submit("Submit")], { answers: ["denied"], step: commitStep });
  check("approval: the commit re-grounds to the only commit control → the request names it, and the planned name", renamed.asked[0]?.title === "Click Assign owner" && /"Assign owner"/.test(renamed.asked[0].summary) && /called "Submit"/.test(renamed.asked[0].summary) && renamed.asked[0].control?.name === "Assign owner" && renamed.asked[0].commit === true && renamed.app.clicked.length === 0, renamed.shown);
  const two = [element("Assign owner", "button"), element("Create backup", "button")];
  const model = await appRun(fakeApp(pageWith(two)), [submit("Submit request")], { step: commitStep, decider: chooser(() => "Assign owner") });
  check("approval: nothing is asked about a control that is not there; the model's choice is asked about by its own name", model.asked.length === 1 && model.asked[0].title === "Click Assign owner" && model.app.clicked.join() === "Assign owner", model.shown);
  const swapped = await appRun(fakeApp(pageWith([element("Confirm", "button")])), [submit("Confirm")], { step: commitStep, onAsk: (app) => app.show([element("Confirm", "button", { dialogName: "Delete existing records?" })]) });
  check("approval: a delete dialog opens while the request is open → the approved name in it is not clicked", swapped.asked.length === 1 && swapped.app.clicked.length === 0 && /never/.test(swapped.error ?? ""), swapped.shown);
  const moved = await appRun(fakeApp(pageWith([element("Confirm", "button")])), [submit("Confirm")], { step: commitStep, answers: ["granted", "denied"], onAsk: (app, n) => { if (n === 1) app.show([element("Confirm", "button", { dialogName: "Assign owner" })]); } });
  check("approval: the same name in another dialog asks again and says why; denied → not clicked", moved.asked.length === 2 && /You approved "Confirm" a moment ago/.test(moved.asked[1].summary) && moved.asked[1].control?.dialog === "Assign owner" && moved.app.clicked.length === 0, moved.shown);
  const sections = await appRun(fakeApp(pageWith([element("Submit", "button", { region: "Billing" }), element("Submit", "button", { key: "button:submit@shipping", region: "Shipping" })])), [submit("Submit")], { step: commitStep, answers: ["granted", "denied"], onAsk: (app, n) => { if (n === 1) app.show([element("Submit", "button", { region: "Shipping" })]); } });
  check("approval: a control of the same name and key in another section asks again", sections.asked.length === 2 && sections.app.clicked.length === 0, sections.shown);
  // The approval dialog takes the focus and the application closes its menu: the run opens it again, and the right one.
  const popup = (name: string) => element(name, "button", { popup: true, expanded: false });
  const bar = [popup("Account"), popup("More")];
  const menus: Record<string, SemanticElement[]> = { Account: [element("Profile", "menuitem"), element("Sign out", "menuitem")], More: [element("Create refund", "menuitem"), element("View customer", "menuitem")] };
  const refund = await appRun(fakeApp(pageWith(bar), (name, app) => app.show(menus[name] ? [...bar, ...menus[name]] : [element("Amount", "textbox")])), [click("More", "button"), click("Refund payment", "menuitem", { evidence: "navigates", evidenceRoute: "/app" })], { onAsk: (app) => app.show(bar) });
  check("approval: a menu that closed while the request was open is opened again, and only the approved item is clicked", refund.asked.length === 1 && refund.app.clicked[refund.app.clicked.length - 1] === "Create refund" && !refund.app.clicked.some((c) => /Profile|Sign out|View/.test(c)) && refund.outcome === "completed", refund.shown);
  let travelled = false;
  const during = await appRun(fakeApp(pageWith([element("Next", "button")]), undefined, (app) => { if (!travelled) app.show([element("Next", "button", { dialogName: "Delete all records?" })]); travelled = true; }), [click("Next", "button")]);
  check("the driver asks once more right before the click: a dialog that opened meanwhile stops it", during.app.clicked.length === 0 && /never/.test(during.error ?? ""), during.shown);
  let failedOnce = false;
  const retry = await appRun(fakeApp(pageWith([element("Submit", "button")]), () => { if (!failedOnce) { failedOnce = true; return "the page was busy"; } }), [submit("Submit")], { step: commitStep });
  check("approval: a retry on the very same control does not ask twice", retry.asked.length === 1 && retry.app.clicked.length === 2 && retry.outcome === "completed", retry.shown);

  // Validation repair
  const consent = (invalid = false) => element("I confirm", "checkbox", { invalid });
  const deleting = await appRun(fakeApp(pageWith([consent(), element("Confirm", "button")]), (_n, app) => app.show([consent(true), element("Confirm", "button", { dialogName: "Delete existing records?" })], { alerts: ["Please tick the box"] })), [submit("Confirm")], { step: commitStep });
  check("repair: the second commit click is judged again; destructive now → not performed", deleting.app.clicked.join() === "Confirm" && deleting.asked.length === 1 && deleting.outcome === "abandoned", deleting.shown);
  const same = await appRun(fakeApp(pageWith([consent(), element("Confirm", "button")]), (_n, app) => { if (!app.page.fields[0].checked) app.show([consent(true), element("Confirm", "button")], { alerts: ["Please tick the box"] }); else app.show([element("Done", "button")], { url: "/app/1042" }); }), [submit("Confirm")], { step: commitStep, answers: ["granted"] });
  check("repair: a box the person did not tick in the approval is not ticked afterwards: the run ends and names it [V3]", same.app.clicked.join() === "Confirm" && same.asked.length === 1 && same.outcome === "abandoned" && /I confirm \(you did not tick it\)/.test(same.error ?? "") && !same.app.page.fields[0].checked, same.shown);
  const late = element("Extra checks", "checkbox", { invalid: true });
  const brought = await appRun(fakeApp(pageWith([element("Confirm", "button")]), (_n, app) => { if (!app.page.fields[0]?.checked) app.show([late, element("Confirm", "button")], { alerts: ["Please tick the box"] }); else app.show([element("Done", "button")], { url: "/app/1042" }); }), [submit("Confirm")], { step: commitStep });
  check("repair: what is entered after an approval is in another one before the next click [V4, R4-C6]", brought.app.clicked.join() === "Confirm,Confirm" && brought.asked.length === 2 && !brought.asked[0].boxes && brought.asked[1].boxes?.[0].required === true && brought.outcome === "completed", brought.shown);
  const ready = await appRun(fakeApp(pageWith([consent(), element("Confirm", "button")]), (_n, app) => app.show([element("Done", "button")], { url: "/app/1042" })), [submit("Confirm")], { step: commitStep });
  check("repair: a box that was ticked in the approval needs no second one", ready.app.clicked.join() === "Confirm" && ready.asked.length === 1 && ready.outcome === "completed", ready.shown);
  const auto = await appRun(fakeApp(pageWith([element("Name", "textbox"), element("Next", "button")]), (_n, app) => app.show([element("Name", "textbox", { invalid: true }), element("Next", "button", { dialogName: "Delete all records?" })], { alerts: ["Name is required"] })), [click("Next", "button")], { policy: { commits: "auto" } });
  check("repair: also with automatic commits a click that became destructive is not performed", auto.app.clicked.join() === "Next" && auto.outcome === "abandoned", auto.shown);

  // An approval given outside the run (Get It Done)
  const outside = fakeApp(pageWith([element("Create opportunity", "button")]));
  const approved = liveCommit(outside.driver, submit("Create opportunity"))!;
  const covered = await appRun(outside, [submit("Create opportunity")], { step: commitStep, policy: { approved } });
  check("approved outside the run: the approved control is clicked without asking again", covered.asked.length === 0 && covered.app.clicked.join() === "Create opportunity", covered.shown);
  const other = await appRun(fakeApp(pageWith([element("Assign owner", "button")])), [submit("Create opportunity")], { step: commitStep, policy: { approved }, answers: ["denied"] });
  check("approved outside the run: another control asks", other.asked.length === 1 && other.asked[0].title === "Click Assign owner" && other.app.clicked.length === 0, other.shown);
  check("approved outside the run: no live control → nothing to approve", liveCommit(fakeApp(pageWith([])).driver, submit("Create")) === null);

  // Demonstration
  const traced = (name: string, extra: Partial<TraceEvent> = {}): TraceEvent => ({ t: 1, kind: "click", key: `button:${name.toLowerCase().replace(/[^a-z0-9]+/g, "-")}`, name, role: "button", route: "/app", stateLabel: "App", fingerprint: "f", heading: "App", ...extra });
  const rebuild = (e: TraceEvent, states: DiscoveredState[] = []) => reconstructWorkflow([e], { states, startUrl: "/app", planner: "heuristic" }).workflow;
  for (const name of ["Add more seats", "Load more credit", "Escalate details to regulator", "Showcase publicly"]) {
    const workflow = rebuild(traced(name));
    const r = await appRun(fakeApp(pageWith([element(name, "button")])), [], { workflow, answers: ["denied"] });
    check(`demonstration: "${name}" is a click, not a disclosure by its name, and asks`, workflow.steps[0].actions[0].kind === "click" && r.asked.length === 1 && r.app.clicked.length === 0, r.shown);
    const old = await appRun(fakeApp(pageWith([element(name, "button")])), [{ kind: "expand", target: `button:${name}`, targetName: name, targetRole: "button", label: `Expand ${name}` }], { answers: ["denied"] });
    check(`demonstration: an expand of "${name}" in an older workflow asks when the live control discloses nothing`, old.asked.length === 1 && old.app.clicked.length === 0, old.shown);
  }
  const section = rebuild(traced("Governance settings", { discloses: true }));
  const opened = await appRun(fakeApp(pageWith([element("Governance settings", "button", { expanded: false })])), [], { workflow: section });
  check("demonstration: a control that had aria-expanded is a disclosure and runs as routine", section.steps[0].actions[0].kind === "expand" && opened.asked.length === 0 && opened.app.clicked.length === 1, opened.shown);
  const seenState = { id: "p", label: "Projects", route: "/app/projects", path: [seenOn], page: pageWith([]) } as unknown as DiscoveredState;
  const item = (route: string) => rebuild(traced("Duplicate", { key: seenOn.target, role: "menuitem", route }), [seenState]);
  const invoices = await appRun(fakeApp(pageWith([element("Duplicate", "menuitem")], { url: "/app/invoices" })), [], { workflow: item("/app/invoices"), answers: ["denied"] });
  check("demonstration: evidence of a control of the same name on another screen is not copied", !item("/app/invoices").steps[0].actions[0].evidence && invoices.asked.length === 1 && invoices.app.clicked.length === 0, invoices.shown);
  const copied = item("/app/projects").steps[0].actions[0];
  check("demonstration: evidence from the same screen is, with the screen", copied.evidence === "discloses" && copied.evidenceRoute === "/app/projects", JSON.stringify(copied));
}

void (async () => {
  await liveControlCases();
  const flips = await discoverOn([el("Publish site", "switch"), el("Suspend user", "checkbox", { inForm: true }), el("Dark mode", "switch"), el("Nullable", "checkbox", { inForm: true })]);
  check("discovery: only the harmless toggle inside a form is flipped, on and off", flips.log.join(" | ") === "check Nullable | check Nullable", flips.log.join(" | "));
  check("discovery: the toggles left alone are on their nodes with the reason", ["Publish site", "Suspend user", "Dark mode"].every((n) => flips.notTried[n]) && !flips.notTried.Nullable, JSON.stringify(flips.notTried));
  const deadLink = await discoverOn([el("Submit order", "link", { href: "#", commit: true, commitReason: { class: "commit", why: "x" } }), el("Details", "link", { href: "#" })]);
  check("discovery: links that lead nowhere are recorded with the reason and never activated", deadLink.log.length === 0 && Boolean(deadLink.notTried["Submit order"] && deadLink.notTried.Details), JSON.stringify(deadLink));
  const wizard = await discoverOn([el("Continue to payout", "button")]);
  check("discovery: a wizard button that says more than Continue is not clicked", wizard.log.length === 0, wizard.log.join(" | "));
  for (const [title, names, expected] of [["Drop table orders?", ["Continue", "Leave"], "press Escape"], ["Data quality reminder", ["OK", "Done", "I understand"], "press Escape"], ["Cancel subscription?", ["Cancel"], "press Escape"], ["Cancel subscription?", ["Cancel", "Keep it"], "press Escape"], ["Delete all records?", ["Continue", "Cancel"], "press Escape"]] as [string, string[], string][]) {
    const left = await discoverOn(names.map((n) => el(n, "button", { inDialog: true, dialogName: title })), title);
    check(`discovery leaves "${title}" [${names.join(", ")}] with: ${expected}`, left.log[0] === expected, left.log.join(" | "));
  }

  const unknown = el("Duplicate", "menuitem");
  const denied = await gateRun(click("Duplicate", "menuitem", { targetCommit: false }), unknown);
  check("gate: an unknown click asks; denied → not performed", denied.asked.length === 1 && denied.performed.length === 0 && denied.outcome === "abandoned" && denied.events.includes("approval_denied"), JSON.stringify(denied));
  const granted = await gateRun(click("Duplicate", "menuitem"), unknown, { approve: true });
  check("gate: approved → performed once, asked once", granted.asked.length === 1 && granted.performed.length === 1 && granted.outcome === "completed", JSON.stringify(granted));
  const never = await gateRun(click("Duplicate", "menuitem"), unknown, { approve: true, c: "never" });
  check("gate: a contract that says never for class C → not asked, not performed", never.asked.length === 0 && never.performed.length === 0 && /never/.test(never.error ?? ""), JSON.stringify(never));
  const vouched = await gateRun(click("Duplicate", "menuitem", { evidence: "discloses", evidenceRoute: "/app" }), unknown);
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
  const renamed = await gateRun(click("Convert to opportunity", "menuitem", { evidence: "navigates", evidenceRoute: "/app", targetCommit: false }), el("Create opportunity from lead", "menuitem", { commit: true, commitReason: { class: "commit", why: 'a commit: "create" in its name' } }), { regrounded: ["only menu item sharing a word with the old name"] });
  check("gate: a menu item renamed to commit wording asks, with the name now, the name observed and the reason", renamed.asked.length === 1 && renamed.performed.length === 0 && ["Create opportunity from lead", "Convert to opportunity", "a commit"].every((t) => renamed.asked[0].includes(t)), renamed.asked[0]);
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
  const byName = await appRun(fakeApp(pageWith([element("I understand", "button"), element("Create", "button")])), demonstrated, { answers: ["granted", "denied"], step: { commit: true, anchor: { elementName: "I understand" } } });
  check("gate: in a demonstrated step the acknowledgement is asked about as what it is, and the commit after it as the commit", byName.asked.length === 2 && byName.asked[0].commit === false && byName.asked[1].commit === true && /click create/.test(byName.asked[1].summary) && byName.app.clicked.join() === "I understand", JSON.stringify(byName.asked));
  const simulated = await gateRun(click("Create", "button", { targetCommit: true }), el("Create", "button", { commit: true }), { commits: "auto", step: { commit: true, anchor: { elementName: "Create" } } });
  check("gate: commits auto → the commit proceeds without asking", simulated.asked.length === 0 && simulated.performed.length === 1);

  const step = stepOf([click("Actions", "button"), click("Duplicate", "menuitem")]);
  check("stepTrust: a step with an unknown click is class C and asks", stepTrust(step, workflowOf(step), undefined, []).actionClass === "C_consequential_write" && stepTrust(step, workflowOf(step), undefined, []).decision === "prepare_ask");

  console.log(failed ? `\n${failed} check(s) failed` : "\nALL PASS");
  process.exit(failed ? 1 : 0);
})();
