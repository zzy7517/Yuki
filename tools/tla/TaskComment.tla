------------------------------ MODULE TaskComment ------------------------------
(*
 * How a comment on a task is handed to the executor.
 *
 * Code this models:
 *   packages/client-contracts/src/tasks.ts — `COMMENT_DELIVERIES`, `commentEntry`.
 *     Absent means steer. `record` keeps the comment and starts nobody.
 *   apps/host/src/tasks/board.ts `postMessage` (789-804) — a record is not delivered.
 *     An empty comment is refused before any delivery.
 *   apps/host/src/tasks/runner.ts `#hand` (534-560) and `receive` (510-529).
 *     `wake` is true only when the task is workable and is not a parent.
 *     restart stops open runs first.
 *     steer joins a starting or running turn. If that turn then stops for a reason other
 *     than "closing", the comment is not queued behind it.
 *     Otherwise a new run is started only when `wake`, or when this is `queue` and a run
 *     is still open.
 *
 * `outcome` is what a steer into a joinable turn did: accepted, rejected, or halted
 * (the turn stopped for something other than closing). It is ignored unless a steer is tried.
 *)

EXTENDS TLC

VARIABLES
  shape,      (* blank or some text *)
  delivery,   (* steer, queue, restart, record *)
  turn,       (* idle, joinable (starting or running), or already reported *)
  open,       (* some run of this lane has not ended *)
  wake,       (* workable, and not a parent *)
  outcome,    (* what a steer into a joinable turn did *)
  landed

vars == <<shape, delivery, turn, open, wake, outcome, landed>>

Deliveries == {"steer", "queue", "restart", "record"}
Turns == {"idle", "joinable", "reported"}
Outcomes == {"accepted", "rejected", "halted"}
Landings == {"refused", "recorded", "steered", "kept", "stopped", "restarted", "queued"}

TaskLand(s, how, t, isOpen, woken, took) ==
  IF s = "blank"
  THEN "refused"
  \* board.ts:803 — record is stored and receive is not called.
  ELSE IF how = "record"
  THEN "recorded"
  \* runner.ts:544-551 — an accepted steer returns. A halt that is not "closing" returns too.
  ELSE IF how = "steer" /\ t = "joinable" /\ took = "accepted"
  THEN "steered"
  ELSE IF how = "steer" /\ t = "joinable" /\ took = "halted"
  THEN "kept"
  \* runner.ts:541-543 then 554 — restart has already stopped open runs.
  ELSE IF ~woken /\ ~(how = "queue" /\ isOpen)
  THEN IF how = "restart" /\ isOpen THEN "stopped" ELSE "kept"
  ELSE IF how = "restart"
  THEN "restarted"
  ELSE "queued"

Init ==
  /\ shape = "text"
  /\ delivery = "record"
  /\ turn = "idle"
  /\ open = FALSE
  /\ wake = TRUE
  /\ outcome = "rejected"
  /\ landed = "recorded"

Dispatch ==
  \E s \in {"blank", "text"}, how \in Deliveries, t \in Turns, isOpen \in BOOLEAN,
     woken \in BOOLEAN, took \in Outcomes:
       \* A joinable or reported turn is one of the open runs.
       /\ (t \in {"joinable", "reported"} => isOpen)
       /\ shape' = s
       /\ delivery' = how
       /\ turn' = t
       /\ open' = isOpen
       /\ wake' = woken
       /\ outcome' = took
       /\ landed' = TaskLand(s, how, t, isOpen, woken, took)

Next == Dispatch

Spec == Init /\ [][Next]_vars

BlankIsRefused == shape = "blank" => landed = "refused"

RecordNeverWakes ==
  shape # "blank" /\ delivery = "record" => landed = "recorded"

SteerAcceptedJoins ==
  shape # "blank" /\ delivery = "steer" /\ turn = "joinable" /\ outcome = "accepted"
    => landed = "steered"

\* Queue never joins the turn. A halt that is not closing does not start another run.
QueueDoesNotSteer == landed = "steered" => delivery = "steer"

RestartStopsAnOpenRun ==
  shape # "blank" /\ delivery = "restart" /\ open
    => landed \in {"stopped", "restarted"}

\* A new run needs a workable non-parent task, except a queue comment behind a run still open.
RestartNeedsWake == landed = "restarted" => wake

QueuedWithoutWakeIsBehindAnOpenRun ==
  landed = "queued" /\ ~wake => delivery = "queue" /\ open

JoinableTurnIsOpen == turn \in {"joinable", "reported"} => open

WordsArePlaced == landed \in Landings

=============================================================================
