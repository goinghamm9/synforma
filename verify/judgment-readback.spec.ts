/**
 * What a person answered is read back before a commit, or the run ends; and a screen's own heading is no group. X1 and X2
 * are the points of the rule. How the own heading is found in a document is checked in judgment-forms.spec.js; here is what
 * is made of it. Run from the repository root: npx tsx verify/judgment-readback.spec.ts
 */
import { asksForJudgment, carriesWordsOf, judgmentAnsweredBy } from "../lib/synforma/planner/heuristic";
import { choicesOf } from "../lib/synforma/engine/choices";
import type { PageModel, SemanticElement } from "../lib/synforma/types";
import { pageWith, type FakeApp } from "./fixtures/fake-app";
import { answers, bound, button, byTabs, byWizard, click, commit, CREATE, DM, f, fill, flow, FORM, HELEN, NEXT, people, R1, reqs, run, savingApp, screensApp, step, TOM, type Options } from "./fixtures/judgment-form";

let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail && !ok ? ` — ${detail}` : ""}`);
  if (!ok) failed += 1;
};
type Ran = Awaited<ReturnType<typeof run>>;
const text = (name: string, extra: Partial<SemanticElement> = {}) => f(name, "textbox", extra);
const rows = (r: Ran, n = 0) => (r.approvals[n]?.fields ?? []).map((x) => `${x.label}=${x.value} (${x.source}${x.unread ? ", unread" : ""})`).join("; ");
const NOTE = bound(text("Delivery note"), "n2");
const COST = text("Cost code", { required: true });
const N = click("Next", { targetCommit: false });
const SAVE = button("Save and continue");
const SAVING = click("Save and continue", { targetCommit: true });
const TOM_SAYS = answers({ "Decision-maker": TOM, "Cost code": "CC-7" });
const CANNOT_SEE = /Synforma cannot see whether the form still holds your answer/;

// ─────────────── X1: an answer that nothing shows stops the run ───────────────

async function readBackCases() {
  // The fourth round's wizard: no way back, and the second screen changes the answer of the first.
  const oneWay = async (saved: boolean, o: Options = {}) => {
    const app = screensApp([{ els: [DM, saved ? SAVE : NEXT] }, { els: [text("Delivery note"), CREATE] }], (n, at) => (["Next", "Save and continue"].includes(n) ? at + 1 : undefined), { onEntry: (n) => { if (n === "Delivery note") app.change(DM.key, { value: HELEN }); return undefined; } });
    const r = await run(app, flow(step("s1", [fill(DM, "{{req:r1}}"), saved ? SAVING : N]), step("s2", [NOTE.fill, commit])), { requirements: [R1, NOTE.need], ask: TOM_SAYS, ...o });
    return { ...r, saved: app.saved };
  };
  for (const saved of [false, true]) {
    const r = await oneWay(saved);
    check(`a one-way wizard ${saved ? "saved screen by screen" : "with a plain Next"} whose second screen changes the decision-maker: abandoned, nothing sent, nobody asked to approve it [X1, R4-C1]`, r.outcome === "abandoned" && !r.saved.length && r.approvals.length === (saved ? 1 : 0) && !r.app.clicked.includes("Create opportunity"), r.shown);
    check("the run says that it cannot see whether the form still holds the answer, and names the field [X1]", r.left.length === 1 && /^Decision-maker: /.test(r.left[0]) && CANNOT_SEE.test(r.left[0]) && CANNOT_SEE.test(r.error ?? "") && /you finish this step/.test(r.error ?? ""), r.shown);
    check("and its events keep what the person chose out [X1]", !r.text.includes("Tom Reyes"), r.text);
  }
  const auto = await oneWay(false, { policy: { commits: "auto" } });
  check("so does one where nobody would approve [X1]", auto.outcome === "abandoned" && !auto.saved.length && CANNOT_SEE.test(auto.error ?? ""), auto.shown);
  for (const [who, o] of [["a run a person started", { actor: "human" }], ["a run of single steps", { policy: { steps: ["s1", "s2"] } }]] as [string, Options][]) {
    const r = await oneWay(false, o);
    check(`and ${who}, when it has an answer [X1]`, r.questions.length === 1 && !r.saved.length && CANNOT_SEE.test(r.error ?? ""), r.shown);
  }
  const wrote = await oneWay(false, { ask: undefined, context: { "Decision-maker": TOM }, personKeys: ["Decision-maker"] });
  check("an answer the person wrote in the work context is read back like one they gave in the run [X1]", wrote.outcome === "abandoned" && !wrote.saved.length && CANNOT_SEE.test(wrote.error ?? ""), wrote.shown);

  // Everything else keeps its line in the approval.
  const plain = screensApp([{ els: [COST, NEXT] }, { els: [text("Delivery note"), CREATE] }], byWizard);
  const other = await run(plain, flow(step("s1", [N]), step("s2", [NOTE.fill, commit])), { requirements: [NOTE.need], ask: TOM_SAYS });
  check("a person's answer to a field that asks for no judgment is listed as entered earlier, and the run goes on [X1, V6]", plain.saved.length === 1 && /Cost code=CC-7 \(person, unread\)/.test(rows(other)) && other.approvals[0].fields![0].on === FORM.heading, rows(other) + other.shown);
  const both = screensApp([{ els: [NOTE.fill.targetName ? text("Delivery note") : DM, NEXT] }, { els: [DM, CREATE] }], byWizard);
  const agents = await run(both, flow(step("s1", [NOTE.fill, N]), step("s2", [fill(DM, "{{req:r1}}"), commit])), { requirements: [R1, NOTE.need], ask: TOM_SAYS });
  check("so is a value an agent entered [X1, V6]", both.saved.length === 1 && /Delivery note=.* \(rule, unread\)/.test(rows(agents)) && /Decision-maker=Tom Reyes — Procurement Analyst \(person\)/.test(rows(agents)), rows(agents) + agents.shown);
  // By its own words, with nothing flagged.
  const own = people("Approver");
  const words = screensApp([{ els: [own, NEXT] }, { els: [text("Delivery note"), CREATE] }], byWizard);
  const byWords = await run(words, flow(step("s1", [N]), step("s2", [NOTE.fill, commit])), { requirements: [NOTE.need], ask: answers({ Approver: TOM }) });
  check("a field that asks for a judgment by its own words counts, also where nothing is flagged [X1]", !words.saved.length && CANNOT_SEE.test(byWords.error ?? "") && !byWords.approvals.length, byWords.shown);
  const maybe = text("Primary contact", { required: true });
  const scored = screensApp([{ els: [maybe, NEXT] }, { els: [text("Delivery note"), CREATE] }], byWizard);
  const under = await run(scored, flow(step("s1", [N]), step("s2", [NOTE.fill, commit])), { requirements: [R1, NOTE.need], ask: answers({ "Primary contact": "Tom" }) });
  check("so does one that was put to the person under a flagged requirement [X1]", under.questions[0]?.fields[0].requirements.length === 1 && !scored.saved.length && CANNOT_SEE.test(under.error ?? ""), under.shown);

  // The places an answer can be read in.
  const second = (extra: Partial<PageModel>, els: SemanticElement[] = [CREATE]) => run(savingApp([DM, NEXT], {}, (n, a: FakeApp) => { if (n === "Next") a.show(els, { ...FORM, definitions: [], ...extra }); }), flow(step("s1", [fill(DM, "{{req:r1}}"), N]), step("s2", [commit])), { requirements: [R1], ask: TOM_SAYS });
  const review = await second({ definitions: [{ label: "Decision-maker", value: TOM }] });
  check("read on a review screen, it goes on [X1]", review.outcome === "completed" && review.approvals.length === 1 && !rows(review).includes("unread"), review.shown);
  const back = screensApp([{ els: [DM, NEXT] }, { els: [button("Back"), CREATE] }], byWizard);
  const stepped = await run(back, flow(step("s1", [fill(DM, "{{req:r1}}"), N]), step("s2", [commit])), { requirements: [R1], ask: TOM_SAYS });
  check("read one step back, it goes on [X1]", back.saved.length === 1 && !rows(stepped).includes("unread"), stepped.shown);
  const tab = (name: string, expanded: boolean) => f(name, "tab", { expanded, panel: true });
  const tabs = screensApp([{ els: [tab("People", true), tab("Main", false), DM, CREATE] }, { els: [tab("People", false), tab("Main", true), text("Delivery note"), CREATE] }], byTabs("People", "Main"));
  const behind = await run(tabs, flow(step("s1", [fill(DM, "{{req:r1}}"), { kind: "expand", target: "tab:main", targetName: "Main", targetRole: "tab", label: "Expand Main" }, NOTE.fill, commit])), { requirements: [R1, NOTE.need], ask: TOM_SAYS });
  check("read behind a tab, it goes on [X1]", tabs.saved.length === 1 && !rows(behind).includes("unread"), behind.shown);

  // Right before the click: what was on the screen at the gate is gone when the cursor arrives.
  for (const commits of ["ask", "auto"] as const) {
    let looks = 0;
    const app = savingApp([DM, text("Delivery note"), CREATE]);
    const perform = app.driver.perform.bind(app.driver);
    app.driver.perform = (async (action, guard) => {
      if (action.targetName === "Create opportunity" && !looks++) app.show([text("Delivery note"), CREATE], FORM);
      return perform(action, guard);
    }) as typeof app.driver.perform;
    const r = await run(app, flow(step("s1", [fill(DM, "{{req:r1}}"), commit])), { requirements: [R1], ask: TOM_SAYS, policy: { commits } });
    check(`a field that vanishes between the gate and the click (commits: ${commits}): nothing is sent [X1]`, looks === 1 && !app.saved.length && CANNOT_SEE.test(r.error ?? ""), r.shown);
  }
}

void (async () => {
  await readBackCases();
  console.log(failed ? `\n${failed} check(s) failed` : "\nALL PASS");
  process.exit(failed ? 1 : 0);
})();
