import type { ApprovalRequest, LedgerEntry, Program, Requirement, SemanticElement } from "../types";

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

/** What a person states by approving when no field asks for a judgment requirement. */
export const statementText = (id: string, text: string) => `Requirement ${requirementNumber(id)} ("${text}") needs your judgment and Synforma found no field for it. Approving means you have judged it.`;

/** What a run did that cannot be taken back, in words, from the list in its result. */
export function submittedText(done: { name: string; keptFormOpen: boolean }[]): string {
  if (!done.length) return "Nothing was submitted.";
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

const PLACEHOLDER_RE = /^(select|choose|pick|please (select|choose|pick)|-+|—+|\.\.\.|…)(\W|$)/i;

/** The choices a person can make in a field right now: no placeholder, nothing the application has disabled. Undefined for a field without choices. */
export function offeredOptions(f: SemanticElement): string[] | undefined {
  if (!f.options) return undefined;
  return f.options.filter((o) => o.trim() && !PLACEHOLDER_RE.test(o.trim()) && !f.disabledOptions?.includes(o));
}

/** The answer as the field takes it, or null when the field cannot take it: not one of its choices, no date, no number, empty. */
export function usableAnswer(answer: string, f: SemanticElement): string | null {
  const value = answer.trim();
  if (!value) return null;
  if (isBox(f)) return /^(true|yes)$/i.test(value) ? "true" : /^(false|no)$/i.test(value) ? "false" : null;
  const options = offeredOptions(f);
  if (options) return options.find((o) => same(o, value)) ?? null;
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

/** Whether a text shows this answer: the same words in the same order, the same number, or the same day. */
function repeats(shown: string, answer: string): boolean {
  if (same(shown, answer)) return true;
  if (NUMBER_RE.test(answer)) {
    const bare = shown.trim().replace(/^[^\d-]+|[^\d]+$/g, "").replace(/,(?=\d{3}(\D|$))/g, "");
    return NUMBER_RE.test(bare) && Number(bare) === Number(answer);
  }
  if (/^\d{4}-\d{2}-\d{2}$/.test(answer) && /[a-z]{3}/i.test(shown)) {
    const day = new Date(shown);
    return !Number.isNaN(day.getTime()) && [day.getFullYear(), String(day.getMonth() + 1).padStart(2, "0"), String(day.getDate()).padStart(2, "0")].join("-") === answer;
  }
  const words = wordsOf(answer);
  return words.length > 0 && words.join(" ") === wordsOf(shown).join(" ");
}

type Definitions = { label: string; value: string }[];

/**
 * Whether a screen without the field repeats its answer: every value shown under the field's name is that answer. A
 * value that stood there before the answer was given repeats another record, not this form.
 */
export function repeatsAnswer(f: { name: string; role: SemanticElement["role"]; group?: string }, answer: string, shown: Definitions, before: Definitions): boolean {
  const labelled = (label: string) => (d: { label: string }) => wordsOf(d.label).join(" ") === wordsOf(label).join(" ");
  const stoodThere = (d: { label: string; value: string }) => before.some((b) => b.label === d.label && b.value === d.value);
  const every = (label: string, says: (value: string) => boolean) => {
    const found = shown.filter(labelled(label));
    return found.length > 0 && found.every((d) => says(d.value) && !stoodThere(d));
  };
  if (!isBox(f)) return every(f.name, (v) => repeats(v, answer));
  if (every(f.name, (v) => (answer === "true" ? YES_RE : NO_RE).test(v.trim()))) return true;
  // A group of boxes is shown as the list of the ticked ones under the group's name.
  return Boolean(f.group) && every(f.group!, (v) => v.split(/\s*[,;]\s*/).some((x) => same(x, f.name)) === (answer === "true"));
}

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
 * is the requirement key that may stand for this field, or none when several fields answer it. Entries that disagree are
 * no answer.
 */
export function personEntryFor(entries: Record<string, string>, f: { name: string }, byRequirement: { requirement: Requirement; date: boolean }[]): { key: string; value: string } | null {
  const found = Object.entries(entries).filter(([key]) => namesField(key, f.name) || byRequirement.some(({ requirement: r, date }) => (date ? key === `${r.id}:date` : key === r.id || key === fieldHintOf(r))));
  if (!found.length || new Set(found.map(([, v]) => v.trim().toLowerCase())).size > 1) return null;
  return { key: found[0][0], value: found[0][1] };
}

/** The work context for the fields nobody has to judge: without anything that answers a judgment requirement or a judgment field. */
export function routineContext(context: Record<string, string>, requirements: Requirement[], judged: (name: string) => boolean): Record<string, string> {
  const judgment = requirements.filter((r) => r.judgment);
  return Object.fromEntries(Object.entries(context).filter(([key]) => key === "entryUrl" || !(judgment.some((r) => namesRequirement(key, r)) || judged(key))));
}

// ─────────────── keeping a person's values out of what is stored ───────────────

interface Secret {
  pattern: RegExp;
  name: string;
}

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** The forms one value takes in other text: as written, with other separators (a key, an address), grouped digits. */
function patternsOf(value: string): RegExp[] {
  const v = value.trim();
  if (v.length < MIN_SECRET || /^(true|false)$/i.test(v)) return [];
  const forms = [escapeRe(v), escapeRe(encodeURIComponent(v))];
  const words = v.split(/[^a-z0-9]+/i).filter(Boolean);
  if (words.join("").length >= MIN_SECRET && words.length > 1) forms.push(words.map(escapeRe).join("(?:%[0-9a-f]{2}|[^a-z0-9])+"));
  if (/^\d{4,}$/.test(v)) forms.push(v.split("").join("[,. \\u00a0]?"));
  return [new RegExp(Array.from(new Set(forms)).join("|"), "gi")];
}

/** "Tom Reyes — Procurement Analyst": an application repeats such a choice by its parts, too. */
const partsOf = (value: string) => value.split(/\s+[—–|·-]\s+|\s*[;()]\s*|,\s+/).map((p) => p.trim()).filter((p) => p.length >= MIN_SECRET && p !== value.trim());

/**
 * Replaces what a person decided with the field's name in square brackets, in any text it is given. Values are added
 * before they are used, so that an error about a value the application refused is covered as well.
 */
export class PersonValues {
  private readonly secrets: Secret[] = [];

  add(name: string, value: string): void {
    for (const v of [value, ...partsOf(value)]) for (const pattern of patternsOf(v)) this.secrets.push({ pattern, name });
    this.secrets.sort((a, b) => b.pattern.source.length - a.pattern.source.length);
  }

  text(s: string): string {
    // Marks first, names last: a field's name is not searched for the values of other fields.
    const names: string[] = [];
    let out = s;
    for (const { pattern, name } of this.secrets) out = out.replace(pattern, () => `\u0001${names.push(name) - 1}\u0002`);
    return out.replace(/\u0001(\d+)\u0002/g, (_m, i: string) => `[${names[Number(i)]}]`);
  }

  in<T>(data: T): T {
    if (!this.secrets.length) return data;
    if (typeof data === "string") return this.text(data) as T;
    if (Array.isArray(data)) return data.map((x) => this.in(x)) as T;
    if (data && typeof data === "object") return Object.fromEntries(Object.entries(data).map(([k, v]) => [this.text(k), this.in(v)])) as T;
    return data;
  }
}

/** The values a person decided, read from the ledger, the one place that keeps them. */
export function decidedValues(entries: LedgerEntry[]): PersonValues {
  const values = new PersonValues();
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
    payload: Object.fromEntries(Object.entries(payload).map(([k, v]) => [k, names.has(k) ? DECIDED_BY_PERSON : values.text(v)])),
    ...(fields ? { fields: fields.map((f) => ({ ...f, value: f.source === "person" ? DECIDED_BY_PERSON : values.text(f.value) })) } : {}),
  };
}

export const DECIDED_BY_PERSON = "Decided by a person (value not stored)";
