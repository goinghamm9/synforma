import { CONFIDENT_MAPPING, type PlanDecisions } from "../decisions/planning";
import { JUDGMENT_PROBABILITY } from "../decisions/types";
import type { DiscoveredState } from "../engine/explorer";
import { createGraph } from "../graph/work-graph";
import { normalizeText, similarity } from "../interaction/text";
import { needsJudgment, requirementFieldScore, type HeuristicPlanner } from "../planner/heuristic";
import type { InferWorkflowInput } from "../planner/types";
import type { ExecutionMode, ParsedObjective, Requirement, Workflow, WorkflowStep } from "../types";
import { currentRuns, hintsInForce, itemsOf, loweredModes, type EventLog } from "./log";
import type { MappingAnswer } from "./members";
import { judgmentOutcome } from "./objective";
import type { Positions } from "./positions";
import type { ItemAnswer, Ruling } from "./types";

/** A field name is the hint's from here on, when no other position comes within NAME_MARGIN of it. */
const SAME_NAME = 0.6;
const NAME_MARGIN = 0.1;
/** A model mapping below this confidence is listed and not counted. The remote planner's bar. */
const MIN_CONFIDENCE = 0.5;
/** Differences of similarities are compared with this much slack, so that 0.9 - 0.8 is 0.1. */
const EPSILON = 1e-9;

const AUTOMATION: Record<ExecutionMode, number> = { guide: 0, assist: 1, act: 2 };

const NOTE = {
  unplaced: "the plan could not place it there",
  judgmentMoved: "given up: it would move a judgment requirement",
  otherMoved: "given up: it would move another requirement",
  commitChanged: "given up: it would change the commit step",
  declined: "none of these: a person does this",
} as const;

/** What the members other than the rules answered to the mapping job, in member order. */
export interface MappingReadings {
  models: { member: string; answer: MappingAnswer }[];
  decision: PlanDecisions | null;
}

export function planOf(rules: HeuristicPlanner, input: InferWorkflowInput, parsed: ParsedObjective): Promise<Workflow> {
  // On a graph of its own: only the final plan may write to the program's graph.
  return rules.inferWorkflow({ ...input, parsed, graph: createGraph("planner-dry-run") });
}

/** Requirement id → the position of the field a plan fills for it. */
function placementsOf(steps: WorkflowStep[], requirements: Requirement[], positions: Positions): Map<string, string> {
  const placed = new Map<string, string>();
  for (const step of steps) {
    for (const r of requirements) {
      const fill = step.requirementIds.includes(r.id) ? step.actions.find((a) => a.value === `{{req:${r.id}}}`) : undefined;
      if (fill?.target && step.route) placed.set(r.id, positions.of(step.route, fill.target));
    }
  }
  return placed;
}

/** Which control of which screen the plan ends with. */
function commitOf(steps: WorkflowStep[]): string | undefined {
  const step = steps.find((s) => s.commit);
  return step && JSON.stringify([step.screenId, step.route, step.actions.at(-1)?.target]);
}

// ─────────────── what each member says about one requirement ───────────────

function rulesAnswer(r: Requirement, judgment: boolean, position: string | undefined, positions: Positions): ItemAnswer[] {
  if (position === undefined) return [];
  const confidence = Math.max(0, ...positions.at(position).map(({ field }) => requirementFieldScore(r, field)));
  return [{ member: "rules", answer: position, confidence, counted: judgment || confidence >= CONFIDENT_MAPPING }];
}

function namesAnswer(r: Requirement, positions: Positions): ItemAnswer[] {
  const hint = r.expectation?.fieldHint ?? r.text;
  const ranked = [...positions.all()].map(([position, places]) => ({ position, score: Math.max(...places.map(({ field }) => similarity(hint, field.name))) }));
  ranked.sort((a, b) => b.score - a.score);
  const [best, next] = ranked;
  if (!best?.score) return [];
  const alone = !next || best.score - next.score > NAME_MARGIN + EPSILON;
  return [{ member: "rules:names", answer: best.position, confidence: best.score, counted: alone && best.score >= SAME_NAME }];
}

function optionsAnswer(r: Requirement, positions: Positions): ItemAnswer[] {
  const accepted = new Set((r.expectation?.acceptedValues ?? []).map(normalizeText).filter(Boolean));
  if (!accepted.size) return [];
  const offering = [...positions.all()].filter(([, places]) => places.some(({ field }) => field.options?.some((o) => accepted.has(normalizeText(o)))));
  return offering.map(([position]) => ({ member: "rules:options", answer: position, counted: offering.length === 1 }));
}

/** Requirement id → the model's answer: its first mapping that names a state and a field of that state. */
function modelAnswers(member: string, { mappings }: MappingAnswer, states: ReadonlyMap<string, DiscoveredState>, positions: Positions): Map<string, ItemAnswer> {
  const answers = new Map<string, ItemAnswer>();
  for (const m of mappings) {
    const state = answers.has(m.requirementId) ? undefined : states.get(m.stateId);
    if (!state?.page.fields.some((f) => f.key === m.fieldKey)) continue;
    answers.set(m.requirementId, { member, answer: positions.of(state.route, m.fieldKey), confidence: m.confidence, counted: m.confidence >= MIN_CONFIDENCE });
  }
  return answers;
}

const isProbability = (p: unknown): p is number => typeof p === "number" && p >= 0 && p <= 1;

function decisionAnswer(r: Requirement, decision: PlanDecisions | null, states: ReadonlyMap<string, DiscoveredState>, positions: Positions): ItemAnswer[] {
  const choice = decision?.mappings.find((m) => m.requirementId === r.id);
  const state = choice?.stateId ? states.get(choice.stateId) : undefined;
  if (!choice?.fieldKey || !state) return [];
  const known = isProbability(choice.probability);
  return [{ member: "decision", answer: positions.of(state.route, choice.fieldKey), ...(known ? { confidence: choice.probability } : {}), counted: choice.accepted && known }];
}

// ─────────────── rulings ───────────────

/** The newest ruling made about exactly these positions; the later in the list of two of one time. */
function fittingRuling(rulings: Ruling[], itemId: string, offered: ReadonlySet<string>): Ruling | undefined {
  return rulings.filter((r) => fits(r, itemId, offered)).reduce<Ruling | undefined>((a, b) => (a && a.at > b.at ? a : b), undefined);
}

function fits({ itemId, answer, among }: Ruling, id: string, offered: ReadonlySet<string>): boolean {
  const then = new Set(among);
  return itemId === id && then.size === offered.size && [...offered].every((p) => then.has(p)) && (answer === null || offered.has(answer));
}

// ─────────────── the job ───────────────

export interface MappingContext {
  rules: HeuristicPlanner;
  input: InferWorkflowInput;
  /** The rules' own plan of the input. */
  rulesPlan: Workflow;
  positions: Positions;
  readings: MappingReadings;
  rulings: Ruling[];
  log: EventLog;
  run: number;
  emit: ReturnType<EventLog["start"]>["emit"];
}

/** Fills the table, settles what can be settled, and lets the rules plan with it. */
export async function planFromTable(ctx: MappingContext): Promise<Workflow> {
  const { rules, input, rulesPlan, positions, log, run } = ctx;
  const requirements = input.parsed.requirements.filter((r) => r.kind === "field");
  const rulesHave = placementsOf(rulesPlan.steps, requirements, positions);

  const flagged = joinJudgmentFlags(ctx, requirements);
  const judgment = new Set(input.parsed.requirements.filter((r) => r.judgment || flagged.has(r.id)).map((r) => r.id));
  for (const id of fillTable(ctx, requirements, judgment, rulesHave)) judgment.add(id);

  const withHints = (): ParsedObjective => {
    const hints = hintsInForce(log.events, run);
    return {
      ...input.parsed,
      requirements: input.parsed.requirements.map((r) => {
        const position = r.kind === "field" ? hints.get(`mapping:${r.id}`) : undefined;
        const name = position === undefined ? undefined : positions.at(position)[0]?.field.name;
        const flag = r.judgment || judgment.has(r.id);
        return { ...r, judgment: flag, ...(name === undefined ? {} : { expectation: { ...(r.expectation ?? { fieldHint: r.text }), fieldHint: name } }) };
      }),
    };
  };
  await settleHints(ctx, requirements, judgment, rulesHave, () => planOf(rules, input, withHints()));

  const plan = await rules.inferWorkflow({ ...input, parsed: withHints() });
  holdCeiling(plan.steps, rulesPlan.steps);
  proposeModes(ctx, plan.steps);
  const lowered = loweredModes(log.events, run);
  for (const step of plan.steps) {
    const change = lowered.get(`mode:${step.id}`);
    if (change) [step.mode, step.modeRationale] = [change.mode, change.rationale];
  }
  return plan;
}

/** The decision model's judgment flags join the items of the objective job; an item is opened here when that job left none. */
function joinJudgmentFlags({ readings: { decision }, log, emit }: MappingContext, requirements: Requirement[]): Set<string> {
  const flagged = new Set<string>();
  const known = new Map(itemsOf(log.events.filter((e) => e.job === "parseObjective"), currentRuns(log.events)).map((i) => [i.id, i]));
  for (const { requirementId, probability } of decision?.judgment ?? []) {
    const r = requirements.find((x) => x.id === requirementId);
    if (!r || flagged.has(r.id) || !isProbability(probability) || probability < JUDGMENT_PROBABILITY) continue;
    flagged.add(r.id);
    const itemId = `judgment:${r.id}`;
    let members = known.get(itemId)?.answers.length ?? 0;
    if (!known.has(itemId)) {
      emit({ type: "item opened", itemId, kind: "judgment", subject: r.id });
      if (needsJudgment(`${r.text} ${r.expectation?.fieldHint ?? ""}`)) {
        emit({ type: "answer given", itemId, answer: { member: "rules", answer: "judgment", counted: true } });
        members = 1;
      }
    }
    emit({ type: "answer given", itemId, answer: { member: "decision", answer: "judgment", confidence: probability, counted: true } });
    emit({ type: "item decided", itemId, ...judgmentOutcome(members + 1) });
  }
  return flagged;
}

/** One item per field requirement: who says what, and what follows. Returns the requirements a ruling left to a person. */
function fillTable({ input, positions, readings, rulings, emit }: MappingContext, requirements: Requirement[], judgment: ReadonlySet<string>, rulesHave: ReadonlyMap<string, string>): Set<string> {
  const states = new Map(input.states.map((s) => [s.id, s]));
  const models = readings.models.map(({ member, answer }) => modelAnswers(member, answer, states, positions));
  const leftToPerson = new Set<string>();
  const used = new Set<Ruling>();
  const fitting = new Set<Ruling>();

  for (const r of requirements) {
    const itemId = `mapping:${r.id}`;
    const now = rulesHave.get(r.id);
    const answers = [
      ...rulesAnswer(r, judgment.has(r.id), now, positions),
      ...namesAnswer(r, positions),
      ...optionsAnswer(r, positions),
      ...models.flatMap((m) => m.get(r.id) ?? []),
      ...decisionAnswer(r, readings.decision, states, positions),
    ];
    const counted = answers.filter((a) => a.counted);
    const offered = new Set(counted.map((a) => a.answer));
    emit({ type: "item opened", itemId, kind: "mapping", subject: r.id });
    for (const answer of answers) emit({ type: "answer given", itemId, answer });

    /** The position is in force where the rules have it already; anywhere else it takes a hint. */
    const putAt = (position: string) => {
      if (position !== now) emit({ type: "hint applied", itemId, position });
    };
    if (offered.size === 0) emit({ type: "item decided", itemId, outcome: "silent" });
    else if (offered.size === 1) {
      const [position] = offered;
      emit({ type: "item decided", itemId, outcome: counted.length > 1 ? "agreed" : "single", applied: position });
      putAt(position);
    } else {
      const ruling = fittingRuling(rulings, itemId, offered);
      for (const x of rulings) if (fits(x, itemId, offered)) fitting.add(x);
      if (!ruling) {
        emit({ type: "item decided", itemId, outcome: "disputed" });
        emit({ type: "dispute reported", itemId, labels: [...offered].map((p) => [p, positions.label(p)]), inForce: now });
        continue;
      }
      used.add(ruling);
      emit({ type: "ruling applied", itemId });
      if (ruling.answer === null) {
        leftToPerson.add(r.id);
        emit({ type: "item decided", itemId, outcome: "ruled", note: NOTE.declined });
      } else {
        emit({ type: "item decided", itemId, outcome: "ruled", applied: ruling.answer });
        putAt(ruling.answer);
      }
    }
  }
  // An older ruling that fits as well has been replaced, not ignored.
  for (const x of rulings) if (!used.has(x) && !fitting.has(x)) emit({ type: "ruling ignored", itemId: x.itemId });
  return leftToPerson;
}

/**
 * Plans with the hints until every hint in force is where it says. A hint may change its own requirement and nothing else:
 * when the hints together make another form win, all of them are given up.
 */
async function settleHints({ rulesPlan, positions, log, run, emit }: MappingContext, requirements: Requirement[], judgment: ReadonlySet<string>, rulesHave: ReadonlyMap<string, string>, plan: () => Promise<Workflow>): Promise<void> {
  const disputed = new Set(itemsOf(log.events, [run]).filter((i) => i.outcome === "disputed").map((i) => i.subject));
  const rulesCommit = commitOf(rulesPlan.steps);
  for (let hints = hintsInForce(log.events, run); hints.size; hints = hintsInForce(log.events, run)) {
    const { steps } = await plan();
    const placed = placementsOf(steps, requirements, positions);
    // Where the rules place nothing at all, a hint may be what makes a plan possible, and others come along; a disputed one does not.
    const moved = requirements.filter((r) => !hints.has(`mapping:${r.id}`) && (rulesHave.has(r.id) || disputed.has(r.id)) && placed.get(r.id) !== rulesHave.get(r.id));
    const reason = moved.some((r) => judgment.has(r.id))
      ? NOTE.judgmentMoved
      : moved.length
        ? NOTE.otherMoved
        : rulesCommit !== undefined && commitOf(steps) !== rulesCommit
          ? NOTE.commitChanged
          : undefined;
    const dropped = [...hints].filter(([itemId, position]) => reason !== undefined || placed.get(itemId.slice("mapping:".length)) !== position);
    if (!dropped.length) return;
    for (const [itemId] of dropped) emit({ type: "hint dropped", itemId, note: reason ?? NOTE.unplaced });
  }
}

// ─────────────── step modes ───────────────

/** As the remote planner: no step automates more than the rules' own plan gives the step of the same screen and index. */
function holdCeiling(steps: WorkflowStep[], rulesSteps: WorkflowStep[]): void {
  for (const step of steps) {
    const rule = step.commit ? undefined : rulesSteps.find((x) => x.screenId === step.screenId && x.index === step.index && !x.commit);
    if (!rule) continue;
    if (AUTOMATION[rule.mode] < AUTOMATION[step.mode]) [step.mode, step.modeRationale] = [rule.mode, rule.modeRationale];
    step.judgment ||= rule.judgment;
  }
}

/** One item per step a model proposed a mode for. The most careful answer holds, the ceiling included. */
function proposeModes({ input, readings, emit }: MappingContext, steps: WorkflowStep[]): void {
  const states = new Map(input.states.map((s) => [s.id, s]));
  const proposals = new Map<WorkflowStep, { member: string; mode: ExecutionMode; rationale: string }[]>();
  for (const { member, answer } of readings.models) {
    for (const { stateId, mode, rationale } of answer.stepModes) {
      const screen = states.get(stateId)?.screenNodeId;
      const step = screen === undefined ? undefined : steps.find((s) => s.screenId === screen && !s.commit);
      if (!step) continue;
      const known = proposals.get(step) ?? [];
      // The same words twice from one member are one proposal.
      if (!known.some((p) => p.member === member && p.mode === mode)) proposals.set(step, [...known, { member, mode, rationale }]);
    }
  }
  for (const step of steps) {
    const made = proposals.get(step);
    if (!made) continue;
    const itemId = `mode:${step.id}`;
    const careful = made.reduce((a, b) => (AUTOMATION[b.mode] < AUTOMATION[a.mode] ? b : a));
    const lowered = AUTOMATION[careful.mode] < AUTOMATION[step.mode];
    emit({ type: "item opened", itemId, kind: "mode", subject: step.id });
    emit({ type: "answer given", itemId, answer: { member: "rules", answer: step.mode, counted: true } });
    for (const { member, mode } of made) emit({ type: "answer given", itemId, answer: { member, answer: mode, counted: true } });
    emit({ type: "item decided", itemId, outcome: made.every((p) => p.mode === step.mode) ? "agreed" : "cautious", applied: lowered ? careful.mode : step.mode });
    if (lowered) emit({ type: "mode lowered", itemId, mode: careful.mode, rationale: `${careful.rationale} (language model)` });
  }
}
