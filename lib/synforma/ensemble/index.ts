/**
 * The planning ensemble: several readers side by side for the two jobs that decide what a run does, reading the
 * objective and mapping requirements to fields.
 *
 *  - A member is one reader: the rules, the rules reading names only or options only, a model, the decision model.
 *  - A position is a field as the table compares it (../planner/positions.ts).
 *  - An item is one question of the table with every member's answer. Where the counted answers agree, the answer is used.
 *  - Where they differ the item is a dispute: nothing is chosen, a person rules, and the rules' own plan stands until then.
 *  - The destination is where a plan ends. Readers that lead to different forms make a dispute of their own, and the form a
 *    person rules for is the one that all else in the mapping job is held to.
 *
 * Each job runs through the same stages, one file each, and ./planner.ts only wires them:
 *
 *   gather     ./budget.ts says who is asked, ./gather.ts asks them. The only place that waits for anybody.
 *   normalise  ./replies.ts reads a reply; ./readers.ts says what each member answers, as positions.
 *   decide     ./objective.ts for the first job (./align.ts says which texts are the same), ./decide.ts for one mapping item,
 *              ./destination.ts for where the plan ends.
 *   apply      ./apply.ts: what is wanted, one position at a time, and step modes. ../planner/plan-guard.ts lists all that a
 *              plan does and holds what a move may change to a closed list, here as for the single-model planner.
 *   report     ./report.ts
 *
 * A mapping job keeps what it gathered, so that `replan` can go through the last three stages again with other rulings,
 * asking nobody. The other two jobs of a planner go to a delegate.
 *
 * The application builds one with `createPlanner("ensemble", …)` in ../planner, which hands it the call that reaches the server.
 */
export { EnsemblePlanner } from "./planner";
export { DEFAULT_ENSEMBLE_BUDGET } from "./budget";
export { wordsForEnds } from "./destination";
export { destinationOf, endingWords, endsPlainly, isPlainEnd } from "./end";
export { acceptsOf, expectationId, proposedList, shown, wordedAsJudgment, type ProposedList } from "./objective";
export { positionLabel, positionOf } from "./positions";
export type {
  Dispute,
  EnsembleBudget,
  EnsembleItem,
  EnsembleJob,
  EnsembleOptions,
  EnsembleReport,
  ItemAnswer,
  ItemOutcome,
  MemberCall,
  MemberReason,
  MemberReply,
  MemberReport,
  MemberStatus,
  Ruling,
} from "./types";
