"use client";
import { Lock } from "lucide-react";
import { Badge, Button, Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui";
import { ApprovalBoxes, ApprovalControl, sourceText, useApprovalBoxes } from "@/components/trust";
import { CANNOT_BE_UNDONE } from "@/lib/synforma/engine/ledger";
import type { ApprovalDecision, ApprovalField } from "@/lib/synforma/types";
import type { PendingApproval } from "./use-guide-run";

/** Commits, and clicks of unknown effect, are approval-gated: the person sees exactly what will be written. */
export function ApprovalDialog({ approval, onDecide }: { approval: PendingApproval | null; onDecide: (d: ApprovalDecision) => void }) {
  const entries: (Pick<ApprovalField, "label" | "value"> & Partial<ApprovalField>)[] = approval ? (approval.fields ?? Object.entries(approval.payload).map(([label, value]) => ({ label, value }))) : [];
  const left = approval?.leftForYou ?? [];
  const choice = useApprovalBoxes(approval);
  return (
    <Dialog open={Boolean(approval)} onOpenChange={(open) => (!open && approval ? onDecide("denied") : undefined)}>
      <DialogContent aria-describedby={undefined} data-testid="approval-dialog">
        <DialogHeader>
          <p className="eyebrow">Approval required</p>
          <DialogTitle className="mt-1">{approval?.title ?? "Commit"}</DialogTitle>
          <DialogDescription>{approval?.summary}</DialogDescription>
        </DialogHeader>
        {approval ? <ApprovalControl request={approval} /> : null}
        {approval?.boxes?.length ? (
          <div className="mt-3">
            <ApprovalBoxes {...choice} />
          </div>
        ) : null}
        {entries.length ? (
          <dl className="mt-4 max-h-64 divide-y divide-line overflow-y-auto rounded-md border border-line text-[13px]">
            {entries.map(({ label: k, value: v, source, requirementIds, on, unread }) => (
              <div key={k} className="grid grid-cols-[minmax(0,1fr)_minmax(0,1.4fr)] gap-3 px-3 py-1.5">
                <dt className="truncate text-slate">{k}</dt>
                <dd className="min-w-0" title={v}>
                  <span className="mono-data block truncate text-ink">{v || "—"}</span>
                  {source ? <span className="block text-[11px] text-slate">{sourceText({ source, requirementIds, on, unread })}</span> : null}
                </dd>
              </div>
            ))}
          </dl>
        ) : (
          <p className="mt-4 text-[13px] text-slate">{approval?.commit === false ? "Synforma has not filled any field yet." : "No field values were prepared by Synforma; the values already on the form will be committed."}</p>
        )}
        {left.length ? (
          <div className="mt-3 flex flex-wrap items-center gap-1.5 text-[12px] text-graphite" data-testid="approval-left-for-you">
            <span>Left for you (not guessed):</span>
            {left.map((name) => (
              <Badge key={name} variant="amber">
                <Lock className="h-3 w-3" aria-hidden="true" /> {name}
              </Badge>
            ))}
          </div>
        ) : null}
        <p className="mt-3 text-[12px] text-graphite" data-testid="approval-no-undo">
          {CANNOT_BE_UNDONE}
        </p>
        <DialogFooter>
          <Button variant="outline" onClick={() => onDecide("denied")} data-testid="deny-commit">
            {approval?.denyLabel ?? "Deny"}
          </Button>
          <Button onClick={() => onDecide(choice.granted)} disabled={choice.missing} data-testid="approve-commit">
            {approval?.commit === false ? "Approve" : "Approve and commit"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
