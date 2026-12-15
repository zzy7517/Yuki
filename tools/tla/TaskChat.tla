------------------------------ MODULE TaskChat ------------------------------
(*
 * Machine 10 of docs/state-machines.md: a task's execution chat — the conversation a task's
 * transcript lives in, and the only thing that writes to it.
 *
 * Code this models:
 *   apps/host/src/tasks/chats.ts:29     — `ensure(taskId, mode)`: the lazy creation, and the two
 *                                         modes ("new" appends the task request, "restore" copies a
 *                                         chat that predates execution chats).
 *   apps/host/src/tasks/chats.ts:125    — `snapshot()`: the read-only transcript a task with no
 *                                         project gets instead of a conversation.
 *   apps/host/src/tasks/chats.ts:138    — `report()`: `finish_task`'s summary, written into the
 *                                         reply the run is already streaming when there is one.
 *   apps/host/src/tasks/chats.ts:164    — `append()`: a progress note, which needs a chat.
 *   apps/host/src/tasks/chats.ts:188    — `runEvent()`: `run_queued` reserves a reply before the
 *                                         worktree exists; `run_failed`/`run_interrupted` ends that
 *                                         same row, or writes one failed row when there is none.
 *   apps/host/src/tasks/index.ts:1092   — `show()`: one page per task, idempotent, published once.
 *   apps/host/src/tasks/index.ts:1143   — the board's `created` event, the only caller passing "new".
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
  reply,      (* "none" | "streaming" | "reported" | "failed" | "stopped" *)
  reports     (* how many rows a report was written into; one run reports once *)

vars == <<task, page, chats, request, run, reply, reports>>

Init ==
  /\ task = "none"
  /\ page = "unpublished"
  /\ chats = 0
  /\ request = 0
  /\ run = "none"
  /\ reply = "none"
  /\ reports = 0

(* --- a task is created, with or without a project (board.ts `create`, index.ts:1143) --- *)

\* A note left without a project: `ensure` finds no project and returns undefined (`chats.ts:38-52`),
\* so it can never own a chat and its page is always the snapshot.
BornANote ==
  /\ task = "none"
  /\ task' = "note"
  /\ UNCHANGED <<page, chats, request, run, reply, reports>>

BornInAProject ==
  /\ task = "none"
  /\ task' = "project"
  /\ UNCHANGED <<page, chats, request, run, reply, reports>>

(* --- the page, and the chat behind it (index.ts:1092, chats.ts:29) --- *)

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

\* A note's page: `snapshot()` serves the transcript and writes nothing (`chats.ts:125`).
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

(* --- a run, and the one row its report goes into (chats.ts:138, 188) --- *)

\* `run_queued` reserves the reply before the worktree is opened, so a start that fails still has a
\* row to end — unless it returns early for want of a steward or a trigger row (`chats.ts:196-199`),
\* which is the `reply = "none"` case.
RunQueued ==
  /\ chats = 1
  /\ run = "none"
  /\ run' = "queued" /\ reply' \in {"streaming", "none"} /\ reports' = 0
  /\ UNCHANGED <<task, page, chats, request>>

\* A run scheduled for a task with no chat: only a note can be in that position, since a project's
\* page is published when the task is made, before anything is scheduled for it. `runEvent` returns
\* on the first line for want of an id (`chats.ts:189-190`), so nothing is written and nothing will
\* be when it ends either.
RunOnANote ==
  /\ task = "note"
  /\ run = "none"
  /\ run' = "queued" /\ reports' = 0
  /\ UNCHANGED <<task, page, chats, request, reply>>

\* `finish_task`: the summary is written into the row the run is streaming, or — with no row of its
\* own — into one it appends (`chats.ts:150-160`).
Reports ==
  /\ chats = 1
  /\ run = "queued"
  /\ reply \in {"streaming", "none"}
  /\ reply' = "reported" /\ reports' = 1
  /\ UNCHANGED <<task, page, chats, request, run>>

\* The run ends without a report: the same row is ended as failed or stopped (`chats.ts:200-210`).
RunEndedWithoutAReport ==
  /\ run = "queued"
  /\ reply = "streaming"
  /\ run' = "over" /\ reply' \in {"failed", "stopped"}
  /\ UNCHANGED <<task, page, chats, request, reports>>

\* A run ends with no reserved row: one failed row is written, and only when the last row is not
\* already a failure (`chats.ts:211-220`).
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

\* A report for a run that left no row: `report` appends one steer row (`chats.ts:150-152`).
ReportWithNoRow ==
  /\ chats = 1
  /\ run = "none"
  /\ reply = "none"
  /\ reply' = "reported" /\ reports' = 1
  /\ UNCHANGED <<task, page, chats, request, run>>

\* A progress note, or the answer to a question: `append` needs a chat and throws without one
\* (`chats.ts:168-171`). It adds a row and touches nothing else.
NoteAdded ==
  /\ chats = 1
  /\ UNCHANGED vars

Idle == UNCHANGED vars

Next ==
  \/ BornANote \/ BornInAProject
  \/ ShowAsNew \/ ShowAsRestore \/ ShowAgain \/ ShowTheSnapshot \/ Restart
  \/ RunQueued \/ RunOnANote \/ Reports \/ RunEndedWithoutAReport \/ RunEndedWithNoRow
  \/ RunEndedAfterAReport \/ RunOnANoteEnded \/ ReportWithNoRow \/ NoteAdded \/ Idle

\* Every way a run can end is fair: a queued run left on its own would be a page stuck on "working".
Spec == Init /\ [][Next]_vars
  /\ WF_vars(RunEndedWithoutAReport) /\ WF_vars(RunEndedWithNoRow)
  /\ WF_vars(RunEndedAfterAReport) /\ WF_vars(RunOnANoteEnded)

(* ----------------------------------------------------------------------------------------------
 * INVARIANTS: what the tuple must never contradict.
 *)

\* `ensure` returns the chat it finds before making one (`chats.ts:30-31`), so a task is given a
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

(* ----------------------------------------------------------------------------------------------
 * TEMPORAL: a queued run is not a trap.
 *)
\* Whatever happens to it — a report, a failure, an interruption — a queued run reaches an end,
\* which is what lets a page stop saying it is working.
AQueuedRunEnds == (run = "queued") ~> (run = "over")

================================================================================================
