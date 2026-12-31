import type { PlannerRequest } from "../planner/protocol";

/** The planner's jobs. The server can give each one its own model (./server/routing.ts). Safe to import in the browser. */
export type PlannerTask = PlannerRequest["task"];

export const PLANNER_JOBS: readonly { id: PlannerTask; label: string; purpose: string }[] = [
  { id: "parseObjective", label: "Read an objective", purpose: "Turns the objective text into requirements, a target behavior and a definition of success." },
  { id: "mapFields", label: "Map requirements to fields", purpose: "Matches each requirement to a field the application showed, and says how each step should be supported." },
  { id: "diagnose", label: "Name a barrier", purpose: "Says which barrier the observed signals point to when a person is slowed down on a step." },
  { id: "composeAssistance", label: "Phrase assistance", purpose: "Writes the short text of a prompt for a step, using the technique already chosen." },
];
