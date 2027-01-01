"use client";
import * as React from "react";
import { ShieldCheck } from "lucide-react";
import { Button, Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui";
import { ApprovalControl, SOURCE_ORDER, sourceText } from "@/components/trust";
import { requirementNumber, statementReason, statementText, undecidedText } from "@/lib/synforma/engine/judgment";
import { CANNOT_BE_UNDONE } from "@/lib/synforma/engine/ledger";
import type { ApprovalRequest, ValueSource, WorkflowStep } from "@/lib/synforma/types";
import { cn } from "@/lib/utils";

interface Props {
  request: ApprovalRequest | null;
  step?: WorkflowStep;
  onDecide: (decision: "granted" | "denied") => void;
}

interface Row {
  key: string;
  label: string;
  value: string;
  source?: ValueSource;
  requirementIds?: string[];
}

/** What approving submits and states: the person's own decisions first, then what approving says in their name. */
function rowsOf(request: ApprovalRequest): Row[] {
  if (!request.fields) return Object.entries(request.payload).map(([label, value]) => ({ key: label, label, value }));
  const inWords = (value: string) => (value === "true" ? "yes" : value === "false" ? "no" : value);
  const rows: Row[] = [
    ...request.fields.map((f) => ({ key: f.label, label: f.label, value: f.source === "statement" ? "Ticked for you" : inWords(f.value), source: f.source, requirementIds: f.requirementIds })),
    ...(request.statements ?? []).map((s) => ({ key: `requirement ${s.requirementId}`, label: `Requirement ${requirementNumber(s.requirementId)}: ${s.text}`, value: `${statementReason(s)} Approving means you have judged it.`, source: "statement" as const })),
  ];
  return rows.sort((a, b) => SOURCE_ORDER.indexOf(a.source!) - SOURCE_ORDER.indexOf(b.source!));
}

/** The summary without the statements, which the table lists, and without the fields nobody decided, which stand below it. */
const summaryOf = (request: ApprovalRequest) => (request.statements ?? []).reduce((text, s) => text.replace(statementText(s), "").trim(), request.summary.replace(undecidedText(request.undecided ?? []), "").trim());

/**
 * Approval gate for commits and for clicks of unknown effect in Act mode. The runner waits on this
 * decision; the dialog cannot be dismissed by clicking outside so a decision
 * is always explicit.
 */
export function ApprovalDialog({ request, step, onDecide }: Props) {
  const rows = request ? rowsOf(request) : [];
  return (
    <Dialog open={Boolean(request)} onOpenChange={() => {}}>
      <DialogContent
        onEscapeKeyDown={(e) => e.preventDefault()}
        onPointerDownOutside={(e) => e.preventDefault()}
        onInteractOutside={(e) => e.preventDefault()}
        className="flex max-h-[calc(100dvh-2rem)] flex-col p-4 sm:p-6"
      >
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2 text-base">
            <ShieldCheck className="h-4 w-4 text-ink" aria-hidden="true" />
            Approval required
          </DialogTitle>
          <DialogDescription>{request ? summaryOf(request) : null}</DialogDescription>
        </DialogHeader>
        {request ? (
          <div className="scrollbar-thin mt-4 min-h-0 flex-1 space-y-3 overflow-y-auto pb-3" tabIndex={0} role="group" aria-label="What you approve">
            <div className="text-sm">
              <span className="text-slate">Step</span> <span className="font-medium text-ink">{step ? `${step.index + 1}. ${step.title}` : request.stepId}</span>
              <span className="text-slate"> · Action</span> <span className="text-ink">{request.title}</span>
            </div>
            <ApprovalControl request={request} />
            <div className="rounded-lg border border-line">
              <table className="w-full table-fixed text-sm">
                <thead>
                  <tr className="border-b border-line text-left text-[11px] uppercase tracking-wider text-slate">
                    <th className="w-2/5 px-3 py-2 font-medium">Field</th>
                    <th className="px-3 py-2 font-medium">Value and where it comes from</th>
                  </tr>
                </thead>
                <tbody>
                  {rows.length === 0 ? (
                    <tr>
                      <td colSpan={2} className="px-3 py-2 text-slate">
                        {request.commit === false ? "Synforma has not filled any field yet." : "No values collected before this commit."}
                      </td>
                    </tr>
                  ) : null}
                  {rows.map((r) => (
                    <tr key={r.key} className="border-b border-line align-top last:border-0" data-testid="approval-field" data-source={r.source}>
                      <td className="break-words px-3 py-1.5 text-graphite">{r.label}</td>
                      <td className="break-words px-3 py-1.5">
                        <div className="mono-data text-ink">{r.value || <span className="text-mist">—</span>}</div>
                        {r.source ? (
                          <div className={cn("text-xs", r.source === "person" || r.source === "statement" ? "font-medium text-ink" : "text-slate")} data-testid="approval-source">
                            {sourceText({ source: r.source, requirementIds: r.requirementIds })}
                          </div>
                        ) : null}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            {request.undecided?.length ? (
              <p className="rounded-md border border-amber/20 bg-amber-soft px-3 py-2 text-sm text-ink" data-testid="approval-undecided">
                {undecidedText(request.undecided)}
              </p>
            ) : null}
          </div>
        ) : null}
        <div className="-mx-4 space-y-1 border-t border-line px-4 pt-3 text-xs sm:-mx-6 sm:px-6">
          <p className="text-ink" data-testid="approval-no-undo">
            {CANNOT_BE_UNDONE}
          </p>
          <p className="text-slate">Every action in this run is audited. Denying stops the run before this action.</p>
        </div>
        <DialogFooter className="mt-4 gap-2 sm:gap-0">
          <Button variant="outline" onClick={() => onDecide("denied")}>
            Deny
          </Button>
          <Button onClick={() => onDecide("granted")}>Approve</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
