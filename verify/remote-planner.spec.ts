/**
 * Remote planner guard rails (no browser, no key). Run from synforma/:
 *   npx --yes tsx@4 verify/remote-planner.spec.ts
 * Verifies, with a mocked planner API: a call that does not answer within the deadline falls back to the
 * heuristic result and records why; the model's objective reading is merged additively (heuristic requirement
 * list kept, titles and judgment taken, model requirements used only when the heuristic found none); a model
 * field mapping fills a gap but never overrides a confident heuristic mapping; a model step mode can lower a
 * step's automation but never raise it above the mode the rules give without the model, neither directly nor by moving
 * a judgment requirement to another step; every call leaves one record with its model,
 * tokens and latency, or the reason for the fallback, and never any text of the objective.
 */
import type { DiscoveredState } from "../lib/synforma/engine/explorer";
import { createGraph } from "../lib/synforma/graph/work-graph";
import { HeuristicPlanner, requirementFieldScore } from "../lib/synforma/planner/heuristic";
import type { PlannerRequest } from "../lib/synforma/planner/protocol";
import { applyMappings, mergeParsed, RemotePlanner } from "../lib/synforma/planner/remote";
import type { PlannerWait } from "../lib/synforma/planner/types";
import type { PageModel, ParsedObjective, SemanticElement } from "../lib/synforma/types";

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
  check("title, population and constraints come from the model", mismatch.title === "Create a qualified opportunity" && mismatch.population === "Sales representatives" && mismatch.policyConstraints[0] === "Never skip qualification");
  const sameCount = mergeParsed(base, llmParsed({ requirements: base.requirements.map((r, i) => ({ ...r, text: `model wording ${i}`, judgment: i === 2, expectation: { fieldHint: "model hint" } })) }));
  check("same-length list: wording and expectations stay the heuristic's", sameCount.requirements[2].text === base.requirements[2].text && sameCount.requirements[2].expectation?.fieldHint === base.requirements[2].expectation?.fieldHint);
  check("same-length list: the model can add a judgment flag, never remove one", sameCount.requirements[2].judgment === true && sameCount.requirements[0].judgment === base.requirements[0].judgment);
  const prose = await heuristic.parseObjective({ objectiveText: "I want reps to open a deal for every inbound lead.", appName: "Test CRM" });
  const fromModel = mergeParsed(prose, llmParsed({ requirements: [{ id: "r1", text: "A named decision-maker contact", kind: "field", keywords: [], judgment: true, expectation: { fieldHint: "Decision-maker" } }] }));
  check("when the heuristic found no requirements, the model's are used with recomputed keywords", prose.requirements.length === 0 && fromModel.requirements.length === 1 && fromModel.requirements[0].keywords.length > 0, JSON.stringify(fromModel.requirements[0]?.keywords));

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
  // Credit follows the plan: hints that are taken back leave the rules' plan, so the rules mapped the fields.
  const credited = async (mappings: { requirementId: string; fieldKey: string; stateId: string }[], over: DiscoveredState[]) => {
    mockFetch((req) => (req.task === "mapFields" ? { result: { mappings: mappings.map((m) => ({ confidence: 0.6, rationale: "", ...m })), stepModes: [] } } : null));
    await remote.inferWorkflow({ parsed: twoReqs, states: over, graph: createGraph("g_test_credit"), startUrl: "/app" });
    return remote.kindFor("mapFields");
  };
  check("a mapping that is taken back for the sake of a judgment requirement is not credited", (await credited([{ requirementId: "r2", fieldKey: "f:case", stateId: "s9" }], [list, owner, notes, review, elsewhere])) === "heuristic");
  check("one that fills a gap is", (await credited([{ requirementId: "r2", fieldKey: "f:remarks", stateId: "s2" }], [list, owner, notes, review])) === "claude");
  const unflagged = mergeParsed(prose, llmParsed({ requirements: [{ id: "r1", text: "Decision maker identified", kind: "field", keywords: [], judgment: false }, { id: "r2", text: "Amount recorded", kind: "field", keywords: [], judgment: false }] }));
  check("a requirement only the model found is a judgment when the rules say so", unflagged.requirements.map((r) => r.judgment).join() === "true,false");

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
