/**
 * Planner content checks (no browser, no key). Run from synforma/:
 *   npx --yes tsx@4 verify/planner-content.spec.ts
 * Verifies: two garbled answers recorded from the live route (they passed the schema) are rejected; the rule-based
 * planner's own reading of every sandbox objective passes; well-formed answers for the other tasks pass; and each
 * rule (bounds, degenerate text, identifiers, coverage of the objective) rejects an answer that breaks it, without
 * quoting the answer.
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { HeuristicPlanner } from "../lib/synforma/planner/heuristic";
import { AssistanceSchema, DiagnosisSchema, FieldMappingSchema, ParsedObjectiveSchema, PlannerRequestSchema, type PlannerRequest } from "../lib/synforma/planner/protocol";
import { checkContent, CONTENT_BOUNDS } from "../lib/synforma/planner/server/content-checks";
import { TARGET_APPS } from "../lib/synforma/targets";
import type { ParsedObjective } from "../lib/synforma/types";

let failed = 0;
function check(name: string, ok: boolean, detail = "") {
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ` — ${detail}` : ""}`);
  if (!ok) failed += 1;
}
const accepts = (name: string, req: PlannerRequest, answer: unknown) => {
  const issues = checkContent(req, answer);
  check(name, issues.length === 0, issues.join(" | "));
};
const rejects = (name: string, req: PlannerRequest, answer: unknown, expected: RegExp) => {
  const issues = checkContent(req, answer);
  check(name, issues.some((i) => expected.test(i)), issues.join(" | ") || "no issue");
};
const fixture = (name: string) => JSON.parse(readFileSync(path.join(__dirname, "fixtures", name), "utf8")) as { result: unknown };

(async () => {
  // 1. The recorded answers.
  const contactReq: PlannerRequest = { task: "parseObjective", appName: "Meridian CRM", objectiveText: "Add a new contact named Test Person at Example Co with the email test@example.com" };
  const dealReq: PlannerRequest = { task: "parseObjective", appName: "Meridian CRM", objectiveText: "Create a deal for Example Co worth 5000 dollars and set the close date within 30 days" };
  const probe2 = fixture("planner-probe2.json").result;
  const probe3 = fixture("planner-probe3.json").result;
  check("both recorded answers pass the schema, which is why these checks exist", ParsedObjectiveSchema.safeParse(probe2).success && ParsedObjectiveSchema.safeParse(probe3).success);
  rejects("recorded answer with a run of quote-space pairs is rejected", contactReq, probe2, /^requirements\.0\.text: repeats a short unit/);
  const dealIssues = checkContent(dealReq, probe3);
  check("recorded answer with spliced fragments is rejected at both texts", dealIssues.length === 2 && dealIssues.every((i) => /requirements\.[01]\.text: ends in a full stop followed by a comma/.test(i)), dealIssues.join(" | "));

  // 2. The rule-based planner's own reading of each sandbox objective.
  const heuristic = new HeuristicPlanner();
  for (const t of TARGET_APPS) {
    const parsed = await heuristic.parseObjective({ objectiveText: t.objective, appName: t.name });
    accepts(`${t.id}: the rule-based reading of its objective passes (${parsed.requirements.length} requirements)`, { task: "parseObjective", appName: t.name, objectiveText: t.objective }, parsed);
  }

  // 3. parseObjective: text rules, bounds, coverage.
  const target = TARGET_APPS[0];
  const req: PlannerRequest = { task: "parseObjective", appName: target.name, objectiveText: target.objective };
  const base = await heuristic.parseObjective({ objectiveText: target.objective, appName: target.name });
  const withTitle = (title: string): ParsedObjective => ({ ...base, title });
  accepts("ordinary punctuation passes", req, withTitle('Pick "Approved", "Allocated" or \'Pending\', e.g. for Example Co., today... (see 1,000,000)'));
  rejects("a control character is rejected", req, withTitle("Create a\u0000 record"), /^title: contains control characters/);
  accepts("line breaks and tabs are not control characters here", req, withTitle("Create\n\ta record"));
  rejects("a unit repeated eight times is rejected", req, withTitle("Create abcabcabcabcabcabcabcabc"), /^title: repeats a short unit/);
  accepts("a unit repeated seven times passes", req, withTitle("Create abcabcabcabcabcabcabc"));
  accepts("a long number the request itself contains is an echo", { ...req, objectiveText: `${req.objectiveText}\nWorth 100000000 dollars.` }, withTitle("A deal over 100000000"));
  rejects("the same number is rejected when nobody asked for it", req, withTitle("A deal over 100000000"), /repeats a short unit/);
  rejects("a full stop followed by a comma at the end is rejected", req, withTitle("Create a record.,"), /ends in a full stop followed by a comma/);
  rejects("a run of quotes and commas is rejected", req, withTitle('Create a record","","field'), /contains a run of quotes and commas/);
  rejects("a JSON key inside a text is rejected", req, withTitle('Create a record","kind":"field'), /contains a JSON key/);
  rejects("text rules reach nested arrays", req, { ...base, requirements: base.requirements.map((r, i) => (i === 1 ? { ...r, keywords: ["ok", "budget.,"] } : r)) }, /^requirements\.1\.keywords\.1: ends in/);
  rejects("a text over its bound is rejected", req, withTitle("word ".repeat(100)), /^title: is longer than 300 characters/);
  rejects("an array over its bound is rejected", req, { ...base, objectHints: Array.from({ length: 21 }, (_, i) => `hint ${i}`) }, /^objectHints: is longer than 20 items/);
  const garbled = checkContent(req, withTitle("SENTINEL.,"));
  check("issues never quote the answer", garbled.length > 0 && !garbled.join(" ").includes("SENTINEL"), garbled.join(" | "));

  const n = base.requirements.length;
  const half = Math.ceil(n / 2);
  accepts(`half of the stated requirements (${half} of ${n}) is enough`, req, { ...base, requirements: base.requirements.slice(0, half) });
  rejects("fewer than half is rejected", req, { ...base, requirements: base.requirements.slice(0, half - 1) }, /^requirements: only \d+ of the \d+ requirements stated/);
  rejects("no requirement at all is rejected when the objective lists several", req, { ...base, requirements: [] }, /^requirements: only 0 of/);
  accepts("keywords count toward coverage", req, { ...base, requirements: base.requirements.map((r) => ({ ...r, text: "Stated above", keywords: r.text.toLowerCase().split(/\W+/) })) });
  accepts("an objective without a list has no coverage rule", contactReq, { ...base, requirements: [] });

  // 4. mapFields.
  const mapReq: PlannerRequest = {
    task: "mapFields",
    parsed: base,
    states: [
      { id: "s1", label: "Basics", route: "/new", fields: [{ key: "f:name", name: "Name", role: "textbox" }, { key: "f:secret", name: "Secret ••••••••••", role: "textbox" }] },
      { id: "s2", label: "Details", route: "/new", fields: [{ key: "f:stage", name: "Stage", role: "combobox", options: ["Open", "Won"] }] },
    ],
  };
  const mapping = { requirementId: "r1", fieldKey: "f:name", stateId: "s1", confidence: 0.8, rationale: "The label matches the requirement." };
  const mode = { stateId: "s2", mode: "assist" as const, rationale: "Values come from the record." };
  const mapped = (m: Partial<typeof mapping>, s: Partial<typeof mode> = {}) => FieldMappingSchema.parse({ mappings: [{ ...mapping, ...m }], stepModes: [{ ...mode, ...s }] });
  check("the mapFields request is valid", PlannerRequestSchema.safeParse(mapReq).success);
  accepts("a well-formed mapping passes", mapReq, mapped({}));
  accepts("an empty mapping passes", mapReq, { mappings: [], stepModes: [] });
  rejects("an unknown requirement id is rejected", mapReq, mapped({ requirementId: "r99" }), /^mappings\.0\.requirementId/);
  rejects("an unknown state id is rejected", mapReq, mapped({ stateId: "s9" }), /^mappings\.0\.stateId/);
  rejects("an unknown field key is rejected", mapReq, mapped({ fieldKey: "f:none" }), /^mappings\.0\.fieldKey/);
  rejects("a field of another state is rejected", mapReq, mapped({ fieldKey: "f:stage" }), /^mappings\.0\.fieldKey/);
  rejects("a mode for an unknown state is rejected", mapReq, mapped({}, { stateId: "s9" }), /^stepModes\.0\.stateId/);
  rejects("a garbled rationale is rejected", mapReq, mapped({ rationale: "Matches.," }), /^mappings\.0\.rationale/);
  rejects("too many mappings are rejected", mapReq, { mappings: Array.from({ length: 201 }, () => mapping), stepModes: [] }, /^mappings: is longer than 200 items/);

  // 5. diagnose.
  const step = { id: "step-3", title: "Qualification", judgment: true, commit: false, reveals: ["More options"], requirementIds: ["r1"] };
  const diagnoseReq: PlannerRequest = { task: "diagnose", step, signals: [{ type: "hesitation", magnitude: 0.6 }], requirements: base.requirements };
  const diagnosis = DiagnosisSchema.parse({ stepId: "step-3", barrier: "motivation_uncertainty", confidence: 0.4, evidence: ["Hesitation of magnitude 0.6 was observed."], alternatives: [{ barrier: "opportunity_visibility", confidence: 0.3 }] });
  accepts("a well-formed diagnosis passes", diagnoseReq, diagnosis);
  rejects("a diagnosis of another step is rejected", diagnoseReq, { ...diagnosis, stepId: "step-4" }, /^stepId/);
  rejects("overlong evidence is rejected", diagnoseReq, { ...diagnosis, evidence: ["word ".repeat(201)] }, /^evidence\.0: is longer/);

  // 6. composeAssistance.
  const assistReq: PlannerRequest = {
    task: "composeAssistance",
    step: { ...step, fieldNames: ["Decision-maker", "Password ••••••••••"] },
    requirements: base.requirements,
    hypothesis: diagnosis,
    technique: { id: "t", name: "Cue", mechanism: "m", description: "d", example: "e", mode: "guide", cautions: [] },
    policyConstraints: [],
  };
  const assistance = AssistanceSchema.parse({ title: "Name the decision-maker", body: "Choose the person who approves the budget.", anchorElementName: "Decision-maker", offerAssist: false, source: "Objective requirement 1" });
  accepts("well-formed assistance passes", assistReq, assistance);
  accepts("an anchor may name a reveal", assistReq, { ...assistance, anchorElementName: "More options" });
  accepts("an anchor may be absent", assistReq, { ...assistance, anchorElementName: undefined });
  accepts("a masked label copied from the request is an echo", assistReq, { ...assistance, anchorElementName: "Password ••••••••••" });
  rejects("an anchor that names nothing on the step is rejected", assistReq, { ...assistance, anchorElementName: "Budget" }, /^anchorElementName/);
  rejects("a garbled body is rejected", assistReq, { ...assistance, body: "Choose the person' ' ' ' ' ' ' ' ' '" }, /^body: repeats/);

  check("every task has a bounds table", Object.keys(CONTENT_BOUNDS).sort().join() === "composeAssistance,diagnose,mapFields,parseObjective");

  console.log(failed ? `\n${failed} check(s) failed` : "\nAll checks passed");
  process.exit(failed ? 1 : 0);
})();
