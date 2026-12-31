import { parseRequirements } from "../heuristic";
import { tokenize } from "../../interaction/text";
import type { AssistanceSchema, DiagnosisSchema, FieldMappingSchema, ParsedObjectiveSchema, PlannerRequest } from "../protocol";
import { FILLED_KEYS, RESPONSE_JSON_SCHEMAS } from "./prompts";
import type { z } from "zod";

/**
 * Content checks on a model answer that already has the right shape.
 *
 * A schema says which keys and types an answer has; it cannot say that a text
 * is garbled, that an id was made up, or that most of the objective went
 * missing. These checks look for that, deterministically and without a second
 * model. The route treats an issue like a failed validation. They read letters,
 * not meaning: docs/ENGINE.md says what they cannot catch.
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
    // Computed by the route from the text, so the text's own bound is what limits them; a long text must not fail here.
    "requirements[].keywords": 2000,
    "requirements[].keywords[]": 2000,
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

const SHORT_LOOP_RE = /([\s\S]{1,4}?)\1{7,}/gu;
/** A phrase said four times in a row, or a longer one three times. */
const LONG_LOOP_RE = /([\s\S]{5,11}?)\1{3,}|([\s\S]{12,300}?)\2{2,}/gu;
/** Form blanks, separators, dot leaders, masks and round numbers repeat by design. A run longer than MAX_FILLER is runaway output all the same. */
const FILLER_RE = /^[\s\d_.·•*=~#xX…\-–—]+$/;
const MAX_FILLER = 80;

/** The property names of the answers, those the route fills in included: what follows when a text runs on into the rest of the JSON. */
const SCHEMA_KEYS = [...new Set([...Object.values(RESPONSE_JSON_SCHEMAS).flatMap(propertyNames), ...FILLED_KEYS])];
function propertyNames(schema: unknown): string[] {
  if (typeof schema !== "object" || schema === null) return [];
  const { properties } = schema as { properties?: object };
  return [...Object.keys(properties ?? {}), ...Object.values(schema).flatMap(propertyNames), ...Object.values(properties ?? {}).flatMap(propertyNames)];
}
/** A schema key in quotes, after a comma or an opening brace, with a colon and the start of a JSON value behind it. */
const JSON_KEY_RE = new RegExp(`(?:["']\\s*,|\\{)\\s*(["'])(?:${SCHEMA_KEYS.join("|")})\\1\\s*:\\s*(?:["'[{\\d-]|true\\b|false\\b|null\\b|$)`);
/** Five quotes with nothing between them. An empty value in a list ("Open", "") has two. */
const QUOTE_RUN_RE = /(?:["'“”‘’]\s*){5,}/;

const LETTER_RE = /\p{L}/u;
/** True when a quote may open a quotation after this character ("" is the start of the text). */
const opensAfter = (previous: string) => previous === "" || /[\s([{<,;:/=\-–—"'“‘]/.test(previous);

/**
 * The place where a quote that was never opened closes and another one starts, as in `Test Person.','expectation'`:
 * the end of one JSON string and the start of the next. Quoted lists ("A","B"), apostrophes and possessives are ordinary.
 */
function strayQuote(text: string): number {
  let open = "";
  for (let i = 0; i < text.length; i++) {
    const quote = text[i];
    if (quote !== '"' && quote !== "'") continue;
    const before = text[i - 1] ?? "";
    const after = text[i + 1] ?? "";
    if (quote === "'" && LETTER_RE.test(before) && LETTER_RE.test(after)) continue;
    if (open === quote) open = "";
    else if (!open && opensAfter(before)) open = quote;
    else if (!open && /^\s*,\s*["']/.test(text.slice(i + 1))) {
      // With spaces it can be ordinary: the reps', 'Closed' · 27", "wide". After the end of a sentence it is not.
      const tight = /^,["']/.test(text.slice(i + 1));
      if (tight || /[.!?]/.test(before) || (quote === '"' && !/\d/.test(before))) return i;
    }
  }
  return -1;
}

/** Endings of addresses and file names. English and Spanish words (in, it, me, is) are left out on purpose. */
const SUFFIXES = new Set("com org net edu gov int io ai app dev cloud info biz co uk eu us ca au de fr es pt nl ch se ie mx ar br cl pe jp cn js jsx ts tsx mjs css html htm json xml yaml yml md txt csv tsv pdf doc docx xls xlsx ppt pptx png jpg jpeg gif svg zip sql py sh log local".split(" "));

/**
 * A sentence that ends and goes on in the middle of a word: "Example Co.ted to the account". This is what a constrained
 * decode leaves when it loses its place inside a string. Addresses, file names, abbreviations (e.g., p.ej., a.m.),
 * versions (3.x) and code (auth.uid(), users.user_id) are ordinary; so is anything the request contains.
 */
function spliced(text: string, inRequest: (part: string) => boolean): boolean {
  for (const { 0: raw, index } of text.matchAll(/\S+/g)) {
    if (!/\.\p{Ll}/u.test(raw)) continue;
    const token = raw.replace(/^[("'“‘[]+|[)\]"'”’.,;:!?]+$/g, "");
    if (inRequest(token)) continue;
    const startsLine = !/[^\s]/.test(text.slice(text.lastIndexOf("\n", index) + 1, index));
    const subject = /^\w+:\/\/([^/?#]+)/.exec(token)?.[1] ?? (startsLine ? token.replace(/^\d{1,2}\./, "") : token);
    for (const [, before, dotted, call] of subject.matchAll(/(\p{L}{2,}|\d|[)\]"'”’%])((?:\.[\p{L}\p{N}_-]+)+)(\(?)/gu)) {
      const parts = dotted.slice(1).split(".");
      const last = parts[parts.length - 1];
      if (SUFFIXES.has(last.toLowerCase()) || dotted.includes("_") || call) continue;
      if (/\d/.test(before) && last.length === 1) continue;
      if (parts.some((p) => /^\p{Ll}/u.test(p))) return true;
    }
  }
  return false;
}

/** The same sentence, of three words or more, three times or more, also with something between. */
function repeatedSentence(text: string, inRequest: (part: string) => boolean): boolean {
  const seen = new Map<string, number>();
  for (const sentence of text.split(/[.!?;\n]+/)) {
    const key = normalise(sentence);
    if (key.split(" ").length < 3 || inRequest(key)) continue;
    seen.set(key, (seen.get(key) ?? 0) + 1);
    if (seen.get(key) === 3) return true;
  }
  return false;
}

const normalise = (text: string) => text.toLowerCase().replace(/\s+/g, " ").trim();

/** Why a text is degenerate, or null. A text, or the part of it that a rule objects to, that the request itself contains is an echo, not degeneration. */
function degenerate(text: string, inRequest: (part: string) => boolean): string | null {
  if (!text.trim() || inRequest(text)) return null;
  if (CONTROL_RE.test(text)) return "contains control characters";
  const loops = (re: RegExp) => [...text.matchAll(re)].some(([run]) => !inRequest(run) && (run.length > MAX_FILLER || !FILLER_RE.test(run)));
  if (loops(SHORT_LOOP_RE)) return "repeats a short unit 8 or more times in a row";
  if (loops(LONG_LOOP_RE) || repeatedSentence(text, inRequest)) return "repeats a phrase over and over";
  const tail = /\S*\.\s*,\s*$/.exec(text)?.[0];
  if (tail && !inRequest(tail)) return "ends in a full stop followed by a comma";
  const key = JSON_KEY_RE.exec(text)?.[0];
  if (key && !inRequest(key)) return "contains a JSON key inside a text";
  const stray = strayQuote(text);
  if (stray >= 0 && !inRequest(text.slice(Math.max(0, stray - 10), stray + 5))) return "contains a run of quotes and commas";
  const run = QUOTE_RUN_RE.exec(text)?.[0];
  if (run && !inRequest(run)) return "contains a run of quotes";
  if (spliced(text, inRequest)) return "goes on in the middle of a word after a full stop";
  return null;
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

/** Common words that belong to one language, or nearly so. Enough to tell two apart in a few sentences, not to identify one. */
const FUNCTION_WORDS: Record<string, Set<string>> = {
  en: new Set("the of to with and for that must each every from who this have has are is by it when should an".split(" ")),
  es: new Set("el los las una un con para del que debe deben cada por y se al su sus es son cuando en".split(" ")),
  fr: new Set("le les une un des avec pour dans et doit doivent chaque du est sont au aux sur par qui en".split(" ")),
  de: new Set("der die das und mit für ein eine einen einem muss müssen jede jeder jedes nicht von ist sind den dem im zu".split(" ")),
  pt: new Set("os as uma um com do da dos das não deve devem cada em ao por para que é são no na".split(" ")),
  it: new Set("il lo gli una un con per di della del deve devono ogni che è sono nel alla e".split(" ")),
};
/** Scripts that do not separate words with spaces: comparing words says nothing there. */
const UNSPACED_RE = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Thai}\p{Script=Khmer}\p{Script=Lao}\p{Script=Myanmar}]/u;

/** A language code, "other" for a script that is not Latin, or null when a text does not say plainly. */
function languageOf(text: string): string | null {
  const letters = text.match(/\p{L}/gu)?.length ?? 0;
  const latin = text.match(/\p{Script=Latin}/gu)?.length ?? 0;
  if (letters && latin * 2 < letters) return "other";
  const words = text.toLowerCase().match(/\p{L}+/gu) ?? [];
  const [best, second] = Object.entries(FUNCTION_WORDS)
    .map(([code, known]) => ({ code, hits: words.filter((w) => known.has(w)).length }))
    .sort((a, b) => b.hits - a.hits);
  return best.hits >= 2 && best.hits >= second.hits * 2 ? best.code : null;
}

type ParsedAnswer = z.infer<typeof ParsedObjectiveSchema>;
type RequirementAnswer = ParsedAnswer["requirements"][number];

/** Everything a requirement says about itself, without its keywords, which the route computes from the text. The prompt asks for explicit values in the expectation. */
function wording(r: RequirementAnswer): string {
  const e = r.expectation;
  return [r.text, e?.fieldHint ?? "", ...(e?.acceptedValues ?? []), ...(e?.rejectedValues ?? [])].join(" ");
}

/** Words of three or more letters or digits that carry a subject, as written and as the engine's synonyms canonicalise them ("convert" is the group of create, add, new, open). */
const GENERIC = new Set("convert add new create want can will one the and for with that this from into must should have has are was not all any every each its their who when then than set make sure".split(" "));
function subjectWords(text: string): Set<string> {
  return new Set([...(text.toLowerCase().match(/[\p{L}\p{N}]{3,}/gu) ?? []), ...tokenize(text)].filter((w) => !GENERIC.has(w)));
}
function sharesSubject(text: string, objective: Set<string>): boolean {
  return [...subjectWords(text)].some((w) => objective.has(w));
}

/** What must be there whatever the objective says. An empty text would otherwise pass every rule about texts. */
function emptyIssues(answer: ParsedAnswer): string[] {
  const issues = (["title", "targetBehavior"] as const).filter((key) => !answer[key].trim()).map((key) => `${key}: is empty`);
  answer.requirements.forEach((r, i) => {
    if (!r.text.trim()) issues.push(`requirements.${i}.text: is empty`);
  });
  if (!answer.requirements.length && !answer.policyConstraints.some((p) => p.trim())) issues.push("requirements: is empty, although the objective asks for something to be done");
  return issues;
}

/**
 * The rule-based planner reads the same objective. It only sees lists and obligation sentences, but what it does see
 * is stated in the text, so an answer that misses most of it has lost the objective. When it sees no list, the answer's
 * requirements become the executable list, so each of them must at least be about something the objective mentions.
 * Both rules compare words, so they do not apply between two languages.
 */
function coverageIssues(req: RequestFor<"parseObjective">, answer: ParsedAnswer): string[] {
  const objective = req.objectiveText.trim();
  if (UNSPACED_RE.test(objective)) return [];
  const asked = languageOf(objective);
  const answered = languageOf([answer.title, answer.targetBehavior, ...answer.requirements.map((r) => r.text), ...answer.policyConstraints, answer.successDefinition].join("\n"));
  if (asked && answered && asked !== answered) return [];

  const issues: string[] = [];
  const subject = subjectWords(objective);
  if (subject.size && (answer.title + answer.targetBehavior).trim() && !sharesSubject(`${answer.title} ${answer.targetBehavior}`, subject)) issues.push("targetBehavior: shares no word with the objective, nor does the title");

  const stated = parseRequirements(objective).filter((r) => r.kind !== "outcome");
  if (stated.length < 2) {
    if (subject.size) {
      answer.requirements.forEach((r, i) => {
        if (r.text.trim() && !sharesSubject(wording(r), subject)) issues.push(`requirements.${i}.text: shares no word with the objective`);
      });
    }
    return issues;
  }
  const haystacks = [...answer.requirements.map((r) => [wording(r), ...r.keywords].join(" ")), ...answer.policyConstraints].map((h) => h.toLowerCase());
  const missing: number[] = [];
  stated.forEach((r, i) => {
    const words = contentWords(r.text);
    const covered = !words.length || haystacks.some((h) => words.filter((w) => h.includes(w)).length * 2 >= words.length);
    if (!covered) missing.push(i + 1);
  });
  if ((stated.length - missing.length) * 2 < stated.length) issues.push(`requirements: only ${stated.length - missing.length} of the ${stated.length} requirements stated in the objective are covered; missing, in order of appearance: ${missing.join(", ")}`);
  return issues;
}

function taskIssues(req: PlannerRequest, answer: unknown): string[] {
  switch (req.task) {
    case "parseObjective":
      return [...emptyIssues(answer as ParsedAnswer), ...coverageIssues(req, answer as ParsedAnswer)];
    case "mapFields":
      return mappingIssues(req, answer as z.infer<typeof FieldMappingSchema>);
    case "diagnose":
      return (answer as z.infer<typeof DiagnosisSchema>).stepId === req.step.id ? [] : ["stepId: is not the step id from the input"];
    case "composeAssistance": {
      const { title, body, anchorElementName: anchor } = answer as z.infer<typeof AssistanceSchema>;
      const issues = Object.entries({ title, body }).flatMap(([key, text]) => (text.trim() ? [] : [`${key}: is empty`]));
      // An empty name reads as "no anchor" in the client, so it is not an invented one.
      if (anchor && ![...req.step.fieldNames, ...(req.step.reveals ?? [])].includes(anchor)) issues.push("anchorElementName: is not a field or reveal name from the input");
      return issues;
    }
  }
}

/** Everything wrong with a schema-valid answer, as short issue strings. An empty list means the answer is acceptable. */
export function checkContent(req: PlannerRequest, answer: unknown): string[] {
  const requestTexts = visits(req).flatMap((v) => (typeof v.value === "string" ? [normalise(v.value)] : []));
  const inRequest = (part: string) => requestTexts.some((t) => t.includes(normalise(part)));
  const bounds = CONTENT_BOUNDS[req.task];
  const issues: string[] = [];
  for (const { path, pattern, value } of visits(answer)) {
    const bound = bounds[pattern] ?? DEFAULT_BOUND;
    if (value.length > bound) {
      issues.push(`${path}: is longer than ${bound} ${typeof value === "string" ? "characters" : "items"}`);
      continue;
    }
    const why = typeof value === "string" ? degenerate(value, inRequest) : null;
    if (why) issues.push(`${path}: ${why}`);
  }
  return [...issues, ...taskIssues(req, answer)];
}
