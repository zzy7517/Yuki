import { leaderDisplay } from "../../services/leader";
import { sameFailureAsNext } from "./reply-failure";
import {
  Button,
  colors,
  focusRing,
  grow,
  Icon,
  Label,
  Screen,
  row,
  fadeIn,
  hoverFade,
  motion,
  passing,
  StatusDot,
  avatar,
  border,
  shadow,
  control,
  icon,
  opacity,
  radius,
  space,
  weight,
} from "../../ui";
import { floatingGlass, floatingHover } from "../../ui/glass";
import {
  type GlobalLeaderView,
  type MemberView,
  type MessageView,
  isCaptainOutcome,
  taskMessageMeta,
} from "@yuki/client-contracts";
import {
  type JSX,
  type KeyEvent,
  type ListRef,
  type ViewRef,
  cleanup,
  computed,
  effect,
  keymap,
  List,
  reduceMotion,
  signal,
  untracked,
  View,
} from "nsh";
import type { PendingTaskRun } from "../tasks/task-detail-state";
import type { ReadingPosition } from "../../services/chat-cache";
import type { DeliveryActions } from "./composer-delivery";
import type { TaskRoleContext } from "./task-role";
import type { OpenReference } from "./workspace-links";
import type { OpenArtifactInput } from "../../services/artifacts";

import { useFocusArea } from "../../app/focus-areas";
import { MessagesSkeleton } from "../../components";
import { AgentFace } from "../../components/agent-face";
import { EmptyState } from "../../components/empty-state";
import { faceColor } from "../../components/face-color";

import { settled, shownWhile } from "../../ui/pending";
import { animateFollow, onWindows, wheelScroll } from "../../ui/scroll-follow";
import { Spinner } from "../../ui/spinner";

import { uiText } from "../../i18n";
import { useHost } from "../../services/host";
import { hostIdentity } from "../../services/host-storage-key";
import { rowFocus } from "../../services/inbox-trail";
import { useLoadState } from "../../services/load-status";
import { chatViewScope, setChatScrollMemory } from "./chat-view-memory";
import { taskReplyStart } from "./insert-message";
import type { createConversationOutline } from "./conversation-outline";
import { chatGutter } from "../tasks/reading-column";
import { Message } from "./message";
import { SenderIdentity } from "./message/sender";
import { messageTime } from "./message-time";
import { questionRowIndex } from "./question-row";
import { createQuoteSelection, QuoteSelectionOverlay } from "./quote-selection";
import { ReasoningPanel } from "./reasoning-panel";
import {
  BOTTOM_SLACK_PX,
  createStickToBottom,
  TAP_FOLD_WINDOW_MS,
  type ScrollAction,
} from "./stick-to-bottom";
import { isSystemNotice, SystemNotice } from "./system-notice";
import { TaskDraftDetail } from "./task-draft-detail";
import { isCodeEditorFocused } from "../../ui/behaviors/code-editor-scope";
import { overlayShowing } from "../../ui/behaviors/dismissable";
import { shortcuts } from "../../ui/behaviors/shortcuts";
import {
  preserveActiveHitIndex,
  searchTimelineRows,
  stepSearchIndex,
  TimelineSearchHighlight,
  type TimelineSearchHit,
} from "./timeline-search";
import { TimelineSearchBar } from "./timeline-search-bar";
import {
  computeNearViewportIds,
  TimelineRowVisibility,
} from "./timeline-visibility";

const VIEWABILITY_FALLBACK_MS = 250;

const SCROLL_KEYS = new Set([
  "ArrowUp",
  "ArrowDown",
  "PageUp",
  "PageDown",
  "Home",
  "End",
]);

/** Keep native prepend anchoring without enabling competing native bottom-autoscroll. */
const ANCHOR_PREPENDS = {} as const;
const EMPTY_MESSAGES: MessageView[] = [];
const EMPTY_MEMBERS: MemberView[] = [];

function sameStringArray(a: readonly string[], b: readonly string[]): boolean {
  if (a === b) {
    return true;
  }
  if (a.length !== b.length) {
    return false;
  }
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) {
      return false;
    }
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

function sameNullableStringSet(
  a: ReadonlySet<string> | null,
  b: ReadonlySet<string> | null,
): boolean {
  if (a === b) {
    return true;
  }
  if (a === null || b === null) {
    return false;
  }
  return sameStringSet(a, b);
}

function sameTaskContext(
  a: TaskRoleContext | undefined,
  b: TaskRoleContext | undefined,
): boolean {
  if (a === b) {
    return true;
  }
  if (a === undefined || b === undefined) {
    return false;
  }
  return (
    a.isTask === b.isTask &&
    a.executorId === b.executorId &&
    sameStringArray(a.leaderIds ?? [], b.leaderIds ?? [])
  );
}

/** Snapshots contain just rows. Live transcripts also carry the index built by indexInserts. */
interface TimelineMessages {
  rows: MessageView[];
  additions?: Map<string, MessageView[]>;
  /** Inserts and progress drawn between the reply's processes. */
  processInserts?: Map<string, MessageView[]>;
  processProgress?: Map<string, MessageView[]>;
  /** Id of the visible row holding a folded insert or progress note. */
  foldedTo?: Map<string, string>;
  recipients?: Map<string, string[]>;
}

interface TimelineHistory {
  hasOlder: () => boolean | undefined;
  paging: () => boolean;
  pageOlder: () => Promise<void>;
  /** Live chats can reopen around a saved row. Review timelines only load older messages. */
  navigation?: {
    detached: () => boolean;
    pageNewer: () => void;
    latest: () => void;
    locate: (id: string) => Promise<void>;
    restore: () => ReadingPosition | undefined;
    restored: () => void;
  };
}

interface TimelineView {
  title: string;
  messages: TimelineMessages;
  /** The host state target that supplies this timeline. */
  target: string;
  loaded: boolean;
  phone: boolean;
  outline?: ReturnType<typeof createConversationOutline>;
  live?: boolean;
  history?: TimelineHistory;
  onOpenFile?: OpenReference;
  onOpenFileInCenter?: OpenReference;
}

interface ChatOptions {
  globalLeader?: boolean;
  directory?: string;
  /** The group's projects in binding order, for the draft confirmation form. */
  projectNames?: string[];
  accessible: boolean;
  onAccessLost: () => void;
  onReadDraft?: () => void;
  taskRunStarts?: ReadonlyMap<string, number>;
  /** An open queued/starting task run shown at the tail until its real reply row opens. */
  pendingTaskRun?: PendingTaskRun | undefined;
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
  members: MemberView[];
  noCachedMessages: boolean;
  /** Captain's own conversation: its replies need no name row. */
  captain?: boolean;
  /** A regular chat can temporarily lose write access. */
  writable?: boolean;
  insert?: {
    open: (message: MessageView) => void;
    messageId?: string;
    close: () => void;
    panel: () => JSX.Element;
  };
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
  /** Whether this timeline owns the `Cmd/Ctrl+F` in-conversation find shortcut. */
  searchActive?: boolean;
}

type ReadOnlyTimeline = {
  readOnly: true;
  emptyTitle?: string;
} & { [K in keyof ChatOptions]?: never };

type ChatTimeline = ChatOptions & { readOnly?: false };

export function ConversationTimeline(
  props: TimelineView & (ReadOnlyTimeline | ChatTimeline),
): JSX.Element {
  const host = useHost();
  const load = useLoadState({
    targets: () => [props.target],
    ready: () => props.loaded,
  });
  const c = colors();
  let transcriptList: ListRef | undefined;
  const firstVisibleId = signal<string>();
  const visibleRowIds = signal<ReadonlySet<string> | undefined>();
  const viewabilityFallback = signal(false);
  let viewabilityTimer: ReturnType<typeof setTimeout> | undefined;
  const armViewabilityFallback = (): void => {
    clearTimeout(viewabilityTimer);
    viewabilityFallback.set(false);
    viewabilityTimer = setTimeout(() => {
      viewabilityTimer = undefined;
      if (untracked(visibleRowIds) === undefined) {
        viewabilityFallback.set(true);
      }
    }, VIEWABILITY_FALLBACK_MS);
  };
  armViewabilityFallback();
  cleanup(() => {
    clearTimeout(viewabilityTimer);
  });
  const phone = (): boolean => props.phone;
  const accessible = (): boolean =>
    (props.readOnly ?? false) || props.accessible;
  const writable = (): boolean =>
    props.readOnly !== true && props.writable !== false;
  const paging = (): boolean => props.history?.paging() ?? false;
  const hasOlder = (): boolean => props.history?.hasOlder() ?? false;
  const navigation = () => props.history?.navigation;
  const detached = (): boolean => navigation()?.detached() ?? false;
  const restore = (): ReadingPosition | undefined => navigation()?.restore();
  /**
   * Who an empty chat is with: the agent the host says answers (`answering`: the Leader, or a
   * free chat's agent), else (an older host) the one member of a chat of one.
   */
  const greetingOf = (): string | undefined =>
    props.answering !== undefined
      ? props.answering
      : props.members?.length === 1
        ? props.members[0]?.agentId
        : undefined;
  // Single-source Stick-to-Bottom state machine: edge-triggered signals only update when
  // boolean state crosses a boundary, never on every scrolled pixel.
  const sticking = signal(!untracked(restore));
  const layout = Screen();
  const contentBelow = signal(false);
  const farFromEnd = signal(false);
  const unseenActivity = signal(false);
  const locatingSignal = signal<string | undefined>();
  const tapHolding = signal(false);
  let tapHoldTimer: ReturnType<typeof setTimeout> | undefined;
  let locating: string | undefined;
  cleanup(() => {
    clearTimeout(tapHoldTimer);
  });
  const clearTapHold = (): void => {
    clearTimeout(tapHoldTimer);
    tapHoldTimer = undefined;
    tapHolding.set(false);
  };
  const holdTapFollow = (): void => {
    scroller.markTapInTimeline();
    tapHolding.set(true);
    clearTimeout(tapHoldTimer);
    tapHoldTimer = setTimeout(() => {
      tapHolding.set(false);
    }, TAP_FOLD_WINDOW_MS);
  };
  const scroller = createStickToBottom({
    initialSticking: untracked(sticking),
    callbacks: {
      onStickingChange: (next) => {
        sticking.set(next);
        if (next) {
          unseenActivity.set(false);
        }
      },
      onNearEndChange: (near) => props.onAtEnd?.(near),
      onFarFromEndChange: (far) => {
        farFromEnd.set(far);
      },
    },
  });
  // Read the same measurements as follow, without moving the list. The empty footer
  // leaves one list gap and bottom padding below the final message.
  const listGap = space[12];
  const bottomPadding = space[12];
  const measureTail = (): void => {
    const { distanceFromEnd, viewportHeight, contentHeight } =
      scroller.snapshot();
    const emptyTail =
      bottomPadding + (detached() || props.pendingTaskRun ? 0 : listGap);
    const below =
      viewportHeight > 0 &&
      contentHeight > viewportHeight &&
      distanceFromEnd > emptyTail + BOTTOM_SLACK_PX;
    contentBelow.set(below);
  };
  const runScrollAction = (action: ScrollAction): void => {
    if (action.type !== "scrollToEnd") {
      return;
    }
    transcriptList?.scrollToEnd({ animated: action.animated });
  };
  const stopFollowingEnd = (): void => {
    scroller.detachForNavigation();
  };
  const jumpToEnd = (animated: boolean): void => {
    clearTapHold();
    const smooth =
      animated && scroller.snapshot().distanceFromEnd > BOTTOM_SLACK_PX;
    runScrollAction(
      scroller.requestStickToBottom({ animated: smooth, expectLayout: false }),
    );
  };
  let shownSending: string | undefined;
  effect(() => {
    const id = props.sendingId;
    if (id === undefined || id === "" || id === shownSending) {
      return;
    }
    shownSending = id;
    clearTapHold();
    // Sending cancels any in-flight saved-anchor restore so it cannot suppress or hijack scroll.
    locating = undefined;
    locatingSignal.set(undefined);
    if (untracked(restore)) {
      navigation()?.restored();
    }
    scroller.setSuppressed(false);
    const deferToLayout = untracked(detached);
    const smooth =
      !deferToLayout &&
      animateFollow(reduceMotion()) &&
      scroller.snapshot().distanceFromEnd > BOTTOM_SLACK_PX;
    // Arm the state machine before `tailSignature` reacts so sending while scrolled up
    // never flashes the "Back to the latest" pill and always settles at the new bottom.
    runScrollAction(
      scroller.requestStickToBottom({ animated: smooth, deferToLayout }),
    );
  });
  const rows = computed(() =>
    props.messages.rows.filter((message) => !isCaptainOutcome(message)),
  );
  // Track tail message mutations while detached from bottom so the pill surfaces on new output
  // without reacting to older rows prepended at index 0.
  const tailSignature = computed(() => {
    const list = rows();
    const last = list.at(-1);
    const pending = props.pendingTaskRun?.runId ?? "";
    if (!last) {
      return `empty:${pending}`;
    }
    const textLen = (last.text ?? "").length;
    const thinkingLen = (last.thinking ?? "").length;
    return `${last.id}:${last.revision}:${textLen}:${thinkingLen}:${last.status}:${pending}`;
  });
  let seenTail = untracked(tailSignature);
  effect(() => {
    const nextTail = tailSignature();
    if (sticking() || (locatingSignal() ?? "") !== "" || restore()) {
      seenTail = nextTail;
      if (untracked(unseenActivity)) {
        unseenActivity.set(false);
      }
      return;
    }
    if (nextTail !== seenTail) {
      const wasEmpty = seenTail.startsWith("empty:");
      seenTail = nextTail;
      if (!wasEmpty) {
        unseenActivity.set(true);
      }
    }
  });
  effect(() => {
    scroller.setDetached(detached());
  });
  const sameFailures = computed(() => sameFailureAsNext(rows()), {
    equals: sameStringSet,
  });
  const taskContext = computed(
    (): TaskRoleContext | undefined => {
      if (props.readOnly === true) {
        return undefined;
      }
      if (props.taskContext !== undefined) {
        return props.taskContext;
      }
      const taskReply = rows().find((message) => {
        const meta = taskMessageMeta(message.data);
        return meta.taskRunId !== null || meta.taskRole !== null;
      });
      if (!taskReply) {
        return undefined;
      }
      const globalLeader = host.section<GlobalLeaderView | null>(
        "conversations",
        "globalLeader",
      );
      const leaderIds = [globalLeader?.agentId].filter(
        (id): id is string => typeof id === "string" && id.length > 0,
      );
      return {
        isTask: true,
        executorId: props.members.at(0)?.agentId ?? taskReply.agentId ?? null,
        leaderIds: [...new Set(leaderIds)],
      };
    },
    { equals: sameTaskContext },
  );
  // The owning conversation is keyed by id. Always read the current row. Once it is a task card
  // (confirmed here, whose row update may come before the reply, or in another window) the form
  // has nothing left to confirm and closes; the card itself is the way to the task.
  const reading = signal<string>();
  const selected = (): MessageView | undefined => {
    const id = reading();
    return id !== undefined && id !== "" && accessible()
      ? rows().find((entry) => entry.id === id && entry.kind === "task_draft")
      : undefined;
  };
  const actions = new Map<string, () => void>();
  // The reply text the reader selected, and where: a Quote button floats above it.
  const quoteSelection =
    props.readOnly === true
      ? undefined
      : createQuoteSelection({ phone, onQuote: props.onQuote });
  cleanup(() => quoteSelection?.dispose());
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
  let timelineFocus: ViewRef | undefined;
  let pendingFocus: string | undefined;
  let top: { id: string; offset: number } | undefined;
  let focusTimer: ReturnType<typeof setTimeout>;
  cleanup(() => {
    clearTimeout(focusTimer);
  });
  // F6 moves the keyboard here (DESIGN §12): the region takes the focus, and with
  // it any focus inside a message row counts as the timeline holding focus.
  const holdsFocus = signal(false);
  useFocusArea({
    id: "timeline",
    focus: () => timelineFocus?.focus(),
    focused: () => holdsFocus(),
  });

  function readDraft(message: MessageView): void {
    pendingFocus = undefined;
    clearTimeout(focusTimer);
    top = undefined;
    const currentRows = rows();
    void transcriptList?.measureScrollPosition().then((position) => {
      if (!position) {
        return;
      }
      const id =
        position.index < 0 ? undefined : currentRows.at(position.index)?.id;
      if (id !== undefined && id !== "" && reading() === message.id) {
        top = { id, offset: position.offset };
      }
    });
    props.onReadDraft?.();
    reading.set(message.id);
  }
  function closeDraft(): void {
    const draft = reading();
    if (draft === undefined || draft === "") {
      return;
    }
    // The row, whether still a draft or by now the task's card: focus goes back to its action.
    const current = rows().find((entry) => entry.id === draft);
    reading.set(undefined);
    if (top) {
      const { id, offset } = top;
      const index = rows().findIndex((entry) => entry.id === id);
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
      const index = rows().findIndex((entry) => entry.id === current.id);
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
    if ((reading() ?? "") === "") {
      return;
    }
    if (props.readOnly !== true && !props.accessible) {
      reading.set(undefined);
      props.onAccessLost();
    } else if (!selected()) {
      closeDraft();
    }
  });
  const loaded = settled(() => props.loaded);
  props.outline?.connect({
    rows: () =>
      loaded() && accessible() && props.noCachedMessages !== true ? rows() : [],
    reading: () => (sticking() && !detached() ? undefined : firstVisibleId()),
    jump: (id) => {
      const index = rows().findIndex((entry) => entry.id === id);
      if (index === -1 || !transcriptList) {
        return;
      }
      clearTapHold();
      stopFollowingEnd();
      transcriptList.scrollToIndex({
        index,
        viewPosition: 0,
        viewOffset: listGap,
        animated: animateFollow(reduceMotion()),
      });
    },
  });
  const chatId = (): string | undefined =>
    props.target.startsWith("conversations.")
      ? props.target.slice("conversations.".length)
      : undefined;
  let disposed = false;
  let lastOffset: number | undefined;
  let measurement = 0;
  let measureTimer: ReturnType<typeof setTimeout> | undefined;
  cleanup(() => {
    disposed = true;
    clearTimeout(measureTimer);
    measurement++;
  });
  effect(() => {
    scroller.setSuppressed(
      Boolean(
        (locatingSignal() ?? "") ||
          restore() ||
          rowFocus()?.conversationId === chatId(),
      ),
    );
  });
  const searchOpen = signal(false);
  const searchQuery = signal("");
  const searchHitIndex = signal(-1);
  const searchFocusSignal = signal(0);
  const searchResults = computed<ReturnType<typeof searchTimelineRows>>(() => {
    if (!searchOpen()) {
      return { query: "", hits: [] };
    }
    return searchTimelineRows(rows(), searchQuery(), props.messages);
  });
  const activeSearchHit = computed((): TimelineSearchHit | undefined => {
    const idx = searchHitIndex();
    const hits = searchResults().hits;
    return idx >= 0 && idx < hits.length ? hits[idx] : undefined;
  });
  let lastSearchHit:
    | Pick<TimelineSearchHit, "messageId" | "occurrenceInRow">
    | undefined;
  let lastSearchQuery = "";
  function scrollToSearchHit(hit: TimelineSearchHit | undefined): void {
    if (!hit) {
      return;
    }
    stopFollowingEnd();
    transcriptList?.scrollToIndex({
      index: hit.rowIndex,
      viewPosition: 0.35,
      animated: !reduceMotion(),
    });
  }
  effect(() => {
    if (!searchOpen()) {
      lastSearchHit = undefined;
      lastSearchQuery = "";
      return;
    }
    const result = searchResults();
    const queryChanged = result.query !== lastSearchQuery;
    lastSearchQuery = result.query;
    const nextIdx = queryChanged
      ? result.hits.length > 0
        ? 0
        : -1
      : preserveActiveHitIndex(result.hits, lastSearchHit);
    untracked(() => {
      searchHitIndex.set(nextIdx);
      const hit = nextIdx >= 0 ? result.hits[nextIdx] : undefined;
      lastSearchHit = hit
        ? { messageId: hit.messageId, occurrenceInRow: hit.occurrenceInRow }
        : undefined;
      if (queryChanged && hit) {
        scrollToSearchHit(hit);
      }
    });
  });
  function stepSearch(delta: 1 | -1): void {
    const hits = searchResults().hits;
    const nextIdx = stepSearchIndex(searchHitIndex(), hits.length, delta);
    searchHitIndex.set(nextIdx);
    const hit = nextIdx >= 0 ? hits[nextIdx] : undefined;
    lastSearchHit = hit
      ? { messageId: hit.messageId, occurrenceInRow: hit.occurrenceInRow }
      : undefined;
    scrollToSearchHit(hit);
  }
  function closeSearch(): void {
    searchOpen.set(false);
    searchQuery.set("");
    searchHitIndex.set(-1);
    lastSearchHit = undefined;
    lastSearchQuery = "";
    timelineFocus?.focus();
  }
  effect(() => {
    if (props.searchActive === false) {
      if (untracked(searchOpen)) {
        searchOpen.set(false);
        searchQuery.set("");
        searchHitIndex.set(-1);
        lastSearchHit = undefined;
        lastSearchQuery = "";
      }
      return;
    }
    if (isCodeEditorFocused()) {
      return;
    }
    return keymap.bind(
      shortcuts.find,
      () => {
        if (overlayShowing() && !searchOpen()) {
          return;
        }
        if (isCodeEditorFocused()) {
          return;
        }
        if (!searchOpen()) {
          searchOpen.set(true);
        }
        searchFocusSignal.update((count) => count + 1);
      },
      { when: "always" },
    );
  });

  let observedTarget = untracked(() => props.target);
  effect(() => {
    const next = props.target;
    if (next === observedTarget) {
      return;
    }
    observedTarget = next;
    shownSending = undefined;
    firstVisibleId.set(undefined);
    visibleRowIds.set(undefined);
    armViewabilityFallback();
    searchOpen.set(false);
    searchQuery.set("");
    searchHitIndex.set(-1);
    lastSearchHit = undefined;
    lastSearchQuery = "";
    clearTapHold();
    locating = undefined;
    locatingSignal.set(undefined);
    unseenActivity.set(false);
    seenTail = untracked(tailSignature);
    scroller.reset(!untracked(restore));
    contentBelow.set(false);
  });
  // A saved position may be outside the live window. Fetch just the page around the row.
  // An explicit inbox jump wins over the place where the conversation was left.
  effect(() => {
    const focus = rowFocus();
    const jump = focus && focus.conversationId === chatId() ? focus : undefined;
    const position = restore();
    const id = jump?.messageId ?? position?.id;
    if (
      id === undefined ||
      id === "" ||
      locating === id ||
      !loaded() ||
      props.live === false
    ) {
      return;
    }
    const target = props.target;
    locating = id;
    locatingSignal.set(id);
    untracked(async () => {
      const resolveRowId = (targetId: string): string =>
        props.messages.foldedTo?.get(targetId) ?? targetId;
      if (!rows().some((entry) => entry.id === resolveRowId(id))) {
        await navigation()?.locate(id);
      }
      queueMicrotask(() => {
        if (disposed || target !== props.target || locating !== id) {
          return;
        }
        locating = undefined;
        locatingSignal.set(undefined);
        const resolved = resolveRowId(id);
        const index = rows().findIndex((entry) => entry.id === resolved);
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
          scroller.reset(true);
          const chat = chatId();
          if (chat !== undefined && chat !== "") {
            setChatScrollMemory(
              chatViewScope(hostIdentity(host.address()), chat),
              { atEnd: true },
            );
            host.chatCache()?.rememberPosition(chat, undefined);
          }
        }
        navigation()?.restored();
        if (jump && rowFocus() === jump) {
          rowFocus.set(null);
        }
      });
    });
  });

  function captureAndStorePosition(id: string, turn: number): void {
    const cache = host.chatCache();
    const scope = chatViewScope(hostIdentity(host.address()), id);
    const currentRows = rows();
    void transcriptList?.measureScrollPosition().then((position) => {
      if (!position || turn !== measurement || disposed) {
        return;
      }
      const topRow =
        position.index < 0 ? undefined : currentRows.at(position.index);
      if (!topRow) {
        return;
      }
      setChatScrollMemory(scope, {
        atEnd: false,
        anchorId: topRow.id,
        offset: position.offset,
      });
      cache?.rememberPosition(id, { id: topRow.id, offset: position.offset });
    });
  }

  function rememberPosition(atEnd: boolean): void {
    if (props.readOnly === true) {
      return;
    }
    const id = chatId();
    const cache = host.chatCache();
    if (
      id === undefined ||
      id === "" ||
      props.live !== true ||
      (locating !== undefined && locating !== "") ||
      restore()
    ) {
      return;
    }
    const scope = chatViewScope(hostIdentity(host.address()), id);
    clearTimeout(measureTimer);
    const turn = ++measurement;
    if (atEnd && !detached()) {
      setChatScrollMemory(scope, { atEnd: true });
      if (cache?.read(id)?.position) {
        cache.rememberPosition(id);
      }
      return;
    }
    // Measure once scrolling settles, not on every native scroll event.
    measureTimer = setTimeout(() => {
      captureAndStorePosition(id, turn);
    }, 80);
  }

  // At scroll offset zero the virtual list can pin the header instead of the first
  // message. Measure the visible row before mutating `rows` (and keep updating while
  // the request is in flight only when `rows` has not shifted underneath the async
  // measurement), so a fast response never indexes a pre-prepend snapshot with a
  // post-prepend scroll position.
  let captureAnchor: (() => void) | undefined;
  async function pageOlder(): Promise<void> {
    if (paging() || captureAnchor) {
      return;
    }
    stopFollowingEnd();
    let latest: ReadingPosition | undefined;
    const capture = async (): Promise<void> => {
      const before = rows();
      const place = await transcriptList?.measureScrollPosition();
      if (!place || rows() !== before) {
        return;
      }
      const id = before[place.index]?.id;
      if (id) {
        latest = { id, offset: place.offset };
      }
    };
    let inFlight: Promise<void> = capture();
    captureAnchor = (): void => {
      inFlight = capture();
    };
    try {
      await inFlight;
      await props.history?.pageOlder();
      await inFlight;
    } finally {
      captureAnchor = undefined;
    }
    const place = latest;
    if (!place || disposed || (locating !== undefined && locating !== "")) {
      return;
    }
    const index = rows().findIndex((entry) => entry.id === place.id);
    if (index === -1) {
      return;
    }
    transcriptList?.scrollToIndex({
      index,
      viewOffset: -place.offset,
      animated: false,
    });
  }

  function pageNearEdge(offset: number, distance: number): void {
    const previous = lastOffset;
    lastOffset = offset;
    if (
      previous === undefined ||
      (locating !== undefined && locating !== "") ||
      paging() ||
      restore() ||
      props.live !== true
    ) {
      return;
    }
    const threshold = Math.min(300, scroller.snapshot().viewportHeight / 2);
    if (hasOlder() && offset <= threshold && offset < previous) {
      void pageOlder();
    } else if (detached() && distance <= threshold && offset > previous) {
      navigation()?.pageNewer();
    }
  }
  function registerAction(id: string, focus: () => void) {
    actions.set(id, focus);
    if (pendingFocus === id) {
      pendingFocus = undefined;
      focusTimer = setTimeout(focus, 0);
    }
    return (): void => {
      if (actions.get(id) === focus) {
        actions.delete(id);
      }
    };
  }
  const pagingShown = shownWhile(paging);
  const showBackToBottom = (): boolean =>
    detached() || farFromEnd() || (!sticking() && unseenActivity());
  const pillMotion = passing();
  let wasPillShown = false;
  effect(() => {
    const shown = showBackToBottom();
    if (shown && !wasPillShown) {
      void pillMotion.play(fadeIn("below", motion.badge));
    }
    wasPillShown = shown;
  });
  const rowIds = computed((): string[] => rows().map((entry) => entry.id), {
    equals: sameStringArray,
  });
  const nearViewportIds = computed(
    () => {
      const focus = rowFocus();
      const jumpId =
        focus && focus.conversationId === chatId()
          ? focus.messageId
          : undefined;
      const rawAnchor = jumpId ?? restore()?.id;
      const anchorId =
        rawAnchor !== undefined && rawAnchor !== ""
          ? (props.messages.foldedTo?.get(rawAnchor) ?? rawAnchor)
          : undefined;
      return computeNearViewportIds({
        rowIds: rowIds(),
        visibleIds: visibleRowIds(),
        fallbackAll: viewabilityFallback(),
        anchorId,
      });
    },
    { equals: sameNullableStringSet },
  );
  const isNearViewport = (messageId: string): boolean => {
    const near = nearViewportIds();
    return near === null || near.has(messageId);
  };
  function loadError(): Parameters<typeof EmptyState>[0]["error"] {
    if (props.noCachedMessages !== true && load.failure() === "missing") {
      return {
        title: uiText("conversationCannotOpen"),
        description: uiText("conversationCannotOpenHint"),
        actions: props.onAccessLost
          ? [
              {
                label: uiText("back"),
                icon: "arrowLeft",
                onPress: props.onAccessLost,
              },
            ]
          : undefined,
      };
    }
    const offline =
      props.noCachedMessages === true || load.failure() === "offline";
    return {
      title: uiText(
        offline ? "lostTheConnectionToTheHost" : "conversationDidNotLoad",
      ),
      description: offline ? uiText("agentsKeepRunningOnTheHost") : load.why(),
      retry: load.retry,
      retrying: load.retrying(),
    };
  }
  function handleKeyDown(event: KeyEvent): void {
    if (!SCROLL_KEYS.has(event.key)) {
      holdTapFollow();
    }
  }
  return (
    <If
      when={loaded() && props.noCachedMessages !== true}
      else={
        <EmptyState
          size="page"
          status={props.noCachedMessages === true ? "error" : load.shown()}
          loading={
            <MessagesSkeleton
              label={uiText("loadingConversation")}
              style={{ ...grow, overflow: "hidden" }}
            />
          }
          error={loadError()}
          empty={{ title: uiText("noMessagesYet") }}
        />
      }
    >
      <TimelineRowVisibility.Provider value={{ isNearViewport }}>
        <TimelineSearchHighlight.Provider
          value={{
            query: () => (searchOpen() ? searchQuery() : ""),
            activeMessageId: () => activeSearchHit()?.messageId,
          }}
        >
          <View
            role="region"
            focusable
            accessibilityLabel={props.title}
            ref={(node) => {
              timelineFocus = node;
            }}
            onFocusIn={() => {
              holdsFocus.set(true);
            }}
            onFocusOut={() => {
              holdsFocus.set(false);
            }}
            onTouchStartCapture={holdTapFollow}
            onTouchEndCapture={holdTapFollow}
            onKeyDown={handleKeyDown}
            style={{ ...grow, position: "relative" }}
          >
            <If when={searchOpen()}>
              <TimelineSearchBar
                phone={phone()}
                query={searchQuery()}
                activeIndex={searchHitIndex()}
                total={searchResults().hits.length}
                focusSignal={searchFocusSignal()}
                onChange={(value) => {
                  searchQuery.set(value);
                }}
                onNext={() => {
                  stepSearch(1);
                }}
                onPrev={() => {
                  stepSearch(-1);
                }}
                onClose={closeSearch}
              />
            </If>
            <List
              style={grow}
              ref={(node) => {
                transcriptList = node;
              }}
              each={rows()}
              keyExtractor={(message) => message.id}
              initialScrollAtEnd
              maintainVisibleContentPosition={
                tapHolding()
                  ? undefined
                  : sticking()
                    ? { autoscrollToBottomThreshold: BOTTOM_SLACK_PX }
                    : ANCHOR_PREPENDS
              }
              // design-value: a virtual list's first guess at a row's height, not a drawn size
              estimatedItemSize={134}
              scrollEventThrottle={onWindows ? 16 : undefined}
              onLayout={({ bounds }) => {
                runScrollAction(scroller.onLayout(bounds.size.height));
                measureTail();
              }}
              onScroll={(event) => {
                // The button was placed against the selection where it was.
                quoteSelection?.dismiss();
                const { distance } = scroller.onScroll({
                  scrollTop: event.offset.y,
                  contentHeight: event.contentSize.height,
                  viewportHeight: event.size.height,
                });
                measureTail();
                captureAnchor?.();
                rememberPosition(distance <= BOTTOM_SLACK_PX);
                pageNearEdge(event.offset.y, distance);
                if (onWindows) {
                  glide.onScroll(event);
                }
              }}
              onContentSizeChange={({ size }) => {
                runScrollAction(scroller.onContentSizeChange(size.height));
                measureTail();
              }}
              onScrollEnd={() => {
                runScrollAction(scroller.onScrollEnd());
              }}
              onViewableItemsChange={({ viewableItems }) => {
                clearTimeout(viewabilityTimer);
                viewabilityTimer = undefined;
                firstVisibleId.set(viewableItems[0]?.item.id);
                const nextVisible = new Set(
                  viewableItems.map((token) => token.item.id),
                );
                visibleRowIds.set(nextVisible);
                props.onVisibleRows?.(nextVisible);
              }}
              contentStyle={{
                paddingHorizontal: chatGutter,
                // The header's slot stays, empty, with a gap after it: take that
                // gap back while there is nothing older to load.
                paddingTop: (phone() ? 16 : 12) - (hasOlder() ? 0 : 12),
                paddingBottom: bottomPadding,
                gap: listGap,
              }}
              header={() => (
                <If when={hasOlder()}>
                  <View style={{ alignItems: "center" }}>
                    <View
                      role="button"
                      accessibilityLabel={uiText("loadEarlierMessages")}
                      accessibilityState={{ busy: paging() }}
                      onPress={() => {
                        void pageOlder();
                      }}
                      hoverStyle={
                        paging() ? undefined : { opacity: opacity.muted }
                      }
                      focusVisibleStyle={focusRing(c())}
                      style={{
                        ...row,
                        gap: space[8],
                        paddingVertical: space[4],
                        cursor: paging() ? "default" : "pointer",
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
                  <If when={!detached() ? props.pendingTaskRun : undefined}>
                    {(run) => <PendingTaskRunRow run={run} phone={phone()} />}
                  </If>
                  <If when={detached()}>
                    <Button
                      label={uiText("loadNewerMessages")}
                      tone="ghost"
                      size={control.sm}
                      disabled={paging()}
                      onPress={() => navigation()?.pageNewer()}
                    />
                  </If>
                </>
              )}
              empty={() => {
                if (props.readOnly === true) {
                  return (
                    <EmptyState
                      size="page"
                      width="wide"
                      status="empty"
                      loading={null}
                      error={null}
                      empty={{
                        title: props.emptyTitle ?? uiText("noMessagesYet"),
                      }}
                    />
                  );
                }
                return props.captain !== true && (greetingOf() ?? "") !== "" ? (
                  <ChatGreeting
                    agentId={greetingOf()!}
                    globalLeader={props.globalLeader}
                    directory={props.directory}
                  />
                ) : (
                  <EmptyState
                    size="page"
                    width="wide"
                    status="empty"
                    loading={null}
                    error={null}
                    empty={
                      props.captain === true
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
                );
              }}
            >
              {(message, index) => {
                const entry = (
                  <If
                    when={!isSystemNotice(message())}
                    else={<SystemNotice item={message()} phone={phone()} />}
                  >
                    <Message
                      item={message()}
                      previousAuthor={rows()[index() - 1]?.author}
                      taskStartedAt={taskReplyStart(
                        message(),
                        props.taskRunStarts,
                      )}
                      onOpenFile={props.onOpenFile}
                      onOpenFileInCenter={props.onOpenFileInCenter}
                      onReadDraft={readDraft}
                      registerAction={registerAction}
                      additions={
                        props.messages.additions?.get(message().id) ??
                        EMPTY_MESSAGES
                      }
                      inserts={
                        props.messages.processInserts?.get(message().id) ??
                        EMPTY_MESSAGES
                      }
                      progress={
                        props.messages.processProgress?.get(message().id) ??
                        EMPTY_MESSAGES
                      }
                      taskContext={taskContext()}
                      canInsert={
                        host.status() === "open" &&
                        writable() &&
                        Boolean(props.insert) &&
                        props.messages.recipients?.has(message().id) === true
                      }
                      onInsert={() => props.insert?.open(message())}
                      inserting={props.insert?.messageId === message().id}
                      onInsertClose={props.insert?.close}
                      insertPanel={props.insert?.panel}
                      sameFailureAsNext={sameFailures().has(message().id)}
                      delivery={props.deliveries?.get(message().id)}
                      phone={phone()}
                      captain={props.captain}
                      readOnly={props.readOnly}
                      members={props.members ?? EMPTY_MEMBERS}
                      onTask={props.onTask}
                      onPending={props.onPending}
                      onWidgetDraft={
                        props.readOnly === true
                          ? undefined
                          : (text): void => {
                              props.onWidgetDraft(
                                message().conversationId,
                                text,
                              );
                            }
                      }
                      onOpenArtifact={props.onOpenArtifact}
                      onSelectionChange={(event, reply) => {
                        writable() &&
                          quoteSelection?.select(message(), event, reply);
                      }}
                      onRetry={
                        props.readOnly === true
                          ? undefined
                          : props.retryFor?.(message())
                      }
                      onEdit={
                        props.readOnly !== true &&
                        props.onEditMessage &&
                        message().author === "user" &&
                        message().kind === "message"
                          ? (): void => props.onEditMessage?.(message())
                          : undefined
                      }
                      onMember={props.onMember}
                    />
                  </If>
                );
                return onWindows ? (
                  <View
                    onWheel={(event) => {
                      glide.onWheel(event);
                    }}
                  >
                    {entry}
                  </View>
                ) : (
                  entry
                );
              }}
            </List>
            <If
              when={
                !phone() &&
                layout() === "desktop" &&
                !sticking() &&
                contentBelow()
              }
            >
              <View
                testID="timeline-bottom-fade"
                accessibilityElementsHidden
                style={{
                  position: "absolute",
                  pointerEvents: "none",
                  bottom: 0,
                  left: 0,
                  right: 0,
                  height: space[40],
                  backgroundImage: `linear-gradient(180deg, ${c().canvas}00 0%, ${c().canvas} 100%)`,
                }}
              />
            </If>
            {/* Floating capsule above the composer when scrolled up past a
            screen, detached in history, or receiving unseen streaming/new output while detached. */}
            <If when={showBackToBottom()}>
              <View
                style={{
                  position: "absolute",
                  left: 0,
                  right: 0,
                  bottom: space[12],
                  alignItems: "center",
                  pointerEvents: "box-none",
                }}
              >
                <View
                  testID="back-to-bottom-pill"
                  role="button"
                  accessibilityLabel={uiText("backToLatest")}
                  hoverStyle={floatingHover(c())}
                  focusVisibleStyle={focusRing(c())}
                  onPress={() => {
                    if (detached()) {
                      clearTapHold();
                      scroller.requestStickToBottom({
                        animated: false,
                        deferToLayout: true,
                      });
                      navigation()?.latest();
                      props.onAtEnd?.(true);
                      rememberPosition(true);
                    } else {
                      jumpToEnd(animateFollow(reduceMotion()));
                    }
                  }}
                  style={{
                    ...row,
                    height: phone() ? control.touch : control.lg,
                    paddingHorizontal: space[12],
                    gap: space[8],
                    borderRadius: radius.pill,
                    borderWidth: border.hair,
                    borderColor: c().border,
                    boxShadow: shadow().float,
                    ...floatingGlass(c(), c().canvas, "pill"),
                    cursor: "pointer",
                    ...hoverFade(),
                    ...pillMotion.style(),
                  }}
                >
                  <If when={unseenActivity()}>
                    <StatusDot color={c().blue} />
                  </If>
                  <Icon name="down" size={icon.sm} tone="mutedInk" />
                  <Label variant="small" weight={weight.medium} tone="ink">
                    {uiText("backToLatest")}
                  </Label>
                </View>
              </View>
            </If>
            {quoteSelection && (
              <QuoteSelectionOverlay controller={quoteSelection} />
            )}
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
          </View>
        </TimelineSearchHighlight.Provider>
      </TimelineRowVisibility.Provider>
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
}): JSX.Element {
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
  const name = (): string =>
    host.agent(props.run().agentId)?.name ?? uiText("agent");
  const color = (): string =>
    faceColor(
      host.agent(props.run().agentId)?.avatarSeed ?? props.run().agentId,
      c().canvas,
    );
  const status = (): string =>
    props.run().status === "starting" ? uiText("starting") : uiText("queued");
  const supportsInterrupt = (): boolean =>
    host.ops().length === 0 || host.can("tasks.interrupt");
  const canStop = (): boolean =>
    host.status() === "open" && supportsInterrupt();
  function stopRun(): void {
    if (stopping() || !canStop()) {
      return;
    }
    const { taskId, runId } = props.run();
    stopping.set(true);
    void host
      .action(() => host.call("tasks", "interrupt", { taskId, runId }))
      .then((result) => {
        if (result === undefined) {
          stopping.set(false);
        }
      });
  }
  return (
    <View
      testID="pending-task-run"
      style={{
        alignSelf: "stretch",
        gap: space[8],
        paddingVertical: props.phone ? 0 : space[4],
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
}): JSX.Element {
  const host = useHost();
  const identity = computed(() => {
    const agent = host.agentDisplay(props.agentId)?.name ?? uiText("agent");
    if (props.globalLeader !== true) {
      return { name: agent, avatarSeed: "" };
    }
    return host.can("agents.resolveRuntime")
      ? leaderDisplay(host)
      : leaderDisplay(host, agent);
  });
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
      <AgentFace
        id={props.agentId}
        size={avatar.xl}
        seed={identity().avatarSeed}
      />
      <Label
        variant="subtitle"
        weight={weight.strong}
        style={{ textAlign: "center" }}
      >
        {uiText("chatWithAgent", { name: identity().name })}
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
