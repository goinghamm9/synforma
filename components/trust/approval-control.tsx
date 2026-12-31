import type { ApprovalRequest } from "@/lib/synforma/types";

/** The control an approval is about, when it is not called what the plan calls it, or sits in a dialog. */
export function ApprovalControl({ request }: { request: Pick<ApprovalRequest, "control" | "plannedName"> }) {
  const { control, plannedName } = request;
  if (!control || !(plannedName || control.dialog)) return null;
  const rows: [string, string][] = [["Control on screen now", control.name]];
  if (plannedName) rows.push(["Name when Synforma observed it", plannedName]);
  if (control.dialog) rows.push(["In the dialog", control.dialog]);
  return (
    <dl className="mt-3 space-y-0.5 rounded-lg border border-line px-3 py-2 text-xs" data-testid="approval-control">
      {rows.map(([label, value]) => (
        <div key={label} className="flex flex-wrap gap-x-2">
          <dt className="text-slate">{label}</dt>
          <dd className="font-medium text-ink">{value}</dd>
        </div>
      ))}
    </dl>
  );
}
