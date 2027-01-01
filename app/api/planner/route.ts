import { NextResponse } from "next/server";
import { routeDeadlineMs } from "@/lib/synforma/planner/deadlines";
import { PlannerRequestSchema } from "@/lib/synforma/planner/protocol";
import { answeredBy, credibleUsage, getParticipant, getProvider, MAX_OUTPUT_COUNT, ProviderError, type GenerateJSONResult, type TokenUsage } from "@/lib/synforma/planner/server";
import { checkContent } from "@/lib/synforma/planner/server/content-checks";
import { buildTaskPrompt, correctiveInstruction, summarizeIssues } from "@/lib/synforma/planner/server/prompts";
import { plannerBudget, refuseForeignOrigin, RequestLimiter, tokensSpent, type Refusal } from "@/lib/synforma/server/guard";

/**
 * POST /api/planner — the only place an LLM is called.
 *
 * Contract (see lib/synforma/planner/protocol.ts):
 *   body   PlannerRequest (discriminated on `task`), and optionally `member`: the participant of the planning ensemble
 *          that is to answer, by its provider and its place in the status's list ("local#2")
 *   200    { result, provider, model?, modelReported?, usage?, latencyMs, task, attempts }
 *                                        result validates against the task's response schema and passes the
 *                                        content checks; usage covers every attempt of this request
 *   400    { error, issues? }            malformed JSON or request, or a `member` that is no participant
 *   403    { error }                     neither a same-origin browser request nor an allowed origin
 *   413    { error }                     body too large
 *   429    { error, retryAfterSeconds }  rate limit (per client, and per process), or the daily budget is used up
 *   502    { error, issues? }            provider failed ("planner provider rate limited" when the vendor answered 429),
 *                                        or its output failed validation twice (schema or content)
 *   503    { error }                     no model for this task, or the daily budget could not be read or stored
 *                                        (client falls back to the heuristic planner)
 *   504    { error }                     deadline passed (PLANNER_TIMEOUT_MS, for all attempts together)
 *   A model's name is in an answer only when it ships with the code or the endpoint served the request under it.
 *   502, 504 and a 503 after a call also carry provider, model, attempts, latencyMs and usage?, so that a failed
 *   call can be accounted for.
 * Checks run in this order: origin, rate limits, body, member, provider, budget (lib/synforma/server/guard).
 * A member's call passes all of them like any other, and a job that has no model is done by no member either.
 */

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

// Per minute. The busiest minute seen from one browser is 24 calls (discovery, then synthetic runs back to back on an
// instant planner); an office behind one address shares the client window.
const limiter = new RequestLimiter({ perClient: 90, perInstance: 180 });
const MAX_BODY_BYTES = 512 * 1024;

const NO_STORE = { "Cache-Control": "no-store" } as const;

function reply(status: number, body: Record<string, unknown>, extra?: Record<string, string>) {
  return NextResponse.json(body, { status, headers: { ...NO_STORE, ...(extra ?? {}) } });
}

function refuse({ status, error, retryAfterSeconds }: Refusal, extra: Record<string, unknown> = {}) {
  return reply(status, { error, retryAfterSeconds, ...extra }, retryAfterSeconds ? { "Retry-After": String(retryAfterSeconds) } : undefined);
}

/** Resolve with the provider's value or reject when the deadline passes, whichever comes first. */
function withDeadline<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(new ProviderError("planner timed out", "aborted"));
    if (signal.aborted) return onAbort();
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(resolve, reject).finally(() => signal.removeEventListener("abort", onAbort));
  });
}

/** Tokens over all attempts; a count nobody reported stays absent. */
function addUsage(a: TokenUsage | undefined, b: TokenUsage | undefined): TokenUsage | undefined {
  if (!a || !b) return a ?? b;
  const sum = (x?: number, y?: number) => (x === undefined && y === undefined ? undefined : (x ?? 0) + (y ?? 0));
  return { inputTokens: sum(a.inputTokens, b.inputTokens), outputTokens: sum(a.outputTokens, b.outputTokens) };
}

export async function POST(request: Request) {
  const refusal = refuseForeignOrigin(request) ?? limiter.refuse(request);
  if (refusal) return refuse(refusal);

  const declared = Number(request.headers.get("content-length") ?? 0);
  if (declared > MAX_BODY_BYTES) return reply(413, { error: "request body too large" });
  const raw = await request.text();
  if (raw.length > MAX_BODY_BYTES) return reply(413, { error: "request body too large" });

  let body: unknown;
  try {
    body = JSON.parse(raw);
  } catch {
    return reply(400, { error: "request body is not valid JSON" });
  }
  const parsed = PlannerRequestSchema.safeParse(body);
  if (!parsed.success) return reply(400, { error: "invalid planner request", issues: summarizeIssues(parsed.error) });

  const { task } = parsed.data;
  const { member } = body as { member?: unknown };
  const participant = member === undefined ? null : getParticipant(task, member);
  if (member !== undefined && !participant) return reply(400, { error: "member not in the ensemble" });
  const jobsOwn = getProvider(task);
  const provider = jobsOwn && (participant ?? jobsOwn);
  if (!provider) return reply(503, { error: "planner not configured" });

  // One deadline for everything up to the last answer: the budget read, the first attempt and the corrective retry, which
  // gets what the first attempt left. The route answers 504 itself instead of the host cutting the connection. The budget
  // is updated after the deadline, which takes at most STORE_TIMEOUT_MS more; the largest deadline leaves room for it.
  const signal = AbortSignal.timeout(routeDeadlineMs(process.env.PLANNER_TIMEOUT_MS));
  const budget = await plannerBudget.check();
  if (budget.refusal) return refuse(budget.refusal);

  const prompt = buildTaskPrompt(parsed.data);
  const startedAt = Date.now();
  let issues: string[] = [];
  let usage: TokenUsage | undefined;
  let attempts = 0;
  // For the budget only: `usage` stays what the vendor reported, this also holds estimates.
  const spent = { calls: 0, tokens: 0, estimated: false };
  const maxOutput = provider.maxOutputTokens ?? MAX_OUTPUT_COUNT;
  const spend = (reported: TokenUsage | undefined, promptChars: number, answerChars: number) => {
    const { tokens, estimated } = tokensSpent(reported, promptChars, Math.min(answerChars, maxOutput * 4));
    spent.tokens += tokens;
    spent.estimated ||= estimated;
  };
  const account = (reported?: string) => ({ ...answeredBy(provider, reported), attempts, latencyMs: Date.now() - startedAt, usage });

  /** Every reply after a provider call goes through here: a call that could not be counted is not answered. One that the vendor refused used nothing, so there is nothing to count. */
  const finish = async (status: number, body: Record<string, unknown>, reported?: string) => {
    const accounting = account(reported);
    const uncounted = spent.calls ? await plannerBudget.add(spent) : null;
    return uncounted ? refuse(uncounted, accounting) : reply(status, { ...body, ...accounting });
  };

  while (attempts < 2) {
    attempts += 1;
    // Without issues to correct (first attempt, or an answer the vendor discarded) the request goes out unchanged.
    const user = issues.length ? prompt.user + correctiveInstruction(issues) : prompt.user;
    const promptChars = prompt.system.length + user.length;
    let output: GenerateJSONResult;
    try {
      output = await withDeadline(provider.generateJSON({ system: prompt.system, user, schema: prompt.schema, signal }), signal);
    } catch (e) {
      const failure = e instanceof ProviderError ? e : null;
      const answerChars = failure?.answerChars ?? 0;
      const reported = credibleUsage(failure?.usage, promptChars, answerChars, maxOutput);
      if (!failure?.refusedByVendor) spent.calls += 1;
      usage = addUsage(usage, reported);
      const timedOut = signal.aborted || failure?.kind === "aborted";
      // An abandoned call was sent and may be billed, and after an answer of no use a model has run, so both count.
      // Any other failure without a count (an unreachable host, a bad request) used nothing we know of.
      if (reported || timedOut || failure?.kind === "output") spend(reported, promptChars, answerChars);
      if (timedOut) return finish(504, { error: "planner timed out" });
      const detail = e instanceof Error ? e.message : String(e);
      if (failure?.retryable && attempts < 2) continue;
      return finish(502, { error: failure?.rateLimited ? "planner provider rate limited" : "planner provider error", detail });
    }
    spent.calls += 1;
    const answerChars = (JSON.stringify(output.value) ?? "").length;
    const reported = credibleUsage(output.usage, promptChars, answerChars, maxOutput);
    usage = addUsage(usage, reported);
    spend(reported, promptChars, answerChars);
    const validated = prompt.validator.safeParse(prompt.complete(output.value));
    issues = validated.success ? checkContent(parsed.data, validated.data) : summarizeIssues(validated.error);
    if (validated.success && !issues.length) {
      return finish(200, { result: validated.data, task: prompt.task }, output.modelReported);
    }
  }
  return finish(502, { error: "planner output failed validation", issues });
}
