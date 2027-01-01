import type { ApprovalDecision, ApprovalField, ApprovalRequest, ControlIdentity, LedgerEntry, Program, Requirement, SemanticElement } from "../types";
import { generalizeRoute } from "../interaction/snapshot";
import { slug, SLUG_LENGTH } from "../interaction/text";

/**
 * Judgment fields: what counts as a person's answer, whether a field or a review screen holds that answer, which
 * entries of the work context a person wrote for a field, and the filter that keeps a person's values out of
 * everything that is stored. The rules here compare values with an answer that was given; none of them reads a value to
 * decide that somebody must have chosen it.
 */

/** The words of a name, a key or a value: capitals and separators aside, "decisionMaker" and "Decision-maker" are the same. A unit counts: "Budget %" is not "Budget €". */
export function wordsOf(text: string): string[] {
  return (text.replace(/([\p{Ll}\p{N}])(\p{Lu})/gu, "$1 $2").toLowerCase().match(/[\p{L}\p{N}]+|[\p{Sc}%‰+#°]/gu) ?? []);
}

/** Why a judgment field is open when nothing went wrong with it: nobody has decided it for this run. */
export const LEFT = "left for you";

/** Why a control that is called like a value a requirement accepts is not clicked. No question can answer it. */
export const CHOOSE = "choose it yourself in the application";

/** Whether the form lets anyone change a field. */
export const locked = (f: Pick<SemanticElement, "disabled" | "readOnly">) => Boolean(f.disabled || f.readOnly);

/** The reason a run gives when it ends where only a person can go on. */
export const JUDGMENT_STOP = "judgment left to a person";

/** "2" for the requirement "r2": the number it has in the objective. */
export const requirementNumber = (id: string) => id.replace(/^r/, "");

type Statement = NonNullable<ApprovalRequest["statements"]>[number];

/** What Synforma knows about the field of a judgment requirement that it could put no field under. */
export function statementReason({ decided = [], left = [], maybe = [] }: Pick<Statement, "decided" | "left" | "maybe">): string {
  const names = (list: string[]) => list.map((n) => `"${n}"`).join(", ");
  const asked = [decided.length ? `you decided ${names(decided)}` : "", left.length ? `${names(left)} ${left.length === 1 ? "is" : "are"} left to you` : ""].filter(Boolean).join(", and ");
  if (!asked && !maybe.length) return "Synforma found no field for it.";
  return [`Synforma could not tell which field it is about${asked ? `: ${asked}` : ""}.`, maybe.length ? `${names(maybe)} may be about it, with what the application holds.` : ""].filter(Boolean).join(" ");
}

/** What a person states by approving when no field could be put under a judgment requirement. */
export function statementText(s: Statement): string {
  if (s.pending) return `Requirement ${requirementNumber(s.requirementId)} ("${s.text}") needs your judgment and has no answer yet. ${PENDING}`;
  return `Requirement ${requirementNumber(s.requirementId)} ("${s.text}") needs your judgment and ${statementReason(s)} Approving means you have judged it.`;
}

/** What is said about a judgment requirement whose field the run has not reached. */
export const PENDING = "Synforma asks you about it when it reaches its field. Approving this decides nothing about it.";

/** What goes along with an approval although nobody decided it in this run, field by field. */
export const undecidedText = (fields: NonNullable<ApprovalRequest["undecided"]>): string =>
  fields.length ? `Nobody decided in this run: ${fields.map((u) => `"${u.name}" (${u.value ? `"${u.value}", ` : ""}${u.why})`).join("; ")}. Approving sends ${fields.length === 1 ? "it" : "them"} as ${fields.length === 1 ? "it is" : "they are"}.` : "";

/** What a run did that cannot be taken back, in words, from the list in its result. `said`: a message with which the application reported that something was done. */
export function submittedText(done: { name: string; keptFormOpen: boolean; entered?: boolean }[], said?: string): string {
  if (!done.length) return said ? `The application said: "${said.replace(/[.\s]+$/, "")}".` : "Synforma submitted nothing.";
  return done.map((c) => (c.entered ? `"${c.name}" was set outside a form, which takes effect at once.` : c.keptFormOpen ? `"${c.name}" was clicked and the application kept the form open.` : `"${c.name}" was already performed in this run.`)).join(" ");
}

/** How a run ended, in why (without what it had done by then, when the result says that apart), and what `done`, the ledger of everything before, says it did. */
export function endText(result: { outcome: string; error?: string; reason?: string; said?: string; consequential: { name: string; keptFormOpen: boolean; entered?: boolean }[] }, done = result.consequential): string {
  const why = (result.reason ?? result.error ?? (result.outcome === "completed" ? "" : `Run ${result.outcome}`)).trim();
  return `${why && !/[.!?]$/.test(why) ? `${why}.` : why} ${submittedText(done, result.said)}`.trim();
}

/**
 * Whether a run of single steps did what was asked: it went through its actions, and the application did not answer the
 * last consequential click by keeping the form open. `submits`: the step is a commit, so something must have been performed.
 */
export function finished(result: { outcome: string; consequential: { keptFormOpen: boolean; entered?: boolean }[] }, submits = false): boolean {
  const last = result.consequential.filter((c) => !c.entered).at(-1);
  return result.outcome === "completed" && (last ? !last.keptFormOpen : !submits);
}

const fieldHintOf = (r: Requirement) => r.expectation?.fieldHint ?? r.text;

/** Below this length a value is too common a string to be taken out of other text. */
const MIN_SECRET = 3;

const isBox = (f: Pick<SemanticElement, "role">) => f.role === "checkbox" || f.role === "switch";
const same = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase();

/** An instruction and nothing else: "Select", "Select one", "Choose a contact", "Pick your plan", "Select contact…". */
const INSTRUCTION_RE = /^(please\s+)?(select|choose|pick)(\s+(one|an?|the|your|some\w*|from)\b.*|\s*(\.\.\.|…)|\s.*(\.\.\.|…))?$/iu;
const ASKS_RE = /^(please\s+)?(select|choose|pick)\b/i;
const LINE_RE = /^[-—–.…\s]*$/;

/**
 * Whether an option only asks for a choice. The application's own sign decides where there is one: an option without a
 * value of its own that reads like an instruction ("Select contact"). Otherwise only the first option can be one, and
 * only as an unmistakable sentence: "Pick up", "Choose later" and "Select plus" are choices. One offered too many is the
 * cheap mistake.
 */
const isPlaceholder = (option: string, index: number, blank: readonly string[] = [], all: readonly string[] = []) => {
  // "SELECT" beside "INSERT" and "UPDATE" is a command like them.
  if (!blank.includes(option) && /\p{Lu}{2}/u.test(option) && all.every((o) => o === o.toUpperCase())) return false;
  const text = option.replace(/^[-—–\s]+|[-—–\s]+$/g, "");
  return LINE_RE.test(option) || (blank.includes(option) && ASKS_RE.test(text)) || (index === 0 && INSTRUCTION_RE.test(text) && !/^(select|choose|pick)\s+the\s*$/i.test(text));
};

/** The choices a person can make in a field right now: no placeholder, nothing the application has disabled. Undefined for a field without choices. */
export function offeredOptions(f: Pick<SemanticElement, "options" | "disabledOptions" | "blankOptions">): string[] | undefined {
  return f.options?.filter((o, i) => !isPlaceholder(o, i, f.blankOptions, f.options) && !f.disabledOptions?.includes(o));
}

/** Whether a list holds a choice: one of those it offers, or several at once. */
export const holdsChoice = (f: SemanticElement, offered = offeredOptions(f) ?? []): boolean => (f.multiple ? Boolean(f.value) : offered.includes(f.value ?? ""));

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
  if (f.inputType === "date") return isDay(value) ? value : null;
  if (f.inputType === "number") return Number.isFinite(Number(value)) ? value : null;
  return value;
}

/** A day that exists, as a date field takes it: "2027-02-31" is none. */
function isDay(value: string): boolean {
  const day = /^\d{4}-\d{2}-\d{2}$/.test(value) ? new Date(`${value}T00:00:00Z`) : null;
  return Boolean(day && !Number.isNaN(day.getTime()) && day.toISOString().slice(0, 10) === value);
}

/** Whether a live field holds exactly this answer. A box that does not say whether it is ticked holds neither. */
export function holds(f: SemanticElement, answer: string): boolean {
  if (isBox(f)) return f.checked !== undefined && f.checked === (answer === "true");
  return same(f.value ?? "", answer) || (!f.options && repeats(f.value ?? "", answer));
}

const NUMBER_RE = /^-?\d+(\.\d+)?$/;
/** "3 March 2027", "Mar 3, 2027", "Wed, 3 Mar 2027": a day with its month in words and nothing else. Figures alone ("03/05/2027") can be two days. */
const MONTH = "(jan(uary)?|feb(ruary)?|mar(ch)?|apr(il)?|may|june?|july?|aug(ust)?|sept?(ember)?|oct(ober)?|nov(ember)?|dec(ember)?)\\.?";
const DAY_IN_WORDS_RE = new RegExp(`^((mon|tues?|wed(nes)?|thu(rs)?|fri|sat(ur)?|sun)(day)?,?\\s+)?(\\d{1,2}(st|nd|rd|th)?\\.?[\\s-]+${MONTH}[\\s,-]+\\d{4}|${MONTH}\\s+\\d{1,2}(st|nd|rd|th)?,?\\s+\\d{4})$`, "i");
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
  if (/^\d{4}-\d{2}-\d{2}$/.test(answer) && DAY_IN_WORDS_RE.test(shown.trim())) {
    const day = new Date(shown.trim().replace(/(\d)(st|nd|rd|th)\b/i, "$1"));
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
  [f.name, ...(isBox(f) && f.group ? [f.group] : [])].flatMap((label) => shownUnder(label, shown, before) ?? []).map((d) => d.value).filter((v) => v.trim());

/**
 * What a screen without the field says about its answer. "repeats": every value under its name is the answer. "silent":
 * nothing is there, or only a part of the answer ("Tom Reyes" for "Tom Reyes — Procurement Analyst"), or a list of boxes
 * that names none it is known by. "contradicts": anything else, also another writing of the same value: that costs a stop,
 * and a wrong submission costs more.
 */
export function reviewSays(f: Answered, answer: string, shown: Definitions, before: Definitions): "repeats" | "silent" | "contradicts" {
  if (repeatsAnswer(f, answer, shown, before)) return "repeats";
  const own = shownFor({ ...f, group: undefined }, shown, before);
  if (own.some((v) => !repeats(v, answer) && !(!isBox(f) && partsOf(answer).some((p) => same(p, v))))) return "contradicts";
  // The list of a group says that a box is or is not ticked when it can be read at all.
  return isBox(f) && !own.length && repeatsAnswer(f, answer === "true" ? "false" : "true", shown, before) ? "contradicts" : "silent";
}

/** Keys of the work context that name a requirement: its id, or its field hint as written. */
export const namesRequirement = (key: string, r: Requirement) => key === r.id || key === `${r.id}:date` || key === fieldHintOf(r);

/** Whether a context key names a field: exactly the words of its name with its unit, capitals and separators aside. */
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

/** What a person wrote for one field: under that field's own name and no other. Entries that disagree are no answer. */
export function personEntryFor(entries: Record<string, string>, f: { name: string }): { key: string; value: string } | null {
  const found = Object.entries(entries).filter(([key]) => namesField(key, f.name));
  if (!found.length || new Set(found.map(([, v]) => v.trim().toLowerCase())).size > 1) return null;
  return { key: found[0][0], value: found[0][1] };
}

/** The work context for the fields nobody has to judge: without anything that names a judgment requirement, or answers one (`judged`). */
export function routineContext(context: Record<string, string>, requirements: Requirement[], judged: (name: string) => boolean): Record<string, string> {
  const judgment = requirements.filter((r) => r.judgment);
  return Object.fromEntries(Object.entries(context).filter(([key]) => key === "entryUrl" || !(judgment.some((r) => namesRequirement(key, r)) || judged(key))));
}

// ─────────────── keeping a person's values out of what is stored ───────────────

/** An address inside a text, without what its parameters hold: an application can put a chosen value there. */
export const withoutParameters = (text: string): string => text.replace(/(^|[\s"'“(])((?:https?:\/)?\/[^\s"'”)?]*)\?([^\s"'”)]*)/g, (_all, lead: string, path: string, query: string) => `${lead}${path}${generalizeRoute(`x?${query}`).slice(1)}`);

/** The data of an event with every address in it generalised: no identifiers and no parameters under a key that holds one, no parameters anywhere. */
export function withoutAddresses<T>(data: T, key = ""): T {
  if (typeof data === "string") return (/url$/i.test(key) ? generalizeRoute(data) : withoutParameters(data)) as T;
  if (Array.isArray(data)) return data.map((x) => withoutAddresses(x)) as T;
  return data && typeof data === "object" ? (Object.fromEntries(Object.entries(data).map(([k, v]) => [k, withoutAddresses(v, k)])) as T) : data;
}

interface Secret {
  value: string;
  name: string;
  pattern: RegExp;
  /** For a value of one word: Synforma's own sentences are searched for it as written. In the application's text, in a key and in an address, `pattern` applies. */
  word?: RegExp;
  slug: string;
  /** Read while the person was at it, not given as an answer: the field it stands in. */
  typed?: string;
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
/** A key or an address. */
const CODED_RE = /^\S*[:/?=&%]\S*$/;
/** Maps from the name of a field, where the key is the application's word and not a property. */
const BY_FIELD = new Set(["payload", "sources"]);
/** Sentences Synforma composes, with names of the application in them. */
const SENTENCES = new Set(["message", "label", "title", "summary", "detail", "error", "action", "commitFailed", "failed", "stoppedBeforeCommit"]);
/** The words of those sentences. An answer that is one of them ("Person", "Open") is looked for there only inside quotation marks. */
const OWN_WORDS = new Set("a about act action activate activated after again already an and answer application approval approve approving asked asks assist at autonomy because become before behind by call called changed check class clicked close closed cohort commit completed confirm contract control could decide decided decision denied did do does done entered expand failed field fields fill find for form found from get give granted guide heuristic it its kept left look menu mode more move moved name needed needs new next no none not nothing now observed of on only open opened or outcome page performed person planner policy read reached ready reason refused repair requested required requirement routine run save screen section see select step stop stopped submitted tab the their there this to trust turn unknown value values was when with workflow you your".split(" "));

/**
 * Replaces what a person decided with the field's name in square brackets. One instance serves everything that is stored
 * about a program: the runs add the values, and the store applies it to every event, signal, audit entry and approval.
 * Values are added before they are used, so that an error about a value the application refused is covered as well.
 * Only text that can come from the application is changed: never a property name, a code or a fixed reason.
 */
export class PersonValues {
  private secrets: Secret[] = [];
  /** Texts of the program that were there before any answer: step titles, requirements. */
  private known: string[] = [];

  get size(): number {
    return this.secrets.length;
  }

  add(name: string, value: string, typed?: string): void {
    for (const v of [value, ...partsOf(value)]) {
      const secret = secretOf(name, v);
      if (secret && !this.secrets.some((s) => s.value === secret.value && s.name === name)) this.secrets.push({ ...secret, typed });
    }
    this.secrets.sort((a, b) => b.value.length - a.value.length);
  }

  /**
   * What a person has in a field of the application right now; `field` tells two fields of one name apart. It takes the
   * place of what stood there while they typed, so that half a word is not looked for.
   */
  typed(name: string, value: string, field = name): void {
    const parts = [value, ...partsOf(value)].map((v) => v.trim());
    this.secrets = this.secrets.filter((s) => s.typed !== field || parts.includes(s.value));
    this.add(name, value, field);
  }

  /** What was typed and has left the field since, but not the application: from now on it is looked for like an answer. `gone`: the fields that are no longer on the screen. */
  keepTyped(gone: (field: string) => boolean, shown: string): void {
    this.secrets = this.secrets.map((s) => (s.typed && (gone(s.typed) || s.pattern.test(shown)) ? { ...s, typed: undefined } : s));
    for (const s of this.secrets) s.pattern.lastIndex = 0;
  }

  /** Texts a sentence of Synforma's may quote whole, although a word in them is an answer as well. */
  keep(texts: (string | undefined)[]): void {
    for (const t of texts) if (t && !this.known.includes(t)) this.known.push(t);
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
    const mark = (name: string, whole = false) => `\u0001${names.push(whole ? name : `[${name}]`) - 1}\u0002`;
    let out = s;
    for (const name of new Set(this.secrets.map((x) => x.name))) if (/[^\s]/.test(name)) out = out.split(`[${name}]`).join(mark(name));
    if (own) {
      if (this.known.includes(s)) return s;
      // A text of the program that is longer than the answer in it: a requirement in quotation marks.
      for (const t of this.known) if (/\s/.test(t) && !this.secrets.some((x) => x.value.includes(t))) out = out.split(t).join(mark(t, true));
    }
    const caseless = CODED_RE.test(s);
    for (const { pattern, word, name, value } of this.secrets) {
      if (!word || !own || caseless) out = out.replace(pattern, () => mark(name));
      else {
        // A key or an address inside a sentence has lost its capitals.
        out = out.replace(/\S*[:/?=&%]\S*/g, (token) => (CODED_RE.test(token) && /[/?=&%]|:\S/.test(token) ? token.replace(pattern, () => mark(name)) : token));
        if (OWN_WORDS.has(value.toLowerCase())) out = out.replace(/"[^"]*"|“[^”]*”/g, (quoted) => quoted.replace(word, () => mark(name)));
        else out = out.replace(word, () => mark(name));
      }
    }
    if (caseless) out = this.cutKey(out, mark);
    return out.replace(/\u0001(\d+)\u0002/g, (_m, i: string) => names[Number(i)]);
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
    if (typeof data === "string") return (REASONS.has(data) || (property !== "alerts" && this.known.includes(data)) ? data : SENTENCES.has(property) ? this.sentence(data) : this.text(data)) as T;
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

/** Granted or denied, without what was ticked. */
export const outcomeOf = (d: ApprovalDecision): "granted" | "denied" => (typeof d === "object" ? d.decision : d);

/** Whether a value is a person's own: an answer, or an entry they wrote for that field. */
export const byPerson = (f: Pick<ApprovalField, "source">) => f.source === "person" || f.source === "context";

/** What is kept in the place of a value a person gave or may have typed; undefined where the value is Synforma's own. */
const inPlaceOf = (f: Pick<ApprovalField, "source">): string | undefined => (byPerson(f) ? DECIDED_BY_PERSON : f.source === "changed" ? CHANGED_SINCE : f.source === "application" ? IN_THE_FORM : undefined);

/** Kept in the place of a dialog's title. */
export const IN_A_DIALOG = "A dialog (its words are not stored)";
const withoutDialog = (text: string, title: string) => text.replaceAll(`in the dialog "${title}"`, "in a dialog").replaceAll(title, "a dialog");

/**
 * What is kept of an approval request: for a field a person decided, that a person decided it and not the value. `values`
 * are those the run already knows from forms this request no longer lists.
 */
export function storedApproval<T extends Omit<ApprovalRequest, "id" | "runId" | "requestedAt">>(request: T, values = new PersonValues()): T {
  const decided = (request.fields ?? []).filter(byPerson);
  for (const f of decided) values.add(f.label, f.value);
  const { payload, fields, undecided, control, ...rest } = request;
  // Nothing of a dialog's words is kept, its title included: it can repeat what somebody entered.
  delete rest.dialogText;
  const inDialog = control?.dialog;
  const summary = inDialog ? withoutDialog(request.summary, inDialog) : request.summary;
  if (inDialog) Object.assign(rest, { title: withoutDialog(rest.title, inDialog) });
  const known: Partial<ControlIdentity> = { ...control };
  delete known.dialogText;
  // The section of a control in a dialog is the dialog's heading, and its key can end in that.
  if (control) Object.assign(rest, { control: inDialog ? { key: control.key.split("@")[0], name: control.name, role: control.role, dialog: IN_A_DIALOG, url: control.url, actionClass: control.actionClass } : known });
  const names = new Set(decided.map((f) => f.label));
  const instead = new Map((request.fields ?? []).map((f) => [f.label, inPlaceOf(f)]));
  // Nobody can say who chose what an undecided field holds: its name and the reason are kept.
  const open = undecided?.map(({ name, why }) => ({ name, why }));
  return {
    ...(values.in(withoutAddresses({ ...rest, ...(open ? { undecided: open } : {}), summary: open ? summary.replace(undecidedText(undecided!), () => undecidedText(open)) : summary })) as unknown as T),
    payload: Object.fromEntries(Object.entries(payload).map(([k, v]) => [names.has(k) ? k : values.text(k), instead.get(k) ?? values.text(v)])),
    ...(fields ? { fields: fields.map((f) => ({ ...f, ...(byPerson(f) ? {} : { key: values.text(f.key), name: values.text(f.name), label: values.text(f.label) }), value: inPlaceOf(f) ?? values.text(f.value) })) } : {}),
  };
}

export const DECIDED_BY_PERSON = "Decided by a person (value not stored)";
/** Kept in the place of a value that is not the one Synforma entered: a person may have typed it. */
export const CHANGED_SINCE = "Changed since Synforma filled it (value not stored)";
/** The same for a value the form held already. */
export const IN_THE_FORM = "Already in the form (value not stored)";

/** The values of an approval as an event may hold them. */
export const storedPayload = (fields: ApprovalField[]): Record<string, string> => Object.fromEntries(fields.filter((f) => !byPerson(f)).map((f) => [f.label, inPlaceOf(f) ?? f.value]));
