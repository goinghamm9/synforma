/**
 * Asking and waiting. Whatever a task does, `gather` settles: at the latest when the timer of the deadline fires.
 */

/** A longer delay overflows the timer, which then fires at once. */
const MAX_TIMER_MS = 2 ** 31 - 1;

export type Task<T> = (signal: AbortSignal) => T | Promise<T>;
export type Settled<T> = { state: "done"; value: T; elapsedMs: number } | { state: "threw"; elapsedMs: number } | { state: "late"; elapsedMs: number };

/**
 * Starts every task at once and waits for all of them, or until `deadlineMs` have gone by. What has not settled by then
 * is "late": its signal is aborted, and what it does later is seen by nobody. Results are in the order of the tasks.
 */
export function gather<T>(tasks: Task<T>[], deadlineMs: number, now: () => number): Promise<{ results: Settled<T>[]; waitedMs: number }> {
  return new Promise((resolve) => {
    if (!tasks.length) return resolve({ results: [], waitedMs: 0 });
    const startedAt = now();
    const elapsed = () => Math.max(0, now() - startedAt) || 0;
    const results = new Array<Settled<T> | undefined>(tasks.length).fill(undefined);
    const controllers = tasks.map(() => new AbortController());
    let open = tasks.length;
    let over = false;

    const finish = (waitedMs: number) => {
      over = true;
      clearTimeout(timer);
      const final = results.map((r): Settled<T> => r ?? { state: "late", elapsedMs: waitedMs });
      resolve({ results: final, waitedMs });
      results.forEach((r, i) => !r && controllers[i].abort());
    };
    const timer = setTimeout(() => !over && finish(deadlineMs), Math.min(deadlineMs, MAX_TIMER_MS));
    const settle = (i: number, outcome: { state: "done"; value: T } | { state: "threw" }) => {
      if (over) return;
      const elapsedMs = elapsed();
      // The clock is past the deadline although the timer has not fired yet: a busy or sleeping machine.
      if (elapsedMs > deadlineMs) return finish(deadlineMs);
      results[i] = { ...outcome, elapsedMs };
      open -= 1;
      if (!open) finish(elapsedMs);
    };

    tasks.forEach((task, i) => {
      // The executor turns a throw into a rejection, and calls the task before this function returns.
      new Promise<T>((done) => done(task(controllers[i].signal))).then(
        (value) => settle(i, { state: "done", value }),
        () => settle(i, { state: "threw" }),
      );
    });
  });
}
