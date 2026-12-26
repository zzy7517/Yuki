/*
 * A task an agent proposes: the row it leaves in the conversation, and what becomes of it.
 *
 * Work leaves a conversation as a draft, never as a task: the row is a `task_draft` in the
 * timeline, the user reads it there, edits it and confirms it (`tasks.confirmDraft`), and only
 * then is a task made (`board.ts`, as the user's own). An agent cannot put work on the board
 * behind the user's back. The one way a proposal is a task at once is the user's own setting
 * (`tasks.createTasksDirectly`): then the card is written
 * where the draft would have waited (`made`, `proposals.ts`).
 *
 * The shape is the contracts' (`TaskDraftData`, `packages/client-contracts/src/tasks.ts`): what the
 * row carries is what the client already reads, so a host that writes drafts and a client that has
 * drawn them since before this host could say one are not two formats.
 *
 * A draft is written here by a task's executor (`draft_task`, `tools.ts`) and by a conversation's
 * agent (`conversation-tools.ts`). There is no draft timeout yet (`archiver.ts` says the setting
 * is kept, unread), no automatic confirmation, and no refreshing of the card after it is made
 * (`cards.ts` is not here), so the row keeps the facts it had when it was confirmed.
 */
import type {
  MessageView,
  TaskDraftData,
  TaskDraftStatus,
} from "@yuki/client-contracts";
import type { Timeline } from "../conversations/store";
import { Refusal } from "../wire";

/** The half of a conversation's timeline a draft needs: its own row, and the decisions on it. */
type DraftTimeline = Pick<Timeline, "append" | "get" | "setData" | "setKind">;

/** What a draft says once it is a task's card: the client finds the task in the board by `taskId`. */
interface DraftTask {
  id: string;
  number: number;
  title: string;
  status: string;
  dispatch?: TaskDraftData["dispatch"];
}

/**
 * The facts a row carries once it is a task's card (`TaskCardData`), in one place: a card written
 * where a draft became the task, and one the bot writes itself with nothing to confirm
 * (`createTasksDirectly`), read the same.
 */
const cardDataOf = (
  task: DraftTask,
  turnMessageId: string | undefined,
): Record<string, unknown> => ({
  taskId: task.id,
  taskNumber: task.number,
  title: task.title,
  status: task.status,
  ...(task.dispatch ? { dispatch: task.dispatch } : {}),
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
      if (this.#heard === heard) this.#heard = undefined;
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

  /**
   * Write what an agent proposes at the end of its conversation's timeline, and tell the
   * conversation's readers now: a draft waits for the user, and the run that wrote it may go on
   * for long after, with nothing else to bring the row to them. The proposer is the row's author,
   * so the page says who is asking, and `traceTask` is the task the proposer works on, for the
   * reader's benefit: it is not the new task's parent (that is `parentId`, when the proposal is a
   * subtask's).
   */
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

  /**
   * The task a confirmed draft already made, when its row is a card now: a second confirm, from a
   * click that arrived twice, returns that task instead of making a second one.
   */
  madeBy(
    conversationId: string,
    messageId: string,
  ): { row: MessageView; taskId: string } | undefined {
    const row = this.#timeline.get(messageId);
    if (row === undefined || row.conversationId !== conversationId)
      return undefined;
    if (row.kind !== "task_card") return undefined;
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
      if (error instanceof Refusal) return undefined;
      throw error;
    }
  }

  /**
   * The draft a call names. A row that is a task's card was confirmed before (and says so), one
   * that was discarded says that, and a row that is neither is not a draft at all: each is refused
   * with what the row is, rather than making a second task from the same proposal.
   */
  require(
    conversationId: string,
    messageId: string,
  ): { row: MessageView; data: TaskDraftData } {
    const row = this.#timeline.get(messageId);
    if (row === undefined || row.conversationId !== conversationId)
      throw new Refusal(
        "unknown_draft",
        `no draft is ${messageId} in this conversation`,
        { id: messageId },
      );
    if (row.kind === "task_card")
      throw new Refusal("draft_confirmed", "this draft is already a task", {
        id: messageId,
      });
    if (row.kind !== "task_draft")
      throw new Refusal(
        "not_a_draft",
        `this row is a ${row.kind}, not a draft`,
        {
          id: messageId,
        },
      );
    const data = row.data as Partial<TaskDraftData>;
    if (data.discarded === true)
      throw new Refusal("draft_discarded", "this draft was discarded", {
        id: messageId,
      });
    if (typeof data.title !== "string" || data.title.trim() === "")
      throw new Refusal("draft_no_title", "this draft has no title", {
        id: messageId,
      });
    return { row, data: data as TaskDraftData };
  }

  /**
   * The draft became its task: the row turns into that task's card where it stands. `turnMessageId`
   * is carried over, so a reader that draws a card inside the turn that proposed it keeps doing so.
   */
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

  /**
   * The task a proposal made itself, with no draft to wait in (`createTasksDirectly`): its card is
   * written where the draft would have been, in the proposing agent's name, so the reader sees the
   * task in the turn that asked for it as they see a confirmed draft.
   */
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

/** Where a confirmed draft's task goes: the draft's own say, else `todo`. */
export function landingStatus(
  draft: Partial<TaskDraftData>,
  edited: TaskDraftStatus | undefined,
): TaskDraftStatus {
  if (edited === "todo" || edited === "backlog") return edited;
  return draft.status === "backlog" ? "backlog" : "todo";
}
