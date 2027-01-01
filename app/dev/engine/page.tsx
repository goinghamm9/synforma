"use client";
/**
 * Engine harness (development only). Exposes the Universal Interaction Layer,
 * explorer, planner and runner on window.__synforma so end-to-end tests can
 * drive the engine against the sandbox without any UI.
 */
import { useEffect, useRef } from "react";
import { IframeDriver } from "@/lib/synforma/interaction/driver";
import { createDecider, fetchDecisionStatus } from "@/lib/synforma/decisions";
import { explore, type DiscoveredState, type ExploreEvent } from "@/lib/synforma/engine/explorer";
import { createGraph } from "@/lib/synforma/graph/work-graph";
import { EnsemblePlanner, type EnsembleJob, type MemberCall, type MemberReply } from "@/lib/synforma/ensemble";
import { HeuristicPlanner } from "@/lib/synforma/planner/heuristic";
import type { PlannerRequest } from "@/lib/synforma/planner/protocol";
import { disputesOf, rulingOn, withRuling, type DisputeView } from "@/lib/synforma/engine/disputes";
import { acceptedFrom } from "@/lib/synforma/engine/own-list";
import { earlierReading, planAgain, planProgram, type PlannedProgram } from "@/lib/synforma/engine/plan-program";
import { runProgram } from "@/lib/synforma/engine/run-program";
import { HumanObserver } from "@/lib/synforma/engine/observer";
import { decide } from "@/lib/synforma/engine/adoption";
import { claimsFromProgram, truthReport, resolveBelief } from "@/lib/synforma/engine/evidence";
import { defaultContract, stepTrust } from "@/lib/synforma/engine/trust";
import { rollbackEntries } from "@/lib/synforma/engine/ledger";
import { DemonstrationRecorder, reconstructWorkflow } from "@/lib/synforma/engine/demonstration";
import { composeRecap, skillStatus } from "@/lib/synforma/engine/proficiency";
import type { ApprovalRequest, Claim, Hypothesis, Intervention, JudgmentField, JudgmentRequest, LedgerEntry, ParsedObjective, Program, StoredRuling, StruggleSignal } from "@/lib/synforma/types";
import { contextFor, targetById } from "@/lib/synforma/targets";
import type { RunEvent, Workflow } from "@/lib/synforma/types";

/**
 * A test that plays the person for judgment fields: a value per field name or requirement id, or a function. What it does
 * not answer is left. Without it nobody is asked, as in an application that wires no question.
 */
type Answers = Record<string, string> | ((field: JudgmentField, request: JudgmentRequest) => string | null | undefined);

function answerOf(answers: Answers, field: JudgmentField, request: JudgmentRequest): string | null | undefined {
  if (typeof answers === "function") return answers(field, request);
  return answers[field.name] ?? answers[field.plannedName ?? ""] ?? field.requirements.map((r) => answers[r.id]).find((v) => v !== undefined);
}

/**
 * A test that plays a model beside the rules. `reply` is what it answers per job, in the shape the planner route gives
 * (ParsedObjective, field mapping), or a function of the request, which may also throw, never settle, or return
 * `{ ok: false, error }` for a failed call. A job without an answer is a failed call. No request leaves the page.
 */
interface ScriptedReader {
  provider: string;
  model?: string;
  reply: Partial<Record<EnsembleJob, unknown>> | ((request: PlannerRequest) => unknown);
}

/** What a plan in the harness gives back. `disputes` is what Mission Control shows of them. */
type Kept = Pick<PlannedProgram, "parsed" | "workflow" | "decisions" | "report"> & { disputes?: DisputeView[] };

async function scripted({ reply }: ScriptedReader, request: PlannerRequest): Promise<MemberReply> {
  const said = typeof reply === "function" ? await reply(request) : reply[request.task as EnsembleJob];
  if (said === undefined) return { ok: false, error: "no reply in the script" };
  return said && typeof said === "object" && "ok" in said ? (said as MemberReply) : { ok: true, result: said };
}

declare global {
  interface Window {
    __synforma?: Record<string, unknown>;
  }
}

export default function EngineHarness() {
  const ref = useRef<HTMLIFrameElement>(null);
  useEffect(() => {
    const iframe = ref.current!;
    const logs: string[] = [];
    const driver = new IframeDriver(iframe, { paceMs: 0, events: { onLog: (m) => logs.push(m) } });
    const T = targetById(new URLSearchParams(window.location.search).get("target"));
    const planner = new HeuristicPlanner();
    /** The program as Mission Control would have stored it. */
    const programNow = (objective?: ParsedObjective): Program => {
      const { planned, parsed, workflow, report, rulings } = api as unknown as { planned?: PlannedProgram; parsed: ParsedObjective; workflow: Workflow; report?: PlannedProgram["report"]; rulings: StoredRuling[] };
      // A list that a spec wrote by hand is its objective's own.
      const objectiveText = planned?.parsed === parsed ? planned.objectiveText : (parsed?.requirements ?? []).map((r, i) => `${i + 1}. ${r.text}`).join("\n");
      return { id: "p_test", title: "t", objectiveText, application: { name: T.name, baseUrl: T.baseUrl }, parsed: objective ?? parsed, workflow, proposals: planned?.proposals, accepted: planned?.accepted, flagged: planned?.flagged, graphId: "g", status: "active", planner: report ? "ensemble" : "heuristic", ensemble: report, rulings, createdAt: Date.now(), updatedAt: Date.now() };
    };
    const api = {
      driver,
      planner,
      logs,
      events: [] as Partial<RunEvent>[],
      target: T,
      defaultContext(): Record<string, string> {
        return contextFor(T);
      },
      /** Simulated vendor update: switch the target's UI version through its settings page. */
      async vendorUpdate(v: "v1" | "v2") {
        await driver.goto(`${T.baseUrl}/settings?ui=${v}`);
      },
      async snapshot(url?: string) {
        if (url) await driver.goto(url);
        return driver.snapshot().page;
      },
      async discover(startUrl = T.baseUrl, limits?: Record<string, number>, extra: { noDecider?: boolean } = {}) {
        const graph = createGraph("g_test");
        const events: ExploreEvent[] = [];
        const decider = extra.noDecider ? undefined : (createDecider(await fetchDecisionStatus(), "auto") ?? undefined);
        const { states, stats } = await explore({ driver, startUrl, appName: T.name, graph, limits, decider, onEvent: (e) => events.push(e) });
        (api as Record<string, unknown>).states = states;
        (api as Record<string, unknown>).graph = graph;
        return { states: states.map((s) => ({ id: s.id, label: s.label, route: s.route, fields: s.page.fields.map((f) => f.name), actions: s.page.actions.map((a) => a.name), revealed: s.revealed, depth: s.depth })), stats, graphCounts: { nodes: graph.nodes.length, edges: graph.edges.length }, logs: events.filter((e) => e.type === "log").map((e) => (e as { message: string }).message) };
      },
      /** Every question put to a scripted reader, in order. */
      asked: [] as { member: string; task: string }[],
      rulings: [] as StoredRuling[],
      /**
       * With `readers`, also an empty list, the ensemble plans: the three rule readers, the decision model when there is one,
       * and a scripted model for each entry. `deadlineMs` is how long it waits for them. Without `readers` the rules plan alone.
       */
      async plan(objective = T.objective, extra: { noDecider?: boolean; readers?: ScriptedReader[]; deadlineMs?: number; rulings?: StoredRuling[]; /** The person accepts this one of the lists that readers make of an objective without one. */ accept?: number } = {}): Promise<Kept> {
        const states = (api as Record<string, unknown>).states as DiscoveredState[];
        const graph = (api as Record<string, unknown>).graph as ReturnType<typeof createGraph>;
        const decider = extra.noDecider ? undefined : (createDecider(await fetchDecisionStatus(), "auto") ?? undefined);
        const { readers } = extra;
        const idOf = (r: { provider: string; model?: string }) => [r.provider, r.model].filter(Boolean).join("/");
        const call: MemberCall = (member, request) => {
          api.asked.push({ member: idOf(member), task: request.task });
          return scripted(readers!.find((r) => idOf(r) === idOf(member))!, request);
        };
        const ensemble = readers && new EnsemblePlanner({ models: readers.map(({ provider, model }) => ({ configured: true, provider, model })), call, decider, callDeadlineMs: extra.deadlineMs });
        api.asked = [];
        api.rulings = extra.rulings ?? [];
        const input = { planner: ensemble ?? planner, objectiveText: objective, appName: T.name, states, graph, startUrl: T.baseUrl, decider, rulings: api.rulings };
        const planned = await planProgram(input);
        const list = extra.accept === undefined ? undefined : planned.proposals?.[extra.accept];
        if (!list) return api.keep(planned);
        api.keep(planned);
        return api.keep(await planProgram({ ...input, accepted: acceptedFrom(list, objective, "you"), earlier: earlierReading(programNow()) }));
      },
      keep(plan: PlannedProgram): Kept {
        const { parsed, workflow, decisions, report } = plan;
        Object.assign(api, { planned: plan, parsed, workflow, report });
        return { parsed, workflow, decisions, ...(report && { report, disputes: disputesOf(programNow()) }) };
      },
      /** The person rules (`answer` null: none of these), or takes the ruling back (undefined). The plan is made again and nobody is asked. */
      async rule(itemId: string, answer?: string | null): Promise<Kept> {
        const { planned, states } = api as unknown as { planned: PlannedProgram; states: DiscoveredState[] };
        const ruling = answer === undefined ? null : rulingOn(programNow(), itemId, answer, "you");
        if (answer !== undefined && !ruling) throw new Error(`"${answer}" is not a choice for ${itemId}`);
        api.rulings = ruling ? withRuling(api.rulings, ruling) : api.rulings.filter((r) => r.itemId !== itemId);
        const again = await planAgain(planned, states, (api as Record<string, unknown>).graph as ReturnType<typeof createGraph>, api.rulings);
        if (!again) throw new Error("the last plan was not made by several readers");
        return api.keep(again);
      },
      ledger: [] as LedgerEntry[],
      async act(context: Record<string, string> = contextFor(T), approve = true, extra: { routineOnly?: boolean; useTrust?: boolean; onlySteps?: string[]; workflowOverride?: Workflow; noDecider?: boolean; answers?: Answers; personKeys?: string[] } = {}) {
        const program = programNow();
        const workflow = extra.workflowOverride ?? program.workflow!;
        api.events = [];
        api.ledger = [];
        const claims = extra.useTrust ? ((api as Record<string, unknown>).claimsData as Claim[] | undefined) : undefined;
        // As in Mission Control: the decision model when the server reports one (a test may mock the status route), else rules only.
        const decider = extra.noDecider ? undefined : (createDecider(await fetchDecisionStatus(), "auto") ?? undefined);
        const questions: JudgmentRequest[] = [];
        const approvals: Omit<ApprovalRequest, "id" | "runId" | "requestedAt">[] = [];
        const { answers } = extra;
        const result = await runProgram({ ...program, workflow }, {
          driver,
          context,
          personKeys: extra.personKeys,
          actor: "agent",
          policy: {
            commits: "ask",
            scope: extra.routineOnly ? "routine" : "all",
            steps: extra.onlySteps,
          },
          evidence: extra.useTrust ? { contract: defaultContract(workflow), claims: claims ?? [] } : undefined,
          ledger: { runId: "run_test", programId: "p_test", intent: workflow.title, decidedBy: "heuristic" },
          decider,
          hooks: {
            onEvent: (type, data, stepId, message) => api.events.push({ type, data, stepId, message }),
            requestApproval: async (request) => {
              approvals.push(request);
              if (!approve) return "denied";
              // The same person ticks the boxes of the commit screen.
              const ticks = (request.boxes ?? []).filter((b) => answers && answerOf(answers, { ...b, role: "checkbox", requirements: [] }, { stepId: request.stepId, fields: [] }) === "true");
              return { decision: "granted", ticked: ticks.map((b) => b.key) };
            },
            requestJudgment: answers
              ? async (request) => {
                  questions.push(request);
                  return Object.fromEntries(request.fields.flatMap((f) => { const value = answerOf(answers, f, request); return value ? [[f.key, value]] : []; }));
                }
              : undefined,
            onLedger: (e) => api.ledger.push(e),
          },
        });
        return { result, events: api.events, ledger: api.ledger, questions, approvals };
      },
      async rollback() {
        const r = await rollbackEntries(driver, api.ledger);
        return { restored: r.restored.length, skipped: r.skipped.length, page: driver.snapshot().page.fields.map((f) => `${f.name}=${f.value ?? (f.checked ? "checked" : "")}`) };
      },
      claims(objectiveOverride?: ParsedObjective) {
        const states = (api as Record<string, unknown>).states as DiscoveredState[];
        const graph = (api as Record<string, unknown>).graph as ReturnType<typeof createGraph>;
        const program = programNow(objectiveOverride);
        const claims = claimsFromProgram(program, graph, states);
        (api as Record<string, unknown>).claimsData = claims;
        return { report: truthReport(claims), sample: claims.slice(0, 6).map((c) => `${c.authority} · ${c.statement}`), contested: claims.filter((c) => c.status === "contested").map((c) => c.statement + " — " + (c.reason ?? "")), belief: resolveBelief(claims, "requirement:r2") };
      },
      trust() {
        const workflow = (api as Record<string, unknown>).workflow as Workflow;
        const claims = ((api as Record<string, unknown>).claimsData as Claim[]) ?? [];
        const contract = defaultContract(workflow);
        return { contract: contract.rules.map((r) => `${r.actionClass}: synforma=${r.synforma}`), steps: workflow.steps.map((s) => ({ step: s.title, ...stepTrust(s, workflow, contract, claims) })) };
      },
      async replan(objectiveText: string) {
        const states = (api as Record<string, unknown>).states as DiscoveredState[];
        const graph = (api as Record<string, unknown>).graph as ReturnType<typeof createGraph>;
        const parsed = await planner.parseObjective({ objectiveText, appName: T.name });
        const workflow = await planner.inferWorkflow({ parsed, states, graph, startUrl: T.baseUrl });
        Object.assign(api, { parsed, workflow, planned: undefined, report: undefined });
        return { requirements: parsed.requirements.map((r) => r.text), steps: workflow.steps.map((s) => s.title) };
      },
      recorder: null as DemonstrationRecorder | null,
      startRecording() {
        api.recorder = new DemonstrationRecorder(driver);
        api.recorder.start();
      },
      reconstruct() {
        const trace = api.recorder?.stop() ?? [];
        const states = (api as Record<string, unknown>).states as DiscoveredState[];
        const parsed = (api as Record<string, unknown>).parsed as ParsedObjective;
        const planned = (api as Record<string, unknown>).workflow as Workflow;
        const rec = reconstructWorkflow(trace, { objective: parsed, states, planned, startUrl: T.baseUrl, planner: "heuristic" });
        (api as Record<string, unknown>).demonstrated = rec.workflow;
        return { traceCount: trace.length, summary: rec.summary, steps: rec.workflow.steps.map((s) => `${s.title} [${s.mode}${s.commit ? ", commit" : ""}] ${s.actions.map((a) => `${a.kind}:${a.targetName}`).join(" ; ")}`), questions: rec.questions.map((q) => q.question), deviations: rec.deviations, version: rec.workflow.version };
      },
      recap() {
        return composeRecap(api.events.map((e, i) => ({ id: String(i), runId: "run_test", t: Date.now(), type: e.type!, stepId: e.stepId, message: e.message, data: e.data })), "run_test");
      },
      skill() {
        const now = Date.now();
        return [
          skillStatus(undefined, "1.0", now),
          skillStatus({ programId: "p", stepId: "s", assistedRuns: 0, unassistedSuccesses: 1, recentErrors: 0, errorHistory: [false], assistanceLevel: "guide", updatedAt: now, exposures: 1, lastExecutedAt: now }, "1.0", now),
          skillStatus({ programId: "p", stepId: "s", assistedRuns: 1, unassistedSuccesses: 0, recentErrors: 0, errorHistory: [false, false, false, false], assistanceLevel: "explain", updatedAt: now, exposures: 4, lastExecutedAt: now, workflowVersion: "1.0" }, "1.1", now),
          skillStatus({ programId: "p", stepId: "s", assistedRuns: 1, unassistedSuccesses: 0, recentErrors: 0, errorHistory: [false, false, false, false], assistanceLevel: "explain", updatedAt: now, exposures: 4, lastExecutedAt: now - 60 * 86_400_000, workflowVersion: "1.0" }, "1.0", now),
        ];
      },
      frictions: [] as unknown[],
      checklist: [] as unknown[],
      observe(onSignal: (s: unknown) => void, sensing = true) {
        const workflow = (api as Record<string, unknown>).workflow as Workflow;
        const parsed = (api as Record<string, unknown>).parsed as { requirements: never[]; policyConstraints: string[] };
        api.events = [];
        api.frictions = [];
        const observer = new HumanObserver({
          driver,
          workflow,
          requirements: parsed.requirements,
          hesitationThresholdMs: 3000,
          sensing,
          policyConstraints: parsed.policyConstraints,
          hooks: {
            onEvent: (type, data, stepId, message) => api.events.push({ type, data, stepId, message }),
            onStepChange: () => {},
            onSignal: (s) => onSignal(s),
            onComplete: (r) => api.events.push({ type: "run_completed", data: r as unknown as Record<string, unknown> }),
            onFriction: (f) => api.frictions.push(f),
            onChecklist: (items) => {
              api.checklist = items;
            },
          },
        });
        observer.start();
        return observer;
      },
      async decide(signal: StruggleSignal, opts: { preference?: "just_do_it" | "work_with_me" | "teach_me" | "stay_out"; getItDone?: boolean; unassisted?: number } = {}) {
        const workflow = (api as Record<string, unknown>).workflow as Workflow;
        const parsed = (api as Record<string, unknown>).parsed as Record<string, unknown>;
        const hyps: Hypothesis[] = [];
        const ints: Intervention[] = [];
        const program = { id: "p_test", title: "t", objectiveText: "", application: { name: T.name, baseUrl: T.baseUrl }, parsed, workflow, graphId: "g", status: "active", planner: "heuristic", createdAt: 0, updatedAt: 0 } as unknown as Parameters<typeof decide>[1]["program"];
        return decide(signal, {
          planner,
          program,
          getSignalsForStep: () => [signal],
          getInterventionsForStep: () => ints,
          getRuns: () => [],
          saveHypothesis: (h) => hyps.push(h),
          saveIntervention: (i) => ints.push(i),
          preference: opts.preference,
          getItDone: opts.getItDone,
          proficiency: opts.unassisted !== undefined ? { programId: "p_test", stepId: signal.stepId, assistedRuns: 0, unassistedSuccesses: opts.unassisted, recentErrors: 0, errorHistory: [], assistanceLevel: opts.unassisted >= 3 ? "explain" : "guide", updatedAt: 0 } : undefined,
        });
      },
    };
    window.__synforma = api;
    return () => {
      delete window.__synforma;
    };
  }, []);
  return (
    <div className="p-4">
      <p className="mb-2 text-sm text-slate">Engine harness. Open the console and use window.__synforma.</p>
      <iframe ref={ref} title="target" src="about:blank" className="h-[720px] w-full border border-line bg-white" />
    </div>
  );
}
