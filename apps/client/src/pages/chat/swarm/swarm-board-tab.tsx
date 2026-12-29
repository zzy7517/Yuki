import type {
  SwarmChannelView,
  SwarmMemberView,
  SwarmPostKind,
  SwarmPostView,
  SwarmSnapshotView,
} from "@yuki/client-contracts";
import {
  cleanup,
  computed,
  effect,
  type JSX,
  signal,
  Text,
  untracked,
  View,
} from "nsh";
import { showToast } from "../../../components/toast";
import { uiText } from "../../../i18n";
import { problemText } from "../../../services/problem-text";
import {
  type ConversationSwarmController,
  isGroupedSwarmPost,
  type SwarmPostSpan,
  tokenizePostText,
} from "../../../services/swarms";
import { clock } from "../../../services/time-format";
import {
  Badge,
  border,
  Button,
  Chip,
  colors,
  control,
  Empty,
  Field,
  focusRing,
  Fonts as useFonts,
  hoverFade,
  Label,
  monoFontFamily,
  motion,
  opacity,
  radius,
  row,
  Selectable,
  SmoothScroll,
  space,
  weight,
} from "../../../ui";
import {
  bindListKeys,
  createDismissable,
  createRovingFocus,
} from "../../../ui/behaviors";
import { SwarmAvatar, swarmAuthorLabel, tabularStyle } from "./swarm-shared";

const LONG_POST_LINES = 8;
const CLAMPED_POST_LINES = 5;
const ESTIMATE_CHARS_PER_LINE = 72;
const MAX_MENTION_RESULTS = 6;
const MAIN_CHANNEL_LABEL = "#main";
const BOARD_BOTTOM_SLACK = space[48];
const UPWARD_SCROLL_EPSILON = 1;
const JUMP_SETTLE_MS = 250;
const TRAILING_MENTION_RE = /(?:^|\s)@([#A-Za-z0-9_-]*)$/u;

export type BoardScrollMode = "pinned" | "free" | "jumping";

export interface BoardScrollEvent {
  offsetY: number;
  contentHeight: number;
  viewportHeight: number;
}

export interface BoardScrollTarget {
  scrollTo: (options: { y?: number; animated?: boolean }) => void;
  scrollToEnd: (options?: { animated?: boolean }) => void;
}

export interface BoardScrollMachine {
  mode: () => BoardScrollMode;
  attach: (node: BoardScrollTarget | null) => void;
  onChannelChange: () => void;
  pinToBottom: (animated: boolean) => void;
  notifyPostsChanged: (newestSeq: number) => void;
  onViewportLayout: (viewportHeight: number) => void;
  onContentLayout: (originY: number, contentHeight: number) => void;
  onPostLayout: (seq: number, y: number) => void;
  onScroll: (event: BoardScrollEvent) => void;
  onScrollEnd: () => void;
  jumpToSeq: (seq: number, inVisible: boolean) => void;
  dispose: () => void;
}

/**
 * Crisp 3-state scroll machine for `SwarmBoardTab` (`pinned` | `free` | `jumping`):
 * - `pinned`: follows bottom on initial layout, live arrivals, tall-post reflows, expands, and
 *   viewport shrinks; any explicit upward user scroll (`effectiveUp > 1`) unpins immediately.
 * - `free`: pauses auto-follow until the user scrolls back within `BOARD_BOTTOM_SLACK` of bottom,
 *   posts a message, or switches channels.
 * - `jumping`: scrolls to a `#ref` target (even across a channel reset) and settles into `free`.
 */
export function createBoardScrollMachine(options?: {
  slack?: number;
  jumpInset?: number;
  jumpSettleMs?: number;
}): BoardScrollMachine {
  const slack = options?.slack ?? BOARD_BOTTOM_SLACK;
  const jumpInset = options?.jumpInset ?? space[16];
  const jumpSettleMs = options?.jumpSettleMs ?? JUMP_SETTLE_MS;

  let mode: BoardScrollMode = "pinned";
  let target: BoardScrollTarget | null = null;
  let pendingJumpSeq: number | null = null;
  let lastScrollY: number | undefined = undefined;
  let lastContentHeight = 0;
  let lastScrollViewportHeight = 0;
  let lastLayoutHeight = 0;
  let contentOriginY = 0;
  let lastViewportHeight = 0;
  let lastNewestSeq = 0;
  let followScheduled = false;
  let pendingAnimated = false;
  let jumpSettleTimer: ReturnType<typeof setTimeout> | undefined = undefined;
  let disposed = false;
  const postOffsets = new Map<number, number>();

  function clearJumpTimer(): void {
    if (jumpSettleTimer !== undefined) {
      clearTimeout(jumpSettleTimer);
      jumpSettleTimer = undefined;
    }
  }

  function scheduleFollow(animated: boolean): void {
    if (disposed || mode !== "pinned" || target === null) {
      return;
    }
    pendingAnimated ||= animated;
    if (followScheduled) {
      return;
    }
    followScheduled = true;
    queueMicrotask(() => {
      followScheduled = false;
      const useAnimated = pendingAnimated;
      pendingAnimated = false;
      if (!disposed && mode === "pinned" && target !== null) {
        target.scrollToEnd({ animated: useAnimated });
      }
    });
  }

  function scrollToPostOffset(y: number): void {
    target?.scrollTo({
      y: Math.max(0, contentOriginY + y - jumpInset),
      animated: true,
    });
    clearJumpTimer();
    jumpSettleTimer = setTimeout(() => {
      jumpSettleTimer = undefined;
      if (!disposed && mode === "jumping" && pendingJumpSeq === null) {
        mode = "free";
      }
    }, jumpSettleMs);
  }

  return {
    mode: (): BoardScrollMode => mode,

    attach(node: BoardScrollTarget | null): void {
      target = node;
      if (node !== null && mode === "pinned" && lastLayoutHeight > 0) {
        scheduleFollow(pendingAnimated);
      }
    },

    onChannelChange(): void {
      postOffsets.clear();
      lastScrollY = undefined;
      lastContentHeight = 0;
      lastScrollViewportHeight = 0;
      lastLayoutHeight = 0;
      if (mode === "jumping" && pendingJumpSeq !== null) {
        return;
      }
      clearJumpTimer();
      pendingJumpSeq = null;
      mode = "pinned";
      lastNewestSeq = 0;
      pendingAnimated = false;
      scheduleFollow(false);
    },

    pinToBottom(animated: boolean): void {
      clearJumpTimer();
      pendingJumpSeq = null;
      mode = "pinned";
      pendingAnimated = animated;
      scheduleFollow(animated);
    },

    notifyPostsChanged(newestSeq: number): void {
      const prevSeq = lastNewestSeq;
      lastNewestSeq = newestSeq;
      if (mode !== "pinned" || newestSeq === 0) {
        return;
      }
      if (prevSeq > 0 && newestSeq > prevSeq) {
        pendingAnimated = true;
        scheduleFollow(true);
      }
    },

    onViewportLayout(viewportHeight: number): void {
      if (viewportHeight <= 0) {
        return;
      }
      const shrank =
        lastViewportHeight > 0 && viewportHeight < lastViewportHeight;
      lastViewportHeight = viewportHeight;
      if (mode === "pinned" && shrank) {
        scheduleFollow(false);
      }
    },

    onContentLayout(originY: number, contentHeight: number): void {
      contentOriginY = originY;
      const prevLayoutHeight = lastLayoutHeight;
      lastLayoutHeight = contentHeight;
      if (mode === "pinned" && contentHeight > prevLayoutHeight) {
        const useAnimated = prevLayoutHeight > 0 && pendingAnimated;
        pendingAnimated = false;
        scheduleFollow(useAnimated);
      }
    },

    onPostLayout(seq: number, y: number): void {
      postOffsets.set(seq, y);
      if (mode === "jumping" && pendingJumpSeq === seq) {
        pendingJumpSeq = null;
        scrollToPostOffset(y);
      }
    },

    onScroll(event: BoardScrollEvent): void {
      if (event.contentHeight <= 0 || event.viewportHeight <= 0) {
        return;
      }
      const y = event.offsetY;
      const contentH = event.contentHeight;
      const viewH = event.viewportHeight;
      const distance = Math.max(0, contentH - (y + viewH));
      const prevY = lastScrollY;
      const prevContentH = lastContentHeight;
      const prevViewH = lastScrollViewportHeight;
      lastScrollY = y;
      lastContentHeight = contentH;
      lastScrollViewportHeight = viewH;

      if (mode === "jumping") {
        return;
      }

      if (prevY !== undefined) {
        const prevMaxY = Math.max(0, prevContentH - prevViewH);
        const clampedPrevY = Math.min(prevY, prevMaxY);
        const contentShrink = Math.max(0, prevContentH - contentH);
        const viewportClamp =
          viewH > prevViewH
            ? Math.max(0, clampedPrevY - Math.max(0, prevContentH - viewH))
            : 0;
        const effectiveUp = clampedPrevY - y - contentShrink - viewportClamp;
        if (effectiveUp > UPWARD_SCROLL_EPSILON) {
          mode = "free";
          pendingAnimated = false;
          return;
        }
      }

      if (
        mode === "free" &&
        distance <= slack &&
        (prevY === undefined || y > prevY)
      ) {
        mode = "pinned";
      }
    },

    onScrollEnd(): void {
      if (mode === "jumping" && pendingJumpSeq === null) {
        clearJumpTimer();
        mode = "free";
      }
    },

    jumpToSeq(seq: number, inVisible: boolean): void {
      clearJumpTimer();
      pendingAnimated = false;
      mode = "jumping";
      if (!inVisible) {
        pendingJumpSeq = seq;
        return;
      }
      const y = postOffsets.get(seq);
      if (y !== undefined) {
        pendingJumpSeq = null;
        scrollToPostOffset(y);
      } else {
        pendingJumpSeq = seq;
      }
    },

    dispose(): void {
      disposed = true;
      pendingJumpSeq = null;
      clearJumpTimer();
    },
  };
}

interface MentionCandidate {
  id: string;
  token: string;
  detail: string;
}

const badgeMeta: Record<
  SwarmPostKind,
  {
    tone: "neutral" | "green" | "warning";
    key:
      | "swarmBadgeBrief"
      | "swarmBadgeDone"
      | "swarmBadgeStall"
      | "swarmBadgeNudge"
      | "swarmBadgeSystem";
  }
> = {
  brief: { tone: "neutral", key: "swarmBadgeBrief" },
  done: { tone: "green", key: "swarmBadgeDone" },
  stall: { tone: "warning", key: "swarmBadgeStall" },
  nudge: { tone: "neutral", key: "swarmBadgeNudge" },
  system: { tone: "neutral", key: "swarmBadgeSystem" },
};

function estimateLineCount(text: string): number {
  let lines = 0;
  for (const part of text.split("\n")) {
    lines += Math.max(1, Math.ceil(part.length / ESTIMATE_CHARS_PER_LINE));
  }
  return lines;
}

function resolveAvatarRole(
  agent: string,
  members: readonly SwarmMemberView[],
): "coordinator" | "worker" | "you" | "monitor" {
  if (agent === "you") {
    return "you";
  }
  if (agent === "monitor") {
    return "monitor";
  }
  const found = members.find((member) => member.name === agent);
  return found?.role === "coordinator" ? "coordinator" : "worker";
}

function buildMentionCandidates(
  snapshot: SwarmSnapshotView,
  openChannels: readonly SwarmChannelView[],
): MentionCandidate[] {
  const out: MentionCandidate[] = [];
  const seen = new Set<string>();
  const add = (token: string, detail: string): void => {
    const key = token.toLowerCase();
    if (seen.has(key)) {
      return;
    }
    seen.add(key);
    out.push({ id: key, token, detail });
  };

  for (const member of snapshot.members) {
    if (member.state === "killed") {
      continue;
    }
    add(
      `@${member.name}`,
      member.role === "coordinator" ? uiText("swarmCoordinatorRole") : "",
    );
  }
  for (const member of snapshot.members) {
    if (
      member.state !== "killed" &&
      member.group !== null &&
      member.group !== ""
    ) {
      add(`@${member.group}`, "");
    }
  }
  for (const channel of openChannels) {
    add(`@#${channel.name}`, "");
  }
  add("@all", "");
  return out;
}

function SwarmBoardPostRow(props: {
  post: () => SwarmPostView;
  grouped: () => boolean;
  mentionsUser: () => boolean;
  highlighted: () => boolean;
  expanded: () => boolean;
  authorChatId: () => string;
  members: () => readonly SwarmMemberView[];
  onLayoutY: (seq: number, y: number) => void;
  onOpenConversation: (id: string) => void;
  onToggleExpanded: (seq: number) => void;
  onJumpToSeq: (seq: number) => void;
}): JSX.Element {
  const c = colors();
  const fonts = useFonts();

  const isMutedKind = (): boolean =>
    props.post().kind === "stall" || props.post().kind === "system";

  const kindBadge = ():
    | { tone: "neutral" | "green" | "warning"; label: string }
    | undefined => {
    const kind = props.post().kind;
    if (kind === undefined) {
      return undefined;
    }
    const info = badgeMeta[kind];
    return { tone: info.tone, label: uiText(info.key) };
  };

  const spans = (): SwarmPostSpan[] =>
    tokenizePostText(props.post().text, {
      stripKindTags:
        props.post().kind === "done" || props.post().kind === "stall",
    });

  const isLong = (): boolean =>
    estimateLineCount(props.post().text) > LONG_POST_LINES;
  const clampLines = (): number | undefined =>
    isLong() && !props.expanded() ? CLAMPED_POST_LINES : undefined;
  const postBackground = (): string => {
    if (props.highlighted()) {
      return c().selected;
    }
    return props.mentionsUser() ? c().surface : "transparent";
  };

  return (
    <View
      testID={`swarm-post-${String(props.post().seq)}`}
      onLayout={(event) => {
        props.onLayoutY(props.post().seq, event.bounds.origin.y);
      }}
      style={{
        paddingHorizontal: space[12],
        paddingVertical: props.grouped() ? space[4] : space[8],
        gap: space[4],
        borderRadius: radius.md,
        backgroundColor: postBackground(),
        borderLeftWidth: props.mentionsUser() ? border.thick : 0,
        borderLeftColor: props.mentionsUser() ? c().warning : "transparent",
        opacity: isMutedKind() ? opacity.muted : 1,
      }}
    >
      <If when={props.highlighted()}>
        <View
          testID={`swarm-post-highlighted-${String(props.post().seq)}`}
          accessibilityElementsHidden
          style={{
            position: "absolute",
            top: space[4],
            bottom: space[4],
            left: 0,
            width: border.thick,
            borderRadius: radius.pill,
            backgroundColor: c().ink,
          }}
        />
      </If>

      <If when={!props.grouped()}>
        <View style={{ ...row, gap: space[8] }}>
          <SwarmAvatar
            name={props.post().agent}
            role={resolveAvatarRole(props.post().agent, props.members())}
          />
          <If
            when={props.authorChatId() !== ""}
            else={
              <Label
                variant="small"
                weight={weight.strong}
                tone={props.post().agent === "you" ? "warningInk" : "ink"}
                lines={1}
              >
                {swarmAuthorLabel(props.post().agent)}
              </Label>
            }
          >
            <View
              testID={`swarm-post-author-${String(props.post().seq)}`}
              role="button"
              accessibilityLabel={uiText("swarmOpenMemberChat", {
                name: props.post().agent,
              })}
              onPress={() => {
                props.onOpenConversation(props.authorChatId());
              }}
              focusVisibleStyle={focusRing(c())}
              style={{ cursor: "pointer" }}
            >
              <Label
                variant="small"
                weight={weight.strong}
                tone="ink"
                lines={1}
              >
                {swarmAuthorLabel(props.post().agent)}
              </Label>
            </View>
          </If>

          <If when={kindBadge()}>
            {(badge) => (
              <Badge size="caption" tone={badge().tone} label={badge().label} />
            )}
          </If>

          <If
            when={
              props.post().channel !== undefined &&
              props.post().channel !== "" &&
              props.post().channel !== "main"
            }
          >
            <Label variant="caption" tone="muted">
              {`#${props.post().channel ?? ""}`}
            </Label>
          </If>

          <Label variant="caption" tone="muted" style={tabularStyle}>
            {clock(props.post().time)}
          </Label>

          <View style={{ flex: 1, minWidth: 0 }} />

          <Label variant="caption" mono tone="muted">
            {`#${String(props.post().seq)}`}
          </Label>
        </View>
      </If>

      <View style={{ paddingLeft: space[32] + space[4], gap: space[4] }}>
        <View style={{ ...row, alignItems: "flex-start", gap: space[8] }}>
          <Selectable style={{ flex: 1, minWidth: 0 }}>
            <Label variant="small" tone="foreground" lines={clampLines()}>
              <Each
                of={spans()}
                key={(span, idx) => `${String(idx)}:${span.kind}`}
              >
                {(span) => {
                  const current = span();
                  if (current.kind === "mention") {
                    return (
                      <Text
                        style={{
                          fontWeight: weight.strong,
                          color: current.isYou ? c().warningInk : c().ink,
                        }}
                      >
                        {current.text}
                      </Text>
                    );
                  }
                  if (current.kind === "ref") {
                    return (
                      <Text
                        style={{
                          fontFamily: monoFontFamily(fonts()),
                          color: c().mutedInk,
                          textDecorationLine: "underline",
                        }}
                      >
                        {current.text}
                      </Text>
                    );
                  }
                  return <Text>{current.text}</Text>;
                }}
              </Each>
            </Label>
          </Selectable>
          <If when={props.grouped()}>
            <Label
              variant="caption"
              mono
              tone="muted"
              style={{ flexShrink: 0 }}
            >
              {`#${String(props.post().seq)}`}
            </Label>
          </If>
        </View>

        <If when={isLong()}>
          <View style={{ alignItems: "flex-start" }}>
            <Button
              tone="ghost"
              size={control.sm}
              label={uiText(
                props.expanded() ? "swarmShowLess" : "swarmShowMore",
              )}
              onPress={() => {
                props.onToggleExpanded(props.post().seq);
              }}
            />
          </View>
        </If>

        <If when={props.post().refs.length > 0}>
          <View
            style={{
              ...row,
              flexWrap: "wrap",
              gap: space[4],
              paddingTop: space[2],
            }}
          >
            <Each of={props.post().refs} key={(refSeq) => refSeq}>
              {(refSeq) => (
                <View
                  testID={`swarm-post-${String(props.post().seq)}-ref-${String(refSeq())}`}
                  role="button"
                  accessibilityLabel={uiText("swarmJumpToPost", {
                    seq: refSeq(),
                  })}
                  onPress={() => {
                    props.onJumpToSeq(refSeq());
                  }}
                  focusVisibleStyle={focusRing(c())}
                  hoverStyle={{ backgroundColor: c().selected }}
                  style={{
                    ...row,
                    ...hoverFade(),
                    height: control.sm,
                    paddingHorizontal: space[8],
                    borderRadius: radius.sm,
                    borderWidth: border.hair,
                    borderColor: c().border,
                    backgroundColor: c().surface,
                    cursor: "pointer",
                  }}
                >
                  <Label variant="caption" mono tone="mutedInk">
                    {`#${String(refSeq())}`}
                  </Label>
                </View>
              )}
            </Each>
          </View>
        </If>
      </View>
    </View>
  );
}

function SwarmBoardCompose(props: {
  snapshot: () => SwarmSnapshotView;
  openChannels: () => readonly SwarmChannelView[];
  selectedChannel: () => string;
  swarm: ConversationSwarmController;
  phone: boolean;
  onPosted: () => void;
}): JSX.Element {
  const c = colors();
  const draft = signal("");
  const sending = signal(false);
  const postError = signal("");
  const composing = signal(false);
  const mentionActiveId = signal<string | undefined>();
  const mentionDismissedFor = signal<string | undefined>();

  const mentionMatch = computed(
    (): { prefix: string; query: string } | null => {
      const value = draft();
      const matched = TRAILING_MENTION_RE.exec(value);
      if (matched === null) {
        return null;
      }
      const query = (matched.at(1) ?? "").toLowerCase();
      const atIndex = value.lastIndexOf("@");
      if (atIndex === -1) {
        return null;
      }
      return { prefix: value.slice(0, atIndex), query };
    },
  );

  const mentionOptions = computed((): MentionCandidate[] => {
    const value = draft();
    if (mentionDismissedFor() === value) {
      return [];
    }
    const match = mentionMatch();
    if (match === null) {
      return [];
    }
    return buildMentionCandidates(props.snapshot(), props.openChannels())
      .filter((candidate) =>
        candidate.token.slice(1).toLowerCase().startsWith(match.query),
      )
      .slice(0, MAX_MENTION_RESULTS);
  });

  const mentionPopupOpen = computed(
    (): boolean => props.swarm.canPost() && mentionOptions().length > 0,
  );

  // Esc dismisses the @mention popup without closing SwarmPanel or churning on every keystroke.
  effect(() => {
    if (!mentionPopupOpen()) {
      return;
    }
    createDismissable({
      onDismiss: () => {
        mentionDismissedFor.set(untracked(draft));
        mentionActiveId.set(undefined);
      },
    });
  });

  const mentionRoving = createRovingFocus({
    orientation: "vertical",
    moveFocus: false,
    activeId: mentionActiveId,
    items: () => mentionOptions().map((option) => ({ id: option.id })),
    onFocusChange: (id) => {
      mentionActiveId.set(id);
    },
  });

  bindListKeys(mentionRoving, {
    active: () => mentionPopupOpen() && !composing(),
  });

  function insertMention(token: string): void {
    const match = untracked(mentionMatch);
    if (match === null) {
      return;
    }
    draft.set(`${match.prefix}${token} `);
    mentionActiveId.set(undefined);
    postError.set("");
  }

  async function submitPost(): Promise<void> {
    if (sending() || !props.swarm.canPost()) {
      return;
    }
    const text = untracked(draft).trim();
    if (text === "") {
      return;
    }
    sending.set(true);
    postError.set("");
    const activeChannel = untracked(props.selectedChannel);
    try {
      await props.swarm.post(
        text,
        activeChannel !== "" && activeChannel !== "main"
          ? activeChannel
          : undefined,
      );
      draft.set("");
      mentionActiveId.set(undefined);
      props.onPosted();
    } catch (error) {
      // Preserve typed draft on failure so the user never loses their message.
      postError.set(problemText(error) || uiText("swarmPostFailed"));
    } finally {
      sending.set(false);
    }
  }

  function handleFieldSubmit(): void {
    const options = untracked(mentionOptions);
    if (options.length > 0) {
      const chosenId = mentionRoving.activeId();
      const chosen =
        options.find((option) => option.id === chosenId) ?? options.at(0);
      if (chosen !== undefined) {
        insertMention(chosen.token);
        return;
      }
    }
    void submitPost();
  }

  const composePlaceholder = (): string => {
    const channel = props.selectedChannel();
    if (channel !== "" && channel !== "main") {
      return uiText("swarmComposePlaceholderChannel", { channel });
    }
    return uiText("swarmComposePlaceholder");
  };

  return (
    <View
      testID="swarm-board-compose"
      style={{
        borderTopWidth: border.hair,
        borderColor: c().border,
        paddingHorizontal: props.phone ? space[16] : space[20],
        paddingVertical: space[12],
        gap: space[8],
        flexShrink: 0,
      }}
    >
      <If when={mentionPopupOpen()}>
        <View
          testID="swarm-board-mentions"
          role="listbox"
          style={{
            borderWidth: border.hair,
            borderColor: c().border,
            borderRadius: radius.md,
            backgroundColor: c().surface,
            padding: space[4],
            gap: space[2],
          }}
        >
          <Each of={mentionOptions()} key={(option) => option.id}>
            {(option) => {
              const selected = (): boolean =>
                mentionRoving.activeId() === option().id;
              return (
                <View
                  role="button"
                  accessibilityLabel={uiText("swarmMentionInsert", {
                    name: option().token,
                  })}
                  accessibilityState={{ selected: selected() }}
                  onPress={() => {
                    insertMention(option().token);
                  }}
                  hoverStyle={{ backgroundColor: c().selected }}
                  style={{
                    ...row,
                    justifyContent: "space-between",
                    paddingHorizontal: space[8],
                    paddingVertical: space[4],
                    borderRadius: radius.sm,
                    backgroundColor: selected() ? c().selected : "transparent",
                    cursor: "pointer",
                  }}
                >
                  <Label variant="small" weight={weight.medium} tone="ink">
                    {option().token}
                  </Label>
                  <If when={option().detail !== ""}>
                    <Label variant="caption" tone="muted">
                      {option().detail}
                    </Label>
                  </If>
                </View>
              );
            }}
          </Each>
        </View>
      </If>

      <View style={{ ...row, gap: space[8] }}>
        <View style={{ flex: 1, minWidth: 0 }}>
          <Field
            label={composePlaceholder()}
            placeholder={composePlaceholder()}
            value={draft()}
            compact={!props.phone}
            invalid={postError() !== ""}
            onChange={(value) => {
              draft.set(value);
              if (mentionDismissedFor() !== undefined) {
                mentionDismissedFor.set(undefined);
              }
              if (postError() !== "") {
                postError.set("");
              }
            }}
            onCompositionChange={(event) => {
              composing.set(event.composing);
            }}
            onSubmit={handleFieldSubmit}
          />
        </View>
        <Button
          testID="swarm-board-send"
          tone="primary"
          icon="arrowUp"
          iconOnly
          label={uiText("swarmPostButton")}
          tooltip={props.phone ? undefined : uiText("swarmPostButton")}
          size={props.phone ? control.touch : control.md}
          busy={sending()}
          disabled={draft().trim() === "" || sending()}
          onPress={() => {
            void submitPost();
          }}
        />
      </View>

      <If when={postError() !== ""}>
        <Selectable>
          <Label variant="caption" tone="red">
            {postError()}
          </Label>
        </Selectable>
      </If>
    </View>
  );
}

export interface SwarmBoardTabProps {
  snapshot: () => SwarmSnapshotView;
  swarm: ConversationSwarmController;
  phone: boolean;
  onOpenConversation: (id: string) => void;
}

/**
 * Swarm Panel Board tab: channel filter chips, grouped chronological posts, `@you` highlighting,
 * clickable `#ref` jumps, long-post clamping, and `@mention`-assisted compose box posting as `you`.
 */
export function SwarmBoardTab(props: SwarmBoardTabProps): JSX.Element {
  const c = colors();
  const selectedChannel = signal("");
  const highlightedSeq = signal<number | null>(null);
  const expandedSeqs = signal<ReadonlySet<number>>(new Set());

  const scroll = createBoardScrollMachine();
  let highlightTimer: ReturnType<typeof setTimeout> | undefined = undefined;

  cleanup(() => {
    scroll.dispose();
    if (highlightTimer !== undefined) {
      clearTimeout(highlightTimer);
      highlightTimer = undefined;
    }
  });

  const openChannels = computed((): SwarmChannelView[] =>
    props
      .snapshot()
      .channels.filter(
        (channel) => channel.archived !== true && channel.name !== "main",
      ),
  );

  // Clear stale row offsets whenever the channel filter changes; snap to latest unless jumping to a `#ref`.
  effect(() => {
    selectedChannel();
    scroll.onChannelChange();
  });

  // Reset channel filter back to All if the selected channel disappears or is archived.
  effect(() => {
    const active = selectedChannel();
    if (active === "" || active === "main") {
      return;
    }
    if (!openChannels().some((channel) => channel.name === active)) {
      selectedChannel.set("");
    }
  });

  const visiblePosts = computed((): SwarmPostView[] => {
    const channel = selectedChannel();
    const posts = props.snapshot().posts;
    if (channel === "") {
      return posts;
    }
    if (channel === "main") {
      return posts.filter(
        (entry) => (entry.channel ?? "") === "" || entry.channel === "main",
      );
    }
    return posts.filter((entry) => entry.channel === channel);
  });

  const liveMemberByName = computed(
    (): ReadonlyMap<string, SwarmMemberView> => {
      const map = new Map<string, SwarmMemberView>();
      for (const member of props.snapshot().members) {
        if (member.state !== "killed") {
          map.set(member.name, member);
        }
      }
      return map;
    },
  );

  const askSeqs = computed(
    (): ReadonlySet<number> => new Set(props.snapshot().swarm.asks),
  );

  effect(() => {
    const posts = visiblePosts();
    scroll.notifyPostsChanged(posts.at(-1)?.seq ?? 0);
  });

  function selectChannel(channel: string): void {
    scroll.pinToBottom(false);
    selectedChannel.set(channel);
  }

  function jumpToSeq(seq: number): void {
    const snapshot = untracked(props.snapshot);
    if (!snapshot.posts.some((entry) => entry.seq === seq)) {
      showToast({ title: uiText("swarmRefOutsideWindow", { seq }) });
      return;
    }
    const inVisible = untracked(visiblePosts).some(
      (entry) => entry.seq === seq,
    );
    if (highlightTimer !== undefined) {
      clearTimeout(highlightTimer);
      highlightTimer = undefined;
    }
    highlightedSeq.set(seq);
    highlightTimer = setTimeout(() => {
      highlightTimer = undefined;
      highlightedSeq.set(null);
    }, motion.highlight.hold);
    scroll.jumpToSeq(seq, inVisible);
    if (!inVisible) {
      selectedChannel.set("");
    }
  }

  function toggleExpanded(seq: number): void {
    const next = new Set(untracked(expandedSeqs));
    if (next.has(seq)) {
      next.delete(seq);
    } else {
      next.add(seq);
    }
    expandedSeqs.set(next);
  }

  const showTruncationNotice = (): boolean =>
    props.snapshot().total > props.snapshot().posts.length;

  return (
    <View testID="swarm-tab-board" style={{ flex: 1, minHeight: 0 }}>
      <If when={openChannels().length > 0}>
        <View
          testID="swarm-board-channels"
          style={{
            ...row,
            flexWrap: "wrap",
            gap: space[8],
            paddingHorizontal: props.phone ? space[16] : space[20],
            paddingVertical: space[8],
            borderBottomWidth: border.hair,
            borderColor: c().border,
            flexShrink: 0,
          }}
        >
          <Chip
            label={uiText("swarmAllChannels")}
            selected={selectedChannel() === ""}
            onPress={() => {
              selectChannel("");
            }}
          />
          <Chip
            label={MAIN_CHANNEL_LABEL}
            selected={selectedChannel() === "main"}
            onPress={() => {
              selectChannel("main");
            }}
          />
          <Each of={openChannels()} key={(channel) => channel.name}>
            {(channel) => (
              <Chip
                label={`#${channel().name}`}
                selected={selectedChannel() === channel().name}
                onPress={() => {
                  selectChannel(channel().name);
                }}
              />
            )}
          </Each>
        </View>
      </If>

      <SmoothScroll
        testID="swarm-board-scroll"
        ref={(node) => {
          scroll.attach(node);
        }}
        onLayout={(event) => {
          scroll.onViewportLayout(event.bounds.size.height);
        }}
        onScroll={(event) => {
          scroll.onScroll({
            offsetY: event.offset.y,
            contentHeight: event.contentSize.height,
            viewportHeight: event.size.height,
          });
        }}
        onScrollEnd={() => {
          scroll.onScrollEnd();
        }}
        style={{ flex: 1 }}
        contentStyle={{
          padding: props.phone ? space[16] : space[20],
        }}
        scrollbar={false}
      >
        <View
          onLayout={(event) => {
            scroll.onContentLayout(
              event.bounds.origin.y,
              event.bounds.size.height,
            );
          }}
          style={{ gap: space[8] }}
        >
          <If when={showTruncationNotice()}>
            <Label
              variant="caption"
              tone="muted"
              style={{ textAlign: "center", paddingBottom: space[4] }}
            >
              {uiText("swarmEarlierPostsOmitted", {
                shown: props.snapshot().posts.length,
                total: props.snapshot().total,
              })}
            </Label>
          </If>

          <If
            when={visiblePosts().length > 0}
            else={
              <Empty
                testID="swarm-board-empty"
                title={uiText("swarmNoPosts")}
                style={{ paddingVertical: space[32] }}
              />
            }
          >
            <Each of={visiblePosts()} key={(entry) => entry.seq}>
              {(entry, index) => (
                <SwarmBoardPostRow
                  post={entry}
                  grouped={() =>
                    isGroupedSwarmPost(
                      index() > 0 ? visiblePosts()[index() - 1] : undefined,
                      entry(),
                    )
                  }
                  mentionsUser={() =>
                    entry().to.includes("you") || askSeqs().has(entry().seq)
                  }
                  highlighted={() => highlightedSeq() === entry().seq}
                  expanded={() => expandedSeqs().has(entry().seq)}
                  authorChatId={() =>
                    liveMemberByName().get(entry().agent)?.conversationId ?? ""
                  }
                  members={() => props.snapshot().members}
                  onLayoutY={(seq, y) => {
                    scroll.onPostLayout(seq, y);
                  }}
                  onOpenConversation={props.onOpenConversation}
                  onToggleExpanded={toggleExpanded}
                  onJumpToSeq={jumpToSeq}
                />
              )}
            </Each>
          </If>
        </View>
      </SmoothScroll>

      <If when={props.swarm.canPost()}>
        <SwarmBoardCompose
          snapshot={props.snapshot}
          openChannels={openChannels}
          selectedChannel={selectedChannel}
          swarm={props.swarm}
          phone={props.phone}
          onPosted={() => {
            scroll.pinToBottom(true);
          }}
        />
      </If>
    </View>
  );
}
