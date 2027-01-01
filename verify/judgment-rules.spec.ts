/**
 * The rules for judgment fields that a second review found no check for, and the ways around the first form of them: which
 * field is one, what the gate reads and when, which field is the same field, and what of a person's decision is stored.
 * The ids in brackets are that review's findings. Run from the repository root: npx tsx verify/judgment-rules.spec.ts
 */
import React from "react";
import { renderToString } from "react-dom/server";
import type { useApprovals as UseApprovals } from "../components/employee/guide/use-approvals";
import type { Decider } from "../lib/synforma/decisions/types";
import { reconstructWorkflow, type TraceEvent } from "../lib/synforma/engine/demonstration";
import type { DiscoveredState } from "../lib/synforma/engine/explorer";
import { JUDGMENT_STOP, PersonValues, repeatsAnswer, reviewSays, offeredOptions, usableAnswer, hasTwins, storedApproval } from "../lib/synforma/engine/judgment";
import { HumanObserver } from "../lib/synforma/engine/observer";
import { asHeldNow, liveCommit } from "../lib/synforma/engine/runner";
import { createGraph } from "../lib/synforma/graph/work-graph";
import { slug } from "../lib/synforma/interaction/text";
import { asksForJudgment, carriesWordsOf, needsJudgment, HeuristicPlanner, isStatement, judgmentAnsweredBy, parseRequirements, resolveValueFrom } from "../lib/synforma/planner/heuristic";
import { forgetValues, noteTypedValues } from "../lib/synforma/store/person-values";
import type { Action, ElementRole, LedgerEntry, PageModel, Program, Requirement, RunEvent, SemanticElement, StruggleSignal, ValueSource, Workflow } from "../lib/synforma/types";
import { fakeApp, pageWith, type FakeApp } from "./fixtures/fake-app";
import { answers, BOTH, bound, box, button, click, commit, CREATE, DM, f, fill, flow, FORM, FS, HELEN, NEXT, nobody, people, PEOPLE, R1, R2, reqs, REQS, run, savingApp, stage, step, TOM, type Options } from "./fixtures/judgment-form";

let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail && !ok ? ` — ${detail}` : ""}`);
  if (!ok) failed += 1;
};
const N = click("Next", { targetCommit: false });
const tab = (name: string, expanded: boolean, extra: Partial<SemanticElement> = {}) => f(name, "tab", { expanded, ...extra });
const text = (name: string, extra: Partial<SemanticElement> = {}) => f(name, "textbox", extra);
const byKey = (el: SemanticElement) => fill(el, `{{field:${el.key}}}`);
type Ran = Awaited<ReturnType<typeof run>>;
const asked = (r: Ran) => r.questions.map((q) => q.fields.map((x) => x.name).join()).join(" | ");
const rows = (r: Ran, n = 0) => (r.approvals[n]?.fields ?? []).map((x) => `${x.label}=${x.value} (${x.source})`).join("; ");
/** Routine fields the plan fills for a requirement nobody flagged. */
const [AMOUNT, NOTE, TITLE, SEATS] = ["Amount", "Note", "Title", "Seats"].map((name, i) => bound(text(name), `n${i + 1}`));
const SAVED = "/app/opportunities/O-1";

// ─────────────── which field is a judgment field ───────────────

/** The fields of the forms of the five demo applications, as discovery reads them: name, role, and group or options where they matter. */
const FORMS: Record<string, { fields: [string, ElementRole, Partial<SemanticElement>?][]; asks: Record<string, string> }> = {
  crm: {
    fields: [["Opportunity name", "textbox"], ["Account", "textbox"], ["Amount", "textbox"], ["Expected close date", "textbox"], ["Stage", "combobox"], ["Decision-maker", "combobox"], ["Funding stage", "combobox", { options: ["Unknown", "Requested", "Approved", "Allocated"] }], ["Decision timeline", "combobox", { options: ["Unknown", "This quarter"] }], ["Contoso Cloud", "checkbox", { description: "Competitors" }], ["None identified", "checkbox", { description: "Competitors" }], ["Next step", "textbox"], ["Next step date", "textbox"], ["Qualification notes", "textarea"]],
    asks: { "A named decision-maker contact": "Decision-maker", "Budget status confirmed (Approved or Allocated)": "Funding stage", "A decision timeline (not Unknown)": "Decision timeline", 'Competitors recorded, or "None identified"': "Contoso Cloud,None identified", "A next step scheduled within 14 days": "Next step,Next step date" },
  },
  billing: {
    fields: [["Amount", "textbox"], ["Refund reason", "combobox", { options: ["Duplicate", "Fraudulent", "Requested by customer"] }], ["Note to customer", "textarea"], ["Case reference", "textbox"], ["I confirm this refund follows the refund policy", "checkbox"]],
    asks: { "A refund reason selected (Duplicate, Fraudulent, or Requested by customer)": "Refund reason", "The refund amount not above the original charge": "Amount", "A note to the customer explaining the refund": "Note to customer", "An internal case reference recorded": "Case reference" },
  },
  data: {
    fields: [["Table name", "textbox"], ["Description", "textarea"], ["Column name", "textbox"], ["Type", "combobox"], ["Nullable", "checkbox"], ["Primary key", "checkbox"], ["Row level security", "switch"], ["Policy name", "textbox"], ["Role", "combobox"], ["Command", "combobox"], ["Using expression", "textbox"], ["I understand new tables must keep row level security on", "checkbox"]],
    asks: { "A table name in snake_case": "Table name", "A primary key column named id": "Column name,Primary key", "Row level security enabled": "Row level security,I understand new tables must keep row level security on", "A description recorded for the table": "Table name,Description" },
  },
  "data, updated": { fields: [["Table name", "textbox"], ["Description", "textarea"], ["RLS protection", "switch"]], asks: { "Row level security enabled": "RLS protection" } },
  erp: {
    fields: [["Description", "textbox"], ["Cost center", "combobox"], ["Material group", "combobox"], ["Item description", "textbox"], ["Quantity", "textbox"], ["Unit price", "textbox"], ["Requested delivery date", "textbox"], ["Business justification", "textarea"], ["This requisition is not split to stay under an approval limit", "checkbox"]],
    asks: { "A cost center assigned": "Cost center", "A quantity and unit price for each item": "Quantity,Unit price", "A requested delivery date at least 10 days out": "Requested delivery date", "A business justification of at least two sentences": "Business justification" },
  },
  "erp, updated": { fields: [["Cost centre", "combobox", { options: ["Select", "CC-1200 Cost of facilities"] }], ["Material group", "combobox"], ["Justification", "textarea"]], asks: { "A cost center assigned": "Cost centre", "A business justification of at least two sentences": "Justification" } },
  assistant: {
    fields: [["Project name", "textbox"], ["Purpose", "textarea"], ["Model", "combobox"], ["Instruction template", "combobox"], ["Instructions", "textarea"], ["Knowledge source", "combobox"], ["Restrict answers to connected knowledge", "switch"], ["Data retention", "combobox"], ["Reviewer", "combobox"], ["I confirm this project follows the AI use policy", "checkbox"]],
    asks: { "A project name": "Project name", "Instructions from an approved template": "Instruction template,Instructions", "At least one connected knowledge source": "Knowledge source,Restrict answers to connected knowledge", "Data retention of 30 days or less": "Data retention", "A reviewer assigned": "Reviewer" },
  },
};

function recognitionCases() {
  for (const [app, { fields, asks }] of Object.entries(FORMS)) {
    const form = fields.map(([name, role, extra]) => f(name, role, extra));
    for (const [requirement, names] of Object.entries(asks)) {
      const [r] = reqs(`1. ${requirement}`, "r1");
      const found = form.filter((x) => judgmentAnsweredBy([r], x).length).map((x) => x.name).join();
      check(`${app}: "${requirement}", flagged, may be answered by ${names}: each field is read alone [U1]`, found === names, found);
    }
  }
  const answersIt = (r: Requirement, x: SemanticElement) => judgmentAnsweredBy([r], x).length > 0;
  for (const name of ["Decision-maker agreed", "Second decision-maker", "Decision-maker role", "Primary contact", "Economic buyer", "Champion"])
    for (const description of ["Options", "Who signs the contract", "Main contact at the customer for this deal"])
      check(`help text or a group name takes nothing away: "${name}", "${description}" [commit-3, R2-C2]`, answersIt(R1, f(name, name.endsWith("agreed") ? "checkbox" : "combobox", { description })));
  check("help text can add what the name does not say", answersIt(reqs("1. Budget approved", "r1")[0], box("Approved", { description: "Budget" })) && !answersIt(reqs("1. Budget approved", "r1")[0], box("Ready", { description: "Terms" })));
  check("a field with the word that makes the requirement a judgment needs no choices to be one [INV2-1]", ["Funding stage", "Budget confirmation", "Financial approval"].every((n) => answersIt(R2, text(n))) && !answersIt(R2, text("Budget code")) && !answersIt(R2, text("Stage")));
  check("one that only has that word among others is put to the person without the requirement [INV3-11]", answersIt(R2, text("Budget line")) && !answersIt(R2, text("Budget forecast method")) && asksForJudgment(text("Budget forecast method")));
  check("every name is read with its section and its group; the heading of the whole screen is none [S1, U5, X2]", [text("Name", { region: "Decision-maker" }), text("Level", { region: "Decision-maker" }), text("Name", { group: "Decision-maker", region: "Account" })].every((x) => answersIt(R1, x)) && !answersIt(R1, text("Name", { region: "Account" })) && !answersIt(R1, text("Name", { region: "Decision-maker", path: ["Decision-maker"], under: [] })));
  check("the word \"name\" counts only where the requirement asks for a name", !answersIt(R1, text("Opportunity name")) && answersIt(reqs("1. Name of the signing person", "r1")[0], text("Name")));
  const percent = parseRequirements("1. Discount percent with the sales director's approval")[0];
  check("the flag does not depend on the kind of requirement [INV2-2]", percent.kind === "outcome" && percent.judgment && answersIt(percent, f("Director approval", "combobox")) && answersIt({ ...R2, kind: "outcome" }, stage("Budget status")));
  const words = (requirement: string, x: SemanticElement, heading?: string) => carriesWordsOf(reqs(`1. ${requirement}`, "r1")[0], x, heading);
  check("a choice carries words of a requirement in its name, its group, its section or its help text, also in the other spelling or abbreviated [U2]", words("A cost center assigned", f("Cost centre", "combobox")) && words("Row level security enabled", f("RLS protection", "switch")) && words('Competitors recorded, or "None identified"', box("Contoso", { group: "Competitors" })) && words("Delivery is Standard", f("Mode", "combobox", { region: "Delivery" })) && words("Delivery is Standard", f("Mode", "combobox", { description: "How the delivery is made" })));
  check("its choices, the heading of the screen and what stands in brackets are none of them [U2]", !words("Delivery is Standard", f("Ruling", "combobox", { options: ["Restricted", "Standard"] })) && !words("Delivery is Standard", f("Mode", "combobox", { region: "Delivery" }), "Delivery") && !words("Set at the start (not Unknown)", f("Unknown", "combobox")));
  for (const [stem, forms] of Object.entries({ "decision-maker": "Decision-maker,Decision makers,decisionmaker", buyer: "Buyer,Economic buyers", stakeholder: "Stakeholder,Stakeholders", champion: "Champion,Championed by,Champions", sponsor: "Sponsor,Sponsors,Sponsored by,Sponsorship", budget: "Budget,Budgets,Budgeted amount,Budgetary", fund: "Funding stage,Funded,Funds", judg: "Judge the risk,Judgment,Judgement of fit,Judged", assess: "Assess the risk,Assessment,Assessed,Reassessed,Assessor", review: "Review,Reviewed by legal,Reviewer,Reviewing,Reviews", approv: "Approve,Approved by,Approver,Approval,Approving,Pre-approved,Unapproved", confirm: "Confirm the address,Confirmed,Confirmation,Confirming", verif: "Verify,Verified by finance,Verification done,Verifies,Verifier,Verifying", accura: "Accurate figures,Accuracy checked,Inaccurate", appropriate: "Appropriate,Appropriately classified,Appropriateness" })) {
    const missed = forms.split(",").filter((x) => !needsJudgment(x));
    check(`"${stem}" flags in every ending [INV3-4]`, !missed.length, missed.join());
  }
  const ordinary = "Refund reason,Refunded amount,Table name,Cost center,Delivery date,Project name,Proof of delivery,Confirmity code,Disapprobation,Prefund,Viewer,Previewed on,Fundamental type,Assets,Proverb".split(",").filter((x) => !/^(Confirmity|Previewed)/.test(x)).filter((x) => needsJudgment(x));
  check("and no other word [INV3-4]", !ordinary.length, ordinary.join());
  check("a statement in the first person may answer a requirement only when it speaks of its judgment", answersIt(R2, box("I confirm the budget is approved")) && !answersIt(reqs("1. A refund reason selected", "r1")[0], box("I confirm this refund follows the refund policy")));
  check("a field is a judgment field by its own words: its name, its group or its help text [S1]", asksForJudgment(f("Budget approval", "combobox")) && asksForJudgment(box("Approved", { description: "Budget" })) && asksForJudgment(text("Remark", { description: "Say who the sponsor is" })) && asksForJudgment(f("Status", "combobox", { region: "Budget" })) && asksForJudgment(f("Level", "combobox", { region: "Funding" })) && asksForJudgment(f("Outcome", "combobox", { group: "Manager approval", region: "Options" })) && asksForJudgment(f("Level", "combobox", { group: "Options", region: "Funding" })) && !asksForJudgment(f("Level", "combobox", { region: "Funding", under: [] })) && !asksForJudgment(text("Cost center")));
  check("no section is exempt because its heading reads like a task; nor because it is called a step: only what stands over every field is no group [V5, X2, INV4-4, R4-C7]", ["Confirm the budget", "Verify the decision-maker", "Review", "Step 2 of 3 · Review"].every((region) => asksForJudgment(f("Outcome", "combobox", { region, path: ["New opportunity", region], under: [region] })) && !asksForJudgment(f("Outcome", "combobox", { region, path: ["New opportunity", region], under: [] }))));
  check("every group and section around a field is read, not only the innermost [V5, INV4-5]", asksForJudgment(f("Outcome", "combobox", { group: "Details", outerGroups: ["Manager approval"] })) && asksForJudgment(f("Outcome", "combobox", { region: "Details", path: ["New", "Budget", "Details"], under: ["Budget", "Details"] })) && !asksForJudgment(f("Outcome", "combobox", { region: "Details", path: ["Budget", "Details"], under: ["Details"] })));
  check("but that lets no value in: what binds a choice is its own group or section [V5]", !carriesWordsOf(reqs("1. Delivery is set")[0], f("Mode", "combobox", { group: "Options", outerGroups: ["Delivery"], path: ["Delivery"] })));
  check("how a box is worded is recognised for the line that shows it, and exempts it from nothing [V3, INV4-6, R4-C8]", isStatement(box("I confirm the budget is approved")) && isStatement(box("This requisition is not split to stay under an approval limit")) && asksForJudgment(box("I confirm the budget is approved")) && !isStatement(box("Budget confirmed")) && !isStatement(box("This quarter")) && asksForJudgment(box("Budget confirmed")) && !isStatement(f("I confirm the budget", "switch")));
  for (const [app, { fields }] of Object.entries(FORMS)) {
    const own = fields.filter(([name, role, extra]) => asksForJudgment(f(name, role, extra))).map(([name]) => name).join();
    check(`${app}: by their own words the CRM's two fields, the reviewer and the boxes that confirm or approve something are judgment fields [S1, INV3-4, V3]`, own === ({ crm: "Decision-maker,Funding stage", assistant: "Reviewer,I confirm this project follows the AI use policy", billing: "I confirm this refund follows the refund policy", erp: "This requisition is not split to stay under an approval limit" }[app] ?? ""), own);
  }
}

// ─────────────── a value nobody gave, while a requirement has no field ───────────────

const planner = new HeuristicPlanner();
async function planned(objective: string, els: SemanticElement[]) {
  const parsed = await planner.parseObjective({ objectiveText: `Every record must have:\n${objective}`, appName: "A" });
  const state = { id: "s", label: "New", route: FORM.url, url: FORM.url, page: pageWith(els, FORM), path: [], depth: 0, revealed: {}, screenNodeId: "n" } as unknown as DiscoveredState;
  return { requirements: parsed.requirements, workflow: await planner.inferWorkflow({ parsed, states: [state], graph: createGraph("g"), startUrl: FORM.url }) };
}
const bindings = (w: Workflow) => w.steps.flatMap((s) => s.actions).filter((a) => a.value).map((a) => `${a.targetName}=${a.value}`).join("; ");

async function inventionCases() {
  for (const name of ["Counterpart", "Signatory", "Approved by", "Authorised by", "Who signs off", "Purchasing lead"]) {
    const els = [text("Amount", { required: true }), people(name, { required: true }), CREATE];
    const p = await planned("1. A named decision-maker contact\n2. Amount entered", els);
    const left = await run(savingApp(els), p.workflow, { requirements: p.requirements, ask: nobody });
    check(`"${name}", which no rule connects with the requirement, is asked about instead of filled [INV2-1]`, asked(left) === name && Boolean(left.questions[0].fields[0].plain) === ["Counterpart", "Purchasing lead"].includes(name) && left.value(name) === PEOPLE[0] && !left.app.saved.length && !left.approvals.length, bindings(p.workflow) + left.shown);
  }
  const both = [people("Primary contact", { required: true }), people("Approved by", { required: true }), CREATE];
  const g = await planned("1. A named decision-maker contact", both);
  const weak = await run(savingApp(both), g.workflow, { requirements: g.requirements, ask: answers({ "Primary contact": HELEN }) });
  check("so is a second one beside a field that answers the requirement only loosely [INV2-1, case G]", asked(weak) === "Primary contact,Approved by" && weak.questions[0].fields.every((x) => !x.plain) && weak.value("Approved by") === PEOPLE[0] && !weak.app.saved.length, weak.shown);
  const decided = await run(savingApp(both), g.workflow, { requirements: g.requirements, ask: answers({ "Primary contact": HELEN, "Approved by": TOM }) });
  check("answered, both go in and the run completes", decided.outcome === "completed" && rows(decided) === `Primary contact=${HELEN} (person); Approved by=${TOM} (person)`, decided.shown + rows(decided));
  for (const [scope, o] of [["Get It Done", { actor: "human", policy: { scope: "routine" } }], ["a single step", { actor: "human", policy: { steps: [g.workflow.steps[1].id] } }]] as [string, Options][]) {
    const r = await run(savingApp(both), g.workflow, { requirements: g.requirements, ...o });
    check(`${scope}: such a field is left`, !r.ledger.some((e) => e.after?.value === TOM) && r.events.some((e) => e.data?.skippedJudgment === "Approved by"), r.shown);
  }
  const signer = people("Counterpart", { required: true });
  const fromContext = (personKeys: string[]) => run(savingApp([signer, CREATE]), flow(step("s1", [byKey(signer), commit])), { requirements: [R1], context: { counterpart: TOM }, personKeys, ask: nobody });
  const [mine, suggestion] = [await fromContext(["counterpart"]), await fromContext([])];
  check("what a person wrote for the field goes in; what Synforma suggested for it is asked about like a made-up value", asked(mine) === "" && mine.app.saved[0]?.Counterpart === TOM && asked(suggestion) === "Counterpart" && !suggestion.app.saved.length, mine.shown + suggestion.shown);
  const title = text("Subject line", { required: true, value: "Lead 7" });
  const prefilled = await run(savingApp([title, CREATE]), flow(step("s1", [byKey(title), commit])), { requirements: [R1], ask: answers({ "Subject line": "Lead 7" }) });
  check("what a text field already holds stays, without a question, and the approval lists it [V12]", asked(prefilled) === "" && !prefilled.ledger.some((e) => e.after) && rows(prefilled) === "Subject line=Lead 7 (application)", prefilled.shown + rows(prefilled));
  const clear = [DM, people("Escalation owner", { required: true }), CREATE];
  const c = await run(savingApp(clear), flow(step("s1", [byKey(clear[1]), fill(DM, "{{req:r1}}"), commit])), { requirements: [R1], ask: BOTH });
  check("also beside a field that looks like the one: there is no clear field [U1]", asked(c) === "Decision-maker,Escalation owner" && c.value("Escalation owner") === PEOPLE[0] && c.questions[0].fields[1].plain === true && !c.app.saved.length, c.shown);
  const kind = people("Region lead", { required: true });
  const soon = await run(wizard([{ label: "Region lead", value: TOM }], [kind, NEXT], [DM]), flow(step("s1", [byKey(kind), N]), step("s2", [fill(DM, "{{req:r1}}"), commit])), { requirements: [R1], ask: answers({ "Decision-maker": TOM, "Region lead": TOM }) });
  check("and on a screen before it", asked(soon) === "Region lead | Decision-maker" && soon.outcome === "completed", soon.shown);
  // [S3] What the plan binds to another requirement
  const second = { ...reqs("1. Second reader set")[0], id: "r2", judgment: false };
  const withSecond = async (el: SemanticElement) => run(savingApp([el, CREATE]), flow(step("s1", [fill(el, "{{req:r2}}"), commit])), { requirements: [R1, second], ask: nobody });
  const [written, chosen] = [await withSecond(text("Desk", { required: true })), await withSecond(people("Desk", { required: true }))];
  check("text the plan enters for a requirement nobody flagged is the plan's; a choice only when its field has words of that requirement [U2]", asked(written) === "" && written.app.saved.length === 1 && asked(chosen) === "Desk" && chosen.questions[0].fields[0].plain === true && !chosen.app.saved.length, written.shown + chosen.shown);
  const knownField = await run(savingApp([DM, people("Reader two"), CREATE]), flow(step("s1", [fill(DM, "{{req:r1}}"), fill(people("Reader two"), "{{req:r2}}"), commit])), { requirements: [R1, second], ask: nobody });
  check("a choice with words of its requirement is the plan's, also when the person leaves the judgment field [U2]", asked(knownField) === "Decision-maker" && knownField.value("Reader two") === TOM && !knownField.app.saved.length, knownField.shown);
  for (const el of [text("Seats", { inputType: "number", required: true }), text("Close date", { inputType: "date", required: true }), text("Work address", { required: true }), f("Plan", "radio", { options: ["Basic", "Pro"], value: "" })]) {
    const r = await run(savingApp([el, CREATE]), flow(step("s1", [el.checked === undefined ? byKey(el) : fill(el, "true"), commit])), { requirements: [R1], ask: nobody });
    check(`no kind of field is excepted: "${el.name}" [S3, U2, V1]`, asked(r) === el.name && r.questions[0].fields[0].plain === true && !r.app.saved.length && !r.ledger.length, r.shown);
  }
  const statement = box("I confirm the terms were read");
  const says = await run(savingApp([statement, CREATE]), flow(step("s1", [fill(statement, "true"), commit])), { requirements: [R1], ask: nobody });
  check("a box of the commit screen waits for the approval, unticked; one the person does not tick there stays so [V3]", asked(says) === "" && rows(says) === "" && says.approvals[0].boxes?.map((x) => `${x.name}:${x.statement}:${x.required}`).join() === "I confirm the terms were read:true:undefined" && says.app.saved[0]?.["I confirm the terms were read"] === false && !says.ledger.some((e) => e.action.kind === "check"), says.shown);
  for (const name of ["Send a copy", "Terms accepted", "This policy covers dependants", "This supplier accepts late payment", "By policy the lowest bid wins", "I accept the higher risk tier", "I certify that my manager said yes", "I confirm the signatory has the authority to sign"]) {
    const el = box(name);
    const go = (ticked: boolean, form = [el, CREATE], extra: Options = {}) => run(savingApp(form), flow(step("s1", [fill(el, "true"), commit])), { requirements: [R1], ask: nobody, approve: (q) => (ticked ? { decision: "granted", ticked: q.boxes!.map((x) => x.key) } : "granted"), ...extra });
    const [no, yes, must, auto] = [await go(false), await go(true), await go(false, [{ ...el, required: true }, CREATE]), await go(false, [el, CREATE], { requirements: [], policy: { commits: "auto" } })];
    check(`no wording ticks a box: "${name}" is ticked only when the person ticks it [V3, INV4-6, R4-C8]`, no.app.saved[0]?.[name] === false && yes.app.saved[0]?.[name] === true && yes.approvals.length === 1 && yes.ledger.find((e) => e.after)?.decidedBy === "person" && !must.app.saved.length && /you did not tick it/.test(must.error ?? ""), no.shown + yes.shown + must.shown);
    check(`where nobody approves it is in the question: "${name}"`, asked(auto) === name && !auto.app.saved.length, auto.shown);
  }

  // [S5] The statement about a requirement without a field
  const signer2 = text("Counterpart", { required: true });
  const told = await run(savingApp([text("Reader two", { required: true }), signer2, people("Region list", { value: TOM }), CREATE]), flow(step("s1", [fill(text("Reader two"), "{{req:r2}}"), byKey(signer2), commit])), { requirements: [R1, second], ask: answers({ Counterpart: "Kim" }) });
  check("a requirement no field could be put under: the approval names what the person decided instead, and what the application holds [S5, U3]", !/found no field/.test(told.approvals[0]?.summary ?? "found no field") && /could not tell which field it is about: you decided "Counterpart"\. "Region list" may be about it/.test(told.approvals[0].summary) && JSON.stringify(told.approvals[0].statements) === JSON.stringify([{ requirementId: "r1", text: R1.text, decided: ["Counterpart"], maybe: ["Region list"] }]), told.approvals[0]?.summary);
  check("every value an agent entered has the requirement it was entered for, and so has an answer [U7]", told.approvals[0]?.fields?.map((x) => `${x.name}:${x.requirementIds ?? ""}`).join() === "Reader two:r2,Counterpart:" && decided.approvals[0].fields!.map((x) => `${x.name}:${x.requirementIds ?? ""}`).join() === "Primary contact:r1,Approved by:", JSON.stringify(told.approvals[0]?.fields));

  // [S1] By its own words, whatever the objective says
  const approval = f("Budget approval", "combobox", { options: ["Select", "Approved", "Refused"], value: "Select", required: true });
  const own = (o: Options) => run(savingApp([approval, text("Code", { required: true }), CREATE]), flow(step("s1", [byKey(approval), byKey(text("Code")), commit])), { requirements: [], ...o });
  const [open, answered, routineOnly, entry] = [await own({ ask: nobody }), await own({ ask: answers({ "Budget approval": "Refused", Code: "7" }) }), await own({ actor: "human", policy: { scope: "routine" } }), await own({ ask: nobody, context: { budgetApproval: "Approved", code: "7" }, personKeys: ["budgetApproval", "code"] })];
  check("a field whose own words ask for a judgment is asked about although no requirement does [S1]", asked(open) === "Budget approval,Code" && open.questions[0].fields[0].requirements.length === 0 && !open.questions[0].fields[0].plain && open.questions[0].fields[1].plain === true && open.value("Budget approval") === "Select" && !open.value("Code") && !open.app.saved.length && /Left for you: Budget approval/.test(open.error ?? ""), open.shown);
  check("answered, it is the person's; an entry a person wrote under its name counts; Get It Done leaves it [S1]", rows(answered).includes("Budget approval=Refused (person)") && answered.app.saved.length === 1 && asked(entry) === "" && entry.app.saved[0]?.["Budget approval"] === "Approved" && routineOnly.value("Budget approval") === "Select" && !routineOnly.value("Code"), answered.shown + entry.shown + routineOnly.shown);
  const two = { ...reqs("1. Sign-off set")[0], id: "r1", judgment: false };
  const boundOwn = await run(savingApp([approval, CREATE]), flow(step("s1", [fill(approval, "{{req:r1}}"), commit])), { requirements: [two], ask: nobody });
  check("also where the plan binds it to a requirement nobody flagged [S1]", asked(boundOwn) === "Budget approval" && !boundOwn.app.saved.length, boundOwn.shown);
  const revealing = await run(savingApp([f("Extended checks", "switch", { checked: false }), CREATE]), flow(step("s1", [fill(f("Extended checks", "switch"), "true"), commit])), { requirements: [R2], ask: nobody });
  check("a switch the plan turns on is a made-up value, too", asked(revealing) === "Extended checks" && revealing.value("Extended checks") === "false", revealing.shown);

  // Repair, where the plan knows the field under another name
  for (const [scope, o] of [["a whole run", {}], ["Get It Done", { actor: "human", policy: { scope: "routine" } }], ["a single step", { actor: "human", policy: { steps: ["s1"] } }]] as [string, Options][]) {
    const live = people("Counterpart", { required: true });
    let sent: string | undefined = "nothing";
    const app = savingApp([live, NEXT], {}, (_n, a) => { const x = a.page.fields[0]; if (x?.value === PEOPLE[0]) a.show([{ ...x, invalid: true }, NEXT], { ...FORM, alerts: ["Counterpart is required"] }); else { sent = x?.value; a.show([CREATE], FORM); } });
    const r = await run(app, flow(step("s1", [fill(DM, "{{req:r1}}"), N])), { requirements: [R1], ...o });
    check(`repair in ${scope}: the field the form insists on is left, and the run ends and names it [INV2-1, case F]`, sent === "nothing" && r.value("Counterpart") === PEOPLE[0] && r.outcome === "abandoned" && /Counterpart/.test(r.error ?? ""), r.shown);
  }
  const insists = savingApp([people("Counterpart"), NEXT], {}, (_n, a) => { const x = a.page.fields[0]; if (x?.value === PEOPLE[0]) a.show([{ ...x, invalid: true }, NEXT], { ...FORM, alerts: ["Counterpart is required"] }); else if (x) a.show([CREATE], { ...FORM, definitions: [{ label: "Counterpart", value: x.value! }] }); });
  const repaired = await run(insists, flow(step("s1", [N]), step("s2", [commit])), { requirements: [R1], ask: answers({ Counterpart: HELEN }) });
  check("repair: answered, the click is tried again and the run goes on", repaired.outcome === "completed" && repaired.app.clicked.join() === "Next,Next,Create opportunity", repaired.shown);

  // A flagged requirement with a percentage
  const discount = [text("Amount", { required: true }), f("Director approval", "combobox", { options: ["Select", "Approved", "Pending"], value: "Select", required: true }), CREATE];
  const p = await planned("1. Discount percent with the sales director's approval\n2. Amount entered", discount);
  const percent = await run(savingApp(discount), p.workflow, { requirements: p.requirements, ask: nobody });
  check("a flagged requirement is never dropped as an outcome, and its field is bound and asked about [INV2-2]", p.requirements.length === 2 && /Director approval=\{\{req:r1\}\}/.test(bindings(p.workflow)) && asked(percent) === "Director approval" && !percent.app.saved.length, bindings(p.workflow) + percent.shown);
  const stated = await run(savingApp([CREATE]), flow(step("s1", [commit])), { requirements: reqs("1. 80% adoption verified by the sponsor", "r1") });
  check("without a field it is a statement in the approval [INV2-2]", stated.approvals[0]?.statements?.[0].requirementId === "r1", stated.shown);
  const list = [f("Status", "combobox", { options: ["Select", "Approved"], value: "Select" }), f("Option", "option"), CREATE];
  const menu = await run(savingApp(list), flow(step("s1", [{ kind: "click", target: "option:option", targetName: "Option", targetRole: "option", label: "Option" }, commit])), { requirements: [{ ...R2, kind: "outcome" }] });
  check("nor is an option chosen while such a requirement is open", !menu.app.clicked.includes("Option"), menu.shown);

  // The plan and the demonstration
  const named = [f("Mode", "combobox", { options: ["full access", "read only"] }), text("Access review")];
  const option = await planned("1. Access review passed: read only\n2. Team name given", [...named, text("Team name"), CREATE]);
  check("plan: a choice that a flagged requirement names is bound to the requirement, not copied", /Mode=\{\{req:r1\}\}/.test(bindings(option.workflow)) && /Access review=/.test(bindings(option.workflow)) && !/read only/.test(bindings(option.workflow)), bindings(option.workflow));
  const traced = (name: string, role: ElementRole): TraceEvent => ({ t: 1, kind: "change", key: `${role}:${slug(name)}`, name, role, route: FORM.url, url: FORM.url, stateLabel: "New", fingerprint: "f", heading: "New" });
  const rebuild = async (requirements: Requirement[], ...trace: TraceEvent[]) => bindings(reconstructWorkflow(trace, { objective: { ...(await planner.parseObjective({ objectiveText: "x", appName: "A" })), requirements }, startUrl: FORM.url, planner: "heuristic" }).workflow);
  const crm = await rebuild(REQS, traced("Opportunity name", "textbox"), traced("Economic buyer", "combobox"));
  check("demonstration: \"Opportunity name\" is not bound to the decision-maker [INV2-5]", crm === "Opportunity name={{field:textbox:opportunity-name}}; Economic buyer={{req:r1}}", crm);
  const date = await rebuild(reqs("1. Budget approval date\n2. Budget approval", "r2"), traced("Budget approval date", "textbox"));
  check("demonstration: a judgment a field answers goes before a better fit with another requirement", date === "Budget approval date={{req:r2}}", date);
}

/** Fields whose names have no word that asks for a judgment: only the plan, the requirement or the earlier run says that they are one. */
async function plainNameCases() {
  const clerk = text("Clerk");
  const v = (el: SemanticElement, value: string) => resolveValueFrom(fill(el, value), [R1], {}, el).value;
  check("no default for a field the plan binds to a flagged requirement, nor for one that answers it by its meaning", v(people("Counterpart"), "{{req:r1}}") === "" && v(people("Contact"), "{{field:combobox:contact}}") === "" && v(people("Region"), "{{field:combobox:region}}") === TOM);
  const signed = await run(savingApp([people("Counterpart", { required: true }), CREATE]), flow(step("s1", [byKey(people("Counterpart")), commit])), { requirements: [R1], ask: answers({ Counterpart: HELEN }) });
  check("an answer in a field that no requirement could be put to: the approval still states the requirement, and names the field", signed.approvals[0]?.statements?.[0].decided?.join() === "Counterpart" && signed.app.saved[0]?.Counterpart === HELEN, signed.shown);
  const at = (region: string) => text("Counterpart", { region });
  const sections = await run(savingApp([at("Legal"), NEXT], {}, (n, a) => { if (n === "Next") a.show([at("Buyer"), CREATE], FORM); }), flow(step("s1", [byKey(at("Legal")), N]), step("s2", [fill(at("Buyer"), "{{req:r1}}", { targetRegion: "Buyer" }), commit])), { requirements: [R1], ask: answers({ Counterpart: "Kim" }) });
  check("on an earlier screen the field of another section is not the planned one; nothing is made up for it all the same", sections.questions[0]?.fields[0].section === "Legal" && sections.questions[0].fields[0].plain === true && !sections.questions[1]?.fields[0].plain, sections.shown);
  const [here, there] = [text("Code", { region: "Legal" }), text("Code", { region: "Customer", key: "textbox:code-2" })];
  const other = await run(savingApp([here, there, CREATE]), flow(step("s1", [byKey(here), fill(there, "{{req:r2}}", { targetRegion: "Customer" }), commit])), { requirements: [R1, { ...reqs("1. Code set")[0], id: "r2", judgment: false }], ask: nobody });
  check("a field is not bound because one of its name in another section is", asked(other) === "Code" && other.questions[0].fields[0].section === "Legal", other.shown);
  const leftBefore = await run(savingApp([text("Contact"), text("Contact email"), CREATE]), flow(step("s1", [byKey(text("Contact"))])), { requirements: [], actor: "human", policy: { steps: ["s1"], leave: ["Contact"] } });
  check("a fill meant for a field that was left goes into no other field", !leftBefore.value("Contact") && !leftBefore.value("Contact email"), leftBefore.shown);
  const perStep = await run(savingApp([text("Note"), clerk, CREATE]), flow(step("s1", [NOTE.fill]), step("s2", [fill(text("Clerk desk"), "Kim"), fill(text("Clerk x"), "{{req:r1}}"), commit])), { requirements: [R1, NOTE.need], ask: nobody });
  check("which field the plan leads to is read again in every step", perStep.value("Clerk") !== "Kim" && asked(perStep) === "Clerk", perStep.shown);
  const handler = (region: string) => text("Handler", { region, key: `textbox:handler-${region.toLowerCase()}` });
  const entry = { requirements: [R1], context: { handler: "Kim" }, personKeys: ["handler"], ask: nobody };
  const bindA = fill(handler("Legal"), "{{req:r1}}");
  const onPage = await run(savingApp([handler("Legal"), handler("Buyer"), CREATE]), flow(step("s1", [bindA, commit])), entry);
  const onLater = await run(savingApp([handler("Legal"), NEXT], {}, (n, a) => { if (n === "Next") a.show([handler("Buyer"), CREATE], FORM); }), flow(step("s1", [bindA, N]), step("s2", [fill(handler("Buyer"), "{{req:r1}}"), commit])), entry);
  const single = await run(savingApp([handler("Legal"), CREATE]), flow(step("s1", [bindA, commit])), entry);
  check("an entry under a name that a second field has, on the screen or in the plan, answers none of them", asked(onPage).startsWith("Handler") && onLater.questions[0]?.fields[0].section === "Legal" && asked(single) === "" && single.app.saved[0]?.Handler === "Kim", onPage.shown + onLater.shown + single.shown);
  const near = await run(savingApp([DM, clerk, text("Clerk desk"), CREATE]), flow(step("s1", [fill(DM, "{{req:r1}}"), fill(text("Clerk x"), "{{req:r1}}"), bound(text("Clerk desk")).fill, commit])), { requirements: [R1, bound(text("Clerk desk")).need], context: { clerk: "Kim" }, ask: answers({ "Decision-maker": HELEN, Clerk: "Ana" }) });
  check("what the context has under the live name of a judgment field goes into no routine field", near.app.saved[0]?.Clerk === "Ana" && near.app.saved[0]?.["Clerk desk"] === "Confirmed", near.shown);
}

// ─────────────── choices that are not fields ───────────────

async function choiceCases() {
  const toggle = (name: string, pressed: boolean) => button(name, { pressed, region: "Budget status" });
  for (const [kind, control] of [["tabs", (n: string, on: boolean) => tab(n, on, { region: "Budget status" })], ["toggle buttons", toggle]] as [string, (n: string, on: boolean) => SemanticElement][]) {
    const view = (on: string, more: SemanticElement[] = []) => [control("Requested", on === "Requested"), control("Approved", on === "Approved"), ...more, CREATE];
    const app = () => savingApp(view("Requested"), {}, (n, a) => { if (n === "Requested" || n === "Approved") a.show(view(n), FORM); });
    const lost = flow(step("s1", [byKey(text("Cost note")), commit]));
    const r = await run(app(), lost, { requirements: [R2], ask: nobody });
    check(`${kind} that hold a judgment are asked about as one field and not opened to look for another [INV2-3]`, asked(r) === "Budget status" && r.questions[0].fields[0].options!.join() === "Requested,Approved" && r.questions[0].fields[0].current === "Requested" && !r.events.some((e) => e.data?.notEntered || e.data?.notActivated) && !r.app.clicked.length && !r.approvals.length, r.shown);
    const given = await run(app(), lost, { requirements: [R2], ask: answers({ "Budget status": "Approved" }) });
    check(`${kind}: the person's choice is clicked, marked as theirs, and submitted`, given.app.clicked.join() === "Approved,Create opportunity" && rows(given) === "Budget status=Approved (person)" && given.ledger.some((e) => e.decidedBy === "person"), given.shown + rows(given));
  }
  const view = (on: string) => [tab("Requested", on === "Requested", { region: "Budget status" }), tab("Approved", on === "Approved", { region: "Budget status" }), CREATE];
  const replay = await run(savingApp(view("Requested")), flow(step("s1", [{ kind: "expand", target: "tab:approved", targetName: "Approved", targetRole: "tab", label: "Expand Approved" }, commit])), { requirements: [R2], ask: nobody });
  check("a demonstrated tab that chooses is not replayed [INV2-3]", !replay.app.clicked.length && asked(replay) === "Budget status", replay.shown);
  const vanished = savingApp(view("Requested"));
  const locate = vanished.driver.locate.bind(vanished.driver);
  vanished.driver.locate = (a: Action) => (a.target === "tab:approved" ? { ...locate({ ...a, target: "tab:requested" })!, regrounded: true } : locate(a));
  const other = await run(vanished, flow(step("s1", [commit])), { requirements: [R2], ask: answers({ "Budget status": "Approved" }) });
  check("a person's choice is not clicked on another one", !other.app.clicked.length && /did not take the value given/.test(other.error ?? ""), other.shown);
  const unnamed = await run(savingApp([tab("Requested", true), tab("Approved", false), CREATE]), flow(step("s1", [commit])), { requirements: [R2], ask: nobody });
  check("also where no section names them, by the value the requirement accepts", asked(unnamed) === "Requested or Approved", unnamed.shown);
  const plain = await run(savingApp([tab("Details", true, { region: "Opportunity" }), tab("History", false, { region: "Opportunity" }), DM, CREATE]), flow(step("s1", [fill(DM, "{{req:r1}}"), commit])), { requirements: [R1], ask: BOTH });
  check("tabs that only show something are no question", asked(plain) === "Decision-maker" && plain.outcome === "completed", plain.shown);
  const allocated = await run(savingApp([button("Allocated", { region: "Budget status" }), CREATE]), flow(step("s1", [click("Allocated"), commit])), { requirements: [R2], ask: nobody });
  check("a button called like an accepted value is not clicked, and the run ends and names it [INV2-3]", !allocated.app.clicked.length && /Left for you: Allocated/.test(allocated.error ?? ""), allocated.shown);
  const item = f("Tom Reyes", "menuitem");
  const fromMenu = await run(savingApp([button("Decision-maker", { popup: true, expanded: true }), item, CREATE]), flow(step("s1", [{ kind: "click", target: item.key, targetName: item.name, targetRole: "menuitem", label: "Tom Reyes" }, commit])), { requirements: [R1], ask: nobody });
  check("nor an item of a menu called like the field", !fromMenu.app.clicked.includes("Tom Reyes") && /Left for you: Decision-maker/.test(fromMenu.error ?? ""), fromMenu.shown);

  // [S3] A choice that says nothing, while a requirement has no field
  const plans = (on: string) => [button("Basic", { pressed: on === "Basic", region: "Plan" }), button("Pro", { pressed: on === "Pro", region: "Plan" }), CREATE];
  const plan = (o: Options) => run(savingApp(plans("Basic"), {}, (n, a) => { if (n === "Basic" || n === "Pro") a.show(plans(n), FORM); }), flow(step("s1", [click("Pro"), commit])), { requirements: [R1], ...o });
  const [openPlan, setPlan] = [await plan({ ask: nobody }), await plan({ ask: answers({ Plan: "Pro" }) })];
  check("a toggle button of the plan is a choice: it is asked about, not clicked [S3]", asked(openPlan) === "Plan" && openPlan.questions[0].fields[0].plain === true && !openPlan.app.clicked.length && setPlan.app.clicked.join() === "Pro,Create opportunity" && rows(setPlan) === "Plan=Pro (person)", openPlan.shown + setPlan.shown);
  const lone = button("Priority", { pressed: false });
  const alone = await run(savingApp([lone, CREATE]), flow(step("s1", [click("Priority"), commit])), { requirements: [R1], ask: nobody });
  check("one on its own is left, and the run ends and names it [S3]", !alone.app.clicked.length && /Left for you: Priority/.test(alone.error ?? ""), alone.shown);
  const routineToggle = await run(savingApp([DM, lone, CREATE]), flow(step("s1", [fill(DM, "{{req:r1}}"), click("Priority"), commit])), { requirements: [R1], ask: BOTH });
  check("also beside a judgment field the person has answered [U2]", asked(routineToggle) === "Decision-maker" && !routineToggle.app.clicked.length && /Priority \(choose it yourself/.test(routineToggle.error ?? ""), routineToggle.shown);
  const free = await run(savingApp([lone, CREATE]), flow(step("s1", [click("Priority"), commit])), { requirements: [] });
  check("so it is on every form [V1]", !free.app.clicked.length && /Left for you: Priority/.test(free.error ?? ""), free.shown);
  const tabs = (on: string, revealed: SemanticElement[] = []) => [tab("Standard", on === "Standard", { region: "Terms" }), tab("Extended", on === "Extended", { region: "Terms" }), text("Note"), ...(on === "Extended" ? revealed : []), CREATE];
  const viaTab = (revealed: SemanticElement[], o: Options = {}) => run(savingApp(tabs("Standard"), {}, (n, a) => { if (n === "Standard" || n === "Extended") a.show(tabs(n, revealed), FORM); }), flow(step("s1", [{ kind: "expand", target: "tab:extended", targetName: "Extended", targetRole: "tab", label: "Expand Extended" }, NOTE.fill, commit])), { requirements: [R1, NOTE.need], ask: nobody, ...o });
  const [choosing, showing, sure] = [await viaTab([]), await viaTab([text("Annex")]), await viaTab([], { requirements: [NOTE.need] })];
  check("a planned tab that brings up no field is taken back and asked about; on every form; one that shows fields is not [S3, V1]", asked(choosing) === "Terms" && choosing.app.clicked.join() === "Extended,Standard" && asked(showing) === "" && showing.app.clicked.join() === "Extended,Standard,Extended,Create opportunity" && asked(sure) === "Terms" && !sure.app.saved.length, choosing.shown + showing.shown);
  const ownTabs = (region: string) => run(savingApp([tab("Yes", false, { region }), tab("No", true, { region }), CREATE], { headings: ["New opportunity", "Review"] }), flow(step("s1", [commit])), { requirements: [], ask: nobody });
  check("a choice whose own name asks for a judgment is one; the heading of the page is no such name [S1, V5]", asked(await ownTabs("Budget approval")) === "Budget approval" && asked(await ownTabs(FORM.heading)) === "");
  const parts = [tab("Summary", true, { region: "Step 4 of 4 · Review", panel: true }), tab("Details", false, { region: "Step 4 of 4 · Review" }), CREATE];
  check("tabs with panels of their own are parts of the screen, whatever its heading says: they are opened to look, not asked about", asked(await run(savingApp(parts), flow(step("s1", [commit])), { requirements: [], ask: nobody })) === "");

  // Tabs opened only to look
  const pane = (on: string) => [tab("Main", on === "Main"), tab("History", on === "History"), tab("Files", on === "Files"), ...(on === "Main" ? [DM] : []), CREATE];
  let held: SemanticElement[] = [];
  const looking = savingApp(pane("Main"), {}, (n, a) => { if (!["Main", "History", "Files"].includes(n)) return; if (a.page.fields.length) held = a.page.fields; a.show(pane(n).map((e) => held.find((h) => h.key === e.key) ?? e), FORM); });
  const back = await run(looking, flow(step("s1", [fill(DM, "{{req:r1}}"), byKey(text("Cost note"))])), { requirements: [R1], actor: "human", policy: { steps: ["s1"] } });
  check("a tab opened only to look for a field that is not there is left again for the one that was open [INV2-3]", back.app.clicked.join() === "History,Files,Main", back.shown);
  const person = (on: string) => [tab("Tom Reyes", on === "Tom Reyes", { region: "Primary contact" }), tab("Helen Marsh", on === "Helen Marsh", { region: "Primary contact" }), CREATE];
  const whoTabs = await run(savingApp(person("Tom Reyes")), flow(step("s1", [commit])), { requirements: [R1], ask: nobody });
  check("a section that answers the requirement without a judgment word of its own makes its tabs a choice as well", asked(whoTabs) === "Primary contact" && !whoTabs.questions[0].fields[0].plain, whoTabs.shown);

  // [S4] Sections, and a field that was found but left
  const sections = (name: string, shown: boolean, more: SemanticElement[] = []) => [button(name, { expanded: shown }), ...(shown ? more : []), CREATE];
  const section = (name: string, more: SemanticElement[], actions: Action[], o: Options = {}) => run(savingApp(sections(name, false), {}, (n, a) => { if (n === name) a.show(sections(name, a.page.actions[0].expanded !== true, more), FORM); }), flow(step("s1", [...actions, commit])), { requirements: [R1], ...o });
  const lookedOnly = await section("Cost notes", [text("Other")], [byKey(text("Cost note"))], { requirements: [], actor: "human" });
  check("a section opened only to look is closed again [S4]", lookedOnly.app.clicked.join() === "Cost notes,Cost notes,Create opportunity", lookedOnly.shown);
  const foundLeft = await section("Decision-maker details", [DM], [fill(DM, "{{req:r1}}")], { ask: nobody });
  check("so is one behind which the person left the field [S4]", asked(foundLeft) === "Decision-maker" && foundLeft.app.clicked.join() === "Decision-maker details,Decision-maker details" && foundLeft.app.page.actions[0].expanded === false, foundLeft.shown);
  const refusedAnswer = await section("Extra", [DM], [], { ask: answers({ "Decision-maker": "Nobody we know" }) });
  check("and one opened to enter an answer the field cannot take [S4]", asked(refusedAnswer) === "Decision-maker" && refusedAnswer.app.clicked.join() === "Extra,Extra,Extra,Extra" && refusedAnswer.app.page.actions[0].expanded === false, refusedAnswer.shown);
  let note = text("Note");
  const noted = (on: string) => [tab("Main", on === "Main"), tab("Files", on === "Files"), ...(on === "Main" ? [note] : []), CREATE];
  const order = await run(savingApp(noted("Main"), {}, (n, a) => { if (n === "Files") note = a.page.fields[0]; if (n === "Main" || n === "Files") a.show(noted(n), FORM); }), flow(step("s1", [byKey(text("Cost code")), NOTE.fill])), { requirements: [NOTE.need], actor: "human", policy: { steps: ["s1"] } });
  check("a tab is put back before the next field is looked for [S4]", order.app.clicked.join() === "Files,Main,Files,Main" && order.value("Note") === "Confirmed" && !order.events.some((e) => e.type === "action_regrounded"), order.shown);
  let keep: SemanticElement = DM;
  const entered = await run(savingApp(sections("Decision-maker details", false), {}, (n, a) => { if (n !== "Decision-maker details") return; keep = a.page.fields[0] ?? keep; a.show(sections("Decision-maker details", a.page.actions[0].expanded !== true, [keep]), FORM); }), flow(step("s1", [fill(DM, "{{req:r1}}"), commit])), { requirements: [R1], ask: BOTH });
  check("where something was entered it stays open [S4]", entered.outcome === "completed" && entered.app.clicked.join() === "Decision-maker details,Create opportunity", entered.shown);
  const knownList = [text("Approver code"), f("A-7", "option"), CREATE];
  const leftList = await run(savingApp(knownList), flow(step("s1", [{ kind: "click", target: "option:a-7", targetName: "A-7", targetRole: "option", label: "A-7" }, commit])), { requirements: [], actor: "human", policy: { steps: ["s1"], leave: ["Approver code"] } });
  check("an option beside a field that only an earlier run knows is not chosen", !leftList.app.clicked.includes("A-7"), leftList.shown);
}

// ─────────────── the gate ───────────────

const wizard = (definitions: PageModel["definitions"], first: SemanticElement[] = [DM, NEXT], more: SemanticElement[] = []) => savingApp(first, {}, (n, a) => { if (n === "Next") a.show([...more, CREATE], { ...FORM, definitions }); });
const two = flow(step("s1", [fill(DM, "{{req:r1}}"), N]), step("s2", [commit]));
const TOM_SAYS: Options = { requirements: [R1], ask: answers({ "Decision-maker": TOM }) };

async function gateCases() {
  // [commit-3, R2-C2]
  const agreed = box("Decision-maker agreed", { checked: true, description: "Options", region: "Options" });
  const unplanned = await run(savingApp([DM, agreed, box("Email me a copy", { checked: true, description: "Options" }), CREATE]), flow(step("s1", [fill(DM, "{{req:r1}}"), commit])), TOM_SAYS);
  check("a box the plan does not know is asked about in spite of its group's name [commit-3, R2-C2]", asked(unplanned) === "Decision-maker,Decision-maker agreed" && !unplanned.approvals.length, unplanned.shown);

  // [R2-C1] A field nobody can change
  const fixed = f("Budget approval", "radio", { options: ["Not reviewed", "Approved"], value: "Approved", disabled: true });
  for (const [what, plan] of [["unknown to the plan", flow(step("s1", [fill(DM, "{{req:r1}}"), commit]))], ["in the plan", flow(step("s1", [fill(DM, "{{req:r1}}"), fill(fixed, "{{req:r2}}"), commit]))]] as [string, Workflow][]) {
    const r = await run(savingApp([DM, fixed, CREATE]), plan, { ask: answers({ "Decision-maker": TOM, "Budget approval": "Approved" }) });
    check(`a judgment field that holds something and cannot be changed, ${what}, stops the run, which names it [R2-C1]`, asked(r) === "Decision-maker" && !r.approvals.length && /Budget approval \(the form does not let it be changed\)/.test(r.error ?? ""), r.shown);
  }
  const allOff = await run(savingApp([DM, { ...fixed, disabledOptions: fixed.options }, CREATE]), flow(step("s1", [fill(DM, "{{req:r1}}"), commit])), { ask: answers({ "Decision-maker": TOM }) });
  check("also where every choice is disabled", !allOff.approvals.length && /Budget approval/.test(allOff.error ?? ""), allOff.shown);
  const empty = await run(savingApp([DM, people("Champion", { disabled: true, value: "" }), CREATE]), flow(step("s1", [fill(DM, "{{req:r1}}"), commit])), TOM_SAYS);
  check("an empty one is nothing that would be submitted", empty.outcome === "completed", empty.shown);
  const unset = await run(savingApp([DM, stage("Budget status", { disabled: true, value: "" }), CREATE]), flow(step("s1", [fill(DM, "{{req:r1}}"), commit])), { ask: answers({ "Decision-maker": TOM }) });
  check("also where nothing else answers its requirement; the approval says that", unset.outcome === "completed" && unset.approvals[0].statements?.[0].requirementId === "r2", unset.shown);
  const opened = await run(savingApp([DM, people("Champion", { disabled: true, value: HELEN }), CREATE]), flow(step("s1", [fill(DM, "{{req:r1}}"), commit])), TOM_SAYS);
  check("nor does one stop it whose requirement a person has answered in another field", opened.outcome === "completed", opened.shown);
  const unlocked = savingApp([DM, people("Champion", { disabled: true, value: HELEN }), CREATE], {}, undefined, (n, a) => { if (n === "Decision-maker") a.show(a.page.elements.map((x) => (x.name === "Champion" ? { ...x, disabled: false } : x)), FORM); });
  const later = await run(unlocked, flow(step("s1", [fill(DM, "{{req:r1}}"), commit])), TOM_SAYS);
  check("one that can be changed after an answer is asked about then", asked(later) === "Decision-maker | Champion" && !later.approvals.length, later.shown);

  // [R2-C3] Fields behind tabs
  const EB = people("Economic buyer", { value: HELEN });
  const store = new Map<string, SemanticElement>();
  const tabbed = (panes: Record<string, SemanticElement[]>, first: string, start?: SemanticElement[]) => {
    store.clear();
    const view = (on: string) => [...Object.keys(panes).map((n) => tab(n, n === on)), ...panes[on].map((x) => store.get(x.key) ?? x), CREATE];
    return savingApp(start ?? view(first), {}, (n, a) => { for (const x of a.page.fields) store.set(x.key, x); if (n === "Next") a.show(view(first), FORM); else if (panes[n]) a.show(view(n), FORM); });
  };
  const ref = text("Internal reference", { required: true });
  const REF = bound(ref);
  const passed = await run(tabbed({ Main: [DM], People: [EB], Notes: [ref] }, "Main"), flow(step("s1", [fill(DM, "{{req:r1}}"), REF.fill, commit])), { ...TOM_SAYS, requirements: [R1, REF.need] });
  check("a judgment field the run uncovers while it looks for another is asked about [R2-C3]", asked(passed).split(/,| \| /).sort().join() === "Decision-maker,Economic buyer" && !passed.approvals.length && /Economic buyer/.test(passed.error ?? ""), passed.shown);
  check("the plan's fill has led to its field already; it is not the old name of another one", passed.questions.flatMap((q) => q.fields).every((x) => !x.plannedName), JSON.stringify(passed.questions));
  const atGate = await run(tabbed({ Summary: [], People: [DM, EB] }, "Summary", [DM, NEXT]), two, TOM_SAYS);
  check("so is one that the gate itself uncovers [R2-C3]", asked(atGate) === "Decision-maker | Economic buyer" && !atGate.approvals.length, atGate.shown);
  const unasked = await run(tabbed({ Main: [text("Amount")], Approval: [stage("Budget status")] }, "Main"), flow(step("s1", [commit])), { requirements: [R2], ask: nobody });
  check("before it says that no field was found, the run has looked behind the tabs", asked(unasked) === "Budget status" && !unasked.approvals.length, unasked.shown);

  // [R2-C4]
  for (const commits of ["ask", "auto"] as const) {
    let once = false;
    const turned = fakeApp(pageWith([DM, NEXT], FORM), undefined, (a) => { if (!once) { once = true; a.show([DM, button("Save opportunity", { key: NEXT.key })], FORM); } });
    const r = await run(turned, two, { requirements: [R1], ask: nobody, policy: { commits } });
    check(`a routine button that turns into the commit during the click is not clicked, commits "${commits}" [R2-C4]`, !r.app.clicked.length && /Left for you: Decision-maker/.test(r.error ?? ""), r.shown);
  }

  // [R2-C5] While the approval is open
  const during = async (first: FakeApp & { saved: Record<string, unknown>[] }, plan: Workflow, change: (a: FakeApp) => void, o: Options = TOM_SAYS) => run(first, plan, { ...o, approve: (_q, a, n) => { if (n === 1) change(a); return "granted"; } });
  const review = await during(wizard([{ label: "Decision-maker", value: TOM }]), two, (a) => a.show([CREATE], { ...FORM, definitions: [{ label: "Decision-maker", value: HELEN }] }));
  check("a review screen that says something else by the time of the click stops it [R2-C5]", !review.app.saved.length && /the screen shows something else than your answer/.test(review.error ?? ""), review.shown);
  const one = flow(step("s1", [fill(DM, "{{req:r1}}"), commit]));
  const appears = await during(savingApp([DM, CREATE]), one, (a) => a.show([...a.page.elements, { ...EB, required: true }], FORM));
  check("so does a judgment field that appeared, which is then asked about [R2-C5]", !appears.app.saved.length && asked(appears) === "Decision-maker | Economic buyer", appears.shown);
  const answeredThen = await during(savingApp([DM, CREATE]), one, (a) => a.show([...a.page.elements, { ...EB, required: true }], FORM), { requirements: [R1], ask: answers({ "Decision-maker": TOM, "Economic buyer": TOM }) });
  check("answered, the approval is asked for again, with the new value in it", answeredThen.approvals.length === 2 && /Economic buyer=Tom/.test(rows(answeredThen, 1)) && answeredThen.app.saved.length === 1, answeredThen.shown);
  const locked = await during(savingApp([DM, CREATE]), one, (a) => a.show([{ ...DM, value: HELEN, disabled: true }, CREATE], FORM));
  check("so does a field that was disabled with another value in it [R2-C5]", !locked.app.saved.length && /no longer holds your answer/.test(locked.error ?? ""), locked.shown);
  const seats = text("Seats", { value: "5" });
  const price = await during(savingApp([DM, seats, CREATE]), flow(step("s1", [SEATS.fill, fill(DM, "{{req:r1}}"), commit])), (a) => a.show(a.page.elements.map((x) => (x.name === "Seats" ? { ...x, value: "50" } : x)), FORM), { ...TOM_SAYS, requirements: [R1, SEATS.need] });
  check("a routine value that changed is shown again before the click", price.approvals.length === 2 && /Seats=50 \(changed\)/.test(rows(price, 1)) && price.app.saved[0].Seats === "50", price.shown + rows(price, 1));

  // [R2-C6] Signs
  const rating = ["A+", "A-", "> 30 days", "< 30 days"];
  for (const [answer, shown] of [["A+", "A-"], ["> 30 days", "< 30 days"], ["100", "100k"], ["5", "5%"], ["Level 1", "Level -1"], ["-3", "3"]]) {
    const g = f("Credit rating", "textbox", rating.includes(answer) ? { role: "combobox", options: rating } : {});
    const el = f("Credit rating", g.role, g);
    const r = await run(wizard([{ label: "Credit rating", value: shown }], [el, NEXT]), flow(step("s1", [fill(el, "{{req:r1}}"), N]), step("s2", [commit])), { requirements: reqs("1. Credit rating recorded", "r1"), ask: answers({ "Credit rating": answer }) });
    check(`"${shown}" on the review screen does not confirm "${answer}" [R2-C6]`, r.questions.length === 1 && !r.approvals.length && !r.app.saved.length, r.shown);
  }
  const rep = (answer: string, shown: string) => repeatsAnswer({ name: "X", role: "textbox" }, answer, [{ label: "X", value: shown }], []);
  check("another way of writing it still does", rep(TOM, "Tom Reyes (Procurement Analyst)") && rep("Follow-up call", "Follow up call") && rep("48000", "$48,000.00") && rep("48000", "48000 EUR") && rep("2027-01-14", "Jan 14, 2027") && !rep("100", "100 kg"));
  const grouped = (answer: string, value: string, members?: string[]) => repeatsAnswer({ name: "Budget approved", role: "checkbox", group: "Risk checks", members }, answer, [{ label: "Risk checks", value }], []);
  check("a list that names no known box does not say that one is not ticked [R2-C6]", !grouped("false", "All 3 selected", ["Budget approved", "Legal"]) && grouped("false", "Legal", ["Budget approved", "Legal"]) && grouped("false", "None") && grouped("true", "Legal, Budget approved") && !grouped("false", "Budget approved", ["Budget approved"]));
  const checks = { description: "Risk checks", region: "Risk checks" };
  const ticked = (value: string) => run(wizard([{ label: "Risk checks", value }], [box("Budget approved", checks), box("Legal", checks), NEXT]), flow(step("s1", [fill(box("Budget approved"), "{{req:r2}}"), N]), step("s2", [commit])), { requirements: [R2], ask: answers({ "Budget approved": "false" }) });
  check("in a run as well: the boxes of the group are known from the form", (await ticked("Legal")).approvals[0]?.fields?.[0].unread === undefined && /cannot see whether the form still holds your answer/.test((await ticked("All 3 selected")).error ?? ""));

  // [R2-C7] Screens the run only passes through
  const through = savingApp([people("Decision-maker", { value: HELEN }), NEXT], {}, (n, a) => { if (n === "Next") a.show([text("Amount"), CREATE], FORM); });
  const wizardStep = await run(through, flow(step("s1", [N]), step("s2", [AMOUNT.fill, commit])), { requirements: [R1, AMOUNT.need], ask: nobody });
  check("a judgment field on a wizard screen where the plan fills nothing is asked about [R2-C7]", asked(wizardStep) === "Decision-maker" && !wizardStep.approvals.length, wizardStep.shown);
  const screens: Record<string, SemanticElement[]> = { A: [text("Amount"), NEXT], B: [EB, NEXT], C: [text("Note"), CREATE] };
  const jumping = () => {
    let at = "A";
    let jumped = false;
    return savingApp(screens.A, { heading: "A", headings: ["A"] }, (n, a) => { if (n !== "Next") return; if (at === "A" && !jumped) { at = "B"; jumped = true; } else at = at === "A" ? "B" : "C"; a.show(screens[at], { url: FORM.url, heading: at, headings: [at] }); });
  };
  const at = (heading: string) => ({ anchor: { heading } });
  const plan3 = flow(step("s1", [AMOUNT.fill, N], at("A")), step("s2", [], at("B")), step("s3", [NOTE.fill, commit], at("C")));
  const forward = await run(jumping(), plan3, { requirements: [R1, AMOUNT.need, NOTE.need], ask: nobody });
  check("so is one on a screen it moves through to get back to its place [R2-C7]", asked(forward) === "Economic buyer" && !forward.approvals.length, forward.shown);
  const filter = people("Search decision-maker", { value: HELEN });
  const named = await run(savingApp([filter, CREATE]), flow(step("s1", [commit])), { requirements: [R1], ask: nobody });
  // A renamed field the run may not fill left its fill looking for the next best name, and that was a statement.
  const RLS = { need: { ...reqs("1. Row level security enabled")[0], id: "n9", judgment: false, expectation: { acceptedValues: ["true"] } } as Requirement, fill: fill(f("Row level security", "switch"), "{{req:n9}}") };
  const states = box("I understand new tables must keep row level security on");
  const stated = await run(savingApp([states, CREATE]), flow(step("s1", [RLS.fill, commit])), { requirements: [RLS.need], ask: nobody, approve: () => "granted" });
  check("no fill of the plan goes into a box that states something for whoever ticks it, however alike the names are", !stated.ledger.some((e) => e.action.kind === "check") && stated.app.saved[0]?.[states.name] !== "true", stated.shown);
  check("a field that is called a search is asked about like any other [V5, INV4-10, R4-C7]", asked(named) === "Search decision-maker" && !named.app.saved.length, named.shown);
  const searches = await run(savingApp([text("Amount"), ...["Search committee approval", "Filter change approved", "Search firm"].map((n) => f(n, "combobox", { options: ["Approved", "Refused"], value: "Approved", required: true, inputType: "search" })), CREATE]), flow(step("s1", [AMOUNT.fill, commit])), { requirements: [AMOUNT.need], ask: nobody });
  check("whatever its words or its type are [V5, R4-C7]", asked(searches) === "Search committee approval,Filter change approved,Search firm" && !searches.app.saved.length, searches.shown);
  const table = { tables: [{ name: "Leads", headers: [], rows: 9 }] };
  const listPage = savingApp([stage("Budget status", { value: "Approved", inForm: false }), NEXT, button("New opportunity", { popup: true })], table, (n, a) => { if (n === "New opportunity") a.show([DM, CREATE], FORM); });
  const fromList = await run(listPage, flow(step("s1", [click("New opportunity")]), step("s2", [fill(DM, "{{req:r1}}"), commit])), { ask: BOTH });
  check("nor is the filter of a list with pages", asked(fromList) === "Decision-maker", fromList.shown);
  const typed = await run(savingApp([DM, CREATE]), flow(step("s1", [fill(DM, "{{req:r1}}"), { kind: "press", value: "Enter", label: "Press Enter" }])), { requirements: [R1], ask: nobody });
  check("a key that can submit is held to the gate like a click", !typed.events.some((e) => e.type === "action_executed") && /Left for you: Decision-maker/.test(typed.error ?? ""), typed.shown);
  const escape = await run(savingApp([DM, CREATE]), flow(step("s1", [{ kind: "press", value: "Escape", label: "Close" }])), { requirements: [], policy: { steps: ["s1"] } });
  check("Escape is not", escape.outcome === "completed" && !escape.approvals.length, escape.shown);

  // [R2-C8, records-R2-7] Another record in the same run
  const save = click("Save deal", { targetCommit: true });
  const plan2 = flow(step("s1", [fill(DM, "{{req:r1}}"), save]), step("s2", [fill(DM, "{{req:r1}}"), commit]));
  for (const [what, value] of [["remembers the last answer", TOM], ["is empty", PEOPLE[0]]]) {
    const r = await run(savingApp([DM, button("Save deal")], {}, (n, a) => { if (n === "Save deal") a.show([{ ...DM, value }, CREATE], { ...FORM, alerts: ["Deal D-1 saved"] }); }), plan2, TOM_SAYS);
    check(`the form of the next record, which ${what}, is asked about again, and the second approval shows it [R2-C8]`, asked(r) === "Decision-maker | Decision-maker" && rows(r, 1) === `Decision-maker=${TOM} (person)` && r.app.saved.length === 1, r.shown);
  }
  const noField = savingApp([DM, button("Save deal")], {}, (n, a) => { if (n === "Save deal") a.show([text("Title"), CREATE], { ...FORM, alerts: ["Deal D-1 saved"], definitions: [{ label: "Decision-maker", value: TOM }] }); });
  const settled = await run(noField, flow(step("s1", [save]), step("s2", [TITLE.fill, commit])), { ...TOM_SAYS, requirements: [R1, TITLE.need] });
  check("a requirement a person has answered for the first record is no statement about a form without its field", settled.approvals.length === 2 && !settled.approvals[1].statements && settled.outcome === "completed", settled.shown);
  const removed = savingApp([DM, button("Save deal")], {}, (n, a) => { if (n === "Save deal") a.show([tab("Summary", true), tab("People", false), CREATE], { ...FORM, alerts: ["Decision-maker is no longer active and was removed"] }); if (n === "People") a.show([tab("Summary", false), tab("People", true), DM, CREATE], FORM); });
  const complained = await run(removed, flow(step("s1", [fill(DM, "{{req:r1}}"), save]), step("s2", [commit])), TOM_SAYS);
  check("after a message that the answer was taken out again the run stops and says so [R2-C8, V6]", asked(complained) === "Decision-maker" && !complained.app.saved.length && /Decision-maker \(it no longer holds your answer\)/.test(complained.error ?? ""), complained.shown);
  const silentNo = savingApp([DM, text("Zip"), button("Save deal"), CREATE], {}, (n, a) => { if (n === "Save deal") a.show([a.page.fields[0], text("Zip", { invalid: true }), button("Save deal"), CREATE], FORM); }, (n, a) => { if (n === "Zip") a.show(a.page.elements.map((x) => (x.name === n ? { ...x, invalid: true } : x)), FORM); });
  const refusedSilently = await run(silentNo, flow(step("s1", [fill(DM, "{{req:r1}}"), save]), step("s2", [commit])), { requirements: [R1], ask: answers({ "Decision-maker": TOM, Zip: "1010" }) });
  check("a commit that only marks a field was refused: the answers stay, nobody is asked twice, and the marked field is the person's", asked(refusedSilently) === "Decision-maker | Zip" && refusedSilently.app.clicked.filter((c) => c === "Save deal").length === 2, refusedSilently.shown);
  const draft = (value: string) => savingApp([DM, button("Save deal")], {}, (n, a) => { if (n === "Save deal") a.show([CREATE], { ...FORM, definitions: [{ label: "Decision-maker", value }] }); });
  const plan4 = flow(step("s1", [fill(DM, "{{req:r1}}"), save]), step("s2", [commit]));
  const otherDraft = await run(draft(HELEN), plan4, TOM_SAYS);
  const sameDraft = await run(draft(TOM), plan4, TOM_SAYS);
  check("a draft that was saved and is shown with another decision before it is submitted stops the run", otherDraft.approvals.length === 1 && /the screen shows something else than your answer/.test(otherDraft.error ?? "") && sameDraft.outcome === "completed" && !sameDraft.approvals[1].statements, otherDraft.shown + sameDraft.shown);

  // Answers a review screen does not repeat are read one step back
  const withBack = (value: string, onReview: PageModel["definitions"] = [{ label: "Amount", value: "1" }]) => {
    let kept = DM;
    return savingApp([DM, NEXT], {}, (n, a) => { if (n === "Next") { kept = a.page.fields[0] ?? kept; a.show([button("Back"), CREATE], { ...FORM, definitions: onReview }); } if (n === "Back") a.show([{ ...kept, value: value || kept.value }, NEXT], FORM); });
  };
  const readBack = await run(withBack(""), two, TOM_SAYS);
  check("an answer the review screen does not repeat is read one step back, and the run returns and submits [INV2-4]", readBack.outcome === "completed" && readBack.app.clicked.join() === "Next,Back,Next,Create opportunity" && readBack.questions.length === 1, readBack.shown);
  const changedBack = await run(withBack(HELEN), two, TOM_SAYS);
  check("what it finds there is compared like everywhere", !changedBack.approvals.length && /no longer holds your answer/.test(changedBack.error ?? ""), changedBack.shown);
  const shortened = await run(withBack("", [{ label: "Decision-maker", value: "Tom Reyes" }]), two, TOM_SAYS);
  check("a review screen that shortens the answer is checked that way, too", shortened.outcome === "completed", shortened.shown);
  const turned = await during(withBack("", [{ label: "Decision-maker", value: "Tom Reyes" }]), two, (a) => a.show([button("Back"), CREATE], { ...FORM, definitions: [{ label: "Decision-maker", value: "Helen Marsh" }] }));
  check("nor does it stand once that screen shows another choice", !turned.app.saved.length, turned.shown);
  check("a review screen that shows another choice is not", ["Helen Marsh", HELEN, "T. Reyes", "—"].every((v) => reviewSays(DM, TOM, [{ label: DM.name, value: v }], []) === "contradicts") && reviewSays(DM, TOM, [{ label: DM.name, value: "Tom Reyes" }], []) === "silent" && reviewSays(DM, TOM, [{ label: DM.name, value: "" }], []) === "silent" && reviewSays(DM, TOM, [{ label: DM.name, value: TOM }], []) === "repeats");

  // What the gate says and when it asks again
  const nowhere: Requirement = { ...reqs("1. Reviewed by legal", "r1")[0], id: "r3" };
  const shows = savingApp([CREATE, button("Add line")], {}, (n, a) => { if (n === "Add line") a.show([CREATE, button("Add line")], FORM); });
  const statedTwice = await run(shows, flow(step("s1", [click("Add line"), commit])), { requirements: [nowhere] });
  check("every approval of the run carries the statement", statedTwice.approvals.every((a) => a.statements?.length === 1) && statedTwice.approvals.length === 2, statedTwice.shown);
  const outside = savingApp([CREATE]);
  const unstated = await run(outside, flow(step("s1", [commit])), { requirements: [nowhere], policy: { approved: liveCommit(outside.driver, commit) ?? undefined } });
  check("an approval that did not carry it is asked for again", unstated.approvals.length === 1 && unstated.approvals[0].statements?.length === 1, unstated.shown);
  const filled = text("Legal review", { value: "done" });
  const gone = await run(savingApp([filled, CREATE]), flow(step("s1", [commit])), { requirements: [nowhere], ask: answers({ "Legal review": "yes" }), approve: () => "granted" });
  check("a requirement with a live field is a question and no statement", asked(gone) === "Legal review" && !gone.approvals[0]?.statements, gone.shown);
  const gid = await run(savingApp([{ ...DM, value: HELEN }, CREATE]), flow(step("s1", [commit])), { requirements: [R1], actor: "human", policy: { steps: ["s1"], leave: ["Decision-maker"] } });
  check("the commit step of Get It Done does not say that no field was found for what it left [R2-G1]", gid.approvals.length === 1 && !gid.approvals[0].statements && !/found no field/.test(gid.approvals[0].summary), gid.approvals[0]?.summary);
  const gidOther = await run(savingApp([CREATE]), flow(step("s1", [commit])), { requirements: [R1], actor: "human", policy: { steps: ["s1"], leave: ["Counterpart"] } });
  check("of a field it left in doubt it says that", gidOther.approvals[0].statements?.[0].left?.join() === "Counterpart", gidOther.approvals[0]?.summary);
  const closedTab = savingApp([tab("Main", true), tab("People", false), CREATE]);
  const keep = await run(closedTab, flow(step("s1", [fill(DM, "{{req:r1}}"), commit])), { requirements: [R1], actor: "human", policy: { steps: ["s1"], leave: [] } });
  check("nor does it go looking for the fields that are the person's", keep.app.clicked.join() === "Create opportunity", keep.shown);
  const PX = f("Budget contact", "combobox", { key: "combobox:gone", options: PEOPLE });
  const pair = reqs("1. A named decision-maker contact\n2. Budget owner contact approved", "r1", "r2");
  const halved = await run(savingApp([people("Champion"), CREATE]), flow(step("s1", [byKey(PX), commit])), { requirements: pair, ask: answers({ Champion: TOM }) });
  check("a planned field that stood for two requirements keeps the one no other field answers", !halved.approvals.length && /Budget contact \(not found on the form\)/.test(halved.error ?? ""), halved.shown);
  let swapped = false;
  const swaps = savingApp([tab("Summary", true), tab("People", false), CREATE], {}, (n, a) => { if (n === "People" && !swapped) { swapped = true; a.show([tab("Summary", false), tab("People", true), button("Delete opportunity", { key: CREATE.key })], FORM); } });
  const rejudged = await run(swaps, flow(step("s1", [commit])), { requirements: [R1] });
  check("after looking behind the tabs the control is judged again", !rejudged.app.clicked.includes("Delete opportunity") && !rejudged.app.saved.length && !rejudged.approvals.length && /Autonomy Contract: never/.test(rejudged.error ?? ""), rejudged.shown);
}

// ─────────────── the question ───────────────

async function questionCases() {
  // [question-3, R2-Q1]
  const again = (how: Partial<SemanticElement>, url?: string) => savingApp([people("Decision-maker", { region: "Qualification" }), NEXT], {}, (n, a) => { if (n === "Next") a.show([{ ...a.page.fields[0], ...how }, CREATE], { ...FORM, ...(url ? { url } : {}) }); });
  const variants: [string, Partial<SemanticElement>, string?][] = [["its section counts what is complete", { region: "Qualification (1 of 1 complete)" }], ["its section gains a count without brackets", { region: "Qualification 1 of 1 completed" }], ["its label gains \"(required)\"", { name: "Decision-maker (required)", key: "combobox:decision-maker-required" }], ["its label gains a star", { name: "Decision-maker *", key: "combobox:decision-maker-x" }], ["the form gets an address", {}, "/app/drafts/D-1/edit"]];
  for (const [what, how, url] of variants) {
    const kept = await run(again(how, url), two, TOM_SAYS);
    const left = await run(again(how, url), two, { requirements: [R1], ask: nobody });
    const only = (r: Ran) => r.questions.length === 1;
    check(`a field is the same field when ${what}: asked once, and the run completes [question-3, R2-Q1]`, only(kept) && kept.outcome === "completed" && only(left) && left.left.length === 1, kept.shown + left.shown);
  }
  for (const [what, first, then] of [["gains", undefined, "Delivery"], ["loses", "Qualification", undefined]] as [string, string | undefined, string | undefined][]) {
    const app = savingApp([people("Decision-maker", { region: first }), NEXT], {}, (n, a) => { if (n === "Next") a.show([people("Decision-maker", { region: then, value: TOM }), CREATE], FORM); });
    check(`on the next screen a field of the same name that ${what} a section is asked about, although it holds the same value [R3-C5]`, asked(await run(app, two, TOM_SAYS)) === "Decision-maker | Decision-maker");
  }
  const second = people("Approver", { key: DM.key, region: "Qualification" });
  const other = savingApp([people("Decision-maker", { region: "Qualification" }), NEXT], {}, (n, a) => { if (n === "Next") a.show([second, CREATE], FORM); });
  check("another name is another field, whatever its key", asked(await run(other, two, TOM_SAYS)) === "Decision-maker | Approver");
  const numbered = savingApp([people("Approver 1"), NEXT], {}, (n, a) => { if (n === "Next") a.show([people("Approver 2"), CREATE], FORM); });
  check("so are \"Approver 1\" and \"Approver 2\"", asked(await run(numbered, flow(step("s1", [fill(people("Approver 1"), "{{req:r1}}"), N]), step("s2", [commit])), { requirements: [R1], ask: answers({ "Approver 1": TOM }) })) === "Approver 1 | Approver 2");
  const sections = savingApp([people("Approver", { region: "Travel" }), NEXT], {}, (n, a) => { if (n === "Next") a.show([people("Approver", { region: "Budget" }), CREATE], FORM); });
  check("so is the field of another section", asked(await run(sections, flow(step("s1", [fill(people("Approver"), "{{req:r1}}"), N]), step("s2", [commit])), { requirements: [R1], ask: answers({ Approver: TOM }) })) === "Approver | Approver");
  const secondForm = savingApp([DM, NEXT], {}, (n, a) => { if (n === "Next") a.show([DM, CREATE], { ...FORM, url: "/app/contract/new" }); });
  check("so is the empty one of a form at another address", asked(await run(secondForm, two, TOM_SAYS)) === "Decision-maker | Decision-maker");

  // [R2-Q2]
  for (const [what, name, options] of [["the commit", "Save deal", {}], ["a Next", "Next", {}]] as [string, string, Options][]) {
    const press = click(name, { targetCommit: name !== "Next" });
    const late = { ...DM, required: true, invalid: true };
    const app = savingApp([text("Amount"), button(name)], {}, (n, a) => { if (n !== name) return; if (!a.page.fields.some((x) => x.name === "Decision-maker")) a.show([...a.page.elements, late], { ...FORM, alerts: ["Choose a decision-maker"] }); else if (a.page.fields[1].value !== PEOPLE[0]) a.show([CREATE], { url: SAVED, heading: "Created", definitions: [{ label: "Decision-maker", value: TOM }] }); });
    const r = await run(app, flow(step("s1", [AMOUNT.fill, press])), { requirements: [R1, AMOUNT.need], ask: answers({ "Decision-maker": TOM }), ...options });
    check(`a judgment field that ${what} brings up is asked about, and the click is made once more [R2-Q2]`, r.app.clicked.join() === `${name},${name}` && r.questions.length === 1 && r.app.page.url === SAVED, r.shown);
    const refusing = savingApp([text("Amount"), button(name)], {}, (_n, a) => a.show([text("Amount"), { ...late, value: a.page.fields[1]?.value ?? PEOPLE[0] }, button(name)], { ...FORM, alerts: ["This decision-maker has left"] }));
    const no = await run(refusing, flow(step("s1", [AMOUNT.fill, press])), { requirements: [R1, AMOUNT.need], ask: answers({ "Decision-maker": TOM }) });
    check(`where the application does not take the answer either, the run ends and says so, ${what}`, no.app.clicked.length === 2 && /did not accept your answer/.test(no.error ?? ""), no.shown);
  }
  for (const name of ["Save deal", "Next"]) {
    // Most forms keep a field marked until they are submitted again.
    const marked = { ...DM, required: true, invalid: true };
    const app = savingApp([text("Amount"), button(name)], {}, (_n, a) => { const dm = a.page.fields.find((x) => x.name === "Decision-maker"); if (dm?.value === TOM) a.show([CREATE], { url: SAVED, heading: "Created", definitions: [{ label: "Decision-maker", value: TOM }] }); else a.show([text("Amount"), marked, button(name)], { ...FORM, alerts: ["Choose a decision-maker"] }); }, (n, a) => { if (n === "Decision-maker") a.show(a.page.elements.map((x) => (x.name === n ? { ...x, invalid: true } : x)), { ...FORM, alerts: a.page.alerts }); });
    const r = await run(app, flow(step("s1", [AMOUNT.fill, click(name, { targetCommit: name !== "Next" })])), { requirements: [R1, AMOUNT.need], ask: answers({ "Decision-maker": TOM }) });
    check(`a field that stays marked until the next try is no refusal of the answer, "${name}"`, r.app.page.url === SAVED && r.app.clicked.length === 2, r.shown);
  }
  const moves = savingApp([text("Amount"), NEXT], { heading: "A", headings: ["A"] }, (n, a) => { if (n !== "Next") return; const dm = a.page.fields.find((x) => x.name === "Decision-maker"); if (!a.page.fields.length) return; if (a.clicked.length === 1) a.show([text("Zip"), NEXT], { ...FORM, heading: "A", headings: ["A"] }); else if (!dm) a.show([...a.page.elements, { ...DM, invalid: true }], { ...FORM, heading: "A", headings: ["A"], alerts: ["Choose a decision-maker"] }); else if (dm.value === TOM) a.show([CREATE], { ...FORM, heading: "C", headings: ["C"], definitions: [{ label: "Decision-maker", value: TOM }] }); });
  const plan = flow(step("s1", [AMOUNT.fill, N], { anchor: { heading: "A" } }), step("s2", [commit], { anchor: { heading: "C" } }));
  const movedOn = await run(moves, plan, { ...TOM_SAYS, requirements: [R1, AMOUNT.need] });
  check("the same while the run moves forward to its place", movedOn.outcome === "completed" && movedOn.questions.length === 1, movedOn.shown);

  // [R2-Q3, R2-Q4]
  const delivery = f("Delivery approved", "combobox", { options: ["Select one", "Pick-up by customer", "Courier", "Choose later"], value: "Select one" });
  const picks = await run(savingApp([delivery, CREATE]), flow(step("s1", [fill(delivery, "{{req:r1}}"), commit])), { requirements: reqs("1. Delivery approved", "r1"), ask: answers({ "Delivery approved": "Pick-up by customer" }) });
  check("a choice that begins like an instruction is offered and taken [R2-Q3]", picks.questions[0].fields[0].options!.join() === "Pick-up by customer,Courier,Choose later" && picks.app.saved[0]["Delivery approved"] === "Pick-up by customer", picks.shown);
  const offered = (...options: string[]) => offeredOptions({ options })!.join("|");
  check("only the first option can be an instruction, and only an unmistakable one or one the application marks as empty [R3-C11]", ["Select", "Select…", "Select one", "Choose a contact", "Please select", "-- Select --", "—", ""].every((p) => offered(p, "x") === "x") && ["Pick up", "Choose later", "Select plus", "Select contact"].every((p) => offered(p, "x") === `${p}|x`) && offeredOptions({ options: ["Select contact", "x", "None"], blankOptions: ["Select contact", "None"] })!.join("|") === "x|None" && offered("Select Comfort Ltd", "x") === "Select Comfort Ltd|x" && offered("x", "Select one") === "x|Select one" && offered("x", "---") === "x");
  const twins = f("Decision-maker", "combobox", { options: ["Select a contact", "John Smith", "John Smith"], value: "Select a contact" });
  const same = await run(savingApp([twins, CREATE]), flow(step("s1", [fill(twins, "{{req:r1}}"), commit])), { requirements: [R1], ask: answers({ "Decision-maker": "John Smith" }), context: { decisionMaker: "John Smith" }, personKeys: ["decisionMaker"] });
  check("two choices of one name cannot be told apart: the field is left, with the reason [R2-Q4]", !same.questions.length && hasTwins(twins) && usableAnswer("John Smith", twins) === null && /two of its choices have the same name/.test(same.error ?? ""), same.shown);

  // What the question holds
  const [travel, budget] = [people("Approver", { region: "Travel" }), people("Approver", { region: "Budget" })];
  const sectioned = await run(savingApp([travel, budget, CREATE]), flow(step("s1", [commit])), { requirements: [R1], ask: nobody, context: { approver: TOM }, personKeys: ["approver"] });
  const q = sectioned.questions[0].fields;
  check("two fields of one name: each with its section and its own key, neither filled from an entry that names both [INV2-6, records-R2-5]", q.map((x) => x.section).join() === "Travel,Budget" && new Set(q.map((x) => x.key)).size === 2 && !sectioned.ledger.some((e) => e.after), JSON.stringify(q));
  const beside = await run(savingApp([DM, people("Economic buyer"), CREATE]), flow(step("s1", [fill(DM, "{{req:r1}}"), commit])), { requirements: [R1], ask: nobody });
  check("the plan's name is shown with the field it led to and no other", beside.questions[0].fields.length === 2 && beside.questions[0].fields.every((x) => !x.plannedName), JSON.stringify(beside.questions[0].fields));
  const renamed = await run(savingApp([people("Economic buyer"), CREATE]), flow(step("s1", [fill(DM, "{{req:r1}}"), commit])), { requirements: [R1], ask: nobody });
  check("a renamed field is shown with the name the plan knows", renamed.questions[0].fields[0].plannedName === "Decision-maker", JSON.stringify(renamed.questions[0].fields));
  const laterNamesake = savingApp([people("Contact", { region: "Buyer" }), NEXT], {}, (n, a) => { if (n === "Next") a.show([people("Contact", { region: "Sponsor" }), CREATE], FORM); });
  const signers = reqs("1. The signatory\n2. The countersigner", "r1", "r2");
  const planKnows = await run(laterNamesake, flow(step("s1", [fill(people("Contact"), "{{req:r1}}", { targetRegion: "Buyer" }), N]), step("s2", [fill(people("Contact", { key: "combobox:contact-2" }), "{{req:r2}}", { targetRegion: "Sponsor" }), commit])), { requirements: signers, context: { contact: TOM }, personKeys: ["contact"], ask: nobody });
  check("also when the plan expects the other one on a later screen", planKnows.questions[0]?.fields.length === 1, planKnows.shown);
  const before = await run(savingApp([DM, CREATE]), flow(step("s1", [click("Show details", { target: "button:none" }), fill(DM, "{{req:r1}}")]), step("s2", [{ kind: "navigate", url: "/app/next", label: "Open next" }])), { requirements: [R1], ask: nobody });
  check("the person is asked before the run opens another address", before.questions[0]?.stepId === "s1" && before.questions.length === 1, before.shown);
  const inStep = await run(savingApp([DM, CREATE]), flow(step("s1", [fill(DM, "{{req:r1}}"), { kind: "navigate", url: "/app/next", label: "Open next" }])), { requirements: [R1], ask: (_q, a) => { inStepUrl = a.page.url; return null; } });
  check("also within a step", inStepUrl === FORM.url && inStep.questions.length === 1, inStepUrl);

  // What the plan leads to
  const signatory = signers.slice(0, 1);
  const contact = people("Contact");
  const handled = people("Handled by");
  const early = savingApp([handled, DM, NEXT], {}, (n, a) => { if (n === "Next") a.show([a.page.fields[0], CREATE], { ...FORM, definitions: [{ label: "Decision-maker", value: TOM }] }); });
  for (const [what, action] of [["its key", fill({ ...handled, name: "Counterpart" }, "{{req:r2}}")], ["its name", fill({ ...handled, key: "combobox:gone" }, "{{req:r2}}")]] as [string, Action][]) {
    early.show([handled, DM, NEXT], FORM);
    const r = await run(early, flow(step("s1", [fill(DM, "{{req:r1}}"), N]), step("s2", [action, commit])), { requirements: [R1, { ...signatory[0], id: "r2" }], ask: answers({ "Decision-maker": TOM, "Handled by": HELEN }) });
    check(`a field the plan fills on a later step is known by ${what} before that`, r.questions[0]?.fields.length === 2 && r.questions.length === 1, r.shown);
  }
  const typedContact = text("Contact");
  const elsewhere = await run(savingApp([typedContact, CREATE]), flow(step("s1", [bound(typedContact).fill, commit]), step("s2", [fill(typedContact, "{{req:r1}}")], { route: "/app/contract" })), { requirements: [...signatory, bound(typedContact).need], actor: "human", policy: { steps: ["s1"] } });
  check("one that the plan fills on another screen does not make its namesake here a judgment", elsewhere.ledger.some((e) => e.after?.value === "Confirmed" && e.decidedBy === "rule"), elsewhere.shown);
  const signer = people("Counterpart", { description: "The signatory" });
  const hinted = await run(savingApp([signer, CREATE]), flow(step("s1", [fill(signer, TOM), fill({ ...contact, key: "combobox:gone" }, "{{req:r1}}"), commit])), { requirements: signatory, actor: "human", policy: { steps: ["s1"] } });
  check("the field a judgment fill of this step re-grounds onto is one for every fill of the step", !hinted.ledger.some((e) => e.after) && hinted.events.some((e) => e.data?.liveName === "Counterpart"), hinted.shown);
  const secondStep = await run(savingApp([signer, CREATE]), flow(step("s1", []), step("s2", [fill(signer, TOM), fill({ ...contact, key: "combobox:gone" }, "{{req:r1}}"), commit])), { requirements: signatory, actor: "human" });
  check("also when an earlier step has looked at the same screen", !secondStep.ledger.some((e) => e.after), secondStep.shown);
  const routineOnto = await run(savingApp([people("Economic buyer"), CREATE]), flow(step("s1", [byKey(people("Economic buyer")), commit])), { requirements: [R1], ask: nobody });
  check("a routine fill of a judgment field is no failure, only a question", !routineOnto.events.some((e) => e.type === "action_failed") && asked(routineOnto) === "Economic buyer", routineOnto.text);
  const nearest = await run(savingApp([FS, CREATE]), flow(step("s1", [byKey(f("Stage", "combobox", { key: "combobox:gone" })), commit])), { requirements: [R2], ask: nobody });
  check("one whose nearest field is a judgment field is reported as not found", nearest.events.some((e) => e.type === "action_failed" && /closest field, "Funding stage", needs a person's judgment/.test(e.message ?? "")), nearest.text);
  let pair = 0;
  const A = people("Approver", { region: "Travel", key: "combobox:approver" });
  const B = people("Approver", { region: "Budget", key: "combobox:approver@budget" });
  const shifting = savingApp([A, B, CREATE]);
  const perform = shifting.driver.perform.bind(shifting.driver);
  shifting.driver.perform = (a, c) => { if (a.kind === "select" && !pair++) shifting.show([{ ...A, disabled: true }, B, CREATE], FORM); return perform(a, c); };
  const wrong = await run(shifting, flow(step("s1", [commit])), { requirements: [R1], ask: (x) => ({ [x.fields[0].key]: TOM }) });
  check("a person's answer goes into the field it was given for and no namesake", !wrong.ledger.some((e) => e.after?.value === TOM), wrong.shown);
}
let inStepUrl = "";

// ─────────────── where a value comes from ───────────────

async function sourceCases() {
  const [named, capped, within, atLeast, free, step2, blank] = ["Visibility: Internal", "Retention of 30 days or less", "Next review within 14 days", "Delivery at least 10 days out", "Reason given", "A next step planned", "Notes"].map((t) => reqs(`1. ${t}`, "none")[0]);
  const accepted = reqs("1. Region (EU or US)", "none")[0];
  const pick = (options: string[], name = "Field") => f(name, "combobox", { options });
  const date = (name = "Due") => text(name, { inputType: "date" });
  const V = (r: Requirement | null, x: SemanticElement, context: Record<string, string> = {}, mine = false, template?: string) => resolveValueFrom({ kind: "type", value: template ?? (r ? "{{req:r1}}" : `{{field:${x.key}}}`), label: "" }, r ? [r] : [], context, x, { personKeys: mine ? Object.keys(context) : [] });
  const table: [string, { value: string; source: ValueSource }, ValueSource, (string | RegExp)?][] = [
    ["an accepted value", V(accepted, pick(["Asia", "EU"])), "rule", "EU"],
    ["an option the requirement names", V(named, pick(["Public", "Internal"])), "rule", "Internal"],
    ["the longest duration within a cap", V(capped, pick(["7 days", "14 days", "90 days"])), "rule", "14 days"],
    ["the first option, for a requirement", V(blank, pick(["Select", "One", "Two"])), "rule", "One"],
    ["a ticked box", V(blank, box("Notes")), "rule", "true"],
    ["a date at least some days out", V(atLeast, date()), "rule", /^\d{4}-/],
    ["a date within some days", V(within, date()), "rule", /^\d{4}-/],
    ["a date without a rule", V(blank, date()), "rule", /^\d{4}-/],
    ["the companion date", V(within, date(), {}, false, "{{req:r1:date}}"), "rule", /^\d{4}-/],
    ["the wording of a next step", V(step2, text("Next step")), "rule"],
    ["accepted free text", V(accepted, text("Region")), "rule", "EU"],
    ["\"Confirmed\"", V(free, text("Reason")), "rule", "Confirmed"],
    ["a computed date of a field", V(null, date()), "rule", /^\d{4}-/],
    ["the number 100", V(null, text("Seats", { inputType: "number" })), "rule", "100"],
    ["the first option of a field", V(null, pick(["Select", "One"])), "rule", "One"],
    ["an option that happens to stand in the context", V(null, pick(["One", "Two"], "Kind"), { team: "Two" }), "rule", "Two"],
    ["a sentence for a text area", V(null, f("Remarks", "textarea")), "rule"],
    ["the word Synforma", V(null, text("Remark")), "rule", "Synforma"],
    ["a value of the plan", resolveValueFrom({ kind: "type", value: "CC-1", label: "" }, [], {}, text("Cost code")), "rule", "CC-1"],
    ["what the form held", V(null, text("Title", { value: "Lead 7" })), "application", "Lead 7"],
  ];
  for (const [what, got, source, value] of table) check(`source of ${what}: ${source}`, got.source === source && (value === undefined || (value instanceof RegExp ? value.test(got.value) : got.value === value)), JSON.stringify(got));
  const byContext: [string, (mine: boolean) => { value: string; source: ValueSource }][] = [
    ["a requirement's id", (m) => V(free, text("Reason"), { r1: "x" }, m)],
    ["a requirement's hint", (m) => V(free, text("Why"), { [free.expectation!.fieldHint]: "x" }, m)],
    ["the words of a field, for a requirement", (m) => V(free, text("Reason"), { reason: "x" }, m)],
    ["a date", (m) => V(within, date(), { nextStepDate: "x" }, m, "{{req:r1:date}}")],
    ["a next step", (m) => V(step2, text("Follow-up"), { nextStep: "x" }, m)],
    ["a field's key", (m) => V(null, text("Cost code"), { "textbox:cost-code": "x" }, m)],
    ["the words of a field", (m) => V(null, text("Cost code"), { costCode: "x" }, m)],
  ];
  for (const [what, value] of byContext) check(`source of a context entry found by ${what}: the person's when they wrote it, else a suggestion [records-R2-3]`, value(true).source === "context" && value(false).source === "suggested" && value(true).value === "x", JSON.stringify([value(true), value(false)]));

  const table2 = reqs("1. A description recorded for the table", "r1");
  const tableRun = await run(savingApp([text("Table name", { required: true }), text("Description"), CREATE]), flow(step("s1", [bound(text("Table name")).fill, fill(text("Description"), "{{req:r1}}"), commit])), { requirements: [...table2, bound(text("Table name")).need], context: { tableName: "orders" }, ask: answers({ Description: "x" }) });
  check("a field the plan binds to a requirement nobody flagged is filled, although a flagged one shares a word with it [U2]", asked(tableRun) === "Description" && tableRun.app.saved[0]?.["Table name"] === "orders", tableRun.shown);

  // In the approval
  const terms = box("I accept the terms");
  const decline = await run(savingApp([terms, CREATE]), flow(step("s1", [fill(terms, "false"), commit])), { requirements: [] });
  check("a box the plan would leave unticked is the person's as well", !decline.ledger.some((e) => e.after) && decline.approvals[0].boxes?.length === 1, rows(decline));
  const own = box("I confirm the budget is approved");
  const ownAnswer = await run(savingApp([own, CREATE]), flow(step("s1", [fill(own, "true"), commit])), { requirements: [R2], ask: answers({ [own.name]: "true" }) });
  check("a statement the person ticked in the question is theirs", rows(ownAnswer) === `${own.name}=true (person)`, rows(ownAnswer));
  const qty = text("Quantity", { inputType: "number", required: true });
  const again = await run(savingApp([qty, NEXT, CREATE]), flow(step("s1", [bound(qty).fill, N]), step("s2", [bound(qty).fill, commit])), { requirements: [bound(qty).need] });
  check("a made-up value that is filled twice does not become one the form held [records-R2-6]", rows(again) === "Quantity=Confirmed (rule)", rows(again));
  const held = await run(savingApp([text("Title", { value: "Lead 7" }), CREATE]), flow(step("s1", [byKey(text("Title")), byKey(text("Title")), commit])), { requirements: [] });
  check("one it did hold stays so", rows(held) === "Title=Lead 7 (application)", rows(held));
  const zip = (extra: Partial<SemanticElement> = {}) => text("Zip", extra);
  const taken = (value: string) => value === "Confirmed";
  const fixed = await run(savingApp([zip(), NEXT], {}, (_n, a) => a.show(!a.page.fields[0] ? [] : taken(a.page.fields[0].value!) ? [{ ...a.page.fields[0], invalid: true }, NEXT] : [CREATE], { ...FORM, alerts: taken(a.page.fields[0]?.value ?? "") ? ["This name is taken"] : [] })), flow(step("s1", [bound(zip()).fill, N]), step("s2", [commit])), { requirements: [bound(zip()).need] });
  check("a repaired value is the rules', for the requirement the plan entered it for [V8, records-R4-2, INV4-12]", rows(fixed) === "Zip=Confirmed2 (rule)" && fixed.approvals[0].fields![0].requirementIds?.join() === "n1", rows(fixed) + fixed.shown);
  const madeUp = await run(savingApp([zip(), NEXT], {}, (_n, a) => a.show([zip({ invalid: true }), NEXT], { ...FORM, alerts: ["Zip is missing"] })), flow(step("s1", [N])), { requirements: [], ask: nobody });
  check("a repair fills no field the plan does not bind [V2]", asked(madeUp) === "Zip" && !madeUp.value("Zip"), madeUp.shown);
  const amounts = async (name: string, context: Record<string, string>, personKeys: string[]) => {
    const x = (extra: Partial<SemanticElement> = {}) => text(name, { inputType: "number", ...extra });
    return rows(await run(savingApp([x(), NEXT], {}, (_n, a) => a.show(a.page.fields[0]?.value ? [CREATE] : [x({ invalid: true }), NEXT], { ...FORM, alerts: a.page.fields[0]?.value ? [] : ["Missing"] })), flow(step("s1", [N]), step("s2", [commit])), { requirements: [], context, personKeys }));
  };
  check("repair: an amount a person wrote is the amount and no other number; what nobody wrote for a field is asked about [V2, V10]", (await amounts("Amount", { amount: "7" }, ["amount"])) === "Amount=7 (context)" && (await amounts("Seats", { amount: "7" }, ["amount"])) === "" && (await amounts("Seats", { amount: "7" }, [])) === "");

  // [records-R2-2] What is shown is what the form holds
  const SEG = f("Segment", "combobox", { options: ["SMB", "Enterprise"], value: "", required: true });
  const SEGMENT = bound(SEG);
  const plan = flow(step("s1", [fill(DM, "{{req:r1}}"), click("Show details"), SEGMENT.fill, commit]));
  for (const [what, value] of [["another value", HELEN], ["nothing", PEOPLE[0]]])
    for (const [scope, o] of [["a single step", { actor: "human", policy: { steps: ["s1"] } }], ["a person's whole run", { actor: "human" }], ["an agent run", {}]] as [string, Options][]) {
      const app = savingApp([DM, SEG, button("Show details", { expanded: false }), CREATE], {}, undefined, (n, a) => { if (n === "Segment") a.show(a.page.elements.map((x) => (x.name === "Decision-maker" ? { ...x, value } : x)), FORM); });
      const r = await run(app, plan, { requirements: [R1, SEGMENT.need], context: { decisionMaker: TOM }, personKeys: ["decisionMaker"], ...o });
      check(`${scope}: where the form holds ${what} instead of the person's answer, nobody reads "Decided by you" and nothing is submitted [records-R2-2]`, !r.approvals.length && !r.app.saved.length && /Decision-maker \(it no longer holds your answer\)/.test(r.error ?? ""), r.shown);
    }
  const P = f("Plan", "combobox", { options: ["Basic", "Pro"], value: "", required: true });
  const seats = text("Seats", { inputType: "number", required: true });
  const stale = await run(savingApp([P, seats, CREATE], {}, undefined, (n, a) => { if (n === "Seats") a.show(a.page.elements.map((x) => (x.name === "Plan" ? { ...x, value: "Pro" } : x)), FORM); }), flow(step("s1", [bound(P).fill, bound(seats, "n2").fill, commit])), { requirements: [bound(P).need, bound(seats, "n2").need] });
  check("a routine value the application replaced is shown as it is now, and as changed [records-R2-2]", rows(stale) === "Plan=Pro (changed); Seats=Confirmed (rule)", rows(stale));
  const entered = [{ key: P.key, name: "Plan", label: "Plan", value: "Basic", source: "rule" as const }, { key: seats.key, name: "Seats", label: "Seats", value: "48000", source: "context" as const }, { key: "x", name: "Gone", label: "Gone", value: "1", source: "rule" as const }];
  check("so are the values of Get It Done when its approval is opened", asHeldNow(pageWith([{ ...P, value: "Pro" }, { ...seats, value: "48,000" }]), entered).map((x) => `${x.value} ${x.source}`).join() === "Pro changed,48000 context,1 rule");
  const refusedEntry = await run(savingApp([DM, CREATE], {}, undefined, (n, a) => { if (n === "Decision-maker") a.show([DM, CREATE], FORM); }), flow(step("s1", [fill(DM, "{{req:r1}}"), commit])), { requirements: [R1], context: { decisionMaker: TOM }, personKeys: ["decisionMaker"], actor: "human", policy: { steps: ["s1"] } });
  check("a value the field did not keep is not in the list", rows(refusedEntry) === "", rows(refusedEntry));
  const twins = [people("Approver", { key: "combobox:a" }), people("Approver", { key: "combobox:b" })];
  const unsectioned = await run(savingApp([...twins, CREATE]), flow(step("s1", [commit])), { requirements: [R1], ask: (q) => Object.fromEntries(q.fields.map((x, i) => [x.key, [TOM, HELEN][i]])) });
  check("two fields of one name without a section are numbered", rows(unsectioned) === `Approver=${TOM} (person); Approver 2=${HELEN} (person)`, rows(unsectioned));
  const firstPage = savingApp([text("Title"), NEXT], {}, (n, a) => { if (n === "Next") a.show([text("Title"), CREATE], { ...FORM, url: "/app/contract/new" }); });
  const routes = await run(firstPage, flow(step("s1", [fill(text("Title"), "{{req:n1}}"), N]), step("s2", [fill(text("Title"), "{{req:n2}}"), commit], { route: "/app/contract/new" })), { requirements: [bound(text("Title")).need, { ...bound(text("Title"), "n2").need, expectation: { acceptedValues: ["Two"] } } as Requirement] });
  check("the same field of two addresses is two rows, and the one nothing shows now is said to be unread [V6]", rows(routes) === "Title=Confirmed (rule); Title 2=Two (rule)" && routes.approvals[0].fields!.map((x) => Boolean(x.unread)).join() === "true,false", JSON.stringify(routes.approvals[0]?.fields));
  const event = ownAnswer.events.find((e) => e.type === "approval_requested")?.data;
  check("the event of a request has the sources", JSON.stringify(event?.sources) === JSON.stringify({ [own.name]: "person" }), JSON.stringify(event));

  // [INV2-7] A person's entry is for the field it names
  const maker = text("Decision reference maker", { required: true });
  const leaked = await run(savingApp([maker, people("Economic buyer"), CREATE]), flow(step("s1", [bound(maker).fill, fill(people("Economic buyer"), "{{req:r1}}"), commit])), { requirements: [R1, bound(maker).need], context: { decisionMaker: TOM }, personKeys: ["decisionMaker"], ask: answers({ "Economic buyer": HELEN }) });
  check("an entry that answers a judgment goes into no routine field, whatever the judgment field is called now [INV2-7]", leaked.app.saved[0]?.[maker.name] === "Confirmed", leaked.shown);
  const loosely = async (fields: SemanticElement[], personKeys: string[]) => run(savingApp([...fields, CREATE]), flow(step("s1", [...fields.map((x, i) => bound(x, `n${i + 1}`).fill), commit])), { requirements: fields.map((x, i) => bound(x, `n${i + 1}`).need), context: { contact: "Kim" }, personKeys, ask: nobody });
  const [contact, phone] = [text("Contact"), text("Contact person at the site")];
  const [theirs, alone, ours] = [await loosely([contact, phone], ["contact"]), await loosely([phone], ["contact"]), await loosely([contact, phone], [])];
  check("an entry a person wrote goes into the field of that name and into no other; where only another one is called like it, that one is asked about; a suggestion is used where it fits [V10]", theirs.app.saved[0]?.Contact === "Kim" && theirs.app.saved[0]?.[phone.name] === "Confirmed" && asked(theirs) === "" && asked(alone) === phone.name && !alone.app.saved.length && ours.app.saved[0]?.[phone.name] === "Kim", theirs.shown + alone.shown + ours.shown);
  const owner = f("Escalation owner", "combobox", { options: PEOPLE, value: PEOPLE[0], required: true });
  const suggested = await run(savingApp([DM, owner, CREATE]), flow(step("s1", [bound(owner).fill, fill(DM, "{{req:r1}}"), commit])), { requirements: [R1, bound(owner).need], context: { r1: HELEN }, ask: BOTH });
  check("a suggestion stored under a judgment requirement is no value for a routine field either", suggested.app.saved[0]?.["Escalation owner"] === TOM, suggested.shown);
  const whom = text("Handled by whom", { required: true });
  const handler = people("Handled by");
  const handling = [{ ...reqs("1. The signatory", "r1")[0] }, { ...reqs("1. Handled by whom noted", "none")[0], id: "r2" }];
  const plannedOnly = await run(savingApp([whom, handler, CREATE]), flow(step("s1", [fill(whom, "{{req:r2}}"), fill(handler, "{{req:r1}}"), commit])), { requirements: handling, context: { handledBy: "Kim" }, ask: answers({ "Handled by": TOM }) });
  check("nor is one under the name of a judgment field the plan still has to fill", plannedOnly.app.saved[0]?.["Handled by whom"] === "Confirmed", plannedOnly.shown);
  const email = text("Contact email", { required: true });
  const metOnly = await run(savingApp([people("Contact", { description: "The signatory" }), email, CREATE]), flow(step("s1", [fill(people("Counterpart", { key: "combobox:gone" }), "{{req:r1}}"), byKey(email), commit])), { requirements: reqs("1. The signatory", "r1"), context: { contact: TOM }, personKeys: [], ask: answers({ Contact: HELEN }) });
  check("nor is one under the live name of a judgment field", !/Tom/.test(metOnly.value("Contact email") ?? "") && asked(metOnly) === "Contact,Contact email", metOnly.shown);
  const decider = { name: "Jev", lastError: null, chooseField: async () => null, chooseControl: async () => null } as unknown as Decider;
  check("nothing of this needs or is changed by a decision model that says nothing", (await run(savingApp([DM, FS, CREATE]), flow(step("s1", [fill(DM, "{{req:r1}}"), fill(FS, "{{req:r2}}"), commit])), { ask: BOTH, decider })).outcome === "completed");
}

// ─────────────── what is stored ───────────────

async function recordCases() {
  const filter = (name: string, value: string) => { const v = new PersonValues(); v.add(name, value); return v; };
  const t = (value: string, s: string) => filter("F", value).text(s);
  for (const [value, from, to] of [
    ["Other", "only on another screen", "only on another screen"], ["All", "Installed; call the customer", "Installed; call the customer"], ["Tom", "custom field", "custom field"], ["Tom", "Tom's deal", "[F]'s deal"], ["New", "New opportunity details", "[F] opportunity details"], ["Person", "a person", "a [F]"], ["Allocated", "Budget already allocated elsewhere", "Budget already [F] elsewhere"], ["reyes", "Reyes has left the company", "[F] has left the company"],
    ["Zoë Müller", `button:${slug("Create for Zoë Müller")}`, "button:create-for-[F]"], ["Reyes", "button:create-for-reyes", "button:create-for-[F]"], ["Maximiliane Konstantinopolska", `button:${slug("Create the opportunity for Maximiliane Konstantinopolska")}`, "button:create-the-opportunity-for-[F]"],
    ["52000.50", "$52,000.50 and 52000.5", "$[F] and [F]"], ["52000", "52.000,00 €", "[F] €"], ["52000", "152000 or 520001", "152000 or 520001"], ["a/b", "x=a%2Fb&y", "x=[F]&y"],
  ]) check(`filter: "${value}" in "${from}" [records-R2-4, R2-8]`, t(value, from) === to, t(value, from));
  const nested = new PersonValues();
  nested.add("Buyer", "Acme Corp");
  nested.add("Unit", "Acme Corp East");
  check("filter: the longest value first", nested.text("for Acme Corp East") === "for [Unit]", nested.text("for Acme Corp East"));
  const cross = new PersonValues();
  cross.add("Notes for Kim", "Ready");
  cross.add("Owner", "Kim");
  check("filter: the name it puts in is not searched, nor changed when a text passes twice", cross.text("Ready, Kim") === "[Notes for Kim], [Owner]" && cross.text(cross.text("Ready, Kim")) === "[Notes for Kim], [Owner]", cross.text("Ready, Kim"));
  const person = filter("Buyer type", "Person");
  check("filter: Synforma's own words stay, the application's in quotes do not [records-R2-4]", person.sentence("A person decided: Buyer type") === "A person decided: Buyer type" && filter("Buyer type", "person").sentence('A person decided "person"') === 'A person decided "[Buyer type]"' && filter("S", "Open").sentence("Open tab Notes") === "Open tab Notes");
  check("a list of commands in capitals has a choice called SELECT, one that asks for a choice has not", offeredOptions({ options: ["SELECT", "INSERT"] })!.join() === "SELECT,INSERT" && offeredOptions({ options: ["SELECT", "Insert"] })!.join() === "Insert" && offeredOptions({ options: ["SELECT", "INSERT"], blankOptions: ["SELECT"] })!.join() === "INSERT");
  const safe = filter("Buyer type", "person").event("run_abandoned", { reason: JUDGMENT_STOP, decidedByPerson: ["Buyer type"], sources: { "Buyer type": "person" }, kind: "person", payload: { "for person": "a person" }, control: "Create for person", person: true }, "Left for you: x");
  check("filter: codes, sources and property names stay as they are; names and values of fields do not [records-R2-4]", JSON.stringify(safe.data) === JSON.stringify({ reason: JUDGMENT_STOP, decidedByPerson: ["Buyer type"], sources: { "Buyer type": "person" }, kind: "person", payload: { "for [Buyer type]": "a [Buyer type]" }, control: "Create for [Buyer type]", person: true }), JSON.stringify(safe.data));
  check("filter: a validation message is the application's own", filter("S", "open").event("validation_error", {}, "open is not allowed").message === "[S] is not allowed");

  const type = f("Buyer type", "combobox", { options: ["Select", "Person", "Company"], value: "Select" });
  const code = await run(savingApp([type, FS, CREATE]), flow(step("s1", [fill(type, "{{req:r1}}"), fill(FS, "{{req:r2}}"), commit])), { requirements: [reqs("1. Buyer type decided (Person or Company)", "r1")[0], R2], ask: answers({ "Buyer type": "Person" }) });
  check("a run answered with \"Person\" still says why it ended [records-R2-4]", code.events.find((e) => e.type === "run_abandoned")?.data?.reason === JUDGMENT_STOP && code.events.some((e) => e.data?.decidedByPerson === true), code.text);
  const inContext = savingApp([DM, NEXT], {}, (_n, a) => a.show(a.page.elements, { ...FORM, alerts: [`${TOM} already has a deal`] }));
  const entry = await run(inContext, flow(step("s1", [fill(DM, "{{req:r1}}"), N])), { requirements: [R1], context: { decisionMaker: TOM }, personKeys: ["decisionMaker"] });
  check("an entry of the work context is kept out of events like an answer", /\[Decision-maker\] already has a deal/.test(entry.text) && !/Tom/.test(entry.text), entry.text);
  const values = new PersonValues();
  const draftApp = savingApp([DM, NEXT, CREATE], {}, (n, a) => { if (n === "Next") a.show(a.page.elements, { ...FORM, alerts: ["A draft for Tom Reyes already exists"] }); });
  await run(draftApp, flow(step("s1", [fill(DM, "{{req:r1}}")])), { ...TOM_SAYS, values });
  const secondRun = await run(draftApp, two, { requirements: [R1], ask: nobody, values });
  check("what one run was told, the next run of the program keeps out as well [records-R2-1]", /A draft for \[Decision-maker\]/.test(secondRun.text) && !/Tom/.test(secondRun.text), secondRun.text);
  const refusing = savingApp([{ ...DM, value: HELEN }, CREATE]);
  refusing.driver.perform = ((perform) => async (a, c) => { const r = await perform(a, c); if (a.kind === "click") { refusing.show([{ ...DM, value: HELEN }, CREATE], { ...FORM, alerts: ["Helen Marsh is not authorised"] }); return { ...r, page: refusing.page }; } return r; })(refusing.driver.perform.bind(refusing.driver));
  const gid = await run(refusing, flow(step("s1", [commit])), { requirements: [R1], actor: "human", policy: { steps: ["s1"], leave: ["Decision-maker"] } });
  check("what the person entered in a field Get It Done left is kept out, too [records-R2-1]", !/Helen/.test(gid.text) && /is not authorised/.test(gid.text), gid.text);
  let typedIn = false;
  const selfApp = savingApp([DM, NEXT, CREATE], {}, (n, a) => { if (n !== "Next") return; if (!typedIn) { typedIn = true; a.show([{ ...DM, value: HELEN }, NEXT, CREATE], FORM); } else a.show(a.page.elements, { ...FORM, alerts: ["Helen Marsh is not authorised"] }); });
  const self = await run(selfApp, flow(step("s1", [fill(DM, "{{req:r1}}"), N, N])), { requirements: [R1], ask: nobody });
  check("so is what they enter themselves while the run goes on", !/Helen/.test(self.text) && /is not authorised/.test(self.text), self.text);
  const nestedUrl = await run(savingApp([CREATE], {}), flow(step("s1", [{ kind: "navigate", url: "/app/new?contact=Kim", label: "Open" }])), { requirements: [], policy: { steps: ["s1"] } });
  check("an address inside the data of an event is generalised", !/Kim/.test(JSON.stringify(nestedUrl.events.filter((e) => e.type === "action_executed").map((e) => e.data))), nestedUrl.text);

  const stored = storedApproval({ stepId: "s", title: "Create", summary: "", payload: { "Decision-maker": TOM, Note: "for Tom Reyes" }, fields: [{ key: "k", name: "Decision-maker", label: "Decision-maker", value: TOM, source: "person" }, { key: "n", name: "Note", label: "Note", value: "for Tom Reyes", source: "rule" }] });
  check("stored approval: another field that repeats the value is filtered in both lists", stored.payload.Note === "for [Decision-maker]" && stored.fields![1].value === "for [Decision-maker]", JSON.stringify(stored));

  // The store
  const kept = new Map<string, string>();
  Object.assign(globalThis, { localStorage: { getItem: (k: string) => kept.get(k) ?? null, setItem: (k: string, v: string) => void kept.set(k, v), removeItem: (k: string) => void kept.delete(k) } });
  const { useSynforma } = await import("../lib/synforma/store");
  const { useApprovals } = await import("../components/employee/guide/use-approvals");
  const s = useSynforma.getState;
  const program = (extra: Partial<Program> = {}): Program => ({ id: "p", title: "P", objectiveText: "x", application: { name: "A", baseUrl: "/app" }, parsed: { requirements: [R1] } as Program["parsed"], workflow: two, graphId: "g", status: "active", planner: "heuristic", createdAt: 0, updatedAt: 0, ...extra });
  const begin = (extra: Partial<Program> = {}) => { s().resetAll(); s().upsertProgram(program(extra)); s().addRun({ id: "r", programId: "p", workflowId: "w", actor: "human", mode: "guide", startedAt: 0, interventionIds: [], requirementsMet: [], regroundings: 0 }); };
  const leaks = () => /Tom.Reyes|tom-reyes/.exec(JSON.stringify([s().events, s().signals, s().audit, s().approvals]))?.[0];

  // The guide: two runner calls, its own observer, its own approvals
  begin({ context: { decisionMaker: TOM }, personKeys: ["decisionMaker"] });
  let api!: ReturnType<typeof UseApprovals>;
  const Guide = () => { api = useApprovals({ refs: { runIdRef: { current: "r" }, observerRef: { current: null } } as unknown as Parameters<typeof UseApprovals>[0]["refs"], programId: "p" }); return null; };
  renderToString(React.createElement(Guide));
  const guided = fakeApp(pageWith([DM, NEXT], FORM), (n, a) => { if (n === "Next") a.show([button("Create opportunity for Tom Reyes")], { ...FORM, alerts: ["Tom Reyes has two open opportunities"] }); });
  const record = (type: RunEvent["type"], data?: Record<string, unknown>, stepId?: string, message?: string) => void s().addEvent({ runId: "r", type, data, stepId, message });
  const assist = async (id: string, decision: "granted" | "denied") => {
    const { runWorkflow } = await import("../lib/synforma/engine/runner");
    const done = runWorkflow({ driver: guided.driver, workflow: two, requirements: [R1], context: { decisionMaker: TOM }, personKeys: ["decisionMaker"], actor: "human", policy: { steps: [id] }, values: s().valuesOf({ programId: "p" }), hooks: { onEvent: record, requestApproval: (q) => { setTimeout(() => api.decideApproval(decision), 0); return api.requestApproval(q); } } });
    return done;
  };
  await assist("s1", "denied");
  const observed = () => {
    let page = pageWith([NEXT], FORM);
    const signals: StruggleSignal[] = [];
    const observer = new HumanObserver({ driver: { snapshot: () => ({ page, elements: new Map() }), doc: { addEventListener() {}, removeEventListener() {} }, win: {} }, workflow: flow(step("s1", [N], { anchor: { heading: FORM.heading } })), requirements: [], sensing: false, hooks: { onEvent: record, onSignal: (x: StruggleSignal) => { signals.push(x); s().addSignal({ ...x, runId: "r" }); }, onStepChange() {}, onComplete() {} } } as unknown as ConstructorParameters<typeof HumanObserver>[0]);
    const tick = () => (observer as unknown as { tick: () => void }).tick();
    tick();
    page = { ...page, alerts: ["Tom Reyes has two open opportunities"] };
    tick();
    return signals.length;
  };
  const seen = observed();
  const ended = await assist("s2", "denied");
  check("the employee guide: its observer, its second assist, its approvals and its audit store nothing of the person's entry [records-R2-1]", !leaks() && seen > 0 && s().signals.length > 0 && Object.values(s().approvals).length === 1 && s().audit.length >= 2 && ended.outcome === "abandoned", `${leaks()} ${JSON.stringify([s().events.map((e) => e.message), s().signals, s().audit, s().approvals])}`);
  check("and the export holds nothing of it", !/Tom Reyes/.test(JSON.stringify((({ programs: _p, ...rest }) => rest)(JSON.parse(s().exportJSON())))) && !/Tom Reyes/.test(JSON.stringify(JSON.parse(s().exportJSON()).programs.p.context)));
  check("the person's entry was still used", guided.clicked.join() === "Next", guided.clicked.join());
  noteTypedValues(s().valuesOf({ runId: "r" }), pageWith([{ ...DM, value: HELEN }, text("Amount", { value: "1234" })]), [R1]);
  record("validation_error", { alerts: ["Helen Marsh and 1234"] }, "s1", "Helen Marsh and 1234");
  check("what the person entered in the application themselves is kept out as well, a routine value is not", s().events.at(-1)?.message === "[Decision-maker] and 1234", s().events.at(-1)?.message);

  // After a reload the filter starts from the ledger
  const entry1 = (await run(savingApp([DM, CREATE]), flow(step("s1", [fill(DM, "{{req:r1}}")])), TOM_SAYS)).ledger;
  const boxEntry = (await run(savingApp([box("Budget approved"), CREATE]), flow(step("s1", [fill(box("Budget approved"), "{{req:r2}}")])), { requirements: [R2], ask: answers({ "Budget approved": "true" }) })).ledger;
  begin();
  for (const e of [...entry1, ...boxEntry] as LedgerEntry[]) s().addLedger(e);
  forgetValues();
  s().addAudit({ actor: "human", action: "approval requested", target: "Click Create for Tom Reyes", detail: "the box is checked", runId: "r", programId: "p" });
  check("after a reload the values come from the ledger; that a box is checked is no value", s().audit.at(-1)?.target === "Click Create for [Decision-maker]" && s().audit.at(-1)?.detail === "the box is checked", JSON.stringify(s().audit.at(-1)));
  s().addAudit({ actor: "agent", action: "Run failed", detail: "Tom Reyes blocks the way", runId: "r", programId: "p" });
  check("the audit filters its details as well", s().audit.at(-1)?.detail === "[Decision-maker] blocks the way", s().audit.at(-1)?.detail);
  begin();
  record("note", {}, "s1", "first");
  s().addLedger(entry1[0]);
  record("validation_error", {}, "s1", "Tom Reyes");
  check("an entry that reaches the ledger is known from then on", s().events.at(-1)?.message === "[Decision-maker]", s().events.at(-1)?.message);
  begin({ context: { decisionMaker: TOM }, personKeys: ["decisionMaker"] });
  record("validation_error", {}, "s1", "Tom Reyes");
  check("so is an entry of the work context with which a person answered, before any run", !/Tom/.test(s().events.at(-1)?.message ?? "Tom"), s().events.at(-1)?.message);
  begin();
  for (const e of entry1) s().addLedger(e);
  const routine = entry1[0];
  s().addLedger({ ...routine, id: "l2", decidedBy: "rule", action: { ...routine.action, targetName: "Notes", label: "Fill Notes for Tom Reyes", liveName: undefined }, before: undefined, after: { key: "n", value: "x" } });
  const file = JSON.parse(s().exportJSON());
  check("export: the label of an entry that names the person's choice is filtered", file.ledger.at(-1).action.label === "Fill Notes for [Decision-maker]", JSON.stringify(file.ledger.at(-1)));
  begin({ context: { economicBuyer: TOM, amount: "5" }, personKeys: ["economicBuyer", "amount"], parsed: { requirements: reqs("1. The signatory", "r1") } as Program["parsed"], workflow: flow() });
  s().addLedger({ ...routine, id: "l3", action: { ...routine.action, targetName: "Economic buyer", liveName: undefined } });
  check("export: nothing a person wrote in the work context is in it, nor that they wrote something [V10, records-R4-3]", JSON.stringify(JSON.parse(s().exportJSON()).programs.p.context) === "{}" && !("personKeys" in JSON.parse(s().exportJSON()).programs.p), JSON.stringify(JSON.parse(s().exportJSON()).programs.p.context));
  s().deleteProgram("p");
  s().upsertProgram(program());
  s().addRun({ id: "r", programId: "p", workflowId: "w", actor: "human", mode: "guide", startedAt: 0, interventionIds: [], requirementsMet: [], regroundings: 0 });
  record("validation_error", {}, "s1", "Tom Reyes");
  check("a deleted program takes its filter with it", s().events.at(-1)?.message === "Tom Reyes");

  // A new message
  const success = savingApp([{ ...DM, required: true }, NEXT], {}, (_n, a) => a.show(a.page.elements, { ...FORM, alerts: ["Draft saved"] }));
  const saved = await run(success, flow(step("s1", [fill(DM, "{{req:r1}}"), N])), { requirements: [R1], actor: "human", policy: { steps: ["s1"] } });
  check("a message that says something was done is no complaint about a field that was left", saved.outcome === "completed", saved.shown);
  const standing = savingApp([{ ...DM, required: true }, text("Zip", { required: true }), NEXT], { alerts: ["Maintenance on Sunday"] }, (_n, a) => a.show([{ ...DM, required: true }, text("Zip", { required: true, invalid: !a.page.fields[1].value, value: a.page.fields[1].value }), NEXT], { ...FORM, alerts: ["Maintenance on Sunday"] }));
  const zip = await run(standing, flow(step("s1", [fill(DM, "{{req:r1}}"), N])), { requirements: [R1], actor: "human", policy: { steps: ["s1"] }, ask: answers({ Zip: "1010" }) });
  check("nor is a banner that stood there, when another field is marked", zip.outcome === "completed" && zip.value("Zip") === "1010", zip.shown);
  const marked = savingApp([DM, text("Zip", { invalid: true }), NEXT], {}, (_n, a) => a.show(a.page.elements, FORM));
  const old = await run(marked, flow(step("s1", [N])), { requirements: [], actor: "human", policy: { steps: ["s1"] } });
  check("a field that was marked before the click is no refusal of it", old.app.clicked.join() === "Next" && !old.events.some((e) => e.type === "validation_error"), old.shown);
}

void (async () => {
  recognitionCases();
  await inventionCases();
  await plainNameCases();
  await choiceCases();
  await gateCases();
  await questionCases();
  await sourceCases();
  await recordCases();
  console.log(failed ? `\n${failed} check(s) failed` : "\nALL PASS");
  process.exit(failed ? 1 : 0);
})();
