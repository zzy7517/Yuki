/** A pending proposal occupies a task_draft row until it is discarded or
 * confirmed. Confirmation replaces that row with a task_card. Direct creation
 * appends the same card without leaving a pending draft. */
import {
  draftStatus,
  type MessageView,
  type TaskDraftData,
  type TaskDraftStatus,
  type TaskExecutionMode,
} from "@yuki/client-contracts";
import type { Timeline } from "../conversations/store";
import { STARTING_STATUSES } from "./status";
import { Refusal } from "@yuki/host-core/wire";

/** The half of a conversation's timeline a draft needs: its own row, and the decisions on it. */
type DraftTimeline = Pick<Timeline, "append" | "get" | "setData" | "setKind">;

/** What a draft says once it is a task's card: the client finds the task in the board by `taskId`. */
interface DraftTask {
  id: string;
  number: number;
  title: string;
  status: string;
  dispatch?: TaskDraftData["dispatch"];
  executionMode?: TaskExecutionMode | undefined;
}

/** Both creation paths preserve the turn that requested the work. */
const cardDataOf = (
  task: DraftTask,
  turnMessageId: string | undefined,
): Record<string, unknown> => ({
  taskId: task.id,
  taskNumber: task.number,
  title: task.title,
  status: task.status,
  ...(task.dispatch ? { dispatch: task.dispatch } : {}),
  ...(task.executionMode === "swarm"
    ? { executionMode: task.executionMode }
    : {}),
  ...(turnMessageId === undefined ? {} : { turnMessageId }),
});

export class TaskDrafts {
  readonly #timeline: DraftTimeline;
  /** Told when a draft is written, confirmed or discarded, so the inbox can follow it. */
  #heard?:
    | ((event: {
        messageId: string;
        conversationId: string;
        title: string;
        at: number;
        discarded: boolean;
      }) => void)
    | undefined;

  /** One listener: the inbox. A later call replaces it. */
  listen(
    heard: (event: {
      messageId: string;
      conversationId: string;
      title: string;
      at: number;
      discarded: boolean;
    }) => void,
  ): () => void {
    this.#heard = heard;
    return () => {
      if (this.#heard === heard) {
        this.#heard = undefined;
      }
    };
  }
  /**
   * Said with the conversation's id when a proposal is written: it moved, as it does when
   * anything else is said in it, and its readers are told at once (`product.ts`, `moved`).
   */
  readonly #moved: (conversationId: string) => void;

  constructor(
    timeline: DraftTimeline,
    moved: (conversationId: string) => void,
  ) {
    this.#timeline = timeline;
    this.#moved = moved;
  }

  /** Notify subscribers immediately, even if the proposing run continues. */
  propose(input: {
    conversationId: string;
    agentId: string;
    data: TaskDraftData;
    /** The reply row this proposal came out of, when it came out of one. */
    turnMessageId?: string | undefined;
  }): MessageView {
    const data: TaskDraftData = {
      ...input.data,
      ...(input.turnMessageId === undefined
        ? {}
        : { turnMessageId: input.turnMessageId }),
    };
    const row = this.#timeline.append({
      conversationId: input.conversationId,
      kind: "task_draft",
      author: "agent",
      agentId: input.agentId,
      text: data.title,
      data: data as unknown as Record<string, unknown>,
    });
    this.#moved(row.conversationId);
    this.#heard?.({
      messageId: row.id,
      conversationId: row.conversationId,
      title: data.title,
      at: row.createdAt,
      discarded: false,
    });
    return row;
  }

  /** A repeated confirmation returns the task created by the first click. */
  madeBy(
    conversationId: string,
    messageId: string,
  ): { row: MessageView; taskId: string } | undefined {
    const row = this.#timeline.get(messageId);
    if (row === undefined || row.conversationId !== conversationId) {
      return undefined;
    }
    if (row.kind !== "task_card") {
      return undefined;
    }
    const taskId = row.data.taskId;
    return typeof taskId === "string" ? { row, taskId } : undefined;
  }

  /** Read the same live proposal as confirmation. An old Inbox row cannot revive a discarded draft. */
  pending(
    conversationId: string,
    messageId: string,
  ): { row: MessageView; data: TaskDraftData } | undefined {
    try {
      return this.require(conversationId, messageId);
    } catch (error) {
      if (error instanceof Refusal) {
        return undefined;
      }
      throw error;
    }
  }

  /** Only a pending draft in this conversation may be confirmed or discarded. */
  require(
    conversationId: string,
    messageId: string,
  ): { row: MessageView; data: TaskDraftData } {
    const refusal = (code: string, message: string): Refusal =>
      new Refusal(code, message, { id: messageId });
    const row = this.#timeline.get(messageId);
    if (row === undefined || row.conversationId !== conversationId) {
      throw refusal(
        "unknown_draft",
        `no draft is ${messageId} in this conversation`,
      );
    }
    if (row.kind === "task_card") {
      throw refusal("draft_confirmed", "this draft is already a task");
    }
    if (row.kind !== "task_draft") {
      throw refusal("not_a_draft", `this row is a ${row.kind}, not a draft`);
    }
    const data = row.data as Partial<TaskDraftData>;
    if (data.discarded === true) {
      throw refusal("draft_discarded", "this draft was discarded");
    }
    if (typeof data.title !== "string" || data.title.trim() === "") {
      throw refusal("draft_no_title", "this draft has no title");
    }
    return { row, data: data as TaskDraftData };
  }

  /** Keep the draft's message id and originating turn when converting to a card. */
  confirmed(row: MessageView, task: DraftTask): MessageView {
    const data = row.data as Partial<TaskDraftData>;
    const card = cardDataOf(task, data.turnMessageId);
    this.#timeline.setKind(row.id, "task_card");
    this.#timeline.setData(row.id, card);
    this.#heard?.({
      messageId: row.id,
      conversationId: row.conversationId,
      title: task.title,
      at: row.createdAt,
      discarded: true,
    });
    return (
      this.#timeline.get(row.id) ?? { ...row, kind: "task_card", data: card }
    );
  }

  /** Record a directly created task under the proposing agent's name. */
  made(input: {
    conversationId: string;
    agentId: string;
    task: DraftTask;
    /** The reply row this proposal came out of, when it came out of one. */
    turnMessageId?: string | undefined;
  }): MessageView {
    const row = this.#timeline.append({
      conversationId: input.conversationId,
      kind: "task_card",
      author: "agent",
      agentId: input.agentId,
      text: input.task.title,
      data: cardDataOf(input.task, input.turnMessageId),
    });
    this.#moved(row.conversationId);
    return row;
  }

  /** The user said no: the row stays where it is, saying it makes no task. */
  discarded(row: MessageView): MessageView {
    const data = { ...(row.data as Record<string, unknown>), discarded: true };
    this.#timeline.setData(row.id, data);
    this.#heard?.({
      messageId: row.id,
      conversationId: row.conversationId,
      title: row.text,
      at: row.createdAt,
      discarded: true,
    });
    return this.#timeline.get(row.id) ?? { ...row, data };
  }
}

/** Ignore an invalid status edit and keep the draft's original status. */
export function landingStatus(
  draft: Partial<TaskDraftData>,
  edited?: string,
): TaskDraftStatus {
  return (
    STARTING_STATUSES.find((status) => status === edited) ?? draftStatus(draft)
  );
}
