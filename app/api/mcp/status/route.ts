import { NextResponse } from "next/server";
import { configuredTokens } from "@/lib/synforma/server/mcp/auth";

/** GET /api/mcp/status → { configured }: whether the agent endpoint is on. Nothing else, and never a token. */

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET() {
  return NextResponse.json({ configured: configuredTokens().length > 0 }, { headers: { "Cache-Control": "no-store" } });
}
