import type { ApprovalRequest, LedgerEntry, Program, Requirement, SemanticElement } from "../types";
import { slug, SLUG_LENGTH } from "../interaction/text";

/**
 * Judgment fields: what counts as a person's answer, whether a field or a review screen holds that answer, which
 * entries of the work context a person wrote for a field, and the filter that keeps a person's values out of
 * everything that is stored. The rules here compare values with an answer that was given; none of them reads a value to
 * decide that somebody must have chosen it.
 */

/** The words of a name, a key or a value: capitals and separators aside, "decisionMaker" and "Decision-maker" are the same. */
export function wordsOf(text: string): string[] {
  return (text.replace(/([\p{Ll}\p{N}])(\p{Lu})/gu, "$1 $2").toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []);
}

/** Why a judgment field is open when nothing went wrong with it: nobody has decided it for this run. */
export const LEFT = "left for you";

/** The reason a run gives when it ends where only a person can go on. */
export const JUDGMENT_STOP = "judgment left to a person";

/** "2" for the requirement "r2": the number it has in the objective. */
export const requirementNumber = (id: string) => id.replace(/^r/, "");

type Statement = NonNullable<ApprovalRequest["statements"]>[number];

/** What Synforma knows about the field of a judgment requirement that no field answers. It is not said to be missing where a rule chose a value. */
export function statementReason({ maybe = [], chosen = [] }: Pick<Statement, "maybe" | "chosen">): string {
  const found = maybe.length ? `Synforma cannot tell which field it is about; ${maybe.map((n) => `"${n}"`).join(", ")} may be.` : chosen.length ? "Synforma cannot tell which field it is about." : "Synforma found no field for it.";
  return chosen.length ? `${found} A rule of Synforma's, not a person, chose ${chosen.map((c) => `"${c.value}" for "${c.name}"`).join(", ")}.` : found;
}

/** What a person states by approving when no field asks for a judgment requirement; `maybe` names fields that could be about it. */
export function statementText(s: Statement): string {
  return `Requirement ${requirementNumber(s.requirementId)} ("${s.text}") needs your judgment and ${statementReason(s)} Approving means you have judged it.`;
}

/** What a run did that cannot be taken back, in words, from the list in its result. */
export function submittedText(done: { name: string; keptFormOpen: boolean }[]): string {
  if (!done.length) return "Synforma submitted nothing.";
  return done.map((c) => (c.keptFormOpen ? `"${c.name}" was clicked and the application kept the form open.` : `"${c.name}" was already performed in this run.`)).join(" ");
}

/** How a run ended, in why, and what `done`, the ledger of everything before, says it did. */
export function endText(result: { outcome: string; error?: string; consequential: { name: string; keptFormOpen: boolean }[] }, done = result.consequential): string {
  const why = (result.error ?? (result.outcome === "completed" ? "" : `Run ${result.outcome}`)).replace(submittedText(result.consequential), "").trim();
  return `${why && !/[.!?]$/.test(why) ? `${why}.` : why} ${submittedText(done)}`.trim();
}

/**
 * Whether a run of single steps did what was asked: it went through its actions, and the application did not answer the
 * last consequential click by keeping the form open. `submits`: the step is a commit, so something must have been performed.
 */
export function finished(result: { outcome: string; consequential: { keptFormOpen: boolean }[] }, submits = false): boolean {
  const last = result.consequential.at(-1);
  return result.outcome === "completed" && (last ? !last.keptFormOpen : !submits);
}

const fieldHintOf = (r: Requirement) => r.expectation?.fieldHint ?? r.text;

/** Below this length a value is too common a string to be taken out of other text. */
const MIN_SECRET = 3;

const isBox = (f: Pick<SemanticElement, "role">) => f.role === "checkbox" || f.role === "switch";
const same = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase();

/** An instruction instead of a choice, as a whole: "Select", "Select one", "Choose a contact", "Pick your plan…", "Select contact". */
const INSTRUCTION_RE = /^(please\s+)?(select|choose|pick)(\s+(one|an?|the|your|some\w*|from)\b.*|(\s+\p{Ll}[\p{Ll}-]*){0,3}\s*(\.\.\.|…)?|\s.*(\.\.\.|…))$/u;
const LINE_RE = /^[-—–.…\s]*$/;

/** Whether an option only asks for a choice. Only the first one of a list can; "Pick-up by customer" and "Select Comfort Ltd" are choices. */
const isPlaceholder = (option: string, index: number) => LINE_RE.test(option) || (index === 0 && INSTRUCTION_RE.test(option.replace(/^[-—–\s]+|[-—–\s]+$/g, "").replace(/^\p{Lu}/u, (c) => c.toLowerCase())));

/** The choices a person can make in a field right now: no placeholder, nothing the application has disabled. Undefined for a field without choices. */
export function offeredOptions(f: Pick<SemanticElement, "options" | "disabledOptions">): string[] | undefined {
  return f.options?.filter((o, i) => !isPlaceholder(o, i) && !f.disabledOptions?.includes(o));
}

/** Two choices under one name cannot be told apart in an answer. */
export const hasTwins = (f: SemanticElement) => new Set(offeredOptions(f)?.map((o) => o.trim().toLowerCase())).size < (offeredOptions(f)?.length ?? 0);

/** The answer as the field takes it, or null when the field cannot take it: not one of its choices, no date, no number, empty. */
export function usableAnswer(answer: string, f: SemanticElement): string | null {
  const value = answer.trim();
  if (!value) return null;
  if (isBox(f)) return /^(true|yes)$/i.test(value) ? "true" : /^(false|no)$/i.test(value) ? "false" : null;
  const options = offeredOptions(f);
  if (options) {
    const found = options.filter((o) => same(o, value));
    return found.length === 1 ? found[0] : null;
  }
  if (f.inputType === "date") return /^\d{4}-\d{2}-\d{2}$/.test(value) && !Number.isNaN(Date.parse(value)) ? value : null;
  if (f.inputType === "number") return Number.isFinite(Number(value)) ? value : null;
  return value;
}

/** Whether a live field holds exactly this answer. */
export function holds(f: SemanticElement, answer: string): boolean {
  if (isBox(f)) return Boolean(f.checked) === (answer === "true");
  return same(f.value ?? "", answer) || (!f.options && repeats(f.value ?? "", answer));
}

const NUMBER_RE = /^-?\d+(\.\d+)?$/;
const YES_RE = /^(yes|true|on|enabled|checked)$/i;
const NO_RE = /^(no|false|off|disabled|unchecked|not enabled)$/i;

/** A text with only its writing unified: case, spaces, brackets, and dashes that separate or join words. A sign stays a sign: "A+" is not "A-". */
const plain = (s: string) =>
  s
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[‐‑‒–—−]/g, "-")
    .replace(/(^|\s)-(?=\s|$)/g, " ")
    .replace(/(\p{L})-(?=\p{L})/gu, "$1 ")
    .replace(/[()[\],;]/g, " ")
    .replace(/\s+/g, " ")
    .trim();

/** Whether a text shows this answer: the same words and signs in the same order, the same number, or the same day. */
function repeats(shown: string, answer: string): boolean {
  if (same(shown, answer)) return true;
  if (NUMBER_RE.test(answer)) {
    // A currency may stand next to the number; any other unit, sign or suffix makes it another value.
    const bare = shown.trim().replace(/−/g, "-").replace(/^([€$£¥]|[A-Z]{3}\b)\s*|\s*([€$£¥]|\b[A-Z]{3})$/g, "").replace(/,(?=\d{3}(\D|$))/g, "");
    return NUMBER_RE.test(bare) && Number(bare) === Number(answer);
  }
  if (/^\d{4}-\d{2}-\d{2}$/.test(answer) && /[a-z]{3}/i.test(shown)) {
    const day = new Date(shown);
    return !Number.isNaN(day.getTime()) && [day.getFullYear(), String(day.getMonth() + 1).padStart(2, "0"), String(day.getDate()).padStart(2, "0")].join("-") === answer;
  }
  return plain(answer) !== "" && plain(shown) === plain(answer);
}

type Definitions = { label: string; value: string }[];
type Answered = { name: string; role: SemanticElement["role"]; group?: string; /** The boxes of its group. */ members?: string[] };

/** What a screen shows under a label, without what stood there before the answer was given: that is another record's. */
function shownUnder(label: string, shown: Definitions, before: Definitions): Definitions | null {
  const found = shown.filter((d) => wordsOf(d.label).join(" ") === wordsOf(label).join(" "));
  return found.some((d) => before.some((b) => b.label === d.label && b.value === d.value)) ? null : found;
}

/** Whether a screen without the field repeats its answer: every value shown under the field's name is that answer. */
export function repeatsAnswer(f: Answered, answer: string, shown: Definitions, before: Definitions): boolean {
  const every = (label: string, says: (value: string) => boolean) => {
    const found = shownUnder(label, shown, before);
    return Boolean(found?.length && found.every((d) => says(d.value)));
  };
  if (!isBox(f)) return every(f.name, (v) => repeats(v, answer));
  if (every(f.name, (v) => (answer === "true" ? YES_RE : NO_RE).test(v.trim()))) return true;
  // A group of boxes is shown as the list of the ticked ones under the group's name. That one is missing from it says
  // something only when everything else in the list is known: "All 3 selected" names no box.
  return Boolean(f.group) && every(f.group!, (v) => {
    const parts = v.split(/\s*[,;]\s*/);
    if (parts.some((x) => same(x, f.name))) return answer === "true";
    return answer === "false" && parts.every((x) => /^(none|nothing|-|—|–|)$/i.test(x.trim()) || f.members?.some((m) => same(m, x)));
  });
}

/** What a screen without the field shows under its name; empty when nothing of this record is there. */
export const shownFor = (f: Answered, shown: Definitions, before: Definitions): string[] =>
  [f.name, ...(isBox(f) && f.group ? [f.group] : [])].flatMap((label) => shownUnder(label, shown, before) ?? []).map((d) => d.value);

/** Whether a text shown for the field is another one of its choices, in full or by a part ("Helen Marsh" for "Helen Marsh — VP Operations"). */
export const showsAnotherChoice = (f: SemanticElement, answer: string, shown: string[]): boolean =>
  shown.some((v) => offeredOptions(f)?.some((o) => !same(o, answer) && !partsOf(answer).some((p) => same(p, v)) && (repeats(v, o) || partsOf(o).some((p) => same(p, v)))));

/** Keys of the work context that name a requirement: its id, or its field hint as written. */
const namesRequirement = (key: string, r: Requirement) => key === r.id || key === `${r.id}:date` || key === fieldHintOf(r);

/** Whether a context key names a field: exactly the words of its name, capitals and separators aside. */
export function namesField(key: string, name: string): boolean {
  const words = wordsOf(key);
  return words.length > 0 && words.join(" ") === wordsOf(name).join(" ");
}

/** The keys of a program's own work context a person wrote. A record that does not fit the context says nothing. */
export function personKeysOf(program: Pick<Program, "context" | "personKeys">): string[] {
  return Array.isArray(program.personKeys) ? program.personKeys.filter((k) => program.context?.[k] !== undefined) : [];
}

/** The entries of the work context that a person wrote. Without a record of who wrote what, that is none. */
export function personEntries(context: Record<string, string>, personKeys: readonly string[] | undefined): Record<string, string> {
  return Object.fromEntries(Object.entries(context).filter(([k, v]) => personKeys?.includes(k) && k !== "entryUrl" && v.trim()));
}

/**
 * A person's entry for one judgment field: under the field's own name, or under a requirement it answers. `byRequirement`
 * is the requirement key that may stand for this field, or none when several fields answer it; `byName` is false when
 * another field has the same name, since nobody can tell which of them was meant. Entries that disagree are no answer.
 */
export function personEntryFor(entries: Record<string, string>, f: { name: string }, byRequirement: { requirement: Requirement; date: boolean }[], byName = true): { key: string; value: string } | null {
  const found = Object.entries(entries).filter(([key]) => (byName && namesField(key, f.name)) || byRequirement.some(({ requirement: r, date }) => (date ? key === `${r.id}:date` : key === r.id || key === fieldHintOf(r))));
  if (!found.length || new Set(found.map(([, v]) => v.trim().toLowerCase())).size > 1) return null;
  return { key: found[0][0], value: found[0][1] };
}

/** The work context for the fields nobody has to judge: without anything that names a judgment requirement, or answers one (`judged`). */
export function routineContext(context: Record<string, string>, requirements: Requirement[], judged: (name: string) => boolean): Record<string, string> {
  const judgment = requirements.filter((r) => r.judgment);
  return Object.fromEntries(Object.entries(context).filter(([key]) => key === "entryUrl" || !(judgment.some((r) => namesRequirement(key, r)) || judged(key))));
}

// ─────────────── keeping a person's values out of what is stored ───────────────

interface Secret {
  value: string;
  name: string;
  pattern: RegExp;
  /** For a value of one word: it is searched as written. In a key or an address, where case is lost, `pattern` applies. */
  word?: RegExp;
  slug: string;
}

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
/** A value is found as a whole: "Tom" is not in "customer". */
const whole = (forms: string[], flags: string) => new RegExp(`(?<![\\p{L}\\p{N}])(?:${Array.from(new Set(forms)).join("|")})(?![\\p{L}\\p{N}])`, flags);

/** A value in the forms it takes in other text: as written, with other separators (a key, an address), a number with grouped digits or cents. */
function secretOf(name: string, value: string): Secret | null {
  const v = value.trim();
  if (v.length < MIN_SECRET || /^(true|false)$/i.test(v)) return null;
  const forms = [escapeRe(v), escapeRe(encodeURIComponent(v))];
  const words = v.split(/[^\p{L}\p{N}]+/u).filter(Boolean);
  if (words.join("").length >= MIN_SECRET && words.length > 1) forms.push(words.map(escapeRe).join("(?:%[0-9a-f]{2}|[^\\p{L}\\p{N}])+"));
  // A key loses its accents altogether: "josé" becomes "jos".
  const ascii = slug(v);
  if (ascii.length >= MIN_SECRET && ascii !== v.toLowerCase()) forms.push(escapeRe(ascii));
  const number = /^(-?)(\d+)(?:\.(\d+))?$/.exec(v);
  if (number && number[2].length + (number[3]?.length ?? 0) >= 4) {
    const cents = (number[3] ?? "").replace(/0+$/, "");
    forms.push(`${number[1]}${number[2].split("").join("[,. '’\\u00a0]?")}${cents ? `[.,]${cents}0*` : "(?:[.,]0+)?"}`);
  }
  return { value: v, name, pattern: whole(forms, "giu"), ...(words.length === 1 && !number ? { word: whole([escapeRe(v)], "gu") } : {}), slug: ascii };
}

/** "Tom Reyes — Procurement Analyst": an application repeats such a choice by its parts, too. */
const partsOf = (value: string) => value.split(/\s+[—–|·-]\s+|\s*[;()]\s*|,\s+/).map((p) => p.trim()).filter((p) => p.length >= MIN_SECRET && p !== value.trim());

/** Properties of stored data whose values are Synforma's own words, never the application's. */
const CODES = new Set(["kind", "type", "actionClass", "class", "risk", "mode", "decision", "outcome", "question", "trigger", "by", "decidedBy", "source", "role", "targetRole", "state", "frictionState", "ruleVersion", "preference", "cohort", "uiVariant", "planner", "requirementId", "requirementIds", "requirementsMet", "stepId", "affectedStep", "runId", "programId", "id"]);
/** Reasons the run gives in fixed words; any other reason can quote the application. */
const REASONS = new Set([JUDGMENT_STOP, "approval denied", "validation", "conflicting sources", "contract forbids autonomy", "needs approval", "outcome screen not reached", "not on this screen", "not found", "not visible", "commit control already on screen", "stopped by operator", "abandoned by the person", "left the page", "assist", "get_it_done"]);
/** Maps from the name of a field, where the key is the application's word and not a property. */
const BY_FIELD = new Set(["payload", "sources"]);
/** Sentences Synforma composes, with names of the application in them. */
const SENTENCES = new Set(["message", "label", "title", "summary", "detail", "error", "action", "commitFailed", "failed", "stoppedBeforeCommit"]);
/** The words of those sentences. An answer that is one of them ("Person", "Open") is looked for there only inside quotation marks. */
const OWN_WORDS = new Set("a about action activate activated after again already an and answer application approval approve approving asked asks assist at autonomy because become before behind by call called changed check class clicked close closed commit completed confirm contract control could decide decided decision denied did do does done entered expand failed field fields fill find for form found from get give granted it its kept left look menu more move moved name needed needs new next no none not nothing now observed of on only open opened or outcome page performed person policy read reached ready reason refused repair requested required requirement routine run save screen section see select step stop stopped submitted tab the their there this to trust turn unknown value values was when with you your".split(" "));

/**
 * Replaces what a person decided with the field's name in square brackets. One instance serves everything that is stored
 * about a program: the runs add the values, and the store applies it to every event, signal, audit entry and approval.
 * Values are added before they are used, so that an error about a value the application refused is covered as well.
 * Only text that can come from the application is changed: never a property name, a code or a fixed reason.
 */
export class PersonValues {
  private secrets: Secret[] = [];

  get size(): number {
    return this.secrets.length;
  }

  add(name: string, value: string): void {
    for (const v of [value, ...partsOf(value)]) {
      const secret = secretOf(name, v);
      if (secret && !this.secrets.some((s) => s.value === secret.value && s.name === name)) this.secrets.push(secret);
    }
    this.secrets.sort((a, b) => b.value.length - a.value.length);
  }

  /** In a text of the application. */
  text(s: string): string {
    return this.replaced(s, false);
  }

  /** In a sentence of Synforma's own that quotes the application. */
  sentence(s: string): string {
    return this.replaced(s, true);
  }

  private replaced(s: string, own: boolean): string {
    if (!this.secrets.length || !s) return s;
    // Marks first, names last: a field's name is not searched for the values of other fields, nor when a text passes twice.
    const names: string[] = [];
    const mark = (name: string) => `\u0001${names.push(name) - 1}\u0002`;
    let out = s;
    for (const name of new Set(this.secrets.map((x) => x.name))) if (/[^\s]/.test(name)) out = out.split(`[${name}]`).join(mark(name));
    const caseless = /^\S*[:/?=&%]\S*$/.test(s);
    for (const { pattern, word, name, value } of this.secrets) {
      if (!word || caseless) out = out.replace(pattern, () => mark(name));
      else if (own && OWN_WORDS.has(value.toLowerCase())) out = out.replace(/"[^"]*"|“[^”]*”/g, (quoted) => quoted.replace(word, () => mark(name)));
      else out = out.replace(word, () => mark(name));
    }
    if (caseless) out = this.cutKey(out, mark);
    return out.replace(/\u0001(\d+)\u0002/g, (_m, i: string) => `[${names[Number(i)]}]`);
  }

  /** A key is cut at a fixed length, and a value at its end with it. */
  private cutKey(key: string, mark: (name: string) => string): string {
    const parts = /^([a-z]+:)([a-z0-9-]+)(.*)$/.exec(key);
    if (!parts || parts[2].length < SLUG_LENGTH - 1) return key;
    for (const { slug: whole, name } of this.secrets)
      for (let n = Math.min(whole.length, parts[2].length) - 1; n >= MIN_SECRET; n--) {
        const head = parts[2].slice(0, -n);
        if (/(^|-)$/.test(head) && parts[2].endsWith(whole.slice(0, n))) return `${parts[1]}${head}${mark(name)}${parts[3]}`;
      }
    return key;
  }

  /** The data and the message of an event. A validation message is the application's own text. */
  event(type: string, data: Record<string, unknown> | undefined, message: string | undefined): { data?: Record<string, unknown>; message?: string } {
    return { data: data && this.in(data), message: message && (type === "validation_error" ? this.text(message) : this.sentence(message)) };
  }

  /** In the data of an event or a record, at any depth. `property` is the one the data stands under. */
  in<T>(data: T, property = ""): T {
    if (!this.secrets.length || data === undefined || data === null || CODES.has(property)) return data;
    if (typeof data === "string") return (REASONS.has(data) ? data : SENTENCES.has(property) ? this.sentence(data) : this.text(data)) as T;
    if (Array.isArray(data)) return data.map((x) => this.in(x, property)) as T;
    if (typeof data !== "object") return data;
    const own = (k: string) => !BY_FIELD.has(property) && /^[a-z][a-zA-Z]*$/.test(k);
    return Object.fromEntries(Object.entries(data).map(([k, v]) => [own(k) ? k : this.text(k), property === "sources" ? v : this.in(v, own(k) ? k : "")])) as T;
  }
}

/** The values a person decided, read from the ledger, the one place that keeps them. */
export function decidedValues(entries: LedgerEntry[], values = new PersonValues()): PersonValues {
  for (const e of entries) if (e.decidedBy === "person" && e.action.kind !== "check" && e.after) values.add(e.action.liveName ?? e.action.targetName ?? "judgment field", e.after.value);
  return values;
}

/**
 * What is kept of an approval request: for a field a person decided, that a person decided it and not the value. `values`
 * are those the run already knows from forms this request no longer lists.
 */
export function storedApproval<T extends Omit<ApprovalRequest, "id" | "runId" | "requestedAt">>(request: T, values = new PersonValues()): T {
  const decided = (request.fields ?? []).filter((f) => f.source === "person");
  for (const f of decided) values.add(f.label, f.value);
  const { payload, fields, ...rest } = request;
  const names = new Set(decided.map((f) => f.label));
  return {
    ...(values.in(rest) as unknown as T),
    payload: Object.fromEntries(Object.entries(payload).map(([k, v]) => [names.has(k) ? k : values.text(k), names.has(k) ? DECIDED_BY_PERSON : values.text(v)])),
    ...(fields ? { fields: fields.map((f) => ({ ...f, ...(f.source === "person" ? {} : { key: values.text(f.key), name: values.text(f.name), label: values.text(f.label) }), value: f.source === "person" ? DECIDED_BY_PERSON : values.text(f.value) })) } : {}),
  };
}

export const DECIDED_BY_PERSON = "Decided by a person (value not stored)";
