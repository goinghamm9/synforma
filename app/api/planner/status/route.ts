import { NextResponse } from "next/server";
import { describePlanner } from "@/lib/synforma/planner/server";

/**
 * GET /api/planner/status → { configured, provider, model?, jobs, models, ensemble? }
 * `jobs` says which model does each planner task, `models` lists the models there are, `ensemble` those that take part in
 * the planning ensemble (absent without one); every entry in the three is again { configured, provider, model? } and nothing else. Keys, addresses and the reason a job has no model stay on the server.
 */

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET() {
  return NextResponse.json(describePlanner(), { headers: { "Cache-Control": "no-store" } });
}
