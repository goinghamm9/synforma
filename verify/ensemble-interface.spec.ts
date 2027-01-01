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
import { ReadersSection } from "../components/demo/readers/readers-section";
import { hasRulings, Rulings, type RulingsProps } from "../components/demo/readers/rulings";
import { budgetLine, consequences, countsLine, itemGroups, jobWords, readingLine, whyAPerson, whyUnmet } from "../components/demo/readers/words";
import { PlannerWaitLine } from "../components/planner/planner-wait-line";
import { disputesOf, rulingOn, storedReport, storedRulings, withRuling } from "../lib/synforma/engine/disputes";
import { planAgain, planProgram, type PlannedProgram } from "../lib/synforma/engine/plan-program";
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
  JSON.parse(JSON.stringify({ id: "p", title: "t", objectiveText: plan.objectiveText, application: { name: "App", baseUrl: "/" }, parsed: plan.parsed, workflow: plan.workflow, graphId: "g", status: "understood", planner: "ensemble", ensemble: plan.report, rulings, createdAt: 1, updatedAt: 2 })) as Program;

/** Plans a practice application from its recorded discovery. A model places requirements by the name of a field. */
async function planned(target: DiscoveredTargetId, models: Record<string, Model> = {}, objective?: string): Promise<Case> {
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
  const plan = await planProgram({ planner, objectiveText: objective ?? found.objective, appName: found.appName, states: found.states, graph: createGraph("g"), startUrl: found.startUrl });
  return { plan, program: programOf(plan), found };
}
async function ruled(c: Case, itemId: string, pick: string | null): Promise<Case> {
  const answer = pick === null ? null : disputesOf(c.program).find((d) => d.itemId === itemId)!.options.find((o) => o.label.startsWith(pick))!.answer;
  const rulings = withRuling(storedRulings(c.program), rulingOn(c.program, itemId, answer, "you", Date.UTC(2026, 0, 1, 12))!);
  const plan = (await planAgain(c.plan, c.found.states, createGraph("g"), rulings))!;
  return { ...c, plan, program: programOf(plan, rulings) };
}
const reportOf = (c: Case) => storedReport(c.program)!;
/** Just enough of a report to put one item in the table. */
const withItems = (c: Case, items: EnsembleItem[], over: Partial<EnsembleReport> = {}): Program => ({ ...c.program, ensemble: { ...c.program.ensemble!, items, disputes: [], ...over } });
const html = (c: Case, over: Partial<RulingsProps> = {}) => renderToStaticMarkup(createElement(Rulings, { program: c.program, busy: null, planning: false, asksAgain: "nobody", states: c.found.states, onRule: () => true, onWithdraw: () => true, onRenew: () => true, onSetAside: () => true, onPlanAgain: () => {}, ...over }));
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
  check("1 they agree: the line says so", (await line("data")) === "3 readers planned this and agree", await line("data"));
  check("1 a reading that the plan has no use for is no agreement", (await line("billing")) === "3 readers planned this; nothing needs your ruling", await line("billing"));
  check("1 one question is open", (await line("crm")) === "1 disagreement needs your ruling", await line("crm"));
  check("1 a reader that failed is not one that agrees", (await line("data", { a: { error: "planner timed out" } })) === "3 readers planned this and agree. 1 reader gave no usable answer in at least one job", await line("data", { a: { error: "planner timed out" } }));
  const settled = await ruled(await planned("crm"), "mapping:r2", "Funding stage");
  check("1 after the ruling the line says that one was needed", readingLine(settled.program)?.text === "3 readers planned this; 1 disagreement settled by a ruling" && readingLine(settled.program)?.open === 0, readingLine(settled.program)?.text);
  check("1 a plan of one planner has no line", readingLine({ ...settled.program, ensemble: undefined }) === null && readingLine({ ...settled.program, workflow: undefined }) === null);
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
    ["Requirement 5: A next step scheduled within 14 days", "One reader", "As the rules plan it", "/nowhere::textbox:x", "given up: it would change where the plan ends"],
    [`Step 1: ${step.title}`, "The most careful one", "Guide", "Act|Guide", ""],
    ["Lines that are not in the list", "Not used", "Nothing", "a line of its own", ""],
    ["No contracts", "Not used", "Nothing", "", "not stated in the objective"],
    ["Title", "The first one given", "Theirs", "Ours|Theirs", ""],
  ]), JSON.stringify(rows));
  const member = (id: string) => report.members.find((m) => m.id === id)!;
  check("2 what each reader did, with time and tokens where there are any", jobWords(member("rules:names"), "parseObjective").text === "Not its job" && jobWords(member("model:local/b"), "mapFields").text === "Failed: daily planner budget reached" && /^\d+ ms · 120 tokens$/.test(jobWords(member("model:local/a"), "mapFields").cost ?? "") && jobWords(member("rules"), "mapFields").cost === undefined, JSON.stringify(report.members));
  check("2 why one was not asked, in words", jobWords({ id: "x", kind: "model", jobs: { mapFields: { status: "dropped", reason: "budget: members" } } }, "mapFields").text === "Not asked: more models than a plan asks" && jobWords({ id: "x", kind: "model", jobs: { mapFields: { status: "not_asked", reason: "job left to the rules" } } }, "mapFields").text === "Not asked: job left to the rules");
  check("2 the counts add up to the items", countsLine(report).startsWith(`4 readers answered · ${report.items.length} items: `) && countsLine(report).match(/ \d+(?=,|$)/g)!.reduce((n, x) => n + Number(x), 0) === report.items.length, countsLine(report));
  check("2 the budget used, from the report", /^Used for this plan: 4 of 10 model calls · [\d,]+ of 60,000 tokens · [\d.]+ of 60 s of waiting$/.test(budgetLine(report) ?? "") && budgetLine({ ...report, budget: undefined }) === null, budgetLine(report) ?? "");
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
  check("3 every choice has a button that looks the same, and nothing is chosen", buttons.length === 8 && new Set(buttons.map((b) => b.look)).size === 1 && !/checked|aria-pressed|aria-selected|autofocus/i.test(markup), JSON.stringify(buttons.map((b) => b.words)));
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
  check("3 a plan that follows a ruling nobody can show is open, and says how to see the question", /Still open\. The plan follows a ruling that is not on record\. Edit the objective and plan again/.test(textOf(html(nowhere))) && readingLine(nowhere.program)?.open === 3, textOf(html(nowhere)));
  const edited = { ...c, program: { ...c.program, rulings: [{ itemId: "mapping:r3", answer: "gone", among: ["gone"], by: "you", at: 5, about: "another requirement", label: "Gone on Nowhere" }] } };
  check("3 a ruling that no longer fits is shown as that, with what was ruled", /A ruling that no longer fits You ruled for “Gone on Nowhere” on .*, about “another requirement”\./.test(textOf(html(edited))) && textOf(html(edited)).includes("3 questions need your ruling"));
  check("3 also when one planner made the plan since", hasRulings({ ...edited.program, ensemble: undefined }) && !hasRulings({ ...c.program, ensemble: undefined }));

  const form = await planned("crm", { a: { reads: { objectHints: ["contact"] } } }, "Find the people we work with before we call them.\n1. Search");
  const which = html(form);
  check("3 the question about the form: one button a form, no 'none of these'", textOf(which).includes("Which form is this objective about?") && (which.match(/<button/g) ?? []).length === 2 && (which.match(/>Use this form</g) ?? []).length === 2 && !which.includes("None of these"), textOf(which));

  const reasons = ["needs a person: it would change what the commit step fills", "needs a person: it would be filled with less care", "needs a person: the field asks for a judgment"].map((note) => whyAPerson({ note }));
  check("3 why a person is needed is said for each of the three reasons, and only there", reasons[0] === "Readers place this in a field the final step fills. Synforma does not change that step by itself." && new Set(reasons).size === 3 && !reasons.includes(null) && whyAPerson({ note: "ruled, but the plan could not place it there" }) === null && whyAPerson({}) === null, JSON.stringify(reasons));
  check("3 what a ruling changed besides", consequences("left to the person") === null && consequences("ruled by you") === null && consequences("Amount is required and now takes a default; the commit step fills it, the flag is in the report") === "Amount is required and now takes a default" && whyUnmet(undefined) === "the plan could not follow it");
}

// ─────────────── 4 The waiting line, and Settings ───────────────

function around() {
  const wait = (kind: "ensemble" | "claude", readers?: number) => textOf(renderToStaticMarkup(createElement(PlannerWaitLine, { wait: { kind, task: "mapFields", since: Date.now(), deadlineMs: 28_000 }, readers })));
  check("4 waiting for several readers: how many, and that the plan goes on without the late", /Waiting for 2 readers to match the requirements to fields/.test(wait("ensemble", 2)) && /goes on with those that have answered, after 28 s at the latest/.test(wait("ensemble", 2)) && /Waiting for 1 reader to/.test(wait("ensemble", 1)) && /Waiting for the readers to/.test(wait("ensemble")), wait("ensemble", 2));
  check("4 waiting for one model reads as before", /Waiting for Claude to match the requirements to fields · 0 s \. Without an answer the built-in rules take over, after 28 s at the latest\./.test(wait("claude")), wait("claude"));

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
  around();
  console.log(failed ? `\n${failed} check(s) failed` : "\nALL PASS");
  process.exit(failed ? 1 : 0);
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
