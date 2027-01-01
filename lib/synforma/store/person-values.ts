import { judgmentFieldsOn } from "../engine/choices";
import { decidedValues, holdsChoice, personKeysOf, PersonValues, routineContext, namesField } from "../engine/judgment";
import type { LedgerEntry, PageModel, Program, Requirement, Run, Workflow } from "../types";

/**
 * The values of a person that may not be stored outside the ledger, one filter per program. It lives in memory only. The
 * runs add to it what the person decides, the store applies it to every event, signal, audit entry and approval it takes,
 * so that no caller has to remember it. After a reload it starts from what the browser still knows: the decided entries
 * of the ledger and of the program's work context.
 */
const filters = new Map<string, PersonValues>();

interface Known {
  programs: Record<string, Program>;
  runs: Record<string, Run>;
  ledger: LedgerEntry[];
}

/** The keys of the work context with which a person answered a judgment field. */
export function decidedKeys(program: Program, entries: LedgerEntry[]): string[] {
  const written = personKeysOf(program);
  if (!program.context || !written.length) return [];
  const requirements = program.parsed?.requirements ?? [];
  const judgment = new Set(requirements.filter((r) => r.judgment).map((r) => r.id));
  const planned = (program.workflow?.steps ?? []).flatMap((s) => s.actions).filter((a) => judgment.has(/^\{\{req:(\w+)/.exec(a.value ?? "")?.[1] ?? "")).map((a) => a.targetName);
  const decided = entries.filter((e) => e.decidedBy === "person").flatMap((e) => [e.action.targetName, e.action.liveName]);
  const fields = [...planned, ...decided].filter((n): n is string => Boolean(n));
  const kept = routineContext(program.context, requirements, (key) => fields.some((name) => namesField(key, name)));
  return written.filter((k) => !(k in kept));
}

/** The filter of a run's program. A run nobody stored has one of its own. */
export function valuesOf(s: Known, of: { programId?: string; runId?: string }): PersonValues {
  const id = of.programId ?? s.runs[of.runId ?? ""]?.programId ?? of.runId ?? "";
  const known = filters.get(id);
  // What the program says itself was there before any answer.
  const own = (values: PersonValues): PersonValues => {
    const p = s.programs[id];
    if (p) values.keep([...(p.parsed?.requirements ?? []).map((r) => r.text), ...(p.workflow?.steps ?? []).flatMap((st) => [st.title, ...st.actions.filter((a) => a.kind === "type" || a.kind === "select" || a.kind === "check").map((a) => a.targetName)])]);
    return values;
  };
  if (known) return own(known);
  const entries = s.ledger.filter((e) => e.programId === id);
  const values = decidedValues(entries);
  const program = s.programs[id];
  if (program) for (const key of decidedKeys(program, entries)) values.add(key, program.context![key]);
  filters.set(id, values);
  return own(values);
}

/** After a reset, an import or a deletion the filters start again from what is stored. */
export const forgetValues = (programId?: string): void => void (programId ? filters.delete(programId) : filters.clear());

/**
 * Adds what the judgment fields on a screen hold: what a person entered there themselves is theirs from the moment it
 * stands there. To be called for every screen the person is on, because an application often complains on a later one.
 */
export function noteJudgmentValues(values: PersonValues, page: PageModel, requirements: Requirement[], workflow?: Workflow): void {
  for (const f of judgmentFieldsOn(page, requirements, workflow)) if (f.value && f.checked === undefined && (!f.options || holdsChoice(f))) values.typed(f.name, f.value);
}
