import { refuseForeignOrigin, RequestLimiter } from "@/lib/synforma/server/guard";
import { SlidingWindow } from "@/lib/synforma/server/guard/rate-limit";
import { configuredTokens, isAuthorized } from "@/lib/synforma/server/mcp/auth";
import { handleMcp } from "@/lib/synforma/server/mcp/handler";

/**
 * POST /api/mcp — the Model Context Protocol endpoint for agents that run elsewhere (docs/OPERATIONS.md, "Agent
 * connections"). Three tools that answer by fixed rules; none calls a model, reads the store or fetches an address.
 *
 * Checks run in this order:
 *   404  no token of 32 characters or more is configured: the endpoint is off
 *   403  an Origin header that is neither this site's nor an allowed one; no Origin is normal for a program
 *   429  rate limit per client, before the token so that guessing is limited too, then per process: requests with a
 *        valid token and requests without one are counted apart, so that strangers cannot use up the holders' share
 *   401  no valid bearer token
 *   then the protocol's own: 405 for every method but POST, 415, 413, 400 (a batch included)
 */

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

// Per minute. An agent checks a few actions at a time; an office behind one address shares the client window.
const PER_CLIENT = 240;
const PER_INSTANCE = 600;
const clients = new RequestLimiter({ perClient: PER_CLIENT, perInstance: Infinity });
const instance = { holders: new SlidingWindow(PER_INSTANCE), strangers: new SlidingWindow(PER_INSTANCE) };

const refuse = (status: number, body: Record<string, unknown>, headers?: Record<string, string>) => Response.json(body, { status, headers: { "Cache-Control": "no-store", ...headers } });

/** An Origin that is present is compared itself; Sec-Fetch-Site does not vouch for it here, as no page of ours calls this. */
function foreignOrigin(request: Request) {
  if (!request.headers.has("origin")) return null;
  const headers = new Headers(request.headers);
  headers.delete("sec-fetch-site");
  return refuseForeignOrigin(new Request(request.url, { headers }));
}

async function serve(request: Request): Promise<Response> {
  if (!configuredTokens().length) return refuse(404, { error: "not found" });
  const foreign = foreignOrigin(request);
  if (foreign) return refuse(foreign.status, { error: foreign.error });
  const authorized = isAuthorized(request);
  const retryAfterSeconds = clients.refuse(request)?.retryAfterSeconds ?? instance[authorized ? "holders" : "strangers"].take("all", Date.now());
  if (retryAfterSeconds) return refuse(429, { error: "rate limit exceeded", retryAfterSeconds }, { "Retry-After": String(retryAfterSeconds) });
  if (!authorized) return refuse(401, { jsonrpc: "2.0", id: null, error: { code: -32000, message: "unauthorized" } }, { "WWW-Authenticate": 'Bearer realm="synforma"' });

  const response = await handleMcp(request);
  if (!response.headers.has("cache-control")) response.headers.set("Cache-Control", "no-store");
  return response;
}

export { serve as DELETE, serve as GET, serve as OPTIONS, serve as PATCH, serve as POST, serve as PUT };
