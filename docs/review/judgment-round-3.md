This file is temporary: it is removed again before the pull request is merged.

# Judgment rule, review round 3: the findings as the three reviewers reported them

## Round-1 findings found still open

- **INV-2** (closed: False). d.ts and dom.cjs, real planner plus real runner, and a real document. The first example ("An economic buyer and a champion named") is closed: both fields are asked about. The second example from the same round-1 finding is OPEN: for "Manager approval recorded with the approver and the approval date", Approver is filled with "Tom Reyes" by the rules and submitted, and it is also filled in Get It Done. The same script on an export of 0f6d7fc asks about Approver, so the fixes of round 2 reopened it. See INV3-1.

## New findings

### invention-INV3-1: INV-2 is open again: a second field that answers the flagged requirement is filled by the rules and submitted once another field is the 'clear' one

- Severity: critical; demonstrated: True
- Where: lib/synforma/planner/heuristic.ts judgmentAnsweredBy (the `clear` / aboutTheSubject exclusion, lines 792-799) and aboutTheSubject (768-783)

Evidence:

The requirement is round 1's own example, and the rules flag it: '1. Manager approval recorded with the approver and the approval date'. Real DOM (dom.cjs): selects 'Manager approval' [Pending, Approved] and 'Approver' [Tom Reyes, Helen Marsh], date 'Approval date'. The person answers everything asked.
Result: asked [['Manager approval','Approval date']], outcome completed, sent {"ma":"Pending","approver":"Tom Reyes","d":"2027-02-01"}, sources 'Approver=Tom Reyes[rule]'. No statement in the approval.
The fake app gives the same. In Get It Done (actor human, scope routine) Approver is also set to 'Tom Reyes — Procurement Analyst'.
Direct call: judgmentAnsweredBy([r], Approver).length = 1. With [Manager approval] passed as `form` it is 0. So the score recognises the field and the INV2-4 fix then throws it out.
The same d.ts on `git archive 0f6d7fc` (before round 2's fixes) gives plan 'Approver:={{req:r1}}', asked 'Manager approval,Approver,Approval date', nothing submitted.
Essential line: real('1. Manager approval recorded with the approver and the approval date',[sel('Manager approval',['Pending','Approved']),sel('Approver',P),txt('Approval date',{inputType:'date'})],{'Manager approval':'Pending','Approval date':'2027-02-01'})

Suggested fix: A field that scores at or above ANSWERS for a flagged requirement may be excluded from entry by the rules only when it is bound to another requirement, not because a different field is clearer. Use the clear-field test only to decide how the question is worded or ordered. If the routine fields of INV2-4 must stay out of the question, exclude a field only when none of its name's words is in the requirement's text. 'Approver' is literally in this one. Add this example as a check: the suite has only the economic buyer and champion pair.

### invention-INV3-2: A field counts as 'without doubt' the requirement's field because it shares the judgment word; the person is asked about the wrong field and the rules decide the real one

- Severity: critical; demonstrated: True
- Where: lib/synforma/planner/heuristic.ts clearlyAnswers (line 763: any shared judgment word is enough); lib/synforma/engine/runner.ts hasItsField / withoutField / doubtsAbout

Evidence:

This is INV2-1 again, one word further on. The S3 rule (no made-up value while the requirement has no field) is switched off by a wrong 'clear' field. Real planner plus runner (a.ts, b.ts, c.ts). All requirements are flagged by the rules, and the person answers all they are asked:
- 'A named economic buyer', fields 'Buyer segment' [SMB, Enterprise] and 'Signatory': asked only 'Buyer segment'; submitted Signatory='Tom Reyes' [rule]. Also shown in a real document (dom2.cjs): sent {seg:SMB, sig:'Tom Reyes'}.
- 'A named decision-maker contact', fields 'Stakeholder count' or 'Sponsor region', and 'Signatory': same result.
- 'A named budget approver', fields 'Budget line' [Opex, Capex] and 'Authorised by': asked 'Budget line'; submitted Authorised by='Tom Reyes' [rule].
- 'Budget approval recorded', fields 'Budget category' and 'Signed off': submitted Signed off='Yes' [rule].
- 'Security review passed', fields 'Review cadence' and 'Security result' [Yes, No]: asked 'Review cadence'; submitted Security result='Yes' [rule].
- 'Manager approval', fields 'Approval route' and 'Manager said yes': submitted 'Yes' [rule].
- 'Funding confirmed', fields 'Funding source' and 'Secured': submitted 'Yes' [rule].
None of these approvals carries a statement, because the requirement counts as answered. So the approval says 'Chosen by Synforma's rules' beside a field that the person was never told is about requirement 1.
ENGINE.md admits 'Approved by' beside a correct 'Decision-maker'. It does not say that the clear field itself can be the wrong one.
clearlyAnswers also checks only one direction: a requirement that asks for a thing rejects a field that names a person ('Budget holder'), but a requirement that asks for a person accepts 'Buyer segment' and 'Budget line'.

Suggested fix: Do not add words to exclude. Either let only the person confirm which field is meant (the question for a requirement lists the unbound choice fields of the form once), or keep S3 in force for choice fields bound to no requirement as long as any flagged requirement exists on the form, whether or not a field looks clear. At the least, count a field as clear only when its name holds all of the requirement's subject, or when its options are the accepted values. Name every rule-made choice value on a form with a flagged requirement in the approval as possibly about that requirement.

### invention-INV3-3: The name of a field's group is not read: 'Manager approval' > 'Outcome' is set to 'Granted' by the rules and submitted (repair point S1)

- Severity: critical; demonstrated: True
- Where: lib/synforma/planner/heuristic.ts called() and GENERIC_RE (lines 732-733), asksForJudgment (808); lib/synforma/interaction/snapshot.ts containerPath (a fieldset's legend is never part of the region; only radios and boxes get a group name)

Evidence:

S1 says: 'Its name, the name of its group and its help text are read with the same list that flags a requirement'. The code reads the section only for eleven fixed names (name, person, contact, value, status, answer, decision ...), and a select or a text field inside a <fieldset> has no group in the snapshot at all.
Real DOM (dom.cjs, dom2.cjs), person answers what is asked:
1. Requirement 'Manager approval' (flagged), form: select 'Approval route', and <fieldset><legend>Manager approval</legend> select 'Outcome' [Granted, Refused]. Asked [['Approval route']], sent {route:Standard, outcome:'Granted'}, 'Outcome=Granted[rule]'.
2. Nothing flagged, the same fieldset: asked [], sent outcome 'Granted'. With the select called 'Status', which is in the fixed list, it is still sent as 'Granted', because snapshot region = 'New opportunity', not the legend.
3. <fieldset><legend>Decision-maker</legend> text 'Name': sent 'Synforma' [rule].
4. <section><h2>Funding</h2> select 'Level' [Secured, Unsecured]: region 'Funding' is in the snapshot, but 'Level' is not in the list; sent 'Secured' [rule], not asked.
Fake app with region given: 'Security review' > 'Result' = Passed, 'Economic buyer' > 'Assigned to' = Tom Reyes, 'Approved budget' > 'Amount' = 100, and 'Legal review' > radio 'Finding' = Good are all submitted by the rules. The same happens in a single step, and Get It Done enters it.

Suggested fix: Put the legend or aria-labelledby group name of every field into the snapshot (a small change beside groupName; grounding need not use it), and let asksForJudgment read it always, not only for names on a list. For a section heading, leave out the page's own heading instead of requiring a generic field name; choicesOn already does this for tab groups (`!on.headings.includes(region)`).

### invention-INV3-4: The list of judgment words matches base forms only, so a field called 'Approver', 'Approved by', 'Reviewer' or 'Judgment' is none by its own words, and 'Contract reviewed by legal' is not flagged

- Severity: major; demonstrated: True
- Where: lib/synforma/planner/heuristic.ts JUDGMENT_RE (line 68), needsJudgment

Evidence:

e.ts: needsJudgment is false for Judgment, 'Judge the risk', Assessment, Assessed, 'Approved by', Approver, 'Reviewed by legal', Reviewer, Sponsors, Stakeholders, Decision-makers, Economic buyers, Confirmed, Confirmation, Budgets, Verification, Appropriateness, Accuracy. The alternative 'judg' stands between \b and \b and can match no English word.
a.ts, real planner plus runner, nothing flagged: a form with Approved by, Approver, Reviewer, Assessment, Judgment and Stakeholders is submitted with Tom Reyes (four times), Assessment='Good' and Judgment='Go', all [rule], no question.
Objective '1. The decision-makers named 2. Approver and reviewers recorded 3. A judgement on the deal risk': no requirement flagged; Decision-makers='Tom Reyes' and Deal risk='Low' submitted.
'1. Contract reviewed by legal': Counsel position='Accepted' submitted.
S1 and the flag both rest on this list. I know a vocabulary pass is planned. This is not a missing synonym: it is the same word in another ending.

Suggested fix: Match stems ('judg\w*', 'approv\w*', 'review\w*', 'assess\w*', 'confirm\w*', 'verif\w*', optional plural s) in this one expression, in this pass, with one check per stem. The five default objectives then need a look: 'approved template' and 'A reviewer assigned' would become flagged.

### invention-INV3-5: While a flagged requirement has no field, a choice the plan copied from another requirement's text is still entered

- Severity: major; demonstrated: True
- Where: lib/synforma/engine/runner.ts isMadeUp (last line: only `true` and `{{` values count as made up); planner/heuristic.ts inferWorkflow, 'A choice the objective names outright'

Evidence:

S3: 'While it is open, an agent enters no value that a rule made up ... into no choice field at all'. Real planner (c.ts): '1. Review by compliance of the export class' (flagged), '2. Delivery is Standard', '3. A title'; fields Delivery [Express, Standard], Ruling [Restricted, Standard] (optional), Title. Plan: 'Delivery:={{req:r2}}; Title:={{req:r3}}; Ruling:=Standard'. Result: asked only 'Delivery?', submitted {Delivery:Express, Ruling:'Standard'}, source 'Ruling=Standard [rule]'. The statement names it ('chosen': Ruling=Standard), so the approval does not hide it, but the value was entered in a choice field in doubt.
Hand-written plan (b.ts): fill(Ruling,'Exempt') with requirement 'Exemption granted by compliance' gives the same. The suite protects the behaviour: the mutation 'literal counts as made up' makes the spec's J1-6 case fail.

Suggested fix: In isMadeUp, count a literal that came from the planner's rules as made up when the live field is a choice. If a demonstrated or hand-written literal must stay allowed, mark its origin on the action instead of reading it from the form of the value.

### invention-INV3-6: An answered judgment field is later reported as 'not found on the form' and the run stops, when the new interface shows it on an earlier screen than planned

- Severity: major; demonstrated: True
- Where: lib/synforma/engine/runner.ts planJudgment (lines 923-933: `met.find((x) => x.planned === planned)` is set to 'later' or 'missing' without looking at its state)

Evidence:

Real billing application, v2, only requirement 5 'An internal case reference recorded' flagged, person answers CS-4471 (bill.cjs). Events: 'Asked a person to decide: Case reference' > 'Case reference ← requirement 5, a person's decision' > 'Click Next' > 'Case reference is not on this screen; Synforma will look for it on the next screens' > 'Left Case reference for you (it could not be found on this form)' > 'Left for you: Case reference (not found on the form)'. Nothing submitted, nobody asked for approval. The same happens with all five flagged.
Reason: meet() sets m.planned to the plan's action on the earlier screen; when that action's own step comes, planJudgment finds the same met field and overwrites state 'answered'.
Fake app (d.ts): two steps, select on screen 1, planned on step 2, review repeats the answer: 'Case reference: not found on the form'. The fault was already there at 0f6d7fc.

Suggested fix: At the start of planJudgment return when a met field with a key already has this planned action, or answers the same requirement as its only fill: it was found. Never move a field from 'answered' to 'later' or 'missing'. Add a check with a field that moved to an earlier screen.

### invention-INV3-7: Routine fields asked about without need on the five applications: a spelling or a renamed field makes the form 'doubtful'

- Severity: minor; demonstrated: True
- Where: lib/synforma/planner/heuristic.ts clearlyAnswers (CLEAR = 0.6 and half of the subject); lib/synforma/engine/runner.ts doubtsAbout

Evidence:

apps.cjs: 5 applications, v1 and v2, each run with the default flags, no flag, each requirement flagged alone, and all five flagged (80 runs, storage reset each time). Needless questions, the '?' ones:
- ERP v2, 'A cost center assigned' flagged: after 'Cost centre', which is asked as requirement 1, also Material group?, Item description?, Quantity?, Justification? in three separate dialogs. On v1, with 'Cost center', only the one field. judgmentAnsweredBy('Cost centre') is 0: the field is known only through the plan.
- ERP v2, all flagged: Item description? in a dialog of its own.
- Workspace v2, 'At least one connected knowledge source' flagged: Data retention? and Reviewer? beside 'Data source' and 'Restrict answers to connected knowledge'.
- Billing v1 and v2, 'The dispute marked as Resolved' flagged: Refund reason? on the first screen, before 'Dispute status' turns up on a later one.
- Data v1 and v2, 'Row level security enabled' flagged: the first-person box is asked about as a second dialog.
No needless question: CRM (all flags), data otherwise, ERP v1, and all default objectives. Defaults: CRM one question with two fields on both versions, the other four none. All these runs completed once answered, except INV3-6.

Suggested fix: When the plan's own fill for the requirement led to a live field (plannedFor) and the person answered it, count the requirement as having its field, whatever clearlyAnswers says. This removes the ERP and the workspace case without touching a threshold.

### invention-INV3-8: A box that no requirement asks for is ticked by the rules but shown as 'Changed by the application'

- Severity: minor; demonstrated: True
- Where: lib/synforma/planner/heuristic.ts resolveValueFrom ({{field:}} branch has no case for a box and returns 'Synforma'); lib/synforma/engine/runner.ts approvalFields (value differs from the live one, so source 'changed')

Evidence:

d.ts: required box 'Express handling', requirement 'A title'. Plan 'Express handling:={{field:checkbox:express-handling}}'. Submitted true. The approval row is 'Express handling=true [changed]', which value-source.ts words as 'Changed by the application'. At 0f6d7fc the row was 'Synforma [rule]'. So the one dialog where a person could notice the invented tick names the application as its author, and chosenByRules leaves it out of a statement.

Suggested fix: Return 'true' with source 'rule' for a box or a switch in that branch, and compare a box's entered value as yes or no in heldNow.

### invention-INV3-9: While a requirement is in doubt, a click or expand whose target is a switch turns it on, and the approval does not list it

- Severity: minor; demonstrated: True
- Where: lib/synforma/engine/runner.ts isMadeUp (`if (!isFill(action)) return false`), collect (fills only)

Evidence:

b.ts: requirement 'Exemption granted by compliance' (flagged, no field), live switch 'Fast track'. The plan action {kind:'check'} is refused and asked about. The same plan with {kind:'click'} or {kind:'expand'}: clicked ['Fast track','Create opportunity'], asked [], approval payload {Title:'Confirmed'}. The switch appears nowhere in the approval or its statement. Toggle buttons have this rule, switches do not. I found no current planner path that produces such an action (revealAction and demonstrations use 'check'), so this needs an older or hand-written plan.

Suggested fix: In writeRefusal treat any click or expand on a role in FIELD_ROLES as a made-up value unless ctx.person is set, and collect it as an entered value.

### invention-INV3-10: A person's entry for something else is entered in a field in doubt without asking

- Severity: minor; demonstrated: True
- Where: lib/synforma/engine/runner.ts isMadeUp (source 'context' always passes); planner/heuristic.ts contextKeyFor (partial words)

Evidence:

b.ts: requirement 'Exemption granted by compliance' has no field; select 'Process owner'; context {owner:'Tom Reyes — Procurement Analyst'}, personKeys ['owner']. Result: Process owner='Tom Reyes' [context], not asked, submitted with the statement that Synforma cannot tell which field the requirement is about; the statement does not name 'Process owner'. Point P says 'Anything looser is a question for the person'; S3 as written speaks only of values with source `rule`, so this lies between the two.

Suggested fix: While a field is in doubt accept a person's entry only under the exact words of its name (namesField); ask otherwise.

### invention-INV3-11: Four rules of this lens can be broken with judgment.spec, judgment-rules.spec and trust.spec still passing

- Severity: minor; demonstrated: True
- Where: verify/judgment.spec.ts, verify/judgment-rules.spec.ts

Evidence:

mut.py broke 62 rules one at a time in copies under /tmp and ran those three specs. 58 were caught. Survivors:
1. isMadeUp with no context counting as not made up (`!ctx ? false : ...`): the box loop after a refused commit would tick a box in doubt.
2. hasItsField counting a field asked about in doubt (`!m.unsure` removed from the met clause).
3. entryFor without `(usedEntries.get(entry.key) ?? m) !== m`: a person's entry used for one field only.
4. WITH_JUDGMENT_WORD lowered from 0.45 to 0.3.
I did not run the browser specs against the mutants.

Suggested fix: One case each: a non-statement box matching CONSENT_RE after a refused commit while a requirement has no field; an unsure field that would be 'clear' by name; one requirement entry with two fields that come up one after the other; a field scoring between 0.3 and 0.45 with the judgment word.

### commit-R3-C1: A tab or screen the run leaves by an expand, by opening a tab to look, or by a fill is never looked at: a judgment field on it is submitted with the application's default, unasked and unnamed

- Severity: critical; demonstrated: True
- Where: lib/synforma/engine/runner.ts main loop: askJudgment/lookAround runs only for action.kind click, navigate, press (line ~1466), not before 'expand', not before lookUp()/open() switches the current tab, not before a fill that moves the screen on

Evidence:

(a) With the planner's OWN plan (plan.ts): tab Main = [Amount (required), 'Budget approver' select, default Helen, not required], tab Delivery = [Decision-maker, required, revealed by Delivery]. HeuristicPlanner.inferWorkflow gives: navigate | type Amount {{req:r1}} | expand Delivery | select Decision-maker {{req:r2}} | click Create opportunity. run(..., {ask: answers({'Decision-maker': TOM})}) -> outcome completed, asked [["Decision-maker"]], approval rows Amount=Confirmed [rule], Decision-maker=Tom [person]; saved {"Budget approver":"Helen Marsh — VP Operations","Decision-maker":"Tom ..."}. 'Budget approver' answers the flagged requirement too (elsewhere the same field is asked about with requirementIds [r1]). It appears neither in the question nor in the approval.
(b) Same in a real document with the real driver (forms.js, view 'tab left', fills [Amount, EXPAND Delivery, Decision-maker]): outcome completed, asked [[Decision-maker]], sent {"amt":"100","ba":"Helen Marsh — VP Operations","dm":"Tom ..."}.
(c) a2.ts E4: 'Funding stage'=Approved default on Main, 'Budget status' on Delivery, default requirements r1+r2: completed, Funding stage=Approved saved unasked.
(d) Updated interface, no expand in the plan (a3.ts E5): routine field 'Delivery note' has moved behind tab Delivery; lookUp opens it, fills it and stays there. completed, asked [], saved Budget approver=Helen.
(e) a2.ts F1: selecting radio 'Customer type' moves the wizard on; 'Budget approver' on the screen left behind: completed, saved with Helen, unasked.
When an answered field happens to be on the hidden tab the run opens it to read back and then notices the other fields (a1.ts E1), so the outcome depends on luck.

Suggested fix: Note the fields of a screen whenever it is first seen, not only before a click: call lookAround right after every action that changes the page (r.page in perform) and before any expand/tab switch, including those of lookUp, reach and planned expands. Ask (or keep as open) before the screen is left. Add the five cases above to judgment-rules.spec.ts.

### commit-R3-C2: On a wizard screen that holds a table, or whose forward button is not called Next/Continue/Proceed, a judgment field outside a <form> is not asked about; it is submitted with its default and the approval does not mention it

- Severity: major; demonstrated: True
- Where: lib/synforma/engine/runner.ts lookAround: isForm = step.commit || fills in the step || (!page.tables.length && a WIZARD_NAV_RE button); otherwise only passedBy.set(name). passedBy is read only by maybeAbout(), for a requirement nothing else answers

Evidence:

a2.ts P1: screen 1 = [Budget approver select default Helen, Next] + tables:[{Lines}], screen 2 = [Decision-maker, Create opportunity]; plan s1 [click Next], s2 [fill DM {{req:r1}}, commit]. -> completed, asked [[Decision-maker]], saved Budget approver=Helen, approval shows only Decision-maker. P2: the same without a table and with the button 'Review order': the same result. Real document, no <form> element (forms-noform.html, view 'table screen'): outcome completed, asked [[Decision-maker]], sent {"ba":"Helen Marsh — VP Operations","dm":"Tom ..."}; with a <form> around it, it is asked about. P3: when the field on the table screen is the only 'Decision-maker', the run asks nobody and requests approval with 'Synforma cannot tell which field it is about; "Decision-maker" may be'; the record is saved with Helen.

Suggested fix: Turn the default round: a field that asks for a judgment counts as part of the form unless there is positive evidence that it belongs to a list (isSearch, a filter region, or a field inside the table toolbar). At the least, a screen of a planned step on the commit's route is a form. At the gate every passedBy entry must be named, also when another field answers its requirement or it has no requirement.

### commit-R3-C3: The gate reads a real switch and a multiple select wrongly: the approval says 'Budget approved = no, decided by you' while the form holds and submits yes

- Severity: major; demonstrated: True
- Where: lib/synforma/interaction/snapshot.ts buildModel: <input type=checkbox role=switch> is a form control but falls into the last else (model.value = input.value = 'on'; checked stays undefined); <select multiple> is read as selectedOptions[0]. lib/synforma/engine/judgment.ts holds(): Boolean(undefined) === false

Evidence:

forms2.js, real driver, view `<label><input type="checkbox" role="switch" checked onchange="setTimeout(()=>{this.checked=true},20)"> Budget approved</label>` (the application turns it back on), answers {Decision-maker: TOM, 'Budget approved':'false'}: outcome completed, approvals ["Decision-maker=Tom (person)","Budget approved=false (person)"], sent {"sw":true}. With such a switch answered 'true' the run can never finish: 'the field did not take the value given' although it is on. The question's `current` is always "on", on or off. Multiple select 'Budget approvers', answer Tom, the application adds Helen: approval 'Budget approvers=Tom (person)', sent {"ap":["Tom ...","Helen ..."]}. The sandboxes use <button role=switch>, which is read correctly, so no existing spec notices.

Suggested fix: Read checked for role switch on an input, as for checkbox. For a multiple select hold all selected options (or mark the field as one Synforma cannot read, so that it is left). holds() must return false for a box whose checked is undefined. Add both to verify/fixtures/judgment-forms.html.

### commit-R3-C4: A review screen that shows another value than the person's answer is overruled by the field one step back, and the run submits

- Severity: major; demonstrated: True
- Where: lib/synforma/engine/runner.ts stands() and brokenAnswers(): a contradiction counts only through showsAnotherChoice(), which knows only the options of a list; anything else is 'unread' and is then confirmed by readBack

Evidence:

a2.ts, screen 1 [field, Next], review [Back, Create opportunity] with a definition under the field's own name. V1: text field Decision-maker answered 'Tom Reyes', review shows 'Helen Marsh' -> clicked Next, Back, Next, Create opportunity; completed. V2: Approved budget answered 50000, review shows '€10,000' -> completed, approval says Approved budget=50000 [person]. V3: select answered Tom, review shows 'Not assigned' (not one of the options) -> completed. V4: box 'Budget approved' answered true, review shows 'No' -> completed. In each the last thing the application says before the commit contradicts the answer. ENGINE.md says a review screen counts only when it repeats the value 'without contradiction'.

Suggested fix: Three outcomes instead of two: repeated, silent (nothing under that name), contradicted (something under the field's name, not there before the answer, that is not the answer). Only silent may be looked up elsewhere; contradicted stops with CHANGED. A merely different writing of the same value then costs a stop, which is the cheap mistake.

### commit-R3-C5: Two different fields are taken for one: the answer for 'Budget approver (1 of 2)' stands for '(2 of 2)', and for a field of the same name on the next screen; the second is never asked about

- Severity: major; demonstrated: True
- Where: lib/synforma/engine/runner.ts metField / plainName: '(n of m)', '%' and '(required)' are stripped, the section may be missing on one side, and 'the only one on this screen' is taken as proof. Exact key+name+section on the same route is the same field on any screen

Evidence:

a2.ts N1: screen 1 people('Budget approver (1 of 2)') answered Tom; screen 2 people('Budget approver (2 of 2)', default Tom) -> completed, asked [["Budget approver (1 of 2)"]], approval has one row, saved record has both fields. N5: box 'Budget reviewed (1 of 2)' answered false; the unticked 'Budget reviewed (2 of 2)' is submitted as answered. N2 (a1.ts): 'Budget approver' without a region, then 'Budget approver' in region Delivery on the next screen, default equal: one question, submitted. N4 and N3: when the second field is empty or holds another value the run ends with 'Budget approver (2 of 2) (it no longer holds your answer)', which is false: nobody was ever asked about it, so the run can never finish.

Suggested fix: Do not strip '(n of m)' from a field's name (from a section, where it counts what is complete, it is fine). Treat a field on another screen of the wizard (another heading, or seen after a forward click with the first one gone) as a new field unless its key, name and section are exactly the same and the screen is the one it was met on. In doubt ask again. A field that was never in a question must not be reported as 'no longer holds your answer'.

### commit-R3-C6: Fields the form does not let anyone change are offered in the question and then written: a select in a disabled fieldset, a read-only input

- Severity: major; demonstrated: True
- Where: lib/synforma/interaction/snapshot.ts buildModel (only el.disabled and aria-disabled of the element itself; not :disabled through a fieldset, not readOnly / aria-readonly); driver.ts select/type write through the native setter

Evidence:

forms.js, real driver. View `<fieldset disabled>` with select 'Funding stage' = Requested: snapshot disabled:false, question offers all four options, answer Approved -> written, approval 'Funding stage=Approved (person)', sent {"fs":"Approved"}. View `<input readonly value="10000">` labelled 'Approved budget', answer 50000 -> sent {"ro":"50000"}. A person at the keyboard could do neither. It is the question-2 fault one level up (a disabled option is refused, a disabled field is not).

Suggested fix: model.disabled = el.matches(':disabled') || aria-disabled; the same for the radios of a group; treat readOnly / aria-readonly as not changeable (state 'fixed'); the driver refuses an entry into such a field for every caller.

### commit-R3-C7: After an accepted commit the first record's answer stands for the second when the click was not the step's commit, or the toast uses a word saysDone does not know ('added', 'placed', 'stored')

- Severity: major; demonstrated: True
- Where: lib/synforma/engine/runner.ts: met is reset only inside `if (ctx.commit)` and only when news.some(saysDone) or the address changed; lib/synforma/engine/ledger.ts DONE_RE

Evidence:

a1.ts J2: one step [fill DM {{req:r1}}, fill Title 'One', click 'Save and add another', fill Title 'Two', commit]; the form keeps Decision-maker and says 'Opportunity created'. asked [[Decision-maker]] once, two records saved with Tom; the second approval says Decision-maker=Tom [person], although nobody was asked for record two. J3, same with an emptied form: abandoned with 'Decision-maker (it no longer holds your answer)' about the next record's empty form (the round-2 finding records-R2-7 again). a1.ts J with both clicks flagged as commits: 'Opportunity created' asks twice (right); 'Opportunity O-1 added' and 'Record 1 stored' ask once and submit twice. a3.ts J4: 'Order 1 placed. Thank you.' likewise.

Suggested fix: Close the record after every click of class C or D that the application took, whichever action made it (the ledger entry with keptFormOpen false is there already). Do not rest it on the message's vocabulary: where it is not clear whether the form is a new record (a field was emptied, or the message is new and no field is invalid), ask about the judgment fields again for the next consequential click instead of letting the old answers stand.

### commit-R3-C8: Only five closed tabs are opened before the run says 'Synforma found no field for it'; a field behind the sixth is submitted with its default

- Severity: minor; demonstrated: True
- Where: lib/synforma/engine/runner.ts closedOpeners().slice(0, 5), used by lookBehind, reach and brokenAnswers

Evidence:

a1.ts S1: seven tabs, 'Decision-maker' (default Helen) on the seventh, plan [fill F0, commit], requirement r1. clicked Two, Three, Four, Five, Six, One, Create opportunity; approval: 'Requirement 1 ("A named decision-maker contact") needs your judgment and Synforma found no field for it. Approving means you have judged it.' It never looked at Seven and does not say so.

Suggested fix: No cap in lookBehind (each tab once), or, when the cap is reached, say which tabs were not opened and end the run as 'not yet reached'.

### commit-R3-C9: Judgment controls the snapshot cannot see or read: radios with opacity 0 under styled labels are submitted unasked; custom radio groups become one unanswerable question per choice

- Severity: major; demonstrated: True
- Where: lib/synforma/interaction/snapshot.ts isVisible (opacity 0 is invisible, also for an input inside a visible label); role=radio elements without an input name are separate fields, and isFormControl is false for them, so they have no options or value

Evidence:

forms2.js. Opacity: `<label><input type="radio" name="budget" value="Approved" style="opacity:0;position:absolute" checked>Approved</label>` in a fieldset 'Budget approval', requirements 1+2: completed, asked [[Decision-maker]], approval says 'Requirement 2 ... Synforma found no field for it', sent {"budget":"Approved"}. Custom radios (`<div role=radiogroup aria-label='Budget approval'><button role=radio aria-checked=...>`): the question holds 'Budget approval' twice with no options and no current value, so the dialog shows two text boxes; with an answer given the run ends 'the field did not take the value given' and never finishes.

Suggested fix: Treat an input with opacity 0 as visible when its label is rendered. Read a role=radiogroup as one field with the names of its radios as options and the aria-checked one as value, and choose by clicking. Until then list both under 'Not covered' in ENGINE.md, and do not say 'found no field'.

### commit-R3-C10: Reading an answer back clears what the run entered on the commit screen, and another answer with it

- Severity: minor; demonstrated: True
- Where: lib/synforma/engine/runner.ts readBack (Back, then Next) in brokenAnswers

Evidence:

a2.ts B1: a wizard whose commit screen is built anew on each visit. 'Delivery note'='Ring twice' is filled, then Back/Next to read the decision-maker; the approval shows 'Delivery note= [changed]' and the record is saved with an empty note. B2: with 'Funding stage' on the commit screen the person's answer is emptied by the run's own Back/Next, and the run ends 'Funding stage (it no longer holds your answer)'. It is safe, but the run undoes its own work, blames the application, and such a wizard can never be finished.

Suggested fix: After readBack compare the collected values of the screen with what they were and enter them again (a person's answer through enterAnswer, with its own value); or read the earlier screen's answers before leaving it forward, and go back only when a screen gives a reason.

### commit-R3-C11: A real first choice 'Pick up', 'Choose later' or 'Select plus' is taken for a placeholder: not offered, and refused as an answer

- Severity: minor; demonstrated: True
- Where: lib/synforma/engine/judgment.ts INSTRUCTION_RE / isPlaceholder (index 0, instruction word + up to three lower-case words)

Evidence:

a2.ts: offeredOptions({options:['Pick up','Courier','Freight']}) -> ['Courier','Freight']; ['Select plus','Basic'] -> ['Basic']; ['Choose later','Approve','Reject'] -> ['Approve','Reject']; usableAnswer('Pick up', ...) -> null. The next example of round-2 Q3.

Suggested fix: Use the application's own sign instead of words: an option is the placeholder when its value attribute is empty, or it is disabled/hidden. Carry that in the snapshot. Where nothing says so, offer it: one choice too many is the cheap mistake.

### commit-R3-C12: A disabled field that asks for a judgment in its own words and holds a value is submitted without a word

- Severity: minor; demonstrated: True
- Where: lib/synforma/engine/runner.ts openJudgment: m.state === 'fixed' && m.requirements.every(answered) is true for an empty list; ending() also hides 'fixed' fields

Evidence:

a1.ts X1: 'Budget approval' select, disabled, value 'Waived', no requirement asks for it, beside an answered Decision-maker: completed; the approval lists only Decision-maker, the record is saved with Budget approval=Waived, leftForYou is absent. The same field with an unanswered requirement stops the run.

Suggested fix: Require m.requirements.length > 0 for the exemption, or name the field and its value in the approval as set by the application and not changeable.

### commit-R3-C13: Rules of this lens that no unit spec holds

- Severity: minor; demonstrated: True
- Where: lib/synforma/engine/runner.ts, judgment.ts; verify/judgment.spec.ts, judgment-rules.spec.ts

Evidence:

86 one-line mutations in copies under /tmp (mut.py), each run against judgment, judgment-rules, trust, undo and decider specs (guard as well in the first pass). These survive: (1) lookAround: `f.inForm` removed; (2) lookAround: `f.required` removed; (3) askJudgment not called before a `press`; (4) a commit that leads to another address with an unclear message no longer resets the answers; (5) at a refused commit, waitingForPerson after askJudgment not checked; (6) the same check in the move-forward loop; (7) enterAnswer writes into a field that is disabled by then (`!live.disabled`); (8) readBack may use a Back/Next that is a commit (`!a.commit`; perform still gates it); (9) an unsure answer counts as settling the requirement of a 'fixed' field; (10) brokenAnswers keeps an old readElsewhere; (11) meet: a planned field that was not found stays although another field took its requirement; (12) a deferred judgment field marked 'missing' instead of 'later'; (13) refusal(): 'the run was stopped' right before the click; (14) ending(): 'fixed' fields listed in leftForYou; (15) closedOpeners includes tabs that are a judgment choice; (16) usableAnswer: an impossible date such as 2027-02-31 or 2027-99-99 in the right form. The disabledOptions of a radio group also survive the unit specs, but by reading, judgment-forms.spec.js checks them; I did not run that spec against a mutated build.

Suggested fix: One case each for 1 to 7, 9, 13, 15 and 16, or delete the clause where it is redundant (8, 12, 14).

### records-R3-1: Get It Done: after "Let me finish first" the approval shows an old value with a source, and another value is submitted

- Severity: major; demonstrated: True
- Where: components/employee/guide/use-get-it-done.ts openGetItDoneApproval; lib/synforma/engine/runner.ts asHeldNow ('if (!f || holds(f, e.value)) return e')

Evidence:

g.js, Chromium on the production build, real CRM v1 in /employee. Steps: Start, convert the lead, Get It Done, 'Let me finish first'. Then in the application: Back to Basics, `getByLabel('Opportunity name').fill('Ask Maria Lopez about her leave')`, choose the two judgment fields, Next to Review, close the acknowledgement ('I understand'), 'Reopen approval', Approve.
Dialog on Review: 'Opportunity name Acme Industrial — Expansion Already in the form'.
The Review screen behind it: 'Opportunity name Ask Maria Lopez about her leave'.
Saved record O-2006: 'Opportunity name Ask Maria Lopez about her leave'.
asHeldNow reads only fields on the current screen and silently keeps the old value when the field is gone, which is always so on a review screen. 'Let me finish first' invites exactly this path. It is the next example of records-R2-2.

Suggested fix: When the field is not on the screen, compare with what the review screen shows under the field's name (repeatsAnswer / shownFor already do this). If it shows something else, show that value. If nothing can be read, mark the row as not confirmed instead of keeping the old source. Add a browser check that edits a routine field between the two approvals.

### records-R3-2: Get It Done: what the person typed in a routine field is written into an event and an approval record, and shown as "Changed by the application"

- Severity: major; demonstrated: True
- Where: components/employee/guide/use-get-it-done.ts openGetItDoneApproval (record('approval_requested', { payload: payloadOf(entered) })); lib/synforma/engine/runner.ts asHeldNow (source 'changed'); components/trust/value-source.ts

Evidence:

Same script g.js, approval reopened while the edited screen is open. Dialog: 'Opportunity name Ask Maria Lopez about her leave Changed by the application'. Stored event: approval_requested {"Opportunity name":"Ask Maria Lopez about her leave","Amount":"48000",…}. One approval record holds the text as well. The person typed it; the application changed nothing.
This is new on this branch: at d06e8a8 the payload was g.payload, only what Synforma had entered itself. It breaks the house rule 'no typed text in telemetry', and the source shown is false.

Suggested fix: Give a value that differs from what Synforma entered a source that does not claim who did it, e.g. 'Changed since Synforma filled it'. Never put such a value in an event or a stored approval; record only that the field holds another value. Apply the same wording to approvalFields().

### records-R3-3: The export holds the person's answer when the judgment field is built from tabs or toggle buttons, and the filter forgets that answer after a reload

- Severity: major; demonstrated: True
- Where: lib/synforma/engine/runner.ts record() (targetName = planned.targetName ?? action.targetName, which is the chosen member); lib/synforma/store/export.ts exportedEntry (filters label and liveName, not action.targetName); lib/synforma/engine/judgment.ts decidedValues (needs e.after)

Evidence:

a.ts X1. Form: three tabs (or aria-pressed buttons) Requested / Approved / Allocated in region 'Budget status', plus the commit; requirement 2; the person answers 'Allocated'. The run completes and the approval says 'Budget status=Allocated<person>'. Then JSON.parse(exportJSON()).ledger, entry with decidedBy 'person': {"kind":"click","label":"Budget status ← requirement 2, a person's decision","targetName":"Allocated","targetRole":"tab"}. Same with role button.
After forgetValues() (what a reload does), addEvent with message 'Allocated is not allowed' is stored unchanged, because such an entry has no `after` and decidedValues learns nothing from it.
ENGINE.md and OPERATIONS.md say an exported file has no value of a person's decision.

Suggested fix: Record the field, not the member, as targetName for a choice, and store the previous and the chosen member as before and after. decidedValues and exportedEntry then work as for a select. Also filter action.targetName in exportedEntry.

### records-R3-4: Employee guide: what a person enters in a judgment field reaches stored events, signals and the export when the complaint comes on a later screen, when the field is a judgment by its own words, or in an address

- Severity: major; demonstrated: True
- Where: components/employee/use-guide-run.ts lines 217-221 (noteJudgmentValues only on validation_error, only for the screen shown then); lib/synforma/store/person-values.ts noteJudgmentValues (judgmentAnsweredBy only, not asksForJudgment); lib/synforma/engine/observer.ts (wrong_screen and outcome_verified store page.url as it is)

Evidence:

b.ts Y1: the real HumanObserver and the real store, hooks wired exactly as in use-guide-run.ts. The first screen holds the judgment field with the person's value; the second screen is the case.
(1) Decision-maker = Helen Marsh, next screen has alert 'Helen Marsh has no signing authority' → validation_error {"alerts":["Helen Marsh has no signing authority"]}, and signal.detail the same.
(2) No flagged requirement, field 'Approval reason' = 'Overrun on Project Falcon', same screen, alert quotes it → stored in the event and the signal.
(3) The person goes to /app/contacts?name=Helen+Marsh → wrong_screen {"url":"/app/contacts?name=Helen+Marsh"} and signal.detail the same address.
All three are in exportJSON() as well. In a wizard the server usually complains at the commit, where the field is no longer on the screen. Only the runner generalises addresses; the observer does not.

Suggested fix: Note the judgment fields on every page the observer reads (onPage already delivers it), not only when a complaint appears, and use the same test as the runner (judgmentAnsweredBy, asksForJudgment, the plan's judgment fills, choices built from tabs). Generalise addresses in the store's addEvent and addSignal, so that every writer is covered.

### records-R3-5: A required confirmation box is shown at approval as "Changed by the application" instead of "You make this statement by approving"

- Severity: major; demonstrated: True
- Where: lib/synforma/planner/heuristic.ts inferWorkflow (a required box becomes {{field:key}}, and the consent rule then skips it) and resolveValueFrom ({{field:}} returns 'Synforma' for a checkbox or switch); lib/synforma/engine/runner.ts collect / approvalFields (holds(f, 'Synforma') is false, so the source becomes 'changed')

Evidence:

c.ts Z1, real HeuristicPlanner and real runner. Form: required 'Amount', required boxes 'I confirm the terms' and 'Priority handling', required switch 'Express'. Plan: 'check I confirm the terms:={{field:checkbox:i-confirm-the-terms}}', and the same for the other two. Approval: ['I confirm the terms=true<changed>','Priority handling=true<changed>','Express=true<changed>','Amount=Confirmed<rule>']. Event sources: {"I confirm the terms":"changed",…}.
Synforma ticked all three. The person is told the application did, and is not told that approving makes the statement. Confirmation boxes are usually required in real forms. The five practice applications do not show it: where their confirmation box was planned (billing, data, ERP) it came out as 'statement'.

Suggested fix: resolveValueFrom returns 'true' for a checkbox or switch under {{field:}}, source 'rule'. In collect, compare a box by its checked state. Bind required first-person boxes with the consent rule. Add a check with required boxes through the real planner.

### records-R3-6: Get It Done says "Nothing was left for you" and commits although a flagged requirement has no field; the person is never told

- Severity: major; demonstrated: True
- Where: components/employee/guide/use-get-it-done.ts openGetItDoneApproval (summary and request without statements); lib/synforma/engine/runner.ts gate (for a run that is not a whole agent run the approval passed in policy.approved covers the click without the statement)

Evidence:

a.ts X6. Form 'Amount' plus commit, requirements [r1 'A named decision-maker contact', flagged], context amount written by the person. Routine run: completed, left [], its only note is 'Stopped before "Create opportunity"…'; neither r1 nor 'decision-maker' occurs in any event or in the result. Commit run with policy {steps:['s1'], approved: liveCommit(...), leave: []}: completed, 0 approval requests, saved {Amount:'5'}, r1 mentioned nowhere. openGetItDoneApproval builds its sentence from the left list alone, so it reads 'Nothing was left for you. Approving commits the record …' (read in the code; the dialog itself was not opened for this case).
The second-pass document, point G, wants such a requirement named in the approval request. ENGINE.md says the commit step of Get It Done says it; in the normal path it never asks, so it never says it.

Suggested fix: Return the unanswered judgment requirements in the result of the routine run and put them into the Get It Done request as statements, with the same text as the runner's. Say 'Nothing was left for you' only when that list is empty, too.

### records-R3-7: A button called like an accepted value ends every agent run with advice that cannot work, and Get It Done does not list it as left

- Severity: minor; demonstrated: True
- Where: lib/synforma/engine/runner.ts writeRefusal (met.push({ name: live.name, state: 'left', why: LEFT }) without a question and without the skippedJudgment note); components/demo/judgment-stop.tsx

Evidence:

b.ts Y3, agent run with requestJudgment wired. Plan: click 'Approved' (a plain button), fill 'Amount', commit; requirement 2. Two runs, both abandoned, 0 questions asked. Rendered note: 'Approved: needs your judgment, and you did not give Synforma a value (requirement 2) … or run again and answer the question.' Nobody was asked, and running again ends the same way.
a.ts X7, same form in routine scope: result.leftForYou is ['Approved: left for you'], but there is no skippedJudgment note. Get It Done builds its left list from those notes only, so the dialog says nothing was left.

Suggested fix: Give this case its own reason, e.g. 'choose it yourself in the application', so that the note does not offer a question. Emit the same note as leave(), or let Get It Done read result.leftForYou.

### records-R3-8: A value the rules made up in an assist is shown as "Already in the form" in the Get It Done approval

- Severity: minor; demonstrated: True
- Where: lib/synforma/planner/heuristic.ts resolveValueFrom ({{field:}} with a field value → 'application'); lib/synforma/engine/runner.ts collect (the earlier source is known only inside one run)

Evidence:

a.ts X2. First an assist of the step: ledger 'Cost code=Synforma by rule'. Then Get It Done over the same form: entered = ['Escalation owner=Tom Reyes — Procurement Analyst<rule>','Cost code=Synforma<application>']. The made-up text 'Synforma' is shown to the person as 'Already in the form'. This is the next example of records-R2-6, across two calls of one guided run.

Suggested fix: Pass what the guided run entered before (its ledger is already kept in ledgerRef) into the runner, so that a field that still holds Synforma's own value keeps its source.

### records-R3-9: The filter misses a one-word answer written with other capitals, and an address or key inside a sentence

- Severity: minor; demonstrated: True
- Where: lib/synforma/engine/judgment.ts PersonValues.replaced (`word` is case-sensitive; `caseless` holds only when the whole string is one key or address)

Evidence:

b.ts Y2, agent run and store: the person answers 'Allocated', the application says 'Budget already allocated elsewhere' → validation_error stored with that text in message and alerts.
c.ts Z6: answer 'reyes' typed in small letters, text 'Reyes has left the company' is unchanged.
a.ts X4: '/app/o/1?stage=allocated' is filtered, but '3 requirements verified on /app/o/1?stage=allocated' is not. finishRun writes such a sentence into the audit log.
ENGINE.md says a one-word value is matched with its capitals except in keys and addresses. OPERATIONS.md, which lists the limits for the reader, does not mention it, and the exception fails as soon as the address stands in a sentence. The second-pass document asks for every occurrence of three characters or more.

Suggested fix: Apply the caseless pattern to each token of a text that contains : / ? = & or %, not to the whole string. For text that is the application's own (alerts, signal details) match one-word values without regard to capitals; keep the stricter match for Synforma's own sentences. List what remains in OPERATIONS.md.

### records-R3-10: "Do this step for me" says it did the step although the application refused it

- Severity: minor; demonstrated: True
- Where: lib/synforma/engine/judgment.ts finished (looks only at consequential clicks); lib/synforma/engine/runner.ts, the branch for a refused click with nothing to repair

Evidence:

a.ts X8: step fills 'Zip' and clicks Next; the application stays on the form with the alert 'This customer is blocked'. Result: outcome 'completed', finished(result) true, the alert still on the screen. use-assist.ts then records 'Synforma did "…"' with outcome completed and the audit entry 'assist completed'. Get It Done records 'Synforma handled …' in the same way. The branch fixed this for a commit, not for a routine step.

Suggested fix: Let the runner report that the last click of a step was refused and nothing was repaired, and let finished() return false for it.

### records-R3-11: The end of a guided run repeats what was performed when the control's name holds the person's choice

- Severity: minor; demonstrated: True
- Where: lib/synforma/engine/judgment.ts endText (replace(submittedText(result.consequential), '') compares the filtered error with unfiltered names)

Evidence:

b.ts Y4: first commit 'Save deal for Tom Reyes' performed, run stops before the second. endText gives: '… "Save deal for [Decision-maker]" was already performed in this run. "Save deal for Tom Reyes" was already performed in this run.' One action reads like two.

Suggested fix: Return the reason and the sentence about what was performed as two fields of the result instead of cutting one out of the other.

### records-R3-12: The filter rewrites step titles and labels that only share a word with an answer, for every later run of the program

- Severity: minor; demonstrated: True
- Where: lib/synforma/engine/judgment.ts PersonValues.in (SENTENCES includes 'title' and 'message'; labels are treated as the application's text); lib/synforma/store/person-values.ts (one filter per program, kept across runs)

Evidence:

b.ts Y6: after the answer 'Qualification' for 'Stage', a step_entered event is stored as {"title":"[Stage]"} with message '[Stage]', and 'Requirement 2 ("Qualification notes recorded")' becomes 'Requirement 2 ("[Stage] notes recorded")'. 'Qualification' is a real step title of the CRM plan.
c.ts Z5: after 'Approved', a later simulated run stores the title '[Funding stage] vendors' and the label '[Funding stage] by'.
a.ts X4b: 'Budget status confirmed (Approved or Allocated)' is stored as '([Status] or Allocated)'. Because the requirement's text is stored elsewhere in full, the gap shows what the person answered.

Suggested fix: Do not filter text the program already stored before the answer: step titles, requirement texts, outcome labels. Put the known texts of the program into the filter as exceptions.

### records-R3-13: A Get It Done approval is not bound to the values it showed

- Severity: minor; demonstrated: True
- Where: lib/synforma/engine/runner.ts gate / changedSince (ctx.shown is set only by the runner's own request); components/employee/guide/use-get-it-done.ts commitNow passes the control alone

Evidence:

a.ts X10: liveCommit taken while Amount is '5', then the form holds '5000', then the commit run with policy.approved and leave []: completed, 0 further requests, saved {Amount:'5000'}. ENGINE.md says 'An approval counts for the values it showed: where the form holds something else by the time of the click … the request is shown again'. That holds for the runner's own request (c.ts Z11: asked a second time), not for this one.

Suggested fix: Pass the values that were shown together with the approved control, and let the gate compare them as it does for its own request.

### records-R3-14: Thirteen rules of this lens can be broken with the unit specs I ran still passing, and two of the guide's rules have no check I could find anywhere

- Severity: minor; demonstrated: True
- Where: verify/judgment.spec.ts, verify/judgment-rules.spec.ts, verify/trust.spec.ts, verify/undo.spec.ts, verify/demo-judgment.spec.js, verify/employee-guide.spec.js

Evidence:

mut.py broke one rule at a time in a private copy and ran the judgment, judgment-rules, undo and text specs; the survivors that have no caller in a component ran again with trust added. These survive both times:
1 BY_FIELD in PersonValues.in: a field named with one small word, e.g. 'state', in a payload.
2 Curly quotes in sentence().
3 storedApproval filters key, name and label of other fields.
4 storedApproval filters the payload keys of other fields.
5 addSignal filters evidence.
6 addAudit filters action.
7 importJSON forgets the old filter.
8 resetAll forgets the old filter.
9 decidedKeys uses the live name of a decided entry.
10 noteJudgmentValues skips a placeholder.
11 see(): text a person types in a field that was left is kept out of events.
12 approvalCovers compares the address.
13 approvalCovers compares the class.
Rules in the callers that no unit spec catches, and for which I found no browser check by reading the specs: use-guide-run.ts calls noteJudgmentValues; use-get-it-done.ts shows asHeldNow (no spec edits a routine field and reopens the approval, which is why R3-1 and R3-2 passed); the values passed by use-assist.ts and use-get-it-done.ts; `leave` in the commit step. I did not run the browser specs against broken copies, because that needs a build. 46 of the other rules I broke were caught by a unit check.

Suggested fix: Add a case for each of the thirteen, and one browser case in employee-guide.spec.js: Get It Done, 'Let me finish first', edit a routine field, reopen on that screen and again on Review, then read the dialog, the stored events and the saved record.

## Rules they found no check for

- No spec has a flagged requirement whose 'clear' field is the wrong one (shares the judgment word) next to the real field under another name. Every S3 case has either no clear field or the right one.
- No spec has the second example of round 1's INV-2 ('Manager approval recorded with the approver and the approval date'), which is why its return was not noticed. The checks use 'Economic buyer' and 'Champion', which the lexicon treats as synonyms.
- The check named 'its name, its group or its help text [S1]' covers only names on the GENERIC_RE list with a region set by hand. No spec puts a select or a text field in a fieldset in a real document, where the snapshot has no group for it.
- No spec has a judgment field that the updated interface shows on an earlier screen than the plan. With a single flag the billing v2 run fails, but targets.spec runs default objectives only.
- No spec flags one requirement at a time on the five applications; the needless questions on ERP v2 and the workspace v2 are visible only that way.
- No check says which inflected forms of the judgment words are flagged, so the dead alternative 'judg' went unnoticed.
- The approval's source for a ticked box that no requirement asks for is not checked.
- S3 in z-judgment-repair.md says the rule holds while the requirement is OPEN (no person's value yet). The code applies it only while the requirement has NO CLEAR FIELD, and ENGINE.md describes the code. The documents should say which is meant: with the repair document's wording, fields filled before the answer would also have to wait.
- ENGINE.md 'Not covered' discloses 'Approved by' beside a correct 'Decision-maker', but not that the clear field can be wrong, nor that a field's group is read only for some names.
- The documents speak of every judgment field 'met so far' and never say when a screen counts as met. They need the sentence: every screen of the form the run was on, before it leaves it and however it leaves it (R3-C1, R3-C2).
- A judgment field behind a tab the run never opens is not noted when all flagged requirements have a field: lookBehind runs only for a requirement without one. ENGINE.md does not list this under 'Not covered'.
- The repair document allows the review screen only 'when it is unambiguous, otherwise not confirmed'. Whether a contradicting review screen may be overruled by the field one step back is not decided (R3-C4).
- 'After an accepted commit' is defined by the message's words. Nothing says what holds for a consequential click that is not the step's commit, such as 'Save and add another' (R3-C7).
- With approvals turned off, a first-person box ('I confirm this spend was reviewed') is ticked and submitted although nobody approves and so nobody makes the statement (a1.ts O1). The document covers this only for a requirement without a field.
- A whole-workflow run with actor 'human' asks about the judgment fields, and after 'I will enter it myself' asks for approval of the commit with the fields empty and unnamed (a2.ts 'A human'). That follows the letter of the rule (agents only). No caller in the product starts such a run today; the approval should still name the fields that were left.
- needsJudgment reads whole words, so the entries 'judg' and 'assess' never match 'judgment' or 'assessment', and 'approver', 'approved' and 'reviewed' are not in the list. This is from reading the pattern and belongs to the vocabulary task, but point S1 now rests on this list.
- holds() reads dates with new Date(text): '3 March 2027 (cancelled)' and 'Not before 3 March 2027' count as 2027-03-03 (a2.ts). No document says which writings of a date count.
- The second-pass document does not say what a routine value the person typed over counts as: whose it is, how the approval shows it, and that it may not enter an event. R3-2 comes from that gap.
- It does not say whether an approval given outside the runner (Get It Done) is bound to the values it showed, or only to the control.
- It asks for every occurrence of a value of three characters or more to be replaced; ENGINE.md narrows that to the same capitals for one-word values. One of the two has to give way, and the list of limits in OPERATIONS.md should say which.
- It does not say whether what a person enters by hand in a guided run is 'what a person decided' from the moment it is typed, or only once a run or a complaint touches it. The code does the second.
- A disabled field that is a judgment only by its own words, e.g. 'Funding stage' = Approved without a flagged requirement, is neither asked about nor named in the approval (c.ts Z9). ENGINE.md covers a disabled field only for a flagged requirement.
- An answer the application shows in another form ('48.000,00 €' for 48000, '05/03/2027' for 2027-03-05) ends the run as 'the field did not take the value given' (c.ts Z3). It is the safe side, but the sentence is not true, and the documents mention only review screens that do not repeat an answer.
- After 'Let me finish first' on the CRM, going back and forward brings the acknowledgement dialog up again, and the prepared commit then ends with 'Could not find an element for "Create opportunity"'. By reading, the prepared actions start at the commit, as on the base. No document says what the person should do there.
- No document says that a person's choice made through a tab or a toggle button cannot be put back by Undo.
