/** When an agent should split its work: a pure rule, so that it can be read, tested and shown. */
import { isCount, isRole, shareOf } from "./guard";
import type { AgentBudget, AgentRole, SwarmLimits } from "./types";
import { ROLE_PROFILES } from "./types";

export interface WorkItem { key: string; estimateSteps: number }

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
  /** One of the fixed sentences. */
  why: string;
}

const estimateOf = (items: WorkItem[]): number => items.reduce((sum, i) => sum + i.estimateSteps, 0);
/** Half as much again as the estimate, rounded up. */
const stepsFor = (items: WorkItem[]): number => Math.ceil(estimateOf(items) * 1.5);

export function planHandoff(input: HandoffInput): HandoffPlan {
  const { items, remaining, depth, role, limits, agents, minStepsPerAgent = 20 } = input;
  for (const i of items) if (!isCount(i.estimateSteps)) throw new RangeError("estimateSteps must be a whole number of at least 0");
  if (!isCount(minStepsPerAgent)) throw new RangeError("minStepsPerAgent must be a whole number of at least 0");

  const keepAll = (why: string): HandoffPlan => ({ keep: [...items], give: [], backlog: [], why });
  if (items.length < 2) return keepAll("nothing to split");
  if (!isRole(role) || !ROLE_PROFILES[role].spawn) return keepAll("this role does not spawn");
  if (depth + 1 > limits.maxDepth) return keepAll("depth limit");
  if (agents >= limits.maxAgents) return keepAll("agent limit");

  const groups: WorkItem[][] = [];
  let open: WorkItem[] = [];
  for (const item of items.slice(1)) {
    open.push(item);
    if (estimateOf(open) < minStepsPerAgent) continue;
    groups.push(open);
    open = [];
  }
  if (groups.length === 0) return keepAll("nothing worth an agent of its own");
  groups[groups.length - 1].push(...open);

  const keep = [items[0]];
  const give: HandoffPlan["give"] = [];
  const backlog: WorkItem[] = [];
  let stepsLeft = remaining.steps;
  let refusal: string | undefined;
  for (const group of groups) {
    const steps = stepsFor(group);
    const noSlot = agents + give.length >= limits.maxAgents || give.length >= limits.concurrency;
    const fits = stepsLeft - steps >= stepsFor(keep);
    if (noSlot || !fits) {
      refusal ??= noSlot ? "agent limit" : "no budget for a split";
      backlog.push(...group);
      continue;
    }
    stepsLeft -= steps;
    give.push({
      items: group,
      budget: {
        steps,
        modelCalls: shareOf(remaining.modelCalls, steps, remaining.steps),
        tokens: shareOf(remaining.tokens, steps, remaining.steps),
        wallClockMs: remaining.wallClockMs,
      },
    });
  }
  return { keep, give, backlog, why: give.length > 0 ? "split" : refusal! };
}
