// Planning with several readers: scripted readers in /dev/engine; then Mission Control with "Several readers" and no model, and with two
// participants played in the page. What readers disagree about stops a whole run, a routine run, a single step and simulated runs.
// Run from synforma/: CHROMIUM_PATH=/path/to/chrome node verify/ensemble-planning.spec.js (server on :3000). No model is called.
const { chromium } = require("playwright");
const { approveAll, CRM_BASICS, CRM_PERSON } = require("./fixtures/judgment");
const { mockEnsemble, nothingRead, placing } = require("./fixtures/ensemble-mock");

const BASE = process.env.BASE_URL || "http://localhost:3000";
let failed = 0;
function record(name, ok, detail) {
  if (!ok) failed += 1;
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ` — ${String(detail).replace(/\s*\n\s*/g, " | ").slice(0, 500)}` : ""}`);
}
const errors = [];
const stored = (page) => page.evaluate(() => JSON.parse(localStorage.getItem("synforma-store-v1") || "{}").state || {});
async function newPage(browser) {
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const page = await context.newPage();
  page.on("pageerror", (e) => errors.push(e.message));
  return { context, page };
}
const DISPUTED = "Qualification";

async function harness(browser) {
  const { context: tab, page } = await newPage(browser);
  let sent = 0;
  await tab.route("**/api/planner", (route) => ((sent += 1), route.abort()));
  await page.goto(`${BASE}/dev/engine`, { waitUntil: "networkidle", timeout: 120000 });
  await page.waitForFunction(() => Boolean(window.__synforma));
  const fresh = () => page.evaluate(async () => { localStorage.removeItem("meridian-crm-db"); await window.__synforma.driver.goto("/sandbox/crm/settings?ui=v1"); });
  await fresh();
  await page.evaluate(() => window.__synforma.discover(undefined, undefined, { noDecider: true }));
  const open = await page.evaluate(async () => {
    const key = (name) => { const s = window.__synforma.states.find((x) => x.page.fields.some((f) => f.name === name)); return { stateId: s.id, fieldKey: s.page.fields.find((f) => f.name === name).key }; };
    const r = await window.__synforma.plan(undefined, { noDecider: true, readers: [
      { provider: "local", model: "a", reply: { mapFields: { mappings: [{ requirementId: "r3", ...key("Next step"), confidence: 0.9, rationale: "scripted" }], stepModes: [] } } },
      { provider: "local", model: "b", reply: () => ({ ok: false, error: "planner timed out" }) },
    ] });
    return { disputes: r.disputes, members: r.report.members, asked: window.__synforma.asked, contested: window.__synforma.claims().contested };
  });
  const about = (d, id) => d.disputes.find((x) => x.itemId === `mapping:${id}`);
  record("harness: scripted readers disagree with the rules about requirement 3", about(open, "r3")?.status === "open" && about(open, "r3").options.length === 2 && open.contested.length === 2 && open.contested.every((c) => /a person rules/.test(c)), JSON.stringify(open.contested));
  record("harness: each was asked each job, one failed by its own words, and no request left the page", open.asked.length === 4 && open.members[4].jobs.mapFields.reason !== undefined && sent === 0, JSON.stringify(open.members[4].jobs));

  const step = await page.evaluate((title) => window.__synforma.workflow.steps.find((s) => s.title === title).id, DISPUTED);
  const context = await page.evaluate((closeDate) => ({ ...window.__synforma.defaultContext(), expectedCloseDate: closeDate }), CRM_BASICS["Expected close date"]);
  for (const [what, extra] of [["a whole run", {}], ["a routine run", { routineOnly: true }], ["a single step", { onlySteps: [step] }]]) {
    if (!extra.onlySteps) await fresh();
    const act = await page.evaluate(([ctx, x]) => window.__synforma.act(ctx, true, { useTrust: true, noDecider: true, personKeys: ["amount", "expectedCloseDate"], ...x }), [context, { ...extra, ...(extra.routineOnly ? {} : { answers: CRM_PERSON }) }]);
    const filled = act.ledger.filter((e) => e.stepId === step).map((e) => e.action.targetName);
    record(`harness: ${what} stops at "${DISPUTED}" and fills nothing there`, act.result.outcome === "abandoned" && act.result.failedStepId === step && /Sources conflict/.test(act.result.error) && filled.length === 0 && act.approvals.length === 0, `${act.result.error} ${JSON.stringify(filled)} after ${act.ledger.length} actions`);
  }

  const settled = await page.evaluate(async () => {
    const api = window.__synforma;
    const pick = (r, id, name) => r.disputes.find((d) => d.itemId === `mapping:${id}`).options.find((o) => o.label.startsWith(name)).answer;
    const first = api.keep(api.planned);
    const one = await api.rule("mapping:r2", pick(first, "r2", "Funding stage"));
    const two = await api.rule("mapping:r3", pick(one, "r3", "Decision timeline"));
    return { disputes: two.disputes.map((d) => `${d.itemId} ${d.status}`), asked: api.asked.length, claims: api.claims(), validated: api.claimsData.filter((c) => c.predicate === "placement_ruled").map((c) => `${c.status} ${c.validatedBy}`) };
  });
  record("harness: two rulings settle it, and no reader was asked again", settled.disputes.join() === "mapping:r2 ruled,mapping:r3 ruled" && settled.asked === 4 && settled.claims.contested.length === 0 && settled.validated.join() === "validated you,validated you", JSON.stringify(settled));
  await fresh();
  const done = await page.evaluate((answers) => window.__synforma.act(undefined, true, { useTrust: true, noDecider: true, answers }), CRM_PERSON);
  record("harness: after the rulings the run reaches the approval and completes", done.result.outcome === "completed" && done.approvals.length > 0, JSON.stringify(done.result).slice(0, 300));
  const back = await page.evaluate(async () => (await window.__synforma.rule("mapping:r3")).disputes.map((d) => `${d.itemId} ${d.status}`));
  record("harness: a ruling taken back brings the dispute back", back.join() === "mapping:r2 ruled,mapping:r3 open", back.join());
  await tab.close();
}

async function mission(browser, settings, participants, reply) {
  const { context, page } = await newPage(browser);
  const asked = participants ? await mockEnsemble(context, participants, reply) : [];
  await page.goto(`${BASE}/sandbox/crm/settings?ui=v1`, { waitUntil: "domcontentloaded" });
  await page.evaluate((s) => { localStorage.clear(); localStorage.setItem("synforma-store-v1", JSON.stringify({ state: { settings: { demoView: "advanced", ...s } }, version: 0 })); }, settings);
  await page.goto(`${BASE}/demo`, { waitUntil: "networkidle", timeout: 120000 });
  return { context, page, asked };
}
async function discoverAndPlan(page, objective) {
  await page.getByTestId("program-status").or(page.getByRole("button", { name: /Objective/ })).first().waitFor({ timeout: 60000 });
  await page.evaluate(() => { const s = JSON.parse(localStorage.getItem("synforma-store-v1")); s.state.settings.demoView = "simple"; localStorage.setItem("synforma-store-v1", JSON.stringify(s)); });
  await page.reload({ waitUntil: "networkidle" });
  await page.getByTestId("simple-connect-status").filter({ hasText: "Connected" }).waitFor({ timeout: 60000 });
  if (objective) await page.getByTestId("simple-objective-text").fill(objective);
  await page.getByTestId("simple-discover").click();
  await page.locator('[data-testid="simple-progress"][data-stage="planned"]').waitFor({ timeout: 180000 });
  await page.waitForTimeout(800);
}
const programOf = async (page) => Object.values((await stored(page)).programs)[0];
/** Runs the workflow in the simple view and waits for the end. */
async function runIt(page) {
  await page.getByTestId("simple-run").click();
  // The person answers what the form asks before the disputed step.
  await approveAll(page, page.getByTestId("simple-result"));
  await page.waitForTimeout(500);
  const s = await stored(page);
  const run = Object.values(s.runs).filter((r) => r.actor === "agent").at(-1);
  const events = s.events.filter((e) => e.runId === run.id);
  return { run, events, stop: events.find((e) => e.type === "run_abandoned"), entered: events.filter((e) => e.type === "action_executed").map((e) => e.data.action.targetName ?? e.data.action.label) };
}

async function simulated(page, stepId) {
  await page.getByTestId("demo-view-toggle").getByText("Advanced").click();
  await page.getByRole("button", { name: /Guide/ }).first().click();
  await page.getByTestId("run-synthetic").click();
  await page.waitForFunction(() => Object.values(JSON.parse(localStorage.getItem("synforma-store-v1")).state.runs).filter((r) => r.actor === "synthetic" && r.outcome).length === 4, null, { timeout: 180000 });
  await page.waitForTimeout(500);
  const after = await stored(page);
  const runs = Object.values(after.runs).filter((r) => r.actor === "synthetic");
  const stops = after.events.filter((e) => e.type === "run_abandoned" && runs.some((r) => r.id === e.runId));
  record("all four simulated runs stop at that step too", runs.every((r) => r.outcome === "abandoned") && stops.length === 4 && stops.every((e) => e.data.reason === "conflicting sources" && e.stepId === stepId), stops.map((e) => `${e.stepId} ${e.data.reason}`).join(", "));
  record("and that is not counted as anybody's struggle", !after.signals.some((x) => x.type === "abandon"), JSON.stringify(after.signals.map((x) => x.type)));
}

async function rulesAlone(browser) {
  const { context, page } = await mission(browser, { plannerPreference: "ensemble" });
  await discoverAndPlan(page);
  const program = await programOf(page);
  const s = await stored(page);
  const step = program.workflow.steps.find((x) => x.requirementIds.includes("r2"));
  record("Mission Control, no model, Several readers: three readers, one dispute, stored with the program", program.planner === "ensemble" && program.ensemble.members.length === 3 && program.ensemble.disputes.map((d) => d.itemId).join() === "mapping:r2" && !program.plannerCalls, JSON.stringify(program.ensemble.disputes.map((d) => d.itemId)));
  record("its claim is contested, and the audit has the line about the readers", s.claims[program.id].filter((c) => c.status === "contested").map((c) => c.predicate).join() === "placement_disputed" && s.audit.some((a) => a.action === "Program understood" && /3 readers answered: \d+ items, \d+ agreed; 1 dispute needs a person's ruling/.test(a.detail)), s.audit.find((a) => a.action === "Program understood")?.detail);
  record("the planner's label counts who read", /3 readers/.test(await page.locator("body").innerText()));

  const { stop, entered } = await runIt(page);
  record("Mission Control's run stops at the disputed step and enters nothing there", stop.stepId === step.id && stop.data.reason === "conflicting sources" && !entered.some((n) => step.actions.some((a) => a.targetName === n && a.kind !== "click")), `${stop.message} · ${entered.join(", ")}`);

  await simulated(page, step.id);
  await context.close();
}

async function participants(browser) {
  const models = [{ provider: "local", model: "a" }, { provider: "local", model: "b" }];
  const { context, page, asked } = await mission(browser, {}, models, (member, request) => {
    if (request.task === "parseObjective") return nothingRead(member === "local/a" ? { title: "As one model read it" } : {});
    return placing(request, member === "local/a" ? { r3: "Next step" } : { r3: "Decision timeline" });
  });
  await discoverAndPlan(page);
  const program = await programOf(page);
  const kinds = program.ensemble.disputes.map((d) => d.itemId);
  record("two participants, default preference: each is asked each job once, and the calls are stored", asked.slice().sort().join() === "mapFields local/a,mapFields local/b,parseObjective local/a,parseObjective local/b" && program.plannerCalls.length === 4 && program.ensemble.members.length === 5, asked.join());
  record("the participants' disagreement is stored", kinds.includes("mapping:r3"), kinds.join());
  const { stop, entered } = await runIt(page);
  const at = program.workflow.steps.find((x) => x.requirementIds.includes("r3"));
  record("the run stops at the disputed step", stop.stepId === at.id && stop.data.reason === "conflicting sources" && !entered.includes("Decision timeline"), `${stop.stepId} · ${entered.join(", ")}`);
  await context.close();
}

/** A sentence that fits two lists of the CRM; one of two models says which it means. */
async function whichForm(browser) {
  const models = [{ provider: "local", model: "a" }, { provider: "local", model: "b" }];
  const { context, page, asked } = await mission(browser, {}, models, (member, request) => (request.task === "parseObjective" ? nothingRead(member === "local/a" ? { objectHints: ["contact"] } : {}) : placing(request, {})));
  await discoverAndPlan(page, "Find the people we work with before we call them.\n1. Search");
  const program = await programOf(page);
  const { disputes } = program.ensemble;
  record("a model that means another form opens the question which one is meant; the plan stays where the rules end it", disputes.length === 1 && disputes[0].kind === "destination" && disputes[0].options.map((o) => o.label).join() === "Leads, nothing is submitted,Contacts, nothing is submitted" && disputes[0].inForce === "/sandbox/crm/leads::" && asked.length === 4, JSON.stringify(disputes));
  const { stop, entered } = await runIt(page);
  record("while that is open the run stops before its first step", stop.stepId === program.workflow.steps[0].id && stop.data.reason === "conflicting sources" && entered.length === 0, `${stop.stepId} · ${entered.join(", ")}`);
  await simulated(page, program.workflow.steps[0].id);
  await context.close();
}

(async () => {
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH || undefined });
  try {
    await harness(browser);
    await rulesAlone(browser);
    await participants(browser);
    await whichForm(browser);
    record("no page error", errors.length === 0, errors.join(" ; "));
  } catch (e) {
    record("the spec ran to its end", false, e.stack || e.message);
  } finally {
    await browser.close();
  }
  console.log(failed ? `\n${failed} check(s) failed` : "\nALL PASS");
  process.exit(failed ? 1 : 0);
})();
