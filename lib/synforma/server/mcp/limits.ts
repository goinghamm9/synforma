import { clientKey, SlidingWindow } from "../guard/rate-limit";

/**
 * The rate limits of POST /api/mcp, in this process's memory. Requests with a valid token and requests without one are
 * counted apart at both levels, per client and in all, so nobody without a token can use up a holder's share, whatever
 * address they come from or claim to. A wrong token counts as none, so guessing is limited like everything else.
 */

const PER_CLIENT = 240;
const PER_INSTANCE = 600;

const windows = () => ({ perClient: new SlidingWindow(PER_CLIENT), all: new SlidingWindow(PER_INSTANCE) });

export class CallerLimits {
  private readonly holders = windows();
  private readonly strangers = windows();

  /** Count one request. Returns 0 when it is allowed, else the seconds until the next one would be. */
  take(headers: Headers, authorized: boolean, now = Date.now()): number {
    const { perClient, all } = authorized ? this.holders : this.strangers;
    // The client's window comes first, so a client over its own limit does not use up everyone's.
    return perClient.take(clientKey(headers), now) || all.take("all", now);
  }
}
