"use client";
import { Badge } from "@/components/ui";
import { plannerKindOf, plannerLabel } from "@/lib/synforma/planner";
import type { PlannerStatus } from "@/lib/synforma/planner/protocol";
import type { PlannerKind } from "@/lib/synforma/types";

/** Honest planner label: which reasoning engine composes assistance right now. */
export function PlannerBadge({ kind, status }: { kind: PlannerKind; status: PlannerStatus | null }) {
  // The server can give each job its own model; this badge is about phrasing assistance.
  const job = kind === "heuristic" ? undefined : status?.jobs?.composeAssistance;
  if (job && !job.configured) {
    return (
      <Badge variant="muted" data-testid="planner-badge">
        Heuristic planner — no model phrases assistance
      </Badge>
    );
  }
  if (kind !== "heuristic") {
    return (
      <Badge variant="outline" className="max-w-full rounded-xl [overflow-wrap:anywhere]" data-testid="planner-badge">
        {job ? plannerLabel(plannerKindOf(job.provider), job) : plannerLabel(kind, status)}
      </Badge>
    );
  }
  const reason = !status ? "checking configuration" : status.configured ? "selected in settings" : "no API key configured";
  return (
    <Badge variant="muted" data-testid="planner-badge">
      Heuristic planner — {reason}
    </Badge>
  );
}
