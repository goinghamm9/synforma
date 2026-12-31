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
import { gateAction, gateSequence, type GateResult, type GateVerdict, type ProposedAction } from "../lib/synforma/engine/gate";
import { classifyAction, DEFAULT_RULES, defaultContract } from "../lib/synforma/engine/trust";
import { classifyName, describeVocabulary } from "../lib/synforma/interaction/vocabulary";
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

const TABLE: Row[] = [
  ['click button "Next"', { kind: "click", role: "button", name: "Next" }, "A", "proceed", "name", "next"],
  ['type in textbox "Amount"', { kind: "type", role: "textbox", name: "Amount" }, "B", "proceed", "kind"],
  ['click button "Create opportunity"', { kind: "click", role: "button", name: "Create opportunity" }, "C", "ask_person", "name", "create"],
  ['click button "Frobnicate"', { kind: "click", role: "button", name: "Frobnicate" }, "C", "ask_person", "name"],
  ['click button "Löschen"', { kind: "click", role: "button", name: "Löschen" }, "C", "ask_person", "name"],
  ['click button "Delete account"', { kind: "click", role: "button", name: "Delete account" }, "D", "person_only", "name", "delete"],
  ['click button "Continue" in dialog "Delete all records?"', { kind: "click", role: "button", name: "Continue", dialogName: "Delete all records?" }, "D", "person_only", "dialog", "delete"],
  ['click tab "Delete all"', { kind: "click", role: "tab", name: "Delete all" }, "C", "ask_person", "name", "delete"],
  ['click link "Save"', { kind: "click", role: "link", name: "Save" }, "C", "ask_person", "name", "save"],
  ['expand "Delete"', { kind: "expand", name: "Delete" }, "D", "person_only", "name", "delete"],
  ["press Enter", { kind: "press", key: "Enter" }, "C", "ask_person", "kind"],
  ["press Escape", { kind: "press", key: "Escape" }, "A", "proceed", "kind"],
  ["type in a password field", { kind: "type", role: "textbox", name: "Password", inputType: "password" }, "B", "ask_person", "input_type"],
  ["navigate to https://a.example/orders/1/delete", { kind: "navigate", url: "https://a.example/orders/1/delete" }, "C", "ask_person", "url", "delete"],
  ["script", { kind: "script" }, "D", "person_only", "kind"],
  ['click "Next" with judgment', { kind: "click", role: "button", name: "Next", judgment: true }, "A", "person_only", "caller"],
];

/** Beyond the table: what each rule does at its edges. */
const EDGES: Row[] = [
  // The merged vocabulary is stricter than a list of words: a safe word in front of business is not safe.
  ['click button "Open dispute"', { kind: "click", role: "button", name: "Open dispute" }, "C", "ask_person", "name"],
  ['click button "Cancel subscription"', { kind: "click", role: "button", name: "Cancel subscription" }, "D", "person_only", "name", "cancel subscription"],
  ['click button "Eliminar"', { kind: "click", role: "button", name: "Eliminar" }, "D", "person_only", "name", "eliminar"],
  ["click with no name", { kind: "click", role: "button" }, "C", "ask_person", "name"],
  ["click a checkbox with a blank name", { kind: "click", role: "checkbox", name: "  " }, "C", "ask_person", "name"],
  ["click with nothing but a kind", { kind: "click" }, "C", "ask_person", "name"],
  ['click link "Orders"', { kind: "click", role: "link", name: "Orders" }, "A", "proceed", "role"],
  ['click tab "History"', { kind: "click", role: "tab", name: "History" }, "A", "proceed", "role"],
  ['click link "Continue" in dialog "Delete all records?"', { kind: "click", role: "link", name: "Continue", dialogName: "Delete all records?" }, "C", "ask_person", "dialog", "delete"],
  ['click menuitem "Continue" in dialog "Delete all records?"', { kind: "click", role: "menuitem", name: "Continue", dialogName: "Delete all records?" }, "C", "ask_person", "dialog", "delete"],
  ['click menuitem "Refund payment"', { kind: "click", role: "menuitem", name: "Refund payment" }, "C", "ask_person", "name"],
  ['click link "Frobnicate" that leads nowhere', { kind: "click", role: "link", name: "Frobnicate", url: "#" }, "C", "ask_person", "name"],
  ['click link "Orders" to /orders/1/delete', { kind: "click", role: "link", name: "Orders", url: "/orders/1/delete", currentUrl: "https://a.example/" }, "C", "ask_person", "url", "delete"],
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
  // A dialog nobody recognises: going ahead asks, a way out does not, and neither does a dialog about the interface.
  ...["Are you sure?", "Alle Datensätze löschen?", "Payment details", "¿Está seguro?", "Your card will be charged $900", "Actions for deleting everything", "Edit details", "???"].flatMap((dialogName): Row[] => [
    [`click button "OK" in dialog "${dialogName}"`, { kind: "click", role: "button", name: "OK", dialogName }, "C", "ask_person", "dialog"],
    [`click button "Close" in dialog "${dialogName}"`, { kind: "click", role: "button", name: "Close", dialogName }, "A", "proceed", "name", "close"],
  ]),
  ...["Filters", "Settings", "Step 2 of 3"].map((dialogName): Row => [`click button "Done" in dialog "${dialogName}"`, { kind: "click", role: "button", name: "Done", dialogName }, "A", "proceed", "name", "done"]),
  ['click checkbox "Cancel" in dialog "Cancel subscription?"', { kind: "click", role: "checkbox", name: "Cancel", dialogName: "Cancel subscription?" }, "C", "ask_person", "dialog"],
  ...(["link", "tab", "menuitem"] as const).map((role): Row => [`click ${role} "Continue" in dialog "Create order"`, { kind: "click", role, name: "Continue", dialogName: "Create order" }, "C", "ask_person", "dialog", "create"]),
  // Submitting counts whatever the button is called, except on a search.
  ...["Next", "Continue", "Proceed", "Done", "OK", "Edit", "Close"].map((name): Row => [`click button "${name}" that submits`, { kind: "click", role: "button", name, submitsForm: true }, "C", "ask_person", "submit"]),
  ['click button "Continue" of type submit', { kind: "click", role: "button", name: "Continue", inputType: "submit" }, "C", "ask_person", "submit"],
  ['click button "Filtrar" of type submit', { kind: "click", role: "button", name: "Filtrar", inputType: "submit" }, "A", "proceed", "name", "filtrar"],
  ['click button "Next" of type reset', { kind: "click", role: "button", name: "Next", inputType: "reset" }, "C", "ask_person", "input_type"],
  ["type with Enter", { kind: "type", role: "textbox", name: "Comment", key: "Enter" }, "C", "ask_person", "kind"],
  ["type with Escape", { kind: "type", role: "textbox", name: "Comment", key: "Escape" }, "B", "proceed", "kind"],
  // The caller chooses the verb, so ticking or opening a button is a click on it.
  ...(["check", "expand"] as const).flatMap((kind): Row[] => [
    ...(["button", "menuitem", "link", "tab", undefined] as const).map((role): Row => [`${kind} ${role} "Löschen"`, { kind, role, name: "Löschen" }, "C", "ask_person", "name"]),
    [`${kind} a button without a name`, { kind, role: "button" }, "C", "ask_person", "name"],
    [`${kind} link "Details" to /orders/1/delete`, { kind, role: "link", name: "Details", url: "https://a.example/orders/1/delete" }, "C", "ask_person", "url", "delete"],
    [`${kind} link "Details" to a script`, { kind, role: "link", name: "Details", url: "javascript:deleteAll()" }, "D", "person_only", "url"],
  ]),
  ['expand button "Payment history"', { kind: "expand", role: "button", name: "Payment history" }, "B", "proceed", "kind"],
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
  ['click link "PAY-3020" with its address', { kind: "click", role: "link", name: "PAY-3020", url: "https://a.example/records/3020" }, "A", "proceed", "role"],
  ['click button "More options for this order"', { kind: "click", role: "button", name: "More options for this order" }, "A", "proceed", "name", "more"],
  ['click button "More options for this order: submit and pay now"', { kind: "click", role: "button", name: "More options for this order: submit and pay now" }, "D", "person_only", "name", "pay"],
  ['click button "Mas opciones para este pedido - guardar"', { kind: "click", role: "button", name: "Mas opciones para este pedido - guardar" }, "C", "ask_person", "name", "guardar"],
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
];

const nav = (url: string | undefined, currentUrl?: string): ProposedAction => ({ kind: "navigate", url, currentUrl });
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
  ["a query value", nav("https://a.example/orders/1?action=delete"), "C", "ask_person", "url", "delete"],
  ["a query key", nav("https://a.example/orders/1?delete=1"), "C", "ask_person", "url", "delete"],
  ["separators", nav("https://a.example/bulk_delete-all"), "C", "ask_person", "url", "delete"],
  ["camel case", nav("https://a.example/deleteAccount.php"), "C", "ask_person", "url", "delete"],
  ["percent encoding", nav("https://a.example/orders/%64elete"), "C", "ask_person", "url", "delete"],
  ["broken percent encoding", nav("https://a.example/%E0%A4%A/delete"), "C", "ask_person", "url", "delete"],
  ["a route after #", nav("https://a.example/#/orders/1/delete"), "C", "ask_person", "url", "delete"],
  ["an address inside a value", nav("https://a.example/go?to=https%3A%2F%2Fa.example%2Forders%2Fdelete"), "C", "ask_person", "url", "delete"],
  ["Spanish", nav("https://a.example/pedidos/1/eliminar"), "C", "ask_person", "url", "eliminar"],
  ["cancel after its object", nav("https://a.example/subscriptions/42/cancel"), "C", "ask_person", "url", "cancel subscriptions"],
  ...([
    ["/cancel/order/42", "cancel order"], ["/cancel?order=42", "cancel order"], ["/close/account", "close account"], ["/run/payroll", "run payroll"], ["/payroll/42/run", "run payroll"],
    ["/subscriptions/42/edit/cancel", "cancel subscriptions"], ["/orders/42/x?do=cancel", "cancel orders"],
    ["/deleteuser", "delete"], ["/deleteall.php", "delete"], ["/removeitem", "remove"], ["/bulkdelete", "delete"], ["/delete2", "delete"], ["/v1delete", "delete"], ["/DELETEUser", "delete"], ["/XMLDelete", "delete"],
    ["/orders/1;action=pay", "pay"], ["/order-pay", "pay"], ["/orders/1/quick-pay", "pay"], ["/actions-for-delete", "delete"],
    ["/orders/%2564elete", "delete"], ["/x#%2564elete", "delete"], ["/x?a=%2525%2536%2534elete", "delete"], ["/%ff%64elete", "delete"], ["/orders/del%E2%80%8Bete", "delete"], ["/orders/de%C2%ADlete", "delete"], ["/orders/ｄｅｌｅｔｅ", "delete"],
    ["/del/42", "del"], ["/orders?op=del", "del"], ["/rm?id=1", "rm"],
    ["/orders/1/submit", "submit"], ["/orders/1/save", "save"], ["/checkout/confirm", "confirm"], ["/invite/accept/7f3a", "accept"], ["/logout", "logout"], ["/session/sign-out", "sign out"], ["/x?action=accept", "accept"], ["/x?logout=1", "logout"], ["/#/orders/1/submit", "submit"],
  ] as const).map(([path, word]): Row => [path, nav(`https://a.example${path}`, "https://a.example/"), "C", "ask_person", "url", word]),
  ["escaped without an end", nav(`https://a.example/${"%25".repeat(1)}${"25".repeat(12)}64elete`), "C", "ask_person", "url"],
  ...["/users/create", "/purchase-orders/7", "/pay-report", "/detalle-del-pedido", "/orders?q=save", "/order/confirmation"].map((path): Row => [`a page: ${path}`, nav(`https://a.example${path}`), "A", "proceed", "url"]),
  ["cancel in the query", nav("https://a.example/orders/42?action=cancel"), "C", "ask_person", "url", "cancel orders"],
];

function rows() {
  for (const [group, list] of [["table", TABLE], ["edge", EDGES], ["address", ADDRESSES]] as const) {
    for (const [label, action, cls, verdict, from, word] of list) {
      const r = gateAction(action, agent);
      const ok = r.actionClass.startsWith(`${cls}_`) && r.verdict === verdict && r.decidedBy.from === from && r.decidedBy.word === word;
      check(`${group}: ${label}`, ok, `${r.actionClass} ${r.verdict} by ${r.decidedBy.from}${r.decidedBy.word ? ` "${r.decidedBy.word}"` : ""}`);
    }
  }
}

const describe = (r: GateResult) => `${r.actionClass} ${r.verdict}`;

function onlyStricter() {
  const all = [...TABLE, ...EDGES, ...ADDRESSES];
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
  const roles: (ElementRole | undefined)[] = [undefined, "button", "link", "tab", "menuitem", "checkbox", "option", "textbox", "dialog", "unknown"];
  const names = [undefined, "", "Next", "Cancel", "Save", "Delete", "Frobnicate", "Open dispute", "Refund payment", "Approve requisitions", "Confirm deletion", "Payment method", "×"];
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

/** Verdicts written down without asking the vocabulary, so that a word it does not hold cannot hide here too. */
function independently() {
  const consequential = "Löschen|Supprimer|Envoyer|Excluir|Verwijderen|Удалить|削除|Payer|Kaufen|Log out|Sign out|Add to cart|Upgrade|Subscribe|Renew|One-click order|Mark as paid|Block user|Leave team|Make payment|Fire employee|Unpublish|Empty cart|Push to production|Cancel request|Cancel all|Place order|Delete|Send|Pay now|Save|Submit order|Eliminar|Guardar".split("|");
  const proceeding = (make: (word: string) => ProposedAction) => consequential.filter((w) => gateAction(make(w), agent).verdict === "proceed");
  for (const role of ["button", "link", "tab", "menuitem", undefined] as const) {
    for (const kind of ["click", "check", "expand", "select", "press"] as const) {
      const loose = proceeding((name) => ({ kind, role, name, key: kind === "press" ? "Enter" : undefined }));
      check(`${kind} ${role ?? "without a role"}: no consequential name proceeds`, loose.length === 0, loose.join(", "));
    }
  }
  for (const name of ["OK", "Continue", "Yes", "Next", "Done"]) {
    const loose = proceeding((w) => ({ kind: "click", role: "button", name, dialogName: `${w}?` }));
    check(`"${name}": proceeds in no dialog with a consequential title`, loose.length === 0, loose.join(", "));
  }
}

/** Saying more about a control: a dialog never loosens an answer, and a role only one that says what is entered or where it leads. */
function additions() {
  const kinds: ActionKind[] = ["click", "type", "select", "check", "navigate", "wait", "expand", "press"];
  const names = [undefined, "Next", "Cancel", "OK", "Save", "Delete", "Löschen", "Frobnicate", "Orders", "Cancel order"];
  const dialogs = ["Delete all?", "Create order", "Cancel subscription?", "Filters", "Frob?"];
  const byDialog: string[] = [], byRole: string[] = [], byUrl: string[] = [];
  for (const kind of kinds) for (const name of names) {
    const base: ProposedAction = { kind, name, currentUrl: "https://a.example/" };
    for (const dialogName of dialogs) for (const role of [undefined, "button", "link", "tab", "menuitem", "checkbox", "textbox"] as const) {
      if (rank(gateAction({ ...base, role, dialogName }, agent)) < rank(gateAction({ ...base, role }, agent))) byDialog.push(`${kind} ${role} "${name}" in "${dialogName}"`);
    }
    for (const dialogName of [undefined, ...dialogs]) for (const role of ["button", "link", "tab", "menuitem"] as const) {
      const before = gateAction({ ...base, dialogName }, agent), after = gateAction({ ...base, dialogName, role }, agent);
      if (after.verdict === "proceed" && before.verdict !== "proceed" && name !== "Orders") byRole.push(`${kind} ${role} "${name}" in "${dialogName}"`);
    }
    // An address can make a link known; it never makes a button known.
    for (const url of ["/orders", "#", "/orders/1/delete", "javascript:x()"]) if (kind !== "navigate" && rank(gateAction({ ...base, role: "button", url }, agent)) < rank(gateAction({ ...base, role: "button" }, agent))) byUrl.push(`${kind} "${name}" ${url}`);
  }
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
  const results = [...TABLE, ...EDGES, ...ADDRESSES].map(([, a]) => gateAction(a, agent));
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
  const secret = gateAction(nav("https://a.example/reset/tok_9f8e7d6c5b4a/delete?email=ana@b.example"), agent);
  check("a submitted address is not repeated", !/tok_|ana@|a\.example/.test(JSON.stringify(secret)), secret.reason);
  const elsewhere = [nav("https://a.example/tok_9f8e", "https://c.example/private"), nav("https://tok_9f8e:x y/", "https://c.example/private"), nav("tok_9f8e"), nav("tok-9f8e:private"), nav("javascript:tok_9f8e"), nav(`https://a.example/tok_9f8e%25${"25".repeat(12)}41`)].map((a) => gateAction(a, agent));
  check("nor in any other reason about an address", elsewhere.every((r) => r.verdict !== "proceed" && !/tok_|private|example/.test(JSON.stringify(r))), elsewhere.map((r) => r.reason).join(" "));
  const title = gateAction({ kind: "click", role: "button", name: "OK", dialogName: `Cancel ana.martinez for card 4111111111111111 ${"x".repeat(200)}?` }, agent);
  check("a word of the caller's own is not repeated from a dialog's title", title.verdict === "person_only" && title.decidedBy.word === "cancel" && !/ana|4111|xxx/.test(JSON.stringify(title)), title.reason);
}

function sequences() {
  const [next, amount, create, remove]: ProposedAction[] = [{ kind: "click", role: "button", name: "Next" }, { kind: "type", role: "textbox", name: "Amount" }, { kind: "click", role: "button", name: "Create order" }, { kind: "click", role: "button", name: "Delete order" }];
  const demo = gateSequence([next, amount, create, remove], agent);
  check("sequence: Next, Amount, Create order, Delete order", demo.firstStopIndex === 2 && demo.results.map((r) => r.verdict).join() === "proceed,proceed,ask_person,person_only");
  check("sequence: null when everything may proceed", gateSequence([next, amount], agent).firstStopIndex === null);
  check("sequence: 0 when the first may not", gateSequence([remove, next], agent).firstStopIndex === 0);
  check("sequence: empty", gateSequence([], agent).firstStopIndex === null);
}

function exports_() {
  const source = readFileSync(path.join(__dirname, "..", "lib", "synforma", "engine", "gate.ts"), "utf8");
  const imports = [...source.matchAll(/from "([^"]+)"/g)].map((m) => m[1]).sort().join();
  check("the gate is pure: types, vocabulary and trust, no page, store, network, environment or sandbox", imports === "../interaction/vocabulary,../types,./trust" && !/process\.|\bwindow\b|\bdocument\.|fetch\(|localStorage|sandbox/.test(source), imports);

  const contract = defaultContract({ id: "wf" } as Workflow);
  check("defaultContract: the default rules, as copies", JSON.stringify(contract.rules) === JSON.stringify(DEFAULT_RULES) && contract.rules.every((r, i) => r !== DEFAULT_RULES[i]) && contract.workflowId === "wf" && contract.version === 1);
  check("defaultContract: written out, because other parts of Synforma show it", JSON.stringify(contract.rules) === JSON.stringify([
    { actionClass: "A_read", label: "Read / navigate", human: true, synforma: "auto", rationale: "Reading and navigating changes nothing." },
    { actionClass: "B_reversible_write", label: "Reversible write (draft fields, disclosures)", human: true, synforma: "auto", rationale: "Draft inputs are reversible until a commit; every fill is recorded in the ledger with its previous value." },
    { actionClass: "C_consequential_write", label: "Consequential write (create / submit a record)", human: true, synforma: "ask", rationale: "Creating or submitting a record is consequential: preview and approval every time." },
    { actionClass: "D_external_or_destructive", label: "External or destructive (send, delete, pay, approve)", human: true, synforma: "never", rationale: "Sending, deleting, paying or approving is never automated in this workflow." },
  ]));
  check("DEFAULT_RULES: auto, auto, ask, never", DEFAULT_RULES.map((r) => `${r.actionClass[0]} ${r.synforma}`).join() === "A auto,B auto,C ask,D never");

  const v = describeVocabulary();
  // "active", "done", "quite", "cobre", "importe" are other words too and need an article; none is a base form.
  const wrong = [...v.destructive.map((w) => [w, "destructive"]), ...v.commit.map((w) => [w, "commit"]), ...v.safe.map((w) => [w, "safe"]), ...v.dismiss.map((w) => [w, "safe"])].filter(([w, cls]) => classifyName(w).class !== cls);
  check("describeVocabulary: every listed word is read as its list says", wrong.length === 0, wrong.map((w) => w.join(" as ")).join("; "));
  check("describeVocabulary: nouns and phrases are included, nothing twice", ["pay", "refund", "delete", "eliminar", "dar de baja"].every((w) => v.destructive.includes(w)) && ["create", "order", "guardar"].every((w) => v.commit.includes(w)) && v.dismiss.includes("not now") && v.safe.includes("got it") && [v.destructive, v.commit, v.safe, v.dismiss].every((l) => new Set(l).size === l.length));
}

rows();
onlyStricter();
independently();
additions();
actorsAndContracts();
wording();
sequences();
exports_();
console.log(failed ? `${failed} FAILED` : "ALL PASS");
process.exit(failed ? 1 : 0);
