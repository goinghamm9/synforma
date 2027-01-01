"use client";
import * as React from "react";
import { useSynforma } from "@/lib/synforma/store";
import { PanelSkeleton } from "./bits";
import { asksAgain, asksForNewPlan, asksOnAccepting, toBeRead, whyNoAccepting, whyNoRuling } from "./session/can-rule";
import { acceptedFrom, storedProposals, storedReading } from "@/lib/synforma/engine/own-list";
import { useMissionSession } from "./session/context";
import { TargetPicker } from "./target-picker";
import { ConnectPanel } from "./phases/connect-panel";
import { ObjectivePanel } from "./phases/objective-panel";
import { DiscoverPanel } from "./phases/discover-panel";
import { UnderstandPanel } from "./phases/understand-panel";
import { ActPanel } from "./phases/act-panel";
import { GuidePanel } from "./phases/guide-panel";
import { AdaptPanel } from "./phases/adapt-panel";
import { MeasurePanel } from "./phases/measure-panel";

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
        program={program}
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
  const proposed = storedReading(program) ?? storedProposals(program).find((p) => p.requirements.length);
  const readers = { plannerStatus: s.plannerStatus, preference: settings.plannerPreference, hasDecider: s.hasDecider };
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
          blocked: whyNoRuling(program, readers),
          asksAgain: asksAgain(program, readers, s.deciderLabel),
          asksForNewPlan: asksForNewPlan(program, readers, s.deciderLabel),
          onRule: discovery.rule,
          onWithdraw: discovery.withdrawRuling,
          onRenew: discovery.renewRuling,
          onSetAside: discovery.setReportAside,
          // The panel is gone while this plans, and with it the button: afterwards the focus goes to where the button stood.
          onPlanAgain: () => void discovery.planAgain({ values: s.context, personKeys: s.personKeys }).then((isPlanned) => isPlanned && s.reviewEvidence()),
        }}
        reading={{
          blocked: act.state.status === "running" || synth.state.status === "running" ? "A run is under way. You can decide about the list when it has ended." : whyNoAccepting(readers),
          planning: discovery.state.status === "planning",
          wait: discovery.state.waiting,
          awaited: discovery.state.awaited,
          error: discovery.state.status === "error" ? discovery.state.error : null,
          asksOnAccepting: proposed ? asksOnAccepting(program, acceptedFrom(proposed, program.objectiveText, "you"), readers, s.deciderLabel) : [],
          asksToRead: asksForNewPlan(toBeRead(program), readers, s.deciderLabel),
          onAccept: discovery.accept,
          onReadAgain: () => void discovery.readAgain({ values: s.context, personKeys: s.personKeys }).then((isPlanned) => isPlanned && s.reviewEvidence()),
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
