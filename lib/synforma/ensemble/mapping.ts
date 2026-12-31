import { positionLabel } from "./positions";
import { outcomeOf } from "./items";
import { answersFor, placementsOf, type Sources } from "./readers";
import { AUTOMATION, EFFECT, firstRow, GIVE_UP, LEFT_TO_PERSON, NOT_PLACED } from "./tables";
import type { Dispute, EnsembleItem, ItemAnswer, Ruling } from "./types";
import type { DiscoveredState } from "../engine/explorer";
import type { ExecutionMode, ParsedObjective, Requirement, Workflow } from "../types";

/** The mapping job after its members have answered: the table of positions, what goes in force, and the step modes. */

const itemIdOf = (r: Requirement) => `mapping:${r.id}`;

/** A ruling fits when the person chose among exactly the positions on offer now, and chose one of them or none. */
function fits(ruling: Ruling, itemId: string, offered: Set<string>): boolean {
  const among = new Set(ruling.among);
  return ruling.itemId === itemId && among.size === offered.size && [...offered].every((p) => among.has(p)) && (ruling.answer === null || offered.has(ruling.answer));
}

/** The newest one; of two with the same time, the later in the list. */
const newest = (rulings: Ruling[]): Ruling | undefined => rulings.reduce<Ruling | undefined>((best, r) => (!best || r.at >= best.at ? r : best), undefined);

export interface Table {
  items: EnsembleItem[];
  disputes: Dispute[];
  /** Positions to apply as field hints: requirement id → position. */
  hints: Map<string, string>;
  /** Requirements a person took over by ruling. */
  toPerson: Set<string>;
  rulingsIgnored: string[];
}

/** One item per field requirement. `parsed` carries every judgment flag, the decision model's included. */
export function tabulate(parsed: ParsedObjective, sources: Sources, rulings: Ruling[]): Table {
  const table: Table = { items: [], disputes: [], hints: new Map(), toPerson: new Set(), rulingsIgnored: [] };
  const fitting = new Set<Ruling>();
  const rulesAt = placementsOf(sources.rules, sources.positions);
  for (const r of parsed.requirements.filter((x) => x.kind === "field")) {
    const id = itemIdOf(r);
    const answers = answersFor(r, sources);
    const members = new Map<string, string[]>();
    for (const a of answers) if (a.counted) members.set(a.answer, [...(members.get(a.answer) ?? []), a.member]);
    const offered = new Set(members.keys());
    const candidates = offered.size > 1 ? rulings.filter((x) => fits(x, id, offered)) : [];
    for (const x of candidates) fitting.add(x);
    const ruling = newest(candidates);
    const outcome = outcomeOf("mapping", answers, { ruling: ruling !== undefined });
    const rulesPosition = rulesAt.get(r.id)?.position;
    const position = outcome === "ruled" ? ruling!.answer : [...offered][0];
    const effect = firstRow(EFFECT, { outcome, position, rulesPosition })!;
    const item: EnsembleItem = { id, kind: "mapping", job: "mapFields", subject: r.id, answers, outcome };
    if ((effect === "keep" || effect === "hint") && position) item.applied = position;
    if (effect === "hint" && position) table.hints.set(r.id, position);
    if (effect === "person") {
      table.toPerson.add(r.id);
      item.note = LEFT_TO_PERSON;
    }
    if (outcome === "disputed") {
      table.disputes.push({
        itemId: id,
        requirementId: r.id,
        options: [...members].map(([answer, by]) => ({ answer, label: positionLabel(answer, sources.states), members: by })),
        ...(rulesPosition ? { inForce: rulesPosition } : {}),
      });
    }
    table.items.push(item);
  }
  table.rulingsIgnored = [...new Set(rulings.filter((x) => !fitting.has(x)).map((x) => x.itemId))];
  return table;
}

/** The hints as applyMappings sets them. That function itself is not used: it refuses where the rules are confident, and here the table has already settled that. */
export function withHints(parsed: ParsedObjective, hints: Map<string, string>, { positions }: Sources): ParsedObjective {
  return {
    ...parsed,
    requirements: parsed.requirements.map((r) => {
      const field = positions.get(hints.get(r.id) ?? "")?.field;
      return field && r.kind === "field" ? { ...r, expectation: { ...(r.expectation ?? { fieldHint: r.text }), fieldHint: field.name } } : r;
    }),
  };
}

/**
 * Plans with the hints until every one left is where it should be, and returns the objective to plan with. A hint the
 * plan does not follow is dropped; when a requirement without a hint would move, all are. Each round has fewer hints.
 */
export async function settleHints(parsed: ParsedObjective, table: Table, sources: Sources, plan: (parsed: ParsedObjective) => Promise<Workflow>): Promise<ParsedObjective> {
  const { hints } = table;
  const rulesAt = placementsOf(sources.rules, sources.positions);
  const drop = (ids: string[], note: string) => {
    for (const id of ids) {
      hints.delete(id);
      const item = table.items.find((i) => i.subject === id)!;
      delete item.applied;
      item.note = note;
    }
  };
  while (hints.size) {
    const hinted = withHints(parsed, hints, sources);
    const at = placementsOf(await plan(hinted), sources.positions);
    const moved = parsed.requirements.filter((r) => r.kind === "field" && !hints.has(r.id) && at.get(r.id)?.position !== rulesAt.get(r.id)?.position);
    const note = firstRow(GIVE_UP, { judgment: moved.filter((r) => r.judgment && rulesAt.has(r.id)).length, other: moved.length });
    if (note) {
      drop([...hints.keys()], note);
      break;
    }
    const unplaced = [...hints].filter(([id, position]) => at.get(id)?.position !== position).map(([id]) => id);
    if (!unplaced.length) return hinted;
    drop(unplaced, NOT_PLACED);
  }
  return parsed;
}

/**
 * Lowers the steps of the final plan, in place: first to the rules' own plan, then to the least any model proposed. The
 * commit step is left alone. Returns one item per step a model spoke about.
 */
export function settleModes(wf: Workflow, sources: Sources): EnsembleItem[] {
  for (const step of wf.steps) {
    const ceiling = sources.rules.steps.find((x) => x.screenId === step.screenId && x.index === step.index && !x.commit);
    if (!ceiling || step.commit) continue;
    if (AUTOMATION[ceiling.mode] < AUTOMATION[step.mode]) {
      step.mode = ceiling.mode;
      step.modeRationale = ceiling.modeRationale;
    }
    step.judgment ||= ceiling.judgment;
  }
  const proposals = sources.models.flatMap(({ member, mapping }) => mapping.stepModes.map((m) => ({ member, mode: m.mode, rationale: m.rationale, step: stepFor(m.stateId, wf, sources.states) })));
  return wf.steps.flatMap((step) => {
    const about = proposals.filter((p) => p.step === step);
    if (!about.length) return [];
    const answers: ItemAnswer[] = [{ member: "rules", answer: step.mode, counted: true }, ...about.map((p) => ({ member: p.member, answer: p.mode, counted: true }))];
    const least = about.reduce<ExecutionMode>((mode, p) => (AUTOMATION[p.mode] < AUTOMATION[mode] ? p.mode : mode), step.mode);
    if (least !== step.mode) {
      step.mode = least;
      step.modeRationale = `${about.find((p) => p.mode === least)!.rationale} (language model)`;
    }
    return [{ id: `mode:${step.id}`, kind: "mode" as const, job: "mapFields" as const, subject: step.id, answers, outcome: outcomeOf("mode", answers), applied: least }];
  });
}

/** The first step on the state's screen that does not commit. */
function stepFor(stateId: string, wf: Workflow, states: DiscoveredState[]) {
  const screenId = states.find((s) => s.id === stateId)?.screenNodeId;
  return screenId ? wf.steps.find((x) => x.screenId === screenId && !x.commit) : undefined;
}
