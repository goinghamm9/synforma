# Synforma architecture

Synforma is an **Enterprise Intent Layer** prototype. The problem it works on is not teaching people
where to click. It is: establishing trustworthy ground truth about what should happen, knowing when
Synforma is certain enough to intervene or act, and continuously proving that the human-system
combination got better.

Contents: [Layers](#layers) · [Operating stack](#operating-stack) · [Runtime topology](#runtime-topology) ·
[Mission Control views](#mission-control-views) · [Work Graph page](#work-graph-page) · [Module map](#module-map) · [Data model](#data-model) ·
[Trust properties](#trust-properties) · [Self-healing](#self-healing) · [Knowledge layers](#knowledge-layers) ·
[Design language](#design-language) · [Sandbox specification](#sandbox-specification-meridian-crm) ·
[Limitations](#limitations-of-this-prototype)

## Layers

```
┌──────────────────────────────────────────────────────────────┐
│  Intent Engine        "What is the person trying to do?"     │  lib/synforma/planner
├──────────────────────────────────────────────────────────────┤
│  Work Graph           people · roles · objectives · workflows │  lib/synforma/graph
│                       screens · actions · fields · objects    │
│                       requirements · policies · outcomes      │
├──────────────────────────────────────────────────────────────┤
│  Reasoning / Orchestration     GUIDE   ·   ASSIST   ·   ACT   │  planner (modes) + engine/runner
├──────────────────────────────────────────────────────────────┤
│  Autonomous Adoption Engine                                   │  engine/observer + engine/adoption
│  Observe → Diagnose → Intervene → Experiment → Learn          │  + engine/metrics
├──────────────────────────────────────────────────────────────┤
│  Universal Interaction Layer                                  │  lib/synforma/interaction
│  DOM · accessibility semantics · (roadmap: extension, API)    │
├──────────────────────────────────────────────────────────────┤
│  Target applications              Meridian CRM sandbox        │  app/sandbox/crm
└──────────────────────────────────────────────────────────────┘
   wrapped by: approvals · audit log · cohorts · settings · local-only data
```

## Operating stack

The target architecture, and what exists in this build.

```
                 OUTCOME GRAPH        roadmap (objective → process → workflow → action → application)
                      │
                 INTENT ENGINE        planner: objective → program (population, requirements, policy, success)
                      │
                   WORK GRAPH         graph/: screens · actions · fields · objects · requirements · workflow · steps
                      │
        ┌─────────────┼─────────────┐
 CONFIGURATION    KNOWLEDGE      SKILL
     GRAPH          GRAPH         GRAPH   observed interface (tenant truth) · objective + citations · proficiency per step
        └─────────────┼─────────────┘
               EVIDENCE ENGINE        engine/evidence.ts: claims with source, authority, freshness, confidence,
                      │               scope, validator, contradictions; belief by authority hierarchy
                  TRUST ENGINE        engine/trust.ts: action classes A–D, Autonomy Contract (auto / ask / never),
                      │               decision from confidence × reversibility × consequence; conflict → STOP
              INTERVENTION ENGINE     engine/adoption.ts: friction → hypothesis → DO_NOTHING vs technique,
                      │               interruption budget, preference, mode, proficiency
               AUTONOMY ENGINE        engine/runner.ts: Act / Get It Done (routine scope) / Assist a step, under a RunPolicy
                      │
          GUIDE • ASSIST • ACT        per step, per person, per context
                      │
               EXECUTION LAYER        interaction/driver.ts (same-origin iframe); roadmap: extension · API connectors
                      │
                 OBSERVATION          interaction/snapshot.ts + telemetry.ts (pointer / keyboard metadata; gaze interface only)
                      │
               OUTCOME MEASURE        engine/metrics.ts + recommend.ts
                      │
                     LEARN            proficiency fading, intervention evaluation, claims superseded by live observation
```

Surrounding everything: approvals, audit, the provenance and rollback ledger (`engine/ledger.ts`),
cohorts, local-only data, and the person's controls. Demonstration capture (`engine/demonstration.ts`)
lets an expert teach a workflow by performing it once.

Principles encoded as code: reversible autonomy (autonomy grows with reversibility × confidence ÷
consequence); conflicting sources stop autonomy; DO_NOTHING is a decision; optimize the system, not
obedience to the system; one success is never mastery; typed values never enter telemetry.

## Runtime topology

Everything except the optional model calls and the optional agent endpoint runs **in the browser**. Mission Control (`/demo`)
and the employee view (`/employee`) embed the target application in a same-origin `<iframe>`; the
engine reads and drives it through `IframeDriver`. State persists in `localStorage` via a zustand
store that mirrors the collections a server deployment would hold.

```
browser ──► /demo, /employee, /graph (React client components)
              │
              ├─ lib/synforma (engine, pure TypeScript)
              │     └─ IframeDriver ──► <iframe src="/sandbox/crm/…">  (any semantic web app on the same origin)
              │
              └─ fetch /api/planner ──► Next.js route (Node runtime) ──► model for the job ──► a vendor or a named endpoint
                                        keys live here only; the browser sees { configured, provider, model } per job

another program (an agent) ──► POST /api/mcp, with a token ──► the action gate and two more rule-based tools
                               off by default; stores nothing, calls no model, acts in no application
```

The agent endpoint is advisory in this stage. It answers what the engine's rules say about an action an agent
describes; it cannot see the page and does not control the agent (`docs/ENGINE.md` §11, `docs/OPERATIONS.md`,
"Agent connections").

The `Planner` interface has two implementations. `HeuristicPlanner` is deterministic and needs no key.
`RemotePlanner` (`planner/remote.ts`) is the browser-side client for the server route; it wraps the
heuristic planner, asks the model for the parts a model is good at (objective parsing, requirement to
field mapping, diagnosis, assistance wording) and validates every reply with Zod. Structure (paths,
actions, anchors, graph edges) always comes from the heuristic planner. Any failure returns the
heuristic result. The server side holds an `LLMProvider` abstraction with three providers:
`AnthropicProvider` (structured outputs via `output_config.format` json_schema), `GeminiProvider` (`responseSchema`)
and `OpenAICompatibleProvider` (OpenAI, Grok and any named endpoint, for open-weight models). The registry
(`models/server/registry.ts`) reads their configuration; Claude, OpenAI, Gemini, Grok, then the endpoints is the default
order and `PLANNER_PROVIDER` pins one. The planner has four jobs (read an objective, map requirements to fields, name a barrier,
phrase assistance) and each can have its own model (`models/server/routing.ts`); a job whose route is wrong uses the
rules and never another vendor. The browser never sends a model name. `PlannerKind` is `"heuristic"`, one of the four vendors, or `"open"` for an endpoint, and the
UI labels which one made each decision (`plannerLabel` in `planner/index.ts`). Settings shows which model does which job.

Hosting: production runs on Netlify's Next.js runtime so the planner route works (see
`docs/OPERATIONS.md`). A static export (`npm run build:static`) has no planner route and always runs
the heuristic planner.

## Mission Control views

`/demo` has two views, stored in settings as `demoView: "simple" | "advanced"` (default simple).

- **Simple** is one screen with three stages. Connect is automatic. Objective offers
  "Discover and plan", which runs discovery and planning together. Run offers "Run it" (execution with
  a question, "Your call", for the judgment fields and the approval gate), Undo when the last run left fills that can still be put back (never for a submitted
  record; the card says so), and "Vendor update" plus "Run again" to show self-healing. A one-line
  trust summary shows claims, contested count and contract status, a line says what several readers made of the plan and what is open about it, and a "Details" link opens the
  advanced view.
- **Advanced** is the five-phase layout: Connect, Understand, Act, Guide & Observe, Adapt, Measure, with
  the evidence panel, the Autonomy Contract, trust decisions, the ledger and the demonstration panel.
  Where the objective has no list of its own, Understand asks whether a reader's list is what the person means, and nothing is planned before that.
  Where several readers planned, it also has what is open about the plan, which a person settles, and the Readers table
  (`components/demo/readers/`). The phase panels live in `components/demo/phases/`; the trust-layer components in `components/trust/`.

Both views drive the same engine and store; the simple view hides panels, it does not skip gates.

## Work Graph page

`/graph` (`components/graph/`) draws the Work Graph as a 2D process map (React Flow, dagre for the
ranking), the convention of process-mining and product-analytics tools: layered left to right, the
intended path as the happy path, observed traffic on the edges, click for detail, zoom, pan and a
minimap. Nodes are buttons with accessible names. Four lenses read the same graph
(`components/graph/map/model.ts`, pure functions over the stored graph, program, runs and events):

- **Workflow**: objective → numbered steps (with their Guide / Assist / Act mode) → outcome, the
  screens each step touches below, its requirements and policies above; every other discovered screen
  is hidden behind "Show all screens". A discovered graph holds no objective or outcome node, so the
  map adds both from the program (the parsed objective and the success definition, both
  `ORGANIZATION_APPROVED`).
- **Application**: every discovered screen laid out by `navigates_to` edges (an action's navigation
  is attributed to its screen and labelled with the action), dialogs as screens, actions and fields
  counted on their screen and listed in the detail panel, objects beside the screens that show them.
- **Runs**: the workflow lens plus what the stored events of this program show: runs per edge of the
  intended path, detours (back or skip) in signal, friction counts per step (hesitation, validation
  error, backtrack, wrong screen and the inferred friction states), re-groundings as a self-heal
  badge, drop-offs and the median step time. Without runs it says to run the demo first.
- **Evidence**: the workflow lens coloured by provenance with the trust wording of `engine/evidence.ts`
  (observed on the live instance, organization-approved, observed, model-inferred), plus "contested"
  for a requirement no field fulfils or a node with a contested claim.

On the Runs and Evidence lenses a line under the header counts the stored model calls of the program, per source (answered, replaced
by rules), or says that none are stored. "Which model did what" opens a side panel with one table per source (planning, people's runs, simulated
runs, agent runs), which are never added together in a row: calls, answered, asked again, replaced by rules, median time and the tokens
that were reported. The sample graph and the 3D view do not have the line.

Search pans to a node (or to the screen containing an action or field), the intent-flow playback
steps through objective → workflow → steps → screens → outcome, and layer chips hide node types. The
force-directed 3D scene (`work-graph-3d.tsx`, WebGL) remains behind a "Map | 3D" toggle remembered
in `localStorage`; it is the same graph and selection, not a separate model.

## Module map

| Module | Responsibility |
|---|---|
| `lib/synforma/types.ts` | Domain contracts: PageModel, Action, WorkGraph, Program, Workflow, Run, RunEvent, StruggleSignal, Hypothesis, Intervention, Claim, AutonomyContract, LedgerEntry, ProficiencyState, AuditEntry, Metrics, SynformaSettings |
| `interaction/accessible-name.ts` | Pragmatic WAI-ARIA accessible name / description / group name |
| `interaction/snapshot.ts` | DOM → `PageModel`: interactive elements with semantic keys, roles, values, options, container paths, dialogs, alerts, status messages, tables, definition lists, commit classification, route generalization, state fingerprint |
| `interaction/vocabulary.ts` | What a control's name says about activating it: destructive, commit, safe or unknown, in English and Spanish, with the word that decided; shared by snapshot, discovery, trust and runner |
| `interaction/text.ts` | Tokenizer, small enterprise synonym lexicon, similarity, hashing |
| `interaction/grounding.ts` | Semantic grounding: score elements by role, name, description/options, hints, region, commit affinity |
| `interaction/driver.ts` | `IframeDriver`: goto, waitForSettle (mutation quiet), snapshot, perform (click/type/select/check/expand/navigate) with React-compatible events and semantic re-grounding |
| `interaction/telemetry.ts` | Pointer and keyboard-metadata aggregation into 1-second windows; sensitive-field suppression; gaze interface (unimplemented) |
| `graph/work-graph.ts` | Work Graph builder: nodes with provenance, edges, neighbors, counts |
| `engine/explorer.ts` | Autonomous discovery over links, menus, tabs, disclosures, wizards, dialogs; never commits |
| `planner/types.ts` | `Planner` interface and run capabilities |
| `planner/heuristic.ts` | Objective parsing, form-chain selection, requirement→field mapping, Guide/Assist/Act policy, diagnosis rules, assistance templates, value resolution |
| `planner/remote.ts` + `planner/protocol.ts` | Browser client for the server planner, and the Zod wire contract (requests, responses, status) |
| `planner/deadlines.ts` | How long a planner call may take: route, browser, host limit |
| `planner/index.ts` | `fetchPlannerStatus`, `resolvePlannerKind`, `createPlanner`, `configuredLlmKind`, `plannerKindOf`, `programPlannerKind`, `plannerLabel`, `plannerVendor` |
| `ensemble/*` | The planning ensemble: several readers side by side for reading the objective and matching fields, their items, disputes and budget; `ensemble/index.ts` has the stages |
| `planner/plan-guard.ts`, `planner/positions.ts`, `planner/member-call.ts` | What one reader's placement may change in a plan; how fields are compared and named; the browser's call to one participant |
| `models/jobs.ts`, `models/matrix.ts`, `models/participants.ts` | The planner's four jobs; the Settings matrix of which model does which job; which models read side by side |
| `models/server/*` | Registry of the four vendors and the named endpoints; the route that gives each job its model; what may be shown as a model id |
| `planner/server/*` + `app/api/planner` | `getProvider`, `describePlanner`, `AnthropicProvider`, `GeminiProvider`, `OpenAICompatibleProvider`, prompts and response schemas, content checks on model answers, the route handler with validation, retry, rate limit and deadline |
| `server/guard/*` | What stands in front of the model routes: same-origin check, rate limits per client and per instance, daily budget over a usage store (memory or Netlify Blobs) |
| `server/mcp/*` + `app/api/mcp` | Agent endpoint (Model Context Protocol): bearer token, rate limits, tool schemas, the three tools, the protocol handler; the route with its order of checks and the status route |
| `engine/runner.ts` | Executes a workflow or selected steps under a `RunPolicy` (commits ask/auto, scope all/routine, trust gate) with a write guard on judgment fields, a question to the person, an approval gate in front of every commit and every click of unknown effect, validation repair, outcome verification and optional ledger entries |
| `engine/judgment.ts` | What counts as a person's answer to a judgment field, whether a form or a review screen holds it, who wrote an entry of the work context, and the filter that keeps a person's values out of events, approvals and exports |
| `engine/observer.ts` | Watches a human: step inference from anchors, live requirement checklist, struggle signals, friction inference, completion |
| `engine/friction.ts` | Observable interaction states from semantic context and telemetry windows (rule version `friction-v0.1`) |
| `engine/adoption.ts` | Diagnose → score techniques (DO_NOTHING included) → compose → cohort assignment → evaluate |
| `engine/proficiency.ts` | Fading, skill status with decay and staleness after workflow change, intervention budget, modes, teach-after recap |
| `engine/metrics.ts` | Intent-to-Outcome Rate, per-step friction, cohorts; computed from events only |
| `engine/model-activity.ts` | Which model did what for a program: counts per source, job and model from the stored call records, and per reader from the report of a plan |
| `engine/run-program.ts` | The one door to the runner for everything that runs a program's workflow: what is open about the plan stops it |
| `engine/plan-program.ts` | From an objective and a discovery to a plan, with one planner or several readers, and again after a ruling |
| `engine/own-list.ts` | Whose list a program is planned from: the objective's, one a person accepted, or a reader's proposal |
| `engine/disputes.ts` | Where readers disagree: the stored report and rulings, what is open, and the claims that stop a run |
| `engine/recommend.ts` | System-vs-human diagnosis for administrators |
| `engine/synthetic.ts` | Synthetic personas: the runner with capabilities switched off |
| `engine/evidence.ts` | Claims (source, authority, freshness, confidence, scope, validator, contradictions), belief resolution, truth report |
| `engine/trust.ts` | Action classes, Autonomy Contract, trust decision (act / prepare_ask / guide / ask / stop) |
| `engine/gate.ts` | The action gate: class, verdict and reason for an action an outside agent describes, from the trust engine's rules and never looser than them; pure, used by the agent endpoint and Settings |
| `engine/ledger.ts` | Provenance and rollback ledger entries with before/after state; what a run can still undo (`undoScope`) and the undo of its fills |
| `engine/demonstration.ts` | Demonstration recorder (semantic trace, no typed values) and workflow reconstruction with clarification questions |
| `science/techniques.ts`, `science/citations.ts` | The only sources of techniques and citations |
| `analysis/stimulus.ts` | Stimulus analysis contract (Zod): the predicted cortical response of an average subject to recorded screen content, produced offline by the TRIBE v2 bridge (`services/tribe-bridge`) and imported as JSON; `parseStimulusAnalysis`, per-step means, the verbatim disclaimer. A property of the screens, never a measurement of a person |
| `store/index.ts` | zustand + localStorage persistence (programs, graphs, discoveries, runs, events, signals, hypotheses, interventions, audit, approvals, proficiency, claims, ledger, contracts, analyses, settings), export/import, settings migration. `store/export.ts` says what an approval record and an export leave out |
| `demo.ts` | Demo defaults for the CRM: descriptor, default objective and context |
| `targets.ts` | Target-application registry: the four replica apps with base URL, entry record, UI-version key, objective, work context, context fields and presenter notes; `targetForProgram`, `contextFor` |

## Data model

The store's collections map one-to-one to the tables a Postgres deployment would use (with `org_id`
and row-level security added):

| Collection | Table (future) | Notes |
|---|---|---|
| `programs` | `programs` | objective, parsed program, workflow, work context and which entries of it a person wrote (`personKeys`), planner kind, planner call records, the report of several readers, a person's rulings, what readers called a judgment, the lists they propose and the one a person accepted, discovery stats |
| `graphs` | `work_graph_nodes`, `work_graph_edges` | typed nodes with confidence, status and provenance |
| `discoveries` | `application_states` | serialized PageModels + replay paths |
| `runs` | `runs` | actor (agent / human / synthetic), mode, cohort, uiVariant, requirementsMet, regroundings, preference, getItDone |
| `events` | `run_events` | append-only timeline (see the event schema in `docs/OPERATIONS.md`) |
| `signals` | `struggle_signals` | hesitation, validation_error, backtrack, wrong_screen, abandon, visual_search, decision_uncertainty, error_recovery |
| `hypotheses` | `hypotheses` | barrier, confidence, evidence, alternatives |
| `interventions` | `interventions` | technique id, content, score components, experiment config, status |
| `approvals` | `approvals` | payload shown with the source of each value, decision, timestamps; for a field a person decided only that they did |
| `audit` | `audit_log` | every action, approval and run lifecycle event |
| `settings` | `org_settings` | planner preference, assistance preference, sensing, thresholds, cohort share, demo view |
| `claims` | `claims` | evidence per program with authority, status, contradictions |
| `ledger` | `action_ledger` | before/after, who decided, approval, rollback capability, rolled-back marker. The one place that keeps a value a person decided |
| `contracts` | `autonomy_contracts` | per workflow, versioned, approver |
| `proficiency` | `proficiency_state` | per person × workflow × step (employee-private) |
| `analyses` | `stimulus_analyses` | imported TRIBE v2 predictions about the screens of a run (research use); linked to a run/program when known |

## Trust properties

Enforced in code, not policy text.

- **Discovery never commits.** `snapshot.ts` classifies commit controls by one vocabulary (`interaction/vocabulary.ts`): submit buttons, buttons and menu items with commit or destructive wording, links with destructive wording, links that lead nowhere with either, and buttons in a dialog whose name or heading proposes either. `explorer.ts` records them with the reason and never executes them; it also leaves alone every switch and checkbox outside a form, since those take effect at once. A menu item the vocabulary does not recognise is still tried; ENGINE.md §3 states that gap.
- **Unknown fails closed.** In a run, a click nothing vouches for (its name, its role, or what discovery observed) is treated as consequential and asks; a destructive one is never performed.
- **Commits are approval-gated.** With the default `RunPolicy` (`commits: "ask"`), `runner.ts` requests approval before the committing action of any step flagged `commit`; denial abandons the run. An approval counts for the one live control it names and is stored with it and the payload shown, except what a person decided. `commits: "auto"` exists only for simulations and for a person who turned approvals off in Settings.
- **Judgment is never automated.** An agent enters a value in a judgment field only when a person gave it for that very field: in the question, or in an entry of the work context they wrote themselves. One guard on the live field holds this for every scope and caller. A whole-workflow agent run asks for approval only when every judgment field was answered for this run and holds the answer; otherwise it ends in front of the commit and names them. The question preselects and recommends nothing. Steps with judgment requirements are `guide`; the adoption engine gives `act` techniques zero context fit there; the routine scope leaves judgment fields to the person; a language-model answer can lower a step's automation, never raise it above the mode the rules give without it, neither by a mode nor by mapping a judgment requirement elsewhere. On every form an agent enters only what the plan binds to a requirement nobody flagged, in the field it has just found for it; every other field the form requires or the plan fills is put to the person, whatever it is called, and the boxes of the commit screen are ticked by them in the approval. No name and no wording lets a value in; reading them only adds care (ENGINE.md §6).
- **Undo is offered only where it is real.** Fills can be put back while the frame is on their form and the fields still hold what the run put there. Consequential and destructive actions cannot be undone here; the plan and the approval request say so before they happen, and no Undo is offered for what came before them.
- **Application text is data.** The planner prompt marks everything that comes with a request (application and technique names, everything read from an application, the objective) as data inside delimiters that the text cannot close (`planner/server/prompts.ts`).
- **Conflicting sources stop autonomy.** A contested claim on a step makes the trust decision `stop` and the runner abandons the run.
- **Everything is audited.** Every executed action, re-grounding, approval, trust decision and run lifecycle event is an event or audit entry; every performed attempt can also be a ledger entry with before and after state and its real result.
- **Nothing inferred is presented as fact.** Nodes carry `confidence`, `status` (hypothesis / observed / confirmed) and `provenance`; metrics return `null` until `MINIMUM_RUNS`.
- **An outside agent gets advice, not control.** The action gate can only be stricter than the engine's own classes, takes no evidence from the caller and stores nothing. It does not stop an agent that does not ask or does not follow the answer.
- **Data stays local.** No network calls except the optional planner and decision routes; the agent endpoint reads nothing stored; export/import/delete in Settings.

## Self-healing

Workflow actions store the *semantic identity* of their targets (role, accessible name, region, commit
class), never DOM ids or classes. When a key no longer resolves, `IframeDriver.resolve` re-grounds by
meaning (`grounding.ts`) and reports it as an `action_regrounded` event carrying a `ui_element_changed`
change record. The sandbox's v2 UI (renamed labels, kebab menu, tab instead of collapsible, changed
ids, reordered nav, different button names) is handled without any change to the stored workflow.
Re-grounding also supersedes the old naming claim in the evidence set with a live observation.

## Knowledge layers

The master specification describes five knowledge layers and an Enterprise Configuration Twin with
three layers of truth. This is how they map to the prototype.

| Layer | Specification | This build | Trust state used |
|---|---|---|---|
| Live application understanding | DOM / accessibility / route state, semantic actions not selectors | `interaction/snapshot.ts` + `engine/explorer.ts`: every screen, action, field, object and dialog observed live, addressed by role + accessible name + region | `AUTHORITATIVE_LIVE` / `OBSERVED_HIGH_CONFIDENCE` |
| Organizational context | SOPs, policies, required fields, terminology | The objective text: requirements, judgment flags, policy constraints, success definition (`planner.parseObjective`) | `ORGANIZATION_APPROVED` |
| Personal context | known workflows, preferred assistance, proficiency, time pressure | `proficiency` per step, `assistancePreference`, Get It Done, run history | private to the person |
| Product knowledge | vendor docs, release notes as structured change events | Not yet. Re-grounding events carry `ui_element_changed` change records, the seed of drift detection | — |
| Native connectors / capability model | APIs, normalized capabilities | Not yet; the `Driver` interface is the seam | — |

Configuration Twin truths:

- **Vendor truth**: roadmap (documentation ingestion).
- **Tenant truth**: partially. The discovered Work Graph *is* the observed configuration of this
  instance (fields, options, required flags, menus, dialogs).
- **Operational truth**: runs and events show how people actually complete the workflow; the admin
  recommendation distinguishes learning needs from interface, policy and process problems.

Source authority, highest first: `AUTHORITATIVE_LIVE`, `AUTHORITATIVE_METADATA`, `ORGANIZATION_APPROVED`,
`VENDOR_DOCUMENTED`, `OBSERVED_HIGH_CONFIDENCE`, `OBSERVED_LOW_CONFIDENCE`, `MODEL_INFERRED`, `UNKNOWN`
(`AUTHORITY_ORDER` in `engine/evidence.ts`; the graph and the Science page re-export it). The graph
builder never downgrades observed facts by inferences; inferred nodes carry `MODEL_INFERRED` and the
planner that made them. Conflicts between stated policy and observed interface are surfaced, not
resolved silently: a requirement with no matching field is a contested claim.

## Design language

The visual language should feel like a premium scientific journal crossed with a serious laboratory.
Calm, precise, no hype.

### Palette (Tailwind tokens defined in `app/globals.css`)

| token | hex | use |
|---|---|---|
| `paper` | #fafaf7 | page background |
| `surface` | #ffffff | cards, panels |
| `surface-2` | #f3f2ee | secondary fills, hover |
| `surface-3` | #ebe9e3 | tertiary fills, skeletons |
| `ink` | #0b0b0c | primary text, primary buttons |
| `graphite` | #3a3a3c | secondary text |
| `slate` | #6b6b70 | tertiary text, eyebrows |
| `mist` | #9a9a9e | placeholders, disabled |
| `line` | #e4e2dd | hairlines |
| `line-strong` | #cfccc5 | borders on controls |
| `signal` / `signal-soft` | #b4532a / #f4e6df | attention, errors, struggle; use sparingly |
| `verdant` / `verdant-soft` | #2f6b4f / #e3ede7 | confirmed outcomes, completion |
| `amber` / `amber-soft` | #8a6a1f / #f2ead6 | hypotheses, inferences, "insufficient evidence" |

Never: purple gradients, neon blue, glowing brains, robot imagery, sparkles, stock wellness imagery.

### Typography

- Geist Sans (variable) via `font-sans`; Geist Mono via `font-mono` for data.
- Display headings use `.display` (tight tracking, 1.02 line height), weight 500.
- Eyebrows use `.eyebrow` (11px uppercase, wide tracking, slate).
- Data uses `.mono-data` (tabular numerals).

### Structure and motion

- Generous whitespace. Max content width 1200px (`max-w-6xl`) for the site, full-bleed for the product.
- Fine structural lines (`border-line`) instead of shadows. Shadows only on floating layers (dialogs, menus).
- `.grid-paper` and `.dot-paper` backgrounds for diagram areas, subtle.
- Border radius: `rounded-md` (8px) for controls, `rounded-lg` (12px) for cards.
- Motion is restrained and meaningful: reveal on scroll with `motion/react`, 300–500 ms ease-out, small
  translate. Animate when a relationship changes (a node appears in the Work Graph, an action is
  executed, a step completes), never for decoration. Respect `prefers-reduced-motion`.

### Components and voice

`components/ui/*` are the shared primitives (Button, Card, Input, Textarea, Label, Badge, Tabs, Dialog,
Switch, Tooltip, Progress, Skeleton, Separator, NativeSelect, Table, DropdownMenu); import from
`@/components/ui`. Brand marks: `SynformaMark`, `SynformaWordmark`, `SynformaLogo` from
`@/components/brand/logo`. Trust tones for claims and decisions are in `components/trust/trust-tone.ts`.

Voice: intelligent, calm, precise. No exclamation marks. No hype words. State what the system observed,
what it hypothesizes, and what it will do. Distinguish observation from inference: "Observed",
"Current hypothesis", "Insufficient evidence".

## Sandbox specification (Meridian CRM)

Meridian CRM is a fictional, deliberately generic enterprise CRM that Synforma has "never seen". It
lives at `/sandbox/crm` inside this Next.js app so the demo runs with zero installs. It must contain no
Synforma-specific hooks, ids, data attributes or imports. Synforma reads it purely through generic DOM
semantics (roles, labels, text, ARIA), the same way it would read any web application.

### Non-negotiables

1. No imports from `@/components/brand` or `@/lib/synforma`. It has its own components in
   `app/sandbox/crm/_components` and its own store in `app/sandbox/crm/_lib`.
2. Visually distinct from Synforma: a conventional corporate enterprise look (navy header, dense tables,
   standard form layouts, blue primary buttons). It should look like software people are made to use.
3. Proper semantics: `<label for>` for every field, `<button>`s, `role="dialog"` with an accessible
   title, `role="menu"/"menuitem"` for menus (Radix is fine), `role="tablist"/"tab"`, `aria-expanded` on
   collapsibles, `role="alert"` for validation errors, `aria-invalid` on invalid fields, `<h1>` per page,
   `<nav aria-label="Primary">`, `<main>`.
4. Works inside a same-origin `<iframe>`: no frame-busting, no `window.top`, client-side routing only
   (Next.js `<Link>` / `router.push`).
5. State persists in `localStorage` under `meridian-crm-db` (seeded on first load). The Settings page
   has "Reset demo data".
6. React inputs are controlled but tolerate programmatic value setting followed by `input` / `change`
   events (standard React behaviour; nothing special).

### Two UI versions (simulated vendor release)

`app/sandbox/crm/_lib/ui-version.ts` exposes the current version (`"v1" | "v2"`), stored in
`localStorage` key `meridian-ui-version`, also settable via `?ui=v2` on any sandbox route (the query
parameter writes the setting, then continues). The Settings page has a switch "Simulate vendor UI update
(v2)"; Mission Control has the same switch.

v2 changes, all of which apply together:

- Labels: "Funding stage" → "Budget confirmation"; "Decision-maker" → "Economic buyer";
  "Decision timeline" → "Purchase timeframe"; "Next step" → "Next action".
- The lead detail "Actions" dropdown becomes a kebab icon button labelled "More options" (aria-label) at
  the right of the header, and the item "Convert to opportunity" becomes "Create opportunity from lead".
- The "Advanced qualification" collapsible is renamed "Additional details" and rendered as a tab next
  to a "Core" tab instead of a collapsible.
- Different DOM ids/classes on all form fields (prefix `mx-` instead of `fld-`); the primary nav order
  changes (Opportunities before Leads).
- Buttons "Next" → "Continue", "Create opportunity" → "Save opportunity".

### Data model (`app/sandbox/crm/_lib/db.ts`)

- Accounts (8): id `A-1xxx`, name, industry, region, owner.
- Contacts (about 20): id, accountId, name, title, email. Each account has 2–3 contacts, at least one
  with a decision-making title (VP, Director, Chief, Head of).
- Leads (10): id `L-10xx`, company (maps to an account), contact name, source, status (New / Working /
  Nurturing), created date, owner, notes. The seed includes "Acme Industrial — Expansion" as lead
  `L-1001` with account `A-1001` "Acme Industrial".
- Opportunities (5 seeded plus created ones): id `O-20xx`, name, accountId, amount, closeDate, stage,
  decisionMakerContactId, fundingStage, decisionTimeline, competitors[], nextStep, nextStepDate, notes,
  createdAt, sourceLeadId.

### Routes

- `/sandbox/crm` — Home: welcome, "My pipeline" summary cards, recent activity, quick links.
- `/sandbox/crm/leads` — table (id, company, contact, status, source, owner, created) with a search box
  and status filter; rows link to detail.
- `/sandbox/crm/leads/[id]` — header with company name (h1), status badge, and an "Actions" menu (v1)
  containing "Convert to opportunity", "Mark as nurturing", "Assign owner" (the latter two open simple
  dialogs). Tabs: Overview (details grid), Activity (timeline), Files (empty state).
- `/sandbox/crm/opportunities` — table; rows link to detail.
- `/sandbox/crm/opportunities/new?lead=L-1001` — the 3-step form below.
- `/sandbox/crm/opportunities/[id]` — detail page showing all stored fields as a definition list (`<dl>`
  with `<dt>` label / `<dd>` value), including Decision-maker name, Funding stage, Decision timeline,
  Competitors (comma list or "None identified"), Next step, Next step date. Heading is the opportunity
  name, plus a "Created from lead L-1001" line.
- `/sandbox/crm/accounts`, `/sandbox/crm/contacts` — simple tables.
- `/sandbox/crm/reports` — summary cards computed from the db.
- `/sandbox/crm/settings` — UI version switch, Reset demo data, "About Meridian CRM v4.2".

### The multi-step opportunity form (the workflow Synforma must learn)

A wizard with a step indicator ("Step 1 of 3 · Basics", …). Each step is its own h2.

Step 1 — Basics: Opportunity name (text, prefilled "<Account> — <Lead title>", required); Account
(read-only text); Amount (number, USD, required); Expected close date (`type="date"`, required); Stage
(select: Prospecting, Qualification, Proposal, Negotiation; default Prospecting); button "Next".

Step 2 — Qualification: Decision-maker (select of the account's contacts, placeholder "Select a contact",
no HTML `required`); Funding stage (select: Unknown, Requested, Approved, Allocated; default Unknown);
Decision timeline (select: Unknown, This quarter, Next quarter, 6–12 months; default Unknown);
collapsible "Advanced qualification" (collapsed by default, `aria-expanded`) containing Competitors
(checkbox group: Northwind Systems, Contoso Cloud, Fabrikam, None identified), Next step (text) and Next
step date (text input, not `type=date`, helper "Format: YYYY-MM-DD"; a `role="alert"` "Enter the date
as YYYY-MM-DD" on Next when non-empty and malformed); Qualification notes (textarea); buttons "Back",
"Next".

Step 3 — Review: on entry a dialog "Data quality reminder" opens (`role="dialog"`) with the body
"Opportunities missing qualification details are excluded from forecasting." and a button
"I understand"; it must be dismissed before the form is usable. Review summary (dl of all values),
button "Back", primary button "Create opportunity". On create: persist, navigate to
`/sandbox/crm/opportunities/[newId]`, show a dismissible success banner "Opportunity created".

Validation: step 1 required fields show `role="alert"` messages under the field and set `aria-invalid`.
Step 2 validates only the date format. Nothing else is enforced: the CRM does not know about Synforma's
five business requirements. That is the point.

### Look and feel

Navy (#1f3a5f) top bar with a "Meridian CRM" text logo (no Synforma mark), white content on a light
grey (#f4f6f8) canvas, blue (#2563eb) primary buttons, grey secondary. Dense 14px UI, top navigation,
standard enterprise, slightly dated. Fully responsive.

### Facts the engine must not hard-code (fine for demo defaults in `lib/synforma/demo.ts`)

Base `/sandbox/crm`; entry lead `/sandbox/crm/leads/L-1001`; `?ui=v2` switches the vendor UI version;
data in localStorage `meridian-crm-db`, version in `meridian-ui-version`. The sandbox pages are client
components hydrated from localStorage.

## Limitations of this prototype

- Same-origin iframe only. Third-party applications need the extension and API drivers on the roadmap.
- Single tenant, no backend. All state is in one browser; two people at the same URL each get their own state.
- The heuristic planner reasons lexically; it is transparent and fast but not general. The language-model
  planner improves understanding but is optional.
- The action gate for outside agents is advisory: it judges a description, and it neither sees the page nor controls the agent.
- Struggle detection uses timing and DOM signals. There is no eye tracking, no biometric or affective
  inference, and none is planned.
- Metrics are descriptive. Lift is reported only when both cohorts reach the minimum sample.
