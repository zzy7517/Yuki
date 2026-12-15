------------------------------ MODULE WorktreeCleanup ------------------------------
(*
 * Machine 6 of docs/state-machines.md: what happens to a task's worktree when the task ends.
 *
 * Code this models:
 *   apps/host/src/tasks/cleanup.ts            — `verdictOf` (114-194), `#judgeWithoutReading`
 *                                               (886-919), `run` (840-860), `takeAwayWorktree`
 *                                               (939-990), the user's removal (1055-1074),
 *                                               `keptRow` (1174).
 *   apps/host/src/tasks/workspace.ts          — the other removal path, `removeWorktree` (109).
 *   packages/reposcan/src/cleanup.ts          — `take`: the git work (770-826), the branch (783-826).
 *   packages/client-contracts/src/workspaces.ts — `WorkspaceVerdict`, `WorkspaceKeepCause` (39-76),
 *                                               `WorkspaceCleanupRun`, the branch sub-state (173-181).
 *   apps/host/src/tasks/index.ts:1584-1625    — the four `workspaces.*` ops.
 *
 * The judgement is a pure function of a directory's facts and a rule; the removal is not. The
 * model keeps them apart, because the interesting bugs are in the seam: a verdict that says
 * "remove" and a `take` that then finds uncommitted work, and the two places a branch can be
 * dropped from. The rule that matters is the one the code writes three times: nothing is deleted
 * without a verdict that says so, and the branch never goes before the directory does.
 *)

EXTENDS Naturals, TLC

CONSTANTS
  Rules,        (* which cleanup rules the user left on. *)
  Nothing

VARIABLES
  verdict,     (* "unjudged" | "keep" | "waiting" | "remove" *)
  cause,       (* `WorkspaceKeepCause` when kept; "none" otherwise *)
  dir,         (* "there" | "gone" — the worktree directory *)
  branch,      (* "there" | "deleted" | "kept" — the branch, if one was made *)
  branchRule,  (* `deleteMergedBranch` is on *)
  uncommitted, (* `git status --porcelain` said something *)
  ignored,     (* ignored files are at risk *)
  wip,         (* the user allowed `discardChanges` in this run *)
  taking,      (* this worktree is the one being taken away *)
  outcome      (* "none" | "removed" | "kept" | "failed" *)

vars == <<verdict, cause, dir, branch, branchRule, uncommitted, ignored, wip, taking, outcome>>

Init ==
  /\ verdict = "unjudged" /\ cause = "none"
  /\ dir = "there" /\ branch = "there" /\ branchRule = TRUE
  /\ uncommitted = FALSE /\ ignored = FALSE /\ wip = FALSE
  /\ taking = FALSE /\ outcome = "none"

\* The work exists: a commit the base does not have, or a file git would not see.
WorkAppears ==
  /\ verdict \in {"unjudged", "remove"}
  /\ dir = "there"
  /\ uncommitted' = TRUE
  /\ UNCHANGED <<verdict, cause, dir, branch, branchRule, ignored, wip, taking, outcome>>

IgnoredAppears ==
  /\ verdict \in {"unjudged", "remove"}
  /\ dir = "there"
  /\ ignored' = TRUE
  /\ UNCHANGED <<verdict, cause, dir, branch, branchRule, uncommitted, wip, taking, outcome>>

\* cleanup.ts:886-892 — the directory is read and judged.
Judge ==
  /\ verdict = "unjudged"
  /\ verdict' = (IF uncommitted \/ ignored THEN "keep" ELSE "remove")
  /\ cause' = (IF uncommitted THEN "uncommitted"
               ELSE IF ignored THEN "ignored-files"
               ELSE "none")
  /\ UNCHANGED <<dir, branch, branchRule, uncommitted, ignored, wip, taking, outcome>>

\* cleanup.ts:114 — a rule matches but its day count has not come up yet.
JudgeTooEarly ==
  /\ verdict = "unjudged"
  /\ verdict' = "waiting"
  /\ cause' = "none"
  /\ UNCHANGED <<dir, branch, branchRule, uncommitted, ignored, wip, taking, outcome>>

\* cleanup.ts:909-919 — the three ways a run keeps everything without reading a directory.
KeepUnread ==
  /\ verdict = "unjudged"
  /\ verdict' = "keep"
  /\ cause' \in {"machine-offline", "run-going", "rules-off"}
  /\ UNCHANGED <<dir, branch, branchRule, uncommitted, ignored, wip, taking, outcome>>

\* cleanup.ts:939 — the removal itself, judge and take in one.
BeginTake ==
  /\ verdict = "remove"
  /\ ~taking
  /\ taking' = TRUE
  /\ UNCHANGED <<verdict, cause, dir, branch, branchRule, uncommitted, ignored, wip, outcome>>

\* reposcan/cleanup.ts:770 — git agrees the work is fine and the directory goes.
TakeAway ==
  /\ taking
  /\ ~uncommitted
  /\ dir' = "gone"
  /\ taking' = FALSE
  /\ outcome' = "removed"
  /\ UNCHANGED <<verdict, cause, branch, branchRule, uncommitted, ignored, wip>>

\* cleanup.ts:957 — a `take` that finds work it was not told to discard keeps everything.
TakeRefusesUncommitted ==
  /\ taking
  /\ uncommitted
  /\ ~wip
  /\ taking' = FALSE
  /\ outcome' = "kept"
  /\ cause' = "uncommitted"
  /\ UNCHANGED <<verdict, dir, branch, branchRule, uncommitted, ignored, wip>>

\* The same, allowed: `discardChanges` was asked for.
TakeDiscarding ==
  /\ taking
  /\ uncommitted
  /\ wip
  /\ dir' = "gone"
  /\ taking' = FALSE
  /\ outcome' = "removed"
  /\ UNCHANGED <<verdict, cause, branch, branchRule, uncommitted, ignored, wip>>

\* cleanup.ts:1055-1074 — the user asks for one away from the settings page.
UserRemoves ==
  /\ verdict \in {"keep", "waiting", "remove"}
  /\ dir = "there"
  /\ ~uncommitted
  /\ dir' = "gone"
  /\ outcome' = "removed"
  /\ UNCHANGED <<verdict, cause, branch, branchRule, uncommitted, ignored, wip, taking>>

\* reposcan/cleanup.ts:783-826 — the branch, and only after the directory is gone.
DeleteBranch ==
  /\ dir = "gone"
  /\ branch = "there"
  /\ branchRule
  /\ branch' = "deleted"
  /\ UNCHANGED <<verdict, cause, dir, branchRule, uncommitted, ignored, wip, taking, outcome>>

\* `git branch -d` refuses a branch whose work has not landed: it stays (cleanup.ts:811).
BranchKeptByGit ==
  /\ dir = "gone"
  /\ branch = "there"
  /\ branchRule
  /\ branch' = "kept"
  /\ UNCHANGED <<verdict, cause, dir, branchRule, uncommitted, ignored, wip, taking, outcome>>

(* The two shapes a bug would take — the branch dropped while the directory is still there, and a
   directory taken away with nothing behind the deed — are *not* actions here. A model that can
   take them can also report them, which says nothing about the code; the invariants below say
   instead that no action in this machine reaches them. *)

\* The user allows the work to go, in a run that found some.
Allow ==
  /\ ~wip
  /\ wip' = TRUE
  /\ UNCHANGED <<verdict, cause, dir, branch, branchRule, uncommitted, ignored, taking, outcome>>

Idle == UNCHANGED vars

Next ==
  \/ WorkAppears \/ IgnoredAppears
  \/ Judge \/ JudgeTooEarly \/ KeepUnread
  \/ BeginTake \/ TakeAway \/ TakeRefusesUncommitted \/ TakeDiscarding
  \/ UserRemoves
  \/ DeleteBranch \/ BranchKeptByGit
  \/ Allow \/ Idle

Judges == Judge \/ JudgeTooEarly \/ KeepUnread

Spec == Init /\ [][Next]_vars /\ WF_vars(Judges)

(* ----------------------------------------------------------------------------------------------
 * INVARIANTS: the three rules the code writes, and the two shapes this model exists to rule out.
 *)

\* Nothing is deleted in place of an unread directory: `remove` is the only verdict `verdictOf`
\* produces for a directory it read and found clean (cleanup.ts:194), and the user's own removal
\* is refused until `list()` has judged it (cleanup.ts:1055).
NotDeletedWhileUnjudged == (dir = "gone") => verdict # "unjudged"

\* A kept verdict deletes nothing: `keptRow` writes the cause and leaves the directory alone.
KeptDeletesNothing == outcome = "kept" => dir = "there"

\* The branch never goes before the directory: reposcan's `take` deletes it only after `rm -rf`
\* (cleanup.ts:820-826).
BranchGoesAfterTheDirectory == (branch = "deleted") => dir = "gone"

\* Uncommitted work is never thrown away without the user's word (cleanup.ts:957).
NoWorkWithoutTheWord == (outcome = "removed" /\ uncommitted) => wip

(* ----------------------------------------------------------------------------------------------
 * TEMPORAL: a verdict is reached. The settings page draws `verdict: null` for a worktree that was
 * never judged, and a scan that left one unjudged would leave a row nobody can act on.
 *)
AVerdictComes == (verdict = "unjudged") ~> (verdict # "unjudged")

================================================================================================
