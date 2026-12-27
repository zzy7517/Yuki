------------------------------ MODULE Connection ------------------------------
(*
 * Machine 1 of docs/state-machines.md: the connection between the app and one host.
 *
 * Code this models:
 *   packages/client-transport/src/index.ts     — `class Wire`: connect / retryNow / wake / close,
 *                                               `WireStatus`, the heartbeat and the backoff, and
 *                                               the `WireObserver` callbacks (hello / dropped /
 *                                               attemptFailed) that write the status.
 *   apps/client/src/services/host.ts:194-340  — `createHost`: `start()`, `hasConnected`,
 *                                               `everConnected`, `failures`, `paused`, the 2 s
 *                                               `disconnected` grace, the 60 s revive timer.
 *   apps/client/src/app/workspace-gate.ts     — what the screen draws for each status.
 *
 * The app's state is one `status` plus three booleans the code keeps beside it. This model keeps
 * the same three, named as the code names them:
 *   status   — the wire's own, "connecting" | "open" | "reconnecting" | "givenUp" | "closed".
 *              `givenUp` is the abstraction of `paused = TRUE` (host.ts:200-330), which the code
 *              keeps beside a status left at "reconnecting"; nothing else can move a wire that
 *              has given up, so it is a state of the machine and not a flag on one.
 *   attempts — `failures` signal, the count of attempts in a row that never got a hello.
 *   ever     — `everConnected`: this run was online at least once.
 *   shown    — the `disconnected` signal: what the app says once the grace has passed.
 *
 * What the model is for: the code gives up only after five failures *and* only for a host that
 * was once online (host.ts:319-328), so a cold start against a host that is down retries for
 * ever. That asymmetry is the one thing here that is easy to break while editing.
 *)

EXTENDS Naturals, TLC

CONSTANTS
  (* The addresses the app can be pointed at. "none" is the connection page: no wire at all. *)
  Addresses,
  (* How many failures in a row make the app give up. `5` in host.ts:321. *)
  GiveUpAfter

VARIABLES
  addr,
  status,
  attempts,
  ever,
  shown

vars == <<addr, status, attempts, ever, shown>>

Statuses == {"connecting", "open", "reconnecting", "givenUp", "closed"}

\* The grace passed with the status still "reconnecting": the app now says it is disconnected.
\* host.ts:212-228 — the effect clears it the moment the status is anything else.
GraceElapsed == status = "reconnecting"

Init ==
  /\ addr = "none"
  /\ status = "closed"
  /\ attempts = 0
  /\ ever = FALSE
  /\ shown = FALSE

\* host.ts:269-330 `start(next)`: every other state is dropped, and the attempt counters with it.
StartAt ==
  /\ \E address \in Addresses:
       /\ addr' = address
       /\ status' = (IF address = "none" THEN "closed" ELSE "connecting")
       /\ attempts' = 0
       /\ shown' = FALSE
       /\ ever' = FALSE

\* wire.ts `hello`: the first frame arrived, so a connection is up.
Hello ==
  /\ status \in {"connecting", "reconnecting"}
  /\ status' = "open"
  /\ attempts' = 0
  /\ ever' = TRUE
  /\ shown' = FALSE
  /\ UNCHANGED addr

\* wire.ts `lost()` on a socket that never said hello. host.ts:317-330 counts it, and gives up
\* only when the host had been reachable earlier.
AttemptFailed ==
  /\ status \in {"connecting", "reconnecting"}
  /\ attempts' = (IF attempts + 1 > GiveUpAfter THEN GiveUpAfter ELSE attempts + 1)
  /\ status' =
       IF attempts + 1 >= GiveUpAfter /\ ever THEN "givenUp" ELSE "reconnecting"
  /\ shown' = FALSE
  /\ UNCHANGED <<addr, ever>>

\* wire.ts `lost()` on a socket that had said hello: a connection that was up dropped.
Dropped ==
  /\ status = "open"
  /\ status' = "reconnecting"
  /\ shown' = FALSE
  /\ UNCHANGED <<addr, attempts, ever>>

\* wire.ts `retryNow` / the backoff timer, and host.ts:246-262's revive: both re-open the socket.
Retry ==
  /\ status = "reconnecting"
  /\ status' = "connecting"
  /\ shown' = FALSE
  /\ UNCHANGED <<addr, attempts, ever>>

\* host.ts:246-262: a wire that gave up is started again after 60 s, as `start(address, …)`.
Revive ==
  /\ status = "givenUp"
  /\ status' = "connecting"
  /\ attempts' = 0
  /\ shown' = FALSE
  /\ UNCHANGED <<addr, ever>>

\* host.ts:212-228: the 2 s grace ran out with the status still "reconnecting".
ShowDisconnected ==
  /\ status = "reconnecting"
  /\ shown' = TRUE
  /\ UNCHANGED <<addr, status, attempts, ever>>

\* …and the moment the status moves, the effect that owns it takes the notice away.
ClearDisconnected ==
  /\ status # "reconnecting"
  /\ shown' = FALSE
  /\ UNCHANGED <<addr, status, attempts, ever>>

\* wire.ts `close()`: no more retries, and every waiting call is refused.
Close ==
  /\ status # "closed"
  /\ status' = "closed"
  /\ attempts' = 0
  /\ shown' = FALSE
  /\ UNCHANGED <<addr, ever>>

\* Nothing to do, and the state stays: the connection page, or a wire closed for good. Without
\* this an idle app would be reported as a deadlock rather than as idle.
Idle ==
  /\ status \in {"closed", "givenUp"}
  /\ UNCHANGED vars

Next ==
  \/ StartAt \/ Hello \/ AttemptFailed \/ Dropped \/ Retry \/ Revive
  \/ ShowDisconnected \/ ClearDisconnected \/ Close \/ Idle

\* An attempt always resolves: the handshake either completes or the wire's own timeout
\* (`heartbeatTimeoutMs`, wire.ts) ends it. This is what stops a socket that opened and was never
\* answered from sitting in "connecting" for ever.
Resolves == Hello \/ AttemptFailed

Spec ==
  Init
  /\ [][Next]_vars
  (* The retries are the app's own: with nothing else to do, a dropped connection is retried. *)
  /\ WF_vars(Retry)
  /\ WF_vars(Revive)
  /\ WF_vars(Resolves)

(* ------------------------------------------------------------------------------------------------------------------
 * INVARIANTS. Each one is a property of the code, and each one is here because breaking it would
 * be a bug: TLC either proves it or shows a sequence of events that reaches the bug.
 *)

\* host.ts:283-290: a wire only exists for an address, and only a wire says hello, so an open
\* connection always has somewhere to be open to.
OpenNeedsAWire == status = "open" => addr # "none"

\* host.ts:212-228. The notice is cleared by the same effect that watches the status, so it cannot
\* outlive the reason for it — and a later edit that changes the status without clearing it is
\* caught here.
ShownOnlyWhileReconnecting == shown => status = "reconnecting"

\* host.ts:319-328. The app gives up only for a host that was reachable before: a phone with a
\* host it never reached keeps trying, which is the whole point of `ever`.
GivenUpNeedsEverConnected == status = "givenUp" => ever

\* …and only after the full run of failures, never on the first one.
GivenUpNeedsFiveAttempts == status = "givenUp" => attempts >= GiveUpAfter

\* wire.ts `hello` resets the count: a connection that came up is not a failure in a row.
OpenHasNoPendingFailures == status = "open" => attempts = 0

(* ------------------------------------------------------------------------------------------------------------------
 * UNREACHABLE, as invariants: each one holds, so the state it rules out is not reachable. These
 * are the ones the code's shape depends on, not bugs.
 *)

\* The connection page is not a disconnected host: `StartAt("none")` closes a wire that is not
\* there, and the app never says "disconnected" about an address it was never given.
NoAddressNoNotice == status = "closed" => ~shown

(* ------------------------------------------------------------------------------------------------------------------
 * TEMPORAL. What the app promises about a host that was reachable: a drop ends in a connection or
 * in having given up, never in retrying for ever. The count is what makes that true, so a change
 * that makes the count unbounded fails this.
 *)
EventuallySettles ==
  (ever /\ status = "reconnecting" /\ addr = "host")
    ~> (status = "open" \/ status = "givenUp" \/ status = "closed"
        \/ addr # "host" \/ ~ever)

\* The revive timer (host.ts:246-262): giving up is not a trap. What it promises is an attempt,
\* not a connection — a host that stays down is given up on again five failures later — so the
\* consequent is "no longer given up", which TLC found to be the exact strength of the code.
GivenUpIsNotFinal ==
  (status = "givenUp" /\ addr = "host")
    ~> (status # "givenUp" \/ addr # "host" \/ ~ever)

===============================================================================
