import { REMOTE_DEADLINE_MS } from "../planner/deadlines";
import { plannerKindOf, type ModelStatus } from "../planner/protocol";
import type { EnsembleBudget, MemberReason, MemberStatus } from "./types";

/** Who may be asked, and for how long. Decided before a job's calls go out, in member order. */

export const DEFAULT_ENSEMBLE_BUDGET: EnsembleBudget = {
  maxMembers: 5,
  maxRounds: 1,
  maxDepth: 1,
  maxCalls: 10,
  maxTokens: 60_000,
  maxWallClockMs: 2 * REMOTE_DEADLINE_MS + 4_000,
};

/** The defaults with single values replaced. Throws on a value that is no limit. */
export function budgetWith(override: Partial<EnsembleBudget> | undefined): EnsembleBudget {
  const limit = { ...DEFAULT_ENSEMBLE_BUDGET };
  for (const key of Object.keys(limit) as (keyof EnsembleBudget)[]) {
    const value = override?.[key];
    if (value === undefined) continue;
    if (!Number.isInteger(value) || value < 0) throw new RangeError(`budget.${key} must be a whole number, zero or more`);
    if ((key === "maxRounds" || key === "maxDepth") && value !== 1) throw new RangeError(`budget.${key} can only be 1`);
    limit[key] = value;
  }
  return limit;
}

export interface ModelMember {
  id: string;
  provider: string;
  /** Its id, when the status gives one. */
  model?: string;
  /** Its place in the list the server names, from 1. A request names it by that. */
  place: number;
}

/**
 * The models that are members: configured, not the rules under another name, each id once. One whose name the status does not
 * give is told from the others by its place.
 */
export function modelMembers(models: readonly ModelStatus[]): ModelMember[] {
  const members = new Map<string, ModelMember>();
  models.forEach(({ configured, provider, model }, i) => {
    if (!configured || plannerKindOf(provider) === "heuristic") return;
    const place = i + 1;
    const id = model ? `model:${provider}/${model}` : `model:${provider}#${place}`;
    if (!members.has(id)) members.set(id, { id, provider, ...(model && { model }), place });
  });
  return [...members.values()];
}

/** What both jobs have used so far. */
export interface Usage {
  calls: number;
  tokens: number;
  /** The same for each model. What one reports about itself counts against its own share only. */
  tokensBy: Map<string, number>;
  waitedMs: number;
  /** Calls to the decision model. */
  decisions: number;
}

export interface Roll {
  asked: ModelMember[];
  refused: { member: ModelMember; status: MemberStatus; reason: MemberReason }[];
}

/**
 * Splits the models into those asked for a job and those that are not, each with the reason. The tokens are shared out evenly
 * among those that could be asked, so a model that used up its share is not asked again and costs no other its turn.
 */
export function callRoll(members: readonly ModelMember[], limit: EnsembleBudget, used: Usage, leftToRules: boolean): Roll {
  const roll: Roll = { asked: [], refused: [] };
  const share = limit.maxTokens / Math.max(1, Math.min(members.length, limit.maxMembers, limit.maxCalls - used.calls));
  members.forEach((member, i) => {
    const drop = (reason: MemberReason) => roll.refused.push({ member, status: "dropped", reason });
    if (leftToRules) roll.refused.push({ member, status: "not_asked", reason: "job left to the rules" });
    else if (i >= limit.maxMembers) drop("budget: members");
    // By its place in the roll, so that the reason is the same whether or not another limit keeps those before it out.
    else if (used.calls + i >= limit.maxCalls) drop("budget: calls");
    else if ((used.tokensBy.get(member.id) ?? 0) >= share) drop("budget: tokens");
    else if (used.waitedMs >= limit.maxWallClockMs) drop("budget: time");
    else roll.asked.push(member);
  });
  return roll;
}

/** How long a job may wait: one call's deadline, or what is left of the whole. */
export function jobDeadline(callDeadlineMs: number, limit: EnsembleBudget, used: Usage): number {
  return Math.min(callDeadlineMs, Math.max(0, limit.maxWallClockMs - used.waitedMs));
}
