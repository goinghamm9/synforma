import { DEFAULT_ENSEMBLE_BUDGET, modelMembers, type ModelMember } from "../ensemble/budget";
import type { PlannerStatus } from "../planner/protocol";
import { answeredName, type ModelPlace } from "./answered-names";
import type { PlannerTask } from "./jobs";

/** The two jobs that several readers do side by side. The other two stay with the model their route names. */
export const READER_JOBS = ["parseObjective", "mapFields"] as const satisfies readonly PlannerTask[];

/** Every model the server names as a reader, in its order. */
export const participantsOf = (status: PlannerStatus | null | undefined): ModelMember[] => modelMembers(status?.ensemble ?? []);

/** The models that several readers would ask for this job: none when the server leaves the job to the rules. */
export function askedFor(status: PlannerStatus | null | undefined, job: PlannerTask): ModelMember[] {
  const open = (READER_JOBS as readonly PlannerTask[]).includes(job) && status?.jobs?.[job]?.configured !== false;
  return open ? participantsOf(status).slice(0, DEFAULT_ENSEMBLE_BUDGET.maxMembers) : [];
}

/** What a page calls a model beside its provider: the id the status gives, or the name it has answered under, or its place in the list. */
export const modelWord = ({ model, ...at }: ModelPlace & { model?: string }): string | undefined => model ?? answeredName(at) ?? (at.place === undefined ? undefined : `model ${at.place}`);

/** "local · org/small", as a reader is named in a report; "local · model 2" while nobody knows the name of the second in the list. */
export const modelName = (m: ModelPlace & { model?: string }): string => [m.provider, modelWord(m)].filter(Boolean).join(" · ");
