import { type ConversationSummary } from "@yuki/client-contracts";
import { arrangeAfterDrop, moveGroupTo } from "./group-sort";
import { canHover } from "../ui/pointer";
import { type ChatFolder } from "./project-tree";
import { groupRowsDrag } from "./group-drag";
import {
  projectOrder,
  groupsOrder,
  groupsSortMode,
  setGroupsOrder,
  setGroupsSortMode,
} from "./group-sort-preference";

export function canDragChats(searching: boolean): boolean {
  return groupsSortMode() === "manual" && canHover && !searching;
}

/** A drop can only reorder the rows that were visible when the gesture began. */
export function chatDrag(
  chats: () => ConversationSummary[],
): ReturnType<typeof groupRowsDrag> {
  const ids = (): string[] => chats().map((chat) => chat.id);
  return groupRowsDrag(ids, (id, to) => {
    setGroupsOrder(arrangeAfterDrop(groupsOrder(), ids(), id, to));
  });
}

export function folderDrag(
  folders: () => ChatFolder[],
): ReturnType<typeof groupRowsDrag> {
  const projectIds = (): string[] => folders().map((folder) => folder.id);
  return groupRowsDrag(projectIds, (id, to) => {
    const listed = projectIds();
    if (listed.indexOf(id) === to) {
      return;
    }
    // Start from the order on screen, leaving filtered-out projects in their saved slots.
    const moved = moveGroupTo(listed, id, to);
    const visible = new Set(listed);
    let index = 0;
    const saved = projectOrder
      .get()
      .map((key) => (visible.has(key) ? moved[index++] : key));
    projectOrder.set([...saved, ...moved.slice(index)]);
    setGroupsSortMode("manual");
  });
}
