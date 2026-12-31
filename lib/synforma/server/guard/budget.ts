import type { Refusal } from "./types";
import { getUsageStore, NO_USAGE, type DailyUsage, type UsageStore } from "./usage-store";

/**
 * Daily budget per UTC day, held in the usage store so that it applies across instances.
 *
 * The totals are read, added to and written back; that is not atomic. A burst can pass the limit by the calls that
 * are in flight when it is reached, and two instances that write at the same moment can lose one of the two
 * additions, so under parallel load the total can run low. One instance writes one total at a time, always its latest,
 * so its own writes cannot overtake each other; the exception is a write given up on after STORE_TIMEOUT_MS that the
 * server had already received, which can put back a lower total until this instance's next write. The budget bounds a
 * day's cost, it does not meter it: the hard cap is the spend limit set at the provider.
 *
 * When the store does not answer, the request is refused (503) rather than let through uncounted: the client then
 * uses its rule-based planner or its lexical rules.
 */

/** Longest wait for one step of store work: the read before a provider call, or the update after it. */
export const STORE_TIMEOUT_MS = 1_500;

/** Undefined: no limit of that kind. */
export interface BudgetLimits {
  calls?: number;
  tokens?: number;
}

/** What a call used. */
export interface Spent {
  calls: number;
  tokens?: number;
  estimated?: boolean;
}

export type BudgetCheck = { refusal: Refusal } | { refusal: null; key: string; usage: DailyUsage };

/** A whole number from the environment; "off" removes the limit, anything unreadable means the default. 0 refuses every call. */
export function limitFromEnv(name: string, fallback: number): number | undefined {
  const value = (process.env[name] ?? "").trim().toLowerCase();
  if (value === "off") return undefined;
  const n = Number(value);
  return /^\d+$/.test(value) && Number.isSafeInteger(n) ? n : fallback;
}

export function secondsToMidnightUTC(now: number): number {
  const d = new Date(now);
  return Math.max(1, Math.ceil((Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + 1) - now) / 1000));
}

/** Tokens of one provider call: the vendor's counts, and 4 characters per token for a side it did not report. */
export function tokensSpent(usage: { inputTokens?: number; outputTokens?: number } | undefined, promptChars: number, answerChars: number): { tokens: number; estimated: boolean } {
  const input = usage?.inputTokens;
  const output = usage?.outputTokens;
  return {
    tokens: (input ?? Math.ceil(promptChars / 4)) + (output ?? Math.ceil(answerChars / 4)),
    estimated: input === undefined || output === undefined,
  };
}

const highest = (a: DailyUsage, b: DailyUsage): DailyUsage => ({ calls: Math.max(a.calls, b.calls), tokens: Math.max(a.tokens, b.tokens), estimated: a.estimated || b.estimated });

/** One day's totals in one store, as this instance knows them. */
interface Day {
  /** The highest total this instance has seen or written, so that its own parallel calls do not overwrite each other. */
  usage: DailyUsage;
  /** The write under way, settled when it ends; a write that waits for it, shared by every addition made meanwhile. */
  writing?: Promise<void>;
  waiting?: Promise<void>;
}

export class DailyBudget {
  /** By store and key. Two at most: around midnight UTC a call that started yesterday is still being counted. */
  private readonly days = new Map<string, Day>();

  constructor(
    /** "planner" or "decision": part of the store key and of the error text. */
    private readonly name: string,
    /** Read on every request, so that a changed variable needs no new instance of this class. */
    private readonly limits: () => BudgetLimits,
    private readonly store: () => UsageStore = getUsageStore,
    private readonly timeoutMs = STORE_TIMEOUT_MS,
  ) {}

  /** Before a provider call: today's totals, or the reason the call must not be made. */
  async check(now = Date.now()): Promise<BudgetCheck> {
    const limits = this.limits();
    const key = `${this.name}/${new Date(now).toISOString().slice(0, 10)}`;
    if (limits.calls === undefined && limits.tokens === undefined) return { refusal: null, key, usage: NO_USAGE };
    const read = await this.attempt("read", (store, signal) => this.current(store, key, signal));
    if (!read.ok) return { refusal: read.refusal };
    const usage = read.value;
    if ((limits.calls !== undefined && usage.calls >= limits.calls) || (limits.tokens !== undefined && usage.tokens >= limits.tokens)) {
      return { refusal: { status: 429, error: `daily ${this.name} budget reached`, retryAfterSeconds: secondsToMidnightUTC(now) } };
    }
    return { refusal: null, key, usage };
  }

  /** After a call that took seconds: read the totals again and add. Null when they were stored. */
  async add(spent: Spent, now = Date.now()): Promise<Refusal | null> {
    const key = `${this.name}/${new Date(now).toISOString().slice(0, 10)}`;
    return this.save(key, spent, (store, signal) => this.current(store, key, signal));
  }

  /** Add to the totals `check` has just read: one store call less, for a route that is asked many times a minute. */
  async addTo(check: { key: string; usage: DailyUsage }, spent: Spent): Promise<Refusal | null> {
    return this.save(check.key, spent, async () => check.usage);
  }

  private async save(key: string, spent: Spent, totals: (store: UsageStore, signal: AbortSignal) => Promise<DailyUsage>): Promise<Refusal | null> {
    const limits = this.limits();
    if (limits.calls === undefined && limits.tokens === undefined) return null;
    const written = await this.attempt("update", async (store, signal) => {
      const read = await totals(store, signal);
      // No await between here and the second merge, so that two calls ending together both count.
      const before = this.merge(store, key, read);
      const after = { calls: before.calls + spent.calls, tokens: before.tokens + (spent.tokens ?? 0), estimated: before.estimated || (spent.estimated ?? false) };
      this.merge(store, key, after);
      await this.write(store, key);
    });
    return written.ok ? null : written.refusal;
  }

  /**
   * Store the day's latest total, after any write that is under way: a slow earlier write must not land after a later
   * one. Additions made while one waits go out with it, so a burst costs two writes and not one behind the other.
   */
  private write(store: UsageStore, key: string): Promise<void> {
    const day = this.day(store, key);
    if (day.waiting) return day.waiting;
    const send = async () => {
      const controller = new AbortController();
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        // Its own deadline: a write that hangs must not hold up the next one for good.
        await Promise.race([store.write(key, day.usage, controller.signal), this.timeout(controller, (t) => (timer = t))]);
      } finally {
        clearTimeout(timer);
      }
    };
    const start = () => {
      day.waiting = undefined;
      const writing = send().finally(() => {
        if (day.writing === writing) day.writing = undefined;
      });
      day.writing = writing;
      return writing;
    };
    if (!day.writing) return start();
    day.waiting = day.writing.then(start, start);
    return day.waiting;
  }

  /** Rejects and aborts after `timeoutMs`. */
  private timeout(controller: AbortController, started: (timer: ReturnType<typeof setTimeout>) => void): Promise<never> {
    return new Promise((_, reject) => {
      started(
        setTimeout(() => {
          controller.abort();
          reject(Object.assign(new Error("timed out"), { name: "TimeoutError" }));
        }, this.timeoutMs),
      );
    });
  }

  private async current(store: UsageStore, key: string, signal: AbortSignal): Promise<DailyUsage> {
    return this.merge(store, key, (await store.read(key, signal)) ?? NO_USAGE);
  }

  private day(store: UsageStore, key: string): Day {
    const id = `${store.name}:${key}`;
    let day = this.days.get(id);
    if (!day) {
      day = { usage: NO_USAGE };
      this.days.set(id, day);
      if (this.days.size > 2) this.days.delete(this.days.keys().next().value as string);
    }
    return day;
  }

  private merge(store: UsageStore, key: string, usage: DailyUsage): DailyUsage {
    const day = this.day(store, key);
    day.usage = highest(day.usage, usage);
    return day.usage;
  }

  private async attempt<T>(what: "read" | "update", work: (store: UsageStore, signal: AbortSignal) => Promise<T>): Promise<{ ok: true; value: T } | { ok: false; refusal: Refusal }> {
    const store = this.store();
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return { ok: true, value: await Promise.race([work(store, controller.signal), this.timeout(controller, (t) => (timer = t))]) };
    } catch (e) {
      // The error's name only: a message can carry a signed address.
      console.error(`[synforma] usage store "${store.name}" failed to ${what} the ${this.name} budget: ${e instanceof Error ? e.name : "unknown error"}`);
      return { ok: false, refusal: { status: 503, error: "usage store unavailable" } };
    } finally {
      clearTimeout(timer);
    }
  }
}
