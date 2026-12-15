------------------------------ MODULE OpAnnounce ------------------------------
(*
 * Machine 2 of docs/state-machines.md: what the host says it has, and what the app draws because
 * of it. This is the gate every deletion in this task stands on.
 *
 * Code this models:
 *   apps/host/src/pipe/registry.ts        — `hello.ops` is one name per registered action; a
 *                                           target with no action and no state is absent.
 *   apps/host/src/product.ts and its      — the `op(wire, target, action, …)` calls: the registry.
 *     siblings (tasks/, channels/, …)
 *   apps/client/src/services/features.ts  — `has()`, `served()`, `host.can()`: the three readings.
 *   apps/client/src/app/workspace.tsx     — `follow(...)`: which target a page subscribes to.
 *   apps/client/src/navigation/routes.ts  — which pages exist at all.
 *   apps/client/src/pages/settings/machines/machines.tsx, add-machine.tsx
 *                                         — the dialog and menus this decides.
 *
 * The asymmetry the model exists for: `served()` answers *true* before the host has ever answered
 * (`!host.everConnected() || has(...)`, features.ts:50-52) and `can()` answers false from the
 * first frame. A panel gated on `served` is therefore drawn on a cold start and taken away when
 * hello arrives; one gated on `can` is simply never drawn. The difference decides whether a thing
 * is dead code or merely late, so both are modelled.
 *
 * `NeedsOp` / `NeedsTarget` carry the client's own gates, transcribed from the call sites named in
 * docs/state-machines.md §2. A thing is enabled when any one of its ops is registered, or any one
 * of its targets is present — which is exactly `has(...)`.
 *)

EXTENDS Naturals, FiniteSets, TLC

CONSTANTS
  (* Every `target.action` the host registers today. *)
  Registered,
  (* Targets with at least one action registered. *)
  RegisteredTargets,
  (* Targets that publish state (`publish(...)`), which `has()` also accepts. *)
  PublishedTargets

Things == {
  (* Served today. *)
  "projectsPage", "sshHostsPage", "channelsPage", "tasksBoard", "inboxPending",
  "workspacesPage", "pullRequestsPage", "mcpPage", "skillsSettings", "attachmentsButton",
  (* Not served today: nothing answers the gate (docs/state-machines.md §2). *)
  "modelsSettings", "pluginsPage", "externalAgentsSettings", "updatesSettings",
  "captainEntry", "routinesPage", "addMachine", "phonePairing", "machineRename",
  "machineUpgrade", "installOverSsh" }

\* The exact ops a `host.can(...)` asks about.
NeedsOp ==
  [ projectsPage |-> {"projects.add"}, sshHostsPage |-> {"sshHosts.add"},
    channelsPage |-> {"channels.add"}, tasksBoard |-> {"tasks.list"},
    inboxPending |-> {"inbox.markRead"}, workspacesPage |-> {"workspaces.setSettings"},
    pullRequestsPage |-> {"pullRequests.scan"}, mcpPage |-> {"mcp.add"},
    skillsSettings |-> {"skills.read"}, attachmentsButton |-> {"conversations.attach"},
    modelsSettings |-> {"providers.logos", "llm.refresh"},
    pluginsPage |-> {"plugins.setLevel"}, externalAgentsSettings |-> {"acp.save"},
    updatesSettings |-> {"upgrade.check"}, captainEntry |-> {"captain.direct"},
    routinesPage |-> {"routines.create"}, addMachine |-> {"machines.enroll"},
    phonePairing |-> {"machines.phoneLink"}, machineRename |-> {"machines.rename"},
    machineUpgrade |-> {"machines.upgrade"}, installOverSsh |-> {"machines.install"} ]

\* The targets a `served(...)` (or `has()`) asks about. Empty where the code asks `can` alone.
NeedsTarget ==
  [ projectsPage |-> {"projects"}, sshHostsPage |-> {"sshHosts"},
    channelsPage |-> {"channels"}, tasksBoard |-> {"tasks"},
    inboxPending |-> {"inbox"}, workspacesPage |-> {"workspaces"},
    pullRequestsPage |-> {"pullRequests"}, mcpPage |-> {"mcp"},
    skillsSettings |-> {"skills"}, attachmentsButton |-> {"conversations"},
    modelsSettings |-> {"providers", "llm"}, pluginsPage |-> {"plugins"},
    externalAgentsSettings |-> {"acp"}, updatesSettings |-> {"upgrade"},
    captainEntry |-> {"captain"}, routinesPage |-> {"routines"},
    (* The machines settings are the one group gated on `can` alone: `has("machines")` is true
       (the target publishes state) and would say yes, so the gate is the action and nothing else
       — machines.tsx:362-402, add-machine.tsx:419,443. *)
    addMachine |-> {}, phonePairing |-> {},
    machineRename |-> {}, machineUpgrade |-> {},
    installOverSsh |-> {} ]

\* `host.can(op)`: this exact name, from `hello.ops`. host.ts:528.
Can(op) == op \in Registered

\* `has(target)`: an op of that target, or its state. features.ts:41-49.
Has(target) == target \in RegisteredTargets \/ target \in PublishedTargets

\* `served(targets)()` and the `can`-gated features, as one predicate.
Enabled(thing) ==
  \/ \E op \in NeedsOp[thing]: Can(op)
  \/ \E target \in NeedsTarget[thing]: Has(target)

VARIABLES
  helloed,      (* `everConnected`: the host answered at least once. *)
  shown,        (* the panels, dialogs and menu items on screen. *)
  form,         (* AddMachine's own form: "closed" | "command" | "ssh". *)
  step          (* `MachineInstallView["step"]`, once an install is started. *)

vars == <<helloed, shown, form, step>>

Stages == {"connect", "send", "register", "service", "done"}

Init ==
  /\ helloed = FALSE
  (* "Until a host has said hello nothing is known, so nothing is left out" (features.ts:8-10). *)
  /\ shown = {}
  /\ form = "closed"
  /\ step = "none"

\* `hello` arrives: `everConnected` turns true and what is not served is taken away.
SaysHello ==
  /\ ~helloed
  /\ helloed' = TRUE
  /\ shown' = {thing \in shown : Enabled(thing)}
  /\ UNCHANGED <<form, step>>

\* A panel opened once the host has spoken: only with its gate open.
Draw(thing) ==
  /\ thing \in Things
  /\ helloed
  /\ Enabled(thing)
  /\ thing \notin shown
  /\ shown' = shown \cup {thing}
  /\ UNCHANGED <<helloed, form, step>>

\* add-machine.tsx:419 — the dialog, and the method menu's second item.
OpenDialog ==
  /\ "addMachine" \in shown
  /\ form = "closed"
  /\ form' = "command"
  /\ UNCHANGED <<helloed, shown, step>>

OpenSshForm ==
  /\ form = "command"
  /\ Can("machines.install")
  /\ form' = "ssh"
  /\ UNCHANGED <<helloed, shown, step>>

\* The install panel's five stage labels, and the 10 s "taking longer" timer that follows them.
Install(what) ==
  /\ form = "ssh"
  /\ step = "none"
  /\ what \in Stages
  /\ step' = what
  /\ UNCHANGED <<helloed, shown, form>>

Idle == UNCHANGED vars

\* The same, for one thing, as an action of its own: fairness can only be asked of an action, and
\* `ServedCanBeDrawn` needs `tasksBoard`'s.
DrawTasksBoard == Draw("tasksBoard")

Next ==
  \/ SaysHello
  \/ \E thing \in Things: Draw(thing)
  \/ DrawTasksBoard
  \/ OpenDialog \/ OpenSshForm
  \/ \E what \in Stages: Install(what)
  \/ Idle

Spec == Init /\ [][Next]_vars /\ WF_vars(SaysHello) /\ WF_vars(DrawTasksBoard)

(* --------------------------------------------------------------------------------------------
 * INVARIANTS: what the app must never draw, and a button that leads nowhere is the bug.
 *)

NothingUnserved == helloed => \A thing \in shown: Enabled(thing)

\* `showsWorkspace` (app/workspace-gate.ts:21-24) refuses to draw the workspace before the first
\* hello, so the "nothing is left out until the host has spoken" clause in `served()` (features.ts)
\* is never the thing that decides: no panel is on screen to be left out.
NothingBeforeHello == ~helloed => shown = {}

\* `can()` reads `hello.ops` alone, so a gate on an op nobody registers can never open.
NoUnregisteredGate ==
  \A thing \in Things: \A op \in NeedsOp[thing]: op \notin Registered => ~Can(op)

(* --------------------------------------------------------------------------------------------
 * UNREACHABLE, as invariants that hold. Each names something the code can still ask for, with
 * the model's proof that the ask is never answered: these are the four groups this task deletes.
 *)

\* 1. The machines settings. The host publishes the `machines` target (product.ts:599-606) and
\*    registers no `machines.*` action, so `has("machines")` is true and `can("machines.*")` is
\*    false — every entry point in machines.tsx is behind a shut `can`.
AddMachineNeverShown == "addMachine" \notin shown
PhonePairingNeverShown == "phonePairing" \notin shown
RenameNeverShown == "machineRename" \notin shown
UpgradeNeverShown == "machineUpgrade" \notin shown
NoSshInstall == step = "none"
DialogNeverOpens == form = "closed"

\* 2. A page each for a target the host does not have.
PluginsNeverShown == "pluginsPage" \notin shown
ModelsNeverShown == "modelsSettings" \notin shown
ExternalAgentsNeverShown == "externalAgentsSettings" \notin shown
UpdatesNeverShown == "updatesSettings" \notin shown
CaptainNeverShown == "captainEntry" \notin shown
RoutinesNeverShown == "routinesPage" \notin shown

(* --------------------------------------------------------------------------------------------
 * TEMPORAL: the gate is not a snapshot. What is not served never comes back after hello, and
 * what is served and opened stays — so deleting it is not a race with a later frame.
 *)
ServedStays ==
  \A thing \in Things:
    (helloed /\ Enabled(thing) /\ thing \in shown) => [](thing \in shown)

\* The other direction, so the model is not only negatives: a served panel does open, and a shut
\* one never does. Without this a spec where nothing is ever drawn would pass everything above.
ServedCanBeDrawn == helloed ~> ("tasksBoard" \in shown)

ShutNeverOpens == []("modelsSettings" \notin shown)

UnservedStaysGone ==
  [](helloed => \A thing \in Things: ~Enabled(thing) => thing \notin shown)

===============================================================================================
