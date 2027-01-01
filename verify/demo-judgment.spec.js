// Judgment fields in Mission Control: the question, what "I will enter it myself" does (the button, Escape, a click
// outside, a partial answer, a field filled in the application meanwhile), Stop, the sources in the approval dialog, and
// where a person's value ends up: also in the stored approvals and in an export, after a denied and an approved run. Who
// wrote an entry of the work context, on the day it was saved and later. On both interface versions, and with every requirement flagged (also at 390 px).
// Run from synforma/: CHROMIUM_PATH=/path/to/chrome node verify/demo-judgment.spec.js (server on :3000).
const fs = require("fs");
const path = require("path");
const { chromium } = require("playwright");
const { mockJev } = require("./fixtures/jev-mock");
const { CRM_BASICS, inDays, crmPersonForAll, readQuestion, answerQuestion, isReminder, untilCommit, approveAll } = require("./fixtures/judgment");
const BASE = process.env.BASE_URL || "http://localhost:3000";
const OUT = path.join(__dirname, "..", ".verify");
fs.mkdirSync(OUT, { recursive: true });
let failed = 0;
const check = (name, ok, detail = "") => { console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ` — ${String(detail).slice(0, 500)}` : ""}`); if (!ok) failed += 1; };
const words = (t) => t.replace(/\s+/g, " ");

/** Answers no rule would pick: neither the senior title nor the first accepted value. */
const PERSON = { ...CRM_BASICS, r1: "Tom Whitaker — Plant Manager", r2: "Allocated" };
const VALUE_RE = /Whitaker|Plant Manager|Allocated/i;
const NAMES = { v1: ["Decision-maker", "Funding stage"], v2: ["Economic buyer", "Budget confirmation"] };
const NO_ANSWER = "Synforma fills the rest and stops before it submits. You submit it yourself.";

const store = (page) => page.evaluate(() => JSON.parse(localStorage.getItem("synforma-store-v1") || "{}").state || {});
const opportunities = (page) => page.evaluate(() => {
  const db = JSON.parse(localStorage.getItem("meridian-crm-db") || "{}");
  return (db.opportunities || []).map((o) => ({ contact: (db.contacts || []).find((c) => c.id === o.decisionMakerContactId)?.name ?? null, funding: o.fundingStage }));
});
/** The file that Settings writes, read from a page of its own. */
async function exported(context) {
  const page = await context.newPage();
  await page.goto(`${BASE}/settings`, { waitUntil: "networkidle" });
  const [file] = await Promise.all([page.waitForEvent("download", { timeout: 20000 }), page.getByRole("button", { name: "Export JSON" }).click()]);
  const data = JSON.parse(fs.readFileSync(await file.path(), "utf8"));
  await page.close();
  return data;
}

/** The slices that record what happened. What the application offers and what the objective says (options, "Allocated") is in the others. */
const recorded = (s) => JSON.stringify([s.runs, s.events, s.signals, s.audit, s.approvals, s.ledger, s.hypotheses, s.interventions, Object.values(s.programs).map((p) => p.context)]);

/** Neither the stored approvals nor an export hold what the person decided; both say that a person decided it. */
async function nothingLeaves(context, page, label, decision) {
  const s = await store(page);
  const approvals = Object.values(s.approvals).sort((a, b) => b.requestedAt - a.requestedAt);
  // A requirement that had no answer yet is quoted in an approval on the way to the form: "(Approved or Allocated)" is the objective's.
  const kept = JSON.stringify(approvals).split("Budget status confirmed (Approved or Allocated)").join("");
  check(`${label}: the stored approval says that a person decided four fields, and not what`, approvals[0].decision === decision && approvals[0].fields.filter((f) => f.source === "person" && /Decided by a person/.test(f.value)).length === 4 && !VALUE_RE.test(kept), /.{0,160}(Whitaker|Plant Manager|Allocated).{0,60}/i.exec(kept)?.[0] ?? JSON.stringify(approvals[0].fields.map((f) => `${f.name}: ${f.source}`)));
  const file = await exported(context);
  const leak = VALUE_RE.exec(recorded(file));
  const decided = file.ledger.filter((e) => e.decidedBy === "person");
  check(`${label}: the export holds none of the person's values, only that a person decided`, !leak && decided.length >= 2 && decided.every((e) => !e.before && !e.after), leak ? recorded(file).slice(Math.max(0, leak.index - 200), leak.index + 80) : `${decided.length} decided`);
  check(`${label}: the ledger in this browser keeps them, for Undo`, s.ledger.filter((e) => e.decidedBy === "person" && e.after && e.reliedOn.length).every((e) => VALUE_RE.test(e.after.value)));
}

const question = (page) => page.getByTestId("judgment-dialog");
const result = (page) => page.locator('[data-testid="simple-result"][data-outcome]');

async function plannedDemo(browser, errors, answerKey, objective, { target, prepare } = {}) {
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  if (answerKey) await mockJev(context, answerKey);
  const page = await context.newPage();
  page.on("pageerror", (e) => errors.push(`pageerror: ${e.message}`));
  await page.goto(`${BASE}/demo${target ? `?target=${target}` : ""}`, { waitUntil: "networkidle", timeout: 120000 });
  await page.getByTestId("simple-connect-status").filter({ hasText: "Connected" }).waitFor({ timeout: 60000 });
  if (objective) await page.getByTestId("simple-objective-text").fill(objective(await page.getByTestId("simple-objective-text").inputValue()));
  if (prepare) await prepare(page);
  await page.getByTestId("simple-discover").click();
  await page.locator('[data-testid="simple-progress"][data-stage="planned"]').waitFor({ timeout: 180000 });
  return { context, page };
}

async function update(page) {
  await page.getByTestId("simple-vendor-update").click();
  await page.getByTestId("simple-ui-variant").waitFor({ timeout: 15000 });
  await page.waitForTimeout(2500);
}

/** The question about the first screen, whose fields no requirement asks for, as it was asked last. */
let basics = null;
/** Starts a run and stops at its question about the flagged requirements; the first screen's is answered on the way. On the updated interface the renamed menu item asks for approval first. */
async function toQuestion(page, version) {
  basics = await toFirstQuestion(page, version);
  await answerQuestion(page, PERSON);
  return readQuestion(page);
}

async function toFirstQuestion(page, version) {
  await page.getByTestId("simple-run").click();
  if (version === "v2") {
    const dialog = page.getByRole("dialog", { name: /Approval required/ });
    await dialog.waitFor({ timeout: 120000 });
    await dialog.getByRole("button", { name: "Approve", exact: true }).click();
  }
  return readQuestion(page);
}

/** What a run that left fields to the person says and did. No approval may be requested on the way to its end. */
async function endInFront(page, version, before, names, label) {
  const approval = page.getByRole("dialog", { name: /Approval required/ });
  await result(page).or(approval).first().waitFor({ timeout: 120000 });
  const asked = await approval.count();
  check(`${label}: no approval is requested for the commit`, asked === 0);
  if (asked) await approval.getByRole("button", { name: "Deny", exact: true }).click();
  await result(page).waitFor({ timeout: 30000 });
  const note = page.getByTestId("judgment-stop");
  const left = await note.getByTestId("judgment-left").evaluateAll((els) => els.map((e) => e.dataset.field)).catch(() => []);
  const text = words(await note.innerText().catch(() => ""));
  check(`${label}: the run ends abandoned and the note names ${names.join(" and ")} with the reason`, (await result(page).getAttribute("data-outcome")) === "abandoned" && left.join() === names.join() && (text.match(/needs your judgment, and you did not give Synforma a value/g) || []).length === names.length, text);
  // On the updated interface the approved menu item carries commit wording and was performed.
  check(`${label}: the note says what was submitted, from the run's result`, version === "v1" ? /Synforma submitted nothing\./.test(text) : /"Create opportunity from lead" was already performed in this run\./.test(text) && !/submitted nothing/.test(text), text);
  const log = words(await page.locator(".act-log li").last().innerText());
  const toast = words(await page.locator('[data-sonner-toast][data-front="true"]').innerText().catch(() => ""));
  check(`${label}: the log line and the toast name the fields too`, toast === log.replace(/^\S+ /, "") && names.every((n) => log.includes(n)) && /Left for you/.test(log), `${log} || ${toast}`);
  check(`${label}: no record was created`, (await opportunities(page)).length === before);
}

(async () => {
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH || undefined });
  const errors = [];

  // ── A. The two requirements the rules flag, on both interface versions ──
  {
    const { context, page } = await plannedDemo(browser, errors);
    const frame = page.frameLocator("iframe");
    try {
      const start = (await opportunities(page)).length;
      const live = {
        v1: { [NAMES.v1[0]]: null, [NAMES.v1[1]]: null },
      };
      const q = await toQuestion(page, "v1");
      check("v1 question on the first screen: the fields no requirement asks for, under one line that says why, with what the form holds and nothing entered", basics.fields.map((f) => f.name).join() === Object.keys(CRM_BASICS).join() && basics.fields.every((f) => f.requirement === "" && !f.text) && basics.text.split("No requirement says what goes in here, so Synforma does not make it up.").length === 2 && /2 fields need a value from you in step/.test(basics.text), basics.text);
      for (const n of NAMES.v1) live.v1[n] = await frame.getByLabel(n).locator("option").allInnerTexts();
      check("v1 question: the two fields, by their live names, with the requirement's number and text", q.fields.map((f) => f.name).join() === NAMES.v1.join() && q.fields.map((f) => f.requirement).join() === "r1,r2" && /Requirement 1: A named decision-maker contact/.test(q.text) && /Requirement 2: Budget status confirmed/.test(q.text), q.text);
      check("v1 question: what the objective accepts is stated", /The objective accepts: Approved, Allocated\./.test(q.text), q.text);
      check("v1 question: no option is selected and nothing can be submitted", q.fields.every((f) => f.checked === 0) && (await page.getByTestId("judgment-submit").isDisabled()) && /0 of 2 answered/.test(q.text));
      check("v1 question: the options are the field's, in the application's order, without its placeholder", q.fields.every((f) => f.options.length > 1 && f.options.join("|") === live.v1[f.name].map((o) => o.trim()).filter((o) => o && !/^(select|choose|—|-)/i.test(o)).join("|")), JSON.stringify({ asked: q.fields.map((f) => f.options), live: live.v1 }));
      check("v1 question: the focus is on the dialog, not on an option", await page.evaluate(() => document.activeElement?.getAttribute("data-testid") === "judgment-dialog"));
      const looks = await page.getByTestId("judgment-option").evaluateAll((els) => new Set(els.map((e) => { const s = getComputedStyle(e); const i = getComputedStyle(e.querySelector("input")); return [s.backgroundColor, s.color, s.fontWeight, s.borderTopWidth, i.outlineStyle].join(); })).size);
      const first = page.getByTestId("judgment-option").first();
      const look = () => first.evaluate((e) => { const s = getComputedStyle(e); return [s.backgroundColor, s.color, s.fontWeight, s.boxShadow].join(); });
      const atRest = await look();
      await first.hover();
      check("v1 question: every option looks the same, and hovering one changes nothing", looks === 1 && (await look()) === atRest, `${looks} looks`);
      check("v1 question: next to 'I will enter it myself' it says what follows", (await page.getByTestId("judgment-leave-note").innerText()) === NO_ANSWER && (await page.getByTestId("judgment-leave").innerText()) === "I will enter it myself");
      await page.screenshot({ path: path.join(OUT, "demo-judgment-question.png") });

      // An answer can be taken back, and one of two says what follows.
      await page.getByTestId("judgment-field").first().locator("input").first().check();
      const partial = words(await page.getByTestId("judgment-progress").innerText());
      check("v1 question: a partial answer says that the submission is then the person's", /1 of 2 answered\. What you leave open is yours to enter, and then you also submit it yourself\./.test(partial), partial);
      await page.getByRole("button", { name: /Clear your answer for Decision-maker/ }).click();
      check("v1 question: a cleared answer is no answer", (await page.locator('[data-testid="judgment-field"] input:checked').count()) === 0 && (await page.getByTestId("judgment-submit").isDisabled()));

      await page.keyboard.press("Escape");
      await question(page).waitFor({ state: "hidden", timeout: 5000 });
      await endInFront(page, "v1", start, NAMES.v1, "v1 Escape");

      await toQuestion(page, "v1");
      await page.mouse.click(8, 450);
      await question(page).waitFor({ state: "hidden", timeout: 5000 });
      await endInFront(page, "v1", start, NAMES.v1, "v1 click outside");

      // Left on the first screen, the run goes on to nothing the person would have to look for.
      await toFirstQuestion(page, "v1");
      await page.screenshot({ path: path.join(OUT, "demo-judgment-first-screen.png") });
      check("v1 question on the first screen: the name the lead has given the opportunity is kept and not asked about", (await page.getByTestId("judgment-field").count()) === 2 && /0 of 2 answered/.test(await page.getByTestId("judgment-progress").innerText()));
      await page.keyboard.press("Escape");
      await question(page).waitFor({ state: "hidden", timeout: 5000 });
      await result(page).waitFor({ timeout: 120000 });
      const leftFirst = words(await page.getByTestId("judgment-stop").innerText());
      check("v1 question on the first screen, left: the run ends in the form, names the fields and submits nothing", (await result(page).getAttribute("data-outcome")) === "abandoned" && /Amount/.test(leftFirst) && /Expected close date/.test(leftFirst) && /Synforma submitted nothing\./.test(leftFirst) && (await opportunities(page)).length === start, leftFirst);

      // The person fills both fields in the application right after choosing to enter them: nobody concludes from that.
      await toQuestion(page, "v1");
      await page.evaluate(({ names, person }) => {
        document.querySelector('[data-testid="judgment-leave"]').click();
        const doc = document.querySelector("iframe").contentDocument;
        names.forEach((name) => {
          const label = [...doc.querySelectorAll("label")].find((l) => l.textContent.trim().startsWith(name));
          const select = label.control ?? label.parentElement.querySelector("select");
          select.value = [...select.options].find((o) => o.text.trim() === person[name]).value;
          select.dispatchEvent(new Event("change", { bubbles: true }));
        });
      }, { names: NAMES.v1, person: { [NAMES.v1[0]]: PERSON.r1, [NAMES.v1[1]]: PERSON.r2 } });
      await endInFront(page, "v1", start, NAMES.v1, "v1 entered in the application");
      const review = words(await frame.locator("main").innerText());
      check("v1 entered in the application: the form keeps what the person entered", /Tom Whitaker/.test(review) && /Allocated/.test(review), review);

      // One of two answered: the other one is named.
      await toQuestion(page, "v1");
      await answerQuestion(page, { r1: PERSON.r1 });
      await endInFront(page, "v1", start, [NAMES.v1[1]], "v1 one of two answered");

      // Stop while the question is open. The dialog covers the page, so the button is pressed by script, as a shortcut would.
      await toQuestion(page, "v1");
      await page.evaluate(() => document.querySelector('[data-testid="simple-stop"]').click());
      await question(page).waitFor({ state: "hidden", timeout: 5000 });
      await page.getByText(/Run stopped by the operator before completion/).waitFor({ timeout: 10000 });
      // The next run starts on the form that this one left open, and asks about its own.
      check("v1 Stop while the question is open: the question goes away, the run ends, no record", (await opportunities(page)).length === start && (await result(page).count()) === 0);

      const eventsText = async () => JSON.stringify((await store(page)).events);
      for (const version of ["v1", "v2"]) {
        if (version === "v2") {
          await update(page);
          const before = (await opportunities(page)).length;
          const q2 = await toQuestion(page, "v2");
          check("v2 question: the live names, and what they were called when observed; nothing selected", q2.fields.map((f) => f.name).join() === NAMES.v2.join() && q2.fields.every((f, i) => f.checked === 0 && f.words.includes(`Called “${NAMES.v1[i]}” when Synforma observed it`)), q2.text);
          await page.keyboard.press("Escape");
          await question(page).waitFor({ state: "hidden", timeout: 5000 });
          await endInFront(page, "v2", before, NAMES.v2, "v2 Escape");
        }
        const before = (await opportunities(page)).length;
        await toQuestion(page, version);
        await answerQuestion(page, PERSON);
        const refused = await untilCommit(page, { answers: PERSON });
        await refused.getByRole("button", { name: "Deny", exact: true }).click();
        await page.locator('[data-testid="simple-result"][data-outcome="abandoned"]').waitFor({ timeout: 30000 });
        await nothingLeaves(context, page, `${version} denied`, "denied");
        await toQuestion(page, version);
        await answerQuestion(page, PERSON);
        const dialog = await untilCommit(page, { answers: PERSON });
        const rows = await dialog.getByTestId("approval-field").evaluateAll((els) => els.map((e) => ({ source: e.dataset.source, name: e.children[0].textContent, said: e.querySelector('[data-testid="approval-source"]')?.textContent })));
        const dialogText = words(await dialog.innerText());
        check(`${version} approval: the person's four values come first, marked "Decided by you", with the requirement where there is one`, rows.slice(0, 4).map((r) => `${r.name}: ${r.said}`).join() === [...Object.keys(CRM_BASICS).map((n) => `${n}: Decided by you`), ...NAMES[version].map((n, i) => `${n}: Decided by you · requirement ${i + 1}`)].join() && rows.slice(0, 4).every((r) => r.source === "person") && !rows.slice(4).some((r) => r.source === "person") && VALUE_RE.test(dialogText), JSON.stringify(rows));
        check(`${version} approval: every other value says in words where it comes from and for which requirement it was entered`, rows.length > 7 && rows.every((r) => r.said) && rows.slice(4).every((r) => /requirement \d/.test(r.said) || (r.source === "application" && r.name === "Opportunity name")) && rows.some((r) => /^Suggested by Synforma in the work context/.test(r.said)) && rows.some((r) => /^Chosen by Synforma's rules/.test(r.said)), JSON.stringify(rows.map((r) => r.said)));
        await page.screenshot({ path: path.join(OUT, `demo-judgment-approval-${version}.png`) });
        await dialog.getByRole("button", { name: "Approve", exact: true }).click();
        await page.locator('[data-testid="simple-result"][data-outcome="completed"]').waitFor({ timeout: 120000 });
        const all = await opportunities(page);
        check(`${version}: one record, with the person's values`, all.length === before + 1 && all.some((o) => o.contact === "Tom Whitaker" && o.funding === "Allocated"), JSON.stringify(all));
        const s = await store(page);
        const text = await eventsText();
        const leak = VALUE_RE.exec(text);
        check(`${version}: the person's values are in no stored event`, !leak, leak ? text.slice(Math.max(0, leak.index - 200), leak.index + 100) : `${s.events.length} events`);
        check(`${version}: the audit says that a person decided, and not what`, s.audit.some((a) => a.action === "Judgment given" && a.actor === "admin" && NAMES[version].every((n) => a.detail.includes(n))) && !VALUE_RE.test(JSON.stringify(s.audit)));
        const decided = s.ledger.filter((e) => e.decidedBy === "person" && e.runId === Object.values(s.runs).sort((a, b) => b.startedAt - a.startedAt)[0].id);
        await nothingLeaves(context, page, `${version} approved`, "granted");
        check(`${version}: the ledger marks the person's values`, decided.length === 4 && decided.filter((e) => e.reliedOn.length).length === 2 && decided.filter((e) => e.reliedOn.length).every((e) => VALUE_RE.test(e.after.value)), JSON.stringify(decided.map((e) => e.action.label)));
      }
    } catch (e) {
      check("A script", false, e.stack || String(e));
      await page.screenshot({ path: path.join(OUT, "demo-judgment-99-a.png") }).catch(() => {});
    }
    await context.close();
  }

  // ── B. Every requirement flagged, the way a language model flags them ──
  {
    const { context, page } = await plannedDemo(browser, errors, { __judgment: ["A named decision-maker contact", "Budget status confirmed (Approved or Allocated)", "A decision timeline (not Unknown)", 'Competitors recorded, or "None identified"', "A next step scheduled within 14 days"] });
    try {
      const flagged = Object.values((await store(page)).programs)[0].parsed.requirements.filter((r) => r.judgment).map((r) => r.id);
      check("all flagged: the stand-in flags all five requirements", flagged.join() === "r1,r2,r3,r4,r5", flagged.join());
      for (const version of ["v1", "v2"]) {
        if (version === "v2") await update(page);
        const before = (await opportunities(page)).length;
        const q = await toQuestion(page, version);
        check(`${version}, all flagged: one question holds all nine fields of its screen, nothing selected or typed`, q.fields.length === 9 && q.fields.every((f) => f.checked === 0 && !f.text) && new Set(q.fields.map((f) => f.requirement)).size === 5, JSON.stringify(q.fields.map((f) => `${f.requirement} ${f.name}`)));
        await page.setViewportSize({ width: 390, height: 844 });
        const box = await question(page).boundingBox();
        const fits = await page.evaluate(() => {
          const d = document.querySelector('[data-testid="judgment-dialog"]');
          const list = d.querySelector('[data-testid="judgment-fields"]');
          const inside = (el) => { const r = el.getBoundingClientRect(); return r.left >= 0 && r.right <= innerWidth && r.top >= 0 && r.bottom <= innerHeight; };
          const reached = [...d.querySelectorAll('[data-testid="judgment-field"]')].every((f) => { const control = f.querySelector("input,textarea"); control.scrollIntoView({ block: "center" }); return inside(control); });
          list.scrollTop = 0;
          return { wide: d.scrollWidth <= d.clientWidth && list.scrollWidth <= list.clientWidth, scrolls: list.scrollHeight > list.clientHeight, list: list.clientHeight, reached, buttons: ["judgment-leave", "judgment-submit", "judgment-leave-note"].every((t) => inside(d.querySelector(`[data-testid="${t}"]`))) };
        });
        check(`${version}, all flagged, 390 px: the question fits, every field can be reached and both buttons stay on the screen`, box.x >= 0 && box.x + box.width <= 390 && box.height <= 844 && fits.wide && fits.scrolls && fits.reached && fits.buttons && fits.list > 250, JSON.stringify({ box, fits }));
        await page.screenshot({ path: path.join(OUT, `demo-judgment-all-390-${version}.png`) });
        await answerQuestion(page, crmPersonForAll());
        await page.setViewportSize({ width: 1440, height: 900 });
        const asked = await approveAll(page, page.locator('[data-testid="simple-result"][data-outcome]'), crmPersonForAll());
        const card = words(await result(page).innerText());
        check(`${version}, all flagged: no second question, the reminder and one approval for the commit, 5/5 and one record`, asked.questions.length === 0 && asked.length === 2 && isReminder(asked[0]) && !isReminder(asked[1]) && /Completed/.test(card) && /5\/5/.test(card) && (await opportunities(page)).length === before + 1, `${asked.questions.length} more questions · ${asked.length} approvals · ${card}`);
      }
    } catch (e) {
      check("B script", false, e.stack || String(e));
      await page.screenshot({ path: path.join(OUT, "demo-judgment-99-b.png") }).catch(() => {});
    }
    await context.close();
  }

  // ── C. A judgment requirement no field asks for: nothing is made up on the form, and approving is the person's statement ──
  {
    const text = "The regional director finds this customer trustworthy";
    const { context, page } = await plannedDemo(browser, errors, { __judgment: ["A named decision-maker contact", text] }, (o) => o.replace("5. A next step scheduled within 14 days", `5. A next step scheduled within 14 days\n6. ${text}`));
    try {
      await page.getByTestId("simple-run").click();
      const questions = [];
      const dialog = await untilCommit(page, { answers: { ...crmPersonForAll(), ...PERSON, Amount: "48000", "Expected close date": inDays(30), "Decision timeline": "This quarter" }, questions });
      const fields = questions.flatMap((q) => q.fields);
      const unsure = fields.filter((f) => f.requirement === "");
      check("no field for a judgment requirement: what the rules would have made up is asked about, with the reason and nothing selected", questions.length === 2 && unsure.some((f) => f.name === "Expected close date") && unsure.every((f) => f.checked === 0) && questions[0].text.includes("No requirement says what goes in here") && !fields.some((f) => f.name === "Decision timeline"), JSON.stringify(questions.map((q) => q.fields.map((f) => `${f.requirement} ${f.name}`))));
      const row = words(await dialog.locator('[data-testid="approval-field"][data-source="statement"]').innerText().catch(() => ""));
      const said = words(await dialog.innerText());
      check("no field for a judgment requirement: the approval lists it as the person's statement, once", row.includes(`Requirement 6: ${text}`) && /You make this statement by approving/.test(row) && /Synforma could not tell which field it is about: you decided "Amount"/.test(row) && !/found no field/.test(said) && said.split(text).length === 2, said);
      await dialog.getByRole("button", { name: "Deny", exact: true }).click();
    } catch (e) {
      check("C script", false, e.stack || String(e));
      await page.screenshot({ path: path.join(OUT, "demo-judgment-99-c.png") }).catch(() => {});
    }
    await context.close();
  }

  // ── D. Who wrote the work context ──
  const STEP = "Site walkthrough at the plant";
  const programOf = async (page) => Object.values((await store(page)).programs)[0];
  const reopen = async (page) => {
    await page.reload({ waitUntil: "networkidle" });
    await page.getByTestId("simple-connect-status").filter({ hasText: "Connected" }).waitFor({ timeout: 60000 });
    await page.locator('[data-testid="simple-progress"][data-stage="planned"]').waitFor({ timeout: 60000 });
  };
  {
    const { context, page } = await plannedDemo(browser, errors, { __judgment: ["A next step scheduled within 14 days"] }, null, {
      prepare: async (page) => {
        await page.getByTestId("simple-objective-details").click();
        const amount = page.locator("#simple-ctx-amount");
        const was = await amount.inputValue();
        await amount.fill("1");
        await amount.fill(was);
        await page.locator("#simple-ctx-nextStep").fill(STEP);
      },
    });
    try {
      const prog = await programOf(page);
      check("work context: the entry a person changed is recorded as theirs; one put back as it was is not", JSON.stringify(prog.personKeys) === '["nextStep"]' && prog.context.nextStep === STEP, JSON.stringify([prog.personKeys, prog.context]));
      await reopen(page);
      await page.getByTestId("simple-discover").click();
      await page.locator('[data-testid="simple-progress"]:not([data-stage="planned"])').waitFor({ timeout: 30000 });
      await page.locator('[data-testid="simple-progress"][data-stage="planned"]').waitFor({ timeout: 180000 });
      check("work context, page opened again and planned again: the record is still there", JSON.stringify((await programOf(page)).personKeys) === '["nextStep"]');
      const q = await toQuestion(page, "v1");
      check("work context, page opened again: the person's entry for exactly this field is not asked about, everything else is", q.fields.map((f) => f.name).join() === "Decision-maker,Funding stage,Next step date", q.fields.map((f) => f.name).join());
      const person = { ...PERSON, "Next step date": inDays(5) };
      await answerQuestion(page, person);
      const dialog = await untilCommit(page, { answers: person });
      const row = words(await dialog.getByTestId("approval-field").filter({ hasText: STEP }).innerText());
      check("work context: the approval says that the entry is from the work context the person wrote", new RegExp(`^Next step ${STEP} From your work context.* · requirement 5$`).test(row), row);
      await dialog.getByRole("button", { name: "Approve", exact: true }).click();
      await page.locator('[data-testid="simple-result"][data-outcome="completed"]').waitFor({ timeout: 120000 });
      const s = await store(page);
      check("work context: the ledger marks it as the person's, and no event or approval holds it", s.ledger.some((e) => e.decidedBy === "person" && e.after?.value === STEP) && !JSON.stringify([s.events, s.approvals, s.audit]).includes(STEP));
      const file = await exported(context);
      const out = Object.values(file.programs)[0];
      check("work context: the export leaves the entry out, with its key, and keeps the suggestions", !JSON.stringify(file).includes(STEP) && !("personKeys" in out) && out.context.amount === "48000", JSON.stringify([out.personKeys, out.context]));

      // The same program as a version of Synforma without the record stored it.
      await page.evaluate(() => {
        const all = JSON.parse(localStorage.getItem("synforma-store-v1"));
        for (const p of Object.values(all.state.programs)) delete p.personKeys;
        localStorage.setItem("synforma-store-v1", JSON.stringify(all));
      });
      await reopen(page);
      const old = await toQuestion(page, "v1");
      check("a program stored without a record: nobody wrote its context, so the field is asked about", old.fields.map((f) => f.name).join() === "Decision-maker,Funding stage,Next step,Next step date" && (await programOf(page)).context.nextStep === STEP, old.fields.map((f) => f.name).join());
      await page.keyboard.press("Escape");
    } catch (e) {
      check("D script", false, e.stack || String(e));
      await page.screenshot({ path: path.join(OUT, "demo-judgment-99-d.png") }).catch(() => {});
    }
    await context.close();
  }

  // ── E. A date Synforma suggested on an earlier day ──
  {
    const { context, page } = await plannedDemo(browser, errors, { __judgment: ["A requested delivery date at least 10 days out"] }, null, { target: "erp" });
    try {
      const saved = (await programOf(page)).context.deliveryDate;
      await context.addInitScript((shift) => {
        const Real = Date;
        window.Date = class extends Real {
          constructor(...a) { if (a.length) super(...a); else super(Real.now() + shift); }
          static now() { return Real.now() + shift; }
        };
      }, 3 * 86400000);
      await reopen(page);
      const suggestedNow = await page.evaluate(() => { const d = new Date(); d.setDate(d.getDate() + 14); return d.toISOString().slice(0, 10); });
      await page.getByTestId("simple-run").click();
      // The screen before it holds a field no requirement asks for.
      await answerQuestion(page, { Description: "Standing desks for the Berlin office" });
      const q = await readQuestion(page);
      const date = q.fields.find((f) => /delivery date/i.test(f.name));
      check("three days later: the date suggested when the program was planned is asked about, and nothing is entered", saved < suggestedNow && date && !date.text, JSON.stringify({ saved, suggestedNow, fields: q.fields.map((f) => f.name) }));
      await page.keyboard.press("Escape");
      // The application then asks for what it does not mark as required, and that is put to the person as well.
      await readQuestion(page);
      await page.keyboard.press("Escape");
      await result(page).waitFor({ timeout: 120000 });
      const s = await store(page);
      check("three days later: the run ends in front of the commit, and nothing is recorded as a person's decision", (await result(page).getAttribute("data-outcome")) === "abandoned" && !s.ledger.some((e) => e.decidedBy === "person" && e.reliedOn.length) && !s.ledger.some((e) => e.after?.value === saved) && Object.keys(s.approvals).length === 0, words(await result(page).innerText()));
    } catch (e) {
      check("E script", false, e.stack || String(e));
      await page.screenshot({ path: path.join(OUT, "demo-judgment-99-e.png") }).catch(() => {});
    }
    await context.close();
  }

  const real = errors.filter((e) => !/hydrat/i.test(e));
  check("no page errors", real.length === 0, real.join(" | "));
  console.log(failed ? `\n${failed} check(s) failed` : "\nALL PASS");
  process.exitCode = failed ? 1 : 0;
  await browser.close();
})().catch((e) => { console.error(e); process.exit(1); });
