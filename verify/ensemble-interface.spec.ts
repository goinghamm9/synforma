/**
 * What a person reads about several readers (no browser, no key, no network). Run from synforma/:
 *   npx tsx verify/ensemble-interface.spec.ts
 * Verifies: the line about a plan's readers says no more than the report holds; every kind of item is in the Readers
 * table, in words; what each reader did, and why one was not asked; the words of a question and of a ruling, and that
 * the ruling block looks the same for every option; the waiting line; who is a reader in the Settings table; and, as a
 * measurement, what the three readings by the rules disagree about on the five default objectives.
 */
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { ReadingQuestion, type ReadingProps } from "../components/demo/readers/reading-question";
import { LostRulings } from "../components/demo/readers/lost-rulings";
import { ReadersSection } from "../components/demo/readers/readers-section";
import { hasRulings, Rulings, type RulingsProps } from "../components/demo/readers/rulings";
import { budgetLine, consequences, countsLine, flaggedBefore, itemGroups, jobWords, readingLine, whyAPerson, whyUnmet } from "../components/demo/readers/words";
import { UnderstandPanel } from "../components/demo/phases/understand-panel";
import { plannerLabelFor } from "../components/demo/session/helpers";
import { ModelActivityPanel } from "../components/models/model-activity-panel";
import { Readers } from "../components/settings/planner-section";
import { TooltipProvider } from "../components/ui";
import { PlannerWaitLine } from "../components/planner/planner-wait-line";
import { disputesOf, rulingOn, storedReport, storedRulings, withRuling } from "../lib/synforma/engine/disputes";
import { acceptedFrom, storedProposals } from "../lib/synforma/engine/own-list";
import { earlierReading, planAgain, planProgram, readingEnd, type PlanInput, type PlannedProgram } from "../lib/synforma/engine/plan-program";
import type { Decider } from "../lib/synforma/decisions/types";
import { EnsemblePlanner, type EnsembleItem, type EnsembleReport } from "../lib/synforma/ensemble";
import { createGraph } from "../lib/synforma/graph/work-graph";
import { buildModelMatrix } from "../lib/synforma/models/matrix";
import { askedFor, participantsOf } from "../lib/synforma/models/participants";
import type { PlannerRequest, PlannerStatus } from "../lib/synforma/planner/protocol";
import type { ParsedObjective, Program, StoredRuling, SynformaSettings } from "../lib/synforma/types";
import { DISCOVERED_TARGETS, loadDiscovered, type DiscoveredFixture, type DiscoveredTargetId } from "./fixtures/discovered";

let failed = 0;
function check(name: string, ok: boolean, detail = "") {
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${!ok && detail ? ` — ${detail.slice(0, 900)}` : ""}`);
  if (!ok) failed += 1;
}
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

type Model = { reads?: Partial<ParsedObjective>; places?: Record<string, string>; error?: string };
interface Case {
  plan: PlannedProgram;
  program: Program;
  found: DiscoveredFixture;
}
const programOf = (plan: PlannedProgram, rulings?: StoredRuling[]): Program =>
  JSON.parse(JSON.stringify({ id: "p", title: "t", objectiveText: plan.objectiveText, application: { name: "App", baseUrl: "/" }, parsed: plan.parsed, workflow: plan.workflow, graphId: "g", status: "understood", planner: "ensemble", ensemble: plan.report, flagged: plan.flagged, proposals: plan.proposals, accepted: plan.accepted, rulings, createdAt: 1, updatedAt: 2 })) as Program;

/** Plans a practice application from its recorded discovery. A model places requirements by the name of a field. */
async function planned(target: DiscoveredTargetId, models: Record<string, Model> = {}, objective?: string, more: Partial<PlanInput> = {}): Promise<Case> {
  const found = loadDiscovered(target);
  const empty = { title: "", population: "", targetBehavior: "", requirements: [], policyConstraints: [], successDefinition: "", objectHints: [], entryHints: [], confidence: 0.5 };
  const mappings = (request: PlannerRequest, places: Record<string, string>) =>
    request.task !== "mapFields" ? [] : Object.entries(places).map(([requirementId, name]) => {
      const state = request.states.find((s) => s.fields.some((f) => f.name === name))!;
      return { requirementId, stateId: state.id, fieldKey: state.fields.find((f) => f.name === name)!.key, confidence: 0.9, rationale: "SECRET OPINION" };
    });
  const planner = new EnsemblePlanner({
    models: Object.keys(models).map((model) => ({ configured: true, provider: "local", model })),
    call: async (member, request) => {
      const { reads, places = {}, error } = models[member.model!];
      if (error) return { ok: false, error };
      return { ok: true, result: request.task === "mapFields" ? { mappings: mappings(request, places), stepModes: [] } : { ...empty, ...reads }, meta: { usage: { inputTokens: 100, outputTokens: 20 } } };
    },
  });
  const plan = await planProgram({ planner, objectiveText: objective ?? found.objective, appName: found.appName, states: found.states, graph: createGraph("g"), startUrl: found.startUrl, ...more });
  return { plan, program: programOf(plan), found };
}
async function ruled(c: Case, itemId: string, pick: string | null): Promise<Case> {
  const answer = pick === null ? null : disputesOf(c.program).find((d) => d.itemId === itemId)!.options.find((o) => o.label.startsWith(pick))!.answer;
  const rulings = withRuling(storedRulings(c.program), rulingOn(c.program, itemId, answer, "you", Date.UTC(2026, 0, 1, 12))!);
  const plan = (await planAgain(c.plan, c.found.states, createGraph("g"), rulings))!;
  return { ...c, plan, program: programOf(plan, rulings) };
}
const reportOf = (c: Case) => storedReport(c.program)!;
/** Just enough of a report to put one item in the table. The program has the requirements it speaks of: one without its item would be a question that was lost. */
const withItems = (c: Case, items: EnsembleItem[], over: Partial<EnsembleReport> = {}): Program => ({ ...c.program, parsed: { ...c.program.parsed!, requirements: c.program.parsed!.requirements.filter((r) => items.some((x) => x.id === `mapping:${r.id}`)) }, ensemble: { ...c.program.ensemble!, items, disputes: [], ...over } });
const html = (c: Case, over: Partial<RulingsProps> = {}) => renderToStaticMarkup(createElement(Rulings, { program: c.program, busy: null, planning: false, asksAgain: "nobody", asksForNewPlan: [], states: c.found.states, onRule: () => true, onWithdraw: () => true, onRenew: () => true, onSetAside: () => true, onPlanAgain: () => {}, ...over }));
const textOf = (markup: string) => markup.replace(/<[^>]+>/g, " ").replace(/&#x27;/g, "'").replace(/\s+/g, " ");

// ─────────────── 1 The measurement and the line ───────────────

async function measured() {
  const said: Record<string, string[]> = {};
  for (const target of DISCOVERED_TARGETS) {
    const c = await planned(target);
    said[target] = disputesOf(c.program).map((d) => `${d.requirement?.number}: ${d.options.map((o) => `${o.label} (${o.readers.join(" + ")})${o.barred ? ` ${o.barred}` : ""}`).join(" | ")}`);
    console.log(`     measured on ${target}, the three readings by the rules: ${readingLine(c.program)?.text}${said[target].length ? ` — requirement ${said[target].join("; ")}` : ""}`);
  }
  check("1 the three readings by the rules disagree about one requirement of the CRM's objective and nothing else", same(said, { crm: ["2: Funding stage on New opportunity (the rules + the rules by offered options) | Status on Leads (the rules by field names) elsewhere"], billing: [], data: [], erp: [], assistant: [] }), JSON.stringify(said));
  const line = async (target: DiscoveredTargetId, models?: Record<string, Model>) => readingLine((await planned(target, models)).program)?.text;
  const counted = (text: string | undefined) => { const [, n, list = ""] = /Of (\d+) items?: (.*?)\. /.exec(text ?? "") ?? []; return Number(n) === (list.match(/ on \d+/g) ?? []).reduce((sum, x) => sum + Number(x.slice(4)), 0); };
  check("honesty-1: readers that name different fields do not agree, also where their answers did not count", (await line("data")) === "2 readers planned this. Of 11 items: the readers said the same on 2, one reader's answer was used on 1, they differed and the rules' plan stands on 3, nobody called a requirement a judgment on 5. Nothing needs your ruling" && counted(await line("data")), await line("data"));
  check("1 a reading that the plan has no use for is no agreement", /^3 readers planned this\. Of 12 items: .*an answer was given and not used on 1, nobody called a requirement a judgment on 5\. Nothing needs your ruling$/.test((await line("billing")) ?? "") && counted(await line("billing")), await line("billing"));
  check("1 one question is open", (await line("crm")) === "1 disagreement needs your ruling", await line("crm"));
  check("1 a reader that failed did not plan, and is counted as one that gave no answer", /^2 readers planned this\..* Nothing needs your ruling\. 1 reader gave no usable answer in at least one job$/.test((await line("data", { a: { error: "planner timed out" } })) ?? ""), await line("data", { a: { error: "planner timed out" } }));
  check("honesty-1: nor did one that answered and said nothing", /^2 readers planned this\..* 1 reader had no part in placing anything$/.test((await line("data", { a: {} })) ?? ""), await line("data", { a: {} }));
  // Agreement, and everything that is none.
  const c = await planned("data", { a: {}, b: {} });
  const at = (member: string, answer: string, counted = true) => ({ member, answer, counted });
  const [a, b] = ["model:local/a", "model:local/b"];
  const item = (kind: EnsembleItem["kind"], answers: ReturnType<typeof at>[], over: Partial<EnsembleItem> = {}): EnsembleItem => ({ id: `${kind}:r1`, kind, job: "mapFields", subject: "r1", answers, outcome: "agreed", applied: answers[0]?.answer, ...over });
  // Where the plan has the two requirements: an item that said something else would contradict it.
  const [x, y] = ["r1", "r2"].map((id) => reportOf(c).items.find((i) => i.id === `mapping:${id}`)!.answers[0].answer);
  const all = item("mapping", [at("rules", x), at(a, x), at(b, x)]);
  const second = (answers: ReturnType<typeof at>[], over: Partial<EnsembleItem> = {}) => item("mapping", answers, { id: "mapping:r2", subject: "r2", ...over });
  const lineOf = (items: EnsembleItem[], over: Partial<EnsembleReport> = {}) => readingLine(withItems(c, items, over))?.text ?? "";
  check("1 every reader said the same and the plan has it: they agree", lineOf([all]) === "3 readers planned this and agree" && lineOf([all, item("judgment", [], { outcome: "silent", applied: undefined })]) === "3 readers planned this and agree", lineOf([all]));
  check("35: two that each answered everything agree, and the third is not counted with them", lineOf([all, second([at("rules", y), at(a, y)])]) === "3 readers planned this; 2 of them had an answer to everything, and all answers are the same", lineOf([all, second([at("rules", y), at(a, y)])]));
  check("35: where no two answered everything nobody is said to agree, although no two answers differ", !/agree|same\b.*everything/.test(lineOf([item("mapping", [at("rules", x), at(a, x)]), second([at("rules", y), at(b, y)])])) && /^3 readers planned this\. Of 2 items: the readers said the same on 2\./.test(lineOf([item("mapping", [at("rules", x), at(a, x)]), second([at("rules", y), at(b, y)])])));
  for (const [what, other] of [
    ["another field that did not count", second([at("rules", y), at(a, "y", false)])],
    ["a requirement that nobody placed", second([], { outcome: "silent", applied: undefined })],
    ["a flag of one model alone", item("judgment", [at(a, "judgment")], { outcome: "single" })],
    ["a flag nobody set, kept from before", item("judgment", [], { outcome: "silent", applied: "judgment" })],
    ["a mode that one model lowered", item("mode", [at("rules", "act"), at(a, "guide")], { outcome: "cautious", applied: "guide" })],
    ["a wording of one model", item("wording", [at("rules", "Ours"), at(a, "Theirs")], { job: "parseObjective", outcome: "first", applied: "Theirs" })],
    ["an answer the plan could not use", second([at(a, "x")], { outcome: "single", applied: undefined })],
    ["a reading that is not used", item("reading", [at("rules", "x"), at(a, "y", false)], { job: "parseObjective", outcome: "rejected", applied: undefined })],
  ] as const) check(`rules-6, honesty-1: ${what} is no agreement`, /^3 readers planned this\. Of /.test(lineOf([all, other])) && /Nothing needs your ruling$/.test(lineOf([all, other])), lineOf([all, other]));
  const dropped = reportOf(c).members.map((m) => (m.id === b ? { ...m, jobs: { ...m.jobs, mapFields: { status: "dropped" as const, reason: "budget: tokens" } } } : m));
  check("safety-4: a model that the budget kept out of a job did not plan", lineOf([all], { members: dropped }) === "2 readers planned this and agree. 1 reader had no part in placing anything", lineOf([all], { members: dropped }));
  const settled = await ruled(await planned("crm"), "mapping:r2", "Funding stage");
  check("1 after the ruling the line says that one was needed", /^3 readers planned this\. .*, a person ruled on 1\. Nothing needs your ruling$/.test(readingLine(settled.program)?.text ?? "") && readingLine(settled.program)?.open === 0, readingLine(settled.program)?.text);
  const crmOpen = readingLine((await planned("crm")).program);
  check("1 next to an open question the counts are there too", /^3 readers planned this\. Of \d+ items: .* 1 needs a ruling$/.test(crmOpen?.counts ?? ""), crmOpen?.counts);
  check("1 a plan of one planner has no line", readingLine({ ...settled.program, planner: "heuristic", ensemble: undefined, rulings: undefined }) === null && readingLine({ ...settled.program, workflow: undefined }) === null);
}

// ─────────────── 2 The Readers table ───────────────

async function table() {
  const c = await planned("crm", { a: { places: { r3: "Next step" }, reads: { title: "Qualify <b>well</b>", objectHints: ["contact"] } }, b: { error: "daily planner budget reached" } });
  const report = reportOf(c);
  const groups = itemGroups(c.program, report, c.found.states);
  const row = (id: string) => groups.flatMap((g) => g.rows).find((r) => r.id === id);
  check("2 no item of the report is left out", groups.reduce((n, g) => n + g.rows.length, 0) === report.items.length && report.items.length > 11, `${report.items.length}`);
  const r3 = row("mapping:r3");
  check("2 a disputed item: each reader's answer as a field's name, and what stands until then", r3?.outcome === "Disputed" && r3.inForce === "Decision timeline on New opportunity, as the rules plan it" && r3.answers.some((a) => a.reader === "local · a" && a.text === "Next step on New opportunity" && a.counted), JSON.stringify(r3));
  check("2 an agreed one", row("mapping:r1")?.outcome === "Agreed" && row("mapping:r1")?.inForce === "Decision-maker on New opportunity", JSON.stringify(row("mapping:r1")));
  check("2 a model's reading that is not used, with the reason", row("reading:objectHints")?.outcome === "Not used" && /does not change where the plan ends/.test(row("reading:objectHints")?.note ?? ""), JSON.stringify(row("reading:objectHints")));
  check("2 no address of a field is shown in place of its name", !groups.some((g) => g.rows.some((r) => /::/.test(r.inForce + r.answers.map((a) => a.text).join()))), JSON.stringify(groups));
  const item = (over: Partial<EnsembleItem> & Pick<EnsembleItem, "id" | "kind">): EnsembleItem => ({ job: "mapFields", subject: over.id.split(":")[1] ?? over.id, answers: [], outcome: "silent", ...over });
  const step = c.program.workflow!.steps[0];
  const every = withItems(c, [
    item({ id: "destination", kind: "destination", outcome: "ruled", applied: "", answers: [{ member: "rules", answer: "/sandbox/crm/leads::", counted: true }, { member: "model:local/a", answer: "", counted: false }] }),
    item({ id: "mapping:r4", kind: "mapping", outcome: "ruled", note: "left to the person" }),
    item({ id: "mapping:r5", kind: "mapping", outcome: "single", note: "given up: it would change where the plan ends", answers: [{ member: "rules:names", answer: "/nowhere::textbox:x", counted: true }] }),
    item({ id: `mode:${step.id}`, kind: "mode", subject: step.id, outcome: "cautious", applied: "guide", answers: [{ member: "rules", answer: "act", counted: true }, { member: "model:local/a", answer: "guide", counted: true }] }),
    item({ id: "requirement:unlisted", kind: "requirement", outcome: "rejected", answers: [{ member: "model:local/a", answer: "a line of its own", counted: false }] }),
    item({ id: "constraint:1", kind: "constraint", subject: "No contracts", outcome: "rejected", note: "not stated in the objective" }),
    item({ id: "wording:title", kind: "wording", outcome: "first", applied: "Theirs", answers: [{ member: "rules", answer: "Ours", counted: true }, { member: "model:local/a", answer: "Theirs", counted: true }] }),
  ]);
  const rows = itemGroups(every, storedReport(every)!, c.found.states).flatMap((g) => g.rows.map((r) => [r.about, r.outcome, r.inForce, r.answers.map((a) => a.text).join("|"), r.note ?? ""]));
  check("2 every kind has words, every note stays", same(rows, [
    ["The objective", "Ruled by a person", "No plan", "Leads, nothing is submitted|No plan", ""],
    ["Requirement 4: Competitors recorded, or \"None identified\"", "Ruled by a person", "Left to a person", "", "left to the person"],
    ["Requirement 5: A next step scheduled within 14 days", "One answer counted", "Next step on New opportunity, as the rules plan it", "/nowhere::textbox:x", "given up: it would change where the plan ends"],
    [`Step 1: ${step.title}`, "The most careful one", "Guide", "Act|Guide", ""],
    ["Lines that are not in the list", "Not used", "Nothing", "a line of its own", ""],
    ["No contracts", "Not used", "Nothing", "", "not stated in the objective"],
    ["Title", "The first one given", "Theirs", "Ours|Theirs", ""],
  ]), JSON.stringify(rows));
  const wording = itemGroups(every, storedReport(every)!, c.found.states).find((g) => g.kind === "wording")!.rows[0];
  check("honesty-13: a wording that is not in force is marked as not used", same(wording.answers.map((a) => a.aside), ["not used", undefined]));
  const lost = withItems({ ...c, program: { ...c.program, workflow: { ...c.program.workflow!, steps: c.program.workflow!.steps.map((s) => ({ ...s, actions: s.actions.filter((a) => a.value !== "{{req:r5}}") })) } } }, [item({ id: "mapping:r5", kind: "mapping", outcome: "silent" })]);
  check("honesty-13: a requirement that the plan has nowhere has no field", itemGroups(lost, storedReport(lost)!, c.found.states)[0].rows[0].inForce === "No field");
  const member = (id: string) => report.members.find((m) => m.id === id)!;
  check("2 what each reader did, with time and tokens where there are any", jobWords(member("rules:names"), "parseObjective").text === "Not its job" && jobWords(member("model:local/b"), "mapFields").text === "Failed: daily planner budget reached" && /^\d+ ms · 120 tokens$/.test(jobWords(member("model:local/a"), "mapFields").cost ?? "") && jobWords(member("rules"), "mapFields").cost === undefined, JSON.stringify(report.members));
  check("2 why one was not asked, in words", jobWords({ id: "x", kind: "model", jobs: { mapFields: { status: "dropped", reason: "budget: members" } } }, "mapFields").text === "Not asked: more models than a plan asks" && jobWords({ id: "x", kind: "model", jobs: { mapFields: { status: "not_asked", reason: "job left to the rules" } } }, "mapFields").text === "Not asked: job left to the rules");
  check("2 the counts add up to the items", countsLine(report).startsWith(`4 readers answered · ${report.items.length} items: `) && countsLine(report).match(/ \d+(?=,|$)/g)!.reduce((n, x) => n + Number(x), 0) === report.items.length, countsLine(report));
  check("2 the budget used, from the report", /^Used for this plan: 4 of 10 calls to planning models · [\d,]+ of 60,000 tokens of the planning models · [\d.]+ of 60 s of waiting$/.test(budgetLine(report) ?? "") && budgetLine({ ...report, budget: undefined }) === null, budgetLine(report) ?? "");
  const markup = renderToStaticMarkup(createElement(ReadersSection, { program: c.program, states: c.found.states }));
  check("2 a header for every column, every row and every kind", (markup.match(/scope="col"/g) ?? []).length === 7 && (markup.match(/scope="row"/g) ?? []).length === report.members.length + report.items.length && (markup.match(/scope="rowgroup"/g) ?? []).length === groups.length);
  check("2 what a model wrote is text and never markup", markup.includes("Qualify &lt;b&gt;well&lt;/b&gt;") && !markup.includes("<b>"));
  check("2 a model's words for a mapping are not shown", !markup.includes("SECRET OPINION") && !html(c).includes("SECRET OPINION"));
}

// ─────────────── 3 The ruling block ───────────────

async function block() {
  const c = await planned("crm", { a: { places: { r3: "Next step", r4: "Amount" } } });
  const markup = html(c);
  const text = textOf(markup);
  const buttons = [...markup.matchAll(/<button[^>]*class="([^"]*)"[^>]*>(.*?)<\/button>/g)].map(([, look, words]) => ({ look, words }));
  check("honesty-10: no two buttons have the same name", new Set([...markup.matchAll(/aria-label="((?:Use|None|Leave)[^"]+)"/g)].map((m) => m[1])).size === buttons.length, String([...markup.matchAll(/aria-label="((?:Use|None|Leave)[^"]+)"/g)].map((m) => m[1])));
  check("no option carries a mark that the others lack: where the plan has it is one line below them", !/As planned now/i.test(text) && (markup.match(/data-testid="dispute-now"/g) ?? []).length === 3 && text.includes("The plan has this requirement here now: Decision timeline on New opportunity."), text);
  check("3 every choice has a button that looks the same, and nothing is chosen", buttons.length === 8 && new Set(buttons.map((b) => b.look)).size === 1 && !/checked|aria-pressed|aria-selected|autofocus/i.test(markup), JSON.stringify(buttons.map((b) => b.words)));
  const labels = [...markup.matchAll(/data-testid="dispute-option"[^>]*><div[^>]*><p class="([^"]*)">[^<]*<\/p><p([^>]*)>/g)];
  check("3 no option is written otherwise than the others, however many are behind it", labels.length === 6 && new Set(labels.map((m) => m[1] + m[2])).size === 1, JSON.stringify(labels.map((m) => m.slice(1))));
  check("3 nothing recommends", !/recommend|suggest|best|likely|most readers|majority|preferred|\d+ (?:of \d+ )?readers? /i.test(text), text);
  check("3 the options come by name, whoever is behind them", text.indexOf("Decision timeline on New opportunity") < text.indexOf("Next step on New opportunity"));
  check("3 the option on another form is listed without a button", /Status on Leads Named by the rules by field names On another form: this plan cannot fill it No field on this list/.test(text), text);
  check("3 each button says by itself what it does", (markup.match(/aria-label="Use this field: [^"]+, for requirement \d"/g) ?? []).length === 5, String(markup.match(/aria-label="[^"]+"/g)));
  check("3 while it may not be pressed, no button can be, and the block says why", (html(c, { busy: "A run is under way." }).match(/<button[^>]*disabled=""/g) ?? []).length === 8 && html(c, { busy: "A run is under way." }).includes("A run is under way."));
  check("3 who reads again is said before a ruling", text.includes("nobody is asked a second time") && textOf(html(c, { asksAgain: ["local · a"] })).includes("once more to local · a") && textOf(html(c, { asksAgain: [] })).includes("No model is asked"));
  check("3 a change that is announced: the open questions, and planning", /role="status"[^>]*>3 questions need your ruling\.</.test(markup) && /role="status"[^>]*>Planning again…</.test(html(c, { planning: true })), markup.slice(0, 600));

  const mine = await ruled(c, "mapping:r2", null);
  const done = textOf(html(mine));
  check("3 'none of these' is a ruling like another, with its time", /Requirement 2 : Budget status confirmed \(Approved or Allocated\) You ruled on .*2026.*: none of these, a person does this/.test(done) && html(mine).includes("Change my ruling: requirement 2"), done);
  const unmet = await ruled(c, "mapping:r3", "Next step");
  const said = textOf(html(unmet));
  check("3 a ruling the plan could not follow: still open, with the reason", /Still open\. You ruled for “Next step on New opportunity” on .*, but the plan could not follow: the field already holds another requirement\./.test(said) && said.includes("3 questions need your ruling") && said.includes("Take my ruling back"), said);
  check("3 and the line in the Simple view counts it as open", readingLine(unmet.program)?.text === "3 disagreements need your ruling", readingLine(unmet.program)?.text);
  const nowhere = { ...mine, program: { ...mine.program, rulings: [] } };
  check("3 a plan that follows a ruling nobody can show is open, and says how to see the question", /A ruling that is not on record The plan follows a ruling about requirement 2 .* that nobody here has on record\. Plan again to see the question\. Plan again/.test(textOf(html(nowhere))) && readingLine(nowhere.program)?.open === 3, textOf(html(nowhere)));
  const edited = { ...c, program: { ...c.program, rulings: [{ itemId: "mapping:r3", answer: "gone", among: ["gone"], by: "you", at: 5, about: "another requirement", label: "Gone on Nowhere" }] } };
  check("3 a ruling that the plan does not follow is shown as that, with what was ruled and why", /A ruling that this plan does not follow You ruled for “Gone on Nowhere” on .*, about “another requirement”\. No requirement of the plan has these words now, so the ruling has no effect\./.test(textOf(html(edited))) && textOf(html(edited)).includes("3 questions need your ruling; 1 other point is open"), textOf(html(edited)));
  const single = { ...c.program, planner: "heuristic" as const, ensemble: undefined };
  check("3 also when one planner made the plan since", hasRulings({ ...single, rulings: edited.program.rulings }) && !hasRulings(single) && readingLine({ ...single, rulings: edited.program.rulings })?.text === "1 ruling is not followed by this plan");

  // When nobody can rule, no button can be pressed and the block says why.
  const blocked = html(c, { blocked: "This page no longer holds it." });
  check("rules-4, rules-5: a ruling that cannot take effect cannot be given", (blocked.match(/<button[^>]*disabled=""/g) ?? []).length === 8 && blocked.includes("This page no longer holds it.") && !blocked.includes("rulings-asks"));
  check("honesty-8: a ruling the plan could not follow is in the line that is announced", /role="status"[^>]*>3 questions need your ruling; the plan could not follow your ruling on requirement 3\.</.test(html(unmet)), html(unmet).slice(0, 900));
  const imported = { ...mine, program: { ...mine.program, rulings: mine.program.rulings!.map((r) => ({ ...r, imported: true as const })) } };
  check("a ruling of an imported file is shown as that, and can be renewed", /A ruling from an imported file Whoever made the file ruled “None of these” on .* It is not your ruling until you renew it\./.test(textOf(html(imported))) && html(imported).includes("Make it my ruling") && /1 ruling from an imported file waits for you/.test(readingLine(imported.program)?.text ?? ""), textOf(html(imported)));
  const unread = { ...c, program: { ...c.program, ensemble: { ...c.program.ensemble!, disputes: {} as never } } };
  check("safety-3: no line says that nothing needs a ruling when the report cannot be read", readingLine(unread.program)?.text === "What the readers of this plan said cannot be read" && /nobody can say what is open\. Plan again\./.test(textOf(html(unread))) && textOf(html(unread)).includes("no step runs by itself"), textOf(html(unread)));

  const form = await planned("crm", { a: { reads: { objectHints: ["contact"] } } }, "Find the people we work with before we call them.\n1. Search");
  const which = html(form);
  check("3 the question about the form: one button a form, no 'none of these'", textOf(which).includes("Which form is this objective about?") && (which.match(/<button/g) ?? []).length === 2 && (which.match(/>Use this form</g) ?? []).length === 2 && !which.includes("None of these"), textOf(which));

  const noPlan = await planned("crm", { a: { places: { r1: "Next step" } } }, "Zzz the vvv.\n1. Xylo qwrt");
  const without = await ruled(noPlan, "destination", "No plan");
  check("rules-7: left without a plan, the block says so", textOf(html(without)).includes("The program stays without a plan.") && !textOf(html(without)).includes("The plan ends on this form."), textOf(html(without)));

  // A list that only readers wrote (points 22 to 24).
  const line = (text: string, over: object = {}) => ({ id: "z", text, kind: "field" as const, keywords: [], judgment: false, ...over });
  const SENTENCE = "Handle goods well.";
  const two = { a: { reads: { requirements: [line("Next step", { judgment: true, expectation: { fieldHint: "Next step", acceptedValues: ["Call", "Visit"], rejectedValues: ["None"], withinDays: 14 } }), line("Amount", { expectation: { fieldHint: "Sum", atLeastDays: 2, atMostDays: 9 } })] } }, b: { reads: { requirements: [line("Competitors")] } }, d: { reads: { requirements: [line("Competitors")] } } };
  const bare = await planned("crm", two, SENTENCE);
  const reading: ReadingProps = { blocked: null, planning: false, asksOnAccepting: ["local · a"], asksToRead: ["local · a", "local · b"], onAccept: () => true, onReadAgain: () => {}, onEdit: () => {} };
  const endsOf = (c: Case, states = c.found.states) => Promise.all(storedProposals(c.program).map((p) => readingEnd(p.requirements, { objectiveText: SENTENCE, appName: "App", states, startUrl: "/" })));
  const question = async (c: Case, over: Partial<ReadingProps> = {}, ends?: Awaited<ReturnType<typeof endsOf>>) => renderToStaticMarkup(createElement(ReadingQuestion, { program: c.program, ends: ends ?? (await endsOf(c)), ...reading, ...over }));
  const asked = await question(bare);
  const askedText = textOf(asked);
  check("23: the page asks whether the list is what the person means, as the first named reader wrote it, with what it accepts and calls a judgment", askedText.includes("Is this what you mean?") && askedText.includes("“Handle goods well.”") && askedText.includes("As local · a reads your objective, a record needs: Next step accepted: Call, Visit; not accepted: None; within 14 days local · a calls this a person’s judgment Amount field: Sum; at least 2 days; at most 9 days"), askedText);
  check("23: where a plan from it would end, and who is asked once it is accepted", /A plan from this list ends here: Create opportunity on New opportunity\./.test(askedText) && askedText.includes("to local · a."), askedText);
  check("23: how many other readers wrote another list, each to be opened", /2 other readers wrote another list: The list of local · b As local · b reads your objective/.test(askedText) && (asked.match(/<details/g) ?? []).length === 2 && (asked.match(/>Accept this list</g) ?? []).length === 3, askedText);
  check("22: the line says that nothing is planned yet, and the block for rulings is not there", /^Nothing is planned yet/.test(readingLine(bare.program)?.text ?? "") && readingLine(bare.program)?.counts === undefined && !hasRulings(bare.program), JSON.stringify(readingLine(bare.program)));
  const closing = bare.found.states.map((state) => ({ ...state, page: { ...state.page, actions: state.page.actions.map((x) => (x.name === "Create opportunity" ? { ...x, name: "Close account", commitReason: undefined } : x)) } }));
  const harm = await question(bare, {}, await endsOf(bare, closing));
  check("23, safety-r2-1: a list whose plan ends on “Close account” is shown with the reason and has no button", !harm.includes(">Accept this list<") && /would end here: Close account on New opportunity\. Synforma does not know that button/.test(textOf(harm)), textOf(harm));
  check("23: nor has one while nobody has worked out where it ends, and while a run is under way none can be pressed", !(await question(bare, {}, [])).includes(">Accept this list<") && ((await question(bare, { blocked: "A run is under way." })).match(/<button[^>]*disabled=""[^>]*aria-label="Accept/g) ?? []).length === 3);
  const nothing = await question(await planned("crm", { a: { reads: { requirements: [line("Zzz qqq")] } } }, SENTENCE));
  check("23: a list the rules can make no plan from says so, and that the form is asked about then", /The rules can make no plan from this list\..*asked whether it is the one you mean/.test(textOf(nothing)) && nothing.includes(">Accept this list<"), textOf(nothing));
  check("nothing recommends here either", !/recommend|suggest|best|likely|most readers|majority|preferred/i.test(askedText + textOf(harm)));

  const accepted = acceptedFrom(storedProposals(bare.program)[0], SENTENCE, "you", Date.UTC(2026, 0, 1, 12));
  const own = await planned("crm", { a: { places: { r1: "Next step" } } }, SENTENCE, { accepted, earlier: earlierReading(bare.program) });
  const ownSection = textOf(renderToStaticMarkup(createElement(ReadersSection, { program: own.program, states: own.found.states })));
  check("35, honesty-5: accepted, the reader is named as the one who read the list, and the models as not asked to read it again", ownSection.includes("The objective has no list. local · a read one into it, you accepted it on") && /local · a Not asked: the list of an unchanged objective is kept/.test(ownSection) && !textOf(renderToStaticMarkup(createElement(ReadersSection, { program: c.program, states: c.found.states }))).includes("has no list"), ownSection.slice(0, 1500));
  check("honesty-r2-13: and a list that a reader wrote is never agreement by itself", !/agree/.test(readingLine((await planned("crm", {}, SENTENCE, { accepted })).program)?.text ?? ""), readingLine((await planned("crm", {}, SENTENCE, { accepted })).program)?.text);

  // What ends with other words, and with reading the same ones anew, is named before it does.
  const before: Program = { ...own.program, flagged: [{ text: "Amount", by: ["local · b"], at: 5 }], rulings: [{ itemId: "mapping:r1", answer: null, among: [], by: "you", at: 5, about: "Next step" }] };
  const losses = (program: Program, text: string) => textOf(renderToStaticMarkup(createElement(LostRulings, { program, text })));
  check("27: the objective's page names each loss: the list, a ruling, a flag", /The list you accepted on .*, as local · a read the objective: 2 requirements “Next step”: that you do this yourself “Amount”: that local · b called it a judgment/.test(losses(before, "Handle the goods well.")) && losses(before, SENTENCE).trim() === "", losses(before, "Handle the goods well."));
  check("27: and not what keeps its words", !/Next step/.test(losses(before, "Handle the goods.\n1. Next step")) && /Amount/.test(losses(before, "Handle the goods.\n1. Next step")));

  const reasons = ["needs a person: it would change what the commit step fills", "needs a person: it would be filled with less care", "needs a person: the field asks for a judgment"].map((note) => whyAPerson({ note }));
  check("3 why a person is needed is said for each of the three reasons, and only there", reasons[0] === "This would change what the final step fills. Synforma does not change that step by itself." && new Set(reasons).size === 3 && !reasons.includes(null) && whyAPerson({ note: "ruled, but the plan could not place it there" }) === null && whyAPerson({}) === null, JSON.stringify(reasons));
  const ways = (["onto", "off", "within"] as const).map((commitStep) => whyAPerson({ note: "needs a person: it would change what the commit step fills", commitStep }) ?? "");
  check("honesty-6: and which way the requirement would go", /into the final step/.test(ways[0]) && /out of the final step/.test(ways[1]) && /from one field of the final step to another/.test(ways[2]), ways.join());
  check("3 what a ruling changed besides", consequences("left to the person") === null && consequences("ruled by you") === null && consequences("Amount is required and now takes a default; the commit step fills it, the flag is in the report") === "Amount is required and now takes a default" && whyUnmet(undefined) === "the plan could not follow it");
}

// ─────────────── What the page says is so for the program as it is stored ───────────────

async function asStored() {
  const c = await planned("crm");
  const done = await ruled(c, "mapping:r2", "Funding stage");
  const own = done.program.rulings![0];
  const line = (p: Program) => { const r = readingLine(p)!; return `${r.text} # ${r.counts ?? ""}`; };
  const states: [string, Program, boolean][] = [
    ["settled", done.program, true],
    ["an imported ruling", { ...done.program, rulings: [{ ...own, imported: true }] }, false],
    ["a ruling not on record", { ...done.program, rulings: [] }, false],
    ["a damaged ruling", { ...done.program, rulings: [{ ...own, at: "x" } as never] }, false],
    ["a ruling that is not followed", { ...done.program, rulings: [own, { ...own, itemId: "mapping:r9", about: "Gone" }] }, true],
  ];
  for (const [what, program, isRuled] of states) {
    const text = line(program);
    check(`honesty-r2-3: ${what}: nothing needs a ruling only where nothing is open, and a person ruled only where a ruling is followed`, /Nothing needs your ruling/.test(text) === (what === "settled") && /a person ruled on 1/.test(text) === isRuled && /not on record as yours on 1/.test(text) === !isRuled, text);
  }
  const lost = { ...c.program, ensemble: { ...c.program.ensemble!, disputes: [{ itemId: "mapping:r2" }] as never } };
  check("honesty-r2-3: nor beside a question that cannot be read", !/Nothing needs your ruling/.test(line(lost)), line(lost));

  // One number of items (honesty-r2-12).
  for (const target of DISCOVERED_TARGETS) {
    const p = await planned(target, { a: { reads: { title: "Another title" } } });
    const [said, total] = [/Of (\d+) items/.exec(line(p.program))?.[1], reportOf(p).items.length];
    check(`honesty-r2-12: ${target}: the line and the Readers section count the same items`, said === String(total) && countsLine(reportOf(p)).includes(`· ${total} items`), `${said} ${total}`);
  }

  const section = (p: Program) => textOf(renderToStaticMarkup(createElement(ReadersSection, { program: p, states: c.found.states })));

  // Who was asked (honesty-r2-7).
  const report = reportOf(c);
  let questions = 0;
  const answer = async () => ((questions += 1), null);
  const decider = { name: "Jev", lastError: null, chooseField: answer, chooseControl: answer, assessCommits: answer, chooseMapping: answer, assessJudgment: answer } as unknown as Decider;
  const found = loadDiscovered("crm");
  const decided = await planProgram({ planner: new EnsemblePlanner({ models: [], call: async () => ({ ok: false, error: "x" }), decider }), decider, objectiveText: "Sell well.\n1. Next step\n2. Zorblax quux recorded", appName: found.appName, states: found.states, graph: createGraph("g"), startUrl: found.startUrl });
  const spent = budgetLine(storedReport({ ensemble: decided.report })!) ?? "";
  check("36, honesty-r2-7: the budget counts every call that was made for the plan, the decision model's by themselves", questions === 2 && /^Used for this plan: 0 of 10 calls to planning models and 2 calls to the decision model, which the limit does not count/.test(spent) && !/decision/.test(budgetLine(report) ?? ""), `${questions} ${spent}`);
  const settings = (decider: string | null) => textOf(renderToStaticMarkup(createElement(Readers, { status: { configured: false, provider: "heuristic" }, decider })));
  check("honesty-r2-7: so do the Settings", /questions to the decision model are not counted in this/.test(settings("Jev")) && !/not counted/.test(settings(null)));

  // Another workflow than the one the readers reported on (honesty-r2-8).
  const shown: Program = { ...done.program, workflow: { ...done.program.workflow!, id: "wf_demonstrated", origin: "demonstration" } };
  const markup = renderToStaticMarkup(createElement(ReadersSection, { program: shown, states: c.found.states }));
  check("honesty-r2-8: the table of a plan that was replaced says so and claims nothing to be in force", /This is about an earlier plan/.test(textOf(markup)) && !/In force/.test(textOf(markup)) && /In force/.test(section(done.program)) && !/earlier plan/.test(section(done.program)), textOf(markup).slice(0, 400));
  check("honesty-r2-8: and the label is that of a demonstration", plannerLabelFor("ensemble", null, shown) === "Demonstrated by a person" && plannerLabelFor("claude", { configured: true, provider: "claude" }, { ...shown, planner: "claude", ensemble: undefined }) === "Claude planner");
  check("honesty-r2-10: what a person rules on is said of where a requirement goes and of the form, and not of every row", /About where a requirement goes and which form is meant,.*where they differ you rule\. Of a title.*the first model’s are shown.*the most careful answer holds/.test(section(c.program).replace(/&#x2019;|&rsquo;/g, "’")), section(c.program).slice(0, 700));

  // Every button that has a plan made says who is asked, and cannot be pressed when nobody can be (rules-r2-6, honesty-r2-2).
  const file = (p: Program): Case => ({ ...done, program: { ...p, rulings: p.rulings!.map((r) => ({ ...r, imported: true as const })) } });
  const imported = file(done.program);
  const asks = html(imported, { asksAgain: ["local · a"] });
  check("rules-r2-6, honesty-r2-2: beside an imported ruling the block says who reads again when it is removed", /once more to local · a/.test(textOf(asks)), textOf(asks));
  const off = html(imported, { blocked: "Nobody can be asked." });
  const disabled = (m: string, label: string) => new RegExp(`<button[^>]*disabled=""[^>]*aria-label="${label}|<button[^>]*aria-label="${label}[^>]*disabled=""`).test(m);
  check("rules-r2-6: and with a reader gone it cannot be removed, while renewing what the plan follows asks nobody", off.includes("Nobody can be asked.") && disabled(off, "Remove this ruling") && !disabled(off, "Make it my ruling"), off.slice(-900));
  const idle = { ...done, program: { ...done.program, ensemble: undefined, planner: "heuristic" as const, rulings: [{ ...own, about: "Gone" }] } };
  check("rules-r2-6: where no button has a plan made, nothing is said of it", !html(idle, { asksAgain: ["local · a"] }).includes("rulings-asks") && !html(idle, { blocked: "No." }).includes("rulings-blocked"));
  const replaced = (asksForNewPlan: string[] | null) => textOf(html({ ...done, program: shown }, { asksForNewPlan }));
  check("honesty-r2-2: “Plan again” says whom it asks", /sends the objective with its list, and the field names, to local · a\./.test(replaced(["local · a"])) && /makes a new plan\. No model is asked/.test(replaced([])) && /does not know yet which/.test(replaced(null)), replaced(["local · a"]));
  check("rules-r2-2: a ruling whose requirement is gone: no step runs by itself, and the block says so", /no step runs by itself/.test(textOf(html(idle))), textOf(html(idle)));

  // A model's words are shown as a model's (honesty-r2-4).
  const panel = (p: Program) => textOf(renderToStaticMarkup(createElement(TooltipProvider, null, createElement(UnderstandPanel, { program: p, reading: { blocked: null, planning: false, asksOnAccepting: [], asksToRead: [], onAccept: () => true, onReadAgain: () => {} }, plannerLabel: "x", plannerName: "x", states: c.found.states, rulings: { busy: null, planning: false, asksAgain: "nobody", asksForNewPlan: [], onRule: () => true, onWithdraw: () => true, onRenew: () => true, onSetAside: () => true, onPlanAgain: () => {} }, onReviewEvidence: () => {}, onApprove: () => {}, onEdit: () => {}, onDiscover: () => {} }))));
  const wrote = await planned("crm", { a: { reads: { title: "Call lists", population: "Callers", policyConstraints: ["Find the people before we call them"] } } }, "Find the people we work with before we call them.\n1. Search");
  const page = panel(wrote.program);
  check("honesty-r2-4: the page names who worded title, population and constraint", /The title above is worded by local · a\./.test(page) && /Callers \(as local · a words it\)/.test(page) && /Find the people before we call them \(as local · a words it\)/.test(page), page.slice(0, 1500));
  check("honesty-r2-4: and nobody where the words are the rules' own", !/words it|is worded by/.test(panel(c.program)));
  const kept = { ...c.program, parsed: { ...c.program.parsed!, requirements: c.program.parsed!.requirements.map((r) => (r.id === "r5" ? { ...r, judgment: true, flaggedBefore: { by: ["local · a"], at: 7 } } : r)) }, planner: "heuristic" as const, ensemble: undefined };
  check("honesty-r2-6: a requirement that is a judgment because of an earlier plan says whose word that is", /called a judgment by local · a on .*1970.*, kept/.test(panel(kept)) && flaggedBefore({ by: [], at: 0 }) === "called a judgment by a reader, kept");
  const mine = await planned("crm", { a: { reads: { requirements: [{ id: "z", text: "Next step", kind: "field", keywords: [], judgment: false }] } } }, "Sell well.");
  const list = acceptedFrom(storedProposals(mine.program)[0], "Sell well.", "you", Date.UTC(2026, 0, 1, 12));
  const ownPage = panel((await planned("crm", {}, "Sell well.", { accepted: list })).program);
  check("24: an accepted list is shown as the person's, as a reader read the objective, and never as the objective's", /Your list, as local · a read your objective; accepted by you on .*2026/.test(ownPage) && !/organization-approved from the objective/.test(ownPage) && /accepted by a person as a reader’s list/.test(ownPage) && !/accepted by a person/.test(panel(c.program)), ownPage.slice(0, 2500));
  check("23: and a proposed one stands above the requirements, of which there are none", /Is this what you mean\?.*No observable requirements/.test(panel(mine.program)), panel(mine.program).slice(0, 1500));
}

// ─────────────── 4 The waiting line, the activity table and Settings ───────────────

function around() {
  const wait = (kind: "ensemble" | "claude", readers?: number) => textOf(renderToStaticMarkup(createElement(PlannerWaitLine, { wait: { kind, task: "mapFields", since: Date.now(), deadlineMs: 28_000 }, readers })));
  check("4 waiting for several readers: how many, and that the plan goes on without the late", /Waiting for 2 readers to match the requirements to fields/.test(wait("ensemble", 2)) && /goes on with those that have answered, after 28 s at the latest/.test(wait("ensemble", 2)) && /Waiting for 1 reader to/.test(wait("ensemble", 1)) && /Waiting for the readers to/.test(wait("ensemble")), wait("ensemble", 2));
  check("4 waiting for one model reads as before", /Waiting for Claude to match the requirements to fields · 0 s \. Without an answer the built-in rules take over, after 28 s at the latest\./.test(wait("claude")), wait("claude"));

  const activity = textOf(renderToStaticMarkup(createElement(ModelActivityPanel, { rows: [], decision: { status: "answered", latencyMs: 41.6 }, hasReaders: true })));
  check("the activity table has a row for the decision model, and says why the rules have none", /The decision model, as a reader of the last plan not recorded answered not recorded 42 ms for all its questions/.test(activity) && activity.includes("The three readings by the rules make no calls and have no row."), activity);
  const readers = (decider: string | null | undefined, ensemble?: PlannerStatus["ensemble"]) => textOf(renderToStaticMarkup(createElement(Readers, { status: { configured: false, provider: "heuristic", ensemble }, decider })));
  check("honesty-3: Settings say that nothing is sent only where nothing is", /nothing is sent to a model for planning/.test(readers(null)) && !/nothing is sent/.test(readers(undefined)) && !/nothing is sent/.test(readers("Jev · x")) && /Jev · x , the decision model, is one of the readers\. It gets the objective/.test(readers("Jev · x")), readers("Jev · x"));
  check("and name who gets the objective, and whose list goes to whom", /local · a/.test(readers(null, [{ configured: true, provider: "local", model: "a" }])) && /gets the objective and the names/.test(readers(null, [{ configured: true, provider: "local", model: "a" }])) && /the one you accept goes to every reader/.test(readers(null)));

  const model = (provider: string, name: string) => ({ configured: true, provider, model: name });
  const [a, b, routed] = [model("local", "a"), model("local", "b"), model("claude", "c")];
  const rules = { configured: false, provider: "heuristic" };
  const jobs = { parseObjective: routed, mapFields: routed, diagnose: routed, composeAssistance: rules };
  const view = (status: PlannerStatus, preference: SynformaSettings["plannerPreference"]) => {
    const m = buildModelMatrix(status, preference);
    return [m.columns.map((c) => `${c.rules ? "rules" : c.model}${c.participant ? "*" : ""}`).join(), ...m.rows.map((r) => r.roles.map((x) => x[0]).join(""))];
  };
  const server: PlannerStatus = { ...routed, jobs, models: [routed, a], ensemble: [a, b] };
  check("4 the participants are marked, also one that is neither registered nor routed, and read side by side with the rules", same(view(server, "auto"), ["rules,c,a*,b*", "rnrr", "rnrr", "fann", "annn"]), JSON.stringify(view(server, "auto")));
  check("4 with one model or the rules alone they are only marked", same(view(server, "llm"), ["rules,c,a*,b*", "fann", "fann", "fann", "annn"]) && same(view(server, "heuristic"), ["rules,c,a*,b*", "annn", "annn", "annn", "annn"]), JSON.stringify([view(server, "llm"), view(server, "heuristic")]));
  check("4 several readers and no participant: the rules alone, whatever model the server has", same(view({ ...routed, jobs, models: [routed] }, "ensemble"), ["rules,c", "an", "an", "fa", "an"]), JSON.stringify(view({ ...routed, jobs, models: [routed] }, "ensemble")));
  check("4 a job left to the rules has no reader but them", same(view({ ...server, jobs: { ...jobs, mapFields: rules } }, "auto").slice(1, 3), ["rnrr", "annn"]));
  const many = { ...server, ensemble: [1, 2, 3, 4, 5, 6].map((n) => model("local", `m${n}`)) };
  check("4 the sixth is named and not asked", participantsOf(many).length === 6 && askedFor(many, "mapFields").length === 5 && view(many, "ensemble")[1].endsWith("rrrrrn") && askedFor(many, "diagnose").length === 0, JSON.stringify(view(many, "ensemble")));
  check("4 no status: nobody", participantsOf(null).length === 0 && askedFor(undefined, "mapFields").length === 0);
}

(async () => {
  await measured();
  await table();
  await block();
  await asStored();
  around();
  console.log(failed ? `\n${failed} check(s) failed` : "\nALL PASS");
  process.exit(failed ? 1 : 0);
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
