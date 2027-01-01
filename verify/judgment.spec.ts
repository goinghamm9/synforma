/**
 * Judgment fields without a browser: an agent enters a value only when a person gave it for that very field, and submits
 * only when every judgment field it met was answered and still holds the answer. The ids in brackets are the findings of
 * the review that broke the first form of this rule; each has a case here or a note with the reason it has none.
 * Run from the repository root: npx tsx verify/judgment.spec.ts
 */
import { endText, finished, holds, namesField, offeredOptions, personEntries, personEntryFor, personKeysOf, PersonValues, repeatsAnswer, storedApproval, usableAnswer } from "../lib/synforma/engine/judgment";
import { reconstructWorkflow, type TraceEvent } from "../lib/synforma/engine/demonstration";
import type { DiscoveredState } from "../lib/synforma/engine/explorer";
import type { Decider } from "../lib/synforma/decisions/types";
import { performedControls } from "../lib/synforma/engine/ledger";
import { composeRecap } from "../lib/synforma/engine/proficiency";
import { runWorkflow, type RunPolicy } from "../lib/synforma/engine/runner";
import { createGraph } from "../lib/synforma/graph/work-graph";
import { IframeDriver } from "../lib/synforma/interaction/driver";
import { HeuristicPlanner, judgmentAnsweredBy, parseRequirements, resolveValue } from "../lib/synforma/planner/heuristic";
import type { Action, ApprovalRequest, ElementRole, JudgmentAnswer, JudgmentRequest, LedgerEntry, PageModel, Program, Requirement, RunActor, RunEvent, SemanticElement, Workflow, WorkflowStep } from "../lib/synforma/types";
import { element, fakeApp, pageWith, type FakeApp } from "./fixtures/fake-app";

let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail && !ok ? ` — ${detail}` : ""}`);
  if (!ok) failed += 1;
};

// ─────────────── the form ───────────────

const TOM = "Tom Reyes — Procurement Analyst";
const HELEN = "Helen Marsh — VP Operations";
const PEOPLE = ["Select a contact", TOM, HELEN];
const STAGES = ["Unknown", "Requested", "Approved", "Allocated"];
const FORM = { url: "/app/new", heading: "New opportunity", headings: ["New opportunity"] };

const REQS = parseRequirements("1. A named decision-maker contact\n2. Budget status confirmed (Approved or Allocated)");
const [R1, R2] = REQS;
const reqs = (text: string, ...flagged: string[]): Requirement[] => parseRequirements(text).map((r) => ({ ...r, judgment: flagged.length ? flagged.includes(r.id) : r.judgment }));

const f = (name: string, role: ElementRole, extra: Partial<SemanticElement> = {}) => element(name, role, extra);
const people = (name: string, extra: Partial<SemanticElement> = {}) => f(name, "combobox", { options: PEOPLE, value: PEOPLE[0], ...extra });
const stage = (name = "Funding stage", extra: Partial<SemanticElement> = {}) => f(name, "combobox", { options: STAGES, value: "Unknown", ...extra });
const box = (name: string, extra: Partial<SemanticElement> = {}) => f(name, "checkbox", { checked: false, ...extra });
const button = (name: string, extra: Partial<SemanticElement> = {}) => f(name, "button", extra);
const CREATE = button("Create opportunity");
const NEXT = button("Next");

const kindOf = (role: ElementRole): Action["kind"] => (role === "combobox" || role === "radio" ? "select" : role === "checkbox" || role === "switch" ? "check" : "type");
const fill = (el: SemanticElement, value: string, extra: Partial<Action> = {}): Action => ({ kind: kindOf(el.role), target: el.key, targetName: el.name, targetRole: el.role, value, label: `Fill ${el.name}`, ...extra });
const click = (name: string, extra: Partial<Action> = {}): Action => ({ kind: "click", target: `button:${name.toLowerCase().replace(/[^a-z0-9]+/g, "-")}`, targetName: name, targetRole: "button", label: `Click ${name}`, ...extra });
const commit = click("Create opportunity", { targetCommit: true });
const step = (id: string, actions: Action[], extra: Partial<WorkflowStep> = {}): WorkflowStep => ({ id, index: Number(id.slice(1)) - 1, title: id, route: FORM.url, actions, requirementIds: [], mode: "act", modeRationale: "", commit: actions.some((a) => a.targetCommit), judgment: false, anchor: {}, ...extra });
const flow = (...steps: WorkflowStep[]): Workflow => ({ id: "w", title: "W", startUrl: FORM.url, steps, successCriteria: [], confidence: 0.9 });

type Ask = (q: JudgmentRequest, app: FakeApp, n: number) => JudgmentAnswer | Promise<JudgmentAnswer>;
interface Options { requirements?: Requirement[]; context?: Record<string, string>; personKeys?: string[]; ask?: Ask; policy?: Partial<RunPolicy>; actor?: RunActor; approve?: (q: Request, app: FakeApp, n: number) => "granted" | "denied"; signal?: AbortSignal; decider?: Decider }
type Request = Omit<ApprovalRequest, "id" | "runId" | "requestedAt">;

/** Runs a workflow over a fake application and keeps everything that left the runner. */
async function run<A extends FakeApp>(app: A, workflow: Workflow, o: Options = {}) {
  const questions: JudgmentRequest[] = [];
  const approvals: Request[] = [];
  const events: { type: string; data?: Record<string, unknown>; message?: string }[] = [];
  const ledger: LedgerEntry[] = [];
  const r = await runWorkflow({
    driver: app.driver, workflow, requirements: o.requirements ?? REQS, context: o.context ?? {}, personKeys: o.personKeys, actor: o.actor ?? "agent", policy: o.policy, signal: o.signal, decider: o.decider,
    ledger: { runId: "r", programId: "p" },
    hooks: {
      onEvent: (type, data, _s, message) => events.push({ type, data, message }),
      onLedger: (e) => ledger.push(e),
      requestApproval: async (q) => { approvals.push(q); return o.approve?.(q, app, approvals.length) ?? "granted"; },
      ...(o.ask ? { requestJudgment: async (q: JudgmentRequest) => { questions.push(q); return o.ask!(q, app, questions.length); } } : {}),
    },
  });
  const value = (name: string) => { const x = app.page.fields.find((y) => y.name === name); return x && (x.checked !== undefined ? String(x.checked) : x.value); };
  return { ...r, app, questions, approvals, events, ledger, value, text: JSON.stringify(events), left: (r.leftForYou ?? []).map((l) => `${l.name}: ${l.why}`), shown: JSON.stringify({ outcome: r.outcome, error: r.error, asked: questions.map((q) => q.fields.map((x) => x.name)), approvals: approvals.map((a) => a.payload), clicked: app.clicked, fields: app.page.fields.map((x) => `${x.name}=${x.value ?? x.checked}`), left: r.leftForYou }) };
}

/** Answers by the field's name; anything else is left. */
const answers = (map: Record<string, string>): Ask => (q) => Object.fromEntries(q.fields.filter((x) => map[x.name] !== undefined).map((x) => [x.key, map[x.name]]));
const nobody: Ask = () => null;

/** What the application saves: the form at the moment of the commit. The record opens on another screen. */
function savingApp(first: SemanticElement[], extra: Partial<PageModel> = {}, onClick?: (name: string, app: FakeApp) => void, onEntry?: (name: string, app: FakeApp) => string | void) {
  const saved: Record<string, string | boolean | undefined>[] = [];
  const app = fakeApp(pageWith(first, { ...FORM, ...extra }), (name, a) => {
    onClick?.(name, a);
    if (name !== "Create opportunity") return;
    saved.push(Object.fromEntries(a.page.fields.map((x) => [x.name, x.checked ?? x.value])));
    a.show([button("Edit")], { url: "/app/opportunities/O-1", heading: "O-1", definitions: [{ label: "Id", value: "O-1" }, { label: "State", value: "Open" }, { label: "Owner", value: "Ana" }] });
  }, undefined, onEntry);
  return Object.assign(app, { saved });
}

const DM = people("Decision-maker");
const FS = stage();
const PLAN = flow(step("s1", [fill(DM, "{{req:r1}}"), fill(FS, "{{req:r2}}"), commit]));
const BOTH = answers({ "Decision-maker": TOM, "Funding stage": "Allocated" });

// ─────────────── values ───────────────

function valueCases() {
  const v = (q: Requirement, field: SemanticElement, context: Record<string, string> = {}, personKeys?: string[], template = `{{req:${q.id}}}`) => resolveValue(fill(field, template), [q], context, field, { personKeys });
  const one = (text: string) => reqs(`1. ${text}`, "r1")[0];
  for (const [what, q, field, template] of [
    ["an accepted value", R2, FS],
    ["an option the requirement names", one("Budget is Approved"), FS],
    ["a senior title", R1, DM],
    ["the first option", R1, f("Decision-maker", "combobox", { options: ["Ana", "Bo"] })],
    ["the longest duration within a cap", one("Retention approved, 30 days or less"), f("Retention approved", "combobox", { options: ["7 days", "30 days"] })],
    ["a ticked box", one("Budget approved"), box("Budget approved")],
    ["a date some days out", one("Approval date at least 10 days out"), f("Approval date", "textbox", { inputType: "date" })],
    ["a date within some days", one("Approval date within 14 days"), f("Approval date", "textbox", { inputType: "date" })],
    ["a date without a rule", one("Approval date"), f("Approval date", "textbox", { inputType: "date" })],
    ["the companion date", one("Approval within 14 days"), f("Approval date", "textbox"), "{{req:r1:date}}"],
    ["the next step's wording", one("Next step approved"), f("Next step", "textbox")],
    ["accepted free text", R2, f("Budget status", "textbox")],
    ["\"Confirmed\"", one("Outcome of the review"), f("Outcome of the review", "textbox")],
  ] as [string, Requirement, SemanticElement, string?][]) {
    check(`resolveValue: no value for a judgment requirement: ${what}`, v(q, field, {}, undefined, template) === "", v(q, field, {}, undefined, template));
    check(`resolveValue: a simulated person still makes one up: ${what}`, resolveValue(fill(field, template ?? "{{req:" + q.id + "}}"), [q], {}, field, { simulatePerson: true }) !== "");
  }
  const second = f("Second decision-maker", "combobox", { options: PEOPLE, required: true });
  check("resolveValue: a field the plan knows only by its key is a judgment field by what it asks [INV-1, question-4]", resolveValue(fill(second, `{{field:${second.key}}}`), REQS, {}, second) === "");
  check("resolveValue: the product's own context is nobody's decision", v(R1, DM, { decisionMaker: TOM }) === "" && v(R1, DM, { r1: TOM }) === "" && v(R1, DM, { decisionMaker: TOM }, []) === "");
  check("resolveValue: a person's entry under the field's name, the requirement's id or its hint is used", [{ decisionMaker: TOM }, { "Decision maker": TOM }, { r1: TOM }, { [R1.expectation!.fieldHint]: TOM }].every((c) => v(R1, DM, c as unknown as Record<string, string>, Object.keys(c)) === TOM));
  check("resolveValue: a person's entry the field does not offer is not", v(R1, DM, { decisionMaker: "Nobody Known" }, ["decisionMaker"]) === "" && v(R1, DM, { decisionMaker: PEOPLE[0] }, ["decisionMaker"]) === "");
  const outcome = f("Review outcome", "textbox");
  const review = one("Review outcome recorded");
  check("resolveValue: a key that only resembles the field is not an entry for it [INV-6]", v(review, outcome, { reviewer: "Marcus" }, ["reviewer"]) === "" && v(R2, f("Approved budget amount", "textbox"), { amount: "60000" }, ["amount"]) === "" && v(R2, f("Budget status", "textbox"), { status: "x", budget: "y" }, ["status", "budget"]) === "");
  const routine = { ...R1, judgment: false };
  check("resolveValue: the senior title is gone for everyone but a simulated person", resolveValue(fill(DM, "{{req:r1}}"), [routine], {}, DM) === TOM && resolveValue(fill(DM, "{{req:r1}}"), [routine], {}, DM, { simulatePerson: true }) === HELEN);
  check("resolveValue: a disabled option is not chosen by the rules either", resolveValue(fill(DM, "{{req:r1}}"), [routine], {}, { ...DM, disabledOptions: [TOM] }) === HELEN);
  const owner = f("Escalation owner", "combobox", { options: PEOPLE });
  const pick = (personKeys: string[]) => resolveValue(fill(owner, `{{field:${owner.key}}}`), [], { r1: HELEN }, owner, { personKeys });
  check("resolveValue: a person's entry is not looked up by its value for another field [J1-7]", pick(["r1"]) === TOM && pick([]) === HELEN);

  const answered = (r: Requirement, field: SemanticElement) => judgmentAnsweredBy([r], field).length > 0;
  for (const [field, r, yes] of [[people("Economic buyer"), R1, true], [people("Champion"), R1, true], [people("Second decision-maker"), R1, true], [people("Primary contact"), R1, true], [stage("Budget confirmation"), R2, true], [box("Budget approved"), R2, true], [box("I confirm the budget is approved"), R2, true], [f("Opportunity name", "textbox"), R1, false], [f("Name", "textbox"), R1, false], [f("Amount", "textbox"), R2, false], [f("Decision timeline", "combobox", { options: ["This quarter"] }), R1, false], [f("Contact name", "textbox"), R1, true]] as [SemanticElement, Requirement, boolean][])
    check(`threshold: "${field.name}" ${yes ? "answers" : "does not answer"} "${r.text}"`, answered(r, field) === yes);
  const byBetter = judgmentAnsweredBy(reqs("1. Budget approval date\n2. Budget approval", "r2"), f("Budget approval date", "textbox"));
  check("threshold: a better match with another requirement does not make it routine", byBetter.map((r) => r.id).join() === "r2");
  check("threshold: one word of many in common is not enough", !answered(reqs("1. A note to the customer explaining the refund", "r1")[0], f("Refund reason", "combobox", { options: ["Duplicate"] })));
  check("threshold: a statement in the first person counts in full", answered(reqs("1. Row level security enabled", "r1")[0], box("I understand new tables must keep row level security on")));

  // Answers and what a screen repeats
  check("options: no placeholder and nothing the application has disabled [question-2]", offeredOptions({ ...DM, disabledOptions: [HELEN] })!.join() === TOM && offeredOptions(FS)!.join() === STAGES.join() && offeredOptions(f("x", "textbox")) === undefined);
  check("answer: one of the choices as written, no disabled one, no placeholder [question-2]", usableAnswer("allocated", FS) === "Allocated" && usableAnswer("Alloc", FS) === null && usableAnswer(HELEN, { ...DM, disabledOptions: [HELEN] }) === null && usableAnswer(PEOPLE[0], DM) === null && usableAnswer(" ", f("x", "textbox")) === null);
  check("answer: boxes, dates and numbers", usableAnswer("yes", box("x")) === "true" && usableAnswer("maybe", box("x")) === null && usableAnswer("tomorrow", f("d", "textbox", { inputType: "date" })) === null && usableAnswer("2027-01-14", f("d", "textbox", { inputType: "date" })) === "2027-01-14" && usableAnswer("x", f("n", "textbox", { inputType: "number" })) === null);
  check("holds: exactly the answer", holds({ ...FS, value: "Approved" }, "Approved") && !holds({ ...FS, value: "Not approved" }, "Approved") && !holds({ ...FS, value: "Unknown" }, "Approved") && holds(box("x"), "false") && !holds(box("x"), "true") && holds(f("n", "textbox", { value: "48,000.00" }), "48000") && !holds(f("t", "textbox", { value: "Something else" }), "Mine"));
  const rep = (answer: string, shown: string, before: { label: string; value: string }[] = [], more: { label: string; value: string }[] = []) => repeatsAnswer({ name: "Decision-maker", role: "combobox" }, answer, [{ label: "Decision maker", value: shown }, ...more], before);
  check("review screen: the same words, number or day under the field's name repeat the answer", rep(TOM, "Tom Reyes (Procurement Analyst)") && rep("48000", "$48,000") && rep("2027-01-14", "Jan 14, 2027") && !rep(TOM, "Tom Reyes") && !rep("Approved", "Not approved") && !rep("48000", "$4,800"));
  check("review screen: a value that stood there before, or two that differ, repeat nothing [commit-8]", !rep(TOM, TOM, [{ label: "Decision maker", value: TOM }]) && !rep(TOM, TOM, [], [{ label: "Decision-maker", value: HELEN }]));
  const inGroup = (name: string, answer: string, shown: string) => repeatsAnswer({ name, role: "checkbox", group: "Competitors" }, answer, [{ label: "Competitors", value: shown }], []);
  check("review screen: a box is repeated by its own line or by the list of its group", inGroup("Contoso", "true", "Fabrikam, Contoso") && inGroup("Contoso", "false", "Fabrikam") && !inGroup("Contoso", "true", "Fabrikam") && !inGroup("Contoso", "false", "Contoso") && repeatsAnswer({ name: "RLS", role: "switch" }, "true", [{ label: "RLS", value: "Enabled" }], []) && !repeatsAnswer({ name: "RLS", role: "switch" }, "true", [{ label: "RLS", value: "Disabled" }], []) && !repeatsAnswer({ name: "RLS", role: "switch" }, "true", [{ label: "RLS", value: "id" }], []));

  check("person's entries: only recorded keys, never the entry address, never blank", JSON.stringify(personEntries({ a: "1", b: "2", c: " ", entryUrl: "/x" }, ["a", "c", "entryUrl"])) === '{"a":"1"}' && !Object.keys(personEntries({ a: "1" }, undefined)).length);
  check("person's entries: two that disagree are no answer", personEntryFor({ r1: TOM, decisionMaker: HELEN }, { name: "Decision-maker" }, [{ requirement: R1, date: false }]) === null && personEntryFor({ r1: TOM, decisionMaker: TOM }, { name: "Decision-maker" }, [{ requirement: R1, date: false }])?.value === TOM);
  check("person's entries: the words of a name, not a part of them", namesField("nextStepDate", "Next step date") && !namesField("nextStep", "Next step date") && !namesField("date", "Next step date"));

  // The filter
  const values = new PersonValues();
  values.add("Decision-maker", TOM);
  values.add("Amount", "48000");
  values.add("Note", "Ok");
  values.add("Buyer", "José Álvarez");
  const cases: [string, string][] = [[`Option "${TOM}" not found`, 'Option "[Decision-maker]" not found'], ["Create for Tom Reyes", "Create for [Decision-maker]"], ["button:create-for-tom-reyes", "button:create-for-[Decision-maker]"], ["?contact=Tom+Reyes&x=1", "?contact=[Decision-maker]&x=1"], ["tom%20reyes", "[Decision-maker]"], ["$48,000 due", "$[Amount] due"], ["Ok then", "Ok then"], ["José Álvarez", "[Buyer]"], ["buyer=Jos%C3%A9%20%C3%81lvarez", "buyer=[Buyer]"]];
  check("filter: every form of a value of three characters or more [J1-8]", cases.every(([a, b]) => values.text(a) === b), JSON.stringify(cases.map(([a]) => values.text(a))));
  check("filter: any depth, keys included, nothing else touched", JSON.stringify(values.in({ a: [{ [TOM]: TOM, n: 48000, ok: true, x: null }] })) === '{"a":[{"[Decision-maker]":"[Decision-maker]","n":48000,"ok":true,"x":null}]}');
  const tick = new PersonValues();
  tick.add("Budget approved", "true");
  check("filter: a yes is not a text to look for", tick.text("true story") === "true story");
  const stored = storedApproval({ stepId: "s", title: "Create for Tom Reyes", summary: `With ${TOM}`, payload: { "Decision-maker": TOM, Amount: "5", Note: "for Tom Reyes" }, fields: [{ key: "k", name: "Decision-maker", label: "Decision-maker", value: TOM, source: "person" }, { key: "a", name: "Amount", label: "Amount", value: "5", source: "context" }] });
  check("stored approval: that a person decided, and nowhere the value [J1-4]", !/Tom|Reyes|Procurement/.test(JSON.stringify(stored)) && stored.payload.Amount === "5" && /person/.test(stored.payload["Decision-maker"]) && stored.fields![0].source === "person", JSON.stringify(stored));
}

// ─────────────── the question ───────────────

async function questionCases() {
  const alone = await run(savingApp([DM, FS, CREATE]), PLAN);
  check("nobody to ask: the fields stay as they are, nothing is asked for approval, nothing is submitted", alone.outcome === "abandoned" && alone.app.saved.length === 0 && alone.approvals.length === 0 && alone.value("Decision-maker") === PEOPLE[0] && alone.value("Funding stage") === "Unknown", alone.shown);
  check("nobody to ask: the run names both fields and says that nothing was submitted", /^Left for you: Decision-maker, Funding stage\. Synforma does not choose these\. Nothing was submitted\.$/.test(alone.error ?? "") && alone.left.join("; ") === "Decision-maker: left for you; Funding stage: left for you" && alone.consequential.length === 0, alone.error);

  const done = await run(savingApp([DM, FS, CREATE]), PLAN, { ask: BOTH });
  check("answered: one question with both fields, the answers entered, one approval, submitted", done.outcome === "completed" && done.questions.length === 1 && done.approvals.length === 1 && JSON.stringify(done.app.saved) === JSON.stringify([{ "Decision-maker": TOM, "Funding stage": "Allocated" }]), done.shown);
  const q = done.questions[0].fields;
  check("question: the live name, the live options without the placeholder and in the field's order, the requirement in full", q[0].name === "Decision-maker" && q[0].options!.join() === [TOM, HELEN].join() && q[1].options!.join() === STAGES.join() && q[0].requirements[0].text === R1.text && q[1].requirements[0].expectation?.acceptedValues?.join() === "Approved,Allocated", JSON.stringify(q));
  check("question: no preselection, no order of its own, no recommendation", q.every((x) => Object.keys(x).every((k) => ["key", "name", "section", "plannedName", "role", "description", "inputType", "options", "current", "requirements"].includes(k))) && q[0].current === undefined && q[1].current === "Unknown", JSON.stringify(q));
  check("ledger: the entries say that a person decided and what it was for; the values stay for Undo", done.ledger.filter((e) => e.decidedBy === "person").map((e) => `${e.reliedOn} ${e.before?.value} → ${e.after?.value}`).join("; ") === `requirement:r1 ${PEOPLE[0]} → ${TOM}; requirement:r2 Unknown → Allocated`, JSON.stringify(done.ledger));
  check("events: no value a person gave, and that a person decided", !/Tom|Reyes|Procurement|Allocated/.test(done.text) && done.events.filter((e) => e.data?.decidedByPerson === true).length === 2, done.text);

  const self = await run(savingApp([DM, FS, CREATE]), PLAN, { ask: answers({ "Decision-maker": TOM }) });
  check("\"I will enter it myself\": the field is left, the other is entered, nothing is submitted", self.outcome === "abandoned" && self.value("Decision-maker") === TOM && self.value("Funding stage") === "Unknown" && self.approvals.length === 0 && self.left.join() === "Funding stage: left for you", self.shown);
  const closed = await run(savingApp([DM, FS, CREATE]), PLAN, { ask: nobody });
  check("the question closed without an answer leaves every field", closed.outcome === "abandoned" && closed.approvals.length === 0 && closed.left.length === 2, closed.shown);
  const unusable = await run(savingApp([DM, FS, CREATE]), PLAN, { ask: answers({ "Decision-maker": "Zed Quill", "Funding stage": "Approved" }) });
  check("an answer the field does not offer is refused, and does not reach an event", unusable.outcome === "abandoned" && unusable.value("Decision-maker") === PEOPLE[0] && /cannot take the value/.test(unusable.error ?? "") && !/Zed|Quill/.test(unusable.text), unusable.shown);

  // [question-2]
  const off = { ...DM, disabledOptions: [HELEN] };
  const disabled = await run(savingApp([off, CREATE]), flow(step("s1", [fill(DM, "{{req:r1}}"), commit])), { requirements: [R1], ask: answers({ "Decision-maker": HELEN }) });
  check("a disabled option is neither offered nor accepted [question-2]", disabled.questions[0].fields[0].options!.join() === TOM && disabled.app.saved.length === 0 && disabled.value("Decision-maker") === PEOPLE[0], disabled.shown);
  const select = (IframeDriver.prototype as unknown as { select(el: unknown, value: string): boolean }).select;
  const written: string[] = [];
  const win = { HTMLSelectElement: class { set value(v: string) { written.push(v); } }, Event: class {} };
  const option = (text: string, extra: object = {}) => ({ text, value: text, disabled: false, parentElement: null, ...extra });
  const el = (options: unknown[]) => ({ tagName: "SELECT", options, ownerDocument: { defaultView: win }, focus() {}, dispatchEvent() {} });
  const off1 = select.call({}, el([option("Allocated", { disabled: true }), option("Allocated later")]), "Allocated");
  const off2 = select.call({}, el([option("Allocated", { parentElement: { tagName: "OPTGROUP", disabled: true } })]), "Allocated");
  check("the driver selects no disabled option, whoever asks, and no other one instead [question-2]", !off1 && !off2 && written.length === 0 && select.call({}, el([option("Allocated")]), "Allocated") && written.join() === "Allocated");
  const radio = (label: string, disabled: boolean) => ({ tagName: "INPUT", type: "radio", id: "", name: "", value: label, disabled, closest: () => ({ textContent: label }), ownerDocument: { defaultView: win } });
  const pressed: string[] = [];
  const press = { click: (x: { value: string; disabled: boolean }) => pressed.push(`${x.value}, disabled: ${x.disabled}`) };
  check("nor a disabled radio button [question-2]", !select.call(press, radio("Approved", true), "Approved") && select.call(press, radio("Approved", false), "Approved") && pressed.join() === "Approved, disabled: false");

  // [question-3]
  const twice = flow(step("s1", [fill(DM, "{{req:r1}}"), NEXT_CLICK]), step("s2", [fill(DM, "{{req:r1}}"), commit]));
  const once = await run(savingApp([DM, NEXT, CREATE]), twice, { requirements: [R1], ask: nobody });
  check("a field that was left is not asked about again, and is listed once [question-3]", once.questions.length === 1 && once.left.length === 1 && once.approvals.length === 0, once.shown);
  const kept = await run(savingApp([DM, NEXT, CREATE]), twice, { requirements: [R1], ask: answers({ "Decision-maker": TOM }) });
  check("a field that was answered is not asked about again either", kept.questions.length === 1 && kept.outcome === "completed" && kept.ledger.filter((e) => e.action.targetName === "Decision-maker").length === 1, kept.shown);

  // An earlier run can have left its form open; this run opens its start first, and asks about the form it fills.
  const inForm = people("Decision-maker", { inForm: true });
  const leftOpen = savingApp([inForm, CREATE]);
  const { perform } = leftOpen.driver;
  leftOpen.driver.perform = async (action, now) => {
    if (action.kind === "navigate") leftOpen.show([inForm, CREATE], FORM); // the application opens an empty form
    return perform(action, now);
  };
  const again = await run(leftOpen, flow(step("s1", [{ kind: "navigate", url: FORM.url, label: "Open" }], { commit: false }), step("s2", [fill(DM, "{{req:r1}}"), commit])), { requirements: [R1], ask: answers({ "Decision-maker": TOM }) });
  check("the form an earlier run left open is not asked about; the one this run opens is", again.questions.length === 1 && again.questions[0].stepId === "s2" && again.outcome === "completed" && again.app.saved[0]?.["Decision-maker"] === TOM, again.shown);

  // Every field that answers a requirement
  const second = people("Second decision-maker", { required: true });
  const twoFields = await run(savingApp([DM, second, CREATE]), flow(step("s1", [fill(second, `{{field:${second.key}}}`), fill(DM, "{{req:r1}}"), commit])), { requirements: [R1], ask: answers({ "Decision-maker": TOM }) });
  check("a second field for the same judgment is in the question and is never filled by the rules [question-4, INV-2]", twoFields.questions[0].fields.map((x) => x.name).join() === "Decision-maker,Second decision-maker" && twoFields.value("Second decision-maker") === PEOPLE[0] && twoFields.app.saved.length === 0, twoFields.shown);
  const unplanned = await run(savingApp([DM, second, CREATE]), flow(step("s1", [fill(DM, "{{req:r1}}"), commit])), { requirements: [R1], ask: answers({ "Decision-maker": TOM }) });
  const bothGiven = await run(savingApp([DM, second, CREATE]), flow(step("s1", [fill(DM, "{{req:r1}}"), commit])), { requirements: [R1], ask: answers({ "Decision-maker": TOM, "Second decision-maker": HELEN }) });
  check("ledger: a field the plan does not know relies on the requirement it answers", bothGiven.ledger.filter((e) => e.decidedBy === "person").every((e) => e.reliedOn.join() === "requirement:r1") && bothGiven.app.saved[0]?.["Second decision-maker"] === HELEN, bothGiven.shown);
  check("also when the plan does not know it", unplanned.questions[0].fields.length === 2 && unplanned.app.saved.length === 0 && unplanned.left.join() === "Second decision-maker: left for you", unplanned.shown);

  // When it is asked
  const detail = people("Champion");
  const opens = savingApp([DM, button("Show details", { expanded: false }), CREATE], {}, (n, a) => { if (n === "Show details") a.show([...a.page.elements.filter((x) => x.name !== "Show details"), detail], FORM); });
  const mid = await run(opens, flow(step("s1", [fill(DM, "{{req:r1}}"), click("Show details"), commit])), { requirements: [R1], ask: answers({ "Decision-maker": TOM, Champion: HELEN }) });
  check("a field that appears after a click in the step is asked about when it appears, the first one not again", mid.questions.map((x) => x.fields.map((y) => y.name).join()).join(" | ") === "Decision-maker | Champion" && mid.outcome === "completed", mid.shown);
  const sw = f("Budget approved", "switch", { checked: false });
  const reveals = savingApp([sw, CREATE], {}, undefined, (n, a) => { if (n === "Budget approved") a.show([...a.page.elements, stage(), f("Cost code", "textbox", { required: true })], FORM); });
  const behind = await run(reveals, flow(step("s1", [fill(sw, "true"), fill(FS, "{{req:r2}}"), fill(f("Cost code", "textbox"), "{{field:textbox:cost-code}}"), commit])), { requirements: [R2], ask: answers({ "Budget approved": "true", "Funding stage": "Approved" }) });
  check("a switch that answers a requirement is asked about before what is behind it, and then that [commit-6]", behind.questions.map((x) => x.fields.map((y) => y.name).join()).join(" | ") === "Budget approved | Funding stage" && behind.outcome === "completed" && behind.app.saved[0]["Cost code"] === "Synforma", behind.shown);
  const onlyRoutine = savingApp([sw, CREATE], {}, undefined, (n, a) => { if (n === "Budget approved") a.show([...a.page.elements, f("Cost code", "textbox", { required: true })], FORM); });
  const routineBehind = await run(onlyRoutine, flow(step("s1", [fill(sw, "true"), fill(f("Cost code", "textbox"), "{{field:textbox:cost-code}}"), commit])), { requirements: [R2], ask: answers({ "Budget approved": "true" }) });
  check("a routine field behind such a switch is filled once the person has turned it on", routineBehind.outcome === "completed" && routineBehind.app.saved[0]["Cost code"] === "Synforma", routineBehind.shown);
  const dependent = savingApp([DM, people("Champion", { options: [] }), CREATE], {}, undefined, (n, a) => { if (n === "Decision-maker") a.show(a.page.elements.map((x) => (x.name === "Champion" ? { ...x, options: PEOPLE } : x)), FORM); });
  const later = await run(dependent, flow(step("s1", [fill(DM, "{{req:r1}}"), commit])), { requirements: [R1], ask: answers({ "Decision-maker": TOM, Champion: HELEN }) });
  check("a field without choices waits for the answer that gives it some", later.questions.length === 2 && later.outcome === "completed", later.shown);

  // Many fields
  const five = reqs("1. A named decision-maker contact\n2. Budget status confirmed (Approved or Allocated)\n3. A decision timeline (not Unknown)\n4. Risk rating recorded\n5. Next step agreed", "r1", "r2", "r3", "r4", "r5");
  const more = [DM, FS, f("Decision timeline", "combobox", { options: ["Unknown", "This quarter"], value: "Unknown" }), f("Risk rating", "textbox"), f("Next step", "textbox"), box("Next step agreed")];
  const all = await run(savingApp([...more, CREATE]), flow(step("s1", [...more.slice(0, 5).map((x, i) => fill(x, `{{req:r${i + 1}}}`)), commit])), { requirements: five, ask: (q) => Object.fromEntries(q.fields.map((x) => [x.key, x.options ? x.options[x.options.length - 1] : x.role === "checkbox" ? "true" : "Low"])) });
  check("every requirement flagged: one question with six fields, and the run completes", all.questions.length === 1 && all.questions[0].fields.length === 6 && all.outcome === "completed", all.shown);

  // Stop
  const ac = new AbortController();
  const stoppedApp = savingApp([DM, FS, CREATE]);
  const asked = Date.now();
  const stopped = await run(stoppedApp, PLAN, { signal: ac.signal, ask: () => { setTimeout(() => ac.abort(), 20); return new Promise<JudgmentAnswer>((resolve) => setTimeout(() => resolve({ "combobox:decision-maker": TOM }), 400)); } }).then(() => "ended", (e: Error) => e.message);
  check("Stop while the question is open ends the run at once and enters nothing", stopped === "aborted" && Date.now() - asked < 300 && stoppedApp.page.fields.every((x) => x.value === PEOPLE[0] || x.value === "Unknown") && stoppedApp.clicked.length === 0, stopped);
}
const NEXT_CLICK = click("Next", { targetCommit: false });

// ─────────────── the write guard ───────────────

async function guardCases() {
  const scopes: [string, Options][] = [["an agent run", {}], ["Get It Done", { actor: "human", policy: { scope: "routine", steps: ["s1"] } }], ["a single step", { actor: "human", policy: { steps: ["s1"] } }], ["a person's whole run", { actor: "human" }], ["a run without approvals", { policy: { commits: "auto" } }]];
  const invented = (r: { value: (n: string) => unknown; ledger: LedgerEntry[]; app: { saved: Record<string, unknown>[] } }, name: string, empty: unknown) => !(r.value(name) === empty || String(r.app.saved[0]?.[name]) === empty) || r.ledger.some((e) => e.after && e.action.targetName === name);
  for (const [scope, o] of scopes) {
    const byKey = await run(savingApp([people("Economic buyer"), CREATE]), flow(step("s1", [fill(people("Economic buyer"), "{{field:combobox:economic-buyer}}"), commit])), { requirements: [R1], ...o });
    check(`guard, ${scope}: a routine fill for a field that answers a judgment requirement enters nothing [INV-1]`, !invented(byKey, "Economic buyer", PEOPLE[0]), byKey.shown);
    const regrounded = await run(savingApp([people("Decision-maker contact"), CREATE]), flow(step("s1", [fill(people("Account contact", { key: "combobox:gone" }), "{{field:combobox:gone}}"), commit])), { requirements: [R1], ...o });
    check(`guard, ${scope}: nor one that re-grounds onto it [INV-3, commit-5]`, !invented(regrounded, "Decision-maker contact", PEOPLE[0]), regrounded.shown);
    const literal = await run(savingApp([stage("Status"), CREATE]), flow(step("s1", [fill(stage("Status"), "Approved"), commit])), { requirements: [R2], ...o });
    check(`guard, ${scope}: nor a choice the plan copied from the requirement`, !invented(literal, "Status", "Unknown"), literal.shown);
    const statement = await run(savingApp([box("Budget approval confirmed"), CREATE]), flow(step("s1", [fill(box("Budget approval confirmed"), "true"), commit])), { requirements: [R2], ...o });
    check(`guard, ${scope}: nor a tick in a box that states the judgment [INV-5]`, !invented(statement, "Budget approval confirmed", "false"), statement.shown);
  }
  // The guard itself, where the action is performed: the field turns into a judgment field between the look and the entry.
  let looks = 0;
  const late = savingApp([f("Reference", "textbox", { key: "textbox:x", required: true }), CREATE]);
  const locate = late.driver.locate.bind(late.driver);
  late.driver.locate = (a: Action) => { looks += 1; if (looks === 1) late.show([f("Decision-maker", "textbox", { key: "textbox:x", required: true }), CREATE], FORM); return locate(a); };
  const moved = await run(late, flow(step("s1", [fill(f("Reference", "textbox", { key: "textbox:x" }), "{{field:textbox:x}}"), commit])), { requirements: [R1], ask: answers({ "Decision-maker": "Ana" }) });
  check("guard: judged on the live field in the moment of the entry; the field it turned up is then asked about", moved.questions[0]?.fields[0].name === "Decision-maker" && moved.ledger.filter((e) => e.after).map((e) => `${e.decidedBy} ${e.after?.value}`).join() === "person Ana", moved.shown);
  let travelled = false;
  const during = savingApp([f("Reference", "textbox", { key: "textbox:x", required: true }), CREATE]);
  const perform = during.driver.perform.bind(during.driver);
  during.driver.perform = (a, c) => { if (a.kind === "type" && !travelled) { travelled = true; during.show([f("Decision-maker", "textbox", { key: "textbox:x", required: true }), CREATE], FORM); } return perform(a, c); };
  const caught = await run(during, flow(step("s1", [fill(f("Reference", "textbox", { key: "textbox:x" }), "{{field:textbox:x}}"), commit])), { requirements: [R1] });
  check("guard: and by the driver once more, right before it", caught.value("Decision-maker") === undefined || !caught.value("Decision-maker"), caught.shown);

  // A name the vocabulary has nothing against: only the judgment keeps the click back.
  const aboard = reqs("1. Sponsor on board", "r1");
  let turned = false;
  const flips = fakeApp(pageWith([f("Dark mode", "switch", { key: "switch:x", checked: false }), CREATE], FORM), undefined, (a) => { if (!turned) { turned = true; a.show([f("Sponsor on board", "switch", { key: "switch:x", checked: false }), CREATE], FORM); } });
  const flipped = await run(flips, flow(step("s1", [{ kind: "click", target: "switch:x", targetName: "Dark mode", targetRole: "switch", label: "Dark mode" }])), { requirements: aboard });
  check("guard: the same for a click", flipped.app.clicked.length === 0, flipped.shown);
  let looked = false;
  const careless = savingApp([f("Reference", "textbox", { key: "textbox:x", required: true }), f("Sponsor on board", "switch", { checked: false }), CREATE]);
  const [asks, finds] = [careless.driver.perform.bind(careless.driver), careless.driver.locate.bind(careless.driver)];
  careless.driver.perform = (a) => asks(a);
  careless.driver.locate = (a: Action) => { if (!looked) { looked = true; careless.show([f("Decision-maker", "textbox", { key: "textbox:x", required: true }), careless.page.fields[1], CREATE], FORM); } return finds(a); };
  const unchecked = await run(careless, flow(step("s1", [fill(f("Reference", "textbox", { key: "textbox:x" }), "{{field:textbox:x}}"), { kind: "click", target: "switch:sponsor-on-board", targetName: "Sponsor on board", targetRole: "switch", label: "On" }])), { requirements: [R1, { ...aboard[0], id: "r2" }] });
  check("guard: also with a driver that does not ask back", !unchecked.value("Decision-maker") && unchecked.app.clicked.length === 0, unchecked.shown);
  const shrinking = savingApp([DM, CREATE]);
  const enters = shrinking.driver.perform.bind(shrinking.driver);
  shrinking.driver.perform = (a, c) => { if (a.kind === "select") shrinking.show([{ ...DM, disabledOptions: [TOM] }, CREATE], FORM); return enters(a, c); };
  const gone = await run(shrinking, flow(step("s1", [fill(DM, "{{req:r1}}"), commit])), { requirements: [R1], ask: BOTH });
  check("guard: a person's answer that the field no longer offers at the moment of the entry is not entered", gone.value("Decision-maker") === PEOPLE[0] && gone.approvals.length === 0, gone.shown);
  const signatory = reqs("1. The signatory", "r1");
  const contact = people("Contact", { required: true });
  const planned = await run(savingApp([contact, CREATE]), flow(step("s1", [fill(contact, `{{field:${contact.key}}}`), fill(contact, "{{req:r1}}"), commit])), { requirements: signatory });
  check("guard: a field only the plan knows as a judgment field is one for every fill", !planned.ledger.some((e) => e.after) && planned.left.join() === "Contact: left for you", planned.shown);
  const readOnly = f("Role", "combobox", { options: ["admin", "read only"], value: "admin" });
  const copied = await run(savingApp([readOnly, CREATE]), flow(step("s1", [fill(readOnly, "read only"), commit])), { requirements: reqs("1. Access reviewed: read only", "r1") });
  check("guard: a choice the plan copied from a judgment requirement is a judgment, whatever the field is called", copied.value("Role") === "admin" && copied.left.join() === "Role: left for you", copied.shown);
  const offered: string[][] = [];
  const decider = { name: "Jev", lastError: null, chooseField: async (i: { candidates: SemanticElement[] }) => { offered.push(i.candidates.map((c) => c.name)); return null; }, chooseControl: async () => null } as unknown as Decider;
  await run(savingApp([DM, f("Region", "combobox", { options: ["EU"] }), CREATE]), flow(step("s1", [fill(f("Escalation tier", "combobox"), "{{field:combobox:escalation-tier}}"), commit])), { requirements: [R1], decider });
  check("guard: the decision model is not offered a judgment field for a routine fill [INV-3]", offered.map((o) => o.join()).join(" | ") === "Region", JSON.stringify(offered));

  for (const role of ["switch", "checkbox", "radio"] as ElementRole[]) {
    const toggle = f("Sponsor on board", role, { checked: false });
    const r = await run(savingApp([toggle, CREATE]), flow(step("s1", [{ kind: "click", target: toggle.key, targetName: toggle.name, targetRole: role, label: "Turn on" }, commit])), { requirements: aboard });
    check(`guard: a click on a judgment ${role} is not made [commit-6]`, !r.app.clicked.includes("Sponsor on board") && r.app.saved.length === 0 && r.left.join() === "Sponsor on board: left for you", r.shown);
    const x = await run(savingApp([toggle, CREATE]), flow(step("s1", [{ kind: "expand", target: toggle.key, targetName: toggle.name, targetRole: role, label: "Expand" }, commit])), { requirements: aboard });
    check(`guard: nor an expand of it`, !x.app.clicked.includes("Sponsor on board") && x.app.saved.length === 0, x.shown);
  }
  const listbox = [f("Decision-maker", "combobox", { value: "" }), f("Tom Reyes", "option"), CREATE];
  const picked = await run(savingApp(listbox), flow(step("s1", [{ kind: "click", target: "option:tom-reyes", targetName: "Tom Reyes", targetRole: "option", label: "Tom Reyes" }, commit])), { requirements: [R1] });
  check("guard: an option of a list beside a judgment field is not chosen", !picked.app.clicked.includes("Tom Reyes") && picked.app.saved.length === 0, picked.shown);
  const menuList = savingApp([button("Decision-maker", { popup: true, expanded: true }), f("Tom Reyes", "option"), CREATE]);
  const fromMenu = await run(menuList, flow(step("s1", [{ kind: "click", target: "option:tom-reyes", targetName: "Tom Reyes", targetRole: "option", label: "Tom Reyes" }, commit])), { requirements: [R1] });
  check("guard: nor one of a list that is no field, while a judgment requirement is unanswered; the approval says so", !fromMenu.app.clicked.includes("Tom Reyes") && fromMenu.approvals[0]?.statements?.[0].requirementId === "r1", fromMenu.shown);
  const notAField = await run(fakeApp(pageWith([button("Archive all"), CREATE], FORM)), flow(step("s1", [{ kind: "check", target: "button:archive-all", targetName: "Archive all", targetRole: "button", value: "true", label: "Tick" }])), { requirements: [], policy: { steps: ["s1"] } });
  check("guard: a fill never lands on something that is not a field", !notAField.ledger.some((e) => e.result === "ok"), notAField.shown);

  // Once a person decided, nothing else is entered. [commit-5]
  for (const [scope, o] of [["an agent run", {}], ["a single step", { policy: { steps: ["s1", "s2"] } }]] as [string, Options][]) {
    const over = await run(savingApp([FS, NEXT, CREATE]), flow(step("s1", [fill(FS, "{{req:r2}}"), NEXT_CLICK]), step("s2", [fill(stage("Stage", { key: "combobox:gone" }), "Approved"), fill(FS, "Approved"), commit])), { requirements: [R2], ask: answers({ "Funding stage": "Allocated" }), context: { stage: "Approved" }, ...o });
    check(`guard, ${scope}: an answer is not overwritten by a later fill of the plan [commit-5]`, over.app.saved[0]?.["Funding stage"] === "Allocated", over.shown);
  }
  // Repair
  const complains = (extra: SemanticElement[]) => savingApp([...extra, NEXT], {}, (_n, a) => a.show([...extra.map((x) => ({ ...x, invalid: true })), NEXT], { ...FORM, alerts: ["Something is missing"] }));
  const hidden = people("Economic buyer", { required: true });
  const repair = await run(complains([hidden]), flow(step("s1", [NEXT_CLICK])), { requirements: [R1], actor: "human", policy: { steps: ["s1"] } });
  check("repair: a judgment field the application complains about is not repaired; the run ends and names it", repair.value("Economic buyer") === PEOPLE[0] && repair.outcome === "abandoned" && /Economic buyer/.test(repair.error ?? "") && repair.app.clicked.join() === "Next", repair.shown);
  const atCommit = savingApp([box("Budget approval confirmed"), box("I confirm the terms"), button("Submit")], {}, (_n, a) => a.show([...a.page.elements.map((x) => (x.role === "checkbox" ? { ...x, invalid: !x.checked } : x))], { ...FORM, alerts: ["Tick the boxes"] }));
  const ticks = await run(atCommit, flow(step("s1", [click("Submit", { targetCommit: true })])), { requirements: [R2], actor: "human", policy: { steps: ["s1"] } });
  check("repair after a refused commit does not tick a box that states the judgment", ticks.value("Budget approval confirmed") === "false" && ticks.outcome === "abandoned", ticks.shown);
  const quiet = (r: { events: { data?: Record<string, unknown> }[] }) => !r.events.some((e) => e.data?.notEntered);
  const marked = people("Economic buyer", { invalid: true });
  const standing = savingApp([marked, f("Zip", "textbox"), NEXT], {}, (_n, a) => a.show([marked, f("Zip", "textbox", { invalid: !a.page.fields[1].value }), NEXT], { ...FORM, alerts: a.page.fields[1].value ? [] : ["Zip is missing"] }));
  const zip = await run(standing, flow(step("s1", [NEXT_CLICK])), { requirements: [R1], actor: "human", policy: { steps: ["s1"] } });
  const statesIt = savingApp([box("Budget approval confirmed"), box("I accept the terms"), button("Submit")], {}, (_n, a) => a.show(a.page.elements.map((x) => (x.name === "I accept the terms" ? { ...x, invalid: !x.checked } : x)), { ...FORM, alerts: a.page.fields[1].checked ? [] : ["Accept the terms"] }));
  const accepts = await run(statesIt, flow(step("s1", [click("Submit", { targetCommit: true })])), { requirements: [R2], actor: "human", policy: { steps: ["s1"] } });
  check("repair does the routine part and does not even try a judgment field", zip.ledger.some((e) => e.action.targetName === "Zip" && e.after?.value) && zip.value("Economic buyer") === PEOPLE[0] && quiet(zip) && accepts.value("I accept the terms") === "true" && accepts.value("Budget approval confirmed") === "false" && quiet(accepts), zip.shown + accepts.shown);
  const known = savingApp([f("Approver code", "textbox", { required: true }), button("Submit")], {}, (_n, a) => a.show([f("Approver code", "textbox", { required: true, invalid: true }), button("Submit")], { ...FORM, alerts: ["Enter the approver code"] }));
  const leave = await run(known, flow(step("s1", [click("Submit", { targetCommit: true })])), { requirements: [], actor: "human", policy: { steps: ["s1"], leave: ["Approver code"] } });
  check("a field an earlier run left stays untouched, also when only that run knows it", !leave.value("Approver code") && leave.outcome === "abandoned", leave.shown);
  const afterApproval = await run(savingApp([{ ...DM, value: HELEN }, CREATE]), flow(step("s1", [fill(DM, "{{req:r1}}"), commit])), { requirements: [R1], actor: "human", context: { decisionMaker: TOM }, personKeys: ["decisionMaker"], ask: BOTH, policy: { steps: ["s1"], leave: [] } });
  check("the commit step after an approval neither asks nor touches what the person entered", afterApproval.questions.length === 0 && afterApproval.app.saved[0]?.["Decision-maker"] === HELEN, afterApproval.shown);
}

// ─────────────── the commit gate ───────────────

async function gateCases() {
  // [commit-1, commit-2]: whatever the field holds, nobody reads it as a decision.
  const holdsAlready: [string, SemanticElement, Requirement[]][] = [
    ["the application's default", { ...DM, value: HELEN }, [R1]],
    ["an accepted value", { ...FS, value: "Approved" }, [R2]],
    ["a value the requirement does not accept", f("Funding stage", "combobox", { options: ["Not approved", "Approved"], value: "Not approved" }), [R2]],
    ["a placeholder", { ...DM, value: "Pick somebody" }, [R1]],
    ["a date far out", f("Approval date", "textbox", { value: "Dec 31, 2099" }), reqs("1. Approval date within 14 days", "r1")],
    ["\"Indefinite\"", f("Retention approved", "combobox", { options: ["30 days", "Indefinite"], value: "Indefinite" }), reqs("1. Retention approved, 30 days or less", "r1")],
    ["a tick", box("Budget approved", { checked: true }), [R2]],
  ];
  for (const [what, field, requirements] of holdsAlready) {
    const r = await run(savingApp([field, CREATE]), flow(step("s1", [fill(field, "{{req:" + requirements[0].id + "}}"), commit])), { requirements, ask: nobody });
    check(`gate: a field that was left holds ${what} → no approval, no commit [commit-1, commit-2]`, r.outcome === "abandoned" && r.approvals.length === 0 && r.app.saved.length === 0 && r.left.length === 1, r.shown);
  }
  let filledByPerson = false;
  const meanwhile = savingApp([DM, NEXT, CREATE], {}, (n, a) => { if (n === "Next") { filledByPerson = true; a.show([{ ...DM, value: TOM }, NEXT, CREATE], FORM); } });
  const self = await run(meanwhile, flow(step("s1", [fill(DM, "{{req:r1}}"), NEXT_CLICK]), step("s2", [commit])), { requirements: [R1], ask: nobody });
  check("gate: \"I will enter it myself\" means submitting it, too: a field filled meanwhile is not read as decided", filledByPerson && self.approvals.length === 0 && self.app.saved.length === 0, self.shown);

  const group = { description: "Options", region: "Options" };
  const boxes = await run(savingApp([box("Risk accepted", group), box("Budget approved", group), box("Email me a copy", { ...group, checked: true }), CREATE]), flow(step("s1", [fill(box("Risk accepted", group), "{{req:r1}}"), fill(box("Budget approved", group), "{{req:r2}}"), commit])), { requirements: reqs("1. Risk accepted\n2. Budget approved", "r1", "r2"), ask: answers({ "Risk accepted": "true" }) });
  check("gate: another ticked box of the group does not close a box that was left [commit-3]", boxes.approvals.length === 0 && boxes.left.join() === "Budget approved: left for you", boxes.shown);

  const clears = savingApp([DM, FS, CREATE], {}, undefined, (n, a) => { if (n === "Funding stage") a.show(a.page.elements.map((x) => (x.name === "Decision-maker" ? { ...x, value: PEOPLE[0] } : x)), FORM); });
  const cleared = await run(clears, PLAN, { ask: BOTH });
  check("gate: an answer the application cleared stops the run and says so [commit-4]", cleared.approvals.length === 0 && cleared.app.saved.length === 0 && /Decision-maker \(changed by the application after you decided it\)/.test(cleared.error ?? ""), cleared.shown);
  const otherText = savingApp([f("Decision-maker", "textbox"), NEXT, CREATE], {}, (n, a) => { if (n === "Next") a.show([f("Decision-maker", "textbox", { value: "Somebody else" }), NEXT, CREATE], FORM); });
  const text = await run(otherText, flow(step("s1", [fill(f("Decision-maker", "textbox"), "{{req:r1}}"), NEXT_CLICK]), step("s2", [commit])), { requirements: [R1], ask: answers({ "Decision-maker": "Ana Ruiz" }) });
  check("gate: free text that is no longer the answer stops it as well [commit-4]", text.approvals.length === 0 && /changed by the application/.test(text.error ?? ""), text.shown);
  const whileAsking = await run(savingApp([DM, FS, CREATE]), PLAN, { ask: BOTH, approve: (_q, a) => { a.show(a.page.elements.map((x) => (x.name === "Decision-maker" ? { ...x, value: HELEN } : x)), FORM); return "granted"; } });
  check("gate: read again after the approval, right before the click", whileAsking.approvals.length === 1 && whileAsking.app.saved.length === 0 && /changed by the application/.test(whileAsking.error ?? ""), whileAsking.shown);
  const ignores = await run(savingApp([DM, CREATE], {}, undefined, (n, a) => { if (n === "Decision-maker") a.show([DM, CREATE], FORM); }), flow(step("s1", [fill(DM, "{{req:r1}}"), commit])), { requirements: [R1], ask: BOTH });
  check("an answer the field did not keep is not an answer", ignores.approvals.length === 0 && /did not take the value/.test(ignores.error ?? ""), ignores.shown);

  // [commit-7]
  const deferred = await run(savingApp([f("Amount", "textbox"), CREATE]), flow(step("s1", [fill(DM, "{{req:r1}}"), commit]), step("s2", [NEXT_CLICK])), { requirements: [R1], ask: BOTH });
  check("gate: a judgment field expected on a later screen keeps the commit back [commit-7]", deferred.approvals.length === 0 && deferred.app.saved.length === 0 && /Decision-maker \(not yet reached\)/.test(deferred.error ?? ""), deferred.shown);
  const missing = await run(savingApp([f("Amount", "textbox"), CREATE]), flow(step("s1", [fill(DM, "{{req:r1}}"), commit])), { requirements: [R1], ask: BOTH });
  check("gate: so does one that is nowhere on the form", missing.approvals.length === 0 && /Decision-maker \(not found on the form\)/.test(missing.error ?? ""), missing.shown);
  const early = await run(savingApp([button("Add line"), CREATE]), flow(step("s1", [click("Add line"), fill(DM, "{{req:r1}}"), commit])), { requirements: [R1], ask: BOTH });
  check("gate: every consequential click is held to it, not only the commit", early.approvals.length === 0 && early.app.clicked.length === 0 && /not yet reached/.test(early.error ?? ""), early.shown);

  // Several screens
  const wizard = (definitions: PageModel["definitions"], first: SemanticElement[] = [DM, NEXT], shownFirst: PageModel["definitions"] = []) => savingApp(first, { definitions: shownFirst }, (n, a) => { if (n === "Next") a.show([CREATE], { ...FORM, definitions }); });
  const two = flow(step("s1", [fill(DM, "{{req:r1}}"), NEXT_CLICK]), step("s2", [commit]));
  const decided: Options = { requirements: [R1], ask: BOTH };
  const reviewed = await run(wizard([{ label: "Decision-maker", value: "Tom Reyes (Procurement Analyst)" }]), two, decided);
  check("gate: a review screen that repeats the answer confirms it", reviewed.outcome === "completed" && reviewed.approvals.length === 1, reviewed.shown);
  const silent = await run(wizard([{ label: "Amount", value: "1" }]), two, decided);
  check("gate: one that does not, does not", silent.approvals.length === 0 && /could not read your answer back/.test(silent.error ?? ""), silent.shown);
  const source = [{ label: "Decision-maker", value: TOM }];
  const lead = await run(wizard(source, [DM, NEXT], source), two, decided);
  check("gate: nor one that shows the source record's value, which stood there before [commit-8]", lead.approvals.length === 0, lead.shown);
  const leftThere = await run(wizard(source), two, { requirements: [R1], ask: nobody });
  check("gate: a value list does not close a field that was left [commit-8]", leftThere.approvals.length === 0 && leftThere.left.join() === "Decision-maker: left for you", leftThere.shown);
  const tab = (name: string, expanded: boolean) => f(name, "tab", { expanded });
  const main = [tab("Main", true), tab("People", false), CREATE];
  const persons = (dm: SemanticElement) => [tab("Main", false), tab("People", true), dm, CREATE];
  let held: SemanticElement = DM;
  const tabbed = savingApp(persons(DM), {}, (n, a) => { held = a.page.fields[0] ?? held; if (n === "Main") a.show(main, FORM); if (n === "People") a.show(persons(held), FORM); });
  const covered = await run(tabbed, flow(step("s1", [fill(DM, "{{req:r1}}")]), step("s2", [{ kind: "expand", target: "tab:main", targetName: "Main", targetRole: "tab", label: "Main" }, commit])), decided);
  check("gate: an answer behind another tab is looked up there, and the tab that was open is opened again", covered.outcome === "completed" && covered.app.clicked.slice(-3).join() === "People,Main,Create opportunity", covered.shown);

  // Statements
  const nowhere = reqs("1. Reviewed by legal", "r1");
  const stated = await run(savingApp([f("Amount", "textbox"), CREATE]), flow(step("s1", [commit])), { requirements: nowhere });
  check("a judgment requirement that nothing answers is a statement in the approval request, as data and in words", stated.outcome === "completed" && stated.approvals[0].statements?.[0].requirementId === "r1" && /Requirement 1 \("Reviewed by legal"\) needs your judgment and Synforma found no field for it\. Approving means you have judged it\./.test(stated.approvals[0].summary), stated.shown);
  const unstated = await run(savingApp([f("Amount", "textbox"), CREATE]), flow(step("s1", [commit])), { requirements: nowhere, policy: { commits: "auto" } });
  check("where nobody approves, it ends the run in front of the click", unstated.outcome === "abandoned" && unstated.app.saved.length === 0 && /Requirement 1/.test(unstated.error ?? ""), unstated.shown);
  const automatic = await run(savingApp([DM, FS, CREATE]), PLAN, { policy: { commits: "auto" }, ask: nobody });
  check("automatic commits do not go past an open judgment field", automatic.outcome === "abandoned" && automatic.app.saved.length === 0, automatic.shown);
  check("a requirement that was answered is no statement", !(await run(savingApp([DM, FS, CREATE]), PLAN, { ask: BOTH })).approvals[0].statements);

  // Who is held to it
  const human = await run(savingApp([DM, FS, CREATE]), PLAN, { actor: "human" });
  check("a person's whole run leaves the fields and asks for approval as before", human.approvals.length === 1 && human.app.saved[0]["Decision-maker"] === PEOPLE[0] && human.events.filter((e) => e.data?.skippedJudgment).length === 2, human.shown);
  const single = await run(savingApp([DM, FS, CREATE]), PLAN, { policy: { steps: ["s1"] } });
  check("so does a run of single steps", single.approvals.length === 1 && single.app.saved[0]["Funding stage"] === "Unknown", single.shown);
  const routine = await run(savingApp([DM, FS, f("Cost code", "textbox", { required: true }), CREATE]), flow(step("s1", [fill(DM, "{{req:r1}}"), fill(f("Cost code", "textbox"), "{{field:textbox:cost-code}}"), fill(FS, "{{req:r2}}"), commit])), { actor: "human", policy: { scope: "routine", steps: ["s1"] }, ask: BOTH, context: { decisionMaker: TOM }, personKeys: ["decisionMaker"] });
  check("Get It Done: fills the routine field, leaves both judgment fields without a question, stops before the commit", routine.outcome === "completed" && routine.questions.length === 0 && routine.app.saved.length === 0 && routine.value("Cost code") === "Synforma" && routine.value("Decision-maker") === PEOPLE[0] && routine.events.filter((e) => e.data?.skippedJudgment).map((e) => e.data!.skippedJudgment).join() === "Decision-maker,Funding stage" && routine.events.some((e) => e.data?.stoppedBeforeCommit), routine.shown);
  const synthetic = await run(savingApp([DM, FS, CREATE]), PLAN, { actor: "synthetic", policy: { commits: "auto" }, ask: BOTH });
  check("a simulated person decides alone, as before", synthetic.outcome === "completed" && synthetic.questions.length === 0 && JSON.stringify(synthetic.app.saved) === JSON.stringify([{ "Decision-maker": HELEN, "Funding stage": "Approved" }]), synthetic.shown);
}

// ─────────────── the person's context ───────────────

async function contextCases() {
  const dmOnly = flow(step("s1", [fill(DM, "{{req:r1}}"), commit]));
  const own = await run(savingApp([DM, CREATE]), dmOnly, { requirements: [R1], context: { decisionMaker: TOM }, personKeys: ["decisionMaker"], ask: nobody });
  check("context: what a person wrote for the field is entered as their decision, without a question", own.outcome === "completed" && own.questions.length === 0 && own.ledger[0].decidedBy === "person" && own.approvals[0].fields![0].source === "person" && !/Tom|Reyes/.test(own.text), own.shown);
  const suggested = await run(savingApp([DM, CREATE]), dmOnly, { requirements: [R1], context: { decisionMaker: TOM }, ask: nobody });
  check("context: without a record of who wrote it, it is asked about", suggested.questions.length === 1 && suggested.app.saved.length === 0, suggested.shown);
  const date = f("Requested delivery date", "textbox", { inputType: "date" });
  const delivery = reqs("1. A requested delivery date at least 10 days out", "r1");
  const yesterday = await run(savingApp([date, CREATE]), flow(step("s1", [fill(date, "{{req:r1}}"), commit])), { requirements: delivery, context: { deliveryDate: "2027-01-13" }, personKeys: [], ask: nobody });
  check("context: a date the product suggested on an earlier day is nobody's decision [INV-4, question-1, J1-5]", yesterday.questions.length === 1 && yesterday.approvals.length === 0 && !yesterday.value("Requested delivery date"), yesterday.shown);
  const outcome = f("Review outcome", "textbox");
  const near = await run(savingApp([outcome, CREATE]), flow(step("s1", [fill(outcome, "{{req:r1}}"), commit])), { requirements: reqs("1. Review outcome recorded"), context: { reviewer: "Marcus Weber" }, personKeys: ["reviewer"], ask: nobody });
  check("context: an entry for something else is not entered as a judgment [INV-6]", near.questions.length === 1 && !near.value("Review outcome"), near.shown);
  const champion = people("Champion");
  const both = flow(step("s1", [fill(champion, "{{req:r1}}"), fill(DM, "{{req:r1}}"), commit]));
  const ambiguous = await run(savingApp([champion, DM, CREATE]), both, { requirements: [R1], context: { r1: TOM }, personKeys: ["r1"], ask: nobody });
  check("context: an entry under a requirement that two fields answer is asked about", ambiguous.questions[0]?.fields.length === 2, ambiguous.shown);
  const owner = f("Escalation owner", "combobox", { options: PEOPLE, value: PEOPLE[0], required: true });
  const reuse = await run(savingApp([DM, owner, CREATE]), flow(step("s1", [fill(owner, `{{field:${owner.key}}}`), fill(DM, "{{req:r1}}"), commit])), { requirements: [R1], context: { r1: HELEN }, personKeys: ["r1"] });
  check("context: an entry for a judgment field goes into that field and no other [J1-7]", reuse.app.saved[0]?.["Decision-maker"] === HELEN && reuse.app.saved[0]?.["Escalation owner"] === TOM && !/Helen/.test(reuse.text), reuse.shown);
  const email = f("Contact email", "textbox", { required: true });
  const signer = people("Contact");
  const mail = await run(savingApp([signer, email, CREATE]), flow(step("s1", [fill(email, `{{field:${email.key}}}`), fill(signer, "{{req:r1}}"), commit])), { requirements: reqs("1. The signatory", "r1"), context: { contact: TOM }, personKeys: ["contact"] });
  check("context: nor into a routine field of a similar name", mail.app.saved[0]?.Contact === TOM && mail.app.saved[0]?.["Contact email"] !== TOM, mail.shown);
  const [mine, theirs] = [people("Contact", { region: "Buyer" }), people("Contact", { region: "Sponsor", key: "combobox:contact@sponsor" })];
  const namesakes = await run(savingApp([mine, theirs, CREATE]), flow(step("s1", [fill(mine, "{{req:r1}}"), fill(theirs, "{{req:r2}}"), commit])), { requirements: reqs("1. The signatory\n2. The countersigner", "r1", "r2"), context: { contact: TOM }, personKeys: ["contact"], ask: nobody });
  check("context: an entry answers one field, not every field of its name", namesakes.ledger.filter((e) => e.after).length === 1 && namesakes.questions[0]?.fields.length === 1, namesakes.shown);
  const bad = await run(savingApp([DM, CREATE]), dmOnly, { requirements: [R1], context: { decisionMaker: "Zed Quill" }, personKeys: ["decisionMaker"], ask: BOTH });
  check("context: an entry the field does not offer is asked about", bad.questions.length === 1 && bad.outcome === "completed", bad.shown);
}

// ─────────────── what leaves the run ───────────────

async function evidenceCases() {
  // [J1-8]
  const leaky = fakeApp(pageWith([DM, NEXT], FORM), (n, a) => {
    if (n === "Next") a.show([button("Create opportunity for Tom Reyes")], { ...FORM, alerts: [`${TOM} cannot sign for this account`], definitions: [{ label: "Decision-maker", value: TOM }] });
    else a.show([button("Edit")], { url: "/app/opportunities/O-1?contact=Tom+Reyes", heading: "Created", headings: ["Created"], definitions: [] });
  });
  const said = await run(leaky, flow(step("s1", [fill(DM, "{{req:r1}}"), NEXT_CLICK]), step("s2", [commit])), { requirements: [R1], ask: BOTH });
  check("events: alerts, renamed controls, keys and addresses carry the field's name instead of the value [J1-8]", said.outcome === "completed" && !/tom|reyes|procurement/i.test(said.text) && /\[Decision-maker\] cannot sign/.test(said.text) && said.events.some((e) => e.type === "action_regrounded" && e.data?.toName === "Create opportunity for [Decision-maker]"), said.text);
  const verified = said.events.find((e) => e.type === "outcome_verified")?.data?.url;
  check("events: addresses are stored without identifiers and parameters", verified === "/app/opportunities/:id?contact=:v", String(verified));
  const refuses = await run(savingApp([DM, CREATE], {}, undefined, (n) => (n === "Decision-maker" ? `Option "${TOM}" not found in "Decision-maker"` : undefined)), flow(step("s1", [fill(DM, "{{req:r1}}"), commit])), { requirements: [R1], ask: BOTH });
  check("events: the driver's error about a person's answer does not hold it", refuses.outcome === "abandoned" && /did not take the value given/.test(refuses.error ?? "") && !/Tom|Reyes/.test(refuses.text + refuses.error), refuses.text);
  const blocked = await run(fakeApp(pageWith([DM, NEXT], FORM), () => `${TOM} blocks the way`), flow(step("s1", [fill(DM, "{{req:r1}}"), NEXT_CLICK])), { requirements: [R1], ask: BOTH });
  check("events: the error of the result is filtered as well: callers store it", blocked.outcome === "failed" && blocked.error === "[Decision-maker] blocks the way", blocked.error);
  const short = await run(savingApp([f("Risk rating", "textbox"), CREATE], {}, undefined, () => 'the value "X9" was refused'), flow(step("s1", [fill(f("Risk rating", "textbox"), "{{req:r1}}"), commit])), { requirements: reqs("1. Risk rating recorded", "r1"), ask: answers({ "Risk rating": "X9" }) });
  check("events: nor a value too short for the filter", !/X9/.test(short.text), short.text);
  const thrown = savingApp([DM, CREATE]);
  thrown.driver.perform = async () => { throw new Error(`cannot type "${TOM}"`); };
  const error = await run(thrown, flow(step("s1", [fill(DM, "{{req:r1}}"), commit])), { requirements: [R1], ask: BOTH }).then(() => "", (e: Error) => e.message);
  check("events: an error the run throws is filtered as well: callers store it", error === 'cannot type "[Decision-maker]"', error);
  const refusedAnswer = await run(savingApp([DM, NEXT], {}, (_n, a) => a.show([{ ...a.page.fields[0], invalid: true }, NEXT], { ...FORM, alerts: [`${TOM} has left`] })), flow(step("s1", [fill(DM, "{{req:r1}}"), NEXT_CLICK])), { requirements: [R1], ask: BOTH });
  check("the application refuses an answer: the run ends, says so, and asks no second time", refusedAnswer.questions.length === 1 && /did not accept your answer/.test(refusedAnswer.error ?? "") && !/Tom/.test(refusedAnswer.text + refusedAnswer.error), refusedAnswer.shown);

  // [J1-6]
  const one = people("Contact", { region: "Sponsor" });
  const other = f("Contact", "combobox", { region: "Billing", options: ["Ana Ruiz", "Bo Chen"], value: "", required: true });
  const sponsor = reqs("1. The signatory", "r1");
  const twoContacts = savingApp([one, NEXT], {}, (n, a) => { if (n === "Next") a.show([other, CREATE], { ...FORM, definitions: [{ label: "Contact", value: TOM }] }); });
  const twins = await run(twoContacts, flow(step("s1", [fill(one, "{{req:r1}}", { targetRegion: "Sponsor" }), NEXT_CLICK]), step("s2", [fill(other, "Bo Chen", { targetRegion: "Billing" }), commit])), { requirements: sponsor, ask: answers({ Contact: TOM }), policy: { steps: ["s1", "s2"] } });
  const rows = (twins.approvals[0]?.fields ?? []).map((x) => `${x.label}=${x.value} (${x.source})`).join("; ");
  check("approval: two fields of one name are two rows, each with its own source [J1-6]", rows === `Contact (Sponsor)=${TOM} (person); Contact (Billing)=Bo Chen (rule)`, rows + twins.shown);

  const wasStage = savingApp([f("Stage", "combobox", { options: ["New", "Won"], value: "New" }), NEXT], {}, (n, a) => { if (n === "Next") a.show([FS, CREATE], FORM); });
  const stages = await run(wasStage, flow(step("s1", [fill(f("Name", "textbox"), "{{field:textbox:name}}"), NEXT_CLICK]), step("s2", [fill(FS, "{{req:r2}}"), commit])), { requirements: [R2], ask: answers({ "Funding stage": "Approved" }) });
  check("question: a field of an earlier screen that only resembles a planned judgment field is not in it", stages.questions.map((x) => x.fields.map((y) => y.name).join()).join(" | ") === "Funding stage" && stages.outcome === "completed", stages.shown);

  // Sources
  const terms = box("I confirm this follows the refund policy");
  const fields = [DM, f("Amount", "textbox", { required: true }), f("Title", "textbox", { required: true, value: "Lead 7" }), f("Cost code", "textbox", { required: true }), terms];
  const sources = await run(savingApp([...fields, CREATE]), flow(step("s1", [fill(DM, "{{req:r1}}"), ...fields.slice(1, 4).map((x) => fill(x, `{{field:${x.key}}}`)), fill(terms, "true"), commit])), { requirements: [R1], context: { amount: "500" }, ask: BOTH });
  check("approval: every value says where it comes from", sources.approvals[0].fields!.map((x) => `${x.name}:${x.source}`).sort().join() === ["Decision-maker:person", "Amount:context", "Title:application", "Cost code:rule", `${terms.name}:statement`].sort().join(), JSON.stringify(sources.approvals[0].fields));
  check("approval: the person sees their own values, the event only that they decided", sources.approvals[0].payload["Decision-maker"] === TOM && JSON.stringify(sources.events.find((e) => e.type === "approval_requested")?.data?.decidedByPerson) === '["Decision-maker"]' && !("Decision-maker" in (sources.events.find((e) => e.type === "approval_requested")!.data!.payload as object)));
}

// ─────────────── what the run says at the end ───────────────

async function endCases() {
  // [J1-1]
  const fresh = savingApp([DM, FS, button("Save")], {}, (_n, a) => a.show([{ ...DM, required: true }, FS, button("Save")], { ...FORM, alerts: ["Opportunity O-1 created"] }));
  const save = click("Save", { targetCommit: true });
  const accepted = await run(fresh, flow(step("s1", [fill(DM, "{{req:r1}}"), fill(FS, "{{req:r2}}"), save])), { ask: BOTH });
  check("after a commit the application accepted, an empty form at the same address is not left for anyone [J1-1]", !accepted.leftForYou && !/Left for you/.test(accepted.error ?? "") && accepted.questions.length === 1 && accepted.app.clicked.join() === "Save" && accepted.consequential.map((c) => c.name).join() === "Save", accepted.shown);
  const asHuman = await run(savingApp([DM, FS, box("I confirm the terms"), button("Save")], {}, (_n, a) => a.show([{ ...DM, required: true }, FS, box("I confirm the terms"), button("Save")], { ...FORM, alerts: ["Opportunity O-1 created"] })), flow(step("s1", [save])), { actor: "human", policy: { steps: ["s1"] } });
  check("and nothing is ticked or submitted a second time because of the message", asHuman.outcome === "completed" && asHuman.app.clicked.join() === "Save", asHuman.shown);

  // [J1-2]
  const account = f("Account title", "textbox");
  const next = savingApp([DM, button("Save deal")], {}, (n, a) => { if (n === "Save deal") a.show([account, CREATE], FORM); });
  const over = await run(next, flow(step("s1", [fill(DM, "{{req:r1}}"), click("Save deal", { targetCommit: true })]), step("s2", [fill(account, "Acme"), commit])), { requirements: [R1], ask: BOTH });
  check("the answers of a form that was submitted do not hold up the next one, nor are its values shown again", over.outcome === "completed" && over.approvals.length === 2 && Object.keys(over.approvals[1].payload).join() === "Account title", over.shown);
  const twoCommits = savingApp([account, button("Create account")], {}, (n, a) => { if (n === "Create account") a.show([DM, FS, CREATE], FORM); });
  const second = await run(twoCommits, flow(step("s1", [fill(account, "Acme"), click("Create account", { targetCommit: true })]), step("s2", PLAN.steps[0].actions)), { ask: nobody });
  check("a run that stops before its second commit names the first and does not say that nothing was submitted [J1-2]", second.outcome === "abandoned" && second.approvals.length === 1 && !/Nothing was submitted/.test(second.error ?? "") && /"Create account" was already performed in this run/.test(second.error ?? "") && second.consequential.map((c) => c.name).join() === "Create account", second.error);
  const keptOpen = savingApp([f("Amount", "textbox"), DM, button("Save")], {}, (_n, a) => a.show([f("Amount", "textbox"), { ...DM, invalid: true }, button("Save")], { ...FORM, alerts: ["Choose a decision-maker"] }));
  const refused = await run(keptOpen, flow(step("s1", [save])), { requirements: [R1], actor: "human", policy: { steps: ["s1"] } });
  check("a commit the application refused is said as such", /"Save" was clicked and the application kept the form open/.test(refused.error ?? "") && refused.consequential[0]?.keptFormOpen === true, refused.error);

  // [J1-3]
  for (const [scope, o] of [["Get It Done", { actor: "human", policy: { scope: "routine", steps: ["s1"] } }], ["Do this step for me", { actor: "human", policy: { steps: ["s1"] } }], ["an agent run", {}]] as [string, Options][]) {
    const banner = savingApp([{ ...DM, required: true }, button("Show details", { expanded: false }), NEXT], { alerts: ["Scheduled maintenance on Sunday"] });
    const r = await run(banner, flow(step("s1", [fill(DM, "{{req:r1}}"), click("Show details"), NEXT_CLICK])), { requirements: [R1], ...o });
    check(`a banner that was there before ends nothing, ${scope} [J1-3]`, r.app.clicked.join() === "Show details,Next" && !r.events.some((e) => e.type === "validation_error"), r.shown);
  }
  const insists = savingApp([{ ...DM, required: true }, NEXT], { alerts: ["Scheduled maintenance on Sunday"] }, (_n, a) => a.show(a.page.elements, { ...FORM, alerts: ["Scheduled maintenance on Sunday", "Choose a decision-maker"] }));
  const waiting = await run(insists, flow(step("s1", [fill(DM, "{{req:r1}}"), NEXT_CLICK]), step("s2", [commit])), { requirements: [R1], actor: "human", policy: { steps: ["s1", "s2"] } });
  check("a new message about a required field that was left ends the run there", waiting.outcome === "abandoned" && /Decision-maker \(the application does not go on without it\)/.test(waiting.error ?? "") && waiting.app.clicked.join() === "Next", waiting.shown);
  const marked = await run(savingApp([DM, NEXT], {}, (_n, a) => a.show([{ ...DM, invalid: true }, NEXT], FORM)), flow(step("s1", [fill(DM, "{{req:r1}}"), NEXT_CLICK])), { requirements: [R1], actor: "human", policy: { steps: ["s1"] } });
  check("a field that became invalid is a refusal without any message", marked.outcome === "abandoned" && /Decision-maker/.test(marked.error ?? ""), marked.shown);
  const denied = await run(savingApp([DM, FS, CREATE]), PLAN, { ask: BOTH, approve: () => "denied" });
  check("a denied approval submits nothing", denied.outcome === "abandoned" && denied.app.saved.length === 0 && denied.consequential.length === 0, denied.shown);
}

// ─────────────── the plan and the demonstration ───────────────

async function planCases() {
  const planner = new HeuristicPlanner();
  const plan = async (requirements: Requirement[], first: SemanticElement[], rest: Partial<DiscoveredState> = {}) => {
    const page = pageWith([...first, CREATE], FORM);
    const state = { id: "s", label: "New", route: FORM.url, url: FORM.url, page, path: [], depth: 0, revealed: {}, screenNodeId: "n", ...rest } as unknown as DiscoveredState;
    const parsed = { ...(await planner.parseObjective({ objectiveText: "Create an opportunity", appName: "A" })), requirements };
    return planner.inferWorkflow({ parsed, states: [state], graph: createGraph("g"), startUrl: FORM.url });
  };
  const show = (w: Workflow) => w.steps.flatMap((s) => s.actions).filter((a) => a.value).map((a) => `${a.targetName}=${a.value}`).join("; ");
  const champion = people("Champion", { required: true });
  const buyer = people("Economic buyer", { required: true });
  const named = reqs("1. An economic buyer and a champion named", "r1");
  const pair = await plan(named, [champion, buyer]);
  const pairRun = await run(savingApp([champion, buyer, CREATE]), pair, { requirements: named, ask: answers({ "Economic buyer": HELEN }) });
  check("plan: every field that answers a judgment requirement is bound to it and asked about [INV-2]", !show(pair).includes("{{field:") && pairRun.questions[0]?.fields.length === 2 && pairRun.value("Champion") === PEOPLE[0] && pairRun.app.saved.length === 0, show(pair) + pairRun.shown);
  const budget = reqs("1. Budget approval confirmed (Approved or Allocated)", "r1");
  const statementBox = box("Budget approval confirmed");
  const consent = await plan(budget, [stage("Budget approval status"), statementBox]);
  const consentRun = await run(savingApp([stage("Budget approval status"), statementBox, CREATE]), consent, { requirements: budget, ask: answers({ "Budget approval status": "Approved" }) });
  check("plan: the consent rule does not tick a box that states the judgment [INV-5]", !show(consent).includes("=true") && consentRun.value("Budget approval confirmed") === "false" && consentRun.app.saved.length === 0, show(consent) + consentRun.shown);
  const rls = reqs("1. Row level security enabled\n2. Role reviewed", "r1", "r2");
  const toggle = f("Row level security", "switch", { checked: false, region: "Security" });
  const role = f("Role", "combobox", { options: ["anon", "service"], value: "anon", required: true, region: "Security" });
  const revealed = await plan(rls, [toggle, role], { revealed: { "Row level security": [role.key] } } as unknown as Partial<DiscoveredState>);
  const revealRun = await run(savingApp([toggle, CREATE], {}, undefined, (n, a) => { if (n === "Row level security") a.show([...a.page.elements, role], FORM); }), revealed, { requirements: rls, ask: nobody });
  check("plan: a switch it turns on to reveal fields is left when it answers a judgment requirement [commit-6]", /Row level security=/.test(show(revealed)) && revealRun.value("Row level security") === "false" && revealRun.approvals.length === 0, show(revealed) + revealRun.shown);

  // [INV-1]
  const traced = (name: string, role2: ElementRole, kind: TraceEvent["kind"], extra: Partial<TraceEvent> = {}): TraceEvent => ({ t: 1, kind, key: `${role2}:${name.toLowerCase().replace(/[^a-z0-9]+/g, "-")}`, name, role: role2, route: FORM.url, url: FORM.url, stateLabel: "New", fingerprint: "f", heading: "New", ...extra });
  const objective = { ...(await planner.parseObjective({ objectiveText: "x", appName: "A" })), requirements: REQS };
  const old = { id: "v1", route: FORM.url, path: [], page: pageWith([DM, FS]) } as unknown as DiscoveredState;
  const trace = [traced("Economic buyer", "combobox", "change"), traced("Budget confirmation", "combobox", "change"), traced("Create opportunity", "button", "click", { commit: true })];
  const rebuilt = reconstructWorkflow(trace, { objective, states: [old], startUrl: FORM.url, planner: "heuristic" }).workflow;
  const updated = [people("Economic buyer"), stage("Budget confirmation"), CREATE];
  check("demonstration: fields discovery never saw are bound to the judgment they ask for, and the step guides [INV-1]", show(rebuilt) === "Economic buyer={{req:r1}}; Budget confirmation={{req:r2}}" && rebuilt.steps.some((s) => s.judgment), show(rebuilt));
  const replay = await run(savingApp(updated), rebuilt);
  check("demonstration: replayed without a person, nothing is chosen and nothing is submitted [INV-1]", replay.app.saved.length === 0 && replay.left.length === 2 && replay.approvals.length === 0, replay.shown);
  const stored = { ...rebuilt, steps: rebuilt.steps.map((s) => ({ ...s, judgment: false, actions: s.actions.map((a) => (a.value ? { ...a, value: `{{field:${a.target}}}` } : a)) })) };
  const oldReplay = await run(savingApp(updated), stored, { ask: answers({ "Economic buyer": TOM, "Budget confirmation": "Approved" }) });
  check("demonstration: a workflow stored before this rule asks as well", oldReplay.questions[0]?.fields.length === 2 && oldReplay.outcome === "completed", oldReplay.shown);
}

// ─────────────── what is stored and exported ───────────────

async function recordCases() {
  const kept = new Map<string, string>();
  Object.assign(globalThis, { localStorage: { getItem: (k: string) => kept.get(k) ?? null, setItem: (k: string, v: string) => void kept.set(k, v), removeItem: (k: string) => void kept.delete(k) } });
  const { useSynforma } = await import("../lib/synforma/store");
  const store = useSynforma.getState;
  const VALUE = /Tom.{1,3}Reyes|Procurement|Allocated/i;
  const program = (extra: Partial<Program> = {}): Program => ({ id: "p", title: "P", objectiveText: "x", application: { name: "A", baseUrl: "/app" }, parsed: { requirements: REQS } as Program["parsed"], workflow: PLAN, graphId: "g", status: "active", planner: "heuristic", createdAt: 0, updatedAt: 0, ...extra });

  // A run whose application repeats the choice in the name of its submit button and in the address.
  const perform = async (decision: "granted" | "denied") => {
    store().resetAll();
    store().upsertProgram(program());
    store().addRun({ id: "r", programId: "p", workflowId: "w", actor: "agent", mode: "act", startedAt: 0, interventionIds: [], requirementsMet: [], regroundings: 0 });
    const app = savingApp([DM, FS, f("Notes", "textbox"), CREATE], { url: "/app/new?contact=Tom+Reyes" });
    const shown: Request[] = [];
    const r = await run(app, flow(step("s1", [fill(DM, "{{req:r1}}"), fill(FS, "{{req:r2}}"), fill(f("Notes", "textbox"), "Seen by Ana"), commit])), {
      ask: BOTH,
      approve: (q) => {
        shown.push(q);
        const request: ApprovalRequest = { ...q, title: "Create opportunity for Tom Reyes", id: "apr_1", runId: "r", requestedAt: 1 };
        store().addApproval(request);
        store().decideApproval("apr_1", decision);
        return decision;
      },
    });
    for (const e of r.ledger) store().addLedger({ ...e, action: { ...e.action, ...(e.actionClass === "C_consequential_write" ? { liveName: "Create opportunity for Tom Reyes" } : {}) } });
    for (const e of r.events) store().addEvent({ runId: "r", type: e.type as RunEvent["type"], data: e.data, message: e.message });
    return { r, shown };
  };
  for (const decision of ["denied", "granted"] as const) {
    const { r, shown } = await perform(decision);
    const record = store().approvals.apr_1;
    const text = JSON.stringify(store().approvals);
    check(`a ${decision} approval: the request the dialog shows holds the person's values, the stored record does not`, VALUE.test(JSON.stringify(shown[0].payload)) && !VALUE.test(text) && !VALUE.test(JSON.stringify({ ...JSON.parse(kept.get("synforma-store-v1")!).state, ledger: [], programs: {} })), text);
    check(`a ${decision} approval: the record says which fields a person decided, and the decision`, record.decision === decision && record.fields!.filter((x) => x.source === "person").map((x) => x.name).join() === "Decision-maker,Funding stage" && /Decided by a person/.test(record.payload["Decision-maker"]) && /\[Decision-maker\]/.test(record.title) && record.payload.Notes === "Seen by Ana", text);
    check(`after a ${decision} approval the ledger keeps the values, for Undo`, store().ledger.filter((e) => e.decidedBy === "person").every((e) => VALUE.test(e.after!.value) && e.before) && r.ledger.length > 2);
    const { programs, ...file } = JSON.parse(store().exportJSON());
    const exported = JSON.stringify(file);
    const leak = VALUE.exec(exported);
    check(`after a ${decision} approval the export holds none of the values, and says that a person decided`, !leak && file.ledger.filter((e: LedgerEntry) => e.decidedBy === "person" && !e.before && !e.after && !e.rollback.possible).length === 2 && Boolean(programs.p), leak ? exported.slice(Math.max(0, leak.index - 200), leak.index + 60) : exported.slice(0, 200));
    check(`after a ${decision} approval the export keeps the values nobody had to judge`, file.ledger.some((e: LedgerEntry) => e.action.targetName === "Notes" && e.after?.value === "Seen by Ana" && e.before?.value === ""), exported.slice(0, 200));
  }

  // Another request of the same run, about a form that no longer lists the answer.
  await perform("granted");
  store().addApproval({ id: "apr_tom", runId: "r", stepId: "s1", title: "Notify Tom Reyes", summary: "", payload: {}, requestedAt: 2 });
  check("a later request of the run that names the person's choice is stored without it", !VALUE.test(JSON.stringify(store().approvals.apr_tom)), JSON.stringify(store().approvals.apr_tom));
  store().addApproval({ id: "apr_123", runId: "r", stepId: "s1", title: "t", summary: "", payload: { Seats: "123" }, fields: [{ key: "k", name: "Seats", label: "Seats", value: "123", source: "person" }], requestedAt: 2 });
  check("a short value is not looked for in the identifiers of the record", store().approvals.apr_123?.id === "apr_123" && store().approvals.apr_123.payload.Seats !== "123");

  // What an earlier build of this browser may hold: a request stored as it was asked, and a routine entry that names the choice.
  const raw: ApprovalRequest = { id: "apr_raw", runId: "r", stepId: "s1", title: "Create", summary: "", payload: { "Decision-maker": TOM }, requestedAt: 3 };
  const own = store().ledger.find((e) => e.action.targetName === "Notes")!;
  useSynforma.setState((x) => ({ approvals: { ...x.approvals, apr_raw: raw }, ledger: [...x.ledger, { ...own, id: "l_raw", before: { key: own.before!.key, value: `For ${TOM}` } }] }));
  const old = JSON.parse(store().exportJSON());
  check("export: an approval or an entry stored with the value leaves without it", !VALUE.test(JSON.stringify([old.approvals, old.ledger])) && old.approvals.apr_raw.payload["Decision-maker"] === "[Decision-maker]", JSON.stringify(old.approvals.apr_raw));

  // Who wrote the work context.
  const context = { entryUrl: "/app", decisionMaker: TOM, fundingStage: "Unknown", amount: "61000", note: "x" };
  check("a program without a record has no person's keys, nor has a record that does not fit its context", personKeysOf(program({ context })).length === 0 && personKeysOf(program({ context, personKeys: "amount" as unknown as string[] })).length === 0 && personKeysOf(program({ personKeys: ["amount"] })).length === 0 && personKeysOf(program({ context, personKeys: ["amount", "gone"] })).join() === "amount");
  store().resetAll();
  store().upsertProgram(program({ context, personKeys: ["decisionMaker", "amount"] }));
  const file = store().exportJSON();
  const p = JSON.parse(file).programs.p as Program;
  check("export: the entry with which a person answers a judgment field is left out, with its key; their other entries stay", !VALUE.test(JSON.stringify(p.context)) && !("decisionMaker" in p.context!) && p.context!.amount === "61000" && p.personKeys!.join() === "amount", JSON.stringify(p));
  check("export: a suggestion for a judgment field is nobody's decision and stays", p.context!.fundingStage === "Unknown");
  check("export: the stored program is not changed by it", store().programs.p.context!.decisionMaker === TOM);
  store().importJSON(file);
  const back = store().programs.p;
  const again = await run(savingApp([DM, CREATE]), flow(step("s1", [fill(DM, "{{req:r1}}"), commit])), { requirements: [R1], context: back.context, personKeys: personKeysOf(back), ask: nobody });
  check("an imported program asks again", again.questions.length === 1 && again.app.saved.length === 0, again.shown);

  // The end of a run, in words.
  const kindly = await run(savingApp([DM, f("Cost code", "textbox"), CREATE]), flow(step("s1", [fill(f("Cost code", "textbox"), "CC-1"), fill(DM, "{{req:r1}}"), commit])), { requirements: [R1], ask: BOTH, approve: () => "denied" });
  check("a result lists what was entered, without what a person decided", kindly.entered?.map((x) => `${x.label}=${x.value}`).join() === "Cost code=CC-1" && kindly.entered[0].source === "rule", JSON.stringify(kindly.entered));
  const twice = await run(fakeApp(pageWith([button("Create account"), CREATE], FORM)), flow(step("s1", [click("Create account"), commit])), { requirements: [], approve: (_q, _a, n) => (n === 1 ? "granted" : "denied") });
  check("one commit performed and a second denied: the end names the first and does not say that nothing was submitted", endText(twice) === 'Approval denied. "Create account" was already performed in this run.', endText(twice) + twice.shown);
  check("nothing performed: the end says so once", endText(kindly) === "Approval denied. Nothing was submitted.", endText(kindly));
  const refusing = fakeApp(pageWith([CREATE], FORM), (_n, a) => a.show([CREATE], { ...FORM, alerts: ["The name must be unique"] }));
  const refusedCommit = await run(refusing, flow(step("s1", [commit])), { requirements: [], actor: "human", policy: { steps: ["s1"] } });
  check("a commit the application refused, with its form still open, is not finished, and the end says so", refusedCommit.outcome === "completed" && !finished(refusedCommit, true) && !finished(refusedCommit) && endText(refusedCommit).endsWith('"Create opportunity" was clicked and the application kept the form open.') && !/already performed|Nothing was/.test(endText(refusedCommit)), endText(refusedCommit) + refusedCommit.shown);
  const accepted = await run(savingApp([CREATE]), flow(step("s1", [commit])), { requirements: [], actor: "human", policy: { steps: ["s1"] } });
  const noCommit = { outcome: "completed", consequential: [] };
  check("an accepted commit is finished; a commit step that submitted nothing is not, another step is", finished(accepted, true) && !finished(noCommit, true) && finished(noCommit) && !finished({ ...noCommit, outcome: "abandoned" }), accepted.shown);
  const stopped = await run(savingApp([DM, FS, CREATE]), PLAN, { ask: nobody });
  check("the end is told from everything done before, not from the last call alone", (endText(stopped, performedControls(twice.ledger)).match(/submitted|performed/g) ?? []).join() === "performed", endText(stopped, performedControls(twice.ledger)));
  const event = (type: RunEvent["type"], data: Record<string, unknown>, message = ""): RunEvent => ({ id: "e", runId: "r", t: 0, type, data, message });
  const recap = composeRecap([event("action_executed", { ok: true }, "Fill Amount"), event("action_executed", { ok: true, decidedByPerson: true }, "Decision-maker, a person's decision"), event("note", { skippedJudgment: "Funding stage" }), event("note", { skippedJudgment: "Funding stage" })], "r");
  check("the recap says what was left, once, and claims no decision", recap.text === "Synforma handled 1 routine action and left 1 judgment field to you." && recap.left.join() === "Funding stage", recap.text);
}

void (async () => {
  valueCases();
  await questionCases();
  await guardCases();
  await gateCases();
  await contextCases();
  await evidenceCases();
  await endCases();
  await planCases();
  await recordCases();
  console.log(failed ? `\n${failed} check(s) failed` : "\nALL PASS");
  process.exit(failed ? 1 : 0);
})();
