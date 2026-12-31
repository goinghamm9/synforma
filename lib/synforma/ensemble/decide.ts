import type { Requirement } from "../types";
import type { Positions } from "./positions";
import type { Dispute, EnsembleItem, ItemAnswer, Ruling } from "./types";

/** The mapping job: from the answers about one requirement to what becomes of it. Pure. */

export interface MappingDecision {
  item: EnsembleItem;
  /** Move the requirement to `position`, because the members agree or because a person ruled. */
  hint?: { position: string; by: "members" | "ruling" };
  dispute?: Dispute;
  /** A person took the requirement on themselves. */
  personal?: boolean;
}

/** Does a ruling still answer this question? The same positions must be on offer, and the choice must be one of them. */
function fits(ruling: Ruling, itemId: string, offered: string[]): boolean {
  if (ruling?.itemId !== itemId || !Array.isArray(ruling.among)) return false;
  const among = new Set(ruling.among);
  return among.size === offered.length && offered.every((p) => among.has(p)) && (ruling.answer === null || among.has(ruling.answer));
}

/** The newest ruling that fits; of two with the same time, the later in the list. */
function rulingFor(rulings: Ruling[], itemId: string, offered: string[]): Ruling | undefined {
  return rulings.filter((r) => fits(r, itemId, offered)).reduce<Ruling | undefined>((newest, r) => (newest && newest.at > r.at ? newest : r), undefined);
}

/** `inForce` is where the rules' own plan has the requirement. */
export function decideMapping(r: Requirement, answers: ItemAnswer[], inForce: string | undefined, rulings: Ruling[], positions: Positions): MappingDecision {
  const id = `mapping:${r.id}`;
  const item = { id, kind: "mapping" as const, job: "mapFields" as const, subject: r.id, answers };
  const counted = answers.filter((a) => a.counted);
  const offered = [...new Set(counted.map((a) => a.answer))];
  if (!offered.length) return { item: { ...item, outcome: "silent" } };

  if (offered.length === 1) {
    const [position] = offered;
    const outcome = counted.length > 1 ? "agreed" : "single";
    return { item: { ...item, outcome, applied: position }, ...(position !== inForce && { hint: { position, by: "members" } }) };
  }

  const ruling = rulingFor(rulings, id, offered);
  if (ruling?.answer === null) return { item: { ...item, outcome: "ruled", note: "left to the person" }, personal: true };
  if (ruling) {
    const position = ruling.answer;
    return { item: { ...item, outcome: "ruled", applied: position }, ...(position !== inForce && { hint: { position, by: "ruling" } }) };
  }
  const options = offered.map((answer) => ({ answer, label: positions.label(answer), members: counted.filter((a) => a.answer === answer).map((a) => a.member) }));
  return { item: { ...item, outcome: "disputed" }, dispute: { itemId: id, requirementId: r.id, options, ...(inForce !== undefined && { inForce }) } };
}

/**
 * Item ids of the rulings that are in force, and of those that no longer answer an open question. In neither: an older
 * ruling that a newer one replaced, and one that settled its item but that the plan could not follow (`takenBack`); the
 * item says why.
 */
export function sortRulings(rulings: Ruling[], decisions: MappingDecision[], takenBack: { has(requirementId: string): boolean }): { applied: string[]; ignored: string[] } {
  const ruled = decisions.filter((d) => d.item.outcome === "ruled").map((d) => d.item);
  const ignored = rulings.filter((r) => {
    const item = ruled.find((x) => x.id === r?.itemId);
    return !item || !fits(r, item.id, [...new Set(item.answers.filter((a) => a.counted).map((a) => a.answer))]);
  });
  return { applied: ruled.filter((x) => !takenBack.has(x.subject)).map((x) => x.id), ignored: [...new Set(ignored.map((r) => String(r?.itemId)))] };
}
