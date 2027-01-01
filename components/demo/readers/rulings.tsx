"use client";
import * as React from "react";
import { PlannerWaitLine } from "@/components/planner/planner-wait-line";
import { Button } from "@/components/ui";
import { disputesOf, rulingsThatNoLongerFit, type DisputeOption, type DisputeView } from "@/lib/synforma/engine/disputes";
import type { PlannerWait } from "@/lib/synforma/planner/types";
import type { Program } from "@/lib/synforma/types";
import { ErrorNote, Note } from "../bits";
import { capital, consequences, some, when, who, whyAPerson, whyUnmet } from "./words";

export interface RulingsProps {
  program: Program;
  /** Why nobody can rule while a run is under way, as a sentence; null when none is. */
  busy: string | null;
  /** The program is being planned again. */
  planning: boolean;
  /** The models that are being waited for meanwhile. */
  wait?: PlannerWait | null;
  awaited?: number;
  /** Planning after a ruling failed: the plan and the question are as they were. */
  error?: string | null;
  /** Who reads again after a ruling. "nobody" while the last plan is on this page; else the models, by name, that get the objective once more. */
  asksAgain: "nobody" | readonly string[];
  onRule: (itemId: string, answer: string | null) => boolean;
  onWithdraw: (itemId: string) => boolean;
}

/** Whether the plan has anything for a person to rule on, or a ruling on record. */
export const hasRulings = (program: Program): boolean => disputesOf(program).length > 0 || rulingsThatNoLongerFit(program).length > 0;

const YOURS = "The requirement is then yours: Synforma never chooses a value for it.";
const NOT_STORED = "Nothing was stored: the question has changed, or Synforma is at work. Look at it again.";

/**
 * Where readers disagree, and where a person rules. Nothing here says which option is better: the order is the field's
 * name, every button looks the same, and the readers behind an option are named and not counted.
 */
export function Rulings({ program, busy, planning, wait, awaited, error, asksAgain, onRule, onWithdraw }: RulingsProps) {
  const disputes = React.useMemo(() => disputesOf(program), [program]);
  const stale = React.useMemo(() => rulingsThatNoLongerFit(program), [program]);
  const [notStored, setNotStored] = React.useState(false);
  const top = React.useRef<HTMLDivElement>(null);
  const open = disputes.filter((d) => d.status !== "ruled").length;
  const ruled = disputes.length - open;
  const disabled = planning || Boolean(busy);
  /** What was pressed is gone a moment later, so the focus goes to what holds the answer. */
  const done = (stored: boolean, next: HTMLElement | null) => {
    setNotStored(!stored);
    next?.focus();
  };
  const state = [open ? `${some(open, "question needs", "questions need")} your ruling` : "No question is open", ...(ruled ? [`${some(ruled, "question")} ruled`] : [])].join("; ");
  return (
    <div ref={top} tabIndex={-1} role="group" aria-labelledby="rulings-heading" className="space-y-3 rounded-lg border border-line-strong p-3 focus:outline-none focus-visible:ring-2 focus-visible:ring-ink/40" data-testid="rulings" data-open={open}>
      <div>
        <h3 id="rulings-heading" className="text-sm font-medium text-ink">
          Where readers disagree
        </h3>
        <p role="status" className="mt-0.5 text-xs text-graphite" data-testid="rulings-state">
          {planning ? "Planning again…" : `${state}.`}
        </p>
        {planning ? <PlannerWaitLine wait={wait} readers={awaited} /> : null}
      </div>
      {open ? (
        <p className="text-xs leading-relaxed text-graphite">
          Synforma does not choose between readers, and the order below is alphabetical. Until you rule, the rules&rsquo; own plan stands and a run started here stops at that point. A ruling changes the plan; it enters nothing in the application.
        </p>
      ) : null}
      {disputes.length ? <AsksAgain who={asksAgain} /> : null}
      {busy ? <Note>{busy}</Note> : null}
      {notStored ? (
        <p role="alert" className="text-xs text-signal">
          {NOT_STORED}
        </p>
      ) : null}
      {error ? <ErrorNote title="The plan was not made again" body={`${error}. The plan is the one from before.`} /> : null}
      {disputes.map((d) => (
        <Question key={d.itemId} dispute={d} disabled={disabled} planning={planning} onRule={(answer, block) => done(onRule(d.itemId, answer), block)} onWithdraw={(block) => done(onWithdraw(d.itemId), block)} />
      ))}
      {stale.map((r, i) => (
        <div key={`${r.itemId}-${i}`} className="rounded-md border border-line bg-surface px-3 py-2.5 text-xs leading-relaxed text-graphite" data-testid="stale-ruling" data-item={r.itemId}>
          <p className="text-sm text-ink">A ruling that no longer fits</p>
          <p className="mt-0.5 [overflow-wrap:anywhere]">
            {who(r.by)} ruled {r.answer === null ? "“None of these”" : `for “${r.label ?? r.answer}”`} on {when(r.at)}, about “{r.about}”. The plan does not ask that question in this form now, so the ruling is not applied.
          </p>
          <Button size="sm" variant="outline" className="mt-2" disabled={disabled} onClick={() => done(onWithdraw(r.itemId), top.current)} aria-label={`Remove this ruling about ${r.about}`}>
            Remove this ruling
          </Button>
        </div>
      ))}
    </div>
  );
}

function AsksAgain({ who: asked }: { who: RulingsProps["asksAgain"] }) {
  return (
    <p className="text-xs leading-relaxed text-slate [overflow-wrap:anywhere]" data-testid="rulings-asks" data-asks={asked === "nobody" ? "nobody" : asked.length}>
      {asked === "nobody"
        ? "After a ruling the plan is made again from what the readers already said: nobody is asked a second time."
        : `This page no longer holds what the readers said, so a ruling makes them read again. ${asked.length ? `That sends the objective and the field names once more to ${asked.join(", ")}.` : "No planning model is asked."} If they answer differently, the ruling may no longer fit.`}
    </p>
  );
}

interface QuestionProps {
  dispute: DisputeView;
  disabled: boolean;
  planning: boolean;
  onRule: (answer: string | null, block: HTMLElement | null) => void;
  onWithdraw: (block: HTMLElement | null) => void;
}

function Question({ dispute: d, disabled, planning, onRule, onWithdraw }: QuestionProps) {
  const block = React.useRef<HTMLDivElement>(null);
  const form = d.kind === "destination";
  const heading = `ruling-${d.itemId.replace(/[^\w-]/g, "-")}`;
  const why = d.status === "ruled" ? null : whyAPerson(d.note);
  const name = form ? "which form this objective is about" : `requirement ${d.requirement?.number ?? d.itemId}`;
  return (
    <div ref={block} tabIndex={-1} role="group" aria-labelledby={heading} className="rounded-md border border-line bg-surface focus:outline-none focus-visible:ring-2 focus-visible:ring-ink/40" data-testid="dispute" data-item={d.itemId} data-kind={d.kind} data-status={d.status}>
      <div className="space-y-1 px-3 py-2.5">
        <h4 id={heading} className="text-sm font-medium text-ink">
          {form ? (
            "Which form is this objective about?"
          ) : (
            <>
              Requirement {d.requirement?.number ?? d.itemId}
              {d.requirement ? <span className="font-normal">: {d.requirement.text}</span> : null}
            </>
          )}
        </h4>
        {why ? (
          <p className="text-xs leading-relaxed text-graphite" data-testid="needs-a-person">
            {why}
          </p>
        ) : null}
        {d.status === "unmet" && d.ruling ? (
          <p className="text-xs leading-relaxed text-ink" data-testid="unmet-ruling">
            Still open. {who(d.ruling.by)} ruled for “{d.ruling.label ?? d.ruling.answer}” on {when(d.ruling.at)}, but the plan could not follow: {whyUnmet(d.note)}.
          </p>
        ) : null}
        {d.status === "unfounded" ? (
          <p className="text-xs leading-relaxed text-graphite">{planning ? "The ruling was taken back; the plan is being made again." : "Still open. The plan follows a ruling that is not on record. Edit the objective and plan again to see the question."}</p>
        ) : null}
        {d.status === "ruled" && d.ruling ? <Ruled dispute={d} ruling={d.ruling} /> : null}
      </div>
      {d.options.length ? (
        <ul className="divide-y divide-line border-t border-line" aria-label={`Options for ${name}`}>
          {d.options.map((o) => (
            <Option key={o.answer} option={o} form={form} name={name} isMine={d.status === "unmet" && d.ruling?.answer === o.answer} disabled={disabled} onRule={() => onRule(o.answer, block.current)} />
          ))}
          {form ? null : (
            <li className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2 px-3 py-2.5" data-testid="dispute-none">
              <div className="min-w-0 flex-1 basis-44 text-xs leading-relaxed text-graphite">
                <p className="text-[13px] text-ink">No field on this list</p>
                <p>{YOURS}</p>
              </div>
              <Button size="sm" variant="outline" disabled={disabled} onClick={() => onRule(null, block.current)}>
                None of these: I do this myself
              </Button>
            </li>
          )}
        </ul>
      ) : null}
      {(d.status === "ruled" || d.status === "unmet") && d.ruling ? (
        <div className="border-t border-line px-3 py-2.5">
          <Button size="sm" variant="outline" disabled={disabled} onClick={() => onWithdraw(block.current)} aria-label={`${d.status === "ruled" ? "Change my ruling" : "Take my ruling back"}: ${name}`} data-testid="change-ruling">
            {d.status === "ruled" ? "Change my ruling" : "Take my ruling back"}
          </Button>
        </div>
      ) : null}
    </div>
  );
}

function Option({ option: o, form, name, isMine, disabled, onRule }: { option: DisputeOption; form: boolean; name: string; /** What a person ruled for, and the plan could not follow. */ isMine: boolean; disabled: boolean; onRule: () => void }) {
  // The form that no plan ends on is "no plan": there is nothing to use.
  const verb = !form ? "Use this field" : o.answer === "" ? "Leave it without a plan" : "Use this form";
  return (
    <li className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2 px-3 py-2.5" data-testid="dispute-option" data-elsewhere={o.elsewhere}>
      <div className="min-w-0 flex-1 basis-44 text-xs leading-relaxed text-graphite [overflow-wrap:anywhere]">
        <p className="text-[13px] text-ink">{o.label}</p>
        <p>Named by {o.readers.join(", ")}</p>
        {o.asPlanned ? <p>As planned now</p> : null}
        {o.elsewhere ? <p>On another form: this plan cannot fill it</p> : null}
        {isMine ? <p>This is the ruling the plan could not follow</p> : null}
      </div>
      {o.elsewhere || isMine ? null : (
        <Button size="sm" variant="outline" disabled={disabled} onClick={onRule} aria-label={`${verb}: ${o.label}, for ${name}`}>
          {verb}
        </Button>
      )}
    </li>
  );
}

function Ruled({ dispute: d, ruling }: { dispute: DisputeView; ruling: NonNullable<DisputeView["ruling"]> }) {
  const also = consequences(d.note);
  return (
    <div className="text-xs leading-relaxed text-graphite [overflow-wrap:anywhere]" data-testid="ruled">
      <p className="text-[13px] text-ink">
        {who(ruling.by)} ruled on {when(ruling.at)}: {ruling.answer === null ? "none of these, a person does this" : (ruling.label ?? ruling.answer)}
      </p>
      <p>{ruling.answer === null ? YOURS : d.kind === "destination" ? "The plan ends on this form." : "The plan has the requirement in this field."}</p>
      {also ? <p data-testid="ruling-consequences">Note: {capital(also)}.</p> : null}
    </div>
  );
}
