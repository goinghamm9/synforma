/** What agents found. The first value for a key stays; a different one is kept beside it as a conflict. */
import type { ObserveAnswer, SwarmConflict, SwarmObservation } from "./types";

const MAX_KEY = 200;
const MAX_VALUE = 2_000;

export class Board {
  private readonly entries = new Map<string, SwarmObservation & { others: Set<string> }>();
  private readonly found: SwarmConflict[] = [];

  /** `isNew` is true for the first conflict between this key and this value. */
  add(agentId: string, key: unknown, value: unknown, at: number): { answer: ObserveAnswer; isNew: boolean } {
    if (typeof key !== "string" || typeof value !== "string" || key.length > MAX_KEY || value.length > MAX_VALUE) return { answer: "refused", isNew: false };
    const entry = this.entries.get(key);
    if (!entry) {
      this.entries.set(key, { key, value, agents: [agentId], others: new Set() });
      return { answer: "first", isNew: false };
    }
    if (entry.value === value) {
      if (!entry.agents.includes(agentId)) entry.agents.push(agentId);
      return { answer: "same", isNew: false };
    }
    if (entry.others.has(value)) return { answer: "conflict", isNew: false };
    entry.others.add(value);
    this.found.push({ key, first: { agentId: entry.agents[0], value: entry.value }, second: { agentId, value }, at });
    return { answer: "conflict", isNew: true };
  }

  observations(): SwarmObservation[] {
    return [...this.entries.values()].map(({ key, value, agents }) => ({ key, value, agents: [...agents] }));
  }

  conflicts(): SwarmConflict[] {
    return this.found.map((c) => ({ ...c, first: { ...c.first }, second: { ...c.second } }));
  }
}
