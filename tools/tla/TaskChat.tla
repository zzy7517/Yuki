------------------------------ MODULE TaskChat ------------------------------
(*
 * Machine 10 of docs/state-machines.md: a task's execution chat — the conversation a task's
 * transcript lives in, and the only thing that writes to it.
 *
 * TaskChats.ensure and show publish the page, TaskChats.runEvent and reserveReply prepare a reply,
 * and TaskChats.report writes the summary. Engine.send/retry and the conversation schedule
 * govern one further message. The original run stays in the state for checking ordering.
 *
 * The promise this model is for is the one the merge made: a task's transcript is a chat like any
 * other, so opening it runs nothing, a task with no project cannot own one (it gets a snapshot
 * instead), and a run's report lands in exactly one row — the reply already streaming for that run
 * — rather than in a second one beside it.
 *
 * The state is the tuple the code keeps in separate places: whether a chat exists (a `conversation`
 * row with `task_id`), whether its request row was appended (the `mode` argument), whether a page
 * is published (the `shown` map), and the run/reply pair (`taskRunId` in the row's data). None of
 * that is a declared union in the code; the names here are the model's.
 *)

EXTENDS Naturals, TLC

VARIABLES
  task,       (* "none" | "note" | "project" — a task that cannot own a chat, or one that can *)
  page,       (* "unpublished" | "published" — the `tasks.<id>` page, once per task *)
  chats,      (* how many execution chats this task was given; `ensure` makes at most one *)
  request,    (* whether the task request row was appended (mode "new") *)
  run,        (* "none" | "queued" | "over" — the run the board scheduled *)
  reply,      (* "none" | "streaming" | "answered" | "reported" | "failed" | "stopped" *)
  reports,    (* how many rows a report was written into; one run reports once *)
  follow,     (* one further logical input, identified by clientId or failed reply id *)
  starts      (* number of turns started for that input *)

original == <<task, page, chats, request, run, reply, reports>>

vars == <<original, follow, starts>>

Init ==
  /\ follow = "absent" /\ starts = 0
  /\ task = "none"
  /\ page = "unpublished"
  /\ chats = 0
  /\ request = 0
  /\ run = "none"
  /\ reply = "none"
  /\ reports = 0

(* --- a task is created, with or without a project (board.ts `create`, index.ts) --- *)

\* A note left without a project: `ensure` finds no project and returns undefined (`chats.ts`),
\* so it can never own a chat and its page is always the snapshot.
BornANote ==
  /\ task = "none"
  /\ task' = "note"
  /\ UNCHANGED <<page, chats, request, run, reply, reports>>

BornInAProject ==
  /\ task = "none"
  /\ task' = "project"
  /\ UNCHANGED <<page, chats, request, run, reply, reports>>

(* --- the page, and the chat behind it (index.ts, chats.ts) --- *)

\* `show(id, "new")`: the board just created the task. It makes the chat and appends the request.
\* `shown.has(id)` returns first, so "new" is passed exactly once, and this is that once.
ShowAsNew ==
  /\ task = "project"
  /\ page = "unpublished"
  /\ chats = 0
  /\ page' = "published" /\ chats' = 1 /\ request' = 1
  /\ UNCHANGED <<task, run, reply, reports>>

\* `show(id, "restore")`: every task at startup, and any page opened later. It adopts or makes the
\* chat but appends no request — a restart must not look like a second creation.
ShowAsRestore ==
  /\ task = "project"
  /\ page = "unpublished"
  /\ page' = "published" /\ chats' = 1
  /\ UNCHANGED <<task, request, run, reply, reports>>

\* A page already published, shown again: `shown.has` returns and nothing is made.
ShowAgain ==
  /\ page = "published"
  /\ UNCHANGED vars

\* A note's page: `snapshot()` serves the transcript and writes nothing (`chats.ts`).
ShowTheSnapshot ==
  /\ task = "note"
  /\ page = "unpublished"
  /\ page' = "published"
  /\ UNCHANGED <<task, chats, request, run, reply, reports>>

\* The host restarts: rows stay, published pages go (register publishes them again).
Restart ==
  /\ page = "published"
  /\ page' = "unpublished"
  /\ UNCHANGED <<task, chats, request, run, reply, reports>>

(* --- a run, and the one row its report goes into (chats.ts) --- *)

\* `run_queued` reserves the reply before the worktree is opened, so a start that fails still has a
\* row to end — unless it returns early for want of a steward or a trigger row (`chats.ts`),
\* which is the `reply = "none"` case.
RunQueued ==
  /\ chats = 1
  /\ run = "none"
  /\ run' = "queued" /\ reply' \in {"streaming", "none"} /\ reports' = 0
  /\ UNCHANGED <<task, page, chats, request>>

\* A run scheduled for a task with no chat: only a note can be in that position, since a project's
\* page is published when the task is made, before anything is scheduled for it. `runEvent` returns
\* on the first line for want of an id (`chats.ts`), so nothing is written and nothing will
\* be when it ends either.
RunOnANote ==
  /\ task = "note"
  /\ run = "none"
  /\ run' = "queued" /\ reports' = 0
  /\ UNCHANGED <<task, page, chats, request, reply>>

\* `finish_task`: the summary is written into the row the run is streaming, or — with no row of its
\* own — into one it appends (`chats.ts`).
Reports ==
  /\ chats = 1
  /\ run = "queued"
  /\ reply \in {"streaming", "none"}
  /\ reply' = "reported" /\ reports' = 1
  /\ UNCHANGED <<task, page, chats, request, run>>

\* An ordinary answer ends the run without a report, as do failure and interruption.
RunEndedWithoutAReport ==
  /\ run = "queued"
  /\ reply = "streaming"
  /\ run' = "over" /\ reply' \in {"answered", "failed", "stopped"}
  /\ UNCHANGED <<task, page, chats, request, reports>>

\* A run ends with no reserved row: one failed row is written, and only when the last row is not
\* already a failure (`chats.ts`).
RunEndedWithNoRow ==
  /\ chats = 1
  /\ run = "queued"
  /\ reply = "none"
  /\ run' = "over" /\ reply' = "failed"
  /\ UNCHANGED <<task, page, chats, request, reports>>

\* The run behind a report ends. The row already carries the summary, so nothing is written.
RunEndedAfterAReport ==
  /\ run = "queued"
  /\ reply = "reported"
  /\ run' = "over"
  /\ UNCHANGED <<task, page, chats, request, reply, reports>>

\* A note's run ends. There is nowhere to write it, so nothing is written.
RunOnANoteEnded ==
  /\ task = "note"
  /\ run = "queued"
  /\ run' = "over"
  /\ UNCHANGED <<task, page, chats, request, reply, reports>>

\* A report for a run that left no row: `report` appends one steer row (`chats.ts`).
ReportWithNoRow ==
  /\ chats = 1
  /\ run = "none"
  /\ reply = "none"
  /\ reply' = "reported" /\ reports' = 1
  /\ UNCHANGED <<task, page, chats, request, run>>

\* A progress note, or the answer to a question: `append` needs a chat and throws without one
\* (`chats.ts`). It adds a row and touches nothing else.
NoteAdded ==
  /\ chats = 1
  /\ UNCHANGED vars

Idle == UNCHANGED vars

OriginalSteps ==
  \/ BornANote \/ BornInAProject
  \/ ShowAsNew \/ ShowAsRestore \/ ShowAgain \/ ShowTheSnapshot \/ Restart
  \/ RunQueued \/ RunOnANote \/ Reports \/ RunEndedWithoutAReport \/ RunEndedWithNoRow
  \/ RunEndedAfterAReport \/ RunOnANoteEnded \/ ReportWithNoRow \/ NoteAdded \/ Idle

\* One logical message, a follow-up during or after a reply, or a retry
\* after failure. A restart republishes the page without losing the queue or its identity.
QueueInput ==
  /\ chats = 1 /\ follow = "absent"
  /\ \/ run = "queued" /\ reply = "reported"
     \/ run = "over" /\ reply \in {"answered", "failed"}
  /\ follow' = "queued"
  /\ UNCHANGED <<original, starts>>

Redeliver ==
  /\ follow # "absent"
  /\ UNCHANGED vars

StartInput ==
  /\ follow = "queued" /\ run = "over"
  /\ follow' = "started" /\ starts' = starts + 1
  /\ UNCHANGED original

Next ==
  \/ /\ OriginalSteps /\ UNCHANGED <<follow, starts>>
  \/ QueueInput \/ Redeliver \/ StartInput

\* Every way a run can end is fair: a queued run left on its own would be a page stuck on "working".
Spec == Init /\ [][Next]_vars
  /\ WF_original(RunEndedWithoutAReport) /\ WF_original(RunEndedWithNoRow)
  /\ WF_vars(StartInput)
  /\ WF_original(RunEndedAfterAReport) /\ WF_original(RunOnANoteEnded)

(* ----------------------------------------------------------------------------------------------
 * INVARIANTS: what the tuple must never contradict.
 *)

\* `ensure` returns the chat it finds before making one (`chats.ts`), so a task is given a
\* chat at most once — not once per page, not once per restart.
ChatIsMadeOnce == chats <= 1

\* A note has no project, and a conversation is made of projects: it never owns a chat.
NoChatWithoutAProject == task = "note" => chats = 0

\* The request row lives inside a chat, and only a chat made as "new" has one.
RequestLivesInAChat == request <= chats

\* One run, one report: `reports` counts the current run's, and a new run starts it at 0. Two rows
\* for one run is the bug the merge set out to fix.
OneReportPerRun == reports <= 1

\* A report is written into the run's own row: nothing reports without that row saying so.
AReportIsTheReportedRow == reports = 1 => reply = "reported"

\* Without a chat there is nowhere to write a run's row, so none was written.
AChatlessTaskHasNoRunRow == chats = 0 => reply = "none"

\* Reading a note writes nothing: `snapshot` is a read, and a note's page is only ever that.
SnapshotWritesNothing == task = "note" /\ page = "published" => chats = 0 /\ request = 0

NoOverlap == starts > 0 => run = "over"
OneStartPerInput == starts <= 1

(* ----------------------------------------------------------------------------------------------
 * TEMPORAL: a queued run is not a trap.
 *)
\* Whatever happens to it — an answer, a report, a failure, an interruption — a queued run reaches an end,
\* which is what lets a page stop saying it is working.
AQueuedRunEnds == (run = "queued") ~> (run = "over")

\* Assume admission eventually succeeds and no one cancels the input.
InputEventuallyStarts == (follow = "queued") ~> (follow = "started")

================================================================================================
