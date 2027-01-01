import { z } from "zod";
import type { Dispute, EnsembleItem, EnsembleReport, MemberReport, Ruling } from "../ensemble/types";
import type { AutonomyContract, Claim, Program, StoredRuling } from "../types";

/**
 * What a program keeps of its readers: the report of the planning ensemble, and what a person ruled about it. Both can
 * have been imported, so they are read through a schema here and nowhere else, and what does not fit is ignored.
 *
 * A dispute is open until the plan follows a ruling that is on record. The report alone does not settle one: a ruling
 * that was taken back, or that nobody can show, leaves the question open until the program is planned again.
 */

type Stored = Pick<Program, "ensemble" | "rulings">;
type WithReaders = Stored & Pick<Program, "objectiveText" | "parsed">;
/** A report as it was stored. The budget is absent when it could not be read. */
export type StoredReport = Omit<EnsembleReport, "budget"> & { budget?: EnsembleReport["budget"] };

// ─────────────── reading ───────────────

/** The entries that fit. One that does not costs no other. */
const listOf = <S extends z.ZodType>(entry: S) =>
  z
    .array(z.unknown())
    .catch([])
    .transform((list) =>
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
  options: z.array(z.object({ answer: z.string(), label: z.string(), members: z.array(z.string()), elsewhere: z.boolean() })),
  inForce: z.string().optional(),
}) satisfies z.ZodType<Dispute>;
const Limit = z.object({ maxMembers: count, maxRounds: count, maxDepth: count, maxCalls: count, maxTokens: count, maxWallClockMs: count });
const Report = z.object({
  members: listOf(Member),
  items: listOf(Item),
  disputes: listOf(DisputeEntry),
  rulingsApplied: listOf(z.string()),
  rulingsIgnored: listOf(z.string()),
  rulingsUnmet: listOf(z.string()),
  judgment: listOf(z.string()),
  budget: z.object({ limit: Limit, calls: count, tokens: count, waitedMs: z.number().nonnegative() }).optional().catch(undefined),
});
const Rulings = listOf(
  z.object({ itemId: z.string().min(1), answer: z.string().nullable(), among: z.array(z.string()), by: z.string().min(1), at: z.number(), about: z.string(), label: z.string().optional() }) satisfies z.ZodType<StoredRuling>,
);

export function storedReport(program: Pick<Program, "ensemble">): StoredReport | undefined {
  const report = Report.safeParse(program.ensemble).data;
  return report && (report.members.length || report.items.length || report.disputes.length) ? report : undefined;
}

export const storedRulings = (program: Pick<Program, "rulings">): StoredRuling[] => Rulings.parse(program.rulings);

// ─────────────── rulings ───────────────

const requirementOf = (program: Pick<Program, "parsed">, itemId: string) => program.parsed?.requirements.find((r) => `mapping:${r.id}` === itemId);

/** The words a ruling about this item is about: the requirement's, or for where the plan ends the objective's. */
const aboutOf = (program: Pick<Program, "objectiveText" | "parsed">, itemId: string): string | undefined => (itemId === "destination" ? program.objectiveText : requirementOf(program, itemId)?.text);

/**
 * The rulings to plan with. An id such as "mapping:r3" says only where a requirement stands in the list. So a ruling counts
 * only while the words it was made about are the same: after an edit, the third requirement can be another one.
 */
export function rulingsToPlanWith(rulings: StoredRuling[], program: Pick<Program, "objectiveText" | "parsed">): Ruling[] {
  return rulings.filter((r) => r.about === aboutOf(program, r.itemId)).map(({ itemId, answer, among, by, at }) => ({ itemId, answer, among, by, at }));
}

/** A person's choice about an open question of the program, as it is stored; null when it is none of what can be chosen. */
export function rulingOn(program: WithReaders, itemId: string, answer: string | null, by: string, at = Date.now()): StoredRuling | null {
  const dispute = storedReport(program)?.disputes.find((d) => d.itemId === itemId);
  const about = aboutOf(program, itemId);
  if (!dispute || about === undefined) return null;
  const option = dispute.options.find((o) => o.answer === answer);
  if (answer === null ? dispute.kind !== "mapping" : !option || option.elsewhere) return null;
  return { itemId, answer, among: dispute.options.map((o) => o.answer), by, at, about, ...(option && { label: option.label }) };
}

/** One ruling an item: a new one takes the place of every earlier one. */
export const withRuling = (rulings: StoredRuling[], ruling: StoredRuling): StoredRuling[] => [...rulings.filter((r) => r.itemId !== ruling.itemId), ruling];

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

export interface DisputeOption {
  answer: string;
  label: string;
  /** The readers behind it, by name. */
  readers: string[];
  /** On another form: this plan cannot fill it, so nobody can rule for it. */
  elsewhere: boolean;
  /** What the plan does now. */
  asPlanned: boolean;
}

export interface DisputeView {
  itemId: string;
  kind: Dispute["kind"];
  requirement?: { id: string; number: string; text: string };
  /**
   * `open`: nobody ruled, or the plan was not made again yet · `unmet`: a person ruled and the plan could not follow ·
   * `ruled`: the plan follows the ruling · `unfounded`: the plan follows a ruling that is not on record, or not any more.
   */
  status: "open" | "unmet" | "ruled" | "unfounded";
  /** By label. Empty once the plan follows a ruling. */
  options: DisputeOption[];
  /** The ensemble's own note on the item. */
  note?: string;
  /** The ruling that fits the question as it stands now. */
  ruling?: StoredRuling;
}

const sameSet = (a: string[], b: string[]): boolean => {
  const [x, y] = [new Set(a), new Set(b)];
  return x.size === y.size && [...x].every((v) => y.has(v));
};

/** Every question about the plan that was a dispute: the one about the form first, then by requirement. */
export function disputesOf(program: WithReaders): DisputeView[] {
  const report = storedReport(program);
  if (!report) return [];
  const rulings = storedRulings(program).filter((r) => r.about === aboutOf(program, r.itemId));
  const newest = (itemId: string, fits: (r: StoredRuling) => boolean) => rulings.filter((r) => r.itemId === itemId && fits(r)).reduce<StoredRuling | undefined>((a, r) => (a && a.at > r.at ? a : r), undefined);
  const view = (itemId: string, kind: Dispute["kind"]) => {
    const r = requirementOf(program, itemId);
    const note = report.items.find((x) => x.id === itemId)?.note;
    return { itemId, kind, ...(r && { requirement: { id: r.id, number: r.id.replace("r", ""), text: r.text } }), ...(note !== undefined && { note }) };
  };
  const open = report.disputes.map((d): DisputeView => {
    const ruling = newest(d.itemId, (r) => sameSet(r.among, d.options.map((o) => o.answer)));
    const options = d.options
      .map((o): DisputeOption => ({ answer: o.answer, label: o.label, readers: o.members.map((id) => readerName(id, report.members)), elsewhere: o.elsewhere, asPlanned: o.answer === d.inForce }))
      .sort((a, b) => a.label.localeCompare(b.label));
    return { ...view(d.itemId, d.kind), status: ruling && report.rulingsUnmet.includes(d.itemId) ? "unmet" : "open", options, ...(ruling && { ruling }) };
  });
  const isOpen = new Set(open.map((d) => d.itemId));
  const settled = report.items.flatMap((x): DisputeView[] => {
    if (x.outcome !== "ruled" || (x.kind !== "mapping" && x.kind !== "destination") || isOpen.has(x.id)) return [];
    const ruling = newest(x.id, (r) => (r.answer ?? undefined) === x.applied);
    return [{ ...view(x.id, x.kind), status: ruling ? "ruled" : "unfounded", options: [], ...(ruling && { ruling }) }];
  });
  const place = (d: DisputeView) => (d.kind === "destination" ? -1 : (program.parsed?.requirements.findIndex((r) => r.id === d.requirement?.id) ?? 0));
  return [...open, ...settled].sort((a, b) => place(a) - place(b));
}

/** Rulings on record that answer no question of the plan as it is now. They are not applied. */
export function rulingsThatNoLongerFit(program: WithReaders): StoredRuling[] {
  const used = new Set(disputesOf(program).map((d) => JSON.stringify(d.ruling)));
  return storedRulings(program).filter((r) => !used.has(JSON.stringify(r)));
}

// ─────────────── claims ───────────────

export const DISPUTED = { mapping: "placement_disputed", destination: "destination_disputed" } as const;
const RULED = { mapping: "placement_ruled", destination: "destination_ruled" } as const;
const OWN_PREDICATES = new Set<string>([...Object.values(DISPUTED), ...Object.values(RULED)]);
export const DISPUTE_REASON = "Readers disagree. Synforma does not choose between them; a person rules.";

/** Claims that come from the report and the rulings alone. Confirming or rejecting one decides nothing: only a ruling does. */
export const isReadersClaim = (claim: Pick<Claim, "predicate">): boolean => OWN_PREDICATES.has(claim.predicate);

type ReadersClaim = Omit<Claim, "id" | "programId" | "contradicts">;

/** What a person has to read to know what is open: every option, and who is behind it. */
function disputeStatement({ kind, status, requirement, itemId, options, note, ruling }: DisputeView): string {
  const what = requirement ? `requirement ${requirement.number} (${requirement.text})` : itemId;
  if (status === "unfounded") return kind === "destination" ? "The plan ends where a ruling put it that is not on record." : `The plan follows a ruling about ${what} that is not on record.`;
  const list = options.map((o) => `"${o.label}"${o.elsewhere ? ", on another form" : ""} (${o.readers.join(", ")})`).join("; ");
  const said = kind === "destination" ? `Readers disagree about which form the objective is about: ${list}.` : `Readers disagree about where ${what} goes: ${list}.`;
  return status === "unmet" ? `${said} A person ruled for "${ruling?.label ?? ruling?.answer}", but ${(note ?? "the plan could not follow it").replace(/^ruled, but /, "")}.` : said;
}

/** A contested claim for each open question, and a validated one for each that the plan follows a person's ruling on. */
export function readersClaims(program: WithReaders & Pick<Program, "updatedAt">): ReadersClaim[] {
  return disputesOf(program).map((d): ReadersClaim => {
    const subject = d.kind === "destination" ? "workflow" : `requirement:${d.requirement?.id ?? d.itemId.replace(/^mapping:/, "")}`;
    const { ruling } = d;
    if (d.status !== "ruled" || !ruling) {
      const object = d.options.map((o) => o.label).join(" | ") || "a ruling that is not on record";
      // Nothing says which of them is right, so there is no confidence to give.
      return { subject, predicate: DISPUTED[d.kind], object, statement: disputeStatement(d), source: "planner_inference", sourceRef: "planner:ensemble", authority: "MODEL_INFERRED", confidence: 0, observedAt: program.updatedAt, status: "contested", reason: DISPUTE_REASON };
    }
    const label = ruling.label ?? ruling.answer ?? "none of the fields on offer";
    const where = d.kind === "destination" ? `The objective is about the form that ends with "${label}"` : ruling.answer === null ? `Requirement ${d.requirement?.number} (${d.requirement?.text}) is done by a person` : `Requirement ${d.requirement?.number} (${d.requirement?.text}) goes into "${label}"`;
    return { subject, predicate: RULED[d.kind], object: label, statement: `${where}, as a person ruled.`, source: "human_confirmation", sourceRef: "person", authority: "ORGANIZATION_APPROVED", confidence: 1, observedAt: ruling.at, status: "validated", validatedBy: ruling.by, validatedAt: ruling.at, reason: "A person ruled between the readers." };
  });
}

const asClaim = (programId: string, claim: ReadersClaim): Claim => ({ id: `clm_readers_${claim.subject}`, programId, contradicts: [], ...claim });

/**
 * The evidence a run is held to. What the readers left open is read from the program at that moment and not from the stored
 * claims, which are derived later than the plan and can have been imported.
 */
export function claimsForRun(program: Program, claims: Claim[]): Claim[] {
  return [...claims.filter((c) => !isReadersClaim(c)), ...readersClaims(program).map((c) => asClaim(program.id, c))];
}

/**
 * For a run that is not held to the evidence otherwise, a single step, Get It Done, a simulation: what readers left open stops
 * it as well. Undefined when nothing is open, so that such a run is then what it was.
 */
export function trustWhereReadersDisagree(program: Program | undefined, contract?: AutonomyContract): { contract?: AutonomyContract; claims: Claim[] } | undefined {
  const claims = program ? claimsForRun(program, []).filter((c) => c.status === "contested") : [];
  return claims.length ? { ...(contract && { contract }), claims } : undefined;
}
