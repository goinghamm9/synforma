/**
 * The planning ensemble: several readers side by side for the two jobs that decide what a run does, reading the
 * objective and mapping requirements to fields.
 *
 *  - A member is one reader: the rules, the rules reading names only or options only, a model, the decision model.
 *  - A position is a field as the table compares it (./positions.ts).
 *  - An item is one question of the table with every member's answer. Where the counted answers agree, the answer is used.
 *  - Where they differ the item is a dispute: nothing is chosen, a person rules, and the rules' own plan stands until then.
 *
 * Each job runs through the same stages, one file each, and ./planner.ts only wires them:
 *
 *   gather     ./budget.ts says who is asked, ./gather.ts asks them. The only place that waits for anybody.
 *   normalise  ./replies.ts reads a reply; ./readers.ts says what each member answers, as positions.
 *   decide     ./objective.ts for the first job (./align.ts says which texts are the same), ./decide.ts for one mapping item.
 *   apply      ./apply.ts: what is wanted, one position at a time, the rules it must keep to, and step modes. ./changes.ts
 *              lists all that a plan does and holds what a move may change to a closed list.
 *   report     ./report.ts
 *
 * Nothing in the application imports this yet.
 */
export { EnsemblePlanner } from "./planner";
export { DEFAULT_ENSEMBLE_BUDGET } from "./budget";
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
