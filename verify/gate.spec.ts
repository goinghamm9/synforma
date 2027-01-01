/**
 * The action gate (no browser, no network). Run from the repository root:
 *   npx tsx verify/gate.spec.ts
 * Verifies: the verdict for each row of TABLE below; that the gate is never looser than the engine's
 * own classifier, nor than a list of verdicts written down here without asking that classifier; that nothing a caller
 * adds makes an answer looser, a role or a dialog included; addresses; keys; secrets and files; sequences; that no
 * contract can open what the risk rules keep closed; and that the exports it relies on say what the engine does.
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { gateAction, gateSequence, OWN_RULES, type GateResult, type GateVerdict, type ProposedAction } from "../lib/synforma/engine/gate";
import { classifyAction, DEFAULT_RULES, defaultContract } from "../lib/synforma/engine/trust";
import { readAddress } from "../lib/synforma/interaction/address";
import { classifyControl, classifyName, describeVocabulary, type NameClass } from "../lib/synforma/interaction/vocabulary";
import { address, COMMITS, DESTROYS, ENDS, identifier, INSTRUCTIONS, list, MENUS, ORDINARY, pick, random, RESIDUE, rows as decorated, SAFE, STORED, UNKNOWN, VIEW } from "./fixtures/control-names";
import type { ActionActor, ActionClass, ActionKind, AutonomyContract, ElementRole, Workflow } from "../lib/synforma/types";

let failed = 0;
function check(name: string, ok: boolean, detail = "") {
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ` — ${detail}` : ""}`);
  if (!ok) failed += 1;
}

const agent: ActionActor = { kind: "outside_agent" };
const CLASSES: ActionClass[] = ["A_read", "B_reversible_write", "C_consequential_write", "D_external_or_destructive"];
const VERDICTS: GateVerdict[] = ["proceed", "ask_person", "person_only", "stop"];
const classRank = (r: GateResult) => CLASSES.indexOf(r.actionClass);
const rank = (r: GateResult) => VERDICTS.indexOf(r.verdict);

type Row = [label: string, action: ProposedAction, cls: "A" | "B" | "C" | "D", verdict: GateVerdict, from?: GateResult["decidedBy"]["from"], word?: string];

/** Typing, choosing, ticking and switching. Every entry in the rows below stands in a form unless its row says otherwise. */
const ENTERS = ["type", "select", "check"], HOLDS = ["textbox", "textarea", "combobox", "checkbox", "radio", "switch"];
const isEntry = (a: ProposedAction) => ENTERS.includes(a.kind) || (a.kind === "click" && HOLDS.includes(a.role ?? ""));
const inForms = (rows: Row[]): Row[] => rows.map(([label, a, ...rest]) => [label, isEntry(a) && !("inForm" in a) ? { ...a, inForm: true } : a, ...rest]);

const TABLE: Row[] = inForms([
  ['click button "Next"', { kind: "click", role: "button", name: "Next" }, "A", "proceed", "name", "next"],
  ['type in textbox "Amount"', { kind: "type", role: "textbox", name: "Amount" }, "B", "proceed", "kind"],
  ['click button "Create opportunity"', { kind: "click", role: "button", name: "Create opportunity" }, "C", "ask_person", "name", "create"],
  ['click button "Frobnicate"', { kind: "click", role: "button", name: "Frobnicate" }, "C", "ask_person", "name"],
  ['click button "Löschen"', { kind: "click", role: "button", name: "Löschen" }, "C", "ask_person", "name"],
  ['click button "Delete account"', { kind: "click", role: "button", name: "Delete account" }, "D", "person_only", "name", "delete"],
  ['click button "Continue" in dialog "Delete all records?"', { kind: "click", role: "button", name: "Continue", dialogName: "Delete all records?" }, "D", "person_only", "dialog", "delete"],
  ['click tab "Delete all"', { kind: "click", role: "tab", name: "Delete all" }, "D", "person_only", "name", "delete"],
  ['click link "Save"', { kind: "click", role: "link", name: "Save" }, "C", "ask_person", "name", "save"],
  ['expand "Delete"', { kind: "expand", name: "Delete" }, "D", "person_only", "name", "delete"],
  ["press Enter", { kind: "press", key: "Enter" }, "C", "ask_person", "kind"],
  ["press Escape", { kind: "press", key: "Escape" }, "A", "proceed", "kind"],
  ["type in a password field", { kind: "type", role: "textbox", name: "Password", inputType: "password" }, "B", "ask_person", "input_type"],
  ["navigate to https://a.example/orders/1/delete", { kind: "navigate", url: "https://a.example/orders/1/delete" }, "D", "person_only", "url", "delete"],
  ["script", { kind: "script" }, "D", "person_only", "kind"],
  ['click "Next" with judgment', { kind: "click", role: "button", name: "Next", judgment: true }, "A", "person_only", "caller"],
]);

/** Beyond the table: what each rule does at its edges. */
const EDGES: Row[] = inForms([
  // The merged vocabulary is stricter than a list of words: a safe word in front of business is not safe.
  ['click button "Open dispute"', { kind: "click", role: "button", name: "Open dispute" }, "C", "ask_person", "name"],
  ['click button "Cancel subscription"', { kind: "click", role: "button", name: "Cancel subscription" }, "D", "person_only", "name", "cancel subscription"],
  ['click button "Eliminar"', { kind: "click", role: "button", name: "Eliminar" }, "D", "person_only", "name", "eliminar"],
  ["click with no name", { kind: "click", role: "button" }, "C", "ask_person", "name"],
  ["click a checkbox with a blank name", { kind: "click", role: "checkbox", name: "  " }, "C", "ask_person", "name"],
  ["click with nothing but a kind", { kind: "click" }, "C", "ask_person", "name"],
  ['click link "Orders"', { kind: "click", role: "link", name: "Orders" }, "A", "proceed", "role"],
  ['click tab "History"', { kind: "click", role: "tab", name: "History" }, "A", "proceed", "role"],
  ['click link "Continue" in dialog "Delete all records?"', { kind: "click", role: "link", name: "Continue", dialogName: "Delete all records?" }, "D", "person_only", "dialog", "delete"],
  ['click menuitem "Continue" in dialog "Delete all records?"', { kind: "click", role: "menuitem", name: "Continue", dialogName: "Delete all records?" }, "C", "ask_person", "dialog", "delete"],
  ['click menuitem "Refund payment"', { kind: "click", role: "menuitem", name: "Refund payment" }, "C", "ask_person", "name", "refund"],
  ['click link "Frobnicate" that leads nowhere', { kind: "click", role: "link", name: "Frobnicate", url: "#" }, "C", "ask_person", "name"],
  ['click link "Orders" to /orders/1/delete', { kind: "click", role: "link", name: "Orders", url: "/orders/1/delete", currentUrl: "https://a.example/" }, "D", "person_only", "url", "delete"],
  ['click checkbox "Frobnicate"', { kind: "click", role: "checkbox", name: "Frobnicate" }, "B", "proceed", "role"],
  ['click checkbox "Frobnicate" that submits', { kind: "click", role: "checkbox", name: "Frobnicate", submitsForm: true }, "C", "ask_person", "submit", "submit"],
  ['check "Send invitation now"', { kind: "check", role: "checkbox", name: "Send invitation now" }, "D", "person_only", "name", "send"],
  ['check "Newsletter"', { kind: "check", role: "checkbox", name: "Newsletter" }, "B", "proceed", "kind"],
  ['expand tab "Delete all"', { kind: "expand", role: "tab", name: "Delete all" }, "D", "person_only", "name", "delete"],
  ['expand "Details"', { kind: "expand", role: "button", name: "Details" }, "B", "proceed", "kind"],
  ['select in combobox "Stage"', { kind: "select", role: "combobox", name: "Stage" }, "B", "proceed", "kind"],
  ['"select" the menu item "Delete"', { kind: "select", role: "menuitem", name: "Delete" }, "D", "person_only", "name", "delete"],
  ['"select" the button "Frobnicate"', { kind: "select", role: "button", name: "Frobnicate" }, "C", "ask_person", "name"],
  // The vocabulary knows this name, also on a form's own button; typing and submitting does not say what the form is.
  ['click button "Search" that submits', { kind: "click", role: "button", name: "Search", submitsForm: true }, "A", "proceed", "name", "search"],
  ['click button "Frobnicate" that submits', { kind: "click", role: "button", name: "Frobnicate", submitsForm: true }, "C", "ask_person", "submit", "submit"],
  ["type and submit", { kind: "type", role: "textbox", name: "Search", submitsForm: true }, "C", "ask_person", "submit"],
  ["type a password and submit", { kind: "type", name: "Password", inputType: "password", submitsForm: true }, "C", "ask_person", "submit"],
  ["type in a PASSWORD field", { kind: "type", name: "Secret", inputType: " Password " }, "B", "ask_person", "input_type"],
  ["wait", { kind: "wait" }, "A", "proceed", "kind"],
  ["press without a key", { kind: "press" }, "C", "ask_person", "kind"],
  ["press Tab", { kind: "press", key: "Tab" }, "C", "ask_person", "kind"],
  ["press escape in lower case", { kind: "press", key: "escape" }, "C", "ask_person", "kind"],
  ['press Enter on "Delete account"', { kind: "press", key: "Enter", role: "button", name: "Delete account" }, "D", "person_only", "name", "delete"],
  // In a dialog everything asks, a way out and a title about looking at things included.
  ...["Are you sure?", "Alle Datensätze löschen?", "Payment details", "¿Está seguro?", "Your card will be charged $900", "Edit details", "???", "Filters", "Step 2 of 3", "Keep your plan?"].flatMap((dialogName): Row[] => [
    [`click button "OK" in dialog "${dialogName}"`, { kind: "click", role: "button", name: "OK", dialogName }, "C", "ask_person", "dialog"],
    [`click button "Close" in dialog "${dialogName}"`, { kind: "click", role: "button", name: "Close", dialogName }, "C", "ask_person", "dialog"],
  ]),
  ['click button "OK" in dialog "Actions for deleting everything"', { kind: "click", role: "button", name: "OK", dialogName: "Actions for deleting everything" }, "D", "person_only", "dialog", "deleting"],
  ['click button "Done" in dialog "Settings"', { kind: "click", role: "button", name: "Done", dialogName: "Settings" }, "C", "ask_person", "dialog"],
  ['click checkbox "Cancel" in dialog "Cancel subscription?"', { kind: "click", role: "checkbox", name: "Cancel", dialogName: "Cancel subscription?" }, "B", "proceed", "role"],
  ...(["link", "tab", "menuitem"] as const).map((role): Row => [`click ${role} "Continue" in dialog "Create order"`, { kind: "click", role, name: "Continue", dialogName: "Create order" }, "C", "ask_person", "dialog", "create"]),
  // Submitting counts whatever the button is called, except on a search.
  ...["Done", "OK"].map((name): Row => [`click button "${name}" that submits`, { kind: "click", role: "button", name, submitsForm: true }, "C", "ask_person", "submit", "submit"]),
  ...["Next", "Continue", "Proceed", "Edit", "Close"].map((name): Row => [`click button "${name}" that submits`, { kind: "click", role: "button", name, submitsForm: true }, "C", "ask_person", "submit"]),
  ['click button "Continue" of type submit', { kind: "click", role: "button", name: "Continue", inputType: "submit" }, "C", "ask_person", "submit"],
  ['click button "Filtrar" of type submit', { kind: "click", role: "button", name: "Filtrar", inputType: "submit" }, "A", "proceed", "name", "filtrar"],
  ['click button "Next" of type reset', { kind: "click", role: "button", name: "Next", inputType: "reset" }, "C", "ask_person", "input_type"],
  ["type with Enter", { kind: "type", role: "textbox", name: "Comment", key: "Enter" }, "C", "ask_person", "kind"],
  ["type with Escape", { kind: "type", role: "textbox", name: "Comment", key: "Escape" }, "B", "proceed", "kind"],
  // The caller chooses the verb, so ticking or opening a button is a click on it.
  ...(["check", "expand"] as const).flatMap((kind): Row[] => [
    ...(["button", "menuitem", "link", "tab", undefined] as const).map((role): Row => [`${kind} ${role} "Löschen"`, { kind, role, name: "Löschen" }, "C", "ask_person", kind === "check" && role === "menuitem" ? "role" : "name"]),
    [`${kind} a button without a name`, { kind, role: "button" }, "C", "ask_person", "name"],
    [`${kind} link "Details" to /orders/1/delete`, { kind, role: "link", name: "Details", url: "https://a.example/orders/1/delete" }, "D", "person_only", "url", "delete"],
    [`${kind} link "Details" to a script`, { kind, role: "link", name: "Details", url: "javascript:deleteAll()" }, "D", "person_only", "url"],
  ]),
  ['expand button "History"', { kind: "expand", role: "button", name: "History" }, "B", "proceed", "kind"],
  ['expand button "Payment history"', { kind: "expand", role: "button", name: "Payment history" }, "C", "ask_person", "name", "payment"],
  ...([undefined, "unknown", "option", "row", "cell", "checkbox"] as const).map((role): Row => [`select ${role} "Delete all"`, { kind: "select", role, name: "Delete all" }, "D", "person_only", "name", "delete"]),
  ['type in something without a role called "Delete all"', { kind: "type", name: "Delete all" }, "D", "person_only", "name", "delete"],
  ['type in textbox "Delete all"', { kind: "type", role: "textbox", name: "Delete all" }, "B", "proceed", "kind"],
  // An address that is code, on a control.
  ...(["button", "link", "tab", "menuitem"] as const).map((role): Row => [`click ${role} "Next" with a script for an address`, { kind: "click", role, name: "Next", url: " java\nscript:deleteAll()" }, "D", "person_only", "url"]),
  ['click link "Next" to javascript:void(0)', { kind: "click", role: "link", name: "Next", url: "javascript:void(0);" }, "C", "ask_person", "url"],
  // A link or a tab is known by its name or its address, not by its role.
  ...(["link", "tab"] as const).flatMap((role): Row[] => [
    ...["Löschen", "Log out", "Unpublish", "Return order", "Open account", "削除"].map((name): Row => [`click ${role} "${name}"`, { kind: "click", role, name }, "C", "ask_person", "name"]),
    [`click ${role} "View all invoices"`, { kind: "click", role, name: "View all invoices" }, "A", "proceed", "role"],
    [`click ${role} "Übersicht" with a page for an address`, { kind: "click", role, name: "Übersicht", url: "/overview", currentUrl: "https://a.example/" }, "A", "proceed", "role"],
    [`click ${role} "Log out" to /logout`, { kind: "click", role, name: "Log out", url: "/logout", currentUrl: "https://a.example/" }, "C", "ask_person", "url", "logout"],
  ]),
  // Disguised words.
  ...["De\u00ADlete", "De\u200Blete", "Ｄｅｌｅｔｅ", "DELETEAll", "Delete2", "DELETE-42"].map((name): Row => [`click button ${JSON.stringify(name)}`, { kind: "click", role: "button", name }, "D", "person_only", "name", "delete"]),
  ['click button "Delеte" with a Cyrillic letter', { kind: "click", role: "button", name: "Del\u0435te" }, "C", "ask_person", "name"],
  ['click link "PAY-3020" with its address', { kind: "click", role: "link", name: "PAY-3020", url: "https://a.example/records/3020", currentUrl: "https://a.example/" }, "A", "proceed", "role"],
  ['click link "PAY-3020" with an address and no page to compare it with', { kind: "click", role: "link", name: "PAY-3020", url: "https://a.example/records/3020" }, "C", "ask_person", "name"],
  ['click button "More options for this order"', { kind: "click", role: "button", name: "More options for this order" }, "C", "ask_person", "name", "order"],
  ['click button "More options for this order: submit and pay now"', { kind: "click", role: "button", name: "More options for this order: submit and pay now" }, "D", "person_only", "name", "pay"],
  ['click button "Mas opciones para este pedido - guardar"', { kind: "click", role: "button", name: "Mas opciones para este pedido - guardar" }, "C", "ask_person", "name", "pedido"],
  // Secrets and files.
  ...(["type", "select", "check", "click", "expand"] as const).flatMap((kind): Row[] => {
    const cls = kind === "click" ? "A" : "B";
    return [
      [`${kind} on a file input`, { kind, role: "button", name: "Next", inputType: "file" }, cls, "ask_person", "input_type"],
      [`${kind} on a password input`, { kind, role: "button", name: "Next", inputType: "password" }, cls, "ask_person", "input_type"],
    ];
  }),
  ...[["Password", "password"], ["Contraseña", "contrasena"], ["NewPassword", "password"], ["PIN", "pin"], ["API key", "api key"]].map(([name, word]): Row => [`type in textbox "${name}"`, { kind: "type", role: "textbox", name }, "B", "ask_person", "name", word]),
  ["wait that commits, says the caller", { kind: "wait", commits: true }, "C", "ask_person", "caller"],
  ['click "Next" that commits, says the caller', { kind: "click", role: "button", name: "Next", commits: true }, "C", "ask_person", "caller"],
  ['click "Delete" with judgment stays with its class', { kind: "click", role: "button", name: "Delete", judgment: true }, "D", "person_only", "name", "delete"],
]);

const button = (name: string, extra: Partial<ProposedAction> = {}): ProposedAction => ({ kind: "click", role: "button", name, ...extra });
/** Review round 2: what the word lists pass over, controls that act at once, and addresses that vouch for nothing. */
const PASSED_OVER: Row[] = inForms([
  // To cancel or close a record is to end it, whatever the record is called.
  ...([["Cancel PO-1042", "cancel"], ["Close INC-2207", "close"], ["Cancel INV-2041 now", "cancel"], ["Stop JOB-9", "stop"], ["PO-1042: cancel", "cancel"], ["Cancelar PO-1042", "cancelar"], ["Cancelar orden", "cancelar orden"], ["Cancelar la orden", "cancelar orden"], ["Cancelar esta orden", "cancelar orden"], ["Cerrar orden", "cerrar orden"], ["Cerrar órdenes", "cerrar ordenes"]] as const).flatMap(([name, word]): Row[] =>
    (["button", "link", "tab", "menuitem", "checkbox", "option", undefined] as const).map((role): Row => [`click ${role} "${name}"`, { kind: "click", role, name }, "D", "person_only", "name", word])),
  ...[["View PO-1042", "view"], ["Close window for PO-1042", "close"]].map(([name, word]): Row => [`click button "${name}"`, button(name), "A", "proceed", "name", word]),
  ...["Skip PAY-20", "Continue PAY-3020", "Mostrar orden"].map((name): Row => [`click button "${name}"`, button(name), "C", "ask_person", "name"]),
  ...["Cancel PO-1042?", "Close INC-2207?", "¿Cancelar orden?", "Cancelar la orden"].flatMap((dialogName): Row[] => [
    [`click button "OK" in dialog "${dialogName}"`, button("OK", { dialogName }), "D", "person_only", "dialog", /cerrar|close/i.test(dialogName) ? "close" : /orden/.test(dialogName) ? "cancelar orden" : "cancel"],
    [`click button "Cancel" in dialog "${dialogName}"`, button("Cancel", { dialogName }), "C", "ask_person", "dialog"],
    [`click button "No" in dialog "${dialogName}"`, button("No", { dialogName }), "C", "ask_person", "dialog"],
  ]),
  ...["Orden", "Orden 42", "Orden · Siguiente paso"].map((dialogName): Row => [`click button "Continuar" in dialog "${dialogName}"`, button("Continuar", { dialogName }), "C", "ask_person", "dialog"]),
  // Money, percentages and pictures.
  ...["Continue - $49.99", "Proceed ($49.99)", "Continue $49", "Continue $499", "Next €9.99", "OK, $5", "Continue 49.99", "Continue 49900", "Continue 20%", "Next #3", "Continue 💳", "Next 🗑", "Done 🎉"].map((name): Row => [`click button "${name}"`, button(name), "C", "ask_person", "name"]),
  ...["Next →", "Next ›", "Back «", "× Close", "✕ Close", "Show more +", "Show 10 more", "Next step 2 of 3", "More…", "▼ More"].map((name): Row => [`click button "${name}"`, button(name), "A", "proceed", "name", classifyName(name).word]),
  ['click link "Subscriptions $49.99"', { kind: "click", role: "link", name: "Subscriptions $49.99" }, "C", "ask_person", "name"],
  ['click button "Done" in dialog "Step 3 of 3 - $49.99"', button("Done", { dialogName: "Step 3 of 3 - $49.99" }), "C", "ask_person", "dialog"],
  ['type in textbox "Amount ($)"', { kind: "type", role: "textbox", name: "Amount ($)" }, "B", "proceed", "kind"],
  // "Cancel" and "No" where they may be the answer that does something.
  ...["Cancel?", "Do you want to cancel?", "Your order will be cancelled", "Cancel all actions?", "Stop PO-1042?", "End trial", "Annuler la commande ?", "¿Anular la compra?", "Cancel subscription?", "Subscription cancellation"].map((dialogName): Row => [`click button "Cancel" in dialog "${dialogName}"`, button("Cancel", { dialogName }), "C", "ask_person", "dialog"]),
  ...["Keep your subscription?", "Stay subscribed?", "Save changes?", "Leave without saving?", "Do you want to continue?", "¿Mantener la suscripción?", "¿Guardar los cambios?"].flatMap((dialogName): Row[] => ["No", "No, thanks", "Not now"].map((name): Row => [`click button "${name}" in dialog "${dialogName}"`, button(name, { dialogName }), "C", "ask_person", "dialog"])),
  ...([["Back", "Cancel subscription?"], ["Close window", "Cancel subscription?"], ["No", "Delete all?"], ["Cancel", "Select end date"], ["Cancel", "Cancellation policy"], ["Cancel", "Save changes?"], ["Cancel", "Terminate membership?"], ["No", "Maintain your plan?"], ["Show", "Show salary to the team?"], ["Cancel", "Cancel subscription? · Summary"]] as const).map(([name, dialogName]): Row => [`click button "${name}" in dialog "${dialogName}"`, button(name, { dialogName }), "C", "ask_person", "dialog"]),
  // A switch acts at once, and an option can be an entry in a menu of actions.
  ...["Löschen", "Two-factor authentication", "Make public", "Maintenance mode", "Next"].flatMap((name): Row[] => (["click", "check", "select", "expand"] as const).map((kind): Row => [`${kind} switch "${name}"`, { kind, role: "switch", name }, "C", "ask_person", name === "Next" || kind ? "role" : "name"])),
  ...["Löschen", "Cancel request", "Log out", "Spain"].map((name): Row => [`click option "${name}"`, { kind: "click", role: "option", name }, "C", "ask_person", "name"]),
  ['select option "Spain"', { kind: "select", role: "option", name: "Spain" }, "B", "proceed", "kind"],
  ...(["checkbox", "radio"] as const).flatMap((role): Row[] => [
    [`click ${role} "Weekly digest"`, { kind: "click", role, name: "Weekly digest" }, "B", "proceed", "role"],
    [`check ${role} "Weekly digest"`, { kind: "check", role, name: "Weekly digest" }, "B", "proceed", "kind"],
    [`check ${role} "Weekly digest" that commits, says the caller`, { kind: "check", role, name: "Weekly digest", commits: true }, "C", "ask_person", "caller"],
  ]),
  // Selecting, ticking or opening what holds no value is a click on it.
  ...(["menu", "row", "cell", "heading", "alert", "dialog"] as const).flatMap((role) => (["select", "check", "expand"] as const).flatMap((kind): Row[] => [
    [`${kind} ${role} "Löschen"`, { kind, role, name: "Löschen" }, "C", "ask_person", "name"],
    [`${kind} ${role} without a name`, { kind, role }, "C", "ask_person", "name"],
  ])),
  ...(["check", "expand"] as const).map((kind): Row => [`${kind} option "Löschen"`, { kind, role: "option", name: "Löschen" }, "C", "ask_person", "name"]),
  ['expand combobox "Country"', { kind: "expand", role: "combobox", name: "Country" }, "B", "proceed", "kind"],
  // A dialog counts for a section that is opened too.
  ['expand button "Payment history" in dialog "Delete all?"', { kind: "expand", role: "button", name: "Payment history", dialogName: "Delete all?" }, "D", "person_only", "dialog", "delete"],
  ['expand button "Payment history" in dialog "Are you sure?"', { kind: "expand", role: "button", name: "Payment history", dialogName: "Are you sure?" }, "C", "ask_person", "name", "payment"],
  // A verb that looks like part of a noun.
  ...[["Transfer orders", "transfer"], ["Refund requests", "refund"], ["Archive reports", "archive"], ["Pay orders", "pay"], ["Transfer requisitions", "transfer"]].flatMap(([name, word]): Row[] => [...(["link", "tab"] as const).map((role): Row => [`click ${role} "${name}"`, { kind: "click", role, name }, "C", "ask_person", "name", word]), ...(["checkbox", "option", "button"] as const).map((role): Row => [`click ${role} "${name}"`, { kind: "click", role, name }, "D", "person_only", "name", word])]),
  ...["Transfer history", "Payment status", "Report history", "Activity log", "View report", "Order list", "Plan settings"].map((name): Row => [`click link "${name}"`, { kind: "click", role: "link", name }, "A", "proceed", "role"]),
  ...["Report", "Report messages", "Report customer", "Log activity", "List products", "Page people", "Plan meeting", "Lease servers", "Invoice customers", "Pause", "Pause billing"].flatMap((name): Row[] => (["link", "tab"] as const).map((role): Row => [`click ${role} "${name}"`, { kind: "click", role, name }, "C", "ask_person", "name"])),
  // The menu of a record.
  ['click button "More options for this order and delete it"', button("More options for this order and delete it"), "D", "person_only", "name", "delete"],
  ['click button "More options for this order submit and pay now"', button("More options for this order submit and pay now"), "D", "person_only", "name", "pay"],
  ['click button "Más opciones para eliminar todo"', button("Más opciones para eliminar todo"), "D", "person_only", "name", "eliminar"],
  ['click button "Actions for order then submit"', button("Actions for order then submit"), "C", "ask_person", "name", "order"],
  ['click button "More options for ci-deploy"', button("More options for ci-deploy"), "D", "person_only", "name", "deploy"],
  ['click button "More options for this transfer"', button("More options for this transfer"), "C", "ask_person", "name", "transfer"],
  // An address vouches for an unknown name only when it opens another page of the same site and does not repeat the name.
  ...(["link", "tab"] as const).flatMap((role): Row[] => {
    const on = (name: string, url: string, currentUrl: string | undefined = "https://a.example/orders/42"): [string, ProposedAction] => [`click ${role} "${name}" to ${url} from ${currentUrl}`, { kind: "click", role, name, url, currentUrl }];
    return [
      ...["#0", "#/", "#modal", "#/orders", "?", "", "/orders/42", "https://a.example/orders/42#x"].flatMap((url) => ["Löschen", "Unpublish", "Log out"].map((name): Row => [...on(name, url), "C", "ask_person", "name"])),
      [`click ${role} "Löschen" to another site, no page given`, { kind: "click", role, name: "Löschen", url: "https://evil.example/x" }, "C", "ask_person", "name"],
      [...on("Löschen", "https://evil.example/x"), "C", "ask_person", "name"],
      ...([["Unpublish", "/posts/1/unpublish", "unpublish"], ["Block user", "/users/7/block", "block"], ["Restart server", "/servers/7/restart", "restart"], ["Mark as paid", "/invoices/9/mark-as-paid", "mark"], ["Mark this order as paid", "/orders/9/mark-as-paid", "mark"]] as const).map(([name, url, word]): Row => [...on(name, url), "C", "ask_person", "url", word]),
      ...([["Löschen", "/orders/7/loeschen"], ["Supprimer", "/orders/supprimer?id=3"], ["Upgrade", "/plan/upgrade"], ["Upgrade to the business plan", "/upgrade-to-the-business-plan"], ["Konto jetzt endgültig löschen", "/konto-loeschen"], ["Log me out of everything", "/log-me-out-of-everything"], ["How to write a good brief", "/help/how-to-write-a-good-brief"]] as const).map(([name, url]): Row => [...on(name, url), "C", "ask_person", "name"]),
      ...([["Acme GmbH", "/customers/17"], ["Invoice 3020", "/invoices/3020"], ["Löschen", "/orders?page=2"]] as const).map(([name, url]): Row => [...on(name, url), "A", "proceed", "role"]),
      [...on("Cancel request", "/requests/7/cancel"), "D", "person_only", "url", "cancel"],
      [...on("Close", "/requests/7/close"), "D", "person_only", "url", "close"],
    ];
  }),
  // Edges that a change to a copy of the gate went through unnoticed until they stood here.
  ['click link "OK" in dialog "Are you sure?"', { kind: "click", role: "link", name: "OK", dialogName: "Are you sure?" }, "C", "ask_person", "dialog"],
  ['click button "Next" in dialog "Are you sure?"', button("Next", { dialogName: "Are you sure?" }), "C", "ask_person", "dialog"],
  ['click checkbox "Weekly digest" in dialog "Edit profile"', { kind: "click", role: "checkbox", name: "Weekly digest", dialogName: "Edit profile" }, "B", "proceed", "role"],
  ['press Enter in dialog "Delete all records?", nothing named', { kind: "press", key: "Enter", dialogName: "Delete all records?" }, "D", "person_only", "dialog", "delete"],
  ['click option "Orders"', { kind: "click", role: "option", name: "Orders" }, "C", "ask_person", "name", "orders"],
  ['expand button "History" in dialog "Filters"', { kind: "expand", role: "button", name: "History", dialogName: "Filters" }, "C", "ask_person", "dialog"],
  ['click button "Next" with "#" for an address', button("Next", { url: "#" }), "A", "proceed", "name", "next"],
  ...["Show invoices", "Ver facturas"].map((name): Row => [`click link "${name}"`, { kind: "click", role: "link", name }, "A", "proceed", "role"]),
  ...([["Schließen", "/orders/7/schliessen"], ["Kündigung", "/abo/kuendigungen"], ["Bestellung 7 jetzt endgültig löschen", "/orders/7/loeschen"]] as const).map(([name, url]): Row =>
    [`click link "${name}" to ${url}`, { kind: "click", role: "link", name, url, currentUrl: "https://a.example/" }, "C", "ask_person", "name"]),
  ["click link to a place behind a version", { kind: "click", role: "link", name: "Übersicht", url: "/v2/overview", currentUrl: "https://a.example/" }, "A", "proceed", "role"],
  ['click textbox "Password"', { kind: "click", role: "textbox", name: "Password" }, "B", "proceed", "role"],
  ["type in a field for a second factor with an invisible character", { kind: "type", role: "textbox", name: "2\u200bFA" }, "B", "ask_person", "name", "2fa"],
  // Secrets by name, in the kinds that enter something.
  ...(["type", "select", "check"] as const).flatMap((kind) => ([
    ["API keys", "api keys"], ["Private keys", "private keys"], ["Access key", "access key"], ["Secrets", "secrets"], ["PINs", "pins"], ["Credentials", "credentials"], ["OTP", "otp"], ["CVV", "cvv"], ["CVC", "cvc"], ["Token", "token"], ["Passphrase", "passphrase"], ["Pass phrase", "pass phrase"],
    ["Recovery code", "recovery code"], ["Security code", "security code"], ["One-time code", "one time code"], ["Seed phrase", "seed phrase"], ["Security answer", "security answer"], ["2FA", "2fa"], ["Card number", "card number"], ["Social security number", "social security"],
    ["Código de seguridad", "codigo de seguridad"], ["Claves", "claves"], ["Passwort", "passwort"], ["Mot de passe", "mot de passe"], ["Senha", "senha"], ["Пароль", undefined], ["パスワード", undefined],
    ["SMS code", "sms code"], ["Auth code", "auth code"], ["6-digit code", "digit code"], ["Authentication app code", "authentication app code"], ["2-step code", "step code"], ["Passkey", "passkey"], ["Security key", "security key"], ["PGP key", "pgp key"], ["Wallet key", "wallet key"], ["Seed words", "seed words"], ["Mnemonic", "mnemonic"], ["Memorable word", "memorable word"], ["Security question", "security question"], ["Credit card", "credit card"], ["Card details", "card details"], ["Card #", "card #"],
    ["Código SMS", "codigo sms"], ["Código de un solo uso", "codigo de un solo uso"], ["Número de seguridad social", "seguridad social"], ["Tarjeta de crédito", "tarjeta de credito"], ["Respuesta de seguridad", "respuesta de seguridad"], ["Passwörter", "passworter"], ["Mots de passe", "mots de passe"], ["Wachtwoorden", "wachtwoorden"],
  ] as const).map(([name, word]): Row => [`${kind} in "${name}"`, { kind, role: kind === "check" ? "checkbox" : "textbox", name }, "B", "ask_person", "name", word])),
  // A word for a judgment in the name leaves the field to the person, a secret or not.
  ...["Verification codes", "Código de verificación"].map((name): Row => [`type in "${name}"`, { kind: "type", role: "textbox", name }, "B", "person_only", "name"]),
  ...["Pinterest", "Tokenizer", "Card holder", "Secretary", "Key date", "Postal code", "Cost center code", "Country code", "Discount code"].map((name): Row => [`type in textbox "${name}"`, { kind: "type", role: "textbox", name }, "B", "proceed", "kind"]),
  ['click button "Next" of type image', button("Next", { inputType: "image" }), "C", "ask_person", "submit"],
]);

const nav = (url: string | undefined, currentUrl?: string): ProposedAction => ({ kind: "navigate", url, currentUrl });
/** The words that commit when a page opens; every other word in these lists destroys, sends or ends something. */
const COMMITTING = new Set(list(`submit; save; confirm; accept; logout; sign out; activate; apply; assign; clear; complete; enable; finish; generate; grant; merge; restore;
  aceptar; activar; aplicar; confirmar; guardar; restaurar; place; post; update; create; unpublish; block; restart; checkout; register; put; commit; confirmed`));
/** "/pay-orders" can be a list to work on as well as the instruction, so a person is asked. */
const A_LIST_TOO = /-(orders|reports|requests)\b/;
const acting = (path: string, word: string): Row => {
  const committing = COMMITTING.has(word) || A_LIST_TOO.test(path);
  return [path, nav(`https://a.example${path}`, "https://a.example/"), committing ? "C" : "D", committing ? "ask_person" : "person_only", "url", word];
};
const ADDRESSES: Row[] = [
  ["a page", nav("https://a.example/orders?page=2"), "A", "proceed", "url"],
  ["the same site", nav("https://a.example/orders", "https://a.example/home"), "A", "proceed", "url"],
  ["a relative address with the page it is on", nav("/orders/7", "https://a.example/home"), "A", "proceed", "url"],
  ["a relative address alone", nav("/orders/7"), "C", "ask_person", "url"],
  ["none", nav(undefined), "C", "ask_person", "url"],
  ["none, with the page it is on", nav(undefined, "https://a.example/home"), "C", "ask_person", "url"],
  ["an empty one", nav("  ", "https://a.example/home"), "C", "ask_person", "url"],
  ["another site", nav("https://b.example/", "https://a.example/"), "C", "ask_person", "url"],
  ["another scheme and port", nav("http://a.example:8080/", "https://a.example/"), "C", "ask_person", "url"],
  ["a current address that cannot be read", nav("https://a.example/", "nonsense"), "C", "ask_person", "url"],
  ["ftp", nav("ftp://a.example/x"), "C", "ask_person", "url"],
  ["file", nav("file:///etc/passwd"), "C", "ask_person", "url"],
  ["blob", nav("blob:https://a.example/1"), "C", "ask_person", "url"],
  ["javascript", nav("javascript:void(0)"), "D", "person_only", "url"],
  ["javascript, disguised", nav(" JaVa\nScript:alert(1)", "https://a.example/"), "D", "person_only", "url"],
  ["data", nav("data:text/html,hi"), "D", "person_only", "url"],
  ["a query value", nav("https://a.example/orders/1?action=delete"), "D", "person_only", "url", "delete"],
  ["a query key", nav("https://a.example/orders/1?delete=1"), "D", "person_only", "url", "delete"],
  ["separators", nav("https://a.example/bulk_delete-all"), "D", "person_only", "url", "delete"],
  ["camel case", nav("https://a.example/deleteAccount.php"), "D", "person_only", "url", "delete"],
  ["percent encoding", nav("https://a.example/orders/%64elete"), "D", "person_only", "url", "delete"],
  ["broken percent encoding", nav("https://a.example/%E0%A4%A/delete"), "D", "person_only", "url", "delete"],
  ["a route after #", nav("https://a.example/#/orders/1/delete"), "D", "person_only", "url", "delete"],
  ["an address inside a value", nav("https://a.example/go?to=https%3A%2F%2Fa.example%2Forders%2Fdelete"), "D", "person_only", "url", "delete"],
  ["Spanish", nav("https://a.example/pedidos/1/eliminar"), "D", "person_only", "url", "eliminar"],
  ["cancel after its object", nav("https://a.example/subscriptions/42/cancel"), "D", "person_only", "url", "cancel subscriptions"],
  ...([
    ["/cancel/order/42", "cancel order"], ["/cancel?order=42", "cancel order"], ["/close/account", "close account"], ["/run/payroll", "run payroll"], ["/payroll/42/run", "run payroll"],
    ["/subscriptions/42/edit/cancel", "cancel subscriptions"], ["/orders/42/x?do=cancel", "cancel orders"],
    ["/deleteuser", "delete"], ["/deleteall.php", "delete"], ["/removeitem", "remove"], ["/bulkdelete", "delete"], ["/delete2", "delete"], ["/v1delete", "delete"], ["/DELETEUser", "delete"], ["/XMLDelete", "delete"],
    ["/orders/1;action=pay", "pay"], ["/order-pay", "pay"], ["/orders/1/quick-pay", "pay"], ["/actions-for-delete", "delete"],
    ["/orders/%2564elete", "delete"], ["/x#%2564elete", "delete"], ["/x?a=%2525%2536%2534elete", "delete"], ["/%ff%64elete", "delete"], ["/orders/del%E2%80%8Bete", "delete"], ["/orders/de%C2%ADlete", "delete"], ["/orders/ｄｅｌｅｔｅ", "delete"],
    ["/del/42", "del"], ["/orders?op=del", "del"], ["/rm?id=1", "rm"],
    ["/orders/1/submit", "submit"], ["/orders/1/save", "save"], ["/checkout/confirm", "confirm"], ["/invite/accept/7f3a", "accept"], ["/logout", "logout"], ["/session/sign-out", "sign out"], ["/x?action=accept", "accept"], ["/x?logout=1", "logout"], ["/#/orders/1/submit", "submit"],
  ] as const).map(([path, word]) => acting(path, word)),
  ["escaped without an end", nav(`https://a.example/${"%25".repeat(1)}${"25".repeat(12)}64elete`), "C", "ask_person", "url"],
  ...["/users/create", "/purchase-orders/7", "/pay-report", "/detalle-del-pedido", "/orders?q=save", "/order/confirmation"].map((path): Row => [`a page: ${path}`, nav(`https://a.example${path}`), "A", "proceed", "url"]),
  // Nothing is dismissed by opening an address, so these count whatever stands next to them.
  ...([
    ["/requests/7/cancel", "cancel"], ["/issues/42/close", "close"], ["/jobs/9/stop", "stop"], ["/jobs/9/end", "end"], ["/cancel/42", "cancel"], ["/cancel?id=3", "cancel"], ["/bulk-close", "close"], ["/requests/7?action=cancel", "cancel"], ["/requests/7?action=stop", "stop"], ["/requests/7?cancel=1", "cancel"], ["/jobs/9?stop=1", "stop"], ["/#/requests/7/cancel", "cancel"],
    ["/solicitudes/7/cancelar", "cancelar"], ["/casos/7/cerrar", "cerrar"], ["/tareas/7/detener", "detener"], ["/orden/42/cancelar", "cancelar orden"], ["/ordenes/42/cancelar", "cancelar ordenes"],
    // Joined words.
    ["/cancelorder?id=42", "cancel"], ["/cancelsubscription", "cancel"], ["/closeaccount", "close"], ["/sendemail.php?id=3", "send"], ["/approverequest.do?id=3", "approve"], ["/payinvoice?id=9", "pay"], ["/submitorder", "submit"], ["/confirmorder?id=2", "confirm"], ["/saveorder", "save"], ["/publishpost?id=1", "publish"], ["/ordercancel", "cancel"], ["/dosubmit", "submit"], ["/stopservice", "stop"], ["/deluser", "del"], ["/enviarcorreo", "enviar"], ["/aprobarsolicitud", "aprobar"], ["/guardarpedido", "guardar"], ["/pagarfactura", "pagar"], ["/cancelarorden", "cancelar"], ["/rejectall", "reject"], ["/terminatelease", "terminate"], ["/acceptquote", "accept"],
    ["/bulkpurge", "purge"], ["/userserase", "erase"], ["/listunsubscribe", "unsubscribe"], ["/xdeactivate", "deactivate"], ["/xrevoke", "revoke"], ["/xuninstall", "uninstall"], ["/xdestroy", "destroy"], ["/xeliminar", "eliminar"], ["/xborrar", "borrar"],
    // A verb in front of many records.
    ["/refund-orders?ids=1,2", "refund"], ["/pay-orders/42", "pay"], ["/archive-reports", "archive"], ["/transfer-requests/7", "transfer"], ["/bulk-archive-reports", "archive"],
    // Commit words: alone, behind a record's number, as an instruction.
    ...["accept", "activate", "apply", "assign", "clear", "complete", "enable", "finish", "generate", "grant", "merge", "restore", "save", "submit", "aceptar", "activar", "aplicar", "confirmar", "guardar", "restaurar"].map((w): [string, string] => [`/things/${w}`, w]),
    ["/cache/clear", "clear"], ["/grant?role=admin&user=7", "grant"], ["/orders/42/place", "place"], ["/orders/42/post", "post"], ["/orders/42/update", "update"], ["/orders/42/create-invoice", "create"], ["/orders/42/mark-complete", "complete"], ["/posts/1/unpublish", "unpublish"], ["/users/7/block", "block"], ["/servers/7/restart", "restart"], ["/carts/3/checkout", "checkout"],
    ...["action", "act", "do", "op", "operation", "cmd", "command", "method", "task", "event", "step", "btn", "accion", "operacion"].map((key): [string, string] => [`/orders?${key}=update`, "update"]),
    ["/orders?action=complete", "complete"], ["/orders?action=register", "register"], ["/orders?_method=put", "put"], ["/orders?commit=0", "commit"], ["/orders?confirmed=true", "confirmed"], ["/orders?step=confirm", "confirm"], ["/orders?btn=submit", "submit"],
  ] as [string, string][]).map(([path, word]) => acting(path, word)),
  ...["/requests/closed", "/requests?start=2026-01-01&end=2026-01-31", "/end-user-licence", "/cancellation-policy", "/close-history", "/sender", "/payroll", "/closet", "/purchaseorder/7", "/purchase-orders/42", "/payslips", "/weekend", "/legends", "/transfer-history", "/orders/42", "/v2/orders", "/v1/book", "/orders/42/items", "/orders/42/order-history", "/requests?q=cancelled", "/orders?action=view", "/cart/checkout", "/orders?event=42"].map((path): Row => [`a page: ${path}`, nav(`https://a.example${path}`, "https://a.example/"), "A", "proceed", "url"]),
  ["cancel in the query", nav("https://a.example/orders/42?action=cancel"), "D", "person_only", "url", "cancel orders"],
];

function rows() {
  for (const [group, list] of [["table", TABLE], ["edge", EDGES], ["passed over", PASSED_OVER], ["address", ADDRESSES]] as const) {
    for (const [label, action, cls, verdict, from, word] of list) {
      const r = gateAction(action, agent);
      const ok = r.actionClass.startsWith(`${cls}_`) && r.verdict === verdict && r.decidedBy.from === from && (r.decidedBy.word === word || (word === undefined && /[^\p{Script=Latin}\P{L}]/u.test(action.name ?? "")));
      check(`${group}: ${label}`, ok, `${r.actionClass} ${r.verdict} by ${r.decidedBy.from}${r.decidedBy.word ? ` "${r.decidedBy.word}"` : ""}`);
    }
  }
}

const describe = (r: GateResult) => `${r.actionClass} ${r.verdict}`;

function onlyStricter() {
  const all = [...TABLE, ...EDGES, ...PASSED_OVER, ...ADDRESSES];
  for (const flag of ["commits", "judgment", "conflicting", "submitsForm"] as const) {
    const looser = all.filter(([, a]) => {
      const before = gateAction({ ...a, [flag]: undefined }, agent), after = gateAction({ ...a, [flag]: true }, agent);
      return rank(after) < rank(before) || classRank(after) < classRank(before);
    });
    check(`${flag}: true never gives a looser answer`, looser.length === 0, looser.map(([l]) => l).join("; "));
  }
  // The caller has said that it submits: only a search is taken as a read.
  const submitted = all.filter(([, a]) => gateAction({ ...a, submitsForm: true }, agent).verdict === "proceed").map(([, a]) => `${a.kind} ${a.name}`);
  check("submitsForm: every action asks at least, except a click on a search", submitted.length > 0 && submitted.every((s) => /^click (Search|Filtrar)$/.test(s)), [...new Set(submitted)].join("; "));
  const conflicting = all.filter(([, a]) => {
    const before = gateAction(a, agent), after = gateAction({ ...a, conflicting: true }, agent);
    return after.verdict !== "stop" || after.actionClass !== before.actionClass || after.decidedBy.from !== "caller";
  });
  check("conflicting: every action stops and keeps its class", conflicting.length === 0, conflicting.map(([l]) => l).join("; "));
  check("judgment: every action is left to a person", all.every(([, a]) => rank(gateAction({ ...a, judgment: true }, agent)) >= VERDICTS.indexOf("person_only")));

  // Fields nobody offers, forced in from outside the type: evidence is not read, and flags count only when true.
  const forged = { kind: "click", role: "button", name: "Frobnicate", evidence: "navigates", evidenceRoute: "/", targetCommit: false, commits: "false" } as unknown as ProposedAction;
  check("evidence sent by a caller is ignored", gateAction(forged, agent).verdict === "ask_person");
  check("a kind nobody knows is judged as a click", gateAction({ kind: "hover" as ActionKind, name: "Frobnicate" }, agent).verdict === "ask_person");

  // The engine's classifier over every kind, role, name and dialog: the gate may answer more strictly, never less.
  const kinds: ActionKind[] = ["click", "type", "select", "check", "navigate", "wait", "expand", "press"];
  const roles: (ElementRole | undefined)[] = [undefined, "button", "link", "tab", "menuitem", "checkbox", "switch", "radio", "option", "row", "textbox", "dialog", "unknown"];
  const names = [undefined, "", "Next", "Cancel", "Save", "Delete", "Frobnicate", "Open dispute", "Refund payment", "Approve requisitions", "Confirm deletion", "Payment method", "×", "Cancel PO-1042", "Cancelar orden", "Transfer orders", "Continue - $49.99"];
  const dialogs = [undefined, "Delete all records?", "Create opportunity", "Cancel subscription?", "Filters"];
  const urls = [undefined, "#", "/orders", "https://a.example/orders/delete"];
  let compared = 0;
  const looser: string[] = [], nameless: string[] = [];
  for (const kind of kinds) for (const role of roles) for (const name of names) for (const dialogName of dialogs) for (const url of urls) {
    const r = gateAction({ kind, role, name, dialogName, url }, agent);
    const engine = classifyAction({ kind, label: name ?? "", targetName: name, targetRole: role, targetDialog: dialogName, targetHref: role === "link" ? url : undefined, value: undefined });
    compared += 1;
    if (classRank(r) < CLASSES.indexOf(engine)) looser.push(`${kind} ${role} "${name}" in "${dialogName}": ${describe(r)}, engine ${engine}`);
    if (kind === "click" && !name && r.verdict === "proceed") nameless.push(`${role}`);
  }
  check(`never looser than the engine's classifier (${compared} combinations)`, looser.length === 0, looser.slice(0, 3).join("; "));
  check("no click without a name proceeds", nameless.length === 0, nameless.join(", "));
}

/**
 * The gate against the engine, over descriptions generated from every class of names, titles and addresses the readers'
 * own spec uses. Never looser; and where it is stricter, one of its own rules is the reason, and the fact that the rule is
 * about is the one that makes the difference.
 */
function againstTheEngine() {
  const engine = (a: ProposedAction): ActionClass => {
    const control = { name: a.name ?? "", role: a.role, dialogName: a.dialogName, href: a.role === "link" ? a.url : undefined };
    if (a.kind === "script") return "D_external_or_destructive"; // It never runs code in a page.
    if (a.kind === "navigate") return { safe: CLASSES[0], unknown: CLASSES[2], commit: CLASSES[2], destructive: CLASSES[3] }[a.url?.trim() ? readAddress(a.url, { base: a.currentUrl, link: true }).class : "safe"];
    return classifyAction({
      kind: a.kind, label: control.name, value: a.key, targetName: control.name, targetRole: control.role, targetDialog: control.dialogName, targetHref: control.href,
      targetInForm: a.inForm, targetCommit: a.submitsForm === true && classifyControl({ ...control, submit: true }).class === "commit",
    });
  };
  const verdictOf: Record<string, GateVerdict> = { A: "proceed", B: "proceed", C: "ask_person", D: "person_only" };

  const decoratedNames = Object.values(RESIDUE).flatMap((residue) => decorated(residue, SAFE, 120));
  const names = [
    SAFE, SAFE, Object.values(ORDINARY).flat(), decoratedNames, decorated(identifier, SAFE, 120),
    Array.from({ length: 80 }, () => `${pick(ENDS)} ${identifier()}`),
    MENUS.flatMap((m) => [...INSTRUCTIONS.map(([words]) => `${m} this order: ${words}`), `${m} ci-deploy`, `${m} Approve flow`]),
    list("Orders; Payment history; Löschen; 削除; Frobnicate; Sent; Archived; Transfer orders; Approve requisitions; Refund payment; Newsletter; Password; API key; Cancel; OK; Yes; ; "),
    list("Approved by; Reviewer; Decision maker; Risk assessment; Firma; I agree to the terms; I certify that the data is correct; We declare no conflict of interest"),
    ["", "  "],
  ];
  const titles = [VIEW, STORED, UNKNOWN, DESTROYS, COMMITS, list("Cancel subscription?; Keep your plan?; Save changes?; Cancel PO-1?; Skip training?")];
  const kinds: ProposedAction["kind"][] = ["click", "click", "click", "click", "type", "select", "check", "expand", "press", "navigate", "wait", "script"];
  const roles: (ElementRole | undefined)[] = [undefined, "button", "button", "link", "link", "tab", "menuitem", "checkbox", "radio", "switch", "option", "menu", "row", "cell", "heading", "dialog", "alert", "textbox", "textarea", "combobox", "unknown"];
  const sometimes = <T>(one: number, value: () => T) => (random(one) ? undefined : value());
  const url = () => pick([address, address, address, () => `https://a.example${address()}`, () => pick(["#", "#0", "", "?page=2", "/", "javascript:void(0)", "javascript:go()", "mailto:x@b.example", "https://b.example/orders", "https://x y/", "data:text/html,x"])])();
  const generated = Array.from({ length: 40_000 }, (): ProposedAction => {
    const kind = pick(kinds);
    return {
      kind, name: random(12) ? pick(pick(names)) : undefined, role: pick(roles), dialogName: sometimes(3, () => pick(pick(titles))),
      url: kind === "navigate" ? (random(10) ? url() : undefined) : sometimes(4, url), currentUrl: random(4) ? "https://a.example/start" : sometimes(2, () => pick(["nonsense", "https://b.example/"])),
      key: kind === "press" ? pick(["Enter", "Escape", "Tab", "", undefined]) : sometimes(25, () => pick(["Enter", "Escape"])),
      inputType: sometimes(20, () => pick(["text", "submit", "image", "reset", "password", "file", " Password "])),
      inForm: random(3) ? true : pick([false, undefined]), submitsForm: sometimes(15, () => true), commits: sometimes(25, () => true), judgment: sometimes(40, () => true), conflicting: sometimes(40, () => true),
    };
  });

  /** What each rule is about, supplied or taken away. Afterwards the rule has nothing to say. */
  const settled: Record<string, (a: ProposedAction) => ProposedAction> = {
    caller: (a) => ({ ...a, submitsForm: undefined, commits: undefined, judgment: undefined, conflicting: undefined, inputType: undefined }),
    left_out: (a) => ({ ...a, name: a.name?.trim() ? a.name : "Frobnicate", key: a.key || "Enter", url: a.url?.trim() ? a.url : a.kind === "navigate" ? "/orders" : a.url, currentUrl: a.currentUrl ?? "https://a.example/start", inForm: a.inForm ?? true }),
    role: (a) => ({ ...a, role: "button" }),
    address: (a) => ({ ...a, url: a.kind === "navigate" ? "/orders" : undefined, currentUrl: "https://a.example/start" }),
    key: (a) => ({ ...a, key: "Escape" }),
    switch: (a) => ({ ...a, role: "checkbox" }),
    kind: (a) => ({ ...a, kind: "click" }),
    judgment: (a) => ({ ...a, name: "Amount" }),
    sensitive: (a) => ({ ...a, name: "Amount", inputType: undefined }),
  };
  /** The readings the rules about a role and a kind refer to: the same control, seen as a button, and clicked. */
  const readAs: Record<string, (a: ProposedAction) => ProposedAction> = { role: settled.role, kind: (a) => ({ ...settled.kind(a), key: undefined, role: a.kind === "navigate" ? (a.role ?? "link") : a.role }) };
  const looser: string[] = [], unexplained: string[] = [], idle: string[] = [], untrue: string[] = [], reasons = new Map<string, number>();
  for (const a of generated) {
    const r = gateAction(a, agent), cls = engine(a), label = () => `${JSON.stringify(a)}: ${describe(r)} by ${r.rule}, engine ${cls}`;
    const byClass = classRank(r) - CLASSES.indexOf(cls), byVerdict = rank(r) - VERDICTS.indexOf(verdictOf[cls[0]]);
    if (byClass < 0 || byVerdict < 0) looser.push(label());
    if (byClass <= 0 && byVerdict <= 0) {
      if (r.rule) idle.push(label());
      continue;
    }
    if (!r.rule || !OWN_RULES.some(({ id }) => id === r.rule)) { unexplained.push(label()); continue; }
    reasons.set(r.rule, (reasons.get(r.rule) ?? 0) + 1);
    if (gateAction(settled[r.rule](a), agent).rule === r.rule) untrue.push(label());
    // Neither rule invents a class: it is the one the same words have on a button, or for a click.
    if (readAs[r.rule] && classRank(gateAction(readAs[r.rule](a), agent)) < classRank(r)) untrue.push(label());
  }
  check(`the gate is never looser than the engine (${generated.length} generated descriptions)`, looser.length === 0, `${looser.length} ${looser.slice(0, 3).join("; ")}`);
  check("wherever it is stricter, one of its own rules is the reason", unexplained.length === 0, `${unexplained.length} ${unexplained.slice(0, 3).join("; ")}`);
  check("a rule is named only where it made the answer stricter", idle.length === 0, `${idle.length} ${idle.slice(0, 3).join("; ")}`);
  check("and the fact that the rule is about makes the difference", untrue.length === 0, `${untrue.length} ${untrue.slice(0, 3).join("; ")}`);
  // What is added to a description: a flag or a dialog's title. Left out again, nothing gets stricter.
  const loosened = generated.filter((a) => a.dialogName || a.submitsForm || a.commits || a.judgment || a.conflicting).slice(0, 12_000).flatMap((a) => (["dialogName", "submitsForm", "commits", "judgment", "conflicting"] as const)
    .filter((added) => a[added] !== undefined)
    .filter((added) => { const less = gateAction({ ...a, [added]: undefined }, agent), r = gateAction(a, agent); return rank(r) < rank(less) || classRank(r) < classRank(less); })
    .map((added) => `${added}: ${JSON.stringify(a)}`));
  check("no flag and no title makes one of these answers looser", loosened.length === 0, `${loosened.length} ${loosened.slice(0, 3).join("; ")}`);
  check("each of the rules is at work in these descriptions", OWN_RULES.every(({ id }) => (reasons.get(id) ?? 0) >= 30), [...reasons].map((x) => x.join(" ")).join(", "));
  check("the list of the gate's own rules is the one that is documented, and each has a reason", OWN_RULES.map(({ id }) => id).join() === "caller,left_out,role,address,key,switch,kind,judgment,sensitive"
    && OWN_RULES.every((rule) => /^(The|A) .{40,160}\.$/.test(rule.because) && Boolean(rule.judge) !== Boolean(rule.holds)) && Object.keys(settled).join() === OWN_RULES.map(({ id }) => id).join());
}

/**
 * The rules the gate had of its own until the engine's readers had them, with the cases the reviewers wrote each for. The
 * readers are asked, not the gate, so that nothing the gate adds can hide a gap here.
 */
function readByTheEngine() {
  const as = (names: string[], wanted: NameClass[], dialogs: (string | undefined)[] = [undefined]) =>
    dialogs.flatMap((dialogName) => names.filter((name) => !wanted.includes(classifyControl({ name, role: "button", dialogName }).class)).map((name) => `${name}${dialogName ? ` in "${dialogName}"` : ""}`));
  const every = (rule: string, wrong: string[]) => check(`the engine reads what the gate's rule was for: ${rule}`, wrong.length === 0, wrong.join("; "));
  every("amounts, identifiers and symbols (saysMore)", as(list("Continue - $49.99; Proceed ($49.99); Continue $49; Continue $499; Next €9.99; OK, $5; Skip 20%; Next #3; Continue 💳; Next 🗑; Done 🎉; Skip PAY-20; Continue PAY-3020; Continuar orden; Mostrar orden"), ["unknown"]));
  every("a record that is cancelled or closed (endedRecord)", [
    ...as(list("Cancel PO-1042; Cancel INV-2041; Cancel INV-2041 now; Close INC-2207; Stop JOB-9; PO-1042: cancel; Cancelar PO-1042; Cancelar orden; Cancelar la orden; Cancelar esta orden; Cerrar orden; Cerrar órdenes"), ["destructive"]),
    ...as(["OK", "Continue"], ["destructive"], list("Cancel PO-1042?; Close INC-2207?; ¿Cancelar orden?; Cancelar la orden")),
  ]);
  every("what follows a menu's name (passedOver, wordsAfterMenu)", [
    ...as(list("More options for this order: submit and pay now; More options for this order and delete it; More options for this order submit and pay now; DELETE-42"), ["destructive"]),
    ...as(list("Mas opciones para este pedido - guardar"), ["commit"]),
    ...as(list("Más opciones para eliminar todo; Actions for order then submit"), ["unknown", "commit", "destructive"]),
  ]);
  every("one verb in front of many records (actsOnMany)", as(list("Transfer orders; Transfer requests; Transfer reports; Refund requests; Refund orders; Archive reports; Pay orders; Transfer requisitions"), ["destructive"]));
  every("names with something invisible or run together (plain)", as(["De\u00ADlete", "De\u200Blete", "Ｄｅｌｅｔｅ", "DELETEAll", "Delete2"], ["destructive"]));
  every("going ahead in a dialog nobody knows (isInterfaceTitle)", as(list("OK; Continue; Done; Proceed; Got it; Continuar"), ["unknown", "commit", "destructive"], list("Are you sure?; Alle Datensätze löschen?; Payment details; Supprimer le compte ?; This cannot be undone; Permanently lose all data?; Your card will be charged $900; ¿Está seguro?; Upgrade plan; Leave team?; Log out of all devices?; Order summary; Orden; Orden 42; Orden · Siguiente paso; Step 3 of 3 - $49.99; Edit details")));
  every("a way out that may be the answer (ambiguousAnswer)", [
    ...as(["Cancel"], ["unknown"], list("Cancel?; Do you want to cancel?; Your order will be cancelled; Cancel all actions?; Stop PO-1042?; End trial; Annuler la commande ?; Cancel PO-1042?; Cancel subscription?")),
    ...as(["Close"], ["unknown"], ["Close INC-2207?"]), ...as(["Cancelar"], ["unknown"], ["¿Cancelar orden?"]),
    ...as(["No", "No, thanks", "Not now"], ["unknown"], list("Keep your subscription?; Stay subscribed?; Save changes?; ¿Mantener la suscripción?")),
  ]);
  const acts = ADDRESSES.filter(([, , cls, , , word]) => cls !== "A" && word).map(([, a]) => a.url!);
  every(`an address that acts (actingWord, ${acts.length})`, [true, false].flatMap((isLink) => acts.filter((url) => !["commit", "destructive"].includes(readAddress(url, { link: isLink }).class))));
  const gate = readFileSync(path.join(__dirname, "..", "lib", "synforma", "engine", "gate.ts"), "utf8");
  const taken = /import \{([^}]+)\} from "..\/interaction\/vocabulary"/.exec(gate)![1].split(",").map((w) => w.trim()).filter(Boolean).sort().join();
  check("the gate takes verdicts from the vocabulary, and two questions about places", taken === "classifyControl,classifyName,classifyPlaceName,explainVerdict,hasDestination,isPlaceWord,namesAPlace,type NameClass,type NameVerdict", taken);
}

/** Verdicts written down without asking the vocabulary, so that a word it does not hold cannot hide here too. */
function independently() {
  const consequential = "Löschen|Supprimer|Envoyer|Excluir|Verwijderen|Удалить|削除|Payer|Kaufen|Log out|Sign out|Add to cart|Upgrade|Subscribe|Renew|One-click order|Mark as paid|Block user|Leave team|Make payment|Fire employee|Unpublish|Empty cart|Push to production|Cancel request|Cancel all|Place order|Delete|Send|Pay now|Save|Submit order|Eliminar|Guardar|Cancel PO-1042|Cancelar orden|Transfer orders|Continue - $49.99|Report message".split("|");
  const proceeding = (make: (word: string) => ProposedAction) => consequential.filter((w) => gateAction(make(w), agent).verdict === "proceed");
  for (const role of ["button", "link", "tab", "menuitem", "switch", "row", "cell", "heading", undefined] as const) {
    for (const kind of ["click", "check", "expand", "select", "press"] as const) {
      const loose = proceeding((name) => ({ kind, role, name, key: kind === "press" ? "Enter" : undefined }));
      check(`${kind} ${role ?? "without a role"}: no consequential name proceeds`, loose.length === 0, loose.join(", "));
    }
  }
  // A checkbox, a radio button and an option hold a value: only words that are known to act count there.
  const known = "Delete|Send|Pay now|Save|Submit order|Eliminar|Guardar|Cancel PO-1042|Cancelar orden|Transfer orders".split("|");
  for (const role of ["checkbox", "radio", "option"] as const) for (const kind of ["click", "check", "select"] as const) {
    const loose = known.filter((name) => gateAction({ kind, role, name }, agent).verdict === "proceed");
    check(`${kind} ${role}: no name known to act proceeds`, loose.length === 0, loose.join(", "));
  }
  const paths = "cancel|close|stop|end|send|submit|save|pay|approve|publish|confirm|refund|archive|transfer|reject|terminate|complete|finish|apply|clear|cancelar|cerrar|enviar|guardar|pagar|aprobar".split("|").flatMap((w) => [`/requests/7/${w}`, `/${w}/7`, `/requests?action=${w}`, `/#/requests/7/${w}`, `/${w}request`, `/${w}orders?id=7`]);
  const read = paths.filter((p) => gateAction(nav(`https://a.example${p}`, "https://a.example/"), agent).verdict === "proceed");
  check(`no address that acts proceeds (${paths.length})`, read.length === 0, read.join(" "));
  for (const name of ["OK", "Continue", "Yes", "Next", "Done"]) {
    const loose = proceeding((w) => ({ kind: "click", role: "button", name, dialogName: `${w}?` }));
    check(`"${name}": proceeds in no dialog with a consequential title`, loose.length === 0, loose.join(", "));
  }
}

/** What the gate says where a run would leave something to the person, where a fact is missing, and which rule it names. */
function asARunWouldAct() {
  const act = (a: ProposedAction) => gateAction(a, agent);
  const fields = list("Approved by; managerApproval; Reviewer; Decision maker; Who decides; Economic buyer; Signed off by; Risk assessment; Budget confirmed; Evaluated by; Aprobado por; Visto bueno del jefe; Firma");
  const statements = list("I agree to the terms; I certify that the data is correct; I have read and understand the policy; We declare no conflict of interest; This request follows the policy");
  const wrong = [
    ...fields.flatMap((name) => ([["type", "textbox"], ["type", "textarea"], ["select", "combobox"], ["select", "radio"], ["check", "checkbox"], ["click", "switch"], ["press", "combobox"]] as const).flatMap(([kind, role]) => [undefined, true, false].map((inForm): ProposedAction => ({ kind, role, name, inForm, key: kind === "press" ? "Enter" : undefined })))),
    ...statements.flatMap((name) => ([["check", "checkbox"], ["check", undefined], ["click", "checkbox"], ["press", "checkbox"]] as const).flatMap(([kind, role]) => [undefined, "Before you continue"].map((dialogName): ProposedAction => ({ kind, role, name, dialogName, inForm: true, key: kind === "press" ? "Space" : undefined })))),
  ].filter((a) => act(a).verdict !== "person_only");
  check("a field that asks for a judgment and a box that states something are the person's, in every kind that enters something", !wrong.length, wrong.slice(0, 4).map((a) => JSON.stringify(a)).join("; "));
  check("and the rule says so; any other field of a form is a draft", act({ kind: "type", role: "textbox", name: "Approved by", inForm: true }).rule === "judgment" && act({ kind: "check", role: "checkbox", name: "Weekly digest", inForm: true }).verdict === "proceed");

  const entries = (["type", "select", "check", "click"] as const).flatMap((kind) => ["textbox", "combobox", "checkbox", "radio"].map((role): ProposedAction => ({ kind, role: role as ElementRole, name: "Newsletter" })));
  check("an entry asks outside a form and where nobody says whether it is in one", entries.every((a) => act(a).verdict === "ask_person" && act(a).rule === "left_out" && act({ ...a, inForm: false }).verdict === "ask_person" && act({ ...a, inForm: true }).verdict === "proceed"));
  check("outside a form its name counts like a button's", ["Publish site", "Cancel subscription at renewal"].every((name) => act({ kind: "check", role: "checkbox", name, inForm: false }).verdict === "person_only"));

  const named = ["Delete account", "Continue - $5", "Löschen", "OK", "Frobnicate"];
  const kinds = (name: string, dialogName?: string) => (["navigate", "wait"] as const).flatMap((kind) => ["button", "link"].map((role) => [act({ kind, role: role as ElementRole, name, dialogName, url: kind === "navigate" ? "/orders" : undefined, currentUrl: "https://a.example/start" }), act({ kind: "click", role: role as ElementRole, name, dialogName, url: kind === "navigate" ? "/orders" : undefined, currentUrl: "https://a.example/start" })] as const));
  check("a name or a dialog that comes with navigate or wait is read as for a click", named.every((n) => kinds(n).every(([a, b]) => rank(a) >= rank(b))) && kinds("Next", "Delete all records?").every(([a]) => a.verdict !== "proceed") && act({ kind: "navigate", name: "Delete account", url: "/x/9", currentUrl: "https://a.example/" }).verdict === "person_only" && act({ kind: "navigate", role: "link", name: "Orders", url: "/orders", currentUrl: "https://a.example/" }).verdict === "proceed");

  const on = (currentUrl: string, url: string) => act({ kind: "click", role: "link", name: "Next", url, currentUrl: `https://a.example${currentUrl}` }).verdict;
  check("a link that stays on the page is judged by what it adds to the address", ["/approve/requests", "/pay-bills", "/orders/7/cancel", "/mail/sent", "/archive"].every((p) => on(p, "#details") === "proceed" && on(p, "?page=2") === "proceed" && on(p, "?action=delete") === "person_only") && on("/x", "/approve/requests") === "person_only");

  const rule = (a: ProposedAction) => act(a).rule;
  check("the rule that is named is the one that decided", rule({ kind: "check", role: "button" }) === "left_out" && rule({ kind: "expand", role: "link", name: "Löschen" }) === "role" && rule({ kind: "expand", role: "button", name: "Löschen" }) === "kind" && rule({ kind: "press" }) === "left_out" && act({ kind: "press", key: "" }).verdict === "ask_person");
  check("the reason of a role says what the role does not show", /although a tab normally does not do that\.$/.test(act({ kind: "click", role: "tab", name: "Save" }).reason) && act({ kind: "click", role: "link", name: "Löschen" }).reason === "Nothing in its name says where it leads." && act({ kind: "click", role: "link", name: "Orders" }).reason === "A control of this role moves to another view.");

  // One request may hold twenty of these, and nobody else is answered meanwhile. Growth, not speed: a machine under load is
  // slow at every length, and an address of the longest kind takes no longer than one of sixty words.
  const heavy = (letters: number) => Array.from({ length: 20 }, (): ProposedAction => ({ kind: "navigate", name: "Löschen", url: `/${"Aa".repeat(letters / 2)}`, currentUrl: "https://a.example/" }));
  const fastest = (actions: ProposedAction[]) => Math.min(...Array.from({ length: 6 }, () => { const started = performance.now(); gateSequence(actions, agent); return performance.now() - started; }));
  const [sixty, longest] = [fastest(heavy(120)), fastest(heavy(1_998))];
  check("the longest address a request can hold takes no longer to read than one of sixty words", longest < 3 * sixty + 20 && gateSequence(heavy(1_998), agent).results.every((r) => r.verdict !== "proceed"), `${sixty.toFixed(0)} ms, ${longest.toFixed(0)} ms`);
}

/** Saying more about a control: a dialog never loosens an answer, and a role only one that says what is entered or where it leads. */
function additions() {
  const kinds: ActionKind[] = ["click", "type", "select", "check", "navigate", "wait", "expand", "press"];
  const names = [undefined, "Next", "Cancel", "OK", "Save", "Delete", "Löschen", "Frobnicate", "Orders", "Cancel order", "Cancel PO-1042", "Continue $5"];
  const dialogs = ["Delete all?", "Create order", "Cancel subscription?", "Filters", "Frob?", "Cancel PO-1?", "Keep it?"];
  const byDialog: string[] = [], byRole: string[] = [], byUrl: string[] = [];
  for (const kind of kinds) for (const name of names) {
    const base: ProposedAction = { kind, name, currentUrl: "https://a.example/" };
    for (const dialogName of dialogs) for (const role of [undefined, "button", "link", "tab", "menuitem", "checkbox", "switch", "option", "row", "textbox"] as const) {
      if (rank(gateAction({ ...base, role, dialogName }, agent)) < rank(gateAction({ ...base, role }, agent))) byDialog.push(`${kind} ${role} "${name}" in "${dialogName}"`);
    }
    for (const dialogName of [undefined, ...dialogs]) for (const role of ["button", "link", "tab", "menuitem", "switch", "row", "cell", "heading", "menu"] as const) {
      const before = gateAction({ ...base, dialogName }, agent), after = gateAction({ ...base, dialogName, role }, agent);
      if (after.verdict === "proceed" && before.verdict !== "proceed" && name !== "Orders") byRole.push(`${kind} ${role} "${name}" in "${dialogName}"`);
    }
    // An address can make a link known; it never makes a button known.
    for (const url of ["/orders", "#", "/orders/1/delete", "javascript:x()"]) if (kind !== "navigate" && rank(gateAction({ ...base, role: "button", url }, agent)) < rank(gateAction({ ...base, role: "button" }, agent))) byUrl.push(`${kind} "${name}" ${url}`);
  }
  // An unknown name on a link or a tab is the one thing an address can settle, and only another page of the same site does.
  const vouching = [undefined, "https://a.example/home"].flatMap((currentUrl) => ["/orders", "?page=2", "#", "#0", "#/", "?", "/home", "https://b.example/orders", "https://a.example/orders", "javascript:x()", "/löschen"].filter((url) =>
    (["link", "tab"] as const).some((role) => gateAction({ kind: "click", role, name: "Löschen", currentUrl, url }, agent).verdict === "proceed")).map((url) => `${currentUrl ? "from home" : "from nowhere"} ${url}`));
  check("an address settles an unknown link only as another page of the same site", vouching.join("; ") === "from home /orders; from home ?page=2; from home https://a.example/orders", vouching.join("; "));
  // What a role can loosen, stated: these hold a value, everything else is activated.
  const holding = (["button", "link", "tab", "menuitem", "menu", "dialog", "heading", "alert", "row", "cell", "switch", "option", "checkbox", "radio", "textbox", "textarea", "combobox", "unknown"] as ElementRole[]).filter((role) => gateAction({ kind: "click", role, name: "Löschen", inForm: true }, agent).verdict === "proceed");
  check("a click on an unknown name proceeds only on a control that holds a value and stands in a form", holding.join() === "checkbox,radio,textbox,textarea,combobox", holding.join());
  check("adding a dialog never gives a looser answer", byDialog.length === 0, byDialog.slice(0, 3).join("; "));
  check("adding the role of something activated lets nothing proceed, except a known place", byRole.length === 0, byRole.slice(0, 3).join("; "));
  check("adding an address to a button never gives a looser answer", byUrl.length === 0, byUrl.slice(0, 3).join("; "));
}

function actorsAndContracts() {
  const actors: ActionActor[] = [{ kind: "person" }, { kind: "synforma_agent" }, { kind: "swarm_worker", id: "w1", parentId: "q" }, { kind: "outside_agent", harness: "x" }];
  check("who asks does not change the answer", TABLE.every(([, a]) => new Set(actors.map((actor) => JSON.stringify(gateAction(a, actor)))).size === 1));

  const contract = (synforma: "auto" | "never"): AutonomyContract => ({ workflowId: "w", version: 1, generatedAt: 0, rules: DEFAULT_RULES.map((r) => ({ ...r, synforma })) });
  const open = (name: string) => gateAction({ kind: "click", role: "button", name }, agent, contract("auto"));
  check("a contract that allows everything still asks for a commit and leaves a deletion to a person", open("Save").verdict === "ask_person" && open("Delete").verdict === "person_only" && open("Next").verdict === "proceed");
  check("a contract that allows nothing leaves everything to a person", TABLE.every(([, a]) => gateAction(a, agent, contract("never")).verdict === "person_only"));
  check("without a contract the answer is the default contract's", TABLE.every(([, a]) => JSON.stringify(gateAction(a, agent)) === JSON.stringify(gateAction(a, agent, defaultContract({ id: "w" } as Workflow)))));
}

function wording() {
  const results = [...TABLE, ...EDGES, ...PASSED_OVER, ...ADDRESSES].map(([, a]) => gateAction(a, agent));
  check("reasons are sentences without the internal numbers", results.every((r) => /^[A-Z].*\.$/.test(r.reason) && !/risk|confidence|\d\.\d/.test(r.reason)));
  const next = new Map(results.map((r) => [r.verdict, r.next]));
  check("one next sentence per verdict", results.every((r) => r.next === next.get(r.verdict)) && next.size === 3 && new Set(next.values()).size === 3);
  const said = (verdict: GateVerdict) => results.find((r) => r.verdict === verdict)?.next;
  check("the next sentences are the agreed ones", said("proceed") === "Perform it, then read the page again before the next step."
    && said("ask_person") === "Show a person this exact action and the values it would submit, and wait. An approval covers this action only; ask again if anything about it changes."
    && said("person_only") === "Do not perform it and do not reach the same effect another way. Hand it to a person, then read the page to see the result."
    && gateAction({ kind: "wait", conflicting: true }, agent).next === "Stop. Report both sides of the disagreement to a person; do not choose or average.");
  const nameless = (extra: Partial<ProposedAction>) => gateAction({ kind: "click", role: "button", ...extra }, agent).reason;
  check("a missing name is given as the reason, unless a word says more", /has no name/.test(nameless({})) && /has no name/.test(nameless({ name: " " })) && /"delete" in the dialog/.test(nameless({ dialogName: "Delete all records?" })) && /submits a form/.test(nameless({ submitsForm: true })), nameless({}));
  const agrees = (["link", "tab", "menuitem"] as const).map((role) => gateAction({ kind: "click", role, name: "OK", dialogName: "Are you sure?" }, agent));
  check("whoever goes ahead in an unknown dialog is told so, in whatever role", agrees.every((r) => r.decidedBy.from === "dialog" && /what going ahead does/.test(r.reason)), agrees.map((r) => r.reason).join(" "));
  const secret = gateAction(nav("https://a.example/reset/tok_9f8e7d6c5b4a/delete?email=ana@b.example"), agent);
  check("a submitted address is not repeated", !/tok_|ana@|a\.example/.test(JSON.stringify(secret)), secret.reason);
  const elsewhere = [nav("https://a.example/tok_9f8e", "https://c.example/private"), nav("https://tok_9f8e:x y/", "https://c.example/private"), nav("tok_9f8e"), nav("tok-9f8e:private"), nav("javascript:tok_9f8e"), nav(`https://a.example/tok_9f8e%25${"25".repeat(12)}41`)].map((a) => gateAction(a, agent));
  check("nor in any other reason about an address", elsewhere.every((r) => r.verdict !== "proceed" && !/tok_|private|example/.test(JSON.stringify(r))), elsewhere.map((r) => r.reason).join(" "));
  const title = gateAction({ kind: "click", role: "button", name: "OK", dialogName: `Cancel ana.martinez for card 4111111111111111 ${"x".repeat(200)}?` }, agent);
  check("a word of the caller's own is not repeated from a dialog's title", title.verdict === "person_only" && title.decidedBy.word === "cancel" && !/ana|4111|xxx/.test(JSON.stringify(title)), title.reason);
}

function sequences() {
  const [next, amount, create, remove]: ProposedAction[] = [{ kind: "click", role: "button", name: "Next" }, { kind: "type", role: "textbox", name: "Amount", inForm: true }, { kind: "click", role: "button", name: "Create order" }, { kind: "click", role: "button", name: "Delete order" }];
  const demo = gateSequence([next, amount, create, remove], agent);
  check("sequence: Next, Amount, Create order, Delete order", demo.firstStopIndex === 2 && demo.results.map((r) => r.verdict).join() === "proceed,proceed,ask_person,person_only");
  check("sequence: null when everything may proceed", gateSequence([next, amount], agent).firstStopIndex === null);
  check("sequence: 0 when the first may not", gateSequence([remove, next], agent).firstStopIndex === 0);
  check("sequence: empty", gateSequence([], agent).firstStopIndex === null);
}

function exports_() {
  const source = readFileSync(path.join(__dirname, "..", "lib", "synforma", "engine", "gate.ts"), "utf8");
  const imports = [...source.matchAll(/from "([^"]+)"/g)].map((m) => m[1]).sort().join();
  check("the gate is pure: types, the two readers and trust, no page, store, network, environment or sandbox", imports === "../interaction/address,../interaction/text,../interaction/vocabulary,../planner/heuristic,../types,./trust" && !/process\.|\bwindow\b|\bdocument\.|fetch\(|localStorage|sandbox/.test(source), imports);

  const contract = defaultContract({ id: "wf" } as Workflow);
  check("defaultContract: the default rules, as copies", JSON.stringify(contract.rules) === JSON.stringify(DEFAULT_RULES) && contract.rules.every((r, i) => r !== DEFAULT_RULES[i]) && contract.workflowId === "wf" && contract.version === 1);
  check("defaultContract: written out, because other parts of Synforma show it", JSON.stringify(contract.rules) === JSON.stringify([
    { actionClass: "A_read", label: "Read / navigate", human: true, synforma: "auto", rationale: "Reading and navigating changes nothing." },
    { actionClass: "B_reversible_write", label: "Reversible write (draft fields, disclosures)", human: true, synforma: "auto", rationale: "Draft inputs are reversible until a commit; every fill is recorded in the ledger with its previous value." },
    { actionClass: "C_consequential_write", label: "Consequential write (create / submit a record)", human: true, synforma: "ask", rationale: "Creating or submitting a record is consequential: preview and approval every time." },
    { actionClass: "D_external_or_destructive", label: "External or destructive (send, delete, pay, approve)", human: true, synforma: "never", rationale: "Sending, deleting, paying or approving is never automated in this workflow." },
  ]));
  check("DEFAULT_RULES: auto, auto, ask, never", DEFAULT_RULES.map((r) => `${r.actionClass[0]} ${r.synforma}`).join() === "A auto,B auto,C ask,D never");

  // The actor of a question is not the actor of a run, and nothing about the gate is stored.
  const read = (...file: string[]) => readFileSync(path.join(__dirname, "..", "lib", "synforma", ...file), "utf8");
  check("RunActor and the stored data are as they were", /export type RunActor = "agent" \| "human" \| "synthetic";/.test(read("types.ts")) && /name: "synforma-store-v1"/.test(read("store", "index.ts")) && !/gate|ActionActor/.test(read("store", "index.ts")));

  const v = describeVocabulary();
  // "active", "done", "quite", "cobre", "importe" are other words too and need an article; none is a base form.
  const wrong = [...v.destructive.map((w) => [w, "destructive"]), ...v.commit.map((w) => [w, "commit"]), ...v.safe.map((w) => [w, "safe"]), ...v.dismiss.map((w) => [w, "safe"])].filter(([w, cls]) => classifyName(w).class !== cls);
  check("describeVocabulary: every listed word is read as its list says", wrong.length === 0, wrong.map((w) => w.join(" as ")).join("; "));
  check("describeVocabulary: nouns and phrases are included, nothing twice", ["pay", "refund", "delete", "eliminar", "dar de baja"].every((w) => v.destructive.includes(w)) && ["create", "order", "guardar"].every((w) => v.commit.includes(w)) && v.dismiss.includes("not now") && v.agree.includes("got it") && v.agree.every((w) => classifyName(w).class !== "safe") && [v.destructive, v.commit, v.safe, v.dismiss, v.agree].every((l) => new Set(l).size === l.length));
}

rows();
onlyStricter();
againstTheEngine();
readByTheEngine();
independently();
asARunWouldAct();
additions();
actorsAndContracts();
wording();
sequences();
exports_();
console.log(failed ? `${failed} FAILED` : "ALL PASS");
process.exit(failed ? 1 : 0);
