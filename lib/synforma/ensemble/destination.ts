import type { DiscoveredState } from "../engine/explorer";
import { look, type Deed, type Hints, type Planned } from "../planner/plan-guard";
import type { Positions } from "../planner/positions";
import type { ParsedObjective, Requirement, Workflow } from "../types";
import { classifyControl } from "../interaction/vocabulary";
import { rulingOver, type MappingDecision, type Wanted } from "./decide";
import { destinationOf, lastStep } from "./end";
import { shown, type Lead } from "./objective";
import type { EnsembleItem, ItemAnswer, Ruling } from "./types";

/**
 * Where a plan ends: the question which form an objective is about. A reader's view of it changes nothing by itself. Where
 * the readers' plans end in different places the rules' plan stands, and a person says which one the others are held to.
 */

export const DESTINATION = "destination";
const NO_PLAN = "No plan: the rules place nothing";

/** The plan that all else in the mapping job is held to, and what it is made from. */
export interface Basis {
  plan: Workflow;
  /** With the object and entry hints that the plan was made with. */
  parsed: ParsedObjective;
  /** The positions that members or a person gave, where the rules by themselves place nothing. Empty otherwise. */
  hints: Hints;
  /** The requirements it is made from, where not from all: those that one model listed. */
  only?: ReadonlySet<string>;
}

/** A plan that somebody's view of the objective leads to. */
export interface Way {
  member: string;
  basis: Basis;
  /** The reading of the objective behind it, when it is that. */
  lead?: Lead;
}

/** Whether a plan ends with a control that the shared vocabulary calls destructive: one that deletes, closes, sends or pays. */
function endsInHarm(plan: Workflow): boolean {
  const step = lastStep(plan);
  const last = step?.commit ? step.actions.at(-1) : undefined;
  return last !== undefined && classifyControl({ name: last.targetName ?? last.label, role: last.targetRole, dialogName: last.targetDialog, href: last.targetHref }).class === "destructive";
}

/** Words for a person, for each plan. No two destinations have the same. */
function wordsFor(plans: Workflow[], states: DiscoveredState[]): Map<string, string> {
  const words = plans.map((plan) => {
    const step = lastStep(plan);
    const on = states.find((s) => s.screenNodeId === step?.screenId && s.route === step?.route)?.label ?? step?.title;
    return { answer: destinationOf(plan), route: step?.route, label: !step ? NO_PLAN : step.commit ? `${step.actions.at(-1)?.targetName ?? "The last button"} on ${on}` : `${on}, nothing is submitted` };
  });
  const labels = new Map<string, string>();
  for (const { answer, route, label } of words) {
    const alike = words.some((w) => w.answer !== answer && w.label === label);
    let unique = alike ? `${label} (${route})` : label;
    for (let n = 2; [...labels].some(([other, l]) => other !== answer && l === unique); n++) unique = `${label} (${route}) (${n})`;
    labels.set(answer, unique);
  }
  return labels;
}

/** More than any application needs: each plan reads the whole form again. */
const MAX_FORM_PLANS = 10;

/**
 * For when the rules place nothing: the plans that the wanted positions would make, one for each form they name. On each
 * form the rules for a ruling hold as far as they can without a plan to compare with: one requirement a field, the first
 * in the list stays, and no switch is turned on to reach a field. What is left out here is tried against the plan later.
 */
export async function plansOf(wanted: Wanted[], requirements: Requirement[], positions: Positions, planWith: (hints: Hints) => Promise<Workflow>): Promise<{ hints: Hints; plan: Workflow }[]> {
  const hintsOf = (list: Wanted[]): Hints => new Map(list.map((w) => [w.requirementId, w.position]));
  const routeOf = (w: Wanted) => positions.get(w.position)?.state.route;
  const found: { hints: Hints; plan: Workflow }[] = [];
  let open = wanted;
  for (let plans = 0; open.length && plans < MAX_FORM_PLANS; ) {
    let tried = open;
    let route: string | undefined;
    while (tried.length && plans < MAX_FORM_PLANS) {
      plans += 1;
      const hints = hintsOf(tried);
      const planned = look(await planWith(hints), requirements, positions, hints);
      const order = tried.map((w) => w.requirementId);
      const fitting = tried.filter((w) => planned.placed.get(w.requirementId)?.position === w.position && !isInTheWay(w.requirementId, order, planned));
      route ??= planned.plan.steps.at(-1)?.route;
      if (fitting.length === tried.length) {
        found.push({ hints, plan: planned.plan });
        break;
      }
      tried = fitting;
    }
    if (route === undefined) break;
    open = open.filter((w) => routeOf(w) !== route);
  }
  return found;
}

/** Does a requirement share a field with one that comes before it, or that nobody placed, or need a switch turned on? */
function isInTheWay(id: string, order: string[], { deeds }: Planned): boolean {
  const comesFirst = (x: Deed) => x.holder !== undefined && x.holder !== id && (!order.includes(x.holder) || order.indexOf(x.holder) < order.indexOf(id));
  return deeds.some((d) => d.holder === id && (d.means === "switch" || deeds.some((x) => x.place === d.place && comesFirst(x))));
}

/** What the table says of it, and the plan that the rest of the job is held to. */
export interface DestinationDecision extends MappingDecision {
  way: Way;
}

/**
 * `ways`: the rules' own first, then the others in member order. With the rules' alone there is no question.
 *
 * `joined` is for an objective in which the rules found no list: the plan they make from what the models listed, all lists
 * together. It is nobody's own. The rules' own way is the plan without these lists, which mostly is none, and each model's
 * the one that its own list leads to. The joined plan is in force only where every way that leads to a form leads to that
 * one, and it ends in no harm; else a person says which form is meant, and until then the rules' own plan stands.
 */
export function decideDestination(ways: [Way, ...Way[]], rulings: Ruling[], states: DiscoveredState[], joined?: Basis): DestinationDecision | undefined {
  const [own] = ways;
  if (joined) {
    const leading = ways.filter((w) => w.basis.plan.steps.length);
    const end = destinationOf(joined.plan);
    if (!leading.length) return undefined;
    if (end && !endsInHarm(joined.plan) && leading.every((w) => destinationOf(w.basis.plan) === end)) {
      const answers = [...new Map(ways.map((w) => [w.member, { member: w.member, answer: destinationOf(w.basis.plan), counted: w.basis.plan.steps.length > 0 }])).values()];
      const behind = answers.filter((a) => a.counted).length;
      return { item: { id: DESTINATION, kind: "destination", job: "mapFields", subject: DESTINATION, answers, outcome: behind > 1 ? "agreed" : "single", applied: end }, way: { member: "rules", basis: joined } };
    }
  }
  if (ways.length < 2) return undefined;
  const counts = (way: Way) => way === own || way.basis.plan.steps.length > 0;
  const answers: ItemAnswer[] = [];
  for (const way of ways) {
    const answer = destinationOf(way.basis.plan);
    if (!answers.some((a) => a.member === way.member && a.answer === answer)) answers.push({ member: way.member, answer, counted: counts(way) });
  }
  const counted = answers.filter((a) => a.counted);
  const offered = [...new Set(counted.map((a) => a.answer))];
  const item = { id: DESTINATION, kind: "destination", job: "mapFields", subject: DESTINATION, answers } satisfies Partial<EnsembleItem>;
  const inForce = destinationOf(own.basis.plan);
  if (offered.length === 1) return { item: { ...item, outcome: "agreed", applied: inForce }, way: own };
  const labels = wordsFor(ways.filter(counts).map((w) => w.basis.plan), states);
  const harmful = new Set(ways.filter((w) => counts(w) && endsInHarm(w.basis.plan)).map((w) => destinationOf(w.basis.plan)));
  const dispute = {
    itemId: DESTINATION,
    kind: "destination" as const,
    requirementId: "",
    options: offered.map((answer) => ({ answer, label: labels.get(answer) ?? answer, members: counted.filter((a) => a.answer === answer).map((a) => a.member), elsewhere: false, ...(harmful.has(answer) && answer !== inForce && { destructive: true as const }) })),
    inForce,
  };
  const ruling = rulingOver(rulings, dispute);
  if (!ruling) return { item: { ...item, outcome: "disputed" }, dispute, way: own };
  const way = ways.find((w) => counts(w) && destinationOf(w.basis.plan) === ruling.answer)!;
  return { item: { ...item, outcome: "ruled", applied: ruling.answer!, note: `ruled by ${shown(String(ruling.by))}` }, dispute, way };
}

const USED = "used: a person ruled where the plan ends";

/** The objective job's items once a person ruled for the form that a model's hints lead to: these hints are in force now. */
export const withLead = (items: EnsembleItem[], lead: Lead | undefined): EnsembleItem[] =>
  items.map((x) => {
    const said = lead && x.kind === "reading" && (x.subject === "objectHints" || x.subject === "entryHints") ? x.answers.find((a) => a.member === lead.member) : undefined;
    return said ? { ...x, answers: x.answers.map((a) => ({ ...a, counted: a.counted || a === said })), outcome: "ruled", applied: said.answer, note: USED } : x;
  });
