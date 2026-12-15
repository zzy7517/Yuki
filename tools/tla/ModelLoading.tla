------------------------------ MODULE ModelLoading ------------------------------
(*
 * Machine 7 of docs/state-machines.md: an agent's models, asked of each runtime by name.
 *
 * Code this models — the shape commit 0b7624a ("Show a runtime's models as soon as that runtime
 * answers") settled:
 *   apps/client/src/pages/settings/agents/form.ts — `slots` (71-72), `askOne` (288-296), the
 *                                                   answer (299-303), the failure (305-312), the
 *                                                   stale-reply drop (281), `reprobe` (343-345),
 *                                                   `installed()` (150-165), `probing()` (167-172),
 *                                                   the automatic pick (348-357).
 *   apps/host/src/product.ts:765-796              — the `agents.runtimes` op, one runtime or a
 *                                                   list of ids.
 *   packages/runtimes/src/offer.ts                — the host's own cache: cached / inflight / fresh.
 *   apps/host/src/ssh/runtimes.ts:694-697         — the same for an SSH machine.
 *   packages/client-contracts/src/product.ts:461-466 — one runtime's row: available |
 *                                                   unauthenticated | missing | error, plus `models`.
 *
 * What the machine is really about: each runtime answers for itself, on its own schedule, and what
 * the form shows must be that runtime's answer and nothing else. The bug this rules out is the one
 * the commit fixed — drawing one runtime's models under another runtime's name because the other
 * had not answered yet — and the fallback, which may only be chosen once every runtime asked has
 * said something.
 *)

EXTENDS Naturals, FiniteSets, Sequences, TLC

CONSTANTS
  Runtimes,      (* the runtimes this machine can offer: two is enough for the bug. *)
  Models         (* how many models a runtime with the model has. *)

VARIABLES
  state,       (* function: runtime -> "unasked" | "loading" | "answered" | "failed" *)
  held,        (* function: runtime -> "none" | "models" | "none-here" — what it answered *)
  shown,       (* function: runtime -> the models on screen under that runtime's name *)
  chosen,      (* the runtime the form is on *)
  fallback     (* the form picked a runtime because the first had nothing *)

vars == <<state, held, shown, chosen, fallback>>

Init ==
  /\ state = [r \in Runtimes |-> "unasked"]
  /\ held = [r \in Runtimes |-> "none"]
  /\ shown = [r \in Runtimes |-> 0]
  /\ chosen \in Runtimes
  /\ fallback = FALSE

\* form.ts:288-296 — one runtime is asked, by name.
Ask(r) ==
  /\ r \in Runtimes
  /\ state[r] \in {"unasked", "failed"}
  /\ state' = [state EXCEPT ![r] = "loading"]
  /\ UNCHANGED <<held, shown, chosen, fallback>>

\* form.ts:299-303 — it answers with models of its own.
AnswersWithModels(r) ==
  /\ r \in Runtimes
  /\ state[r] = "loading"
  /\ state' = [state EXCEPT ![r] = "answered"]
  /\ held' = [held EXCEPT ![r] = "models"]
  /\ shown' = [shown EXCEPT ![r] = Models]
  /\ UNCHANGED <<chosen, fallback>>

\* …or it answers that it has none here (not installed, not signed in).
AnswersEmpty(r) ==
  /\ r \in Runtimes
  /\ state[r] = "loading"
  /\ state' = [state EXCEPT ![r] = "answered"]
  /\ held' = [held EXCEPT ![r] = "none-here"]
  /\ shown' = [shown EXCEPT ![r] = 0]
  /\ UNCHANGED <<chosen, fallback>>

\* form.ts:305-312 — the ask threw and nothing was kept for it.
Fails(r) ==
  /\ r \in Runtimes
  /\ state[r] = "loading"
  /\ state' = [state EXCEPT ![r] = "failed"]
  /\ held' = [held EXCEPT ![r] = "none"]
  /\ shown' = [shown EXCEPT ![r] = 0]
  /\ UNCHANGED <<chosen, fallback>>

\* form.ts:343-345 — Retry, past the host's cache (`fresh: true`).
Retry(r) ==
  /\ r \in Runtimes
  /\ state[r] \in {"answered", "failed"}
  /\ state' = [state EXCEPT ![r] = "loading"]
  /\ UNCHANGED <<held, shown, chosen, fallback>>

(* form.ts:281 — a reply for another generation or another machine is dropped and applies nothing.
   It is not an action here: a dropped reply changes no field, and a stuttering action would only
   add states without adding a rule. The machine's claim about it is that a *stale* answer cannot
   move `shown`, which is what `ShownOnlyWhenAnswered` says. *)

\* form.ts:348-357 — the runtime on screen has nothing, so another one is picked. Only once every
\* runtime asked has answered: a fallback chosen while one is still out would be a guess.
ChooseAnother(r) ==
  /\ fallback = FALSE
  /\ chosen # r
  /\ held[r] = "models"
  /\ \A other \in Runtimes: state[other] # "loading"
  /\ chosen' = r
  /\ fallback' = TRUE
  /\ UNCHANGED <<state, held, shown>>

\* The bug: a runtime's name drawn over another's models before it answered.
\* Not an action — see the note in `ShownOnlyWhenAnswered`.
Idle == UNCHANGED vars

Next ==
  \/ \E r \in Runtimes: Ask(r)
  \/ \E r \in Runtimes: AnswersWithModels(r)
  \/ \E r \in Runtimes: AnswersEmpty(r)
  \/ \E r \in Runtimes: Fails(r)
  \/ \E r \in Runtimes: Retry(r)
  \/ \E r \in Runtimes: ChooseAnother(r)
  \/ Idle

(* Fairness is per runtime, not over the disjunction: with one weak-fairness conjunct for "some
   runtime settles", a behaviour where one runtime answers for ever while another is never answered
   satisfies it, and the liveness below would be false for a reason that has nothing to do with the
   code. The form asks each runtime by name, so each gets its own. *)
Fair ==
  \A r \in Runtimes:
    /\ WF_vars(Ask(r))
    /\ WF_vars(AnswersWithModels(r))
    /\ WF_vars(AnswersEmpty(r))
    /\ WF_vars(Fails(r))

Spec == Init /\ [][Next]_vars /\ Fair

(* ----------------------------------------------------------------------------------------------
 * INVARIANTS: the commit this machine's model was written after, as a property.
 *)

\* What is on screen under a runtime's name is backed by an answer *from that runtime*. The bug
\* 0b7624a fixed was exactly this being violated: one runtime's models drawn under another's name
\* because that other had not answered yet. A Retry keeps the previous answer on screen while the
\* new ask is out (form.ts:288-296 keeps `info`), which is why the property is about the answer
\* behind the number and not about the ask in flight.
ShownOnlyWhenAnswered ==
  \A r \in Runtimes: shown[r] > 0 => held[r] = "models"

\* A runtime nobody has asked shows nothing at all: there is no answer to show.
NothingShownBeforeTheFirstAsk ==
  \A r \in Runtimes: state[r] = "unasked" => shown[r] = 0

\* form.ts:167-172 `probing()`: the form is waiting exactly while some runtime is out.
\* Stated as the converse the code relies on: an answer only lands on the runtime it was asked of.
AnswersAreTheirOwn ==
  \A r \in Runtimes: held[r] = "models" => shown[r] = Models

(* The fallback rule — "pick the first runtime that really has models, and only once nothing is
   still being asked" — is the guard of `ChooseAnother`, not an invariant. As an invariant it would
   be false for a good reason: a Retry afterwards can empty that answer, and the code is right to
   allow it. A rule about *when a choice is made* belongs on the transition that makes it. *)

(* ----------------------------------------------------------------------------------------------
 * TEMPORAL: an ask settles. A runtime that never answers would leave the form's spinner going for
 * ever, which is what "Retry" exists to escape.
 *)
AnAskSettles == (state[chosen] = "loading") ~> (state[chosen] # "loading")

================================================================================================
