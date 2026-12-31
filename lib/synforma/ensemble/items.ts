import { firstRow, OUTCOME } from "./tables";
import type { EnsembleItem, EnsembleJob, ItemAnswer, ItemOutcome } from "./types";

/** The outcome of an item from its counted answers, by the table of its kind. */
export function outcomeOf(kind: EnsembleItem["kind"], answers: ItemAnswer[], more: { stated?: boolean; ruling?: boolean } = {}): ItemOutcome {
  const counted = answers.filter((a) => a.counted);
  return firstRow(OUTCOME[kind], { answers: new Set(counted.map((a) => a.answer)).size, members: new Set(counted.map((a) => a.member)).size, ...more })!;
}

export function judgmentItem(requirementId: string, answers: ItemAnswer[], job: EnsembleJob): EnsembleItem {
  const outcome = outcomeOf("judgment", answers);
  return { id: `judgment:${requirementId}`, kind: "judgment", job, subject: requirementId, answers, outcome, ...(outcome === "silent" ? {} : { applied: "judgment" }) };
}

export const flag = (member: string, confidence?: number): ItemAnswer => ({ member, answer: "judgment", ...(confidence === undefined ? {} : { confidence }), counted: true });
