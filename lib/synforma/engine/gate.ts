import type { ActionActor, ActionClass, ActionKind, AutonomyContract, AutonomyPolicy, ElementRole, TrustDecision } from "../types";
import {
  actsOnMany, ambiguousAnswer, classifyControl, classifyName, endedRecord, endingAmong, endsWhateverFollows, explainVerdict, hasDestination, isDismissal,
  isInterfaceTitle, isPlaceWord, isProofOfNoun, joinedVerb, namesAPlace, saysMore, wordsAfterMenu, type NameVerdict,
} from "../interaction/vocabulary";
import { CLASS_PROFILE, classifyAction, decideTrust, policyFor } from "./trust";

/**
 * The action gate: the engine's own rules for an action somebody else is about to perform.
 *
 * The caller describes a control; the gate cannot see the page. So there is no field for evidence, and every rule here
 * can only make the engine's class stricter. The flags and the dialog only tighten an answer; a role or an address says
 * what the control is, and can make an unknown one known. What the caller leaves out counts as not known, and not known
 * asks a person. Pure: no DOM, store, network or environment.
 */

export type ProposedKind = ActionKind | "script";

export interface ProposedAction {
  kind: ProposedKind;
  name?: string;
  role?: ElementRole;
  dialogName?: string;
  submitsForm?: boolean;
  inputType?: string;
  key?: string;
  url?: string;
  currentUrl?: string;
  commits?: boolean;
  judgment?: boolean;
  conflicting?: boolean;
}

export type GateVerdict = "proceed" | "ask_person" | "person_only" | "stop";

export interface GateResult {
  actionClass: ActionClass;
  permission: AutonomyPolicy;
  verdict: GateVerdict;
  /** What decided the verdict, and the word when one did. */
  decidedBy: { from: "name" | "dialog" | "submit" | "role" | "kind" | "url" | "input_type" | "caller"; word?: string };
  reason: string;
  next: string;
}

export const GATE_RULES_VERSION = "gate-1";

/** A class, what decided it, and why in words. */
interface Judged {
  cls: ActionClass;
  by: GateResult["decidedBy"];
  why: string;
}

const A = "A_read", B = "B_reversible_write", C = "C_consequential_write", D = "D_external_or_destructive";
const STRICTNESS: ActionClass[] = [A, B, C, D];

/** The stricter of two judgments; the first when they are equal. There is deliberately no way to get the looser one. */
const stricter = (a: Judged, b: Judged): Judged => (STRICTNESS.indexOf(b.cls) > STRICTNESS.indexOf(a.cls) ? b : a);

/** Roles whose activation is a click even when the caller says that it types there. */
const ACTIVATED_ROLES = new Set<ElementRole>(["button", "link", "tab", "menuitem", "switch"]);
/** Roles that take text or a value of their own: what they are called says what is entered, not what happens. */
const TEXT_ROLES = new Set<ElementRole>(["textbox", "textarea", "combobox"]);
/** Roles that hold a value. Selecting, ticking or opening anything else is a click on it: "select the Delete menu item". */
const holdsValue = (role: ElementRole, kind: ProposedKind) => TEXT_ROLES.has(role) || role === "checkbox" || role === "radio" || (role === "option" && kind === "select");

// ── Words ──

/** Characters nobody sees, and full-width or ligature forms of ordinary letters. */
const visible = (s: string) => s.normalize("NFKC").replace(/[\p{Cf}\p{Default_Ignorable_Code_Point}]+/gu, "");
/** "DELETEAll", "Delete2", "v1delete": the word ends where the capitals or the digits change. */
const apart = (s: string) => s.replace(/(\p{Lu})(\p{Lu}\p{Ll})/gu, "$1 $2").replace(/(\p{L})(?=\p{N})/gu, "$1 ").replace(/(\p{N})(?=\p{L})/gu, "$1 ");
const plain = (s: string | undefined) => (s === undefined ? undefined : apart(visible(s)));

/**
 * The word that decided, without a word of the caller's own: in "Cancel ana.martinez?" the verb alone. An object
 * from the vocabulary stays ("cancel order").
 */
const ownWord = (word: string | undefined) => (word?.includes(" ") && classifyName(word).class !== "destructive" ? word.split(" ")[0] : word);

function judgeWords(v: NameVerdict): Judged | undefined {
  if (v.class !== "destructive" && v.class !== "commit") return undefined;
  const word = ownWord(v.word);
  return { cls: v.class === "destructive" ? D : C, by: { from: v.from ?? "name", word }, why: explainVerdict({ ...v, word }) };
}

/** The words read as a button's: the engine trusts a tab, a link or a menu item because it sees one, and this is only described. */
const readAsButton = (a: ProposedAction) => classifyControl({ name: a.name ?? "", role: "button", dialogName: a.dialogName, submit: a.submitsForm === true });

const worst = (all: (Judged | undefined)[]): Judged | undefined => all.reduce((w, j) => (w && j ? stricter(w, j) : w ?? j), undefined);
const atMostC = (j: Judged | undefined): Judged | undefined => j && { ...j, cls: C };

/** What a text ends without the vocabulary seeing it: "Cancel PO-1042", where the identifier is not read as a word. */
function endsRecord(text: string, from: "name" | "dialog"): Judged | undefined {
  const word = endedRecord(text);
  return word ? { cls: D, by: { from, word }, why: `external or destructive: "${word}" ends the record that ${from === "dialog" ? "the dialog's name" : "its name"} gives` } : undefined;
}

/**
 * Words the vocabulary passes over because they usually belong to a record: what follows the punctuation in "More options
 * for this order: submit and pay", what follows "for" there, and the letters of an identifier when they can only be a verb
 * ("DELETE-42", not "PAY-3020"). Also a verb it takes for part of a noun ("Transfer orders").
 */
function passedOver(name: string): Judged | undefined {
  const [, ...clauses] = name.split(/[:;,.!?()|\u2013\u2014]+|\s-+\s/);
  const letters = [...name.matchAll(/\b([A-Z]{1,6})-\d+\b/g)].map((m) => `record ${m[1]}`).filter((t) => classifyName(t).class === "destructive");
  const many = actsOnMany(piecesOf(name).flat());
  return worst([
    endsRecord(name, "name"),
    ...[...clauses, ...letters].map((t) => judgeWords(classifyName(t))),
    ...wordsAfterMenu(name).map(({ text, certain }) => (certain ? judgeWords(classifyName(text)) : atMostC(judgeWords(classifyName(text))))),
    many ? { cls: C, by: { from: "name", word: many }, why: `a commit: "${many}" in its name` } : undefined,
  ]);
}

/**
 * Whether an address says where an unknown link leads. Only one that opens another page of the same site, and not one
 * that repeats the link's own unknown word: "Block user" at /users/7/block and "Unpublish" at /unpublish name an action.
 */
function leadsElsewhere(a: ProposedAction): boolean {
  if ((a.role !== "link" && a.role !== "tab") || !a.url?.trim()) return false;
  const current = parse(a.currentUrl);
  const url = current && parse(a.url, current.href);
  if (!url || url.origin !== current.origin || (url.pathname === current.pathname && url.search === current.search)) return false;
  const parts = `${url.pathname}${url.search}`.split(/[/;=&?]+/).map((p) => unescapeAll(p) ?? "").filter((p) => !/^v\d+$/i.test(p));
  const said = parts.filter((p) => !/\d/.test(p)).flatMap((p) => piecesOf(p).flat()).map(sound);
  const words = wordsOf(a.name ?? "");
  // The address of an article repeats its title, which is longer than the name of an action.
  if (words.length > 3 && !parts.some((p) => /\d/.test(p))) return true;
  const named = words.filter((w) => !isPlaceWord(w)).map(sound);
  return !named.some((n) => said.some((w) => w === n || (Math.min(w.length, n.length) >= 4 && (w.startsWith(n) || n.startsWith(w)))));
}
/** "löschen" is written "loeschen" in an address. */
const sound = (w: string) => w.replace(/([aou])e/g, "$1").replace(/ß/g, "ss");

// ── Kinds ──

/** What activating a control does. `opens`: the caller expands it, so a name that is only a place says enough. */
function judgeClick(a: ProposedAction, opens = false): Judged {
  const name = a.name ?? "";
  // The vocabulary takes a click on an option for a draft. In a menu of actions it is one of them, so its name has to be known.
  const role = a.role === "option" ? "button" : a.role;
  const control = { name, role, dialogName: a.dialogName, href: role === "link" ? a.url : undefined };
  const cls = classifyAction({ kind: "click", label: name, targetName: name, targetRole: control.role, targetDialog: control.dialogName, targetHref: control.href });
  // The engine's class does not know about type="submit"; the vocabulary makes it count when the name says nothing.
  const read = classifyControl({ ...control, submit: a.submitsForm === true });
  const known = classifyName(name).class === "safe" && !saysMore(name);
  let judged = judgeWords(read);
  if (!judged && opens && cls === C && read.from !== "dialog" && namesAPlace(name)) judged = { cls: A, by: { from: "kind" }, why: "opening a section is reversible" };
  if (!judged) {
    const draft = cls === B && read.from !== "dialog";
    const by: GateResult["decidedBy"] = { from: draft ? "role" : read.from ?? "name", word: read.word };
    const why = draft ? "a control that holds a value takes a draft input, as long as it is in a form that is not sent yet" : cls !== A ? explainVerdict(read) : read.from === "role" ? "a control of this role moves to another view" : `navigation or disclosure: "${read.word}" in its name`;
    // "Cancel" in "Cancel subscription?" may do what the dialog proposes, whatever role it is said to have.
    judged = { cls: cls === B && !draft ? C : cls, by, why };
  }
  if (judged.cls === A) {
    const words = judgeWords(readAsButton(a)) ?? judgeWords(classifyName(name));
    if (words) judged = stricter(judged, { ...words, cls: C, why: `${words.why}, although a ${a.role ?? "control"} normally only navigates` });
    // An address is judged with every address; without one the name has to say where it leads.
    else if (!known && !((opens || role === "link" || role === "tab") && namesAPlace(name)) && !leadsElsewhere(a)) judged = { cls: C, by: { from: "name" }, why: saysMore(name) ? "its name holds more than words about the interface, such as an amount, an identifier or a symbol" : "nothing in its name says where it leads" };
  }
  const words = passedOver(name);
  if (words) judged = judged.by.word ? stricter(judged, words) : stricter(words, judged);
  if (a.role === "switch") judged = stricter(judged, { cls: C, by: { from: "role" }, why: "a switch usually takes effect at once, and nothing says that this one waits for a form to be sent" });
  if (a.dialogName?.trim()) {
    const leaves = isDismissal(name, a.dialogName) && !saysMore(name);
    if (leaves && ambiguousAnswer(name, a.dialogName)) judged = stricter(judged, { cls: C, by: { from: "dialog" }, why: "it may leave the dialog or do what the dialog proposes" });
    // "OK" in "Are you sure?" agrees to something. Only a way out, or a dialog about the interface itself, is known.
    if (!leaves && judged.cls === A && !isInterfaceTitle(a.dialogName)) judged = { cls: C, by: { from: "dialog" }, why: "nothing in the dialog's name says what going ahead does" };
    const ends = isDismissal(name) ? undefined : endsRecord(a.dialogName, "dialog");
    if (ends) judged = stricter(judged, ends);
  }
  if (!name.trim()) {
    const nameless: Judged = { cls: C, by: { from: "name" }, why: "the control has no name, so nothing says what it does" };
    // On a tie a word that decided (the dialog's, or a submit) says more than the missing name.
    judged = judged.by.word ? stricter(judged, nameless) : stricter(nameless, judged);
  }
  return judged;
}

function judgeKind(a: ProposedAction): Judged {
  const byKind = (cls: ActionClass, why: string): Judged => ({ cls, by: { from: "kind" }, why });
  const base = (value?: string) => classifyAction({ kind: a.kind as ActionKind, label: a.name ?? "", value });
  const activated = a.role !== undefined && ACTIVATED_ROLES.has(a.role);
  switch (a.kind) {
    case "script":
      return byKind(D, "code run in the page bypasses every rule about controls");
    case "navigate":
      return stricter(judgeAddress(a), byKind(base(), "opening a page reads it"));
    case "press": {
      if (a.key === "Escape") return byKind(base(a.key), "Escape closes what is open");
      const key = byKind(C, a.key ? "a key does whatever the focused control does" : "no key was named, so nothing says what it does");
      // Enter on "Delete account" deletes the account.
      return a.name || a.dialogName ? stricter(key, judgeClick(a)) : key;
    }
    case "wait":
      return byKind(base(), "waiting changes nothing");
    case "type":
    case "select":
    case "check":
    case "expand": {
      const input = byKind(base(), a.kind === "expand" ? "opening a section is reversible" : a.kind === "check" ? "a draft input, as long as it is in a form that is not sent yet" : "a draft input, reversible until something is submitted");
      if ((a.kind === "type" || a.kind === "select") && a.role && TEXT_ROLES.has(a.role)) return input;
      // The words first, as a button's: whether it submits is judged for every kind alike.
      const words = worst([judgeWords(readAsButton({ ...a, submitsForm: undefined })), passedOver(a.name ?? "")]);
      const judged = words ? stricter(input, words) : input;
      // Choosing, ticking or opening what holds no value, or what nobody described, is a click on it. Typing activates nothing.
      const clicks = words || activated || (a.kind !== "type" && !(a.role && holdsValue(a.role, a.kind)));
      return clicks ? stricter(judged, judgeClick(a, a.kind === "expand")) : judged;
    }
    default:
      return judgeClick(a);
  }
}

// ── Addresses ──

const noSpace = (url: string) => url.replace(/[\u0000-\u0020]+/g, "");
const isScript = (url: string) => /^javascript:/i.test(noSpace(url));
/** The usual way to write a link that leads nowhere. */
const INERT_SCRIPT = /^javascript:(void\(?0\)?)?;?$/i;

const parse = (url: string | undefined, base?: string) => {
  try {
    return new URL(url ?? "", base);
  } catch {
    return undefined;
  }
};

/** Percent escapes undone; where they are not valid UTF-8, the plain letters among them still are. */
function unescapeOnce(s: string): string {
  try {
    return decodeURIComponent(s);
  } catch {
    return s.replace(/%([0-7][0-9a-f])/gi, (_, hex: string) => String.fromCharCode(parseInt(hex, 16)));
  }
}

/** Escaped as often as it was escaped; undefined when there is no end to it. */
function unescapeAll(s: string): string | undefined {
  for (let i = 0; i < 6; i++) {
    const next = unescapeOnce(s);
    if (next === s) return s;
    s = next;
  }
  return undefined;
}

/** An address has no spaces, so verbs run into the next word: "/deleteuser", "/bulkdelete". Only verbs that are nothing else. */
const JOINED = /delete|remove|destroy|purge|erase|unsubscribe|deactivate|revoke|uninstall|eliminar|borrar/;
/** Abbreviations that stand alone; "del" inside a Spanish phrase is an article. */
const SHORT = new Set(["del", "rm"]);
const set = (words: string) => new Set(words.trim().split(/\s+/));
/** Opening one of these can already do it. "create", "register", "order" or "checkout" usually open a form. */
const ADDRESS_COMMITS = set(`
  confirm accept submit resubmit save activate enable restore merge assign logout logoff signout
  clear apply grant finish complete generate authorize
  confirmar aceptar guardar activar restaurar limpiar aplicar autorizar finalizar completar terminar generar asignar habilitar
`);
const LEAVING = /^(log|sign) (out|off)$/;
/** Query keys that commit by being there, whatever their value: "?commit=1", "?confirmed=true". */
const COMMITTING_KEYS = set(`commit commits confirmed confirmado`);
/** Query keys whose value is an instruction rather than something to look for. */
const INSTRUCTING_KEYS = set(`action act do op operation cmd command method task event step btn button verb func function fn perform accion operacion`);
/** "?end=2026-01-31" is a date; "?end=1" ends something. */
const SWITCHED_ON = /^(|1|true|yes|on|si)$/i;

/** The words of an address, one path segment, query key or query value at a time. */
function piecesOf(text: string): string[][] {
  return text.split(/[/;=&?#:,|\\]+/).map((p) => apart(visible(p)).replace(/(\p{Ll})(\p{Lu})/gu, "$1 $2").normalize("NFD").replace(/\p{M}+/gu, "").toLowerCase().match(/\p{L}+/gu) ?? []).filter((p) => p.length);
}

function destructivePiece(piece: string[]): string | undefined {
  if (piece.length === 1 && SHORT.has(piece[0])) return piece[0];
  const last = piece[piece.length - 1];
  for (let i = 0; i < piece.length; i++) {
    // Read from each word on, because "/order-pay" has its verb last. The end counts too: "/pay-report" is a report.
    const from = [...piece.slice(i, i + 4), ...(i + 4 < piece.length ? [last] : [])].join(" ");
    const verdict = classifyName(from);
    if (verdict.class === "destructive") return ownWord(verdict.word);
    const joined = JOINED.exec(piece[i])?.[0] ?? joinedVerb(piece[i], ADDRESS_COMMITS) ?? actsOnMany(piece.slice(i));
    if (joined) return joined;
  }
  return undefined;
}

/** "/requests/7/cancel", "/stop/9", "/bulk-close": nothing is dismissed by opening an address, so it ends something. */
function endingPiece(piece: string[], isKey = false): string | undefined {
  if (piece.length > 1 && isProofOfNoun(piece[piece.length - 1])) return undefined;
  const alone = !isKey && !(piece[0] === "end" && /^(date|dates|time|day|user|users)$/.test(piece[1] ?? ""));
  return piece.find((w, i) => endsWhateverFollows(w, i === 0 && alone));
}

const committingWord = (piece: string[]) => piece.flatMap((w, i) => [w, `${w} ${piece[i + 1] ?? ""}`]).find((w) => ADDRESS_COMMITS.has(w) || LEAVING.test(w));
/** What an application does to one record without a word from the vocabulary: "/users/7/block", "?action=restart". */
const DONE_TO_RECORD = set(`
  unpublish block unblock lock unlock mute restart reboot start pause resume run execute process trigger launch release ship
  upgrade downgrade renew subscribe follow unfollow deny decline escalate reopen retry sync mark unlink unassign leave kick clone duplicate convert
  bloquear desbloquear pausar reiniciar iniciar ejecutar procesar renovar rechazar marcar
`);
/** Any commit word of the vocabulary, for a place in an address where only an instruction can stand. */
const instructionIn = (piece: string[]) => {
  const noun = piece.length > 1 && isProofOfNoun(piece[piece.length - 1]); // "/orders/42/order-history"
  const all = [classifyName(piece.join(" ")), ...(noun ? [] : piece.map((w) => classifyName(w)))];
  return all.find((v) => v.class === "commit")?.word ?? endingPiece(piece) ?? (DONE_TO_RECORD.has(piece[0]) ? piece[0] : undefined) ?? (piece.length === 1 && /^(put|patch)$/.test(piece[0]) ? piece[0] : undefined);
};

interface Address {
  path: string[][];
  /** The last path segment, when a segment before it names a record ("/orders/42/complete"). */
  onRecord: string[][];
  query: { key: string[][]; value: string[][]; switchedOn: boolean }[];
}

/** The last segment of a path, behind one with a number in it. A version ("/v1/") is not a record. */
function afterRecord(path: string): string[][] {
  const segments = path.split(/[/;?]+/).filter(Boolean);
  const last = segments.pop() ?? "";
  return !/\d/.test(last) && segments.some((p) => /\d/.test(p) && !/^v\d+$/i.test(p)) ? piecesOf(last) : [];
}

const first = <T>(all: T[], word: (one: T) => string | undefined): string | undefined => {
  for (const one of all) {
    const found = word(one);
    if (found) return found;
  }
  return undefined;
};

/** The word in an address that says it does more than show a page. */
function actingWord({ path, onRecord, query }: Address): string | undefined {
  const keys = query.flatMap((q) => q.key);
  const pieces = [...path, ...query.flatMap((q) => [...q.key, ...q.value])];
  // "/subscriptions/42/cancel", "/cancel/order/42" and "/orders/42?action=cancel" all cancel something.
  return first(pieces, destructivePiece) ?? endingAmong(pieces.flat())
    ?? first(path, (p) => endingPiece(p)) ?? first(keys, (p) => endingPiece(p, true)) ?? first(query.filter((q) => q.switchedOn).flatMap((q) => q.key), (p) => endingPiece(p) ?? (DONE_TO_RECORD.has(p[0]) ? p[0] : undefined))
    ?? first([...path, ...keys], committingWord) ?? keys.flat().find((w) => COMMITTING_KEYS.has(w))
    ?? first(onRecord, instructionIn) ?? first(query.filter((q) => q.key.flat().some((w) => INSTRUCTING_KEYS.has(w))).flatMap((q) => q.value), instructionIn);
}

function judgeAddress(a: ProposedAction): Judged {
  const at = (cls: ActionClass, why: string, word?: string): Judged => ({ cls, by: { from: "url", ...(word ? { word } : {}) }, why });
  if (!a.url?.trim()) return at(C, "no address was given, so nothing says where it leads");
  if (a.kind !== "navigate" && INERT_SCRIPT.test(noSpace(a.url))) return at(C, "the address leads nowhere, so the control does something else");
  const current = a.currentUrl === undefined ? undefined : parse(a.currentUrl);
  const url = parse(a.url, current?.href);
  if (!url) return at(C, "the address cannot be read");
  if (url.protocol === "javascript:" || url.protocol === "data:") return at(D, "the address carries code or content of its own instead of naming a page");
  if (url.protocol !== "http:" && url.protocol !== "https:") return at(C, "the address is not a web page");
  // A single-page application keeps its route after "#", and a value can hold an address of its own.
  const [route, ...routeQuery] = url.hash.split(/[?&]/);
  const pairs = [...url.searchParams, ...new URLSearchParams(routeQuery.join("&"))];
  const texts = [url.pathname, route, ...pairs.flat()].map(unescapeAll);
  if (texts.some((t) => t === undefined)) return at(C, "the address cannot be read");
  const [path, hash, ...rest] = texts.map((t) => piecesOf(t!));
  const word = actingWord({
    path: [...path, ...hash],
    onRecord: [...afterRecord(texts[0]!), ...afterRecord(texts[1]!)],
    query: pairs.map(([, value], i) => ({ key: rest[2 * i], value: rest[2 * i + 1], switchedOn: SWITCHED_ON.test(value.trim()) })),
  });
  if (word) return at(C, `the address says "${word}"`, word);
  if (a.currentUrl !== undefined && current?.origin !== url.origin) return at(C, "the address is on another site");
  return at(A, "opening a page reads it");
}

// ── What holds for every kind ──

const inputTypeOf = (a: ProposedAction) => a.inputType?.trim().toLowerCase();

/** Submitting a search is a read. The only names for which `submitsForm` does not count, and only for a click. */
const SEARCHING = new Set(["search", "find", "filter", "buscar", "filtrar"]);

function judgeAction(a: ProposedAction): Judged {
  const type = inputTypeOf(a);
  let judged = judgeKind(a);
  // A name reads the same with its invisible characters gone and its words apart; if not, the stricter reading counts.
  const [name, dialogName] = [plain(a.name), plain(a.dialogName)];
  if (name !== a.name || dialogName !== a.dialogName) judged = stricter(judged, judgeKind({ ...a, name, dialogName }));
  if (a.kind !== "navigate" && a.url && (hasDestination(a.url) || isScript(a.url))) judged = stricter(judged, judgeAddress(a));
  if (a.submitsForm === true || type === "submit" || type === "image") {
    const read = classifyName(a.name ?? "");
    const searches = a.kind === "click" && read.class === "safe" && SEARCHING.has(read.word ?? "");
    if (!searches) judged = stricter(judged, { cls: C, by: { from: "submit" }, why: "it submits a form" });
  }
  if (type === "reset") judged = stricter(judged, { cls: C, by: { from: "input_type" }, why: "a reset button clears the form" });
  if (a.kind !== "press" && a.key !== undefined && a.key !== "Escape") judged = stricter(judged, { cls: C, by: { from: "kind" }, why: "a key goes with it, and a key does whatever the focused control does" });
  if (a.commits === true) judged = stricter(judged, { cls: C, by: { from: "caller" }, why: "the caller says that it commits something" });
  return judged;
}

/** As `piecesOf` gives them: without accents, a plural "s" allowed. English and Spanish, and "password" in other common languages. */
const wordsOf = (name: string) => piecesOf(name).flat();
const SECRETS = new Set(wordsOf(`
  password passphrase passcode pwd passwd pin otp totp mfa cvv cvc csc ssn secret token credential contraseña clave bearer
  passwort kennwort motdepasse senha wachtwoord hasło пароль 密码 密碼 パスワード 비밀번호
`));
const SECRET_PHRASES = new RegExp(`\\b(${[
  "pass (?:word|phrase|code)", "(?:api|private|access|secret|signing|encryption|ssh|recovery) key", "(?:security|verification|recovery|backup|authentication|authenticator|login|access|one time) code",
  "(?:seed|recovery) phrase", "security answer", "answer to (?:the|your) security question", "(?:credit |debit )?card (?:number|no)", "social security", "mot de passe", "code pin",
  "codigo de (?:seguridad|verificacion|acceso|recuperacion|autenticacion)", "respuesta de seguridad", "numero de (?:la )?tarjeta",
].join("|")})s?\\b`);
/** "2FA" and "2-factor" begin with a digit, which the words of a name leave out. */
const SECOND_FACTOR = /(?:^|\P{L})(2[\s-]?fa|(?:2|two)[\s-]?factor (?:code|token))(?!\p{L})/iu;

/** What a person decides about although it is only a draft: a secret, and a file, which many applications upload at once. */
function sensitiveInput(a: ProposedAction): { by: GateResult["decidedBy"]; reason: string } | undefined {
  const type = inputTypeOf(a);
  const secret = "A password field: a person decides whether a secret is entered here.";
  if (type === "password") return { by: { from: "input_type" }, reason: secret };
  if (type === "file") return { by: { from: "input_type" }, reason: "A file field: a person decides which file is handed over, and choosing one often sends it at once." };
  if (a.kind !== "type" && a.kind !== "select" && a.kind !== "check") return undefined;
  // An accessibility tree does not give the input's type, so the name has to do.
  const words = [...wordsOf(a.name ?? ""), ...wordsOf((a.name ?? "").toLowerCase())]; // "PINs" would come apart
  const word = words.find((w) => SECRETS.has(w) || SECRETS.has(w.replace(/s$/, ""))) ?? SECRET_PHRASES.exec(words.join(" "))?.[0] ?? SECOND_FACTOR.exec(visible(a.name ?? ""))?.[1].toLowerCase();
  return word ? { by: { from: "name", word }, reason: `The field's name says "${word}": a person decides whether a secret is entered here.` } : undefined;
}

const VERDICT: Record<TrustDecision, GateVerdict> = { act: "proceed", prepare_ask: "ask_person", ask: "ask_person", guide: "person_only", stop: "stop" };

const NEXT: Record<GateVerdict, string> = {
  proceed: "Perform it, then read the page again before the next step.",
  ask_person: "Show a person this exact action and the values it would submit, and wait. An approval covers this action only; ask again if anything about it changes.",
  person_only: "Do not perform it and do not reach the same effect another way. Hand it to a person, then read the page to see the result.",
  stop: "Stop. Report both sides of the disagreement to a person; do not choose or average.",
};

const sentence = (s: string) => `${s[0].toUpperCase()}${s.slice(1)}.`;

/**
 * Judge one action. The actor is part of the question so that every caller says who asks; no actor gets a looser
 * answer than another.
 */
export function gateAction(a: ProposedAction, actor: ActionActor, contract?: AutonomyContract): GateResult {
  const judged = judgeAction(a);
  const permission = policyFor(contract, judged.cls);
  // Full confidence, because nobody measured one: the class, the contract and the two flags decide.
  const { decision } = decideTrust({ ...CLASS_PROFILE[judged.cls], conflictingSources: a.conflicting === true, policy: permission, judgment: a.judgment === true, modelConfidence: 1, sourceConfidence: 1 });
  let verdict = VERDICT[decision];
  let by = judged.by;
  let reason = sentence(judged.why);
  if (verdict === "stop") {
    by = { from: "caller" };
    reason = "The sources disagree about what should happen.";
  } else if (a.judgment === true && permission !== "never") {
    by = { from: "caller" };
    reason = "The caller says that this step needs a person's judgment.";
  } else if (verdict === "proceed") {
    const sensitive = sensitiveInput(a);
    if (sensitive) ({ by, reason } = sensitive);
    if (sensitive) verdict = "ask_person";
  }
  return { actionClass: judged.cls, permission, verdict, decidedBy: by.word ? { from: by.from, word: by.word } : { from: by.from }, reason, next: NEXT[verdict] };
}

/** Judge actions in the order they would be performed. Only those before `firstStopIndex` may be performed as they are. */
export function gateSequence(actions: ProposedAction[], actor: ActionActor, contract?: AutonomyContract): { results: GateResult[]; firstStopIndex: number | null } {
  const results = actions.map((a) => gateAction(a, actor, contract));
  const first = results.findIndex((r) => r.verdict !== "proceed");
  return { results, firstStopIndex: first === -1 ? null : first };
}
