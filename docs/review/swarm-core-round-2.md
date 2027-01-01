# Review of the swarm runtime's core, round 2

Three reviewers tested `lib/synforma/swarm/` at commit `53979f2`: accounting, liveness and truth of the record. Each
finding below was demonstrated by running it.

## Findings

### Accounting

- **accounting-10, critical. `run` can resolve several grace periods late.** Five agents in a chain, graceMs 100,
  deadline 1000, the deepest hangs. Every other task joins its child and then loops over `canSpawn()` and `step()` with
  the clock moving 1 ms per pass. Promised end 1100; the root ended at 1504. On real timers with depth 3, 200 ms and
  200 ms: 1005 ms and not 400.
- **accounting-11, major. A parent whose join was answered while it still had time of its own can settle long after its
  grace period and keep its result.** graceMs 100. The child is cancelled at 0 and hangs, the root is cancelled at 60.
  At 100 the join is answered. The clock jumps to 190; the root returns `'late value'`: stopped, `'all'`, with the
  result. Expected `'no end in time'`.
- **accounting-12, major. The first half of the grace timer does not look at the clock.** graceMs 100, a hanging root
  cancelled at 10, the clock goes to 170 and every due timer fires: `run` resolves at 220 and not at 170.
- **accounting-13, minor. `canSpawn(budget)` and `remaining()` deny budget that `spawn` grants in the same moment.** The
  root has 10 steps, graceMs 10; a child with all 10 steps and 20 ms hangs; the clock goes to 50 without a timer.
  `canSpawn({ steps: 5 })` says `budget`, `spawn` with 5 steps succeeds.
- **accounting-14, minor. `planHandoff` rounds 1.5 times down for some very large estimates.** Items
  `[0, 3002399751580331]` with the largest safe number of steps: 4503599627370496 and not 4503599627370497.

### Liveness

- **liveness-r2-1, critical. A parent's extra turn lasts a whole further grace period, for each level of the tree.** A
  chain of agents that join and then loop over `step()`, deadline 1000, graceMs 100: the root ended at 1201 with one
  level, 1404 with three, 2706 with fifteen.
- **liveness-r2-2, major. The first half of a split timer wakes the swarm without looking at the clock.** graceMs 2000,
  cancel at 10, the next timer fires when the clock says 10000: `run` resolves at 11000. The same for a deadline longer
  than the host's longest timer.
- **liveness-r2-3, major. `withFrame` and `exclusive` check permission in one change and queue in a second.** An agent
  that is stopped or ended in between, by the clock or by a cancel from `onEvent`, is queued all the same, waits after
  its cancel, and can get a frame after the run has ended that is never disposed of.
- **liveness-r2-4, major. After a cancel of the whole run, an abandoned child that loops over `remaining()` or
  `canSpawn()` holds `run` until the deadline.** Deadline 5000, graceMs 100, cancel at 11: the root ended at 5101.
- **liveness-r2-5, minor. `remaining()` and `canSpawn()` do not abort the signal when the deadline has passed.** A task
  that loops over `remaining()` until its signal is aborted, deadline 1000, graceMs 100: told at 1101, abandoned, its
  result lost.
- **liveness-r2-6, minor. The function in a lane or a frame starts for an agent cancelled inside the very check that is
  meant to prevent it.** A sibling falls due in the check and `onEvent` cancels everything; the function starts with its
  signal aborted.
- **liveness-r2-7, minor. A handle whose id is a getter gets round the rule that an agent does not join while it holds
  or waits for a lane or a frame.** The getter takes lane L, which the child needs: both wait until the deadline.

### Truth of the record

- **truth-r2-1, critical. A parent whose join was answered well before its own grace end gets up to a whole extra grace
  period.** graceMs 100, child cancelled at 10, all at 60; the root returns at 205: stopped, `'all'`, with the result.
  And with a deadline of 1000, graceMs 1000 and a child's deadline of 900, a root that loops over `remaining()` is
  abandoned at 2901 and not just after 2000.
- **truth-r2-2, major. `withFrame` and `exclusive` read the clock twice.** A deadline of 100 that falls between the two
  readings: `frame_wait` at 100 although the signal is aborted, `frame_failed` only at 150, `'no end in time'`, result
  lost. With graceMs 0 and a jump of 5 ms: `frame_wait`, `frame` and `frame_released` after the agent's own `ended`.
- **truth-r2-3, minor. The task of an agent that was already abandoned is still started.** graceMs 10; the root spawns a
  child with 5 ms, the clock moves to 50 in the same stretch of code, the root calls `step`.
- **truth-r2-4, minor. Reading a handle's id in `join` can take a frame after the check.** Concurrency 1; the getter
  calls `withFrame`, the child asks for a frame: both are stopped at the deadline.
- **truth-r2-5, minor. `join` leaves a hole for a missing entry and accepts any object with a child's id.**
  `join([h1, , h2])` answers with a hole; `join([{ id: 'a0.1' }])` is answered.
- **truth-r2-6, minor. `charge` answers true for an amount it does not know and did not charge.** `charge({ steps: 5 })`
  and `charge({ token: 5 })` return true, charge nothing and leave no event.

## Rules that no spec held

- A chain of two or more joining parents that loop over context calls after the deadline. The case with one level
  accepted a second grace period.
- A parent whose join was answered before its own grace period ended, and that settles late or loops.
- Every timer that fires looks at the clock, the first part of a split one included.
- `canSpawn` and `spawn` agree while a child is overdue.
- An agent cancelled, or past its deadline, between the permission check and the request for a frame or a lane; a frame
  made after the root has ended; a clock that moves between two readings in one call.
- `remaining()` calls of an abandoned task as all that moves the run after a cancel; the signal aborted by `remaining()`
  at the deadline.
- `wallClockMs: null` is not "not given".
- A share whose product is above 2^53.
- The cut of a child's deadline to its parent's on a clock with fractions.
- An object given as a label, a goal or a reason is not stored as its content.
- The root's `endedAt` is the change's own reading of the clock.
- A sparse array given to `join`; `charge` with an unknown name.

## Found sound

- The accounting against an independent model: 12,000 runs, 38,026 agents, compared after every operation; no
  difference but accounting-13.
- Carving, charging, what goes back, limits and refusal reasons, in every combination the model reached.
- Frames that are slow, failing, throwing or repeated: 3,000 runs; concurrency, order, disposal once, events.
- `planHandoff` against whole-number arithmetic: 200,000 inputs; no difference but accounting-14.
- About 22,000 hostile runs with late timers and clocks that tick or jump back: every run resolved, nothing uncaught,
  every frame disposed of once, no lane with two agents, queues in order.
- Scale: 1,000 agents asked for and about 19,000 steps in under half a second.
- 9,000 generated trees: every spawn is one agent or one refusal, one `ended` event for each agent, figures equal to the
  sums over the events, `seq` without a gap, the same tree twice gives the same record.
- The repairs of round 1, except for what is listed above. Copies of everything that is given out.

## What was done

Grouped by cause; each cause was fixed once, with checks in `verify/swarm.spec.ts` that fail on the reviewed commit.

- **Not everything that woke the swarm looked at the clock for everybody** (accounting-12, 13; liveness-r2-2, 4, 5). Each
  part of a split timer now does first what has fallen due, and sets the next part for what is left by then. A question
  goes the same way as any other call and is answered afterwards.
- **A parent's extra turn was measured with a second grace period** (accounting-10, 11; liveness-r2-1; truth-r2-1). It is
  now a moment: until the timer of 0 ms, and on the clock not more than 1 ms, which is what a host takes for such a
  timer. A parent with time of its own left has that time and no more.
- **What was decided in one change was acted on in another** (liveness-r2-3, 6, 7; truth-r2-2, 3, 4). Asking for a frame
  or a lane and joining are one change each, permission included, and what the task passes is read before it. Right
  before a function or a task starts, the swarm looks, and then checks what that look has led to.
- **Input that only looked right was taken for right** (truth-r2-5, 6). `join` knows the handles that `spawn` gave by
  themselves; `charge` refuses a cost that names an amount it does not know.
- **One sum in floating point** (accounting-14). Half of a count is exact, so the estimate and its half are added.

How late `run` can be: each level of parents that were waiting in a join has one turn after the one below it. Sixteen
levels whose tasks all loop over their context ended 32 ms after the grace period on a clock that moves 1 ms with each
call; in round 2 it was 1,616.

Changed checks in `verify/swarm.spec.ts`: a question asked after the deadline aborts the signal like any other call
(the case expected that it does not); the second parts of the grace timers are for what is left and need not be equal,
and the order in which the agents end is checked instead; the loop after a parent's last turn may take 3 ms and not 220.
No case of the examination changed.

## After the third amendment

The brief was amended again after this repair, and the amended text replaces part of what is written above.

- **There is no extra turn any more, not even a short one.** An agent at depth d has `maxDepth - d + 1` of `maxDepth + 1`
  shares of the grace period, at least 1 ms and never more than `graceMs`. A parent uses the answer of its join in what is
  left of its own time. The sixteen levels of looping parents now end with the root's grace period, like one level.
- **`record`, `observations` and `cancel` look at the clock like every call of a task.** The copies for `onRecord` are
  taken when a change is complete, so none shows an agent running that the same look has ended.
- **An agent whose task threw before anything stopped it stays `failed`**, whether its deadline passes or somebody
  cancels it while its children end. Its signal is still aborted, for what the task left running.
- **An agent whose task has settled is refused with `"ended"`**, also when it was cancelled before or after that. It may
  still join, which only reads how its children ended.

Cases of the examination whose answer changed, all but one only in a time, because a child has 37 and a grandchild 25 of
the 50 ms: `parent-waits-for-stubborn-child`, `grace-frame-revoked`, `grace-lane-released`, `hostile-never`,
`hostile-holds-lane`, `differ-parent-of-a-hanging-child`. In `join-waits-for-grandchildren` the grandchild now takes 20 ms
to end, since the 30 it took are more than it has.
