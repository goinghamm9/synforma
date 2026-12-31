import type { ApprovalRequest, LedgerEntry, Program, Run } from "../types";
import { decidedValues, namesField, personKeysOf, PersonValues, routineContext, storedApproval } from "../engine/judgment";

/**
 * What leaves this browser in an export, and what is kept of an approval. A value a person decided in a judgment field
 * lives in the ledger only, for Undo; everything written elsewhere says that a person decided and not what.
 */

/** The record of an approval request. The dialog that asks keeps the request itself. */
export function approvalRecord(request: ApprovalRequest, entries: LedgerEntry[]): ApprovalRequest {
  // The identifiers are ours: a short value must not be looked for in them.
  const { id, runId, stepId, requestedAt, decision, decidedAt, ...rest } = request;
  return { ...storedApproval({ ...rest, stepId }, decidedValues(entries)), id, runId, stepId, requestedAt, ...(decision ? { decision, decidedAt } : {}) };
}

/** A ledger entry without what a person decided. An imported entry offers no Undo: its previous value is not in the file. */
function exportedEntry(e: LedgerEntry, values: PersonValues): LedgerEntry {
  const { liveName } = e.action;
  const entry: LedgerEntry = {
    ...e,
    action: { ...e.action, label: values.text(e.action.label), ...(liveName ? { liveName: values.text(liveName) } : {}) },
    ...(e.screens ? { screens: values.in(e.screens) } : {}),
  };
  if (e.decidedBy !== "person") return { ...entry, before: values.in(e.before), after: values.in(e.after) };
  return { ...entry, before: undefined, after: undefined, rollback: { possible: false, method: "none", reason: "a person decided this value; it is not part of an export" } };
}

/** A program without the entries of the work context with which a person answered a judgment field. */
function exportedProgram(program: Program, entries: LedgerEntry[]): Program {
  const written = personKeysOf(program);
  if (!program.context || !written.length) return program;
  const requirements = program.parsed?.requirements ?? [];
  const judgment = new Set(requirements.filter((r) => r.judgment).map((r) => r.id));
  const planned = (program.workflow?.steps ?? []).flatMap((s) => s.actions).filter((a) => judgment.has(/^\{\{req:(\w+)/.exec(a.value ?? "")?.[1] ?? "")).map((a) => a.targetName);
  const decided = entries.filter((e) => e.decidedBy === "person").flatMap((e) => [e.action.targetName, e.action.liveName]);
  const fields = [...planned, ...decided].filter((n): n is string => Boolean(n));
  const kept = routineContext(program.context, requirements, (key) => fields.some((name) => namesField(key, name)));
  const context = Object.fromEntries(Object.entries(program.context).filter(([key]) => key in kept || !written.includes(key)));
  return { ...program, context, personKeys: written.filter((k) => k in context) };
}

/** The slices of an export that can hold a person's decision, without it. */
export function withoutDecidedValues(s: { programs: Record<string, Program>; runs: Record<string, Run>; approvals: Record<string, ApprovalRequest>; ledger: LedgerEntry[] }): Pick<typeof s, "programs" | "approvals" | "ledger"> {
  const entriesOf = (programId: string | undefined) => s.ledger.filter((e) => e.programId === programId);
  const values = new Map(Array.from(new Set(s.ledger.map((e) => e.programId))).map((id) => [id, decidedValues(entriesOf(id))]));
  const mapped = <T,>(all: Record<string, T>, f: (x: T) => T) => Object.fromEntries(Object.entries(all).map(([k, x]) => [k, f(x)]));
  return {
    programs: mapped(s.programs, (p) => exportedProgram(p, entriesOf(p.id))),
    approvals: mapped(s.approvals, (a) => approvalRecord(a, entriesOf(s.runs[a.runId]?.programId))),
    ledger: s.ledger.map((e) => exportedEntry(e, values.get(e.programId)!)),
  };
}
