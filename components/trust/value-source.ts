import type { ValueSource } from "@/lib/synforma/types";

/** Where a value in an approval comes from, in words, in the order in which the sources are listed. */
export const SOURCE_TEXT: Record<ValueSource, string> = {
  person: "Decided by you",
  statement: "You make this statement by approving",
  context: "From your work context",
  rule: "Chosen by Synforma's rules",
  application: "Already in the form",
};
export const SOURCE_ORDER = Object.keys(SOURCE_TEXT) as ValueSource[];
