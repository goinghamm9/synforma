import { ZodError } from "zod";
import type { DiscoveredState } from "../engine/explorer";
import { annotateNode, createGraph, nodeId } from "../graph/work-graph";
import { keywordsOf } from "../interaction/grounding";
import type { PlannerTask } from "../models/jobs";
import type { ParsedObjective, PlannerCallRecord, PlannerKind, Requirement, Workflow } from "../types";
import { HeuristicPlanner, needsJudgment, requirementFieldScore } from "./heuristic";
import { REMOTE_DEADLINE_MS } from "./deadlines";
import { AssistanceSchema, DiagnosisSchema, FieldMappingSchema, ParsedObjectiveSchema, PlannerCallMetaSchema, plannerKindOf, type PlannerJobs, type PlannerRequest } from "./protocol";
import type { AssistanceContent, ComposeAssistanceInput, DiagnoseInput, DiagnoseOutput, InferWorkflowInput, ParseObjectiveInput, Planner, PlannerWait } from "./types";

/**
 * RemotePlanner — browser-side client for the server-side LLM planner (Claude, OpenAI, Gemini, Grok or a named endpoint).
 *
 * The LLM runs only on the server (app/api/planner). It receives structured
 * inputs and must return JSON that validates against the protocol schemas.
 * Structural work (paths, actions, anchors, graph edges) stays in the
 * heuristic planner: the LLM improves understanding, it does not replace the
 * deterministic machinery. Two rules keep a live demo fast and predictable:
 *
 *  - Every call has a deadline (REMOTE_DEADLINE_MS, ./deadlines.ts), a little
 *    longer than the route's own and shorter than the host's limit. A call that
 *    has not answered by then is abandoned and the heuristic result is used,
 *    with the reason recorded in `lastError` so the UI can label the fallback.
 *    `onWait` says when a call starts and ends, so the UI can show the wait.
 *  - The model's answer is additive. The heuristic's requirement list is the
 *    executable contract (ids, wording, expectations); the model contributes
 *    titles, population, constraints, judgment flags and fills mapping gaps,
 *    but never overrides a mapping the heuristic is confident about.
 *
 * Every call leaves a PlannerCallRecord (`takeCalls`): the caller stores it with
 * the program or the run it belongs to.
 *
 * The server can give each job its own model. The browser never chooses one: it
 * learns from the status which jobs have a model, sends no request for the
 * others, and `kindFor` says what did a job. Fields are mapped by a model only
 * when the plan differs from the one the rules make without it.
 */

/** A heuristic mapping at or above this score is kept even when the model prefers another field. */
const CONFIDENT_HEURISTIC = 0.5;

/** The route's own error texts; only these are copied into a record, so no foreign text can reach it. */
export const ROUTE_ERRORS = ["planner timed out", "planner provider error", "planner provider rate limited", "planner output failed validation", "planner not configured", "rate limit exceeded", "daily planner budget reached", "usage store unavailable", "request origin not allowed", "request body too large", "invalid planner request"];

/** Failures described in fixed words: a parser's own message can quote the text it failed on. */
function describeFailure(e: unknown): string {
  if (e instanceof SyntaxError) return "the answer was not JSON";
  if (e instanceof ZodError) return "the answer did not match the schema";
  return "planner API unreachable";
}

/** How much each mode automates. A model answer may lower a step's mode, never raise it above the one the rules give without the model. */
const AUTOMATION = { guide: 0, assist: 1, act: 2 } as const;

/** A model mapping below this confidence is not used. */
const MIN_CONFIDENCE = 0.5;

type Mapping = { requirementId: string; fieldKey: string; stateId: string; confidence: number };

/** Merge the model's reading of an objective over the heuristic's without changing the executable requirement list. */
export function mergeParsed(base: ParsedObjective, llm: ParsedObjective): ParsedObjective {
  let requirements: Requirement[];
  if (!base.requirements.length && llm.requirements.length) {
    // The heuristic found no list: the model's requirements are all there is. Keywords are always recomputed, and what
    // the rules would call a judgment is one, whatever the model says.
    requirements = llm.requirements.map((r) => ({ ...r, keywords: keywordsOf(r.text), judgment: r.judgment || needsJudgment(`${r.text} ${r.expectation?.fieldHint ?? ""}`) }));
  } else if (llm.requirements.length === base.requirements.length) {
    // Same list: the model may add caution (judgment), never remove it; wording and expectations stay the heuristic's.
    requirements = base.requirements.map((r, i) => ({ ...r, judgment: r.judgment || llm.requirements[i].judgment }));
  } else {
    requirements = base.requirements;
  }
  return {
    ...base,
    title: llm.title || base.title,
    population: llm.population || base.population,
    targetBehavior: llm.targetBehavior || base.targetBehavior,
    policyConstraints: llm.policyConstraints.length ? llm.policyConstraints : base.policyConstraints,
    successDefinition: llm.successDefinition || base.successDefinition,
    objectHints: base.objectHints.length ? base.objectHints : llm.objectHints,
    entryHints: base.entryHints.length ? base.entryHints : llm.entryHints,
    confidence: Math.max(base.confidence, llm.confidence),
    requirements,
  };
}

/**
 * Apply the model's requirement→field mappings as field hints. A mapping is used only when it names a real field,
 * the model is at least moderately confident, and the heuristic has no confident choice of its own for that requirement.
 * A judgment requirement in `placed`, the ids the rules have put on a step without the model, stays where it is.
 */
export function applyMappings(parsed: ParsedObjective, mappings: Mapping[], states: DiscoveredState[], placed: ReadonlySet<string> = new Set()): ParsedObjective {
  const formStates = states.filter((s) => s.page.fields.length);
  return {
    ...parsed,
    requirements: parsed.requirements.map((r) => {
      if (r.kind !== "field" || (r.judgment && placed.has(r.id))) return r;
      const m = mappings.find((x) => x.requirementId === r.id && x.confidence >= MIN_CONFIDENCE);
      if (!m) return r;
      const field = states.find((s) => s.id === m.stateId)?.page.fields.find((f) => f.key === m.fieldKey);
      if (!field) return r;
      let bestScore = 0;
      let bestKey: string | undefined;
      for (const s of formStates) {
        for (const f of s.page.fields) {
          const score = requirementFieldScore(r, f);
          if (score > bestScore) {
            bestScore = score;
            bestKey = f.key;
          }
        }
      }
      if (bestScore >= CONFIDENT_HEURISTIC && bestKey !== field.key) return r;
      return { ...r, expectation: { ...(r.expectation ?? { fieldHint: r.text }), fieldHint: field.name } };
    }),
  };
}

/** requirement id → the screen of the step the workflow fulfills it on. */
function placements(wf: Workflow): Map<string, string | undefined> {
  return new Map(wf.steps.flatMap((s) => s.requirementIds.map((id) => [id, s.screenId] as const)));
}

export class RemotePlanner implements Planner {
  private readonly heuristic = new HeuristicPlanner();
  lastError: string | null = null;
  onWait?: (wait: PlannerWait | null) => void;
  private calls: PlannerCallRecord[] = [];
  /** What did each job the last time it was asked for. */
  private readonly did = new Map<PlannerTask, PlannerKind>();

  constructor(
    /** The vendor the server reported as configured; only used for labels and provenance. */
    readonly kind: Exclude<PlannerKind, "heuristic">,
    private readonly endpoint = `${process.env.NEXT_PUBLIC_BASE_PATH ?? ""}/api/planner`,
    private readonly deadlineMs = REMOTE_DEADLINE_MS,
    /** Which model the server gives each job; absent from an older server, and then every job is sent. */
    private readonly jobs?: PlannerJobs,
  ) {}

  kindFor(task: PlannerTask): PlannerKind {
    const job = this.jobs?.[task];
    if (job && !job.configured) return "heuristic";
    return this.did.get(task) ?? plannerKindOf(this.providerOf(task));
  }

  private providerOf(task: PlannerTask): string {
    return this.jobs?.[task]?.provider ?? this.kind;
  }

  takeCalls(): PlannerCallRecord[] {
    const taken = this.calls;
    this.calls = [];
    return taken;
  }

  private record(task: PlannerTask, at: number, body: unknown, fallbackReason?: string) {
    const meta = PlannerCallMetaSchema.safeParse(body).data;
    const provider = meta?.provider ?? this.providerOf(task);
    this.did.set(task, fallbackReason ? "heuristic" : plannerKindOf(provider));
    this.calls.push({
      at,
      task,
      provider,
      model: meta?.model,
      modelReported: meta?.modelReported,
      latencyMs: meta?.latencyMs ?? Date.now() - at,
      inputTokens: meta?.usage?.inputTokens,
      outputTokens: meta?.usage?.outputTokens,
      attempts: meta?.attempts,
      fallbackReason,
    });
  }

  /** The server's answer, or null when the rules do the job: the call failed, or the job has no model and none was made. */
  private async call<T>(req: PlannerRequest, parse: (raw: unknown) => T): Promise<T | null> {
    if (this.jobs?.[req.task]?.configured === false) return null;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.deadlineMs);
    const at = Date.now();
    this.onWait?.({ kind: plannerKindOf(this.providerOf(req.task)), task: req.task, since: at, deadlineMs: this.deadlineMs });
    let body: unknown;
    try {
      const res = await fetch(this.endpoint, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(req), signal: controller.signal });
      if (!res.ok) {
        this.lastError = `Planner API ${res.status}`;
        body = await res.json().catch(() => undefined);
        const cause = ROUTE_ERRORS.find((known) => known === (body as { error?: unknown } | undefined)?.error);
        this.record(req.task, at, body, cause ? `${this.lastError}: ${cause}` : this.lastError);
        return null;
      }
      const json = await res.json();
      body = json;
      const parsed = parse(json.result ?? json);
      this.lastError = null;
      this.record(req.task, at, body);
      return parsed;
    } catch (e) {
      const seconds = this.deadlineMs < 1000 ? (this.deadlineMs / 1000).toFixed(1) : String(Math.round(this.deadlineMs / 1000));
      this.lastError = controller.signal.aborted ? `no answer within ${seconds} s` : describeFailure(e);
      this.record(req.task, at, body, this.lastError);
      return null;
    } finally {
      clearTimeout(timer);
      this.onWait?.(null);
    }
  }

  async parseObjective(input: ParseObjectiveInput): Promise<ParsedObjective> {
    const [base, llm] = await Promise.all([this.heuristic.parseObjective(input), this.call({ task: "parseObjective", ...input }, (raw) => ParsedObjectiveSchema.parse(raw))]);
    return llm ? mergeParsed(base, llm) : base;
  }

  async inferWorkflow(input: InferWorkflowInput): Promise<Workflow> {
    // Ask the LLM for requirement→field mappings and per-state modes, then let the
    // heuristic planner build the executable workflow with those hints applied.
    const states = input.states
      .filter((s) => s.page.fields.length)
      .map((s) => ({
        id: s.id,
        label: s.label,
        route: s.route,
        fields: s.page.fields.map((f) => ({ key: f.key, name: f.name, role: f.role, options: f.options, region: f.region, required: f.required })),
      }));
    const llm = await this.call({ task: "mapFields", parsed: input.parsed, states }, (raw) => FieldMappingSchema.parse(raw));
    if (!llm) return this.heuristic.inferWorkflow(input);
    // What the rules make of the same input without the model, on a graph of its own: the ceiling for every step.
    const dryRun = (parsed: ParsedObjective) => this.heuristic.inferWorkflow({ ...input, parsed, graph: createGraph("planner-dry-run") });
    const rules = await dryRun(input.parsed);
    // As text, because the steps below are changed in place.
    const rulesSteps = JSON.stringify(rules.steps);
    const placed = placements(rules);
    let parsed = applyMappings(input.parsed, llm.mappings, input.states, new Set(placed.keys()));
    // Hints can also make another form win as a whole. If that would take a judgment requirement off its screen, no hint is used.
    const hinted = placements(await dryRun(parsed));
    if (input.parsed.requirements.some((r) => r.judgment && placed.has(r.id) && hinted.get(r.id) !== placed.get(r.id))) parsed = input.parsed;
    const wf = await this.heuristic.inferWorkflow({ ...input, parsed });
    for (const step of wf.steps) {
      const rule = rules.steps.find((x) => x.screenId === step.screenId && x.index === step.index && !x.commit);
      if (!rule || step.commit) continue;
      if (AUTOMATION[rule.mode] < AUTOMATION[step.mode]) {
        step.mode = rule.mode;
        step.modeRationale = rule.modeRationale;
      }
      step.judgment ||= rule.judgment;
    }
    for (const sm of llm.stepModes) {
      const st = input.states.find((s) => s.id === sm.stateId);
      const step = st ? wf.steps.find((x) => x.screenId === st.screenNodeId && !x.commit) : undefined;
      if (step && AUTOMATION[sm.mode] <= AUTOMATION[step.mode]) {
        step.mode = sm.mode;
        step.modeRationale = `${sm.rationale} (language model)`;
      }
    }
    // An answer that was overruled, refused or agreed with the rules is an answer, and is recorded as one. But the plan is
    // step for step what it is without it, so the rules did the job.
    if (JSON.stringify(wf.steps) === rulesSteps) this.did.set("mapFields", "heuristic");
    // The graph was written while the workflow was built; it must show the modes that hold now.
    for (const step of wf.steps) annotateNode(input.graph, nodeId("step", wf.id, step.id), { description: step.modeRationale, data: { mode: step.mode, judgment: step.judgment } });
    return wf;
  }

  async diagnose(input: DiagnoseInput): Promise<DiagnoseOutput> {
    const llm = await this.call(
      {
        task: "diagnose",
        step: { id: input.step.id, title: input.step.title, judgment: input.step.judgment, commit: input.step.commit, reveals: input.step.reveals, requirementIds: input.step.requirementIds },
        signals: input.signals.map((s) => ({ type: s.type, magnitude: s.magnitude, detail: s.detail })),
        requirements: input.requirements,
      },
      (raw) => DiagnosisSchema.parse(raw),
    );
    return llm ?? this.heuristic.diagnose(input);
  }

  async composeAssistance(input: ComposeAssistanceInput): Promise<AssistanceContent> {
    const base = await this.heuristic.composeAssistance(input);
    const llm = await this.call(
      {
        task: "composeAssistance",
        step: {
          id: input.step.id,
          title: input.step.title,
          judgment: input.step.judgment,
          commit: input.step.commit,
          reveals: input.step.reveals,
          requirementIds: input.step.requirementIds,
          fieldNames: input.step.actions.map((a) => a.targetName ?? "").filter(Boolean),
        },
        requirements: input.requirements,
        hypothesis: input.hypothesis,
        technique: { id: input.technique.id, name: input.technique.name, mechanism: input.technique.mechanism, description: input.technique.description, example: input.technique.example, mode: input.technique.mode, cautions: input.technique.cautions },
        policyConstraints: input.policyConstraints,
      },
      (raw) => AssistanceSchema.parse(raw),
    );
    if (!llm) return base;
    return {
      title: llm.title,
      body: llm.body,
      anchor: llm.anchorElementName ? { ...base.anchor, elementName: llm.anchorElementName } : base.anchor,
      offerAssist: input.step.judgment ? false : llm.offerAssist,
      source: llm.source ?? base.source,
    };
  }
}
