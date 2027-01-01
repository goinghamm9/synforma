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
  /** What is open while nobody has ruled, or while the plan cannot follow the ruling. */
  dispute?: Dispute;
  /** A person took the requirement on themselves. */
  personal?: boolean;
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

const offeredIn = (answers: ItemAnswer[]): string[] => [...new Set(answers.filter((a) => a.counted).map((a) => a.answer))];

export function decideMapping(r: Requirement, answers: ItemAnswer[], { inForce, endsOn }: Standing, rulings: Ruling[], positions: Positions): MappingDecision {
  const id = `mapping:${r.id}`;
  const item = { id, kind: "mapping" as const, job: "mapFields" as const, subject: r.id, answers };
  const counted = answers.filter((a) => a.counted);
  const offered = offeredIn(answers);
  const at = (position: string, by: Wanted["by"]) => ({ applied: position, ...(position !== inForce && { wanted: { requirementId: r.id, position, by } }) });
  if (!offered.length) return { item: { ...item, outcome: "silent" } };
  if (offered.length === 1) {
    const { applied, wanted } = at(offered[0], "members");
    return { item: { ...item, outcome: counted.length > 1 ? "agreed" : "single", applied }, wanted };
  }

  const options = offered.map((answer) => ({
    answer,
    label: positions.label(answer),
    members: counted.filter((a) => a.answer === answer).map((a) => a.member),
    elsewhere: positions.get(answer)?.state.route !== endsOn,
  }));
  const dispute: Dispute = { itemId: id, requirementId: r.id, options, ...(inForce !== undefined && { inForce }) };
  const ruling = rulingFor(rulings, id, offered);
  if (!ruling) return { item: { ...item, outcome: "disputed" }, dispute };
  if (ruling.answer === null) return { item: { ...item, outcome: "ruled", note: "left to the person" }, personal: true };
  const { applied, wanted } = at(ruling.answer, "ruling");
  return { item: { ...item, outcome: "ruled", applied }, wanted, dispute };
}

/** Why something wanted was given up, as `./apply.ts` says it, in the words of a ruling. */
const unmet = (note: string) => `ruled, but ${note.replace(/^given up: /, "")}`;

/** The decision when the plan could not follow it. What a person ruled is then still open; what the members agree on has no effect. */
export function givenUp(decision: MappingDecision, note: string): MappingDecision {
  const item = { ...decision.item, note };
  delete item.applied;
  if (decision.wanted?.by === "ruling") Object.assign(item, { outcome: "disputed", note: unmet(note) });
  return { ...decision, item };
}

export interface SortedRulings {
  applied: string[];
  ignored: string[];
  unmet: string[];
}

/**
 * Item ids of the rulings in force, of those that the plan could not follow, and of those that do not answer an open
 * question. An item with a ruling in force is not named as ignored because of an older one.
 */
export function sortRulings(rulings: Ruling[], decisions: MappingDecision[]): SortedRulings {
  const items = new Map(decisions.map((d) => [d.item.id, d.item]));
  const inForce = decisions.filter((d) => d.item.outcome === "ruled").map((d) => d.item.id);
  const ignored = rulings.filter((r, i) => {
    const item = items.get(r?.itemId);
    const offered = item ? offeredIn(item.answers) : [];
    // With fewer than two positions there is no question left to rule on.
    if (item && offered.length > 1 && fits(r, item.id, offered)) return false;
    const current = item && inForce.includes(item.id) ? rulingFor(rulings, item.id, offered) : undefined;
    return !current || r.at > current.at || (r.at === current.at && i > rulings.indexOf(current));
  });
  return {
    applied: inForce,
    ignored: [...new Set(ignored.map((r) => String(r?.itemId)))],
    unmet: decisions.filter((d) => d.wanted?.by === "ruling" && d.item.outcome === "disputed").map((d) => d.item.id),
  };
}
