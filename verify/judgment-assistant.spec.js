// Get It Done on the workspace assistant, on both interface versions: its default objective asks for a template and a
// reviewer, which are a person's to choose. Synforma enters the rest, ends where a screen needs the person, and names who
// reviews as left in the approval. The person plays their part in the application itself.
// Run from synforma/: CHROMIUM_PATH=/path/to/chrome node verify/judgment-assistant.spec.js (server on :3000).
const { chromium } = require("playwright");
const { ASSISTANT_PERSON } = require("./fixtures/judgment");
const BASE = process.env.BASE_URL || "http://localhost:3000";
let failed = 0;
const check = (name, ok, detail = "") => { console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail && !ok ? ` — ${String(detail).slice(0, 600)}` : ""}`); if (!ok) failed += 1; };
const words = (t) => t.replace(/\s+/g, " ");

const NAME = "Support triage helper";
/** What each version calls the button that leads to the next screen. */
const VERSIONS = { v1: "Next", v2: "Continue" };

/** A program for the assistant as Mission Control would store it: discovered and planned by the rules, on the first version. */
async function makeProgram(page) {
  await page.goto(`${BASE}/dev/engine?target=assistant`, { waitUntil: "networkidle", timeout: 120000 });
  await page.waitForFunction(() => Boolean(window.__synforma));
  return page.evaluate(async () => {
    const api = window.__synforma;
    await api.discover();
    await api.plan();
    const now = Date.now();
    const program = { id: "p1", context: api.defaultContext(), title: api.parsed.title, objectiveText: api.target.objective, application: { name: api.target.name, baseUrl: api.target.baseUrl }, parsed: api.parsed, workflow: api.workflow, graphId: api.graph.id, status: "active", planner: "heuristic", createdAt: now, updatedAt: now };
    return JSON.parse(JSON.stringify({ program, graph: api.graph, states: api.states }));
  });
}

async function openRun(page, seed, version) {
  await page.goto(`${BASE}/sandbox/assistant/settings?ui=${version}`, { waitUntil: "networkidle" });
  await page.evaluate(({ program, graph, states, version }) => {
    const state = { programs: { [program.id]: program }, graphs: { [graph.id]: graph }, discoveries: { [program.id]: states }, runs: {}, events: [], signals: [], hypotheses: {}, interventions: {}, audit: [], approvals: {}, proficiency: {}, claims: {}, ledger: [], contracts: {}, activeProgramId: program.id, settings: { plannerPreference: "auto", assistancePreference: "work_with_me", interactionSensing: true, sensingPaused: false, hesitationThresholdMs: 30000, requireApprovalForCommit: true, treatmentShare: 1 } };
    localStorage.setItem("synforma-store-v1", JSON.stringify({ state, version: 0 }));
    localStorage.removeItem("lumen-workspace-db");
    localStorage.setItem("lumen-ui-version", version);
  }, { ...seed, version });
  await page.goto(`${BASE}/employee`, { waitUntil: "networkidle" });
  await page.waitForFunction(() => { const b = document.querySelector('[data-testid="start-run"]'); return b && !b.disabled; }, null, { timeout: 30000 });
  await page.getByTestId("start-run").click();
  await page.getByTestId("run-status-row").waitFor();
}

const events = (page) => page.evaluate(() => JSON.parse(localStorage.getItem("synforma-store-v1") || "{}").state?.events ?? []);
/** The message of the `n`th Get It Done that ended on a screen it could not pass. */
async function endedText(page, n) {
  const ended = (list) => list.filter((e) => e.data?.via === "get_it_done" && e.data?.failed).map((e) => e.message);
  for (let i = 0; i < 240; i++) {
    const all = ended(await events(page));
    if (all.length >= n) return all[n - 1];
    await page.waitForTimeout(250);
  }
  return "";
}
const created = (page) => page.evaluate((name) => Object.values(JSON.parse(localStorage.getItem("lumen-workspace-db") || "{}")).flatMap((v) => (Array.isArray(v) ? v : [])).filter((x) => x.name === name), NAME);

async function getItDone(browser, seed, version) {
  const next = VERSIONS[version];
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const page = await context.newPage();
  page.on("pageerror", (e) => check(`${version}: no page error`, false, e.message));
  await openRun(page, seed, version);
  const app = page.frameLocator('iframe[title="Lumen Workspace"]');
  const dialog = page.getByTestId("approval-dialog");

  await page.getByTestId("get-it-done").click();
  const ended = await endedText(page, 1);
  const template = app.getByRole("combobox", { name: "Instruction template", exact: true });
  await template.waitFor();
  check(`${version}: Get It Done ends where the template is asked for, names it and submits nothing`, /Instruction template/.test(ended) && /Synforma submitted nothing/.test(ended), ended);
  check(`${version}: the template and the instructions are left empty`, (await template.inputValue()) === "" && (await app.getByRole("textbox", { name: "Instructions", exact: true }).inputValue()) === "");

  // The person chooses the template; the application fills in its text.
  await template.selectOption(ASSISTANT_PERSON["Instruction template"]);
  await app.getByRole("button", { name: next, exact: true }).click();
  await template.waitFor({ state: "hidden" });
  await page.waitForTimeout(800);
  await page.getByTestId("get-it-done").click();
  await dialog.waitFor({ timeout: 60000 });
  const asked = words(await dialog.textContent());
  check(`${version}: the approval names the reviewer as left for the person`, /Reviewer/.test(words(await page.getByTestId("approval-left-for-you").textContent())), asked);
  check(`${version}: it shows what Synforma entered for a requirement`, /Data retention/.test(asked) && !/Natarajan|Okafor|Marin/.test(asked), asked);
  check(`${version}: nothing is created before the person agrees`, (await created(page)).length === 0);

  await page.getByTestId("deny-commit").click();
  // On the second version the retention is on a tab of its own; the reviewer and the box are on the first one.
  const summaryTab = app.getByRole("tab", { name: "Summary" });
  if (await summaryTab.count()) await summaryTab.click();
  const reviewer = app.getByRole("combobox", { name: "Reviewer", exact: true });
  const policy = app.getByRole("checkbox", { name: "I confirm this project follows the AI use policy" });
  check(`${version}: nobody is chosen and nothing is confirmed in the form`, (await reviewer.inputValue()) === "" && !(await policy.isChecked()));
  await policy.check();
  await reviewer.selectOption(ASSISTANT_PERSON.Reviewer);
  await page.waitForTimeout(400);
  await page.getByTestId("reopen-approval").click();
  await dialog.waitFor();
  await page.getByTestId("approve-commit").click();
  await page.getByTestId("completion-card").waitFor({ timeout: 60000 }).catch(() => {});
  const [project, ...more] = await created(page);
  check(`${version}: the project has the person's reviewer and template`, !more.length && project?.reviewer === ASSISTANT_PERSON.Reviewer && JSON.stringify(project).includes(ASSISTANT_PERSON["Instruction template"]), JSON.stringify(project));
  const summary = await page.getByTestId("completion-summary").textContent({ timeout: 5000 }).catch(() => "no completion card");
  check(`${version}: the run is verified 5 of 5`, summary.includes("5 of 5"), summary);
  const left = (await events(page)).filter((e) => e.data?.skippedJudgment).map((e) => e.data.skippedJudgment);
  check(`${version}: the run's events say which fields were left`, ["Instruction template", "Reviewer"].every((n) => left.includes(n)), left.join());
  await context.close();
}

(async () => {
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH || undefined });
  const page = await browser.newPage();
  const seed = await makeProgram(page);
  const flagged = seed.program.parsed.requirements.filter((r) => r.judgment).map((r) => r.text).join(" | ");
  check("the default objective asks the person for the template and the reviewer, and for nothing else", flagged === "Instructions from an approved template | A reviewer assigned", flagged);
  await page.close();
  for (const version of Object.keys(VERSIONS)) await getItDone(browser, seed, version).catch((e) => check(`${version}: the run went through`, false, e.message));
  await browser.close();
  console.log(failed ? `\n${failed} check(s) failed` : "\nALL PASS");
  process.exit(failed ? 1 : 0);
})();
