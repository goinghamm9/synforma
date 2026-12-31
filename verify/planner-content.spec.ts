/**
 * Planner content checks (no browser, no key). Run from synforma/:
 *   npx --yes tsx@4 verify/planner-content.spec.ts
 * Verifies: two garbled answers recorded from the live route (they passed the schema) are rejected; the rule-based
 * planner's own reading of every sandbox objective passes; well-formed answers for the other tasks pass; a table of
 * garbled variants is rejected and a table of ordinary texts is not; and each rule (bounds, degenerate text,
 * identifiers, empty answers, coverage of the objective) rejects an answer that breaks it, without quoting the
 * answer. Also the expectations of the reliability script, which are independent of these checks.
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { HeuristicPlanner } from "../lib/synforma/planner/heuristic";
import { AssistanceSchema, DiagnosisSchema, FieldMappingSchema, ParsedObjectiveSchema, PlannerRequestSchema, type PlannerRequest } from "../lib/synforma/planner/protocol";
import { checkContent, CONTENT_BOUNDS } from "../lib/synforma/planner/server/content-checks";
import { TARGET_APPS } from "../lib/synforma/targets";
import { OBJECTIVES, unexpected, unfamiliarWords } from "../scripts/eval/planner-expectations";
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
  accepts("a round number is ordinary text even when nobody asked for it", req, withTitle("A deal over 100000000"));
  rejects("a full stop followed by a comma at the end is rejected", req, withTitle("Create a record.,"), /ends in a full stop followed by a comma/);
  rejects("a run of quotes and commas is rejected", req, withTitle('Create a record","","field'), /contains a run of quotes and commas/);
  rejects("a JSON key inside a text is rejected", req, withTitle('Create a record","kind":"field'), /contains a JSON key/);
  rejects("a key the model is no longer asked for is still recognised", req, withTitle('Create a record","keywords":["record"'), /contains a JSON key/);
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

  // 3b. The splice itself, not the tail of the two recorded samples. The first five are those samples, changed a little.
  const text2 = (probe2 as ParsedObjective).requirements[0].text;
  const variant = (answer: unknown, change: (text: string) => string) => ({ ...(answer as ParsedObjective), requirements: (answer as ParsedObjective).requirements.map((r) => ({ ...r, text: change(r.text) })) });
  rejects("spliced fragments without the trailing comma", dealReq, variant(probe3, (t) => t.replace(/,$/, "")), /^requirements\.0\.text: goes on in the middle of a word/);
  rejects("spliced fragments with the comma and without the full stop", dealReq, variant(probe3, (t) => t.replace(/\.,$/, ",")), /^requirements\.1\.text: goes on in the middle of a word/);
  rejects("the quote run with seven pairs only", contactReq, variant(probe2, (t) => `${t.slice(0, t.indexOf("' '"))}${"' ".repeat(7)}`), /^requirements\.0\.text: /);
  rejects("the answer cut before the quote run", contactReq, variant(probe2, () => text2.slice(0, text2.indexOf("' '"))), /^requirements\.0\.text: /);
  rejects("the answer cut before the invented key's value", contactReq, variant(probe2, () => text2.slice(0, text2.indexOf(".fieldHint"))), /^requirements\.0\.text: contains a run of quotes and commas/);
  const garbledTexts: [string, string][] = [
    ["a sentence looped 100 times", "The contact name. ".repeat(100)],
    ["a phrase looped without punctuation", "budget status confirmed ".repeat(3)],
    ["a sentence repeated with others between", "Name the buyer first. Then stage. Name the buyer first. Then date. Name the buyer first."],
    ["a splice after a word", "The amount is recorded.corded in the form"],
    ["a splice after a number", "Within 5000.pected amount"],
    ["a splice after a closing quote", "Status is 'Approved'.ed by finance"],
    ["a splice after an address", "The email is test@example.com.ail address of the contact"],
    ["a splice after a web address", "See https://example.com.ple for the form"],
    ["a one-letter splice", "The account is Example Co.d to the team"],
    ["a splice in Spanish", "El importe es de 5000 euros.tado en el formulario"],
    ["a string that ends and a new one that starts", 'Create a record","status'],
    ["the same with a space", 'Create a record.", "status'],
    ["a JSON key with its value", 'Create a record", "judgment": false'],
    ["an opened object", 'Create a record {"id":"r1"'],
    ["five quotes in a row", "Create a record ' ' ' ' '"],
    ["a runaway separator", "_".repeat(200)],
  ];
  for (const [what, text] of garbledTexts) rejects(`garbled: ${what}`, req, { ...base, successDefinition: text }, /^successDefinition: (?!is longer)/);
  const ordinaryTexts = [
    'Fill in "Stage", "Amount": both are required',
    'Fill in "Stage", "Title": both are required',
    "Fill in the form: ________",
    "Card ending ************1234",
    "Card ending XXXXXXXXXXXX1234",
    "-".repeat(40),
    "Stage ........................ page 4",
    "Amount in dollars, for example 100000000",
    'Status is one of "Open", ""',
    'Status is one of "Open", "", "Closed"',
    'Status is one of "Open","","Closed"',
    "The reps' notes, 'Closed won' and the customer's email don't change",
    'A 27", "wide" monitor for the desk',
    "Ask Example Co., Ltd. for the date, e.g.for example a Monday, i.e. next week at 9 a.m.or later",
    "Un contacto, p.ej. el comprador de la S.A. de C.V.",
    "Send it to sales@example.org or see https://docs.example.io/deals/new.html, www.example.co.uk and salesforce.com.",
    "Attach contract.pdf, export.csv and next.config.ts built with Node.js 22.x",
    "The policy uses auth.uid() and users.user_id",
    "1.name of the contact",
    "Version 3.x of the form, see section 2.1.b",
    "very very very important, yes, yes, yes",
    "Enter it as 0000 0000 0000 0000 0000",
  ];
  for (const text of ordinaryTexts) accepts(`ordinary: ${text.slice(0, 70)}`, req, { ...base, successDefinition: text });
  accepts("garbled text that the request itself contains is an echo", { ...req, objectiveText: `${req.objectiveText}\nAlways enter Example Co.ted here.` }, { ...base, successDefinition: "Every record says Example Co.ted" });

  // 3c. An objective without a list: empty and unrelated answers.
  const reading = { ...(probe2 as ParsedObjective), requirements: [{ id: "r1", text: "The contact is named Test Person, at Example Co", kind: "field" as const, keywords: ["contact"], judgment: false }, { id: "r2", text: "Email address test@example.com", kind: "field" as const, keywords: ["email"], judgment: false }] };
  accepts("a faithful reading of a single sentence passes", contactReq, reading);
  const nothing = checkContent(contactReq, { ...base, title: "", population: "", targetBehavior: "", requirements: [], policyConstraints: [], successDefinition: "" });
  check("an answer with nothing in it is rejected, at each place", ["title", "targetBehavior", "requirements"].every((k) => nothing.some((i) => i.startsWith(`${k}: is empty`))), nothing.join(" | "));
  rejects("no requirement and no constraint is rejected", contactReq, { ...reading, requirements: [] }, /^requirements: is empty/);
  rejects("a requirement without a text is rejected", contactReq, { ...reading, requirements: [{ ...reading.requirements[0], text: " " }] }, /^requirements\.0\.text: is empty/);
  rejects("a requirement about something else is rejected", contactReq, { ...reading, requirements: [reading.requirements[0], { ...reading.requirements[1], text: "Delete every invoice" }] }, /^requirements\.1\.text: shares no word/);
  rejects("a title and behavior about something else are rejected", contactReq, { ...reading, title: "Delete invoices", targetBehavior: "Delete every invoice." }, /^targetBehavior: shares no word/);
  accepts("other words for the same thing pass", { ...contactReq, objectiveText: "Open a deal for every inbound lead" }, { ...reading, title: "Create an opportunity", targetBehavior: "Create an opportunity from a prospect", requirements: [{ ...reading.requirements[0], text: "An opportunity record" }] });
  accepts("a prohibition alone may be read as a constraint", { ...contactReq, objectiveText: "Never share customer pricing outside the company" }, { ...reading, title: "Keep pricing internal", targetBehavior: "Customer pricing is not shared", requirements: [], policyConstraints: ["Never share customer pricing outside the company"] });

  // 3d. Coverage reads the places the prompt asks the model to use.
  const parse = (objectiveText: string): PlannerRequest => ({ task: "parseObjective", appName: "Meridian CRM", objectiveText });
  const field = (text: string, expectation?: ParsedObjective["requirements"][number]["expectation"]) => ({ id: "r1", text, kind: "field" as const, keywords: [], judgment: false, expectation });
  const policies = ["Account managers must never share customer pricing with a competitor.", "Discounts above ten percent must not be promised without approval.", "Confidential notes should never be copied into emails."];
  const policyReq = parse(`${policies.join(" ")} Record the renewal owner on the account.`);
  const policyAnswer = { ...reading, title: "Record the renewal owner", targetBehavior: "Record the renewal owner on the account", requirements: [field("Renewal owner recorded on the account")], policyConstraints: policies, successDefinition: "The owner is recorded" };
  accepts("prohibitions placed in policyConstraints are covered", policyReq, policyAnswer);
  rejects("prohibitions placed nowhere are not", policyReq, { ...policyAnswer, policyConstraints: [] }, /^requirements: only 1 of the 4/);
  const options = parse("Create a deal:\n1. Stage (Discovery, Proposal, Negotiation or Closed won)\n2. Region (Northern, Southern, Eastern or Western)\n3. Source (not Unknown, Imported or Placeholder)");
  accepts("options placed in the expectation are covered", options, { ...reading, title: "Create a deal", targetBehavior: "Create a deal", requirements: [field("Stage", { fieldHint: "Stage", acceptedValues: ["Discovery", "Proposal", "Negotiation", "Closed won"] }), field("Region", { fieldHint: "Region", acceptedValues: ["Northern", "Southern", "Eastern", "Western"] }), field("Source", { fieldHint: "Source", rejectedValues: ["Unknown", "Imported", "Placeholder"] })] });
  const spanish = parse("Quiero que los vendedores creen una oportunidad con todos los datos.\n1. Un contacto que toma la decisión\n2. El presupuesto confirmado por el cliente\n3. Una fecha para la siguiente reunión\n4. Los competidores registrados");
  const english = { ...reading, title: "Create an opportunity", targetBehavior: "Sellers create an opportunity with all of the data", requirements: ["A contact who takes the decision", "The budget is confirmed by the customer", "A date for the next meeting", "The competitors are recorded"].map((t) => field(t)), successDefinition: "Every opportunity has all of it" };
  accepts("an answer plainly in another language is not judged by its words", spanish, english);
  const spanishAnswer = { ...english, title: "Crear una oportunidad", targetBehavior: "Los vendedores crean una oportunidad con todos los datos", successDefinition: "Cada oportunidad cumple con los requisitos" };
  accepts("an answer in the objective's language is", spanish, { ...spanishAnswer, requirements: ["Un contacto que toma la decisión", "El presupuesto confirmado por el cliente"].map((t) => field(t)) });
  rejects("and is rejected when it misses most of the list", spanish, { ...spanishAnswer, requirements: [field("Un contacto que toma la decisión")] }, /^requirements: only 1 of the 4/);
  rejects("another language does not excuse an empty answer", spanish, { ...english, requirements: [] }, /^requirements: is empty/);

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
  rejects("an empty body is rejected", assistReq, { ...assistance, body: " " }, /^body: is empty/);
  rejects("a garbled body is rejected", assistReq, { ...assistance, body: "Choose the person' ' ' ' ' ' ' ' ' '" }, /^body: repeats/);

  check("every task has a bounds table", Object.keys(CONTENT_BOUNDS).sort().join() === "composeAssistance,diagnose,mapFields,parseObjective");

  // 7. The reliability script judges its fixed objectives by expectations of its own.
  for (const o of OBJECTIVES.filter((o) => o.id.startsWith("default-"))) {
    const wrong = unexpected(o, await heuristic.parseObjective({ objectiveText: o.objectiveText, appName: o.appName }));
    check(`expectations of ${o.id} hold for the rule-based reading`, wrong.length === 0, wrong.join(" | "));
  }
  const expected = (id: string) => OBJECTIVES.find((o) => o.id === id)!;
  check("expectations: a faithful reading of the contact sentence passes", unexpected(expected("sentence-contact"), reading).length === 0, unexpected(expected("sentence-contact"), reading).join(" | "));
  check("expectations: an answer without requirements fails on every objective", OBJECTIVES.every((o) => unexpected(o, { ...base, requirements: [] }).length > 0));
  check("expectations: a value missing from the requirements fails, although the target behavior has it", unexpected(expected("sentence-contact"), probe2 as ParsedObjective).some((w) => w.includes("test@example.com")));
  check("expectations: withinDays counts as the stated horizon, and 5,000 as 5000", unexpected(expected("sentence-deal"), { ...reading, requirements: [field("Deal for Example Co worth 5,000 dollars"), field("Close date", { fieldHint: "Close date", withinDays: 30 })] }).length === 0);
  const unfamiliar = unfamiliarWords(expected("sentence-deal"), probe3 as ParsedObjective);
  check("the words a person should look at include the spliced fragments", unfamiliar.includes("ted") && unfamiliar.includes("pected") && !unfamiliar.includes("dollars"), unfamiliar.join(", "));

  console.log(failed ? `\n${failed} check(s) failed` : "\nAll checks passed");
  process.exit(failed ? 1 : 0);
})();
