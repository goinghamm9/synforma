import { disputesOf, readerName, storedReport, type DisputeView, type StoredReport } from "@/lib/synforma/engine/disputes";
import type { DiscoveredState } from "@/lib/synforma/engine/explorer";
import { readerCounts } from "@/lib/synforma/engine/model-activity";
import type { EnsembleItem, EnsembleJob, ItemOutcome, MemberReport } from "@/lib/synforma/ensemble";
import { Positions } from "@/lib/synforma/planner/positions";
import type { ExecutionMode, Program } from "@/lib/synforma/types";
import { MODE_LABEL } from "../types";

/** The words for what several readers said about a plan. Pure: a stored program in, text out. Every number is a count from its report. */

export const some = (n: number, one: string, more = `${one}s`): string => `${n} ${n === 1 ? one : more}`;
export const capital = (text: string): string => text.charAt(0).toUpperCase() + text.slice(1);
/** A reader's name at the start of a cell. A model's name stays as it is written. */
export const heading = (name: string): string => (name.startsWith("the ") ? capital(name) : name);
const number = new Intl.NumberFormat("en-US");

// ─────────────── one line ───────────────

/** The questions a person still has to rule on. */
export const openQuestions = (program: Program): DisputeView[] => disputesOf(program).filter((d) => d.status !== "ruled");

/** Whether anything in the table is another view than the one in force, also where it needs nobody's ruling. */
function differs(report: StoredReport): boolean {
  return report.items.some((x) => {
    const counted = new Set(x.answers.filter((a) => a.counted).map((a) => a.answer));
    const unused = (x.kind === "mapping" || x.kind === "destination") && counted.size > 0 && x.applied === undefined && x.outcome !== "ruled";
    return counted.size > 1 || unused || ["disputed", "rejected", "cautious", "first"].includes(x.outcome);
  });
}

export interface Reading {
  /** Questions that are open. */
  open: number;
  text: string;
}

/** One line about the readers of a plan; null when one planner made it. */
export function readingLine(program: Program): Reading | null {
  const report = program.workflow && storedReport(program);
  if (!report) return null;
  const open = openQuestions(program).length;
  if (open) return { open, text: `${some(open, "disagreement needs", "disagreements need")} your ruling` };
  const { answered, failed, ruled } = readerCounts(report);
  const planned = `${some(answered, "reader")} planned this`;
  const rest = ruled ? `; ${some(ruled, "disagreement")} settled by a ruling` : differs(report) ? "; nothing needs your ruling" : answered > 1 ? " and agree" : "";
  return { open, text: `${planned}${rest}${failed ? `. ${some(failed, "reader")} gave no usable answer in at least one job` : ""}` };
}

// ─────────────── the readers ───────────────

const REASONS: Record<string, string> = {
  "budget: members": "more models than a plan asks",
  "budget: calls": "the calls of this plan were used up",
  "budget: tokens": "the tokens of this plan were used up",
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
  single: "One reader",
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
  return `Used for this plan: ${calls} of ${limit.maxCalls} model calls · ${number.format(tokens)} of ${number.format(limit.maxTokens)} tokens · ${s(waitedMs)} of ${s(limit.maxWallClockMs)} s of waiting`;
}

// ─────────────── the items ───────────────

export interface ItemRow {
  id: string;
  about: string;
  answers: { reader: string; text: string; counted: boolean }[];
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

/** Words for where a plan ends, for an answer that is in no dispute any more: "Save on Leads". */
function destinationWords(answer: string, states: DiscoveredState[]): string {
  if (!answer) return "No plan";
  const at = answer.indexOf("::");
  const [route, key] = at < 0 ? [answer, ""] : [answer.slice(0, at), answer.slice(at + 2)];
  const on = states.filter((s) => s.route === route);
  if (!key) return `${on.at(-1)?.label ?? route}, nothing is submitted`;
  const state = on.findLast((s) => s.page.actions.some((a) => a.key === key));
  return state ? `${state.page.actions.find((a) => a.key === key)!.name} on ${state.label}` : answer;
}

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
  const inForce = (x: EnsembleItem): string => {
    if (x.applied !== undefined) return said(x, x.applied);
    const planned = report.disputes.find((d) => d.itemId === x.id)?.inForce;
    if (planned !== undefined) return `${said(x, planned)}, as the rules plan it`;
    if (x.outcome === "ruled") return "Left to a person";
    if (x.kind === "judgment") return "No flag";
    return x.kind === "mapping" || x.kind === "destination" || x.kind === "reading" ? AS_PLANNED : "Nothing";
  };
  return (Object.keys(TITLES) as EnsembleItem["kind"][]).flatMap((kind) => {
    const rows = report.items
      .filter((x) => x.kind === kind)
      .map((x): ItemRow => ({ id: x.id, about: about(x), answers: x.answers.map((a) => ({ reader: heading(readerName(a.member, report.members)), text: said(x, a.answer), counted: a.counted })), outcome: OUTCOMES[x.outcome], inForce: inForce(x), ...(x.note && { note: x.note }) }));
    return rows.length ? [{ kind, title: TITLES[kind], rows }] : [];
  });
}

// ─────────────── the ruling block ───────────────

const PERSON = "needs a person: ";
/** Why a reader's answer waits for a person, where that is the whole reason for the question: the three things a reader may not do alone. */
export function whyAPerson(note: string | undefined): string | null {
  if (!note?.startsWith(PERSON)) return null;
  if (note.startsWith(`${PERSON}it would change what the commit step fills`)) return "Readers place this in a field the final step fills. Synforma does not change that step by itself.";
  if (note.startsWith(`${PERSON}it would be filled with less care`)) return "Readers place this on a step where Synforma would do more by itself. Synforma does not decide that alone.";
  if (note.startsWith(`${PERSON}the field asks for a judgment`)) return "Readers place this in a field that asks for a person's judgment. Synforma does not put a requirement there by itself.";
  return capital(note.slice(PERSON.length));
}

/** Why the plan could not follow a ruling, without the words that say so. */
export const whyUnmet = (note: string | undefined): string => (note ?? "the plan could not follow it").replace(/^ruled, but /, "");

/** What else a ruling changed in the plan, as the ensemble noted it. */
export function consequences(note: string | undefined): string | null {
  const own = (note ?? "").split("; ").filter((part) => part && part !== "left to the person" && !part.startsWith("ruled by ") && !part.startsWith("the commit step fills it"));
  return own.length ? own.join("; ") : null;
}

export const when = (at: number): string => new Date(at).toLocaleString([], { dateStyle: "medium", timeStyle: "short" });
export const who = (by: string): string => (by === "you" ? "You" : by);
