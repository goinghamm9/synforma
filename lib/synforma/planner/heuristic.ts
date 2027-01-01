import type { DiscoveredState } from "../engine/explorer";
import { personEntries, personEntryFor, usableAnswer } from "../engine/judgment";
import { ground, keywordsOf } from "../interaction/grounding";
import { acronymsIn, collapseAcronyms, asItLooks, similarity, tokenize, unjoined, visible } from "../interaction/text";
import { generalizeRoute } from "../interaction/snapshot";
import { nodeId, upsertEdge, upsertNode } from "../graph/work-graph";
import type {
  Action,
  BarrierType,
  ExecutionMode,
  ParsedObjective,
  Requirement,
  SemanticAnchor,
  SemanticElement,
  ValueSource,
  Workflow,
  WorkflowStep,
} from "../types";
import type {
  AssistanceContent,
  ComposeAssistanceInput,
  DiagnoseInput,
  DiagnoseOutput,
  InferWorkflowInput,
  ParseObjectiveInput,
  Planner,
} from "./types";

/** Verbs that end a form. Row-level destructive controls ("Remove column 2", "Delete line") are commits but never the workflow's outcome. */
const TERMINAL_COMMIT_RE = /^(create|submit|save|issue|confirm|order|place|send|approve|publish|finish|complete|done|book|pay|apply|generate|add)\b/i;
const ROW_LEVEL_RE = /\b(line|row|column|item)\b\s*\d*$|^(remove|delete|clear|reset|wipe)\b/i;

/** The button that ends a form on this screen, if any: a terminal verb first, else any commit that is not a row-level control. */
export function terminalCommit(actions: SemanticElement[], parsed?: ParsedObjective): SemanticElement | undefined {
  const commits = actions.filter((a) => a.role === "button" && a.commit && !a.inDialog && !a.disabled);
  const destructiveObjective = parsed ? /\b(delete|remove|archive|cancel)\b/i.test(parsed.targetBehavior ?? parsed.title ?? "") : false;
  return (
    commits.find((a) => TERMINAL_COMMIT_RE.test(a.name) && !ROW_LEVEL_RE.test(a.name)) ??
    commits.find((a) => !ROW_LEVEL_RE.test(a.name)) ??
    (destructiveObjective ? commits[0] : undefined)
  );
}

/** Acknowledgement boxes a person must tick before a commit ("I confirm…", "I understand…", policy declarations). */
export const CONSENT_RE = /\b(confirm|understand|agree|acknowledg|policy|declar|certif|attest|not split|accept)/i;

/** The object a route names, singular, from the segment before ":id" ("/payments/:id" → "payment"). */
export function routeNoun(route: string): string | undefined {
  const parts = route.split("/").filter(Boolean);
  const i = parts.indexOf(":id");
  const seg = i > 0 ? parts[i - 1] : parts[parts.length - 1];
  if (!seg || seg.startsWith(":")) return undefined;
  const words = seg.replace(/[-_]+/g, " ").toLowerCase();
  return words.replace(/ies$/, "y").replace(/(s)es$/, "$1").replace(/([^s])s$/, "$1");
}

/**
 * HeuristicPlanner — deterministic reasoning without any LLM.
 *
 * It is deliberately transparent: lexical similarity with a small enterprise
 * synonym lexicon, structural rules over the discovered states, and explicit
 * rules for Guide / Assist / Act. When Synforma runs without an API key this
 * is what makes decisions, and the UI says so.
 */

const NEXT_RE = /^(next|continue|proceed)\b/i;
const DISMISS_RE = /^(i understand|got it|ok|okay|close|dismiss|acknowledge|continue|done)\b/i;
/**
 * The words that make something a person's judgment: an entry per act, in English and Spanish, with its endings and what it
 * stands for. This is a list and no more: an act it lacks is not seen. It only ever adds care, so an ending that merely
 * describes a thing counts too ("an approved template"): a needless question costs less than an agent's choice. Matched
 * against text without accents.
 * Left out on purpose: "certificate" and "agreement number", documents; "signed date" and "decision timeline", which say when
 * and not who; "revision", "preview", "refund" and "prefund", which are other words.
 */
export const JUDGMENT_WORDS = [
  "decid\\w*", // decide, decided, decider, decidido: who decides, in any order
  "decision(?:es|s)?(?:[- ]?(?:mak(?:ers?|ing)|own(?:ers?|ership)))?(?![- ](?:time(?:line|frame)?|dates?|references?)\\b)", // decision, decision maker, decision owner
  "go(?: or |[ /-]+)no[- ]?go|final say", // the same in other words
  "buyers?|comprador(?:es|as?)?", // who buys
  "stakeholders?", // who has a say
  "champion(?:s|ed|ing)?", // who speaks for it
  "(?:co|un)?sponsor\\w*|patrocin\\w*", // who stands behind it
  "(?:un)?budget\\w*|presupuest\\w*", // what may be spent
  "(?:co|un|under|over|de)?fund(?:s|ed|ing|ings|ers?)?", // what is paid for
  "(?:mis|pre)?judg\\w*|juzg\\w*", // judge, judgment, judgement: what somebody makes of it
  "(?:pre|re)?assess\\w*", // assess, assessed, assessment: how it is rated
  "(?:pre|re)?evalua\\w*", // evaluate, evaluation, evaluado: the same
  "ratings?|(?:rated|scored|graded) by", // how it was rated
  "(?:re|pre)?rev(?:ie|ei)w\\w*|revis(?:ad[oa]s?|ar|or(?:es|as?)?|ion (?:del? |legal|por )\\w*)", // review, reviewed, reviewer, revisor: who looked at it
  "(?:dis|pre|un)?ap+r+o+v\\w*|(?:des|pre)?apr(?:ob|ueb)\\w*", // approve, approval, approver, aprobado, aprueba: who allows it
  "(?:pre|re|un|de)?authori[sz]\\w*|(?:des|pre)?autori[sz]\\w*", // authorise, authorized, autorizado: who allows it
  "(?:appr|auth|rev|verif|conf)\\.? by", // the same, cut short
  "permi(?:ssion|so) (?:of|from|by|del?|por)|(?:permitted|allowed|granted|waived) by", // who lets it happen
  "(?:counter|co-?)?sign(?:s|ed|ing|ers?|ator(?:y|ies)|[- ]?offs?)?(?![- ](?:in|up|out|dates?|fees?)\\b|-on\\b)", // sign, signed by, signatory, sign off: who puts their name to it
  "(?<!\\bdates? of )signatures?(?! dates?\\b)|(?<!\\bfechas? de )firma(?:s|d[oa]s?|ntes?|r)?", // signature, firma, firmado por: the same
  "visto bueno|v\\.? ?o\\.? ?b\\.? ?o", // the same, in Spanish
  "(?:re|un)?endors\\w*|aval(?:ad[oa]s?|ar|es)?", // endorse, endorsement, avalado: who backs it
  "(?:dis|pre)?agree(?:s|d|ing)?|agreements?(?! (?:numbers?|no|ids?|codes?|references?|dates?|types?|names?)\\b)|(?:de )?acuerdo", // agree, agreed with: who goes along
  "(?:pre|un)?accept(?:s|ed|ing|ance|ers?)?|acept(?:a|ad[oa]s?|ar|acion)", // accept, accepted by, acceptance: who takes it
  "consent\\w*|conformidad", // consent: who let it happen to them
  "recom+end\\w*", // recommend, recommended by, recomendado: who would do it
  "(?:re|un|pre|dis)?confirm\\w*", // confirm, confirmed, confirmation: who says it is so
  "(?:re|un|pre)?verif(?!\\.)\\w*", // verify, verified, verification, verificado: who checked it
  "(?:re|un|in|pre)?valida[tdcr]\\w*", // validate, validation, validado: who checked it
  "(?:checked|audited|inspected|vetted|cleared|ratified) by|auditad[oa]s? por", // who checked it, in other words
  "(?:re|un|de)?certif(?:y|ying|ie[sd]|iers?|iable|ications?)|certificad[oa]s? por", // certify, certification: who vouches for it
  "(?:un)?attest\\w*", // attest, attested, attestation: who vouches for it
  "(?:in)?accura\\w*", // accurate, accuracy: whether it is right
  "(?:in)?correct(?:ly|ness)?", // correct: the same
  "(?:in)?appropriate\\w*|(?:un)?suitab\\w*", // appropriate, suitable: whether it fits
];
const JUDGMENT_RE = new RegExp(`(?<![\\p{L}\\p{N}])(?:${JUDGMENT_WORDS.join("|")})(?![\\p{L}\\p{N}])`, "iu");
/**
 * True when the wording names something only a person can know or decide. It is read as it is written and again with its
 * words apart ("managerApproval"). Pasted text can hold other dashes and spaces, joined letters, letters of another
 * alphabet that look the same, and characters nobody sees.
 */
export function needsJudgment(text: string): boolean {
  const seen = asItLooks(visible(text));
  return [seen, unjoined(seen)].some((t) => JUDGMENT_RE.test(t.normalize("NFD").replace(/\p{M}+/gu, "").replace(/\p{Pd}/gu, "-").replace(/[\s_]+/g, " ")));
}
const POPULATION_RE = /\b(account executives?|sales reps?|reps?|employees?|recruiters?|managers?|analysts?|agents?|team members?|users?|staff|engineers?|sellers?|support agents?|customer success managers?)\b/i;
const OBJECT_RE = /\b(?:create|creating|submit|submitting|open|log|file|register|record|complete|book|raise)\s+(?:an?\s+|the\s+)?(?:[\w-]+\s+){0,3}?(opportunity|opportunities|expense report|expense|ticket|case|lead|request|order|invoice|record|entry|account|contact|project|task|report|deal)\b/i;
const ENTRY_RE = /\bfrom\s+(?:an?\s+|the\s+)?(?:[\w-]+\s+){0,2}?(lead|prospect|inquiry|ticket|email|request|case|record)\b/i;

function sentences(text: string): string[] {
  return text
    .replace(/\r/g, "")
    .split(/(?<=[.!?])\s+|\n+/)
    .map((s) => s.trim())
    .filter(Boolean);
}

function capitalize(s: string): string {
  return s ? s[0].toUpperCase() + s.slice(1) : s;
}

function isoDate(daysAhead: number): string {
  const d = new Date();
  d.setDate(d.getDate() + daysAhead);
  return d.toISOString().slice(0, 10);
}

export function parseRequirements(text: string): Requirement[] {
  const items: string[] = [];
  const listRe = /^\s*(?:\(?\d+[.)]|[-•*])\s+(.+?)\s*$/gm;
  let m: RegExpExecArray | null;
  while ((m = listRe.exec(text))) items.push(m[1]);
  if (!items.length) {
    // Inline "(1) ... (2) ..." or sentences with obligation verbs.
    const inline = text.split(/\(\d+\)\s*/).slice(1).map((s) => s.replace(/[,;.]\s*$/, "").trim());
    if (inline.length) items.push(...inline);
    else {
      for (const s of sentences(text)) {
        if (/\b(must|need|needs|require|required|should|at least|record|confirm)\b/i.test(s) && !/\b(want|goal)\b/i.test(s)) items.push(s);
      }
    }
  }
  return items.map((raw, i) => {
    const text = raw.replace(/\s+/g, " ").trim();
    const paren = /\(([^)]+)\)/.exec(text);
    const quoted = Array.from(text.matchAll(/['"“‘]([^'"”’]+)['"”’]/g)).map((q) => q[1]);
    let acceptedValues: string[] | undefined;
    let rejectedValues: string[] | undefined;
    if (paren) {
      const inner = paren[1];
      const notMatch = /^not\s+(.+)$/i.exec(inner);
      if (notMatch) rejectedValues = notMatch[1].split(/\s*(?:,|or)\s*/i).map((v) => v.trim()).filter(Boolean);
      else if (/\bor\b|,/.test(inner)) acceptedValues = inner.split(/\s*(?:,|or)\s*/i).map((v) => v.trim()).filter(Boolean);
    }
    if (quoted.length) acceptedValues = [...(acceptedValues ?? []), ...quoted];
    const within = /within\s+(\d+)\s+days?/i.exec(text);
    const atLeast = /at least\s+(\d+)\s+days?/i.exec(text);
    const atMost = /(\d+)\s+days?\s+or\s+(?:less|fewer)/i.exec(text) ?? /(?:at most|no more than|up to|a maximum of|maximum)\s+(\d+)\s+days?/i.exec(text);
    const fieldHint = text.replace(/\([^)]*\)/g, "").replace(/\b(a|an|the|named|at least one|recorded|scheduled|set|must|be|is|has|have|or|of)\b/gi, " ").replace(/\s+/g, " ").trim();
    // A constraint is phrased as a prohibition. A list item that names something to create ("A policy that allows …")
    // is a field requirement even when the artifact is called a policy.
    const kind: Requirement["kind"] = /\b(without|never|must not|do not|don't|restricted|confidential|prohibited|not allowed)\b/i.test(text) ? "policy" : /\b(adoption|% |percent|sustained)\b/i.test(text) ? "outcome" : "field";
    return {
      id: `r${i + 1}`,
      text,
      kind,
      keywords: keywordsOf(text),
      judgment: needsJudgment(text),
      expectation: {
        fieldHint: fieldHint || text,
        acceptedValues,
        rejectedValues,
        withinDays: within ? Number(within[1]) : undefined,
        atLeastDays: atLeast ? Number(atLeast[1]) : undefined,
        atMostDays: atMost ? Number(atMost[1]) : undefined,
      },
    };
  });
}

/** Split a context key or a label into lowercase word tokens ("customerNote" → ["customer", "note"]). */
function wordTokens(text: string): string[] {
  return text
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((t) => t.length >= 2 && !/^(the|a|an|to|of|for|and|or|in|on|at|by)$/.test(t));
}

/**
 * The work-context value that belongs to a field, by meaning rather than by an
 * exact key: every token of the context key must appear in the field's name or
 * in the requirement's hint ("customerNote" ↔ "Note to customer",
 * "deliveryDate" ↔ "Requested delivery date"). Ties go to the key that
 * explains more of the name. `entryUrl` never fills a field.
 */
export function contextValueFor(context: Record<string, string>, hints: (string | undefined)[]): string | undefined {
  const key = contextKeyFor(context, hints);
  return key === undefined ? undefined : context[key];
}

function contextKeyFor(context: Record<string, string>, hints: (string | undefined)[]): string | undefined {
  const nameTokens = new Set(hints.filter((h): h is string => Boolean(h)).flatMap(wordTokens));
  if (!nameTokens.size) return undefined;
  let best: { key: string; matched: number; score: number } | null = null;
  for (const [key, value] of Object.entries(context)) {
    if (!value || key === "entryUrl" || key.includes(":")) continue;
    const keyTokens = wordTokens(key);
    if (!keyTokens.length) continue;
    const matched = keyTokens.filter((t) => nameTokens.has(t) || [...nameTokens].some((n) => n.startsWith(t) || t.startsWith(n))).length;
    const score = matched / keyTokens.length;
    if (score < 0.6) continue;
    if (!best || score > best.score || (score === best.score && matched > best.matched)) best = { key, matched, score };
  }
  return best?.key;
}

export class HeuristicPlanner implements Planner {
  readonly kind = "heuristic" as const;

  async parseObjective({ objectiveText, appName }: ParseObjectiveInput): Promise<ParsedObjective> {
    const text = objectiveText.trim();
    const sents = sentences(text);
    // An outcome is measured after the runs, not entered in one; a judgment in it is a person's all the same.
    const requirements = parseRequirements(text).filter((r) => r.kind !== "outcome" || r.judgment);
    const popMatch = POPULATION_RE.exec(text);
    const population = popMatch ? capitalize(popMatch[1].toLowerCase()) : "Employees";
    const objMatch = OBJECT_RE.exec(text);
    const objectHint = objMatch ? objMatch[1].toLowerCase().replace(/ies$/, "y") : "";
    const entryMatch = ENTRY_RE.exec(text);
    const entryHint = entryMatch ? entryMatch[1].toLowerCase() : "";
    const behaviorSentence = sents.find((s) => OBJECT_RE.test(s)) ?? sents[0] ?? text;
    const targetBehavior = behaviorSentence
      .replace(/^(i|we)\s+(want|need|would like)\s+(our\s+)?[\w\s]*?\bto\s+/i, "")
      .replace(/\s+in this system\b/i, ` in ${appName}`)
      .trim();
    const verb = /\b(create|submit|open|log|file|register|record|complete|book|raise)\b/i.exec(behaviorSentence)?.[1]?.toLowerCase() ?? "complete";
    const title = objectHint ? `${capitalize(verb)} a qualified ${objectHint}` : "Adoption program";
    const policyConstraints = sents.filter((s) => /\b(without|never|must not|do not|restricted|confidential|policy|approved tools?)\b/i.test(s) && !requirements.some((r) => r.text === s));
    const success =
      sents.find((s) => /\b(\d+\s*%|sustained|adoption|success)\b/i.test(s)) ??
      `Every run ends with a ${objectHint || "record"} that satisfies all ${requirements.length} requirements.`;
    return {
      title,
      population,
      targetBehavior: capitalize(targetBehavior),
      requirements,
      policyConstraints,
      successDefinition: success,
      objectHints: objectHint ? [objectHint] : [],
      entryHints: entryHint ? [entryHint] : [],
      confidence: requirements.length ? 0.7 : 0.4,
    };
  }

  async inferWorkflow({ parsed, states, graph, startUrl }: InferWorkflowInput): Promise<Workflow> {
    const requirements = parsed.requirements.filter((r) => r.kind === "field");
    const objectHint = parsed.objectHints[0] ?? "";
    /** Of every kind: a field that asks for one of these is bound to it. */
    const judgments = parsed.requirements.filter((r) => r.judgment);

    // 1. Candidate form chains: states sharing a route, ordered by depth via parent links.
    const byRoute = new Map<string, DiscoveredState[]>();
    const routesWithFields = new Set(states.filter((s) => s.page.fields.length).map((s) => s.route));
    for (const s of states) {
      if (!routesWithFields.has(s.route)) continue;
      const list = byRoute.get(s.route) ?? [];
      list.push(s);
      byRoute.set(s.route, list);
    }
    let best: { route: string; chain: DiscoveredState[]; score: number; mapping: Map<string, { state: DiscoveredState; field: SemanticElement; score: number }> } | null = null;
    for (const [route, list] of byRoute) {
      const chain = orderChain(list);
      const formStates = chain.filter((s) => !s.page.dialogs.length);
      if (!formStates.length) continue;
      const mapping = new Map<string, { state: DiscoveredState; field: SemanticElement; score: number }>();
      let score = 0;
      for (const r of requirements) {
        let top: { state: DiscoveredState; field: SemanticElement; score: number } | null = null;
        for (const s of formStates) {
          for (const f of s.page.fields) {
            const sc = requirementFieldScore(r, f);
            if (!top || sc > top.score) top = { state: s, field: f, score: sc };
          }
        }
        if (top && top.score >= 0.3) {
          mapping.set(r.id, top);
          score += top.score;
        }
      }
      if (objectHint && (route.includes(objectHint) || formStates.some((s) => similarity(s.page.heading, objectHint) > 0.3))) score += 1;
      if (formStates.some((s) => s.page.actions.some((a) => a.commit))) score += 0.5;
      if (!best || score > best.score) best = { route, chain, score, mapping };
    }
    if (!best || best.mapping.size === 0) {
      return { id: `wf_${Date.now().toString(36)}`, title: parsed.title, startUrl, steps: [], successCriteria: requirements.map((r) => r.text), confidence: 0.2 };
    }

    const chain = best.chain;
    const formStates = chain.filter((s) => !s.page.dialogs.length);
    const first = formStates[0];
    const steps: WorkflowStep[] = [];
    let index = 0;
    const mkId = () => `s${++index}`;

    // 2. Entry steps from the human path to the first form state.
    const ancestors = ancestorsOf(first, states); // root … parent
    const entryRoute = ancestors.length ? ancestors[ancestors.length - 1] : undefined;
    if (entryRoute) {
      const entryIsRecord = entryRoute.route.includes(":id");
      const recordNoun = parsed.entryHints[0] ?? (entryIsRecord ? routeNoun(entryRoute.route) : undefined);
      // A record page often has a value for a heading ("$120.00", "INV-7007"); name the step after the record type instead.
      const headingIsValue = !entryRoute.page.heading || /^[$€£¥]?\s?[\d.,]+/.test(entryRoute.page.heading) || /^[A-Z]{1,5}-\d+/.test(entryRoute.page.heading);
      const openLabel = entryIsRecord ? `Open the ${recordNoun ?? "entry"} record` : `Open ${headingIsValue ? entryRoute.route : entryRoute.page.heading}`;
      const navActions: Action[] = [{ kind: "navigate", url: entryRoute.url, label: openLabel }];
      steps.push({
        id: mkId(),
        index: steps.length,
        title: recordNoun ? `Open the ${recordNoun} record` : !entryIsRecord ? `Open ${headingIsValue ? "the start page" : entryRoute.page.heading}` : headingIsValue ? `Open the record (${entryRoute.route})` : `Open the ${entryRoute.page.heading}`,
        description: `Navigate to ${entryRoute.route}.`,
        screenId: entryRoute.screenNodeId,
        route: entryRoute.route,
        actions: navActions,
        requirementIds: [],
        mode: "act",
        modeRationale: "Navigation carries no judgment; Synforma can perform it or the person can.",
        commit: false,
        judgment: false,
        anchor: { routePattern: entryRoute.route, heading: entryRoute.page.heading },
        expected: `${entryRoute.page.heading || "The record"} is open.`,
      });
      const via = first.path.slice(entryRoute.path.length).map((a) => (a.kind === "click" ? { ...a, targetCommit: false } : a));
      if (via.length) {
        steps.push({
          id: mkId(),
          index: steps.length,
          title: `Start the ${objectHint || "form"} from the ${parsed.entryHints[0] ?? "record"}`,
          description: via.map((a) => a.label).join(", then "),
          screenId: entryRoute.screenNodeId,
          route: entryRoute.route,
          actions: via,
          requirementIds: [],
          mode: "act",
          modeRationale: "Opening the form is mechanical. In Guide mode the person is shown where it is.",
          commit: false,
          judgment: false,
          anchor: { routePattern: entryRoute.route, elementName: via[0]?.targetName, role: via[0]?.targetRole },
          expected: `${first.page.heading} opens.`,
        });
      }
    } else {
      steps.push({
        id: mkId(),
        index: steps.length,
        title: `Open ${first.page.heading || first.route}`,
        actions: [{ kind: "navigate", url: first.url, label: `Open ${first.page.heading || first.route}` }],
        requirementIds: [],
        mode: "act",
        modeRationale: "Navigation carries no judgment.",
        commit: false,
        judgment: false,
        anchor: { routePattern: first.route, heading: first.page.heading },
        route: first.route,
        screenId: first.screenNodeId,
      });
    }

    // 3. One step per form state.
    for (let i = 0; i < formStates.length; i++) {
      const s = formStates[i];
      const stepHeading = s.page.fields[0]?.path.find((p) => /step \d/i.test(p)) ?? s.page.headings.find((h) => /step \d/i.test(h)) ?? s.page.fields[0]?.region;
      // Anchor on the section heading (h2) rather than the page heading (h1): the page heading matches every wizard screen.
      const sectionHeading = s.page.headings.find((h) => h && h !== s.page.heading);
      const anchorHeading = stepHeading ?? sectionHeading ?? s.page.heading;
      const reqsHere = requirements.filter((r) => best!.mapping.get(r.id)?.state.id === s.id);
      const actions: Action[] = [];
      const reveals: string[] = [];
      /** The requirement a switch or a box that shows other fields is mapped to. */
      const mappedTo = (key: string) => reqsHere.find((r) => best!.mapping.get(r.id)?.field.key === key);
      const reveal = (name: string) => {
        const action = revealAction(s, name, mappedTo);
        if (!actions.some((a) => a.kind === "check" && a.target === action.target && a.value === action.value)) actions.push(action);
      };
      const revealedByName = (key: string) => Object.entries(s.revealed).find(([, keys]) => keys.includes(key))?.[0];
      // Required fields not tied to a requirement still need values to advance.
      const judgedHere = new Set<Requirement>(reqsHere.filter((r) => r.judgment));
      const requiredFields = s.page.fields.filter((f) => f.required && !reqsHere.some((r) => best!.mapping.get(r.id)?.field.key === f.key));
      for (const f of requiredFields) {
        const rev = revealedByName(f.key);
        if (rev && !reveals.includes(rev)) {
          reveals.push(rev);
          reveal(rev);
        }
        // Every field that answers a judgment requirement is bound to it, not only the one the requirement is mapped to.
        const judged = judgmentAnsweredBy(judgments, f)[0];
        if (judged) judgedHere.add(judged);
        actions.push(judged ? fillAction(f, `{{req:${judged.id}}}`, `${f.name} ← requirement ${judged.id.replace("r", "")}`) : isStatement(f) ? fillAction(f, "true", `Confirm "${f.name}"`) : fillAction(f, `{{field:${f.key}}}`, `Fill ${f.name}`));
      }
      for (const r of reqsHere) {
        const m = best.mapping.get(r.id)!;
        const rev = revealedByName(m.field.key);
        if (rev && !reveals.includes(rev)) {
          reveals.push(rev);
          reveal(rev);
        }
        if (!actions.some((a) => a.target === m.field.key && a.value === `{{req:${r.id}}}`)) actions.push({ ...fillAction(m.field, `{{req:${r.id}}}`, `${m.field.name} ← requirement ${r.id.replace("r", "")}`) });
        // A requirement with a date expectation mapped to a non-date field: fill the companion date field too.
        if (r.expectation?.withinDays && !/date/i.test(m.field.name) && m.field.inputType !== "date") {
          const companion = s.page.fields.find((f) => f.key !== m.field.key && /date/i.test(f.name) && similarity(f.name.replace(/date/i, ""), m.field.name) > 0.6);
          if (companion) {
            const crev = revealedByName(companion.key);
            if (crev && !reveals.includes(crev)) {
              reveals.push(crev);
              reveal(crev);
            }
            actions.push({ ...fillAction(companion, `{{req:${r.id}:date}}`, `${companion.name} ← requirement ${r.id.replace("r", "")} (date)`) });
            upsertEdge(graph, nodeId("field", s.route, companion.key), nodeId("requirement", r.id), "fulfills", "date", m.score);
          }
        }
        // Graph: field fulfills requirement.
        const reqNode = nodeId("requirement", r.id);
        upsertNode(graph, { id: reqNode, type: "requirement", label: r.text, status: "confirmed", confidence: 1, data: { kind: r.kind, judgment: r.judgment } });
        upsertEdge(graph, nodeId("field", s.route, m.field.key), reqNode, "fulfills", `${Math.round(m.score * 100)}%`, m.score);
      }
      // A choice the objective names outright ("authenticated users", "Office equipment"): set the select that offers it,
      // even when the requirement was mapped to another field on this screen.
      for (const f of s.page.fields) {
        if ((f.role !== "combobox" && f.role !== "radio") || !f.options?.length) continue;
        if (actions.some((a) => a.target === f.key)) continue;
        for (const r of [...requirements, ...judgments.filter((j) => !requirements.includes(j))]) {
          const opt = f.options.find((o) => o.length >= 4 && !/^(select|choose|--)/i.test(o) && new RegExp(`\\b${o.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`, "i").test(r.text));
          if (opt) {
            const rev = revealedByName(f.key);
            if (rev && !reveals.includes(rev)) {
              reveals.push(rev);
              reveal(rev);
            }
            if (r.judgment) judgedHere.add(r);
            actions.push(r.judgment ? fillAction(f, `{{req:${r.id}}}`, `${f.name} ← requirement ${r.id.replace("r", "")}`) : fillAction(f, opt, `${f.name} ← requirement ${r.id.replace("r", "")} (${opt})`));
            upsertEdge(graph, nodeId("field", s.route, f.key), nodeId("requirement", r.id), "fulfills", r.judgment ? "named" : opt, 0.6);
            break;
          }
        }
      }
      const nextBtn = s.page.actions.find((a) => a.role === "button" && NEXT_RE.test(a.name) && !a.commit);
      const commitBtn = terminalCommit(s.page.actions, parsed);
      const dialogChild =
        chain.find((c) => c.page.dialogs.length && (c.parentId === s.id || c.id === s.parentId)) ??
        states.find((c) => c.page.dialogs.length && (c.parentId === s.id || c.id === s.parentId));
      // The last form state is the one that ends the form: a terminal commit and no way forward.
      const isLast = i === formStates.length - 1 || (Boolean(commitBtn) && !nextBtn);
      if (nextBtn && !isLast) actions.push({ kind: "click", target: nextBtn.key, targetName: nextBtn.name, targetRole: "button", targetCommit: false, targetRegion: nextBtn.region, label: `Click ${nextBtn.name}` });

      const judgment = judgedHere.size > 0;
      const judgedIds = parsed.requirements.filter((r) => judgedHere.has(r)).map((r) => r.id.replace("r", ""));
      const mode: ExecutionMode = judgment ? "guide" : reqsHere.length || requiredFields.length ? "assist" : "act";
      const modeRationale = judgment
        ? `Requirement${judgedIds.length > 1 ? "s" : ""} ${judgedIds.join(", ")} need${judgedIds.length > 1 ? "" : "s"} human knowledge (who decides, what is funded). Synforma guides and never guesses.`
        : reqsHere.length || requiredFields.length
          ? "Values can be derived from the record and defaults; the person reviews before moving on."
          : "No judgment content: Synforma can perform this step outright.";

      if (!isLast || !commitBtn) {
        steps.push({
          id: mkId(),
          index: steps.length,
          title: stepHeading ? stepHeading.replace(/^step \d+ of \d+\s*[·:-]?\s*/i, "") || stepHeading : s.page.heading,
          description: reqsHere.length ? `Satisfies requirement${reqsHere.length > 1 ? "s" : ""} ${reqsHere.map((r) => r.id.replace("r", "")).join(", ")}.` : "Required fields only.",
          screenId: s.screenNodeId,
          route: s.route,
          actions,
          requirementIds: reqsHere.map((r) => r.id),
          mode,
          modeRationale,
          commit: false,
          judgment,
          anchor: { routePattern: s.route, heading: anchorHeading, elementName: reqsHere[0] ? best.mapping.get(reqsHere[0].id)!.field.name : requiredFields[0]?.name, role: reqsHere[0] ? best.mapping.get(reqsHere[0].id)!.field.role : requiredFields[0]?.role },
          expected: nextBtn ? `${nextBtn.name} leads to the next step.` : undefined,
          reveals,
        });
      }
      if (isLast && commitBtn) {
        const finalActions: Action[] = [...actions];
        // Consent gates: unchecked acknowledgement boxes on the commit screen are part of the workflow.
        for (const cb of s.page.fields.filter((f) => f.role === "checkbox" && !f.checked && CONSENT_RE.test(f.name))) {
          const judged = judgmentAnsweredBy(judgments, cb)[0];
          if (finalActions.some((a) => a.target === cb.key)) continue;
          finalActions.push({ kind: "check", target: cb.key, targetName: cb.name, targetRole: "checkbox", value: judged ? `{{req:${judged.id}}}` : "true", label: judged ? `${cb.name} ← requirement ${judged.id.replace("r", "")}` : `Confirm "${cb.name}"` });
        }
        if (dialogChild) {
          const dismiss = dialogChild.page.actions.find((a) => a.inDialog && a.role === "button" && !a.commit && DISMISS_RE.test(a.name)) ?? dialogChild.page.actions.find((a) => a.inDialog && a.role === "button" && !a.commit);
          if (dismiss) finalActions.push({ kind: "click", target: dismiss.key, targetName: dismiss.name, targetRole: "button", label: `Acknowledge "${dialogChild.page.dialogs[0]}"` });
        }
        finalActions.push({ kind: "click", target: commitBtn.key, targetName: commitBtn.name, targetRole: "button", targetCommit: true, targetRegion: commitBtn.region, label: `Click ${commitBtn.name}` });
        steps.push({
          id: mkId(),
          index: steps.length,
          title: stepHeading ? stepHeading.replace(/^step \d+ of \d+\s*[·:-]?\s*/i, "") || "Review and create" : "Review and create",
          description: `Review the values${dialogChild ? `, acknowledge "${dialogChild.page.dialogs[0]}"` : ""} and ${commitBtn.name.toLowerCase()}.`,
          screenId: s.screenNodeId,
          route: s.route,
          actions: finalActions,
          requirementIds: reqsHere.map((r) => r.id),
          // A field that is a person's makes the step one to guide, whatever else the step does.
          mode: judgment ? mode : "act",
          modeRationale: judgment ? `${modeRationale} The commit itself is approval-gated and audited.` : "The commit only confirms values already decided; it is approval-gated and audited.",
          commit: true,
          judgment,
          anchor: { routePattern: s.route, heading: anchorHeading, elementName: commitBtn.name, role: "button", dialogTitle: dialogChild?.page.dialogs[0] },
          expected: `A new ${objectHint || "record"} exists.`,
          reveals,
        });
      }
    }

    // 4. Outcome screen: detail page of the object with definitions.
    const outcome = states.find((s) => s.route.includes(":id") && s.page.definitions.length >= 3 && (!objectHint || s.route.includes(objectHint) || s.route.includes(objectHint.replace(/y$/, "ie"))));

    const wf: Workflow = {
      id: `wf_${Date.now().toString(36)}`,
      title: parsed.title,
      startUrl,
      steps,
      successCriteria: requirements.map((r) => r.text),
      outcomeRoutePattern: outcome?.route,
      confidence: Math.min(0.95, 0.4 + (best.mapping.size / Math.max(1, requirements.length)) * 0.5),
    };

    // Graph: workflow and steps.
    const wfNode = nodeId("workflow", wf.id);
    upsertNode(graph, { id: wfNode, type: "workflow", label: wf.title, status: "hypothesis", confidence: wf.confidence, data: { steps: steps.length } });
    for (const st of steps) {
      const stNode = nodeId("step", wf.id, st.id);
      upsertNode(graph, { id: stNode, type: "step", label: `${st.index + 1}. ${st.title}`, description: st.modeRationale, status: "hypothesis", confidence: wf.confidence, data: { mode: st.mode, commit: st.commit, judgment: st.judgment } });
      upsertEdge(graph, wfNode, stNode, "contains");
      if (st.screenId) upsertEdge(graph, stNode, st.screenId, "targets");
      for (const rid of st.requirementIds) upsertEdge(graph, stNode, nodeId("requirement", rid), "requires");
    }
    return wf;
  }

  async diagnose({ step, signals }: DiagnoseInput): Promise<DiagnoseOutput> {
    const counts: Record<string, number> = {};
    for (const s of signals) counts[s.type] = (counts[s.type] ?? 0) + 1;
    const evidence: string[] = [];
    const scores: Record<BarrierType, number> = {
      capability_knowledge: 0.1,
      capability_skill: 0.05,
      opportunity_visibility: 0.05,
      opportunity_friction: 0.05,
      motivation_uncertainty: 0.05,
      motivation_value: 0.02,
    };
    if (counts.validation_error) {
      scores.capability_skill += 0.5 * Math.min(2, counts.validation_error);
      evidence.push(`${counts.validation_error} validation error${counts.validation_error > 1 ? "s" : ""} on this step`);
    }
    if (counts.hesitation) {
      const hidden = (step.reveals?.length ?? 0) > 0;
      if (hidden) {
        scores.opportunity_visibility += 0.55 * Math.min(2, counts.hesitation);
        evidence.push(`hesitation on a step whose fields are behind "${step.reveals![0]}"`);
      } else if (step.judgment) {
        scores.motivation_uncertainty += 0.5 * Math.min(2, counts.hesitation);
        evidence.push("hesitation on a step that needs a judgment call");
      } else {
        scores.capability_knowledge += 0.4 * Math.min(2, counts.hesitation);
        evidence.push("hesitation without errors");
      }
    }
    if (counts.backtrack) {
      scores.capability_knowledge += 0.35 * Math.min(2, counts.backtrack);
      evidence.push(`${counts.backtrack} backtrack${counts.backtrack > 1 ? "s" : ""} to an earlier step`);
    }
    if (counts.wrong_screen) {
      scores.opportunity_visibility += 0.4;
      evidence.push("navigated to a screen outside the workflow");
    }
    if (counts.abandon) {
      if (step.commit) {
        scores.motivation_uncertainty += 0.45;
        evidence.push("abandoned at the commit step");
      } else {
        scores.opportunity_friction += 0.3;
        evidence.push("abandoned mid-step");
      }
    }
    const ranked = (Object.entries(scores) as [BarrierType, number][]).sort((a, b) => b[1] - a[1]);
    const total = ranked.reduce((acc, [, v]) => acc + v, 0) || 1;
    const [barrier, top] = ranked[0];
    return {
      stepId: step.id,
      barrier,
      confidence: Math.min(0.9, top / total + 0.15),
      evidence: evidence.length ? evidence : ["insufficient signals; default prior"],
      alternatives: ranked.slice(1, 3).map(([b, v]) => ({ barrier: b, confidence: Math.max(0.05, v / total) })),
    };
  }

  async composeAssistance({ step, requirements, hypothesis, technique, policyConstraints }: ComposeAssistanceInput): Promise<AssistanceContent> {
    const reqs = requirements.filter((r) => step.requirementIds.includes(r.id));
    const reqList = reqs.map((r) => `${r.id.replace("r", "")}. ${r.text}`).join(" · ");
    const anchor: SemanticAnchor = { ...step.anchor };
    const hiddenBehind = step.reveals?.[0];
    const fieldAction = step.actions.find((a) => (a.kind === "type" || a.kind === "select" || a.kind === "check") && a.value?.startsWith("{{req:"));
    let title = step.title;
    let body = "";
    let offerAssist = !step.judgment;
    switch (technique.id) {
      case "clarify_consequence": {
        const commitName = step.actions.filter((a) => a.kind === "click").slice(-1)[0]?.targetName ?? step.anchor.elementName ?? "this action";
        anchor.elementName = commitName;
        anchor.role = "button";
        title = step.commit ? `What "${commitName}" does` : "What happens next";
        body = step.commit
          ? `"${commitName}" saves the record in ${step.anchor.heading ? "this system" : "the application"} only. Nothing is sent to the customer or outside the organization.`
          : `Continuing only moves to the next step; nothing is saved until the final ${commitName}.`;
        offerAssist = false;
        break;
      }
      case "recommend_redesign":
        title = "Noted for the process owners";
        body = hiddenBehind ? `Required fields sit behind "${hiddenBehind}". Synforma will recommend surfacing them by default.` : "This step imposes avoidable effort. Synforma will recommend a change to the process owners.";
        offerAssist = !step.judgment;
        break;
      case "contextual_pointer":
        if (hiddenBehind) {
          anchor.elementName = hiddenBehind;
          anchor.role = "button";
          title = `Some of this is under "${hiddenBehind}"`;
          body = `Expand "${hiddenBehind}" to reach the remaining fields for this step${reqs.length ? ` (${reqs.map((r) => r.id.replace("r", "")).join(", ")})` : ""}.`;
        } else {
          anchor.elementName = fieldAction?.targetName ?? step.anchor.elementName;
          title = `Next: ${fieldAction?.targetName ?? step.title}`;
          body = `The highlighted control is where this step happens.${reqs.length ? ` It satisfies requirement ${reqs[0].id.replace("r", "")}.` : ""}`;
        }
        break;
      case "inline_explanation":
        title = reqs.length ? `Why this step matters` : step.title;
        body = reqs.length ? `Your objective requires: ${reqList}. Records missing these are not considered qualified.` : step.description ?? "This step is part of the required workflow.";
        break;
      case "format_example":
        title = "Expected format";
        body = fieldAction && /date/i.test(fieldAction.targetName ?? "") ? `Enter the date as YYYY-MM-DD, for example ${isoDate(7)}.` : `Enter the value exactly as the field expects; the error message names the format.`;
        anchor.elementName = fieldAction?.targetName ?? anchor.elementName;
        offerAssist = true;
        break;
      case "policy_clarification": {
        const policy = policyConstraints[0];
        const accepted = reqs.find((r) => r.expectation?.acceptedValues?.length);
        title = "What counts here";
        body = accepted
          ? `Requirement ${accepted.id.replace("r", "")}: ${accepted.text}. Accepted: ${accepted.expectation!.acceptedValues!.join(", ")}.`
          : policy
            ? `Policy: ${policy}`
            : `Requirements for this step: ${reqList || "none beyond the form's own validation"}.`;
        offerAssist = false;
        break;
      }
      case "if_then_cue":
        title = "When you get here";
        body = `When ${step.anchor.heading ?? "this step"} opens, ${reqs.length ? `complete requirement${reqs.length > 1 ? "s" : ""} ${reqs.map((r) => r.id.replace("r", "")).join(", ")}` : "finish the step"} before moving on.`;
        break;
      case "requirement_checklist":
        title = "Requirements on this step";
        body = reqs.length ? reqs.map((r) => `${r.id.replace("r", "")}. ${r.text}`).join("\n") : "No objective requirements here — only the form's own required fields.";
        break;
      case "prefill_assist":
        title = "Synforma can prepare this";
        body = `The derivable values for this step can be filled from the record and defaults. ${step.judgment ? "Fields that need your judgment stay empty for you." : "Review before continuing."}`;
        offerAssist = true;
        break;
      case "act_on_behalf":
        title = "Synforma can do this step";
        body = `This step has no judgment content. Synforma can perform it; ${step.commit ? "the commit will ask for your approval." : "nothing is committed."}`;
        offerAssist = true;
        break;
      case "graded_first_run":
        title = "One step at a time";
        body = `Finish ${step.title.toLowerCase()} and Synforma will point out the next requirement as you go.`;
        break;
      default:
        title = step.title;
        body = step.description ?? "";
    }
    return {
      title,
      body,
      anchor,
      offerAssist,
      source: reqs.length ? `Objective requirement${reqs.length > 1 ? "s" : ""} ${reqs.map((r) => r.id.replace("r", "")).join(", ")}` : hypothesis.evidence[0],
    };
  }
}

// ─────────────── helpers ───────────────

export function requirementFieldScore(r: Requirement, f: SemanticElement): number {
  // An acknowledgement box ("I understand …") repeats the policy's words but holds no data: it is a gate, not the requirement's field.
  return scoreField(r, f, (f.role === "checkbox" || f.role === "switch") && CONSENT_RE.test(f.name) && /^(i |we )/i.test(f.name) ? 0.3 : 1);
}

function scoreField(r: Requirement, f: SemanticElement, weight: number): number {
  const hint = r.expectation?.fieldHint ?? r.text;
  const fieldText = [f.name, f.description ?? ""].join(" ");
  let s = similarity(hint, f.name) * 0.7 + similarity(hint, fieldText) * 0.2;
  const opts = f.options ?? [];
  if (opts.length) {
    const optText = opts.join(" ");
    const accepted = r.expectation?.acceptedValues ?? [];
    if (accepted.some((v) => opts.some((o) => o.toLowerCase() === v.toLowerCase()))) s += 0.35;
    else s += 0.15 * similarity(hint, optText);
    const rejected = r.expectation?.rejectedValues ?? [];
    if (rejected.some((v) => opts.some((o) => o.toLowerCase() === v.toLowerCase()))) s += 0.15;
  }
  if (f.role === "checkbox" && r.expectation?.acceptedValues?.some((v) => similarity(v, f.name) > 0.8)) s += 0.5;
  if (f.role === "checkbox" && f.description) s += 0.4 * similarity(hint, f.description);
  s *= weight;
  // "… enabled" / "… switched on" names a toggle.
  if (f.role === "switch" && /\b(enabled|switched on|turned on|on from the start|activated)\b/i.test(r.text)) s += 0.25;
  // Token overlap between requirement keywords and field tokens.
  const kw = new Set(r.keywords);
  const ft = tokenize(fieldText);
  const hits = ft.filter((t) => kw.has(t)).length;
  if (hits) s += Math.min(0.3, hits * 0.15);
  return Math.min(1, s);
}

/** From here on a field asks for what a judgment requirement asks for: one of two words in common is enough. */
const ANSWERS = 0.5;
/** The same for a field whose name has the word that makes the requirement a judgment. */
const WITH_JUDGMENT_WORD = 0.45;

const PREPOSITION_RE = /\s(of|to|for|from|in|on|with|by|at|about|under|per|within)\s/i;
/** What belongs to a person or a decision without being it. */
const SIDE_RE = /\b(role|e-?mail|phone|date|code|id|notes?|comments?|address|title|department|number|language|preference)$/i;

/** The words in front of the first preposition: what a name is about, without what qualifies it. */
const leadOf = (name: string) => name.split(PREPOSITION_RE)[0].trim();

/** What a requirement is about ("A description recorded for the table" → "description"). */
function subjectOf(r: Requirement): string {
  const text = leadOf(` ${r.text.replace(/\([^)]*\)/g, " ").replace(/^\s*(at least one|an?|the)\s+/i, "")} `);
  const words = text.split(/\s+/).filter(Boolean);
  // "recorded", "confirmed", "explaining" end the subject, unless they open it ("connected knowledge source").
  const end = words.findIndex((w, i) => i > 0 && (/(ed|ing|,)$|^(not|that|which|who|or)$/i.test(w) && !/^funding$/i.test(w)));
  return (end < 0 ? words : words.slice(0, end)).join(" ");
}

/** British spellings and the nouns of the judgment words, as tokens compare them: "centre" is "center", "approval" is "approved". */
const ONE_FORM: [RegExp, string][] = [
  [/\b(cent|theat|met|lit|fib)re(s?)\b/gi, "$1er$2"],
  [/\b(col|fav|lab|hon|behavi|neighb)our(s?)\b/gi, "$1or$2"],
  [/\b(\p{L}{3,})is(ed?|ing|ation|ations)\b/giu, "$1iz$2"],
  [/\bapprov(?:e|es|al|als)\b/gi, "approved"],
  [/\bconfirm(?:|s|ation|ations)\b/gi, "confirmed"],
  [/\bverif(?:y|ies|ication|ications)\b/gi, "verified"],
  [/\bassess(?:|es|ment|ments)\b/gi, "assessed"],
];
const termsOf = (text: string) => tokenize(ONE_FORM.reduce((t, [from, to]) => t.replace(from, to), text));

/** The words of a requirement that make it a judgment: those of its subject, else those of its whole text. */
function judgmentWords(r: Requirement): Set<string> {
  const from = (text: string) => termsOf(text.split(/[\s,;]+/).filter(needsJudgment).join(" "));
  const own = from(subjectOf(r));
  return new Set(own.length ? own : from(r.text.replace(/\([^)]*\)/g, " ")));
}

const isBox = (f: SemanticElement) => f.role === "checkbox" || f.role === "switch";
/** The sections around a field, from the outermost: without what stands over every field of the screen. */
export const sectionsOf = (f: SemanticElement): string[] => f.under ?? [...(f.path ?? []), ...(f.region ? [f.region] : [])];
/** What a field stands under directly: the group the form puts it in, and its section. */
const standsUnder = (f: SemanticElement): string[] => [f.group, sectionsOf(f).includes(f.region ?? "") ? f.region : undefined].filter((x): x is string => Boolean(x) && !f.name.toLowerCase().includes(x!.toLowerCase()));
/** The same with every group and section around those. Only what asks for care reads this far: it never lets a value in. */
const standsWithin = (f: SemanticElement): string[] => Array.from(new Set([...standsUnder(f), ...(f.outerGroups ?? []), ...sectionsOf(f)]));

/** How far a field asks for what a requirement asks for: by its name alone, with its help text or with what it stands under. Each can add evidence, none removes it. */
function answerScore(r: Requirement, f: SemanticElement): number {
  // The lexicon has the word "name" for "contact", and nearly every form has a field called so.
  const plain = (name: string) => (/\bname\b/i.test(r.expectation?.fieldHint ?? r.text) ? name : name.replace(/\bname\b/gi, " ").trim());
  const of = (name: string) => {
    const score = Math.max(scoreField(r, { ...f, name: plain(name) }, 1), scoreField(r, { ...f, name: plain(name), description: undefined }, 1));
    // "Funding stage" as a text field has no choices to speak for it, but it has the word that makes the requirement a judgment.
    const says = score >= WITH_JUDGMENT_WORD && !SIDE_RE.test(name) && termsOf(name).some((t) => judgmentWords(r).has(t));
    return says ? Math.max(score, ANSWERS) : score;
  };
  return Math.max(of(f.name), ...(isBox(f) ? [] : standsWithin(f).map((x) => of(`${x} ${f.name}`))));
}

/**
 * The flagged requirements a field may answer, for the wording of a question and for the ledger. It reads this field
 * alone. Whether an agent may enter something does not depend on it: see `boundTo` in the runner.
 */
export function judgmentAnsweredBy(requirements: Requirement[], f: SemanticElement): Requirement[] {
  return requirements.filter((r) => {
    if (!r.judgment || answerScore(r, f) < ANSWERS) return false;
    // "I confirm this refund follows the policy" is a statement of its own; "I confirm the budget is approved" states the judgment.
    const words = judgmentWords(r);
    const said = termsOf(f.name);
    return !isStatement(f) || (words.size ? said.some((t) => words.has(t)) : termsOf(subjectOf(r)).every((t) => said.includes(t)));
  });
}

/**
 * Whether a field carries words of a requirement: in its name, its group or section, or its help text. Its choices do not
 * count, since an accepted value fits many lists. Nor does `heading`, that of the page, even where it stands over a part of
 * the fields only: these words let a value in.
 */
export function carriesWordsOf(r: Requirement, f: SemanticElement, heading?: string): boolean {
  const own = [f.name, ...standsUnder(f).filter((x) => x !== heading), f.description ?? ""].join(" · ");
  const asked = collapseAcronyms(termsOf(r.text.replace(/\([^)]*\)/g, " ")), acronymsIn(own));
  const said = new Set(collapseAcronyms(termsOf(own), acronymsIn(r.text)));
  return asked.some((t) => said.has(t));
}

/** A box whose wording is a statement by whoever ticks it: "I confirm …", "This requisition is not split …". It words a line and decides nothing. */
export const isStatement = (f: Pick<SemanticElement, "role" | "name">) => f.role === "checkbox" && CONSENT_RE.test(f.name) && /^(i|we|this|by)\b/i.test(f.name);

/**
 * Whether a field asks for a judgment by its own words: its name, what it stands under or its help text has a word that
 * flags a requirement. What the objective says does not matter here, and no name is exempt.
 */
export const asksForJudgment = (f: SemanticElement) => needsJudgment([f.name, ...standsWithin(f), f.description ?? ""].join(" · "));

function orderChain(list: DiscoveredState[]): DiscoveredState[] {
  const byId = new Map(list.map((s) => [s.id, s]));
  const roots = list.filter((s) => !s.parentId || !byId.has(s.parentId));
  const ordered: DiscoveredState[] = [];
  const visit = (s: DiscoveredState) => {
    if (ordered.includes(s)) return;
    ordered.push(s);
    list.filter((c) => c.parentId === s.id).sort((a, b) => a.depth - b.depth).forEach(visit);
  };
  roots.sort((a, b) => a.depth - b.depth).forEach(visit);
  for (const s of list) visit(s);
  return ordered;
}

function ancestorsOf(state: DiscoveredState, all: DiscoveredState[]): DiscoveredState[] {
  const byId = new Map(all.map((s) => [s.id, s]));
  const chain: DiscoveredState[] = [];
  let cur = state.parentId ? byId.get(state.parentId) : undefined;
  const guard = new Set<string>();
  while (cur && !guard.has(cur.id)) {
    guard.add(cur.id);
    if (cur.route !== state.route) chain.unshift(cur);
    cur = cur.parentId ? byId.get(cur.parentId) : undefined;
  }
  return chain;
}

/** Shows what a switch, a section or a tab hides. A switch that a requirement asks for is turned on for that requirement. */
function revealAction(s: DiscoveredState, name: string, mappedTo: (key: string) => Requirement | undefined): Action {
  const el = s.page.actions.find((a) => a.name === name) ?? s.page.fields.find((f) => f.name === name) ?? s.page.elements.find((e) => e.name === name);
  if (el && (el.role === "switch" || el.role === "checkbox")) {
    const r = mappedTo(el.key);
    return { kind: "check", target: el.key, targetName: name, targetRole: el.role, value: r ? `{{req:${r.id}}}` : "true", label: `Turn on ${name}${r ? ` ← requirement ${r.id.replace("r", "")}` : ""}` };
  }
  return { kind: "expand", target: el?.key, targetName: name, targetRole: el?.role === "tab" ? "tab" : "button", label: `Expand ${name}` };
}

function fillAction(f: SemanticElement, value: string, label: string): Action {
  const kind: Action["kind"] = f.role === "combobox" || f.role === "radio" ? "select" : f.role === "checkbox" || f.role === "switch" ? "check" : "type";
  return { kind, target: f.key, targetName: f.name, targetRole: f.role, targetRegion: f.region, value, label };
}

/** A context value can only go into a choice field when it is one of the choices, and into a date only when it is one: "nextStep" is no "Next step date". */
function isUsableValue(value: string, field?: SemanticElement): boolean {
  if (field && !field.options && (field.inputType === "date" || /\bdate\b/i.test(field.name))) return /\d/.test(value) && !Number.isNaN(Date.parse(value));
  if (!field?.options?.length) return true;
  return field.options.some((o) => o.toLowerCase() === value.toLowerCase());
}

export interface ResolveOptions {
  /** The run plays a person, that person's judgment included (`actor: "synthetic"`). Nobody else may set it. */
  simulatePerson?: boolean;
  /** The keys of the context a person wrote. Without them nobody wrote anything. */
  personKeys?: readonly string[];
}

/** The value of a templated action; see `resolveValueFrom`. */
export function resolveValue(action: Action, requirements: Requirement[], context: Record<string, string>, field?: SemanticElement, options: ResolveOptions = {}): string {
  return resolveValueFrom(action, requirements, context, field, options).value;
}

/**
 * Resolve a templated value ({{req:r1}} / {{field:key}}) against the run context and sensible defaults, and say where it
 * comes from. For a judgment requirement, and for a field that answers one, there are no defaults: the value is what a
 * person wrote for exactly that field, or empty. Only a simulated person makes one up.
 */
export function resolveValueFrom(action: Action, requirements: Requirement[], context: Record<string, string>, field?: SemanticElement, options: ResolveOptions = {}): { value: string; source: ValueSource } {
  const v = action.value ?? "";
  const byRules = (value: string) => ({ value, source: "rule" as const });
  // What nobody wrote is Synforma's own suggestion, whatever it is stored next to.
  const byContext = (key: string) => ({ value: context[key], source: options.personKeys?.includes(key) ? ("context" as const) : ("suggested" as const) });
  const dateMatch = /^\{\{req:(\w+):date\}\}$/.exec(v);
  const reqMatch = /^\{\{req:(\w+)\}\}$/.exec(v);
  const fieldMatch = /^\{\{field:(.+)\}\}$/.exec(v);
  if (!options.simulatePerson && (dateMatch || reqMatch || fieldMatch)) {
    // An entry for a requirement nobody flagged is the plan's, whatever else scores on the field.
    const own = requirements.find((r) => r.id === (dateMatch ?? reqMatch)?.[1]);
    const judged = own ? (own.judgment ? [own] : []) : field ? judgmentAnsweredBy(requirements, field) : [];
    if (judged.length || (field && asksForJudgment(field))) {
      const given = personEntryFor(personEntries(context, options.personKeys), { name: field?.name ?? action.targetName ?? "" });
      const usable = given && (field ? usableAnswer(given.value, field) : given.value);
      return { value: usable ?? "", source: "person" };
    }
  }
  if (dateMatch) {
    const r = requirements.find((x) => x.id === dateMatch[1]);
    const fromContext = [`${dateMatch[1]}:date`, "nextStepDate"].find((key) => context[key]);
    if (fromContext) return byContext(fromContext);
    const within = r?.expectation?.withinDays ?? 14;
    return byRules(isoDate(Math.max(1, Math.min(7, within - 7))));
  }
  if (reqMatch) {
    const r = requirements.find((x) => x.id === reqMatch[1]);
    const fromContext = [reqMatch[1], r?.expectation?.fieldHint ?? ""].find((key) => context[key] !== undefined) ?? contextKeyFor(context, [field?.name, r?.expectation?.fieldHint]);
    if (fromContext && context[fromContext] && isUsableValue(context[fromContext], field)) return byContext(fromContext);
    if (!r) return byRules("");
    const accepted = r.expectation?.acceptedValues ?? [];
    const rejected = (r.expectation?.rejectedValues ?? []).map((x) => x.toLowerCase());
    if (field?.options?.length) {
      const opts = field.options.filter((o) => o && !/^(select|choose|--)/i.test(o) && !rejected.includes(o.toLowerCase()) && !field.disabledOptions?.includes(o));
      const hit = opts.find((o) => accepted.some((a) => a.toLowerCase() === o.toLowerCase()));
      if (hit) return byRules(hit);
      // An option the requirement names outright ("30 days", "Approved") is the value it asks for.
      const named = opts.find((o) => o.length >= 4 && new RegExp(`\\b${o.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`, "i").test(r.text));
      if (named) return byRules(named);
      // A capped duration: the longest option within the cap.
      if (r.expectation?.atMostDays) {
        const cap = r.expectation.atMostDays;
        const withDays = opts.map((o) => ({ o, days: Number(/(\d+)\s*days?/i.exec(o)?.[1] ?? NaN) })).filter((x) => !Number.isNaN(x.days) && x.days <= cap);
        if (withDays.length) return byRules(withDays.sort((a, b) => b.days - a.days)[0].o);
      }
      // A simulated person asked for somebody who decides picks a decision-making title, as a person would.
      if (options.simulatePerson && /decision|buyer|contact|stakeholder/i.test(r.text)) {
        const senior = opts.find((o) => /\b(vp|vice president|director|chief|head|cfo|ceo|coo|cto|owner|president)\b/i.test(o));
        if (senior) return byRules(senior);
      }
      return byRules(opts[0] ?? "");
    }
    if (field && isBox(field)) return byRules("true");
    const dateLike = field?.inputType === "date" || /date/i.test(field?.name ?? "");
    if (dateLike && r.expectation?.atLeastDays) return byRules(isoDate(r.expectation.atLeastDays + 4));
    if (dateLike && r.expectation?.withinDays) return byRules(isoDate(Math.max(1, Math.min(7, r.expectation.withinDays - 7))));
    if (dateLike) return byRules(isoDate(7));
    if (/next step|next action|follow/i.test(field?.name ?? "") || /next step/i.test(r.text)) return context.nextStep ? byContext("nextStep") : byRules("Discovery call with the decision-maker");
    return byRules(accepted[0] ?? "Confirmed");
  }
  if (fieldMatch) {
    const key = fieldMatch[1];
    if (context[key]) return byContext(key);
    const name = (field?.name ?? key).toLowerCase();
    const fromContext = contextKeyFor(context, [field?.name ?? key]);
    if (fromContext && isUsableValue(context[fromContext], field)) return byContext(fromContext);
    if (field && isBox(field)) return byRules("true");
    if (field?.value && field.role !== "combobox") return { value: field.value, source: "application" }; // keep what the application prefilled
    if (field?.inputType === "date" || /date/.test(name)) return byRules(isoDate(30));
    if (field?.inputType === "number" || /amount|value|quantity|price/.test(name)) return byRules("100");
    if (field?.options?.length) {
      const opts = field.options.filter((o) => o && !/^(select|choose|--)/i.test(o) && !field.disabledOptions?.includes(o));
      // A value of the context that happens to be one of the choices is the rules' guess; one a person wrote belongs to its own field only.
      const preferred = Object.entries(context).find(([k, value]) => !options.personKeys?.includes(k) && opts.some((o) => o.toLowerCase() === value.toLowerCase()))?.[1];
      return byRules(preferred ?? opts[0] ?? "");
    }
    if (field?.role === "textarea") return byRules("Entered by Synforma on behalf of the person.");
    return byRules("Synforma");
  }
  return byRules(v);
}

export function anchorMatches(anchor: SemanticAnchor, url: string, heading: string, headings: string[], dialogs: string[]): boolean {
  if (anchor.routePattern && generalizeRoute(url) !== anchor.routePattern) return false;
  if (anchor.dialogTitle && !dialogs.includes(anchor.dialogTitle)) return false;
  if (anchor.heading) {
    const target = anchor.heading.toLowerCase();
    const ok = heading.toLowerCase() === target || headings.some((h) => h.toLowerCase() === target || similarity(h, anchor.heading!) > 0.8);
    if (!ok) return false;
  }
  return true;
}

export { ground };
