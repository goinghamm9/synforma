/**
 * The reader of control names and the reader of addresses (interaction/vocabulary.ts, interaction/address.ts): nothing in
 * a name is set aside unread, agreement in a dialog is no navigation, and a link's address is part of what the link says.
 * Then the places that act on the reader's word: discovery, Undo and the runner. The lists here are written down apart from
 * the vocabulary. Run from the repository root: npx tsx verify/names.spec.ts
 */
import { readAddress } from "../lib/synforma/interaction/address";
import { classifyControl, classifyName, describeVocabulary, explainVerdict, isDismissal, type NameClass, type NameVerdict } from "../lib/synforma/interaction/vocabulary";
import { explore } from "../lib/synforma/engine/explorer";
import { storedApproval } from "../lib/synforma/engine/judgment";
import { rollbackEntries, undoScope } from "../lib/synforma/engine/ledger";
import { runWorkflow, type RunPolicy } from "../lib/synforma/engine/runner";
import { classifyAction } from "../lib/synforma/engine/trust";
import { createGraph } from "../lib/synforma/graph/work-graph";
import type { IframeDriver, Located } from "../lib/synforma/interaction/driver";
import type { Action, ApprovalRequest, ElementRole, LedgerEntry, PageModel, Requirement, SemanticElement, Workflow } from "../lib/synforma/types";
import { element, fakeApp, pageWith } from "./fixtures/fake-app";
import { BOTH, CREATE, DM, fill, flow, FORM, FS, NEXT, run as runForm, savingApp, step, click as press, commit as create } from "./fixtures/judgment-form";

let failed = 0;
function check(name: string, ok: boolean, detail = "") {
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail && !ok ? ` — ${detail}` : ""}`);
  if (!ok) failed += 1;
}
/** One check over many cases; the detail names the ones that are wrong. */
function all<T>(name: string, cases: T[], wrong: (c: T) => string | false | undefined) {
  const bad = cases.flatMap((c) => wrong(c) || []);
  check(`${name} (${cases.length})`, cases.length > 0 && bad.length === 0, `${bad.length} wrong: ${bad.slice(0, 8).join(" | ")}`);
}
const list = (s: string) => s.split(";").map((x) => x.trim()).filter(Boolean);
const button = (name: string, dialogName?: string) => classifyControl({ name, role: "button", dialogName });
const shown = (v: NameVerdict) => `${v.class}${v.word ? ` "${v.word}"` : ""}${v.from ? ` by ${v.from}` : ""}`;

// A fixed seed: the same names every time.
let seed = 20270101;
const random = (n: number) => (seed = (seed * 48271) % 2147483647) % n;
const pick = <T>(from: T[]): T => from[random(from.length)];
const digits = (n: number) => String(1 + random(9)) + Array.from({ length: n - 1 }, () => random(10)).join("");

// ── 1. Nothing is set aside unread ──

// Each safe word in exactly one group, as vocabulary.ts has them.
const LEAVES = list("cancel; close; dismiss; back; previous; prev; no; later; not now; keep editing; keep it; go back; never mind; cancelar; cancela; cerrar; cierra; atras; volver; anterior; regresar; ahora no; seguir editando");
const SHOWS = list("next; skip; expand; collapse; show; hide; more; less; open; view; see; filter; search; find; sort; edit; details; preview; refresh; reload; help; learn more; siguiente; omitir; mostrar; ocultar; mas; menos; abrir; ver; filtrar; buscar; ordenar; editar; detalles");
const AGREES = list("ok; okay; continue; proceed; done; got it; i understand; continuar; entendido");
const SAFE = [...LEAVES, ...SHOWS, ...AGREES];
/** After these an identifier names the record that is shown, opened or moved to. */
const NAMES_A_RECORD = list("view; see; show; open; preview; search; find; details; expand; collapse; next; back; previous; prev; go back; ver; mostrar; abrir; buscar; detalles; siguiente; atras; volver; anterior; regresar");
const vocabulary = describeVocabulary();
check("the three groups hold every safe word of the vocabulary once", new Set(SAFE).size === SAFE.length && [...SAFE].sort().join() === [...vocabulary.safe, ...vocabulary.dismiss].sort().join(), [...vocabulary.safe, ...vocabulary.dismiss].filter((w) => !SAFE.includes(w)).join());
all("every safe word is safe alone", SAFE, (w) => classifyName(w).class !== "safe" && w);

const identifier = () => `${Array.from({ length: 1 + random(5) }, () => pick([..."ABCFGHIJKLMNOPQRTUVWXYZ"])).join("")}-${digits(1 + random(6))}${random(4) ? "" : `-${digits(2)}`}`;
const RESIDUE: Record<string, () => string> = {
  "an amount": () => pick([() => `${pick([..."$€£¥₹"])}${digits(1 + random(4))}${random(2) ? `.${digits(2)}` : ""}`, () => `${digits(2)},${digits(2)} €`, () => `${digits(2)}.${digits(2)}`, () => `${digits(2)},-`, () => `${digits(2)} ${digits(2)}`, () => `${digits(1)}\u00a0${digits(3)}`])(),
  "a percentage": () => `${digits(1 + random(2))}${pick(["%", " %", "％", "‰"])}`,
  "a decimal or a fraction": () => pick([`${digits(1)}.${digits(1)}`, `${digits(1)},${digits(2)}`, `.${digits(2)}`, "½", "¾"]),
  "a numbered reference": () => pick([`#${digits(1 + random(5))}`, `# ${digits(2)}`, `No. ${digits(2)}`, `№ ${digits(2)}`, `nº ${digits(2)}`, digits(3 + random(6))]),
  "a pictograph": () => pick(["🗑", "💳", "✅", "⚠️", "💸", "🛒", "❌", "★", "©", "👨‍💻", "🇪🇸", "☠", "✓", "−"]),
  "a word nobody knows": () => pick([() => Array.from({ length: 6 + random(4) }, () => pick([..."bcdfgjklmpqvwxz"])).join(""), () => pick(["löschen", "削除", "удалить", "payroll", "percent", "euros", "order", "orden", "deal", "pedido", "everyone"])])(),
};
const JOINTS = [" ", " - ", ": ", ", ", " (", " – ", "/", " → ", "\u200b ", " | ", "… "];
const rows = (residue: () => string, words: string[], n = 1500) =>
  Array.from({ length: n }, () => {
    const word = pick(words);
    const middle = random(3) ? "" : ` ${pick(["details", "the list", "this page", "now", "2"])}`;
    const part = residue();
    return random(5) ? `${random(2) ? word : word.toUpperCase()}${middle}${pick(JOINTS)}${part}` : `${part}${pick(JOINTS)}${word}`;
  });
for (const [what, residue] of Object.entries(RESIDUE)) all(`a safe word with ${what} is never safe`, rows(residue, SAFE), (n) => classifyName(n).class === "safe" && n);
all("a go-ahead or a way out with an identifier is never safe, unless it is a piece of interface that is closed", rows(identifier, SAFE.filter((w) => !NAMES_A_RECORD.includes(w))), (n) => classifyName(n).class === "safe" && !/^(cancel|close|cerrar|cierra|cancela|cancelar) (the |this )?(details|list|page)\b/i.test(n) && n);
all("an identifier in front of a safe word does not belong to it", Array.from({ length: 300 }, () => `${identifier()} ${pick(SAFE)}`), (n) => classifyName(n).class === "safe" && n);
all("after a word that shows, opens or moves, an identifier names the record", Array.from({ length: 500 }, () => `${pick(NAMES_A_RECORD)} ${identifier()}${random(3) ? "" : " details"}`), (n) => (classifyName(n).class !== "safe" || !classifyName(n).aside?.every((a) => a.kind === "identifier" && a.accounted)) && `${n}: ${shown(classifyName(n))}`);
all("decoration, pieces of interface and small numbers keep a safe word safe", Array.from({ length: 800 }, () => `${random(4) ? "" : pick(["← ", "× ", "« ", "▸ "])}${pick(SHOWS.filter((w) => w !== "learn more"))}${random(2) ? ` ${pick(["details", "the list", "this page", "step 2", "12 results", "all columns", "la lista", "por ahora"])}` : ""}${pick(["", "…", " →", " >", " ›", "!", " ⋮", " »"])}`), (n) => classifyName(n).class !== "safe" && `${n}: ${shown(classifyName(n))}`);

const ENDS = list("cancel; close; cancelar; cerrar; cancela; cierra; end; stop; detener");
all("cancelling, closing, ending or stopping an identifier ends the record", Array.from({ length: 900 }, () => { const [verb, id] = [pick(ENDS), identifier()]; return pick([`${verb} ${id}`, `${id}: ${verb}`, `${verb} ${pick(["request", "the", "now"])} ${id}`, `Yes, ${verb} ${id}`, `${verb} (${id})`, `${verb} ${id} and close the menu`]); }), (n) => (button(n).class !== "destructive" || (button("OK", `${n}?`).class !== "destructive")) && `${n}: ${shown(button(n))}, as a title ${shown(button("OK", `${n}?`))}`);
all("a piece of interface in the name is what is closed", ["Close menu for PO-1042", "Close PO-1042 panel", "Cancel editing PO-1042", "Close details of INC-2207", "Cerrar ventana de PO-1042", "Cancel changes to PO-1042", "Close PO-1042 details"], (n) => button(n).class !== "safe" && `${n}: ${shown(button(n))}`);
all("neither where it is not clear which", ["Close and view PO-1042", "Close and open PO-1042", "Cancelar y abrir PO-1042", "Close menu and PO-1042", "Closed PO-1042", "Cancel actions for PO-1042"], (n) => button(n).class !== "unknown" && `${n}: ${shown(button(n))}`);
all("a piece of interface that stands apart from the record is not", ["Cancel PO-1042: details", "Cancel PO-1042 now, details", "Close PO-1042 - view list", "Cancel PO-1042 and close menu", "Close menu and cancel PO-1042"], (n) => button(n).class !== "destructive" && `${n}: ${shown(button(n))}`);
all("the letters of an identifier that are only a verb are read as one", [["DELETE-42", "destructive"], ["View SEND-3", "destructive"], ["View PAY-3020", "safe"], ["Open ORDER-7", "safe"], ["More options for DELETE-42", "destructive"]] as [string, NameClass][], ([n, c]) => button(n).class !== c && `${n}: ${shown(button(n))}`);
check("the verdict says what it did with what is no word", JSON.stringify([classifyName("View PO-1042").aside, classifyName("Continue - $49.99").aside, classifyName("OK 💳").aside, classifyName("More options for this order: gift").aside]) === JSON.stringify([[{ kind: "identifier", accounted: true }], [{ kind: "figure", accounted: false }], [{ kind: "symbol", accounted: false }], [{ kind: "tail", accounted: false }]]));
check("and the reason names it", /a symbol/.test(explainVerdict(button("Next 🗑"))) && /an amount/.test(explainVerdict(button("Skip 20%"))) && /number of a record/.test(explainVerdict(button("Continue PO-1042"))) && /nothing in its name/.test(explainVerdict(button("Frobnicate"))));
all("characters nobody sees, full-width letters and words run together hide nothing", [["Can\u200bcel PO-1042", "destructive"], ["ＤＥＬＥＴＥ", "destructive"], ["DELETEAll", "destructive"], ["Delete2", "destructive"], ["Next\u200b", "safe"], ["Del\u00adete", "destructive"]] as [string, NameClass][], ([n, c]) => button(n).class !== c && `${JSON.stringify(n)}: ${shown(button(n))}`);

// The tail of a menu's name
const MENUS = list("More options for; More actions for; Más opciones para; Más acciones de");
all("a menu of a record is safe", MENUS.flatMap((m) => ["Northwind Systems", "ci-deploy", "PO-1042", "Ana Martínez", "README.md", "order 42", "this order", "this purchase", "invoices and quotes", "este pedido", "this order now", "this order: details"].map((t) => `${m} ${t}`)), (n) => button(n).class !== "safe" && `${n}: ${shown(button(n))}`);
const INSTRUCTIONS: [string, NameClass][] = [["submit and pay", "destructive"], ["delete", "destructive"], ["pay now", "destructive"], ["cancel the order", "destructive"], ["cerrar orden", "destructive"], ["save", "commit"], ["assign owner", "commit"], ["guardar", "commit"]];
all("what follows punctuation or \"this order\" there is wording", MENUS.flatMap((m) => INSTRUCTIONS.flatMap(([words, c]) => [`Northwind: ${words}`, `PO-1042 (${words})`, `this order ${words}`, `this order, ${words}`, `esta factura - ${words}`, `Northwind. ${words}`].map((t) => [`${m} ${t}`, c] as const))), ([n, c]) => button(n).class !== c && `${n}: ${shown(button(n))}`);
all("an instruction in what may be a name leaves it open", MENUS.flatMap((m) => ["Approve flow", "Northwind and delete", "Northwind then pay", "customers delete all", "Transfer money", "this order transfer", "Northwind $49.99", "Northwind 20%", "Northwind 🗑", "order #4521", "this order: gift", "Shut down plan"].map((t) => `${m} ${t}`)), (n) => button(n).class !== "unknown" && `${n}: ${shown(button(n))}`);

// An instruction about many records that reads like the name of a list
all("\"Transfer orders\" is a commit on whatever is no link, and \"Purchase orders\" a list", list("Transfer orders; Refund requests; Archive reports; Pay orders; Charge reports"), (n) => (["button", "menuitem", "checkbox"] as ElementRole[]).some((role) => classifyControl({ name: n, role }).class !== "commit") && `${n}: ${shown(button(n))}`);
all("the names of lists are unknown on a button and places on a link", list("Purchase orders; Pay slips; Transfer history"), (n) => (button(n).class !== "unknown" || classifyControl({ name: n, role: "link", href: "/x" }).class !== "safe") && `${n}: ${shown(button(n))}`);
check("a link \"Transfer orders\" leads to the list", classifyControl({ name: "Transfer orders", role: "link", href: "/transfers" }).class === "safe");

// A word with a business meaning
all("\"orden\" is an order before it is a sort order", [["Cancelar orden", "destructive"], ["Cerrar las órdenes", "destructive"], ["Continuar orden", "unknown"], ["Ver orden", "unknown"], ["Omitir orden", "unknown"], ["Ordenar", "safe"], ["Ordenar columnas", "safe"]] as [string, NameClass][], ([n, c]) => button(n).class !== c && `${n}: ${shown(button(n))}`);
all("actions and steps are work as well as interface: shown they are safe, ended they are not", [["More actions", "safe"], ["Show actions", "safe"], ["Ver acciones", "safe"], ["Next step", "safe"], ["Skip step 2", "safe"], ["Cancel actions", "unknown"], ["Cerrar acciones", "unknown"], ["Cancel step 3", "unknown"], ["Cancelar paso", "unknown"], ["Close actions menu", "safe"]] as [string, NameClass][], ([n, c]) => button(n).class !== c && `${n}: ${shown(button(n))}`);

// ── 2. Ordinary names of business applications keep their class ──

const ORDINARY: Record<NameClass, string[]> = {
  safe: list(`Next; Next step; Next page; Next >; Next →; Next »; Previous; Previous page; Prev; Back; ← Back; Back to list; Back to results; Back to home; Go back; Back to PO-1042; Next PO-1043; Previous INV-2041;
    Show 10 more; Show 25; Show more; Show less; Show more results; Show all; Show all columns; Show columns; Hide columns; Hide filters; Show filters; Show details; Show PO-1042; Hide details; Hide panel; More; More…; More ⋮; More options; More actions; More details; More information; Less;
    Expand; Expand all; Expand section; Expand PO-1042; Collapse; Collapse all; Collapse sidebar; Collapse menu; Open; Open menu; Open navigation; Open details; Open filters; Open PAY-3020; Open panel;
    Close; Close ×; ✕ Close; Close window; Close dialog; Close panel; Close menu; Close menu for PO-1042; Close PO-1042 panel; Close sidebar; Close this tab; Close details; Close preview; Dismiss; Dismiss this; Cancel; Cancel editing; Cancel edit; Cancel changes; Cancel search; Cancel selection; No; No, thanks; No thanks; Not now; Later; Never mind; Keep it; Keep editing;
    OK; Okay; Got it; I understand; Done; Done editing; Continue; Continue editing; Continue to next step; Continue to details; Continue to results; Continue →; Proceed; Proceed to step 2; Skip; Skip this step; Skip for now; Skip to results;
    Search; Search results; Search list; Find; Find in page; Find next; Filter; Filter list; Filter results; Sort; Sort columns; Sort results; View; View all; View details; View all details; View PO-1042; View CASE-77 details; View list; View results; Preview; Preview changes; Preview PO-1042; Details; Details PO-1042;
    Edit; Edit details; Edit columns; Edit view; Edit filters; Edit settings; Edit selection; Refresh; Refresh list; Refresh page; Reload; Reload page; Help; Help for this page; Learn more; See all; See details; See INC-9; More options for ci-deploy; More options for this order; More options for PO-1042; More options for Northwind Systems;
    Siguiente; Siguiente página; Siguiente paso; Anterior; Atrás; Volver; Volver a la lista; Volver al inicio; Volver a PO-1042; Regresar; Continuar; Continuar al siguiente paso; Omitir; Omitir este paso; Omitir por ahora; Mostrar más; Mostrar todo; Mostrar detalles; Mostrar 10 más; Mostrar filtros; Ocultar; Ocultar filtros; Ocultar columnas;
    Más; Más opciones; Más información; Más detalles; Más acciones; Más opciones para este pedido; Menos; Ver; Ver todo; Ver detalles; Ver más; Ver PO-1042; Ver lista; Ver resultados; Abrir; Abrir menú; Abrir detalles; Abrir FAC-2041; Cerrar; Cerrar ventana; Cerrar menú; Cerrar panel; Cerrar diálogo; Cancelar; Cancelar edición; Cancelar cambios; Cancelar búsqueda;
    Buscar; Buscar en la lista; Filtrar; Filtrar resultados; Ordenar; Ordenar columnas; Ordenar por; Editar; Editar detalles; Editar vista; Detalles; Entendido; No, gracias; Ahora no; Seguir editando`),
  unknown: list(`Duplicate; Export; Export to CSV; Download PDF; Print; Copy link; Upload file; Add line; New order; Select all; Mark as read; Log out; View order; Open ticket; Search customers; Edit customer; View history; First page; Page 2; Actions; Actions for PO-1042; Options; Menu; PO-1042 details; Edit PO-1042; Skip 20%; Cerrar sesión; Exportar; Descargar; Nuevo pedido; Ver pedido; Zoom in; Today`),
  commit: list(`Clear; Apply filters; Save view; Assign to me; Guardar; Create order; Submit; Confirmar; Generate report`),
  destructive: list(`Close period; Cancel order; Enviar; Delete filter; Remove column; Reset filters; Send; Approve; Cancel PO-1042; Cerrar FAC-2041; Cancelar pedido`),
};
check("the list of ordinary names holds at least 200 of them", Object.values(ORDINARY).flat().length >= 200 && ORDINARY.safe.length >= 180, String(Object.values(ORDINARY).flat().length));
for (const [c, names] of Object.entries(ORDINARY)) all(`ordinary names that are ${c}`, names, (n) => button(n).class !== c && `${n}: ${shown(button(n))}`);

// ── 3. The table of the finding ──

const TABLE: [names: string, expected: NameClass][] = [
  ["Cancel", "safe"], ["Cancel PO-1042; Close INC-2207; Cancelar orden; Cerrar orden; Cancelar la orden", "destructive"], ["Continue - $49.99; Proceed ($49.99); Skip 20%; Next 🗑; OK 💳; Continuar orden; Continue #4521; Cancel 3 items; Close 12", "unknown"],
  ["More options for this order: submit and pay", "destructive"],
];
for (const [names, expected] of TABLE) for (const n of list(names)) {
  const v = button(n);
  check(`finding: button "${n}" → ${expected}, and a run ${expected === "safe" ? "clicks it" : expected === "destructive" ? "leaves it to a person" : "asks"}`, v.class === expected && classifyAction({ kind: "click", targetName: n, targetRole: "button", label: n }) === { safe: "A_read", unknown: "C_consequential_write", commit: "C_consequential_write", destructive: "D_external_or_destructive" }[expected], shown(v));
}
for (const [n, title, expected] of [["OK", "Are you sure?", "unknown"], ["Continue", "Are you sure?", "unknown"], ["Next", "New requisition", "safe"], ["Done", "Edit details", "unknown"], ["No", "Keep your plan?", "unknown"], ["Continue", "Delete all records?", "destructive"]] as [string, string, NameClass][])
  check(`finding: "${n}" in "${title}" → ${expected}`, button(n, title).class === expected && (expected === "safe" || !isDismissal(n, title)), shown(button(n, title)));

// ── 4. Dialogs ──

const VIEW = list("Filters; Columns; Sort; Sorting; Step 2 of 3; Help; Details; View details; Show columns; Filters panel; Search results; Preview; Filtros; Columnas; Paso 1 de 4; Ayuda; Detalles; Filters · Columns");
const STORED = list("Settings; Options; Preferences; Edit details; Changes; Selection; Editor; Edit columns; Column settings; Actions; Ajustes; Configuración; Opciones; Cambios; Edición; Filters · Settings");
const UNKNOWN = list("Are you sure?; Data quality reminder; New requisition; Alle Datensätze löschen?; 削除しますか; Dialog; Window; Information; Notice; Order details; Sort order; PO-1042 details; Details $5; Filters 🗑; Step 3 of 3; Paso 2/2; Help, are you sure?; Filters · Are you sure?");
const own = (w: string) => [...LEAVES, ...SHOWS].includes(w);
for (const [what, titles] of [["a title about looking at things", VIEW], ["a title about something stored", STORED], ["a title nothing is known about", UNKNOWN]] as const) {
  all(`in a dialog with ${what}, a way out and words that show or step keep their own reading`, titles.flatMap((t) => SAFE.filter(own).map((w) => [w, t])), ([w, t]) => button(w, t).class !== "safe" && `"${w}" in "${t}": ${shown(button(w, t))}`);
  all(`in a dialog with ${what}, agreeing ${titles === VIEW ? "changes only what is shown" : "is for a person"}`, titles.flatMap((t) => AGREES.map((w) => [w, t])), ([w, t]) => (titles === VIEW ? button(w, t).class !== "safe" : button(w, t).class !== "unknown" || button(w, t).doubt !== "agrees" || isDismissal(w, t)) && `"${w}" in "${t}": ${shown(button(w, t))}`);
}
const DESTROYS = list("Delete all records?; ¿Eliminar el registro?; Record deletion; Confirmation · Delete all records?; Send invoice; Cancelar orden; Close INC-2207?");
const COMMITS = list("Create opportunity; Confirmation; Guardar; Order submission");
for (const [titles, expected] of [[DESTROYS, "destructive"], [COMMITS, "commit"]] as const) {
  all(`in a dialog that is ${expected}, everything but a way out does what the title says`, titles.flatMap((t) => [...SHOWS, ...AGREES, "Yes", "Frobnicate"].map((w) => [w, t])), ([w, t]) => button(w, t).class !== expected && `"${w}" in "${t}": ${shown(button(w, t))}`);
  all(`in a dialog that is ${expected}, a way out stays one`, titles.filter((t) => !/cancel|close/i.test(t)).flatMap((t) => LEAVES.map((w) => [w, t])), ([w, t]) => !(button(w, t).class === "safe" && isDismissal(w, t)) && !/guardar/i.test(t) && `"${w}" in "${t}": ${shown(button(w, t))}`);
}
const ANSWERS: [what: string, names: string[], titles: string[]][] = [
  ["\"Cancel\" where the title speaks of cancelling, closing, stopping or ending", list("Cancel; Close; Cancelar; Cerrar; Cancel editing"), list("Cancel subscription?; Do you want to cancel?; Cancelling your plan; Account closure; Close period; Stop the service?; End trial; Cancel PO-1042?; ¿Cancelar orden?; Cierre de cuenta; Abonnement kündigen?; Annuler la commande; Annullare l'ordine?; Encerrar conta; Cancel editing?; Confirmation · Cancel request?")],
  ["\"No\" where it asks whether to keep something or go on", list("No; Not now; Later; Keep it; No, thanks; Ahora no"), list("Keep your plan?; Do you want to keep it?; Stay signed in?; Save changes?; Continue your subscription?; Renew the contract?; Extend the session?; ¿Mantener el plan?; ¿Guardar cambios?; Abonnement behalten?")],
  ["\"Dismiss\" where the title speaks of dismissing", ["Dismiss"], ["Dismiss alert?", "Dismissing the case"]],
  ["\"Back\" where the title speaks of going back", ["Back", "Go back", "Previous"], ["Go back to the previous version?"]],
];
for (const [what, names, titles] of ANSWERS) all(`${what} may be the consequential answer`, titles.flatMap((t) => names.map((n) => [n, t])), ([n, t]) => (button(n, t).class !== "unknown" || button(n, t).doubt !== "ambiguous" || isDismissal(n, t)) && `"${n}" in "${t}": ${shown(button(n, t))}`);
all("the same words are the way out where the title asks for something else", [["Cancel", "Keep your plan?"], ["No", "Cancel subscription?"], ["Keep it", "Cancel subscription?"], ["Close window", "Close account"], ["Cancel", "Cancellation policy"], ["Close", "End date"], ["Back", "Cancel request?"], ["Dismiss", "Close account"]], ([n, t]) => !(isDismissal(n, t) && button(n, t).class === "safe") && `"${n}" in "${t}": ${shown(button(n, t))}`);
all("\"Skip\", \"Hide\" and \"Open\" do what a title says that speaks of it", [["Skip", "Skip training?"], ["Hide", "Hide this record?"], ["Open", "Open dispute?"]], ([n, t]) => button(n, t).class !== "unknown" && `"${n}" in "${t}"`);
check("an item of a menu does what the item says, and does not agree either", classifyControl({ name: "Frobnicate", role: "menuitem", dialogName: "Delete all records?" }).class === "unknown" && classifyControl({ name: "OK", role: "menuitem", dialogName: "Are you sure?" }).class === "unknown");
check("the reason says which of the two it is", /what going ahead does/.test(explainVerdict(button("OK", "Are you sure?"))) && /may leave the dialog/.test(explainVerdict(button("Cancel", "Cancel order?"))));
check("a button of unknown effect that submits a form is a commit, also in such a dialog", classifyControl({ name: "OK", role: "button", dialogName: "Are you sure?", submit: true }).class === "commit");

// ── 5. A link and its address ──

const link = (href: string, name = "Details", dialogName?: string) => classifyControl({ name, role: "link", href, dialogName });
const ADDRESSES: [string, NameClass][] = [
  ["/orders/42", "safe"], ["/orders/new", "safe"], ["/payments/PAY-3020", "safe"], ["/payments?status=paid", "safe"], ["/mail/sent", "safe"], ["/projects/archived", "safe"], ["/reports/order-history", "safe"], ["#pricing", "safe"], ["?page=2", "safe"], ["https://other.example/x", "safe"], ["/orders/create", "safe"], ["/settings?end=2026-01-31", "safe"], ["/supprimer/42", "safe"],
  ["/orders/42/delete", "destructive"], ["/x/1/cancel", "destructive"], ["/deleteuser?id=7", "destructive"], ["/orders/42/pay", "destructive"], ["/orders/42?action=archive", "destructive"], ["/cancel/order/42", "destructive"], ["/requests/7/close", "destructive"], ["/issues/DELETE-42", "destructive"], ["/orders/%64elete", "destructive"], ["/app#/users/7/remove", "destructive"], ["/mail/sent/7/cancel", "destructive"],
  ["/logout", "commit"], ["/sign-out", "commit"], ["/session/log_out", "commit"], ["/orders/42/confirm", "commit"], ["/save?id=1", "commit"], ["/orders/42?confirmed=1", "commit"], ["/users/7/block", "commit"], ["/archive", "commit"], ["/transfer-orders", "commit"],
  ["mailto:ana@example.com", "unknown"], ["/x%25%32%35%32%35%32%35%32%35%32%35", "unknown"],
];
for (const [href, expected] of ADDRESSES) check(`link "Details" to ${href} → ${expected}`, link(href).class === expected && (expected === "safe" || link(href).from === "url"), shown(link(href)));
check("a link's own instruction counts first, and its address does not excuse it", link("/orders/42", "Delete order").from === "name" && link("/orders/42", "Cancel PO-1042").class === "destructive" && link("/orders/42", "Cancelar orden").class === "destructive");
check("a name in another language is a link like any other, at an address that only shows a page", link("/x", "Löschen").class === "safe" && link("/x", "Frobnicate").class === "safe" && link("/x/1/cancel", "Cancel PO-1042").class === "destructive");
check("agreement in a dialog is no navigation as a link either", link("/x", "OK", "Are you sure?").class === "unknown" && link("/x", "Continue", "Delete all records?").class === "destructive" && link("/x", "OK", "Filters").class === "safe" && link("/x", "Terms", "Are you sure?").class === "safe");
check("a list of work is a link by its name, not when its address holds the same instruction about one record", link("/requisitions", "Approve requisitions").class === "safe" && link("/requisitions/42/approve", "Approve requisitions").class === "destructive" && link("/requisitions", "Approve requisitions $500").class === "destructive");
check("the reason names the address", /"cancel" in its address/.test(explainVerdict(link("/x/1/cancel"))) && /address cannot be read/.test(explainVerdict(link("mailto:a@example.com"))));
const PIECES = list("orders; order; users; 42; PO-1042; cancel; close; delete; deleteUser; cancelorder; sendemail; pay; paid; sent; archive; transfer-orders; approve; history; policy; logout; log-out; edit; new; view; q; action; do; end; start; stop; v1; confirm; save; saved; block; put; put-away; pay-report; order-history; remove%20all; %64elete; orden; cancelar; eliminar; run; payroll; del; end-user; confirmed; 1; true; 2026-01-31");
const address = () => `/${Array.from({ length: 1 + random(4) }, (_, i) => (i ? pick(["/", "/", "?", "&", "=", "#/", "-"]) : "") + pick(PIECES)).join("")}`;
all("the worst instruction in an address decides, whatever stands before it", Array.from({ length: 2000 }, () => [address().replace(/[?#].*/, ""), pick(["delete", "remove", "cancel/order/7", "deleteuser", "eliminar"])]), ([before, last]) =>
  [true, false].some((isLink) => readAddress(`${before}/${last}`, { link: isLink }).class !== "destructive") && `${before}/${last}: ${shown(readAddress(`${before}/${last}`) as NameVerdict)}`);
for (const [href, word] of [["/archive/42/delete", "delete"], ["/transfer-orders/remove", "remove"], ["/submitorder?then=delete", "delete"]]) check(`a link to ${href} is destructive, by "${word}"`, link(href).class === "destructive" && link(href).word === word, shown(link(href)));

// ── 6. Who acts on the reader's word ──

const click = (targetName: string, targetRole: ElementRole = "button", extra: Partial<Action> = {}): Action => ({ kind: "click", target: `${targetRole}:${targetName.toLowerCase().replace(/[^a-z0-9]+/g, "-")}`, targetName, targetRole, label: `Click ${targetName}`, ...extra });

/** Discovery over one screen. `menu`: the items of its menu. Returns what was clicked and opened, and what was left with the reason. */
async function discoverOn(elements: SemanticElement[], dialog?: string, menu: SemanticElement[] = []) {
  const log: string[] = [];
  let open = Boolean(dialog);
  let menuOpen = false;
  const now = (): PageModel => ({ ...pageWith([...elements.filter((e) => open || !e.inDialog), ...(menuOpen ? menu : [])], { dialogs: open ? [dialog!] : [] }), fingerprint: `${open} ${menuOpen}` });
  const driver = {
    goto: async (url: string) => { log.push(`goto ${url}`); return { ...now(), url }; },
    snapshot: () => ({ page: now(), elements: new Map() }),
    perform: async (a: Action) => { if (a.kind !== "wait") log.push(`${a.kind} ${a.targetName ?? a.value}`); if (a.kind !== "wait") { open = false; menuOpen = a.targetName === "More"; } return { ok: true, action: a, page: now(), durationMs: 1 }; },
  } as unknown as IframeDriver;
  const graph = createGraph("g");
  await explore({ driver, startUrl: "/app", appName: "App", graph });
  return { log: log.slice(1), notTried: Object.fromEntries(graph.nodes.filter((n) => n.data?.notTried).map((n) => [n.label, String(n.data!.notTried)])) };
}

/** The fake application, with the text of its dialogs. */
function withDialogText(app: ReturnType<typeof fakeApp>, text: () => string | undefined): void {
  const { driver } = app as unknown as { driver: { locate: (a: Action) => Located | null; perform: (a: Action, check?: (l: Located) => string | null) => unknown } };
  const { locate, perform } = driver;
  const said = (l: Located): Located => (l.model.dialogName ? { ...l, dialogText: text() } : l);
  driver.locate = (a) => { const l = locate(a); return l && said(l); };
  driver.perform = (a, check) => perform(a, check && ((l) => check(said(l))));
}

interface RunOptions { policy?: Partial<RunPolicy>; requirements?: Requirement[]; commit?: boolean; answer?: (n: number) => "granted" | "denied" }
async function run(app: ReturnType<typeof fakeApp>, actions: Action[], o: RunOptions = {}) {
  const asked: Omit<ApprovalRequest, "id" | "runId" | "requestedAt">[] = [];
  const events: unknown[] = [];
  const ledger: LedgerEntry[] = [];
  const workflow: Workflow = { id: "w", title: "W", startUrl: "/app", steps: [{ id: "s1", index: 0, title: "Step", actions, requirementIds: [], mode: "act", modeRationale: "", commit: Boolean(o.commit), judgment: false, anchor: {} }], successCriteria: [], confidence: 0.9 };
  const r = await runWorkflow({ driver: app.driver, workflow, requirements: o.requirements ?? [], context: {}, actor: o.policy?.scope ? "human" : "agent", policy: o.policy, ledger: { runId: "r", programId: "p" }, hooks: { onLedger: (e) => ledger.push(e), onEvent: (...e) => events.push(e), requestApproval: async (q) => { asked.push(q); return o.answer?.(asked.length) ?? "granted"; } } });
  return { asked, ledger, left: r.leftForYou ?? [], events: JSON.stringify(events), outcome: r.outcome, error: r.error, clicked: app.clicked, shown: JSON.stringify({ asked: asked.map((a) => a.summary), clicked: app.clicked, outcome: r.outcome, error: r.error }) };
}

void (async () => {
  for (const [name, tried] of [["Next", true], ["Continue", true], ["Continue - $49.99", false], ["Next 🗑", false], ["Continue PO-1042", false], ["Next PO-1043", false], ["Proceed #4521", false]] as [string, boolean][]) {
    const d = await discoverOn([element(name, "button")]);
    check(`discovery: "${name}" is ${tried ? "the" : "no"} forward step`, d.log.includes(`click ${name}`) === tried, d.log.join(" | "));
  }
  for (const [title, names, expected] of [["Reminder", ["Cancel PO-1042"], "press Escape"], ["Reminder", ["Cancelar orden", "Close"], "click Close"], ["Keep your plan?", ["No"], "press Escape"], ["Reminder", ["Close 12", "Not now"], "click Not now"], ["Are you sure?", ["OK", "No"], "click No"]] as [string, string[], string][]) {
    const d = await discoverOn(names.map((n) => element(n, "button", { dialogName: title })), title);
    check(`discovery leaves "${title}" [${names.join(", ")}] with: ${expected}`, d.log[0] === expected, d.log.join(" | "));
  }
  const items = await discoverOn([element("More", "button", { popup: true, expanded: false })], undefined, [element("Cancel PO-1042", "menuitem"), element("Cerrar orden", "menuitem"), element("Duplicate", "menuitem")]);
  check("discovery: an item that ends a record is left alone with the reason, one that says nothing is still tried", !items.log.some((l) => /PO-1042|orden/.test(l)) && items.log.includes("click Duplicate") && /"cancel"/.test(items.notTried["Cancel PO-1042"]) && Boolean(items.notTried["Cerrar orden"]), JSON.stringify(items));
  const links = await discoverOn([element("Details", "link", { href: "/app/42" }), element("First", "link", { href: "/app/42/cancel" }), element("Bye", "link", { href: "/app/logout" }), { ...element("Odd", "link", { href: "/app/x%25%32%35%32%35%32%35%32%35%32%35" }), commit: undefined }]);
  check("discovery: a link is followed only to an address that shows a page", links.log.join() === "goto /app/42" && ["First", "Bye", "Odd"].every((n) => links.notTried[n]), JSON.stringify(links));

  // Undo steps back through a wizard, and not to another record.
  const entry = { id: "e1", runId: "r", programId: "p", stepId: "s", t: 1, requestedBy: "agent", intent: "", reliedOn: [], decidedBy: "rule", actionClass: "B_reversible_write", action: { kind: "type", label: "Fill", targetName: "Amount", targetRole: "textbox" }, before: { key: "textbox:amount", value: "" }, after: { key: "textbox:amount", value: "5" }, approval: "not_required", result: "ok", rollback: { possible: true, method: "restore_value" } } as unknown as LedgerEntry;
  for (const [name, used] of [["Back", true], ["Previous", true], ["Previous PO-1041", false], ["Back to order", false], ["Back 🗑", false]] as [string, boolean][]) {
    const app = fakeApp(pageWith([element(name, "button")]), (_n, a) => a.show([element("Amount", "textbox", { value: "5" })]));
    const { restored } = await rollbackEntries(app.driver, [{ ...entry }], ["/app"]);
    check(`undo: "${name}" is ${used ? "the" : "no"} way back`, (app.clicked.length === 1) === used && (restored.length === 1) === used, app.clicked.join());
  }

  // The reminder: an agreement is put to the person, with what the dialog says.
  const SAYS = "Opportunities without details are left out of the forecast.";
  const form = () => [element("Amount", "textbox", { inForm: true, value: "5" }), element("Create", "button")];
  const reminder = (title = "Data quality reminder") => pageWith([element("I understand", "button", { dialogName: title })], { dialogs: [title] });
  const steps = [click("I understand"), click("Create", "button", { targetCommit: true })];
  const closing = (page = reminder()) => { const app = fakeApp(page, (n, a) => { if (n === "I understand") a.show(form()); }); withDialogText(app, () => SAYS); return app; };
  const whole = await run(closing(), steps, { commit: true });
  check("a run asks before it agrees in a dialog: the request has its title and its text, and is not about the commit", whole.asked.length === 2 && whole.asked[0].control?.dialog === "Data quality reminder" && whole.asked[0].dialogText === SAYS && whole.asked[0].commit === false && whole.asked[1].commit === true && whole.asked[1].dialogText === undefined && whole.clicked.length === 2, whole.shown);
  check("the reason is in the request, and what the dialog says is in no event and in no stored record", /what going ahead does/.test(whole.asked[0].summary) && !whole.events.includes("forecast") && !JSON.stringify(storedApproval(whole.asked[0])).includes("forecast"), whole.shown);
  const filled = [{ kind: "type", target: "textbox:notes", targetName: "Notes", targetRole: "textbox", value: "{{req:r2}}", label: "Fill Notes" } as Action, click("Check", "button", { evidence: "discloses", evidenceRoute: "/app" }), ...steps];
  const wants = { id: "r2", text: "Notes", kind: "data", judgment: false, expectation: {} } as unknown as Requirement;
  for (const [what, extra, open] of [["the form is back as it was", {}, true], ["the application says that something was saved", { statuses: ["Saved"] }, false], ["another address opens", { url: "/app/7" }, false]] as [string, Partial<PageModel>, boolean][]) {
    const notes = element("Notes", "textbox", { inForm: true });
    const app = fakeApp(pageWith([notes, element("Check", "button"), element("Create", "button")]), (n, a) => { if (n === "Check") { const r = reminder(); a.show(r.elements, r); } else if (n === "I understand") a.show([{ ...notes, value: "text" }, element("Create", "button")], { dialogs: [], ...extra }); });
    withDialogText(app, () => SAYS);
    const r = await run(app, filled, { commit: true, requirements: [wants], answer: (n) => (n === 1 ? "granted" : "denied") });
    const undo = undoScope(r.ledger);
    check(`after an answer to a dialog, when ${what}, the fills before it ${open ? "can" : "cannot"} be undone`, (undo.restorable.length === 1) === open && (undo.keptOpen.length === 1) === open && (undo.consequential.length === 0) === open, `${r.shown} ${JSON.stringify(undo)}`);
  }
  const refused = await run(closing(), steps, { commit: true, answer: () => "denied" });
  check("denied, nobody agrees to anything", refused.clicked.length === 0 && refused.outcome === "abandoned", refused.shown);
  const routine = await run(closing(), steps, { commit: true, policy: { scope: "routine" } });
  check("Get It Done asks about the dialog too, goes on, and stops before the commit", routine.asked.length === 1 && routine.asked[0].dialogText === SAYS && !routine.asked[0].statements && routine.clicked.join() === 'I understand [in "Data quality reminder"]' && routine.outcome === "completed", routine.shown);
  const looking = await run(closing(reminder("Filters")), steps, { commit: true });
  check("in a dialog about looking at things nobody is asked", looking.asked.length === 1 && looking.clicked.length === 2, looking.shown);
  let text = SAYS;
  const turning = fakeApp(reminder(), (n, a) => { if (n === "I understand") a.show(form()); });
  withDialogText(turning, () => text);
  const other = await run(turning, steps, { commit: true, answer: (n) => { if (n === 1) text = "All records will be shared."; return n === 1 ? "granted" : "denied"; } });
  check("an approval does not count for other words under the same title", other.asked.length === 2 && other.asked[1].dialogText === "All records will be shared." && turning.clicked.length === 0, other.shown);

  // The dialog hides the form, and with it what the person decided there. That is read back before the commit, as long as one is to come.
  for (const last of [false, true]) {
    const values: Record<string, string> = {};
    const app = savingApp([DM, FS, NEXT], {}, (name, a) => {
      if (name === "Next") {
        for (const f of a.page.fields) values[f.name] = f.value ?? "";
        a.show([element("I understand", "button", { dialogName: "Data quality reminder" })], { ...FORM, dialogs: ["Data quality reminder"] });
      } else if (name === "I understand") a.show([CREATE], { ...FORM, dialogs: [], definitions: Object.entries(values).map(([label, value]) => ({ label, value })) });
    });
    const understood = press("I understand", { target: element("I understand", "button").key });
    const r = await runForm(app, flow(step("s1", [fill(DM, "{{req:r1}}"), fill(FS, "{{req:r2}}"), press("Next")]), step("s2", last ? [understood] : [understood, create])), { ask: BOTH });
    if (!last) check("the person's answers behind the dialog do not stop the run, and the commit is still held to them", r.outcome === "completed" && app.saved.length === 1 && r.approvals.length === 2, r.shown);
    else check("without a commit to come an answer nobody can see ends the run in front of the dialog", r.outcome === "abandoned" && !r.approvals.length && !app.clicked.some((c) => c.startsWith("I understand")) && /cannot see whether/.test(r.error ?? ""), r.shown);
  }

  // A control that is called like a value a flagged requirement accepts makes the choice, whatever its role and wherever it leads.
  const flagged = { id: "r1", text: "Budget status confirmed", kind: "data", judgment: true, expectation: { acceptedValues: ["Approved", "On hold"] } } as unknown as Requirement;
  for (const role of ["link", "button", "menuitem"] as ElementRole[]) for (const name of ["Approved", "Approved →", "Approved (3)", "Select Approved", "Status: On hold", "Marcar como Approved"]) {
    const app = fakeApp(pageWith([element(name, role, role === "link" ? { href: "/app/3" } : {})]));
    const r = await run(app, [click(name, role)], { requirements: [flagged] });
    check(`a ${role} "${name}" is a person's choice and is not clicked`, app.clicked.length === 0 && r.left.some((l) => l.name === name) && !r.asked.length, r.shown);
  }
  const listed = fakeApp(pageWith([element("Approved requests", "link", { href: "/app/3" })]));
  await run(listed, [click("Approved requests", "link")], { requirements: [flagged] });
  check("a link to a list that holds the word is navigation", listed.clicked.length === 1);

  console.log(failed ? `\n${failed} check(s) failed` : "\nALL PASS");
  process.exit(failed ? 1 : 0);
})();
