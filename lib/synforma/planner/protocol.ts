import { z } from "zod";
import type { PlannerKind } from "../types";

/**
 * Wire protocol between the browser and the server-side LLM planner.
 * Shared by the client (RemotePlanner) and the route handler so that every
 * provider (Claude, OpenAI, Gemini, Grok, a named endpoint) must produce the same validated shapes.
 */

export const RequirementSchema = z.object({
  id: z.string(),
  text: z.string(),
  kind: z.enum(["field", "policy", "outcome", "process"]),
  keywords: z.array(z.string()),
  judgment: z.boolean(),
  expectation: z
    .object({
      fieldHint: z.string(),
      acceptedValues: z.array(z.string()).optional(),
      rejectedValues: z.array(z.string()).optional(),
      withinDays: z.number().optional(),
      atLeastDays: z.number().optional(),
      atMostDays: z.number().optional(),
    })
    .optional(),
});

export const ParsedObjectiveSchema = z.object({
  title: z.string(),
  population: z.string(),
  targetBehavior: z.string(),
  requirements: z.array(RequirementSchema),
  policyConstraints: z.array(z.string()),
  successDefinition: z.string(),
  objectHints: z.array(z.string()),
  entryHints: z.array(z.string()),
  confidence: z.number().min(0).max(1),
});

export const BarrierSchema = z.enum([
  "capability_knowledge",
  "capability_skill",
  "opportunity_visibility",
  "opportunity_friction",
  "motivation_uncertainty",
  "motivation_value",
]);

export const DiagnosisSchema = z.object({
  stepId: z.string(),
  barrier: BarrierSchema,
  confidence: z.number().min(0).max(1),
  evidence: z.array(z.string()),
  alternatives: z.array(z.object({ barrier: BarrierSchema, confidence: z.number().min(0).max(1) })),
});

export const AssistanceSchema = z.object({
  title: z.string().max(120),
  body: z.string().max(600),
  anchorElementName: z.string().optional(),
  offerAssist: z.boolean(),
  source: z.string().optional(),
});

/** Field mapping the LLM produces for workflow inference; the client turns it into steps. */
export const FieldMappingSchema = z.object({
  mappings: z.array(
    z.object({
      requirementId: z.string(),
      fieldKey: z.string(),
      stateId: z.string(),
      confidence: z.number().min(0).max(1),
      rationale: z.string(),
    }),
  ),
  stepModes: z.array(
    z.object({
      stateId: z.string(),
      mode: z.enum(["guide", "assist", "act"]),
      rationale: z.string(),
    }),
  ),
});

export const PlannerRequestSchema = z.discriminatedUnion("task", [
  z.object({ task: z.literal("parseObjective"), objectiveText: z.string().min(1).max(8000), appName: z.string() }),
  z.object({
    task: z.literal("mapFields"),
    parsed: ParsedObjectiveSchema,
    states: z.array(
      z.object({
        id: z.string(),
        label: z.string(),
        route: z.string(),
        fields: z.array(z.object({ key: z.string(), name: z.string(), role: z.string(), options: z.array(z.string()).optional(), region: z.string().optional(), required: z.boolean().optional() })),
      }),
    ),
  }),
  z.object({
    task: z.literal("diagnose"),
    step: z.object({ id: z.string(), title: z.string(), judgment: z.boolean(), commit: z.boolean(), reveals: z.array(z.string()).optional(), requirementIds: z.array(z.string()) }),
    signals: z.array(z.object({ type: z.string(), magnitude: z.number(), detail: z.string().optional() })),
    requirements: z.array(RequirementSchema),
  }),
  z.object({
    task: z.literal("composeAssistance"),
    step: z.object({ id: z.string(), title: z.string(), judgment: z.boolean(), commit: z.boolean(), reveals: z.array(z.string()).optional(), requirementIds: z.array(z.string()), fieldNames: z.array(z.string()) }),
    requirements: z.array(RequirementSchema),
    hypothesis: DiagnosisSchema,
    technique: z.object({ id: z.string(), name: z.string(), mechanism: z.string(), description: z.string(), example: z.string(), mode: z.enum(["guide", "assist", "act"]), cautions: z.array(z.string()) }),
    policyConstraints: z.array(z.string()),
  }),
]);

export type PlannerRequest = z.infer<typeof PlannerRequestSchema>;

/**
 * A participant of the planning ensemble as a request names it, in `member` beside the request's own fields: its provider and
 * its place in the status's list, from 1. Never by its model, whose name the status may not give. The route accepts only what
 * the server lists itself; `PlannerRequest` has no such field, so that it reaches no prompt.
 */
export const memberText = ({ provider, place }: { provider: string; place: number }): string => `${provider}#${place}`;

const labelText = z.string().max(120).optional().catch(undefined);
const count = z.number().int().nonnegative().optional().catch(undefined);

/** What the route says about how an answer was made, on 200 and on 502 / 504. Lenient: a missing or odd field is absent, never an error. */
export const PlannerCallMetaSchema = z.object({
  provider: labelText,
  model: labelText,
  modelReported: labelText,
  latencyMs: z.number().nonnegative().optional().catch(undefined),
  attempts: count,
  usage: z.object({ inputTokens: count, outputTokens: count }).optional().catch(undefined),
});

/** All the browser learns about a model before it has answered. `model` is there only when its id is one that the code ships. */
export const ModelStatusSchema = z.object({ configured: z.boolean(), provider: z.string(), model: z.string().optional() });
export type ModelStatus = z.infer<typeof ModelStatusSchema>;

const jobStatus = ModelStatusSchema.optional();

/** `jobs` and `models` are absent from an older server: every task then uses the overall provider. `ensemble` is absent when no model takes part in one. */
export const PlannerStatusSchema = ModelStatusSchema.extend({
  jobs: z.object({ parseObjective: jobStatus, mapFields: jobStatus, diagnose: jobStatus, composeAssistance: jobStatus }).optional(),
  models: z.array(ModelStatusSchema).optional(),
  ensemble: z.array(ModelStatusSchema).optional(),
});
export type PlannerStatus = z.infer<typeof PlannerStatusSchema>;
export type PlannerJobs = NonNullable<PlannerStatus["jobs"]>;

/** The planner kind a provider name stands for. A name that is none of the four vendors is an endpoint's. */
export function plannerKindOf(provider: string): PlannerKind {
  if (provider === "claude" || provider === "openai" || provider === "gemini" || provider === "grok") return provider;
  return provider === "heuristic" || provider === "none" ? "heuristic" : "open";
}
