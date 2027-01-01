/**
 * The form, the plan and the person of the judgment specs: a small application whose fields a spec changes as it likes, a
 * run over it, and everything that left the runner.
 */
import type { Decider } from "../../lib/synforma/decisions/types";
import { runWorkflow, type RunPolicy } from "../../lib/synforma/engine/runner";
import type { PersonValues } from "../../lib/synforma/engine/judgment";
import { parseRequirements } from "../../lib/synforma/planner/heuristic";
import type { Action, ApprovalRequest, ElementRole, JudgmentAnswer, JudgmentRequest, LedgerEntry, PageModel, Requirement, RunActor, SemanticElement, Workflow, WorkflowStep } from "../../lib/synforma/types";
import { element, fakeApp, pageWith, type FakeApp } from "./fake-app";

export const TOM = "Tom Reyes — Procurement Analyst";
export const HELEN = "Helen Marsh — VP Operations";
export const PEOPLE = ["Select a contact", TOM, HELEN];
export const STAGES = ["Unknown", "Requested", "Approved", "Allocated"];
export const FORM = { url: "/app/new", heading: "New opportunity", headings: ["New opportunity"] };

export const REQS = parseRequirements("1. A named decision-maker contact\n2. Budget status confirmed (Approved or Allocated)");
export const [R1, R2] = REQS;
export const reqs = (text: string, ...flagged: string[]): Requirement[] => parseRequirements(text).map((r) => ({ ...r, judgment: flagged.length ? flagged.includes(r.id) : r.judgment }));

export const f = (name: string, role: ElementRole, extra: Partial<SemanticElement> = {}) => element(name, role, extra);
export const people = (name: string, extra: Partial<SemanticElement> = {}) => f(name, "combobox", { options: PEOPLE, value: PEOPLE[0], ...extra });
export const stage = (name = "Funding stage", extra: Partial<SemanticElement> = {}) => f(name, "combobox", { options: STAGES, value: "Unknown", ...extra });
export const box = (name: string, extra: Partial<SemanticElement> = {}) => f(name, "checkbox", { checked: false, ...extra });
export const button = (name: string, extra: Partial<SemanticElement> = {}) => f(name, "button", extra);
export const CREATE = button("Create opportunity");
export const NEXT = button("Next");

export const kindOf = (role: ElementRole): Action["kind"] => (role === "combobox" || role === "radio" ? "select" : role === "checkbox" || role === "switch" ? "check" : "type");
export const fill = (el: SemanticElement, value: string, extra: Partial<Action> = {}): Action => ({ kind: kindOf(el.role), target: el.key, targetName: el.name, targetRole: el.role, value, label: `Fill ${el.name}`, ...extra });
/** What an agent may fill on a form that needs a judgment: a field the plan binds to a requirement nobody flagged. */
export const bound = (el: SemanticElement, id = "n1"): { need: Requirement; fill: Action } => ({ need: { ...parseRequirements(`1. ${el.name}`)[0], id, judgment: false }, fill: fill(el, `{{req:${id}}}`) });
export const click = (name: string, extra: Partial<Action> = {}): Action => ({ kind: "click", target: `button:${name.toLowerCase().replace(/[^a-z0-9]+/g, "-")}`, targetName: name, targetRole: "button", label: `Click ${name}`, ...extra });
export const commit = click("Create opportunity", { targetCommit: true });
export const step = (id: string, actions: Action[], extra: Partial<WorkflowStep> = {}): WorkflowStep => ({ id, index: Number(id.slice(1)) - 1, title: id, route: FORM.url, actions, requirementIds: [], mode: "act", modeRationale: "", commit: actions.some((a) => a.targetCommit), judgment: false, anchor: {}, ...extra });
export const flow = (...steps: WorkflowStep[]): Workflow => ({ id: "w", title: "W", startUrl: FORM.url, steps, successCriteria: [], confidence: 0.9 });

export type Ask = (q: JudgmentRequest, app: FakeApp, n: number) => JudgmentAnswer | Promise<JudgmentAnswer>;
export interface Options { requirements?: Requirement[]; context?: Record<string, string>; personKeys?: string[]; ask?: Ask; policy?: Partial<RunPolicy>; actor?: RunActor; approve?: (q: Request, app: FakeApp, n: number) => "granted" | "denied"; signal?: AbortSignal; decider?: Decider; values?: PersonValues }
export type Request = Omit<ApprovalRequest, "id" | "runId" | "requestedAt">;

/** Runs a workflow over a fake application and keeps everything that left the runner. */
export async function run<A extends FakeApp>(app: A, workflow: Workflow, o: Options = {}) {
  const questions: JudgmentRequest[] = [];
  const approvals: Request[] = [];
  const events: { type: string; data?: Record<string, unknown>; message?: string }[] = [];
  const ledger: LedgerEntry[] = [];
  const r = await runWorkflow({
    driver: app.driver, workflow, requirements: o.requirements ?? REQS, context: o.context ?? {}, personKeys: o.personKeys, actor: o.actor ?? "agent", policy: o.policy, signal: o.signal, decider: o.decider, values: o.values,
    ledger: { runId: "r", programId: "p" },
    hooks: {
      onEvent: (type, data, _s, message) => events.push({ type, data, message }),
      onLedger: (e) => ledger.push(e),
      requestApproval: async (q) => { approvals.push(q); return o.approve?.(q, app, approvals.length) ?? "granted"; },
      ...(o.ask ? { requestJudgment: async (q: JudgmentRequest) => { questions.push(q); return o.ask!(q, app, questions.length); } } : {}),
    },
  });
  const value = (name: string) => { const x = app.page.fields.find((y) => y.name === name); return x && (x.checked !== undefined ? String(x.checked) : x.value); };
  return { ...r, app, questions, approvals, events, ledger, value, text: JSON.stringify(events), left: (r.leftForYou ?? []).map((l) => `${l.name}: ${l.why}`), shown: JSON.stringify({ outcome: r.outcome, error: r.error, asked: questions.map((q) => q.fields.map((x) => x.name)), approvals: approvals.map((a) => a.payload), clicked: app.clicked, fields: app.page.fields.map((x) => `${x.name}=${x.value ?? x.checked}`), left: r.leftForYou }) };
}

/** Answers by the field's name; anything else is left. */
export const answers = (map: Record<string, string>): Ask => (q) => Object.fromEntries(q.fields.filter((x) => map[x.name] !== undefined).map((x) => [x.key, map[x.name]]));
export const nobody: Ask = () => null;

/** What the application saves: the form at the moment of the commit. The record opens on another screen. */
export function savingApp(first: SemanticElement[], extra: Partial<PageModel> = {}, onClick?: (name: string, app: FakeApp) => void, onEntry?: (name: string, app: FakeApp) => string | void) {
  const saved: Record<string, string | boolean | undefined>[] = [];
  const app = fakeApp(pageWith(first, { ...FORM, ...extra }), (name, a) => {
    onClick?.(name, a);
    if (name !== "Create opportunity") return;
    saved.push(Object.fromEntries(a.page.fields.map((x) => [x.name, x.checked ?? x.value])));
    a.show([button("Edit")], { url: "/app/opportunities/O-1", heading: "O-1", definitions: [{ label: "Id", value: "O-1" }, { label: "State", value: "Open" }, { label: "Owner", value: "Ana" }] });
  }, undefined, onEntry);
  return Object.assign(app, { saved });
}

export const DM = people("Decision-maker");
export const FS = stage();
export const PLAN = flow(step("s1", [fill(DM, "{{req:r1}}"), fill(FS, "{{req:r2}}"), commit]));
export const BOTH = answers({ "Decision-maker": TOM, "Funding stage": "Allocated" });
