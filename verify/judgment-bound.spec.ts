/**
 * What an agent may enter on a form: what the plan binds to a requirement nobody flagged, and nothing else. The forms with two names each are those with which a third review showed that no reading of field names
 * can decide this; the second form has names that no list of words knows, and has to end the same way. The ids in
 * brackets are that review's findings. Run from the repository root: npx tsx verify/judgment-bound.spec.ts
 */
import { asField } from "../lib/synforma/engine/choices";
import type { Requirement, SemanticElement } from "../lib/synforma/types";
import { answers, bound, box, button, click, commit, CREATE, DM, f, fill, flow, HELEN, NEXT, nobody, people, planned, R1, reqs, run, savingApp, screensApp, byWizard, byTabs, step, TOM, type Ask, type Options } from "./fixtures/judgment-form";

let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail && !ok ? ` — ${detail}` : ""}`);
  if (!ok) failed += 1;
};
type Ran = Awaited<ReturnType<typeof run>>;
const asked = (r: Ran) => r.questions.map((q) => q.fields.map((x) => x.name).join()).join(" | ");
const rows = (r: Ran, n = 0) => (r.approvals[n]?.fields ?? []).map((x) => `${x.label}=${x.value} (${x.source})`).join("; ");
const text = (name: string, extra: Partial<SemanticElement> = {}) => f(name, "textbox", extra);
const list = (name: string, options: string[], extra: Partial<SemanticElement> = {}) => f(name, "combobox", { options: ["Select", ...options], value: "Select", required: true, ...extra });
const byKey = (el: SemanticElement) => fill(el, `{{field:${el.key}}}`);
/** Answers every field with its last choice, or a text or date. */
const ANYTHING: Ask = (q) => Object.fromEntries(q.fields.map((x) => [x.key, x.options ? x.options[x.options.length - 1] : x.role === "checkbox" || x.role === "switch" ? "true" : x.inputType === "date" ? "2027-02-01" : x.inputType === "number" ? "3" : "Given"]));

/** What nobody gave and the plan did not bind, among what a run entered. */
function unbound(r: Ran, requirements: Requirement[]): string[] {
  const routine = new Set(requirements.filter((x) => !x.judgment).map((x) => x.id));
  return r.ledger.filter((e) => e.after && e.decidedBy !== "person" && e.source !== "statement" && !e.reliedOn.some((x) => routine.has(x.replace("requirement:", "")))).map((e) => `${e.action.targetName}=${e.after!.value}`);
}

const PAIR = ["Tom Reyes", "Helen Marsh"];
/** The forms of INV3-1 and INV3-2: requirement, fields as the reviewer wrote them. */
const FORMS: [string, SemanticElement[]][] = [
  ["Manager approval recorded with the approver and the approval date", [list("Manager approval", ["Pending", "Approved"]), list("Approver", PAIR), text("Approval date", { inputType: "date", required: true })]],
  ["A named economic buyer", [list("Buyer segment", ["SMB", "Enterprise"]), list("Signatory", PAIR)]],
  ["A named decision-maker contact", [text("Stakeholder count", { inputType: "number", required: true }), list("Signatory", PAIR)]],
  ["A named decision-maker contact", [list("Sponsor region", ["EMEA", "US"]), list("Signatory", PAIR)]],
  ["A named budget approver", [list("Budget line", ["Opex", "Capex"]), list("Authorised by", PAIR)]],
  ["Budget approval recorded", [list("Budget category", ["Opex", "Capex"]), list("Signed off", ["Yes", "No"])]],
  ["Security review passed", [list("Review cadence", ["Yearly", "Monthly"]), list("Security result", ["Yes", "No"])]],
  ["Manager approval", [list("Approval route", ["Standard", "Fast"]), list("Manager said yes", ["Yes", "No"])]],
  ["Funding confirmed", [list("Funding source", ["Opex", "Capex"]), list("Secured", ["Yes", "No"])]],
];
const PLAIN_NAMES = ["Field A", "Box 7", "Item Q"];

async function formCases() {
  for (const [requirement, written] of FORMS) {
    for (const [how, names] of [["as written", written.map((x) => x.name)], ["under names no list knows", PLAIN_NAMES]] as const) {
      const fields = written.map((x, i) => ({ ...x, name: names[i], key: f(names[i], x.role).key }));
      const title = text("Title", { required: true });
      const els = [...fields, title, CREATE];
      const p = await planned(`1. ${requirement}\n2. A title`, els);
      const what = `"${requirement}", ${fields.map((x) => x.name).join(" and ")} (${how})`;
      const none = await run(savingApp(els), p.workflow, { requirements: p.requirements, ask: nobody });
      check(`${what}: every field but the bound one is asked about, in one question [INV3-1, INV3-2, U1, U2]`, asked(none) === fields.map((x) => x.name).join() && !none.app.saved.length && !none.approvals.length && !none.ledger.some((e) => e.decidedBy !== "person" && e.after && e.action.targetName !== "Title"), none.shown);
      const first = await run(savingApp(els), p.workflow, { requirements: p.requirements, ask: (q, a, n) => Object.fromEntries(Object.entries(ANYTHING(q, a, n) as Record<string, string>).slice(0, 1)) });
      check(`${what}: with only the first answered, the others keep what they hold and nothing is submitted`, fields.slice(1).every((x) => (first.value(x.name) ?? "") === (x.value ?? "")) && !first.app.saved.length && !first.approvals.length, first.shown);
      const all = await run(savingApp(els), p.workflow, { requirements: p.requirements, ask: ANYTHING });
      check(`${what}: answered, the run completes and every value is the person's or bound to requirement 2`, all.outcome === "completed" && all.app.saved.length === 1 && !unbound(all, p.requirements).length && (all.approvals[0].fields ?? []).every((x) => x.source === "person" || x.requirementIds?.join() === "r2"), all.shown + unbound(all, p.requirements));
      const gid = await run(savingApp(els), p.workflow, { requirements: p.requirements, actor: "human", policy: { scope: "routine" } });
      check(`${what}: Get It Done leaves them all and names them`, fields.every((x) => (gid.value(x.name) ?? "") === (x.value ?? "") && gid.left.some((l) => l.startsWith(`${x.name}:`))) && !unbound(gid, p.requirements).length, gid.shown);
      const stated = all.approvals[0].statements;
      const under = all.questions[0].fields.filter((x) => x.requirements.length).map((x) => x.name);
      check(`${what}: the approval says which field was put to the person under the requirement, or that none could be [U3]`, under.length ? !stated && (all.approvals[0].fields ?? []).filter((x) => x.requirementIds?.includes("r1")).map((x) => x.name).join() === under.join() : stated?.[0].decided?.join() === fields.map((x) => x.name).join() && !/found no field/.test(all.approvals[0].summary), JSON.stringify([under, stated, all.approvals[0].fields]));
    }
  }
}

// ─────────────── bound, and everything that is not ───────────────

async function boundCases() {
  const routine = (id: string, words: string) => ({ ...reqs(`1. ${words}`)[0], id, judgment: false });
  const one = async (el: SemanticElement, value: string, need: Requirement, o: Options = {}) => run(savingApp([DM, el, CREATE]), flow(step("s1", [fill(DM, "{{req:r1}}"), fill(el, value), commit])), { requirements: [R1, need], ask: answers({ "Decision-maker": TOM }), ...o });
  const entered = (r: Ran, name: string) => r.ledger.some((e) => e.after && e.action.targetName === name);
  // The same field, entry by entry.
  for (const [what, el, value, words, goes] of [
    ["text for a requirement nobody flagged", text("Box 7"), "{{req:n1}}", "A cost code", true],
    ["its companion date", text("Box 7", { inputType: "date" }), "{{req:n1:date}}", "A step within 14 days", true],
    ["a choice whose name has its words", list("Delivery", ["Express", "Standard"]), "{{req:n1}}", "Delivery is set", true],
    ["a choice whose group has them", list("Mode", ["Express", "Standard"], { group: "Delivery" }), "{{req:n1}}", "Delivery is set", true],
    ["a choice whose help text has them", list("Mode", ["Express", "Standard"], { description: "How the delivery is made" }), "{{req:n1}}", "Delivery is set", true],
    ["a choice that has them only among its choices", list("Mode", ["Express", "Standard"]), "{{req:n1}}", "Delivery is Standard", false],
    ["a box without them", box("Box 7"), "{{req:n1}}", "Delivery is set", false],
    ["a switch without them", f("Box 7", "switch", { checked: false }), "{{req:n1}}", "Delivery is set", false],
    ["a field whose own words ask for a judgment", text("Approved by"), "{{req:n1}}", "Approved by somebody", false],
    ["a default for a field no requirement asks for", text("Box 7"), "{{field:textbox:box-7}}", "A cost code", false],
    ["a text a model put in the plan", text("Cost code"), "CC-1", "A cost code", false],
    ["a choice copied from the text of a requirement", list("Delivery", ["Express", "Standard"]), "Standard", "Delivery is Standard", false],
    ["a requirement the objective does not have", text("Cost code"), "{{req:n9}}", "A cost code", false],
  ] as [string, SemanticElement, string, string, boolean][]) {
    const need = { ...routine("n1", words) };
    const r = await one(el, value, need);
    check(`${goes ? "bound" : "not bound"}: ${what} [U2]`, entered(r, el.name) === goes && (goes ? r.outcome === "completed" && asked(r) === "Decision-maker" : el.role === "checkbox" ? r.approvals[0]?.boxes?.[0].name === el.name && r.app.saved[0]?.[el.name] === false : asked(r).includes(el.name) && r.questions.flatMap((q) => q.fields).find((x) => x.name === el.name)!.current !== "x" && !r.app.saved.length), r.shown);
  }
  let refusals = 0;
  const desk = list("Desk", ["A", "B"]);
  const picky = savingApp([DM, desk, CREATE], {}, undefined, (n) => (n === "Desk" && refusals++ < 2 ? "the option is gone" : undefined));
  const notTaken = await run(picky, flow(step("s1", [fill(DM, "{{req:r1}}"), fill(desk, "{{req:n1}}"), commit])), { requirements: [R1, routine("n1", "A desk")], ask: answers({ "Decision-maker": TOM, Desk: "B" }) });
  check("where the field did not take the plan's value, it is the person's [U2]", asked(notTaken).includes("Desk") && notTaken.app.saved[0]?.Desk === "B", notTaken.shown);
  const named = await one(text("Table name"), "{{req:n1}}", routine("n1", "A table name in snake_case"), { requirements: [...reqs("1. A description recorded for the table", "r1"), routine("n1", "A table name in snake_case")], ask: answers({}) });
  check("a bound entry is the plan's although a flagged requirement scores on the field as well [U2]", entered(named, "Table name") && !asked(named).includes("Table name"), named.shown);

  const when = await one(text("Next step date"), "{{req:n1}}", routine("n1", "A next step scheduled within 14 days"), { context: { nextStep: "Discovery call" } });
  check("the words of a next step are no date for it: the plan's own fill would be refused, and the person asked without need", /^\d{4}-\d{2}-\d{2}$/.test(String(when.app.saved[0]?.["Next step date"])) && asked(when) === "Decision-maker", when.shown);

  // [INV3-5]
  const els = [list("Delivery", ["Express", "Standard"]), list("Ruling", ["Restricted", "Standard"], { required: false }), text("Title", { required: true }), CREATE];
  const p = await planned("1. Review by compliance of the export class\n2. Delivery is Standard\n3. A title", els);
  const copied = await run(savingApp(els), p.workflow, { requirements: p.requirements, ask: nobody });
  check("a choice the plan copied from another requirement's text is asked about, not entered [INV3-5]", copied.value("Ruling") === "Select" && asked(copied).includes("Ruling") && copied.value("Delivery") === "Standard" && !copied.app.saved.length, JSON.stringify(p.workflow.steps.map((s) => s.actions.map((a) => a.value))) + copied.shown);

  // [INV3-9]
  const fast = f("Fast track", "switch", { checked: false });
  for (const kind of ["click", "expand", "check"] as const) {
    const turned = await run(savingApp([fast, CREATE]), flow(step("s1", [{ kind, target: fast.key, targetName: fast.name, targetRole: "switch", ...(kind === "check" ? { value: "true" } : {}), label: "x" }, commit])), { requirements: [R1], ask: nobody });
    check(`a switch is a value, whatever turns it on: ${kind} [INV3-9]`, asked(turned) === "Fast track" && !turned.app.clicked.length && turned.value("Fast track") === "false", turned.shown);
  }
  // [INV3-10]
  const owner = people("Process owner", { required: true });
  const entry = (key: string) => run(savingApp([owner, CREATE]), flow(step("s1", [byKey(owner), commit])), { requirements: [R1], context: { [key]: TOM }, personKeys: [key], ask: nobody });
  const [loose, exact] = [await entry("owner"), await entry("processOwner")];
  check("a person's entry goes into the field it names, and into no other without a question [INV3-10]", asked(loose) === "Process owner" && !loose.app.saved.length && asked(exact) === "" && exact.app.saved[0]?.["Process owner"] === TOM && rows(exact) === `Process owner=${TOM} (context)`, loose.shown + exact.shown);

  const optional = await run(savingApp([people("Process owner"), CREATE]), flow(step("s1", [byKey(people("Process owner")), commit])), { requirements: [R1], context: { owner: TOM }, personKeys: ["owner"], ask: nobody });
  check("also where the form does not require the field [INV3-10]", asked(optional) === "Process owner" && !optional.app.saved.length, optional.shown);

  // [INV3-11] A box that reads like a declaration and is no statement, after a refused commit
  const waiver = box("Policy exception", { description: "Options" });
  const boxed = savingApp([waiver, button("Submit")], {}, (_n, a) => a.show([{ ...waiver, invalid: true }, button("Submit")], { url: "/app/new", heading: "New", alerts: ["Tick the box"] }));
  const refused = await run(boxed, flow(step("s1", [click("Submit", { targetCommit: true })])), { requirements: [R1], ask: nobody });
  check("the repair after a refused commit ticks no box but a statement [INV3-11]", refused.value("Policy exception") === "false" && !refused.ledger.some((e) => e.action.kind === "check") && /Policy exception/.test(refused.error ?? ""), refused.shown);

  // What a decision model chooses is no source either
  const decider = { name: "M", lastError: null, chooseField: async (q: { candidates: SemanticElement[] }) => ({ key: q.candidates[0].key, name: q.candidates[0].name, probability: 0.99, confidence: 0.9 }), chooseControl: async () => null } as unknown as Options["decider"];
  const guessed = await run(savingApp([list("Box 7", PAIR), CREATE]), flow(step("s1", [fill(list("Region", PAIR), "{{field:combobox:region}}"), commit])), { requirements: [R1], ask: nobody, decider });
  check("a field the decision model found for a fill without a requirement is the person's [U2]", asked(guessed) === "Box 7" && guessed.value("Box 7") === "Select", guessed.shown);

  const code = text("Box 7", { required: true });
  const placed = await run(savingApp([code, text("Box 8", { required: true }), CREATE]), flow(step("s1", [fill(text("Cost code", { key: "textbox:gone" }), "{{req:n1}}"), commit])), { requirements: [R1, routine("n1", "A cost code")], ask: answers({ "Box 8": "x" }), decider });
  check("one it found for a fill that is bound takes the plan's value, and is not asked about before the model has answered [U2]", asked(placed) === "Box 8" && placed.app.saved[0]?.["Box 7"] === "Confirmed", placed.shown);

  // Whether another field of the form asks for a judgment changes nothing [V1]
  const approver = text("Approver", { required: true });
  const fields = [text("Cost code", { required: true }), approver];
  const own = (o: Options) => run(savingApp([...fields, CREATE]), flow(step("s1", [...fields.map(byKey), commit])), { requirements: [], ...o });
  const [mine, free] = [await own({ ask: nobody }), await run(savingApp([fields[0], CREATE]), flow(step("s1", [byKey(fields[0]), commit])), { requirements: [], ask: nobody })];
  check("no form is special: a field no requirement is bound to is the person's, with and without a judgment field beside it [V1]", asked(mine) === "Cost code,Approver" && !mine.value("Cost code") && asked(free) === "Cost code" && free.questions[0].fields[0].plain === true && !free.app.saved.length && !free.ledger.length, mine.shown + free.shown);
  const unplanned = await run(savingApp([...fields, CREATE]), flow(step("s1", [byKey(fields[0]), commit])), { requirements: [], ask: nobody });
  check("also when the plan does not know that field", asked(unplanned) === "Cost code,Approver" && !unplanned.value("Cost code"), unplanned.shown);

  // A judgment field on a later screen
  const late = () => screensApp([{ els: [text("Cost code", { required: true }), NEXT] }, { els: [approver, button("Back"), CREATE], extra: {} }], byWizard);
  const plan = flow(step("s1", [byKey(text("Cost code")), click("Next", { targetCommit: false })]), step("s2", [commit]));
  const [back, left] = [await run(late(), plan, { requirements: [], ask: answers({ Approver: "Kim", "Cost code": "CC-7" }) }), await run(late(), plan, { requirements: [], ask: answers({ Approver: "Kim" }) })];
  check("nothing has to be taken back: each screen asks about its own fields before the run leaves it [V1, INV4-1]", asked(back) === "Cost code | Approver" && back.app.saved[0]?.["Cost code"] === "CC-7" && back.app.saved[0]?.Approver === "Kim" && rows(back).split("; ").sort().join("; ") === "Approver=Kim (person); Cost code=CC-7 (person)", back.shown + rows(back));
  check("left, nothing is submitted", !left.app.saved.length && /Cost code/.test(left.error ?? ""), left.shown);
  const oneWay = await run(screensApp([{ els: [text("Cost code", { required: true }), NEXT] }, { els: [approver, CREATE] }], byWizard), plan, { requirements: [], ask: answers({ Approver: "Kim", "Cost code": "CC-7" }) });
  check("so a form without a way back needs none, and the approval says that the first screen's value is not visible [V1, V6]", oneWay.app.saved[0]?.["Cost code"] === "CC-7" && oneWay.approvals[0].fields!.map((x) => `${x.name}:${Boolean(x.unread)}`).join() === "Cost code:true,Approver:false", oneWay.shown);

  const first = await run(screensApp([{ els: [approver, NEXT] }, { els: [text("Cost code", { required: true }), CREATE], extra: { definitions: [{ label: "Approver", value: "Kim" }] } }], byWizard), flow(step("s1", [click("Next", { targetCommit: false })]), step("s2", [byKey(text("Cost code")), commit])), { requirements: [], ask: answers({ Approver: "Kim" }) });
  check("the form still needs a judgment on the screens after the one whose field showed it [U2]", asked(first) === "Approver | Cost code" && !first.app.saved.length, first.shown);
  const given = { ...approver, value: "Kim" };
  const insists = savingApp([given, text("Zip"), CREATE]);
  insists.driver.perform = ((perform) => async (a, c) => { const r = await perform(a, c); if (a.kind !== "click") return r; insists.show([given, text("Zip", { invalid: true }), CREATE], { url: "/app/new", heading: "New", alerts: ["Zip is missing"] }); return { ...r, page: insists.page }; })(insists.driver.perform.bind(insists.driver));
  const afterApproval = await run(insists, flow(step("s1", [commit])), { requirements: [], actor: "human", policy: { steps: ["s1"], leave: [] } });
  check("also in the commit step after an approval, where nothing else has looked at the form: no repair makes a value up [U2]", !afterApproval.ledger.some((e) => e.action.targetName === "Zip") && !afterApproval.value("Zip"), afterApproval.shown);

  // The groups [INV3-3], as the planner and the runner see them
  for (const [what, el] of [["a fieldset", list("Outcome", ["Granted", "Refused"], { group: "Manager approval" })], ["a section", list("Level", ["Secured", "Unsecured"], { region: "Funding" })], ["a group of text fields", text("Name", { group: "Decision-maker", required: true })], ["a radio group in a section", f("Finding", "radio", { options: ["Good", "Bad"], value: "", required: true, region: "Legal review" })]] as [string, SemanticElement][]) {
    const form = [text("Title", { required: true }), el, CREATE];
    const g = await planned("1. A title", form);
    const r = await run(savingApp(form), g.workflow, { requirements: g.requirements, ask: nobody });
    check(`${what} called "${el.group ?? el.region}" makes "${el.name}" the person's, although no requirement is flagged [INV3-3, S1]`, asked(r) === el.name && (r.value(el.name) ?? "") === (el.value ?? "") && !r.app.saved.length, r.shown);
  }
  // [INV3-4]
  const words = ["Approved by", "Approver", "Reviewer", "Assessment", "Judgment", "Stakeholders"].map((n) => list(n, PAIR));
  const spelled = await planned("1. A title", [text("Title", { required: true }), ...words, CREATE]);
  const r = await run(savingApp([text("Title", { required: true }), ...words, CREATE]), spelled.workflow, { requirements: spelled.requirements, ask: nobody });
  check("fields called by a judgment word in another ending are asked about [INV3-4]", asked(r) === words.map((x) => x.name).join() && !r.app.saved.length, r.shown);
  const flags = (await planned("1. The decision-makers named\n2. Approver and reviewers recorded\n3. A judgement on the deal risk\n4. Contract reviewed by legal", [CREATE])).requirements;
  check("and so are requirements flagged by one [INV3-4]", flags.every((x) => x.judgment), JSON.stringify(flags.map((x) => x.judgment)));

  // [INV3-8, records-R3-5]
  const boxes = [text("Amount", { required: true }), box("I confirm the terms", { required: true }), box("Priority handling", { required: true }), f("Express", "switch", { checked: false, required: true }), CREATE];
  const b = await planned("1. An amount entered", boxes);
  const ticked = await run(savingApp(boxes), b.workflow, { requirements: b.requirements, ask: answers({ Express: "true" }), approve: (q) => ({ decision: "granted", ticked: q.boxes!.map((x) => x.key) }) });
  check("the plan confirms a statement and gives the other boxes no requirement they do not have", b.workflow.steps.flatMap((s) => s.actions).filter((a) => a.kind === "check").map((a) => a.value).join() === "true,{{field:checkbox:priority-handling}},{{field:switch:express}}", JSON.stringify(b.workflow.steps.flatMap((s) => s.actions).map((a) => a.value)));
  check("the boxes of the commit screen come unticked with the approval, a switch with the question; only the person's ticks are made [V3, INV3-8]", rows(ticked) === "Amount=Confirmed (rule); Express=true (person)" && ticked.approvals[0].boxes?.map((x) => `${x.name}:${x.required}:${Boolean(x.statement)}`).join() === "I confirm the terms:true:true,Priority handling:true:false" && ticked.app.saved[0]?.["Priority handling"] === true && ticked.ledger.filter((e) => e.action.kind === "check").every((e) => e.decidedBy === "person"), rows(ticked) + ticked.shown);
}

// ─────────────── the plan and the updated interface ───────────────

async function updateCases() {
  // [INV3-6]
  const ref = text("Case reference");
  const note = bound(text("Note"));
  const moved = screensApp([{ els: [text("Note"), ref, NEXT] }, { els: [button("Back"), CREATE], extra: { heading: "Review", definitions: [{ label: "Case reference", value: "CS-4471" }] } }], byWizard);
  const plan = flow(step("s1", [note.fill, click("Next", { targetCommit: false })]), step("s2", [fill(ref, "{{req:r1}}"), commit]));
  const early = await run(moved, plan, { requirements: [...reqs("1. Case reference recorded", "r1"), note.need], ask: answers({ "Case reference": "CS-4471" }) });
  check("a judgment field the updated form shows on an earlier screen than the plan is asked about there and is not missing later [INV3-6]", early.outcome === "completed" && asked(early) === "Case reference" && early.app.saved[0]?.["Case reference"] === "CS-4471" && !early.leftForYou, early.shown);
  // [INV3-7]
  const centre = list("Cost centre", ["CC-1200 Cost of facilities", "CC-9"]);
  const fields: [SemanticElement, SemanticElement, string][] = [[list("Material group", ["Office equipment", "IT"]), list("Material group", ["Office equipment", "IT"]), "The material group Office equipment selected"], [text("Quantity", { inputType: "number", required: true }), text("Quantity", { inputType: "number", required: true }), "A quantity for each item"]];
  const needs = fields.map(([, , words], i) => ({ ...reqs(`1. ${words}`)[0], id: `n${i + 1}`, judgment: false }));
  const british = await run(savingApp([centre, ...fields.map(([x]) => x), CREATE]), flow(step("s1", [fill(list("Cost center", []), "{{req:r1}}"), ...fields.map(([, x], i) => fill(x, `{{req:n${i + 1}}}`)), commit])), { requirements: [...reqs("1. A cost center assigned", "r1"), ...needs], ask: answers({ "Cost centre": "CC-9" }) });
  check("another spelling makes no other field doubtful: what is bound is entered, one field is asked about under its requirement [INV3-7]", asked(british) === "Cost centre" && british.questions[0].fields[0].requirements[0]?.id === "r1" && british.outcome === "completed", british.shown);
  const renamed = list("Purchase timeframe", ["This quarter", "Unknown"]);
  const timeline = { ...reqs("1. A decision timeline (not Unknown)")[0], id: "n1", judgment: false };
  const ahead = screensApp([{ els: [DM, renamed, NEXT] }, { els: [button("Back"), CREATE] }], byWizard);
  const later = await run(ahead, flow(step("s1", [fill(DM, "{{req:r1}}"), fill(list("Decision timeline", []), "{{req:n1}}"), click("Next", { targetCommit: false })]), step("s2", [commit])), { requirements: [R1, timeline], ask: answers({ "Decision-maker": TOM }) });
  check("a renamed field the plan is still going to fill is not asked about before that", asked(later) === "Decision-maker" && later.value("Purchase timeframe") === undefined && later.app.saved[0]?.["Purchase timeframe"] === "This quarter", later.shown);
  check("what a later step fills does not change what this one asks", (await run(savingApp([text("Cost code"), NEXT]), flow(step("s1", [byKey(text("Cost code")), click("Next", { targetCommit: false })]), step("s2", [fill(asField("Approver"), "{{field:textbox:approver}}"), commit])), { requirements: [], ask: nobody })).questions[0]?.fields[0].name === "Cost code");
  // The approval of a click on the way to the form
  const opening = savingApp([button("Create credit note")], { url: "/app/payments", heading: "Payment" }, (n, a) => { if (n === "Create credit note") a.show([text("Box 7", { required: true }), CREATE], { url: "/app/new", heading: "New" }); });
  const onTheWay = await run(opening, flow(step("s1", [click("Create credit note", { targetCommit: false })], { route: "/app/payments" }), step("s2", [byKey(text("Box 7")), commit])), { requirements: [R1], ask: answers({ "Box 7": "x" }) });
  check("the gate holds from the first action: an approval on the way to the form says as well that a requirement has no answer [V7, R4-C11]", onTheWay.approvals.length === 2 && onTheWay.approvals[0].statements?.[0].requirementId === "r1" && onTheWay.approvals[1].statements?.[0].decided?.join() === "Box 7", JSON.stringify(onTheWay.approvals.map((a) => a.statements)) + onTheWay.shown);
  const tabs = screensApp([{ els: [f("Main", "tab", { expanded: true }), f("More", "tab", { expanded: false }), DM, CREATE] }, { els: [f("Main", "tab", { expanded: false }), f("More", "tab", { expanded: true }), text("Box 7", { required: true }), CREATE] }], byTabs("Main", "More"));
  const revealed = await run(tabs, flow(step("s1", [fill(DM, "{{req:r1}}"), { kind: "expand", target: "tab:more", targetName: "More", targetRole: "tab", label: "Expand More" }, byKey(text("Box 7")), commit])), { requirements: [R1], ask: answers({ "Decision-maker": HELEN, "Box 7": "x" }) });
  check("a field behind a tab is asked about when it appears", asked(revealed).split(/,| \| /).sort().join() === "Box 7,Decision-maker" && revealed.app.saved[0]?.["Box 7"] === "x", revealed.shown);
}

void (async () => {
  await formCases();
  await boundCases();
  await updateCases();
  console.log(failed ? `\n${failed} check(s) failed` : "\nALL PASS");
  process.exit(failed ? 1 : 0);
})();
