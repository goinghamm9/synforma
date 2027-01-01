"use client";
import * as React from "react";
import { useSynforma } from "@/lib/synforma/store";
import type { RemoteDecider } from "@/lib/synforma/decisions";
import { summarizePlanDecisions } from "@/lib/synforma/decisions/planning";
import { afterEdit, disputesOf, renewedRuling, rulingEntries, rulingOn, storedFlags, storedRulings, withoutFlag, withoutRuling, withRuling, type AfterEdit, type DisputeView } from "@/lib/synforma/engine/disputes";
import { explore, type DiscoveredState } from "@/lib/synforma/engine/explorer";
import { readingSummary } from "@/lib/synforma/engine/model-activity";
import { acceptedFrom, storedProposals, storedReading } from "@/lib/synforma/engine/own-list";
import { earlierReading, planAgain, planProgram, readingEnd, type PlannedProgram } from "@/lib/synforma/engine/plan-program";
import { createPlanner, fetchPlannerStatus, plannerKindOf, plannerVendor, plannerWord, programPlannerKind, resolvePlannerKind } from "@/lib/synforma/planner";
import type { PlannerStatus } from "@/lib/synforma/planner/protocol";
import { askedFor, modelName } from "@/lib/synforma/models/participants";
import { cloneGraph, countByType, createGraph } from "@/lib/synforma/graph/work-graph";
import type { TargetApp } from "@/lib/synforma/targets";
import type { PlannerKind, Program, StoredRuling, WorkGraph } from "@/lib/synforma/types";
import { shortId } from "@/lib/utils";
import type { LogLevel, PhaseId } from "../types";
import { writePrefs } from "../demo-prefs";
import type { DiscoveryState } from "../phases/discover-panel";
import type { ConnectionApi } from "./use-connection";
import type { WorkContextInput } from "./use-work-context";
import { EMPTY_COUNTERS, INITIAL_DISCOVERY, appendLog, errorMessage, mkLine, patchProgram, stripPlan, versionWorkflow, type Replanned } from "./helpers";
import { forgetPlan, keepPlan, lastPlanOf } from "./last-plan";
import { planningFor, toBeRead, whyNoAccepting, whyNoRuling } from "./can-rule";

/** One model makes two calls a plan, and several readers up to ten; this keeps the last four to twenty plans of a program. */
const MAX_PLANNER_CALLS = 40;

export interface DiscoveryApi {
  state: DiscoveryState;
  /** The Work Graph as the explorer builds it (throttled); null when nothing is being discovered. */
  liveGraph: WorkGraph | null;
  /** Create or update the program, then crawl and plan ("discover") or re-plan from the stored discovery ("replan"). */
  start: (objectiveText: string, work: WorkContextInput, mode: "discover" | "replan") => Promise<void>;
  /** Plans the program again from its stored discovery. False when no plan came of it. */
  planAgain: (work: WorkContextInput) => Promise<boolean>;
  /** Has the objective read anew, in the same words: the accepted list, its rulings and its flags end. */
  readAgain: (work: WorkContextInput) => Promise<boolean>;
  /** Makes a reader's list of the objective the person's own, by its place among the proposals or the one that came with a file, and plans from it. */
  accept: (which: number | "stored") => boolean;
  stop: () => void;
  /** Crawl the current program again with its planner. */
  restart: () => void;
  /**
   * A person's choice where readers disagree: stored with the program, recorded, and followed by planning again, without
   * asking any reader while the last plan is still on this page. `answer` is one of the options; null is "none of these, I
   * do this myself". False when nothing was stored: no such open question, no such choice, or Synforma is at work.
   */
  rule: (itemId: string, answer: string | null) => boolean;
  /** Takes a ruling back, by the key of its question, and plans again when the plan rests on it. The question is open from that moment. False when there is none to take back. */
  withdrawRuling: (key: string) => boolean;
  /** Makes a ruling that came with an imported file the person's own. */
  renewRuling: (key: string) => boolean;
  /** The person keeps a plan that replaced the one the readers reported on: their report is set aside. */
  setReportAside: () => boolean;
  reset: () => void;
}

interface Options {
  target: TargetApp;
  connection: ConnectionApi;
  programId: string | null;
  plannerStatus: PlannerStatus | null;
  setPhase: (id: PhaseId) => void;
  setWork: (work: WorkContextInput) => void;
  /** Decision model for discovery (menu items) and planning (mappings, judgment); null → rules only. */
  decider: RemoteDecider | null;
}

/** What a new wording of the objective, or a new reading, changes in the program; stored with the plan that is made from it. */
interface Edit {
  changes: Partial<Program>;
  ended: string;
}
const endedBy = ({ lost }: AfterEdit): string => [...(lost.list ? [`the list accepted on ${new Date(lost.list.at).toISOString().slice(0, 10)}`] : []), ...lost.rulings.map((r) => `${r.about}: ${r.answer === null ? "done by a person" : (r.label ?? r.answer)}`), ...lost.flags.map((f) => `${f.text}: called a judgment by ${f.by.join(", ") || "a reader"}`)].join("; ");

/** Explorer run with live graph updates, planning and re-planning, and the discovery log. */
export function useDiscovery({ connection, programId, plannerStatus, setPhase, setWork, target, decider }: Options): DiscoveryApi {
  const { getDriver, driverLogSinkRef, abortRef, hideOverlays } = connection;
  const graphTimer = React.useRef<number | null>(null);
  const pendingGraph = React.useRef<WorkGraph | null>(null);
  const [discovery, setDiscovery] = React.useState<DiscoveryState>(INITIAL_DISCOVERY);
  const [liveGraph, setLiveGraph] = React.useState<WorkGraph | null>(null);

  const pushDiscoveryLog = React.useCallback((level: LogLevel, message: string) => {
    const line = mkLine(level, message);
    setDiscovery((d) => ({ ...d, log: appendLog(d.log, line) }));
  }, []);

  React.useEffect(() => {
    return () => {
      if (graphTimer.current) window.clearTimeout(graphTimer.current);
    };
  }, []);

  /** Stores what was planned, says so in the log and the audit, and shows it. */
  const store = React.useCallback(
    (prog: Program, made: PlannedProgram, graph: WorkGraph, kind: PlannerKind, how: Replanned, edit?: Edit) => {
      const { planner, parsed, decisions, report } = made;
      // In an ensemble the decision model is one of the readers, and the line about them speaks for it too.
      if (report) pushDiscoveryLog("decision", readingSummary(report));
      else if (decider) pushDiscoveryLog(decisions.asked ? "decision" : "info", summarizePlanDecisions(decisions, decider.name));
      const placed = decisions.mappings.filter((m) => m.accepted).length;
      const flagged = decisions.judgment.filter((j) => j.applied).length;
      const fallback = kind !== "heuristic" ? ((planner as { lastError?: string | null }).lastError ?? null) : null;
      // A reader's words, list, flag or placement can be in force after either job.
      const bySeveral = report && (["parseObjective", "mapFields"] as const).some((job) => planner.kindFor?.(job) === "ensemble");
      const effectiveKind: PlannerKind = fallback ? "heuristic" : report ? (bySeveral ? "ensemble" : "heuristic") : (planner.kindFor?.("mapFields") ?? kind);
      const calls = planner.takeCalls?.() ?? [];
      // `lastError` is about the last call, and the jobs can have different models.
      const unavailable = plannerVendor(calls.length ? plannerKindOf(calls[calls.length - 1].provider) : kind);
      const workflow = versionWorkflow(made.workflow, prog.workflow, effectiveKind, how);
      const s = useSynforma.getState();
      s.saveGraph(graph);
      const fieldReqs = parsed.requirements.filter((r) => r.kind === "field");
      const mapped = new Set(workflow.steps.flatMap((st) => st.requirementIds)).size;
      // Planning has no run: its planner calls are kept with the program they produced.
      const plannerCalls = [...(s.programs[prog.id]?.plannerCalls ?? []), ...calls].slice(-MAX_PLANNER_CALLS);
      // A plan of one planner has no report, and that of the plan before says nothing about it.
      patchProgram(prog.id, { ...edit?.changes, parsed, workflow, title: parsed.title, status: "understood", planner: effectiveKind, ensemble: report, flagged: made.flagged, proposals: made.proposals, ...(plannerCalls.length ? { plannerCalls } : {}) });
      keepPlan(prog.id, made);
      if (edit?.ended) s.addAudit({ actor: "admin", action: "Ended by another wording or reading of the objective", programId: prog.id, detail: edit.ended });
      if (made.proposals) pushDiscoveryLog("warn", `The objective has no list of its own. ${made.proposals.map((p) => p.reader).join(", ")} made one of it; nothing is planned until you accept one`);
      s.addAudit({
        actor: "synforma",
        action: "Program understood",
        programId: prog.id,
        detail: `${plannerWord(effectiveKind)} planner · ${mapped}/${fieldReqs.length} requirements mapped · ${workflow.steps.length} steps${fallback ? ` · ${unavailable} unavailable (${fallback}), heuristic fallback` : ""}${report ? ` · ${readingSummary(report)}` : decisions.asked ? ` · ${decider?.name ?? "decision model"}: ${placed} placed, ${flagged} flagged for judgment (${decisions.asked} questions)` : ""}`,
      });
      setLiveGraph(cloneGraph(graph));
      pushDiscoveryLog("done", `${plannerWord(effectiveKind)} planner mapped ${mapped}/${fieldReqs.length} requirements into ${workflow.steps.length} steps (workflow v${workflow.version})${fallback ? ` (${unavailable} unavailable: ${fallback})` : ""}`);
      setDiscovery((d) => ({ ...d, status: "done", planned: { mapped, total: fieldReqs.length, steps: workflow.steps.length, decided: placed, flagged } }));
      setPhase("understand");
    },
    [decider, pushDiscoveryLog, setPhase],
  );

  const plan = React.useCallback(
    async (prog: Program, states: DiscoveredState[], graph: WorkGraph, kind: PlannerKind, how: Replanned = "rediscovered", status?: PlannerStatus | null, edit?: Edit) => {
      const planner = createPlanner(kind, status, { decider });
      const known = status ?? plannerStatus;
      planner.onWait = (waiting) => setDiscovery((d) => ({ ...d, waiting, awaited: waiting?.kind === "ensemble" && known ? askedFor(known, waiting.task).length : undefined }));
      const reading = known?.jobs?.parseObjective ?? known;
      const made = await planProgram({ planner, objectiveText: prog.objectiveText, appName: target.name, states, graph, startUrl: target.baseUrl, decider, rulings: storedRulings(prog), flagged: storedFlags(prog), accepted: storedReading(prog), earlier: earlierReading(prog), ...(reading?.configured && { reader: modelName(reading) }) });
      // A model that was to be asked and could not be reached was asked.
      const askedAgain = made.report ? made.report.members.some((m) => m.kind !== "rules" && Object.values(m.jobs).some((j) => j.status === "answered" || j.status === "failed")) : kind !== "heuristic" || made.decisions.asked > 0;
      store(prog, made, graph, kind, how.endsWith(":asked") && !askedAgain ? (how.replace(":asked", ":rules") as Replanned) : how, edit);
    },
    [decider, plannerStatus, store, target],
  );

  /** Planning for somebody who waits for a first plan, or for a new one: without one the program is a draft. */
  const planOrDraft = React.useCallback(
    async (...[prog, ...rest]: Parameters<typeof plan>) => {
      setDiscovery((d) => ({ ...d, status: "planning", planningWith: rest[2], error: null }));
      try {
        await plan(prog, ...rest);
      } catch (e) {
        setDiscovery((d) => ({ ...d, status: "error", error: `Planning failed: ${errorMessage(e)}` }));
        // One that has a plan keeps it.
        if (!useSynforma.getState().programs[prog.id]?.workflow) patchProgram(prog.id, { status: "draft" });
      }
    },
    [plan],
  );

  // ─────────────── rulings ───────────────

  /** A discovery or a planning that was not started by a ruling is under way: its plan takes the place of the one a ruling is about. */
  const working = React.useRef(false);
  /** Two rulings in quick succession are planned one after the other; the second plan follows both. */
  const turn = React.useRef<Promise<void>>(Promise.resolve());
  const exclusively = React.useCallback(async (job: () => Promise<void>) => {
    working.current = true;
    try {
      await turn.current;
      await job();
    } finally {
      working.current = false;
    }
  }, []);

  const followRulings = React.useCallback(
    async (id: string, why: "ruling" | "taken-back" | "accepted") => {
      const s = useSynforma.getState();
      const prog = s.programs[id];
      if (!prog?.workflow) return;
      setDiscovery((d) => ({ ...d, status: "planning", planningWith: undefined, error: null }));
      try {
        const states = s.discoveries[id];
        if (!states?.length) throw new Error("the discovery of this program is not stored; discover again");
        const graph = stripPlan(cloneGraph(s.graphs[prog.graphId] ?? createGraph(prog.graphId)));
        const last = lastPlanOf(prog);
        const made = last && (await planAgain(last, states, graph, storedRulings(prog)));
        if (made) return store(prog, made, graph, "ensemble", `${why}:said`);
        // The plan is not on this page any more, so somebody reads again: those the block has named.
        const { kind, status } = planningFor(prog, { plannerStatus, preference: s.settings.plannerPreference }, true);
        await plan(prog, states, graph, kind, `${why}:asked`, status);
      } catch (e) {
        // The plan stays, and so does the open question: the report still says so.
        pushDiscoveryLog("warn", `Planning after the ruling failed: ${errorMessage(e)}`);
        setDiscovery((d) => ({ ...d, status: "error", error: `Planning after the ruling failed: ${errorMessage(e)}` }));
      }
    },
    [plan, plannerStatus, pushDiscoveryLog, store],
  );
  const planFor = React.useCallback(
    (id: string, why: "ruling" | "taken-back" | "accepted") => {
      turn.current = turn.current.then(() => followRulings(id, why));
    },
    [followRulings],
  );
  /** The program, unless Synforma is at work on its plan. */
  const atRest = React.useCallback(() => (programId && !working.current ? useSynforma.getState().programs[programId] : undefined), [programId]);
  const canPlan = React.useCallback((prog: Program) => whyNoRuling(prog, { plannerStatus, preference: useSynforma.getState().settings.plannerPreference, hasDecider: decider !== null }) === null, [decider, plannerStatus]);
  const aboutOf = (d: DisputeView) => (d.flag ? `A reader's flag: ${d.flag.text}` : d.kind === "destination" ? "Which form the objective is about" : d.requirement ? `Requirement ${d.requirement.number}: ${d.requirement.text}` : (d.ruling?.about ?? "A ruling that cannot be read"));
  const said = (r: StoredRuling | undefined, words?: string) => (!r ? "not readable" : r.answer === null ? "none of these, done by a person" : (words ?? r.label ?? r.answer));

  const rule = React.useCallback(
    (itemId: string, answer: string | null) => {
      const prog = atRest();
      const ruling = prog && canPlan(prog) ? rulingOn(prog, itemId, answer, "you") : null;
      if (!prog || !ruling) return false;
      const about = disputesOf(prog).find((d) => d.key === itemId)!;
      patchProgram(prog.id, { rulings: withRuling(rulingEntries(prog), ruling) });
      useSynforma.getState().addAudit({ actor: "admin", action: "Ruling given", programId: prog.id, target: aboutOf(about), detail: `${said(ruling)} · among ${about.options.map((o) => o.label).join(", ")}` });
      planFor(prog.id, "ruling");
      return true;
    },
    [atRest, canPlan, planFor],
  );

  const withdrawRuling = React.useCallback(
    (key: string) => {
      const prog = atRest();
      const flag = prog && disputesOf(prog).find((d) => d.key === key && d.flag);
      if (flag) {
        patchProgram(prog.id, { flagged: withoutFlag(prog, flag) });
        useSynforma.getState().addAudit({ actor: "admin", action: "Flag without a requirement removed", programId: prog.id, target: aboutOf(flag) });
        return true;
      }
      const taken = prog && disputesOf(prog).find((d) => d.key === key && d.entry !== undefined);
      if (!prog || !taken) return false;
      const { rulings, plansAgain } = withoutRuling(prog, taken);
      if (plansAgain && !canPlan(prog)) return false;
      patchProgram(prog.id, { rulings });
      useSynforma.getState().addAudit({ actor: "admin", action: "Ruling taken back", programId: prog.id, target: aboutOf(taken), detail: said(taken.ruling, taken.chosen) });
      if (plansAgain) planFor(prog.id, "taken-back");
      return true;
    },
    [atRest, canPlan, planFor],
  );

  const renewRuling = React.useCallback(
    (key: string) => {
      const prog = atRest();
      const old = prog && disputesOf(prog).find((d) => d.key === key && d.status === "imported");
      if (!prog || !old?.ruling) return false;
      const { ruling: own, rulings, plansAgain } = renewedRuling(prog, { ...old, ruling: old.ruling }, "you");
      if (plansAgain && !canPlan(prog)) return false;
      patchProgram(prog.id, { rulings });
      useSynforma.getState().addAudit({ actor: "admin", action: "Imported ruling renewed", programId: prog.id, target: aboutOf(old), detail: said(own, old.chosen) });
      if (plansAgain) planFor(prog.id, "ruling");
      return true;
    },
    [atRest, canPlan, planFor],
  );

  const accept = React.useCallback(
    (which: number | "stored") => {
      const prog = atRest();
      const s = useSynforma.getState();
      const proposal = prog && (which === "stored" ? storedReading(prog) : storedProposals(prog)[which]);
      const states = prog && s.discoveries[prog.id];
      if (!prog || !proposal?.requirements.length || !states?.length || whyNoAccepting({ plannerStatus })) return false;
      working.current = true;
      turn.current = turn.current.then(async () => {
        // Where the list leads is read from the screens at this moment, and not from what was on the page or in a file.
        const end = await readingEnd(proposal.requirements, { objectiveText: prog.objectiveText, appName: target.name, states, startUrl: target.baseUrl }).finally(() => (working.current = false));
        if (!end.isPlain) return setDiscovery((d) => ({ ...d, status: "error", error: `The list was not accepted: its plan would end with “${end.label}”` }));
        patchProgram(prog.id, { accepted: acceptedFrom(proposal, prog.objectiveText, "you") });
        useSynforma.getState().addAudit({ actor: "admin", action: "Reading of the objective accepted", programId: prog.id, detail: `as ${proposal.reader} read it: ${proposal.requirements.map((r) => r.text).join("; ")} · ends at ${end.label}` });
        await followRulings(prog.id, "accepted");
      });
      return true;
    },
    [atRest, followRulings, plannerStatus, target],
  );

  const setReportAside = React.useCallback(() => {
    const prog = atRest();
    const open = prog ? disputesOf(prog) : [];
    if (!prog || !open.some((d) => d.status === "replaced")) return false;
    patchProgram(prog.id, { ensemble: undefined });
    useSynforma.getState().addAudit({ actor: "admin", action: "Readers' report set aside", programId: prog.id, detail: `The person keeps the plan that replaced the readers' one · open in that report: ${open.filter((d) => d.earlier).map(aboutOf).join("; ") || "nothing"}` });
    return true;
  }, [atRest]);

  const discover = React.useCallback(
    async (prog: Program, kind: PlannerKind) => {
      const driver = getDriver();
      if (!driver) return;
      abortRef.current?.abort();
      const ac = new AbortController();
      abortRef.current = ac;
      const graph = createGraph(prog.graphId);
      const startedAt = Date.now();
      setDiscovery({ status: "running", log: [], counters: EMPTY_COUNTERS, stats: null, error: null, startedAt, planned: null });
      decider?.reset();
      setLiveGraph(null);
      setPhase("discover");
      patchProgram(prog.id, { status: "discovering", parsed: undefined, workflow: undefined, ensemble: undefined, discovery: { startedAt, screens: 0, actions: 0, fields: 0, objects: 0, statesVisited: 0 } });
      useSynforma.getState().addAudit({ actor: "synforma", action: "Discovery started", programId: prog.id, target: target.baseUrl, detail: "commit actions are recorded, never executed" });
      driver.paceMs = 120;
      driverLogSinkRef.current = (m) => pushDiscoveryLog(/re-grounded/i.test(m) ? "heal" : /could not/i.test(m) ? "warn" : "info", m);
      let statesSeen = 0;
      const scheduleGraph = (g: WorkGraph) => {
        pendingGraph.current = g;
        if (graphTimer.current) return;
        graphTimer.current = window.setTimeout(() => {
          graphTimer.current = null;
          if (pendingGraph.current) setLiveGraph(cloneGraph(pendingGraph.current));
        }, 350);
      };
      try {
        const { states, stats } = await explore({
          driver,
          startUrl: target.baseUrl,
          appName: target.name,
          graph,
          limits: { maxStates: 40, timeBudgetMs: 120_000 },
          signal: ac.signal,
          decider: decider ?? undefined,
          onEvent: (e) => {
            if (e.type === "log") pushDiscoveryLog(e.level === "warn" ? "warn" : "info", e.message);
            else if (e.type === "state") {
              statesSeen += 1;
              pushDiscoveryLog("action", `State ${statesSeen}: ${e.state.label} · ${e.state.page.fields.length} fields · ${e.state.page.actions.length} actions`);
            } else if (e.type === "action") {
              if (!e.result.ok) pushDiscoveryLog("warn", `${e.action.label} — ${e.result.error ?? "failed"}`);
              else if (e.action.kind === "expand" || e.action.kind === "click") pushDiscoveryLog("action", e.action.label);
            } else if (e.type === "graph") {
              const c = countByType(e.graph);
              setDiscovery((d) => ({ ...d, counters: { screens: c.screen ?? 0, actions: c.action ?? 0, fields: c.field ?? 0, objects: c.object ?? 0, states: statesSeen } }));
              scheduleGraph(e.graph);
            }
          },
        });
        driverLogSinkRef.current = null;
        hideOverlays();
        if (graphTimer.current) {
          window.clearTimeout(graphTimer.current);
          graphTimer.current = null;
        }
        const s = useSynforma.getState();
        s.saveDiscovery(prog.id, states);
        s.saveGraph(graph);
        patchProgram(prog.id, { discovery: { startedAt, endedAt: Date.now(), screens: stats.screens, actions: stats.actions, fields: stats.fields, objects: stats.objects, statesVisited: stats.statesVisited } });
        s.addAudit({
          actor: "synforma",
          action: stats.stoppedBy === "aborted" ? "Discovery stopped by operator" : "Discovery completed",
          programId: prog.id,
          detail: `${stats.statesVisited} states · ${stats.screens} screens · ${stats.fields} fields · ${Math.round(stats.durationMs / 1000)}s · ${stats.stoppedBy}${stats.decisions.asked ? ` · ${decider?.name ?? "decision model"} assessed ${stats.decisions.asked} menu items, ${stats.decisions.commits} marked as commits` : ""}`,
        });
        setDiscovery((d) => ({ ...d, stats, counters: { screens: stats.screens, actions: stats.actions, fields: stats.fields, objects: stats.objects, states: stats.statesVisited } }));
        setLiveGraph(cloneGraph(graph));
        pushDiscoveryLog("done", `Discovery ${stats.stoppedBy === "aborted" ? "stopped" : "finished"}: ${stats.statesVisited} states in ${Math.round(stats.durationMs / 1000)}s${stats.decisions.asked ? ` · ${decider?.name ?? "decision model"} assessed ${stats.decisions.asked} menu item${stats.decisions.asked === 1 ? "" : "s"}, ${stats.decisions.commits} marked as commits` : ""}`);
        if (states.length === 0) {
          setDiscovery((d) => ({ ...d, status: "error", error: "No application state could be read. Is the sandbox reachable?" }));
          patchProgram(prog.id, { status: "draft" });
          return;
        }
        await planOrDraft(prog, states, graph, kind);
      } catch (e) {
        driverLogSinkRef.current = null;
        hideOverlays();
        setDiscovery((d) => ({ ...d, status: "error", error: errorMessage(e) }));
        patchProgram(prog.id, { status: "draft" });
      }
    },
    [abortRef, decider, driverLogSinkRef, getDriver, hideOverlays, planOrDraft, pushDiscoveryLog, setPhase, target],
  );

  const start = React.useCallback(
    async (objectiveText: string, work: WorkContextInput, mode: "discover" | "replan", isReadAnew = false) => {
      const s = useSynforma.getState();
      const status = plannerStatus ?? (await fetchPlannerStatus());
      const kind = resolvePlannerKind(s.settings.plannerPreference, status);
      let prog = programId ? (s.programs[programId] ?? null) : null;
      const now = Date.now();
      let edit: Edit | undefined;
      if (!prog) {
        prog = {
          id: shortId("prg"),
          title: "New program",
          objectiveText,
          application: { name: target.name, baseUrl: target.baseUrl },
          context: work.values,
          personKeys: work.personKeys,
          graphId: shortId("g"),
          status: "discovering",
          planner: kind,
          createdAt: now,
          updatedAt: now,
        };
        s.upsertProgram(prog);
        s.setActiveProgram(prog.id);
        s.saveGraph(createGraph(prog.graphId));
        s.addAudit({ actor: "admin", action: "Program created", programId: prog.id, target: target.name, detail: `planner: ${plannerWord(kind)}` });
      } else {
        // Another wording ends what was decided about words that are gone, and the page said so beforehand.
        const after = afterEdit(prog, isReadAnew ? null : objectiveText);
        const isNew = isReadAnew || objectiveText !== prog.objectiveText;
        const mine = { context: work.values, personKeys: work.personKeys };
        if (isNew) edit = { changes: { objectiveText, ...after.kept }, ended: endedBy(after) };
        // A plan that stays until the next one is there keeps all it was made from too: whoever reloads meanwhile still has that plan.
        const keepsPlan = mode === "replan" && Boolean(s.discoveries[prog.id]?.length) && prog.workflow !== undefined;
        if (keepsPlan) s.upsertProgram({ ...prog, ...mine });
        prog = { ...(isNew ? { ...toBeRead(prog), ...after.kept, objectiveText } : prog), ...mine, planner: kind };
        if (!keepsPlan) {
          s.upsertProgram(prog);
          if (edit?.ended) s.addAudit({ actor: "admin", action: "Ended by another wording or reading of the objective", programId: prog.id, detail: edit.ended });
          edit = undefined;
        }
      }
      setWork({ values: work.values, personKeys: work.personKeys });
      writePrefs(prog.id, { phase: "discover" });
      const existing = s.discoveries[prog.id];
      if (mode === "replan" && existing?.length) {
        const base = s.graphs[prog.graphId] ?? createGraph(prog.graphId);
        const graph = stripPlan(cloneGraph(base));
        setPhase("discover");
        setLiveGraph(cloneGraph(graph));
        pushDiscoveryLog("info", `Re-planning with the existing discovery (${existing.length} states)`);
        await exclusively(() => planOrDraft(prog, existing, graph, kind, "replanned", undefined, edit));
        return;
      }
      await exclusively(() => discover(prog, kind));
    },
    [discover, exclusively, planOrDraft, plannerStatus, programId, pushDiscoveryLog, setPhase, setWork, target],
  );

  const planProgramAgain = React.useCallback(
    async (work: WorkContextInput, isReadAnew = false) => {
      const made = () => (programId ? useSynforma.getState().programs[programId] : undefined);
      const before = made();
      if (!before) return false;
      await start(before.objectiveText, work, "replan", isReadAnew);
      return made()?.workflow !== undefined && made()?.workflow?.id !== before.workflow?.id;
    },
    [programId, start],
  );

  const readAgain = React.useCallback((work: WorkContextInput) => planProgramAgain(work, true), [planProgramAgain]);

  const stop = React.useCallback(() => {
    abortRef.current?.abort();
    pushDiscoveryLog("warn", "Stop requested — finishing the current action");
  }, [abortRef, pushDiscoveryLog]);

  const restart = React.useCallback(() => {
    const s = useSynforma.getState();
    const prog = programId ? s.programs[programId] : null;
    if (!prog) return;
    void exclusively(() => discover(prog, programPlannerKind(prog, s.settings.plannerPreference)));
  }, [discover, exclusively, programId]);

  const reset = React.useCallback(() => {
    setDiscovery(INITIAL_DISCOVERY);
    setLiveGraph(null);
    forgetPlan();
  }, []);

  return { state: discovery, liveGraph, start, planAgain: planProgramAgain, readAgain, accept, stop, restart, rule, withdrawRuling, renewRuling, setReportAside, reset };
}
