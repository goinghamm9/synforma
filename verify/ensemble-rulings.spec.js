// What a person sees and does where several readers plan: Settings, the waiting line, the Readers table, the questions, the
// rulings and taking them back, by mouse and by keyboard; and what the three readings by the rules disagree about on the
// five default objectives. Run from synforma/: CHROMIUM_PATH=/path/to/chrome node verify/ensemble-rulings.spec.js
// (server on :3000). Models are played in the page (verify/fixtures/ensemble-mock.js); none is called.
const { chromium } = require("playwright");
const { approveAll, ASSISTANT_PERSON, DATA_PERSON, untilApproval } = require("./fixtures/judgment");
const { mockEnsemble, nothingRead, placing } = require("./fixtures/ensemble-mock");

const BASE = process.env.BASE_URL || "http://localhost:3000";
let failed = 0;
function record(name, ok, detail) {
  if (!ok) failed += 1;
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ` — ${String(detail).replace(/\s*\n\s*/g, " | ").slice(0, 600)}` : ""}`);
}
const errors = [];
const TWO = [{ provider: "local", model: "a" }, { provider: "local", model: "b" }];

// ── The page ──
const stored = (page) => page.evaluate(() => JSON.parse(localStorage.getItem("synforma-store-v1") || "{}").state || {});
const programOf = async (page) => Object.values((await stored(page)).programs)[0];
const text = async (locator) => (await locator.innerText()).replace(/\s+/g, " ").trim();
/** What a plan does, without the ids that differ from one plan to the next. */
const deeds = (program) => JSON.stringify(program.workflow.steps.map((s) => [s.title, s.route, s.mode, s.commit, s.judgment, s.requirementIds, s.actions.map((a) => [a.kind, a.target, a.value])]));

async function open(browser, { settings = {}, participants, reply, width = 1440 } = {}) {
  const context = await browser.newContext({ viewport: { width, height: 900 } });
  const page = await context.newPage();
  page.on("pageerror", (e) => errors.push(e.message));
  const sent = [];
  page.on("request", (r) => r.method() === "POST" && r.url().endsWith("/api/planner") && sent.push(r.postDataJSON()));
  const asked = participants ? await mockEnsemble(context, participants, reply) : [];
  await page.goto(`${BASE}/`, { waitUntil: "domcontentloaded" });
  await page.evaluate((s) => { localStorage.clear(); localStorage.setItem("synforma-store-v1", JSON.stringify({ state: { settings: s }, version: 0 })); }, settings);
  return { context, page, asked, sent };
}
async function plan(page, { objective } = {}) {
  await page.goto(`${BASE}/demo`, { waitUntil: "networkidle", timeout: 120000 });
  await page.getByTestId("simple-connect-status").filter({ hasText: "Connected" }).waitFor({ timeout: 60000 });
  if (objective) await page.getByTestId("simple-objective-text").fill(objective);
  await page.getByTestId("simple-discover").click();
  await page.locator('[data-testid="simple-progress"][data-stage="planned"]').waitFor({ timeout: 240000 });
  await page.waitForTimeout(600);
}
const view = (page, name) => page.getByTestId("demo-view-toggle").getByText(name).click();
/** From the line in the Simple view to the questions. */
async function toQuestions(page) {
  await view(page, "Simple");
  await page.getByTestId("reading-line-open").click();
  await page.getByTestId("rulings").waitFor();
  await page.waitForTimeout(700);
}
const question = (page, item) => page.locator(`[data-testid="dispute"][data-item="${item}"]`);
const settledAs = (page, item, status) => page.locator(`[data-testid="dispute"][data-item="${item}"][data-status="${status}"]`).waitFor({ timeout: 90000 });
const options = (block) =>
  block.getByTestId("dispute-option").evaluateAll((els) => els.map((el) => ({ label: el.querySelector("p").textContent, words: el.innerText.replace(/\s+/g, " "), button: el.querySelector("button")?.textContent ?? null, look: el.querySelector("button")?.className ?? null })));
const focused = (page) => page.evaluate(() => [document.activeElement?.dataset.testid, document.activeElement?.dataset.item].filter(Boolean).join(" "));
/** Starts a run from the Simple view. */
async function start(page) {
  await view(page, "Simple");
  const last = Object.keys((await stored(page)).runs).length;
  await page.getByTestId("simple-run").click();
  await page.waitForFunction((n) => Object.keys(JSON.parse(localStorage.getItem("synforma-store-v1")).state.runs).length > n, last, { timeout: 60000 });
}
async function lastRun(page) {
  await page.waitForTimeout(500);
  const s = await stored(page);
  const run = Object.values(s.runs).filter((r) => r.actor === "agent").sort((a, b) => a.startedAt - b.startedAt).at(-1);
  const events = s.events.filter((e) => e.runId === run.id);
  return { run, stop: events.find((e) => e.type === "run_abandoned"), entered: events.filter((e) => e.type === "action_executed" && e.data.action.kind !== "click" && e.data.action.kind !== "navigate").map((e) => e.data.action.targetName ?? e.data.action.label) };
}
/** A run with the person answering what the form asks: does it get to the approval, and is it refused there? */
async function toApproval(page, answers) {
  await start(page);
  const dialog = await untilApproval(page, { answers, done: page.getByTestId("trust-stop") });
  if (!dialog) return false;
  const asks = await dialog.isVisible();
  await dialog.getByRole("button", { name: "Deny", exact: true }).click();
  await page.getByTestId("simple-result").waitFor({ timeout: 120000 });
  return asks;
}

// ── 1 Nothing of it by default ──
async function byDefault(browser) {
  const { context, page, sent } = await open(browser, { settings: { demoTarget: "data" } });
  await plan(page);
  const program = await programOf(page);
  const simple = await page.locator("body").innerText();
  await view(page, "Advanced");
  await page.getByRole("button", { name: /Understand/ }).first().click();
  await page.getByTestId("evidence-section").waitFor();
  const advanced = await page.locator("body").innerText();
  record("default settings, no participants: no request names a member, and no page shows an ensemble", sent.every((r) => !("member" in r)) && program.ensemble === undefined && !/ensemble|readers/i.test(simple + advanced), `${sent.length} requests`);
  record("nor is there anything to rule on", (await page.getByTestId("rulings").count()) + (await page.getByTestId("readers-section").count()) + (await page.getByTestId("reading-line").count()) === 0);
  await context.close();
  return deeds(program);
}

// ── 2 One model, no participants: the requests are those of before ──
async function oneModel(browser) {
  const model = { configured: true, provider: "local", model: "a" };
  const { context, page, sent } = await open(browser);
  const jobs = { parseObjective: model, mapFields: model, diagnose: model, composeAssistance: model };
  await context.route("**/api/planner/status", (route) => route.fulfill({ json: { ...model, jobs, models: [model] } }));
  await context.route("**/api/planner", (route) => {
    const request = route.request().postDataJSON();
    return route.fulfill({ json: { result: request.task === "parseObjective" ? nothingRead() : placing(request, {}), ...model, attempts: 1, latencyMs: 5 } });
  });
  await plan(page);
  record("one configured model and no participants: one call a job, none names a member, no ensemble", sent.map((r) => r.task).join() === "parseObjective,mapFields" && sent.every((r) => !("member" in r)) && (await programOf(page)).ensemble === undefined && (await page.getByTestId("reading-line").count()) === 0, sent.map((r) => r.task).join());
  await context.close();
}

// ── 3 Two models that agree with the rules ──
async function agree(browser, rulesPlan) {
  const fields = { r1: "Table name", r2: "Primary key" };
  const { context, page, asked } = await open(browser, { settings: { demoTarget: "data" }, participants: TWO, reply: async (member, request) => {
    await new Promise((r) => setTimeout(r, 1500));
    return request.task === "parseObjective" ? nothingRead() : placing(request, fields);
  } });
  await page.goto(`${BASE}/demo`, { waitUntil: "networkidle", timeout: 120000 });
  await page.evaluate(() => { window.__waits = new Set(); new MutationObserver(() => { const el = document.querySelector('[data-testid="planner-wait"]'); if (el) window.__waits.add(`${el.getAttribute("role")} ${el.textContent.replace(/\d+ s\./, "n s.")}`); }).observe(document.body, { subtree: true, childList: true, characterData: true }); });
  await page.getByTestId("simple-connect-status").filter({ hasText: "Connected" }).waitFor({ timeout: 60000 });
  await page.getByTestId("simple-discover").click();
  await page.locator('[data-testid="simple-progress"][data-stage="planned"]').waitFor({ timeout: 240000 });
  await page.waitForTimeout(600);
  const waits = await page.evaluate(() => [...window.__waits].join(" # "));
  record("the waiting line says how many readers are awaited, for which job, and until when", /^status Waiting for 2 readers to read the objective/.test(waits) && /Waiting for 2 readers to match the requirements to fields/.test(waits) && /goes on with those that have answered, after 28 s at the latest/.test(waits), waits);
  const program = await programOf(page);
  record("two models that agree with the rules: the plan is the rules' plan", deeds(program) === rulesPlan && asked.length === 4, asked.join());
  record("the Simple view says it in one line", /^4 readers planned this\. Of 11 items: the readers said the same on 2, .*they differed and the rules' plan stands on 3, nobody called a requirement a judgment on 5\. Nothing needs your ruling$/.test(await text(page.getByTestId("reading-line"))), await text(page.getByTestId("reading-line")));
  await view(page, "Advanced");
  await page.getByRole("button", { name: /Understand/ }).first().click();
  const readers = page.getByTestId("readers-section");
  await readers.waitFor();
  const rows = await readers.getByTestId("reader-row").evaluateAll((els) => els.map((el) => el.innerText.replace(/\s+/g, " ").trim()));
  record("the Readers table has a row for each, with time and tokens of the models", rows.length === 5 && rows.filter((r) => /^local · [ab] Answered [\d,]+ ms · 120 tokens Answered [\d,]+ ms · 120 tokens$/.test(r)).length === 2, rows.join(" # "));
  const items = program.ensemble.items;
  const n = (o) => items.filter((x) => x.outcome === o).length;
  const counts = await text(page.getByTestId("readers-counts"));
  record("its counts are those of the stored report", counts.startsWith(`5 readers answered · ${items.length} items: agreed ${n("agreed")}, one answer counted ${n("single")}`) && (await readers.getByTestId("item-row").count()) === items.length, counts);
  record("and so is the budget", /Used for this plan: 4 of 10 calls to planning models · 480 of 60,000 tokens of the planning models · [\d.]+ of 60 s of waiting/.test(await text(page.getByTestId("readers-budget"))), await text(page.getByTestId("readers-budget")));
  record("there is nothing to rule on", (await page.getByTestId("rulings").count()) === 0);
  record("the run reaches the approval", await toApproval(page, DATA_PERSON));

  await page.goto(`${BASE}/graph`, { waitUntil: "networkidle" });
  await page.getByTestId("graph-lens-runs").click();
  await page.getByRole("button", { name: "Which model did what" }).click();
  const activity = page.locator('[data-testid="model-activity-row"][data-source="planning"]');
  await activity.first().waitFor({ timeout: 20000 });
  const calls = await activity.evaluateAll((els) => els.map((el) => `${el.dataset.task} ${el.dataset.model} ${el.querySelectorAll("td")[0].textContent}`).sort());
  record("the activity table has a row for each model and job", calls.join() === "mapFields a 1,mapFields b 1,parseObjective a 1,parseObjective b 1", calls.join());

  await page.goto(`${BASE}/settings`, { waitUntil: "networkidle" });
  const matrix = page.getByTestId("model-matrix");
  await matrix.waitFor();
  const roles = await matrix.getByTestId("model-cell").evaluateAll((els) => els.filter((el) => el.dataset.role === "reader").map((el) => `${el.dataset.job} ${el.dataset.model || "rules"}`));
  record("Settings marks the participants, and who reads which job", (await matrix.getByTestId("matrix-participant").count()) === 2 && roles.join() === "parseObjective rules,parseObjective a,parseObjective b,mapFields rules,mapFields a,mapFields b", roles.join());
  const named = await text(page.getByTestId("settings-readers"));
  record("and names them with the budget and what they are sent", /local · a local · b/.test(named) && /gets the objective and the names/.test(named) && /5 models, 10 calls, 60,000 tokens and 60 s of waiting/.test(named), named);
  await context.close();
}

// ── 4 No model, "Several readers": the CRM's own disagreement, with the keyboard alone ──
async function byKeyboard(browser) {
  const { context, page, sent } = await open(browser);
  await page.goto(`${BASE}/settings`, { waitUntil: "networkidle" });
  const radios = page.locator('input[name="plannerPreference"]');
  await radios.first().waitFor();
  await radios.first().focus();
  for (let i = 0; i < 3; i++) await page.keyboard.press("ArrowDown");
  record("Settings: Several readers can be chosen with the keyboard, with what it does and costs", (await page.getByRole("radio", { name: /Several readers/ }).isChecked()) && /one call for each planning model that is asked/.test(await text(page.locator("#planner"))) && /Ensemble planner · 3 readers/.test(await text(page.locator("#planner"))) && /The server names no planning model/.test(await text(page.getByTestId("settings-readers"))));
  await plan(page);
  const before = await programOf(page);
  record("the Simple view says that a ruling is needed", (await text(page.getByTestId("reading-line-open"))) === "1 disagreement needs your ruling" && /^1 disagreement needs your ruling 3 readers planned this\. Of \d+ items: /.test(await text(page.getByTestId("reading-line"))), await text(page.getByTestId("reading-line")));

  await start(page);
  await approveAll(page, page.getByTestId("trust-stop"));
  const { stop, entered } = await lastRun(page);
  const step = before.workflow.steps.find((s) => s.requirementIds.includes("r2"));
  record("a run stops at the step in dispute, says why and enters nothing there", stop.stepId === step.id && stop.data.reason === "conflicting sources" && !step.actions.some((a) => entered.includes(a.targetName)) && /sources conflict/i.test(await text(page.getByTestId("trust-stop"))), `${stop.message} · ${entered.join(", ")}`);

  await page.getByTestId("reading-line-open").focus();
  await page.keyboard.press("Enter");
  await page.getByTestId("rulings").waitFor();
  await page.waitForTimeout(700);
  record("the line leads to the questions, and so does the focus", (await focused(page)) === "rulings", await focused(page));
  const block = question(page, "mapping:r2");
  const offered = await options(block);
  record("the option on another form is listed with its readers and without a button", offered.length === 2 && offered[0].label === "Funding stage on New opportunity" && offered[0].button === "Use this field" && !/planned/.test(offered[0].words) && /The plan has this requirement here now: Funding stage on New opportunity\./.test(await text(block.getByTestId("dispute-now"))) && offered[1].button === null && /Status on Leads Named by the rules by field names On another form: this plan cannot fill it/.test(offered[1].words), JSON.stringify(offered.map((o) => o.words)));
  const contested = page.getByTestId("contested-claims");
  record("the contested claim has no button that would decide nothing", /You rule on it under/.test(await text(contested)) && (await contested.getByRole("button").count()) === 0);

  await page.keyboard.press("Tab");
  const name = await page.evaluate(() => document.activeElement.getAttribute("aria-label"));
  await page.keyboard.press("Enter");
  await settledAs(page, "mapping:r2", "ruled");
  record("Tab and Enter rule, and the focus stays at the answer", name === "Use this field: Funding stage on New opportunity, for requirement 2" && (await focused(page)) === "dispute mapping:r2", `${name} · ${await focused(page)}`);
  record("what was ruled and when is shown, and the change is announced", /You ruled on .*20\d\d.*: Funding stage on New opportunity/.test(await text(block)) && (await text(page.getByTestId("rulings-state"))) === "No question is open; 1 question ruled." && (await page.getByTestId("rulings-state").getAttribute("role")) === "status", await text(block));
  await page.keyboard.press("Tab");
  await page.keyboard.press("Enter");
  await settledAs(page, "mapping:r2", "open");
  record("Change my ruling brings the question back", (await options(block)).length === 2 && (await programOf(page)).rulings.length === 0 && (await focused(page)) === "dispute mapping:r2", `${await focused(page)} ${(await programOf(page)).rulings.length} ${(await options(block)).length}`);

  await block.getByRole("button", { name: /^None of these: I do this myself, for requirement 2$/ }).click();
  await settledAs(page, "mapping:r2", "ruled");
  const mine = await programOf(page);
  record("None of these is a ruling too, and the requirement is the person's", /none of these, a person does this/.test(await text(block)) && mine.parsed.requirements.find((r) => r.id === "r2").judgment === true && mine.rulings[0].answer === null);
  await block.getByTestId("change-ruling").click();
  await settledAs(page, "mapping:r2", "open");
  await block.getByRole("button", { name: /^Use this field/ }).click();
  await settledAs(page, "mapping:r2", "ruled");
  await page.waitForTimeout(400);
  const audit = (await stored(page)).audit.filter((a) => /^Ruling/.test(a.action)).map((a) => a.action);
  record("each ruling and each one taken back is in the audit", audit.length === 5 && audit.filter((a) => a === "Ruling given").length === 3, audit.join());
  await view(page, "Simple");
  record("the Simple view says that it is settled", /^3 readers planned this\. .*a person ruled on 1\. Nothing needs your ruling$/.test(await text(page.getByTestId("reading-line"))), await text(page.getByTestId("reading-line")));
  record("the run reaches the approval", await toApproval(page));
  record("no model was asked", sent.length === 0);
  const said = before.ensemble.disputes.map((d) => `${d.itemId}: ${d.options.map((o) => `${o.label} (${o.members.join("+")})`).join(" | ")}`);
  await context.close();
  return said;
}

// ── 5 Two models, one of which places a requirement elsewhere ──
async function disagree(browser) {
  const { context, page, asked } = await open(browser, { participants: TWO, reply: (member, request) => (request.task === "parseObjective" ? nothingRead() : placing(request, member === "local/a" ? { r3: "Next step", r4: "Qualification notes" } : { r4: "None identified" })) });
  await plan(page);
  const target = (program) => program.workflow.steps.flatMap((s) => s.actions).find((a) => a.value === "{{req:r4}}")?.targetName;
  const before = target(await programOf(page));
  await toQuestions(page);
  const r4 = question(page, "mapping:r4");
  const offered = await options(r4);
  record("the options come by name, each with who is behind it, and every button looks the same", offered.map((o) => o.label).join() === "None identified on New opportunity,Qualification notes on New opportunity" && /Named by the rules, the rules by field names, local · b/.test(offered[0].words) && /Named by local · a/.test(offered[1].words) && new Set(await page.getByTestId("rulings").getByRole("button").evaluateAll((els) => els.map((el) => el.className))).size === 1, JSON.stringify(offered.map((o) => o.words)));
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
  await page.setViewportSize({ width: 390, height: 844 });
  record("390 px: the page does not scroll sideways", overflow <= 0 && (await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)) <= 0);
  await page.setViewportSize({ width: 1440, height: 900 });
  await r4.getByRole("button", { name: /^Use this field: Qualification notes/ }).click();
  await settledAs(page, "mapping:r4", "ruled");
  await question(page, "mapping:r2").getByRole("button", { name: /^Use this field: Funding stage/ }).click();
  await settledAs(page, "mapping:r2", "ruled");
  record("the plan follows the ruling, and nobody was asked again", before === "None identified" && target(await programOf(page)) === "Qualification notes" && asked.length === 4, `${before} → ${target(await programOf(page))}, ${asked.length} requests`);

  const r3 = question(page, "mapping:r3");
  await r3.getByRole("button", { name: /^Use this field: Next step/ }).click();
  await settledAs(page, "mapping:r3", "unmet");
  const unmet = await text(r3);
  record("a ruling the plan cannot follow is shown as still open, with the reason", /Still open\. You ruled for “Next step on New opportunity” on .*but the plan could not follow: the field already holds another requirement/.test(unmet) && (await text(page.getByTestId("rulings-state"))) === "1 question needs your ruling; 2 questions ruled; the plan could not follow your ruling on requirement 3.", unmet);
  await r3.getByRole("button", { name: /^Use this field: Decision timeline/ }).click();
  await settledAs(page, "mapping:r3", "ruled");
  record("the run reaches the approval", await toApproval(page));

  await page.reload({ waitUntil: "networkidle" });
  await view(page, "Advanced");
  await page.getByRole("button", { name: /Understand/ }).first().click();
  await page.getByTestId("rulings").waitFor();
  record("after a reload the rulings are still there, and the block says who would be asked again", (await r4.getAttribute("data-status")) === "ruled" && /once more to local · a, local · b/.test(await text(page.getByTestId("rulings-asks"))), await text(page.getByTestId("rulings-asks")));
  await r4.getByTestId("change-ruling").click();
  await settledAs(page, "mapping:r4", "open");
  record("Change my ruling brings the question back; the two others still hold", target(await programOf(page)) === "None identified" && asked.length === 6 && asked.slice(4).every((x) => x.startsWith("mapFields")) && (await question(page, "mapping:r2").getAttribute("data-status")) === "ruled" && (await question(page, "mapping:r3").getAttribute("data-status")) === "ruled", `${asked.length} requests`);

  // A ruling about other words, as after an edit of the objective.
  await page.evaluate(() => { const s = JSON.parse(localStorage.getItem("synforma-store-v1")); const p = Object.values(s.state.programs)[0]; p.rulings.find((r) => r.itemId === "mapping:r2").about = "Another requirement"; localStorage.setItem("synforma-store-v1", JSON.stringify(s)); });
  await page.reload({ waitUntil: "networkidle" });
  const stale = page.locator('[data-testid="open-point"][data-status="unfollowed"]');
  await stale.waitFor();
  record("a ruling that the plan does not follow is shown as that, with the reason", /A ruling that this plan does not follow You ruled for “Funding stage on New opportunity”.*about “Another requirement”\. No requirement of the plan has these words now/.test(await text(stale)) && (await page.locator('[data-testid="open-point"][data-item="mapping:r2"][data-status="unfounded"]').count()) === 1, await text(stale));
  await stale.getByRole("button").click();
  await stale.waitFor({ state: "detached" });
  record("it can be removed, and the focus goes to the questions", (await programOf(page)).rulings.length === 1 && (await focused(page)) === "rulings");
  await context.close();
}

// ── 6 One model fails, then hangs ──
async function silent(browser) {
  const { context, page, asked } = await open(browser, { settings: { demoTarget: "data" }, participants: TWO, reply: (member, request) => {
    if (member === "local/a") return request.task === "parseObjective" ? { status: 502, body: { error: "planner provider error" } } : "hang";
    return request.task === "parseObjective" ? nothingRead() : placing(request, { r1: "Table name" });
  } });
  await plan(page);
  const program = await programOf(page);
  const waited = program.ensemble.budget.waitedMs;
  record("a model that fails and then hangs: the plan is made from the others, and the wait ends on time", program.workflow.steps.length > 0 && asked.length === 4 && waited >= 27000 && waited < 32000, `${waited} ms`);
  record("the line says that one gave nothing", (await text(page.getByTestId("reading-line"))) === "3 readers planned this. Of 11 items: the readers said the same on 2, one reader's answer was used on 1, they differed and the rules' plan stands on 3, nobody called a requirement a judgment on 5. Nothing needs your ruling. 1 reader gave no usable answer in at least one job", await text(page.getByTestId("reading-line")));
  await view(page, "Advanced");
  await page.getByRole("button", { name: /Understand/ }).first().click();
  const row = await text(page.locator('[data-testid="reader-row"][data-reader="model:local/a"]'));
  record("its row says what happened in each job", /^local · a Failed: planner provider error .+ ms.* Failed: no answer in time/.test(row), row);
  await context.close();
}

// ── 7 Which form an objective is about ──
async function whichForm(browser) {
  const { context, page, asked } = await open(browser, { participants: TWO, reply: (member, request) => (request.task === "parseObjective" ? nothingRead(member === "local/a" ? { objectHints: ["contact"] } : {}) : placing(request, {})) });
  await plan(page, { objective: "Find the people we work with before we call them.\n1. Search" });
  await start(page);
  await page.getByTestId("trust-stop").waitFor({ timeout: 60000 });
  const first = await lastRun(page);
  record("while the form is in question no step runs by itself", first.stop.data.reason === "conflicting sources" && first.entered.length === 0, first.stop.message);
  await toQuestions(page);
  const block = page.getByTestId("dispute").first();
  const offered = await options(block);
  record("the question about the form comes first, with a button for each form and no other", (await block.getAttribute("data-kind")) === "destination" && /Which form is this objective about\?/.test(await text(block)) && offered.map((o) => `${o.label}: ${o.button}`).join() === "Contacts, nothing is submitted: Use this form,Leads, nothing is submitted: Use this form" && (await block.getByRole("button").count()) === 2, JSON.stringify(offered.map((o) => o.words)));
  await block.getByRole("button", { name: /^Use this form: Contacts/ }).click();
  await settledAs(page, "destination", "ruled");
  const program = await programOf(page);
  record("the plan ends on the ruled form, and no model was asked a second time", program.workflow.steps.at(-1).route === "/sandbox/crm/contacts" && asked.length === 4, `${program.workflow.steps.at(-1).route}, ${asked.length} requests`);
  await start(page);
  await page.getByTestId("simple-result").waitFor({ timeout: 120000 });
  const after = await lastRun(page);
  record("a run is no longer stopped by it", after.stop?.data.reason !== "conflicting sources", `${after.run.outcome}: ${await text(page.getByTestId("simple-result"))}`);
  await context.close();
}

// ── 8 A model flags a requirement that the last step fills ──
const POLICY = "I confirm this project follows the AI use policy";
async function flagged(browser) {
  const objective = "I want team leads to create a new assistant project in this workspace with approved instructions from the start.\n\nA correctly created project must have:\n1. A project name\n2. Instructions from an approved template\n3. At least one connected knowledge source\n4. Data retention of 30 days or less\n5. Follows the AI use policy";
  const { context, page } = await open(browser, { settings: { demoTarget: "assistant" }, participants: TWO, reply: (member, request) => {
    if (request.task !== "parseObjective") return placing(request, {});
    return nothingRead(member === "local/b" ? { requirements: [{ id: "x", text: "Follows the AI use policy", kind: "field", keywords: [], judgment: true }] } : {});
  } });
  await plan(page, { objective });
  const program = await programOf(page);
  const step = program.workflow.steps.find((s) => s.requirementIds.includes("r5"));
  const r5 = program.ensemble.items.find((x) => x.id === "judgment:r5");
  record("a model's flag on what the last step fills is in the program's requirements", step?.commit === true && r5.answers.map((a) => a.member).join() === "model:local/b" && program.parsed.requirements.find((r) => r.id === "r5").judgment === true, `${step?.title} · ${JSON.stringify(r5)}`);
  // The person answers the rest and leaves the box. Where the run gets to an approval nevertheless, it is denied.
  await start(page);
  const approval = await untilApproval(page, { answers: { ...ASSISTANT_PERSON, [POLICY]: undefined }, done: page.getByTestId("simple-result") });
  if (approval) await approval.getByRole("button", { name: "Deny", exact: true }).click();
  await page.getByTestId("simple-result").waitFor({ timeout: 120000 });
  const { run, entered } = await lastRun(page);
  record("the run does not enter it by itself, and does not submit", run.outcome !== "completed" && entered.length > 0 && !entered.includes(POLICY), `${run.outcome} · entered ${entered.join(", ")}`);
  await context.close();
}

// ── 9 The three readings by the rules on the other four default objectives ──
async function measure(browser, crm) {
  const said = { crm };
  for (const target of ["billing", "data", "erp", "assistant"]) {
    const { context, page } = await open(browser, { settings: { demoTarget: target, plannerPreference: "ensemble" } });
    await plan(page);
    const { ensemble } = await programOf(page);
    said[target] = ensemble.disputes.map((d) => `${d.itemId}: ${d.options.map((o) => `${o.label} (${o.members.join("+")})`).join(" | ")}`);
    console.log(`     ${target}: ${ensemble.members.length} readers, ${ensemble.items.length} items, ${ensemble.disputes.length} disputes · ${await text(page.getByTestId("reading-line"))}`);
    await context.close();
  }
  record("the three readings by the rules plan each default objective; they disagree about one requirement of the CRM's and nothing else", said.crm.length === 1 && /^mapping:r2: Funding stage on New opportunity .*Status on Leads/.test(said.crm[0]) && ["billing", "data", "erp", "assistant"].every((t) => said[t].length === 0), JSON.stringify(said));
}

(async () => {
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH || undefined });
  const only = process.env.PART?.split(",");
  const part = async (name, run) => (!only || only.includes(name) ? run() : undefined);
  try {
    const rulesPlan = await part("default", () => byDefault(browser));
    await part("one", () => oneModel(browser));
    await part("agree", () => agree(browser, rulesPlan));
    const crm = await part("keyboard", () => byKeyboard(browser));
    await part("disagree", () => disagree(browser));
    await part("silent", () => silent(browser));
    await part("form", () => whichForm(browser));
    await part("flagged", () => flagged(browser));
    await part("measure", () => measure(browser, crm ?? []));
    record("no page error", errors.length === 0, errors.join(" ; "));
  } catch (e) {
    record("the spec ran to its end", false, e.stack || e.message);
  } finally {
    await browser.close();
  }
  console.log(failed ? `\n${failed} check(s) failed` : "\nALL PASS");
  process.exit(failed ? 1 : 0);
})();
