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
  /** What a person is asked when only a person may allow what the members want, and what one answered to it. */
  question?: { dispute: Dispute; ruling?: Ruling };
  /** A person took the requirement on themselves. */
  personal?: boolean;
  /** A ruling that fits, but that the plan could not follow. */
  unmet?: boolean;
}

/** How trying a wanted position ended (./apply.ts). Without a note it is in the plan, or a person settled the question. */
export interface Fate {
  note?: string;
  /** The wanted position needed a person, and this is what the person said. */
  ruling?: Ruling;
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

/** What is open about a requirement, with words for a person. `options` are positions and the members behind each. */
function disputeOver(r: Requirement, options: { answer: string; members: string[] }[], { inForce, endsOn }: Standing, positions: Positions): Dispute {
  return {
    itemId: `mapping:${r.id}`,
    requirementId: r.id,
    options: options.map(({ answer, members }) => ({ answer, label: positions.label(answer), members, elsewhere: positions.get(answer)?.state.route !== endsOn })),
    ...(inForce !== undefined && { inForce }),
  };
}

const offeredIn = (dispute: Dispute): string[] => dispute.options.map((o) => o.answer);

export function decideMapping(r: Requirement, answers: ItemAnswer[], standing: Standing, rulings: Ruling[], positions: Positions): MappingDecision {
  const id = `mapping:${r.id}`;
  const { inForce } = standing;
  const item = { id, kind: "mapping" as const, job: "mapFields" as const, subject: r.id, answers };
  const counted = answers.filter((a) => a.counted);
  const options = [...new Set(counted.map((a) => a.answer))].map((answer) => ({ answer, members: counted.filter((a) => a.answer === answer).map((a) => a.member) }));
  const at = (position: string, by: Wanted["by"]) => ({ applied: position, ...(position !== inForce && { wanted: { requirementId: r.id, position, by } }) });
  if (!options.length) return { item: { ...item, outcome: "silent" } };
  if (options.length === 1) {
    const { applied, wanted } = at(options[0].answer, "members");
    const decision: MappingDecision = { item: { ...item, outcome: counted.length > 1 ? "agreed" : "single", applied }, wanted };
    if (!wanted) return decision;
    const dispute = disputeOver(r, [...options, ...(inForce !== undefined ? [{ answer: inForce, members: ["rules"] }] : [])], standing, positions);
    return { ...decision, question: { dispute, ruling: rulingFor(rulings, id, offeredIn(dispute)) } };
  }

  const dispute = disputeOver(r, options, standing, positions);
  const ruling = rulingFor(rulings, id, offeredIn(dispute));
  return ruling ? ruled({ item: { ...item, outcome: "ruled" }, dispute }, ruling, at) : { item: { ...item, outcome: "disputed" }, dispute };
}

/** The decision as the person made it. */
function ruled(decision: MappingDecision, { answer }: Ruling, at: (position: string, by: "ruling") => { applied: string; wanted?: Wanted }): MappingDecision {
  if (answer === null) return { item: { ...decision.item, note: "left to the person" }, personal: true };
  const { applied, wanted } = at(answer, "ruling");
  return { item: { ...decision.item, applied }, wanted, dispute: decision.dispute };
}

/** How the note of something only a person may allow begins. */
export const NEEDS_A_PERSON = "needs a person: ";

/** Why a ruling was given up, as `./apply.ts` says it of anything wanted. */
const unmet = (note: string) => `ruled, but ${note.replace(/^given up: /, "")}`;

/** The decision once the plan was made. What the plan could not follow has no effect, and a person's question is open again. */
export function concluded(decision: MappingDecision, fate: Fate | undefined): MappingDecision {
  if (!fate) return decision;
  const { note, ruling } = fate;
  if (note === undefined && !ruling) return decision;
  const rest = { ...decision.item };
  delete rest.applied;
  const dispute = decision.question?.dispute ?? decision.dispute;
  if (ruling && note === undefined) {
    const made = ruling.answer === null ? { note: "left to the person" } : { applied: ruling.answer };
    return { item: { ...rest, outcome: "ruled", ...made } };
  }
  if (ruling || decision.wanted?.by === "ruling") return { item: { ...rest, outcome: "disputed", note: unmet(note!) }, dispute, unmet: true };
  if (note?.startsWith(NEEDS_A_PERSON)) return { item: { ...rest, outcome: "disputed", note }, dispute };
  return { item: { ...rest, note } };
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
    return !(decision?.dispute && fits(r, decision.item.id, offeredIn(decision.dispute)));
  });
  return {
    applied: decisions.filter((d) => d.item.outcome === "ruled").map((d) => d.item.id),
    ignored: [...new Set(ignored.map((r) => String(r?.itemId)))],
    unmet: decisions.filter((d) => d.unmet).map((d) => d.item.id),
  };
}
