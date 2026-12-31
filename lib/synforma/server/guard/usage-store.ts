import { z } from "zod";

/** What one budget has used on one UTC day. */
const DailyUsageSchema = z.object({
  calls: z.number().nonnegative(),
  tokens: z.number().nonnegative(),
  /** True once any part of `tokens` was estimated because the provider reported no count. */
  estimated: z.boolean(),
});
export type DailyUsage = z.infer<typeof DailyUsageSchema>;

export const NO_USAGE: DailyUsage = { calls: 0, tokens: 0, estimated: false };

/**
 * Where the daily totals live. Keys are "<budget>/<YYYY-MM-DD>". Read and write are separate calls: there is no
 * atomic increment (budget.ts says what that means). A call gives up when `signal` fires.
 */
export interface UsageStore {
  readonly name: string;
  read(key: string, signal: AbortSignal): Promise<DailyUsage | null>;
  write(key: string, usage: DailyUsage, signal: AbortSignal): Promise<void>;
}

/** One process only. Right for local development, CI and a single container; it forgets everything at a restart. */
export class MemoryUsageStore implements UsageStore {
  readonly name = "memory";
  private readonly records = new Map<string, DailyUsage>();

  async read(key: string) {
    return this.records.get(key) ?? null;
  }

  async write(key: string, usage: DailyUsage) {
    // Earlier days of the same budget are never read again.
    const prefix = key.slice(0, key.lastIndexOf("/") + 1);
    for (const k of this.records.keys()) if (k.startsWith(prefix) && k < key) this.records.delete(k);
    this.records.set(key, usage);
  }
}

/** Netlify Blobs: one small JSON record per budget and day, shared by every instance and deploy of the site. */
export class NetlifyBlobsUsageStore implements UsageStore {
  readonly name = "netlify-blobs";

  private async open(signal: AbortSignal) {
    // Imported here only, so that no other host loads the package. Opened per call: the host may renew the credentials.
    const { getStore } = await import("@netlify/blobs");
    return getStore({
      name: "synforma-usage",
      consistency: "strong",
      // The client retries on its own for many seconds. Tied to the signal, a write that was given up on cannot
      // arrive later and overwrite a newer total.
      fetch: (input, init) => fetch(input, { ...init, signal, cache: "no-store" }),
    });
  }

  async read(key: string, signal: AbortSignal) {
    const record: unknown = await (await this.open(signal)).get(key, { type: "json" });
    return record === null ? null : DailyUsageSchema.parse(record);
  }

  async write(key: string, usage: DailyUsage, signal: AbortSignal) {
    await (await this.open(signal)).setJSON(key, usage);
  }
}

/** The bundler may give each route its own copy of this module; the process still needs one set of totals. */
const shared = globalThis as typeof globalThis & { __synformaUsageMemory?: MemoryUsageStore; netlifyBlobsContext?: unknown };
const blobs = new NetlifyBlobsUsageStore();

/** SYNFORMA_USAGE_STORE = memory | netlify-blobs. Anything else, or nothing: Blobs where the host provides them, else memory. */
export function getUsageStore(): UsageStore {
  const chosen = (process.env.SYNFORMA_USAGE_STORE ?? "").trim().toLowerCase();
  const blobsAvailable = Boolean(shared.netlifyBlobsContext || process.env.NETLIFY_BLOBS_CONTEXT);
  if (chosen === "netlify-blobs" || (chosen !== "memory" && blobsAvailable)) return blobs;
  return (shared.__synformaUsageMemory ??= new MemoryUsageStore());
}
