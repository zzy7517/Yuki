/*
 * Unified in-memory draft layer for conversations that persist only on the first accepted send:
 *
 * - Top-bar unbound free chats (`agent_home`)
 * - Project direct chats (`scope = 'project'`)
 * - Task-workspace free chats (`workspaceTaskId`)
 * - Forked conversations (holding native `forkFrom` / `forkThrough` anchors in memory)
 *
 * Drafts never write to SQLite and never appear in `conversations.list` until the first message
 * is accepted inside a single atomic transaction. Discarding or TTL expiry unpublishes the live
 * wire target and cleans up any staged upload bytes on disk.
 */
import type { DraftUpload } from "../attachments";
import type { ConversationRecord } from "./store";

/** Native session fork metadata held in memory until the first message commits the forked chat. */
export interface ForkDraftSpec {
  sourceSessionId: string;
  forkFrom: string;
  forkThrough?: string | undefined;
  cwd: string;
  restrictFork: boolean;
  additionalDirectories: readonly string[];
}

export interface ConversationDraft {
  readonly chat: ConversationRecord;
  readonly uploads: Map<string, DraftUpload>;
  readonly fork?: ForkDraftSpec | undefined;
  readonly close: () => void;
  /** Called once the draft row and staged uploads have committed into SQLite. */
  readonly accepted: () => void;
}

export class ConversationDrafts {
  readonly #drafts = new Map<string, ConversationDraft>();

  get(id: string): ConversationDraft | undefined {
    return this.#drafts.get(id);
  }

  has(id: string): boolean {
    return this.#drafts.has(id);
  }

  all(): IterableIterator<ConversationDraft> {
    return this.#drafts.values();
  }

  forTask(taskId: string): ConversationDraft[] {
    const out: ConversationDraft[] = [];
    for (const draft of this.#drafts.values()) {
      if (draft.chat.workspaceTaskId === taskId) {
        out.push(draft);
      }
    }
    return out;
  }

  register(input: {
    chat: ConversationRecord;
    close: () => void;
    fork?: ForkDraftSpec | undefined;
  }): ConversationDraft {
    const uploads = new Map<string, DraftUpload>();
    const draft: ConversationDraft = {
      chat: input.chat,
      uploads,
      ...(input.fork === undefined ? {} : { fork: input.fork }),
      close: input.close,
      accepted: () => {
        if (this.#drafts.get(input.chat.id) === draft) {
          this.#drafts.delete(input.chat.id);
          uploads.clear();
        }
      },
    };
    this.#drafts.set(input.chat.id, draft);
    return draft;
  }

  /** Remove one staged upload from an unsaved draft and delete its bytes from disk. */
  async unattach(
    conversationId: string,
    attachmentId: string,
  ): Promise<boolean> {
    const draft = this.#drafts.get(conversationId);
    if (!draft) {
      return false;
    }
    const entry = draft.uploads.get(attachmentId);
    if (!entry) {
      return false;
    }
    draft.uploads.delete(attachmentId);
    await entry.cleanup().catch(() => undefined);
    return true;
  }

  /** Discard one unsaved draft, unpublishing its target and removing staged upload bytes. */
  discard(id: string, options?: { taskId?: string }): boolean {
    const draft = this.#drafts.get(id);
    if (!draft) {
      return false;
    }
    if (
      options?.taskId !== undefined &&
      draft.chat.workspaceTaskId !== options.taskId
    ) {
      return false;
    }
    this.#drafts.delete(id);
    for (const entry of draft.uploads.values()) {
      void entry.cleanup().catch(() => undefined);
    }
    draft.uploads.clear();
    draft.close();
    return true;
  }

  /** Discard every unsaved task-workspace draft bound to a removed task. */
  discardForTask(taskId: string): number {
    let removed = 0;
    for (const draft of [...this.#drafts.values()]) {
      if (
        draft.chat.workspaceTaskId === taskId &&
        this.discard(draft.chat.id)
      ) {
        removed += 1;
      }
    }
    return removed;
  }

  /** Discard abandoned drafts older than `cutoff` that have no active wire subscribers. */
  sweep(
    cutoff: number,
    isWatched: (conversationId: string) => boolean,
  ): number {
    let removed = 0;
    for (const draft of [...this.#drafts.values()]) {
      if (
        draft.chat.createdAt < cutoff &&
        !isWatched(draft.chat.id) &&
        this.discard(draft.chat.id)
      ) {
        removed += 1;
      }
    }
    return removed;
  }

  /** Release every in-memory draft on host shutdown without deleting persisted rows. */
  dispose(): void {
    for (const draft of [...this.#drafts.values()]) {
      draft.close();
    }
    this.#drafts.clear();
  }
}
