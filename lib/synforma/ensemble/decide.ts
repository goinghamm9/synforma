import type { Requirement } from "../types";
import type { Positions } from "./positions";
import type { Dispute, EnsembleItem, ItemAnswer, Ruling } from "./types";

/** The mapping job: from the answers about one requirement to what becomes of it. Pure. */

/** The requirement should be at `position`, because the members agree or because a person ruled. */
export interface Wanted {
  requirementId: string;
  position: string;
  by: "members" | "ruling";
}

export interface MappingDecision {
  item: EnsembleItem;
  /** Set when the plan of reference has the requirement somewhere else. */
  wanted?: Wanted;
  /** What is open when nobody has ruled, when only a person may allow what the members want, or when the plan cannot follow the ruling. */
  dispute?: Dispute;
  /** A person took the requirement on themselves. */
  personal?: boolean;
  /** A ruling that fits, but that the plan could not follow. */
  unmet?: boolean;
}

/** What the plan of reference says about the requirement, and where that plan ends. With no plan every position is elsewhere. */
export interface Standing {
  inForce?: string;
  endsOn?: string;
}

/** Does a ruling answer this question? The same positions must be on offer, and the choice must be one of them. */
function fits(ruling: Ruling, itemId: string, offered: string[]): boolean {
  if (ruling?.itemId !== itemId || !Array.isArray(ruling.among)) return false;
  const among = new Set(ruling.among);
  return among.size === offered.length && offered.every((p) => among.has(p)) && (ruling.answer === null || among.has(ruling.answer));
}

/** The newest ruling that fits; of two with the same time, the later in the list. */
function rulingFor(rulings: Ruling[], itemId: string, offered: string[]): Ruling | undefined {
  return rulings.filter((r) => fits(r, itemId, offered)).reduce<Ruling | undefined>((newest, r) => (newest && newest.at > r.at ? newest : r), undefined);
}

const NAMESAKE = "another field here has the same name, and the plan may not be able to tell them apart";

/** What is open about a requirement, with words for a person. `options` are positions and the members behind each. */
function disputeOver(r: Requirement, options: { answer: string; members: string[] }[], { inForce, endsOn }: Standing, positions: Positions): Dispute {
  return {
    itemId: `mapping:${r.id}`,
    requirementId: r.id,
    options: options.map(({ answer, members }) => ({ answer, label: positions.label(answer), members, elsewhere: positions.get(answer)?.state.route !== endsOn, ...(positions.hasNamesake(answer) && { note: NAMESAKE }) })),
    ...(inForce !== undefined && { inForce }),
  };
}

const offeredIn = (dispute: Dispute): string[] => dispute.options.map((o) => o.answer);

/**
 * A ruling is read before anything is planned, so it is the positions on offer that say whether it fits. One counted
 * position that is not the rules' is a question too, because the plan may turn out to need a person for it: this
 * position, or where the rules have the requirement. A person who answered that question is not asked again, nor overruled.
 */
export function decideMapping(r: Requirement, answers: ItemAnswer[], standing: Standing, rulings: Ruling[], positions: Positions): MappingDecision {
  const { inForce } = standing;
  const item = { id: `mapping:${r.id}`, kind: "mapping" as const, job: "mapFields" as const, subject: r.id, answers };
  const counted = answers.filter((a) => a.counted);
  const options = [...new Set(counted.map((a) => a.answer))].map((answer) => ({ answer, members: counted.filter((a) => a.answer === answer).map((a) => a.member) }));
  const at = (position: string, by: Wanted["by"]) => ({ applied: position, ...(position !== inForce && { wanted: { requirementId: r.id, position, by } }) });
  if (!options.length) return { item: { ...item, outcome: "silent" } };
  const agreed = options.length === 1 ? at(options[0].answer, "members") : undefined;
  const outcome = counted.length > 1 ? "agreed" : "single";
  if (agreed && !agreed.wanted) return { item: { ...item, outcome, applied: agreed.applied } };

  if (agreed && inForce !== undefined) options.push({ answer: inForce, members: ["rules"] });
  const dispute = disputeOver(r, options, standing, positions);
  const ruling = rulingFor(rulings, item.id, offeredIn(dispute));
  if (ruling?.answer === null) return { item: { ...item, outcome: "ruled", note: "left to the person" }, personal: true };
  if (ruling) {
    const { applied, wanted } = at(ruling.answer!, "ruling");
    return { item: { ...item, outcome: "ruled", applied }, wanted, dispute };
  }
  return agreed ? { item: { ...item, outcome, applied: agreed.applied }, wanted: agreed.wanted, dispute } : { item: { ...item, outcome: "disputed" }, dispute };
}

/** How the note of something only a person may allow begins. */
export const NEEDS_A_PERSON = "needs a person: ";

/** Why a ruling was given up, as `./apply.ts` says it of anything wanted. */
const unmet = (note: string) => `ruled, but ${note.replace(/^given up: /, "")}`;

/**
 * The decision when the plan could not follow it. What a person ruled is then still open, and so is what only a person
 * may allow; anything else the members want has no effect.
 */
export function givenUp(decision: MappingDecision, note: string): MappingDecision {
  const item = { ...decision.item, note };
  delete item.applied;
  const { dispute, wanted } = decision;
  if (wanted?.by === "ruling") return { item: { ...item, outcome: "disputed", note: unmet(note) }, dispute, unmet: true };
  return note.startsWith(NEEDS_A_PERSON) ? { item: { ...item, outcome: "disputed" }, dispute } : { item };
}

export interface SortedRulings {
  applied: string[];
  ignored: string[];
  unmet: string[];
}

/**
 * Item ids of the rulings in force, of those that the plan could not follow, and of those that do not answer an open
 * question. An item with a ruling in force is never named as ignored because of another one.
 */
export function sortRulings(rulings: Ruling[], decisions: MappingDecision[]): SortedRulings {
  const byItem = new Map(decisions.map((d) => [d.item.id, d]));
  const ignored = rulings.filter((r) => {
    const decision = byItem.get(r?.itemId);
    if (decision?.item.outcome === "ruled") return false;
    return !(decision?.item.outcome === "disputed" && decision.dispute && fits(r, decision.item.id, offeredIn(decision.dispute)));
  });
  return {
    applied: decisions.filter((d) => d.item.outcome === "ruled").map((d) => d.item.id),
    ignored: [...new Set(ignored.map((r) => String(r?.itemId)))],
    unmet: decisions.filter((d) => d.unmet).map((d) => d.item.id),
  };
}
