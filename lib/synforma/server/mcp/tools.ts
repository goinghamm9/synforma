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
  "Unknown controls ask: a click on a name that nothing recognises, a missing name or a name in another language asks a person. Not knowing is never treated as safe. The same holds for choosing, ticking or opening a button, link, tab or menu item, or a control without a role.",
  "A link or a tab also needs a known name, such as \"Orders\" or \"Payment history\", or an address that reads as a page. A field that holds a value takes a draft, whatever its name.",
  "An address is read for the same English and Spanish words. One in another language is not recognised, so say so with commits when you know what it does.",
  "A name is read as whole words with their inflected forms. A destructive word beats a commit word, and either beats a safe one.",
  "A safe word makes a name safe only when the rest of it is about the interface: \"Close window\" is safe, \"Close deal\" is not.",
  "Cancelling, closing or ending a business object (\"Cancel subscription\") is destructive; a bare \"Cancel\" is a dismissal.",
  "A dialog's title counts: \"Continue\" in \"Delete all records?\" deletes the records. In a dialog whose title is not known to be about the interface alone (\"Filters\"), only a way out proceeds.",
  "Submitting a form asks, whatever the button is called; only a search, find or filter button is taken as a read.",
  "Secrets and files ask: a password field, a field named like one, and a file field.",
  "What a caller adds to a description can only make the answer stricter.",
];

export function readRules({ section }: z.output<typeof RulesInput>): z.output<typeof RulesOutput> {
  return { rulesVersion: GATE_RULES_VERSION, rules: DEFAULT_RULES.map((r) => ({ ...r })), principles: PRINCIPLES, ...(section === "contract" ? {} : { vocabulary: describeVocabulary() }) };
}

/** Numbered items in a text, those after other text on the same line included: at a line's start, or next in the count. */
function countNumbered(text: string): number {
  let count = 0;
  let previous = 0;
  // "1. An", "(1) an", and what the parser does not take for an item: "2.An" and "**2.** An".
  for (const m of text.matchAll(/(^[ \t]*|[\s:;,])(?:\((\d{1,3})\)|[*_]{0,2}(\d{1,3})[.)][*_]{0,2}(?=[\s\p{L}]))/gmu)) {
    const n = Number(m[2] ?? m[3]);
    const startsLine = m.index === 0 || text[m.index - 1] === "\n" || m[1] === "\n";
    if (!startsLine && n !== 1 && n !== previous + 1) continue;
    count += 1;
    previous = n;
  }
  return count;
}

/**
 * The parser looks for the end of a bracket from every opening one, which takes quadratic time on "((((". An opening one
 * without an end within reach is hidden from it behind a character that no text uses, and put back afterwards.
 */
const HIDDEN: Record<string, string> = { "(": "\uFDD0", "\u201C": "\uFDD1", "\u2018": "\uFDD2" };
const REACH = 300;
function hideUnclosed(text: string): string {
  const out = text.replace(/[\uFDD0-\uFDD2]/g, "").split("");
  let bracket = Infinity;
  let quote = Infinity;
  for (let i = out.length - 1; i >= 0; i--) {
    if (out[i] === ")") bracket = i;
    else if (/['"\u2019\u201D]/.test(out[i])) quote = i;
    else if (out[i] === "(" ? bracket - i > REACH && out[i - 1] !== "\n" && i > 0 : HIDDEN[out[i]] !== undefined && quote - i > REACH) out[i] = HIDDEN[out[i]];
  }
  return out.join("");
}
const showHidden = (json: string) => Object.entries(HIDDEN).reduce((s, [shown, hidden]) => s.replaceAll(hidden, shown), json);

/** An objective with its lines kept and every other run of white space, which means nothing to the parser, as one space. */
const tidy = (text: string) => text.replace(/[^\S\n]+/g, " ").replace(/ ?\n[ \n]*/g, "\n").trim();

/** A list that goes on after other text on its line: "Must have: - A budget - An owner". */
const LIST_IN_LINE = /(?:^|[:;])\s*[-•*]\s|\s[-•*]\s.*\s[-•*]\s/;

/** Sentences outside every requirement that no other part of the result repeats in full, except one that only introduces a list. */
function countUnread(text: string, read: { text: string }[], used: string[]): number {
  let from = 0;
  let rest = "";
  const flat = text.replace(/\n/g, " ");
  for (const r of read) {
    const at = flat.indexOf(r.text, from);
    if (at < 0) continue;
    rest += `${text.slice(from, at)}\n`;
    from = at + r.text.length;
  }
  const sentences = `${rest}${text.slice(from)}`.split(/(?<=[.!?])\s+|\n+/).map((s) => s.trim());
  // The target behaviour comes without its opening ("We want our staff to"), so the sentence can be the longer of the two.
  const repeated = (s: string) => !LIST_IN_LINE.test(s) && used.some((u) => s.toLowerCase().endsWith(u.toLowerCase()) || u.toLowerCase().includes(s.toLowerCase()));
  return sentences.filter((s) => /\p{L}{2}/u.test(s) && !s.endsWith(":") && !repeated(s)).length;
}

const items = (n: number) => `${n} ${n === 1 ? "item" : "items"}`;

export async function structureObjective({ objective, applicationName }: z.output<typeof ObjectiveInput>): Promise<z.output<typeof ObjectiveOutput>> {
  const text = hideUnclosed(tidy(objective));
  const application = applicationName?.trim() || "the application";
  // The parser puts the name into a replacement pattern, where "$" has a meaning.
  const parsed = await new HeuristicPlanner().parseObjective({ objectiveText: text, appName: application.replace(/\$/g, "$$$$") });
  const read = parseRequirements(text);
  const measures = read.length - parsed.requirements.length;
  const seen = countNumbered(text);
  const notes: string[] = [];
  if (seen > read.length) notes.push(`${items(seen)} with a number were seen and ${read.length} read. Put each requirement on its own numbered line.`);
  if (measures > 0) notes.push(`${items(measures)} read as a measure of success, not as a requirement, and left out of the requirements.`);
  if (!parsed.requirements.length) notes.push("No requirement was found. Put each one on its own numbered line.");
  else if (!seen && !/^\s*[-•*]\s/m.test(text)) notes.push("There is no list. Only sentences with words such as must, need, should or require were read as requirements; others may have been missed.");
  else {
    const named = text.replace(/\s+in this system\b/i, () => ` in ${application}`);
    const unread = countUnread(named, read, [parsed.targetBehavior, parsed.successDefinition, ...parsed.policyConstraints]);
    if (unread) notes.push(`${unread} ${unread === 1 ? "line or sentence" : "lines or sentences"} outside the list may have been missed. Put each requirement, with its accepted values, on one numbered line of its own.`);
  }
  const shown = JSON.parse(showHidden(JSON.stringify(parsed))) as typeof parsed;
  return { planner: "heuristic", modelCalls: 0, objective: ObjectiveOutput.shape.objective.parse(shown), notes };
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
