import type { ParsedObjective, Requirement } from "../types";
import type { SortedRulings } from "./decide";
import type { HeardModel } from "./replies";
import type { ModelMember, Roll, Usage } from "./budget";
import { flag, judgmentItem } from "./objective";
import type { Dispute, EnsembleBudget, EnsembleItem, EnsembleJob, EnsembleReport, MemberReport } from "./types";

/** From what the jobs left behind to the report. Pure. */

export type JobEntry = NonNullable<MemberReport["jobs"][EnsembleJob]>;

/** What a finished job leaves for the report. */
export interface JobResult {
  /** member id → how the job went for it. */
  members: Map<string, JobEntry>;
  items: EnsembleItem[];
  disputes: Dispute[];
  rulings: SortedRulings;
  /** Ids of the requirements that are judgment requirements after the job. */
  judgment: string[];
  /** Those of them that the commit step fills, which has no flag to carry. */
  onCommit: string[];
}

const ON_COMMIT = "the commit step fills it, the flag is in the report";

/** Says of a judgment requirement's item that the plan itself does not show the flag. */
function withCommitNote(item: EnsembleItem, onCommit: string[]): EnsembleItem {
  if ((item.kind !== "judgment" && item.kind !== "mapping") || !onCommit.includes(item.subject)) return item;
  return { ...item, note: item.note ? `${item.note}; ${ON_COMMIT}` : ON_COMMIT };
}

/** How a job went for each model. */
export function modelEntries(roll: Roll, answers: HeardModel<unknown>[]): Map<string, JobEntry> {
  const entries = new Map<string, JobEntry>(roll.refused.map(({ member, status, reason }) => [member.id, { status, reason }]));
  for (const { member, reason, latencyMs, tokens } of answers) entries.set(member.id, { status: reason ? "failed" : "answered", ...(reason && { reason }), latencyMs, tokens });
  return entries;
}

/** How many requirements two parses share, by id and text. */
const shared = (a: ParsedObjective, b: ParsedObjective): number => {
  const mine = new Map(a.requirements.map((r) => [r.id, r.text]));
  return b.requirements.filter((r) => mine.get(r.id) === r.text).length;
};
const sameList = (a: ParsedObjective, b: ParsedObjective) => shared(a, b) === a.requirements.length && a.requirements.length === b.requirements.length;

/**
 * Of the parses this planner handed out, the one that `parsed` was made from by changing it: the newest with the same
 * requirements, else the one that shares most of them. None when it shares none.
 */
export function originOf<T extends { parsed: ParsedObjective }>(handedOut: T[], parsed: ParsedObjective): T | undefined {
  const newestFirst = [...handedOut].reverse();
  const best = (a: T | undefined, b: T) => (shared(b.parsed, parsed) > (a ? shared(a.parsed, parsed) : 0) ? b : a);
  return newestFirst.find((x) => sameList(x.parsed, parsed)) ?? newestFirst.reduce<T | undefined>(best, undefined);
}

/**
 * The items of the objective job that are still true of a parse its caller changed since: not those of a requirement that
 * is gone or reworded, nor a judgment item when the flag is another now.
 */
export function itemsStillTrue(items: EnsembleItem[], was: ParsedObjective, is: ParsedObjective): EnsembleItem[] {
  const [before, now] = [was, is].map((p) => new Map(p.requirements.map((r) => [r.id, r])));
  return items.filter((x) => {
    const r = now.get(x.subject);
    if ((x.kind !== "judgment" && x.kind !== "requirement") || !before.has(x.subject)) return true;
    return r?.text === before.get(x.subject)!.text && (x.kind !== "judgment" || r.judgment === (x.applied !== undefined));
  });
}

const HANDED_IN = "flagged in the objective as it was handed in";

/**
 * The judgment flags that the objective job does not explain, as items of the mapping job: those of the decision model,
 * and those that came in with the parse but are not the rules': a model or a person set them before this planner saw it.
 * `byRules` are the requirements the rules flag, `explained` those whose flag has an answer in the objective job's item.
 */
export function flagItems(flags: Map<string, number>, requirements: Requirement[], byRules: Set<string>, explained: Set<string>): EnsembleItem[] {
  return requirements.flatMap((r) => {
    const handedIn = r.judgment && !explained.has(r.id) && !byRules.has(r.id);
    if (!flags.has(r.id) && !handedIn) return [];
    const answers = [...(byRules.has(r.id) ? [flag("rules")] : []), ...(flags.has(r.id) ? [flag("decision", flags.get(r.id))] : [])];
    return [{ ...judgmentItem(r.id, "mapFields", answers), applied: "judgment", ...(handedIn && { note: HANDED_IN }) }];
  });
}

/** Items of both jobs. A flag from the mapping job joins the item the objective job made for the same requirement. */
function joinItems(objective: EnsembleItem[], mapping: EnsembleItem[]): EnsembleItem[] {
  const isFlag = (x: EnsembleItem) => x.kind === "judgment";
  const known = new Set(objective.filter(isFlag).map((x) => x.id));
  const joined = objective.map((x) => {
    const more = isFlag(x) ? mapping.find((y) => y.id === x.id) : undefined;
    return more ? judgmentItem(x.subject, x.job, [...x.answers, ...more.answers.filter((a) => a.member === "decision")]) : x;
  });
  const added = mapping.filter((x) => isFlag(x) && !known.has(x.id));
  return [...joined, ...added, ...mapping.filter((x) => !isFlag(x))];
}

export function composeReport(models: ModelMember[], hasDecider: boolean, jobs: Partial<Record<EnsembleJob, JobResult>>, limit: EnsembleBudget, used: Usage): EnsembleReport {
  const roster: Omit<MemberReport, "jobs">[] = [
    ...["rules", "rules:names", "rules:options"].map((id) => ({ id, kind: "rules" as const })),
    ...models.map((m) => ({ ...m, kind: "model" as const })),
    ...(hasDecider ? [{ id: "decision", kind: "decision" as const }] : []),
  ];
  const members = roster.map((m): MemberReport => {
    const entries = (["parseObjective", "mapFields"] as const).flatMap((job) => {
      const entry = jobs[job]?.members.get(m.id);
      return entry ? [[job, entry] as const] : [];
    });
    return { ...m, jobs: Object.fromEntries(entries) };
  });
  const mapping = jobs.mapFields;
  // A copy: the caller may change what it gets.
  return structuredClone({
    members,
    items: joinItems(jobs.parseObjective?.items ?? [], mapping?.items ?? []).map((x) => withCommitNote(x, mapping?.onCommit ?? [])),
    disputes: mapping?.disputes ?? [],
    rulingsApplied: mapping?.rulings.applied ?? [],
    rulingsIgnored: mapping?.rulings.ignored ?? [],
    rulingsUnmet: mapping?.rulings.unmet ?? [],
    judgment: (mapping ?? jobs.parseObjective)?.judgment ?? [],
    budget: { limit, calls: used.calls, tokens: used.tokens, waitedMs: used.waitedMs },
  });
}
