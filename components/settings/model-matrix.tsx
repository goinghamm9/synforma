import { TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui";
import { buildModelMatrix, type MatrixColumn, type MatrixRole } from "@/lib/synforma/models/matrix";
import { modelWord } from "@/lib/synforma/models/participants";
import { plannerKindOf, plannerVendor } from "@/lib/synforma/planner";
import type { PlannerStatus } from "@/lib/synforma/planner/protocol";
import type { SynformaSettings } from "@/lib/synforma/types";
import { cn } from "@/lib/utils";

const ROLE_TEXT: Record<MatrixRole, string> = { active: "Does this job", fallback: "Takes over if the model fails", reader: "One of the readers", none: "Not used for this job" };

const vendorName = ({ provider }: MatrixColumn) => {
  const kind = plannerKindOf(provider);
  return kind === "open" ? provider : plannerVendor(kind);
};

/** Which model does which planner job. The assignment is the server's; nothing here can change it. */
export function ModelMatrix({ status, preference }: { status: PlannerStatus; preference: SynformaSettings["plannerPreference"] }) {
  const { columns, rows, severalReaders } = buildModelMatrix(status, preference);
  const participants = columns.some((c) => c.participant);
  const hasModels = columns.length > 1;
  return (
    <div className="border-b border-line py-5" data-testid="model-matrix">
      <h3 id="model-matrix-heading" className="text-sm font-medium text-ink">
        Which model does which job
      </h3>
      <div role="region" aria-labelledby="model-matrix-heading" tabIndex={0} className="mt-3 overflow-x-auto rounded-lg border border-line bg-surface scrollbar-thin focus:outline-none focus-visible:ring-2 focus-visible:ring-ink/30">
        <table className="w-full text-[13px]">
          <TableHeader>
            <TableRow className="hover:bg-transparent">
              <TableHead scope="col" className="sticky left-0 z-10 min-w-32 bg-surface py-2.5 align-top">
                Job
              </TableHead>
              {columns.map((c) => (
                <TableHead key={`${c.provider}/${c.model ?? c.place ?? ""}`} scope="col" className="min-w-36 py-2.5 align-top normal-case tracking-normal">
                  <span className="block text-[13px] text-ink">{c.rules ? "Rules" : vendorName(c)}</span>
                  <span className={cn("mt-0.5 block max-w-52 break-words text-[11px] font-normal text-slate", !c.rules && "mono-data")}>{c.rules ? "no model" : (c.place ? modelWord(c) : (c.model ?? "model not named"))}</span>
                  {c.participant ? (
                    <span className="mt-0.5 block text-[11px] font-normal text-graphite" data-testid="matrix-participant">
                      Named as a reader
                    </span>
                  ) : null}
                </TableHead>
              ))}
            </TableRow>
          </TableHeader>
          <TableBody>
            {rows.map((r) => (
              <TableRow key={r.job} className="hover:bg-transparent">
                <th scope="row" title={r.purpose} className="sticky left-0 z-10 bg-surface px-3 py-2.5 text-left align-top font-medium text-ink">
                  {r.label}
                </th>
                {columns.map((c, i) => {
                  const role = r.roles[i];
                  return (
                    <TableCell key={`${c.provider}/${c.model ?? c.place ?? ""}`} className={cn("align-top", (role === "active" || role === "reader") && "bg-verdant-soft/60")} data-testid="model-cell" data-job={r.job} data-provider={c.provider} data-model={c.model ?? ""} data-place={c.place} data-role={role}>
                      <span className={cn("block", role === "active" || role === "reader" ? "font-medium text-verdant" : role === "fallback" ? "text-graphite" : "text-slate")}>{ROLE_TEXT[role]}</span>
                      {c.rules ? null : <span className="mt-0.5 block text-[11px] text-slate">Not measured</span>}
                    </TableCell>
                  );
                })}
              </TableRow>
            ))}
          </TableBody>
        </table>
      </div>
      <p className="mt-2 text-[13px] leading-relaxed text-slate">
        {hasModels ? "Set on the server. Scores appear here once a model has been measured; none has been." : "Rules do every job. No model is configured."}
        {participants && severalReaders ? " The first two jobs are done by several readers side by side: the rules and the models marked as readers. Where they differ the rules' plan stands until you rule." : null}
        {participants && !severalReaders ? " With your preference below, no reader is asked for a new program." : null}
        {hasModels && preference === "heuristic" ? " Your preference below is Heuristic only, so in this browser the rules do every job." : null}
      </p>
    </div>
  );
}
