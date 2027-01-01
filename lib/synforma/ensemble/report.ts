import type { ParsedObjective } from "../types";
import type { SortedRulings } from "./decide";
import type { HeardModel } from "./replies";
import type { ModelMember, Roll, Usage } from "./budget";
import { flag, judgmentItem, rulesFlag } from "./objective";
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

/** The judgment flags of the decision model as items of the mapping job, for the requirements that the objective job has no item for. */
export function flagItems(flags: Map<string, number>, parsed: ParsedObjective): EnsembleItem[] {
  return parsed.requirements.flatMap((r) => (flags.has(r.id) ? [judgmentItem(r.id, "mapFields", [...(rulesFlag({ ...r, judgment: false }) ? [flag("rules")] : []), flag("decision", flags.get(r.id))])] : []));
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
