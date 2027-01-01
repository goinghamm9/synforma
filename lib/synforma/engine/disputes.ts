import { z } from "zod";
import { destinationOf, isPlainEnd } from "../ensemble/end";
import { names as namesObject } from "../ensemble/objective";
import type { Dispute, EnsembleItem, EnsembleReport, MemberReport, Ruling } from "../ensemble/types";
import { Positions } from "../planner/positions";
import type { AcceptedReading, AutonomyContract, Claim, EndQuestion, KeptFlag, Program, Requirement, StoredRuling, Workflow } from "../types";
import type { DiscoveredState } from "./explorer";
import { flagsIn, listInQuestion, listIn, storedReading } from "./own-list";

/**
 * What a program keeps of its readers, and which questions about its plan are open. Report and rulings can have been
 * imported or damaged, so they are read through a schema here and nowhere else.
 *
 * A question is open until the plan follows a ruling that is on record, of the person who uses this browser. Everything
 * that is not plainly settled is open: a dispute, a ruling the plan does not follow for whatever reason, a report or a
 * ruling that cannot be read, a report about another workflow, a list that no person wrote or accepted (./own-list.ts).
 *
 * What a person decided, and what a reader called a judgment, belongs to a requirement by its exact words. Its number is the
 * handle of the plan in front of the person and no key: one line more at the top gives every requirement another. While one is open no agent commits (./trust.ts).
 */

type About = Pick<Program, "objectiveText" | "parsed">;
type WithReaders = About & Pick<Program, "ensemble" | "rulings" | "workflow" | "planner" | "flagged" | "proposals" | "accepted" | "end">;
/** A report as it was stored. The budget is absent when it could not be read. */
export type StoredReport = Omit<EnsembleReport, "budget" | "proposals"> & { budget?: EnsembleReport["budget"]; workflowId?: string; words?: Record<string, string>; cut?: number };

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
  objective: z.object({ readBy: z.array(z.string()), leads: z.array(z.object({ member: z.string(), objectHints: z.array(z.string()), entryHints: z.array(z.string()) })) }).optional().catch(undefined),
  cut: count.optional().catch(undefined),
  budget: z.object({ limit: Limit, calls: count, tokens: count, waitedMs: z.number().nonnegative(), decisions: count.optional() }).optional().catch(undefined),
  workflowId: z.string().optional().catch(undefined),
  words: z.record(z.string(), z.string()).optional().catch(undefined),
});

const EndEntry = z.object({
  workflowId: z.string(),
  options: z.array(z.object({ answer: z.string(), label: z.string(), readers: z.array(z.string()), destructive: z.literal(true).optional() })).min(2),
  inForce: z.string(),
  by: z.array(z.enum(["model", "decision"])),
}) satisfies z.ZodType<EndQuestion>;
/** Where a plan of one planner would end instead; undefined when there is no such question, or it cannot be read. */
export const storedEnd = (program: { end?: unknown }): EndQuestion | undefined => EndEntry.safeParse(program.end).data;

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

/** The questions of a report that are there and cannot be read, by item id where at least that can be. */
function faultsIn(raw: NonNullable<Program["ensemble"]>, report: StoredReport): (string | undefined)[] {
  const open = new Set(report.disputes.map((d) => d.itemId));
  const bad = [
    ...raw.disputes.filter((x) => !DisputeEntry.safeParse(x).success).map((x) => textIn(x, "itemId")),
    // An item of another kind is no question about where something goes.
    ...raw.items.filter((x) => !Item.safeParse(x).success).map((x) => textIn(x, "id")).filter((id) => id === undefined || QUESTION.test(id)),
  ];
  return [...new Set(bad)].filter((id) => id === undefined || !open.has(id));
}

/**
 * Whether the parts of a report contradict each other, or the program it is stored with. Every report has one item for where
 * each requirement goes, an item's id says its kind, each open question is there as an item and as a dispute, what is in force
 * is where the plan has it, and every flag is in the program's requirements. An item's outcome is what its own answers give:
 * two that count and differ are a question or a person's ruling, and a model that named another form has a question about the
 * form. Where one of these does not hold nobody can say what was asked, so the report cannot be read as a whole.
 */
function isContradictory(raw: NonNullable<Program["ensemble"]>, report: StoredReport, program: WithReaders): boolean {
  const requirements = program.parsed?.requirements ?? [];
  const ids = report.items.map((x) => x.id);
  // What is there and cannot be read is named by itself.
  const named = new Set([...raw.items, ...raw.disputes].flatMap((x) => textIn(x, "id") ?? textIn(x, "itemId") ?? []));
  const disputed = (list: { id: string }[]) => list.map((x) => x.id);
  const [open, asked] = [new Set(disputed(report.items.filter((x) => x.outcome === "disputed"))), new Set(report.disputes.map((d) => d.itemId))];
  const isMapped = report.members.some((m) => m.kind === "rules" && m.jobs.mapFields?.status === "answered");
  return (
    report.items.some((x) => !isItsOwn(x, requirements)) ||
    (isMapped && (report.objective?.leads ?? []).some(namesObject) && !named.has("destination")) ||
    new Set(ids).size !== ids.length ||
    requirements.some((r) => r.kind === "field" && !named.has(`mapping:${r.id}`)) ||
    report.judgment.some((id) => !requirements.some((r) => r.id === id && r.judgment)) ||
    report.items.some((x) => x.kind !== kindIn(x.id)) ||
    report.disputes.some((d) => d.kind !== kindIn(d.itemId) || (d.kind === "mapping" && d.itemId !== `mapping:${d.requirementId}`) || (ids.includes(d.itemId) && !open.has(d.itemId))) ||
    [...open].some((id) => !asked.has(id) && !raw.disputes.some((x) => textIn(x, "itemId") === id)) ||
    report.items.some((x) => (x.outcome === "agreed" || x.outcome === "single") && x.applied !== undefined && ((x.kind === "mapping" && !entryFor(program, x.subject, x.applied)) || (x.kind === "destination" && destinationOf(program.workflow!) !== x.applied)))
  );
}

/** Items whose id holds the handle of what they are about. */
const HANDLED = new Set<EnsembleItem["kind"]>(["mapping", "judgment", "mode"]);

/** Whether an item says of itself what its answers give. */
function isItsOwn(x: EnsembleItem, requirements: readonly Requirement[]): boolean {
  if (HANDLED.has(x.kind) && x.id !== `${x.kind}:${x.subject}`) return false;
  if (x.kind === "judgment") return x.applied === undefined ? !x.answers.some((a) => a.counted) : Boolean(requirements.find((r) => r.id === x.subject)?.judgment);
  if (x.kind !== "mapping" && x.kind !== "destination") return true;
  const counted = x.answers.filter((a) => a.counted);
  const said = new Set(counted.map((a) => a.answer)).size;
  const isGivenUp = x.note !== undefined && /^(?:given up|not tried|the plan could not place it there)/.test(x.note);
  switch (x.outcome) {
    case "disputed":
    case "ruled":
      return true;
    case "silent":
      return said === 0 && x.applied === undefined;
    case "agreed":
    case "single":
      return said === 1 && (x.outcome === "agreed" ? counted.length > 1 : counted.length === 1) && (x.applied === undefined ? isGivenUp : x.applied === counted[0].answer);
    default:
      return false;
  }
}

/** Whether the report is about the workflow the program has now. */
const isOfThisPlan = (report: StoredReport, workflow: Workflow): boolean => workflow.origin !== "demonstration" && report.workflowId === workflow.id;

/** The report where it can be read and does not contradict itself: what every page shows of it, and every count. */
export function reportOf(program: WithReaders): StoredReport | undefined {
  const report = storedReport(program);
  return report && program.workflow && isOfThisPlan(report, program.workflow) && isContradictory(program.ensemble!, report, program) ? undefined : report;
}

const Flag = z.object({ text: z.string().min(1), by: listOf(z.string().min(1)), at: z.number().nonnegative() }) satisfies z.ZodType<KeptFlag>;
/** What readers called a judgment earlier, the reader of an accepted list included. One of which only the words can be read counts like any other. */
export function storedFlags(program: { flagged?: unknown; accepted?: unknown; objectiveText?: string }): KeptFlag[] {
  const stored = (Array.isArray(program.flagged) ? program.flagged : []).flatMap((x): KeptFlag[] => {
    const read = Flag.safeParse(x).data;
    const text = typeof x === "string" ? x : textIn(x, "text");
    return read ? [read] : text ? [{ text, by: [], at: 0 }] : [];
  });
  const reading = program.objectiveText === undefined ? undefined : storedReading({ accepted: program.accepted, objectiveText: program.objectiveText });
  return [...stored, ...(reading ? flagsIn(reading) : []).filter((f) => !stored.some((x) => x.text === f.text && x.by.includes(f.by[0])))];
}

// ─────────────── rulings ───────────────

const requirementOf = (program: Pick<Program, "parsed">, itemId: string) => program.parsed?.requirements.find((r) => `mapping:${r.id}` === itemId);

/** The words a ruling about this item is about: the requirement's, or for where the plan ends the objective's. */
const aboutOf = (program: About, itemId: string): string | undefined => (itemId === "destination" ? program.objectiveText : requirementOf(program, itemId)?.text);

/** "I do this myself". */
const isTakenOn = (r: Pick<StoredRuling, "answer" | "itemId">): boolean => r.answer === null && r.itemId !== "destination";

/**
 * The requirements a ruling is about: those with its words, wherever they stand in the list now. Of two with the same words
 * nobody can say which one a field was ruled for, so that ruling is about none; what a person took on is theirs in both.
 */
function holdersOf(r: StoredRuling, requirements: readonly Requirement[]): Requirement[] {
  const alike = r.itemId === "destination" ? [] : requirements.filter((x) => x.text === r.about);
  return isTakenOn(r) || alike.length < 2 ? alike : [];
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

/** The person's ruling about where a plan ends that answers these options: the newest that is theirs, about this objective, and given among the very same ends. */
export function rulingForEnd({ options }: Pick<EndQuestion, "options">, rulings: readonly StoredRuling[], objectiveText: string): StoredRuling | undefined {
  const fitting = rulings.filter((r) => r.itemId === "destination" && !r.imported && r.about === objectiveText && sameSet(r.among, options.map((o) => o.answer)) && options.some((o) => o.answer === r.answer && !o.destructive));
  return fitting.reduce<StoredRuling | undefined>((a, r) => (a && a.at > r.at ? a : r), undefined);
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
 * One ruling a question: a new one takes the place of every earlier one about the same words, or of every earlier one about
 * the form, and of no other. What cannot be read goes only when nothing in it says that it is about something else.
 */
export function withRuling(entries: readonly unknown[], ruling: StoredRuling): StoredRuling[] {
  const isForm = ruling.itemId === "destination";
  const goes = (x: unknown): boolean => {
    const r = readRuling(x);
    if (r) return isForm ? r.itemId === "destination" : r.itemId !== "destination" && r.about === ruling.about;
    const about = textIn(x, "about");
    return kindIn(textIn(x, "itemId") ?? "") === kindIn(ruling.itemId) && (isForm || (about !== undefined ? about === ruling.about : textIn(x, "itemId") === ruling.itemId));
  };
  return [...(entries.filter((x) => !goes(x)) as StoredRuling[]), ruling];
}

/** What a person decided and what readers flagged, as a program keeps it, and what of it is lost. */
export interface AfterEdit {
  kept: Pick<Program, "rulings" | "flagged" | "accepted">;
  lost: { rulings: StoredRuling[]; flags: KeptFlag[]; list?: AcceptedReading };
}

/**
 * What another wording of the objective leaves. A requirement whose words are unchanged keeps what was decided about it,
 * wherever it stands in the list now; one whose words changed, or that is gone, loses it. The page that says so beforehand and
 * what is done both come from here. `null` is the same wording read anew: then nothing stays but what cannot be read.
 */
export function afterEdit(program: Pick<Program, "objectiveText" | "rulings" | "flagged" | "accepted">, objectiveText: string | null): AfterEdit {
  const { rulings, flagged, accepted } = program;
  const list = storedReading(program);
  if (objectiveText === program.objectiveText) return { kept: { rulings, flagged, accepted }, lost: { rulings: [], flags: [] } };
  const texts = objectiveText === null ? [] : listIn(objectiveText).map((r) => r.text);
  const goes = (r: StoredRuling | undefined) => r !== undefined && (r.itemId === "destination" || !texts.includes(r.about));
  const entries = rulingEntries(program);
  const flags = storedFlags(program);
  return {
    kept: { rulings: entries.filter((x) => !goes(readRuling(x))) as StoredRuling[], flagged: flags.filter((f) => texts.includes(f.text)), accepted: undefined },
    lost: { rulings: entries.flatMap((x) => readRuling(x) ?? []).filter(goes), flags: flags.filter((f) => !texts.includes(f.text)), ...(list && { list }) },
  };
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
 * that is no plain commit; a person ruled for it and the plan could not follow; or several requirements have the same words, so
 * that nobody could say later which one was meant.
 */
export type Barred = "elsewhere" | "destructive" | "unmet" | "twice";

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
 * any more · `proposed`: the program's list is one that no person here wrote or accepted · `unlisted`: there is no list, and no
 * reader gave one · `foreign`: the program's list has lines that the objective's own has not · `stray`: a reader's flag whose words
 * no requirement has · `unreadable`: a question, a report or a ruling is there and cannot be read · `replaced`: the report is about
 * another workflow than the program has now · `ruled`: the plan follows the ruling. Only the last is settled.
 */
export type QuestionStatus = "open" | "unmet" | "unfollowed" | "imported" | "unfounded" | "proposed" | "unlisted" | "foreign" | "stray" | "unreadable" | "replaced" | "ruled";

export interface DisputeView {
  /** Its own, among the questions of a program. */
  key: string;
  itemId: string;
  /** `plan`: about the plan as a whole. `list`: about the list it is made from. */
  kind: Dispute["kind"] | "plan" | "list";
  requirement?: {
    id: string;
    number: string;
    text: string;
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
  /** Of `stray`. */
  flag?: KeptFlag;
  /** Of `foreign`. */
  lines?: string[];
  /** Of an imported ruling: the plan would end with a control that is no plain commit, so nobody can make it theirs. */
  barred?: Barred;
  /** What does not run while it is open: no step at all, the steps that enter the requirement and the one that submits, or only that one. */
  stops: "workflow" | "requirement" | "commit";
  /** Where the ruling stands among `rulingEntries`, also of one that cannot be read. */
  entry?: number;
  /** What was ruled for, in words that come from the answer and not from what was stored beside it. */
  chosen?: string;
  /** It was asked about the plan that the one of now has replaced. */
  earlier?: true;
}

const valueOf = (r: StoredRuling): string => JSON.stringify([r.itemId, r.answer, r.about, r.at]);

function sameSet(a: readonly string[], b: readonly string[]): boolean {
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
  const report = reportOf(program);
  const isReplaced = report !== undefined && !isOfThisPlan(report, workflow);
  /** What the report says of the plan the program has now. */
  const items = new Map((report && !isReplaced ? report.items : []).map((x) => [x.id, x]));

  const view = (itemId: string, key: string, status: QuestionStatus, requirement: Requirement | undefined, isRuling = false) => {
    const item = report?.items.find((x) => x.id === itemId);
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
      ...(requirement && { requirement: { id: requirement.id, number: requirement.id.replace("r", ""), text: requirement.text } }),
      ...(item?.note !== undefined && { note: item.note }),
    };
  };
  const views: DisputeView[] = [];

  // The list all else is made from.
  const list = listInQuestion(program);
  if (list?.why === "foreign") views.push({ ...view("", "foreign", "foreign", undefined), lines: list.lines });
  else if (list) views.push({ ...view("", "list", list.why === "none" ? "unlisted" : "proposed", undefined), kind: "list" });
  const listed = new Set((program.parsed?.requirements ?? []).filter((r) => r.judgment).map((r) => r.text));
  storedFlags(program).forEach((flag, entry) => {
    if (!listed.has(flag.text)) views.push({ ...view("", `flag:${entry}`, "stray", undefined), flag });
  });

  // The report as a whole.
  const isLost = program.planner === "ensemble" && workflow.origin !== "demonstration" && (program.ensemble === undefined || program.ensemble === null);
  if (!report && (isLost || (program.ensemble !== undefined && program.ensemble !== null))) views.push(view("", "report", "unreadable", undefined));
  const end = storedEnd(program);
  const isEndReplaced = end !== undefined && end.workflowId !== workflow.id;
  if (isReplaced || isEndReplaced) views.push(view("", "replaced", "replaced", undefined));
  if (!end && program.end !== undefined && program.end !== null) views.push(view("", "end", "unreadable", undefined));

  // What its readers left open.
  const rulings = rulingEntries(program).map((entry, i) => ({ entry: i, raw: entry, ruling: readRuling(entry) }));
  const used = new Set<number>();
  for (const d of report?.disputes ?? []) {
    const answers = d.options.map((o) => o.answer);
    const own = rulings.filter(({ ruling: r }) => r && !r.imported && itemsOf(r, program).includes(d.itemId) && (isTakenOn(r) || sameSet(r.among, answers)));
    const last = own.reduce<(typeof own)[number] | undefined>((a, r) => (a && a.ruling!.at > r.ruling!.at ? a : r), undefined);
    if (last) used.add(last.entry);
    const isUnmet = last !== undefined && report!.rulingsUnmet.includes(d.itemId);
    const isTwice = (program.parsed?.requirements ?? []).filter((r) => r.text === requirementOf(program, d.itemId)?.text).length > 1;
    const options = d.options
      .map((o): DisputeOption => {
        const barred: Barred | undefined = isTwice ? "twice" : o.elsewhere ? "elsewhere" : o.destructive ? "destructive" : isUnmet && o.answer === last.ruling!.answer ? "unmet" : undefined;
        return { answer: o.answer, label: o.label, readers: o.members.map((id) => readerName(id, report!.members)), ...(barred && { barred }) };
      })
      .sort((a, b) => a.label.localeCompare(b.label));
    const planned = d.kind === "mapping" ? entryFor(program, d.requirementId) : undefined;
    const now = options.find((o) => o.answer === d.inForce)?.label ?? (d.inForce ? (wordsFor(d.itemId, d.inForce, states) ?? planned?.targetName) : undefined) ?? planned?.targetName ?? null;
    const chosen = options.find((o) => o.answer === last?.ruling?.answer)?.label;
    views.push({ ...view(d.itemId, d.itemId, isUnmet ? "unmet" : "open", requirementOf(program, d.itemId)), options, ...(isReplaced ? { earlier: true as const } : { now }), ...(d.commitStep && { commitStep: d.commitStep }), ...(last && { ruling: last.ruling, entry: last.entry }), ...(chosen !== undefined && { chosen }) });
  }
  // Where the plan of one planner would end, and nobody ruled for an end that the plan has now.
  if (end) {
    const answering = rulingForEnd(end, rulings.flatMap((x) => x.ruling ?? []), program.objectiveText);
    const own = rulings.find((x) => x.ruling && answering && valueOf(x.ruling) === valueOf(answering));
    if (isEndReplaced || !answering || destinationOf(workflow) !== answering.answer) {
      if (own) used.add(own.entry);
      const options = end.options.map((o): DisputeOption => ({ answer: o.answer, label: o.label, readers: o.readers, ...(o.destructive && { barred: "destructive" as const }) })).sort((a, b) => a.label.localeCompare(b.label));
      const now = end.options.find((o) => o.answer === destinationOf(workflow))?.label ?? null;
      const chosen = options.find((o) => o.answer === answering?.answer)?.label;
      views.push({ ...view("destination", "destination", "open", undefined), options, ...(isEndReplaced ? { earlier: true as const } : { now }), ...(own && { ruling: answering, entry: own.entry }), ...(chosen !== undefined && { chosen }) });
    }
  }
  if (report) faultsIn(program.ensemble!, report).forEach((itemId, i) => views.push(view(itemId ?? "", `unreadable:${itemId ?? i}`, "unreadable", requirementOf(program, itemId ?? ""))));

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
    const holders = holdersOf(r, program.parsed?.requirements ?? []);
    // What a person took on holds for every requirement with these words, and each of them says so.
    for (const requirement of status === "ruled" && isTakenOn(r) ? holders.slice(1) : []) views.push({ ...view(`mapping:${requirement.id}`, `ruling:${entry}:${requirement.id}`, status, requirement, true), ruling: r, entry });
    const [requirement] = holders;
    const itemId = requirement ? `mapping:${requirement.id}` : r.itemId;
    const stands = r.answer === null ? undefined : (wordsFor(itemId, r.answer, states) ?? report?.words?.[r.answer] ?? (requirement && entryFor(program, requirement.id, r.answer)?.targetName) ?? (itemId === "destination" && r.answer && destinationOf(workflow) === r.answer ? workflow.steps.findLast((s) => s.commit)?.actions.at(-1)?.targetName : undefined));
    // Its question can be there as well, in another form.
    const isBarred = r.imported && itemId === "destination" && !isPlainEnd(r.answer ?? "", states);
    views.push({ ...view(itemId, `ruling:${entry}`, status, requirement, true), ruling: r, entry, ...(stands !== undefined && { chosen: stands }), ...(isBarred && { barred: "destructive" as const }) });
  }

  // What the plan follows although nobody ruled it.
  for (const x of items.values()) {
    if (x.outcome !== "ruled" || (x.kind !== "mapping" && x.kind !== "destination")) continue;
    const isFounded = views.some((d) => d.ruling && (d.status === "ruled" || d.status === "imported") && itemsOf(d.ruling, program).includes(x.id) && (d.ruling.answer ?? undefined) === x.applied);
    if (!isFounded) views.push(view(x.id, `unfounded:${x.id}`, "unfounded", requirementOf(program, x.id)));
  }

  const place = (d: DisputeView) => {
    const at = program.parsed?.requirements.findIndex((r) => r.id === d.requirement?.id) ?? -1;
    return d.kind === "list" ? -3 : d.kind === "plan" && !d.ruling && d.entry === undefined ? -2 : d.kind === "destination" ? -1 : at < 0 ? Infinity : at;
  };
  return views.sort((a, b) => (place(a) === place(b) ? 0 : place(a) - place(b)));
}

const Worded = z.object({ by: z.string().min(1), texts: z.array(z.string()) });

/** Who wrote a text of the parse that is not the rules' own: its title, population or success definition, or one of its constraints. */
export function authorOf(program: Pick<Program, "ensemble" | "worded">, kind: "wording" | "constraint", subject: string, text: string): string | undefined {
  const report = storedReport(program);
  const one = report ? undefined : Worded.safeParse(program.worded).data;
  if (one) return one.texts.includes(text) ? one.by : undefined;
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

/** An imported ruling as the person's own, and whether the plan has to be made again to follow it. Null when nobody could rule so: to renew is to rule, with the same bar. */
export function renewedRuling(program: WithReaders, { ruling: old, itemId, barred }: DisputeView & { ruling: StoredRuling }, by: string, at = Date.now()): { ruling: StoredRuling; rulings: StoredRuling[]; plansAgain: boolean } | null {
  if (barred) return null;
  const { answer, among, about, label } = old;
  const ruling: StoredRuling = { itemId, answer, among, about, ...(label !== undefined && { label }), by, at };
  const rulings = withRuling(rulingEntries(program), ruling);
  return { ruling, rulings, plansAgain: !disputesOf({ ...program, rulings }).some((d) => d.status === "ruled" && d.itemId === itemId && d.ruling?.at === at) };
}

/** The program's flags without one that is about no requirement of its list. */
export const withoutFlag = (program: WithReaders, { key }: DisputeView): KeptFlag[] => storedFlags(program).filter((_, i) => key !== `flag:${i}`);

/** All that is open, for every run and for every sentence that says whether something is. */
export const openQuestions = (program: WithReaders): DisputeView[] => disputesOf(program).filter((d) => d.status !== "ruled");

// ─────────────── claims ───────────────

export const DISPUTED = { mapping: "placement_disputed", destination: "destination_disputed", plan: "plan_in_question", list: "list_proposed" } as const;
const RULED = { mapping: "placement_ruled", destination: "destination_ruled" } as const;
const OWN_PREDICATES = new Set<string>([...Object.values(DISPUTED), ...Object.values(RULED)]);
export const DISPUTE_REASON = "Readers disagree. Synforma does not choose between them; a person rules.";
const OPEN_REASON = "A question about this plan is open. Until a person settles it, no agent submits a record.";

/** Claims that come from the report and the rulings alone. Confirming or rejecting one decides nothing: only a ruling does. */
export const isReadersClaim = (claim: Pick<Claim, "predicate">): boolean => OWN_PREDICATES.has(claim.predicate);

type ReadersClaim = Omit<Claim, "programId" | "contradicts">;

/** A requirement in a sentence. */
const named = ({ requirement: r, itemId, ruling }: DisputeView): string =>
  !r ? (ruling ? `"${ruling.about}", which is no requirement of the plan now` : itemId || "the plan") : `requirement ${r.number} (${r.text})`;

/** What a person has to read to know what is open: every option, and who is behind it. */
function statementOf(d: DisputeView): string {
  const { kind, status, options, note, chosen } = d;
  const what = named(d);
  const ruling = kind === "destination" ? "which form the objective is about" : what;
  switch (status) {
    case "replaced":
      return "The plan was replaced since its readers reported, so their report says nothing about it.";
    case "proposed":
      return "The objective has no list of its own, and nobody here accepted one that a reader made of it, so there is no plan in force.";
    case "unlisted":
      return "The objective has no list of its own, and no reader gave one, so there is no plan.";
    case "foreign":
      return `The list this plan is made from has lines that are not in the objective: ${(d.lines ?? []).map((text) => `"${text}"`).join("; ")}.`;
    case "stray":
      return `A reader called "${d.flag?.text}" a judgment, and no requirement of the list has these words, so nobody can say which step it is about.`;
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
    if (d.status !== "ruled" || !ruling || d.kind === "plan" || d.kind === "list") {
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
