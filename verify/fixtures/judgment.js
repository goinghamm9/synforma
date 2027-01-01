// The person of the browser specs: what somebody who knows the deal answers for the judgment fields. Specs pass it openly
// (`act(ctx, true, { answers })`); nothing in the product or in the engine knows these values.

const inDays = (n) => { const d = new Date(); d.setDate(d.getDate() + n); return d.toISOString().slice(0, 10); };

/** The fields of the CRM form that no requirement asks for. The opportunity's name comes from the lead and is kept. */
const CRM_BASICS = { Amount: "48000", "Expected close date": inDays(30) };

/**
 * With the two requirements of the CRM's default objective that the rules flag, on both interface versions. The stage is asked
 * about only where the plan would fill it: a recorded workflow does, and a recording keeps no values.
 */
const CRM_PERSON = { ...CRM_BASICS, Stage: "Qualification", r1: "Helen Marsh — VP Operations", r2: "Approved" };

/**
 * The workspace assistant: who reviews, and an approved template with its instructions. The project's name is the plan's; it
 * is asked about only when the application has one of that name already.
 */
const ASSISTANT_PERSON = {
  "Instruction template": "Approved: Support assistant",
  Instructions: "Draft replies to support tickets from the connected knowledge. Escalate what it does not cover.",
  Reviewer: "Daniel Okafor — Security lead",
  "Project name": "Support triage helper B",
  "I confirm this project follows the AI use policy": "true",
};

// What the other applications ask: the fields no requirement covers, and the box each has on its commit screen.
const BILLING_PERSON = { "I confirm this refund follows the refund policy": "true" };
// Two fields of the database form have such a word in their help text: row level security is "recommended", and the expression
// of a policy is "evaluated" per row. The first is called something else in the update.
const DATA_PERSON = { "Row level security": "true", "RLS protection": "true", "Using expression": "auth.uid() = user_id", Role: "authenticated", "I understand new tables must keep row level security on": "true" };
const ERP_PERSON = { Description: "Standing desks for the Berlin office", "Item description": "Height-adjustable desk 160 cm", Quantity: "8", "This requisition is not split to stay under an approval limit": "true" };

/** Answers for every field of the CRM form when a model flags all five requirements. The first name is the current release's, the second the update's. */
const crmPersonForAll = () => ({
  ...CRM_PERSON,
  r3: "This quarter",
  "Northwind Systems": "false",
  "Contoso Cloud": "false",
  Fabrikam: "false",
  "None identified": "true",
  "Next step": "Site walkthrough",
  "Next action": "Site walkthrough",
  "Next step date": inDays(5),
  "Next action date": inDays(5),
  "Follow-up date": inDays(5),
});

// ── The person in front of Mission Control ──

/** The question that is on the screen, field by field, as a person reads it. */
async function readQuestion(page) {
  const dialog = page.getByTestId("judgment-dialog");
  await dialog.waitFor({ timeout: 120000 });
  const fields = await dialog.getByTestId("judgment-field").evaluateAll((els) =>
    els.map((el) => ({
      name: el.dataset.field,
      requirement: el.dataset.requirement,
      options: [...el.querySelectorAll('[data-testid="judgment-option"]')].map((o) => o.textContent.trim()),
      checked: el.querySelectorAll("input:checked").length,
      text: el.querySelector('[data-testid="judgment-text"]')?.value ?? null,
      words: el.textContent.replace(/\s+/g, " ").trim(),
    })),
  );
  return { text: (await dialog.innerText()).replace(/\s+/g, " "), fields };
}

/** Answers the question on the screen: by field name, else by requirement. A field without an answer stays open. Returns the question as it was asked. */
async function answerQuestion(page, answers = CRM_PERSON) {
  const question = await readQuestion(page);
  const dialog = page.getByTestId("judgment-dialog");
  for (const [i, f] of question.fields.entries()) {
    const value = answers[f.name] ?? answers[f.requirement];
    if (value === undefined) continue;
    const field = dialog.getByTestId("judgment-field").nth(i);
    if (f.options.length) await field.locator(`input[type="radio"][value="${value}"]`).check();
    else await field.getByTestId("judgment-text").fill(value);
  }
  await dialog.getByTestId("judgment-submit").click();
  await dialog.waitFor({ state: "hidden", timeout: 10000 });
  return question;
}

/** Ticks the boxes of the commit screen in an open approval, the ones this person ticks. */
async function tickBoxes(dialog, answers = CRM_PERSON) {
  for (const box of await dialog.getByTestId("approval-box").all()) if (answers[await box.getAttribute("data-box")] === "true") await box.locator("input").check();
}

const approvalOf = (page) => page.getByRole("dialog", { name: /Approval required/ });

/** Plays the person until the run asks for an approval or `done` appears; the questions on the way are answered and pushed to `questions`. */
async function untilApproval(page, { answers = CRM_PERSON, done, questions = [] } = {}) {
  const question = page.getByTestId("judgment-dialog");
  const approval = approvalOf(page);
  for (;;) {
    let next = question.or(approval);
    if (done) next = next.or(done);
    await next.first().waitFor({ timeout: 180000 });
    if (await question.count()) questions.push(await answerQuestion(page, answers));
    else return (await approval.count()) ? approval : null;
  }
}

// What the CRM shows in front of its review screen. Nobody but the person can say that they have understood it.
const REMINDER = { title: "Data quality reminder", button: "I understand", text: "Opportunities missing qualification details are excluded from forecasting." };
/** Whether a request puts the reminder to the person: its button, its title and what it says. */
const isReminder = (text) => Object.values(REMINDER).every((t) => text.replace(/\s+/g, " ").includes(t));

/** Reads the reminder in the open approval and acknowledges it. Anything else there is an error. Returns the request as it was read. */
async function acknowledge(page, dialog = approvalOf(page), button = "Approve") {
  await dialog.waitFor({ timeout: 120000 });
  const text = (await dialog.innerText()).replace(/\s+/g, " ");
  if (!isReminder(text)) throw new Error(`The request is not about the reminder: ${text.slice(0, 300)}`);
  await dialog.getByRole("button", { name: button, exact: true }).click();
  // The next request can follow at once: this one is gone when the reminder is.
  await dialog.getByTestId("approval-dialog-text").waitFor({ state: "detached", timeout: 15000 });
  return text;
}

/** The same as untilApproval for a run on the CRM: the questions and the reminder, up to the approval of the commit. */
async function untilCommit(page, options = {}) {
  await untilApproval(page, options);
  await acknowledge(page);
  return untilApproval(page, options);
}

/**
 * Plays the person through a whole run: answers the questions and approves every request (a control whose name now says it
 * commits asks too, not only the step's commit). Returns the texts of the approvals, with `questions` next to them.
 */
async function approveAll(page, done, answers = CRM_PERSON) {
  const asked = [];
  asked.questions = [];
  for (;;) {
    const dialog = await untilApproval(page, { answers, done, questions: asked.questions });
    if (!dialog) return asked;
    asked.push((await dialog.innerText()).replace(/\s+/g, " "));
    await tickBoxes(dialog, answers);
    await dialog.getByRole("button", { name: "Approve", exact: true }).click();
    await dialog.waitFor({ state: "hidden", timeout: 10000 });
  }
}

/** Answers the questions up to the next approval, whatever it is about, and decides that one. */
async function decideNext(page, decision, answers = CRM_PERSON) {
  const dialog = await untilApproval(page, { answers });
  if (decision === "Approve") await tickBoxes(dialog, answers);
  await dialog.getByRole("button", { name: decision, exact: true }).click();
}

/** Answers the questions on the CRM, acknowledges its reminder, and decides the approval of the commit. */
async function decideCommit(page, decision, answers = CRM_PERSON) {
  const dialog = await untilCommit(page, { answers });
  if (decision === "Approve") await tickBoxes(dialog, answers);
  await dialog.getByRole("button", { name: decision, exact: true }).click();
}

module.exports = { ASSISTANT_PERSON, BILLING_PERSON, DATA_PERSON, ERP_PERSON, CRM_BASICS, CRM_PERSON, crmPersonForAll, inDays, readQuestion, answerQuestion, REMINDER, isReminder, acknowledge, tickBoxes, untilApproval, untilCommit, approveAll, decideNext, decideCommit };
