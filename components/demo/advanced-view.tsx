"use client";
import * as React from "react";
import { askedFor, modelName, READER_JOBS } from "@/lib/synforma/models/participants";
import { useSynforma } from "@/lib/synforma/store";
import { PanelSkeleton } from "./bits";
import type { RulingsProps } from "./readers/rulings";
import { lastPlanOf } from "./session/last-plan";
import { useMissionSession } from "./session/context";
import type { MissionSession } from "./session/use-mission-session";
import { TargetPicker } from "./target-picker";
import { ConnectPanel } from "./phases/connect-panel";
import { ObjectivePanel } from "./phases/objective-panel";
import { DiscoverPanel } from "./phases/discover-panel";
import { UnderstandPanel } from "./phases/understand-panel";
import { ActPanel } from "./phases/act-panel";
import { GuidePanel } from "./phases/guide-panel";
import { AdaptPanel } from "./phases/adapt-panel";
import { MeasurePanel } from "./phases/measure-panel";

/** Who reads again when a person rules now: nobody while the last plan is on this page, else the models the server names and the decision model. */
function asksAgain({ program, plannerStatus, deciderLabel, settings }: MissionSession): RulingsProps["asksAgain"] {
  if (program && lastPlanOf(program)) return "nobody";
  const models = settings.plannerPreference === "heuristic" ? [] : READER_JOBS.flatMap((job) => askedFor(plannerStatus, job).map(modelName));
  return [...new Set([...models, ...(deciderLabel ? [deciderLabel] : [])])];
}

/** The eight-phase operator's view: one panel per phase, driven by the shared session. */
export function AdvancedView() {
  const s = useMissionSession();
  const { ready, phase, program, connection, discovery, act, synth, trust, setPhase, plannerLabel, plannerName, settings } = s;
  const engineBusy = discovery.state.status === "running" || act.state.status === "running" || synth.state.status === "running" || s.uiBusy;
  const states = useSynforma((st) => (program ? st.discoveries[program.id] : undefined));
  const graphForPreview = discovery.liveGraph ?? s.storeGraph;

  if (!ready) return <PanelSkeleton />;
  if (phase === "connect")
    return (
      <ConnectPanel
        status={connection.status}
        info={connection.info}
        error={connection.error}
        since={connection.since}
        attempt={connection.attempt}
        crashed={connection.crashed}
        appName={s.target.name}
        baseUrl={s.target.baseUrl}
        version={s.target.version}
        replicaNote={s.target.replicaNote}
        picker={<TargetPicker targets={s.targets} value={s.target.id} onChange={s.setTarget} locked={Boolean(program)} />}
        onConnect={() => void connection.connect(s.target)}
        onResetData={() => void connection.resetTargetData(s.target)}
        onContinue={() => setPhase("objective")}
      />
    );
  if (phase === "objective")
    return (
      <ObjectivePanel
        key={program?.id ?? s.target.id}
        objective={program?.objectiveText ?? s.target.objective}
        context={s.context}
        personKeys={s.personKeys}
        contextFields={s.target.contextFields}
        hasDiscovery={Boolean(program?.discovery?.endedAt)}
        plannerLabel={plannerLabel}
        busy={discovery.state.status === "running" || discovery.state.status === "planning"}
        onStart={(o, w, m) => void discovery.start(o, w, m)}
        onBack={() => setPhase("connect")}
      />
    );
  if (phase === "discover")
    return (
      <DiscoverPanel
        state={discovery.state}
        program={program}
        liveGraph={graphForPreview}
        plannerLabel={plannerLabel}
        plannerName={plannerName}
        engineBusy={engineBusy}
        onStop={discovery.stop}
        onRestart={discovery.restart}
        onContinue={() => setPhase("understand")}
      />
    );
  if (!program) return <PanelSkeleton />;
  if (phase === "understand")
    return (
      <UnderstandPanel
        program={program}
        graph={s.storeGraph}
        plannerLabel={plannerLabel}
        plannerName={plannerName}
        claims={trust.claims}
        contract={trust.contract}
        rulings={{
          busy: act.state.status === "running" || synth.state.status === "running" ? "A run is under way. It keeps the plan it started with, so you can rule when it has ended." : discovery.state.status === "running" ? "Synforma is exploring the application. You can rule when there is a plan again." : null,
          planning: discovery.state.status === "planning",
          wait: discovery.state.waiting,
          awaited: discovery.state.awaited,
          error: discovery.state.status === "error" ? discovery.state.error : null,
          asksAgain: asksAgain(s),
          onRule: discovery.rule,
          onWithdraw: discovery.withdrawRuling,
        }}
        states={states}
        onReviewEvidence={s.reviewEvidence}
        evidenceFocus={s.evidenceFocus}
        onValidateClaim={trust.validate}
        onContractChange={trust.setContract}
        onApproveContract={trust.approveContract}
        onApprove={s.approveProgram}
        onEdit={() => setPhase("objective")}
        onDiscover={() => setPhase("discover")}
      />
    );
  if (phase === "act")
    return (
      <ActPanel
        state={act.state}
        program={program}
        uiVariant={s.uiVariant}
        uiBusy={s.uiBusy}
        plannerName={plannerName}
        requireApproval={settings.requireApprovalForCommit}
        agentRuns={s.programRuns.filter((r) => r.actor === "agent")}
        ledger={s.programLedger}
        undo={s.undoable}
        undoing={trust.undoing}
        recording={s.recording}
        onRun={() => void act.run()}
        onStop={act.stop}
        onToggleUi={(v) => void s.toggleUi(v)}
        onOpenOutcome={(url) => void s.openOutcome(url)}
        onUndo={() => void s.undoLedger()}
        onReviewEvidence={s.reviewEvidence}
      />
    );
  if (phase === "guide")
    return <GuidePanel state={synth.state} program={program} runs={s.programRuns} events={s.programEvents} demonstration={s.demonstration} onRunSynthetic={() => void synth.run()} onStop={synth.stop} onOpenRun={s.setDrawerRun} />;
  if (phase === "adapt") return <AdaptPanel program={program} interventions={s.programInterventions} hypotheses={s.programHypotheses} runs={s.programRuns} events={s.programEvents} onGoGuide={() => setPhase("guide")} />;
  return (
    <MeasurePanel program={program} runs={s.programRuns} events={s.programEvents} audit={s.audit} hypotheses={s.programHypotheses} interventions={s.programInterventions} onOpenRun={s.setDrawerRun} onExport={s.exportJSON} onCopy={() => void s.copyJSON()} />
  );
}
