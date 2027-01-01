# The judgment rule's final state, merged into the wiring branch

Written by the coordinator at the merge, on 1 January 2027, before the repair of review round 1. Remove this file
before a pull request into main, with the other files of this folder.

The wiring was built on the integration line as it was in the morning (the judgment rule as of its third repair).
While it was built and reviewed, the judgment rule went through a fourth round and a small fifth change (sections V
and X of the repair document in the build notes). That state is merged here. Two files conflicted (the imports of
`components/demo/session/use-act-run.ts`, one paragraph of `docs/OPERATIONS.md`) and keep both sides. One call no
longer compiled and is changed: `asksAPerson` in `lib/synforma/planner/plan-guard.ts` called `asksForJudgment` with
the page's heading, which that function no longer takes.

Typecheck and lint pass. Every unit spec passes except five checks of `verify/ensemble.spec.ts`. They are part of
the repair of round 1, and they are repaired the way the stage 1 brief's section for the merged line says: the
core and the shared guard change, the judgment rule does not.

| Check | What changed under it |
|---|---|
| `18: in generated forms a plan differs from the rules' only in what the brief lists` (switches "off without a reason") | The rules' planner sets a switch or a box that a requirement holds with that requirement's own value (`{{req:r}}` in `revealAction`), and no longer with a fixed `true`. A fixed `true` is left only for a switch nobody holds. The closed list's reading of a switch in front of a field, and the idle switch of point 0.7, have to read this. |
| `0.5: no requirement goes into a control that the rules turn on for a field behind it` | The same. |
| `0.8: a section called Review makes no field of it a judgment`, `0.8: nor does the heading of the whole screen`, `0.8: a ruling reads it the same way` | What a field stands under is in the field now (`under`, with its group and outer groups, from the snapshot), and the screen's own heading is told by structure: a heading every field of the screen stands under is no group. `asksForJudgment(field)` reads the field alone. Rule 8 calls it as it is; the checks have to build their fields the way the snapshot does. |

What else the judgment rule's final state changed, for whoever repairs a finding that touches it:

- On every form an agent enters only what the plan binds to a requirement nobody flagged, into the field the runner
  found for that action. A field the form requires that is not bound is put to the person.
- A box is ticked by the person: in the approval when it is on the commit screen, in the question otherwise.
- A person's answers stand until the run's last commit; an answer to a judgment field that cannot be read back
  stops the run.
- The employee guide's two ways of running (`components/employee/guide`) were changed by it as well: read them as
  they are now before changing how they run.

The two ensemble checks about a switch that a judgment requirement holds were already changed on the staging line
(a hint for the field behind such a switch adds nothing to the switch and is followed), and that change is in this
merge.

The five checks were repaired with review round 1 of the wiring: the guard asks what stands behind a switch
(`Positions.isBehind`), because a switch a requirement holds is no longer turned on for the field behind it as well;
and the checks of 0.8 build their fields as the snapshot does. One expectation is another one now: a section "Review"
over a part of a screen asks for a judgment, as the judgment rule reads it; over the whole screen it does not.
