import { refuseForeignOrigin, RequestLimiter } from "@/lib/synforma/server/guard";
import { configuredTokens, isAuthorized } from "@/lib/synforma/server/mcp/auth";
import { mcpHandler } from "@/lib/synforma/server/mcp/handler";

/**
 * POST /api/mcp — the Model Context Protocol endpoint for agents that run elsewhere (docs/OPERATIONS.md, "Agent
 * connections"). Three tools that answer by fixed rules; none calls a model, reads the store or fetches an address.
 *
 * Checks run in this order:
 *   404  no token of 32 characters or more is configured: the endpoint is off
 *   403  an Origin header that is neither this site's nor an allowed one; no Origin is normal for a program
 *   429  rate limit (per client, and per process), before the token so that guessing is limited too
 *   401  no valid bearer token
 *   then the protocol's own: 405 for GET and DELETE, 415, 413, 400
 */

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

// Per minute. An agent checks a few actions at a time; an office behind one address shares the client window.
const limiter = new RequestLimiter({ perClient: 240, perInstance: 600 });

const refuse = (status: number, body: Record<string, unknown>, headers?: Record<string, string>) => Response.json(body, { status, headers: { "Cache-Control": "no-store", ...headers } });

async function serve(request: Request): Promise<Response> {
  if (!configuredTokens().length) return refuse(404, { error: "not found" });
  const foreign = request.headers.has("origin") ? refuseForeignOrigin(request) : null;
  if (foreign) return refuse(foreign.status, { error: foreign.error });
  const limited = limiter.refuse(request);
  if (limited) return refuse(limited.status, { error: limited.error, retryAfterSeconds: limited.retryAfterSeconds }, { "Retry-After": String(limited.retryAfterSeconds) });
  if (!isAuthorized(request)) return refuse(401, { jsonrpc: "2.0", id: null, error: { code: -32000, message: "unauthorized" } }, { "WWW-Authenticate": 'Bearer realm="synforma"' });

  const response = await mcpHandler.fetch(request);
  if (!response.headers.has("cache-control")) response.headers.set("Cache-Control", "no-store");
  return response;
}

export { serve as DELETE, serve as GET, serve as POST };
