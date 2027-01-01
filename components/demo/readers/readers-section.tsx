"use client";
import * as React from "react";
import { TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui";
import { readerName, storedReport, type StoredReport } from "@/lib/synforma/engine/disputes";
import type { DiscoveredState } from "@/lib/synforma/engine/explorer";
import type { Program } from "@/lib/synforma/types";
import { budgetLine, capital, countsLine, itemGroups, jobWords, type JobWords } from "./words";

const NO_STATES: DiscoveredState[] = [];
const SCROLLS = "overflow-x-auto rounded-lg border border-line bg-surface scrollbar-thin focus:outline-none focus-visible:ring-2 focus-visible:ring-ink/30";

/** Who read for a plan, what each did, and every item with each reader's answer. Nothing for a plan of one planner. */
export function ReadersSection({ program, states = NO_STATES }: { program: Program; /** The program's discovered screens: they name the fields. */ states?: DiscoveredState[] }) {
  const report = React.useMemo(() => storedReport(program), [program]);
  if (!report) return null;
  const budget = budgetLine(report);
  return (
    <section aria-labelledby="readers-heading" className="space-y-2" data-testid="readers-section">
      <h3 id="readers-heading" className="eyebrow">
        Readers
      </h3>
      <p className="text-xs leading-relaxed text-graphite">Each read alone and saw no other&rsquo;s answer. Where the answers that count agree, the plan uses them; where they differ, you rule.</p>
      <p className="text-xs leading-relaxed text-ink" data-testid="readers-counts">
        {countsLine(report)}
      </p>
      {budget ? (
        <p className="text-xs leading-relaxed text-graphite" data-testid="readers-budget">
          {budget}
        </p>
      ) : null}
      <MembersTable report={report} />
      <p className="text-[11px] leading-relaxed text-slate">Tokens are what the model&rsquo;s server reported; without a report they are estimated from the length of the texts.</p>
      <ItemsTable program={program} report={report} states={states} />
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
      <table className="w-full text-[12px]" data-testid="readers-table">
        <caption className="sr-only">What each reader did</caption>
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
                {capital(readerName(m.id, report.members))}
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

function ItemsTable({ program, report, states }: { program: Program; report: StoredReport; states: DiscoveredState[] }) {
  const groups = React.useMemo(() => itemGroups(program, report, states), [program, report, states]);
  if (!groups.length) return null;
  return (
    <div role="region" aria-label="What each reader said" tabIndex={0} className={SCROLLS}>
      <table className="w-full text-[12px]" data-testid="items-table">
        <caption className="sr-only">What each reader said, item by item</caption>
        <TableHeader>
          <TableRow className="hover:bg-transparent">
            <TableHead scope="col">Item</TableHead>
            <TableHead scope="col">Answers</TableHead>
            <TableHead scope="col">Outcome</TableHead>
            <TableHead scope="col">In force</TableHead>
          </TableRow>
        </TableHeader>
        {groups.map((g) => (
          <TableBody key={g.kind} className="border-b border-line last:border-0" data-testid="item-group" data-kind={g.kind}>
            <TableRow className="bg-surface-2 hover:bg-surface-2">
              <th scope="rowgroup" colSpan={4} className="px-3 py-1.5 text-left text-[11px] font-medium text-graphite">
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
                          {a.counted ? null : <span className="text-slate"> (did not count)</span>}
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
                <TableCell className="min-w-28 [overflow-wrap:anywhere]">{r.inForce}</TableCell>
              </TableRow>
            ))}
          </TableBody>
        ))}
      </table>
    </div>
  );
}
