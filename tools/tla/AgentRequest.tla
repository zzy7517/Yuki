------------------------------- MODULE AgentRequest ------------------------------
(*
 * Machine of docs/state-machines.md §17.2: a request one agent puts another, and what comes of it.
 *
 * Code this models:
 *   apps/host/src/collab/tools.ts — `request_agent` (handler): the turn that asks is read from
 *     the host (`who`), never from what the model says; who may ask whom is decided before
 *     anything is kept; what one turn has asked is counted by its reply or, for a turn that
 *     answers, by the request it answers; the one asked at work is answered at once and the row is
 *     written `failed` (`AgentRequests.refuse`: nothing is queued, nothing is brought to the one
 *     who asked);
 *     `answer_request` (handler): once, and only in the turn the host woke for it;
 *     `cancel_request` (handler): only the one who asked, only while it is unanswered.
 *   apps/host/src/collab/index.ts — `ask` and `#run`: the row is written before the other side's
 *     turn begins (`Begin`), or ended at once when no turn can begin (`NeverBegan`); how it ended
 *     is brought to the one who asked when the answering turn ends (`TurnEnds`), never before;
 *     `cancel`: the turn under way is stopped, and the one who asked is told when it was not they
 *     who took it back; `recover`: one whose turn was under way is ended and told, and begun no
 *     more (`HostStops`).
 *   apps/host/src/collab/requests.ts — `MOST_PER_TURN` (5), `DEEPEST` (2).
 *
 * One asker and the one it asks. `status` is of the request kept last towards the one asked. A
 * request refused outright keeps nothing, and one refused because the one asked is at work is
 * written ended with nothing to bring, so neither changes it. A request that ended, and whose turn
 * ended too, is through with: nothing more happens for it, and the next one kept takes its place.
 * `underWay` says whether the turn answering it is under way, from `Begin` to the turn's end: the
 * one asked is at work for the whole of it, also after `answer_request`. `asked` is how many
 * requests the asking turn has kept, asked or failed at once. `told` is how many times the one who
 * asked has been woken for the request kept.
 *
 * A call of `request_agent` is a step (`Asks`), and what the call was stays in the state for the
 * moment after it (`call`, `busy`, `landed`): the handler's promises are read there, of the call
 * the host saw and not of what the tool says of itself. Whatever comes next clears it: the turn
 * reading the tool's answer (`ReadsTheAnswer`), or anything else that happens to what it kept. No
 * two calls are one step apart, and nothing is lost: a call lands as it would have landed made
 * straight after another, and nothing of the first is read by the second.
 *)

EXTENDS Naturals, TLC

CONSTANTS
  DEEPEST,       (* requests.ts: the deepest a request in a chain of answers may be *)
  MOST_PER_TURN  (* requests.ts: the most requests one turn keeps *)

VARIABLES
  status,    (* none | queued | working | answered | failed | cancelled *)
  underWay,  (* whether the turn answering the request kept is under way *)
  depth,     (* of the request kept: 0 from a turn of the user's, more from a turn that answers *)
  asked,     (* how many requests the asking turn has kept: asked, or failed at once *)
  told,      (* how many times the one who asked has been woken for the request kept *)
  event,     (* none | ask: whether a call of the tool was made in the last step *)
  landed,    (* what the call made last did, while event is "ask" *)
  busy,      (* what the handler found of the one asked, for the call made last *)
  call       (* the call made last; `NoCall` while event is "none" *)

Open == {"queued", "working"}
Terminal == {"answered", "failed", "cancelled"}
Statuses == {"none"} \union Open \union Terminal
Events == {"none", "ask"}
Places == {"project", "none"}
Leaders == {"me", "target", "other", "none"}
\* What `request_agent` says when nothing is kept. Each is one sentence of the handler's (two of
\* its returns say the same of a project put away).
Said == {"said-self", "said-no-chat", "said-chain", "said-cap", "said-not-leader",
         "said-this-project", "said-put-away", "said-not-their-leader", "said-no-project",
         "said-no-leader-here", "said-worker-to-worker", "said-other-machine"}
Landings == {"nothing-yet", "asked", "failed-busy"} \union Said

\* One call of `request_agent` as the host sees it: what the turn that asks is, what it named, and
\* whether the one asked is at work elsewhere. None of it is taken from what the model says.
Calls ==
  [self: BOOLEAN,            (* the one asked is the one asking *)
   chatless: BOOLEAN,        (* the turn that asks speaks as no chat of its project *)
   answering: BOOLEAN,       (* the turn that asks is itself answering a request *)
   answeringAt: 0..DEEPEST,  (* the depth of the request that turn answers *)
   named: BOOLEAN,           (* another project was named: its Leader is asked *)
   toMine: BOOLEAN,          (* the project named is the one the turn that asks speaks in *)
   mine: Places,             (* where the turn that asks speaks: a project's chat, or no project's *)
   iLead: BOOLEAN,           (* the one who asks leads the project they speak in *)
   iGlob: BOOLEAN,           (* the one who asks is the global Leader in its door *)
   toArchived: BOOLEAN,      (* the project asked is put away *)
   toLeader: Leaders,        (* me | target | other | none: who leads the project asked *)
   runs: BOOLEAN,            (* the one asked runs on the machine of the project asked *)
   atWork: BOOLEAN]          (* the one asked is at work in a chat of that project, or is answering
                                another request *)

\* No call was made in the last step: what was kept of a call is cleared, and read no more.
NoCall ==
  [self |-> FALSE, chatless |-> FALSE, answering |-> FALSE, answeringAt |-> 0,
   named |-> FALSE, toMine |-> FALSE, mine |-> "none", iLead |-> FALSE, iGlob |-> FALSE,
   toArchived |-> FALSE, toLeader |-> "none", runs |-> FALSE, atWork |-> FALSE]

vars == <<status, underWay, depth, asked, told, event, landed, busy, call>>

Init ==
  /\ status = "none"
  /\ underWay = FALSE
  /\ depth = 0
  /\ asked = 0
  /\ told = 0
  /\ event = "none"
  /\ landed = "nothing-yet"
  /\ busy = FALSE
  /\ call = NoCall

(* --- request_agent (tools.ts) *)

\* The handler's questions in its own order. Nothing is kept unless the answer is "asked" or
\* "failed-busy". `held` is what the handler found of the one asked (`busy.anywhere`, or a request
\* of theirs not finished); `soFar` is what the asking turn has kept.
AskLanding(c, held, soFar) ==
  IF c.self THEN "said-self"
  ELSE IF c.chatless THEN "said-no-chat"
  ELSE IF c.answering /\ c.answeringAt + 1 > DEEPEST THEN "said-chain"
  ELSE IF soFar >= MOST_PER_TURN THEN "said-cap"
  ELSE IF c.named /\ ~c.iLead /\ ~c.iGlob THEN "said-not-leader"
  ELSE IF c.named /\ c.toMine THEN "said-this-project"
  ELSE IF c.named /\ c.toArchived THEN "said-put-away"
  ELSE IF c.named /\ c.toLeader # "target" THEN "said-not-their-leader"
  ELSE IF ~c.named /\ c.mine # "project" THEN "said-no-project"
  ELSE IF ~c.named /\ c.toArchived THEN "said-put-away"
  ELSE IF ~c.named /\ c.toLeader = "none" THEN "said-no-leader-here"
  ELSE IF ~c.named /\ c.toLeader # "target" /\ c.toLeader # "me" THEN "said-worker-to-worker"
  ELSE IF ~c.runs THEN "said-other-machine"
  ELSE IF held THEN "failed-busy"
  ELSE "asked"

\* When the rules let a request be kept: of somebody else, from a chat, in a chain not cut, under
\* the turn's cap, of one who may be asked there and runs there, and of one not at work. Said as
\* the design says it (`docs/project-leader.md` §8.1) and not as the handler's questions go, so
\* that TLC can show the two readings agree on every call.
MayBeAsked(c, held) ==
  /\ ~c.self
  /\ ~c.chatless
  /\ ~c.answering \/ c.answeringAt < DEEPEST
  /\ asked < MOST_PER_TURN
  /\ IF c.named
      THEN (c.iLead \/ c.iGlob) /\ ~c.toMine /\ ~c.toArchived /\ c.toLeader = "target"
      ELSE c.mine = "project" /\ ~c.toArchived /\ c.toLeader \in {"target", "me"}
  /\ c.runs
  /\ ~held

\* What cannot be, of a call. A turn that speaks as no chat only answers a request, and in a
\* project; one that answers does so in a project; the global Leader asks from a chat that is no
\* project's; a project named is another's unless it is the one the turn speaks in; and while the
\* turn answering the request kept is under way, the one asked is at work for the whole of it, so
\* every call finds them so.
Plausible(c) ==
  /\ c.chatless => c.answering /\ c.mine = "project"
  /\ c.answering => c.mine = "project"
  /\ ~c.answering => c.answeringAt = 0
  /\ c.iLead => c.mine = "project"
  /\ c.iGlob => c.mine = "none"
  /\ ~(c.iLead /\ c.iGlob)
  /\ c.toMine => c.named /\ c.mine = "project"
  /\ underWay => c.atWork

\* One call of the tool. `busy'` is what the handler found: at work in a chat of the project,
\* answering another request, or not done with this one. What is kept: "asked" writes the request;
\* "failed-busy" writes a row, ended, and changes nothing else and wakes nobody; a refusal writes
\* nothing.
Ask(c) ==
  /\ event' = "ask"
  /\ call' = c
  /\ busy' = (c.atWork \/ status \in Open)
  /\ landed' = AskLanding(c, busy', asked)
  /\ IF landed' = "asked"
      THEN (status' = "queued" /\ underWay' = FALSE
            /\ depth' = (IF c.answering THEN c.answeringAt + 1 ELSE 0)
            /\ asked' = asked + 1
            /\ told' = 0)
      ELSE IF landed' = "failed-busy"
      THEN (asked' = asked + 1 /\ UNCHANGED <<status, underWay, depth, told>>)
      ELSE UNCHANGED <<status, underWay, depth, asked, told>>

Asks ==
  /\ event # "ask"
  /\ \E c \in Calls : Plausible(c) /\ Ask(c)

\* What is kept of a call is cleared by whatever comes next, and read no more.
Cleared ==
  /\ event' = "none"
  /\ landed' = "nothing-yet"
  /\ busy' = FALSE
  /\ call' = NoCall

\* The turn reads what the tool answered, and goes on: it may call again, and anything may happen
\* to what it kept.
ReadsTheAnswer ==
  /\ event = "ask"
  /\ Cleared
  /\ UNCHANGED <<status, underWay, depth, asked, told>>

\* The turn that asked ends: the next turn of the same agent counts from nothing.
AskerEnds ==
  /\ asked' = 0
  /\ Cleared
  /\ UNCHANGED <<status, underWay, depth, told>>

(* --- the turn that answers (index.ts `#run`, `Engine.speakFor`) *)

\* `#run`: the turn of the one asked begins, and the request is `working`.
Begin ==
  /\ status = "queued"
  /\ status' = "working"
  /\ underWay' = TRUE
  /\ Cleared
  /\ UNCHANGED <<depth, asked, told>>

\* `#run` could not begin the turn (the agent or the project is gone, or the engine refused it),
\* and ended the request itself: it failed, and the one who asked is told at once.
NeverBegan ==
  /\ status = "queued"
  /\ status' = "failed"
  /\ underWay' = FALSE
  /\ told' = told + 1
  /\ Cleared
  /\ UNCHANGED <<depth, asked>>

\* `answer_request` in the turn that answers: kept, and the request is answered. It is brought to
\* the one who asked when the turn ends, not now. In a turn woken for a request that is answered
\* or taken back already, it keeps nothing.
SaysAnswer ==
  /\ IF status = "working"
      THEN status' = "answered"
      ELSE UNCHANGED status
  /\ Cleared
  /\ UNCHANGED <<underWay, depth, asked, told>>

\* The turn ends. A request taken back was told of by whoever took it back, and nothing is brought
\* for it now; one still `working` failed, since the turn ended without answering. What is brought
\* to the one who asked is brought once.
TurnEnds ==
  /\ underWay
  /\ underWay' = FALSE
  /\ IF status = "cancelled"
      THEN UNCHANGED <<status, told>>
      ELSE (told' = told + 1
            /\ IF status = "working" THEN status' = "failed" ELSE UNCHANGED status)
  /\ Cleared
  /\ UNCHANGED <<depth, asked>>

\* `cancel_request` by the one who asked, or `collaboration.cancel` by the person from the
\* project's page. The turn under way is stopped. The person's way tells the one who asked; their
\* own way does not, and nothing is brought for it later. A request that ended before is left as
\* it was.
Cancel(byAsker) ==
  /\ IF status \in Open
      THEN (status' = "cancelled" /\ underWay' = FALSE
            /\ told' = (IF byAsker THEN told ELSE told + 1))
      ELSE UNCHANGED <<status, underWay, told>>
  /\ Cleared
  /\ UNCHANGED <<depth, asked>>

\* The host stops under the request and starts again (`recover`). One whose turn never began is
\* begun then (`Begin`); one whose turn was under way is ended and the one who asked is told, and
\* it is begun no more.
HostStops ==
  /\ underWay
  /\ underWay' = FALSE
  /\ IF status = "working" THEN status' = "failed" ELSE UNCHANGED status
  /\ told' = IF status = "cancelled" THEN told ELSE told + 1
  /\ Cleared
  /\ UNCHANGED <<depth, asked>>

Next ==
  \/ Asks
  \/ ReadsTheAnswer
  \/ AskerEnds
  \/ Begin
  \/ NeverBegan
  \/ SaysAnswer
  \/ TurnEnds
  \/ (\E byAsker \in BOOLEAN : Cancel(byAsker))
  \/ HostStops

\* Nothing waits for ever: the turn reads the tool's answer, the turn of the one asked begins, and
\* once under way it ends.
Spec == Init /\ [][Next]_vars
  /\ WF_vars(ReadsTheAnswer) /\ WF_vars(Begin) /\ WF_vars(TurnEnds)

(* --- what the machine promises *)

\* How much one turn, and one chain, asks. A chain of answers is cut at the third link: a turn
\* answering a request of the deepest kind asks nobody.
DepthBounded == depth <= DEEPEST
DeepAnswerAsksNobody ==
  event = "ask" /\ call.answering /\ call.answeringAt = DEEPEST => landed \in Said
FewPerTurn == asked <= MOST_PER_TURN

\* A turn that speaks as no chat asks nobody: an answer to it would have nowhere to go.
NoChatAsksNobody == event = "ask" /\ call.chatless => landed \in Said

\* The one asked is somebody else, runs where they are asked, and was not at work: nothing is
\* kept behind a turn the one asking cannot see.
AskedIsAnotherWhoRunsThereFree ==
  event = "ask" /\ landed = "asked" => ~call.self /\ call.runs /\ ~busy

\* Across projects only a Leader asks a Leader: the Leader of the project they speak in, or the
\* global Leader in its door; and it is that project's Leader who is asked.
AcrossOnlyLeaderToLeader ==
  event = "ask" /\ landed = "asked" /\ call.named =>
    (call.iLead \/ call.iGlob) /\ ~call.toMine /\ ~call.toArchived /\ call.toLeader = "target"

\* In a project, anyone asks its Leader, and its Leader asks whoever works there; a worker does
\* not ask another worker.
InAProjectLeaderOrByLeader ==
  event = "ask" /\ landed = "asked" /\ ~call.named =>
    call.mine = "project" /\ ~call.toArchived /\ call.toLeader \in {"target", "me"}

\* The handler's questions and the rules (`MayBeAsked`) agree on every call: a request is kept
\* only where it may be asked, and wherever it may be.
KeptOnlyWhereMayBeAsked ==
  [][event' = "ask" /\ landed' = "asked" => MayBeAsked(call', busy')]_<<event, landed>>
KeptWhereverMayBeAsked ==
  [][event' = "ask" /\ MayBeAsked(call', busy') => landed' = "asked"]_<<event, landed>>

\* A refusal writes nothing: the request kept, and what the turn that asked had kept, stand.
ARefusalKeepsEverything ==
  [][event' = "ask" /\ landed' \in Said =>
     UNCHANGED <<status, underWay, depth, asked, told>>]_<<status, underWay, depth, asked, told>>

\* A request refused because the one asked is at work leaves that one's own request as it was,
\* and wakes nobody: nothing is queued behind it. It is counted against the turn that asked, as
\* a kept one is.
ABusyRefusalIsInert ==
  [][event' = "ask" /\ landed' = "failed-busy" =>
     (UNCHANGED <<status, underWay, depth, told>> /\ asked' = asked + 1)]_vars

\* While a request towards the one asked is not done, or its turn is under way, no other is kept.
HeldTakesNothingMore ==
  [][event' = "ask" => ((status \in Open \/ underWay) => landed' # "asked")]_<<status, event, landed>>

\* The one who asked is woken for a request at most once, and only once it has ended.
ToldOnce == told <= 1
ToldOnlyOnceItEnded == told = 1 => status \in Terminal

\* Once the answering turn has ended, how the request ended has been brought to the one who asked
\* (an answer; that nothing came of it), unless they took it back themselves.
AnsweredIsBroughtBack == ~underWay /\ status = "answered" => told = 1
NothingCameOfItIsTold == status = "failed" => told = 1
UntoldEndsAreTheAskersOwn ==
  ~underWay /\ status \in Terminal /\ told = 0 => status = "cancelled"

\* Being told of a request is once: it stays told until another request is kept.
ToldStays == [][(told = 1) => told' = 1 \/ status' = "queued"]_<<told, status>>

\* The turn under way answers a request that was begun, and is not begun for a request that
\* ended without it.
TurnOnlyForWhatWasAsked == underWay => status \in {"working", "answered"}

\* `answer_request` keeps an answer only in the turn of a request still being answered.
AnswerOnlyWhileAnswering ==
  [][status' = "answered" => underWay /\ status = "working"]_<<status>>

\* A request is taken back only while it is unanswered, and the turn answering it stops with it.
CancelOnlyWhileOpen ==
  [][status' = "cancelled" => status \in Open /\ ~underWay']_<<status, underWay>>

\* A request that ended is not begun again, whatever the host does: no turn starts for it, it
\* stays ended, and only a new request takes its place.
TerminalIsNeverRevived ==
  [][(status \in Terminal) =>
     ((status' \in Terminal \/ status' = "queued") /\ (underWay' => underWay))]_<<status, underWay>>

\* Under the fairness above: what was asked is begun (or ends another way), the turn that answers
\* it ends, and an answer reaches the one who asked.
AQueuedRequestBegins == (status = "queued") ~> (status # "queued")
ATurnUnderWayEnds == underWay ~> ~underWay
AnAnswerReachesTheAsker == underWay /\ status = "answered" ~> told = 1

WordsArePlaced ==
  /\ status \in Statuses
  /\ depth \in 0..DEEPEST
  /\ event \in Events
  /\ (event = "ask" => call \in Calls /\ landed \in Landings)
  /\ (event = "none" => call = NoCall /\ landed = "nothing-yet" /\ ~busy)

=============================================================================
