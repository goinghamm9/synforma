import { z } from "zod";
import { ParsedObjectiveSchema } from "../../planner/protocol";
import type { ActionClass, ActionKind, AutonomyPolicy, ElementRole } from "../../types";
import type { GateResult, GateRule, GateVerdict, ProposedKind } from "../../engine/gate";

/**
 * What the three tools take and return. Inputs are strict: an unknown field is refused, so a caller cannot send typed
 * text, or believe that a field it made up was taken into account.
 */

/** Every member of a string union, checked by the compiler: a missing or an extra one does not type-check. */
const members = <T extends string>(all: Record<T, true>) => z.enum(Object.keys(all) as [T, ...T[]]);

const KindSchema = members<ProposedKind>({ click: true, type: true, select: true, check: true, navigate: true, wait: true, expand: true, press: true, script: true } satisfies Record<ActionKind | "script", true>);
const RoleSchema = members<ElementRole>({
  button: true, link: true, textbox: true, textarea: true, combobox: true, checkbox: true, radio: true, switch: true, tab: true, menuitem: true,
  menu: true, dialog: true, heading: true, option: true, alert: true, row: true, cell: true, unknown: true,
});
const ActionClassSchema = members<ActionClass>({ A_read: true, B_reversible_write: true, C_consequential_write: true, D_external_or_destructive: true });
const PolicySchema = members<AutonomyPolicy>({ auto: true, ask: true, never: true });
const VerdictSchema = members<GateVerdict>({ proceed: true, ask_person: true, person_only: true, stop: true });
const DecidedFromSchema = members<GateResult["decidedBy"]["from"]>({ name: true, dialog: true, submit: true, role: true, kind: true, url: true, input_type: true, caller: true });

const RuleSchema = members<GateRule>({ caller: true, left_out: true, role: true, address: true, key: true, switch: true, kind: true, judgment: true, sensitive: true });

/** The library's own message repeats the name of the field it refuses, and a caller can put anything into a name. */
const strict = <T extends z.ZodRawShape>(shape: T) =>
  z.strictObject(shape, { error: (issue) => (issue.code === "unrecognized_keys" ? "Unknown field. Only the fields in the tool's input schema are accepted, and none takes typed text." : undefined) });

const ProposedActionSchema = strict({
  kind: KindSchema.describe("What you are about to do. script: run code in the page."),
  name: z.string().max(300).optional().describe("The control's accessible name, exactly as the accessibility tree gives it."),
  role: RoleSchema.optional().describe("The control's role."),
  dialogName: z.string().max(300).optional().describe("Title of the dialog the control is in, if any."),
  submitsForm: z.boolean().optional().describe("The action submits a form: a submit button, or typing followed by Enter."),
  inForm: z.boolean().optional().describe("For typing, choosing, ticking or switching: whether the control stands in a form (inside a form element, or one with the role form). Inside one an entry is a draft until the form is sent; outside one, or when you do not say, a person is asked."),
  inputType: z.string().max(40).optional().describe("The input's type attribute, such as password."),
  key: z.string().max(40).optional().describe("For press: the key, such as Enter or Escape."),
  url: z.string().max(2_000).optional().describe("For navigate: the address. For a click on a link: its address, when you know it."),
  currentUrl: z.string().max(2_000).optional().describe("Address of the page you are on."),
  commits: z.boolean().optional().describe("You know that this creates, changes or submits a record. Can only make the answer stricter."),
  judgment: z.boolean().optional().describe("This step needs a person's judgment. Can only make the answer stricter."),
  conflicting: z.boolean().optional().describe("Your sources disagree about what should happen here. The answer is then stop."),
});

const label = z.string().max(80).optional();
const CallerSchema = strict({ kind: z.enum(["outside_agent", "swarm_worker"]), id: label, parentId: label, harness: label });

export const ClassifyInput = strict({
  actions: z.array(ProposedActionSchema).min(1).max(20).describe("The next actions, in the order you would perform them."),
  actor: CallerSchema.default({ kind: "outside_agent" }).describe("Who would perform them. It does not change the answer."),
});

export const ClassifyOutput = z.object({
  rulesVersion: z.string(),
  contract: z.literal("default"),
  actor: z.object({ kind: z.enum(["outside_agent", "swarm_worker"]), id: z.string().optional(), parentId: z.string().optional(), harness: z.string().optional() }),
  results: z.array(z.object({
    index: z.number().int(),
    actionClass: ActionClassSchema,
    permission: PolicySchema,
    verdict: VerdictSchema,
    decidedBy: z.object({ from: DecidedFromSchema, word: z.string().optional() }),
    rule: RuleSchema.optional().describe("Why the answer is stricter than for a control that Synforma sees: one of ownRules in synforma_read_rules. Absent when it is not stricter."),
    reason: z.string(),
    next: z.string(),
  })),
  firstStopIndex: z.number().int().nullable().describe("Index of the first action you may not perform as it is; null when there is none."),
});

export const RulesInput = strict({
  section: z.enum(["contract", "vocabulary", "all"]).default("contract").describe("vocabulary and all add the word lists."),
});

export const RulesOutput = z.object({
  rulesVersion: z.string(),
  rules: z.array(z.object({ actionClass: ActionClassSchema, label: z.string(), human: z.boolean(), synforma: PolicySchema, rationale: z.string() })),
  principles: z.array(z.string()),
  ownRules: z.array(z.object({ id: RuleSchema, because: z.string() })).describe("Everything in which an answer may be stricter than Synforma's own."),
  vocabulary: z.object({ destructive: z.array(z.string()), commit: z.array(z.string()), safe: z.array(z.string()), dismiss: z.array(z.string()), agree: z.array(z.string()), languages: z.array(z.string()) }).optional(),
});

export const ObjectiveInput = strict({
  objective: z.string().min(1).max(8_000),
  applicationName: z.string().max(120).optional(),
});

export const ObjectiveOutput = z.object({
  planner: z.literal("heuristic"),
  modelCalls: z.literal(0),
  // Without confidence: in the rules it is a constant, not a measurement. What the text does not say is left out.
  objective: ParsedObjectiveSchema.omit({ confidence: true }).extend({
    title: z.string().describe("A label made from the text, not a quotation."),
    population: z.string().optional().describe("Absent when the text names nobody the rules recognise."),
    targetBehavior: z.string().optional().describe("Absent when the text only lists requirements."),
    successDefinition: z.string().optional().describe("Absent when the text has no measure of success."),
  }),
  notes: z.array(z.string()),
});
