// Models in the interface: the matrix in Settings (no keys, two models with mixed jobs, rules by preference) and the
// "Model calls for this program" line and panel on the Runs and Evidence lenses of the Work Graph, from seeded call records.
// Run from synforma/: CHROMIUM_PATH=/path/to/chrome node verify/model-mesh-browser.spec.js (server on :3000). No model is called.
const path = require("path");
const { chromium } = require("playwright");
const seed = require("./fixtures/employee-seed.json");

const BASE = process.env.BASE_URL || "http://localhost:3000";
const OUT = path.join(__dirname, "..", ".verify");
require("fs").mkdirSync(OUT, { recursive: true });
const JOBS = ["parseObjective", "mapFields", "diagnose", "composeAssistance"];
let failed = 0;
function record(name, ok, detail) {
  if (!ok) failed += 1;
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ` — ${String(detail).replace(/\s*\n\s*/g, " | ").slice(0, 400)}` : ""}`);
}
const errors = [];

async function newPage(browser, status, viewport = { width: 1440, height: 900 }) {
  const context = await browser.newContext({ viewport });
  if (status) await context.route("**/api/planner/status", (route) => route.fulfill({ json: status }));
  const page = await context.newPage();
  page.on("pageerror", (e) => errors.push(e.message));
  return { context, page };
}
const shot = (page, name) => page.screenshot({ path: path.join(OUT, `model-mesh-${name}.png`) });
/** { job: ["provider model role", ...] } as the table shows it. */
const readMatrix = (page) =>
  page.getByTestId("model-cell").evaluateAll((els) =>
    els.reduce((acc, el) => {
      (acc[el.dataset.job] ||= []).push([el.dataset.provider, el.dataset.model, el.dataset.role].filter(Boolean).join(" "));
      return acc;
    }, {}),
  );
const noPageScroll = (page) => page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth);
const openSettings = async (page) => {
  await page.goto(`${BASE}/settings`, { waitUntil: "networkidle", timeout: 120000 });
  await page.getByTestId("model-matrix").waitFor({ timeout: 60000 });
};

const RULES = { configured: false, provider: "heuristic" };
const CLAUDE = { configured: true, provider: "claude", model: "claude-opus-5-6" };
const LOCAL = { configured: true, provider: "local", model: "meta-llama/Llama-3.3-70B-Instruct" };
const NO_KEYS = { ...RULES, jobs: Object.fromEntries(JOBS.map((j) => [j, RULES])), models: [] };
const MIXED = { ...CLAUDE, jobs: { parseObjective: CLAUDE, mapFields: LOCAL, diagnose: RULES, composeAssistance: LOCAL }, models: [CLAUDE, LOCAL] };

const call = (over) => ({ at: 1, task: "mapFields", provider: "local", model: LOCAL.model, latencyMs: 400, attempts: 1, ...over });
async function openGraph(page, { program = {}, runs = {}, events = [] }) {
  const state = {
    programs: { [seed.program.id]: { ...seed.program, ...program } }, graphs: { [seed.graph.id]: seed.graph }, discoveries: { [seed.program.id]: seed.states }, runs, events,
    signals: [], hypotheses: {}, interventions: {}, audit: [], approvals: {}, proficiency: {}, claims: {}, ledger: [], contracts: {}, activeProgramId: seed.program.id,
    settings: { plannerPreference: "auto", assistancePreference: "work_with_me", interactionSensing: true, sensingPaused: false, hesitationThresholdMs: 3000, requireApprovalForCommit: true, treatmentShare: 1 },
  };
  await page.goto(`${BASE}/sandbox/crm/settings?ui=v1`, { waitUntil: "domcontentloaded" });
  await page.evaluate((s) => localStorage.setItem("synforma-store-v1", JSON.stringify({ state: s, version: 0 })), state);
  await page.goto(`${BASE}/graph`, { waitUntil: "networkidle", timeout: 120000 });
  await page.getByTestId("process-map").waitFor({ timeout: 60000 });
}
const lens = (page, name) => page.getByTestId(`graph-lens-${name}`).click();
const line = (page) => page.getByTestId("graph-model-calls").innerText();

(async () => {
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH || undefined });
  try {
    // A server with a key is told apart, so that the case without keys is always checked.
    const real = await (await fetch(`${BASE}/api/planner/status`)).json();
    const keyless = real.configured || real.models?.length ? NO_KEYS : null;

    // ── No keys ──
    {
      const { context, page } = await newPage(browser, keyless);
      await openSettings(page);
      const cells = await readMatrix(page);
      const text = await page.getByTestId("model-matrix").innerText();
      record("no keys: Rules is the only column and does each of the four jobs", JSON.stringify(cells) === JSON.stringify(Object.fromEntries(JOBS.map((j) => [j, ["heuristic active"]]))), JSON.stringify(cells));
      record("no keys: the text says so, and nothing claims a measurement", /Rules do every job\. No model is configured\./.test(text) && (text.match(/Does this job/g) || []).length === 4 && !/measured/i.test(text), text);
      record("the table has column headers and a row header per job", (await page.getByTestId("model-matrix").locator('thead th[scope="col"]').count()) === 2 && (await page.getByTestId("model-matrix").locator('tbody th[scope="row"]').count()) === 4);
      record("the help text names the endpoint and route variables", /MODEL_ENDPOINTS[\s\S]*MODEL_ENDPOINT_<NAME>_BASE_URL[\s\S]*PLANNER_ROUTE_/.test(await page.locator("#planner").innerText()));

      await openGraph(page, {});
      record("Workflow lens has no line about model calls", (await page.getByTestId("graph-model-calls").count()) === 0);
      for (const l of ["runs", "evidence"]) {
        await lens(page, l);
        record(`no calls, ${l} lens: no model was called`, (await line(page)) === "No model was called for this program. The rules did the planning." && (await page.getByRole("button", { name: "Which model did what" }).count()) === 0, await line(page));
      }
      await openGraph(page, { program: { planner: "claude" } });
      await lens(page, "runs");
      record("a program planned by a model before records existed says that none are stored", (await line(page)) === "No call records are stored for this program.", await line(page));
      await page.evaluate(() => localStorage.clear());
      await page.reload({ waitUntil: "networkidle" });
      await lens(page, "runs");
      record("the sample graph has no line about model calls", (await page.getByTestId("graph-sample-banner").count()) === 1 && (await page.getByTestId("graph-model-calls").count()) === 0);
      await context.close();
    }

    // ── Two models, mixed jobs ──
    {
      const { context, page } = await newPage(browser, MIXED);
      await openSettings(page);
      const [C, L] = [`claude ${CLAUDE.model}`, `local ${LOCAL.model}`];
      const wanted = {
        parseObjective: ["heuristic fallback", `${C} active`, `${L} none`],
        mapFields: ["heuristic fallback", `${C} none`, `${L} active`],
        diagnose: ["heuristic active", `${C} none`, `${L} none`],
        composeAssistance: ["heuristic fallback", `${C} none`, `${L} active`],
      };
      const cells = await readMatrix(page);
      record("two models: each job marks its own model, the rules take over elsewhere", JSON.stringify(cells) === JSON.stringify(wanted), JSON.stringify(cells));
      const text = await page.getByTestId("model-matrix").innerText();
      const count = (re) => (text.match(re) || []).length;
      record("roles are in words, and every model cell says Not measured", count(/Does this job/g) === 4 && count(/Takes over if the model fails/g) === 3 && count(/Not measured/g) === 8 && /Set on the server\. Scores appear here once a model has been measured; none has been\./.test(text), text);
      await page.getByTestId("model-matrix").scrollIntoViewIfNeeded();
      await shot(page, "matrix");
      await page.locator('input[name="plannerPreference"][value="heuristic"]').check();
      const off = await readMatrix(page);
      record("preference Heuristic only: Rules does every job", JOBS.every((j) => off[j][0] === "heuristic active" && off[j].slice(1).every((c) => c.endsWith(" none"))), JSON.stringify(off));
      await page.locator('input[name="plannerPreference"][value="auto"]').check();

      await page.setViewportSize({ width: 390, height: 844 });
      await page.waitForTimeout(400);
      const inner = await page.getByTestId("model-matrix").getByRole("region").evaluate((el) => el.scrollWidth > el.clientWidth);
      await page.getByTestId("model-matrix").scrollIntoViewIfNeeded();
      record("390 px: the matrix scrolls inside its own container, the page does not", inner && (await noPageScroll(page)));
      await shot(page, "matrix-390");
      await context.close();
    }

    // ── Stored call records ──
    {
      const { context, page } = await newPage(browser, MIXED);
      const run = (id, actor) => ({ id, programId: seed.program.id, workflowId: seed.program.workflow.id, actor, mode: "guide", startedAt: 1, endedAt: 2, outcome: "completed", interventionIds: [], requirementsMet: [], regroundings: 0 });
      const event = (id, runId, data) => ({ id, runId, t: 1, type: "planner_call", data });
      await openGraph(page, {
        program: {
          planner: "open",
          plannerCalls: [
            call({ task: "parseObjective", provider: "claude", model: CLAUDE.model, latencyMs: 1200, inputTokens: 1500, outputTokens: 300 }),
            call({ latencyMs: 200, inputTokens: 700, modelReported: "llama-served" }),
            call({ latencyMs: 400, attempts: 2 }),
            call({ latencyMs: 9000, attempts: 2, fallbackReason: "Planner API 502: planner output failed validation" }),
            { task: "mapFields", broken: true },
          ],
        },
        runs: { h1: run("h1", "human"), s1: run("s1", "synthetic") },
        events: [event("e1", "h1", call({ task: "composeAssistance" })), event("e2", "s1", call({ task: "composeAssistance" })), event("e3", "gone", call({ task: "composeAssistance" }))],
      });
      const LINE = "Model calls for this program: 6 (4 while planning, 1 in people's runs, 1 in simulated runs) · 5 answered · 1 replaced by rules";
      for (const l of ["runs", "evidence"]) {
        await lens(page, l);
        const text = await page.getByTestId("graph-model-calls").locator("span").innerText();
        await page.getByRole("button", { name: "Which model did what" }).click();
        const panel = page.getByTestId("model-activity");
        await panel.waitFor();
        const rows = await page.getByTestId("model-activity-row").evaluateAll((els) => els.map((el) => [el.dataset.source, el.dataset.task, el.dataset.provider, ...[...el.querySelectorAll("td")].map((td) => td.innerText.replace(/\s+/g, " ").trim())].join(" | ")));
        const wanted = [
          "planning | parseObjective | claude | 1 | 1 | 0 | 1,200 ms | 1,500 | 300",
          "planning | mapFields | local | 3 | 2 1 asked again | 1 1 failed the checks twice | 300 ms | 700 1 of 3 calls reported tokens | not reported",
          "human | composeAssistance | local | 1 | 1 | 0 | 400 ms | not reported | not reported",
          "synthetic | composeAssistance | local | 1 | 1 | 0 | 400 ms | not reported | not reported",
        ];
        record(`${l} lens: the line and the panel show the stored counts`, text === LINE && JSON.stringify(rows) === JSON.stringify(wanted), `${text} · ${rows.join(" ;; ")}`);
        const words = await panel.innerText();
        record(`${l} lens: one table per source, the 40-call limit stated, no percentage`, (await panel.locator("h3").allInnerTexts()).join() === "While planning,In people's runs,In simulated runs" && /last 40 planning calls/.test(words) && /Reported as llama-served/.test(words) && !words.includes("%"), words);
        if (l === "runs") await shot(page, "activity");
        await page.keyboard.press("Escape");
        await panel.waitFor({ state: "detached" });
      }
      await page.setViewportSize({ width: 390, height: 844 });
      await page.waitForTimeout(400);
      const closed = await noPageScroll(page);
      await page.getByRole("button", { name: "Which model did what" }).click();
      await page.getByTestId("model-activity").waitFor();
      const dialog = await page.getByRole("dialog").evaluate((el) => el.scrollWidth <= el.clientWidth && el.getBoundingClientRect().width <= window.innerWidth);
      record("390 px: neither the page nor the panel scrolls sideways", closed && dialog && (await noPageScroll(page)));
      await shot(page, "activity-390");
      await page.keyboard.press("Escape");
      await page.getByTestId("graph-view-toggle-3d").click();
      record("the 3D view has no line about model calls", (await page.getByTestId("graph-model-calls").count()) === 0);
      await context.close();
    }
    record("no page errors", errors.length === 0, errors.join(" ; "));
  } catch (e) {
    record("script", false, e.stack || String(e));
  } finally {
    await browser.close();
  }
  console.log(failed ? `\n${failed} check(s) failed` : "\nALL PASS");
  process.exit(failed ? 1 : 0);
})();
