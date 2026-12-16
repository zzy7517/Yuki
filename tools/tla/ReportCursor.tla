------------------------------- MODULE ReportCursor ------------------------------
(*
 * Machine of docs/state-machines.md §17.3: what a project shares with an agent of the task
 * reports other agents in it gave, and how far each agent got in them.
 *
 * Code this models:
 *   apps/host/src/tasks/shared-reports.ts — `for` (what a turn is told: `Candidates`, `Digest`,
 *     `Seen`), `told` (the cursor moves, and only forward), `#givenAlready` (`Known` here).
 *   apps/host/src/conversations/engine.ts — `#runReply`: the digest goes into the turn's prompt,
 *     and the cursor moves in `accepted`, said by the runtime once it took the words (`took`).
 *   apps/host/src/product.ts — the `projects.update` op: `shareReports` (`on`) is changed there,
 *     and `since` is written when it is turned on, and on no other change.
 *
 * One project, one agent told (`ada`), two others who report (`bob`, `cal`), three tasks and five
 * reports. Report r was written at `At[r]`, and is made known to the host at that instant
 * (`Reported`). r2 and r3 were written at one instant: the one with the greater id is the newer.
 * r1 and r2 are both of t1, r3 and r5 of t2: of a task, the newest report is the one told. r4 is
 * ada's own, and is never told to her. r3 was given already in the chat it came from, where ada
 * was shown it (`Known`), and is not told again.
 *
 * The cursor is `(cAt, cId)`: `(0, 0)` is no cursor yet, which the code keeps apart and which
 * comes to the same, since no report was written at 0.
 *
 * `Most` is 3 here, with five reports, so that the budget is met; the code's is 5. `Window` is
 * two ticks; the code's is a day.
 *)

EXTENDS FiniteSets, Naturals, TLC

CONSTANT
  Window,  (* how far back a turn is told of *)
  Most     (* the most reports one turn is told *)

Reports == 1..5
At == [r \in Reports |-> IF r = 1 THEN 1 ELSE IF r \in {2, 3} THEN 2 ELSE IF r = 4 THEN 3 ELSE 4]
TaskOf == [r \in Reports |-> IF r \in {1, 2} THEN "t1" ELSE IF r \in {3, 5} THEN "t2" ELSE "t3"]
AgentOf == [r \in Reports |-> IF r = 4 THEN "ada" ELSE IF r = 1 THEN "bob" ELSE "cal"]
Known == {3}

VARIABLES
  present,  (* the reports made so far *)
  on,       (* the project shares its reports *)
  since,    (* when it was last turned on: nothing written before is told *)
  now,      (* the clock, in ticks *)
  cAt,      (* the cursor: when the newest report passed was written *)
  cId,      (* the cursor: which report, of those written at `cAt` *)
  told,     (* the reports whose lines a turn of ada's was given, and took *)
  digest,   (* the lines of the last turn *)
  seen,     (* what the last turn passed: its newest candidate, or nothing *)
  took,     (* whether the runtime took the words of the last turn *)
  event     (* what happened last *)

Times == 0..6
Newer(a, b) == At[a] > At[b] \/ (At[a] = At[b] /\ a > b)
\* The newest of a set of reports.
First(s) == CHOOSE x \in s : \A y \in s : Newer(x, y) \/ x = y
Max(s) == CHOOSE x \in s : \A y \in s : y <= x

\* `for`: nothing written before the cursor, before `since`, or outside the window; not ada's own.
FromAt == Max({cAt, since, IF now >= Window THEN now - Window ELSE 0})
FromId == IF cAt = FromAt THEN cId ELSE 0
Candidates ==
  {r \in present :
      /\ AgentOf[r] # "ada"
      /\ At[r] >= FromAt
      /\ (At[r] # FromAt \/ r > FromId)}

\* `for`: newest first. Of a task, the first met is the one told: the rest are passed. One given
\* already is passed, as are those past the budget; all are passed, and never told later.
RECURSIVE Rec(_, _, _)
Rec(remaining, met, lines) ==
  IF remaining = {} THEN lines
  ELSE LET r == First(remaining)
           rest == remaining \ {r}
       IN IF TaskOf[r] \in met THEN Rec(rest, met, lines)
          ELSE IF r \in Known \/ Cardinality(lines) >= Most
            THEN Rec(rest, met \cup {TaskOf[r]}, lines)
            ELSE Rec(rest, met \cup {TaskOf[r]}, lines \cup {r})
Digest == Rec(Candidates, {}, {})

\* What the turn passed, and what the cursor is put at when the runtime took the words.
Seen == IF Candidates = {} THEN {} ELSE {First(Candidates)}

vars == <<present, on, since, now, cAt, cId, told, digest, seen, took, event>>

Init ==
  /\ present = {}
  /\ on = FALSE
  /\ since = 0
  /\ now = 1
  /\ cAt = 0
  /\ cId = 0
  /\ told = {}
  /\ digest = {}
  /\ seen = {}
  /\ took = FALSE
  /\ event = "none"

\* A turn of ada's in a chat of the project: told the digest if the project shares, and the
\* cursor put at what the turn passed once the runtime took the words, and only then.
Turn(takes) ==
  /\ event' = "turn"
  /\ took' = takes
  /\ digest' = IF on THEN Digest ELSE {}
  /\ seen' = IF on THEN Seen ELSE {}
  /\ told' = IF takes THEN told \cup digest' ELSE told
  /\ IF takes /\ seen' # {}
      THEN /\ cAt' = At[First(seen')]
           /\ cId' = First(seen')
      ELSE /\ UNCHANGED <<cAt, cId>>
  /\ UNCHANGED <<present, on, since, now>>

\* `shareReports` is changed. Turned on, `since` is the moment; turned off, nothing moves.
Switch ==
  /\ event' = "switch"
  /\ on' = ~on
  /\ since' = IF on THEN since ELSE now
  /\ UNCHANGED <<present, now, cAt, cId, told, digest, seen, took>>

Clock ==
  /\ now < 6
  /\ now' = now + 1
  /\ event' = "clock"
  /\ UNCHANGED <<present, on, since, cAt, cId, told, digest, seen, took>>

\* A report is made, at the instant it says.
Reported(r) ==
  /\ r \in Reports
  /\ r \notin present
  /\ now = At[r]
  /\ present' = present \cup {r}
  /\ event' = "report"
  /\ UNCHANGED <<on, since, now, cAt, cId, told, digest, seen, took>>

Next == Turn(TRUE) \/ Turn(FALSE) \/ Switch \/ Clock \/ (\E r \in Reports : Reported(r))

Spec == Init /\ [][Next]_vars

(* --- what the machine promises *)

\* Nothing is told while the project does not share.
NothingWhileOff == [][event' = "turn" => (on \/ digest' = {})]_<<on, event, digest>>

\* Everything told was taken, and is at or before the cursor: it is never told again.
ToldTookTheWords == told \cap digest = {} \/ took
CursorCoversTold ==
  \A r \in told : At[r] < cAt \/ (At[r] = cAt /\ r <= cId)

\* A turn with lines passed something.
PassedWhatItTold == digest # {} => seen # {}

\* When the words were taken, the cursor is where the turn passed.
CursorIsWhatWasPassed ==
  event = "turn" /\ took /\ seen # {} => cAt = At[First(seen)] /\ cId = First(seen)

\* Over a step: what a turn is told is new, somebody else's, since the sharing was turned on,
\* inside the window, the newest of its task, not given already, and within the budget.
ToldAreNew ==
  [][event' = "turn" =>
     \A r \in digest' :
        At[r] >= since /\ At[r] >= cAt /\ (At[r] # cAt \/ r > cId)
        /\ (now < Window \/ At[r] >= now - Window)]_vars
ToldAreOthers == [][event' = "turn" => \A r \in digest' : AgentOf[r] # "ada"]_vars
ToldAreNewest ==
  [][event' = "turn" =>
     \A r \in digest' : \A s \in Candidates :
        TaskOf[s] = TaskOf[r] => ~Newer(s, r)]_vars
ToldAreNotGivenAlready == [][event' = "turn" => digest' \cap Known = {}]_vars
ToldWithinBudget == [][event' = "turn" => Cardinality(digest') <= Most]_vars

\* Nothing is told twice; the cursor moves only forward, and only when the words were taken.
ToldOnce == [][event' = "turn" /\ took' => digest' \cap told = {}]_vars
CursorMovesForward == [][cAt' > cAt \/ (cAt' = cAt /\ cId' >= cId)]_<<cAt, cId>>
CursorOnlyWhenTook ==
  [][event' = "turn" /\ ~took' => UNCHANGED <<cAt, cId>>]_<<cAt, cId, event, took>>
\* `since` is the moment the sharing was turned on, and moves at no other step.
SinceOnlyWhenTurnedOn ==
  [][(~on /\ on' => since' = now) /\ (on = on' => UNCHANGED since)]_<<on, since, now>>

WordsArePlaced == event \in {"none", "turn", "switch", "clock", "report"}

=============================================================================
