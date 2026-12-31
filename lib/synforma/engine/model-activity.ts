import { z } from "zod";
import { PLANNER_JOBS, type PlannerTask } from "../models/jobs";
import type { PlannerCallRecord, Program, Run, RunEvent } from "../types";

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
 * The call that mapped the fields for the plan a program has now, or undefined when none is stored: the rules planned
 * it without asking, or it was planned before calls were recorded. Calls made for an earlier plan do not count: those
 * from before the version it replaced, and those from before the last crawl, which can have been interrupted after it
 * had cleared the earlier plan and its changelog.
 */
export function mappingCall(program: Pick<Program, "plannerCalls" | "workflow" | "discovery">): PlannerCallRecord | undefined {
  const versions = Array.isArray(program.workflow?.changelog) ? program.workflow.changelog : [];
  const planned = versions.findLastIndex((v) => v?.source === "discovery" || v?.source === "re-plan");
  const since = Math.max(versions[planned - 1]?.at ?? 0, program.discovery?.startedAt ?? 0);
  const calls = Array.isArray(program.plannerCalls) ? program.plannerCalls.map((c) => CallRecordSchema.safeParse(c).data) : [];
  return calls.findLast((c) => c?.task === "mapFields" && c.at >= since);
}

/** One row per source, job, provider and model asked for: sources in ACTIVITY_SOURCES order, then jobs in PLANNER_JOBS order, then as first called. */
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
    const key = JSON.stringify([source, call.task, call.provider, call.model ?? null]);
    const group = groups.get(key);
    if (group) group.calls.push(call);
    else groups.set(key, { source, calls: [call] });
  }

  const rows = [...groups.values()].map(({ source, calls }): ModelActivityRow => {
    const { task, provider, model } = calls[0];
    const answered = calls.filter((c) => c.fallbackReason === undefined);
    return {
      source,
      task,
      provider,
      model,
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
