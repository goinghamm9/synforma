/**
 * The screens of a form and the gate in front of its commit, after a third review: every screen a run leaves is read,
 * however it leaves it; a review screen that says something else than an answer has the last word; two fields are not one;
 * an accepted record takes its answers with it. The ids in brackets are that review's findings. Run from the repository
 * root: npx tsx verify/judgment-screens.spec.ts
 */
import { holds, offeredOptions, usableAnswer } from "../lib/synforma/engine/judgment";
import type { Action, PageModel, SemanticElement } from "../lib/synforma/types";
import { fakeApp, pageWith } from "./fixtures/fake-app";
import { answers, bound, BOTH, box, button, byTabs, byWizard, click, commit, CREATE, DM, f, fill, flow, FORM, FS, HELEN, NEXT, nobody, people, PEOPLE, planned, R1, REQS, reqs, run, savingApp, screensApp, stage, step, TOM, type Options } from "./fixtures/judgment-form";

let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail && !ok ? ` — ${detail}` : ""}`);
  if (!ok) failed += 1;
};
type Ran = Awaited<ReturnType<typeof run>>;
const asked = (r: Ran) => r.questions.map((q) => q.fields.map((x) => x.name).join()).join(" | ");
const names = (r: Ran) => asked(r).split(/,| \| /).filter(Boolean).sort().join();
const rows = (r: Ran, n = 0) => (r.approvals[n]?.fields ?? []).map((x) => `${x.label}=${x.value} (${x.source})`).join("; ");
const text = (name: string, extra: Partial<SemanticElement> = {}) => f(name, "textbox", extra);
const tab = (name: string, expanded: boolean) => f(name, "tab", { expanded });
const expand = (name: string): Action => ({ kind: "expand", target: `tab:${name.toLowerCase()}`, targetName: name, targetRole: "tab", label: `Expand ${name}` });
const N = click("Next", { targetCommit: false });
const TOM_SAYS: Options = { requirements: [R1], ask: answers({ "Decision-maker": TOM }) };
const BA = people("Budget approver", { value: HELEN });
const AMOUNT = bound(text("Amount"), "n1");
const NOTE = bound(text("Delivery note"), "n2");
const TITLE = bound(text("Title"), "n3");
const everyone = (value: string): Options["ask"] => (q) => Object.fromEntries(q.fields.map((x) => [x.key, value]));

async function leavingCases() {
  const tabbed = (main: SemanticElement[], delivery: SemanticElement[]) => screensApp([{ els: [tab("Main", true), tab("Delivery", false), ...main, CREATE] }, { els: [tab("Main", false), tab("Delivery", true), ...delivery, CREATE] }], byTabs("Main", "Delivery"));
  // [R3-C1]
  const main = [text("Amount", { required: true }), BA];
  const p = await planned("1. Amount entered\n2. A named decision-maker contact", [tab("Main", true), tab("Delivery", false), ...main, { ...DM, required: true }, CREATE], { Delivery: [DM.key] });
  const actions = p.workflow.steps.flatMap((s) => s.actions).map((a) => a.kind).join();
  for (const given of [false, true]) {
    const r = await run(tabbed(main, [{ ...DM, required: true }]), p.workflow, { requirements: p.requirements, ask: answers({ "Decision-maker": TOM, ...(given ? { "Budget approver": TOM } : {}) }) });
    check(`the planner's own plan leaves a tab by an expand: the field nobody planned there is asked about${given ? "; answered, both are submitted" : ", and nothing is submitted without it"} [R3-C1 a]`, actions.includes("expand") && names(r) === "Budget approver,Decision-maker" && (given ? r.app.saved[0]?.["Budget approver"] === TOM : !r.app.saved.length && !r.approvals.length), actions + r.shown);
  }
  const plansIt = await run(tabbed([text("Amount"), BA], [DM]), flow(step("s1", [AMOUNT.fill, expand("Delivery"), fill(DM, "{{req:r1}}"), commit])), { requirements: [R1, AMOUNT.need], ask: nobody });
  check("the field on the tab it leaves is not taken for the one the plan fills behind the next tab", plansIt.questions.flatMap((q) => q.fields).find((x) => x.name === "Budget approver")?.plannedName === undefined && names(plansIt) === "Budget approver,Decision-maker", JSON.stringify(plansIt.questions));
  const both = await run(tabbed([text("Amount"), stage("Funding stage", { value: "Approved" })], [DM, f("Budget status", "combobox", { options: ["Unknown", "Approved"], value: "Unknown" })]), flow(step("s1", [AMOUNT.fill, expand("Delivery"), fill(DM, "{{req:r1}}"), fill(f("Budget status", "combobox"), "{{req:r2}}"), commit])), { requirements: [...REQS, AMOUNT.need], ask: answers({ "Decision-maker": TOM, "Budget status": "Approved" }) });
  check("so is a second field for the same requirement on the tab it leaves [R3-C1 c]", names(both) === "Budget status,Decision-maker,Funding stage" && !both.app.saved.length, both.shown);
  const looked = await run(tabbed([text("Amount"), BA], [text("Delivery note")]), flow(step("s1", [AMOUNT.fill, NOTE.fill, commit])), { requirements: [AMOUNT.need, NOTE.need], ask: nobody });
  check("also when the run leaves the tab to look for a routine field that has moved [R3-C1 d]", names(looked) === "Budget approver" && !looked.app.saved.length, looked.shown);
  const type = f("Customer type", "radio", { options: ["New", "Existing"], value: "" });
  const kind = bound(type, "n4");
  const advancing = screensApp([{ els: [BA, type, NEXT] }, { els: [DM, button("Back"), CREATE] }], byWizard, { onEntry: (n) => (n === "Customer type" ? 1 : undefined) });
  const jumped = await run(advancing, flow(step("s1", [kind.fill, fill(DM, "{{req:r1}}"), commit])), { requirements: [R1, kind.need], ask: answers({ "Decision-maker": TOM, "Budget approver": TOM }) });
  check("and when a fill moves the form on: the field is asked about, and entered one step back [R3-C1 e]", names(jumped) === "Budget approver,Decision-maker" && jumped.app.saved[0]?.["Budget approver"] === TOM, jumped.shown);
  const noWay = await run(screensApp([{ els: [BA, type] }, { els: [DM, CREATE] }], byWizard, { onEntry: (n) => (n === "Customer type" ? 1 : undefined) }), flow(step("s1", [kind.fill, fill(DM, "{{req:r1}}"), commit])), { requirements: [R1, kind.need], ask: answers({ "Decision-maker": TOM, "Budget approver": TOM }) });
  check("without a way back the run ends and names it", !noWay.app.saved.length && /Budget approver/.test(noWay.error ?? ""), noWay.shown);

  // [R3-C2]
  const table = { tables: [{ name: "Lines", headers: ["Item"], rows: 2 }] } as unknown as Partial<PageModel>;
  const wizard = (first: SemanticElement[], extra: Partial<PageModel> = {}) => screensApp([{ els: first, extra }, { els: [DM, CREATE] }], (n, at) => (n === "Review order" ? 1 : byWizard(n, at)));
  for (const [what, app, go] of [["holds a table", wizard([BA, NEXT], table), "Next"], ["is left by a button of another name", wizard([BA, button("Review order")]), "Review order"]] as const) {
    const r = await run(app, flow(step("s1", [click(go, { targetCommit: false })]), step("s2", [fill(DM, "{{req:r1}}"), commit])), TOM_SAYS);
    check(`a judgment field without a form around it on a wizard screen that ${what} is asked about [R3-C2]`, names(r).startsWith("Budget approver") && !r.app.saved.length && /Left for you: Budget approver/.test(r.error ?? ""), r.shown);
  }
  const onlyOne = await run(screensApp([{ els: [people("Decision-maker", { value: HELEN }), NEXT], extra: table }, { els: [text("Delivery note"), CREATE] }], byWizard), flow(step("s1", [N]), step("s2", [NOTE.fill, commit])), { requirements: [R1, NOTE.need], ask: nobody });
  check("also where it is the only one of its requirement: nobody approves the application's default as an open question [R3-C2]", asked(onlyOne) === "Decision-maker" && !onlyOne.approvals.length, onlyOne.shown);
  const passing = savingApp([people("Budget approver", { value: HELEN, inForm: false }), button("Open")], { ...table, url: "/app/leads", heading: "Leads" }, (n, a) => { if (n === "Open") a.show([DM, CREATE], FORM); });
  const filter = await run(passing, flow(step("s1", [click("Open", { targetCommit: false, evidence: "navigates", evidenceRoute: "/app/leads" })], { route: "/app/leads" }), step("s2", [fill(DM, "{{req:r1}}"), commit])), TOM_SAYS);
  check("a field of a list the run passes on the way to the form is not asked about, and named at the approval [R3-C2]", asked(filter) === "Decision-maker" && /Nobody decided in this run: "Budget approver" \("Helen Marsh/.test(filter.approvals.at(-1)?.summary ?? ""), filter.approvals.at(-1)?.summary + filter.shown);

  // [R3-C8]
  const TABS = ["One", "Two", "Three", "Four", "Five", "Six", "Seven"];
  const seven = (last: SemanticElement) => screensApp(TABS.map((_t, i) => ({ els: [...TABS.map((t, k) => tab(t, k === i)), i === 6 ? last : text(`F${i}`), CREATE] })), byTabs(...TABS));
  const first = bound(text("F0"), "n5");
  const deep = await run(seven(people("Decision-maker", { value: HELEN })), flow(step("s1", [first.fill, commit])), { requirements: [R1, first.need], ask: nobody });
  check("a requirement without a field is looked for behind every tab, also the seventh [R3-C8]", asked(deep) === "Decision-maker" && !deep.approvals.length, deep.shown);
  const deepToo = await run(screensApp([{ els: [tab("Main", true), tab("Delivery", false), DM, CREATE] }, { els: [tab("Main", false), tab("Delivery", true), BA, CREATE] }], byTabs("Main", "Delivery")), flow(step("s1", [fill(DM, "{{req:r1}}"), commit])), TOM_SAYS);
  check("and when every requirement has its field, the tabs nobody opened are looked behind all the same", names(deepToo) === "Budget approver,Decision-maker" && !deepToo.app.saved.length, deepToo.shown);

  // [R3-C12]
  const waived = f("Budget approval", "combobox", { options: ["Waived", "Needed"], value: "Waived", disabled: true });
  const fixed = await run(savingApp([DM, waived, CREATE]), flow(step("s1", [fill(DM, "{{req:r1}}"), commit])), TOM_SAYS);
  check("a judgment field nobody can change, which no requirement asks for, is named at the approval with what it holds [R3-C12]", fixed.app.saved.length === 1 && JSON.stringify(fixed.approvals[0].undecided) === JSON.stringify([{ name: "Budget approval", value: "Waived", why: "the form does not let it be changed" }]) && /"Budget approval" \("Waived", the form does not let it be changed\)/.test(fixed.approvals[0].summary), fixed.approvals[0]?.summary + fixed.shown);
  const readOnly = await run(savingApp([DM, text("Approved budget", { value: "10000", readOnly: true }), CREATE]), flow(step("s1", [fill(DM, "{{req:r1}}"), commit])), { requirements: [R1], ask: answers({ "Decision-maker": TOM, "Approved budget": "50000" }) });
  check("a field for reading only is not offered in the question [R3-C6]", asked(readOnly) === "Decision-maker" && readOnly.app.saved[0]?.["Approved budget"] === "10000", readOnly.shown);
  // Where nobody approves
  const spend = box("I confirm this spend was reviewed", { required: true });
  const auto = (given: Record<string, string>) => run(savingApp([DM, spend, CREATE]), flow(step("s1", [fill(DM, "{{req:r1}}"), fill(spend, "true"), commit])), { requirements: [R1], policy: { commits: "auto" }, ask: answers({ "Decision-maker": TOM, ...given }) });
  const [silent, said] = [await auto({}), await auto({ [spend.name]: "true" })];
  check("where nobody approves, nobody makes a statement by approving: the box is asked about", names(silent) === `Decision-maker,${spend.name}` && !silent.app.saved.length && said.app.saved[0]?.[spend.name] === true, silent.shown + said.shown);
}

// ─────────────── what the screen in front of the commit says ───────────────

async function reviewCases() {
  const review = (first: SemanticElement[], label: string, value: string) => screensApp([{ els: [...first, NEXT] }, { els: [button("Back"), CREATE], extra: { definitions: [{ label, value }] } }], byWizard);
  const plan = (...a: Action[]) => flow(step("s1", [...a, N]), step("s2", [commit]));
  for (const [what, app, o] of [
    ["another name in a text field", review([text("Decision-maker")], "Decision-maker", "Helen Marsh"), { requirements: [R1], ask: everyone("Tom Reyes") }],
    ["another number", review([text("Approved budget", { inputType: "number" })], "Approved budget", "€10,000"), { requirements: [], ask: everyone("50000") }],
    ["something that is no choice of the list", review([DM], "Decision-maker", "Not assigned"), { requirements: [R1], ask: everyone(TOM) }],
    ["\"No\" for a ticked box", review([box("Budget approved")], "Budget approved", "No"), { requirements: [], ask: everyone("true") }],
  ] as [string, ReturnType<typeof review>, Options][]) {
    const r = await run(app, plan(), o);
    check(`a review screen that shows ${what} has the last word: nothing is submitted [R3-C4]`, r.questions.length === 1 && !r.app.saved.length && !r.approvals.length && /the screen shows something else than your answer/.test(r.error ?? ""), r.shown);
  }
  const part = await run(review([DM], "Decision-maker", "Tom Reyes"), plan(fill(DM, "{{req:r1}}")), TOM_SAYS);
  check("one that shows a part of the answer says nothing against it: the field is read one step back", part.app.saved.length === 1 && part.app.clicked.join() === "Next,Back,Next,Create opportunity", part.shown);

  const key = box("Primary key approved");
  const column = bound(text("Column name"), "n6");
  const about = (value: string) => run(review([text("Column name"), key], key.name, value), flow(step("s1", [column.fill, N]), step("s2", [commit])), { requirements: [column.need], context: { columnName: "id_7" }, ask: everyone("true") });
  const [other, refused] = [await about("id_7"), await about("Refused")];
  check("under a ticked box the value of another field says what it is about and nothing against it; any other text does", other.app.saved.length === 1 && !refused.app.saved.length && /something else than your answer/.test(refused.error ?? ""), other.shown + refused.shown);

  // Two tabs in front of the commit: one repeats the answers of earlier screens, the other one has a field.
  const tabsAtEnd = screensApp([{ els: [DM, NEXT] }, { els: [tab("Summary", true), tab("Policies", false), button("Back"), CREATE], extra: { definitions: [{ label: "Decision-maker", value: TOM }] } }, { els: [tab("Summary", false), tab("Policies", true), FS, button("Back"), CREATE] }], (n, at) => ({ Next: 1, Back: 0, Summary: 1, Policies: 2 })[n] ?? at);
  const tabsPlan = flow(step("s1", [fill(DM, "{{req:r1}}"), N]), step("s2", [fill(FS, "{{req:r2}}"), commit]));
  const twoTabs = await run(tabsAtEnd, tabsPlan, { ask: BOTH });
  check("an answer a tab repeats is read there, and one in the field of another tab there", twoTabs.app.saved[0]?.["Funding stage"] === "Allocated" && !twoTabs.app.clicked.includes("Back"), twoTabs.shown);
  const stepsBack = screensApp([{ els: [DM, NEXT] }, { els: [tab("Summary", true), tab("Policies", false), button("Back"), CREATE] }, { els: [tab("Summary", false), tab("Policies", true), FS, button("Back"), CREATE] }], (n, at) => ({ Next: 1, Back: 0, Summary: 1, Policies: 2 })[n] ?? at);
  const both = await run(stepsBack, tabsPlan, { ask: BOTH });
  check("after the look one step back the answer behind the tab still counts as read", both.app.saved[0]?.["Funding stage"] === "Allocated" && both.app.clicked.includes("Back"), both.shown);
  const Q = reqs("1. Policy name and role reviewed", "r1");
  const [policy, role] = [text("Policy name"), text("Policy role")];
  const moved = screensApp([{ els: [text("Delivery note"), NEXT] }, { els: [tab("Summary", true), tab("Policies", false), button("Back"), CREATE] }, { els: [tab("Summary", false), tab("Policies", true), policy, role, button("Back"), CREATE] }], (n, at) => ({ Next: 1, Back: 0, Summary: 1, Policies: 2 })[n] ?? at);
  const expected = await run(moved, flow(step("s1", [NOTE.fill, fill(policy, "{{req:r1}}"), fill(role, "{{req:r1}}"), N]), step("s2", [commit])), { requirements: [...Q, NOTE.need], ask: everyone("given") });
  check("two fields of one requirement that the updated form shows on a later screen are found there, and none stays 'not yet reached'", expected.app.saved.length === 1 && asked(expected) === "Policy name,Policy role", expected.shown);

  // [R3-C10]
  const rebuilt = screensApp([{ els: [DM, NEXT] }, { els: [text("Delivery note"), button("Back"), CREATE] }], byWizard, { rebuilt: ["Delivery note"] });
  const kept = await run(rebuilt, flow(step("s1", [fill(DM, "{{req:r1}}"), N]), step("s2", [NOTE.fill, commit])), { requirements: [R1, NOTE.need], context: { deliveryNote: "Ring twice" }, ask: answers({ "Decision-maker": TOM }) });
  check("what the run's own look one step back empties it enters again, with its source [R3-C10]", kept.app.saved[0]?.["Delivery note"] === "Ring twice" && /Delivery note=Ring twice \(suggested\)/.test(rows(kept)), rows(kept) + kept.shown);
  const answer = await run(screensApp([{ els: [DM, NEXT] }, { els: [FS, button("Back"), CREATE] }], byWizard, { rebuilt: ["Funding stage"] }), flow(step("s1", [fill(DM, "{{req:r1}}"), N]), step("s2", [fill(FS, "{{req:r2}}"), commit])), { ask: BOTH });
  check("also another answer of the person's [R3-C10]", answer.app.saved[0]?.["Funding stage"] === "Allocated" && answer.questions.length === 2, answer.shown);
}

// ─────────────── one field, or two ───────────────

async function identityCases() {
  const pair = (one: SemanticElement, two: SemanticElement) => screensApp([{ els: [one, NEXT] }, { els: [two, button("Back"), CREATE] }], byWizard);
  const plan = flow(step("s1", [N]), step("s2", [commit]));
  for (const [what, one, two, value] of [
    ["numbered lists", people("Budget approver (1 of 2)"), people("Budget approver (2 of 2)", { value: TOM }), TOM],
    ["numbered lists, the second one empty", people("Budget approver (1 of 2)"), people("Budget approver (2 of 2)"), TOM],
    ["numbered boxes", box("Budget reviewed (1 of 2)"), box("Budget reviewed (2 of 2)"), "false"],
    ["lists of one name, the second in a section", people("Budget approver"), people("Budget approver", { region: "Delivery", key: "combobox:budget-approver@delivery", value: TOM }), TOM],
  ] as [string, SemanticElement, SemanticElement, string][]) {
    const r = await run(pair(one, two), plan, { requirements: [], ask: everyone(value) });
    const last = two.role === "checkbox" ? r.questions.length === 1 && r.approvals[0]?.boxes?.[0].name === two.name : r.questions.length === 2 && r.approvals[0]?.fields?.length === 2;
    check(`two fields are two: ${what} [R3-C5]`, last && r.app.saved.length === 1, r.shown);
    const leftSecond = await run(pair(one, two), plan, { requirements: [], ask: (q, a, n) => (n === 1 ? everyone(value)!(q, a, n) : null) });
    check(`and one that was never answered is not said to have lost an answer: ${what}`, (two.role === "checkbox" ? leftSecond.approvals[0].boxes?.length === 1 : !leftSecond.app.saved.length && leftSecond.questions.length === 2) && !/no longer holds/.test(leftSecond.error ?? ""), leftSecond.shown);
  }
}

// ─────────────── the next record ───────────────

async function recordCases() {
  const again = (alert: string | null, keeps: boolean, name = "Save and add another") => {
    const saved: Record<string, unknown>[] = [];
    const els = (a?: PageModel) => [keeps && a ? a.fields[0] : DM, text("Title"), button(name), CREATE];
    const app = fakeApp(pageWith(els(), FORM), (n, a) => {
      if (n !== name && n !== "Create opportunity") return;
      saved.push(Object.fromEntries(a.page.fields.map((x) => [x.name, x.value])));
      if (n === "Create opportunity") a.show([button("Edit")], { url: "/app/opportunities/O-2", heading: "O-2", definitions: [1, 2, 3].map((i) => ({ label: `L${i}`, value: "v" })) });
      else a.show(els(a.page), { ...FORM, ...(alert ? { alerts: [alert] } : {}) });
    });
    return Object.assign(app, { saved });
  };
  const inOneStep = flow(step("s1", [fill(DM, "{{req:r1}}"), TITLE.fill, click("Save and add another"), fill(text("Title"), "{{req:n3}}"), commit]));
  for (const [what, alert, keeps] of [["keeps the answer", "Opportunity created", true], ["is empty", "Opportunity created", false], ["says it in a word of its own", "Opportunity O-1 added", true], ["says that it is stored", "Record 1 stored", true], ["thanks for the order", "Order 1 placed. Thank you.", true], ["says something unclear", "Opportunity O-1 is on its way", true]] as [string, string, boolean][]) {
    const r = await run(again(alert, keeps), inOneStep, { requirements: [R1, TITLE.need], ask: answers({ "Decision-maker": TOM }) });
    check(`after "Save and add another" the form of the next record, which ${what}: the answer stands while the form holds it, and the next approval shows it; otherwise the run stops and says so [R3-C7, V6]`, keeps ? asked(r) === "Decision-maker" && r.app.saved.length === 2 && rows(r, 1).includes(`Decision-maker=${TOM} (person)`) : r.app.saved.length === 1 && /Decision-maker \(it no longer holds your answer\)/.test(r.error ?? ""), r.shown);
  }
  const twice = flow(step("s1", [fill(DM, "{{req:r1}}"), TITLE.fill, click("Save and add another"), fill(DM, "{{req:r1}}"), commit]));
  for (const keeps of [true, false]) {
    const r = await run(again("Opportunity created", keeps), twice, { requirements: [R1, TITLE.need], ask: answers({ "Decision-maker": TOM }) });
    check(`a field the plan fills once more is asked about once more, also when the form ${keeps ? "keeps the answer" : "is empty"} [R3-C7]`, asked(r) === "Decision-maker | Decision-maker" && r.app.saved.length === 2, r.shown);
  }
  const byEntry = await run(again("Opportunity created", false), twice, { requirements: [R1, TITLE.need], context: { decisionMaker: TOM }, personKeys: ["decisionMaker"], ask: answers({ "Decision-maker": HELEN }) });
  check("an entry of the work context stands for the first record only [INV3-11]", asked(byEntry) === "Decision-maker" && byEntry.app.saved.map((x) => x["Decision-maker"]).join() === `${TOM},${HELEN}`, byEntry.shown);
  // The next form has no field for the requirement.
  const thenTitle = (extra: Partial<PageModel>) => savingApp([DM, text("Amount"), button("Save deal")], {}, (n, a) => { if (n === "Save deal") a.show([text("Title"), CREATE], { ...FORM, alerts: ["Deal D-1 is on its way"], definitions: [{ label: "Decision-maker", value: TOM }], ...extra }); });
  const plan = (route: string) => flow(step("s1", [fill(DM, "{{req:r1}}"), AMOUNT.fill, click("Save deal", { targetCommit: true })]), step("s2", [TITLE.fill, commit], { route }));
  const needs = { requirements: [R1, AMOUNT.need, TITLE.need], ask: answers({ "Decision-maker": TOM }) };
  const [unclear, moved] = [await run(thenTitle({}), plan(FORM.url), needs), await run(thenTitle({ url: "/app/titles/new" }), plan("/app/titles/new"), needs)];
  check("what a saved screen held goes into the next approval: the answer the screen repeats, and as entered earlier and not visible what an agent entered [R3-C7, V6, X1]", unclear.approvals.length === 2 && !unclear.approvals[1].statements && unclear.approvals[1].fields!.map((x) => `${x.name}:${Boolean(x.unread)}`).join() === "Amount:true,Decision-maker:false,Title:false" && unclear.approvals[1].fields![0].on === FORM.heading, unclear.shown + JSON.stringify(unclear.approvals[1]?.fields));
  check("also at another address: nobody can tell whether it is the next screen of the form [INV4-2]", moved.approvals.length === 2 && !moved.approvals[1].statements && moved.approvals[1].fields!.map((x) => `${x.name}:${Boolean(x.unread)}`).join() === "Amount:true,Decision-maker:false,Title:false", rows(moved, 1) + moved.shown);
  for (const [what, extra, route] of [["the same address", {}, FORM.url], ["another address", { url: "/app/titles/new" }, "/app/titles/new"]] as [string, Partial<PageModel>, string][]) {
    const hidden = await run(thenTitle({ definitions: [], ...extra }), plan(route), needs);
    check(`where the next screen, at ${what}, shows nothing of a saved answer, the run ends in front of its commit [X1]`, hidden.approvals.length === 1 && !hidden.app.saved.length && /Decision-maker \(Synforma cannot see whether/.test(hidden.error ?? ""), hidden.shown);
  }
}

// ─────────────── clauses no spec held [R3-C13] ───────────────

async function clauseCases() {
  const list = { url: "/app/leads", heading: "Leads" };
  const table = { tables: [{ name: "Leads", headers: ["Name"], rows: 2 }] } as unknown as Partial<PageModel>;
  const passes = (extra: Partial<SemanticElement>) => savingApp([people("Budget approver", { value: HELEN, ...extra }), button("Open")], { ...table, ...list }, (n, a) => { if (n === "Open") a.show([DM, CREATE], FORM); });
  const route = flow(step("s1", [click("Open", { targetCommit: false, evidence: "navigates", evidenceRoute: "/app/leads" })], { route: "/app/leads" }), step("s2", [fill(DM, "{{req:r1}}"), commit]));
  for (const extra of [{ inForm: true }, { required: true }]) check(`1, 2: on a screen with a table a field that is ${Object.keys(extra)[0]} belongs to a form`, names(await run(passes(extra), route, TOM_SAYS)) === "Budget approver,Decision-maker");
  const press = await run(savingApp([DM, CREATE]), flow(step("s1", [fill(DM, "{{req:r1}}"), { kind: "press", value: "Escape", label: "Close" }]), step("s2", [commit])), TOM_SAYS);
  check("3: the person is asked before a key is pressed", press.questions[0]?.stepId === "s1" && press.ledger.findIndex((e) => e.decidedBy === "person") === 0, press.shown);
  const moved = savingApp([DM, button("Save deal")], {}, (n, a) => { if (n === "Save deal") a.show([{ ...DM, value: TOM }, CREATE], { ...FORM, url: "/app/contract/new", alerts: ["See the next page"] }); });
  const elsewhere = await run(moved, flow(step("s1", [fill(DM, "{{req:r1}}"), click("Save deal", { targetCommit: true })]), step("s2", [commit], { route: "/app/contract/new" })), TOM_SAYS);
  check("4: a field at another address is another one once the first was saved, whatever it holds", asked(elsewhere) === "Decision-maker | Decision-maker", elsewhere.shown);
  const wants = { ...DM, required: true, invalid: true };
  const terms = box("I accept the terms", { invalid: true });
  const late = savingApp([text("Amount"), button("Save deal")], {}, (_n, a) => a.show([...a.page.elements.filter((x) => x.name !== "Decision-maker"), wants, terms], { ...FORM, alerts: ["Choose a decision-maker"] }));
  const waits = await run(late, flow(step("s1", [AMOUNT.fill, click("Save deal", { targetCommit: true })])), { requirements: [R1, AMOUNT.need], ask: nobody });
  check("5: a refused commit that waits for a judgment field is not repaired around it", waits.app.clicked.length === 1 && waits.value(terms.name) === "false" && /Decision-maker/.test(waits.error ?? "") && !/Amount/.test(waits.error ?? ""), waits.shown);
  const at = (heading: string) => ({ heading, headings: [heading] });
  const jump = savingApp([text("Amount"), NEXT], at("A"), (n, a) => { if (n !== "Next") return; if (a.clicked.length === 1) a.show([text("Zip"), NEXT], { ...FORM, ...at("A") }); else a.show([text("Zip"), wants, NEXT], { ...FORM, ...at("A"), alerts: ["Choose a decision-maker"] }); });
  const forward = await run(jump, flow(step("s1", [AMOUNT.fill, N], { anchor: { heading: "A" } }), step("s2", [commit], { anchor: { heading: "C" } })), { requirements: [R1, AMOUNT.need], ask: nobody });
  check("6: the same while the run moves forward to its place", forward.outcome === "abandoned" && forward.app.clicked.length === 2 && /Decision-maker/.test(forward.error ?? ""), forward.shown);
  const closing = savingApp([DM, CREATE]);
  const off = await run(closing, flow(step("s1", [fill(DM, "{{req:r1}}"), commit])), { requirements: [R1], ask: (q, a) => { a.show([{ ...DM, disabled: true }, CREATE], FORM); return { [q.fields[0].key]: TOM }; } });
  check("7: an answer is not entered in a field that has been disabled since", !off.ledger.some((e) => e.after) && /does not let it be changed/.test(off.error ?? ""), off.shown);
  const halves = screensApp([{ els: [DM, NEXT] }, { els: [text("Delivery note"), button("Previous"), CREATE] }], (n, k) => (n === "Previous" ? k - 1 : byWizard(n, k)));
  check("8: the way back is taken under each of its names", (await run(halves, flow(step("s1", [fill(DM, "{{req:r1}}"), N]), step("s2", [NOTE.fill, commit])), { requirements: [R1, NOTE.need], ask: answers({ "Decision-maker": TOM }) })).app.clicked.join() === "Next,Previous,Next,Create opportunity");
  const fixed = f("Budget status", "combobox", { options: ["Unknown", "Approved"], value: "Approved", disabled: true });
  const half = await run(savingApp([people("Box 7", { required: true }), fixed, CREATE]), flow(step("s1", [commit])), { requirements: [REQS[1]], ask: everyone(TOM) });
  check("9: an answer in a field that no requirement could be put to settles none that a fixed field has", !half.approvals.length && /Budget status \(the form does not let it be changed\)/.test(half.error ?? ""), half.shown);
  const twoRounds = screensApp([{ els: [tab("Main", true), tab("People", false), text("Delivery note"), CREATE] }, { els: [tab("Main", false), tab("People", true), DM, CREATE] }], byTabs("Main", "People"));
  const changed = await run(twoRounds, flow(step("s1", [fill(DM, "{{req:r1}}"), expand("Main"), NOTE.fill, commit])), { requirements: [R1, NOTE.need], ask: answers({ "Decision-maker": TOM }), approve: (_q, a, n) => {
    if (n > 1) return "denied";
    // Meanwhile the application changes the field behind the tab, and the button is another one.
    twoRounds.change(DM.key, { value: HELEN });
    a.show([tab("Main", true), tab("People", false), text("Delivery note", { value: "Confirmed" }), button("Create opportunity now")], FORM);
    return "granted";
  } });
  check("10: an answer that was read behind a tab is read there again for the next request", !changed.app.saved.length && /no longer holds/.test(changed.error ?? ""), changed.shown);
  const twice = await run(savingApp([people("Economic buyer"), CREATE]), flow(step("s1", [fill(text("Zzz"), "{{req:r1}}"), commit])), TOM_SAYS);
  check("11: a planned field under a name nobody finds is the one that takes its requirement", asked(twice) === "Economic buyer" && !/Zzz/.test(twice.error ?? ""), twice.shown);
  const ac = new AbortController();
  const stopped = savingApp([DM, CREATE]);
  const perform = stopped.driver.perform.bind(stopped.driver);
  stopped.driver.perform = (a, c) => perform(a, c && ((live) => { if (a.kind === "click") ac.abort(); return c(live); }));
  const halted = await run(stopped, flow(step("s1", [fill(DM, "{{req:r1}}"), commit])), { ...TOM_SAYS, signal: ac.signal }).then((r) => r.error ?? r.outcome, (e: Error) => e.message);
  check("13: Stop in the last moment keeps the click from being made", !stopped.saved.length, halted);
  const gone = await run(savingApp([DM, { ...fixed, name: "Budget approval" }, CREATE]), flow(step("s1", [fill(DM, "{{req:r1}}")])), { ...TOM_SAYS, policy: { steps: ["s1"] } });
  check("14: what nobody can change is not left for anybody", !gone.leftForYou, gone.shown);
  const choice = ["Requested", "Approved"].map((n, i) => f(n, "tab", { region: "Budget status", expanded: !i }));
  const notLooked = await run(savingApp([...choice, CREATE], { headings: ["New opportunity", "Budget status"] }, (n, a) => { if (n === "Approved") a.show([...choice.map((x) => ({ ...x, expanded: x.name === n })), CREATE], FORM); }), flow(step("s1", [fill(text("Zzz"), "{{req:n1}}"), commit])), { requirements: [REQS[1], AMOUNT.need], ask: nobody });
  check("15: a tab that is a choice is not opened to look behind it", !notLooked.app.clicked.length && asked(notLooked) === "Budget status", notLooked.shown);
  const date = text("d", { inputType: "date" });
  check("16: a day that does not exist is no answer", ["2027-02-31", "2027-99-99", "2027-13-01"].every((d) => usableAnswer(d, date) === null) && usableAnswer("2028-02-29", date) === "2028-02-29");
  check("17: a text that only contains a day is not that day", !holds(text("d", { value: "3 March 2027 (cancelled)" }), "2027-03-03") && !holds(text("d", { value: "Not before 3 March 2027" }), "2027-03-03") && holds(text("d", { value: "3 March 2027" }), "2027-03-03"));
  check("[R3-C11] a first choice that begins like an instruction is offered and taken", offeredOptions({ options: ["Pick up", "Courier"] })!.join() === "Pick up,Courier" && offeredOptions({ options: ["Choose later", "Approve", "Reject"] })!.length === 3 && usableAnswer("Pick up", f("x", "combobox", { options: ["Pick up", "Courier"] })) === "Pick up" && offeredOptions({ options: PEOPLE })!.length === 2);
  const human = await run(savingApp([DM, FS, CREATE]), flow(step("s1", [fill(DM, "{{req:r1}}"), fill(FS, "{{req:r2}}"), commit])), { actor: "human", ask: nobody });
  check("a person's whole run that left fields names them in the approval", human.approvals.length === 1 && human.approvals[0].undecided?.map((u) => u.name).join() === "Decision-maker,Funding stage" && /Nobody decided in this run/.test(human.approvals[0].summary), human.approvals[0]?.summary);
}

void (async () => {
  await leavingCases();
  await reviewCases();
  await identityCases();
  await recordCases();
  await clauseCases();
  console.log(failed ? `\n${failed} check(s) failed` : "\nALL PASS");
  process.exit(failed ? 1 : 0);
})();
