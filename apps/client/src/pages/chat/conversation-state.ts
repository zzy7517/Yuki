import type {
  AttachmentView,
  ConversationInfo,
  HistoryResult,
  MemberView,
  MessageView,
  TimelineSection,
} from "@eta/client-contracts";
import { computed, effect, lifecycle, signal, untracked } from "nsh";
import { follow, useHost } from "../../services/host";
import { shouldMarkRead } from "../../services/unread";
import {
  openComposerDraft,
  placeOutgoing,
  retryOutgoing,
  discardOutgoing,
} from "./composer-draft";
import { indexInserts } from "./insert-message";
import { keptMessages } from "./kept-messages";
import { deliveries, outgoingRow } from "./outbox";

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
  )
    return false;
  if (message.text.trim() !== "" || message.thinking.trim() !== "")
    return false;
  if (Array.isArray(message.data.activity) && message.data.activity.length > 0)
    return false;
  if (
    Array.isArray(message.data.process) &&
    message.data.process.some(
      (step) =>
        typeof step === "object" &&
        step !== null &&
        (step as { type?: unknown }).type !== "steer",
    )
  )
    return false;
  return true;
}

/** One subscription, timeline and outbox per conversation. A projectless
 * historical note supplies a read-only timeline without a conversation id. */
export function createConversationState(props: {
  id: string;
  access?: ConversationAccess;
  captain?: boolean;
}) {
  const host = useHost();
  let generation = 0;
  const older = signal<MessageView[]>([]);
  const hasOlder = signal<boolean | undefined>(undefined);
  const paging = signal(false);
  const target = () =>
    props.access?.kind === "snapshot"
      ? props.access.target
      : `conversations.${props.id}`;
  follow(target);
  const info = () => host.section<ConversationInfo>(target(), "info");
  const summary = () => host.conversation(props.id);
  const members = () =>
    host.section<MemberView[]>(target(), "members") ??
    summary()?.participants ??
    [];
  const stewardId = () => (info() ? info()!.stewardId : summary()?.stewardId);
  const timeline = () => host.section<TimelineSection>(target(), "timeline");
  const held = () => timeline()?.held ?? [];
  const archived = () => Boolean(info()?.archived ?? summary()?.archived);
  const capabilities = computed(() =>
    conversationCapabilities({
      access: props.access,
      captain: props.captain,
      kind: info()?.kind ?? summary()?.kind,
      members: members().length,
      archived: archived(),
      connected: host.state().status === "open",
      retry: host.state().ops.length === 0 || host.can("conversations.retry"),
      reset:
        host.state().ops.length === 0 || host.can("conversations.resetContext"),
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
  const outbox = openComposerDraft(host.address()!.origin, props.id);
  const shownIds = computed(
    () =>
      new Set(
        [...(timeline()?.messages ?? []), ...held()].map(
          (message) => message.id,
        ),
      ),
  );
  const onTheWay = computed(() =>
    deliveries({
      outgoing: outbox.value().outgoing,
      landed: outbox.landed(),
      shown: shownIds(),
    }),
  );
  // The host's rows came: they show from now on.
  effect(() => outbox.settle([...shownIds()]));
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
    if (!capabilities().rewrite || archived()) return;
    const list = timeline()?.messages;
    if (!list) return;
    const newlyStopped: MessageView[] = [];
    for (const row of list) {
      const prev = seenStatuses.get(row.id);
      if (
        prev !== undefined &&
        activeReply(prev) &&
        row.status === "stopped" &&
        isEmptyStoppedReply(row)
      )
        newlyStopped.push(row);
      seenStatuses.set(row.id, row.status);
    }
    for (const reply of newlyStopped) {
      const triggerId = reply.replyToId;
      if (!triggerId || handledStopped.has(triggerId)) continue;
      const trigger = list.find((entry) => entry.id === triggerId);
      if (
        !trigger ||
        trigger.author !== "user" ||
        trigger.kind !== "message" ||
        trigger.data.channel !== undefined
      )
        continue;
      const tail = list.filter((entry) => entry.seq > trigger.seq);
      if (
        tail.length === 0 ||
        !tail.every(
          (entry) =>
            entry.replyToId === trigger.id && isEmptyStoppedReply(entry),
        )
      )
        continue;
      handledStopped.add(trigger.id);
      untracked(() =>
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
        }),
      );
    }
  });
  // A message saved by an earlier run of the app is placed once its chat knows who is busy.
  effect(() => {
    const kind = info()?.kind ?? summary()?.kind;
    const memberViews = members();
    if (!kind || !memberViews.length || !outbox.ready()) return;
    const unplaced = outbox.value().outgoing.filter((item) => !item.waitsFor);
    if (!unplaced.length) return;
    untracked(() =>
      outbox.edit({
        outgoing: outbox.value().outgoing.map((item) =>
          item.waitsFor
            ? item
            : placeOutgoing(item, {
                kind,
                members: memberViews,
                steward: stewardId(),
              }),
        ),
      }),
    );
  });
  const deliveryActions = (id: string) => ({
    onRetry: capabilities().writable
      ? () => retryOutgoing(outbox, host, host.address()!.origin, props.id, id)
      : undefined,
    onEdit: capabilities().writable
      ? () => {
          const message = outbox
            .value()
            .outgoing.find((item) => item.id === id);
          if (message) outbox.editing.set(message);
        }
      : undefined,
    onDiscard: () => discardOutgoing(outbox, host, props.id, id),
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
    if (ids.some((id) => !known.has(id))) mine.set(new Set([...known, ...ids]));
  });
  const messages = computed(() => {
    const waiting = new Set(held().map((message) => message.id));
    return keep([
      ...[
        ...new Map(
          [...older(), ...(timeline()?.messages ?? [])].map((message) => [
            message.id,
            message,
          ]),
        ).values(),
      ].filter(
        (message) =>
          !waiting.has(message.id) &&
          !(
            message.author === "agent" &&
            (waiting.has(message.rootMessageId ?? "") ||
              waiting.has(message.replyToId ?? ""))
          ),
      ),
      ...sending().map((entry) => outgoingRow(props.id, entry.message)),
    ]);
  });
  const indexed = computed(() => indexInserts(messages()));
  /** The newest of this window's messages in the transcript, and whether it failed. */
  const ownNewest = computed(() => {
    const own = messages().findLast((message) => mine().has(message.id));
    return (
      own && `${own.id}${deliveryRows().get(own.id)?.failure ? ":failed" : ""}`
    );
  });
  // Read only while this chat is on screen, the window is focused, and the timeline is at its
  // end. Opening another chat starts that judgment over.
  const atEnd = signal(true);
  let markedSeq = 0;
  let markedFor = "";
  effect(() => {
    const id = props.id;
    if (!capabilities().history) return;
    if (id !== markedFor) {
      if (markedFor) forgetOlder();
      markedFor = id;
      markedSeq = 0;
      atEnd.set(true);
    }
    const list = timeline()?.messages ?? [];
    const current = summary();
    const seq = current
      ? (list.at(-1)?.seq ?? 0)
      : capabilities().task
        ? (lastUnreadReply(list, info()?.readSeq ?? 0) ?? 0)
        : 0;
    if (
      !shouldMarkRead({
        active: lifecycle() === "active",
        atEnd: atEnd(),
        connected: host.state().status === "open",
        seq,
        unread: current?.unread ?? (seq > 0 ? 1 : 0),
        markedSeq,
      })
    )
      return;
    markedSeq = seq;
    void host
      .call("conversations", "read", { conversationId: id, seq })
      .catch(() => {
        if (markedFor === id && markedSeq === seq) markedSeq = 0;
      });
  });

  const runningReplies = computed(() =>
    messages().some(
      (message) => message.author === "agent" && activeReply(message.status),
    ),
  );

  function forgetOlder() {
    generation++;
    older.set([]);
    hasOlder.set(undefined);
    paging.set(false);
  }
  async function history() {
    if (paging() || !capabilities().history) return;
    const generationAtStart = generation;
    const conversationId = props.id;
    paging.set(true);
    try {
      const page = await host.action(() =>
        host.call<HistoryResult>("conversations", "history", {
          conversationId,
          beforeSeq: messages()[0]?.seq,
        }),
      );
      if (
        page &&
        generation === generationAtStart &&
        props.id === conversationId
      ) {
        older.update((list) => [...page.messages, ...list]);
        hasOlder.set(page.hasMore);
      }
    } finally {
      if (generation === generationAtStart) paging.set(false);
    }
  }
  return {
    target,
    info,
    summary,
    members,
    stewardId,
    timeline,
    outbox,
    messages,
    indexed,
    ownNewest,
    deliveryRows,
    atEnd,
    history,
    hasOlder: () => hasOlder() ?? timeline()?.hasMore,
    paging,
    forgetOlder,
    runningReplies,
    capabilities,
    archived,
  };
}
