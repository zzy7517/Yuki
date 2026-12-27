import {
  draftStatus,
  type BoardTaskView,
  type ChannelView,
  type InboxReview,
  type InteractionView,
  type PairRequest,
} from "@yuki/client-contracts";
import type { useHost } from "../../services/host";
import { isOpenInboxRow } from "../../services/inbox/order";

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
    | { kind: "report"; body: string }
    | {
        kind: "draft";
        title: string;
        body: string;
        backlog: boolean;
        executor: string;
        conversationId: string;
        messageId: string;
      }
    | {
        kind: "permission";
        request: PairRequest;
        agent: string;
      }
  );

export interface Needs {
  actions: Need[];
  reports: Need[];
  expiresAt: number;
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
  const reports: Need[] = [];
  let expiresAt = Infinity;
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
      actions.push({ ...decision, ...source(task) });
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
    if (
      item.unread &&
      item.report === true &&
      item.taskId !== null &&
      item.taskId !== "" &&
      host.can("inbox.markRead")
    ) {
      const task = tasks.get(item.taskId);
      if (task) {
        reports.push({
          kind: "report",
          id,
          at,
          body: item.detail,
          ...source(task),
          ...(conversationId !== null &&
          conversationId !== "" &&
          chats.has(conversationId) &&
          messageId !== null &&
          messageId !== ""
            ? { conversationId, messageId }
            : {}),
        });
      }
    }
    if (
      item.kind !== "draft" ||
      !draft ||
      conversationId === null ||
      conversationId === "" ||
      messageId === null ||
      messageId === "" ||
      !host.can("tasks.confirmDraft") ||
      !host.can("tasks.discardDraft")
    ) {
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
      origin: target.name,
      conversationId,
      messageId,
      ...(owner ? { taskId: owner.id } : {}),
    });
  }
  if (host.can("channels.confirmPair") && host.can("channels.rejectPair")) {
    for (const channel of host.list<ChannelView>("channels")) {
      const pair = channel.pairing;
      const agent = host.agent(channel.agentId);
      if (
        !agent ||
        !channel.enabled ||
        channel.status !== "connected" ||
        pair?.senderId === undefined ||
        pair.senderId === "" ||
        pair.expiresAt <= now ||
        channel.allowedSenders.includes(pair.senderId)
      ) {
        continue;
      }
      expiresAt = Math.min(expiresAt, pair.expiresAt);
      actions.push({
        kind: "permission",
        id: JSON.stringify([channel.id, pair.code, pair.senderId]),
        at: pair.expiresAt,
        origin: `${channel.platform} · ${channel.name}`,
        request: {
          channelId: channel.id,
          code: pair.code,
          senderId: pair.senderId,
        },
        agent: agent.name,
      });
    }
  }
  actions.sort(latest);
  reports.sort(latest);
  return { actions, reports, expiresAt };
}
