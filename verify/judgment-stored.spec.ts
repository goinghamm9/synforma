/**
 * What is kept of a person's decision and what an approval shows, after a third review: an approval given outside a run
 * shows what the form holds now and counts for that; nothing a person typed is stored in an event, a signal, an audit
 * entry, an approval record or an export; a run says what it left and how it ended. The ids in brackets are that review's
 * findings. Run from the repository root: npx tsx verify/judgment-stored.spec.ts
 */
import React from "react";
import { renderToString } from "react-dom/server";
import { JudgmentStop } from "../components/demo/judgment-stop";
import { sourceText } from "../components/trust/value-source";
import { CHANGED_SINCE, CHOOSE, endText, finished, personKeysOf, PersonValues, storedApproval, storedPayload } from "../lib/synforma/engine/judgment";
import { choiceFieldsOf } from "../lib/synforma/engine/choices";
import { HumanObserver } from "../lib/synforma/engine/observer";
import { asHeldNow, liveCommit, shownValues } from "../lib/synforma/engine/runner";
import type { ApprovalField, ApprovalRequest, PageModel, Program, Requirement, RunEvent, SemanticElement, StruggleSignal, Workflow } from "../lib/synforma/types";
import { pageWith } from "./fixtures/fake-app";
import { answers, BOTH, bound, box, button, click, commit, CREATE, DM, f, fill, flow, FORM, FS, HELEN, NEXT, nobody, people, PLAN, R1, R2, reqs, REQS, run, savingApp, stage, step, TOM } from "./fixtures/judgment-form";

let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail && !ok ? ` — ${detail}` : ""}`);
  if (!ok) failed += 1;
};
type Ran = Awaited<ReturnType<typeof run>>;
const rows = (r: Ran, n = 0) => (r.approvals[n]?.fields ?? []).map((x) => `${x.label}=${x.value} (${x.source})`).join("; ");
const text = (name: string, extra: Partial<SemanticElement> = {}) => f(name, "textbox", extra);
const byKey = (el: SemanticElement) => fill(el, `{{field:${el.key}}}`);
const GID = { actor: "human" as const, policy: { scope: "routine" as const, steps: ["s1"] } };
const ONE_STEP = { actor: "human" as const, policy: { steps: ["s1"] } };
const PRIVATE = "Ask Maria Lopez about her leave";

// ─────────────── an approval given outside a run ───────────────

async function approvalCases() {
  const name = text("Opportunity name");
  const entered: ApprovalField[] = [{ key: name.key, name: name.name, label: name.name, value: "Acme — Expansion", source: "suggested" }, { key: "k", name: "Segment", label: "Segment", value: "SMB", source: "rule" }];
  const at = (page: Partial<PageModel>, els: SemanticElement[] = []) => pageWith(els, { ...FORM, ...page });
  const shows = (page: PageModel) => asHeldNow(page, entered).map((x) => `${x.value} ${x.source}${x.unread ? " unread" : ""}`).join();
  const review = at({ definitions: [{ label: "Opportunity name", value: PRIVATE }, { label: "Segment", value: "SMB" }] });
  check("a review screen that shows another value under the field's name is believed [records-R3-1]", shows(review) === `${PRIVATE} changed,SMB rule`, shows(review));
  check("what no screen shows is said to be unread, with its source and the screen it was entered on [records-R3-1, V6]", shows(at({})) === "Acme — Expansion suggested unread,SMB rule unread" && sourceText({ source: "rule", on: "Step 1", unread: true }) === "Chosen by Synforma's rules. Entered earlier on “Step 1”, not visible here", shows(at({})));
  const drifted = [{ ...name, name: "Opportunity name (required)", key: "textbox:opportunity-name-required", region: "Basics (1 of 2 complete)", value: "7" }];
  check("a field whose label or section has changed while the form was filled is still that field [records-R4-1]", asHeldNow(at({}, drifted), [{ ...entered[0], section: "Basics (0 of 2 complete)", role: "textbox" }]).map((x) => `${x.value} ${x.source}`).join() === "7 changed" && shownValues(at({}, drifted), [{ ...entered[0], section: "Basics (0 of 2 complete)", role: "textbox" }]).read["Opportunity name"] === "7");
  const typed = asHeldNow(at({}, [{ ...name, value: PRIVATE }]), entered);
  check("a value the person typed over is shown to them, without saying who changed it [records-R3-2]", typed[0].value === PRIVATE && typed[0].source === "changed" && /^Changed since/.test(sourceText(typed[0])) && !/application/i.test(sourceText(typed[0])), sourceText(typed[0]));
  const stored = storedApproval({ stepId: "s", title: "Create", summary: "", payload: Object.fromEntries(typed.map((x) => [x.label, x.value])), fields: typed });
  check("and never stored: neither in the event nor in the record [records-R3-2]", storedPayload(typed)["Opportunity name"] === CHANGED_SINCE && !JSON.stringify(stored).includes("Maria") && stored.payload.Segment === "SMB", JSON.stringify(stored));
  const changedLater = await run(savingApp([{ ...name, value: "" }, CREATE]), flow(step("s1", [bound(name).fill, commit])), { requirements: [bound(name).need], approve: (_q, a, n) => { if (n === 1) a.show([{ ...name, value: PRIVATE }, CREATE], FORM); return "granted"; } });
  check("the runner's own second request shows it the same way, and its event does not hold it [records-R3-2]", changedLater.approvals.length === 2 && rows(changedLater, 1) === `Opportunity name=${PRIVATE} (changed)` && !/Maria/.test(changedLater.text), changedLater.text);

  // [records-R3-13]
  const amount = text("Amount");
  const again = async (after: string) => {
    const app = savingApp([{ ...amount, value: "5" }, CREATE]);
    const approved = liveCommit(app.driver, commit)!;
    const approvedValues = shownValues(app.page, [{ key: amount.key, name: "Amount", label: "Amount", value: "5", source: "rule" }]);
    app.show([{ ...amount, value: after }, CREATE], FORM);
    return run(app, flow(step("s1", [commit])), { requirements: [], actor: "human", policy: { steps: ["s1"], approved, approvedValues, leave: [] } });
  };
  const [same, other] = [await again("5"), await again("5000")];
  check("an approval given outside the run counts for the values it showed: another one is shown before the click [records-R3-13]", same.approvals.length === 0 && same.app.saved.length === 1 && other.approvals.length === 1 && rows(other) === "Amount=5000 (changed)" && /holds other values now/.test(other.approvals[0].summary), same.shown + other.shown);

  // [records-R3-8]
  const code = text("Cost code", { required: true });
  const app = savingApp([code, CREATE]);
  const assist = await run(app, flow(step("s1", [bound(code).fill])), { requirements: [bound(code).need], ...ONE_STEP });
  const later = (earlier: Ran["ledger"]) => run(app, flow(step("s1", [byKey(code), commit])), { requirements: [], ...GID, earlier });
  check("a value an earlier call of the guided run made up is not shown as the form's own [records-R3-8]", (await later(assist.ledger)).entered?.[0].source === "rule" && (await later([])).entered?.[0].source === "application", JSON.stringify(assist.ledger));
}

// ─────────────── what a run says about what it left, and how it ended ───────────────

async function endingCases() {
  // [records-R3-6]
  const amount = bound(text("Amount"));
  const noField = await run(savingApp([text("Amount"), CREATE]), flow(step("s1", [amount.fill, commit])), { requirements: [R1, amount.need], ...GID });
  check("Get It Done tells of a flagged requirement that no field answers, for its approval [records-R3-6]", noField.statements?.[0].requirementId === "r1" && noField.events.some((e) => JSON.stringify(e.data?.statements) === '["r1"]'), noField.shown);
  // [records-R3-7]
  const approved = button("Approved");
  const plan = flow(step("s1", [click("Approved"), amount.fill, commit]));
  const agent = await run(savingApp([approved, text("Amount"), CREATE]), plan, { requirements: [R2, amount.need], ask: BOTH });
  const note = renderToString(React.createElement(JudgmentStop, { result: agent }));
  check("a button called like an accepted value is left with advice that works [records-R3-7]", agent.left.join() === `Approved: ${CHOOSE}` && note.includes(CHOOSE) && !/answer the question|did not give/.test(note), note);
  const gid = await run(savingApp([approved, text("Amount"), CREATE]), plan, { requirements: [R2, amount.need], ...GID });
  check("Get It Done lists it with what it left [records-R3-7]", gid.events.some((e) => e.data?.skippedJudgment === "Approved") && gid.left.length === 1, gid.text);
  // [records-R3-10]
  const zip = text("Zip", { required: true });
  const blocked = (alerts: string[]) => savingApp([zip, NEXT], {}, (_n, a) => a.show([{ ...zip, value: a.page.fields[0].value }, NEXT], { ...FORM, alerts }));
  const step1 = flow(step("s1", [bound(zip).fill, click("Next", { targetCommit: false })]));
  const refused = await run(blocked(["This customer is blocked"]), step1, { requirements: [bound(zip).need], ...ONE_STEP });
  const taken = await run(blocked(["Draft saved"]), step1, { requirements: [bound(zip).need], ...ONE_STEP });
  check("a step whose last click the application refused is not done, and the end says why [records-R3-10]", !finished(refused) && /did not accept "Next": This customer is blocked/.test(endText(refused)) && finished(taken), refused.shown + taken.shown);
  // [records-R3-11]
  const renames = savingApp([DM, button("Save")], {}, (n, a) => { if (/^Save/.test(n)) a.show([FS, CREATE], { ...FORM, url: "/app/new2" }); }, (n, a) => { if (n === "Decision-maker") a.show(a.page.elements.map((e) => (e.role === "button" ? button("Save deal for Tom Reyes", { key: e.key }) : e)), FORM); });
  const ended = endText(await run(renames, flow(step("s1", [fill(DM, "{{req:r1}}"), click("Save", { targetCommit: true })]), step("s2", [fill(FS, "{{req:r2}}"), commit], { route: "/app/new2" })), { ask: answers({ "Decision-maker": TOM }) }));
  check("the end names a performed control once, also when its name holds the person's choice [records-R3-11]", (ended.match(/already performed/g) ?? []).length === 1, ended);
}

// ─────────────── the filter ───────────────

function filterCases() {
  const v = new PersonValues();
  v.add("Funding stage", "Allocated");
  v.add("Approver", "reyes");
  check("a one-word answer is found in the application's text whatever its capitals [records-R3-9]", v.text("Budget already allocated elsewhere") === "Budget already [Funding stage] elsewhere" && v.text("Reyes has left the company") === "[Approver] has left the company", v.text("Budget already allocated elsewhere"));
  check("and in an address or a key inside a sentence of Synforma's [records-R3-9]", v.sentence("3 requirements verified on /app/o/1?stage=allocated") === "3 requirements verified on /app/o/1?stage=[Funding stage]" && v.sentence("Re-grounded onto combobox:allocated") === "Re-grounded onto combobox:[Funding stage]", v.sentence("3 requirements verified on /app/o/1?stage=allocated"));
  // [records-R3-12]
  const k = new PersonValues();
  k.add("Stage", "Qualification");
  k.add("Status", "Approved");
  k.keep(["Qualification", "Qualification notes recorded", "Budget status confirmed (Approved or Allocated)"]);
  const titled = k.event("step_entered", { title: "Qualification" }, "Qualification");
  check("texts the program had before the answer stay as they are [records-R3-12]", titled.message === "Qualification" && titled.data?.title === "Qualification" && k.sentence('Requirement 2 ("Qualification notes recorded")') === 'Requirement 2 ("Qualification notes recorded")' && k.sentence("Requirement 2 (Budget status confirmed (Approved or Allocated))").includes("(Approved or Allocated)"), JSON.stringify(titled));
  check("what the application says is not one of them [records-R3-12]", k.event("validation_error", { alerts: ["Qualification"] }, "Qualification").message === "[Stage]" && JSON.stringify(k.event("validation_error", { alerts: ["Qualification"] }, "x").data) === '{"alerts":["[Stage]"]}');
  // [records-R3-14]
  const s = new PersonValues();
  s.add("Buyer", "Acme Corp");
  check("14.1: a field called by one small word keeps its place in a payload, filtered like any other name", JSON.stringify(s.in({ payload: { state: "for Acme Corp", "for Acme Corp": "x" } })) === '{"payload":{"state":"for [Buyer]","for [Buyer]":"x"}}' && JSON.stringify(s.in({ payload: { kind: "Acme Corp" } })) === '{"payload":{"kind":"[Buyer]"}}', JSON.stringify(s.in({ payload: { kind: "Acme Corp" } })));
  const q = new PersonValues();
  q.add("Access", "Open");
  check("14.2: curly quotes are quotes", q.sentence("Open tab “Open”") === "Open tab “[Access]”", q.sentence("Open tab “Open”"));
  const other = storedApproval({ stepId: "s", title: "t", summary: "", payload: { Buyer: "Acme Corp", "Share for Acme Corp": "5" }, fields: [{ key: "b", name: "Buyer", label: "Buyer", value: "Acme Corp", source: "person" }, { key: "textbox:share-for-acme-corp", name: "Share for Acme Corp", label: "Share for Acme Corp", value: "5", source: "rule" }] });
  check("14.3, 14.4: the names and keys of other fields are filtered in the list and in the payload", !/acme/i.test(JSON.stringify(other)) && Object.keys(other.payload).join() === "Buyer,Share for [Buyer]", JSON.stringify(other));
}

// ─────────────── the store and the guide ───────────────

async function storeCases() {
  const kept = new Map<string, string>();
  Object.assign(globalThis, { localStorage: { getItem: (k: string) => kept.get(k) ?? null, setItem: (k: string, v: string) => void kept.set(k, v), removeItem: (k: string) => void kept.delete(k) } });
  const { useSynforma } = await import("../lib/synforma/store");
  const { writtenEntries, forgetValues, noteTypedValues } = await import("../lib/synforma/store/person-values");
  const s = useSynforma.getState;
  const program = (extra: Partial<Program> = {}): Program => ({ id: "p", title: "P", objectiveText: "x", application: { name: "A", baseUrl: "/app" }, parsed: { requirements: REQS } as Program["parsed"], workflow: PLAN, graphId: "g", status: "active", planner: "heuristic", createdAt: 0, updatedAt: 0, ...extra });
  const begin = (extra: Partial<Program> = {}) => { s().resetAll(); s().upsertProgram(program(extra)); s().addRun({ id: "r", programId: "p", workflowId: "w", actor: "agent", mode: "act", startedAt: 0, interventionIds: [], requirementsMet: [], regroundings: 0 }); };
  const event = (message: string, type: RunEvent["type"] = "validation_error", data: Record<string, unknown> = {}) => s().addEvent({ runId: "r", type, data, message });

  // [records-R3-3]
  for (const [what, member] of [["tabs", (n: string, on: boolean) => f(n, "tab", { region: "Budget status", expanded: on })], ["toggle buttons", (n: string, on: boolean) => button(n, { region: "Budget status", pressed: on })]] as [string, (n: string, on: boolean) => SemanticElement][]) {
    begin({ parsed: { requirements: [R2] } as Program["parsed"] });
    const view = (on: string) => [...["Requested", "Approved", "Allocated"].map((n) => member(n, n === on)), CREATE];
    const r = await run(savingApp(view("Requested"), {}, (n, a) => { if (["Requested", "Approved", "Allocated"].includes(n)) a.show(view(n), FORM); }), flow(step("s1", [commit])), { requirements: [R2], ask: (x) => Object.fromEntries(x.fields.map((y) => [y.key, "Allocated"])), values: s().valuesOf({ programId: "p" }) });
    for (const e of r.ledger) s().addLedger(e);
    const mine = r.ledger.find((e) => e.decidedBy === "person")!;
    check(`a choice built from ${what} is recorded as its field, with the choices before and after [records-R3-3]`, mine.action.targetName === "Budget status" && mine.before?.value === "Requested" && mine.after?.value === "Allocated" && !mine.rollback.possible && rows(r) === "Budget status=Allocated (person)", JSON.stringify(mine));
    const file = JSON.parse(s().exportJSON());
    check(`and the export does not say which it was: ${what} [records-R3-3]`, !/Allocated/.test(JSON.stringify(file.ledger)), JSON.stringify(file.ledger));
    forgetValues();
    check(`after a reload the filter still knows it: ${what} [records-R3-3]`, event("Allocated is not allowed").message === "[Budget status] is not allowed", s().events.at(-1)?.message);
  }

  // [records-R3-4] The employee guide, wired as use-guide-run.ts wires it
  const observe = (requirements: Requirement[], first: SemanticElement[], then: PageModel, workflow: Partial<Workflow> = {}) => {
    begin({ parsed: { requirements } as Program["parsed"], workflow: flow() });
    let page = pageWith(first, FORM);
    const observer = new HumanObserver({ driver: { snapshot: () => ({ page, elements: new Map() }), doc: { addEventListener() {}, removeEventListener() {} }, win: {}, rectFor: () => null }, workflow: { ...flow(step("s1", [click("Next")], { anchor: { heading: FORM.heading } })), ...workflow }, requirements, sensing: false, hooks: { onPage: (p: PageModel) => noteTypedValues(s().valuesOf({ runId: "r" }), p, requirements, flow()), onEvent: (type: RunEvent["type"], data: Record<string, unknown>, stepId: string, message: string) => void s().addEvent({ runId: "r", type, data, stepId, message }), onSignal: (x: StruggleSignal) => void s().addSignal({ ...x, runId: "r" }), onStepChange() {}, onComplete() {} } } as unknown as ConstructorParameters<typeof HumanObserver>[0]);
    const tick = () => (observer as unknown as { tick: () => void }).tick();
    tick();
    page = then;
    tick();
    const now = Date.now;
    Date.now = () => now() + 9000;
    tick();
    Date.now = now;
    return { stored: JSON.stringify([s().events, s().signals]), exported: s().exportJSON(), events: s().events };
  };
  const dm = { ...DM, value: HELEN };
  const reason = text("Approval reason", { value: "Overrun on Project Falcon" });
  for (const [what, seen, leak] of [
    ["a complaint on a later screen", observe(REQS, [dm, NEXT], pageWith([CREATE], { ...FORM, alerts: ["Helen Marsh has no signing authority"] })), /Helen.Marsh/],
    ["a field that asks for a judgment by its own words only", observe([], [reason, NEXT], pageWith([reason, NEXT], { ...FORM, alerts: ['"Overrun on Project Falcon" is too short'] })), /Falcon/],
    ["the address of another page", observe(REQS, [dm, NEXT], pageWith([button("Edit")], { url: "/app/contacts?name=Helen+Marsh", heading: "Contacts", headings: ["Contacts"] })), /Helen/],
    ["the address of the outcome", observe(REQS, [dm, NEXT], pageWith([button("Edit")], { url: "/app/done/7?contact=Helen+Marsh", heading: "Done", headings: ["Done"], definitions: [{ label: "a", value: "b" }, { label: "c", value: "d" }] }), { outcomeRoutePattern: "/app/done/:id" }), /Helen/],
  ] as [string, ReturnType<typeof observe>, RegExp][]) check(`the guide stores nothing of what the person entered in a judgment field: ${what} [records-R3-4]`, seen.events.length > 1 && !leak.test(seen.stored) && !leak.test(seen.exported), leak.exec(seen.stored)?.input?.slice(0, 600));

  // [records-R3-14]
  const values = () => s().valuesOf({ programId: "p" });
  begin();
  event("went to /app/contacts?name=Bo+Chen", "wrong_screen", { url: "/app/contacts?name=Bo+Chen" });
  s().addSignal({ runId: "r", stepId: "s1", type: "wrong_screen", magnitude: 1, t: 0, detail: "/app/contacts?name=Bo+Chen", evidence: ["/app/contacts?name=Bo+Chen"] } as unknown as Omit<StruggleSignal, "id">);
  check("the store keeps no parameter of an address, whoever writes it and whoever's it is [records-R3-4]", !/Chen/.test(JSON.stringify([s().events, s().signals])) && s().events.at(-1)?.data?.url === "/app/contacts?name=:v", JSON.stringify([s().events.at(-1), s().signals.at(-1)]));
  begin();
  values().add("Decision-maker", TOM);
  const signal = s().addSignal({ runId: "r", stepId: "s1", type: "hesitation", magnitude: 1, t: 0, detail: "x", evidence: ["near Tom Reyes"] } as unknown as Omit<StruggleSignal, "id">);
  check("14.5: the evidence of a signal is filtered", !/Tom/.test(JSON.stringify(signal)) && /\[Decision-maker\]/.test(JSON.stringify(signal)), JSON.stringify(signal));
  const audit = s().addAudit({ actor: "human", action: "approved for Tom Reyes", runId: "r", programId: "p" });
  check("14.6: so is the action of an audit entry", audit.action === "approved for [Decision-maker]", audit.action);
  const file = s().exportJSON();
  s().importJSON(file);
  check("14.7: an import starts the filters again", event("Tom Reyes").message === "Tom Reyes", s().events.at(-1)?.message);
  values().add("Decision-maker", TOM);
  begin();
  check("14.8: so does a reset", event("Tom Reyes").message === "Tom Reyes", s().events.at(-1)?.message);
  const entry0 = (await run(savingApp([DM, CREATE]), flow(step("s1", [fill(DM, "{{req:r1}}")])), { requirements: [R1], ask: answers({ "Decision-maker": TOM }) })).ledger[0];
  check("14.9: every entry of the work context a person wrote is theirs, whatever field it is for; the entry address is no value", Object.keys(writtenEntries(program({ context: { counterpart: TOM, amount: "5", note: "x", entryUrl: "/app" }, personKeys: ["counterpart", "amount", "entryUrl"] }))).join() === "counterpart,amount");
  const r0 = entry0;
  const notes = new PersonValues();
  noteTypedValues(notes, pageWith([people("Approver", { value: "Select a contact" }), box("Budget approved", { checked: true })]), []);
  check("14.10: a placeholder and a tick are no values", notes.size === 0);
  let filledIn = false;
  const amount = bound(text("Amount"));
  const typing = savingApp([text("Decision-maker"), text("Amount"), NEXT], {}, (n, a) => { if (n !== "Next") return; if (!filledIn) { filledIn = true; a.show([text("Decision-maker", { value: "Helen Marsh" }), text("Amount"), NEXT], FORM); } else a.show(a.page.elements, { ...FORM, alerts: ["Helen Marsh is not authorised"] }); });
  const next = click("Next", { targetCommit: false });
  const own = await run(typing, flow(step("s1", [fill(text("Decision-maker"), "{{req:r1}}"), next, amount.fill, next])), { requirements: [R1, amount.need], ask: nobody });
  check("14.11: text a person types in a field that was left is kept out of events", /is not authorised/.test(own.text) && !/Helen/.test(own.text), own.text);
  const approve = async (change: (live: NonNullable<ReturnType<typeof liveCommit>>) => object) => {
    const app = savingApp([CREATE]);
    const live = liveCommit(app.driver, commit)!;
    return (await run(app, flow(step("s1", [commit])), { requirements: [], actor: "human", policy: { steps: ["s1"], approved: { ...live, ...change(live) } } })).approvals.length;
  };
  check("14.12, 14.13: an approval counts at its address and for its class", (await approve(() => ({}))) === 0 && (await approve(() => ({ url: "/app/other" }))) === 1 && (await approve(() => ({ actionClass: "B_reversible_write" }))) === 1);
  const request = { id: "a", runId: "r", requestedAt: 1, stepId: "s", title: "t", summary: "", payload: { Name: PRIVATE }, fields: [{ key: "n", name: "Name", label: "Name", value: PRIVATE, source: "changed" }] } as ApprovalRequest;
  begin();
  s().addApproval(request);
  begin();
  s().addApproval({ id: "b", runId: "r", requestedAt: 1, stepId: "s", title: "t", summary: 'Nobody decided in this run: "Approver" ("Maria Lopez", x). Approving sends it as it is.', payload: { Name: PRIVATE }, fields: [{ key: "n", name: "Name", label: "Name", value: PRIVATE, source: "application" }], undecided: [{ name: "Approver", value: "Maria Lopez", why: "x" }], control: { key: "k", name: "Create", url: "/app/new?contact=C-204&q=m.lopez", actionClass: "C_consequential_write" } });
  const kept2 = JSON.stringify([s().approvals, JSON.parse(s().exportJSON()).approvals]);
  check("nor one the form held already, one nobody decided, or the parameters of the control's address [records-R4-7, records-R4-13]", !/Maria|C-204|lopez/.test(kept2) && /"name":"Approver","why":"x"/.test(kept2) && /contact=:v/.test(kept2), kept2);
  begin();
  s().addLedger({ ...r0, screens: { before: "/app/new?contact=C-204", after: "/app/new?contact=C-204" } });
  check("an exported ledger entry has no parameters in its addresses, the one in the browser has [records-R4-7]", !/C-204/.test(JSON.stringify(JSON.parse(s().exportJSON()).ledger)) && /C-204/.test(JSON.stringify(s().ledger)), JSON.stringify(JSON.parse(s().exportJSON()).ledger));

  // [records-R4-3] An export carries no answer of a person's, in whatever field, and an import has none
  begin({ context: { entryUrl: "/app", fundingStage: "Allocated", opportunityName: "Project Falcon", note: "x" }, personKeys: ["fundingStage", "opportunityName"] });
  const sentFile = s().exportJSON();
  s().importJSON(JSON.stringify({ ...JSON.parse(sentFile), programs: { p: program({ context: { fundingStage: "Allocated" }, personKeys: ["fundingStage"] }) } }));
  const taken = s().programs.p;
  const asksAgain = await run(savingApp([stage(), CREATE]), flow(step("s1", [fill(stage(), "{{req:r2}}"), commit])), { requirements: [R2], context: taken.context, personKeys: personKeysOf(taken), ask: nobody });
  check("whoever runs an imported program is asked, whatever its file says [V10, records-R4-3]", !/Allocated"|Falcon/.test(JSON.stringify(JSON.parse(sentFile).programs.p.context)) && asksAgain.questions.length === 1 && !asksAgain.app.saved.length, sentFile.slice(0, 200) + asksAgain.shown);

  // [records-R4-6, records-R4-14] The guide, in any field
  const stands = (els: SemanticElement[], extra: Partial<PageModel> = {}) => noteTypedValues(s().valuesOf({ runId: "r" }), pageWith(els, { ...FORM, ...extra }), REQS, PLAN);
  const title = text("Opportunity name");
  const typeInto = (...seen: string[]) => { begin({ parsed: { requirements: REQS } as Program["parsed"] }); stands([title]); for (const v of seen) stands([{ ...title, value: v }]); };
  typeInto("Project Falcon");
  check("the guide keeps out what a person types in any field [V11, records-R4-6]", event('"Project Falcon" is already used').message === '"[Opportunity name]" is already used', s().events.at(-1)?.message);
  typeInto("New", "New ", "", "Supplier is known");
  check("text that was typed over is no longer looked for [records-R4-14]", event("x", "outcome_verified", { labels: ["New contract"] }).data?.labels?.toString() === "New contract" && event("Supplier is known to us").message === "[Opportunity name] to us", JSON.stringify(s().events.at(-2)?.data));
  typeInto("Falcon");
  stands([text("Amount")], { heading: "Next" });
  stands([{ ...title, value: "Eagle" }]);
  check("unless the screen was left with it [records-R4-14]", event("Falcon and Eagle").message === "[Opportunity name] and [Opportunity name]", s().events.at(-1)?.message);
  typeInto("Falcon");
  stands([{ ...title, value: "Falcon" }], { alerts: ["Falcon is taken"] });
  stands([{ ...title, value: "Eagle" }]);
  check("or the application has repeated it [records-R4-14]", event("Falcon is taken").message === "[Opportunity name] is taken", s().events.at(-1)?.message);
  begin();
  noteTypedValues(s().valuesOf({ runId: "r" }), pageWith([text("Region", { value: "EMEA" }), text("Zone")], FORM), REQS, PLAN);
  noteTypedValues(s().valuesOf({ runId: "r" }), pageWith([text("Region", { value: "EMEA" }), text("Zone", { value: "Confirmed" })], FORM), REQS, PLAN, [{ ...r0, decidedBy: "rule", after: { key: "textbox:zone", value: "Confirmed" } }]);
  check("what the field held before, and what Synforma entered, is not the person's", event("EMEA Confirmed").message === "EMEA Confirmed", s().events.at(-1)?.message);

  // [records-R4-9]
  const choices = pageWith([...["Requested", "Allocated"].map((n) => button(n, { region: "Budget status", pressed: n === "Requested" })), f("High", "menuitem", { region: "Priority", checked: false }), ...["Yes", "No"].map((n) => f(n, "tab", { region: "Budget approval", expanded: n === "No" })), NEXT], FORM);
  const named = choiceFieldsOf(choices, []);
  check("where the pointer rests on one of several choices, the field is recorded and not the choice [records-R4-9]", ["button:requested", "button:allocated"].every((k) => named.get(k)?.name === "Budget status") && named.get("menuitem:high")?.name === "Priority" && named.get("tab:yes")?.name === "Budget approval" && !named.has("button:next"), JSON.stringify([...named]));
  const on: Record<string, (e: { clientX: number; clientY: number }) => void> = {};
  const pointed: Element = { closest: () => pointed } as unknown as Element;
  const windows: { key: string; name: string }[] = [];
  const pointing = new HumanObserver({ driver: { snapshot: () => ({ page: choices, elements: new Map([["button:allocated", pointed]]) }), doc: { addEventListener: (t: string, h: (e: { clientX: number; clientY: number }) => void) => void (on[t] = h), removeEventListener() {}, elementFromPoint: () => pointed }, win: {}, rectFor: () => null }, workflow: flow(step("s1", [click("Next")], { anchor: { heading: FORM.heading } })), requirements: [], hooks: { onEvent: (t: string, d?: Record<string, unknown>) => void (t === "pointer_window" && windows.push(...(d!.hoverTargets as typeof windows))), onStepChange() {}, onSignal() {}, onComplete() {} } } as unknown as ConstructorParameters<typeof HumanObserver>[0]);
  pointing.start();
  for (let i = 0; i < 30; i++) {
    on.pointermove({ clientX: 10 + i, clientY: 10 });
    await new Promise((r) => setTimeout(r, 40));
  }
  await new Promise((r) => setTimeout(r, 900));
  pointing.stop();
  check("so no stored window of the pointer names a choice [records-R4-9]", windows.length > 0 && windows.every((w) => w.name === "Budget status" && !/allocated/.test(w.key)), JSON.stringify(windows));
  begin();
  const went = s().addAudit({ actor: "human", action: "opened", target: "/app/contacts?name=Bo+Chen", detail: "from /app/contacts?name=Bo+Chen", runId: "r", programId: "p" });
  check("the audit keeps no parameter of an address [records-R4-15]", !/Chen/.test(JSON.stringify(went)), JSON.stringify(went));
  begin({ parsed: { requirements: reqs("1. Budget Approved by finance") } as Program["parsed"] });
  s().valuesOf({ programId: "p" }).add("Status", "Approved");
  check("the program's own sentences stay as they are [records-R4-15]", event("", "note", { title: "Budget Approved by finance" }).data?.title === "Budget Approved by finance", JSON.stringify(s().events.at(-1)?.data));
  begin();
  s().addApproval(request);
  check("the store keeps no value a person typed over, whoever files the approval [records-R3-2]", !/Maria/.test(JSON.stringify(s().approvals)) && !/Maria/.test(s().exportJSON()), JSON.stringify(s().approvals));
}

void (async () => {
  await approvalCases();
  await endingCases();
  filterCases();
  await storeCases();
  console.log(failed ? `\n${failed} check(s) failed` : "\nALL PASS");
  process.exit(failed ? 1 : 0);
})();
