------------------------------ MODULE SessionLifecycle ------------------------------
(*
 * Machine 3 of docs/state-machines.md: a session — the thing a runtime runs one turn in.
 *
 * Code this models:
 *   apps/host/src/sessions/index.ts   — the `Sessions` class and `Live`: `ensure` (1821), `of`
 *                                       (1808), `oneshot` (1901), `open`, `#openRuntime`,
 *                                       `#startSession`, `#letGo`, `#retire` (2600), `retireAgent`
 *                                       (2469), `clearConversation` (2430), `showAll`, `stop`,
 *                                       `detachRemote` (2232).
 *
 * `forTask` and the `task` door it made are gone (PR #76): a task has no session of its own any
 * more. Its execution chat is a conversation like any other (`tasks/chats.ts`), the session is the
 * member's chat session, and `task_id` is derived from `conversation.task_id` in `COLUMNS`. The
 * `purpose` value "task" still exists in the schema and in rows written before that, which the
 * chat adopts (`chats.ts`, `UPDATE session SET purpose = 'chat'`), but no door mints a new one —
 * `NoTaskPurposeIsMinted` below is the invariant that says so.
 *   apps/host/src/sessions/fold.ts    — `RunEnd`: how a turn ends.
 *   apps/host/src/conversations/engine.ts:1125, 532 — the events that enter it.
 *   apps/host/src/conversations/title.ts:361          — the naming oneshot.
 *   apps/host/src/migrations/0024-session-purpose.sql — the `purpose` column and its CHECK.
 *
 * The code declares no `SessionState` union: the state is a tuple of independent fields — the
 * row's `nativeId` and `retired`, and the `Live` object's `#turn`/`#gone`/`#detached` flags. The
 * model keeps that tuple and names the phase it amounts to, because those are the states that
 * matter and nothing in the code enumerates them. The two unions the code *does* declare are
 * modelled as they are: `purpose`, and whether an open continues the runtime's own session.
 *)

EXTENDS Naturals, TLC

CONSTANTS
  Machines,          (* where the agent runs: this host, or an SSH machine. *)
  Primary

VARIABLES
  phase,       (* "absent" | "row" | "open" | "running" | "gone" | "detached" | "retired" *)
  purpose,     (* `SessionPurpose`: "chat" | "task" | "naming" — index.ts:134. "task" is legacy. *)
  native,      (* `nativeId !== null`: a runtime session was opened for this row. *)
  resumed,     (* this open continued the runtime's own session instead of beginning one. *)
  machine      (* the agent's machine, or Primary. *)

vars == <<phase, purpose, native, resumed, machine>>

Init ==
  /\ phase = "absent"
  /\ purpose = "chat"
  /\ native = FALSE
  /\ resumed = FALSE
  /\ machine = Primary

(* --- two doors in, one purpose each (index.ts:1821, 1901) *)

\* `ensure(agent, conversation, cwd, previous)`. Every door that is not the naming oneshot makes a
\* chat row: a conversation's member, and a task's execution chat too, since the task's session is
\* that chat's.
EnsureChat ==
  /\ phase = "absent"
  /\ phase' = "row" /\ purpose' = "chat"
  /\ native' = FALSE /\ resumed' = FALSE
  /\ UNCHANGED machine

\* `previous = null`: a caller asking for a fresh session gets one even where the member already has
\* a live one, and the participant's `session_id` moves to it (index.ts:1841-1845). This is how a
\* rerun starts afresh, and the only way a member ends up with a second row.
EnsureFresh ==
  /\ phase \in {"row", "open", "running", "gone", "detached"}
  /\ purpose = "chat"
  /\ phase' = "row" /\ native' = FALSE /\ resumed' = FALSE
  /\ UNCHANGED <<purpose, machine>>

\* The naming oneshot. It runs on a machine like any other session, but it is never resumed and
\* never published: it exists for one turn and is retired in its own `finally` (index.ts:2025).
EnsureNaming ==
  /\ phase = "absent"
  /\ phase' = "row" /\ purpose' = "naming"
  /\ native' = FALSE /\ resumed' = FALSE
  /\ UNCHANGED machine

(* --- a row becomes a process (index.ts:2045-2131, 2908, 3012) *)

\* The first open of a row: a runtime session is created for it.
FirstOpen ==
  /\ phase = "row"
  /\ ~native
  /\ phase' = "open" /\ native' = TRUE /\ resumed' = FALSE
  /\ UNCHANGED <<purpose, machine>>

\* A row that already has a `nativeId` and is not a named one: the runtime's session continues.
\* A naming row is the exception — a oneshot begins again rather than resuming (index.ts:1979).
OpenResumed ==
  /\ phase = "row"
  /\ native
  /\ purpose # "naming"
  /\ phase' = "open" /\ resumed' = TRUE
  /\ UNCHANGED <<purpose, native, machine>>

\* The process ended between turns and the next turn reopens it once (index.ts:2127-2131).
ReopenAfterGone ==
  /\ phase = "gone"
  /\ purpose # "naming"
  /\ phase' = "open"
  /\ resumed' = native
  /\ UNCHANGED <<purpose, native, machine>>

StartTurn ==
  /\ phase = "open"
  /\ phase' = "running"
  /\ UNCHANGED <<purpose, native, resumed, machine>>

TurnEnded ==
  /\ phase = "running"
  /\ phase' = "open"
  /\ UNCHANGED <<purpose, native, resumed, machine>>

\* `Sessions.stop` (index.ts:2418-2419), from `conversations.stop` or `tasks.interrupt`.
Stopped ==
  /\ phase = "running"
  /\ phase' = "open"
  /\ UNCHANGED <<purpose, native, resumed, machine>>

\* The process died (`exited`, index.ts:1324-1329).
Exited ==
  /\ phase = "running"
  /\ phase' = "gone"
  /\ UNCHANGED <<purpose, native, resumed, machine>>

\* Ten minutes with no turn: the process is let go and the row stays (index.ts:1584-1590, 3214).
IdleRelease ==
  /\ phase \in {"open", "running"}
  /\ phase' = "row" /\ resumed' = FALSE
  /\ UNCHANGED <<purpose, native, machine>>

\* `detachRemote` (index.ts:2256): an SSH machine's session let go while its turn goes on there.
DetachRemote ==
  /\ phase = "running" /\ machine # Primary
  /\ phase' = "detached" /\ resumed' = FALSE
  /\ UNCHANGED <<purpose, native, machine>>

\* The machine says the session is over (index.ts:1208-1213).
MachineEnded ==
  /\ phase = "running" /\ machine # Primary
  /\ phase' = "gone" /\ resumed' = FALSE
  /\ UNCHANGED <<purpose, native, machine>>

\* `#retire` (2624), `retireAgent` (2493), `clearConversation` (2454) — and a naming oneshot's own
\* `finally`, which is the only one that can retire a running naming session.
Retire ==
  /\ phase \in {"row", "open", "gone", "detached"}
  /\ phase' = "retired" /\ resumed' = FALSE
  /\ UNCHANGED <<purpose, native, machine>>

RetireNaming ==
  /\ purpose = "naming"
  /\ phase \in {"open", "running"}
  /\ phase' = "retired" /\ resumed' = FALSE
  /\ UNCHANGED <<purpose, native, machine>>

\* index.ts:1856-1864, at startup: a naming row is retired rather than published; every other
\* unretired row is published and waits for its next open. This is where a host restart lands.
HostRestart ==
  (* `showAll` publishes the rows with `retired = 0` (index.ts:1862): a retired row is not one a
     restart brings back to life. *)
  /\ phase # "absent"
  /\ phase # "retired"
  /\ phase' = (IF purpose = "naming" THEN "retired" ELSE "row")
  /\ resumed' = FALSE
  /\ UNCHANGED <<purpose, native, machine>>

\* The agent is pinned to an SSH machine (`agent.machineId`, index.ts:1824-1831). Only then do the
\* two remote branches exist at all, so the model has to be able to reach that state for their
\* coverage to mean anything.
PinToAMachine ==
  /\ phase = "row"
  /\ purpose # "naming"
  /\ machine = Primary
  /\ machine' \in Machines \ {Primary}
  /\ UNCHANGED <<phase, purpose, native, resumed>>

Idle == UNCHANGED vars

Ends == TurnEnded \/ Stopped \/ Exited

Next ==
  \/ EnsureChat \/ EnsureFresh \/ EnsureNaming
  \/ FirstOpen \/ OpenResumed \/ ReopenAfterGone
  \/ StartTurn \/ TurnEnded \/ Stopped \/ Exited
  \/ IdleRelease \/ DetachRemote \/ MachineEnded
  \/ Retire \/ RetireNaming \/ HostRestart \/ PinToAMachine \/ Idle

Spec == Init /\ [][Next]_vars /\ WF_vars(Ends) /\ WF_vars(RetireNaming)

(* ----------------------------------------------------------------------------------------------
 * INVARIANTS: what the tuple must never contradict.
 *)

\* `#retire` takes the live entry away, so a retired row has no process and no open session.
RetiredIsNotRunning == phase = "retired" => ~resumed

\* `resumed` was decided by a `nativeId` that was already there (index.ts:2908, 3012): a session
\* the runtime never opened cannot be one that "continues".
ResumeNeedsAnOpenedSession == resumed => native

\* Every phase but `row` and `retired` has a runtime session behind it.
AnOpenRowHasASession == phase \in {"open", "running", "gone", "detached"} => native

\* The purpose is written at insert and never moved, and the database refuses anything else
\* (0024-session-purpose.sql:6-7).
PurposeIsSet == purpose \in {"chat", "task", "naming"}

\* No door makes a task's session any more (PR #76): `forTask` is gone, and the only writer of
\* `purpose = 'task'` left is the import of a chat that predates execution chats, which sets it
\* *back* to "chat" (`chats.ts`). So a session this host opens is a chat's or the naming one's.
NoTaskPurposeIsMinted == purpose # "task"

\* A fresh row is made only for a conversation's member: the naming oneshot never asks for one,
\* and an SSH-pinned agent's row is still the same table's (index.ts:1821-1873).
FreshRowsAreChats == phase = "row" => purpose \in {"chat", "naming"}

\* An SSH-only phase cannot happen on this host: `#machineNamed` returns null for the primary
\* (index.ts:1824-1831), so `remote` is never set and the two branches are shut.
RemoteOnlyOnAMachine == phase = "detached" => machine # Primary

(* ----------------------------------------------------------------------------------------------
 * UNREACHABLE, as invariants that hold.
 *)

\* The naming oneshot is never resumed (index.ts:1979, 2025): a title is written once, on a
\* session that was made for it. A resumed naming session would be a title written into a chat's
\* own session.
NamingIsOneshot == purpose = "naming" => ~resumed

\* A naming row is retired by its own `finally`; a host restart retires the rest (index.ts:1857).
\* So a naming row is never one a client follows.
NamingIsNotPublished == purpose = "naming" => phase # "detached"

(* ----------------------------------------------------------------------------------------------
 * TEMPORAL: a turn is not a trap, and retirement is final.
 *)
ATurnEnds == (phase = "running") ~> (phase # "running")

\* `#retire` sets `retired = 1` and no door opens a retired row again: a chat that moved on gets a
\* new row instead (`#replace`, index.ts:3193). A retired row staying retired is the whole promise
\* of retiring it, and a door that reopened one would fail here.
RetireIsFinal == (phase = "retired") ~> [](phase = "retired")

================================================================================================
