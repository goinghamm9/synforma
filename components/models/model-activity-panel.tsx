import { TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui";
import { ACTIVITY_SOURCES, type ActivitySource, type ModelActivityRow } from "@/lib/synforma/engine/model-activity";
import { PLANNER_JOBS } from "@/lib/synforma/models/jobs";
import { MAX_EVENTS } from "@/lib/synforma/store";

const SOURCE_HEADING: Record<ActivitySource, string> = { planning: "While planning", human: "In people's runs", synthetic: "In simulated runs", agent: "In agent runs" };
const JOB_LABEL = Object.fromEntries(PLANNER_JOBS.map((j) => [j.id, j.label])) as Record<ModelActivityRow["task"], string>;
const COLUMNS = ["Calls", "Answered", "Replaced by rules", "Median time", "Tokens in", "Tokens out"];

const number = new Intl.NumberFormat("en-US");

function Tokens({ value, row }: { value: number | null; row: ModelActivityRow }) {
  if (value === null) return <span className="text-slate">not reported</span>;
  return (
    <>
      <span className="mono-data">{number.format(value)}</span>
      {row.callsReportingTokens < row.calls ? <Note>{`${row.callsReportingTokens} of ${row.calls} calls reported tokens`}</Note> : null}
    </>
  );
}

const Note = ({ children }: { children: string }) => <span className="mt-0.5 block max-w-56 text-[11px] text-slate [overflow-wrap:anywhere]">{children}</span>;

/** Counts from the stored call records, one table per source; sources are never added together. */
export function ModelActivityPanel({ rows }: { rows: ModelActivityRow[] }) {
  const planning = rows.filter((r) => r.source === "planning");
  const sideBySide = new Set(planning.map((r) => r.task)).size < planning.length;
  return (
    <div className="space-y-6" data-testid="model-activity">
      {ACTIVITY_SOURCES.map((source) => {
        const own = rows.filter((r) => r.source === source);
        if (!own.length) return null;
        const heading = `model-activity-${source}`;
        return (
          <section key={source} aria-labelledby={heading}>
            <h3 id={heading} className="text-sm font-medium text-ink">
              {SOURCE_HEADING[source]}
            </h3>
            <div role="region" aria-labelledby={heading} tabIndex={0} className="mt-2 overflow-x-auto rounded-lg border border-line bg-surface scrollbar-thin focus:outline-none focus-visible:ring-2 focus-visible:ring-ink/30">
              <table className="w-full text-[12px] [&_td]:px-2 [&_th]:px-2">
                <TableHeader>
                  <TableRow className="hover:bg-transparent">
                    <TableHead scope="col">Job and model</TableHead>
                    {COLUMNS.map((c) => (
                      <TableHead key={c} scope="col" className="whitespace-nowrap">
                        {c}
                      </TableHead>
                    ))}
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {own.map((r) => (
                    <TableRow key={`${r.task}/${r.provider}/${r.model ?? ""}`} className="hover:bg-transparent [&>td]:align-top" data-testid="model-activity-row" data-source={r.source} data-task={r.task} data-provider={r.provider} data-model={r.model ?? ""}>
                      <th scope="row" className="min-w-44 px-3 py-2.5 text-left align-top font-normal">
                        <span className="block font-medium text-ink">{JOB_LABEL[r.task]}</span>
                        <span className="mono-data mt-0.5 block max-w-56 [overflow-wrap:anywhere] text-[11px] text-slate">
                          {r.provider} · {r.model ?? "model not named"}
                        </span>
                        {r.modelsReported.length ? <Note>{`Reported as ${r.modelsReported.join(", ")}`}</Note> : null}
                      </th>
                      <TableCell className="mono-data">{r.calls}</TableCell>
                      <TableCell>
                        <span className="mono-data">{r.answered}</span>
                        {r.askedAgain ? <Note>{`${r.askedAgain} asked again`}</Note> : null}
                      </TableCell>
                      <TableCell>
                        <span className="mono-data">{r.fellBack}</span>
                        {r.rejected ? <Note>{`${r.rejected} failed the checks twice`}</Note> : null}
                      </TableCell>
                      <TableCell className="whitespace-nowrap">{r.medianMs === null ? <span className="text-slate">none answered</span> : <span className="mono-data">{number.format(r.medianMs)} ms</span>}</TableCell>
                      <TableCell>
                        <Tokens value={r.inputTokens} row={r} />
                      </TableCell>
                      <TableCell>
                        <Tokens value={r.outputTokens} row={r} />
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </table>
            </div>
          </section>
        );
      })}
      <p className="text-[12px] leading-relaxed text-slate">
        Counted from the call records in this browser. The last 40 planning calls of a program are kept; calls made during a run are kept with that run&rsquo;s events, of which the browser keeps the last {number.format(MAX_EVENTS)} over all programs, so the calls of older runs can be missing. Tokens include the calls whose answer the rules replaced.
        {sideBySide ? " Where several models did one planning job side by side, each has its own row, and a replaced call means that the plan was made without that model's answer." : null}
      </p>
    </div>
  );
}
