import { onNetlify } from "./host";
import type { Refusal } from "./types";

/**
 * Rate limits in this process's memory: one sliding window per client and one for the whole instance. A serverless
 * host runs several instances, each with its own windows, so these smooth bursts; the daily budget (budget.ts) is
 * the limit that holds across instances.
 */

const WINDOW_MS = 60_000;
/** Tracked clients per route. At the bound the least recently seen one is forgotten, so memory cannot grow without limit. */
const MAX_CLIENTS = 2_000;
/** Longer than any address; a longer value is somebody's invention and must not become a large key. */
const MAX_KEY_LENGTH = 64;

/** Requests whose address nobody vouches for share one window. */
const UNKNOWN_CLIENT = "unknown";

/** Which header the host in front of this process writes the client's address into. */
function addressHeader(): string {
  // Netlify sets this one itself and removes a caller's own. No other host does, so elsewhere it is anybody's word.
  if (onNetlify()) return "x-nf-client-connection-ip";
  return (process.env.SYNFORMA_CLIENT_IP_HEADER ?? "").trim() || "x-forwarded-for";
}

/**
 * The client's address, from the one header the host vouches for: Netlify's own on Netlify, else the header named by
 * SYNFORMA_CLIENT_IP_HEADER, else x-forwarded-for. Of a list the last entry counts, because a proxy appends the address
 * it saw and what comes before it can be the caller's invention. No other header is tried when that one is missing.
 *
 * Where no proxy stands in front, x-forwarded-for is the caller's own; behind two proxies its last entry is the inner
 * proxy, and everyone shares one window until the variable names a better header.
 */
export function clientKey(headers: Headers): string {
  const name = addressHeader();
  // A name that is not a header name would make Headers.get throw.
  const address = /^[\w-]+$/.test(name) ? headers.get(name)?.split(",").at(-1)?.trim() : undefined;
  return address ? address.slice(0, MAX_KEY_LENGTH) : UNKNOWN_CLIENT;
}

export class SlidingWindow {
  /** In order of last use, oldest first. */
  private readonly hits = new Map<string, number[]>();

  constructor(
    private readonly limit: number,
    private readonly windowMs = WINDOW_MS,
    private readonly maxKeys = MAX_CLIENTS,
  ) {}

  /** Count one request. Returns 0 when it is allowed, else the seconds until the next one would be. */
  take(key: string, now: number): number {
    const times = (this.hits.get(key) ?? []).filter((t) => now - t < this.windowMs);
    const allowed = times.length < this.limit;
    if (allowed) times.push(now);
    this.hits.delete(key);
    this.hits.set(key, times);
    if (this.hits.size > this.maxKeys) this.hits.delete(this.hits.keys().next().value as string);
    return allowed ? 0 : Math.max(1, Math.ceil((this.windowMs - (now - times[0])) / 1000));
  }

  get trackedKeys(): number {
    return this.hits.size;
  }
}

export class RequestLimiter {
  private readonly clients: SlidingWindow;
  private readonly instance: SlidingWindow;

  /** Requests per minute. */
  constructor(limits: { perClient: number; perInstance: number }) {
    this.clients = new SlidingWindow(limits.perClient);
    this.instance = new SlidingWindow(limits.perInstance);
  }

  /** The client's window comes first, so a client over its own limit does not use up everyone's. */
  refuse(request: Request, now = Date.now()): Refusal | null {
    const retryAfterSeconds = this.clients.take(clientKey(request.headers), now) || this.instance.take("all", now);
    return retryAfterSeconds ? { status: 429, error: "rate limit exceeded", retryAfterSeconds } : null;
  }
}
