import type {
  AttachmentView,
  ConversationInfo,
  HistoryResult,
  MemberView,
  MessageView,
  TimelineSection,
  ConversationSummary,
} from "@yuki/client-contracts";
import { cleanup, computed, effect, lifecycle, signal, untracked } from "nsh";
import { logProblem } from "../../services/problem-text";
import {
  forgetConversationDraft,
  getConversationDraft,
  markConversationDraftAccepted,
  registerConversationDraft,
} from "../../services/conversation-drafts";
import { follow, useHost } from "../../services/host";
import { hostIdentity } from "../../services/host-storage-key";
import { hasProjectChats, projectHistory } from "../../services/project-chats";
import { leaderOf } from "../../services/conversation-kind";
import { rowFocus } from "../../services/inbox-trail";
import { shouldMarkRead } from "../../services/unread";
import {
  openComposerDraft,
  retryOutgoing,
  discardOutgoing,
} from "./composer-draft";
import { chatViewScope, getChatScrollMemory } from "./chat-view-memory";
import { indexInserts } from "./insert-message";
import { keptMessages } from "./kept-messages";
import { deliveries, outgoingRow, placeOutgoing } from "./outbox";

import { activeReply } from "./member-status";
import {
  lastUnreadReply,
  conversationCapabilities,
  type ConversationAccess,
} from "./conversation-policy";

/** Whether a stopped reply produced no text, thinking, tool calls, or non-steer steps. */
function isEmptyStoppedReply(message: MessageView): boolean {
  if (
    message.author !== "agent" ||
    message.kind !== "message" ||
    message.status !== "stopped"
  ) {
    return false;
  }
  if (message.text.trim() !== "" || message.thinking.trim() !== "") {
    return false;
  }
  if (
    Array.isArray(message.data.activity) &&
    message.data.activity.length > 0
  ) {
    return false;
  }
  if (
    Array.isArray(message.data.process) &&
    message.data.process.some(
      (step) =>
        typeof step === "object" &&
        step !== null &&
        (step as { type?: unknown }).type !== "steer",
    )
  ) {
    return false;
  }
  return true;
}

function sameStringSet(
  a: ReadonlySet<string>,
  b: ReadonlySet<string>,
): boolean {
  if (a === b) {
    return true;
  }
  if (a.size !== b.size) {
    return false;
  }
  for (const value of a) {
    if (!b.has(value)) {
      return false;
    }
  }
  return true;
}

/** One subscription, timeline and outbox per conversation. A projectless
 * historical note supplies a read-only timeline without a conversation id. */
export function createConversationState(props: {
  id: string;
  access?: ConversationAccess;
  taskSession?: { runStarts: () => ReadonlyMap<string, number> };
  covered?: boolean;
  captain?: boolean;
}) {
  const host = useHost();
  let generation = 0;
  const older = signal<MessageView[]>([]);
  const detached = signal(false);
  const hasOlder = signal<boolean | undefined>();
  const paging = signal(false);
  const atEnd = signal(true);
  const target = (): string =>
    props.access?.kind === "snapshot"
      ? props.access.target
      : `conversations.${props.id}`;
  const origin = hostIdentity(host.address()) ?? host.address()!.origin;
  const legacyWorkspace =
    props.access?.kind === "temp" ? props.access.draft : undefined;
  const draftRef =
    getConversationDraft(origin, props.id) ??
    (legacyWorkspace && !legacyWorkspace.accepted
      ? registerConversationDraft(origin, {
          id: props.id,
          workspaceTask: {
            taskId: legacyWorkspace.session.taskId,
            directoryId: legacyWorkspace.session.directoryId,
            machineId: legacyWorkspace.session.machineId,
            agentId: legacyWorkspace.session.agentId ?? undefined,
          },
        })
      : undefined);
  const refresh = follow(target);
  const info = (): ConversationInfo | undefined =>
    host.section<ConversationInfo>(target(), "info");
  const summary = (): ConversationSummary | undefined =>
    host.conversation(props.id);
  const draftSummary = (): ConversationSummary | undefined => draftRef?.summary;
  const isDraft = (): boolean => Boolean(draftRef && !draftRef.accepted);
  const previewingList = (): boolean =>
    !host.hasTarget("conversations") && Boolean(host.chatCache()?.list());
  const members = (): MemberView[] =>
    host.section<MemberView[]>(target(), "members") ??
    summary()?.participants ??
    draftSummary()?.participants ??
    [];
  const historical = (): boolean =>
    !props.access && projectHistory(host, info() ?? summary());
  const leaderId = (): string | null => {
    const current = info();
    const row = summary() ?? draftSummary();
    const chat = current ?? row;
    // Older Leader hosts (before per-agent direct chats) route every project topic
    // through the project's Leader, and `projects.setLeader` updates the project row first.
    if (!hasProjectChats(host) && chat?.type === "project" && chat.projectId) {
      const leader = host
        .projects()
        .find((one) => one.id === chat.projectId)?.leaderAgentId;
      if (leader !== undefined) {
        return leader;
      }
    }
    if (current) {
      return leaderOf(current);
    }
    return row ? leaderOf(row) : null;
  };
  const timeline = computed(() =>
    host.section<TimelineSection>(target(), "timeline"),
  );
  // A preview is only for drawing. Read receipts, delivery and stopped-reply recovery
  // must wait for the live subscription.
  const cached = () =>
    props.access?.kind === "snapshot" || host.missing(target())
      ? undefined
      : host.chatCache()?.read(props.id);
  const shownTimeline = (): TimelineSection | undefined =>
    timeline() ?? cached()?.timeline;
  const initialMemory =
    props.access?.kind === "snapshot"
      ? undefined
      : getChatScrollMemory(chatViewScope(origin, props.id));
  const rememberedPosition =
    initialMemory &&
    !initialMemory.atEnd &&
    initialMemory.anchorId !== undefined &&
    initialMemory.anchorId !== ""
      ? { id: initialMemory.anchorId, offset: initialMemory.offset ?? 0 }
      : undefined;
  const restore = signal(
    initialMemory ? rememberedPosition : cached()?.position,
  );
  let savedTimeline: TimelineSection | undefined;
  effect(() => {
    const live = timeline();
    if (!live || live === savedTimeline || props.access?.kind === "snapshot") {
      return;
    }
    const previous = savedTimeline;
    savedTimeline = live;
    if (!previous) {
      return;
    }
    const first = live.messages[0];
    const last = previous.messages.at(-1);
    if (
      !first ||
      !last ||
      !live.hasMore ||
      first.conversationId !== last.conversationId ||
      live.messages.at(-1)!.seq < last.seq
    ) {
      // A rewind can invalidate both the loaded history and a pending request.
      if (untracked(older).length > 0 || untracked(paging)) {
        forgetOlder();
      }
      return;
    }
    if (untracked(detached)) {
      return;
    }
    const prior = untracked(older);
    // A task's tool results arrive on settlement and can push an entire
    // previous turn out of the byte-limited tail, even at the bottom.
    if (
      props.access?.kind !== "task" &&
      !prior.length &&
      untracked(atEnd) &&
      !untracked(paging)
    ) {
      return;
    }

    // If the live window slides during reading or a page request, retain the rows
    // it drops. A reconnect may leave a gap: page forward before joining the tail.
    if (first.seq > last.seq + 1) {
      if (untracked(atEnd)) {
        forgetOlder();
      } else {
        detached.set(true);
        older.set([...prior, ...previous.messages]);
      }
      return;
    }
    if (first.seq === previous.messages[0]?.seq) {
      return;
    }
    const prefix = [...prior, ...previous.messages].filter(
      (row) => row.seq < first.seq,
    );
    if (
      props.access?.kind === "task" &&
      prior.length === 0 &&
      prefix.length > 0
    ) {
      hasOlder.set(previous.hasMore);
    }
    if (untracked(atEnd) && prefix.length > 80 && !untracked(paging)) {
      older.set(prefix.slice(-80));
      hasOlder.set(true);
    } else {
      older.set(prefix);
    }
  });
  cleanup(() => {
    generation++;
  });
  const held = (): MessageView[] => timeline()?.held ?? [];
  const archived = (): boolean =>
    Boolean(info()?.archived ?? summary()?.archived);
  const capabilities = computed(() =>
    conversationCapabilities({
      access: props.access,
      captain: props.captain,
      kind: info()?.kind ?? summary()?.kind,
      members: members().length,
      archived: archived(),
      connected: host.status() === "open",
      retry: host.ops().length === 0 || host.can("conversations.retry"),
      reset: host.ops().length === 0 || host.can("conversations.resetContext"),
      abilities: info()?.abilities,
      direct: Boolean((info() ?? summary())?.directAgentId),
      readOnly: historical(),
    }),
  );
  /*
   * A message that waits for a lane is not in the conversation yet, and neither is the reply the
   * host queued for it. The host leaves the message out of the window but not the reply rows under
   * it (they carry no `held` of their own), so they are held back here: otherwise the transcript
   * draws an empty turn, as if the message had gone out. Both stay in the lane above the composer
   * until a lane takes the message.
   */
  const keep = keptMessages();
  /*
   * The reader's messages on their way (the outbox the composer sends from, and the ones the host
   * took whose row has not come yet). One that goes into the conversation is a row at the end of
   * the transcript under the id the host will give it, so the host's row takes its place without
   * the list moving; one that will wait is in the queue above the composer.
   */
  const outbox = openComposerDraft(origin, props.id, draftRef);
  if (draftRef && !draftRef.accepted) {
    let closed = false;
    let restoring = false;
    const markAccepted = (): void => {
      draftRef.accepted = true;
      if (legacyWorkspace) {
        legacyWorkspace.accepted = true;
      }
      markConversationDraftAccepted(origin, props.id);
    };
    const discard = (): void => {
      if (draftRef.accepted || hostIdentity(host.address()) !== origin) {
        return;
      }
      forgetConversationDraft(origin, props.id);
      if (host.can("conversations.discardDraft")) {
        void host
          .call("conversations", "discardDraft", { conversationId: props.id })
          .catch(logProblem);
        return;
      }
      if (draftRef.workspaceTask && host.can("taskWorkspace.sessionDiscard")) {
        void host
          .call("taskWorkspace", "sessionDiscard", {
            taskId: draftRef.workspaceTask.taskId,
            conversationId: props.id,
          })
          .catch(logProblem);
      }
    };
    cleanup(() => {
      closed = true;
      // A queued or in-flight send owns the draft until the host answers.
      if (
        !outbox.busy() &&
        !outbox
          .outgoing()
          .some((one) => one.failure === undefined || one.failure === "")
      ) {
        discard();
      }
    });
    effect(() => {
      if (draftRef.accepted) {
        return;
      }
      const current = info();
      if (
        current?.stewardId !== undefined &&
        current.stewardId !== null &&
        current.stewardId !== "" &&
        draftRef.workspaceTask
      ) {
        draftRef.workspaceTask.agentId = current.stewardId;
      }
      if (
        current?.stewardId !== undefined &&
        current.stewardId !== null &&
        current.stewardId !== "" &&
        legacyWorkspace
      ) {
        legacyWorkspace.session.agentId = current.stewardId;
      }
      if (
        (current?.lastSeq !== undefined && Boolean(current.lastSeq)) ||
        timeline()?.messages.some((row) => row.author === "user") === true ||
        host.conversation(props.id)
      ) {
        markAccepted();
        return;
      }
      const wt = draftRef.workspaceTask;
      if (
        !wt ||
        !host.missing(target()) ||
        restoring ||
        closed ||
        host.status() !== "open" ||
        hostIdentity(host.address()) !== origin
      ) {
        return;
      }
      // A restarted host lost the draft target. Revalidate the original task-workspace binding.
      if (
        host.can("conversations.discardDraft") &&
        host.can("conversations.create")
      ) {
        restoring = true;
        const agentId = wt.agentId;
        void host
          .call("conversations", "create", {
            workspaceTask: {
              taskId: wt.taskId,
              ...(wt.directoryId ? { directoryId: wt.directoryId } : {}),
              resumeId: props.id,
            },
            ...(agentId !== undefined && agentId !== ""
              ? { agentIds: [agentId], stewardId: agentId }
              : {}),
            draft: true,
          })
          .then(({ conversation: resumed, draft }) => {
            if (
              resumed.id !== props.id ||
              hostIdentity(host.address()) !== origin
            ) {
              return;
            }
            if (!draft) {
              markAccepted();
            }
            if (closed) {
              discard();
            } else {
              refresh();
            }
          })
          .catch(logProblem)
          .finally(() => {
            restoring = false;
          });
        return;
      }
      if (
        !host.can("taskWorkspace.sessionDiscard") ||
        !host.can("taskWorkspace.sessionCreate")
      ) {
        return;
      }
      restoring = true;
      const agentId = wt.agentId;
      void host
        .call("taskWorkspace", "sessionCreate", {
          taskId: wt.taskId,
          directoryId: wt.directoryId,
          resumeId: props.id,
          ...(agentId !== undefined && agentId !== "" ? { agentId } : {}),
        })
        .then(({ session }) => {
          if (
            session.conversationId !== props.id ||
            hostIdentity(host.address()) !== origin
          ) {
            return;
          }
          if (!session.draft) {
            markAccepted();
          }
          if (closed) {
            discard();
          } else {
            refresh();
          }
        })
        .catch(logProblem)
        .finally(() => {
          restoring = false;
        });
    });
  }
  const shownIds = computed(
    (): ReadonlySet<string> => {
      const ids = new Set<string>();
      const live = timeline()?.messages;
      if (live !== undefined) {
        for (const message of live) {
          ids.add(message.id);
        }
      }
      for (const message of held()) {
        ids.add(message.id);
      }
      return ids;
    },
    { equals: sameStringSet },
  );
  const onTheWay = computed(() =>
    deliveries({
      outgoing: outbox.outgoing(),
      landed: outbox.landed(),
      shown: shownIds(),
    }),
  );
  // The host's rows came: they show from now on.
  effect(() => {
    outbox.settle([...shownIds()]);
  });
  // When a live reply stops before producing any text, thinking, or tool steps, hand its tail
  // user prompt to the composer so it can be restored into an empty box (or kept if a draft exists).
  const seenStatuses = new Map<string, MessageView["status"]>();
  const handledStopped = new Set<string>();
  let statusFor = props.id;
  effect(() => {
    if (props.id !== statusFor) {
      statusFor = props.id;
      seenStatuses.clear();
      handledStopped.clear();
    }
    if (!capabilities().rewrite || archived()) {
      return;
    }
    const list = timeline()?.messages;
    if (!list) {
      return;
    }
    const newlyStopped: MessageView[] = [];
    for (const row of list) {
      const prev = seenStatuses.get(row.id);
      if (
        prev !== undefined &&
        activeReply(prev) &&
        row.status === "stopped" &&
        isEmptyStoppedReply(row)
      ) {
        newlyStopped.push(row);
      }
      seenStatuses.set(row.id, row.status);
    }
    for (const reply of newlyStopped) {
      const triggerId = reply.replyToId;
      if (
        triggerId === null ||
        triggerId === "" ||
        handledStopped.has(triggerId)
      ) {
        continue;
      }
      const trigger = list.find((entry) => entry.id === triggerId);
      if (
        !trigger ||
        trigger.author !== "user" ||
        trigger.kind !== "message" ||
        trigger.data.channel !== undefined
      ) {
        continue;
      }
      const tail = list.filter((entry) => entry.seq > trigger.seq);
      if (
        tail.length === 0 ||
        !tail.every(
          (entry) =>
            entry.replyToId === trigger.id && isEmptyStoppedReply(entry),
        )
      ) {
        continue;
      }
      handledStopped.add(trigger.id);
      untracked(() => {
        outbox.retracting.set({
          id: trigger.id,
          text: trigger.text,
          attachments: Array.isArray(trigger.data.attachments)
            ? (trigger.data.attachments as AttachmentView[])
            : [],
          blocks: Array.isArray(trigger.data.blocks)
            ? (trigger.data.blocks as [number, number][])
            : undefined,
          mentions: trigger.mentions,
        });
      });
    }
  });
  // A message saved by an earlier run of the app is placed once its chat knows who is busy.
  effect(() => {
    if (previewingList() && !info()) {
      return;
    }
    const kind = info()?.kind ?? summary()?.kind;
    const memberViews = members();
    if (!kind || memberViews.length === 0 || !outbox.ready()) {
      return;
    }
    const unplaced = outbox.outgoing().filter((item) => !item.waitsFor);
    if (unplaced.length === 0) {
      return;
    }
    untracked(() =>
      outbox.edit({
        outgoing: outbox.outgoing().map((item) =>
          item.waitsFor
            ? item
            : placeOutgoing(item, {
                kind,
                members: memberViews,
                steward: untracked(leaderId),
              }),
        ),
      }),
    );
  });
  const deliveryActions = (id: string) => ({
    onRetry: capabilities().writable
      ? (): void => {
          retryOutgoing(
            outbox,
            host,
            hostIdentity(host.address()) ?? host.address()!.origin,
            props.id,
            id,
          );
        }
      : undefined,
    onEdit: capabilities().writable
      ? (): void => {
          const message = untracked(outbox.outgoing).find(
            (item) => item.id === id,
          );
          if (message) {
            outbox.editing.set(message);
          }
        }
      : undefined,
    onDiscard: (): void => {
      discardOutgoing(outbox, host, props.id, id);
    },
  });
  const sending = computed(() =>
    onTheWay().filter((entry) => !entry.waitsFor.length),
  );
  const deliveryRows = computed(
    () =>
      new Map(
        // One the host took is sent: it reads as sent while its row is on the way.
        sending().flatMap((entry) =>
          entry.landed
            ? []
            : [
                [
                  entry.message.id,
                  {
                    failure: entry.failure,
                    ...deliveryActions(entry.message.id),
                  },
                ] as const,
              ],
        ),
      ),
  );
  /** Messages this window sent: the transcript is taken to the end when one of them lands in it. */
  const mine = signal<ReadonlySet<string>>(new Set());
  effect(() => {
    const ids = onTheWay().map((entry) => entry.message.id);
    const known = untracked(mine);
    if (ids.some((id) => !known.has(id))) {
      mine.set(new Set([...known, ...ids]));
    }
  });
  const messages = computed((): MessageView[] => {
    const olderList = older();
    const liveList = detached() ? [] : (shownTimeline()?.messages ?? []);
    const heldList = held();
    const sendingList = sending();
    if (
      olderList.length === 0 &&
      heldList.length === 0 &&
      sendingList.length === 0
    ) {
      return keep(liveList);
    }
    const waiting = new Set<string>();
    for (const message of heldList) {
      waiting.add(message.id);
    }
    const byId = new Map<string, MessageView>();
    for (const message of olderList) {
      byId.set(message.id, message);
    }
    for (const message of liveList) {
      byId.set(message.id, message);
    }
    const merged: MessageView[] = [];
    for (const message of byId.values()) {
      if (
        waiting.size > 0 &&
        (waiting.has(message.id) ||
          (message.author === "agent" &&
            (waiting.has(message.rootMessageId ?? "") ||
              waiting.has(message.replyToId ?? ""))))
      ) {
        continue;
      }
      merged.push(message);
    }
    for (const entry of sendingList) {
      merged.push(outgoingRow(props.id, entry.message));
    }
    return keep(merged);
  });
  const indexed = computed(() =>
    indexInserts(messages(), props.taskSession?.runStarts()),
  );
  /** The newest of this window's messages in the transcript, and whether it failed. */
  const ownNewest = computed(() => {
    const own = messages().findLast((message) => mine().has(message.id));
    return (
      own &&
      `${own.id}${(deliveryRows().get(own.id)?.failure ?? "") !== "" ? ":failed" : ""}`
    );
  });
  // Read only while this chat is on screen, the window is focused, and the timeline is at its
  // end. Opening another chat starts that judgment over.
  let markedSeq = 0;
  let markedFor = "";
  effect(() => {
    const id = props.id;
    if (!capabilities().history) {
      return;
    }
    if (id !== markedFor) {
      if (markedFor) {
        forgetOlder();
      }
      markedFor = id;
      markedSeq = 0;
      atEnd.set(true);
    }
    const live = timeline();
    if (!live || props.covered === true) {
      return;
    }
    const current = previewingList() ? undefined : summary();
    let seq = 0;
    if (current) {
      seq = live.messages.at(-1)?.seq ?? 0;
    } else if (capabilities().task || props.access?.kind === "swarmWorker") {
      seq = lastUnreadReply(messages(), info()?.readSeq ?? 0) ?? 0;
    }
    if (
      !shouldMarkRead({
        active: lifecycle() === "active",
        atEnd:
          atEnd() &&
          !detached() &&
          !restore() &&
          rowFocus()?.conversationId !== id,
        connected: host.status() === "open",
        seq,
        unread: current?.unread ?? (seq > 0 ? 1 : 0),
        markedSeq,
      })
    ) {
      return;
    }
    markedSeq = seq;
    void host
      .call("conversations", "read", { conversationId: id, seq })
      .catch(() => {
        if (markedFor === id && markedSeq === seq) {
          markedSeq = 0;
        }
      });
  });

  const runningReplies = computed(
    () =>
      (timeline()?.messages ?? []).some(
        (message) => message.author === "agent" && activeReply(message.status),
      ) || members().some((member) => member.status !== "idle"),
  );

  function forgetOlder(): void {
    generation++;
    detached.set(false);
    older.set([]);
    hasOlder.set(undefined);
    paging.set(false);
  }
  async function history(
    direction: "before" | "after" | "around" = "before",
    id?: string,
  ): Promise<void> {
    if (!capabilities().history || !timeline() || host.status() !== "open") {
      return;
    }
    if (direction === "around") {
      generation++;
    } else if (paging()) {
      return;
    }
    const generationAtStart = generation;
    const conversationId = props.id;
    const tail = timeline()!.messages;
    const cursor =
      direction === "around"
        ? { aroundMessageId: id }
        : direction === "after"
          ? { afterSeq: older().at(-1)?.seq }
          : { beforeSeq: older()[0]?.seq ?? tail[0]?.seq };
    paging.set(true);
    try {
      const page = await host.action(() =>
        host.call<HistoryResult>("conversations", "history", {
          conversationId,
          ...cursor,
        }),
      );
      if (
        !page ||
        generation !== generationAtStart ||
        props.id !== conversationId ||
        page.conversationId !== conversationId
      ) {
        return;
      }
      if (direction === "before") {
        older.update((list) => [...page.messages, ...list]);
        hasOlder.set(page.hasMore);
        return;
      }
      if (
        direction === "around" &&
        !page.messages.some((row) => row.id === id)
      ) {
        // Older hosts ignore the new cursor. Keep their sequential lookup working.
        if (page.hasNewer !== undefined) {
          return;
        }
        paging.set(false);
        while (
          generation === generationAtStart &&
          props.id === conversationId &&
          (hasOlder() ?? timeline()?.hasMore) === true &&
          !messages().some((row) => row.id === id)
        ) {
          const first = messages()[0]?.id;
          await history();
          if (messages()[0]?.id === first) {
            break;
          }
        }
        return;
      }
      const rows =
        direction === "around" ? page.messages : [...older(), ...page.messages];
      const first = timeline()?.messages[0];
      const gap = Boolean(
        page.hasNewer && (!first || (rows.at(-1)?.seq ?? 0) + 1 < first.seq),
      );
      older.set(
        !gap && first ? rows.filter((row) => row.seq < first.seq) : rows,
      );
      if (direction === "around") {
        hasOlder.set(page.hasMore);
      }
      detached.set(gap);
    } finally {
      if (generation === generationAtStart) {
        paging.set(false);
      }
    }
  }
  // Keep a contiguous preview of the same task rows the reader sees, even
  // when the live page alone no longer reaches the previous report.
  const previewSize = 40; // The host's usual page size before byte limits.
  const maxBackfillPages = 4;
  const preview = computed(() => {
    const live = timeline();
    if (
      !live ||
      props.access?.kind === "snapshot" ||
      (draftRef && !live.messages.length)
    ) {
      return;
    }
    if (props.access?.kind !== "task" || detached() || older().length === 0) {
      return live;
    }
    const rows = [...older().slice(-previewSize), ...live.messages];
    return {
      ...live,
      messages: rows.slice(-previewSize),
      hasMore: rows.length > previewSize || (hasOlder() ?? live.hasMore),
    };
  });
  effect(() => {
    const page = preview();
    if (page) {
      host.chatCache()?.rememberTimeline(props.id, page);
    }
  });

  // A cold task subscription can start with just one tool-heavy reply.
  // Backfill short pages through the normal history cursor. Bound automatic
  // reads and leave retries after an error to "Load earlier messages".
  let requestedBefore: number | undefined;
  let pages = 0;
  effect(() => {
    if (props.access?.kind !== "task" || detached() || restore() || paging()) {
      return;
    }
    const page = preview();
    const first = page?.messages[0];
    if (
      page?.hasMore !== true ||
      !first ||
      page.messages.length >= previewSize ||
      pages >= maxBackfillPages ||
      first.seq === requestedBefore ||
      host.status() !== "open"
    ) {
      return;
    }
    requestedBefore = first.seq;
    pages++;
    untracked(() => void history());
  });
  // New sends always return to the live tail and supersede any pending scroll restore.
  effect(() => {
    if (sending().length === 0) {
      return;
    }
    if (detached()) {
      forgetOlder();
    }
    if (restore()) {
      restore.set(undefined);
    }
  });
  return {
    target,
    info,
    summary,
    draftSummary,
    isDraft,
    members,
    leaderId,
    historical,
    /** The Leader's busy state elsewhere, as the chat's row says it (the Leader version). */
    busy: () => summary()?.busy ?? null,
    timeline,
    outbox,
    messages,
    indexed,
    ownNewest,
    deliveryRows,
    atEnd,
    history,
    detached,
    restore,
    shownTimeline,
    hasOlder: () =>
      capabilities().history && (hasOlder() ?? timeline()?.hasMore),
    paging,
    forgetOlder,
    runningReplies,
    capabilities,
    archived,
  };
}
