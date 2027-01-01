import { ZodError } from "zod";
import type { DiscoveredState } from "../engine/explorer";
import { annotateNode, createGraph, nodeId } from "../graph/work-graph";
import { keywordsOf } from "../interaction/grounding";
import { similarity } from "../interaction/text";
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

/** The same sentence, whatever its case, spacing, quotation marks or punctuation. */
const constraintKey = (text: string) => text.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();

/** From this similarity on, two requirement texts say the same thing. */
const SAME_REQUIREMENT = 0.6;

/**
 * Which of the model's requirements says the same as each of the rules', by text alone: best pair first, one to one, of
 * equal pairs the earlier in both lists. A model numbers its own list and never sees the rules' ids, so neither an id
 * nor a position says which is which: one line more at the top would move every flag. `left` holds the model's
 * requirements that matched none.
 */
function sameByText(base: Requirement[], llm: Requirement[]): { same: Map<number, Requirement>; left: Requirement[] } {
  const pairs = base.flatMap((r, i) => llm.map((m, j) => ({ i, j, s: similarity(r.text, m.text) }))).filter((x) => x.s >= SAME_REQUIREMENT);
  pairs.sort((a, b) => b.s - a.s || a.i - b.i || a.j - b.j);
  const same = new Map<number, Requirement>();
  const taken = new Set<number>();
  for (const { i, j } of pairs) {
    if (same.has(i) || taken.has(j)) continue;
    same.set(i, llm[j]);
    taken.add(j);
  }
  return { same, left: llm.filter((_, j) => !taken.has(j)) };
}

/**
 * Merge the model's reading of an objective over the heuristic's without changing the executable requirement list, nor
 * what the rules plan with: the target behaviour decides whether a destructive button may end a run, and an object hint
 * decides which form wins. Both stay the rules' own, so that no reading of a model moves the ceiling the plan is held to.
 */
export function mergeParsed(base: ParsedObjective, llm: ParsedObjective): ParsedObjective {
  let requirements: Requirement[];
  if (!base.requirements.length && llm.requirements.length) {
    // The heuristic found no list: the model's requirements are all there is. Keywords are always recomputed, and what
    // the rules would call a judgment is one, whatever the model says. Ids are numbered here: the plan and the runner
    // find a requirement by its id, so two with one id, or an id of another shape, would hide one behind the other.
    requirements = llm.requirements.map((r, i) => ({ ...r, id: `r${i + 1}`, keywords: keywordsOf(r.text), judgment: r.judgment || needsJudgment(`${r.text} ${r.expectation?.fieldHint ?? ""}`) }));
  } else {
    // The rules' list stays, with its wording and expectations, however long the model's is. The model may add caution
    // (judgment), never remove it, and its flag goes to the requirement whose text it stands beside. A flag on a line
    // that matches none is not dropped: it may belong to any requirement the model's list matched no line to, so each
    // of those is treated as a judgment. Asking a person once too often is the cheap mistake.
    const { same, left } = sameByText(base.requirements, llm.requirements);
    const unplaced = left.some((m) => m.judgment);
    requirements = base.requirements.map((r, i) => ({ ...r, judgment: r.judgment || Boolean(same.get(i)?.judgment) || (unplaced && !same.has(i)) }));
  }
  // The rules found nothing to plan: the list is the model's, and so are the hints that say which form it is about.
  // With a list of their own the rules have a plan of their own, and a model's hint does not move it to another form.
  const modelReads = !base.requirements.length;
  // The rules' constraints stay; a model adds to them and never takes one away. A sentence the rules already hold, as a
  // constraint or as a requirement that is not a field, is not added a second time.
  const known = new Set([...base.policyConstraints, ...base.requirements.filter((r) => r.kind !== "field").map((r) => r.text)].map(constraintKey));
  const added = llm.policyConstraints.filter((text) => {
    const key = constraintKey(text);
    if (!key || known.has(key)) return false;
    known.add(key);
    return true;
  });
  return {
    ...base,
    title: llm.title || base.title,
    population: llm.population || base.population,
    policyConstraints: [...base.policyConstraints, ...added],
    successDefinition: llm.successDefinition || base.successDefinition,
    objectHints: modelReads && !base.objectHints.length ? llm.objectHints : base.objectHints,
    entryHints: modelReads && !base.entryHints.length ? llm.entryHints : base.entryHints,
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

/** One value a plan enters: the field, where the value comes from, and how the step that enters it is performed. */
interface Write {
  /** The screen and the field's key. */
  field: string;
  /** `req:r1`, `req:r1:date` (the date that goes with a requirement), `field:key` (the field's own default), or `=` and a value the rules took from a requirement's text. */
  source: string;
  commit: boolean;
  mode: number;
}

/** What a hint must leave as it is: where the plan ends, every value it enters and everything else it does. */
interface PlanShape {
  /** The form the plan fills and every commit: the route and the control of each. */
  end: string;
  writes: Write[];
  /** Every action that enters no value (opening a record, Next, expanding, the commit): its screen, its kind and its control. */
  others: { what: string; opens?: string }[];
}

function shapeOf(wf: Workflow): PlanShape {
  const writes = wf.steps.flatMap((step) =>
    step.actions
      .filter((a) => (a.kind === "type" || a.kind === "select" || a.kind === "check") && a.value !== undefined)
      .map((a): Write => {
        const value = a.value as string;
        const templated = /^\{\{((?:req|field):[^}]*)\}\}$/.exec(value);
        return { field: `${step.screenId} ${a.target}`, source: templated ? templated[1] : `=${value}`, commit: step.commit, mode: AUTOMATION[step.mode] };
      }),
  );
  const isWrite = (a: Workflow["steps"][number]["actions"][number]) => (a.kind === "type" || a.kind === "select" || a.kind === "check") && a.value !== undefined;
  const others = wf.steps.flatMap((step) =>
    step.actions.filter((a) => !isWrite(a)).map((a) => ({ what: `${step.screenId} ${a.kind} ${a.target ?? a.url ?? ""}`, ...(a.kind === "expand" && a.target !== undefined ? { opens: a.target } : {}) })),
  );
  const end = JSON.stringify([wf.steps.find((s) => s.requirementIds.length)?.route, wf.steps.filter((s) => s.commit).map((s) => [s.route, s.actions.at(-1)?.target])]);
  return { end, writes, others };
}

/**
 * The controls that open something and hold no value: a tab, and a button that says whether it is expanded. Expanding
 * one to reach a field is no entry. A switch, a box or any other control is not among them: turning it is a value.
 */
function openingsIn(states: DiscoveredState[]): Set<string> {
  const all = states.flatMap((s) => [...s.page.actions, ...s.page.fields, ...s.page.elements]);
  return new Set(all.filter((e) => e.role === "tab" || (e.role === "button" && e.expanded !== undefined && e.checked === undefined)).map((e) => e.key));
}

/** The requirement a value comes from, for its own value and for the date that goes with it. */
const ownerOf = (source: string) => /^req:([^:]+)/.exec(source)?.[1];

/**
 * Why the hint for requirement `id` is not used, if it is not. Compared with the plan without it, the plan with it may
 * differ in what is entered for this requirement, in an opening that holds no value, and in nothing else: it ends where
 * it ended and does nothing besides; every value of another
 * requirement and every value the rules took from a requirement's text is entered in the same field, by the same step,
 * no less carefully; this requirement does not enter or leave the commit step and is not filled with less care; and
 * neither its value nor the date that goes with it lands in a field that holds something else.
 */
function objection(before: PlanShape, after: PlanShape, id: string, openings: ReadonlySet<string>): string | null {
  if (after.end !== before.end) return "the plan would end elsewhere";
  // Everything else the plan does stays as it is. Only an opening that holds no value may come or go with the field.
  const rest = (shape: PlanShape) => shape.others.filter((o) => !(o.opens !== undefined && openings.has(o.opens))).map((o) => o.what).sort().join("\n");
  if (rest(after) !== rest(before)) return "the plan would do something besides";
  const own = (w: Write) => ownerOf(w.source) === id;
  const touched = new Set([...before.writes, ...after.writes].filter(own).map((w) => w.field));
  // A field's own default comes and goes with the requirement that takes or leaves the field; anywhere else it stays.
  const fixed = (w: Write) => !own(w) && !(w.source.startsWith("field:") && touched.has(w.field));
  const key = (w: Write) => `${w.field} ${w.source}`;
  const was = new Map(before.writes.filter(fixed).map((w) => [key(w), w]));
  const is = new Map(after.writes.filter(fixed).map((w) => [key(w), w]));
  for (const [k, w] of was) {
    const now = is.get(k);
    if (!now) return w.source.startsWith("=") ? "a value the rules entered would be lost" : "another requirement would move";
    if (now.commit !== w.commit || now.mode > w.mode) return "another requirement would be filled with less care";
  }
  for (const [k, w] of is) if (!was.has(k)) return w.source.startsWith("=") ? "the rules would enter a value they did not enter" : "another requirement would move";
  const placed = (shape: PlanShape) => shape.writes.find((w) => w.source === `req:${id}`);
  const [from, to] = [placed(before), placed(after)];
  if (!to) return from ? "the requirement would lose its place" : null;
  if (to.commit !== (from?.commit ?? false)) return "the commit step would fill something else";
  if (from && to.mode > from.mode) return "the requirement would be filled with less care";
  // Neither its value nor its date goes into a field that holds another requirement's value or a value from a requirement's text,
  // unless the rules had put them together themselves.
  const shared = (shape: PlanShape) => new Set(shape.writes.filter(own).flatMap((w) => shape.writes.filter((o) => o.field === w.field && !own(o) && !o.source.startsWith("field:")).map((o) => `${w.source} ${key(o)}`)));
  const together = shared(before);
  for (const pair of shared(after)) if (!together.has(pair)) return "the field already holds another requirement";
  return null;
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
    const hinted = applyMappings(input.parsed, llm.mappings, input.states, new Set(placements(rules).keys()));
    let parsed = input.parsed;
    if (!rules.steps.length) {
      // The rules have no plan, so nothing of theirs can move: the model's mappings make the plan.
      parsed = hinted;
    } else {
      // The rules have a plan. A hint moves its own requirement and nothing else: one hint at a time, each on top of
      // those kept before it, and a hint the plan cannot take without one of the changes `objection` names is not used.
      let shape = shapeOf(rules);
      const openings = openingsIn(input.states);
      for (const [i, r] of hinted.requirements.entries()) {
        if (r === input.parsed.requirements[i]) continue;
        const trial = { ...parsed, requirements: parsed.requirements.map((x, j) => (j === i ? r : x)) };
        const trialShape = shapeOf(await dryRun(trial));
        if (objection(shape, trialShape, r.id, openings)) continue;
        parsed = trial;
        shape = trialShape;
      }
    }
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
