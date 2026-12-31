"use client";
import { useCallback, useState } from "react";
import { toast } from "sonner";
import type { RemoteDecider } from "@/lib/synforma/decisions";
import { endText } from "@/lib/synforma/engine/judgment";
import { performedControls } from "@/lib/synforma/engine/ledger";
import { runWorkflow } from "@/lib/synforma/engine/runner";
import { useSynforma } from "@/lib/synforma/store";
import type { Requirement, Workflow } from "@/lib/synforma/types";
import type { CurrentRun, GuideRefs, RecordEvent } from "./shared";
import type { ApprovalsApi } from "./use-approvals";
import type { InterventionsApi } from "./use-interventions";
import type { OverlayApi } from "./use-overlay";

export interface AssistApi {
  assistingStepId: string | null;
  /** Synforma performs one step for the person (commits still ask for approval). */
  assistStep: (stepId: string) => Promise<void>;
}

/** Single-step assist: `runWorkflow` scoped to one step, recorded as an assist on the person's run. */
export function useAssist({
  refs,
  programId,
  workflow,
  requirements,
  context,
  personKeys,
  record,
  currentRun,
  requestApproval,
  dismissIntervention,
  setCursor,
  decider,
}: {
  refs: GuideRefs;
  programId: string;
  workflow: Workflow;
  requirements: Requirement[];
  context: Record<string, string>;
  personKeys: readonly string[];
  record: RecordEvent;
  currentRun: CurrentRun;
  requestApproval: ApprovalsApi["requestApproval"];
  dismissIntervention: InterventionsApi["dismissIntervention"];
  setCursor: OverlayApi["setCursor"];
  /** Decision model for the assist run; null → lexical rules only. */
  decider: RemoteDecider | null;
}): AssistApi {
  const { driverRef, runIdRef, phaseRef, interventionRef, assistingRef, observerRef, ledgerRef } = refs;
  const [assistingStepId, setAssistingStepId] = useState<string | null>(null);

  const assistStep = useCallback(
    async (stepId: string) => {
      const driver = driverRef.current;
      const id = runIdRef.current;
      const step = workflow.steps.find((s) => s.id === stepId);
      if (!driver || !id || !step || assistingRef.current || phaseRef.current !== "running") return;
      const st = useSynforma.getState();
      assistingRef.current = stepId;
      setAssistingStepId(stepId);
      record("assist_requested", { via: "assist", mode: step.mode, judgment: step.judgment, commit: step.commit, interventionId: interventionRef.current?.id ?? null }, stepId, `Asked Synforma to do "${step.title}"`);
      st.addAudit({ actor: "human", action: "assist requested", target: step.title, runId: id, programId });
      driver.paceMs = 300;
      try {
        const result = await runWorkflow({
          driver,
          workflow,
          requirements,
          context,
          personKeys,
          actor: "human",
          policy: { commits: st.settings.requireApprovalForCommit ? "ask" : "auto", scope: "all", steps: [stepId] },
          decider: decider ?? undefined,
          ledger: { runId: id, programId },
          hooks: {
            onLedger: (entry) => ledgerRef.current.push(entry),
            onEvent: (type, data, sid, message) => {
              // The observer already tracks the person's step progress; keep the runner's action-level trail.
              if (type === "step_entered" || type === "step_completed" || type === "run_completed") return;
              record(type, { ...(data ?? {}), via: "assist" }, sid ?? stepId, message);
            },
            requestApproval: (req) => requestApproval(req),
          },
        });
        // A click the application answered by keeping its form open did not finish the step, although every action was performed.
        const finished = result.outcome === "completed" && !result.consequential.at(-1)?.keptFormOpen;
        const left = (result.leftForYou ?? []).map((l) => l.name);
        const ended = endText(result, performedControls(ledgerRef.current));
        const outcome = finished ? "completed" : result.outcome === "completed" ? "failed" : result.outcome;
        record("assist_completed", { via: "assist", outcome, regroundings: result.regroundings, error: finished ? null : ended }, stepId, finished ? `Synforma did "${step.title}"${left.length ? `. Left for you: ${left.join(", ")}` : ""}` : `Synforma could not finish "${step.title}": ${ended}`);
        const run = currentRun();
        if (run && result.regroundings) useSynforma.getState().updateRun(run.id, { regroundings: run.regroundings + result.regroundings });
        useSynforma.getState().addAudit({ actor: "synforma", action: "assist completed", target: step.title, detail: `${outcome}${result.regroundings ? ` · ${result.regroundings} re-grounding${result.regroundings === 1 ? "" : "s"}` : ""}`, runId: id, programId });
        if (!finished) toast.error(`Synforma could not finish "${step.title}"`, { description: ended });
        else if (interventionRef.current?.stepId === stepId) dismissIntervention("resolved");
      } catch (e) {
        const message = endText({ outcome: "failed", error: e instanceof Error ? e.message : String(e), consequential: [] }, performedControls(ledgerRef.current));
        record("assist_completed", { via: "assist", outcome: "failed", error: message }, stepId, `Assist failed: ${message}`);
        toast.error("Assist failed", { description: message });
      } finally {
        assistingRef.current = null;
        setAssistingStepId(null);
        setCursor(null);
        observerRef.current?.touch();
      }
    },
    [assistingRef, context, currentRun, decider, dismissIntervention, driverRef, interventionRef, ledgerRef, observerRef, personKeys, phaseRef, programId, record, requestApproval, requirements, runIdRef, setCursor, workflow],
  );

  return { assistingStepId, assistStep };
}
