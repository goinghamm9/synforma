import type { Action, ActionClass, ActivationEvidence, AutonomyContract, AutonomyPolicy, AutonomyRule, Claim, TrustDecision, Workflow, WorkflowStep } from "../types";
import { classifyControl, explainVerdict, openToEvidence, type ControlDescription } from "../interaction/vocabulary";

/**
 * Trust + Autonomy engine.
 *
 * "I think I'm right, therefore I'll act" is not a policy. Every candidate
 * action is classified by reversibility and consequence, checked against the
 * workflow's Autonomy Contract, and scored on model confidence, source
 * confidence, reversibility, consequence, external visibility, the person's
 * history and whether sources conflict. Conflicting sources stop autonomy.
 *
 * Principle: autonomy grows with reversibility × confidence ÷ consequence.
 */

export const ACTION_CLASS_LABEL: Record<ActionClass, string> = {
  A_read: "Read / navigate",
  B_reversible_write: "Reversible write (draft fields, disclosures)",
  C_consequential_write: "Consequential write (create / submit a record)",
  D_external_or_destructive: "External or destructive (send, delete, pay, approve)",
};

/** Controls that hold a value; a click on one is a draft input, not an instruction. */
const VALUE_ROLES = new Set(["textbox", "textarea", "combobox", "checkbox", "radio", "switch", "option"]);

const ARTICLES = new Set(["the", "a", "an", "el", "la", "los", "las", "un", "una"]);
const nameWords = (name: string) => (name.normalize("NFD").replace(/\p{M}+/gu, "").toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []).filter((w) => !ARTICLES.has(w));

/**
 * Whether two names are the same control's name: the same words in the same order, apart from capitals, accents,
 * punctuation and articles ("Open table…" and "Open the table"). Deliberately stricter than the similarity grounding
 * uses to find a renamed control, which takes "Open trial" and "Start trial" for near synonyms and "Duplicate" for
 * most of "Duplicate and send": good enough to find a candidate, not to say that what one did the other will do.
 */
export function sameControlName(a: string | undefined, b: string | undefined): boolean {
  if (!a || !b) return false;
  const words = nameWords(a);
  return words.length ? words.join(" ") === nameWords(b).join(" ") : a.trim() === b.trim();
}

/** What discovery observed belongs to the control it was observed on: same name, same role, same screen, same dialog. */
export function evidenceFor(planned: Action, live: { name: string; role: string; route: string; dialogName?: string }): ActivationEvidence | undefined {
  if (!planned.evidence || planned.evidenceRoute !== live.route) return undefined;
  if (planned.targetRole !== live.role || (planned.targetDialog ?? "") !== (live.dialogName ?? "")) return undefined;
  return sameControlName(planned.targetName, live.name) ? planned.evidence : undefined;
}

/** Why an entry outside a form is no draft. */
export const AT_ONCE = "it is not in a form, so it may take effect at once";

/** A control that somebody ticks, switches, chooses in or types in. */
export interface EntryControl extends Pick<ControlDescription, "name" | "shows" | "dialogName"> {
  role?: string;
  inForm?: boolean;
  /** Ticked or not, pressed or not: a value of its own, also where the role is not a field's. */
  checked?: boolean;
  pressed?: boolean;
}

/** Whether activating a control changes a value it holds: a field, a toggle button, an item of a menu that is ticked or not. */
export const holdsValue = (c: EntryControl): boolean => Boolean(c.role && VALUE_ROLES.has(c.role)) || c.checked !== undefined || c.pressed !== undefined;

/**
 * What entering something in a control comes to, for discovery, runs, Undo and the gate alike. In a form it is a draft
 * until the form is sent. Anywhere else, and always in a menu, it takes effect at once: its name is read like that of a
 * button, and it is never less than consequential.
 */
export function classifyEntry(c: EntryControl): { actionClass: ActionClass; why: string } {
  if (c.inForm && c.role !== "menuitem") return { actionClass: "B_reversible_write", why: "a draft until the form is sent" };
  const read = classifyControl({ name: c.name, shows: c.shows, role: "button", dialogName: c.dialogName });
  if (read.class === "destructive") return { actionClass: "D_external_or_destructive", why: explainVerdict(read) };
  return { actionClass: "C_consequential_write", why: read.class === "commit" ? `${explainVerdict(read)}, and ${AT_ONCE}` : AT_ONCE };
}

/**
 * The class of one action. For clicks the control's own words decide first (interaction/vocabulary.ts), then the
 * planner's commit flag, then the evidence the action carries, which speaks only for a name the reader has nothing against. A click nothing vouches for is consequential: Synforma
 * does not know what it does, and `targetCommit: false` only says that nobody recognised it. Evidence that does not
 * say where it was observed is not evidence.
 */
export function classifyAction(action: Action): ActionClass {
  const name = action.targetName ?? action.label;
  if (action.kind === "navigate" || action.kind === "wait") return "A_read";
  // A plan that does not say where the field stands leaves that to the live one.
  const entry = () => classifyEntry({ name, shows: action.targetShows, role: action.targetRole, dialogName: action.targetDialog, inForm: action.targetInForm !== false }).actionClass;
  if (action.kind === "type" || action.kind === "select" || action.kind === "check") return entry();
  if (action.kind === "expand") return "B_reversible_write";
  // Escape closes what is open; any other key does whatever the focused control does.
  if (action.kind === "press") return (action.value ?? "Escape") === "Escape" ? "A_read" : "C_consequential_write";
  const verdict = classifyControl({ name, shows: action.targetShows, role: action.targetRole, dialogName: action.targetDialog, href: action.targetHref });
  if (verdict.class === "destructive") return "D_external_or_destructive";
  if (action.targetCommit || verdict.class === "commit") return "C_consequential_write";
  const field = Boolean(action.targetRole && VALUE_ROLES.has(action.targetRole));
  if (field || action.targetHolds) {
    const entered = entry();
    if (entered !== "B_reversible_write" || !field) return entered === "B_reversible_write" && verdict.class !== "safe" ? "C_consequential_write" : entered;
  }
  if (verdict.class === "safe" || (action.evidence && action.evidenceRoute !== undefined && openToEvidence(verdict))) return "A_read";
  return field ? "B_reversible_write" : "C_consequential_write";
}

/** Reversibility 0..1 and consequence 0..1 by class. */
export const CLASS_PROFILE: Record<ActionClass, { reversibility: number; consequence: number; externalVisibility: number }> = {
  A_read: { reversibility: 1, consequence: 0.02, externalVisibility: 0 },
  B_reversible_write: { reversibility: 0.95, consequence: 0.1, externalVisibility: 0 },
  C_consequential_write: { reversibility: 0.4, consequence: 0.55, externalVisibility: 0.2 },
  D_external_or_destructive: { reversibility: 0.05, consequence: 0.9, externalVisibility: 0.9 },
};

/** What Synforma may do per class unless a workflow's own contract says otherwise. */
export const DEFAULT_RULES: AutonomyRule[] = [
  { actionClass: "A_read", label: ACTION_CLASS_LABEL.A_read, human: true, synforma: "auto", rationale: "Reading and navigating changes nothing." },
  { actionClass: "B_reversible_write", label: ACTION_CLASS_LABEL.B_reversible_write, human: true, synforma: "auto", rationale: "Draft inputs are reversible until a commit; every fill is recorded in the ledger with its previous value." },
  { actionClass: "C_consequential_write", label: ACTION_CLASS_LABEL.C_consequential_write, human: true, synforma: "ask", rationale: "Creating or submitting a record is consequential: preview and approval every time." },
  { actionClass: "D_external_or_destructive", label: ACTION_CLASS_LABEL.D_external_or_destructive, human: true, synforma: "never", rationale: "Sending, deleting, paying or approving is never automated in this workflow." },
];

/** The default contract for a discovered workflow: reversible work is automatic; commits ask; destructive never runs alone. */
export function defaultContract(workflow: Workflow): AutonomyContract {
  return { workflowId: workflow.id, version: 1, rules: DEFAULT_RULES.map((r) => ({ ...r })), generatedAt: Date.now() };
}

export function policyFor(contract: AutonomyContract | undefined, cls: ActionClass): AutonomyPolicy {
  return contract?.rules.find((r) => r.actionClass === cls)?.synforma ?? (cls === "A_read" || cls === "B_reversible_write" ? "auto" : cls === "C_consequential_write" ? "ask" : "never");
}

export interface TrustInput {
  modelConfidence: number;
  sourceConfidence: number;
  reversibility: number;
  consequence: number;
  externalVisibility: number;
  conflictingSources: boolean;
  /** 0..1 — how often this person completed this step unassisted. */
  userHistory?: number;
  exceptionProbability?: number;
  policy: AutonomyPolicy;
  judgment: boolean;
}

export interface TrustResult {
  decision: TrustDecision;
  risk: number;
  reasons: string[];
}

/** LOW risk + HIGH confidence → act · MEDIUM risk → prepare + ask · HIGH risk → guide · LOW confidence → ask · CONFLICT → stop. */
export function decideTrust(i: TrustInput): TrustResult {
  const reasons: string[] = [];
  if (i.conflictingSources) return { decision: "stop", risk: 1, reasons: ["Sources conflict about what should happen. Synforma does not guess; a person must resolve the conflict."] };
  if (i.policy === "never") return { decision: "guide", risk: 1, reasons: ["The Autonomy Contract never lets Synforma perform this class of action."] };
  if (i.judgment) return { decision: "guide", risk: 0.6, reasons: ["This step needs human judgment."] };
  const risk = Math.min(1, 0.55 * i.consequence + 0.25 * (1 - i.reversibility) + 0.2 * i.externalVisibility + 0.3 * (i.exceptionProbability ?? 0));
  const confidence = Math.min(i.modelConfidence, i.sourceConfidence);
  reasons.push(`risk ${risk.toFixed(2)} (consequence ${i.consequence}, reversibility ${i.reversibility})`, `confidence ${confidence.toFixed(2)} (model ${i.modelConfidence.toFixed(2)}, sources ${i.sourceConfidence.toFixed(2)})`);
  if (confidence < 0.5) return { decision: "ask", risk, reasons: [...reasons, "Confidence too low to act; ask or escalate."] };
  if (i.policy === "ask" || risk >= 0.45) return { decision: risk >= 0.8 ? "guide" : "prepare_ask", risk, reasons: [...reasons, risk >= 0.8 ? "High risk: a person performs it, Synforma verifies." : "Medium risk: prepare, preview, ask."] };
  return { decision: "act", risk, reasons: [...reasons, "Low risk and high confidence: act, with every action in the ledger."] };
}

/** Per-step trust decision for the runner and the UI. */
export function stepTrust(step: WorkflowStep, workflow: Workflow, contract: AutonomyContract | undefined, claims: Claim[], userHistory?: number): TrustResult & { actionClass: ActionClass } {
  const actions = step.actions.length ? step.actions : [{ kind: "wait", label: "noop" } as Action];
  const classes = actions.map((a) => classifyAction(a));
  const worst = (["D_external_or_destructive", "C_consequential_write", "B_reversible_write", "A_read"] as ActionClass[]).find((c) => classes.includes(c)) ?? "A_read";
  const profile = CLASS_PROFILE[worst];
  const stepClaims = claims.filter((c) => c.status !== "retired" && (step.requirementIds.some((rid) => c.subject === `requirement:${rid}` || c.object === `requirement:${rid}`)));
  const conflicting = stepClaims.some((c) => c.status === "contested");
  const sourceConfidence = stepClaims.length ? Math.min(...stepClaims.map((c) => c.confidence)) : 0.8;
  const result = decideTrust({
    modelConfidence: workflow.confidence,
    sourceConfidence,
    reversibility: profile.reversibility,
    consequence: profile.consequence,
    externalVisibility: profile.externalVisibility,
    conflictingSources: conflicting,
    userHistory,
    policy: policyFor(contract, worst),
    judgment: step.judgment,
  });
  return { ...result, actionClass: worst };
}
