/**
 * Client-side registry of unsaved in-memory conversation drafts created with `#247`'s
 * persist-on-first-send lifecycle (top-bar free chats, project direct free chats,
 * task-workspace free chats, and forked chats).
 *
 * A draft lives only in host memory until the first accepted `conversations.send` commits it
 * atomically into SQLite. Tracking it here lets the workspace keep the open draft visible before
 * it enters `conversations.list`, keeps its composer text strictly in memory, and discards it on
 * the host if the user leaves before sending a first message.
 */
import type { ConversationSummary } from "@yuki/client-contracts";

export interface ConversationDraftWorkspace {
  taskId: string;
  directoryId: string;
  machineId?: string | undefined;
  agentId?: string | undefined;
}

export interface ConversationDraftRef {
  readonly id: string;
  readonly origin: string;
  summary?: ConversationSummary | undefined;
  workspaceTask?: ConversationDraftWorkspace | undefined;
  accepted: boolean;
}

const drafts = new Map<string, ConversationDraftRef>();

function keyOf(origin: string, id: string): string {
  return JSON.stringify([origin, id]);
}

export function registerConversationDraft(
  origin: string,
  input: {
    id: string;
    summary?: ConversationSummary | undefined;
    workspaceTask?: ConversationDraftWorkspace | undefined;
  },
): ConversationDraftRef {
  const key = keyOf(origin, input.id);
  const existing = drafts.get(key);
  if (existing) {
    if (input.summary) {
      existing.summary = input.summary;
    }
    if (input.workspaceTask) {
      existing.workspaceTask = input.workspaceTask;
    }
    return existing;
  }
  const entry: ConversationDraftRef = {
    id: input.id,
    origin,
    summary: input.summary,
    workspaceTask: input.workspaceTask,
    accepted: false,
  };
  drafts.set(key, entry);
  return entry;
}

export function getConversationDraft(
  origin: string | undefined,
  id: string | undefined,
): ConversationDraftRef | undefined {
  if (origin === undefined || origin === "" || id === undefined || id === "") {
    return undefined;
  }
  return drafts.get(keyOf(origin, id));
}

export function isUnsavedConversationDraft(
  origin: string | undefined,
  id: string | undefined,
): boolean {
  const entry = getConversationDraft(origin, id);
  return Boolean(entry && !entry.accepted);
}

/** True while unsaved OR newly accepted and waiting for the `conversations.list` frame. */
export function isKnownConversationDraft(
  origin: string | undefined,
  id: string | undefined,
): boolean {
  return Boolean(getConversationDraft(origin, id));
}

export function markConversationDraftAccepted(
  origin: string | undefined,
  id: string | undefined,
): void {
  const entry = getConversationDraft(origin, id);
  if (entry) {
    entry.accepted = true;
  }
}

export function forgetConversationDraft(
  origin: string | undefined,
  id: string | undefined,
): void {
  if (origin === undefined || origin === "" || id === undefined || id === "") {
    return;
  }
  drafts.delete(keyOf(origin, id));
}

/** Clean up accepted draft records once they have landed in `conversations.list`. */
export function clearAcceptedConversationDraft(
  origin: string | undefined,
  id: string | undefined,
): void {
  if (origin === undefined || origin === "" || id === undefined || id === "") {
    return;
  }
  const entry = getConversationDraft(origin, id);
  if (entry?.accepted === true) {
    drafts.delete(keyOf(origin, id));
  }
}
