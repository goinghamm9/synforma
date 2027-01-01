import type { ActionActor, ActionClass, ActionKind, AutonomyContract, AutonomyPolicy, ElementRole, TrustDecision } from "../types";
import { isInert, isScript, parseAddress, piecesOf, readAddress, unescapeAll, type AddressVerdict } from "../interaction/address";
import { visible } from "../interaction/text";
import {
  classifyControl, classifyName, classifyPlaceName, explainVerdict, hasDestination, isPlaceWord, namesAPlace, type NameClass, type NameVerdict,
} from "../interaction/vocabulary";
import { isStatement, needsJudgment } from "../planner/heuristic";
import { CLASS_PROFILE, classifyAction, classifyEntry, decideTrust, policyFor } from "./trust";

/**
 * The action gate: the engine's own rules for an action somebody else is about to perform.
 *
 * What a name, a dialog's title or an address says is read by the engine's readers and by nothing else
 * (interaction/vocabulary.ts, interaction/address.ts). The caller describes a control and the gate cannot see the page:
 * that is the only reason to answer more strictly than the engine would, and OWN_RULES is the whole list of such reasons.
 * A field that is a person's in a run is the person's here as well, by the same readers. No rule makes an answer looser. Pure: no DOM, store, network or environment.
 */

export type ProposedKind = ActionKind | "script";

export interface ProposedAction {
  kind: ProposedKind;
  name?: string;
  role?: ElementRole;
  dialogName?: string;
  submitsForm?: boolean;
  /** The control stands in a form, so that an entry waits for the form to be sent. */
  inForm?: boolean;
  inputType?: string;
  key?: string;
  url?: string;
  currentUrl?: string;
  commits?: boolean;
  judgment?: boolean;
  conflicting?: boolean;
}

export type GateVerdict = "proceed" | "ask_person" | "person_only" | "stop";
export type GateRule = "caller" | "left_out" | "role" | "address" | "key" | "switch" | "kind" | "judgment" | "sensitive";

export interface GateResult {
  actionClass: ActionClass;
  permission: AutonomyPolicy;
  verdict: GateVerdict;
  /** What decided the verdict, and the word when one did. */
  decidedBy: { from: "name" | "dialog" | "submit" | "role" | "kind" | "url" | "input_type" | "caller"; word?: string };
  /** The gate's own rule that made the answer stricter than the engine's; absent when none did. */
  rule?: GateRule;
  reason: string;
  next: string;
}

export const GATE_RULES_VERSION = "gate-3";

// ── What the engine says ──

/** A class, what decided it, and why in words. */
interface Judged {
  cls: ActionClass;
  by: GateResult["decidedBy"];
  why: string;
}

const A = "A_read", B = "B_reversible_write", C = "C_consequential_write", D = "D_external_or_destructive";
const STRICTNESS: ActionClass[] = [A, B, C, D];
const isStricter = (a: ActionClass, b: ActionClass) => STRICTNESS.indexOf(a) > STRICTNESS.indexOf(b);

const asks = (from: Judged["by"]["from"], why: string): Judged => ({ cls: C, by: { from }, why });
const atMostC = (j: Judged): Judged => (j.cls === D ? { ...j, cls: C } : j);

const NAMELESS = asks("name", "the control has no name, so nothing says what it does");

const CLASS_OF: Record<NameClass, ActionClass> = { safe: A, unknown: C, commit: C, destructive: D };

const DRAFT = "a control that holds a value takes a draft input, as long as it is in a form that is not sent yet";

function fromName(read: NameVerdict, cls = CLASS_OF[read.class]): Judged {
  const { word } = read;
  if (cls === B) return { cls, by: { from: "role" }, why: DRAFT };
  const why = cls !== A ? explainVerdict(read)
    : read.from === "role" ? "a control of this role moves to another view"
    : `navigation or disclosure: "${word}" in its name`;
  return { cls, by: { from: read.from ?? "name", word }, why };
}

const fromAddress = (read: AddressVerdict): Judged => ({ cls: CLASS_OF[read.class], by: { from: "url", word: read.word }, why: read.why });

/** Why the kinds that are no click have the class the engine gives them. */
const KIND_WHY: Partial<Record<ProposedKind, string>> = {
  wait: "waiting changes nothing",
  type: "a draft input, reversible until something is submitted",
  select: "a draft input, reversible until something is submitted",
  check: "a draft input, as long as it is in a form that is not sent yet",
  expand: "opening a section is reversible",
};

const ENTERS = new Set<ProposedKind>(["type", "select", "check"]);
/** Roles that hold a value, so that a click on one enters something. */
const HOLDS = new Set<ElementRole>(["textbox", "textarea", "combobox", "checkbox", "radio", "switch"]);
/** Whether an action puts a value somewhere, by its kind or by the control it clicks. */
const enters = (a: ProposedAction) => ENTERS.has(a.kind) || (a.kind === "click" && a.role !== undefined && HOLDS.has(a.role));
const entryOf = (a: ProposedAction) => ({ name: a.name ?? "", role: a.role, dialogName: a.dialogName, inForm: a.inForm });

/** The engine's class for the action as it is described, and its reason. */
function engineSays(a: ProposedAction): Judged {
  // The engine never runs code in a page, so it has no such kind and no other answer.
  if (a.kind === "script") return { cls: D, by: { from: "kind" }, why: "code run in the page bypasses every rule about controls" };
  if (a.kind === "navigate" && !a.url?.trim()) return { cls: A, by: { from: "url" }, why: "opening a page reads it" };
  if (a.kind === "navigate") return fromAddress(readAddress(a.url!, { base: a.currentUrl, link: true }));
  const name = a.name ?? "";
  const href = a.role === "link" ? a.url : undefined;
  const read = classifyControl({ name, role: a.role, dialogName: a.dialogName, href, submit: a.submitsForm === true });
  const cls = classifyAction({
    kind: a.kind,
    label: name,
    value: a.key,
    targetName: name,
    targetRole: a.role,
    targetDialog: a.dialogName,
    targetHref: href,
    targetInForm: a.inForm,
    targetCommit: read.class === "commit",
  });
  // An entry that takes effect at once is read by its name, like a click.
  if (ENTERS.has(a.kind) && cls !== B) return decides(asButton(a)) ? { ...fromName(asButton(a)), cls } : asks("role", classifyEntry(entryOf(a)).why);
  const pressed = cls === A ? "Escape closes what is open" : "a key does whatever the focused control does";
  const why = a.kind === "press" ? pressed : KIND_WHY[a.kind];
  if (why) return { cls, by: { from: "kind" }, why };
  if (cls === C && !read.word && !name.trim()) return NAMELESS;
  return enters(a) && a.inForm === false && cls !== D && read.class !== "commit" ? asks("role", classifyEntry(entryOf(a)).why) : fromName(read, cls);
}

/** The control's words read as a button's, which is how the engine reads a control that it does not trust for its role. */
const asButton = (a: ProposedAction) => classifyControl({ name: a.name ?? "", role: "button", dialogName: a.dialogName });
/** The same, except that a link or a tab can be called like a place. */
const asWords = (a: ProposedAction) => ((a.role === "link" || a.role === "tab") && !a.dialogName ? classifyPlaceName(a.name ?? "") : asButton(a));
const decides = (read: NameVerdict) => read.class === "commit" || read.class === "destructive";

// ── What follows from being told ──

interface OwnRule {
  id: GateRule;
  /** Why being told about a control, instead of seeing it, asks for this rule. */
  because: string;
  /** The class this rule gives, when it applies. It counts only when it is stricter. */
  judge?: (a: ProposedAction) => (Judged & { rule?: GateRule }) | undefined;
  /** Why a person decides about what may otherwise proceed. `theirs`: it is the person's own to do. */
  holds?: (a: ProposedAction) => { by: Judged["by"]; why: string; theirs?: boolean } | undefined;
}

/** Everything in which the gate may be stricter than the engine. On a tie the first rule that gives a word is the reason. */
export const OWN_RULES: OwnRule[] = [
  { id: "caller", judge: whatTheCallerSays, because: "The caller may know what the action does; a flag that says so counts against proceeding and never for it." },
  { id: "left_out", judge: whatIsLeftOut, because: "The engine has the control in front of it; what the caller leaves out is not known, and not known asks." },
  { id: "role", judge: roleNotSeen, because: "The engine sees a tab, a link, a menu item or an option and trusts it for being one; here the role is only said." },
  { id: "address", judge: addressNotSeen, because: "The engine takes an address from a link on the page; here it can come from anywhere and lead anywhere." },
  { id: "key", judge: keyNotSeen, because: "A key does what the focused control does, and the gate does not see what has the focus." },
  { id: "switch", judge: switchNotSeen, because: "A switch usually takes effect at once, and the gate does not see whether this one waits for a form to be sent." },
  { id: "kind", judge: kindNotSeen, because: "The caller chooses the word for what it does; the control decides what happens." },
  { id: "judgment", holds: personsOwn, because: "A run asks a person about such a field instead of entering something; an outside agent is told to leave it to them." },
  { id: "sensitive", holds: sensitiveInput, because: "The gate does not see what would be entered, and a secret or a file is a person's to hand over." },
];

function judge(a: ProposedAction): Judged & { rule?: GateRule } {
  const engine = engineSays(a);
  if (engine.cls === D) return engine;
  let worst: Judged & { rule?: GateRule } = engine;
  for (const { id, judge: own } of OWN_RULES) {
    const found = own?.(a);
    if (!found) continue;
    const saysMore = found.cls === worst.cls && found.by.word !== undefined && worst.by.word === undefined;
    // Judged once more as a click, it was decided by whichever rule decided that click.
    if (isStricter(found.cls, worst.cls) || saysMore) worst = { ...found, rule: isStricter(found.cls, engine.cls) ? (found.rule ?? id) : undefined };
  }
  return worst;
}

// caller

const inputTypeOf = (a: ProposedAction) => a.inputType?.trim().toLowerCase();
/** Submitting a search is a read: the only names for which submitting does not count, and only for a click. */
const SEARCHING = new Set(["search", "find", "filter", "buscar", "filtrar"]);

function whatTheCallerSays(a: ProposedAction): Judged | undefined {
  const type = inputTypeOf(a);
  const read = classifyName(a.name ?? "");
  const submits = a.submitsForm === true || type === "submit" || type === "image";
  const searches = a.kind === "click" && read.class === "safe" && SEARCHING.has(read.word ?? "");
  if (submits && !searches) return asks("submit", "it submits a form");
  if (type === "reset") return asks("input_type", "a reset button clears the form");
  if (a.commits === true) return asks("caller", "the caller says that it commits something");
  return undefined;
}

// left_out

/** Whether an address came with the action and leads somewhere, or is code. "#" on a control is none. */
const hasAddress = (a: ProposedAction): a is ProposedAction & { url: string } =>
  Boolean(a.url?.trim()) && (a.kind === "navigate" || hasDestination(a.url) || isScript(a.url!));

function whatIsLeftOut(a: ProposedAction): Judged | undefined {
  if (a.kind === "click" && !a.name?.trim()) return NAMELESS;
  if (a.kind === "press" && !a.key) return asks("kind", "no key was named, so nothing says what it does");
  if (enters(a) && a.inForm === undefined) return asks("role", "nothing says whether the control stands in a form, and outside one an entry takes effect at once");
  if (a.kind === "navigate" && !a.url?.trim()) return asks("url", "no address was given, so nothing says where it leads");
  if (hasAddress(a) && a.currentUrl === undefined && !parseAddress(a.url)) return asks("url", "the address is not complete, and the page it starts from was not given");
  return undefined;
}

// role

const TRUSTED_ROLES = new Set<ElementRole>(["link", "tab", "menuitem", "option"]);

function roleNotSeen(a: ProposedAction): Judged | undefined {
  if (a.kind !== "click" || !a.role || !TRUSTED_ROLES.has(a.role)) return undefined;
  const leads = a.role === "link" || a.role === "tab";
  const read = asWords(a);
  if (read.class === "safe") return undefined;
  const judged = fromName(read);
  // The engine reads no name of a tab. An instruction counts as it does on a link, where "Sent" and "Archived" are places.
  const asLink = a.role === "tab" ? classifyControl({ name: a.name ?? "", role: "link" }) : undefined;
  if (asLink?.class === "destructive") return fromName(asLink);
  if (decides(read)) return { ...judged, cls: C, why: `${judged.why}, although a ${a.role} normally does not do that` };
  if (leads && !a.dialogName && !read.doubt && (namesAPlace(a.name ?? "") || addressVouches(a))) return undefined;
  return leads && !read.doubt && read.from !== "dialog" && !read.aside?.some((part) => !part.accounted) ? { ...judged, why: "nothing in its name says where it leads" } : judged;
}

/**
 * Whether an address says where an unknown link leads. Only one that opens another page of the same site, and not one
 * that repeats the link's own unknown word: "Upgrade" at /plan/upgrade names an action.
 */
function addressVouches(a: ProposedAction): boolean {
  const current = a.currentUrl === undefined ? undefined : parseAddress(a.currentUrl);
  const url = current && a.url?.trim() ? parseAddress(a.url, current.href) : undefined;
  if (!current || !url || url.origin !== current.origin) return false;
  if (url.pathname === current.pathname && url.search === current.search) return false;
  const parts = `${url.pathname}${url.search}`.split(/[/;=&?]+/).map((p) => unescapeAll(p) ?? "").filter((p) => !/^v\d+$/i.test(p));
  const words = wordsOf(a.name ?? "");
  const said = parts.filter((p) => !/\d/.test(p)).flatMap(wordsOf).map(sound);
  return !words.filter((w) => !isPlaceWord(w)).map(sound).some((n) => said.some((w) => sameStem(w, n)));
}
const wordsOf = (text: string) => piecesOf(text).flat();
/** "löschen" is written "loeschen" in an address. */
const sound = (w: string) => w.replace(/([aou])e/g, "$1").replace(/ß/g, "ss");
const sameStem = (a: string, b: string) => a === b || (Math.min(a.length, b.length) >= 4 && (a.startsWith(b) || b.startsWith(a)));

// address

function addressNotSeen(a: ProposedAction): Judged | undefined {
  if (!hasAddress(a)) return undefined;
  // A link that stays on the page is read by what it adds to its address.
  const from = { base: a.currentUrl, stays: a.kind !== "navigate" };
  if (isInert(a.url)) return asks("url", "the address leads nowhere, so the control does something else");
  const onAPage = fromAddress(readAddress(a.url, { ...from, link: true }));
  if (onAPage.cls !== A) return onAPage;
  // In a link on a page "paid" and "PAY-3020" are a place and a record. Here nothing says that they are.
  const alone = fromAddress(readAddress(a.url, from));
  if (alone.cls !== A) return atMostC(alone);
  const elsewhere = a.currentUrl !== undefined && parseAddress(a.currentUrl)?.origin !== parseAddress(a.url, a.currentUrl)?.origin;
  return elsewhere ? asks("url", "the address is on another site") : undefined;
}

// key

function keyNotSeen(a: ProposedAction): (Judged & { rule?: GateRule }) | undefined {
  if (a.key === "Escape") return undefined;
  // Enter on "Delete account" deletes the account.
  if (a.kind === "press") return a.name || a.dialogName ? judge({ ...a, kind: "click" }) : undefined;
  return a.key === undefined ? undefined : asks("kind", "a key goes with it, and a key does whatever the focused control does");
}

// switch

function switchNotSeen(a: ProposedAction): Judged | undefined {
  return a.role === "switch" ? asks("role", "a switch usually takes effect at once, and nothing says that this one waits for a form to be sent") : undefined;
}

// kind

/** Roles whose activation is a click even when the caller says that it types there. */
const ACTIVATED_ROLES = new Set<ElementRole>(["button", "link", "tab", "menuitem", "switch"]);
/** Roles that take text or a value of their own: what they are called says what is entered, not what happens. */
const TEXT_ROLES = new Set<ElementRole>(["textbox", "textarea", "combobox"]);

/** What a kind other than a click comes to. `words`: no click, but words that act count against it. */
function comesTo(a: ProposedAction): "a click" | "a link" | "words" | "what it says" {
  const on = (roles: Set<ElementRole>) => a.role !== undefined && roles.has(a.role);
  switch (a.kind) {
    case "type":
      return on(TEXT_ROLES) ? "what it says" : on(ACTIVATED_ROLES) ? "a click" : "words";
    case "select":
      return on(TEXT_ROLES) ? "what it says" : a.role === "option" ? "words" : "a click";
    case "expand":
      // The list of a field is opened, and nothing chosen yet.
      if (on(HOLDS)) return "words";
      // "Payment history" is a section that is opened, unless a dialog may mean something else by it.
      return namesAPlace(a.name ?? "") && !a.dialogName?.trim() ? "words" : "a click";
    case "check":
      return "a click";
    // What is opened or waited for needs no control. One that is named all the same is what the action is about.
    case "navigate":
    case "wait":
      return !a.name?.trim() && !a.dialogName?.trim() ? "what it says" : a.role === undefined && a.kind === "navigate" ? "a link" : "a click";
    default:
      return "what it says";
  }
}

function kindNotSeen(a: ProposedAction): (Judged & { rule?: GateRule }) | undefined {
  const meant = comesTo(a);
  if (meant === "a link" || (meant === "a click" && a.kind === "navigate")) return judge({ ...a, kind: "click", role: a.role ?? "link" });
  if (meant === "a click") return judge({ ...a, kind: "click" });
  const read = meant === "words" ? asWords(a) : undefined;
  return read && decides(read) ? fromName(read) : undefined;
}

// judgment

/** A field whose own words ask for a judgment, and a box whose words are a statement of whoever ticks it, by the readers a run uses. */
function personsOwn(a: ProposedAction): { by: Judged["by"]; why: string; theirs: true } | undefined {
  const pressed = a.kind === "press" && a.key !== "Escape" && a.role !== undefined && HOLDS.has(a.role);
  if (!enters(a) && !pressed) return undefined;
  const name = a.name ?? "";
  if (isStatement({ role: "checkbox", name }) && (a.kind === "check" || a.role === "checkbox" || a.role === "switch" || a.role === "radio")) return { by: { from: "name" }, why: "its words are a statement of whoever ticks it, and an agent makes none for a person", theirs: true };
  return needsJudgment(name) ? { by: { from: "name" }, why: "the field's own words ask for a person's judgment", theirs: true } : undefined;
}

// sensitive

/**
 * English and Spanish, and "password" in other common languages; a plural "s" is allowed. These are lists and no more: a
 * secret under a name they lack is not recognised.
 */
const SECRETS = new Set(wordsOf(`
  password passphrase passcode passkey pwd passwd pin otp totp mfa cvv cvc csc ssn secret token credential mnemonic contraseña clave bearer
  passwort passwörter kennwort kennwörter motdepasse senha wachtwoord wachtwoorden hasło пароль пароли 密码 密碼 パスワード 비밀번호
`));
const SECRET_PHRASES = new RegExp(`\\b(${[
  "pass (?:word|phrase|code|key)",
  "(?:api|private|access|secret|signing|encryption|ssh|pgp|gpg|recovery|security|wallet|master) key",
  "(?:sms|auth|security|verification|confirmation|activation|unlock|reset|recovery|backup|authentication|authenticator|login|access|one time|single use|step|digit) (?:app )?code",
  "code (?:we|you|that was|just) \\w+",
  "(?:seed|recovery|mnemonic) (?:phrase|word)",
  "memorable (?:word|information|date)",
  "security (?:question|answer)",
  "answer to (?:the|your) security question",
  "(?:credit|debit) card",
  "card (?:number|no|details|data)",
  "social security",
  "mots? de passe",
  "code pin",
  "codigo (?:sms|pin)",
  "codigo de (?:seguridad|verificacion|acceso|recuperacion|autenticacion|confirmacion|activacion|un solo uso)",
  "pregunta de seguridad",
  "respuesta de seguridad",
  "seguridad social",
  "numero de (?:la )?tarjeta",
  "tarjeta de (?:credito|debito)",
].join("|")})s?\\b`);
/** "2FA", "2-factor" and "Card #" hold what the words of a name leave out. */
const SECOND_FACTOR = /(?:^|\P{L})(2[\s-]?fa|(?:2|two)[\s-]?factor (?:code|token)|card\s*#)(?!\p{L})/iu;

function secretIn(name: string): string | undefined {
  const words = [...wordsOf(name), ...wordsOf(name.toLowerCase())]; // "PINs" would come apart
  return words.find((w) => SECRETS.has(w) || SECRETS.has(w.replace(/s$/, "")))
    ?? SECRET_PHRASES.exec(words.join(" "))?.[0]
    ?? SECOND_FACTOR.exec(visible(name))?.[1].toLowerCase();
}

function sensitiveInput(a: ProposedAction): { by: Judged["by"]; why: string } | undefined {
  const type = inputTypeOf(a);
  if (type === "password") return { by: { from: "input_type" }, why: "a password field: a person decides whether a secret is entered here" };
  if (type === "file") return { by: { from: "input_type" }, why: "a file field: a person decides which file is handed over, and choosing one often sends it at once" };
  // An accessibility tree does not give the input's type, so the name has to do.
  const word = a.kind === "type" || a.kind === "select" || a.kind === "check" ? secretIn(a.name ?? "") : undefined;
  return word ? { by: { from: "name", word }, why: `the field's name says "${word}": a person decides whether a secret is entered here` } : undefined;
}

// ── The answer ──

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
  const { cls, by, why, rule } = judge(a);
  const permission = policyFor(contract, cls);
  const result = (verdict: GateVerdict, decidedBy: Judged["by"], reason: string, own: GateRule | undefined): GateResult => ({
    actionClass: cls,
    permission,
    verdict,
    decidedBy: decidedBy.word ? { from: decidedBy.from, word: decidedBy.word } : { from: decidedBy.from },
    ...(own ? { rule: own } : {}),
    reason: sentence(reason),
    next: NEXT[verdict],
  });

  // Full confidence, because nobody measured one: the class, the contract and the two flags decide.
  const { decision } = decideTrust({
    ...CLASS_PROFILE[cls], policy: permission, modelConfidence: 1, sourceConfidence: 1,
    conflictingSources: a.conflicting === true, judgment: a.judgment === true,
  });
  const verdict = VERDICT[decision];
  if (verdict === "stop") return result(verdict, { from: "caller" }, "the sources disagree about what should happen", "caller");
  if (a.judgment === true && permission !== "never") return result(verdict, { from: "caller" }, "the caller says that this step needs a person's judgment", "caller");
  for (const { id, holds } of OWN_RULES) {
    const held = verdict === "proceed" || verdict === "ask_person" ? holds?.(a) : undefined;
    if (held?.theirs) return result("person_only", held.by, held.why, id);
    if (held && verdict === "proceed") return result("ask_person", held.by, held.why, id);
  }
  return result(verdict, by, why, rule);
}

/** Judge actions in the order they would be performed. Only those before `firstStopIndex` may be performed as they are. */
export function gateSequence(actions: ProposedAction[], actor: ActionActor, contract?: AutonomyContract): { results: GateResult[]; firstStopIndex: number | null } {
  const results = actions.map((a) => gateAction(a, actor, contract));
  const first = results.findIndex((r) => r.verdict !== "proceed");
  return { results, firstStopIndex: first === -1 ? null : first };
}
