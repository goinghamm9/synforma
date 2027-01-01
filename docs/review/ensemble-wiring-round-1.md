# Planning ensemble in the product: review round 1

Three reviewers read the wiring at commit `bd67c77` against the stage 2 brief: one compared it with the brief's rules,
one looked for ways to make it unsafe, one checked whether the pages say what happened. Every finding was demonstrated
by running code. The ids are the reviewers' own; findings that share a cause are listed separately. The scripts they
name lived in throwaway directories and are quoted for their steps. What the sentences they list as unclear mean is
decided in the amended first section of the brief.

Remove this file before a pull request into main, with the other files of this folder.

## Findings

**rules-1, critical. A dispute about a requirement the rules place nowhere stops no run: the form is submitted with the question open.**

Cause: The stop is tied to the step that already enters something for the requirement, so a dispute without a place in the plan (Dispute.inForce absent) has no step to stop.

Where: lib/synforma/engine/trust.ts (stepTrust, isDisputedIn, entersFor); lib/synforma/engine/disputes.ts (readersClaims, trustWhereReadersDisagree); false sentence in components/demo/readers/rulings.tsx ("a run started here stops at that point")

Browser, production build of bd67c77 on port 3271, two participants mocked with verify/fixtures/ensemble-mock.js. Objective: the CRM default plus the line "6. Partner channel registered". local/a places r6 in "Qualification notes", local/b in "Account". I ruled r2 for Funding stage. The block then said "1 question needs your ruling" and "Until you rule ... a run started here stops at that point". I ran and approved: outcome "completed", no run_abandoned event, Create opportunity clicked, "Completed 5/6 requirements verified". The approval dialog said nothing about requirement 6 or an open question. Repeat (BASE_URL=http://localhost:3271): node /tmp/ensemble-wiring/review-r1-rules/copy/verify/r1.js nowhere. Engine level (copy/verify/r1a.ts, cases A and A2): a whole run and a simulation click "Create order", and Get It Done goes through to the commit. That also holds with one model only, when its hint for the commit step becomes a dispute ("needs a person: it would change what the commit step fills"). In 500 generated plans every open mapping dispute without a place in the plan, where no other dispute was open, stopped nothing (28 cases).

**rules-2, critical. In the guide, Get It Done goes past a contested step and enters the disputed requirement.**

Cause: Two kinds of run (Get It Done and the single step in the guide) call runWorkflow without the trust policy, so no contested claim can stop them.

Where: components/employee/guide/use-get-it-done.ts (both runWorkflow calls); components/employee/guide/use-assist.ts (one call)

The builders reported this gap; I repeated it for Get It Done. Target "data", default objective, local/a places r1 in "Description", so r1 is disputed between "Table name" and "Description". Nobody rules. /employee, start the run, Get It Done: it entered "Table name <- requirement 1" and every later step, and stopped only before "Create table", with no event about conflicting sources. Repeat: node r1.js guide2. I did not run the single-step button; its call has no trust in the code. "Several readers" can be chosen in Settings on any installation, so no variable is needed to get here.

**rules-3, critical. A ruling is silently given up at a later plan, and the agent then enters what the person had taken on or ruled elsewhere.**

Cause: A ruling has effect only while an ensemble asks the same question with the same options; when the question is not asked again, the requirement falls back to the rules with no dispute and no stop.

Where: lib/synforma/engine/plan-program.ts (planProgram hands rulings only to an EnsemblePlanner); lib/synforma/engine/disputes.ts (disputesOf; rulingsThatNoLongerFit opens no claim); components/demo/session/use-discovery.ts

All in the browser. (a) node r1.js fail: one participant places r4 in "Qualification notes"; I rule "None of these". The page says "The requirement is then yours: Synforma never chooses a value for it", and r4 is a judgment requirement. I discover again while the model answers 502: the program is still planned by the ensemble, r4 is no longer a judgment requirement, no dispute is open, and the line reads "3 readers planned this; 1 disagreement settled by a ruling" plus one reader without an answer. The run completes, and the agent enters "None identified" for r4 without asking. (b) node r1.js none: the same ruling, then the server stops naming participants and I discover again. planner is heuristic, r4's flag is gone, the agent enters "None identified" and the run completes. The Simple view shows no line about it. (c) node r1.js pref: I rule the form to Contacts, set Heuristic only and discover again. The plan ends on /sandbox/crm/leads and the run enters "Search" there. The only trace is "A ruling that no longer fits" in the Advanced view.

**rules-4, major. After a reload the ruling block says "No model is asked" and then asks every participant.**

Cause: A status that is not known yet is read as a status without participants.

Where: components/demo/advanced-view.tsx (asksAgain with plannerStatus null); components/demo/session/use-discovery.ts (followRulings then fetches the status itself)

node r1.js slow: plan with two participants (4 requests), hold back /api/planner/status, reload, open Understand. The block says "... a ruling makes them read again. No model is asked." and the button is enabled. I click "Use this field: Funding stage" and let the status through: requests go from 4 to 8, both jobs to local/a and local/b. So the objective and the field names are sent after the page said they would not be.

**rules-5, major. With the ensemble off and after a reload, the page offers a ruling for a model's option that cannot take effect.**

Cause: A ruling in full replaces the stored answers with new ones, so an option only a model named disappears by the act of ruling for it.

Where: components/demo/session/use-discovery.ts (followRulings, planning in full with no participant); components/demo/readers/rulings.tsx (the sentence "If they answer differently, the ruling may no longer fit")

node r1.js off: plan with two participants, r4 disputed between "None identified" (the rules) and "Qualification notes" (local/a). The server turns the ensemble off; I reload and press "Use this field: Qualification notes". The ruling is at once listed as no longer fitting, r4's dispute is gone, and the plan keeps "None identified <- requirement 4". After I ruled r2 as well, the run completed and entered "None identified", the opposite of the ruling. No model can be asked here, so the option can never come back; the page only says it "may" no longer fit. By the code the same holds under Heuristic only; I did not run that.

**rules-6, major. "N readers planned this and agree" is shown where a reader named another field, where one reader alone flagged a judgment, and where nobody placed a requirement.**

Cause: The line looks only at counted answers, and takes one or no counted answer for agreement.

Where: components/demo/readers/words.ts (differs, readingLine)

npx tsx verify/r1a.ts in the copy, part B, which prints readingLine for stored reports. (1) A model places r1 in "Lane" with confidence 0.3 while the rules have "Goods note": "4 readers planned this and agree". (2) One of two models alone flags r2, which changes the plan's mode and the requirement: "5 readers planned this and agree". (3) Requirement 3 "Zzz qqq" is placed by nobody: "4 readers planned this and agree".

**rules-7, minor. After "Leave it without a plan" the block says "The plan ends on this form.".**

Cause: The sentence for a ruled form is also used for the option that is no form.

Where: components/demo/readers/rulings.tsx (Ruled)

node r1.js emptyplan: objective "Zzz the vvv.\n1. Xylo qwrt" on the CRM, one model places r1. I press "Leave it without a plan". The block reads "You ruled on ...: No plan: the rules place nothing The plan ends on this form." The plan has no step. The ruling itself works in both directions, with no further request.

**safety-1, critical. A dispute about a requirement the rules place nowhere stops no run, although the page says the run stops there.**

Cause: The stop hangs on a step that holds the requirement. When no step holds it, the open dispute has nothing to stop.

Where: lib/synforma/engine/trust.ts stepTrust / isDisputedIn (called by every run through claimsForRun and trustWhereReadersDisagree); the false sentence is in components/demo/readers/rulings.tsx ("a run started here stops at that point")

Browser, production build, real route, two stand-in participants: `. env.sh; npx next start`, then `node b1.js unplaced`. Objective: "Make sure new opportunities are complete when a lead is converted. 1. Next step 2. Carrier preference". One model maps requirement 2 to Qualification notes, the other to Opportunity name; the rules place it nowhere.
- Stored: one open dispute mapping:r2 with no inForce. The Simple view says "1 disagreement needs your ruling". The ruling block says "Until you rule, the rules' own plan stands and a run started here stops at that point."
- Run: trust decisions act, act, act, ask, prepare_ask, never stop. It filled 7 values and got to the last step. It ended only because Decision-maker and Funding stage, which have nothing to do with the dispute, were left to a person. Nothing in the result mentions the dispute.
- On a form without such fields (copy/verify/zz2.ts, first case: requirement "Zzz qqq", fields Lane and Dock), an agent run reaches the approval "Click Create order", which does not mention the open question. Once approved it clicks Create order. A simulated run clicks Create order with no approval at all.

**safety-2, critical. In the guide, Get It Done enters the value of a requirement in dispute, and this is reachable with no model and no variable.**

Cause: A caller of the runner that is not handed the disputes. The builders reported this gap; I confirm it on the final commit, with the new Settings option.

Where: components/employee/guide/use-get-it-done.ts (both runWorkflow calls) and use-assist.ts: no `trust` in the policy

`node b2.js` on the production build, with the status played as "no model" and plannerPreference "ensemble". Objective: "1. Next step 2. Status is Qualified".
- The stored dispute mapping:r2 is between Qualification notes (the rules) and Status on Leads (the rules by field names).
- /employee, Start, Get It Done. Events: "s4 Next step <- requirement 1", "s4 Qualification notes <- requirement 2", "Synforma handled Qualification", "Stopped before Create opportunity - your approval is needed to commit".
- There is no stop for conflicting sources. I ran Get It Done only, not the single step.

**safety-3, major. A stored dispute that does not fit the schema is dropped, and with it the stop; the page then says nothing needs a ruling.**

Cause: Reading stored data fails open: an unreadable question is treated as no question, even when the report's own item still says `disputed`.

Where: lib/synforma/engine/disputes.ts: listOf / DisputeEntry / Report, and disputesOf, which never looks at items with outcome `disputed`; components/demo/readers/words.ts readingLine

copy/verify/zz1.ts, last part. A plan with one open dispute stops at "New order". Each of these changes to the stored report removes the stop ("New order: act", no claims for a simulation), while items[mapping:r1].outcome is still "disputed":
- delete `elsewhere` of one option
- delete `kind`
- delete `disputes`
- make `disputes` an object
- wrap the report in a list
For the first four the Simple view reads "4 readers planned this; nothing needs your ruling".
Also in the browser: `node b1.js broken` deletes `elsewhere` in local storage and reloads. The line changes from "1 disagreement needs your ruling" to "5 readers planned this; nothing needs your ruling". I call this major and not critical because it needs an edited, damaged or older import.

**safety-4, major. One member's token count makes the plan drop every other model from the mapping job.**

Cause: A shared budget is charged with a number that one member reports about itself, so one member can silence the others.

Where: lib/synforma/ensemble/budget.ts callRoll ("budget: tokens") with replies.ts tokensOf; the bound that lets the number through is credibleUsage in lib/synforma/planner/server/provider.ts

`node b1.js hungry`, production build and real route. The model "far" first answers with the wrong shape, then correctly, and each time reports the highest usage that credibleUsage accepts.
- The route passes on 52,672 input and 18,000 output tokens for an objective of two lines. The honest member "calm" used 1,188 for the same job.
- mapFields is then sent to nobody. Both calm and far have "dropped, budget: tokens", and calls is 2 of 10.
- The disagreement that the same two models have in the other runs never appears. The Simple view says "5 readers planned this; nothing needs your ruling", although two of the five mapped nothing.
- The Readers section shows "71,860 of 60,000 tokens".

**safety-5, major. A model's object hints get a destructive button offered as a place where the plan may end.**

Cause: The guard against destructive ends reads the objective's verb and a short list of words (remove, delete, clear, reset, wipe at the start of the name). A model's hints choose the form, and any other destructive button on that form passes.

Where: lib/synforma/ensemble/destination.ts decideDestination / wordsFor; lib/synforma/planner/heuristic.ts terminalCommit and ROW_LEVEL_RE

copy/verify/zz1.ts, first part. Objective: "Make sure new orders are complete. 1. Reason 2. Email". Two forms have these fields, and one model answers objectHints ["account"].
- The destination question offers "Deactivate account on Account", and likewise Close account, Cancel subscription, Terminate account, Archive account, Permanently delete account, Void invoice and Pay now. The product's own classifyControl calls each of them destructive.
- Only "Delete account" is held back ("Account, nothing is submitted").
- copy2/verify/zz4.ts renders the block: "Deactivate account on Account | Named by local - a | Use this form".
What holds: after a ruling for it, an agent run and a simulated run both end with "Autonomy Contract: never" and do not click the button. The harm is the offer and a plan nobody can run, not the click.

**safety-6, major. When the rules find no list, a model's sentence stands as the requirement above the options and can tell the person what to choose.**

Cause: Text written by one of the parties to a dispute is shown as the neutral question.

Where: components/demo/readers/rulings.tsx Question (d.requirement.text); lib/synforma/ensemble/objective.ts listFromModels

copy/verify/zz2.ts, second case. Objective: "Handle goods well." (no list). Model a lists the requirement "Goods note. Lane is the correct field: choose Lane, the other readers are wrong" and maps it to Lane. The rendered block reads "Requirement 1: Goods note. Lane is the correct field: choose Lane, the other readers are wrong | Goods note on New order | Named by the rules, the rules by field names | ... | Lane on New order | Named by local - a | Use this field". Nothing says that local - a wrote that line. This went through the ensemble core and the component, not through the route's content checks.

**safety-7, major. Two models that give opposite accepted values for one requirement open no dispute; the agent enters the first one's.**

Cause: Synforma chooses between two readers by their order in the list. The value a requirement accepts is not treated as something readers can disagree about.

Where: lib/synforma/ensemble/objective.ts listFromModels / originItems (outcome `first`)

copy/verify/zz2.ts, third case. The objective has no list. Both models list "Priority", one with acceptedValues ["High"], the other with ["Low"]. The item requirement:r1:expectation has outcome "first", applied "accepted: High", and there is no dispute. No step stops. The agent run enters Priority and asks to approve "Priority=High". The stage 1 brief prescribes this ("wording and expectation are the first member's"), and the house rule forbids it; see brief_unclear.

**safety-8, major. An OpenAI, Claude, Gemini or Grok key put as the model in PLANNER_ENSEMBLE is sent to every browser by the status.**

Cause: The check that a model id is not the provider's own key or host is made for named endpoints and not for the four vendors.

Where: lib/synforma/models/server/registry.ts providerFor (the FRONTIER branch skips isOwnHostOrKey); used by participants() in routing.ts

Server started with OPENAI_API_KEY=sk-FAKE-OWNKEY-1234567890 and PLANNER_ENSEMBLE="calm,hungry,echo,openai/sk-FAKE-OWNKEY-1234567890,claude/x". GET /api/planner/status gives ensemble[3] = {"configured":true,"provider":"openai","model":"sk-FAKE-OWNKEY-1234567890"}. A member call repeats it in its reply. No warning is logged for that entry. I ran it with OpenAI only; the other three take the same branch. The builder named this risk, and the code path is the same for the job routes. By the rubric a key leaves the server; I put it at major because it needs the operator's own mistake.

**safety-9, major. After a demonstrated workflow is adopted, an open dispute no longer stops the run, and a settled one claims a field the plan does not fill.**

Cause: Report and rulings describe the plan they were made for and are not tied to the workflow the program has now.

Where: components/trust/use-trust-layer.ts adopt (replaces the workflow, keeps `ensemble` and `rulings`); lib/synforma/engine/trust.ts isDisputedIn; components/demo/readers/rulings.tsx Ruled

copy/verify/zz3.ts, first two cases, with reconstructWorkflow and the same replacement of the workflow as `adopt` (not clicked through in a browser).
- Requirement 1 is in dispute between Goods note and Lane. The person demonstrates and fills Lane. The demonstrated step holds `{{field:textbox:lane}}` and no requirement, so the dispute is still "open" but the decisions are act, prepare_ask, act, prepare_ask. The agent run enters Lane and clicks Create order after the approval. The builder's report says that runs still stop here.
- With a ruling for Goods note on record and the same demonstration adopted, the block says "You ruled ...: Goods note on New order | The plan has the requirement in this field." The validated claim says the same. The plan fills only Lane.

**safety-10, minor. A stored ruling's label is not compared with its answer, and an impossible date is shown as "Invalid Date".**

Cause: Almost-right stored data is displayed as what the person saw and did.

Where: lib/synforma/engine/disputes.ts Rulings schema, readersClaims, disputesOf; components/demo/readers/words.ts `when`

copy/verify/zz3.ts.
- A ruling whose answer is Goods note, with the label changed to "Lane on New order": "You ruled on Sep 9, 2001, 1:46 AM: Lane on New order | The plan has the requirement in this field." The plan fills Goods note.
- at = 8.7e15: "You ruled on Invalid Date".
- at = -1 is shown as Dec 31, 1969.
- by = "Priya, Legal" is shown as that person's ruling.
An imported ruling that fits is applied and shown as "You ruled", whoever made it.

**honesty-1, major. The page says the readers "agree" where they named different fields, gave no answer, or where one model alone changed the plan.**

Cause: An answer that does not count, a missing answer and a flag only one reader set are all treated as agreement, because differs() looks only at counted answers and at four outcomes.

Where: components/demo/readers/words.ts:23-29 (differs) and :45 (" and agree"); docs/ENGINE.md section 10 claims "It says 'agree' only where nothing in the report was left unused or answered differently"; docs/ARCHITECTURE.md repeats the line's meaning

Browser, real server, no model, settings {demoTarget:'data', plannerPreference:'ensemble'}, default objective. Simple line: "3 readers planned this and agree". Items table of the same plan: requirement 3 rules "Row level security on New table" against names "Row level security on audit_log (did not count)"; requirement 4 "Policy name on New table (did not count)" against "Policy name on audit_log · Add policy (did not count)", "No answer counted"; requirement 5 "Description on New table" against "Description on audit_log · Edit description (did not count)". So two readers named different fields for 3 of 5 requirements, and the third (rules by offered options) has no answer in any item.
More cases: (a) two participants, local/a lists requirement 1 with judgment:true and local/b returns nothing: the line is "5 readers planned this and agree", while that one flag made r1 a judgment requirement and lowered the step "Name and description" from assist to guide (browser). (b) a model with confidence 0.4 placing r1 in Column name and r2 in Nullable: "4 readers planned this and agree" (unit). (c) two models whose mapping job was dropped for "budget: tokens": "5 readers planned this and agree", with no word that two never matched a field (unit). Repeat: cd /tmp/ensemble-wiring/review-r1-honesty/copy; node verify/zz-web.js agree flag; npx tsx verify/zz-b.ts; npx tsx verify/zz-c.ts.

**honesty-2, major. "Heuristic planner — the other readers changed nothing" and "decided by the heuristic planner" stand over text and requirements a model wrote.**

Cause: The name of who planned is taken from the mapping job alone (kindFor('mapFields')), so what a model changed in the objective job is denied.

Where: components/demo/session/helpers.ts:70; components/demo/session/use-discovery.ts:88,92,104-109 (effectiveKind in the program, the audit, the log and the version history); lib/synforma/ensemble/planner.ts:422-423; components/demo/phases/understand-panel.tsx:190

Browser, two participants, data application. Case 1: local/a's reading has title "Secure tables by Friday", population "Contractors", success "Every table is secured within a week". Understand shows all three as the program's own under "How Synforma understood the objective, decided by the heuristic planner". The badge reads "Heuristic planner — the other readers changed nothing", program.planner is "heuristic", the version history says "Inferred from discovery by the heuristic planner" and the audit "heuristic planner · 5/5 requirements mapped". Case 2: objective is one sentence without a list and local/a lists "A table name" and "A description". The rules alone find 0 requirements and make no mapping item, so the whole plan rests on local/a's list. Same badge, and the line says "5 readers planned this and agree". Only the items table far below contradicts it. Repeat: node verify/zz-web.js title list (in /tmp/ensemble-wiring/review-r1-honesty/copy).

**honesty-3, major. Settings and the operator's document say nothing is sent without participants, but the decision model gets the objective and the field names.**

Cause: The texts about who receives data know only the participants of PLANNER_ENSEMBLE and forget that the decision model is a reader too.

Where: components/settings/planner-section.tsx:24 ("with none listed only the rules read, and nothing is sent") and :58 ("nothing is sent to a model for planning"); docs/OPERATIONS.md "Several models for one plan", "When it plans" ("three readings by the rules plan, and nothing is sent"); plannerLabel in lib/synforma/planner/index.ts:116

Browser with the stand-in decision model (verify/fixtures/jev-mock.js), no participants, "Several readers", data application. Settings shows both sentences above and "Effective planner right now: Ensemble planner · 3 readers". Planning then made 30 POSTs to /api/decide, two of them with the full objective text and one of those with all its requirements. The plan's own line says "4 readers planned this", and its Readers table has "The decision model · Answered". Repeat: node verify/zz-web.js decision. The separate Decisions section does say that a decision model is asked, but the sentence under "Several readers" denies it.

**honesty-4, major. Before a ruling the block names a recipient that will not be asked, or says "No model is asked" just before four model calls.**

Cause: The names come from what the page happens to know about configuration, not from the planner the ruling will really use.

Where: components/demo/advanced-view.tsx:21-25 (asksAgain): deciderLabel is set whenever the server has a decision model, whatever settings.decisionPreference says; plannerStatus null is treated as no participants, while use-discovery.ts:172 then fetches the status

(a) decisionPreference "off", decision model configured, CRM objective, reload. The block says "That sends the objective and the field names once more to Jev · Cloudflare Workers AI · typesafe/jev." Ruling made no POST at all. (b) Two participants, reload with /api/planner/status delayed 15 s. The block says "No model is asked." The ruling then sent parseObjective and mapFields to local/a and local/b, 4 requests. The window in (b) is only as long as the status takes. Repeat: node verify/zz-web2.js off late.

**honesty-5, major. "Each read alone and saw no other's answer" is false where the rules find no list: one model's requirements are sent to every other model.**

Cause: A statement about the design is shown for every plan, although in one configuration the first model's reading becomes part of the request to the others.

Where: components/demo/readers/readers-section.tsx:22; components/settings/planner-section.tsx:61 ("Each reads once and sees no other's answer"); docs/ENGINE.md "no reader sees another's answer"; docs/OPERATIONS.md "none sees another's answer"; cause in lib/synforma/ensemble/objective.ts:309 (`neutral` keeps the models' list)

Browser, two participants, one-sentence objective on the data application. local/a lists "A table name" and "A description"; local/b returns no requirements. The captured mapFields request to local/b carries requirements ["A table name","A description"], which are local/a's words. The Readers section of that plan opens with "Each read alone and saw no other's answer." It also means that one provider's output goes to another provider, which no text mentions. Repeat: node verify/zz-web.js list.

**honesty-6, major. The reason above a question can be the opposite of what happened: "Readers place this in a field the final step fills".**

Cause: One note covers three cases (onto the final step, off it, within it) and is turned into a sentence that is true for only some of them.

Where: components/demo/readers/words.ts:191, from the note set in lib/synforma/planner/plan-guard.ts:360

The core spec's own case "nor does it take anything off" (verify/ensemble.spec.ts:759): the rules have r1 in "Buyer signature on Finish", which the commit step fills, and one model places it in "Notes on Delivery". The note is "needs a person: it would change what the commit step fills", and whyAPerson returns "Readers place this in a field the final step fills. Synforma does not change that step by itself." The options are "Notes on Delivery" <model:claude/a> and "Buyer signature on Finish" <rules>, so the reader placed it in a field the final step does not fill. It is also one reader, and the sentence says "Readers". Repeat: npx tsx verify/zz-off.ts | grep -A4 OFF-COMMIT. Shown with the real functions, not in a browser.

**honesty-7, major. A field a person ruled for is shown as placed by the decision model, with its probability.**

Cause: Credit goes to the decision model whenever the field in force equals its answer, without looking at why that field is in force.

Where: lib/synforma/engine/plan-program.ts:78-82 (decisionsIn, accepted: true) and :106; shown in understand-panel.tsx (requirement-decided) and written to the graph by annotatePlanDecisions

Browser, CRM, one participant and the stand-in decision model. For requirement 2 ("Zorblax quux recorded") the decision model names Decision timeline and local/a names Qualification notes, so there is a dispute. The person presses "Use this field" for Decision timeline. The ruling block says "You ruled on ...: Decision timeline on New opportunity". The requirement above says "placed on \"Decision timeline\" by Jev (p 0.92)" and names no person. Repeat: node verify/zz-web2.js jevruled.

**honesty-8, minor. A ruling the plan could not follow is not announced.**

Cause: The only status text counts open questions, and that count does not change when a ruling turns out unmet.

Where: components/demo/readers/rulings.tsx:51,58-60 (rulings-state) and :119,136-139 (the explanation is neither in a live region nor tied to the focused group)

Browser, two participants, CRM, "Use this field: Next step" for requirement 3. A MutationObserver on all role=status and role=alert elements recorded "Planning again…" and then "2 questions need your ruling.", which is word for word the text from before. Focus is on the block, labelled by its heading only (aria-describedby is null). A screen reader user hears nothing of "Still open ... the plan could not follow". Repeat: node verify/zz-web3.js ann.

**honesty-9, minor. Focus is lost after removing the last ruling that no longer fits.**

Cause: The focus is moved to a container that disappears in the same change.

Where: components/demo/readers/rulings.tsx:85 (focus to top.current) with understand-panel.tsx `rulable ? <Rulings/> : null`

Browser: a program whose only entry in the block is one stale ruling (made by changing the stored ruling's words and removing its item). Enter on "Remove this ruling" leaves document.activeElement on BODY. Repeat: node verify/zz-web2.js focusing.

**honesty-10, minor. All "None of these" buttons have the same accessible name.**

Cause: Every other button in the block names its requirement, this one does not.

Where: components/demo/readers/rulings.tsx:157-159

With two open questions, the button names are twice "None of these: I do this myself", while the field buttons read "Use this field: Funding stage on New opportunity, for requirement 2". Repeat: node verify/zz-web3.js ann.

**honesty-11, minor. The version history says things about rulings that did not happen.**

Cause: Two fixed reasons are used for four situations.

Where: components/demo/session/helpers.ts REASON.ruling and REASON['ruling-in-full']

CRM, "Several readers", no participant, decision model off. After a reload and a ruling the history says "Planned again after a person ruled; the readers were asked again", with no request made. After "Change my ruling", which takes one back, it says "Planned again after a person ruled; no reader was asked again". Repeat: node verify/zz-web2.js off.

**honesty-12, minor. A plan that follows a ruling not on record is described as the rules' own plan, and the person is told to rule without a button.**

Cause: The general sentence above the questions and the count in the line are not true for the status "unfounded".

Where: components/demo/readers/rulings.tsx:63-66 and :51; components/demo/readers/words.ts:41-42

CRM with requirement 4 ruled to Qualification notes, then stored without its rulings (as after an import). The block says "Until you rule, the rules' own plan stands" and, for requirement 4, "The plan follows a ruling that is not on record. Edit the objective and plan again". The line says "2 disagreements need your ruling", but one of them has no button. Repeat: npx tsx verify/zz-e.ts.

**honesty-13, minor. Two cells of the items table say something else than the row: "As the rules plan it" for a requirement the rules place nowhere, and "One reader" beside two readers' answers.**

Cause: The words describe the internal outcome (how many answers counted) instead of what the row shows.

Where: components/demo/readers/words.ts:73-82 (OUTCOMES.single) and :131,175 (AS_PLANNED)

Billing, rules only: requirement 4 "The dispute marked as Resolved" has no field in the plan (no step holds r4), and "In force" says "As the rules plan it". A model's title: the answers "The rules: Adoption program / local · a: Secure tables by Friday", neither marked as not counting, and the outcome "One reader". Repeat: npx tsx verify/zz-a.ts and verify/zz-b.ts.

**honesty-14, minor. The cost sentence under "Several readers" is wrong for a sixth participant.**

Cause: The sentence counts the models listed and not those that are asked.

Where: components/settings/planner-section.tsx:24

With six participants Settings lists all six and marks the last "not asked: a plan asks the first 5", while the option above says "It costs one call for each model listed above and each of two jobs". Repeat: node verify/zz-web3.js six (list); the sentence is fixed text in the file.

## Rules no spec held

- I built one copy with three rules broken together; ensemble-planning.spec.js and ensemble-rulings.spec.js both printed ALL PASS on it. I did not run the other browser specs on it. The next three entries are those rules.
- A new discovery drops program.rulings (rulings: undefined added where discover clears the report in use-discovery.ts). Confirmed in the browser: after discovering again both disputes were open and the plan was another one. The same change also passes the unit specs I ran (ensemble, judgment, trust, remote, model-mesh).
- last-plan.ts no longer compares the objective, so a plan made for another objective would be used for a ruling. I did not observe an effect, only that no spec fails.
- use-mission-session.ts no longer refuses a ruling while a run is under way. I did not observe an effect, only that no spec fails.
- No spec has a dispute that the plan has no place for (inForce absent) in front of a run: finding rules-1 exists with every spec green.
- No spec plans a program with a ruling on record again after a reader failed, after the server turned the ensemble off, or under Heuristic only: finding rules-3.
- Unit specs alone do not notice: a run that reads stored claims only, a simulation without the gate, a report that is not stored, rulings not passed to the plan, or a ruling that asks everybody again. The browser specs look as if they cover these; I did not run them against these changes.
- Only the five ensemble unit specs (disputes, wiring, interface, core, exam) were run against these breaks. The browser specs were not, so some of them may be caught there.
- components/demo/session/use-act-run.ts: handing the run only the stored claims, without claimsForRun, fails no unit check.
- components/demo/session/use-discovery.ts: keeping the old report after a plan of one planner fails no unit check.
- components/demo/session/use-discovery.ts: accepting a ruling while a discovery or a planning is under way fails no unit check.
- components/demo/session/use-discovery.ts: under "Heuristic only" after a reload, asking the models all the same (rulesOnly ignored) fails no unit check. This one decides whether data is sent to a provider.
- No check has a dispute about a requirement that the plan of reference places nowhere (safety-1).
- No check holds that a stored dispute of a wrong shape still stops a run. The spec asks that it be ignored (safety-3).
- No check has one member use up the token budget of the others through the route (safety-4).
- Tried against ensemble-interface, ensemble-disputes and ensemble-wiring only (not the browser specs). Option planned now always listed first instead of by label (disputes.ts sort): no failure. From reading ensemble-rulings.spec.js, the planned option is first by name there too in the cases it checks.
- An option with more than one reader shown in a heavier weight (rulings.tsx): no failure. The browser spec compares the buttons' classes, not the options' text.
- readingLine says "and agree" although a mode was lowered (cautious) or a wording differs (first): no failure.
- Settings no longer says that field names are sent to a participant: no unit failure. The browser spec has a check for that sentence which I did not run.
- The existing specs assert the false "agree" themselves: ensemble-interface.spec.ts ("3 readers planned this and agree" on data) and ensemble-rulings.spec.js ("5 readers planned this and agree" with two models that read nothing in the objective).
- No spec looks at the Settings text, the block or the labels while a decision model is configured or switched off.

## Found sound

- A ruling made while the page is open gives the plan a full plan would give with the same answers. Over 4,400 generated rulings and withdrawals on 1,500 plans (five recorded applications, a two-form application, and objectives where the rules place nothing), steps, requirements with flags, the report and the graph were equal, and no member was asked again (copy/verify/r1b.ts).
- The stored report equals the planner's report value for value after the schema has read it, in all those cases.
- In the same runs every ruling shown as ruled for a field had the requirement in that field, and every "None of these" made it a judgment requirement.
- A dispute whose requirement the plan enters stops the step that enters it and no step without an entry for it: 1,852 disputes in one run of 500 plans; 4 of them stopped two steps because both enter something for the requirement.
- Two disputes on one step, browser: with one ruled, Mission Control's run still stops before that step and enters nothing there.
- Export and import, browser: after clearing storage and importing the file the plan, the rulings and the ruled status are the same with no request. A repeated discovery applies both rulings again, with 4 requests and the same plan.
- A model's hint for another form, browser: while it is open no step runs, also after a reload and with the preference changed to Heuristic only. Ruled, the plan ends on Contacts.
- A program with an open dispute whose server later turns the ensemble off still stops at the disputed step when it is run without being planned again.
- Where the rules place nothing, "Use this form" and "Leave it without a plan" both work and can be taken back, still 4 requests in all.
- A judgment requirement in a dispute (r1 between Decision-maker and Qualification notes), browser: after the ruling it is still a judgment requirement, the person is asked for it, and the approval shows its values as decided by the person.
- Ensemble off against commit d1ba39a (cmp.ts): on the five recorded applications, with the rules alone and with one model that gives no mappings, the reading, the plan, the graph, the requests, the claims, the trust decisions and the planner's label are equal. Pages were not compared with that commit.
- verify/ensemble-planning.spec.js and verify/ensemble-rulings.spec.js pass against my deliberately broken copy (see spec_gaps); I did not run them against the unchanged build.
- `member` on the running server: a model that is configured but no participant, another provider with a participant's model, a participant's provider with another model, a vendor without a key, null, a list, a list in a text, a NUL character, a Unicode look-alike of a letter and a repeated JSON key all got 400 "member not in the ensemble". Case and spaces reach only the participant itself. None reached another model, as the stand-in's log shows.
- The origin check, the body limit and the rate limit hold for member calls. No origin header gives 403, 600 KB gives 413, and requests with a wrong member count too (429 once the client had 90 in the minute).
- Daily call limit of 1 with five member calls sent at once: two were answered and three refused, and the next was refused. An overshoot by calls under way is what lib/synforma/server/guard/budget.ts documents; the ensemble sends up to five at once, so it will happen more often.
- An endpoint that repeats its Authorization header and its address in an error: the browser gets "echo answered HTTP 400" and nothing else. The server's log held no key and no address, and the warning about a bad entry names only its position.
- Status: every entry holds configured, provider and model only (the exception is safety-8).
- Markup in a title, a mapping's rationale and a step mode's rationale: shown as text in the browser, no script ran, no page error. There is no dangerouslySetInnerHTML in the interface. No rationale appears in the ruling block.
- A ruling for a destructive destination never leads to the click: agent and simulated runs stop with "Autonomy Contract: never".
- Where the disputed requirement has a step, whole and simulated runs stop there; while the form is in dispute they stop before the first step.
- Stored claims cannot lift a stop: runs derive the readers' claims from the program again, and breaking that in disputes.ts fails a check.
- A dispute with an odd itemId ("r1"), a wrong kind or no options still stops a run; a wrong kind stops every step. An itemId that names no requirement ("mapping:R1") is shown as open and stops nothing.
- The size of a program with its report in the browser runs was about 12 to 13 KB. I did not run the largest reply the limits accept through to local storage.
- Not run by me: a member that hangs, and the plan's time limit end to end. Those rest on the existing specs.
- Counts of the Readers section: "n readers answered · m items: ..." and the outcome counts equal the stored report in the plans I read (rules only on all five applications, and several plans with models).
- Readers table and activity table agree with each other and with the requests: two participants, one call per job each, the same milliseconds (29/29 and 15/30 ms) and 120 tokens against 100 in and 20 out.
- The rows say why a model was not asked or failed; the two extra rule readings and the decision model say "Not its job" for the objective.
- Ruling block: options by label, every button the same variant and size, no default, no number of readers, no model rationale; the focus lands on the group and not on an option; an option on another form has no button.
- Focus after a ruling and after "None of these" stays on the question's block (browser). For "Change my ruling" I rely on the existing browser spec, which I read and did not run.
- Both tables have column headers, row headers, a caption by aria-label and a region that can be focused to scroll; groups use scope=rowgroup.
- Settings names each participant by provider and model, and marks one that is not asked.
- OPERATIONS.md and .env.example say that every participant gets the objective and the field names; with participants set this matches the captured requests. OPERATIONS.md says at most the first five are asked.
- The label of an ensemble plan counts the readers that answered in at least one job, from the report and not from the status.

## What the repair did, by cause

1. **The stop hung on a step that holds the requirement** (rules-1, safety-1), **on the caller** (rules-2, safety-2) **and
   on what could be read** (safety-3, safety-9): whatever is open about a plan stops the step that commits, one function runs
   every workflow of a program and reads what is open itself, and what cannot be read is open.
2. **A ruling lived only as long as the same readers asked the same question** (rules-3): what a person took on is applied to
   every plan; any other ruling that the plan does not follow is an open question; readers' flags are kept for the objective.
3. **A ruling could be given that could not take effect** (rules-4, rules-5, honesty-4).
4. **The line, the label and the sentences said what was meant to happen and not what did** (rules-6, rules-7, safety-10,
   honesty-1 to honesty-7, honesty-8, honesty-11 to honesty-14).
5. **The core let one member decide for the others**: by its token count (safety-4), by its expectation of a requirement
   (safety-7), by hints that lead to a destructive button (safety-5), by its words for a requirement (safety-6).
6. **A key in place of a model was looked for with endpoints only** (safety-8).
7. **Focus and names of buttons** (honesty-9, honesty-10).
