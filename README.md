# Synforma

[![CI](https://github.com/goinghamm9/synforma/actions/workflows/ci.yml/badge.svg)](https://github.com/goinghamm9/synforma/actions/workflows/ci.yml)
[![CodeQL](https://github.com/goinghamm9/synforma/actions/workflows/codeql.yml/badge.svg)](https://github.com/goinghamm9/synforma/actions/workflows/codeql.yml)

Synforma is a prototype of autonomous digital adoption. Connect a web application it has never seen,
state an objective in plain language, and it discovers the application, infers the workflow, performs
it under approval (**Act**), guides people through it (**Guide**), watches where they struggle and
composes assistance on its own (**Adapt**), and measures whether the intended outcome actually happened
(**Intent-to-Outcome Rate**). Nothing is authored, tagged or configured for the target application.
Controls are addressed by role and accessible name, never by selector, so the workflow survives a vendor
UI update.

Live: **https://synforma.netlify.app** (the production build of `main`).

## Try it

| Route | What |
|---|---|
| `/` | The site (`/thesis` for the long form) |
| `/demo` | Mission Control: the whole loop against the bundled CRM |
| `/employee` | Employee view: do the workflow yourself with the Synforma overlay |
| `/graph` | Work Graph as a 2D process map: Workflow, Application, Runs and Evidence lenses, with the 3D scene behind a toggle |
| `/science` | Barrier model, intervention registry, evidence classes, decision policy, citations |
| `/settings` | Planner and decision-model preferences, agent connections with the action gate to try, assistance and sensing controls, data export / import / delete |
| `/sandbox` | The five demo applications, each usable on its own |
| `/sandbox/crm` | Meridian CRM (fictional CRM) |
| `/sandbox/billing` | Ledgerline Billing (billing-dashboard replica) |
| `/sandbox/data` | Nimbus Data Console (developer-console replica) |
| `/sandbox/erp` | Atlas ERP (enterprise-ERP replica) |
| `/sandbox/assistant` | Lumen Workspace (AI-assistant workspace replica) |

Everything runs in the browser against a same-origin iframe. All state lives in localStorage. Nothing
leaves the browser except calls to the optional planner and decision routes.
An optional endpoint for agents in other programs is off by default (below).

## Quick start

```bash
cd synforma
npm install
npm run dev
# http://localhost:3000        the site
# http://localhost:3000/demo   Mission Control
```

Node 20 or newer. No database, no required secrets.

### Optional: language-model planner

Without a key Synforma runs the **heuristic planner** (deterministic, lexical; the UI says so). To let
a language model parse objectives, map requirements to fields, name barriers and phrase assistance:

```bash
cp .env.example .env.local
# set ANTHROPIC_API_KEY  (Claude; default model claude-opus-5-6, override with ANTHROPIC_MODEL)
# or  OPENAI_API_KEY     (OpenAI; default model gpt-5-mini, override with OPENAI_MODEL)
# or  GEMINI_API_KEY     (Gemini; default model gemini-2.5-flash, override with GEMINI_MODEL)
# or  XAI_API_KEY        (Grok through xAI's API; default model grok-4-fast-non-reasoning, override with XAI_MODEL)
```

The default Claude model requires 30-day data retention at Anthropic, so an organisation on zero data
retention sets `ANTHROPIC_MODEL=claude-opus-5-5`.

When several keys are set the first of Claude, OpenAI, Gemini, Grok wins; `PLANNER_PROVIDER=claude|openai|gemini|grok`
pins one. Each of the four planner jobs can have its own model, and open-weight models on a server with an OpenAI-compatible API
can be added by name (`docs/OPERATIONS.md`, "Models per job and named endpoints"). OpenAI and Grok share one provider (OpenAI-compatible chat completions with a JSON-schema response
format; `OPENAI_BASE_URL` / `XAI_BASE_URL` point it at a compatible gateway). Keys are read
only on the server (`app/api/planner`). The browser sees `{ configured, provider, model }` per job from
`/api/planner/status` and nothing else. The model routes answer the site's own pages only and stop at a daily
budget (`docs/OPERATIONS.md`, "Protecting the model routes"). Every reply is validated against fixed Zod schemas and checked for
the known marks of garbled text, invented identifiers and missing requirements; a refused or malformed reply makes the route answer 502 and the client falls back to the heuristic planner, as does
any call that has not answered in time (20 seconds on the server by default, 28 in the browser; `docs/OPERATIONS.md`,
"Time limits of a planner call"). The model's answer is additive: the heuristic's
requirement list stays the executable contract, the model adds titles, constraints, judgment flags and
fills mapping gaps. Where the rules have a plan of their own, which form it ends on, which button commits and what
the commit step fills are theirs: no wording and no mapping of a model changes them. It can improve understanding but cannot invent techniques, citations or statistics. Settings → Planner
chooses Automatic, Heuristic only, Language model or Several readers.

**Several readers.** With `PLANNER_ENSEMBLE` the operator names models that plan side by side with the rules; without any
model, "Several readers" has the rules read in three ways. Where they agree, the plan is used. Where they disagree, Synforma does not choose: no run
enters what is in question or submits the record, Mission Control shows who said what, a person rules, and the plan follows the ruling without asking the models
again. The CRM's default objective has one such disagreement. Off by default. Every model named gets the objective and the field names of the
application, and so does a decision model, when one is configured and not switched off in Settings. An objective without a list is planned only
after a person accepts a reader's list of it (`docs/OPERATIONS.md`, "Several models for one plan"; `docs/ENGINE.md` §5 and §10).

### Optional: System One decisions (Jev)

The engine makes small "which one?" decisions with lexical rules: which control is the renamed one
after a vendor update, which field a requirement refers to, which menu items are safe to try. Where
those rules are unsure, the engine can put a typed question to **Jev**, TypeSafe's System One decision
model, and get one option back with a calibrated probability; Jev never writes text, never plans and
never acts on its own. Four questions exist:

- **Fields and controls during a run.** "Which of these is the field (or the button, menu item, tab,
  link) the plan knew as *Data retention*, or none of these?" A choice at probability 0.8 or above is a
  re-grounding labelled "decided by Jev (p 0.93)" in the log, the change list, the ledger and the
  audit; "none" or a weaker choice leaves the rules' verdict in place. Commit controls are offered only
  for a commit intent, never otherwise. A control the rules would re-ground by its role alone (no word
  of the old name, no hint, no acronym) is put to Jev before the click; the rules' guess is performed
  only when Jev answers "none".
- **Menu items during discovery.** Before discovery tries a menu's items, "would activating this
  immediately commit data?" for each item the vocabulary does not already classify. The probability
  becomes the item's confidence in the Work Graph; an item at 0.95 or above is treated as a commit and
  never tried. The vocabulary's own commits (English and Spanish wording) are never downgraded and never
  put to the model.
- **Requirements during planning.** A requirement no discovered field matches by its words is put to
  Jev with the most similar fields; a choice at 0.8 or above places it, and the probability becomes
  the weight of the fulfils edge. Every requirement is also asked "does this need a person's judgment?";
  at 0.9 or above the judgment flag is added, never removed.

Jev is reached through Cloudflare Workers AI or TypeSafe's API:

```bash
# Jev on Cloudflare Workers AI (model typesafe/jev)
CLOUDFLARE_ACCOUNT_ID=
CLOUDFLARE_API_TOKEN=      # a token with Workers AI read + edit
# or Jev through TypeSafe's API (model jev-latest)
TYPESAFE_API_KEY=
```

Credentials are read only on the server (`app/api/decide`). The browser sees `{ configured, provider,
model, via }` from `/api/decide/status` and nothing else; `/api/decide/status?probe=1` asks the model
one fixed question so the credentials and the route can be checked before a demo (Settings → Decisions
has a button for it). Questions carry control and field names, roles, options, help text, screen headings,
routes and the objective's wording, never a person's typed text. A call that has not answered within 4 s is dropped and the rules
decide alone; after three consecutive failures the run stops asking. Without credentials, or with
Settings → Decisions set to Off, runs behave exactly as before.

### Optional: connect another agent

An agent that runs in another program, such as Claude Code, can check an interface action with Synforma before
performing it. `POST /api/mcp` speaks the Model Context Protocol and offers three tools that answer by fixed rules,
without a model: check the next actions (proceed, ask a person, leave it to a person, or stop), read the rules, and
structure a written objective. It answers 404 until the server has a token:

```bash
SYNFORMA_MCP_TOKEN=        # a random value of 32 characters or more: openssl rand -hex 32
claude mcp add --transport http synforma https://your-host/api/mcp --header "Authorization: Bearer YOUR_TOKEN"
```

The gate is advisory in this stage. It judges what an agent tells it; it cannot see the page and does not control the
agent. Settings → Agent connections shows the status and lets you try the gate. Details in `docs/OPERATIONS.md`,
"Agent connections"; the rules are in `docs/ENGINE.md` §11.

## Five applications, one engine

Mission Control's Connect stage offers five target applications. Every one is a fictional replica of a
category of enterprise software, built for this demonstration and labelled as such in its own footer;
none contains a connector, a selector or any hook for Synforma. Each ships with an objective, a work
context, a simulated vendor update (labels, menus, tabs and DOM ids change) and presenter notes.
`/demo?target=billing` (or `data`, `erp`, `assistant`, `crm`) opens Mission Control on that application.

| Application | Objective | Both UI versions, zero configuration |
|---|---|---|
| Meridian CRM | qualified opportunity from an inbound lead | 5/5 requirements, self-healed |
| Ledgerline Billing | compliant refund for a disputed charge | 5/5 requirements, self-healed |
| Atlas ERP | approvable purchase requisition | 5/5 requirements, self-healed |
| Nimbus Data Console | new table with row level security on and a read-own-rows policy | 5/5 requirements, self-healed |
| Lumen Workspace | assistant project with approved instructions, a knowledge source, retention within policy and a reviewer | 5/5 requirements, self-healed |

The engine changes that made this possible are generic, not per app: discovery keeps prefilled values,
retries rejected fields with values derived from the validation message, reads fields behind toggles in a form,
closes menus it opened and replays a wizard's path instead of reloading it; the planner picks the
terminal commit control, sets selects the objective names outright and ticks acknowledgement boxes on
the commit screen; the runner finds fields a vendor update moved into a tab, skips a "Next" the new
version no longer needs, never re-grounds forward navigation onto "Back", repairs duplicate names,
re-synchronises with a wizard that jumped back (and only then), carries a fill forward when the vendor
moved its field to a later screen of the same form and refuses to drop it on a look-alike field, reads a
capped duration ("30 days or less") and picks the option the objective names; matching treats an
abbreviation as the phrase whose initials it spells ("RLS protection" is "Row level security"); and a
requirement that names an artifact to create ("a policy that allows …") is a field requirement, not a
constraint. `node verify/targets.spec.js` runs
all five.

## Demo in five minutes

Open `/demo`. Mission Control starts in the **simple view**: one screen, three stages.

1. **Connect** happens automatically. The CRM loads in the frame and Synforma lists what its
   interaction layer sees on the home page: roles, names, landmarks. No selectors.
2. **Objective.** The default objective asks account executives to create a properly qualified
   opportunity from a lead: five requirements, one policy constraint. Press **Discover and plan**.
   Discovery crawls the application for about ten seconds (navigation, a menu, a three-step wizard, a
   collapsed section that reveals six fields, a dialog) and never commits. Planning turns the objective
   into a program: requirements with "needs human judgment" flags and a workflow classified Guide /
   Assist / Act per step, with the rationale.
3. **Run.** Press **Run it**. The agent opens the lead, uses the Actions menu and asks you for the amount and
   the close date, which no requirement mentions. It expands the hidden section, fills what the requirements
   ask for, and asks again: **Your call**, decision-maker and funding stage, with the
   options the form offers and none of them selected. Answer both. It acknowledges the data-quality
   dialog and stops: approval required, with every value and where it comes from. Approve. The outcome
   screen is verified: 5 of 5 requirements on the created record, every action audited. The created
   record cannot be undone here, so no Undo is offered for that run. Choose "I will enter it myself"
   instead of answering and the run fills the rest, ends in front of the commit and names the two fields;
   you then submit yourself. Deny the approval instead and **Undo** appears: it puts back the fields
   Synforma filled, as long as the frame is still on that form. Then press **Vendor update** (labels
   renamed, menu becomes a kebab, collapsible becomes a tab, ids change) and **Run again**: the log shows
   each control re-grounded by meaning, the same questions come back under the fields' new names, and
   5 of 5 are verified. Nothing was re-configured. This run asks once more, early: the menu item is now
   called "Create opportunity from lead", and what Synforma saw "Convert to opportunity" do does not
   vouch for a control with another name.

A one-line trust summary shows the claims, the contested count and the contract status. **Details**
opens the **advanced view**: the five-phase layout (Connect, Understand, Act, Guide & Observe, Adapt,
Measure) with the evidence panel, the Autonomy Contract, trust decisions, the ledger and the
demonstration panel. Three scenes worth showing there:

- **Guide.** Open the employee view (`/employee`) and start a run. Move quickly: the friction state
  reads FLUENT and the decision log says DO_NOTHING. On Qualification, look around for competitors
  without opening the disclosure: after a few seconds the state becomes VISUAL_SEARCH and one cue
  appears anchored to "Advanced qualification"; "Why this?" shows the score. On Review, hover "Create
  opportunity", move away, come back: Synforma does not highlight the button (you found it); it states
  the consequence instead. **Get It Done** fills what a requirement asks for, leaves the judgment fields
  and what no requirement covers to you, and stops at approval. After unassisted successes the proficiency panel shows the level and the next
  run favours DO_NOTHING.
- **Evidence and contract.** In Understand, every requirement is an organization-approved claim, every
  field a live observation, every mapping a model inference with its confidence. Edit the objective so
  requirement 2 accepts "Signed or Countersigned" and re-plan: the claim becomes contested (the
  interface offers Unknown, Requested, Approved, Allocated), the trust decision for Qualification reads
  **Stop**, and Act refuses that step until a person resolves it. The Autonomy Contract reads: read and
  reversible writes automatic, consequential writes ask, destructive never. Class C cannot be set to
  automatic.
- **Teach by doing.** In Guide & Observe choose "Teach Synforma this workflow", perform it once (the
  controls you use are recorded, never what you type), stop. Synforma reconstructs the steps, marks what
  needs judgment, asks up to three clarification questions and versions the workflow (governance
  "reviewed") when you adopt it. Act runs on the adopted version.

Measure shows "Still learning" until five runs by people exist; agent runs never count. Run the
synthetic users or complete a human run to see it fill in, labelled as simulation where applicable.

The reaction to aim for: *You didn't configure this? No. You didn't build the walkthrough? No. You
didn't tag the UI? No. It figured out the workflow itself? Yes.*

## What is real and what is simulated

Real: the universal interaction layer (semantic DOM snapshot, grounding, driver), autonomous discovery,
objective parsing, workflow inference, Guide/Assist/Act classification, execution with approval gates, judgment fields that only a person decides, and
audit, outcome verification, human observation with pointer and keyboard-metadata sensing (never typed
text), an observable friction taxonomy, DO_NOTHING as a first-class decision, intervention scoring and
composition, proficiency fading, Get It Done, control/treatment cohorts, synthetic users, metrics
computed only from stored events, an admin system-vs-human diagnosis, semantic self-healing across the
sandbox's two UI versions, and the trust layer: evidence claims with contradictions that stop autonomy,
an Autonomy Contract per workflow, a provenance ledger with undo of unsubmitted fills, and teach-by-demonstration with
versioned, governed workflows. All of it is exercised end to end by the scripts in `verify/`.

Simulated or absent: the target application is a bundled sandbox (Meridian CRM) and its "vendor
update" is a switch. The interaction layer drives only a same-origin iframe, so third-party applications
(SAP, Stripe, Supabase, Salesforce) cannot be reached yet; the connector tiles on the site are roadmap.
There is no backend: all state is in one browser's localStorage, single tenant. The language-model
planner and the decision model are optional; the heuristic planner is deliberately simple. Synthetic users are the runner with
capabilities switched off and are labelled as simulation everywhere. No statistics are fabricated:
metrics return null until enough stored runs exist, citations come only from
`lib/synforma/science/citations.ts`, and Synforma never infers emotion, personality or employee worth.
Imported stimulus analyses (Science page, research use) are an encoding model's predictions about the
screens a run showed, the predicted response of an average subject, not measurements of people. See
`docs/ROADMAP.md`.

## Documentation

- `docs/ARCHITECTURE.md` — layers, runtime topology, module map, data model, trust properties, the
  five knowledge layers, design language, sandbox specification
- `docs/ENGINE.md` — decision rules (discovery, grounding, planning, execution, observation, adaptation,
  evidence, trust, ledger, demonstration) and the API reference per module
- `docs/OPERATIONS.md` — deploy, environment variables, verification, privacy model, threat model,
  event schema
- `docs/ROADMAP.md` — where this stands and the platform plan

## Verification

```bash
npm run typecheck && npm run lint && npm run test:unit && npm run build   # static checks and the unit specs (no key, no browser)
npx playwright install --with-deps chromium                               # once; or set CHROMIUM_PATH
npm run test:e2e                                                          # every browser spec against a production server
npm run verify                                                            # all of the above
```

`node scripts/ci/run-e2e.mjs --only engine,friction,epics` runs the engine checks alone (discover → plan →
act → self-heal → observe a scripted human; friction states and DO_NOTHING; evidence, contradictions,
the Autonomy Contract, ledger undo, Get It Done, demonstration → workflow). CI runs the same commands on
every pull request, builds the container image and publishes it with a signed provenance attestation.
Details in `docs/OPERATIONS.md` and `CONTRIBUTING.md`.

## Brand

Synforma (sin-FOR-ma) is a working brand name pending trademark and domain clearance. Tagline:
*Intelligence for becoming.*

## Repository

This repository was split out of `goinghamm9/Experimentation` (folder `synforma/`) on 2026-09-21 with
its full history. Production is the Netlify project `synforma`, which builds `main` from this repository;
the operations guide covers hosting, environment variables and verification.
