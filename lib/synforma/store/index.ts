"use client";
import { create } from "zustand";
import { persist, createJSONStorage } from "zustand/middleware";
import type {
  ApprovalRequest,
  AuditEntry,
  AutonomyContract,
  Claim,
  Hypothesis,
  Intervention,
  LedgerEntry,
  ProficiencyState,
  Program,
  Run,
  RunEvent,
  StoredRuling,
  StruggleSignal,
  SynformaSettings,
  WorkGraph,
} from "../types";
import { DEFAULT_SETTINGS } from "../types";
import { rulingEntries } from "../engine/disputes";
import type { DiscoveredState } from "../engine/explorer";
import type { StimulusAnalysis } from "../analysis/stimulus";
import { shortId } from "@/lib/utils";
import { decidedValues, withoutAddresses, withoutParameters, type PersonValues } from "../engine/judgment";
import { approvalRecord, withoutDecidedValues } from "./export";
import { forgetValues, valuesOf } from "./person-values";

/**
 * Local persistence for the prototype. All state lives in the browser
 * (localStorage) so the demo runs with zero infrastructure. The shape mirrors
 * the tables a Postgres deployment would use; see docs/ARCHITECTURE.md.
 */

export const MAX_EVENTS = 6000;

export interface SynformaState {
  programs: Record<string, Program>;
  graphs: Record<string, WorkGraph>;
  discoveries: Record<string, DiscoveredState[]>;
  runs: Record<string, Run>;
  events: RunEvent[];
  signals: StruggleSignal[];
  hypotheses: Record<string, Hypothesis>;
  interventions: Record<string, Intervention>;
  audit: AuditEntry[];
  approvals: Record<string, ApprovalRequest>;
  /** Keyed by `${programId}/${stepId}`. */
  proficiency: Record<string, ProficiencyState>;
  /** Evidence: claims per program. */
  claims: Record<string, Claim[]>;
  /** Provenance + rollback ledger (append-only; rolledBackAt set on undo). */
  ledger: LedgerEntry[];
  /** Autonomy Contracts keyed by workflow id. */
  contracts: Record<string, AutonomyContract>;
  /**
   * Imported stimulus analyses keyed by id: the predicted cortical response of an average
   * subject to recorded screen content (a property of the screens, never a measurement of a person).
   */
  analyses: Record<string, StimulusAnalysis>;
  settings: SynformaSettings;
  activeProgramId: string | null;

  setProficiency: (p: ProficiencyState) => void;
  setClaims: (programId: string, claims: Claim[]) => void;
  addLedger: (entry: LedgerEntry) => void;
  updateLedger: (id: string, patch: Partial<LedgerEntry>) => void;
  setContract: (c: AutonomyContract) => void;
  addAnalysis: (a: StimulusAnalysis) => void;
  removeAnalysis: (id: string) => void;
  upsertProgram: (p: Program) => void;
  setActiveProgram: (id: string | null) => void;
  saveGraph: (g: WorkGraph) => void;
  saveDiscovery: (programId: string, states: DiscoveredState[]) => void;
  addRun: (r: Run) => void;
  updateRun: (id: string, patch: Partial<Run>) => void;
  addEvent: (e: Omit<RunEvent, "id" | "t"> & { t?: number }) => RunEvent;
  addSignal: (s: Omit<StruggleSignal, "id">) => StruggleSignal;
  addHypothesis: (h: Hypothesis) => void;
  upsertIntervention: (i: Intervention) => void;
  addAudit: (a: Omit<AuditEntry, "id" | "t"> & { t?: number }) => AuditEntry;
  /** Keeps the record of a request: of a field a person decided, that a person decided it. The open dialog shows the request itself. */
  addApproval: (a: ApprovalRequest) => void;
  decideApproval: (id: string, decision: "granted" | "denied") => void;
  setSettings: (patch: Partial<SynformaSettings>) => void;
  deleteProgram: (id: string) => void;
  resetAll: () => void;
  /** The filter that keeps a person's values out of what is stored about a program. A run adds to it; the store applies it itself. */
  valuesOf: (of: { programId?: string; runId?: string }) => PersonValues;
  /** Everything stored, except what a person decided in a run or wrote in the work context. */
  exportJSON: () => string;
  importJSON: (json: string) => boolean;
}

/** A ruling in a file was made, and a list accepted, by whoever did it there. Here each is open until the person does it again (engine/disputes.ts). */
const notYetTheirs = (program: Program): Pick<Program, "rulings" | "accepted"> => {
  const entries = rulingEntries(program);
  const { accepted } = program;
  return {
    ...(entries.length && { rulings: entries.map((x) => (x && typeof x === "object" ? { ...x, imported: true } : x)) as StoredRuling[] }),
    ...(accepted && typeof accepted === "object" && { accepted: { ...accepted, imported: true as const } }),
  };
};

const empty = () => ({
  programs: {},
  graphs: {},
  discoveries: {},
  runs: {},
  events: [] as RunEvent[],
  signals: [] as StruggleSignal[],
  hypotheses: {},
  interventions: {},
  audit: [] as AuditEntry[],
  approvals: {},
  proficiency: {} as Record<string, ProficiencyState>,
  claims: {} as Record<string, Claim[]>,
  ledger: [] as LedgerEntry[],
  contracts: {} as Record<string, AutonomyContract>,
  analyses: {} as Record<string, StimulusAnalysis>,
  settings: DEFAULT_SETTINGS,
  activeProgramId: null as string | null,
});

export const useSynforma = create<SynformaState>()(
  persist(
    (set, get) => ({
      ...empty(),
      setProficiency: (p) => set((s) => ({ proficiency: { ...s.proficiency, [`${p.programId}/${p.stepId}`]: p } })),
      setClaims: (programId, claims) => set((s) => ({ claims: { ...s.claims, [programId]: claims } })),
      addLedger: (entry) => {
        decidedValues([entry], valuesOf(get(), entry));
        set((s) => ({ ledger: [...s.ledger.slice(-2999), entry] }));
      },
      updateLedger: (id, patch) => set((s) => ({ ledger: s.ledger.map((e) => (e.id === id ? { ...e, ...patch } : e)) })),
      setContract: (c) => set((s) => ({ contracts: { ...s.contracts, [c.workflowId]: c } })),
      addAnalysis: (a) => set((s) => ({ analyses: { ...s.analyses, [a.id]: a } })),
      removeAnalysis: (id) =>
        set((s) => {
          const analyses = { ...s.analyses };
          delete analyses[id];
          return { analyses };
        }),
      upsertProgram: (p) => set((s) => ({ programs: { ...s.programs, [p.id]: { ...p, updatedAt: Date.now() } } })),
      setActiveProgram: (id) => set({ activeProgramId: id }),
      saveGraph: (g) => set((s) => ({ graphs: { ...s.graphs, [g.id]: { ...g, nodes: g.nodes.map((n) => ({ ...n })), edges: g.edges.map((e) => ({ ...e })) } } })),
      saveDiscovery: (programId, states) =>
        set((s) => ({ discoveries: { ...s.discoveries, [programId]: states.map((st) => ({ ...st, page: { ...st.page, elements: st.page.elements.map((e) => ({ ...e, rect: undefined })) , fields: st.page.fields.map((e) => ({ ...e, rect: undefined })), actions: st.page.actions.map((e) => ({ ...e, rect: undefined })) } })) } })),
      addRun: (r) => set((s) => ({ runs: { ...s.runs, [r.id]: r } })),
      updateRun: (id, patch) => set((s) => (s.runs[id] ? { runs: { ...s.runs, [id]: { ...s.runs[id], ...patch } } } : {})),
      addEvent: (e) => {
        const ev: RunEvent = { ...e, ...valuesOf(get(), e).event(e.type, e.data && withoutAddresses(e.data), e.message && withoutParameters(e.message)), id: shortId("ev"), t: e.t ?? Date.now() };
        set((s) => {
          const events = s.events.length >= MAX_EVENTS ? [...s.events.slice(s.events.length - MAX_EVENTS + 1), ev] : [...s.events, ev];
          return { events };
        });
        return ev;
      },
      addSignal: (sg) => {
        const signal: StruggleSignal = { ...sg, ...(sg.detail ? { detail: valuesOf(get(), sg).text(withoutParameters(sg.detail)) } : {}), ...(sg.evidence ? { evidence: valuesOf(get(), sg).in(withoutAddresses(sg.evidence)) } : {}), id: shortId("sig") };
        set((s) => ({ signals: [...s.signals, signal] }));
        return signal;
      },
      addHypothesis: (h) => set((s) => ({ hypotheses: { ...s.hypotheses, [h.id]: h } })),
      upsertIntervention: (i) => set((s) => ({ interventions: { ...s.interventions, [i.id]: i } })),
      addAudit: (a) => {
        const values = valuesOf(get(), a);
        const named = (text: string | undefined) => text && values.sentence(withoutParameters(text));
        const entry: AuditEntry = { ...a, action: values.sentence(a.action), ...(a.target ? { target: named(a.target) } : {}), ...(a.detail ? { detail: named(a.detail) } : {}), id: shortId("aud"), t: a.t ?? Date.now() };
        set((s) => ({ audit: [...s.audit.slice(-1999), entry] }));
        return entry;
      },
      addApproval: (a) => set((s) => ({ approvals: { ...s.approvals, [a.id]: approvalRecord(a, valuesOf(s, a)) } })),
      decideApproval: (id, decision) => set((s) => (s.approvals[id] ? { approvals: { ...s.approvals, [id]: { ...s.approvals[id], decision, decidedAt: Date.now() } } } : {})),
      setSettings: (patch) => set((s) => ({ settings: { ...s.settings, ...patch } })),
      deleteProgram: (id) => {
        forgetValues(id);
        set((s) => {
          const programs = { ...s.programs };
          const program = programs[id];
          delete programs[id];
          const graphs = { ...s.graphs };
          if (program) delete graphs[program.graphId];
          const discoveries = { ...s.discoveries };
          delete discoveries[id];
          const runIds = new Set(Object.values(s.runs).filter((r) => r.programId === id).map((r) => r.id));
          const runs = Object.fromEntries(Object.entries(s.runs).filter(([, r]) => r.programId !== id));
          const events = s.events.filter((e) => !runIds.has(e.runId));
          const signals = s.signals.filter((sg) => !runIds.has(sg.runId));
          const hypotheses = Object.fromEntries(Object.entries(s.hypotheses).filter(([, h]) => h.programId !== id));
          const interventions = Object.fromEntries(Object.entries(s.interventions).filter(([, i]) => i.programId !== id));
          const approvals = Object.fromEntries(Object.entries(s.approvals).filter(([, a]) => !runIds.has(a.runId)));
          const proficiency = Object.fromEntries(Object.entries(s.proficiency).filter(([, p]) => p.programId !== id));
          const claims = { ...s.claims };
          delete claims[id];
          const ledger = s.ledger.filter((e) => e.programId !== id);
          const contracts = program?.workflow ? Object.fromEntries(Object.entries(s.contracts).filter(([wid]) => wid !== program.workflow!.id)) : s.contracts;
          // Stimulus analyses linked to this program or to one of its runs go with it; unlinked imports stay.
          const analyses = Object.fromEntries(Object.entries(s.analyses).filter(([, a]) => a.programId !== id && !(a.runId && runIds.has(a.runId))));
          return { programs, graphs, discoveries, runs, events, signals, hypotheses, interventions, approvals, proficiency, claims, ledger, contracts, analyses, activeProgramId: s.activeProgramId === id ? null : s.activeProgramId };
        });
      },
      valuesOf: (of) => valuesOf(get(), of),
      resetAll: () => {
        forgetValues();
        set(empty());
      },
      exportJSON: () => {
        const s = get();
        const { graphs, discoveries, runs, events, signals, hypotheses, interventions, audit, proficiency, claims, contracts, analyses, settings } = s;
        const { programs, approvals, ledger } = withoutDecidedValues(s);
        return JSON.stringify({ exportedAt: new Date().toISOString(), programs, graphs, discoveries, runs, events, signals, hypotheses, interventions, audit, approvals, proficiency, claims, ledger, contracts, analyses, settings }, null, 2);
      },
      importJSON: (json) => {
        try {
          const data = JSON.parse(json);
          if (!data || typeof data !== "object" || !data.programs) return false;
          forgetValues();
          // Who wrote an entry of the work context was known in the browser it was written in. Here it is a suggestion like any other.
          const programs = Object.fromEntries(Object.entries(data.programs as Record<string, Program>).map(([id, p]) => [id, { ...p, personKeys: [], ...notYetTheirs(p) }]));
          set({ ...empty(), ...data, programs, activeProgramId: Object.keys(data.programs)[0] ?? null });
          return true;
        } catch {
          return false;
        }
      },
    }),
    {
      name: "synforma-store-v1",
      storage: createJSONStorage(() => localStorage),
      partialize: (s) => ({
        programs: s.programs,
        graphs: s.graphs,
        discoveries: s.discoveries,
        runs: s.runs,
        events: s.events,
        signals: s.signals,
        hypotheses: s.hypotheses,
        interventions: s.interventions,
        audit: s.audit,
        approvals: s.approvals,
        proficiency: s.proficiency,
        claims: s.claims,
        ledger: s.ledger,
        contracts: s.contracts,
        analyses: s.analyses,
        settings: s.settings,
        activeProgramId: s.activeProgramId,
      }),
      merge: (persisted, current) => {
        // Only a slice whose shape matches the current state (an object where an object is expected, an array
        // where an array is expected) is taken from storage; anything else keeps its default, so that data
        // written by an earlier version of Synforma can never keep the page from becoming ready.
        const p = persisted && typeof persisted === "object" && !Array.isArray(persisted) ? (persisted as Record<string, unknown>) : {};
        const accepted: Record<string, unknown> = {};
        const rejected: string[] = [];
        for (const [key, value] of Object.entries(p)) {
          const expected = (current as unknown as Record<string, unknown>)[key];
          // A default of null or undefined (activeProgramId) says nothing about the shape: such a value is taken as stored.
          const sameShape =
            expected === null || expected === undefined
              ? true
              : Array.isArray(expected)
                ? Array.isArray(value)
                : typeof expected === "object"
                  ? value !== null && typeof value === "object" && !Array.isArray(value)
                  : typeof value === typeof expected;
          if (sameShape) accepted[key] = value;
          else rejected.push(key);
        }
        if (rejected.length) console.warn(`[synforma] ignored stored data of an unexpected shape: ${rejected.join(", ")}`);
        const settings = { ...DEFAULT_SETTINGS, ...((accepted.settings as Partial<SynformaSettings> | undefined) ?? {}) };
        // Earlier builds stored the vendor name as the preference; it now means "the configured language model".
        if ((settings.plannerPreference as string) === "gemini") settings.plannerPreference = "llm";
        return { ...current, ...accepted, settings };
      },
      onRehydrateStorage: () => (_state, error) => {
        if (!error) return;
        // Unreadable storage (not JSON, a quota error): the page must still become usable. The raw value is
        // kept under another key for recovery, and the store rehydrates from nothing. Deferred: with a
        // synchronous storage this callback runs while the store is still being created.
        console.error("[synforma] stored data could not be read; starting from an empty store", error);
        queueMicrotask(() => {
          try {
            const raw = localStorage.getItem("synforma-store-v1");
            if (raw !== null) {
              localStorage.setItem(`synforma-store-v1.unreadable.${Date.now()}`, raw);
              localStorage.removeItem("synforma-store-v1");
            }
          } catch {
            // Storage unavailable: nothing to keep.
          }
          void useSynforma.persist.rehydrate();
        });
      },
    },
  ),
);

// ─────────────── selectors ───────────────

export const selectActiveProgram = (s: SynformaState) => (s.activeProgramId ? s.programs[s.activeProgramId] ?? null : null);
export const selectRunsForProgram = (programId: string) => (s: SynformaState) => Object.values(s.runs).filter((r) => r.programId === programId).sort((a, b) => a.startedAt - b.startedAt);
export const selectEventsForRun = (runId: string) => (s: SynformaState) => s.events.filter((e) => e.runId === runId);
export const selectInterventionsForProgram = (programId: string) => (s: SynformaState) => Object.values(s.interventions).filter((i) => i.programId === programId);

/** Hydration guard: zustand persist rehydrates after mount. */
export function useHydrated(): boolean {
  return useSynforma.persist?.hasHydrated?.() ?? true;
}
