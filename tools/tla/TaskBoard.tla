------------------------------ MODULE TaskBoard ------------------------------
(*
 * Machine 4 of docs/state-machines.md: a task's status on the board.
 *
 * Code this models:
 *   apps/host/src/tasks/status.ts    — the seven statuses and what each is worth (`workable`,
 *                                      `finished`, 20-42).
 *   apps/host/src/tasks/board.ts     — `update` (1373), `create` (503-505), the parent refusal
 *                                      (625-635), `archive` (985-1002), `unarchive` (1048-1050),
 *                                      `archiveStale` (1081-1108), the derivation (1145-1150,
 *                                      1303-1325), `blockOnCancelled` (915).
 *   apps/host/src/tasks/graph.ts     — `stateOf` (263), `gate` (272-285), `derive` (222-232),
 *                                      `DERIVATION` (138-144).
 *   apps/host/src/tasks/runner.ts    — `in_progress` on a start (1822), `finish_task` (1109-1110),
 *                                      the queue pass that parks on a dependency (1272-1316).
 *   apps/host/src/tasks/questions.ts — `ask_user` (302), the answer (328, 383), the cancel (419).
 *   apps/host/src/tasks/store.ts     — a timeline row on an archived task unarchives it (745-768).
 *   packages/client-contracts/src/tasks.ts:31-40 — `TASK_STATUSES`.
 *
 * The board has seven statuses, not the five a backlog→review story suggests: `blocked` and
 * `cancelled` are statuses of their own and `in_progress`/`in_review` are the two that carry a
 * run. Beside the status sit three things the guards are really about — `archived`, whether the
 * task is a parent (whose status is derived), and the dependency gate — plus the agent's
 * `ask_user` question, which is what most `blocked` tasks are waiting on.
 *
 * A note the model records and the docs repeat: a *user* move is deliberately unconstrained
 * (board.ts:1373 validates the name and nothing else; the menu offers all seven), so
 * "review only from doing" is a rule of the run, not of the board. The invariants below are
 * written at the strength the code has, not the strength a diagram would like.
 *)

EXTENDS Naturals, FiniteSets, TLC

CONSTANTS
  Nothing,        (* the "no previous status" value. *)
  Days            (* the quiet period after which a finished task is archived. *)

Statuses == {"backlog", "todo", "in_progress", "in_review", "later", "done", "blocked", "cancelled"}

Workable(s) == s \in {"todo", "in_progress", "in_review", "done", "blocked"}
Finished(s) == s \in {"done", "cancelled"}

Derivation == {"done", "in_progress", "blocked", "todo"}
Reasons == {"none", "dependency_cancelled", "recomputed", "subtasks", "all_cancelled"}
Questions == {"none", "pending", "answered", "canceled"}

VARIABLES
  status, from, by, archived, parent, reason, gate, runs, rows, quiet, question

vars == <<status, from, by, archived, parent, reason, gate, runs, rows, quiet, question>>

Init ==
  /\ status = "todo"
  /\ from = Nothing
  /\ by = "user"
  /\ archived = FALSE
  /\ parent = FALSE
  /\ reason = "none"
  /\ gate = "resolved"
  /\ runs = 0
  /\ rows = 1
  /\ quiet = 0
  /\ question = "none"

\* board.ts:503-505 — a task is born `todo` or `backlog` and `create` throws otherwise.
Create(s) ==
  /\ from = Nothing
  /\ s \in {"todo", "backlog"}
  /\ status' = s
  /\ rows' = (IF rows < 3 THEN rows + 1 ELSE rows)
  /\ UNCHANGED <<from, by, archived, parent, reason, gate, runs, quiet, question>>

\* board.ts:1373 — any status to any other; the name is validated and nothing else. A parent is
\* refused unless the move is a cancellation of the whole tree (625-635).
Move(s) ==
  /\ s \in Statuses
  /\ s # status
  /\ ~parent
  /\ ~archived
  /\ status' = s
  /\ from' = status
  /\ by' = "user"
  /\ runs' = (IF Finished(s) THEN 0 ELSE runs)
  /\ reason' = "none"
  /\ question' = (IF s \in {"blocked", "later"} THEN question ELSE "none")
  /\ UNCHANGED <<archived, parent, gate, rows, quiet>>

\* board.ts `recordMessage` — only a user message on a `later` task moves it back to `in_progress`.
UserRepliesInLater ==
  /\ status = "later"
  /\ ~parent
  /\ ~archived
  /\ status' = "in_progress"
  /\ from' = "later"
  /\ by' = "user"
  /\ runs' = 1
  /\ reason' = "none"
  /\ question' = (IF question = "pending" THEN "answered" ELSE question)
  /\ UNCHANGED <<archived, parent, gate, rows, quiet>>

\* runner.ts:1822 — a run starts and takes the task to `in_progress`. `blocked` is workable
\* (status.ts:25), so a comment on a blocked task starts one there too: the edge the code has and
\* a five-state diagram does not.
RunStarts ==
  /\ Workable(status)
  /\ status # "in_progress"
  /\ ~parent
  /\ ~archived
  (* A run does not start while a person owes an answer: the question is what the task is blocked
     on, and answering it is what resumes the run (questions.ts:383). *)
  /\ question # "pending"
  /\ status' = "in_progress"
  /\ from' = status
  /\ by' = "run"
  /\ runs' = 1
  /\ UNCHANGED <<archived, parent, reason, gate, rows, quiet, question>>

\* TaskBoard.runEvent moves a settled answer into review. TaskRunner.submit can also report a block.
Finishes(s) ==
  /\ s \in {"in_review", "blocked"}
  /\ status = "in_progress"
  /\ runs = 1
  /\ ~parent
  /\ status' = s
  /\ from' = status
  /\ by' = "run"
  /\ reason' = (IF s = "blocked" THEN "subtasks" ELSE "none")
  /\ question' = (IF s = "blocked" THEN question ELSE "none")
  /\ runs' = 0
  /\ UNCHANGED <<archived, parent, gate, rows, quiet>>

\* runner.ts `submit` — finishing a run that was already moved to `later` leaves it in `later`.
FinishesWhileLater ==
  /\ status = "later"
  /\ runs = 1
  /\ ~parent
  /\ runs' = 0
  /\ UNCHANGED <<status, from, by, archived, parent, reason, gate, rows, quiet, question>>

\* questions.ts `ask` — asking while the task is already `later` records the question without leaving `later`.
AskUserWhileLater ==
  /\ status = "later"
  /\ runs = 1
  /\ ~parent
  /\ ~archived
  /\ question = "none"
  /\ question' = "pending"
  /\ runs' = 0
  /\ UNCHANGED <<status, from, by, archived, parent, reason, gate, rows, quiet>>

\* questions.ts:302 `ask_user` — the agent needs a person, so the task is blocked on one.
AskUser ==
  /\ status = "in_progress"
  /\ ~parent
  /\ ~archived
  /\ question = "none"
  /\ status' = "blocked"
  /\ from' = status
  /\ by' = "run"
  /\ reason' = "subtasks"
  /\ question' = "pending"
  /\ runs' = 0
  /\ UNCHANGED <<archived, parent, gate, rows, quiet>>

\* runner.ts `submit` — finishing a run that was already moved to `later` leaves it in `later`.
FinishesWhileLater ==
  /\ status = "later"
  /\ runs = 1
  /\ ~parent
  /\ runs' = 0
  /\ UNCHANGED <<status, from, by, archived, parent, reason, gate, rows, quiet, question>>

\* questions.ts `ask` — asking while the task is already `later` records the question without leaving `later`.
AskUserWhileLater ==
  /\ status = "later"
  /\ runs = 1
  /\ ~parent
  /\ ~archived
  /\ question = "none"
  /\ question' = "pending"
  /\ runs' = 0
  /\ UNCHANGED <<status, from, by, archived, parent, reason, gate, rows, quiet>>

\* questions.ts:328, 383 — checked to be `pending`, then answered, and the work resumes.
Answered ==
  /\ ((status = "blocked" /\ reason = "subtasks") \/ status = "later")
  /\ question = "pending"
  /\ ~parent
  /\ ~archived
  /\ status' = "in_progress"
  /\ from' = status
  /\ by' = "user"
  /\ reason' = "none"
  /\ question' = "answered"
  /\ runs' = 1
  /\ UNCHANGED <<archived, parent, gate, rows, quiet>>

\* questions.ts:419 — the question is cancelled when the board moves on under it. Nobody is left
\* waiting on an answer that can no longer arrive.
CancelQuestion ==
  /\ question = "pending"
  /\ question' = "canceled"
  /\ status' = (IF status = "blocked" THEN "todo" ELSE status)
  /\ from' = status
  /\ by' = "run"
  /\ reason' = "none"
  /\ UNCHANGED <<archived, parent, gate, runs, rows, quiet>>

\* The answer to a question on an archived task: the shape that would hand a person's answer to
\* nothing. `Archive` cancels what was waiting on the task (board.ts:985-1002), so this cannot
\* happen — and TLC's coverage reports it as an action no reachable behaviour takes.
AnswerArchivedQuestion ==
  /\ archived
  /\ question = "pending"
  /\ question' = "answered"
  /\ UNCHANGED <<status, from, by, archived, parent, reason, gate, runs, rows, quiet>>

\* board.ts:915 — a dependency was cancelled under it, so it is blocked and says which reason.
BlockOnCancelled ==
  /\ gate = "broken"
  /\ status # "blocked"
  /\ status # "later"
  /\ status' = "blocked"
  /\ from' = status
  /\ by' = "run"
  /\ reason' = "dependency_cancelled"
  /\ UNCHANGED <<archived, parent, gate, runs, rows, quiet, question>>

\* board.ts:1369-1379 — the graph is whole again, so it goes back to `todo` and a run.
UnblockWhenGateHeals ==
  /\ status = "blocked"
  /\ reason = "dependency_cancelled"
  /\ gate # "broken"
  /\ status' = "todo"
  /\ from' = status
  /\ by' = "run"
  /\ reason' = "none"
  /\ UNCHANGED <<archived, parent, gate, runs, rows, quiet, question>>

\* graph.ts:272-285 — the gate moves as edges resolve and cancellations land.
GateMoves(to) ==
  /\ to \in {"resolved", "waiting", "broken"}
  /\ to # gate
  /\ gate' = to
  /\ UNCHANGED <<status, from, by, archived, parent, reason, runs, rows, quiet, question>>

\* board.ts:1303-1325 — a parent's status is its children's, recomputed on every child change. A
\* cancelled parent is left alone: the user's cancellation is not overruled by a derivation.
Derive ==
  /\ parent
  /\ ~archived
  /\ status # "cancelled"
  /\ \E d \in Derivation: status' = d
  /\ from' = status
  /\ by' = "derived"
  /\ UNCHANGED <<archived, parent, reason, gate, runs, rows, quiet, question>>

\* A subtask is added (tasks.setParent). The parent's status becomes a derivation of its children
\* at that moment (board.ts:1303-1325), which is also why a run never reports on a parent.
BecomesParent ==
  /\ ~parent
  /\ ~archived
  (* A subtask cannot arrive under a live run: the status the parent would then be derived into
     would be reporting on work that is still going, and a task waiting on a person cannot be
     re-derived under them. board.setParent refuses both. *)
  /\ runs = 0
  /\ question # "pending"
  /\ parent' = TRUE
  /\ \E d \in Derivation: status' = d
  /\ from' = status
  /\ by' = "derived"
  /\ UNCHANGED <<archived, reason, gate, runs, rows, quiet, question>>

\* board.ts:985-1002 — archiving stops the runs first, never touches the status, and cancels what
\* was waiting on the task.
Archive ==
  /\ ~archived
  /\ runs = 0
  /\ archived' = TRUE
  /\ question' = (IF question = "pending" THEN "canceled" ELSE question)
  /\ UNCHANGED <<status, from, by, parent, reason, gate, runs, rows, quiet>>

Unarchive ==
  /\ archived
  /\ archived' = FALSE
  /\ UNCHANGED <<status, from, by, parent, reason, gate, runs, rows, quiet, question>>

\* store.ts:745-768 — a timeline row on an archived task puts it back on the board. That is the
\* code's answer to "nothing may arrive on an archived task": the row is why it is no longer one.
AppendRow ==
  /\ rows' = (IF rows < 3 THEN rows + 1 ELSE rows)
  /\ archived' = FALSE
  /\ UNCHANGED <<status, from, by, parent, reason, gate, runs, quiet, question>>

\* board.ts:1081-1108 — a finished task, quiet long enough and with no run going, is archived by
\* the host itself.
ArchiveStale ==
  /\ Finished(status)
  /\ runs = 0
  /\ quiet >= Days
  /\ ~archived
  /\ archived' = TRUE
  /\ question' = (IF question = "pending" THEN "canceled" ELSE question)
  /\ UNCHANGED <<status, from, by, parent, reason, gate, runs, rows, quiet>>

Tick ==
  /\ quiet' = (IF quiet < 3 THEN quiet + 1 ELSE quiet)
  /\ UNCHANGED <<status, from, by, archived, parent, reason, gate, runs, rows, question>>

Idle == UNCHANGED vars

Next ==
  \/ \E s \in {"todo", "backlog"}: Create(s)
  \/ \E s \in Statuses: Move(s)
  \/ UserRepliesInLater
  \/ RunStarts
  \/ \E s \in {"in_review", "blocked"}: Finishes(s)
  \/ FinishesWhileLater
  \/ AskUser \/ AskUserWhileLater \/ Answered \/ CancelQuestion \/ AnswerArchivedQuestion
  \/ BlockOnCancelled \/ UnblockWhenGateHeals
  \/ \E to \in {"resolved", "waiting", "broken"}: GateMoves(to)
  \/ Derive \/ BecomesParent
  \/ Archive \/ Unarchive \/ AppendRow \/ ArchiveStale
  \/ Tick \/ Idle

Ends ==
  (\E s \in {"in_review", "blocked"}: Finishes(s))
  \/ FinishesWhileLater
  \/ AskUser
  \/ AskUserWhileLater

Spec ==
  Init /\ [][Next]_vars
  /\ WF_vars(Ends)
  /\ WF_vars(CancelQuestion)

(* ----------------------------------------------------------------------------------------------
 * INVARIANTS: what the board must never show. Each is written at the strength the code has.
 *)

\* The story's rule, at the strength the code gives it: the host's own move into review is from a
\* finished run and nothing else.
ReviewFromARunStartsFromWork ==
  (status = "in_review" /\ by = "run") => from = "in_progress"

\* A `blocked` the host made says what it is blocked on, because only that reason un-blocks it
\* (board.ts:1368-1379). A user may move a task to `blocked` by hand with no reason, and then it
\* is a plain move back.
BlockedByTheHostSaysWhy == (status = "blocked" /\ by = "run") => reason # "none"

\* Only a user cancels work. `DERIVATION` has no `cancelled` (graph.ts:138-144), so a parent's
\* status is never derived into one.
CancelledIsTheUsers == (status = "cancelled" /\ by = "derived") => FALSE

\* Only a user parks a task in `later`; runs and parent derivations never move a task there.
LaterIsTheUsers == (status = "later" /\ by \in {"run", "derived"}) => FALSE

\* A question waits on a person only while the task is blocked or parked in later, and an answer is
\* only ever for a question that was still waiting (questions.ts:328).
QuestionWaitsOnlyOnABlockedTask ==
  question = "pending" => status \in {"blocked", "later"} \/ archived

\* `finish_task` stops the run (runner.ts:1109-1110).
FinishedHasNoRuns == Finished(status) => runs = 0

(* ----------------------------------------------------------------------------------------------
 * UNREACHABLE, as invariants that hold: these are the three claims the docs lean on.
 *)

\* A run never runs a parent (runner.ts:1821 refuses one), so `in_progress` on a parent can only
\* be a derivation.
ParentIsNotRunByARun == parent => ~(status = "in_progress" /\ by = "run")

\* `create` accepts two statuses and throws otherwise (board.ts:504): nothing is born in review.
BornTodoOrBacklog == from = Nothing => status \in {"todo", "backlog"}

\* Nothing is archived while a run of it goes: `archive` stops them first (board.ts:985-1002).
ArchivedHasNoRun == archived => runs = 0

(* ----------------------------------------------------------------------------------------------
 * TEMPORAL: a run is not a trap, and a dependency block heals by itself.
 *)
ARunEnds == (status = "in_progress" /\ runs = 1) ~> (status # "in_progress")

\* A question is not left hanging: whatever happens to the board under it, the host cancels it
\* rather than leaving a person's answer owed for ever (questions.ts:419). Note what is *not*
\* claimed here, because the code does not give it: a `dependency_cancelled` block is un-blocked
\* the moment the gate is whole (board.ts:1369-1379), but the dependency may be cancelled again,
\* so "a blocked task always moves on" is false in this code and would have been a fiction here.
QuestionIsNotLeftHanging ==
  (question = "pending") ~> (question # "pending")

==============================================================================================
