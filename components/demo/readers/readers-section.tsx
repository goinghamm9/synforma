"use client";
import * as React from "react";
import { TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui";
import { disputesOf, readerName, reportOf, type StoredReport } from "@/lib/synforma/engine/disputes";
import type { DiscoveredState } from "@/lib/synforma/engine/explorer";
import { storedReading } from "@/lib/synforma/engine/own-list";
import type { Program } from "@/lib/synforma/types";
import { budgetLine, countsLine, heading, itemGroups, jobWords, leftOut, when, type JobWords } from "./words";

const NO_STATES: DiscoveredState[] = [];
const SCROLLS = "overflow-x-auto rounded-lg border border-line bg-surface scrollbar-thin focus:outline-none focus-visible:ring-2 focus-visible:ring-ink/30";

/** Who read for a plan, what each did, and every item with each reader's answer. Nothing for a plan of one planner. */
export function ReadersSection({ program, states = NO_STATES }: { program: Program; /** The program's discovered screens: they name the fields. */ states?: DiscoveredState[] }) {
  const report = React.useMemo(() => reportOf(program), [program]);
  if (!report) return null;
  const budget = budgetLine(report);
  const reading = storedReading(program);
  const incomplete = leftOut(report);
  const isReplaced = disputesOf(program).some((d) => d.status === "replaced");
  return (
    <section aria-labelledby="readers-heading" className="space-y-2" data-testid="readers-section">
      <h3 id="readers-heading" className="eyebrow">
        Readers
      </h3>
      {isReplaced ? (
        <p className="text-xs leading-relaxed text-ink" data-testid="readers-replaced">
          This is about an earlier plan. The program has another workflow now, and nothing below says what that one does.
        </p>
      ) : null}
      <p className="text-xs leading-relaxed text-graphite">Within each of the two jobs every reader answered alone.{" "}
        {reading ? <span data-testid="readers-list-written">The objective has no list. {reading.reader} read one into it, {reading.imported ? "somebody accepted it in the imported file" : "you accepted it"} on {when(reading.at)}, and that list was sent to every model that was asked. </span> : null}
        {incomplete ? <span data-testid="readers-list-incomplete">{incomplete} </span> : null}
        About where a requirement goes and which form is meant, the plan uses the answers that count where they agree, and where they differ you rule. Of a title and other words only a person reads, the first model&rsquo;s are shown; of how much of a step Synforma does, the most careful answer holds; one reader is enough for a judgment; and of what a requirement accepts, only what the rules read in your words or what you accepted: a reader that says something else makes it a question for a person.
      </p>
      <p className="text-xs leading-relaxed text-ink" data-testid="readers-counts">
        {countsLine(report)}
      </p>
      {budget ? (
        <p className="text-xs leading-relaxed text-graphite" data-testid="readers-budget">
          {budget}
        </p>
      ) : null}
      <MembersTable report={report} />
      <p className="text-[11px] leading-relaxed text-slate">Tokens are what the model&rsquo;s server reported; without a report they are estimated from the length of the texts. No model is counted with more than its request and its answer could hold, so this can be less than in the activity table.</p>
      <ItemsTable program={program} report={report} states={states} isReplaced={isReplaced} />
    </section>
  );
}

const Job = ({ words }: { words: JobWords }) => (
  <>
    <span className="block text-ink">{words.text}</span>
    {words.cost ? <span className="mono-data mt-0.5 block text-[11px] text-slate">{words.cost}</span> : null}
  </>
);

function MembersTable({ report }: { report: StoredReport }) {
  return (
    <div role="region" aria-label="What each reader did" tabIndex={0} className={SCROLLS}>
      <table className="w-full text-[12px]" aria-label="What each reader did" data-testid="readers-table">
        <TableHeader>
          <TableRow className="hover:bg-transparent">
            <TableHead scope="col">Reader</TableHead>
            <TableHead scope="col">Read the objective</TableHead>
            <TableHead scope="col">Matched the fields</TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {report.members.map((m) => (
            <TableRow key={m.id} className="hover:bg-transparent [&>td]:align-top" data-testid="reader-row" data-reader={m.id}>
              <th scope="row" className="min-w-32 px-3 py-2.5 text-left align-top font-medium text-ink [overflow-wrap:anywhere]">
                {heading(readerName(m.id, report.members))}
              </th>
              <TableCell className="min-w-32">
                <Job words={jobWords(m, "parseObjective")} />
              </TableCell>
              <TableCell className="min-w-32">
                <Job words={jobWords(m, "mapFields")} />
              </TableCell>
            </TableRow>
          ))}
        </TableBody>
      </table>
    </div>
  );
}

/** `isReplaced`: what was in force is not any more, so the table does not say what is. */
function ItemsTable({ program, report, states, isReplaced }: { program: Program; report: StoredReport; states: DiscoveredState[]; isReplaced: boolean }) {
  const groups = React.useMemo(() => itemGroups(program, report, states), [program, report, states]);
  if (!groups.length) return null;
  return (
    <div role="region" aria-label="What each reader said" tabIndex={0} className={SCROLLS}>
      <table className="w-full text-[12px]" aria-label="What each reader said, item by item" data-testid="items-table">
        <TableHeader>
          <TableRow className="hover:bg-transparent">
            <TableHead scope="col">Item</TableHead>
            <TableHead scope="col">Answers</TableHead>
            <TableHead scope="col">Outcome</TableHead>
            {isReplaced ? null : <TableHead scope="col">In force</TableHead>}
          </TableRow>
        </TableHeader>
        {groups.map((g) => (
          <TableBody key={g.kind} className="border-b border-line last:border-0" data-testid="item-group" data-kind={g.kind}>
            <TableRow className="bg-surface-2 hover:bg-surface-2">
              <th scope="rowgroup" colSpan={isReplaced ? 3 : 4} className="px-3 py-1.5 text-left text-[11px] font-medium text-graphite">
                {g.title}
              </th>
            </TableRow>
            {g.rows.map((r) => (
              <TableRow key={r.id} className="hover:bg-transparent [&>td]:align-top" data-testid="item-row" data-item={r.id}>
                <th scope="row" className="min-w-32 px-3 py-2.5 text-left align-top font-normal text-ink [overflow-wrap:anywhere]">
                  {r.about}
                </th>
                <TableCell className="min-w-44 [overflow-wrap:anywhere]">
                  {r.answers.length ? (
                    <ul className="space-y-1">
                      {r.answers.map((a, i) => (
                        <li key={i}>
                          <span className="text-slate">{a.reader}: </span>
                          <span className="text-ink">{a.text}</span>
                          {a.aside ? <span className="text-slate"> ({a.aside})</span> : null}
                        </li>
                      ))}
                    </ul>
                  ) : (
                    <span className="text-slate">None</span>
                  )}
                </TableCell>
                <TableCell className="min-w-28 [overflow-wrap:anywhere]">
                  {r.outcome}
                  {r.note ? <span className="mt-0.5 block text-[11px] text-slate">{r.note}</span> : null}
                </TableCell>
                {isReplaced ? null : <TableCell className="min-w-28 [overflow-wrap:anywhere]">{r.inForce}</TableCell>}
              </TableRow>
            ))}
          </TableBody>
        ))}
      </table>
    </div>
  );
}
