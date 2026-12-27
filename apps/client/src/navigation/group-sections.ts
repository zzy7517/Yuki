import {
  isActiveRunStatus,
  type BoardTaskView,
  type CaptainOperationView,
  type ConversationSummary,
  type InteractionView,
  type MemberStatus,
} from "@yuki/client-contracts";

import { taskNeedsAttention } from "../services/task-facts";
import {
  activityOf,
  arrangeGroups,
  compareGroupNames,
  type GroupSortMode,
} from "./group-sort";

/**
 * How the sidebar lists live groups: those with someone at work under one heading, and every
 * other live group in a single list under none (the archived ones fold at the bottom, outside
 * this). A pure function of what the host already says, like `./group-sort`, so the rules can
 * be read and tested without a device.
 *
 * A question, a task to check, or a member in `waiting_for_input` does not place a group. It
 * stays in that list, in the order the sort says.
 */

/** The headings the list can fold: the working groups, and the archived ones at its foot. */
export type GroupSectionName = "working" | "archived";

/**
 * What the host says of one group, by what waits for the user there and what runs. Each is a
 * count and the moment of the newest. `runs` places the group under working; asks and reviews
 * are counted the same way and do not place it.
 */
interface GroupAttention {
  /** Questions waiting for an answer: an agent's `ask_user`, an approval, a Captain proposal. */
  asks?: { count: number; newest: number };
  /** Tasks of the group waiting to be checked, or for a decision on a cancelled dependency. */
  reviews?: { count: number; newest: number };
  /** Latest task start, including runs that have already finished. */
  lastRunAt?: number;
  /** Runs of the group's tasks in flight. */
  runs?: { count: number; newest: number };
}

type GroupAttentionMap = ReadonlyMap<string, GroupAttention>;

/** A reply in flight in the conversation, before it ends: the member is at work, or waits for
 * the user while its reply stands open. */
function replyInFlight(status: MemberStatus): boolean {
  return (
    status === "queued" ||
    status === "working" ||
    status === "waiting_for_input" ||
    status === "stopping"
  );
}

/** A member at work in the conversation: a reply running or about to, not one waiting on the user. */
export function memberWorking(status: MemberStatus): boolean {
  return status === "queued" || status === "working" || status === "stopping";
}

/** How many of the group's replies stand open (`ArchiveGroup` says so before archiving). */
export function openReplies(group: ConversationSummary): number {
  return group.participants.filter((member) => replyInFlight(member.status))
    .length;
}

/**
 * What waits or runs in each group, from the inbox, the tasks and Captain's operations: a
 * question by the conversation it was asked in, a task by the one it is discussed in (as the
 * Pending page reads them), a proposal by the one it came from. A question of a bare session
 * (no conversation) and an unlinked task belong to no group, so they are not counted here.
 */
export function groupAttention(
  pending: readonly InteractionView[],
  tasks: readonly BoardTaskView[],
  operations: readonly CaptainOperationView[] = [],
): GroupAttentionMap {
  const map = new Map<string, GroupAttention>();
  const note = (
    id: string,
    kind: "asks" | "reviews" | "runs",
    at: number,
  ): void => {
    const had = map.get(id)?.[kind];
    map.set(id, {
      ...map.get(id),
      [kind]: {
        count: (had?.count ?? 0) + 1,
        newest: Math.max(had?.newest ?? 0, at),
      },
    });
  };
  const laterTasks = new Set(
    tasks.filter((task) => task.status === "later").map((task) => task.id),
  );
  for (const item of pending) {
    if (
      item.status === "pending" &&
      item.conversationId !== null &&
      item.conversationId !== "" &&
      !(
        item.taskId !== undefined &&
        item.taskId !== "" &&
        laterTasks.has(item.taskId)
      )
    )
      note(item.conversationId, "asks", item.createdAt);
  }
  for (const operation of operations) {
    const origin = operation.payload.originConversationId;
    if (
      operation.requiresApproval &&
      operation.status === "pending" &&
      typeof origin === "string"
    ) {
      note(origin, "asks", operation.createdAt);
    }
  }
  for (const task of tasks) {
    if (task.conversationId === null || task.conversationId === "") {
      continue;
    }
    const current = map.get(task.conversationId);
    if (
      task.runStartedAt != null &&
      task.runStartedAt > (current?.lastRunAt ?? 0)
    ) {
      map.set(task.conversationId, {
        ...current,
        lastRunAt: task.runStartedAt,
      });
    }
    if (taskNeedsAttention(task)) {
      note(task.conversationId, "reviews", task.updatedAt);
    } else if (isActiveRunStatus(task.runStatus)) {
      note(task.conversationId, "runs", task.runStartedAt ?? task.updatedAt);
    }
  }
  return map;
}

/** The live groups as the sidebar draws them: a working heading, then one untitled list. */
interface SectionedGroups {
  /** A member is replying, or a task of the group is still running. Newest activity first. */
  working: ConversationSummary[];
  /** Every other live group, in the order `mode` says. Drawn under no heading. */
  rest: ConversationSummary[];
}

/** A group under "working", ordered by the moment that put it there. */
interface Placed {
  group: ConversationSummary;
  at: number;
}

const byActivity = (a: Placed, b: Placed): number =>
  b.at - a.at ||
  compareGroupNames(a.group.name, b.group.name) ||
  a.group.id.localeCompare(b.group.id);

/**
 * The live groups as the sidebar draws them. A group with a member at work (`queued`, `working`,
 * `stopping`), or with a task run still going, stands under "working", the one that last did
 * something first. That order is the activity itself: the sort mode does not rearrange it, and
 * a drag does not either.
 *
 * Everyone else is one list under no heading, in the order `mode` says: a question waiting, a
 * task to check, a member in `waiting_for_input`, or nothing said at all. Waiting for an answer
 * does not lift a group above that list.
 */
export function sectionGroups(
  groups: readonly ConversationSummary[],
  mode: GroupSortMode,
  order: readonly string[],
  attention: GroupAttentionMap,
): SectionedGroups {
  const working: Placed[] = [];
  const rest: ConversationSummary[] = [];
  for (const group of groups) {
    const said = attention.get(group.id);
    if (
      group.participants.some((member) => memberWorking(member.status)) ||
      said?.runs
    ) {
      working.push({
        group,
        at: Math.max(activityOf(group), said?.runs?.newest ?? 0),
      });
    } else {
      rest.push(group);
    }
  }
  working.sort(byActivity);
  return {
    working: working.map((place) => place.group),
    rest: arrangeGroups(rest, mode, order),
  };
}

/**
 * Whether a folded section still shows `group`: what is unread, and the group that is open. The
 * rest of a folded section is its header's count, not rows (Cindy's task sidebar does the same).
 */
export function shownWhenFolded(
  group: ConversationSummary,
  selected: string,
): boolean {
  return group.unread > 0 || group.id === selected;
}
