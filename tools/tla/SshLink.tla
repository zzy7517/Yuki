------------------------------ MODULE SshLink ------------------------------
(*
 * The kept SSH connection of one host.
 *
 * Code this models, apps/host/src/ssh/connection.ts `class Link`:
 *   status (261), connect (387-397), disconnect (400-419), deploying (514-521),
 *   #begin / #attempt (565-691), #failed (755-786), #dropped (789-799), #again (803-818),
 *   forget (530-536), and the statuses restored after a restart (`KEPT`, 116-120;
 *   `Links` constructor, 910-921).
 *
 * The code's ladder is nine waits. `Tries` is that count: after this many mendable failures
 * in a row the link gives up. Auth and a hard error give up on the first one. Neither is
 * tried again until the user asks (`connect`). A drop while the link is wanted waits, then
 * tries again, and does not clear the failure count until the link has been up long enough
 * (`Stable`, the code's stable timer).
 *
 * `program` is how Yuki's remote program stands once the link is up: running, failed (the
 * ssh connection is up, the program is not), or pending (an older build kept for live work).
 *)

EXTENDS Naturals, TLC

CONSTANT Tries

VARIABLES
  status,
  want,       (* the user asked for it up *)
  attempts,   (* mendable failures in a row *)
  program,    (* none until connected *)
  sawMaster   (* a master came up in this generation *)

vars == <<status, want, attempts, program, sawMaster>>

Statuses == {
  "disconnected", "connecting", "deploying", "connected",
  "reconnecting", "auth-failed", "reconnection-failed", "error"
}
Terminal == {"auth-failed", "reconnection-failed", "error"}
Programs == {"none", "running", "failed", "pending"}

Init ==
  /\ status = "disconnected"
  /\ want = FALSE
  /\ attempts = 0
  /\ program = "none"
  /\ sawMaster = FALSE

\* connect(): a link already wanted is left as it is.
Connect ==
  /\ ~want
  /\ want' = TRUE
  /\ attempts' = 0
  /\ program' = "none"
  /\ sawMaster' = FALSE
  /\ status' = "connecting"

Disconnect ==
  /\ want
  /\ want' = FALSE
  /\ status' = "disconnected"
  /\ attempts' = 0
  /\ program' = "none"
  /\ UNCHANGED sawMaster

\* The master answered. Only an attempt in progress (#begin set connecting) gets here.
MasterUp ==
  /\ status = "connecting"
  /\ status' = "deploying"
  /\ sawMaster' = TRUE
  /\ UNCHANGED <<want, attempts, program>>

Joined(kind) ==
  /\ status = "deploying"
  /\ status' = "connected"
  /\ program' = kind
  /\ UNCHANGED <<want, attempts, sawMaster>>

\* #failed, and trying again may mend it. The wait itself (#again) is `reconnecting`.
MendableFail ==
  /\ status \in {"connecting", "deploying"}
  /\ attempts' = attempts + 1
  /\ program' = "none"
  /\ IF attempts + 1 >= Tries
     THEN /\ status' = "reconnection-failed"
          /\ want' = FALSE
     ELSE /\ status' = "reconnecting"
          /\ UNCHANGED want
  /\ UNCHANGED sawMaster

\* The ladder's wait ended and the link is still wanted.
Retry ==
  /\ status = "reconnecting"
  /\ want
  /\ status' = "connecting"
  /\ UNCHANGED <<want, attempts, program, sawMaster>>

AuthFail ==
  /\ status \in {"connecting", "deploying"}
  /\ status' = "auth-failed"
  /\ want' = FALSE
  /\ attempts' = attempts + 1
  /\ program' = "none"
  /\ UNCHANGED sawMaster

OtherFail ==
  /\ status \in {"connecting", "deploying"}
  /\ status' = "error"
  /\ want' = FALSE
  /\ attempts' = attempts + 1
  /\ program' = "none"
  /\ UNCHANGED sawMaster

\* The master ended while it was kept. Wanted: make it again. Not wanted: it is down.
Dropped ==
  /\ status = "connected"
  /\ program' = "none"
  /\ IF want THEN status' = "reconnecting" ELSE status' = "disconnected"
  /\ UNCHANGED <<want, attempts, sawMaster>>

\* Held long enough: the next drop counts from the start of the ladder.
Stable ==
  /\ status = "connected"
  /\ attempts > 0
  /\ attempts' = 0
  /\ UNCHANGED <<status, want, program, sawMaster>>

\* A host that starts again restores only a terminal failure. Anything that was up is asked for
\* again, which is `Connect`, not this.
RestoreTerminal(s) ==
  /\ status = "disconnected"
  /\ ~want
  /\ s \in Terminal
  /\ status' = s
  /\ attempts' = IF s = "reconnection-failed" THEN Tries ELSE 1
  /\ program' = "none"
  /\ UNCHANGED <<want, sawMaster>>

Forget ==
  /\ status # "disconnected" \/ want \/ program # "none"
  /\ status' = "disconnected"
  /\ want' = FALSE
  /\ attempts' = 0
  /\ program' = "none"
  /\ sawMaster' = FALSE

Next ==
  \/ Connect
  \/ Disconnect
  \/ MasterUp
  \/ \E kind \in (Programs \ {"none"}): Joined(kind)
  \/ MendableFail
  \/ Retry
  \/ AuthFail
  \/ OtherFail
  \/ Dropped
  \/ Stable
  \/ \E s \in Terminal: RestoreTerminal(s)
  \/ Forget

Spec == Init /\ [][Next]_vars

\* Giving up clears `want`. Nothing retries until connect().
TerminalIsNotWanted == status \in Terminal => ~want

\* While the user wants it, a try is in progress or the link is up.
WantedIsTryingOrUp ==
  want => status \in {"connecting", "deploying", "connected", "reconnecting"}

ProgramOnlyWhenConnected == program # "none" => status = "connected"

ConnectedHasAProgram == status = "connected" => program # "none"

ConnectedSawMaster == status \in {"connected", "deploying"} => sawMaster

GaveUpAfterTheLadder == status = "reconnection-failed" => attempts >= Tries

\* A terminal status stays until the user connects or the host is forgotten.
\* A stutter leaves it where it is. connect() goes to "connecting". forget() goes to "disconnected".
TerminalStep ==
  status \in Terminal =>
    status' \in (Terminal \cup {"connecting", "disconnected"})

TerminalUntilAsked == [][TerminalStep]_vars

=============================================================================
