------------------------------ MODULE AgentOccupancy ------------------------------
(*
 * Machine of docs/state-machines.md §17.1: one agent in one project, and which of the project's
 * chats has it (ADR-0004).
 *
 * Code this models:
 *   apps/host/src/conversations/engine.ts — `send`: the `clientId` is asked before anything else,
 *     then the chat's own turn (`joinable`: a turn under way there that is not stopping), then
 *     `busyElsewhere`, which is asked in the same synchronous step that writes the rows, so a
 *     refused message leaves no row behind, and asked again where a join that did not land falls
 *     back to a reply of its own; `#answerIn` and `speakFor`: a turn answering a request
 *     of another agent writes no reply row, and holds the agent in the project all the same
 *     (`#answering`); `deliver`: an answer from another agent brought to a chat writes a reply
 *     waiting there, whatever else is in flight; `inSequence` and `inContext`: what was accepted
 *     for one agent in a project runs one turn at a time, in the order it was accepted.
 *   apps/host/src/conversations/store.ts — `IN_FLIGHT`: queued, working, waiting_for_input,
 *     stopping.
 *   A task's execution chat is not one of the project's chats here: a task's session is its own.
 *
 * Two chats of one project, "main" and "topic", and one agent. `reply[c]` is that agent's reply
 * row in chat c; several replies waiting in one chat are folded into that one. Accepted and not
 * begun is `queued`; a turn under way is `working`, `waiting` (the runtime asked the person
 * something) or `stopping`. `speaking` is a turn of the agent's answering a request of another
 * agent: it speaks as the project's main chat, or as no chat where the project has none (`door`),
 * and holds the agent as a turn does. `held(c)` is whether the agent is held in chat c.
 *
 * An older host could leave one accepted in each chat, so `Init` allows it. After `Init`, what
 * puts the agent in two chats at once is `Arrives` only: an answer brought to a chat while the
 * agent works in another waits there, where the person can see it, and never runs beside the turn
 * under way (`Start`).
 *)

EXTENDS FiniteSets, Naturals, TLC

VARIABLES
  reply,     (* [Chats -> Replies]: the agent's in-flight reply row in each chat *)
  seq,       (* [Chats -> 0..]: when the reply in that chat was accepted; 0 where there is none *)
  nextSeq,   (* the next acceptance number *)
  accepted,  (* reply rows accepted so far *)
  ended,     (* turns that ended by the agent's own word *)
  failed,    (* replies that ended otherwise: failed, stopped, never begun, host stopped under *)
  event,     (* what happened last *)
  chat,      (* the chat it happened in *)
  again,     (* (send) the same clientId as a message this chat already has *)
  mode,      (* (send) steer or queue *)
  landed,    (* what the host did *)
  speaking,  (* the agent's turn answering a request of another agent is under way, or is to end *)
  door       (* "main": the project's main chat, which such a turn speaks as; "none": it has none *)

Chats == {"main", "topic"}
Other(c) == IF c = "main" THEN "topic" ELSE "main"
Started == {"working", "waiting", "stopping"}
Flying == {"queued"} \union Started
Replies == {"none"} \union Flying

Events == {"none", "send", "arrive", "asked", "answered", "start", "ask", "end", "host-stopped",
           "answer", "stop", "rewind"}
Landings == {"nothing-yet", "same-message", "joined", "queued-behind", "refused", "accepted",
             "started", "asked", "resumed", "ended", "host-stopped", "answered", "not-yours",
             "nothing-waiting", "stopping", "nothing-to-stop", "refused-rewind", "brought",
             "taken", "let-go"}

\* Whether the agent is held in chat c: by a reply row in flight there, or by a turn answering a
\* request that speaks as that chat (as none, when the project has no main chat: then in every chat).
Held(c) == reply[c] \in Flying \/ (speaking /\ (door = "none" \/ c = door))

vars == <<reply, seq, nextSeq, accepted, ended, failed, event, chat, again, mode, landed,
          speaking, door>>

\* What a host that stopped under work may have left: nothing, or one accepted reply in a chat.
Init ==
  /\ reply \in [Chats -> {"none", "queued"}]
  /\ seq \in [Chats -> 0..2]
  /\ \A c \in Chats : (reply[c] = "none" <=> seq[c] = 0) /\ (reply[c] = "queued" <=> seq[c] \in 1..2)
  /\ reply["main"] = reply["topic"] => reply["main"] = "none" \/ seq["main"] # seq["topic"]
  /\ nextSeq \in 1..3
  /\ \A c \in Chats : nextSeq > seq[c]
  /\ accepted = Cardinality({c \in Chats : reply[c] = "queued"})
  /\ ended = 0
  /\ failed = 0
  /\ event = "none"
  /\ chat = "main"
  /\ again = FALSE
  /\ mode = "steer"
  /\ landed = "nothing-yet"
  /\ speaking = FALSE
  /\ door \in {"main", "none"}

(* --- a message for the agent arrives in chat c (engine.ts `send`) *)

\* The `clientId` first: the same message is the same message, busy or not. Then the chat's own
\* turn under way (ADR-0001: steer joins it, and the busy question is not asked); then whether the
\* agent is held in the project's other chat: it is, and nothing is written here; then a reply
\* waiting in this chat (brought, or left by an older host), which the message waits behind.
Land(c, same, how) ==
  IF same THEN "same-message"
  ELSE IF how = "steer" /\ reply[c] \in {"working", "waiting"} THEN "joined"
  ELSE IF Held(Other(c)) THEN "refused"
  ELSE IF Held(c) THEN "queued-behind"
  ELSE "accepted"

Send(c, same, how) ==
  /\ landed' = Land(c, same, how)
  /\ event' = "send"
  /\ chat' = c
  /\ again' = same
  /\ mode' = how
  /\ UNCHANGED <<speaking, door>>
  /\ IF landed' = "accepted"
      THEN /\ reply' = [reply EXCEPT ![c] = "queued"]
           /\ seq' = [seq EXCEPT ![c] = nextSeq]
           /\ nextSeq' = nextSeq + 1
           /\ accepted' = accepted + 1
           /\ ended' = ended
           /\ failed' = failed
      ELSE /\ reply' = reply
           /\ seq' = seq
           /\ nextSeq' = nextSeq
           /\ accepted' = accepted
           /\ ended' = ended
           /\ failed' = failed

(* --- the turn *)

\* `#wake` puts the turn behind whatever the agent's context in this project is doing
\* (`inContext`): one at a time, in the order the replies were accepted, and never beside a turn
\* answering a request.
Start(c) ==
  /\ reply[c] = "queued"
  /\ ~speaking
  /\ \A d \in Chats : reply[d] \notin Started
  /\ \A d \in Chats : reply[d] # "queued" \/ seq[d] >= seq[c]
  /\ reply' = [reply EXCEPT ![c] = "working"]
  /\ event' = "start"
  /\ chat' = c
  /\ landed' = "started"
  /\ UNCHANGED <<seq, nextSeq, accepted, ended, failed, again, mode, speaking, door>>

\* The runtime asks the person something through the host; answered, the turn goes on.
Ask(c) ==
  /\ reply[c] \in {"working", "waiting"}
  /\ reply' = [reply EXCEPT ![c] = IF reply[c] = "working" THEN "waiting" ELSE "working"]
  /\ event' = "ask"
  /\ chat' = c
  /\ landed' = IF reply[c] = "working" THEN "asked" ELSE "resumed"
  /\ UNCHANGED <<seq, nextSeq, accepted, ended, failed, again, mode, speaking, door>>

\* `done` is the agent's own end; `failed` and `stopped` are the others. A reply whose turn never
\* began can only fail (`#wake` ends it there rather than leave it waiting).
End(c, how) ==
  /\ how \in {"done", "failed", "stopped"}
  /\ reply[c] \in Flying
  /\ reply[c] = "queued" => how = "failed"
  /\ reply' = [reply EXCEPT ![c] = "none"]
  /\ seq' = [seq EXCEPT ![c] = 0]
  /\ event' = "end"
  /\ chat' = c
  /\ landed' = "ended"
  /\ ended' = IF how = "done" THEN ended + 1 ELSE ended
  /\ failed' = IF how = "done" THEN failed ELSE failed + 1
  /\ UNCHANGED <<nextSeq, accepted, again, mode, speaking, door>>

\* `recover()`: a turn a host that stopped was under is ended, not begun again; what was accepted
\* and never begun waits in its chat for the turn after the one under way. A turn answering a
\* request is let go with the host that stopped under it.
HostStops ==
  /\ reply' = [c \in Chats |-> IF reply[c] \in Started THEN "none" ELSE reply[c]]
  /\ seq' = [c \in Chats |-> IF reply[c] \in Started THEN 0 ELSE seq[c]]
  /\ failed' = failed + Cardinality({c \in Chats : reply[c] \in Started})
  /\ event' = "host-stopped"
  /\ landed' = "host-stopped"
  /\ speaking' = FALSE
  /\ UNCHANGED <<nextSeq, accepted, ended, chat, again, mode, door>>

(* --- a turn answering a request of another agent (collab/, `Engine.speakFor`) *)

\* `request_agent` asked for the one who answers: nothing of theirs is in flight anywhere in the
\* project, so the request is kept, and their turn begins. It writes no reply row (`placed`).
Asked ==
  /\ \A d \in Chats : reply[d] \notin Flying
  /\ speaking' = TRUE
  /\ event' = "asked"
  /\ landed' = "taken"
  /\ chat' = door
  /\ UNCHANGED <<reply, seq, nextSeq, accepted, ended, failed, again, mode, door>>

\* The turn ends, answered or not. How it ended is brought to the one who asked elsewhere
\* (`Arrives` is that, seen from the agent asked).
Answered ==
  /\ speaking
  /\ speaking' = FALSE
  /\ event' = "answered"
  /\ landed' = "let-go"
  /\ UNCHANGED <<reply, seq, nextSeq, accepted, ended, failed, chat, again, mode, door>>

(* --- an answer from another agent brought to a chat (`Engine.deliver`) *)

\* The agent asked another agent something in chat c, and the answer is brought back: a folded
\* line and a reply of the agent's own waiting in that chat, whatever else of its is in flight. It
\* runs when the agent is held nowhere else, as anything accepted does. One waiting reply a chat.
Arrives(c) ==
  /\ reply[c] = "none"
  /\ reply' = [reply EXCEPT ![c] = "queued"]
  /\ seq' = [seq EXCEPT ![c] = nextSeq]
  /\ nextSeq' = nextSeq + 1
  /\ accepted' = accepted + 1
  /\ event' = "arrive"
  /\ chat' = c
  /\ landed' = "brought"
  /\ UNCHANGED <<ended, failed, again, mode, speaking, door>>

(* --- what one chat may do to a turn *)

\* `answerAsk`: the question is on the turn under way in the chat that asks for it. Another chat
\* of the project, naming that reply, is answered `false` and changes nothing.
AnswerFrom(c) ==
  /\ landed' =
       IF reply[c] = "waiting" THEN "answered"
       ELSE IF reply[c] = "none" /\ \E d \in Chats : reply[d] = "waiting" THEN "not-yours"
       ELSE "nothing-waiting"
  /\ event' = "answer"
  /\ chat' = c
  /\ reply' = IF reply[c] = "waiting" THEN [reply EXCEPT ![c] = "working"] ELSE reply
  /\ UNCHANGED <<seq, nextSeq, accepted, ended, failed, again, mode, speaking, door>>

\* `stop`: a chat stops the turn in it. A turn in another chat of the project is not its to stop.
StopFrom(c) ==
  /\ landed' =
       IF reply[c] \in {"working", "waiting"} THEN "stopping"
       ELSE IF reply[c] = "none" /\ \E d \in Chats : reply[d] \in {"working", "waiting"}
            THEN "not-yours"
       ELSE "nothing-to-stop"
  /\ event' = "stop"
  /\ chat' = c
  /\ reply' = IF reply[c] \in {"working", "waiting"} THEN [reply EXCEPT ![c] = "stopping"] ELSE reply
  /\ UNCHANGED <<seq, nextSeq, accepted, ended, failed, again, mode, speaking, door>>

\* `rewind`: the chats of a project share the agent's context, so no message there is run again
\* from an earlier point (`shared_context`). The rule holds whatever is in flight.
RewindIn(c) ==
  /\ landed' = "refused-rewind"
  /\ event' = "rewind"
  /\ chat' = c
  /\ UNCHANGED <<reply, seq, nextSeq, accepted, ended, failed, again, mode, speaking, door>>

\* No more than three acceptances: enough for every order of the two chats to show.
Sends ==
  \E c \in Chats, same \in BOOLEAN, how \in {"steer", "queue"} :
    Send(c, same, how) /\ (landed' = "accepted" => nextSeq <= 3)

Arrivings == \E c \in Chats : Arrives(c) /\ (nextSeq <= 3)

Next ==
  \/ Sends
  \/ Arrivings
  \/ Asked
  \/ Answered
  \/ HostStops
  \/ (\E c \in Chats : Start(c) \/ Ask(c) \/ AnswerFrom(c) \/ StopFrom(c) \/ RewindIn(c))
  \/ (\E c \in Chats, how \in {"done", "failed", "stopped"} : End(c, how))

Spec == Init /\ [][Next]_vars

(* --- what the machine promises *)

\* The rule the machine is for: the agent has one turn under way in the project, a turn answering
\* a request included.
OneTurnAtATime ==
  Cardinality({c \in Chats : reply[c] \in Started}) + (IF speaking THEN 1 ELSE 0) <= 1

\* Nothing is reserved in a chat, to run at once or behind what waits there, while another chat
\* of the project has the agent, by a reply or by a turn answering a request. The question is asked
\* before anything is written, and again where a join that did not land falls back to a reply.
ReservedOnlyWhenFreeElsewhere ==
  landed \in {"accepted", "queued-behind"} => ~Held(Other(chat))

\* So nothing is accepted while another chat of the project has the agent.
AcceptedOnlyWhenFree == landed = "accepted" => ~Held(Other(chat))

\* A refusal is exactly that case: the agent is held in the project's other chat.
RefusedMeansHeldElsewhere == landed = "refused" => Held(Other(chat))

\* The chat whose turn is under way goes on taking its words into that turn.
OwnTurnIsNeverRefused ==
  event = "send" /\ reply[chat] \in {"working", "waiting"} /\ mode = "steer" =>
    landed # "refused"

\* A turn answering a request begins only for an agent held nowhere in the project, and holds it
\* from then until it ends.
AskedOnlyWhenFree ==
  landed = "taken" => \A d \in Chats : reply[d] \notin Flying
SpeakingHoldsSomewhere == speaking => \E c \in Chats : Held(c)

\* The `clientId` is asked before any of that.
ResendIsTheSameMessage == event = "send" /\ again => landed = "same-message"

\* Nothing accepted later begins before something accepted earlier that is still waiting.
RunsInAcceptanceOrder ==
  \A c, d \in Chats : reply[c] = "queued" /\ reply[d] \in Started => seq[d] < seq[c]

\* Every reply row accepted is exactly one of: still in flight, ended by the agent, ended otherwise.
NothingLostOrTwice ==
  accepted = Cardinality({c \in Chats : reply[c] \in Flying}) + ended + failed

\* A turn under way is one of the four in flight, and nothing in flight lacks an acceptance number.
InFlightHasASeq == \A c \in Chats : reply[c] # "none" <=> seq[c] > 0

\* A chat with no turn of its own in flight cannot reach a turn: it is told whose it is, or that
\* there is nothing to act on.
AnotherChatDoesNothing ==
  event \in {"answer", "stop"} /\ reply[chat] = "none" =>
    landed \in {"not-yours", "nothing-waiting", "nothing-to-stop"}

\* The question is answered where it was asked, and that turn goes on there.
AnsweredWhereAsked == landed = "answered" => event = "answer" /\ reply[chat] = "working"

\* Only the chat whose turn is stopping gets "stopping".
StoppedOnlyWhereHeld == landed = "stopping" => reply[chat] = "stopping"

\* A message is never run again from an earlier point in a chat of a project.
RewindNeverRuns == event = "rewind" => landed = "refused-rewind"

\* A turn begins only from a reply that was accepted, never beside one under way or beside a turn
\* answering a request.
StartedFromAQueue ==
  landed = "started" =>
    reply[chat] = "working"
    /\ Cardinality({c \in Chats : reply[c] \in Started}) + (IF speaking THEN 1 ELSE 0) = 1

WordsArePlaced == landed \in Landings

=============================================================================
