import { destinationWords, disputesOf, readerName, storedReport, writtenBy, type Barred, type DisputeView, type StoredReport } from "@/lib/synforma/engine/disputes";
import type { DiscoveredState } from "@/lib/synforma/engine/explorer";
import { readerCounts } from "@/lib/synforma/engine/model-activity";
import type { EnsembleItem, EnsembleJob, ItemOutcome, MemberReport } from "@/lib/synforma/ensemble";
import { Positions } from "@/lib/synforma/planner/positions";
import type { ExecutionMode, Program, Requirement } from "@/lib/synforma/types";
import { MODE_LABEL } from "../types";

/** The words for what several readers said about a plan. Pure: a stored program in, text out. Every number is a count from its report. */

export const some = (n: number, one: string, more = `${one}s`): string => `${n} ${n === 1 ? one : more}`;
export const capital = (text: string): string => text.charAt(0).toUpperCase() + text.slice(1);
/** A reader's name at the start of a cell. A model's name stays as it is written. */
export const heading = (name: string): string => (name.startsWith("the ") ? capital(name) : name);
const number = new Intl.NumberFormat("en-US");

// ─────────────── one line ───────────────

/** A question that a person settles by choosing one of its options. */
export const needsRuling = (d: DisputeView): boolean => (d.status === "open" || d.status === "unmet") && !d.earlier;

/** What is open about a plan, each kind in its own words, because each is settled in another way. */
export function openWords(open: readonly DisputeView[]): string[] {
  const of = (status: DisputeView["status"]) => open.filter((d) => d.status === status).length;
  const rule = open.filter(needsRuling).length;
  const [unfollowed, imported, unfounded] = [of("unfollowed"), of("imported"), of("unfounded")];
  const unreadable = open.filter((d) => d.status === "unreadable" && d.key !== "report").length;
  return [
    ...(rule ? [`${some(rule, "disagreement needs", "disagreements need")} your ruling`] : []),
    ...(unfollowed ? [`${some(unfollowed, "ruling is", "rulings are")} not followed by this plan`] : []),
    ...(imported ? [`${some(imported, "ruling", "rulings")} from an imported file ${imported === 1 ? "waits" : "wait"} for you`] : []),
    ...(open.some((d) => d.key === "report") ? ["what the readers of this plan said cannot be read"] : []),
    ...(unreadable ? [`${some(unreadable, "question or ruling", "questions or rulings")} cannot be read`] : []),
    ...(unfounded ? [`${some(unfounded, "question has", "questions have")} to be planned again`] : []),
    ...(of("replaced") ? ["the plan was replaced since its readers reported"] : []),
  ];
}

/** What a reader did for the plan: it placed something, set how much of a step is done, or flagged a requirement. One that the budget kept out of a job did not plan. */
export function plannedBy(report: StoredReport): MemberReport[] {
  const spoke = new Set(report.items.filter((x) => x.job === "mapFields" || x.kind === "judgment").flatMap((x) => x.answers.filter((a) => x.job === "mapFields" || a.member === "decision").map((a) => a.member)));
  return report.members.filter((m) => m.jobs.mapFields?.status === "answered" && spoke.has(m.id) && !Object.values(m.jobs).some((j) => j.status === "dropped"));
}

type Share = "same" | "one" | "several" | "differed" | "stated" | "unused" | "unanswered" | "unflagged" | "kept" | "ruled" | "unfounded";
const SHARES: Record<Share, string> = {
  same: "the readers said the same on",
  one: "one reader's answer was used on",
  several: "the answer of several readers was used on",
  differed: "they differed and the rules' plan stands on",
  stated: "only what the objective says was used on",
  unused: "an answer was given and not used on",
  unanswered: "nobody had an answer on",
  unflagged: "nobody called a requirement a judgment on",
  kept: "a flag for a person's judgment holds that no reader of this plan set on",
  ruled: "a person ruled on",
  unfounded: "a ruling stands that is not on record as yours on",
};

/** What became of an item, by what was said and what is in force; null for a question that is open. `ruled` are the items that a person's ruling on record is followed on. */
function shareOf(x: EnsembleItem, ruled: ReadonlySet<string>): Share | null {
  if (x.outcome === "ruled") return ruled.has(x.id) ? "ruled" : "unfounded";
  if (x.outcome === "disputed") return null;
  if (!x.answers.length) return x.kind !== "judgment" ? "unanswered" : x.applied === undefined ? "unflagged" : "kept";
  const said = new Set(x.answers.map((a) => a.answer));
  const byRules = x.answers.find((a) => a.member === "rules")?.answer;
  const behind = x.answers.filter((a) => a.answer === x.applied).length;
  if (said.size > 1 && (x.applied === undefined || x.applied === byRules)) return "differed";
  if (x.applied === undefined) return "unused";
  if (!behind) return "stated";
  return behind === 1 ? "one" : said.size > 1 ? "several" : "same";
}

/** Every reader that answered an item said the same there, that is what the plan has, and no reader other than the rules stood alone with it. */
const isAgreed = (x: EnsembleItem, share: Share | null): boolean => share === "unflagged" || (!isWritten(x) && (share === "same" || (share === "one" && x.answers.length === 1 && x.answers[0].member === "rules")));
/** A requirement, a constraint or a text in force that the rules did not say: the other readers changed the plan, however many of them agree. */
const isWritten = (x: EnsembleItem): boolean => (x.kind === "requirement" || x.kind === "constraint" || x.kind === "wording") && x.applied !== undefined && !x.answers.some((a) => a.member === "rules" && a.answer === x.applied);

export interface Reading {
  /** What is open about the plan. */
  open: number;
  /** What a person has to do, or what there is to say. */
  text: string;
  /** Next to something that is open: who planned, and what became of the items. */
  counts?: string;
}

/** One line about the readers of a plan; null when one planner made it and nothing is open. Every number counts entries of the stored report. */
export function readingLine(program: Program): Reading | null {
  const questions = disputesOf(program);
  const open = questions.filter((d) => d.status !== "ruled");
  const report = program.workflow && storedReport(program);
  const isOfThisPlan = report && !open.some((d) => d.status === "replaced");
  const counts = isOfThisPlan ? countsOf(report, questions) : undefined;
  if (open.length) return { open: open.length, text: capital(openWords(open).join("; ")), ...(counts && { counts }) };
  return counts ? { open: 0, text: counts } : null;
}

function countsOf(report: StoredReport, questions: readonly DisputeView[]): string {
  const planned = plannedBy(report);
  const failed = readerCounts(report).failed;
  const silent = report.members.filter((m) => m.kind !== "rules" && !planned.includes(m) && !Object.values(m.jobs).some((j) => j.status === "failed") && Object.values(m.jobs).some((j) => j.status === "answered" || j.status === "dropped"));
  // Its words, its list or its flag can be in force all the same.
  const used = new Set(report.items.filter((x) => x.kind === "judgment" || isWritten(x)).flatMap((x) => x.answers.filter((a) => x.kind !== "wording" || a.answer === x.applied).map((a) => a.member)));
  const [wrote, quiet] = [silent.filter((m) => used.has(m.id)).length, silent.filter((m) => !used.has(m.id)).length];
  const ruled = new Set(questions.filter((d) => d.status === "ruled").map((d) => d.itemId));
  const shares = report.items.map((x) => shareOf(x, ruled));
  const each = (Object.keys(SHARES) as Share[]).flatMap((share) => {
    const n = shares.filter((s) => s === share).length;
    return n ? [`${SHARES[share]} ${n}`] : [];
  });
  const who = `${some(planned.length, "reader")} planned this`;
  const isAgreement = planned.length > 1 && report.items.every((x, i) => isAgreed(x, shares[i]));
  const open = report.items.filter((x) => x.outcome === "disputed").length;
  const rest = isAgreement ? `${who} and agree` : `${who}. Of ${some(report.items.length, "item")}${each.length ? `: ${each.join(", ")}` : ""}`;
  // Of the program as it is stored, and not of the report alone: a ruling or a question that is open can stand beside it.
  const ending = open ? [`${some(open, "needs", "need")} a ruling`] : isAgreement || questions.some((d) => d.status !== "ruled") ? [] : ["Nothing needs your ruling"];
  return [rest, ...ending, ...(failed ? [`${some(failed, "reader")} gave no usable answer in at least one job`] : []), ...(wrote ? [`${some(wrote, "reader")} placed nothing, and the plan uses what ${wrote === 1 ? "it" : "they"} wrote or flagged`] : []), ...(quiet ? [`${some(quiet, "reader")} had no part in placing anything`] : [])].join(". ");
}

// ─────────────── the readers ───────────────

const REASONS: Record<string, string> = {
  "budget: members": "more models than a plan asks",
  "budget: calls": "the calls of this plan were used up",
  "budget: tokens": "it had used up its share of this plan's tokens",
  "budget: time": "the waiting time of this plan was used up",
};
const STATUS = { answered: "Answered", failed: "Failed", dropped: "Not asked", not_asked: "Not asked" } as const;

export interface JobWords {
  text: string;
  /** Time and tokens, for a reader that was waited for. */
  cost?: string;
}

/** What a reader did in one of the two jobs. */
export function jobWords(member: MemberReport, job: EnsembleJob): JobWords {
  const entry = member.jobs[job];
  if (!entry) return { text: "Not its job" };
  const cost = [entry.latencyMs !== undefined && `${number.format(Math.round(entry.latencyMs))} ms`, entry.tokens !== undefined && `${number.format(entry.tokens)} ${entry.tokens === 1 ? "token" : "tokens"}`].filter(Boolean).join(" · ");
  return { text: entry.reason ? `${STATUS[entry.status]}: ${REASONS[entry.reason] ?? entry.reason}` : STATUS[entry.status], ...(cost && { cost }) };
}

const OUTCOMES: Record<ItemOutcome, string> = {
  agreed: "Agreed",
  single: "One answer counted",
  disputed: "Disputed",
  ruled: "Ruled by a person",
  silent: "No answer counted",
  rejected: "Not used",
  cautious: "The most careful one",
  first: "The first one given",
};

export function countsLine(report: StoredReport): string {
  const { answered, items, outcomes } = readerCounts(report);
  const each = (Object.keys(OUTCOMES) as ItemOutcome[]).flatMap((o) => (outcomes[o] ? [`${OUTCOMES[o].toLowerCase()} ${outcomes[o]}`] : []));
  return `${some(answered, "reader")} answered · ${some(items, "item")}${each.length ? `: ${each.join(", ")}` : ""}`;
}

export function budgetLine(report: StoredReport): string | null {
  if (!report.budget) return null;
  const { limit, calls, tokens, waitedMs } = report.budget;
  const s = (ms: number) => number.format(Math.round(ms / 100) / 10);
  const asked = report.members.some((m) => m.kind === "decision" && Object.values(m.jobs).some((j) => j.status === "answered" || j.status === "failed"));
  return `Used for this plan: ${calls} of ${limit.maxCalls} calls to planning models · ${number.format(tokens)} of ${number.format(limit.maxTokens)} tokens · ${s(waitedMs)} of ${s(limit.maxWallClockMs)} s of waiting${asked ? ". The decision model was asked as well; its calls and tokens are not counted here" : ""}`;
}

// ─────────────── the items ───────────────

export interface ItemRow {
  id: string;
  about: string;
  /** `aside`: why an answer is not what is in force, where the row does not show it. */
  answers: { reader: string; text: string; counted: boolean; aside?: string }[];
  outcome: string;
  inForce: string;
  note?: string;
}
export interface ItemGroup {
  kind: EnsembleItem["kind"];
  title: string;
  rows: ItemRow[];
}

const TITLES: Record<EnsembleItem["kind"], string> = {
  destination: "Which form the objective is about",
  mapping: "Where each requirement goes",
  judgment: "What needs a person's judgment",
  mode: "How much of a step Synforma does",
  requirement: "Requirements the rules did not list",
  constraint: "Policy constraints",
  wording: "Words only a person reads",
  reading: "Readings of a model that are not used by themselves",
};
const SUBJECTS: Record<string, string> = {
  title: "Title",
  population: "Population",
  successDefinition: "Success",
  targetBehavior: "Target behavior",
  objectHints: "Objects",
  entryHints: "Where it starts",
};
const AS_PLANNED = "As the rules plan it";

/** The ensemble's notes name a model by its id. */
const withNames = (note: string, report: StoredReport): string => report.members.filter((m) => m.kind === "model").reduce((text, m) => text.replaceAll(m.id, readerName(m.id, report.members)), note);

/** What was left out of a list that models wrote, in a sentence; null when nothing was. */
export function leftOut(report: StoredReport): string | null {
  const x = report.items.find((i) => i.id === "requirement:unlisted" && i.note?.startsWith("left out: "));
  return x ? `The list is incomplete, because a plan takes only so many lines: ${x.answers.map((a) => `${a.answer} from ${readerName(a.member, report.members)}`).join("; ")} ${x.answers.length === 1 ? "was" : "were"} left out.` : null;
}

/** Where the rules found no list: the readers that wrote the one that all readers then matched to fields. Empty otherwise. */
export const listWrittenBy = (report: StoredReport): string[] => [...new Set(report.items.filter((x) => x.kind === "requirement" && x.applied !== undefined && !x.id.endsWith(":expectation")).flatMap((x) => x.answers.map((a) => readerName(a.member, report.members))))];

/** Every item of the report, by kind, in words. `states` are the program's discovered screens: they name the fields. */
export function itemGroups(program: Program, report: StoredReport, states: DiscoveredState[]): ItemGroup[] {
  const positions = new Positions(states);
  const requirement = (id: string) => {
    const r = program.parsed?.requirements.find((x) => x.id === id);
    return r ? `Requirement ${id.replace("r", "")}: ${r.text}` : id;
  };
  const about = (x: EnsembleItem): string => {
    if (x.kind === "destination") return "The objective";
    if (x.kind === "mode") {
      const step = program.workflow?.steps.find((s) => s.id === x.subject);
      return step ? `Step ${step.index + 1}: ${step.title}` : x.subject;
    }
    if (x.kind === "requirement") return x.subject === "unlisted" ? "Lines that are not in the list" : `${requirement(x.subject)}${x.id.endsWith(":expectation") ? " (what counts as done)" : ""}`;
    return x.kind === "mapping" || x.kind === "judgment" ? requirement(x.subject) : (SUBJECTS[x.subject] ?? x.subject);
  };
  const said = (x: EnsembleItem, answer: string): string => {
    const option = report.disputes.find((d) => d.itemId === x.id)?.options.find((o) => o.answer === answer);
    if (option) return option.label;
    if (x.kind === "mapping") return positions.label(answer);
    if (x.kind === "destination") return destinationWords(answer, states);
    if (x.kind === "mode") return MODE_LABEL[answer as ExecutionMode] ?? answer;
    if (x.kind === "judgment") return "Needs a person's judgment";
    return answer || "Nothing";
  };
  /** Where the workflow has a requirement, in words; undefined when nowhere. */
  const placed = (id: string): string | undefined => {
    const steps = (program.workflow?.steps ?? []).flatMap((s) => s.actions.filter((a) => a.value === `{{req:${id}}}`).map((a) => ({ s, a })));
    const hit = steps.find(({ s }) => s.requirementIds.includes(id)) ?? steps[0];
    return hit && (positions.at(hit.s.route, hit.a.target) ? positions.labelAt(hit.s.route, hit.a.target, hit.s.screenId) : hit.a.targetName);
  };
  const inForce = (x: EnsembleItem): string => {
    if (x.applied !== undefined) return said(x, x.applied);
    const planned = report.disputes.find((d) => d.itemId === x.id)?.inForce;
    if (planned !== undefined) return `${said(x, planned)}, as the rules plan it`;
    if (x.outcome === "ruled") return "Left to a person";
    if (x.kind === "judgment") return "No flag";
    if (x.kind === "mapping") {
      const where = placed(x.subject);
      return where ? `${where}, as the rules plan it` : "No field";
    }
    return x.kind === "destination" || x.kind === "reading" ? AS_PLANNED : "Nothing";
  };
  return (Object.keys(TITLES) as EnsembleItem["kind"][]).flatMap((kind) => {
    const rows = report.items
      .filter((x) => x.kind === kind)
      .map((x): ItemRow => ({ id: x.id, about: about(x), answers: x.answers.map((a) => ({ reader: heading(readerName(a.member, report.members)), text: said(x, a.answer), counted: a.counted, ...(!a.counted ? { aside: "did not count" } : x.kind === "wording" && a.answer !== x.applied ? { aside: "not used" } : {}) })), outcome: x.kind === "requirement" && x.outcome === "cautious" ? "Only what the objective says" : OUTCOMES[x.outcome], inForce: inForce(x), ...(x.note && { note: withNames(x.note, report) }) }));
    return rows.length ? [{ kind, title: TITLES[kind], rows }] : [];
  });
}

// ─────────────── the ruling block ───────────────

const PERSON = "needs a person: ";
const FINAL_STEP = { onto: "This would put the requirement into the final step, where the plan does not have it.", off: "This would take the requirement out of the final step.", within: "This would move the requirement from one field of the final step to another." };
/** Why an answer waits for a person, where that is the whole reason for the question: the three things a reader may not do alone, and what would have happened. */
export function whyAPerson({ note, commitStep }: Pick<DisputeView, "note" | "commitStep">): string | null {
  if (!note?.startsWith(PERSON)) return null;
  if (note.startsWith(`${PERSON}it would change what the commit step fills`)) return `${commitStep ? FINAL_STEP[commitStep] : "This would change what the final step fills."} Synforma does not change that step by itself.`;
  if (note.startsWith(`${PERSON}it would be filled with less care`)) return "This would put the requirement on a step where Synforma would do more by itself. Synforma does not decide that alone.";
  if (note.startsWith(`${PERSON}the field asks for a judgment`)) return "This would put the requirement in a field that asks for a person's judgment. Synforma does not put one there by itself.";
  return capital(note.slice(PERSON.length));
}

/** Why an option has no button. */
export const BARRED: Record<Barred, string> = {
  elsewhere: "On another form: this plan cannot fill it",
  destructive: "Its last button deletes, closes, sends or pays. No plan ends there because a reader says so",
  unmet: "The plan could not follow a ruling for it",
};

/** Why the plan does not follow a ruling on record. `others` are the other questions of the program. */
export function whyUnfollowed(program: Program, d: DisputeView, others: readonly DisputeView[]): string {
  if (!d.ruling) return "";
  if (d.ruling.itemId === "destination") return d.ruling.about !== program.objectiveText ? "The objective has other words now" : program.ensemble ? "The readers of this plan do not offer that form in this way" : "One planner made this plan, and it ends elsewhere";
  const { requirements = [] } = program.parsed ?? {};
  if (!d.requirement && requirements.some((r) => r.text === d.ruling!.about)) return "Several requirements of the plan have these words now, and nobody can say which one you meant";
  if (!d.requirement && writtenBy(program).size) return "No requirement of the plan has these words now. The rules find no list in the objective, and a model words one anew at every plan; written into the objective as a list, the requirements keep their words";
  if (!d.requirement) return "No requirement of the plan has these words now";
  if (!program.ensemble) return "One planner made this plan, and it does not have the requirement there";
  return others.some((o) => o.itemId === d.itemId && needsRuling(o)) ? "The readers name other fields than when it was given" : "The readers of this plan do not ask this question, and the plan does not have the requirement there";
}

/** Why the plan could not follow a ruling, without the words that say so. */
export const whyUnmet = (note: string | undefined): string => (note ?? "the plan could not follow it").replace(/^ruled, but /, "");

/** What else a ruling changed in the plan, as the ensemble noted it. */
export function consequences(note: string | undefined): string | null {
  const own = (note ?? "").split("; ").filter((part) => part && part !== "left to the person" && !part.startsWith("ruled by ") && !part.startsWith("the commit step fills it"));
  return own.length ? own.join("; ") : null;
}

/** Why a requirement is a judgment that no reader of this plan called one. */
export const flaggedBefore = ({ by, for: lines }: NonNullable<Requirement["flaggedBefore"]>): string =>
  `called a judgment by ${by.join(", ") || "a reader"} in an earlier plan of this objective${lines ? `, in the line ${lines.map((t) => `“${t}”`).join(" or ")}, which this plan does not have: it may be this one` : ""}`;

export const when = (at: number): string => new Date(at).toLocaleString([], { dateStyle: "medium", timeStyle: "short" });
export const who = (by: string): string => (by === "you" ? "You" : by);
