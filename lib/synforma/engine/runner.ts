import type { IframeDriver, Located } from "../interaction/driver";
import { ground, groundedByEvidence, onPlannedSide, roleCompatible, type GroundingCandidate } from "../interaction/grounding";
import { ACCEPT_PROBABILITY, type Decider } from "../decisions/types";
import { generalizeRoute } from "../interaction/snapshot";
import { classifyControl, explainVerdict } from "../interaction/vocabulary";
import { similarity } from "../interaction/text";
import { anchorMatches, CONSENT_RE, resolveValue } from "../planner/heuristic";
import { FULL_CAPABILITIES, type RunCapabilities } from "../planner/types";
import type {
  Action,
  ActionClass,
  ActionResult,
  ApprovalRequest,
  AutonomyContract,
  Claim,
  ControlIdentity,
  LedgerEntry,
  PageModel,
  PlannerKind,
  Requirement,
  RunActor,
  RunEventType,
  RunOutcome,
  SemanticElement,
  Workflow,
  WorkflowStep,
} from "../types";
import { fieldValue, keptFormOpen, makeLedgerEntry } from "./ledger";
import { classifyAction, evidenceFor, policyFor, sameControlName, stepTrust } from "./trust";

/**
 * Runner — executes a workflow in Act mode (whole workflow) or Assist mode
 * (a single step), through the Universal Interaction Layer.
 *
 * Trust properties:
 *  - commit steps always request approval before the committing action
 *  - so does any other click whose live target is consequential or unknown (class C); a class the contract forbids is
 *    never performed
 *  - every click is judged on the live control in the moment before it is made; an approval counts for one control
 *  - every action is reported (audit)
 *  - semantic re-grounding is reported (self-healing)
 */

export interface RunnerHooks {
  onEvent: (type: RunEventType, data?: Record<string, unknown>, stepId?: string, message?: string) => void;
  requestApproval: (req: Omit<ApprovalRequest, "id" | "runId" | "requestedAt">) => Promise<"granted" | "denied">;
  onStep?: (step: WorkflowStep, status: "entered" | "completed" | "failed") => void;
  /** Provenance + rollback ledger entry for every attempt that reached a control, and for every action that failed. */
  onLedger?: (entry: LedgerEntry) => void;
}

/**
 * What a run is allowed to do. One object instead of a pile of flags.
 *
 *  commits  "ask"   → every commit control, and every click of unknown effect, waits for hooks.requestApproval (default)
 *           "auto"  → commits proceed without asking (simulations; a person who turned approvals off in Settings)
 *  scope    "all"     → every action of every selected step
 *           "routine" → routine actions only: judgment requirements are left for the person and the run
 *                       stops in front of the commit control ("Get It Done")
 *  steps    limit the run to these step ids (single-step assist, resuming after a stop); omit for the whole workflow
 *  trust    the Autonomy Contract and evidence that gate autonomy; omit for simulations and single-step assists,
 *           which are never blocked by a contested claim
 */
export interface RunPolicy {
  commits: "ask" | "auto";
  scope: "all" | "routine";
  steps?: string[];
  /** A live control the person approved a moment ago, outside the run (`liveCommit`); clicking that one does not ask again. */
  approved?: ControlIdentity;
  trust?: { contract?: AutonomyContract; claims: Claim[] };
}

export const DEFAULT_POLICY: RunPolicy = { commits: "ask", scope: "all" };

/** Who and what a ledger entry is attributed to. Without it, no ledger entries are written. */
export interface LedgerProvenance {
  runId: string;
  programId: string;
  intent?: string;
  decidedBy?: PlannerKind | "rule";
}

export interface RunnerOptions {
  driver: IframeDriver;
  workflow: Workflow;
  requirements: Requirement[];
  context: Record<string, string>;
  actor: RunActor;
  hooks: RunnerHooks;
  policy?: Partial<RunPolicy>;
  capabilities?: RunCapabilities;
  signal?: AbortSignal;
  ledger?: LedgerProvenance;
  /** A decision model consulted when the lexical rules are unsure which field is which; omitted → rules only. */
  decider?: Decider;
}

export interface RunnerResult {
  outcome: RunOutcome;
  requirementsMet: string[];
  regroundings: number;
  /** Decision-model questions asked during the run, and how many answers the runner acted on. */
  decisions: { asked: number; accepted: number };
  failedStepId?: string;
  error?: string;
  outcomeUrl?: string;
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** How often the gate is asked again within one attempt because the control changed before the click. */
const MAX_GATE_ROUNDS = 3;
const NOT_FOUND_RE = /could not find an element/i;
const isActivation = (a: Action) => a.kind === "click" || a.kind === "expand";
const isGated = (cls: ActionClass) => cls === "C_consequential_write" || cls === "D_external_or_destructive";
const reachedAControl = (r: ActionResult) => !r.refused && !NOT_FOUND_RE.test(r.error ?? "");

/** What the runner knows about the planned action behind a click, across its retries. */
interface ClickContext {
  /** The action as planned: discovery's evidence belongs to this control. */
  planned: Action;
  /** This click is the step's commit: consequential whatever its name says. */
  commit: boolean;
  /** The live controls the person approved for this action. */
  approvals: ControlIdentity[];
  /** Alerts on the screen before the first attempt. */
  alertsBefore: string[];
  /** The decision model chose the control or the field. */
  decided: boolean;
}

interface Verdict extends ControlIdentity {
  why: string;
}

const identityOf = ({ key, name, role, dialog, region, url, actionClass }: ControlIdentity): ControlIdentity => ({ key, name, role, dialog, region, url, actionClass });

/** An approval covers a click when the live control is the one it was given for and is no worse than it was then (the classes sort A to D). */
function approvalCovers(approved: ControlIdentity, live: ControlIdentity): boolean {
  return approved.key === live.key && approved.name === live.name && approved.role === live.role && approved.dialog === live.dialog && approved.region === live.region && approved.url === live.url && approved.actionClass >= live.actionClass;
}

/**
 * The class of a click, judged on the live control it lands on rather than on the one the plan remembers: a vendor
 * update can put "Delete" where "Details" was. What makes an unknown name routine is disclosure semantics on that
 * control, or evidence discovery saw on that very control (`evidenceFor`); never a rename, a shared word or the
 * decision model's choice.
 */
function verdictOn(located: Located, action: Action, ctx: ClickContext | undefined, url: string): Verdict {
  const m = located.model;
  const planned = ctx?.planned ?? action;
  const route = generalizeRoute(url);
  const discloses = m.popup || m.expanded !== undefined;
  const evidence = discloses ? "discloses" : evidenceFor(planned, { name: m.name, role: m.role, route, dialogName: m.dialogName });
  const href = m.role === "link" ? (m.href ?? "") : undefined;
  const judged = classifyAction({ ...action, kind: "click", targetName: m.name, targetRole: m.role, targetDialog: m.dialogName, targetHref: href, targetCommit: Boolean(action.targetCommit || m.commit), evidence, evidenceRoute: route });
  const actionClass = ctx?.commit && !isGated(judged) ? "C_consequential_write" : judged;
  const said = m.commitReason ? undefined : classifyControl({ name: m.name, role: m.role, dialogName: m.dialogName, href });
  let why = m.commitReason?.why ?? explainVerdict(said!);
  if (said && said.class !== "commit" && said.class !== "destructive") {
    if (ctx?.commit || action.targetCommit) why = "the plan has it as the step's commit";
    else if (planned.evidence && !evidence) why += `; ${lostEvidence(planned, m.name, route)}`;
  }
  return { key: m.key, name: m.name, role: m.role, dialog: m.dialogName, region: m.region, url, actionClass, why };
}

/** Why something discovery saw does not vouch for this control. */
function lostEvidence(planned: Action, name: string, route: string): string {
  if (!sameControlName(planned.targetName, name)) return `what Synforma saw "${planned.targetName}" do does not count for a control with another name`;
  if (planned.evidenceRoute === undefined) return "the plan does not say on which screen Synforma saw what it does";
  return planned.evidenceRoute !== route ? `Synforma saw what it does only on another screen (${planned.evidenceRoute})` : "Synforma saw what it does only in another place on this screen";
}

/** The verdict on an action's live target, or null when it is not on the screen. A driver that cannot look is judged by the plan. */
function judgeLive(driver: IframeDriver, action: Action, ctx?: ClickContext): Verdict | null {
  if (!driver.locate) {
    const name = action.targetName ?? action.label;
    const judged = classifyAction({ ...action, kind: "click" });
    return { key: action.target ?? name, name, role: action.targetRole, dialog: action.targetDialog, url: driver.snapshot().page.url, actionClass: ctx?.commit && !isGated(judged) ? "C_consequential_write" : judged, why: explainVerdict(classifyControl({ name, role: action.targetRole, dialogName: action.targetDialog, href: action.targetHref })) };
  }
  const located = driver.locate(action);
  return located ? verdictOn(located, action, ctx, located.url ?? driver.snapshot().page.url) : null;
}

/** The live control a step's commit would land on now, for an approval that is asked for outside a run (`RunPolicy.approved`). */
export function liveCommit(driver: IframeDriver, action: Action): ControlIdentity | null {
  const live = judgeLive(driver, action, { planned: action, commit: true, approvals: [], alertsBefore: [], decided: false });
  return live && identityOf(live);
}

/** What the person reads: the control as it is called now, the name the plan knows when that differs, and why it asks. */
function approvalText(live: Verdict, action: Action, ctx: ClickContext): Pick<ApprovalRequest, "title" | "summary" | "control" | "plannedName" | "commit"> {
  const known = ctx.planned.targetName;
  const plannedName = known && !sameControlName(known, live.name) ? known : undefined;
  const where = live.dialog ? ` in the dialog "${live.dialog}"` : "";
  const values = ctx.commit ? " with the values shown" : "";
  const parts: string[] = [];
  if (ctx.approvals.length) parts.push(`You approved "${ctx.approvals[ctx.approvals.length - 1].name}" a moment ago, but the screen has changed since and that approval does not cover this control.`);
  if (plannedName) parts.push(`Synforma is about to activate "${live.name}"${where}${values}. When Synforma observed this step, the control was called "${plannedName}". Why it asks: ${live.why}.`);
  else if (ctx.commit) parts.push(`Synforma is about to ${action.label.toLowerCase()}${where}${values}.`);
  else parts.push(`Synforma is about to activate "${live.name}"${where} (${live.why}). It does not count as routine.`);
  return { title: plannedName ? `Click ${live.name}` : action.label, summary: parts.join(" "), control: identityOf(live), plannedName, commit: ctx.commit };
}

export async function runWorkflow(opts: RunnerOptions): Promise<RunnerResult> {
  const { driver, workflow, requirements, context, hooks } = opts;
  const caps = opts.capabilities ?? FULL_CAPABILITIES;
  const policy: RunPolicy = { ...DEFAULT_POLICY, ...(opts.policy ?? {}) };
  const requireApproval = policy.commits === "ask";
  const routineOnly = policy.scope === "routine";
  let regroundings = 0;
  const decisions = { asked: 0, accepted: 0 };
  const collected: Record<string, string> = {};
  const steps = policy.steps ? workflow.steps.filter((s) => policy.steps!.includes(s.id)) : workflow.steps;

  /** Judges an action's live target right now; null when it is not on the screen. */
  const judge = (action: Action, ctx?: ClickContext): Verdict | null => judgeLive(driver, action, ctx);

  /** Why a click on this live control may not be made now; null when it may. Without a context (a click the runner adds itself) only routine controls pass. */
  const refusal = (live: Verdict, ctx?: ClickContext): string | null => {
    if (opts.signal?.aborted) return "the run was stopped";
    if (!isGated(live.actionClass)) return null;
    const allowed = ctx && policyFor(policy.trust?.contract, live.actionClass) !== "never" && (!requireApproval || ctx.approvals.some((a) => approvalCovers(a, live)));
    return allowed ? null : `"${live.name}" was not activated: ${live.why}`;
  };

  /**
   * Performs an action. Whoever asks for a click, it is judged on the live control twice: here, and again by the driver
   * in the moment before the click, because the page can change while the cursor travels or an approval is open. Every
   * attempt that reached a control goes to the ledger with what it did.
   */
  const perform = async (action: Action, step: WorkflowStep, ctx?: ClickContext): Promise<ActionResult> => {
    if (opts.signal?.aborted) throw new Error("aborted");
    const before = driver.snapshot().page;
    let live: Verdict | null = null;
    let r: ActionResult;
    if (isActivation(action)) {
      live = judge(action, ctx);
      const refused = live && refusal(live, ctx);
      if (!live) r = { ok: false, action, error: `Could not find an element for "${action.targetName ?? action.target ?? action.label}"`, durationMs: 0 };
      else if (refused) r = { ok: false, action, error: refused, refused: true, durationMs: 0 };
      else r = await driver.perform(action, (now) => refusal((live = verdictOn(now, action, ctx, now.url ?? before.url)), ctx));
    } else r = await driver.perform(action);
    if (r.refused) hooks.onEvent("note", { notActivated: live?.name ?? action.targetName, planned: ctx?.planned.targetName ?? null, reason: r.error }, step.id, r.error);
    else hooks.onEvent("action_executed", { action: { ...action, target: undefined }, ok: r.ok, durationMs: Math.round(r.durationMs), regrounded: Boolean(r.regrounded), regroundedTo: r.regroundedTo ?? null, regroundedToName: r.regroundedToName ?? null, error: r.error ?? null }, step.id, `${action.label}${r.ok ? "" : ` — ${r.error}`}`);
    if (r.regrounded) {
      regroundings += 1;
      hooks.onEvent(
        "action_regrounded",
        { from: action.targetName, to: r.regroundedTo, toName: r.regroundedToName ?? null, change: { type: "ui_element_changed", screen: step.route ?? null, affectedStep: step.id, detectedAt: Date.now(), risk: step.commit ? "medium" : "low" } },
        step.id,
        `Re-grounded "${action.targetName}" → "${r.regroundedToName ?? r.regroundedTo}"`,
      );
    }
    if (reachedAControl(r)) record(action, step, ctx, r, before, live);
    return r;
  };

  /** One ledger entry: what was planned, what was touched, under which approval, and what the application showed for it. */
  const record = (action: Action, step: WorkflowStep, ctx: ClickContext | undefined, r: ActionResult, before: PageModel, live: Verdict | null) => {
    if (!hooks.onLedger || !opts.ledger) return;
    const after = r.page ?? driver.snapshot().page;
    const planned = ctx?.planned ?? action;
    const key = r.regroundedTo ?? action.target;
    const was = fieldValue(before, key);
    const is = fieldValue(after, key);
    const reqId = requirementIdOfAction(planned);
    const consequential = Boolean(live && isGated(live.actionClass));
    hooks.onLedger(
      makeLedgerEntry({
        runId: opts.ledger.runId,
        programId: opts.ledger.programId,
        stepId: step.id,
        requestedBy: opts.actor,
        intent: opts.ledger.intent ?? workflow.title,
        reliedOn: reqId ? [`requirement:${reqId}`] : [],
        decidedBy: opts.ledger.decidedBy ?? "rule",
        actionClass: live && (consequential || action.kind === "click") ? live.actionClass : classifyAction(action),
        action: { ...action, targetName: planned.targetName ?? action.targetName },
        liveName: live?.name ?? before.fields.find((f) => f.key === key)?.name,
        screens: { before: before.url, after: after.url },
        keptFormOpen: Boolean(consequential && r.ok && keptFormOpen(before, after, live!, ctx?.alertsBefore ?? before.alerts)),
        before: was !== undefined && key ? { key, value: was } : undefined,
        after: is !== undefined && key ? { key, value: is } : undefined,
        approval: live && consequential && ctx?.approvals.some((a) => approvalCovers(a, live)) ? "granted" : "not_required",
        result: r.ok ? "ok" : "failed",
        regrounded: Boolean(r.regrounded) || Boolean(ctx?.decided),
      }),
    );
  };

  /**
   * The decision model's turn: the lexical rules found no field they recognise, so the screen's fields are put to the
   * model as labelled options plus "none of these". A confident choice is a re-grounding decided by the model and is
   * reported as such; "none" or a weak choice leaves the rules' verdict ("not here") in place. Every question and answer
   * is an event, so the audit shows what was asked and what was done with it.
   */
  const decideField = async (page: PageModel, action: Action, step: WorkflowStep, via?: string): Promise<SemanticElement | null> => {
    const decider = opts.decider;
    if (!decider || !action.targetName) return null;
    const candidates = page.fields.filter((f) => !f.disabled && roleCompatible(action.targetRole, f.role));
    if (!candidates.length) return null;
    const expected = action.targetName;
    const requirement = requirements.find((r) => r.id === requirementIdOfAction(action))?.text;
    const value = action.value && !action.value.startsWith("{{") ? action.value : undefined;
    decisions.asked += 1;
    const choice = await decider.chooseField({ expected: { name: expected, role: action.targetRole, region: action.targetRegion, value, requirement }, screen: { heading: page.heading, url: page.url }, candidates });
    const by = decider.name;
    if (!choice) {
      hooks.onEvent("decision", { by, question: "field", expected, unavailable: true, reason: decider.lastError, screen: step.route ?? null }, step.id, `${by} gave no answer about "${expected}"${decider.lastError ? ` (${decider.lastError})` : ""}; lexical rules only`);
      return null;
    }
    const p = Math.round(choice.probability * 100) / 100;
    const base = { by, question: "field", expected, choice: choice.name, key: choice.key, probability: choice.probability, confidence: choice.confidence, latencyMs: choice.latencyMs, screen: step.route ?? null, via: via ?? null };
    const field = choice.key ? (page.fields.find((f) => f.key === choice.key) ?? null) : null;
    if (!field || choice.probability < ACCEPT_PROBABILITY) {
      hooks.onEvent("decision", { ...base, accepted: false }, step.id, field ? `${by}: "${expected}" might be "${field.name}" (p ${p}), below the ${ACCEPT_PROBABILITY} acceptance threshold; not used` : `${by}: "${expected}" is not on this screen (p ${p})`);
      return null;
    }
    decisions.accepted += 1;
    regroundings += 1;
    hooks.onEvent("decision", { ...base, accepted: true }, step.id, `${by}: "${expected}" is now "${field.name}" (p ${p})`);
    hooks.onEvent(
      "action_regrounded",
      { from: expected, to: field.key, toName: field.name, decidedBy: by, probability: choice.probability, change: { type: via ? "ui_element_moved" : "ui_element_changed", screen: step.route ?? null, affectedStep: step.id, detectedAt: Date.now(), risk: step.commit ? "medium" : "low", decidedBy: by, probability: choice.probability, ...(via ? { via } : {}) } },
      step.id,
      `Re-grounded "${expected}" → "${field.name}"${via ? ` behind "${via}"` : ""} (decided by ${by}, p ${p})`,
    );
    return field;
  };

  /**
   * The same for a control (a button, a menu item, a tab, a link) the driver could not ground: the screen's enabled
   * controls of a compatible kind, on the plan's side of the commit line, are put to the model. A confident choice is
   * performed and reported as a re-grounding decided by the model; anything else leaves the failure to the rules.
   */
  const decideControl = async (page: PageModel, action: Action, step: WorkflowStep, trigger: "unfound" | "guess" = "unfound"): Promise<SemanticElement | null> => {
    const decider = opts.decider;
    if (!decider || !action.targetName) return null;
    const wantCommit = Boolean(action.targetCommit);
    const candidates = page.actions.filter((a) => !a.disabled && roleCompatible(action.targetRole, a.role) && onPlannedSide(a, wantCommit));
    if (!candidates.length) return null;
    const expected = action.targetName;
    decisions.asked += 1;
    const choice = await decider.chooseControl({ expected: { name: expected, role: action.targetRole, label: action.label, commit: wantCommit, region: action.targetRegion, purpose: step.title }, screen: { heading: page.heading, url: page.url }, candidates });
    const by = decider.name;
    if (!choice) {
      hooks.onEvent("decision", { by, question: "control", trigger, expected, unavailable: true, reason: decider.lastError, screen: step.route ?? null }, step.id, `${by} gave no answer about "${expected}"${decider.lastError ? ` (${decider.lastError})` : ""}; lexical rules only`);
      return null;
    }
    const p = Math.round(choice.probability * 100) / 100;
    const base = { by, question: "control", trigger, expected, choice: choice.name, key: choice.key, probability: choice.probability, confidence: choice.confidence, latencyMs: choice.latencyMs, screen: step.route ?? null };
    const control = choice.key ? (page.actions.find((a) => a.key === choice.key) ?? null) : null;
    if (!control || choice.probability < ACCEPT_PROBABILITY) {
      const stands = trigger === "guess" ? "; the rules' own guess stands" : "";
      hooks.onEvent("decision", { ...base, accepted: false }, step.id, control ? `${by}: "${expected}" might be "${control.name}" (p ${p}), below the ${ACCEPT_PROBABILITY} acceptance threshold; not used${stands}` : `${by}: no control on this screen is "${expected}" (p ${p})${stands}`);
      return null;
    }
    decisions.accepted += 1;
    regroundings += 1;
    hooks.onEvent("decision", { ...base, accepted: true }, step.id, `${by}: "${expected}" is now "${control.name}" (p ${p})${trigger === "guess" ? " (the rules would have guessed by role alone)" : ""}`);
    hooks.onEvent(
      "action_regrounded",
      { from: expected, to: control.key, toName: control.name, decidedBy: by, probability: choice.probability, change: { type: "ui_element_changed", screen: step.route ?? null, affectedStep: step.id, detectedAt: Date.now(), risk: step.commit ? "medium" : "low", decidedBy: by, probability: choice.probability } },
      step.id,
      `Re-grounded "${expected}" → "${control.name}" (decided by ${by}, p ${p})`,
    );
    return control;
  };

  /**
   * The approval gate, in front of every click; returns how the run ends, or null when the click may be tried. Classes C
   * and D follow the Autonomy Contract the way a commit does: "never" is not performed, anything else waits for approval
   * (unless this run's commits are automatic). An approval counts for the live control it was given for and no other.
   */
  const gate = async (action: Action, step: WorkflowStep, ctx: ClickContext): Promise<RunnerResult | null> => {
    const live = judge(action, ctx);
    if (!live || !isGated(live.actionClass)) return null;
    const { actionClass, name, why } = live;
    const abandon = (error: string): RunnerResult => {
      hooks.onStep?.(step, "failed");
      return { outcome: "abandoned", requirementsMet: [], regroundings, decisions, failedStepId: step.id, error };
    };
    if (policyFor(policy.trust?.contract, actionClass) === "never") {
      hooks.onEvent("run_abandoned", { reason: "contract forbids autonomy", actionClass, control: name, why }, step.id, `Synforma did not activate "${name}" (${why}): the Autonomy Contract never lets it perform ${actionClass} actions`);
      return abandon("Autonomy Contract: never");
    }
    if (!requireApproval || ctx.approvals.some((a) => approvalCovers(a, live))) return null;
    if (routineOnly) {
      hooks.onEvent("run_abandoned", { reason: "needs approval", actionClass, control: name, why }, step.id, `Left "${name}" for you (${why})`);
      return abandon(`"${name}" is not routine: ${why}`);
    }
    const request = approvalText(live, action, ctx);
    hooks.onEvent("approval_requested", { payload: collected, actionClass, control: name, why, ...(request.plannedName ? { plannedName: request.plannedName } : {}) }, step.id, `Approval requested: ${request.title}`);
    const decision = await hooks.requestApproval({ stepId: step.id, ...request, payload: { ...collected } });
    if (decision === "denied") {
      hooks.onEvent("approval_denied", {}, step.id, "Approval denied");
      hooks.onEvent("run_abandoned", { reason: "approval denied" }, step.id);
      return { outcome: "abandoned", requirementsMet: [], regroundings, decisions, failedStepId: step.id, error: "Approval denied" };
    }
    hooks.onEvent("approval_granted", {}, step.id, "Approval granted");
    ctx.approvals.push(identityOf(live));
    return null;
  };

  /**
   * A menu item can only be reached through its menu, and a menu closes when the approval dialog takes the focus: if none
   * is open, open the popup buttons until the item is there. When no menu has it, the first one stays open, so the
   * decision model has something to choose from.
   */
  const openMenuFor = async (action: Action, step: WorkflowStep, ctx: ClickContext): Promise<void> => {
    if (action.kind !== "click" || action.targetRole !== "menuitem") return;
    const { actions } = driver.snapshot().page;
    if (actions.some((a) => a.role === "menuitem")) return;
    const open = (popup: SemanticElement) => perform({ kind: "click", target: popup.key, targetName: popup.name, targetRole: "button", targetCommit: false, label: `Open menu ${popup.name}` }, step);
    let first: SemanticElement | null = null;
    for (const popup of actions.filter((a) => a.role === "button" && a.popup && !a.commit)) {
      const opened = await open(popup);
      if (!opened.page?.actions.some((a) => a.role === "menuitem")) continue;
      const live = judge(action, ctx);
      if (live && (!ctx.approvals.length || ctx.approvals.some((a) => approvalCovers(a, live)))) return;
      first ??= popup;
      await perform({ kind: "press", value: "Escape", label: "Close menu" }, step);
    }
    if (first) await open(first);
  };

  /** Gate, then perform. When the control changed in between, the gate is asked again about the one that is there now. */
  const attempt = async (action: Action, step: WorkflowStep, ctx: ClickContext): Promise<{ r: ActionResult; stop: RunnerResult | null }> => {
    let r: ActionResult = { ok: false, action, error: "not performed", durationMs: 0 };
    for (let i = 0; i < MAX_GATE_ROUNDS; i++) {
      const stop = isActivation(action) ? await gate(action, step, ctx) : null;
      if (stop) return { r, stop };
      await openMenuFor(action, step, ctx);
      r = await perform(action, step, ctx);
      if (!r.refused) break;
    }
    return { r, stop: null };
  };

  // Fills whose field was not on the planned screen: a vendor update may have moved it to a later screen of the same
  // form (a tab on the review step). They are retried at the start of each later step on that route.
  const carried: { action: Action; route?: string }[] = [];

  for (const step of steps) {
    hooks.onEvent("step_entered", { title: step.title, mode: step.mode }, step.id, step.title);
    hooks.onStep?.(step, "entered");
    let page: PageModel = driver.snapshot().page;
    const carriedHere = carried.filter((c) => c.route === step.route).map((c) => c.action);
    if (carriedHere.length) carried.splice(0, carried.length, ...carried.filter((c) => c.route !== step.route));

    // Trust decision for this step (Autonomy Contract + evidence). Conflicting sources stop autonomy.
    if (policy.trust) {
      const trust = stepTrust(step, workflow, policy.trust.contract, policy.trust.claims);
      hooks.onEvent("trust_decision", { decision: trust.decision, risk: trust.risk, reasons: trust.reasons, actionClass: trust.actionClass }, step.id, `Trust: ${trust.decision} (${trust.actionClass})`);
      if (trust.decision === "stop") {
        hooks.onEvent("run_abandoned", { reason: "conflicting sources", details: trust.reasons }, step.id, trust.reasons[0]);
        hooks.onStep?.(step, "failed");
        return { outcome: "abandoned", requirementsMet: [], regroundings, decisions, failedStepId: step.id, error: trust.reasons[0] };
      }
      if (trust.decision === "guide" && opts.actor === "agent" && !policy.steps) {
        const cls = trust.actionClass;
        if (policyFor(policy.trust.contract, cls) === "never") {
          hooks.onEvent("run_abandoned", { reason: "contract forbids autonomy", actionClass: cls }, step.id, `The Autonomy Contract never lets Synforma perform ${cls} actions`);
          hooks.onStep?.(step, "failed");
          return { outcome: "abandoned", requirementsMet: [], regroundings, decisions, failedStepId: step.id, error: "Autonomy Contract: never" };
        }
      }
    }

    for (const raw of [...carriedHere, ...step.actions]) {
      let action: Action = { ...raw };
      const ctx: ClickContext = { planned: raw, commit: false, approvals: policy.approved ? [policy.approved] : [], alertsBefore: page.alerts, decided: false };
      if (routineOnly && isRequirementAction(action)) {
        const rid = requirementIdOfAction(action);
        const req = requirements.find((r) => r.id === rid);
        if (req?.judgment) {
          hooks.onEvent("note", { skippedJudgment: action.targetName, requirementId: rid }, step.id, `Left "${action.targetName}" for you (needs judgment)`);
          continue;
        }
      }
      if (routineOnly && step.commit && isCommitAction(action, step)) {
        hooks.onEvent("note", { stoppedBeforeCommit: action.label }, step.id, `Stopped before "${action.targetName}" — your approval is needed to commit`);
        hooks.onStep?.(step, "completed");
        return { outcome: "completed", requirementsMet: [], regroundings, decisions };
      }
      // Substitute the concrete entry URL for pattern routes.
      if (action.kind === "navigate" && action.url) {
        const pattern = generalizeRoute(action.url);
        if (pattern !== action.url && context.entryUrl && generalizeRoute(context.entryUrl) === pattern) action = { ...action, url: context.entryUrl, label: `${action.label} (${context.entryUrl})` };
        else if (pattern !== action.url && context.entryUrl && step.index === 0) action = { ...action, url: context.entryUrl, label: `${action.label} (${context.entryUrl})` };
      }
      if (action.kind === "expand" && !caps.expand) {
        hooks.onEvent("hesitation", { simulated: true, reason: `did not find "${action.targetName}"` }, step.id, `Could not see "${action.targetName}"`);
        continue;
      }
      // Resolve templated values against the live field.
      if (action.kind === "type" || action.kind === "select" || action.kind === "check") {
        let field = findField(page, action, caps, requirements);
        if (!field && caps.synonyms) {
          field = await decideField(page, action, step);
          ctx.decided = Boolean(field);
        }
        if (!field && caps.expand && caps.synonyms) {
          // A vendor update may have moved the field behind a tab or a disclosure: open the one whose name matches the field or the step.
          const byName = revealCandidate(page, [action.targetName ?? "", step.title]);
          // Try the best-named opener first, then the few remaining closed tabs (tabs are reversible and never commit).
          const openers = [byName, ...page.actions.filter((a) => a.role === "tab" && a.expanded !== true && !a.disabled && a.key !== byName?.key)].filter((a): a is SemanticElement => Boolean(a)).slice(0, 5);
          for (const opener of openers) {
            const opened = await perform({ kind: "click", target: opener.key, targetName: opener.name, targetRole: opener.role, targetCommit: false, label: `Open ${opener.role === "tab" ? "tab" : "section"} ${opener.name}` }, step);
            if (!opened.ok || !opened.page) continue;
            page = opened.page;
            field = findField(page, action, caps, requirements);
            if (field) {
              hooks.onEvent("action_regrounded", { from: action.targetName, to: field.key, toName: field.name, change: { type: "ui_element_moved", screen: step.route ?? null, affectedStep: step.id, detectedAt: Date.now(), risk: "low", via: opener.name } }, step.id, `Found "${action.targetName}" behind "${opener.name}"`);
              break;
            }
            field = await decideField(page, action, step, opener.name);
            if (field) {
              ctx.decided = true;
              break;
            }
          }
        }
        if (!field && caps.expand && caps.synonyms && steps.some((x) => x.index > step.index && x.route === step.route)) {
          // Not on this screen and the form continues: look for it on the next screens before giving up.
          carried.push({ action: raw, route: step.route });
          hooks.onEvent("note", { deferred: action.targetName, reason: "not on this screen" }, step.id, `"${action.targetName}" is not on this screen; Synforma will look for it on the next screens of this form`);
          continue;
        }
        if (!field) {
          if (!caps.expand || !caps.synonyms) {
            hooks.onEvent("hesitation", { simulated: true, reason: `field "${action.targetName}" not visible` }, step.id, `Could not find "${action.targetName}"`);
            if (isRequirementAction(action)) {
              // A less capable user gives up on hidden requirement fields.
              hooks.onEvent("action_failed", { action: action.label, reason: "not visible" }, step.id, `Skipped "${action.targetName}"`);
              continue;
            }
          }
        }
        const isOptional = field ? !field.required : false;
        if (isOptional && !caps.fillOptional && !isRequirementAction(action)) continue;
        if (isOptional && !caps.fillOptional && isRequirementAction(action) && Math.random() < 0.5) {
          hooks.onEvent("note", { skipped: action.targetName, simulated: true }, step.id, `Skipped optional-looking field "${action.targetName}"`);
          continue;
        }
        const value = resolveValue(action, requirements, context, field ?? undefined);
        action = { ...action, value, target: field?.key ?? action.target };
        collected[action.targetName ?? action.target ?? action.label] = value;
      }
      // Decided on the planned action: re-grounding below may change its name, not its place in the step.
      ctx.commit = step.commit && isCommitAction(action, step);
      // A shorter wizard: the screen already holds the commit control and no forward control, so this "Next" has nothing to do.
      if (action.kind === "click" && WIZARD_NAV_RE.test(action.targetName ?? "") && !page.actions.some((a) => WIZARD_NAV_RE.test(a.name) && !a.disabled) && page.actions.some((a) => a.commit && !a.disabled && a.role === "button")) {
        hooks.onEvent("note", { skippedNavigation: action.targetName, reason: "commit control already on screen" }, step.id, `"${action.targetName}" is no longer needed here: the commit control is already on this screen`);
        continue;
      }
      await openMenuFor(action, step, ctx);
      if (opts.decider && (action.kind === "click" || action.kind === "expand") && action.targetName) {
        // The rules would re-ground this control by its role alone (no word of the old name, no hint, no acronym): a
        // guess. The decision model is asked first; its confident choice replaces the guess, anything else leaves it.
        const located = driver.locate?.(action);
        if (located?.regrounded && !groundedByEvidence(located.reasons)) {
          const control = await decideControl(driver.snapshot().page, action, step, "guess");
          if (control) {
            action = { ...action, target: control.key, targetName: control.name, targetRole: control.role };
            ctx.decided = true;
          }
        }
      }
      ctx.alertsBefore = driver.snapshot().page.alerts;
      let { r, stop } = await attempt(action, step, ctx);
      if (stop) return stop;
      if (!r.ok && !caps.synonyms) {
        hooks.onEvent("hesitation", { simulated: true, reason: r.error }, step.id, r.error);
      }
      if (!r.ok) {
        // One retry after settling (menus, transitions).
        await driver.waitForSettle(600);
        driver.snapshot();
        ({ r, stop } = await attempt(action, step, ctx));
        if (stop) return stop;
      }
      if (!r.ok && isActivation(action) && NOT_FOUND_RE.test(r.error ?? "")) {
        // The rules could not ground the control: the decision model's turn, among the screen's controls of the same kind.
        const control = await decideControl(driver.snapshot().page, action, step);
        if (control) {
          action = { ...action, target: control.key, targetName: control.name, targetRole: control.role };
          ctx.decided = true;
          ({ r, stop } = await attempt(action, step, ctx));
          if (stop) return stop;
        }
      }
      if (!r.ok && action.targetRole === "menuitem" && driver.snapshot().page.actions.some((a) => a.role === "menuitem")) {
        // Leave no menu open behind a failure: it would hide the rest of the screen from the next action.
        await perform({ kind: "press", value: "Escape", label: "Close menu" }, step);
      }
      if (!r.ok && action.kind === "click" && WIZARD_NAV_RE.test(action.targetName ?? "") && page.actions.some((a) => a.commit && !a.disabled)) {
        // The wizard got shorter: this screen already holds the commit control, so the missing "Next" is not needed.
        hooks.onEvent("note", { skippedNavigation: action.targetName, reason: "commit control already on screen" }, step.id, `"${action.targetName}" is no longer needed here: the commit control is already on this screen`);
        continue;
      }
      if (!r.ok) {
        // An action that never reached a control has no ledger entry yet: one says that it failed.
        if (!reachedAControl(r)) record(action, step, ctx, r, driver.snapshot().page, null);
        hooks.onEvent("action_failed", { action: action.label, error: r.error }, step.id, r.error);
        if (isEssential(action, step)) {
          hooks.onEvent("run_failed", { stepId: step.id, error: r.error }, step.id);
          hooks.onStep?.(step, "failed");
          return { outcome: "failed", requirementsMet: [], regroundings, decisions, failedStepId: step.id, error: r.error };
        }
        continue;
      }
      page = r.page ?? driver.snapshot().page;

      // Validation after the commit itself (an unticked acknowledgement, a field the review step still wants): repair once and commit again.
      if (action.kind === "click" && page.alerts.length && ctx.commit && caps.fixValidation) {
        hooks.onEvent("validation_error", { alerts: page.alerts, atCommit: true }, step.id, page.alerts.join(" / "));
        let fixed = false;
        for (const cb of page.fields.filter((f) => f.role === "checkbox" && !f.checked && (f.invalid || CONSENT_RE.test(f.name)))) {
          const c = await perform({ kind: "check", target: cb.key, targetName: cb.name, targetRole: "checkbox", value: "true", label: `Confirm "${cb.name}"` }, step);
          fixed = fixed || c.ok;
        }
        page = driver.snapshot().page;
        fixed = (await repairValidation(page, step, requirements, context, perform)) || fixed;
        if (fixed) {
          const again = await attempt(action, step, ctx);
          if (again.stop) return again.stop;
          page = again.r.page ?? driver.snapshot().page;
        }
      }
      // Validation feedback after a click that did not move us on.
      if (action.kind === "click" && page.alerts.length && !step.commit) {
        hooks.onEvent("validation_error", { alerts: page.alerts }, step.id, page.alerts.join(" / "));
        if (caps.fixValidation) {
          const fixed = await repairValidation(page, step, requirements, context, perform);
          if (fixed) {
            const again = await attempt(action, step, ctx);
            if (again.stop) return again.stop;
            page = again.r.page ?? driver.snapshot().page;
          }
        } else {
          hooks.onEvent("run_abandoned", { reason: "validation", alerts: page.alerts, simulated: true }, step.id);
          hooks.onStep?.(step, "failed");
          return { outcome: "abandoned", requirementsMet: [], regroundings, decisions, failedStepId: step.id, error: page.alerts[0] };
        }
      }
      await sleep(40);
    }
    // A form that jumped back to an earlier screen (a late validation) leaves the next step on the wrong screen: move forward until the step's own screen is back.
    // Only a screen that belongs to a known step before the target (a jump back, or a step the policy skipped) is moved through; a screen that matches no known step is a renamed heading and is left alone.
    if (!step.commit && step.anchor?.heading) {
      for (let i = 0; i < 6; i++) {
        const now = driver.snapshot().page;
        const nextStep = steps[steps.indexOf(step) + 1];
        const target = nextStep?.anchor?.heading;
        if (!target || anchorMatches({ heading: target }, now.url, now.heading, now.headings, now.dialogs)) break;
        // A known screen before the target (this step's own, an earlier one, or one the policy skipped) is moved through.
        const onKnownEarlierScreen = workflow.steps.some((s) => s.route === step.route && s.anchor?.heading && (!nextStep || s.index < nextStep.index) && anchorMatches({ heading: s.anchor.heading }, now.url, now.heading, now.headings, now.dialogs));
        if (!onKnownEarlierScreen) break;
        const fwd = now.actions.find((a) => a.role === "button" && WIZARD_NAV_RE.test(a.name) && !a.disabled && !a.commit);
        if (!fwd) break;
        const r = await perform({ kind: "click", target: fwd.key, targetName: fwd.name, targetRole: "button", targetCommit: false, label: `Move forward (${fwd.name})` }, step);
        if (!r.ok) break;
        if (r.page?.alerts.length) {
          const fixed = await repairValidation(r.page, step, requirements, context, perform);
          if (!fixed) break;
        }
      }
    }
    hooks.onEvent("step_completed", { title: step.title }, step.id, step.title);
    hooks.onStep?.(step, "completed");
  }

  if (policy.steps) {
    return { outcome: "completed", requirementsMet: [], regroundings, decisions };
  }

  // Outcome verification on the resulting screen.
  await driver.waitForSettle(2000);
  const finalPage = driver.snapshot().page;
  const requirementsMet = verifyRequirements(finalPage, requirements);
  const outcomeUrl = finalPage.url;
  const commitRoute = [...steps].reverse().find((s) => s.commit)?.route ?? null;
  const finalRoute = generalizeRoute(finalPage.url);
  const leftTheForm = commitRoute ? finalRoute !== commitRoute : true;
  const successText = [...finalPage.alerts, finalPage.heading, ...finalPage.headings].join(" ");
  const onOutcome =
    (workflow.outcomeRoutePattern ? finalRoute === workflow.outcomeRoutePattern : false) ||
    (leftTheForm && finalPage.definitions.length >= 3) ||
    (leftTheForm && /\b(created|issued|submitted|saved|sent|approved|completed|success)/i.test(successText));
  hooks.onEvent("outcome_verified", { url: outcomeUrl, onOutcomeScreen: onOutcome, requirementsMet, labels: finalPage.definitions.slice(0, 24).map((d) => d.label) }, undefined, `Outcome screen ${onOutcome ? "reached" : "not recognized"}; ${requirementsMet.length}/${requirements.length} requirements verified`);
  if (!onOutcome) {
    hooks.onEvent("run_failed", { reason: "outcome screen not reached", url: outcomeUrl });
    return { outcome: "failed", requirementsMet, regroundings, decisions, error: "Outcome screen not reached", outcomeUrl };
  }
  hooks.onEvent("run_completed", { requirementsMet, outcomeUrl, decisions });
  return { outcome: "completed", requirementsMet, regroundings, decisions, outcomeUrl };
}

function isRequirementAction(a: Action): boolean {
  return Boolean(a.value && a.value.startsWith("{{req:"));
}

export function requirementIdOfAction(a: Action): string | null {
  const m = /^\{\{req:(\w+)(?::date)?\}\}$/.exec(a.value ?? "");
  return m ? m[1] : null;
}

function isCommitAction(a: Action, step: WorkflowStep): boolean {
  if (a.kind !== "click") return false;
  // The planner's flag names the commit. Without one (an older or hand-written step) it is the last click, or the control
  // the step is anchored on; a demonstrated step is anchored on its first control, which may only acknowledge a dialog.
  if (step.actions.some((x) => x.kind === "click" && x.targetCommit)) return Boolean(a.targetCommit);
  const last = [...step.actions].reverse().find((x) => x.kind === "click");
  return (last !== undefined && last.label === a.label) || (a.targetName ?? "") === (step.anchor.elementName ?? "");
}

function isEssential(a: Action, step: WorkflowStep): boolean {
  if (a.kind === "navigate") return true;
  if (a.kind === "click" && (step.commit || /next|continue|proceed|→/i.test(a.label))) return true;
  if (a.kind === "click" && step.actions.filter((x) => x.kind === "click").length <= 2) return true;
  return false;
}

const WIZARD_NAV_RE = /^(next|continue|proceed)\b/i;

/** A closed tab or collapsed section whose name matches one of the hints; used to find a field a vendor update moved. */
function revealCandidate(page: PageModel, hints: string[]): SemanticElement | null {
  const openers = page.actions.filter((a) => !a.commit && !a.disabled && ((a.role === "tab" && a.expanded !== true) || (a.role === "button" && a.expanded === false)));
  let best: { el: SemanticElement; score: number } | null = null;
  for (const el of openers) {
    for (const hint of hints) {
      if (!hint) continue;
      const score = similarity(el.name, hint);
      if (score > 0.45 && (!best || score > best.score)) best = { el, score };
    }
  }
  return best?.el ?? null;
}

function findField(page: PageModel, action: Action, caps: RunCapabilities, requirements: Requirement[] = []): SemanticElement | null {
  if (action.target) {
    const exact = page.fields.find((f) => f.key === action.target);
    if (exact) return exact;
  }
  if (!action.targetName) return null;
  if (!caps.synonyms) {
    const plain = page.fields.find((f) => f.name.toLowerCase() === action.targetName!.toLowerCase());
    return plain ?? null;
  }
  // The requirement's own wording is evidence too: a renamed field keeps options or help text that still say what it holds.
  const reqText = requirements.find((r) => r.id === requirementIdOfAction(action))?.text;
  const hints = [...(action.value && !action.value.startsWith("{{") ? [action.value] : []), ...(reqText ? [reqText] : [])];
  const hit = ground({ name: action.targetName, role: action.targetRole, kind: "field", hints: hints.length ? hints : undefined }, page);
  if (!hit || !recognisablyTheSameField(hit)) return null;
  return hit.element;
}

/**
 * A field the vendor renamed still resembles its old self: a similar name, the same acronym, or options, help text
 * and requirement wording that overlap. A candidate that only shares a generic word with the old name (and a
 * role) is another field; treating it as "not here" lets the fill defer to a later screen instead of landing wrong.
 */
function recognisablyTheSameField(hit: GroundingCandidate): boolean {
  return hit.reasons.some((reason) => {
    if (reason === "exact semantic key" || reason === "same name" || reason === "acronym of the old name" || reason === "hint overlap" || reason === "description/options overlap") return true;
    const similar = /^name similar \((\d+)%\)/.exec(reason);
    return Boolean(similar && Number(similar[1]) >= 50);
  });
}

async function repairValidation(
  page: PageModel,
  step: WorkflowStep,
  requirements: Requirement[],
  context: Record<string, string>,
  perform: (a: Action, s: WorkflowStep) => Promise<ActionResult>,
): Promise<boolean> {
  let fixedAny = false;
  const invalid = page.fields.filter((f) => f.invalid);
  for (const f of invalid) {
    if (f.role === "checkbox" || f.role === "switch") {
      const c = await perform({ kind: "check", target: f.key, targetName: f.name, targetRole: f.role, value: "true", label: `Confirm "${f.name}"` }, step);
      fixedAny = fixedAny || c.ok;
      continue;
    }
    let value = "";
    const alertText = page.alerts.join(" ");
    if (/already exists|already taken|already in use|must be unique|is taken|duplicate name/i.test(alertText) && f.value) {
      // A name the application already has: keep the person's wording, add a counter in the name's own style
      // (snake_case keeps underscores, spaced names get a space, a single word gets the digits appended).
      const m = /^(.*?)(?:[_ -]?(\d+))?$/.exec(f.value);
      const base = m ? m[1] : f.value;
      const n = m && m[2] ? Number(m[2]) + 1 : 2;
      const separator = /_/.test(base) ? "_" : /\s/.test(base) ? " " : "";
      value = `${base}${separator}${n}`;
    } else if (/yyyy-mm-dd|date/i.test(alertText) || /date/i.test(f.name)) {
      const d = new Date();
      d.setDate(d.getDate() + 7);
      value = d.toISOString().slice(0, 10);
    } else if (f.options?.length) {
      value = f.options.find((o) => !/^(select|choose|--|unknown)/i.test(o)) ?? "";
    } else if (f.inputType === "number") value = context.amount ?? "48000";
    else value = resolveValue({ kind: "type", value: `{{field:${f.key}}}`, label: "" }, requirements, context, f);
    if (!value) continue;
    const r = await perform({ kind: f.role === "combobox" ? "select" : "type", target: f.key, targetName: f.name, targetRole: f.role, value, label: `Repair ${f.name}` }, step);
    fixedAny = fixedAny || r.ok;
  }
  return fixedAny;
}

/** Check each requirement against the labels/values shown on the outcome screen. */
export function verifyRequirements(page: PageModel, requirements: Requirement[]): string[] {
  const met: string[] = [];
  for (const r of requirements) {
    if (r.kind !== "field") continue;
    const hint = r.expectation?.fieldHint ?? r.text;
    let best: { label: string; value: string; score: number } | null = null;
    for (const d of page.definitions) {
      const s = similarity(hint, d.label) + (r.expectation?.acceptedValues?.some((v) => d.value.toLowerCase().includes(v.toLowerCase())) ? 0.4 : 0);
      if (!best || s > best.score) best = { ...d, score: s };
    }
    if (!best || best.score < 0.25) continue;
    const value = best.value.trim();
    if (!value || /^(—|-|none|n\/a|unknown)$/i.test(value) && !(r.expectation?.acceptedValues ?? []).some((v) => v.toLowerCase() === value.toLowerCase())) continue;
    const rejected = (r.expectation?.rejectedValues ?? []).map((x) => x.toLowerCase());
    if (rejected.includes(value.toLowerCase())) continue;
    const accepted = r.expectation?.acceptedValues ?? [];
    if (accepted.length && !accepted.some((v) => value.toLowerCase().includes(v.toLowerCase()))) {
      // Accepted values may describe a related field (e.g. competitors "None identified"); allow non-empty values for list-like requirements.
      if (!/competitor|alternative/i.test(r.text)) continue;
    }
    if (r.expectation?.withinDays) {
      const dateMatch = /(\d{4}-\d{2}-\d{2})/.exec(value) ?? /(\d{4}-\d{2}-\d{2})/.exec(page.definitions.find((d) => /date/i.test(d.label) && similarity(hint, d.label) > 0.2)?.value ?? "");
      if (!dateMatch) continue;
      const days = (new Date(dateMatch[1]).getTime() - Date.now()) / 86_400_000;
      if (days > r.expectation.withinDays || days < -1) continue;
    }
    if (r.expectation?.atMostDays) {
      // A capped duration must state a number of days at or under the cap; "Indefinite" or a bare label does not count.
      const daysMatch = /(\d+)\s*days?\b/i.exec(value);
      if (!daysMatch || Number(daysMatch[1]) > r.expectation.atMostDays) continue;
    }
    met.push(r.id);
  }
  return met;
}
