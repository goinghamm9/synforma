# Planning ensemble core: review round 1

Three reviewers read the core at commit `0f0c4d3` against its brief: one compared it with the brief's rules, one looked
for ways to make it unsafe, one checked what its report says. Every finding below was demonstrated by running code. The
ids are the reviewers' own; findings that share a cause are listed separately.

## Findings

**rules-1, critical. One model at confidence 0.5 moves a requirement onto or off the commit step.**
Screen s1 has Shelf and Item code, then Next; screen s2 has Memo, then Create order (commit). Requirements "Shelf" and
"Territory code". One model maps "Territory code" to Memo at 0.5. The rules fill it on the assist step; the ensemble fills
it on the commit step, which acts. 136 of 1500 generated plans had another commit step than the rules' without a ruling.

**rules-2, critical. A model's wording of the target behaviour creates a destructive commit step.**
Objective "I want staff to tidy the order. 1. Item code"; the page's only commit button is "Remove line 1". A model words
the target behaviour "Remove old lines from the order". The rules' parse gives no commit step, the merged one commits with
"Remove line 1".

**rules-3, major. "None of these, I do this myself" has no effect on the commit step.**
One page with Price, Memo and Create order. The rules say Price, a model says Memo, the ruling is null. The plan still
fills Price on the commit step, while the item is `ruled` and the ruling is listed as applied. The same happens to a
requirement that only the decision model flags.

**rules-4, major. A ruling is lost to one model's weak answer about another requirement.**
Forms /a [Memo, Create] and /b [Carrier, Shelf, Create]; the rules place neither "zzz" nor "qqq". A ruling puts "zzz" on
/b. One model maps "qqq" to /a at 0.5: the plan goes to /a and the ruling is given up, with the note "the plan could not
place it there".

**rules-5, major. Two requirements of a later model vanish into one of the first model's.**
Objective "I want reps to open a deal for every inbound lead." (the rules find no list). Model 1 lists "Date", model 2
"Order date" and "Delivery date". Only "Date" is left, and nothing says so.

**rules-6, major. Two options of one dispute have the same words.**
A screen "Addresses" with City under Billing and City under Shipping; two models disagree. Both options read "City on
Addresses".

**rules-7, minor. A model's reading is refused whenever the objective has more than 60 requirements.**
61 numbered lines; the model repeats the rules' list exactly and flags r1. Result: "answer did not match the schema", and
the flag is lost.

**rules-8, minor. A member's answer fills one field for two requirements.**
Form [Item code, Shelf], requirements "Shelf" and "qqq". One model maps "qqq" to Shelf at 0.5. The step fills Shelf
twice, the second value over the first, and no item says so.

**safety-1, critical. One model's object hint makes another form win.**
Objective "I want clerks to finish the form. 1. Budget owner". Forms /invoices/new and /returns/new both have Budget
owner. One model answers objectHints ["return"]: the judgment requirement moves to /returns/new and "Submit return"
commits instead of "Create invoice". No item names the hint.

**safety-2, critical. One model's target behaviour turns "Delete order" into the commit step.**
Objective "I want reps to log an order note. 1. Order note"; buttons Delete order (commit) and Back. A model's target
behaviour "Log an order note without having to cancel anything" raises the step from assist to act and commits.

**safety-3, major. A null ruling or a judgment flag has no effect on a requirement the commit step fills.**
Practice application "assistant", r5 "A reviewer assigned", ruled null: the commit step still fills Reviewer. A flag of
0.99 from the decision model is lost in the same way, and the caller is not told.

**safety-4, major. A single member moves a requirement from a reviewed step onto the commit step.**
s1 "Batch label" and Next, s2 "Gross tonnage" and Create order. Requirement "Quantity and batch size of freight". One
model maps it to Gross tonnage at 0.9: its filling goes from assist to act. Five generated plans moved a requirement onto
a less careful step that is not the commit step.

**safety-5, major. A large mapping reply blocks the planner past its deadline and can end the process.**
`{"stepModes":[],"mappings":[{},{},...]}` with 1,000,000 empty entries takes 6.9 s and 3.9 GB; with 5,000,000 Node runs
out of memory.

**safety-6, major. A hint frees a choice field and the plan enters a literal taken from a judgment requirement.**
s1 has Money band [Unknown, Approved] and Ledger. r1 is the judgment "Budget status confirmed (Approved)", r2 "Quantity
and band size of freight" sits weakly on Money band. One model maps r2 to Ledger: the plan now enters "Approved" in Money
band, and no item says so.

**safety-7, minor. About 14 seconds of computation for the worst accepted objective.**
1,900 lines "- x0" ... "- x9" and five models that answer 60 requirements of 18 words each.

**safety-8, minor. Jobs running at the same time together exceed the time budget.**
`maxWallClockMs` 100, a call that never settles, one parseObjective and two inferWorkflow started together: 300 ms are
counted against a limit of 100.

**safety-9, minor. Exceptions from the caller's own hooks escape.**
An `onWait` that throws rejects the job. A clock that throws, or an abort listener that throws, does so too.

**honesty-1, major. A null ruling for a field on the commit step is reported as applied, and nothing reflects it.**
Signature stands on the screen with Create order; the ruling for it is null. `rulingsApplied` lists it, the steps are the
rules' own, and the caller's parse is unchanged. Same cause as rules-3 and safety-3.

**honesty-2, major. A model's object hint changes the form and the button with no item, and the rules get the credit.**
"Do the thing. It must have a shelf. It must have a warehouse." with an order form and a return form. A model answers
objectHints ["return"], title "Refund every customer", population "Pilots", confidence 0.99. No item mentions any of
them, and `kindFor("mapFields")` is "heuristic".

**honesty-3, major. A ruling the plan could not follow is in no list.**
Two City fields, a ruling for the second. The plan fills the first. The ruling is neither applied nor ignored, and the
dispute is gone.

**honesty-4, major. Two options of one dispute have exactly the same words.** Same input and cause as rules-6.

**honesty-5, minor. A mode item credits the rules with a mode they did not give.**
The decision model flags "Item code", a model proposes guide. The rules' own plan says assist; the item says the rules
answered guide, outcome `agreed`.

**honesty-6, minor. A long answer that matches the schema is reported as not matching it.** Same input and cause as
rules-7.

**honesty-7, minor. A model's second constraint that resembles its first disappears.**
"Please keep margins private from the customer and keep prices private from the customer." A model lists both halves; only
the margins line is in the result and in the table.

**honesty-8, minor. Requirements that only models proposed have no proposer in the report.**
"Handle returns well": model A lists Shelf, model B Receipt number. Both judgment items are silent and empty.

**honesty-9, minor. The decision model is reported as answered when its mapping question got no answer.**
`chooseMapping` returns null with `lastError` "down", `assessJudgment` answers. Status "answered", no reason.

**honesty-10, minor. The call record and the latency repeat whatever the reply's meta claims.**
Member model:grok; meta says provider claude, model "https://10.0.0.8:8080/v1 sk-secret", latency 9e9 ms. The record
repeats all of it.

**honesty-11, minor. A member that answered at once is reported as late when reading another reply takes past the
deadline.** An injected clock that moves 2 s while model A's reply is read; both members end with "no answer in time".

**honesty-12, minor. One item id is in `rulingsApplied` and `rulingsIgnored` at once.**
Two rulings for mapping:r1, the newer one fits, the older one was made on other positions.

## Rules no spec held

Each was broken on purpose in a private copy and both specs still passed.

- The commit step's actions and requirement ids are the rules'.
- The rules' answer counts at exactly 0.5.
- `rules:names` reads the requirement's text when there is no field hint.
- Two constraints at a similarity of exactly 0.6 are the same; a constraint joins the one it is most like.
- A later model's requirement aligns at exactly 0.6.
- The ceiling is the step with the same screen and the same index, not the same index alone.
- The graph's step nodes show a judgment flag that only the ceiling restored.
- `rules:options` ignores differences in spaces, not only in case.
- A reply that settles after the deadline by the clock, before the timer fires, is late.
- The guard that compares the commit control of the two plans (perhaps redundant).
- `gather` ignores what settles after it has returned (harmless by reading).
- The ensemble end to end, parse and then plan, against the rules' own parse and plan.
- What the commit step fills after a null ruling or a flag.
- Literal fills against the rules' plan.
- A mapping reply with very many entries.
- A decision model that gives flags but no mapping is not "failed"; its latency is in its entry.
- The waited time of a job is the longer of the models' and the decision model's wait, not the sum.
- Which provider a call record names.
- The subject of a constraint item is the wording in force.
- A constraint the rules list twice, and a mode one member proposes twice, give one entry.
- Every difference in title, population, hints or confidence has an item.
- Not covered because the case is missing: a null ruling on a one-page form, a ruling against a member's hint on another
  form, two later requirements like one entry, labels of a dispute between equal names.
- Choices on which the brief is silent: tokens before time as the drop reason, which of two rulings of one time counts, a
  position listed twice in `among`, the order of equally similar pairs, the context given to the decision model, and a
  decision model that is unavailable for only some questions.

## Found sound

- Against a second, literal model of the brief (1500 mapping cases run twice, 3000 to 6000 objectives, the five recorded
  applications): who says what, positions, the counted flag, outcomes, disputes and their options were identical in every
  case. Steps, mode items, the ceiling and the rationale were identical wherever no extra guard had acted.
- No step rose above the rules' step with the same screen and index, and no judgment flag of the rules was lost. No
  disputed requirement moved (4,053 disputes), no placed judgment requirement moved without a ruling. All of this is
  measured against the rules' plan of the same parse.
- Calls and decision models that never settle, late replies, clocks that jump or stand still, budgets of zero, hostile
  values and hostile decision models end as that member's failure.
- The order in which replies arrive changes nothing (300 runs with three models).
- Copies are copies, call records are one per call, and no foreign text reached the report.
- Large well-formed input: 200 fields and 60 requirements with five models take 2.1 s on this shared machine.
- Of 48 rules broken on purpose by two reviewers, 38 were caught by the two specs.
- The five recorded applications, without models: one dispute (crm r2), no difference to the rules' plans.

## What became of them

The brief was amended after this round, and the code follows the amended text. Every finding above was fixed at its
cause; the checks in `verify/ensemble.spec.ts` carry the reviewers' ids and fail on the code of `0f0c4d3`.

- A model's object hints, entry hints, target behaviour and confidence no longer enter the parse (rules-2, safety-1,
  safety-2, honesty-2). What a model said about them is in `reading` items.
- Rulings, then hints, are tried one at a time against one ordered list of rules in `lib/synforma/ensemble/apply.ts`
  (rules-1, rules-4, rules-8, safety-4, safety-6).
- `report.judgment` lists every judgment requirement, and an item says when the commit step fills it (rules-3, safety-3,
  honesty-1). `rulingsUnmet` lists a ruling the plan could not follow, and its dispute stays open (honesty-3).
- The rules without a check, listed above, now have one. Two are left as they were: the early return in `gather`, which
  changes nothing that can be seen, and which objective the decision model gets as context. The comparison of the commit
  control became part of the rule on where the plan ends.
