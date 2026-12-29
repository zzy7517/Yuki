/*
 * Sessions: an agent's side of a conversation, as its runtime holds it.
 *
 * A session is one runtime conversation (a Claude Code or Codex thread, reached through oar). The
 * host keeps what the runtime said in it (`session_entry`, in the clients' message shapes), and
 * what the runtime calls it (`native_id`), so the same conversation continues after a restart or
 * after an idle process was let go.
 *
 * - `Sessions` coordinates `SessionStore` and `Live`: which session holds a side of a conversation, opening
 *   one, and the sections a client reads (`core`, `transcript`, `usage`, `model`).
 * - `Live` is a runtime session that is open right now: one turn at a time, folded (`fold.ts`) into
 *   rows as it happens.
 *
 * What a session opens with, the effort asked for a thinking level, resuming, and letting an
 * idle process go.
 *
 * Each member session belongs to its conversation. The execution chat of a
 * task supplies the task id for MCP, usage and worktree cleanup. The source
 * chat that receives the report keeps its own independent session.
 *
 * An agent pinned to an SSH machine has its sessions there (`ssh/runtimes.ts`, the thin runtime):
 * the runtime session is the machine's daemon's, and what it says is streamed here and folded the
 * same way. Such a session is not this host's to end when the host stops: it is let go of
 * (`Live.detach`) and goes on there, and a host that starts again takes it up from where its
 * transcript stood (`rejoin`, by `remoteSeq`).
 */
import { SessionContexts } from "./contexts";
import type { Store } from "@yuki/host-core/store";
import type { SessionHost } from "./session-host";
import { SessionState } from "./session-state";
import { SessionConnections } from "./connections";
import { SessionTurns } from "./turns";
import { SessionRecovery } from "./recovery";
import { SessionControls } from "./controls";
import { SessionRetirement } from "./retirement";

export {
  Live,
  Unavailable,
  type RunOutcome,
  type SessionLedger,
  type TurnOptions,
  type TurnOpen,
  type HeldLanding,
  type HeldTurn,
  type SteerAttempt,
} from "./live";
export { disallowedToolsFor } from "./launch";
export type {
  BloodCommitAck,
  BloodCommitBatch,
  BloodExtraUsage,
  BloodUsageDelta,
  SessionPurpose,
  SessionRecord,
} from "./store";
export {
  BLOOD_ACP_ENV_CAPABILITY,
  BLOOD_COMMIT_BATCH_CAPABILITY,
  BLOOD_ENGINE_CAPABILITY,
  supportsBloodSessionEngine,
} from "./blood/wire";
export { parseBloodCommitBatch } from "./blood/commit";
export type { BloodApprovalRequest } from "./blood/approvals";
export type { BloodTurnResult } from "./blood/turn-commits";
export {
  BloodSessionClient,
  type BloodPromptOptions,
} from "./blood-engine";
export type {
  BloodSessionStartOptions,
  BloodSessionStartResult,
} from "./blood/drivers";

export type { TaskToolServer } from "./tool-servers";

/** The sessions the host keeps, and the runtime sessions it has open. */
export class Sessions {
  readonly useLeaderPolicy;
  readonly isLeader;
  readonly useChatTitles;
  readonly connectProduct;
  readonly useMcp;
  readonly showAll;
  readonly get;
  readonly instancesOf;
  readonly contextOf;
  readonly openOf;
  readonly letGo;
  readonly chatOf;
  readonly requestOf;
  readonly stop;
  readonly claimTaskTitle;
  readonly setTaskSessionTitle;
  readonly rustActivationOf;
  readonly imageSupport;
  readonly takesImages;
  readonly supportsLocalWorker;
  readonly refusedOf;
  readonly runtimeForSubagent;
  readonly isDaemonHosted;
  readonly isLocalBrokerOnline;
  readonly nativeActions;
  readonly settleTaskNativeChildren;
  readonly recoverNativeChildren;
  readonly reconcile;
  readonly recoverUsage;
  readonly turnRows;
  readonly onTaskOutput;
  readonly observedCommands;
  readonly open: SessionTurns["open"];
  readonly ensureBloodSession: SessionTurns["ensureBloodSession"];
  readonly run: SessionTurns["run"];
  readonly compact: SessionTurns["compact"];
  readonly forTurn;
  readonly of;
  ensure: SessionContexts["ensure"];
  readonly prepareHandoff;
  readonly markTold;
  readonly oneshot;
  readonly resumeTask: SessionRecovery["resumeTask"];
  readonly resumeChat: SessionRecovery["resumeChat"];
  readonly rejoinBackground;
  readonly detachRemote;
  readonly answerQuestion;
  readonly enqueue;
  readonly sendHeld;
  readonly withdrawHold;
  readonly stopTask;
  readonly breakdownReport;
  readonly steer;
  readonly setGoal;
  readonly clearGoal;
  readonly resources;
  readonly liveLocalSessionInputs;
  readonly nativeFile;
  readonly probeNativeFile;
  readonly stopOnMachine;
  readonly require;
  readonly transcript;
  readonly history;
  readonly image;
  readonly usage;
  readonly pushAllUsage;
  readonly nativeChildDetail;
  readonly releaseAgent;
  readonly releaseProfile;
  readonly releaseIdleConversation;
  readonly releaseConversationOnIdle;
  readonly beginRun;
  readonly endRun;
  readonly flushDeferredRelease;
  readonly releaseProject;
  readonly clearConversation;
  readonly retireIdleConversation;
  readonly clearContext;
  readonly retireAgent;
  readonly remodel;
  readonly runOver;
  readonly closing;
  readonly localBackground;
  readonly closeAll;
  readonly forgetTask;
  readonly letGoTask;

  readonly live;
  readonly blood;
  constructor(store: Store, options: SessionHost) {
    const state = new SessionState(store, options);
    const connections = new SessionConnections(state);
    const turns = new SessionTurns(state, connections);
    const contexts = new SessionContexts(state, turns);
    const recovery = new SessionRecovery(connections);
    const controls = new SessionControls(state);
    const retirement = new SessionRetirement(state);
    this.live = state.live.get.bind(state.live);
    this.blood = state.blood;
    this.useLeaderPolicy = state.useLeaderPolicy.bind(state);
    this.isLeader = state.isLeader.bind(state);
    this.useChatTitles = state.useChatTitles.bind(state);
    this.connectProduct = state.connectProduct.bind(state);
    this.useMcp = state.useMcp.bind(state);
    this.showAll = state.showAll.bind(state);
    this.get = state.get.bind(state);
    this.instancesOf = state.instancesOf.bind(state);
    this.contextOf = state.contextOf.bind(state);
    this.openOf = state.openOf.bind(state);
    this.letGo = state.letGo.bind(state);
    this.chatOf = state.chatOf.bind(state);
    this.requestOf = state.requestOf.bind(state);
    this.stop = state.stop.bind(state);
    this.claimTaskTitle = state.claimTaskTitle.bind(state);
    this.setTaskSessionTitle = state.setTaskSessionTitle.bind(state);
    this.rustActivationOf = connections.runtimes.rustActivationOf.bind(
      connections.runtimes,
    );
    this.imageSupport = connections.runtimes.imageSupport.bind(
      connections.runtimes,
    );
    this.takesImages = connections.runtimes.takesImages.bind(
      connections.runtimes,
    );
    this.supportsLocalWorker = connections.runtimes.supportsLocalWorker.bind(
      connections.runtimes,
    );
    this.refusedOf = connections.runtimes.refusedOf.bind(connections.runtimes);
    this.runtimeForSubagent = connections.runtimes.runtimeForSubagent.bind(
      connections.runtimes,
    );
    this.isDaemonHosted = connections.runtimes.isDaemonHosted.bind(
      connections.runtimes,
    );
    this.isLocalBrokerOnline = connections.runtimes.isLocalBrokerOnline.bind(
      connections.runtimes,
    );
    this.nativeActions = connections.runtimes.nativeActions.bind(
      connections.runtimes,
    );
    this.settleTaskNativeChildren =
      connections.children.settleTaskNativeChildren.bind(connections.children);
    this.recoverNativeChildren =
      connections.children.recoverNativeChildren.bind(connections.children);
    this.reconcile = connections.accounting.reconcile.bind(
      connections.accounting,
    );
    this.recoverUsage = connections.accounting.recoverUsage.bind(
      connections.accounting,
    );
    this.turnRows = connections.accounting.turnRows.bind(
      connections.accounting,
    );
    this.onTaskOutput = connections.onTaskOutput.bind(connections);
    this.observedCommands = connections.observedCommands.bind(connections);
    this.open = async (
      ...args: Parameters<SessionTurns["open"]>
    ): ReturnType<SessionTurns["open"]> => {
      const record = args[0];
      const convId =
        record.purpose === "chat" && record.conversationId !== null
          ? record.conversationId
          : null;
      if (convId !== null) {
        retirement.beginOpen(convId);
      }
      let failed = false;
      try {
        return await turns.open(...args);
      } catch (error) {
        failed = true;
        throw error;
      } finally {
        if (convId !== null) {
          retirement.endOpen(convId, { failed });
        }
      }
    };
    this.ensureBloodSession = turns.ensureBloodSession.bind(turns);
    this.run = async (
      ...args: Parameters<SessionTurns["run"]>
    ): ReturnType<SessionTurns["run"]> => {
      const record = args[0];
      const convId =
        record.purpose === "chat" && record.conversationId !== null
          ? record.conversationId
          : null;
      if (convId !== null) {
        retirement.beginRun(convId);
      }
      try {
        return await turns.run(...args);
      } finally {
        if (convId !== null) {
          retirement.endRun(convId);
        }
      }
    };
    this.compact = async (
      ...args: Parameters<SessionTurns["compact"]>
    ): ReturnType<SessionTurns["compact"]> => {
      const record = args[0];
      const convId =
        record.purpose === "chat" && record.conversationId !== null
          ? record.conversationId
          : null;
      if (convId !== null) {
        retirement.beginRun(convId);
      }
      try {
        return await turns.compact(...args);
      } finally {
        if (convId !== null) {
          retirement.endRun(convId);
        }
      }
    };
    this.forTurn = contexts.forTurn.bind(contexts);
    this.of = contexts.of.bind(contexts);
    this.ensure = contexts.ensure.bind(contexts);
    this.prepareHandoff = contexts.prepareHandoff.bind(contexts);
    this.markTold = contexts.markTold.bind(contexts);
    this.oneshot = contexts.oneshot.bind(contexts);
    this.resumeTask = async (
      ...args: Parameters<SessionRecovery["resumeTask"]>
    ): ReturnType<SessionRecovery["resumeTask"]> => {
      const record = args[0];
      const convId =
        record.purpose === "chat" && record.conversationId !== null
          ? record.conversationId
          : null;
      if (convId !== null) {
        retirement.beginOpen(convId);
      }
      let failed = false;
      try {
        const result = await recovery.resumeTask(...args);
        if ("gone" in result) {
          failed = true;
        }
        return result;
      } catch (error) {
        failed = true;
        throw error;
      } finally {
        if (convId !== null) {
          retirement.endOpen(convId, { failed });
        }
      }
    };
    this.resumeChat = async (
      ...args: Parameters<SessionRecovery["resumeChat"]>
    ): ReturnType<SessionRecovery["resumeChat"]> => {
      const record = args[0];
      const convId =
        record.purpose === "chat" && record.conversationId !== null
          ? record.conversationId
          : null;
      if (convId !== null) {
        retirement.beginOpen(convId);
      }
      let failed = false;
      try {
        const result = await recovery.resumeChat(...args);
        if ("gone" in result) {
          failed = true;
        }
        return result;
      } catch (error) {
        failed = true;
        throw error;
      } finally {
        if (convId !== null) {
          retirement.endOpen(convId, { failed });
        }
      }
    };
    this.rejoinBackground = recovery.rejoinBackground.bind(recovery);
    this.detachRemote = recovery.detachRemote.bind(recovery);
    this.answerQuestion = controls.answerQuestion.bind(controls);
    this.enqueue = controls.enqueue.bind(controls);
    this.sendHeld = controls.sendHeld.bind(controls);
    this.withdrawHold = controls.withdrawHold.bind(controls);
    this.stopTask = controls.stopTask.bind(controls);
    this.breakdownReport = controls.breakdownReport.bind(controls);
    this.steer = controls.steer.bind(controls);
    this.setGoal = controls.setGoal.bind(controls);
    this.clearGoal = controls.clearGoal.bind(controls);
    this.resources = controls.resources.bind(controls);
    this.liveLocalSessionInputs =
      controls.liveLocalSessionInputs.bind(controls);
    this.nativeFile = controls.nativeFile.bind(controls);
    this.probeNativeFile = controls.probeNativeFile.bind(controls);
    this.stopOnMachine = controls.stopOnMachine.bind(controls);
    this.require = controls.require.bind(controls);
    this.transcript = controls.transcript.bind(controls);
    this.history = controls.history.bind(controls);
    this.image = controls.image.bind(controls);
    this.usage = controls.usage.bind(controls);
    this.pushAllUsage = controls.pushAllUsage.bind(controls);
    this.nativeChildDetail = controls.nativeChildDetail.bind(controls);
    this.releaseAgent = retirement.releaseAgent.bind(retirement);
    this.releaseProfile = retirement.releaseProfile.bind(retirement);
    this.releaseIdleConversation =
      retirement.releaseIdleConversation.bind(retirement);
    this.releaseConversationOnIdle =
      retirement.releaseConversationOnIdle.bind(retirement);
    this.beginRun = retirement.beginRun.bind(retirement);
    this.endRun = retirement.endRun.bind(retirement);
    this.flushDeferredRelease =
      retirement.flushDeferredRelease.bind(retirement);
    this.releaseProject = retirement.releaseProject.bind(retirement);
    this.clearConversation = retirement.clearConversation.bind(retirement);
    this.retireIdleConversation =
      retirement.retireIdleConversation.bind(retirement);
    this.clearContext = retirement.clearContext.bind(retirement);
    this.retireAgent = retirement.retireAgent.bind(retirement);
    this.remodel = retirement.remodel.bind(retirement);
    this.runOver = retirement.runOver.bind(retirement);
    this.closing = retirement.closing.bind(retirement);
    this.localBackground = retirement.localBackground.bind(retirement);
    this.closeAll = retirement.closeAll.bind(retirement);
    this.forgetTask = retirement.forgetTask.bind(retirement);
    this.letGoTask = retirement.letGoTask.bind(retirement);
  }
}

export { spokeIn } from "./spoke-in";

export type { StoredTurnContextSources } from "./context-sources";
