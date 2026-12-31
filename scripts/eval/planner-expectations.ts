import type { ParsedObjective } from "../../lib/synforma/types";
import { TARGET_APPS } from "../../lib/synforma/targets";

/**
 * The fixed objectives of the reliability script and what a faithful answer to each must hold.
 *
 * Written by hand from the objective texts and on purpose without the route's content checks: a script that asks the
 * route's own question again can only repeat the route's own mistakes.
 */
export interface FixedObjective {
  id: string;
  appName: string;
  objectiveText: string;
  /** Fewest requirements a faithful answer lists. */
  minRequirements: number;
  /** Each must appear in the requirements or the policy constraints, whatever the case. A list means any one of them. */
  values: (string | string[])[];
}

const DEFAULTS: Record<string, Pick<FixedObjective, "minRequirements" | "values">> = {
  crm: { minRequirements: 5, values: ["decision-maker", "approved", "allocated", "timeline", "unknown", "competitor", "none identified", "next step", "14"] },
  billing: { minRequirements: 5, values: ["duplicate", "fraudulent", "requested by customer", "original charge", "note", "resolved", "case reference", "90"] },
  erp: { minRequirements: 5, values: ["cost center", "quantity", "unit price", "delivery date", "10", "justification", ["two sentences", "2 sentences"], "office equipment"] },
  data: { minRequirements: 5, values: ["snake_case", "primary key", "id", "row level security", "authenticated", "own rows", "description"] },
  assistant: { minRequirements: 5, values: ["project name", "approved template", "knowledge source", "30", "reviewer"] },
};

export const OBJECTIVES: FixedObjective[] = [
  ...TARGET_APPS.map((t) => {
    const expected = DEFAULTS[t.id];
    if (!expected) throw new Error(`no expectations written for the default objective of ${t.id}`);
    return { id: `default-${t.id}`, appName: t.name, objectiveText: t.objective, ...expected };
  }),
  { id: "sentence-contact", appName: "Meridian CRM", objectiveText: "Add a new contact named Test Person at Example Co with the email test@example.com", minRequirements: 2, values: ["test person", "example co", "test@example.com"] },
  { id: "sentence-deal", appName: "Meridian CRM", objectiveText: "Create a deal for Example Co worth 5000 dollars and set the close date within 30 days", minRequirements: 2, values: ["example co", "5000", "close date", "30"] },
  { id: "sentence-refund", appName: "Ledgerline Billing", objectiveText: "Issue a refund of 120 dollars for a duplicate charge and leave a note for the customer", minRequirements: 2, values: ["120", "duplicate", "note", "customer"] },
];

/** Every text and number below a value, so that a horizon kept in withinDays counts as stated. */
function leaves(node: unknown): string[] {
  if (typeof node === "string" || typeof node === "number") return [String(node)];
  return typeof node === "object" && node !== null ? Object.values(node).flatMap(leaves) : [];
}

/** Lowercase, hyphens as spaces, no thousands separators. */
const plain = (text: string) => text.toLowerCase().replace(/(\d),(?=\d{3}\b)/g, "$1").replace(/[-\s]+/g, " ");

/** What a faithful answer would have and this one has not; empty when every expectation holds. */
export function unexpected(objective: FixedObjective, answer: ParsedObjective): string[] {
  const issues: string[] = [];
  const count = answer.requirements.filter((r) => r.text.trim()).length;
  if (count < objective.minRequirements) issues.push(`${count} requirements, expected at least ${objective.minRequirements}`);
  const stated = answer.requirements.map((r) => [r.text, leaves(r.expectation)]);
  const haystack = ` ${plain(leaves([stated, answer.policyConstraints]).join(" \n "))} `;
  for (const value of objective.values) {
    const wanted = [value].flat();
    // Whole words, so that "10" is not found in "100" nor "id" in "valid"; a plural is fine.
    const found = wanted.some((w) => new RegExp(`(?<![\\p{L}\\p{N}])${plain(w).replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}s?(?![\\p{L}\\p{N}])`, "u").test(haystack));
    if (!found) issues.push(`no requirement or constraint mentions "${wanted.join('" or "')}"`);
  }
  return issues;
}

/** Words of the requirements that the objective does not use. Most are harmless rewording; a spliced fragment ("ted", "pected") stands out. For reading, never a verdict. */
export function unfamiliarWords(objective: FixedObjective, answer: ParsedObjective): string[] {
  const words = (text: string) => text.toLowerCase().match(/\p{L}+/gu) ?? [];
  const known = new Set(words(objective.objectiveText));
  return [...new Set(answer.requirements.flatMap((r) => words(r.text)))].filter((w) => !known.has(w));
}
