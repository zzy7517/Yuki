import type { ConversationState } from "./conversation-state";
import type { ReplyQueue } from "./reply-queue";
import { ReplySteering, type SteeringHooks } from "./reply-steering";
import type { SendInput } from "./dependencies";
import type { ConversationDraft } from "./drafts";
import type { SendResult, MessageView } from "@yuki/client-contracts";
import { Refusal } from "@yuki/host-core/wire";
import { newId } from "@yuki/host-core/store";
import { canSwarmConversation } from "./scope";
import { pluginSlash, runtimeSlash, swarmSlash } from "./slash";
import type { MessageRecord } from "./store";

function validBlock(pair: readonly number[]): boolean {
  return pair.length === 2 && pair.every((n) => Number.isInteger(n) && n >= 0);
}
function trimmedText(text: string | undefined): string {
  return (text ?? "").trim();
}

export class ConversationSender {
  readonly #state: ConversationState;
  readonly #replies: ReplyQueue;
  readonly #api: SteeringHooks;
  readonly steering: ReplySteering;
  constructor(
    state: ConversationState,
    replies: ReplyQueue,
    api: SteeringHooks,
  ) {
    this.#state = state;
    this.#replies = replies;
    this.#api = api;
    this.steering = new ReplySteering(state, api);
  }

  /**
   * The user says something. The row is written and the wakes are queued before this returns; the
   * runs happen after it. A `steer` joins an agent that is already answering instead of starting a
   * second reply, and a retry with the same `clientId` is the same message.
   */
  async send(
    input: SendInput,
    draft?: Omit<ConversationDraft, "close">,
  ): Promise<SendResult> {
    let conversation =
      draft?.chat ??
      this.#state.deps.conversations.require(input.conversationId ?? "");
    const files = input.attachments ?? [];
    const artifactRefs = input.artifactRefs ?? [];
    // Absent and blank are the same complaint: there is nothing to say. Files or artifact
    // citations alone are something to say, though.
    const text = trimmedText(input.text);
    if (text === "" && files.length === 0 && artifactRefs.length === 0) {
      throw new Refusal("empty", "there is nothing in the message to send");
    }
    while (this.#state.clearing.has(conversation.id)) {
      await this.#state.clearing.get(conversation.id);
    }
    if (draft === undefined) {
      conversation = this.#state.deps.conversations.require(conversation.id);
    }
    this.#state.access.recipients.wakeThere(conversation);
    if (input.clientId !== undefined) {
      if (input.clientId === "" || input.clientId.length > 128) {
        throw new Refusal(
          "bad_client_id",
          "clientId must be 1 to 128 characters",
        );
      }
      const earlier = this.#state.deps.timeline.get(input.clientId);
      if (earlier !== undefined) {
        if (
          earlier.conversationId !== conversation.id ||
          earlier.author !== "user"
        ) {
          throw new Refusal(
            "client_id_taken",
            `clientId ${input.clientId} is taken`,
          );
        }
        return this.#state.steers.result(earlier);
      }
    }
    const blocks = input.blocks ?? [];
    if (!blocks.every((pair) => validBlock(pair))) {
      throw new Refusal(
        "bad_blocks",
        "blocks are [start, end) pairs of integers",
      );
    }

    const sw = swarmSlash(text);
    if (
      sw !== undefined &&
      !canSwarmConversation({
        conversation,
        project: this.#state.deps.projects.get(conversation.projectId),
        globalLeaderId:
          this.#state.deps.globalLeader?.()?.conversationId ?? null,
        agentOf: (agentId) => this.#state.deps.agents.get(agentId),
        store: this.#state.deps.store,
        incomingChannel: input.channel,
      })
    ) {
      throw new Refusal(
        "swarm_not_allowed",
        "Swarm mode is only available in a single-agent project or free chat.",
      );
    }

    const id = input.clientId ?? newId();
    const scheduler = this.#state.access.scheduleFor(conversation);
    // Every chat but an execution chat is one agent's to answer: a turn there is the runtime's own.
    const solo = scheduler === undefined;
    const routing = this.#state.access.recipients.route(
      conversation,
      scheduler,
      draft !== undefined,
      input,
    );
    // In task execution conversations, host-intercepted plugin slash commands (e.g. `/review`)
    // must never leak into a Worker CLI turn.
    const reservedSlashes = this.#state.deps.pluginSlashNames?.();
    if (
      scheduler !== undefined &&
      files.length === 0 &&
      reservedSlashes !== undefined &&
      pluginSlash(text, reservedSlashes) !== undefined
    ) {
      throw new Refusal(
        "plugin_slash_intercept",
        "Plugin slash commands are executed by the host via plugins.runSlash.",
      );
    }
    // A slash command is the runtime's own when the message is one line with no file and names
    // nobody: a message that names agents is words to them, whoever else is here.
    const command =
      solo &&
      sw === undefined &&
      routing.named.length === 0 &&
      files.length === 0
        ? runtimeSlash(text)
        : undefined;
    const planned = routing.targets.map((agentId) => ({
      agentId,
      join:
        !input.channel &&
        command === undefined &&
        sw === undefined &&
        input.mode !== "queue"
          ? this.steering.joinable(conversation.id, agentId)
          : undefined,
    }));
    const write = (): MessageView => {
      // Same transaction as the user row and the queued reply. On refusal the
      // draft (including staged uploads) stays available for another attempt.
      if (draft) {
        this.#state.deps.conversations.insertDraft(conversation);
        for (const entry of draft.uploads.values()) {
          entry.register();
        }
      }
      const carried = this.#state.deps.attachments.claim(
        this.#state.access.attachmentOwner(conversation),
        files,
      );
      return this.#state.deps.timeline.append({
        id,
        conversationId: conversation.id,
        kind: "message",
        author: "user",
        text,
        mentions: routing.named,
        // A user's message is the root of whatever branch of replies it starts.
        rootMessageId: id,
        data: {
          // The agents it woke, and the ones whose turn it joined: what a briefing says a row was for.
          woke: planned
            .filter((target) => !target.join)
            .map((target) => target.agentId),
          joined: [],
          // The files it carries, as the page draws them and as its readers are told.
          ...(carried.length === 0 ? {} : { attachments: carried }),
          // Persistent `@artifact` citations attached to the message.
          ...(artifactRefs.length === 0 ? {} : { artifactRefs }),
          // Where the sender's folded pastes sit in `text`, kept as sent and never read.
          ...(blocks.length === 0 ? {} : { blocks }),
          // Activity consumers use the original client correlation id when supplied.
          ...(scheduler && input.clientId !== undefined && input.clientId !== ""
            ? { clientId: id }
            : {}),
          ...(input.mode === "queue" ? { delivery: "queue" } : {}),
          ...(sw === undefined ? {} : { swarmInvocation: true }),
          // Who on a chat platform wrote it, so the reply can be sent back there.
          ...(input.channel === undefined ? {} : { channel: input.channel }),
        },
      });
    };
    const replies: MessageRecord[] = [];
    // All input is recorded once. A scheduler reserves the reply later,
    // after its gates have passed. Either path queues the original row.
    const reserve = (row: MessageRecord, agentId: string): void => {
      if (scheduler) {
        this.#state.queue.add(row);
        return;
      }
      const reply = this.#state.deps.timeline.reply(
        conversation.id,
        agentId,
        row,
      );
      if (solo && input.mode === "queue") {
        this.#state.queue.add(row, reply);
      }
      replies.push(reply);
    };
    const record = (): MessageView => {
      const row = write();
      for (const target of planned) {
        if (!target.join) {
          reserve(row, target.agentId);
        } else {
          this.#state.steers.plan(row.id, target.agentId, target.join.replyId);
        }
      }
      return row;
    };
    const message = scheduler
      ? scheduler.record(record)
      : this.#state.deps.store.transaction(() => {
          const row = record();
          for (const target of planned) {
            this.#state.deps.conversations.touch(
              conversation.id,
              target.agentId,
            );
          }
          return row;
        });
    if (draft?.fork !== undefined) {
      this.#state.access.pendingForks.set(conversation.id, draft.fork);
    }
    draft?.accepted();
    // Reserve all turns synchronously. A slow recipient cannot let a later
    // message addressed to a different member of the same topic overtake this one.
    const deliveries = planned.flatMap(({ agentId, join }) =>
      join
        ? [
            {
              agentId,
              running: join,
              sent: this.#api.trySteer(join, message, agentId, true),
            },
          ]
        : [],
    );
    let steered = false;
    if (deliveries.length > 0) {
      const pending: Promise<boolean>[] = [];
      for (const { sent } of deliveries) {
        pending.push(sent);
      }
      const results = await Promise.all(pending);
      for (const [index, { agentId, running }] of deliveries.entries()) {
        if (results[index] === true) {
          steered = true;
        } else if (!running.stopped) {
          const reply = this.#state.steers.fallback(
            message.id,
            agentId,
            scheduler !== undefined,
          );
          if (reply) {
            replies.push(reply);
          }
        }
      }
    }
    if (scheduler && !steered) {
      scheduler.pump();
    }
    const queueText = command ?? message.text;
    for (const reply of replies) {
      const agentId = reply.agentId ?? "";
      const held =
        input.mode === "queue"
          ? await this.#replies.enqueueReply(conversation, reply, queueText)
          : undefined;
      if (held) {
        this.#replies.scheduleHeld(conversation.id, agentId, reply.id, held);
      } else {
        this.#replies.schedule(conversation.id, agentId, reply.id);
      }
    }
    this.#state.deps.changed([conversation.id]);
    // After the row is written, whichever way the words came (a client's call, or a chat
    // platform's): a chat of one is named after the first thing said in it. Never waited for.
    if (!scheduler) {
      this.#state.access.product?.onUserMessage(conversation.id, message.id);
    }
    return this.#state.steers.result(
      this.#state.deps.timeline.get(message.id) ?? message,
    );
  }

  /**
   * A row of the host's in a chat's timeline, folded in a page: something that is none of the
   * user's or an agent's words, as a request from another agent arriving in the chat. Nothing
   * is woken, and nothing is written in a chat that is archived or gone.
   */
  note(
    conversationId: string,
    text: string,
    data: Record<string, unknown>,
  ): MessageRecord | undefined {
    const conversation = this.#state.deps.conversations.get(conversationId);
    if (conversation === undefined || conversation.archived) {
      return undefined;
    }
    const row = this.#state.deps.timeline.system(conversationId, text, data);
    this.#state.deps.changed([conversationId]);
    return row;
  }

  /**
   * Something of the host's for an agent to act on in a chat, read as a message would be: a folded
   * system row saying what it is, and a turn of the agent's that answers it. The turn is told the
   * row (`system says: …`), and its tools are given `data.requestId` when the row carries one.
   * The reply runs in this chat's lane and its usage belongs to this chat.
   */
  deliver(
    conversationId: string,
    agentId: string,
    row: { text: string; data: Record<string, unknown> },
    commitDelivery?: (system: MessageRecord) => void,
  ): { row: MessageRecord; reply: MessageRecord } | undefined {
    if (!this.#state.canDeliver(conversationId, agentId)) {
      return undefined;
    }
    const placed = this.#state.deps.store.transaction(() => {
      this.#state.deps.conversations.touch(conversationId, agentId);
      const system = this.#state.deps.timeline.system(
        conversationId,
        row.text,
        row.data,
      );
      const reply = this.#state.deps.timeline.reply(
        conversationId,
        agentId,
        system,
      );
      if (commitDelivery) {
        // Do not acknowledge an outbox entry without reserving the answer too.
        this.#state.queue.add(system, reply);
        commitDelivery(system);
      }
      return { row: system, reply };
    });
    this.#replies.schedule(conversationId, agentId, placed.reply.id);
    this.#state.deps.changed([conversationId]);
    return placed;
  }
}
