import { judgmentFieldsOn } from "../engine/choices";
import { decidedValues, holds, holdsChoice, personEntries, personKeysOf, PersonValues } from "../engine/judgment";
import { generalizeRoute } from "../interaction/snapshot";
import type { LedgerEntry, PageModel, Program, Requirement, Run, Workflow } from "../types";

/**
 * The values of a person that may not be stored outside the ledger, one filter per program. It lives in memory only. The
 * runs add to it what the person decides, the store applies it to every event, signal, audit entry and approval it takes,
 * so that no caller has to remember it. After a reload it starts from what the browser still knows: the decided entries
 * of the ledger and what the person wrote in the program's work context.
 */
const filters = new Map<string, PersonValues>();

interface Known {
  programs: Record<string, Program>;
  runs: Record<string, Run>;
  ledger: LedgerEntry[];
}

/** What a person wrote in the program's work context, whatever field it is for. */
export const writtenEntries = (program: Program): Record<string, string> => personEntries(program.context ?? {}, personKeysOf(program));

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
  const values = decidedValues(s.ledger.filter((e) => e.programId === id));
  const program = s.programs[id];
  if (program) for (const [key, value] of Object.entries(writtenEntries(program))) values.add(key, value);
  filters.set(id, values);
  return own(values);
}

/** After a reset, an import or a deletion the filters start again from what is stored. */
export const forgetValues = (programId?: string): void => void (programId ? filters.delete(programId) : filters.clear());

/** What each field held when it was first seen in the guided run, per filter. */
const firstHeld = new WeakMap<PersonValues, Map<string, string>>();

/**
 * Adds what a person enters in a guided form, in whatever field: it is theirs from the moment it stands there. To be
 * called for every screen the person is on, before anything else is stored about it, because an application can repeat a
 * value in a complaint, also on a later screen. What a field held before, and what Synforma entered (`entered`), is not
 * theirs; a judgment field is, whatever it holds.
 */
export function noteTypedValues(values: PersonValues, page: PageModel, requirements: Requirement[], workflow?: Workflow, entered: readonly LedgerEntry[] = []): void {
  const first = firstHeld.get(values) ?? firstHeld.set(values, new Map()).get(values)!;
  const judged = judgmentFieldsOn(page, requirements, workflow);
  const idOf = (key: string) => `${generalizeRoute(page.url)}\n${key}`;
  const fields = [...page.fields, ...judged.filter((j) => !page.fields.some((f) => f.key === j.key))];
  for (const f of fields) {
    if (f.checked !== undefined) continue;
    const id = idOf(f.key);
    const value = f.value ?? "";
    const isNew = !first.has(id);
    if (isNew) first.set(id, value);
    const isTheirs = judged.some((j) => j.key === f.key) || (!isNew && value !== first.get(id));
    const bySynforma = entered.some((e) => e.decidedBy !== "person" && e.after?.key === f.key && holds(f, e.after.value));
    // An empty field takes back what was typed in it.
    if (!value || (f.options && !holdsChoice(f))) values.typed(f.name, "", id);
    else if (isTheirs && !bySynforma) values.typed(f.name, value, id);
  }
  const here = new Set(fields.map((f) => idOf(f.key)));
  values.keepTyped((id) => !here.has(id), [...page.alerts, ...(page.statuses ?? []), ...page.headings, ...page.definitions.map((d) => d.value)].join("\n"));
}
