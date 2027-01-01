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
};
/** The source with the requirements the value was entered for, and where it was entered when nothing shows it now. */
export const sourceText = ({ source, requirementIds = [], on, unread }: Pick<ApprovalField, "source" | "requirementIds" | "on" | "unread">): string =>
  `${SOURCE_TEXT[source]}${unread ? `. Entered earlier on ${on ? `“${on}”` : "another screen"}, not visible here` : ""}${requirementIds.length ? ` · requirement${requirementIds.length > 1 ? "s" : ""} ${requirementIds.map(requirementNumber).join(", ")}` : ""}`;
export const SOURCE_ORDER = Object.keys(SOURCE_TEXT) as ValueSource[];
