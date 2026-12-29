import { context, type Signal } from "nsh";
import {
  draftStatus,
  type BoardTaskView,
  type GlobalLeaderView,
  type InboxReview,
  type InteractionView,
  type SwarmSummaryView,
  type TaskExecutionMode,
} from "@yuki/client-contracts";
import type { useHost } from "./host";
import { isOpenInboxRow } from "./inbox/order";
import { compareSwarmsNewest, swarmAlertCopy } from "./swarms";

interface Source {
  id: string;
  at: number;
  origin: string;
  taskId?: string;
  conversationId?: string;
  messageId?: string;
}

export type Need = Source &
  (
    | { kind: "decision"; question: InteractionView }
    | ({ kind: "review" } & InboxReview)
    | {
        kind: "draftSource";
        title: string;
        body: string;
        conversationId: string;
        messageId: string;
      }
    | { kind: "schedule"; body: string; failed: boolean }
    | {
        kind: "draft";
        title: string;
        body: string;
        backlog: boolean;
        executor: string;
        executionMode?: TaskExecutionMode | undefined;
        conversationId: string;
        messageId: string;
      }
    | {
        kind: "swarm";
        swarmId: string;
        taskId: string;
        title: string;
        body: string;
        asks: number;
        stalls: number;
      }
  );

export interface Needs {
  actions: Need[];
  results: Extract<Need, { kind: "schedule" }>[];
}

function latest(a: Need, b: Need): number {
  return b.at - a.at || a.id.localeCompare(b.id);
}

/** Project the current wire snapshot. Only source events have identities here. */
export function needsYou(host: ReturnType<typeof useHost>, now: number): Needs {
  const projects = new Map(
    host
      .projects()
      .filter((p) => !p.archived)
      .map((p) => [p.id, p]),
  );
  const tasks = new Map(
    host
      .tasks()
      .filter(
        (t) =>
          (t.archivedAt === undefined ||
            t.archivedAt === null ||
            (t.archivedAt ?? 0) === 0) &&
          t.status !== "cancelled" &&
          (t.projectId === undefined ||
            t.projectId === null ||
            t.projectId === "" ||
            projects.has(t.projectId)),
      )
      .map((t) => [t.id, t]),
  );
  const chats = new Map(
    host
      .conversations()
      .filter((c) => !c.archived && projects.has(c.projectId))
      .map((c) => [c.id, c]),
  );
  const source = (t: BoardTaskView): Pick<Source, "taskId" | "origin"> => ({
    taskId: t.id,
    origin: [projects.get(t.projectId ?? "")?.name, `#${t.number} ${t.title}`]
      .filter(Boolean)
      .join(" · "),
  });
  const actions: Need[] = [];
  const results: Needs["results"] = [];
  for (const q of host.pending()) {
    const task =
      q.taskId !== undefined && q.taskId !== ""
        ? tasks.get(q.taskId)
        : undefined;
    const chat =
      q.conversationId !== null && q.conversationId !== ""
        ? chats.get(q.conversationId)
        : undefined;
    if (
      q.taskId !== undefined &&
      q.taskId !== "" &&
      (!task || task.status === "done" || task.status === "later")
    ) {
      continue;
    }
    if (
      q.ask
        ? q.replyId === null ||
          q.replyId === "" ||
          q.conversationId === null ||
          q.conversationId === "" ||
          !host.can("conversations.answerAsk")
        : !host.can("inbox.answer")
    ) {
      continue;
    }
    const decision = {
      kind: "decision",
      id: q.id,
      at: q.createdAt,
      question: q,
    } as const;
    if (task) {
      actions.push({
        ...decision,
        ...source(task),
        ...(q.conversationId !== null && q.conversationId !== ""
          ? { conversationId: q.conversationId }
          : {}),
        ...(q.replyId !== null && q.replyId !== ""
          ? { messageId: q.replyId }
          : {}),
      });
    } else if (chat) {
      actions.push({
        ...decision,
        origin: [projects.get(chat.projectId)?.name, chat.name].join(" · "),
        conversationId: chat.id,
        ...(q.replyId !== null && q.replyId !== ""
          ? { messageId: q.replyId }
          : {}),
      });
    }
  }
  if (host.can("inbox.review")) {
    for (const review of host.list<InboxReview>("inbox", "reviews")) {
      const task = tasks.get(review.taskId);
      if (task?.status === "in_review") {
        actions.push({
          kind: "review",
          ...source(task),
          ...review,
        });
      }
    }
  }
  for (const item of host.list("inbox", "items")) {
    if (!isOpenInboxRow(item, now)) {
      continue;
    }
    const { id, at, conversationId, messageId, draft } = item;
    if (item.kind === "schedule" && item.unread && host.can("inbox.markRead")) {
      results.push({
        kind: "schedule",
        id,
        at,
        origin: item.title,
        body: item.detail,
        failed: item.status === "failed",
        ...(conversationId !== null ? { conversationId } : {}),
        ...(messageId !== null ? { messageId } : {}),
      });
    }
    if (
      item.kind !== "draft" ||
      conversationId === null ||
      conversationId === "" ||
      messageId === null ||
      messageId === "" ||
      !host.can("tasks.confirmDraft") ||
      !host.can("tasks.discardDraft")
    ) {
      continue;
    }
    // Archived chats are omitted from conversations.list. The host can still
    // identify a pending draft without supplying enough data to approve it here.
    if (!draft) {
      actions.push({
        kind: "draftSource",
        id,
        at,
        title: item.title,
        body: item.detail,
        origin: host.agent(item.actorAgentId)?.name ?? "",
        conversationId,
        messageId,
        ...(item.draftTaskId !== undefined && item.draftTaskId !== ""
          ? { taskId: item.draftTaskId }
          : {}),
      });
      continue;
    }
    const parent =
      draft.parentId !== undefined && draft.parentId !== ""
        ? tasks.get(draft.parentId)
        : undefined;
    const chat = chats.get(conversationId);
    const owner =
      item.draftTaskId !== undefined && item.draftTaskId !== ""
        ? tasks.get(item.draftTaskId)
        : undefined;
    const target = projects.get(
      draft.projectId ??
        parent?.projectId ??
        owner?.projectId ??
        chat?.projectId ??
        "",
    );
    const executor = host.agent(draft.assignee ?? item.actorAgentId);
    if (
      !executor ||
      !target ||
      target.kind !== "project" ||
      (draft.parentId !== undefined && draft.parentId !== "" && !parent) ||
      (item.draftTaskId !== undefined && item.draftTaskId !== ""
        ? !owner
        : !chat)
    ) {
      continue;
    }
    actions.push({
      kind: "draft",
      id,
      at,
      title: draft.title,
      body: draft.description,
      backlog: draftStatus(draft) === "backlog",
      executor: executor.name,
      ...(draft.executionMode !== undefined
        ? { executionMode: draft.executionMode }
        : {}),
      origin: target.name,
      conversationId,
      messageId,
      ...(owner ? { taskId: owner.id } : {}),
    });
  }
  if (host.can("swarms.get")) {
    const byTask = new Map<string, SwarmSummaryView>();
    for (const swarm of host.list("swarms")) {
      if (
        swarm.done !== null ||
        swarm.taskId === undefined ||
        swarm.taskId === null ||
        swarm.taskId === "" ||
        (swarm.asks.length === 0 && swarm.stalls === 0)
      ) {
        continue;
      }
      const task = tasks.get(swarm.taskId);
      if (!task || task.status === "done" || task.status === "later") {
        continue;
      }
      const prev = byTask.get(task.id);
      if (prev === undefined || compareSwarmsNewest(swarm, prev) < 0) {
        byTask.set(task.id, swarm);
      }
    }
    for (const [taskId, swarm] of byTask) {
      const task = tasks.get(taskId);
      if (!task) {
        continue;
      }
      const copy = swarmAlertCopy(swarm.asks.length, swarm.stalls);
      const taskSource = source(task);
      actions.push({
        kind: "swarm",
        id: `swarm:${swarm.id}`,
        at: swarm.updatedAt,
        origin: taskSource.origin,
        taskId: task.id,
        swarmId: swarm.id,
        title: copy.title,
        body: copy.body,
        asks: swarm.asks.length,
        stalls: swarm.stalls,
        ...(swarm.coordinatorConversationId !== ""
          ? { conversationId: swarm.coordinatorConversationId }
          : {}),
      });
    }
  }
  actions.sort(latest);
  results.sort(latest);
  return { actions, results };
}

export function hasNeeds(items: Needs): boolean {
  return items.actions.length + items.results.length > 0;
}

/** Only offer the Leader panel when the host provides a configured home and review support. */
export function hasLeaderInbox(host: ReturnType<typeof useHost>): boolean {
  return (
    host.can("conversations.ensureGlobalLeader") &&
    host.can("inbox.review") &&
    Boolean(
      host.section<GlobalLeaderView | null>("conversations", "globalLeader")
        ?.conversationId,
    )
  );
}

export const LeaderInbox = context<{
  items: () => Needs;
  requested: Signal<boolean>;
  open: () => void;
} | null>(null);
