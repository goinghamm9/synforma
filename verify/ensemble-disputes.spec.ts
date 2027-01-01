/**
 * What becomes of a plan of several readers (no browser, no key, no network). Run from synforma/:
 *   npx tsx verify/ensemble-disputes.spec.ts
 * Verifies: a program is planned with an ensemble and planned again after a ruling without asking anyone; the decision
 * model is one of the readers and asked once; the judgment flags of the report are in the program's requirements; a stored
 * report and stored rulings of a wrong shape are open questions; each open question is a contested claim, and a person's
 * ruling a validated one; what readers disagree about stops a whole run, a single step, Get It Done and a simulation at its
 * step, and a question about the form stops them at the first; whatever is open, no run commits, through the one door that
 * every run takes; what a person decided outlives every later plan; when a ruling can take effect; the counts of the Readers
 * table; how a plan is labelled.
 */
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { asksAgain, asksForNewPlan, asksForWording, asksOnAccepting, planningFor, toBeRead, whyNoRuling, type ReadersNow } from "../components/demo/session/can-rule";
import { readingLine } from "../components/demo/readers/words";
import { plannerLabelFor, versionWorkflow, type Replanned } from "../components/demo/session/helpers";
import { forgetPlan, keepPlan, lastPlanOf } from "../components/demo/session/last-plan";
import { mergeClaimValidation } from "../components/trust/use-trust-layer";
import type { Decider } from "../lib/synforma/decisions/types";
import { afterEdit, authorOf, claimsForRun, disputesOf, DISPUTE_REASON, readerName, openQuestions, rulingEntries, rulingOn, renewedRuling, rulingsToPlanWith, storedFlags, storedReport, storedRulings, takenOn, trustWhereReadersDisagree, withoutFlag, withoutRuling, withRuling } from "../lib/synforma/engine/disputes";
import { acceptedFrom, storedProposals, storedReading } from "../lib/synforma/engine/own-list";
import { claimsFromProgram, validateClaim } from "../lib/synforma/engine/evidence";
import type { DiscoveredState } from "../lib/synforma/engine/explorer";
import { mappingCall, mappingCalls, readerCounts, readingSummary } from "../lib/synforma/engine/model-activity";
import { decisionsIn, earlierReading, planAgain, planProgram, readingEnd, type EarlierReading, type PlannedProgram } from "../lib/synforma/engine/plan-program";
import { runProgram, type ProgramRunOptions } from "../lib/synforma/engine/run-program";
import { runWorkflow } from "../lib/synforma/engine/runner";
import { defaultContract, stepTrust } from "../lib/synforma/engine/trust";
import { PERSONAS } from "../lib/synforma/engine/synthetic";
import { EnsemblePlanner, type EnsembleReport, type MemberReply } from "../lib/synforma/ensemble";
import { valuesOf } from "../lib/synforma/ensemble/report";
import { createGraph } from "../lib/synforma/graph/work-graph";
import { createPlanner } from "../lib/synforma/planner";
import { HeuristicPlanner } from "../lib/synforma/planner/heuristic";
import type { PlannerStatus } from "../lib/synforma/planner/protocol";
import type { Planner } from "../lib/synforma/planner/types";
import type { AcceptedReading, Claim, KeptFlag, PageModel, ParsedObjective, PlannerCallRecord, Program, RunActor, SemanticElement, StoredRuling } from "../lib/synforma/types";
import { loadDiscovered } from "./fixtures/discovered";
import { element, fakeApp, pageWith } from "./fixtures/fake-app";

let failed = 0;
function check(name: string, ok: boolean, detail = "") {
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${!ok && detail ? ` — ${detail.slice(0, 900)}` : ""}`);
  if (!ok) failed += 1;
}
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

// ── An application with an order and a return, each in two screens, with fields of the same names ──
const ORDER = "/app/orders/new";
const RETURN = "/app/returns/new";
const stateOf = (id: string, route: string, heading: string, elements: SemanticElement[], parentId?: string, depth = parentId ? 1 : 0): DiscoveredState =>
  ({ id, label: heading, route, url: route, page: pageWith(elements, { url: route, title: heading, heading, headings: [heading], fingerprint: id }), path: parentId === "home" ? [{ kind: "click", target: `button:new-${id[0] === "o" ? "order" : "return"}`, targetName: id[0] === "o" ? "New order" : "New return", targetRole: "button", label: "Open the form", evidence: "navigates", evidenceRoute: "/app" }] : [], depth, parentId, revealed: {}, screenNodeId: `screen:${id}` }) as unknown as DiscoveredState;
const shared = () => [element("Goods note", "textbox"), element("Number of pieces", "textbox")];
const app = (): DiscoveredState[] => [
  stateOf("home", "/app", "Home", [element("New order", "button"), element("New return", "button")]),
  stateOf("o1", ORDER, "Goods", [...shared(), element("Lane", "textbox"), element("Next", "button")], "home"),
  stateOf("o2", ORDER, "Finish order", [element("Remarks", "textbox"), element("Create order", "button", { commit: true })], "o1", 2),
  stateOf("r1", RETURN, "Returned goods", [...shared(), element("Reason", "textbox"), element("Next", "button")], "home"),
  stateOf("r2", RETURN, "Finish return", [element("Submit return", "button", { commit: true })], "r1", 2),
];
const TEXT = "Make sure goods that come back are handled.\n1. Goods note\n2. Number of pieces";
const LANE = `${ORDER}::textbox:lane`;
const NOTE = `${ORDER}::textbox:goods-note`;
const PIECES = `${ORDER}::textbox:number-of-pieces`;
const map = (requirementId: string, fieldKey: string, stateId = "o1", confidence = 0.9) => ({ requirementId, fieldKey, stateId, confidence, rationale: "my own words" });

interface Model {
  reads?: Partial<ParsedObjective>;
  maps?: unknown[];
  /** In place of both answers. */
  says?: MemberReply;
}
interface Case {
  plan: PlannedProgram;
  asked: string[];
  states: DiscoveredState[];
  program: Program;
}
const stored = <T,>(x: T): T => JSON.parse(JSON.stringify(x)) as T;
const programOf = (plan: PlannedProgram, rulings?: StoredRuling[], over: Partial<Program> = {}): Program =>
  stored({ id: "p", title: "t", objectiveText: plan.objectiveText, application: { name: "App", baseUrl: "/app" }, parsed: plan.parsed, workflow: plan.workflow, graphId: "g", status: "active", planner: "ensemble", ensemble: plan.report, flagged: plan.flagged, proposals: plan.proposals, accepted: plan.accepted, rulings, createdAt: 1, updatedAt: 2, ...over }) as Program;

async function planned(models: Record<string, Model>, { states = app(), text = TEXT, decider, rulings, flagged, accepted, earlier }: { states?: DiscoveredState[]; text?: string; decider?: Decider; rulings?: StoredRuling[]; flagged?: KeptFlag[]; accepted?: AcceptedReading; earlier?: EarlierReading } = {}): Promise<Case> {
  const asked: string[] = [];
  const own = await new HeuristicPlanner().parseObjective({ objectiveText: text, appName: "App" });
  const planner = new EnsemblePlanner({
    models: Object.keys(models).map((model) => ({ configured: true, provider: "local", model })),
    decider,
    call: async (member, request) => {
      asked.push(`${request.task} ${member.model}`);
      const { says, reads, maps = [] } = models[member.model!];
      return says ?? { ok: true, result: request.task === "mapFields" ? { mappings: maps, stepModes: [] } : { ...own, ...reads } };
    },
  });
  const plan = await planProgram({ planner, objectiveText: text, appName: "App", states, graph: createGraph("g"), startUrl: "/app", decider, rulings, flagged, accepted, earlier });
  return { plan, asked, states, program: programOf(plan, rulings) };
}
/** The person rules, or takes the ruling back; then the program is planned again. */
async function ruled(c: Case, itemId: string, answer: string | null | undefined, at = 100): Promise<Case> {
  const ruling = answer === undefined ? null : rulingOn(c.program, itemId, answer, "you", at);
  if (answer !== undefined && !ruling) throw new Error(`no such choice: ${answer}`);
  const rulings = ruling ? withRuling(storedRulings(c.program), ruling) : storedRulings(c.program).filter((r) => r.itemId !== itemId);
  const plan = (await planAgain(c.plan, c.states, createGraph("g"), rulings))!;
  return { ...c, plan, program: programOf(plan, rulings) };
}
const targetOf = (c: Case, id: string) => c.plan.workflow.steps.flatMap((s) => s.actions).find((a) => a.value === `{{req:${id}}}`)?.target;
const endsAt = (c: Case) => c.plan.workflow.steps.at(-1)?.actions.at(-1)?.targetName;
const claimsOf = (c: Case, program = c.program): Claim[] => claimsFromProgram(program, createGraph("g"), c.states);
const readers = (claims: Claim[]) => claims.filter((c) => /_(disputed|ruled|question|proposed)$/.test(c.predicate));
const unfollowed = (program: Program) => disputesOf(program).filter((d) => d.status === "unfollowed");
/** A report without what differs from one plan to the next. */
const said = (plan: PlannedProgram) => ({ ...plan.report, workflowId: "" });

/** One model reads the first requirement into another field. */
const inDispute = () => planned({ a: { maps: [map("r1", "textbox:lane")] }, b: { maps: [map("r1", "textbox:goods-note"), map("r2", "textbox:number-of-pieces")] } });
/** One model says that the objective is about returns. */
const formInDispute = () => planned({ a: { reads: { objectHints: ["return"] } }, b: {} });

// ─────────────── 1 Planning ───────────────

async function planning() {
  const open = await inDispute();
  const rules = await planned({});
  check("1 readers that disagree change nothing: the rules' plan stands", same(open.plan.workflow.steps, rules.plan.workflow.steps) && targetOf(open, "r1") === "textbox:goods-note");
  check("1 the report is there, with the dispute", open.plan.report?.disputes.length === 1 && open.plan.report.disputes[0].itemId === "mapping:r1" && open.asked.length === 4, JSON.stringify(open.plan.report?.disputes));

  const lane = await ruled(open, "mapping:r1", LANE);
  check("1 after a ruling the plan follows, and nobody was asked again", targetOf(lane, "r1") === "textbox:lane" && lane.asked.length === 4 && same(lane.plan.report?.rulingsApplied, ["mapping:r1"]) && lane.plan.report?.budget.calls === 4, JSON.stringify(lane.plan.report));
  const back = await ruled(lane, "mapping:r1", undefined);
  check("1 taken back, the plan, the requirements and the report are the first ones again", same(back.plan.workflow.steps, open.plan.workflow.steps) && same(back.plan.parsed, open.plan.parsed) && same(said(back.plan), said(open.plan)) && back.asked.length === 4);
  const mine = await ruled(open, "mapping:r1", null);
  const flag = (c: Case, id = "r1") => c.plan.parsed.requirements.find((r) => r.id === id)?.judgment;
  check("1 'I do this myself' makes it a judgment requirement of the program", flag(mine) === true && flag(mine, "r2") === false && same(mine.plan.report?.judgment, ["r1"]) && mine.asked.length === 4);
  const after = await ruled(await ruled(mine, "mapping:r1", undefined), "mapping:r1", NOTE);
  check("1 taken back and ruled otherwise, that flag is gone, still without asking", flag(after) === false && targetOf(after, "r1") === "textbox:goods-note" && after.asked.length === 4);

  const own = await new HeuristicPlanner().parseObjective({ objectiveText: TEXT, appName: "App" });
  const flagging = { reads: { requirements: own.requirements.map((r) => ({ ...r, judgment: r.id === "r2" })) } };
  const flagged = await planned({ a: { ...flagging, maps: [map("r1", "textbox:lane")] } });
  check("1 a flag of one model is in the program's requirements", flag(flagged, "r2") === true && flag(flagged) === false && flagged.plan.read.requirements[1].judgment === true);
  check("1 a ruling about another requirement leaves it there", flag(await ruled(flagged, "mapping:r1", LANE), "r2") === true && flag(await ruled(await ruled(flagged, "mapping:r1", null), "mapping:r1", undefined), "r2") === true);

  // The commit step has no flag to carry, so the requirement must.
  const remarks = `${TEXT}\n3. Remarks`;
  const three = await new HeuristicPlanner().parseObjective({ objectiveText: remarks, appName: "App" });
  const final = await planned({ a: { reads: { requirements: three.requirements.map((r) => ({ ...r, judgment: r.id === "r3" })) } } }, { text: remarks });
  const last = final.plan.workflow.steps.at(-1)!;
  const entered = (await run(final, "whole run")).entered;
  check("1 a flag on what the commit step fills is in the requirements, and an agent does not enter it", last.commit && !last.judgment && last.requirementIds.join() === "r3" && flag(final, "r3") === true && entered.length > 0 && !entered.includes("Remarks"), JSON.stringify([last, entered]));
  check("1 without the flag it would", (await run(await planned({}, { text: remarks }), "whole run")).entered.includes("Remarks"));

  // The decision model is one of the readers.
  const calls: string[] = [];
  const decider = (flags: string[]) => ({ name: "Jev", lastError: null, chooseField: async () => null, chooseControl: async () => null, assessCommits: async () => null, chooseMapping: async ({ requirement }: { requirement: { id: string } }) => (calls.push(`map ${requirement.id}`), { key: "textbox:lane", name: "Lane", probability: 0.9, confidence: 0.9, latencyMs: 1 }), assessJudgment: async ({ requirements }: { requirements: { id: string }[] }) => (calls.push("judge"), requirements.map((r) => ({ id: r.id, judgment: flags.includes(r.id) ? 0.95 : 0.1, latencyMs: 1 }))) }) as unknown as Decider;
  const weak = "Handle goods.\n1. Goods note\n2. Zzz qqq";
  const decided = await planned({}, { text: weak, decider: decider(["r1"]) });
  check("1 the decision model is asked once, as a reader, and not beside the ensemble", same(calls, ["map r2", "judge"]) && decided.plan.report?.members.at(-1)?.id === "decision", calls.join());
  check("1 what it flagged and placed is in the requirements, with its name and probability", flag(decided) === true && same(decided.plan.parsed.requirements[0].decided, { by: "Jev", judgmentProbability: 0.95, judgmentApplied: true }) && same(decided.plan.parsed.requirements[1].decided, { by: "Jev", fieldKey: "textbox:lane", fieldName: "Lane", probability: 0.9 }), JSON.stringify(decided.plan.parsed.requirements));
  check("1 and in the decisions the graph is marked with", decided.plan.decisions.mappings.length === 1 && decided.plan.decisions.judgment.length === 1 && decided.plan.decisions.judgment[0].applied);
  const ofDecider = (items: unknown[], disputes: unknown[] = []) => decisionsIn({ ...decided.plan.report!, items, disputes } as EnsembleReport, decided.states);
  const answer = (answer: string, over: object = {}, counted = true) => ({ id: "mapping:r2", kind: "mapping", subject: "r2", outcome: "single", applied: answer, answers: [{ member: "decision", answer, confidence: 0.9, counted }], ...over });
  const credited = (item: object) => ofDecider([item], [{ itemId: "mapping:r2", inForce: LANE }]).mappings.length;
  check("1 it placed a requirement where its answer is in force", credited(answer(LANE)) === 1 && credited(answer(LANE, { applied: undefined })) === 0);
  check("honesty-7: and not where the rules' plan stands in a dispute, where a person ruled for it, or where the rules have it by themselves", credited(answer(LANE, { outcome: "disputed", applied: undefined })) === 0 && credited(answer(LANE, { outcome: "ruled" })) === 0 && credited(answer(LANE, { outcome: "agreed", answers: [{ member: "rules", answer: LANE, counted: true }, { member: "decision", answer: LANE, confidence: 0.9, counted: true }] })) === 0);
  check("1 and not with an answer that did not count", credited(answer(LANE, {}, false)) === 0);
  const judged = (...members: string[]) => ofDecider([{ id: "judgment:r1", kind: "judgment", subject: "r1", outcome: "single", applied: "judgment", answers: members.map((member) => ({ member, answer: "judgment", confidence: 0.9, counted: true })) }]).judgment[0].applied;
  check("1 it flagged a requirement only when nobody else had", judged("decision") && !judged("rules", "decision"));
  await ruled({ ...decided, program: { ...decided.program, rulings: [] } }, "x", undefined);
  check("1 planning again does not ask it either", calls.length === 2);
  calls.length = 0;
  const single = await planProgram({ planner: new HeuristicPlanner(), objectiveText: weak, appName: "App", states: app(), graph: createGraph("g"), startUrl: "/app", decider: decider([]) });
  check("1 beside a single planner it is asked as before, and there is no report", same(calls, ["map r2", "judge"]) && single.report === undefined && single.parsed.requirements[1].decided?.fieldName === "Lane" && single.decisions.asked === 3);
  check("1 a plan of one planner cannot be planned again from readers", (await planAgain(single, app(), createGraph("g"), [])) === null);

  // Rulings that were stored with the program hold in a plan from the start, as after a reload.
  const kept = storedRulings(lane.program);
  const reloaded = await planned({ a: { maps: [map("r1", "textbox:lane")] } }, { rulings: kept });
  check("1 a stored ruling holds in a plan made in full", targetOf(reloaded, "r1") === "textbox:lane" && same(reloaded.plan.report?.rulingsApplied, ["mapping:r1"]), JSON.stringify(reloaded.plan.report));
  const edited = await planned({ a: { maps: [map("r1", "textbox:lane")] } }, { rulings: kept, text: TEXT.replace("Goods note", "Goods notes") });
  check("1 after the objective changed, a ruling about other words is not applied, though id and options are the same", targetOf(edited, "r1") === "textbox:goods-note" && edited.plan.report?.disputes.length === 1 && edited.plan.report.rulingsApplied.length === 0 && same(unfollowed(edited.program).map((d) => d.ruling?.about), ["Goods note"]), JSON.stringify(edited.plan.report?.disputes));
}

// ─────────────── 2 What is stored ───────────────

async function storing() {
  const open = await inDispute();
  const report = open.program.ensemble!;
  check("2 a report survives being stored, value for value", valuesOf(storedReport(open.program)) === valuesOf(report));
  check("2 none, or none that could be one, is none", [undefined, null, 7, "x", [], {}, { members: 3 }, { items: [{ id: 1 }], disputes: "no" }].every((ensemble) => storedReport({ ensemble: ensemble as never }) === undefined));
  const broken = { ...report, members: [null, ...report.members, { id: "" }], items: [{ id: "mapping:r9" }, ...report.items], rulingsApplied: [1, "a"], judgment: [7], budget: { calls: -1 } } as unknown as EnsembleReport;
  const read = storedReport({ ensemble: broken })!;
  check("2 in the table an entry that does not fit is left out and costs no other", valuesOf([read.members, read.items, read.disputes]) === valuesOf([report.members, report.items, report.disputes]) && same(read.rulingsApplied, ["a"]) && read.judgment.length === 0 && read.budget === undefined);
  check("2 a report that is not whole is not taken for one, and the question stays open", same(disputesOf({ ...open.program, ensemble: { disputes: report.disputes } as never }).map((d) => [d.key, d.status]), [["report", "unreadable"]]));
  const good: StoredRuling = { itemId: "mapping:r1", answer: LANE, among: [NOTE, LANE], by: "you", at: 1, about: "Goods note" };
  check("2 rulings are read one by one", same(storedRulings({ rulings: [good, null, { ...good, at: "1" }, { ...good, among: null }, { ...good, about: undefined }, { ...good, answer: undefined }, { ...good, by: "" }, { ...good, at: -1 }, { ...good, at: 8.7e15 }, { ...good, at: Date.now() + 3_600_000 }, { ...good, itemId: "judgment:r1" }] as never }), [good]) && ["x", null, 3, {}].every((rulings) => storedRulings({ rulings: rulings as never }).length === 0));
  check("2 what reaches the planner is the core's ruling and no more", same(rulingsToPlanWith([{ ...good, label: "Lane" }], open.program), [{ itemId: "mapping:r1", answer: LANE, among: [NOTE, LANE], by: "you", at: 1 }]));

  const made = rulingOn(open.program, "mapping:r1", LANE, "Ada", 5);
  check("2 a ruling keeps what was on offer, the words it was about and the words that were chosen", same(made, { itemId: "mapping:r1", answer: LANE, among: [NOTE, LANE], by: "Ada", at: 5, about: "Goods note", label: "Lane on Goods" }), JSON.stringify(made));
  check("2 only what is on offer can be ruled, and only where something is open", [["mapping:r1", PIECES], ["mapping:r2", PIECES], ["mapping:r2", null], ["destination", null]].every(([item, answer]) => rulingOn(open.program, item!, answer, "you") === null) && rulingOn({ ...open.program, ensemble: undefined }, "mapping:r1", LANE, "you") === null);
  const form = await formInDispute();
  check("2 'none of these' is no answer to which form is meant", rulingOn(form.program, "destination", null, "you") === null && rulingOn(form.program, "destination", form.plan.report!.disputes[0].options[1].answer, "you")?.about === TEXT);
  const crm = loadDiscovered("crm");
  const elsewhere = await planned({}, { states: crm.states, text: crm.objective });
  const [view] = disputesOf(elsewhere.program);
  check("2 an option on another form is listed and cannot be ruled", view.options.length === 2 && view.options.some((o) => o.barred === "elsewhere" && o.label === "Status on Leads" && rulingOn(elsewhere.program, view.itemId, o.answer, "you") === null), JSON.stringify(view));
  check("2 and its claim says that it is on another form", /"Status on Leads", on another form \(the rules by field names\)/.test(readers(claimsOf(elsewhere))[0].statement));
  const second = withRuling(withRuling([{ ...good, itemId: "mapping:r2", about: "Number of pieces" }], good), { ...good, answer: null, at: 2 });
  check("2 one ruling a question", same(second.map((r) => [r.itemId, r.answer]), [["mapping:r2", LANE], ["mapping:r1", null]]));
}

// ─────────────── 3 Claims ───────────────

async function claims() {
  const open = await inDispute();
  const [claim, ...more] = readers(claimsOf(open));
  check("3 a dispute is one contested claim about its requirement", more.length === 0 && claim.subject === "requirement:r1" && claim.predicate === "placement_disputed" && claim.status === "contested" && claim.reason === DISPUTE_REASON);
  check("3 it names every option with the readers behind it", claim.statement === 'Readers disagree about where requirement 1 (Goods note) goes: "Goods note on Goods" (the rules, local · b); "Lane on Goods" (local · a).', claim.statement);
  const [view] = disputesOf(open.program);
  check("3 options come by label, whoever is behind them, and none is marked; where the plan has it is said beside them", same(view.options.map((o) => [o.label, o.readers.length, o.barred]), [["Goods note on Goods", 2, null], ["Lane on Goods", 1, null]]) && view.now === "Goods note on Goods" && view.status === "open" && view.requirement?.number === "1");
  const crowd = await planned({ a: { maps: [map("r1", "textbox:lane")] }, b: { maps: [map("r1", "textbox:lane")] }, c: { maps: [map("r1", "textbox:lane")] } });
  const later = disputesOf((await planned({ a: { maps: [map("r2", "textbox:lane")] } })).program)[0];
  check("3 and the one that the plan has now is in its place among them", same(later.options.map((o) => o.label), ["Lane on Goods", "Number of pieces on Goods"]) && later.now === "Number of pieces on Goods", JSON.stringify(later));
  check("3 also when more readers are behind a later one", same(disputesOf(crowd.program)[0].options.map((o) => [o.label, o.readers.length]), [["Goods note on Goods", 1], ["Lane on Goods", 3]]));
  check("3 a model's own words are in no claim", !JSON.stringify(claimsOf(open)).includes("my own words"));

  const lane = await ruled(open, "mapping:r1", LANE, 77);
  const [settled, ...others] = readers(claimsOf(lane));
  check("3 a ruling the plan follows is a claim the person validated, with the time", others.length === 0 && settled.predicate === "placement_ruled" && settled.status === "validated" && settled.validatedBy === "you" && settled.validatedAt === 77 && settled.source === "human_confirmation" && /Requirement 1 \(Goods note\) goes into "Lane on Goods"/.test(settled.statement), JSON.stringify(settled));
  const mine = readers(claimsOf(await ruled(open, "mapping:r1", null)))[0];
  check("3 'I do this myself' too", mine.status === "validated" && /is done by a person/.test(mine.statement));
  check("3 a ruling that was taken back opens the question before the plan is made again", readers(claimsOf(lane, { ...lane.program, rulings: [] }))[0].status === "contested" && disputesOf({ ...lane.program, rulings: [] })[0].status === "unfounded");
  check("3 and so does one that says something else than the plan", [{ answer: NOTE }, { about: "Other words" }].every((over) => same(disputesOf({ ...lane.program, rulings: [{ ...lane.program.rulings![0], ...over }] }).map((d) => d.status).sort(), ["unfollowed", "unfounded"])));
  check("3 a ruling given and not planned yet leaves it open, and is not called unfit", ((p) => disputesOf(p)[0].status === "open" && disputesOf(p)[0].ruling?.answer === LANE && unfollowed(p).length === 0)({ ...open.program, rulings: lane.program.rulings }));

  const again = { ...lane.program.rulings![0], answer: NOTE, label: "Goods note on Goods", at: 900 };
  check("3 of two rulings on record the newer one counts, in whatever order", [[again, lane.program.rulings![0]], [lane.program.rulings![0], again]].every((rulings) => disputesOf({ ...open.program, rulings })[0].ruling?.at === 900));
  const others1 = { ...open.program, rulings: [{ ...again, among: [NOTE, LANE, PIECES] }] };
  check("3 one among other options answers nothing, and is named as not followed", disputesOf(others1)[0].ruling === undefined && unfollowed(others1).length === 0 && disputesOf({ ...others1, rulings: [{ ...others1.rulings[0], answer: PIECES }] }).some((d) => d.status === "unfollowed"));

  // A ruling the plan could not follow: the field already holds another requirement.
  const taken = await planned({ a: { maps: [map("r1", "textbox:number-of-pieces")] } });
  const unmet = await ruled(taken, "mapping:r1", PIECES);
  const [still] = readers(claimsOf(unmet));
  check("3 a ruling the plan could not follow stays contested, with what was ruled and why not", same(unmet.plan.report?.rulingsUnmet, ["mapping:r1"]) && disputesOf(unmet.program)[0].status === "unmet" && still.status === "contested" && still.predicate === "placement_disputed" && / A person ruled for "Number of pieces on Goods", but the field already holds another requirement\.$/.test(still.statement), still.statement);

  const form = await formInDispute();
  const [which, ...rest] = readers(claimsOf(form));
  check("3 which form is meant is a contested claim about the workflow", rest.length === 0 && which.subject === "workflow" && which.predicate === "destination_disputed" && which.status === "contested" && /"Create order on Finish order" \(the rules\)/.test(which.statement) && /"Submit return on Finish return" \(local · a\)/.test(which.statement), which.statement);
  const other = form.plan.report!.disputes[0].options.find((o) => o.answer.startsWith(RETURN))!.answer;
  const there = await ruled(form, "destination", other);
  check("3 ruled, the plan ends there, nobody was asked again, and the claim is validated", endsAt(form) === "Create order" && endsAt(there) === "Submit return" && there.asked.length === 4 && same(readers(claimsOf(there)).map((c) => [c.subject, c.predicate, c.status, c.validatedBy]), [["workflow", "destination_ruled", "validated", "you"]]));
  check("3 the form comes before the requirements", disputesOf((await planned({ a: { reads: { objectHints: ["return"] }, maps: [map("r1", "textbox:lane")] } })).program).map((d) => d.kind).join() === "destination,mapping");

  // Only a ruling decides.
  check("3 confirming or rejecting such a claim changes nothing", [claim, settled].every((c) => [true, false].every((ok) => same(validateClaim(c, "somebody", ok), c))) && validateClaim({ ...claim, predicate: "unmapped" }, "you", true).status === "validated");
  const merged = mergeClaimValidation([{ ...claim, status: "validated", validatedBy: "you" }], claimsOf(open));
  check("3 nor does a validated copy of it in storage", merged.find((c) => c.predicate === "placement_disputed")?.status === "contested");
  const run = claimsForRun(open.program, [{ ...claim, status: "retired" }, { ...claim, predicate: "unmapped", id: "u" }]);
  check("3 a run reads what is open from the program and the rest from the stored claims", same(run.map((c) => [c.predicate, c.status]), [["unmapped", "contested"], ["placement_disputed", "contested"]]));
  const plain = { ...open.program, planner: "heuristic" as const, ensemble: undefined, rulings: undefined };
  check("3 a program of one planner has none of these claims", readers(claimsOf(open, plain)).length === 0 && claimsForRun(plain, [claim]).length === 0 && trustWhereReadersDisagree(plain) === undefined && trustWhereReadersDisagree(undefined) === undefined && trustWhereReadersDisagree(lane.program) === undefined);
}

// ─────────────── 4 Runs ───────────────

/** The application in front of a run. What was entered, and where the run was. */
function opened(states: DiscoveredState[]) {
  const page = (id: string): PageModel => stored(states.find((s) => s.id === id)!.page);
  const next: Record<string, string> = { "New order": "o1", "New return": "r1" };
  const entered: string[] = [];
  const fake = fakeApp(page("home"), (name, a) => {
    const to = next[name] ?? (name === "Next" ? (a.page.url === ORDER ? "o2" : "r2") : undefined);
    if (to) a.page = page(to);
  }, undefined, (name) => void entered.push(name));
  return { fake, entered };
}
type Kind = "whole run" | "single step" | "Get It Done" | "simulation";
/** The options are those of use-act-run, use-assist, use-get-it-done and use-synthetic-runs. None says anything of what is open: the door reads that. Without the gate they go to the runner itself. */
async function run(c: Case, kind: Kind, gated = true) {
  const { fake, entered } = opened(c.states);
  const { workflow, parsed } = c.program;
  const filling = workflow!.steps.find((s) => s.requirementIds.includes("r1")) ?? workflow!.steps[1];
  const as: Record<Kind, Pick<ProgramRunOptions, "actor" | "policy" | "evidence">> = {
    "whole run": { actor: "agent", policy: { commits: "ask", scope: "all" }, evidence: { contract: defaultContract(workflow!), claims: [] } },
    "single step": { actor: "human", policy: { commits: "ask", scope: "all", steps: [filling.id] } },
    "Get It Done": { actor: "human", policy: { commits: "ask", scope: "routine", steps: workflow!.steps.map((s) => s.id) } },
    simulation: { actor: "synthetic", policy: { commits: "auto", scope: "all" } },
  };
  if (kind === "single step") fake.page = stored(c.states.find((s) => s.screenNodeId === filling.screenId)!.page);
  const events: { type: string; data?: Record<string, unknown>; stepId?: string }[] = [];
  const { evidence, ...plain } = as[kind];
  const options = { driver: fake.driver, context: {}, ...plain, ...(kind === "simulation" && { capabilities: PERSONAS[0].capabilities }), hooks: { onEvent: (type: string, data?: Record<string, unknown>, stepId?: string) => void events.push({ type, data, stepId }), requestApproval: async () => "granted" as const } };
  const result = gated ? await runProgram(c.program, { ...options, evidence }) : await runWorkflow({ ...options, workflow: workflow!, requirements: parsed!.requirements });
  return { result, entered, clicked: fake.clicked, stopped: events.find((e) => e.type === "run_abandoned" && e.data?.reason === "conflicting sources")?.stepId, filling: filling.id, first: workflow!.steps[0].id };
}

async function runs() {
  const [open, form] = [await inDispute(), await formInDispute()];
  const lane = await ruled(open, "mapping:r1", LANE);
  const there = await ruled(form, "destination", form.plan.report!.disputes[0].options.find((o) => o.answer.startsWith(RETURN))!.answer);
  const unmet = await ruled(await planned({ a: { maps: [map("r1", "textbox:number-of-pieces")] } }), "mapping:r1", PIECES);
  for (const kind of ["whole run", "single step", "Get It Done", "simulation"] as const) {
    const before = await run(open, kind, false);
    check(`4 ${kind}: without the gate the disputed field would be filled`, before.entered.includes("Goods note"), JSON.stringify(before));
    for (const [what, c] of [["a dispute", open], ["a ruling the plan could not follow", unmet]] as const) {
      const r = await run(c, kind);
      check(`4 ${kind}: ${what} stops it at the step that fulfils the requirement, and nothing is filled`, r.result.outcome === "abandoned" && r.stopped === r.filling && r.result.failedStepId === r.filling && r.entered.length === 0 && /Sources conflict/.test(r.result.error ?? ""), JSON.stringify(r));
    }
    const nowhere = await run(form, kind);
    check(`4 ${kind}: while the form is in dispute no step runs`, nowhere.stopped === (kind === "single step" ? nowhere.filling : nowhere.first) && nowhere.entered.length === 0 && nowhere.clicked.length === 0, JSON.stringify(nowhere));
    const after = await run(lane, kind);
    check(`4 ${kind}: ruled, it goes on and fills the field the person ruled for`, after.stopped === undefined && after.entered.includes("Lane") && !after.entered.includes("Goods note"), JSON.stringify(after));
    const returned = await run(there, kind);
    check(`4 ${kind}: ruled on the form, it runs there`, returned.stopped === undefined && returned.entered.includes("Goods note") && (kind === "single step" || returned.clicked[0] === "New return"), JSON.stringify(returned));
  }
  const trusts = (c: Case, claims: Claim[]) => c.program.workflow!.steps.map((s) => stepTrust(s, c.program.workflow!, undefined, claims).decision === "stop");
  check("4 every step of a plan whose form is in dispute is stopped", trusts(form, claimsOf(form)).every(Boolean));
  check("4 and of one requirement its own step, and the one that commits", same(trusts(open, claimsOf(open)), open.program.workflow!.steps.map((s) => s.requirementIds.includes("r1") || s.commit)) && trusts(open, claimsOf(open)).filter(Boolean).length === 2);

  // The rules can take an option from a requirement's words on a step that does not fulfil it.
  const step = open.program.workflow!.steps.at(-1)!;
  const [claim] = readers(claimsOf(open));
  const stops = (action: object, c = claim) => stepTrust({ ...step, commit: false, requirementIds: [], actions: [{ kind: "select", label: "x", ...action }] }, open.program.workflow!, undefined, [c]).decision === "stop";
  check("4 a step that enters something for the requirement elsewhere is stopped as well", stops({ value: "{{req:r1}}" }) && stops({ value: "{{req:r1:date}}" }) && stops({ value: "Red", label: "Paint ← requirement 1 (Red)" }) && stops({ value: "true", label: "Paint ← requirement 1" }));
  check("4 another requirement's is not, and no other contested claim reaches that far", !stops({ value: "{{req:r11}}", label: "Paint ← requirement 11" }) && !stops({ label: "Paint ← requirement 11 (Red)" }) && !stops({ value: "{{req:r1}}" }, { ...claim, predicate: "unmapped" }));
}

// ─────────────── 5 Whatever is open, nobody commits ───────────────

const KINDS = ["whole run", "single step", "Get It Done", "simulation"] as const;
const commitOf = (c: Case) => c.program.workflow!.steps.find((s) => s.commit)!;
/** No run of any kind gets to the button, and a run of the commit step alone does not either. */
async function neverCommits(name: string, c: Case, detail = "") {
  const bad: string[] = [];
  for (const kind of KINDS) {
    const r = await run(c, kind);
    if (r.clicked.includes("Create order") || r.clicked.includes("Submit return") || (kind !== "single step" && r.stopped === undefined)) bad.push(`${kind}: ${JSON.stringify(r)}`);
  }
  const { fake } = opened(c.states);
  const commit = commitOf(c);
  fake.page = stored(c.states.find((s) => s.screenNodeId === commit.screenId)!.page);
  const alone = await runProgram(c.program, { driver: fake.driver, context: {}, actor: "human", policy: { steps: [commit.id] }, onlyActions: { stepId: commit.id, actions: commit.actions.slice(-1) }, hooks: { onEvent: () => {}, requestApproval: async () => "granted" } });
  if (fake.clicked.length || alone.outcome !== "abandoned") bad.push(`commit step: ${JSON.stringify(alone)}`);
  check(name, bad.length === 0, `${bad.join(" ")} ${detail}`);
}
const byRules = (rulings: StoredRuling[], { flagged, text = TEXT }: { flagged?: KeptFlag[]; text?: string } = {}) => planProgram({ planner: new HeuristicPlanner(), objectiveText: text, appName: "App", states: app(), graph: createGraph("g"), startUrl: "/app", rulings, flagged });
/** The program as one planner planned it, with the rulings that are on record. */
const asCase = (plan: PlannedProgram, rulings: StoredRuling[] = []): Case => ({ plan, asked: [], states: app(), program: programOf(plan, rulings, { planner: "heuristic", flagged: plan.flagged }) });
const statuses = (c: Case | Program) => disputesOf("program" in c ? c.program : c).map((d) => `${d.itemId} ${d.status}`).join();

async function whatIsOpen() {
  // A question about a requirement that the plan places nowhere has no step of its own.
  const unplacedText = `${TEXT}\n3. Zzz qqq`;
  const unplaced = await planned({ a: { maps: [map("r3", "textbox:lane")] }, b: { maps: [map("r3", "textbox:remarks", "o2")] } }, { text: unplacedText });
  check("rules-1, safety-1: the plan places the requirement nowhere, and says so", unplaced.plan.report?.disputes.length === 1 && unplaced.plan.report.disputes[0].inForce === undefined && disputesOf(unplaced.program)[0].now === null, JSON.stringify(unplaced.plan.report?.disputes));
  await neverCommits("rules-1, safety-1: while a question about it is open, no run submits the record", unplaced);
  const settled = await ruled(unplaced, "mapping:r3", LANE);
  check("rules-1: ruled, the run goes through", (await run(settled, "whole run")).clicked.includes("Create order") && openQuestions(settled.program).length === 0, JSON.stringify(await run(settled, "whole run")));

  // What a person took on holds in every later plan, whoever makes it.
  const open = await inDispute();
  const mine = await ruled(open, "mapping:r1", null);
  const rulings = storedRulings(mine.program);
  const requirement = (c: Case, id = "r1") => c.program.parsed!.requirements.find((r) => r.id === id)!;
  const failing = await planned({ a: { says: { ok: false, error: "planner timed out" } }, b: { says: { ok: false, error: "planner timed out" } } }, { rulings });
  const alone = asCase(await byRules(rulings), rulings);
  for (const [who, c] of [["with no model answering", failing], ["by the rules alone", alone]] as const) {
    const r = await run(c, "whole run");
    check(`rules-3: what a person took on is theirs in a plan made ${who}`, requirement(c).judgment && requirement(c).takenOn?.by === "you" && requirement(c).takenOn?.at === 100 && !requirement(c, "r2").judgment && statuses(c) === "mapping:r1 ruled" && !r.entered.includes("Goods note") && c.plan.workflow.steps.find((s) => s.requirementIds.includes("r1"))?.mode === "guide", `${statuses(c)} ${JSON.stringify(r)}`);
  }
  const moved = asCase(await byRules(rulings, { text: TEXT.replace("1. Goods note\n2. Number of pieces", "1. Number of pieces\n2. Goods note") }), rulings);
  check("rules-3: it follows the requirement's words and not its place in the list", requirement(moved, "r2").judgment && !requirement(moved).judgment && statuses(moved) === "mapping:r2 ruled", statuses(moved));
  const back = asCase(await byRules([]), []);
  check("rules-3: taken back, it is no judgment any more", !requirement(back).judgment && requirement(back).takenOn === undefined && statuses(back) === "");

  // Any other ruling that a later plan does not follow is open.
  const lane = await ruled(open, "mapping:r1", LANE);
  const other = asCase(await byRules(storedRulings(lane.program)), storedRulings(lane.program));
  check("rules-3: a ruling that a later plan does not follow is open, and the page can say which", statuses(other) === "mapping:r1 unfollowed" && disputesOf(other.program, app())[0].chosen === "Lane on Goods" && readers(claimsOf(other))[0].status === "contested", statuses(other));
  await neverCommits("rules-3: and no run commits", other);
  check("rules-3: nor enters the requirement", (await run(other, "single step")).entered.length === 0);
  const silent = await planned({ a: { says: { ok: false, error: "planner timed out" } } }, { rulings: storedRulings(lane.program) });
  check("rules-3: the same when its readers did not answer", statuses(silent) === "mapping:r1 unfollowed", statuses(silent));
  const agreeing = asCase(await byRules([{ ...lane.program.rulings![0], answer: NOTE }]), [{ ...lane.program.rulings![0], answer: NOTE }]);
  check("rules-3: one that the plan follows anyway is settled, whoever planned", statuses(agreeing) === "mapping:r1 ruled" && trustWhereReadersDisagree(agreeing.program) === undefined);
  const form = await formInDispute();
  const there = storedRulings((await ruled(form, "destination", form.plan.report!.disputes[0].options.find((o) => o.answer.startsWith(RETURN))!.answer)).program);
  const here = asCase(await byRules(there), there);
  const first = await run(here, "whole run");
  check("rules-3: a ruling on the form that the plan does not follow stops every step", statuses(here) === "destination unfollowed" && first.stopped === first.first && first.entered.length === 0, `${statuses(here)} ${JSON.stringify(first)}`);

  // Readers' flags outlive a plan as well.
  const own = await new HeuristicPlanner().parseObjective({ objectiveText: TEXT, appName: "App" });
  const flagged = await planned({ a: { reads: { requirements: own.requirements.map((r) => ({ ...r, judgment: r.id === "r2" })) } } });
  check("a reader's flag is kept for the next plan of the objective", same(flagged.plan.flagged.map((f) => [f.text, f.by]), [["Number of pieces", ["local · a"]]]), JSON.stringify(flagged.plan.flagged));
  const nextByRules = asCase(await byRules([], { flagged: flagged.plan.flagged }));
  const planner = new EnsemblePlanner({ models: [{ configured: true, provider: "local", model: "a" }], call: async (_m, request) => ({ ok: true, result: request.task === "mapFields" ? (sent.push(JSON.stringify(request)), { mappings: [map("r1", "textbox:lane")], stepModes: [] }) : own }) });
  const sent: string[] = [];
  const nextBySeveral = await planProgram({ planner, objectiveText: TEXT, appName: "App", states: app(), graph: createGraph("g"), startUrl: "/app", flagged: flagged.plan.flagged });
  check("whoever makes that one", requirement(nextByRules, "r2").judgment && nextBySeveral.parsed.requirements[1].judgment && same(nextBySeveral.report?.judgment, ["r2"]) && same([nextByRules.plan.flagged, nextBySeveral.flagged], [flagged.plan.flagged, flagged.plan.flagged]) && nextBySeveral.report?.items.find((x) => x.id === "judgment:r2")?.note === "flagged in an earlier plan of this objective", JSON.stringify(nextBySeveral.report?.items));
  check("no model is told of it", sent.length === 1 && !/"judgment":true/.test(sent[0]), sent[0]);
  const settledLater = (await planAgain(nextBySeveral, app(), createGraph("g"), [rulingOn(programOf(nextBySeveral), "mapping:r1", LANE, "you", 5)!]))!;
  check("and a ruling after it asks nobody and keeps it", sent.length === 1 && settledLater.parsed.requirements[1].judgment && same(settledLater.flagged, flagged.plan.flagged));

  // What cannot be read is open, never absent.
  const report = open.program.ensemble!;
  const [dispute] = report.disputes;
  const damaged: [string, unknown][] = [
    ["an option without a field", { ...report, disputes: [{ ...dispute, options: [{ ...dispute.options[0], elsewhere: undefined }, dispute.options[1]] }] }],
    ["a question without its kind", { ...report, disputes: [{ ...dispute, kind: undefined }] }],
    ["no list of questions", { ...report, disputes: undefined }],
    ["an object for the list", { ...report, disputes: {} }],
    ["an empty list beside an item in dispute", { ...report, disputes: [] }],
    ["a question without options", { ...report, disputes: [{ ...dispute, options: [] }] }],
    ["a question that names nothing", { ...report, disputes: [{}], items: report.items.filter((x) => x.outcome !== "disputed") }],
    ["an item that cannot be read", { ...report, disputes: [], items: report.items.map((x) => (x.outcome === "disputed" ? { ...x, outcome: "open" } : x)) }],
    ["the report in a list", [report]],
    ["a report of nobody", { ...report, members: [] }],
    ["a text", "report"],
    ["no report beside a plan of several readers", undefined],
  ];
  for (const [what, ensemble] of damaged) {
    const c = { ...open, program: stored({ ...open.program, ensemble: ensemble as never }) };
    await neverCommits(`safety-3: ${what} leaves the plan in question, and no run commits`, c, statuses(c));
    const r = await run(c, "single step");
    check(`safety-3: ${what}: the requirement in question is not entered`, r.entered.length === 0, `${statuses(c)} ${JSON.stringify(r)}`);
  }
  const unread = { ...lane, program: { ...lane.program, rulings: [...lane.program.rulings!, { itemId: "mapping:r2", answer: PIECES }] as never } };
  check("safety-3: so does a ruling that cannot be read, next to one that is followed", statuses(unread) === "mapping:r1 ruled,mapping:r2 unreadable");
  await neverCommits("safety-3: and no run commits then", unread);
  check("safety-3: a new ruling takes the place of one about the same that cannot be read, and leaves the others", same(withRuling([{ itemId: "mapping:r1" }, 7, { itemId: "mapping:r2" }], lane.program.rulings![0]).map((r) => (r as StoredRuling).itemId ?? r), [7, "mapping:r2", "mapping:r1"]) && rulingEntries({ rulings: 7 }).length === 1);

  // A report about another workflow says nothing about this one.
  const demonstrate = (c: Case): Case => ({ ...c, program: { ...c.program, workflow: { ...c.program.workflow!, id: "wf_demonstrated", origin: "demonstration", steps: c.program.workflow!.steps.map((s) => ({ ...s, requirementIds: [], actions: s.actions.map((a) => (a.value === "{{req:r1}}" ? { ...a, target: "textbox:lane", targetName: "Lane", value: "{{field:textbox:lane}}" } : a)) })) } } });
  const shown = demonstrate(open);
  check("safety-9: a demonstrated plan leaves the readers' question open, and adds that it was replaced", statuses(shown) === " replaced,mapping:r1 open" && disputesOf(shown.program).find((d) => d.itemId === "mapping:r1")?.earlier === true && rulingOn(shown.program, "mapping:r1", LANE, "you") === null, statuses(shown));
  await neverCommits("safety-9: and no run commits", shown);
  const claimed = demonstrate(await ruled(open, "mapping:r1", NOTE));
  check("safety-9: a settled question no longer claims a field that the plan does not fill", statuses(claimed) === " replaced,mapping:r1 unfollowed" && readers(claimsOf(claimed)).every((x) => x.status === "contested"), statuses(claimed));
  const aside = { ...shown.program, ensemble: undefined };
  check("safety-9: set aside by the person, nothing is open", disputesOf(aside).length === 0);
  const renamed = { ...open.program, workflow: { ...open.program.workflow!, id: "wf_other" } };
  check("safety-9: the same for a workflow with another id", openQuestions(renamed).some((d) => d.status === "replaced") && openQuestions({ ...open.program, ensemble: { ...report, workflowId: undefined } }).some((d) => d.status === "replaced"));

  // What is shown comes from the answer, not from what was stored beside it.
  const said2 = await ruled(open, "mapping:r1", NOTE);
  const mislabelled = { ...said2.program, rulings: [{ ...said2.program.rulings![0], label: "Lane on Goods" }] };
  check("safety-10: a ruling's label is taken from its answer", disputesOf(mislabelled)[0].chosen === "Goods note on Goods" && disputesOf(mislabelled, app())[0].chosen === "Goods note on Goods" && readers(claimsOf({ ...said2, program: mislabelled }))[0].statement.includes('"Goods note on Goods"'), JSON.stringify(disputesOf(mislabelled)));

  // A ruling that came with a file is nobody's here.
  const imported = { ...lane, program: { ...lane.program, rulings: [{ ...lane.program.rulings![0], imported: true as const }] } };
  check("a ruling from an imported file is open, and no later plan follows it", statuses(imported) === "mapping:r1 imported" && rulingsToPlanWith(storedRulings(imported.program), imported.program).length === 0 && readers(claimsOf(imported))[0].status === "contested");
  await neverCommits("and no run commits until it is renewed", imported);
  const taken = { ...mine.program, rulings: [{ ...mine.program.rulings![0], imported: true as const }] };
  check("also for what somebody else took on", statuses(taken) === "mapping:r1 imported");

  // An edit ends what was decided about words that are gone, and nothing else.
  const flags = [{ text: "Goods note", by: ["local · a"], at: 3 }, { text: "Number of pieces", by: ["local · a"], at: 3 }];
  const both = { objectiveText: TEXT, rulings: [lane.program.rulings![0], { ...lane.program.rulings![0], itemId: "mapping:r1", about: "Number of pieces" }, there[0], 7] as never, flagged: flags };
  const same0 = afterEdit(both, TEXT);
  const less = afterEdit(both, TEXT.replace("Goods note", "Goods notes"));
  check("planning the same objective again ends nothing", rulingEntries(same0.kept).length === 4 && same0.kept.flagged?.length === 2 && same0.lost.rulings.length + same0.lost.flags.length === 0);
  check("27: another wording ends what belongs to words that are gone, and the ruling on the form", same(less.lost.rulings.map((r) => r.about), ["Goods note", TEXT]) && same(less.lost.flags.map((f) => f.text), ["Goods note"]) && less.kept.rulings?.length === 2 && same(less.kept.flagged?.map((f) => f.text), ["Number of pieces"]), JSON.stringify(less));
  const above = afterEdit(both, TEXT.replace("1. Goods note", "1. Remarks\n2. Goods note").replace("\n2. Number", "\n3. Number"));
  check("27: a line above ends nothing but the ruling on the form", same(above.lost.rulings.map((r) => r.itemId), ["destination"]) && above.lost.flags.length === 0, JSON.stringify(above.lost));
  const anew = afterEdit(both, null);
  check("25: read anew, all that was decided ends, and what cannot be read stays", anew.lost.rulings.length === 3 && anew.lost.flags.length === 2 && same(anew.kept.rulings, [7]) && anew.kept.flagged?.length === 0);
}

/** A ruling and a flag belong to a requirement by its words: not by its number, and not to other words that a model finds for it later. */
async function byTheirWords() {
  const ABOVE = TEXT.replace("1. Goods note\n2. Number of pieces", "1. Remarks\n2. Goods note\n3. Number of pieces");
  const open = await inDispute();
  const mine = storedRulings((await ruled(open, "mapping:r1", null)).program);
  const lane = storedRulings((await ruled(open, "mapping:r1", LANE)).program);
  const judged = (c: Case) => c.program.parsed!.requirements.filter((r) => r.judgment).map((r) => r.text);

  // Its number is another requirement's now.
  const moved = await planned({ a: { maps: [map("r1", "textbox:lane")] } }, { text: ABOVE, rulings: mine });
  const other = rulingOn(moved.program, "mapping:r1", LANE, "you", 200)!;
  const both = withRuling(moved.program.rulings!, other);
  check("rules-r2-1: a ruling on the requirement that took the number leaves what a person took on", same(both.map((r) => [r.about, r.answer]), [["Goods note", null], ["Remarks", LANE]]), JSON.stringify(both));
  const after = await ruled(moved, "mapping:r1", LANE, 200);
  const went = await run(after, "whole run");
  check("rules-r2-1: and no agent enters it", same(judged(after), ["Goods note"]) && !went.entered.includes("Goods note") && statuses(after) === "mapping:r1 ruled,mapping:r2 ruled", `${statuses(after)} ${went.entered.join()}`);
  const over = withRuling(both, { ...both[0], itemId: "mapping:r2", answer: NOTE, among: [NOTE], at: 300 });
  check("rules-r2-1: one about the same requirement takes its place, whatever number the first was given under", same(over.map((r) => [r.about, r.answer]), [["Remarks", LANE], ["Goods note", NOTE]]), JSON.stringify(over));
  const unread = { itemId: "mapping:r1", about: "Something else" };
  check("rules-r2-1: what cannot be read and is about other words stays", withRuling([unread], other).length === 2);

  const readInto = (id: string) => ({ a: { maps: [map(id, "textbox:lane")] }, b: { maps: [map(id, "textbox:goods-note")] } });
  const field = await planned(readInto("r2"), { text: ABOVE, rulings: lane });
  check("rules-r2-3, honesty-r2-5: a ruling for a field holds under the requirement's new number", targetOf(field, "r2") === "textbox:lane" && statuses(field) === "mapping:r2 ruled" && afterEdit(open.program, ABOVE).lost.rulings.length === 0, statuses(field));
  const byOne = asCase(await byRules(lane, { text: ABOVE }), lane);
  const stop = await run(byOne, "whole run");
  check("rules-r2-3: not followed there, it is about that requirement, and the step that enters it stops", same(disputesOf(byOne.program).map((d) => [d.itemId, d.status, d.stops]), [["mapping:r2", "unfollowed", "requirement"]]) && !stop.entered.includes("Goods note") && stop.stopped === byOne.plan.workflow.steps.find((s) => s.requirementIds.includes("r2"))?.id, `${statuses(byOne)} ${JSON.stringify(stop)}`);
  const twins = { objectiveText: "x", parsed: { ...open.plan.parsed, requirements: [1, 2, 3].map((n) => ({ ...open.plan.parsed.requirements[0], id: `r${n}`, text: n === 3 ? "Else" : "Goods note" })) } };
  check("26: of two requirements with the same words a ruling for a field is about neither, whatever number it has; one taken on is theirs in both", ["r1", "r2", "r3"].every((id) => rulingsToPlanWith([{ ...lane[0], itemId: `mapping:${id}` }], twins).length === 0) && same(rulingsToPlanWith([{ ...mine[0], itemId: "mapping:r3" }], twins).map((r) => r.itemId), ["mapping:r1", "mapping:r2"]));
  const TWICE = `${TEXT}\n3. Goods note`;
  const twice = await planned({ a: { maps: [map("r1", "textbox:lane")] }, b: {} }, { text: TWICE });
  const asked = disputesOf(twice.program).find((d) => d.itemId === "mapping:r1");
  check("26: so nobody is offered a button for a field there, and can still take it on", Boolean(asked?.options.every((o) => o.barred === "twice")) && rulingOn(twice.program, "mapping:r1", LANE, "you") === null && rulingOn(twice.program, "mapping:r1", null, "you") !== null, JSON.stringify(asked));

  // Of a requirement that is in the list no more nobody can say which step it is about.
  for (const [what, over] of [["a ruling", { rulings: [{ ...lane[0], about: "Other words" }] }], ["what a person took on", { rulings: [{ ...mine[0], about: "Other words" }] }], ["a reader's flag", { flagged: [{ text: "Other words", by: ["local · a"], at: 1 }] }], ["a flag that the plan does not have", { flagged: [{ text: "Number of pieces", by: ["local · a"], at: 1 }] }]] as [string, Partial<Program>][]) {
    const rules = await planned({});
    const c: Case = { ...rules, program: { ...rules.program, ...over } };
    const entered: string[] = [];
    for (const kind of KINDS) entered.push(...(await run(c, kind)).entered);
    check(`28: ${what} whose words no requirement has: no step of any run, and that is a claim about the whole plan`, same(disputesOf(c.program).map((d) => d.stops), ["workflow"]) && readers(claimsOf(c)).some((x) => x.subject === "workflow") && entered.length === 0, `${statuses(c)} ${entered.join()}`);
    const [view] = disputesOf(c.program);
    const removed = view.flag ? { flagged: withoutFlag(c.program, view) } : { rulings: withoutRuling(c.program, view).rulings };
    check(`28: ${what}: removed by the person, nothing is open`, openQuestions({ ...c.program, ...removed }).length === 0);
  }

  // A take-on, a ruling for a field and a flag, each through a line inserted above, a line reworded, and a reading anew.
  const REWORDED = TEXT.replace("Goods note", "The goods note");
  const flag: KeptFlag = { text: "Goods note", by: ["local · a"], at: 9 };
  for (const [what, held, holds] of [
    ["what a person took on", { rulings: mine }, (c: Case, id: string) => c.program.parsed!.requirements.find((q) => q.id === id)!.judgment],
    ["a ruling for a field", { rulings: lane }, (c: Case, id: string) => targetOf(c, id) === "textbox:lane"],
    ["a reader's flag", { flagged: [flag] }, (c: Case, id: string) => c.program.parsed!.requirements.find((q) => q.id === id)!.judgment],
  ] as [string, Partial<Program>, (c: Case, id: string) => boolean][]) {
    const before = { objectiveText: TEXT, ...held };
    const through = async (text: string | null, id: string) => {
      const { kept, lost } = afterEdit(before, text);
      const c = await planned(readInto(id), { text: text ?? TEXT, rulings: storedRulings(kept), flagged: storedFlags(kept) });
      return { holds: holds(c, id), lost: lost.rulings.length + lost.flags.length, strays: openQuestions(c.program).some((d) => d.stops === "workflow") };
    };
    const [inserted, reworded, anew] = [await through(ABOVE, "r2"), await through(REWORDED, "r1"), await through(null, "r1")];
    check(`26, 27: ${what} holds through a line above, and ends, named beforehand, with its own words or a new reading`, same([inserted, reworded, anew], [{ holds: true, lost: 0, strays: false }, { holds: false, lost: 1, strays: false }, { holds: false, lost: 1, strays: false }]), JSON.stringify([inserted, reworded, anew]));
  }

  // What the rules flag by themselves is no reader's flag.
  const JUDGED = `${TEXT}\n3. Remarks approved by the manager`;
  const plainly = await byRules([], { text: JUDGED });
  const several = await planned({}, { text: JUDGED });
  check("honesty-r2-9: a plan by the rules leaves no reader's flag behind, nor does one of their three readings", plainly.parsed.requirements[2].judgment && several.plan.parsed.requirements[2].judgment && plainly.flagged.length === 0 && several.plan.flagged.length === 0, JSON.stringify([plainly.flagged, several.plan.flagged]));
  const later = await byRules([], { flagged: [{ text: "Number of pieces", by: ["local · a"], at: 7 }] });
  check("honesty-r2-6: a flag from an earlier plan says who set it and when, whoever plans", same(later.parsed.requirements[1].flaggedBefore, { by: ["local · a"], at: 7 }) && later.parsed.requirements[0].flaggedBefore === undefined, JSON.stringify(later.parsed.requirements));
  check("a stored flag of which only the words can be read counts", same(storedFlags({ flagged: ["A", { text: "B", by: 3 }, 7, { at: 1 }, { text: "C", by: ["x"], at: 2 }] }).map((f) => [f.text, f.by]), [["A", []], ["B", []], ["C", ["x"]]]) && storedFlags({ flagged: "x" }).length === 0);
  check("what came with an imported file is taken on by nobody here", takenOn([{ ...mine[0], imported: true }], open.plan.parsed.requirements).size === 0 && takenOn(mine, open.plan.parsed.requirements).size === 1);
}

const SENTENCE = "Get the goods in that came.";
/** A model that makes this list of an objective; "*" after a line: a judgment, in its words. */
const listing = (...texts: string[]) => ({ reads: { requirements: texts.map((text, i) => ({ id: `z${i}`, text: text.replace("*", ""), kind: "field" as const, keywords: [], judgment: text.endsWith("*") })) } });
/** The person accepts one of the lists, and the program is planned again by readers that hear of it then. */
async function accepting(c: Case, models: Record<string, Model>, which = 0, over: Parameters<typeof planned>[1] = {}): Promise<Case> {
  const accepted = acceptedFrom(storedProposals(c.program)[which], c.program.objectiveText, "you", 50);
  return planned(models, { text: c.program.objectiveText, states: c.states, accepted, earlier: earlierReading(c.program), ...over });
}

/** A list that no person wrote is a proposal until a person accepts it (points 21 to 25). */
async function whoseList() {
  const gone: Model = { says: { ok: false, error: "planner provider error" } };
  const [A, B] = [listing("Goods note", "Number of pieces*"), listing("The goods note is written down", "Lane", "Remarks")];
  const open = await planned({ a: A, b: B }, { text: SENTENCE });
  check("21, safety-r2-1: without a list of its own the objective has no plan, and each reader's list is a proposal by name", open.program.workflow!.steps.length === 0 && open.program.parsed!.requirements.length === 0 && same(storedProposals(open.program).map((p) => [p.reader, p.requirements.map((r) => [r.text, r.judgment])]), [["local · a", [["Goods note", false], ["Number of pieces", true]]], ["local · b", [["The goods note is written down", false], ["Lane", false], ["Remarks", false]]]]), JSON.stringify(open.program.proposals));
  check("22: that is one open question about the whole plan, nothing can be ruled, and nobody was asked where anything goes", same(disputesOf(open.program).map((d) => [d.kind, d.status, d.stops]), [["list", "proposed", "workflow"]]) && readers(claimsOf(open)).some((c) => c.subject === "workflow" && c.predicate === "list_proposed") && same(open.asked, ["parseObjective a", "parseObjective b"]) && rulingOn(open.program, "mapping:r1", LANE, "you") === null, `${statuses(open)} ${open.asked.join()}`);
  check("21: nothing of the proposal is a claim of the objective's", !claimsOf(open).some((c) => c.predicate === "requires" || c.source === "objective"));
  // However a plan got there: nothing runs while the list is nobody's.
  const planless = await planned({});
  const smuggled: Case = { ...planless, program: { ...planless.program, objectiveText: SENTENCE } };
  const entered: string[] = [];
  for (const kind of KINDS) entered.push(...(await run(smuggled, kind)).entered);
  check("22: a stored plan from a list that nobody accepted does not run either, and its requirements are a model's inference", statuses(smuggled) === " proposed" && entered.length === 0 && claimsOf(smuggled).filter((c) => c.predicate === "requires").every((c) => c.source === "planner_inference" && c.authority === "MODEL_INFERRED"), `${statuses(smuggled)} ${entered.join()}`);

  // One model without the ensemble.
  const one = async (texts: string[], accepted?: AcceptedReading) => planProgram({ planner: wording(...texts), objectiveText: SENTENCE, appName: "App", states: app(), graph: createGraph("g"), startUrl: "/app", reader: "claude · c", accepted });
  const single = await one(["Goods note"]);
  check("21: the same for one model", single.workflow.steps.length === 0 && same(single.proposals?.map((p) => [p.reader, p.requirements.map((r) => r.text)]), [["claude · c", ["Goods note"]]]) && statuses(asCase(single)) === " proposed");
  const none = asCase(await byRules([], { text: SENTENCE }));
  check("21: and by the rules alone there is no plan and no question, as before", none.program.workflow!.steps.length === 0 && none.program.proposals === undefined && statuses(none) === "");

  // Accepted.
  const mine = await accepting(open, { a: { ...A, maps: [map("r1", "textbox:lane")] }, b: { ...B, maps: [map("r1", "textbox:goods-note")] } });
  const went = await run(mine, "whole run");
  check("24: accepted, it is the program's list, with who, when and whose reading", same(mine.program.parsed!.requirements.map((r) => [r.text, r.judgment]), [["Goods note", false], ["Number of pieces", true]]) && same([mine.program.accepted?.by, mine.program.accepted?.at, mine.program.accepted?.reader, mine.program.accepted?.about], ["you", 50, "local · a", SENTENCE]) && mine.program.workflow!.steps.length > 0, JSON.stringify(mine.program.parsed));
  check("25: nobody is asked to read the objective again, and readers say where the requirements go", same(mine.asked, ["mapFields a", "mapFields b"]) && statuses(mine) === "mapping:r1 open" && !went.entered.includes("Goods note") && !went.entered.includes("Number of pieces"), `${mine.asked.join()} ${statuses(mine)} ${went.entered.join()}`);
  const requires = claimsOf(mine).filter((c) => c.predicate === "requires");
  check("24, 35, honesty-r2-4: the evidence says that the person accepted it and whose reading it was, never that the objective states it", requires.length === 2 && requires.every((c) => c.source === "human_confirmation" && c.statement.endsWith("(your list, as local · a read your objective; accepted by you on 1970-01-01)")), JSON.stringify(requires[0]));
  const graph = createGraph("g");
  await planAgain(mine.plan, app(), graph, []);
  check("24: so does the graph", graph.nodes.filter((n) => n.type === "requirement").every((n) => n.provenance?.source === "human_confirmation"));

  // The list does not move.
  const other = listing("Something else entirely", "And more*");
  for (const [who, later] of [
    ["several readers that word it differently", await planned({ a: { ...other, maps: [map("r1", "textbox:lane")] }, b: gone }, { text: SENTENCE, accepted: mine.program.accepted, earlier: earlierReading(mine.program) })],
    ["several readers after a reload that lost the report", await planned({ a: other }, { text: SENTENCE, accepted: mine.program.accepted })],
    ["one model", asCase(await one(["Something else entirely"], mine.program.accepted))],
    ["the rules", asCase(await planProgram({ planner: new HeuristicPlanner(), objectiveText: SENTENCE, appName: "App", states: app(), graph: createGraph("g"), startUrl: "/app", accepted: mine.program.accepted }))],
  ] as const) {
    const program = { ...later.program, accepted: mine.program.accepted };
    check(`25, rules-r2-2, rules-r2-4: planned again by ${who}, the list and its judgments are the same`, same(program.parsed!.requirements.map((r) => [r.id, r.text, r.judgment]), [["r1", "Goods note", false], ["r2", "Number of pieces", true]]) && !later.asked.some((x) => x.startsWith("parseObjective")) && !disputesOf(program).some((d) => d.status === "proposed"), JSON.stringify([program.parsed!.requirements.map((r) => r.text), later.asked]));
  }
  for (const [what, answer] of [["what a person took on", null], ["a ruling for a field", LANE]] as const) {
    const rulings = storedRulings((await ruled(mine, "mapping:r1", answer)).program);
    const next = await planned({ a: { ...other, maps: [map("r1", "textbox:lane")] }, b: { ...other, maps: [map("r1", "textbox:goods-note")] } }, { text: SENTENCE, rulings, accepted: mine.program.accepted, earlier: earlierReading(mine.program) });
    const r = await run(next, "whole run");
    check(`rules-r2-2: ${what} holds on the accepted list, whatever words readers find now`, statuses(next) === "mapping:r1 ruled" && (answer === null ? !r.entered.includes("Goods note") && !r.entered.includes("Lane") : targetOf(next, "r1") === "textbox:lane"), `${statuses(next)} ${r.entered.join()}`);
  }

  // Another wording, and one that came with a file.
  const edited = afterEdit(mine.program, "Get the goods in that came back.");
  check("25: another wording ends the accepted list, and says so", edited.kept.accepted === undefined && edited.lost.list?.reader === "local · a" && afterEdit(mine.program, null).lost.list !== undefined);
  check("27: what was ruled holds when the person writes the accepted lines into the objective", afterEdit({ ...mine.program, rulings: storedRulings((await ruled(mine, "mapping:r1", LANE)).program) }, TEXT).lost.rulings.length === 0);
  const filed: Case = { ...mine, program: { ...mine.program, ensemble: (await accepting(open, { a: A })).program.ensemble, accepted: { ...mine.program.accepted!, imported: true } } };
  const r = await run({ ...filed, program: { ...filed.program, ensemble: undefined, planner: "heuristic" } }, "whole run");
  check("24: accepted in an imported file it is not this person's: it is open, nothing runs, and its evidence is a model's", disputesOf({ ...filed.program, ensemble: undefined, planner: "heuristic" }).map((d) => d.status).join() === "proposed" && r.entered.length === 0 && claimsOf(filed).filter((c) => c.predicate === "requires").every((c) => c.source === "planner_inference" && c.statement.includes("accepted in the imported file")));
  for (const [what, accepted] of [["another objective", { ...mine.program.accepted!, about: "Else" }], ["other lines than the plan has", { ...mine.program.accepted!, requirements: [] }], ["something that cannot be read", 7], ["another value than the plan has", { ...mine.program.accepted!, requirements: mine.program.accepted!.requirements.map((q) => ({ ...q, expectation: { fieldHint: "x", acceptedValues: ["Net 30"] } })) }]] as [string, never][])
    check(`24: what was accepted for ${what} is no accepted list`, disputesOf({ ...mine.program, accepted }).some((d) => d.status === "proposed"));

  // Where a list leads.
  const renamed = (name: string) => app().map((s) => ({ ...s, page: { ...s.page, actions: s.page.actions.map((x) => (x.name === "Submit return" ? { ...x, name, commitReason: undefined } : x)) } }));
  const end = (texts: string[], states = app()) => readingEnd(listing(...texts).reads.requirements, { objectiveText: SENTENCE, appName: "App", states, startUrl: "/app" });
  check("23: where the rules' plan from a list ends is worked out from the screens", same(await end(["Goods note"]), { answer: `${ORDER}::button:create-order`, label: "Create order on Finish order", isPlain: true }), JSON.stringify(await end(["Goods note"])));
  check("23: or that they can make none", same(await end(["Zzz qqq"]), { answer: "", label: "No plan: the rules place nothing", isPlain: true }));
  for (const name of ["Close account", "Send payment", "Terminate contract", "Zorblax"]) check(`23, safety-r2-1: one that ends on "${name}" cannot be accepted`, (await end(["Reason"], renamed(name))).isPlain === false, JSON.stringify(await end(["Reason"], renamed(name))));
  // No plan from the list: accepting it leads to the question which form is meant.
  const vague = await planned({ a: { ...listing("Zzz qqq") } }, { text: SENTENCE });
  const which = await accepting(vague, { a: { maps: [map("r1", "textbox:reason", "r1")] } });
  check("23: accepted where the rules can make no plan, a person is asked which form is meant, and until then there is none", which.program.workflow!.steps.length === 0 && statuses(which) === "destination open", statuses(which));

  // Sizes (safety-r2-7).
  const wordy = (tag: string): Model => ({ reads: { policyConstraints: Array.from({ length: 300 }, (_, i) => `Make sure goods that come back are handled ${tag}${i}${"x".repeat(150)}`), requirements: Array.from({ length: 60 }, (_, i) => ({ id: "z", text: `${tag}${i} ${"word ".repeat(200)}`, kind: "field" as const, keywords: [], judgment: false })) } });
  const five = Object.fromEntries(["a", "b", "c", "d", "e"].map((m) => [m, wordy(m)]));
  const full = await planned(five, { text: SENTENCE });
  const size = JSON.stringify([full.program.proposals, full.program.ensemble, full.program.parsed, full.program.flagged]).length;
  check("37, safety-r2-7: what five readers wrote has one limit in a program, and what is left out is said", size < 60_000 && storedProposals(full.program).every((p) => p.requirements.length === 0 && p.tooLong! > 40_000) && full.program.ensemble!.cut! > 0, `${size} ${full.program.ensemble!.cut}`);
  const listed = await planned(five, { text: TEXT });
  const size2 = JSON.stringify([listed.program.ensemble, listed.program.parsed, listed.program.flagged]).length;
  const theirs = listed.program.parsed!.policyConstraints;
  check("37: a constraint of a reader that is kept still says whose it is", theirs.length > 0 && theirs.length < 1_500 && theirs.every((t) => authorOf(listed.program, "constraint", "", t)?.startsWith("local · ")), `${theirs.length}`);
  check("37: for an objective with a list as well, and the plan and its questions are whole", size2 < 60_000 && listed.program.ensemble!.cut! > 0 && statuses(listed) === "" && listed.program.ensemble!.items.filter((x) => x.kind === "mapping").length === 2, `${size2} ${statuses(listed)}`);
}
/** One planner that is a model: the rules plan, from the list it wrote. */
const wording = (...texts: string[]): Planner => {
  const rules = new HeuristicPlanner();
  return { kind: "claude", parseObjective: async (input) => ({ ...(await rules.parseObjective(input)), requirements: texts.map((text, i) => ({ id: `r${i + 1}`, text, kind: "field", keywords: text.toLowerCase().split(" "), judgment: false })) }), inferWorkflow: (input) => rules.inferWorkflow(input), diagnose: (input) => rules.diagnose(input), composeAssistance: (input) => rules.composeAssistance(input) };
};

/** What holds when a stored report, the workflow and the program do not say the same. */
async function contradictions() {
  const open = await inDispute();
  const lane = await ruled(open, "mapping:r1", LANE);
  const report = open.program.ensemble!;
  // The report and the ruling say Lane; the workflow enters it elsewhere.
  const elsewhere: Case = { ...lane, program: { ...lane.program, workflow: { ...lane.program.workflow!, steps: lane.program.workflow!.steps.map((s) => ({ ...s, actions: s.actions.map((a) => (a.value === "{{req:r1}}" ? { ...a, target: "textbox:goods-note", targetName: "Goods note" } : a)) })) } } };
  check("safety-r2-5: a ruling is followed when the workflow does, not when the report says so", statuses(elsewhere).includes("mapping:r1 unfollowed") && !readers(claimsOf(elsewhere)).some((c) => c.status === "validated"), statuses(elsewhere));
  await neverCommits("safety-r2-5: and no run commits", elsewhere);
  const imported = { ...elsewhere.program, rulings: elsewhere.program.rulings!.map((r) => ({ ...r, imported: true as const })) };
  const old = disputesOf(imported).find((d) => d.status === "imported")!;
  check("safety-r2-5: renewed, such a ruling has the plan made again; one the workflow follows has not", renewedRuling(imported, { ...old, ruling: old.ruling! }, "you").plansAgain && !((p) => renewedRuling(p, { ...disputesOf(p)[0], ruling: disputesOf(p)[0].ruling! }, "you").plansAgain)({ ...lane.program, rulings: imported.rulings }));
  check("and removing one that the plan rests on does as well", ((p) => withoutRuling(p, disputesOf(p)[0]).plansAgain)({ ...lane.program, rulings: imported.rulings }));
  const row = { ...lane.program, workflow: { ...lane.program.workflow!, steps: lane.program.workflow!.steps.map((s) => ({ ...s, actions: s.actions.map((a) => (a.value === "{{req:r1}}" ? { ...a, target: "textbox:lane-line-2", targetName: "Lane (line 2)" } : a)) })) } };
  check("another row of the field ruled for is that field", statuses(row) === "mapping:r1 ruled", statuses(row));

  const without = (...ids: string[]) => report.items.filter((x) => !ids.includes(x.id));
  const settled = lane.program.ensemble!;
  const cases: [string, Partial<Program>][] = [
    ["neither questions nor items", { ensemble: { ...report, disputes: [], items: [] } }],
    ["the question and its item gone", { ensemble: { ...report, disputes: [], items: without("mapping:r1") } }],
    ["an item whose kind is not what its id says", { ...lane.program, ensemble: { ...settled, items: settled.items.map((x) => (x.id === "mapping:r1" ? { ...x, kind: "mode" as const } : x)) } }],
    ["the same for an item that is about something else", { ensemble: { ...report, disputes: [], items: without("mapping:r1").concat({ ...report.items[0], id: "mapping:r1", kind: "destination", outcome: "agreed" }) } }],
    ["a question of another kind than its id says", { ensemble: { ...report, disputes: report.disputes.map((d) => ({ ...d, kind: "destination" as const })) } }],
    ["a question whose requirement is another than its id says", { ensemble: { ...report, disputes: report.disputes.map((d) => ({ ...d, requirementId: "r2" })) } }],
    ["a flag of the report that the program does not have", { ensemble: { ...report, disputes: [], items: report.items.map((x) => (x.outcome === "disputed" ? { ...x, outcome: "agreed" as const, applied: NOTE } : x)), judgment: ["r1"] } }],
  ];
  for (const [what, over] of cases) {
    const c: Case = { ...open, program: stored({ ...open.program, ...over }) };
    check(`safety-r2-6: ${what}: something is open`, openQuestions(c.program).some((d) => d.status === "unreadable") && readers(claimsOf(c)).some((x) => x.status === "contested"), statuses(c));
    await neverCommits(`safety-r2-6: ${what}: and no run commits`, c);
  }
  check("safety-r2-6: a whole report has none of these", [open, lane, await formInDispute(), await planned({})].every((c) => !disputesOf(c.program).some((d) => d.status === "unreadable")));

  check("honesty-r2-4: a requirement of the objective's own list is approved", claimsOf(open).filter((c) => c.predicate === "requires").every((c) => c.source === "objective" && c.authority === "ORGANIZATION_APPROVED" && c.confidence === 1));

  // The door, and the trust engine behind it.
  const stale = { ...readers(claimsOf(open))[0], status: "contested" as const };
  const { fake } = opened(app());
  const settledRun = await runProgram(lane.program, { driver: fake.driver, context: {}, actor: "agent", policy: { commits: "ask", scope: "all" }, evidence: { contract: defaultContract(lane.program.workflow!), claims: [stale] }, hooks: { onEvent: () => {}, requestApproval: async () => "granted" } });
  check("a stored copy of a question that is settled since does not stop a run at the door", settledRun.error === undefined || !/Sources conflict/.test(settledRun.error), settledRun.error);
  const step = open.program.workflow!.steps.find((s) => s.requirementIds.includes("r1"))!;
  const contested = (subject: string) => stepTrust(step, open.program.workflow!, undefined, [{ ...stale, predicate: "unmapped", subject }]).decision === "stop";
  check("any contested claim about a requirement stops the step that fulfils it, and one about another does not", contested("requirement:r1") && !contested("requirement:r9"));
}

/** What the page says about who is asked is what happens: every state and every button, against the requests that the plan then sends. */
async function whoIsAsked() {
  forgetPlan();
  const several = (await inDispute()).program;
  const plain = { ...several, ensemble: undefined, planner: "heuristic" as const };
  const call = { at: 5, task: "mapFields" as const, provider: "claude", model: "c", latencyMs: 1 };
  const [a, b, c] = [["local", "a"], ["local", "b"], ["claude", "c"]].map(([provider, model]) => ({ configured: true, provider, model }));
  const rules = { configured: false, provider: "heuristic" };
  const jobs = (mapFields: typeof a | typeof rules, parseObjective: typeof a | typeof rules = c) => ({ parseObjective, mapFields, diagnose: c, composeAssistance: c });
  const servers: [string, PlannerStatus][] = [["no model", rules], ["one model", { ...c, jobs: jobs(c) }], ["two readers", { ...c, jobs: jobs(c), ensemble: [a, b] }], ["two readers, the rules for the fields", { ...c, jobs: jobs(rules), ensemble: [a, b] }], ["two readers, the rules for the objective", { ...c, jobs: jobs(c, rules), ensemble: [a, b] }], ["another model for the fields", { ...c, jobs: jobs(a) }]];
  const proposed = (await planned({ a: listing("Goods note"), b: listing("Lane") }, { text: SENTENCE })).program;
  const unread = (await planned({ a: { says: { ok: false, error: "planner timed out" } } })).program;
  const own = (await accepting({ ...(await planned({ a: listing("Goods note") }, { text: SENTENCE })) }, { a: {} })).program;
  const programs: [string, Program][] = [["several readers", several], ["the rules", plain], ["the rules, after a model was asked", { ...plain, plannerCalls: [call] }], ["one model", { ...plain, planner: "claude", plannerCalls: [call] }], ["several readers that did not answer", unread], ["readers that proposed a list", proposed], ["an accepted list", own], ["an accepted list, by the rules", { ...own, ensemble: undefined, planner: "heuristic" }]];
  // Every button that has a plan made: the program as it is then, and whether it goes by what planned it before.
  const buttons: [string, (p: Program) => Program | null, boolean][] = [
    ["a ruling, one taken back or renewed", (p) => (p === proposed ? null : p), true],
    ["Plan again", (p) => p, false],
    ["Read my objective again", toBeRead, false],
    ["Accept this list", (p) => (p.proposals ? { ...p, accepted: acceptedFrom(storedProposals(p)[0], p.objectiveText, "you") } : null), true],
  ];
  const bad: string[] = [];
  let states = 0;
  const realFetch = globalThis.fetch;
  for (const [server, plannerStatus] of servers)
    for (const [who, program] of programs)
      for (const preference of ["auto", "heuristic", "llm", "ensemble"] as const)
        for (const hasDecider of [false, true])
          for (const [button, after, again] of buttons) {
            const then = after(program);
            if (!then) continue;
            states += 1;
            const now = { plannerStatus, preference, hasDecider };
            const sent = new Set<string>();
            globalThis.fetch = (async (_url: unknown, init: RequestInit) => {
              const body = JSON.parse(String(init.body)) as { task: "parseObjective"; member?: string };
              const job = plannerStatus.jobs?.[body.task] ?? plannerStatus;
              if (body.member) sent.add(body.member.replace("/", " · "));
              else if (job.configured) sent.add(`${job.provider} · ${job.model}`);
              return new Response(JSON.stringify({ error: "planner not configured" }), { status: 503 });
            }) as typeof fetch;
            const told = async () => (sent.add("Jev"), null);
            const decider = hasDecider ? ({ name: "Jev", lastError: null, chooseField: told, chooseControl: told, assessCommits: told, chooseMapping: told, assessJudgment: told } as unknown as Decider) : undefined;
            const { kind, status } = planningFor(then, now, again);
            await planProgram({ planner: createPlanner(kind, status, { decider }), objectiveText: then.objectiveText, appName: "App", states: app(), graph: createGraph("g"), startUrl: "/app", decider, accepted: storedReading(then), earlier: earlierReading(then) });
            const says = button === "Accept this list" ? asksOnAccepting(program, then.accepted!, now, "Jev") : again ? asksAgain(then, now, "Jev") : asksForNewPlan(then, now, "Jev")!;
            if (!same([...says].sort(), [...sent].sort())) bad.push(`${server}, ${who}, ${preference}, ${button}: says ${says} and asks ${[...sent]}`);
            if (preference === "heuristic" && [...sent].some((x) => x !== "Jev")) bad.push(`${server}, ${who}: asks under Heuristic only`);
          }
  globalThis.fetch = realFetch;
  check(`34, rules-r2-5, honesty-r2-1: in ${states} states of server, settings, program and button the page names exactly whom the plan then asks`, bad.length === 0 && states > 900, bad.slice(0, 6).join(" | "));
  const two = { plannerStatus: servers[2][1], preference: "auto" as const, hasDecider: true };
  const wording = (program: Program | null, text: string, over: object = {}) => asksForWording(program, text, { ...two, ...over }, "Jev");
  check("34: beside the buttons that plan for a wording: the same wording asks where requirements go, another one and a first plan ask all, a sentence only its readers, and one planner has no such line", same([wording(several, TEXT), wording(own, SENTENCE), wording(own, "Another sentence."), wording(null, TEXT), wording(null, SENTENCE), wording(several, TEXT, { preference: "heuristic" }), wording(null, TEXT, { plannerStatus: servers[1][1] })], [["local · a", "local · b", "Jev"], ["local · a", "local · b", "Jev"], ["local · a", "local · b"], ["local · a", "local · b", "Jev"], ["local · a", "local · b"], null, null]), JSON.stringify([wording(several, TEXT), wording(own, SENTENCE), wording(own, "Another sentence."), wording(null, TEXT), wording(null, SENTENCE)]));
  check("while nobody knows which models the server has, no name is given", asksForNewPlan(several, { plannerStatus: null, preference: "auto", hasDecider: true }, "Jev") === null);
}

/** No page says that nothing is open while a run would stop, or that something is while it would not (point 34). */
async function saidAndDone() {
  const open = await inDispute();
  const lane = await ruled(open, "mapping:r1", LANE);
  const mine = await ruled(open, "mapping:r1", null);
  const form = await formInDispute();
  const [l, m] = [storedRulings(lane.program)[0], storedRulings(mine.program)[0]];
  const accepted = await accepting(await planned({ a: listing("Goods note") }, { text: SENTENCE }), { a: {} });
  const of = (c: Case, over: Partial<Program>): Case => ({ ...c, program: stored({ ...c.program, ...over }) });
  const report = open.program.ensemble!;
  const cases: [string, Case][] = [
    ["no question", await planned({})], ["a question", open], ["ruled for a field", lane], ["taken on", mine], ["a question about the form", form],
    ["a ruling from a file", of(lane, { rulings: [{ ...l, imported: true }] })], ["taken on in a file", of(mine, { rulings: [{ ...m, imported: true }] })],
    ["a ruling that is not on record", of(lane, { rulings: [] })], ["a ruling that cannot be read", of(lane, { rulings: [{ itemId: "mapping:r1" }] as never })], ["a ruling the plan does not follow", of(await planned({}), { rulings: [l] })],
    ["a ruling about words that are gone", of(lane, { rulings: [l, { ...m, about: "Else" }] })], ["a flag about words that are gone", of(lane, { flagged: [{ text: "Else", by: ["x"], at: 1 }] })],
    ["a question that cannot be read", of(open, { ensemble: { ...report, disputes: [{}] as never } })], ["a report that contradicts itself", of(open, { ensemble: { ...report, disputes: [], items: [] } })], ["no report", of(open, { ensemble: undefined })],
    ["a report about another plan", of(lane, { workflow: { ...lane.program.workflow!, id: "else" } })], ["a proposed list", await planned({ a: listing("Goods note") }, { text: SENTENCE })], ["an accepted list", accepted], ["a list accepted in a file", of(accepted, { accepted: { ...accepted.program.accepted!, imported: true } })],
  ];
  const wrong: string[] = [];
  for (const [what, c] of cases) {
    const line = readingLine(c.program);
    const isOpen = openQuestions(c.program).length > 0;
    const words = `${line?.text ?? ""} ${line?.counts ?? ""}`;
    const stops = c.program.workflow!.steps.length === 0 || (await run(c, "whole run")).clicked.length === 0 || !(await run(c, "whole run")).clicked.includes("Create order");
    // What a person took on is asked of the person in the run, so the run without one stops there by the judgment rule.
    const asksPerson = c.program.parsed!.requirements.some((r) => r.judgment) && !isOpen;
    if (isOpen !== (line?.open ?? 0) > 0) wrong.push(`${what}: ${isOpen ? "open" : "nothing open"}, and the line says ${words}`);
    if (isOpen && /Nothing needs your ruling/.test(words)) wrong.push(`${what}: open, and the line says ${words}`);
    if (isOpen !== stops && !asksPerson) wrong.push(`${what}: ${isOpen ? "open" : "nothing open"}, and a run ${stops ? "stops" : "goes through"}`);
  }
  check("34, honesty-r2-3: in every state what the page says is open is what stops a run", wrong.length === 0, wrong.join(" | "));
}

/** When a ruling can take effect, and who is asked. */
async function whenToRule() {
  const c = await planned({ a: { maps: [map("r1", "textbox:lane")] }, b: {} });
  const program = { ...c.program };
  const server = (...models: string[]): PlannerStatus => ({ configured: false, provider: "heuristic", ensemble: models.map((model) => ({ configured: true, provider: "local", model })) });
  const now = (plannerStatus: PlannerStatus | null, preference: ReadersNow["preference"] = "auto", hasDecider = false): ReadersNow => ({ plannerStatus, preference, hasDecider });
  forgetPlan();
  check("rules-4, honesty-4: while the server's models are not known nobody can rule after a reload", /does not know yet/.test(whyNoRuling(program, now(null)) ?? ""));
  check("with every reader there it can, and they are named", whyNoRuling(program, now(server("a", "b"))) === null && same(asksAgain(program, now(server("a", "b")), "Jev"), ["local · a", "local · b"]));
  check("rules-5: not when a reader is gone, when the ensemble is off, or when Settings say that only the rules plan", [now(server("b")), now(server()), now(server("a", "b"), "heuristic")].every((n) => /local · a.* cannot be asked again/.test(whyNoRuling(program, n) ?? "")), String(whyNoRuling(program, now(server("b")))));
  check("honesty-4: the decision model is named only when it can be asked", same(asksAgain(program, now(server("a", "b"), "auto", true), "Jev"), ["local · a", "local · b", "Jev"]) && same(asksAgain(program, now(server(), "heuristic"), "Jev"), []));
  const withDecider = { ...program, ensemble: { ...program.ensemble!, members: [...program.ensemble!.members, { id: "decision", kind: "decision" as const, jobs: { mapFields: { status: "answered" as const } } }] } };
  check("and when it read for this plan it has to be there", whyNoRuling(withDecider, now(server("a", "b"))) !== null && whyNoRuling(withDecider, now(server("a", "b"), "auto", true)) === null);
  const rulesOnly = (await planned({})).program;
  check("the rules can always read again", whyNoRuling(rulesOnly, now(server(), "heuristic")) === null);
  keepPlan(program.id, c.plan);
  check("with the last plan on the page nobody is asked, whoever is there", whyNoRuling(program, now(null)) === null && asksAgain(program, now(null), null) === "nobody");
  check("the last plan is that of this program, this objective and this workflow", lastPlanOf(program) === c.plan && lastPlanOf({ ...program, id: "q" }) === undefined && lastPlanOf({ ...program, objectiveText: "Else" }) === undefined && lastPlanOf({ ...program, workflow: { ...program.workflow!, id: "x" } }) === undefined);
  check("a demonstrated plan is not replaced by a ruling", /was demonstrated/.test(whyNoRuling({ ...program, workflow: { ...program.workflow!, origin: "demonstration" } }, now(server("a", "b"))) ?? ""));
  forgetPlan();
}

/** Nothing in the product runs a workflow but through the door that reads what is open. */
function oneDoor() {
  const files = (dir: string): string[] => readdirSync(dir, { withFileTypes: true }).flatMap((f) => (f.isDirectory() ? files(join(dir, f.name)) : /\.tsx?$/.test(f.name) ? [join(dir, f.name)] : []));
  const root = join(__dirname, "..");
  const found = [...files(join(root, "components")), ...files(join(root, "app")), ...files(join(root, "lib"))].map((f) => [f.slice(root.length + 1), readFileSync(f, "utf8")] as const);
  const own = new Set(["lib/synforma/engine/runner.ts", "lib/synforma/engine/run-program.ts"]);
  check("rules-2, safety-2: nothing but the one door calls the runner", same(found.filter(([f, text]) => !own.has(f) && /\brunWorkflow\b/.test(text)).map(([f]) => f), []), found.filter(([f, text]) => !own.has(f) && /\brunWorkflow\b/.test(text)).map(([f]) => f).join());
  const callers = found.filter(([f, text]) => !own.has(f) && /\brunProgram\(/.test(text)).map(([f]) => f).sort();
  check("and every kind of run goes through it", same(callers, ["app/dev/engine/page.tsx", "components/demo/session/use-act-run.ts", "components/demo/session/use-synthetic-runs.ts", "components/employee/guide/use-assist.ts", "components/employee/guide/use-get-it-done.ts"]), callers.join());
  // Everything that stores a decision of the person and has a plan made of it asks first whether that can be done.
  const session = found.find(([f]) => f === "components/demo/session/use-discovery.ts")![1];
  const deciding = session.split("React.useCallback(").filter((part) => /\bplanFor\(prog\.id/.test(part));
  check("B7: a ruling given, taken back or renewed is stored only when its plan can be made", deciding.length === 3 && deciding.every((part) => /canPlan\(prog\)/.test(part.slice(0, part.indexOf("patchProgram("))) || /!canPlan\(prog\)\) return false/.test(part)), String(deciding.length));
  check("no caller sets the evidence of the door aside", !found.some(([f, text]) => !own.has(f) && /\btrust:\s*(?:undefined|\{\s*(?:contract|claims))/.test(text)));
}

// ─────────────── 6 Counts and labels ───────────────

async function counts() {
  const c = await planned({ a: { maps: [map("r1", "textbox:lane")] }, b: { says: { ok: false, error: "planner timed out" } } });
  const n = readerCounts(storedReport(c.program)!);
  const { items, members, budget } = c.plan.report!;
  check("5 readers: who answered, who failed", same([n.readers.length, n.answered, n.failed], [5, 4, 1]) && same(n.readers.map((r) => r.name), ["the rules", "the rules by field names", "the rules by offered options", "local · a", "local · b"]) && n.readers[4].jobs.mapFields?.reason === "planner timed out");
  check("5 items by kind add up to the table", n.items === items.length && n.kinds.reduce((a, k) => a + k.items, 0) === items.length && n.kinds.every((k) => k.items === Object.values(k.outcomes).reduce((a, x) => a + x, 0)) && Object.values(n.outcomes).reduce((a, x) => a + x, 0) === items.length);
  check("5 a reader's items and those that counted", n.readers.every((r) => r.items === items.filter((x) => x.answers.some((a) => a.member === r.id)).length && r.counted === items.filter((x) => x.answers.some((a) => a.member === r.id && a.counted)).length) && n.readers[3].items > 0 && n.readers[4].items === 0);
  const unsure = readerCounts(storedReport((await planned({ a: { maps: [map("r1", "textbox:lane", "o1", 0.2)] } })).program)!).readers[3];
  check("5 an answer that decided nothing is an item and not counted", unsure.items === 1 && unsure.counted === 0, JSON.stringify(unsure));
  const b = members[4].jobs;
  check("5 time and tokens are sums of what was reported, and null where nothing was", n.readers[0].tokens === null && n.readers[0].latencyMs === null && n.readers[4].tokens === b.parseObjective!.tokens! + b.mapFields!.tokens! && same(n.budget, budget));
  check("5 disputes, rulings", n.disputes === 1 && n.ruled === 0 && readerCounts((await ruled(c, "mapping:r1", LANE)).plan.report!).ruled === 1);
  check("5 without a readable budget there is none", !("budget" in readerCounts({ ...c.plan.report!, budget: undefined })));
  const line = readingSummary(c.plan.report!);
  check("5 one line for the log, in counts, with who gave no answer and why", line === `4 readers answered: ${items.length} items, ${items.filter((x) => x.outcome === "agreed").length} agreed; 1 dispute needs a person's ruling; no usable answer in at least one job from local · b (planner timed out)`, line);
  check("5 and without a dispute it says so", /; no dispute is open$/.test(readingSummary((await planned({})).plan.report!)) && /; no dispute is open; 1 ruling applied$/.test(readingSummary((await ruled(await inDispute(), "mapping:r1", LANE)).plan.report!)));
  check("5 a reader whose entry is missing still has a name", readerName("model:x/y/z") === "x/y/z" && readerName("decision") === "the decision model");

  check("5 a plan of several readers is labelled with how many of them placed or set anything", plannerLabelFor("ensemble", null, c.program) === "Ensemble planner · 3 readers");
  check("honesty-3: before a plan the decision model is counted among those who would read", plannerLabelFor("ensemble", { configured: false, provider: "heuristic" }, null, true) === "Ensemble planner · 4 readers" && plannerLabelFor("ensemble", { configured: false, provider: "heuristic" }, null) === "Ensemble planner · 3 readers");
  check("5 one that came out as the rules' own says so", plannerLabelFor("heuristic", null, { ...c.program, planner: "heuristic" }) === "Heuristic planner — the other readers changed nothing");
  check("5 a report that cannot be read gives no number", plannerLabelFor("ensemble", { configured: true, provider: "claude" }, { ...c.program, ensemble: 3 as never }) === "Ensemble planner");

  // Several mapping calls for one plan, and the version a ruling makes.
  const call = (at: number, over: Partial<PlannerCallRecord> = {}): PlannerCallRecord => ({ at, task: "mapFields", provider: "local", model: "a", latencyMs: 1, ...over });
  const first = versionWorkflow(c.plan.workflow, undefined, "ensemble", "rediscovered");
  const versions = (...at: number[]) => (w: typeof first) => ({ ...w, changelog: w.changelog!.map((v, i) => ({ ...v, at: at[i] })) });
  const byRuling = versionWorkflow(first, first, "ensemble", "ruling:said");
  const inFull = versionWorkflow(first, first, "ensemble", "ruling:asked");
  const whyOf = (how: Replanned) => versionWorkflow(first, first, "ensemble", how).changelog!.at(-1)!.reason;
  check("honesty-11: the changelog says whether a ruling was given or taken back, and who was asked", same((["ruling:rules", "taken-back:said", "taken-back:asked", "taken-back:rules"] as const).map(whyOf), ["Planned again after a person ruled; the rules read again and no model was asked", "Planned again after a person took a ruling back; no reader was asked again", "Planned again after a person took a ruling back; the readers were asked again", "Planned again after a person took a ruling back; the rules read again and no model was asked"]));
  check("5 the changelog says why there is another version", same([first, byRuling, inFull].map((w) => [w.version, w.changelog!.at(-1)!.source]), [["1.0", "discovery"], ["1.1", "ruling"], ["1.1", "re-plan"]]) && /no reader was asked again/.test(byRuling.changelog!.at(-1)!.reason) && /were asked again/.test(inFull.changelog!.at(-1)!.reason));
  const calls = [call(5), call(5, { model: "b", fallbackReason: "x" }), call(6, { task: "parseObjective" })];
  const withCalls = (workflow: typeof first, plannerCalls = calls) => ({ ...c.program, workflow, plannerCalls });
  check("5 every mapping call of the plan is found", mappingCalls(withCalls(versions(10)(first))).map((x) => x.model).join() === "a,b");
  check("5 the one that speaks for them was answered, whichever came last", mappingCall(withCalls(versions(10)(first)))?.model === "a" && mappingCall(withCalls(versions(10)(first), [calls[1]]))?.model === "b" && mappingCall(withCalls(versions(10)(first), [])) === undefined);
  check("5 after a ruling the plan still rests on them; after a plan in full it does not", mappingCalls(withCalls(versions(10, 20)(byRuling))).length === 2 && mappingCalls(withCalls(versions(10, 20)(inFull))).length === 0);
}

(async () => {
  for (const part of [planning, storing, claims, runs, whatIsOpen, byTheirWords, whoseList, contradictions, whenToRule, whoIsAsked, saidAndDone, oneDoor, counts]) await part();
  console.log(failed ? `\n${failed} check(s) failed` : "\nAll checks passed");
  process.exit(failed ? 1 : 0);
})();
