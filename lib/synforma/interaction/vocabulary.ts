import type { ElementRole } from "../types";

/**
 * Control-name vocabulary: what a control's own words say about activating it.
 *
 * One place for every word list, shared by the snapshot (the commit flag), discovery (what is never tried), the
 * trust engine (action classes) and the runner (the approval gate). Pure: no DOM, no knowledge of any application.
 * English and Spanish only; a name in another language is "unknown", and unknown fails closed where it matters.
 *
 * Every word below is lowercase without diacritics, because names are normalized that way before matching.
 */

export type NameClass = "destructive" | "commit" | "safe" | "unknown";

export interface NameVerdict {
  class: NameClass;
  /** The word or phrase that decided the class, normalized; absent when nothing did. */
  word?: string;
  /** What was read: the control's name, the dialog it sits in, its submit type, or its role alone. */
  from?: "name" | "dialog" | "submit" | "role";
}

const words = (list: string) => new Set(list.trim().split(/\s+/));

/** External or irreversible: something leaves the organization, moves money, or cannot be taken back. Verbs that are never plain nouns. */
const DESTRUCTIVE = words(`
  delete remove send resend approve publish terminate wipe reset purge erase revoke reject void buy unsubscribe
  deactivate disable destroy discard uninstall disconnect suspend withdraw donate deploy
  eliminar elimina borrar borra quitar quita enviar envia reenviar pagar paga aprobar publicar transferir archivar
  restablecer revocar rechazar reembolsar anular anula comprar desactivar deshabilitar destruir descartar desinstalar
  desconectar suspender vaciar cobrar donar
`);

/**
 * Same consequence, but the word is also an everyday noun ("Create purchase requisition", "View archive"). It is
 * destructive where a verb stands (see `verbPosition`); elsewhere on a button or menu item it still counts as a commit.
 */
const DESTRUCTIVE_OR_NOUN = words(`pay purchase refund charge transfer archive`);

/** Destructive wording that takes more than one word. */
const DESTRUCTIVE_PHRASES = ["dar de baja", "darse de baja"];

/** Creates or changes a record inside the application. Verbs that are never plain nouns. */
const COMMIT = words(`
  create submit resubmit save confirm finish apply assign accept generate grant authorize activate enable clear
  import merge restore share checkout
  crear guardar confirmar completar finalizar reservar pedir emitir actualizar aplicar registrar registrarse invitar
  asignar programar firmar aceptar generar autorizar activar habilitar limpiar importar restaurar compartir
`);

/** Same consequence, but also a noun or an adjective ("Sort order", "Report issue"): counts only where a verb stands. */
const COMMIT_OR_NOUN = words(`order book issue post update complete register invite schedule sign place`);

/** Pure navigation or disclosure: activating it changes what is shown, never what is stored. A name must START with one. */
const SAFE = words(`
  next continue proceed skip expand collapse show hide more less open view see filter search find sort edit
  details preview refresh reload help done
  siguiente continuar omitir mostrar ocultar mas menos abrir ver filtrar buscar ordenar editar detalles
`);
const SAFE_PHRASES = ["got it", "i understand", "learn more", "entendido"];

/** Dismissal: leaves without doing what the screen or dialog proposes. Safe unless it names a business object (below). */
const DISMISS = words(`cancel close dismiss back previous prev no later cancelar cerrar atras volver anterior regresar`);
const DISMISS_PHRASES = ["not now", "keep editing", "ahora no", "seguir editando"];
/** Acknowledging: harmless alone, but it means "go ahead" inside a dialog that proposes something. */
const ACKNOWLEDGE = words(`ok okay`);

/** With one of these after it, "cancel" or "close" ends a business relationship or record instead of a screen. */
const CANCEL_VERBS = words(`cancel close cancelar cerrar`);
const BUSINESS_OBJECTS = words(`
  account accounts subscription subscriptions order orders plan plans membership memberships project projects
  contract contracts booking bookings reservation reservations appointment appointments payment payments invoice invoices
  policy policies workspace workspaces organization organizations
  cuenta cuentas suscripcion suscripciones pedido pedidos plan planes membresia membresias proyecto proyectos
  contrato contratos reserva reservas cita citas pago pagos factura facturas poliza polizas organizacion
`);
/** A piece of interface that carries a business object's name ("Close account menu") is still only a piece of interface. */
const INTERFACE_NOUNS = words(`menu panel dialog window tab sidebar drawer popup modal ventana pestana dialogo`);
/** "Cancel editing project" cancels the editing. */
const EDITING_WORDS = words(`editing edit search selection edicion busqueda seleccion`);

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

interface Token {
  text: string;
  /** The first word of the name, or the first after punctuation such as a comma or a dash. */
  startsClause: boolean;
}

/** A record's identifier is not wording: "PAY-3020" does not pay. */
const RECORD_ID = /\b[A-Z]{1,6}-\d+\b/g;
/** "Actions for ci-deploy": what follows is the name of a record, not of an action. */
const MENU_OF_RECORD = /^((?:more\s+)?(?:actions|options|menu)|(?:mas\s+)?(?:acciones|opciones))\s+(?:for|of|de|para)\s.*$/;

function tokensOf(name: string): Token[] {
  const plain = name.replace(RECORD_ID, " ").normalize("NFD").replace(/\p{M}+/gu, "").toLowerCase().replace(/['’]/g, "").trim().replace(MENU_OF_RECORD, "$1");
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

/** Whether a word that could be a noun stands where an instruction does: first, after a filler, after a joiner or a comma. */
function verbPosition(tokens: Token[], i: number): boolean {
  if (NOUN_HEADS.has(tokens[tokens.length - 1].text) && i < tokens.length - 1) return false;
  if (tokens[i].startsClause) return true;
  const before = tokens[i - 1].text;
  if (FILLERS.has(before)) return verbPosition(tokens, i - 1);
  if (!JOINERS.has(before)) return false;
  return !(i >= 2 && RETURNING.has(tokens[i - 2].text));
}

function destructiveWord(tokens: Token[]): string | undefined {
  const phrase = phraseIn(tokens, DESTRUCTIVE_PHRASES);
  if (phrase) return phrase;
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i].text;
    if (DESTRUCTIVE.has(t)) return t;
    if (DESTRUCTIVE_OR_NOUN.has(t) && verbPosition(tokens, i)) return t;
    if (CANCEL_VERBS.has(t) && !INTERFACE_NOUNS.has(tokens[tokens.length - 1].text) && !EDITING_WORDS.has(tokens[i + 1]?.text)) {
      const object = tokens.slice(i + 1).find((x) => BUSINESS_OBJECTS.has(x.text));
      if (object) return `${t} ${object.text}`;
    }
  }
  return undefined;
}

function safeWord(tokens: Token[]): string | undefined {
  const phrase = phraseAtStart(tokens, [...SAFE_PHRASES, ...DISMISS_PHRASES]);
  if (phrase) return phrase;
  const first = tokens[0].text;
  return SAFE.has(first) || DISMISS.has(first) || ACKNOWLEDGE.has(first) ? first : undefined;
}

/** What a name says, whole words anywhere in it: destructive beats commit beats safe. */
export function classifyName(name: string): NameVerdict {
  const tokens = tokensOf(name);
  if (!tokens.length) return { class: "unknown" };
  const destructive = destructiveWord(tokens);
  if (destructive) return { class: "destructive", word: destructive, from: "name" };
  const commit = tokens.find((t, i) => COMMIT.has(t.text) || (COMMIT_OR_NOUN.has(t.text) && verbPosition(tokens, i)));
  if (commit) return { class: "commit", word: commit.text, from: "name" };
  const safe = safeWord(tokens);
  if (safe) return { class: "safe", word: safe, from: "name" };
  // "Full refund", "New charge": the noun of something consequential, with no safe word in front of it.
  const noun = tokens.find((t) => DESTRUCTIVE_OR_NOUN.has(t.text));
  if (noun && !NOUN_HEADS.has(tokens[tokens.length - 1].text)) return { class: "commit", word: noun.text, from: "name" };
  return { class: "unknown" };
}

/** Cancel, close, back, no: the way out of a dialog without doing what it proposes. */
export function isDismissal(name: string): boolean {
  if (classifyName(name).class !== "safe") return false;
  const tokens = tokensOf(name);
  return DISMISS.has(tokens[0].text) || Boolean(phraseAtStart(tokens, DISMISS_PHRASES));
}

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
  /** Accessible name or heading of the dialog the control sits in, if any. */
  dialogName?: string;
  /** The control submits a form (type="submit"). */
  submit?: boolean;
}

/** A link named "Approve requisitions" or "Pay invoices" opens the list of them; the verb is the list's purpose. */
const WORKLIST_LINK = /^(approve|pay|aprobar|pagar) (?!.*\b(all|every|selected|todo|todos|todas)\b).*s$/;

/** What activating a control would do, judged by its name, role and dialog. */
export function classifyControl(c: ControlDescription): NameVerdict {
  // Tabs only switch panels, whatever they are called.
  if (c.role === "tab") return { class: "safe", from: "role" };
  const own = classifyName(c.name);
  const text = tokensOf(c.name).map((t) => t.text).join(" ");
  // Links navigate; only a destructive wording makes one suspect.
  if (c.role === "link") return own.class === "destructive" && !WORKLIST_LINK.test(text) ? own : { class: "safe", from: "role" };
  if (c.role === "menuitem" && own.word === "refund" && REFUND_FORM_ITEM.test(text)) return { class: "unknown" };
  if (own.class === "destructive") return own;
  if (c.dialogName && c.role !== "menuitem" && !isDismissal(c.name)) {
    // "Continue" in "Delete all records?" deletes the records.
    const dialog = classifyName(c.dialogName);
    if (dialog.class === "destructive" || (dialog.class === "commit" && own.class !== "commit")) return { ...dialog, from: "dialog" };
  }
  if (c.submit && own.class === "unknown") return { class: "commit", word: "submit", from: "submit" };
  return own;
}

/** One phrase saying why, for the Work Graph, the approval request and the audit. */
export function explainVerdict(v: NameVerdict): string {
  if (v.class !== "destructive" && v.class !== "commit") return "nothing in its name says what it does";
  const what = v.class === "destructive" ? "external or destructive" : "a commit";
  if (v.from === "submit") return `${what}: it submits a form`;
  return `${what}: "${v.word}" in ${v.from === "dialog" ? "the dialog's name" : "its name"}`;
}
