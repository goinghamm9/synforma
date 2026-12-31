/**
 * Waiting for guests. Each guest is asked once, at the same time as the others, and has until the deadline. What it does
 * with that (answer, throw, stay silent, answer late, answer twice) ends as its own outcome: `gather` always resolves,
 * at the deadline at the latest, and never rejects.
 */

export interface Guest<T> {
  ask(signal: AbortSignal): unknown;
  /** Turns the answer into plain data when it arrives, so nothing the guest keeps a hold of can change it afterwards. */
  read(answer: unknown): T;
}

export type Outcome<T> = { state: "answered"; value: T; latencyMs: number } | { state: "threw"; latencyMs: number } | { state: "late" };

/** The longest delay setTimeout takes; a longer one would fire at once. */
const MAX_TIMER_MS = 2 ** 31 - 1;

/** Outcomes in the order of the guests, whatever order they answered in. */
export function gather<T>(guests: Guest<T>[], deadlineMs: number, now: () => number): Promise<{ outcomes: Outcome<T>[]; waitedMs: number }> {
  if (!guests.length) return Promise.resolve({ outcomes: [], waitedMs: 0 });
  return new Promise((resolve) => {
    const since = now();
    const settled = new Map<number, Outcome<T>>();
    const controllers = guests.map(() => new AbortController());
    let over = false;
    let timer: ReturnType<typeof setTimeout> | undefined;

    const finish = (waitedMs: number) => {
      over = true;
      clearTimeout(timer);
      resolve({ outcomes: guests.map((_, i) => settled.get(i) ?? { state: "late" }), waitedMs });
      controllers.forEach((c, i) => {
        if (!settled.has(i)) c.abort();
      });
    };
    const settle = (i: number, outcome: (latencyMs: number) => Outcome<T>) => {
      if (over) return;
      const elapsed = Math.max(0, now() - since);
      // The clock decides, not the timer: a timer can fire late, and an answer after the deadline changes nothing.
      if (elapsed > deadlineMs) return finish(deadlineMs);
      settled.set(i, outcome(elapsed));
      if (settled.size === guests.length) finish(elapsed);
    };

    guests.forEach((guest, i) => {
      new Promise<unknown>((take) => take(guest.ask(controllers[i].signal))).then(
        (answer) =>
          settle(i, (latencyMs) => {
            try {
              return { state: "answered", value: guest.read(answer), latencyMs };
            } catch {
              return { state: "threw", latencyMs };
            }
          }),
        () => settle(i, (latencyMs) => ({ state: "threw", latencyMs })),
      );
    });
    timer = setTimeout(() => {
      if (!over) finish(deadlineMs);
    }, Math.min(deadlineMs, MAX_TIMER_MS));
  });
}
