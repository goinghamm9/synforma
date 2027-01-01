# Review of the swarm runtime's core, round 3

Three reviewers tested `lib/synforma/swarm/` at commit `a00361c`: accounting, liveness and truth of the record. Each
finding below was demonstrated by running it. None is critical or major.

## Findings

### Accounting

- **accounting-r3-1, minor. A task that only loops over its context ends one pass after the deadline plus graceMs, not at
  it.** maxDepth 0, graceMs 100, wallClockMs 1000, a clock that moves 1 ms per reading, a task that calls `step('x')` and
  awaits `null` for ever. Deadline 2001, bound 2101: a call is made at exactly 2101 and the root ends at 2102. The same with
  `remaining()`. Over 4,000 trees the largest overrun was one step of the clock; it does not grow with depth.
- **accounting-r3-2, minor. A timer that fires a little early ends an agent before its deadline or grace period is over on
  the clock.** graceMs 100, maxDepth 0, every timer of the swarm 1 ms early, cancel at 1000: the task returns at 1099, which
  is in time, but the agent was ended at 1098 with `'no end in time'`. With a deadline at 2000 the signal is aborted with
  `'budget: time'` at 1999 while `remaining().wallClockMs` is 1. On Node's own clock and timers: of 400 runs, 67 were
  aborted while `remaining()` was above 0, and 105 were abandoned up to 2 ms before the end.
- **accounting-r3-3, minor. A task that settles exactly at the end of its grace period is given up when its last timer was
  set after the first half, or when its share is 1 ms.** maxDepth 0, graceMs 50, timers on time. After its abort the task
  sleeps 50: kept. It sleeps 25 and then 25: the same end, `'no end in time'`, result lost. Also graceMs 1 with one sleep of
  1 ms, and maxDepth 3, graceMs 4 at depth 3.

### Liveness

- **liveness-r3-1, minor. An agent waits on a creation that hangs while a place for another frame is free.** concurrency 3;
  `create(0)` never settles, `create(1)` returns a frame. Children A and B ask at 0. A gets frame 1, and the creation that
  was started for A now counts as B's. A hangs in its frame: B waits until the root's deadline and gets `frame_failed`;
  `create` was called with 0 and 1 only. If A is cancelled at 5 and B asks afterwards, B gets a frame at 5.
- **liveness-r3-2, minor. With one millisecond of grace, settling exactly at the end is too late.** maxDepth 0, graceMs 1,
  cancel; the task sets a timer of 1 ms on its abort and returns: `'no end in time'`. With graceMs 2 to 5 and a timer of the
  same length the result is kept.
- **liveness-r3-3, minor. When timers fire only once a second, as in a hidden browser tab, a parent of a hanging child is
  often lost with it.** Default limits (shares of 500 ms), a chain of four, the deepest hangs, every timer of the swarm
  rounded up to the next second, cancel at 0, 50, ..., 950: in 9 of 20 runs a parent that would have returned at once is
  abandoned in the same look as its child. `run` itself was never late.

### Truth of the record

- **truth-r3-1, minor. A timer that fires early ends an agent before its time on the clock, and the record contradicts
  itself.** Node's own clock and timers, wallClockMs 5, graceMs 20, a root that waits for its abort: 6 of 300 runs ended
  `'budget: time'` with `endedAt` 1 ms before `deadlineAt`. Injected, the clock 5 ms behind the timers, deadline 2000:
  stopped at 1995 with 5 ms remaining; and in the grace period `'no end in time'` at 1095 of 1100.
- **truth-r3-2, minor. The content of a thrown array, of an object with its own toString and the source of a thrown function
  are stored as the reason.** `throw ['secret typed']` gives `'failed: secret typed'`, and so does
  `throw { toString: () => 'secret typed' }`; a thrown function gives its source. It is in the record, the `ended` event and
  the outcome.
- **truth-r3-3, minor. `record()` can show agents running that the clock has ended, when a callback made by that very look
  takes time.** graceMs 100, root deadline 2000, two children with 10 and 100 ms that hang. At 1086 `record()` is called;
  the look abandons `a0.1`, and `onEvent` moves the clock to 1300. The record returned shows `a0.2` running although its
  grace period ended at 1175.
- **truth-r3-4, minor. Cutting a text can leave half a character in the record.** A goal of 199 letters and U+1F600: the
  stored goal is not well formed. Goal, area, label and reason are all cut that way. `encodeURIComponent` throws on it.
- **truth-r3-5, minor. `charge` still answers true, without charging, for amounts that are not own enumerable names.**
  `charge(new Map([['tokens', 5]]))`, `charge(Object.create({ token: 5 }))` and a `token` that is not enumerable each return
  true, spend nothing and leave no event. `charge(Object.create({ tokens: 5 }))` does charge 5.

## Earlier repairs that did not hold

- **truth-r2-6** (`charge` answers true for an amount it does not know). It holds for own enumerable names and not for
  others: see truth-r3-5.

## Rules that no spec held

- Timers that fire before their time on the clock; no agent is stopped before its deadline on the clock.
- A task that settles exactly at the end of its grace period by a timer it set after the first half.
- In `swarm.spec.ts`, though held by the examination: a handoff group's model calls as a share of the remaining steps at the
  start, and `'parent ended'` for the children of a stopped parent.
- An agent told of its deadline and abandoned in one look still has its signal aborted.
- Every deadline is noticed before anybody is abandoned: a waiter past its own deadline gets no lane that is freed in that
  look.
- The grace period counts from the earlier of now and the deadline when the clock has gone back before the deadline's timer
  fires.
- A lane nobody uses is forgotten.
- A creation that hangs while another place is free and the agent it was started for has been served otherwise.
- `cancel(reason, 'a0')` sets `record.cancelled`.
- A hold of a frame is counted in a live record while its agent is also inside a lane.
- `frameWaitMs`, `frameHeldMs` and `durationMs` are never negative, also when the clock is set back.
- The copy for `onRecord` is taken when its change is complete, and not when it is delivered.
- A stopped outcome has no `result` field when the task returned nothing.

## Found sound

- The accounting, statuses, reasons, refusals, events and the end of `run` against an independent model: seeds 0 to 119,999,
  515,207 agents, compared after each operation, with timers on time, late, absent and mixed; no difference. The same model
  saw most faults that were put into the code.
- `maxAgents`, `maxDepth`, budgets; no timer of the swarm left after a run; the bound with timers on time, 0 ms over.
- `planHandoff`: 320,000 inputs, no difference.
- More than 110,000 hostile runs: every run resolved, nothing uncaught, one `ended` for each agent, `seq` without a gap.
- Frames and lanes: never two holders, every frame disposed of once, queues in order, every wait with one end.
- A clock that goes 300 ms back before the deadline while timers run on: `run` still ends on the timers.
- About 21,000 trees with a journal kept by each task: status, reason and spending agree with it. The same tree twice gives
  the same record. What is left running after a task is refused with `"ended"`.
- 30 of 31 rules broken on purpose by the accounting reviewer failed a spec; the last one changes no result.

## What was done

Grouped by cause; each cause was fixed once, with checks in `verify/swarm.spec.ts` that fail on the reviewed commit.

- **A timer that fired was taken as proof that the time was over** (accounting-r3-2, truth-r3-1). A timer that fires before
  its time on the clock is set again for what is missing, for up to 50 ms all in all. A clock that is further behind was set
  back, and then the timers decide as before, so it cannot hold the run. On Node's own clock and timers, 800 runs: none
  stopped or given up early.
- **The timer for the end of a grace period could fire before a timer that the task had set for the same moment**
  (accounting-r3-3, liveness-r3-2). At the end the swarm sets one last timer of 0 ms, which comes after all of them. Where
  even a timer of 0 ms takes some milliseconds, as a browser's nested ones do, that would make `run` late; the examination
  has a case for it. So each grace timer begins with a part of 0 ms, and the last one is used only when such a part was seen
  to come at once. On a host where it does not, a task that settles at the very end by a timer set late can still lose.
- **A question was answered for the moment before its look's own callbacks** (truth-r3-3). It looks again until a look
  called nobody.
- **A thrown value was turned into a text by its own code** (truth-r3-2). Only a message that is a text, or a plain value, is
  stored. Anything else gives a fixed text.
- **Texts were cut in two places, between code units** (truth-r3-4). One helper cuts, and drops half a character.
- **`charge` looked for unknown amounts only among the listed names** (truth-r3-5, truth-r2-6). A cost is a plain object, and
  all its own names are looked at; anything else is refused whole.

No change, because the brief asks for what was found:

- **accounting-r3-1.** "Settling exactly at it is in time", so a call made at that very moment ends nobody, and the next
  reading of the clock does. Earlier checks say the same. A check now pins it to the first reading after the end.
- **liveness-r3-1.** "Frames are made when first needed", and "a provider limits its own time". One creation is under way for
  each agent that waits; starting another brings back the surplus frame of liveness-11 in round 1, for which there is a
  check. The next in the queue is tried as soon as the provider gives up; that is checked now.
- **liveness-r3-3.** "Whenever the swarm next looks." A check now shows that no parent is lost when its share is as long as
  the timers are coarse: 4,000 ms of grace for depth 3 and timers on whole seconds.

Each rule that no spec held has a check in `verify/swarm.spec.ts` now; for each but the hung creation, the rule was broken in
a private copy and a check failed. The seeded schedules also run with timers that are 1 to 5 ms early, and check that nobody is
stopped for time before the deadline on the clock.

Changed check: the one that counts the parts of the grace timers on a ticking clock expects a first part of 0 ms and then one
for the rest, and not two halves. What it says about the order and the reasons is the same. No case of the examination
changed.
