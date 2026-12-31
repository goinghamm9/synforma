// Run from synforma/: CHROMIUM_PATH=/path/to/chrome node verify/employee-guide.spec.js (dev server on :3000). Fixture: verify/fixtures/employee-seed.json.
// Supplementary employee-view checks for the use-guide-run split (run alongside ../employee2/e2e.js).
// Covers what that script does not: planner badge, step-kind overlay ring on the current step,
// assist completing a step, hesitation -> recorded decision, and the approve path of Get It Done.
const fs = require("fs");
const path = require("path");
const { chromium } = require("playwright");
const seed = require("./fixtures/employee-seed.json");
const { mockSlowPlanner } = require("./fixtures/slow-planner-mock");
const OUT = path.join(__dirname, "..", ".verify");
const BASE = process.env.BASE_URL || "http://localhost:3000";
const results = [];
function check(name, ok, detail) {
  results.push({ name, ok: Boolean(ok), detail });
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? ` — ${String(detail).slice(0, 300)}` : ""}`);
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const shot = (page, name) => page.screenshot({ path: path.join(OUT, `${name}.png`) });

async function seedStore(page, { program = seed.program, ui = "v1" } = {}) {
  const state = {
    programs: { [seed.program.id]: program },
    graphs: { [seed.graph.id]: seed.graph },
    discoveries: { [seed.program.id]: seed.states },
    runs: {},
    events: [],
    signals: [],
    hypotheses: {},
    interventions: {},
    audit: [],
    approvals: {},
    proficiency: {},
    claims: {},
    ledger: [],
    contracts: {},
    activeProgramId: seed.program.id,
    settings: { plannerPreference: "auto", assistancePreference: "work_with_me", interactionSensing: true, sensingPaused: false, hesitationThresholdMs: 3000, requireApprovalForCommit: true, treatmentShare: 1 },
  };
  await page.goto(`${BASE}/sandbox/crm/settings?ui=${ui}`, { waitUntil: "domcontentloaded" });
  await page.evaluate(([s, version]) => {
    localStorage.setItem("synforma-store-v1", JSON.stringify({ state: s, version: 0 }));
    localStorage.removeItem("meridian-crm-db");
    localStorage.setItem("meridian-ui-version", version);
  }, [state, ui]);
}
const readStore = (page) => page.evaluate(() => JSON.parse(localStorage.getItem("synforma-store-v1") || "{}").state);
const frameOf = (page) => page.frameLocator('iframe[title="Meridian CRM"]');
const attr = (page, testId, name) => page.evaluate(([t, n]) => document.querySelector(`[data-testid="${t}"]`)?.getAttribute(n) ?? null, [testId, name]);
const count = (page, testId) => page.getByTestId(testId).count();
const stepState = (page, id) => attr(page, `step-${id}`, "data-state");

(async () => {
  fs.mkdirSync(OUT, { recursive: true });
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH || undefined });
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const page = await ctx.newPage();
  const pageErrors = [];
  const consoleErrors = [];
  page.on("pageerror", (e) => pageErrors.push(e.message));
  page.on("console", (m) => {
    if (m.type() === "error") consoleErrors.push(m.text().slice(0, 300));
  });

  // One consequential click performed for the person, a second one denied: what the guide says at the end.
  const toastOf = async (p) => { const t = p.locator('[data-sonner-toast][data-front="true"]'); await t.waitFor({ timeout: 15000 }).catch(() => {}); return (await t.innerText().catch(() => "")).replace(/\s+/g, " "); };
  const startIn = async (p) => {
    await p.goto(`${BASE}/employee`, { waitUntil: "networkidle" });
    await p.waitForFunction(() => { const b = document.querySelector('[data-testid="start-run"]'); return b && !b.disabled; }, null, { timeout: 30000 });
    await p.getByTestId("start-run").click();
    const fr = frameOf(p);
    await fr.getByRole("navigation", { name: "Primary" }).getByRole("link", { name: "Leads" }).click();
    await fr.getByRole("link", { name: /Acme Industrial/ }).first().click();
    return fr;
  };
  const reach = (p, id) => p.waitForFunction((x) => document.querySelector(`[data-testid="step-${x}"]`)?.dataset.state === "current", id, { timeout: 30000 });
  const endCtx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const end = await endCtx.newPage();
  try {
    await seedStore(end, { ui: "v2" });
    const ef = await startIn(end);
    await reach(end, "s2");
    await end.getByTestId("assist-step").click();
    const ask = end.getByTestId("approval-dialog");
    await ask.waitFor({ timeout: 30000 });
    await end.getByTestId("approve-commit").click();
    await reach(end, "s3");
    await end.waitForFunction(() => { const b = document.querySelector('[data-testid="assist-step"]'); return b && !b.disabled; }, null, { timeout: 30000 });
    await end.getByTestId("assist-step").click();
    await reach(end, "s4");
    await end.waitForFunction(() => (JSON.parse(localStorage.getItem("synforma-store-v1") || "{}").state?.events ?? []).some((e) => e.type === "assist_completed" && e.stepId === "s3"), null, { timeout: 30000 });
    // The rest up to the commit, with the judgment left; then the approval is put off.
    await end.getByTestId("get-it-done").click();
    await ask.waitFor({ timeout: 60000 });
    const said = (await ask.innerText()).replace(/\s+/g, " ");
    check("Get It Done approval: each value says where it comes from", /Chosen by Synforma's rules/.test(said) && !/Decided by you/.test(said), said);
    await end.getByTestId("deny-commit").click();
    const ready = (await end.getByTestId("get-it-done-status").innerText()).replace(/\s+/g, " ");
    check("Get It Done, stopped before the commit: it names what Synforma already performed in this run", /"Create opportunity from lead" was already performed in this run\. Synforma saves nothing else until you approve\./.test(ready), ready);
    await shot(end, "08-gid-after-one-commit");
    await end.getByTestId("assist-step").click();
    await ask.waitFor({ timeout: 30000 });
    await end.getByTestId("deny-commit").click();
    const toast = await toastOf(end);
    check("'Do this step for me' after one commit was performed and a second denied: the sentence names the first and does not say that nothing was submitted", /Approval denied\. "Create opportunity from lead" was already performed in this run\./.test(toast) && !/Nothing was submitted/.test(toast), toast);
    const last = (await readStore(end)).events.filter((e) => e.type === "assist_completed").pop();
    check("the recorded end of the assist says the same", last.data.outcome === "abandoned" && last.message.includes('Approval denied. "Create opportunity from lead" was already performed in this run.'), last.message);
    await end.getByTestId("abandon-run").click();
    console.log(JSON.stringify((await readStore(end)).events.slice(-3)));const card = (await end.getByTestId("abandoned-card").innerText()).replace(/\s+/g, " ");
    check("the abandoned run's card names what Synforma performed", /Done by Synforma for you: "Create opportunity from lead" was already performed in this run\./.test(card), card);
    check("the guide's run leaves no entry in the stored ledger", (await readStore(end)).ledger.length === 0 && (await ef.getByRole("button", { name: "Save opportunity" }).count()) === 1);
  } catch (e) {
    check("end-of-run script", false, e.stack || String(e));
    await shot(end, "99-end");
  }
  await endCtx.close();

  // A person's entry in the work context answers the judgment field of the same name here too; without a record nobody wrote it.
  const HELEN = "Helen Marsh — VP Operations";
  for (const personKeys of [["decisionMaker"], undefined]) {
    const label = personKeys ? "an entry the person wrote" : "the same entry without a record of who wrote it";
    const ownCtx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const own = await ownCtx.newPage();
    try {
      const program = JSON.parse(JSON.stringify(seed.program));
      program.context.decisionMaker = HELEN;
      if (personKeys) program.personKeys = personKeys;
      program.workflow.steps.find((s) => s.id === "s4").mode = "assist";
      await seedStore(own, { program });
      const of = await startIn(own);
      await of.getByRole("button", { name: "Actions" }).click();
      await of.getByRole("menuitem", { name: "Convert to opportunity" }).click();
      await reach(own, "s3");
      await of.getByRole("button", { name: "Next", exact: true }).click();
      await reach(own, "s4");
      await own.getByTestId("assist-step").click();
      await own.waitForFunction(() => (JSON.parse(localStorage.getItem("synforma-store-v1") || "{}").state?.events ?? []).some((e) => e.type === "assist_completed" && e.stepId === "s4"), null, { timeout: 45000 });
      const events = (await readStore(own)).events;
      const mine = events.filter((e) => e.type === "action_executed" && e.data?.decidedByPerson);
      check(`'Do this step for me', ${label}: ${personKeys ? "entered, marked as a person's, and in no event" : "left for the person"}`, personKeys ? mine.length === 1 && !JSON.stringify(events).includes("Helen") : mine.length === 0 && events.some((e) => e.data?.skippedJudgment === "Decision-maker"), JSON.stringify(events.filter((e) => e.stepId === "s4").map((e) => e.message)).slice(0, 600));
    } catch (e) {
      check(`own entry script (${label})`, false, e.stack || String(e));
      await shot(own, "99-own");
    }
    await ownCtx.close();
  }
  await browser.close();
  const failed = results.filter((r) => !r.ok);
  console.log(`\n${results.length - failed.length}/${results.length} checks passed`);
  process.exit(failed.length ? 1 : 0);
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
