import type { McpServer } from "@modelcontextprotocol/server";
import type { z } from "zod";
import { GATE_RULES_VERSION, gateSequence, OWN_RULES } from "../../engine/gate";
import { DEFAULT_RULES } from "../../engine/trust";
import { describeVocabulary } from "../../interaction/vocabulary";
import { HeuristicPlanner, parseRequirements } from "../../planner/heuristic";
import type { Requirement } from "../../types";
import { ClassifyInput, ClassifyOutput, ObjectiveInput, ObjectiveOutput, RulesInput, RulesOutput } from "./schemas";

/**
 * The three tools of the MCP endpoint. Each is a pure function of its input: none calls a model, uses the budget,
 * reads the store or fetches an address.
 */

export function classifyActions({ actions, actor }: z.output<typeof ClassifyInput>): z.output<typeof ClassifyOutput> {
  const { results, firstStopIndex } = gateSequence(actions, actor);
  return { rulesVersion: GATE_RULES_VERSION, contract: "default", actor, results: results.map((r, index) => ({ index, ...r })), firstStopIndex };
}

/** Each of these is held to what the gate does by generated checks (verify/mcp.spec.ts), which repeat its text word for word. */
const PRINCIPLES = [
  "Discovery never commits: while exploring an application, do not activate a control that creates, changes, sends or deletes anything.",
  "Commits need approval: a person sees the exact action and its values first, and an approval covers that action only.",
  "Judgment is left to people: a step that needs a person's judgment is not performed for them.",
  "Disagreement stops work: when sources conflict, report both sides; do not choose or average.",
  "Unknown controls ask: a click on a name that nothing recognises, a missing name or a name in another language asks a person. Not knowing is never treated as safe. The same holds for choosing, ticking or opening a button, link, tab, menu item, row or anything else that holds no value, and for a control without a role.",
  "A link or a tab also needs a known name, such as \"Orders\" or \"Payment history\", or an address that opens another page of the site given as currentUrl and does not repeat a word of the unknown name, however long the name is.",
  "Entering text, choosing a value and ticking a box take a draft only inside a form, so send inForm. Outside a form, and where inForm is left out, an entry can take effect at once and asks. Outside a form the name counts as well: one that is destructive leaves the entry to a person.",
  "A switch asks, whatever it is called and wherever it stands, because it usually takes effect at once. Clicking an option asks unless its name is known to be safe; choose a value with kind select.",
  "A field whose own words ask for a judgment (\"Approved by\") and a box whose words are a statement of whoever ticks it (\"I agree to the terms\") are left to a person. They are recognised by a list of words in English and Spanish, and what the list lacks is not: set judgment when you know better.",
  "A name is read as whole words with their endings, and every part of it counts. A word for something destructive or for a commit counts wherever it stands in the name of a button or a menu item, and no word beside it lets the action proceed: \"Update status\" asks and \"Archive report\" is left to a person.",
  "A safe word makes a name safe only when the rest of it is accounted for: \"Close window\" is safe, \"Close deal\" is not. An amount, a percentage, two numbers with a mark between them, a number with a sign, or a symbol that is no arrow, no cross and no punctuation never is: \"Continue - $49.99\" asks. One or two plain digits are taken for a count. A record's number is accounted for after a word that shows or opens the record: \"View PO-1042\" is safe, \"Continue PO-1042\" asks.",
  "A word that agrees, such as \"OK\", \"Yes\", \"Done\" or \"I understand\", is safe nowhere, alone or with other words.",
  "Cancelling, closing or ending a business object or a record's number written like PO-1042 (\"Cancel subscription\", \"Cancel PO-1042\") is destructive. Cancel or close in front of anything else that is no piece of interface asks, \"Cancel PO 1042\" and \"Close tab\" included. A bare \"Cancel\" outside a dialog is a dismissal.",
  "In a dialog no click on a button, link, tab or menu item proceeds, whatever it is called and whatever the title says: it can be the answer to what the dialog proposes. A destructive title makes going ahead destructive: \"Continue\" in \"Delete all records?\" deletes the records.",
  "An address is read for English and Spanish words, whatever comes with it. A destructive one (/orders/7/delete) leaves the action to a person, a commit word (/logout) asks, and opening any other page of the site is a read. A word such as paid, and letters such as those of PAY-3020, ask too, because nothing shows that they name a place or a record. An address in another language is not recognised, so say so with commits when you know what it does. What stands after the sixtieth word of an address is unknown.",
  "Some commit words in an address usually open a form or a list and count only after a record's number or as the value of a key such as action: create, import, share, checkout, order, book, issue, post, update, register, invite, schedule, sign and place, and the Spanish crear, reservar, pedir, emitir, actualizar, registrar, invitar, programar, firmar, importar and compartir.",
  "In an address, cancel, close, stop and end count whatever record or object stands next to them.",
  "A link that stays on the page you are on is read by what it adds to the address, such as ?page=2, and not by the words that were there already.",
  "A name or a dialog that you send with navigate or wait is read as for a click.",
  "Submitting a form asks, whatever the button is called; only a click on a search, find or filter button is taken as a read.",
  "Secrets and files ask: a password field, a file field, and a field named like a secret in English or Spanish, or \"password\" in a few other languages. The names are a list, and a secret under another name is not recognised. Send inputType when you know it.",
  "The flags commits, judgment, conflicting and submitsForm, and a dialog's title, can only make an answer stricter. A role, an address or inForm says what the control is, and can make an unknown one known.",
  "No answer is looser than the one Synforma gives itself for a control that it sees, nor than what it does with a field that is a person's. Where an answer is stricter because you describe the control and Synforma does not see it, rule names the reason, one of ownRules.",
];

export function readRules({ section }: z.output<typeof RulesInput>): z.output<typeof RulesOutput> {
  return {
    rulesVersion: GATE_RULES_VERSION,
    rules: DEFAULT_RULES.map((r) => ({ ...r })),
    principles: PRINCIPLES,
    ownRules: OWN_RULES.map(({ id, because }) => ({ id, because })),
    ...(section === "contract" ? {} : { vocabulary: describeVocabulary() }),
  };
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
/** Put between the digits of a number too long to be one: the parser reads on to its end from every digit of it. */
const DIGIT_BREAK = "\uFDD3";
const REACH = 300;
function hideUnclosed(text: string): string {
  const out = text.replace(/[\uFDD0-\uFDEF]/g, "").replace(/\d{16,}/g, (run) => run.replace(/\d{15}(?=\d)/g, `$&${DIGIT_BREAK}`)).split("");
  let bracket = Infinity;
  let quote = Infinity;
  for (let i = out.length - 1; i >= 0; i--) {
    if (out[i] === ")") bracket = i;
    else if (/['"\u2019\u201D]/.test(out[i])) quote = i;
    else if (out[i] === "(" ? bracket - i > REACH && out[i - 1] !== "\n" && i > 0 : HIDDEN[out[i]] !== undefined && quote - i > REACH) out[i] = HIDDEN[out[i]];
  }
  return out.join("");
}
const showHidden = (json: string) => Object.entries(HIDDEN).reduce((s, [shown, hidden]) => s.replaceAll(hidden, shown), json).replaceAll(DIGIT_BREAK, "");

/**
 * The parser splits the values in brackets at every "or", also inside "Major", and takes an apostrophe for a quotation
 * mark. Hidden from it, both are left alone; only the accepted and rejected values are taken from that reading.
 */
const INNER = { o: "\uFDD4", O: "\uFDD5", "'": "\uFDD6" } as const;
function hideInner(text: string): string {
  const spaced = text.replace(/(?<=\p{L})(o)(?=r)|(o)(?=r\p{L})/giu, (o) => INNER[o as "o" | "O"]);
  let open = false;
  return spaced.replace(/(['"\u201C\u201D\u2018\u2019])/g, (mark, _m, at: number) => {
    const before = /[\p{L}\p{N}\uFDD4\uFDD5]/u.test(spaced[at - 1] ?? ""), after = /[\p{L}\p{N}\uFDD4\uFDD5]/u.test(spaced[at + 1] ?? "");
    if (mark === "'" && before && (after || !open)) return INNER["'"];
    open = mark === "\u201C" || mark === "\u2018" || (!before && !open);
    return mark;
  });
}
const showInner = (s: string) => Object.entries(INNER).reduce((all, [shown, hidden]) => all.replaceAll(hidden, shown), s);

/** Words that begin an explanation, not a value: "(required, set by the manager)". */
const EXPLAINS = /^(required|optional|mandatory|obligatory|if|when|unless|set by|decided by|approved by|by|see|e\.g|i\.e|for example|such as|including|obligatori[oa]|opcional|si|por|seg[uú]n)\b/i;

/** The values each requirement accepts and rejects, and how many brackets were read as an explanation instead. */
function valuesOf(requirements: Requirement[], text: string): { requirements: Requirement[]; explanations: number } {
  if (!requirements.some((r) => r.expectation?.acceptedValues || r.expectation?.rejectedValues)) return { requirements, explanations: 0 };
  const careful = new Map(parseRequirements(hideInner(text)).map((r) => [showInner(r.text), r.expectation]));
  let explanations = 0;
  const values = (all: string[] | undefined) => {
    const shown = all?.map((v) => showInner(v).trim()).filter(Boolean);
    if (!shown?.length) return undefined;
    if (!shown.some((v) => EXPLAINS.test(v))) return shown;
    explanations += 1;
    return undefined;
  };
  const read = requirements.map((r) => {
    if (!r.expectation) return r;
    const expectation = { ...r.expectation, acceptedValues: values(careful.get(r.text)?.acceptedValues), rejectedValues: values(careful.get(r.text)?.rejectedValues) };
    return { ...r, expectation };
  });
  return { requirements: read, explanations };
}

/** A stretch of time or a day, in the ways a deadline is written. */
const TIME = /\b(?:\d+|an?|one|two|three|four|five|six|seven|eight|nine|ten|twelve|fourteen|fifteen|twenty|thirty|sixty|ninety|un|una|dos|tres|cinco|diez|quince|treinta)[ -](?:(?:business|working|calendar|full) )?(?:minutes?|hours?|days?|weeks?|months?|quarters?|years?|minutos?|horas?|d[ií]as?|semanas?|mes|meses|a[nñ]os?)(?![\p{L}\p{N}])|\b(?:by|before|until|after|due|than|on|antes del?|hasta)\s(?:the\s|el\s)?(?:end of|\d{1,2}(?:st|nd|rd|th)?(?=[ /.-])|\d{4}|q[1-4]|next|tomorrow|today|noon|midnight|month[- ]end|year[- ]end|(?:mon|tues|wednes|thurs|fri|satur|sun)day|(?:jan|feb|mar|apr|jun|jul|aug|sep|oct|nov|dec)[a-z]*|may\b|fin de)/giu;
/** Somebody has to agree, in words the parser does not count as judgment. */
const AGREEMENT = /\b(approv|sign(?:ed|s)?[ -]?off|signature|signed|authori[sz]|consent|permission|endors|agreed|clearance|aprob|autoriz|consentimiento|permiso|firma)/i;

/** What a requirement says and its structure does not: a deadline in other words, or an agreement. */
const unreadTimes = (r: Requirement) => {
  const e = r.expectation;
  return [...r.text.matchAll(TIME)].length > [e?.withinDays, e?.atLeastDays, e?.atMostDays].filter((d) => d !== undefined).length;
};
/** In "a status (Approved, Forwarded)" the word is a value, not something that somebody has to do. */
const needsAgreement = (r: Requirement) => !r.judgment && AGREEMENT.test(r.expectation?.acceptedValues ? r.text.replace(/\([^)]*\)/g, "") : r.text);
const ids = (all: Requirement[]) => `${all.slice(0, 20).map((r) => r.id).join(", ")}${all.length > 20 ? ` and ${all.length - 20} more` : ""}`;

/** An objective with its lines kept and every other run of white space, which means nothing to the parser, as one space. */
const tidy = (text: string) => text.replace(/\r\n?|[\v\f\u0085\u2028\u2029]/g, "\n").replace(/[^\S\n]+/g, " ").replace(/ ?\n[ \n]*/g, "\n").trim();

/** A list that goes on after other text on its line: "Must have: - A budget - An owner". */
const LIST_IN_LINE = /(?:^|[:;])\s*[-•*]\s|\s[-•*]\s.*\s[-•*]\s/;

/** Several bullets that were read as one item: "- A budget - An owner - Approval by legal", "* A budget • An owner". */
const holdsSeveral = (item: string) => /\s[•*]\s|\s-\s(?:an?|the|una?|el|la)\s/i.test(item) || LIST_IN_LINE.test(item);

/** "Every opportunity must have:" only introduces a list. "Legal must approve before anything is sent:" does not. */
const INTRODUCES = /\b(?:must|needs?|should|shall|requires?|required)(?: to)?(?: (?:have|include|contain|show|hold|be|meet|record|state|provide))?(?: (?:all|the|these|following|items|requirements|fields|of|things))*\s*:$/i;
const OBLIGES = /\b(?:must|needs?|should|shall|requires?|required|approv\w*|sign\w*|review\w*|never|before|unless|only|debe\w*)\b/i;
const onlyIntroduces = (s: string) => s.endsWith(":") && !OBLIGES.test(s.replace(INTRODUCES, ""));

/** The opening that the parser takes off the target behaviour: "We want our staff to". */
const OPENING = /^(?:i|we)\s+(?:want|need|would like)\b[\w\s]*\bto\s+$/i;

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
  const repeated = (s: string) => !LIST_IN_LINE.test(s) && used.some((u) => u.toLowerCase().includes(s.toLowerCase()) || (s.toLowerCase().endsWith(u.toLowerCase()) && OPENING.test(s.slice(0, -u.length))));
  return sentences.filter((s) => /\p{L}{2}/u.test(s) && !onlyIntroduces(s) && !repeated(s)).length;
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
  // The parser fills in what the text does not say. A default must not look like something that was read.
  const lower = text.toLowerCase();
  const behavior = parsed.targetBehavior.replace(/^\s*(?:\(?\d+[.)]|[-•*])\s*/, "");
  const population = lower.includes(parsed.population.toLowerCase()) ? parsed.population : undefined;
  const targetBehavior = /\p{L}{2}/u.test(behavior) && !read.some((r) => r.text.toLowerCase() === behavior.toLowerCase()) ? parsed.targetBehavior : undefined;
  const successDefinition = lower.includes(parsed.successDefinition.toLowerCase()) ? parsed.successDefinition : undefined;
  const notes: string[] = [];
  if (seen > read.length) notes.push(`${items(seen)} with a number were seen and ${read.length} read. Put each requirement on its own numbered line.`);
  if (measures > 0) notes.push(`${items(measures)} read as a measure of success, not as a requirement, and left out of the requirements.`);
  if (!parsed.requirements.length) notes.push("No requirement was found. Put each one on its own numbered line.");
  else if (!seen && !/^\s*[-•*]\s/m.test(text)) notes.push("There is no list. Only sentences with words such as must, need, should or require were read as requirements; others may have been missed.");
  else {
    const named = text.replace(/\s+in this system\b/i, () => ` in ${application}`);
    const unread = countUnread(named, read, [targetBehavior, successDefinition, ...parsed.policyConstraints].filter((s) => s !== undefined));
    if (unread) notes.push(`${unread} ${unread === 1 ? "line or sentence" : "lines or sentences"} outside the list may have been missed. Put each requirement, with its accepted values, on one numbered line of its own.`);
  }
  const merged = parsed.requirements.filter((r) => holdsSeveral(r.text));
  if (merged.length) notes.push(`${ids(merged)}: may hold several items in one, so some may have been missed. Put each requirement on its own numbered line.`);
  const { requirements, explanations } = valuesOf(parsed.requirements, text);
  if (explanations) notes.push(`${explanations === 1 ? "One bracket or quotation was" : `${explanations} brackets or quotations were`} read as an explanation, not as accepted or rejected values.`);
  const times = requirements.filter(unreadTimes);
  if (times.length) notes.push(`${ids(times)}: a time or a date is in the text and not in the structure. Only whole numbers of days are read, as in "within 30 days", "at least 3 days" and "at most 5 days".`);
  const agreements = requirements.filter(needsAgreement);
  if (agreements.length) notes.push(`${ids(agreements)}: somebody has to agree to something, although judgment is false. Treat it as a person's decision.`);
  const absent = [population ? "" : "who it applies to", targetBehavior ? "" : "what people should do"].filter(Boolean);
  if (absent.length) notes.push(`The text does not say ${absent.join(" or ")} in words the rules recognise, so that is left out.`);
  const shown = JSON.parse(showHidden(JSON.stringify({ ...parsed, requirements, population, targetBehavior, successDefinition }))) as typeof parsed;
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
