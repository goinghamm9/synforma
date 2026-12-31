import type { DiscoveredState } from "../engine/explorer";
import type { PlannerTask } from "../models/jobs";
import type {
  Hypothesis,
  InterventionTechnique,
  ParsedObjective,
  PlannerCallRecord,
  PlannerKind,
  Requirement,
  SemanticAnchor,
  StruggleSignal,
  WorkGraph,
  Workflow,
  WorkflowStep,
} from "../types";

/**
 * The Planner is the reasoning boundary of Synforma.
 *
 * Two implementations exist:
 *  - HeuristicPlanner: deterministic, lexical, runs without any API key.
 *  - RemotePlanner: server-side LLM (Claude, OpenAI, Gemini, Grok or a named endpoint, chosen per job on the server) with structured JSON output validated by Zod.
 *
 * Both consume the same inputs and produce the same typed outputs, so the
 * rest of the system (explorer, runner, observer, adoption engine, UI) does not
 * care which one is active. The LLM is never the source of scientific truth:
 * techniques and citations come from the registries.
 */

export interface ParseObjectiveInput {
  objectiveText: string;
  appName: string;
}

export interface InferWorkflowInput {
  parsed: ParsedObjective;
  states: DiscoveredState[];
  graph: WorkGraph;
  startUrl: string;
}

export interface DiagnoseInput {
  step: WorkflowStep;
  workflow: Workflow;
  requirements: Requirement[];
  signals: StruggleSignal[];
}

export type DiagnoseOutput = Omit<Hypothesis, "id" | "programId" | "createdAt">;

export interface ComposeAssistanceInput {
  step: WorkflowStep;
  workflow: Workflow;
  requirements: Requirement[];
  hypothesis: DiagnoseOutput;
  technique: InterventionTechnique;
  policyConstraints: string[];
}

export interface AssistanceContent {
  title: string;
  body: string;
  anchor?: SemanticAnchor;
  offerAssist: boolean;
  source?: string;
}

/** A call to the server-side planner that has not been answered yet. */
export interface PlannerWait {
  /** Whose answer is awaited. */
  kind: PlannerKind;
  task: PlannerCallRecord["task"];
  /** When the call was sent. */
  since: number;
  /** The rules take over this long after `since` at the latest. */
  deadlineMs: number;
}

export interface Planner {
  readonly kind: PlannerKind;
  parseObjective(input: ParseObjectiveInput): Promise<ParsedObjective>;
  inferWorkflow(input: InferWorkflowInput): Promise<Workflow>;
  diagnose(input: DiagnoseInput): Promise<DiagnoseOutput>;
  composeAssistance(input: ComposeAssistanceInput): Promise<AssistanceContent>;
  /** Records of the server calls made since the last time this was asked, for whoever persists them. Absent on planners that make none. */
  takeCalls?(): PlannerCallRecord[];
  /** Set by whoever shows progress: called with the wait when a server call starts and with null when it ends. */
  onWait?: (wait: PlannerWait | null) => void;
  /** What does a job: the kind that answered its last call ("heuristic" after a fallback, and after a field mapping that held nothing to use), before any call the one configured for it. Absent on planners where `kind` does every job. */
  kindFor?(task: PlannerTask): PlannerKind;
}

/** Capabilities that can be switched off to simulate less capable (synthetic) users. */
export interface RunCapabilities {
  /** Use the synonym lexicon when re-grounding elements. */
  synonyms: boolean;
  /** Expand disclosures / open tabs to reveal hidden fields. */
  expand: boolean;
  /** Repair validation errors (e.g. date format) and retry. */
  fixValidation: boolean;
  /** Fill fields that the interface does not mark as required. */
  fillOptional: boolean;
}

export const FULL_CAPABILITIES: RunCapabilities = { synonyms: true, expand: true, fixValidation: true, fillOptional: true };
