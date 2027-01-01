"use client";
import * as React from "react";
import { ArrowRight, CheckCircle2, ChevronDown, ChevronRight, Eye, HelpCircle, Lock, Pencil, Scale, User } from "lucide-react";
import { Badge, Button, Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui";
import { AutonomyContractTable, EvidencePanel, GovernanceBadge, TrustDecisions } from "@/components/trust";
import { stepCannotBeUndone } from "@/lib/synforma/engine/ledger";
import { neighbors, nodeId } from "@/lib/synforma/graph/work-graph";
import { cn, formatPercent } from "@/lib/utils";
import type { Action, AutonomyContract, Claim, GraphNode, PlannerKind, Program, Requirement, WorkGraph, WorkflowStep } from "@/lib/synforma/types";
import type { DiscoveredState } from "@/lib/synforma/engine/explorer";
import { ModeBadge, Note, PanelHeader, Stat, TrustBadge } from "../bits";
import { ReadersSection } from "../readers/readers-section";
import { ReadingLine } from "../readers/reading-line";
import { EVIDENCE_HEADING, hasRulings, Rulings, type RulingsProps } from "../readers/rulings";
import { LIST_HEADING, OwnList, ReadingQuestion, type ReadingProps } from "../readers/reading-question";
import { flaggedBefore, needsRuling } from "../readers/words";
import { authorOf, disputesOf } from "@/lib/synforma/engine/disputes";
import { storedReading } from "@/lib/synforma/engine/own-list";

interface Props {
  program: Program;
  /** The program's Work Graph from the store; carries provenance for requirement, step and field nodes. */
  graph?: WorkGraph | null;
  plannerLabel: string;
  plannerName: string;
  /** Evidence: what Synforma believes and why (claims with source and authority). */
  claims?: Claim[];
  contract?: AutonomyContract;
  /** What a ruling needs, where several readers made the plan. */
  rulings: Omit<RulingsProps, "program" | "states">;
  /** What a list needs that a reader made of an objective without one. */
  reading: Omit<ReadingProps, "onEdit">;
  /** The program's discovered screens: they name the fields in the Readers table. */
  states?: DiscoveredState[];
  onReviewEvidence: () => void;
  /** Increment to scroll the evidence section into view (e.g. after a run stopped on conflicting sources). */
  evidenceFocus?: number;
  onValidateClaim?: (claim: Claim, ok: boolean) => void;
  onContractChange?: (next: AutonomyContract) => void;
  onApproveContract?: () => void;
  onApprove: () => void;
  onEdit: () => void;
  onDiscover: () => void;
}

const EMPTY_CLAIMS: Claim[] = [];

function expectationText(r: Requirement): string | null {
  const e = r.expectation;
  if (!e) return null;
  const parts: string[] = [];
  if (e.acceptedValues?.length) parts.push(`accepted: ${e.acceptedValues.join(", ")}`);
  if (e.rejectedValues?.length) parts.push(`rejected: ${e.rejectedValues.join(", ")}`);
  if (e.withinDays) parts.push(`within ${e.withinDays} days`);
  return parts.length ? parts.join(" · ") : null;
}

function actionText(a: Action): string {
  if (a.kind === "navigate") return a.label;
  return a.label;
}

/** Field nodes that fulfil a requirement, with their own provenance (observed on the live interface). */
function fieldsFulfilling(graph: WorkGraph | null | undefined, requirementId: string): GraphNode[] {
  if (!graph) return [];
  return neighbors(graph, nodeId("requirement", requirementId))
    .filter((nb) => nb.edge.type === "fulfills" && nb.direction === "in" && nb.node.type === "field")
    .map((nb) => nb.node);
}

function StepCard({ step, requirements, node, planner }: { step: WorkflowStep; requirements: Requirement[]; node?: GraphNode; planner: PlannerKind }) {
  const [open, setOpen] = React.useState(false);
  const mapped = requirements.filter((r) => step.requirementIds.includes(r.id));
  return (
    <li className="rounded-lg border border-line bg-surface" data-testid="workflow-step">
      <div className="flex items-start gap-3 p-3">
        <span className="mono-data mt-0.5 w-5 shrink-0 text-right text-xs text-slate">{step.index + 1}</span>
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-1.5">
            <span className="text-sm font-medium text-ink">{step.title}</span>
            <ModeBadge mode={step.mode} />
            {step.commit ? (
              <Badge variant="outline" title="Commit step: approval-gated in Act mode">
                <Lock className="h-3 w-3" aria-hidden="true" />
                Commit
              </Badge>
            ) : null}
            {stepCannotBeUndone(step) ? (
              <span className="text-[11px] text-slate" data-testid="step-no-undo">
                Cannot be undone here
              </span>
            ) : null}
            {step.judgment ? (
              <Badge variant="amber">
                <User className="h-3 w-3" aria-hidden="true" />
                Needs human judgment
              </Badge>
            ) : null}
            <Tooltip>
              <TooltipTrigger asChild>
                <button type="button" className="inline-flex items-center gap-1 rounded px-1 text-[11px] text-slate hover:text-ink" aria-label="Why this mode?">
                  <HelpCircle className="h-3 w-3" aria-hidden="true" />
                  Why this mode?
                </button>
              </TooltipTrigger>
              <TooltipContent side="left">{step.modeRationale}</TooltipContent>
            </Tooltip>
          </div>
          {step.description ? <p className="mt-1 text-xs text-graphite">{step.description}</p> : null}
          <div className="mt-1.5 flex flex-wrap items-center gap-1.5 text-[11px]">
            <TrustBadge provenance={node?.provenance} planner={planner} />
            {mapped.map((r) => (
              <span key={r.id} className="rounded-full bg-surface-2 px-2 py-0.5 text-graphite">
                requirement {r.id.replace("r", "")}
              </span>
            ))}
            {step.reveals?.map((rv) => (
              <span key={rv} className="inline-flex items-center gap-1 rounded-full border border-amber/30 bg-amber-soft px-2 py-0.5 text-amber">
                <Eye className="h-3 w-3" aria-hidden="true" />
                behind: {rv}
              </span>
            ))}
            {step.route ? <span className="mono-data text-slate">{step.route}</span> : null}
          </div>
          <button type="button" onClick={() => setOpen((o) => !o)} className="mt-2 inline-flex items-center gap-1 text-xs text-slate hover:text-ink" aria-expanded={open}>
            {open ? <ChevronDown className="h-3 w-3" aria-hidden="true" /> : <ChevronRight className="h-3 w-3" aria-hidden="true" />}
            {step.actions.length} action{step.actions.length === 1 ? "" : "s"}
          </button>
          {open ? (
            <ol className="mt-1.5 space-y-1 border-l border-line pl-3 text-xs">
              {step.actions.map((a, i) => (
                <li key={i} className="flex flex-wrap items-baseline gap-x-2">
                  <span className="mono-data text-[10px] uppercase text-mist">{a.kind}</span>
                  <span className="text-graphite">{actionText(a)}</span>
                  {a.targetName && a.kind !== "navigate" ? <span className="text-slate">→ &ldquo;{a.targetName}&rdquo;</span> : null}
                </li>
              ))}
            </ol>
          ) : null}
          {step.expected ? <p className="mt-1.5 text-[11px] text-slate">Expected: {step.expected}</p> : null}
        </div>
      </div>
    </li>
  );
}

export function UnderstandPanel({ program, graph, plannerLabel, plannerName, claims = EMPTY_CLAIMS, contract, rulings, reading, states, onReviewEvidence, evidenceFocus = 0, onValidateClaim, onContractChange, onApproveContract, onApprove, onEdit, onDiscover }: Props) {
  const parsed = program.parsed;
  const workflow = program.workflow;
  const nodeById = React.useMemo(() => new Map((graph?.nodes ?? []).map((n) => [n.id, n] as const)), [graph]);
  const evidenceRef = React.useRef<HTMLElement>(null);
  const rulable = React.useMemo(() => hasRulings(program), [program]);
  const questions = React.useMemo(() => disputesOf(program), [program]);
  const inDispute = new Set(questions.filter(needsRuling).map((d) => d.requirement?.id));
  const inQuestion = new Set(questions.filter((d) => d.status !== "ruled" && !needsRuling(d)).map((d) => d.requirement?.id));
  const isRuled = new Set(questions.filter((d) => d.status === "ruled").map((d) => d.requirement?.id));
  const contested = React.useMemo(() => claims.filter((c) => c.status === "contested").length, [claims]);
  React.useEffect(() => {
    if (evidenceFocus <= 0) return;
    (document.getElementById("reading-question") ?? evidenceRef.current)?.scrollIntoView({ block: "start", behavior: "smooth" });
    // With the keyboard, too, the way to an open question ends at the question.
    (document.getElementById("reading-question") ?? evidenceRef.current?.querySelector<HTMLElement>('[data-testid="rulings"]') ?? document.getElementById(EVIDENCE_HEADING))?.focus({ preventScroll: true });
  }, [evidenceFocus]);
  if (!parsed || !workflow) {
    return (
      <div className="space-y-4 p-5">
        <PanelHeader
          eyebrow="Phase 4 · Understand"
          title="Nothing to review yet"
          description={program.status === "discovering" ? "Discovery has not finished for this program. Open the Discover phase to follow it or restart it." : "Run discovery first so Synforma can map the objective onto the application."}
        />
        <div className="flex flex-wrap gap-2">
          <Button onClick={onDiscover}>
            Go to Discover
            <ArrowRight aria-hidden="true" />
          </Button>
          <Button variant="outline" onClick={onEdit}>
            <Pencil aria-hidden="true" />
            Edit objective
          </Button>
        </div>
      </div>
    );
  }
  const fieldReqs = parsed.requirements.filter((r) => r.kind === "field");
  const mappedIds = new Set(workflow.steps.flatMap((s) => s.requirementIds));
  const unmapped = fieldReqs.filter((r) => !mappedIds.has(r.id));
  const policyReqs = parsed.requirements.filter((r) => r.kind !== "field");
  const active = program.status === "active";
  // Where several readers planned, what a model wrote is shown as its words.
  const accepted = storedReading(program);
  const author = (field: "title" | "population" | "successDefinition") => authorOf(program, "wording", field, parsed[field]);
  const titledBy = author("title");
  const wordsOf = (field: "population" | "successDefinition") => {
    const name = author(field);
    return name ? <span className="text-slate" data-testid="worded-by-model"> (as {name} words it)</span> : null;
  };

  return (
    <div className="space-y-5 p-5">
      <PanelHeader
        eyebrow="Phase 4 · Understand"
        title={parsed.title}
        description={
          <>
            {titledBy ? <span data-testid="titled-by">The title above is worded by {titledBy}. </span> : null}
            How Synforma understood the objective, decided by the <span className="text-ink" title={plannerLabel}>{plannerName}</span>. Everything below is inference with a stated confidence; approving makes it the program of record.
          </>
        }
        aside={active ? <Badge variant="verdant">Approved</Badge> : <Badge variant="amber">Awaiting approval</Badge>}
      />

      <ReadingLine program={program} onOpen={onReviewEvidence} />
      <ReadingQuestion program={program} states={states} {...reading} onEdit={onEdit} />

      <div className="grid grid-cols-2 gap-2">
        <Stat label="Objective confidence" value={formatPercent(parsed.confidence)} hint="Current hypothesis" />
        <Stat label="Workflow confidence" value={formatPercent(workflow.confidence)} hint={`${mappedIds.size} of ${fieldReqs.length} requirements mapped`} tone={unmapped.length ? "amber" : "ink"} />
      </div>

      <section className="space-y-2">
        <span className="eyebrow">Program</span>
        <dl className="grid grid-cols-[minmax(0,140px)_1fr] gap-x-4 gap-y-1.5 text-sm">
          <dt className="text-slate">Population</dt>
          <dd className="text-ink">{parsed.population}{wordsOf("population")}</dd>
          <dt className="text-slate">Target behavior</dt>
          <dd className="text-ink">{parsed.targetBehavior}</dd>
          <dt className="text-slate">Success</dt>
          <dd className="text-ink">{parsed.successDefinition}{wordsOf("successDefinition")}</dd>
          <dt className="text-slate">Objects</dt>
          <dd className="text-ink">{[...parsed.objectHints, ...parsed.entryHints.map((h) => `from ${h}`)].join(" · ") || <span className="text-mist">none inferred</span>}</dd>
        </dl>
      </section>

      <section className="space-y-2">
        <div className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1">
          <span id={LIST_HEADING} tabIndex={-1} className="eyebrow rounded focus:outline-none focus-visible:ring-2 focus-visible:ring-ink/40">Requirements</span>
          <span className="text-[11px] text-slate" data-testid="provenance-legend">
            How Synforma knows this: {accepted ? <><span className="text-ink">accepted by a person</span> as a reader’s list</> : <><span className="text-ink">organization-approved</span> from the objective</>} · <span className="text-ink">observed</span> on the live interface · <span className="text-amber">model-inferred</span> by the planner
          </span>
        </div>
        <OwnList program={program} {...reading} />
        <ul className="space-y-1.5" data-testid="requirements">
          {fieldReqs.map((r) => {
            const mapped = mappedIds.has(r.id);
            const exp = expectationText(r);
            const node = nodeById.get(nodeId("requirement", r.id));
            const fields = fieldsFulfilling(graph, r.id);
            return (
              <li key={r.id} className={cn("rounded-lg border px-3 py-2", mapped ? "border-line bg-surface" : "border-amber/30 bg-amber-soft")}>
                <div className="flex items-start gap-2">
                  <span className="mono-data mt-0.5 text-xs text-slate">{r.id}</span>
                  <div className="min-w-0 flex-1">
                    <div className="text-sm text-ink">{r.text}</div>
                    <div className="mt-1 flex flex-wrap items-center gap-1.5 text-[11px]">
                      {mapped ? (
                        <span className="inline-flex items-center gap-1 text-verdant">
                          <CheckCircle2 className="h-3 w-3" aria-hidden="true" />
                          Mapped to a field
                        </span>
                      ) : (
                        <span className="text-amber">Insufficient evidence — no field found</span>
                      )}
                      {inDispute.has(r.id) ? (
                        <span className="text-slate" data-testid="requirement-disputed">
                          Readers disagree about the field
                        </span>
                      ) : inQuestion.has(r.id) ? (
                        <span className="text-slate" data-testid="requirement-in-question">
                          A ruling about it is open
                        </span>
                      ) : null}
                      {isRuled.has(r.id) ? (
                        <span className="text-slate" data-testid="requirement-ruled">
                          ruled by you
                        </span>
                      ) : null}
                      {r.judgment ? (
                        <Badge variant="amber">
                          <User className="h-3 w-3" aria-hidden="true" />
                          needs human judgment
                        </Badge>
                      ) : null}
                      {r.flaggedBefore ? (
                        <span className="text-slate [overflow-wrap:anywhere]" data-testid="requirement-flagged-before">
                          {flaggedBefore(r.flaggedBefore)}
                        </span>
                      ) : null}
                      {r.decided?.fieldName ? (
                        <span className="text-slate" data-testid="requirement-decided">
                          placed on &ldquo;{r.decided.fieldName}&rdquo; by {r.decided.by}
                          {typeof r.decided.probability === "number" ? ` (p ${r.decided.probability.toFixed(2)})` : ""}
                        </span>
                      ) : null}
                      {typeof r.decided?.judgmentProbability === "number" ? (
                        <span className="text-slate" title={`${r.decided.by}'s probability that this requirement needs a person's judgment${r.decided.judgmentApplied ? "; the flag was added on that basis" : ""}`}>
                          judgment p {r.decided.judgmentProbability.toFixed(2)}
                          {r.decided.judgmentApplied ? " (flagged)" : ""}
                        </span>
                      ) : null}
                      {exp ? <span className="text-slate">{exp}</span> : null}
                    </div>
                    <div className="mt-1 flex flex-wrap items-center gap-1.5 text-[11px]" data-testid="requirement-provenance">
                      {mapped || node ? <TrustBadge provenance={node?.provenance} planner={program.planner} /> : null}
                      {fields.map((f) => (
                        <span key={f.id} className="inline-flex flex-wrap items-center gap-1 text-slate">
                          <span className="text-mist">→</span>
                          <span className="text-graphite">{f.label}</span>
                          <TrustBadge provenance={f.provenance} planner={program.planner} />
                        </span>
                      ))}
                    </div>
                  </div>
                </div>
              </li>
            );
          })}
          {fieldReqs.length === 0 ? <li className="text-sm text-slate">No observable requirements were found in the objective.</li> : null}
        </ul>
      </section>

      {parsed.policyConstraints.length || policyReqs.length ? (
        <section className="space-y-2">
          <span className="eyebrow">Policy constraints</span>
          <ul className="space-y-1.5">
            {[...policyReqs.map((r) => r.text), ...parsed.policyConstraints].map((p, i) => (
              <li key={i} className="flex items-start gap-2 text-sm text-graphite">
                <Scale className="mt-0.5 h-3.5 w-3.5 shrink-0 text-slate" aria-hidden="true" />
                <span>
                  {p}
                  {authorOf(program, "constraint", "", p) ? <span className="text-slate" data-testid="worded-by-model"> (as {authorOf(program, "constraint", "", p)} words it)</span> : null}
                </span>
              </li>
            ))}
          </ul>
        </section>
      ) : null}

      <section className="space-y-2">
        <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1">
          <span className="inline-flex flex-wrap items-center gap-2">
            <span className="eyebrow">Workflow · {workflow.steps.length} steps</span>
            <GovernanceBadge workflow={workflow} />
          </span>
          <span className="mono-data text-[11px] text-slate">starts at {workflow.startUrl}</span>
        </div>
        {workflow.steps.length === 0 ? (
          <Note tone="amber">Insufficient evidence: no form in the discovered application matched the requirements. Edit the objective or run discovery again.</Note>
        ) : (
          <ol className="space-y-2" data-testid="workflow-steps">
            {workflow.steps.map((s) => (
              <StepCard key={s.id} step={s} requirements={parsed.requirements} node={nodeById.get(nodeId("step", workflow.id, s.id))} planner={program.planner} />
            ))}
          </ol>
        )}
        {workflow.outcomeRoutePattern ? (
          <p className="text-[11px] text-slate">
            Outcome screen: <span className="mono-data">{workflow.outcomeRoutePattern}</span> — requirements are verified there after each run.
          </p>
        ) : (
          <p className="text-[11px] text-amber">No outcome screen recognized yet; verification will fall back to any detail page.</p>
        )}
      </section>

      <section ref={evidenceRef} id="evidence" className="scroll-mt-4 space-y-2" data-testid="evidence-section" data-contested={contested}>
        <div className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1">
          <span id={EVIDENCE_HEADING} tabIndex={-1} role="heading" aria-level={3} className="eyebrow rounded focus:outline-none focus-visible:ring-2 focus-visible:ring-ink/40">Evidence · {claims.filter((c) => c.status !== "retired").length} claims</span>
          <span className="text-[11px] text-slate">{contested ? <span className="text-signal">{contested} contested — autonomy stops on the affected steps{questions.some((d) => d.status !== "ruled") ? ", and no agent submits the record" : ""}</span> : "No conflicting sources"}</span>
        </div>
        <p className="text-xs leading-relaxed text-graphite">
          Synforma stores claims, not facts: each carries its source, an authority level and a confidence. The objective outranks the planner; a live observation outranks both. Disagreements are shown, never guessed away.
        </p>
        {rulable ? <Rulings program={program} states={states} {...rulings} /> : null}
        <EvidencePanel claims={claims} onValidate={onValidateClaim} />
      </section>

      <ReadersSection program={program} states={states} />

      <section className="space-y-2" data-testid="contract-section">
        <span className="eyebrow">Autonomy Contract</span>
        <p className="text-xs leading-relaxed text-graphite">What Synforma may do on a person&rsquo;s behalf in this workflow, by action class. Autonomy grows with reversibility; consequential writes ask, destructive actions never run alone.</p>
        {contract ? <AutonomyContractTable contract={contract} onChange={onContractChange} onApprove={onApproveContract} /> : <Note>The contract is generated once the workflow is known.</Note>}
      </section>

      <section className="space-y-2" data-testid="trust-section">
        <span className="eyebrow">Trust decisions · per step</span>
        <p className="text-xs leading-relaxed text-graphite">Risk from the action class, confidence from the model and the evidence, policy from the contract. Conflicting sources stop autonomy on that step until a person resolves them.</p>
        <TrustDecisions workflow={workflow} contract={contract} claims={claims} />
      </section>

      <div className="flex flex-wrap items-center gap-2">
        {active ? (
          <Button onClick={onApprove} data-testid="approve-program">
            Continue to Act
            <ArrowRight aria-hidden="true" />
          </Button>
        ) : (
          <Button onClick={onApprove} disabled={workflow.steps.length === 0} data-testid="approve-program">
            <CheckCircle2 aria-hidden="true" />
            Approve program
          </Button>
        )}
        <Button variant="outline" onClick={onEdit}>
          <Pencil aria-hidden="true" />
          Edit objective
        </Button>
      </div>
      <Note>Guide steps are never automated: they need human knowledge. Assist prepares derivable values for review. Act performs steps with no judgment content; commits always ask for approval.</Note>
    </div>
  );
}
