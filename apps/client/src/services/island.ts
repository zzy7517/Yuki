import type {
  ConversationSummary,
  InboxItemView,
} from "@yuki/client-contracts";
import { selectOpenRows } from "./inbox/order";

// The island (docs/DESIGN.md §17): one line for what the person has not read yet. It keeps
// nothing of its own. Unread tasks are the inbox's open rows that still say unread and point at
// a task; unread group chats are groups whose `unread` is past zero. Captain is not a group chat.
//
// Open Island (github.com/Octane0411/open-vibe-island) puts the one thing you have not dealt
// with in the notch, and a click jumps back to it. This line does that for Yuki: one unread
// thing is named, more than one is counted, and a press opens it.

/** The two things the line speaks for, tasks first. */
export const islandPhases = ["tasks", "chats"] as const;
export type IslandPhase = (typeof islandPhases)[number];

export type IslandKind = "task" | "chat";

export interface IslandRow {
  id: string;
  kind: IslandKind;
  /** The task's title, or the group's name. */
  title: string;
  /** The task's number (`#12`), or how many messages the group still has unread. */
  number: string;
  taskId: string | null;
  conversationId: string | null;
  messageId: string | null;
}

export interface IslandGroup {
  phase: IslandPhase;
  /** Everything in the group; `rows` keeps only the newest few. */
  count: number;
  rows: IslandRow[];
}

export interface IslandView {
  /** The group the capsule speaks for: tasks when any are unread, otherwise chats. */
  lead: IslandGroup;
  groups: IslandGroup[];
  /** Everything the island counts. */
  total: number;
}

/** How many rows a group lists when the island is open; the rest are counted, not listed. */
export const islandRowCap = 3;

const phraseKeys = {
  tasks: "islandUnreadTasks",
  chats: "islandUnreadChats",
} as const satisfies Record<IslandPhase, string>;

export function islandPhraseKey(
  phase: IslandPhase,
): "islandUnreadTasks" | "islandUnreadChats" {
  return phraseKeys[phase];
}

const groupKeys = {
  tasks: "islandUnreadTaskHeading",
  chats: "islandUnreadChatHeading",
} as const satisfies Record<IslandPhase, string>;

export function islandGroupKey(
  phase: IslandPhase,
): "islandUnreadTaskHeading" | "islandUnreadChatHeading" {
  return groupKeys[phase];
}

const kindKeys = {
  task: "islandKindTask",
  chat: "islandKindChat",
} as const satisfies Record<IslandKind, string>;

export function islandKindKey(
  kind: IslandKind,
): "islandKindTask" | "islandKindChat" {
  return kindKeys[kind];
}

/** Whether a row has anywhere to go. */
export function islandRowOpens(row: IslandRow): boolean {
  return row.taskId !== null || row.conversationId !== null;
}

/** One task, once: the newest unread open row that points at it. */
function unreadTasks(
  inbox: readonly InboxItemView[],
  now: number,
): IslandRow[] {
  const seen = new Set<string>();
  const rows: IslandRow[] = [];
  for (const item of selectOpenRows(inbox, now)) {
    if (
      !item.unread ||
      item.report === true ||
      item.taskId === null ||
      item.taskId === "" ||
      seen.has(item.taskId)
    ) {
      continue;
    }
    seen.add(item.taskId);
    rows.push({
      id: `task:${item.taskId}`,
      kind: "task",
      title: item.title,
      number: item.number === null ? "" : `#${item.number}`,
      taskId: item.taskId,
      conversationId: null,
      messageId: null,
    });
  }
  return rows;
}

/** Unread group chats, the one that spoke most recently first. Captain is not one. */
function unreadChats(
  conversations: readonly ConversationSummary[],
): IslandRow[] {
  return conversations
    .filter(
      (chat) => chat.kind === "group" && !chat.archived && chat.unread > 0,
    )
    .sort(
      (a, b) =>
        (b.lastMessageAt ?? b.updatedAt) - (a.lastMessageAt ?? a.updatedAt) ||
        b.updatedAt - a.updatedAt,
    )
    .map((chat) => ({
      id: `chat:${chat.id}`,
      kind: "chat" as const,
      title: chat.name,
      number: String(chat.unread),
      taskId: null,
      conversationId: chat.id,
      messageId: null,
    }));
}

/**
 * What the line says, or nothing when nothing is unread. Tasks come before group chats.
 * A snoozed or archived inbox row is not unread yet; a read row is not either.
 */
export function islandView(input: {
  conversations: readonly ConversationSummary[];
  inbox: readonly InboxItemView[];
  now: number;
}): IslandView | undefined {
  const groups: IslandGroup[] = [];
  const add = (phase: IslandPhase, rows: readonly IslandRow[]): void => {
    if (rows.length === 0) {
      return;
    }
    groups.push({
      phase,
      count: rows.length,
      rows: rows.slice(0, islandRowCap),
    });
  };
  add("tasks", unreadTasks(input.inbox, input.now));
  add("chats", unreadChats(input.conversations));
  const lead = groups.at(0);
  if (!lead) {
    return undefined;
  }
  return {
    lead,
    groups,
    total: groups.reduce((sum, group) => sum + group.count, 0),
  };
}
