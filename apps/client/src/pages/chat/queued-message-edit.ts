import type { MessageView } from "@yuki/client-contracts";
import type { DocNode } from "@yuki/client-contracts/composer-doc";
import type { PasteRange } from "@yuki/client-contracts/composer-draft";

/** Default host lease lifetime (5 minutes). */
export const QUEUED_EDIT_LEASE_MS = 5 * 60 * 1000;

/** Renewal cadence while the edit is actively visible (2 minutes, well under the 5m lease). */
export const QUEUED_EDIT_RENEW_INTERVAL_MS = 2 * 60 * 1000;

/** In-memory state of one in-place queued-message edit in the composer. */
export interface QueuedEditSession {
  messageId: string;
  originalText: string;
  originalBlocks?: PasteRange[] | undefined;
  /** The composer's own unsent draft stashed before loading the queued row. */
  stashedDoc: DocNode | null;
  expiresAt?: number | undefined;
}

/** True when the host advertises all three in-place queued-edit lock RPCs. */
export function supportsInPlaceQueuedEdit(host: {
  can: (operation: string) => boolean;
}): boolean {
  return (
    host.can("conversations.editQueuedLock") &&
    host.can("conversations.editQueuedUnlock") &&
    host.can("conversations.editQueuedSave")
  );
}

/** True when a queued row is marked as being edited by the host view or by this window. */
export function isQueuedMessageEditing(
  message: MessageView,
  localEditingId?: string,
): boolean {
  return (
    (localEditingId !== undefined && localEditingId === message.id) ||
    message.data.editing === true
  );
}

/**
 * Only renew an active queued-message editing lease while this conversation is mounted/visible
 * and the application window is in the foreground. Leaving the chat or hiding the window stops
 * renewals so the host lease expires cleanly after 5 minutes instead of deadlocking the queue.
 */
export function shouldRenewQueuedEditLease(input: {
  editing: boolean;
  active: boolean;
  lifecycleState: string;
  documentHidden?: boolean;
}): boolean {
  return (
    input.editing &&
    input.active &&
    input.lifecycleState === "active" &&
    input.documentHidden !== true
  );
}

function sameBlocks(
  left: readonly PasteRange[] | undefined,
  right: readonly PasteRange[] | undefined,
): boolean {
  const a = left ?? [];
  const b = right ?? [];
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i]![0] !== b[i]![0] || a[i]![1] !== b[i]![1]) return false;
  }
  return true;
}

export type QueuedEditSaveDecision = "unchanged" | "empty" | "save";

/**
 * Decide how saving an in-place queued edit should proceed:
 * - `"empty"` when both text and attachments are empty;
 * - `"unchanged"` when nothing changed (behave like Cancel without rewriting the row);
 * - `"save"` when content changed and should replace the queued row in place.
 */
export function resolveQueuedEditSaveDecision(
  session: Pick<QueuedEditSession, "originalText" | "originalBlocks">,
  next: {
    text: string;
    blocks?: PasteRange[] | undefined;
    hasAttachments: boolean;
  },
): QueuedEditSaveDecision {
  if (next.text.trim() === "" && !next.hasAttachments) return "empty";
  if (
    next.text === session.originalText &&
    sameBlocks(next.blocks, session.originalBlocks)
  ) {
    return "unchanged";
  }
  return "save";
}
