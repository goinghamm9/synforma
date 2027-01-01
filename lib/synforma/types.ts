/**
 * SYNFORMA core domain contracts.
 *
 * Everything the product reasons about is represented here:
 *   - the semantic page model produced by the Universal Interaction Layer
 *   - the Work Graph (how work actually happens)
 *   - Programs, Workflows and Steps derived from a natural-language objective
 *   - Runs and Events (agent, human, synthetic)
 *   - the Autonomous Adoption Engine (signals → hypotheses → interventions)
 *   - Audit and Metrics
 *
 * Principles encoded in the types:
 *   1. Never reference DOM ids/classes. Elements are addressed by semantic keys.
 *   2. Everything inferred carries a confidence; nothing inferred is presented as fact.
 *   3. Every recommendation stores the components of its score ("Why this?").
 */

import type { EnsembleReport, Ruling } from "./ensemble/types";

// ───────────────────────────── Semantic page model ─────────────────────────────

export type ElementRole =
  | "button"
  | "link"
  | "textbox"
  | "textarea"
  | "combobox"
  | "checkbox"
  | "radio"
  | "switch"
  | "tab"
  | "menuitem"
  | "menu"
  | "dialog"
  | "heading"
  | "option"
  | "alert"
  | "row"
  | "cell"
  | "unknown";

export interface ElementRect {
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface SemanticElement {
  /** Stable semantic key: role + accessible name + container path. Never a DOM id or class. */
  key: string;
  role: ElementRole;
  /** Accessible name (aria-label, associated <label>, text content, placeholder, title). */
  name: string;
  /** Help text or description near the element, when present. */
  description?: string;
  /** Current value for inputs. */
  value?: string;
  /** Available options for selects / radio groups. */
  options?: string[];
  /** Those of them the application has disabled. */
  disabledOptions?: string[];
  /** Those of them the application itself marks as no choice: without a value of their own, or hidden. */
  blankOptions?: string[];
  inputType?: string;
  href?: string;
  required?: boolean;
  disabled?: boolean;
  /** The form shows the value and does not let anyone change it (readonly, aria-readonly). */
  readOnly?: boolean;
  /** A list in which several choices can be made; `value` names all that are, joined by "; ". */
  multiple?: boolean;
  invalid?: boolean;
  checked?: boolean;
  /** For a toggle button (`aria-pressed`). */
  pressed?: boolean;
  /** For tabs, collapsibles and menus. */
  expanded?: boolean;
  /** For a tab: it has a panel of its own with something in it (`aria-controls`), so it leads to a part of the screen. */
  panel?: boolean;
  /** True when the element is rendered and not visually hidden. */
  visible: boolean;
  /** Nearest landmark / section heading. */
  region?: string;
  /** The group a field stands in by the form's own word: the legend of its fieldset or the label of its group. */
  group?: string;
  /** The named groups around that one, from the inside out. */
  outerGroups?: string[];
  /** Container path: landmark and heading names from the root down. */
  path: string[];
  /**
   * The same without what stands over the whole screen: a heading every field of the screen stands under is the screen's
   * own and no group (`standing` in interaction/snapshot.ts). Left out by a page that was not read from a document; then
   * all of `path` counts.
   */
  under?: string[];
  rect?: ElementRect;
  /** Heuristic classification: this action commits or destroys data. Discovery never executes these. */
  commit?: boolean;
  /** Why `commit` is set: the vocabulary's class and one phrase naming the word that decided it (interaction/vocabulary.ts). */
  commitReason?: { class: "commit" | "destructive"; why: string };
  /** True when the element is inside an open dialog. */
  inDialog?: boolean;
  /** Accessible name of that dialog and its first heading, joined by " · " when they differ. */
  dialogName?: string;
  /** True when the element belongs to a form (closest form or role=form): what it holds waits for the form to be sent. */
  inForm?: boolean;
  /** True when the element opens a popup menu (aria-haspopup). */
  popup?: boolean;
}

export interface PageModel {
  /** Route: pathname + search. */
  url: string;
  title: string;
  heading: string;
  /** Visible h1–h3 texts in document order. */
  headings: string[];
  landmarks: string[];
  elements: SemanticElement[];
  fields: SemanticElement[];
  actions: SemanticElement[];
  alerts: string[];
  /** Texts of visible status messages (role=status, output, polite live regions), without loading states and a form's own progress line. */
  statuses?: string[];
  dialogs: string[];
  /** Data tables: a strong signal for business objects. */
  tables: { name: string; headers: string[]; rows: number }[];
  /** Definition lists (label → value): how record detail pages expose data. */
  definitions: { label: string; value: string }[];
  /** Structural fingerprint used to de-duplicate application states. */
  fingerprint: string;
  capturedAt: number;
}

// ───────────────────────────── Actions ─────────────────────────────

export type ActionKind = "click" | "type" | "select" | "check" | "navigate" | "wait" | "expand" | "press";

/**
 * Positive evidence that activating a control changes nothing stored: "navigates" (it led to another screen) or
 * "discloses" (it opened a menu, a section or a dialog). Set when discovery activated exactly this control and saw
 * only that (no new alert or status message, no record page), or when the control itself has disclosure semantics. Its absence means "not known", never "safe".
 */
export type ActivationEvidence = "navigates" | "discloses";

export interface Action {
  kind: ActionKind;
  /** Semantic key of the target element, when applicable. */
  target?: string;
  /** Human-readable target name (used for re-grounding after UI changes). */
  targetName?: string;
  targetRole?: ElementRole;
  /** The target was classified as a commit control when planned (used to re-ground to a commit control). */
  targetCommit?: boolean;
  /** Why this click may run as routine although its name does not say what it does. Counts only together with `evidenceRoute`. */
  evidence?: ActivationEvidence;
  /** Where the evidence was observed (route with identifiers generalised). A control of the same name on another screen is another control. */
  evidenceRoute?: string;
  /** A link's href as written when it was planned; absent when the planner did not see the element. */
  targetHref?: string;
  /** Name of the dialog the target sits in: "Continue" means what the dialog proposes. */
  targetDialog?: string;
  /** Section / heading the target lived under when planned. */
  targetRegion?: string;
  value?: string;
  url?: string;
  /** Short human-readable description ("Open the Actions menu"). */
  label: string;
}

export interface ActionResult {
  ok: boolean;
  action: Action;
  /** True when the target had to be re-resolved semantically because the original key no longer existed. */
  regrounded?: boolean;
  regroundedTo?: string;
  /** Accessible name of the control the action was re-grounded to. */
  regroundedToName?: string;
  /** Nothing was activated: the live control was not the one the click had been cleared for. */
  refused?: boolean;
  error?: string;
  page?: PageModel;
  durationMs: number;
}

// ───────────────────────────── Work Graph ─────────────────────────────

export type NodeType =
  | "application"
  | "screen"
  | "action"
  | "field"
  | "object"
  | "workflow"
  | "step"
  | "requirement"
  | "objective"
  | "role"
  | "person"
  | "outcome"
  | "policy"
  | "capability"
  | "intervention";

export type NodeStatus = "hypothesis" | "observed" | "confirmed";

/**
 * Source authority for a piece of knowledge (highest first). Live observation of
 * the actual instance outranks configuration, which outranks the objective text,
 * which outranks documentation, which outranks model inference. See docs/ARCHITECTURE.md (Knowledge layers).
 */
export type TrustState =
  | "AUTHORITATIVE_LIVE"
  | "AUTHORITATIVE_METADATA"
  | "ORGANIZATION_APPROVED"
  | "VENDOR_DOCUMENTED"
  | "OBSERVED_HIGH_CONFIDENCE"
  | "OBSERVED_LOW_CONFIDENCE"
  | "MODEL_INFERRED"
  | "UNKNOWN";

export interface Provenance {
  /** How Synforma knows this: observed interface, stated objective, planner inference, configuration metadata, documentation. */
  source: "observed_interface" | "objective" | "planner_inference" | "configuration" | "documentation" | "human_confirmation";
  trust: TrustState;
  observedAt: number;
  /** Which planner produced an inference. */
  by?: PlannerKind;
}

export interface GraphNode {
  id: string;
  type: NodeType;
  label: string;
  description?: string;
  /** 0..1 confidence that this node is what we think it is. */
  confidence: number;
  status: NodeStatus;
  discoveredAt: number;
  provenance?: Provenance;
  data?: Record<string, unknown>;
}

export type EdgeType =
  | "contains"
  | "navigates_to"
  | "performs"
  | "requires"
  | "fulfills"
  | "produces"
  | "constrained_by"
  | "assigned_to"
  | "targets"
  | "depends_on"
  | "addresses"
  | "uses"
  | "reveals";

export interface GraphEdge {
  id: string;
  from: string;
  to: string;
  type: EdgeType;
  label?: string;
  weight?: number;
}

export interface WorkGraph {
  id: string;
  nodes: GraphNode[];
  edges: GraphEdge[];
  version: number;
  updatedAt: number;
}

// ───────────────────────────── Programs & workflows ─────────────────────────────

export type RequirementKind = "field" | "policy" | "outcome" | "process";

export interface Requirement {
  id: string;
  text: string;
  kind: RequirementKind;
  /** Lexical anchors used by the heuristic planner. */
  keywords: string[];
  /** True when satisfying this requires human judgment (never automated away). */
  judgment: boolean;
  /** A person took it on ("I do this myself"). It stays a judgment until they take that back or reword it. */
  takenOn?: { by: string; at: number };
  /** A reader called it a judgment in an earlier plan of the same list, and none did in this one. */
  flaggedBefore?: Omit<KeptFlag, "text">;
  /** Optional structured expectation used to verify outcomes. */
  expectation?: {
    fieldHint: string;
    /** The exact field, when somebody chose one: its key, on this route. The name alone cannot tell two fields of one name apart. */
    fieldKey?: string;
    fieldRoute?: string;
    /** Values that count as satisfied; empty means "any non-empty". */
    acceptedValues?: string[];
    /** Values that do NOT count (e.g. "Unknown"). */
    rejectedValues?: string[];
    /** Date must be within N days from now. */
    withinDays?: number;
    /** Date must be at least N days from now. */
    atLeastDays?: number;
    /** A duration that must be at most N days ("30 days or less", "no more than 90 days"). */
    atMostDays?: number;
  };
  /** What a decision model contributed to this requirement, with the probabilities it assigned. */
  decided?: {
    by: string;
    /** The field the model placed the requirement on, when the rules had no confident mapping. */
    fieldKey?: string;
    fieldName?: string;
    probability?: number;
    /** Probability that the requirement needs a person's judgment; applied only at or above the judgment threshold. */
    judgmentProbability?: number;
    judgmentApplied?: boolean;
  };
}

export type ExecutionMode = "guide" | "assist" | "act";

export interface SemanticAnchor {
  route?: string;
  routePattern?: string;
  heading?: string;
  elementKey?: string;
  elementName?: string;
  role?: ElementRole;
  dialogTitle?: string;
}

export interface WorkflowStep {
  id: string;
  index: number;
  title: string;
  description?: string;
  /** Screen node id in the Work Graph. */
  screenId?: string;
  route?: string;
  actions: Action[];
  requirementIds: string[];
  mode: ExecutionMode;
  modeRationale: string;
  /** This step commits data (create / submit). Always approval-gated in Act mode. */
  commit: boolean;
  /** Requires human judgment. */
  judgment: boolean;
  anchor: SemanticAnchor;
  /** What the step looks like when it is done. */
  expected?: string;
  /** Elements that had to be expanded/opened to reveal this step's fields. */
  reveals?: string[];
}

export interface Workflow {
  id: string;
  title: string;
  startUrl: string;
  steps: WorkflowStep[];
  successCriteria: string[];
  /** Route (pattern) of the outcome screen. */
  outcomeRoutePattern?: string;
  confidence: number;
  /** Semantic version of this workflow definition ("1.0", "1.1", …). */
  version?: string;
  /** Why this version replaced the previous one. "ruling": planned again after a person ruled, from what the readers had already said. */
  changelog?: { version: string; at: number; reason: string; source: "discovery" | "re-plan" | "ruling" | "demonstration" | "ui-change" }[];
  /** How this workflow was learned. */
  origin?: "discovery" | "demonstration";
  /** Governance lifecycle for machine-discovered process knowledge. */
  governance?: { status: "discovered" | "reviewed" | "approved" | "approved_with_exceptions" | "rejected"; owner?: string; at?: number; note?: string };
}

export interface ParsedObjective {
  title: string;
  population: string;
  targetBehavior: string;
  requirements: Requirement[];
  policyConstraints: string[];
  successDefinition: string;
  /** Hints about the object of the workflow ("opportunity", "expense report"). */
  objectHints: string[];
  /** Hints about the entry object ("lead"). */
  entryHints: string[];
  confidence: number;
}

/** Which reasoning engine produced a plan or a piece of assistance. "claude", "openai", "gemini" and "grok" are the server-side language models behind /api/planner; "open" is an open-weight or other model behind a named endpoint; "heuristic" is the deterministic planner; "ensemble" is several readers side by side (lib/synforma/ensemble). */
export type PlannerKind = "heuristic" | "claude" | "openai" | "gemini" | "grok" | "open" | "ensemble";

/**
 * One call to the server-side planner: which model answered, what it used, or why the heuristic planner answered
 * instead. Counts and labels only: never the objective, a prompt, an answer or anything a person typed.
 */
export interface PlannerCallRecord {
  at: number;
  task: "parseObjective" | "mapFields" | "diagnose" | "composeAssistance";
  provider: string;
  /** The model asked for; absent when the route never got as far as naming one. */
  model?: string;
  /** Of a model the status did not name: its place in the list of readers. */
  place?: number;
  /** The model the vendor says answered. */
  modelReported?: string;
  /** As measured by the route; by the browser when the route reported none. */
  latencyMs: number;
  inputTokens?: number;
  outputTokens?: number;
  attempts?: number;
  /** Set when the heuristic planner's result was used instead. */
  fallbackReason?: string;
}

/** A requirement that a reader called a judgment, by its words. It outlives the plan (engine/plan-program.ts). */
export interface KeptFlag {
  text: string;
  /** Who called it one, by name. */
  by: string[];
  at: number;
}

/** The list that one reader made of an objective in which the rules read none. Nothing is planned from it until a person accepts it. */
export interface ProposedReading {
  /** By name. */
  reader: string;
  /** Empty when it was too long to be kept. */
  requirements: Requirement[];
  /** Its characters, when there are more than a program keeps. */
  tooLong?: number;
}

/** A proposed reading that a person accepted: the program's list for as long as the objective has the words it was accepted for. */
export interface AcceptedReading extends Omit<ProposedReading, "tooLong"> {
  by: string;
  at: number;
  /** The objective. */
  about: string;
  /** Where the rules' plan from it ended when the person accepted it, as the page showed it: that was accepted too. */
  end: PlanEnd;
  /** Where the rules' plan from it ends now, when that is elsewhere: then the person has to look at it again. */
  moved?: PlanEnd;
  /** It came with an imported program, so it is not this person's until they accept it again. */
  imported?: true;
}

/** Where a plan ends: `<route>::<key of the control that commits>`, empty for no plan, with words for a person. */
export interface PlanEnd {
  answer: string;
  label: string;
}

/**
 * A plan that one model made, or the rules with the decision model, and that ends elsewhere than the rules alone end it from
 * the person's list. It is not in force by itself: these are the ends a person chooses from.
 */
export interface EndQuestion {
  /** The workflow it was asked about. */
  workflowId: string;
  /** Each with the names of those behind it. `destructive`: its last control is no plain commit, so nobody can rule for it. */
  options: (PlanEnd & { readers: string[]; destructive?: true })[];
  /** Where the rules end the plan. */
  inForce: string;
  /** Who has to be asked for the other ends. */
  by: ("model" | "decision")[];
}

/** A person's ruling as a program keeps it. */
export interface StoredRuling extends Ruling {
  /** The words the person ruled about: the requirement's text, or the objective where the question is which form it means. An id alone would also fit another requirement in the same place of the list. */
  about: string;
  /** What was chosen, in the words the person saw. Absent for "none of these". */
  label?: string;
  /** It came with an imported file, so it is not a ruling of the person who uses this browser. It is open until they renew it. */
  imported?: true;
}

/** The report of several readers as a program keeps it. */
export interface StoredEnsemble extends Omit<EnsembleReport, "proposals"> {
  /** The workflow it was made with. About another one it says nothing. */
  workflowId?: string;
  /** Words for every answer a person ruled for that the plan follows. */
  words?: Record<string, string>;
  /** How many of its entries were left out, because a program keeps only so much of what readers wrote. */
  cut?: number;
}

export type ProgramStatus = "draft" | "discovering" | "understood" | "active" | "paused";

export interface Program {
  id: string;
  title: string;
  objectiveText: string;
  application: { name: string; baseUrl: string };
  parsed?: ParsedObjective;
  workflow?: Workflow;
  /** Work context Synforma may use when acting (entry record URL, amounts, defaults). */
  context?: Record<string, string>;
  /** The keys of `context` a person edited; only those can answer a judgment field. Absent, as in a program stored before this record existed: nobody wrote anything. */
  personKeys?: string[];
  graphId: string;
  status: ProgramStatus;
  planner: PlannerKind;
  /** Calls to the server-side planner made while planning this program (most recent last). */
  plannerCalls?: PlannerCallRecord[];
  /** What every reader said when the ensemble made this plan. Absent when one planner made it. Read it with `storedReport` (engine/disputes.ts): it can have been imported. */
  ensemble?: StoredEnsemble;
  /** What a person decided where the readers disagreed, kept for every later plan, whoever makes it. Read it with `storedRulings`. */
  rulings?: StoredRuling[];
  /** What a reader called a judgment, beyond what the rules flag in their own list by themselves. A later plan of the same objective keeps these flags. Read it with `storedFlags`. */
  flagged?: KeptFlag[];
  /** What readers made of an objective that has no list of its own, in the order the server names them. Read it with `storedProposals` (engine/own-list.ts). */
  proposals?: ProposedReading[];
  /** The one of them that a person accepted. Read it with `storedReading`. */
  accepted?: AcceptedReading;
  /** What one planner made that the rules do not end there. Read it with `disputesOf`. */
  end?: EndQuestion;
  /** The texts of `parsed` that one model wrote, by name: title, population, definition of success, constraints. Of several readers the report says it. */
  worded?: { by: string; texts: string[] };
  createdAt: number;
  updatedAt: number;
  /** Discovery statistics, from actual crawl. */
  discovery?: {
    startedAt: number;
    endedAt?: number;
    screens: number;
    actions: number;
    fields: number;
    objects: number;
    statesVisited: number;
  };
}

// ───────────────────────────── Runs & events ─────────────────────────────

export type RunActor = "agent" | "human" | "synthetic";

/** Who asks to perform an action, for the action gate (engine/gate.ts). Run records keep their own `RunActor`. */
export type ActorKind = "person" | "synforma_agent" | "swarm_worker" | "outside_agent";

export interface ActionActor {
  kind: ActorKind;
  id?: string;
  /** The agent that started this one. */
  parentId?: string;
  /** The program the agent runs in, as it names itself. */
  harness?: string;
}

export type RunOutcome = "completed" | "abandoned" | "failed";

export type RunEventType =
  | "run_started"
  | "screen_visited"
  | "step_entered"
  | "step_completed"
  | "action_executed"
  | "action_regrounded"
  | "action_failed"
  | "validation_error"
  | "backtrack"
  | "hesitation"
  | "wrong_screen"
  | "assistance_shown"
  | "assistance_dismissed"
  | "assist_requested"
  | "assist_completed"
  | "approval_requested"
  | "approval_granted"
  | "approval_denied"
  | "outcome_verified"
  | "run_completed"
  | "run_abandoned"
  | "run_failed"
  | "pointer_window"
  | "keyboard_window"
  | "friction_inferred"
  | "intervention_withheld"
  | "proficiency_updated"
  | "trust_decision"
  | "ledger_rollback"
  | "demonstration_recorded"
  | "claim_contested"
  | "decision"
  | "planner_call"
  | "note";

export interface RunEvent {
  id: string;
  runId: string;
  t: number;
  type: RunEventType;
  stepId?: string;
  message?: string;
  data?: Record<string, unknown>;
}

export interface Run {
  id: string;
  programId: string;
  workflowId: string;
  actor: RunActor;
  /** Synthetic persona name or human display name. */
  persona?: string;
  mode: ExecutionMode;
  startedAt: number;
  endedAt?: number;
  outcome?: RunOutcome;
  /** Interventions that were active for this run. */
  interventionIds: string[];
  cohort?: "control" | "treatment";
  /** UI variant of the target application as observed at run start. */
  uiVariant?: string;
  /** Requirement ids verified as satisfied on the outcome screen. */
  requirementsMet: string[];
  /** Number of actions that needed semantic re-grounding. */
  regroundings: number;
  /** Assistance preference active for this run. */
  preference?: AssistancePreference;
  /** "Get It Done" was invoked during this run. */
  getItDone?: boolean;
  /** Assistance shown count (interventions displayed). */
  assistanceShown?: number;
  /** Interventions considered but withheld because DO_NOTHING won (false-intervention protection). */
  withheld?: number;
}

// ───────────────────────────── Adoption engine ─────────────────────────────

/**
 * Barrier taxonomy. Inspired by the COM-B model (capability, opportunity,
 * motivation) applied to software-mediated work. This is a THEORETICAL MODEL,
 * not a measurement of anyone's mind.
 */
export type BarrierType =
  | "capability_knowledge" // does not know the step exists or what it means
  | "capability_skill" // knows, but the interaction is hard (format, sequence)
  | "opportunity_visibility" // the control is hidden, collapsed, or elsewhere
  | "opportunity_friction" // the interface makes the step slow or error-prone
  | "motivation_uncertainty" // hesitates because the right thing is unclear (policy, data)
  | "motivation_value"; // does not see why the step matters

export type StruggleType =
  | "hesitation"
  | "validation_error"
  | "backtrack"
  | "abandon"
  | "wrong_screen"
  | "visual_search"
  | "decision_uncertainty"
  | "error_recovery";

/**
 * Friction taxonomy — observable interaction states, never emotions or traits.
 * See docs/ENGINE.md §7. This is what the friction engine infers from
 * semantic context plus pointer / keyboard metadata windows.
 */
export type FrictionState =
  | "FLUENT"
  | "VISUAL_SEARCH"
  | "DECISION_UNCERTAINTY"
  | "WORKFLOW_KNOWLEDGE_GAP"
  | "POLICY_UNCERTAINTY"
  | "ERROR_RECOVERY"
  | "WORKFLOW_FRICTION"
  | "TIME_PRESSURE"
  | "UNKNOWN";

export interface FrictionInference {
  state: FrictionState;
  confidence: number;
  evidence: string[];
  alternatives: { state: FrictionState; confidence: number }[];
  ruleVersion: string;
  stepId?: string;
  t: number;
}

/** Aggregated pointer features for a short window. Raw movement never leaves the client. */
export interface PointerWindow {
  durationMs: number;
  sampleCount: number;
  distancePx: number;
  straightLineDistancePx: number;
  /** straight-line ÷ path distance, 0..1 (1 = direct movement). */
  pathEfficiency: number;
  meanVelocityPxS: number;
  maxVelocityPxS: number;
  directionChanges: number;
  targetApproaches: number;
  targetWithdrawals: number;
  targetHoverMs: number;
  targetSeen: boolean;
  hoverTargets: { key: string; name: string; dwellMs: number }[];
  clicks: number;
  idleMs: number;
}

/** Keyboard METADATA only. Character values are discarded at capture time. */
export interface KeyboardWindow {
  durationMs: number;
  keyCount: number;
  characterCount: number;
  backspaceCount: number;
  enterCount: number;
  escapeCount: number;
  shortcutCount: number;
  navigationCount: number;
  medianInterKeyMs: number | null;
  typingBursts: number;
  /** Windows that touched a password/secret field are suppressed entirely; this counts suppressed keystrokes. */
  suppressedCount: number;
}

export interface StruggleSignal {
  id: string;
  runId: string;
  stepId: string;
  type: StruggleType;
  /** 0..1 relative magnitude. */
  magnitude: number;
  t: number;
  detail?: string;
  /** Friction state when the signal came from the friction engine. */
  frictionState?: FrictionState;
  frictionConfidence?: number;
  evidence?: string[];
}

export interface Hypothesis {
  id: string;
  programId: string;
  stepId: string;
  barrier: BarrierType;
  /** Observable interaction state this hypothesis was derived from, when available. */
  frictionState?: FrictionState;
  confidence: number;
  evidence: string[];
  alternatives: { barrier: BarrierType; confidence: number }[];
  createdAt: number;
}

export type EvidenceClass = "strong" | "promising" | "theoretical" | "philosophical" | "experimental";

export interface InterventionTechnique {
  id: string;
  name: string;
  mechanism: string;
  barriers: BarrierType[];
  description: string;
  example: string;
  /** Which execution mode this technique produces. */
  mode: ExecutionMode;
  evidence: EvidenceClass;
  /** Ids from the citation registry. Never free-text citations. */
  sourceIds: string[];
  cautions: string[];
  /** 0..1 burden on the person. */
  burden: number;
}

export interface InterventionScore {
  barrierFit: number;
  contextFit: number;
  evidenceWeight: number;
  previousSuccess: number;
  repetitionPenalty: number;
  burdenPenalty: number;
  total: number;
  explanation: string[];
}

export type InterventionStatus = "proposed" | "testing" | "deployed" | "retired";

export interface Intervention {
  id: string;
  programId: string;
  stepId: string;
  hypothesisId: string;
  techniqueId: string;
  content: {
    title: string;
    body: string;
    anchor?: SemanticAnchor;
    /** Offer "Let Synforma do this step" (Assist). */
    offerAssist: boolean;
    /** Source of the explanatory content (policy document, requirement). */
    source?: string;
  };
  scoring: InterventionScore;
  status: InterventionStatus;
  createdAt: number;
  experiment: {
    /** Fraction of runs assigned to treatment. */
    treatmentShare: number;
    minRunsPerArm: number;
  };
  /** Whether the content was generated by a live LLM or by the heuristic planner. */
  generatedBy: PlannerKind;
}

// ───────────────────────────── Proficiency & preferences ─────────────────────────────

export type AssistanceLevel = "observe" | "explain" | "guide" | "do_with_me";

/** How the person wants Synforma to help. A preference, never a global override of safety rules. */
export type AssistancePreference = "just_do_it" | "work_with_me" | "teach_me" | "stay_out";

export interface ProficiencyState {
  programId: string;
  stepId: string;
  assistedRuns: number;
  unassistedSuccesses: number;
  recentErrors: number;
  /** Rolling count of errors over the last 5 runs. */
  errorHistory: boolean[];
  assistanceLevel: AssistanceLevel;
  updatedAt: number;
  /** Times the person has encountered this step (any outcome). */
  exposures?: number;
  /** Last time the step was executed by the person. */
  lastExecutedAt?: number;
  /** Workflow version at the time the current level was reached. */
  workflowVersion?: string;
  /** Times the person asked Synforma to do the step. */
  assistRequests?: number;
}

/** Skill status derived from proficiency, elapsed time and workflow change. One success is never mastery. */
export type SkillStatus = "unknown" | "learning" | "mastered" | "stale";

// ───────────────────────────── Evidence / truth ─────────────────────────────

export type ClaimStatus = "asserted" | "validated" | "contested" | "retired";

/**
 * A claim is a single assertion Synforma holds about the world, with the
 * evidence behind it. Disagreements between sources are represented, not
 * silently resolved.
 */
export interface Claim {
  id: string;
  programId: string;
  /** What the claim is about: a node id, "requirement:r1", "workflow:…", "step:…". */
  subject: string;
  predicate: string;
  object: string;
  /** Human-readable statement. */
  statement: string;
  source: Provenance["source"];
  /** Where exactly: "objective", "screen:/route", "planner:heuristic", "run:<id>", "person". */
  sourceRef: string;
  authority: TrustState;
  confidence: number;
  /** Scope the claim applies to (population, tenant, UI version). */
  scope?: string;
  observedAt: number;
  validatedBy?: string;
  validatedAt?: number;
  /** Claim ids this claim contradicts. */
  contradicts: string[];
  supersedes?: string;
  supersededBy?: string;
  status: ClaimStatus;
  reason?: string;
}

// ───────────────────────────── Trust & autonomy ─────────────────────────────

/**
 * Action classes for autonomy. Reversibility and consequence drive how much
 * autonomy an action may receive.
 */
export type ActionClass = "A_read" | "B_reversible_write" | "C_consequential_write" | "D_external_or_destructive";

export type AutonomyPolicy = "auto" | "ask" | "never";

export interface AutonomyRule {
  actionClass: ActionClass;
  label: string;
  /** May the person do this at all (as far as Synforma knows)? */
  human: boolean;
  /** What Synforma may do on the person's behalf. */
  synforma: AutonomyPolicy;
  rationale: string;
}

/** Every workflow has one. It says what Synforma may do, ask about, or never do on its own. */
export interface AutonomyContract {
  workflowId: string;
  version: number;
  rules: AutonomyRule[];
  generatedAt: number;
  approvedBy?: string;
  approvedAt?: number;
}

export type TrustDecision = "act" | "prepare_ask" | "guide" | "ask" | "stop";

// ───────────────────────────── Provenance & rollback ledger ─────────────────────────────

export interface LedgerEntry {
  id: string;
  runId: string;
  programId: string;
  stepId: string;
  t: number;
  requestedBy: RunActor;
  /** What Synforma believed the intent was. */
  intent: string;
  /** Claim ids or requirement ids the action relied on. */
  reliedOn: string[];
  /** "person": the value of a judgment field, given by a person for this run. */
  decidedBy: PlannerKind | "rule" | "person";
  actionClass: ActionClass;
  /** What was planned. `liveName` is what the control was called when it was activated, when that differs. */
  action: { kind: ActionKind; label: string; targetName?: string; targetRole?: ElementRole; liveName?: string };
  /** Concrete URL of the frame before and after the action: Undo writes only while the frame is still on the form. */
  screens?: { before: string; after: string };
  /**
   * A class C or D click that the application answered with a message while it kept the form open with its values. What
   * it did is not known, but it does not count as a submission.
   */
  keptFormOpen?: boolean;
  before?: { key: string; value: string };
  after?: { key: string; value: string };
  approval: "granted" | "denied" | "not_required";
  result: "ok" | "failed";
  /** Where the value of an entry came from, for a later run over the same form. */
  source?: ValueSource;
  regrounded?: boolean;
  rollback: { possible: boolean; method: "restore_value" | "compensating_action" | "none"; reason?: string };
  rolledBackAt?: number;
}

// ───────────────────────────── Trust & audit ─────────────────────────────

export type AuditActor = RunActor | "admin" | "synforma";

export interface AuditEntry {
  id: string;
  t: number;
  actor: AuditActor;
  action: string;
  target?: string;
  detail?: string;
  runId?: string;
  programId?: string;
  approval?: "requested" | "granted" | "denied";
}

/**
 * One live control, as an approval is bound to it. Two controls are the same only when all of this is: a "Confirm" in
 * another dialog, section or screen is another control.
 */
export interface ControlIdentity {
  key: string;
  name: string;
  role?: ElementRole;
  dialog?: string;
  region?: string;
  url?: string;
  actionClass: ActionClass;
}

/**
 * Where a value in an approval request comes from: a person decided it; a person wrote it in the work context; Synforma
 * suggested it there and nobody changed it; Synforma's rules chose it; the application already held it; the field holds
 * something else than the run entered, and nobody can tell who changed it; or it is a requirement of which approving says
 * that the person has judged it.
 */
export type ValueSource = "person" | "context" | "suggested" | "rule" | "application" | "changed" | "statement";

export interface ApprovalField {
  /** The live field's key. */
  key: string;
  name: string;
  /** The name, with the section when two fields share one. */
  label: string;
  section?: string;
  value: string;
  source: ValueSource;
  /** The requirements the value was entered for, or that a person was asked about with this field. */
  requirementIds?: string[];
  /** The field's role, to find it again when its key has changed. */
  role?: ElementRole;
  /** The screen it was entered on. */
  on?: string;
  /** Nothing shows now whether the field still holds the value. */
  unread?: boolean;
}

/** A box of the commit screen, for the person to tick in the approval. It comes unticked, and Synforma ticks the ones they ticked. */
export interface ApprovalBox {
  key: string;
  /** What the box says, in the application's words. */
  name: string;
  section?: string;
  /** The form does not go on without it. */
  required?: boolean;
  /** Its words are a statement of whoever ticks it. */
  statement?: boolean;
}

/** The person's decision on an approval. `ticked`: the keys of the boxes they ticked in it. */
export type ApprovalDecision = "granted" | "denied" | { decision: "granted"; ticked: string[] };

/** A judgment field put to a person, as the application shows it now. */
export interface JudgmentField {
  /** Under which the answer is returned. */
  key: string;
  name: string;
  section?: string;
  /** What the plan calls it, when it has another name now. */
  plannedName?: string;
  role: ElementRole;
  description?: string;
  inputType?: string;
  /** The choices the field offers now, in its own order, without a placeholder and without disabled ones. Absent for free text and for a box ("true" or "false"). */
  options?: string[];
  /** What the field holds now: a fact to show, never a preselection. */
  current?: string;
  requirements: Pick<Requirement, "id" | "text" | "expectation">[];
  /** Nothing about the field asks for a judgment: it is asked about because no requirement says what goes in. */
  plain?: boolean;
  /** The application has marked the field; what it says about it, empty when it says nothing. */
  refused?: string;
}

/** One question for every judgment field that is open at that moment. */
export interface JudgmentRequest {
  stepId: string;
  fields: JudgmentField[];
}

/** Value per `JudgmentField.key`; a field without one, or null as a whole, means "I will enter it myself". */
export type JudgmentAnswer = Record<string, string> | null;

/** A judgment field that ended a run, or was left in it, and why in plain words. */
export interface LeftJudgment {
  name: string;
  why: string;
  requirementIds: string[];
  /** It asks for no judgment itself; no requirement says what goes in. */
  plain?: boolean;
}

export interface ApprovalRequest {
  id: string;
  runId: string;
  stepId: string;
  title: string;
  summary: string;
  /** Field → value about to be committed. */
  payload: Record<string, string>;
  /** The same fields with where each value comes from. `label` is the key in `payload`. */
  fields?: ApprovalField[];
  /**
   * Judgment requirements no field could be put under: approving is the person's statement that they have judged them.
   * By name: the fields they decided and the ones they left on this form, and others that hold something and may be about it.
   */
  statements?: { requirementId: string; text: string; decided?: string[]; left?: string[]; maybe?: string[]; /** Its field is still to come: nothing is stated about it yet. */ pending?: boolean }[];
  /** Boxes of the commit screen no requirement covers: the person ticks them here. */
  boxes?: ApprovalBox[];
  /** Judgment fields that nobody decided in this run and that go along as they are, with what they hold where it is the application's. */
  undecided?: { name: string; value?: string; why: string }[];
  /** The live control the decision is about; the approval counts for this one only. */
  control?: ControlIdentity;
  /** What the plan calls that control, when it has another name now. */
  plannedName?: string;
  /** False when the control is not the step's commit but a click Synforma may not take as routine. */
  commit?: boolean;
  requestedAt: number;
  decision?: "granted" | "denied";
  decidedAt?: number;
}

// ───────────────────────────── Metrics ─────────────────────────────

export interface StepMetrics {
  stepId: string;
  title: string;
  entered: number;
  completed: number;
  medianDurationMs: number | null;
  errors: number;
  hesitations: number;
  backtracks: number;
  assistanceShown: number;
  assistRequested: number;
  /** 0..1 friction index derived from the above; null when insufficient data. */
  friction: number | null;
}

export interface CohortMetrics {
  runs: number;
  completed: number;
  rate: number | null;
  medianDurationMs: number | null;
}

export interface ProgramMetrics {
  runs: number;
  byActor: Record<RunActor, number>;
  completed: number;
  /** Of the intended outcomes, how many happened correctly? null until enough runs. */
  intentToOutcomeRate: number | null;
  medianDurationMs: number | null;
  steps: StepMetrics[];
  control: CohortMetrics;
  treatment: CohortMetrics;
  /** Agent (Act) runs, reported separately from people. */
  agent: CohortMetrics;
  /** Human-only cohort (excludes synthetic simulation). */
  human: CohortMetrics;
  /** Synthetic (simulation) cohort, labeled as such. */
  synthetic: CohortMetrics;
  /** Total semantic re-groundings across runs (self-healing events). */
  regroundings: number;
  /** Minimum sample reached for descriptive statistics. */
  sufficient: boolean;
  minimumRuns: number;
}

// ───────────────────────────── Settings ─────────────────────────────

export interface SynformaSettings {
  /** "auto": the language model when the server has a key, else heuristic. "llm": same, but the UI warns when no key is set. "ensemble": several readers plan side by side, the server's participants among them when it names any; "auto" does so only then. */
  plannerPreference: "auto" | "heuristic" | "llm" | "ensemble";
  /** Default assistance preference for new runs. */
  assistancePreference: AssistancePreference;
  /** Pointer / keyboard-metadata sensing on (never raw text; never on password fields). */
  interactionSensing: boolean;
  /** Sensing paused by the person (visible state). */
  sensingPaused: boolean;
  /** Hesitation threshold in ms before the overlay considers the person stuck. */
  hesitationThresholdMs: number;
  /** Always require approval before commit actions in Act mode. */
  requireApprovalForCommit: boolean;
  /** Share of human runs assigned to treatment for interventions under test. */
  treatmentShare: number;
  /** Mission Control layout: the one-screen "simple" view or the full eight-phase "advanced" view. */
  demoView: "simple" | "advanced";
  /** Target application chosen for the next program (id from lib/synforma/targets.ts). */
  demoTarget: string;
  /** "auto": consult the decision model (Jev) when the server has credentials; "off": the lexical rules alone. */
  decisionPreference: "auto" | "off";
}

export const DEFAULT_SETTINGS: SynformaSettings = {
  plannerPreference: "auto",
  assistancePreference: "work_with_me",
  interactionSensing: true,
  sensingPaused: false,
  hesitationThresholdMs: 12_000,
  requireApprovalForCommit: true,
  treatmentShare: 0.5,
  demoView: "simple",
  demoTarget: "crm",
  decisionPreference: "auto",
};
