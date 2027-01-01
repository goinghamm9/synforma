/**
 * No form is special, and no place is left where a guess lets a value in: what an agent may enter on any form, which field
 * an entry goes into, who ticks a box, how long an answer stands, and what an approval shows and covers. The ids in
 * brackets are the findings of a fourth review; V1 to V13 are the points of the rule they led to. Run from the repository
 * root: npx tsx verify/judgment-anyform.spec.ts
 */
import type { Decider } from "../lib/synforma/decisions/types";
import { asHeldNow, liveCommit, shownValues } from "../lib/synforma/engine/runner";
import type { Action, ElementRole, LedgerEntry, Requirement, SemanticElement } from "../lib/synforma/types";
import { fakeApp, pageWith, type FakeApp } from "./fixtures/fake-app";
import { answers, bound, box, button, byTabs, byWizard, click, commit, CREATE, DM, f, fill, flow, FORM, HELEN, NEXT, nobody, people, planned, R1, R2, reqs, run, savingApp, screensApp, stage, step, TOM, type Options } from "./fixtures/judgment-form";

let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail && !ok ? ` — ${detail}` : ""}`);
  if (!ok) failed += 1;
};
type Ran = Awaited<ReturnType<typeof run>>;
const asked = (r: Ran) => r.questions.map((q) => q.fields.map((x) => x.name).join()).join(" | ");
const rows = (r: Ran, n = 0) => (r.approvals[n]?.fields ?? []).map((x) => `${x.label}=${x.value} (${x.source}${x.unread ? ", unread" : ""}${x.requirementIds ? ` ${x.requirementIds.join()}` : ""})`).join("; ");
const text = (name: string, extra: Partial<SemanticElement> = {}) => f(name, "textbox", extra);
const list = (name: string, options: string[], extra: Partial<SemanticElement> = {}) => f(name, "combobox", { options: ["Select", ...options], value: "Select", required: true, ...extra });
const tab = (name: string, expanded: boolean, extra: Partial<SemanticElement> = {}) => f(name, "tab", { expanded, ...extra });
const open = (name: string, role: ElementRole = "tab"): Action => ({ kind: "expand", target: `${role}:${name.toLowerCase()}`, targetName: name, targetRole: role, label: `Expand ${name}` });
const byKey = (el: SemanticElement) => fill(el, `{{field:${el.key}}}`);
const routine = (id: string, words: string): Requirement => ({ ...reqs(`1. ${words}`)[0], id, judgment: false });
const N = click("Next", { targetCommit: false });
const GID: Options = { actor: "human", policy: { scope: "routine" } };
const STEP: Options = { actor: "human", policy: { steps: ["s1"] } };
const [NOTE, AMOUNT] = [bound(text("Delivery note"), "n2"), bound(text("Amount"), "n1")];
const TOM_SAYS = answers({ "Decision-maker": TOM });
/** A decision model that finds nothing. */
const NONE = { name: "M", lastError: null, chooseField: async () => ({ key: null, name: null, probability: 0.9, confidence: 0.9 }), chooseControl: async () => null } as unknown as Decider;
const SAVE = button("Save and continue");

// ─────────────── V1: every form ───────────────

async function everyFormCases() {
  const cost = text("Cost code", { required: true });
  const outcome = (extra: Partial<SemanticElement>, name = "Outcome") => list(name, ["Granted", "Refused"], extra);
  for (const [what, live] of [["its group", outcome({ group: "Manager approval" })], ["its section", outcome({ region: "Manager approval" })], ["its help text", outcome({ description: "The manager's approval" })], ["a live name the plan does not know", outcome({}, "Approval outcome")]] as [string, SemanticElement][])
    for (const order of ["after", "before"]) {
      const el = outcome({});
      const [first, second] = order === "after" ? [cost, live] : [live, cost];
      const [a, b] = order === "after" ? [byKey(cost), byKey(el)] : [byKey(el), byKey(cost)];
      const app = screensApp([{ els: [first, NEXT] }, { els: [second, button("Back"), CREATE] }], byWizard);
      const r = await run(app, flow(step("s1", [a, N]), step("s2", [b, commit])), { requirements: [], ask: answers({ [live.name]: "Refused", "Cost code": "CC-7" }) });
      check(`a judgment on the screen ${order} a field no requirement covers, known by ${what}: both are asked about [V1, INV4-1]`, app.saved[0]?.["Cost code"] === "CC-7" && app.saved[0]?.[live.name] === "Refused" && asked(r).split(" | ").sort().join() === ["Cost code", live.name].sort().join() && !r.ledger.some((e) => e.after && e.decidedBy !== "person"), r.shown);
    }
  for (const [what, url] of [["addresses of their own", "/app/new/approval"], ["a parameter", "/app/new?step=2"]]) {
    const app = screensApp([{ els: [cost, NEXT] }, { els: [text("Approver", { required: true }), button("Back"), CREATE], extra: { url } }], byWizard);
    const r = await run(app, flow(step("s1", [byKey(cost), N]), step("s2", [commit], { route: url.replace("step=2", "step=:v") })), { requirements: [], ask: answers({ Approver: "Kim", "Cost code": "CC-7" }) });
    check(`screens with ${what}: nothing was made up on the first one [V1, INV4-2, R4-C4]`, asked(r) === "Cost code | Approver" && app.saved[0]?.["Cost code"] === "CC-7", r.shown);
  }
  const gid = await run(screensApp([{ els: [cost, NEXT] }, { els: [text("Approver", { required: true }), CREATE] }], byWizard), flow(step("s1", [byKey(cost), N]), step("s2", [commit])), { requirements: [], ...GID });
  check("Get It Done makes nothing up that it then says it left [V1, V9, INV4-3]", gid.left.join() === "Cost code: left for you,Approver: left for you" && !gid.entered?.length && !gid.ledger.some((e) => e.after), gid.shown);
  const save = screensApp([{ els: [list("Approval status", ["Granted", "Refused"]), SAVE] }, { els: [list("Box 7", ["Plan X", "Plan Y"]), CREATE] }], (n, at) => (n === "Save and continue" ? at + 1 : undefined));
  const after = await run(save, flow(step("s1", [click("Save and continue", { targetCommit: false })]), step("s2", [byKey(list("Box 7", [])), commit])), { requirements: [], ask: answers({ "Approval status": "Granted" }) });
  check("also behind a screen that was saved [V1, R4-C1]", asked(after) === "Approval status | Box 7" && !save.saved.length, after.shown);
  const made = await run(savingApp([list("Mode", ["A", "B"]), text("Seats", { required: true, inputType: "number" }), CREATE]), flow(step("s1", [byKey(list("Mode", [])), byKey(text("Seats")), commit])), { requirements: [], context: { mode: "B", seats: "7" }, ask: nobody });
  check("a suggestion of Synforma's own is no value for a field no requirement covers [V1]", asked(made) === "Mode,Seats" && !made.ledger.length, made.shown);
  const simulated = await run(savingApp([cost, CREATE]), flow(step("s1", [byKey(cost), commit])), { requirements: [], actor: "synthetic" });
  check("a simulated person plays the person, as before", simulated.app.saved[0]?.["Cost code"] === "Synforma" && rows(simulated) === "Cost code=Synforma (rule)", rows(simulated) + simulated.shown);

  // [V12]
  const lead = text("Name of the deal", { required: true, value: "Lead 7" });
  for (const [what, plan] of [["the plan fills it", [byKey(lead), commit]], ["the plan does not know it", [commit]]] as [string, Action[]][]) {
    const r = await run(savingApp([lead, CREATE]), flow(step("s1", plan)), { requirements: [], ask: nobody });
    check(`a text field that holds something keeps it, unasked, and the approval lists it: ${what} [V12]`, asked(r) === "" && !r.ledger.some((e) => e.after) && rows(r) === "Name of the deal=Lead 7 (application)" && r.app.saved.length === 1, r.shown);
  }
  const held = async (el: SemanticElement, requirements: Requirement[] = []) => asked(await run(savingApp([el, CREATE]), flow(step("s1", [commit])), { requirements, ask: nobody }));
  check("unless its own words ask for a judgment or it may answer a flagged requirement [V12]", (await held(text("Approved by", { required: true, value: "Ana" }))) === "Approved by" && (await held(text("Primary contact", { value: "Ana" }), [R1])) === "Primary contact");
  const contact = text("Primary contact", { value: "Ana" });
  check("also where the plan would fill it with what the form holds [V12]", asked(await run(savingApp([contact, CREATE]), flow(step("s1", [byKey(contact), commit])), { requirements: [R1], ask: nobody })) === "Primary contact");
  const filled = await run(savingApp([text("Region"), text("Zone", { required: true }), CREATE], {}, undefined, (n, a) => { if (n === "Region") a.show(a.page.elements.map((x) => (x.name === "Zone" ? { ...x, value: "EMEA" } : x)), FORM); }), flow(step("s1", [bound(text("Region")).fill, commit])), { requirements: [bound(text("Region")).need], ask: nobody });
  check("one the application fills only once something was entered is asked about, with what it holds [V12]", asked(filled) === "Zone" && filled.questions[0].fields[0].current === "EMEA", filled.shown);
  const choice = await run(savingApp([list("Plan", ["Basic", "Pro"], { value: "Basic" }), f("Renewal", "switch", { checked: true, required: true }), CREATE]), flow(step("s1", [commit])), { requirements: [], ask: nobody });
  check("a choice always shows something: it is asked about, with that as its current state and nothing chosen [V12]", asked(choice) === "Plan,Renewal" && choice.questions[0].fields.map((x) => x.current).join() === "Basic,true" && !choice.app.saved.length, choice.shown);
}

// ─────────────── V2: bound is one action and one field ───────────────

async function boundCases() {
  const code = bound(text("Cost code"));
  for (const live of ["Cost remarks", "Code word", "Customer code", "Project cost notes", "Centre manager", "Box 7"]) {
    const r = await run(savingApp([DM, text(live), CREATE]), flow(step("s1", [{ ...code.fill }, fill(DM, "{{req:r1}}"), commit])), { requirements: [R1, routine("n1", "A cost code")], ask: TOM_SAYS });
    check(`a fill whose field is not there ends as not found, and "${live}" takes nothing [V2, INV4-7]`, r.app.saved[0]?.[live] === undefined && r.events.some((e) => e.type === "action_failed" && e.data?.reason === "not found") && !rows(r).includes(live) && r.ledger.some((e) => e.result === "failed" && e.action.targetName === "Cost code"), r.shown);
  }
  // The field changes while the cursor travels.
  const swap = (to: SemanticElement) => {
    let done = false;
    return fakeApp(pageWith([DM, text("Description"), CREATE], FORM), () => {}, (a) => { if (!done) { done = true; a.show([DM, to, CREATE], FORM); } });
  };
  const description = bound(text("Description"));
  const other = await run(swap(text("Description of losses")), flow(step("s1", [description.fill])), { requirements: [R1, description.need], ask: nobody });
  check("the value goes into the field that was found for it and into no other, also in the moment of the entry [V2, records-R4-5]", !other.value("Description of losses") && !other.ledger.some((e) => e.after) && other.events.some((e) => e.type === "action_failed"), other.shown);
  const relabelled = await run(swap(text("Description (required)", { key: "textbox:description-required" })), flow(step("s1", [description.fill])), { requirements: [R1, description.need], ask: nobody });
  check("one that only lost or gained a \"(required)\" is that field [V2]", relabelled.value("Description (required)") === "Confirmed", relabelled.shown);
  const judging = await run(swap(text("Description", { description: "The manager's approval" })), flow(step("s1", [description.fill, commit])), { requirements: [description.need], ask: nobody });
  check("unless by then it asks for a judgment [V2, S1]", !judging.value("Description") && asked(judging) === "Decision-maker,Description", judging.shown);

  const turnsInto = swap(f("Description", "combobox", { key: "textbox:description", options: ["A", "B"], value: "" }));
  const unworded = await run(turnsInto, flow(step("s1", [description.fill, commit])), { requirements: [routine("n1", "What it is about")], ask: nobody });
  check("nor one that has become a choice no requirement names [V2]", !unworded.ledger.some((e) => e.after) && asked(unworded).includes("Description"), unworded.shown);

  // A later fill, a fill on another screen, a field with a like name
  const wizard = (first: SemanticElement) => screensApp([{ els: [first, NEXT] }, { els: [text("Account owner email"), DM, button("Back"), CREATE] }], byWizard);
  const email = bound(text("Account owner email"));
  const plan = flow(step("s1", [N]), step("s2", [email.fill, fill(DM, "{{req:r1}}"), commit]));
  const owner = await run(wizard(list("Account owner", ["Ana", "Bo"], { value: "Ana" })), plan, { requirements: [R1, email.need], ask: TOM_SAYS });
  check("a later fill for a field of a like name binds nothing [V2, R4-C2]", asked(owner) === "Account owner | Decision-maker" && !owner.app.clicked.includes("Create opportunity"), owner.shown);
  const shown = await run(wizard(text("Account owner", { required: true, value: "Helen Marsh" })), plan, { requirements: [R1, email.need], ask: TOM_SAYS });
  check("and a text field the form has filled is in the approval by its name, as entered on a screen that is gone [V2, V12, R4-C2]", /Account owner=Helen Marsh \(application, unread\)/.test(rows(shown)), rows(shown) + shown.shown);
  const notes = bound(text("Notes"));
  for (const [what, second] of [["another key", text("Notes", { key: "textbox:notes-2", required: true })], ["the same key", text("Notes", { required: true })]] as [string, SemanticElement][]) {
    const app = screensApp([{ els: [text("Notes", { key: "textbox:notes" }), NEXT] }, { els: [what === "the same key" ? { ...second, key: "textbox:notes" } : second, CREATE] }], (n, at) => { if (n !== "Next") return undefined; app.change("textbox:notes", what === "the same key" ? { value: "", required: true } : {}); return at + 1; });
    const r = await run(app, flow(step("s1", [notes.fill, N]), step("s2", [commit])), { requirements: [notes.need], ask: nobody });
    check(`a field of the same name on the next screen, with ${what}, is not the one the plan filled [V2, R4-C3]`, asked(r) === "Notes" && !app.saved.length, r.shown);
  }
  const again = bound(text("Amount"), "n1");
  const split = await run(savingApp([text("Title"), text("Amount", { required: true }), NEXT, CREATE]), flow(step("s1", [bound(text("Title"), "n3").fill, N]), step("s2", [again.fill, commit])), { requirements: [bound(text("Title"), "n3").need, again.need], ask: nobody });
  check("a field the plan fills in its next step is not asked about before that", asked(split) === "" && split.app.saved[0]?.Amount === "Confirmed", split.shown);
  const late = await run(savingApp([text("Amount", { required: true }), CREATE]), flow(step("s1", [commit]), step("s2", [again.fill, commit])), { requirements: [again.need], ask: nobody });
  check("but at the latest before the next consequential click [V2, V6]", asked(late) === "Amount" && !late.app.saved.length, late.shown);
  const shared = await run(screensApp([{ els: [text("Amount", { required: true }), text("Title"), NEXT] }, { els: [text("Title"), CREATE] }], byWizard), flow(step("s1", [N]), step("s2", [again.fill, commit])), { requirements: [again.need], ask: nobody });
  check("also when another field of its screen is still there [V6]", !shared.app.clicked.includes("Create opportunity") && /Amount/.test(shared.error ?? ""), shared.shown);
  const kind = bound(text("Kind"), "n3");
  const withdrawing = savingApp([text("Kind"), text("Box 7", { required: true }), CREATE], {}, undefined, (n, a) => { if (n === "Kind") a.show(a.page.elements.filter((x) => x.name !== "Box 7"), FORM); });
  const withdrawn = await run(withdrawing, flow(step("s1", [kind.fill, commit])), { requirements: [kind.need], ask: nobody });
  check("a field the form itself takes away after an entry is nobody's any more", withdrawing.saved.length === 1 && asked(withdrawn) === "", withdrawn.shown);
  const never = await run(screensApp([{ els: [text("Amount", { required: true }), NEXT] }, { els: [CREATE] }], byWizard), flow(step("s1", [N]), step("s2", [again.fill, commit])), { requirements: [again.need], ask: nobody });
  check("and it is not forgotten when its screen is gone by then [V2, V6]", !never.app.clicked.includes("Create opportunity") && /Amount/.test(never.error ?? ""), never.shown);
  const asksLater = savingApp([text("Reference"), CREATE], {}, undefined, (_n, a) => a.show(a.page.elements.map((x) => (x.name === "Reference" ? { ...x, description: "Needs the manager's approval" } : x)), FORM));
  const turned = await run(asksLater, flow(step("s1", [bound(text("Reference")).fill, commit])), { requirements: [bound(text("Reference")).need], ask: nobody });
  check("a field that asks for a judgment once it is filled is asked about after all [INV4-13]", asked(turned) === "Reference" && !asksLater.saved.length, turned.shown);
  const custom = f("Mode", "combobox", { value: "" });
  const bare = await run(savingApp([custom, CREATE]), flow(step("s1", [fill(custom, "{{req:n1}}"), commit])), { requirements: [routine("n1", "Delivery is Standard")], ask: nobody });
  check("a list an application has built itself is a choice, also when it shows no options [INV4-13]", asked(bare) === "Mode" && !bare.ledger.some((e) => e.after), bare.shown);

  // The decision model changes nothing about what is asked [V6, R4-C5]
  for (const decider of [undefined, NONE]) {
    const tabs = screensApp([{ els: [tab("Main", true), tab("Delivery", false), list("Box 7", ["Plan X"], { value: "Plan X" }), CREATE] }, { els: [tab("Main", false), tab("Delivery", true), DM, text("Delivery note"), CREATE] }], byTabs("Main", "Delivery"));
    const p = await planned("1. A named decision-maker contact\n2. Delivery note recorded", [tab("Main", true), tab("Delivery", false), { ...DM, required: true }, text("Delivery note", { required: true }), CREATE], { Delivery: [DM.key, "textbox:delivery-note"] });
    const r = await run(tabs, p.workflow, { requirements: p.requirements, ask: TOM_SAYS, decider });
    check(`a required field on the tab the run leaves is asked about, ${decider ? "with" : "without"} a decision model [V6, R4-C5]`, asked(r).includes("Box 7") && !tabs.saved.length, r.shown);
  }
}

// ─────────────── V3: nothing is ticked, switched or chosen because of its words ───────────────

async function choiceCases() {
  const item = (name: string, extra: Partial<SemanticElement> = {}) => f(name, "menuitem", extra);
  const pick = (name: string): Action => ({ kind: "click", target: `menuitem:${name.toLowerCase()}`, targetName: name, targetRole: "menuitem", targetCommit: false, label: name });
  const menu = async (name: string, items: SemanticElement[], o: Options = {}) => {
    const popup = button(name, { popup: true, expanded: false });
    const app = savingApp([popup, CREATE], {}, (n, a) => { if (n === name) a.show([{ ...popup, expanded: true }, ...items, CREATE], FORM); });
    return run(app, flow(step("s1", [click(name), pick(items[0].name), commit])), { requirements: [], ask: nobody, ...o });
  };
  for (const [what, o] of [["approvals on", {}], ["approvals off", { policy: { commits: "auto" } }]] as [string, Options][]) {
    const r = await menu("Manager approval", [item("Granted"), item("Refused")], o);
    check(`an item of a menu that asks for a judgment is not chosen, and the run names the menu: ${what} [V3, INV4-8]`, !r.app.clicked.includes("Granted") && !r.app.saved.length && /Left for you: Manager approval/.test(r.error ?? ""), r.shown);
  }
  const details = await menu("Approval level", [item("Details"), item("Files")]);
  check("also when the item's name counts as routine [V3, INV4-8]", !details.app.clicked.includes("Details") && !details.app.saved.length, details.shown);
  const radio = await menu("Priority", [item("High", { checked: false }), item("Low", { checked: true })]);
  check("an item that is ticked or not is a value, whatever its menu is called [V3, INV4-8]", !radio.app.clicked.includes("High") && /Left for you: Priority/.test(radio.error ?? ""), radio.shown);
  const plainMenu = await menu("Actions", [item("Details")]);
  check("an item of any other menu is a click like any other", plainMenu.app.clicked.includes("Details") && plainMenu.app.saved.length === 1, plainMenu.shown);
  const chosen = await run(savingApp([f("Region", "combobox", { value: "", expanded: true }), f("EMEA", "option"), CREATE]), flow(step("s1", [{ kind: "click", target: "option:emea", targetName: "EMEA", targetRole: "option", label: "EMEA" }, commit])), { requirements: [], ask: nobody });
  check("an option is a value of the list that is open, on every form [V1, INV4-13]", asked(chosen) === "Region" && !chosen.app.clicked.length, chosen.shown);

  const shipping = (on: string) => [tab("Standard", on === "Standard", { region: "Shipping" }), tab("Express", on === "Express", { region: "Shipping" }), DM, CREATE];
  for (const [what, plan] of [["without a fill in its step", [open("Express"), commit]], ["planned as a button", [fill(DM, "{{req:r1}}"), { ...click("Express"), target: "tab:express" }, commit]]] as [string, Action[]][]) {
    const app = savingApp(shipping("Standard"), {}, (n, a) => { if (n === "Standard" || n === "Express") a.show(a.page.elements.map((x) => (x.role === "tab" ? { ...x, expanded: x.name === n } : x)), FORM); });
    const r = await run(app, flow(step("s1", plan)), { requirements: [R1], ask: TOM_SAYS });
    check(`a tab that holds a value is taken back and asked about, ${what} [V3, INV4-9]`, asked(r).includes("Shipping") && !app.saved.length && app.page.actions.find((x) => x.expanded)?.name === "Standard", r.shown);
  }
  const navigating = savingApp([tab("Overview", true), tab("Files", false), text("Amount"), CREATE], {}, (n, a) => { if (n === "Files") a.show([tab("Overview", false), tab("Files", true), button("Attach note"), CREATE], FORM); });
  const way = await run(navigating, flow(step("s1", [open("Files"), commit])), { requirements: [], ask: nobody });
  check("a tab that shows other fields is a way through the form", navigating.clicked.join() === "Files,Create opportunity", way.shown);

  const rush = (on: boolean) => button("Rush order", { pressed: on, expanded: on });
  const toggled = savingApp([rush(false), DM, CREATE], {}, (n, a) => { if (n === "Rush order") a.show([rush(!a.page.actions[0].pressed), DM, people("Approver", { required: true }), CREATE], FORM); });
  const looked = await run(toggled, flow(step("s1", [byKey(text("Cost code")), fill(DM, "{{req:r1}}"), commit])), { requirements: [R1], ask: TOM_SAYS });
  check("a toggle button is no way to look around, although it discloses fields [V3, INV4-11]", !toggled.clicked.includes("Rush order") && !looked.events.some((e) => e.data?.notActivated) && toggled.saved.length === 1, looked.shown);

  // The target becomes a field while the cursor travels [INV4-13]
  let once = false;
  const details2 = button("Details", { expanded: false });
  const turns = fakeApp(pageWith([details2, CREATE], FORM), () => {}, (a) => { if (!once) { once = true; a.show([{ ...f("Details", "switch", { checked: false }), key: details2.key }, CREATE], FORM); } });
  const late = await run(turns, flow(step("s1", [click("Details"), commit])), { requirements: [], ask: nobody });
  check("a click is judged as an entry once more right before it is made [V3, INV4-13]", !turns.clicked.length && asked(late) === "Details", late.shown);

  // Boxes
  const terms = box("I confirm the delivery is for export");
  const inWizard = await run(screensApp([{ els: [{ ...terms, required: true }, NEXT] }, { els: [button("Back"), CREATE] }], byWizard), flow(step("s1", [fill(terms, "true"), N]), step("s2", [commit])), { requirements: [], ask: answers({ [terms.name]: "true" }) });
  check("a box on a screen that is not the commit's is in the question [V3]", asked(inWizard) === terms.name && inWizard.app.saved[0]?.[terms.name] === true && !inWizard.approvals[0].boxes, inWizard.shown);
  const ready = box("Keep me posted", { required: true, checked: true });
  check("a box that is ticked already is a choice that shows something: it is asked about [V3, V12]", asked(await run(savingApp([ready, CREATE]), flow(step("s1", [commit])), { requirements: [], ask: nobody })) === "Keep me posted");
  const exempt = box("This account is exempt from the travel policy");
  const picky = (els: SemanticElement[]) => { const app = Object.assign(fakeApp(pageWith(els, FORM), (_n, a) => { const b = a.page.fields.find((x) => x.role === "checkbox")!; if (!b.checked) return a.show([...a.page.elements.filter((e) => e.key !== b.key && e !== CREATE), { ...b, invalid: true }, CREATE], { ...FORM, alerts: ["Tick the box"] }); app.saved.push(Object.fromEntries(a.page.fields.map((x) => [x.name, x.checked ?? x.value]))); a.show([], { url: "/app/o/1", heading: "O-1", definitions: [1, 2, 3].map((i) => ({ label: `${i}`, value: "x" })) }); }), { saved: [] as Record<string, unknown>[] }); return app; };
  const some = picky([DM, { ...exempt, name: "Extra handling", key: "checkbox:extra" }, CREATE]);
  const second = await run(some, flow(step("s1", [fill(DM, "{{req:r1}}"), commit])), { requirements: [R1], ask: TOM_SAYS, approve: (q) => ({ decision: "granted", ticked: (q.boxes ?? []).map((b) => b.key) }) });
  check("a box the application asks for after the approval goes into a second one [V4, R4-C6]", second.approvals.length === 2 && !second.approvals[0].boxes && /something for you to tick/.test(second.approvals[1].summary) && second.approvals[1].boxes?.[0].name === "Extra handling" && some.saved[0]?.["Extra handling"] === true, second.shown);
  const gid = await run(savingApp([AMOUNT.need && text("Amount"), terms, CREATE]), flow(step("s1", [AMOUNT.fill, fill(terms, "true"), commit])), { requirements: [AMOUNT.need], ...GID });
  check("Get It Done returns the boxes of the commit screen for its own approval [V3]", gid.boxes?.map((b) => `${b.name}:${b.statement}`).join() === `${terms.name}:true` && gid.app.page.fields[1].checked === false, gid.shown);
  const live = liveCommit(gid.app.driver, commit)!;
  const tickedRun = await run(gid.app, flow(step("s1", [commit])), { requirements: [AMOUNT.need], actor: "human", policy: { steps: ["s1"], approved: live, approvedValues: shownValues(gid.app.page, gid.entered!), ticked: [terms.name], leave: [] } });
  const tabs = screensApp([{ els: [tab("Main", true), tab("Terms", false), DM, CREATE] }, { els: [tab("Main", false), tab("Terms", true), terms, CREATE] }], byTabs("Main", "Terms"));
  const behind = await run(tabs, flow(step("s1", [fill(terms, "true"), fill(DM, "{{req:r1}}"), commit])), { requirements: [R1], ask: TOM_SAYS, approve: (q) => ({ decision: "granted", ticked: (q.boxes ?? []).map((b) => b.key) }) });
  check("a box behind another tab of the commit screen is in the approval as well, with its tab open [V3]", !asked(behind).includes(terms.name) && behind.approvals[0]?.boxes?.[0].name === terms.name && tabs.saved[0]?.[terms.name] === true, behind.shown);
  check("the commit step after Get It Done ticks exactly the ones that were ticked there, without asking again [V3]", tickedRun.app.saved[0]?.[terms.name] === true && !tickedRun.approvals.length && tickedRun.ledger.find((e) => e.after)?.decidedBy === "person", tickedRun.shown);
}

// ─────────────── V4, V6, V7: the gate ───────────────

async function gateCases() {
  const bySave = (n: string, at: number) => (n === "Save and continue" ? at + 1 : n === "Back" ? at - 1 : undefined);
  const saving = click("Save and continue", { targetCommit: true });
  const plan = (first: Action) => flow(step("s1", [fill(DM, "{{req:r1}}"), first]), step("s2", [NOTE.fill, commit]));
  const two = (first: Action, back: boolean, o: Options = {}) => {
    const app = screensApp([{ els: [DM, first === saving ? SAVE : NEXT] }, { els: [text("Delivery note"), ...(back ? [button("Back")] : []), DM && first === saving && back ? SAVE : CREATE, CREATE] }], first === saving ? bySave : byWizard, { onEntry: (n) => { if (n === "Delivery note") app.change(DM.key, { value: HELEN }); return undefined; } });
    return run(app, plan(first), { requirements: [R1, NOTE.need], ask: TOM_SAYS, ...o }).then((r) => ({ ...r, saved: app.saved }));
  };
  const saved = await two(saving, false);
  check("a control that saves and continues ends nothing: the answer still has to be read before the last commit, and where nothing shows it the run ends [V6, X1, R4-C1]", saved.approvals.length === 1 && !saved.saved.length && /Decision-maker \(Synforma cannot see whether/.test(saved.error ?? ""), saved.shown);
  const auto = await two(saving, false, { policy: { commits: "auto" } });
  check("where nobody approves, the run ends in front of the last click [V6, R4-C1]", !auto.saved.length && /Decision-maker \(Synforma cannot see whether the form still holds your answer/.test(auto.error ?? ""), auto.shown);
  const next = await two(N, true);
  check("where the form has a way back, the answer is read there, and another value stops the run [V6]", !next.saved.length && /Decision-maker \(it no longer holds your answer\)/.test(next.error ?? "") && next.app.page.fields[0].name === "Delivery note", next.shown);

  // A line added in the middle
  for (const where of ["the same screen", "an earlier screen"]) {
    const line = button("Add line");
    const here = where === "the same screen";
    const app = screensApp(here ? [{ els: [DM, text("Delivery note"), line, CREATE] }] : [{ els: [DM, NEXT] }, { els: [text("Delivery note"), line, button("Back"), CREATE] }], byWizard);
    const perform = app.driver.perform.bind(app.driver);
    app.driver.perform = async (a, c) => { const r = await perform(a, c); if (r.ok && a.targetName === "Add line") { app.page = { ...app.page, alerts: ["Line added"] }; r.page = app.page; } return r; };
    const add = click("Add line", { targetCommit: false });
    const r = await run(app, here ? flow(step("s1", [fill(DM, "{{req:r1}}"), add, NOTE.fill, commit])) : flow(step("s1", [fill(DM, "{{req:r1}}"), N]), step("s2", [add, NOTE.fill, commit])), { requirements: [R1, NOTE.need], ask: TOM_SAYS });
    check(`a control that adds a line ends nothing either, with the answer on ${where} [V6, R4-C1]`, asked(r) === "Decision-maker" && r.approvals.length === 2 && /Decision-maker=Tom/.test(rows(r, 1)) && app.saved[0]?.["Decision-maker"] === TOM, r.shown);
  }
  // A confirmation
  for (const changed of [false, true]) {
    const confirm = button("Confirm", { dialogName: "Create this opportunity?" });
    let held: SemanticElement[] = [];
    const sent: string[] = [];
    const app = fakeApp(pageWith([DM, text("Delivery note"), CREATE], FORM), (n, a) => {
      if (n === "Create opportunity") { held = a.page.fields.map((x) => (x.key === DM.key && changed ? { ...x, value: HELEN } : x)); a.show([...held, CREATE, confirm], { ...FORM, dialogs: ["Create this opportunity?"] }); }
      if (n === "Confirm") { sent.push(held[0].value!); a.show([], { url: "/app/o/1", heading: "O-1", definitions: [1, 2, 3].map((i) => ({ label: `${i}`, value: "x" })) }); }
    });
    const r = await run(app, flow(step("s1", [NOTE.fill, fill(DM, "{{req:r1}}"), commit, click("Confirm", { targetCommit: true, targetDialog: "Create this opportunity?" })])), { requirements: [R1, NOTE.need], ask: TOM_SAYS });
    check(changed ? "a confirmation is held to the answers: another value stops the run [V6, R4-C1]" : "a confirmation belongs to the same record: nothing is asked twice, and its approval has the values [V6, R4-C1]", changed ? !sent.length && /no longer holds/.test(r.error ?? "") : asked(r) === "Decision-maker" && sent.join() === TOM && r.approvals.length === 2 && /Decision-maker=Tom/.test(rows(r, 1)), r.shown);
  }
  // Stepping back only where a plain "Next" led on
  const noReturn = await run(screensApp([{ els: [DM, SAVE] }, { els: [text("Delivery note"), button("Back"), CREATE] }], bySave), plan(saving), { requirements: [R1, NOTE.need], ask: TOM_SAYS });
  check("the run steps back to read only where it can come here again without submitting [V6]", !noReturn.app.clicked.includes("Back") && /Decision-maker \(Synforma cannot see whether/.test(noReturn.error ?? ""), noReturn.shown);

  // An answer brings up a field on a tab the run has seen [V6, R4-C9]
  const approver = people("Approver", { value: HELEN, required: true });
  const main = [tab("Main", true), tab("Delivery", false), text("Amount"), CREATE];
  const screens = [{ els: main }, { els: [tab("Main", false), tab("Delivery", true), DM, CREATE] }];
  const tabs = screensApp(screens, byTabs("Main", "Delivery"), { onEntry: (n) => { if (n === "Decision-maker") screens[0].els = [...main, approver]; return undefined; } });
  const brought = await run(tabs, flow(step("s1", [AMOUNT.fill, open("Delivery"), fill(DM, "{{req:r1}}"), commit])), { requirements: [R1, AMOUNT.need], ask: TOM_SAYS });
  check("every tab is read again before the commit: a field an answer brought up on one the run has seen is asked about [V6, R4-C9]", asked(brought) === "Decision-maker | Approver" && !tabs.saved.length, brought.shown);

  // What the approval shows is read then [V6, R4-C12]
  const review = (definitions: { label: string; value: string }[]) => screensApp([{ els: [text("Amount"), NEXT] }, { els: [text("Delivery note"), CREATE], extra: { definitions } }], byWizard, { onEntry: () => undefined });
  const shows = async (definitions: { label: string; value: string }[]) => rows(await run(review(definitions), flow(step("s1", [AMOUNT.fill, N]), step("s2", [NOTE.fill, commit])), { requirements: [AMOUNT.need, NOTE.need] })).split("; ")[0];
  check("a value the review screen shows otherwise is shown as it is there [V6, R4-C12]", (await shows([{ label: "Amount", value: "500" }])) === "Amount=500 (changed n1)" && (await shows([{ label: "Amount", value: "Confirmed" }])) === "Amount=Confirmed (rule n1)" && (await shows([])) === "Amount=Confirmed (rule, unread n1)", await shows([{ label: "Amount", value: "500" }]));

  const pk = box("Primary key", { group: "Columns", description: "Columns" });
  const key = bound(text("Column name"), "n2");
  const pkRun = await run(screensApp([{ els: [text("Column name"), pk, NEXT] }, { els: [CREATE], extra: { definitions: [{ label: "Primary key", value: "Confirmed" }] } }], byWizard), flow(step("s1", [key.fill, fill(pk, "{{req:n1}}"), N]), step("s2", [commit])), { requirements: [routine("n1", "A primary key column"), key.need] });
  check("a line that names a box and shows another field's value says nothing about the tick [V6]", /Primary key=true \(rule, unread n1\)/.test(rows(pkRun)), rows(pkRun));

  // A routine field that drifts while the form is filled [V6, records-R4-1]
  const q = (extra: Partial<SemanticElement> = {}) => text("Quantity", { region: "Items (0 of 2 complete)", ...extra });
  const qty = bound(q(), "n1");
  const costs = bound(text("Cost code"), "n2");
  for (const [what, drift, url] of [["its section counts", { region: "Items (2 of 2 complete)" }, FORM.url], ["its label loses \"(required)\"", { name: "Quantity", key: "textbox:quantity-2" }, FORM.url], ["an autosave gives the form an address", {}, "/app/drafts/17"]] as [string, Partial<SemanticElement>, string][]) {
    const first = what.startsWith("its label") ? q({ name: "Quantity (required)", key: "textbox:quantity-required" }) : q();
    const app = savingApp([first, text("Cost code"), CREATE], {}, undefined, (n, a) => { if (n === "Cost code") a.show(a.page.elements.map((x) => (x.key === first.key ? { ...x, ...drift, value: "1" } : x)), { ...FORM, url }); });
    const r = await run(app, flow(step("s1", [fill(first, "{{req:n1}}"), costs.fill, commit], { route: undefined })), { requirements: [qty.need, costs.need] });
    check(`the approval shows what a field holds now although ${what} [V6, records-R4-1]`, rows(r).includes(`${first.name}=1 (changed n1)`), rows(r) + r.shown);
  }
  const moving = savingApp([q(), CREATE]);
  const reapproved = await run(moving, flow(step("s1", [qty.fill, commit])), { requirements: [qty.need], approve: (_q, a, n) => { if (n === 1) a.show([{ ...a.page.fields[0], value: "1", region: "Items (2 of 2 complete)" }, CREATE], FORM); return "granted"; } });
  check("a value that changed together with its section after the approval is approved again [V6, records-R4-1]", reapproved.approvals.length === 2 && /Quantity=1 \(changed/.test(rows(reapproved, 1)), reapproved.shown);
  const vanishing = savingApp([q(), CREATE]);
  const vanished = await run(vanishing, flow(step("s1", [qty.fill, commit])), { requirements: [qty.need], approve: (_q, a, n) => { if (n === 1) a.show([CREATE], FORM); return "granted"; } });
  check("so is a form on which the approved field is gone [V6]", vanished.approvals.length > 1 && /unread/.test(rows(vanished, 1)), vanished.shown);

  const kept = savingApp([text("Region", { required: true, value: "EMEA" }), CREATE]);
  const keptAgain = await run(kept, flow(step("s1", [commit])), { requirements: [], approve: (_q, a, n) => { if (n === 1) a.show([text("Region", { required: true, value: "APAC" }), CREATE], FORM); return "granted"; } });
  check("also where the form held the value already", keptAgain.approvals.length === 2 && rows(keptAgain, 1) === "Region=APAC (changed)", rows(keptAgain, 1) + keptAgain.shown);

  const appearing = savingApp([text("Amount"), CREATE]);
  const arrived = await run(appearing, flow(step("s1", [AMOUNT.fill, commit])), { requirements: [AMOUNT.need], ask: nobody, approve: (_q, a, n) => { if (n === 1) a.show([...a.page.elements, text("Box 9", { required: true })], FORM); return "granted"; } });
  check("a required field that appears while the approval is open is asked about before the click [V4, V6]", asked(arrived) === "Box 9" && !appearing.saved.length, arrived.shown);
  const behind = screensApp([{ els: [tab("Main", true), tab("Delivery", false), text("Amount"), CREATE] }, { els: [tab("Main", false), tab("Delivery", true), text("Delivery note"), CREATE] }], byTabs("Main", "Delivery"), { onEntry: (n) => { if (n === "Delivery note") behind.change("textbox:amount", { value: "500" }); return undefined; } });
  const looked = await run(behind, flow(step("s1", [AMOUNT.fill, open("Delivery"), NOTE.fill, commit])), { requirements: [AMOUNT.need, NOTE.need] });
  check("what the run reads behind a tab before the click is what the approval shows [V6]", /Amount=500 \(changed n1\)/.test(rows(looked)), rows(looked) + looked.shown);
  const empty = savingApp([text("Amount"), CREATE]);
  const unseen = await run(empty, flow(step("s1", [AMOUNT.fill, commit])), { requirements: [AMOUNT.need], actor: "human", policy: { steps: ["s1"], approved: liveCommit(empty.driver, commit)!, approvedValues: { fields: [], read: {} } } });
  check("an approval given outside the run covers no value it did not show [V4]", unseen.approvals.length === 1 && rows(unseen) === "Amount=Confirmed (rule n1)", unseen.shown);

  // [V7]
  const submit = (commits: "ask" | "auto") => run(fakeApp(pageWith([people("Counterpart", { value: HELEN }), button("Submit request")], { ...FORM, heading: "Request" }), (_n, a) => a.show([text("Delivery note"), button("Done")], { url: "/app/note", heading: "Note" })), flow(step("s1", [click("Submit request")]), step("s2", [NOTE.fill], { route: "/app/note" })), { requirements: [R1, NOTE.need], ask: TOM_SAYS, policy: { commits } });
  const [ask, off] = [await submit("ask"), await submit("auto")];
  check("the gate holds before the first fill: the approval says that a requirement has no answer [V7, R4-C11]", ask.approvals[0]?.statements?.[0].requirementId === "r1" && /"Counterpart" may be about it/.test(ask.approvals[0].summary), JSON.stringify(ask.approvals));
  check("and with approvals off the run ends in front of it [V7, R4-C11]", !off.app.clicked.length && /Requirement 1/.test(off.error ?? ""), off.shown);
  const onTheWay = (commits: "ask" | "auto") => run(savingApp([button("Create refund")], { url: "/app/pay", heading: "Payment" }, (n, a) => { if (n === "Create refund") a.show([DM, CREATE], FORM); }), flow(step("s1", [click("Create refund", { targetCommit: false })], { route: "/app/pay" }), step("s2", [fill(DM, "{{req:r1}}"), commit])), { requirements: [R1], ask: TOM_SAYS, policy: { commits } });
  const [way, closed] = [await onTheWay("ask"), await onTheWay("auto")];
  check("of a requirement whose field is still to come it says that, and states nothing [V7]", way.approvals[0].statements?.[0].pending === true && /has no answer yet/.test(way.approvals[0].summary) && !/you have judged it/.test(way.approvals[0].summary) && !way.approvals[1].statements && way.outcome === "completed", way.approvals[0]?.summary);
  check("with approvals off it ends there as well [V7]", !closed.app.clicked.length && /not yet reached/.test(closed.error ?? ""), closed.shown);

  // The last commit without a word that it was accepted
  const sent = savingApp([DM, CREATE, button("Submit request")]);
  const create = sent.driver.perform.bind(sent.driver);
  sent.driver.perform = async (a, c) => { const r = await create(a, c); if (r.ok && a.targetName === "Create opportunity") { sent.show([{ ...DM, value: HELEN }, button("Submit request")], { ...FORM, alerts: ["Opportunity O-1 is on its way"] }); r.page = sent.page; } return r; };
  const unsaid = await run(sent, flow(step("s1", [fill(DM, "{{req:r1}}"), commit]), step("s2", [click("Submit request")])), { requirements: [R1], ask: TOM_SAYS });
  check("an answer stands until the application says that it took the last commit [V6]", asked(unsaid) === "Decision-maker" && !sent.clicked.includes("Submit request") && /no longer holds your answer/.test(unsaid.error ?? ""), unsaid.shown);
  const code = bound(text("Table name"));
  const taken = await run(savingApp([text("Table name"), NEXT], {}, (_n, a) => a.show([{ ...a.page.fields[0], invalid: true }, NEXT], { ...FORM, alerts: ["This name is taken"] })), flow(step("s1", [code.fill, N])), { requirements: [code.need], ask: nobody });
  check("what the application refuses a second time is the person's [V2]", taken.app.clicked.length === 2 && /Table name/.test(taken.error ?? ""), taken.shown);
  const label = savingApp([DM, CREATE], {}, undefined, (_n, a) => a.show([{ ...DM, name: "Contact for Tom Reyes", value: HELEN }, CREATE], FORM));
  const renamed = await run(label, flow(step("s1", [fill(DM, "{{req:r1}}"), commit])), { requirements: [R1], ask: TOM_SAYS });
  check("the reason a run gives holds no value of a person's either [records-R4-15]", Boolean(renamed.reason) && !/Reyes/.test(`${renamed.reason} ${renamed.error}`), renamed.reason);

  // Approvals off names what goes along undecided [R4-C13]
  const locked = stage("Approval status", { value: "Approved", disabled: true });
  const auto2 = await run(savingApp([locked, text("Amount"), CREATE]), flow(step("s1", [AMOUNT.fill, commit])), { requirements: [AMOUNT.need], ask: nobody, policy: { commits: "auto" } });
  const ask2 = await run(savingApp([locked, text("Amount"), CREATE]), flow(step("s1", [AMOUNT.fill, commit])), { requirements: [AMOUNT.need], ask: nobody });
  check("a judgment field the form holds locked is named in the approval, and ends a run nobody approves [R4-C13]", !auto2.app.saved.length && /Approval status \(the form does not let it be changed\)/.test(auto2.error ?? "") && ask2.approvals[0].undecided?.[0].name === "Approval status", auto2.shown + ask2.shown);
  const refusing = savingApp([text("Zip"), NEXT], {}, (_n, a) => a.show([text("Zip", { invalid: true }), NEXT], { ...FORM, alerts: ["Zip is missing"] }));
  const why = await run(refusing, flow(step("s1", [N])), { requirements: [], ask: nobody });
  check("the question says what the application said about the field [R4-C13]", why.questions[0]?.fields[0].refused === "Zip is missing", JSON.stringify(why.questions));
}

// ─────────────── V8, V9, V10: what is said ───────────────

async function sayingCases() {
  // [V8]
  const express = list("Delivery mode", ["Express", "Standard"]);
  const named = await run(savingApp([express, text("Table name"), CREATE], {}), flow(step("s1", [fill(express, "{{req:n1}}"), fill(text("Table name"), "{{req:n2}}"), commit])), { requirements: [routine("n1", "Delivery is Standard"), routine("n2", "A table name")] });
  check("the approval names the requirement of every value an agent entered [V8, INV4-12, records-R4-2]", rows(named) === "Delivery mode=Standard (rule n1); Table name=Confirmed (rule n2)", rows(named));
  const tier = list("Tier", ["Gold", "Silver"]);
  const unnamed = await run(savingApp([tier, CREATE]), flow(step("s1", [fill(tier, "{{req:n1}}"), commit])), { requirements: [routine("n1", "Support level (Gold or Silver)")], ask: nobody });
  check("a choice that shares no word with its requirement is not entered for it at all [U2, records-R4-2]", asked(unnamed) === "Tier" && !unnamed.ledger.length, unnamed.shown);
  const rls = f("Row level security", "switch", { checked: false });
  const p = await planned("1. Row level security enabled\n2. A policy name", [text("Title"), rls, text("Policy name"), CREATE], { "Row level security": ["textbox:policy-name"] });
  const values = p.workflow.steps.flatMap((s) => s.actions).filter((a) => a.kind === "check").map((a) => a.value).join();
  check("a switch that shows other fields is turned on for the requirement it is mapped to, once [V8, records-R4-2]", values === "{{req:r1}}", values);

  // [V9]
  const tabs = (scope: Options) => { const app = screensApp([{ els: [tab("Main", true), tab("More", false), text("Amount"), DM, CREATE] }, { els: [tab("Main", false), tab("More", true), list("Approval status", ["Granted"], { value: "Granted" }), CREATE] }], byTabs("Main", "More")); return run(app, flow(step("s1", [AMOUNT.fill, fill(DM, "{{req:r1}}"), commit])), { requirements: [R1, AMOUNT.need], ...scope }); };
  const [gid, single] = [await tabs(GID), await tabs(STEP)];
  check("Get It Done names what it left behind a closed tab [V9, R4-C10]", gid.left.join() === "Decision-maker: left for you,Approval status: left for you" && gid.events.filter((e) => e.data?.skippedJudgment).length === 2, gid.shown);
  check("so does the approval of a single step [V9, R4-C10]", single.approvals[0].undecided?.map((u) => u.name).join() === "Decision-maker,Approval status", JSON.stringify(single.approvals));
  const wizard = await run(screensApp([{ els: [tab("Main", true), tab("More", false), text("Amount"), NEXT] }, { els: [tab("Main", false), tab("More", true), list("Approval status", ["Granted"]), NEXT] }], byTabs("Main", "More")), flow(step("s1", [AMOUNT.fill, N])), { requirements: [AMOUNT.need], ...STEP });
  check("and a step that commits nothing names it in its result [V9]", wizard.left.join() === "Approval status: left for you", wizard.shown);
  const locked = stage("Funding stage", { value: "Approved", disabled: true });
  const held = await run(savingApp([locked, text("Amount"), CREATE]), flow(step("s1", [fill(locked, "{{req:r2}}"), AMOUNT.fill, commit])), { requirements: [R2, AMOUNT.need], ...GID });
  check("a judgment field the form holds locked is in what Get It Done returns for its approval [V9, records-R4-4]", held.undecided?.map((u) => `${u.name}: ${u.why}`).join() === "Funding stage: the form does not let it be changed", JSON.stringify(held.undecided));

  // [records-R4-11]
  const placed = savingApp([text("Amount"), NEXT], {}, (_n, a) => a.show([DM, CREATE], { ...FORM, alerts: ["Order 4711 placed"] }));
  const order = await run(placed, flow(step("s1", [AMOUNT.fill, N]), step("s2", [fill(DM, "{{req:r1}}"), commit])), { requirements: [R1, AMOUNT.need], ask: nobody });
  check("\"submitted nothing\" is not said when the application has said that it took something [V9, records-R4-11]", /The application said: "Order 4711 placed"\./.test(order.error ?? "") && !/submitted nothing/.test(order.error ?? "") && order.said === "Order 4711 placed", order.error);

  // [V10, records-R4-10, R4-12]
  const budget = text("Budget €", { required: true });
  const unit = await run(savingApp([budget, CREATE]), flow(step("s1", [commit])), { requirements: [], context: { "Budget %": "5" }, personKeys: ["Budget %"], ask: nobody });
  check("an entry for another unit is no answer [V10, records-R4-10]", asked(unit) === "Budget €" && !unit.app.saved.length, unit.shown);
  const title = text("Opportunity name", { required: true });
  for (const [what, plan] of [["a fill of the plan", [byKey(title), commit]], ["a bound fill of the plan", [fill(title, "{{req:n1}}"), commit]], ["no fill in the plan", [commit]]] as [string, Action[]][]) {
    const r = await run(savingApp([title, CREATE]), flow(step("s1", plan)), { requirements: [routine("n1", "An opportunity name")], context: { opportunityName: "Project Falcon" }, personKeys: ["opportunityName"], ask: nobody });
    check(`what a person wrote for a field goes in as theirs, with ${what}, and into no event [V10, V11, records-R4-12]`, asked(r) === "" && /^Opportunity name=Project Falcon \(context/.test(rows(r)) && r.ledger.find((e) => e.after)?.decidedBy === "person" && !/Falcon/.test(r.text), r.shown + rows(r));
  }
}

// ─────────────── earlier runs, and approvals given outside ───────────────

async function earlierCases() {
  const note = text("Internal note");
  const made = bound(note);
  const app = (value: string, extra: Partial<SemanticElement> = {}) => savingApp([{ ...note, required: true, value, ...extra }, CREATE]);
  const first = (await run(savingApp([note, CREATE]), flow(step("s1", [made.fill, commit])), { requirements: [made.need], approve: () => "denied" })).ledger;
  const source = async (ledger: LedgerEntry[], a: FakeApp) => (await run(a as ReturnType<typeof app>, flow(step("s1", [commit])), { requirements: [], earlier: ledger })).approvals[0]?.fields?.[0].source;
  check("what an earlier run made up is not shown as the form's own [records-R4-8]", (await source(first, app("Confirmed"))) === "rule" && (await source([], app("Confirmed"))) === "application");
  check("also when its label has changed [records-R4-8]", (await source(first, app("Confirmed", { name: "Internal note (required)", key: "textbox:internal-note-required" }))) === "rule");
  const number = first.map((e) => (e.after ? { ...e, after: { ...e.after, value: "100" } } : e));
  check("or the application writes the number in another way [records-R4-8]", (await source(number, app("100.00"))) === "rule");
  check("but not when the field holds something else by now, when the entry was taken back, or when it failed [records-R4-15]", (await source(first, app("Typed since"))) === "application" && (await source(first.map((e) => ({ ...e, rolledBackAt: 1 })), app("Confirmed"))) === "application" && (await source(first.map((e) => ({ ...e, result: "failed" as const })), app("Confirmed"))) === "application");
  const answer = (await run(savingApp([DM, CREATE]), flow(step("s1", [fill(DM, "{{req:r1}}")])), { requirements: [R1], ask: TOM_SAYS })).ledger.map((e) => ({ ...e, action: { ...e.action, targetName: "Internal note", targetRole: "textbox" as const } }));
  check("a person's answer belongs to the run it was given in [V10]", (await source(answer, app(TOM))) === "application");

  // An approval given outside the run is held to its values right before the click as well [records-R4-15]
  const amount = text("Amount");
  const moving = savingApp([{ ...amount, value: "5" }, CREATE]);
  const approved = liveCommit(moving.driver, commit)!;
  const approvedValues = shownValues(moving.page, [{ key: amount.key, name: "Amount", label: "Amount", value: "5", source: "rule" }]);
  const perform = moving.driver.perform.bind(moving.driver);
  let changed = false;
  moving.driver.perform = (a, c) => { if (a.kind === "click" && !changed) { changed = true; moving.show([{ ...amount, value: "5000" }, CREATE], FORM); } return perform(a, c); };
  const r = await run(moving, flow(step("s1", [commit])), { requirements: [], actor: "human", policy: { steps: ["s1"], approved, approvedValues, leave: [] } });
  check("a value that changes between the look and the click is approved again [records-R4-15]", r.approvals.length === 1 && rows(r) === "Amount=5000 (changed)", r.shown);
  const key = savingApp([{ ...CREATE, key: "button:create-opportunity-2" }]);
  const byKeyOnly = await run(key, flow(step("s1", [commit])), { requirements: [], actor: "human", policy: { steps: ["s1"], approved: { ...liveCommit(key.driver, commit)!, key: "button:create-opportunity" } } });
  check("an approval counts for the very control, not for one of its name [records-R4-15]", byKeyOnly.approvals.length === 1, byKeyOnly.shown);
  const leave = await run(savingApp([DM, CREATE]), flow(step("s1", [commit])), { requirements: [R1], actor: "human", policy: { steps: ["s1"], leave: ["Decision-maker"], approved: liveCommit(savingApp([DM, CREATE]).driver, commit)! } });
  check("the commit step after an approval looks at no field that was left, and lists none as new [INV4-13]", !leave.leftForYou && leave.app.saved.length === 1 && !leave.approvals.length, leave.shown);
  const other = asHeldNow(pageWith([text("Notes", { region: "Delivery", value: "x" })], FORM), [{ key: "textbox:notes", name: "Notes", label: "Notes", section: "Account", value: "y", source: "rule" }]);
  check("a field of that name in another section is another one: the value is unread [V6]", other[0].unread === true && other[0].value === "y", JSON.stringify(other));
}

void (async () => {
  await everyFormCases();
  await boundCases();
  await choiceCases();
  await gateCases();
  await sayingCases();
  await earlierCases();
  console.log(failed ? `\n${failed} check(s) failed` : "\nALL PASS");
  process.exit(failed ? 1 : 0);
})();
