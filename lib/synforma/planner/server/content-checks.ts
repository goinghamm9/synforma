import { parseRequirements } from "../heuristic";
import type { AssistanceSchema, DiagnosisSchema, FieldMappingSchema, ParsedObjectiveSchema, PlannerRequest } from "../protocol";
import type { z } from "zod";

/**
 * Content checks on a model answer that already has the right shape.
 *
 * A schema says which keys and types an answer has; it cannot say that a text
 * is garbled, that an id was made up, or that most of the objective went
 * missing. These checks do, deterministically and without a second model. The
 * route treats an issue like a failed validation.
 *
 * Issue strings name the place and the rule and never quote the answer or the
 * request, because they travel to the model, to the client and into logs.
 *
 * Server only. Never import from client components.
 */

type Task = PlannerRequest["task"];

/**
 * Upper bounds per task: characters for a text, items for an array ("[]" stands for any index).
 * They are far above anything a legitimate answer reaches; they stop runaway output, not long answers.
 */
export const CONTENT_BOUNDS: Record<Task, Record<string, number>> = {
  parseObjective: {
    title: 300,
    population: 500,
    targetBehavior: 2000,
    requirements: 100,
    "requirements[].id": 40,
    "requirements[].text": 2000,
    "requirements[].kind": 40,
    "requirements[].keywords": 60,
    "requirements[].keywords[]": 120,
    "requirements[].expectation.fieldHint": 2000,
    "requirements[].expectation.acceptedValues": 60,
    "requirements[].expectation.acceptedValues[]": 300,
    "requirements[].expectation.rejectedValues": 60,
    "requirements[].expectation.rejectedValues[]": 300,
    policyConstraints: 60,
    "policyConstraints[]": 2000,
    successDefinition: 2000,
    objectHints: 20,
    "objectHints[]": 120,
    entryHints: 20,
    "entryHints[]": 120,
  },
  mapFields: {
    mappings: 200,
    "mappings[].requirementId": 500,
    "mappings[].fieldKey": 1000,
    "mappings[].stateId": 500,
    "mappings[].rationale": 1000,
    stepModes: 200,
    "stepModes[].stateId": 500,
    "stepModes[].mode": 40,
    "stepModes[].rationale": 1000,
  },
  diagnose: {
    stepId: 500,
    barrier: 40,
    evidence: 40,
    "evidence[]": 1000,
    alternatives: 10,
    "alternatives[].barrier": 40,
  },
  composeAssistance: {
    title: 120,
    body: 600,
    anchorElementName: 1000,
    source: 300,
  },
};

/** For a path the table does not list, so that a field added to a schema is never unbounded. */
const DEFAULT_BOUND = 2000;

interface Visit {
  /** Concrete place, as Zod prints it ("requirements.0.text"). */
  path: string;
  /** Key into CONTENT_BOUNDS ("requirements[].text"). */
  pattern: string;
  value: string | unknown[];
}

function visits(node: unknown, path = "", pattern = ""): Visit[] {
  if (typeof node === "string") return [{ path, pattern, value: node }];
  if (Array.isArray(node)) return [{ path, pattern, value: node }, ...node.flatMap((item, i) => visits(item, `${path}.${i}`, `${pattern}[]`))];
  if (typeof node !== "object" || node === null) return [];
  return Object.entries(node).flatMap(([key, value]) => visits(value, path ? `${path}.${key}` : key, pattern ? `${pattern}.${key}` : key));
}

// Tab, line feed and carriage return are ordinary whitespace; every other control character is not.
const CONTROL_RE = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/;
const REPEAT_RE = /([\s\S]{1,4}?)\1{7,}/gu;
const QUOTE = `["'“”‘’]`;
/** What a constrained decode leaves behind when it loses its place inside a JSON string. */
const DEBRIS: { re: RegExp; what: string }[] = [
  { re: /\.\s*,\s*$/, what: "ends in a full stop followed by a comma" },
  // Two quoted values in a row ("A","B") are ordinary; an empty or separator-only value between quotes is not.
  { re: new RegExp(`${QUOTE}\\s*,\\s*${QUOTE}\\s*(?:,\\s*)?${QUOTE}`), what: "contains a run of quotes and commas" },
  { re: new RegExp(`["']\\s*,\\s*["']\\w+["']\\s*:`), what: "contains a JSON key inside a text" },
];

/** Why a text is degenerate, or null. A text or a repeated run that the request itself contains is an echo, not degeneration. */
function degenerate(text: string, requestTexts: string[]): string | null {
  const inRequest = (part: string) => requestTexts.some((t) => t.includes(part));
  if (inRequest(text)) return null;
  if (CONTROL_RE.test(text)) return "contains control characters";
  for (const m of text.matchAll(REPEAT_RE)) if (!inRequest(m[0])) return "repeats a short unit 8 or more times in a row";
  return DEBRIS.find((d) => d.re.test(text))?.what ?? null;
}

type RequestFor<T extends Task> = Extract<PlannerRequest, { task: T }>;

function mappingIssues(req: RequestFor<"mapFields">, answer: z.infer<typeof FieldMappingSchema>): string[] {
  const issues: string[] = [];
  const requirementIds = new Set(req.parsed.requirements.map((r) => r.id));
  const fieldsByState = new Map(req.states.map((s) => [s.id, new Set(s.fields.map((f) => f.key))]));
  answer.mappings.forEach((m, i) => {
    if (!requirementIds.has(m.requirementId)) issues.push(`mappings.${i}.requirementId: is not a requirement id from the input`);
    const fields = fieldsByState.get(m.stateId);
    if (!fields) issues.push(`mappings.${i}.stateId: is not a state id from the input`);
    else if (!fields.has(m.fieldKey)) issues.push(`mappings.${i}.fieldKey: is not a field of the named state`);
  });
  answer.stepModes.forEach((s, i) => {
    if (!fieldsByState.has(s.stateId)) issues.push(`stepModes.${i}.stateId: is not a state id from the input`);
  });
  return issues;
}

/** Lowercase words of four or more letters. */
function contentWords(text: string): string[] {
  return [...new Set(text.toLowerCase().match(/\p{L}{4,}/gu) ?? [])];
}

/**
 * The rule-based planner reads the same objective. It only sees lists and obligation sentences, but what it does see
 * is stated in the text, so an answer that misses most of it has lost the objective.
 */
function coverageIssues(req: RequestFor<"parseObjective">, answer: z.infer<typeof ParsedObjectiveSchema>): string[] {
  const stated = parseRequirements(req.objectiveText.trim()).filter((r) => r.kind !== "outcome");
  if (stated.length < 2) return [];
  const haystacks = answer.requirements.map((r) => [r.text, ...r.keywords].join(" ").toLowerCase());
  const missing: number[] = [];
  stated.forEach((r, i) => {
    const words = contentWords(r.text);
    const covered = !words.length || haystacks.some((h) => words.filter((w) => h.includes(w)).length * 2 >= words.length);
    if (!covered) missing.push(i + 1);
  });
  if ((stated.length - missing.length) * 2 >= stated.length) return [];
  return [`requirements: only ${stated.length - missing.length} of the ${stated.length} requirements stated in the objective are covered; missing, in order of appearance: ${missing.join(", ")}`];
}

function taskIssues(req: PlannerRequest, answer: unknown): string[] {
  switch (req.task) {
    case "parseObjective":
      return coverageIssues(req, answer as z.infer<typeof ParsedObjectiveSchema>);
    case "mapFields":
      return mappingIssues(req, answer as z.infer<typeof FieldMappingSchema>);
    case "diagnose":
      return (answer as z.infer<typeof DiagnosisSchema>).stepId === req.step.id ? [] : ["stepId: is not the step id from the input"];
    case "composeAssistance": {
      const { anchorElementName: anchor } = answer as z.infer<typeof AssistanceSchema>;
      // An empty name reads as "no anchor" in the client, so it is not an invented one.
      return !anchor || [...req.step.fieldNames, ...(req.step.reveals ?? [])].includes(anchor) ? [] : ["anchorElementName: is not a field or reveal name from the input"];
    }
  }
}

/** Everything wrong with a schema-valid answer, as short issue strings. An empty list means the answer is acceptable. */
export function checkContent(req: PlannerRequest, answer: unknown): string[] {
  const requestTexts = visits(req).flatMap((v) => (typeof v.value === "string" ? [v.value] : []));
  const bounds = CONTENT_BOUNDS[req.task];
  const issues: string[] = [];
  for (const { path, pattern, value } of visits(answer)) {
    const bound = bounds[pattern] ?? DEFAULT_BOUND;
    if (value.length > bound) {
      issues.push(`${path}: is longer than ${bound} ${typeof value === "string" ? "characters" : "items"}`);
      continue;
    }
    const why = typeof value === "string" ? degenerate(value, requestTexts) : null;
    if (why) issues.push(`${path}: ${why}`);
  }
  return [...issues, ...taskIssues(req, answer)];
}
