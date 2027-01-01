"use client";
import { Hourglass } from "lucide-react";
import { useSecondsWhile } from "@/components/demo/use-elapsed";
import { plannerVendor } from "@/lib/synforma/planner";
import type { PlannerWait } from "@/lib/synforma/planner/types";
import { cn } from "@/lib/utils";

const PURPOSE: Record<PlannerWait["task"], string> = {
  parseObjective: "read the objective",
  mapFields: "match the requirements to fields",
  diagnose: "assess what is in the way",
  composeAssistance: "word the assistance",
};

/**
 * Says that Synforma is waiting for a model, for how long, and when the rules take over; of several readers, how many are
 * waited for and that the plan goes on without those who are late. Nothing when no call is under way.
 */
export function PlannerWaitLine({ wait, readers, className }: { wait: PlannerWait | null | undefined; /** How many models several readers are waiting for. */ readers?: number; className?: string }) {
  const seconds = useSecondsWhile(Boolean(wait), wait?.since);
  if (!wait) return null;
  const several = wait.kind === "ensemble";
  const whom = several ? (readers ? `${readers} ${readers === 1 ? "reader" : "readers"}` : "the readers") : wait.kind === "open" ? "the open model" : plannerVendor(wait.kind);
  const limit = Math.round(wait.deadlineMs / 1000);
  return (
    <p className={cn("text-xs leading-relaxed text-slate", className)} data-testid="planner-wait" data-task={wait.task} role="status">
      <Hourglass className="mr-1 inline-block h-3 w-3 align-[-2px]" aria-hidden="true" />
      Waiting for {whom} to {PURPOSE[wait.task]}
      {/* Not announced: a screen reader would read the whole line again every second. */}
      <span className="mono-data" aria-hidden="true" data-testid="planner-wait-seconds">
        {" "}
        · {seconds} s
      </span>
      . {several ? `The plan goes on with those that have answered, after ${limit} s at the latest.` : `Without an answer the built-in rules take over, after ${limit} s at the latest.`}
    </p>
  );
}
