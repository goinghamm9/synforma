import { NextResponse } from "next/server";
import { describeDecisionProvider, getDecisionProvider, probeDecisionProvider } from "@/lib/synforma/decisions/server";
import type { DecisionStatus } from "@/lib/synforma/decisions/protocol";
import { decisionBudget, refuseForeignOrigin, RequestLimiter, type Refusal } from "@/lib/synforma/server/guard";

/**
 * GET /api/decide/status → { configured, provider, model?, via? }
 * With ?probe=1 the server also asks the model one fixed question and reports
 * whether a usable answer came back, how fast, and over which request form.
 * Reveals nothing else; the credentials never leave the server.
 *
 * The probe is a paid call, so it is guarded like POST /api/decide: 403 for a foreign origin, 429 above the rate limit
 * or when the daily decision budget is used up (it counts as one call), 503 when the usage store does not answer. Once
 * the model has been asked, the outcome is kept for a minute per process, also when the call could not be counted, and
 * requests that arrive meanwhile share it. The plain status is open.
 */

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const PROBE_TIMEOUT_MS = 6_000;
const PROBE_CACHE_MS = 60_000;
// Per minute. A person presses a button; the limit bounds the store reads of a caller the budget or the store refuses.
const limiter = new RequestLimiter({ perClient: 10, perInstance: 60 });
const NO_STORE = { "Cache-Control": "no-store" } as const;

type ProbeOutcome = { probe: NonNullable<DecisionStatus["probe"]> } | { refusal: Refusal; asked: boolean };
let recent: { route: string; at: number; outcome: Promise<ProbeOutcome> } | null = null;

async function runProbe(): Promise<ProbeOutcome> {
  const signal = AbortSignal.timeout(PROBE_TIMEOUT_MS);
  const budget = await decisionBudget.check();
  if (budget.refusal) return { refusal: budget.refusal, asked: false };
  const [refusal, probe] = await Promise.all([decisionBudget.addTo(budget, { calls: 1 }), probeDecisionProvider(signal)]);
  return refusal ? { refusal, asked: true } : { probe };
}

async function cachedProbe(status: DecisionStatus): Promise<ProbeOutcome> {
  // The id itself, which the status does not give for every model.
  const route = `${status.via}:${getDecisionProvider()?.model}`;
  const now = Date.now();
  if (!recent || recent.route !== route || now - recent.at >= PROBE_CACHE_MS) recent = { route, at: now, outcome: runProbe() };
  const mine = recent;
  const outcome = await mine.outcome;
  // Refused before the model was asked: nothing was paid, so the next request checks again.
  if ("refusal" in outcome && !outcome.asked && recent === mine) recent = null;
  return outcome;
}

export async function GET(request: Request) {
  const status = describeDecisionProvider();
  const asked = new URL(request.url).searchParams.get("probe");
  if (asked !== "1" && asked !== "true") return NextResponse.json(status, { headers: NO_STORE });

  const refused = refuseForeignOrigin(request) ?? limiter.refuse(request);
  const outcome = refused ? { refusal: refused } : status.configured ? await cachedProbe(status) : { probe: await probeDecisionProvider(AbortSignal.timeout(PROBE_TIMEOUT_MS)) };
  if ("refusal" in outcome) {
    const { status: code, error, retryAfterSeconds } = outcome.refusal;
    return NextResponse.json({ error, retryAfterSeconds }, { status: code, headers: { ...NO_STORE, ...(retryAfterSeconds ? { "Retry-After": String(retryAfterSeconds) } : {}) } });
  }
  return NextResponse.json({ ...status, probe: outcome.probe }, { headers: NO_STORE });
}
