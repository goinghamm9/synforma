import type { ApprovalRequest, LedgerEntry, Program, Run } from "../types";
import { decidedValues, personKeysOf, PersonValues, storedApproval } from "../engine/judgment";
import { decidedKeys } from "./person-values";

/**
 * What leaves this browser in an export, and what is kept of an approval. A value a person decided in a judgment field
 * lives in the ledger only, for Undo; everything written elsewhere says that a person decided and not what.
 */

/** The record of an approval request. The dialog that asks keeps the request itself. */
export function approvalRecord(request: ApprovalRequest, values: PersonValues): ApprovalRequest {
  // The identifiers are ours: a short value must not be looked for in them.
  const { id, runId, stepId, requestedAt, decision, decidedAt, ...rest } = request;
  return { ...storedApproval({ ...rest, stepId }, values), id, runId, stepId, requestedAt, ...(decision ? { decision, decidedAt } : {}) };
}

/** A ledger entry without what a person decided. An imported entry offers no Undo: its previous value is not in the file. */
function exportedEntry(e: LedgerEntry, values: PersonValues): LedgerEntry {
  const { liveName, targetName } = e.action;
  const entry: LedgerEntry = {
    ...e,
    action: { ...e.action, label: values.sentence(e.action.label), ...(targetName ? { targetName: values.text(targetName) } : {}), ...(liveName ? { liveName: values.text(liveName) } : {}) },
    ...(e.screens ? { screens: values.in(e.screens) } : {}),
  };
  if (e.decidedBy !== "person") return { ...entry, before: values.in(e.before), after: values.in(e.after) };
  return { ...entry, before: undefined, after: undefined, rollback: { possible: false, method: "none", reason: "a person decided this value; it is not part of an export" } };
}

/** A program without the entries of the work context with which a person answered a judgment field. */
function exportedProgram(program: Program, entries: LedgerEntry[]): Program {
  const decided = decidedKeys(program, entries);
  if (!decided.length) return program;
  const context = Object.fromEntries(Object.entries(program.context!).filter(([key]) => !decided.includes(key)));
  return { ...program, context, personKeys: personKeysOf(program).filter((k) => k in context) };
}

/** The slices of an export that can hold a person's decision, without it. */
export function withoutDecidedValues(s: { programs: Record<string, Program>; runs: Record<string, Run>; approvals: Record<string, ApprovalRequest>; ledger: LedgerEntry[] }): Pick<typeof s, "programs" | "approvals" | "ledger"> {
  const entriesOf = (programId: string | undefined) => s.ledger.filter((e) => e.programId === programId);
  const values = new Map(Array.from(new Set(s.ledger.map((e) => e.programId))).map((id) => [id, decidedValues(entriesOf(id))]));
  const mapped = <T,>(all: Record<string, T>, f: (x: T) => T) => Object.fromEntries(Object.entries(all).map(([k, x]) => [k, f(x)]));
  return {
    programs: mapped(s.programs, (p) => exportedProgram(p, entriesOf(p.id))),
    approvals: mapped(s.approvals, (a) => approvalRecord(a, decidedValues(entriesOf(s.runs[a.runId]?.programId)))),
    ledger: s.ledger.map((e) => exportedEntry(e, values.get(e.programId)!)),
  };
}
