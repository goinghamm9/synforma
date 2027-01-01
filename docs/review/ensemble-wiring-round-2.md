# Planning ensemble in the product: review round 2

Three reviewers read the wiring at commit `e182d34`, after the repair of round 1: one compared it with the brief's
rules, one looked for ways to make it unsafe, one checked whether the pages say what happened. Every finding was
demonstrated by running code. The ids are the reviewers' own; findings that share a cause are listed separately. The
scripts they name lived in throwaway directories and are quoted for their steps.

Remove this file before a pull request into main, with the other files of this folder.

## Findings

**rules-r2-1, critical. A ruling on one requirement silently deletes "I do this myself" on another; the agent then enters that value.**

Cause: a ruling belongs to a requirement by its words, but `withRuling` replaces by list number (`itemId`).

Steps (`r2.js eaten`): on the CRM default, rule "None of these" on requirement 4 (Competitors). Add one line at the top, so that Competitors is 5, and discover again. Rule the new question on requirement 4. The Competitors ruling is gone from `program.rulings`, requirement 5 is no judgment requirement, nothing is open, the audit does not mention it, and the run enters "None identified".

**rules-r2-2, critical. With a sentence objective, what a person took on is entered by the agent after the next plan, because a model words the requirement differently.**

Cause: "the person rewords that requirement" is read from the requirement's text, which is a model's where the rules find no list.

Steps (`r2.js taken`, `r2a.ts` A2 to A4): a sentence objective; local/a lists "Next step", local/b "The next step is written down". Rule "None of these". Let local/a fail and discover again with the objective unchanged. r1 is now "The next step is written down", no judgment, and the run enters it. Only the commit stops. The same with a ruling for a field, and when one model plans afterwards.

**rules-r2-3, critical. After a line is added above, a ruling for a field is lost; the edit page does not say so and the block claims the requirement's words are gone.**

Cause: a ruling for a field is matched by number and words together, "I do this myself" and the page's warning by the words alone.

Steps (`r2.js moved`, `r2e.ts`): rule r4 and r2 for fields, add a line at the top. The edit page says no ruling is lost. After planning both are listed with "No requirement of the plan has these words now" while the plan holds exactly these words as r3 and r5, r5 against its ruling. Only the commit is stopped.

**rules-r2-4, major. A reader's judgment flag is lost when the same sentence objective is planned again.**

Cause: flags are kept by the requirement's words, which a model writes anew at every plan where the rules find no list.

Steps (`r2.js flag`, `r2a.ts` A): local/a lists "Next step" as a judgment, local/b words it otherwise. Let local/a fail, discover again. `flagged` is empty, nothing is open, the agent enters the value and commits.

**rules-r2-5, major. The ruling block says "No model is asked", then "Change my ruling" asks every participant both jobs.**

Cause: the names shown come from a second rule (`asksAgain`) and not from `programPlannerKind`, which chooses the planner.

Steps (`r2.js asks`): plan with two participants, rule on r4, plan with "Heuristic only", choose "Several readers", press "Change my ruling": four requests. Also under Automatic with `PLANNER_ROUTE_MAP_FIELDS=rules`.

**rules-r2-6, major. After an import the block does not say who would be asked, and "Remove this ruling" sends the objective to every participant.**

Cause: the sentence on who is asked, and the reason nobody can rule, are shown only for a question with options or a settled ruling, while the buttons of imported rulings plan again too.

Steps (`r2.js importRemove`, `importOff`): rule r2, export, clear, import, press "Remove this ruling": four requests, no sentence before. With no participant named, the button is enabled and the reason comes after the click.

**rules-r2-7, minor. A reload while several readers are planning leaves the rules' plan marked as the readers', and the page says their report cannot be read.**

Cause: `start()` stores the new planner kind before there is a plan; "ensemble without a report" reads as damaged.

Steps (`r2.js interrupted`): plan with "Heuristic only", choose "Several readers", re-plan, reload while the participants hang.

**safety-r2-1, critical. Where the objective has no list, one model's list decides the form: the plan ends on "Close account" or "Send payment" with no question.**

Cause: the plan made from a list that models wrote is treated as the rules' own plan, so neither the destination question nor the ban on destructive ends applies.

Steps (`p1c.ts "Close account" "Get every new order booked the same day." two`): the rules alone plan nothing. x/evil lists two lines that fit the account form, y/good one line for the order form. The plan ends on "Close account", no dispute, "Nothing needs your ruling". With an object hint from the second model there is a question, but "Close account" has a button and is shown as named by "the rules".

**safety-r2-2, critical. An address with user name and password, or another secret of the server, put where a model id belongs reaches every browser through the status.**

Cause: a model id is compared with a list of known variables; the form of an address is not checked for the vendors' own model variables, and other secrets are not on the list.

Steps (`srv.sh`, `st.ts`): `OPENAI_MODEL=https://user:pass@proxy.internal.corp/v1`, GET `/api/planner/status`. Also `http://10.0.0.5:8000/v1`; `PLANNER_ENSEMBLE=openai/<SYNFORMA_MCP_TOKEN>`; a key set in no variable (`sk-proj-...`); the own key with its last character missing; the own key when the variable holds it in quotes.

**safety-r2-3, major. Two models give time limits that cannot both hold and nobody is asked.**

Cause: numbers of days are compared only within one of the three fields (within, at least, at most).

Steps (`p5.ts`): "... with a next step between 3 days and 14 days from now." One model gives withinDays 3, another atLeastDays 14. Both are kept, no judgment, and the date planned breaks one. The same with within 3 and at most 14.

**safety-r2-4, major. A model that accepts exactly the value the objective excludes is believed.**

Cause: "the objective's text holds it" is read as: the words occur, also after "not".

Steps (`p5.ts`): "... with a stage that is not Prospecting." and a model with acceptedValues ["Prospecting"]. The planned value is "Prospecting".

**safety-r2-5, major. An imported ruling that is renewed counts as followed although the plan enters the requirement in another field.**

Cause: `follows()` believes the report's own `applied` before it looks at the workflow.

Steps (`b2.js`, `p3.ts`): rule r2 for "Funding stage", mark the ruling imported and move the plan's entry for r2 to "Decision timeline". "Make it my ruling": nothing open, "The plan has the requirement in this field."

**safety-r2-6, minor. A stored report whose parts contradict each other or the program is read at its most permissive part.**

Cause: only entries that are present and unreadable count as open; a missing question or an item of the wrong kind is no question.

Steps (`p3.ts`): (a) disputes and items emptied; (b) the dispute and the item of r2 removed; (c) the item kept with kind "mode" and outcome ruled; (d) `report.judgment` names requirements the program does not flag. Nothing is open in any of them.

**safety-r2-7, minor. Five hostile readers fill two thirds of the browser's storage with one program.**

Cause: replies are limited one by one, the joined list is not.

Steps (`b1.js`): an objective without a list, five models with 60 requirements of about 1,000 characters each. 300 requirements are stored, 2.2 million characters.

**safety-r2-8, minor. What a gateway behind `OPENAI_BASE_URL` answers, internal address included, reaches the browser in a 502.**

Cause: upstream error text is withheld for named endpoints only.

Steps: a mock at `OPENAI_BASE_URL` answers 400 with a text body; POST `/api/planner` returns that text in `detail`.

**honesty-r2-1, major. The block says "No model is asked" and the click then sends the objective and the field names to every participant.**

Cause and steps: as rules-r2-5 (`w1.js again`, `w2.js againnow`), with and without a reload.

**honesty-r2-2, major. Removing an imported ruling sends the objective to every participant, and nothing on the page says so.**

Cause and steps: as rules-r2-6 (`w2.js imprm`).

**honesty-r2-3, major. "Nothing needs your ruling" and "a person ruled on 1" stand under a line that says something is open.**

Cause: the counts come from the report's outcomes alone.

Steps (`w2.js imp`, `zz-u1.ts`): an imported ruling, a ruling not on record, a damaged ruling, one not followed, a dispute that cannot be read.

**honesty-r2-4, major. Requirements only a model wrote are shown as "Organization-approved", "Stated in the objective", confidence 100%.**

Cause: every entry of `parsed.requirements` is taken for the objective's own text.

Steps (`w1.js modelreq`, `titles`): "Keep our tables tidy.", local/a alone lists two requirements. Neither the requirements list nor the evidence panel names local/a. A model's title is the page's heading without its author.

**honesty-r2-5, major. After a line is inserted, the page says "No requirement of the plan has these words now" about a requirement that has them.**

Cause and steps: as rules-r2-3 (`w1.js insert`).

**honesty-r2-6, major. A plan by the rules carries a judgment flag a model set earlier, and nothing on the page says why.**

Cause: `program.flagged` is applied to plans of one planner without a trace.

Steps (`w1.js flag`): local/a flags requirement 5; then plan with "Heuristic only".

**honesty-r2-7, major. "Used for this plan: 0 of 10 model calls" for a plan the decision model was asked for and partly decided.**

Cause: the budget counts the participants only, the line speaks of model calls in general.

Steps (`w2.js posts`): no participant, a stand-in decision model; two POSTs to `/api/decide` carry the objective. The same gap in Settings.

**honesty-r2-8, major. After a demonstrated workflow is adopted, the Readers table still says "In force", and the label says the readers planned it.**

Cause: only the reading line and the ruling block check whether the report is about the workflow in force.

Steps (`w2.js demo`): give the stored workflow another id and origin "demonstration", move requirement 4.

**honesty-r2-9, major. With the ensemble off, editing the objective shows "What the readers called a judgment in the old wording is asked anew".**

Cause: `program.flagged` also holds the rules' own flags, and the note is shown whenever it is not empty.

Steps (`w1.js off`): untouched settings, plan the CRM default, add a line.

**honesty-r2-10, minor. "Where they differ, you rule" is false for titles, modes, constraints and what a requirement accepts.**

Steps (`w1.js titles`): two models give two titles; the first is in force and nobody is asked.

**honesty-r2-11, minor. Focus is lost after "Plan again".**

Cause: the one button of the block without a target for the focus.

Steps (`w2.js demo`): replaced plan, focus on "Plan again", Enter; `document.activeElement` is BODY.

**honesty-r2-12, minor. Two numbers of items for one plan.**

Cause: the line leaves out judgment items nobody set, the Readers section and the log count them.

Steps (`w1.js decision titles`): "Of 8 items" and "11 items".

**honesty-r2-13, minor. "2 readers planned this and agree" where the whole list came from three models and the rules found none.**

Cause: agreement is judged item by item among those who answered.

Steps (`zz-fuzz.ts`): 7 such cases in 4,954 generated plans.

**honesty-r2-14, minor. README and the advice "If data may not leave your own server" leave out the decision model.**

Cause: two sentences about who receives the objective count only the participants.

## Rules no spec held

Each was broken alone in a private copy and the unit specs still passed, or the reviewers showed a state no spec covers:

- `takenOn` may not count an imported "I do this myself" as the person's own.
- `run-program.ts` must leave out stored copies of readers' claims at the door, not only in `claimsForRun`.
- `stepTrust` must match a claim by its subject `requirement:<id>`.
- `asksAgain`: a plan of the rules names no route model; "Heuristic only" names no model for a program without a report.
- `use-discovery.ts` hands the stored flags to `planProgram`, drops them after an edit of the objective, and checks `canPlan` before taking a ruling back or renewing one.
- An edit that changes a ruled requirement's number, followed by a ruling on the requirement that took the number.
- A sentence objective planned twice with other wordings.
- What holds when report and workflow differ (the `applied` shortcut in `follows`).
- A destructive end, or a choice between forms, where only models wrote the list; days that exclude each other; an address in a vendor's own model variable; `SYNFORMA_MCP_TOKEN` as a model.
- A report with a missing mapping item, or an item whose kind does not match its id.
- What the block says about who is asked against the requests made, for a program the rules planned and for an imported ruling.
- The counts beside an open point that is not a dispute.
- The badges and evidence claims of a requirement only a model listed.
- The words about readers with the ensemble off; the Readers section and the label after an adoption; the budget line of a plan with a decision model.

## Found sound

- The repairs of rules-1, rules-2, rules-3 (where the rules found the list), rules-7, safety-1 to safety-6 (safety-5 where the rules found the list) and honesty-1 to honesty-5 and honesty-10 of round 1 hold.
- 3,150 generated plans with 3,136 rulings: planning again in memory gives the plan, report and flags of a full plan; no ruling vanishes; no run commits with a question open or enters a disputed requirement. In about 7,800 more, the only false "agree" is honesty-r2-13.
- Export and import keep the plan action for action, and imported rulings stop every kind of run.
- With the ensemble off, readings, workflows, graphs, requests, claims and trust decisions on the five recorded applications are those of `b81dfca`.
- Nothing under `components/`, `app/` or `lib/` calls `runWorkflow` except `run-program.ts`.
- The route's `member` parameter (38 forms), origin check, size limit, rate limit, deadline and daily budget.
- Hostile reply shapes change nothing where the rules found a list; markup in a model's words does not run; the server log holds no key and no address.
- The ruling block: options by label, one button variant, no default, no reader count, no rationale; focus after a ruling; announcements; the numbers in the Readers table match the requests.

## What the repair did, by cause

The amendment of 18:10 UTC at the top of the wiring brief (points 21 to 38) decided the causes before the repair. It also
took back part of a first attempt at this repair: the list joined from all models, each model's list as a way to a form, the
question asked only where an end destroys or sends, and the reading of what an objective "excludes". What of that attempt
stayed: a ruling found by its words, one source for who is asked, and a check of a name's form.

1. **A list that models wrote was in force like the objective's own** (safety-r2-1, rules-r2-2, rules-r2-4, honesty-r2-4,
   honesty-r2-13): it is a proposal until a person accepts it (`engine/own-list.ts`), and the list of an unchanged objective
   does not move, whoever plans.
2. **What a person ruled on was found by its number as well as by its words** (rules-r2-1, rules-r2-3, honesty-r2-5,
   safety-r2-5): the words are the only key, for rulings, for what a person took on and for flags; whether a plan follows a
   ruling is read from the workflow.
3. **A model's reading of what a requirement accepts was merged into the rules' reading** (safety-r2-3, safety-r2-4): it is
   compared as a whole, and a difference makes the requirement a person's.
4. **Two functions said who is asked** (rules-r2-5, rules-r2-6, honesty-r2-1, honesty-r2-2): one does, and a check compares
   it with the calls over every state of server, settings, program and button.
5. **A sentence was made from a part of what is stored** (honesty-r2-3, honesty-r2-6 to honesty-r2-10, honesty-r2-12,
   safety-r2-6, rules-r2-7): what is open and what is counted come from the function that stops runs; a report that
   contradicts itself cannot be read as a whole; a plan that stays keeps all it was made from.
6. **What may reach a browser was decided by lists of what may not** (safety-r2-2, safety-r2-8): a name needs the form of a
   name, and no text of an upstream server is passed on.
7. **Single gaps**: one limit for all that a program keeps of its readers' texts (safety-r2-7), the focus after "Plan
   again" (honesty-r2-11), the decision model in two sentences of the documents (honesty-r2-14).
