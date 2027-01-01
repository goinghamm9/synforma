# Review of the swarm runtime's core, round 1

Three reviewers tested `lib/synforma/swarm/` at commit `1713e92`: accounting, liveness and truth of the record. Each
finding below was demonstrated by running it. The brief was amended afterwards; its text decides what is right.

## Findings

### Accounting

- **accounting-1, major. A task that settles after its grace period, before the late timer fires, is accepted.**
  graceMs 100, `cancel('by hand')` at 1000, the clock moved to 1500 without firing timers, the task resolves `'late'`:
  stopped, `'by hand'`, with the result. Expected `'no end in time'` and no result. The same with a deadline of 2000
  and a task that resolves at 6000.
- **accounting-2, major. An agent whose deadline passed while its last child was ending is `done` when the timer is
  late.** Deadline 2000; the root returns at 1000 while a child runs; the clock moves to 2500 without timers; the
  child resolves. The root is `done` with `endedAt` 2500.
- **accounting-3, major. A frame inside a lane and a lane inside a lane are allowed, so two agents wait for each other
  until the deadline.** Concurrency 1: A holds the frame and asks for lane L, B is inside L and asks for a frame.
- **accounting-4, major. An agent can be inside a lane while it still waits for a frame it asked for first.**
  Concurrency 1: A holds the frame and later asks for L; B calls `withFrame` without awaiting it, then
  `exclusive('L', …)` around that promise. Both stand still until the deadline.
- **accounting-5, major. Waits for and uses of lanes leave no event.** Two children each hold lane L for 50 ms; the
  only events are `spawned` and `ended`.
- **accounting-6, major. Refusals, conflicts and observation keys grow without limit, and nothing counts what is not
  listed.** One task: 500 refused spawns, 500 values for one key, 3,000 further keys. All are listed or kept.
- **accounting-7, minor. A cancel after an unnoticed deadline replaces the deadline as the cause.** Deadline 2000,
  timers late, `cancel('by hand')` at 2500: the cause is `'by hand'`.
- **accounting-8, minor. `planHandoff` still has a branch for `"agent limit"` as the reason nothing was given.** Items
  `[1, 30]` with `limits.concurrency` 0 give that reason although 1 of 12 agents exists.
- **accounting-9, minor. `planHandoff` checks estimates but no other number.** `remaining.tokens` 0.5 throws an
  accidental BigInt error; `remaining.steps` NaN and `minStepsPerAgent` NaN pass silently.

### Liveness

- **liveness-1, critical. `run` does not resolve while a task loops over promises that are already resolved, although
  it calls its context all the time.** Real clock, deadline 50, graceMs 50, a task that loops for 1500 ms over
  `await null; ctx.step('a')`: `run` resolves after 1500 ms and not by 100.
- **liveness-2, major. Two agents that take two lanes, or a lane and a frame, in opposite order stand still until the
  deadline.** Child 1 takes lane a then b, child 2 b then a; or child 1 frame then lane, child 2 lane then frame.
- **liveness-3, major. Lane waits and uses leave no event.** In the crossed lanes of liveness-2 no event starts with
  `lane`.
- **liveness-4, major. A task can make the record and the board grow without a limit.** 5,000 rounds of a refused
  spawn, a new value for one key and a new key list 5,000 refusals and 4,999 conflicts and keep 5,001 keys.
- **liveness-5, major. A task that settles after its grace period on the clock, before the late timer, keeps its
  result.** Deadline 1000, graceMs 100, the clock moved by 6100 without timers, then the task resolves; also after a
  cancel.
- **liveness-6, major. A provider that returns the same frame twice puts two agents in one frame.** Concurrency 2,
  `create: () => F`, two explorers: both are inside F and F is disposed of twice. With concurrency 1 a disposed F is
  handed out again after its holder was abandoned.
- **liveness-7, major. A task that overwrites `dispatchEvent` on its signal makes `cancel` throw and keeps its
  siblings' signals from being aborted.** Child 1 sets `ctx.signal.dispatchEvent` to a function that throws; then
  `cancel('x')`.
- **liveness-8, minor. Very deep trees overflow the stack.** maxDepth 8000 with 8001 agents: `cancel` throws and `run`
  never resolves.
- **liveness-9, minor. A parent can be abandoned for its children's sake** when several due timers fire without a
  microtask between them, or when equal timers fire last in, first out and the hanging agent is a grandchild.
- **liveness-10, minor. A listener on `ctx.signal` that throws reaches the process as an uncaught exception.**
- **liveness-11, minor. More frames are made than there are agents asking.** Concurrency 3, two explorers, the second
  creation ready first: a third creation starts.
- **liveness-12, minor. An agent that waits for a frame whose creation hangs shows no event.** Concurrency 1, `create`
  never settles: only `spawned` and `ended`.
- **liveness-13, minor. A root specification whose task cannot be read rejects `run` and leaves a running agent and
  its timer behind.** `run({ role, goal, get task() { throw … } })`.

### Truth of the record

- **truth-1, major. Waiting for, entering and leaving a lane leaves no event.** Two readers, one lane, 10 ms each.
- **truth-2, major. Refusals, conflicts and board keys grow without limit, and the two counters do not exist.** 1,000
  rounds of a refused spawn and a new value for one key, then 2,005 new keys. The other values kept per key grow too.
- **truth-3, major. A task that settles long after its grace period is recorded as ended in time when the timer is
  late.** graceMs 100, timers held back, the root returns at 5000 after a cancel at 10, or after a deadline of 1000.
- **truth-4, minor. A cancel, or a parent's end, after an unnoticed deadline replaces the real cause.** Root deadline
  1000, `cancel` at 1050; a child with `wallClockMs` 10 whose parent returns at 50 gets `'parent ended'`.
- **truth-5, minor. Reading a thrown value's message can cancel the agent, and the cause is then overwritten.**
  `throw { get message() { swarm.cancel('person stop'); return 'boom'; } }` ends stopped with `'failed: boom'`.
- **truth-6, minor. Changing an outcome's result changes what the next `join` returns.** `a[0].result.n = 99`.
- **truth-7, minor. With a late timer, an agent past its deadline is still reported as getting a frame.** Concurrency
  1, timers held back; a waiting agent with `wallClockMs` 50 gets a `frame` event at 200.

## Rules that no spec held

- A result after the grace period but before a late timer; a late timer while the last children end; the cause when a
  cancel, or a parent's end, comes after an unnoticed deadline.
- One lane at a time and no frame inside a lane (one spec expected that an agent may ask twice for a lane); lane
  events; the bounds of 200 refusals, 200 conflicts and 2,000 keys with their counters.
- A task that loops over resolved promises past its deadline, a provider that returns one frame twice, a task that
  tampers with its signal.
- Several due timers fired without a microtask between them, and equal timers fired in another order.
- `record()` while an agent waits for or holds a frame: the running count could be replaced by 0.
- The exact shape of a failed outcome: an extra field with the stored value went unnoticed.
- What is stored for a thrown object without a message: its whole content as JSON went unnoticed.
- One planted fault in the handoff's reserve and the order of dropping waits survive both specs but change no answer.

## Found sound

- The accounting, against an independent model over 3,000 generated trees after every operation, in four modes (frames
  at once, frames late or failing, callbacks that act on the swarm, clock jumps with late timers): budgets, spending,
  returns, refusal reasons and their order, ids, deadlines.
- The limits on agents, depth and frames; no frame and no lane with two agents; queues served in the order asked; no
  timer left at the end; `run` in time when timers fire on time.
- Carving: exact shares up to 2^53-1, invalid numbers refused, the child's time cut to its parent's deadline.
- After a deadline `step`, `charge`, `observe` and `canSpawn` refuse even when no timer has fired.
- `planHandoff` against a separate implementation over 300,000 inputs.
- 6,000 hostile runs with clocks that jump both ways: one `ended` event per agent, nothing uncaught, `seq` without a
  gap, every frame disposed of once, late creations included.
- 30,000 trees whose tasks kept their own journal: the record, the events, `spent`, `returned`, the wait and held
  times, the board and the conflicts all agreed with it.
- Copies of records, events, observations and outcomes; the cuts of texts; `onRecord` once per spawn and end.
- `onEvent` and `onRecord` that throw, cancel, spoil what they are given or call `run` again.
- Scale: 1,000 agents with 10 steps each in about 0.1 s; chains up to depth 5,000 end in time.

## What was done

Grouped by cause; each cause was fixed once, with checks in `verify/swarm.spec.ts` that fail on the reviewed commit.

- **Being in time was judged by timers, and only for the agent that acted** (accounting-1, 2, 7; liveness-1, 5; truth-3,
  4, 7). Every change now reads the clock once and first does, for all agents, what had fallen due by then.
- **A parent's last turn was a matter of which timer fired first** (liveness-9). A join answered at the end of the
  grace period gives the parent one turn, which begins when the answer has reached it.
- **An agent could wait for one thing while holding another in any order** (accounting-3, 4; liveness-2). A frame,
  then one lane inside it, one wait at a time; anything else is misuse.
- **Waits were not reported, or only some** (accounting-5; liveness-3, 12; truth-1). Every wait has an event when it
  begins and when it ends, with or without what was waited for.
- **Nothing bounded what a task can repeat, or what a caller can set** (accounting-6; liveness-4, 8; truth-2).
- **Input was trusted or read too late** (accounting-8, 9; liveness-13; truth-5). Checked and read before anything is
  decided.
- **The pool did not know its own frames** (liveness-6, 11). A frame that comes twice is a failed creation; a creation
  whose agent was served otherwise passes to the next agent without one.
- **One signal's failure reached the others** (liveness-7). Each call into foreign code is guarded by itself.
- **Not faults** under the amended brief: truth-6 (a result is the task's own value and is not copied) and liveness-10
  (a listener on the signal must not throw). Both are said beside the types.

Cases of the examination whose correct answer the amendment changed: `record-run` (two counters),
`budget-charge-coordinator` (a charge of nothing succeeds), `frames-events` (a wait also while a frame is being made),
`hostile-spawn-flood` (200 refusals listed, the rest counted), `swarms-apart` and `differ-join-of-nobody` (they took a
frame inside a lane, and a lane while waiting for a frame). In `verify/swarm.spec.ts` the case of one agent asking twice
for a lane is now one of misuse, and the count of timers on a ticking clock follows the two-part grace timer.
