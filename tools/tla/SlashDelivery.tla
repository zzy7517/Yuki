------------------------------ MODULE SlashDelivery ------------------------------
(*
 * How one thing a person types in a chat is delivered.
 *
 * Code this models:
 *   apps/client/src/pages/chat/composer.tsx — `send` (454-516) and `sendMode` (324-325).
 *     Exact `/clear` and `/new`, with no files, reset the session here and are not sent.
 *     The wire mode is `queue` only when the user picked queue AND someone is replying.
 *   apps/host/src/conversations/slash.ts — `runtimeSlash`, `bareCompact`.
 *     `/clear` and `/new` (with or without words after them) are not runtime commands.
 *     A newline is ordinary talk. Anything else that is one `/name` is a runtime command.
 *   apps/host/src/conversations/engine.ts — `send` (335-479), `#joinable` (508-518),
 *     `#execute` (1240-1280).
 *     A runtime command does not join the turn already going.
 *     On a brand-new session the transcript is handed over, and the command is not executed.
 *     Bare `/compact` calls `Session.compact` when the runtime has it; otherwise the text
 *     is a prompt. A slash the runtime rejected as a steer becomes the next reply.
 *
 * `landed` is where those words end. The invariants are the rules above, written so they do
 * not mention the operator that implements them: if the operator and a rule disagree, TLC
 * says which input broke the rule.
 *)

EXTENDS TLC

VARIABLES
  shape,      (* what was typed *)
  files,      (* the message carries a file *)
  place,      (* direct chat, or a group *)
  picked,     (* the control the user left on: steer or queue *)
  turn,       (* idle, a joinable reply, or a reply that already reported *)
  canSteer,   (* the runtime accepted a steer *)
  canCompact, (* the runtime has Session.compact *)
  canHold,    (* the runtime accepted Session.queue *)
  fresh,      (* the session has not held this chat's messages yet *)
  canReset,   (* this chat may reset its context *)
  landed

vars == <<shape, files, place, picked, turn, canSteer, canCompact, canHold, fresh, canReset, landed>>

Shapes == {
  "blank", "talk", "clear", "new", "clearArg",
  "compact", "compactArg", "slash", "multi"
}
Places == {"direct", "group"}
Picked == {"steer", "queue"}
Turns == {"idle", "joinable", "reported"}
Landings == {
  "refused", "reset", "compacted", "slashPrompt", "queued", "steered", "prompted"
}

\* composer.tsx:474-483 — exact, no files, and the chat is allowed to reset.
HostReset(s, f, reset) ==
  /\ ~f
  /\ s \in {"clear", "new"}
  /\ reset

\* slash.ts `runtimeSlash`: one slash command, direct, no files. Host commands are absent.
RuntimeSlash(s, f, p) ==
  /\ p = "direct"
  /\ ~f
  /\ s \in {"compact", "compactArg", "slash"}

ChatLand(s, f, p, pick, t, steer, compact, hold, isFresh, reset) ==
  IF s = "blank" /\ ~f
  THEN "refused"
  ELSE IF HostReset(s, f, reset)
  THEN "reset"
  \* engine.ts:1248-1252 — a new session is given the transcript, not the command.
  ELSE IF RuntimeSlash(s, f, p) /\ isFresh
  THEN "prompted"
  \* engine.ts:1280 — bare `/compact` and the runtime can compact.
  ELSE IF RuntimeSlash(s, f, p) /\ s = "compact" /\ compact
  THEN "compacted"
  \* a runtime command that is not compact-by-API: the text is the prompt. It does not steer.
  ELSE IF RuntimeSlash(s, f, p)
  THEN "slashPrompt"
  \* composer sendMode is queue only while someone is replying and the user picked it.
  ELSE IF t = "joinable" /\ pick = "queue" /\ hold
  THEN "queued"
  ELSE IF t = "joinable" /\ pick = "queue"
  THEN "prompted"
  \* engine.ts:392-394 — join only when there is no runtime command and the mode is not queue.
  ELSE IF t = "joinable" /\ steer
  THEN "steered"
  ELSE "prompted"

Init ==
  /\ shape = "talk"
  /\ files = FALSE
  /\ place = "direct"
  /\ picked = "steer"
  /\ turn = "idle"
  /\ canSteer = FALSE
  /\ canCompact = FALSE
  /\ canHold = FALSE
  /\ fresh = FALSE
  /\ canReset = FALSE
  /\ landed = "prompted"

Dispatch ==
  \E s \in Shapes, f \in BOOLEAN, p \in Places, pick \in Picked, t \in Turns,
     steer \in BOOLEAN, compact \in BOOLEAN, hold \in BOOLEAN,
     isFresh \in BOOLEAN, reset \in BOOLEAN:
       /\ shape' = s
       /\ files' = f
       /\ place' = p
       /\ picked' = pick
       /\ turn' = t
       /\ canSteer' = steer
       /\ canCompact' = compact
       /\ canHold' = hold
       /\ fresh' = isFresh
       /\ canReset' = reset
       /\ landed' = ChatLand(s, f, p, pick, t, steer, compact, hold, isFresh, reset)

Next == Dispatch

Spec == Init /\ [][Next]_vars

\* Nothing to say is refused. A file with no words is still a message.
RefusedMeansNothingToSay ==
  landed = "refused" <=> shape = "blank" /\ ~files

\* `/clear` and `/new` reset here. Words after the name, a file, or no permission: they do not.
ResetIsTheHostCommand ==
  landed = "reset" <=> HostReset(shape, files, canReset)

\* Session.compact is bare `/compact` on a direct chat whose session already holds the transcript.
CompactIsBareAndAvailable ==
  landed = "compacted" <=>
    place = "direct" /\ ~files /\ ~fresh /\ shape = "compact" /\ canCompact

\* A slash command is not steered into the turn already going.
SlashDoesNotJoin ==
  landed = "steered" => ~RuntimeSlash(shape, files, place)

\* Picking queue while someone is replying does not steer.
QueueDoesNotSteer ==
  landed = "steered" => ~(turn = "joinable" /\ picked = "queue")

SteerNeedsTheTurn ==
  landed = "steered" => turn = "joinable" /\ canSteer

\* Host commands are never executed as a runtime slash, even when reset is unavailable.
HostNamesStayOutOfTheRuntimeMenu ==
  shape \in {"clear", "new", "clearArg"} => landed \notin {"compacted", "slashPrompt"}

\* A command on a session that has not yet been given the transcript is ordinary talk.
FreshSlashIsTranscript ==
  place = "direct" /\ ~files /\ fresh /\ shape \in {"compact", "compactArg", "slash"}
    => landed = "prompted"

WordsArePlaced == landed \in Landings

=============================================================================
