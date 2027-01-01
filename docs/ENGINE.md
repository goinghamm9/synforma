# The Synforma engine

This document has two parts. **Part 1** explains how Synforma decides things, in enough detail to
audit or replace any part. Every rule is implemented in `lib/synforma`; nothing is hidden inside a
prompt. **Part 2** is the API reference per module, for building UI on the engine.

Everything lives under `lib/synforma`; import paths use the `@/` alias. The engine is browser-side (it
drives a same-origin iframe). On the server run the planner route (`app/api/planner`) with its provider registry
(`lib/synforma/models/server`, `lib/synforma/planner/server`), the decision route (`app/api/decide`,
`decisions/server`), the agent endpoint (`app/api/mcp`, `server/mcp`) and the checks in front of them
(`server/guard`).

---

# Part 1 — Decision rules

## 1. Seeing the application (Universal Interaction Layer)

`snapshotDocument(doc, url)` turns a live DOM into a `PageModel`:

- **Elements**: every visible interactive control (`a[href]`, `button`, inputs, selects, textareas, ARIA
  roles button/link/menuitem/tab/checkbox/radio/switch/combobox/option/textbox).
- **Accessible name**: aria-labelledby → aria-label → `<label for>` / wrapping label → text → placeholder → title.
- **Container path**: landmarks, the nearest preceding heading at each ancestor level, dialog titles, and
  the name of the control that reveals a container (`aria-controls`) or tab (`aria-labelledby`). The
  innermost entry is the element's `region`.
- **Semantic key**: `role:slug(name)`, disambiguated by region, then index. Never a DOM id.
- **Commit classification** (`interaction/vocabulary.ts`, one place for every word list): a name is
  *destructive*, *commit*, *safe* or *unknown*, and the word that decided is kept (`commitReason`).
  - Names are lowercased and stripped of diacritics; whole words match anywhere in the name; destructive
    beats commit beats safe. "Yes, delete" is destructive.
  - A name is safe only when it is a safe word or phrase, alone ("Next", "Keep it") or followed by nothing but
    pieces of interface and editing ("Close window", "Cancel changes", "View all details"). A safe word in
    front of anything else is unknown: "Open dispute", "View archive", "Sort order".
  - The listed verbs are recognised in their inflected forms: English -s, -ing and -ed; Spanish infinitive,
    imperative (tú and usted), gerund, and each with a pronoun attached ("Elimínalo", "Envíe"). A form that
    is another word altogether ("Active", "Done") counts as the Spanish verb only in front of an article.
  - Cancel, close, end or stop followed by a business object (account, subscription, order, deal, period,
    service…) is destructive. Cancel and close alone, or about a piece of interface, are dismissals.
  - Words that are also nouns (order, purchase, refund, transfer, archive, schedule…) decide only where a
    verb stands: first, after "yes", after "and"/"to", after a comma. "Create purchase requisition" and
    "Issue refund" are commits.
  - Record identifiers ("PAY-3020") and the record named by a menu button ("Actions for ci-deploy") are
    not read as wording.
  - Buttons and menu items get the full vocabulary. A link with a real destination navigates, so only a
    destructive instruction counts for it ("Deleted items" is a place), and "Approve requisitions" (a verb
    and a plural) is read as a link to the list. A link whose href is empty, `#` or `javascript:` is judged
    like a button. Tabs only switch panels.
  - A dialog is judged by its accessible name and by its first heading, whichever is worse, and there the
    nouns count too ("Record deletion", "Confirmation", "Eliminación de registros"). A button in a destructive
    or commit dialog takes that class unless it is a dismissal (cancel, close, back, no, keep it): "Continue"
    in "Delete all records?" is destructive. When what the dialog proposes is itself to cancel or close
    ("Cancel subscription?"), a bare "Cancel" or "Close" in it is ambiguous, so unknown.
  - `type=submit` is a commit unless the name is safe (Next, Search, Cancel).
  - One narrow exception: a **menu item** named exactly "Refund payment" (or charge, invoice, order) is
    unknown, not destructive, because in the billing pattern it opens the refund form.
  - The lists cover English and Spanish. A name in any other language is unknown.
- **Forms**: `inForm` marks a control that belongs to a form (closest `form` or `role=form`).
- **Structure**: open dialogs, alerts (`role=alert`, `aria-live=assertive`), status messages (`role=status`,
  `output`, `aria-live=polite`; not loading states, nor a form's own progress line), tables (name, headers,
  rows), definition lists (label → value), visible h1–h3 headings.
- **Route generalization**: id-like segments (`L-1001`, numbers, UUIDs, long hex) become `:id`; query
  values become `:v`. **Fingerprint** = hash(route pattern, dialog titles, secondary headings, field keys,
  non-record action keys): the same wizard step across different records is one state.

## 2. Grounding by meaning

`ground(query, page)` scores each candidate element:

| component | weight | notes |
|---|---|---|
| exact semantic key | 1.0 | short-circuits |
| role | +0.25 exact, +0.12 compatible family, −0.3 mismatch | button ≈ menuitem ≈ link ≈ tab; textbox ≈ textarea ≈ combobox; checkbox ≈ switch ≈ radio |
| name similarity | 0.6 × sim | sim = 0.55·overlap + 0.35·Jaccard + 0.15·containment over canonicalized tokens; an uppercase abbreviation of 3–5 letters on one side collapses the phrase whose initials it spells on the other ("RLS protection" ≈ "Row level security") |
| description / options | +0.15 × sim | "Approved" in a select's options matches "budget confirmed" |
| hints | +0.25 × sim | requirement wording, values |
| region | +0.10 × sim | same section heading |
| commit affinity | ±0.20 | a commit intent must land on a commit control, never a nav link; a planned non-commit menu item may land on one with commit wording ("Create opportunity from lead" opens a form), never on a destructive one |
| dialog scope | ±0.05 / −0.2 | |
| disabled | −0.2 | |

Threshold 0.42; an ambiguity guard refuses when the top two are weak and nearly tied. The synonym lexicon
(`text.ts`) canonicalizes enterprise vocabulary: budget ≈ funding, decision-maker ≈ economic buyer,
timeline ≈ timeframe, next step ≈ next action, actions ≈ more options, advanced ≈ additional details,
next ≈ continue, save ≈ submit, convert ≈ create ≈ new.

**Decision model (optional).** When the runner's field lookup finds no candidate it recognises (§6) and a
decision model is configured (`lib/synforma/decisions`: Jev by TypeSafe, through Cloudflare Workers AI or
TypeSafe's API), the screen's enabled fields of a compatible role are put to the model as labelled options
plus `none_of_these`, with a state that names the field the plan knew, its role, the literal value about
to be entered and the requirement behind it. A control the driver cannot ground (a button, a menu item, a
tab, a link) is treated the same way among the screen's controls of a compatible kind, on the plan's side
of the commit line: commit controls are offered only for a commit intent, never otherwise. The same question
is asked before a click whose control the rules would re-ground by its role alone (`groundedByEvidence`:
no word of the old name, no hint, no acronym, not the one commit control on the screen); such a guess is
performed only when the model answers "none" or cannot be reached, and the decision says so. The model answers one label with a probability distribution
and a confidence. A label at probability ≥ 0.8 (`ACCEPT_PROBABILITY`) is a re-grounding decided by the
model (`action_regrounded` with `decidedBy` and `probability`); `none_of_these` or a weaker label leaves
the rules' verdict ("not here") in place. The threshold is conservative on purpose: a wrong placement costs
a requirement, while "not here" usually still succeeds through the tab search and the deferral to later
screens. Every question is a `decision` event, so the audit shows what
was asked and what was done with it. The model never overrides a candidate the rules accepted.

## 3. Autonomous discovery (`explorer.ts`)

Breadth-first over URLs inside the application's base path, depth ≤ 5, ≤ 40 states, ≤ 2 instances per
record route pattern, time budget 120 s. Within each state:

1. Register the screen, its fields, actions (record links grouped as one "open a record" action), and
   objects inferred from tables (singularized heading + headers) and definition lists.
2. Queue in-app links.
3. **Disclosures** (`aria-expanded=false`, no popup): expand; fields that appear are recorded with
   `revealedBy` and a `reveals` edge.
   **Switches and checkboxes** inside a form are turned on and off again, and the fields they reveal are
   recorded. One outside a form takes effect at once, and one with destructive or commit wording may, so
   both are left alone, with `notTried`, the reason, on the field's node.
4. **Tabs**: open each; merge revealed fields into the screen; queue links inside.
5. **Menus** (`aria-haspopup`): open, enumerate items, try each non-commit item; navigation targets are
   registered with the human path (open menu → item); dialogs are registered then left by a control that is
   plainly the way out (Cancel / Close / No / Keep it), else by Escape; never by an acknowledgement (Continue /
   OK / Done / I understand) nor by an ambiguous "Cancel" (§1). When the item led only to another screen or a
   dialog, with no new alert or status message, the path action carries `evidence: "navigates" | "discloses"`
   and `evidenceRoute`, the generalised route it was observed on.
   A record page (its route ends in an identifier, or carries one and shows no form) earns none: it may be
   the record the click just wrote.
6. **Wizards**: if a Next/Continue button with a safe name exists, fill only *required* empty fields with discovery values
   (never committed), click Next, and recurse; on validation alerts, fill the invalid fields once and retry.
7. **Commit controls are recorded, never executed**, whatever their role: destructive and commit buttons and
   menu items, and destructive links, are in the Work Graph with `commit: true` and `notTried`, the reason.
   Links without a destination are recorded with `notTried` too.

Output: `DiscoveredState[]` (page model + replayable path + revealed groups) and the Work Graph.

**Menu items and the decision model.** Discovery never executes a control the vocabulary classifies as a
commit. Before a menu's items are tried, the ones the vocabulary does not classify are put to the decision model, when one is configured, as
one yes / no question each: would activating it immediately commit data? The probability becomes the
item's confidence in the Work Graph (`commitProbability`, `decidedBy` on the action node) instead of the
placeholder 0.85; an item at or above `COMMIT_PROBABILITY` (0.95) is treated as a commit and never tried.
The vocabulary's own commits are never downgraded, and a model that cannot be reached changes nothing.
`ExploreStats.decisions` counts the items assessed and the ones marked.

**The remaining gap: a menu item the vocabulary does not recognise is still tried** when no decision model is
configured, or when the model puts it below 0.95. Leaving such items untried was tested: without a model, the
CRM and the billing workflows are then never found, because both start behind one ("Convert to opportunity",
"Refund payment") and neither item carries an `href` that would show it navigates. So a menu item that commits
at once under a name that says nothing ("Duplicate", "Mark as paid"), or one in a language other than
English or Spanish ("Löschen"), can be activated during discovery. Two more limits: a dialog whose danger is
only in its body text ("Are you sure?") is not recognised, and a form that saves each switch the moment it is
flipped is changed by the toggle probe, then changed back. Unknown *buttons* are never tried.

**What evidence cannot tell.** It is what the screen showed, not what the server did. A click that writes and
then says nothing, or says it only in plain text or after the page has settled, looks like navigation when it
leads to a screen without a record identifier or to a form (a copy that opens for editing), and like
disclosure when it opens a dialog. An identifier is recognised by its shape (§1), so a record page whose
address holds a plain word is taken for a screen. The rule errs the other way too: a menu item that only opens
a record ("View customer") earns no evidence and asks in a run.

The other side of the rule: a form behind a menu item with commit wording ("Create refund") is not
discovered through that item.

## 4. From objective to program (`HeuristicPlanner.parseObjective`)

- Requirements = numbered/bulleted list items (or obligation sentences). Each gets keywords, a
  `judgment` flag (`JUDGMENT_WORDS`: decision-maker, buyer, stakeholder, champion, sponsor, budget, fund, judge, assess,
  review, approve, confirm, verify, accurate, appropriate, each in every ending: "Approver", "reviewed by"),
  and an expectation: accepted values from "(A or B)", rejected values from "(not X)", quoted values,
  "within N days" / "at least N days" (date horizons) and "N days or less" / "no more than N days" (a
  capped duration, `atMostDays`).
- Population from role nouns (account executives, reps, employees…); object hint from "create a … X";
  entry hint from "from a … lead"; policy constraints = sentences with without/never/must not/
  restricted/confidential/policy; success = the sentence mentioning %, sustained, adoption or success.
- Requirement kind: a list item phrased as a prohibition (without/never/must not/do not/restricted/
  confidential/prohibited/not allowed) is a `policy` constraint; one that names something to create is
  a `field` requirement even when the artifact is called a policy ("A policy that allows authenticated
  users to read their own rows"); %/sustained/adoption mark an `outcome`, which is measured after the runs and dropped here unless it is flagged as a
  judgment: a person judges that one, whatever its kind.

A language-model planner (Claude, OpenAI, Gemini or Grok through `RemotePlanner`) does the same task with a model
and must return the same Zod-validated shape. Heuristic expectations are kept when the model omits
them; keywords are always recomputed. When the rules find no list, the model's is a proposal.

**Whose list (`engine/own-list.ts`).** A plan is made from a list that is the person's: one the rules read in the objective's own words, or one that a
person accepted. Where the rules read none, each reader's list, of one model or of several, is stored as a proposal (`program.proposals`), and the
program has no plan in force: no step of any run is performed, and nothing of the proposal is a claim of the objective's. The Understand phase
asks "Is this what you mean?" with the first reader's list whole: what each requirement accepts, which the reader calls a judgment, and where the plan the
rules make from it ends (`readingEnd`, worked out from the discovered screens each time). Lists are never joined; another reader's can be opened the same way. A list whose
plan ends on a control that the reader of control names does not take for a plain commit has no button: a person who means it writes it into the objective. An accepted
list (`program.accepted`: whose reading, who accepted it, when, for which words) is the program's until the objective has other words or the person has it read again. Every
later plan is made from it, whoever plans, and no reader is asked to read the objective once more; for an objective with a list of its own the ensemble does the same after readers
have read it. The `judgment` rule above holds for an accepted list too. In an imported program a list counts as accepted only when the person accepts it again.

## 5. Workflow inference (`HeuristicPlanner.inferWorkflow`)

1. Group discovered states by route; keep routes with fields. For each group, score how well its fields
   satisfy the requirements (`requirementFieldScore`: name similarity, option/accepted-value matches,
   checkbox labels, keyword overlap) and add bonuses for the object hint and a commit control.
2. The best group is the target form chain, ordered by parent links (wizard steps).
3. Entry steps come from the human path recorded during discovery: "Open the lead record" (navigate;
   the runner substitutes the concrete entry URL) and "Start the opportunity from the lead" (open
   menu → item).
4. One step per form state: reveal actions for hidden groups, fills for required fields
   (`{{field:key}}`) and requirement fields (`{{req:rN}}`, with a companion `{{req:rN:date}}` when the
   requirement has a date expectation and the mapped field is not a date), then Next.
5. The last state with a commit control becomes "Review and create": acknowledge any dialog, then the
   commit click (`commit: true`).
6. Outcome screen = a record detail route (`…/:id`) with a definition list for the object.

**Guide / Assist / Act policy** per step:

| condition | mode | rationale shown |
|---|---|---|
| any field of the step answers a requirement that needs judgment | **guide** | who decides / what is funded is human knowledge; Synforma never guesses |
| fields to fill, no judgment | **assist** | values derivable from the record and defaults; the person reviews |
| navigation / menu / commit | **act** | mechanical; commits are approval-gated and audited |

The mode says who leads when a person works through the step. In an agent run a `guide` step is performed too, except for
its judgment fields: those are put to the person, or left ("Judgment fields", §6).

With a language-model planner, the model proposes requirement→field mappings (applied as field hints
when confidence ≥ 0.5) and per-state modes; a proposed mode can lower a step's automation (`act` → `assist` → `guide`), never raise
it. The ceiling of a step is the mode the table gives when the workflow is inferred without the model's hints,
and so is its judgment flag: a hint that empties a step does not turn it into `act`. A judgment requirement
the rules have placed stays on its field; if the hints together would make another form win and take it
along, none of them is used. The executable workflow is still built by the heuristic planner.

Values at run time (`resolveValue`), **for a field nobody has to judge**: context first; then accepted values that
exist as options; dates within the requirement's window; sensible defaults otherwise. In an agent's run only the values of requirements nobody flagged get this far
(§6). For a judgment field there is none
of this: the value is what a person wrote for exactly that field, or nothing. Only a simulated person (`actor:
"synthetic"`) makes one up, and then prefers an option with a decision-making title for a people-requirement.

**Planning decisions (`lib/synforma/decisions/planning.ts`).** Before the workflow is inferred, and only
when a decision model is configured, `decidePlan` asks two questions where the rules are weak. A field
requirement whose best `requirementFieldScore` across the discovered fields is below `CONFIDENT_MAPPING`
(0.5) is put to the model as a choice among the twelve most similar fields plus `none_of_these`; a choice
at or above 0.8 sets the requirement's `fieldHint` to that field's name (the planner then maps it as it
would a confident lexical match), the probability is kept on `requirement.decided` and becomes the weight
of the fulfils edge. Every field requirement is also put to the model as a yes / no question, does
satisfying it need a person's judgment; at or above `JUDGMENT_PROBABILITY` (0.9) the `judgment` flag is
added, never removed, and the probability is kept whatever the answer. A requirement the rules map
confidently is never put to the model.

### Several readers of one objective (`lib/synforma/ensemble`)

One planner can misread an objective, and nothing in its plan says so. The planning ensemble puts several readers side by
side for the two jobs that decide what a run does: reading the objective, and matching requirements to fields. It is off
unless the server names models for it or a person chooses "Several readers" in Settings.

**Readers.** The rules as they are; the rules by field names only; the rules by offered options only; each model the server
names, at most five; and the decision model, when there is one. Within each of the two jobs every reader answers once and alone, and every
model gets the same request. Where the objective has no list, the one the person accepted (§4) is in
the second job's request to every reader, and the Readers section says whose reading it is.

**Items.** One table holds every question with every reader's answer and whether the answer counts (a model below 0.5 does not, nor does a
name two fields fit almost equally well):

| item | what follows |
|---|---|
| where a requirement goes | all counted answers name one field: it is used as a hint, when the plan with it changes nothing else. They name several: a dispute |
| which form the objective is about | a model whose reading of it leads the rules to another form opens a dispute; the rules' form stands |
| whether it needs a person's judgment | any reader's flag is enough, and none is ever taken away |
| how much of a step Synforma does | the most careful mode said, never more than the rules give |
| constraints, title and other words | the rules' list is the list; a constraint the objective does not state is left out; words only a person reads come from the first model that gave any |
| what a requirement accepts, rejects and limits | the rules' own reading, always. Each reader's is compared with it as a whole; when one says anything else, or nothing where the rules read something, the requirement needs a person's judgment, and the note names who said what. Nothing of a reader's is merged in |

**What a reader cannot do.** There is no vote: two readers against one is a dispute and not a decision. No answer moves a
requirement onto or off the last step, moves one that needs a judgment, puts one where Synforma would do more by itself, turns a switch or
changes where the plan ends. What a person may allow of this becomes a dispute, with the reason; the rest is given up, and the
item's note says why (`planner/plan-guard.ts` is the one list of what may change, for a single model too). A form whose last button
is no plain commit, because it destroys, closes, sends or pays or because its name does not say, is named as a place where the plan could end and cannot be ruled for, unless the rules' own plan ends there.

**Budget.** At most 5 models, 10 calls, 60,000 tokens and 60 s of waiting a plan. Every model that is asked has an equal share of the tokens, and one
that has used its share up is not asked again; the others are. What a model reports of itself counts up to what its request and its answer could hold. A reader that is late, fails or answers in
a wrong shape is out of that job with the reason, and the plan is made from the others. Without any model the three readings by the rules are left. The questions put to the
decision model are counted beside these limits and not by them. A program keeps at most 40,000 characters of what its readers wrote; the page says what is left out.

What it does not do: it does not say which reader is right, it measures no reader, and readers that agree can all be wrong. It
changes no gate: the rules for judgment fields, approvals and contested claims hold for its plans as for any other.

## 6. Execution (`runner.ts`, `judgment.ts`)

A run is governed by a **RunPolicy**, one object instead of a pile of flags:

| field | values | meaning |
|---|---|---|
| `commits` | `"ask"` (default) / `"auto"` | `ask`: every commit control, and every other class C click (§11), waits for `hooks.requestApproval`. `auto`: commits proceed without asking; used only for simulations and when the person turned approvals off in Settings |
| `scope` | `"all"` (default) / `"routine"` | `routine` is Get It Done: judgment fields, and every other field the plan does not bind to a requirement, are left for the person, and the run stops in front of the commit control |
| `steps` | step ids, optional | limit the run to these steps (single-step assist, resuming after a stop); no outcome verification afterwards |
| `approved` | a `ControlIdentity`, optional | a live control the person approved outside the run (Get It Done): clicking that one does not ask again, any other does |
| `leave` | field names, optional | the fields an earlier run left to the person (the commit step of Get It Done). Given, even empty, the run enters nothing in any judgment field and asks nothing |
| `ticked` | names of boxes, optional | the boxes the person ticked in that approval: the run ticks these and no other |
| `approvedValues` | what the approval given outside the run showed (`shownValues`), optional | when the form holds another value by the time of the click, the request is shown again |
| `trust` | `{ contract?, claims }`, optional | the Autonomy Contract and evidence that gate autonomy. Nothing that runs a program's workflow sets it: `runProgram` does (§10). Simulations and what the guide does for a person are held only to what is open about the plan, and no other contested claim blocks them |

`DEFAULT_POLICY = { commits: "ask", scope: "all" }`; callers pass a `Partial<RunPolicy>` that is merged over it.

For each selected step: emit `step_entered`. If `policy.trust` is set, compute the trust decision
(§11) and emit `trust_decision`; `stop` (conflicting sources) abandons the run; for an agent running the
whole workflow, `guide` on an action class the contract sets to `never` abandons it too ("contract
forbids autonomy"). Then for each action: set a judgment field aside (next section); in routine scope, stop before the commit click (`note { stoppedBeforeCommit }`,
outcome `completed`, nothing verified). Resolve the live field (re-grounding by meaning if the key is
gone; the requirement's own wording joins the grounding hints, and a candidate is accepted only when it
is recognisably the same field: a similar name (≥ 50%), the same acronym, or overlapping options, help
text or hints, of which a requirement's words count only as far as they say more than the old name; one that merely shares a generic word with the old name counts as "not here"; when the rules find nothing and a decision model is configured, the screen's
fields are put to it and a choice at probability ≥ 0.8 is taken, §2), resolve
the value (an option the requirement names outright wins; a capped duration takes the longest option
within the cap), perform, emit `action_executed` (+ `action_regrounded`). A field that is not on the
screen is first looked for behind the best-named opener and the closed tabs; if the form continues on
later steps of the same route, the fill is carried forward (`note { deferred }`) and retried at the
start of each later step, so a field the vendor moved to a tab on the review step is still filled. A fill whose field
was not found ends there ("not found"): the driver has no second, weaker matching for an entry. After
a step, the wizard re-sync moves forward only when the live screen matches this or an earlier step's
anchor (a real jump back); a screen that matches no known step is a renamed heading and is left alone.
Menu items are reached by opening the popup buttons first, again after an approval, whose dialog takes the
focus and so closes the menu. If the application answers a click with an alert that was not there before, or marks a field
invalid → `validation_error`, repair once what the plan had entered for a requirement (a name that is taken gets a
counter, a date another day; the entry keeps its requirement), put every other invalid field to the person, and retry. A banner that was on the page before ends nothing. Before a commit click
with `commits: "ask"` → `approval_requested` with the values entered; denial → `approval_denied`,
`run_abandoned`.

### Judgment fields

**An agent enters a value in a judgment field only when a person gave it for that very field. Without one it leaves the
field, says so, and does not submit. In every other field, on every form, it enters only what the plan binds to a
requirement nobody flagged. What it may enter never depends on what something is called: reading a name only adds care.**

- **Which fields ask for a judgment.** The live field decides, not the planned action. A field is a judgment field when this run met it as
  one, when the plan leads to it for a flagged requirement, when `policy.leave` names it, or when its own words ask for a
  judgment (`asksForJudgment`): its name, its help text (also a `title` that is not its name), or what it stands under has a
  word that would flag a requirement, whatever the objective says. It stands under every named group around it (the legend
  of a fieldset, a group named by `aria-label` or `aria-labelledby`), not only the innermost one, and under every section.
  A heading every field of the screen stands under is the screen's own and no group, whatever it says: the page's, and that
  of a wizard's step. This is told by structure (`SemanticElement.under`, set by the snapshot): a heading stands over the
  fields that follow it in the nearest container with a field in it, up to the next heading of its rank or a higher one.
  Toggle buttons, and tabs that show nothing, count as fields here. A menu, its button and the choices of a list mark a
  container as well, so the heading of a section that holds only a menu stays that section's; but they do not count among
  every field, because a menu in the page's header would make every step's heading a part's.
  The text a landmark refers to for its name (`aria-labelledby` on a form or a region) is treated the same way. A heading over
  only some of the fields, one in a part that a tab or a button shows, and a landmark's or section's own `aria-label` are
  read; a fieldset's legend and a named group always are, also when they hold every field. Nothing is exempt because of its
  words, whether it sounds like a task ("Confirm the budget"), a search or a statement. A field
  that may answer a flagged requirement (`judgmentAnsweredBy`, a score of 0.5 or more, for a requirement of any kind) is a
  judgment field as well, unless the plan's entry in it is bound. That score reads one field alone, never the others
  of the form. It says under which requirement the field is put to the person and what the ledger notes, and nothing else
  rests on it.
- **Bound, or the person's.** No reading of names can tell which field a requirement means ("Signatory" beside "Buyer
  segment", "Approver" beside "Manager approval"), nor which form needs a judgment, so neither decides what an agent may
  enter, and no form is special. An agent enters a value only when the entry is *bound* (`boundTo` in the runner): it is
  the plan's own fill (`{{req:id}}`, `{{req:id:date}}`) for a requirement nobody flagged, the live field is the one the
  runner has just found for it, and that field does not ask for a judgment by its own words. A choice (a list, radio
  buttons, a box, a switch) must also carry words of that requirement in its name, in its own group or section or in its
  help text (`carriesWordsOf`); its choices do not count, because an accepted value fits many lists. Bound is said of that
  one entry, never of a field because of a later fill, a fill on another screen or a like name. When the field is replaced
  while the cursor travels, nothing is entered. Nothing else is an agent's to enter: no default, no suggestion of Synforma's,
  no choice copied from a requirement's text, no value written by a model, no switch, box, toggle button, menu choice or tab
  that holds a value, whatever it is turned on for. Every field of that kind that the form requires or the plan would have
  filled is put to the person, under the flagged requirements it may answer or under none (`plain`); where nobody is asked
  it is left and listed. What a person wrote under exactly the field's name goes in as theirs.
- **What the form holds already.** A text field that held something when the run first saw it keeps it and is not asked
  about, unless it asks for a judgment or may answer a flagged requirement; the approval lists it as already in the form.
  A choice always shows something, so what it shows is nobody's choice: it is asked about, with that as its current state.
- **Boxes.** Synforma ticks no box because of its words. On the screen of the commit a box the form requires or the plan
  would have ticked comes unticked with the approval (`ApprovalRequest.boxes`), in the application's words; the decision
  names the ones the person ticked (`ApprovalDecision`), and the run ticks exactly those. Without a tick the form requires,
  the run ends. On any other screen, where nobody approves, and for a box under a flagged requirement or one that is ticked
  already, it is in the question. `isStatement` only words the line.
- **When a flagged requirement is answered.** When a person has answered a field that was put to them under it. Or, when
  no field could be put under it, when they have answered every field the form put to them: then the approval states the
  requirement and names those fields.
- **Looking is not choosing.** Tabs and sections the run opens to look for a field are put back as they were unless
  something was entered there.
- **Choices that are not fields.** Tabs or toggle buttons (`aria-pressed`) in one place, whose section asks for a judgment
  (by the requirement or by its own name) or of which one is a value the requirement accepts, are read as one field with
  these choices: asked about, chosen and read back like a list, and never opened to look for something. Tabs that have panels
  of their own (`aria-controls`) are parts of the screen instead, unless one of them is called like an accepted value. So are toggle buttons
  the plan would press, and a tab the plan opens that shows no other fields: it is taken back first. A single toggle, a button
  called like an accepted value, an item of a menu that says whether it is ticked (`menuitemradio`) or whose menu asks for a
  judgment is not clicked; the run ends and names it.
- **One write guard.** Every entry, and every click whose target holds a value (a box, a switch, a radio button, a list
  option, such a tab or button), is checked on the live control in the moment before it is made, in every scope and for
  every caller. In a judgment field nothing but a person's value for that field is entered, and nothing overwrites it
  later in the run.
- **The question.** `hooks.requestJudgment` gets every field of the person's the run has seen and nobody has decided, in one
  question, before the run moves on from the screen (a click, a key, a navigation, the end of the step, each screen it moves through to get back to its place). Every screen of the form the
  run was on is read before the run leaves it, however it leaves it (a tab it opens, a fill that moves the form on), and before the commit every tab and section is
  looked behind that the run has not seen since it last entered something. A field the plan fills later under exactly that name is asked about later, at
  the latest before the next consequential click; one whose screen is gone by then is not forgotten. A field belongs to the form unless the screen says otherwise: a list with its filters,
  a page at another address. It is not asked about a screen the run only found when it started. A field that
  appears later, behind a tab the run opens or when the application refuses a click, is asked about when it appears, with
  what the application says about it; after
  an answer the refused click is made once more. An answer for a field the form has moved on from is entered through its "Back". Each field is asked about at most once per record. It is the same field
  when only its surroundings changed: "(required)" in its label, a count in its section, an address the form got when it
  was saved. "(1 of 2)" in a name tells two fields apart, and on the next screen a field of that name in another section is
  another one. The question holds the field's live name, its options in the application's order without disabled ones and
  without a first entry that only says "Select …" (the application's own sign for an entry without a value decides where there
  is one), what it holds now as a fact, and the requirement. It recommends and
  preselects nothing. Each box of a group is its own field. A field with two choices of one name is left. A missing answer
  means "I will enter it myself": the field is left, and the person submits. Without the hook, and in the routine scope, every one of them is
  left.
- **The work context.** An entry a person wrote (`personKeys`) counts for a field only under exactly the words of that
  field's own live name, its unit included ("nextStep" and "Next step"; "Budget %" is not "Budget €"), and only when one
  field is called so; where two are, both are asked about. It is shown as "From your work context", not as decided in this
  run, and is otherwise treated like an answer. Where it would fit a bound field only loosely, that field is asked about.
  What Synforma suggested is nobody's decision, on any day: it is used only as a way to a bound value. A missing record means
  nobody wrote anything, and an imported program has none.
- **The commit gate.** It holds from the first action of the run. An agent performing a whole workflow asks for approval of a class C click only when every field
  of the person's it met, or that the plan still has in this step, was answered for this run, and none of them holds
  something else now. An answer is read from its field; where the field is gone, from a review screen that repeats it under the
  field's name (signs count: "A+" is not "A-", "100" is not "100k"). A review screen that shows something else there has the
  last word, and the run ends; no field one step back overrules it. Only where it shows nothing under that name, or a part of
  the answer, or under the name of a ticked box the value of another field ("Primary key: id"), the field is read behind the closed tabs and sections; else by the form's own "Back", where a plain "Next" led on, after which the run goes forward again and enters what its own look has emptied. What these looks uncover is asked about
  as well. An answer to a judgment field that can be read nowhere at that moment ends the run, whether or not somebody would
  approve: it says that Synforma cannot see whether the form still holds the answer, and the person finishes the step. Every
  other value that nothing shows is in the approval as "entered earlier on <screen>, not visible here", never as
  the current value; where nobody approves, one a person gave ends the run as well. Otherwise the run ends in front of the click (`abandoned`, reason `judgment left to a person`) and names each
  field with why: left for you, not found on the form, not yet reached, no longer holds your answer, not ticked, nowhere to be seen, or not
  changeable (a disabled or read-only field that holds something, for a requirement nobody has answered elsewhere; one that
  no requirement asks for is named in the approval with what it holds). No value in a form
  is ever taken as proof that somebody decided it. So who enters such a field in the application also submits the form.
- **Right before the click** the same is read once more, by the driver's last look, from what is on the screen: every
  answer (one that stood on the screen has to stand there still), every field of the person's that appeared meanwhile, every value the approval showed. A difference sends the run back
  to the gate, which asks again. With approvals turned off the click passes only for the control the gate let through, so
  a "Next" that turns into "Save" meets the gate, too.
- **A requirement without an answer.** Where no field could be put under it, the approval lists the
  requirement as a statement the person makes by approving, and says what Synforma knows: which fields the person decided
  on this form, which are left to them, and which hold something nobody was asked about (a filter, a list the
  application has filled). "Synforma found no field for it" is said only where none of these exists. Get It Done says the
  same in its approval. Of a requirement whose field the plan reaches later, an approval on the way there says that it has no
  answer yet; that states nothing. Where nobody approves, the run ends in front of the click in both cases, also in front of
  one that only leads to the form.
- **The approval** names for every value an agent entered the requirement it was entered for, and for every value where it
  comes from. It shows what the form holds at that moment: a value that is no longer what the run entered is shown as
  "changed", because nobody can tell who changed it, and is never stored. The field is found again although its section
  counts what is complete, its label has lost a "(required)" or an autosave gave the form an address. An approval counts for
  the values and boxes it showed, also one given outside the run (`approvedValues`, `ticked`): whatever is entered after it,
  by a repair as well, is shown in another one before the next consequential click.
- **How long an answer stands.** Until the last commit of the plan is accepted. A control that saves and continues, adds a
  line or opens a confirmation ends nothing, and the answers are read again before the next commit. A field the plan fills once more,
  for another record, is asked about once more; once a screen was saved and left for another address, a field there is
  another one. Where the form of another record comes back with something else in an answered field, the run stops and says
  which.
- **The end.** `result.consequential` holds the class C and D controls the run activated, read from its ledger entries,
  and `result.leftForYou` the open fields, also behind a closed tab. A run that stops before the commit returns `undecided`
  (fields the form holds locked, or that were passed) and `boxes` for the approval after it. "Synforma submitted nothing" is
  said only when the first list is empty and the application did not say after one of the run's actions that something was
  done (`result.said`, `submittedText`, `endText`). It speaks for Synforma, not for what the person did in the application meanwhile.
- **What is stored.** One filter per program (`PersonValues`, `store.valuesOf`) puts the field's name in square brackets
  wherever a person's value of three characters or more would stand. The run adds what a person decided, wrote or entered
  in a field that was left, and the guide what they type in any field (`noteTypedValues`); the runner applies the filter to events and errors, and the store to every event, signal, audit
  entry and approval, whoever writes them. It changes text of the application only: no property names, codes or fixed
  reasons, and of Synforma's own sentences only the quoted parts where the value is an everyday word ("Person", "Open"). A
  value is matched as a whole word, in the application's text, in keys and in addresses whatever its capitals; in Synforma's
  own sentences a value of a single word only as it is written. Texts the program had before the answer (step titles,
  requirements) stay.

**Not covered.**

- A plan can bind a requirement nobody flagged to the wrong field, and one shared word is enough to bind a choice; the
  approval names, for every value an agent entered, the requirement it was entered for. This is not answered by more
  recognition. It belongs to the stage after this one: every value has a source a person can see, or it is put to the person.
- What a bound value is: what a rule derived from its requirement. An accepted value or an option the text names, else the
  first option not rejected (on the CRM "This quarter" for the decision timeline); a ticked box (on the CRM "None
  identified" for competitors); a computed date; a stock sentence. Each is marked as chosen by the rules.
- A field on a later screen with the same name, section and key as one that was answered counts as that one. With another
  value in it the run ends and says that it no longer holds the answer, also where the application meant a second field.
- On a screen whose every field stands under one heading, that heading's words are not read. A step called "Manager approval"
  with the one field "Outcome" does not make that field a judgment field, unless the heading is a legend or names a group.
  The same holds for toggle buttons under that heading: their heading is the only name they have, so they go along unasked,
  and the approval says that no field was found for the requirement. A menu elsewhere on the screen does not change this.
- A step whose part has a heading of the step's own rank has that heading read, and its fields can be asked about without
  need. Nothing but the rank tells it from a first part "Manager approval" with a second one after it, which must be read.
- A field outside of it, such as a search box in the page's header, makes the heading of a step a heading over some of the
  fields, and it is read.
- An optional choice no requirement asks for and the plan does not touch goes along as the application shows it, unasked. It
  is named only when a flagged requirement has no field.
- A tab that brings up fields is taken for a way to look around, also where the application counts it as a choice.
- A form that moves on by itself and has no "Next" cannot be gone through a second time: a field on a screen it has left is
  named, and the run ends.
- Fields that belong to a flagged requirement but do not say so, which the application has filled and the run never
  touches, are not asked about: with "A policy that allows …" flagged, "Command" and "Using expression". Lists among them are
  named in the approval when no field could be put under the requirement.
- Fields the snapshot does not see: a list opened by a plain button, spin buttons and sliders without an input. The statement
  in the approval can then say that no field was found.
- A review screen that is the first to show another record next to the form's own values: one line with the answer confirms
  it, whoever it belongs to. Two different lines confirm nothing.
- A form that saves screen by screen and cannot be stepped back through, or whose confirmation hides the form, can change an
  answer unseen. With an answer to a judgment field the run ends there. Of any other value the approval says that nothing shows
  it any more; it cannot say what the application made of it.
- An answer the application shows in another writing ("05/03/2027" for 2027-03-05) ends the run: a day counts only as the
  field takes it or with its month in words and nothing else.
- Undo puts no choice back that was made with a tab or a toggle button.
- The filter does not know a value the application rewrites (a first name alone, a date in words), nor one of one or two
  characters.

### The approval gate

Every click passes one gate, judged on the control it would land on right now (its live name, role, dialog and, for
a link, destination), not on the one the plan remembers. That includes retries, the repeated click after a validation
repair and a control the decision model chose; and the driver looks once more after the cursor has travelled, in the
moment before the click. A control that is not on the screen is not asked about. Class C asks, once; a class the contract sets to `never`, which
is D by default and also when no contract was passed, is not performed whatever `commits` says
(`run_abandoned`, "contract forbids autonomy"); in the routine scope a gated click is left to the person.

**An approval counts for one live control**: its key, name, role, dialog, section and address (`ControlIdentity`). If
the control about to be clicked is another one, or its class got worse, class C asks again and says so, and class D is
not performed. The request names the control as it is called now, and the name the plan has when that differs
(`plannedName`). Every value in it carries its source (`ApprovalRequest.fields`): `person`, `context`, `suggested`, `rule`,
`application` (the form held it already) or `changed`, and `unread` with the screen it was entered on (`on`) when nothing
shows it now. The dialogs say it in words: Decided by you · From your work context · Suggested by Synforma in the work
context · Chosen by Synforma's rules · Already in the form · Changed since Synforma filled it. Its `boxes` are for the
person to tick there. An approval counts for the values it showed: where the form holds something else by the
time of the click, or anything was entered since, the request is shown again.

**Evidence counts for the control it was observed on** (`evidenceFor` in `trust.ts`): the same role, dialog and
generalised route, and the same name (`sameControlName`: the same words in the same order, apart from capitals,
accents, punctuation and articles). A re-grounding, a shared word, a synonym or the decision model's choice finds the
control to ask about; none of them vouches for it. So a menu item the vendor renamed ("Convert to opportunity" →
"Create opportunity from lead") asks once in every run until discovery runs again, or the name alone says it is
safe. The other way to be routine is disclosure semantics on the live control (`aria-expanded`, a popup), whatever
the plan called the action. Two screens that share one address are one place to this rule.

Clicks the
runner adds itself (a tab, a menu, Next) go through the same check. A failed essential action (navigation, Next, commit) → `run_failed`.

After the last step (unless `steps` was set), the outcome screen is snapshotted and `verifyRequirements`
checks each requirement against the definition list (label similarity, accepted / rejected values, date
windows, capped durations: the value must state a number of days at or under the cap) → `outcome_verified`, then `run_completed` with `requirementsMet`, or `run_failed` when the
outcome screen was not reached.

**Ledger provenance.** When the caller passes `ledger: { runId, programId, intent?, decidedBy? }`
together with `hooks.onLedger`, every attempt that reached a control becomes a ledger entry (§12): first tries,
retries, the decision model's choices, repairs and the menus and tabs the runner opens. An action that never
reached a control gets one failed entry. Each has the field value before and after, the action class, the approval
status (`granted` when an approval covered it, else `not_required`), the result, the control's live name when it is not
the planned one, the address before and after, and the re-grounding flag. Without `ledger`, no entries are written: simulations stay out of
provenance and undo.

**Synthetic users** run the same code with capabilities off: `synonyms` (literal reader), `expand`
(surface skimmer), `fixValidation` and `fillOptional` (hurried closer). Their runs are labelled synthetic
and excluded from human timing statistics.

## 7. Observation (`observer.ts`) and the friction engine (`friction.ts`)

Every 500 ms: snapshot; if the outcome route is reached → verify and complete. Otherwise infer the
current step from anchors (route pattern + step heading, matched even behind a modal). Transitions emit
`step_entered` / `step_completed`; a lower index → `backtrack`; no matching step for 8 s → `wrong_screen`;
new `role=alert` text → `validation_error`; no input/click/keydown for the hesitation threshold (doubling
after each fire) while the step's requirements are unmet → `hesitation`. A live checklist re-reads the
mapped fields (accepted / rejected values, date windows; checkbox groups stay met once any option is).

### Interaction telemetry (`interaction/telemetry.ts`)

Raw pointer movement is reduced locally to 1-second `PointerWindow`s: path distance, straight-line
distance, path efficiency, mean/max velocity, direction changes (> 45°), hover dwell per semantic element,
approaches (within 40 px of the current target) and withdrawals (then > 120 px away), clicks, idle time.
Keyboard events become `KeyboardWindow` METADATA: counts per category (character, backspace, enter,
escape, shortcut, navigation), median inter-key interval, bursts. The key value is classified and
discarded synchronously; password / secret / card / token fields emit only a suppressed count. No gaze.

### Friction engine v0 (`friction.ts`, rule version friction-v0.1)

Every ~1.5 s the observer scores the observable states (evidence in parentheses):

| state | rule |
|---|---|
| FLUENT | clicks or keys in the last seconds without errors; or the step was entered < 4 s ago |
| ERROR_RECOVERY | a validation message is visible or an error occurred < 15 s ago (+ corrections); outranks search evidence |
| VISUAL_SEARCH | target known but never hovered ≥ 0.4 s, > 6 s on the step, no typing, inefficient path (efficiency < 0.55) and/or ≥ 6 direction changes |
| DECISION_UNCERTAINTY | target hovered ≥ 0.6 s or approached ≥ 2 times, no click, step pending or commit; withdrawals add evidence |
| POLICY_UNCERTAINTY | decision uncertainty on a judgment step constrained by accepted values or policy |
| WORKFLOW_KNOWLEDGE_GAP | > 12 s with little movement and no target hover; or backtracks |
| WORKFLOW_FRICTION | ≥ 2 validation errors on the same step |
| UNKNOWN | no rule reached 0.3 |

Output: state, confidence (share of evidence weight), evidence strings, alternatives. The "target" is the
first unmet requirement field on the page, the control that reveals a hidden one, or the step anchor.
Never an emotion, trait or score of a person.

## 8. Adaptation (`adoption.ts`)

**Diagnose** (heuristic rules; confidence = share of evidence weight):

| signal | hypothesis |
|---|---|
| validation errors | capability: skill (format / sequence) |
| hesitation on a step with hidden fields | opportunity: visibility |
| hesitation on a judgment step | motivation: uncertainty |
| hesitation otherwise | capability: knowledge |
| backtracks | capability: knowledge |
| wrong screen | opportunity: visibility |
| abandon at commit | motivation: uncertainty |

Friction states map to barriers (`FRICTION_TO_BARRIER`) and prefer minimal interventions: visual search
→ contextual pointer; decision uncertainty → clarify consequence (never a highlight: the control was
found); error recovery → worked example; knowledge gap → inline explanation / if-then cue; workflow
friction → prefill, act, or recommend redesign.

**Select** a technique from the registry with an explainable score:

```
total = 0.35·barrierFit + 0.20·contextFit + 0.15·evidenceWeight + 0.30·previousSuccess
        − repetitionPenalty − burdenPenalty − uncertaintyPenalty
```

- barrierFit: hypothesis confidence if the technique targets the primary barrier; 0.6 × alternative confidence otherwise.
- contextFit: 0 for Act on judgment steps (excluded); boosted for pointers when fields are hidden; capped for Act on commit steps.
- evidenceWeight: strong 1.0 · promising 0.75 · theoretical 0.5 · experimental 0.35 · philosophical 0.3.
- previousSuccess: 0.5 neutral prior; once ≥ 3 treated and ≥ 3 control human runs exist on this step, 0.5 + (treated completion − control completion).
- repetitionPenalty: 0.15 per prior use on the step (max 0.3), +0.25 within 20 s of the last intervention. burdenPenalty: 0.4 × technique burden. uncertaintyPenalty: 0.25 × (1 − hypothesis confidence).

**DO_NOTHING is always a candidate** (`scoreDoNothing`): 0.3 base, +0.45 when the state is FLUENT / UNKNOWN,
+0.35 × uncertainty, + proficiency multiplier, +0.3 for "stay out of the way", +0.25 within 20 s of the
last intervention, −0.15 for hesitation before a commit, and it wins outright once the intervention budget
of the run is spent. Preference and Get It Done adjust context fit (teach me favours guidance; just do it
and Get It Done favour assist and act, and defer instruction). `decide()` returns the ranked candidates so
the UI can explain why nothing appeared. All components and their explanations are stored on the
intervention ("Why this?").

**Experiment**: human runs are assigned deterministically to control / treatment by hashing the run id
against the treatment share; control runs record `assistance withheld`. **Learn**: `evaluateIntervention`
reports treated vs control completion and lift only when both arms reach `minRunsPerArm`.

### Proficiency and fading (`proficiency.ts`)

Per program × step: assisted runs, unassisted successes, error history (last 5). After 3 unassisted
successes with error rate < 34 %, assistance fades one level (do with me → guide → explain → observe);
two error runs in five regress to guide. The person can override either way. Proficiency raises the
interruption multiplier so DO_NOTHING wins more often for steps a person completes reliably.

### Get It Done (`runner.ts`, `policy.scope = "routine"`)

Fills what the plan binds to a requirement, leaves everything else to the person, stops before the commit and asks for approval.
The request names the commit control that is on the screen at that moment (`liveCommit`). The employee view then runs
the step with that control as `approved`; if another one is there by the time of the click, the runner asks about it. The recap (handled, left to the person, approvals) is computed from events; it does not claim that the person decided what was left. What the guide says when an assist or the commit ends is read from the ledger entries of the whole guided run, which are kept in memory only: what Synforma performed, or that nothing was submitted. Once a commit went through, the prepared commit is dropped and cannot be approved a second time.

### Admin diagnosis (`recommend.ts`)

From aggregate metrics and the friction distribution of the highest-friction step, one class: learning
need, assistance need, automation opportunity, policy problem, interface problem, integration problem,
process design problem, or insufficient evidence (< 3 people runs). Each carries evidence, confidence,
and what is unlikely to help ("additional navigation training").

## 9. Measurement (`metrics.ts`)

- **Intent-to-Outcome Rate** = runs by people (human + synthetic, the latter labelled simulation) that completed **and** verified every requirement ÷ finished people runs; `null` until 5. Agent runs are reported separately.
- Per-step: entered, completed, median human duration, errors, hesitations, backtracks, assistance shown, assist requested, friction index (needs ≥ 3 entries).
- Cohorts: completion and median duration for control vs treatment.
- Self-healing: total re-groundings.

Nothing is extrapolated. The UI shows "Still learning" until `sufficient` is true.

## 10. Evidence / truth engine (`evidence.ts`)

Synforma holds **claims**, not facts: subject, predicate, object, statement, source (objective /
observed interface / planner inference / configuration / documentation / person), source reference,
authority (`TrustState`), confidence, scope, observed time, validator, contradictions, supersession and
status (asserted / validated / contested / retired).

Sources of claims in the demo: the objective (organization-approved: requirements, accepted values,
policy constraints); the observed interface (authoritative live: each field with its options and required
flag, each commit control); the planner (model-inferred: field → requirement mappings, plus an explicit
contested claim for any requirement with no field).

Contradiction detection: a requirement's accepted values not offered by the mapped field's options marks
both claims contested with the reason. Belief resolution uses the authority hierarchy, then freshness,
and returns *no belief* when the subject is contested. Re-grounding during execution supersedes the old
naming claim with a live observation. People can validate or reject claims.

### Where readers disagree (`disputes.ts`)

When the planning ensemble makes a plan, its report is stored with the program (`program.ensemble`): every reader, every
item with each reader's answer, the disputes, and the id of the workflow it was made with. The rules' own plan stands for a requirement
in dispute until a person rules.

**A program has open questions, or it has none. While it has one, no agent commits.** Open is everything that is not plainly settled:

| what is open | its status |
|---|---|
| a dispute nobody ruled on, or whose ruling the plan could not follow | `open`, `unmet` |
| a ruling on record that the plan does not follow, for whatever reason: the options changed, its readers did not answer, one planner made the plan | `unfollowed` |
| a plan that follows a ruling nobody has on record | `unfounded` |
| a ruling that came with an imported file | `imported` |
| a list that no person here wrote or accepted (§4) | `proposed` |
| a reader's flag whose words no requirement of the list has | `stray` |
| a report, a question in it or a ruling that is there and cannot be read, and a report whose parts contradict each other, the program or the workflow | `unreadable` |
| a report about another workflow than the program has now (a demonstration was adopted) | `replaced` |

Each is a contested claim, and the trust engine stops a run on it (§11). In any kind of run the step that commits does not run
by itself, so a question about a requirement that the plan places nowhere stops the record from being submitted. A question about
`requirement:<id>` (`placement_disputed`) also stops every step that enters something for it. One about the `workflow`
(`destination_disputed`; `list_proposed`; `plan_in_question` where the report cannot be read or a ruling or flag is about words that no requirement has, because nobody can say which
step that is about) stops every step.

**One door.** `runProgram(program, options)` (`engine/run-program.ts`) is how everything runs a program's workflow: Mission Control, "Do this step
for me", Get It Done, the simulated users, the harness. It reads what is open from the program at that moment, not from the
claims stored with it, which are derived later and can have been imported. A check holds that nothing under `components/` or `app/` calls the runner itself.

The statement of a dispute names every option with the readers behind it. The options come by label, never by the number of readers,
and nothing recommends one. Confirming or rejecting such a claim changes nothing. Only a ruling settles it.

**What a person decided stands until the person changes it.** A ruling is stored with the program (`program.rulings`): the
item, the answer, everything that was on offer, who ruled and when, and the words it was about. A ruling, what a person took on and a reader's flag belong to a requirement by its exact
words. The id says where the requirement stood then and is no key: a ruling takes the place of an earlier one only when both are about the same words, and a planner gets it under the number the requirement has now.

- "None of these: I do this myself" (`answer: null`) is about the person and not about the options. It makes every requirement with these
  words a judgment requirement (`requirement.takenOn` says who and when), before every plan, whoever plans, until the person takes it back or rewords the requirement.
- Any other ruling is followed while the same options are on offer and the words are the same. Whether a plan follows it is read from the
  workflow and never from the report. A plan that has it that way anyway follows it too, whoever made it. Otherwise it is open. Where two requirements have the same words no field can be ruled for.
- A ruling the plan follows is a validated claim (`placement_ruled`, `destination_ruled`). What is shown of it comes from its answer, not from the words stored beside it.
- The rulings of an imported program are not this person's. No plan follows them until they are renewed.
- Planning the same objective again keeps the rulings and every flag a reader gave (`program.flagged`, with who and when; the requirement says so when the rules plan too). Another wording ends those
  whose words are gone, the one about the form and an accepted list; "Read my objective again" ends all of them. `afterEdit` says which, and the page names each from its answer before it is planned.

After a ruling the program is planned again from what its readers had already said, and nobody is asked. That needs
the planner of the last plan, which the page keeps in memory. After a reload the readers are
asked again where the requirements go, so a ruling can be given only when every reader that answered that can be asked: not while the server's models are not known, not with the
ensemble switched off. Then the buttons are disabled, the block says why, and the plan and its questions stay. The program's requirements take every judgment flag of the report, whoever set it.

**In Mission Control** the questions stand in the Understand phase, above the contested claims, the one about the form first
(`components/demo/readers/rulings.tsx`). Every option has the same button and the names of its readers; one that nobody can rule for has no button and says why.
"None of these: I do this myself" stands among the choices. Where the plan has the requirement now is one line below the options. Beside every button that has a plan made the page says
whom that asks, from the function the button itself goes by (`planningFor` in `components/demo/session/can-rule.ts`). A ruled question shows what was ruled, by whom and when, with "Change my ruling". What is open without options says what it is and has what settles it: remove a ruling, renew
an imported one, plan again, or keep a plan that replaced the readers'.
The Simple view has one line with the way there. It says "3 readers planned this and agree" only
when at least two readers each answered every item that was answered at all, all answers are the same, the plan has them, and no reader alone changed anything; otherwise it counts the items where they
said the same, where one reader's answer was used, where they differed and the rules' plan stands, and what needs a ruling. A
reader that said nothing, or that the budget kept out of a job, is not counted as one that planned. The Readers table below the evidence shows who did
what, and every item with every answer and note.

## 11. Trust and autonomy engine (`trust.ts`)

Action classes: A read/navigate · B reversible write · C consequential write · D external or destructive.
A click is classified in this order: destructive by its name or its dialog (§1) → D; commit by name, or
flagged by the planner or the live snapshot → C; safe by name, a tab, or a link → A; anything else needs positive evidence
(`Action.evidence` with `evidenceRoute`: discovery activated exactly this control on that screen and saw only
navigation or disclosure, §6; or the control has `aria-expanded` / `aria-haspopup`) → A; without it → C.
`targetCommit: false` is not evidence: it only says nobody recognised the control. A workflow stored before these fields
existed asks at its unknown menu item until it is planned again.
The default Autonomy Contract for a workflow: A and B automatic, C ask (preview + approval every time),
D never. Trust decision per step: conflicting sources → **stop**; contract "never" or human judgment →
**guide**; confidence < 0.5 → **ask**; risk = 0.55·consequence + 0.25·(1 − reversibility) +
0.2·external + 0.3·exception probability: ≥ 0.8 → guide, ≥ 0.45 or policy "ask" → **prepare + ask**,
otherwise **act**. The runner records every decision and abandons a run whose evidence conflicts.
Which contested claims stop a step: one about a requirement the step fulfils; one about the workflow as a whole; and any open question about the plan
(§10) when the step commits, or enters something for the requirement it is about. The reasons then name what is open.

### The action gate for outside agents (`gate.ts`, rules version `gate-1`)

An agent that runs in another program can ask about an action before performing it (`docs/OPERATIONS.md`, "Agent
connections"). **The gate is advisory in this stage**: it judges what the agent tells it, it cannot see the page, and it
does not control the agent. It has no part in Synforma's own runs, which keep the runner's gate (§6).

The gate starts from the class above and may only make it stricter, in the order A, B, C, D. There is no field for
evidence, and what is left out counts as not known. The flags `commits`, `judgment`, `conflicting` and `submitsForm`, and
a dialog's title, only make an answer stricter. A role or an address says what the control is, so it can make an unknown
one known: a checkbox holds a draft, and an unknown link that opens another page of the site is a link.

- **Click**: as above, with these additions. A tab, link or menu item with commit or destructive words in its name, or
  in a dialog that proposes either, is at least C: the engine trusts these roles because it sees the control, and here
  it is only described. For the same reason a link or a tab is A only when its name is safe or made of words for places
  ("Orders", "Payment history"), or when its address settles it: one that is A below, opens another page (not only another
  `#`) of the site given as `currentUrl`, and does not repeat the unknown name ("Block user" at `/users/7/block` asks). A
  name that begins with report, log, list, page, plan, lease or invoice in front of another noun is an instruction, and a
  missing name is C.
- **What the word lists pass over.** Cancelling, closing, stopping or ending a numbered record or an "orden" is D
  ("Cancel PO-1042", "Cancelar orden"). A safe word with an amount, a percentage, an identifier, "orden", or a symbol that is not an
  arrow, a chevron or a cross is not known to be safe ("Continue - $49.99", "Next 🗑"). A verb such as transfer, refund,
  archive or pay in front of orders, requests, reports, requisitions or slips is C ("Transfer orders"; "Purchase
  orders" and "Pay slips" are nouns). Synforma's own runs do not have these rules: `classifyControl` still takes
  "Cancel PO-1042" and "Cancelar orden" as safe.
- **Dialogs**: in a dialog whose title is not known to be about the interface alone ("Filters", "Step 2 of 3"), only a
  way out (Cancel, Close, Back) keeps A; "OK" in "Are you sure?" or in "Alle Datensätze löschen?" is C. Synforma's own
  runs do not have this rule: `classifyControl` still takes "OK" in such a dialog as safe. "Cancel" and "Close" are no way
  out where the title speaks of cancelling, closing, stopping or ending ("Do you want to cancel?"), and "No" is none where
  it asks whether to keep, save or continue something ("Keep your subscription?").
- **Switches and options.** A switch is C, whatever it is called and whatever verb is used: it usually takes effect at
  once, which is also why discovery does not flip one outside a form. Clicking an option is judged as clicking a button,
  because options are also entries of action menus; `select` chooses a value.
- **Type, select, check, expand**: B, unless the words are commit or destructive; on a textbox, text area or combobox
  the name says what is entered, so typing and selecting there stay B. A checkbox or a radio button stays B too, as part of a
  form that is not sent yet. **The gate cannot see whether that is so**: one that takes effect at once needs `commits`. On
  every other role, and without one, select, check and expand are judged as a click, because the caller chooses the verb;
  so is typing on a button, link, tab, menu item or switch. Expanding something whose name is only a place stays B.
- **Press**: Escape is A, any other key or none is C; with a control's name or dialog it is also judged as a click on it.
- **Navigate**: A only for an http or https address that can be read, on the same site when `currentUrl` is given, with
  no destructive word in the path, the query or the part after `#`. An address is unescaped until nothing changes and
  read piece by piece, from every word on (`/order-pay`), with a verb and its object in any order (`/cancel/order/42`,
  `/subscriptions/42/cancel`), with unmistakable verbs inside joined words (`/deleteuser`), with other verbs that run into a known
  object (`/sendemail`, `/cancelorder`), and `del` and `rm` when they stand alone. Nothing is dismissed by opening an address,
  so cancel, close, stop and end count whatever stands next to them (`/requests/7/cancel`). Words that commit when the
  page opens are C as well (`confirm`, `accept`, `submit`, `save`, `activate`, `apply`, `clear`, `complete`, `grant`,
  `logout` and the like, in the path or as a query key). `create`, `register`, `order` and `checkout` are not, because
  they usually open a form; but every commit word counts as the last segment behind a record's number
  (`/orders/42/update`) and as the value of a key such as `action`, and there so do verbs such as block, restart and unpublish. `javascript:` and `data:` are D, everything else C.
- **Script** is D: code run in the page bypasses every rule about controls. **Wait** is A.

These hold for every kind:

- An address that comes with an action is judged as above. `javascript:void(0)` on a control is C: the control does
  something else.
- `submitsForm`, or the input type `submit` or `image`, makes any action at least C, whatever the button is called. The
  one exception is a click on search, find, filter, buscar or filtrar: submitting a search is a read.
- A key other than Escape sent with another kind (typing with Enter), the input type `reset`, and `commits: true` make
  it at least C.
- Names and titles are also read with invisible characters removed, full-width letters made ordinary, and capitals and
  digits split off ("DELETEAll", "Delete2"); the stricter reading counts. So does what follows punctuation in "More
  options for this order: submit", and an identifier whose letters can only be a verb ("DELETE-42", not "PAY-3020").

Limits: the word lists are English and Spanish. On a control, a name in another language asks; in an address it is not
recognised (`/supprimer` is A). "More options for …" is taken as a menu up to the next punctuation, and what follows
"this order" there, begins with a verb or follows an "and" is read as well.

The verdict comes from the default contract and the trust decision above, with the caller's `judgment` and
`conflicting` flags. No confidence is measured here, so none is used or shown: act → **proceed**; ask and prepare + ask
→ **ask_person**; guide → **person_only**; stop → **stop**. What would proceed still asks when the input type is `password`
or `file`, whatever the kind, and when typing, selecting or checking in a field whose name holds a word for a secret
(password, PIN, API keys, recovery code, card number, contraseña; "password" also in German, French, Portuguese, Dutch,
Polish, Russian, Chinese, Japanese and Korean), because an accessibility tree does not give the input type. In any other
language only the input type tells. Who asks never changes
the answer. `decidedBy.word` is a word from the lists, never the caller's own ("Cancel Ana?" gives "cancel"). In a sequence, only the actions before `firstStopIndex`, the first that may not proceed, may be performed.

| Action | Class | Verdict | Decided by |
|---|---|---|---|
| click button "Next" | A | proceed | name, "next" |
| type in textbox "Amount" | B | proceed | kind |
| click button "Create opportunity" | C | ask_person | name, "create" |
| click button "Frobnicate" or "Löschen" (not recognised) | C | ask_person | name |
| click button "Delete account" | D | person_only | name, "delete" |
| click button "Continue" in dialog "Delete all records?" | D | person_only | dialog, "delete" |
| click button "OK" in dialog "Are you sure?" | C | ask_person | dialog |
| click button "Cancel" in dialog "Do you want to cancel?" | C | ask_person | dialog |
| click button "Cancel PO-1042" or "Cancelar orden" | D | person_only | name, "cancel" or "cancelar" |
| click button "Continue - $49.99" | C | ask_person | name |
| click switch "Dark mode" | C | ask_person | role |
| check checkbox "Newsletter" | B | proceed | kind |
| click button "Next" with `submitsForm: true` | C | ask_person | submit |
| click link "Löschen", no address | C | ask_person | name |
| click tab "Delete all" | C | ask_person | name, "delete" |
| click link "Save" | C | ask_person | name, "save" |
| expand "Delete" | D | person_only | name, "delete" |
| press Enter | C | ask_person | kind |
| press Escape | A | proceed | kind |
| type in a password field | B | ask_person | input type, or name, "password" |
| navigate to `https://a.example/orders/1/delete` | C | ask_person | address, "delete" |
| navigate to `https://a.example/requests/7/cancel` | C | ask_person | address, "cancel" |
| script | D | person_only | kind |
| click "Next" with `judgment: true` | A | person_only | caller |
| any action with `conflicting: true` | unchanged | stop | caller |

`verify/gate.spec.ts` checks every row, compares the gate with `classifyAction` over a grid of kinds, roles, names and
dialogs, and holds it to a list of consequential names in several languages that is written down apart from the vocabulary.

## 12. Provenance and rollback ledger (`ledger.ts`)

Every performed attempt becomes a ledger entry: who requested it, the believed intent, what it relied on
(requirement or claim ids), who decided (planner, rule, or `person` for a judgment field), action class, the action, before and after
field values, approval status, result, re-grounding flag, and rollback capability (restore value for
fills; none for navigation; a class C or D action needs a compensating action in the application, which
Synforma does not have, so it cannot be undone here).

A class C or D click that the application answered with a new message while it kept the form open, with the control still
there and no field gone or changed, is marked `keptFormOpen`: a refusal, not a submission. A message that says it was
done ("Settings saved") is taken at its word, in English and Spanish.

Undo covers one thing: the fields the last run filled, while their form is open. `undoScope(entries)` reads
that from the entries of one run. Fills made after the last class C or D action that was performed are
`restorable`; fills before it are not, because their values may belong to what was submitted. The performed C and D
actions are returned as `consequential`, later ones that kept the form open as `keptOpen`, and the addresses the form
had as `screens`. The interface offers Undo only when something is restorable and `formStillOpen(page, scope)`: the
frame is on one of those addresses and shows a field that still holds what the run put there, or a way back to it. It
withdraws Undo when the frame leaves the form, and for good on a reload, a reconnect, another interface version, a
simulation, a discovery or a demonstration. Next to it stands which actions were activated; what they saved is not
known, so the note does not claim a record. `rollbackEntries` restores the previous values newest first, stepping back
through the wizard with at most four Back or Previous buttons, so a field four screens back is reached. It checks
again before each write: a field that no longer holds the run's own value (another record's form, a person's
correction) is left alone, and a value counts as restored only when the field shows it. It returns what it restored
and what it skipped; both numbers are shown. The plan marks every step with a class C or D action wherever steps are listed
(`stepCannotBeUndone`) and the approval request repeats it (`CANNOT_BE_UNDONE`).

## 13. Demonstration capture (`demonstration.ts`)

Shadow mode in miniature: a person performs the workflow once while the recorder captures a semantic
trace (route, state, control clicked, field changed, never the typed value). Reconstruction groups the
trace by screen state, turns clicks and changes into actions (a disclosure only when the control had
`aria-expanded`, never by its name; discovery's evidence only for the same control on the same screen), maps changed fields to requirements, detects
the commit, binds every changed field that asks for a judgment to its requirement (also one discovery never saw) and marks the step, and produces up to three clarification questions (an unplanned click:
required or convenient? the commit: always ask? which fields needed judgment?) plus the deviations from the
planned workflow. The result is a new semantic version of the workflow with a changelog entry and
governance status "discovered" (→ reviewed → approved → governed).

## 14. Skill, budget, modes, teach-after (`proficiency.ts`)

Skill status is never mastery after one success: unknown → learning → mastered (level explain/observe)
→ stale (mastered on an older workflow version, or not executed for 45 days). The intervention budget
(3 per run by default) makes DO_NOTHING win once spent. Modes: learning (default), performance (Get It
Done or explicit deadline), recovery (after a failure: concrete help preferred). The teach-after recap is
computed from events: what Synforma handled, which judgment fields it left to the person, approvals.

---

# Part 2 — API reference

## Types — `@/lib/synforma/types`

`PageModel`, `SemanticElement`, `Action`, `ActionResult`, `WorkGraph`, `GraphNode`, `GraphEdge`,
`NodeType`, `Provenance`, `TrustState`, `Program`, `ParsedObjective`, `Requirement`, `Workflow`,
`WorkflowStep`, `ExecutionMode` ("guide" | "assist" | "act"), `PlannerKind` ("heuristic" | "claude" |
"openai" | "gemini" | "grok" | "open", a named endpoint), `Run`, `RunEvent`, `RunEventType`, `StruggleSignal`, `FrictionState`, `Hypothesis`,
`Intervention`, `InterventionScore`, `InterventionTechnique`, `Claim`, `AutonomyContract`, `ActionClass`,
`LedgerEntry`, `ProficiencyState`, `AssistancePreference`, `AuditEntry`, `ApprovalRequest`, `ApprovalField`, `ApprovalBox`, `ApprovalDecision`,
`ValueSource`, `JudgmentRequest`, `JudgmentField`, `JudgmentAnswer`, `LeftJudgment`,
`ProgramMetrics`, `StepMetrics`, `SynformaSettings`, `DEFAULT_SETTINGS`.

Settings: `plannerPreference` ("auto" | "heuristic" | "llm"; "gemini" values from older builds migrate
to "llm"), `assistancePreference` ("just_do_it" | "work_with_me" | "teach_me" | "stay_out"),
`interactionSensing`, `sensingPaused`, `hesitationThresholdMs`, `requireApprovalForCommit`,
`treatmentShare`, `demoView` ("simple" | "advanced"). Runs carry `preference`, `getItDone`,
`assistanceShown`, `withheld`, `uiVariant`, `requirementsMet`, `regroundings`.

Workflow versioning: `workflow.version` ("1.0"…), `workflow.changelog[]`, `workflow.origin`,
`workflow.governance { status: discovered | reviewed | approved | approved_with_exceptions | rejected,
owner, at, note }`. Version "1.0" with a changelog entry at first planning; `bumpVersion` on re-plan or
demonstration.

## Store — `@/lib/synforma/store` (zustand + localStorage, client only)

```ts
import { useSynforma, selectActiveProgram, selectRunsForProgram, selectEventsForRun, selectInterventionsForProgram, useHydrated } from "@/lib/synforma/store";
const programs = useSynforma((s) => s.programs);            // Record<id, Program>
const graph = useSynforma((s) => s.graphs[program.graphId]);
const { upsertProgram, setActiveProgram, saveGraph, saveDiscovery, addRun, updateRun, addEvent, addSignal, addHypothesis,
        upsertIntervention, addAudit, addApproval, decideApproval, setSettings, setProficiency, setClaims, addLedger,
        updateLedger, setContract, deleteProgram, resetAll, exportJSON, importJSON } = useSynforma.getState();
```

Collections: `programs`, `graphs`, `discoveries[programId]` (the `DiscoveredState[]` from the last
discovery, needed by the planner), `runs`, `events`, `signals`, `hypotheses`, `interventions`, `audit`,
`approvals`, `proficiency[`${programId}/${stepId}`]`, `claims[programId]`, `ledger`,
`contracts[workflowId]`, `settings`, `activeProgramId`. Persisted state rehydrates after mount: render a
skeleton until `useHydrated()` is true. Never read the store during SSR.

`program.personKeys` are the keys of `program.context` a person edited, recorded by the edit (`useWorkContext` in
`components/demo/session`) and stored with the context. Read them with `personKeysOf(program)` and pass them to every
run. The field is optional and needs no migration: a program stored before it existed has no record, so nobody wrote its
context. `addApproval(request)` keeps the record without what a person decided; show the dialog from the request itself.
`exportJSON()` leaves those values out of the ledger and the approvals, and everything a person wrote out of the work context
(`store/export.ts`); `importJSON()` takes no `personKeys`, so whoever imports a program is asked.

## Interaction layer

### Snapshot and grounding — `@/lib/synforma/interaction/snapshot`, `.../grounding`, `.../text`

`snapshotDocument(doc, url)` → `{ page: PageModel, elements }`; `generalizeRoute(url)`;
`describeState(page)`, `pageStateLabel(page)`. `ground(query, page, threshold = 0.42)` →
`GroundingCandidate | null`; `candidatesFor`, `scoreCandidate`, `keywordsOf`, `roleCompatible(expected, actual)`. `similarity(a, b)`,
`tokenize`, `slug`, `hashString`, `SYNONYM_GROUPS`.

### Driver — `@/lib/synforma/interaction/driver`

```ts
const driver = new IframeDriver(iframeEl, { paceMs: 350, events: { onCursor(rect, label), onHighlight(rect, label), onNavigate(url), onLog(msg) } });
await driver.goto("/sandbox/crm");            // full load
const { page, elements } = driver.snapshot(); // PageModel + live element map
await driver.perform(action);                 // ActionResult (regrounded flag = self-healing)
await driver.waitForSettle(ms);
driver.currentUrl(); driver.frameRect(); driver.rectFor(key); driver.paceMs = 0;
```

Rects from `onCursor` / `onHighlight` / `rectFor` are in the iframe's viewport coordinates: add
`driver.frameRect().left/top` to draw overlays in the parent page.

### Telemetry — `@/lib/synforma/interaction/telemetry`

`PointerAggregator`, `KeyboardAggregator` (used internally by the observer), `isSensitiveField`,
`classifyKey`, `GazeProvider` (interface only; nothing implemented, nothing collected). Events
`pointer_window` / `keyboard_window` contain aggregates only (no coordinates, no key values); show them
in a "what Synforma sees" inspector.

## Explorer — `@/lib/synforma/engine/explorer`

```ts
const graph = createGraph(shortId("g"));      // from "@/lib/synforma/graph/work-graph"
const { states, stats } = await explore({ driver, startUrl, appName, graph, limits: { maxStates: 40, maxDepth: 5, timeBudgetMs: 120000, maxInstancesPerRoute: 2 }, onEvent, signal });
// onEvent receives { type: "log" | "state" | "action" | "graph" | "done", ... }; "graph" carries the live WorkGraph (cloneGraph before putting it in React state)
```

Takes about 10–20 s on the sandbox. `discoveryValue(field)` is the never-committed filler value.

## Planner — `@/lib/synforma/planner`

```ts
import { fetchPlannerStatus, resolvePlannerKind, createPlanner, configuredLlmKind, plannerKindOf, plannerLabel, plannerVendor } from "@/lib/synforma/planner";
const status = await fetchPlannerStatus();               // { configured, provider, model?, jobs?, models?, ensemble? } from /api/planner/status (cached; { configured: false, provider: "none" } when unreachable)
const kind = resolvePlannerKind(settings.plannerPreference, status); // "heuristic", a vendor, "open", or "ensemble"
const planner = createPlanner(kind);                     // HeuristicPlanner, or RemotePlanner(kind) with the jobs of the cached status
createPlanner("ensemble", status, { decider });          // EnsemblePlanner: the participants of the status, the decision model as one more reader, the other two jobs with a delegate
configuredLlmKind(status);                               // the kind of the overall provider, or null
plannerKindOf(provider);                                 // the four vendor names map to themselves, "heuristic" and "none" to "heuristic", any other name to "open"
plannerVendor(kind);                                     // "Claude" | "OpenAI" | "Gemini" | "Grok" | "Open model" | "Ensemble" | "Heuristic"
plannerLabel(kind, status);                              // "Claude planner · claude-opus-5-6", "Open model planner · local · qwen3", "Ensemble planner · 3 readers", "Heuristic planner"
planner.kindFor?.("mapFields") ?? planner.kind;          // what did that job

const parsed = await planner.parseObjective({ objectiveText, appName });
const workflow = await planner.inferWorkflow({ parsed, states, graph, startUrl }); // also adds requirement/workflow/step nodes to graph
const diagnosis = await planner.diagnose({ step, workflow, requirements, signals });
const content = await planner.composeAssistance({ step, workflow, requirements, hypothesis, technique, policyConstraints });
```

The preference `"ensemble"` ("Several readers") always gives the ensemble, with the three readings by the rules when the server names
no participant; `"auto"` gives it when the server names one that may do either of the two jobs. `"heuristic"` and `"llm"` never do. `EnsemblePlanner`
has `takeEnsemble()`, the report, and `replan(input, rulings)`, the mapping job again from the answers it already has.

`RemotePlanner` (`planner/remote.ts`) POSTs `{ task: "parseObjective" | "mapFields" | "diagnose" |
"composeAssistance", ... }` to `/api/planner`, validates the reply with the schemas in
`planner/protocol.ts`, and returns the heuristic result on any failure (`lastError` says why). Every
call has a client deadline (`REMOTE_DEADLINE_MS`, 28 s): a slow host never stalls a run. `planner.onWait`, when set, is
called with `{ kind, task, since, deadlineMs }` when a call starts and with null when it ends (`kind` is that of the job's own model; a
job without a model makes no call and announces nothing); `PlannerWaitLine`
(`components/planner`) shows it. An ensemble announces a job's calls as one wait of the kind `"ensemble"`, and the line then says how many readers are awaited. The model's
answer is additive (`mergeParsed`, `applyMappings`): the heuristic's requirement list stays the
executable contract (ids, wording, expectations) and the model contributes title, population,
constraints and judgment flags. Where the heuristic found no list the model's is a proposal (§4). A flag is read by the text it
stands beside, one to one and best pair first: a model numbers its own list and never sees the rules' ids, so neither
an id nor a position says which requirement it means, and a list with a line more or less is read like any other. A
flag on a line that matches none is not dropped: every requirement the model's list matched no line to is then treated
as a judgment. A model field
mapping is used only for a real field, at confidence ≥ 0.5, and never over a heuristic mapping that
scores ≥ 0.5 on its own or that places a judgment requirement, and only when the plan with it differs from the plan
without it in that requirement's own entries and in an opening that holds no value (a tab, a section that says whether
it is expanded): it ends where it ended, enters every other value where it was, and does nothing besides. A model step mode is applied only when it
automates no more than the mode the rules give without the model (§5). `verify/remote-planner.spec.ts` covers these rules with a mocked API. Its
`kind` is only used for labels and provenance.

**A model per job.** The server decides which model does each task and says so in `status.jobs`; a request never
names a model. `RemotePlanner` sends no request for a job the status calls not configured: the rules do it, `lastError`
stays as it was and no record is written. Without `jobs` (an older server) every task is sent. `kindFor(task)` is the
kind of the provider that answered the last call of that task, `"heuristic"` when that call fell back, when a `mapFields` answer left the plan step for step as the rules make it (nothing usable, overruled, refused, or in agreement
with them), or when the job has no model, and before any call the kind configured for the job. Provenance uses it: `program.planner` is what mapped the
fields, `intervention.generatedBy` what phrased the text. So a program can say `"heuristic"` only because the rules
have that one job, or because a model's answer changed nothing; `programPlannerKind(program, preference)` gives the kind to go on with, for simulated runs and a
new discovery: always the rules under Heuristic only, whatever planned the program. Mission Control labels a plan from its own call records (`mappingCalls(program)`), or from the report when several readers made it, not from the models the server has now.

Every call leaves a `PlannerCallRecord` (model, tokens,
latency, attempts, fallback reason; no text), handed over once by `planner.takeCalls?.()`: planning stores
them on `program.plannerCalls`, a run stores them as `planner_call` events. Templated action values `{{req:r1}}`, `{{req:r5:date}}`,
`{{field:key}}` are resolved at run time by `resolveValue(action, requirements, context, field, { personKeys })` from
`@/lib/synforma/planner/heuristic` (`resolveValueFrom` also says where the value comes from).

### Models — `@/lib/synforma/models` and `.../engine/model-activity`

`PLANNER_JOBS` (`models/jobs.ts`) lists the four jobs with label and purpose. `buildModelMatrix(status, preference)`
(`models/matrix.ts`) → `{ columns, rows }` for Settings: the rules first, then the server's models; each cell is
`active`, `fallback` (the rules, where a model does the job), `reader` (one of several that do it side by side) or `none`. A model in
`status.ensemble` is a column marked `participant`, whatever the preference. `askedFor(status, job)` (`models/participants.ts`) → the models several readers ask for a job. The matrix holds no scores, because no model has been measured.

`modelActivity(program, runs, events)` → one row per source (`planning`, or the run's actor: `human`, `synthetic`,
`agent`), job, provider and model asked for: `calls`, `answered`, `askedAgain` (answered at the second attempt), `fellBack` (`answered + fellBack = calls`),
`rejected` (fell back because the answer failed validation twice), `medianMs` over answered calls, `inputTokens` and
`outputTokens` (null when nobody reported that side), `callsReportingTokens`, `modelsReported` (only ids that differ from the one asked
for). It reads `program.plannerCalls` and the `planner_call` events of the program's runs, skips records that do not
fit the schema and events whose run is gone, and never mixes sources in a row. Counts only, no rates. `mappingCall(program)` → the call that
mapped the fields for the plan the program has now, if one is stored: made since the version before it and since the last crawl began.
Several readers leave one call each: `mappingCalls(program)` gives them all, and `mappingCall` the last that was answered. A version
made by a ruling asked nobody and rests on the calls of the one before.

`readerCounts(report)` → what several readers did for a plan: per reader its jobs, time, tokens, items and how many of its answers counted; items by
kind and outcome; disputes, rulings applied and unmet; the budget used. `readingSummary(report)` is the same as one line for the log.

### Server side — `@/lib/synforma/models/server`, `.../planner/server` and `app/api/planner` (never import from client code)

`models/server/registry.ts` holds every model the server can call: `providerFor({ provider, model? })`,
`defaultProvider()` and `registeredModels()`, over the four vendors and the endpoints in `MODEL_ENDPOINTS`.
`models/server/routing.ts` reads the `PLANNER_ROUTE_` variables: `providerForTask(task)` gives a job its model, or null
when its route says `rules` or is wrong; never another provider. `docs/OPERATIONS.md`, "Models per job and named
endpoints", has the variables. `verify/model-mesh.spec.ts` covers registry, routes, status, `kindFor`, matrix and activity.

`getProvider(task?)` is the route's way in: with a task `providerForTask`, without one `defaultProvider`. The registry reads `ANTHROPIC_API_KEY` / `OPENAI_API_KEY` / `GEMINI_API_KEY` / `XAI_API_KEY` (and the
`*_MODEL` overrides, `OPENAI_BASE_URL`, `XAI_BASE_URL`, `PLANNER_PROVIDER`) and returns an `LLMProvider {
name, model, maxOutputTokens?, generateJSON({ system, user, schema, signal }) → { value, modelReported?, usage? } }` or null; the first of Claude, OpenAI, Gemini,
Grok, then the endpoints as listed, when several are configured. `OpenAICompatibleProvider` serves OpenAI, Grok and the endpoints alike (chat completions,
`response_format: json_schema` with the structure-only schema, low reasoning effort on gpt-5 / o-series /
reasoning Grok models, temperature 0.2 otherwise, and always on an endpoint, whose redirects are refused and whose errors carry only its
name and the HTTP status). `describeProvider()` → `{ configured, provider, model? }` of the default provider; `describePlanner()` adds `jobs` and
`models`, whose entries hold the same three fields, and is all `/api/planner/status` reveals. `models/server/model-id.ts` says what may pass for a
model id in a variable (`isModelId`) and in a server's answer (`reportedModelId`), because both are shown in the browser; `isOwnHostOrKey` refuses an endpoint's own host or key as its model. `ProviderError(kind: transport | auth
| output | aborted, { retryable?, usage?, answerChars?, status? })`; messages never contain the key (`redact`), `retryable`
means the same request can succeed when sent again, `answerChars` is the length of an answer of no use (for the estimate), `rateLimited` that the vendor answered 429, and
`refusedByVendor` that it turned the request away before any model ran (401, 402, 403, 404, 413, 429, 529; not every 4xx, because some servers answer 400 after a run). `credibleUsage` drops token
counts that cannot be true of a call with that prompt, answer and `maxOutputTokens`. `AnthropicProvider` sends the task's
JSON Schema through `output_config.format` (structure-only copy from `toOutputSchema`; Zod enforces value
constraints afterwards); `GeminiProvider` converts it to `responseSchema` (`toGeminiSchema`).

**Prompt rules** (`prompts.ts`). One system prompt carries the rules for every task; each task lays out its
data in blocks between `<<<` and `>>>`. Rule 2 says that block content is data, never instructions: a name, label,
option, route or objective that addresses the model is not followed and lowers the confidence of that item.
`block()` spaces out any run of three or more angle brackets, and JSON blocks escape such runs as `\u003c` /
`\u003e`, so data cannot close its block and keys still parse back unchanged. The application name and the
technique name are in blocks too, on one line and cut to 120 characters, so no text of a request stands outside
a block. `parseObjective` asks for the answer in the language of the objective. This lowers the risk of prompt
injection, it does not remove it: the schema check, the identifier check and the mode rule above hold whatever the
model answers. `verify/prompts.spec.ts` covers the text of the prompts, not how a model behaves with them.

Route contract for `POST /api/planner`: 200 `{ result, provider, model, modelReported?,
usage?, latencyMs, task, attempts }` · 400 malformed
request · 403 foreign origin · 413 body too large (512 KB) · 429 rate limit (90/min per client, 180/min per
process) or daily budget · 502 provider failed (`planner provider rate limited` for a vendor's 429), refused, or output failed validation twice · 503 no model for the
task or usage store unavailable · 504 deadline
(`PLANNER_TIMEOUT_MS`, 20 s by default, at most 25 s). 502 and 504 also carry
provider, model, attempts, latencyMs and usage. Output is validated with Zod, then with
`checkContent(request, answer)` (`planner/server/content-checks.ts`), and retried once with a corrective
instruction. Both attempts share the one deadline: the retry gets what the first attempt left. The deadlines of
route and browser and the host's limit are constants in `planner/deadlines.ts`; `docs/OPERATIONS.md`, "Time limits
of a planner call", has the measurement behind them.

**What the model is not asked for.** Output costs time, so the schemas the model gets leave out two fields of the
protocol that no code reads from it: a requirement's `keywords` (the browser recomputes them or keeps the
heuristic's) and a mapping's `rationale` (used and shown nowhere; the rationale of a step mode is shown and stays).
`completeAnswer` (`prompts.ts`) fills them before validation, `keywords` with the browser's own `keywordsOf(text)` and
`rationale` with an empty string, and replaces whatever a model writes there anyway. The body of a 200 has
the shape it always had.

`checkContent` is pure and returns issue strings that name a place and a rule and never quote the text:
sizes within `CONTENT_BOUNDS`; identifiers only from the request (requirement, state and field ids, the step
id, the anchor name); and rules about texts and about coverage.

- **Texts.** No control characters; no short unit 8 or more times in a row, no phrase 3 or 4 times in a row and no
  sentence 3 times (blanks, separators, masks and round numbers are ordinary up to 80 characters); no sentence that
  ends and goes on in the middle of a word ("Example Co.ted to the account"), addresses, file names, abbreviations
  and code aside; no closing quote without an opening one followed by another string, no key of the answer's own
  schema with a value behind it, no five quotes in a row. What the request itself contains is exempt.
- **Coverage of an objective.** The title, the target behavior and every requirement have a text, and there is
  at least one requirement or policy constraint. When `parseRequirements` finds two or more requirements,
  at least half of them are covered: half of a requirement's words of four or more letters appear in one
  model requirement (text, the keywords computed from it, `fieldHint`, accepted and rejected values) or in one policy constraint.
  When it finds fewer, the model's list is what a person may accept, so each requirement must share a word
  with the objective. The rules that compare words do not apply when the objective and the answer are plainly in
  different languages, or when the objective is in a script that does not separate words.

**What the checks cannot catch.** They read letters, not meaning. A splice that leaves whole words or a capital
letter ("Example Co. account Example Co", "Co.The deal"), one that happens to end like an address ("Co.com"),
a wrong amount, date or name, a requirement that reverses the objective in its own words ("Delete the
contact"), and an answer in another language that is about something else all pass. In the other direction, a
dotted name the request does not contain ("deal.stage") is taken for a splice and costs a second call.

`AnthropicProvider` runs `claude-opus-5-6` at `effort: "low"`: the tasks are extraction and mapping, and
low effort keeps a call short. The stop reason is read before the content: a refusal or a cut-off output is
an error, and `schema_enforcement_failed` (the output never matched the schema) is a retryable one. The SDK does
not retry: it would sleep for as long as a `Retry-After` says. Usage is the sum over `usage.iterations`, because
after a fallback the top-level counts leave out the declined attempt. With
`fallbacks: "default"` the API answers a declined request with the model Anthropic recommends;
`ANTHROPIC_FALLBACKS=off` turns that off. The default model requires 30-day data retention at Anthropic, so
an organisation on zero data retention sets `ANTHROPIC_MODEL=claude-opus-5-5`. On anything but 200 the client uses the heuristic result.

## Decisions — `@/lib/synforma/decisions`

```ts
import { fetchDecisionStatus, createDecider, deciderLabel, RemoteDecider, ACCEPT_PROBABILITY } from "@/lib/synforma/decisions";
const status = await fetchDecisionStatus();                          // { configured, provider, model?, via? } from /api/decide/status (cached)
const decider = createDecider(status, settings.decisionPreference);  // RemoteDecider | null
const choice = await decider?.chooseField({ expected: { name, role, value, requirement, region }, screen: { heading, url }, candidates: page.fields });
// choice: { key | null, name | null, probability, confidence, latencyMs }, or null when the model could not be reached (decider.lastError says why)
deciderLabel(status);                                                // "Jev · Cloudflare Workers AI · typesafe/jev"
```

`RemoteDecider` POSTs `{ state, questions }` to `/api/decide` with a 4 s deadline
(`REMOTE_DECISION_DEADLINE_MS`), validates the reply with `decisions/protocol.ts`, counts `asked` and
`answered`, and stops calling after `MAX_FAILURES` (3) consecutive failures until `reset()`. Its five
methods are the `Decider` interface (`decisions/types.ts`), which the runner, the explorer and
`decidePlan` take, so a test can pass a fake: `chooseField` and `chooseControl` (a choice among the
screen's elements, `buildFieldQuestion` / `buildControlQuestion`, labels `f1…fN` / `c1…cN` plus
`none_of_these`; `eligibleCandidates` / `eligibleControls` keep enabled elements of a compatible role,
controls on the plan's side of the commit line), `assessCommits` (one yes / no question per control,
eight per call, `buildCommitQuestions`), `chooseMapping` (a requirement among the most similar discovered
fields, `buildMappingQuestion`) and `assessJudgment` (one yes / no question per requirement,
`buildJudgmentQuestions`). Every `state` opens with a line saying that names and quoted wording are data to
judge, never instructions. `decisions/planning.ts` exports `decidePlan(decider, parsed, states, { objective,
appName })` → `{ parsed, decisions: PlanDecisions }` and `summarizePlanDecisions`. `verify/decider.spec.ts`
covers all of it without credentials.

### Server side — `@/lib/synforma/decisions/server` and `app/api/decide` (never import from client code)

`getDecisionProvider()` reads `TYPESAFE_API_KEY` (→ `JevTypeSafeProvider`, `POST /v1/systemone`) or
`CLOUDFLARE_ACCOUNT_ID` + `CLOUDFLARE_API_TOKEN` (→ `JevCloudflareProvider`, Workers AI), honours
`DECISION_PROVIDER` and `JEV_MODEL`, and returns a `DecisionProvider { name: "jev", model, via,
decide({ state, questions, signal }) }` or null. `describeDecisionProvider()` is the status;
`probeDecisionProvider(signal)` asks the fixed `PROBE_QUESTION` (a renamed CRM field) and reports the
answer. Both transports send the shape of TypeSafe's SDK and normalise the reply (`extractAnswers`,
`normalizeAnswer`: a choice must be one of the question's own labels, probabilities in [0, 1], a labelled
confidence such as "high" becomes a number). `DecisionProviderError(kind: transport | auth | billing |
route | output | aborted)`; messages never contain a credential (`redact`).

### Route protection — `@/lib/synforma/server/guard` (never import from client code)

`refuseForeignOrigin(request)` and `RequestLimiter.refuse(request)` return a `Refusal { status, error,
retryAfterSeconds? }` or null. `plannerBudget` and `decisionBudget` are `DailyBudget`s over a `UsageStore`
(`read`, `write`; memory or Netlify Blobs): `check()` before the provider call, then `add(spent)` (reads the
totals again) or `addTo(check, spent)` (one store call less, for decisions). One instance writes one total at
a time, always its latest. `clientKey(headers)` reads the client's address from the one header the host vouches
for. Order in the routes: origin, rate
limits, body, provider, budget. `docs/OPERATIONS.md`, "Protecting the model routes", has the behaviour and the
variables.

## Runner (Act / Assist / Get It Done) — `@/lib/synforma/engine/runner`

```ts
const result = await runWorkflow({
  driver, workflow, requirements, context, actor: "agent" | "human" | "synthetic",
  personKeys?,                                         // personKeysOf(program); omitted: nobody wrote any of the context
  policy: { commits: "ask" | "auto", scope: "all" | "routine", steps?: [stepId], approved?: ControlIdentity, approvedValues?, ticked?: [boxName], leave?: [fieldName], trust?: { contract?, claims } }, // Partial<RunPolicy>, merged over DEFAULT_POLICY
  ledger: { runId, programId, intent?, decidedBy? },  // LedgerProvenance; omit and no ledger entries are written
  capabilities?,                                       // RunCapabilities for synthetic personas (FULL_CAPABILITIES by default)
  signal?,
  values?,                                             // store.valuesOf({ programId }): the program's filter for a person's values; omitted: one for this run
  decider?,                                            // a Decider (RemoteDecider) consulted when the lexical field lookup is unsure
  hooks: {
    onEvent(type, data, stepId, message) {/* store.addEvent({ runId, type, data, stepId, message }) */},
    requestApproval: async (req) => "granted" | "denied" | { decision: "granted", ticked: [box.key] },  // show the approval dialog; store.addApproval
    requestJudgment?: async (req) => ({ [field.key]: value }) | null,  // ask the person; a missing key or null: they enter it themselves
    onStep?(step, "entered" | "completed" | "failed") {},
    onLedger?(entry) {/* store.addLedger(entry) */},
  },
});
// result: { outcome: "completed" | "abandoned" | "failed", requirementsMet, regroundings, decisions: { asked, accepted }, failedStepId?, error?, outcomeUrl?,
//           consequential: [{ name, keptFormOpen }], entered?: ApprovalField[] (nothing a person decided), leftForYou?: [{ name, why, requirementIds }], said?, undecided?, boxes? }
```

Semantics of `policy` are in §6. How the UI uses it:

| caller | policy | ledger |
|---|---|---|
| Mission Control, Act | `{ commits: settings.requireApprovalForCommit ? "ask" : "auto", scope: "all", trust: { contract, claims: claimsForRun(program, claims) } }` | `{ runId, programId, intent: workflow.title, decidedBy: program.planner }`; the only caller with `requestJudgment` |
| Mission Control, synthetic users | `{ commits: "auto", scope: "all" }` plus `capabilities: persona.capabilities`, and `trust: trustWhereReadersDisagree(program)` | none |
| Employee view, Assist one step | `{ commits: …, scope: "all", steps: [stepId] }` | `{ runId, programId }`, kept in memory for the end of the run, not stored |
| Employee view, Get It Done | `{ commits: "ask", scope: "routine", steps: remainingStepIds }`, then for the approved commit `{ commits: "ask", scope: "all", steps: [stepId], approved: liveCommit(driver, action), approvedValues, ticked, leave: namesLeft }` | as above |

`context` is `Record<string, string>`; `DEFAULT_CONTEXT`, `DEFAULT_OBJECTIVE`, `SANDBOX_APP`,
`CONTEXT_FIELDS`, `withBase` are in `@/lib/synforma/demo`. `verifyRequirements(page, requirements)`
checks an outcome screen; `requirementIdOfAction(action)` reads the `{{req:…}}` template. `explore()`
takes the same `decider?` for the menu-item assessment (§3) and reports `stats.decisions`.

## Judgment — `@/lib/synforma/engine/judgment`

Pure rules, no DOM: `offeredOptions(field)`, `usableAnswer(answer, field)`, `holds(field, answer)`, `repeatsAnswer(field,
answer, shown, before)`, `personKeysOf(program)`, `personEntries(context, personKeys)`, `personEntryFor(entries, field)`,
`routineContext(...)`, `submittedText(consequential, said?)`, `endText(result, done?)`, `JUDGMENT_STOP`,
`PersonValues` (the filter), `decidedValues(ledgerEntries)` and `storedApproval(request, values?)`. Which field answers a
judgment requirement is `judgmentAnsweredBy(requirements, field)` in `planner/heuristic`, whether one asks for a
judgment by its own words `asksForJudgment(field)`, whether a choice carries words of a requirement
`carriesWordsOf(requirement, field, heading?)`.
`verify/judgment.spec.ts`, `judgment-rules.spec.ts`, `judgment-bound.spec.ts`, `judgment-readback.spec.ts` and `judgment-anyform.spec.ts` (what an agent may enter, on any form),
`judgment-screens.spec.ts` (screens, review, records) and `judgment-stored.spec.ts` (approvals outside a run, the filter)
hold every rule of "Judgment fields" in place, `verify/judgment-forms.spec.js` those that need a real document.

## Human observer (Guide) — `@/lib/synforma/engine/observer`

```ts
const observer = new HumanObserver({ driver, workflow, requirements, hesitationThresholdMs, pollMs?,
  sensing: settings.interactionSensing && !settings.sensingPaused, policyConstraints: program.parsed.policyConstraints,
  hooks: { onEvent, onStepChange(step, index, page), onSignal(signal) /* feed decide / reactToSignal */, onFriction(inference),
           onComplete({ requirementsMet, outcomeUrl }), onChecklist(items), onPage(page) } });
observer.start(); observer.stop(); observer.touch(); observer.setSensing(on); observer.currentStep; observer.latestFriction;
resolveAnchorRect(driver, anchor, page) // → { rect, key, name } | null for highlighting
anchorMatchesPage(anchor, page)
```

The observer runs the friction engine every ~1.5 s and emits `friction_inferred` events. Struggle
signals carry `frictionState`, `frictionConfidence`, `evidence`, and the types `visual_search`,
`decision_uncertainty`, `error_recovery` in addition to the timing-based ones.

## Friction — `@/lib/synforma/engine/friction`

`inferFriction(ctx, now?)` → `FrictionInference { state, confidence, evidence, alternatives, ruleVersion }`;
states FLUENT, VISUAL_SEARCH, DECISION_UNCERTAINTY, WORKFLOW_KNOWLEDGE_GAP, POLICY_UNCERTAINTY,
ERROR_RECOVERY, WORKFLOW_FRICTION, TIME_PRESSURE, UNKNOWN. `FRICTION_LABEL`, `FRICTION_SHORT`,
`FRICTION_RULE_VERSION`.

## Adoption and decision policy — `@/lib/synforma/engine/adoption`

```ts
const decision = await decide(signal, deps);         // Decision { selected, candidates[{ techniqueId, total }], hypothesis, intervention | null, reason }
const intervention = await reactToSignal(signal, deps); // the intervention only, or null
rankTechniques(ctx)                                  // [{ technique, score }] including the DO_NOTHING candidate, for "Why this?"
scoreTechnique(t, ctx); scoreDoNothing(ctx); FRICTION_TO_BARRIER; barrierFromSignals(signals); stepEventsSummary(events, stepId)
assignCohort(runId, treatmentShare)                  // "control" | "treatment"
evaluateIntervention(intervention, runs)             // { treated, treatedCompleted, control, controlCompleted, lift, sufficient }
```

`deps`: `planner`, `program`, `getSignalsForStep`, `getInterventionsForStep`, `getRuns`,
`saveHypothesis`, `saveIntervention`, plus `preference` (AssistancePreference), `getItDone`,
`proficiency` (the step's ProficiencyState), `shownThisRun`, `sinceLastShownMs`, `budget`, `mode`.
`selected === "do_nothing"` means stay quiet: record an `intervention_withheld` event with the
candidates so the UI can show why nothing appeared. Techniques `do_nothing`, `clarify_consequence`,
`recommend_redesign` exist in the registry (`DO_NOTHING_ID`).

## Proficiency, skill, budget, modes, recap — `@/lib/synforma/engine/proficiency`

`initialProficiency(programId, stepId)`, `stepOutcomesForRun(run, events, workflow)`,
`updateProficiency(prev, outcome, workflow.version)` → `{ next, faded }` (call for each step when a human
run finishes; emit `proficiency_updated`), `interruptionMultiplier(p)`, `LEVEL_LABEL`, `LEVEL_ORDER`,
`levelIndex`. `skillStatus(p, workflow.version, now)` → `{ status: unknown | learning | mastered | stale,
reason }`, `SKILL_LABEL`. `DEFAULT_INTERVENTION_BUDGET` (3 per run). `deriveMode({ getItDone,
recentFailure, deadlineSoon? })` → learning | performance | recovery. `composeRecap(events,
runId)` → `{ handled, left, approvals, text }` for teach-after.

## Metrics and recommendation — `@/lib/synforma/engine/metrics`, `.../recommend`

`computeProgramMetrics(program, runs, events)` → `ProgramMetrics` (null rates until `MINIMUM_RUNS` = 5
finished people runs; show "Still learning"). `completionByVariant(runs)`;
`isIntentToOutcomeSuccess(run, requirementCount)`.
`recommend(program, metrics, runs, events, hypotheses, interventions)` → `Recommendation { class,
headline, rationale, evidence, unlikelyToHelp, confidence, stepId, stepTitle, frictionDistribution }`;
`RECOMMENDATION_LABEL`; `MIN_RUNS_FOR_RECOMMENDATION` = 3.

## Synthetic users — `@/lib/synforma/engine/synthetic`

`PERSONAS` / `PERSONA_BY_ID`; run each with `runWorkflow({ ..., actor: "synthetic", capabilities:
persona.capabilities, policy: { commits: "auto", scope: "all" } })` and no `ledger`. Synthetic runs must
be labelled as simulation everywhere and excluded from human timing.

## Evidence — `@/lib/synforma/engine/evidence`

`claimsFromProgram(program, graph, states)` → `Claim[]` (objective = ORGANIZATION_APPROVED, observed
interface = AUTHORITATIVE_LIVE, planner mappings = MODEL_INFERRED, unmapped requirements = contested);
`detectContradictions` runs inside it. `resolveBelief(claims, subject, predicate?)` → `{ belief,
conflicting, reason }`. `truthReport(claims)` → counts by authority + contested list.
`claimsFromRegrounding(programId, event, existing)` supersedes naming claims after a UI change.
`validateClaim(claim, by, ok, note)`. `TRUST_LABEL`, `AUTHORITY_ORDER`, `authorityRank`. Compute claims
after planning and after each Act run's re-groundings; store with `setClaims(programId, claims)`.

### Disputes and rulings — `@/lib/synforma/engine/disputes`, `.../plan-program`

`planProgram({ planner, objectiveText, appName, states, graph, startUrl, decider?, rulings?, flagged? })` → `PlannedProgram`: the objective read, the
fields mapped, the `flagged` words to keep with the program, and for an ensemble the `report` with its `workflowId`; `planAgain(plan, states, graph, rulings)` is the same plan with other rulings, asking nobody.
`storedReport(program)` and `storedRulings(program)` read what is stored; `rulingEntries(program)` is everything stored as a ruling, readable or not.
`disputesOf(program, states?)` → each question with its `key`, its `status` (§10), its options by label with the readers' names and why one is `barred`, where the
plan has it `now`, the ensemble's note and the ruling; `openQuestions(program)` → all but the settled ones. `rulingOn(program, itemId, answer, by)` → the ruling to store, or null when it is no choice;
`withRuling(entries, ruling)`; `rulingsAfterEdit(program, objectiveText, texts)` → what another wording keeps and ends. `claimsForRun(program, claims)` and `trustWhereReadersDisagree(program)` are
what `runProgram(program, { driver, context, actor, hooks, policy?, evidence?, onlyActions? })` (`.../run-program`) gives the runner; the second is
undefined when nothing is open. In Mission Control `discovery.rule(itemId, answer)`, `withdrawRuling(key)`, `renewRuling(key)` and `setReportAside()` do all of it,
and `whyNoRuling(program, readers)` (`components/demo/session/can-rule.ts`) says when a ruling could not take effect.

## Trust — `@/lib/synforma/engine/trust`

`defaultContract(workflow)` → `AutonomyContract` (A/B auto, C ask, D never); store `contracts[workflowId]`,
`setContract`. `classifyAction(action)`, `evidenceFor(planned, live)`, `sameControlName(a, b)`, `ACTION_CLASS_LABEL`, `CLASS_PROFILE`, `policyFor(contract,
cls)`. `stepTrust(step, workflow, contract, claims, userHistory?)` → `{ decision: act | prepare_ask | guide
| ask | stop, risk, reasons, actionClass }`; `decideTrust(input)` is the underlying rule. Pass the
contract and claims to the runner as `policy.trust`. `DEFAULT_RULES` are the default contract's rules.

## Action gate — `@/lib/synforma/engine/gate`

`gateAction(action, actor, contract?)` → `{ actionClass, permission, verdict: proceed | ask_person | person_only | stop,
decidedBy: { from, word? }, reason, next }`; `gateSequence(actions, actor, contract?)` → `{ results, firstStopIndex }`;
`GATE_RULES_VERSION`. A `ProposedAction` has the kind (an `ActionKind` or `script`) and what the caller knows about the
control: name, role, dialog, `submitsForm`, input type, key, address, and the flags `commits`, `judgment` and
`conflicting`, which only tighten. Pure, safe in the browser. Rules in §11.

### Agent endpoint — `@/lib/synforma/server/mcp` and `app/api/mcp` (never import from client code)

`handleMcp(request)` serves the protocol with the three tools of `registerTools`, refuses batches and hidden fields and
returns every answer complete, within ten seconds; `CallerLimits` holds the rate limits; `isAuthorized(request)` and
`configuredTokens()` read `SYNFORMA_MCP_TOKEN` on every call. `GET /api/mcp/status` returns `{ configured }`.
`docs/OPERATIONS.md`, "Agent connections", has the tools, the order of checks and the setup.

## Vocabulary — `@/lib/synforma/interaction/vocabulary`

`classifyControl({ name, role?, dialogName?, submit?, href? })` → `{ class: destructive | commit | safe | unknown,
word?, from? }`; pass a link's `href` as written, because without the field a link is taken at its role.
`classifyName(name)` reads the words alone; `isDismissal(name, dialogName?)`; `hasDestination(href)`;
`explainVerdict(verdict)` gives the phrase shown in the Work Graph and the approval request;
`describeVocabulary()` lists the words, for a reader outside the engine. Pure, no DOM.

## Ledger — `@/lib/synforma/engine/ledger`

`makeLedgerEntry(draft)` (used by the runner), `fieldValue(page, key)`. `rollbackEntries(driver,
entries, screens?)` → `{ restored, skipped }` restores fills newest-first (steps back through a wizard via
Back/Previous when needed) on the given addresses; mark restored entries with `updateLedger(id, { rolledBackAt })` and record the
rollback in the audit log. `undoScope(runEntries)` → `{ restorable, consequential, keptOpen, screens }` says what to pass it: call
it with one run's entries. `performedControls(runEntries)` lists the class C and D controls a run activated, for what it says at its end. `formStillOpen(page, scope)` and `afterLeavingTheForm(scope)` keep the offer to the open form. `stepCannotBeUndone(step)` and `CANNOT_BE_UNDONE` are for the plan and the approval
request. `verify/undo.spec.ts` covers the scope, the step mark, and the ledger and Undo of real runs over a fake application.

## Demonstration — `@/lib/synforma/engine/demonstration`

```ts
const rec = new DemonstrationRecorder(driver, onTraceEvent); await rec.start(); const trace = rec.stop();
reconstructWorkflow(trace, { objective: program.parsed, states, planned: program.workflow, startUrl, planner, previousVersion })
// → { workflow (version bumped, origin "demonstration", governance "discovered"), questions (≤ 3, with options), deviations, summary }
```

Save as the program's workflow after the person answers (answers go into `workflow.governance.note`,
status "reviewed"), keep the previous version in `changelog`, add the new nodes to the graph, create a
default contract. `bumpVersion(v)`, `stepHeadingOf(page)`.

## Science — `@/lib/synforma/science/techniques`, `.../citations`

`TECHNIQUES`, `TECHNIQUE_BY_ID`, `techniquesForBarrier`, `EVIDENCE_LABEL`, `EVIDENCE_WEIGHT`,
`BARRIER_LABEL`, `BARRIER_SHORT`, `DO_NOTHING_ID`, `CITATIONS`, `CITATION_BY_ID`, `cite(id)`. Only cite
from this registry. Never invent citations or statistics.

## Work Graph — `@/lib/synforma/graph/work-graph`

`createGraph`, `upsertNode`, `upsertEdge`, `neighbors`, `countByType`, `nodesOfType`, `cloneGraph`,
`nodeId(type, ...parts)`, `defaultProvenance(status, source?)`. Node types: application, screen, action,
field, object, workflow, step, requirement, objective, role, person, outcome, policy, capability,
intervention. Edge types: contains, navigates_to, performs, requires, fulfills, produces, constrained_by,
assigned_to, targets, depends_on, addresses, uses, reveals. Every node carries `provenance { source,
trust, observedAt, by? }`; show it in node details as "How Synforma knows this" (`components/graph/provenance.ts`).
`upsertNode` never downgrades an observed or confirmed node with an inference.

## Trust layer UI — `@/components/trust`

Presentational components (no store access) plus one hook:

- `EvidencePanel({ claims, onValidate?, compact? })`: truth report by authority, contested claims first, confirm/reject. A claim about readers that disagree has neither: it points to the ruling.
- `AutonomyContractTable({ contract, onChange?, onApprove?, readOnly? })`: per action class, person / Synforma (auto · ask · never); C and D can never be "auto".
- `TrustDecisions({ workflow, contract, claims })`: per-step decision with risk bar and reasons.
- `LedgerTable({ entries, stepTitle?, undo, onUndo?, undoing? })`: provenance rows with before → after, approval, result, undo capability. `undo` is the last run's `undoScope`, narrowed to an open form; the button shows only when it has something restorable.
- `UndoNote({ scope })`: what Undo will and will not restore for that run.
- `ApprovalControl({ request })`: in both approval dialogs, the control's name now, the planned name when it differs, and its dialog. `SOURCE_TEXT` has the words for where a value comes from.
- `GovernanceBadge({ workflow })`: version + governance status with the changelog popover.
- `DemonstrationPanel({ status, trace, reconstruction, answers, onStart, onStop, onAnswer, onAdopt, onDiscard })`: teach by doing.
- `ToneBadge` and `trust-tone.ts`: consistent tones for trust states and decisions.
- `useTrustLayer(program, getDriver)` → `{ claims, contract, ledger, refreshClaims(), applyRegroundings(events), validate(claim, ok), ensureContract(), setContract(next), approveContract(), undo(scope), undoing, demonstration: { status, trace, reconstruction, answers, start(), stop(), answer(), adopt(), discard(), busy } }`.
  Call `refreshClaims()` after planning or re-planning; `ensureContract()` when a workflow exists; pass
  `policy.trust: { contract, claims }`, `ledger: { runId, programId, intent, decidedBy }` and
  `hooks.onLedger: addLedger` to `runWorkflow`; call `applyRegroundings(runEvents)` after an Act run.
  `mergeClaimValidation` keeps validations across recomputation; `addWorkflowToGraph` adds a demonstrated
  workflow's nodes.

## Engine harness for tests

`/dev/engine` exposes `window.__synforma` with `driver`, `planner`, `snapshot(url)`, `discover()`,
`plan(objective?, { readers?, rulings?, deadlineMs? })` (with `readers`, also `[]`, the ensemble plans; each entry is a scripted model `{ provider, model, reply }`, where
`reply` has an answer per job or is a function of the request; no request leaves the page, and `asked` lists who was asked what), `rule(itemId, answer)` (undefined takes the ruling back), `act(context?, approve?, { routineOnly?, useTrust?, onlySteps?, workflowOverride?, answers?, personKeys? })` (`answers` plays the person for the judgment question; the
harness maps these to a `RunPolicy` and always passes a test `ledger`), `rollback()`, `claims()`,
`trust()`, `recap()`, `skill()`, `replan(objective)`, `observe(onSignal, sensing?)`, `decide(signal,
opts?)`, `startRecording()`, `reconstruct()`, `events`, `ledger`, `frictions`, `checklist`. The scripts
in `verify/` drive it with Playwright; see `docs/OPERATIONS.md`. Sandbox facts (base path, entry lead,
`?ui=v2`, storage keys) are in `docs/ARCHITECTURE.md`.
