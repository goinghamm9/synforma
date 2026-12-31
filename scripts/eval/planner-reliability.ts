/**
 * Planner reliability, measured against a running deployment. Run by hand only, never from CI: every request makes
 * the deployment call a live model, which costs money.
 *
 *   npm run eval:planner -- --base https://host [--runs 5]
 *
 * Sends a fixed set of parseObjective requests, one at a time and spaced to stay under the route's rate limit, checks
 * every 200 answer with the schema and content checks the route uses, prints a table and a summary, and writes
 * .verify/planner-reliability.json. Exits 1 when any run failed, 2 on bad arguments. Holds no keys and talks only to
 * the base URL it is given.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { ParsedObjectiveSchema, PlannerCallMetaSchema, type PlannerRequest } from "../../lib/synforma/planner/protocol";
import { checkContent } from "../../lib/synforma/planner/server/content-checks";
import { summarizeIssues } from "../../lib/synforma/planner/server/prompts";
import { TARGET_APPS } from "../../lib/synforma/targets";

type ObjectiveRequest = Extract<PlannerRequest, { task: "parseObjective" }>;

/** One start every 2.2 s, about 27 a minute, stays well under the route's limit of 90 a minute per client. */
const SPACING_MS = 2_200;
/** Well past the route's own deadline: when this fires, the host is not answering at all. */
const REQUEST_TIMEOUT_MS = 30_000;

const OBJECTIVES: { id: string; appName: string; objectiveText: string }[] = [
  ...TARGET_APPS.map((t) => ({ id: `default-${t.id}`, appName: t.name, objectiveText: t.objective })),
  { id: "sentence-contact", appName: "Meridian CRM", objectiveText: "Add a new contact named Test Person at Example Co with the email test@example.com" },
  { id: "sentence-deal", appName: "Meridian CRM", objectiveText: "Create a deal for Example Co worth 5000 dollars and set the close date within 30 days" },
  { id: "sentence-refund", appName: "Ledgerline Billing", objectiveText: "Issue a refund of 120 dollars for a duplicate charge and leave a note for the customer" },
];

interface RunResult {
  ok: boolean;
  /** Absent when the run passed. */
  failure?: "timeout" | "rejected by the route" | "rejected by this script" | "provider error" | "rate limited" | "unreachable" | `HTTP ${number}`;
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
  if (status === 502) return error === "planner output failed validation" ? "rejected by the route" : "provider error";
  return `HTTP ${status}`;
}

async function runOnce(endpoint: string, origin: string, request: ObjectiveRequest): Promise<RunResult> {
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
  const issues = parsed.success ? checkContent(request, parsed.data) : summarizeIssues(parsed.error);
  return issues.length ? { ok: false, failure: "rejected by this script", issues, ...common } : { ok: true, ...common };
}

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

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
  for (const { id, ...input } of OBJECTIVES) {
    const row = { id, runs: [] as RunResult[] };
    results.push(row);
    for (let i = 0; i < runs; i++) {
      await new Promise((resolve) => setTimeout(resolve, Math.max(0, lastStart + SPACING_MS - Date.now())));
      lastStart = Date.now();
      const r = await runOnce(endpoint, base.origin, { task: "parseObjective", ...input });
      row.runs.push(r);
      console.log(`${id} ${i + 1}/${runs}: ${r.ok ? "ok" : r.failure} in ${r.elapsedMs} ms${r.issues?.length ? ` (${r.issues.slice(0, 3).join(" | ")})` : ""}`);
    }
  }

  const rows = results.map((o) => ({
    objective: o.id,
    passed: `${o.runs.filter((r) => r.ok).length}/${runs}`,
    allPassed: o.runs.every((r) => r.ok),
    medianMs: Math.round(median(o.runs.map((r) => r.elapsedMs))),
    maxMs: Math.max(...o.runs.map((r) => r.elapsedMs)),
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
    timeouts: all.filter((r) => r.failure === "timeout").length,
    rejectedAnswers: all.filter((r) => r.failure === "rejected by the route" || r.failure === "rejected by this script").length,
    inputTokens: all.reduce((sum, r) => sum + (r.inputTokens ?? 0), 0),
    outputTokens: all.reduce((sum, r) => sum + (r.outputTokens ?? 0), 0),
    requestsReportingTokens: reported.length,
    models: [...new Set(all.flatMap((r) => r.modelReported ?? r.model ?? []))],
  };
  console.log(`Objectives where every run passed: ${summary.objectivesWhereEveryRunPassed} of ${summary.objectives} (${Math.round((100 * summary.objectivesWhereEveryRunPassed) / summary.objectives)}%)`);
  console.log(`Failed runs: ${failed} of ${total} · timeouts: ${summary.timeouts} · rejected answers: ${summary.rejectedAnswers}`);
  console.log(`Tokens: ${summary.inputTokens} in, ${summary.outputTokens} out, as reported by ${summary.requestsReportingTokens} of ${total} requests; a call that timed out reports none`);
  console.log(`Models: ${summary.models.join(", ") || "none reported"}`);

  const root = path.resolve(__dirname, "..", "..");
  const file = path.join(root, ".verify", "planner-reliability.json");
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, `${JSON.stringify({ startedAt, endpoint, runs, summary, rows, results }, null, 2)}\n`);
  console.log(`Written to ${path.relative(process.cwd(), file)}`);
  process.exit(failed ? 1 : 0);
}

void main();
