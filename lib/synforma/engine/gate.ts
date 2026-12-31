import type { ActionActor, ActionClass, ActionKind, AutonomyContract, AutonomyPolicy, ElementRole, TrustDecision } from "../types";
import { classifyControl, classifyName, explainVerdict, hasDestination, type NameVerdict } from "../interaction/vocabulary";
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

const judgeWords = (v: NameVerdict): Judged | undefined =>
  v.class === "destructive" || v.class === "commit" ? { cls: v.class === "destructive" ? D : C, by: { from: v.from ?? "name", word: v.word }, why: explainVerdict(v) } : undefined;

/** The words read as a button's: the engine trusts a tab, a link or a menu item because it sees one, and this is only described. */
const readAsButton = (a: ProposedAction) => classifyControl({ name: a.name ?? "", role: "button", dialogName: a.dialogName, submit: a.submitsForm === true });

function judgeClick(a: ProposedAction): Judged {
  const name = a.name ?? "";
  const control = { name, role: a.role, dialogName: a.dialogName, href: a.role === "link" ? a.url : undefined };
  const cls = classifyAction({ kind: "click", label: name, targetName: name, targetRole: control.role, targetDialog: control.dialogName, targetHref: control.href });
  // The engine's class does not know about type="submit"; the vocabulary makes it count when the name says nothing.
  const read = classifyControl({ ...control, submit: a.submitsForm === true });
  let judged = judgeWords(read);
  if (!judged) {
    const by: GateResult["decidedBy"] = { from: cls === B ? "role" : read.from ?? "name", word: read.word };
    const why = cls === B ? "a control that holds a value takes a draft input" : cls !== A ? explainVerdict(read) : read.from === "role" ? "a control of this role moves to another view" : `navigation or disclosure: "${read.word}" in its name`;
    judged = { cls, by, why };
  }
  if (cls === A) {
    const button = readAsButton(a);
    const words = judgeWords(button.class === "destructive" ? button : classifyName(name));
    if (words) judged = stricter(judged, { ...words, cls: C, why: `${words.why}, although a ${a.role ?? "control"} normally only navigates` });
  }
  if (!name.trim()) {
    const nameless: Judged = { cls: C, by: { from: "name" }, why: "the control has no name, so nothing says what it does" };
    // On a tie a word that decided (the dialog's, or a submit) says more than the missing name.
    judged = judged.by.word ? stricter(judged, nameless) : stricter(nameless, judged);
  }
  // An address given for a click is judged like any other address; one that leads nowhere is a button, judged above.
  if (hasDestination(a.url)) judged = stricter(judged, judgeAddress(a));
  return judged;
}

const decode = (s: string) => {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
};
const asWords = (s: string) => decode(s).replace(/[^\p{L}\p{N}]+/gu, " ").trim();
const parse = (url: string | undefined, base?: string) => {
  try {
    return new URL(url ?? "", base);
  } catch {
    return undefined;
  }
};

/** The destructive word in an address, read one path segment, query key and query value at a time. */
function destructiveInAddress(url: URL): string | undefined {
  // A single-page application keeps its route after "#", and a value can hold an address of its own.
  const parts = [url.pathname, ...url.hash.split(/[?&=]/), ...[...url.searchParams].flat()];
  let pathNoun = "";
  for (const [i, part] of parts.entries()) {
    let noun = "";
    for (const segment of part.split("/").map(asWords).filter(Boolean)) {
      // "/subscriptions/42/cancel" and "/subscriptions/42?action=cancel" say "cancel subscriptions".
      for (const text of [segment, `${segment} ${noun}`, `${segment} ${pathNoun}`]) {
        const verdict = classifyName(text);
        if (verdict.class === "destructive") return verdict.word;
      }
      if (!/\d/.test(segment)) noun = segment;
    }
    if (i === 0) pathNoun = noun;
  }
  return undefined;
}

function judgeAddress(a: ProposedAction): Judged {
  const at = (cls: ActionClass, why: string, word?: string): Judged => ({ cls, by: { from: "url", ...(word ? { word } : {}) }, why });
  if (!a.url?.trim()) return at(C, "no address was given, so nothing says where it leads");
  const current = a.currentUrl === undefined ? undefined : parse(a.currentUrl);
  const url = parse(a.url, current?.href);
  if (!url) return at(C, "the address cannot be read");
  if (url.protocol === "javascript:" || url.protocol === "data:") return at(D, "the address carries code or content of its own instead of naming a page");
  if (url.protocol !== "http:" && url.protocol !== "https:") return at(C, "the address is not a web page");
  const word = destructiveInAddress(url);
  if (word) return at(C, `the address says "${word}"`, word);
  if (a.currentUrl !== undefined && current?.origin !== url.origin) return at(C, "the address is on another site");
  return at(A, "opening a page reads it");
}

function judgeKind(a: ProposedAction): Judged {
  const byKind = (cls: ActionClass, why: string): Judged => ({ cls, by: { from: "kind" }, why });
  const base = (value?: string) => classifyAction({ kind: a.kind as ActionKind, label: a.name ?? "", value });
  const draft = "a draft input, reversible until something is submitted";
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
      const input = byKind(base(), a.kind === "expand" ? "opening a section is reversible" : draft);
      let judged = input;
      if (a.kind === "check" || a.kind === "expand") {
        const words = judgeWords(readAsButton(a));
        if (words) judged = stricter(input, stricter(words, judgeClick(a)));
      } else if (a.role && ACTIVATED_ROLES.has(a.role)) judged = stricter(input, judgeClick(a));
      return a.submitsForm === true ? stricter(judged, { cls: C, by: { from: "submit" }, why: "it submits a form" }) : judged;
    }
    default:
      return judgeClick(a);
  }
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
  let judged = judgeKind(a);
  if (a.commits === true) judged = stricter(judged, { cls: C, by: { from: "caller" }, why: "the caller says that it commits something" });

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
  } else if (verdict === "proceed" && a.kind === "type" && a.inputType?.trim().toLowerCase() === "password") {
    verdict = "ask_person";
    by = { from: "input_type" };
    reason = "A password field: a person decides whether a secret is entered here.";
  }
  return { actionClass: judged.cls, permission, verdict, decidedBy: by.word ? { from: by.from, word: by.word } : { from: by.from }, reason, next: NEXT[verdict] };
}

/** Judge actions in the order they would be performed. Only those before `firstStopIndex` may be performed as they are. */
export function gateSequence(actions: ProposedAction[], actor: ActionActor, contract?: AutonomyContract): { results: GateResult[]; firstStopIndex: number | null } {
  const results = actions.map((a) => gateAction(a, actor, contract));
  const first = results.findIndex((r) => r.verdict !== "proceed");
  return { results, firstStopIndex: first === -1 ? null : first };
}
