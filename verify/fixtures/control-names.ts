/**
 * Names of controls, titles of dialogs and addresses, written down apart from the vocabulary, for the spec of the readers
 * (names.spec.ts) and the spec of the gate that stands on them (gate.spec.ts). Generated ones come from a fixed seed.
 */
import type { NameClass } from "../../lib/synforma/interaction/vocabulary";

export const list = (s: string) => s.split(";").map((x) => x.trim()).filter(Boolean);

// A fixed seed: the same names every time.
let seed = 20270101;
export const random = (n: number) => (seed = (seed * 48271) % 2147483647) % n;
export const pick = <T>(from: T[]): T => from[random(from.length)];
export const digits = (n: number) => String(1 + random(9)) + Array.from({ length: n - 1 }, () => random(10)).join("");

// Each safe word in exactly one group, as vocabulary.ts has them.
export const LEAVES = list("cancel; close; dismiss; back; previous; prev; no; later; not now; keep editing; keep it; go back; never mind; cancelar; cancela; cerrar; cierra; atras; volver; anterior; regresar; ahora no; seguir editando");
export const STEPS = list("next; skip; continue; proceed; siguiente; omitir; continuar");
export const SHOWS = list("expand; collapse; show; hide; more; less; open; view; see; filter; search; find; sort; edit; details; preview; refresh; reload; help; learn more; mostrar; ocultar; mas; menos; abrir; ver; filtrar; buscar; ordenar; editar; detalles");
export const SAFE = [...LEAVES, ...STEPS, ...SHOWS];
/** Words that agree: safe nowhere, alone or with others. */
export const AGREES = list("ok; okay; yes; yep; done; accept; accepted; agree; agreed; acknowledge; acknowledged; understand; understood; sure; got it; i understand; i agree; si; vale; listo; hecho; aceptar; acepto; acepta; aceptado; entendido; entiendo; acuerdo; conforme");
/** After these an identifier names the record that is shown, opened or moved to. */
export const NAMES_A_RECORD = list("view; see; show; open; preview; search; find; details; expand; collapse; next; back; previous; prev; go back; ver; mostrar; abrir; buscar; detalles; siguiente; atras; volver; anterior; regresar");
/** Letters that are a currency make an amount of it. */
const CURRENCY = /^(USD|EUR|GBP|JPY|CHF|CAD|AUD|MXN|BRL|COP|ARS|CLP|PEN|INR|CNY|SEK|NOK|DKK|PLN)-/;
export const identifier = (): string => { const id = anyIdentifier(); return CURRENCY.test(id) ? identifier() : id; };
const anyIdentifier = () => `${Array.from({ length: 1 + random(5) }, () => pick([..."ABCFGHIJKLMNOPQRTUVWXYZ"])).join("")}-${digits(1 + random(6))}${random(4) ? "" : `-${digits(2)}`}`;
/** What can stand beside a safe word and is accounted for by nothing. */
export const RESIDUE: Record<string, () => string> = {
  "an amount": () => pick([() => `${pick([..."$€£¥₹"])}${digits(1 + random(4))}${random(2) ? `.${digits(2)}` : ""}`, () => `${digits(2)},${digits(2)} €`, () => `${digits(2)}.${digits(2)}`, () => `${digits(2)},-`, () => `${digits(2)} ${digits(2)}`, () => `${digits(1)}\u00a0${digits(3)}`, () => `${digits(2)}${pick([", ", ". ", " - ", "-", "–", " / ", "/", "`", " : "])}${digits(2)}`, () => `${pick(["+", "-", "~", "= ", "< ", "±"])}${digits(2)}`, () => pick(["⑤", "²", "USD-50", "EUR-20"])])(),
  "a percentage": () => `${digits(1 + random(2))}${pick(["%", " %", "％", "‰"])}`,
  "a decimal or a fraction": () => pick([`${digits(1)}.${digits(1)}`, `${digits(1)},${digits(2)}`, `.${digits(2)}`, "½", "¾"]),
  "a numbered reference": () => pick([`#${digits(1 + random(5))}`, `# ${digits(2)}`, `No. ${digits(2)}`, `№ ${digits(2)}`, `nº ${digits(2)}`, digits(3 + random(6))]),
  "a pictograph": () => pick(["🗑", "💳", "✅", "⚠️", "💸", "🛒", "❌", "★", "©", "👨‍💻", "🇪🇸", "☠", "✉", "☀", "☁", "°", "✓", "−", "⃠", "\u20e3"]),
  "a word nobody knows": () => pick([() => Array.from({ length: 6 + random(4) }, () => pick([..."bcdfgjklmpqvwxz"])).join(""), () => pick(["löschen", "削除", "удалить", "payroll", "percent", "euros", "order", "orden", "deal", "pedido", "everyone"])])(),
};
export const JOINTS = [" ", " - ", ": ", ", ", " (", " – ", "/", " → ", "\u200b ", " | ", "… "];
export const rows = (residue: () => string, words: string[], n = 1500) =>
  Array.from({ length: n }, () => {
    const word = pick(words);
    const middle = random(3) ? "" : ` ${pick(["details", "the list", "this page", "now", "2"])}`;
    const part = residue();
    return random(5) ? `${random(2) ? word : word.toUpperCase()}${middle}${pick(JOINTS)}${part}` : `${part}${pick(JOINTS)}${word}`;
  });
export const ENDS = list("cancel; close; cancelar; cerrar; cancela; cierra; end; stop; detener");
/** A menu's name, and instructions in what may follow it. */
export const MENUS = list("More options for; More actions for; Más opciones para; Más acciones de");
export const INSTRUCTIONS: [string, NameClass][] = [["submit and pay", "destructive"], ["delete", "destructive"], ["pay now", "commit"], ["cancel the order", "destructive"], ["cerrar orden", "destructive"], ["save", "commit"], ["assign owner", "commit"], ["guardar", "commit"]];

/** Ordinary names of business applications. */
export const ORDINARY: Record<NameClass, string[]> = {
  safe: list(`Next; Next step; Next page; Next >; Next →; Next »; Previous; Previous page; Prev; Back; ← Back; Back to list; Back to results; Back to home; Go back; Back to PO-1042; Next PO-1043; Previous INV-2041;
    Show 10 more; Show 25; Show more; Show less; Show more results; Show all; Show all columns; Show columns; Hide columns; Hide filters; Show filters; Show details; Show PO-1042; Hide details; Hide panel; More; More…; More ⋮; More options; More actions; More details; More information; Less;
    Expand; Expand all; Expand section; Expand PO-1042; Collapse; Collapse all; Collapse sidebar; Collapse menu; Open; Open menu; Open navigation; Open details; Open filters; Open PAY-3020; Open panel;
    Close; Close ×; ✕ Close; Close window; Close dialog; Close panel; Close menu; Close menu for PO-1042; Close PO-1042 panel; Close sidebar; Close details; Close preview; Dismiss; Dismiss this; Cancel; Cancel editing; Cancel edit; Cancel search; No; No, thanks; No thanks; Not now; Later; Never mind; Keep it; Keep editing;
    Continue; Continue editing; Continue to next step; Continue to details; Continue to results; Continue →; Proceed; Proceed to step 2; Skip; Skip this step; Skip for now; Skip to results;
    Search; Search results; Search list; Find; Find in page; Find next; Filter; Filter list; Filter results; Sort; Sort columns; Sort results; View; View all; View details; View all details; View PO-1042; View CASE-77 details; View list; View results; Preview; Preview changes; Preview PO-1042; Details; Details PO-1042;
    Edit; Edit details; Edit columns; Edit view; Edit filters; Edit settings; Edit selection; Refresh; Refresh list; Refresh page; Reload; Reload page; Help; Help for this page; Learn more; See all; See details; See INC-9;
    Siguiente; Siguiente página; Siguiente paso; Anterior; Atrás; Volver; Volver a la lista; Volver al inicio; Volver a PO-1042; Regresar; Continuar; Continuar al siguiente paso; Omitir; Omitir este paso; Omitir por ahora; Mostrar más; Mostrar todo; Mostrar detalles; Mostrar 10 más; Mostrar filtros; Ocultar; Ocultar filtros; Ocultar columnas;
    Más; Más opciones; Más información; Más detalles; Más acciones; Menos; Ver; Ver todo; Ver detalles; Ver más; Ver PO-1042; Ver lista; Ver resultados; Abrir; Abrir menú; Abrir detalles; Abrir FAC-2041; Cerrar; Cerrar ventana; Cerrar menú; Cerrar panel; Cerrar diálogo; Cancelar; Cancelar edición; Cancelar búsqueda;
    Buscar; Buscar en la lista; Filtrar; Filtrar resultados; Ordenar; Ordenar columnas; Ordenar por; Editar; Editar detalles; Editar vista; Detalles; No, gracias; Ahora no; Seguir editando`),
  unknown: list(`Duplicate; Export; Export to CSV; Download PDF; Print; Copy link; Upload file; Add line; Select all; Mark as read; Log out; Open ticket; Search customers; Edit customer; View history; First page; Page 2; Actions; Actions for PO-1042; Options; Menu; PO-1042 details; Edit PO-1042; Skip 20%; Cerrar sesión; Exportar; Descargar; Zoom in; Today; OK; Okay; Got it; I understand; Done; Done editing; Entendido; Close this tab; Close tab; Cancel changes; Cancel selection; Cancelar cambios; Cancel section 12; More options for PO-1042; More options for Northwind Systems`),
  commit: list(`Clear; Apply filters; Save view; Assign to me; Guardar; Create order; Submit; Confirmar; Generate report; New order; View order; Nuevo pedido; Ver pedido; Issue refund; View archive; Payment method; Approvals; More options for this order; Más opciones para este pedido`),
  destructive: list(`Close period; Cancel order; Enviar; Delete filter; Remove column; Reset filters; Send; Approve; Cancel PO-1042; Cerrar FAC-2041; Cancelar pedido; Archive report; More options for ci-deploy`),
};

// Titles of dialogs
export const VIEW = list("Filters; Columns; Sort; Sorting; Step 2 of 3; Help; Details; View details; Show columns; Filters panel; Search results; Preview; Filtros; Columnas; Paso 1 de 4; Ayuda; Detalles; Filters · Columns");
export const STORED = list("Settings; Options; Preferences; Edit details; Changes; Selection; Editor; Edit columns; Column settings; Actions; Ajustes; Configuración; Opciones; Cambios; Edición; Filters · Settings");
export const UNKNOWN = list("Are you sure?; Data quality reminder; New requisition; Alle Datensätze löschen?; 削除しますか; Dialog; Window; Information; Notice; Order details; Sort order; PO-1042 details; Details $5; Filters 🗑; Step 3 of 3; Paso 2/2; Help, are you sure?; Filters · Are you sure?");
export const DESTROYS = list("Delete all records?; ¿Eliminar el registro?; Record deletion; Confirmation · Delete all records?; Send invoice; Cancelar orden; Close INC-2207?");
export const COMMITS = list("Create opportunity; Confirmation; Guardar; Order submission");

// Addresses
export const PIECES = list("orders; order; users; 42; PO-1042; cancel; close; delete; deleteUser; cancelorder; sendemail; pay; paid; sent; archive; transfer-orders; approve; history; policy; logout; log-out; edit; new; view; q; action; do; end; start; stop; v1; confirm; save; saved; block; put; put-away; pay-report; order-history; remove%20all; %64elete; orden; cancelar; eliminar; run; payroll; del; end-user; confirmed; 1; true; 2026-01-31");
export const address = () => `/${Array.from({ length: 1 + random(4) }, (_, i) => (i ? pick(["/", "/", "?", "&", "=", "#/", "-"]) : "") + pick(PIECES)).join("")}`;
