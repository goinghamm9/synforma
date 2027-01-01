/**
 * Remote planner guard rails (no browser, no key). Run from synforma/:
 *   npx --yes tsx@4 verify/remote-planner.spec.ts
 * Verifies, with a mocked planner API: a call that does not answer within the deadline falls back to the
 * heuristic result and records why; the model's objective reading is merged additively (heuristic requirement
 * list kept, titles and judgment taken, model requirements used only when the heuristic found none); a model
 * field mapping fills a gap but never overrides a confident heuristic mapping; a model step mode can lower a
 * step's automation but never raise it above the mode the rules give without the model, neither directly nor by moving
 * a judgment requirement to another step; what the rules plan with (target behaviour, object and entry hints) stays
 * the rules' own unless they found no requirement list, and their constraints stay, so that no reading of a model
 * changes the form a plan ends on or the button that commits; every call leaves one record with its model,
 * tokens and latency, or the reason for the fallback, and never any text of the objective.
 */
import type { DiscoveredState } from "../lib/synforma/engine/explorer";
import { createGraph } from "../lib/synforma/graph/work-graph";
import { HeuristicPlanner, requirementFieldScore } from "../lib/synforma/planner/heuristic";
import type { PlannerRequest } from "../lib/synforma/planner/protocol";
import { applyMappings, mergeParsed, RemotePlanner } from "../lib/synforma/planner/remote";
import type { PlannerWait } from "../lib/synforma/planner/types";
import type { PageModel, ParsedObjective, SemanticElement, Workflow } from "../lib/synforma/types";

let failed = 0;
function check(name: string, ok: boolean, detail = "") {
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ` — ${detail}` : ""}`);
  if (!ok) failed += 1;
}

// ── Fixtures: a two-step form the heuristic planner can turn into a workflow ──
const el = (key: string, name: string, role: SemanticElement["role"], extra: Partial<SemanticElement> = {}): SemanticElement =>
  ({ key, name, role, visible: true, path: [], ...extra }) as SemanticElement;
const pageOf = (url: string, heading: string, fields: SemanticElement[], actions: SemanticElement[]): PageModel =>
  ({ url, title: heading, heading: "New opportunity", headings: ["New opportunity", heading], landmarks: [], elements: [...fields, ...actions], fields, actions, alerts: [], dialogs: [], tables: [], definitions: [], fingerprint: heading, capturedAt: 0 }) as PageModel;
const stateOf = (id: string, url: string, heading: string, fields: SemanticElement[], actions: SemanticElement[], depth: number, parentId?: string): DiscoveredState =>
  ({ id, label: heading, route: "/app/opportunities/new", url, page: pageOf(url, heading, fields, actions), path: [], depth, parentId, revealed: {}, screenNodeId: `screen:${id}` }) as DiscoveredState;

const s1 = stateOf("s1", "/app/opportunities/new", "Step 1 of 2 · Basics", [el("f:name", "Name", "textbox", { required: true }), el("f:amount", "Amount", "textbox")], [el("a:next", "Next", "button")], 1);
const s2 = stateOf(
  "s2",
  "/app/opportunities/new?step=2",
  "Step 2 of 2 · Qualification",
  [el("f:dm", "Decision-maker", "combobox", { options: ["Select", "Helen Marsh — VP Operations", "Sam Lee — Analyst"] }), el("f:funding", "Funding stage", "combobox", { options: ["Unknown", "Requested", "Approved", "Allocated"] })],
  [el("a:back", "Back", "button"), el("a:create", "Create opportunity", "button", { commit: true } as Partial<SemanticElement>)],
  2,
  "s1",
);
const states = [s1, s2];
const objective = `I want reps to create a qualified opportunity from a lead.
1. A named decision-maker contact
2. Budget status confirmed (Approved or Allocated)
3. An amount recorded
4. Territory code noted
Success is every opportunity meeting all four.`;

type FetchInit = { body?: string; signal?: AbortSignal };
/** Replace global fetch with a planner API stand-in. `answer` may take time; an aborted signal rejects like a real fetch. */
function mockFetch(answer: (req: PlannerRequest) => { result: unknown; delayMs?: number } | null) {
  (globalThis as { fetch: unknown }).fetch = (_url: unknown, init?: FetchInit) =>
    new Promise((resolve, reject) => {
      const req = JSON.parse(init?.body ?? "{}") as PlannerRequest;
      const a = answer(req);
      if (!a) return resolve({ ok: false, status: 503, json: async () => ({ error: "planner not configured" }) });
      const timer = setTimeout(() => resolve({ ok: true, status: 200, json: async () => ({ result: a.result }) }), a.delayMs ?? 0);
      init?.signal?.addEventListener("abort", () => {
        clearTimeout(timer);
        reject(Object.assign(new Error("The operation was aborted"), { name: "AbortError" }));
      });
    });
}

(async () => {
  const heuristic = new HeuristicPlanner();
  const base = await heuristic.parseObjective({ objectiveText: objective, appName: "Test CRM" });
  check("heuristic parses four requirements", base.requirements.length === 4, String(base.requirements.length));

  // 1. Deadline: a slow planner API never stalls the demo.
  mockFetch(() => ({ result: {}, delayMs: 5_000 }));
  const slow = new RemotePlanner("claude", "/api/planner", 300);
  const waits: (PlannerWait | null)[] = [];
  slow.onWait = (wait) => waits.push(wait);
  const t0 = Date.now();
  const parsedSlow = await slow.parseObjective({ objectiveText: objective, appName: "Test CRM" });
  const elapsed = Date.now() - t0;
  check("a call past the deadline falls back to the heuristic result", parsedSlow.title === base.title && parsedSlow.requirements.length === 4, parsedSlow.title);
  check("the fallback happens at the deadline, not later", elapsed < 1_500, `${elapsed} ms`);
  check("lastError says the model did not answer in time", /no answer within/.test(slow.lastError ?? ""), slow.lastError ?? "null");

  check("the wait is announced with its deadline when the call starts and ended when it is given up", waits.length === 2 && waits[0]?.task === "parseObjective" && waits[0].kind === "claude" && waits[0].deadlineMs === 300 && waits[0].since >= t0 && waits[1] === null, JSON.stringify(waits));

  // 2. Merge: the model's reading is additive.
  const llmParsed = (over: Partial<ParsedObjective>): ParsedObjective => ({
    title: "Create a qualified opportunity",
    population: "Sales representatives",
    targetBehavior: "Create a qualified opportunity from an inbound lead",
    requirements: [],
    policyConstraints: ["Never skip qualification"],
    successDefinition: "Every opportunity meets all four requirements",
    objectHints: ["opportunity"],
    entryHints: ["lead"],
    confidence: 0.9,
    ...over,
  });
  const mismatch = mergeParsed(base, llmParsed({ requirements: base.requirements.slice(0, 2) }));
  check("a model list of a different length is ignored; the heuristic list stays", mismatch.requirements.length === 4 && mismatch.requirements[0].text === base.requirements[0].text);
  check("title and population come from the model, and its constraint is added", mismatch.title === "Create a qualified opportunity" && mismatch.population === "Sales representatives" && mismatch.policyConstraints.join() === [...base.policyConstraints, "Never skip qualification"].join());
  const sameCount = mergeParsed(base, llmParsed({ requirements: base.requirements.map((r, i) => ({ ...r, text: `model wording ${i}`, judgment: i === 2, expectation: { fieldHint: "model hint" } })) }));
  check("same-length list: wording and expectations stay the heuristic's", sameCount.requirements[2].text === base.requirements[2].text && sameCount.requirements[2].expectation?.fieldHint === base.requirements[2].expectation?.fieldHint);
  check("same-length list: the model can add a judgment flag, never remove one", sameCount.requirements[2].judgment === true && sameCount.requirements[0].judgment === base.requirements[0].judgment);
  const prose = await heuristic.parseObjective({ objectiveText: "I want reps to open a deal for every inbound lead.", appName: "Test CRM" });
  const fromModel = mergeParsed(prose, llmParsed({ requirements: [{ id: "r1", text: "A named decision-maker contact", kind: "field", keywords: [], judgment: true, expectation: { fieldHint: "Decision-maker" } }] }));
  check("when the heuristic found no requirements, the model's are used with recomputed keywords", prose.requirements.length === 0 && fromModel.requirements.length === 1 && fromModel.requirements[0].keywords.length > 0, JSON.stringify(fromModel.requirements[0]?.keywords));

  // 2b. What the rules plan with stays the rules' own: the target behaviour, and the hints that say which form.
  check("the target behaviour stays the rules' own, whatever the model writes", mismatch.targetBehavior === base.targetBehavior && fromModel.targetBehavior === prose.targetBehavior, `${mismatch.targetBehavior} | ${fromModel.targetBehavior}`);
  const listed = await heuristic.parseObjective({ objectiveText: "I want clerks to finish the form.\n1. Budget owner", appName: "Test CRM" });
  const hinted = mergeParsed(listed, llmParsed({ requirements: listed.requirements, objectHints: ["return"], entryHints: ["customer"] }));
  check("with a list of their own the rules keep their hints, also when they have none", listed.requirements.length === 1 && listed.objectHints.length === 0 && hinted.objectHints.length === 0 && hinted.entryHints.length === 0, JSON.stringify([listed.objectHints, hinted.objectHints, hinted.entryHints]));
  check("the rules' own hints are never replaced", mismatch.objectHints.join() === base.objectHints.join() && mismatch.entryHints.join() === base.entryHints.join() && base.objectHints.length > 0);
  const bare = await heuristic.parseObjective({ objectiveText: "Make sure the team handles returned goods properly.", appName: "Test CRM" });
  const shelf = { id: "r1", text: "Shelf", kind: "field" as const, keywords: [], judgment: false };
  const read = mergeParsed(bare, llmParsed({ requirements: [shelf], objectHints: ["return"], entryHints: ["customer"] }));
  check("a model's hints count only when the rules found no list at all", bare.requirements.length === 0 && bare.objectHints.length === 0 && read.objectHints.join() === "return" && read.entryHints.join() === "customer", JSON.stringify([bare.requirements.length, read.objectHints, read.entryHints]));
  check("and a hint of the rules still comes first then", prose.objectHints.join() === "deal" && fromModel.objectHints.join() === "deal" && fromModel.entryHints.join() === "lead", JSON.stringify([fromModel.objectHints, fromModel.entryHints]));
  const constrained = await heuristic.parseObjective({ objectiveText: "I want reps to log an order note. Never share prices with the customer.\n1. Order note", appName: "Test CRM" });
  const more = mergeParsed(constrained, llmParsed({ policyConstraints: ["Be friendly", "never share prices  with the customer", " ", "Be friendly."] }));
  check("the rules' constraints stay, and a model's are added once", constrained.policyConstraints.length === 1 && more.policyConstraints.join(" | ") === `${constrained.policyConstraints[0]} | Be friendly`, more.policyConstraints.join(" | "));
  check("a model that lists no constraint takes none away", mergeParsed(constrained, llmParsed({ policyConstraints: [] })).policyConstraints.join() === constrained.policyConstraints.join());

  // 3. Mappings: the model fills gaps and never overrides a confident heuristic choice.
  const mapped = applyMappings(
    base,
    [
      { requirementId: "r2", fieldKey: "f:name", stateId: "s1", confidence: 0.95 }, // wrong: budget → Name; the heuristic is confident about Funding stage
      { requirementId: "r4", fieldKey: "f:name", stateId: "s1", confidence: 0.8 }, // gap: no field looks like "territory code"
      { requirementId: "r3", fieldKey: "f:missing", stateId: "s1", confidence: 0.9 }, // a key that does not exist
    ],
    states,
  );
  check("a confident heuristic mapping is kept over the model's", mapped.requirements[1].expectation?.fieldHint === base.requirements[1].expectation?.fieldHint, mapped.requirements[1].expectation?.fieldHint);
  check("a requirement no field matched takes the model's field", mapped.requirements[3].expectation?.fieldHint === "Name", mapped.requirements[3].expectation?.fieldHint);
  check("a mapping to an unknown field key is ignored", mapped.requirements[2].expectation?.fieldHint === base.requirements[2].expectation?.fieldHint);

  const graph = createGraph("g_test");
  const wf = await heuristic.inferWorkflow({ parsed: mapped, states, graph, startUrl: "/app" });
  const labels = wf.steps.flatMap((s) => s.actions.map((a) => a.label));
  check("the workflow maps budget to Funding stage and territory code to Name", labels.some((l) => /^Funding stage ← requirement 2/.test(l)) && labels.some((l) => /^Name ← requirement 4/.test(l)) && !labels.some((l) => /^Name ← requirement 2/.test(l)), labels.join(" | "));

  // 4. End to end through the client with a well-behaved mock.
  mockFetch((req) => (req.task === "parseObjective" ? { result: llmParsed({ requirements: base.requirements }) } : req.task === "mapFields" ? { result: { mappings: [{ requirementId: "r4", fieldKey: "f:name", stateId: "s1", confidence: 0.8, rationale: "initials go in the name" }], stepModes: [{ stateId: "s1", mode: "act", rationale: "no judgment here" }] } } : { result: {} }));
  const remote = new RemotePlanner("claude", "/api/planner", 2_000);
  const parsed = await remote.parseObjective({ objectiveText: objective, appName: "Test CRM" });
  const wf2 = await remote.inferWorkflow({ parsed, states, graph: createGraph("g_test_2"), startUrl: "/app" });
  const labels2 = wf2.steps.flatMap((s) => s.actions.map((a) => a.label));
  check("through the client: model title, heuristic requirements, mapping gap filled, no error recorded", parsed.title === "Create a qualified opportunity" && parsed.requirements.length === 4 && labels2.some((l) => /^Name ← requirement 4/.test(l)) && remote.lastError === null, remote.lastError ?? "ok");
  const s1Step = wf2.steps.find((s) => s.screenId === "screen:s1");
  check("a model step mode is applied with its rationale labelled", s1Step?.mode === "act" && /language model/.test(s1Step?.modeRationale ?? ""), s1Step?.modeRationale);

  // 4b. The model may lower a step's automation, never raise it above the rule-based mode. A list page leads to the form, so each form state has its own step.
  const list = { ...stateOf("s0", "/app/opportunities", "Opportunities", [], [el("a:new", "New opportunity", "link")], 0), route: "/app/opportunities" };
  const basics = { ...s1, parentId: "s0" };
  const qualification = { ...s2, page: { ...s2.page, actions: [el("a:back", "Back", "button"), el("a:next2", "Next", "button")] } };
  const review = stateOf("s3", "/app/opportunities/new?step=3", "Step 3 of 3 · Review", [], [el("a:create", "Create opportunity", "button", { commit: true })], 3, "s2");
  const wizard = [list, basics, qualification, review];
  const formSteps = async (modes: Record<string, string> | null) => {
    mockFetch((req) => (modes && req.task === "mapFields" ? { result: { mappings: [], stepModes: Object.entries(modes).map(([stateId, mode]) => ({ stateId, mode, rationale: "model says so" })) } } : null));
    const w = await remote.inferWorkflow({ parsed: base, states: wizard, graph: createGraph("g_test_modes"), startUrl: "/app" });
    const at = (id: string) => w.steps.find((s) => s.screenId === `screen:${id}` && !s.commit);
    return { basics: at("s1"), qualification: at("s2") };
  };
  const rule = await formSteps(null);
  check("rule-based modes of the fixture: assist, and guide on the judgment step", rule.basics?.mode === "assist" && rule.qualification?.mode === "guide" && rule.qualification.judgment, `${rule.basics?.mode}, ${rule.qualification?.mode}`);
  const raised = await formSteps({ s1: "act", s2: "act" });
  check("the model cannot raise assist to act, and the rule's own rationale stays", raised.basics?.mode === "assist" && raised.basics.modeRationale === rule.basics?.modeRationale, `${raised.basics?.mode}: ${raised.basics?.modeRationale}`);
  check("the model cannot raise a judgment step to act", raised.qualification?.mode === "guide", raised.qualification?.mode);
  check("the model cannot raise a judgment step to assist", (await formSteps({ s2: "assist" })).qualification?.mode === "guide");
  const lowered = await formSteps({ s1: "guide" });
  check("the model can lower assist to guide", lowered.basics?.mode === "guide" && /model says so \(language model\)/.test(lowered.basics.modeRationale), lowered.basics?.modeRationale);

  // 4c. Nor through the back door. The judgment requirement scores between 0.3 and 0.5 on its field, so the rules place it, without confidence.
  const owner = { ...basics, page: { ...basics.page, fields: [el("f:owner", "Decision owner", "textbox")] } };
  const notes = { ...s2, page: { ...s2.page, fields: [el("f:remarks", "Remarks", "textbox")], actions: [el("a:next2", "Next", "button")] } };
  const weak: ParsedObjective = { ...base, requirements: [{ id: "r1", text: "The economic buyer is named", kind: "field", keywords: ["buyer"], judgment: true, expectation: { fieldHint: "Decision-maker owner of the purchase" } }] };
  const score = requirementFieldScore(weak.requirements[0], owner.page.fields[0]);
  check("fixture: the rules place the judgment requirement without confidence", score >= 0.3 && score < 0.5, score.toFixed(2));
  const moved = async (parsed: ParsedObjective, mappings: Record<string, unknown>[], over: DiscoveredState[] = [list, owner, notes, review]) => {
    mockFetch((req) => (req.task === "mapFields" ? { result: { mappings: mappings.map((m) => ({ confidence: 0.6, rationale: "the label says so", ...m })), stepModes: over.map((s) => ({ stateId: s.id, mode: "act", rationale: "model says so" })) } } : null));
    const graph = createGraph("g_test_moved");
    const w = await remote.inferWorkflow({ parsed, states: over, graph, startUrl: "/app" });
    return { w, graph, at: (id: string) => w.steps.find((s) => s.screenId === `screen:${id}` && !s.commit) };
  };
  const kept = await moved(weak, [{ requirementId: "r1", fieldKey: "f:remarks", stateId: "s2" }]);
  check("the model cannot move a judgment requirement off the step the rules put it on", kept.at("s1")?.mode === "guide" && kept.at("s1")?.judgment === true && kept.at("s1")?.requirementIds.join() === "r1" && !kept.at("s2")?.requirementIds.length, kept.w.steps.map((s) => `${s.title} ${s.mode} ${s.judgment} ${s.requirementIds}`).join(" | "));
  const routine: ParsedObjective = { ...weak, requirements: [{ ...weak.requirements[0], judgment: false }] };
  const emptied = await moved(routine, [{ requirementId: "r1", fieldKey: "f:remarks", stateId: "s2" }]);
  check("a step whose requirement the model moved keeps the rules' mode as its ceiling", emptied.at("s2")?.requirementIds.join() === "r1" && emptied.at("s1")?.mode === "assist", `${emptied.at("s1")?.mode}: ${emptied.at("s1")?.modeRationale}`);
  const stepNode = emptied.graph.nodes.find((n) => n.type === "step" && n.id.endsWith(`/${emptied.at("s1")?.id}`));
  check("the graph shows the mode that holds", stepNode?.data?.mode === "assist", JSON.stringify(stepNode?.data));
  const elsewhere = { ...stateOf("s9", "/app/cases/new", "Case", [el("f:case", "Case reference", "textbox"), el("f:topic", "Topic", "textbox")], [el("a:send", "Send case", "button", { commit: true })], 1), route: "/app/cases/new" };
  const twoReqs: ParsedObjective = { ...weak, requirements: [weak.requirements[0], { id: "r2", text: "Zebra", kind: "field", keywords: [], judgment: false, expectation: { fieldHint: "Zebra" } }] };
  const rerouted = await moved(twoReqs, [{ requirementId: "r2", fieldKey: "f:case", stateId: "s9" }], [list, owner, notes, review, elsewhere]);
  check("nor make another form win and take the judgment requirement with it", rerouted.at("s1")?.mode === "guide" && rerouted.at("s1")?.requirementIds.join() === "r1", rerouted.w.steps.map((s) => `${s.route} ${s.mode} ${s.requirementIds}`).join(" | "));
  const unflagged = mergeParsed(prose, llmParsed({ requirements: [{ id: "r1", text: "Decision maker identified", kind: "field", keywords: [], judgment: false }, { id: "r2", text: "Amount recorded", kind: "field", keywords: [], judgment: false }] }));
  check("a requirement only the model found is a judgment when the rules say so", unflagged.requirements.map((r) => r.judgment).join() === "true,false");

  // 4b. End to end over both jobs: a model's reading of the objective does not change where the plan ends.
  const onePage = (id: string, route: string, heading: string, fields: SemanticElement[], actions: SemanticElement[]): DiscoveredState => {
    const s = stateOf(id, route, heading, fields, actions, 1);
    return { ...s, route, page: { ...s.page, heading, headings: [heading] } };
  };
  const endOf = (w: Workflow) => {
    const commit = w.steps.find((x) => x.commit);
    return commit ? `${commit.route} » ${commit.actions.at(-1)?.targetName}` : "no commit";
  };
  /** The rules alone, and the planner with a model whose reading is the rules' own except for `over`. The mapping answer is empty. */
  async function readBy(objectiveText: string, app: DiscoveredState[], over: (rules: ParsedObjective) => Partial<ParsedObjective>) {
    const rulesParse = await heuristic.parseObjective({ objectiveText, appName: "Test CRM" });
    const rulesPlan = await heuristic.inferWorkflow({ parsed: rulesParse, states: app, graph: createGraph("rules"), startUrl: "/app" });
    mockFetch((req) => ({ result: req.task === "parseObjective" ? { ...rulesParse, ...over(rulesParse) } : { mappings: [], stepModes: [] } }));
    const planner = new RemotePlanner("claude", "/api/planner", 2_000);
    const parsed = await planner.parseObjective({ objectiveText, appName: "Test CRM" });
    const plan = await planner.inferWorkflow({ parsed, states: app, graph: createGraph("model"), startUrl: "/app" });
    return { rulesPlan, plan, parsed, answered: planner.lastError === null, same: JSON.stringify(plan.steps) === JSON.stringify(rulesPlan.steps) };
  }
  const invoiceForm = onePage("i1", "/app/invoices/new", "New invoice", [el("f:bo", "Budget owner", "textbox")], [el("a:ci", "Create invoice", "button", { commit: true } as Partial<SemanticElement>)]);
  const returnForm = onePage("t1", "/app/returns/new", "New return", [el("f:bo2", "Budget owner", "textbox"), el("f:shelf", "Shelf", "textbox")], [el("a:sr", "Submit return", "button", { commit: true } as Partial<SemanticElement>)]);
  const otherForm = await readBy("I want clerks to finish the form.\n1. Budget owner", [invoiceForm, returnForm], () => ({ objectHints: ["return"], entryHints: ["return"] }));
  check("a model's object hint does not move the plan to another form", otherForm.answered && endOf(otherForm.rulesPlan) === "/app/invoices/new » Create invoice" && endOf(otherForm.plan) === endOf(otherForm.rulesPlan) && otherForm.same, `${endOf(otherForm.rulesPlan)} | ${endOf(otherForm.plan)}`);
  check("nor a judgment requirement with it", otherForm.parsed.requirements[0].judgment && otherForm.plan.steps.find((x) => x.requirementIds.includes("r1"))?.route === "/app/invoices/new");
  const orderPage = onePage("o1", "/app/orders/7", "Order 7", [el("f:note", "Order note", "textbox")], [el("a:del", "Delete order", "button", { commit: true } as Partial<SemanticElement>), el("a:back", "Back", "button")]);
  const noteObjective = "I want reps to log an order note.\n1. Order note";
  const reworded = await readBy(noteObjective, [orderPage], () => ({ targetBehavior: "Log an order note without having to cancel anything" }));
  check("a model's wording of the target behaviour does not make a destructive button the commit", reworded.answered && endOf(reworded.rulesPlan) === "no commit" && endOf(reworded.plan) === "no commit" && reworded.same, `${endOf(reworded.plan)} | ${reworded.plan.steps.map((x) => x.mode).join()}`);
  const retitled = await readBy(noteObjective, [orderPage], () => ({ title: "Delete the order", successDefinition: "The order is removed" }));
  check("nor does its title", retitled.answered && endOf(retitled.plan) === "no commit" && retitled.same && retitled.parsed.title === "Delete the order");
  const asked = await readBy("I want reps to delete the order.\n1. Order note", [orderPage], () => ({}));
  check("the person's own words still can", endOf(asked.rulesPlan) === "/app/orders/7 » Delete order" && asked.same, endOf(asked.rulesPlan));
  // The rules' own reading with one field changed at a time: the steps are the rules' steps.
  const oneAtATime: [string, Partial<ParsedObjective>][] = [
    ["title", { title: "Cancel and remove everything" }],
    ["population", { population: "Archivists" }],
    ["targetBehavior", { targetBehavior: "Delete, remove, archive or cancel the record" }],
    ["successDefinition", { successDefinition: "Every record is deleted" }],
    ["objectHints", { objectHints: ["case", "return"] }],
    ["entryHints", { entryHints: ["case"] }],
    ["policyConstraints", { policyConstraints: ["Never skip qualification"] }],
    ["confidence", { confidence: 1 }],
  ];
  const caseForm = onePage("c1", "/app/cases/new", "New case", [el("f:cn", "Name", "textbox"), el("f:ca", "Amount", "textbox"), el("f:cd", "Decision-maker", "textbox"), el("f:cf", "Funding stage", "textbox")], [el("a:delete", "Delete case", "button", { commit: true } as Partial<SemanticElement>)]);
  const moved1: string[] = [];
  for (const [field, over] of oneAtATime) {
    const r = await readBy(objective, [...states, caseForm], () => over);
    if (!r.answered || !r.same || endOf(r.plan) !== "/app/opportunities/new » Create opportunity") moved1.push(`${field}: ${endOf(r.plan)}`);
  }
  check("no single field of a model's reading changes the steps when the rules have a list", moved1.length === 0, moved1.join(" | "));
  const modelRead = await readBy("Make sure the team handles returned goods properly.", [invoiceForm, returnForm], () => ({ requirements: [{ id: "r1", text: "Budget owner", kind: "field", keywords: [], judgment: false }], objectHints: ["return"] }));
  check("when the rules found nothing to plan, the model's list and hint make the plan", modelRead.answered && modelRead.rulesPlan.steps.length === 0 && endOf(modelRead.plan) === "/app/returns/new » Submit return", endOf(modelRead.plan));
  check("and what the rules call a judgment is one there too", modelRead.parsed.requirements[0].judgment === true);

  // 5. A 503 (no provider) is a clean fallback.
  mockFetch(() => null);
  const none = new RemotePlanner("claude", "/api/planner", 2_000);
  const parsed503 = await none.parseObjective({ objectiveText: objective, appName: "Test CRM" });
  check("a 503 falls back to the heuristic and records the status", parsed503.title === base.title && none.lastError === "Planner API 503", none.lastError ?? "null");

  for (const [status, error] of [[403, "request origin not allowed"], [429, "daily planner budget reached"], [503, "usage store unavailable"]] as const) {
    (globalThis as { fetch: unknown }).fetch = async () => new Response(JSON.stringify({ error }), { status, headers: { "content-type": "application/json" } });
    const guarded = new RemotePlanner("claude", "/api/planner", 2_000);
    const parsed = await guarded.parseObjective({ objectiveText: objective, appName: "Test CRM" });
    const reason = guarded.takeCalls()[0]?.fallbackReason;
    check(`a ${status} from the route's guard falls back to the heuristic and records why`, parsed.title === base.title && guarded.lastError === `Planner API ${status}` && reason === `Planner API ${status}: ${error}`, reason);
  }

  // 6. Records: one per call, taken once, no text.
  const respond = (status: number, body: string) => {
    (globalThis as { fetch: unknown }).fetch = async () => new Response(body, { status, headers: { "content-type": "application/json" } });
  };
  const meta = { provider: "claude", model: "claude-opus-5-6", modelReported: "claude-opus-5-5", latencyMs: 812, attempts: 2, usage: { inputTokens: 900, outputTokens: 120 } };
  const recorder = new RemotePlanner("claude", "/api/planner", 2_000);
  const recordOf = async (status: number, body: string) => {
    respond(status, body);
    await recorder.parseObjective({ objectiveText: objective, appName: "Test CRM" });
    const calls = recorder.takeCalls();
    return { count: calls.length, record: calls[0], text: JSON.stringify(calls) };
  };
  const good = await recordOf(200, JSON.stringify({ result: llmParsed({ requirements: base.requirements }), ...meta }));
  check("a call that succeeds is recorded with model, reported model, latency, tokens and attempts", good.count === 1 && good.record.task === "parseObjective" && good.record.provider === "claude" && good.record.model === "claude-opus-5-6" && good.record.modelReported === "claude-opus-5-5" && good.record.latencyMs === 812 && good.record.inputTokens === 900 && good.record.outputTokens === 120 && good.record.attempts === 2 && good.record.fallbackReason === undefined, good.text);
  check("records are handed over once", recorder.takeCalls().length === 0);
  const rejected = await recordOf(502, JSON.stringify({ error: "planner output failed validation", issues: ["title: x"], ...meta }));
  check("a rejected answer is recorded with its reason and its tokens", rejected.record.fallbackReason === "Planner API 502: planner output failed validation" && rejected.record.outputTokens === 120, rejected.text);
  const foreign = await recordOf(500, JSON.stringify({ error: "decision-maker contact leaked" }));
  check("an error text the route does not use is not copied", foreign.record.fallbackReason === "Planner API 500", foreign.text);
  const notJson = await recordOf(200, "named decision-maker contact");
  check("a body that is not JSON is described, not quoted", notJson.record.fallbackReason === "the answer was not JSON" && recorder.lastError === "the answer was not JSON", notJson.text);
  const misfit = await recordOf(200, JSON.stringify({ result: { title: "named decision-maker contact" }, ...meta }));
  check("a misfit answer is a recorded fallback", misfit.record.fallbackReason === "the answer did not match the schema", misfit.text);
  check("no record holds text of the objective or the answer", [good, rejected, foreign, notJson, misfit].every((r) => !/decision-maker|opportunity/i.test(r.text)));

  console.log(failed ? `\n${failed} check(s) failed` : "\nAll checks passed");
  process.exit(failed ? 1 : 0);
})();
