------------------------------ MODULE ExternalChat ------------------------------
(*
 * Machine 9 of docs/state-machines.md: a chat-platform account, one message in, one reply out.
 *
 * Code this models:
 *   apps/host/src/channels/service.ts    — the account: `add` (130-166), `update` (190-235), the
 *                                          reader loop (314-374), the status writes (329-359),
 *                                          `deliver` (244-253, 487-527), the split call (487-492),
 *                                          files (450-471, 494-511).
 *   apps/host/src/channels/store.ts      — the status column and its vocabulary (50-57).
 *   apps/host/src/channels/capability.ts — the capability bits (8-19) and the per-platform table
 *                                          (31-50): quote, attachment, typing, and the length limit.
 *   apps/host/src/channels/platforms.ts  — which method each platform has (57-91).
 *   apps/host/src/channels/split.ts      — the splitter: measured on the rendered text (18),
 *                                          lines first (72-92), a long line by code point (56-70,
 *                                          96-99), fences closed and reopened (33, 74-78).
 *   apps/host/src/channels/index.ts:43-81 — the four `channels.*` ops and the `channels` target.
 *   apps/host/src/channels/parse.ts      — direct messages only (131, 215, 266, 458-461).
 *
 * Two machines in one file, because they meet in `deliver`: the *account* (a status that decides
 * whether anything is read or written at all) and the *outbound reply* (split into parts that fit
 * the platform's limit). The platform is a variable rather than a constant so that the capability
 * rules are checked for all four at once — the DingTalk branch is one of the things this model is
 * here to state.
 *)

EXTENDS Naturals, FiniteSets, TLC

CONSTANTS
  Platforms,
  Whole         (* the length of the reply being split, in blocks. *)

(* capability.ts:35,40,45,49 hold 4096 / 2000 / 5000 / 40000. Scaled down here so the splitter's
   arithmetic stays small; the order between them is what matters and is kept.
   `Limit[p]` is the rendered characters one message may hold. *)
Limit == [telegram |-> 3, discord |-> 2, dingtalk |-> 3, slack |-> 5]

(* capability.ts:34,39,45,48 — quote 1<<0, attachment 1<<1, typing 1<<2, read through `has()`.
   DingTalk's bitfield is literally 0. *)
Caps ==
  [telegram |-> {"quote", "attachment", "typing"},
   discord |-> {"quote", "attachment", "typing"},
   dingtalk |-> {},
   slack |-> {"quote", "attachment", "typing"}]

VARIABLES
  platform,    (* one of Platforms: fixed at `add`, and `update` has no argument for it. *)
  status,      (* "disabled" | "connecting" | "connected" | "needs_reauth" | "error" | "target_unavailable" *)
  inbound,     (* "none" | "parsed" | "dropped" | "accepted" | "deferred" *)
  outbound,    (* "none" | "split" | "sent" | "failed" *)
  parts,       (* how many pieces the reply became *)
  files,       (* how many files ride along *)
  mirror       (* the account's `mirror` switch: replies go out only while it is on *)

vars == <<platform, status, inbound, outbound, parts, files, mirror>>

\* split.ts:18 — the pieces a text of `Whole` blocks becomes under `limit`.
PartCount(limit) == (Whole + limit - 1) \div limit

Init ==
  /\ platform \in Platforms
  /\ status = "disabled"
  /\ inbound = "none"
  /\ outbound = "none"
  /\ parts = 0
  /\ files = 0
  /\ mirror = TRUE

\* service.ts:190-235 — enabling the account starts a reader loop.
Enable ==
  /\ status = "disabled"
  /\ status' = "connecting"
  /\ UNCHANGED <<platform, inbound, outbound, parts, files, mirror>>

Disable ==
  /\ status # "disabled"
  /\ status' = "disabled"
  (* Disarming the loop takes what was in hand with it: nothing is half-sent on a disabled
     account. *)
  /\ inbound' = "none"
  /\ outbound' = "none"
  /\ parts' = 0
  /\ files' = 0
  /\ UNCHANGED <<platform, mirror>>

\* service.ts:358-359 — the session opened.
Connects ==
  /\ status = "connecting"
  /\ status' = "connected"
  /\ UNCHANGED <<platform, inbound, outbound, parts, files, mirror>>

\* service.ts:329-333 — the token was refused. Nothing retries it by itself: only a new token
\* (`update`, which passes through `connecting`) can.
AuthRefused ==
  /\ status \in {"connecting", "connected", "error"}
  /\ status' = "needs_reauth"
  (* The reader loop returns: nothing that had been parsed is written anywhere. *)
  /\ inbound' = "none"
  /\ outbound' = "none"
  /\ parts' = 0
  /\ files' = 0
  /\ UNCHANGED <<platform, mirror>>

\* service.ts:345-347 — anything else, retried 2 s doubling to 60 s.
OtherFailure ==
  /\ status = "connected"
  (* The read loop is what fails; a reply on its way out fails on its own (`SendingFails`). *)
  /\ outbound = "none"
  /\ status' = "error"
  /\ UNCHANGED <<platform, inbound, outbound, parts, files, mirror>>

\* service.ts:349-356 — the backoff elapsed.
Backoff ==
  /\ status = "error"
  /\ outbound = "none"
  /\ status' = "connecting"
  /\ UNCHANGED <<platform, inbound, outbound, parts, files, mirror>>

\* service.ts:337-343 — the conversation it posts into is gone or archived.
TargetGone ==
  /\ status \in {"connecting", "connected", "error"}
  /\ status' = "target_unavailable"
  /\ inbound' = "none"
  /\ outbound' = "none"
  /\ parts' = 0
  /\ files' = 0
  /\ UNCHANGED <<platform, mirror>>

\* parse.ts — a direct message arrives and is understood.
Receives ==
  /\ status = "connected"
  /\ inbound = "none"
  /\ inbound' = "parsed"
  /\ UNCHANGED <<platform, status, outbound, parts, files, mirror>>

\* service.ts:383-386 — the sender is not on the allowlist.
Drops ==
  /\ inbound = "parsed"
  /\ inbound' = "dropped"
  /\ UNCHANGED <<platform, status, outbound, parts, files, mirror>>

\* service.ts:407-421 — it becomes a message in the group.
Accepts ==
  /\ inbound = "parsed"
  /\ inbound' = "accepted"
  /\ UNCHANGED <<platform, status, outbound, parts, files, mirror>>

\* service.ts:388-390 — the group is gone; the account says so.
Defers ==
  /\ inbound = "parsed"
  /\ inbound' = "deferred"
  /\ status' = "target_unavailable"
  /\ UNCHANGED <<platform, outbound, parts, files, mirror>>

\* service.ts:244-253 — a reply is mirrored only if it is one of the agent's, it has a root, and
\* the account has `mirror` on.
Splits ==
  /\ outbound = "none"
  /\ inbound = "accepted"
  /\ status = "connected"
  /\ mirror
  /\ outbound' = "split"
  /\ parts' = PartCount(Limit[platform])
  /\ UNCHANGED <<platform, status, inbound, files, mirror>>

\* capability.ts:34 — a file rides along only where the platform takes one.
Attaches ==
  /\ outbound = "split"
  /\ "attachment" \in Caps[platform]
  /\ files' = 1
  /\ UNCHANGED <<platform, status, inbound, outbound, parts, mirror>>

\* service.ts:512-522 — every piece and file handed to the platform.
Sends ==
  /\ outbound = "split"
  /\ parts > 0
  /\ outbound' = "sent"
  /\ UNCHANGED <<platform, status, inbound, parts, files, mirror>>

SendingFails ==
  /\ outbound = "split"
  /\ outbound' = "failed"
  /\ UNCHANGED <<platform, status, inbound, parts, files, mirror>>

\* The next message can come.
Clear ==
  /\ inbound \in {"dropped", "accepted", "deferred"}
  /\ inbound' = "none"
  /\ outbound' = "none"
  /\ parts' = 0
  /\ files' = 0
  /\ UNCHANGED <<platform, status, mirror>>

Idle == UNCHANGED vars

Next ==
  \/ Enable \/ Disable \/ Connects \/ AuthRefused \/ OtherFailure \/ Backoff \/ TargetGone
  \/ Receives \/ Drops \/ Accepts \/ Defers
  \/ Splits \/ Attaches \/ Sends \/ SendingFails \/ Clear
  \/ Idle

Resolves == Connects \/ AuthRefused \/ OtherFailure \/ TargetGone

Spec == Init /\ [][Next]_vars /\ WF_vars(Resolves)

(* ----------------------------------------------------------------------------------------------
 * INVARIANTS: what a message and an account must never contradict.
 *)

\* split.ts:18 — every piece fits the platform's limit, and there is no piece more than needed.
\* (Before a reply is split there are no pieces, which is not a failure of the rule.)
PartsFit == parts = 0 \/ parts * Limit[platform] >= Whole

PartsAreNoMoreThanNeeded == parts = 0 \/ parts = PartCount(Limit[platform])

\* A reply is only ever mirrored on a live account (service.ts:252-253).
NothingGoesOutWhileOff == outbound \in {"split", "sent"} => status = "connected"

\* A reply that was mirrored had something to mirror: `split` is only reached from an accepted
\* message, and a message is only accepted on a connected account.
OnlyAcceptedRepliesGoOut == outbound \in {"split", "sent"} => inbound = "accepted"

\* capability.ts:45 — DingTalk has no attachment bit, so no file can ride along. The model states
\* it for every platform at once: a file is only attached where the bit is set.
NoFilesWhereThePlatformTakesNone == files > 0 => "attachment" \in Caps[platform]

\* service.ts:329-333 — a refused token ends the loop. Nothing reads or writes until a new token
\* arrives, which is what makes `needs_reauth` different from `error`.
NothingHappensWhileTheTokenIsRefused ==
  status = "needs_reauth" => inbound = "none" /\ outbound \notin {"split", "sent"}

(* ----------------------------------------------------------------------------------------------
 * TEMPORAL: an attempt resolves. A connection that hung in `connecting` for ever would leave the
 * settings page saying "connecting" with nothing behind it.
 *)
AnAttemptResolves ==
  (status = "connecting")
    ~> (status \in {"connected", "needs_reauth", "error", "target_unavailable", "disabled"})

\* A message that arrived is dealt with: accepted, dropped or deferred, never left in `parsed`.
AMessageIsDealtWith == (inbound = "parsed") ~> (inbound # "parsed" \/ status # "connected")

================================================================================================
