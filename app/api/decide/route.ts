import { NextResponse } from "next/server";
import { DecisionRequestSchema, DecisionResponseSchema, type DecisionRequest } from "@/lib/synforma/decisions/protocol";
import { DecisionProviderError, getDecisionProvider, modelServed, type DecisionProvider } from "@/lib/synforma/decisions/server";
import { summarizeIssues } from "@/lib/synforma/planner/server/prompts";
import { decisionBudget, refuseForeignOrigin, RequestLimiter, type Refusal } from "@/lib/synforma/server/guard";

/**
 * POST /api/decide — the only place a decision model (Jev) is called.
 *
 * Contract (see lib/synforma/decisions/protocol.ts):
 *   body   DecisionRequest { state, questions }
 *   200    { answers, provider, model, via, latencyMs, route? }   one calibrated answer per question
 *   400    { error, issues? }        malformed JSON or request
 *   403    { error }                 neither a same-origin browser request nor an allowed origin
 *   413    { error }                 body too large
 *   429    { error, retryAfterSeconds }  rate limit (per client, and per process), or the daily budget is used up
 *   502    { error, kind }           the provider failed: auth, billing, route, transport, or an unusable reply
 *   503    { error }                 no decision provider configured, or the daily budget could not be read or stored
 *                                    (the engine runs its lexical rules alone)
 *   504    { error }                 deadline passed
 * Checks run in this order: origin, rate limits, body, provider, budget (lib/synforma/server/guard).
 */

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

// Per minute. The busiest minute seen from one browser is 25 calls (discovery and planning on the application with the
// most unfamiliar menus); an office behind one address shares the client window.
const limiter = new RequestLimiter({ perClient: 120, perInstance: 240 });
// A decision takes milliseconds. Far below the time after which a host cuts a request (30 s measured on Netlify).
const TIMEOUT_MS = 6_000;
const MAX_BODY_BYTES = 64 * 1024;

const NO_STORE = { "Cache-Control": "no-store" } as const;

function reply(status: number, body: Record<string, unknown>, extra?: Record<string, string>) {
  return NextResponse.json(body, { status, headers: { ...NO_STORE, ...(extra ?? {}) } });
}

function refuse({ status, error, retryAfterSeconds }: Refusal, extra: Record<string, unknown> = {}) {
  return reply(status, { error, retryAfterSeconds, ...extra }, retryAfterSeconds ? { "Retry-After": String(retryAfterSeconds) } : undefined);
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
  const parsed = DecisionRequestSchema.safeParse(body);
  if (!parsed.success) return reply(400, { error: "invalid decision request", issues: summarizeIssues(parsed.error) });

  const provider = getDecisionProvider();
  if (!provider) return reply(503, { error: "decision model not configured" });

  const signal = AbortSignal.timeout(TIMEOUT_MS);
  const budget = await decisionBudget.check();
  if (budget.refusal) return refuse(budget.refusal);

  const t0 = Date.now();
  // The call counts whatever comes of it, so it is stored while the model answers instead of after.
  const counting = decisionBudget.addTo(budget, { calls: 1 });
  const answer = await askProvider(provider, parsed.data, signal, t0);
  const uncounted = await counting;
  return uncounted ? refuse(uncounted) : answer;
}

async function askProvider(provider: DecisionProvider, request: DecisionRequest, signal: AbortSignal, t0: number) {
  try {
    const out = await provider.decide({ state: request.state, questions: request.questions, signal });
    const response = { answers: out.answers, provider: provider.name, model: modelServed(provider, out.model) ?? "not named", via: provider.via, latencyMs: Date.now() - t0, route: out.route };
    const valid = DecisionResponseSchema.safeParse(response);
    if (!valid.success) return reply(502, { error: "decision reply failed validation", kind: "output", issues: summarizeIssues(valid.error) });
    return reply(200, response);
  } catch (e) {
    if (e instanceof DecisionProviderError) {
      if (e.kind === "aborted") return reply(504, { error: "decision timed out" });
      return reply(502, { error: e.message, kind: e.kind });
    }
    return reply(502, { error: "the decision model could not be asked", kind: "transport" });
  }
}
