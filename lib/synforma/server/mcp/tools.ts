import type { McpServer } from "@modelcontextprotocol/server";
import type { z } from "zod";
import { GATE_RULES_VERSION, gateSequence } from "../../engine/gate";
import { DEFAULT_RULES } from "../../engine/trust";
import { describeVocabulary } from "../../interaction/vocabulary";
import { HeuristicPlanner, parseRequirements } from "../../planner/heuristic";
import { ClassifyInput, ClassifyOutput, ObjectiveInput, ObjectiveOutput, RulesInput, RulesOutput } from "./schemas";

/**
 * The three tools of the MCP endpoint. Each is a pure function of its input: none calls a model, uses the budget,
 * reads the store or fetches an address.
 */

export function classifyActions({ actions, actor }: z.output<typeof ClassifyInput>): z.output<typeof ClassifyOutput> {
  const { results, firstStopIndex } = gateSequence(actions, actor);
  return { rulesVersion: GATE_RULES_VERSION, contract: "default", actor, results: results.map((r, index) => ({ index, ...r })), firstStopIndex };
}

const PRINCIPLES = [
  "Discovery never commits: while exploring an application, do not activate a control that creates, changes, sends or deletes anything.",
  "Commits need approval: a person sees the exact action and its values first, and an approval covers that action only.",
  "Judgment is left to people: a step that needs a person's judgment is not performed for them.",
  "Disagreement stops work: when sources conflict, report both sides; do not choose or average.",
  "Unknown controls ask: a name that nothing recognises, a missing name or another language asks a person. Not knowing is never treated as safe.",
  "A name is read as whole words with their inflected forms. A destructive word beats a commit word, and either beats a safe one.",
  "A safe word makes a name safe only when the rest of it is about the interface: \"Close window\" is safe, \"Close deal\" is not.",
  "Cancelling, closing or ending a business object (\"Cancel subscription\") is destructive; a bare \"Cancel\" is a dismissal.",
  "A dialog's title counts: \"Continue\" in \"Delete all records?\" deletes the records.",
  "What a caller adds to a description can only make the answer stricter.",
];

export function readRules({ section }: z.output<typeof RulesInput>): z.output<typeof RulesOutput> {
  return { rulesVersion: GATE_RULES_VERSION, rules: DEFAULT_RULES.map((r) => ({ ...r })), principles: PRINCIPLES, ...(section === "contract" ? {} : { vocabulary: describeVocabulary() }) };
}

/** Numbered items in a text, those after other text on the same line included: at a line's start, or next in the count. */
function countNumbered(text: string): number {
  let count = 0;
  let previous = 0;
  for (const m of text.matchAll(/(^[ \t]*|[\s:;,])(?:\((\d{1,3})\)|(\d{1,3})[.)](?=\s))/gm)) {
    const n = Number(m[2] ?? m[3]);
    const startsLine = m.index === 0 || text[m.index - 1] === "\n" || m[1] === "\n";
    if (!startsLine && n !== 1 && n !== previous + 1) continue;
    count += 1;
    previous = n;
  }
  return count;
}

const items = (n: number) => `${n} ${n === 1 ? "item" : "items"}`;

export async function structureObjective({ objective: text, applicationName }: z.output<typeof ObjectiveInput>): Promise<z.output<typeof ObjectiveOutput>> {
  const parsed = await new HeuristicPlanner().parseObjective({ objectiveText: text, appName: applicationName?.trim() || "the application" });
  const read = parseRequirements(text.trim());
  const measures = read.length - parsed.requirements.length;
  const seen = countNumbered(text);
  const notes: string[] = [];
  if (seen > read.length) notes.push(`${items(seen)} with a number were seen and ${read.length} read. Put each requirement on its own numbered line.`);
  if (measures > 0) notes.push(`${items(measures)} read as a measure of success, not as a requirement, and left out of the requirements.`);
  if (!parsed.requirements.length) notes.push("No requirement was found. Put each one on its own numbered line.");
  else if (!seen && !/^\s*[-•*]\s/m.test(text)) notes.push("There is no list. Only sentences with words such as must, need, should or require were read as requirements; others may have been missed.");
  return { planner: "heuristic", modelCalls: 0, objective: ObjectiveOutput.shape.objective.parse(parsed), notes };
}

/** The same data twice, as MCP asks: for programs, and as text for clients that show only text. */
function answer<T extends object>(data: T) {
  const text = JSON.stringify(data);
  return { content: [{ type: "text" as const, text }], structuredContent: JSON.parse(text) as T & Record<string, unknown> };
}

const annotations = { readOnlyHint: true, idempotentHint: true, openWorldHint: false };

export function registerTools(server: McpServer): void {
  server.registerTool("synforma_classify_action", {
    title: "Check interface actions",
    description: "Check interface actions BEFORE performing them in any web application. Send the next 1 to 20 actions in order, describing each control exactly as the accessibility tree gives it (name, role, and the title of the dialog it is in). Returns, for each, its class, whether you may proceed, must ask a person, must leave it to a person, or must stop, and the word that decided it. Perform only the actions before firstStopIndex. Do not send typed text, passwords or personal data. This judges your description; it cannot see the page.",
    inputSchema: ClassifyInput,
    outputSchema: ClassifyOutput,
    annotations,
  }, async (input) => answer(classifyActions(input)));

  server.registerTool("synforma_read_rules", {
    title: "Read the rules",
    description: "Read the rules Synforma applies to interface actions: the four action classes, what an agent may do in each, how names are judged, and the word lists in English and Spanish. Read this once at the start of a task; use synforma_classify_action for each action.",
    inputSchema: RulesInput,
    outputSchema: RulesOutput,
    annotations,
  }, async (input) => answer(readRules(input)));

  server.registerTool("synforma_structure_objective", {
    title: "Structure an objective",
    description: "Turn a written work objective into structured requirements: who it applies to, what must be true, accepted values, deadlines, and which requirements need a person's judgment. Uses fixed rules, not a language model. Put each requirement on its own numbered line. Check the notes: they say when something may have been missed.",
    inputSchema: ObjectiveInput,
    outputSchema: ObjectiveOutput,
    annotations,
  }, async (input) => answer(await structureObjective(input)));
}
