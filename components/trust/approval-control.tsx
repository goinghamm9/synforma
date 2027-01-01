import type { ApprovalRequest } from "@/lib/synforma/types";

/** The control an approval is about, when it is not called what the plan calls it, or sits in a dialog, and what that dialog says. */
export function ApprovalControl({ request }: { request: Pick<ApprovalRequest, "control" | "plannedName" | "dialogText"> }) {
  const { control, plannedName, dialogText } = request;
  if (!control || !(plannedName || control.dialog)) return null;
  const rows: [string, string][] = [["Control on screen now", control.name]];
  if (plannedName) rows.push(["Name when Synforma observed it", plannedName]);
  if (control.dialog) rows.push(["In the dialog", control.dialog]);
  return (
    <dl className="mt-3 space-y-0.5 rounded-lg border border-line px-3 py-2 text-xs" data-testid="approval-control">
      {rows.map(([label, value]) => (
        <div key={label} className="flex flex-wrap gap-x-2">
          <dt className="text-slate">{label}</dt>
          <dd className="min-w-0 break-words font-medium text-ink">{value}</dd>
        </div>
      ))}
      {control.dialog ? (
        <div className="pt-1">
          <dt className="text-slate">What it says</dt>
          <dd className="mt-0.5 max-h-40 overflow-y-auto whitespace-pre-line break-words text-sm text-ink" data-testid="approval-dialog-text">
            {dialogText ?? "Nothing that Synforma could read. Look at it in the application before you decide."}
          </dd>
        </div>
      ) : null}
    </dl>
  );
}
