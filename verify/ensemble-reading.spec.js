// Whose list a plan is made from, and what belongs to a requirement by its words (review round 2 of the wiring). The models are
// played in the page (fixtures/ensemble-mock.js); no model is called.
//   Run: BASE_URL=http://localhost:3000 node verify/ensemble-reading.spec.js   (PART=proposal,moved for some of it)
const fs = require("fs");
const os = require("os");
const path = require("path");
const { chromium } = require("playwright");
const { mockEnsemble, nothingRead, placing } = require("./fixtures/ensemble-mock.js");
const { mockJev } = require("./fixtures/jev-mock.js");

const BASE = process.env.BASE_URL || "http://localhost:3000";
let failed = 0;
function record(name, ok, detail = "") {
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${!ok && detail ? ` — ${String(detail).slice(0, 900)}` : ""}`);
  if (!ok) failed += 1;
}
const errors = [];
const TWO = [{ provider: "local", model: "a" }, { provider: "local", model: "b" }];
const KEY = "synforma-store-v1";
const stored = (page) => page.evaluate((k) => JSON.parse(localStorage.getItem(k) || "{}").state || {}, KEY);
const programOf = async (page) => Object.values((await stored(page)).programs)[0];
const text = async (locator) => (await locator.innerText()).replace(/\s+/g, " ").trim();
const view = (page, name) => page.getByTestId("demo-view-toggle").getByText(name).click();
const line = (text, over = {}) => ({ id: "r1", text, kind: "field", keywords: [], judgment: false, expectation: { fieldHint: text }, ...over });
const fieldOf = (program, id) => program.workflow.steps.flatMap((s) => s.actions).find((a) => a.value === `{{req:${id}}}`)?.targetName;
const change = (page, edit) => page.evaluate(([k, code]) => { const s = JSON.parse(localStorage.getItem(k)); new Function("state", "program", code)(s.state, Object.values(s.state.programs)[0]); localStorage.setItem(k, JSON.stringify(s)); }, [KEY, edit]);

async function open(browser, { settings = {}, participants, reply } = {}) {
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const page = await context.newPage();
  page.on("pageerror", (e) => errors.push(e.message));
  const asked = participants ? await mockEnsemble(context, participants, reply) : [];
  await page.goto(`${BASE}/`, { waitUntil: "domcontentloaded" });
  await page.evaluate(([k, s]) => { localStorage.clear(); localStorage.setItem(k, JSON.stringify({ state: { settings: s }, version: 0 })); }, [KEY, settings]);
  return { context, page, asked };
}
const connected = (page) => page.getByTestId("simple-connect-status").filter({ hasText: "Connected" }).waitFor({ timeout: 60000 });
/** Waits for another plan than the one of `before`. */
const planned = async (page, before) => {
  await page.waitForFunction(([k, id]) => { const p = Object.values(JSON.parse(localStorage.getItem(k) || "{}").state?.programs ?? {})[0]; return p?.workflow && p.workflow.id !== id && p.status === "understood"; }, [KEY, before], { timeout: 240000 });
  await page.waitForTimeout(700);
};
async function discover(page) {
  const before = (await programOf(page))?.workflow?.id;
  await page.getByTestId("simple-discover").click();
  await planned(page, before);
}
async function plan(page, objective) {
  await page.goto(`${BASE}/demo`, { waitUntil: "networkidle", timeout: 120000 });
  await connected(page);
  if (objective) await page.getByTestId("simple-objective-text").fill(objective);
  await discover(page);
}
async function understand(page) {
  await view(page, "Advanced");
  await page.getByRole("button", { name: /Understand/ }).first().click();
  await page.getByTestId("evidence-section").waitFor();
  await page.waitForTimeout(300);
}
const question = (page, item) => page.locator(`[data-testid="dispute"][data-item="${item}"]`);
async function rule(page, item, name) {
  await question(page, item).getByRole("button", { name }).click();
  await page.locator(`[data-testid="dispute"][data-item="${item}"][data-status="ruled"]`).waitFor({ timeout: 90000 });
  await page.waitForTimeout(300);
}

const SENTENCE = "Handle every converted lead well.";
const LISTS = { "local/a": [line("Next step"), line("Competitors", { judgment: true, expectation: { fieldHint: "Competitors", acceptedValues: ["None identified"] } })], "local/b": [line("The next step is written down")] };

// ── 1 A sentence, two readers, a proposal; accepted, kept, read again, and brought back from a file ──
async function proposal(browser) {
  let lists = LISTS;
  const { context, page, asked } = await open(browser, { participants: TWO, reply: (member, request) => (request.task === "parseObjective" ? nothingRead({ requirements: lists[member] }) : placing(request, member === "local/a" ? { r1: "Qualification notes" } : {})) });
  await plan(page, SENTENCE);
  const simple = await text(page.getByTestId("reading-line"));
  record("34: beside the button that plans, whom that asks", /^Planning sends the objective, .* to local · a, local · b\.$/.test(await text(page.getByTestId("plan-asks"))), await text(page.getByTestId("plan-asks")));
  const first = await programOf(page);
  record("21, safety-r2-1: nothing is planned from a list that only readers wrote, and the Simple view says so", first.workflow.steps.length === 0 && first.parsed.requirements.length === 0 && /^Nothing is planned yet/.test(simple) && (await page.getByTestId("simple-run").isDisabled()) && asked.slice().sort().join() === "parseObjective local/a,parseObjective local/b", `${simple} ${asked.join()}`);
  await page.getByTestId("reading-line-open").click();
  const block = page.getByTestId("reading-question");
  await block.waitFor();
  await page.locator('[data-testid="reading-end"][data-plain="true"]').first().waitFor({ timeout: 20000 });
  const asks = await text(block);
  record("23: the page asks whether the first reader's list is what the person means, with what it accepts and where its plan ends", asks.includes("Is this what you mean?") && /As local · a reads your objective, a record needs: Next step .*Competitors accepted: None identified local · a calls this a person’s judgment/.test(asks) && /A plan from this list ends here: Create opportunity on New opportunity\./.test(asks) && /1 other reader wrote another list: The list of local · b/.test(asks) && /to local · a, local · b\./.test(await text(block.getByTestId("reading-asks").first())), asks);
  record("the way from the Simple view ends at the question", (await page.evaluate(() => document.activeElement?.id)) === "reading-question");
  record("22: no ruling can be given meanwhile", (await page.getByTestId("rulings").count()) === 0 && /no step runs until you accept a list/.test(asks));

  await block.getByRole("button", { name: "Accept this list, as local · a reads the objective" }).focus();
  await page.keyboard.press("Enter");
  await planned(page, first.workflow.id);
  const mine = await programOf(page);
  const own = await text(page.getByTestId("accepted-list"));
  record("24: accepted, it is the person's list, with whose reading it was and when", mine.parsed.requirements.map((r) => r.text).join() === "Next step,Competitors" && mine.accepted.by === "you" && mine.accepted.reader === "local · a" && /^Your list, as local · a read your objective; accepted by you on /.test(own) && mine.workflow.steps.length > 0, own);
  record("and only where the requirements go was asked then", asked.length === 4 && asked.slice(2).every((x) => x.startsWith("mapFields")), asked.join());
  record("the focus goes to the list", (await page.evaluate(() => document.activeElement?.id)) === "requirements-heading", await page.evaluate(() => document.activeElement?.outerHTML.slice(0, 150)));
  const evidence = await text(page.getByTestId("evidence-panel"));
  record("35, honesty-r2-4: the evidence says that the person accepted it, and nowhere that the objective states it", /A qualified record requires: Next step \(your list, as local · a read your objective; accepted by you on \d{4}-\d\d-\d\d\)/.test(evidence) && !/Stated in the objective/.test(evidence), evidence.slice(0, 700));
  record("honesty-5: the Readers section names who read the list", /local · a read one into it, you accepted it on/.test(await text(page.getByTestId("readers-list-written"))));

  await rule(page, "mapping:r1", /^None of these/);
  // Another wording from the readers, and one of them gone: the list does not move.
  lists = { "local/a": [line("Something else")], "local/b": [line("And more")] };
  await view(page, "Simple");
  await discover(page);
  const later = await programOf(page);
  record("25, rules-r2-2, rules-r2-4: a later plan keeps the list, what a person took on and the judgments, and asks nobody to read the objective", later.parsed.requirements.map((r) => `${r.text} ${r.judgment}`).join() === "Next step true,Competitors true" && later.rulings.length === 1 && asked.slice(4).every((x) => x.startsWith("mapFields")), `${JSON.stringify(later.parsed.requirements.map((r) => r.text))} ${asked.join()}`);

  // A file brings it back as somebody else's.
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "synforma-")), "export.json");
  fs.writeFileSync(file, JSON.stringify({ exportedAt: new Date().toISOString(), ...(await stored(page)) }));
  await page.goto(`${BASE}/settings`, { waitUntil: "networkidle" });
  await page.locator('input[type="file"]').first().setInputFiles(file);
  await page.getByRole("dialog").getByRole("button", { name: /import|replace/i }).last().click();
  await page.waitForTimeout(500);
  await page.goto(`${BASE}/demo`, { waitUntil: "networkidle" });
  await understand(page);
  const filed = await text(page.getByTestId("reading-question"));
  record("24: in an imported program it was accepted in the file, and waits to be accepted again", /This list came with an imported file\. Whoever made the file accepted it there on/.test(filed) && /Next step/.test(filed), filed);
  await page.getByTestId("reading-question").getByRole("button", { name: /^Accept this list/ }).click();
  await planned(page, later.workflow.id);
  record("24: accepted again, it is", (await programOf(page)).accepted.imported === undefined && (await page.getByTestId("accepted-list").count()) === 1);

  // Reading it anew says first what ends, and then asks.
  const card = page.getByTestId("own-list");
  await card.locator("summary").click();
  const warns = await text(page.getByTestId("read-again"));
  record("25: “Read my objective again” says beforehand that the list and its rulings end, and who is asked", /This ends: The list you accepted on .*“Next step”: that you do this yourself.*This sends the objective to local · a, local · b\./.test(warns), warns);
  const before = asked.length;
  const old = (await programOf(page)).workflow.id;
  await page.getByRole("button", { name: "Read my objective again" }).click();
  await planned(page, old);
  const anew = await programOf(page);
  record("25: then they are gone, and there is a new proposal", anew.accepted === undefined && anew.rulings.length === 0 && anew.proposals[0].requirements[0].text === "Something else" && asked.slice(before).sort().join() === "parseObjective local/a,parseObjective local/b", asked.slice(before).join());
  record("and the focus is at the question", (await page.evaluate(() => document.activeElement?.id)) === "reading-question", await page.evaluate(() => document.activeElement?.outerHTML.slice(0, 150)));
  await context.close();
}

// ── 2 One model without the ensemble ──
async function oneModel(browser) {
  const { context, page } = await open(browser, {});
  const model = { configured: true, provider: "claude", model: "c" };
  const jobs = { parseObjective: model, mapFields: model, diagnose: model, composeAssistance: model };
  const sent = [];
  await context.route("**/api/planner/status", (route) => route.fulfill({ json: { ...model, jobs, models: [model] } }));
  await context.route("**/api/planner", (route) => {
    const request = route.request().postDataJSON();
    sent.push(request.task);
    return route.fulfill({ json: { result: request.task === "parseObjective" ? nothingRead({ requirements: LISTS["local/a"] }) : placing(request, {}), ...model, attempts: 1, latencyMs: 5 } });
  });
  await plan(page, SENTENCE);
  const first = await programOf(page);
  record("21: one model's list is a proposal too", first.workflow.steps.length === 0 && first.proposals[0].reader === "claude · c" && sent.join() === "parseObjective", sent.join());
  await understand(page);
  await page.getByRole("button", { name: /^Accept this list, as claude · c/ }).click();
  await planned(page, first.workflow.id);
  const mine = await programOf(page);
  record("24, 25: accepted, it is the list of every later plan, and the objective is not read again", mine.parsed.requirements.length === 2 && mine.workflow.steps.length > 0 && sent.join() === "parseObjective,mapFields", sent.join());
  await context.close();
}

// ── 3 What belongs to a requirement goes with its words ──
async function moved(browser) {
  const { context, page } = await open(browser, { participants: TWO, reply: (member, request) => (request.task === "parseObjective" ? nothingRead() : placing(request, member === "local/a" ? Object.fromEntries(request.parsed.requirements.filter((r) => /^Competitors/.test(r.text)).map((r) => [r.id, "Qualification notes"])) : {})) });
  await plan(page);
  await understand(page);
  await rule(page, "mapping:r4", /^Use this field: Qualification notes/);
  await rule(page, "mapping:r2", /^Use this field: Funding stage/);
  await view(page, "Simple");
  const box = page.getByTestId("simple-objective-text");
  const was = await box.inputValue();
  await box.fill(was.replace("1. ", "1. Partner channel registered\n2. "));
  await page.waitForTimeout(400);
  record("27, honesty-r2-5: a line above ends nothing, and the page names nothing", (await page.getByTestId("lost-rulings").getAttribute("data-lost")) === "0", await text(page.getByTestId("lost-rulings")));
  await discover(page);
  const program = await programOf(page);
  const ids = Object.fromEntries(program.parsed.requirements.map((r) => [r.text.split(" ")[0], r.id]));
  await understand(page);
  const statuses = await page.locator('[data-testid="rulings"] [data-status]').evaluateAll((els) => els.map((e) => `${e.dataset.item} ${e.dataset.status}`));
  record("26, rules-r2-3: planned, both rulings are followed under the requirements' new numbers", fieldOf(program, ids.Competitors) === "Qualification notes" && statuses.includes(`mapping:${ids.Competitors} ruled`) && statuses.includes(`mapping:${ids.Budget} ruled`) && !/No requirement of the plan has these words/.test(await text(page.getByTestId("rulings"))), `${JSON.stringify(ids)} ${statuses.join()}`);
  await context.close();
}

// ── 4 A reload while several readers plan ──
async function interrupted(browser) {
  let hang = false;
  const { context, page } = await open(browser, { settings: { plannerPreference: "heuristic" }, participants: TWO, reply: () => (hang ? "hang" : nothingRead()) });
  await plan(page);
  const before = await programOf(page);
  await change(page, 'state.settings.plannerPreference = "ensemble"');
  await page.reload({ waitUntil: "networkidle" });
  await view(page, "Advanced");
  await page.getByRole("button", { name: /Objective/ }).first().click();
  hang = true;
  const box = page.locator("#objective");
  await box.fill(`${await box.inputValue()}\n6. Partner channel registered`);
  await page.getByTestId("replan").click();
  await page.waitForTimeout(1500);
  const during = await programOf(page);
  await page.reload({ waitUntil: "networkidle" });
  await view(page, "Simple");
  const after = await programOf(page);
  record("rules-r2-7: a plan that stays until the next one is there keeps its planner, its objective and its steps", [during, after].every((p) => p.planner === "heuristic" && p.objectiveText === before.objectiveText && p.workflow.id === before.workflow.id && p.status === before.status) && (await page.getByTestId("reading-line").count()) === 0, `${during.planner} ${after.planner} ${after.status}`);
  await context.close();
}

// ── 5 A reader's flag in later plans ──
async function flags(browser) {
  const flagged = (request) => nothingRead({ requirements: request.objectiveText.split("\n").flatMap((l) => (/^\d+\. Competitors/.test(l) ? [{ id: "r1", text: l.replace(/^\d+\. /, ""), kind: "field", keywords: [], judgment: true, expectation: { fieldHint: "Competitors", acceptedValues: ["None identified"] } }] : [])) });
  const { context, page } = await open(browser, { participants: TWO, reply: (member, request) => (request.task === "parseObjective" ? (member === "local/a" ? flagged(request) : nothingRead()) : placing(request, {})) });
  await plan(page);
  const judged = async () => (await programOf(page)).parsed.requirements.find((r) => /^Competitors/.test(r.text))?.judgment;
  const first = (await programOf(page)).flagged;
  record("29: a reader's flag is stored with who set it", (await judged()) === true && first.length === 1 && first[0].by.join() === "local · a", JSON.stringify(first));
  await change(page, 'state.settings.plannerPreference = "heuristic"');
  await page.reload({ waitUntil: "networkidle" });
  await view(page, "Simple");
  await connected(page);
  await discover(page);
  await understand(page);
  record("29, honesty-r2-6: it holds when the rules plan, and the page says where it comes from", (await judged()) === true && /called a judgment by local · a on .*, kept/.test(await text(page.getByTestId("requirement-flagged-before"))));
  await view(page, "Simple");
  const box = page.getByTestId("simple-objective-text");
  await box.fill((await box.inputValue()).replace("Competitors recorded", "Rivals recorded"));
  await page.locator('[data-testid="lost-rulings"][data-lost="1"]').waitFor({ timeout: 10000 });
  const note = await text(page.getByTestId("lost-rulings"));
  await discover(page);
  const after = await programOf(page);
  record("27: reworded, it ends, and the page had named it", /that local · a called it a judgment/.test(note) && after.flagged.length === 0 && !after.parsed.requirements.find((r) => /^Rivals/.test(r.text)).judgment, note);
  await context.close();
}

/** "Plan again" takes its own panel away while it plans. */
async function again(browser) {
  const { context, page } = await open(browser, { settings: { plannerPreference: "ensemble" } });
  await plan(page);
  await change(page, 'program.workflow.id = "wf_else"');
  await page.reload({ waitUntil: "networkidle" });
  await understand(page);
  const button = page.locator('[data-testid="open-point"][data-status="replaced"]').getByRole("button", { name: /^Plan again/ });
  await page.waitForTimeout(1500);
  await button.focus();
  await page.keyboard.press("Enter");
  await planned(page, "wf_else");
  record("honesty-r2-11: after “Plan again” the focus is on the questions of the new plan", (await page.evaluate(() => document.activeElement?.dataset.testid)) === "rulings", await page.evaluate(() => document.activeElement?.outerHTML.slice(0, 150)));
  await context.close();
}

// ── 6 Without the ensemble ──
async function without(browser) {
  const { context, page } = await open(browser, {});
  await plan(page);
  const box = page.getByTestId("simple-objective-text");
  await box.fill(`${await box.inputValue()}\n6. Partner channel registered`);
  await page.waitForTimeout(400);
  record("honesty-r2-9: an edit says nothing of readers where there are none", (await text(page.getByTestId("lost-rulings"))) === "" && (await page.getByTestId("plan-asks").count()) === 0 && ((await programOf(page)).flagged ?? []).length === 0);
  await box.fill(SENTENCE);
  await discover(page);
  record("21: nor is a sentence that only the rules read a question", (await page.getByTestId("reading-line").count()) === 0 && (await programOf(page)).proposals === undefined);
  await understand(page);
  record("and the page has neither question nor list of its own", (await page.getByTestId("reading-question").count()) === 0 && (await page.getByTestId("own-list").count()) === 0);
  await context.close();
}

// ── 7 The decision model's calls ──
async function calls(browser) {
  const { context, page } = await open(browser, { settings: { plannerPreference: "ensemble" } });
  await mockJev(context, { "Zorblax quux recorded": "Decision timeline", __judgment: [] });
  const posts = [];
  await context.on("request", (r) => r.method() === "POST" && /\/api\/decide$/.test(r.url()) && posts.push(r.postDataJSON()));
  await page.goto(`${BASE}/demo`, { waitUntil: "networkidle" });
  await connected(page);
  await page.getByTestId("simple-objective-text").fill("I want reps to create an opportunity from a lead.\n1. Next step\n2. Zorblax quux recorded");
  await discover(page);
  await understand(page);
  const { decisions } = (await programOf(page)).ensemble.budget;
  const budget = await text(page.getByTestId("readers-budget"));
  record("36, honesty-r2-7: the budget line counts the decision model's calls", decisions > 0 && decisions <= posts.length && budget.includes(`and ${decisions} call${decisions === 1 ? "" : "s"} to the decision model`), `${decisions} ${posts.length} ${budget}`);
  await context.close();
}

(async () => {
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH || undefined });
  const only = process.env.PART?.split(",");
  const parts = { proposal, oneModel, moved, interrupted, flags, again, without, calls };
  try {
    for (const [name, run] of Object.entries(parts)) {
      if (only && !only.includes(name)) continue;
      try {
        await run(browser);
      } catch (e) {
        record(`${name} ran to its end`, false, e.stack || e.message);
      }
    }
    record("no page error", errors.length === 0, errors.join(" ; "));
  } finally {
    await browser.close();
  }
  console.log(failed ? `\n${failed} check(s) failed` : "\nALL PASS");
  process.exit(failed ? 1 : 0);
})();
