"use client";
import * as React from "react";
import { PlannerWaitLine } from "@/components/planner/planner-wait-line";
import { Button } from "@/components/ui";
import { afterEdit, disputesOf, reportOf } from "@/lib/synforma/engine/disputes";
import type { DiscoveredState } from "@/lib/synforma/engine/explorer";
import { listIn, storedProposals, storedReading } from "@/lib/synforma/engine/own-list";
import { readingEnd, type ReadingEnd } from "@/lib/synforma/engine/plan-program";
import { acceptsOf, wordedAsJudgment } from "@/lib/synforma/ensemble";
import type { PlannerWait } from "@/lib/synforma/planner/types";
import type { Program, ProposedReading, Requirement } from "@/lib/synforma/types";
import { ErrorNote, Note } from "../bits";
import { losesAnything, Losses } from "./lost-rulings";
import { some, when, who } from "./words";

/** Whose list the plan is made from, where the objective has none of its own. */

export interface ReadingProps {
  /** Why nothing can be accepted or read now, as a sentence; null when it can. */
  blocked: string | null;
  planning: boolean;
  wait?: PlannerWait | null;
  awaited?: number;
  error?: string | null;
  /** The models, by name, that are asked once a list is accepted. */
  asksOnAccepting: readonly string[];
  /** The same for reading the objective anew; null while nobody knows. */
  asksToRead: readonly string[] | null;
  /** By its place among the proposals, or the one that came with a file. */
  onAccept: (which: number | "stored") => boolean;
  onReadAgain: () => void;
  onEdit: () => void;
}

/** Where the focus goes once a list was accepted and the question is gone. */
export const LIST_HEADING = "requirements-heading";

interface Entry {
  which: number | "stored";
  reading: ProposedReading;
}

/** The readings that wait for the person: those of this plan, or the one that somebody accepted in an imported file. */
function waiting(program: Program): Entry[] {
  const stored = storedReading(program);
  return stored ? [{ which: "stored", reading: stored }] : storedProposals(program).map((reading, which) => ({ which, reading }));
}

/** Where the rules' plan from each of them ends, from the discovered screens as they are now and never from what was stored. */
function useEnds(program: Program, states: DiscoveredState[] | undefined, entries: readonly Entry[]): ReadingEnd[] | null {
  const [ends, setEnds] = React.useState<{ of: readonly Entry[]; ends: ReadingEnd[] } | null>(null);
  React.useEffect(() => {
    if (!states?.length || !entries.length) return;
    let isOver = false;
    void Promise.all(entries.map((e) => readingEnd(e.reading.requirements, { objectiveText: program.objectiveText, appName: program.application.name, states, startUrl: program.application.baseUrl }))).then((found) => {
      if (!isOver) setEnds({ of: entries, ends: found });
    });
    return () => {
      isOver = true;
    };
  }, [program, states, entries]);
  return ends?.of === entries ? ends.ends : null;
}

const names = (list: readonly string[]) => (list.length ? `That sends the objective with this list, and the field names, to ${list.join(", ")}.` : "No model is asked.");
const sameList = (a: readonly Requirement[], b: readonly Requirement[]) => a.length === b.length && a.every((r, i) => r.text === b[i].text && r.judgment === b[i].judgment && describe(r) === describe(b[i]));
const describe = (r: Requirement) => [...(r.kind === "field" ? [] : [`not a field but ${r.kind === "policy" ? "a policy" : r.kind === "outcome" ? "an outcome" : "a process"}`]), ...(r.expectation?.fieldHint && r.expectation.fieldHint !== r.text ? [`field: ${r.expectation.fieldHint}`] : []), acceptsOf(r)].join("; ");

/** "Is this what you mean?": a list that a reader made of the objective, whole, with where it leads. Nothing is planned until the person accepts one. */
export function ReadingQuestion({ program, states, ends: given, ...props }: ReadingProps & { program: Program; states?: DiscoveredState[]; /** For a page that is drawn once: where each ends. */ ends?: ReadingEnd[] }) {
  const entries = React.useMemo(() => waiting(program), [program]);
  const found = useEnds(program, states, entries);
  const ends = given ?? found;
  const isOpen = disputesOf(program).some((d) => d.status === "proposed");
  const block = React.useRef<HTMLElement>(null);
  const wasOpen = React.useRef(isOpen);
  React.useEffect(() => {
    if (wasOpen.current && !isOpen && document.activeElement === document.body) document.getElementById(LIST_HEADING)?.focus();
    wasOpen.current = isOpen;
  }, [isOpen]);
  if (!isOpen) return null;
  const { planning, wait, awaited, error, onEdit } = props;
  const [first, ...rest] = entries;
  const others = rest.filter((e) => !first || !sameList(e.reading.requirements, first.reading.requirements));
  const alike = rest.filter((e) => !others.includes(e));
  const stored = storedReading(program);
  const item = (e: Entry) => <Reading key={String(e.which)} entry={e} end={ends?.[entries.indexOf(e)]} {...props} onAccept={(which) => {
    // The button is gone a moment later.
    block.current?.focus();
    return props.onAccept(which);
  }} />;
  return (
    <section ref={block} aria-labelledby="reading-heading" tabIndex={-1} id="reading-question" className="space-y-3 rounded-lg border border-line-strong p-3 focus:outline-none focus-visible:ring-2 focus-visible:ring-ink/40" data-testid="reading-question">
      <div className="space-y-1 text-xs leading-relaxed text-graphite">
        <h3 id="reading-heading" className="text-sm font-medium text-ink">
          Is this what you mean?
        </h3>
        <p role="status">{planning ? "Planning…" : "The objective has no list of its own, so nothing is planned and no step runs until you accept a list, or write one into the objective."}</p>
        {planning ? <PlannerWaitLine wait={wait} readers={awaited} /> : null}
        <p className="border-l border-line pl-3 [overflow-wrap:anywhere]">“{program.objectiveText}”</p>
      </div>
      {error ? <ErrorNote title="Nothing was changed" body={error} /> : null}
      {props.blocked ? <Note>{props.blocked}</Note> : null}
      {stored?.imported ? <p className="text-xs leading-relaxed text-ink">This list came with an imported file. {stored.by === "you" ? "Whoever made the file" : stored.by} accepted it there on {when(stored.at)}, as {stored.reader} read the objective. It is not your list until you accept it.</p> : null}
      {first ? item(first) : <p className="text-xs leading-relaxed text-ink">No reader’s list is stored with this program that could be accepted. Have the objective read again, or write a list into it.</p>}
      {alike.length ? <p className="text-xs text-graphite">The same list, word for word: {alike.map((e) => e.reading.reader).join(", ")}.</p> : null}
      {others.length ? (
        <div className="space-y-2" data-testid="other-readings">
          <p className="text-xs text-graphite">{some(others.length, "other reader")} wrote another list:</p>
          {others.map((e) => (
            <details key={String(e.which)} className="rounded-md border border-line px-3 py-2">
              <summary className="cursor-pointer text-xs text-ink [overflow-wrap:anywhere]">The list of {e.reading.reader}</summary>
              <div className="mt-2">{item(e)}</div>
            </details>
          ))}
        </div>
      ) : null}
      <div className="flex flex-wrap gap-2">
        <Button size="sm" variant="outline" disabled={planning} onClick={onEdit}>
          Write the list into the objective
        </Button>
      </div>
      <ReadAgain program={program} {...props} />
    </section>
  );
}

function Reading({ entry: { which, reading }, end, blocked, planning, asksOnAccepting, onAccept }: ReadingProps & { entry: Entry; end?: ReadingEnd }) {
  const { reader, requirements, tooLong } = reading;
  if (!requirements.length) return <p className="text-xs text-ink [overflow-wrap:anywhere]">{reader} wrote a list{tooLong ? ` of ${tooLong.toLocaleString("en-US")} characters, which is more than a program keeps` : " that cannot be read"}. It cannot be shown or accepted here.</p>;
  return (
    <div className="space-y-2 rounded-md border border-line bg-surface px-3 py-2.5 text-xs leading-relaxed text-graphite" data-testid="reading" data-reader={reader}>
      <p className="text-ink [overflow-wrap:anywhere]">As {reader} reads your objective, a record needs:</p>
      <ol className="list-decimal space-y-1.5 pl-5" aria-label={`The list of ${reader}`}>
        {requirements.map((r) => (
          <li key={r.id} className="[overflow-wrap:anywhere]">
            <span className="text-[13px] text-ink">{r.text}</span>
            <span className="block">{describe(r)}</span>
            {r.judgment ? <span className="block">{reader} calls this a person’s judgment</span> : wordedAsJudgment(r) ? <span className="block">The rules call this a person’s judgment</span> : null}
          </li>
        ))}
      </ol>
      <p className="text-ink [overflow-wrap:anywhere]" data-testid="reading-end" data-plain={end ? end.isPlain : ""}>
        {!end
          ? "Where a plan from this list would end is being worked out from the discovered screens."
          : end.answer === ""
            ? "The rules can make no plan from this list. Once you accept it, the readers are asked where each line goes, and if they name a form you are asked whether it is the one you mean."
            : end.isPlain
              ? `A plan from this list ends here: ${end.label}.`
              : `A plan from this list would end here: ${end.label}. Synforma does not know that button as one that only saves or creates something, so this list cannot be accepted. If it is what you mean, write it into the objective.`}
      </p>
      {end?.isPlain ? (
        <>
          <Button size="sm" variant="outline" disabled={planning || blocked !== null} onClick={() => onAccept(which)} aria-label={`Accept this list, as ${reader} reads the objective`}>
            Accept this list
          </Button>
          <p data-testid="reading-asks">It is then your list, until you change the objective or have it read again. {names(asksOnAccepting)}</p>
        </>
      ) : null}
    </div>
  );
}

/** Has the objective read anew, and says before that what ends with it and who is asked. */
export function ReadAgain({ program, blocked, planning, asksToRead, onReadAgain }: Pick<ReadingProps, "blocked" | "planning" | "asksToRead" | "onReadAgain"> & { program: Program }) {
  const { lost } = React.useMemo(() => afterEdit(program, null), [program]);
  return (
    <div className="space-y-1 text-xs leading-relaxed text-graphite [overflow-wrap:anywhere]" data-testid="read-again">
      <Button size="sm" variant="outline" disabled={planning || blocked !== null || !asksToRead} onClick={onReadAgain}>
        Read my objective again
      </Button>
      {losesAnything(lost) ? (
        <div>
          This ends:
          <Losses lost={lost} />
        </div>
      ) : null}
      <p data-testid="read-again-asks">{!asksToRead ? "Synforma does not know yet which models the server has." : asksToRead.length ? `This sends the objective to ${asksToRead.join(", ")}.` : "No model is asked, so the rules read it alone."}</p>
    </div>
  );
}

/** Of a list that stands: whose it is, and the way to another reading. Nothing where the rules read the list and no model was asked about it. */
export function OwnList({ program, ...props }: Pick<ReadingProps, "blocked" | "planning" | "asksToRead" | "onReadAgain"> & { program: Program }) {
  const reading = storedReading(program);
  const readBy = reportOf(program)?.objective?.readBy.length ?? 0;
  if (disputesOf(program).some((d) => d.status === "proposed") || (!reading && !(readBy && listIn(program.objectiveText).length))) return null;
  return (
    <div className="space-y-2" data-testid="own-list">
      {reading ? (
        <p className="text-xs leading-relaxed text-ink [overflow-wrap:anywhere]" data-testid="accepted-list">
          Your list, as {reading.reader} read your objective; accepted by {who(reading.by).toLowerCase()} on {when(reading.at)}.
        </p>
      ) : null}
      <details className="text-xs text-graphite">
        <summary className="cursor-pointer">A later plan keeps this list and asks nobody to read the objective again</summary>
        <div className="mt-2">
          <ReadAgain program={program} {...props} />
        </div>
      </details>
    </div>
  );
}
