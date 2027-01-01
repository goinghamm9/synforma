import type { ElementRole, SemanticElement } from "../types";
// The two readers use each other at call time only: a link's address is part of what it says, and an address holds words.
import { readAddress } from "./address";
import { apart, visible } from "./text";

/**
 * Control-name vocabulary: what a control's own words say about activating it.
 *
 * One place for every word list, shared by the snapshot (the commit flag), discovery (what is never tried), the
 * trust engine (action classes) and the runner (the approval gate). Pure: no DOM, no knowledge of any application.
 * English and Spanish only; a name in another language is "unknown", and unknown fails closed where it matters.
 *
 * Reading a name adds care and never takes it away:
 *  - A listed word counts wherever it stands, and no other word in the name clears it.
 *  - Nothing is set aside unread. What is no word (a record's identifier, an amount, a symbol) is kept beside the words,
 *    and "safe" is given in one place (`safeName`), which accounts for every part of the name or does not give it.
 *  - Nothing in a dialog is safe by its name, and a word that agrees is safe nowhere.
 * Where the reader is not sure, the answer is "unknown", never "safe".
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
  /** What speaks against the control where no listed word does. */
  doubt?: Doubt;
}

/**
 * `agrees`: its words agree to something, wherever it stands. `answers`: it sits in a dialog and leaves, steps or goes on,
 * which can be the answer to what the dialog proposes. `ends`: it cancels or closes something that is no piece of interface.
 */
export type Doubt = "agrees" | "answers" | "ends";

/** Parts of a name that are no words. */
export type AsideKind = "identifier" | "figure" | "symbol";

const list = (s: string) => s.trim().split(/\s+/);
const words = (s: string) => new Set(list(s));

// ── Inflection ──

/**
 * How a word stands to the instruction: the instruction itself ("delete", "elimínalo"); a form that tells what happens or
 * happened ("deletes", "deleting", "deleted"); or a noun made from it, for the act, who does it or several of them
 * ("deletion", "sender", "orders").
 */
type Form = "instruction" | "telling" | "participle" | "noun";
type Forms = Map<string, Form>;

/** Verbs whose last consonant doubles before -ed, -ing and -er. */
const DOUBLING = words(`submit resubmit drop ban stop reset transfer cancel ship remit`);
const IRREGULAR_PAST: Record<string, string> = { send: "sent", resend: "resent", pay: "paid", buy: "bought", withdraw: "withdrew withdrawn", reset: "reset" };
/** Gerunds that name a department or a section as well: nouns, like "orders". */
const SECTION_GERUNDS = words(`purchasing ordering booking scheduling posting signing`);
/** Another word altogether that an ending happens to give. */
const NO_FORM = words(`banner banners`);
/** Both spellings of a verb in -ize. */
const spellings = (v: string) => (/ize$/.test(v) ? [v, v.replace(/ize$/, "ise")] : [v]);

/** Base, -s, -ing, -ed, -er and -able, in both spellings. Of a verb that is also a noun the -s form is the plural. */
function englishForms(verbs: string[], alsoNouns = false): Forms {
  const out: Forms = new Map();
  for (const v of verbs.flatMap(spellings)) {
    const add = (form: string, as: Form) => { if (!out.has(form) && !NO_FORM.has(form)) out.set(form, alsoNouns && SECTION_GERUNDS.has(form) ? "noun" : as); };
    const consonantY = /[^aeiou]y$/.test(v);
    const stem = v.replace(/e$/, "");
    const stems = DOUBLING.has(v) ? [v + v[v.length - 1], ...(v === "cancel" ? [v] : [])] : [stem];
    add(v, "instruction");
    add(consonantY ? v.replace(/y$/, "ies") : /(s|x|z|ch|sh)$/.test(v) ? `${v}es` : `${v}s`, alsoNouns ? "noun" : "telling");
    for (const s of stems) add(`${s}ing`, "telling");
    if (IRREGULAR_PAST[v]) for (const past of list(IRREGULAR_PAST[v])) add(past, "participle");
    else if (consonantY) add(v.replace(/y$/, "ied"), "participle");
    else for (const s of stems) add(`${s}ed`, "participle");
    for (const s of consonantY ? [v.replace(/y$/, "i")] : stems) for (const end of ["er", "ers", "able", ...(/ate$/.test(v) ? ["or", "ors"] : [])]) add(s + end, "noun");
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

/**
 * Infinitive, both imperatives, the gerund, and each of them with an enclitic pronoun ("elimínalo", "bórrelo"); the other
 * persons of the present ("eliminas", "eliminan") and the participle ("eliminado").
 */
function spanishForms(infinitives: string[]): Forms {
  const out: Forms = new Map();
  const add = (form: string, as: Form) => { if (!out.has(form)) out.set(form, as); };
  for (const inf of infinitives) {
    const stem = inf.slice(0, -2);
    const ar = inf.endsWith("ar");
    const soft = stem.replace(/c$/, "qu").replace(/g$/, "gu").replace(/z$/, "c");
    const [tu, usted, gerund] = IRREGULAR_ES[inf] ? list(IRREGULAR_ES[inf]) : ar ? [`${stem}a`, `${soft}e`, `${stem}ando`] : [`${stem}e`, `${stem}a`, `${stem}iendo`];
    for (const form of [inf, tu, usted, gerund]) {
      const as: Form = form === gerund ? "telling" : "instruction";
      add(form, as);
      for (const e of ENCLITICS) add(form + e, as);
    }
    for (const end of ["s", "n"]) add(tu + end, "telling");
    for (const end of ["o", "a", "os", "as"]) add(`${stem}${ar ? "ad" : "id"}${end}`, "participle");
  }
  return out;
}

/**
 * The two halves of a class: words that are nothing but the verb, and words that are also everyday nouns. In a control's
 * name both count wherever they stand. In a title, a link's name and an address the second half counts only where a verb
 * stands (`verbPosition`), because "/transfers" and "Purchase history" are places.
 */
interface VerbList { anywhere: Forms; alsoNouns: Forms; /** As listed, before inflection. */ base: string[] }

/** Spanish forms that are also everyday nouns or adjectives: "Firma", "Página pública", "Lista vacía", "Pedido". */
const NOUNISH_ES = words(`compra reserva firma programa publica completa vacia limpia activa invite archive reserve`);
const PLURAL_NOUNS_ES = words(`compras reservas firmas programas publicas completas vacias limpias activas pedido pedidos pedida pedidas`);

/** `acts`: nouns for what the verbs do, after the list they belong to. */
function verbList(english: string, englishAlsoNouns: string, spanish: string, acts: string, actsAlsoNouns: string): VerbList {
  const anywhere = englishForms(list(english));
  const alsoNouns = englishForms(list(englishAlsoNouns), true);
  const add = (to: Forms, form: string, as: Form) => {
    // "Suspender" is the Spanish verb before it is an English noun.
    if (as !== "noun") for (const forms of [anywhere, alsoNouns]) if (forms.get(form) === "noun") forms.delete(form);
    if (!alsoNouns.has(form) && !anywhere.has(form)) to.set(form, as);
  };
  for (const [form, as] of spanishForms(list(spanish))) add(NOUNISH_ES.has(form) || PLURAL_NOUNS_ES.has(form) ? alsoNouns : anywhere, form, PLURAL_NOUNS_ES.has(form) ? "noun" : as);
  for (const w of list(acts)) add(anywhere, w, "noun");
  for (const w of list(actsAlsoNouns)) add(alsoNouns, w, "noun");
  return { anywhere, alsoNouns, base: [...list(english), ...list(englishAlsoNouns), ...list(spanish)] };
}

// ── Word lists ──

/**
 * External or irreversible: something leaves the organization, moves money, or cannot be taken back. The second list
 * holds words that are also everyday nouns. In a control's name one of those is destructive where an instruction stands
 * ("Refund", "Archive report") and a commit everywhere else ("Issue refund", "View archive"), and so are the nouns made
 * from a word, which name who does it, a list or a thing ("Refunds", "Approvals", "Payment", "Sender").
 */
const DESTRUCTIVE_NOUNS_TOO = `pay purchase refund charge transfer archive trash`;
/** Nouns that name nothing but the destructive act itself. They count as the verb does. */
const DESTRUCTIVE_ACTS = `
  deletion deletions removal removals erasure erasures termination terminations deactivation deactivations revocation
  revocations suspension suspensions withdrawal withdrawals destruction disposal uninstallation disconnection rejection
  rejections unsubscription truncation
  eliminacion eliminaciones borrado supresion desactivacion revocacion destruccion desinstalacion desconexion rechazo
  anulacion anulaciones`;
const NAMES_ONLY_THE_ACT = words(DESTRUCTIVE_ACTS);
const DESTRUCTIVE = verbList(
  `delete remove send resend approve publish terminate wipe reset purge erase revoke reject void buy unsubscribe
   deactivate disable destroy discard uninstall disconnect suspend withdraw donate deploy drop truncate kill ban
   disburse remit broadcast`,
  DESTRUCTIVE_NOUNS_TOO,
  `eliminar borrar quitar enviar reenviar mandar pagar aprobar publicar transferir archivar restablecer revocar rechazar
   reembolsar anular comprar desactivar deshabilitar destruir descartar desinstalar desconectar suspender vaciar cobrar
   donar truncar apagar`,
  DESTRUCTIVE_ACTS,
  `payment payments payee payees archival transference approval approvals publication donation donations deployment deployments
   disbursement disbursements remittance remittances aprobacion aprobaciones donacion donaciones
   envio envios pago pagos cobro cobros reembolso reembolsos transferencia transferencias publicacion publicaciones
   cancellation cancellations cancelation cancelations closure closures cancelacion cancelaciones cierre cierres baja bajas`,
);
const DESTRUCTIVE_OR_NOUN = words(DESTRUCTIVE_NOUNS_TOO);

/** Destructive wording that takes more than one word. */
const DESTRUCTIVE_PHRASES = [
  "dar de baja", "darse de baja", "darme de baja", "dando de baja", "a la papelera", "shut down", "shut off", "shutting down", "shuts down",
  "shutdown", "empty trash", "empty the trash", "empty bin", "empty recycle bin", "throw away",
];
/** Creates or changes a record inside the application. The second list holds nouns and adjectives too ("Sort order", "Report issue"). */
const COMMIT = verbList(
  `create submit resubmit save confirm finish finalize apply assign accept generate grant authorize activate enable clear
   import merge restore share checkout`,
  `order book issue post update complete register invite schedule sign place`,
  `crear guardar confirmar completar finalizar reservar pedir emitir actualizar aplicar registrar invitar asignar
   programar firmar aceptar generar autorizar activar habilitar limpiar importar restaurar compartir terminar`,
  `creation creations submission submissions confirmation confirmations assignment assignments acceptance generation
   authorization authorizations authorisation authorisations activation activations enablement importation restoration
   restorations
   creacion confirmacion confirmaciones finalizacion emision actualizacion actualizaciones asignacion
   asignaciones aceptacion generacion autorizacion autorizaciones activacion importacion restauracion`,
  `placement issuance invitation invitations registration registrations completion completions signature signatures signatory
   registro registros reservacion invitacion invitaciones programacion`,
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
 * The safe words, each in one of three groups. Outside a dialog a control that starts with one changes what is shown, and
 * not what is stored, as long as the rest of its name says nothing else. In a dialog none of them is safe: any of them can
 * be the answer to what the dialog proposes, and no list reads its title to excuse one (`classifyControl`).
 *
 * 1. A way out leaves without doing what the screen proposes. "Back" and "Previous" both leave and step.
 */
const WAY_OUT = words(`cancel close dismiss back previous prev no later cancelar cancela cerrar cierra atras volver anterior regresar`);
const WAY_OUT_PHRASES = ["not now", "keep editing", "keep it", "go back", "never mind", "ahora no", "seguir editando"];
/** 2. Going on to the next screen. */
const STEP = words(`next skip continue proceed siguiente omitir continuar`);
/** 3. Showing and reading: the words say themselves what happens. */
const SHOW = words(`
  expand collapse show hide more less open view see filter search find sort edit details preview refresh reload help
  mostrar ocultar mas menos abrir ver filtrar buscar ordenar editar detalles
`);
const SHOW_PHRASES = ["learn more"];

const SAFE_WORDS = new Set([...WAY_OUT, ...STEP, ...SHOW]);
const ALL_SAFE_PHRASES = [...WAY_OUT_PHRASES, ...SHOW_PHRASES];

/**
 * Agreeing, wherever it stands in a name and whatever stands beside it ("OK to all"). It needs no dialog to be an answer,
 * because a page does not always mark one. This is a list, and it only ever adds care.
 */
const AGREE = words(`
  ok okay yes yep done accept accepted agree agreed acknowledge acknowledged understand understood sure
  si vale listo hecho aceptar acepto acepta aceptado entendido entiendo acuerdo conforme
`);
const AGREE_PHRASES = ["got it"];
/** "I understand", "We have read the policy": whoever clicks it says so of themselves. */
const FIRST_PERSON = words(`i we yo nosotros nosotras`);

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
/**
 * What can be closed or cancelled on a screen and is nothing else. "Close tab" can end a customer's bill, "Cancel changes"
 * throws away what was entered, and a section, a list, a selection or an option can be a record: those are left open.
 */
const CLOSABLE = words(`
  menu menus panel panels dialog window sidebar drawer popup modal toolbar navigation details preview help editing edit search
  ventana ventanas dialogo navegacion detalle detalles ayuda edicion busqueda
`);
/** The same where a record's number stands in the name as well: "Close PO-1042 panel", but not "Cancel PO-1042 help". */
const CLOSABLE_OF_A_RECORD = words(`menu panel dialog window sidebar drawer popup modal details editing ventana dialogo detalles edicion`);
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
  kind: AsideKind;
  /** How many words of the name stand in front of it. */
  at: number;
  /** The letters of an identifier. */
  letters?: string;
}

/** A name, taken apart without a remainder: its words, and what is no word. */
interface Name {
  tokens: Token[];
  aside: Aside[];
}

/** A product's name that happens to hold a verb is not wording. */
const PRODUCT_NAMES = /\b(PayPal|SendGrid|SharePoint|ShareFile)\b/g;

/** Arrows, chevrons, crosses, signs of comparison, dots in a row and punctuation: they decorate a name and say nothing. */
const DECORATION = /[\p{P}\p{Z}\p{Cc}+<>=|~^`´×÷¬\u2190-\u21FF\u22EE-\u22F1\u25B2-\u25C5\u2715-\u2718\u27F0-\u27FF\u2900-\u297F\u2A2F\u2B05-\u2B0D\u{1F800}-\u{1F8FF}]/u;
/**
 * The parts of a name, first match first: an identifier ("PO-1042", "INV-2026-17"); an amount, a percentage, a numbered
 * reference or a number with a point in it; a word or a plain number; and any other character.
 */
const PARTS = // identifier and its letters, figure, word, other
  /((?<![\p{L}\p{N}])([A-Z]{1,6})(?:-\d+)+(?![\p{L}\p{N}]))|(\p{Sc}(?:\s*\d+(?:[.,]\d+)*)?|[%‰‱٪]|#\s*\d+|(?<![\p{L}\p{N}])[Nn]\.?o\.?\s*\d+|\d+(?:[.,:·٫٬⁄]\d+)+|[.,]\d+|\d+[.,][-–—])|([\p{L}\p{N}\p{M}]+)|([^])/gu;

/** An amount that is written like an identifier: "USD-50". */
const CURRENCIES = words(`usd eur gbp jpy chf cad aud mxn brl cop ars clp pen inr cny sek nok dkk pln`);
/** What makes a number more than a count when it stands in front of it: "+20", "- 5", "~20", "= 20". A hyphen inside "step-2" does not. */
const SIGNED = /[+\-–—−~=<>≤≥±*×÷^`´]\s*$/;

function takeApart(name: string): Name {
  const plain = name.replace(PRODUCT_NAMES, (p) => p.toLowerCase()).replace(/(\p{Ll})(\p{Lu})/gu, "$1 $2").replace(/['’]/g, ""); // "DeleteAll"
  const tokens: Token[] = [];
  const aside: Aside[] = [];
  const isNumber = (t: string | undefined) => t !== undefined && /^\d+$/.test(t);
  let before = "";
  for (const [text, identifier, letters, figure, word, other] of plain.matchAll(PARTS)) {
    // A mark that could not be joined to its letter strikes it out, encloses it or hides it.
    if (word && /\p{M}/u.test(word)) aside.push({ kind: "symbol", at: tokens.length });
    if (word && /\p{L}|^\d+$/u.test(word)) {
      const last = tokens[tokens.length - 1]?.text;
      // Whatever stands between two numbers, together they are one figure: "49 99", "12, 50", "1/2".
      if (isNumber(word) && (isNumber(last) || (SIGNED.test(before) && !(before === "-" && last !== undefined)))) aside.push({ kind: "figure", at: tokens.length });
      // A hyphen inside a word does not start a clause ("e-sign"); a spaced one does ("Order - confirm").
      tokens.push({ text: word.normalize("NFD").replace(/\p{M}+/gu, "").toLowerCase(), startsClause: !tokens.length || /[^\s\-_/'"“”()]|\s[-/]\s/.test(before), before });
      before = "";
      continue;
    }
    if (identifier) aside.push(CURRENCIES.has(letters.toLowerCase()) ? { kind: "figure", at: tokens.length } : { kind: "identifier", at: tokens.length, letters: letters.toLowerCase() });
    else if (figure || (word && /\p{N}/u.test(word))) aside.push({ kind: "figure", at: tokens.length });
    else if (!word && !DECORATION.test(other)) aside.push({ kind: "symbol", at: tokens.length });
    before += identifier ? " " : text;
  }
  return { tokens, aside };
}

/** The name as it is written, and again with its words apart where that reads differently. The stricter reading counts. */
function readingsOf(name: string): Name[] {
  const seen = visible(name);
  const split = apart(seen);
  return split === seen ? [takeApart(seen)] : [takeApart(seen), takeApart(split)];
}

const STRICTNESS: NameClass[] = ["safe", "unknown", "commit", "destructive"];
/** The stricter of two verdicts; of two alike the one that says what speaks against the control. */
const stricter = (a: NameVerdict, b: NameVerdict) => {
  const more = STRICTNESS.indexOf(b.class) - STRICTNESS.indexOf(a.class);
  return more > 0 || (more === 0 && !a.doubt && b.doubt) ? b : a;
};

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

/**
 * What is being read. `control`: a button, a menu item or a field, where a listed word counts wherever it stands. The
 * others can be names of places, so a word that is also a noun counts only where a verb stands. `title`: of a dialog.
 * `place`: of a link or a tab that is only described, or the words of an address. `link`: of a link with a real destination,
 * where "Sent" and "Archived projects" are places too; there the address decides.
 */
type Reading = "control" | "title" | "place" | "link";

function listed(verbs: VerbList, tokens: Token[], i: number, reading: Reading): boolean {
  const t = tokens[i].text;
  const form = verbs.anywhere.get(t) ?? verbs.alsoNouns.get(t);
  if (!form) return false;
  if (OTHER_WORDS.has(t) && !ARTICLES.has(tokens[i + 1]?.text)) return false;
  if (reading === "control") return true;
  if (form === "noun" || (reading === "link" && form !== "instruction")) return false;
  // "Show archived", "View sent": the things that were, not something to do.
  if (form === "participle" && i > 0 && READING.has(tokens[0].text)) return false;
  return verbs.anywhere.has(t) || verbPosition(tokens, i);
}

/** In a control's name: a noun made from a destructive word that can name a list, a thing or a person ("Refunds", "Payment", "Sender"). */
const namesMore = (t: string) => (DESTRUCTIVE.anywhere.get(t) ?? DESTRUCTIVE.alsoNouns.get(t)) === "noun" && !NAMES_ONLY_THE_ACT.has(t);

/** "Cancel subscription", "Closing the account", "End trial", and in a control's name "Subscription: cancel": the verb and the object it ends. */
function endedObject(tokens: Token[], i: number, reading: Reading): string | undefined {
  const t = tokens[i].text;
  const form = CANCEL_OR_CLOSE.get(t) ?? (reading === "control" || verbPosition(tokens, i) ? END_OR_STOP.get(t) : undefined);
  if (!form || (reading === "link" && form !== "instruction")) return undefined;
  if (form === "participle" && i > 0 && READING.has(tokens[0].text)) return undefined;
  const rest = tokens.slice(i + 1).map((x) => x.text);
  if (EDITING_WORDS.has(rest[0]) || (INTERFACE_NOUNS.has(lastWord(tokens)) && !rest.some((x) => JOINERS.has(x)))) return undefined;
  const isObject = (x: string) => BUSINESS_OBJECTS.has(x);
  const object = rest.find(isObject) ?? (reading === "control" && form === "instruction" && !rest.length ? tokens.slice(0, i).map((x) => x.text).find(isObject) : undefined);
  if (object) return object;
  // A dialog that asks "Cancel request?" proposes to cancel it, whatever the request is.
  // That word is the application's own and may be a person's entry, so the verdict does not repeat it.
  return reading === "title" && rest.some((x) => !INTERFACE_WORDS.has(x) && !SMALL_WORDS.has(x)) ? "" : undefined;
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
  return !CLOSABLE_OF_A_RECORD.has(word) || rest.some((t) => JOINERS.has(t) && t !== "to" && t !== "para") ? "maybe" : "yes";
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

/**
 * Whether a word that is also a noun stands as the instruction in a control's name: first, after an opener, or after a
 * joiner or a comma. It decides only whether the name is destructive or a commit ("Refund", "Issue refund"). Nothing beside
 * the word makes the name less than a commit.
 */
function instructs(tokens: Token[], i: number): boolean {
  return tokens[i].startsClause || JOINERS.has(tokens[i - 1].text) || (FILLERS.has(tokens[i - 1].text) && instructs(tokens, i - 1));
}

function destructiveWord(name: Name, reading: Reading): string | undefined {
  const { tokens, aside } = name;
  const phrase = phraseIn(tokens, DESTRUCTIVE_PHRASES);
  if (phrase) return phrase;
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i].text;
    if (listed(DESTRUCTIVE, tokens, i, reading) && !(reading === "control" && (namesMore(t) || (DESTRUCTIVE.alsoNouns.has(t) && !instructs(tokens, i))))) return t;
    const object = endedObject(tokens, i, reading);
    if (object !== undefined) return `${t} ${object}`.trim();
    if (endsRecord(name, i)) return t;
    if (RUN_VERBS.has(t) && (reading === "control" || verbPosition(tokens, i))) {
      const money = (reading === "control" ? tokens : tokens.slice(i + 1)).find((x) => MONEY_RUNS.has(x.text));
      if (money) return `${t} ${money.text}`;
    }
  }
  // "DELETE-42" has the shape of an identifier. Letters that can be nothing but a verb are read as one; "PAY-3020" is a record.
  const letters = reading === "link" ? undefined : aside.find((a) => DESTRUCTIVE.anywhere.get(a.letters ?? "") === "instruction")?.letters;
  if (letters) return letters;
  if (reading === "title" || (reading !== "link" && CONFIRMING.has(tokens[0]?.text))) return titleNoun(tokens, DESTRUCTIVE_TITLE_NOUNS);
  return undefined;
}

/** "Record deletion" and "Confirmation", but not "Deletion history" or "View confirmation". */
function titleNoun(tokens: Token[], nouns: Set<string>): string | undefined {
  if (NOUN_HEADS.has(lastWord(tokens)) || READING.has(tokens[0]?.text)) return undefined;
  return tokens.find((t) => nouns.has(t.text))?.text;
}

const accounts = (t: string) => INTERFACE_WORDS.has(t) || SMALL_WORDS.has(t) || /^\d{1,2}$/.test(t);

/** Whether a name agrees to something, or says something of whoever clicks it. */
function agreesIn(tokens: Token[]): boolean {
  return tokens.some((t) => AGREE.has(t.text)) || Boolean(phraseIn(tokens, AGREE_PHRASES)) || (tokens.length > 1 && FIRST_PERSON.has(tokens[0].text));
}

/** "OK to all", "I have read and accept the terms": agrees from its first word on. */
function beginsToAgree(name: string): boolean {
  const { tokens } = takeApart(visible(name));
  return AGREE.has(tokens[0]?.text) || Boolean(phraseAtStart(tokens, AGREE_PHRASES)) || (FIRST_PERSON.has(tokens[0]?.text) && tokens.some((t) => AGREE.has(t.text)));
}

/**
 * The only way to "safe". The name starts with a safe word or phrase, agrees to nothing, and every other part of it is
 * accounted for: words by being pieces of interface, small words or plain numbers of one or two digits; an identifier by
 * standing after a word that shows or opens the record, or after "close" and the piece of interface that is closed. Amounts,
 * percentages, numbered references and symbols are never accounted for: nothing says what a control does with them.
 */
function safeName(name: Name): NameVerdict {
  const { tokens } = name;
  const phrase = phraseAtStart(tokens, ALL_SAFE_PHRASES);
  const first = tokens[0]?.text;
  const word = phrase ?? (SAFE_WORDS.has(first) ? first : undefined);
  const from = phrase ? phrase.split(" ").length : 1;
  const rest = tokens.slice(from).map((t) => t.text);
  const ends = !phrase && CANCEL_OR_CLOSE.has(first);
  const showsRecord = phrase ? SHOWS_A_RECORD_PHRASES.includes(phrase) : SHOWS_A_RECORD.has(first) || (ends && endsInterface(name, 0) === "yes");
  const aside = name.aside.map((a) => ({ kind: a.kind, accounted: a.kind === "identifier" && showsRecord && a.at >= from }));
  const named = rest.filter((t) => !SMALL_WORDS.has(t));
  // "Cancel all" cancels all of something, and "Close tab" may close a bill.
  const doubt = agreesIn(tokens) ? "agrees" : ends && rest.length && !(named.length && named.every((t) => CLOSABLE.has(t) || /^\d{1,2}$/.test(t)) && CLOSABLE.has(named[0])) ? "ends" : undefined;
  const safe = word !== undefined && !doubt && rest.every(accounts) && aside.every((a) => a.accounted);
  return { ...(safe ? { class: "safe" as const, word, from: "name" as const } : { class: "unknown" as const }), ...(doubt ? { doubt } : {}), ...(aside.length ? { aside } : {}) };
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
  const { tokens } = name;
  const destructive = destructiveWord(name, reading);
  if (destructive) return { class: "destructive", word: destructive, from: "name" };
  const commit = tokens.find((t, i) => listed(COMMIT, tokens, i, reading) || (reading === "control" && listed(DESTRUCTIVE, tokens, i, reading)))?.text
    ?? (reading === "title" ? titleNoun(tokens, COMMIT_TITLE_NOUNS) : undefined)
    ?? actsOnMany(tokens.map((t) => t.text));
  if (commit) return { class: "commit", word: commit, from: "name", ...(agreesIn(tokens) ? { doubt: "agrees" as const } : {}) };
  const read = safeName(name);
  if (read.class === "safe" || reading === "control") return read;
  // "Full refund", "Continue refund": the noun of something consequential, with no reading word in front of it.
  const noun = tokens.find((t) => DESTRUCTIVE_OR_NOUN.has(t.text));
  if (noun && !NOUN_HEADS.has(lastWord(tokens)) && !READING.has(tokens[0].text)) return { class: "commit", word: noun.text, from: "name" };
  return read;
}

const says = (name: string, reading: Reading) => readingsOf(name).map((n) => classifyTokens(n, reading)).reduce(stricter);

/**
 * What a control's name says: destructive beats commit, whole words with their endings anywhere in it; safe only when every
 * part of it is accounted for (`safeName`). A safe word in front of anything else is unknown.
 */
export function classifyName(name: string): NameVerdict {
  return says(name, "control");
}

/** The same for words that can name a place: those of an address, or of a link or a tab that is only described. */
export function classifyPlaceName(name: string): NameVerdict {
  return says(name, "place");
}

const plainWords = (s: string): string[] => takeApart(visible(s)).tokens.map((t) => t.text);

/** What may follow a word that steps through a form. "Back to results" leaves the form, and "Next PO-1043" goes to another record. */
const OF_THE_FORM = words(`
  step steps page pages section sections screen details information next previous
  paso pasos pagina paginas seccion secciones pantalla detalles informacion siguiente anterior
`);
const FORWARD = words(`next continue proceed siguiente continuar`);
const BACKWARD = words(`back previous prev atras volver anterior regresar`);

/** Which way a name steps through the form it stands in; undefined for every name that does anything else. */
export function stepOf(name: string): "forward" | "back" | undefined {
  const read = classifyName(name);
  if (read.class !== "safe" || read.aside) return undefined;
  const all = plainWords(name);
  const [first, ...rest] = all[0] === "go" && all[1] === "back" ? all.slice(1) : all;
  if (!rest.every((t) => OF_THE_FORM.has(t) || SMALL_WORDS.has(t) || /^\d{1,2}$/.test(t))) return undefined;
  return FORWARD.has(first) ? "forward" : BACKWARD.has(first) ? "back" : undefined;
}

/** Whether a control of the screen is a step of its form in that direction. The one reader for discovery, runs and Undo. */
export function isFormStep(m: SemanticElement, direction: "forward" | "back"): boolean {
  return m.role === "button" && !m.commit && !m.disabled && m.pressed === undefined && m.expanded === undefined && stepOf(m.name) === direction && readControl(m).class === "safe";
}

// ── Dialogs ──

/** Joins a dialog's accessible name and its first heading when they differ; each part is read as a title of its own. */
export const DIALOG_NAME_SEPARATOR = " · ";

/** What a dialog proposes, by the worst of its titles. */
function classifyDialog(dialogName: string): NameVerdict {
  return { ...dialogName.split(DIALOG_NAME_SEPARATOR).map((p) => says(p, "title")).reduce(stricter), from: "dialog" };
}

/** Leaves, steps or goes on, whatever the rest of the name says: in a dialog that can be the answer to it. */
function canAnswer(name: string): boolean {
  const { tokens } = takeApart(visible(name));
  return WAY_OUT.has(tokens[0]?.text) || STEP.has(tokens[0]?.text) || Boolean(phraseAtStart(tokens, WAY_OUT_PHRASES));
}

/**
 * What a control in a dialog does. Nothing is safe there by its name: only the title and the text say what an answer does,
 * and a person reads them. A title that is destructive or a commit gives its class to every control but a plain way out.
 */
function inDialog(name: string, own: NameVerdict, dialogName: string, role: ElementRole | undefined): NameVerdict {
  const leaves = own.class === "safe" && !STEP.has(own.word!) && canAnswer(name);
  const dialog = classifyDialog(dialogName);
  // An item of a menu does what the item says, and a link in a dialog leads somewhere.
  const does = role === "menuitem" || (role === "link" && own.doubt !== "agrees" && !canAnswer(name)) || leaves;
  if (!does && (dialog.class === "destructive" || (dialog.class === "commit" && own.class !== "commit"))) return { ...dialog, ...(own.doubt ? { doubt: own.doubt } : {}) };
  if (own.class === "commit") return own;
  const doubt = own.doubt === "agrees" ? "agrees" : canAnswer(name) ? "answers" : own.doubt;
  return { class: "unknown", from: "dialog", ...(doubt ? { doubt } : {}), ...(own.class === "unknown" && own.aside ? { aside: own.aside } : {}) };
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
  /** The text somebody sees on it, where the name leaves some of it out (`SemanticElement.shows`). Both are read. */
  shows?: string;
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

/** What activating a control would do, judged by its name, what it shows, its role, destination and dialog. */
export function classifyControl(c: ControlDescription): NameVerdict {
  // Tabs only switch panels, whatever they are called.
  if (c.role === "tab") return { class: "safe", from: "role" };
  const names = c.shows ? [c.name, c.shows] : [c.name];
  const own = names.map((n) => says(n, "control")).reduce(stricter);
  const read = takeApart(visible(c.name));
  const text = read.tokens.map((t) => t.text).join(" ");
  const wordsOnly = !read.aside.length;
  if (c.role === "link" && (c.href === undefined || hasDestination(c.href))) {
    // Links navigate; a destructive instruction makes one suspect, and so does an address that does more than show a page.
    const link = names.map((n) => says(n, "link")).reduce(stricter);
    if (link.class === "destructive" && !(wordsOnly && WORKLIST_LINK.test(text))) return link;
    const leads = c.href === undefined ? undefined : readAddress(c.href, { link: true });
    if (leads && leads.class !== "safe") return { class: leads.class, word: leads.word, from: "url" };
    if (c.dialogName) return inDialog(c.name, own.class === "destructive" || own.class === "commit" ? { class: "unknown", ...(own.doubt ? { doubt: own.doubt } : {}) } : own, c.dialogName, c.role);
    // Agreement is never navigation, also where it is drawn as a link. "How to accept payments" only holds the word.
    if (names.some(beginsToAgree)) return { class: "unknown", doubt: "agrees" };
    return { class: "safe", from: "role" };
  }
  if (c.role === "menuitem" && own.word === "refund" && wordsOnly && REFUND_FORM_ITEM.test(text)) return { class: "unknown" };
  if (own.class === "destructive") return own;
  const verdict = c.dialogName ? inDialog(c.name, own, c.dialogName, c.role) : own;
  return c.submit && verdict.class === "unknown" ? { class: "commit", word: "submit", from: "submit", ...(verdict.doubt ? { doubt: verdict.doubt } : {}) } : verdict;
}

/** The same for a control of a screen that was read, so that nobody leaves out a part of it. Its submit type is in `commitReason`. */
export const readControl = (m: SemanticElement): NameVerdict =>
  classifyControl({ name: m.name, shows: m.shows, role: m.role, dialogName: m.dialogName, href: m.role === "link" ? (m.href ?? "") : undefined });

/**
 * Whether something that was seen of a control, that it says it is expanded or what discovery saw it do, can speak for it:
 * only where the reader does not know the name and has nothing against it. A listed word, an agreement, an amount, a symbol
 * and a possible answer to a dialog are something against it.
 */
export const openToEvidence = (v: NameVerdict): boolean => v.class === "unknown" && v.from !== "url" && !v.doubt && !v.aside?.some((a) => !a.accounted && a.kind !== "identifier");

const ASIDE_TEXT: Record<AsideKind, string> = { identifier: "the number of a record", figure: "an amount, a percentage or a numbered reference", symbol: "a symbol" };
const DOUBT_TEXT: Record<Doubt, string> = {
  agrees: "it agrees to something, and that is a person's to say",
  answers: "in a dialog it can be the answer to what the dialog proposes",
  ends: "nothing says what it cancels or closes",
};

/** One phrase saying why, for the Work Graph, the approval request and the audit. */
export function explainVerdict(v: NameVerdict): string {
  if (v.class === "destructive" || v.class === "commit") {
    const what = v.class === "destructive" ? "external or destructive" : "a commit";
    if (v.from === "submit") return `${what}: it submits a form`;
    return `${what}: "${v.word}" in ${v.from === "dialog" ? "the dialog's name" : v.from === "url" ? "its address" : "its name"}`;
  }
  if (v.class === "unknown" && v.from === "dialog" && v.doubt === "agrees") return "nothing in the dialog's name says what going ahead does";
  if (v.class === "unknown" && v.doubt) return DOUBT_TEXT[v.doubt];
  if (v.class === "unknown" && v.from === "url") return "its address cannot be read, or is no web page";
  const unread = v.class === "unknown" ? v.aside?.find((a) => !a.accounted) : undefined;
  if (unread) return `its name holds ${ASIDE_TEXT[unread.kind]}, and nothing says what it does with that`;
  if (v.class === "unknown" && v.from === "dialog") return "in a dialog its name does not say what it does";
  return "nothing in its name says what it does";
}

/**
 * The word lists, for a reader outside the engine: base forms, the words that are also nouns and the phrases included.
 * They are not the whole rule: inflected forms count too, and objects ("cancel order") and dialogs matter.
 */
export function describeVocabulary(): { destructive: string[]; commit: string[]; safe: string[]; dismiss: string[]; agree: string[]; languages: string[] } {
  const once = (...parts: Iterable<string>[]) => [...new Set(parts.flatMap((p) => [...p]))];
  return {
    destructive: once(DESTRUCTIVE.base, DESTRUCTIVE_PHRASES),
    commit: once(COMMIT.base),
    safe: once(STEP, SHOW, SHOW_PHRASES),
    dismiss: once(WAY_OUT, WAY_OUT_PHRASES),
    agree: once(AGREE, AGREE_PHRASES, ["i understand", "i agree"]),
    languages: ["English", "Spanish"],
  };
}

// ── Words of an address (address.ts) ──

/** The verb and what it ends or pays when both are among these words, in any order: an address says "cancel/order" and "order/cancel". */
export function endingAmong(all: string[]): string | undefined {
  const object = all.find((w) => BUSINESS_OBJECTS.has(w));
  const money = all.find((w) => MONEY_RUNS.has(w));
  for (const w of all) {
    if (object && (CANCEL_OR_CLOSE.has(w) || END_OR_STOP.has(w))) return `${w} ${object}`;
    if (money && RUN_VERBS.has(w)) return `${w} ${money}`;
  }
  return undefined;
}

/** "Sent", "Archived", "Closing": a form that tells what is or was done, and instructs nobody. */
export const onlyTells = (w: string): boolean => {
  const form = [DESTRUCTIVE, COMMIT].flatMap((v) => [v.anywhere.get(w), v.alsoNouns.get(w)]).find(Boolean) ?? CANCEL_OR_CLOSE.get(w) ?? END_OR_STOP.get(w);
  return form === "telling" || form === "participle";
};
/** An instruction that is no other word: "delete", not "pay". */
export const isOnlyAVerb = (w: string): boolean => [DESTRUCTIVE, COMMIT].some((v) => v.anywhere.get(w) === "instruction");
/** "Archive", "Transfer", "Pay": in an address the name of a list as well as an instruction. */
export const alsoNamesAList = (w: string): boolean => DESTRUCTIVE_OR_NOUN.has(w);
/** A form of cancel or close that instructs, or, where the caller says so, of end or stop. "Closed" is a state. */
export const endsWhateverFollows = (w: string, endOrStop: boolean): boolean => CANCEL_OR_CLOSE.get(w) === "instruction" || (endOrStop && END_OR_STOP.get(w) === "instruction");
export const isProofOfNoun = (w: string): boolean => PROOF_OF_NOUN.has(w);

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
/** Places count as objects too. */
const isObject = (w: string) => JOINED_OBJECTS.has(w) || PLACES.has(w) || BUSINESS_OBJECTS.has(w);

/**
 * The verb in a word of an address that runs into its object: "cancelorder", "sendemail", "orderpay", "dosubmit".
 * `commits` are the commit words that count in an address. "Sender", "payroll", "closet" and "purchaseorder" hold none.
 */
export function joinedVerb(word: string, commits: Set<string>): string | undefined {
  const acts = (v: string) => v !== "purchase" && (DESTRUCTIVE.anywhere.get(v) === "instruction" || DESTRUCTIVE.alsoNouns.get(v) === "instruction" || CANCEL_OR_CLOSE.get(v) === "instruction" || commits.has(v));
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

// ── Names of places, for a reader that is only told about a control (engine/gate.ts) ──
//
// The engine sees that a link is a link and needs no list of what links are called.

/** Places an application's links and tabs lead to. Plurals only where the singular is also a verb ("Contact", "Record", "Report"). */
const PLACES = words(`
  dashboard inbox activity timeline history notes comments files documents attachments customers customer contacts leads
  products reports people team teams users members profile calendar messages notifications tasks items records
  general billing about contents catalog data analytics insights
  clientes cliente contactos productos informes usuarios equipo calendario mensajes notificaciones tareas documentos notas
  actividad perfil resumen historial ordenes
`);
/** Places whose name is also an instruction in front of another noun: "Report customer", "Log activity", "Page people". */
const VERB_OR_PLACE = words(`report log list page plan lease invoice`);

const LOOKING = words(`view see show ver mostrar`);

const small = (w: string) => SMALL_WORDS.has(w) || /^\d{1,2}$/.test(w);
/** Whether a word names a place or a thing of the business, so that finding it in an address says nothing about an action. */
export const isPlaceWord = (w: string): boolean => small(w) || PLACES.has(w) || BUSINESS_OBJECTS.has(w) || INTERFACE_WORDS.has(w) || NOUN_HEADS.has(w);

/** Whether a name is only words for places in an application: "Orders", "Payment history", "View all invoices". */
export function namesAPlace(name: string): boolean {
  const { tokens, aside } = takeApart(visible(name));
  if (aside.length) return false;
  const all = tokens.map((t) => t.text);
  const shows = LOOKING.has(all[0]);
  const rest = shows ? all.slice(1) : all;
  if (!shows && VERB_OR_PLACE.has(rest[0])) {
    // "Report history" is a list. "Report" alone, on somebody's message, reports it.
    const last = rest[rest.length - 1];
    if (rest.length === 1 && last === "report") return false;
    if (rest.slice(1).some((w) => !small(w)) && !PROOF_OF_NOUN.has(last) && !/^(settings|list|log)$/.test(last)) return false;
  }
  return rest.some((w) => !small(w)) && rest.every(isPlaceWord);
}
