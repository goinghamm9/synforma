import { z } from "zod";
import type { EnsembleBudget, EnsembleItem, EnsembleJob, ItemOutcome, MemberReport } from "../ensemble/types";
import { PLANNER_JOBS, type PlannerTask } from "../models/jobs";
import type { PlannerCallRecord, Program, Run, RunEvent } from "../types";
import { readerName, type StoredReport } from "./disputes";

/**
 * Which model did what for a program, counted from the stored call records: those kept with the program while it was
 * planned, and the `planner_call` events of its runs. Counts only. Calls made for a person, for a simulated user and
 * for the agent answer different questions, so no row ever mixes them.
 */

export type ActivitySource = "planning" | "human" | "synthetic" | "agent";
export const ACTIVITY_SOURCES: readonly ActivitySource[] = ["planning", "human", "synthetic", "agent"];

export interface ModelActivityRow {
  source: ActivitySource;
  task: PlannerTask;
  provider: string;
  /** The model asked for; absent when the server refused before it named one. */
  model?: string;
  /** Of a reader the status did not name: its place in the list of readers. */
  place?: number;
  calls: number;
  answered: number;
  /** Answered, but only after the server asked a second time. */
  askedAgain: number;
  /** Every call the rules had to answer instead, `rejected` included. answered + fellBack = calls. */
  fellBack: number;
  /** Fell back because the answer failed validation twice. */
  rejected: number;
  /** Over answered calls; null when none was answered. */
  medianMs: number | null;
  /** Null when no call reported this side. */
  inputTokens: number | null;
  outputTokens: number | null;
  /** Calls that reported tokens on at least one side. */
  callsReportingTokens: number;
  /** Model ids the vendor reported that are not the one asked for. */
  modelsReported: string[];
}

const count = z.number().int().nonnegative().optional();
const JOB_IDS = PLANNER_JOBS.map((j) => j.id) as [PlannerTask, ...PlannerTask[]];

/** Stored data can have been imported, so nothing about its shape is taken for granted. */
const CallRecordSchema = z.object({
  at: z.number(),
  task: z.enum(JOB_IDS),
  provider: z.string().min(1),
  model: z.string().min(1).optional(),
  place: z.number().int().positive().optional(),
  modelReported: z.string().min(1).optional(),
  latencyMs: z.number().nonnegative(),
  inputTokens: count,
  outputTokens: count,
  attempts: count,
  fallbackReason: z.string().optional(),
}) satisfies z.ZodType<PlannerCallRecord>;

/** The route's words for an answer that failed validation twice (app/api/planner), as RemotePlanner records them. */
const REJECTED = /: planner output failed validation$/;

function median(values: number[]): number | null {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return Math.round(sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2);
}

function sumOf(values: (number | undefined)[]): number | null {
  const reported = values.filter((v) => v !== undefined);
  return reported.length ? reported.reduce((a, b) => a + b, 0) : null;
}

/**
 * The calls that mapped the fields for the plan a program has now, one for each model that was asked: none when the rules
 * planned it without asking, or when it was planned before calls were recorded. Calls made for an earlier plan do not
 * count: those from before the version it replaced, and those from before the last crawl, which can have been interrupted
 * after it had cleared the earlier plan and its changelog. A version made after a ruling asked nobody: it rests on the calls
 * of the version before it.
 */
export function mappingCalls(program: Pick<Program, "plannerCalls" | "workflow" | "discovery">): PlannerCallRecord[] {
  const versions = Array.isArray(program.workflow?.changelog) ? program.workflow.changelog : [];
  const planned = versions.findLastIndex((v) => v?.source === "discovery" || v?.source === "re-plan");
  const since = Math.max(versions[planned - 1]?.at ?? 0, program.discovery?.startedAt ?? 0);
  const calls = Array.isArray(program.plannerCalls) ? program.plannerCalls.map((c) => CallRecordSchema.safeParse(c).data) : [];
  return calls.filter((c) => c !== undefined).filter((c) => c.task === "mapFields" && c.at >= since);
}

/** One call to speak for them: the last that was answered, or the last when none was. */
export function mappingCall(program: Pick<Program, "plannerCalls" | "workflow" | "discovery">): PlannerCallRecord | undefined {
  const calls = mappingCalls(program);
  return calls.findLast((c) => c.fallbackReason === undefined) ?? calls.at(-1);
}

/** One row per source, job, provider and model asked for, or its place where it has no name: sources in ACTIVITY_SOURCES order, then jobs in PLANNER_JOBS order, then as first called. */
export function modelActivity(program: Program, runs: readonly Run[], events: readonly RunEvent[]): ModelActivityRow[] {
  const sourceOfRun = new Map(runs.filter((r) => r?.programId === program.id).map((r) => [r.id, r.actor as ActivitySource]));
  const found: { source: ActivitySource | undefined; data: unknown }[] = [
    ...(Array.isArray(program.plannerCalls) ? program.plannerCalls : []).map((data) => ({ source: "planning" as const, data })),
    ...events.filter((e) => e?.type === "planner_call").map((e) => ({ source: sourceOfRun.get(e.runId), data: e.data })),
  ];

  const groups = new Map<string, { source: ActivitySource; calls: PlannerCallRecord[] }>();
  for (const { source, data } of found) {
    if (!source || !ACTIVITY_SOURCES.includes(source)) continue;
    const call = CallRecordSchema.safeParse(data).data;
    if (!call) continue;
    const key = JSON.stringify([source, call.task, call.provider, call.model ?? null, call.place ?? null]);
    const group = groups.get(key);
    if (group) group.calls.push(call);
    else groups.set(key, { source, calls: [call] });
  }

  const rows = [...groups.values()].map(({ source, calls }): ModelActivityRow => {
    const { task, provider, model, place } = calls[0];
    const answered = calls.filter((c) => c.fallbackReason === undefined);
    return {
      source,
      task,
      provider,
      model,
      ...(place !== undefined && { place }),
      calls: calls.length,
      answered: answered.length,
      askedAgain: answered.filter((c) => (c.attempts ?? 1) > 1).length,
      fellBack: calls.length - answered.length,
      rejected: calls.filter((c) => c.fallbackReason !== undefined && REJECTED.test(c.fallbackReason)).length,
      medianMs: median(answered.map((c) => c.latencyMs)),
      inputTokens: sumOf(calls.map((c) => c.inputTokens)),
      outputTokens: sumOf(calls.map((c) => c.outputTokens)),
      callsReportingTokens: calls.filter((c) => c.inputTokens !== undefined || c.outputTokens !== undefined).length,
      modelsReported: [...new Set(calls.map((c) => c.modelReported).filter((m) => m !== undefined && m !== model))] as string[],
    };
  });
  const order = (r: ModelActivityRow) => ACTIVITY_SOURCES.indexOf(r.source) * JOB_IDS.length + JOB_IDS.indexOf(r.task);
  return rows.sort((a, b) => order(a) - order(b));
}

export interface ReaderRow {
  id: string;
  name: string;
  kind: MemberReport["kind"];
  /** What it did in each job it has an entry for. */
  jobs: MemberReport["jobs"];
  /** Over both jobs; null where nothing was reported. */
  latencyMs: number | null;
  tokens: number | null;
  /** Items it answered, and those of them where its answer counted. */
  items: number;
  counted: number;
}

/** What several readers did for one plan. Every number is a count of entries in the stored report. */
export interface ReaderCounts {
  readers: ReaderRow[];
  /** Readers with at least one answered job. */
  answered: number;
  /** Readers asked for at least one job who gave no answer that could be used in it. */
  failed: number;
  items: number;
  /** In the order they first appear in the report. */
  kinds: { kind: EnsembleItem["kind"]; items: number; outcomes: Partial<Record<ItemOutcome, number>> }[];
  outcomes: Partial<Record<ItemOutcome, number>>;
  /** Questions without a ruling that the plan follows, those the plan could not follow included. */
  disputes: number;
  ruled: number;
  unmet: number;
  budget?: { limit: EnsembleBudget; calls: number; tokens: number; waitedMs: number };
}

/** The objective first, then the mapping. */
const entriesInOrder = (m: MemberReport) => (["parseObjective", "mapFields"] satisfies EnsembleJob[]).flatMap((job) => m.jobs[job] ?? []);

export function readerCounts(report: StoredReport): ReaderCounts {
  const tally = (items: EnsembleItem[]) => items.reduce<Partial<Record<ItemOutcome, number>>>((n, x) => ({ ...n, [x.outcome]: (n[x.outcome] ?? 0) + 1 }), {});
  const readers = report.members.map((m): ReaderRow => {
    const entries = entriesInOrder(m);
    const own = report.items.map((x) => x.answers.filter((a) => a.member === m.id)).filter((answers) => answers.length);
    return { id: m.id, name: readerName(m.id, report.members), kind: m.kind, jobs: m.jobs, latencyMs: sumOf(entries.map((e) => e.latencyMs)), tokens: sumOf(entries.map((e) => e.tokens)), items: own.length, counted: own.filter((answers) => answers.some((a) => a.counted)).length };
  });
  const having = (status: string) => report.members.filter((m) => entriesInOrder(m).some((e) => e.status === status)).length;
  return {
    readers,
    answered: having("answered"),
    failed: having("failed"),
    items: report.items.length,
    kinds: [...new Set(report.items.map((x) => x.kind))].map((kind) => {
      const items = report.items.filter((x) => x.kind === kind);
      return { kind, items: items.length, outcomes: tally(items) };
    }),
    outcomes: tally(report.items),
    disputes: report.disputes.length,
    ruled: report.rulingsApplied.length,
    unmet: report.rulingsUnmet.length,
    ...(report.budget && { budget: report.budget }),
  };
}

const some = (n: number, one: string, more = `${one}s`) => `${n} ${n === 1 ? one : more}`;

/** One line about a plan of several readers, in counts from its report, with the readers who gave no answer and why. */
export function readingSummary(report: StoredReport): string {
  const c = readerCounts(report);
  const silent = report.members.flatMap((m) => {
    const entry = entriesInOrder(m).find((e) => e.status === "failed" || e.status === "dropped");
    return entry ? [`${readerName(m.id, report.members)} (${entry.reason ?? entry.status})`] : [];
  });
  return [
    `${some(c.answered, "reader")} answered: ${some(c.items, "item")}, ${c.outcomes.agreed ?? 0} agreed`,
    c.disputes ? `${some(c.disputes, "dispute needs", "disputes need")} a person's ruling` : "no dispute is open",
    ...(c.ruled ? [`${some(c.ruled, "ruling")} applied`] : []),
    ...(silent.length ? [`no usable answer in at least one job from ${silent.join(", ")}`] : []),
  ].join("; ");
}
