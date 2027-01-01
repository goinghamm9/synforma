import type { Action, AutonomyContract, Claim, Program } from "../types";
import { claimsForRun, trustWhereReadersDisagree } from "./disputes";
import { runWorkflow, type RunnerOptions, type RunnerResult, type RunPolicy } from "./runner";

/**
 * The one door to the runner for everything that runs a program's workflow: Mission Control's run, a single step, Get It
 * Done, the simulated users, the harness. What is open about the plan is read from the program here, so no caller can
 * leave it out, pass older claims for it, or run another workflow than the one the questions are about.
 */
export interface ProgramRunOptions extends Omit<RunnerOptions, "workflow" | "requirements" | "policy"> {
  policy?: Omit<Partial<RunPolicy>, "trust">;
  /**
   * The Autonomy Contract and the rest of the evidence, for a run that is held to them. Without it a run is held only to what
   * is open about the plan: that stops a simulation and a single step as well.
   */
  evidence?: { contract?: AutonomyContract; claims: Claim[] };
  /** Of this step only these actions, for a step that was begun before. */
  onlyActions?: { stepId: string; actions: Action[] };
}

export async function runProgram(program: Program, { policy, evidence, onlyActions, ...options }: ProgramRunOptions): Promise<RunnerResult> {
  const { workflow, parsed } = program;
  if (!workflow || !parsed) throw new Error("The program has no plan yet");
  const steps = onlyActions ? workflow.steps.map((s) => (s.id === onlyActions.stepId ? { ...s, actions: onlyActions.actions } : s)) : workflow.steps;
  const trust = evidence ? { contract: evidence.contract, claims: claimsForRun(program, evidence.claims) } : trustWhereReadersDisagree(program);
  return runWorkflow({ ...options, workflow: { ...workflow, steps }, requirements: parsed.requirements, policy: { ...policy, trust } });
}
