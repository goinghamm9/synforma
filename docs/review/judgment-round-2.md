This file is temporary: it is removed again before the pull request is merged.

# Judgment rule, review round 2: the findings as the three reviewers reported them

## Round-1 findings found still open

### commit-3

closed: False

Closed when the plan binds the box ({{req:r1}}): asked, abandoned. Not closed for the round-1 form itself (fieldset 'Options', boxes 'Decision-maker agreed' and 'Email me a copy') when the plan has no action for that box. The group name lowers its score below 0.5, so the run asks nothing and requests approval. Shown in r1.ts and, in Chromium on the production build, in b.js. See R2-C2.

### question-3

closed: False

The plain case is closed (one question, left listed once). It opens again when the field's section, label or address changes after the first question: a1.ts T8, three variants, each asked twice. See R2-Q1.

## New findings

### invention-INV2-1: A field that answers a flagged requirement under a name the lexicon does not connect is filled by the rules and submitted; if another field took the requirement, nothing even mentions it

Severity: critical. Demonstrated: True.

Where: lib/synforma/planner/heuristic.ts judgmentAnsweredBy / scoreField (threshold 0.5) and inferWorkflow (requiredFields become {{field:key}}); lib/synforma/engine/runner.ts judgmentOf, writeRefusal, unansweredRequirements

Evidence:

a4.ts and a2.ts, real HeuristicPlanner, real runWorkflow, fake-app with real grounding, requirement flagged by the rules themselves.
Case G: objective '1. A named decision-maker contact', els=[people('Primary contact',{required}), people('Approved by',{required}), CREATE]; p=await inferWorkflow(...); run(app(els), p.wf, {ask: answers({'Primary contact':HELEN})}).
Plan: `select Approved by:={{field:combobox:approved-by}} ; select Primary contact:={{req:r1}}`.
Result: completed; asked=[['Primary contact']]; approval 'Approved by=Tom Reyes — Procurement Analyst<rule>', 'Primary contact=Helen Marsh<person>'; saved with Approved by = Tom Reyes. No statement, because r1 counts as answered. In routine scope (Get It Done) 'Approved by' is also set to Tom Reyes.
Case B: the form has only 'Signatory' (also 'Authorised by'). Result: completed, asked=[], Signatory=Tom Reyes<rule>, submitted. The approval says Synforma found no field for requirement 1 while it lists the signatory it picked.
Repair (case F): plan 'Decision-maker', live required 'Signatory'; Next is refused; repairValidation selects Tom Reyes and clicks Next again. Output: 'Signatory carried to next screen: Tom Reyes — Procurement Analyst' in routine scope and in a single step. In a whole run the value is also entered, but the run then stops before the commit.
Where the threshold sits for 'A named decision-maker contact' (judgmentAnsweredBy): recognised: Decision-maker, Economic buyer, Approver, Executive sponsor, Key/Primary/Point of contact, Contact, Person in charge. Not recognised: Approving manager, Signatory, Authorised by, Approved by, Who decides, Who signs off, Owner, Decision owner, Decision authority, Final decision, Responsible manager, Purchasing lead. For 'Budget status confirmed (Approved or Allocated)': not recognised as a select: Funds available, Financing, Purchase approval, CapEx sign-off. As a box or a text field also not: Funding stage, Budget confirmation, Financial approval, Approval status. For other flagged requirements: 'Urgency agreed' does not find 'Priority' (chosen 'Low', submitted).

Suggested fix: A longer synonym list only moves the hole. Add a structural rule for when Synforma cannot tell: as long as a judgment requirement has no field that answers it with certainty, a field that is bound to no requirement and would get an invented value (source 'rule', in the fill loop and in repairValidation) is put into the question instead of being filled. The same should hold when the only match of the judgment requirement is weak, as with 'Primary contact'. In routine scope leave such a field. At the least, name those fields in the approval as possible answers to the requirement.

### invention-INV2-2: A flagged requirement that contains 'percent', '%', 'adoption' or 'sustained' is classed as an outcome and dropped: its approval field is set to 'Approved' by the rules and submitted, with no question and no statement

Severity: critical. Demonstrated: True.

Where: lib/synforma/planner/heuristic.ts parseRequirements (kind regex, line 129), parseObjective (filter kind !== 'outcome', line 186), judgmentAnsweredBy (`r.kind === 'outcome'` returns false); lib/synforma/engine/runner.ts unansweredRequirements and the option rule in writeRefusal (same exclusion)

Evidence:

a4.ts. parseRequirements('1. Discount percent with the sales director\'s approval\n2. Amount entered') gives ["Discount percent with the sales director's approval",'outcome',true], so the rules flag it as judgment and class it as an outcome. Form: Amount (required), select 'Director approval' [Select, Approved, Pending] (required). Default path with the real planner: plan `select Director approval:={{field:combobox:director-approval}}`; run completed; asked=[]; approval payload 'Director approval=Approved<rule>'; saved {Amount:'Confirmed','Director approval':'Approved'}. Giving the runner the full list with the flagged outcome requirement changes nothing: same result, no statement. a3.ts case H shows the same for a requirement {kind:'outcome', judgment:true} on 'Budget status', as a model could label it: filled by the rules, no question, submitted. Removing the exclusion in a private copy breaks no unit check, so nothing decides this either way.

Suggested fix: The judgment flag must not depend on `kind`. Never drop a requirement with judgment: true in parseObjective, and remove the `kind === 'outcome'` exclusion from judgmentAnsweredBy, unansweredRequirements and writeRefusal (or reclassify a flagged 'outcome' as 'field'). A flagged requirement without a field then at least appears as a statement. Add a case with a percentage.

### invention-INV2-3: Looking for a missing routine field clicks closed tabs without the write guard; where a choice is built from tabs, the run picks the judgment value and submits it

Severity: major. Demonstrated: True.

Where: lib/synforma/engine/runner.ts lookUp (up to 5 closed tabs), reach, closedOpeners and brokenAnswers; writeRefusal returns null for role 'tab' and 'button'; demonstration.ts turns a tab click into `expand`

Evidence:

c1.js, real driver and real document in the browser against the production build. Form: tablist 'Budget status' with tabs Requested (selected) and Approved, a 'Notes' input, 'Create opportunity' (stores the selected tab). Plan: a routine fill 'Cost centre' that is no longer on the form, then the commit. Objective '1. Budget status confirmed (Approved or Allocated)', r1 judgment=true. act({}, true, {workflowOverride: wf}) gave asked 0, one approval 'Requirement 1 … needs your judgment and Synforma found no field for it. Approving means you have judged it.', and the form submitted 'Approved'. Nobody chose it, and the approval does not say that Synforma switched it. a3.ts C1 shows the same in the runner; C2: a demonstrated `expand Approved` is replayed without a question. A choice made of toggle buttons or of menu items (C3) does get its own approval for that click, e.g. 'Tom Reyes', but is still chosen by the plan and recorded as decided by the rules.

Suggested fix: Apply the judgment test to clicks that can hold a value, whatever the role: for a tab, a toggle (aria-pressed) or a menu item, score the name together with its group or region, and treat a control whose name is an accepted value of a flagged requirement as a judgment control. Do not use such a tab as an opener in lookUp or closedOpeners. If a tab was opened only to search and nothing was found, go back to the one that was open.

### invention-INV2-4: Routine fields of the demo applications are taken for judgment fields; some of them end the run in front of the commit although the person answered everything

Severity: major. Demonstrated: True.

Where: lib/synforma/planner/heuristic.ts judgmentAnsweredBy (ANSWERS = 0.5, first-person statements at full weight, `switch` and description bonuses)

Evidence:

s.ts scored every form field of the discovered states (crm, billing, data, erp and assistant on v1; data, erp and assistant on v2) with each requirement flagged alone; b1.js ran ten of these cases on the real v1 applications with every question answered. With today's rule flags (only CRM r1 and r2 are flagged) no routine field on the v1 CRM form is taken. When a model flags one requirement:
- assistant r3 'At least one connected knowledge source': the switch 'Restrict answers to connected knowledge' (0.74) is asked. Run result: abandoned, 'Left for you: Restrict answers to connected knowledge (Synforma could not read your answer back before submitting)'.
- data r2 'A primary key column named id': 'Column name' is asked as well as 'Primary key'. Abandoned, neither can be read back.
- data r5 'A description recorded for the table': 'Table name' is asked too (completed).
- billing r3 'A note to the customer explaining the refund': the box 'I confirm this refund follows the refund policy' is asked as the answer to r3, in a second question (completed). r1 and r2 match the same box.
- data r3 'Row level security enabled': the box 'I understand new tables must keep row level security on'.
- assistant r2: 'Instructions' beside 'Instruction template' ends unreadable (the builders reported this one).
- CRM r4: each competitor box is a field of its own, which is a fair reading.
ERP: only Quantity and Unit price for r2, both right. Scores near the line: 'Cost centre' 0.51 (right), 'Column name' 0.46 to 0.48 by requirementFieldScore.

Suggested fix: Where one field of the form clearly answers the requirement (the planned one, score near 1), ask about a second field only if its own name carries the requirement's main word as its subject, not only in its qualifier. Ask about a first-person statement as a statement (the person ticks it), not as the answer to an unrelated requirement. Do not let a field that the screen never repeats end a run when its live value could be read before the last Next. Add the table of real application fields as a spec.

### invention-INV2-5: A demonstrated CRM workflow makes 'Opportunity name' a judgment field for the decision-maker requirement

Severity: major. Demonstrated: True.

Where: lib/synforma/engine/demonstration.ts reconstructWorkflow: when no judgment requirement answers the field, `best.s >= 0.3` still binds it to a flagged requirement with plain requirementFieldScore

Evidence:

b1.js on the real CRM, objective as shipped. Trace on v2, reconstruct() gives `Opportunity name:={{req:r1}}` with r1 = 'A named decision-maker contact' (requirementFieldScore 0.50, from the lexicon's contact = name). judgmentAnsweredBy excludes exactly this field, but the fallback binding at 0.3 puts it back, and judgmentOfAction then trusts the template. Replay: 'Left for you: Opportunity name, Economic buyer, Budget confirmation.' So every replay of a demonstrated CRM workflow asks the person to decide the opportunity name as the answer to requirement 1, and a run where it is left cannot submit.

Suggested fix: In the fallback, leave judgment requirements out of the candidates: if judgmentAnsweredBy returns nothing for a field, bind it only to an unflagged requirement at 0.3, otherwise use {{field:key}}. Check the demonstrated binding of 'Opportunity name'.

### invention-INV2-6: A person's entry goes into one of two fields with the same name without asking which one was meant

Severity: minor. Demonstrated: True.

Where: lib/synforma/engine/runner.ts entryFor / usedEntries; judgment.ts personEntryFor

Evidence:

a3.ts case D: two required selects 'Approver', section Travel and section Budget, requirement 'A named decision-maker contact', context {approver: TOM}, personKeys ['approver']. The run enters Tom Reyes in Travel/Approver as the person's decision and asks only about the other. The person wrote one name without a section, so nobody gave it for that very field. The rule 'when it cannot tell, it asks' is not kept. usedEntries only makes sure that the first field on the page wins.

Suggested fix: Use an entry by field name only when exactly one field on the screen, and one met so far, has that name. Otherwise ask about all of them.

### invention-INV2-7: A person's entry for a judgment field is typed into a routine field when the live name differs from the key

Severity: minor. Demonstrated: True.

Where: lib/synforma/engine/runner.ts usableContext; judgment.ts routineContext; heuristic.ts contextValueFor (partial word match)

Evidence:

a3.ts case E: context {decisionMaker: TOM}, personKeys ['decisionMaker'], live judgment field 'Economic buyer' (planned under that name), routine required text field 'Maker of decision notes'. The person is asked about 'Economic buyer' and answers Helen. The routine field receives 'Tom Reyes — Procurement Analyst', source 'context'. Section P says a person's entry is used for the field it names and for no other. routineContext removes a key only when it equals the name of a met or planned judgment field, and here it equals neither.

Suggested fix: Give routineContext the same test as for a field: drop a person's key whose words answer a judgment requirement (judgmentAnsweredBy on a field with that name), and use a person's key for a routine field only when it names that field exactly.

### commit-R2-C1: A radio group whose first choice is disabled is never met: the application's default is submitted, and the approval says Synforma found no field

Severity: major. Demonstrated: True.

Where: lib/synforma/engine/runner.ts lookAround ('if (f.disabled || isSearch(f)) continue') and isOn; lib/synforma/interaction/snapshot.ts: the radio group model is built from its first input, so model.disabled is the first choice's state

Evidence:

Chromium, production build, real discover, plan and act through /dev/engine (b.js and fx.html, page served by context.route). Objective: '1. A named decision-maker contact\n2. Budget status confirmed (Approved or Allocated)'. The plan was made on a form without the group; the run used a form with <fieldset><legend>Budget approval</legend><input type=radio name=b value='Not reviewed' disabled><input type=radio name=b value=Approved checked><input type=radio name=b value=Allocated></fieldset>. Snapshot: 'Budget approval DISABLED=Approved'. Result: outcome completed, asked [[Decision-maker]], approval text 'Requirement 2 (...) needs your judgment and Synforma found no field for it', saved {dm:'Tom Reyes...', ref:'Synforma', b:'Approved'}. The same page without 'disabled' on the first radio: both fields asked, run abandoned with 'Left for you: Budget approval'. On the fake app (a1.ts T9b), when the group is planned it is asked about, the person answers 'Approved', and the run ends with 'Budget approval (it is no longer on this screen)'.

Suggested fix: A radio group is disabled only when every choice is; use disabledOptions for the rest. Also take note of disabled judgment fields that hold a value instead of skipping them, so that the gate and the 'no field' statement know them.

### commit-R2-C2: A group name or help text takes a judgment field below the 0.5 threshold, so it is neither asked about nor kept from submission (round-1 commit-3 form)

Severity: major. Demonstrated: True.

Where: lib/synforma/planner/heuristic.ts scoreField / judgmentAnsweredBy (ANSWERS = 0.5; similarity(hint, name + description) * 0.2)

Evidence:

Chromium, same setup, form with <fieldset><legend>Options</legend> 'Decision-maker agreed' (checked by the application) and 'Email me a copy'. Result: completed, asked [[Decision-maker]] only, approval lists two fields and not the box, saved {dm:'Tom...', ref:'Synforma', agreed:true, mail:true}. a2.ts table, judgmentAnsweredBy([R1], field), without description -> with description 'Options' -> with 'Who signs the contract': 'Decision-maker agreed' true/false/false; 'Second decision-maker' true/false/false; 'Decision-maker role' true/false/false; 'Primary contact' true/false/false. 'Economic buyer' and 'Champion' stay true. The names that flip score 0.503 when bare, so any extra word in the description is enough. 'Budget holder' scores 0.476 for 'Budget status confirmed'. The threshold checks in judgment.spec use fields without a description.

Suggested fix: Score the name alone and the name with the description, and take the higher. A description may add evidence but never remove it. Add threshold checks with a group name and with help text.

### commit-R2-C3: A judgment field the run uncovers behind a tab is not noted: the run submits the application's default without asking, and without naming the field in the approval

Severity: major. Demonstrated: True.

Where: lib/synforma/engine/runner.ts: lookUp and open (openers clicked without lookAround); openJudgment (lookAround runs before brokenAnswers opens tabs)

Evidence:

Chromium, same setup, form with tabs Main (Decision-maker), People ('Economic buyer', default 'Helen Marsh - VP Operations') and Notes (Internal reference, required). Looking for the routine field, the run opens People, then Notes. Result: completed, asked [[Decision-maker]], approval fields 'Internal reference, Decision-maker', saved {dm:'Tom Reyes...', eb:'Helen Marsh - VP Operations', ref:'Synforma'}. a1.ts T2 shows the same on the fake app (clicked People, Notes, Main, Create opportunity). a1.ts T3: the gate itself opens the tab to read the answer back. Step 1 has Decision-maker and Next; the summary screen has closed tab People with Decision-maker and 'Economic buyer'=Helen. Clicked Next, People, Summary, Create opportunity; one question, approval without 'Economic buyer', completed.

Suggested fix: Run lookAround on the page every time open() returns a new one. In openJudgment, collect the open fields after brokenAnswers, or repeat until no new field was met.

### commit-R2-C4: With approvals turned off, a routine button that turns into the commit during the click is clicked while a judgment field is open

Severity: major. Demonstrated: True.

Where: lib/synforma/engine/runner.ts refusal(): with !requireApproval a gated control is allowed when ctx exists; only changedAnswer() is checked, not the open fields

Evidence:

a1.ts T1: fakeApp(pageWith([DM,NEXT]), onClick, beforeClick: once -> show([DM, button('Save opportunity',{key:NEXT.key})])); plan: fill DM {{req:r1}}, click Next; person answers null; policy.commits 'auto'. Result: clicked ['Save opportunity'], saved 'Decision-maker=Select a contact', with the field left a moment earlier. The same run with commits 'ask' stops: 'Left for you: Decision-maker', nothing clicked. gate() judged the control routine and returned; the second look in perform finds class C and lets it through.

Suggested fix: In refusal(), for a whole agent run, refuse a gated live control unless the gate has passed for this very control in this attempt (the gate can record the ControlIdentity it let through, also in auto mode). The attempt loop then asks the gate again.

### commit-R2-C5: What changes while the approval is open is caught only for an enabled field on the screen: a review value, a disabled field or a new judgment field passes

Severity: major. Demonstrated: True.

Where: lib/synforma/engine/runner.ts changedAnswer() (reads only isOn fields, which excludes disabled ones), called from refusal()

Evidence:

a1.ts, approve hook changes the page and returns 'granted'. T6: the review screen read 'Decision-maker: Tom Reyes' at the request and 'Helen Marsh' at the click: completed, clicked Create opportunity. T6b: a required 'Economic buyer' holding Helen appears during the approval: saved {'Decision-maker':'Tom...','Economic buyer':'Helen...'}, never asked about. T6c: the field becomes disabled and holds Helen: saved {'Decision-maker':'Helen Marsh - VP Operations'} while the approval showed 'Tom Reyes (person)'. ENGINE.md says the fields 'are read again right before the request and once more right before the click'.

Suggested fix: Repeat the full check (lookAround plus the read-back of every answer, without opening tabs) right before the click. Refuse when an answer no longer stands or a judgment field is open, so that the gate runs again.

### commit-R2-C6: The review screen confirms an answer by its words only, so 'A+' is confirmed by 'A-' and '> 30 days' by '< 30 days'

Severity: major. Demonstrated: True.

Where: lib/synforma/engine/judgment.ts repeats() (wordsOf drops signs and symbols; the number branch strips trailing text) and repeatsAnswer() for groups

Evidence:

a1.ts T4: field 'Credit rating' answered by the person, then Next, then a review screen with the definition 'Credit rating'. Answer/shown: 'A+'/'A-', '> 30 days'/'< 30 days', '100'/'100k', '5'/'5%', 'Level 1'/'Level -1'. All five: approval requested and Create opportunity clicked. T5: the box 'Budget approved' answered 'false' in the group 'Risk checks', review line 'Risk checks: All 3 selected': taken as confirmation, because the list does not contain the box's name; approval requested, completed. holds() uses repeats() for free text too, so a changed sign in a text field is missed as well.

Suggested fix: Compare with symbols kept: normalise whitespace, case, dashes and brackets only, and treat +, -, <, >, %, k and a sign before a number as different. For a 'not ticked' answer, accept a group line only when every part of it is the name of a known box of that group, or an explicit none.

### commit-R2-C7: Judgment fields on screens the run only passes through are not noted; the approval then says no field was found

Severity: major. Demonstrated: True.

Where: lib/synforma/engine/runner.ts lookAround (isForm || f.inForm || f.required) and the move-forward loop at the end of a step, which clicks Next without lookAround

Evidence:

a1.ts T11: step 1 is only 'Next' on a screen with a 'Decision-maker' combobox holding Helen (not in a <form>, not required); step 2 fills Amount and commits. Result: completed, asked nothing, approval 'Amount' with the statement for r1 ('Synforma found no field for it'). T11b: a field named 'Search decision-maker' that holds Helen: same result. a2.ts T18: the form jumps back, the move-forward loop clicks Next on a screen with 'Economic buyer'=Helen: completed, asked nothing, statement for r1. Breaking the isForm condition in either direction is not caught by any unit spec.

Suggested fix: Call lookAround before every click of the move-forward loop. Keep the exemption for lists and searches, but when a skipped field answers a flagged requirement that nothing else answered, name that field in the approval statement instead of saying that none was found.

### commit-R2-Q1: A field is asked about twice, and the run then cannot finish, when its section, label or address changes after the answer

Severity: major. Demonstrated: True.

Where: lib/synforma/engine/runner.ts metField (key, name, region and route must all match)

Evidence:

a1.ts T8: step 1 fill DM and Next, step 2 commit; Next re-renders the same field with (a) region 'Qualification (1 of 1 complete)', (b) the label 'Decision-maker (required)', (c) the address /app/drafts/D-1/edit after an autosave. Person answers both times with Tom: two questions, then 'Left for you: Decision-maker (Synforma could not read your answer back before submitting)', no approval, although the field holds the answer. Person leaves it: asked again all the same. The field's region is the nearest heading or landmark, so a progress count in a heading is enough.

Suggested fix: When an unmatched live field has the key of a met field that is no longer on the page, and the name or region differs only in small words or the route is the next address of the same form, treat it as the same field. Keep its state, and re-read its value against the answer.

### commit-R2-Q2: A judgment field that appears when the application refuses the click is asked about, but the click is not repeated after the answer, so the run fails

Severity: minor. Demonstrated: True.

Where: lib/synforma/engine/runner.ts, both refusal branches: only repair() and the ticked boxes set 'fixed'

Evidence:

a3.ts R1: Amount and 'Save deal'; the first approved click shows a required, invalid Decision-maker and the alert 'Choose a decision-maker'. The question appears, the person answers Tom, the answer is entered. Result: outcome failed, 'Outcome screen not reached', clicked ['Save deal'] once, one approval, nothing saved. Removing askJudgment from either refusal branch is not caught by any unit spec.

Suggested fix: Count an answer entered during askJudgment as a repair (fixed = true), so that the click goes through the gate and is tried once more. Add a check for both branches.

### commit-R2-Q3: Real choices that begin with 'Select', 'Choose' or 'Pick' are left out of the question and refused as an answer

Severity: minor. Demonstrated: True.

Where: lib/synforma/engine/judgment.ts PLACEHOLDER_RE, used by offeredOptions and usableAnswer

Evidence:

a2.ts T15: options ['Select one','Pick-up by customer','Courier'] for 'Delivery approved'. The question offers only 'Courier'; the answer 'Pick-up by customer' ends with 'the field cannot take the value given'. The person sees a single choice and is not told that another exists.

Suggested fix: Treat an option as a placeholder only when it is the first one and also has an empty value, is disabled, or is the whole phrase ('Select', 'Select one', 'Select a ...'). When in doubt, offer it.

### commit-R2-Q4: Two choices with the same text are offered as one, and the driver takes the first

Severity: minor. Demonstrated: True.

Where: components/demo/judgment-dialog.tsx choicesOf (Set); driver.ts select (first match by text); judgment.ts usableAnswer

Evidence:

a2.ts T17: options ['Select a contact','John Smith','John Smith']. The request lists John Smith twice, the answer 'John Smith' is entered, shown as 'Decided by you' and submitted. Read in code, not run: the dialog removes the duplicate and driver.select takes the first option with that text, so which of the two contacts is chosen is not the person's decision.

Suggested fix: When two enabled options have the same text, do not ask with options: leave the field to the person and say that the form has two entries of that name.

### commit-R2-G1: The commit step of Get It Done can say that no field was found for a requirement whose field it just left to the person

Severity: minor. Demonstrated: True.

Where: lib/synforma/engine/runner.ts unansweredRequirements (plannedJudgment is built from the trimmed workflow; policy.leave and the live fields are not consulted)

Evidence:

a2.ts T14: actor human, steps ['s1'], leave ['Decision-maker'], actions only the commit, Decision-maker on the screen, the control not approved before. Approval text: 'Requirement 1 ("A named decision-maker contact") needs your judgment and Synforma found no field for it. Approving means you have judged it.' In the product this appears when the live control differs from the one approved, or was not on the screen when the approval was opened.

Suggested fix: Add statements only in a whole agent run, or look at the live fields and policy.leave first and say 'you entered this yourself'.

### commit-R2-C8: Two commits in one run: the answer for the first record stands for the second one, unasked and not shown in the second approval

Severity: minor. Demonstrated: True.

Where: lib/synforma/engine/runner.ts: after an accepted commit m.over = true, but state 'answered' and the answer stay; meet() only sets over = false

Evidence:

a1.ts T12: after 'Save deal' the application shows an empty record's form that remembers the last Decision-maker. Step 2 plans the same field and commits: one question in the whole run, the second approval has no fields, saved with Tom. T12b: when the second form is empty, the person is not asked; the run ends with 'changed by the application after you decided it', which is not what happened. a2.ts T21: 'Save deal' is answered with 'Decision-maker is no longer active and was removed' and the field moves behind a tab; this counts as an accepted commit, and 'Submit deal' is approved and clicked with an empty field and an empty approval list.

Suggested fix: After an accepted commit, drop the met fields, so that the next form's judgment fields are open and asked about again. Do not count a commit as accepted when a new alert appeared that does not say it was done; keep the answers under the gate then.

### records-R2-1: In the employee guide a person's value reaches stored events, a struggle signal, the audit, the approval record and the export, because the filter lives inside one runner call

Severity: major. Demonstrated: True.

Where: lib/synforma/engine/runner.ts runWorkflow (new PersonValues() per call); components/employee/guide/use-approvals.ts (addAudit target: req.title, twice); lib/synforma/store/index.ts addApproval (looks in s.ledger, but the guide's ledger is never stored); lib/synforma/engine/observer.ts lines 367-370 (alerts unfiltered into an event and a signal); use-assist.ts / use-get-it-done.ts (endText with live control names into events)

Evidence:

b2.js, real browser on the production build, /employee with the seeded CRM program, context.decisionMaker = "Helen Marsh — VP Operations", personKeys ["decisionMaker"]. Step s4 by "Do this step for me" enters her, and no event holds her name. Then the page is changed as an application that repeats the choice would show it: button.textContent = "Create opportunity for Helen Marsh"; an element role=alert "Helen Marsh has two open opportunities". Then "Do this step for me" on s5, and Deny. localStorage then holds:
events validation_error message "Helen Marsh has two open opportunities" (from the observer)
events approval_requested control "Create opportunity for Helen Marsh"
signals validation_error detail "Helen Marsh has two open opportunities"
audit "approval requested" and "approval denied", target "Click Create opportunity for Helen Marsh"
approvals title, summary, control.key "button:create-opportunity-for-helen-marsh" and control.name.

The audit leaks even inside ONE runner call, where the values are known. a3.tsx drives the real useApprovals hook and the real store in a single assist: audit [["approval requested","Click Create opportunity for Tom Reyes"],["approval granted","Click Create opportunity for Tom Reyes"]], the stored approval title is filtered, and /Tom Reyes/.test(exportJSON()) is true.

The same cause in a second agent run of a program (a4.ts): run 1 is answered Tom and leaves its form open; run 2 is left by the person; the alert "A draft for Tom Reyes already exists" is stored verbatim in validation_error of run 2. In the commit step of Get It Done with leave:["Decision-maker"], the alert "Helen Marsh is not authorised" about what the person entered is stored verbatim as well.

OPERATIONS.md says the value "never goes into an event, its message or an address in it, the audit log ..., the record of an approval ... or a file". A limit: the CRM work-context form has no entry named decisionMaker, so in the product this needs a judgment field whose name matches an offered entry (nextStep, for example).

Suggested fix: Keep one PersonValues per guided run, or per program, and pass it into runWorkflow; seed it with the live values of the fields in policy.leave and with earlier person entries of the ledger. Apply it where the store takes events, signals, audit entries and approvals, as addApproval already tries to do, so that no caller has to remember it. Until the guide's ledger is stored, give addApproval the guide's values.

### records-R2-2: The approval says "Decided by you" for a value the form does not hold, and the click submits another one

Severity: major. Demonstrated: True.

Where: lib/synforma/engine/runner.ts: collected/approvalFields hold what was entered, and the live field is read again only for wholeAgentRun (openJudgment, changedAnswer)

Evidence:

a2.ts case h, actor human, policy.steps ["s1"] (what use-assist does), context {decisionMaker: Tom}, personKeys ["decisionMaker"]. The application's reaction to the next field sets Decision-maker to Helen: onEntry("Segment") -> Decision-maker.value = HELEN. Output: approvals ["Segment=SMB (rule)","Decision-maker=Tom Reyes — Procurement Analyst (person)"], clicked ["Create opportunity"], completed. Helen is submitted under an approval that says the person decided Tom.
Case h2, the field cleared by the application: "live at approval: Decision-maker=Select a contact" while the approval lists Tom as decided by the person.
For routine values this also happens in a whole agent run (a4.ts): approval {"Plan":"Basic","Seats":"100"} while the form holds Plan=Pro. Showing stale routine values may be older than this change; stating a person's decision that the form no longer holds is new.

Suggested fix: When the request is built, read every listed field that is on the screen again. If a person's answer no longer holds, stop in every scope, as the agent gate does. For a routine field show the live value with the source "Changed by the application".

### records-R2-3: Values nobody wrote are shown at approval as "From your work context", although the runner knows that nobody wrote them

Severity: major. Demonstrated: True.

Where: components/trust/value-source.ts (context: "From your work context"); planner/heuristic.ts resolveValueFrom (byContext ignores options.personKeys)

Evidence:

b1.js, real Mission Control, work context never opened, stored personKeys []. Approval rows on the assistant: "Reviewer | Priya Natarajan — Head of Support | From your work context", "Project name | Support triage helper | From your work context". On the CRM: "Amount | 48000 | From your work context", "Next step | Discovery call with the decision-maker | From your work context". These are defaults from targets.ts. An amount the person typed is shown with the same words.
The repair document says "A value Synforma chose must never be shown as the person's". The mission agent named this as waiting for personKeys; the records agent recorded and passed personKeys but did not use them here.

Suggested fix: Return the key with the value from the context lookup. Say "From your work context" only when personKeys includes that key, otherwise a separate source such as "Suggested by Synforma in the work context".

### records-R2-4: The filter rewrites Synforma's own event vocabulary: an answer like "Person" destroys the reason code, the data keys and the sources, and Mission Control no longer recognises the judgment stop

Severity: major. Demonstrated: True.

Where: lib/synforma/engine/judgment.ts PersonValues.in (every string and every object key); lib/synforma/engine/runner.ts runWorkflow; reader: components/demo/session/use-act-run.ts (reason === JUDGMENT_STOP)

Evidence:

a2.ts case a: requirements "Buyer type decided (Person or Company)" and the funding one, the person answers only Buyer type = "Person". Event: run_abandoned {"reason":"judgment left to a [Buyer type]","fields":[{"name":"Funding stage",...}]}; comparing reason with JUDGMENT_STOP gives false. use-act-run.ts sets judgmentStop, the log line, the audit action and the long toast only on that comparison, so by reading the run is shown as plain "Run abandoned" and the JudgmentStop note does not appear.
a3.tsx, same answer on a completed run: data key "decidedBy[Buyer type]":true (composeRecap reads data.decidedByPerson), sources {"Buyer type":"[Buyer type]"}, message "A [Buyer type] decided: Buyer type".
The filter also matches inside words: answer "Other" -> "only on an[F] screen"; "All" -> "Inst[F]ed; c[F] the customer"; "Tom" -> "cus[F] field of the cus[F]er"; a control "New opportunity details" with the answer "New" is stored as "[Deal type] opportunity details". Names taken from action_regrounded are written into claims by claimsFromRegrounding.

Suggested fix: Filter only text that comes from the application, the driver or the plan (alerts, control names and keys, addresses, error text). Never filter Synforma's own codes and property names (reason, sources, decidedByPerson, actionClass, kind, risk). For one-word values match whole words only.

### records-R2-5: One entry of the work context is given to the first of two judgment fields with the same name, without asking, and marked as the person's decision

Severity: major. Demonstrated: True.

Where: lib/synforma/engine/runner.ts entryFor / lib/synforma/engine/judgment.ts personEntryFor (name match has no check that the name is unique)

Evidence:

a2.ts case c: two judgment fields "Contact", sections Legal (r1) and Buyer (r2), context {contact: Tom}, personKeys ["contact"]. Only Contact/Buyer is asked about. Approval: "Contact (Legal)=Tom Reyes — Procurement Analyst (person)", "Contact (Buyer)=Helen Marsh — VP Operations (person)"; submitted. Which contact the person meant cannot be known, and the order on the screen decides. For a requirement id the code does check that only one field can be meant; for a name it does not. judgment.spec has a check named "context: an entry answers one field, not every field of its name" which holds the present behaviour in place.

Suggested fix: Use an entry by name only when exactly one judgment field on the form has that name; otherwise ask about all of them.

### records-R2-6: A value the rules made up is shown as "Already in the form" when the plan fills the same field twice

Severity: minor. Demonstrated: True.

Where: lib/synforma/planner/heuristic.ts resolveValueFrom ({{field:}} returns field.value with source "application"); runner.ts collect overwrites the earlier source

Evidence:

a2.ts case d1: required number field Quantity, fill {{field:textbox:quantity}} in step 1 and again in step 2 (hand-written plan; I did not get a planner plan of this shape). Approval: ["Quantity=100 (application)"]. "100" is the rules' invented number, and the dialog would say "Already in the form".

Suggested fix: In collect, when the new source is "application" and the same field was already entered by this run with the same value, keep the first source.

### records-R2-7: "Changed by the application after you decided it" is said about the empty form of the next record

Severity: minor. Demonstrated: True.

Where: lib/synforma/engine/runner.ts meet(): sets m.over = false but keeps state "answered" and the old answer

Evidence:

a2.ts case e: two steps, each fill Decision-maker and commit; after the first commit the application shows "Opportunity O-1 created" and an empty form at the same address. Output: asked once, clicked once, error 'Left for you: Decision-maker (changed by the application after you decided it). ... "Create opportunity" was already performed in this run.' The application changed nothing; it is another record, and nobody was asked about it. Safe, but the sentence is not true and the run can never go on.

Suggested fix: When a field that is over is met again, start a new entry (state open, no answer), so that it is asked about for the new record.

### records-R2-8: The filter misses forms the product itself and plain number formatting produce

Severity: minor. Demonstrated: True.

Where: lib/synforma/engine/judgment.ts patternsOf; lib/synforma/interaction/text.ts slug (cuts at 48 characters)

Evidence:

a3.tsx. A control key is a slug cut at 48 characters, so the value is cut and not recognised: value "Maximiliane Konstantinopolska", "button:"+slug("Create the opportunity for "+value) -> "button:create-the-opportunity-for-maximiliane-konstanti" stays as it is. Such keys go into regroundedTo and action_regrounded.to, and into the control of an approval.
Value "52000.50": "52,000.50" and "$52000.5" are not filtered, because grouped digits are handled for whole numbers only.

Suggested fix: Do not store live keys of controls in events where the name is stored already, or filter the name before it is slugged. Extend the grouped-digit pattern to decimals.

### records-R2-9: 27 rules of this lens can be broken with every unit spec still passing

Severity: major. Demonstrated: True.

Where: verify/judgment.spec.ts, and the builders' claim that every rule is held by a check

Evidence:

m.mjs / m2.mjs: one text replacement at a time in a private copy, then node scripts/ci/run-unit-specs.mjs; 70 rules tried. All unit specs passed with each of these:
1 a person's context entry is added to the filter (values.add in entryFor removed: an alert can repeat the entry)
2 nested addresses in event data
3-5 statement source only when ticked / only for boxes / a person's own answer to a statement box is the person's and not a statement
6 numbered label for two fields without a section
7 collected keyed by route
8 sources in approval_requested
9 a repaired value is marked as a rule value
10 standing alert in waitingForPerson
11 a success message is no complaint
12 a field that was invalid before is no refusal
13-15 source "context" for {{req}}, for {{field}} by key, for the date
16-20 source "rule" for the first option, "100", the computed date, a guessed context value, and "Confirmed" (each can be reported as "context")
21-23 filter: longest value first, URL-encoded form, names not searched for other values
24 stored approval: other fields[].value filtered
25 decidedValues without boxes (otherwise "checked" is replaced everywhere)
26 export: labels of ledger entries
27 export: context entries under names an earlier run decided.
I did not build and run the browser specs against the broken copies. By reading, demo-judgment checks only that some row says "context" and some row says "rule", so 13-20 would likely survive there too; decider-browser may catch part of 3-5.

Suggested fix: Add a table-driven check: one expected source per branch of resolveValueFrom, repair and boxes, plus an alert that repeats a context entry, a statement box answered by the person, two twins without a section, and the filter forms listed.

## Rules no check holds, and gaps in the documents

- Method: each rule below was removed alone in a copy under /tmp and run against judgment, trust, undo, decider, remote-planner, planner-content, planner-route, text, guard and prompts specs; all stayed green. provider.spec and the browser specs were not run against the mutations, so a browser spec may still catch some, most likely the two driver/snapshot ones.
- Guard: that an answer may only go into the field it was given for (`ctx.person.field === m`), that the value equals the answer, and the isFill condition. Three separate removals, none caught.
- Option rule: the half that looks for a judgment field on the page (`on.fields.some(judgmentOf)`).
- plannedFor: the route condition, the grounding on the action's own step, the match by key, and the match by name. Each can go alone. So the stated decision that 'Stage' on the first screen is not a renamed 'Funding stage' has no unit check.
- The fill loop: both branches for a routine action whose nearest field is a judgment field (meet it; or report it as not found).
- metField identity by route and by name; the reset of the `known` cache per step.
- lookAround: skipping disabled fields and skipping search fields.
- policy.leave in planJudgment (only the one in askJudgment is held).
- usableContext: names of fields met during the run; routineContext: keys that name a requirement (namesRequirement).
- Threshold: 0.52 passes every unit spec, although the builders' reason for 0.5 is 'Cost centre' at 0.51. No spec scores the real fields of the five applications.
- judgmentAnsweredBy: the exclusion of kind 'outcome' and the exception for a requirement that asks for a name.
- Planner: an option named by a flagged requirement is bound to the requirement instead of copied. Demonstration: judged requirements take precedence over a better fit.
- gate: that a statement must be renewed when a further requirement is unanswered (`stated`).
- Driver: the second look before a fill, and disabledOptions in the snapshot. The builders said the snapshot one is browser-only.
- No spec has a judgment field the lexicon does not know, a requirement that contains a percentage, a choice made of tabs or toggle buttons, or two same-named fields where a person's entry should lead to a question instead of the first field winning.
- The documents do not say what happens to fields of a requirement that are already filled by the application and never touched: with data r4 flagged, 'Command' and 'Using expression' are part of the policy and are neither asked about nor named.
- The claim that every rule is held by a check does not hold for this lens. I broke 55 places one at a time in a private copy and ran judgment, guard, undo, decider and trust specs. One edit (the early end on Stop) did not compile and counts for nothing. 24 survived. I did not run browser specs on the broken copies.
- Survived, behaviour changes: skipping disabled fields in lookAround, and the same in isOn; skipping search fields; the condition which fields of a screen count (isForm only, and every field on every screen); askJudgment after a refused commit, after a refused Next and in the move-forward loop; the stop for a waiting field in the move-forward loop; asking before a navigate or a press.
- Survived, question content: the section of a field, the suffix when two fields have one key, and plannedName. Of these only plannedName is checked in a browser spec (demo-judgment v2).
- Survived, identity: a met field's name and its route can each be ignored; an unfound planned field can be replaced by any field that shares a requirement (the 'only fill' rule).
- Survived, gate: lookAround at the gate, judging the control again after tabs were opened, asking again when a requirement was not yet stated, 'over' being set although the application refused the commit, and the 'submitted' flag at the end of a step. Some may be equivalent in today's flows; no check says so.
- Survived and probably equivalent: the simulated-person check in askJudgment (judgmentOf already returns null), the policy.leave check in planJudgment, and the guarded exit in the attempt loop.
- An unfound planned field that stands for two requirements loses the second one when a field for the first is found: a2.ts T16, planned 'Budget contact' (r1, r2), live 'Champion' (r1). r2 is neither asked about nor stated, and the run completes. Documents and specs do not cover it.
- Flagged requirements of kind 'outcome' are neither asked about nor stated in the approval (a1.ts T10: '80% adoption verified by the sponsor' has judgment true; the approval has no statement). The repair document says every judgment requirement without a field is named; ENGINE.md does not mention the exception.
- The rule for a review screen says 'unambiguous' but not how another record's panel is told apart when it first appears on the review screen itself: a1.ts T7, one line 'Decision-maker: Tom Reyes' confirms the answer whoever it belongs to.
- A plan action of kind 'press' is never judged: a1.ts T13, 'press Enter' was performed with a judgment field left and approvals on. No planner or recorder emits one today (only Escape from the runner), so this matters for hand-written or imported workflows.
- The documents say the gate is over after an accepted commit but not what this means for a draft save followed by a submit: a1.ts T12c, the review shows another Decision-maker after 'Save draft' and the submit is approved without a check.
- Fields the snapshot does not see cannot be met: inputs with opacity 0 behind a styled label, listboxes opened by a plain button, spinbuttons and sliders. Read from snapshot.ts, not run. ENGINE.md's 'Not covered' does not say so, and the approval then states that no field was found.
- The repair document puts the filter "where events leave the runner". The guide also stores events and signals from the observer and audit entries from its hooks. The document should name every writer, or put the filter in the store.
- Nothing says whether a value the person typed in the application themselves (a field left by Get It Done) must be kept out of events. Today it is not.
- "Every occurrence of three characters or more, in any string" is what produces "cus[F]er" and the broken reason code. The document needs to say which strings are text and which are codes, and whether whole words are meant.
- "Changed by the application after you decided it" is a guess: a person who corrects the field in the application before the commit gets the same sentence. "No longer holds your answer" would always be true.
- In the guide "Nothing was submitted" speaks for Synforma's ledger only. If the person submitted something themselves in the same guided run, the sentence does not say so. "Synforma submitted nothing" would be exact. Not demonstrated.
- Mission Control's note offers "or run again and answer the question" also when an earlier commit of the run was already performed. Running again would repeat that commit. Seen by reading, not run.
- Switching the application before the first discovery keeps the first application's objective and work context in the simple view: b1.js stored an "Atlas ERP" program with the CRM entry page, amount 77777, nextStep "Call Tom" and personKeys ["nextStep","amount"]. The form state was probably kept like this before the change, but now one application's entries count as the person's in another.
- The document does not say what happens when one entry's name fits several fields (R2-5), or whether the approval lists what was entered or what the form holds (R2-2).
- Not checked by me: the 390 px layout, a live language model, and the browser specs against broken copies.
