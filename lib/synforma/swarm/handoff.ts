/** When an agent splits its work. A pure function of its input; the numbered rules are those of the brief. */
import { CARVED, isCount, share } from "./ledger";
import { ROLE_PROFILES, type AgentBudget, type AgentRole, type SwarmLimits } from "./types";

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
  /** One of the fixed sentences. */
  why: string;
}

const DEFAULT_MIN_STEPS = 20;

const estimateOf = (items: WorkItem[]) => items.reduce((sum, item) => sum + item.estimateSteps, 0);
/** Half as much again as estimated, rounded up. Half of a count is exact; 1.5 times a very large one is not. */
const stepsFor = (items: WorkItem[]) => estimateOf(items) + Math.ceil(estimateOf(items) / 2);

/** Rule 1: the reasons to keep everything, in the order they are checked. */
const KEEP_ALL: readonly { why: string; applies: (input: HandoffInput) => boolean }[] = [
  { why: "nothing to split", applies: (i) => i.items.length < 2 },
  { why: "this role does not spawn", applies: (i) => !(Object.hasOwn(ROLE_PROFILES, i.role) && ROLE_PROFILES[i.role].spawn) },
  { why: "depth limit", applies: (i) => i.depth + 1 > i.limits.maxDepth },
  { why: "agent limit", applies: (i) => i.agents >= i.limits.maxAgents },
];

/** Rule 2: groups in order, each closed once it is worth an agent; `rest` is a last group with none before it. */
function group(items: WorkItem[], min: number): { groups: WorkItem[][]; rest: WorkItem[] } {
  const groups: WorkItem[][] = [];
  let open: WorkItem[] = [];
  let sum = 0;
  for (const item of items) {
    open.push(item);
    sum += item.estimateSteps;
    if (sum >= min) {
      groups.push(open);
      open = [];
      sum = 0;
    }
  }
  const last = groups.pop();
  if (!last) return { groups, rest: open };
  groups.push([...last, ...open]);
  return { groups, rest: [] };
}

export function planHandoff(input: HandoffInput): HandoffPlan {
  const { remaining, limits, agents, depth, minStepsPerAgent = DEFAULT_MIN_STEPS } = input;
  const items = input.items.map((item) => ({ ...item }));
  const count = (name: string, value: unknown) => {
    if (!isCount(value)) throw new RangeError(`${name} must be a whole number of at least 0`);
  };
  for (const item of items) count("an estimate", item.estimateSteps);
  for (const d of [...CARVED, "wallClockMs"] as const) count(`remaining.${d}`, remaining[d]);
  count("depth", depth);
  count("agents", agents);
  count("minStepsPerAgent", minStepsPerAgent);
  const keepAll = KEEP_ALL.find((rule) => rule.applies(input));
  if (keepAll) return { keep: items, give: [], backlog: [], why: keepAll.why };

  const { groups, rest } = group(items.slice(1), minStepsPerAgent);
  const keep = [items[0], ...rest];
  const reserve = stepsFor(keep);
  const give: HandoffPlan["give"] = [];
  let backlog: WorkItem[] = [];
  let stepsLeft = remaining.steps;

  // Rules 3 and 4. Every group is looked at, so a small one may still fit after a large one did not.
  for (const items of groups) {
    const steps = stepsFor(items);
    const slot = agents + give.length < limits.maxAgents && give.length < limits.concurrency;
    const fits = stepsLeft - steps >= reserve;
    if (slot && fits) {
      stepsLeft -= steps;
      give.push({
        items,
        budget: {
          steps,
          modelCalls: share(remaining.modelCalls, steps, remaining.steps),
          tokens: share(remaining.tokens, steps, remaining.steps),
          wallClockMs: remaining.wallClockMs,
        },
      });
    } else {
      backlog = [...backlog, ...items];
    }
  }
  // Rule 1 left a slot for the first group, so when nothing was given the budget was the reason.
  const whyNot = groups.length ? "no budget for a split" : "nothing worth an agent of its own";
  return { keep, give, backlog, why: give.length ? "split" : whyNot };
}
