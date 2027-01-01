import type { ParsedObjective, Requirement } from "../types";
import type { SortedRulings } from "./decide";
import type { HeardModel } from "./replies";
import type { ModelMember, Roll, Usage } from "./budget";
import { expectationId, flag, judgmentItem, NOT_USED, shown, type Lead, type ProposedList } from "./objective";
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
  /** Of the objective job. */
  objective?: { readBy: string[]; leads: Lead[]; proposals: ProposedList[] };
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

/** Of the parses this planner handed out, the one `parsed` was made from by changing it: the newest that shares most requirements with it. None when none shares any. */
export function originOf<T extends { parsed: ParsedObjective }>(handedOut: T[], parsed: ParsedObjective): T | undefined {
  const best = handedOut.reduceRight<{ from?: T; n: number }>((a, from) => {
    const n = shared(from.parsed, parsed);
    return n > a.n ? { from, n } : a;
  }, { n: 0 });
  return best.from;
}

/** JSON with sorted keys: two parses with the same values have the same text, also after one was stored and read again. */
export const valuesOf = (value: unknown): string =>
  JSON.stringify(value, (_key, v: unknown) => (v && typeof v === "object" && !Array.isArray(v) ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => (a < b ? -1 : 1))) : v));
const sameValue = (a: unknown, b: unknown): boolean => valuesOf(a) === valuesOf(b);

/**
 * The items of the objective job that are still true of a parse its caller changed since. An item goes when what it is
 * about is another now: a requirement's text, its flag, what it says beyond its words, a text or a hint of the parse, or
 * whether a constraint is in it.
 */
export function itemsStillTrue(items: EnsembleItem[], was: ParsedObjective, is: ParsedObjective): EnsembleItem[] {
  const [before, now] = [was, is].map((p) => new Map(p.requirements.map((r) => [r.id, r])));
  const constraints = new Set(is.policyConstraints.map(shown));
  return items.filter((x) => {
    if (x.kind === "wording" || x.kind === "reading") return sameValue(was[x.subject as keyof ParsedObjective], is[x.subject as keyof ParsedObjective]);
    if (x.kind === "constraint") return constraints.has(x.subject) === (x.applied !== undefined);
    const [r, old] = [now.get(x.subject), before.get(x.subject)];
    if (!old) return true;
    if (r?.text !== old.text) return false;
    if (x.kind === "judgment") return r.judgment === (x.applied !== undefined);
    return x.id !== expectationId(r.id) || sameValue([r.kind, r.expectation], [old.kind, old.expectation]);
  });
}

/**
 * What readers said of an objective in an earlier plan, for a plan that does not ask them again: the items of that job, without
 * what the mapping job and its rulings put into them.
 */
export function earlierItems(items: EnsembleItem[], parsed: ParsedObjective): EnsembleItem[] {
  const listed = new Set(parsed.requirements.map((r) => r.id));
  return items.flatMap((x): EnsembleItem[] => {
    if (x.job !== "parseObjective") return [];
    if (x.kind === "reading") return [{ id: x.id, kind: x.kind, job: x.job, subject: x.subject, answers: x.answers.map((a) => ({ ...a, counted: a.member === "rules" })), outcome: "rejected", note: NOT_USED }];
    if (x.kind !== "judgment") return x.kind !== "requirement" || x.subject === "unlisted" || listed.has(x.subject) ? [x] : [];
    if (!listed.has(x.subject)) return [];
    const note = (x.note ?? "").split("; ").filter((part) => part && part !== ON_COMMIT && part !== KEPT).join("; ");
    const answers = x.answers.filter((a) => a.member !== "decision");
    return [{ ...judgmentItem(x.subject, x.job, answers), ...(note && { applied: "judgment", note }) }];
  });
}

const HANDED_IN = "flagged in the objective as it was handed in";
const KEPT = "flagged in an earlier plan of this objective";

/**
 * The judgment flags that the objective job does not explain, as items of the mapping job: those of the decision model,
 * and those that came in with the parse but are not the rules': a model or a person set them before this planner saw it.
 * `byRules` are the requirements the rules flag. One that the objective job's item explains keeps that item (`joinItems`).
 */
export function flagItems(flags: Map<string, number>, requirements: Requirement[], byRules: Set<string>, kept: ReadonlySet<string> = new Set()): EnsembleItem[] {
  return requirements.flatMap((r) => {
    const handedIn = r.judgment && !byRules.has(r.id);
    const isKept = kept.has(r.id) && !r.judgment && !flags.has(r.id);
    if (!flags.has(r.id) && !handedIn && !isKept) return [];
    const answers = [...(byRules.has(r.id) ? [flag("rules")] : []), ...(flags.has(r.id) ? [flag("decision", flags.get(r.id))] : [])];
    return [{ ...judgmentItem(r.id, "mapFields", answers), applied: "judgment", ...(handedIn ? { note: HANDED_IN } : isKept && { note: KEPT }) }];
  });
}

/** Items of both jobs. A flag from the mapping job joins the item the objective job made for the same requirement. */
function joinItems(objective: EnsembleItem[], mapping: EnsembleItem[]): EnsembleItem[] {
  const isFlag = (x: EnsembleItem) => x.kind === "judgment";
  const known = new Set(objective.filter(isFlag).map((x) => x.id));
  const joined = objective.map((x) => {
    const more = isFlag(x) ? mapping.find((y) => y.id === x.id) : undefined;
    if (!more) return x;
    const keeps = more.note === KEPT && x.applied === undefined;
    return { ...x, ...judgmentItem(x.subject, x.job, [...x.answers, ...more.answers.filter((a) => a.member === "decision")]), ...(keeps && { applied: more.applied, note: KEPT }) };
  });
  const added = mapping.filter((x) => isFlag(x) && !known.has(x.id));
  return [...joined, ...added, ...mapping.filter((x) => !isFlag(x))];
}

export function composeReport(models: ModelMember[], hasDecider: boolean, jobs: Partial<Record<EnsembleJob, JobResult>>, limit: EnsembleBudget, used: Usage): EnsembleReport {
  const roster: Omit<MemberReport, "jobs">[] = [
    ...["rules", "rules:names", "rules:options"].map((id) => ({ id, kind: "rules" as const })),
    ...models.map(({ id, provider, model }) => ({ id, provider, ...(model && { model }), kind: "model" as const })),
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
    ...(jobs.parseObjective?.objective?.proposals.length && { proposals: jobs.parseObjective.objective.proposals }),
    ...(jobs.parseObjective?.objective && { objective: { readBy: jobs.parseObjective.objective.readBy, leads: jobs.parseObjective.objective.leads } }),
    budget: { limit, calls: used.calls, tokens: used.tokens, waitedMs: used.waitedMs, ...(hasDecider && { decisions: used.decisions }) },
  });
}
