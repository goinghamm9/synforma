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

/**
 * The client's address as the host reports it. Netlify sets its own header; elsewhere the first hop of
 * x-forwarded-for is used, which a caller can invent when no proxy overwrites it. Such a caller escapes the
 * per-client window but not the instance's window or the daily budget.
 */
export function clientKey(headers: Headers): string {
  const address = headers.get("x-nf-client-connection-ip")?.trim() || headers.get("x-forwarded-for")?.split(",")[0].trim();
  return address ? address.slice(0, MAX_KEY_LENGTH) : "unknown";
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
