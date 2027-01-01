// Judgment fields in forms only a real document can show, with the real driver and snapshot: a radio group with a
// disabled choice, a choice built from tabs or toggle buttons, a field behind a tab the run opens on its way, two choices
// of one name, a disabled option, and a review screen that repeats nothing. The page is verify/fixtures/judgment-forms.html.
// Run from synforma/: CHROMIUM_PATH=/path/to/chrome node verify/judgment-forms.spec.js (server on :3000).
const fs = require("fs");
const path = require("path");
const { chromium } = require("playwright");
const BASE = process.env.BASE_URL || "http://localhost:3000";
let failed = 0;
const check = (name, ok, detail = "") => { console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail && !ok ? ` — ${String(detail).slice(0, 700)}` : ""}`); if (!ok) failed += 1; };
const TOM = "Tom Reyes — Procurement Analyst";
const HELEN = "Helen Marsh — VP Operations";
const NEW = "/judgment-fixture/new";

(async () => {
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH || undefined });
  const context = await browser.newContext();
  const html = fs.readFileSync(path.join(__dirname, "fixtures", "judgment-forms.html"), "utf8");
  await context.route(/\/judgment-fixture\/[\w-]*$/, (route) => route.fulfill({ status: 200, contentType: "text/html", body: html }));
  const page = await context.newPage();
  page.on("pageerror", (e) => check("no page error", false, e.message));
  await page.goto(`${BASE}/dev/engine`, { waitUntil: "networkidle", timeout: 120000 });
  await page.waitForFunction(() => Boolean(window.__synforma));

  /** One whole agent run over a view, with a hand-written plan; what was asked, what was approved and what the form sent. */
  const run = (view, { objective, fills = [], answers = {}, twoScreens = false }) =>
    page.evaluate(
      async ({ view, objective, fills, answers, twoScreens, url }) => {
        const s = window.__synforma;
        localStorage.setItem("judgment-fixture", view);
        localStorage.removeItem("judgment-fixture-sent");
        await s.driver.goto("/sandbox/crm");
        await s.driver.goto(url);
        const fields = s.driver.snapshot().page.fields.map((f) => ({ name: f.name, disabled: Boolean(f.disabled), off: f.disabledOptions }));
        s.parsed = await s.planner.parseObjective({ objectiveText: `Every opportunity must have:\n${objective}`, appName: "Fixture" });
        const click = (name, commit) => ({ kind: "click", target: `button:${name.toLowerCase().replace(/ /g, "-")}`, targetName: name, targetRole: "button", targetCommit: commit, label: `Click ${name}` });
        const type = (name, role, value) => ({ kind: role === "combobox" ? "select" : "type", target: `${role}:${name.toLowerCase().replace(/ /g, "-")}`, targetName: name, targetRole: role, value, label: `Fill ${name}` });
        const step = (id, index, actions) => ({ id, index, title: id, route: url, actions, requirementIds: [], mode: "act", modeRationale: "", commit: actions.some((a) => a.targetCommit), judgment: false, anchor: {} });
        const actions = fills.map((f) => type(...f));
        const steps = twoScreens ? [step("s1", 0, [...actions, click("Next", false)]), step("s2", 1, [click("Create opportunity", true)])] : [step("s1", 0, [...actions, click("Create opportunity", true)])];
        const r = await s.act({}, true, { answers, workflowOverride: { id: "w", title: "W", startUrl: url, steps, successCriteria: [], confidence: 0.9 } });
        return { fields, outcome: r.result.outcome, error: r.result.error ?? "", asked: r.questions.map((q) => q.fields.map((f) => f.name)), options: r.questions.flatMap((q) => q.fields.map((f) => f.options)), approvals: r.approvals.map((a) => a.fields.map((f) => `${f.label}=${f.value} (${f.source})`)), clicked: r.ledger.filter((e) => e.action.kind === "click").map((e) => e.action.targetName), sent: JSON.parse(localStorage.getItem("judgment-fixture-sent")) };
      },
      { view, objective, fills, answers, twoScreens, url: NEW },
    );
  const DECIDER = "1. A named decision-maker contact";
  const BUDGET = "1. Budget status confirmed (Approved or Allocated)";
  const DM = ["Decision-maker", "combobox", "{{req:r1}}"];

  try {
    const both = `${DECIDER}\n2. Budget status confirmed (Approved or Allocated)`;
    const first = await run("first radio disabled", { objective: both, fills: [DM], answers: { "Decision-maker": TOM } });
    check("a radio group is not disabled because its first choice is, and the snapshot says which one is", first.fields[1].name === "Budget approval" && !first.fields[1].disabled && first.fields[1].off?.join() === "Not reviewed", JSON.stringify(first));
    check("its default is asked about and not submitted", first.asked.join("|") === "Decision-maker,Budget approval" && first.options[1].join() === "Approved,Allocated" && !first.sent && !first.approvals.length && /Left for you: Budget approval/.test(first.error), JSON.stringify(first));
    const given = await run("first radio disabled", { objective: both, fills: [DM], answers: { "Decision-maker": TOM, "Budget approval": "Allocated" } });
    check("answered, it is entered and submitted", given.outcome === "completed" && given.sent?.budget === "Allocated" && given.sent?.dm === TOM, JSON.stringify(given));
    const none = await run("all radios disabled", { objective: both, fills: [DM], answers: { "Decision-maker": TOM } });
    check("a group nobody can change stops the run, which names it", none.fields[1].disabled && !none.sent && /Budget approval \(the form does not let it be changed\)/.test(none.error), JSON.stringify(none));

    for (const view of ["choice of tabs", "choice of buttons"]) {
      const lost = [["Cost centre", "textbox", "{{field:textbox:cost-centre}}"]];
      const r = await run(view, { objective: BUDGET, fills: lost, answers: { nobody: "x" } });
      check(`${view}: asked about as one field, and not changed while the run looks for another`, r.asked.join() === "Budget status" && r.options[0].join() === "Requested,Approved" && !r.sent && !r.clicked.length, JSON.stringify(r));
      const a = await run(view, { objective: BUDGET, fills: lost, answers: { "Budget status": "Approved" } });
      check(`${view}: the person's choice is made, read back and submitted as theirs`, a.outcome === "completed" && a.sent?.budget === "Approved" && a.approvals[0].join() === "Budget status=Approved (person)", JSON.stringify(a));
    }

    const behind = await run("behind a tab", { objective: DECIDER, fills: [DM, ["Internal reference", "textbox", "{{field:textbox:internal-reference}}"]], answers: { "Decision-maker": TOM } });
    check("a field with a default behind a tab the run opens on its way is asked about, not submitted", behind.asked.flat().includes("Economic buyer") && !behind.sent && !behind.approvals.length && /Economic buyer/.test(behind.error), JSON.stringify(behind));
    const all = await run("behind a tab", { objective: DECIDER, fills: [DM, ["Internal reference", "textbox", "{{field:textbox:internal-reference}}"]], answers: { "Decision-maker": TOM, "Economic buyer": TOM } });
    check("answered, both are read back behind their tabs", all.outcome === "completed" && all.sent?.dm === TOM && all.sent?.eb === TOM, JSON.stringify(all));

    const twins = await run("two of one name", { objective: DECIDER, fills: [DM], answers: { "Decision-maker": "John Smith" } });
    check("two choices of one name: nobody chooses between them", !twins.asked.length && !twins.sent && /two of its choices have the same name/.test(twins.error), JSON.stringify(twins));
    const off = await run("a disabled option", { objective: DECIDER, fills: [DM], answers: { "Decision-maker": HELEN } });
    check("an option the application has disabled is neither offered nor entered", off.options[0].join() === TOM && !off.sent, JSON.stringify(off));

    const looked = await page.evaluate(async ({ url, value }) => {
      const { driver } = window.__synforma;
      localStorage.setItem("judgment-fixture", "plain");
      await driver.goto("/sandbox/crm");
      await driver.goto(url);
      const seen = [];
      const r = await driver.perform({ kind: "select", target: "combobox:decision-maker", targetName: "Decision-maker", targetRole: "combobox", value, label: "x" }, (live) => { seen.push(live.model.name); return "not now"; });
      return { seen, refused: r.refused, error: r.error, value: driver.snapshot().page.fields[0].value };
    }, { url: NEW, value: TOM });
    check("the driver asks once more right before an entry, with the live field, and enters nothing when refused", looked.seen.join() === "Decision-maker" && looked.refused === true && looked.value === "Select a contact", JSON.stringify(looked));

    const silent = await run("a silent review", { objective: DECIDER, fills: [DM], answers: { "Decision-maker": TOM }, twoScreens: true });
    check("a review screen that repeats nothing: the answer is read one step back, then submitted", silent.outcome === "completed" && silent.sent?.dm === TOM && silent.asked.length === 1 && silent.clicked.join() === "Next,Back,Next,Create opportunity", JSON.stringify(silent));
  } catch (e) {
    check("script", false, e.stack || String(e));
  }
  await browser.close();
  console.log(failed ? `\n${failed} check(s) failed` : "\nALL PASS");
  process.exit(failed ? 1 : 0);
})();
