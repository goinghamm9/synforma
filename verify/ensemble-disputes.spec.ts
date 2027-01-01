/**
 * What becomes of a plan of several readers (no browser, no key, no network). Run from synforma/:
 *   npx tsx verify/ensemble-disputes.spec.ts
 * Verifies: a program is planned with an ensemble and planned again after a ruling without asking anyone; the decision
 * model is one of the readers and asked once; the judgment flags of the report are in the program's requirements; a stored
 * report and stored rulings of a wrong shape are ignored; each open question is a contested claim, and a person's ruling a
 * validated one; what readers disagree about stops a whole run, a single step, Get It Done and a simulation at its step,
 * and a question about the form stops them at the first; the counts of the Readers table; how a plan is labelled.
 */
import { plannerLabelFor, versionWorkflow } from "../components/demo/session/helpers";
import { mergeClaimValidation } from "../components/trust/use-trust-layer";
import type { Decider } from "../lib/synforma/decisions/types";
import { claimsForRun, disputesOf, DISPUTE_REASON, readerName, rulingOn, rulingsThatNoLongerFit, rulingsToPlanWith, storedReport, storedRulings, trustWhereReadersDisagree, withRuling } from "../lib/synforma/engine/disputes";
import { claimsFromProgram, validateClaim } from "../lib/synforma/engine/evidence";
import type { DiscoveredState } from "../lib/synforma/engine/explorer";
import { mappingCall, mappingCalls, readerCounts, readingSummary } from "../lib/synforma/engine/model-activity";
import { decisionsIn, planAgain, planProgram, type PlannedProgram } from "../lib/synforma/engine/plan-program";
import { runWorkflow, type RunPolicy } from "../lib/synforma/engine/runner";
import { defaultContract, stepTrust } from "../lib/synforma/engine/trust";
import { PERSONAS } from "../lib/synforma/engine/synthetic";
import { EnsemblePlanner, type EnsembleReport, type MemberReply } from "../lib/synforma/ensemble";
import { valuesOf } from "../lib/synforma/ensemble/report";
import { createGraph } from "../lib/synforma/graph/work-graph";
import { HeuristicPlanner } from "../lib/synforma/planner/heuristic";
import type { Claim, PageModel, ParsedObjective, PlannerCallRecord, Program, RunActor, SemanticElement, StoredRuling } from "../lib/synforma/types";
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
  stored({ id: "p", title: "t", objectiveText: plan.objectiveText, application: { name: "App", baseUrl: "/app" }, parsed: plan.parsed, workflow: plan.workflow, graphId: "g", status: "active", planner: "ensemble", ensemble: plan.report, rulings, createdAt: 1, updatedAt: 2, ...over }) as Program;

async function planned(models: Record<string, Model>, { states = app(), text = TEXT, decider, rulings }: { states?: DiscoveredState[]; text?: string; decider?: Decider; rulings?: StoredRuling[] } = {}): Promise<Case> {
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
  const plan = await planProgram({ planner, objectiveText: text, appName: "App", states, graph: createGraph("g"), startUrl: "/app", decider, rulings });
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
const readers = (claims: Claim[]) => claims.filter((c) => /_(disputed|ruled)$/.test(c.predicate));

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
  check("1 taken back, the plan, the requirements and the report are the first ones again", same(back.plan.workflow.steps, open.plan.workflow.steps) && same(back.plan.parsed, open.plan.parsed) && same(back.plan.report, open.plan.report) && back.asked.length === 4);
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
  const said = (answer: string, over: object = {}, counted = true) => ({ id: "mapping:r2", kind: "mapping", subject: "r2", outcome: "disputed", answers: [{ member: "decision", answer, confidence: 0.9, counted }], ...over });
  const inPlan = [{ itemId: "mapping:r2", inForce: LANE }];
  check("1 in a dispute it marks the plan only where the plan is what it said", ofDecider([said(LANE)], inPlan).mappings.length === 1 && ofDecider([said(NOTE)], inPlan).mappings.length === 0 && ofDecider([said(LANE)]).mappings.length === 0);
  check("1 and not with an answer that did not count", ofDecider([said(LANE, { applied: LANE }, false)]).mappings.length === 0);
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
  check("1 after the objective changed, a ruling about other words is not applied, though id and options are the same", targetOf(edited, "r1") === "textbox:goods-note" && edited.plan.report?.disputes.length === 1 && edited.plan.report.rulingsApplied.length === 0 && same(rulingsThatNoLongerFit(edited.program).map((r) => r.about), ["Goods note"]), JSON.stringify(edited.plan.report?.disputes));
}

// ─────────────── 2 What is stored ───────────────

async function storing() {
  const open = await inDispute();
  const report = open.program.ensemble!;
  check("2 a report survives being stored, value for value", valuesOf(storedReport(open.program)) === valuesOf(report));
  check("2 none, or none that could be one, is none", [undefined, null, 7, "x", [], {}, { members: 3 }, { items: [{ id: 1 }], disputes: "no" }].every((ensemble) => storedReport({ ensemble: ensemble as never }) === undefined));
  const broken = { ...report, members: [null, ...report.members, { id: "" }], items: [{ id: "mapping:r9" }, ...report.items], rulingsApplied: [1, "a"], judgment: "r1", budget: { calls: -1 } } as unknown as EnsembleReport;
  const read = storedReport({ ensemble: broken })!;
  check("2 an entry that does not fit is left out and costs no other", valuesOf([read.members, read.items, read.disputes]) === valuesOf([report.members, report.items, report.disputes]) && same(read.rulingsApplied, ["a"]) && read.judgment.length === 0 && read.budget === undefined);
  check("2 a dispute stays open when the rest of the report cannot be read", disputesOf({ ...open.program, ensemble: { disputes: report.disputes } as never }).length === 1);
  const good: StoredRuling = { itemId: "mapping:r1", answer: LANE, among: [NOTE, LANE], by: "you", at: 1, about: "Goods note" };
  check("2 rulings are read one by one", same(storedRulings({ rulings: [good, null, { ...good, at: "1" }, { ...good, among: null }, { ...good, about: undefined }, { ...good, answer: undefined }, { ...good, by: "" }] as never }), [good]) && ["x", null, 3, {}].every((rulings) => storedRulings({ rulings: rulings as never }).length === 0));
  check("2 what reaches the planner is the core's ruling and no more", same(rulingsToPlanWith([{ ...good, label: "Lane" }], open.program), [{ itemId: "mapping:r1", answer: LANE, among: [NOTE, LANE], by: "you", at: 1 }]));

  const made = rulingOn(open.program, "mapping:r1", LANE, "Ada", 5);
  check("2 a ruling keeps what was on offer, the words it was about and the words that were chosen", same(made, { itemId: "mapping:r1", answer: LANE, among: [NOTE, LANE], by: "Ada", at: 5, about: "Goods note", label: "Lane on Goods" }), JSON.stringify(made));
  check("2 only what is on offer can be ruled, and only where something is open", [["mapping:r1", PIECES], ["mapping:r2", PIECES], ["mapping:r2", null], ["destination", null]].every(([item, answer]) => rulingOn(open.program, item!, answer, "you") === null) && rulingOn({ ...open.program, ensemble: undefined }, "mapping:r1", LANE, "you") === null);
  const form = await formInDispute();
  check("2 'none of these' is no answer to which form is meant", rulingOn(form.program, "destination", null, "you") === null && rulingOn(form.program, "destination", form.plan.report!.disputes[0].options[1].answer, "you")?.about === TEXT);
  const crm = loadDiscovered("crm");
  const elsewhere = await planned({}, { states: crm.states, text: crm.objective });
  const [view] = disputesOf(elsewhere.program);
  check("2 an option on another form is listed and cannot be ruled", view.options.length === 2 && view.options.some((o) => o.elsewhere && o.label === "Status on Leads" && rulingOn(elsewhere.program, view.itemId, o.answer, "you") === null), JSON.stringify(view));
  check("2 and its claim says that it is on another form", /"Status on Leads", on another form \(the rules by field names\)/.test(readers(claimsOf(elsewhere))[0].statement));
  const second = withRuling(withRuling([{ ...good, itemId: "mapping:r2" }], good), { ...good, answer: null, at: 2 });
  check("2 one ruling an item", same(second.map((r) => [r.itemId, r.answer]), [["mapping:r2", LANE], ["mapping:r1", null]]));
}

// ─────────────── 3 Claims ───────────────

async function claims() {
  const open = await inDispute();
  const [claim, ...more] = readers(claimsOf(open));
  check("3 a dispute is one contested claim about its requirement", more.length === 0 && claim.subject === "requirement:r1" && claim.predicate === "placement_disputed" && claim.status === "contested" && claim.reason === DISPUTE_REASON);
  check("3 it names every option with the readers behind it", claim.statement === 'Readers disagree about where requirement 1 (Goods note) goes: "Goods note on Goods" (the rules, local · b); "Lane on Goods" (local · a).', claim.statement);
  const [view] = disputesOf(open.program);
  check("3 options come by label, whoever is behind them, with what the plan does now", same(view.options.map((o) => [o.label, o.readers.length, o.asPlanned]), [["Goods note on Goods", 2, true], ["Lane on Goods", 1, false]]) && view.status === "open" && view.requirement?.number === "1");
  const crowd = await planned({ a: { maps: [map("r1", "textbox:lane")] }, b: { maps: [map("r1", "textbox:lane")] }, c: { maps: [map("r1", "textbox:lane")] } });
  check("3 also when more readers are behind a later one", same(disputesOf(crowd.program)[0].options.map((o) => [o.label, o.readers.length]), [["Goods note on Goods", 1], ["Lane on Goods", 3]]));
  check("3 a model's own words are in no claim", !JSON.stringify(claimsOf(open)).includes("my own words"));

  const lane = await ruled(open, "mapping:r1", LANE, 77);
  const [settled, ...others] = readers(claimsOf(lane));
  check("3 a ruling the plan follows is a claim the person validated, with the time", others.length === 0 && settled.predicate === "placement_ruled" && settled.status === "validated" && settled.validatedBy === "you" && settled.validatedAt === 77 && settled.source === "human_confirmation" && /Requirement 1 \(Goods note\) goes into "Lane on Goods"/.test(settled.statement), JSON.stringify(settled));
  const mine = readers(claimsOf(await ruled(open, "mapping:r1", null)))[0];
  check("3 'I do this myself' too", mine.status === "validated" && /is done by a person/.test(mine.statement));
  check("3 a ruling that was taken back opens the question before the plan is made again", readers(claimsOf(lane, { ...lane.program, rulings: [] }))[0].status === "contested" && disputesOf({ ...lane.program, rulings: [] })[0].status === "unfounded");
  check("3 and so does one that says something else than the plan", disputesOf({ ...lane.program, rulings: [{ ...lane.program.rulings![0], answer: NOTE }] })[0].status === "unfounded" && disputesOf({ ...lane.program, rulings: [{ ...lane.program.rulings![0], about: "Other words" }] })[0].status === "unfounded");
  check("3 a ruling given and not planned yet leaves it open, and is not called unfit", ((p) => disputesOf(p)[0].status === "open" && disputesOf(p)[0].ruling?.answer === LANE && rulingsThatNoLongerFit(p).length === 0)({ ...open.program, rulings: lane.program.rulings }));

  const again = { ...lane.program.rulings![0], answer: NOTE, label: "Goods note on Goods", at: 900 };
  check("3 of two rulings on record the newer one counts, in whatever order", [[again, lane.program.rulings![0]], [lane.program.rulings![0], again]].every((rulings) => disputesOf({ ...open.program, rulings })[0].ruling?.at === 900));
  const others1 = { ...open.program, rulings: [{ ...again, among: [NOTE, LANE, PIECES] }] };
  check("3 one among other options answers nothing, and is named as unfit", disputesOf(others1)[0].ruling === undefined && rulingsThatNoLongerFit(others1).length === 1);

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
  const plain = { ...open.program, ensemble: undefined, rulings: undefined };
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
/** The policies are those of use-act-run, use-assist, use-get-it-done and use-synthetic-runs, with the trust each of them gets or would get. */
async function run(c: Case, kind: Kind, gated = true) {
  const { fake, entered } = opened(c.states);
  const { workflow, parsed } = c.program;
  const trust = gated ? trustWhereReadersDisagree(c.program) : undefined;
  const filling = workflow!.steps.find((s) => s.requirementIds.includes("r1"))!;
  const as: Record<Kind, { actor: RunActor; policy: RunPolicy }> = {
    "whole run": { actor: "agent", policy: { commits: "ask", scope: "all", trust: gated ? { contract: defaultContract(workflow!), claims: claimsForRun(c.program, claimsOf(c)) } : undefined } },
    "single step": { actor: "human", policy: { commits: "ask", scope: "all", steps: [filling.id], trust } },
    "Get It Done": { actor: "human", policy: { commits: "ask", scope: "routine", steps: workflow!.steps.map((s) => s.id), trust } },
    simulation: { actor: "synthetic", policy: { commits: "auto", scope: "all", trust } },
  };
  if (kind === "single step") fake.page = stored(c.states.find((s) => s.screenNodeId === filling.screenId)!.page);
  const events: { type: string; data?: Record<string, unknown>; stepId?: string }[] = [];
  const result = await runWorkflow({ driver: fake.driver, workflow: workflow!, requirements: parsed!.requirements, context: {}, ...as[kind], ...(kind === "simulation" && { capabilities: PERSONAS[0].capabilities }), hooks: { onEvent: (type, data, stepId) => void events.push({ type, data, stepId }), requestApproval: async () => "granted" } });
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
  check("4 and of one requirement only its own step", trusts(open, claimsOf(open)).filter(Boolean).length === 1);

  // The rules can take an option from a requirement's words on a step that does not fulfil it.
  const step = open.program.workflow!.steps.at(-1)!;
  const [claim] = readers(claimsOf(open));
  const stops = (action: object, c = claim) => stepTrust({ ...step, requirementIds: [], actions: [{ kind: "select", label: "x", ...action }] }, open.program.workflow!, undefined, [c]).decision === "stop";
  check("4 a step that enters something for the requirement elsewhere is stopped as well", stops({ value: "{{req:r1}}" }) && stops({ value: "{{req:r1:date}}" }) && stops({ value: "Red", label: "Paint ← requirement 1 (Red)" }) && stops({ value: "true", label: "Paint ← requirement 1" }));
  check("4 another requirement's is not, and no other contested claim reaches that far", !stops({ value: "{{req:r11}}", label: "Paint ← requirement 11" }) && !stops({ label: "Paint ← requirement 11 (Red)" }) && !stops({ value: "{{req:r1}}" }, { ...claim, predicate: "unmapped" }));
}

// ─────────────── 5 Counts and labels ───────────────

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

  check("5 a plan of several readers is labelled with how many answered", plannerLabelFor("ensemble", null, c.program) === "Ensemble planner · 4 readers");
  check("5 one that came out as the rules' own says so", plannerLabelFor("heuristic", null, { ...c.program, planner: "heuristic" }) === "Heuristic planner — the other readers changed nothing");
  check("5 a report that cannot be read gives no number", plannerLabelFor("ensemble", { configured: true, provider: "claude" }, { ...c.program, ensemble: 3 as never }) === "Ensemble planner");

  // Several mapping calls for one plan, and the version a ruling makes.
  const call = (at: number, over: Partial<PlannerCallRecord> = {}): PlannerCallRecord => ({ at, task: "mapFields", provider: "local", model: "a", latencyMs: 1, ...over });
  const first = versionWorkflow(c.plan.workflow, undefined, "ensemble", "rediscovered");
  const versions = (...at: number[]) => (w: typeof first) => ({ ...w, changelog: w.changelog!.map((v, i) => ({ ...v, at: at[i] })) });
  const byRuling = versionWorkflow(first, first, "ensemble", "ruling");
  const inFull = versionWorkflow(first, first, "ensemble", "ruling-in-full");
  check("5 the changelog says why there is another version", same([first, byRuling, inFull].map((w) => [w.version, w.changelog!.at(-1)!.source]), [["1.0", "discovery"], ["1.1", "ruling"], ["1.1", "re-plan"]]) && /no reader was asked again/.test(byRuling.changelog!.at(-1)!.reason) && /were asked again/.test(inFull.changelog!.at(-1)!.reason));
  const calls = [call(5), call(5, { model: "b", fallbackReason: "x" }), call(6, { task: "parseObjective" })];
  const withCalls = (workflow: typeof first, plannerCalls = calls) => ({ ...c.program, workflow, plannerCalls });
  check("5 every mapping call of the plan is found", mappingCalls(withCalls(versions(10)(first))).map((x) => x.model).join() === "a,b");
  check("5 the one that speaks for them was answered, whichever came last", mappingCall(withCalls(versions(10)(first)))?.model === "a" && mappingCall(withCalls(versions(10)(first), [calls[1]]))?.model === "b" && mappingCall(withCalls(versions(10)(first), [])) === undefined);
  check("5 after a ruling the plan still rests on them; after a plan in full it does not", mappingCalls(withCalls(versions(10, 20)(byRuling))).length === 2 && mappingCalls(withCalls(versions(10, 20)(inFull))).length === 0);
}

(async () => {
  for (const part of [planning, storing, claims, runs, counts]) await part();
  console.log(failed ? `\n${failed} check(s) failed` : "\nAll checks passed");
  process.exit(failed ? 1 : 0);
})();
