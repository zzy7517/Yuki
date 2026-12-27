import type { EngineDeps, ConversationProduct } from "./dependencies";
import { ConversationRecipients } from "./recipients";
import type { ForkDraftSpec } from "./drafts";
import type { ConversationRecord, MessageRecord } from "./store";
import type { ConversationSchedule } from "./execution";
import type { AttachmentOwner } from "../attachments";

export class ConversationAccess {
  readonly #deps: EngineDeps;

  product: ConversationProduct | undefined;

  readonly recipients: ConversationRecipients;

  /** Native fork anchors carried from a committed fork draft to its first turn. */
  readonly pendingForks = new Map<string, ForkDraftSpec>();

  constructor(deps: EngineDeps) {
    this.#deps = deps;
    this.recipients = new ConversationRecipients(deps, deps.conversations);
  }

  /** Tasks need the engine to construct their scheduler. Connect it before recovery. */
  connectProduct(product: ConversationProduct): () => void {
    if (this.product) {
      throw new Error("Conversation product already connected");
    }
    this.product = product;
    return () => {
      if (this.product === product) {
        this.product = undefined;
      }
    };
  }

  scheduleFor(
    conversation: ConversationRecord,
  ): ConversationSchedule | undefined {
    if (
      !this.product &&
      ((conversation.taskId !== undefined && conversation.taskId !== "") ||
        conversation.scope === "task")
    ) {
      throw new Error("Task scheduler not connected");
    }
    return this.product?.tasks.scheduleFor(conversation);
  }

  attachmentOwner(conversation: ConversationRecord): AttachmentOwner {
    return (
      this.scheduleFor(conversation)?.owner ?? {
        kind: "conversation" as const,
        id: conversation.id,
      }
    );
  }

  scheduleOf(row: MessageRecord): ConversationSchedule | undefined {
    const conversation = this.#deps.conversations.get(row.conversationId);
    return conversation && this.scheduleFor(conversation);
  }

  async memoryNote(
    conversationId: string,
    agentId: string,
    messageId?: string,
    options?: { fresh?: boolean },
  ): Promise<string> {
    try {
      return (
        (await this.#deps.memoryNote?.(
          conversationId,
          agentId,
          messageId,
          options,
        )) ?? ""
      );
    } catch {
      return "";
    }
  }

  /** Publish once the transaction creating (or restoring) the chat has committed. */
  publishConversation(conversationId: string): void {
    this.product?.onCreated(conversationId);
  }
}
