import { z } from "zod";
import { destinationOf } from "../ensemble/end";
import type { Dispute, EnsembleItem, EnsembleReport, MemberReport, Ruling } from "../ensemble/types";
import { Positions } from "../planner/positions";
import type { AutonomyContract, Claim, KeptFlag, Program, Requirement, StoredRuling } from "../types";
import type { DiscoveredState } from "./explorer";

/**
 * What a program keeps of its readers, and which questions about its plan are open. Report and rulings can have been
 * imported or damaged, so they are read through a schema here and nowhere else.
 *
 * A question is open until the plan follows a ruling that is on record, of the person who uses this browser. Everything
 * that is not plainly settled is open: a dispute, a ruling the plan does not follow for whatever reason, a report or a
 * ruling that cannot be read, a report about another workflow. While one is open no agent commits (./trust.ts).
 */

type About = Pick<Program, "objectiveText" | "parsed">;
type WithReaders = About & Pick<Program, "ensemble" | "rulings" | "workflow" | "planner">;
/** A report as it was stored. The budget is absent when it could not be read. */
export type StoredReport = Omit<EnsembleReport, "budget"> & { budget?: EnsembleReport["budget"]; workflowId?: string; words?: Record<string, string> };

// ─────────────── reading ───────────────

/** The entries that fit, for everything that is only shown. Of what decides whether a question is open, `faultsIn` names the rest. */
const listOf = <S extends z.ZodType>(entry: S) =>
  z.array(z.unknown()).transform((list) =>
    list.flatMap((x): z.output<S>[] => {
      const read = entry.safeParse(x);
      return read.success ? [read.data] : [];
    }),
  );

const count = z.number().int().nonnegative();
const Job = z.enum(["parseObjective", "mapFields"]);
const JobEntry = z.object({ status: z.enum(["answered", "failed", "dropped", "not_asked"]), reason: z.string().optional(), latencyMs: z.number().nonnegative().optional(), tokens: count.optional() });
const Member = z.object({
  id: z.string().min(1),
  kind: z.enum(["rules", "model", "decision"]),
  provider: z.string().optional(),
  model: z.string().optional(),
  jobs: z.object({ parseObjective: JobEntry.optional(), mapFields: JobEntry.optional() }),
}) satisfies z.ZodType<MemberReport>;
const Item = z.object({
  id: z.string().min(1),
  kind: z.enum(["judgment", "constraint", "mapping", "mode", "requirement", "wording", "reading", "destination"]),
  job: Job,
  subject: z.string(),
  answers: z.array(z.object({ member: z.string(), answer: z.string(), confidence: z.number().optional(), counted: z.boolean() })),
  outcome: z.enum(["agreed", "single", "disputed", "ruled", "silent", "rejected", "cautious", "first"]),
  applied: z.string().optional(),
  note: z.string().optional(),
}) satisfies z.ZodType<EnsembleItem>;
const DisputeEntry = z.object({
  itemId: z.string().min(1),
  kind: z.enum(["mapping", "destination"]),
  requirementId: z.string(),
  options: z.array(z.object({ answer: z.string(), label: z.string(), members: z.array(z.string()), elsewhere: z.boolean(), destructive: z.literal(true).optional() })).min(1),
  inForce: z.string().optional(),
  commitStep: z.enum(["onto", "off", "within"]).optional(),
}) satisfies z.ZodType<Dispute>;
const Limit = z.object({ maxMembers: count, maxRounds: count, maxDepth: count, maxCalls: count, maxTokens: count, maxWallClockMs: count });
const Report = z.object({
  // Three readings by the rules are in every report.
  members: listOf(Member).refine((list) => list.length > 0),
  items: listOf(Item),
  disputes: listOf(DisputeEntry),
  rulingsApplied: listOf(z.string()),
  rulingsIgnored: listOf(z.string()),
  rulingsUnmet: listOf(z.string()),
  judgment: listOf(z.string()),
  budget: z.object({ limit: Limit, calls: count, tokens: count, waitedMs: z.number().nonnegative() }).optional().catch(undefined),
  workflowId: z.string().optional().catch(undefined),
  words: z.record(z.string(), z.string()).optional().catch(undefined),
});

/** A clock of this browser can have been set back a little since. */
const CLOCK_MS = 60_000;
const isPast = (at: number): boolean => at > 0 && at <= Date.now() + CLOCK_MS;
const QUESTION = /^(?:mapping:.+|destination)$/;
const RulingEntry = z.object({
  itemId: z.string().regex(QUESTION),
  answer: z.string().nullable(),
  among: z.array(z.string()),
  by: z.string().min(1),
  at: z.number().refine(isPast),
  about: z.string(),
  label: z.string().optional(),
  imported: z.literal(true).optional(),
}) satisfies z.ZodType<StoredRuling>;

export function storedReport(program: Pick<Program, "ensemble">): StoredReport | undefined {
  return Report.safeParse(program.ensemble).data;
}

/** Everything that is stored as a ruling, readable or not. */
export function rulingEntries(program: { rulings?: unknown }): unknown[] {
  return program.rulings === undefined || program.rulings === null ? [] : Array.isArray(program.rulings) ? program.rulings : [program.rulings];
}
const readRuling = (entry: unknown): StoredRuling | undefined => RulingEntry.safeParse(entry).data;
export const storedRulings = (program: Pick<Program, "rulings">): StoredRuling[] => rulingEntries(program).flatMap((x) => readRuling(x) ?? []);

const textIn = (entry: unknown, key: string): string | undefined => {
  const value = entry && typeof entry === "object" ? (entry as Record<string, unknown>)[key] : undefined;
  return typeof value === "string" ? value : undefined;
};

const kindIn = (itemId: string): string => itemId.split(":")[0];

/**
 * The questions of a report that are there and cannot be read, by item id where at least that can be. So is one whose parts
 * contradict each other or the program: a report has an item for where each requirement goes, an item's id says its kind,
 * and every flag of a report is in the program's requirements. Where one of these is missing nobody can say what was asked.
 */
function faultsIn(raw: NonNullable<Program["ensemble"]>, report: StoredReport, requirements: readonly Requirement[]): (string | undefined)[] {
  const open = new Set(report.disputes.map((d) => d.itemId));
  const ids = new Set(report.items.map((x) => x.id));
  const bad = [
    ...requirements.filter((r) => r.kind === "field" && !ids.has(`mapping:${r.id}`)).map((r) => `mapping:${r.id}`),
    ...report.judgment.filter((id) => !requirements.some((r) => r.id === id && r.judgment)).map((id) => `mapping:${id}`),
    ...report.items.filter((x) => x.kind !== kindIn(x.id)).map((x) => (QUESTION.test(x.id) ? x.id : undefined)),
    ...report.disputes.filter((d) => d.kind !== kindIn(d.itemId) || (d.kind === "mapping" && d.itemId !== `mapping:${d.requirementId}`)).map(() => undefined),
    ...raw.disputes.filter((x) => !DisputeEntry.safeParse(x).success).map((x) => textIn(x, "itemId")),
    // An item of another kind is no question about where something goes.
    ...raw.items.filter((x) => !Item.safeParse(x).success).map((x) => textIn(x, "id")).filter((id) => id === undefined || QUESTION.test(id)),
    ...report.items.filter((x) => x.outcome === "disputed").map((x) => x.id),
  ];
  return [...new Set(bad)].filter((id) => id === undefined || !open.has(id));
}

const Flag = z.object({ text: z.string().min(1), by: listOf(z.string().min(1)), at: z.number().nonnegative(), for: listOf(z.string()).optional() }) satisfies z.ZodType<KeptFlag>;
/** What readers called a judgment earlier. One of which only the words can be read counts like any other. */
export function storedFlags(program: { flagged?: unknown }): KeptFlag[] {
  return (Array.isArray(program.flagged) ? program.flagged : []).flatMap((x): KeptFlag[] => {
    const read = Flag.safeParse(x).data;
    const text = typeof x === "string" ? x : textIn(x, "text");
    return read ? [read] : text ? [{ text, by: [], at: 0 }] : [];
  });
}

// ─────────────── rulings ───────────────

const requirementOf = (program: Pick<Program, "parsed">, itemId: string) => program.parsed?.requirements.find((r) => `mapping:${r.id}` === itemId);

/** The words a ruling about this item is about: the requirement's, or for where the plan ends the objective's. */
const aboutOf = (program: About, itemId: string): string | undefined => (itemId === "destination" ? program.objectiveText : requirementOf(program, itemId)?.text);

/** "I do this myself". */
const isTakenOn = (r: Pick<StoredRuling, "answer" | "itemId">): boolean => r.answer === null && r.itemId !== "destination";

/**
 * The requirements a ruling is about: those with its words, wherever they stand in the list now. Its id says only where the
 * requirement stood when the person ruled, so it decides nothing but between two with the same words; what a person took on is
 * theirs in both. None when no requirement has these words, and when nobody can say which of two is meant.
 */
function holdersOf(r: StoredRuling, requirements: readonly Requirement[]): Requirement[] {
  if (r.itemId === "destination") return [];
  const alike = requirements.filter((x) => x.text === r.about);
  if (isTakenOn(r) || alike.length < 2) return alike;
  return alike.filter((x) => `mapping:${x.id}` === r.itemId);
}
/** The questions a ruling answers, by the ids they have now. */
const itemsOf = (r: StoredRuling, program: About): string[] => (r.itemId === "destination" ? (r.about === program.objectiveText ? ["destination"] : []) : holdersOf(r, program.parsed?.requirements ?? []).map((x) => `mapping:${x.id}`));

/** The requirements that the person who uses this browser took on, each with who and when. */
export function takenOn(rulings: StoredRuling[], requirements: Requirement[]): Map<string, { by: string; at: number }> {
  return new Map(requirements.flatMap((r) => rulings.filter((x) => isTakenOn(x) && !x.imported && x.about === r.text).slice(-1).map(({ by, at }) => [r.id, { by, at }] as const)));
}

/** The rulings to plan with, each under the id its requirement has now. One that came with an imported file is nobody's here until it is renewed. */
export function rulingsToPlanWith(rulings: StoredRuling[], program: About): Ruling[] {
  return rulings.filter((r) => !r.imported).flatMap((r) => itemsOf(r, program).map((itemId): Ruling => ({ itemId, answer: r.answer, among: r.among, by: r.by, at: r.at })));
}

/** A person's choice about an open question of the program, as it is stored; null when it is none of what can be chosen, or can have no effect. */
export function rulingOn(program: WithReaders, itemId: string, answer: string | null, by: string, at = Date.now()): StoredRuling | null {
  const question = disputesOf(program).find((d) => d.itemId === itemId && (d.status === "open" || d.status === "unmet") && !d.earlier);
  const about = aboutOf(program, itemId);
  if (!question || about === undefined) return null;
  const option = question.options.find((o) => o.answer === answer);
  if (answer === null ? question.kind !== "mapping" : !option || option.barred) return null;
  return { itemId, answer, among: question.options.map((o) => o.answer), by, at, about, ...(option && { label: option.label }) };
}

/**
 * One ruling a question: a new one takes the place of every earlier one about the same requirement, wherever that one stood
 * in the list then, and of no other. What cannot be read goes only when nothing in it says that it is about something else.
 */
export function withRuling(entries: readonly unknown[], ruling: StoredRuling, program: About): StoredRuling[] {
  const answered = itemsOf(ruling, program);
  const goes = (x: unknown): boolean => {
    const r = readRuling(x);
    if (!r) return textIn(x, "itemId") === ruling.itemId && (textIn(x, "about") ?? ruling.about) === ruling.about;
    if (ruling.itemId === "destination") return r.itemId === "destination";
    return itemsOf(r, program).some((id) => answered.includes(id));
  };
  return [...(entries.filter((x) => !goes(x)) as StoredRuling[]), ruling];
}

/** The rulings that an edit of the objective leaves: about requirements that keep their words. `texts` are those of the new objective. */
export function rulingsAfterEdit(program: Pick<Program, "objectiveText" | "rulings">, objectiveText: string, texts: readonly string[]): { kept: unknown[]; lost: StoredRuling[] } {
  const entries = rulingEntries(program);
  if (objectiveText === program.objectiveText) return { kept: entries, lost: [] };
  const goes = (r: StoredRuling | undefined) => r !== undefined && (r.itemId === "destination" || !texts.includes(r.about));
  return { kept: entries.filter((x) => !goes(readRuling(x))), lost: entries.flatMap((x) => readRuling(x) ?? []).filter(goes) };
}

// ─────────────── what is open and what is settled ───────────────

/** A reader's name in a sentence. */
export function readerName(id: string, members: readonly MemberReport[] = []): string {
  if (id === "rules") return "the rules";
  if (id === "rules:names") return "the rules by field names";
  if (id === "rules:options") return "the rules by offered options";
  if (id === "decision") return "the decision model";
  const member = members.find((m) => m.id === id);
  return member?.provider ? [member.provider, member.model].filter(Boolean).join(" · ") : id.replace(/^model:/, "");
}

/** Words for where a plan ends: "Save on Leads". */
export function destinationWords(answer: string, states: DiscoveredState[]): string {
  if (!answer) return "No plan";
  const at = answer.indexOf("::");
  const [route, key] = at < 0 ? [answer, ""] : [answer.slice(0, at), answer.slice(at + 2)];
  const on = states.filter((s) => s.route === route);
  if (!key) return `${on.at(-1)?.label ?? route}, nothing is submitted`;
  const state = on.findLast((s) => s.page.actions.some((a) => a.key === key));
  return state ? `${state.page.actions.find((a) => a.key === key)!.name} on ${state.label}` : answer;
}

/** Words for an answer, from the discovered screens. Undefined when none of them has it. */
export function wordsFor(itemId: string, answer: string, states: DiscoveredState[]): string | undefined {
  if (itemId === "destination") {
    const words = destinationWords(answer, states);
    return words === answer ? undefined : words;
  }
  const positions = new Positions(states);
  return positions.get(answer) ? positions.label(answer) : undefined;
}

/**
 * Why nobody can rule for an option: it is on another form, which this plan cannot fill; the plan would end with a control
 * that destroys, closes, sends or pays; or a person ruled for it and the plan could not follow.
 */
export type Barred = "elsewhere" | "destructive" | "unmet";

export interface DisputeOption {
  answer: string;
  label: string;
  /** The readers behind it, by name. */
  readers: string[];
  barred?: Barred;
}

/**
 * `open`: nobody ruled, or the plan was not made again yet · `unmet`: a person ruled and the plan could not follow ·
 * `unfollowed`: a ruling on record that the plan does not follow, because the question changed or another planner made the
 * plan · `imported`: a ruling that came with a file · `unfounded`: the plan follows a ruling that is not on record, or not
 * any more · `unreadable`: a question, a report or a ruling is there and cannot be read · `replaced`: the report is about
 * another workflow than the program has now · `ruled`: the plan follows the ruling. Only the last is settled.
 */
export type QuestionStatus = "open" | "unmet" | "unfollowed" | "imported" | "unfounded" | "unreadable" | "replaced" | "ruled";

export interface DisputeView {
  /** Its own, among the questions of a program. */
  key: string;
  itemId: string;
  /** `plan`: about the plan as a whole. */
  kind: Dispute["kind"] | "plan";
  requirement?: {
    id: string;
    number: string;
    text: string;
    /** Where no list was found in the objective: the models that listed it, each with its words. `text` is the first one's. */
    wordedBy?: { reader: string; text: string }[];
  };
  status: QuestionStatus;
  /** By label. Empty where there is nothing to choose. */
  options: DisputeOption[];
  /** Where the plan has it now, in words; null when nowhere. Absent when nobody can say. */
  now?: string | null;
  /** The ensemble's own note on the item. */
  note?: string;
  commitStep?: Dispute["commitStep"];
  ruling?: StoredRuling;
  /** What does not run while it is open: no step at all, the steps that enter the requirement and the one that submits, or only that one. */
  stops: "workflow" | "requirement" | "commit";
  /** Where the ruling stands among `rulingEntries`, also of one that cannot be read. */
  entry?: number;
  /** What was ruled for, in words that come from the answer and not from what was stored beside it. */
  chosen?: string;
  /** It was asked about the plan that the one of now has replaced. */
  earlier?: true;
}

const sameSet = (a: string[], b: string[]): boolean => {
  const [x, y] = [new Set(a), new Set(b)];
  return x.size === y.size && [...x].every((v) => y.has(v));
};

/** What the workflow enters for a requirement in this very place. */
const entryFor = (program: WithReaders, requirementId: string, answer?: string) => {
  const steps = program.workflow?.steps ?? [];
  // The rows of one field are one answer ("Quantity" and "Quantity (line 2)", planner/positions.ts).
  const rowless = (at: string) => at.replace(/-(?:line|row|item)-\d+(?=$|[@#])/, "");
  const isThere = (at: string) => at === answer || (answer !== undefined && rowless(at) === rowless(answer));
  const enters = (s: (typeof steps)[number]) => s.actions.find((a) => a.value === `{{req:${requirementId}}}` && (answer === undefined || isThere(`${s.route}::${a.target}`)));
  return enters(steps.find((s) => s.requirementIds.includes(requirementId) && enters(s)) ?? steps.find(enters) ?? { actions: [] } as unknown as (typeof steps)[number]);
};

const kindOf = (itemId: string | undefined): DisputeView["kind"] => (itemId === "destination" ? "destination" : itemId?.startsWith("mapping:") ? "mapping" : "plan");

/** Every question about the plan, open and settled: those about the plan as a whole and the form first, then by requirement. Without `states` a label can be missing. */
export function disputesOf(program: WithReaders, states: DiscoveredState[] = []): DisputeView[] {
  const { workflow } = program;
  if (!workflow) return [];
  const report = storedReport(program);
  const isReplaced = report !== undefined && (workflow.origin === "demonstration" || report.workflowId !== workflow.id);
  /** What the report says of the plan the program has now. */
  const items = new Map((report && !isReplaced ? report.items : []).map((x) => [x.id, x]));

  const writers = writtenBy(program);
  const view = (itemId: string, key: string, status: QuestionStatus, requirement: Requirement | undefined, isRuling = false) => {
    const item = report?.items.find((x) => x.id === itemId);
    const wordedBy = requirement && writers.get(requirement.id);
    const kind = kindOf(itemId);
    // Of what cannot be read nobody can say that it is not about the form, and of a ruling whose requirement is not in the plan any more nobody can say which step it is about.
    const stops: DisputeView["stops"] = status === "replaced" ? "commit" : kind === "mapping" && (requirement || !isRuling) ? "requirement" : "workflow";
    return {
      key,
      itemId,
      kind,
      status,
      stops,
      options: [] as DisputeOption[],
      ...(requirement && { requirement: { id: requirement.id, number: requirement.id.replace("r", ""), text: requirement.text, ...(wordedBy?.length && { wordedBy }) } }),
      ...(item?.note !== undefined && { note: item.note }),
    };
  };
  const views: DisputeView[] = [];

  // The report as a whole.
  const isLost = program.planner === "ensemble" && workflow.origin !== "demonstration" && (program.ensemble === undefined || program.ensemble === null);
  if (!report && (isLost || (program.ensemble !== undefined && program.ensemble !== null))) views.push(view("", "report", "unreadable", undefined));
  if (isReplaced) views.push(view("", "replaced", "replaced", undefined));

  // What its readers left open.
  const rulings = rulingEntries(program).map((entry, i) => ({ entry: i, raw: entry, ruling: readRuling(entry) }));
  const used = new Set<number>();
  for (const d of report?.disputes ?? []) {
    const answers = d.options.map((o) => o.answer);
    const own = rulings.filter(({ ruling: r }) => r && !r.imported && itemsOf(r, program).includes(d.itemId) && (isTakenOn(r) || sameSet(r.among, answers)));
    const last = own.reduce<(typeof own)[number] | undefined>((a, r) => (a && a.ruling!.at > r.ruling!.at ? a : r), undefined);
    if (last) used.add(last.entry);
    const isUnmet = last !== undefined && report!.rulingsUnmet.includes(d.itemId);
    const options = d.options
      .map((o): DisputeOption => {
        const barred: Barred | undefined = o.elsewhere ? "elsewhere" : o.destructive ? "destructive" : isUnmet && o.answer === last.ruling!.answer ? "unmet" : undefined;
        return { answer: o.answer, label: o.label, readers: o.members.map((id) => readerName(id, report!.members)), ...(barred && { barred }) };
      })
      .sort((a, b) => a.label.localeCompare(b.label));
    const planned = d.kind === "mapping" ? entryFor(program, d.requirementId) : undefined;
    const now = options.find((o) => o.answer === d.inForce)?.label ?? (d.inForce ? (wordsFor(d.itemId, d.inForce, states) ?? planned?.targetName) : undefined) ?? planned?.targetName ?? null;
    const chosen = options.find((o) => o.answer === last?.ruling?.answer)?.label;
    views.push({ ...view(d.itemId, d.itemId, isUnmet ? "unmet" : "open", requirementOf(program, d.itemId)), options, ...(isReplaced ? { earlier: true as const } : { now }), ...(d.commitStep && { commitStep: d.commitStep }), ...(last && { ruling: last.ruling, entry: last.entry }), ...(chosen !== undefined && { chosen }) });
  }
  if (report) faultsIn(program.ensemble!, report, isReplaced ? [] : (program.parsed?.requirements ?? [])).forEach((itemId, i) => views.push(view(itemId ?? "", `unreadable:${itemId ?? i}`, "unreadable", requirementOf(program, itemId ?? ""))));

  // What a person ruled, and whether the plan follows it, whoever made the plan.
  // The workflow alone says so. What the report says of itself can have been written for another one, or by somebody else.
  const follows = (r: StoredRuling): boolean => {
    const requirements = holdersOf(r, program.parsed?.requirements ?? []);
    if (isTakenOn(r)) return requirements.length > 0 && requirements.every((x) => x.judgment);
    if (r.answer === null) return false;
    if (r.itemId === "destination") return r.about === program.objectiveText && destinationOf(workflow) === r.answer;
    return requirements.length > 0 && entryFor(program, requirements[0].id, r.answer) !== undefined;
  };
  for (const { entry, raw, ruling: r } of rulings) {
    if (used.has(entry)) continue;
    if (!r) {
      views.push({ ...view(textIn(raw, "itemId") ?? "", `ruling:${entry}`, "unreadable", requirementOf(program, textIn(raw, "itemId") ?? ""), true), entry });
      continue;
    }
    const status = r.imported ? "imported" : follows(r) ? "ruled" : "unfollowed";
    const [requirement] = holdersOf(r, program.parsed?.requirements ?? []);
    const itemId = requirement ? `mapping:${requirement.id}` : r.itemId;
    const stands = r.answer === null ? undefined : (wordsFor(itemId, r.answer, states) ?? report?.words?.[r.answer] ?? (requirement && entryFor(program, requirement.id, r.answer)?.targetName) ?? (itemId === "destination" && r.answer && destinationOf(workflow) === r.answer ? workflow.steps.findLast((s) => s.commit)?.actions.at(-1)?.targetName : undefined));
    // Its question can be there as well, in another form.
    views.push({ ...view(itemId, `ruling:${entry}`, status, requirement, true), ruling: r, entry, ...(stands !== undefined && { chosen: stands }) });
  }

  // What the plan follows although nobody ruled it.
  for (const x of items.values()) {
    if (x.outcome !== "ruled" || (x.kind !== "mapping" && x.kind !== "destination")) continue;
    const isFounded = views.some((d) => d.itemId === x.id && d.ruling && (d.status === "ruled" || d.status === "imported") && (d.ruling.answer ?? undefined) === x.applied);
    if (!isFounded) views.push(view(x.id, `unfounded:${x.id}`, "unfounded", requirementOf(program, x.id)));
  }

  const place = (d: DisputeView) => {
    const at = program.parsed?.requirements.findIndex((r) => r.id === d.requirement?.id) ?? -1;
    return d.kind === "plan" && !d.ruling && d.entry === undefined ? -2 : d.kind === "destination" ? -1 : at < 0 ? Infinity : at;
  };
  return views.sort((a, b) => (place(a) === place(b) ? 0 : place(a) - place(b)));
}

/**
 * Who wrote a requirement that the rules found no list for, by its id: the readers with the words of each, the first one's
 * in force. Nothing for a requirement whose words are other ones now.
 */
export function writtenBy(program: Pick<Program, "ensemble" | "parsed">): Map<string, { reader: string; text: string }[]> {
  const report = storedReport(program);
  return new Map(
    (program.parsed?.requirements ?? []).flatMap((r) => {
      const item = report?.items.find((x) => x.id === `requirement:${r.id}` && x.applied !== undefined && r.text.startsWith(x.applied));
      return item?.answers.length ? [[r.id, item.answers.map((a) => ({ reader: readerName(a.member, report!.members), text: a.answer }))] as const] : [];
    }),
  );
}

/** Who wrote a text of the parse that is not the rules' own: its title, population or success definition, or one of its constraints. */
export function authorOf(program: Pick<Program, "ensemble">, kind: "wording" | "constraint", subject: string, text: string): string | undefined {
  const report = storedReport(program);
  const item = report?.items.find((x) => x.kind === kind && (kind === "constraint" || x.subject === subject) && x.applied !== undefined && text.startsWith(x.applied));
  if (!item || item.answers.some((a) => a.member === "rules" && a.answer === item.applied)) return undefined;
  const author = item.answers.find((a) => a.answer === item.applied);
  return author && readerName(author.member, report!.members);
}

/** The program's rulings without one, and whether the plan has to be made again: only when it rests on that one, or the question would stay, settled by nobody. */
export function withoutRuling(program: WithReaders, { entry, itemId, status, ruling }: DisputeView): { rulings: StoredRuling[]; plansAgain: boolean } {
  const rulings = rulingEntries(program).filter((_, i) => i !== entry) as StoredRuling[];
  const isLeft = disputesOf({ ...program, rulings }).some((d) => d.status === "unfounded" && d.itemId === itemId);
  return { rulings, plansAgain: status !== "unfollowed" && status !== "unreadable" && (status !== "imported" || isLeft || ruling?.answer === null) };
}

/** An imported ruling as the person's own, and whether the plan has to be made again to follow it. */
export function renewedRuling(program: WithReaders, { ruling: old, itemId }: DisputeView & { ruling: StoredRuling }, by: string, at = Date.now()): { ruling: StoredRuling; rulings: StoredRuling[]; plansAgain: boolean } {
  const { answer, among, about, label } = old;
  const ruling: StoredRuling = { itemId, answer, among, about, ...(label !== undefined && { label }), by, at };
  const rulings = withRuling(rulingEntries(program), ruling, program);
  return { ruling, rulings, plansAgain: !disputesOf({ ...program, rulings }).some((d) => d.status === "ruled" && d.itemId === itemId && d.ruling?.at === at) };
}

export const openQuestions = (program: WithReaders): DisputeView[] => disputesOf(program).filter((d) => d.status !== "ruled");

// ─────────────── claims ───────────────

export const DISPUTED = { mapping: "placement_disputed", destination: "destination_disputed", plan: "plan_in_question" } as const;
const RULED = { mapping: "placement_ruled", destination: "destination_ruled" } as const;
const OWN_PREDICATES = new Set<string>([...Object.values(DISPUTED), ...Object.values(RULED)]);
export const DISPUTE_REASON = "Readers disagree. Synforma does not choose between them; a person rules.";
const OPEN_REASON = "A question about this plan is open. Until a person settles it, no agent submits a record.";

/** Claims that come from the report and the rulings alone. Confirming or rejecting one decides nothing: only a ruling does. */
export const isReadersClaim = (claim: Pick<Claim, "predicate">): boolean => OWN_PREDICATES.has(claim.predicate);

type ReadersClaim = Omit<Claim, "programId" | "contradicts">;

/** A requirement in a sentence. Where only a model worded it, the sentence says whose words they are. */
const named = ({ requirement: r, itemId, ruling }: DisputeView): string =>
  !r ? (ruling ? `"${ruling.about}", which is no requirement of the plan now` : itemId || "the plan") : r.wordedBy ? `requirement ${r.number} (as ${r.wordedBy[0].reader} words it: "${r.text}")` : `requirement ${r.number} (${r.text})`;

/** What a person has to read to know what is open: every option, and who is behind it. */
function statementOf(d: DisputeView): string {
  const { kind, status, options, note, chosen } = d;
  const what = named(d);
  const ruling = kind === "destination" ? "which form the objective is about" : what;
  switch (status) {
    case "replaced":
      return "The plan was replaced since its readers reported, so their report says nothing about it.";
    case "unreadable":
      return d.entry !== undefined ? `A stored ruling about ${ruling} cannot be read.` : d.itemId ? `A question of the readers about ${ruling} cannot be read.` : "What the readers of this plan said cannot be read.";
    case "imported":
      return `A ruling about ${ruling} came with an imported file, and nobody here has renewed it.`;
    case "unfollowed":
      return `The plan does not follow the ruling on record about ${ruling}.`;
    case "unfounded":
      return kind === "destination" ? "The plan ends where a ruling put it that is not on record." : `The plan follows a ruling about ${what} that is not on record.`;
  }
  const list = options.map((o) => `"${o.label}"${o.barred === "elsewhere" ? ", on another form" : ""} (${o.readers.join(", ")})`).join("; ");
  const said = kind === "destination" ? `Readers disagree about which form the objective is about: ${list}.` : `Readers disagree about where ${what} goes: ${list}.`;
  return status === "unmet" ? `${said} A person ruled for "${chosen}", but ${(note ?? "the plan could not follow it").replace(/^ruled, but /, "")}.` : said;
}

/**
 * A contested claim for each open question, and a validated one for each that the plan follows a person's ruling on.
 */
export function readersClaims(program: WithReaders & Pick<Program, "updatedAt">): ReadersClaim[] {
  return disputesOf(program).map((d): ReadersClaim => {
    const subject = d.stops === "commit" ? "plan" : d.stops === "requirement" ? `requirement:${d.requirement?.id ?? d.itemId.replace(/^mapping:/, "")}` : "workflow";
    const id = `clm_readers_${d.key}`;
    const { ruling } = d;
    if (d.status !== "ruled" || !ruling || d.kind === "plan") {
      const object = d.options.map((o) => o.label).join(" | ") || "not settled";
      // Nothing says which of them is right, so there is no confidence to give.
      return { id, subject, predicate: DISPUTED[d.kind], object, statement: statementOf(d), source: "planner_inference", sourceRef: "planner:ensemble", authority: "MODEL_INFERRED", confidence: 0, observedAt: program.updatedAt, status: "contested", reason: d.options.length ? DISPUTE_REASON : OPEN_REASON };
    }
    const label = ruling.answer === null ? "none of the fields on offer" : (d.chosen ?? ruling.answer);
    const what = named(d).replace(/^r/, "R");
    const where = d.kind === "destination" ? `The objective is about the form that ends with "${label}"` : ruling.answer === null ? `${what} is done by a person` : `${what} goes into "${label}"`;
    return { id, subject, predicate: RULED[d.kind], object: label, statement: `${where}, as a person ruled.`, source: "human_confirmation", sourceRef: "person", authority: "ORGANIZATION_APPROVED", confidence: 1, observedAt: ruling.at, status: "validated", validatedBy: ruling.by, validatedAt: ruling.at, reason: "A person ruled between the readers." };
  });
}

/**
 * The evidence a run is held to. What is open about the plan is read from the program at that moment and not from the stored
 * claims, which are derived later than the plan and can have been imported.
 */
export function claimsForRun(program: Program, claims: Claim[]): Claim[] {
  return [...claims.filter((c) => !isReadersClaim(c)), ...readersClaims(program).map((c): Claim => ({ programId: program.id, contradicts: [], ...c }))];
}

/** What is open about the plan, for a run that is not held to the evidence otherwise. Undefined when nothing is, so that such a run is then what it was. */
export function trustWhereReadersDisagree(program: Program | undefined, contract?: AutonomyContract): { contract?: AutonomyContract; claims: Claim[] } | undefined {
  const claims = program ? claimsForRun(program, []).filter((c) => c.status === "contested") : [];
  return claims.length ? { ...(contract && { contract }), claims } : undefined;
}
