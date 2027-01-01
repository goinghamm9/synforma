/** One run of a swarm: checks the limits, starts the root scope, and gives out copies of what the scopes say. */
import { Board } from "./board";
import { cut, isCount, isRole } from "./guard";
import { Journal } from "./journal";
import { AgentScope, MAX_TEXT, readBudget, readSpec } from "./scope";
import type { Shared } from "./scope";
import { FramePool, Lanes } from "./turns";
import { DEFAULT_SWARM_LIMITS } from "./types";
import type { AgentBudget, AgentOutcome, AgentSpec, SwarmLimits, SwarmObservation, SwarmOptions, SwarmRecord, Timers } from "./types";

const DIMENSIONS = ["steps", "modelCalls", "tokens", "wallClockMs"] as const satisfies readonly (keyof AgentBudget)[];

const realTimers: Timers = {
  set: (fn, ms) => setTimeout(fn, ms),
  clear: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
};

function numberOf(name: string, given: unknown, fallback: number, least: number): number {
  const value = given === undefined ? fallback : given;
  if (!isCount(value) || value < least) throw new RangeError(`${name} must be a whole number of at least ${least}`);
  return value;
}

/** The fallback with single values replaced. wallClockMs is at least 1, the others at least 0. */
function budgetOf(given: Partial<Record<keyof AgentBudget, unknown>>, fallback: AgentBudget): AgentBudget {
  const budget = { ...fallback };
  for (const d of DIMENSIONS) budget[d] = numberOf(`budget.${d}`, given[d], fallback[d], d === "wallClockMs" ? 1 : 0);
  return budget;
}

function limitsOf(given: SwarmOptions["limits"] = {}): SwarmLimits {
  const base = DEFAULT_SWARM_LIMITS;
  return {
    concurrency: numberOf("concurrency", given.concurrency, base.concurrency, 1),
    maxAgents: numberOf("maxAgents", given.maxAgents, base.maxAgents, 1),
    maxDepth: numberOf("maxDepth", given.maxDepth, base.maxDepth, 0),
    budget: budgetOf(given.budget ?? {}, base.budget),
    graceMs: numberOf("graceMs", given.graceMs, base.graceMs, 0),
  };
}

export class Swarm<F = unknown> {
  private readonly shared: Shared<F>;
  private readonly createdAt: number;
  private root: AgentScope<F> | null = null;

  constructor(options: SwarmOptions<F>) {
    const { id, frames, timers = realTimers, now = Date.now, onEvent, onRecord } = options;
    const limits = limitsOf(options.limits);
    const journal = new Journal(id, now, () => this.record(), onEvent, onRecord);
    this.createdAt = now();
    this.shared = {
      swarmId: id,
      limits,
      now,
      timers,
      journal,
      board: new Board(),
      lanes: new Lanes(),
      frames: frames ? new FramePool(frames, limits.concurrency, journal.atomic) : null,
      agents: 0,
      refusals: [],
    };
  }

  /** Once. A second call rejects with a RangeError, and so does a root without a known role or a sound budget. */
  async run<R>(root: Omit<AgentSpec<R>, "budget"> & { budget?: Partial<AgentBudget> }): Promise<{ outcome: AgentOutcome<R>; record: SwarmRecord }> {
    if (this.root) throw new RangeError("a swarm runs once");
    const { limits, journal } = this.shared;
    const spec = readSpec(root);
    const { role } = spec;
    if (!isRole(role)) throw new RangeError("the root needs one of the known roles");
    // The limits are the most the root can have: what run is given can only lower them.
    const budget = budgetOf(readBudget(spec.budget) ?? {}, limits.budget);
    for (const d of DIMENSIONS) budget[d] = Math.min(budget[d], limits.budget[d]);
    const scope = journal.atomic(() => {
      this.root = new AgentScope<F>(this.shared, null, "a0", role, spec, budget);
      journal.changed();
      return this.root;
    });
    await scope.whenEnded;
    return { outcome: scope.outcome() as AgentOutcome<R>, record: this.record() };
  }

  /** That agent and all its descendants, or everything. Before the run there is nothing to cancel. */
  cancel(reason: string, agentId?: string): void {
    const scope = agentId === undefined ? this.root : this.root?.find(agentId);
    scope?.cancel(cut(reason, MAX_TEXT));
  }

  record(): SwarmRecord {
    const { swarmId, limits, board, refusals } = this.shared;
    const root = this.root;
    return {
      id: swarmId,
      limits: { ...limits, budget: { ...limits.budget } },
      startedAt: root?.startedAt ?? this.createdAt,
      ...(root?.endedAt === undefined ? {} : { endedAt: root.endedAt }),
      agents: root?.tree().map((s) => s.record()) ?? [],
      conflicts: board.conflicts(),
      refusals: refusals.map((r) => ({ ...r })),
      ...(root?.cause === undefined ? {} : { cancelled: root.cause }),
    };
  }

  observations(): SwarmObservation[] {
    return this.shared.board.observations();
  }
}
