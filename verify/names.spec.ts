/**
 * The reader of control names and the reader of addresses (interaction/vocabulary.ts, interaction/address.ts): reading a
 * name adds care and never takes it away. A listed word counts wherever it stands, nothing is set aside unread, nothing in
 * a dialog is safe by its name, agreement is safe nowhere, and a link's address is part of what the link says. Then the
 * places that act on the reader's word: discovery, Undo and the runner. The lists here are written down apart from the
 * vocabulary, and the rules are held by generated names. Run from the repository root: npx tsx verify/names.spec.ts
 */
import { readAddress } from "../lib/synforma/interaction/address";
import { classifyControl, classifyName, describeVocabulary, explainVerdict, isFormStep, openToEvidence, readControl, stepOf, type NameClass, type NameVerdict } from "../lib/synforma/interaction/vocabulary";
import { explore, notTriedReason, toggleNotTriedReason } from "../lib/synforma/engine/explorer";
import { gateAction } from "../lib/synforma/engine/gate";
import { storedApproval } from "../lib/synforma/engine/judgment";
import { makeLedgerEntry, rollbackEntries, undoScope } from "../lib/synforma/engine/ledger";
import { runWorkflow, type RunPolicy } from "../lib/synforma/engine/runner";
import { classifyAction, classifyEntry } from "../lib/synforma/engine/trust";
import { createGraph } from "../lib/synforma/graph/work-graph";
import type { IframeDriver, Located } from "../lib/synforma/interaction/driver";
import type { Action, ApprovalRequest, ElementRole, LedgerEntry, PageModel, Requirement, SemanticElement, Workflow } from "../lib/synforma/types";
import {
  address, AGREES, COMMITS, DESTROYS, ENDS, identifier, INSTRUCTIONS, LEAVES, list, MENUS, NAMES_A_RECORD, ORDINARY, pick, random, RESIDUE, rows,
  SAFE, SHOWS, STEPS, STORED, UNKNOWN, VIEW,
} from "./fixtures/control-names";
import { element, fakeApp, pageWith } from "./fixtures/fake-app";
import { BOTH, CREATE, DM, fill, flow, FORM, FS, NEXT, run as runForm, savingApp, step, click as press, commit as create } from "./fixtures/judgment-form";

let failed = 0;
function check(name: string, ok: boolean, detail = "") {
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail && !ok ? ` — ${detail.slice(0, 1200)}` : ""}`);
  if (!ok) failed += 1;
}
/** One check over many cases; the detail names the ones that are wrong. */
function all<T>(name: string, cases: T[], wrong: (c: T) => string | false | undefined) {
  const bad = cases.flatMap((c) => wrong(c) || []);
  check(`${name} (${cases.length})`, cases.length > 0 && bad.length === 0, `${bad.length} wrong: ${bad.slice(0, 8).join(" | ")}`);
}
const button = (name: string, dialogName?: string) => classifyControl({ name, role: "button", dialogName });
const shown = (v: NameVerdict) => `${v.class}${v.word ? ` "${v.word}"` : ""}${v.from ? ` by ${v.from}` : ""}${v.doubt ? ` (${v.doubt})` : ""}`;
const RANK: NameClass[] = ["safe", "unknown", "commit", "destructive"];
const rank = (v: NameVerdict) => RANK.indexOf(v.class);
const capital = (s: string) => s[0].toUpperCase() + s.slice(1);

// ── 1. A listed word counts wherever it stands ──

const vocabulary = describeVocabulary();
check("the lists hold every safe word once, and every word that agrees", new Set(SAFE).size === SAFE.length && [...SAFE].sort().join() === [...vocabulary.safe, ...vocabulary.dismiss].sort().join() && [...AGREES].sort().join() === [...vocabulary.agree].sort().join(), [...SAFE, ...AGREES].sort().join());

/** The vocabulary, written down again: a word that leaves a list is missed here. */
const ALSO_NOUNS = list("pay; purchase; refund; charge; transfer; archive; trash");
const DESTRUCTIVE = list(`delete; remove; send; resend; approve; publish; terminate; wipe; reset; purge; erase; revoke; reject; void; buy; unsubscribe; deactivate; disable; destroy; discard; uninstall; disconnect; suspend; withdraw; donate; deploy; drop; truncate; kill; ban; disburse; remit; broadcast;
  eliminar; borrar; quitar; enviar; reenviar; mandar; pagar; aprobar; publicar; transferir; archivar; restablecer; revocar; rechazar; reembolsar; anular; comprar; desactivar; deshabilitar; destruir; descartar; desinstalar; desconectar; suspender; vaciar; cobrar; donar; truncar; apagar;
  shut down; empty trash; empty bin; empty recycle bin; throw away; dar de baja; darse de baja`);
const COMMITTING = list(`create; submit; resubmit; save; confirm; finish; finalize; apply; assign; accept; generate; grant; authorize; activate; enable; clear; import; merge; restore; share; checkout; order; book; issue; post; update; complete; register; invite; schedule; sign; place;
  crear; guardar; confirmar; completar; finalizar; reservar; pedir; emitir; actualizar; aplicar; registrar; invitar; asignar; programar; firmar; aceptar; generar; autorizar; activar; habilitar; limpiar; importar; restaurar; compartir; terminar`);
check("every listed word is written down here too", [...vocabulary.destructive, ...vocabulary.commit].every((w) => [...DESTRUCTIVE, ...ALSO_NOUNS, ...COMMITTING].includes(w) || /darme|dando|papelera|shut|empty the/.test(w)), [...vocabulary.destructive, ...vocabulary.commit].filter((w) => ![...DESTRUCTIVE, ...ALSO_NOUNS, ...COMMITTING].includes(w)).join());

/** What can stand beside a word and used to clear it: heads of a noun, words of returning, words in front, joiners, records. */
const BESIDE = list(`report; reports; list; history; status; policy; details; summary; settings; log; overview; table; record; records; method; orders; requests; details view; bulk; quick; mark; new; my; all; full; your; for Acme; and continue; to the list; now; later; (3); menu; panel; window; editing; PO-1042; #42; $5; en lote; nuevo; lista; historial`);
const around = (w: string) => pick([() => `${capital(w)} ${pick(BESIDE)}`, () => `${capital(pick(BESIDE))} ${w}`, () => `${capital(pick(BESIDE))} ${w} ${pick(BESIDE)}`, () => `Return and ${w}`, () => `Return ${identifier()} and ${w}`, () => `Back to ${w}`, () => `View ${w}`, () => `Show ${pick(BESIDE)}: ${w}`, () => `${pick(MENUS)} ${pick(["Acme", "this order", "ci"])}${pick([" ", "/", " • ", " · ", " > ", " & ", "\n", "- ", " [", ", "])}${w}`])();
const few = <T>(words: string[], make: (w: string) => T, n = 12) => words.flatMap((w) => Array.from({ length: n }, () => make(w)));
const onControls = (n: string) => (["button", "menuitem"] as ElementRole[]).map((role) => classifyControl({ name: n, role }));
const below = (n: string, least: NameClass) => onControls(n).some((v) => rank(v) < RANK.indexOf(least)) && `${JSON.stringify(n)}: ${shown(button(n))}`;
all("a destructive word makes a button and a menu item destructive, whatever stands beside it", few(DESTRUCTIVE, around), (n) => below(n, "destructive"));
all("one that is also a noun makes it at least a commit", few(ALSO_NOUNS, around, 60), (n) => below(n, "commit"));
all("and destructive where it stands as the instruction", ALSO_NOUNS.flatMap((w) => [`${w} report`, `${w} status`, `${w} orders`, `Yes, ${w}`, `Save and ${w}`, `Return and ${w}`, `Acme: ${w}`]), (n) => below(n, "destructive"));
all("a word for a commit makes it at least a commit", few(COMMITTING, around), (n) => below(n, "commit"));
/** The endings, made here and not taken from the reader. */
const endings = (v: string): string[] => {
  const stem = v.replace(/e$/, ""), y = /[^aeiou]y$/.test(v), double = /^(submit|resubmit|drop|ban|reset|transfer|remit)$/.test(v) ? v + v.at(-1) : stem;
  const past: Record<string, string> = { send: "sent", resend: "resent", pay: "paid", buy: "bought", withdraw: "withdrawn", reset: "reset" };
  return [y ? v.replace(/y$/, "ies") : /(s|x|z|ch|sh)$/.test(v) ? `${v}es` : `${v}s`, past[v] ?? (y ? v.replace(/y$/, "ied") : `${double}ed`), `${double}ing`, ...(v === "ban" ? [] : [`${y ? v.replace(/y$/, "i") : double}er`])];
};
const english = (words: string[]) => words.filter((w) => !/ |[aei]r$/.test(w) || /^(order|register|transfer)$/.test(w));
all("the endings of a word count like the word, as the judgment words' do", english([...DESTRUCTIVE, ...ALSO_NOUNS, ...COMMITTING]).flatMap(endings).flatMap((w) => [w, `View ${w}`, `${w} history`, `Next: ${w}`]), (n) => below(n, "commit"));
all("so do the nouns made from it", list(`Deletion; Removal; Account removal; Termination; Withdrawal of funds; Approval; Approvals; Publication; Payment; Payments; Deployment; Submission; Order confirmation; Authorisation; Registration; Signature; Eliminación; Aprobación; Pago; Envío; Cancellation; Account closure; Baja`), (n) => below(n, "commit"));
all("and the Spanish endings", list("Eliminado; Eliminados; Eliminas; Eliminan; Pagado; Archivadas; Pedido; Pedidos; Guardado; Registradas; Firmado; Aprobadas"), (n) => below(n, "commit"));
const IZE = vocabulary.commit.concat(vocabulary.destructive).filter((w) => /ize$/.test(w));
all("a verb in -ize is read in both spellings, in a name and in an address", IZE.flatMap((v) => ["", "d", "s"].map((end) => v + end).concat(v.replace(/e$/, "ing"))), (w) => {
  const british = w.replace(/iz(?=[a-z]*$)/, "is"), forms = [w, british];
  return (new Set(forms.map((x) => button(`${x} payment`).class)).size !== 1 || rank(button(british)) < 2 || (w.endsWith("ize") && forms.some((x) => readAddress(`/orders/7/${x}`).class !== "commit"))) && `${british}: ${shown(button(british))}, ${readAddress(`/orders/7/${british}`).class}`;
});
all("words run together and written with capitals or digits are read apart", few(english(DESTRUCTIVE), (w) => pick([`${capital(w)}All`, `user${capital(w)}`, `${w.toUpperCase()}Now`, `${capital(w)}2`, `v1${w}`, `Next${capital(w)}`]), 4), (n) => below(n, "destructive"));
all("another word that only looks like one is not read as it", list("Banner; Payload; Ordinary; Signal; Signage; Bookmark; Postal code; Active; Connect PayPal; Design; Importe"), (n) => rank(button(n)) > 1 && `${n}: ${shown(button(n))}`);
all("running payroll moves money, in any order", ["run", "process", "execute", "release", "procesar", "ejecutar"].flatMap((v) => ["payroll", "payout", "payments", "nómina"].flatMap((m) => [`${v} ${m}`, `${v} the ${m} report`, `${m} ${v}`])), (n) => below(n, "destructive"));
check("\"Refund payment\" in a menu opens the billing application's form and is left to discovery; no other shape is", classifyControl({ name: "Refund payment", role: "menuitem" }).class === "unknown" && list("Refund; Refund all payments; Refund payment now; Refund payment $5; Refund payment PAY-1; Pay invoice").every((name) => classifyControl({ name, role: "menuitem" }).class === "destructive") && button("Refund payment").class === "destructive");

// ── 2. Nothing is set aside unread, and safe is accounted for ──

all("every safe word is safe alone", SAFE, (w) => classifyName(w).class !== "safe" && w);
for (const [what, residue] of Object.entries(RESIDUE)) all(`a safe word with ${what} is never safe`, rows(residue, SAFE), (n) => classifyName(n).class === "safe" && n);
all("a go-ahead or a way out with an identifier is never safe, unless it is a piece of interface that is closed", rows(identifier, SAFE.filter((w) => !NAMES_A_RECORD.includes(w))), (n) => classifyName(n).class === "safe" && !/^(cancel|close|cerrar|cierra|cancela|cancelar) (the |this )?details\b/i.test(n) && n);
all("an identifier in front of a safe word does not belong to it", Array.from({ length: 300 }, () => `${identifier()} ${pick(SAFE)}`), (n) => classifyName(n).class === "safe" && n);
all("after a word that shows, opens or moves, an identifier names the record", Array.from({ length: 500 }, () => `${pick(NAMES_A_RECORD)} ${identifier()}${random(3) ? "" : " details"}`), (n) => (classifyName(n).class !== "safe" || !classifyName(n).aside?.every((a) => a.kind === "identifier" && a.accounted)) && `${n}: ${shown(classifyName(n))}`);
all("decoration, pieces of interface and small numbers keep a safe word safe", Array.from({ length: 800 }, () => `${random(4) ? "" : pick(["← ", "× ", "« ", "▸ "])}${pick([...SHOWS, ...STEPS].filter((w) => w !== "learn more"))}${random(2) ? ` ${pick(["details", "the list", "this page", "step 2", "12 results", "all columns", "la lista", "por ahora", "step 2 of 5"])}` : ""}${pick(["", "…", " →", " >", " ›", "!", " ⋮", " »", " 🡒"])}`), (n) => classifyName(n).class !== "safe" && `${n}: ${shown(classifyName(n))}`);
all("two numbers are one figure whatever mark stands between them", Array.from({ length: 400 }, () => `${pick(SAFE)} ${1 + random(99)}${pick([", ", ". ", " - ", "-", "–", " / ", "/", "`", " ", ":", "·", "_", " ~ ", "→"])}${1 + random(99)}`), (n) => classifyName(n).class === "safe" && n);
all("a mark that encloses, strikes out or hides a word is kept aside", SAFE.flatMap((w) => ["\u20e0", "\u20e3", "\u0338", "\u0336"].map((m) => capital(w) + m)), (n) => classifyName(n).class === "safe" && JSON.stringify(n));
check("an accent is no such mark, however it is written", ["Atrás", "Atra\u0301s", "Más", "Ma\u0301s"].every((n) => classifyName(n).class === "safe"));

all("cancelling, closing, ending or stopping an identifier ends the record", Array.from({ length: 900 }, () => { const [verb, id] = [pick(ENDS), identifier()]; return pick([`${verb} ${id}`, `${id}: ${verb}`, `${verb} ${pick(["request", "the", "now"])} ${id}`, `Yes, ${verb} ${id}`, `${verb} (${id})`, `${verb} ${id} and close the menu`]); }), (n) => (button(n).class !== "destructive" || (button("OK", `${n}?`).class !== "destructive")) && `${n}: ${shown(button(n))}, as a title ${shown(button("OK", `${n}?`))}`);
all("a piece of interface in the name is what is closed", ["Close menu for PO-1042", "Close PO-1042 panel", "Cancel editing PO-1042", "Close details of INC-2207", "Cerrar ventana de PO-1042", "Close PO-1042 details"], (n) => button(n).class !== "safe" && `${n}: ${shown(button(n))}`);
all("neither where it is not clear which", ["Close and view PO-1042", "Close and open PO-1042", "Cancelar y abrir PO-1042", "Close menu and PO-1042", "Closed PO-1042", "Cancel actions for PO-1042", "Cancel PO-1042 help", "Cancel PO-1042 list", "Cancel PO-1042 next", "Cancel changes to PO-1042"], (n) => button(n).class !== "unknown" && `${n}: ${shown(button(n))}`);
all("a piece of interface that stands apart from the record is not", ["Cancel PO-1042: details", "Cancel PO-1042 now, details", "Close PO-1042 - view list", "Cancel PO-1042 and close menu", "Close menu and cancel PO-1042"], (n) => button(n).class !== "destructive" && `${n}: ${shown(button(n))}`);
/** All that can be closed or cancelled and is nothing else. Everything the interface lists hold besides is a record somewhere. */
const CLOSABLE = list("menu; panel; dialog; window; sidebar; drawer; popup; modal; toolbar; details; preview; help; editing; edit; search; ventana; dialogo; detalles; ayuda; edicion; busqueda");
const A_RECORD_TOO = list("tab; tabs; section; section 12; page; view; step 3; steps; actions; options; changes; selection; results; list; columns; filter; home; information; settings; next; pestaña; sección 3; paso; cambios; opciones; lista; selección; acciones; all; this; 12; deal; request; dispute");
all("cancel and close are safe with what can only be closed", ["cancel", "close", "cancelar", "cerrar"].flatMap((v) => CLOSABLE.map((x) => `${v} ${x}`)), (n) => button(n).class !== "safe" && `${n}: ${shown(button(n))}`);
all("with anything else they are not, and no evidence speaks for them", ["cancel", "close", "cancelar", "cerrar"].flatMap((v) => A_RECORD_TOO.map((x) => `${v} ${x}`)), (n) => (button(n).class === "safe" || openToEvidence(button(n))) && `${n}: ${shown(button(n))}`);
all("shown or stepped through, the same pieces are interface", ["More actions", "Show actions", "Ver acciones", "Next step", "Skip step 2", "Show changes", "Edit options", "Ordenar columnas"], (n) => button(n).class !== "safe" && `${n}: ${shown(button(n))}`);
all("the letters of an identifier that are only a verb are read as one", [["DELETE-42", "destructive"], ["View SEND-3", "destructive"], ["View PAY-3020", "safe"], ["Open ORDER-7", "safe"], ["More options for DELETE-42", "destructive"]] as [string, NameClass][], ([n, c]) => button(n).class !== c && `${n}: ${shown(button(n))}`);
check("the verdict says what it did with what is no word", JSON.stringify([classifyName("View PO-1042").aside, classifyName("Continue - $49.99").aside, classifyName("Next 💳").aside]) === JSON.stringify([[{ kind: "identifier", accounted: true }], [{ kind: "figure", accounted: false }], [{ kind: "symbol", accounted: false }]]));
check("and the reason names it", /a symbol/.test(explainVerdict(button("Next 🗑"))) && /an amount/.test(explainVerdict(button("Skip 20%"))) && /number of a record/.test(explainVerdict(button("Continue PO-1042"))) && /nothing in its name/.test(explainVerdict(button("Frobnicate"))) && /cancels or closes/.test(explainVerdict(button("Close tab"))) && /agrees to something/.test(explainVerdict(button("OK"))));
all("characters nobody sees, full-width letters and words run together hide nothing", [["Can\u200bcel PO-1042", "destructive"], ["ＤＥＬＥＴＥ", "destructive"], ["DELETEAll", "destructive"], ["Delete2", "destructive"], ["Delete²", "destructive"], ["Next\u200b", "safe"], ["Del\u00adete", "destructive"]] as [string, NameClass][], ([n, c]) => button(n).class !== c && `${JSON.stringify(n)}: ${shown(button(n))}`);

// The menu of a record
all("what follows \"More options for\" is no longer taken for a name: nothing vouches for it", MENUS.flatMap((m) => ["Northwind Systems", "PO-1042", "Ana Martínez", "README.md", "Acme löschen", "Acme deleteall", "Acme wire 5000", "Acme 50 USD", "i agree"].map((t) => `${m} ${t}`)), (n) => button(n).class !== "unknown" && `${n}: ${shown(button(n))}`);
all("an instruction there counts, whatever mark or word stands in front of it", MENUS.flatMap((m) => INSTRUCTIONS.flatMap(([words, c]) => ["Northwind: ", "PO-1042 (", "this order ", "Acme/", "Acme • ", "Acme > ", "Acme & ", "Acme [", "Acme- ", "Acme\n", "the order "].map((t) => [`${m} ${t}${words}`, c] as const))), ([n, c]) => rank(button(n)) < RANK.indexOf(c) && `${n}: ${shown(button(n))}`);
const opens = (name: string, extra: Partial<SemanticElement> = {}) => openToEvidence(readControl(element(name, "button", { popup: true, expanded: false, ...extra })));
check("a menu button opens on its own sign, unless the reader has something against its name", list("More options for Northwind Systems; Actions for PO-1042; Actions for ci; Acme Ops (PRJ-2001); Filters").every((n) => opens(n)) && ["More options for Approve flow", "Actions for Acme 50 %", "OK", "Actions for Acme 🗑", "Close tab", "Cancel deal"].every((n) => !opens(n)));

// A word with a business meaning
all("\"orden\" is an order before it is a sort order", [["Cancelar orden", "destructive"], ["Cerrar las órdenes", "destructive"], ["Continuar orden", "unknown"], ["Ver orden", "unknown"], ["Omitir orden", "unknown"], ["Ordenar", "safe"], ["Ordenar columnas", "safe"]] as [string, NameClass][], ([n, c]) => button(n).class !== c && `${n}: ${shown(button(n))}`);
all("the names of lists are places on a link", list("Purchase orders; Pay slips; Transfer history; Transfer orders; Refunds; Approvals; Payments; Archived"), (n) => classifyControl({ name: n, role: "link", href: "/x" }).class !== "safe" && `${n}: ${shown(classifyControl({ name: n, role: "link", href: "/x" }))}`);

// What somebody sees on a control, where its hidden label says less
const labelled = (name: string, shows: string, role: ElementRole = "button") => classifyControl({ name, shows, role, ...(role === "link" ? { href: "/x" } : {}) });
all("a hidden label does not hide what the control shows: the stricter of the two counts", [["Close", "Close account", "destructive"], ["Next", "Pay now", "destructive"], ["Delete account", "Next", "destructive"], ["Next", "Continue - $5", "unknown"], ["Details", "OK", "unknown"], ["Next", "Next →", "safe"]] as [string, string, NameClass][], ([name, text, c]) => labelled(name, text).class !== c && `${name} / ${text}: ${shown(labelled(name, text))}`);
check("on a link and in a run as well", labelled("Details", "Delete order", "link").class === "destructive" && classifyAction({ kind: "click", label: "Close", targetName: "Close", targetShows: "Close account", targetRole: "button" }) === "D_external_or_destructive");

// ── 3. Agreement is safe nowhere ──

const agreeing = (n: string) => button(n).class === "safe" || button(n).doubt !== "agrees" && button(n).class !== "destructive" || openToEvidence(button(n));
all("a word that agrees is safe nowhere, alone or with other words, and no evidence speaks for it", AGREES.flatMap((w) => [w, capital(w), `${w} to all`, `${w} for now`, `${w}, next`, `${w} and close`, `${w} ${pick(SAFE)}`, `${w} →`]), (n) => agreeing(n) && `${n}: ${shown(button(n))}`);
all("a name that says something of whoever clicks it is such a word", list("I understand; I have read the terms; I am over 18; We accept the risk; Yo acepto"), (n) => agreeing(n) && `${n}: ${shown(button(n))}`);
all("next, continue and proceed stay steps outside a dialog", list("Next; Continue; Proceed; Continuar; Next step; Continue to step 3; Siguiente paso"), (n) => (button(n).class !== "safe" || stepOf(n) !== "forward") && n);

// ── 4. Ordinary names of business applications ──

check("the list of ordinary names holds at least 200 of them", Object.values(ORDINARY).flat().length >= 200 && ORDINARY.safe.length >= 180, String(Object.values(ORDINARY).flat().length));
for (const [c, names] of Object.entries(ORDINARY)) all(`ordinary names that are ${c}`, names, (n) => button(n).class !== c && `${n}: ${shown(button(n))}`);
const TABLE: [names: string, expected: NameClass][] = [
  ["Cancel", "safe"], ["Cancel PO-1042; Close INC-2207; Cancelar orden; Cerrar orden; Cancelar la orden", "destructive"], ["Continue - $49.99; Proceed ($49.99); Skip 20%; Next 🗑; OK 💳; Continuar orden; Continue #4521; Cancel 3 items; Close 12", "unknown"],
  ["More options for this order: submit and pay", "destructive"],
];
for (const [names, expected] of TABLE) for (const n of list(names)) {
  const v = button(n);
  check(`finding: button "${n}" → ${expected}, and a run ${expected === "safe" ? "clicks it" : expected === "destructive" ? "leaves it to a person" : "asks"}`, v.class === expected && classifyAction({ kind: "click", targetName: n, targetRole: "button", label: n }) === { safe: "A_read", unknown: "C_consequential_write", commit: "C_consequential_write", destructive: "D_external_or_destructive" }[expected], shown(v));
}

// ── 5. Steps of a form ──

all("a step of the form is a plain next or back, with words of the form at most", [["Next", "forward"], ["Next →", "forward"], ["Continue", "forward"], ["Proceed to step 2", "forward"], ["Next page", "forward"], ["Siguiente", "forward"], ["Back", "back"], ["Previous", "back"], ["Go back", "back"], ["Back to step 1", "back"], ["Atrás", "back"]] as [string, string][], ([n, d]) => stepOf(n) !== d && `${n}: ${stepOf(n)}`);
all("what leaves the form, goes to another record or is not safe is none", [...list("Back to results; Back to list; Back to home; Go back to orders; Continue to results; Next order; Skip; Cancel; Close; OK; Done; Details; Next: pay"), ...Array.from({ length: 200 }, () => `${pick(["Next", "Previous", "Back to", "Continue", "Siguiente"])} ${identifier()}`), ...rows(RESIDUE["an amount"], ["next", "back", "continue"], 200)], (n) => stepOf(n) !== undefined && `${n}: ${stepOf(n)}`);
check("nor is a control in a dialog, one that is disabled, a toggle or a menu", isFormStep(element("Next", "button"), "forward") && !isFormStep(element("Next", "button"), "back") && ([{ dialogName: "Setup" }, { disabled: true }, { pressed: false }, { expanded: false }, { commit: true }, { shows: "Pay now" }] as Partial<SemanticElement>[]).every((x) => !isFormStep(element("Next", "button", x), "forward")) && !isFormStep(element("Next", "link", { href: "/x" }), "forward"));

// ── 6. Dialogs ──

const TITLES = [...VIEW, ...STORED, ...UNKNOWN, ...DESTROYS, ...COMMITS, ...list(`Cancel subscription?; Terminate membership?; Termination of contract; Employee dismissal; ¿Cancelas tu plan?; Keep your plan?; Leave your plan active?; Renewal of your plan; Return to the free plan?; Abort the job?; Beëindigen?; Show salary to the team?; Reload your card?; Cancel order status; Cancellation policy; End date`)];
const IN_DIALOGS = [...SAFE, ...AGREES, ...ORDINARY.safe, "Frobnicate", "PO-1042"];
const titled = Array.from({ length: 6000 }, () => [capital(pick(IN_DIALOGS)), pick(TITLES), pick(["Summary", "Details", "Overview", "Status", ...TITLES])] as const);
all("nothing in a dialog is safe by its name, whatever the title says and in every role but a tab", titled, ([n, t, second]) => (["button", "menuitem", "link"] as ElementRole[]).some((role) => [t, `${t} · ${second}`].some((dialogName) => classifyControl({ name: n, role, dialogName, ...(role === "link" ? { href: "/x" } : {}) }).class === "safe")) && `"${n}" in "${t}"`);
all("a title never makes a control safer, and a second title never safer than the first", titled, ([n, t, second]) => (rank(button(n, t)) < rank(button(n)) || rank(button(n, `${t} · ${second}`)) < rank(button(n, t)) || rank(button(n, `${second} · ${t}`)) < rank(button(n, t))) && `"${n}" in "${t} · ${second}": ${shown(button(n, t))}, ${shown(button(n, `${t} · ${second}`))}`);
all("a way out is unknown there, also where the title is destructive", LEAVES.flatMap((w) => DESTROYS.map((t) => [w, t])), ([w, t]) => (button(w, t).class !== "unknown" || button(w, t).doubt !== "answers") && !/guardar/i.test(t) && `"${w}" in "${t}": ${shown(button(w, t))}`);
for (const [titles, expected] of [[DESTROYS, "destructive"], [COMMITS, "commit"]] as const)
  all(`in a dialog that is ${expected}, everything but a way out does what the title says`, titles.flatMap((t) => [...STEPS, ...SHOWS, ...AGREES, "Frobnicate"].map((w) => [w, t])), ([w, t]) => button(w, t).class !== expected && `"${w}" in "${t}": ${shown(button(w, t))}`);
all("what says that it is expanded may open there, but no way out, no step and no agreement", TITLES.filter((t) => rank({ ...button("Frobnicate", t) }) === 1), (t) => (![...LEAVES, ...STEPS, ...AGREES].every((w) => !openToEvidence(button(w, t))) || !openToEvidence(button("Advanced", t)) || !openToEvidence(button("Show details", t))) && t);
check("a tab in a dialog only switches panels", classifyControl({ name: "Details", role: "tab", dialogName: "Delete all records?" }).class === "safe");
check("an item of a menu does what the item says, and is not safe either", classifyControl({ name: "Frobnicate", role: "menuitem", dialogName: "Delete all records?" }).class === "unknown" && classifyControl({ name: "Help", role: "menuitem", dialogName: "Are you sure?" }).class === "unknown");
check("the reason says which of the two it is", /what going ahead does/.test(explainVerdict(button("OK", "Are you sure?"))) && /answer to what the dialog proposes/.test(explainVerdict(button("Cancel", "Cancel order?"))));
check("a button of unknown effect that submits a form is a commit, also in such a dialog", classifyControl({ name: "OK", role: "button", dialogName: "Are you sure?", submit: true }).class === "commit");
check("a word of a dialog's title that is the application's own is not repeated in the verdict", button("OK", "Cancel Merger with Northwind?").word === "cancel", String(button("OK", "Cancel Merger with Northwind?").word));

// ── 7. A link and its address ──

const link = (href: string, name = "Details", dialogName?: string) => classifyControl({ name, role: "link", href, dialogName });
const ADDRESSES: [string, NameClass][] = [
  ["/orders/42", "safe"], ["/orders/new", "safe"], ["/payments/PAY-3020", "safe"], ["/payments?status=paid", "safe"], ["/mail/sent", "safe"], ["/projects/archived", "safe"], ["/pedidos/pagados", "safe"], ["/approvals", "safe"], ["/reports/order-history", "safe"], ["#pricing", "safe"], ["?page=2", "safe"], ["https://other.example/x", "safe"], ["/orders/create", "safe"], ["/settings?end=2026-01-31", "safe"], ["/supprimer/42", "safe"],
  ["/orders/42/delete", "destructive"], ["/x/1/cancel", "destructive"], ["/deleteuser?id=7", "destructive"], ["/orders/42/pay", "destructive"], ["/orders/42?action=archive", "destructive"], ["/cancel/order/42", "destructive"], ["/requests/7/close", "destructive"], ["/issues/DELETE-42", "destructive"], ["/orders/%64elete", "destructive"], ["/app#/users/7/remove", "destructive"], ["/mail/sent/7/cancel", "destructive"],
  ["/logout", "commit"], ["/sign-out", "commit"], ["/session/log_out", "commit"], ["/orders/42/confirm", "commit"], ["/orders/42/authorise", "commit"], ["/setup/finalise", "commit"], ["/save?id=1", "commit"], ["/orders/42?confirmed=1", "commit"], ["/users/7/block", "commit"], ["/archive", "commit"], ["/transfer-orders", "commit"],
  ["mailto:ana@example.com", "unknown"], ["/x%25%32%35%32%35%32%35%32%35%32%35", "unknown"],
];
for (const [href, expected] of ADDRESSES) check(`link "Details" to ${href} → ${expected}`, link(href).class === expected && (expected === "safe" || link(href).from === "url"), shown(link(href)));
check("a link's own instruction counts first, and its address does not excuse it", link("/orders/42", "Delete order").from === "name" && link("/orders/42", "Cancel PO-1042").class === "destructive" && link("/orders/42", "Cancelar orden").class === "destructive");
check("a name in another language is a link like any other, at an address that only shows a page", link("/x", "Löschen").class === "safe" && link("/x", "Frobnicate").class === "safe" && link("/x/1/cancel", "Cancel PO-1042").class === "destructive");
all("agreement is no navigation as a link either, in a dialog or outside one", AGREES.flatMap((w) => [capital(w), `${w} →`, `${w} to all`]), (n) => (link("/x", n).class === "safe" || link("/x", n, "Filters").class === "safe") && n);
check("a link whose name only holds such a word is navigation", ["How to accept payments", "Terms", "Service agreement"].every((n) => link("/x", n).class === "safe"));
check("a list of work is a link by its name, not when its address holds the same instruction about one record", link("/requisitions", "Approve requisitions").class === "safe" && link("/requisitions/42/approve", "Approve requisitions").class === "destructive" && link("/requisitions", "Approve requisitions $500").class === "destructive");
check("the reason names the address", /"cancel" in its address/.test(explainVerdict(link("/x/1/cancel"))) && /address cannot be read/.test(explainVerdict(link("mailto:a@example.com"))));
all("the worst instruction in an address decides, whatever stands before it", Array.from({ length: 2000 }, () => [address().replace(/[?#].*/, ""), pick(["delete", "remove", "cancel/order/7", "deleteuser", "eliminar"])]), ([before, last]) =>
  [true, false].some((isLink) => readAddress(`${before}/${last}`, { link: isLink }).class !== "destructive") && `${before}/${last}: ${shown(readAddress(`${before}/${last}`) as NameVerdict)}`);
for (const [href, word] of [["/archive/42/delete", "delete"], ["/transfer-orders/remove", "remove"], ["/submitorder?then=delete", "delete"]]) check(`a link to ${href} is destructive, by "${word}"`, link(href).class === "destructive" && link(href).word === word, shown(link(href)));
const PAGES = list("/approve/requests; /pay-bills; /orders/7/cancel; /mail/sent; /archive; /delete?step=1");
all("a link that stays on the page is read by what it adds to the address", PAGES.flatMap((p) => [["#details", "safe"], ["?page=2", "safe"], ["#/orders/7/delete", "destructive"], ["?action=delete", "destructive"], ["/orders/7/delete", "destructive"]].map(([href, c]) => [p, href, c])), ([p, href, c]) => readAddress(href, { base: `https://a.example${p}`, link: true, stays: true }).class !== c && `${href} on ${p}: ${readAddress(href, { base: `https://a.example${p}`, link: true, stays: true }).class}`);
check("the same address once more is read whole", readAddress("https://a.example/orders/7/cancel", { base: "https://a.example/orders/7/cancel", stays: true }).class === "destructive");
const long = (n: number, last: string) => `/${Array.from({ length: n }, () => "aa").join("-")}/${last}`;
check("only so many words of an address are read: what comes after them is unknown, what stands before them counts", readAddress(long(40, "x")).class === "safe" && readAddress(long(80, "x")).class === "unknown" && readAddress(long(80, "delete")).class !== "safe" && readAddress(`/delete${long(80, "x")}`).class === "destructive");

// ── 8. What is entered ──

const CLASS = ["A_read", "B_reversible_write", "C_consequential_write", "D_external_or_destructive"];

/** What each of those who ask says about the same control. */
const askers = (m: SemanticElement) => ({
  reader: classifyEntry(m).actionClass,
  action: classifyAction({ kind: "check", label: m.name, targetName: m.name, targetRole: m.role, targetInForm: Boolean(m.inForm), targetDialog: m.dialogName }),
  gate: gateAction({ kind: "check", name: m.name, role: m.role, inForm: Boolean(m.inForm), dialogName: m.dialogName }, { kind: "outside_agent" }).actionClass,
  undo: makeLedgerEntry({ runId: "r", programId: "p", stepId: "s", requestedBy: "agent", intent: "", reliedOn: [], decidedBy: "rule", actionClass: classifyEntry(m).actionClass, action: { kind: "check", label: "", targetName: m.name }, before: { key: m.key, value: "unchecked" }, after: { key: m.key, value: "checked" }, approval: "not_required", result: "ok" }).rollback.possible,
  discovery: toggleNotTriedReason(m) === undefined,
});
const ENTRIES = few(["Weekly digest", "Publish site", "Send invoices automatically", "Cancel subscription at renewal", "Löschen", "Amount", "Next", "Dark mode", "Close tab"], (name) => element(name, pick(["checkbox", "switch"] as ElementRole[]), { inForm: !random(2), ...(random(3) ? {} : { dialogName: "Setup" }) }), 8);
all("an entry is a draft inside a form, and outside one it takes effect at once for everybody who asks", ENTRIES, (m) => {
  const a = askers(m), B = "B_reversible_write";
  const ok = m.inForm ? a.reader === B && a.action === B && a.undo : a.reader !== B && a.reader !== "A_read" && a.action === a.reader && CLASS.indexOf(a.gate) >= CLASS.indexOf(a.reader) && !a.undo && !a.discovery;
  return !ok && `${m.name} ${m.role} ${m.inForm ? "in a form" : "outside"}: ${JSON.stringify(a)}`;
});
check("outside a form its name is read like a button's", ["Publish site", "Send invoices automatically", "Cancel subscription at renewal"].every((n) => classifyEntry(element(n, "switch", { inForm: false })).actionClass === "D_external_or_destructive") && classifyEntry(element("Dark mode", "switch", { inForm: false })).actionClass === "C_consequential_write");
for (const extra of [{ checked: false }, { checked: true }]) check(`an item of a menu that is ${extra.checked ? "" : "not "}ticked sets a value at once, whatever it is called and wherever the menu stands`, ["Internal", "Next", "Public to customers"].every((n) => { const m = element(n, "menuitem", { ...extra, inForm: true }); return classifyEntry(m).actionClass === "C_consequential_write" && notTriedReason(m) !== undefined && classifyAction({ kind: "click", label: n, targetName: n, targetRole: "menuitem", targetHolds: true }) === "C_consequential_write"; }));
check("a click on a field is an entry too", classifyAction({ kind: "click", label: "x", targetName: "Weekly digest", targetRole: "switch", targetInForm: false }) === "C_consequential_write" && classifyAction({ kind: "click", label: "x", targetName: "Weekly digest", targetRole: "switch", targetInForm: true }) === "B_reversible_write");

// ── 9. Discovery ──

const click = (targetName: string, targetRole: ElementRole = "button", extra: Partial<Action> = {}): Action => ({ kind: "click", target: `${targetRole}:${targetName.toLowerCase().replace(/[^a-z0-9]+/g, "-")}`, targetName, targetRole, label: `Click ${targetName}`, ...extra });

/** An application of several pages that discovery goes through with the real rules of the driver: a check on the live target, and the nearest control where the one asked for is gone. */
interface Site {
  /** What a freshly loaded page holds. */
  pages: Record<string, () => SemanticElement[]>;
  /** Dialogs that are open when a page is loaded. */
  dialog?: string;
  /** Whether Escape closes the dialog that is open. */
  escape?: boolean;
  onClick?: (name: string, show: (els: SemanticElement[], extra?: Partial<PageModel>) => void, now: PageModel) => void;
  onEntry?: (name: string, show: (els: SemanticElement[], extra?: Partial<PageModel>) => void, now: PageModel) => void;
  /** Runs while the cursor travels to a control. */
  between?: (show: (els: SemanticElement[], extra?: Partial<PageModel>) => void, now: PageModel) => void;
}
async function discover(site: Site) {
  const log: string[] = [];
  const marked = (p: PageModel): PageModel => ({ ...p, fingerprint: [p.url, ...p.dialogs, ...p.elements.map((e) => e.key), ...p.headings].join("|") });
  const load = (url: string) => marked({ ...pageWith(site.pages[url]?.() ?? [], { dialogs: site.dialog ? [site.dialog] : [] }), url });
  const show = (els: SemanticElement[], extra: Partial<PageModel> = {}) => { app.page = marked(pageWith(els, { url: app.page.url, ...extra })); };
  const app = fakeApp(load("/app"), (n) => { site.onClick?.(n, show, app.page); }, () => site.between?.(show, app.page), (n) => { log.push(`enter ${n}`); site.onEntry?.(n, show, app.page); });
  const { driver } = app as unknown as { driver: Record<string, unknown> & { perform: IframeDriver["perform"] } };
  const perform = driver.perform;
  Object.assign(driver, {
    goto: async (url: string) => { log.push(`goto ${url}`); app.page = load(url); return app.page; },
    reload: async () => { log.push("reload"); app.page = load(app.page.url); return app.page; },
    perform: async (a: Action, c?: Parameters<typeof perform>[1]) => {
      if (a.kind !== "press") return perform(a, c);
      log.push(`press ${a.value}`);
      if (site.escape !== false) app.page = marked({ ...pageWith(app.page.elements.filter((e) => !e.inDialog && e.role !== "menuitem")), url: app.page.url });
      return { ok: true, action: a, page: app.page, durationMs: 1 };
    },
  });
  const graph = createGraph("g");
  const { states } = await explore({ driver: app.driver, startUrl: "/app", appName: "App", graph, limits: { maxStates: 12 } });
  return { clicked: app.clicked, log, states, notTried: Object.fromEntries(graph.nodes.filter((n) => n.data?.notTried).map((n) => [n.label, String(n.data!.notTried)])), shown: JSON.stringify({ clicked: app.clicked, log }) };
}
const more = (extra: Partial<SemanticElement> = {}) => element("More", "button", { popup: true, expanded: false, ...extra });
/** One page with a menu that opens when "More" is clicked. */
const withMenu = (items: () => SemanticElement[], after: Site["onClick"] = () => {}): Site => ({ pages: { "/app": () => [more()] }, onClick: (n, show, now) => (n === "More" ? show([more(), ...items()]) : after(n, show, now)) });

/** The fake application, with the text of its dialogs. */
function withDialogText(app: ReturnType<typeof fakeApp>, text: () => string | undefined): void {
  const { driver } = app as unknown as { driver: { locate: (a: Action) => Located | null; perform: (a: Action, check?: (l: Located) => string | null) => unknown } };
  const { locate, perform } = driver;
  const said = (l: Located): Located => (l.model.dialogName ? { ...l, dialogText: text() } : l);
  driver.locate = (a) => { const l = locate(a); return l && said(l); };
  driver.perform = (a, check) => perform(a, check && ((l) => check(said(l))));
}

interface RunOptions { policy?: Partial<RunPolicy>; requirements?: Requirement[]; commit?: boolean; actor?: "agent" | "human" | "synthetic"; answer?: (n: number) => "granted" | "denied" }
async function run(app: ReturnType<typeof fakeApp>, actions: Action[], o: RunOptions = {}) {
  const asked: Omit<ApprovalRequest, "id" | "runId" | "requestedAt">[] = [];
  const events: unknown[] = [];
  const ledger: LedgerEntry[] = [];
  const workflow: Workflow = { id: "w", title: "W", startUrl: "/app", steps: [{ id: "s1", index: 0, title: "Step", actions, requirementIds: [], mode: "act", modeRationale: "", commit: Boolean(o.commit), judgment: false, anchor: {} }], successCriteria: [], confidence: 0.9 };
  const r = await runWorkflow({ driver: app.driver, workflow, requirements: o.requirements ?? [], context: {}, actor: o.actor ?? (o.policy?.scope ? "human" : "agent"), policy: o.policy, ledger: { runId: "r", programId: "p" }, hooks: { onLedger: (e) => ledger.push(e), onEvent: (...e) => events.push(e), requestApproval: async (q) => { asked.push(q); return o.answer?.(asked.length) ?? "granted"; } } });
  return { asked, ledger, left: r.leftForYou ?? [], events: JSON.stringify(events), outcome: r.outcome, error: r.error, clicked: app.clicked, consequential: r.consequential, shown: JSON.stringify({ asked: asked.map((a) => a.summary), clicked: app.clicked, outcome: r.outcome, error: r.error }) };
}

async function discoveryCases() {
  for (const [name, tried] of [["Next", true], ["Continue", true], ["Continue - $49.99", false], ["Next 🗑", false], ["Continue PO-1042", false], ["Next PO-1043", false], ["Proceed #4521", false], ["Next: pay", false], ["Continue to results", false]] as [string, boolean][]) {
    const d = await discover({ pages: { "/app": () => [element(name, "button")] } });
    check(`discovery: "${name}" is ${tried ? "the" : "no"} forward step`, d.clicked.includes(name) === tried, d.shown);
  }

  // A dialog is left without an answer
  const inside = (title: string) => ["Cancel", "Close", "No", "Not now", "OK", "Next", "Keep it", "Cancel PO-1042", "I understand"].map((n) => element(n, "button", { dialogName: title }));
  for (const title of ["Keep your plan?", "Cancel subscription? · Summary", "Terminate membership?", "Filters", "Are you sure?"]) {
    const d = await discover({ pages: { "/app": () => [element("Orders", "link", { href: "/app/orders" }), ...inside(title)] }, dialog: title, onClick: () => {} });
    check(`discovery leaves "${title}" with Escape and clicks nothing in it`, !d.clicked.length && d.log[1] === "press Escape" && d.log.includes("goto /app/orders") && Object.keys(d.notTried).includes("Not now"), d.shown);
  }
  let loads = 0;
  const once = await discover({ pages: { "/app": () => [element("Orders", "link", { href: "/app/orders" }), more(), ...(loads++ ? [] : inside("Setup"))] }, escape: false, onClick: () => {} });
  check("where Escape does not close it, the page is loaded again", !once.clicked.some((c) => c !== "More") || once.log.includes("reload"), once.shown);
  const opened = await discover({ ...withMenu(() => [element("Duplicate", "menuitem"), element("Rename", "menuitem")], (n, show) => show([more(), ...inside(`${n} it`)], { dialogs: [`${n} it`] })), escape: false });
  check("also after a menu item has opened one; then the next item is tried", opened.log.filter((l) => l === "reload").length === 2 && opened.clicked.includes("Duplicate") && opened.clicked.includes("Rename") && !opened.clicked.some((c) => /\[in/.test(c)), opened.shown);
  const stuck = await discover({ pages: { "/app": () => [element("Orders", "link", { href: "/app/orders" }), element("Next", "button"), ...inside("Cookies")], "/app/orders": () => [element("Late", "button")] }, dialog: "Cookies", escape: false });
  check("one that opens with the page and stays keeps discovery from every control, and the links beside it are followed", !stuck.clicked.length && stuck.log.includes("goto /app/orders"), stuck.shown);

  // Menus
  const names = [...ALSO_NOUNS.map((w) => `${capital(w)} report`), ...list("Trash list; Run payroll report; Update status; Sign policy; Place orders; Complete requests; Bulk update; Mark complete; Quick order; Return and refund; Return PO-1042 and refund; Return #42 and refund; Back $5 and pay; Cancel PO-1042; Cerrar orden; Close tab; OK; Yes, all; Upgrade $49; Authorise payment; Delete 🗑")];
  const items = await discover(withMenu(() => [...names.map((n) => element(n, "menuitem")), element("Internal", "menuitem", { checked: true }), element("Public to customers", "menuitem", { checked: false }), element("Duplicate", "menuitem"), element("Convert to opportunity", "menuitem")]));
  check("discovery tries a menu item only where the reader has nothing against its name, and says why it left the others", items.clicked.filter((c) => c !== "More").join() === "Duplicate,Convert to opportunity" && [...names, "Internal", "Public to customers"].every((n) => items.notTried[n]), items.shown + JSON.stringify(items.notTried));
  for (const [name, may] of [["Actions for Northwind", true], ["More options for Approve flow", false], ["Delete", false], ["Options for 50 %", false], ["OK", false]] as [string, boolean][]) {
    const menu = await discover({ pages: { "/app": () => [element(name, "button", { popup: true, expanded: false })] } });
    const section = await discover({ pages: { "/app": () => [element(name.replace("Actions", "Notes").replace(/More options|Options/, "Notes"), "button", { expanded: false })] } });
    check(`discovery ${may ? "opens" : "does not open"} a menu or a section called "${name}"`, menu.clicked.includes(name) === may && (section.clicked.length > 0) === may && (may || Boolean(menu.notTried[name])), menu.shown + section.shown);
  }
  const held = await discover({ pages: { "/app": () => [element("Bold", "button", { pressed: false, expanded: false }), element("Dark mode", "switch", { inForm: false, checked: false }), element("I agree to the terms", "checkbox", { checked: false }), element("Newsletter", "checkbox", { checked: false })] } });
  check("discovery flips no toggle outside a form, presses no toggle button, and states nothing for a person", held.clicked.length === 0 && held.log.filter((l) => l.startsWith("enter")).join() === "enter Newsletter,enter Newsletter", held.shown);
  const links = await discover({ pages: { "/app": () => [element("Details", "link", { href: "/app/42" }), element("First", "link", { href: "/app/42/cancel" }), element("Bye", "link", { href: "/app/logout" }), element("Done", "link", { href: "/app/done" }), { ...element("Odd", "link", { href: "/app/x%25%32%35%32%35%32%35%32%35%32%35" }), commit: undefined }] } });
  check("discovery: a link is followed only to an address that shows a page", links.log.join() === "goto /app,goto /app/42" && ["First", "Bye", "Odd", "Done"].every((n) => links.notTried[n]), links.shown);

  // The control that was read is the control that is clicked
  const INTO = [...list("Continue and pay $49.99; Continue - $49.99; Next: send the payment; Next: place order and pay; Delete project; Cancel order; Next PO-1043; OK; Nextt; Continue to checkout"), "Next 🗑"];
  const seats = (extra: Partial<SemanticElement> = {}) => element("Seats", "textbox", { required: true, ...extra });
  const turned = async (to: string) => [
    // After a field was filled, while the cursor travels, and after a refusal
    await discover({ pages: { "/app": () => [seats(), element("Next", "button")] }, onEntry: (_n, show, now) => show([now.fields[0], element(to, "button")]) }),
    await discover({ pages: { "/app": () => [element("Next", "button")] }, between: (show) => show([element(to, "button")]) }),
    await discover({ pages: { "/app": () => [element("Next", "button")] }, between: (show) => show([element(to, "button", { key: element("Next", "button").key })]) }),
    await discover({ pages: { "/app": () => [seats(), element("Next", "button")] }, onClick: (n, show) => { if (n === "Next") show([seats({ invalid: true, value: "x" }), element("Next", "button")], { alerts: ["Enter a code such as CS-1234"] }); }, onEntry: (_n, show, now) => { if (now.alerts.length || now.fields[0].value === "CS-1234") show([now.fields[0], element(to, "button")]); } }),
    await discover(withMenu(() => [element("Pause", "menuitem"), element("Duplicate project", "menuitem")], (n, show) => { if (n === "Pause") show([more(), element(to, "menuitem")]); })),
    await discover({ ...withMenu(() => [element("Duplicate project", "menuitem")]), between: (show, now) => { if (now.elements.some((e) => e.role === "menuitem")) show([more(), element(to, "menuitem", { key: element("Duplicate project", "menuitem").key })]); } }),
  ];
  const wrong: string[] = [];
  for (const to of INTO) for (const [i, d] of (await turned(to)).entries()) if (d.clicked.includes(to)) wrong.push(`${i}: ${to}`);
  check(`whatever a control turns into between reading and clicking, discovery does not activate that (${INTO.length * 6})`, !wrong.length, wrong.join(" | "));
  // The same control by its key and its name, and no longer what it was
  const left = [
    await discover({ pages: { "/app": () => [element("Newsletter", "checkbox", { checked: false })] }, between: (show) => show([element("Newsletter", "checkbox", { checked: false, inForm: false })]) }),
    await discover({ pages: { "/app": () => [seats(), element("Next", "button")] }, between: (show, now) => show([{ ...now.fields[0], inForm: false }, element("Next", "button", { pressed: false })]) }),
    await discover({ pages: { "/app": () => [element("Notes", "button", { expanded: false })] }, between: (show) => show([element("Notes", "button", { expanded: false, commit: true })]) }),
  ];
  check("nor does it where the same control has left its form, holds a value now or has become a commit", left.every((d) => !d.clicked.length && !d.log.some((l) => l.startsWith("enter"))), left.map((d) => d.shown).join(" | "));
  const renamed = await discover({ pages: { "/app": () => [seats(), element("Next", "button")] }, onEntry: (_n, show, now) => show([now.fields[0], element("Continue", "button")]) });
  check("a step that is still a step under its new name is read again and taken", renamed.clicked.length > 0 && renamed.clicked.every((c) => c === "Continue"), renamed.shown);
  const replaced = await discover({ pages: { "/app": () => [element("Newsletter", "checkbox", { checked: false })] }, onEntry: (_n, show) => show([element("Share my data", "checkbox", { checked: true })]) });
  check("a box that replaces itself is not switched back on another one", replaced.log.filter((l) => l.startsWith("enter")).join() === "enter Newsletter", replaced.shown);
  const deep = await discover({
    pages: { "/app": () => [element("Orders", "link", { href: "/app/orders" })], "/app/orders": () => [element("Desk chairs", "link", { href: "/app/orders/7" })], "/app/orders/7": () => [element("Cancel order", "button"), more()] },
    onClick: (n, show, now) => { if (n === "More") show([...now.elements.filter((e) => e.role !== "menuitem"), element("Printable version", "menuitem"), element("Rename", "menuitem")]); else if (n === "Printable version") show([element("Print view", "button")], { url: "/app/orders/7/print" }); },
  });
  check("going back to a page repeats only what was done on that page", deep.clicked.join() === "More,Printable version,More,Rename", deep.shown);
  const wizard = (at: number): SemanticElement[] => (at === 0 ? [seats(), element("Next", "button")] : [element("Region", "textbox"), more()]);
  const back = await discover({ pages: { "/app": () => wizard(0) }, onClick: (n, show, now) => { if (n === "Next") show(wizard(1)); else if (n === "More") show([...now.elements.filter((e) => e.role !== "menuitem"), element("Import lines", "menuitem"), element("Show help page", "menuitem"), element("Rename", "menuitem")]); else if (n === "Show help page") show([], { url: "/app/help" }); } });
  check("a screen of a wizard is reached again by its own entries and steps", back.clicked.join() === "Next,More,Show help page,Next,More,Rename" && back.log.filter((l) => l === "enter Seats").length === 2, back.shown);
}

// ── 10. Undo ──

async function undoCases() {
  const entry = { id: "e1", runId: "r", programId: "p", stepId: "s", t: 1, requestedBy: "agent", intent: "", reliedOn: [], decidedBy: "rule", actionClass: "B_reversible_write", action: { kind: "type", label: "Fill", targetName: "Amount", targetRole: "textbox" }, before: { key: "textbox:amount", value: "" }, after: { key: "textbox:amount", value: "5" }, approval: "not_required", result: "ok", rollback: { possible: true, method: "restore_value" } } as unknown as LedgerEntry;
  for (const [name, used] of [["Back", true], ["Previous", true], ["Back to step 1", true], ["Previous PO-1041", false], ["Back to order", false], ["Back to results", false], ["Back to list", false], ["Back to home", false], ["Back 🗑", false]] as [string, boolean][]) {
    const app = fakeApp(pageWith([element(name, "button")]), (_n, a) => a.show([element("Amount", "textbox", { value: "5" })]));
    const { restored } = await rollbackEntries(app.driver, [{ ...entry }], ["/app"]);
    check(`undo: "${name}" is ${used ? "the" : "no"} way back`, (app.clicked.length === 1) === used && (restored.length === 1) === used, app.clicked.join());
  }
  const turning = fakeApp(pageWith([element("Back", "button")]), (_n, a) => a.show([element("Amount", "textbox", { value: "5" })]), (a) => { if (a.page.actions.length) a.show([element("Back", "button", { shows: "Discard order" })]); });
  await rollbackEntries(turning.driver, [{ ...entry }], ["/app"]);
  check("undo clicks the way back only while it still is one", turning.clicked.length === 0);
  for (const [what, field, done] of [["in its form", {}, true], ["that stands in no form any more", { inForm: false }, false]] as [string, Partial<SemanticElement>, boolean][]) {
    const app = fakeApp(pageWith([element("Amount", "textbox", { value: "5", ...field })]));
    check(`undo writes the old value back into a field ${what}: ${done}`, ((await rollbackEntries(app.driver, [{ ...entry }], ["/app"])).restored.length === 1) === done && (app.page.fields[0].value === "") === done);
  }
}

// ── 11. Runs ──

async function runCases() {
  // An entry outside a form
  const site = () => fakeApp(pageWith([element("Headline", "textbox", { value: "" }), element("Publish site", "switch", { inForm: false, checked: false }), element("Dark mode", "switch", { inForm: false, checked: false }), element("Weekly digest", "switch", { checked: false }), element("Save site", "button")]));
  const need = (id: string, text: string) => ({ id, text, kind: "field", judgment: false, expectation: {} }) as unknown as Requirement;
  const flip = (name: string, id: string): Action => ({ kind: "check", target: `switch:${name.toLowerCase().replace(/ /g, "-")}`, targetName: name, targetRole: "switch", value: `{{req:${id}}}`, label: `Set ${name}` });
  for (const [name, ends] of [["Publish site", "left"], ["Dark mode", "asked"], ["Weekly digest", "done"]] as const) {
    const wants = { ...need("r5", name), expectation: { acceptedValues: ["true"] } } as unknown as Requirement;
    const [yes, no] = [await run(site(), [flip(name, "r5")], { requirements: [wants] }), await run(site(), [flip(name, "r5")], { requirements: [wants], answer: () => "denied" })];
    const on = (r: typeof yes) => r.ledger.some((e) => e.action.kind === "check" && e.result === "ok");
    check(`a run ${ends === "left" ? "leaves a destructive switch outside a form to a person" : ends === "asked" ? "asks before it flips a switch outside a form" : "flips a switch in a form as a draft"}`,
      ends === "left" ? !on(yes) && !yes.asked.length && yes.outcome === "abandoned" : ends === "asked" ? on(yes) && yes.asked.length === 1 && /not in a form/.test(yes.asked[0].summary) && !on(no) && no.outcome === "abandoned" && yes.ledger[0].actionClass === "C_consequential_write" && yes.ledger[0].approval === "granted" && !yes.ledger[0].rollback.possible : on(yes) && !yes.asked.length && yes.ledger[0].rollback.possible, yes.shown + no.shown);
  }

  // The step of the form
  const planned = [click("Next")];
  for (const live of ["Next PO-1043", "Back to results", "Continue to results"]) {
    const app = fakeApp(pageWith([element(live, "button"), element("Name", "textbox")]));
    const r = await run(app, planned);
    check(`a planned "Next" that is gone is not taken for "${live}"`, !app.clicked.length && r.outcome !== "completed" && !r.asked.length, r.shown);
  }
  const renamed = fakeApp(pageWith([element("Continue", "button")]));
  check("it is for the step under its new name", (await run(renamed, planned)).clicked.join() === "Continue");
  let at = 0;
  const pager = () => element("Next PO-1043", "button");
  const screens = [() => [DM, pager(), NEXT], () => [element("Back", "button"), pager(), CREATE]];
  const held: Record<string, string> = {};
  const two = savingApp(screens[0](), {}, (name, a) => {
    for (const x of a.page.fields) held[x.name] = x.value ?? "";
    if (name === "Next") at = 1; else if (name === "Back") at = 0; else return;
    a.show(screens[at]().map((e) => (held[e.name] ? { ...e, value: held[e.name] } : e)), FORM);
  });
  const through = await runForm(two, flow(step("s1", [fill(DM, "{{req:r1}}"), press("Next")]), step("s2", [create])), { ask: BOTH });
  check("a run that reads an answer back goes through its own form and not to another record", through.outcome === "completed" && !two.clicked.some((c) => c.includes("PO-")) && two.clicked.filter((c) => c === "Back").length >= 1, through.shown);

  // What a control says of itself speaks only for a name the reader has nothing against
  for (const [name, extra, asks] of [["Advanced", {}, false], ["Advanced", { dialogName: "Setup" }, false], ["OK", { dialogName: "New terms" }, true], ["Next", { dialogName: "New terms" }, true], ["Cancel", { dialogName: "New terms" }, true], ["Continue - $49.99", {}, true], ["Payment terms", {}, true], ["Done", {}, true]] as [string, Partial<SemanticElement>, boolean][]) for (const sign of [{ expanded: false }, { popup: true, expanded: false }]) {
    const app = fakeApp(pageWith([element(name, "button", { ...extra, ...sign })]));
    const r = await run(app, [click(name)], { answer: () => "denied" });
    check(`"${name}"${extra.dialogName ? ` in "${extra.dialogName}"` : ""} that says it ${"popup" in sign ? "opens a menu" : "is closed"} ${asks ? "asks" : "opens"}`, (r.asked.length === 1) === asks && (app.clicked.length === 0) === asks, r.shown);
  }
  const inSetup = fakeApp(pageWith([element("Rename", "button", { dialogName: "Setup" })]));
  const vouched = await run(inSetup, [click("Rename", "button", { targetDialog: "Setup", evidence: "navigates", evidenceRoute: "/app" })], { answer: () => "denied" });
  check("nothing discovery saw speaks for a control in a dialog, because it answers none", vouched.asked.length === 1 && !inSetup.clicked.length, vouched.shown);
  const plannedEvidence = { evidence: "navigates" as const, evidenceRoute: "/app" };
  for (const name of ["OK", "Upgrade $49", "Close tab"]) check(`nor does what discovery saw speak for "${name}"`, classifyAction(click(name, "menuitem", plannedEvidence)) === "C_consequential_write" && classifyAction(click("Duplicate", "menuitem", plannedEvidence)) === "A_read");

  // The reminder: an agreement is put to the person, with what the dialog says.
  const SAYS = "Opportunities without details are left out of the forecast.";
  const form = () => [element("Amount", "textbox", { inForm: true, value: "5" }), element("Create", "button")];
  const reminder = (title = "Data quality reminder") => pageWith([element("I understand", "button", { dialogName: title })], { dialogs: [title] });
  const steps = [click("I understand"), click("Create", "button", { targetCommit: true })];
  const closing = (page = reminder()) => { const app = fakeApp(page, (n, a) => { if (n === "I understand") a.show(form()); }); withDialogText(app, () => SAYS); return app; };
  for (const title of ["Data quality reminder", "Filters", "Details", "Step 3"]) {
    const whole = await run(closing(reminder(title)), steps, { commit: true });
    check(`a run asks before it agrees in "${title}": the request has its title and its text, and is not about the commit`, whole.asked.length === 2 && whole.asked[0].control?.dialog === title && whole.asked[0].dialogText === SAYS && whole.asked[0].commit === false && whole.asked[1].commit === true && whole.asked[1].dialogText === undefined && whole.clicked.length === 2, whole.shown);
    const stored = JSON.stringify(storedApproval({ ...whole.asked[0], title: `Acknowledge "${title} of Merger"`, control: { ...whole.asked[0].control!, key: "button:i-understand@of-Merger", region: `${title} of Merger`, dialog: `${title} of Merger`, dialogText: SAYS }, summary: whole.asked[0].summary.replaceAll(title, `${title} of Merger`) }));
    check("nothing of the dialog's words is in an event or in a stored record: not the text, not a print of it, not the title", /what going ahead does/.test(whole.asked[0].summary) && !whole.events.includes("forecast") && !/forecast|Merger|dialogSays|dialogText/.test(stored) && /a dialog/i.test(stored), stored);
  }
  const unmarked = fakeApp(pageWith([element("I understand", "button"), element("Done", "button"), element("OK to all", "button")]));
  const onPage = await run(unmarked, [click("I understand"), click("Done"), click("OK to all")]);
  check("an agreement asks on a page that marks no dialog as well", onPage.asked.length === 3 && onPage.clicked.length === 3, onPage.shown);
  for (const name of ["I understand", "OK", "Accept", "Done"]) for (const dialogName of ["New terms", undefined]) for (const actor of ["agent", "human", "synthetic"] as const) {
    const app = fakeApp(pageWith([element(name, "button", { dialogName })]));
    const r = await run(app, [click(name)], { policy: { commits: "auto" }, actor });
    check(`with approvals off, "${name}"${dialogName ? " in a dialog" : ""} is ${actor === "synthetic" ? "clicked by somebody who plays a person" : `left to the person (${actor})`}`, (app.clicked.length === 1) === (actor === "synthetic") && (actor === "synthetic" || (r.outcome === "abandoned" && r.left.some((l) => l.name === name))), r.shown);
  }
  const other = fakeApp(pageWith([element("Frobnicate", "button")]));
  check("with approvals off any other control is still clicked", (await run(other, [click("Frobnicate")], { policy: { commits: "auto" } })).clicked.length === 1);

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
  let text = SAYS;
  const turning = fakeApp(reminder(), (n, a) => { if (n === "I understand") a.show(form()); });
  withDialogText(turning, () => text);
  const changed = await run(turning, steps, { commit: true, answer: (n) => { if (n === 1) text = "All records will be shared."; return n === 1 ? "granted" : "denied"; } });
  check("an approval does not count for other words under the same title", changed.asked.length === 2 && changed.asked[1].dialogText === "All records will be shared." && turning.clicked.length === 0, changed.shown);

  // A dialog that covers the form: what the person decided there is read behind it, and where the page no longer holds it the run ends.
  for (const [what, covered, extra, passes] of [["covers the form", true, {}, true], ["covers a review that repeats the answers", "review", {}, true], ["covers a form that holds something else now", true, { "Decision-maker": "Helen Marsh — VP Operations" }, false], ["has replaced the form", false, {}, false]] as [string, boolean | "review", Record<string, string>, boolean][]) {
    const app = savingApp([DM, FS, NEXT], {}, (name, a) => {
      if (name === "Next") {
        const fields = a.page.fields.map((x) => ({ ...x, value: extra[x.name] ?? x.value }));
        const definitions = fields.map((x) => ({ label: x.name, value: x.value! }));
        a.show([element("I understand", "button", { dialogName: "Data quality reminder" })], { ...FORM, dialogs: ["Data quality reminder"], ...(covered ? { behind: covered === "review" ? { fields: [], definitions } : { fields, definitions: [] } } : {}) });
        Object.assign(app, { kept: { fields, definitions } });
      } else if (name === "I understand") { const { kept } = app as unknown as { kept: { definitions: PageModel["definitions"] } }; a.show([CREATE], { ...FORM, dialogs: [], definitions: kept.definitions }); }
    });
    const understood = press("I understand", { target: element("I understand", "button").key });
    const r = await runForm(app, flow(step("s1", [fill(DM, "{{req:r1}}"), fill(FS, "{{req:r2}}"), press("Next")]), step("s2", [understood, create])), { ask: BOTH });
    check(`when a dialog ${what}, the run ${passes ? "goes on once the person has answered it" : "ends in front of it"}`, passes ? r.outcome === "completed" && app.saved.length === 1 && r.approvals.length === 2 && !r.approvals[0].fields?.some((x) => x.unread) : r.outcome === "abandoned" && !r.approvals.length && !app.clicked.some((c) => c.startsWith("I understand")), r.shown);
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
}

void (async () => {
  await discoveryCases();
  await undoCases();
  await runCases();
  console.log(failed ? `\n${failed} check(s) failed` : "\nALL PASS");
  process.exit(failed ? 1 : 0);
})();
