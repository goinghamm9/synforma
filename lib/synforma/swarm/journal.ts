/**
 * Numbers the events and tells the listeners, in order and never in the middle of a change: a listener that calls
 * cancel finds every budget, queue and agent in a finished state, and what its call causes is told after it returned.
 */
import { attempt, cut, handled } from "./guard";
import type { AgentEvent, AgentEventKind, SwarmRecord } from "./types";

const MAX_LABEL = 120;

export class Journal {
  private seq = 0;
  private depth = 0;
  private telling = false;
  private readonly untold: (() => unknown)[] = [];

  constructor(
    private readonly swarmId: string,
    private readonly now: () => number,
    private readonly snapshot: () => SwarmRecord,
    private readonly onEvent?: (e: AgentEvent) => void,
    private readonly onRecord?: (r: SwarmRecord) => void,
  ) {}

  /** Runs one change of state. The listeners hear of it when the outermost change is complete. */
  readonly atomic = <T>(fn: () => T): T => {
    this.depth += 1;
    try {
      return fn();
    } finally {
      this.depth -= 1;
      if (this.depth === 0) this.tell();
    }
  };

  event(agent: { id: string; parentId: string | null }, kind: AgentEventKind, detail: Pick<AgentEvent, "label" | "ok" | "durationMs" | "data"> = {}): void {
    const e: AgentEvent = { seq: ++this.seq, swarmId: this.swarmId, agentId: agent.id, parentId: agent.parentId, t: this.now(), kind };
    if (detail.label !== undefined) e.label = cut(detail.label, MAX_LABEL);
    if (detail.ok !== undefined) e.ok = detail.ok;
    if (detail.durationMs !== undefined) e.durationMs = detail.durationMs;
    if (detail.data !== undefined) e.data = detail.data;
    if (this.onEvent) this.untold.push(() => this.onEvent?.(e));
  }

  /** An agent was spawned or has ended. The copy is made now, so it shows the run as it was at that point. */
  changed(): void {
    if (!this.onRecord) return;
    const copy = this.snapshot();
    this.untold.push(() => this.onRecord?.(copy));
  }

  private tell(): void {
    if (this.telling) return;
    this.telling = true;
    // Whatever a listener throws, now or from a promise, is its own matter.
    for (let next = this.untold.shift(); next; next = this.untold.shift()) handled(attempt(next));
    this.telling = false;
  }
}
