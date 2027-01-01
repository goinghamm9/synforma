// Run from synforma/: CHROMIUM_PATH=/path/to/chrome node verify/employee-guide.spec.js (dev server on :3000). Fixture: verify/fixtures/employee-seed.json.
// Supplementary employee-view checks for the use-guide-run split (run alongside ../employee2/e2e.js).
// Covers what that script does not: planner badge, step-kind overlay ring on the current step,
// assist completing a step, hesitation -> recorded decision, and the approve path of Get It Done.
const fs = require("fs");
const path = require("path");
const { chromium } = require("playwright");
const seed = require("./fixtures/employee-seed.json");
const { acknowledge } = require("./fixtures/judgment");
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

/** What the person enters on the first screen of the form: no requirement asks for these. */
const fillBasics = async (frame) => {
  await frame.getByLabel("Amount").fill("61000");
  await frame.getByLabel("Expected close date").fill(new Date(Date.now() + 30 * 86400000).toISOString().slice(0, 10));
};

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

  await seedStore(page);
  await page.goto(`${BASE}/employee`, { waitUntil: "networkidle" });
  await page.getByTestId("intro-card").waitFor({ state: "visible", timeout: 20000 });
  await page.waitForFunction(() => { const b = document.querySelector('[data-testid="start-run"]'); return b && !b.disabled; }, null, { timeout: 30000 });
  check("page loads with the intro card and an enabled Start button", (await count(page, "intro-card")) === 1);
  check("no console or page errors on load", pageErrors.length === 0 && consoleErrors.length === 0, [...pageErrors, ...consoleErrors].join(" | "));
  const badge = page.getByTestId("planner-badge");
  await badge.first().waitFor({ state: "visible", timeout: 5000 }).catch(() => {});
  const badgeText = (await badge.count()) ? (await badge.first().textContent()).trim() : "";
  check("planner badge renders with a label", (await badge.count()) >= 1 && badgeText.length > 0, badgeText);
  await shot(page, "01-intro");

  // Start
  await page.getByTestId("start-run").click();
  await page.getByTestId("run-status-row").waitFor({ state: "visible", timeout: 10000 });
  const st0 = await readStore(page);
  const runId = Object.keys(st0.runs)[0];
  check("Start guide run: a run exists with a run_started event", Boolean(runId) && st0.events.some((e) => e.runId === runId && e.type === "run_started"), runId);
  check("run status row shown during the run (planner badge belongs to the idle panel only)", (await count(page, "run-status-row")) === 1);

  // Navigate to the lead: step 1 completes on the lead record and the ring moves to the current step's control.
  const f = frameOf(page);
  await f.getByRole("navigation", { name: "Primary" }).getByRole("link", { name: "Leads" }).click();
  await f.getByRole("link", { name: /Acme Industrial/ }).first().click();
  await f.getByRole("button", { name: "Actions" }).waitFor({ state: "visible" });
  const hl = page.getByTestId("overlay-highlight");
  await hl.waitFor({ state: "attached", timeout: 8000 }).catch(() => {});
  const hlKind = (await hl.count()) ? await hl.getAttribute("data-kind") : null;
  const hlText = (await hl.count()) ? (await hl.textContent()).trim() : "";
  check("overlay ring (step kind) highlights the current step's control on the lead record", hlKind === "step" && hlText.length > 0, `kind=${hlKind} label=${hlText} s1=${await stepState(page, "s1")} s2=${await stepState(page, "s2")}`);
  check("step 1 (open the lead record) is behind the person once the lead record is open (done or passed)", ["done", "passed"].includes(await stepState(page, "s1")), await stepState(page, "s1"));
  await shot(page, "02-lead-ring");

  // Convert: Basics becomes current.
  await f.getByRole("button", { name: "Actions" }).click();
  await f.getByRole("menuitem", { name: "Convert to opportunity" }).click();
  await page.waitForFunction(() => document.querySelector('[data-testid="step-s3"]')?.dataset.state === "current", null, { timeout: 10000 }).catch(() => {});
  check("observer on Basics after Actions → Convert", (await stepState(page, "s3")) === "current", await stepState(page, "s3"));

  // Assist: Synforma does Basics (mode assist -> "Do this step for me" is offered).
  const assistBtn = page.getByTestId("assist-step");
  await assistBtn.waitFor({ state: "visible", timeout: 5000 }).catch(() => {});
  check("'Do this step for me' offered on the assist-mode step", (await assistBtn.count()) === 1);
  // The form needs a judgment: what no requirement asks for is the person's, and the step is not done without it.
  await assistBtn.click();
  const endedOnce = (n) => page.waitForFunction((n) => (JSON.parse(localStorage.getItem("synforma-store-v1") || "{}").state?.events ?? []).filter((e) => e.type === "assist_completed" && e.stepId === "s3").length >= n, n, { timeout: 30000 }).catch(() => {});
  await endedOnce(1);
  const unaided = (await readStore(page)).events.filter((e) => e.runId === runId && e.stepId === "s3");
  const ending = unaided.filter((e) => e.type === "assist_completed").pop();
  check("'Do this step for me' makes nothing up on such a form: it names the amount and the date and says that it is not done", ending?.data.outcome === "abandoned" && /Amount/.test(ending.message) && /Expected close date/.test(ending.message) && !unaided.some((e) => e.type === "action_executed" && ["type", "select", "check"].includes(e.data?.action?.kind)), ending?.message);
  await fillBasics(f);
  await assistBtn.click();
  await page.waitForFunction(() => document.querySelector('[data-testid="assist-step"]')?.hasAttribute("disabled"), null, { timeout: 3000 }).catch(() => {});
  const cursorSeen = (async () => {
    const end = Date.now() + 15000;
    while (Date.now() < end) {
      if ((await count(page, "overlay-cursor")) > 0) return true;
      if ((await stepState(page, "s3")) === "done") return false;
      await sleep(80);
    }
    return false;
  })();
  await page.waitForFunction(() => document.querySelector('[data-testid="step-s3"]')?.dataset.state === "done", null, { timeout: 25000 }).catch(() => {});
  const sawCursor = await cursorSeen;
  await page.waitForFunction(() => document.querySelector('[data-testid="step-s4"]')?.dataset.state === "current", null, { timeout: 10000 }).catch(() => {});
  // The observer marks the step done from the page before the runner resolves: wait for the assist_completed record.
  await endedOnce(2);
  const stA = await readStore(page);
  const assistEvents = stA.events.filter((e) => e.runId === runId && e.stepId === "s3" && (e.type === "assist_requested" || e.type === "assist_completed"));
  check("assist completes the step (s3 done, s4 current)", (await stepState(page, "s3")) === "done" && (await stepState(page, "s4")) === "current", `s3=${await stepState(page, "s3")} s4=${await stepState(page, "s4")}`);
  check("assist recorded: assist_requested + assist_completed(completed) via assist, audit entries", assistEvents.some((e) => e.type === "assist_requested" && e.data?.via === "assist") && assistEvents.some((e) => e.type === "assist_completed" && e.data?.outcome === "completed") && stA.audit.some((a) => a.action === "assist requested") && stA.audit.some((a) => a.action === "assist completed"), JSON.stringify(assistEvents.map((e) => [e.type, e.data?.outcome])));
  check("Synforma's cursor overlay showed while assisting", sawCursor);
  check("assist button released after the step", (await count(page, "assist-step")) === 0 || !(await page.getByTestId("assist-step").isDisabled()));
  await shot(page, "03-after-assist");

  // Typing into the sandbox advances the checklist.
  const metBefore = await page.getByTestId("requirement-checklist").locator("li[data-met='true']").count();
  await f.getByLabel("Decision-maker").selectOption({ index: 1 });
  await page.waitForFunction((n) => document.querySelectorAll('[data-testid="requirement-checklist"] li[data-met="true"]').length > n, metBefore, { timeout: 5000 }).catch(() => {});
  const metAfter = await page.getByTestId("requirement-checklist").locator("li[data-met='true']").count();
  check("typing into the sandbox iframe advances the checklist", metAfter > metBefore, `${metBefore} -> ${metAfter}`);

  // Hesitation: idle past the threshold on Qualification -> a struggle signal and a recorded decision (quiet line or card).
  await page.mouse.move(5, 5);
  await sleep(4800);
  const quietShown = (await count(page, "quiet-line")) === 1;
  const cardShown = (await count(page, "assistance-card")) === 1;
  const stH = await readStore(page);
  const hesitations = stH.signals.filter((s) => s.runId === runId && s.stepId === "s4");
  const decided = stH.events.filter((e) => e.runId === runId && e.stepId === "s4" && (e.type === "intervention_withheld" || e.type === "assistance_shown"));
  check("hesitation produces a struggle signal and a recorded decision (quiet or shown)", hesitations.length >= 1 && decided.length >= 1 && (quietShown || cardShown), `signals=${hesitations.length} decided=${decided.map((e) => e.type).join(",")} quiet=${quietShown} card=${cardShown}`);
  await shot(page, "04-hesitation");
  if (cardShown) {
    await page.getByTestId("assistance-got-it").click();
    await sleep(300);
    check("dismissing the card records assistance_dismissed", (await readStore(page)).events.some((e) => e.runId === runId && e.type === "assistance_dismissed"));
  }

  // Get It Done from Qualification: routine steps, stop before the commit, approve, commit, complete.
  await page.getByTestId("get-it-done").click();
  const status = page.getByTestId("get-it-done-status");
  await status.waitFor({ state: "visible", timeout: 5000 }).catch(() => {});
  check("Get It Done: progress card shows running", (await status.count()) === 1 && (await status.getAttribute("data-status")) === "running", await status.getAttribute("data-status"));
  const dialog = page.getByTestId("approval-dialog");
  await acknowledge(page, dialog); // the reminder in front of the review screen
  await dialog.waitFor({ state: "visible", timeout: 60000 }).catch(() => {});
  const dialogShown = (await dialog.count()) === 1;
  check("Get It Done approval says the commit cannot be undone here", dialogShown && /cannot be undone here/.test(await dialog.textContent()));
  const stG = await readStore(page);
  check("Get It Done stops before the commit and asks for approval", dialogShown && stG.audit.some((a) => a.action === "get it done stopped before commit") && stG.events.some((e) => e.runId === runId && e.type === "approval_requested" && e.data?.via === "get_it_done"), `dialog=${dialogShown}`);
  check("no commit before approval (no 'get it done committed' audit yet)", !stG.audit.some((a) => a.action === "get it done committed"));
  check("routine steps handled were recorded (assist_completed via get_it_done)", stG.events.some((e) => e.runId === runId && e.type === "assist_completed" && e.data?.via === "get_it_done" && e.data?.outcome === "completed"));
  await shot(page, "05-gid-approval");
  if (dialogShown) await page.getByTestId("approve-commit").click();
  const completion = page.getByTestId("completion-card");
  await completion.waitFor({ state: "visible", timeout: 30000 }).catch(() => {});
  // The completion card follows the iframe reaching the outcome page; the commit run writes its audit a moment later, once the driver settles.
  let stC = await readStore(page);
  for (let i = 0; i < 20 && !stC.audit.some((a) => a.action === "get it done committed"); i++) {
    await sleep(500);
    stC = await readStore(page);
  }
  const run = stC.runs[runId];
  check("approval commits: 'get it done committed' audit + approval_granted via get_it_done", stC.audit.some((a) => a.action === "get it done committed") && stC.events.some((e) => e.runId === runId && e.type === "approval_granted" && e.data?.via === "get_it_done"));
  check("run completes: completion card, run.outcome completed, run_completed event, proficiency updated", (await completion.count()) === 1 && run?.outcome === "completed" && stC.events.some((e) => e.runId === runId && e.type === "run_completed") && stC.events.some((e) => e.runId === runId && e.type === "proficiency_updated"), `outcome=${run?.outcome}`);
  check("recap card shown after Get It Done", (await count(page, "recap-card")) === 1);
  check("planner badge renders after completion", (await count(page, "planner-badge")) >= 1);
  await shot(page, "06-complete");

  // Start another run from the completion card, then abandon it.
  const again = page.getByRole("button", { name: /another run/i });
  if (await again.count()) {
    await again.first().click();
    await page.getByTestId("run-status-row").waitFor({ state: "visible", timeout: 15000 }).catch(() => {});
    const st2 = await readStore(page);
    check("'Start another run' starts a second run", Object.keys(st2.runs).length === 2 && (await count(page, "run-status-row")) === 1, `runs=${Object.keys(st2.runs).length}`);
    await page.getByTestId("abandon-run").click();
    await page.getByTestId("abandoned-card").waitFor({ state: "visible", timeout: 5000 }).catch(() => {});
    const st3 = await readStore(page);
    check("abandon records run_abandoned and the abandoned card", (await count(page, "abandoned-card")) === 1 && Object.values(st3.runs).some((r) => r.outcome === "abandoned") && st3.events.some((e) => e.type === "run_abandoned"));
  } else {
    check("'Start another run' control present on the completion card", false, "button not found");
  }

  check("zero console errors during the whole run", consoleErrors.length === 0, consoleErrors.join(" | "));
  check("zero page errors during the whole run", pageErrors.length === 0, pageErrors.join(" | "));

  await ctx.close();

  // A slow language model: the person sees that Synforma waits for it and that the rules take over.
  const slowCtx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  await mockSlowPlanner(slowCtx, 3000);
  const slow = await slowCtx.newPage();
  await seedStore(slow);
  await slow.goto(`${BASE}/employee`, { waitUntil: "networkidle" });
  await slow.waitForFunction(() => { const b = document.querySelector('[data-testid="start-run"]'); return b && !b.disabled; }, null, { timeout: 30000 });
  await slow.getByTestId("start-run").click();
  const sf = frameOf(slow);
  await sf.getByRole("navigation", { name: "Primary" }).getByRole("link", { name: "Leads" }).click();
  await sf.getByRole("link", { name: /Acme Industrial/ }).first().click();
  await sf.getByRole("button", { name: "Actions" }).waitFor({ state: "visible" });
  await slow.mouse.move(5, 5);
  const wait = slow.getByTestId("planner-wait");
  await wait.waitFor({ state: "visible", timeout: 20000 }).catch(() => {});
  const waitText = (await wait.count()) ? (await wait.innerText()).replace(/\s+/g, " ") : "";
  check("a slow model: the guide says it is waiting for it and when the rules take over", /Waiting for Claude to assess what is in the way · \d+ s\. Without an answer the built-in rules take over, after 28 s at the latest\./.test(waitText), waitText);
  await shot(slow, "07-waiting");
  const slowDecision = () => slow.evaluate(() => (JSON.parse(localStorage.getItem("synforma-store-v1") || "{}").state?.events ?? []).filter((e) => e.type === "intervention_withheld" || e.type === "assistance_shown").length);
  for (let i = 0; i < 40 && !(await slowDecision()); i++) await sleep(300);
  check("a slow model: the rules decide, and the line is gone", (await slowDecision()) >= 1 && ((await count(slow, "quiet-line")) === 1 || (await count(slow, "assistance-card")) === 1), `decisions=${await slowDecision()} waiting=${await count(slow, "planner-wait")}`);
  await slowCtx.close();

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
  const assisted = (p, id) => p.waitForFunction((x) => (JSON.parse(localStorage.getItem("synforma-store-v1") || "{}").state?.events ?? []).some((e) => e.type === "assist_completed" && e.stepId === x), id, { timeout: 45000 });
  // On the updated interface the renamed menu item commits by its name: Synforma performs it after an approval, and the basics.
  const afterOneCommit = async (part) => {
    const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const end = await ctx.newPage();
    try {
      await seedStore(end, { ui: "v2" });
      const ef = await startIn(end);
      const ask = end.getByTestId("approval-dialog");
      await reach(end, "s2");
      await end.getByTestId("assist-step").click();
      await ask.waitFor({ timeout: 30000 });
      await end.getByTestId("approve-commit").click();
      await reach(end, "s3");
      await assisted(end, "s2");
      await fillBasics(ef);
      await end.getByTestId("assist-step").click();
      await reach(end, "s4");
      await assisted(end, "s3");
      await part(end, ef, ask);
    } catch (e) {
      check("end-of-run script", false, e.stack || String(e));
      await shot(end, "99-end");
    }
    await ctx.close();
  };
  await afterOneCommit(async (end, ef, ask) => {
    // The person goes on by hand and has the last step done for them, then denies its commit.
    await ef.getByRole("button", { name: "Continue", exact: true }).click();
    await reach(end, "s5");
    await end.getByTestId("assist-step").click();
    await acknowledge(end, ask);
    await ask.waitFor({ timeout: 30000 });
    await end.getByTestId("deny-commit").click();
    const toast = await toastOf(end);
    check("'Do this step for me' after one commit was performed and a second denied: the sentence names the first and does not say that nothing was submitted", /Approval denied\. "Create opportunity from lead" was already performed in this run\./.test(toast) && !/submitted nothing|Nothing was submitted/.test(toast), toast);
    const last = (await readStore(end)).events.filter((e) => e.type === "assist_completed").pop();
    check("the recorded end of the assist says the same", last.data.outcome === "abandoned" && last.message.includes('Approval denied. "Create opportunity from lead" was already performed in this run.'), last.message);
    await end.getByTestId("abandon-run").click();
    const card = (await end.getByTestId("abandoned-card").innerText()).replace(/\s+/g, " ");
    check("the abandoned run's card names what Synforma performed", /Done by Synforma for you: "Create opportunity from lead" was already performed in this run\./.test(card), card);
    check("the guide's run leaves no entry in the stored ledger", (await readStore(end)).ledger.length === 0 && (await ef.getByRole("button", { name: "Save opportunity" }).count()) === 1);
  });
  await afterOneCommit(async (end, _frame, ask) => {
    await end.getByTestId("get-it-done").click();
    await acknowledge(end, ask);
    await ask.waitFor({ timeout: 60000 });
    const said = (await ask.innerText()).replace(/\s+/g, " ");
    check("Get It Done approval: each value says where it comes from", /Chosen by Synforma's rules/.test(said) && !/Decided by you/.test(said), said);
    await end.getByTestId("deny-commit").click();
    const ready = (await end.getByTestId("get-it-done-status").innerText()).replace(/\s+/g, " ");
    check("Get It Done, stopped before the commit: it names what Synforma already performed in this run", /"Create opportunity from lead" was already performed in this run\. "I understand" was clicked and the application kept the form open\. Synforma saves nothing else until you approve\./.test(ready), ready);
    await shot(end, "08-gid-after-one-commit");
  });

  // The person finishes first and changes a value Synforma had entered: the approval shows what the form holds by then, and
  // what they typed is stored nowhere.
  {
    const PRIVATE = "Ask Maria Lopez about her leave";
    const ctxEdit = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const ed = await ctxEdit.newPage();
    try {
      await seedStore(ed);
      const ef = await startIn(ed);
      await ef.getByRole("button", { name: "Actions" }).click();
      await ef.getByRole("menuitem", { name: "Convert to opportunity" }).click();
      await reach(ed, "s3");
      await fillBasics(ef);
      await ef.getByRole("button", { name: "Next", exact: true }).click();
      await reach(ed, "s4");
      await ed.getByTestId("get-it-done").click();
      const ask = ed.getByTestId("approval-dialog");
      await acknowledge(ed, ask);
      await ask.waitFor({ timeout: 60000 });
      const row = async () => (await ask.locator("dl > div").filter({ has: ed.locator("dt", { hasText: /^Next step$/ }) }).innerText().catch(() => "")).replace(/\s+/g, " ");
      check("Get It Done: the value it entered is shown with its source and its requirement", /^Next step .+ Suggested by Synforma in the work context · requirement 5$/.test(await row()), await row());
      check("Get It Done: the request names what was left", /Left for you: Decision-maker, Funding stage\./.test(await ask.innerText()), (await ask.innerText()).replace(/\s+/g, " ").slice(0, 300));
      await ed.getByTestId("deny-commit").click();
      await ef.getByRole("button", { name: "Back", exact: true }).click();
      await ef.getByLabel("Decision-maker").selectOption({ index: 1 });
      await ef.getByLabel("Funding stage").selectOption({ label: "Approved" });
      // An application can repeat in a complaint what the person has just entered in a judgment field.
      const who = (await ef.getByLabel("Decision-maker").evaluate((el) => el.selectedOptions[0].text)).split(" — ")[0];
      await ef.locator("main").evaluate((main, text) => {
        const alert = main.ownerDocument.createElement("div");
        alert.setAttribute("role", "alert");
        alert.textContent = text;
        main.append(alert);
        setTimeout(() => alert.remove(), 2500);
      }, `${who} has no signing authority`);
      await sleep(3200);
      const complaint = (await readStore(ed)).events.filter((e) => e.type === "validation_error" && /has no signing authority/.test(JSON.stringify(e))).pop();
      check("a complaint that repeats the person's choice is stored with the field's name in its place [records-R3-4]", Boolean(complaint) && !JSON.stringify(complaint).includes(who) && /\[Decision-maker\] has no signing authority/.test(JSON.stringify(complaint)), JSON.stringify(complaint));
      const next = ef.getByLabel("Next step", { exact: true });
      if (!(await next.isVisible().catch(() => false))) await ef.getByRole("button", { name: "Advanced qualification" }).click();
      await next.fill(PRIVATE);
      await ed.getByTestId("reopen-approval").click();
      await ask.waitFor({ timeout: 15000 });
      check("the approval opened again on the screen of the field shows the value it holds now, and does not say who changed it [records-R3-2]", (await row()) === `Next step ${PRIVATE} Changed since Synforma filled it · requirement 5`, await row());
      await ed.getByTestId("deny-commit").click();
      await ef.getByRole("button", { name: "Next", exact: true }).click();
      await ef.getByRole("button", { name: "I understand" }).click();
      await ed.getByTestId("reopen-approval").click();
      await ask.waitFor({ timeout: 15000 });
      check("so does the one opened on the review screen, which only repeats the value [records-R3-1]", (await row()) === `Next step ${PRIVATE} Changed since Synforma filled it · requirement 5`, await row());
      await ed.getByTestId("approve-commit").click();
      await ed.getByTestId("completion-card").waitFor({ timeout: 45000 });
      const saved = await ed.evaluate(() => JSON.stringify(JSON.parse(localStorage.getItem("meridian-crm-db") || "{}").opportunities || []));
      const contact = await ed.evaluate(() => { const db = JSON.parse(localStorage.getItem("meridian-crm-db") || "{}"); const o = db.opportunities.find((x) => JSON.stringify(x).includes("Maria")); return { name: db.contacts.find((c) => c.id === o?.decisionMakerContactId)?.name, funding: o?.fundingStage }; });
      check("what was approved is what was saved, with what the person entered in the fields that were left", saved.includes(PRIVATE) && contact.name === who && contact.funding === "Approved", JSON.stringify(contact));
      const s = await readStore(ed);
      check("what the person typed is in no event, signal, audit entry or approval record [records-R3-2]", !JSON.stringify([s.events, s.signals, s.audit, s.approvals]).includes("Maria"), /.{200}Maria.{40}/.exec(JSON.stringify([s.events, s.signals, s.audit, s.approvals]))?.[0]);
    } catch (e) {
      check("edit after Get It Done script", false, e.stack || String(e));
      await shot(ed, "99-edit");
    }
    await ctxEdit.close();
  }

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
      await fillBasics(of);
      await of.getByRole("button", { name: "Next", exact: true }).click();
      await reach(own, "s4");
      await own.getByTestId("assist-step").click();
      await assisted(own, "s4");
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
