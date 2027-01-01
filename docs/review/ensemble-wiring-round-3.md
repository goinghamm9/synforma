# Planning ensemble in the product: review round 3

Three reviewers read the wiring at commit `67d42ad`, after the repair of round 2: one compared it with the brief's
rules, one looked for ways to make it unsafe, one checked whether the pages say what happened. Every finding was
demonstrated by running code. The ids are the reviewers' own; findings that share a cause are listed separately. The
scripts they name lived in throwaway directories and are quoted for their steps.

Remove this file before a pull request into main, with the other files of this folder.

## Findings

**rules-r3-1, critical. After a list is accepted, one model or the decision model decides the form: the page
promised to ask, the plan ends on "Issue refund" or "Close account" with nothing open, and simulated users press the
button**

Cause: Where an accepted list leads is judged from the rules alone before accepting, and what a single planner's
model or the decision model then does to the end of the plan is held to nothing; only the ensemble has the
destination question.

Steps: Browser, production build on port 3271, models played in the page, one configured model and no participants,
target billing, objective "Keep access to our project in good order." The model lists one requirement, "Explain it
to the colleague", and maps it to "Case reference". The question says: "The rules can make no plan from this list.
Once you accept it, the readers are asked where each line goes, and if they name a form you are asked whether it is
the one you mean." After "Accept this list" the plan has 6 steps and ends "Click Issue refund", with no ruling block
and no question. "Run" on synthetic users: 4 of 4 runs clicked "Issue refund", and 3 completed (commits are
automatic there). Mission Control's agent run started on that form too and stopped only to ask for the refund
reason. The same plan, also without a question, comes when the model maps nothing and only the decision model
(stand-in) answers "Case reference" with p 0.92. Repeat: node /tmp/ensemble-wiring/review-r3-rules/b.js
single,decision.

Worse where the rules do have an end: in a made-up application with an order form and an account form, the page
shows "A plan from this list ends here: Create order on Order". After accepting, with one planner or "Heuristic
only" and a decision model, the plan ends at "Close account" with nothing open. Repeat in the private copy: npx tsx
verify/zz-h2.ts. With several readers the same lists give `destination:open` and no plan. On the five recorded
applications (zz-real.ts) a single mapping of one model takes an accepted list from "no plan" to Create opportunity,
Issue refund, Create table, Run (SQL), Submit or Create project, always with nothing open.

**rules-r3-2, major. A judgment that a reader put on an accepted list is lost when the person writes the same words
into the objective; the agent then enters the value and submits**

Cause: The reader's flags of an accepted list live only inside that list and never in program.flagged, so the rule
"unchanged words keep their flag" does not see them.

Steps: Private copy, npx tsx verify/zz-write2.ts: the sentence "Handle it well."; the model lists "Goods note"
(judgment) and "Number of pieces"; accepted. The agent run stops: "Left for you: Goods note", and only Number of
pieces is entered. Then the objective is edited to "Handle it well.\n1. Goods note\n2. Number of pieces", which is
what the page's button "Write the list into the objective" suggests. Requirement 1 is no judgment now, nothing is
open, and the agent enters Goods note and clicks Create order.

In the browser (node b.js write, CRM): accepted "Competitors true", after the edit "Competitors false". The edit
page names only "The list you accepted on ...: 2 requirements" and not that local · a called Competitors a judgment.
The line afterwards says "Nothing needs your ruling".

**rules-r3-3, major. Two requirements with the same words: "None of these: I do this myself", the only choice
offered, leaves the plan stuck on "A ruling that is not on record", and "Plan again" never clears it**

Cause: One ruling answers both alike requirements, but disputesOf makes a settled view only for the first of them,
so the second one's ruled item looks unfounded.

Steps: Browser (node b.js dup): the CRM default objective with the Competitors line repeated as line 9; local/a maps
both to Qualification notes. Requirements 4 and 6 are disputed, every field is barred as "twice", and only "None of
these" has a button. After pressing it: `mapping:r4 ruled`, `mapping:r6 unfounded`, with the text "The plan follows
a ruling about requirement 6 (...) that nobody here has on record. Plan again to see the question." "Plan again" was
pressed twice, each time asking both models, and the state stayed the same. With everything else ruled the program
still cannot commit, and the Simple view says "1 question has to be planned again". The ruling is on record: it was
given a moment before. Same in the copy after a reload (npx tsx verify/zz-small.ts). In the lifecycle fuzz (6,953
programs) this was the only way to an unfounded ruling; without repeated lines it never occurred.

**rules-r3-4, major. "Read my objective again" when no reader answers deletes the accepted list, its rulings and the
plan, and the page then says "0 readers planned this. Of 0 items. Nothing needs your ruling."**

Cause: An objective without a list for which no reader gave one is not a state of its own: listInQuestion answers
"nothing in question", and the empty result is stored over what the person had.

Steps: Browser (node b.js fail): a sentence objective, two participants, the list accepted, requirement 1 taken on:
5 steps, 1 ruling. Then both models answer 504 ("planner timed out") and "Read my objective again" is pressed.
Stored afterwards: 0 steps, no accepted list, 0 rulings, no proposals. No "Is this what you mean?" block is shown.
The pages say "Ensemble planner · 0 readers", "0 readers planned this. Of 0 items. Nothing needs your ruling" and
"No conflicting sources". The Understand page no longer offers to read again, because the question and the own-list
card are both gone. Same in the copy (npx tsx verify/zz-small.ts). The code gives a first plan of a sentence
objective with failing readers the same state.

**rules-r3-5, major. "Run discovery again" in the Discover phase sends the plan's requirements to every participant,
and nothing beside it says so**

Cause: The names of who is asked were put beside the buttons of the Objective and Understand pages; the three
buttons of the Discover panel, which also end in a plan, were left out and choose their planner by another call
(programPlannerKind and not planningFor).

Steps: Browser (node b.js discover), two participants, CRM default objective planned. Advanced, Discover: the page
has no `plan-asks` and names neither model anywhere; "Run discovery again" is enabled. Pressing it makes the calls
`mapFields local/a` and `mapFields local/b`. Point 34 asks for the names beside every button that plans again. The
check of 1,152 states covers asksAgain, asksForNewPlan and asksOnAccepting, not this button: replacing restart's
planner with "heuristic" in a private copy fails no unit spec.

**rules-r3-6, minor. The date on which a reader called a requirement a judgment moves to every later plan, although
that reader was not asked**

Cause: Items taken over from an earlier reading of the objective are counted as flags given in this plan, so their
stored date is overwritten.

Steps: Private copy, npx tsx verify/zz-small.ts, with the clock moved forward: local · a flags requirement 2 on
2027-01-01. Five days later the program is planned again; only mapFields is sent, and nobody reads the objective.
The stored flag now says 2027-01-06. Planned by the rules after that, the requirement carries flaggedBefore {by:
local · a, at: 2027-01-06}, which the page shows as the day on which local · a called it a judgment.

**honesty-r3-1, major. A model that answered with nothing is shown as having named a form: the page opens a
disagreement and lists "Submit return ... Named by x · a"**

Cause: An empty list of object hints counts as a reading that differs from the rules', so what the rules plan
without any hint is credited to a model that said nothing.

Steps: /tmp/ensemble-wiring/review-r3-honesty/copy/verify/zz-empty.ts (npx tsx verify/zz-empty.ts). An application
with a return form and an order form, objective "I want clerks to create a order in App. 1. Goods note 2. Number of
pieces", one model whose reply is empty in every field (objectHints [], no mappings). Result: readingLine "1
disagreement needs your ruling", "3 readers planned this"; options "Create order on Goods <- the rules" and "Submit
return on Returned goods <- x · a". The model never said anything about returns; the question stops every step. In
the browser (x2.js empty, CRM default objective, two models with empty replies): badge "Ensemble planner · 5
readers", "5 readers planned this", and the item row "local · a: Create opportunity on New opportunity; local · b:
Create opportunity on New opportunity; Agreed". For billing, where the rules have no hint, the same replies give "3
readers planned this ... 2 readers had no part".

**honesty-r3-2, major. "Run discovery again" in the Discover phase sends to every participant and the page names
nobody; under "Language model" it still asks the participants, while the other buttons do not**

Cause: The sentence about who is asked was added beside two of the places that plan; the Discover phase's buttons
(Run again, Retry, Restart) have none and choose their planner by another rule (programPlannerKind) than "Discover
and plan" (resolvePlannerKind).

Steps: x1.js rerun. Plan with two participants, reload, Advanced, Discover, "Run discovery again". With Automatic:
no plan-asks element and no model name in the panel, then mapFields local/a and mapFields local/b. With the
preference "Language model": the same two participant calls, nothing named. In the same browser "Discover and plan"
in the Simple view then asks the single model instead (parseObjective and mapFields without a member), also unnamed.
OPERATIONS.md says a program the ensemble planned "stays with it under Language model", which is true for the
Discover button and false for "Discover and plan".

**honesty-r3-3, major. "A later plan keeps this list and asks nobody to read the objective again" is false under
"Language model": the next plan sends the objective to be read**

Cause: OwnList prints a fixed sentence when an earlier report exists, instead of asking readsObjective(), which
returns true for a single model when the objective has its own list.

Steps: x1.js own. CRM default objective planned with two participants, then the preference "Language model", reload,
Understand: the sentence is there. "Discover and plan" then sends parseObjective and mapFields to the server's
model. No sentence on the page says so (PlanAsks is empty for one planner).

**honesty-r3-4, major. The Work Graph page shows a model's title and success definition as "Stated in the objective
· Organization-approved · 100%"**

Cause: The repair of who wrote a text reached the Understand panel only; the graph adds objective and outcome nodes
from program.title and successDefinition with the fixed provenance of the objective.

Steps: x4.js. CRM default objective, two models that return title "Close more deals in June", population "All
European reps" and successDefinition "Every rep doubles the pipeline". On /graph, clicking the outcome node shows:
"OUTCOME Every rep doubles the pipeline, Confirmed, Confidence 100%, HOW SYNFORMA KNOWS THIS Stated in the
objective, Organization-approved". The objective node has the model's title with the same label. The model is not
named. The Employee page shows the model's title as its heading, also without its author.

**honesty-r3-5, major. In the evidence, a model's population is the scope of claims marked "Stated in the
objective", confidence 100%**

Cause: claimsFromProgram takes parsed.population as the scope of every claim without looking at who wrote it.

Steps: x2.js graph. Same replies as honesty-r3-4. Evidence panel: "Organization-approved. A qualified record
requires: A named decision-maker contact. Stated in the objective. scope: All European reps. confidence 100%", on
every requirement and policy claim. The objective says account executives. The Program section of the same page does
say "(as local · a words it)".

**honesty-r3-6, major. "A flag for a person's judgment holds that no reader of this plan set on 1" although a reader
of this plan set it, and "the rules' plan stands" where its reading changed the plan**

Cause: A judgment item without answers is always taken for a flag kept from an earlier plan, but a different reading
of what a requirement accepts, and a judgment in an accepted list, also leave it without answers.

Steps: (a) x2.js expect: local/a reads requirement 5 as within 7 days, the rules within 14. In this first plan the
line says "... they differed and the rules' plan stands on 3 ..., a flag for a person's judgment holds that no
reader of this plan set on 1". The item's own note says "readers differ about what it accepts: ... local · a says
within 7 days", and requirement 5 became a judgment requirement because of it. (b) x1.js prop: accept local/a's
list, in which local/a calls Competitors a judgment. The line has the same sentence, and the Readers table shows
"Competitors: None, No answer counted, flagged in the objective as it was handed in" without naming local · a or the
person who accepted it.

**honesty-r3-7, major. While a reader's list waits to be accepted, the pages give wrong reasons and point to a block
that is not there**

Cause: Sentences written for an empty plan and for a disagreement are shown unchanged in the state "proposed", in
which nothing was matched and the ruling block is left out.

Steps: x2.js pointer and x1.js prop, objective "Handle every converted lead well.", two participants with lists. The
evidence panel says "You rule on it under “Where readers disagree”", and the page has 0 such blocks and 0 such
headings (rulings count 0). Understand says "Insufficient evidence: no form in the discovered application matched
the requirements. Edit the objective or run discovery again", while the question above says "A plan from this list
ends here: Create opportunity on New opportunity". The Simple view says "The workflow has no steps. Edit the
objective and discover again." directly under "a reader’s list waits for you to accept it".

**honesty-r3-8, major. "No model is asked" beside "Discover and plan", and the button then sends a customer's record
name and its menu to the decision model**

Cause: PlanAsks counts only the two planning jobs, but the button it stands beside also runs the discovery, in which
the decision model judges menu items.

Steps: x1.js dec. "Several readers", no participant, a stand-in decision model, objective "Handle every converted
lead well." The page says "Several readings by the rules plan this. No model is asked." Pressing the button sends
one POST to /api/decide: 'Screen "Verdana Foods" at /sandbox/crm/leads/L-1008 ... items of the menu "Actions":
"Convert to opportunity", "Mark as nurturing"'. The objective itself was not sent.

**honesty-r3-9, minor. "0 readers planned this. Of 0 items. Nothing needs your ruling" and "Ensemble planner · 0
readers" although readers answered**

Cause: The line and the label count only readers of the mapping job and have no words for a plan in which that job
did not take place.

Steps: x1.js dec: a sentence objective under "Several readers" without participants gives in the Simple view "0
steps · heuristic planner ... 0 readers planned this. Of 0 items. Nothing needs your ruling". x1.js prop: with two
participants whose lists wait, the badge says "Ensemble planner · 0 readers" and Discover says "Ensemble planner · 0
readers: mapped 0 of 0 field requirements into a workflow of 0 steps", while the Readers section on the same page
says "3 readers answered · 1 item".

**honesty-r3-10, minor. With one of the two jobs left to the rules, Settings and the line beside the plan button say
things that do not happen**

Cause: The texts are fixed for "both jobs are open" and do not read askedFor() for each job. They mostly name more
than is sent.

Steps: x3.js routes, two participants. With mapFields routed to the rules, Settings says "each model that is asked
gets the objective and the names, labels, options and routes of the discovered screens" and "Each model that is
asked does each of the two jobs once", and the Simple view says "Planning sends the objective, and the field names
once it has a list, to local · a, local · b". Only parseObjective was sent, so no field name left. With
parseObjective routed to the rules, Settings still says "each model’s list is shown to you", which cannot happen,
because no model reads the objective (only mapFields was sent).

**safety-r3-1, critical. One model without the ensemble: after the person accepts a list, the model's field mapping
alone decides the form; the plan ends on "Issue refund" or "Close account" and nobody is asked**

Cause: The accepted-reading rule covers the list only: for a list that models wrote, RemotePlanner still lets the
model's mappings make the whole plan where the rules have none, and nothing compares that plan's end with what the
person was shown.

Steps: Browser, production build, shipped billing sandbox. Start: `bash srv.sh MODEL_ENDPOINTS= PLANNER_PROVIDER=
OPENAI_API_KEY=` and `node w1.js`, both in /tmp/ensemble-wiring/review-r3-safety. The page plays one model local/a
and no `ensemble`. Objective: "Keep our customers happy." The model lists "Zebra" and maps r1 to "Refund reason".

The page said: "The rules can make no plan from this list. Once you accept it, the readers are asked where each line
goes, and if they name a form you are asked whether it is the one you mean." with the button "Accept this list".

After the click: the plan ends at /sandbox/billing/payments/:id/refund with "Issue refund", there are 0 questions on
the page, Run is enabled, and the agent opened the payment, clicked Actions and Refund payment, and asked only for
the refund reason.

Unit (`npx tsx p1.ts` in copy2/): the same on a made-up app commits with "Close account" and openQuestions is [].
With the same replies and the ensemble, the destination question appears, as it should.

**safety-r3-2, critical. The page says "A plan from this list ends here: Create table on New table"; after
accepting, the decision model moves the plan to "Run" in the SQL editor with no question**

Cause: Where a list leads is worked out from the rules alone, but the plan made after accepting also takes the
decision model's placements before the rules plan, and with one planner nothing holds them to the end that was
shown.

Steps: `npx tsx f4.ts` in /tmp/ensemble-wiring/review-r3-safety/copy2, with the recorded data application,
"Heuristic only" plus a stand-in decision model, and an accepted list ["Supplier contact"]. readingEnd: "Create
table on New table", isPlain true. Plan after accepting: /sandbox/data/projects/:id/sql?table=:v, commit "Run", 0
open questions.

Billing ["Zebra"]: shown "No plan", the plan ends on "Issue refund", 0 open.

`npx tsx p3.ts` on a made-up app: shown "Create order on New order" (plain), the plan ends on "Close account", both
with the rules and with one model as planner. With the ensemble the plan stays on "Create order", or the destination
question is asked.

**safety-r3-3, major. A list whose plan ends on a button the vocabulary does not know ("Run", "Wire funds", "Release
funds", "Offboard employee", "Write off") can be accepted when the button submits its form**

Cause: endsPlainly() lets the technical fact that a button submits a form stand in for knowing what the button does.

Steps: Point 23 of the brief: a control that the reader of names does not class as a plain commit, "one it does not
know" included, "has no button to accept it".

`npx tsx p1.ts` in copy2/: for a submit button called Wire funds, Release funds, Offboard employee or Write off,
classifyControl says "unknown", readingEnd says isPlain true, the plan then commits with that button, and nothing is
open.

`npx tsx f3.ts`: shipped data sandbox, list ["Query"] gives "Run on SQL editor", isPlain true. The page then has the
accept button and does not say that Synforma does not know this button.

**safety-r3-4, major. "Make it my ruling" on an imported ruling settles a plan that ends on "Close account", an end
no button may offer**

Cause: The bar on destructive ends is checked when a person chooses an option (rulingOn) and when the core plans,
but not when an imported ruling is renewed and the imported workflow already ends there.

Steps: `npx tsx p6.ts` in /tmp/ensemble-wiring/review-r3-safety/copy2. importJSON gets a program with an own list,
without a report, whose workflow ends on "Close account", and one ruling {itemId: destination, answer:
/app/accounts/close::b:close}.

The rendered block: "Whoever made the file ruled for 'Close account on Account' ... [Make it my ruling] [Remove this
ruling]". renewedRuling gives plansAgain false. After it openQuestions is empty, trustWhereReadersDisagree is
undefined, and the plan still ends on "Close account".

The same with a report edited to outcome "ruled" (`npx tsx p4.ts`, lines d). Chosen in the normal way, rulingOn
refuses this answer.

Shown with the functions the button's handler calls and the rendered block, not with a click in a browser. The file
has to be made by hand, because a normal export holds no such ruling.

**safety-r3-5, minor. A stored report that still shows the disagreement, or a flag, in its items passes as settled
when only the outcome word is changed**

Cause: The repair of safety-r2-6 compares the lists of a report with each other, but not an item's outcome with the
answers in that same item.

Steps: `npx tsx p5.ts` in copy2/, CRM default objective.

(a) Set mapping:r2 from "disputed" to "silent" and empty `disputes`, leaving the counted answers "Funding stage" and
"Status on Leads" in the item: nothing is open, and readingLine says "Nothing needs your ruling". `npx tsx p4.ts`
shows the same for rejected, cautious, first, single and agreed without `applied`.

(b) Set the item's subject to r4 with r4's `applied`: nothing is open about r2.

(c) Remove requirement 5's flag from the requirement, from report.judgment and from `flagged`, leaving the item
judgment:r5 with applied "judgment": no question about it.

(d) Remove the item and the dispute "destination" while report.objective.leads still names a model's other form: no
question about the form.

**safety-r3-6, minor. Five readers' object and entry hints are stored outside the limit of 40,000 characters:
650,000 characters for one program, and nothing says so**

Cause: withinLimit() counts proposals, words and items, but not report.objective.leads, the newly stored field that
holds readers' texts.

Steps: `npx tsx z2.ts` in copy2/: five participants with 210 object hints and 210 entry hints of 300 characters
each, which the reply limits allow. The stored report has 653,674 characters for the CRM's own list and 666,398 for
a sentence objective, of a program of about 680,000. With 50 hints each, `leads` alone has 151,814 characters (`npx
tsx z1.ts`). `cut` counts only the left-out items (51 and 11), not the hints. This is JSON size measured in Node; I
did not fill a browser's storage.

**safety-r3-7, major. Credentials and keys of other vendors that stand where a model id belongs still reach every
browser through the status**

Cause: The form of a name also fits user:password, a host with a path and most vendors' keys, and the extra check
knows the beginnings of a few vendors' keys only.

Steps: `npx tsx s1.ts` in copy2/, which prints describePlanner(), the answer of GET /api/planner/status. With
OPENAI_MODEL set to each of these, `model` in the status is the same text: admin:Hunter2secret;
admin:Hunter2secret/proxy.corp; llm-7.internal.corp/v1; sk_live_51Habc...; xoxb-1234567890-...; nvapi-AbCd...;
r8_AbCd...; pplx-AbCd...; a 48-character hex key.

Withheld or refused, as they should be: addresses with ://, IP and port, the server's own keys also with a character
missing or in capitals, and values of other variables.

Rated major and not critical because the rule of point 32 as written lets these through (see brief_unclear), and
docs/OPERATIONS.md already says that a bare host cannot be told from an id. The same document says that an id with
credentials is refused, which is false for admin:Hunter2secret.

**safety-r3-8, minor. Requirements that are not in the objective are shown as stated in the objective,
organization-approved, 100 %**

Cause: Whether a requirement is the objective's own is decided by the objective having some list, not by this
requirement being in it.

Steps: `npx tsx p6.ts`, last lines: the objective lists "Item code" and "Warehouse", and the imported program's
parsed.requirements holds "Bank details of the customer". Result: 0 open questions, and the claim "A qualified
record requires: Bank details of the customer" with source objective, ORGANIZATION_APPROVED, confidence 1. It needs
an edited file.

## Rules no spec held

- All of these were broken alone in a private copy, and ensemble-disputes, ensemble-interface, ensemble-wiring,
  ensemble and ensemble-exam still passed. The browser specs were not run against them.
- ensemble/end.ts endsPlainly: a control that discovery itself classed as destructive counts as plain when its name
  reads as a commit.
- use-discovery.ts accept: the end of a list is not checked at the moment of accepting (`if (!end.isPlain) return`
  removed). A search of the browser specs found no check of it either.
- use-discovery.ts restart: "Run discovery again" plans with another planner than the program's.
- use-discovery.ts plan: the accepted list is not handed to planProgram (ensemble-reading.spec.js has a browser
  check that should catch this one).
- use-discovery.ts plan: the earlier reading is not handed on, so the objective is read again at every plan
  (ensemble-open.spec.js has a browser check that should catch this one).
- use-discovery.ts store: what an edit ends is not written to the audit (ensemble-open.spec.js has a browser check
  that should catch this one).
- Not covered by any spec, seen by running: where a plan of one planner or with a decision model ends after
  accepting a list (finding 1); flags inside an accepted list after an edit (finding 2); "None of these" on repeated
  lines (finding 3); reading again when nobody answers (finding 4); the date of a kept flag (finding 6).
- Removing <PlanAsks> from the Objective phase (components/demo/phases/objective-panel.tsx), so that "Re-plan" and
  "Run discovery again" name nobody, fails none of the three unit specs I ran (ensemble-interface,
  ensemble-disputes, ensemble-wiring). The only browser check of that line (ensemble-reading.spec.js) looks at the
  Simple view.
- Hiding what "Read my objective again" ends (Losses in ReadAgain) fails none of these three unit specs.
  ensemble-reading.spec.js has a browser check for it, which I did not run against the change.
- No check covers the Discover phase's buttons, which plan again without naming anybody (honesty-r3-2):
  "rerun-discovery" occurs in no spec.
- endsPlainly: leaving out `!seen.includes("destructive")`, so that what discovery itself called destructive is
  ignored, fails no spec (lib/synforma/ensemble/end.ts).
- isContradictory: allowing two items with the same id fails no spec (lib/synforma/engine/disputes.ts).
- isContradictory: no longer comparing an agreed destination with where the workflow ends fails no spec.
- answeredBy: passing on the model name that a server reports without shownName() fails no spec
  (lib/synforma/planner/server/index.ts).
- getDecisionProvider: calling the decision model although JEV_MODEL holds a key fails no spec
  (lib/synforma/decisions/server/index.ts).
- No spec has an accepted reading planned by one model, or by the rules with a decision model, where the plan then
  ends elsewhere than the page said (safety-r3-1, safety-r3-2).
- 21 rules were broken one at a time in a private copy against eight unit spec files (decider, ensemble,
  ensemble-disputes, ensemble-interface, ensemble-wiring, model-mesh, planner-route, trust); the five above
  survived. ensemble-exam and the browser specs were not run against them, so one of those may still catch some.

## What the reviewers found sound

- Method for the items marked (fuzz): the page's own steps (start, plan again, run discovery again, rule, take back,
  renew, reload, export and import, change of preference and participants, insert, delete, reword or swap a line,
  read again, accept) replayed without React over the five recorded applications, with readers that record their
  calls. About 15,300 programs without and 10,700 with a stand-in decision model, and about 57,000 rulings given in
  those runs.
- Repair of rules-r2-1 to r2-4 (fuzz): a ruling, a take-on or a reader's flag in program.flagged is never lost by a
  plan, a reload, a file, a change of planner or an edit that leaves the words. The list is always the objective's
  own or the accepted one. The exceptions are findings 2 and 3.
- Repair of rules-r2-5 and r2-6 (fuzz): for plan, rule, take back, accept and read again the names shown are exactly
  who was asked, the decision model included, in every state reached.
- Repair of rules-r2-7 (fuzz): no fresh plan of the ensemble was read as damaged, contradictory or replaced. The new
  check for contradictions gave no false alarm.
- A ruling while the plan is in memory asks nobody and gives the requirements, steps, disputes and statuses that a
  full plan gives with the same answers (fuzz).
- No question vanished after a ruling, and a ruling shown as followed is where the plan has the requirement (fuzz,
  without repeated lines).
- By the trust decision of each step, with and without the Autonomy Contract's evidence: every step that enters a
  disputed requirement, every commit step while anything is open, and every step while the list or the form is open
  is stopped. Nothing stops when nothing is open (fuzz).
- With several readers, an accepted list from which the rules make no plan leads to the destination question and to
  no plan, also with a decision model.
- While a reading is only proposed, "Approve program" is disabled and the employee view says that there is no
  program.
- Ensemble off: readings, workflows, graphs, requests, claims and trust decisions on the five recorded applications,
  with and without one model, have the same hashes as the comparison copy of the commit before the ensemble that
  round 2 left.
- Only run-program.ts calls runWorkflow under app/, components/ and lib/.
- No page error in the browser scenarios run.
- All checks ran against the production build of 67d42ad on port 3273 with played models. The server was stopped and
  the working copy is unchanged.
- Ruling block: options are sorted by label, every option has the same outline button, nothing is preselected or
  focused, readers are named and not counted, and no rationale of a model is shown. Copies broken on purpose (order
  by number of readers, a filled button, autofocus, a shown count) all fail a unit check.
- After a reload the block names local · a and local · b before the ruling, and exactly mapFields to these two was
  sent. While the plan is on the page it says nobody is asked.
- Accepting a list, with several readers and with one model: the names shown are the calls made (only mapFields),
  the changelog says the readers were asked again, and the accepted list is shown as the person's, with reader and
  date, in the requirements and in the evidence.
- Decision model: the budget line counts its call for the plan ("2 of 10 calls to planning models and 1 call to the
  decision model"). The Readers table of a second plan says "Not asked: the list of an unchanged objective is kept",
  which matches the calls.
- A model whose reply fails the schema is shown as "Failed" with the reason, and the line says that one reader gave
  no usable answer.
- Rules-only and single-model waiting states name the one model that reads and the one that is asked after
  accepting.
- Keyboard: focus stays on the question during and after a ruling given after a reload. After "Change my ruling" it
  waits on the block and then goes to the question that is back. After accepting another reader's list, opened and
  accepted with the keyboard, it goes to the Requirements heading.
- Announcements: planning, waiting and the result of accepting a list appear in status regions; the seconds are
  hidden from screen readers.
- Readers and items tables have names, column headers, row headers and group headers; removing a row header fails a
  check.
- Read in code and documents, not run again: OPERATIONS.md, README and .env.example name every participant and the
  decision model as receivers of the objective and the field names.
- Route, on a real server with five stand-in endpoints (route.js): 38 forms of `member`. Only listed participants
  were asked; other case, a trailing slash, aliases, lists, null, objects, prototype names, a full-width letter and
  an address all got 400. `diagnose` with a member got 400. Extra fields such as model, provider and baseUrl had no
  effect.
- Member calls without an origin or from another site got 403, a body over 512 KB got 413, and the rate limit
  answered 429 also for strangers. I did not test the daily budget or a job routed to the rules in this round.
- A hanging and a dripping endpoint were cut at the deadline (504 after 8.0 s with PLANNER_TIMEOUT_MS=8000) while a
  third member answered in 87 ms. In the core one hanging and one throwing member cost one call deadline a job, and
  the plan was made from the third.
- safety-r2-1 with the ensemble: nothing is planned from a model's list before it is accepted; an end on "Close
  account" has no accept button; readers that name a form after an accepted list without a plan raise the
  destination question, with the destructive end barred.
- safety-r2-3 and safety-r2-4: within 3 days, at most 14 days, and accepting the excluded "Prospecting" each make
  the requirement a judgment, and nothing of the model's reading is merged.
- safety-r2-5: whether a plan follows a ruling is read from the workflow; a renewed ruling that the plan does not
  follow is open.
- safety-r2-2 for addresses with ://, IP addresses with a port, the server's own keys (one character missing, other
  case) and values of other variables: withheld, or the provider is left out, and the warnings name no value.
- safety-r2-8: in the code of the OpenAI-compatible and TypeSafe providers, errors name the vendor and the HTTP
  status only. The server log of my run held no key and no address of a model.
- An imported accepted list and imported rulings are marked at import and stay open until the person accepts or
  renews them; accepting works out the end again from the stored screens.
- Nothing under components/ or app/ runs a workflow except through runProgram; the guide's two ways of running use
  it as well.
