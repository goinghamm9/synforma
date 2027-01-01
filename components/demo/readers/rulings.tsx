"use client";
import * as React from "react";
import { PlannerWaitLine } from "@/components/planner/planner-wait-line";
import { Button } from "@/components/ui";
import { disputesOf, renewedRuling, withoutRuling, type DisputeOption, type DisputeView } from "@/lib/synforma/engine/disputes";
import type { DiscoveredState } from "@/lib/synforma/engine/explorer";
import type { PlannerWait } from "@/lib/synforma/planner/types";
import type { Program } from "@/lib/synforma/types";
import { ErrorNote, Note } from "../bits";
import { BARRED, capital, consequences, needsRuling, some, when, who, whyAPerson, whyUnfollowed, whyUnmet } from "./words";

export interface RulingsProps {
  program: Program;
  /** The program's discovered screens: they name what was ruled for. */
  states?: DiscoveredState[];
  /** Why nobody can rule while a run is under way, as a sentence; null when none is. */
  busy: string | null;
  /** Why a ruling could not take effect now, as a sentence; null when it can. */
  blocked?: string | null;
  /** The program is being planned again. */
  planning: boolean;
  /** The models that are being waited for meanwhile. */
  wait?: PlannerWait | null;
  awaited?: number;
  /** Planning after a ruling failed: the plan and the question are as they were. */
  error?: string | null;
  /** Who reads again after a ruling. "nobody" while the last plan is on this page; else the models, by name, that get the objective once more. */
  asksAgain: "nobody" | readonly string[];
  /** The same for "Plan again", which always makes a new plan; null while nobody knows. */
  asksForNewPlan: readonly string[] | null;
  onRule: (itemId: string, answer: string | null) => boolean;
  /** By the key of the question. */
  onWithdraw: (key: string) => boolean;
  onRenew: (key: string) => boolean;
  /** Keeps a plan that replaced the one the readers reported on. */
  onSetAside: () => boolean;
  /** Plans again from the objective and the stored discovery. */
  onPlanAgain: () => void;
}

const NO_STATES: DiscoveredState[] = [];
/** Something a person chose an option for, or can. */
const isQuestion = (d: DisputeView) => needsRuling(d) || d.status === "ruled" || Boolean(d.earlier);
/** Where the focus goes when the whole block is gone. */
export const EVIDENCE_HEADING = "evidence-heading";
/** Whether the plan has anything for a person to settle, or to take back. */
export const hasRulings = (program: Program): boolean => disputesOf(program).length > 0;

/** What a button under a question or a point does to the plan: whether it is made again. */
function plansAgain(program: Program, d: DisputeView): { remove: boolean; renew: boolean } {
  const { ruling } = d;
  return { remove: d.entry !== undefined && withoutRuling(program, d).plansAgain, renew: d.status === "imported" && ruling !== undefined && renewedRuling(program, { ...d, ruling }, "you").plansAgain };
}

const YOURS = "The requirement is yours: Synforma never chooses a value for it.";
const NOT_STORED = "Nothing was stored: the question has changed, or Synforma is at work. Look at it again.";

/**
 * What is open about a plan, and where a person settles it. Nothing here says which option is better: the order is the
 * field's name, every button looks the same, and the readers behind an option are named and not counted.
 */
export function Rulings({ program, states = NO_STATES, busy, blocked = null, planning, wait, awaited, error, asksAgain, asksForNewPlan, onRule, onWithdraw, onRenew, onSetAside, onPlanAgain }: RulingsProps) {
  const questions = React.useMemo(() => disputesOf(program, states), [program, states]);
  const [notStored, setNotStored] = React.useState(false);
  const top = React.useRef<HTMLDivElement>(null);
  const open = questions.filter((d) => d.status !== "ruled");
  const toRule = open.filter(needsRuling);
  const ruled = questions.length - open.length;
  const unmet = open.filter((d) => d.status === "unmet");
  const isAllStopped = open.some((d) => d.stops === "workflow");
  const again = React.useMemo(() => new Map(questions.map((d) => [d.key, plansAgain(program, d)])), [program, questions]);
  // Every button that has the plan made again, not only those of a question.
  const canPlanAgain = questions.some((d) => needsRuling(d) || again.get(d.key)!.remove || again.get(d.key)!.renew);
  const disabled = planning || Boolean(busy);
  /** What was pressed is gone a moment later, so the focus goes to what holds the answer, or to the heading above when all of it is gone. */
  const done = (stored: boolean, next: HTMLElement | null) => {
    setNotStored(!stored);
    next?.focus();
    requestAnimationFrame(() => {
      // Something has it already: the block that was pressed, or the question that is back.
      if (next?.isConnected || document.activeElement !== document.body) return;
      (top.current?.isConnected ? top.current : document.getElementById(EVIDENCE_HEADING))?.focus();
    });
  };
  // A question whose ruling was taken back is there again once the plan is made: the focus waits for it on the block.
  const backTo = React.useRef<string | null>(null);
  React.useEffect(() => {
    const block = top.current;
    if (!backTo.current || (document.activeElement !== block && document.activeElement !== document.body)) return;
    const back = Array.from(block?.querySelectorAll<HTMLElement>('[data-testid="dispute"]') ?? []).find((el) => el.dataset.item === backTo.current);
    if (!back) return;
    backTo.current = null;
    back.focus();
  }, [questions, planning]);
  const rest = open.length - toRule.length;
  const state = [
    ...(toRule.length ? [`${some(toRule.length, "question needs", "questions need")} your ruling`] : []),
    ...(rest ? [`${some(rest, toRule.length ? "other point is" : "point is", toRule.length ? "other points are" : "points are")} open`] : []),
    ...(open.length ? [] : ["No question is open"]),
    ...(ruled ? [`${some(ruled, "question")} ruled`] : []),
    ...(unmet.length ? [`the plan could not follow your ruling on ${unmet.map((d) => (d.requirement ? `requirement ${d.requirement.number}` : "the form")).join(", ")}`] : []),
  ].join("; ");
  const block = { disabled, blocked: blocked !== null, planning, program, questions };
  return (
    <div ref={top} tabIndex={-1} role="group" aria-labelledby="rulings-heading" className="space-y-3 rounded-lg border border-line-strong p-3 focus:outline-none focus-visible:ring-2 focus-visible:ring-ink/40" data-testid="rulings" data-open={open.length}>
      <div>
        <h3 id="rulings-heading" className="text-sm font-medium text-ink">
          Where readers disagree
        </h3>
        <p role="status" className="mt-0.5 text-xs text-graphite" data-testid="rulings-state">
          {planning ? "Planning again…" : `${state}.`}
        </p>
        {planning ? <PlannerWaitLine wait={wait} readers={awaited} /> : null}
      </div>
      {open.length ? (
        <p className="text-xs leading-relaxed text-graphite" data-testid="rulings-rule">
          Synforma does not choose between readers, and the order below is alphabetical.{" "}
          {isAllStopped ? "While this is open, no step runs by itself." : "While a question is open, no agent submits a record, and none enters a requirement that a question is about."}
          {toRule.length ? " On what you have not ruled, the rules’ own plan stands. A ruling changes the plan; it enters nothing in the application." : ""}
        </p>
      ) : null}
      {!canPlanAgain ? null : blocked ? (
        <div data-testid="rulings-blocked">
          <Note>{blocked}</Note>
        </div>
      ) : (
        <AsksAgain who={asksAgain} isBySeveral={Boolean(program.ensemble)} />
      )}
      {busy ? <Note>{busy}</Note> : null}
      {notStored ? (
        <p role="alert" className="text-xs text-signal">
          {blocked ? `Nothing was stored. ${blocked}` : NOT_STORED}
        </p>
      ) : null}
      {error ? <ErrorNote title="The plan was not made again" body={`${error}. The plan is the one from before.`} /> : null}
      {questions.map((d, i) => {
        const own = { ...block, question: d };
        // The block of a question is the same one before and after a ruling, and so the focus stays in it.
        const isFirst = questions.findIndex((x) => x.itemId === d.itemId && isQuestion(x)) === i;
        if (isQuestion(d))
          return (
            <Question
              key={isFirst ? `question ${d.itemId}` : d.key}
              {...own}
              onRule={(answer, at) => done(onRule(d.itemId, answer), at)}
              onWithdraw={(at) => {
                backTo.current = d.itemId;
                done(onWithdraw(d.key), at);
              }}
            />
          );
        return <Point key={d.key} {...own} plansAgain={again.get(d.key)!} asksForNewPlan={asksForNewPlan} onWithdraw={(at) => done(onWithdraw(d.key), at)} onRenew={(at) => done(onRenew(d.key), at)} onSetAside={(at) => done(onSetAside(), at)} onPlanAgain={onPlanAgain} />;
      })}
    </div>
  );
}

function AsksAgain({ who: asked, isBySeveral }: { who: RulingsProps["asksAgain"]; isBySeveral: boolean }) {
  return (
    <p className="text-xs leading-relaxed text-slate [overflow-wrap:anywhere]" data-testid="rulings-asks" data-asks={asked === "nobody" ? "nobody" : asked.length}>
      {asked === "nobody"
        ? "When you rule, or take a ruling back, the plan is made again from what the readers already said: nobody is asked a second time."
        : `${isBySeveral ? "This page no longer holds what the readers said, so a ruling, or one that is taken back or renewed, makes them read again." : "This plan is not the readers’. A ruling, or one that is taken back or renewed, has a new plan made."} ${asked.length ? `That sends the objective and the field names once more to ${asked.join(", ")}. If they answer differently, the plan may not follow the ruling, and the question stays open.` : "No model is asked."}`}
    </p>
  );
}

interface BlockProps {
  question: DisputeView;
  /** All of them, for why one is not followed. */
  questions: readonly DisputeView[];
  program: Program;
  disabled: boolean;
  /** A ruling could not take effect now. */
  blocked: boolean;
  planning: boolean;
}

const BLOCK = "rounded-md border border-line bg-surface focus:outline-none focus-visible:ring-2 focus-visible:ring-ink/40";
const idOf = (d: DisputeView) => `ruling-${d.key.replace(/[^\w-]/g, "-")}`;
const nameOf = (d: DisputeView) => (d.kind === "destination" ? "which form this objective is about" : d.kind === "plan" ? "the plan" : d.requirement ? `requirement ${d.requirement.number}` : d.ruling ? d.ruling.about : d.itemId);
/** What was ruled for, in words that come from the screens where they have any. */
const chosenIn = ({ ruling, chosen }: DisputeView) => (ruling?.answer === null ? "“None of these”" : `for “${chosen ?? ruling?.label ?? "a field that is on no discovered screen"}”`);

function Heading({ question: d, program }: { question: DisputeView; program: Program }) {
  const r = d.requirement;
  return (
    <>
      <h4 id={idOf(d)} className="text-sm font-medium text-ink [overflow-wrap:anywhere]">
        {d.kind === "destination" ? (
          "Which form is this objective about?"
        ) : !r ? (
          `Requirement ${d.itemId.replace(/^mapping:r?/, "")}`
        ) : r.wordedBy ? (
          `Requirement ${r.number}: where does this go?`
        ) : (
          <>
            Requirement {r.number}
            <span className="font-normal">: {r.text}</span>
          </>
        )}
      </h4>
      {r?.wordedBy ? (
        <div className="space-y-1 text-xs leading-relaxed text-graphite [overflow-wrap:anywhere]" data-testid="worded-by">
          <p>The objective: “{program.objectiveText}”</p>
          <p>The rules found no list in it. What a model made of it, in its own words:</p>
          <ul className="space-y-1 border-l border-line pl-3">
            {r.wordedBy.map((w, i) => (
              <li key={i}>
                {w.reader}: <q>{w.text}</q>
              </li>
            ))}
          </ul>
        </div>
      ) : null}
    </>
  );
}

function Question({ question: d, program, disabled, blocked, planning, onRule, onWithdraw }: BlockProps & { onRule: (answer: string | null, at: HTMLElement | null) => void; onWithdraw: (at: HTMLElement | null) => void }) {
  const at = React.useRef<HTMLDivElement>(null);
  const isForm = d.kind === "destination";
  const why = d.status === "ruled" ? null : whyAPerson(d);
  const name = nameOf(d);
  const locked = disabled || blocked;
  return (
    <div ref={at} tabIndex={-1} role="group" aria-labelledby={idOf(d)} className={BLOCK} data-testid="dispute" data-item={d.itemId} data-kind={d.kind} data-status={d.earlier ? "earlier" : d.status}>
      <div className="space-y-1 px-3 py-2.5">
        <Heading question={d} program={program} />
        {why ? (
          <p className="text-xs leading-relaxed text-graphite" data-testid="needs-a-person">
            {why}
          </p>
        ) : null}
        {d.earlier ? <p className="text-xs leading-relaxed text-graphite">Still open from the plan before. It can be ruled on after planning again.</p> : null}
        {d.status === "unmet" && d.ruling ? (
          <p className="text-xs leading-relaxed text-ink" data-testid="unmet-ruling">
            Still open. {who(d.ruling.by)} ruled {chosenIn(d)} on {when(d.ruling.at)}, but the plan could not follow: {whyUnmet(d.note)}.
          </p>
        ) : null}
        {d.status === "open" && d.ruling && !planning ? <p className="text-xs leading-relaxed text-ink">You ruled {chosenIn(d)}, and the plan was not made again since.</p> : null}
        {d.status === "ruled" && d.ruling ? <Ruled question={d} ruling={d.ruling} /> : null}
      </div>
      {d.options.length ? (
        <ul className="divide-y divide-line border-t border-line" aria-label={`Options for ${name}`}>
          {d.options.map((o) => (
            <Option key={o.answer} option={o} isForm={isForm} name={name} disabled={locked} onRule={d.earlier ? undefined : () => onRule(o.answer, at.current)} />
          ))}
          {isForm || d.earlier ? null : (
            <li className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2 px-3 py-2.5" data-testid="dispute-none">
              <div className="min-w-0 flex-1 basis-44 text-xs leading-relaxed text-graphite">
                <p className="text-[13px] text-ink">No field on this list</p>
                <p>The requirement is then yours: Synforma never chooses a value for it.</p>
              </div>
              <Button size="sm" variant="outline" disabled={locked} onClick={() => onRule(null, at.current)} aria-label={`None of these: I do this myself, for ${name}`}>
                None of these: I do this myself
              </Button>
            </li>
          )}
        </ul>
      ) : null}
      {d.now !== undefined ? (
        <p className="border-t border-line px-3 py-2 text-xs leading-relaxed text-graphite [overflow-wrap:anywhere]" data-testid="dispute-now">
          {isForm ? `The plan ends here now: ${d.now ?? "nowhere"}.` : d.now === null ? "The plan has this requirement in no field now." : `The plan has this requirement here now: ${d.now}.`}
        </p>
      ) : null}
      {(d.status === "ruled" || d.status === "unmet") && d.ruling ? (
        <div className="border-t border-line px-3 py-2.5">
          <Button size="sm" variant="outline" disabled={locked} onClick={() => onWithdraw(at.current)} aria-label={`${d.status === "ruled" ? "Change my ruling" : "Take my ruling back"}: ${name}`} data-testid="change-ruling">
            {d.status === "ruled" ? "Change my ruling" : "Take my ruling back"}
          </Button>
        </div>
      ) : null}
    </div>
  );
}

function Option({ option: o, isForm, name, disabled, onRule }: { option: DisputeOption; isForm: boolean; name: string; disabled: boolean; /** Absent for a question that cannot be ruled on now. */ onRule?: () => void }) {
  // The form that no plan ends on is "no plan": there is nothing to use.
  const verb = !isForm ? "Use this field" : o.answer === "" ? "Leave it without a plan" : "Use this form";
  return (
    <li className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2 px-3 py-2.5" data-testid="dispute-option" data-barred={o.barred ?? ""}>
      <div className="min-w-0 flex-1 basis-44 text-xs leading-relaxed text-graphite [overflow-wrap:anywhere]">
        <p className="text-[13px] text-ink">{o.label}</p>
        <p>Named by {o.readers.join(", ")}</p>
        {o.barred ? <p>{BARRED[o.barred]}</p> : null}
      </div>
      {o.barred || !onRule ? null : (
        <Button size="sm" variant="outline" disabled={disabled} onClick={onRule} aria-label={`${verb}: ${o.label}, for ${name}`}>
          {verb}
        </Button>
      )}
    </li>
  );
}

function Ruled({ question: d, ruling }: { question: DisputeView; ruling: NonNullable<DisputeView["ruling"]> }) {
  const also = consequences(d.note);
  return (
    <div className="text-xs leading-relaxed text-graphite [overflow-wrap:anywhere]" data-testid="ruled">
      <p className="text-[13px] text-ink">
        {who(ruling.by)} ruled on {when(ruling.at)}: {ruling.answer === null ? "none of these, a person does this" : (d.chosen ?? ruling.answer)}
      </p>
      <p>{ruling.answer === null ? YOURS : d.kind !== "destination" ? "The plan has the requirement in this field." : ruling.answer === "" ? "The program stays without a plan." : "The plan ends on this form."}</p>
      {also ? <p data-testid="ruling-consequences">Note: {capital(also)}.</p> : null}
    </div>
  );
}

const TITLE: Partial<Record<DisputeView["status"], string>> = {
  unfollowed: "A ruling that this plan does not follow",
  imported: "A ruling from an imported file",
  unfounded: "A ruling that is not on record",
  unreadable: "Something that cannot be read",
  replaced: "The plan was replaced",
};

const Settle = ({ label, name, disabled, onPress }: { label: string; name: string; disabled: boolean; onPress: () => void }) => (
  <Button size="sm" variant="outline" disabled={disabled} onClick={onPress} aria-label={`${label}: ${name}`}>
    {label}
  </Button>
);

/** What is open without options to choose from: what it is, why it is open, and what settles it. */
function Point({ question: d, questions, program, disabled, blocked, planning, plansAgain: again, asksForNewPlan: asked, onWithdraw, onRenew, onSetAside, onPlanAgain }: BlockProps & Record<"onWithdraw" | "onRenew" | "onSetAside", (at: HTMLElement | null) => void> & { plansAgain: { remove: boolean; renew: boolean }; asksForNewPlan: RulingsProps["asksForNewPlan"]; onPlanAgain: () => void }) {
  const at = React.useRef<HTMLDivElement>(null);
  const r = d.ruling;
  const about = d.requirement ? `requirement ${d.requirement.number} (“${d.requirement.text}”)` : d.kind === "destination" ? "which form the objective is about" : r ? `“${r.about}”` : "the plan";
  const text = (() => {
    switch (d.status) {
      case "unfollowed":
        return `${who(r!.by)} ruled ${chosenIn(d)} on ${when(r!.at)}, about ${about}. ${whyUnfollowed(program, d, questions)}, so the ruling has no effect. It stays open until you remove it${d.requirement ? ", or rule on the question again" : ""}.`;
      case "imported":
        return `Whoever made the file ruled ${chosenIn(d)} on ${when(r!.at)}, about ${about}. It is not your ruling until you renew it.`;
      case "unfounded":
        return planning ? "The ruling was taken back; the plan is being made again." : `The plan follows a ruling about ${about} that nobody here has on record. Plan again to see the question.`;
      case "replaced":
        return "The readers reported on another plan than the program has now, so nothing they said counts for this one. Keep this plan without their report, or plan again from the objective.";
      default:
        return d.entry !== undefined ? `A ruling about ${about} is stored and cannot be read, so nobody can say what was decided.` : d.itemId ? `The readers left a question open about ${about}, and it cannot be read. Plan again to see it.` : "What the readers of this plan said is stored and cannot be read, so nobody can say what is open. Plan again.";
    }
  })();
  const name = nameOf(d);
  const canPlan = d.status === "replaced" || d.status === "unfounded" || (d.status === "unreadable" && d.entry === undefined);
  return (
    <div ref={at} tabIndex={-1} role="group" aria-labelledby={idOf(d)} className={`${BLOCK} px-3 py-2.5 text-xs leading-relaxed text-graphite`} data-testid="open-point" data-item={d.itemId} data-status={d.status}>
      <h4 id={idOf(d)} className="text-sm font-medium text-ink">
        {TITLE[d.status]}
      </h4>
      <p className="mt-0.5 [overflow-wrap:anywhere]">{text}</p>
      <div className="mt-2 flex flex-wrap gap-2">
        {d.status === "imported" ? <Settle name={name} disabled={disabled || (blocked && again.renew)} label="Make it my ruling" onPress={() => onRenew(at.current)} /> : null}
        {d.entry !== undefined ? <Settle name={name} disabled={disabled || (blocked && again.remove)} label="Remove this ruling" onPress={() => onWithdraw(at.current)} /> : null}
        {d.status === "replaced" ? <Settle name={name} disabled={disabled} label="Keep this plan" onPress={() => onSetAside(at.current)} /> : null}
        {canPlan ? <Settle name={name} disabled={disabled} label="Plan again" onPress={onPlanAgain} /> : null}
      </div>
      {canPlan ? (
        <p className="mt-2 [overflow-wrap:anywhere]" data-testid="plan-again-asks">
          {!asked ? "“Plan again” asks the models the server names, and Synforma does not know yet which." : asked.length ? `“Plan again” makes a new plan and sends the objective and the field names to ${asked.join(", ")}.` : "“Plan again” makes a new plan. No model is asked."}
        </p>
      ) : null}
    </div>
  );
}
