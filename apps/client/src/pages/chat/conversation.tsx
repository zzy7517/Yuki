import { corner, Skin } from "../../components/window-style";
import type {
  AttachmentView,
  BoardTaskDetail,
  CaptainOperationView,
  ConversationInfo,
  HistoryResult,
  InteractionView,
  MemberView,
  MessageView,
  ProjectView,
  TimelineSection,
} from "@eta/client-contracts";
import type { JSX, Signal, ViewRef } from "nsh";
import type { Layout } from "../../components";
import type { PanelTab } from "./conversation-panel";
import {
  cleanup,
  computed,
  effect,
  lifecycle,
  signal,
  untracked,
  View,
  windowSize,
} from "nsh";
import { useDesktopPanel } from "../../app/desktop-panel";
import { paneWidth } from "../../app/pane-width";
import {
  Button,
  colors,
  dialogWidth,
  grow,
  Header,
  Icon,
  Label,
  Modal,
  PaneHandle,
  row,
} from "../../components";
import { AgentFace } from "../../components/agent-face";
import { dotSize, StatusDot } from "../../components/status-dot";
import { showToast } from "../../components/toast";
import {
  avatar,
  control,
  icon,
  layer,
  opacity,
  radius,
  shadow,
  sizes,
  space,
  weight,
} from "../../components/tokens";
import { uiText, useText } from "../../i18n";
import { CaptainFace } from "../../navigation/captain";
import { RailButton } from "../../navigation/rail-controls";
import { conversationProjects } from "../../services/bindings";
import { shouldMarkRead } from "../../services/unread";
import { follow, useHost } from "../../services/host";
import { problemText } from "../../services/problem-text";
import { useSshHosts } from "../../services/ssh-hosts";
import { MachineLinkNote, machineLinkOf } from "../hosts/machine-link";
import { isActiveRunStatus } from "../tasks/run-state";
import { flashQuestion, PendingStrip, pendingStripHeight } from "./approvals";
import { CardKeys, type CardRef } from "./card-keys";
import { Composer } from "./composer";
import { openComposerDraft, placedNow, retryOutgoing } from "./composer-draft";
import { PhoneConversationInfo } from "./conversation-info";
import {
  ConversationPanel,
  panelAttention,
  waitingProposals,
} from "./conversation-panel";
import { ConversationTimeline } from "./conversation-timeline";
import { indexInserts, InsertMessage } from "./insert-message";
import { keptMessages } from "./kept-messages";
import { rememberChatAgent } from "./last-chat-agent";
import { InviteAgents, StewardMenu } from "./members";
import { deliveries, outgoingRow, waitsForOf } from "./outbox";
import { QuestionDialog } from "./pending";
import { questionRowIndex, questionSource } from "./question-row";
import { RemoveMember } from "./remove-member";
import { MemberInspect } from "./run/member-inspect";
import { RunPanel } from "./run/run-panel";

/** The toast that says a late insert went in, as wide as the app's toasts. */
const lateInsertWidth = 356;
const captionToolsLimit = "45%";

const IN_FLIGHT_STATUSES = new Set<MessageView["status"]>([
  "queued",
  "working",
  "waiting_for_input",
  "stopping",
]);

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

function FollowTask(props: { id: string }) {
  follow(() => `tasks.${props.id}`);
  return null;
}

export function Conversation(props: {
  id: string;
  layout: Layout;
  /** A task owns membership, title and lifetime. It supplies its own compact controls. */
  execution?: {
    title: string;
    header: () => JSX.Element;
    beforeComposer: () => JSX.Element;
    readOnly: boolean;
    historyTarget?: string | undefined;
  };
  caption?: Signal<(() => JSX.Element) | undefined>;
  captain?: boolean;
  onBack?: () => void;
  /** A tablet's group list is folded away: the button that brings it back, before the title. */
  onExpandList?: () => void;
  attachExpandList?: (node: ViewRef | null) => void;
  onTask: (id: string) => void;
  /** A task linked in the transcript opens on the board, independently of the panel. */
  onTaskPage?: (id: string) => void;
  onRelatedTask: (id: string) => void;
  onReadDraft?: () => void;
  onAccessLost: () => void;
  /** Opens the Pending page, from Captain's approvals strip on a phone. */
  onPending?: () => void;
  contentWidth?: number;
  alignComposer?: boolean;
  rail?: boolean;
  taskId?: string;
  onCloseTask: () => void;
}) {
  const skin = Skin();
  const host = useHost();
  const text = useText();
  const c = colors();
  const desktopPanel = useDesktopPanel();
  const inCaption = () => !!props.caption;
  const panel = signal<PanelTab>("Activity");
  const drawer = signal(false);
  const invite = signal(false);
  const removing = signal<string | undefined>(undefined);
  const member = signal<{ id: string; session: string }>();
  const memberSteps = signal("");
  const widgetDraft = signal<
    { conversationId: string; text: string } | undefined
  >(undefined);
  const quote = signal<{ conversationId: string; text: string } | undefined>(
    undefined,
  );
  const older = signal<MessageView[]>([]);
  const hasOlder = signal<boolean | undefined>(undefined);
  const paging = signal(false);
  const clearingContext = signal(false);
  const model = signal("");
  const target = () =>
    props.execution?.historyTarget ?? `conversations.${props.id}`;
  follow(target);
  const info = () => host.section<ConversationInfo>(target(), "info");
  const summary = () => host.conversation(props.id);
  const members = () =>
    host.section<MemberView[]>(target(), "members") ??
    summary()?.participants ??
    [];
  const title = () =>
    props.execution?.title ??
    info()?.name ??
    summary()?.name ??
    (props.captain ? "Captain" : "Chat");
  const group = () =>
    !props.execution && (info()?.kind ?? summary()?.kind) === "group";
  const project = () =>
    host
      .projects()
      .find((item) => item.id === (info()?.projectId ?? summary()?.projectId));
  /** Every project the group works in, in its order: the one it says, or all of them. */
  const projects = () =>
    conversationProjects(
      info() ?? summary() ?? { projectId: "", projectIds: [] },
      host.projects(),
    );
  const stewardId = () => (info() ? info()!.stewardId : summary()?.stewardId);
  const timeline = () => host.section<TimelineSection>(target(), "timeline");
  const approvals = () =>
    host
      .list<CaptainOperationView>("captain", "operations")
      .filter((op) => op.requiresApproval && op.status === "pending");
  let reveal: ((replyId: string | null) => void) | undefined;
  const asking = () =>
    host.pending().filter((entry) => entry.conversationId === props.id);
  /** The question whose dialog is open, when the strip had nowhere else to go. */
  const questionId = signal("");
  /** The first question waiting; the first proposal waiting: a card of the first of them takes
   * the window's keys, one card at most. */
  const firstAsk = () =>
    [...asking()].sort((a, b) => a.createdAt - b.createdAt)[0];
  const firstProposal = () => waitingProposals(host, props.id)[0];
  /** A desktop's panel, which draws the waiting cards itself; nowhere else has one. */
  const panelOpen = () =>
    !props.execution && props.layout === "desktop" && desktopPanel.open();
  // The transcript's card takes the keys, except where the open panel draws that card itself:
  // then the panel's does.
  const keysTaker = (card: CardRef) =>
    !panelOpen() &&
    (card.kind === "question"
      ? card.id === firstAsk()?.id
      : !firstAsk() && card.id === firstProposal()?.id);
  const question = () => asking().find((entry) => entry.id === questionId());
  // The board list does not carry a task's runs, so the tasks that could have asked (running, in
  // this conversation) are followed while the strip shows their question and matched by session.
  const askingTasks = (item: InteractionView) =>
    host
      .tasks()
      .filter(
        (task) =>
          task.conversationId === item.conversationId &&
          task.runStatus !== null &&
          isActiveRunStatus(task.runStatus),
      );
  const held = () => timeline()?.held ?? [];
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
    if (props.execution) return;
    const list = timeline()?.messages;
    if (!list) return;
    const newlyStopped: MessageView[] = [];
    for (const row of list) {
      const prev = seenStatuses.get(row.id);
      if (
        prev !== undefined &&
        IN_FLIGHT_STATUSES.has(prev) &&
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
            : placedNow({
                ...item,
                at: item.at ?? Date.now(),
                waitsFor: waitsForOf({
                  kind,
                  members: memberViews,
                  steward: stewardId(),
                  mentions: item.mentions,
                  mode: item.mode === "queue" ? "queue" : "steer",
                }),
              }),
        ),
      }),
    );
  });
  const deliveryActions = (id: string) => ({
    onRetry: () =>
      retryOutgoing(outbox, host, host.address()!.origin, props.id, id),
    onEdit: () => {
      const message = outbox.value().outgoing.find((item) => item.id === id);
      if (message) outbox.editing.set(message);
    },
    onDiscard: () =>
      outbox.edit({
        outgoing: outbox.value().outgoing.filter((item) => item.id !== id),
      }),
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
  const questionSourceOf = (item: InteractionView) =>
    questionSource(
      item,
      indexed().rows,
      askingTasks(item).flatMap((task) => {
        const detail = host.section<BoardTaskDetail>(
          `tasks.${task.id}`,
          "task",
        );
        return detail ? [{ id: task.id, runs: detail.runs }] : [];
      }),
    );
  // The rows on screen, once the transcript says; until then a loaded reply counts as on screen,
  // so the strip does not flash up while the transcript opens.
  const visibleRows = signal<ReadonlySet<string> | undefined>(undefined);
  const onScreen = (item: InteractionView) => {
    if (item.replyId === null) return false;
    const seen = visibleRows();
    return seen
      ? seen.has(item.replyId)
      : questionRowIndex(indexed().rows, item.replyId) !== undefined;
  };
  // The strip shows one question: the oldest one waiting that is not on screen.
  const offScreen = () =>
    [...asking()]
      .sort((a, b) => a.createdAt - b.createdAt)
      .find((item) => !onScreen(item));
  // A question no loaded row carries may come from a task: its tasks are followed to find out.
  const stripTasks = () => {
    const item = offScreen();
    return item && questionRowIndex(indexed().rows, item.replyId) === undefined
      ? askingTasks(item)
      : [];
  };
  const inserting = signal<
    { message: MessageView; recipients: string[] } | undefined
  >(undefined);
  const lateInsert = signal(false);
  // The late-insert toast goes by itself, as a toast does.
  effect(() => {
    if (!lateInsert()) return;
    const timer = setTimeout(() => lateInsert.set(false), 6000);
    return () => clearTimeout(timer);
  });
  const phone = () => props.layout === "phone";
  const offline = () => phone() && host.disconnected();
  // Read only while this chat is on screen, the window is focused, and the timeline is at its
  // end. Opening another chat starts that judgment over.
  const atEnd = signal(true);
  let markedSeq = 0;
  let markedFor = "";
  // The conversation's machine, where its agents work: said over the transcript while the link
  // to it is down, as the work there goes on all the same.
  const sshHosts = useSshHosts();
  const link = () => machineLinkOf(sshHosts(), project()?.machineId);
  const noCachedMessages = () => offline() && !messages().length;
  effect(() => {
    const id = props.id;
    if (props.execution?.historyTarget) return;
    if (id !== markedFor) {
      markedFor = id;
      markedSeq = 0;
      atEnd.set(true);
    }
    const seq = timeline()?.messages.at(-1)?.seq ?? 0;
    if (
      !shouldMarkRead({
        active: lifecycle() === "active",
        atEnd: atEnd(),
        connected: host.state().status === "open",
        seq,
        unread: summary()?.unread ?? 0,
        markedSeq,
      })
    )
      return;
    markedSeq = seq;
    void host
      .call("conversations", "read", { conversationId: id, seq })
      .catch(() => {
        if (markedSeq === seq) markedSeq = 0;
      });
  });

  async function history() {
    if (paging()) return;
    paging.set(true);
    const page = await host.action(() =>
      host.call<HistoryResult>("conversations", "history", {
        conversationId: props.id,
        beforeSeq: messages()[0]?.seq,
      }),
    );
    if (page) {
      older.update((list) => [...page.messages, ...list]);
      hasOlder.set(page.hasMore);
    }
    paging.set(false);
  }
  function openTask(id: string) {
    props.onTask(id);
    if (props.layout === "desktop") desktopPanel.set(true);
    else if (!phone()) drawer.set(true);
  }
  /**
   * Goes to a question: to its reply in the transcript (loading older messages until it is there),
   * or, when this conversation has no such reply, to the task whose run asked it.
   */
  async function jumpTo(item: InteractionView) {
    const loaded = () => questionRowIndex(indexed().rows, item.replyId);
    if (item.replyId !== null)
      while (
        loaded() === undefined &&
        (hasOlder() ?? timeline()?.hasMore) &&
        !paging()
      ) {
        const before = messages().length;
        await history();
        if (messages().length === before) break;
      }
    if (loaded() !== undefined) {
      reveal?.(item.replyId);
      flashQuestion(item.id);
      return;
    }
    const source = questionSourceOf(item);
    if (source?.kind === "task") {
      // The task's detail carries the question's card, over its comment box.
      openTask(source.taskId);
      flashQuestion(item.id);
      return;
    }
    // Nowhere to take the user (no loaded reply, no task matched yet): it is answered right here.
    questionId.set(item.id);
  }
  /** Drop paged-in rows so a rewind's truncated timeline is not mixed with stale ones. */
  function forgetOlder() {
    older.set([]);
    hasOlder.set(undefined);
  }
  /**
   * Re-run from a user message: truncate what came after it and start the model again (optionally
   * with new wording once the composer has it).
   */
  function rewindFrom(message: MessageView, text?: string) {
    if (message.author !== "user" || message.kind !== "message") return;
    forgetOlder();
    void host.action(() =>
      host.call("conversations", "rewind", {
        conversationId: props.id,
        messageId: message.id,
        ...(text !== undefined ? { text } : {}),
      }),
    );
  }
  /** Rewind deletes later messages. Only offer it for an explicit, loaded user source. */
  function retryFor(reply: MessageView) {
    if (
      props.execution ||
      reply.status !== "failed" ||
      reply.kind !== "message" ||
      reply.author !== "agent" ||
      reply.data.event === "task_result" ||
      reply.conversationId !== props.id ||
      host.state().status !== "open"
    )
      return undefined;
    const { byId } = indexed();
    for (const id of [reply.replyToId, reply.rootMessageId]) {
      const source = id && byId.get(id);
      if (
        source &&
        source.conversationId === props.id &&
        source.author === "user" &&
        source.kind === "message" &&
        source.seq < reply.seq
      )
        return () => rewindFrom(source);
    }
    return undefined;
  }
  /** Put a user message in the composer to edit, then send as a rewind of that row. */
  function editMessage(message: MessageView) {
    if (message.author !== "user" || message.kind !== "message") return;
    outbox.rewinding.set(message.id);
    outbox.editing.set({
      id: message.id,
      text: message.text,
      attachments: [],
      blocks: Array.isArray(message.data.blocks)
        ? (message.data.blocks as [number, number][])
        : undefined,
      mentions: message.mentions,
    });
  }
  const archived = () => Boolean(info()?.archived ?? summary()?.archived);
  const runningReplies = () =>
    messages().some(
      (message) =>
        message.author === "agent" && IN_FLIGHT_STATUSES.has(message.status),
    );
  const canResetContext = () =>
    !props.captain &&
    group() &&
    (host.state().ops.length === 0 || host.can("conversations.resetContext"));
  async function resetContextNow(): Promise<boolean> {
    if (clearingContext() || archived()) return false;
    if (runningReplies()) {
      showToast({
        title: uiText("resetContextBusyToast"),
        tone: "warning",
      });
      return false;
    }
    clearingContext.set(true);
    try {
      await host.call("conversations", "resetContext", {
        conversationId: props.id,
      });
      showToast({ title: uiText("contextClearedToast") });
      return true;
    } catch (problem) {
      showToast({
        title: uiText("resetContextFailed"),
        body: problemText(problem),
        tone: "red",
      });
      return false;
    } finally {
      clearingContext.set(false);
    }
  }
  function closeDrawer() {
    drawer.set(false);
    member.set(undefined);
    props.onCloseTask();
  }
  function Panel() {
    return (
      <ConversationPanel
        id={props.id}
        layout={props.layout}
        captain={props.captain}
        taskId={props.taskId}
        drawer={props.layout === "tablet" && drawer()}
        tab={panel}
        model={model}
        info={info()}
        members={members()}
        group={group()}
        memberSteps={memberSteps()}
        onToggleSteps={(session) =>
          memberSteps.set(memberSteps() === session ? "" : session)
        }
        onInspect={member.set}
        onInvite={() => invite.set(true)}
        onRemove={removing.set}
        onTask={props.onTask}
        onRelatedTask={props.onRelatedTask}
        onCloseTask={props.onCloseTask}
        onCloseDrawer={() => drawer.set(false)}
        rows={messages()}
        onReply={(replyId) => {
          if (drawer()) drawer.set(false);
          reveal?.(replyId);
        }}
      />
    );
  }
  const tools = () => (
    <>
      <If when={group()}>
        <StewardMenu
          appearance={inCaption() ? "caption" : "seat"}
          conversationId={props.id}
          members={members()}
          current={stewardId()}
        />
      </If>
      <If when={!phone() && !inCaption() && members().length > 1}>
        <View style={{ ...row, gap: space[8], marginLeft: space[4] }}>
          <Each of={members()} key={(entry) => entry.agentId}>
            {(entry) => <AgentFace id={entry().agentId} size={avatar.sm} />}
          </Each>
        </View>
      </If>
      <If when={!phone() && !inCaption()}>
        <View style={{ flex: 1 }} />
      </If>
      <If when={canResetContext()}>
        <Button
          label={uiText("clearContextAction")}
          tooltip={phone() ? undefined : uiText("clearContextTooltip")}
          icon="refresh"
          iconOnly
          tone="ghost"
          labelTone={inCaption() ? "buttonInk" : "muted"}
          hoverTone="ink"
          size={phone() ? control.touch : inCaption() ? control.sm : control.md}
          iconSize={icon.md}
          busy={clearingContext()}
          disabled={clearingContext() || archived()}
          onPress={() => void resetContextNow()}
        />
      </If>
      <If when={!props.execution && (!phone() || !props.captain)}>
        <View>
          <If
            when={props.layout === "desktop"}
            else={
              <Button
                label={phone() ? uiText("conversationInfo") : uiText("panel")}
                icon={phone() ? "info" : "sidebar"}
                iconOnly={phone() || inCaption()}
                tone={phone() || inCaption() ? "ghost" : "plain"}
                labelTone={inCaption() ? "buttonInk" : undefined}
                tooltip={inCaption() ? uiText("panel") : undefined}
                size={
                  phone() ? control.touch : inCaption() ? control.sm : undefined
                }
                iconSize={phone() || inCaption() ? icon.md : undefined}
                labelVariant="caption"
                style={{ gap: space[4] }}
                onPress={() => drawer.set(true)}
              />
            }
          >
            <Button
              label={uiText(desktopPanel.open() ? "hidePanel" : "showPanel")}
              tooltip={uiText(desktopPanel.open() ? "hidePanel" : "showPanel")}
              expanded={desktopPanel.open()}
              icon="sidebar"
              iconOnly
              tone="ghost"
              labelTone={inCaption() ? "buttonInk" : "muted"}
              hoverTone="ink"
              size={inCaption() ? control.sm : control.md}
              iconSize={icon.md}
              onPress={() => desktopPanel.set(!desktopPanel.open())}
            />
          </If>
          <If
            when={
              (props.layout === "tablet" || (inCaption() && !panelOpen())) &&
              panelAttention(host, props.id)
            }
          >
            <View
              testID="panel-attention"
              style={{
                position: "absolute",
                top: -3,
                right: -3,
                width: dotSize,
                height: dotSize,
                borderRadius: inCaption() ? 0 : radius.pill,
                backgroundColor: inCaption() ? c().input : c().blue,
              }}
            />
          </If>
        </View>
      </If>
    </>
  );
  // The desktop frame draws this conversation’s own commands, not a second
  // copy of the menu state. Keep the editor and timeline mounted across skins.
  effect(() => {
    const slot = props.caption;
    if (!slot) return;
    const detailed = () => windowSize().width >= sizes.wideListAt;
    const render = () => (
      <View
        testID="caption-chat"
        style={{
          ...row,
          flex: 1,
          minWidth: 0,
          gap: detailed() ? space[12] : space[4],
        }}
      >
        <Label
          variant="small"
          weight={weight.strong}
          tone="buttonInk"
          lines={1}
          style={{ minWidth: 0, flexShrink: 1 }}
        >
          {title()}
        </Label>
        <If when={detailed() && timeline()}>
          <Label variant="caption" tone="buttonInk" lines={1}>
            {uiText("explorerMessages", {
              count:
                String(messages().length) +
                ((hasOlder() ?? timeline()?.hasMore) ? "+" : ""),
            })}
          </Label>
        </If>
        <View style={{ flex: 1 }} />
        <View
          desktop={{ windowDrag: false }}
          style={{
            ...row,
            gap: space[4],
            maxWidth: detailed() ? captionToolsLimit : undefined,
            flexShrink: 1,
          }}
        >
          {tools()}
        </View>
      </View>
    );
    slot.set(render);
    cleanup(() => {
      if (untracked(slot) === render) slot.set(undefined);
    });
  });
  return (
    <CardKeys.Provider value={keysTaker}>
      <View style={{ ...row, ...grow, alignItems: "stretch" }}>
        <View style={grow}>
          <If when={!inCaption()}>
            <Header
              title={title()}
              layout={props.layout}
              onBack={props.onBack}
              inset={
                phone() ? (props.captain ? space[16] : undefined) : space[12]
              }
              end={phone() && !props.captain ? space[4] : undefined}
              compact={phone() && !props.captain}
              leading={
                props.onExpandList ? (
                  <RailButton
                    label={text("expandSidebar")}
                    icon="sidebar"
                    size={control.md}
                    iconSize={icon.md}
                    expanded={false}
                    attach={props.attachExpandList}
                    onPress={() => props.onExpandList?.()}
                  />
                ) : phone() && props.captain ? (
                  <CaptainFace size={avatar.md} />
                ) : undefined
              }
            >
              <If when={phone() && props.captain}>
                <Label variant="caption" tone="muted">
                  {uiText(
                    host.captain()?.status === "working" ? "working" : "idle",
                  )}
                </Label>
              </If>
              {tools()}
            </Header>
          </If>
          {props.execution?.header()}
          <If when={phone() && props.captain && approvals().length}>
            <View
              role="button"
              accessibilityLabel={uiText("reviewProposals")}
              onPress={() => props.onPending?.()}
              style={{
                ...row,
                height: control.touch,
                flexShrink: 0,
                gap: space[8],
                paddingLeft: space[16],
                paddingRight: space[12],
                backgroundColor: c().selected,
                borderBottomWidth: 1,
                borderColor: c().border,
                cursor: "pointer",
              }}
            >
              <StatusDot color={c().warning} />
              <Label variant="small" lines={1} style={{ flex: 1 }}>
                {approvals().length === 1
                  ? uiText("proposalWaitingForApproval")
                  : uiText("proposalsWaitingForApproval", {
                      count: approvals().length,
                    })}
              </Label>
              <Label variant="small" weight={weight.strong}>
                {uiText("reviewProposals")}
              </Label>
              <View style={{ opacity: opacity.disabled }}>
                <Icon name="right" size={icon.md} />
              </View>
            </View>
          </If>
          <If when={offline()}>
            <View
              role="alert"
              style={{
                ...row,
                paddingVertical: space[8],
                paddingHorizontal: space[16],
                gap: space[8],
                backgroundColor: c().warningFill,
                borderBottomWidth: 1,
                borderColor: c().warning,
              }}
            >
              <Icon name="warning" tone="warningInk" size={icon.md} />
              <Label variant="small" tone="warningInk" style={{ flex: 1 }}>
                {uiText("connectionLostReconnectingWhatYouSee")}
              </Label>
            </View>
          </If>
          <If when={link()}>
            {(one) => <MachineLinkNote link={one()} what="talk" />}
          </If>
          <View
            style={{
              ...grow,
              width: "100%",
              maxWidth: props.contentWidth,
              alignSelf: "center",
            }}
          >
            {/* The strip's room stays while questions wait, so the transcript
              does not move when the strip comes and goes with scrolling. Not with the
              panel open: it lists what waits, with the question's options. */}
            <If when={!phone() && asking().length && !panelOpen()}>
              <View
                style={{
                  height: pendingStripHeight + space[8],
                  paddingHorizontal: space[16],
                  paddingTop: space[8],
                }}
              >
                <If when={offScreen()}>
                  {(item) => (
                    <PendingStrip
                      item={item()}
                      more={asking().length - 1}
                      onJump={(entry) => void jumpTo(entry)}
                    />
                  )}
                </If>
                <Each of={stripTasks()} key={(task) => task.id}>
                  {(task) => <FollowTask id={task().id} />}
                </Each>
              </View>
            </If>
            {/* The message area takes all the room between the header and the
              composer, whatever it holds (loading, empty, an error or a few
              rows), so the composer stays at the bottom by layout. */}
            <View testID="conversation-messages" style={grow}>
              <ConversationTimeline
                revealer={(fn) => {
                  reveal = fn;
                }}
                onAtEnd={atEnd.set}
                onVisibleRows={visibleRows.set}
                onAccessLost={props.onAccessLost}
                title={title()}
                projectNames={
                  host.state().missing.projects
                    ? undefined
                    : projects()
                        .filter((one) => one.kind !== "agent_home")
                        .map((one) => one.name)
                }
                accessible={
                  !host.state().missing[target()] &&
                  Boolean(summary() || props.execution)
                }
                onReadDraft={props.onReadDraft}
                rows={indexed().rows}
                additions={indexed().additions}
                processInserts={indexed().processInserts}
                deliveries={deliveryRows()}
                sendingId={ownNewest()}
                recipients={indexed().recipients}
                members={members()}
                onMember={(agentId) => {
                  const named = members().find((m) => m.agentId === agentId);
                  if (named)
                    member.set({ id: agentId, session: named.sessionId ?? "" });
                }}
                target={target()}
                loaded={Boolean(timeline())}
                noCachedMessages={noCachedMessages()}
                hasMessages={messages().length > 0}
                hasOlder={hasOlder() ?? timeline()?.hasMore}
                paging={paging()}
                phone={phone()}
                compact={props.layout === "tablet" || props.alignComposer}
                captain={props.captain}
                rail={props.rail}
                onPending={props.onPending}
                onPageOlder={() => void history()}
                onInsert={(message) => {
                  lateInsert.set(false);
                  inserting.set({
                    message,
                    recipients: indexed().recipients.get(message.id) ?? [],
                  });
                }}
                insertingId={inserting()?.message.id}
                onInsertClose={() => inserting.set(undefined)}
                insertPanel={() => (
                  <If when={inserting()}>
                    {(entry) => (
                      <InsertMessage
                        message={entry().message}
                        initialRecipients={entry().recipients}
                        recipients={() =>
                          indexed().recipients.get(entry().message.id) ?? []
                        }
                        phone={phone()}
                        onLate={() => lateInsert.set(true)}
                        onClose={() => inserting.set(undefined)}
                      />
                    )}
                  </If>
                )}
                onTask={props.onTaskPage ?? openTask}
                onWidgetDraft={(conversationId, text) =>
                  widgetDraft.set({ conversationId, text })
                }
                onQuote={(conversationId, text) =>
                  quote.set({ conversationId, text })
                }
                retryFor={retryFor}
                onEditMessage={
                  !props.execution && host.state().status === "open"
                    ? editMessage
                    : undefined
                }
              />
            </View>
            <If when={lateInsert()}>
              {/* A toast over the end of the transcript, just above the composer. */}
              <View style={{ height: 0, zIndex: layer.sticky }}>
                <View
                  role="button"
                  accessibilityLabel={uiText("dismiss")}
                  onPress={() => lateInsert.set(false)}
                  style={{
                    ...row,
                    position: "absolute",
                    bottom: 12,
                    right: 16,
                    left: phone() ? 16 : undefined,
                    width: phone() ? undefined : lateInsertWidth,
                    gap: space[8],
                    paddingVertical: space[12],
                    paddingHorizontal: space[16],
                    borderWidth: 1,
                    borderColor: c().border,
                    borderRadius: corner(skin(), "lg"),
                    backgroundColor: c().canvas,
                    boxShadow: shadow().float,
                    cursor: "pointer",
                  }}
                >
                  <Label variant="small" style={{ flex: 1 }}>
                    {uiText("insertEnded")}
                  </Label>
                </View>
              </View>
            </If>
            {/* Before the first message a chat of one can still change who answers. A
                message on its way counts: the row leaves as the message goes out. */}
            <If
              when={
                !props.execution &&
                !props.captain &&
                members().length === 1 &&
                messages().length === 0
              }
            >
              <View
                style={{
                  ...row,
                  alignItems: "center",
                  paddingHorizontal: space[16],
                  paddingBottom: space[8],
                  flexShrink: 0,
                }}
              >
                <StewardMenu
                  appearance="line"
                  phone={phone()}
                  conversationId={props.id}
                  members={members()}
                  current={stewardId()}
                  onChosen={rememberChatAgent}
                />
              </View>
            </If>
            {props.execution?.beforeComposer()}
            <If
              when={
                !props.execution ||
                (!props.execution.readOnly && members().length > 0)
              }
            >
              <Composer
                id={props.id}
                name={title()}
                members={members()}
                steward={stewardId()}
                group={group()}
                projectId={
                  project()?.kind === "agent_home" ? undefined : project()?.id
                }
                blocked={
                  (info()?.archived ?? summary()?.archived)
                    ? "archived"
                    : (info() || summary()) && !members().length
                      ? "empty"
                      : undefined
                }
                onResolveBlock={() => {
                  if (info()?.archived ?? summary()?.archived)
                    void host.action(() =>
                      host.optimistic(props.id, { archived: false }, () =>
                        host.call("conversations", "update", {
                          conversationId: props.id,
                          archived: false,
                        }),
                      ),
                    );
                  else invite.set(true);
                }}
                writing={runningReplies()}
                phone={phone()}
                tablet={props.layout === "tablet"}
                alignWithContent={props.alignComposer}
                held={timeline()?.held ?? []}
                kind={
                  info()?.kind ??
                  summary()?.kind ??
                  (props.captain ? "captain" : "group")
                }
                widgetDraft={widgetDraft()}
                quote={quote()}
                onResetContext={canResetContext() ? resetContextNow : undefined}
                onRewind={(messageId, text) => {
                  const message = indexed().rows.find(
                    (row) => row.id === messageId,
                  );
                  if (message) rewindFrom(message, text);
                  else {
                    forgetOlder();
                    void host.action(() =>
                      host.call("conversations", "rewind", {
                        conversationId: props.id,
                        messageId,
                        text,
                      }),
                    );
                  }
                }}
              />
            </If>
          </View>
        </View>
        <If when={panelOpen()}>
          <View
            style={{
              width: paneWidth("panel"),
              borderLeftWidth: 1,
              borderColor: c().border,
              flexShrink: 0,
            }}
          >
            <Panel />
            <PaneHandle pane="panel" />
          </View>
        </If>
        <If when={drawer() && !invite() && props.layout !== "desktop"}>
          <Modal
            title={phone() ? uiText("conversationInfo") : uiText("panel")}
            width={dialogWidth.sm}
            side={!phone()}
            hideHeader
            sheet={phone()}
            blurBackdrop={false}
            overPhoneNavigation
            height={phone() ? Math.max(0, windowSize().height - 104) : "100%"}
            phone={phone()}
            onClose={closeDrawer}
          >
            <If when={phone()} else={<Panel />}>
              <PhoneConversationInfo
                id={props.id}
                name={title()}
                projects={projects()
                  .filter((one) => one.kind !== "agent_home")
                  .map((one) => one.name)}
                members={members()}
                onClose={closeDrawer}
                onInspect={member.set}
                onTask={(id) => {
                  drawer.set(false);
                  props.onTask(id);
                }}
              />
            </If>
          </Modal>
        </If>
        <If when={question()}>
          {(item) => (
            <>
              {/* Its task may still be found while the dialog is open: it then offers to go there. */}
              <Each of={askingTasks(item())} key={(task) => task.id}>
                {(task) => <FollowTask id={task().id} />}
              </Each>
              <QuestionDialog
                item={item()}
                phone={phone()}
                onClose={() => questionId.set("")}
                onSource={
                  questionSourceOf(item())
                    ? () => {
                        questionId.set("");
                        void jumpTo(item());
                      }
                    : undefined
                }
              />
            </>
          )}
        </If>
        <If when={removing() && info() ? removing() : undefined}>
          {(agentId) => (
            <RemoveMember
              info={info()!}
              members={members()}
              agentId={agentId()}
              phone={phone()}
              onClose={() => removing.set(undefined)}
            />
          )}
        </If>
        <If when={invite()}>
          <InviteAgents
            conversationId={props.id}
            members={members()}
            layout={props.layout}
            onClose={() => invite.set(false)}
          />
        </If>
        <If when={member()}>
          <RunPanel
            title={uiText("inspectRun")}
            phone={phone()}
            onClose={() => member.set(undefined)}
          >
            <MemberInspect
              session={member()!.session}
              agentId={member()!.id}
              phone={phone()}
              reply={messages().findLast(
                (message) =>
                  message.author === "agent" &&
                  message.agentId === member()!.id,
              )}
              onClose={() => member.set(undefined)}
            />
          </RunPanel>
        </If>
      </View>
    </CardKeys.Provider>
  );
}
