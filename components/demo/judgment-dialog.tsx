"use client";
import * as React from "react";
import { UserRound } from "lucide-react";
import { Button, Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle, Input, Textarea } from "@/components/ui";
import { requirementNumber } from "@/lib/synforma/engine/judgment";
import type { JudgmentAnswer, JudgmentField, JudgmentRequest, WorkflowStep } from "@/lib/synforma/types";

interface Props {
  request: JudgmentRequest | null;
  step?: WorkflowStep;
  onAnswer: (answer: JudgmentAnswer) => void;
}

/** Text inputs whose native control the browser already knows; anything else is plain text. */
const INPUT_TYPES = new Set(["date", "number", "email", "tel", "url", "time", "month", "week", "datetime-local", "password"]);

/** The choices of a field in the application's own order; a box has the two states it can take. Null for free text. */
function choicesOf(f: JudgmentField): { value: string; label: string }[] | null {
  if (f.role === "checkbox") return [{ value: "true", label: "Ticked" }, { value: "false", label: "Not ticked" }];
  if (f.role === "switch") return [{ value: "true", label: "On" }, { value: "false", label: "Off" }];
  return f.options?.map((o) => ({ value: o, label: o })) ?? null;
}

/** What the objective says about an answer: its own words, not advice. */
function expectationText(e: JudgmentField["requirements"][number]["expectation"]): string {
  const days = (n: number) => `${n} day${n === 1 ? "" : "s"}`;
  const said: string[] = [];
  if (e?.acceptedValues?.length) said.push(`accepts: ${e.acceptedValues.join(", ")}.`);
  if (e?.rejectedValues?.length) said.push(`does not accept: ${e.rejectedValues.join(", ")}.`);
  if (e?.withinDays) said.push(`asks for a date within ${days(e.withinDays)}.`);
  if (e?.atLeastDays) said.push(`asks for a date at least ${days(e.atLeastDays)} from today.`);
  if (e?.atMostDays) said.push(`asks for at most ${days(e.atMostDays)}.`);
  return said.map((s) => `The objective ${s}`).join(" ");
}

/** Neighbouring fields for the same requirements share one statement of them. */
function groupsOf(fields: JudgmentField[]): { ids: string; fields: JudgmentField[] }[] {
  const groups: { ids: string; fields: JudgmentField[] }[] = [];
  for (const f of fields) {
    const ids = [f.plain ? "plain" : "", ...f.requirements.map((r) => r.id)].join(" ");
    const last = groups[groups.length - 1];
    if (last?.ids === ids) last.fields.push(f);
    else groups.push({ ids, fields: [f] });
  }
  return groups;
}

function Field({ field, answer, describedBy, onChange }: { field: JudgmentField; answer: string | undefined; describedBy?: string; onChange: (value: string | undefined) => void }) {
  const id = React.useId();
  const choices = choicesOf(field);
  const chosen = choices?.find((c) => c.value === answer);
  const current = field.current === undefined ? undefined : (choices?.find((c) => c.value === field.current)?.label ?? field.current);
  const facts = [field.refused === undefined ? undefined : `The application did not accept what the field holds${field.refused ? `: ${field.refused.replace(/[.\s]+$/, "")}` : ""}`, field.requirements.length || field.plain ? undefined : "Its name or help text asks for a judgment", field.section, field.description, field.plannedName ? `Called “${field.plannedName}” when Synforma observed it` : undefined].filter(Boolean);
  const described = [describedBy, facts.length || current !== undefined ? `${id}-facts` : undefined].filter(Boolean).join(" ") || undefined;
  const text = { id, value: answer ?? "", "aria-describedby": described, autoComplete: "off", className: "mt-1.5", "data-testid": "judgment-text" };
  return (
    <fieldset className="min-w-0" aria-describedby={choices ? described : undefined} data-testid="judgment-field" data-requirement={field.requirements.map((r) => r.id).join(" ")} data-field={field.name} data-answered={Boolean(answer?.trim())}>
      <legend className="text-sm font-medium text-ink">{choices ? field.name : <label htmlFor={id}>{field.name}</label>}</legend>
      {described && described !== describedBy ? (
        <p id={`${id}-facts`} className="mt-0.5 text-xs text-slate">
          {facts.join(" · ")}
          {current !== undefined ? <span data-testid="judgment-current">{facts.length ? ". " : ""}In the form now: {current}</span> : null}
        </p>
      ) : null}
      {choices ? (
        <>
          <div className="scrollbar-thin mt-1.5 max-h-60 space-y-0.5 overflow-y-auto p-0.5">
            {choices.map((c) => (
              <label key={c.value} className="flex cursor-pointer items-start gap-2 py-1 text-sm text-ink" data-testid="judgment-option" data-value={c.value}>
                <input type="radio" name={id} value={c.value} checked={answer === c.value} onChange={() => onChange(c.value)} className="mt-0.5 h-4 w-4 shrink-0 accent-ink" />
                <span className="min-w-0 break-words">{c.label}</span>
              </label>
            ))}
          </div>
          <p className="mt-0.5 flex flex-wrap items-center gap-x-2 text-xs text-slate" data-testid="judgment-status">
            {chosen ? (
              <>
                <span>
                  Your answer: <span className="text-ink">{chosen.label}</span>
                </span>
                <button type="button" className="cursor-pointer underline underline-offset-2 hover:text-ink" onClick={() => onChange(undefined)} aria-label={`Clear your answer for ${field.name}`}>
                  Clear
                </button>
              </>
            ) : (
              "Not answered"
            )}
          </p>
        </>
      ) : field.role === "textarea" ? (
        <Textarea {...text} rows={3} onChange={(e) => onChange(e.target.value)} />
      ) : (
        <Input {...text} type={field.inputType && INPUT_TYPES.has(field.inputType) ? field.inputType : "text"} step={field.inputType === "number" ? "any" : undefined} onChange={(e) => onChange(e.target.value)} />
      )}
      {!choices && field.current && answer !== field.current ? (
        <button type="button" className="mt-1 cursor-pointer text-xs text-slate underline underline-offset-2 hover:text-ink" onClick={() => onChange(field.current)} data-testid="judgment-keep" aria-label={`Keep what the form holds in ${field.name}`}>
          Keep what the form holds
        </button>
      ) : null}
    </fieldset>
  );
}

function Question({ request, step, onAnswer }: Props & { request: JudgmentRequest }) {
  const id = React.useId();
  const [answers, setAnswers] = React.useState<Record<string, string | undefined>>({});
  const { fields } = request;
  const given = fields.flatMap((f) => (answers[f.key]?.trim() ? [[f.key, answers[f.key]!.trim()]] : []));
  const many = fields.length > 1;
  return (
    <>
      <DialogHeader>
        <DialogTitle className="flex items-center gap-2 text-base">
          <UserRound className="h-4 w-4 text-ink" aria-hidden="true" />
          Your call
        </DialogTitle>
        <DialogDescription>
          {many ? `${fields.length} fields need` : "One field needs"} {fields.some((f) => !f.plain) ? "your judgment" : "a value from you"}{step ? ` in step ${step.index + 1}, ${step.title}` : ""}. Synforma does not choose {many ? "these" : "this"}.
        </DialogDescription>
      </DialogHeader>
      <div className="scrollbar-thin -mx-1 mt-4 min-h-0 flex-1 space-y-5 overflow-y-auto px-1" data-testid="judgment-fields">
        {groupsOf(fields).map((g, i) => (
          <div key={i} className="space-y-3 rounded-lg border border-line p-3">
            {g.fields[0].requirements.length ? (
              <div id={`${id}-${i}`} className="space-y-1 text-xs leading-relaxed text-graphite">
                {g.fields[0].requirements.map((r) => (
                  <p key={r.id}>
                    <span className="font-medium text-ink">Requirement {requirementNumber(r.id)}:</span> {r.text} <span className="text-slate">{expectationText(r.expectation)}</span>
                  </p>
                ))}
              </div>
            ) : g.fields[0].plain ? (
              <p id={`${id}-${i}`} className="text-xs leading-relaxed text-graphite" data-testid="judgment-plain">
                This form needs your judgment, so Synforma makes up nothing that no requirement asks for.
              </p>
            ) : null}
            {g.fields.map((f) => (
              <Field key={f.key} field={f} answer={answers[f.key]} describedBy={f.requirements.length || f.plain ? `${id}-${i}` : undefined} onChange={(value) => setAnswers((a) => ({ ...a, [f.key]: value }))} />
            ))}
          </div>
        ))}
      </div>
      <p className="-mx-4 border-t border-line px-4 pt-3 text-xs text-graphite sm:-mx-6 sm:px-6" role="status" data-testid="judgment-progress">
        {given.length} of {fields.length} answered.
        {given.length && given.length < fields.length ? " What you leave open is yours to enter, and then you also submit it yourself." : ""}
      </p>
      <DialogFooter className="mt-3 gap-3 sm:items-start sm:justify-between sm:space-x-0">
        <div className="min-w-0 sm:max-w-[60%]">
          <Button variant="outline" className="w-full sm:w-auto" onClick={() => onAnswer(null)} aria-describedby={`${id}-leave`} data-testid="judgment-leave">
            I will enter it myself
          </Button>
          <p id={`${id}-leave`} className="mt-1.5 text-xs text-slate" data-testid="judgment-leave-note">
            Synforma fills the rest and stops before it submits. You submit it yourself.
          </p>
        </div>
        <Button onClick={() => onAnswer(Object.fromEntries(given))} disabled={!given.length} data-testid="judgment-submit">
          {many ? "Use my answers" : "Use my answer"}
        </Button>
      </DialogFooter>
    </>
  );
}

/**
 * The question an agent run puts to the person: the judgment fields that are on the screen, as the application shows
 * them now. Nothing is selected, and what the form already holds is stated as a fact. Closing it with Escape, by a click
 * outside or with the cross is "I will enter it myself"; none of them is an answer.
 */
export function JudgmentDialog({ request, step, onAnswer }: Props) {
  const content = React.useRef<HTMLDivElement>(null);
  return (
    <Dialog open={Boolean(request)} onOpenChange={(open) => !open && onAnswer(null)}>
      <DialogContent
        ref={content}
        className="flex max-h-[calc(100dvh-2rem)] flex-col p-4 sm:p-6"
        // The first option must not look chosen because it has the focus.
        onOpenAutoFocus={(e) => {
          e.preventDefault();
          content.current?.focus();
        }}
        data-testid="judgment-dialog"
      >
        {request ? <Question key={request.stepId + request.fields.map((f) => f.key).join("\n")} request={request} step={step} onAnswer={onAnswer} /> : null}
      </DialogContent>
    </Dialog>
  );
}
