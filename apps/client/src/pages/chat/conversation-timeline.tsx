import type {
  GlobalLeaderView,
  MemberView,
  MessageView,
} from "@yuki/client-contracts";
import type { JSX, ListRef, ViewRef } from "nsh";
import type { PendingTaskRun } from "../tasks/task-detail-state";
import type { ReadingPosition } from "../../services/chat-cache";
import type { DeliveryActions } from "./composer-delivery";
import type { TaskRoleContext } from "./task-role";
import type { OpenReference } from "./workspace-links";
import type { OpenArtifactInput } from "../../services/artifacts";
import { isCaptainOutcome, taskMessageMeta } from "@yuki/client-contracts";
import {
  cleanup,
  computed,
  effect,
  List,
  reduceMotion,
  signal,
  untracked,
  View,
} from "nsh";
import { useFocusArea } from "../../app/focus-areas";
import { onWindows } from "../../app/platform";
import {
  Button,
  colors,
  focusRing,
  grow,
  Icon,
  Label,
  MessagesSkeleton,
  row,
} from "../../components";
import { AgentFace } from "../../components/agent-face";
import { EmptyState } from "../../components/empty-state";
import { faceColor } from "../../components/face-color";
import { settled, shownWhile } from "../../components/pending";
import { animateFollow, wheelScroll } from "../../components/scroll-follow";
import { Spinner } from "../../components/spinner";
import {
  avatar,
  control,
  icon,
  opacity,
  space,
  weight,
} from "../../components/tokens";
import { uiText } from "../../i18n";
import { useHost } from "../../services/host";
import { rowFocus } from "../../services/inbox-trail";
import { useLoadState } from "../../services/load-status";
import { taskReplyStart } from "./insert-message";
import { Message, SenderIdentity } from "./message";
import { messageTime } from "./message-time";
import { questionRowIndex } from "./question-row";
import { createQuoteSelection, QuoteSelectionOverlay } from "./quote-selection";
import { ReasoningPanel } from "./reasoning-panel";
import { isSystemNotice, SystemNotice } from "./system-notice";
import { TaskDraftDetail } from "./task-draft-detail";

/** A reply can be visible enough to read without the reader wanting to follow it.
 * Allow about three lines for read receipts, only rounding slack for auto-scroll. */
const readThreshold = 64;
const followThreshold = 2;
/** How long a press inside the list holds that follow off: past the frame its growth is laid out
 * in, a few times over. */
const followHold = 150;

export function ConversationTimeline(props: {
  globalLeader?: boolean;
  onOpenFile?: OpenReference;
  onOpenFileInCenter?: OpenReference;
  directory?: string;
  /** Every project the group is bound to, the first first, for the form that confirms a draft. */
  projectNames?: string[];
  title: string;
  accessible: boolean;
  onAccessLost: () => void;
  onReadDraft?: () => void;
  rows: MessageView[];
  taskRunStarts?: ReadonlyMap<string, number>;
  /** An open queued/starting task run shown at the tail until its real reply row opens. */
  pendingTaskRun?: PendingTaskRun | undefined;
  additions: Map<string, MessageView[]>;
  /** Inserts drawn between a reply's processes, by that reply's id. */
  processInserts?: Map<string, MessageView[]>;
  /** Mid-run executor progress reports drawn in true chronological order, by reply id. */
  processProgress?: Map<string, MessageView[]>;
  /** Map from folded message id (insert or progress note) to the visible row id that holds it. */
  foldedTo?: Map<string, string>;
  /** Task role context (executor and leader ids), when rendered inside a task conversation. */
  taskContext?: TaskRoleContext;
  /** The reader's messages on their way, by row id: the rows at the end not taken by the host yet. */
  deliveries?: Map<string, { failure?: string } & DeliveryActions>;
  /**
   * The newest message this window sent that is in the transcript (with `:failed` once it failed).
   * The list does not follow new rows, but one the reader just sent, one the host moved out of the
   * queue, or one that failed is scrolled to, so they see what happened to it.
   */
  sendingId?: string;
  recipients: Map<string, string[]>;
  members: MemberView[];
  /** The conversation's target (`conversations.<id>`), whose state the timeline waits for. */
  target: string;
  loaded: boolean;
  noCachedMessages: boolean;
  hasMessages: boolean;
  hasOlder?: boolean;
  paging: boolean;
  phone: boolean;
  compact?: boolean;
  /** Captain's own conversation: its replies need no name row. */
  captain?: boolean;
  /** Pure read-only snapshot (e.g. native subagent timeline). */
  readOnly?: boolean;
  /** Custom empty-state title for read-only snapshot timelines. */
  emptyTitle?: string;
  rail?: boolean;
  onPageOlder: () => void | Promise<void>;
  live?: boolean;
  detached?: boolean;
  onPageNewer?: () => void;
  onLatest?: () => void;
  locate?: (id: string) => Promise<void>;
  restore?: ReadingPosition;
  onRestored?: () => void;
  writable?: boolean;
  onInsert: (message: MessageView) => void;
  /** The message or card whose insert popover is open. */
  insertingId?: string;
  onInsertClose: () => void;
  insertPanel: () => JSX.Element;
  onTask: (id: string) => void;
  onPending?: () => void;
  onWidgetDraft: (conversationId: string, text: string) => void;
  onOpenArtifact?: ((input: OpenArtifactInput) => void) | undefined;
  /** Hands out the function that scrolls to the row of a question's reply. */
  revealer?: (reveal: (replyId: string | null) => void) => void;
  /** The ids of the rows on screen, each time they change. */
  onVisibleRows?: (ids: ReadonlySet<string>) => void;
  /** Whether the reader is at the end, so a new reply is on screen. */
  onAtEnd?: (atEnd: boolean) => void;
  /** Quote what the reader selected in a reply into the composer. */
  onQuote: (conversationId: string, text: string) => void;
  /** Only a failed reply with a known user source has a retry action. */
  retryFor?: (reply: MessageView) => (() => void) | undefined;
  /** Edit a user message and re-run from it (rewind). */
  onEditMessage?: (message: MessageView) => void;
  /** A mention's press in a message: its member, by agent id. */
  onMember?: (agentId: string) => void;
  /** Who answers a message that names nobody (`leaderId`); an older host leaves it out. */
  answering?: string | undefined;
}) {
  const host = useHost();
  const load = useLoadState({
    targets: () => [props.target],
    ready: () => props.loaded,
  });
  const c = colors();
  let transcriptList: ListRef | undefined;
  const firstVisibleId = signal<string>();
  const phone = () => props.phone;
  /**
   * Who an empty chat is with: the agent the host says answers (`answering`: the Leader, or a
   * free chat's agent), else (an older host) the one member of a chat of one.
   */
  const greetingOf = () =>
    props.answering !== undefined
      ? props.answering
      : props.members.length === 1
        ? props.members[0]?.agentId
        : undefined;
  // How far the reader is from the end of the list, and how tall the list is, by the last scroll
  // event. The way back to the end is offered once the end is more than a screen away (§12).
  const fromEnd = signal(0);
  const viewport = signal(0);
  const farFromEnd = () => fromEnd() > viewport();
  // A press inside the list, by pointer or by the keyboard, may open a fold there, growing the
  // content where the reader is: the list must not follow that growth, or the pressed row would
  // scroll up out of view (§12: a click does not move the page). Follow is held off from the
  // touch or the key until that growth is laid out; a reply that grows on its own is neither, and
  // is followed.
  // Whether the reader wants to stay at the end of the timeline: starts true (initialScrollAtEnd)
  // unless restoring an earlier position, set true when sending a message or returning to the
  // latest, and cleared when the reader scrolls up or jumps to an earlier row. Keeping this intent
  // alongside List's `autoscrollToBottomThreshold` lets a send/jump animation retarget across
  // newly arriving reply rows and lets streaming updates resume following after a click-hold
  // without breaking DESIGN §12 ("a click does not move the page").
  let wantEnd = !untracked(() => props.restore);
  let chasingEnd = false;
  let recoverEnd = false;
  let lastContentHeight = 0;
  let followOffset: number | undefined;
  const following = signal(true);
  let followTimer: ReturnType<typeof setTimeout> | undefined;
  cleanup(() => clearTimeout(followTimer));
  const holdFollow = () => {
    following.set(false);
    if (wantEnd) recoverEnd = true;
    clearTimeout(followTimer);
    followTimer = setTimeout(() => following.set(true), followHold);
  };
  const stopFollowingEnd = () => {
    wantEnd = false;
    chasingEnd = false;
    recoverEnd = false;
  };
  const canFollowEnd = () =>
    wantEnd &&
    untracked(following) &&
    !props.detached &&
    !locating &&
    !props.restore &&
    rowFocus()?.conversationId !== chatId();
  const jumpToEnd = (animated: boolean) => {
    clearTimeout(followTimer);
    following.set(true);
    wantEnd = true;
    const smooth = animated && untracked(fromEnd) > followThreshold;
    chasingEnd = smooth;
    recoverEnd = false;
    transcriptList?.scrollToEnd({ animated: smooth });
  };
  // Captain's proposal outcome is context for Captain's next turn; the proposal card
  // already shows how it ended, so the timeline skips it (matching apps/web/src/lib/timeline.ts).
  const rows = computed(() =>
    props.rows.filter((message) => !isCaptainOutcome(message)),
  );
  const sameFailures = computed(() => sameFailureAsNext(rows()));
  const taskContext = computed((): TaskRoleContext | undefined => {
    if (props.readOnly) return undefined;
    if (props.taskContext !== undefined) return props.taskContext;
    const taskReply = rows().find((message) => {
      const meta = taskMessageMeta(message.data);
      return meta.taskRunId !== null || meta.taskRole !== null;
    });
    if (!taskReply) return undefined;
    const globalLeader = host.section<GlobalLeaderView | null>(
      "conversations",
      "globalLeader",
    );
    const leaderIds = [globalLeader?.agentId].filter(
      (id): id is string => typeof id === "string" && id.length > 0,
    );
    return {
      isTask: true,
      executorId: props.members[0]?.agentId ?? taskReply.agentId ?? null,
      leaderIds: [...new Set(leaderIds)],
    };
  });
  // The owning conversation is keyed by id. Always read the current row. Once it is a task card
  // (confirmed here, whose row update may come before the reply, or in another window) the form
  // has nothing left to confirm and closes; the card itself is the way to the task.
  const reading = signal<string>();
  const selected = () => {
    const id = reading();
    return id && props.accessible
      ? rows().find((row) => row.id === id && row.kind === "task_draft")
      : undefined;
  };
  const actions = new Map<string, () => void>();
  // The reply text the reader selected, and where: a Quote button floats above it.
  const quoteSelection = createQuoteSelection({
    phone,
    onQuote: (conversationId, text) => props.onQuote(conversationId, text),
  });
  cleanup(() => quoteSelection.dispose());
  // On Windows the wheel scrolls the list itself, so mouse notches can glide;
  // elsewhere the system already scrolls smoothly and the list keeps it.
  const glide = wheelScroll((offset, animated) =>
    transcriptList?.scrollToOffset({ offset, animated }),
  );
  props.revealer?.((replyId) => {
    const index = questionRowIndex(rows(), replyId);
    if (index !== undefined) {
      stopFollowingEnd();
      transcriptList?.scrollToIndex({
        index,
        viewPosition: 0.5,
        animated: true,
      });
    }
  });
  let shownSending: string | undefined;
  let sendingTimer: ReturnType<typeof setTimeout> | undefined;
  let latestTimer: ReturnType<typeof setTimeout> | undefined;
  cleanup(() => {
    clearTimeout(sendingTimer);
    clearTimeout(latestTimer);
  });
  effect(() => {
    const id = props.sendingId;
    if (!id || id === shownSending) return;
    shownSending = id;
    clearTimeout(followTimer);
    following.set(true);
    wantEnd = true;
    const smooth =
      animateFollow(reduceMotion()) && untracked(fromEnd) > followThreshold;
    chasingEnd = smooth;
    recoverEnd = !smooth && untracked(fromEnd) > followThreshold;
    // After the row is laid out.
    clearTimeout(sendingTimer);
    sendingTimer = setTimeout(() => {
      if (disposed || !wantEnd) return;
      transcriptList?.scrollToEnd({ animated: smooth });
    }, 0);
  });
  let timelineFocus: ViewRef | undefined;
  let pendingFocus: string | undefined;
  let top: { id: string; offset: number } | undefined;
  let focusTimer: ReturnType<typeof setTimeout>;
  cleanup(() => clearTimeout(focusTimer));
  // F6 moves the keyboard here (DESIGN §12): the region takes the focus, and with
  // focus in it the reader's place stays put.
  const holdsFocus = signal(false);
  useFocusArea({
    id: "timeline",
    focus: () => timelineFocus?.focus(),
    focused: () => holdsFocus(),
  });

  function readDraft(message: MessageView) {
    pendingFocus = undefined;
    clearTimeout(focusTimer);
    top = undefined;
    const currentRows = rows();
    void transcriptList?.measureScrollPosition().then((position) => {
      const id = position && currentRows[position.index]?.id;
      if (id && reading() === message.id) top = { id, offset: position.offset };
    });
    props.onReadDraft?.();
    reading.set(message.id);
  }
  function closeDraft() {
    const draft = reading();
    if (!draft) return;
    // The row, whether still a draft or by now the task's card: focus goes back to its action.
    const current = rows().find((row) => row.id === draft);
    reading.set(undefined);
    if (top) {
      const { id, offset } = top;
      const index = rows().findIndex((row) => row.id === id);
      if (index >= 0) {
        stopFollowingEnd();
        transcriptList?.scrollToIndex({
          index,
          viewOffset: -offset,
          animated: false,
        });
      }
    }
    focusTimer = setTimeout(() => {
      if (!current) {
        timelineFocus?.focus();
        return;
      }
      const focus = actions.get(current.id);
      if (focus) {
        focus();
        return;
      }
      const index = rows().findIndex((row) => row.id === current.id);
      if (index < 0) {
        timelineFocus?.focus();
        return;
      }
      pendingFocus = current.id;
      stopFollowingEnd();
      transcriptList?.scrollToIndex({
        index,
        viewPosition: 0.5,
        animated: false,
      });
    }, 0);
  }
  effect(() => {
    if (!reading()) return;
    if (!props.accessible) {
      reading.set(undefined);
      props.onAccessLost();
    } else if (!selected()) closeDraft();
  });
  const loaded = settled(() => props.loaded);
  const chatId = () =>
    props.target.startsWith("conversations.")
      ? props.target.slice("conversations.".length)
      : undefined;
  let locating: string | undefined;
  let disposed = false;
  let lastOffset: number | undefined;
  let measurement = 0;
  let measureTimer: ReturnType<typeof setTimeout> | undefined;
  cleanup(() => {
    disposed = true;
    clearTimeout(measureTimer);
    measurement++;
  });
  let observedTarget = untracked(() => props.target);
  effect(() => {
    const next = props.target;
    if (next === observedTarget) return;
    observedTarget = next;
    wantEnd = !untracked(() => props.restore);
    chasingEnd = false;
    recoverEnd = false;
    lastContentHeight = 0;
    followOffset = undefined;
  });
  // A saved position may be outside the live window. Fetch just the page around the row.
  // An explicit inbox jump wins over the place where the conversation was left.
  effect(() => {
    const focus = rowFocus();
    const jump = focus && focus.conversationId === chatId() ? focus : undefined;
    const position = props.restore;
    const id = jump?.messageId ?? position?.id;
    if (!id || locating === id || !loaded() || props.live === false) return;
    const target = props.target;
    locating = id;
    untracked(async () => {
      const resolveRowId = (targetId: string) =>
        props.foldedTo?.get(targetId) ?? targetId;
      if (!rows().some((row) => row.id === resolveRowId(id)))
        await props.locate?.(id);
      setTimeout(() => {
        if (disposed || target !== props.target || locating !== id) return;
        locating = undefined;
        const resolved = resolveRowId(id);
        const index = rows().findIndex((row) => row.id === resolved);
        if (index >= 0) {
          stopFollowingEnd();
          props.onAtEnd?.(false);
          transcriptList?.scrollToIndex({
            index,
            ...(jump
              ? { viewPosition: 0.5 }
              : { viewOffset: -(position?.offset ?? 0) }),
            animated: false,
          });
        }
        if (index < 0 && position) {
          const chat = chatId();
          if (chat) host.chatCache()?.rememberPosition(chat, undefined);
        }
        props.onRestored?.();
        if (jump && rowFocus() === jump) rowFocus.set(null);
      }, 0);
    });
  });

  function rememberPosition(atEnd: boolean) {
    if (props.readOnly) return;
    const id = chatId();
    const cache = host.chatCache();
    if (!cache || !id || !props.live || locating || props.restore) return;
    clearTimeout(measureTimer);
    const turn = ++measurement;
    if (atEnd && !props.detached) {
      if (cache.read(id)?.position) cache.rememberPosition(id, undefined);
      return;
    }
    // Measure once scrolling settles, not on every native scroll event.
    measureTimer = setTimeout(() => {
      const currentRows = rows();
      void transcriptList?.measureScrollPosition().then((position) => {
        if (!position || turn !== measurement || disposed) return;
        const top = currentRows[position.index];
        if (top)
          cache.rememberPosition(id, { id: top.id, offset: position.offset });
      });
    }, 80);
  }

  // At scroll offset zero the virtual list can pin the header instead of the first
  // message. Keep the latest visible row while the request is in flight, so a slow
  // response also respects any scrolling that happened after the request began.
  let captureAnchor: (() => void) | undefined;
  async function pageOlder() {
    if (props.paging || captureAnchor) return;
    stopFollowingEnd();
    let anchor: Promise<ReadingPosition | undefined> | undefined;
    const capture = () => {
      const before = rows();
      anchor = transcriptList?.measureScrollPosition().then((place) => {
        const id = place && before[place.index]?.id;
        return id && place ? { id, offset: place.offset } : undefined;
      });
    };
    captureAnchor = capture;
    capture();
    try {
      await props.onPageOlder();
    } finally {
      captureAnchor = undefined;
    }
    const place = await anchor;
    if (!place || disposed || locating) return;
    const index = rows().findIndex((row) => row.id === place.id);
    if (index < 0) return;
    transcriptList?.scrollToIndex({
      index,
      viewOffset: -place.offset,
      animated: false,
    });
  }

  function pageNearEdge(offset: number, distance: number) {
    const previous = lastOffset;
    lastOffset = offset;
    if (
      previous === undefined ||
      locating ||
      props.paging ||
      props.restore ||
      !props.live
    )
      return;
    const threshold = Math.min(300, viewport() / 2);
    if (props.hasOlder && offset <= threshold && offset < previous)
      void pageOlder();
    else if (props.detached && distance <= threshold && offset > previous)
      props.onPageNewer?.();
  }
  function registerAction(id: string, focus: () => void) {
    actions.set(id, focus);
    if (pendingFocus === id) {
      pendingFocus = undefined;
      focusTimer = setTimeout(focus, 0);
    }
    return () => {
      if (actions.get(id) === focus) actions.delete(id);
    };
  }
  const pagingShown = shownWhile(() => props.paging);
  return (
    <If
      when={loaded() && !props.noCachedMessages}
      else={
        <EmptyState
          size="page"
          status={props.noCachedMessages ? "error" : load.shown()}
          loading={
            <MessagesSkeleton
              label={uiText("loadingConversation")}
              style={{ ...grow, overflow: "hidden" }}
            />
          }
          error={
            !props.noCachedMessages && load.failure() === "missing"
              ? {
                  title: uiText("conversationCannotOpen"),
                  description: uiText("conversationCannotOpenHint"),
                  actions: [
                    {
                      label: uiText("back"),
                      icon: "arrowLeft",
                      onPress: props.onAccessLost,
                    },
                  ],
                }
              : props.noCachedMessages || load.failure() === "offline"
                ? {
                    title: uiText("lostTheConnectionToTheHost"),
                    description: uiText("agentsKeepRunningOnTheHost"),
                    retry: load.retry,
                    retrying: load.retrying(),
                  }
                : {
                    title: uiText("conversationDidNotLoad"),
                    description: load.why(),
                    retry: load.retry,
                    retrying: load.retrying(),
                  }
          }
          empty={{ title: uiText("noMessagesYet") }}
        />
      }
    >
      <View
        role="region"
        focusable
        accessibilityLabel={props.title}
        ref={(node) => {
          timelineFocus = node;
        }}
        onFocusIn={() => holdsFocus.set(true)}
        onFocusOut={() => holdsFocus.set(false)}
        onTouchStartCapture={holdFollow}
        onTouchEndCapture={holdFollow}
        onKeyDown={holdFollow}
        style={{ ...grow, position: "relative" }}
      >
        <List
          style={grow}
          ref={(node) => {
            transcriptList = node;
          }}
          each={rows()}
          keyExtractor={(message) => message.id}
          initialScrollAtEnd
          // At the end the list stays there as a reply grows or the composer does; higher up the
          // reader keeps what they are on, and older rows arriving above never move it (§12).
          maintainVisibleContentPosition={
            following()
              ? { autoscrollToBottomThreshold: followThreshold }
              : undefined
          }
          // design-value: a virtual list's first guess at a row's height, not a drawn size
          estimatedItemSize={134}
          scrollEventThrottle={onWindows ? 16 : undefined}
          onScroll={(event) => {
            // The button was placed against the selection where it was.
            quoteSelection.dismiss();
            const distance =
              event.contentSize.height - event.size.height - event.offset.y;
            fromEnd.set(distance);
            props.onAtEnd?.(
              distance <= readThreshold && !props.detached && !locating,
            );
            viewport.set(event.size.height);
            const previousOffset = followOffset;
            followOffset = event.offset.y;
            if (distance <= followThreshold && !props.detached && !locating) {
              wantEnd = true;
              chasingEnd = false;
              recoverEnd = false;
            } else if (
              previousOffset !== undefined
                ? event.offset.y < previousOffset - 0.5
                : !chasingEnd && untracked(following)
            ) {
              stopFollowingEnd();
            } else if (wantEnd) {
              recoverEnd = true;
            }
            captureAnchor?.();
            rememberPosition(distance <= followThreshold);
            pageNearEdge(event.offset.y, distance);
            if (onWindows) glide.onScroll(event);
          }}
          onContentSizeChange={({ size }) => {
            const grew = size.height > lastContentHeight;
            lastContentHeight = size.height;
            if (!grew || !canFollowEnd()) return;
            if (!chasingEnd && !recoverEnd) return;
            if (!chasingEnd) recoverEnd = false;
            transcriptList?.scrollToEnd({
              animated: chasingEnd ? animateFollow(reduceMotion()) : false,
            });
          }}
          onScrollEnd={() => {
            if (!chasingEnd) return;
            chasingEnd = false;
            if (canFollowEnd() && untracked(fromEnd) > followThreshold) {
              recoverEnd = false;
              transcriptList?.scrollToEnd({ animated: false });
            }
          }}
          onViewableItemsChange={({ viewableItems }) => {
            firstVisibleId.set(viewableItems[0]?.item.id);
            props.onVisibleRows?.(
              new Set(viewableItems.map((token) => token.item.id)),
            );
          }}
          contentStyle={{
            paddingLeft: space[16],
            paddingRight: props.rail ? space[64] : space[16],
            // The header's slot stays, empty, with a gap after it: take that
            // gap back while there is nothing older to load.
            paddingTop: (phone() ? 16 : 12) - (props.hasOlder ? 0 : 12),
            paddingBottom: space[12],
            gap: space[12],
          }}
          header={() => (
            <If when={props.hasOlder}>
              <View style={{ alignItems: "center" }}>
                <View
                  role="button"
                  accessibilityLabel={uiText("loadEarlierMessages")}
                  accessibilityState={{ busy: props.paging }}
                  onPress={() => {
                    void pageOlder();
                  }}
                  hoverStyle={
                    props.paging ? undefined : { opacity: opacity.muted }
                  }
                  focusVisibleStyle={focusRing(c())}
                  style={{
                    ...row,
                    gap: space[8],
                    paddingVertical: space[4],
                    cursor: props.paging ? "default" : "pointer",
                  }}
                >
                  <If when={pagingShown()}>
                    <Spinner size={icon.sm} tone="muted" />
                  </If>
                  <Label variant="small" tone="muted">
                    {uiText("loadEarlierMessages")}
                  </Label>
                </View>
              </View>
            </If>
          )}
          footer={() => (
            <>
              <If when={!props.detached ? props.pendingTaskRun : undefined}>
                {(run) => (
                  <PendingTaskRunRow
                    run={run}
                    phone={phone()}
                    compact={props.compact}
                  />
                )}
              </If>
              <If when={props.detached}>
                <Button
                  label={uiText("loadNewerMessages")}
                  tone="ghost"
                  size={control.sm}
                  disabled={props.paging}
                  onPress={() => props.onPageNewer?.()}
                />
              </If>
            </>
          )}
          empty={() =>
            props.readOnly ? (
              <EmptyState
                size="page"
                status="empty"
                loading={null}
                error={null}
                empty={{
                  title: props.emptyTitle ?? uiText("noMessagesYet"),
                }}
              />
            ) : !props.captain && greetingOf() ? (
              <ChatGreeting
                agentId={greetingOf()!}
                globalLeader={props.globalLeader}
                directory={props.directory}
              />
            ) : (
              <EmptyState
                size="page"
                status="empty"
                loading={null}
                error={null}
                empty={
                  props.captain
                    ? {
                        title: uiText("noCaptainMessagesYet"),
                        description: uiText("noCaptainMessagesYetHint"),
                      }
                    : {
                        title: uiText("noMessagesYet"),
                        description: uiText("noMessagesYetHint"),
                      }
                }
              />
            )
          }
        >
          {(message) => {
            const row = (
              <If
                when={!isSystemNotice(message())}
                else={<SystemNotice item={message()} phone={phone()} />}
              >
                <Message
                  item={message()}
                  taskStartedAt={taskReplyStart(message(), props.taskRunStarts)}
                  onOpenFile={props.onOpenFile}
                  onOpenFileInCenter={props.onOpenFileInCenter}
                  onReadDraft={readDraft}
                  registerAction={registerAction}
                  additions={props.additions.get(message().id) ?? []}
                  inserts={props.processInserts?.get(message().id) ?? []}
                  progress={props.processProgress?.get(message().id) ?? []}
                  taskContext={taskContext()}
                  canInsert={
                    host.state().status === "open" &&
                    props.writable !== false &&
                    props.recipients.has(message().id)
                  }
                  onInsert={() => props.onInsert(message())}
                  inserting={props.insertingId === message().id}
                  onInsertClose={props.onInsertClose}
                  insertPanel={props.insertPanel}
                  sameFailureAsNext={sameFailures().has(message().id)}
                  delivery={props.deliveries?.get(message().id)}
                  phone={phone()}
                  compact={props.compact}
                  captain={props.captain}
                  readOnly={props.readOnly}
                  members={props.members}
                  onTask={props.onTask}
                  onPending={props.onPending}
                  onWidgetDraft={(text) =>
                    props.onWidgetDraft(message().conversationId, text)
                  }
                  onOpenArtifact={props.onOpenArtifact}
                  onSelectionChange={(event, reply) =>
                    !props.readOnly &&
                    props.writable !== false &&
                    quoteSelection.select(message(), event, reply)
                  }
                  onRetry={
                    props.readOnly ? undefined : props.retryFor?.(message())
                  }
                  onEdit={
                    !props.readOnly &&
                    props.onEditMessage &&
                    message().author === "user" &&
                    message().kind === "message"
                      ? () => props.onEditMessage?.(message())
                      : undefined
                  }
                  onMember={props.onMember}
                />
              </If>
            );
            return onWindows ? <View onWheel={glide.onWheel}>{row}</View> : row;
          }}
        </List>
        {/* The way back to the end (§12), once the end is more than a screen away: over the list's
            bottom right, clear of the rail when there is one. */}
        <If when={props.detached || farFromEnd()}>
          <View
            style={{
              position: "absolute",
              right: props.rail ? space[64] : space[16],
              bottom: space[12],
            }}
          >
            <Button
              label={uiText("backToLatest")}
              icon="down"
              iconOnly
              tone="plain"
              size={phone() ? control.touch : control.lg}
              tooltip={uiText("backToLatest")}
              onPress={() => {
                if (props.detached) {
                  clearTimeout(followTimer);
                  following.set(true);
                  wantEnd = true;
                  chasingEnd = false;
                  recoverEnd = false;
                  props.onLatest?.();
                  props.onAtEnd?.(true);
                  rememberPosition(true);
                  clearTimeout(latestTimer);
                  latestTimer = setTimeout(() => {
                    if (!disposed && wantEnd)
                      transcriptList?.scrollToEnd({ animated: false });
                  }, 0);
                } else jumpToEnd(animateFollow(reduceMotion()));
              }}
            />
          </View>
        </If>
        <QuoteSelectionOverlay controller={quoteSelection} />
        <If when={selected()}>
          {(message) => (
            <TaskDraftDetail
              message={message()}
              projectNames={props.projectNames}
              phone={phone()}
              onClose={closeDraft}
            />
          )}
        </If>
        <If when={props.rail && props.hasMessages}>
          <View
            style={{
              position: "absolute",
              top: space[8],
              right: space[8],
              flexDirection: "row",
              gap: space[2],
            }}
          >
            <Each of={["agent", "user"] as const}>
              {(author) => {
                const entries = () =>
                  rows()
                    .map((message, index) => ({ message, index }))
                    .filter((entry) => entry.message.author === author())
                    .slice(-12);
                return (
                  <View style={{ gap: space[2] }}>
                    <Each of={entries()} key={(entry) => entry.message.id}>
                      {(entry, index) => (
                        <Button
                          label={uiText(
                            author() === "user"
                              ? "timelineJumpPrompt"
                              : "timelineJumpReply",
                            { n: index() + 1 },
                          )}
                          size={control.sm}
                          iconOnly
                          selected={firstVisibleId() === entry().message.id}
                          icon={author() === "user" ? "chat" : "info"}
                          tone="ghost"
                          onPress={() => {
                            stopFollowingEnd();
                            transcriptList?.scrollToIndex({
                              index: entry().index,
                              viewPosition: 0,
                              animated: true,
                            });
                          }}
                        />
                      )}
                    </Each>
                  </View>
                );
              }}
            </Each>
          </View>
        </If>
      </View>
    </If>
  );
}

/**
 * Tail indicator for a task run that is `queued` or `starting` before its reply
 * row is persisted at `run_started`. Keeps pre-start messages above it and lets
 * the user interrupt the waiting run directly.
 */
function PendingTaskRunRow(props: {
  run: () => PendingTaskRun;
  phone: boolean;
  compact?: boolean;
}) {
  const host = useHost();
  const c = colors();
  const open = signal(true);
  const stopping = signal(false);
  let previousRunId: string | undefined;
  effect(() => {
    const id = props.run().runId;
    if (id !== previousRunId) {
      open.set(true);
      stopping.set(false);
      previousRunId = id;
    }
  });
  const name = () => host.agent(props.run().agentId)?.name ?? uiText("agent");
  const color = () =>
    faceColor(
      host.agent(props.run().agentId)?.avatarSeed ?? props.run().agentId,
      c().canvas,
    );
  const status = () =>
    props.run().status === "starting" ? uiText("starting") : uiText("queued");
  const supportsInterrupt = () =>
    host.state().ops.length === 0 || host.can("tasks.interrupt");
  const canStop = () => host.state().status === "open" && supportsInterrupt();
  function stopRun() {
    if (stopping() || !canStop()) return;
    const { taskId, runId } = props.run();
    stopping.set(true);
    void host
      .action(() => host.call("tasks", "interrupt", { taskId, runId }))
      .then((result) => {
        if (result === undefined) stopping.set(false);
      });
  }
  return (
    <View
      testID="pending-task-run"
      style={{
        alignSelf: "stretch",
        gap: space[8],
        paddingVertical: props.phone ? 0 : space[16],
        paddingHorizontal: props.phone || props.compact ? 0 : space[16],
      }}
    >
      <View
        testID="reply-meta"
        style={{ ...row, minHeight: control.md, gap: space[8] }}
      >
        <SenderIdentity
          agentId={props.run().agentId}
          name={name}
          role={() => "executor"}
          color={color}
        />
        <Label variant="caption" tone="muted" lines={1}>
          {messageTime(props.run().createdAt, props.phone)}
        </Label>
      </View>
      <ReasoningPanel
        steps={() => []}
        open={open}
        onOpenChange={open.set}
        live={() => true}
        status={status}
        stopBusy={stopping}
        stopDisabled={() => stopping() || !canStop()}
        onStop={supportsInterrupt() ? stopRun : undefined}
      />
    </View>
  );
}

/**
 * An empty chat before anything is said: the agent's face and who the chat is with. There is no
 * opener to suggest — an agent has no conversation-starter field.
 */
export function ChatGreeting(props: {
  globalLeader?: boolean;
  agentId: string;
  directory?: string | undefined;
}) {
  const host = useHost();
  const name = () =>
    props.globalLeader && host.can("agents.resolveRuntime")
      ? uiText("leader")
      : (host.agentDisplay(props.agentId)?.name ?? uiText("agent"));
  return (
    <View
      style={{
        alignItems: "center",
        justifyContent: "center",
        gap: space[12],
        paddingVertical: space[48],
        paddingHorizontal: space[24],
      }}
    >
      <AgentFace id={props.agentId} size={avatar.xl} />
      <Label
        variant="subtitle"
        weight={weight.strong}
        style={{ textAlign: "center" }}
      >
        {uiText("chatWithAgent", { name: name() })}
      </Label>
      <If when={props.globalLeader}>
        <Label variant="small" tone="muted" style={{ textAlign: "center" }}>
          {uiText("globalLeaderGreeting")}
        </Label>
      </If>
      <If when={props.directory}>
        <View style={{ ...row, gap: space[4], maxWidth: "100%" }}>
          <Icon name="folder" size={icon.md} tone="muted" />
          <Label
            variant="small"
            tone="muted"
            lines={2}
            style={{ flexShrink: 1, minWidth: 0 }}
          >
            {props.directory}
          </Label>
        </View>
      </If>
    </View>
  );
}

// Failures of the host or of the member's environment, which fail everything
// waiting at once.
const environmentFailures = new Set(["restart", "unavailable"]);

/** Failed replies whose next reply, from the same member, failed the same
 * environment way: those say "for the reason below" instead of repeating it. */
function sameFailureAsNext(rows: MessageView[]) {
  const replies = rows.filter(
    (message) => message.author === "agent" && message.kind === "message",
  );
  const ids = new Set<string>();
  replies.forEach((message, index) => {
    const next = replies[index + 1];
    const code = String(message.data.code ?? "");
    if (
      message.status === "failed" &&
      environmentFailures.has(code) &&
      next?.agentId === message.agentId &&
      next.status === "failed" &&
      next.data.code === code
    )
      ids.add(message.id);
  });
  return ids;
}
