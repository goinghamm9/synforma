import type { ElementRole } from "../types";

/**
 * Control-name vocabulary: what a control's own words say about activating it.
 *
 * One place for every word list, shared by the snapshot (the commit flag), discovery (what is never tried), the
 * trust engine (action classes) and the runner (the approval gate). Pure: no DOM, no knowledge of any application.
 * English and Spanish only; a name in another language is "unknown", and unknown fails closed where it matters.
 *
 * Every word below is lowercase without diacritics, because names are normalized that way before matching. The lists
 * hold base forms; `englishForms` and `spanishForms` add the inflected ones.
 */

export type NameClass = "destructive" | "commit" | "safe" | "unknown";

export interface NameVerdict {
  class: NameClass;
  /** The word or phrase that decided the class, normalized; absent when nothing did. */
  word?: string;
  /** What was read: the control's name, the dialog it sits in, its submit type, or its role alone. */
  from?: "name" | "dialog" | "submit" | "role";
}

const list = (s: string) => s.trim().split(/\s+/);
const words = (s: string) => new Set(list(s));

// ── Inflection ──

/**
 * How a word stands to the instruction: the instruction itself ("delete", "elimínalo"), or a form that tells what
 * happens or happened ("deletes", "deleting", "deleted").
 */
type Form = "instruction" | "telling" | "participle";
type Forms = Map<string, Form>;

/** Verbs whose last consonant doubles before -ed and -ing. */
const DOUBLING = words(`submit resubmit drop ban stop reset transfer cancel ship`);
const IRREGULAR_PAST: Record<string, string> = { send: "sent", resend: "resent", pay: "paid", buy: "bought", withdraw: "withdrew withdrawn", reset: "reset" };
/** Gerunds that name a department or a section rather than something being done. */
const SECTION_GERUNDS = words(`purchasing ordering booking scheduling posting signing`);

/** Base, -s, -ing and -ed. A verb that is also a noun gets no -s form: "Refunds" and "Orders" are lists. */
function englishForms(verbs: string[], alsoNouns = false): Forms {
  const out: Forms = new Map();
  for (const v of verbs) {
    const add = (form: string, as: Form) => { if (!out.has(form) && !(alsoNouns && SECTION_GERUNDS.has(form))) out.set(form, as); };
    const consonantY = /[^aeiou]y$/.test(v);
    const stem = v.replace(/e$/, "");
    const stems = DOUBLING.has(v) ? [v + v[v.length - 1], ...(v === "cancel" ? [v] : [])] : [stem];
    add(v, "instruction");
    if (!alsoNouns) add(consonantY ? v.replace(/y$/, "ies") : /(s|x|z|ch|sh)$/.test(v) ? `${v}es` : `${v}s`, "telling");
    for (const s of stems) add(`${s}ing`, "telling");
    if (IRREGULAR_PAST[v]) for (const past of list(IRREGULAR_PAST[v])) add(past, "participle");
    else if (consonantY) add(v.replace(/y$/, "ied"), "participle");
    else for (const s of stems) add(`${s}ed`, "participle");
  }
  return out;
}

/** Imperatives (tú, usted) and gerunds that the regular endings do not give. */
const IRREGULAR_ES: Record<string, string> = {
  aprobar: "aprueba apruebe aprobando", cerrar: "cierra cierre cerrando", transferir: "transfiere transfiera transfiriendo",
  destruir: "destruye destruya destruyendo", pedir: "pide pida pidiendo", restablecer: "restablece restablezca restableciendo",
  detener: "deten detenga deteniendo",
};
const ENCLITICS = list(`lo la los las le les me se`);
/** Imperatives that are another word altogether, in English or in Spanish: they decide only in front of an article. */
const OTHER_WORDS = words(`active done quite cobre importe`);
const ARTICLES = words(`el la los las lo su sus tu tus este esta estos estas todo toda todos todas`);

/** Infinitive, both imperatives, the gerund, and each of them with an enclitic pronoun ("elimínalo", "bórrelo"). */
function spanishForms(infinitives: string[]): Forms {
  const out: Forms = new Map();
  for (const inf of infinitives) {
    const stem = inf.slice(0, -2);
    const ar = inf.endsWith("ar");
    const soft = stem.replace(/c$/, "qu").replace(/g$/, "gu").replace(/z$/, "c");
    const [tu, usted, gerund] = IRREGULAR_ES[inf] ? list(IRREGULAR_ES[inf]) : ar ? [`${stem}a`, `${soft}e`, `${stem}ando`] : [`${stem}e`, `${stem}a`, `${stem}iendo`];
    for (const form of [inf, tu, usted, gerund]) {
      const as: Form = form === gerund ? "telling" : "instruction";
      if (!out.has(form)) out.set(form, as);
      for (const e of ENCLITICS) if (!out.has(form + e)) out.set(form + e, as);
    }
  }
  return out;
}

/** The two halves of a class: verbs that decide anywhere in a name, and words that are also nouns (see `verbPosition`). */
interface VerbList { anywhere: Forms; whereAVerbStands: Forms; /** As listed, before inflection. */ base: string[] }

/** Spanish imperatives that are also everyday nouns or adjectives: "Firma", "Página pública", "Lista vacía". */
const NOUNISH_ES = words(`compra reserva firma programa publica completa vacia limpia activa invite archive reserve`);

function verbList(english: string, englishAlsoNouns: string, spanish: string): VerbList {
  const anywhere = englishForms(list(english));
  const whereAVerbStands = englishForms(list(englishAlsoNouns), true);
  for (const [form, as] of spanishForms(list(spanish))) {
    if (whereAVerbStands.has(form) || anywhere.has(form)) continue;
    (NOUNISH_ES.has(form) ? whereAVerbStands : anywhere).set(form, as);
  }
  return { anywhere, whereAVerbStands, base: [...list(english), ...list(englishAlsoNouns), ...list(spanish)] };
}

// ── Word lists ──

/**
 * External or irreversible: something leaves the organization, moves money, or cannot be taken back. The second list
 * holds words that are also everyday nouns ("Create purchase requisition", "View archive", "Trash"): destructive where a
 * verb stands; elsewhere on a button or menu item the base form still counts as a commit.
 */
const DESTRUCTIVE_NOUNS_TOO = `pay purchase refund charge transfer archive trash`;
const DESTRUCTIVE = verbList(
  `delete remove send resend approve publish terminate wipe reset purge erase revoke reject void buy unsubscribe
   deactivate disable destroy discard uninstall disconnect suspend withdraw donate deploy drop truncate kill ban
   disburse remit broadcast`,
  DESTRUCTIVE_NOUNS_TOO,
  `eliminar borrar quitar enviar reenviar mandar pagar aprobar publicar transferir archivar restablecer revocar rechazar
   reembolsar anular comprar desactivar deshabilitar destruir descartar desinstalar desconectar suspender vaciar cobrar
   donar truncar apagar`,
);
const DESTRUCTIVE_OR_NOUN = words(DESTRUCTIVE_NOUNS_TOO);

/** Destructive wording that takes more than one word. */
const DESTRUCTIVE_PHRASES = [
  "dar de baja", "darse de baja", "darme de baja", "dando de baja", "a la papelera", "shut down", "shut off", "shutting down", "shuts down",
  "shutdown", "empty trash", "empty the trash", "empty bin", "empty recycle bin", "throw away",
];
/** "Drop files here", "Drag and drop", "Drop-down": the word is about the pointer or a list. */
const DROP_OF_INTERFACE = words(`here drag down off`);

/** Creates or changes a record inside the application. The second list holds nouns and adjectives too ("Sort order", "Report issue"). */
const COMMIT = verbList(
  `create submit resubmit save confirm finish apply assign accept generate grant authorize activate enable clear
   import merge restore share checkout`,
  `order book issue post update complete register invite schedule sign place`,
  `crear guardar confirmar completar finalizar reservar pedir emitir actualizar aplicar registrar invitar asignar
   programar firmar aceptar generar autorizar activar habilitar limpiar importar restaurar compartir terminar`,
);

/** Nouns of the destructive verbs. They decide in a dialog's title, and after "confirm" in a control's name. */
const DESTRUCTIVE_TITLE_NOUNS = words(`
  deletion deletions removal erasure termination cancellation cancelation closure deactivation revocation suspension
  withdrawal destruction disposal uninstallation disconnection rejection publication archival unsubscription truncation
  eliminacion borrado supresion cancelacion cierre baja desactivacion revocacion suspension destruccion desinstalacion
  desconexion rechazo publicacion envio anulacion reembolso
`);
/** Nouns of the commit verbs, for a dialog's title only: OK in "Confirmation" agrees to something the title does not say. */
const COMMIT_TITLE_NOUNS = words(`
  confirmation submission creation registration activation authorization assignment restoration completion approval payment
  confirmacion creacion registro activacion autorizacion asignacion restauracion finalizacion aprobacion pago
`);
const CONFIRMING = words(`confirm continue proceed complete finish confirmar continuar completar finalizar`);

/** Reading and moving about. With anything after them that is not a piece of interface, the name is not known to be safe. */
const READING = words(`
  view see show open preview search find filter sort edit details expand collapse hide more less help back return
  ver abrir mostrar ocultar buscar filtrar ordenar editar detalles mas menos volver regresar
`);
/** Pure navigation or disclosure: activating it changes what is shown, never what is stored. */
const SAFE = words(`
  next continue proceed skip expand collapse show hide more less open view see filter search find sort edit
  details preview refresh reload help done
  siguiente continuar omitir mostrar ocultar mas menos abrir ver filtrar buscar ordenar editar detalles
`);
const SAFE_PHRASES = ["got it", "i understand", "learn more", "entendido"];

/** Dismissal: leaves without doing what the screen or dialog proposes. */
const DISMISS = words(`cancel close dismiss back previous prev no later cancelar cancela cerrar cierra atras volver anterior regresar`);
const DISMISS_PHRASES = ["not now", "keep editing", "keep it", "go back", "never mind", "ahora no", "seguir editando"];
/** Acknowledging: harmless alone, but it means "go ahead" inside a dialog that proposes something. */
const ACKNOWLEDGE = words(`ok okay`);

/**
 * What may follow a safe word and leave the name safe: pieces of interface and editing, and the small words around
 * them. "Close window" and "View all details" stay safe; "Close deal" and "Open dispute" name something of the business,
 * and Synforma does not know what happens to it.
 */
const INTERFACE_WORDS = words(`
  dialog window panel menu navigation tab tabs sidebar drawer popup modal toolbar section sections page pages step steps
  view views editor list results columns options actions filter filters search sort selection details preview help
  settings home editing edit edits changes information info next previous
  dialogo ventana panel menu navegacion pestana pestanas seccion secciones pagina paginas paso pasos vista vistas lista
  listado resultados columnas opciones acciones filtro filtros busqueda orden seleccion detalle detalles ayuda ajustes
  configuracion inicio edicion cambios informacion siguiente anterior atras
`);
const SMALL_WORDS = words(`
  the this my all more less to of in for from now and or thanks please
  el la los las este esta mi todo toda todos todas mas menos a al de del en por ahora y o gracias
`);

/** "Cancel" and "close" are dismissals alone; with a business object after them they end it. */
const CANCEL_OR_CLOSE = new Map([...englishForms(["cancel", "close"]), ...spanishForms(["cancelar", "cerrar"])]);
/** "End subscription", "Stop service": the same, but the words are too common to count away from a verb's place. */
const END_OR_STOP = new Map([...englishForms(["end", "stop"]), ...spanishForms(["terminar", "detener"])]);
const BUSINESS_OBJECTS = words(`
  account accounts subscription subscriptions order orders plan plans membership memberships project projects
  contract contracts booking bookings reservation reservations appointment appointments payment payments invoice invoices
  policy policies workspace workspaces organization organizations deal deals opportunity opportunities ticket tickets
  period periods transfer transfers shipment shipments meeting meetings service services campaign campaigns trial trials
  lease leases server servers instance instances database databases employment
  cuenta cuentas suscripcion suscripciones pedido pedidos plan planes membresia membresias proyecto proyectos
  contrato contratos reserva reservas cita citas pago pagos factura facturas poliza polizas organizacion
  oportunidad oportunidades periodo periodos transferencia transferencias envio envios reunion reuniones servicio
  servicios servidor servidores
`);
/** A piece of interface that carries a business object's name ("Close account menu") does not end the object. */
const INTERFACE_NOUNS = words(`menu panel dialog window tab sidebar drawer popup modal ventana pestana dialogo`);
/** "Cancel editing project" cancels the editing. */
const EDITING_WORDS = words(`editing edit search selection edicion busqueda seleccion`);

/** "Run payroll", "Process payments": an everyday verb that moves money because of what follows it. */
const RUN_VERBS = new Map([...englishForms(["run", "process", "execute", "release"]), ...spanishForms(["procesar", "ejecutar"])]);
const MONEY_RUNS = words(`payroll payout payouts payment payments nomina nominas pago pagos`);

/** Read-only things a noun can qualify: "Purchase history", "Order details", "Refund policy", "Pay slips". */
const NOUN_HEADS = words(`
  history details status policy policies report reports list log overview summary settings orders requisitions requests
  slip slips stub stubs
`);

/** Words after which a verb stands: "Confirm and pay", "Continue to order", "Guardar y enviar". */
const JOINERS = words(`and or then to y e o luego para`);
/** "Back to order" names a place, not an instruction. */
const RETURNING = words(`back return go volver regresar`);
/** Openers that carry no meaning of their own: "Yes, refund", "Please order". */
const FILLERS = words(`yes ok okay please now si`);

// ── Reading a name ──

interface Token {
  text: string;
  /** The first word of the name, or the first after punctuation such as a comma or a dash. */
  startsClause: boolean;
}

/** A record's identifier is not wording: "PAY-3020" does not pay. */
const RECORD_ID = /\b[A-Z]{1,6}-\d+\b/g;
/** Neither is a product's name that happens to hold a verb. */
const PRODUCT_NAMES = /\b(PayPal|SendGrid|SharePoint|ShareFile)\b/g;
/** "Actions for ci-deploy": what follows is the name of a record, not of an action. */
const MENU_OF_RECORD = /^((?:more\s+)?(?:actions|options|menu)|(?:mas\s+)?(?:acciones|opciones))\s+(?:for|of|de|para)\s.*$/;

function tokensOf(name: string): Token[] {
  const plain = name.replace(RECORD_ID, " ").replace(PRODUCT_NAMES, (p) => p.toLowerCase())
    .replace(/(\p{Ll})(\p{Lu})/gu, "$1 $2") // "DeleteAll"
    .normalize("NFD").replace(/\p{M}+/gu, "").toLowerCase().replace(/['’]/g, "").trim().replace(MENU_OF_RECORD, "$1");
  const out: Token[] = [];
  let end = 0;
  for (const m of plain.matchAll(/[\p{L}\p{N}]+/gu)) {
    const between = plain.slice(end, m.index);
    // A hyphen inside a word does not start a clause ("e-sign"); a spaced one does ("Order - confirm").
    out.push({ text: m[0], startsClause: out.length === 0 || /[^\s\-_/'"“”()]|\s[-/]\s/.test(between) });
    end = m.index + m[0].length;
  }
  return out;
}

const phraseIn = (tokens: Token[], phrases: string[]) => {
  const text = ` ${tokens.map((t) => t.text).join(" ")} `;
  return phrases.find((p) => text.includes(` ${p} `));
};
const phraseAtStart = (tokens: Token[], phrases: string[]) => {
  const text = `${tokens.map((t) => t.text).join(" ")} `;
  return phrases.find((p) => text.startsWith(`${p} `));
};
const lastWord = (tokens: Token[]) => tokens[tokens.length - 1].text;

/** Whether a word that could be a noun stands where an instruction does: first, after a filler, after a joiner or a comma. */
function verbPosition(tokens: Token[], i: number): boolean {
  if (NOUN_HEADS.has(lastWord(tokens)) && i < tokens.length - 1) return false;
  if (tokens[i].startsClause) return true;
  const before = tokens[i - 1].text;
  if (FILLERS.has(before)) return verbPosition(tokens, i - 1);
  if (!JOINERS.has(before)) return false;
  return !(i >= 2 && RETURNING.has(tokens[i - 2].text));
}

/** What is being read. `link`: the name of a real destination, where "Sent" and "Archived projects" are places. */
type Reading = "control" | "link" | "title";

function listed(verbs: VerbList, tokens: Token[], i: number, reading: Reading): boolean {
  const t = tokens[i].text;
  const form = verbs.anywhere.get(t) ?? verbs.whereAVerbStands.get(t);
  if (!form) return false;
  if (reading === "link" && form !== "instruction") return false;
  // "Show archived", "View sent": the things that were, not something to do.
  if (form === "participle" && i > 0 && READING.has(tokens[0].text)) return false;
  if (OTHER_WORDS.has(t) && !ARTICLES.has(tokens[i + 1]?.text)) return false;
  if (t === "drop" && tokens.some((x) => DROP_OF_INTERFACE.has(x.text))) return false;
  return verbs.anywhere.has(t) || verbPosition(tokens, i);
}

/** "Cancel subscription", "Closing the account", "End trial": the verb and the object it ends. */
function endedObject(tokens: Token[], i: number, reading: Reading): string | undefined {
  const t = tokens[i].text;
  const form = CANCEL_OR_CLOSE.get(t) ?? (verbPosition(tokens, i) ? END_OR_STOP.get(t) : undefined);
  if (!form || (reading === "link" && form !== "instruction")) return undefined;
  if (form === "participle" && i > 0 && READING.has(tokens[0].text)) return undefined;
  const rest = tokens.slice(i + 1).map((x) => x.text);
  if (EDITING_WORDS.has(rest[0]) || (INTERFACE_NOUNS.has(lastWord(tokens)) && !rest.some((x) => JOINERS.has(x)))) return undefined;
  const object = rest.find((x) => BUSINESS_OBJECTS.has(x));
  if (object) return object;
  // A dialog that asks "Cancel request?" proposes to cancel it, whatever the request is.
  return reading === "title" ? rest.find((x) => !INTERFACE_WORDS.has(x) && !SMALL_WORDS.has(x)) : undefined;
}

function destructiveWord(tokens: Token[], reading: Reading): string | undefined {
  const phrase = phraseIn(tokens, DESTRUCTIVE_PHRASES);
  if (phrase) return phrase;
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i].text;
    if (listed(DESTRUCTIVE, tokens, i, reading)) return t;
    const object = endedObject(tokens, i, reading);
    if (object) return `${t} ${object}`;
    if (RUN_VERBS.has(t) && verbPosition(tokens, i)) {
      const money = tokens.slice(i + 1).find((x) => MONEY_RUNS.has(x.text));
      if (money) return `${t} ${money.text}`;
    }
  }
  if (reading === "title" || (reading === "control" && CONFIRMING.has(tokens[0].text))) return titleNoun(tokens, DESTRUCTIVE_TITLE_NOUNS);
  return undefined;
}

/** "Record deletion" and "Confirmation", but not "Deletion history" or "View confirmation". */
function titleNoun(tokens: Token[], nouns: Set<string>): string | undefined {
  if (NOUN_HEADS.has(lastWord(tokens)) || READING.has(tokens[0].text)) return undefined;
  return tokens.find((t) => nouns.has(t.text))?.text;
}

/** The safe word a name starts with, when nothing after it says more than which piece of interface is meant. */
function safeWord(tokens: Token[]): string | undefined {
  const phrase = phraseAtStart(tokens, [...SAFE_PHRASES, ...DISMISS_PHRASES]);
  const first = tokens[0].text;
  if (!phrase && !SAFE.has(first) && !DISMISS.has(first) && !ACKNOWLEDGE.has(first)) return undefined;
  const rest = tokens.slice(phrase ? phrase.split(" ").length : 1).map((t) => t.text);
  if (!rest.every((t) => INTERFACE_WORDS.has(t) || SMALL_WORDS.has(t) || /^\d{1,2}$/.test(t))) return undefined;
  // "Cancel all" cancels all of something; "Cancel all changes" says what.
  if (!phrase && CANCEL_OR_CLOSE.has(first) && rest.length && !rest.some((t) => INTERFACE_WORDS.has(t))) return undefined;
  return phrase ?? first;
}

function classifyTokens(tokens: Token[], reading: Reading): NameVerdict {
  if (!tokens.length) return { class: "unknown" };
  const destructive = destructiveWord(tokens, reading);
  if (destructive) return { class: "destructive", word: destructive, from: "name" };
  const commit = tokens.find((_, i) => listed(COMMIT, tokens, i, reading))?.text ?? (reading === "title" ? titleNoun(tokens, COMMIT_TITLE_NOUNS) : undefined);
  if (commit) return { class: "commit", word: commit, from: "name" };
  const safe = safeWord(tokens);
  if (safe) return { class: "safe", word: safe, from: "name" };
  // "Full refund", "Continue refund": the noun of something consequential, with no reading word in front of it.
  const noun = tokens.find((t) => DESTRUCTIVE_OR_NOUN.has(t.text));
  if (noun && !NOUN_HEADS.has(lastWord(tokens)) && !READING.has(tokens[0].text)) return { class: "commit", word: noun.text, from: "name" };
  return { class: "unknown" };
}

/**
 * What a name says: destructive beats commit, whole words anywhere in it; safe only when the whole name is a safe word
 * or phrase, alone or about a piece of interface. A safe word in front of anything else is unknown.
 */
export function classifyName(name: string): NameVerdict {
  return classifyTokens(tokensOf(name), "control");
}

// ── Dialogs ──

/** Joins a dialog's accessible name and its first heading when they differ; each part is read as a title of its own. */
export const DIALOG_NAME_SEPARATOR = " · ";

const CANCEL_NOUNS = words(`cancellation cancelation closure cancelacion cierre`);

/** What a dialog proposes, by the worse of its titles, and whether the thing it proposes is itself to cancel or close. */
function classifyDialog(dialogName: string): NameVerdict & { cancels: boolean } {
  const parts = dialogName.split(DIALOG_NAME_SEPARATOR).map((p) => classifyTokens(tokensOf(p), "title"));
  const worst = parts.find((p) => p.class === "destructive") ?? parts.find((p) => p.class === "commit") ?? parts[0];
  const cancels = parts.some((p) => {
    const first = p.class === "destructive" ? p.word!.split(" ")[0] : "";
    return CANCEL_OR_CLOSE.has(first) || CANCEL_NOUNS.has(first);
  });
  return { ...worst, from: "dialog", cancels };
}

/** "Cancel" in "Cancel subscription?": it may leave the dialog or do what the dialog proposes. "Close window" is clear. */
function ambiguousDismissal(tokens: Token[]): boolean {
  return tokens.some((t) => CANCEL_OR_CLOSE.has(t.text)) && !tokens.some((t) => INTERFACE_WORDS.has(t.text));
}

/** Cancel, close, back, no: the way out without doing what is proposed. Give the dialog's name to rule out an ambiguous "Cancel". */
export function isDismissal(name: string, dialogName?: string): boolean {
  if (classifyName(name).class !== "safe") return false;
  const tokens = tokensOf(name);
  if (!DISMISS.has(tokens[0].text) && !phraseAtStart(tokens, DISMISS_PHRASES)) return false;
  return !(dialogName && classifyDialog(dialogName).cancels && ambiguousDismissal(tokens));
}

// ── Controls ──

/**
 * "Refund payment" in a menu opens the refund form in the billing pattern (the form's own button issues the refund), so
 * that exact shape, the verb and one record noun, is left "unknown" for a menu item instead of destructive: discovery
 * may try it and the runner then needs discovery's evidence. A bare "Refund", or the same words on a button, a link
 * or a dialog, stay destructive.
 */
const REFUND_FORM_ITEM = /^refund (payment|charge|invoice|order)$/;

export interface ControlDescription {
  name: string;
  role?: ElementRole;
  /** Accessible name and first heading of the dialog the control sits in, if any (`SemanticElement.dialogName`). */
  dialogName?: string;
  /** The control submits a form (type="submit"). */
  submit?: boolean;
  /**
   * A link's href as written, "" when it has none. Leave it out only when the caller has no element to look at; the
   * link is then taken at its role, so whoever has the element must pass it.
   */
  href?: string;
}

/** Whether an href leads somewhere. Without that, `<a href="#">` is a button drawn as a link. */
export function hasDestination(href: string | undefined): boolean {
  const h = (href ?? "").replace(/[\u0000-\u0020]+/g, "");
  return h !== "" && h !== "#" && h !== "#!" && !/^javascript:/i.test(h);
}

/** A link named "Approve requisitions" or "Pay invoices" opens the list of them; the verb is the list's purpose. */
const WORKLIST_LINK = /^(approve|pay|aprobar|pagar) (?!.*\b(all|every|selected|todo|todos|todas)\b).*s$/;

/** What activating a control would do, judged by its name, role, destination and dialog. */
export function classifyControl(c: ControlDescription): NameVerdict {
  // Tabs only switch panels, whatever they are called.
  if (c.role === "tab") return { class: "safe", from: "role" };
  const tokens = tokensOf(c.name);
  const text = tokens.map((t) => t.text).join(" ");
  if (c.role === "link" && (c.href === undefined || hasDestination(c.href))) {
    // Links navigate; only a destructive instruction makes one suspect.
    const link = classifyTokens(tokens, "link");
    return link.class === "destructive" && !WORKLIST_LINK.test(text) ? link : { class: "safe", from: "role" };
  }
  const own = classifyTokens(tokens, "control");
  if (c.role === "menuitem" && own.word === "refund" && REFUND_FORM_ITEM.test(text)) return { class: "unknown" };
  if (own.class === "destructive") return own;
  if (c.dialogName && c.role !== "menuitem") {
    const { cancels, ...dialog } = classifyDialog(c.dialogName);
    if (isDismissal(c.name)) return cancels && ambiguousDismissal(tokens) ? { class: "unknown", from: "dialog" } : own;
    // "Continue" in "Delete all records?" deletes the records.
    if (dialog.class === "destructive" || (dialog.class === "commit" && own.class !== "commit")) return dialog;
  }
  if (c.submit && own.class === "unknown") return { class: "commit", word: "submit", from: "submit" };
  return own;
}

/** One phrase saying why, for the Work Graph, the approval request and the audit. */
export function explainVerdict(v: NameVerdict): string {
  if (v.class === "unknown" && v.from === "dialog") return "it may leave the dialog or do what the dialog proposes";
  if (v.class !== "destructive" && v.class !== "commit") return "nothing in its name says what it does";
  const what = v.class === "destructive" ? "external or destructive" : "a commit";
  if (v.from === "submit") return `${what}: it submits a form`;
  return `${what}: "${v.word}" in ${v.from === "dialog" ? "the dialog's name" : "its name"}`;
}

/**
 * The word lists, for a reader outside the engine: base forms, the words that are also nouns and the phrases included.
 * They are not the whole rule: inflected forms count too, and position, objects ("cancel order") and dialogs matter.
 */
export function describeVocabulary(): { destructive: string[]; commit: string[]; safe: string[]; dismiss: string[]; languages: string[] } {
  const once = (...parts: Iterable<string>[]) => [...new Set(parts.flatMap((p) => [...p]))];
  return {
    destructive: once(DESTRUCTIVE.base, DESTRUCTIVE_PHRASES),
    commit: once(COMMIT.base),
    safe: once(SAFE, ACKNOWLEDGE, SAFE_PHRASES),
    dismiss: once(DISMISS, DISMISS_PHRASES),
    languages: ["English", "Spanish"],
  };
}

// ── For a reader that is only told about a control (engine/gate.ts) ──
//
// Nothing above this line depends on what follows: Synforma's own runs read a live control and keep their own reading.

/** Places an application's links and tabs lead to. Plurals only where the singular is also a verb ("Contact", "Record", "Report"). */
const PLACES = words(`
  dashboard inbox activity timeline history notes comments files documents attachments customers customer contacts leads
  products reports people team teams users members profile calendar messages notifications tasks items records
  general billing about contents catalog data analytics insights
  clientes cliente contactos productos informes usuarios equipo calendario mensajes notificaciones tareas documentos notas
  actividad perfil resumen historial ordenes
`);
const SHOWING = words(`view see show ver mostrar`);
/** In a dialog's title these say that something is being changed: "Done" in "Edit details" may store it. */
const CHANGING = words(`edit edits editing changes edicion cambios`);
/** Sort order for an interface, a purchase order for a business. A reader that cannot see which takes it for the second. */
const ORDEN = words(`orden ordenes`);
/** Last words that prove the words before them are a noun: "Transfer policy", "Report history". */
const PROOF_OF_NOUN = words(`history details status policy policies overview summary`);
/** Places whose name is also an instruction in front of another noun: "Report customer", "Log activity", "Page people". */
const VERB_OR_PLACE = words(`report log list page plan lease invoice`);

const plainWords = (s: string): string[] => s.normalize("NFD").replace(/\p{M}+/gu, "").toLowerCase().replace(/['’]/g, "").match(/[\p{L}\p{N}]+/gu) ?? [];
const small = (w: string) => SMALL_WORDS.has(w) || /^\d{1,2}$/.test(w);

/** An amount, a percentage, a numbered reference or a record's identifier. */
const FIGURE = /\p{Sc}|%|#\s*\d|\d[.,]\d|\b[A-Z]{1,6}-\d/u;
/** Anything that is not a letter, a digit, punctuation, a sign of comparison, an arrow, a chevron or a cross: "🗑", "💳". */
const PICTURE = /[^\p{L}\p{M}\p{N}\p{P}\p{Z}\p{Cc}\p{Cf}+<>=|~^`´×÷¬\u2190-\u21FF\u25B2-\u25C5\u2715-\u2718\u27F0-\u27FF\u2900-\u297F\u2A2F\u2B05-\u2B0D]/u;

/** Whether a text holds more than its words say: the word lists drop figures and symbols, and take "orden" for sorting. */
export function saysMore(text: string): boolean {
  return FIGURE.test(text) || PICTURE.test(text) || plainWords(text).some((w) => ORDEN.has(w));
}

/** Whether a name is only words for places in an application: "Orders", "Payment history", "View all invoices". */
export function namesAPlace(name: string): boolean {
  if (FIGURE.test(name) || PICTURE.test(name)) return false;
  const all = plainWords(name);
  const rest = SHOWING.has(all[0]) ? all.slice(1) : all;
  if (rest.length === all.length && rest[0] === "report" && rest.length === 1) return false;
  const last = rest[rest.length - 1];
  if (rest.length === all.length && VERB_OR_PLACE.has(rest[0]) && rest.slice(1).some((w) => !small(w)) && !PROOF_OF_NOUN.has(last) && !/^(settings|list|log)$/.test(last)) return false;
  return rest.some((w) => !small(w)) && rest.every((w) => small(w) || PLACES.has(w) || BUSINESS_OBJECTS.has(w) || INTERFACE_WORDS.has(w) || NOUN_HEADS.has(w));
}

/** Whether a dialog's title speaks of the interface and of nothing else: "Filters", "Step 2 of 3". Every word counts. */
export function isInterfaceTitle(title: string): boolean {
  if (saysMore(title)) return false;
  const all = plainWords(title);
  return all.some((w) => INTERFACE_WORDS.has(w)) && all.every((w) => small(w) || SHOWING.has(w) || (INTERFACE_WORDS.has(w) && !CHANGING.has(w)));
}

/** The verb and what it ends or pays when both are among these words, in any order: an address says "cancel/order" and "order/cancel". */
export function endingAmong(all: string[]): string | undefined {
  const object = all.find((w) => BUSINESS_OBJECTS.has(w) || ORDEN.has(w));
  const money = all.find((w) => MONEY_RUNS.has(w));
  for (const w of all) {
    if (object && (CANCEL_OR_CLOSE.has(w) || END_OR_STOP.has(w))) return `${w} ${object}`;
    if (money && RUN_VERBS.has(w)) return `${w} ${money}`;
  }
  return undefined;
}

/** "Cancel PO-1042", "INC-2207: close", "Cerrar orden": the verb, when what it ends is a record the word lists pass over. */
export function endedRecord(text: string): string | undefined {
  const all = plainWords(text);
  if (!text.match(RECORD_ID) && !all.some((w) => ORDEN.has(w))) return undefined;
  // "Close menu for PO-1042" and "Cancel editing" end a piece of interface.
  if (all.some((w) => INTERFACE_NOUNS.has(w) || EDITING_WORDS.has(w))) return undefined;
  return all.find((w) => [CANCEL_OR_CLOSE.get(w), END_OR_STOP.get(w)].some((form) => form && form !== "participle"));
}

/** To cancel, in the languages a title is most often in besides English and Spanish. Only for an ambiguous "Cancel". */
const CANCEL_ELSEWHERE = words(`annuler resilier annulla annullare annuleren opzeggen stornieren abbrechen kundigen beenden encerrar anular anula anule`);
const KEEPING = new Map([...englishForms(["keep", "stay", "remain", "retain", "save", "continue", "renew"]), ...spanishForms(["mantener", "conservar", "guardar", "continuar", "seguir", "quedar", "renovar"])]);
KEEPING.set("kept", "participle");
const DECLINING = words(`no not never later nunca`);
const END_OF_TIME = words(`date dates time day`);

/**
 * Whether what looks like the way out of a dialog may be the consequential answer: "Cancel" where the title speaks of
 * cancelling, closing, stopping or ending in any form, and "No" where it asks whether to keep something.
 */
export function ambiguousAnswer(name: string, title: string): boolean {
  const said = plainWords(name), asked = plainWords(title);
  if (DECLINING.has(said[0]) || (said[0] === "ahora" && said[1] === "no")) return asked.some((w) => KEEPING.has(w));
  if (!said.some((w) => CANCEL_OR_CLOSE.has(w)) || said.some((w) => INTERFACE_NOUNS.has(w))) return false;
  if (PROOF_OF_NOUN.has(asked[asked.length - 1])) return false;
  return asked.some((w, i) => CANCEL_OR_CLOSE.has(w) || CANCEL_NOUNS.has(w) || CANCEL_ELSEWHERE.has(w) || (END_OR_STOP.has(w) && !END_OF_TIME.has(asked[i + 1])));
}

const RECORDS = words(`orders requests reports requisitions slips`);
/**
 * "Transfer orders", "Refund requests": an instruction about many records, although it reads like the name of a list.
 * "Purchase orders" and "Pay slips" are nouns in every application that has them.
 */
export function actsOnMany(all: string[]): string | undefined {
  const verb = all[0];
  if (all.length < 2 || !DESTRUCTIVE_OR_NOUN.has(verb) || !RECORDS.has(all[all.length - 1])) return undefined;
  return verb === "purchase" || (verb === "pay" && all[1] === "slips") ? undefined : verb;
}

/**
 * What the reading of "More options for …" leaves out as the name of a record. `certain`: after "this order", where no
 * name can stand. Elsewhere it is a part that begins with a verb or follows an "and", and a record can be called
 * "Approve flow", so that is a reason to ask and no more.
 */
export function wordsAfterMenu(name: string): { text: string; certain: boolean }[] {
  const plain = name.normalize("NFD").replace(/\p{M}+/gu, "").toLowerCase().trim();
  if (!MENU_OF_RECORD.test(plain)) return [];
  const rest = plain.replace(/^.*?\s(?:for|of|de|para)\s+/, "");
  const pointed = /^(?:this|that|these|those|est[ea]s?)\s+\S+\s+(.+)$/.exec(rest);
  if (pointed) return [{ text: pointed[1], certain: true }];
  const parts = rest.split(/\s(?:and|then|y|e|luego)\s/);
  return parts.filter((part) => {
    const word = classifyName(part).word;
    // "Actions for order 42": the record, by its kind.
    if (BUSINESS_OBJECTS.has(plainWords(part)[0])) return false;
    return word !== undefined && plainWords(part)[0] === word.split(" ")[0];
  }).map((text) => ({ text, certain: false }));
}

/** A form of cancel or close that instructs, or, where the caller says so, of end or stop. "Closed" is a state. */
export const endsWhateverFollows = (w: string, endOrStop: boolean): boolean => CANCEL_OR_CLOSE.get(w) === "instruction" || (endOrStop && END_OR_STOP.get(w) === "instruction");
export const isProofOfNoun = (w: string): boolean => PROOF_OF_NOUN.has(w);
/** Whether a word names a place or a thing of the business, so that finding it in an address says nothing about an action. */
export const isPlaceWord = (w: string): boolean => small(w) || PLACES.has(w) || BUSINESS_OBJECTS.has(w) || INTERFACE_WORDS.has(w) || NOUN_HEADS.has(w);

/** Objects that verbs run into in an address, besides places and business objects. */
const JOINED_OBJECTS = words(`
  request requests message mail email emails post posts item user record file document report comment member contact lead product
  task form forms draft page link photo image job jobs issue issues application applications quote quotes claim claims expense
  expenses loan bill bills cart basket group groups role roles access password passwords money funds key keys session
  sessions device devices entry entries article articles selected
  correo correos mensaje solicitud solicitudes orden usuario formulario articulo articulos cambios documento registro
  registros todo todos producto tarea
`);
const JOINED_WHOLE = words(`all now it me`);
const JOINED_FRONT = words(`do bulk mass quick force ajax`);
const isObject = (w: string) => JOINED_OBJECTS.has(w) || PLACES.has(w) || BUSINESS_OBJECTS.has(w);

/**
 * The verb in a word of an address that runs into its object: "cancelorder", "sendemail", "orderpay", "dosubmit".
 * `commits` are the commit words that count in an address. "Sender", "payroll", "closet" and "purchaseorder" hold none.
 */
export function joinedVerb(word: string, commits: Set<string>): string | undefined {
  const acts = (v: string) => v !== "purchase" && (DESTRUCTIVE.anywhere.get(v) === "instruction" || DESTRUCTIVE.whereAVerbStands.get(v) === "instruction" || CANCEL_OR_CLOSE.get(v) === "instruction" || commits.has(v));
  for (let i = 2; i <= Math.min(20, word.length - 2); i++) {
    const front = word.slice(0, i), rest = word.slice(i);
    if (END_OR_STOP.get(front) === "instruction" && isObject(rest) && !/^users?$/.test(rest)) return front;
    if (acts(front) || front === "del") {
      if (isObject(rest) || JOINED_WHOLE.has(rest)) return front;
      for (let n = 4; n <= Math.min(14, rest.length); n++) if (isObject(rest.slice(0, n))) return front;
    }
    if ((isObject(front) || JOINED_FRONT.has(front)) && rest.length <= 20 && acts(rest)) return rest;
  }
  return undefined;
}
