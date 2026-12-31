import { ACCEPT_PROBABILITY } from "../decisions/types";
import type { ExecutionMode, ParsedObjective } from "../types";
import type { EnsembleItem, ItemOutcome, MemberReason, MemberReport, MemberStatus } from "./types";

/**
 * Every rule of the ensemble that decides something, as data. The rest of the folder gathers the facts a table asks
 * for and carries out what it answers; it decides nothing by itself.
 *
 * A table is read from the top and the first row that holds decides. `rule` says the row in words.
 */

export interface Row<Facts, Answer> {
  rule: string;
  holds: (facts: Facts) => boolean;
  then: Answer;
}

export function firstRow<Facts, Answer>(table: readonly Row<Facts, Answer>[], facts: Facts): Answer | undefined {
  return table.find((row) => row.holds(facts))?.then;
}

/** Two texts at or above this similarity say the same thing: requirements, constraints, a hint and a field name. */
export const SAME_TEXT = 0.6;
/** The part of a constraint's keywords that must be in the objective. */
export const STATED_SHARE = 0.6;
/** Another position this close to the best one makes a name match undecided. */
export const NAME_MARGIN = 0.1;
/** Below this, neither a lexical score nor a model's confidence counts. */
export const CONFIDENT = 0.5;
/** 0.8 - 0.7 is a little more than 0.1 in floating point; that is still within 0.1. */
const ROUNDING = 1e-9;

// ── Who is asked ──

export interface AdmissionFacts {
  kind: MemberReport["kind"];
  jobLeftToRules: boolean;
  /** Place among the models, from 0. */
  place: number;
  maxMembers: number;
  /** Calls made before this one, over both jobs. */
  calls: number;
  maxCalls: number;
  tokens: number;
  maxTokens: number;
  /** What is left of the time budget. */
  leftMs: number;
}

/** No row holds: the member is asked. The decision model is not one of the models the first four rows count. */
export const ADMISSION: readonly Row<AdmissionFacts, { status: MemberStatus; reason: MemberReason }>[] = [
  { rule: "the job is given to the rules", holds: (f) => f.kind === "model" && f.jobLeftToRules, then: { status: "not_asked", reason: "job left to the rules" } },
  { rule: "a model beyond maxMembers", holds: (f) => f.kind === "model" && f.place >= f.maxMembers, then: { status: "dropped", reason: "budget: members" } },
  { rule: "a call beyond maxCalls", holds: (f) => f.kind === "model" && f.calls >= f.maxCalls, then: { status: "dropped", reason: "budget: calls" } },
  { rule: "the tokens used are at or above maxTokens", holds: (f) => f.kind === "model" && f.tokens >= f.maxTokens, then: { status: "dropped", reason: "budget: tokens" } },
  { rule: "nothing is left of maxWallClockMs", holds: (f) => f.leftMs <= 0, then: { status: "dropped", reason: "budget: time" } },
];

// ── Which answer about a mapping counts ──

export type Reader = "rules" | "rules:names" | "rules:options" | "model" | "decision";

export interface AnswerFacts {
  /** The requirement needs a person's judgment. */
  judgment?: boolean;
  /** rules: requirementFieldScore; rules:names: similarity; model: its confidence. */
  score?: number;
  /** rules:names: the best similarity of any other position, 0 when there is none. */
  nextBest?: number;
  /** rules:options: how many positions offer an accepted value. */
  offers?: number;
  /** decision: the probability of its choice. */
  probability?: number;
}

export const COUNTED: Record<Reader, { rule: string; holds: (f: AnswerFacts) => boolean }> = {
  rules: { rule: "score at least 0.5; for a judgment requirement always", holds: (f) => f.judgment === true || (f.score ?? 0) >= CONFIDENT },
  "rules:names": { rule: "at least 0.6 and no other position within 0.1", holds: (f) => (f.score ?? 0) >= SAME_TEXT && (f.score ?? 0) - (f.nextBest ?? 0) > NAME_MARGIN + ROUNDING },
  "rules:options": { rule: "exactly one position offers an accepted value", holds: (f) => f.offers === 1 },
  model: { rule: "confidence at least 0.5", holds: (f) => (f.score ?? 0) >= CONFIDENT },
  decision: { rule: "the choice was accepted (ACCEPT_PROBABILITY)", holds: (f) => (f.probability ?? 0) >= ACCEPT_PROBABILITY },
};

// ── The outcome of an item ──

export interface OutcomeFacts {
  /** Different counted answers. */
  answers: number;
  /** Members behind them. */
  members: number;
  /** constraint: the rules listed it, or the objective says it. */
  stated?: boolean;
  /** mapping: a ruling fits what is on offer now. */
  ruling?: boolean;
}

export const OUTCOME: Record<EnsembleItem["kind"], readonly Row<OutcomeFacts, ItemOutcome>[]> = {
  // Members answer only by flagging, so there is nothing to disagree about.
  judgment: [
    { rule: "two or more flag it", holds: (f) => f.members >= 2, then: "agreed" },
    { rule: "one flags it", holds: (f) => f.members === 1, then: "single" },
    { rule: "nobody flags it", holds: () => true, then: "silent" },
  ],
  constraint: [
    { rule: "not stated in the objective", holds: (f) => !f.stated, then: "rejected" },
    { rule: "two or more members have it", holds: (f) => f.members >= 2, then: "agreed" },
    { rule: "one member has it", holds: () => true, then: "single" },
  ],
  mapping: [
    { rule: "no counted answer", holds: (f) => f.answers === 0, then: "silent" },
    { rule: "one position, two or more members", holds: (f) => f.answers === 1 && f.members >= 2, then: "agreed" },
    { rule: "one position, one member", holds: (f) => f.answers === 1, then: "single" },
    { rule: "several positions, and a person has ruled on exactly these", holds: (f) => f.ruling === true, then: "ruled" },
    { rule: "several positions", holds: () => true, then: "disputed" },
  ],
  mode: [
    { rule: "ceiling and proposals are one mode", holds: (f) => f.answers === 1, then: "agreed" },
    { rule: "they differ", holds: () => true, then: "cautious" },
  ],
};

// ── What a mapping item puts in force ──

export interface EffectFacts {
  outcome: ItemOutcome;
  /** The one position the item names, or null when a person said "none of these". */
  position: string | null | undefined;
  /** Where the rules' own plan has the requirement. */
  rulesPosition: string | undefined;
}

/** nothing: the rules' plan stands. keep: it stands and is the answer. hint: the position is applied. person: the requirement becomes a judgment requirement. */
export type Effect = "nothing" | "keep" | "hint" | "person";

export const EFFECT: readonly Row<EffectFacts, Effect>[] = [
  { rule: "silent: the rules' plan stands", holds: (f) => f.outcome === "silent", then: "nothing" },
  { rule: "disputed: nothing is applied", holds: (f) => f.outcome === "disputed", then: "nothing" },
  { rule: "ruled, none of these: a person does it", holds: (f) => f.position === null, then: "person" },
  { rule: "the rules' plan already has it there", holds: (f) => f.position === f.rulesPosition, then: "keep" },
  { rule: "somewhere else: applied as a field hint", holds: () => true, then: "hint" },
];

// ── When every hint is given up ──

export interface MovedFacts {
  /** Requirements without a hint that are no longer where the rules' plan has them. */
  judgment: number;
  other: number;
}

/**
 * Hints can make another form win as a whole and take along requirements nobody asked to move. The second row is not
 * in the brief's list; without it a disputed requirement could end up on another form with no item that says why.
 */
export const GIVE_UP: readonly Row<MovedFacts, string>[] = [
  { rule: "a judgment requirement would leave its screen", holds: (f) => f.judgment > 0, then: "given up: it would move a judgment requirement" },
  { rule: "any other requirement without a hint would leave its field", holds: (f) => f.other > 0, then: "given up: it would move a requirement whose answer is the rules' own" },
];

export const NOT_PLACED = "the plan could not place it there";
export const NOT_STATED = "not stated in the objective";
export const LEFT_TO_PERSON = "a person chose none of these and does it";

// ── Whose wording an objective takes ──

export type Wording = "first model, else the rules" | "the rules, else first model" | "the largest";

/** The other fields have items: requirements (judgment) and policyConstraints (constraint). */
export const WORDING = {
  title: "first model, else the rules",
  population: "first model, else the rules",
  targetBehavior: "first model, else the rules",
  successDefinition: "first model, else the rules",
  objectHints: "the rules, else first model",
  entryHints: "the rules, else first model",
  confidence: "the largest",
} as const satisfies Record<Exclude<keyof ParsedObjective, "requirements" | "policyConstraints">, Wording>;

// ── Step modes ──

/** How much each mode automates; the least is in force. */
export const AUTOMATION: Record<ExecutionMode, number> = { guide: 0, assist: 1, act: 2 };
