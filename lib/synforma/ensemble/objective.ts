import { keywordsOf } from "../interaction/grounding";
import { normalizeText } from "../interaction/text";
import { needsJudgment } from "../planner/heuristic";
import type { ParsedObjective, Requirement } from "../types";
import { align } from "./align";
import type { EnsembleItem, EnsembleJob, ItemAnswer, ItemOutcome } from "./types";

/** The objective job: what becomes of the members' readings of the objective text. Pure. */

/** The least share of a proposed constraint's keywords that the objective must contain. */
const STATED = 0.6;
/** Longest text of a member in the table. */
const MAX_SHOWN = 300;

/** What a model that answered made of the objective. */
export interface Reading {
  member: string;
  parsed: ParsedObjective;
}

/** A model's word on what the objective is about, where it differs from the rules'. */
export interface Lead {
  member: string;
  objectHints: string[];
  entryHints: string[];
}

export interface ObjectiveResult {
  parsed: ParsedObjective;
  /** In member order. Nothing of them is in `parsed`. */
  leads: Lead[];
  /** The same requirements with nothing of a model in them but the list itself, when the rules found none: what the members of the mapping job are told. */
  neutral: ParsedObjective;
  items: EnsembleItem[];
}

const isBlank = (text: string) => !text.trim();
/** A member's text as the table shows it. */
export const shown = (text: string) => text.slice(0, MAX_SHOWN);
const said = (member: string, text: string, counted = true): ItemAnswer => ({ member, answer: shown(text), counted });
const agreement = (answers: unknown[]): ItemOutcome => (answers.length > 1 ? "agreed" : answers.length ? "single" : "silent");

/** Whether the rules call these words a judgment, whatever flag came with them. */
export const wordedAsJudgment = (r: Requirement): boolean => needsJudgment(`${r.text} ${r.expectation?.fieldHint ?? ""}`);
/** The same for a requirement whose flag is the rules' own. */
const rulesFlag = (r: Requirement): boolean => r.judgment || wordedAsJudgment(r);

/** A requirement, what the models that listed it call it when the rules did not, and the models that call it a judgment. */
interface Listed {
  requirement: Requirement;
  listedBy: ItemAnswer[];
  flaggedBy: string[];
  /** Of those, the ones that may mean another: a line they flagged matched no requirement, and the number of lines they flagged. */
  perhaps?: { member: string; lines: number }[];
  /** The same requirement as each of those models gave it. */
  given?: { member: string; requirement: Requirement }[];
  /** What of what they say beyond its words is in force, and why the rest is not. */
  settled?: Expected;
}

export const expectationId = (requirementId: string): string => `requirement:${requirementId}:expectation`;
const ITS_WORDS = "nothing beyond its words";

/**
 * What a requirement says beyond its words, in words for a person. It decides where the rules place the requirement and
 * what they enter there, so a person must see whose it is.
 */
function expectationOf({ text, kind, expectation: e }: Requirement): string {
  const list = (words: string, values: string[] | undefined) => (values?.length ? [`${words}: ${values.join(", ")}`] : []);
  const days = (words: string, n: number | undefined) => (n ? [`${words} ${n} days`] : []);
  const parts = [
    ...(kind === "field" ? [] : [`kind: ${kind}`]),
    ...(e?.fieldHint && normalizeText(e.fieldHint) !== normalizeText(text) ? [`field: ${e.fieldHint}`] : []),
    ...list("accepted", e?.acceptedValues),
    ...list("not accepted", e?.rejectedValues),
    ...days("within", e?.withinDays),
    ...days("at least", e?.atLeastDays),
    ...days("at most", e?.atMostDays),
  ];
  return parts.join("; ") || ITS_WORDS;
}

/** What becomes of what models say a requirement accepts. */
interface Expected {
  /** What they say of it that cannot hold together, in words: then it is a judgment. */
  conflicts: string[];
  /** What the objective does not say. */
  unstated: string[];
  /** The fields they name for it, when there are several. */
  named: string[];
}

/** Words in a row, whatever stands between them: " net 30 days ". */
const wordsIn = (text: string): string => ` ${(text.normalize("NFKC").toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []).join(" ")} `;

/** Words that turn a sentence around. "No later than" and the like only set a limit. */
const NEGATION = / (?:not|no(?! (?:later|earlier|more|less|fewer) )|never|without|except|excluding|excludes?|avoid|unless|neither|nor|cannot|(?:isn|aren|wasn|don|doesn|didn|won|can|shouldn|mustn) t|(?:other|rather) than|instead of|anything but|sin|ni|nunca|excepto|salvo|nicht|keine?[mnrs]?|ohne|niemals|pas|sans|sauf|jamais) /;
/** The same where it does not begin something else: "Approved and not Prospecting" says nothing against Approved. */
const TURNS_BACK = new RegExp(` (?!(?:and|or|but) )\\S+(?=${NEGATION.source})`);

/**
 * Whether the objective has these words in a part of a sentence that says "not": before them, however far ("not Prospecting
 * or Closed"), or after them up to a comma ("Prospecting is not enough"). Read broadly: taken for excluded once too often, a
 * value is asked about. `others` are values too, and a "no" inside one of them turns nothing around.
 */
function isExcluded(value: string, objectiveText: string, others: readonly string[]): boolean {
  const own = wordsIn(value);
  const plain = (text: string) => others.reduce((t, o) => (wordsIn(o) === own || wordsIn(o).trim() === "" ? t : t.replaceAll(wordsIn(o), " x ")), text);
  return objectiveText.split(/[.;:!?()\n]+/).some((part) => {
    const pieces = part.split(",").map(wordsIn);
    return pieces.some((piece, i) => {
      const at = piece.indexOf(own);
      if (at < 0) return false;
      const before = plain(` ${pieces.slice(0, i).join(" ")} ${piece.slice(0, at)} `.replace(/ +/g, " "));
      return NEGATION.test(before) || TURNS_BACK.test(` x${plain(piece.slice(at + own.length - 1))}`);
    });
  });
}

/**
 * A requirement that only models listed. Nothing in it is one model's choice but its wording, which a person reads. What it
 * accepts is what the models gave, as far as the objective says it in the same words. Where they say what cannot hold
 * together nobody chooses for the person: it is a judgment requirement, and that part is left out.
 */
function settle(given: { member: string; requirement: Requirement }[], objectiveText: string): { requirement: Requirement; settled: Expected } {
  const objective = wordsIn(objectiveText);
  const [{ requirement: first }] = given;
  const all = given.map(({ member, requirement: r }) => ({ member, e: r.expectation }));
  const conflicts: string[] = [];
  const unstated = new Set<string>();
  const key = (value: string) => wordsIn(value).trim() || value.trim().toLowerCase();
  const says = (value: string) => wordsIn(value).trim() !== "" && objective.includes(wordsIn(value));
  const whoSays = (test: (e: NonNullable<Requirement["expectation"]>) => boolean) => all.filter((x) => x.e && test(x.e)).map((x) => x.member).join(", ");
  const has = (list: string[] | undefined, value: string) => (list ?? []).some((v) => key(v) === key(value));

  const distinct = (pick: "acceptedValues" | "rejectedValues") => [...new Map(all.flatMap((x) => x.e?.[pick] ?? []).filter((v) => !isBlank(v)).map((v) => [key(v), v])).values()];
  const [accepted, rejected] = [distinct("acceptedValues"), distinct("rejectedValues")];
  const torn = accepted.filter((v) => has(rejected, v));
  for (const v of torn) conflicts.push(`"${v}" is accepted by ${whoSays((e) => has(e.acceptedValues, v))} and not accepted by ${whoSays((e) => has(e.rejectedValues, v))}`);
  // Two that accept values and have none in common.
  const choices = all.filter((x) => x.e?.acceptedValues?.some((v) => !isBlank(v)));
  const apart = choices.some((a) => choices.some((b) => !a.e!.acceptedValues!.some((v) => has(b.e!.acceptedValues, v))));
  if (apart && !torn.length) conflicts.push(choices.map((x) => `${x.member} accepts ${x.e!.acceptedValues!.map((v) => `"${v}"`).join(", ")}`).join("; "));
  // The objective has the value, and says that it does not count.
  const excluded = accepted.filter((v) => !has(torn, v) && says(v) && isExcluded(v, objectiveText, accepted));
  for (const v of excluded) conflicts.push(`"${v}" is accepted by ${whoSays((e) => has(e.acceptedValues, v))}, and the objective has it where it says "not"`);
  const kept = (values: string[]) => values.filter((v) => !has(torn, v) && (says(v) || !unstated.add(v)));
  const [acceptedValues, rejectedValues] = [apart ? [] : kept(accepted.filter((v) => !has(excluded, v))), kept(rejected)];

  const days: Partial<Record<"withinDays" | "atLeastDays" | "atMostDays", number>> = {};
  for (const [pick, words] of [["withinDays", "within"], ["atLeastDays", "at least"], ["atMostDays", "at most"]] as const) {
    const numbers = [...new Set(all.flatMap((x) => x.e?.[pick] || []))];
    if (numbers.length > 1) conflicts.push(numbers.map((n) => `${words} ${n} days (${whoSays((e) => e[pick] === n)})`).join(" or "));
    else if (numbers.length && !new RegExp(` ${numbers[0]} (?:\\p{L}+ )?days? `, "u").test(objective)) unstated.add(`${words} ${numbers[0]} days`);
    else if (numbers.length) days[pick] = numbers[0];
  }
  // Nor can a limit from below stand above one from above, or two from above be different ones.
  const { withinDays: within, atLeastDays: least, atMostDays: most } = days;
  const clash = (least !== undefined && least > Math.min(within ?? Infinity, most ?? Infinity)) || (within !== undefined && most !== undefined && within !== most);
  if (clash) {
    const limits = ([["withinDays", "within", within], ["atLeastDays", "at least", least], ["atMostDays", "at most", most]] as const).flatMap(([pick, words, n]) => (n === undefined ? [] : [`${words} ${n} days (${whoSays((e) => e[pick] === n)})`]));
    conflicts.push(`${limits.join(" and ")} cannot all hold`);
    for (const pick of ["withinDays", "atLeastDays", "atMostDays"] as const) delete days[pick];
  }

  // Of several names for its field none is taken: its own words say where it goes.
  const hints = [...new Map(all.flatMap((x) => (x.e?.fieldHint && !isBlank(x.e.fieldHint) ? [x.e.fieldHint] : [])).map((h) => [normalizeText(h), h])).values()];
  const expectation = { fieldHint: hints.length === 1 ? hints[0] : first.text, ...(acceptedValues.length && { acceptedValues }), ...(rejectedValues.length && { rejectedValues }), ...days };
  const kinds = new Set(given.map((x) => x.requirement.kind));
  const kind = kinds.has("field") ? "field" : first.kind;
  const requirement = { ...first, kind, expectation: all.some((x) => x.e) ? expectation : undefined };
  return { requirement, settled: { conflicts, unstated: [...unstated], named: hints.length > 1 ? hints : [] } };
}

const textsOf = (requirements: Requirement[]) => requirements.map((r) => r.text);
const inverted = (aligned: Map<number, number>) => new Map([...aligned].map(([i, j]) => [j, i]));

/**
 * The rules' list as it is. Only what a model's own list aligns with it counts, and that by its words alone: a model never
 * sees the rules' ids and numbers its own list, so one line more at the top moves every id and every place. A flag on a
 * line that matches nothing may belong to any requirement this member's list matched no line to, so each of those is a
 * judgment: asking a person once too often is the cheap mistake. Of the rest the table says how much there was, and in which
 * members' lists, because a person may want to look at the objective again; the lines themselves are no part of the plan
 * and stay out of the report.
 */
function overRulesList(list: Requirement[], readings: Reading[]): { list: Listed[]; unlisted: ItemAnswer[] } {
  const listed = list.map((requirement): Listed => ({ requirement, listedBy: [], flaggedBy: [] }));
  const unlisted: ItemAnswer[] = [];
  for (const { member, parsed } of readings) {
    const aligned = align(textsOf(list), textsOf(parsed.requirements));
    const taken = new Set(aligned.values());
    const left = parsed.requirements.filter((_, j) => !taken.has(j));
    // A line too many that repeats one of these says the same, so its flag counts too.
    const again = new Set(left.filter((r) => r.judgment).map((r) => normalizeText(r.text)));
    for (const [i, j] of aligned) if (parsed.requirements[j].judgment || again.has(normalizeText(parsed.requirements[j].text))) listed[i].flaggedBy.push(member);
    if (left.some((r) => r.judgment)) {
      const lines = parsed.requirements.filter((r) => r.judgment).length;
      listed.forEach((entry, i) => {
        if (aligned.has(i)) return;
        entry.flaggedBy.push(member);
        (entry.perhaps ??= []).push({ member, lines });
      });
    }
    const rest = distinctLines(left);
    if (rest.length) unlisted.push(said(member, moreLines(rest), false));
  }
  return { list: listed, unlisted };
}

const moreLines = (lines: Requirement[]): string => {
  const flagged = lines.filter((r) => r.judgment).length;
  return `${lines.length} more${flagged ? `, ${flagged} of them called a judgment` : ""}`;
};

/** A model's own list. The same line twice is one requirement, and a flag on either counts. */
function distinctLines(requirements: Requirement[]): Requirement[] {
  const lines = new Map<string, Requirement>();
  for (const r of requirements) {
    const line = normalizeText(r.text);
    const first = lines.get(line);
    if (line) lines.set(line, first ? { ...first, judgment: first.judgment || r.judgment } : r);
  }
  return [...lines.values()];
}

/** What the lists of all models may come to together. One reply alone can be as long; a program keeps each of its lines several times over. */
const MAX_LISTED = 60;
const MAX_LISTED_TEXT = 16_000;
const INCOMPLETE = `left out: together the lists are longer than a plan takes (${MAX_LISTED} requirements, ${MAX_LISTED_TEXT.toLocaleString("en-US")} characters), so this list is incomplete`;

/** The list when the rules found none: the first model's that has one, then what later models have that is not in it, as far as there is room. */
function listFromModels(readings: Reading[], objectiveText: string): { list: Listed[]; leftOut: ItemAnswer[] } {
  const list: (Listed & { given: { member: string; requirement: Requirement }[] })[] = [];
  const leftOut: ItemAnswer[] = [];
  let room = MAX_LISTED_TEXT;
  for (const { member, parsed } of readings) {
    const own = distinctLines(parsed.requirements);
    const over: Requirement[] = [];
    const known = inverted(align(list.map((x) => x.requirement.text), textsOf(own)));
    own.forEach((r, j) => {
      let entry = list[known.get(j) ?? -1];
      const size = r.text.length + (r.expectation?.fieldHint.length ?? 0);
      if (!entry && (list.length >= MAX_LISTED || size > room)) return void over.push(r);
      if (!entry) {
        room -= size;
        list.push((entry = { requirement: r, listedBy: [], flaggedBy: [], given: [] }));
      }
      entry.listedBy.push(said(member, r.text));
      entry.given.push({ member, requirement: r });
      if (r.judgment) entry.flaggedBy.push(member);
    });
    if (over.length) leftOut.push(said(member, moreLines(over), false));
  }
  // Their flag is the model's, not the rules': it is in `flaggedBy`.
  const numbered = list.map((by, i) => {
    const { requirement: r, settled } = settle(by.given, objectiveText);
    return { ...by, settled, requirement: { ...r, id: `r${i + 1}`, keywords: keywordsOf(r.text), judgment: false } };
  });
  return { list: numbered, leftOut };
}

/** The items of a requirement the rules did not list: who listed it, and what in it beyond its words is in force. */
function originItems({ requirement: r, listedBy, given = [], settled }: Listed): EnsembleItem[] {
  if (!listedBy.length) return [];
  const origin: EnsembleItem = { id: `requirement:${r.id}`, kind: "requirement", job: "parseObjective", subject: r.id, answers: listedBy, outcome: agreement(listedBy), applied: shown(r.text) };
  const expected = given.map((x) => said(x.member, expectationOf(x.requirement)));
  if (expected.every((x) => x.answer === ITS_WORDS)) return [origin];
  const inForce = shown(expectationOf(r));
  const answers = expected.map((x) => ({ ...x, counted: x.answer === inForce || inForce !== ITS_WORDS }));
  const outcome = answers.every((x) => x.answer === inForce) ? agreement(answers) : inForce === ITS_WORDS ? "rejected" : "cautious";
  const notes = [...(settled?.conflicts ?? []), ...(settled?.unstated.length ? [`not stated in the objective: ${settled.unstated.join(", ")}`] : []), ...(settled?.named.length ? [`no field is named, because they name several: ${settled.named.join(", ")}`] : [])];
  return [origin, { ...origin, id: expectationId(r.id), answers, outcome, applied: inForce, ...(notes.length && { note: shown(notes.join("; ")) }) }];
}

const unlistedItem = (answers: ItemAnswer[], note: string): EnsembleItem => ({
  id: "requirement:unlisted",
  kind: "requirement",
  job: "parseObjective",
  subject: "unlisted",
  answers,
  outcome: "rejected",
  note,
});
const NOT_IN_IT = "not used: the rules found a list, and these are not in it";
/** The models that wrote a requirement the rules did not list, by its id, as the items of the objective job say it. */
export const writersIn = (items: readonly EnsembleItem[]): Map<string, string[]> => new Map(items.flatMap((x) => (x.kind === "requirement" && x.id === `requirement:${x.subject}` && x.applied !== undefined ? [[x.subject, x.answers.map((a) => a.member)] as const] : [])));

/** Only ever a flag: nobody answers "no", so there is nothing to dispute. */
export function judgmentItem(requirementId: string, job: EnsembleJob, answers: ItemAnswer[]): EnsembleItem {
  return { id: `judgment:${requirementId}`, kind: "judgment", job, subject: requirementId, answers, outcome: agreement(answers), ...(answers.length && { applied: "judgment" }) };
}

export const flag = (member: string, confidence?: number): ItemAnswer => ({ member, answer: "judgment", ...(confidence !== undefined && { confidence }), counted: true });

function readRequirements(base: ParsedObjective, readings: Reading[], objectiveText: string): { requirements: Requirement[]; unflagged: Requirement[]; items: EnsembleItem[] } {
  const byRulesList = base.requirements.length > 0;
  const { list, unlisted } = byRulesList ? overRulesList(base.requirements, readings) : (({ list, leftOut }) => ({ list, unlisted: leftOut }))(listFromModels(readings, objectiveText));
  const origins = [...list.flatMap(originItems), ...(unlisted.length ? [unlistedItem(unlisted, byRulesList ? NOT_IN_IT : INCOMPLETE)] : [])];
  // With no model the parse is the rules' own, so their item says what that parse says.
  const byRules = list.map(({ requirement: r }) => (readings.length ? rulesFlag(r) : r.judgment));
  const judgments = list.map(({ requirement: r, flaggedBy, perhaps = [], settled }, i): EnsembleItem => {
    const torn = settled?.conflicts.length ? [`readers say what cannot hold together: ${shown(settled.conflicts.join("; "))}`] : [];
    const notes = [...torn, ...perhaps.map(({ member, lines }) => `${perhaps.length > 1 ? `${member}: ` : ""}one of ${lines} lines this member called a judgment matched no requirement; it may be this one`)];
    return { ...judgmentItem(r.id, "parseObjective", [...(byRules[i] ? ["rules"] : []), ...flaggedBy].map((member) => flag(member))), ...(torn.length && { applied: "judgment" }), ...(notes.length && { note: notes.join("; ") }) };
  });
  return {
    requirements: list.map(({ requirement }, i) => ({ ...requirement, judgment: judgments[i].applied !== undefined })),
    unflagged: list.map(({ requirement }, i) => ({ ...requirement, judgment: byRules[i] })),
    items: [...origins, ...judgments],
  };
}

/** The rules' constraints as they are, then those a model proposes. One that the objective does not state is shown and left out. */
function readConstraints(own: string[], readings: Reading[], objectiveText: string): { constraints: string[]; items: EnsembleItem[] } {
  const objective = new Set(keywordsOf(objectiveText));
  const isStated = (text: string) => {
    const keywords = keywordsOf(text);
    return keywords.length > 0 && keywords.filter((k) => objective.has(k)).length >= STATED * keywords.length;
  };
  const distinct = [...new Set(own)].map((text) => ({ byRules: true, said: [{ member: "rules", text }] }));
  for (const { member, parsed } of readings) {
    // One that is like another of the same model is one of its own; the same line again is not.
    const lines = new Set([""]);
    const theirs = parsed.policyConstraints.filter((t) => !lines.has(normalizeText(t)) && lines.add(normalizeText(t)));
    const known = inverted(align(distinct.map((x) => x.said[0].text), theirs));
    theirs.forEach((text, j) => {
      const entry = distinct[known.get(j) ?? -1];
      if (entry) entry.said.push({ member, text });
      else distinct.push({ byRules: false, said: [{ member, text }] });
    });
  }
  const constraints = [...own];
  const items = distinct.map(({ byRules, said: wordings }, i): EnsembleItem => {
    // The first wording that the objective states: one may embroider what another says plainly.
    const inForce = byRules ? wordings[0].text : wordings.find((w) => isStated(w.text))?.text;
    const answers = wordings.map((w) => said(w.member, w.text, inForce !== undefined));
    const item = { id: `constraint:${i + 1}`, kind: "constraint" as const, job: "parseObjective" as const, subject: shown(inForce ?? wordings[0].text), answers };
    if (inForce === undefined) return { ...item, outcome: "rejected", note: "not stated in the objective" };
    if (!byRules) constraints.push(inForce);
    return { ...item, outcome: agreement(answers), applied: shown(inForce) };
  });
  return { constraints, items };
}

/** The texts only a person reads: the first model's that is not empty. They decide nothing, so a difference is no dispute. */
function readWording(field: "title" | "population" | "successDefinition", base: ParsedObjective, readings: Reading[]): { value: string; items: EnsembleItem[] } {
  const given = readings.map(({ member, parsed }) => ({ member, text: parsed[field] })).filter((g) => !isBlank(g.text));
  const value = given[0]?.text ?? base[field];
  if (given.every((g) => g.text === base[field])) return { value, items: [] };
  const outcome = given.length === 1 ? "single" : given.every((g) => g.text === value) ? "agreed" : "first";
  const answers = [said("rules", base[field]), ...given.map((g) => said(g.member, g.text))];
  return { value, items: [{ id: `wording:${field}`, kind: "wording", job: "parseObjective", subject: field, answers, outcome, applied: shown(value) }] };
}

/** Hints that mean the same whatever their order and case. */
const asSet = (hints: string[]): string => JSON.stringify([...new Set(hints.filter((t) => !isBlank(t)).map(normalizeText))].sort());

/** As the rules write their own: small letters, and no longer than the table shows. */
const asHints = (hints: string[]): string[] => hints.filter((t) => !isBlank(t)).map((t) => shown(t.trim().toLowerCase()));

/**
 * What the rules plan with is theirs, always: it decides which form a plan ends on and which button may commit. An item
 * shows a model's reading of it that differs. An empty text says nothing; a list without hints says that there are none.
 */
function readingItem(field: "targetBehavior" | "objectHints" | "entryHints", base: ParsedObjective, readings: Reading[]): EnsembleItem[] {
  const textsIn = (parsed: ParsedObjective): string[] => [parsed[field]].flat().filter((t) => !isBlank(t));
  const meaning = (texts: string[]) => (field === "targetBehavior" ? texts[0] : asSet(texts));
  const own = textsIn(base);
  const given = readings.map(({ member, parsed }) => ({ member, texts: textsIn(parsed) })).filter((g) => g.texts.length || field !== "targetBehavior");
  if (given.every((g) => meaning(g.texts) === meaning(own))) return [];
  const answers = [{ member: "rules", texts: own }, ...given].map((g) => said(g.member, g.texts.join(", "), g.member === "rules"));
  return [{ id: `reading:${field}`, kind: "reading", job: "parseObjective", subject: field, answers, outcome: "rejected", note: "not used: a model's reading does not change where the plan ends" }];
}

/** `readings` are the models that answered, in member order. With none, `parsed` is the rules' own parse. */
export function readObjective(base: ParsedObjective, readings: Reading[], objectiveText: string): ObjectiveResult {
  const { requirements, unflagged, items: ofRequirements } = readRequirements(base, readings, objectiveText);
  const { constraints, items: ofConstraints } = readConstraints(base.policyConstraints, readings, objectiveText);
  const [title, population, successDefinition] = (["title", "population", "successDefinition"] as const).map((field) => readWording(field, base, readings));
  const ofReadings = (["targetBehavior", "objectHints", "entryHints"] as const).flatMap((field) => readingItem(field, base, readings));
  return {
    parsed: readings.length ? { ...base, title: title.value, population: population.value, successDefinition: successDefinition.value, requirements, policyConstraints: constraints } : base,
    leads: readings.filter((r) => asSet(r.parsed.objectHints) !== asSet(base.objectHints)).map(({ member, parsed: p }) => ({ member, objectHints: asHints(p.objectHints), entryHints: asHints(p.entryHints) })),
    neutral: readings.length ? { ...base, requirements: unflagged } : base,
    items: [...ofRequirements, ...ofConstraints, ...title.items, ...population.items, ...successDefinition.items, ...ofReadings],
  };
}
