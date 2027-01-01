/**
 * The words that make a requirement a judgment: both tables of the review (z-vocabulary.md, second part), every entry of
 * the list in its endings over generated texts, ordinary texts that stay routine, and every reader of the flag.
 * Run from the repository root: npx tsx verify/judgment-words.spec.ts
 */
import { reconstructWorkflow, type TraceEvent } from "../lib/synforma/engine/demonstration";
import { stepTrust } from "../lib/synforma/engine/trust";
import { asksAPerson } from "../lib/synforma/ensemble/changes";
import { readObjective, wordedAsJudgment } from "../lib/synforma/ensemble/objective";
import { HeuristicPlanner, JUDGMENT_WORDS, asksForJudgment, needsJudgment, parseRequirements, resolveValueFrom } from "../lib/synforma/planner/heuristic";
import { mergeParsed } from "../lib/synforma/planner/remote";
import { structureObjective } from "../lib/synforma/server/mcp/tools";
import { TARGET_APPS } from "../lib/synforma/targets";
import type { ParsedObjective, Requirement } from "../lib/synforma/types";
import { answers, commit, CREATE, f, fill, flow, FORM, NEXT, nobody, people, planned, run, savingApp, step, TOM } from "./fixtures/judgment-form";

let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail && !ok ? ` — ${detail.slice(0, 600)}` : ""}`);
  if (!ok) failed += 1;
};
const list = (text: string) => text.split(",").map((x) => x.trim()).filter(Boolean);

// ─────────────── the tables of the review ───────────────

function tableCases() {
  const flaggedThen = list("Approve the request, Approval recorded, Review completed, Assess the risk, Confirm the address, Verified by finance, Decision maker, Budget owner, Funding stage, Sponsor, Accurate figures");
  const missedThen = list("Approved by, Approved by a director, A named approver, Approver, Reviewed by legal, A reviewer assigned, Reviewer, Manager's judgment, Judgement of fit, Assessment of risk, Risk assessed, Confirmed with the customer, Verification done, Decision-makers named, Budgeted amount, Funded, Sponsored by, Accuracy checked, Appropriately classified");
  const attacked = list(`Who makes the decision, Who made the decision, The manager decides, Decided, To be decided, Final decision, Decision by the board, Decision recorded, Decision: accept or reject, Responsible for the decision, Deciding manager, Decision taker, Accept or reject, Go/no-go, Who has the final say,
    Evaluated by, Evaluate the risk, Risk rating, Agreed by, Accepted by, Consent given, Permission from the manager, Signed by the director, Countersigned by, Checked by, Audited by, Inspected by, Vetted by, Recommended by, Recommendation, Cleared by legal, Ratified by, Waived by, Suitability, Is the address correct,
    Sign it all off, Sign them all off, Sign the quarterly report off, Sign - off, Signature of the director, Agreed with legal, Aprroved by, Reveiwed by, Appr. by, Auth. by`);
  const joined = list("managerApproval, ManagerApproval, finalApproval, isApproved, needsReview, nameOfApprover, signedOffBy, whoDecides, QAReview, HRApproval, L1Approval, isVerified, costBudget, approvedBy, manager_approval, \u0410pprover, Appr\u043ever");
  const spanish = list(`Aprobado por, Aprobación del director, Aprobador, Quién aprueba, Autorizado por, Autorización, Revisado por, Revisor, Revisión legal, Validado por, Certificado por, Firmado por, Firma del director, Visto bueno del jefe, V.º B.º, Decisión, Quién decide, Decidido por, Evaluado por, Evaluación, Presupuesto aprobado, Avalado por, Conformidad, Verificado por, Confirmado por, Confirmación`);
  const lacked = list("Authorised by, Authorized by, Signed off by, Sign-off, Validated by, Certified by, Endorsed by, Attested by, The decision owner, Who decides");
  for (const [name, texts] of [["what the list flagged before", flaggedThen], ["the same words in other endings", missedThen], ["the acts the list lacked", lacked], ["the acts the reviewers showed, in any order of words, misspelt or cut short", attacked], ["a word inside a name, or with a letter of another alphabet that looks the same", joined], ["the same acts in Spanish", spanish]] as const) {
    const missed = texts.filter((t) => !needsJudgment(t));
    check(`table: ${name}`, !missed.length, missed.join(", "));
  }
}

// ─────────────── every entry, in every ending ───────────────

/** The words of each entry, in the order of the list. A new entry needs a line here. */
const ENDINGS = [
  "decide, decides, decided, deciding, decider, deciders, decidido, who decides, who will decide, whoever decides, decidido por",
  "decision, decisions, decision maker, decision makers, decision-maker, decision-makers, decisionmaker, decision-making, decision owner, decision-owner, decisionowner, decision ownership, owner of the decision, owns this decision, decision made by, decision taken by, decision taker, decisión, decisiones",
  "go or no go, go/no-go, go / no-go, final say",
  "buyer, buyers, buyer's, comprador, compradora, compradores",
  "stakeholder, stakeholders",
  "champion, champions, championed, championing",
  "sponsor, sponsors, sponsored, sponsoring, sponsorship, co-sponsor, cosponsor, unsponsored, patrocinador, patrocinado",
  "budget, budgets, budgeted, budgeting, budgetary, unbudgeted, presupuesto, presupuestado",
  "fund, funds, funded, funding, fundings, funder, funders, unfunded, underfunded, overfunded, defunded, cofunded",
  "judge, judges, judged, judging, judgment, judgement, judgments, judgmental, misjudged, prejudged, juzgado",
  "assess, assesses, assessed, assessing, assessment, assessments, assessor, reassessed, preassessment",
  "evaluate, evaluates, evaluated, evaluating, evaluation, evaluations, evaluator, reevaluated, evaluado, evaluación",
  "rating, ratings, rated by, scored by, graded by",
  "review, reviews, reviewed, reviewing, reviewer, reviewers, rereviewed, prereview, peer-reviewed, reveiwed, revisado, revisada, revisor, revisora, revisar, revisión legal, revisión del contrato",
  "approve, approves, approved, approving, approver, approvers, approval, approvals, disapproved, pre-approved, preapproved, unapproved, aprroved, aproved, aprobado, aprobada, aprobación, aprobador, aprobar, aprueba, aprueban",
  "authorise, authorize, authorises, authorizes, authorised, authorized, authorising, authorizing, authoriser, authorizer, authorisation, authorization, unauthorised, preauthorized, reauthorization, deauthorized, autorizado, autorización, autorizar",
  "appr. by, auth. by, appr by, rev. by, verif. by, conf. by",
  "permission of, permission from, permission by, permiso de, permiso del, permitted by, allowed by, granted by, waived by",
  "sign, signs, signed, signing, signer, signers, signatory, signatories, countersigned, co-signed, sign off, signs off, signed off, signing off, sign-off, sign-offs, signoff, signed-off, sign offs, sign it off, signed them off, signs the invoice off, sign each page off, sign it all off, sign by",
  "signature, signatures, firma, firmas, firmado, firmada, firmante, firmar",
  "visto bueno, v.º b.º, vº bº",
  "endorse, endorses, endorsed, endorsing, endorser, endorsement, endorsements, unendorsed, reendorsed, aval, avalado, avalada",
  "agree, agrees, agreed, agreeing, disagreed, agreement, agreements, acuerdo, de acuerdo",
  "accept, accepts, accepted, accepting, acceptance, accepter, unaccepted, acepta, aceptado, aceptar, aceptación",
  "consent, consents, consented, consenting, consentimiento, conformidad",
  "recommend, recommends, recommended, recommending, recommendation, recommendations, recomendado, recomendación, recomend",
  "confirm, confirms, confirmed, confirming, confirmation, confirmations, reconfirmed, unconfirmed, preconfirmed, disconfirmed, confirmado, confirmación",
  "verify, verifies, verified, verifying, verifier, verifiers, verification, verifications, verifiable, reverified, unverified, preverified, verificado",
  "validate, validates, validated, validating, validator, validators, validation, validations, revalidated, unvalidated, invalidated, prevalidated, validado, validación, validar",
  "checked by, audited by, inspected by, vetted by, cleared by, ratified by, auditado por",
  "certify, certifies, certified, certifying, certifier, certifiers, certifiable, certification, certifications, recertified, uncertified, decertified, certificado por",
  "attest, attests, attested, attesting, attestation, attestations, attestor, unattested",
  "accurate, accurately, accuracy, inaccurate, inaccuracy",
  "correct, correctly, correctness, incorrect",
  "appropriate, appropriately, appropriateness, inappropriate, suitable, suitability, unsuitable",
].map(list);

const HYPHENATED = /^(?:co|peer|pre)-/;
/** As the reader compares them. */
const plain = (w: string) => w.normalize("NFKC").normalize("NFD").replace(/\p{M}+/gu, "");
const whole = (entries: string[], start = "(?<![\\p{L}\\p{N}])") => new RegExp(`${start}(?:${entries.join("|")})(?![\\p{L}\\p{N}])`, "iu");

/** Texts a requirement or a field can put around a word. None of them asks for a judgment itself. */
const FRAMES: ((w: string) => string)[] = [
  (w) => w, (w) => `${w} the director`, (w) => `${w}: Helen`, (w) => `A named ${w}`, (w) => `The form must say ${w}`, (w) => `Name (${w})`, (w) => `"${w}"`, (w) => `${w}, then the date`,
  (w) => `Cost center and ${w}`, (w) => `Date/${w}`, (w) => `${w}.`, (w) => `1. ${w} on the form`, (w) => `Region · ${w}`, (w) => `non-${w}`,
];
/** The ways the same words are written in a label, an export or a pasted text. */
const WRITTEN: Record<string, (w: string) => string> = {
  "as it is": (w) => w,
  "in capitals": (w) => w.toUpperCase(),
  "with a capital": (w) => w[0].toUpperCase() + w.slice(1),
  "with a dash of another kind": (w) => w.replace(/-/g, "\u2011"),
  "with an en dash": (w) => w.replace(/-/g, "\u2013"),
  "with spaces that do not break": (w) => w.replace(/ /g, "\u00a0"),
  "with two spaces": (w) => w.replace(/ /g, "  "),
  "with underscores": (w) => w.replace(/[ -]/g, "_"),
  "with a soft hyphen in it": (w) => `${w.slice(0, 3)}\u00ad${w.slice(3)}`,
  "with joined letters": (w) => w.replace(/fi/g, "\ufb01"),
  "with a curly apostrophe": (w) => w.replace(/'/g, "\u2019"),
};

function endingCases() {
  check("every entry of the list has its endings here", ENDINGS.length === JUDGMENT_WORDS.length, `${ENDINGS.length} of ${JUDGMENT_WORDS.length}`);
  check("no text around the words asks for a judgment itself", FRAMES.every((frame) => !needsJudgment(frame("zebra"))), FRAMES.map((frame) => frame("zebra")).filter(needsJudgment).join(" | "));
  JUDGMENT_WORDS.forEach((entry, i) => {
    const own = whole([entry]);
    const others = whole(JUDGMENT_WORDS.filter((_, j) => j !== i));
    const words = ENDINGS[i] ?? [];
    // Held by this entry and no other, so that a broken entry cannot hide behind its neighbour.
    const strays = words.filter((w) => !own.test(plain(w).replace(HYPHENATED, "")) || others.test(plain(w)));
    check(`"${words[0]}": each of its ${words.length} forms is this entry's and no other's`, words.length > 1 && !strays.length, strays.join(", "));
    const missed = Object.entries(WRITTEN).flatMap(([way, write]) => words.flatMap((w) => FRAMES.map((frame) => frame(write(w))).filter((t) => !needsJudgment(t)).map((t) => `${way}: ${t}`)));
    check(`"${words[0]}" flags in every form, in ${FRAMES.length} texts written ${Object.keys(WRITTEN).length} ways`, !missed.length, missed.slice(0, 8).join(" | "));
    // "pre-approved" keeps its word after the hyphen, whatever stands in front.
    // A phrase can hold its word further on: "who decides".
    const inside = words.filter((w) => !/[ /-]/.test(w) && (needsJudgment(`x${w}`) || needsJudgment(`The qu${w} code`)));
    check(`"${words[0]}" does not flag as the end of another word`, !inside.length, inside.join(", "));
  });
}

// ─────────────── what stays routine ───────────────

const ORDINARY = `
Opportunity name; Full name; First name; Account name; Legal name of the supplier; Project name; Table name in snake_case; Contact name; A name on the form; Name of the site
Delivery date; Start date; A close date within 90 days; Date of birth; Due date; Expiry date; Invoice date; Date received; Signed date; Date of signature; Valid from; Valid until; Decision timeline; Decision date
Amount; Total amount; Refunded amount; Amount of the refund; Tax amount; Net price; Unit price; Discount; Discount percent; Currency; Exchange rate; Deposit paid; Prefund balance; Opening balance
Cost center; Cost center code; Postal code; Country code; Material group; SKU; Case reference; Invoice number; Certificate number; Certificate of origin attached; Serial number; Tax ID; Account number; Authority code; Conformity code
Note to the customer; Internal note; Description; Comments; Remarks; Item description; Free text; Meeting notes; Table description; Summary of the call; Subject line
Reason for refund; Refund reason selected; Reason for return; Business justification; Justification of at least two sentences; Cause of the delay; Explanation of the change
Quantity; Number of seats; Units ordered; Headcount; Weight in kilograms; Length; Number of nights; Count of pallets; Hours worked; Page count
Email address; Phone number; Street; City; Country; Region; Website; Time zone; Language; Office; Building
Owner; Assigned to; Priority; Severity; Status; Stage; Category; Type; Channel; Department; Team; Eligibility; Risk level; Exception granted; Model; Role; Plan
Author; Authoring tool; Author of the article; Preview; Previewed on; Viewer; Interview date; Overview; Assets; Fundamental type; Fundamentals course; Refunds; Refunding account; Foundation; Proverb; Proving ground; Design offset; Designed offline; Sign in; Sign up; Signal strength; Signage; Official name; Cosign fee; Offset; Office hours; Contest entry; Latest version; Attendance; Attempt count; Validity period; Valid value; Invalid entries; Who attended; Who decorates the hall; Undecided seats; Owner of the account; Owner of the car; Decision timeline recorded; Decision reference; Championship; Proof of delivery; Disapprobation; Buying price; Stake; Holder; Proper noun; Nudge; Bridge; Badge number
At least one connected knowledge source; Data retention of 30 days or less; Row level security enabled; A primary key column named id; Competitors recorded; A next step scheduled within 14 days; Shipping method; Payment terms; Delivery address; Attachment uploaded; A receipt attached
`.split(/[;\n]/).map((x) => x.trim()).filter(Boolean);

async function ordinaryCases() {
  check("there are at least 100 ordinary texts, each once", ORDINARY.length >= 100 && new Set(ORDINARY).size === ORDINARY.length, `${ORDINARY.length}, ${ORDINARY.filter((x, i) => ORDINARY.indexOf(x) !== i).join()}`);
  const flagged = ORDINARY.filter(needsJudgment);
  check(`${ORDINARY.length} ordinary texts stay routine`, !flagged.length, flagged.join(", "));
  const parsed = parseRequirements(ORDINARY.map((t, i) => `${i + 1}. ${t}`).join("\n"));
  check("and so do the requirements read from them", parsed.length === ORDINARY.length && parsed.every((r) => !r.judgment), parsed.filter((r) => r.judgment).map((r) => r.text).join(", "));
  const EXPECTED: Record<string, string> = { crm: "r1,r2", billing: "", data: "", erp: "", assistant: "r2,r5" };
  for (const t of TARGET_APPS) {
    const { requirements } = await planner.parseObjective({ objectiveText: t.objective, appName: t.name });
    const got = requirements.filter((r) => r.judgment).map((r) => r.id).join();
    check(`default objective of ${t.id}: ${EXPECTED[t.id] || "nothing"} flagged`, requirements.length === 5 && got === EXPECTED[t.id], got);
  }
}

// ─────────────── every reader of the flag ───────────────

const planner = new HeuristicPlanner();
/** One requirement per entry, as somebody writes it, and a routine one that takes the same way. */
const WORDED = ["The person who decides", "A decision-maker", "The go/no-go", "A buyer", "A stakeholder", "A champion", "A sponsor", "The budget line", "The funder", "The judge", "The assessor", "The evaluator", "The risk rating", "A reviewer", "An approver", "Authorised by the lead", "Appr. by the lead", "Permission from the lead", "Signed off by the lead", "The signature of the lead", "Visto bueno del jefe", "Endorsed by the lead", "Agreed by the lead", "Accepted by the lead", "Consent of the lead", "Recommended by the lead", "Confirmed by the lead", "Verified by the lead", "Validated by the lead", "Checked by the lead", "Certified by the lead", "Attested by the lead", "The accurate source", "The correct contact", "The appropriate contact"];
const ROUTINE = "The shift colleague";

async function readerCases() {
  check("each entry has a requirement here", WORDED.length === JUDGMENT_WORDS.length && WORDED.every((t, i) => whole([JUDGMENT_WORDS[i]]).test(plain(t))));
  const empty = await planner.parseObjective({ objectiveText: "Look after it", appName: "A" });
  check("fixture: the rules find no requirement in the prose", !empty.requirements.length);
  for (const text of [...WORDED, ROUTINE]) {
    const wanted = text !== ROUTINE;
    const not = wanted ? "" : " (a routine one: none of it)";
    const [r] = parseRequirements(`1. ${text}`);
    check(`${text}: flagged${not}`, r.judgment === wanted && asksForJudgment(people(text)) === wanted);

    // The plan: the mode of the step, what it enters there, and the trust decision.
    const p = await planned(`1. ${text}`, [people(text, { required: true }), NEXT]);
    const at = p.workflow.steps.find((s) => s.actions.some((a) => a.targetName === text));
    check(`${text}: the step that asks for it is a judgment step, and a guide${not}`, Boolean(at) && at!.judgment === wanted && (at!.mode === "guide") === wanted, JSON.stringify(p.workflow.steps.map((s) => [s.title, s.mode, s.judgment])));
    const trust = at && stepTrust(at, p.workflow, undefined, []);
    check(`${text}: trust leaves that step to the person${not}`, trust?.reasons.includes("This step needs human judgment.") === wanted, JSON.stringify(trust));

    // The value: a field whose name says nothing, so that only the flag can speak.
    const plain = f("Line 4", "textbox", { value: "" });
    const filled = resolveValueFrom(fill(plain, "{{req:r1}}"), [r], { line4: TOM }, plain);
    check(`${text}: no value of Synforma's is taken for it${not}`, wanted ? filled.value === "" && filled.source === "person" : filled.value !== "" && filled.source !== "person", JSON.stringify(filled));

    // The run: the guard on the live field, the question and the commit gate.
    const plan = flow(step("s1", [fill(plain, "{{req:r1}}"), commit], { requirementIds: ["r1"] }));
    const left = await run(savingApp([plain, CREATE]), plan, { requirements: [r], ask: nobody });
    check(`${text}: a run asks for that requirement, enters nothing and does not submit${not}`, wanted ? left.questions.length === 1 && left.questions[0].fields[0].name === "Line 4" && left.questions[0].fields[0].requirements.some((x) => x.id === "r1") && !left.questions[0].fields[0].plain && left.value("Line 4") === "" && !left.app.saved.length && !left.approvals.length : !left.questions.length && left.app.saved.length === 1, left.shown);
    if (wanted) {
      const given = await run(savingApp([plain, CREATE]), plan, { requirements: [r], ask: answers({ "Line 4": TOM }) });
      check(`${text}: with the person's answer it submits that answer`, given.outcome === "completed" && given.app.saved[0]?.["Line 4"] === TOM && given.approvals[0]?.fields?.[0].source === "person", given.shown);
    }

    // The readings of a model: one that does not flag the requirement takes nothing away, by its text or by its field hint.
    const reading = (r0: Partial<Requirement>): ParsedObjective => ({ ...empty, requirements: [{ id: "r1", text: "Named in full", kind: "field", keywords: [], judgment: false, ...r0 }] });
    const ways = { text: reading({ text, expectation: { fieldHint: "Line 4" } }), "field hint": reading({ expectation: { fieldHint: text } }) };
    for (const [way, parsed] of Object.entries(ways)) {
      const merged = mergeParsed(empty, parsed).requirements[0];
      const united = readObjective(empty, [{ member: "a", parsed }], "Look after it").parsed.requirements[0];
      check(`${text}: a requirement only a model found is one by its ${way}, for the planner merge and the ensemble${not}`, merged.judgment === wanted && united.judgment === wanted && wordedAsJudgment(parsed.requirements[0]) === wanted);
    }
    const unmoved = mergeParsed({ ...empty, requirements: [r] }, { ...empty, requirements: [{ ...r, judgment: false }] }).requirements[0];
    check(`${text}: a model that does not flag it takes no flag away${not}`, unmoved.judgment === wanted);
    check(`${text}: the ensemble takes a field of that name for a person's${not}`, asksAPerson(f(text, "textbox")) === wanted);

    // A recording, and what other programs are told.
    const typed: TraceEvent = { t: 1, kind: "change", key: p.workflow.steps.at(-1)!.actions[0].target, name: text, role: "combobox", route: FORM.url, url: FORM.url, stateLabel: "New", fingerprint: "f", heading: "New" };
    const shown = reconstructWorkflow([typed], { objective: { ...empty, requirements: [r] }, startUrl: FORM.url, planner: "heuristic" }).workflow.steps.find((s) => s.actions.some((a) => a.targetName === text));
    check(`${text}: a recorded step that fills it is a judgment step${not}`, shown?.judgment === wanted && shown.actions.some((a) => a.value === "{{req:r1}}"), JSON.stringify(shown));
    const told = await structureObjective({ objective: `1. ${text}` });
    check(`${text}: the agent tools report it${not}`, told.objective.requirements[0].judgment === wanted && !told.notes.some((n) => /somebody has to agree/.test(n)), JSON.stringify(told.notes));
  }
}

(async () => {
  tableCases();
  endingCases();
  await ordinaryCases();
  await readerCases();
  console.log(failed ? `\n${failed} check(s) failed` : "\nALL PASS");
  process.exit(failed ? 1 : 0);
})();
