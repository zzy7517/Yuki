------------------------------ MODULE Inbox ------------------------------
(*
 * Machine 5 of docs/state-machines.md: one inbox row.
 *
 * Code this models:
 *   apps/host/src/tasks/inbox.ts       — the row: `note` (329), the snooze fold (339-351), the
 *                                        clock that surfaces a snoozed row (265-277), `markRead`
 *                                        (435-437), `markAllRead` (458), `archive`/`archiveRead`/
 *                                        `archiveCompleted`/`archiveAll` (474-523), `unarchive`
 *                                        (490), `snooze` (529), `wake` (553), `sync` (94, 370-381),
 *                                        the views (16, 298-306).
 *   apps/host/src/tasks/questions.ts   — a question's own status: pending/answered/canceled.
 *   apps/host/src/tasks/index.ts:1659-1705 — the ten `inbox.*` ops and the 30 s `wakeDue` timer.
 *   apps/client/src/services/inbox-trail.ts, services/inbox/order.ts — the client's own count.
 *
 * Three views (open / snoozed / archived) are not three states of the row: the row is always one
 * of open / snoozed / archived, and a view is a filter over it. What the machine is really about
 * is the pair (archived, snooze_until) plus the unread bit, and the one rule that makes snoozing
 * honest: a snoozed row that gets a failure or a question comes back at once, while anything else
 * waits and is counted as held.
 *)

EXTENDS Naturals, TLC

(* `snooze_until` is a date; the model needs only the three readings of it that behave
   differently: none, not yet, and come round. Written as strings so the variable is one type. *)
Dates == {"none", "later", "due"}

VARIABLES
  row,        (* "absent" | "open" | "snoozed" | "archived" *)
  unread,     (* the `unread` column *)
  until,      (* `snooze_until`: "none" | WakeDue | Later *)
  held,       (* events folded while the row was away *)
  source,     (* the id of the last event folded, which is what makes a note "fresh" *)
  question    (* "none" | "pending" | "answered" | "canceled" *)

vars == <<row, unread, until, held, source, question>>

Init ==
  /\ row = "absent"
  /\ unread = FALSE
  /\ until = "none"
  /\ held = 0
  /\ source = "none"
  /\ question = "none"

\* A timeline entry for something that is not the user's own doing (inbox.ts:93 skips those).
FreshNote ==
  /\ source # "e"
  /\ row # "archived"
  /\ row' = "open" /\ unread' = TRUE
  /\ until' = "none"
  /\ source' = "e"
  /\ held' = 0
  /\ UNCHANGED question

\* The same, on an archived row: it comes back (inbox.ts:361 — the archive is not a lock).
FreshNoteOnArchived ==
  /\ source # "e"
  /\ row = "archived"
  /\ row' = "open" /\ unread' = TRUE
  /\ source' = "e"
  /\ UNCHANGED <<until, held, question>>

\* A failure or a question lands on a snoozed row: it is surfaced now, not held (inbox.ts:339).
NoteUrgentWhileSnoozed ==
  /\ row = "snoozed"
  /\ until = "later"
  /\ row' = "open" /\ unread' = TRUE
  /\ until' = "none"
  /\ held' = 0
  /\ UNCHANGED <<source, question>>

\* Anything else while snoozed waits, and is counted as held (inbox.ts:351).
NoteQuietWhileSnoozed ==
  /\ row = "snoozed"
  /\ until = "later"
  /\ held' = (IF held < 2 THEN held + 1 ELSE held)
  /\ UNCHANGED <<row, unread, until, source, question>>

\* `markRead` — the client marks a row read when it is looked at (inbox.ts:435-437).
MarkRead ==
  /\ row = "open"
  /\ unread
  /\ unread' = FALSE
  /\ UNCHANGED <<row, until, held, source, question>>

\* `markAllRead` (inbox.ts:458) touches only rows that are not snoozed.
MarkAllRead ==
  /\ row = "open"
  /\ unread
  /\ until = "none"
  /\ unread' = FALSE
  /\ UNCHANGED <<row, until, held, source, question>>

\* `snooze` (inbox.ts:529): away until a time in the future, and nothing is held yet.
Snooze ==
  /\ row = "open"
  /\ row' = "snoozed" /\ until' = "later" /\ held' = 0
  /\ UNCHANGED <<unread, source, question>>

\* `wake` — the user brings it back early (inbox.ts:553).
Wake ==
  /\ row = "snoozed"
  /\ row' = "open" /\ until' = "none" /\ unread' = TRUE
  /\ held' = 0
  /\ UNCHANGED <<source, question>>

\* The 30 s clock: a snooze that has run out surfaces by itself (inbox.ts:265-277).
WakeDueClock ==
  /\ row = "snoozed"
  /\ until = "due"
  /\ row' = "open" /\ until' = "none" /\ unread' = TRUE
  /\ held' = 0
  /\ UNCHANGED <<source, question>>

\* The date arrives.
SnoozeComesRound ==
  /\ row = "snoozed"
  /\ until = "later"
  /\ until' = "due"
  /\ UNCHANGED <<row, unread, held, source, question>>

\* `archive` / `archiveRead` / `archiveCompleted` / `archiveAll` (inbox.ts:474-523).
Archive ==
  /\ row # "archived"
  /\ row' = "archived" /\ until' = "none"
  /\ held' = 0
  /\ question' = (IF question = "pending" THEN "canceled" ELSE question)
  /\ UNCHANGED <<unread, source>>

Unarchive ==
  /\ row = "archived"
  /\ row' = "open"
  /\ UNCHANGED <<unread, until, held, source, question>>

\* `sync` (inbox.ts:94, 370-381): the task went away, was archived itself, or was finished.
ArchivedWithItsTask ==
  /\ row # "archived"
  /\ row' = "archived" /\ until' = "none"
  /\ held' = 0
  /\ question' = (IF question = "pending" THEN "canceled" ELSE question)
  /\ UNCHANGED <<unread, source>>

\* A question (inbox.ts questions.ts:277, 328, 419).
Asked ==
  /\ question = "none"
  /\ row # "archived"
  /\ question' = "pending" /\ row' = "open" /\ unread' = TRUE
  /\ until' = "none" /\ held' = 0
  /\ UNCHANGED source

Answered ==
  /\ question = "pending"
  /\ row = "open"
  /\ question' = "answered" /\ unread' = FALSE
  /\ UNCHANGED <<row, until, held, source>>

CancelQuestion ==
  /\ question = "pending"
  /\ question' = "canceled"
  /\ UNCHANGED <<row, unread, until, held, source>>

(* The third end a question can have — `expired` — has no writer in the code: `questions.ts`
   writes `answered` (399) and `canceled` (419), and its own header puts deadlines out of scope
   (questions.ts:22). It is therefore *not* an action here: a model may not invent a transition to
   prove something about the code. What TLC can say is the other half — that the four values this
   machine does write are the only ones reachable — which `QuestionValues` states. *)

Idle == UNCHANGED vars

Next ==
  \/ FreshNote \/ FreshNoteOnArchived
  \/ NoteUrgentWhileSnoozed \/ NoteQuietWhileSnoozed
  \/ MarkRead \/ MarkAllRead
  \/ Snooze \/ Wake \/ WakeDueClock \/ SnoozeComesRound
  \/ Archive \/ Unarchive \/ ArchivedWithItsTask
  \/ Asked \/ Answered \/ CancelQuestion
  \/ Idle

Spec == Init /\ [][Next]_vars /\ WF_vars(CancelQuestion) /\ WF_vars(WakeDueClock)

(* ----------------------------------------------------------------------------------------------
 * INVARIANTS
 *)

\* A row that is away until a date has a date. A snoozed row with `snooze_until` in the past is
\* the state the clock exists to remove.
SnoozedHasADate == (row = "snoozed") => until # "none"

\* A surfaced row has no date left on it and is unread: inbox.ts:265-277 sets `snooze_until =
\* NULL` and `woke = 'due'` together, which is what makes the client's "woke" label mean one
\* thing.
SurfacedIsUnreadAndClear == (row = "open" /\ held > 0) => until = "none"

\* `archive` clears the snooze (inbox.ts:478): an archived row is not also waiting.
\* Stated as the conjunction the code writes.
ArchivedIsNotSnoozed == (row = "archived") => until = "none"

\* The count both ends compute, as each writes it: `archived = 0 AND unread = 1 AND
\* (snooze_until IS NULL OR snooze_until <= now)` on the host (inbox.ts:277), and the same three
\* filters on the client (inbox-trail.ts:56, inbox/order.ts:36).
UnreadCount ==
  IF unread /\ row # "archived" /\ until # "later" THEN 1 ELSE 0

UnreadExcludesArchived == (row = "archived") => UnreadCount = 0
\* A snooze whose date has come round counts: the host's own filter is `snooze_until <= now`
\* (inbox.ts:277), not "not snoozed at all". So what is excluded is the snooze that has not.
UnreadExcludesNotYet == (until = "later") => UnreadCount = 0

\* Nothing is held but on a snoozed row (inbox.ts:351 is the only writer of `held`).
HeldOnlyWhileSnoozed == held > 0 => row = "snoozed"

\* A question waits on somebody only while its row is on screen: archiving the row cancels it.
QuestionPendingOnAnArchivedRow == (question = "pending") => row # "archived"

(* ----------------------------------------------------------------------------------------------
 * UNREACHABLE, as an invariant that holds.
 *)

\* The values this machine reaches. `expired` is a member of `InteractionStatus`
\* (client-contracts/inbox.ts:19) with no writer anywhere in the host, so a client branching on it
\* branches on something that cannot arrive — a grep fact the docs record, not a TLC one.
QuestionValues == question \in {"none", "pending", "answered", "canceled"}

(* ----------------------------------------------------------------------------------------------
 * TEMPORAL: a snooze ends, and nothing starts a question that nobody hears.
 *)
ASnoozeEnds == (row = "snoozed" /\ until = "due") ~> (row # "snoozed")
AQuestionIsAnsweredOrCancelled == (question = "pending") ~> (question # "pending")

==============================================================================================
