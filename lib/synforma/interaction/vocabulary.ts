import type { ElementRole } from "../types";
// The two readers use each other at call time only: a link's address is part of what it says, and an address holds words.
import { readAddress } from "./address";

/**
 * Control-name vocabulary: what a control's own words say about activating it.
 *
 * One place for every word list, shared by the snapshot (the commit flag), discovery (what is never tried), the
 * trust engine (action classes) and the runner (the approval gate). Pure: no DOM, no knowledge of any application.
 * English and Spanish only; a name in another language is "unknown", and unknown fails closed where it matters.
 *
 * Nothing in a name is set aside unread. What is no word (a record's identifier, an amount, a symbol, what follows "More
 * options for") is kept beside the words, and "safe" is given in one place (`safeName`), which accounts for every part of
 * the name or does not give it. Where the reader is not sure, the answer is "unknown", never "safe".
 *
 * Every word below is lowercase without diacritics, because names are normalized that way before matching. The lists
 * hold base forms; `englishForms` and `spanishForms` add the inflected ones.
 */

export type NameClass = "destructive" | "commit" | "safe" | "unknown";

export interface NameVerdict {
  class: NameClass;
  /** The word or phrase that decided the class, normalized; absent when nothing did. */
  word?: string;
  /** What was read: the control's name, the dialog it sits in, its submit type, its role alone, or a link's address. */
  from?: "name" | "dialog" | "submit" | "role" | "url";
  /** What the name holds besides its words, and whether the verdict could tell what it stands for. */
  aside?: { kind: AsideKind; accounted: boolean }[];
  /** Why the title of the dialog makes a control unknown that is safe by its own name. */
  doubt?: "agrees" | "ambiguous";
}

/** Parts of a name that are no words. `tail`: what follows "More options for", the name of a record or more wording. */
export type AsideKind = "identifier" | "figure" | "symbol" | "tail";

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
/**
 * The safe words, each in exactly one of three groups. Outside a dialog they are alike: what is activated changes what is
 * shown, never what is stored. In a dialog they are not (`classifyControl`).
 *
 * 1. A way out leaves without doing what the screen or dialog proposes. "Back" and "Previous" both leave and step; leaving
 *    is the reading that holds in every dialog.
 */
const WAY_OUT = words(`cancel close dismiss back previous prev no later cancelar cancela cerrar cierra atras volver anterior regresar`);
const WAY_OUT_PHRASES = ["not now", "keep editing", "keep it", "go back", "never mind", "ahora no", "seguir editando"];
/** 2. Showing, reading and stepping: the words say themselves what happens, whatever the dialog is about. */
const SHOW_OR_STEP = words(`
  next skip expand collapse show hide more less open view see filter search find sort edit details preview refresh reload help
  siguiente omitir mostrar ocultar mas menos abrir ver filtrar buscar ordenar editar detalles
`);
const SHOW_PHRASES = ["learn more"];
/** 3. Agreeing: harmless where nothing is proposed, and otherwise it does what the dialog proposes, which its own words do not say. */
const AGREE = words(`ok okay continue proceed done continuar`);
const AGREE_PHRASES = ["got it", "i understand", "entendido"];

const SAFE_WORDS = new Set([...WAY_OUT, ...SHOW_OR_STEP, ...AGREE]);
const ALL_SAFE_PHRASES = [...WAY_OUT_PHRASES, ...SHOW_PHRASES, ...AGREE_PHRASES];

/** Words for reading, opening, showing and moving between records: an identifier after one names the record ("View PO-1042"). */
const SHOWS_A_RECORD = words(`
  view see show open preview search find details expand collapse next back previous prev
  ver mostrar abrir buscar detalles siguiente atras volver anterior regresar
`);
const SHOWS_A_RECORD_PHRASES = ["go back"];

/**
 * What may follow a safe word and leave the name safe: pieces of interface and editing, and the small words around
 * them. "Close window" and "View all details" stay safe; "Close deal" and "Open dispute" name something of the business,
 * and Synforma does not know what happens to it. A word with a meaning of its own in a business is not in this list:
 * "orden" is an order before it is a sort order.
 */
const INTERFACE_WORDS = words(`
  dialog window panel menu navigation tab tabs sidebar drawer popup modal toolbar section sections page pages step steps
  view views editor list results columns options actions filter filters search sort selection details preview help
  settings home editing edit edits changes information info next previous
  dialogo ventana panel menu navegacion pestana pestanas seccion secciones pagina paginas paso pasos vista vistas lista
  listado resultados columnas opciones acciones filtro filtros busqueda seleccion detalle detalles ayuda ajustes
  configuracion inicio edicion cambios informacion siguiente anterior atras
`);
/** Pieces of interface that are also work in progress: to cancel or close "actions" or a "step" can end it ("Cerrar acciones"). */
const ALSO_WORK = words(`actions acciones step steps paso pasos`);
const SMALL_WORDS = words(`
  the this my all more less to of in for from now and or thanks please
  el la los las este esta mi todo toda todos todas mas menos a al de del en por ahora y o gracias
`);

/** "Cancel" and "close" are dismissals alone; with a business object after them they end it. */
const CANCEL_OR_CLOSE = new Map([...englishForms(["cancel", "close"]), ...spanishForms(["cancelar", "cerrar"])]);
/** Last words that prove the words before them are a noun: "Transfer policy", "Report history". */
const PROOF_OF_NOUN = words(`history details status policy policies overview summary`);
/** "End date", "End time": nothing is ended. */
const END_OF_TIME = words(`date dates time day`);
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
  servicios servidor servidores orden ordenes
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
  /** What stands between it and the word before it. */
  before: string;
}

interface Aside {
  kind: "identifier" | "figure" | "symbol";
  /** How many words of the name stand in front of it. */
  at: number;
  /** The letters of an identifier. */
  letters?: string;
}

/** A name, taken apart without a remainder: its words, what is no word, and what follows "More options for". */
interface Name {
  tokens: Token[];
  aside: Aside[];
  tail?: { tokens: Token[]; aside: Aside[] };
}

/** A product's name that happens to hold a verb is not wording. */
const PRODUCT_NAMES = /\b(PayPal|SendGrid|SharePoint|ShareFile)\b/g;

/** Characters nobody sees are gone, and full-width or ligature forms are ordinary letters. */
const visible = (s: string) => s.normalize("NFKC").replace(/[\p{Cf}\p{Default_Ignorable_Code_Point}]+/gu, "");
/** "DELETEAll", "Delete2", "v1delete": the word ends where the capitals or the digits change. */
const apart = (s: string) => s.replace(/(\p{Lu})(\p{Lu}\p{Ll})/gu, "$1 $2").replace(/(\p{L})(?=\p{N})/gu, "$1 ").replace(/(\p{N})(?=\p{L})/gu, "$1 ");

/** Arrows, chevrons, crosses, signs of comparison, dots in a row and punctuation: they decorate a name and say nothing. */
const DECORATION = /[\p{P}\p{Z}\p{Cc}+<>=|~^`´×÷¬\u2190-\u21FF\u22EE-\u22F1\u25B2-\u25C5\u2715-\u2718\u27F0-\u27FF\u2900-\u297F\u2A2F\u2B05-\u2B0D]/u;
/**
 * The parts of a name, first match first: an identifier ("PO-1042", "INV-2026-17"); an amount, a percentage, a numbered
 * reference or a number with a point in it; a word or a plain number; and any other character.
 */
const PARTS = // identifier and its letters, figure, word, other
  /((?<![\p{L}\p{N}])([A-Z]{1,6})(?:-\d+)+(?![\p{L}\p{N}]))|(\p{Sc}(?:\s*\d+(?:[.,]\d+)*)?|[%‰‱٪]|#\s*\d+|(?<![\p{L}\p{N}])[Nn]\.?o\.?\s*\d+|\d+(?:[.,:·٫٬⁄]\d+)+|[.,]\d+|\d+[.,][-–—])|([\p{L}\p{N}\p{M}]+)|([^])/gu;

function takeApart(name: string): Name {
  const plain = name.replace(PRODUCT_NAMES, (p) => p.toLowerCase()).replace(/(\p{Ll})(\p{Lu})/gu, "$1 $2").replace(/['’]/g, ""); // "DeleteAll"
  const tokens: Token[] = [];
  const aside: Aside[] = [];
  let before = "";
  for (const [text, identifier, letters, figure, word, other] of plain.matchAll(PARTS)) {
    if (word && (/^\d+$/.test(word) || !/^\p{N}+$/u.test(word))) {
      // "49 99" is a price as well as two numbers.
      if (/^\d+$/.test(word) && /^\s+$/.test(before) && /^\d+$/.test(tokens[tokens.length - 1]?.text ?? "")) aside.push({ kind: "figure", at: tokens.length });
      // A hyphen inside a word does not start a clause ("e-sign"); a spaced one does ("Order - confirm").
      tokens.push({ text: word.normalize("NFD").replace(/\p{M}+/gu, "").toLowerCase(), startsClause: !tokens.length || /[^\s\-_/'"“”()]|\s[-/]\s/.test(before), before });
      before = "";
      continue;
    }
    if (identifier) aside.push({ kind: "identifier", at: tokens.length, letters: letters.toLowerCase() });
    else if (figure || word) aside.push({ kind: "figure", at: tokens.length });
    else if (!DECORATION.test(other)) aside.push({ kind: "symbol", at: tokens.length });
    before += identifier ? " " : text;
  }
  return withTail({ tokens, aside });
}

/** "Actions for ci-deploy": what follows is the name of a record, as long as it reads as one (`tailSays`). */
function withTail(name: Name): Name {
  const t = name.tokens.map((x) => x.text);
  const more = /^(more|mas)$/.test(t[0]) ? 1 : 0;
  const from = more + 2;
  const isMenu = /^(actions|options|menu|acciones|opciones)$/.test(t[more]) && /^(for|of|de|para)$/.test(t[more + 1]);
  if (!isMenu || name.tokens.slice(1, from).some((x) => x.startsClause) || (t.length === from && !name.aside.some((a) => a.at >= from))) return name;
  return {
    tokens: name.tokens.slice(0, from - 1),
    aside: name.aside.filter((a) => a.at < from),
    tail: { tokens: name.tokens.slice(from), aside: name.aside.filter((a) => a.at >= from).map((a) => ({ ...a, at: a.at - from })) },
  };
}

/** The name as it is written, and again with its words apart where that reads differently. The stricter reading counts. */
function readingsOf(name: string): Name[] {
  const seen = visible(name);
  const split = apart(seen);
  return split === seen ? [takeApart(seen)] : [takeApart(seen), takeApart(split)];
}

const STRICTNESS: NameClass[] = ["safe", "unknown", "commit", "destructive"];
const stricter = (a: NameVerdict, b: NameVerdict) => (STRICTNESS.indexOf(b.class) > STRICTNESS.indexOf(a.class) ? b : a);

const phraseIn = (tokens: Token[], phrases: string[]) => {
  const text = ` ${tokens.map((t) => t.text).join(" ")} `;
  return phrases.find((p) => text.includes(` ${p} `));
};
const phraseAtStart = (tokens: Token[], phrases: string[]) => {
  const text = `${tokens.map((t) => t.text).join(" ")} `;
  return phrases.find((p) => text.startsWith(`${p} `));
};
const lastWord = (tokens: Token[]) => tokens[tokens.length - 1]?.text ?? "";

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

/**
 * Whether a name that holds an identifier says which piece of interface is cancelled or closed: "Close menu for PO-1042",
 * "Close PO-1042 panel". In "Cancel PO-1042: details" it is the record.
 */
function endsInterface({ tokens, aside }: Name, i: number): "yes" | "maybe" | "no" {
  const rest = tokens.slice(i + 1).map((t) => t.text);
  const first = tokens.findIndex((t, n) => n > i && !SMALL_WORDS.has(t.text));
  const word = tokens[first]?.text;
  const record = aside.find((a) => a.kind === "identifier" && a.at > i)?.at ?? Infinity;
  if (!INTERFACE_WORDS.has(word) || (record <= first && (first !== record || first !== tokens.length - 1 || tokens[first].startsClause))) return "no";
  return ALSO_WORK.has(word) || rest.some((t) => JOINERS.has(t) && t !== "to" && t !== "para") ? "maybe" : "yes";
}

/** "Cancel PO-1042", "INC-2207: close", "End SUB-12": a record can be ended like a business object. */
function endsRecord({ tokens, aside }: Name, i: number): boolean {
  const t = tokens[i].text;
  const form = CANCEL_OR_CLOSE.get(t) ?? (verbPosition(tokens, i) && !END_OF_TIME.has(tokens[i + 1]?.text) ? END_OR_STOP.get(t) : undefined);
  // "Closed PO-1042" tells of a state.
  if (!form || form === "participle") return false;
  if (endsInterface({ tokens, aside }, i) !== "no") return false;
  // In "Close and view PO-1042" the record belongs to the other verb.
  return aside.some((a) => a.kind === "identifier" && !tokens.slice(i + 1, Math.max(i + 1, a.at)).some((x) => SHOWS_A_RECORD.has(x.text)));
}

function destructiveWord(name: Name, reading: Reading): string | undefined {
  const { tokens, aside } = name;
  const phrase = phraseIn(tokens, DESTRUCTIVE_PHRASES);
  if (phrase) return phrase;
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i].text;
    if (listed(DESTRUCTIVE, tokens, i, reading)) return t;
    const object = endedObject(tokens, i, reading);
    if (object) return `${t} ${object}`;
    if (endsRecord(name, i)) return t;
    if (RUN_VERBS.has(t) && verbPosition(tokens, i)) {
      const money = tokens.slice(i + 1).find((x) => MONEY_RUNS.has(x.text));
      if (money) return `${t} ${money.text}`;
    }
  }
  // "DELETE-42" has the shape of an identifier. Letters that can be nothing but a verb are read as one; "PAY-3020" is a record.
  const letters = reading === "link" ? undefined : aside.find((a) => DESTRUCTIVE.anywhere.get(a.letters ?? "") === "instruction")?.letters;
  if (letters) return letters;
  if (reading === "title" || (reading === "control" && CONFIRMING.has(tokens[0]?.text))) return titleNoun(tokens, DESTRUCTIVE_TITLE_NOUNS);
  return undefined;
}

/** "Record deletion" and "Confirmation", but not "Deletion history" or "View confirmation". */
function titleNoun(tokens: Token[], nouns: Set<string>): string | undefined {
  if (NOUN_HEADS.has(lastWord(tokens)) || READING.has(tokens[0]?.text)) return undefined;
  return tokens.find((t) => nouns.has(t.text))?.text;
}

const accounts = (t: string) => INTERFACE_WORDS.has(t) || SMALL_WORDS.has(t) || /^\d{1,2}$/.test(t);

/**
 * The only way to "safe". The name starts with a safe word or phrase, and every other part of it is accounted for: words by
 * being pieces of interface, small words or plain numbers of one or two digits; an identifier by standing after a word that
 * shows or opens the record, or after "close" and the piece of interface that is closed; the tail of a menu's name by
 * reading as a record's name. Amounts, percentages, numbered references and symbols are never accounted for: nothing says
 * what a control does with them.
 */
function safeName(name: Name): NameVerdict {
  const { tokens, tail } = name;
  const phrase = phraseAtStart(tokens, ALL_SAFE_PHRASES);
  const first = tokens[0]?.text;
  const word = phrase ?? (SAFE_WORDS.has(first) ? first : undefined);
  const from = phrase ? phrase.split(" ").length : 1;
  const rest = tokens.slice(from).map((t) => t.text);
  const ends = !phrase && CANCEL_OR_CLOSE.has(first);
  const showsRecord = phrase ? SHOWS_A_RECORD_PHRASES.includes(phrase) : SHOWS_A_RECORD.has(first) || (ends && endsInterface(name, 0) === "yes");
  const aside: NonNullable<NameVerdict["aside"]> = name.aside.map((a) => ({ kind: a.kind, accounted: a.kind === "identifier" && showsRecord && a.at >= from }));
  if (tail) aside.push({ kind: "tail", accounted: readsAsName(tail) });
  const safe = word !== undefined && rest.every(accounts) && aside.every((a) => a.accounted)
    // "Cancel all" cancels all of something; "Cancel all changes" says what.
    && !(ends && rest.length > 0 && !rest.some((t) => INTERFACE_WORDS.has(t) && !ALSO_WORK.has(t)));
  return { ...(safe ? { class: "safe" as const, word, from: "name" as const } : { class: "unknown" as const }), ...(aside.length ? { aside } : {}) };
}

// ── The tail of a menu's name ──

/** Punctuation ends a record's name. A dot inside it does not ("README.md"). */
const ENDS_A_NAME = /[:;,!?()|–—]|\.\s|\s-+\s|\s\/\s/;
const POINTING = words(`this that these those este esta estos estas ese esa esos esas`);

/** Where wording begins after "More options for". A name ends at punctuation; after "this order" none can stand at all. */
function wordingFrom({ tokens, aside }: NonNullable<Name["tail"]>): number {
  const end = tokens.findIndex((t, i) => (i > 0 || aside.some((a) => a.at === 0)) && ENDS_A_NAME.test(t.before));
  const until = end < 0 ? tokens.length : end;
  if (!POINTING.has(tokens[0]?.text)) return until;
  // "This purchase order" is one thing.
  let thing = 2;
  while (thing < until && BUSINESS_OBJECTS.has(tokens[thing].text)) thing += 1;
  return Math.min(thing, until);
}

/** The wording in the tail of a menu's name, read as wording: "More options for this order: submit and pay". */
function tailSays(tail: NonNullable<Name["tail"]>): NameVerdict | undefined {
  const n = wordingFrom(tail);
  const wording: Name = {
    tokens: tail.tokens.slice(n).map((t, i) => (i ? t : { ...t, startsClause: true })),
    aside: tail.aside.filter((a) => a.at >= n).map((a) => ({ ...a, at: a.at - n })),
  };
  if (!wording.tokens.length && !wording.aside.length) return undefined;
  return classifyTokens(wording, "control");
}

/**
 * Whether what follows "More options for" is the name of a record and nothing more. A record can be called "Approve flow",
 * so an instruction in it does not decide the class; it leaves the name open.
 */
function readsAsName(tail: NonNullable<Name["tail"]>): boolean {
  const { tokens, aside } = tail;
  if (aside.some((a) => a.kind !== "identifier" || DESTRUCTIVE.anywhere.has(a.letters ?? "") || COMMIT.anywhere.has(a.letters ?? ""))) return false;
  const until = wordingFrom(tail);
  if (!tokens.slice(until).every((t) => accounts(t.text))) return false;
  const name = tokens.slice(0, until);
  return !name.some((t, i) => {
    const verb = [DESTRUCTIVE, COMMIT].some((v) => v.anywhere.get(t.text) === "instruction") || CANCEL_OR_CLOSE.get(t.text) === "instruction";
    // Joined by a hyphen it is a piece of the name ("ci-deploy").
    if (verb && !OTHER_WORDS.has(t.text) && (i === 0 || /^\s+$/.test(t.before))) return true;
    const alsoNoun = [DESTRUCTIVE, COMMIT].some((v) => v.whereAVerbStands.get(t.text) === "instruction") || END_OR_STOP.get(t.text) === "instruction" || RUN_VERBS.get(t.text) === "instruction";
    if (!alsoNoun) return false;
    // "Order 42" is the record by its kind; "and order" or "Order seats" may be an instruction.
    const kind = BUSINESS_OBJECTS.has(t.text) && name.slice(i + 1).every((x) => /^\d+$/.test(x.text));
    return i === 0 ? !kind : JOINERS.has(name[i - 1].text) || (i > 1 && POINTING.has(name[0].text));
  }) && !phraseIn(name, DESTRUCTIVE_PHRASES);
}

// ── What a name says ──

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

function classifyTokens(name: Name, reading: Reading): NameVerdict {
  const { tokens, tail } = name;
  const destructive = destructiveWord(name, reading);
  const tailVerdict = tail && tailSays(tail);
  if (destructive) return { class: "destructive", word: destructive, from: "name" };
  if (tailVerdict?.class === "destructive") return tailVerdict;
  const commit = tokens.find((_, i) => listed(COMMIT, tokens, i, reading))?.text
    ?? (reading === "title" ? titleNoun(tokens, COMMIT_TITLE_NOUNS) : undefined)
    ?? (reading === "link" ? undefined : actsOnMany(tokens.map((t) => t.text)));
  if (commit) return { class: "commit", word: commit, from: "name" };
  if (tailVerdict?.class === "commit") return tailVerdict;
  const read = safeName(name);
  if (read.class === "safe") return read;
  // "Full refund", "Continue refund": the noun of something consequential, with no reading word in front of it.
  const noun = tokens.find((t) => DESTRUCTIVE_OR_NOUN.has(t.text));
  if (noun && !NOUN_HEADS.has(lastWord(tokens)) && !READING.has(tokens[0].text)) return { class: "commit", word: noun.text, from: "name" };
  return read;
}

const says = (name: string, reading: Reading) => readingsOf(name).map((n) => classifyTokens(n, reading)).reduce(stricter);

/**
 * What a name says: destructive beats commit, whole words anywhere in it; safe only when every part of it is accounted for
 * (`safeName`). A safe word in front of anything else is unknown.
 */
export function classifyName(name: string): NameVerdict {
  return says(name, "control");
}

// ── Dialogs ──

/** Joins a dialog's accessible name and its first heading when they differ; each part is read as a title of its own. */
export const DIALOG_NAME_SEPARATOR = " · ";

/** What a dialog proposes, by the worst of its titles. */
function classifyDialog(dialogName: string): NameVerdict {
  return { ...dialogName.split(DIALOG_NAME_SEPARATOR).map((p) => says(p, "title")).reduce(stricter), from: "dialog" };
}

/** What a title can be about when it is about looking at things. Settings, options, edits and changes are stored, and a selection is made. */
const VIEWS = words(`
  filter filters column columns sort sorting step steps help detail details view views tab tabs list page pages search results preview navigation menu
  filtro filtros columna columnas paso pasos ayuda detalle detalles vista vistas pestana pestanas lista listado pagina paginas busqueda resultados navegacion
`);
const CONTAINERS = words(`dialog window panel sidebar drawer popup modal section sections dialogo ventana seccion secciones`);
const LOOKING = words(`view see show ver mostrar`);

/**
 * Whether a dialog's title is about looking at things and nothing else ("Filters", "Step 2 of 3"), so that agreeing to it
 * changes only what is shown. After the last of the steps comes whatever the steps were for.
 */
function isViewTitle(dialogName: string): boolean {
  return dialogName.split(DIALOG_NAME_SEPARATOR).every((part) => {
    const { tokens, aside, tail } = takeApart(visible(part));
    const t = tokens.map((x) => x.text);
    const [step, of] = t.filter((x) => /^\d+$/.test(x));
    return !aside.length && !tail && !(of !== undefined && step === of) && t.some((x) => VIEWS.has(x)) && t.every((x) => VIEWS.has(x) || CONTAINERS.has(x) || LOOKING.has(x) || SMALL_WORDS.has(x) || /^\d{1,2}$/.test(x));
  });
}

const plainWords = (s: string): string[] => takeApart(visible(s)).tokens.map((t) => t.text);

const CANCEL_NOUNS = words(`cancellation cancelation closure cancelacion cierre`);
/** To cancel, close or stop, in the languages a title is most often in besides English and Spanish. Only for an ambiguous "Cancel". */
const CANCEL_ELSEWHERE = words(`
  annuler resilier annulation resiliation fermer cloturer arreter annulla annullare annullamento disdire disdetta chiudere interrompere
  annuleren opzeggen opzegging sluiten stoppen stopzetten stornieren stornierung abbrechen kundigen kundigung beenden schließen
  encerrar cancelamento encerramento fechar parar anular anula anule
`);
/** To keep or go on. "No" to one of these is the consequential answer. */
const KEEPING = new Map([
  ...englishForms(["keep", "stay", "remain", "retain", "save", "continue", "renew", "extend", "preserve", "hold"]),
  ...spanishForms(["mantener", "conservar", "guardar", "continuar", "seguir", "quedar", "renovar", "prorrogar"]),
]);
const KEEPING_TOO = words(`kept unsaved still sigue siga aun todavia garder conserver behalten behouden houden mantenere conservare tenere manter`);
const DECLINING = words(`no not never later nunca`);
const DISMISSING = englishForms(["dismiss"]);
const BACKWARDS = words(`back previous prev atras volver anterior regresar`);

/**
 * Whether what looks like the way out of a dialog may be the consequential answer: a way out that the title itself speaks
 * of doing ("Cancel" where it speaks of cancelling, closing, stopping or ending in any form; "Dismiss" where of
 * dismissing; "Back" where of going back), and "No" where it asks whether to keep something or go on.
 */
export function ambiguousAnswer(name: string, title: string): boolean {
  const said = plainWords(name), asked = plainWords(title);
  if (DECLINING.has(said[0]) || KEEPING.has(said[0]) || (said[0] === "ahora" && said[1] === "no")) return asked.some((w) => KEEPING.has(w) || KEEPING_TOO.has(w));
  if (said.some((w) => DISMISSING.has(w))) return asked.some((w) => DISMISSING.has(w));
  if (said.some((w) => BACKWARDS.has(w))) return asked.some((w) => BACKWARDS.has(w));
  // "Close window" says what it closes, unless the title speaks of the same window.
  if (!said.some((w) => CANCEL_OR_CLOSE.has(w)) || said.some((w) => INTERFACE_NOUNS.has(w) && !asked.includes(w))) return false;
  if (PROOF_OF_NOUN.has(asked[asked.length - 1])) return false;
  return asked.some((w, i) => CANCEL_OR_CLOSE.has(w) || CANCEL_NOUNS.has(w) || CANCEL_ELSEWHERE.has(w) || (END_OR_STOP.has(w) && !END_OF_TIME.has(asked[i + 1])));
}

/** Which of the three groups a name's own words put it in; undefined when they are not safe. */
function groupOf(name: string): "leaves" | "shows" | "agrees" | undefined {
  if (classifyName(name).class !== "safe") return undefined;
  const { tokens } = takeApart(visible(name));
  const starts = (set: Set<string>, phrases: string[]) => Boolean(phraseAtStart(tokens, phrases)) || set.has(tokens[0].text);
  return starts(AGREE, AGREE_PHRASES) ? "agrees" : starts(WAY_OUT, WAY_OUT_PHRASES) ? "leaves" : "shows";
}

/** Cancel, close, back, no: the way out without doing what is proposed. Give the dialog's name to rule out an ambiguous "Cancel". */
export function isDismissal(name: string, dialogName?: string): boolean {
  return groupOf(name) === "leaves" && !(dialogName && ambiguousAnswer(name, dialogName));
}

/** Words that show or step, and in the title of a dialog name something done to a record: "Skip" in "Skip training?". */
const ALSO_DONE = words(`skip hide open omitir ocultar abrir`);

/** What a dialog makes of a control in it; undefined when the control keeps its own reading. */
function inDialog(name: string, own: NameVerdict, dialogName: string, role: ElementRole | undefined): NameVerdict | undefined {
  const group = groupOf(name);
  const unknown = (doubt: NameVerdict["doubt"]): NameVerdict => ({ class: "unknown", from: "dialog", doubt });
  if (group === "leaves") return ambiguousAnswer(name, dialogName) ? unknown("ambiguous") : undefined;
  const dialog = classifyDialog(dialogName);
  // "Continue" in "Delete all records?" deletes the records. An item of a menu does what the item says.
  if (role !== "menuitem" && (dialog.class === "destructive" || (dialog.class === "commit" && own.class !== "commit"))) return dialog;
  if (group === "agrees" && !isViewTitle(dialogName)) return unknown("agrees");
  if (group === "shows" && !isViewTitle(dialogName) && ALSO_DONE.has(own.word!) && plainWords(dialogName).includes(own.word!)) return unknown("agrees");
  return undefined;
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
  const read = takeApart(visible(c.name));
  const text = read.tokens.map((t) => t.text).join(" ");
  const wordsOnly = !read.aside.length && !read.tail;
  const own = says(c.name, "control");
  if (c.role === "link" && (c.href === undefined || hasDestination(c.href))) {
    // Links navigate; a destructive instruction makes one suspect, and so does an address that does more than show a page.
    const link = says(c.name, "link");
    if (link.class === "destructive" && !(wordsOnly && WORKLIST_LINK.test(text))) return link;
    const leads = c.href === undefined ? undefined : readAddress(c.href, { link: true });
    if (leads && leads.class !== "safe") return { class: leads.class, word: leads.word, from: "url" };
    // Agreement is never navigation, also where it is drawn as a link.
    const agreed = c.dialogName && groupOf(c.name) === "agrees" ? inDialog(c.name, own, c.dialogName, c.role) : undefined;
    return agreed ?? { class: "safe", from: "role" };
  }
  if (c.role === "menuitem" && own.word === "refund" && wordsOnly && REFUND_FORM_ITEM.test(text)) return { class: "unknown" };
  if (own.class === "destructive") return own;
  const verdict = (c.dialogName && inDialog(c.name, own, c.dialogName, c.role)) || own;
  return c.submit && verdict.class === "unknown" ? { class: "commit", word: "submit", from: "submit" } : verdict;
}

const ASIDE_TEXT: Record<AsideKind, string> = { identifier: "the number of a record", figure: "an amount, a percentage or a numbered reference", symbol: "a symbol", tail: "more than the name of a record" };

/** One phrase saying why, for the Work Graph, the approval request and the audit. */
export function explainVerdict(v: NameVerdict): string {
  if (v.class === "unknown" && v.from === "dialog") return v.doubt === "agrees" ? "nothing in the dialog's name says what going ahead does" : "it may leave the dialog or do what the dialog proposes";
  if (v.class === "unknown" && v.from === "url") return "its address cannot be read, or is no web page";
  const unread = v.class === "unknown" ? v.aside?.find((a) => !a.accounted) : undefined;
  if (unread) return `its name holds ${ASIDE_TEXT[unread.kind]}, and nothing says what it does with that`;
  if (v.class !== "destructive" && v.class !== "commit") return "nothing in its name says what it does";
  const what = v.class === "destructive" ? "external or destructive" : "a commit";
  if (v.from === "submit") return `${what}: it submits a form`;
  return `${what}: "${v.word}" in ${v.from === "dialog" ? "the dialog's name" : v.from === "url" ? "its address" : "its name"}`;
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
    safe: once(SHOW_OR_STEP, AGREE, SHOW_PHRASES, AGREE_PHRASES),
    dismiss: once(WAY_OUT, WAY_OUT_PHRASES),
    languages: ["English", "Spanish"],
  };
}

// ── For a reader that is only told about a control (engine/gate.ts) ──
//
// The gate's own reading, from before the engine had it. Nothing above this line depends on what follows.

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
/** Places whose name is also an instruction in front of another noun: "Report customer", "Log activity", "Page people". */
const VERB_OR_PLACE = words(`report log list page plan lease invoice`);

const small = (w: string) => SMALL_WORDS.has(w) || /^\d{1,2}$/.test(w);

/** An amount, a percentage, a numbered reference or a record's identifier. */
const FIGURE = /\p{Sc}|%|#\s*\d|\d[.,]\d|\b[A-Z]{1,6}-\d/u;
/** A record's identifier and the record named by a menu button, as the gate looks for them. */
const RECORD_ID = /\b[A-Z]{1,6}-\d+\b/g;
const MENU_OF_RECORD = /^((?:more\s+)?(?:actions|options|menu)|(?:mas\s+)?(?:acciones|opciones))\s+(?:for|of|de|para)\s.*$/;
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

/** "Sent", "Archived", "Closing": a form that tells what is or was done, and instructs nobody. */
export const onlyTells = (w: string): boolean => {
  const form = [DESTRUCTIVE, COMMIT].flatMap((v) => [v.anywhere.get(w), v.whereAVerbStands.get(w)]).find(Boolean) ?? CANCEL_OR_CLOSE.get(w) ?? END_OR_STOP.get(w);
  return form !== undefined && form !== "instruction";
};
/** An instruction that is no other word: "delete", not "pay". */
export const isOnlyAVerb = (w: string): boolean => [DESTRUCTIVE, COMMIT].some((v) => v.anywhere.get(w) === "instruction");
/** "Archive", "Transfer", "Pay": in an address the name of a list as well as an instruction. */
export const alsoNamesAList = (w: string): boolean => DESTRUCTIVE_OR_NOUN.has(w);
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
