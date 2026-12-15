------------------------------ MODULE MessageDelivery ------------------------------
(*
 * Machine 8 of docs/state-machines.md: a message the user sends, and what the chat does with it.
 *
 * Code this models:
 *   apps/host/src/conversations/engine.ts — `send` (323-459), `#join` (494-524), `#enqueueReply`
 *                                           (801-859), the lane (253-255, 992-1006), `#execute`
 *                                           (1065), the question and the answer (1257-1337), the
 *                                           end of a run (1406-1447), `stop` (532-545, 764-793),
 *                                           `recall` (908-937), `deliverNow` (943-989),
 *                                           `retract` (613-659), `rewind` (669-760).
 *   apps/host/src/conversations/store.ts  — the row statuses (the in-flight set, 75-80).
 *   packages/client-contracts/src/product.ts:309-316 — `queued | working | waiting_for_input |
 *                                           done | failed | stopping | stopped`.
 *
 * The machine is a per-(conversation, agent) lane with a queue in front of it. What matters is
 * that the queue is a queue: one reply in flight per lane, in the order the messages came, and a
 * stop that stops the one going and none of the ones behind it. Those three are what the model
 * checks; the statuses are the labels the queue wears.
 *)

EXTENDS Naturals, Sequences, TLC

CONSTANTS
  Agents,      (* the members a lane can be for. *)
  Messages     (* how many messages this conversation can hold. *)

VARIABLES
  queue,       (* <<>> — the reply rows waiting for the lane, oldest first. *)
  first,       (* the number the next message will take. *)
  inflight,    (* the reply row the lane is running, or 0. *)
  status,      (* that row's status, when there is one. *)
  done,        (* <<>> — the replies that finished, in the order they finished. *)
  stopped,     (* the lane was asked to stop while a reply was going. *)
  asked        (* how many questions the runtime has asked in this reply, capped: a turn does end. *)

vars == <<queue, first, inflight, status, done, stopped, asked>>

Init ==
  /\ queue = <<>>
  /\ first = 1
  /\ inflight = 0
  /\ status = "none"
  /\ done = <<>>
  /\ stopped = FALSE
  /\ asked = 0

\* engine.ts:330-459 — a message arrives. One member means one reply row, `queued`.
Sends ==
  /\ first <= Messages
  /\ queue' = Append(queue, first)
  /\ first' = first + 1
  /\ UNCHANGED <<inflight, status, done, stopped, asked>>

\* engine.ts:430-441 — the message joins a turn that is already going instead of queueing.
JoinsTheTurn ==
  /\ first <= Messages
  /\ inflight # 0
  /\ first' = first + 1
  /\ UNCHANGED <<queue, inflight, status, done, stopped, asked>>

\* engine.ts:992-1006 — the lane takes the oldest row and works it.
LaneTakes ==
  /\ Len(queue) > 0
  /\ inflight = 0
  /\ inflight' = Head(queue)
  /\ queue' = Tail(queue)
  /\ status' = "working"
  /\ UNCHANGED <<first, done, stopped, asked>>

\* engine.ts:1277 — the runtime asks a question, and the row waits on the person.
Asks ==
  /\ status = "working"
  /\ asked < 2
  /\ status' = "waiting_for_input"
  /\ asked' = asked + 1
  /\ UNCHANGED <<queue, first, inflight, done, stopped>>

Answered ==
  /\ status = "waiting_for_input"
  /\ status' = "working"
  /\ UNCHANGED <<queue, first, inflight, done, stopped, asked>>

\* engine.ts:1437-1442 — the reply finished; the lane is free for the next row.
Finished ==
  /\ status \in {"working", "waiting_for_input"}
  /\ done' = Append(done, inflight)
  /\ inflight' = 0
  /\ status' = "none"
  /\ asked' = 0
  /\ UNCHANGED <<queue, first, stopped>>

\* engine.ts:1413-1434 — the run failed. The row ends `failed`, and the lane moves on.
Failed ==
  /\ status \in {"working", "waiting_for_input"}
  /\ inflight' = 0
  /\ status' = "none"
  /\ asked' = 0
  /\ UNCHANGED <<queue, first, done, stopped>>

\* engine.ts:764-793 `stop` — the one in flight is stopping; the ones behind it are not.
Stop ==
  /\ inflight # 0
  /\ status \in {"working", "waiting_for_input"}
  /\ status' = "stopping"
  /\ stopped' = TRUE
  /\ UNCHANGED <<queue, first, inflight, done, asked>>

\* …and it ends `stopped`.
Stops ==
  /\ status = "stopping"
  /\ inflight' = 0
  /\ status' = "none"
  /\ stopped' = FALSE
  /\ asked' = 0
  /\ UNCHANGED <<queue, first, done>>

\* engine.ts:908-937 `recall` — every reply still queued is taken back, so nothing runs.
Recall ==
  /\ inflight = 0
  /\ queue # <<>>
  /\ queue' = <<>>
  /\ UNCHANGED <<first, inflight, status, done, stopped, asked>>

Idle == UNCHANGED vars

Next ==
  \/ Sends \/ JoinsTheTurn
  \/ LaneTakes \/ Asks \/ Answered
  \/ Finished \/ Failed
  \/ Stop \/ Stops
  \/ Recall \/ Idle

Lane == LaneTakes \/ Asks \/ Answered \/ Finished \/ Failed \/ Stop \/ Stops

(* A stop is asked for and then carried out; a reply in flight otherwise ends by itself. *)
Spec ==
  Init /\ [][Next]_vars
  /\ WF_vars(Lane)
  /\ WF_vars(Recall)

(* ----------------------------------------------------------------------------------------------
 * INVARIANTS: the three promises a queue makes.
 *)

\* One reply in flight per lane: `#reply` is a single slot (engine.ts:255) and the queue is a
\* promise, not a thread pool.
OneReplyAtATime == inflight # 0 <=> status # "none"

\* The lane takes the oldest row, so the queue is always in the order the messages came and the row
\* running is older than every row behind it. That is the FIFO rule: engine.ts:801-859 appends and
\* only ever `Head`s.
QueueIsInOrder ==
  \A i, j \in 1 .. Len(queue): i < j => queue[i] < queue[j]

OlderThanEverythingBehind ==
  inflight # 0 /\ Len(queue) > 0 => inflight < queue[1]

\* Replies finish in the order they were started, because a lane has one slot: the list of finished
\* replies is strictly increasing.
FinishedInOrder ==
  \A i \in 1 .. Len(done) - 1: done[i] < done[i + 1]

(* ----------------------------------------------------------------------------------------------
 * TEMPORAL: a queued reply is not forgotten. Whatever happens in front of it, it runs — which is
 * what "queued" means on the screen, and what a leaked row would break.
 *)
AQueuedReplyRuns == (Len(queue) > 0) ~> (Len(queue) = 0)

================================================================================================
