import type { ExecutionMode, PlannerCallRecord } from "../types";
import type { EnsembleBudget, EnsembleItem, EnsembleJob, EnsembleReport, ItemAnswer, ItemOutcome, MemberReason, MemberReport } from "./types";

/**
 * The log of what happened, and everything that is computed from it.
 *
 * Each job appends small events in member order, never in the order replies arrive. The report, the call records, the
 * budget spent and the changes to the plan are folds over the same events, so what is reported and what was done cannot
 * differ. An event holds ids, positions, names, counts and fixed notes; a constraint's wording and a step mode's rationale
 * are the only words of a member in it.
 */
export type EnsembleEvent =
  | { type: "job started" }
  /** A member that is not asked, with why. */
  | { type: "member skipped"; member: string; status: "dropped" | "not_asked"; reason?: MemberReason }
  | { type: "member asked"; member: string; kind: "model" | "decision" }
  | { type: "member answered"; member: string; latencyMs?: number; tokens?: number; call?: PlannerCallRecord }
  | { type: "member failed"; member: string; reason: MemberReason; latencyMs?: number; tokens?: number; call?: PlannerCallRecord }
  | { type: "waited"; ms: number }
  | { type: "item opened"; itemId: string; kind: EnsembleItem["kind"]; subject: string }
  | { type: "answer given"; itemId: string; answer: ItemAnswer }
  | { type: "item decided"; itemId: string; outcome: ItemOutcome; applied?: string; note?: string }
  | { type: "dispute reported"; itemId: string; labels: [position: string, label: string][]; inForce?: string }
  | { type: "ruling applied"; itemId: string }
  | { type: "ruling ignored"; itemId: string }
  /** The requirement is to be put at this position by a field hint. */
  | { type: "hint applied"; itemId: string; position: string }
  | { type: "hint dropped"; itemId: string; note: string }
  | { type: "mode lowered"; itemId: string; mode: ExecutionMode; rationale: string }
  /** `differs`: the job's result is not what the rules make on their own. */
  | { type: "job done"; differs: boolean };

export type LoggedEvent = EnsembleEvent & { run: number; job: EnsembleJob };

/** Appends one event of one job. */
export type Emit = (event: EnsembleEvent) => void;

export class EventLog {
  private readonly entries: LoggedEvent[] = [];
  private runs = 0;

  get events(): readonly LoggedEvent[] {
    return this.entries;
  }

  /** Starts a job; `emit` appends its events. */
  start(job: EnsembleJob): { run: number; emit: Emit } {
    const run = ++this.runs;
    const emit: Emit = (event) => void this.entries.push({ ...event, run, job });
    emit({ type: "job started" });
    return { run, emit };
  }
}

/** What the jobs have used of the budget, a job still waiting included. */
export function spent(events: readonly LoggedEvent[]): { calls: number; tokens: number; waitedMs: number } {
  const total = { calls: 0, tokens: 0, waitedMs: 0 };
  for (const e of events) {
    if (e.type === "member asked" && e.kind === "model") total.calls += 1;
    if (e.type === "member answered" || e.type === "member failed") total.tokens += e.tokens ?? 0;
    if (e.type === "waited") total.waitedMs += e.ms;
  }
  return total;
}

/** One record per model call that has come to an end. */
export function callRecords(events: readonly LoggedEvent[]): PlannerCallRecord[] {
  return events.flatMap((e) => ((e.type === "member answered" || e.type === "member failed") && e.call ? [{ ...e.call }] : []));
}

/**
 * The jobs the report is about: the last finished one of each kind. A mapping made before the last objective was read is
 * about another requirement list and is left out.
 */
export function currentRuns(events: readonly LoggedEvent[]): number[] {
  const last = (job: EnsembleJob) => Math.max(0, ...events.filter((e) => e.type === "job done" && e.job === job).map((e) => e.run));
  const parse = last("parseObjective");
  return [parse, last("mapFields")].filter((run, i) => run > 0 && (i === 0 || run > parse));
}

/** The table of the given runs, in the order the items were opened. */
export function itemsOf(events: readonly LoggedEvent[], runs: readonly number[]): EnsembleItem[] {
  const items = new Map<string, EnsembleItem>();
  for (const e of events) {
    if (!runs.includes(e.run) || !("itemId" in e)) continue;
    if (e.type === "item opened") items.set(e.itemId, { id: e.itemId, kind: e.kind, job: e.job, subject: e.subject, answers: [], outcome: "silent" });
    const item = items.get(e.itemId);
    if (!item) continue;
    if (e.type === "answer given") item.answers.push({ ...e.answer });
    if (e.type === "item decided") {
      item.outcome = e.outcome;
      setOrDelete(item, "applied", e.applied);
      setOrDelete(item, "note", e.note);
    }
    if (e.type === "hint applied") item.applied = e.position;
    if (e.type === "hint dropped") {
      delete item.applied;
      item.note = e.note;
    }
  }
  return [...items.values()];
}

/** An absent answer is an absent property, so that two reports can be compared as text and as objects alike. */
function setOrDelete(item: EnsembleItem, key: "applied" | "note", value: string | undefined): void {
  if (value === undefined) delete item[key];
  else item[key] = value;
}

/** Item id → position, for the hints of a run that have not been dropped. */
export function hintsInForce(events: readonly LoggedEvent[], run: number): Map<string, string> {
  const hints = new Map<string, string>();
  for (const e of events) {
    if (e.run !== run) continue;
    if (e.type === "hint applied") hints.set(e.itemId, e.position);
    if (e.type === "hint dropped") hints.delete(e.itemId);
  }
  return hints;
}

/** Item id → the lowered mode of a step and why, for one run. */
export function loweredModes(events: readonly LoggedEvent[], run: number): Map<string, { mode: ExecutionMode; rationale: string }> {
  return new Map(events.flatMap((e) => (e.run === run && e.type === "mode lowered" ? [[e.itemId, { mode: e.mode, rationale: e.rationale }] as const] : [])));
}

/** Whether the last finished run of a job is the ensemble's work; null when the job has not been done. */
export function doneByEnsemble(events: readonly LoggedEvent[], job: EnsembleJob): boolean | null {
  const done = events.findLast((e) => e.type === "job done" && e.job === job);
  if (!done || done.type !== "job done") return null;
  return done.differs || itemsOf(events, [done.run]).some((i) => i.outcome === "disputed" || i.outcome === "ruled");
}

export function reportOf(events: readonly LoggedEvent[], roster: readonly Omit<MemberReport, "jobs">[], limit: EnsembleBudget): EnsembleReport {
  const runs = currentRuns(events);
  const current = events.filter((e) => runs.includes(e.run));
  const items = itemsOf(events, runs);
  const members = roster.map((m): MemberReport => {
    const jobs: MemberReport["jobs"] = {};
    for (const e of current) {
      if (!("member" in e) || e.member !== m.id || e.type === "member asked") continue;
      const status = e.type === "member answered" ? "answered" : e.type === "member failed" ? "failed" : e.status;
      jobs[e.job] = {
        status,
        ...("reason" in e && e.reason !== undefined ? { reason: e.reason } : {}),
        ...("latencyMs" in e && e.latencyMs !== undefined ? { latencyMs: e.latencyMs } : {}),
        ...("tokens" in e && e.tokens !== undefined ? { tokens: e.tokens } : {}),
      };
    }
    return { ...m, jobs };
  });
  const disputes = current.flatMap((e) => {
    const item = e.type === "dispute reported" ? items.find((i) => i.id === e.itemId) : undefined;
    if (e.type !== "dispute reported" || !item) return [];
    const options = e.labels.map(([answer, label]) => ({ answer, label, members: item.answers.filter((a) => a.counted && a.answer === answer).map((a) => a.member) }));
    return [{ itemId: item.id, requirementId: item.subject, options, ...(e.inForce !== undefined ? { inForce: e.inForce } : {}) }];
  });
  const rulings = (type: "ruling applied" | "ruling ignored") => [...new Set(current.flatMap((e) => (e.type === type ? [e.itemId] : [])))];
  return { members, items, disputes, rulingsApplied: rulings("ruling applied"), rulingsIgnored: rulings("ruling ignored"), budget: { limit: { ...limit }, ...spent(events) } };
}
