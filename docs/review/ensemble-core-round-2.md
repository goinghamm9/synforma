# Planning ensemble core: review round 2

Three reviewers read the core at commit `105475b` against its amended brief: one compared it with the brief's rules, one
looked for ways to make it unsafe, one checked what its report says. Every finding below was demonstrated by running
code. The ids are the reviewers' own; findings that share a cause are listed separately. Times were measured on a shared
machine and are rough.

## Findings

**rules-9, critical. A flag lands on the wrong requirement when a model answers the rules' list in another order.**
List "1. Item code 2. Delivery note 3. Warehouse". A model returns the three in reverse order, ids and texts kept, with
judgment on r1 only. The result flags r3. Also with ids of its own and the same texts. On four of the five recorded
applications r5 is flagged instead of r1. A model that keeps every id, rewords the texts and adds an entry loses its flags
altogether. A check in `verify/ensemble.spec.ts` ("whatever the order of the list") held the wrong behaviour.

**rules-10, major. A ruling or a hint leaves one field with two requirements through the companion date.**
CRM, default objective. r5 "A next step scheduled within 14 days" fills Next step and, as its companion, Next step date
with `{{req:r5:date}}`. A model maps r1 to Next step date and a person rules for it: the ruling is listed as applied, and
the plan fills the field for r1 and then for r5's date. Without a person: a screen with Supplier, Site visit and Site
visit date, r1 "Inspection" within 30 days, r2 "Site visit date" (a judgment). A model maps r1 to Site visit at 0.5: the
date of r1 goes into the field that holds r2, and no item says so.

**rules-11, major. Fields that differ by region lose the region in their labels when a third one shares a region.**
Screen Goods with City under Billing, City under Shipping, City under Shipping. Labels: "City on Goods", "City on Goods
(2)", "City on Goods (3)". The brief says "City (Billing) on Goods".

**rules-12, minor. With an empty plan of reference the note is often the wrong one.**
The rules place nothing and `rules:names` alone names Supplier. The note says "the plan could not place it there"; the
brief gives the note of rule 2. 83 hints and 24 rulings in 3,300 generated inputs. The plan stayed empty in all of them.

**rules-13, minor. A model that gives no object hints where the rules have some leaves no reading item.**
Objective "I want buyers to create an order" (rules: `["order"]`), a model returns `[]`. No `reading:objectHints`.

**safety-r2-1, critical. One model's hint makes a judgment field be filled with another requirement's date.**
CRM, "1. The next step date confirmed with the buyer 2. An agreed callback within 14 days". One model maps r2 to Next step
at 0.5. The plan enters r2's date into Next step date, which holds the judgment requirement r1. No dispute, no note. The
other direction too: a hint onto a date field that already takes `{{req:r1:date}}`. Rulings have the same hole.

**safety-r2-2, critical. Two accepted answers full of abbreviations block the process for about 50 seconds.**
An objective without a list. Each of two models returns 60 requirements of about 1,050 characters of random three-letter
capital words. One model: 34 ms. Two: 47.8 s. As policy constraints: 53.2 s. Five models: not finished after 7 minutes. It
runs after the wait is over, so no deadline stops it.

**safety-r2-3, major. The mapping job plans again for every hint.**
CRM, an objective of "- q0", "- q1", ... and one model that maps every one to a field of the form. 60 lines: 0.6 s; 240:
9 s; 400: 23.5 s; 1,333: 215 s, where the rules' own plan takes 184 ms. The process is frozen meanwhile.

**safety-r2-4, major. A flag lands on the wrong requirement when the list is in another order.**
"Create an order. 1. Item code 2. Warehouse 3. Carrier name". A model returns them in reverse and flags r3: r1 is flagged
and r3 is not. The same as rules-9.

**safety-r2-5, minor. Probabilities that are text are counted as the decision model's answers.**
`chooseMapping` returns `{ key: "misc", probability: "0.95" }`: counted, placed, and the report holds the confidence as a
text.

**honesty-1, critical. A kept mapping writes the requirement's date into a field that holds another requirement.**
CRM, "1. Budget status (confirmed or estimated) 2. Next step date approved by the manager 3. Reference arranged within 14
days". A model maps r3 to Next step: Next step date is filled for r2 and then for r3, and both items say "single,
applied" without a note. The same on the commit step after a ruling. The same cause as rules-10 and safety-r2-1.

**honesty-2, major. A mapping onto a choice field removes the option the rules entered there for another requirement.**
Screen with Item code and Paint (Crimson, Cobalt), then one with Warehouse. r2 "Warehouse holding Crimson stock", r3 "zzz
qqq". A model maps r3 to Paint at 0.5: the rules' Crimson is gone, and no item says so. A ruling does the same on the
commit step.

**honesty-3, major. A judgment flag is credited to the wrong requirement when the list is in another order.**
"1. Cargo weight noted 2. Territory code noted", returned in reverse with the flag on r2: the report flags r1. The same as
rules-9.

**honesty-4, major. A field hint and an accepted value from one model's own list decide the plan, and the report does not show them.**
"Please sort the goods out." (no list). Model A lists "A comment for the driver" with the field hint Paint and the accepted
value Cobalt, model B the same text with the hint Notes. The plan fills Paint with Cobalt. The items show the text only,
and credit the field to three rule readers.

**honesty-5, major. The decision model is "no answer in time" because reading a model's reply took long.**
Call deadline 100 ms on an injected clock. Model A answers at once and reading its reply moves the clock by 200 ms while
the decision model is still waited for. Its flag is lost; when reading costs nothing it is kept.

**honesty-6, minor. A flag that came in with the parse is explained by no item, and `kindFor` credits the rules.**
A planner maps a stored parse in which a model flagged r1, or a caller sets a flag between the two jobs: `report.judgment`
holds r1, no item says why, and `kindFor("mapFields")` is `heuristic`.

**honesty-7, minor. After two objectives on one planner, mapping the first one joins the second one's items.**
parse(a), parse(b), then the mapping job with a. The request holds the title and flags of a model from a, and the items
are those of b next to `report.judgment` of a.

**honesty-8, minor. The call record keeps several key forms and a host name as the reported model.**
`hf_…`, `pplx-…`, `nvapi-…`, `AKIA…`, `ghp_…`, a web token and `models.internal.example.com` are all kept.

**honesty-9, minor. A requirement only a model lists disappears without a trace when the rules have a list.**
The rules list two, a model those two and "Customs clearance handled by the broker" with a judgment flag. No item mentions
the third.

**honesty-10, minor. The decision model is "answered" when its answer was thrown away as no probability.**
`chooseMapping` returns a probability of 1.5 or NaN: status `answered`, no reason, and no answer in the table.

## Rules that no spec held

Found by breaking one line at a time in private copies (66, 23 and 24 breaks), or because the code broke the rule and
both specs passed.

- Rule 3 of the procedure: with two rulings that each move a judgment requirement to another screen, the first stays exempt.
- `rules:options`: a requirement whose second accepted value is the one offered.
- Size limit: more than 2,000 entry hints.
- Rule 7: an option the rules already enter in one field is still a new value in another field.
- Rule 2: the route and the commit control, each alone. They overlap when a plan has a commit step; the route alone
  matters when neither plan has one.
- A model's list is read by id, then by text, then by position.
- One requirement a field, with the companion date `{{req:<id>:date}}`, in both directions.
- The note for an empty plan of reference, and labels where only some fields of a group share a region.
- A call that settles after the deadline on `options.now` although the timer has not fired is late.
- The trial plans are held to the modes of the plan of reference (may have no visible effect).
- No timed check for a mapping job with many requirements and a hint for each, or for lists made of abbreviations.
- A mapping or a ruling onto a choice field where the rules entered an option named in another requirement's text.
- A field hint or accepted value from a model's own list is visible in the report.
- Reading a model's reply past the deadline while the decision model is still waited for.

## Found sound

- Two of the reviewers wrote their own model of the brief or an independent oracle and compared it with the core over
  about 20,000 generated inputs and the five recorded applications, with and without rulings. Outcomes, counted answers,
  what is in force, step modes, rulings, constraints, wording, `report.judgment` and `kindFor` were equal but for the
  findings above and the sentences of the brief that can be read in two ways.
- No raised mode, no lost flag on a step, no changed commit control, no changed commit step without a ruling, nothing
  moved in a dispute, no escaped exception.
- The repairs of round 1 hold on neighbouring cases, except one field for two requirements (rules-8), which did not see
  the companion date.
- Replies of every odd shape end as that member's failure: throws, cycles, getters, proxies, deep nesting, sparse lists,
  `__proto__`, megabyte texts, calls that never settle. So do a hostile decision model and clocks that run backwards or
  give NaN. Budgets of zero ask nobody, with the right reason.
- The order of the replies changes nothing. What the planner hands out are copies. Foreign error texts and `sk-` keys stay
  out of records.
- On the recorded applications without models: five mapping items each, no difference to the rules' plan, one dispute
  (crm, r2).

## What became of them

The checks in `verify/ensemble.spec.ts` carry the reviewers' ids and fail on the code of `105475b`. The five points the
brief gained after round 1's repair (11 to 15) came into the code at the same time.

- A model's list is aligned with the rules' by id, then by text, then by place (rules-9, safety-r2-4, honesty-3).
- "One requirement a field" counts everything a plan enters for a requirement: its value, the date that goes with it, and
  an option its text names (rules-10, safety-r2-1, honesty-1, honesty-2). A date that goes into a free field is in the
  item's note.
- A mapping job tries at most 30 positions, and comparing a text again costs little, also a long one (safety-r2-3). An
  alignment of two lists looks at abbreviations only within a fixed number of steps (safety-r2-2). On the same kind of
  machine: 215 s became 0.2 s, 48 s became 0.1 s.
- With an empty plan of reference nothing is tried, and every item has the same reason (rules-12).
- Labels use what tells most of the fields apart, and number only what is still equal (rules-11).
- Replies are read after the models and the decision model have both been waited for (honesty-5). A probability is a
  number from 0 to 1, or there was no answer (safety-r2-5, honesty-10).
- The report is about the objective that is mapped: the planner keeps each parse it handed out, and leaves out what no
  longer fits one that was changed (honesty-7). A flag that is neither the rules' nor explained by an item gets one
  (honesty-6).
- What a model's own list says beyond its words has an item, `requirement:<id>:expectation` (honesty-4). No object hint is
  a reading like any other (rules-13). A model's name is recorded when it has the family name of the one that was asked
  (honesty-8).
- honesty-9 is what the brief asks for: only aligned requirements count, and the report holds no reply. The table now says
  how many lines a member had beyond the rules' list, and how many of them it called a judgment, without the lines.

Every rule under "Rules that no spec held" has a check. The one on an answer after the deadline had one before: the spec
ended without its closing line, which the unit runner takes for a failure, but printed none. It prints one now.

Where the brief leaves a choice, the code does this:

- A hint that the rules do not already follow is a question to a person's ruling, whether or not the plan would need a
  person for it. Rulings are read before anything is planned, so the positions on offer decide whether one fits; a member
  does not overrule a person who answered the same question.
- The date of a requirement and an option its text names count as holding a field.
- The family name in a reported model id is the first word of the configured id after its last slash.
- After a mapping job for an objective that this planner did not read, the report keeps how the objective job went for
  each member, and none of its items.

## After round 2: points 16 and 17 of the brief

The brief gained two points after this repair.

- **16, two rulings that only hold together.** A person who ruled two requirements into each other's fields had both
  rulings unmet, because each field still held the other requirement when its ruling was tried. Now the rulings given up
  for that reason are tried once more, all together, on top of the rulings already kept and before any hint. They are kept
  when the plan with all of them breaks no rule; otherwise each stays unmet with the reason it had alone. That plan is one
  of the thirty of a job. A ring of three, and a ruling for a field that a later ruling frees, are followed the same way.
- **17, the readings stand.** The choices above, and the others the repair reported, are the brief's. No code changed.

"All together" has a cost: one ruling among them that fits in no plan leaves the others unmet too, a good swap included.
