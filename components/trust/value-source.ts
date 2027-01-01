import { requirementNumber } from "@/lib/synforma/engine/judgment";
import type { ApprovalField, ValueSource } from "@/lib/synforma/types";

/** Where a value in an approval comes from, in words, in the order in which the sources are listed. */
export const SOURCE_TEXT: Record<ValueSource, string> = {
  person: "Decided by you",
  statement: "You make this statement by approving",
  context: "From your work context",
  suggested: "Suggested by Synforma in the work context",
  rule: "Chosen by Synforma's rules",
  application: "Already in the form",
  changed: "Changed since Synforma filled it",
  unread: "Entered by Synforma; this screen does not show whether it still holds",
};
/** The source with the requirements the value was entered for. */
export const sourceText = ({ source, requirementIds = [] }: Pick<ApprovalField, "source" | "requirementIds">): string =>
  `${SOURCE_TEXT[source]}${requirementIds.length ? ` · requirement${requirementIds.length > 1 ? "s" : ""} ${requirementIds.map(requirementNumber).join(", ")}` : ""}`;
export const SOURCE_ORDER = Object.keys(SOURCE_TEXT) as ValueSource[];
