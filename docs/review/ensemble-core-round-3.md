# Planning ensemble core: review round 3

Three reviewers read the core at commit `5b87712` against its amended brief: one compared it with the brief's rules, one
looked for ways to make it unsafe, one checked what its report says. Every finding below was demonstrated by running
code. The ids are the reviewers' own; findings that share a cause are listed separately. Times were measured on a shared
machine and are rough.

## Findings

**rules-r3-1, critical. A hint onto a field behind a switch turns the switch on, also when it holds a judgment requirement.**
Recorded application `data`. List "1. A table name in snake_case 2. Approve row level security 3. zzz qqq". Policy name is
revealed by the switch Row level security. One model maps r3 to Policy name at 0.5. The plan checks the switch for r2 (a
judgment requirement) and then again with the fixed value "true" for r3. The item is single, applied, no note. Without a
judgment requirement: Item code, switch Public link, Link note behind it; a hint of r2 to Link note adds "check Public
link=true", which the rules never do.

**rules-r3-2, major. A field is read only as its first state shows it.**
Route /a/o: on s1 "Delivery zone code" offers only "Choose", on s2 the same key offers North, South, West. r1 accepts
North. The rules' answer is scored on the first state's field and does not count, `rules:options` finds nothing, and one
model at 0.5 moves r1 to Notes without a dispute. With Depot [North, East] on s1 as well, `rules:options` counts Depot
although two positions offer North.

**rules-r3-3, minor. Two rulings that hold only together stay unmet when the first is stopped by rule 7 instead of rule 4.**
Item code, Warehouse, Carrier, Notes, Paint [Crimson, Cobalt]. r1 "Crimson paint" is ruled to Notes, r2 "Warehouse" to
Paint. Alone, r1 leaves Paint free and the rules enter Crimson there; r2 finds Paint held. Together both hold.

**rules-r3-4, minor. One ruling that cannot hold keeps a good swap from being followed.**
Item code, Warehouse. Rulings r1 to Warehouse, r2 to Item code, r3 to Warehouse. All three unmet. The same with r3 and r4
both ruled onto Notes next to the swap.

**rules-r3-5, minor. A member's hint can take the field a person ruled for another requirement, while the ruling stays unmet.**
r1 "Item code" ruled to Main warehouse, which holds the weakly placed r2. Models map r2 to Notes and r3 to Main warehouse.
The ruling is unmet, r2 moves, r3 takes the field at 0.5. Without r3 the field is empty and the note still says it holds
another requirement.

**safety-r3-1, critical. One field is written for two requirements when the rules had entered an option for the second in another row, or on another screen, of the same position.**
Item code, Paint [Crimson, Cobalt], Paint (line 2) [Crimson, Cobalt]. "1. Item code 2. Paint, needs approval 3. Something
in Cobalt". The rules enter r2 in Paint and Cobalt in line 2. One model maps r3 to Paint at 0.5: Paint is filled for r2
and again for r3. No note, no dispute. The same on two wizard screens with one field key, and after a ruling on the commit
step.

**safety-r3-2, critical. A hint onto a field behind a switch turns the switch on.**
The same as rules-r3-1, on `data` with "3. Row level security, after approval by the security team": the switch is set
with the fixed value before the person decides, and the runner leaves only `{{req:...}}` entries of a judgment requirement
to the person. On the commit step a ruling for the field behind a switch does it too.

**safety-r3-3, major. Accepted values in a model's requirements block the process for up to a minute after the wait.**
An objective without a list. Each model returns 60 requirements with 333 accepted values of three letters and then maps
each to a field. CRM with 5 models: 7.5 s (the rules' own plan: 0.28 s). A form with five lists of 250 countries: 11 s
with one model, 57 s with five.

**safety-r3-4, major. A judgment flag lands on the wrong requirement when a model numbers its own list.**
"1. Item code 2. Delivery note 3. Warehouse". A model returns r1 "An order is created", r2 "Item code" (judgment), r3
"Delivery note", r4 "Warehouse". Delivery note is flagged and Item code is not. The same with a reordered list numbered in
its own order. The request never holds the rules' ids, and the prompt asks for r1, r2, ... in order of appearance.

**safety-r3-5, major. One model's hint ticks an attestation box or fills a field that asks for a judgment.**
A checkbox "Goods certified safe for transport", or a text field "Budget approval", on a screen that is not the commit
step. One model maps r2 "zzz qqq" to it at 0.5: assist, filled, no flag, no dispute.

**safety-r3-6, minor. One ruling that cannot hold leaves a good swap unmet.**
Warehouse, Carrier, Supplier with r1, r2, r3 on them. The swap of r1 and r2 holds; with a ruling for r4 onto Supplier,
which r3 holds, all three are unmet. The same as rules-r3-4.

**honesty-r3-1, critical. A model that numbers its own list has its judgment flags credited to other requirements, or lost.**
"I want buyers to create an order. 1. Item code 2. Warehouse 3. Carrier". The model returns r1 "Create an order", r2 to r4
the three, judgment on Carrier. No flag holds, and Carrier is filled on an assist step. On all five recorded applications
one extra first line moves every flag. The same as safety-r3-4.

**honesty-r3-2, major. After the joint retry fails, a ruling stays unmet because "the field already holds another requirement" although it is empty.**
r1 to Warehouse, r2 to Notes, r3 to Carrier (held by r4). r2 is kept, so Warehouse is free; the retry tries r1 and r3
together and fails. Warehouse stays empty and r1 unmet. A model's hint of r5 to Warehouse is then kept.

**honesty-r3-3, major. A requirement that moves loses the date the rules entered with it, and no item says so.**
Site visit, Site visit date, Remarks. r1 "visit zzz" within 14 days is in Site visit, its date in Site visit date. One
model maps r1 to Remarks at 0.5: the date is entered nowhere, and the item has no note.

**honesty-r3-4, minor. After the caller edits the parse, items still say that the old title, constraint or expectation is in force.**
The caller sets a title of its own, no constraints, or another field hint. `wording:title`, `constraint:1` and the
expectation item still show the old value as applied.

**honesty-r3-5, minor. A report taken while a second mapping job waits mixes two objectives.**
parse(a), parse(b), map(b), map(a) with an open call: the report has `judgment` and mapping items of b beside the
objective items of a. A mapping job that throws would leave it so.

**honesty-r3-6, minor. The record still keeps host names, and keys for models with a one-letter family name, as the reported model.**
`claude.internal.example.com` for claude-opus-5, `gw/gpt.corp.example.com` for gpt-5, `ghp_9o3xKq81LmZ2tVwR7` and
`hf_8o1abcdefghij` for o3, `AKIA7O2QWERTYUIOP12` for o4-mini. The keys are made up.

**honesty-r3-7, minor. A mode item can report a mode in force that none of its answers gives, without a note.**
r3 "zzz qqq" is mapped to Notes by a model that proposes act for that screen. Rules act, model act, applied assist: the
step is assist because a requirement is filled there now.

**honesty-r3-8, minor. A dispute offers positions that no ruling can reach, and nothing marks them.**
(a) r2 names the option Crimson and is placed on that choice; a model maps it to Signature on the commit step. The dispute
offers Signature, and a ruling for it ends unmet under rule 7. (b) Of two fields with one name the plan may always take
the other one.

## Earlier repairs that did not hold

- rules-10, safety-r2-1, honesty-1, honesty-2 (one requirement a field): hold for dates and options, not for a switch
  turned on to reach a field (rules-r3-1), nor for another row or screen of a position (safety-r3-1). A date that is no
  longer entered is mentioned nowhere (honesty-r3-3).
- safety-r2-3 (planning again for every hint): at most thirty plans, but one plan can still be slow (safety-r3-3).
- rules-9, safety-r2-4, honesty-3 (a list in another order): hold when ids and texts travel together, not when the model
  numbers its own list (safety-r3-4, honesty-r3-1).
- honesty-7 (the report is about the objective that is mapped): not for an edited title, constraint or expectation
  (honesty-r3-4), nor while the job waits (honesty-r3-5).
- honesty-8 (reported model names): not for host names with the family name in them, nor for o3 and o4-mini (honesty-r3-6).

## Rules that no spec held

- A hint given up under rule 6 becomes a dispute, not only one under rule 5.
- The order of the rules: 1 before 2, 4 before 5, and 7 after 4, 5 and 6.
- Rule 6 is measured against the plan of reference, not against the plan before.
- Rule 4 for an option named by a requirement that an earlier ruling moved: only what is added now may leave its field.
- The note "lowered by a judgment flag" also when a member proposes the mode the flag already gave.
- The same field key with other options on a later state; a field behind a switch.
- One requirement a field, where both requirements are at the position in the plan of reference but in different rows or
  on different screens.
- A timed check with many accepted values or long option lists and a hint for each requirement.
- A model that numbers its own list, with an extra first line or in its own order.
- A requirement placed on an attestation box or on a field whose name the rules call a judgment.
- The date note appears only when the date's field changed.
- `kindFor("parseObjective")` after mapping an objective read earlier.
- A changed parse is traced to the newest of several readings that share as many requirements.
- The planner keeps its own copy of the parse it handed out.
- "Already holds another requirement" is true of the final plan, and a hint cannot take a field that an unmet ruling asks for.

## Found sound

- The mapping job against a second implementation of the brief, about 77,000 generated runs, half of them with rulings,
  and 1,200 runs on the five recorded applications: the only difference was rules-r3-2. The objective job over 8,000
  objectives: none, apart from the items for unlisted lines and expectations, which were not compared.
- An independent oracle over 80,000 generated applications in up to three rounds of rulings found nothing but safety-r3-1
  and safety-r3-2: no step automated more, no other end, no changed commit step without a ruling, no lost flag, nothing
  moved in a dispute, every ruling in exactly one list, nothing thrown.
- Object hints, entry hints, target behaviour and confidence of a model never entered the parse.
- The seven rules in order; rulings before hints; the retry of rulings together for swaps, rings, chains, rows and dates;
  the limit of thirty plans with 400 hints.
- 9,000 generated runs: every "applied" is where the plan has the requirement, disputes and items agree, no two options of
  a dispute share a label. The order of replies changes nothing.
- No member's words reached another member's request or the decision model. Extra keys, rationales and foreign error texts
  are in neither report nor records. What the planner hands out are copies.
- Without models, parse and steps equal the rules' own on all five recorded applications; one dispute (crm, r2).
- Breaking one line at a time: the specs caught 23 of 24 breaks in one reviewer's set, and the last changes nothing that
  can be seen.
