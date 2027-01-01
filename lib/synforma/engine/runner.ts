import type { IframeDriver, Located } from "../interaction/driver";
import { ground, groundedByEvidence, onPlannedSide, roleCompatible, type GroundingCandidate } from "../interaction/grounding";
import { ACCEPT_PROBABILITY, type Decider } from "../decisions/types";
import { generalizeRoute } from "../interaction/snapshot";
import { classifyControl, explainVerdict, isFormStep, readControl, stepOf } from "../interaction/vocabulary";
import { similarity, tokenize } from "../interaction/text";
import { anchorMatches, asksForJudgment, carriesWordsOf, CONSENT_RE, contextValueFor, isStatement, judgmentAnsweredBy, resolveValueFrom } from "../planner/heuristic";
import { FULL_CAPABILITIES, type RunCapabilities } from "../planner/types";
import type {
  Action,
  ActionClass,
  ActionResult,
  ApprovalBox,
  ApprovalDecision,
  ApprovalField,
  ApprovalRequest,
  AutonomyContract,
  Claim,
  ControlIdentity,
  JudgmentAnswer,
  JudgmentRequest,
  LedgerEntry,
  LeftJudgment,
  PageModel,
  PlannerKind,
  Requirement,
  RunActor,
  RunEventType,
  RunOutcome,
  SemanticElement,
  ValueSource,
  Workflow,
  WorkflowStep,
} from "../types";
import { asField, besides, choiceKey, choicesOf, choosesValue, isAcceptedValue, type Choice } from "./choices";
import { byPerson, CHOOSE, hasTwins, holds, holdsChoice, JUDGMENT_STOP, LEFT, locked, namesField, offeredOptions, personEntries, personEntryFor, PersonValues, requirementNumber, reviewSays, routineContext, statementText, shownFor, storedPayload, submittedText, undecidedText, usableAnswer, withoutAddresses, withoutParameters, wordsOf } from "./judgment";
import { backOnForm, fieldValue, keptFormOpen, makeLedgerEntry, performedControls, saysDone } from "./ledger";
import { stepHeadingOf } from "./demonstration";
import { AT_ONCE, classifyAction, classifyEntry, evidenceFor, policyFor, sameControlName, stepTrust } from "./trust";

/**
 * Runner — executes a workflow in Act mode (whole workflow) or Assist mode
 * (a single step), through the Universal Interaction Layer.
 *
 * Trust properties:
 *  - commit steps always request approval before the committing action
 *  - so does any other click whose live target is consequential or unknown (class C); a class the contract forbids is
 *    never performed
 *  - every click is judged on the live control in the moment before it is made; an approval counts for one control
 *  - an entry outside a form takes effect at once, so it is judged and approved like a click
 *  - nothing in a dialog is clicked as routine, and with approvals off a run ends in front of a control that agrees to
 *    something: nobody agrees for a person
 *  - a judgment field takes a person's value for that very field and nothing else; the live field decides whether it is
 *    one, in the moment before anything is entered, whoever asks and in every scope. Without a value it is asked about
 *    once, or left
 *  - an agent running a whole workflow submits only when every judgment field it met was answered for this run and still
 *    holds that answer; nobody reads a value to conclude that somebody decided it
 *  - on every form an agent enters only what the plan binds to a requirement nobody flagged, and only in the field it has
 *    just found for it; every other field the form requires or the plan fills is the person's, whatever it is called. No
 *    name, no heading and no wording lets a value in
 *  - every screen of the form the run was on is read before it leaves it, however it leaves it: what was not asked about
 *    there is not submitted in silence
 *  - a person's answers stand until the last commit of the plan; before every consequential click they are read again. The
 *    approval shows what the form holds then, and an answer to a judgment field that nothing shows any more ends the run
 *  - what a person decided leaves the runner in the approval request and in the ledger, never in an event
 *  - every action is reported (audit)
 *  - semantic re-grounding is reported (self-healing)
 */

export interface RunnerHooks {
  onEvent: (type: RunEventType, data?: Record<string, unknown>, stepId?: string, message?: string) => void;
  requestApproval: (req: Omit<ApprovalRequest, "id" | "runId" | "requestedAt">) => Promise<ApprovalDecision>;
  /**
   * Puts the open judgment fields to the person: all that are on the screen at that moment, each of them once in a run.
   * Omitted → they are left. Never called in the routine scope or for a simulated person.
   */
  requestJudgment?: (req: JudgmentRequest) => Promise<JudgmentAnswer>;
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
 *           "routine" → routine actions only: judgment fields are left for the person, whoever wrote what in the
 *                       context, and the run stops in front of the commit control ("Get It Done")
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
  /** What the person saw when they approved it: an approval counts for the values it showed. */
  approvedValues?: ShownValues;
  /** Names of the boxes the person ticked in that approval: this run ticks them, and no other. */
  ticked?: string[];
  /** Names of the fields an earlier run left to the person. Given (even empty), this run enters nothing in any judgment field: the person may have filled them. */
  leave?: string[];
  trust?: { contract?: AutonomyContract; claims: Claim[] };
}

/** The values of an approval that was asked for outside a run, and what the screen said under each of them then. */
export interface ShownValues {
  fields: ApprovalField[];
  read: Record<string, string>;
}

export const DEFAULT_POLICY: RunPolicy = { commits: "ask", scope: "all" };

/** Who and what a ledger entry is attributed to. Without it, no ledger entries are written. */
export interface LedgerProvenance {
  runId: string;
  programId: string;
  intent?: string;
  /** Who decided the actions of the plan. What a person gave for a judgment field is always recorded as a person's. */
  decidedBy?: PlannerKind | "rule";
}

export interface RunnerOptions {
  driver: IframeDriver;
  workflow: Workflow;
  requirements: Requirement[];
  context: Record<string, string>;
  /** The keys of `context` a person wrote. Only these can answer a judgment field; omitted → nobody wrote anything. */
  personKeys?: readonly string[];
  /** "synthetic" plays a person, judgment included. No other actor makes up a judgment value. */
  actor: RunActor;
  hooks: RunnerHooks;
  policy?: Partial<RunPolicy>;
  capabilities?: RunCapabilities;
  signal?: AbortSignal;
  ledger?: LedgerProvenance;
  /** A decision model consulted when the lexical rules are unsure which field is which; omitted → rules only. */
  decider?: Decider;
  /** What Synforma entered in this form before this run (the earlier calls of one guided run): a value it still holds comes from where it came from then. */
  earlier?: readonly LedgerEntry[];
  /** What keeps a person's values out of events. Given, the run adds to it what the person decides, for everything the caller stores afterwards. */
  values?: PersonValues;
}

export interface RunnerResult {
  outcome: RunOutcome;
  requirementsMet: string[];
  regroundings: number;
  /** Decision-model questions asked during the run, and how many answers the runner acted on. */
  decisions: { asked: number; accepted: number };
  failedStepId?: string;
  error?: string;
  /** The error without the sentence about what was performed, where it has one. */
  reason?: string;
  /** Consequential controls the run activated, by their live names, read from its own ledger entries. Empty: nothing was submitted. */
  consequential: { name: string; keptFormOpen: boolean; /** An entry outside a form, and not a click. */ entered?: boolean }[];
  /** The values the run entered in the form that is still open or found in it, with their sources, except what a person decided in this run. */
  entered?: ApprovalField[];
  /** A message with which the application reported that something was done, when the run activated nothing it knows to submit. */
  said?: string;
  /** Fields that are a person's and have no answer, and why. */
  leftForYou?: LeftJudgment[];
  /** A run that stopped before the commit: fields that hold something nobody decided, for the approval that is asked for after it. */
  undecided?: ApprovalRequest["undecided"];
  /** The same: the boxes of the commit screen the person ticks in that approval. */
  boxes?: ApprovalBox[];
  /** A run that stopped before the commit: judgment requirements no field answers, for the approval that is asked for after it. */
  statements?: ApprovalRequest["statements"];
  outcomeUrl?: string;
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** How often the gate is asked again within one attempt because the control changed before the click. */
const MAX_GATE_ROUNDS = 3;
const NOT_FOUND_RE = /could not find an element/i;
const isActivation = (a: Action) => a.kind === "click" || a.kind === "expand";
/** Any key but Escape does whatever the focused control does: Enter submits a form. */
const isKeyPress = (a: Action) => a.kind === "press" && isGated(classifyAction(a));
const isFill = (a: Action) => a.kind === "type" || a.kind === "select" || a.kind === "check";
const FIELD_ROLES = new Set(["textbox", "textarea", "combobox", "checkbox", "radio", "switch"]);
const isEmpty = (f: SemanticElement) => (f.options ? !holdsChoice(f) : !f.value && !f.checked);
/** Whether a field nobody is asked about holds something, also where the application has disabled every choice. */
const holdsSomething = (f: SemanticElement) => Boolean(f.checked || (f.value && (!f.options || holdsChoice(f, offeredOptions({ ...f, disabledOptions: undefined })))));
/** A field whose value is one of several: a list, radio buttons, a box, a switch. */
const isChoice = (f: SemanticElement) => Boolean(f.options) || f.checked !== undefined || f.role === "checkbox" || f.role === "switch" || f.role === "radio" || f.role === "combobox";
const isGated = (cls: ActionClass) => cls === "C_consequential_write" || cls === "D_external_or_destructive";
/** The group of a box, as the snapshot writes it in front of its description. */
const groupOf = (f: SemanticElement) => f.description?.split(" · ")[0];
const reachedAControl = (r: ActionResult) => !r.refused && !NOT_FOUND_RE.test(r.error ?? "");

/** What the runner knows about the planned action behind a click, across its retries. */
interface ClickContext {
  /** The live control the gate has just let through. Right before the click it must still be that one. */
  passed?: ControlIdentity;
  /** The values the person saw in the last approval request, by field. */
  shown?: Map<string, string>;
  /** Those of them that stood on the screen then. */
  visible?: Set<string>;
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
  /** Where the value of a fill comes from; made up by the rules when nothing says otherwise. */
  source?: ValueSource;
  /** The field the runner has just found for this fill. Nothing else may receive its value. */
  field?: FieldId;
  /** Requirements the person has stated, by approving, to have judged. */
  stated?: string[];
  /** This entry puts a person's answer into the field it was given for; `from` is what a choice built from tabs or buttons held before. */
  person?: { field: MetField; value: string; /** They wrote it in the work context. */ written?: boolean; choice?: { key: string; from: string } };
  /** The write guard refused: the live target is a field of the person's. */
  guarded?: boolean;
  /** It refused because the field that was found is no longer there. */
  gone?: boolean;
}

interface Verdict extends ControlIdentity {
  why: string;
  /** What the dialog around the control says. */
  dialogText?: string;
  /** It agrees to something, which only a person can do. */
  agrees?: boolean;
  /** It sits in a dialog in front of the form and is not the plan's commit: an answer to the dialog, which a person gives. */
  answers?: boolean;
  model?: SemanticElement;
}

/** A judgment field of this run, from the moment the plan or the screen brings it up. */
interface MetField {
  name: string;
  /** Generalised route, key and section tell two fields of one name apart. Without a key it has not been found. */
  route?: string;
  key?: string;
  section?: string;
  /** As last seen, and on which screen of the run. */
  live?: SemanticElement;
  screen?: number;
  planned?: Action;
  requirements: Requirement[];
  /** Nothing about the field asks for a judgment. It is the person's because the plan binds no requirement to it. */
  plain?: boolean;
  /**
   * open: not decided yet · answered: a person gave the value · left: for the person to enter · missing: not on the form ·
   * later: expected on a later screen · fixed: the form does not let anyone change it · boxed: a box of the commit screen,
   * for the person to tick in the approval · declined: they saw it there and did not tick it
   */
  state: "open" | "answered" | "left" | "missing" | "later" | "fixed" | "boxed" | "declined";
  why: string;
  answer?: string;
  /** What the screen repeated before the answer was entered; that is another record's. */
  shownBefore: PageModel["definitions"];
  /** The boxes of its group. */
  members?: string[];
  /** Its screen has been saved and left for another address: a field there is not this one, whatever it holds. */
  saved?: boolean;
  /** Where the last look before a click read the answer back: on the screen of the click, or behind a tab or a step back. */
  readBack?: "here" | "elsewhere";
}

/** A value the run entered in the form that is open. */
type Entered = Omit<ApprovalField, "label"> & {
  id: string;
  route: string;
  /** Where it was entered: how often the run had moved on by then, and what that screen is called. */
  screen: number;
  on: string;
  met?: MetField;
  /** The fill it came from, and the field as it was then. */
  planned?: Action;
  field: SemanticElement;
  /** The plan entered it for a requirement nobody flagged. */
  bound?: boolean;
  /** The form held it when the run first saw the field, and the run left it alone. */
  kept?: boolean;
};

/** A field the form requires, or that may answer a flagged requirement, and that has no value from anybody yet. */
interface Waiting {
  field: SemanticElement;
  on: PageModel;
  screen: number;
  /** How many clicks had been made when it was last seen. */
  clicks: number;
}

const UNFOUND = "not found on the form";
const NOT_REACHED = "not yet reached";
const UNDECIDED = "not decided yet";
const CHANGED = "it no longer holds your answer";
const OTHERWISE = "the screen shows something else than your answer";
const MOVED_ON = "the form moved on before Synforma could ask about it";
const UNTICKED = "you did not tick it";
const AGREEMENT = "it agrees to something, and that is yours to say";
const PASSED = "on a screen the run passed; nobody was asked about it";
const UNCONFIRMED = "Synforma cannot see whether the form still holds your answer, so you finish this step";
const FIXED = "the form does not let it be changed";
const TWINS = "two of its choices have the same name";

/** What tells one field from another, wherever it was noted. */
interface FieldId {
  key?: string;
  name: string;
  section?: string;
  role?: SemanticElement["role"];
}
const idOf = (f: SemanticElement): FieldId => ({ key: f.key, name: f.name, section: f.region, role: f.role });

/** A field's name without what a form adds to it: "(required)", "*". "(1 of 2)" stays: it tells two fields apart. */
const plainName = (name = "") => wordsOf(name.replace(/\((required|optional)\)|\*/gi, " ")).join(" ");
/** A section also counts what is complete in it: "Qualification (1 of 1 complete)". */
const plainSection = (name = "") => plainName(name.replace(/\(([^)]*\d+ (of|\/) \d+[^)]*|complete[d]?)\)|\b\d+ (of|\/) \d+( completed?)?\b|\b\d+ ?%/gi, " "));

const isExactly = (a: FieldId, f: SemanticElement) => a.key === f.key && a.name === f.name && (a.section ?? "") === (f.region ?? "");
/** `here`: the run has not moved on since, so a field that gained or lost its section is still that field. */
const isAlike = (a: FieldId, f: SemanticElement, here: boolean) =>
  (!a.role || a.role === f.role) && plainName(a.name) === plainName(f.name) && (plainSection(a.section) === plainSection(f.region) || (here && (!a.section || !f.region)));
/**
 * The field among these that is this one. A form that is filled changes around its fields: a section counts what is
 * complete, a label loses its "(required)". So where the exact field is gone, the only one like it is that field.
 */
function sameField(a: FieldId, fields: SemanticElement[], here: boolean): SemanticElement | undefined {
  const exact = fields.find((f) => isExactly(a, f));
  if (exact) return exact;
  const alike = fields.filter((f) => isAlike(a, f, here));
  return alike.length === 1 ? alike[0] : undefined;
}
/** What a screen is called, for somebody who has left it. */
const screenName = (page: PageModel) => stepHeadingOf(page) ?? (page.heading || generalizeRoute(page.url));

const identityOf = ({ key, name, role, dialog, dialogText, region, url, actionClass }: ControlIdentity): ControlIdentity => ({ key, name, role, dialog, ...(dialogText ? { dialogText } : {}), region, url, actionClass });

/** An approval covers a click when the live control is the one it was given for and is no worse than it was then (the classes sort A to D). */
function approvalCovers(approved: ControlIdentity, live: ControlIdentity): boolean {
  return approved.key === live.key && approved.name === live.name && approved.role === live.role && approved.dialog === live.dialog && approved.dialogText === live.dialogText && approved.region === live.region && approved.url === live.url && approved.actionClass >= live.actionClass;
}

/**
 * The class of a click, judged on the live control it lands on rather than on the one the plan remembers: a vendor
 * update can put "Delete" where "Details" was. What makes an unknown name routine is disclosure semantics on that
 * control, or evidence discovery saw on that very control (`evidenceFor`); never a rename, a shared word or the
 * decision model's choice. An entry is judged by where its field stands now.
 */
function verdictOn(located: Located, action: Action, ctx: ClickContext | undefined, url: string): Verdict {
  const m = located.model;
  const { dialogText } = located;
  const identity = { key: m.key, name: m.name, role: m.role, dialog: m.dialogName, ...(dialogText ? { dialogText } : {}), region: m.region, url, model: m };
  if (isFill(action)) return { ...identity, ...classifyEntry(m) };
  const planned = ctx?.planned ?? action;
  const route = generalizeRoute(url);
  const discloses = m.popup || m.expanded !== undefined;
  // Discovery answers no dialog, so nothing it saw speaks for a control in one.
  const evidence = discloses ? "discloses" : m.dialogName ? undefined : evidenceFor(planned, { name: m.name, role: m.role, route });
  const href = m.role === "link" ? (m.href ?? "") : undefined;
  const live: Action = { ...action, kind: "click", targetName: m.name, targetRole: m.role, targetDialog: m.dialogName, targetHref: href, targetShows: m.shows, targetInForm: Boolean(m.inForm), targetHolds: m.checked !== undefined || m.pressed !== undefined, targetCommit: Boolean(action.targetCommit || m.commit), evidence, evidenceRoute: route };
  const judged = classifyAction(live);
  const actionClass = ctx?.commit && !isGated(judged) ? "C_consequential_write" : judged;
  const read = readControl(m);
  let why = m.commitReason?.why ?? explainVerdict(read);
  if (!m.commitReason && read.class !== "commit" && read.class !== "destructive") {
    if (ctx?.commit || action.targetCommit) why = "the plan has it as the step's commit";
    else if (read.class === "safe" && isGated(judged)) why = AT_ONCE;
    else if (planned.evidence && !evidence) why += `; ${lostEvidence(planned, m.name, route)}`;
  }
  return { ...identity, actionClass, why, ...(read.doubt === "agrees" ? { agrees: true } : {}), ...(m.dialogName && !ctx?.commit ? { answers: true } : {}) };
}

/** Why something discovery saw does not vouch for this control. */
function lostEvidence(planned: Action, name: string, route: string): string {
  if (!sameControlName(planned.targetName, name)) return `what Synforma saw "${planned.targetName}" do does not count for a control with another name`;
  if (planned.evidenceRoute === undefined) return "the plan does not say on which screen Synforma saw what it does";
  return planned.evidenceRoute !== route ? `Synforma saw what it does only on another screen (${planned.evidenceRoute})` : "Synforma saw what it does only in another place on this screen";
}

/** The verdict on an action's live target, or null when it is not on the screen. A driver that cannot look is judged by the plan. */
function judgeLive(driver: IframeDriver, action: Action, ctx?: ClickContext): Verdict | null {
  if (isKeyPress(action)) return { key: `press:${action.value}`, name: `${action.value} key`, url: driver.snapshot().page.url, actionClass: "C_consequential_write", why: "a key does whatever the focused control does" };
  if (!driver.locate) {
    const name = action.targetName ?? action.label;
    const judged = classifyAction(isFill(action) ? action : { ...action, kind: "click" });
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

/** The same as `reviewSays`, for a value known by its label: "true" and "false" are a box's. */
const saysOf = (page: PageModel, e: ApprovalField) => reviewSays({ name: e.name, role: /^(true|false)$/.test(e.value) ? "checkbox" : "textbox" }, e.value, page.definitions, []);
const fieldOf = (page: PageModel, e: ApprovalField) => sameField(e, page.fields, false);
/** A screen to be read, with the form an open dialog covers. Nothing there can be entered or clicked. */
const withCovered = (page: PageModel): PageModel => (page.behind ? { ...page, fields: [...page.fields, ...page.behind.fields], definitions: [...page.definitions, ...page.behind.definitions] } : page);
const textIn = (f: SemanticElement) => (f.checked !== undefined ? String(f.checked) : (f.value ?? ""));
/** Under the name of a ticked box a screen can show what the box is about ("Primary key: id"): the value of another field says nothing about the tick. */
const isAnothers = (page: PageModel, e: ApprovalField, others: { value: string }[]): boolean =>
  e.value === "true" && shownFor({ name: e.name, role: "checkbox" }, page.definitions, []).every((shown) => others.some((o) => o.value.length > 1 && holds({ key: "", name: "", role: "textbox", visible: true, path: [], value: shown }, o.value)));
const shownUnderName = (page: PageModel, e: ApprovalField) => shownFor({ name: e.name, role: "textbox" }, page.definitions, []).join("; ");

/**
 * The values a run entered as the application holds them now, for an approval that is asked for after the run: read from
 * the field, or from a review screen that shows a value under its name. What nothing shows now is said to be unread.
 */
export function asHeldNow(page: PageModel, entered: ApprovalField[]): ApprovalField[] {
  return entered.map((was) => {
    const e: ApprovalField = { ...was };
    delete e.unread;
    const f = fieldOf(page, e);
    if (f) return holds(f, e.value) ? e : { ...e, value: textIn(f), source: "changed" };
    const says = saysOf(page, e);
    if (says === "contradicts" && !isAnothers(page, e, entered.filter((x) => x.label !== e.label))) return { ...e, value: shownUnderName(page, e), source: "changed" };
    return says === "repeats" ? e : { ...e, unread: true };
  });
}

/** What the person sees in such an approval, with what the screen says under each value, so that the click can be held to it. */
export function shownValues(page: PageModel, fields: ApprovalField[]): ShownValues {
  const read = fields.flatMap((e) => {
    const f = fieldOf(page, e);
    const text = f ? textIn(f) : shownUnderName(page, e);
    return f || text ? [[e.label, text] as const] : [];
  });
  return { fields, read: Object.fromEntries(read) };
}

/** What the person reads: the control as it is called now, the name the plan knows when that differs, and why it asks. */
function approvalText(live: Verdict, action: Action, ctx: ClickContext, covered: "values" | "boxes" | undefined): Pick<ApprovalRequest, "title" | "summary" | "control" | "plannedName" | "commit"> {
  const known = ctx.planned.targetName;
  const plannedName = known && !sameControlName(known, live.name) ? known : undefined;
  const where = live.dialog ? ` in the dialog "${live.dialog}"` : "";
  const values = ctx.commit ? " with the values shown" : "";
  const parts: string[] = [];
  if (covered === "values") parts.push("You approved this a moment ago, but the form holds other values now.");
  else if (covered === "boxes") parts.push("You approved this a moment ago. The form also has something for you to tick.");
  else if (ctx.approvals.length) parts.push(`You approved "${ctx.approvals[ctx.approvals.length - 1].name}" a moment ago, but the screen has changed since and that approval does not cover this control.`);
  if (isFill(action)) parts.push(`Synforma is about to enter "${action.value ?? ""}" in "${live.name}"${where} (${live.why}). It does not count as a draft.`);
  else if (plannedName) parts.push(`Synforma is about to activate "${live.name}"${where}${values}. When Synforma observed this step, the control was called "${plannedName}". Why it asks: ${live.why}.`);
  else if (ctx.commit) parts.push(`Synforma is about to ${action.label.toLowerCase()}${where}${values}.`);
  else parts.push(`Synforma is about to activate "${live.name}"${where} (${live.why}). It does not count as routine.`);
  return { title: plannedName ? `Click ${live.name}` : action.label, summary: parts.join(" "), control: identityOf(live), plannedName, commit: ctx.commit };
}

/**
 * Runs the workflow behind the one door through which text leaves it: events, the error of the result and a thrown
 * error carry a field's name where the application, the driver or the plan had put what a person decided.
 */
export async function runWorkflow(opts: RunnerOptions): Promise<RunnerResult> {
  const values = opts.values ?? new PersonValues();
  values.keep([...opts.requirements.map((r) => r.text), ...opts.workflow.steps.flatMap((s) => [s.title, ...s.actions.filter(isFill).map((a) => a.targetName)])]);
  const onEvent: RunnerHooks["onEvent"] = (type, data, stepId, message) => {
    const safe = values.event(type, data && withoutAddresses(data), message && withoutParameters(message));
    opts.hooks.onEvent(type, safe.data, stepId, safe.message);
  };
  try {
    const result = await execute({ ...opts, hooks: { ...opts.hooks, onEvent } }, values);
    return { ...result, ...(result.error ? { error: values.sentence(result.error) } : {}), ...(result.reason ? { reason: values.sentence(result.reason) } : {}) };
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    const safe = values.sentence(message);
    throw safe === message ? e : new Error(safe);
  }
}

async function execute(opts: RunnerOptions, values: PersonValues): Promise<RunnerResult> {
  const { driver, workflow, requirements, context, hooks } = opts;
  const caps = opts.capabilities ?? FULL_CAPABILITIES;
  const policy: RunPolicy = { ...DEFAULT_POLICY, ...(opts.policy ?? {}) };
  const requireApproval = policy.commits === "ask";
  const routineOnly = policy.scope === "routine";
  let regroundings = 0;
  const decisions = { asked: 0, accepted: 0 };
  /** Every value the run entered in the form that is open, by the live field it went into. */
  const collected = new Map<string, Entered>();
  /** Every attempt that reached a control. */
  const attempts: LedgerEntry[] = [];
  const simulated = opts.actor === "synthetic";
  /** An agent performing the whole workflow: nobody else decides when to submit. */
  const wholeAgentRun = opts.actor === "agent" && !policy.steps && !routineOnly;
  const steps = policy.steps ? workflow.steps.filter((s) => policy.steps!.includes(s.id)) : workflow.steps;

  /** Judges an action's live target right now; null when it is not on the screen. */
  const judge = (action: Action, ctx?: ClickContext): Verdict | null => {
    const live = judgeLive(driver, action, ctx);
    return live && asChoice(live, ctx);
  };
  /** A person's answer among the tabs or buttons of a field is an entry like one in a list, whatever the button is called. */
  const asChoice = (live: Verdict, ctx?: ClickContext): Verdict => (ctx?.person && choiceAt(live.key, driver.snapshot().page) ? { ...live, actionClass: "B_reversible_write" } : live);

  /**
   * Why a click on this live control may not be made now; null when it may. Without a context (a click the runner adds
   * itself) only routine controls pass. A consequential click of a whole agent run passes only for the control the gate
   * has just let through, and while everything the gate read is still so.
   */
  const refusal = (live: Verdict, ctx?: ClickContext, entry = false): string | null => {
    if (opts.signal?.aborted) return "the run was stopped";
    // "Next PO-1043" is routine, and is no "Next" of this form.
    const planned = ctx?.planned.targetName;
    if (!entry && live.model && planned && planned !== live.name && ctx!.planned.targetRole === "button" && !isGated(live.actionClass) && stepOf(planned) && !isFormStep(live.model, stepOf(planned)!)) return `"${live.name}" was not activated: it is no step of this form, and the plan has "${planned}" here`;
    if (!isGated(live.actionClass)) return null;
    // Somebody who plays a person, and a person's own answer for this very field, need no approval on top.
    if (entry && (simulated || (ctx?.person && policyFor(policy.trust?.contract, live.actionClass) !== "never"))) return null;
    const allowed = ctx && policyFor(policy.trust?.contract, live.actionClass) !== "never" && (!requireApproval || ctx.approvals.some((a) => approvalCovers(a, live))) && (!wholeAgentRun || (ctx.passed && approvalCovers(ctx.passed, live)));
    if (!allowed) return entry ? `nothing was entered in "${live.name}": ${live.why}` : `"${live.name}" was not activated: ${live.why}`;
    const changed = entry ? null : changedSince(ctx);
    return changed ? `"${live.name}" was not activated: ${changed}` : null;
  };

  /**
   * Performs an action. Whoever asks for a click, it is judged on the live control twice: here, and again by the driver
   * in the moment before the click, because the page can change while the cursor travels or an approval is open. Every
   * attempt that reached a control goes to the ledger with what it did.
   */
  const perform = async (action: Action, step: WorkflowStep, ctx?: ClickContext): Promise<ActionResult> => {
    if (opts.signal?.aborted) throw new Error("aborted");
    current = step;
    const before = driver.snapshot().page;
    // Whatever this action is, it can take the run off the screen: a tab, a section, a fill that moves a form on. What
    // the run found when it opens its start can be the form of an earlier run.
    if (!simulated && !policy.leave && !(action.kind === "navigate" && !attempts.length && !met.length)) lookAround(step);
    let live: Verdict | null = null;
    let target: SemanticElement | undefined;
    let r: ActionResult;
    if (isActivation(action)) {
      live = judge(action, ctx);
      const refused = live && (refusal(live, ctx) ?? writeRefusal(live.model, action, ctx));
      if (!live) r = { ok: false, action, error: `Could not find an element for "${action.targetName ?? action.target ?? action.label}"`, durationMs: 0 };
      else if (refused) r = { ok: false, action, error: refused, refused: true, durationMs: 0 };
      else r = await driver.perform(action, (now) => refusal((live = asChoice(verdictOn(now, action, ctx, now.url ?? before.url), ctx)), ctx) ?? writeRefusal(now.model, action, ctx));
    } else if (isFill(action)) {
      const located = driver.locate?.(action);
      target = located === undefined ? before.fields.find((f) => f.key === action.target) : located?.model;
      live = located ? verdictOn(located, action, ctx, located.url ?? before.url) : null;
      const refused = writeRefusal(target, action, ctx) ?? (live && refusal(live, ctx, true));
      if (refused) r = { ok: false, action, error: refused, refused: true, durationMs: 0 };
      else r = await driver.perform(action, (now) => writeRefusal((target = now.model), action, ctx) ?? refusal((live = verdictOn(now, action, ctx, now.url ?? before.url)), ctx, true));
    } else if (isKeyPress(action)) {
      live = judge(action, ctx)!;
      const refused = refusal(live, ctx);
      r = refused ? { ok: false, action, error: refused, refused: true, durationMs: 0 } : await driver.perform(action);
    } else r = await driver.perform(action);
    if (ctx?.person && r.error && !r.refused) r = { ...r, error: NOT_FOUND_RE.test(r.error) ? r.error : "The field did not take the value" };
    if (r.ok && (target || ctx?.person)) collect(target ?? ctx!.person!.field.live!, action, before, ctx);
    else if (r.ok && live?.model && FIELD_ROLES.has(live.model.role)) {
      // A click on a switch or a box enters something, too.
      const is = fieldValue(r.page, live.model.key);
      if (is !== undefined && is !== fieldValue(before, live.model.key)) collect(live.model, { ...action, value: is === "checked" ? "true" : is === "unchecked" ? "false" : is }, before, ctx);
    }
    if (r.ok && !isFill(action)) clicks += 1;
    // A form can move on by itself once a field is filled.
    else if (r.ok && r.page && before.fields.length && !before.fields.some((f) => r.page!.fields.some((x) => x.key === f.key))) screen += 1;
    const news = r.ok && r.page ? [...r.page.alerts, ...(r.page.statuses ?? [])].find((a) => saysDone(a) && ![...before.alerts, ...(before.statuses ?? [])].includes(a)) : undefined;
    if (news) said = news;
    if (r.ok && live && !isFill(action)) lastClicked = live;
    if (r.ok && (action.kind === "click" || action.kind === "press" || action.kind === "navigate") && !ctx?.person && live?.model?.role !== "tab" && live?.model?.expanded === undefined) {
      screen += 1;
      // It can also have changed what stands behind a tab.
      seenOpen.clear();
      if (r.page && (r.page.url !== before.url || !before.fields.some((f) => r.page!.fields.some((x) => x.key === f.key)))) ways.push(action.kind === "click" && stepOf(live?.name ?? "") === "forward");
    }
    if (r.refused) hooks.onEvent("note", isFill(action) || ctx?.guarded ? { notEntered: target?.name ?? action.targetName, reason: r.error } : { notActivated: live?.name ?? action.targetName, planned: ctx?.planned.targetName ?? null, reason: r.error }, step.id, r.error);
    else hooks.onEvent("action_executed", { action: { ...action, target: undefined, targetDialog: undefined, ...(ctx?.person ? { value: undefined } : {}) }, ...(ctx?.person ? { decidedByPerson: true } : {}), ok: r.ok, durationMs: Math.round(r.durationMs), regrounded: Boolean(r.regrounded), regroundedTo: r.regroundedTo ?? null, regroundedToName: r.regroundedToName ?? null, error: r.error ?? null }, step.id, `${action.label}${r.ok ? "" : ` — ${r.error}`}`);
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
    const after = r.page ?? driver.snapshot().page;
    const planned = ctx?.planned ?? action;
    const choice = ctx?.person?.choice;
    const key = choice?.key ?? r.regroundedTo ?? action.target;
    const was = choice ? choice.from : fieldValue(before, key);
    const is = choice ? (r.ok ? ctx!.person!.value : choice.from) : fieldValue(after, key);
    const entry = ctx?.person ? undefined : [...collected.values()].find((c) => c.key === key && is !== undefined);
    const reqId = requirementIdOfAction(planned);
    const consequential = Boolean(live && isGated(live.actionClass));
    const written = makeLedgerEntry({
      runId: opts.ledger?.runId ?? "",
      programId: opts.ledger?.programId ?? "",
      stepId: step.id,
      requestedBy: opts.actor,
      intent: opts.ledger?.intent ?? workflow.title,
      reliedOn: ctx?.person ? ctx.person.field.requirements.map((q) => `requirement:${q.id}`) : reqId ? [`requirement:${reqId}`] : [],
      decidedBy: ctx?.person ? "person" : (opts.ledger?.decidedBy ?? "rule"),
      actionClass: live && (consequential || action.kind === "click" || isFill(action)) ? live.actionClass : classifyAction(action),
      // Of a choice the field is named, and the choice is its value.
      action: { ...action, targetName: choice ? ctx!.person!.field.name : (planned.targetName ?? action.targetName) },
      liveName: choice ? undefined : (live?.name ?? before.fields.find((f) => f.key === key)?.name),
      screens: { before: before.url, after: after.url },
      keptFormOpen: Boolean(consequential && r.ok && (isFill(action) ? before.url === after.url && before.fields.every((f) => after.fields.some((x) => x.key === f.key)) : live!.answers ? backOnForm(before, after) : keptFormOpen(before, after, live!, ctx?.alertsBefore ?? before.alerts))),
      before: was !== undefined && key ? { key, value: was } : undefined,
      after: is !== undefined && key ? { key, value: is } : undefined,
      approval: live && consequential && (ctx?.approvals.some((a) => approvalCovers(a, live)) || (isFill(action) && ctx?.person)) ? "granted" : "not_required",
      result: r.ok ? "ok" : "failed",
      choice: Boolean(choice),
      ...(r.ok && entry && isFill(action) ? { source: entry.source } : {}),
      regrounded: Boolean(r.regrounded) || Boolean(ctx?.decided),
    });
    attempts.push(written);
    if (opts.ledger) hooks.onLedger?.(written);
  };

  // ── What was entered, and what was done ──

  /** How many times the run has moved on with a click, a key or an address, and how many clicks it has made, tabs included. */
  let screen = 0;
  let clicks = 0;
  /** For each screen the run has left, whether a plain "Next" led on from it: only then can it step back and come here again. */
  let ways: boolean[] = [];
  /** The last message with which the application reported that something was done. */
  let said: string | undefined;
  const fieldId = (f: Pick<SemanticElement, "key" | "region" | "name">, url: string) => [generalizeRoute(url), f.key, f.region ?? "", f.name].join("\n");

  /**
   * The live field an entry went into. On another screen or address a field that is called like it may be another one: it
   * counts only as the very same, or while it holds what was entered.
   */
  const fieldOfEntry = (c: Entered, on: PageModel): SemanticElement | undefined => {
    if (c.met) return isOn(c.met, on);
    const f = sameField({ key: c.key, name: c.name, section: c.section, role: c.field.role }, on.fields, c.screen === screen);
    const sure = f && (c.screen === screen || holds(f, c.value) || (c.route === generalizeRoute(on.url) && f.key === c.key && f.name === c.name && (f.region ?? "") === (c.section ?? "")));
    return sure ? f : undefined;
  };
  /** What the run entered in this live field. One that a next screen has emptied or filled otherwise has no entry. */
  const entryIn = (f: SemanticElement, on: PageModel) => [...collected.values()].find((c) => fieldOfEntry(c, on)?.key === f.key && (c.screen === screen || holds(f, c.value)));

  /** How many times the run has entered something. */
  let entries = 0;
  /** What the entries held when they were last read on another tab or screen, since something was last entered. */
  const readings = new Map<string, string>();
  const note = (c: Omit<Entered, "id" | "key" | "name" | "section" | "role" | "route" | "screen" | "on">, on: PageModel): void => {
    const f = c.field;
    const id = fieldId(f, on.url);
    for (const x of [...collected.values()]) if (x.id === id || (x.screen === screen && fieldOfEntry(x, on)?.key === f.key)) collected.delete(x.id);
    collected.set(id, { ...c, id, route: generalizeRoute(on.url), screen, on: screenName(on), key: f.key, name: f.name, role: f.role, ...(f.region ? { section: f.region } : {}) });
  };
  const collect = (f: SemanticElement, action: Action, on: PageModel, ctx: ClickContext | undefined) => {
    entries += 1;
    readings.clear();
    // An entry can bring up a field on a tab the run has already seen.
    seenOpen.clear();
    const met = ctx?.person?.field;
    const bound = ctx && !met ? boundTo(ctx.planned, f, on.heading) : undefined;
    const requirementIds = met ? met.requirements.map((r) => r.id) : bound ? [bound.id] : [];
    const value = met ? ctx!.person!.value : (action.value ?? "");
    const earlier = entryIn(f, on);
    // Filled a second time, the field "already holds" what this run put there: the value comes from where it came from then.
    const source: ValueSource = met ? (ctx!.person!.written ? "context" : "person") : ctx?.source === "application" ? (earlier?.value === value ? earlier.source : (enteredBefore(f) ?? "application")) : (ctx?.source ?? "rule");
    note({ value, source, ...(requirementIds.length ? { requirementIds } : {}), ...(met ? { met } : {}), planned: ctx?.planned, field: f, bound: Boolean(bound) }, on);
  };

  /** Where the value a field holds came from when an earlier run over the same form entered it, if one did. */
  const enteredBefore = (f: SemanticElement): ValueSource | undefined => {
    const e = opts.earlier?.findLast((x) => x.result === "ok" && !x.rolledBackAt && x.after && plainName(x.action.liveName ?? x.action.targetName) === plainName(f.name) && (x.after.key === f.key || x.action.targetRole === f.role));
    if (!e) return undefined;
    const value = e.after!.value;
    if (!holds(f, f.checked !== undefined ? String(value === "checked") : value)) return undefined;
    // A person's answer belongs to the run it was given in: after that it is what the form holds.
    return e.decidedBy === "person" ? undefined : (e.source ?? "rule");
  };

  /** What a field of the form holds now, where it is on the screen. */
  const heldNow = (c: Entered, on: PageModel): string | undefined => {
    const f = fieldOfEntry(c, on);
    return f && (holds(f, c.value) ? c.value : textIn(f));
  };

  /**
   * The values of the open form as it holds them now, with their sources: read from the field, or a moment ago behind a tab
   * or a step back, or from a screen that shows them under their name. Of the others it is said where they were entered.
   * Two fields of one name are told apart by their section.
   */
  const approvalFields = (): (ApprovalField & { id: string })[] => {
    const on = withCovered(driver.snapshot().page);
    const all = [...collected.values()];
    const labels = new Set<string>();
    return all.map((c) => {
      const { id, key, name, section, role, value: entered, source, requirementIds } = c;
      const f = { id, key, name, ...(section ? { section } : {}), ...(role ? { role } : {}), on: c.on, value: entered, source, ...(requirementIds ? { requirementIds } : {}) };
      const twins = all.filter((x) => x.name === f.name).length > 1;
      const base = twins && f.section ? `${f.name} (${f.section})` : f.name;
      let label = base;
      for (let n = 2; labels.has(label); n++) label = `${base} ${n}`;
      labels.add(label);
      const review = () => {
        const shown = shownFor({ name, role: "textbox" }, on.definitions, c.met?.shownBefore ?? []).join("; ");
        const says = c.met ? (c.met.live ? reviewOf(c.met, on) : "silent") : saysOf(on, { ...f, label });
        return says === "repeats" ? entered : says === "contradicts" && !isAnothers(on, { ...f, label }, all.filter((x) => x !== c)) ? shown : undefined;
      };
      const value = heldNow(c, on) ?? readings.get(id) ?? review();
      if (value === undefined) return { ...f, label, unread: true };
      return { ...f, label, ...(value === entered ? {} : { value, source: "changed" as const }) };
    });
  };
  const withoutId = (f: ApprovalField & { id?: string }): ApprovalField => {
    const row = { ...f };
    delete row.id;
    return row;
  };

  /** What is different from what the gate read and the person approved, or null. Reads only what is on the screen. */
  const changedSince = (ctx: ClickContext): string | null => {
    if (simulated) return null;
    if (!ctx.shown && changedOutside().length) return "the form holds another value than the one approved";
    if (wholeAgentRun) {
      lookAround(current!);
      const open = met.find((m) => m.state === "open") ?? [...waiting.values()].find((w) => w.clicks === clicks && page.fields.some((f) => f.key === w.field.key))?.field;
      if (open) return `"${open.name}" needs a value from a person`;
    }
    page = driver.snapshot().page;
    const shown = withCovered(page);
    const broken = met.find((m) => m.state === "answered" && !stands(m, shown) && (m.readBack === "here" || isOn(m, shown) || says(m, shown) === "contradicts"));
    if (broken) return `"${broken.name}" does not hold what a person decided`;
    if (!ctx.shown) return null;
    const other = [...collected.values()].find((c) => ctx.shown!.has(c.id) && (heldNow(c, shown) ?? (ctx.visible?.has(c.id) ? undefined : ctx.shown!.get(c.id))) !== ctx.shown!.get(c.id));
    return other ? `"${other.name}" does not show the value that was approved` : null;
  };

  /** The values of an approval given outside the run that are not what the person saw then. */
  const changedOutside = (): ApprovalField[] => {
    const seen = policy.approvedValues;
    if (!seen) return [];
    const now = shownValues(driver.snapshot().page, seen.fields).read;
    return seen.fields.filter((f) => f.label in seen.read && now[f.label] !== seen.read[f.label]).map((f) => (f.label in now ? { ...f, value: now[f.label], source: "changed" } : { ...f, unread: true }));
  };

  /** Consequential controls the run activated, from its own ledger entries, the way Undo reads them. */
  const consequential = () => performedControls(attempts);

  /** What every result says besides its outcome. */
  const ending = (): Pick<RunnerResult, "regroundings" | "decisions" | "consequential" | "said" | "entered" | "leftForYou"> => {
    // What nobody can change is not left for anybody.
    const open = met.filter((m) => !["answered", "fixed", "declined"].includes(m.state)).map(leftJudgment);
    const done = consequential();
    return { regroundings, decisions, consequential: done, ...(said && !done.length ? { said: values.text(said) } : {}), entered: approvalFields().filter((f) => collected.get(f.id)!.source !== "person").map(withoutId), ...(open.length ? { leftForYou: open } : {}) };
  };

  // ── Judgment fields ──

  let page: PageModel = driver.snapshot().page;
  // What the person entered in the fields an earlier run left is theirs: an alert may repeat it.
  for (const name of policy.leave ?? []) {
    const f = findField(page, { kind: "type", targetName: name, label: name }, FULL_CAPABILITIES);
    if (f?.value && f.checked === undefined && !isEmpty(f)) values.add(f.name, f.value);
  }
  let current: WorkflowStep | undefined = steps[0];
  /** The live control of the last click that was made. */
  let lastClicked: Verdict | null = null;
  /** The actions of the current step, and those of them that are still to come. */
  let stepActions: Action[] = [];
  let queue: Action[] = [];
  /** The one that is being performed. */
  let handling: Action | null = null;
  /** Fields that need a value from somebody and have none yet. They are put to the person before the run leaves the screen. */
  const waiting = new Map<string, Waiting>();
  /** What the text fields held when the run first saw them. */
  const firstHeld = new Map<string, string>();
  /** Whether a click of the plan still stands between this screen and an action: what it is meant for may not be here yet. */
  const beyond = (a: Action) => Boolean(handling && handling !== a && isActivation(handling)) || queue.slice(0, Math.max(0, queue.indexOf(a))).some(isActivation);
  const met: MetField[] = [];
  /** The answers of forms that were submitted in this run; a later screen may still show that record. */
  const submittedAnswers: MetField[] = [];
  /** Fields of lists that ask for a judgment and hold something: not asked about, but named when nothing else answers it. */
  const passedBy = new Map<string, { requirements: Requirement[]; value: string; route: string }>();
  const written = personEntries(context, opts.personKeys);
  /** Which field a person's entry went into: it is used for that one only. */
  const usedEntries = new Map<string, MetField>();
  // Fills whose field was not on the planned screen: a vendor update may have moved it to a later screen of the same
  // form (a tab on the review step). They are retried at the start of each later step on that route.
  const carried: { action: Action; route?: string }[] = [];
  const canComeLater = (step: WorkflowStep) => caps.expand && caps.synonyms && steps.some((x) => x.index > step.index && x.route === step.route);

  /**
   * The judgment requirements a planned fill answers: its own; one whose wording holds the choice the plan copied from
   * it; or one that the name of its field asks for. A fill for a requirement nobody flagged answers none. None for a
   * simulated person.
   */
  const judgmentOfAction = (action: Action): Requirement[] => {
    if (simulated || !isFill(action)) return [];
    const own = requirements.find((r) => r.id === requirementIdOfAction(action));
    if (own) return own.judgment ? [own] : [];
    const literal = action.value && !action.value.startsWith("{{") && !/^(true|false)$/i.test(action.value) ? wordsOf(action.value).join(" ") : "";
    const copied = literal.length >= 3 ? requirements.filter((r) => r.judgment && [r.text, ...(r.expectation?.acceptedValues ?? [])].some((t) => ` ${wordsOf(t).join(" ")} `.includes(` ${literal} `))) : [];
    return copied.length || !action.targetName ? copied : judgmentAnsweredBy(requirements, asField(action.targetName, action.targetRole, action.target));
  };

  const plannedJudgment = workflow.steps.flatMap((s) => s.actions.map((action) => ({ action, route: s.route, requirements: judgmentOfAction(action) }))).filter((p) => p.requirements.length);

  let known = new WeakMap<PageModel, Map<string, Requirement[] | null>>();
  let choices = new WeakMap<PageModel, Choice[]>();

  /** Keys of choices built from tabs or buttons that the plan makes on a form that needs a judgment. */
  const doubtful = new Set<string>();

  const choicesOn = (on: PageModel): Choice[] => {
    if (simulated) return [];
    const cached = choices.get(on) ?? choicesOf(on, requirements, doubtful);
    choices.set(on, cached);
    return cached;
  };
  /** Reads the tabs or toggle buttons around a control as one field from now on, which is the person's; undefined for a control on its own. */
  const asDoubtful = (live: SemanticElement, on: PageModel): SemanticElement | undefined => {
    doubtful.add(choiceKey(besides(live, on)));
    choices = new WeakMap();
    return choiceAt(live.key, on)?.field;
  };
  const choiceAt = (key: string, on: PageModel) => choicesOn(on).find((c) => c.members.some((m) => m.key === key));
  const fieldsOf = (on: PageModel): SemanticElement[] => [...on.fields, ...choicesOn(on).map((c) => c.field)];

  /**
   * The met field a live field is. A form that is filled changes around its fields: a section counts what is complete, a
   * label gains "(required)", an autosave gives the form an address. So where the exact field is gone, the only one on the
   * screen with its role and, apart from such additions, its name and section is that field. A field that gained or lost
   * its section counts as the same only while the run has not moved on: on the next screen of a wizard it can be another
   * one of that name. On another address, an answered field that does not hold the answer belongs to another form.
   */
  const metField = (f: SemanticElement, on: PageModel): MetField | undefined => {
    const route = generalizeRoute(on.url);
    const exact = (m: MetField, x: SemanticElement) => m.key === x.key && m.name === x.name && m.section === x.region;
    const sameSection = (m: MetField, x: SemanticElement) => plainSection(m.section) === plainSection(x.region) || ((!m.section || !x.region) && m.screen === screen);
    const alike = (m: MetField, x: SemanticElement) => m.live?.role === x.role && plainName(m.name) === plainName(x.name) && sameSection(m, x);
    return met.find((m) => {
      if (!m.key) return false;
      if (!exact(m, f)) {
        if (!alike(m, f) || fieldsOf(on).filter((x) => alike(m, x)).length !== 1) return false;
        // On the next screen a field of that name can be another one: it is the same while it holds the answer.
        if (m.state === "answered" && m.screen !== screen && !holds(f, m.answer!)) return false;
      }
      return m.route === route || (!m.saved && (m.state !== "answered" || holds(f, m.answer!)));
    });
  };

  /**
   * The fills of the plan that lead to this live field and answer a judgment requirement. On the fill's own step that is
   * whatever the rules ground it on; on another screen of the form the same field only, because there "Stage" is not a
   * renamed "Funding stage", nor is the "Contact" of another section the planned one.
   */
  const plannedFor = (f: SemanticElement, on: PageModel) =>
    plannedJudgment.filter((p) => {
      if (met.some((m) => m.key && m.planned === p.action)) return false; // it has led to its field already
      if (p.route && p.route !== generalizeRoute(on.url)) return false;
      if (stepActions.includes(p.action) && !beyond(p.action)) return findField(on, p.action, FULL_CAPABILITIES, requirements)?.key === f.key;
      return (p.action.target === f.key || sameControlName(p.action.targetName, f.name)) && (!p.action.targetRegion || p.action.targetRegion === f.region);
    });

  // ── What the plan may enter ──

  /** The fills of the plan that are done with. */
  const finishedFills = new Set<Action>();

  /**
   * The requirement an entry of the plan is bound to: it enters the value of a requirement nobody flagged, and the field
   * does not ask for a judgment by its own words. A choice also has to carry words of that requirement, because an
   * accepted value fits many lists. A box whose words are a statement is nobody's but the person's, also where a renamed
   * field of the plan is called a little like it. This is said of one action and the field found for it, never of a field alone.
   */
  const boundTo = (planned: Action, f: SemanticElement, heading: string): Requirement | undefined => {
    const r = isFill(planned) ? requirements.find((x) => x.id === requirementIdOfAction(planned) && !x.judgment) : undefined;
    return r && !asksForJudgment(f) && !isStatement(f) && (!isChoice(f) || carriesWordsOf(r, f, heading)) ? r : undefined;
  };

  /**
   * A fill that is still to come for exactly this field, on this screen's address. It takes nothing away from the field:
   * it is only asked about later, and at the latest before the next consequential click.
   */
  const fillToCome = (f: SemanticElement, on: PageModel): Action | undefined => {
    const later = workflow.steps.filter((x) => current && x.index > current.index && (!x.route || x.route === generalizeRoute(on.url))).flatMap((x) => x.actions);
    return [...(handling ? [handling] : []), ...queue, ...later].find((a) => isFill(a) && !finishedFills.has(a) && a.target === f.key && sameControlName(a.targetName, f.name) && boundTo(a, f, on.heading));
  };

  const isText = (f: SemanticElement) => !isChoice(f);
  const firstLook = () => page.fields.forEach((f) => isText(f) && !firstHeld.has(fieldId(f, page.url)) && firstHeld.set(fieldId(f, page.url), f.value ?? ""));
  /** A text field that held something when the run first saw it keeps it. One that asks for a judgment, or may answer a flagged requirement, is asked about before this is looked at. */
  const heldBefore = (f: SemanticElement, on: PageModel) => isText(f) && Boolean(f.value) && Boolean(firstHeld.get(fieldId(f, on.url))) && !f.invalid;
  /** Entries the repair has made once more after the application refused them. What is refused again is the person's. */
  const repaired = new Set<string>();
  /** Whether somebody has given this field a value the application has not refused. */
  const hasEntry = (f: SemanticElement, on: PageModel): boolean => {
    const entry = entryIn(f, on);
    return Boolean(entry && !entry.kept && !(f.invalid && (!entry.bound || repaired.has(entry.id))));
  };
  /** Lists it in the approval as already in the form. */
  const keep = (f: SemanticElement, on: PageModel, planned?: Action): void => {
    if (!entryIn(f, on)) note({ value: f.value!, source: enteredBefore(f) ?? "application", planned, field: f, kept: true }, on);
  };

  /**
   * The judgment requirements a live field answers when it is certainly a judgment field (an empty list when only its own
   * words or an earlier run say so), or null. The live field decides, however the run got there: this run met it, the plan
   * leads to it, an earlier run left it, or its own words ask for a judgment. One that only scores on a flagged
   * requirement is the person's as well, unless the plan fills it for another one.
   */
  const judgmentOf = (f: SemanticElement, on: PageModel): Requirement[] | null => {
    if (simulated || !FIELD_ROLES.has(f.role)) return null;
    const m = metField(f, on);
    if (m) return m.requirements;
    const choice = choicesOn(on).find((c) => c.field.key === f.key);
    if (choice) return choice.requirements;
    const cache = known.get(on) ?? known.set(on, new Map()).get(on)!;
    const cached = cache.get(f.key);
    if (cached !== undefined) return cached;
    const planned = plannedFor(f, on).flatMap((p) => p.requirements);
    const leftBefore = (policy.leave ?? []).some((name) => findField(on, { kind: "type", targetName: name, label: name }, FULL_CAPABILITIES)?.key === f.key);
    const verdict = planned.length || leftBefore || asksForJudgment(f) ? Array.from(new Set([...planned, ...judgmentAnsweredBy(requirements, f)])) : null;
    cache.set(f.key, verdict);
    return verdict;
  };

  /** Whether an agent may make this entry: the plan's own, for a requirement nobody flagged, in the field that was found for it. */
  const mayEnter = (live: SemanticElement, action: Action, ctx: ClickContext | undefined, on: PageModel): boolean =>
    isFill(action) && Boolean(ctx?.field && boundTo(ctx.planned, live, on.heading) && sameField(ctx.field, on.fields, true)?.key === live.key);

  /**
   * The write guard: why nothing may be entered in this live target now, or null. Every entry of the run passes here in
   * the moment before it is made, and so does every click whose target holds a value, whatever its role.
   */
  const writeRefusal = (live: SemanticElement | undefined, action: Action, ctx?: ClickContext): string | null => {
    if (simulated || !live) return null;
    const on = driver.snapshot().page;
    const guarded = (why: string) => {
      if (ctx) ctx.guarded = true;
      return why;
    };
    /** A choice no question can offer as a field: the person makes it in the application. */
    const chooseYourself = (name: string, asked: Requirement[]) => {
      if (ctx && !met.some((m) => m.name === name || (asked.length && m.state === "answered" && asked.every((r) => m.requirements.includes(r))))) {
        const m: MetField = { name, requirements: asked, state: "left", why: CHOOSE, shownBefore: [] };
        met.push(m);
        leave(m, current!, CHOOSE);
      }
      return guarded(`"${live.name}" was not chosen: ${asked.length ? "it answers a question that needs a person's judgment" : "it holds a value, and nobody gave one"}`);
    };
    if (live.role === "option") {
      // An option does not say which field it belongs to. Where one list is open, it is that one's.
      const open = on.fields.filter((f) => f.role === "combobox" && f.expanded);
      if (open.length !== 1) return chooseYourself(live.name, []);
      putToPerson(open[0], on);
      return guarded(`"${live.name}" was not chosen: nobody gave a value for "${open[0].name}"`);
    }
    const field = FIELD_ROLES.has(live.role) ? live : choiceAt(live.key, on)?.field;
    if (!field) {
      if (isFill(action)) return `"${live.name}" is not a field`;
      if (live.role === "menuitem") {
        // The item of a menu is a value when the menu holds one: by its own sign, or because the menu asks for a judgment.
        const menus = on.actions.filter((a) => a.popup && a.expanded);
        const judging = menus.find((m) => asksForJudgment({ ...m, role: "combobox" }));
        const asked = chosenBy(live, on);
        return live.checked !== undefined || judging || asked.length ? chooseYourself((judging ?? (menus.length === 1 ? menus[0] : undefined))?.name ?? live.name, asked) : null;
      }
      const asked = ctx?.commit ? [] : chosenBy(live, on);
      if (asked.length) return chooseYourself(live.name, asked);
      // A toggle button holds a value like a switch, also where pressing it would show more of the form.
      if (live.pressed === undefined || ctx?.commit) return null;
      const group = ctx && asDoubtful(live, on);
      if (!group) return chooseYourself(live.name, []);
      putToPerson(group, on);
      return guarded(`"${live.name}" was not chosen: nobody gave a value for "${group.name}"`);
    }
    // The page changed after the field was found: what stands there now is another one.
    if (isFill(action) && ctx?.field && !ctx.person && sameField(ctx.field, on.fields, true)?.key !== live.key) {
      ctx.gone = true;
      return guarded(`"${ctx.field.name}" is no longer there; nothing was entered in "${live.name}"`);
    }
    const answers = metField(field, on) ? judgmentOf(field, on) : mayEnter(live, action, ctx, on) && !judgmentOf(field, on) ? null : (judgmentOf(field, on) ?? []);
    if (!answers) return null;
    const m = metField(field, on) ?? putToPerson(field, on);
    const entered = isFill(action) ? action.value : live.name;
    if (ctx?.person?.field === m && ctx.person.value === entered && usableAnswer(entered, field) === entered) return null;
    return guarded(m.state === "answered" ? `"${live.name}" holds what a person decided; nothing else is entered there` : m.plain ? `no requirement says what goes into "${live.name}"; no value was made up for it` : `"${live.name}" needs a person's judgment; nothing was entered`);
  };

  /** The judgment requirements a button, a link or a menu item would answer: it is called like a value one accepts, or its menu is called like the field. Where a link leads does not matter. */
  const chosenBy = (live: SemanticElement, on: PageModel): Requirement[] => {
    const menu = live.role === "menuitem" ? on.actions.filter((a) => a.popup && a.expanded) : [];
    return requirements.filter((r) => isAcceptedValue(r, live.name) || choosesValue(r, live.name) || menu.some((p) => judgmentAnsweredBy([r], asField(p.name, "combobox")).length > 0));
  };

  /** Takes note of a judgment field that is on the screen. One that was expected under another name is the same field. */
  const meet = (f: SemanticElement, on: PageModel, answers: Requirement[], planned?: Action): MetField => {
    known = new WeakMap();
    let m = metField(f, on);
    // The only fill the plan has for a requirement, which was not found by its name, is this field. What else that fill stood for stays open.
    const onlyFill = (r: Requirement) => plannedJudgment.filter((p) => p.requirements.includes(r)).length === 1;
    const unfound = met.find((x) => !x.key && x.planned && ((planned && x.planned === planned) || x.requirements.some((r) => answers.includes(r) && onlyFill(r))));
    if (unfound) {
      unfound.requirements = unfound.planned === planned ? [] : unfound.requirements.filter((r) => !answers.includes(r));
      if (!unfound.requirements.length) met.splice(met.indexOf(unfound), 1);
    }
    if (!m) {
      m = { name: f.name, requirements: [], state: "open", why: UNDECIDED, shownBefore: [] };
      met.push(m);
    }
    see(m, f, on);
    m.planned ??= planned ?? unfound?.planned ?? plannedFor(f, on)[0]?.action;
    for (const r of answers) if (!m.requirements.includes(r)) m.requirements = [...m.requirements, r];
    // It was expected on a later screen, and here it is.
    const expected = met.findIndex((x) => !x.key && x.planned && x.planned === m.planned && x.requirements.every((r) => m.requirements.includes(r)));
    if (expected >= 0) met.splice(expected, 1);
    return m;
  };

  /** Takes note of a field that is the person's: under the flagged requirements it may answer, or under none. */
  const putToPerson = (f: SemanticElement, on: PageModel): MetField => {
    const m = meet(f, on, Array.from(new Set([...(judgmentOf(f, on) ?? []), ...judgmentAnsweredBy(requirements, f)])));
    if (!m.requirements.length && !asksForJudgment(f)) m.plain = true;
    waiting.delete(fieldId(f, on.url));
    return m;
  };

  /** Keeps a met field as it is on the screen now. */
  const see = (m: MetField, f: SemanticElement, on: PageModel): void => {
    // What a person enters in the application themselves is kept out of events like an answer.
    if (m.state === "left" && m.live && !f.options && f.checked === undefined && f.value && f.value !== m.live.value) values.add(f.name, f.value);
    if (m.state === "left" && f.options && f.value && f.value !== m.live?.value && offeredOptions(f)!.includes(f.value)) values.add(f.name, f.value);
    Object.assign(m, { name: f.name, route: generalizeRoute(on.url), key: f.key, section: f.region, live: f, screen });
    // Its group or its help text can have changed since it was asked about.
    if (m.plain && (asksForJudgment(f) || judgmentAnsweredBy(requirements, f).length)) m.plain = false;
    if (f.role === "checkbox" && f.description) m.members = on.fields.filter((x) => x.role === "checkbox" && groupOf(x) === groupOf(f)).map((x) => x.name);
    if (locked(f) && m.state === "open") Object.assign(m, { state: "fixed", why: FIXED });
    else if (!locked(f) && m.state === "fixed") Object.assign(m, { state: "open", why: UNDECIDED });
  };

  /** The address of the form the plan commits. */
  const formRoute = [...workflow.steps].reverse().find((s) => s.commit)?.route;
  /** Tabs and sections the run has seen open: what is behind them is noted. */
  const seenOpen = new Set<string>();

  /**
   * Notes every field of the form on the screen that is the person's: a judgment field at once, one the form requires or
   * that may answer a flagged requirement until the run is about to leave the screen, because the plan may still fill it. A
   * field counts as part of the form unless the screen says otherwise: a list with its filters, which the step does not
   * move through like a screen of a wizard; or a page at another address than the form's. Those are not asked about, and
   * named at the approval when they hold something. A field nobody can change counts when it holds something.
   */
  const lookAround = (step: WorkflowStep): void => {
    page = driver.snapshot().page;
    const forward = page.actions.some((a) => a.role === "button" && stepOf(a.name) === "forward");
    const isForm = step.commit || step.actions.some((a) => isFill(a) || (forward && a.kind === "click" && stepOf(a.targetName ?? "") === "forward")) || (!page.tables.length && (forward || generalizeRoute(page.url) === formRoute));
    for (const a of page.actions) if (a.expanded) seenOpen.add(a.key);
    firstLook();
    for (const c of collected.values()) {
      const held = heldNow(c, page);
      if (held !== undefined) readings.set(c.id, held);
    }
    for (const f of fieldsOf(page)) {
      const id = fieldId(f, page.url);
      const m = metField(f, page);
      if (m) {
        see(m, f, page);
        continue;
      }
      const sure = judgmentOf(f, page);
      const answers = sure ?? judgmentAnsweredBy(requirements, f);
      const part = isForm || f.inForm || f.required;
      if (sure || answers.length) {
        if (hasEntry(f, page) && !sure) waiting.delete(id);
        else if (!part) {
          if (holdsSomething(f)) passedBy.set(f.name, { requirements: answers, value: textIn(f), route: generalizeRoute(page.url) });
        } else if (sure || locked(f)) {
          if (!locked(f) || holdsSomething(f)) meet(f, page, answers);
        } else waiting.set(id, { field: f, on: page, screen, clicks });
        continue;
      }
      if (locked(f) || hasEntry(f, page)) waiting.delete(id);
      else if (heldBefore(f, page)) {
        if (part) keep(f, page);
        waiting.delete(id);
      } else if (f.required || f.invalid) waiting.set(id, { field: f, on: page, screen, clicks });
      else waiting.delete(id);
    }
  };

  /**
   * Puts the waiting fields to the person. One the plan is still going to fill waits on, unless `all`: then the next click
   * is a consequential one. One that is gone is not forgotten: the run has left its screen. Only when no click was made
   * since and the rest of its screen still stands, the form itself has taken it away.
   */
  const putWaiting = (all: boolean): void => {
    for (const [id, w] of [...waiting]) {
      const live = w.screen === screen || generalizeRoute(w.on.url) === generalizeRoute(page.url) ? sameField(idOf(w.field), page.fields, w.screen === screen) : undefined;
      const withdrawn = !live && w.clicks === clicks && w.on.fields.some((f) => f.key !== w.field.key && page.fields.some((x) => x.key === f.key));
      if (withdrawn || (live && hasEntry(live, page))) waiting.delete(id);
      else if (all || !fillToCome(live ?? w.field, live ? page : w.on)) {
        waiting.delete(id);
        const m = putToPerson(live ?? w.field, live ? page : w.on);
        if (!live) m.screen = w.screen;
      }
    }
  };

  const plannedName = (m: MetField) => m.planned?.targetName ?? m.name;

  const leave = (m: MetField, step: WorkflowStep, why = "needs judgment") => {
    if (m.state !== "missing") {
      m.state = "left";
      m.why = why === "needs judgment" ? LEFT : why;
    }
    hooks.onEvent("note", { skippedJudgment: plannedName(m), requirementId: m.requirements[0]?.id ?? null, ...(m.name !== plannedName(m) ? { liveName: m.name } : {}) }, step.id, `Left "${m.name}" for you (${why})`);
  };

  const leftJudgment = (m: MetField): LeftJudgment => ({ name: m.name, why: m.why, requirementIds: m.requirements.map((r) => r.id), ...(m.plain ? { plain: true } : {}) });

  /** The screen without its judgment fields: where a routine fill may look for its field. */
  const routinePart = (on: PageModel): PageModel => {
    const judged = new Set(on.fields.filter((f) => judgmentOf(f, on)).map((f) => f.key));
    return judged.size ? { ...on, fields: on.fields.filter((f) => !judged.has(f.key)), elements: on.elements.filter((e) => !judged.has(e.key)) } : on;
  };

  /**
   * The live field of a planned fill: by the rules, then by the decision model, then behind the tabs and sections of the
   * screen. A routine fill never finds a judgment field.
   */
  const lookUp = async (action: Action, step: WorkflowStep, ctx: ClickContext, judged: boolean): Promise<SemanticElement | null> => {
    const visible = () => (judged ? page : routinePart(page));
    let field = findField(visible(), action, caps, requirements);
    if (!field && caps.synonyms) {
      field = await decideField(visible(), action, step);
      ctx.decided = Boolean(field);
    }
    if (field || !caps.expand || !caps.synonyms) return field;
    // A vendor update may have moved the field behind a tab or a disclosure: open the one whose name matches the field or the step.
    const byName = revealCandidate(page, [action.targetName ?? "", step.title]);
    // Try the best-named opener first, then the few remaining closed tabs (tabs are reversible and never commit).
    const openers = [byName, ...page.actions.filter((a) => a.role === "tab" && a.expanded !== true && !a.disabled && a.key !== byName?.key)].filter((a): a is SemanticElement => Boolean(a && a.pressed === undefined && !holdsJudgment(a)));
    const view = viewNow();
    lookedFrom ??= view;
    for (const opener of openers) {
      if (!(await open(opener, step))) continue;
      field = findField(visible(), action, caps, requirements);
      if (field) {
        hooks.onEvent("action_regrounded", { from: action.targetName, to: field.key, toName: field.name, change: { type: "ui_element_moved", screen: step.route ?? null, affectedStep: step.id, detectedAt: Date.now(), risk: "low", via: opener.name } }, step.id, `Found "${action.targetName}" behind "${opener.name}"`);
        return field;
      }
      field = await decideField(visible(), action, step, opener.name);
      if (field) {
        ctx.decided = true;
        return field;
      }
    }
    await putBack(view, step);
    return null;
  };

  /** A tab or a button that chooses a judgment value is no way to look around; neither is a toggle button, which holds a value of its own. */
  const holdsJudgment = (a: SemanticElement) => Boolean(choiceAt(a.key, page)) || chosenBy(a, page).length > 0;

  /** The tabs and sections the run has opened to look, each tab with the one of its list that was open. */
  const looked: { opener: SemanticElement; was?: SemanticElement }[] = [];
  interface View { looked: number; entries: number }
  const viewNow = (): View => ({ looked: looked.length, entries });
  /** The view before the first look since the run last moved on. */
  let lookedFrom: View | null = null;
  const shownBeside = (tab: SemanticElement, on = page) => besides(tab, on).find((a) => a.expanded === true);

  /** Looking is not choosing: where nothing was entered since, the sections opened to look are closed and the tabs are as they were. */
  const putBack = async (view: View, step: WorkflowStep): Promise<void> => {
    const since = looked.splice(view.looked);
    if (view.entries !== entries) return;
    const isOpen = (x: SemanticElement) => page.actions.some((a) => a.key === x.key && a.expanded === true);
    for (const { opener } of since.reverse()) if (opener.role !== "tab" && isOpen(opener)) await turn(opener, step, "Close section");
    const lists = new Map(since.flatMap(({ was }) => (was ? [[[was.dialogName, was.region].join("\n"), was] as const] : [])));
    for (const was of lists.values()) if (!isOpen(was)) await turn(was, step, "Open tab");
  };

  /** Opens a tab or a section to look; true when the screen was read again. */
  const open = async (opener: SemanticElement, step: WorkflowStep): Promise<boolean> => {
    const was = opener.role === "tab" ? shownBeside(opener) : undefined;
    const opened = await turn(opener, step, `Open ${opener.role === "tab" ? "tab" : "section"}`);
    if (opened) looked.push({ opener, was });
    return opened;
  };

  const turn = async (opener: SemanticElement, step: WorkflowStep, what: string): Promise<boolean> => {
    const opened = await perform({ kind: "click", target: opener.key, targetName: opener.name, targetRole: opener.role, targetCommit: false, label: `${what} ${opener.name}` }, step);
    if (!opened.ok || !opened.page) return false;
    page = opened.page;
    seenOpen.add(opener.key);
    // What appears is part of the form, whatever the run was looking for.
    if (!simulated && !policy.leave) lookAround(step);
    return true;
  };

  /** Before the run moves on from a screen. */
  const doneLooking = async (step: WorkflowStep): Promise<void> => {
    if (lookedFrom) await putBack(lookedFrom, step);
    looked.length = 0;
    lookedFrom = null;
  };

  /**
   * A tab of the plan that brought up nothing may be a choice: on a form it is taken back and asked about. It is a way
   * through the form when it shows other fields, or the control a later action of the step needs.
   */
  const questionTab = async (before: PageModel, step: WorkflowStep): Promise<void> => {
    const tab = page.actions.find((a) => a.role === "tab" && a.key === lastClicked?.key);
    const was = tab && shownBeside(tab, before);
    const isForm = page.actions.some((a) => a.commit) || page.fields.some((f) => f.required || f.inForm);
    if (!tab || !was || was.key === tab.key || !isForm) return;
    const isNew = (key: string) => !before.elements.some((b) => b.key === key);
    if (page.fields.some((f) => isNew(f.key)) || before.fields.some((f) => !page.fields.some((x) => x.key === f.key)) || queue.some((a) => a.target && page.actions.some((x) => x.key === a.target) && isNew(a.target))) return;
    await turn(was, step, "Open tab");
    const group = asDoubtful(tab, page);
    if (group) putToPerson(group, page);
  };

  /** A judgment field of the plan: found, it waits for the question; otherwise it is expected later or missing. */
  const planJudgment = async (planned: Action, needed: Requirement[], step: WorkflowStep, ctx: ClickContext): Promise<void> => {
    if (policy.leave) return;
    page = driver.snapshot().page;
    // An updated interface can show the field on an earlier screen than the plan: it was found there, and is done with.
    if (met.some((m) => m.key && m.planned === planned)) return;
    let field = findField(page, planned, caps, requirements);
    if (!field && !routineOnly) {
      field = await lookUp(planned, step, ctx, true);
      // An answer can bring the field on the screen: a switch that shows a section.
      if (!field && met.some((m) => m.state === "open") && (await askJudgment(step)).length) field = await lookUp(planned, step, ctx, true);
    }
    if (field) return void meet(field, page, Array.from(new Set([...needed, ...(judgmentOf(field, page) ?? [])])), planned);
    if (met.some((m) => m.key && !m.planned && needed.every((r) => m.requirements.includes(r) && plannedJudgment.filter((p) => p.requirements.includes(r)).length === 1))) return;
    const later = !routineOnly && canComeLater(step);
    let m = met.find((x) => x.planned === planned);
    if (!m) met.push((m = { name: planned.targetName ?? planned.label, planned, requirements: needed, state: "missing", why: UNFOUND, shownBefore: [] }));
    known = new WeakMap();
    m.state = later ? "later" : "missing";
    m.why = later ? NOT_REACHED : routineOnly ? LEFT : UNFOUND;
    if (later) {
      carried.push({ action: planned, route: step.route });
      hooks.onEvent("note", { deferred: planned.targetName, reason: "not on this screen" }, step.id, `"${planned.targetName}" is not on this screen; Synforma will look for it on the next screens of this form`);
    } else leave(m, step, routineOnly ? "needs judgment" : "it could not be found on this form");
  };

  const isOn = (m: MetField, on: PageModel) => fieldsOf(on).find((f) => metField(f, on) === m);

  /** The closed tabs and sections of the screen. */
  const closedOpeners = () => page.actions.filter((a) => !a.disabled && !a.commit && !a.popup && a.pressed === undefined && ((a.role === "tab" && a.expanded !== true) || (a.role === "button" && a.expanded === false)) && !holdsJudgment(a));

  /** Opens the closed tabs and sections one after the other, also those inside them, until `found` says so. The one that was open is not opened again. */
  const openEach = async (step: WorkflowStep, found: () => boolean, skip: ReadonlySet<string> = new Set()): Promise<void> => {
    const seen = new Set([...skip, ...page.actions.filter((a) => a.expanded).map((a) => a.key)]);
    for (let next = closedOpeners(); !found() && (next = next.filter((a) => !seen.has(a.key))).length; next = closedOpeners()) {
      seen.add(next[0].key);
      await open(next[0], step);
    }
  };

  /** Brings a field that was seen before back on the screen: another tab or a closed section may cover it. */
  const reach = async (m: MetField, step: WorkflowStep): Promise<SemanticElement | undefined> => {
    page = driver.snapshot().page;
    if (m.route !== generalizeRoute(page.url)) return undefined;
    await openEach(step, () => Boolean(isOn(m, page)));
    return isOn(m, page);
  };

  /** Enters a person's value in its field, if the live field can take it and keeps it; anything else leaves the field to the person. */
  const enterAnswer = async (m: MetField, answer: string, step: WorkflowStep, written = false): Promise<void> => {
    const view = viewNow();
    let live = await reach(m, step);
    if (!live && canStepBack()) {
      await putBack(view, step);
      let found = false;
      await stepBack(step, async () => {
        live = await reach(m, step);
        if (!live) return true;
        found = true;
        await putAnswer(m, answer, live, step, written);
        return false;
      });
      if (!found) leave(m, step, MOVED_ON);
      return;
    }
    if (!live) {
      leave(m, step, "it is no longer on this screen");
      return putBack(view, step);
    }
    if (!(await putAnswer(m, answer, live, step, written))) return putBack(view, step);
  };

  /** Enters the answer in a field that is on the screen; false when it could not be tried. */
  const putAnswer = async (m: MetField, answer: string, live: SemanticElement, step: WorkflowStep, written = false): Promise<boolean> => {
    const value = locked(live) ? null : usableAnswer(answer, live);
    if (value === null) {
      leave(m, step, locked(live) ? FIXED : "the field cannot take the value given");
      return false;
    }
    m.shownBefore = page.definitions;
    const member = choicesOn(page).find((c) => c.field.key === live.key)?.members.find((x) => x.name === value);
    const pick = live.role === "combobox" || live.role === "radio";
    const box = live.role === "checkbox" || live.role === "switch";
    const target = member ?? live;
    const label = `${live.name} ← ${m.requirements.length ? `requirement ${m.requirements.map((r) => requirementNumber(r.id)).join(", ")}, ` : ""}a person's decision`;
    const action: Action = { kind: member ? "click" : pick ? "select" : box ? "check" : "type", target: target.key, targetName: target.name, targetRole: target.role, targetRegion: target.region, ...(member ? {} : { value }), label };
    const ctx: ClickContext = { planned: m.planned ?? action, commit: false, approvals: [], alertsBefore: page.alerts, decided: false, person: { field: m, value, written, ...(member ? { choice: { key: live.key, from: live.value ?? "" } } : {}) } };
    let r = await perform(action, step, ctx);
    if (!r.ok && !r.refused) {
      await driver.waitForSettle(600);
      r = await perform(action, step, ctx);
    }
    page = r.page ?? driver.snapshot().page;
    const now = isOn(m, page);
    if (!r.ok || (now && !holds(now, value))) {
      for (const [id, c] of collected) if (c.met === m) collected.delete(id);
      const other = r.ok && now && holdsSomething(now) && textIn(now) !== textIn(live);
      leave(m, step, other ? "the application shows it in another way than the value given" : "the field did not take the value given");
      return true;
    }
    Object.assign(m, { state: "answered", answer: value, readBack: undefined });
    return true;
  };

  /** What a person wrote in the work context under exactly this field's name, unless it already went into another one. */
  const entryFor = (m: MetField): string | null => {
    // It stands for a field only when no other one is called so, on the screen, met earlier or planned.
    const called = (name: string | undefined) => wordsOf(name ?? "").join(" ") === wordsOf(m.name).join(" ");
    const namesakes = fieldsOf(page).some((f) => called(f.name) && metField(f, page) !== m) || met.some((x) => x !== m && x.key && called(x.name)) || plannedJudgment.some((p) => called(p.action.targetName) && p.action.target !== (m.planned?.target ?? m.key));
    const entry = namesakes ? null : personEntryFor(written, m);
    if (!entry || (usedEntries.get(entry.key) ?? m) !== m) return null;
    values.add(m.name, entry.value);
    if (!m.live || usableAnswer(entry.value, m.live) === null) return null;
    usedEntries.set(entry.key, m);
    return entry.value;
  };

  /** Waits for an answer, but not past the end of the run. */
  const unlessStopped = <T>(answer: Promise<T>): Promise<T> =>
    new Promise((resolve, reject) => {
      const stopped = () => reject(new Error("aborted"));
      if (opts.signal?.aborted) return stopped();
      opts.signal?.addEventListener("abort", stopped, { once: true });
      answer.then(resolve, reject).finally(() => opts.signal?.removeEventListener("abort", stopped));
    });

  /**
   * Settles the fields of the person's that are open: with what they wrote for them, then in one question for all others
   * on the screen; without somebody to ask they are left. `next` is the click the run is about to make: a box on the screen
   * of a commit waits for its approval. `all`: nothing waits for a later fill of the plan any more. Asked again only about
   * fields that an answer brought up. Returns the fields that were answered.
   */
  const askJudgment = async (step: WorkflowStep, next?: Action, all = false): Promise<MetField[]> => {
    if (simulated || policy.leave) return [];
    const before = met.filter((m) => m.state === "answered");
    await settle(step, next, all);
    return met.filter((m) => m.state === "answered" && !before.includes(m));
  };

  /** A box of the commit screen that no requirement asks for is ticked in the approval, by the person. One that is ticked already is asked about like any choice. */
  const isTickable = (m: MetField) => requireApproval && m.live?.role === "checkbox" && !m.live.checked && !m.requirements.length && !locked(m.live);
  const ticksAtApproval = (m: MetField) => isTickable(m) && Boolean(isOn(m, page));

  /** A shorter wizard can hold the plan's commit under another name on this screen already: there is no way forward but that. */
  const endsHere = (step: WorkflowStep) => steps.some((x) => x.commit && x.index >= step.index) && !wayThrough("forward") && page.actions.some((a) => a.commit && !a.disabled && a.role === "button");

  const settle = async (step: WorkflowStep, next: Action | undefined, all: boolean): Promise<void> => {
    const commits = () => !routineOnly && (next && step.commit && isCommitAction(next, step) ? Boolean(judge(next)) : steps.some((x) => x.commit && x.actions.some((a) => isCommitAction(a, x) && page.actions.some((c) => c.key === a.target && !c.disabled))) || endsHere(step));
    for (let round = 0; round < 6; round++) {
      lookAround(step);
      putWaiting(all);
      const atCommit = commits();
      for (const m of met) {
        if (atCommit && m.state === "open" && (ticksAtApproval(m) || (!all && isTickable(m) && m.screen === screen))) Object.assign(m, { state: "boxed", why: UNTICKED });
        else if (m.state === "boxed" && all && !(atCommit && ticksAtApproval(m))) Object.assign(m, { state: "open", why: UNDECIDED });
      }
      const open = () => met.filter((m) => m.state === "open");
      if (!open().length) return;
      for (const m of open()) {
        if (!isOn(m, page) && !closedOpeners().length && !canStepBack()) {
          leave(m, step, MOVED_ON);
          continue;
        }
        if (hasTwins(m.live!)) {
          leave(m, step, TWINS);
          continue;
        }
        // Get It Done leaves a judgment to the person, whoever wrote what.
        const entry = routineOnly && !m.plain ? null : entryFor(m);
        if (entry) await enterAnswer(m, entry, step, true);
      }
      const rest = open();
      // A field that offers nothing yet may do so once the others are answered.
      const askable = rest.filter((m) => offeredOptions(m.live!)?.length !== 0);
      if (!hooks.requestJudgment || routineOnly) return rest.forEach((m) => leave(m, step));
      if (!askable.length) return rest.forEach((m) => leave(m, step, "it offers no choice now"));
      const order = (m: MetField) => fieldsOf(page).findIndex((f) => metField(f, page) === m);
      askable.sort((a, b) => order(a) - order(b));
      const keyed = askable.map((m, i) => ({ m, key: askable.slice(0, i).some((x) => x.key === m.key) ? `${m.key}~${i + 1}` : m.key! }));
      hooks.onEvent("note", { judgmentAsked: askable.map((m) => m.name), requirementIds: Array.from(new Set(askable.flatMap((m) => m.requirements.map((r) => r.id)))) }, step.id, `Asked a person to decide: ${askable.map((m) => m.name).join(", ")}`);
      const answer = await unlessStopped(
        hooks.requestJudgment({
          stepId: step.id,
          fields: keyed.map(({ m, key }) => {
            const f = m.live!;
            const options = offeredOptions(f);
            return {
              key,
              name: f.name,
              ...((f.group ?? f.region) ? { section: f.group ?? f.region } : {}),
              ...(sameControlName(plannedName(m), f.name) ? {} : { plannedName: plannedName(m) }),
              role: f.role,
              ...(f.description ? { description: f.description } : {}),
              ...(f.inputType ? { inputType: f.inputType } : {}),
              ...(options ? { options } : {}),
              ...(f.checked !== undefined ? { current: String(f.checked) } : f.value && (!options || holdsChoice(f)) ? { current: f.value } : {}),
              requirements: m.requirements.map(({ id, text, expectation }) => ({ id, text, expectation })),
              ...(m.plain ? { plain: true } : {}),
              ...(f.invalid ? { refused: page.alerts.join(" / ") } : {}),
            };
          }),
        }),
      );
      const given = keyed.map(({ m, key }) => ({ m, value: answer?.[key]?.trim() }));
      for (const { m, value } of given) if (value) values.add(m.name, value);
      const decided = given.filter((g) => g.value).map((g) => g.m.name);
      if (decided.length) hooks.onEvent("note", { judgmentAnswered: decided }, step.id, `A person decided: ${decided.join(", ")}`);
      for (const { m, value } of given) {
        if (value) await enterAnswer(m, value, step);
        else leave(m, step);
      }
    }
  };

  const answeredField = (m: MetField) => ({ name: m.name, role: m.live!.role, group: groupOf(m.live!), members: m.members });
  const reviewOf = (m: MetField, on: PageModel) => says(m, on);
  const says = (m: MetField, on: PageModel) => {
    const said = reviewSays(answeredField(m), m.answer!, on.definitions, m.shownBefore);
    return said === "contradicts" && m.live?.checked !== undefined && isAnothers(on, { key: "", name: m.name, label: m.name, value: m.answer!, source: "person" }, [...collected.values()].filter((c) => c.met !== m)) ? "silent" : said;
  };

  /** Whether the screen shows that an answer stands: in the field, or repeated where the field is gone. One read elsewhere stands while the screen says nothing about it. */
  const stands = (m: MetField, on: PageModel): boolean => {
    const f = isOn(m, on);
    if (f) return holds(f, m.answer!);
    const shown = says(m, on);
    return shown === "repeats" || (shown === "silent" && m.readBack === "elsewhere");
  };

  /**
   * The answers that do not stand, and why. An answer is read from the live field, or from the screen that repeats it when
   * the field is gone. Only what the screen says nothing about is looked for behind its tabs and closed sections, and then
   * on the screens before it, by the form's own way back; the run returns to where it was. A screen that shows something
   * else under the field's name is the last word: no field one step back overrules it. A form that a dialog covers is read
   * where it stands: covered is not gone, and reading is not acting.
   */
  const brokenAnswers = async (step: WorkflowStep): Promise<Map<MetField, string>> => {
    page = driver.snapshot().page;
    const answered = met.filter((m) => m.state === "answered");
    for (const m of answered) m.readBack = undefined;
    const changed = new Set<MetField>();
    const unread = () => answered.filter((m) => !m.readBack && !changed.has(m));
    /** Reads what is on the screen; true while an answer is missing. `repeated`: a screen that repeats an answer counts. */
    const read = (repeated: boolean) => {
      for (const m of unread()) {
        const on = withCovered(page);
        const f = isOn(m, on);
        if (f ? holds(f, m.answer!) : repeated && says(m, on) === "repeats") m.readBack = "elsewhere";
        else if (f) changed.add(m);
      }
      return unread().length > 0;
    };
    const silent = () => unread().filter((m) => says(m, withCovered(page)) === "silent");
    read(true);
    if (silent().length) {
      const view = viewNow();
      await openEach(step, () => !read(true));
      await putBack(view, step);
      if (silent().length)
        await stepBack(step, async () => {
          lookAround(step);
          await openEach(step, () => !read(false));
          return read(false);
        });
    }
    const missing = silent();
    // What stands on the screen now has to stand there until the click.
    const shown = withCovered(page);
    for (const m of answered) if (m.readBack && (isOn(m, shown) || says(m, shown) === "repeats")) m.readBack = "here";
    const why = (m: MetField) => (missing.includes(m) ? UNCONFIRMED : changed.has(m) || isOn(m, shown) ? CHANGED : OTHERWISE);
    return new Map(answered.filter((m) => changed.has(m) || !stands(m, shown)).map((m) => [m, why(m)]));
  };

  /** The step of this form in that direction, by the one reader for it. */
  const wayThrough = (direction: "forward" | "back") => page.actions.find((a) => isFormStep(a, direction));
  const canStepBack = () => Boolean(wayThrough("back"));

  /** Steps back through the form while `visit` misses something, and forward again by as many screens. */
  const stepBack = async (step: WorkflowStep, visit: () => Promise<boolean>): Promise<void> => {
    const through = async (c: SemanticElement): Promise<boolean> => {
      const was = page.fingerprint + page.headings.join() + page.fields.map((f) => f.key).join();
      const r = await perform({ kind: "click", target: c.key, targetName: c.name, targetRole: "button", targetCommit: false, label: `Go through the form (${c.name})` }, step);
      page = r.page ?? driver.snapshot().page;
      return r.ok && was !== page.fingerprint + page.headings.join() + page.fields.map((f) => f.key).join();
    };
    const filled = [...collected.values()].filter((c) => !c.kept && heldNow(c, page) === c.value);
    const at = { screen, ways: [...ways] };
    let back = 0;
    const isOpen = (i: number) => at.ways[at.ways.length - 1 - i] !== false;
    for (let c = wayThrough("back"); c && isOpen(back) && back < 6 && (await through(c)); c = wayThrough("back")) {
      back += 1;
      if (!(await visit())) break;
    }
    for (let c = wayThrough("forward"); c && back > 0 && (await through(c)); c = wayThrough("forward")) back -= 1;
    ({ screen, ways } = at);
    // A form that builds its last screen anew has lost what the run entered there. It was this look that emptied it.
    for (const c of filled) {
      const f = fieldOfEntry(c, page);
      if (!f || holds(f, c.value)) continue;
      if (c.met) await enterAnswer(c.met, c.value, step, c.source === "context");
      else if (c.planned) await perform({ kind: f.options ? "select" : f.checked !== undefined ? "check" : "type", target: f.key, targetName: f.name, targetRole: f.role, value: c.value, label: `Enter ${f.name} again` }, step, { planned: c.planned, field: idOf(f), commit: false, approvals: [], alertsBefore: page.alerts, decided: false, source: c.source });
    }
    page = driver.snapshot().page;
  };

  /** Looks behind the closed tabs and sections the run has not seen open since it last entered something or moved on. */
  const lookBehind = async (step: WorkflowStep): Promise<void> => {
    const view = viewNow();
    await openEach(step, () => false, seenOpen);
    await putBack(view, step);
  };

  /**
   * What keeps a run from submitting: every field of the person's met so far, or planned in this step, that nobody has
   * answered for this run or that holds something else than the answer. A field the look itself turns up is asked about.
   * An answer to a judgment field that nothing shows any more ends the run, whoever approves. One to a field that asks for
   * no judgment is in the approval as not visible; where nobody approves, the run ends for that, too.
   */
  const openJudgment = async (step: WorkflowStep, next: Action): Promise<LeftJudgment[]> => {
    let broken = new Map<MetField, string>();
    for (let round = 0; round < 4; round++) {
      if (policy.leave) {
        // The person has just approved what stands here; nothing is opened and nobody is asked.
        broken = await brokenAnswers(step);
        break;
      }
      // What the approval shows is read from here on.
      readings.clear();
      lookAround(step);
      await lookBehind(step);
      putWaiting(true);
      broken = await brokenAnswers(step);
      // The boxes go into the approval as they stand on the screen: the tab they are on is opened for it.
      const hidden = met.find((m) => m.state === "boxed" && !isOn(m, page));
      if (hidden) await reach(hidden, step);
      if (!met.some((m) => m.state === "open" || (m.state === "boxed" && !ticksAtApproval(m)))) break;
      await askJudgment(step, next, true);
    }
    const open: LeftJudgment[] = [];
    const answered = (r: Requirement) => met.some((m) => m.state === "answered" && m.requirements.includes(r));
    for (const m of met) {
      const listed = broken.get(m) === UNCONFIRMED && requireApproval && m.plain;
      const why = m.state === "answered" ? (listed ? undefined : broken.get(m)) : (m.state === "boxed" && ticksAtApproval(m)) || m.state === "declined" || (m.state === "fixed" && m.requirements.every(answered)) ? undefined : m.why;
      // A person who does a step themselves reads in the approval what was left to them.
      if (why && (wholeAgentRun || m.state === "answered")) open.push({ ...leftJudgment(m), why });
    }
    if (!wholeAgentRun) return open;
    // A record that was submitted, and is shown again before the next submission, still has to say what was decided for it.
    for (const m of submittedAnswers) {
      if (!met.some((x) => plainName(x.name) === plainName(m.name)) && says(m, page) === "contradicts") open.push({ ...leftJudgment(m), why: OTHERWISE });
    }
    // Where nobody approves, nobody reads what goes along undecided.
    if (!requireApproval) for (const u of undecided(generalizeRoute(page.url)).filter((x) => !open.some((o) => o.name === x.name))) open.push({ name: u.name, why: u.why, requirementIds: [] });
    for (const action of queue) {
      const needed = judgmentOfAction(action);
      const field = needed.length ? findField(page, action, caps, requirements) : null;
      if (needed.length && !(field && metField(field, page)) && !met.some((m) => m.planned === action)) open.push({ name: action.targetName ?? action.label, why: NOT_REACHED, requirementIds: needed.map((r) => r.id) });
    }
    return open;
  };

  /** Judgment requirements that no action of the plan and no field of the form answers, in this run or in the one that left fields to the person. */
  const unansweredRequirements = (): Requirement[] => {
    if (simulated) return [];
    const now = driver.snapshot().page;
    const left = (policy.leave ?? []).map((name) => asField(name));
    return requirements.filter(
      (r) =>
        r.judgment &&
        !plannedJudgment.some((p) => p.requirements.includes(r)) &&
        ![...met, ...submittedAnswers].some((m) => m.requirements.includes(r)) &&
        !left.some((f) => judgmentAnsweredBy([r], f).length) &&
        !(policy.leave && now.fields.some((f) => judgmentOf(f, now)?.includes(r))),
    );
  };
  /** Judgment requirements whose field the plan reaches later in this run: nobody has judged them yet, and approving a click before that does not. */
  const pendingRequirements = (): Requirement[] => {
    if (simulated) return [];
    const toCome = steps.filter((x) => current && x.index > current.index).flatMap((x) => x.actions);
    return requirements.filter((r) => r.judgment && ![...met, ...submittedAnswers].some((m) => m.requirements.includes(r)) && plannedJudgment.some((p) => p.requirements.includes(r) && toCome.includes(p.action)));
  };
  /** Lists the application has filled and the run did not touch. */
  const filledByItself = (on: PageModel) => fieldsOf(on).filter((f) => f.options && holdsSomething(f) && !metField(f, on) && !entryIn(f, on)).map((f) => f.name);
  const unique = (names: string[]) => Array.from(new Set(names));
  /**
   * What the person states by approving about a requirement that no field could be put under: that they have judged it.
   * With it goes what Synforma knows: the fields they were asked about and what became of them, and the fields nobody was
   * asked about that hold something (a filter, a search, a list the application has filled).
   */
  const statementsFor = (unanswered: Requirement[]): NonNullable<ApprovalRequest["statements"]> => {
    const on = driver.snapshot().page;
    const decided = unique(met.filter((m) => m.state === "answered").map((m) => m.name));
    const left = unique([...met.filter((m) => !["answered", "fixed", "boxed"].includes(m.state)).map((m) => m.name), ...(policy.leave ?? [])]);
    return unanswered.map((r) => {
      const maybe = unique([...[...passedBy].filter(([, p]) => p.requirements.includes(r)).map(([name]) => name), ...filledByItself(on)]).filter((n) => !decided.includes(n) && !left.includes(n));
      if (pendingRequirements().includes(r)) return { requirementId: r.id, text: r.text, pending: true };
      return { requirementId: r.id, text: r.text, ...(decided.length ? { decided } : {}), ...(left.length ? { left } : {}), ...(maybe.length ? { maybe } : {}) };
    });
  };
  /**
   * Judgment fields that go along although nobody decided them in this run: what nobody can change, what the run passed on
   * a screen that did not look like the form's (`route`: only at that address), and, where a person runs it, what was left to them.
   */
  const undecided = (route?: string): NonNullable<ApprovalRequest["undecided"]> => {
    const said = (m: MetField) => (m.live && holdsSomething(m.live) ? { value: textIn(m.live) } : {});
    return [
      ...met.filter((m) => m.state === "fixed" && m.live && holdsSomething(m.live)).map((m) => ({ name: m.name, ...said(m), why: FIXED })),
      ...[...passedBy].filter(([, p]) => !route || p.route === route).map(([name, p]) => ({ name, value: p.value, why: PASSED })),
      ...(wholeAgentRun ? [] : met.filter((m) => !["answered", "fixed", "boxed"].includes(m.state)).map((m) => ({ name: m.name, why: m.why }))),
    ];
  };
  const requirementName = (r: Requirement) => `Requirement ${requirementNumber(r.id)} ("${r.text}")`;

  /** Ends the run where only a person can go on, and says what the run did until then. */
  const stopForJudgment = (open: LeftJudgment[], step: WorkflowStep, control?: string): RunnerResult => {
    const names = Array.from(new Set(open.map((l) => l.why))).map((why) => open.filter((l) => l.why === why).map((l) => l.name).join(", ") + (why === LEFT ? "" : ` (${why})`));
    const reason = `Left for you: ${names.join("; ")}. Synforma does not choose ${open.length === 1 ? "this" : "these"}.`;
    const error = `${reason} ${submittedText(consequential(), said)}`;
    hooks.onEvent("run_abandoned", { reason: JUDGMENT_STOP, fields: open, ...(control ? { control } : {}) }, step.id, error);
    hooks.onStep?.(step, "failed");
    return { outcome: "abandoned", requirementsMet: [], ...ending(), failedStepId: step.id, error, reason, leftForYou: open };
  };

  /** Whether the application answered a click with something it had not said before, or by marking a field. */
  const refusedClick = (before: PageModel, after: PageModel, alertsBefore: string[]): boolean =>
    after.alerts.some((a) => !alertsBefore.includes(a)) || after.fields.some((f) => f.invalid && !before.fields.some((b) => b.key === f.key && b.invalid));

  /** The person's fields a refusal is about; no repair may fill them. One that was answered because of it gets another try first. */
  const waitingForPerson = (on: PageModel, before: PageModel, alertsBefore: string[], justAnswered: MetField[] = []): LeftJudgment[] => {
    const complaint = on.alerts.some((a) => !alertsBefore.includes(a) && !saysDone(a));
    const isPersons = (f: SemanticElement) => Boolean(metField(f, on) ?? judgmentOf(f, on)) || (!hasEntry(f, on) && !fillToCome(f, on));
    const declined = (f: SemanticElement) => metField(f, on)?.state === "declined" && !f.checked;
    const wanted = on.fields.filter((f) => ((f.invalid && !before.fields.some((b) => b.key === f.key && b.invalid)) || (complaint && ((f.required && isEmpty(f)) || declined(f)))) && isPersons(f) && !justAnswered.includes(metField(f, on)!) && metField(f, on)?.state !== "boxed");
    return wanted.map((f) => ({ name: f.name, why: metField(f, on)?.state === "answered" ? "the application did not accept your answer" : declined(f) ? UNTICKED : "the application does not go on without it", requirementIds: (judgmentOf(f, on) ?? []).map((r) => r.id) }));
  };

  /**
   * The work context for one routine field: nothing in it that names or answers a judgment, and no entry of a person's that
   * another field of the form is called by. An entry that fits loosely ("deliveryDate" for "Requested delivery date") is
   * used when no field has its exact name; otherwise a date the person wrote would be replaced with a made-up one.
   */
  const contextFor = (f: SemanticElement | undefined): Record<string, string> => {
    if (simulated) return context;
    const judged = [...plannedJudgment.map((p) => p.action.targetName ?? ""), ...met.map((m) => m.name)];
    const names = [...fieldsOf(page).map((x) => x.name), ...workflow.steps.flatMap((s) => s.actions.filter(isFill).map((a) => a.targetName ?? ""))];
    // An entry under the name of a field the plan fills for another requirement is that field's, whatever else scores on it.
    const bound = workflow.steps.flatMap((s) => s.actions.filter((a) => a.targetName && boundTo(a, asField(a.targetName), "")).map((a) => a.targetName!));
    const usable = routineContext(context, requirements, (key) => judged.some((name) => namesField(key, name)) || (!bound.some((name) => namesField(key, name)) && judgmentAnsweredBy(requirements, asField(wordsOf(key).join(" "))).length > 0));
    return Object.fromEntries(Object.entries(usable).filter(([key]) => !opts.personKeys?.includes(key) || (f && namesField(key, f.name)) || !names.some((name) => namesField(key, name))));
  };

  /** Repairs what the application complains about; a field the repair may not fill is asked about. True when something was entered. */
  const repair = async (step: WorkflowStep): Promise<boolean> => {
    const fixed = await repairRoutine(step);
    return (met.some((m) => m.state === "open") && (await askJudgment(step)).length > 0) || fixed;
  };
  const repairRoutine = (step: WorkflowStep) => {
    // Only what the plan binds is an agent's to enter again. The entry keeps the requirement it was made for.
    const planOf = (f: SemanticElement): Action | undefined => {
      const entry = metField(f, page) ? undefined : entryIn(f, page);
      return entry?.bound ? (repaired.has(entry.id) ? undefined : entry.planned) : entry ? undefined : fillToCome(f, page);
    };
    return repairValidation(page, requirements, { contextFor, personKeys: opts.personKeys, planOf: simulated ? undefined : planOf }, (action, source, f) => {
      const planned = simulated ? { ...action, value: undefined } : planOf(f)!;
      repaired.add(entryIn(f, page)?.id ?? fieldId(f, page.url));
      // The fill was still to come, and is made with this.
      finishedFills.add(planned);
      return perform(action, step, { planned, field: idOf(f), commit: false, approvals: [], alertsBefore: page.alerts, decided: false, source });
    }, (f) => simulated || (Boolean(planOf(f)) && !judgmentOf(f, page)));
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

  /** Whether the last click was of a class that can submit. */
  const submits = () => Boolean(lastClicked && isGated(lastClicked.actionClass));

  /**
   * After a consequential click. The person's answers stand until the last commit of the plan is accepted: a control that
   * saves and continues, adds a line or opens a confirmation ends nothing. Only a field the plan fills once more, for
   * another record, is asked about once more, and a field at another address is another one from then on.
   */
  const closeRecord = (step: WorkflowStep, before: PageModel, ctx: ClickContext, taken: boolean): void => {
    const news = page.alerts.filter((a) => !ctx.alertsBefore.includes(a));
    const moved = generalizeRoute(page.url) !== generalizeRoute(before.url);
    const emptied = before.fields.some((f) => holdsSomething(f) && !page.fields.some((x) => x.key === f.key && holdsSomething(x)));
    if (!ctx.commit && !news.some(saysDone) && !(lastClicked?.model?.commit && (news.length || moved || emptied))) return;
    const accepted = news.some(saysDone) || moved || (!news.length && ctx.commit && taken);
    const later = steps.filter((x) => x.index > step.index);
    const last = !later.some((x) => x.commit) && !queue.some((a) => a.targetCommit);
    if (last && !accepted) return;
    const toCome = [...queue, ...later.flatMap((x) => x.actions)].filter(isFill);
    const again = (planned: Action | undefined) => Boolean(planned && toCome.some((a) => a !== planned && a.target === planned.target && a.targetName === planned.targetName));
    const ended = met.filter((m) => last || again(m.planned));
    submittedAnswers.push(...ended.filter((m) => m.state === "answered"));
    for (const m of ended) met.splice(met.indexOf(m), 1);
    if (accepted && moved) for (const m of met) m.saved = true;
    known = new WeakMap();
    readings.clear();
    for (const [id, c] of [...collected]) if (last || (c.met ? ended.includes(c.met) : accepted && again(c.planned))) collected.delete(id);
    if (!last) return;
    passedBy.clear();
    seenOpen.clear();
    waiting.clear();
  };

  /**
   * The approval gate, in front of every click; returns how the run ends, or null when the click may be tried. Classes C
   * and D follow the Autonomy Contract the way a commit does: "never" is not performed, anything else waits for approval
   * (unless this run's commits are automatic). An approval counts for the live control it was given for and no other. An
   * entry that takes effect at once waits for the same approval; it submits nothing, so the form is not gone through for it.
   */
  const gate = async (action: Action, step: WorkflowStep, ctx: ClickContext): Promise<RunnerResult | null> => {
    let live = judge(action, ctx);
    if (!live || !isGated(live.actionClass)) return null;
    const { name } = live;
    const abandon = (error: string): RunnerResult => {
      hooks.onStep?.(step, "failed");
      return { outcome: "abandoned", requirementsMet: [], ...ending(), failedStepId: step.id, error };
    };
    const forbidden = ({ actionClass, name, why }: Verdict): RunnerResult | null => {
      if (policyFor(policy.trust?.contract, actionClass) !== "never") return null;
      hooks.onEvent("run_abandoned", { reason: "contract forbids autonomy", actionClass, control: name, why }, step.id, `Synforma did not activate "${name}" (${why}): the Autonomy Contract never lets it perform ${actionClass} actions`);
      return abandon("Autonomy Contract: never");
    };
    const never = forbidden(live);
    if (never) return never;
    // With approvals off nobody would be asked, and nobody agrees for a person.
    if (live.agrees && !requireApproval && !simulated) return stopForJudgment([{ name, why: AGREEMENT, requirementIds: [] }], step, name);
    const entry = isFill(action);
    const pending = entry ? [] : pendingRequirements();
    if (!routineOnly && !simulated && !entry) {
      const open = await openJudgment(step, action);
      if (open.length) return stopForJudgment(open, step, name);
      // Where nobody approves, nobody can state that they have judged it.
      const unjudged = requireApproval ? [] : [...unansweredRequirements().map((r) => ({ r, why: "no field was found for it" })), ...(wholeAgentRun ? pending.map((r) => ({ r, why: NOT_REACHED })) : [])];
      if (unjudged.length) return stopForJudgment(unjudged.map(({ r, why }) => ({ name: requirementName(r), why, requirementIds: [r.id] })), step, name);
      // Looking for an answer behind a tab can have changed the screen.
      live = judge(action, ctx);
      if (!live) return null;
      const changed = forbidden(live);
      if (changed) return changed;
    }
    // Before the commit nothing is stated for the person; what Get It Done left is named in the request for the commit.
    const unanswered = routineOnly || entry ? [] : [...unansweredRequirements(), ...pending];
    const now = live;
    const { actionClass, why } = now;
    const stated = unanswered.every((r) => ctx.stated?.includes(r.id));
    const fields = entry ? [{ id: `entry:${now.key}`, key: now.key, name, label: name, value: action.value ?? "", source: ctx.source ?? ("rule" as const) }] : approvalFields();
    const boxes = ctx.commit ? boxesHere() : [];
    // An approval counts for the values it showed: one that changed since, and any that was entered since, is shown again.
    const outside = ctx.shown ? [] : changedOutside();
    const ownEntry = (f: ApprovalField & { id: string }) => !collected.get(f.id)?.kept;
    const seenOutside = (f: ApprovalField) => policy.ticked?.includes(f.name) || policy.approvedValues?.fields.some((x) => x.name === f.name && x.value === f.value);
    const shown = simulated || (ctx.shown ? fields.every((f) => (!ownEntry(f) && !ctx.shown!.has(f.id)) || (ctx.shown!.get(f.id) === f.value && !(f.unread && ctx.visible!.has(f.id)))) : !outside.length && fields.every((f) => !ownEntry(f) || seenOutside(f)));
    if (!requireApproval || (ctx.approvals.some((a) => approvalCovers(a, now)) && shown && !boxes.length && (stated || !wholeAgentRun))) {
      ctx.passed = identityOf(now);
      return null;
    }
    // A dialog that waits for an answer stops the routine work for good. Whoever asked for that work is there to give it.
    if (routineOnly && !now.answers && !now.agrees) {
      hooks.onEvent("run_abandoned", { reason: "needs approval", actionClass, control: name, why }, step.id, `Left "${name}" for you (${why})`);
      return abandon(`"${name}" is not routine: ${why}`);
    }
    const request = approvalText(live, action, ctx, !ctx.approvals.some((a) => approvalCovers(a, now)) ? undefined : !shown ? "values" : boxes.length ? "boxes" : undefined);
    // What was shown outside the run is shown again with what changed in it.
    const again = outside.length ? policy.approvedValues!.fields.filter((f) => !fields.some((x) => x.key === f.key && x.name === f.name)).map((f) => outside.find((o) => o.label === f.label) ?? f) : [];
    const rows = [...again, ...fields.map(withoutId)];
    const statements = statementsFor(unanswered);
    const named = new Set(statements.flatMap((s) => [...(s.left ?? []), ...(s.maybe ?? [])]));
    const open = routineOnly || entry ? [] : undecided().filter((u) => !named.has(u.name));
    const summary = [request.summary, ...statements.map(statementText), undecidedText(open)].filter(Boolean).join(" ");
    const decidedByPerson = rows.filter(byPerson).map((f) => f.label);
    hooks.onEvent("approval_requested", { payload: storedPayload(rows), sources: Object.fromEntries(rows.map((f) => [f.label, f.source])), ...(decidedByPerson.length ? { decidedByPerson } : {}), ...(unanswered.length ? { statements: unanswered.map((r) => r.id) } : {}), ...(boxes.length ? { boxes: boxes.map((b) => b.name) } : {}), ...(open.length ? { undecided: open.map((u) => u.name) } : {}), actionClass, control: live.name, why, ...(request.plannedName ? { plannedName: request.plannedName } : {}) }, step.id, `Approval requested: ${request.title}`);
    const visible = new Set([...collected.values()].filter((c) => heldNow(c, withCovered(page)) !== undefined).map((c) => c.id));
    const given = await hooks.requestApproval({ stepId: step.id, ...request, ...(now.dialogText ? { dialogText: now.dialogText } : {}), summary, payload: Object.fromEntries(rows.map((f) => [f.label, f.value])), fields: rows, ...(statements.length ? { statements } : {}), ...(open.length ? { undecided: open } : {}), ...(boxes.length ? { boxes } : {}) });
    if (given === "denied") {
      hooks.onEvent("approval_denied", {}, step.id, "Approval denied");
      hooks.onEvent("run_abandoned", { reason: "approval denied" }, step.id);
      return { outcome: "abandoned", requirementsMet: [], ...ending(), failedStepId: step.id, error: "Approval denied" };
    }
    hooks.onEvent("approval_granted", {}, step.id, "Approval granted");
    ctx.approvals.push(identityOf(live));
    ctx.passed = identityOf(live);
    ctx.stated = unanswered.map((r) => r.id);
    ctx.visible = visible;
    ctx.shown = new Map(fields.map((f) => [f.id, f.value]));
    return tickBoxes(boxes, typeof given === "object" ? given.ticked : [], step, ctx, name);
  };

  /** The boxes on this screen that wait for the approval. */
  const boxesHere = (): ApprovalBox[] => {
    page = driver.snapshot().page;
    return met.flatMap((m) => {
      const f = m.state === "boxed" ? isOn(m, page) : undefined;
      return f ? [{ key: f.key, name: f.name, ...((f.group ?? f.region) ? { section: f.group ?? f.region } : {}), ...(f.required || f.invalid ? { required: true } : {}), ...(isStatement(f) ? { statement: true } : {}) }] : [];
    });
  };

  /** The boxes this run left on the commit screen: the approval that is asked for after it shows them to be ticked. */
  const boxesLeft = (): ApprovalBox[] => {
    for (const m of met) if (m.state === "left" && ticksAtApproval(m)) m.state = "boxed";
    return boxesHere();
  };

  /** Before the run leaves a screen: what is open on it is settled. Where a person is at it themselves, also what stands behind a closed tab is named. */
  const leaveScreen = async (step: WorkflowStep, next?: Action): Promise<void> => {
    if (!simulated && !policy.leave && !wholeAgentRun && (step.commit || stepActions.some(isFill))) await lookBehind(step);
    await askJudgment(step, next);
  };

  /** Ticks the boxes the person ticked in the approval, and no other. Without one the form requires, the run ends. */
  const tickBoxes = async (boxes: ApprovalBox[], ticked: readonly string[], step: WorkflowStep, ctx: ClickContext, control: string): Promise<RunnerResult | null> => {
    const open: LeftJudgment[] = [];
    for (const box of boxes) {
      const m = met.find((x) => x.state === "boxed" && x.key === box.key);
      if (!m) continue;
      if (ticked.includes(box.key)) {
        await enterAnswer(m, "true", step);
        if (m.state !== "answered") open.push(leftJudgment(m));
        // The approval showed it: what the person ticked there is approved with the rest.
        for (const c of [...collected.values()].filter((x) => x.met === m)) {
          ctx.shown!.set(c.id, c.value);
          ctx.visible!.add(c.id);
        }
      } else if (box.required) {
        Object.assign(m, { state: "left", why: UNTICKED });
        open.push(leftJudgment(m));
      } else m.state = "declined";
    }
    return open.length ? stopForJudgment(open, step, control) : null;
  };

  /** The boxes a person ticked in an approval that was given outside the run. */
  const tickApproved = async (step: WorkflowStep): Promise<void> => {
    page = driver.snapshot().page;
    for (const name of policy.ticked ?? []) {
      const boxes = page.fields.filter((f) => f.role === "checkbox" && f.name === name);
      if (boxes.length !== 1 || boxes[0].checked) continue;
      const m = putToPerson(boxes[0], page);
      if (m.state !== "answered") await enterAnswer(m, "true", step);
      page = driver.snapshot().page;
    }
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
      // Nobody is asked to approve a click that is not made anyway.
      const model = isKeyPress(action) ? undefined : judge(action, ctx)?.model;
      const stop = ((isActivation(action) || isFill(action)) && !ctx.person && !writeRefusal(model, action, ctx)) || isKeyPress(action) ? await gate(action, step, ctx) : null;
      if (stop) return { r, stop };
      await openMenuFor(action, step, ctx);
      r = await perform(action, step, ctx);
      if (!r.refused || ctx.guarded || (isFill(action) && !isGated(judge(action, ctx)?.actionClass ?? "A_read"))) break;
    }
    return { r, stop: null };
  };

  for (const step of steps) {
    hooks.onEvent("step_entered", { title: step.title, mode: step.mode }, step.id, step.title);
    hooks.onStep?.(step, "entered");
    page = driver.snapshot().page;
    const carriedHere = carried.filter((c) => c.route === step.route).map((c) => c.action);
    if (carriedHere.length) carried.splice(0, carried.length, ...carried.filter((c) => c.route !== step.route));

    // Trust decision for this step (Autonomy Contract + evidence). Conflicting sources stop autonomy.
    if (policy.trust) {
      const trust = stepTrust(step, workflow, policy.trust.contract, policy.trust.claims);
      hooks.onEvent("trust_decision", { decision: trust.decision, risk: trust.risk, reasons: trust.reasons, actionClass: trust.actionClass }, step.id, `Trust: ${trust.decision} (${trust.actionClass})`);
      if (trust.decision === "stop") {
        hooks.onEvent("run_abandoned", { reason: "conflicting sources", details: trust.reasons }, step.id, trust.reasons[0]);
        hooks.onStep?.(step, "failed");
        return { outcome: "abandoned", requirementsMet: [], ...ending(), failedStepId: step.id, error: trust.reasons[0] };
      }
      if (trust.decision === "guide" && opts.actor === "agent" && !policy.steps) {
        const cls = trust.actionClass;
        if (policyFor(policy.trust.contract, cls) === "never") {
          hooks.onEvent("run_abandoned", { reason: "contract forbids autonomy", actionClass: cls }, step.id, `The Autonomy Contract never lets Synforma perform ${cls} actions`);
          hooks.onStep?.(step, "failed");
          return { outcome: "abandoned", requirementsMet: [], ...ending(), failedStepId: step.id, error: "Autonomy Contract: never" };
        }
      }
    }

    stepActions = [...carriedHere, ...step.actions];
    queue = [...stepActions];
    known = new WeakMap(); // what the plan leads to differs from step to step
    const done = () => {
      if (handling) finishedFills.add(handling);
      handling = null;
      known = new WeakMap();
    };
    if (policy.ticked?.length && !simulated) await tickApproved(step);
    while (queue.length) {
      done();
      const raw = queue.shift()!;
      handling = raw;
      let action: Action = { ...raw };
      const ctx: ClickContext = { planned: raw, commit: false, approvals: policy.approved ? [policy.approved] : [], alertsBefore: page.alerts, decided: false };
      const needed = judgmentOfAction(action);
      if (needed.length) {
        await planJudgment(raw, needed, step, ctx);
        continue;
      }
      // The screen is filled as far as the plan goes: now the person is asked, before the run moves on. A run that opens
      // its start leaves the screen it found, which can be the form of an earlier run: nothing on that one is asked about.
      const opensStart = action.kind === "navigate" && !attempts.length && !met.length;
      if ((action.kind === "click" || action.kind === "navigate" || action.kind === "press") && !opensStart) {
        await leaveScreen(step, action);
        await doneLooking(step);
      }
      if (routineOnly && step.commit && isCommitAction(action, step)) {
        if (!simulated) {
          await lookBehind(step);
          await askJudgment(step, action, true);
        }
        page = driver.snapshot().page;
        const statements = statementsFor(unansweredRequirements());
        const boxes = simulated ? [] : boxesLeft();
        const open = simulated ? [] : undecided();
        hooks.onEvent("note", { stoppedBeforeCommit: action.label, ...(statements.length ? { statements: statements.map((s) => s.requirementId) } : {}) }, step.id, `Stopped before "${action.targetName}" — your approval is needed to commit`);
        hooks.onStep?.(step, "completed");
        return { outcome: "completed", requirementsMet: [], ...ending(), ...(statements.length ? { statements } : {}), ...(boxes.length ? { boxes } : {}), ...(open.length ? { undecided: open } : {}) };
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
      if (isFill(action)) {
        // A repair has made this entry already, or its field was met on an earlier screen and is the person's.
        if (!simulated && (finishedFills.has(raw) || met.some((m) => m.key && m.key === action.target && sameControlName(m.name, action.targetName)))) continue;
        firstLook();
        const nearest = findField(page, action, caps, requirements);
        const judged = nearest && judgmentOf(nearest, page);
        if (nearest && judged && (nearest.key === action.target || sameControlName(nearest.name, action.targetName))) {
          putToPerson(nearest, page);
          continue;
        }
        let field = await lookUp(action, step, ctx, false);
        if (!field && met.some((m) => m.state === "open") && (await askJudgment(step)).length) field = await lookUp(action, step, ctx, false);
        if (!field && canComeLater(step)) {
          handling = null;
          carried.push({ action: raw, route: step.route });
          hooks.onEvent("note", { deferred: action.targetName, reason: "not on this screen" }, step.id, `"${action.targetName}" is not on this screen; Synforma will look for it on the next screens of this form`);
          continue;
        }
        if (!field && nearest && judged) putToPerson(nearest, page);
        if (!field && !simulated) {
          // The driver would look once more, and take what is only called a little like it.
          const error = `Could not find a field for "${action.targetName ?? action.target ?? action.label}"`;
          record(action, step, ctx, { ok: false, action, error, durationMs: 0 }, page, null);
          hooks.onEvent("action_failed", { action: action.label, reason: "not found" }, step.id, nearest && judged ? `"${action.targetName}" is not on this form; the closest field, "${nearest.name}", needs a person's judgment` : error);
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
        if (field && locked(field)) {
          // It may open once the application has finished what the last entry started.
          await driver.waitForSettle(600);
          page = driver.snapshot().page;
          field = findField(judged ? page : routinePart(page), action, caps, requirements) ?? field;
          if (locked(field)) {
            hooks.onEvent("note", { skipped: action.targetName, reason: FIXED }, step.id, `"${field.name}" stays as it is: ${FIXED}`);
            continue;
          }
        }
        const isOptional = field ? !field.required : false;
        if (isOptional && !caps.fillOptional && !isRequirementAction(action)) continue;
        if (isOptional && !caps.fillOptional && isRequirementAction(action) && Math.random() < 0.5) {
          hooks.onEvent("note", { skipped: action.targetName, simulated: true }, step.id, `Skipped optional-looking field "${action.targetName}"`);
          continue;
        }
        if (field && !simulated) {
          const m = metField(field, page);
          if (m && m.state !== "open") continue; // the person's, and settled
          // What a person wrote under the field's own name goes in as theirs.
          const own = Object.keys(written).some((key) => namesField(key, field!.name));
          if (own || !boundTo(raw, field, page.heading)) {
            if (!own && heldBefore(field, page)) {
              keep(field, page, raw);
              continue;
            }
            const mine = putToPerson(field, page);
            const entry = own && (!routineOnly || mine.plain) && !locked(field) ? entryFor(mine) : null;
            if (entry) await enterAnswer(mine, entry, step, true);
            continue;
          }
          ctx.field = idOf(field);
        }
        const { value, source } = resolveValueFrom(action, requirements, contextFor(field ?? undefined), field ?? undefined, { simulatePerson: simulated, personKeys: opts.personKeys });
        if (field && !simulated && source === "context") {
          // They wrote it under another name: nobody can tell whether it was meant for this field.
          putToPerson(field, page);
          continue;
        }
        ctx.source = source;
        action = { ...action, value, target: field?.key ?? action.target };
      }
      // Decided on the planned action: re-grounding below may change its name, not its place in the step.
      ctx.commit = step.commit && isCommitAction(action, step);
      // A shorter wizard: the screen already holds the commit control and no forward control, so this "Next" has nothing to do.
      if (action.kind === "click" && stepOf(action.targetName ?? "") === "forward" && !page.actions.some((a) => stepOf(a.name) === "forward" && !a.disabled) && page.actions.some((a) => a.commit && !a.disabled && a.role === "button")) {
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
      const beforeAction = driver.snapshot().page;
      ctx.alertsBefore = beforeAction.alerts;
      let { r, stop } = await attempt(action, step, ctx);
      if (stop) return stop;
      if (ctx.gone) {
        page = driver.snapshot().page;
        hooks.onEvent("action_failed", { action: action.label, reason: "not found" }, step.id, r.error);
        continue;
      }
      if (ctx.guarded) {
        // The live target is a judgment field: it is asked about, or left, with the others.
        page = driver.snapshot().page;
        continue;
      }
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
      if (!r.ok && action.kind === "click" && stepOf(action.targetName ?? "") === "forward" && page.actions.some((a) => a.commit && !a.disabled)) {
        // The wizard got shorter: this screen already holds the commit control, so the missing "Next" is not needed.
        hooks.onEvent("note", { skippedNavigation: action.targetName, reason: "commit control already on screen" }, step.id, `"${action.targetName}" is no longer needed here: the commit control is already on this screen`);
        continue;
      }
      if (!r.ok) {
        // An action that never reached a control has no ledger entry yet: one says that it failed.
        if (!reachedAControl(r)) record(action, step, ctx, r, driver.snapshot().page, null);
        hooks.onEvent("action_failed", { action: action.label, error: r.error }, step.id, r.error);
        // A field that did not take the plan's value is the person's.
        const refusing = ctx.field && sameField(ctx.field, driver.snapshot().page.fields, true);
        if (refusing) putToPerson(refusing, driver.snapshot().page);
        if (isEssential(action, step)) {
          hooks.onEvent("run_failed", { stepId: step.id, error: r.error }, step.id);
          hooks.onStep?.(step, "failed");
          return { outcome: "failed", requirementsMet: [], ...ending(), failedStepId: step.id, error: r.error };
        }
        continue;
      }
      page = r.page ?? driver.snapshot().page;
      if (!simulated && !policy.leave && isActivation(action)) await questionTab(beforeAction, step);

      // The application refused the click only when it says something new or marks a field; a banner that was there before says nothing.
      let refused = action.kind === "click" && refusedClick(beforeAction, page, ctx.alertsBefore);
      if (ctx.commit) {
        // A message about a commit that left no trace of the form is not a refusal, whatever its words.
        const keptOpen = () => page.fields.some((f) => f.invalid) || Boolean(attempts[attempts.length - 1]?.keptFormOpen);
        refused &&= keptOpen();
        if (refused && caps.fixValidation) {
          // An unticked acknowledgement, a field the review step still wants: repair once and commit again.
          hooks.onEvent("validation_error", { alerts: page.alerts, atCommit: true }, step.id, page.alerts.join(" / "));
          // A box it may be about is the person's to tick; what it says only makes sure that they see it.
          if (!simulated) for (const cb of page.fields.filter((f) => f.role === "checkbox" && !f.checked && CONSENT_RE.test(f.name) && !metField(f, page))) putToPerson(cb, page);
          const answers = await askJudgment(step, action, true);
          const unsettled = waitingForPerson(page, beforeAction, ctx.alertsBefore, answers);
          if (unsettled.length) return stopForJudgment(unsettled, step);
          let fixed = answers.length > 0 || boxesHere().length > 0;
          if (simulated) for (const cb of page.fields.filter((f) => f.role === "checkbox" && !f.checked && (f.invalid || CONSENT_RE.test(f.name)))) {
            const c = await perform({ kind: "check", target: cb.key, targetName: cb.name, targetRole: "checkbox", value: "true", label: `Confirm "${cb.name}"` }, step);
            fixed = fixed || c.ok;
          }
          page = driver.snapshot().page;
          fixed = (await repair(step)) || fixed;
          const unmet = fixed ? [] : waitingForPerson(driver.snapshot().page, beforeAction, ctx.alertsBefore);
          if (unmet.length) return stopForJudgment(unmet, step);
          if (fixed) {
            const again = await attempt(action, step, ctx);
            if (again.stop) return again.stop;
            page = again.r.page ?? driver.snapshot().page;
            refused = !again.r.ok || (refusedClick(beforeAction, page, ctx.alertsBefore) && keptOpen());
            const still = refused ? waitingForPerson(page, beforeAction, ctx.alertsBefore) : [];
            if (still.length) return stopForJudgment(still, step);
          }
        }
        // A message that marks no field and keeps the form can still mean that it was saved: nobody can tell.
        if (!refused || !page.fields.some((f) => f.invalid)) closeRecord(step, beforeAction, ctx, !refused);
      } else if (action.kind === "click" && submits() && !(refused && (page.fields.some((f) => f.invalid) || attempts[attempts.length - 1]?.keptFormOpen))) closeRecord(step, beforeAction, ctx, true);
      else if (refused && !step.commit) {
        // Validation feedback after a click that did not move us on.
        hooks.onEvent("validation_error", { alerts: page.alerts }, step.id, page.alerts.join(" / "));
        if (caps.fixValidation) {
          const answers = await askJudgment(step);
          const unsettled = waitingForPerson(page, beforeAction, ctx.alertsBefore, answers);
          if (unsettled.length) return stopForJudgment(unsettled, step);
          const fixed = (await repair(step)) || answers.length > 0;
          const unmet = fixed ? [] : waitingForPerson(driver.snapshot().page, beforeAction, ctx.alertsBefore);
          if (unmet.length) return stopForJudgment(unmet, step);
          if (fixed) {
            const again = await attempt(action, step, ctx);
            if (again.stop) return again.stop;
            page = again.r.page ?? driver.snapshot().page;
            const still = refusedClick(beforeAction, page, ctx.alertsBefore) ? waitingForPerson(page, beforeAction, ctx.alertsBefore) : [];
            if (still.length) return stopForJudgment(still, step);
            refused = refusedClick(beforeAction, page, ctx.alertsBefore);
          }
          // Somebody who asked for this step waits for an answer: the application did not take it, and nothing was left to repair.
          const news = page.alerts.filter((a) => !ctx.alertsBefore.includes(a));
          const marked = page.fields.filter((f) => f.invalid);
          const stayed = page.actions.some((a) => a.name === (action.targetName ?? "") || a.key === action.target) && page.url === beforeAction.url;
          if (policy.steps && refused && stayed && !news.some(saysDone) && (news.length || marked.length)) {
            const error = `The application did not accept "${action.targetName ?? action.label}"${news.length ? `: ${news.map((a) => values.text(a)).join(" / ")}` : `: ${marked.map((f) => `"${f.name}"`).join(", ")} is marked`}`;
            hooks.onStep?.(step, "failed");
            return { outcome: "failed", requirementsMet: [], ...ending(), failedStepId: step.id, error };
          }
        } else {
          hooks.onEvent("run_abandoned", { reason: "validation", alerts: page.alerts, simulated: true }, step.id);
          hooks.onStep?.(step, "failed");
          return { outcome: "abandoned", requirementsMet: [], ...ending(), failedStepId: step.id, error: page.alerts[0] };
        }
      }
      await sleep(40);
    }
    done();
    // A step that ends with a fill has asked nothing about its last fields yet; one that moved on is on the next step's screen.
    const lastAction = stepActions[stepActions.length - 1];
    if ((lastAction && isFill(lastAction)) || met.some((m) => m.state === "open")) await leaveScreen(step);
    await doneLooking(step);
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
        // A screen the run only passes through can hold a judgment field as well.
        await askJudgment(step);
        const fwd = now.actions.find((a) => isFormStep(a, "forward"));
        if (!fwd) break;
        const r = await perform({ kind: "click", target: fwd.key, targetName: fwd.name, targetRole: "button", targetCommit: false, label: `Move forward (${fwd.name})` }, step);
        if (!r.ok) break;
        page = r.page ?? driver.snapshot().page;
        if (refusedClick(now, page, now.alerts)) {
          const answers = await askJudgment(step);
          const unsettled = waitingForPerson(page, now, now.alerts, answers);
          if (unsettled.length) return stopForJudgment(unsettled, step);
          if (!(await repair(step)) && !answers.length) break;
        }
      }
    }
    hooks.onEvent("step_completed", { title: step.title }, step.id, step.title);
    hooks.onStep?.(step, "completed");
  }

  if (policy.steps) {
    return { outcome: "completed", requirementsMet: [], ...ending() };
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
    return { outcome: "failed", requirementsMet, ...ending(), error: "Outcome screen not reached", outcomeUrl };
  }
  hooks.onEvent("run_completed", { requirementsMet, outcomeUrl, decisions });
  return { outcome: "completed", requirementsMet, ...ending(), outcomeUrl };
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
  // Only what it says beyond the old name: "A cost code" says no more about "Cost remarks" than "Cost code" does.
  const named = new Set(tokenize(action.targetName));
  const reqText = requirements.find((r) => r.id === requirementIdOfAction(action))?.text.split(/\s+/).filter((w) => !tokenize(w).every((t) => named.has(t))).join(" ");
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
  requirements: Requirement[],
  work: { contextFor: (f: SemanticElement) => Record<string, string>; personKeys?: readonly string[]; /** The plan's own fill of a field; without it a simulated person makes values up. */ planOf?: (f: SemanticElement) => Action | undefined },
  perform: (a: Action, source: ValueSource, f: SemanticElement) => Promise<ActionResult>,
  mayRepair: (f: SemanticElement) => boolean,
): Promise<boolean> {
  let fixedAny = false;
  const invalid = page.fields.filter((f) => f.invalid && mayRepair(f));
  for (const f of invalid) {
    if (f.role === "checkbox" || f.role === "switch") {
      const c = await perform({ kind: "check", target: f.key, targetName: f.name, targetRole: f.role, value: "true", label: `Confirm "${f.name}"` }, "rule", f);
      fixedAny = fixedAny || c.ok;
      continue;
    }
    const context = work.contextFor(f);
    const resolved = () => resolveValueFrom(work.planOf?.(f) ?? { kind: "type", value: `{{field:${f.key}}}`, label: "" }, requirements, context, f, { personKeys: work.personKeys });
    let value = "";
    let source: ValueSource = "rule";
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
    } else if (work.planOf) {
      ({ value, source } = resolved());
    } else if (f.options?.length) {
      value = f.options.find((o) => !/^(select|choose|--|unknown)/i.test(o) && !f.disabledOptions?.includes(o)) ?? "";
    } else if (f.inputType === "number") {
      // An amount a person wrote is the amount, not any number a field may ask for.
      const fits = contextValueFor(context, [f.name]);
      const suggested = work.personKeys?.includes("amount") ? undefined : context.amount;
      if (fits) ({ value, source } = { value: fits, source: resolved().source });
      else value = suggested ?? "48000";
    } else ({ value, source } = resolved());
    if (!value) continue;
    const r = await perform({ kind: f.role === "combobox" ? "select" : "type", target: f.key, targetName: f.name, targetRole: f.role, value, label: `Repair ${f.name}` }, source, f);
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
