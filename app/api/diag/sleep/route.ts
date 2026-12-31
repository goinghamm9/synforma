import { NextResponse } from "next/server";
import { refuseForeignOrigin } from "@/lib/synforma/server/guard";

/**
 * TEMPORARY, removed before this pull request is ready: measures how long the host lets a route run.
 * GET /api/diag/sleep?ms=15000 waits that long (70 s at most) and answers { asked, waited }.
 * The planner route gives up after 8 s because serverless hosts cut long requests; this shows where the cut really is.
 */

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(request: Request) {
  const refusal = refuseForeignOrigin(request);
  if (refusal) return NextResponse.json({ error: refusal.error }, { status: refusal.status });
  const asked = Math.max(0, Math.min(70_000, Number(new URL(request.url).searchParams.get("ms")) || 0));
  const started = Date.now();
  await new Promise((resolve) => setTimeout(resolve, asked));
  return NextResponse.json({ asked, waited: Date.now() - started }, { headers: { "Cache-Control": "no-store" } });
}
