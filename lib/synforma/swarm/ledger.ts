/**
 * The accounting of the carved budgets: steps, model calls and tokens.
 *
 * What an agent has left is never stored. It is worked out from the tree by one function, so it cannot drift:
 * its budget, less what it spent itself, less what its children took and did not bring back.
 */
import type { AgentBudget } from "./types";

export const CARVED = ["steps", "modelCalls", "tokens"] as const;
export type Dimension = (typeof CARVED)[number];
export type Carved = Record<Dimension, number>;

export interface Account {
  budget: Carved;
  /** What this agent spent itself. */
  spent: Carved;
  /** What went back to the parent; null until the agent has ended. */
  returned: Carved | null;
  children: Account[];
}

/** A number the swarm can count with: whole, not negative, and exact. */
export function isCount(value: unknown): value is number {
  return Number.isSafeInteger(value) && (value as number) >= 0;
}

/** `amount * part / whole`, rounded down, 0 when `whole` is 0. Done in whole numbers: 49 * (1 / 49) is not 1. */
export function share(amount: number, part: number, whole: number): number {
  if (whole === 0) return 0;
  return Number((BigInt(amount) * BigInt(part)) / BigInt(whole));
}

export function carvedOf(pick: (d: Dimension) => number): Carved {
  return { steps: pick("steps"), modelCalls: pick("modelCalls"), tokens: pick("tokens") };
}

/** What a child costs its parent: all of its budget while it lives, and what it did not bring back afterwards. */
function cost(child: Account, d: Dimension): number {
  return child.budget[d] - (child.returned ? child.returned[d] : 0);
}

export function left(account: Account, d: Dimension): number {
  if (account.returned) return 0;
  return account.children.reduce((rest, child) => rest - cost(child, d), account.budget[d] - account.spent[d]);
}

/** Ends an account: what is left goes back. Only once, and only when every child has ended. */
export function settleAccount(account: Account): void {
  account.returned = carvedOf((d) => left(account, d));
}

/** What a child would get for what was asked, or null when the parent's rest does not cover it. */
export function carve(rest: Carved, asked: Partial<AgentBudget> | undefined): Carved | null {
  const steps = asked?.steps;
  if (!isCount(steps) || steps > rest.steps) return null;
  const child = carvedOf((d) => asked?.[d] ?? share(rest[d], steps, rest.steps));
  // null is not "not given": only undefined is.
  if (CARVED.some((d) => asked?.[d] === null || !isCount(child[d]) || child[d] > rest[d])) return null;
  return child;
}

/**
 * Checks the whole tree and says what is wrong with it; an empty list is a sound tree. For the tests, which call it
 * after every event: nobody is below zero, nobody ended before a child, and at every moment the root's budget is
 * exactly what all agents spent plus what the living ones have left (plus what the root handed back at its end).
 */
export function auditLedger(root: Account): string[] {
  const wrong: string[] = [];
  const all: Account[] = [];
  const visit = (a: Account) => {
    all.push(a);
    if (a.returned && a.children.some((c) => !c.returned)) wrong.push("an account was closed before a child's");
    a.children.forEach(visit);
  };
  visit(root);
  for (const d of CARVED) {
    if (all.some((a) => !isCount(left(a, d)) || !isCount(a.spent[d]) || (a.returned && !isCount(a.returned[d])))) wrong.push(`${d}: an amount is not a count`);
    const total = all.reduce((sum, a) => sum + a.spent[d] + left(a, d), root.returned?.[d] ?? 0);
    if (total !== root.budget[d]) wrong.push(`${d}: ${total} accounted for, ${root.budget[d]} given`);
  }
  return wrong;
}
