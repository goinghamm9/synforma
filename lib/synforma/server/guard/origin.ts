import type { Refusal } from "./types";

/**
 * Same-origin check for the routes that spend money on a model.
 *
 * It stops other websites from using a visitor's browser against these routes, and casual tools that send no
 * browser headers. It is NOT authentication: any script can forge Sec-Fetch-Site and Origin. The rate limits and
 * the daily budget are what bound a caller who does.
 */

const first = (header: string | null) => header?.split(",")[0].trim() || undefined;

/** The origin the client addressed: behind a proxy the request URL names the internal host, the forwarded headers the public one. */
function requestOrigin(request: Request): string | null {
  const url = new URL(request.url);
  const proto = first(request.headers.get("x-forwarded-proto")) ?? url.protocol.replace(/:$/, "");
  const host = first(request.headers.get("x-forwarded-host")) ?? first(request.headers.get("host")) ?? url.host;
  return normalizeOrigin(`${proto}://${host}`);
}

/** The serialized origin, or null for anything that has none ("null", "*", a custom scheme). */
function normalizeOrigin(value: string): string | null {
  try {
    const { origin } = new URL(value);
    return origin === "null" ? null : origin;
  } catch {
    return null;
  }
}

function allowedOrigins(): string[] {
  return (process.env.SYNFORMA_ALLOWED_ORIGINS ?? "").split(",").flatMap((o) => normalizeOrigin(o.trim()) ?? []);
}

/** Null when the request may proceed. The refusal never repeats the caller's Origin, and no CORS header is ever set. */
export function refuseForeignOrigin(request: Request): Refusal | null {
  if (request.headers.get("sec-fetch-site") === "same-origin") return null;
  const origin = request.headers.get("origin");
  if (origin && (origin === requestOrigin(request) || allowedOrigins().includes(origin))) return null;
  return { status: 403, error: "request origin not allowed" };
}
