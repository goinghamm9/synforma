import type { ActionActor, ActionClass, ActionKind, AutonomyContract, AutonomyPolicy, ElementRole, TrustDecision } from "../types";
import { classifyControl, classifyName, endingAmong, explainVerdict, hasDestination, isDismissal, isInterfaceTitle, namesAPlace, type NameVerdict } from "../interaction/vocabulary";
import { CLASS_PROFILE, classifyAction, decideTrust, policyFor } from "./trust";

/**
 * The action gate: the engine's own rules for an action somebody else is about to perform.
 *
 * The caller describes a control; the gate cannot see the page. So nothing a caller sends can vouch for an action:
 * there is no field for evidence, and every rule here can only make the engine's class stricter. What the caller
 * leaves out counts as not known, and not known asks a person. Pure: no DOM, store, network or environment.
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

/** Roles whose activation is a click, whatever verb the caller uses for it: "select the Delete menu item". */
const ACTIVATED_ROLES = new Set<ElementRole>(["button", "link", "tab", "menuitem"]);
/** Roles that take text or a value of their own: what they are called says what is entered, not what happens. */
const TEXT_ROLES = new Set<ElementRole>(["textbox", "textarea", "combobox"]);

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

/**
 * Words the vocabulary passes over because they usually belong to a record: what follows the punctuation in "More options
 * for this order: submit and pay", and the letters of an identifier when they can only be a verb ("DELETE-42", not "PAY-3020").
 */
function passedOver(name: string): Judged | undefined {
  const [, ...clauses] = name.split(/[:;,.!?()|\u2013\u2014]+|\s-+\s/);
  const letters = [...name.matchAll(/\b([A-Z]{1,6})-\d+\b/g)].map((m) => `record ${m[1]}`).filter((t) => classifyName(t).class === "destructive");
  return [...clauses, ...letters].map((t) => judgeWords(classifyName(t))).reduce((worst, j) => (worst && j ? stricter(worst, j) : worst ?? j), undefined);
}

// ── Kinds ──

/** What activating a control does. `opens`: the caller expands it, so a name that is only a place says enough. */
function judgeClick(a: ProposedAction, opens = false): Judged {
  const name = a.name ?? "";
  const control = { name, role: a.role, dialogName: a.dialogName, href: a.role === "link" ? a.url : undefined };
  const cls = classifyAction({ kind: "click", label: name, targetName: name, targetRole: control.role, targetDialog: control.dialogName, targetHref: control.href });
  // The engine's class does not know about type="submit"; the vocabulary makes it count when the name says nothing.
  const read = classifyControl({ ...control, submit: a.submitsForm === true });
  const known = classifyName(name).class === "safe";
  let judged = judgeWords(read);
  if (!judged && opens && cls === C && read.from !== "dialog" && namesAPlace(name)) judged = { cls: A, by: { from: "kind" }, why: "opening a section is reversible" };
  if (!judged) {
    const draft = cls === B && read.from !== "dialog";
    const by: GateResult["decidedBy"] = { from: draft ? "role" : read.from ?? "name", word: read.word };
    const why = draft ? "a control that holds a value takes a draft input" : cls !== A ? explainVerdict(read) : read.from === "role" ? "a control of this role moves to another view" : `navigation or disclosure: "${read.word}" in its name`;
    // "Cancel" in "Cancel subscription?" may do what the dialog proposes, whatever role it is said to have.
    judged = { cls: cls === B && !draft ? C : cls, by, why };
  }
  if (judged.cls === A) {
    const words = judgeWords(readAsButton(a)) ?? judgeWords(classifyName(name));
    if (words) judged = stricter(judged, { ...words, cls: C, why: `${words.why}, although a ${a.role ?? "control"} normally only navigates` });
    // A link is known by its address, which is judged with every address; without one, and for a tab, the name has to say it.
    else if (!known && !namesAPlace(name) && !hasDestination(a.url)) judged = { cls: C, by: { from: "name" }, why: "nothing in its name says where it leads" };
  }
  const words = passedOver(name);
  if (words) judged = stricter(judged, words);
  // "OK" in "Are you sure?" agrees to something. Only a way out, or a dialog about the interface itself, is known.
  if (judged.cls === A && a.dialogName?.trim() && !isInterfaceTitle(a.dialogName) && !isDismissal(name, a.dialogName)) {
    judged = { cls: C, by: { from: "dialog" }, why: "nothing in the dialog's name says what going ahead does" };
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
      const input = byKind(base(), a.kind === "expand" ? "opening a section is reversible" : "a draft input, reversible until something is submitted");
      if ((a.kind === "type" || a.kind === "select") && a.role && TEXT_ROLES.has(a.role)) return input;
      // The words first, as a button's: whether it submits is judged for every kind alike.
      const words = judgeWords(readAsButton({ ...a, submitsForm: undefined })) ?? passedOver(a.name ?? "");
      const judged = words ? stricter(input, words) : input;
      // Without a role, choosing, ticking or opening is a click on something nobody described. Typing activates nothing.
      const clicks = words || activated || (a.kind !== "type" && (a.role === undefined || a.role === "unknown"));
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
/** Opening one of these can already do it. "create", "register" or "order" usually open a form. */
const ADDRESS_COMMITS = /^(confirm|accept|submit|resubmit|save|activate|enable|restore|merge|assign|logout|logoff|signout|confirmar|aceptar|guardar|activar|restaurar)$|^(log|sign) (out|off)$/;
/** Query keys whose value is an instruction rather than something to look for. */
const INSTRUCTING_KEY = /^(action|act|do|op|operation|cmd|command|method|task|event|accion|operacion)$/;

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
    const joined = JOINED.exec(piece[i]);
    if (joined) return joined[0];
  }
  return undefined;
}

/** The word in an address that says it does more than show a page. */
function actingWord(path: string[][], query: [string[][], string[][]][]): string | undefined {
  const pieces = [...path, ...query.flatMap(([key, value]) => [...key, ...value])];
  for (const piece of pieces) {
    const word = destructivePiece(piece);
    if (word) return word;
  }
  // "/subscriptions/42/cancel", "/cancel/order/42" and "/orders/42?action=cancel" all cancel something.
  const ending = endingAmong(pieces.flat());
  if (ending) return ending;
  const instructions = [...path, ...query.flatMap(([key, value]) => (key.flat().some((w) => INSTRUCTING_KEY.test(w)) ? [...key, ...value] : key))];
  for (const piece of instructions) {
    const word = piece.flatMap((w, i) => [w, `${w} ${piece[i + 1] ?? ""}`]).find((w) => ADDRESS_COMMITS.test(w));
    if (word) return word;
  }
  return undefined;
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
  const word = actingWord([...path, ...hash], pairs.map((_, i) => [rest[2 * i], rest[2 * i + 1]]));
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

const SECRETS = new Set(["password", "passwords", "passphrase", "passcode", "pwd", "pin", "otp", "cvv", "cvc", "secret", "token", "contrasena", "contrasenas", "clave", "claves"]);
const SECRET_PHRASES = /\b(api key|private key|access key|security code|verification code|one time code|codigo de seguridad|codigo de verificacion)\b/;

/** What a person decides about although it is only a draft: a secret, and a file, which many applications upload at once. */
function sensitiveInput(a: ProposedAction): { by: GateResult["decidedBy"]; reason: string } | undefined {
  const type = inputTypeOf(a);
  const secret = "A password field: a person decides whether a secret is entered here.";
  if (type === "password") return { by: { from: "input_type" }, reason: secret };
  if (type === "file") return { by: { from: "input_type" }, reason: "A file field: a person decides which file is handed over, and choosing one often sends it at once." };
  if (a.kind !== "type" && a.kind !== "select" && a.kind !== "check") return undefined;
  // An accessibility tree does not give the input's type, so the name has to do.
  const words = piecesOf(a.name ?? "").flat();
  const word = words.find((w) => SECRETS.has(w)) ?? SECRET_PHRASES.exec(words.join(" "))?.[0];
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
