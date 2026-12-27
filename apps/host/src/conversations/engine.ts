/*
 * The engine: who a message wakes, and how a reply runs.
 *
 * A reply is a turn of the member's runtime session (`sessions`), told with a briefing of what it
 * has not seen (`briefing.ts`); what the turn said
 * is folded into rows on the way (`sessions/fold.ts`) and kept on the reply's row (`reply.ts`)
 * when it ends.
 *
 * - A lane per (conversation, agent): one reply of an agent in flight at a time in a
 *   conversation, the rest queued behind it in the order they came.
 * - A send joins the reply in flight by default (`steer`, ADR-0001); `queue` starts another behind
 *   it. When there is none to join (it ended under the message, the runtime takes no steer), the
 *   message gets a reply of its own, so the words are not lost.
 *
 * - Nothing is held back. A message whose every reader is busy is a message of the conversation at
 *   once, with its replies queued behind those in flight.
 * - Historical topics can wake another agent with `@Name` at the start of a line of a reply.
 *   Direct project chats only coordinate through explicit agent requests.
 *
 * - A direct project chat addresses its bound agent. A historical topic without a
 *   direct recipient needs an explicit mention (see leaderOf in scope.ts).
 * - Each chat has its own session. The same agent may reply in several chats of a project
 *   concurrently. Only collaboration requests use the project's per-agent queue.
 * - What a turn does belongs to the chat of that turn: its tools, its directories, what it
 *   spends and what it posts. Nothing is read off a mutable "current chat".
 */
import { ConversationState } from "./conversation-state";
import { ConversationHistory, settlesWithin } from "./conversation-history";
import { ReplyQueue } from "./reply-queue";
import type { EngineDeps } from "./dependencies";
import { QueuedMessages } from "./queued-messages";
import { ConversationSender } from "./sender";
import { ConversationMembers } from "./members";
import { Collaborations } from "./collaborations";

export class Engine {
  readonly #state: ConversationState;
  readonly #history: ConversationHistory;
  readonly #replies: ReplyQueue;
  readonly queue;
  readonly questions;
  readonly conversations;
  readonly timeline;
  readonly connectProduct;
  readonly attachmentOwner;
  readonly memoryNote;
  readonly publishConversation;
  readonly writingIn;
  readonly lookupWaveSeq;
  readonly busyIn;
  readonly isLaneBusy;
  readonly onLaneSettled;
  readonly inSequence;
  readonly inContext;
  readonly messageFor;
  readonly handoffBefore;
  readonly turn;
  readonly recover;
  readonly rejoinMachine;
  readonly send;
  readonly canDeliver;
  readonly note;
  readonly deliver;
  readonly trySteer: ConversationSender["steering"]["trySteer"];
  readonly markNotJoined;
  readonly editLockOf;
  readonly setQueuedEditLeaseMs;
  readonly lockQueuedEdit;
  readonly unlockQueuedEdit;
  readonly saveQueuedEdit;
  readonly recall;
  readonly deliverNow;
  readonly stop;
  readonly abilities;
  readonly resetContext;
  readonly retract;
  readonly retry;
  readonly rewind;
  readonly part;
  readonly requireIdleProjectChat;
  readonly switchProjectAgent;
  readonly appoint;
  readonly busyAnywhere;
  readonly stopSpoken;
  speakFor: Collaborations["speakFor"];

  constructor(deps: EngineDeps) {
    const state = new ConversationState(deps);
    this.#state = state;
    this.queue = state.queue;
    this.questions = state.questions;
    this.conversations = deps.conversations;
    this.timeline = deps.timeline;
    const replies = new ReplyQueue(state, this);
    this.#replies = replies;
    const { runtime } = replies;
    const history = new ConversationHistory(state, replies);
    this.#history = history;
    const queued = new QueuedMessages(state, replies);
    const sender: ConversationSender = new ConversationSender(
      state,
      replies,
      this,
    );
    const members = new ConversationMembers(state, runtime.context, history);
    const collaboration = new Collaborations(runtime);
    this.connectProduct = state.access.connectProduct.bind(state.access);
    this.attachmentOwner = state.access.attachmentOwner.bind(state.access);
    this.memoryNote = state.access.memoryNote.bind(state.access);
    this.publishConversation = state.access.publishConversation.bind(
      state.access,
    );
    this.writingIn = state.writingIn.bind(state);
    this.lookupWaveSeq = state.lookupWaveSeq.bind(state);
    this.busyIn = state.busyIn.bind(state);
    this.isLaneBusy = state.isLaneBusy.bind(state);
    this.onLaneSettled = state.onLaneSettled.bind(state);
    this.inSequence = state.inSequence;
    this.inContext = state.inContext;
    this.messageFor = runtime.briefing.messageFor.bind(runtime.briefing);
    this.handoffBefore = runtime.briefing.handoffBefore.bind(runtime.briefing);
    this.turn = runtime.turns.turn.bind(runtime.turns);
    this.recover = runtime.turns.recover.bind(runtime.turns);
    this.rejoinMachine = runtime.turns.rejoinMachine.bind(runtime.turns);
    this.send = sender.send.bind(sender);
    this.canDeliver = state.canDeliver.bind(state);
    this.note = sender.note.bind(sender);
    this.deliver = sender.deliver.bind(sender);
    this.trySteer = sender.steering.trySteer.bind(sender.steering);
    this.markNotJoined = sender.steering.markNotJoined.bind(sender.steering);
    this.editLockOf = queued.editLockOf.bind(queued);
    this.setQueuedEditLeaseMs = queued.setQueuedEditLeaseMs.bind(queued);
    this.lockQueuedEdit = queued.lockQueuedEdit.bind(queued);
    this.unlockQueuedEdit = queued.unlockQueuedEdit.bind(queued);
    this.saveQueuedEdit = queued.saveQueuedEdit.bind(queued);
    this.recall = queued.recall.bind(queued);
    this.deliverNow = queued.deliverNow.bind(queued);
    this.stop = history.stop.bind(history);
    this.abilities = history.abilities.bind(history);
    this.resetContext = history.resetContext.bind(history);
    this.retract = history.retract.bind(history);
    this.retry = history.retry.bind(history);
    this.rewind = history.rewind.bind(history);
    this.part = members.part.bind(members);
    this.requireIdleProjectChat = members.requireIdleProjectChat.bind(members);
    this.switchProjectAgent = members.switchProjectAgent.bind(members);
    this.appoint = members.appoint.bind(members);
    this.busyAnywhere = collaboration.busyAnywhere.bind(collaboration);
    this.stopSpoken = collaboration.stopSpoken.bind(collaboration);
    this.speakFor = collaboration.speakFor.bind(collaboration);
  }

  /** Whether the host is going away: nothing new is to be started or written from here. */
  get closing(): boolean {
    return this.#state.closing;
  }

  /* ---------------------------------------------------------------- closing */

  /**
   * Withdraw any not-yet-started held chat inputs from live runtimes before broker/SSH sockets
   * close during host shutdown, so detached runtimes do not auto-start queued turns while away.
   */
  async withdrawQueuedHolds(): Promise<void> {
    const held = this.#state.deps.timeline
      .active()
      .filter(
        (row) => row.status === "queued" && this.#state.queue.pending(row.id),
      )
      .flatMap((row) => {
        const sessionId = this.#state.deps.conversations.participant(
          row.conversationId,
          row.agentId ?? "",
        )?.sessionId;
        return sessionId == null ? [] : [{ sessionId, replyId: row.id }];
      });
    if (held.length === 0) {
      return;
    }
    await settlesWithin(
      Promise.all(
        held.map((one) =>
          this.#state.deps.sessions.withdrawHold(one.sessionId, one.replyId),
        ),
      ),
      this.#state.stopGraceMs,
    );
  }

  /**
   * The host is going away. Every reply in flight is stopped and, if it ends within the grace,
   * keeps what it said; the rest end as interrupted by a restart. Then the runtime processes go.
   */
  async shutdown(): Promise<void> {
    this.#state.closing = true;
    this.#state.editLocks.dispose();
    this.#replies.runtime.turns.recovery.close();
    // What is held for a later turn is taken back from the runtimes before anything is stopped:
    // stopping the turn under way makes a runtime deliver what it holds as the next turn, and
    // none of it is to run, even for a moment in a process that is going away, on work the host
    // that starts after runs again (`recover`). The rows are left as they are.
    await this.withdrawQueuedHolds();
    // Detach daemon-hosted sessions before stopping local replies so their turns continue on the
    // daemon untouched and their rows stay `working` for the next host start to rejoin.
    this.#state.deps.sessions.detachRemote();
    // And no session begins a held input from here on, whatever a runtime still delivers.
    this.#state.deps.sessions.closing();
    const touched = new Set<string>();
    for (const row of this.#state.deps.timeline.active()) {
      if (!this.#replies.runtime.turns.recovery.shouldStop(row)) {
        continue;
      }
      if (this.#history.stopRow(row).length > 0) {
        touched.add(row.conversationId);
      }
    }
    await settlesWithin(this.#state.chatTurns.drain(), this.#state.stopGraceMs);
    for (const id of this.#replies.runtime.turns.recovery.failInterrupted()) {
      touched.add(id);
    }
    if (touched.size > 0) {
      this.#state.deps.changed([...touched]);
    }
    await this.#state.deps.sessions.closeAll();
  }
}
export { judgeMention, namedIn } from "./mentions";
export type { HeldElsewhere } from "./collaborations";
export { settlesWithin } from "./conversation-history";
