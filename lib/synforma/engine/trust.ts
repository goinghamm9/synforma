import type { Action, ActionClass, ActivationEvidence, AutonomyContract, AutonomyPolicy, AutonomyRule, Claim, TrustDecision, Workflow, WorkflowStep } from "../types";
import { classifyControl } from "../interaction/vocabulary";
import { DISPUTED, isReadersClaim } from "./disputes";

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

/**
 * The class of one action. For clicks the control's own words decide first (interaction/vocabulary.ts), then the
 * planner's commit flag, then the evidence the action carries. A click nothing vouches for is consequential: Synforma
 * does not know what it does, and `targetCommit: false` only says that nobody recognised it. Evidence that does not
 * say where it was observed is not evidence.
 */
export function classifyAction(action: Action): ActionClass {
  if (action.kind === "navigate" || action.kind === "wait") return "A_read";
  if (action.kind === "type" || action.kind === "select" || action.kind === "check" || action.kind === "expand") return "B_reversible_write";
  // Escape closes what is open; any other key does whatever the focused control does.
  if (action.kind === "press") return (action.value ?? "Escape") === "Escape" ? "A_read" : "C_consequential_write";
  const verdict = classifyControl({ name: action.targetName ?? action.label, role: action.targetRole, dialogName: action.targetDialog, href: action.targetHref });
  if (verdict.class === "destructive") return "D_external_or_destructive";
  if (action.targetCommit || verdict.class === "commit") return "C_consequential_write";
  if (verdict.class === "safe" || (action.evidence && action.evidenceRoute !== undefined)) return "A_read";
  return action.targetRole && VALUE_ROLES.has(action.targetRole) ? "B_reversible_write" : "C_consequential_write";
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

/**
 * Does the step enter something for the requirement, also where it is not the step that fulfils it? The rules can take an
 * option from a requirement's text, or ask about it, on another step; the label of such an action names the requirement.
 */
const entersFor = (step: WorkflowStep, requirementId: string): boolean => {
  const label = `← requirement ${requirementId.replace("r", "")}`;
  return step.actions.some((a) => a.value === `{{req:${requirementId}}}` || a.value === `{{req:${requirementId}:date}}` || a.label.endsWith(label) || a.label.includes(`${label} (`));
};

/** Readers disagree about where the requirement goes, and this step enters something for it. */
const isDisputedIn = (step: WorkflowStep, claim: Claim): boolean => claim.predicate === DISPUTED.mapping && entersFor(step, claim.subject.replace("requirement:", ""));

/** The step that submits the record. */
const commits = (step: WorkflowStep): boolean => step.commit || step.actions.some((a) => a.targetCommit);

/**
 * Whether a contested claim stops this step. One about the workflow as a whole stops every step. An open question about the
 * plan, whatever it is about, stops the step that commits: a requirement the plan places nowhere has no step of its own.
 */
const stops = (claim: Claim, step: WorkflowStep): boolean => claim.status === "contested" && (claim.subject === "workflow" || isDisputedIn(step, claim) || (commits(step) && isReadersClaim(claim)));

/** Per-step trust decision for the runner and the UI. */
export function stepTrust(step: WorkflowStep, workflow: Workflow, contract: AutonomyContract | undefined, claims: Claim[], userHistory?: number): TrustResult & { actionClass: ActionClass } {
  const actions = step.actions.length ? step.actions : [{ kind: "wait", label: "noop" } as Action];
  const classes = actions.map((a) => classifyAction(a));
  const worst = (["D_external_or_destructive", "C_consequential_write", "B_reversible_write", "A_read"] as ActionClass[]).find((c) => classes.includes(c)) ?? "A_read";
  const profile = CLASS_PROFILE[worst];
  const stepClaims = claims.filter((c) => c.status !== "retired" && (step.requirementIds.some((rid) => c.subject === `requirement:${rid}` || c.object === `requirement:${rid}`)));
  const contested = claims.filter((c) => stops(c, step) || (c.status === "contested" && stepClaims.includes(c)));
  const sourceConfidence = stepClaims.length ? Math.min(...stepClaims.map((c) => c.confidence)) : 0.8;
  const result = decideTrust({
    modelConfidence: workflow.confidence,
    sourceConfidence,
    reversibility: profile.reversibility,
    consequence: profile.consequence,
    externalVisibility: profile.externalVisibility,
    conflictingSources: contested.length > 0,
    userHistory,
    policy: policyFor(contract, worst),
    judgment: step.judgment,
  });
  // What is open, so that the person who reads why a run stopped can go and settle it.
  return { ...result, reasons: [...result.reasons, ...contested.filter(isReadersClaim).map((c) => c.statement)], actionClass: worst };
}
