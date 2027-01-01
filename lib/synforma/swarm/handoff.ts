/** When an agent should split its work: a pure function, so that the rule can be read, tested and shown. */
import { ROLE_PROFILES, type AgentBudget, type AgentRole, type SwarmLimits } from "./types";
import { isRole, isWhole, share } from "./values";

export interface WorkItem {
  key: string;
  estimateSteps: number;
}

export interface HandoffInput {
  /** In the order they are to be done. */
  items: WorkItem[];
  remaining: AgentBudget;
  depth: number;
  role: AgentRole;
  limits: SwarmLimits;
  /** Agents in the run so far, the root included. */
  agents: number;
  /** The smallest estimate worth an agent of its own. Default 20. */
  minStepsPerAgent?: number;
}

export interface HandoffPlan {
  keep: WorkItem[];
  give: { items: WorkItem[]; budget: AgentBudget }[];
  /** Work that could not be handed out now. The agent does it itself later, or asks again. */
  backlog: WorkItem[];
  /** One of the fixed sentences below. */
  why: string;
}

const total = (items: WorkItem[]): number => items.reduce((sum, item) => sum + item.estimateSteps, 0);
/** The steps set aside for some work: its estimates times 1.5, rounded up. */
const stepsFor = (items: WorkItem[]): number => Math.ceil((total(items) * 3) / 2);

export function planHandoff(input: HandoffInput): HandoffPlan {
  const { items, remaining, limits } = input;
  for (const item of items) {
    if (!isWhole(item.estimateSteps)) throw new RangeError("an estimate must be a whole number of at least 0");
  }

  // 1. Reasons to keep everything.
  const keepAll = (why: string): HandoffPlan => ({ keep: [...items], give: [], backlog: [], why });
  if (items.length < 2) return keepAll("nothing to split");
  if (!isRole(input.role) || !ROLE_PROFILES[input.role].spawn) return keepAll("this role does not spawn");
  if (input.depth + 1 > limits.maxDepth) return keepAll("depth limit");
  if (input.agents >= limits.maxAgents) return keepAll("agent limit");

  // 2. The first item stays; the others are grouped in order.
  const least = input.minStepsPerAgent ?? 20;
  const keep = [items[0]];
  const groups: WorkItem[][] = [];
  let open: WorkItem[] = [];
  let sum = 0;
  for (const item of items.slice(1)) {
    open.push(item);
    sum += item.estimateSteps;
    if (sum >= least) {
      groups.push(open);
      open = [];
      sum = 0;
    }
  }
  if (groups.length > 0) groups[groups.length - 1].push(...open);
  else keep.push(...open);

  // 3. and 4. Each group is given or goes to the backlog. A later, smaller group may fit where an earlier one did not.
  const give: HandoffPlan["give"] = [];
  const backlog: WorkItem[] = [];
  let free = remaining.steps - stepsFor(keep);
  let firstReason = "nothing worth an agent of its own";
  groups.forEach((group, i) => {
    const steps = stepsFor(group);
    const noSlot = give.length >= limits.maxAgents - input.agents || give.length >= limits.concurrency;
    if (noSlot || steps > free) {
      if (i === 0) firstReason = noSlot ? "agent limit" : "no budget for a split";
      backlog.push(...group);
      return;
    }
    free -= steps;
    give.push({
      items: group,
      budget: {
        steps,
        modelCalls: share(remaining.modelCalls, steps, remaining.steps),
        tokens: share(remaining.tokens, steps, remaining.steps),
        wallClockMs: remaining.wallClockMs,
      },
    });
  });

  // 5.
  return { keep, give, backlog, why: give.length > 0 ? "split" : firstReason };
}
