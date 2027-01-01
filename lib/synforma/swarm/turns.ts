/**
 * The two things agents take turns with: frames and lanes. A scope asks with a Want, and later leaves with the same
 * Want, whether it was still waiting or already had its turn. Both queues are served in the order of asking.
 */
import { attempt, handled } from "./guard";
import type { FrameProvider } from "./types";

export interface Want<T> {
  /** Its turn has come. Only marks it: no code of a task runs inside this call. */
  grant(value: T): void;
  /** There will be no turn. */
  refuse(error: unknown): void;
}

export interface Source<T> {
  /** True when the want has to queue. */
  ask(want: Want<T>): boolean;
  /** Stops waiting, or ends the turn. `clean` is false when the task may still be using what it had. */
  leave(want: Want<T>, clean: boolean): void;
}

export class Lanes {
  /** Per lane, those who asked and have not left. The first one is inside. */
  private readonly lines = new Map<unknown, Want<void>[]>();

  lane(name: unknown): Source<void> {
    return {
      ask: (want) => {
        const line = this.lines.get(name) ?? [];
        this.lines.set(name, line);
        line.push(want);
        if (line.length === 1) want.grant();
        return line.length > 1;
      },
      leave: (want) => {
        const line = this.lines.get(name) ?? [];
        const at = line.indexOf(want);
        if (at < 0) return;
        line.splice(at, 1);
        if (line.length === 0) this.lines.delete(name);
        else if (at === 0) line[0].grant();
      },
    };
  }
}

export class FramePool<F> implements Source<F> {
  private readonly queue: Want<F>[] = [];
  private readonly held = new Map<Want<F>, F>();
  private readonly idle: F[] = [];
  /** One entry per call of create that has not settled: the want it was started for. */
  private readonly making = new Set<Want<F>>();
  private made = 0;
  private closed = false;

  constructor(
    private readonly provider: FrameProvider<F>,
    private readonly size: number,
    /** Runs a change as one operation, so that no listener is called in the middle of it. */
    private readonly atomic: <T>(fn: () => T) => T,
  ) {}

  ask(want: Want<F>): boolean {
    this.queue.push(want);
    this.serve();
    return this.queue.includes(want) && !this.making.has(want);
  }

  leave(want: Want<F>, clean: boolean): void {
    this.unqueue(want);
    if (this.held.has(want)) {
      const frame = this.held.get(want) as F;
      this.held.delete(want);
      if (clean) this.idle.push(frame);
      else this.dispose(frame);
    }
    this.serve();
  }

  /** The run is over. A frame that is still being made is disposed of when it arrives. */
  close(): void {
    this.closed = true;
    for (const frame of this.idle.splice(0)) this.dispose(frame);
  }

  /** Whatever frame is free goes to whoever asked first; one is made for each who waits, while there is room. */
  private serve(): void {
    while (this.idle.length > 0 && this.queue.length > 0) {
      const frame = this.idle.shift() as F;
      const want = this.queue.shift()!;
      this.held.set(want, frame);
      want.grant(frame);
    }
    while (!this.closed && this.held.size + this.idle.length + this.making.size < this.size) {
      const want = this.queue.find((w) => !this.making.has(w));
      if (!want) return;
      this.make(want);
    }
  }

  private make(want: Want<F>): void {
    this.making.add(want);
    const index = this.made++;
    attempt(() => this.provider.create(index)).then(
      (frame) =>
        this.atomic(() => {
          this.making.delete(want);
          if (this.closed) return this.dispose(frame);
          this.idle.push(frame);
          this.serve();
        }),
      (error) =>
        this.atomic(() => {
          this.making.delete(want);
          // Its asker may be gone, or have been given another frame in the meantime: then nobody is told.
          if (this.unqueue(want)) want.refuse(error);
          this.serve();
        }),
    );
  }

  private unqueue(want: Want<F>): boolean {
    const at = this.queue.indexOf(want);
    if (at >= 0) this.queue.splice(at, 1);
    return at >= 0;
  }

  /** Not waited for: a dispose that never settles must not hold anybody up. */
  private dispose(frame: F): void {
    handled(attempt(() => this.provider.dispose(frame)));
  }
}
