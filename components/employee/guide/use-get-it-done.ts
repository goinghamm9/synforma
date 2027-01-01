"use client";
import { useCallback, useEffect, useRef, useState } from "react";
import { toast } from "sonner";
import type { RemoteDecider } from "@/lib/synforma/decisions";
import { endText, finished, statementText, storedPayload, undecidedText } from "@/lib/synforma/engine/judgment";
import { performedControls } from "@/lib/synforma/engine/ledger";
import { asHeldNow, liveCommit, runWorkflow, shownValues, type ShownValues } from "@/lib/synforma/engine/runner";
import { sameControlName } from "@/lib/synforma/engine/trust";
import { useSynforma } from "@/lib/synforma/store";
import type { Action, ApprovalBox, ApprovalField, ApprovalRequest, AssistancePreference, ControlIdentity, Program, Requirement, Workflow } from "@/lib/synforma/types";
import type { CurrentRun, GuideRefs, RecordEvent } from "./shared";
import type { GetItDoneState } from "./types";
import type { ApprovalsApi } from "./use-approvals";
import type { InterventionsApi } from "./use-interventions";
import type { OverlayApi } from "./use-overlay";

const IDLE_GID: GetItDoneState = { status: "idle", leftForYou: [], handledStepIds: [], stoppedBefore: null, error: null, submitted: [] };

/** The commit Synforma prepared and stopped before, waiting for the person's approval. */
interface PreparedCommit {
  commitStepId: string;
  actions: Action[];
  /** The routine values entered, with their sources. */
  entered: ApprovalField[];
  left: { requirementId: string | null; fieldName: string }[];
  /** Judgment requirements no field answers: approving states that the person has judged them. */
  statements: NonNullable<ApprovalRequest["statements"]>;
  /** Fields that hold something nobody decided. */
  undecided: NonNullable<ApprovalRequest["undecided"]>;
  /** The boxes of the commit screen, for the person to tick in the approval. */
  boxes: ApprovalBox[];
  targetName: string;
}

function isGetItDoneShortcut(e: KeyboardEvent): boolean {
  return (e.ctrlKey || e.metaKey) && e.shiftKey && !e.altKey && (e.key === "S" || e.key === "s" || e.code === "KeyS");
}

export interface GetItDoneApi {
  getItDone: GetItDoneState;
  /** Handle the routine steps from here and stop before the commit. */
  getItDoneNow: () => void;
  /** Re-open the approval for a run that stopped before the commit. */
  reopenApproval: () => void;
  /** After a Get It Done run: what the next run should feel like. */
  chooseNextTime: (preference: "teach_me" | "just_do_it") => void;
  /** Listen for Ctrl/Cmd+Shift+S on the application frame's document (re-attached on every page). */
  attachShortcut: (doc: Document) => void;
  /** startRun: forget the previous run's prepared commit. */
  beginRun: () => void;
  /** finishRun: detach the frame shortcut and drop the prepared commit. */
  endRun: () => void;
}

/**
 * Get It Done: Synforma handles the routine steps, leaves judgment fields to the
 * person, stops before the commit control and commits only after approval.
 */
export function useGetItDone({
  refs,
  program,
  workflow,
  requirements,
  context,
  personKeys,
  record,
  currentRun,
  approvals,
  dismissIntervention,
  setCursor,
  setPreferenceState,
  decider,
}: {
  refs: GuideRefs;
  program: Program;
  workflow: Workflow;
  requirements: Requirement[];
  context: Record<string, string>;
  personKeys: readonly string[];
  record: RecordEvent;
  currentRun: CurrentRun;
  approvals: Pick<ApprovalsApi, "requestApproval" | "hasPending">;
  dismissIntervention: InterventionsApi["dismissIntervention"];
  setCursor: OverlayApi["setCursor"];
  setPreferenceState: (preference: AssistancePreference) => void;
  /** Decision model for Get It Done runs; null → lexical rules only. */
  decider: RemoteDecider | null;
}): GetItDoneApi {
  const { driverRef, runIdRef, phaseRef, currentStepRef, interventionRef, assistingRef, observerRef, preferenceRef, getItDoneRef, ledgerRef } = refs;
  const { requestApproval, hasPending } = approvals;
  const [getItDone, setGid] = useState<GetItDoneState>(IDLE_GID);
  const gidRef = useRef<PreparedCommit | null>(null);
  const keyDocRef = useRef<Document | null>(null);
  const shortcutRef = useRef<() => void>(() => {});

  const commitNow = useCallback(async (approved: ControlIdentity | undefined, approvedValues: ShownValues, ticked: string[]) => {
    const driver = driverRef.current;
    const id = runIdRef.current;
    const g = gidRef.current;
    if (!driver || !id || !g || assistingRef.current || phaseRef.current !== "running") return;
    const step = workflow.steps.find((s) => s.id === g.commitStepId);
    if (!step) return;
    assistingRef.current = "get_it_done";
    setGid((prev) => ({ ...prev, status: "committing", error: null }));
    driver.paceMs = 250;
    const before = ledgerRef.current.length;
    /** What the person reads when the commit did not go through as asked. Once something was submitted, it cannot be prepared again. */
    const stopped = (text: string) => {
      const through = performedControls(ledgerRef.current.slice(before)).some((c) => !c.keptFormOpen);
      const title = through ? `Synforma did not finish "${step.title}"` : "Synforma could not commit";
      record("note", { via: "get_it_done", commitFailed: text }, step.id, `${title}: ${text}`);
      toast.error(title, { description: text });
      if (through) gidRef.current = null;
      setGid((prev) => ({ ...prev, status: through ? "idle" : "ready", error: text, submitted: performedControls(ledgerRef.current) }));
    };
    // Only the actions from the commit control onward: the routine run already did the rest of this step.
    const trimmed: Workflow = { ...workflow, steps: workflow.steps.map((s) => (s.id === step.id ? { ...s, actions: g.actions } : s)) };
    try {
      const result = await runWorkflow({
        driver,
        workflow: trimmed,
        requirements,
        context,
        personKeys,
        actor: "human",
        // The person approved one live control a moment ago. If another one is there by now, the runner asks about that one.
        // What was left is the person's: nothing is entered there, not even to repair the form.
        policy: { commits: "ask", scope: "all", steps: [step.id], approved, approvedValues, ticked, leave: g.left.map((l) => l.fieldName).filter((name) => !ticked.includes(name)) },
        decider: decider ?? undefined,
        values: useSynforma.getState().valuesOf({ programId: program.id }),
        ledger: { runId: id, programId: program.id },
        earlier: [...ledgerRef.current],
        hooks: {
          onLedger: (entry) => ledgerRef.current.push(entry),
          onEvent: (type, data, sid, message) => {
            if (type === "step_entered" || type === "step_completed" || type === "run_completed") return;
            record(type, { ...(data ?? {}), via: "get_it_done", commit: true }, sid ?? step.id, message);
          },
          requestApproval: (req) => requestApproval(req),
        },
      });
      const run = currentRun();
      if (run && result.regroundings) useSynforma.getState().updateRun(run.id, { regroundings: run.regroundings + result.regroundings });
      if (!finished(result, true)) stopped(endText(result, performedControls(ledgerRef.current)));
      else {
        record("note", { via: "get_it_done", committed: step.title }, step.id, `Synforma committed "${step.title}" after approval`);
        useSynforma.getState().addAudit({ actor: "synforma", action: "get it done committed", target: g.targetName, runId: id, programId: program.id });
        gidRef.current = null;
        setGid((prev) => ({ ...prev, status: "idle" }));
      }
    } catch (e) {
      stopped(endText({ outcome: "failed", error: e instanceof Error ? e.message : String(e), consequential: [] }, performedControls(ledgerRef.current)));
    } finally {
      assistingRef.current = null;
      driver.paceMs = 300;
      setCursor(null);
      observerRef.current?.touch();
    }
  }, [assistingRef, context, currentRun, decider, driverRef, ledgerRef, observerRef, personKeys, phaseRef, program.id, record, requestApproval, requirements, runIdRef, setCursor, workflow]);

  const openGetItDoneApproval = useCallback(() => {
    const g = gidRef.current;
    const id = runIdRef.current;
    const driver = driverRef.current;
    if (!g || !id || !driver || phaseRef.current !== "running" || hasPending()) return;
    const { page } = driver.snapshot();
    // A box the person has ticked in the application since is theirs already.
    const boxes = g.boxes.filter((b) => !page.fields.some((f) => f.key === b.key && f.checked));
    const leftNames = g.left.map((l) => l.fieldName).filter((name) => !g.boxes.some((b) => b.name === name));
    const undecided = g.undecided.filter((u) => !leftNames.includes(u.name));
    const nothingLeft = !leftNames.length && !g.statements.length && !undecided.length && !boxes.length;
    // The request names the control that is on the screen now; without one the runner asks once it finds it.
    const control = liveCommit(driver, g.actions[0]) ?? undefined;
    const entered = asHeldNow(page, g.entered);
    const shown = shownValues(page, entered);
    const name = control?.name ?? g.targetName;
    const plannedName = sameControlName(name, g.targetName) ? undefined : g.targetName;
    record("approval_requested", { via: "get_it_done", payload: storedPayload(entered), sources: Object.fromEntries(entered.map((f) => [f.label, f.source])), leftForYou: leftNames, ...(boxes.length ? { boxes: boxes.map((b) => b.name) } : {}), ...(undecided.length ? { undecided: undecided.map((u) => u.name) } : {}), ...(g.statements.length ? { statements: g.statements.map((s) => s.requirementId) } : {}), control: name, ...(plannedName ? { plannedName } : {}) }, g.commitStepId, `Approval requested: ${name}`);
    void requestApproval(
      {
        stepId: g.commitStepId,
        title: name,
        control,
        dialogText: driver.locate(g.actions[0])?.dialogText,
        plannedName,
        commit: true,
        summary: [`Synforma prepared the routine fields and stopped before "${name}".`, leftNames.length ? `Left for you: ${leftNames.join(", ")}.` : nothingLeft ? "Nothing was left for you." : "", ...g.statements.map(statementText), undecidedText(undecided), `Approving commits the record in ${program.application.name}.`].filter(Boolean).join(" "),
        payload: Object.fromEntries(entered.map((f) => [f.label, f.value])),
        fields: entered,
        ...(g.statements.length ? { statements: g.statements } : {}),
        ...(undecided.length ? { undecided } : {}),
        ...(boxes.length ? { boxes } : {}),
      },
      {
        leftForYou: leftNames,
        denyLabel: leftNames.length ? "Let me finish first" : "Not yet",
        onDecision: (decision) => {
          if (decision !== "denied") {
            record("approval_granted", { via: "get_it_done" }, g.commitStepId, "Approval granted");
            void commitNow(control, shown, typeof decision === "object" ? boxes.filter((b) => decision.ticked.includes(b.key)).map((b) => b.name) : []);
          } else {
            record("approval_denied", { via: "get_it_done", deferred: true }, g.commitStepId, "Approval deferred: the person will finish first");
          }
        },
      },
    );
  }, [commitNow, driverRef, hasPending, phaseRef, program.application.name, record, requestApproval, runIdRef]);

  const getItDoneNow = useCallback(async () => {
    const driver = driverRef.current;
    const id = runIdRef.current;
    if (!driver || !id || phaseRef.current !== "running" || assistingRef.current || gidRef.current) return;
    const st = useSynforma.getState();
    const run = currentRun();
    if (!run) return;
    const fromIndex = currentStepRef.current ? currentStepRef.current.index : 0;
    const remaining = workflow.steps.filter((s) => s.index >= fromIndex);
    if (!remaining.length) return;
    const commitStep = remaining.find((s) => s.commit) ?? null;
    getItDoneRef.current = true;
    st.updateRun(id, { getItDone: true });
    record("note", { getItDone: true, fromStepId: remaining[0].id, steps: remaining.map((s) => s.id), preference: preferenceRef.current }, remaining[0].id, `Get It Done: Synforma handles the routine steps from "${remaining[0].title}" and stops before the commit`);
    st.addAudit({ actor: "human", action: "get it done", detail: `${remaining.length} step(s) from "${remaining[0].title}"`, runId: id, programId: program.id });
    if (interventionRef.current) dismissIntervention("resolved");
    assistingRef.current = "get_it_done";
    setGid({ ...IDLE_GID, status: "running", submitted: performedControls(ledgerRef.current) });
    driver.paceMs = 250;
    const left: { requirementId: string | null; fieldName: string }[] = [];
    const handled: string[] = [];
    const stopped: { label: string | null } = { label: null };
    try {
      const result = await runWorkflow({
        driver,
        workflow,
        requirements,
        context,
        personKeys,
        actor: "human",
        policy: { commits: "ask", scope: "routine", steps: remaining.map((s) => s.id) },
        decider: decider ?? undefined,
        values: useSynforma.getState().valuesOf({ programId: program.id }),
        ledger: { runId: id, programId: program.id },
        earlier: [...ledgerRef.current],
        hooks: {
          onLedger: (entry) => ledgerRef.current.push(entry),
          onEvent: (type, data, sid, message) => {
            if (type === "step_entered" || type === "step_completed" || type === "run_completed") return;
            if (type === "note" && data?.skippedJudgment) {
              left.push({ requirementId: typeof data.requirementId === "string" ? data.requirementId : null, fieldName: String(data.skippedJudgment) });
              setGid((prev) => ({ ...prev, leftForYou: [...left] }));
            }
            if (type === "note" && typeof data?.stoppedBeforeCommit === "string") stopped.label = data.stoppedBeforeCommit;
            record(type, { ...(data ?? {}), via: "get_it_done" }, sid, message);
          },
          onStep: (step, status) => {
            if (status === "entered") record("assist_requested", { via: "get_it_done", mode: step.mode, judgment: step.judgment, commit: step.commit }, step.id, `Synforma is handling "${step.title}"`);
            if (status === "completed") {
              record("assist_completed", { via: "get_it_done", outcome: "completed" }, step.id, step.commit ? `Synforma prepared "${step.title}" and stopped before the commit` : `Synforma handled "${step.title}"`);
              if (!handled.includes(step.id)) handled.push(step.id);
              setGid((prev) => ({ ...prev, handledStepIds: [...handled] }));
            }
            if (status === "failed") record("assist_completed", { via: "get_it_done", outcome: "failed" }, step.id, `Synforma could not finish "${step.title}"`);
          },
          // Only for a dialog that waits for an answer; the run stops before the commit.
          requestApproval: (req) => requestApproval(req),
        },
      });
      const fresh = currentRun();
      if (fresh && result.regroundings) useSynforma.getState().updateRun(fresh.id, { regroundings: fresh.regroundings + result.regroundings });
      if (result.outcome !== "completed") {
        const ended = endText(result, performedControls(ledgerRef.current));
        record("note", { via: "get_it_done", failed: ended, stepId: result.failedStepId ?? null }, result.failedStepId, `Get It Done stopped: ${ended}`);
        toast.error("Synforma could not finish the routine steps", { description: ended });
        setGid((prev) => ({ ...prev, status: "idle", error: ended }));
        return;
      }
      if (commitStep && stopped.label) {
        const label = stopped.label;
        const idx = commitStep.actions.findIndex((a) => a.label === label);
        const lastClick = commitStep.actions.map((a, i) => (a.kind === "click" ? i : -1)).filter((i) => i >= 0).pop() ?? commitStep.actions.length - 1;
        const actions = commitStep.actions.slice(idx >= 0 ? idx : lastClick);
        const targetName = actions[0]?.targetName ?? commitStep.anchor.elementName ?? commitStep.title;
        gidRef.current = { commitStepId: commitStep.id, actions, entered: result.entered ?? [], left, statements: result.statements ?? [], undecided: result.undecided ?? [], boxes: result.boxes ?? [], targetName };
        useSynforma.getState().addAudit({ actor: "synforma", action: "get it done stopped before commit", target: targetName, detail: left.length ? `left for the person: ${left.map((l) => l.fieldName).join(", ")}` : undefined, runId: id, programId: program.id });
        setGid((prev) => ({ ...prev, status: "ready", stoppedBefore: targetName }));
        assistingRef.current = null;
        openGetItDoneApproval();
      } else {
        setGid((prev) => ({ ...prev, status: "idle" }));
      }
    } catch (e) {
      const message = endText({ outcome: "failed", error: e instanceof Error ? e.message : String(e), consequential: [] }, performedControls(ledgerRef.current));
      record("note", { via: "get_it_done", failed: message }, currentStepRef.current?.id, `Get It Done failed: ${message}`);
      toast.error("Get It Done failed", { description: message });
      setGid((prev) => ({ ...prev, status: "idle", error: message }));
    } finally {
      assistingRef.current = null;
      driver.paceMs = 300;
      setCursor(null);
      observerRef.current?.touch();
    }
  }, [assistingRef, context, currentRun, currentStepRef, decider, dismissIntervention, driverRef, getItDoneRef, interventionRef, ledgerRef, observerRef, openGetItDoneApproval, personKeys, phaseRef, preferenceRef, program.id, record, requestApproval, requirements, runIdRef, setCursor, workflow]);

  const getItDoneNowSync = useCallback(() => {
    void getItDoneNow();
  }, [getItDoneNow]);

  const reopenApproval = useCallback(() => {
    if (!gidRef.current || phaseRef.current !== "running") return;
    openGetItDoneApproval();
  }, [openGetItDoneApproval, phaseRef]);

  const chooseNextTime = useCallback(
    (next: "teach_me" | "just_do_it") => {
      const st = useSynforma.getState();
      preferenceRef.current = next;
      setPreferenceState(next);
      st.setSettings({ assistancePreference: next });
      record("note", { learnNextTime: next === "teach_me", preference: next }, undefined, next === "teach_me" ? "Next run: teach me (the person wants to learn this)" : "Next run: just do it (Synforma keeps handling the routine)");
      st.addAudit({ actor: "human", action: "next run preference", detail: next.replace(/_/g, " "), runId: runIdRef.current ?? undefined, programId: program.id });
    },
    [preferenceRef, program.id, record, runIdRef, setPreferenceState],
  );

  // ─────────────── Ctrl/Cmd+Shift+S anywhere on the page (the panel or the application frame) ───────────────

  const onFrameKey = useCallback((e: KeyboardEvent) => {
    if (!isGetItDoneShortcut(e)) return;
    e.preventDefault();
    shortcutRef.current();
  }, []);

  const detachShortcut = useCallback(() => {
    const doc = keyDocRef.current;
    if (doc) doc.removeEventListener("keydown", onFrameKey, true);
    keyDocRef.current = null;
  }, [onFrameKey]);

  const attachShortcut = useCallback(
    (doc: Document) => {
      if (doc === keyDocRef.current) return;
      detachShortcut();
      keyDocRef.current = doc;
      doc.addEventListener("keydown", onFrameKey, true);
    },
    [detachShortcut, onFrameKey],
  );

  useEffect(() => {
    shortcutRef.current = () => {
      if (phaseRef.current !== "running") return;
      void getItDoneNow();
    };
  }, [getItDoneNow, phaseRef]);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!isGetItDoneShortcut(e)) return;
      e.preventDefault();
      shortcutRef.current();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);
  useEffect(() => () => detachShortcut(), [detachShortcut]);

  const beginRun = useCallback(() => {
    gidRef.current = null;
    setGid(IDLE_GID);
  }, []);

  const endRun = useCallback(() => {
    detachShortcut();
    gidRef.current = null;
    setGid((prev) => ({ ...prev, status: "idle", error: null }));
  }, [detachShortcut]);

  return { getItDone, getItDoneNow: getItDoneNowSync, reopenApproval, chooseNextTime, attachShortcut, beginRun, endRun };
}
