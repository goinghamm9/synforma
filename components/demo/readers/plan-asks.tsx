"use client";
import { asksForWording } from "../session/can-rule";
import { useMissionSession } from "../session/context";

/** Beside the buttons that plan for an objective: whom that asks. Nothing where several readers would not plan it, and nothing while nobody knows. */
export function PlanAsks({ text }: { text: string }) {
  const { program, plannerStatus, settings, hasDecider, deciderLabel } = useMissionSession();
  const asked = asksForWording(program, text, { plannerStatus, preference: settings.plannerPreference, hasDecider }, deciderLabel);
  if (!asked) return null;
  return (
    <p className="text-xs leading-relaxed text-slate [overflow-wrap:anywhere]" data-testid="plan-asks">
      {asked.length ? `Planning sends the objective, and the field names once it has a list, to ${asked.join(", ")}.` : "Several readings by the rules plan this. No model is asked."}
    </p>
  );
}
