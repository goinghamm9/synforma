/**
 * Planner reliability, measured against a running deployment. Run by hand only, never from CI: every request makes
 * the deployment call a live model, which costs money.
 *
 *   npm run eval:planner -- --base https://host [--runs 5]
 *
 * Sends a fixed set of parseObjective requests, one at a time and spaced to stay under the route's rate limit. A run
 * passes when the route accepted the answer AND the answer holds what is expected of that objective
 * (planner-expectations.ts), which does not depend on the route's own checks. This checkout's content checks run as
 * well, because the deployment can be an older version. Prints a table and a summary, with the share of runs that
 * passed on the model's first attempt apart, the output tokens and whether the judgment flags were the same in every
 * passing run (to be read, never a verdict), and writes .verify/planner-reliability.json with every answer in it:
 * read them, no check here understands what an answer means. Exits 1 when any run failed, 2 on bad arguments. Holds
 * no keys and talks only to the base URL it is given.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { HOST_LIMIT_MS } from "../../lib/synforma/planner/deadlines";
import { ParsedObjectiveSchema, PlannerCallMetaSchema, type PlannerRequest } from "../../lib/synforma/planner/protocol";
import { checkContent } from "../../lib/synforma/planner/server/content-checks";
import { summarizeIssues } from "../../lib/synforma/planner/server/prompts";
import { OBJECTIVES, unexpected, unfamiliarWords, type FixedObjective } from "./planner-expectations";

/** One start every 2.2 s, about 27 a minute, stays well under the route's limit of 90 a minute per client. */
const SPACING_MS = 2_200;
/** Past the route's largest deadline and the host's own cut, so that either is recorded as what it is: when this fires, nothing answers at all. */
const REQUEST_TIMEOUT_MS = HOST_LIMIT_MS + 10_000;

interface RunResult {
  ok: boolean;
  /** Absent when the run passed. */
  failure?: "timeout" | "rejected by the route" | "rejected by the content checks here" | "expectations not met" | "provider error" | "rate limited" | "unreachable" | `HTTP ${number}`;
  issues?: string[];
  status?: number;
  /** Round trip as seen from here. */
  elapsedMs: number;
  /** As reported by the route. */
  routeLatencyMs?: number;
  provider?: string;
  model?: string;
  modelReported?: string;
  attempts?: number;
  inputTokens?: number;
  outputTokens?: number;
  /** The judgment flag of each requirement, in the answer's order. */
  judgmentFlags?: boolean[];
  /** For reading: the words of its requirements that the objective does not use, and the answer itself. */
  unfamiliarWords?: string[];
  answer?: unknown;
}

function usage(message: string): never {
  console.error(`${message}\nUsage: npm run eval:planner -- --base <url> [--runs 5]`);
  process.exit(2);
}

function parseArgs(argv: string[]): { base: URL; runs: number } {
  let base: URL | undefined;
  let runs = 5;
  for (let i = 0; i < argv.length; i += 2) {
    const value = argv[i + 1];
    if (argv[i] === "--base" && value) {
      try {
        base = new URL(value);
      } catch {
        usage(`Not a URL: ${value}`);
      }
      if (!/^https?:$/.test(base.protocol)) usage(`Not an http(s) URL: ${value}`);
    } else if (argv[i] === "--runs" && value) {
      runs = Number(value);
      if (!Number.isInteger(runs) || runs < 1) usage(`--runs needs a whole number of 1 or more, not ${value}`);
    } else usage(`Unknown or incomplete argument: ${argv[i]}`);
  }
  return { base: base ?? usage("--base is required"), runs };
}

function failureOf(status: number, error: unknown): RunResult["failure"] {
  if (status === 504) return "timeout";
  if (status === 429) return "rate limited";
  if (status === 502) return error === "planner output failed validation" ? "rejected by the route" : error === "planner provider rate limited" ? "rate limited" : "provider error";
  return `HTTP ${status}`;
}

async function runOnce(endpoint: string, origin: string, objective: FixedObjective): Promise<RunResult> {
  const request: PlannerRequest = { task: "parseObjective", appName: objective.appName, objectiveText: objective.objectiveText };
  const startedAt = Date.now();
  let status: number;
  let text: string;
  try {
    const res = await fetch(endpoint, { method: "POST", headers: { "content-type": "application/json", origin }, body: JSON.stringify(request), signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
    status = res.status;
    text = await res.text();
  } catch (e) {
    return { ok: false, failure: e instanceof Error && e.name === "TimeoutError" ? "timeout" : "unreachable", elapsedMs: Date.now() - startedAt };
  }
  const elapsedMs = Date.now() - startedAt;
  let body: Record<string, unknown> = {};
  try {
    body = (JSON.parse(text) ?? {}) as Record<string, unknown>;
  } catch {
    // Not JSON: a 200 fails validation below, anything else is named by its status.
  }
  const meta = PlannerCallMetaSchema.safeParse(body).data;
  const common = { status, elapsedMs, routeLatencyMs: meta?.latencyMs, provider: meta?.provider, model: meta?.model, modelReported: meta?.modelReported, attempts: meta?.attempts, inputTokens: meta?.usage?.inputTokens, outputTokens: meta?.usage?.outputTokens };
  if (status !== 200) return { ok: false, failure: failureOf(status, body.error), issues: Array.isArray(body.issues) ? body.issues.map(String) : undefined, ...common };
  const parsed = ParsedObjectiveSchema.safeParse(body.result);
  if (!parsed.success) return { ok: false, failure: "rejected by the content checks here", issues: summarizeIssues(parsed.error), ...common, answer: body.result };
  const read = { ...common, judgmentFlags: parsed.data.requirements.map((r) => r.judgment), unfamiliarWords: unfamiliarWords(objective, parsed.data), answer: parsed.data };
  const wrong = unexpected(objective, parsed.data);
  if (wrong.length) return { ok: false, failure: "expectations not met", issues: wrong, ...read };
  const issues = checkContent(request, parsed.data);
  return issues.length ? { ok: false, failure: "rejected by the content checks here", issues, ...read } : { ok: true, ...read };
}

/** Passed without the corrective retry. A route that does not report its attempts cannot claim this. */
const firstAttempt = (r: RunResult) => r.ok && r.attempts === 1;

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

/** Whether every passing run flagged the same requirements, by position; an answer with more or fewer requirements differs. */
function sameFlags(runs: RunResult[]): "yes" | "no" | "no passing run" {
  const flags = runs.filter((r) => r.ok).map((r) => JSON.stringify(r.judgmentFlags));
  return !flags.length ? "no passing run" : new Set(flags).size === 1 ? "yes" : "no";
}

const percent = (n: number, of: number) => `${Math.round((100 * n) / of)}%`;

function tally(values: string[]): string {
  const counts = new Map<string, number>();
  for (const v of values) counts.set(v, (counts.get(v) ?? 0) + 1);
  return [...counts].map(([k, n]) => `${k} x${n}`).join(", ");
}

async function main() {
  const { base, runs } = parseArgs(process.argv.slice(2));
  const endpoint = `${base.href.replace(/[?#].*$/, "").replace(/\/+$/, "")}/api/planner`;
  const total = OBJECTIVES.length * runs;
  console.log(`${endpoint}\n${OBJECTIVES.length} objectives x ${runs} runs = ${total} requests, so ${total} to ${total * 2} model calls (the route may retry an answer once). At least ${Math.ceil((total * SPACING_MS) / 1000)} s.\n`);

  const startedAt = new Date().toISOString();
  const results: { id: string; runs: RunResult[] }[] = [];
  let lastStart = 0;
  for (const objective of OBJECTIVES) {
    const { id } = objective;
    const row = { id, runs: [] as RunResult[] };
    results.push(row);
    for (let i = 0; i < runs; i++) {
      await new Promise((resolve) => setTimeout(resolve, Math.max(0, lastStart + SPACING_MS - Date.now())));
      lastStart = Date.now();
      const r = await runOnce(endpoint, base.origin, objective);
      row.runs.push(r);
      console.log(`${id} ${i + 1}/${runs}: ${r.ok ? "ok" : r.failure} in ${r.elapsedMs} ms${r.issues?.length ? ` (${r.issues.slice(0, 3).join(" | ")})` : ""}`);
      if (r.unfamiliarWords?.length) console.log(`  words not in the objective: ${r.unfamiliarWords.join(", ")}`);
    }
  }

  const outputTokens = (o: { runs: RunResult[] }) => o.runs.flatMap((r) => r.outputTokens ?? []);
  const rows = results.map((o) => ({
    objective: o.id,
    passed: `${o.runs.filter((r) => r.ok).length}/${runs}`,
    passedAtFirstAttempt: `${o.runs.filter(firstAttempt).length}/${runs}`,
    allPassed: o.runs.every((r) => r.ok),
    medianMs: Math.round(median(o.runs.map((r) => r.elapsedMs))),
    maxMs: Math.max(...o.runs.map((r) => r.elapsedMs)),
    // Over the runs that reported tokens; a call that timed out reports none.
    medianOutputTokens: outputTokens(o).length ? Math.round(median(outputTokens(o))) : null,
    maxOutputTokens: outputTokens(o).length ? Math.max(...outputTokens(o)) : null,
    sameJudgmentFlags: sameFlags(o.runs),
    failures: tally(o.runs.flatMap((r) => (r.failure ? [r.failure] : []))),
  }));
  console.log("");
  console.table(rows);

  const all = results.flatMap((o) => o.runs);
  const failed = all.filter((r) => !r.ok).length;
  const reported = all.filter((r) => r.inputTokens !== undefined || r.outputTokens !== undefined);
  const summary = {
    objectives: rows.length,
    objectivesWhereEveryRunPassed: rows.filter((r) => r.allPassed).length,
    requests: total,
    failedRuns: failed,
    passedRuns: total - failed,
    passedAtFirstAttempt: all.filter(firstAttempt).length,
    timeouts: all.filter((r) => r.failure === "timeout").length,
    rejectedAnswers: all.filter((r) => r.failure === "rejected by the route" || r.failure === "rejected by the content checks here").length,
    expectationsNotMet: all.filter((r) => r.failure === "expectations not met").length,
    inputTokens: all.reduce((sum, r) => sum + (r.inputTokens ?? 0), 0),
    outputTokens: all.reduce((sum, r) => sum + (r.outputTokens ?? 0), 0),
    requestsReportingTokens: reported.length,
    models: [...new Set(all.flatMap((r) => r.modelReported ?? r.model ?? []))],
  };
  console.log(`Objectives where every run passed: ${summary.objectivesWhereEveryRunPassed} of ${summary.objectives} (${percent(summary.objectivesWhereEveryRunPassed, summary.objectives)})`);
  console.log(`Passed runs: ${summary.passedRuns} of ${total} (${percent(summary.passedRuns, total)}) · on the first attempt: ${summary.passedAtFirstAttempt} of ${total} (${percent(summary.passedAtFirstAttempt, total)})`);
  console.log(`Failed runs: ${failed} · timeouts: ${summary.timeouts} · rejected answers: ${summary.rejectedAnswers} · expectations not met: ${summary.expectationsNotMet}`);
  console.log(`Tokens: ${summary.inputTokens} in, ${summary.outputTokens} out, as reported by ${summary.requestsReportingTokens} of ${total} requests; a call that timed out reports none`);
  console.log(`Models: ${summary.models.join(", ") || "none reported"}`);

  const root = path.resolve(__dirname, "..", "..");
  const file = path.join(root, ".verify", "planner-reliability.json");
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, `${JSON.stringify({ startedAt, endpoint, runs, summary, rows, results }, null, 2)}\n`);
  console.log(`Written to ${path.relative(process.cwd(), file)}, with every answer: read a sample of them before trusting the percentages`);
  process.exit(failed ? 1 : 0);
}

void main();
