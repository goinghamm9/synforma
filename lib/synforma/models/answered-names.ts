/**
 * The names that models answered under, as this browser has seen them. The status names a model only when its id is one the
 * code ships (./server/registry.ts); every other model is a provider and a place. Once an endpoint has answered, the answer
 * carries the name it was served under, and from then on that name stands beside the place. It is shown and decides nothing:
 * no request and no comparison uses it, and the next answer from the same place replaces it.
 */

const KEY = "synforma-model-names-v1";
const MAX_NAMES = 50;
/** The same bound as a record's (../planner/protocol.ts). */
const MAX_LENGTH = 120;

/** A model in the status: a reader by its place in the list of readers, or the one that does a job. */
export interface ModelPlace {
  provider: string;
  place?: number;
  job?: string;
}
const keyOf = ({ provider, place, job }: ModelPlace): string | undefined => (place !== undefined ? `${provider}#${place}` : job !== undefined ? `${provider}@${job}` : undefined);

let names: Map<string, string> | undefined;

function known(): Map<string, string> {
  if (names) return names;
  names = new Map();
  try {
    const stored: unknown = JSON.parse(globalThis.localStorage?.getItem(KEY) ?? "{}");
    for (const [key, name] of Object.entries(stored && typeof stored === "object" ? stored : {})) if (typeof name === "string" && name && name.length <= MAX_LENGTH && names.size < MAX_NAMES) names.set(key, name);
  } catch {
    // Storage is unavailable or holds something else: names are learned again.
  }
  return names;
}

/** The name this model answered under last; undefined when none is known. */
export function answeredName(model: ModelPlace): string | undefined {
  const key = keyOf(model);
  return key === undefined ? undefined : known().get(key);
}

/** An answer came from this model, under this name or under none. */
export function rememberName(model: ModelPlace, name: unknown): void {
  const key = keyOf(model);
  if (key === undefined) return;
  const all = known();
  all.delete(key);
  if (typeof name === "string" && name && name.length <= MAX_LENGTH) all.set(key, name);
  if (all.size > MAX_NAMES) all.delete(all.keys().next().value!);
  try {
    globalThis.localStorage?.setItem(KEY, JSON.stringify(Object.fromEntries(all)));
  } catch {
    // It holds for this page.
  }
}

/** For a page that starts over, and for checks. */
export function forgetNames(): void {
  names = new Map();
  try {
    globalThis.localStorage?.removeItem(KEY);
  } catch {
    // Nothing was stored.
  }
}
