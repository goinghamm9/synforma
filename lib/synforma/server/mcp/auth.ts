import { createHash, timingSafeEqual } from "node:crypto";

/**
 * The bearer token of POST /api/mcp. SYNFORMA_MCP_TOKEN holds one token, or several separated by commas while one is
 * being replaced. No token, no endpoint: the route answers 404. Neither a token nor an Authorization header is ever
 * logged or returned.
 */

/** A shorter value is ignored, so a guessable one cannot open the endpoint. */
export const MIN_TOKEN_LENGTH = 32;

/** What a header can carry after "Bearer ": one with a space inside would switch the endpoint on for nobody. */
const SENDABLE = /^[\x21-\x7e]+$/;

/** Read on every call, so a changed variable counts at once where the host allows that. */
export function configuredTokens(): string[] {
  return (process.env.SYNFORMA_MCP_TOKEN ?? "").split(",").map((t) => t.trim()).filter((t) => t.length >= MIN_TOKEN_LENGTH && SENDABLE.test(t));
}

const digest = (value: string) => createHash("sha256").update(value).digest();

/** Compares digests, which have one length whatever was sent, and goes through every token whether or not one matched. */
export function isAuthorized(request: Request): boolean {
  const sent = /^bearer +(\S+)$/i.exec(request.headers.get("authorization") ?? "")?.[1];
  if (!sent) return false;
  const sentDigest = digest(sent);
  let matched = false;
  for (const token of configuredTokens()) matched = timingSafeEqual(sentDigest, digest(token)) || matched;
  return matched;
}
