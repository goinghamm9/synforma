/**
 * What discovery found in the five practice applications, recorded from the built application in a browser.
 *
 * Each file holds the states as `explore` returned them for the application's first interface version, without a decision
 * model. The browser's clock was set to 4 January 2027, 09:00 UTC, because the applications date some records relative to today.
 * Two things were changed afterwards: `capturedAt` is 0, and the elements have no `rect`. No planner reads either.
 *
 * The files do not follow the applications: after a change under app/sandbox or to the explorer they show the old state
 * until they are recorded again (/dev/engine?target=<id>, `__synforma.discover(undefined, undefined, { noDecider: true })`,
 * then `__synforma.states`).
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import type { DiscoveredState } from "../../lib/synforma/engine/explorer";

export const DISCOVERED_TARGETS = ["crm", "billing", "data", "erp", "assistant"] as const;
export type DiscoveredTargetId = (typeof DISCOVERED_TARGETS)[number];

export interface DiscoveredFixture {
  target: DiscoveredTargetId;
  appName: string;
  /** Relative to the site, as the application has it. */
  startUrl: string;
  /** The target's default objective on the day of the recording. */
  objective: string;
  states: DiscoveredState[];
}

/** Read from disk on every call, so a caller may change what it gets. */
export function loadDiscovered(id: DiscoveredTargetId): DiscoveredFixture {
  return JSON.parse(readFileSync(path.join(__dirname, "discovered", `${id}.json`), "utf8")) as DiscoveredFixture;
}
