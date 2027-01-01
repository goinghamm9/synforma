"use client";
import * as React from "react";
import type { ApprovalBox, ApprovalDecision, ApprovalRequest } from "@/lib/synforma/types";

/** The boxes of an approval while the person looks at it. Every request starts with none ticked. */
export function useApprovalBoxes(request: Pick<ApprovalRequest, "id" | "boxes"> | null) {
  const [state, setState] = React.useState<{ id?: string; ticked: string[] }>({ ticked: [] });
  const boxes = request?.boxes ?? [];
  const ticked = state.id === request?.id ? state.ticked : [];
  const toggle = (key: string) => setState({ id: request?.id, ticked: ticked.includes(key) ? ticked.filter((k) => k !== key) : [...ticked, key] });
  const missing = boxes.some((b) => b.required && !ticked.includes(b.key));
  const granted: ApprovalDecision = boxes.length ? { decision: "granted", ticked } : "granted";
  return { boxes, ticked, toggle, missing, granted };
}

/** The boxes of the commit screen in the application's words, for the person to tick. Synforma ticks those and no other. */
export function ApprovalBoxes({ boxes, ticked, toggle, missing }: Pick<ReturnType<typeof useApprovalBoxes>, "boxes" | "ticked" | "toggle" | "missing">) {
  const id = React.useId();
  if (!boxes.length) return null;
  const about = (b: ApprovalBox) => [b.section, b.statement ? "A statement you make" : undefined, b.required ? "The form does not go on without it" : "Not marked as required, but the application may still ask for it"].filter(Boolean).join(" · ");
  return (
    <fieldset className="min-w-0 rounded-lg border border-line px-3 py-2.5 text-sm" data-testid="approval-boxes">
      <legend className="px-1 text-xs text-slate">Yours to tick</legend>
      {boxes.map((b) => (
        <label key={b.key} className="flex cursor-pointer items-start gap-2 py-1" data-testid="approval-box" data-box={b.name} data-required={Boolean(b.required)}>
          <input type="checkbox" checked={ticked.includes(b.key)} onChange={() => toggle(b.key)} aria-describedby={`${id}-${b.key}`} className="mt-0.5 h-4 w-4 shrink-0 accent-ink" />
          <span className="min-w-0 break-words">
            <span className="text-ink">{b.name}</span>
            <span id={`${id}-${b.key}`} className="block text-xs text-slate">
              {about(b)}
            </span>
          </span>
        </label>
      ))}
      <p className="mt-1 text-xs text-slate" role="status" data-testid="approval-boxes-note">
        {missing ? "Tick what the form requires to approve, or deny and finish it yourself." : "Synforma ticks the boxes you tick here, and no other."}
      </p>
    </fieldset>
  );
}
