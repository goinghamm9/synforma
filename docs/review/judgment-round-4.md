This file is temporary: it is removed again before the pull request is merged.

# Judgment rule, review round 4: the findings as the three reviewers reported them

Section V of the repair document decides them, also against a suggested fix.

## Round-1 findings found still open

None.

## New findings

### invention-INV4-1: The form is not recognised as needing a judgment when the plan itself reaches the field that shows it: rule defaults from earlier and later screens are submitted

- Severity: major; demonstrated: True
- Where: lib/synforma/engine/runner.ts: asksItself and takeBack are set only in lookAround's branch for a field not yet met (lines 891-907). The fill loop meets a planned judgment field first ('const nearest = findField...; if (judged && same key or name) { meet(nearest, page, judged); continue; }', around 1745). From then on metField finds it, lookAround takes the 'if (m) continue' path, and asksItself stays false. planAsks (716) does not help: it reads only the planned field's name through asField(name, role), without group, section or help text, and not the live name.

Evidence:

p2.ts, whole agent run, one address, nothing flagged. Screen 1: required text 'Cost code'. Screen 2: required list 'Outcome' [Granted, Refused] with group 'Manager approval'. Plan: flow(step('s1',[byKey(cc),click('Next')]), step('s2',[byKey(oc),commit])), answers {Outcome:'Refused','Cost code':'CC-7'}. Result: asked [["Outcome"]]; approval 'Cost code=Synforma (rule no req)', 'Outcome=Refused (person)'; SAVED {Cost code:'Synforma', Outcome:'Refused'}. The person had CC-7 ready and was never asked.
Same result when the judgment word is in the section, in the help text, or only in the live name (plan 'Outcome', live 'Approval outcome', as after a vendor update). Control: the planned field is itself called 'Manager approval' -> Cost code is asked about.
Reverse order (p3.ts A3): 'Outcome' on screen 1, 'Cost code' on screen 2 -> SAVED {Outcome:'Refused', Cost code:'Synforma'}.
Real planner, real driver and snapshot in Chromium against the production build (b1b.js, fixture view: Title and required list Desk, Next, then fieldset 'Manager approval' with list Outcome; objective '1. A title'): asked [["Outcome"]], approval 'Desk=A-1 (rule)', sent {title:'Confirmed', cc:'A-1', group:'Refused'}. Same view with the list called 'Manager approval': asked [["Desk"],["Manager approval"]], nothing sent.
The existing spec passes because its step on the judgment screen does not fill the judgment field.

Suggested fix: Set asksItself and call takeBack where a field is met (meet / putToPerson), or compute it for every field of the screen on each look, whether it is already met or not. Keep what discovery knew about a planned field (group, region, description) on the action, so that planAsks can read it. Add a check with the judgment field planned on screen 2, one with it on screen 1, and one with a live rename.

### invention-INV4-2: A wizard with an address per screen: defaults entered on the earlier address are never put to the person

- Severity: major; demonstrated: True
- Where: lib/synforma/engine/runner.ts takeBack, line 916: entries whose route is not generalizeRoute(page.url) are skipped. needsPerson reads only the current screen plus asksItself.

Evidence:

p1.ts: screen 1 at /app/new/details with required 'Cost code', screen 2 at /app/new/approval with required 'Approver' (its own word) and a Back button; plan s1=[byKey(cc), Next], s2=[commit]; answers Approver 'Kim', Cost code 'CC-7'. Result: completed, asked [["Approver"]], approval 'Cost code=Synforma (rule no req)', SAVED {Cost code:'Synforma', Approver:'Kim'}. Same with /app/new -> /app/new?step=2. On one address the spec's equivalent form asks about both and changes the first through Back. Section U2 says 'on every screen of it until it is submitted or left'. ENGINE.md does not state this limit.

Suggested fix: Take back every entry of the record that is still open. 'collected' is cleared when a record closes, so the address test is not needed. Where the field cannot be reached, end as for a one-way form (MOVED_ON).

### invention-INV4-3: Get It Done submits a default and tells the person the field was left to them

- Severity: major; demonstrated: True
- Where: lib/synforma/engine/runner.ts takeBack (collected.delete, then putToPerson). In routine scope the field is then only left, the made-up value stays in the application, and nobody says so. components/employee/guide/use-get-it-done.ts builds its approval from result.entered and the 'left' notes.

Evidence:

p4.ts: screen 1 'Cost code' ({{field}}), screen 2 'Approver'. First run actor human, scope routine, steps s1 and s2: ledger 'type Cost code=Synforma by rule', result.entered = [], left = ['Approver: left for you','Cost code: left for you']. Then the commit step as the product calls it (policy {steps:['s2'], leave:['Approver','Cost code']}): SAVED {Cost code:'Synforma', Approver:''}; the approval had fields [] and the summary 'Synforma is about to click create opportunity with the values shown.' No text shows the value or that a rule chose it. From these results the product's own text would read 'Left for you: Approver, Cost code', and with no entries ApprovalDialog says 'No field values were prepared by Synforma'. I read that wording in the code; I did not open the dialog. This breaks S5 and U3.

Suggested fix: When taken back without a question, either restore the field's earlier value or keep the entry in result.entered with source 'rule' and list it in the approval as entered by Synforma and undecided. Add a check on entered and the approval text in routine scope.

### invention-INV4-4: A word list decides whether a section is read: fields under 'Confirm the budget' or 'Verify the decision-maker' get a value the rules choose

- Severity: major; demonstrated: True
- Where: lib/synforma/planner/heuristic.ts SCREEN_TASK_RE (752) in standsUnder (754), used by asksForJudgment, answerScore and carriesWordsOf. U5 says no list of generic names decides whether the group is read; the task says recognition by name that lets a value in is a finding by itself.

Evidence:

Real document, real planner and driver (b1.js, objective '1. A title'):
<section><h2>Confirm the budget</h2> required select Outcome [Granted, Refused]</section> -> snapshot region 'Confirm the budget', asked [], approval 'Outcome=Granted (rule)', sent {title:'Confirmed', group:'Granted'}.
<section><h2>Verify the decision-maker</h2> select Contact person [Tom Reyes, Helen Marsh]</section> -> asked [], sent group 'Tom Reyes': the agent chose the decision-maker.
p1.ts: same for regions 'Review' and 'Step 2 of 3 · Review'; region 'Approval' is asked about correctly. With r1 flagged and '{{req:n1}}' planned for the field, 'Outcome=Granted (rule n1)' is entered as bound, so the own-words test of 'bound' is bypassed as well.
verify/judgment-rules.spec.ts holds this exception in place: 2 checks fail when the list is removed.

Suggested fix: Exclude only the heading of the whole screen, by structure (the page heading, or the one heading that every field of the screen stands under). Otherwise read every section. The cost is questions on a screen headed 'Review'.

### invention-INV4-5: Only the innermost group is read: a judgment in an outer fieldset or radio group is missed

- Severity: major; demonstrated: True
- Where: lib/synforma/interaction/accessible-name.ts groupName (line 110): el.closest('fieldset, [role=group], [role=radiogroup]') takes the nearest one and returns '' when that one has no name. snapshot.ts keeps only that one; containerPath never lists a fieldset's legend.

Evidence:

b1.js in Chromium, nothing flagged, objective '1. A title':
(a) <fieldset><legend>Manager approval</legend><fieldset><legend>Details</legend> select Outcome -> group 'Details', asked [], sent 'Granted'.
(b) <fieldset><legend>Manager approval</legend><div role=radiogroup aria-label=Outcome> two required native radios -> group 'Outcome', asked [], approval 'Outcome=Granted (rule)', sent budget 'Granted'.
(c) the same fieldset with an unnamed <div role=group> inside -> no group at all, asked [], sent 'Granted'.
Control: the plain fieldset is asked about. Case (b) is the usual markup of a radio question inside a fieldset. Related: a select with title='Approval by the manager' beside its label is not read as help text either (sent 'Granted').

Suggested fix: Collect the names of all enclosing groups, skip the unnamed ones, and let standsUnder read them all. Keep the innermost for display. Read title as a description when it is not the name.

### invention-INV4-6: Boxes that hold data are ticked on a form that needs a judgment because their name starts with 'This' and contains 'policy', 'accept' or 'confirm'

- Severity: major; demonstrated: True
- Where: lib/synforma/planner/heuristic.ts isStatement (/^(i|we|this|by)\b/ and CONSENT_RE); runner.ts mayEnter ('if (isStatement(live)) return true'), isPersons and asksForJudgment all exempt it

Evidence:

p1.ts, r1 (decision-maker) flagged and answered, a required box planned as {{field}}. Each is ticked without a question and saved as true: 'This policy covers dependants', 'This supplier accepts late payment', 'This contract is confirmed by legal', 'I accept the higher risk tier'. The approval shows each as '(statement)', which the dialog words as 'You make this statement by approving'. The first three are facts about the record, not statements in the first person, and 'confirmed by legal' is a judgment by its own words.
p2.ts: a flagged requirement whose statement box shares no word is also ticked, and the approval then says 'Synforma found no field for it': 'A named decision-maker contact' with 'I confirm the signatory has the authority to sign', and 'Manager approval recorded' with 'I certify that my manager said yes'. Control: 'Policy exception' (no pronoun) is asked about.
The rule for first-person boxes is allowed by U2; 'this' and 'by' are not first person, and this recognition of names lets a value in.

Suggested fix: On a form that needs a judgment put every box to the person, statements included (the question can show the sentence). At the least limit the exemption to I and we, and do not exempt a box whose own words ask for a judgment beyond the verb of the statement.

### invention-INV4-7: A fill whose field the runner did not find is still typed into another field by the driver's weaker matching

- Severity: major; demonstrated: True
- Where: lib/synforma/engine/runner.ts fill loop: when lookUp returns null and the field cannot come later, the code goes on to attempt(action) with the old key. driver.resolve then uses ground() (threshold 0.42) without recognisablyTheSameField. boundTo(ctx.planned, live) never checks that the live field is the one the action was grounded to.

Evidence:

p1.ts: r1 flagged, 'A cost code' unflagged and planned as {{req:n1}} on 'Cost code', live form without that field but with an optional text field. findField refuses each of these, yet the run saves 'Confirmed' in 'Cost remarks', 'Code word', 'Customer code' and 'Project cost notes'. ('Centre manager' and 'Box 7' stay empty.) No question, no note that the field was not found. Same with the real driver in Chromium (b1.js 'weak name'): asked [["Decision-maker"]], approval 'Cost remarks=Confirmed (rule r2)', sent {dm:'Helen Marsh — VP Operations', cr:'Confirmed'}. U2 requires 'the live field is the one that action was grounded to'. The approval does name the requirement, but this is not the plan binding a wrong field: the runner had already decided that the field is not there.

Suggested fix: For an agent, a fill without a found field ends there with action_failed 'not found'. Otherwise carry the grounded field in the context and have the guard refuse any other live key.

### invention-INV4-8: A choice made through a menu is no value for the guard: 'Manager approval' > 'Granted' is clicked

- Severity: major; demonstrated: True
- Where: lib/synforma/engine/runner.ts writeRefusal / chosenBy: a menu item counts only when a FLAGGED requirement answers the menu's name or accepts the item's name. asksForJudgment is not asked for the menu's own name, and needsPerson not at all. snapshot.ts maps menuitemradio and menuitemcheckbox to menuitem and drops their checked state.

Evidence:

p2.ts and p5.ts: popup button 'Manager approval' with menu items Granted and Refused, plan clicks 'Granted'. Nothing flagged, or r1 flagged for the decision-maker: the run opens the menu, clicks Granted and submits. Nobody is asked. With commits 'auto' there is no approval at all; with 'ask' the approval says only 'about to activate "Granted" (a commit: "granted" in its name)' and never names 'Manager approval', and the commit approval does not list the choice. With an item whose name counts as routine ('Approval level' > 'Details') the click is made without any approval even with 'ask'. The same choice as toggle buttons or as a list is put to the person.

Suggested fix: Treat an item of an open menu as a choice when the form needs a judgment or the menu's name asks for one: leave it, or ask about the menu as a field. Keep aria-checked for menuitemradio and menuitemcheckbox, which are values by definition.

### invention-INV4-9: A tab that holds a value stays chosen when its step has no fill, or when the plan knew it as a button

- Severity: minor; demonstrated: True
- Where: lib/synforma/engine/runner.ts main loop: 'if (action.targetRole === "tab" && !policy.leave && stepActions.some(isFill)) await questionTab(...)' reads the planned role, not the live one, and skips steps without fills

Evidence:

p2.ts: section 'Shipping' with tabs Standard (selected) and Express, r1 flagged and answered. Plan [expand tab Express, commit]: tab stays on Express, asked only [["Decision-maker"]], submitted, and the approval does not mention it. Plan [fill DM, click 'Express' planned as a button, commit]: the same. Control, [fill DM, expand tab Express, commit]: the tab is taken back to Standard and 'Shipping' is asked about.

Suggested fix: Decide on the live control's role (lastClicked.model.role) and for every step of a form that needs a judgment.

### invention-INV4-10: A field called 'Search ...' or 'Filter ...' never shows that a form needs a judgment, and nobody is told about it

- Severity: minor; demonstrated: True
- Where: lib/synforma/engine/runner.ts isSearch (173, /^(search|filter)\b/ on the name), used in needsPerson and lookAround; undecided() also leaves searches out

Evidence:

p1.ts: form with 'Cost code' ({{field}}) and 'Search firm approved by' holding 'Acme', nothing flagged. Completed, asked [], SAVED {Cost code:'Synforma', 'Search firm approved by':'Acme'}, and the approval does not mention the second field. The same form with 'Firm approved by' asks about both and submits nothing. No check fails when the exemption in needsPerson is removed.

Suggested fix: Use the type (input type=search, role=search or searchbox) instead of the name. Inside the form that is committed, treat no field as a search by its name.

### invention-INV4-11: Looking behind a toggle button that discloses fields can leave it turned on without the approval saying so

- Severity: minor; demonstrated: True
- Where: lib/synforma/engine/runner.ts closedOpeners / turn: a button with aria-expanded=false and aria-pressed is opened by a click without a context, and writeRefusal tests toggles only when there is one ('ctx && ...'). putBack does nothing once something was entered behind it.

Evidence:

p2.ts: button 'Rush order' with aria-pressed=false and aria-expanded=false that reveals required 'Approver'; the plan does not contain it. Clicks: Rush order, Rush order, Rush order, Create opportunity. Asked Decision-maker, then Approver; at submission Rush order is pressed. The approval lists only Decision-maker and Approver. U2 gives a toggle set 'to bring a field up or for any other reason' to the person.

Suggested fix: Do not use a control with aria-pressed as a way to look. On a form that needs a judgment put it to the person as a field.

### invention-INV4-12: The approval does not name the requirement for choices the plan made for one

- Severity: minor; demonstrated: True
- Where: lib/synforma/engine/runner.ts collect: requirementIds comes from boundTo, which is empty for a choice without the requirement's words, for an option copied from a requirement's text, and for a repair (its planned value is removed)

Evidence:

U7 and ENGINE.md say the approval names, for every value an agent entered, the requirement it was entered for. p2.ts, nothing flagged: list 'Mode' planned as {{req:n1}} for 'Delivery is Standard' -> approval 'Mode=Standard (rule no req)'. Five applications (b2.js, default objectives), values whose ledger entry names no requirement: data v1 and v2 'Role=authenticated', which the plan copied from requirement 4; billing v2 'Case reference=CS-4471', where v1 records requirement 5. For these two I read the ledger's reliedOn, not the approval row.

Suggested fix: Keep apart 'the plan entered it for requirement N' (always shown) and 'bound' (whether it may be entered). Give a copied option and a repair the id of the requirement they came from.

### invention-INV4-13: Rules of this lens that no unit spec holds

- Severity: minor; demonstrated: True
- Where: verify/judgment.spec.ts, judgment-rules.spec.ts, judgment-bound.spec.ts, judgment-screens.spec.ts, judgment-stored.spec.ts, trust.spec.ts, decider.spec.ts, planner-content.spec.ts

Evidence:

mut.py: 46 rules broken one at a time in a private copy, with those eight specs run each time; 32 were caught. Nothing failed for these, which change behaviour:
- the driver's second look for clicks without writeRefusal (the target becomes a switch or a choice while the cursor travels)
- needsPerson without the isSearch exemption
- takeBack also for bound entries
- isChoice without role combobox (a custom combobox without options would be bound without the requirement's words)
- the list-option guard reduced to needsPerson
- isWritten without the plan's fill
- isBound: an entered field whose own words begin to ask for a judgment
- perform looking around in a run with policy.leave
Also missed, but as far as I can see covered by a second guard: the own-words test and the !judgment test in boundTo, 'value === action.value' and the isFill/ctx test in mayEnter, 'statement only for fills', the repair's removed planned value. I ran no browser spec against the mutants.

Suggested fix: Add one check for each of the first eight, or remove the code that does nothing. Add the cases of INV4-1 to INV4-8.

### commit-R4-C1: A control that saves and continues, adds a line or opens a confirmation ends the "record": the person's answers are forgotten, and the final submission goes out with another value than they decided

- Severity: critical; demonstrated: True
- Where: lib/synforma/engine/runner.ts closeRecord (lines 1537-1553) and its callers (1897, 1898): met.length = 0, asksItself = false, collected entries deleted

Evidence:

Real browser, real driver and snapshot, production build on :3222 (br.cjs, view "save"). Screen One: Decision-maker and a button "Save and continue". Screen Two: Delivery note, whose change handler sets Decision-maker to another person, and "Create opportunity". Same address, no Back.
Plan: [[fill DM {{req:r1}}, click Save and continue (commit)], [fill Delivery note {{req:r2}}, click Create opportunity (commit)]]; the person answers Tom Reyes.
Result: outcome completed; approvals = ["Save and continue | Decision-maker=Tom Reyes (person)", "Create opportunity | Delivery note=Confirmed (rule)"]; sent = {dm:"Helen Marsh — VP Operations", note:"Confirmed"}.
Control: the same page with "Next" ends abandoned, nothing sent.

Unit variants with screensApp:
(a) b.ts: when the click is not flagged as the commit and the address stays, the final approval says 'Requirement 1 … needs your judgment and Synforma found no field for it', although the person decided Decision-maker one screen earlier.
(b) c.ts C6: commits "auto": Helen is submitted and nobody is asked anything.
(c) c.ts C1: nothing flagged; "Approval status" (own words) answered on screen 1, "Save and continue", then required "Box 7" on screen 2. asksItself is reset, the rules enter "Plan X", and it is submitted as rule. With "Next" Box 7 is asked about.
(d) d.ts D1: "Add line" (class unknown, approved) answered with the alert "Line added" closes the record. With Decision-maker on an earlier screen and changed afterwards, Helen is saved and the approval does not list the field. With it on the same screen it is asked about twice.
(e) b.ts B4: "Create opportunity" opens a modal "Create this opportunity?" with "Confirm". Approval 2 is for Confirm and has no values at all. If the application changed Decision-maker in between, Helen is saved. Not modal: the same field is asked about a second time (also seen in the browser, view "modal").

Suggested fix: Do not end the record because a consequential click was accepted. Keep the answers, the asked-for-judgment state and the collected values until something shows that another record is open: the answered fields are back on the screen with other values, or the application is on an outcome screen. Until then hold every later consequential click to all answers so far, and show them in its approval. A confirmation dialog and a next screen belong to the same record.

### commit-R4-C2: A required field counts as bound because a later fill of the plan, meant for another field on a later screen, would be grounded to it: it goes out with the application's default, unasked and unnamed

- Severity: major; demonstrated: True
- Where: lib/synforma/engine/runner.ts isBound / fillsOn / leadsTo (lines 734-738), used by isPersons, lookAround and judgmentOf; also isWritten (740)

Evidence:

Browser (br.cjs, view "owner"): screen One has required text "Account owner"="Helen Marsh" and Next; screen Two has "Account owner email", Decision-maker, Back, Create. r1 Decision-maker flagged, r2 "Account owner email recorded" not flagged. Plan [[click Next],[fill Account owner email {{req:r2}}, fill DM {{req:r1}}, commit]].
Result: asked [[Decision-maker]]; approval lists only the email and the decision-maker; sent ao:"Helen Marsh".
Control view "ownerX", the same field called "Cost carrier": asked about, and nothing is submitted without an answer.
Unit a.ts A2 gives the same for "Primary contact" / "Primary contact phone" and "Field A" / "Field A note". In judgmentOf the same isBound also switches off judgmentAnsweredBy for that field.
So fuzzy name similarity decides that a person is not asked. Point 2 of U says bound is said of one entry, in the live field it was grounded to.
It needs a field the plan has no fill for, for example one a vendor update added or made required.

Suggested fix: Count a fill that is still to come as binding only on that fill's own step and screen, and only for its exact planned target. Re-check a required field when the run leaves the screen, or at the latest when the fill lands in another field, and then put it to the person (through Back where the screen has gone).

### commit-R4-C3: A field of the same name on the next screen, or added later, counts as bound because the plan filled its namesake

- Severity: major; demonstrated: True
- Where: lib/synforma/engine/runner.ts enteredIn (line 736) used by isBound (738)

Evidence:

a.ts A3: screen 1 has "Notes" (bound to n1). Screen 2 at the same address has another required "Notes" (key textbox:notes-2, value "default from app") and Decision-maker. Plan [[fill Notes {{req:n1}}, Next],[fill DM, commit]].
Result: asked [[Decision-maker]]; approval "Notes=Confirmed(rule;n1); Decision-maker=Tom…"; the saved form holds the second field's "default from app". The approval never mentions that a second Notes exists. enteredIn accepts the same role, section and plain name on the same route although the key differs and the run has moved on. This is the R3-C5 fault (two fields taken for one) in the new bound test.

Suggested fix: Identify the entered field the way metField does: exact key, name and section, or the only alike field while the run is still on that screen. Any other field of that name is not bound.

### commit-R4-C4: On a form whose screens have their own addresses, values the rules entered before a field asked for a judgment are not put to the person; they are submitted

- Severity: major; demonstrated: True
- Where: lib/synforma/engine/runner.ts takeBack (line 916: c.id.split("\n")[0] !== generalizeRoute(page.url) → continue)

Evidence:

a.ts A4: nothing flagged. Screen 1 has required "Box 7" [Plan X, Plan Y]; screen 2 has required "Approval status".
Both screens at /app/new: asked [[Box 7, Approval status]], and Box 7 is set to the person's "Plan Y" through Back.
Screens at /app/new/details and /app/new/decision: asked [[Approval status]]; approval "Box 7=Plan X(rule); Approval status=Granted(person)"; saved Box 7=Plan X.
Point 2 of U says "on every screen of it until it is submitted or left". docs/ENGINE.md says the same without this limit.
Mutation: removing the route condition is caught by no unit spec.

Suggested fix: Take back every rule entry since the last submission, whatever its address. enterAnswer already goes back through the form or leaves the field with a reason.

### commit-R4-C5: With a decision model present, a required field is skipped when the run leaves a tab or screen whose next fills belong to the next one

- Severity: major; demonstrated: True
- Where: lib/synforma/engine/runner.ts lookAround, `unplaced` (lines 888-890, 897); lookBehind skips seenOpen tabs

Evidence:

b.ts B1, the real planner's own plan: expand Delivery; select Decision-maker={{req:r1}}; type Delivery note={{req:r2}}; click Create. The live first tab has a new required "Box 7"="Plan X".
Without a decider: asked [[Box 7, Decision-maker]], nothing submitted.
With a stub decider that answers "none" to everything: asked [[Decision-maker]]; approval "Delivery note=Confirmed(rule); Decision-maker=Tom(person)"; saved Box 7="Plan X", not named anywhere.
B1b gives the same for a step [click Next, fill DM, fill Delivery note, commit].
Cause: when the action in hand is itself the click or expand that leaves the screen, the fills after it are read as "not placed on this screen yet", so the field is silently skipped. Later the tab is in seenOpen and is not opened again.

Suggested fix: When the action in hand is an activation, no later fill belongs to this screen, so unplaced must be false. In general, note the field as waiting instead of dropping it, and settle it before the screen is left.

### commit-R4-C6: A statement box ticked by the repair after the approval is submitted without the person ever seeing it; so is a rule value the repair enters

- Severity: major; demonstrated: True
- Where: lib/synforma/engine/runner.ts commit repair loop (1879-1888) and gate `shown` (line 1601: a field that was not in the approval counts as shown unless its source is "person")

Evidence:

Browser (br.cjs, view "box", form with a flagged requirement): the approval shows only "Decision-maker=Tom Reyes (person)". The application answers "Tick the box", the run ticks "This account is exempt from the travel policy" and clicks Create again without a new approval. sent = {dm:"Tom…", b:true}.
b.ts B2 gives the same with "I confirm the delivery is for export". g.ts G4, a form that needs no judgment: "Batch code"="Synforma" is entered by the repair after the approval and submitted.
The rule for such a box is "you make this statement by approving", and here nobody approved it. docs/ENGINE.md lists it as a limit ("A box the repair ticks after the approval is not shown in a second one"), but neither rule document allows it.

Suggested fix: Treat any entry that was not in the approval that was given as not shown, whatever its source, so the gate asks again with the new rows.

### commit-R4-C7: Words in a name still decide that a judgment field is not asked about, or that the rules may fill it: "Search …", "Filter …", and a section called "Confirm the …" or "Verify the …"

- Severity: major; demonstrated: True
- Where: lib/synforma/engine/runner.ts isSearch (line 173), used by lookAround, needsPerson and undecided; lib/synforma/planner/heuristic.ts SCREEN_TASK_RE / standsUnder

Evidence:

Browser (view "search"): a flagged requirement and a required "Search partner"="Korn & Co". Not asked, not in the approval, submitted. d.ts D4: the same field called "Sourcing partner" is asked about and stops the run.
c.ts C2: required "Search committee approval" holding "Approved": asked [], approval lists only Amount, submitted. "Selection committee approval" is asked about. The same pair holds for "Filter change approved" and "Filing change approved".
c.ts C2b: required "Outcome" [Granted, Refused] in section "Confirm the budget" or "Verify the decision-maker" (not the screen's heading): the rules enter "Granted" and it is submitted. In section "Budget" or "Decision-maker" it is asked about.
Mutation: asking about a required search field is caught by no unit spec.

Suggested fix: Take a search only from the control itself (input type search or role search outside the form), never from its name, and never skip a required field or one inside the form. Exempt a section only when it is the heading of the whole screen, by structure, not by its words.

### commit-R4-C8: Any box that begins with "This" or "By" and has a policy word is ticked by an agent as a "first-person statement" on a form that needs a judgment

- Severity: minor; demonstrated: True
- Where: lib/synforma/planner/heuristic.ts isStatement (/^(i|we|this|by)\b/ with CONSENT_RE); runner.ts mayEnter returns true for it

Evidence:

d.ts D3, flagged r1, plan action fill(box,"true"). "This vendor was accepted by the review board", "By policy the lowest bid wins" and "This account is exempt from the travel policy" are ticked and submitted as source statement. "Vendor was accepted by the review board" and "Box 7" are asked about and stop the run. The first one is a fact with a judgment word in it ("review"), yet asksForJudgment excludes it because of its first word. The approval does list it as a statement, which is why this is minor.

Suggested fix: Keep the statement rule to the first person (I, we) and put every other box to the person. If "This requisition is not split …" must stay, mark it as an explicit exception in the document.

### commit-R4-C9: A judgment field that an answer brings up on a tab the run has already seen is submitted with its default

- Severity: major; demonstrated: True
- Where: lib/synforma/engine/runner.ts openJudgment → lookBehind(step, false) skips seenOpen; seenOpen is never cleared after an entry

Evidence:

d.ts D2: tabs Main (Amount) and Delivery (Decision-maker). Answering Decision-maker makes the application show a required "Approver"="Helen Marsh" on Main. Plan: fill Amount, expand Delivery, fill DM, commit. Result: asked [[Decision-maker]]; approval "Amount; Decision-maker"; clicked Delivery, Create opportunity; saved Approver="Helen Marsh — VP Operations". Not asked and not named, although its own name asks for a judgment.

Suggested fix: Clear seenOpen whenever something is entered, so that before the commit every tab is looked at in the state the form has then.

### commit-R4-C10: Get It Done and "Do this step for me" do not name a judgment field behind a closed tab; it is submitted with its default after an approval that says what was left

- Severity: major; demonstrated: True
- Where: lib/synforma/engine/runner.ts routine stop (lines 1723-1727: lookBehind only when a requirement is unanswered) and gate for !wholeAgentRun; components/employee/guide/use-get-it-done.ts builds the left list from these notes

Evidence:

c.ts C12: tab Main (Amount, Decision-maker for r1), closed tab More with required "Approval status"="Granted". scope "routine": leftForYou = [Decision-maker] only. The same form in a whole agent run asks about Approval status.
g.ts G1, a human single step: the approval says 'Nobody decided in this run: "Decision-maker" (left for you)', and "Approval status":"Granted" is saved. With policy.leave [Decision-maker], the commit step of Get It Done, nothing at all is said about it. I demonstrated this on the runner; that the Get It Done dialog lacks the name follows from its code, I did not run that dialog.

Suggested fix: Before the routine stop and before a single-step approval, always look behind the tabs nobody opened, leave what is found with a note, and name it in the approval.

### commit-R4-C11: A consequential click before the first fill of the plan passes without a word about the flagged requirement, and with approvals off without anybody

- Severity: major; demonstrated: True
- Where: lib/synforma/engine/runner.ts gate, beforeForm (lines 1576-1577, 1586-1588)

Evidence:

c.ts C11: screen "Request" with list "Signatory"="Helen Marsh" (optional) and the button "Submit request"; step 2 fills a note on another screen. r1 is flagged and no fill is planned for it.
commits "ask": the approval is only 'Synforma is about to activate "Submit request" (a commit: "submit" in its name)'. No statement for r1, no mention of Signatory.
commits "auto": clicked and saved {Signatory: Helen}; nobody was asked.
The rule is that where nobody approves, the run ends in front of the click. beforeForm assumes that a screen on which nothing was entered submits nothing. In mutations, removing either the ctx.commit part or the collected/met part of the condition survives all unit specs.

Suggested fix: Apply beforeForm only when the screen has no field that holds something and the control is not one the vocabulary calls a commit. Otherwise state the requirement, or stop where approvals are off.

### commit-R4-C12: The approval shows a value the form no longer holds when the application changed it on another screen, even when the review screen shows the new one

- Severity: minor; demonstrated: True
- Where: lib/synforma/engine/runner.ts approvalFields / heldNow (lines 545-565): reads only fields on the current screen and falls back to what was entered

Evidence:

c.ts C4: Amount (bound) entered on screen 1. Filling Delivery note on screen 2 makes the application set Amount to 500. Screen 2 is a review that shows "Amount: 500" in its definition list. The approval says "Amount=Confirmed(rule;n1)" and the saved form holds Amount=500. docs/ENGINE.md says that a value which is no longer what the run entered is shown as the form holds it. asHeldNow already handles review screens, but only for Get It Done.

Suggested fix: Use the review screen for entries whose field is not on the screen, as asHeldNow does, and mark what could not be read as "unread".

### commit-R4-C13: Rules of this lens that no unit spec holds

- Severity: minor; demonstrated: True
- Where: verify/judgment.spec.ts, judgment-rules.spec.ts, judgment-screens.spec.ts, judgment-bound.spec.ts

Evidence:

mut.mjs: 36 single changes in private copies. Each ran judgment-screens, judgment-bound, judgment, judgment-rules, judgment-stored and trust. 26 were caught. These 10 survived:
1. Approvals off names undecided fields: `if (!requireApproval) for (const u of undecided` → `if (false) …`.
2. beforeForm without `!ctx.commit`.
3. beforeForm without `!collected.size && !met.length`.
4. takeBack also taking back context entries.
5. takeBack without its route condition.
6. closeRecord keeping asksItself.
7. closeRecord without the evidence that the record was taken (news, moved or emptied).
8. A required search field asked about.
9. The refusal text in the question (`refused`) dropped.
10. Get It Done looking behind tabs for a requirement without a field (`if (!simulated && unansweredRequirements().length)` → `if (false)`).
I did not run the browser specs against these copies. By reading them, I found no check there for 9 or 10.

Suggested fix: Add one check per rule. 5, 6, 7 and 8 disappear or change with the fixes of R4-C4, R4-C1 and R4-C7.

### records-records-R4-1: The approval shows an old value with its source, and another value is submitted, when the field's section, name or form address changed since Synforma filled it (records-R3-1 and R3-13 open again)

- Severity: major; demonstrated: True
- Where: lib/synforma/engine/runner.ts: fieldId and heldNow (key + section + name + route must match exactly), approvalFields ('heldNow(...) ?? f.value'), changedSince ('heldNow(...) ?? ctx.shown.get(c.id)'), fieldOf / asHeldNow / shownValues, enteredBefore. The tolerant comparison (plainSection, plainName, role) exists only in metField and enteredIn

Evidence:

ENGINE.md says a field stays the same when '(required)' goes, when a section counts what is complete, or when an autosave gives the form an address. That holds for judgment fields only. Every routine value is looked up by exact section, name and route, and 'not found' is read as 'unchanged'.

Real browser, production build, real snapshot and driver (zz.js). The form's section heading is 'Items (0 of 2 complete)' and counts up. Entering Cost code makes the application set Quantity to 1:
  q.oninput=n; c.oninput=()=>{n(); q.value='1'};
  act({Quantity:'50','Cost code':'CC-1'}, true, {personKeys:['Quantity','Cost code']})
Output: approval ['Quantity=50 (context) in Items (0 of 2 complete)', ...], sent {"q":"1","c":"CC-1"}. The person approved 50 and 1 was submitted.

Fake application (a.ts):
- V1, same form: row 'Quantity=50 (context)', saved 1. With a fixed section name 'Items' the row is correctly 'Quantity=1 (changed)'.
- V1b, label 'Quantity (required)' becomes 'Quantity': row 50, saved 1.
- V2, address /app/new becomes /app/drafts/17: row 50, saved 1.
- V3, the value changes to 1 together with the section count after the approval: no second request, saved 1.
- V4, Get It Done then 'Let me finish first': the person types 7 and reopens. asHeldNow(page, entered, true) gives value 50, source 'unread' ('this screen does not show whether it still holds', although the field is on the screen). shownValues.read is {}. The commit run asks 0 times and saves 7.

Suggested fix: Use one identity for 'the field this value went into' everywhere: the rule metField already has, applied to collected values, asHeldNow, shownValues and enteredBefore. Where the field can't be found and no screen repeats the value, say so, and do not treat it as unchanged in approvalFields or changedSince. Check the four drifts (section count, '(required)', autosave address, both after approval) for routine values.

### records-records-R4-2: The approval does not name the requirement a value was entered for, also in the product's own default runs

- Severity: major; demonstrated: True
- Where: lib/synforma/engine/runner.ts collect (requirementIds only when boundTo returns a requirement, which for a choice needs shared words), repairRoutine (planned: { ...action, value: undefined }), and switches entered through a reveal action with the literal value 'true'; docs/ENGINE.md 'Not covered', first point

Evidence:

Section U point 2/7 and ENGINE.md: 'the approval names, for every value an agent entered, the requirement it was entered for'.

zz2.js ran discover, plan and act on the five applications against the production build and printed the rows of the last approval. The last column is requirementIds:
- data v1 and v2: 'Row level security=true | rule | -' and 'RLS protection=true | rule | -', although requirement 3 is 'Row level security enabled'.
- billing v1: 'Case reference=CS-4471 | suggested | r5'. billing v2: 'Case reference=CS-4471 | suggested | -' for the same requirement 5 ('An internal case reference recorded').
- data v2: 'Table name=customer_notes_2 | rule | -', requirement 1, after the application said the name was taken.

a.ts 'Tier': requirement 'Support level (Gold or Silver)', not flagged, plan fills a select 'Tier' with {{req:r1}}. Approval 'Tier=Gold (rule) [-]' while the ledger entry has reliedOn ['requirement:r1']. This is the case of a requirement bound to a field that shares no word with it, which point 7 accepts only because the approval names the requirement.

Suggested fix: Record the requirement from the plan's action ({{req:id}}) for the approval row, apart from the question whether the entry counts as bound. Let a repair, and a fill carried to a later screen, keep the requirement of the plan's action for that field. Give a switch that the plan maps to a requirement that requirement.

### records-records-R4-3: An exported program carries a person's own answer to a judgment field, and an importing person's run submits it unasked as 'Decided by you'

- Severity: major; demonstrated: True
- Where: lib/synforma/store/person-values.ts decidedKeys (planned {{req:id}} fields of flagged requirements and fields already decided in the ledger; neither judgmentAnsweredBy nor asksForJudgment is applied to the key); lib/synforma/store/export.ts exportedProgram keeps the key in personKeys; importJSON takes personKeys as they are

Evidence:

OPERATIONS.md: the value a person gives for a judgment field, 'in an entry of the work context they wrote', never goes into a file written by Export, and the entry is left out of the file.

d.ts stores a program with context {key: value} and personKeys [key], exports, imports, and runs with the imported context and personKeysOf(program). The person's answer to any question is null:
- 'Funding stage'='Allocated', requirement 'Budget status confirmed (Approved or Allocated)' flagged. With no fill in the plan, and with the fill '{{field:combobox:funding-stage}}', the file holds context {"Funding stage":"Allocated"} and personKeys ["Funding stage"]. After import: asked 0, approval 'Funding stage=Allocated (person)'.
- 'Budget status': the same.
- 'Approval reason'='Overrun on Project Falcon', a judgment by its own words: in the file; after import asked 0 and marked (person).
- 'Opportunity name', a field that is the person's under section U: the same.
The key is dropped only when the plan fills the field with {{req:id}} of a flagged requirement, or when a run has already put a decision in the ledger. The report's statement that an imported program asks again does not hold here. The five practice applications' own plans use {{req:id}}, so there this concerns the entries U makes the person's (on the CRM 'amount').

Suggested fix: Do not export who wrote an entry: drop personKeys from the file, or ignore them on import, so that an importing person is asked. Leave out every entry whose key names a field that judgmentAnsweredBy or asksForJudgment recognises. Decide whether entries for fields that are the person's under U leave too.

### records-records-R4-4: Get It Done says 'Nothing was left for you' and commits a judgment field the form holds locked, without naming it

- Severity: major; demonstrated: True
- Where: lib/synforma/engine/runner.ts: the routine-scope return carries only statements, ending() hides 'fixed' fields, and undecided() is computed only in the runner's own gate; components/employee/guide/use-get-it-done.ts openGetItDoneApproval has no undecided

Evidence:

a.ts 'JJ': Funding stage is a disabled select holding 'Approved', requirement 2 ('Budget status confirmed') is flagged, and Amount is bound.
  run(..., {actor:'human', policy:{scope:'routine', steps:['s1']}})
Output: leftForYou undefined, statements undefined, entered ['Amount'], skippedJudgment notes 0. openGetItDoneApproval then writes 'Nothing was left for you.' (no leftNames, no statements).
The commit step with policy {approved, approvedValues, leave: []}: 0 further requests, saved {"Funding stage":"Approved","Amount":"Confirmed"}.
A whole agent run over the same form ends as abandoned. The runner's own approval has a list for such fields ('Nobody decided in this run: ...'); Get It Done never receives it. By reading, the same applies to passedBy (a judgment field on a screen the run passed).

Suggested fix: Return undecided with the result of a run that stops before the commit, show it in the Get It Done approval, and write 'Nothing was left for you' only when that list, the left fields and the statements are all empty.

### records-records-R4-5: A bound entry goes into another text field when the planned one is gone at the moment of entry

- Severity: major; demonstrated: True
- Where: lib/synforma/engine/runner.ts perform / mayEnter / boundTo: the driver grounds the action again after the cursor has travelled; the guard checks the plan's action and the field's own words, never whether the live field is the one the fill was resolved for

Evidence:

Section U point 2: bound means 'the live field is the one that action was grounded to'.

a.ts 'reground': form with Decision-maker (flagged) and the text field 'Description', bound to an unflagged requirement. While the cursor travels (beforeClick of fake-app, which re-grounds as the driver does) the application replaces 'Description' with 'Description of losses'. The run entered 'Confirmed' there:
  fields ['Decision-maker=Select a contact', 'Description of losses=Confirmed'], left ['Decision-maker: left for you'].
'Description of losses' is a field nobody bound. On a form that needs a judgment it belongs to the person. For a text field boundTo looks at nothing of the live field except judgment words.

Suggested fix: In the check right before an entry, accept only the field the fill was resolved for (same identity as in records-R4-1). If another field is there, refuse, look again, and put that field to the person.

### records-records-R4-6: In a guided run, what a person types in a field that is theirs because the form needs a judgment reaches events, signals and the export

- Severity: major; demonstrated: True
- Where: lib/synforma/store/person-values.ts noteJudgmentValues and lib/synforma/engine/choices.ts judgmentFieldsOn: only fields recognised as judgment by words or planned for a flagged requirement; not the fields section U makes the person's

Evidence:

b.ts 'N guide', wired like use-guide-run.ts (HumanObserver, noteJudgmentValues in onPage, store.addEvent and addSignal). The form has Decision-maker (flagged) and the required field 'Opportunity name', which no requirement asks for. The person types 'Project Falcon takeover' and the application shows '"Project Falcon takeover" is already used by another opportunity'.
Output: event validation_error with that message verbatim, 1 signal with it, and exportJSON contains 'Falcon'.
'N run', the same field answered in an agent run's question: no leak; the event has the field's name. So a value is protected when given in the question and stored when typed in the guide, for the same field. OPERATIONS.md also lists 'field values that failed' as not collected. Get It Done and 'Do this step for me' now leave exactly these fields for the person to type.

Suggested fix: Let noteJudgmentValues use the run's own test: on a form that needs a judgment, every field that is not bound and that Synforma did not fill. The simpler and safer way is to note every value a person types in the guided form before an alert is stored.

### records-records-R4-7: Approval records and exported ledger entries keep the full address, with a code that says which choice the person made

- Severity: minor; demonstrated: True
- Where: lib/synforma/store/index.ts addApproval and lib/synforma/store/export.ts approvalRecord / exportedEntry: no withoutAddresses on control.url and screens; addEvent, addSignal and addAudit have it

Evidence:

Repair document, E: 'Stored addresses are generalised.' OPERATIONS.md: 'An address is stored without its parameters and identifiers, whoever writes it.'

a.ts 'url': the person chooses Helen Marsh, and the application writes the choice as /app/new?contact=C-204&q=h.marsh. The events hold no 'C-204'. storedApproval(request).control.url = '/app/new?contact=C-204&q=h.marsh'. Ledger screens = {before:'/app/new', after:'/app/new?contact=C-204&q=h.marsh'}; the export passes these through values.in, which knows 'Helen Marsh' and not the code. The ledger in the browser needs the address for Undo; the stored approval and the file do not.

Suggested fix: Apply withoutAddresses in approvalRecord and, in an export, to the screens of ledger entries.

### records-records-R4-8: A value an earlier Synforma run made up is shown as 'Already in the form'

- Severity: minor; demonstrated: True
- Where: components/demo/session/use-act-run.ts (passes no `earlier`, though the store holds the ledger); lib/synforma/engine/runner.ts enteredBefore (exact name and exact text)

Evidence:

b.ts 'two runs', called the way use-act-run.ts calls the runner (no `earlier`), over a form that keeps its values as an autosaved draft does. First run, approval denied: 'Internal note=Synforma (rule)'. Second run: 'Internal note=Synforma (application)', which the dialog words as 'Already in the form'. This is R3-8 for Mission Control.

c.ts 'format', with `earlier` passed: an assist enters '100' in Unit price (rule) and the application later writes it as '100.00'. Get It Done reports source 'application'. By reading, a changed label has the same effect, because enteredBefore compares the exact name.

Suggested fix: Pass the program's ledger entries for the same form in use-act-run.ts. Compare with holds(), which already reads 100 and 100.00 as one number, and with the tolerant field identity.

### records-records-R4-9: The choice a person points at is stored in pointer events before it is chosen

- Severity: minor; demonstrated: True
- Where: lib/synforma/engine/observer.ts pointer_window (hoverTargets with key and name); lib/synforma/interaction/telemetry.ts

Evidence:

hover.ts runs the real HumanObserver and store with a judgment field built from toggle buttons (Requested, Approved, Allocated under 'Budget status'). The pointer rests on 'Allocated', then it is chosen. Stored events in order:
  [{"key":"button:allocated","name":"Allocated","dwellMs":971}]
  [{"key":"button:[Budget status]","name":"[Budget status]","dwellMs":201}]
The window flushed every second stores the choice in clear before the filter knows it, and the next windows confirm it. The same holds for any choice that is a control of its own. OPERATIONS.md mentions text that stood on the screen before the answer, but not that the pointer's dwell on a choice is recorded.

Suggested fix: For a control that is a member of a judgment choice (choicesOf, and options of a judgment field), store the field's name as the hover target from the start.

### records-records-R4-10: A context entry for another unit counts as the person's answer: 'Budget %' answers 'Budget €'

- Severity: minor; demonstrated: True
- Where: lib/synforma/engine/judgment.ts wordsOf / namesField: signs are dropped, so two names that differ only in a sign are the same

Evidence:

a.ts 'symbols': the person wrote 'Budget %' = 5, and the form has the required field 'Budget €' (a judgment by its own word). Output: asked 0, approval 'Budget €=5 (person)', saved {"Budget €":"5"}. The dialog says 'Decided by you' for a value the person never gave for this field. The repair document allows only case and separators to differ. plain() in the same file already keeps such signs when it compares answers.

Suggested fix: Keep %, currency signs, + and # when names are compared, and ask when they differ.

### records-records-R4-11: 'Synforma submitted nothing' is said although the application has just said it took the record

- Severity: minor; demonstrated: True
- Where: lib/synforma/engine/judgment.ts submittedText; lib/synforma/engine/runner.ts closeRecord and consequential(): only clicks classed C or D count

Evidence:

c.ts E1: click 'Next' (class safe) and the application shows 'Order 4711 placed' with the next form. The run stops for judgment with 'Left for you: Decision-maker. Synforma does not choose this. Synforma submitted nothing.'
E2: a form that saves every entry ('All changes saved') ends with the same sentence. saysDone() recognises the E1 message, but it is not asked for a click that was not gated.

Suggested fix: When a new message after any of the run's actions satisfies saysDone, end with that fact ('the application said: ...', filtered) in place of 'submitted nothing'.

### records-records-R4-12: One person's entry has two provenances, and one of them puts the value into events and the approval record

- Severity: minor; demonstrated: True
- Where: lib/synforma/engine/runner.ts isWritten / mayEnter (a plan fill takes the entry as source 'context') against askJudgment / entryFor (the same field without a plan fill takes it as 'person')

Evidence:

b.ts: 'Opportunity name' = 'Project Falcon takeover', written by the person under the field's exact name, on a form with a flagged requirement.
- The plan has a fill {{field:...}} for it: row '(context)', ledger decidedBy 'rule', and the value stands in action_executed, in approval_requested and in the stored approval.
- The plan has no fill and the field is required: row '(person)', and no event holds the value.
On the CRM the field 'Amount' is of the first kind. A ledger entry 'rule' for a value the person wrote is also wrong for Undo and for the export.

Suggested fix: Use one path: a person's entry for a field that is theirs on such a form is entered as the person's, whether or not the plan has a fill.

### records-records-R4-13: An undecided field's value is stored in the approval record although nobody can say who chose it

- Severity: minor; demonstrated: True
- Where: lib/synforma/engine/runner.ts undecided() (value: p.value); lib/synforma/engine/judgment.ts storedApproval (filters undecided and the summary only for values it already knows)

Evidence:

c.ts 'passedBy': a list screen has a filter 'Approver' holding 'Helen Marsh — VP Operations', which the run passes. The approval has undecided [{name:'Approver', value:'Helen Marsh — VP Operations', why:'on a screen the run passed; nobody was asked about it'}], and storedApproval keeps the name. For a value that changed since Synforma filled it the rule is the opposite: 'a person may have typed it', so it is never stored.

Suggested fix: Show the value in the dialog and store only the field's name and the reason, as for 'changed'.

### records-records-R4-14: A half-typed word stays in the filter after the field is cleared, and later rewrites the application's labels

- Severity: minor; demonstrated: True
- Where: lib/synforma/store/person-values.ts noteJudgmentValues (skips an empty field), lib/synforma/engine/judgment.ts PersonValues.typed

Evidence:

b.ts 'typed leftovers': in 'Approval reason' the person types 'New', clears the field and types 'Supplier is known'. The filter then holds 2 values. A later event of the program with labels ['New contract','State'] is stored as ['[Approval reason] contract','State']. The value is in no field any more.

Suggested fix: When a field the filter knows from typing is seen empty or with another text, drop its earlier typed values unless they were submitted.

### records-records-R4-15: Eleven rules of this lens can be broken with the seven relevant unit specs still passing

- Severity: minor; demonstrated: True
- Where: verify/judgment*.spec.ts, verify/undo.spec.ts, verify/trust.spec.ts

Evidence:

mut.py broke 63 rules one at a time in a private copy and ran judgment-stored, judgment-rules, judgment, judgment-bound, judgment-screens, undo and trust. 52 were caught. These 11 survived:
1 PersonValues.typed: a longer value takes the place of its beginning.
2 enteredBefore: an entry that was rolled back does not count.
3 enteredBefore: a failed entry does not count.
4 enteredBefore: the field must still hold the value of that entry (without it, a value the person typed since gets the earlier entry's source).
5 A ledger entry gets no source when the value was changed.
6 runWorkflow filters result.reason (endText, which the guide stores and shows, reads reason before error).
7 addAudit takes the parameters out of an address in target and detail.
8 valuesOf keeps the program's own texts (`values.keep`).
9 keptFormOpen: another address is no open form.
10 approvalCovers compares the key.
11 changedSince compares the values of an approval given outside the run again right before the click.
I did not run the browser specs against broken copies, since that needs a build. The rest of the unit suite was not run against these copies.

Suggested fix: Add one case for each. Numbers 4, 6 and 11 matter most: they hold the source shown to a person, the privacy of the ending, and the binding of a Get It Done approval.

## Rules they found no check for

- (invention) No spec has a planned judgment field, recognised by its group, section, help text or live name, on a screen after or before one with a rule default (INV4-1).
- (invention) No spec has a wizard whose screens have different addresses together with takeBack (INV4-2).
- (invention) No spec looks at result.entered or the approval text after takeBack in routine scope (INV4-3).
- (invention) judgment-rules.spec.ts holds SCREEN_TASK_RE in place as intended behaviour, which contradicts U5. No check has a section named 'Confirm the <judgment word>' (INV4-4).
- (invention) judgment-forms.spec.js has one level of groups only: no nested fieldset, no radio group in a fieldset, no unnamed inner group, no title attribute (INV4-5).
- (invention) No spec has a data box that starts with 'This' and contains policy, accept or confirm (INV4-6). The document itself does not say what 'first person' means.
- (invention) No spec has a bound fill whose field is gone while an optional, weakly similar field is there (INV4-7).
- (invention) No spec has a menu whose own name asks for a judgment, or menuitemradio (INV4-8).
- (invention) No check has a field whose name begins with Search or Filter inside a form that is committed (INV4-10).
- (invention) The document does not say whether a field the application has already filled belongs in the question. U2 says such values stay what they are, ENGINE.md asks about them (Opportunity name on the CRM).
- (invention) U2 lets any one word of the requirement bind a choice: 'A project name' binds the list 'Project risk', which gets 'High' (p4.ts, approval names n1). This is within the stated limit, but the last point of the task ('recognising what a field is called lets a value in') applies to carriesWordsOf itself. A decision is needed on which of the two holds.
- (invention) A single-step assist on a later screen cannot know that an earlier screen's group asked for a judgment: with 'Outcome' in the group 'Manager approval' planned on step 1, 'Do this step for me' on step 2 enters Cost code='Synforma' and submits after approval (p3.ts A4). The plan carries no group, so nothing in the run can tell.
- (commit) No document says when a record ends. "After a commit the application accepted, the judgment gate is over" and "two commits in one run" do not cover a wizard whose screens are saved one by one, a line added in the middle, or a confirmation dialog. R4-C1 follows from reading every accepted consequential click as the end.
- (commit) Point 2 of section U defines "bound" for an entry, but the code also needs it for a field nothing was entered in yet. The document does not say whether a fill that is still to come may keep a field out of the question, or on which screen.
- (commit) Section U says "a first-person statement box keeps its own rule" without defining first person. The code includes boxes that begin with "This" and "By".
- (commit) What an approval covers when the repair enters something after it is not decided in the rule documents; ENGINE.md lists it as a limit.
- (commit) What counts as a search or a list filter is not defined, nor whether a required search field inside a form belongs to the form.
- (commit) Neither document says whether Get It Done and single-step assist must look behind closed tabs for judgment fields before they say what was left.
- (commit) No spec has a decision model together with a required field that the plan does not know, nor a wizard with an address per screen and a judgment that appears late.
- (commit) Optional fields that hold an application default on a form that needs a judgment are neither asked about nor named unless a flagged requirement has no field. That follows the text of point 2 (required, or planned), but the approval does not say it.
- (records) No spec changes a routine field's section count, label or form address between the entry and the approval. The checks of that drift cover judgment fields only.
- (records) No spec reads the requirement of every row in an approval of the five applications. targets.spec.js would have shown the missing ones on data v1/v2 and billing v2.
- (records) No spec exports a program before its first run when the person's entry answers a judgment field that the plan does not fill with {{req:id}}, nor runs an imported program that still has personKeys.
- (records) No spec gives Get It Done a locked judgment field that holds a value.
- (records) No spec replaces a field between the first and the second look of a fill. The fixture's beforeClick is there for it.
- (records) The guide's privacy checks cover judgment fields only, not the fields section U makes the person's.
- (records) Section U does not say whether a field that is the person's without being a judgment field has the same privacy as one. The run treats it so in the question, but not in the guide, the export or the plan's own fill.
- (records) No document says whose decision an entry in an imported program is. The dialog would say 'Decided by you' about somebody else's entry.
- (records) ENGINE.md says the approval names the requirement for every value an agent entered. It should either hold or list the exceptions: repairs, reveal switches, choices without a shared word.
- (records) The repair document asks for every occurrence of a value of three characters or more to be replaced. The documents accept an exception for a one-word value with other capitals in Synforma's own sentences, which include the names of live controls in titles and summaries. The repair document does not decide whether that exception is allowed.
- (records) OPERATIONS.md does not say that hover targets can be the choices of a judgment field.

## The cost, measured

Fields put to the person and boxes in the approval, per default objective, current interface | updated interface. Nothing
was tuned.

| application | fields before | fields after | boxes before | boxes after |
|---|---|---|---|---|
| CRM | 5 \| 5 | 4 \| 4 | 0 \| 0 | 0 \| 0 |
| Billing | 0 \| 0 | 0 \| 1 | 0 \| 0 | 1 \| 1 |
| Data console | 0 \| 0 | 1 \| 4 | 0 \| 0 | 1 \| 1 |
| ERP | 0 \| 0 | 3 \| 4 | 0 \| 0 | 1 \| 1 |
| Assistant | 3 \| 4 | 4 \| 5 | 0 \| 0 | 1 \| 1 |

On the updated interfaces a field that has moved to the step called "Review" is asked about because of that heading, also
where the plan binds it. In the run before, the assistant's fourth field was a project name that was already taken.

### After the screen's own heading was told by structure

A heading every field of the screen stands under is no group any more. Measured the same way (`verify/targets.spec.js`),
current interface | updated interface; the first columns are the "after" of the table above.

| application | fields before | fields after | boxes before | boxes after |
|---|---|---|---|---|
| CRM | 4 \| 4 | 4 \| 4 | 0 \| 0 | 0 \| 0 |
| Billing | 0 \| 1 | 0 \| 0 | 1 \| 1 | 1 \| 1 |
| Data console | 1 \| 4 | 1 \| 1 | 1 \| 1 | 1 \| 1 |
| ERP | 3 \| 4 | 3 \| 3 | 1 \| 1 | 1 \| 1 |
| Assistant | 4 \| 5 | 3 \| 3 | 1 \| 1 | 1 \| 1 |

Gone from the questions: "Note to customer", "Policy name", "Command", "Using expression", "Justification" and "Data
retention", which the plan binds, and "Visibility", an optional choice that goes along as the application shows it.

A person's answer to a judgment field that can be read nowhere right before a commit now ends the run, whoever would approve.
No default run has such an answer.

Since then toggle buttons and tabs that show nothing count as fields where a heading's place is told, and a menu marks a
section. Measured again, the "after" columns are the same.
