import {
  ActionItem,
  ActionMenu,
  Card,
  Disclosure,
  Popover,
  WarningLine,
  Button,
  Caption,
  colors,
  Compact,
  focusRing,
  grow,
  Icon,
  Label,
  row,
  avatar,
  border,
  control,
  icon,
  opacity,
  radius,
  space,
  weight,
} from "../../ui";
import { ForkReply } from "./native-actions";
import {
  type AttachmentView,
  type BoardTaskView,
  type CaptainOperationView,
  type ConversationInfo,
  type GlobalLeaderView,
  type MemberView,
  type MessageView,
  type RunBlock,
  type TranscriptSection,
  type ViewCore,
  askOf,
  captainProposalOf,
  isArtifactKind,
  isTaskDispatch,
  isPictureType,
  messageArtifactsOf,
  parseTaskResultText,
  runBlocks,
  runFromOf,
  type MessageArtifactRef,
  type ChatAsk,
  type InteractionView,
} from "@yuki/client-contracts";
import {
  type JSX,
  type ViewRef,
  cleanup,
  Clipboard,
  computed,
  context,
  createMotion,
  effect,
  reduceMotion,
  signal,
  untracked,
  View,
} from "nsh";
import {
  type TextPlugin,
  type TextSelection,
  chatText,
  chipMaxWidth,
  LineRoom,
  shownFiles,
  shownMentions,
} from "../../components/editor";
import { type DeliveryActions, DeliveryLine } from "./composer-delivery";
import {
  type ProcessSegment,
  type RunFlowPiece,
  processFoldKeys,
  processRowHeight,
  runFlowPieces,
} from "./process-segments";
import {
  type TaskMessageRole,
  type TaskRoleContext,
  resolveTaskMessageRole,
  senderWithRole,
  taskRoleLabel,
} from "./task-role";
import {
  replyFileReferences,
  replyFiles,
  type OpenReference,
} from "./workspace-links";

import { pasteBlocksOf } from "@yuki/client-contracts/composer-draft";
import { mentionLabel } from "@yuki/client-contracts/composer-target";
import { shapeOf } from "@yuki/client-contracts/tool-shape";

import { Markdown } from "../../components";
import { AgentFace } from "../../components/agent-face";
import { EmptyState } from "../../components/empty-state";
import { faceColor } from "../../components/face-color";

import { showToast } from "../../components/toast";

import { uiText } from "../../i18n";
import { clock, follow, useHost } from "../../services/host";
import { hostIdentity } from "../../services/host-storage-key";
import { PictureModes } from "../../services/picture-mode";
import { replyFailure } from "./reply-failure";
import { problemText } from "../../services/problem-text";

import { dispatchLabel } from "../tasks/dispatch";
import { subtasksOf, TaskGlyph, TaskSummary } from "../tasks/status";
import { AskCard } from "./ask";
import { Proposal, Question } from "./approvals";
import { CaptainReview, reviewItemsOf } from "./captain-review";
import { cardOpen, setCardOpen } from "./card-folds";
import {
  chatViewScope,
  getProcessFolds,
  setProcessFold,
} from "./chat-view-memory";

import { replyContent } from "./conversation-policy";
import { activeReply } from "./member-status";
import { messageTime } from "./message-time";

import { createTaskProcess } from "./task-process";
import { ProcessStep } from "./process-step";
import { ReasoningPanel } from "./reasoning-panel";
import { createReveal, hiddenUntilRevealed } from "./reveal";
import { MemberRun } from "./run/member-run";
import { RunPanel } from "./run/run-panel";
import { runInView } from "./run/run-timing";
import { processFailureCount, processSummary } from "./run/tool-line";
import { draftTitle } from "./draft-title";
import { OpenUiView, openUiFrom } from "../../plugins";
import { Widget, widgetFrom } from "./widgets/widget";
import { ArtifactCard } from "./artifact-card";
import {
  isArtifactDeleted,
  type OpenArtifactInput,
} from "../../services/artifacts";
import {
  searchHighlightPlugin,
  TimelineSearchHighlight,
} from "./timeline-search";
import { TimelineRowVisibility } from "./timeline-visibility";

/** Every block of a reply (process, text, widget, question, time)
 * sits this far from the next, on every screen size. */
const replyBlockGap = 8;

/** Streaming caret blink period. */
const CARET_BLINK_MS = 900;

/** 2px accent caret shown at the end of a streaming AI answer (steady under reduced motion). */
function StreamingCaret(): JSX.Element {
  const c = colors();
  const blink = createMotion();
  effect(() => {
    if (reduceMotion()) {
      blink.stop();
      blink.reset();
      return;
    }
    void blink.play({
      keyframes: { opacity: [1, 0.2, 1] },
      duration: CARET_BLINK_MS,
      easing: "easeInOut",
      iterations: "infinite",
    });
  });
  cleanup(() => {
    blink.stop();
  });
  return (
    <View
      testID="streaming-caret"
      style={{
        width: space[2],
        height: space[16],
        backgroundColor: c().blue,
        marginTop: space[2],
        ...(reduceMotion() ? {} : blink.style),
      }}
    />
  );
}

/** How wide your message's bubble runs, and on phones the least room a task draft's title keeps. A
 * draft's card has no width of its own: like a task's card it fills the column, whose width is
 * the appearance setting's. */
const bubbleShare = { phone: 0.84, desktop: 0.72 } as const;
const bubbleWidth = {
  phone: `${bubbleShare.phone * 100}%`,
  desktop: `${bubbleShare.desktop * 100}%`,
} as const;
const draftTitleWidth = 200;

/** Historical Captain `dispatch_task` rows stored as `kind: "message"` before `task_card` emission. */
function isCaptainDispatchMessage(message: MessageView): boolean {
  return (
    message.kind === "message" &&
    message.author === "captain" &&
    typeof message.data.taskId === "string" &&
    typeof message.data.captainAssignmentId === "string"
  );
}

function InsertTrigger(props: {
  canInsert: boolean;
  inserting?: boolean;
  align?: "start" | "end";
  onInsert: () => void;
  onInsertClose?: () => void;
  insertPanel?: () => JSX.Element;
}): JSX.Element {
  const c = colors();
  return (
    <If when={props.canInsert || props.inserting}>
      <Popover
        open={props.inserting ?? false}
        placement="bottom"
        align={props.align ?? "end"}
        offset={6}
        margin={8}
        onOpenChange={(open) => {
          if (open) {
            props.onInsert();
          } else {
            props.onInsertClose?.();
          }
        }}
        trigger={
          <View
            role="button"
            accessibilityLabel={uiText("insertMessage")}
            hoverStyle={{ borderColor: c().ink }}
            focusVisibleStyle={focusRing(c())}
            style={{
              paddingVertical: 1,
              paddingHorizontal: space[8],
              borderWidth: 1,
              borderColor: props.inserting === true ? c().ink : c().border,
              borderRadius: radius.sm,
              cursor: "pointer",
            }}
          >
            <Label
              variant="caption"
              tone={props.inserting === true ? "ink" : "muted"}
            >
              {uiText("insert")}
            </Label>
          </View>
        }
      >
        <Compact>{props.insertPanel?.()}</Compact>
      </Popover>
    </If>
  );
}

function attachmentsOf(message: MessageView): AttachmentView[] {
  return Array.isArray(message.data.attachments)
    ? (message.data.attachments as AttachmentView[])
    : [];
}

export function SenderIdentity(props: {
  agentId: string;
  name: () => string;
  role?: () => TaskMessageRole | undefined;
  color?: () => string | undefined;
}): JSX.Element {
  const roleText = (): string | undefined => taskRoleLabel(props.role?.());
  return (
    <>
      <AgentFace id={props.agentId} size={avatar.sm} />
      <View style={{ ...row, flexShrink: 1, minWidth: 0 }}>
        <Label
          variant="small"
          weight={weight.medium}
          lines={1}
          style={{
            flexShrink: 1,
            minWidth: 0,
            color: props.color?.() || undefined,
          }}
        >
          {props.name()}
        </Label>
        <If when={roleText()}>
          {(label) => (
            <View testID="sender-role" style={{ flexShrink: 0 }}>
              <Label variant="caption" tone="muted" lines={1}>
                {`${uiText("stepSeparator")}${label()}`}
              </Label>
            </View>
          )}
        </If>
      </View>
    </>
  );
}

type MessagePlugins = (message: MessageView) => TextPlugin[];

interface MessageTextActionsValue {
  onMember: () => ((agentId: string) => void) | undefined;
  onOpenFile: () => OpenReference | undefined;
}

const MessageTextActions = context<MessageTextActionsValue>({
  onMember: () => undefined,
  onOpenFile: () => undefined,
});

// Shared stable plugin instances across all <Message> rows so text-system's `looks` cache hits
// across mounts and scrolls while callbacks dispatch to each row's own handlers via context.
const messageShownPlugins: TextPlugin[] = [
  shownMentions({ read: () => MessageTextActions().onMember }),
  shownFiles(),
  searchHighlightPlugin(),
];
const messageAgentPlugins: TextPlugin[] = [
  ...messageShownPlugins,
  replyFiles({ read: () => MessageTextActions().onOpenFile }),
];
const pluginsForMessage: MessagePlugins = (message) =>
  message.author === "agent" ? messageAgentPlugins : messageShownPlugins;

interface PlanStepItem {
  content: string;
  status: string;
}

function latestPlanOf(steps: readonly RunBlock[]): PlanStepItem[] | undefined {
  for (let index = steps.length - 1; index >= 0; index--) {
    const step = steps[index];
    if (step?.type !== "tool") {
      continue;
    }
    const shape = shapeOf(step);
    if (shape.kind === "plan" && shape.items.length > 0) {
      return shape.items;
    }
  }
  return undefined;
}

function planGlyphStatus(
  status: string,
): "done" | "in_progress" | "cancelled" | "todo" {
  switch (status) {
    case "completed":
    case "done":
      return "done";
    case "in_progress":
    case "running":
      return "in_progress";
    case "cancelled":
    case "canceled":
      return "cancelled";
    default:
      return "todo";
  }
}

/** Plan checklist rendered outside the process fold so plans always stay visible. */
function InlinePlan(props: { items: PlanStepItem[] }): JSX.Element {
  const c = colors();
  return (
    <View
      testID="reply-plan"
      style={{
        marginLeft: space[8],
        paddingLeft: space[12],
        paddingVertical: space[4],
        borderLeftWidth: border.thick,
        borderColor: c().border,
        gap: space[4],
      }}
    >
      <Caption text={uiText("processPlanTitle")} />
      <Each of={props.items} key="index">
        {(entry) => {
          const done = (): boolean =>
            entry().status === "completed" ||
            entry().status === "done" ||
            entry().status === "cancelled" ||
            entry().status === "canceled";
          const current = (): boolean =>
            entry().status === "in_progress" || entry().status === "running";
          return (
            <View style={{ ...row, gap: space[8] }}>
              <TaskGlyph status={planGlyphStatus(entry().status)} />
              <Label
                variant="small"
                weight={current() ? weight.medium : weight.regular}
                tone={done() ? "muted" : "ink"}
                style={{ flex: 1, minWidth: 0 }}
              >
                {entry().content}
              </Label>
            </View>
          );
        }}
      </Each>
    </View>
  );
}

function InsertedRows(props: {
  additions: MessageView[];
  leadingDivider: boolean;
  taskContext?: TaskRoleContext;
  textOf: (message: MessageView) => Parameters<typeof chatText.View>[0]["text"];
  pluginsFor: MessagePlugins;
}): JSX.Element {
  const host = useHost();
  const c = colors();
  return (
    <Each of={props.additions} key={(addition) => addition.id}>
      {(addition, index) => {
        const sender = (): string | undefined => {
          if (addition().author === "user") {
            return undefined;
          }
          const base =
            host.agentDisplay(addition().agentId)?.name ??
            (addition().author === "captain" ? "Captain" : uiText("agent"));
          const role = resolveTaskMessageRole(addition(), props.taskContext, {
            steered: true,
          });
          return senderWithRole(base, role);
        };
        return (
          <View
            style={{
              gap: space[2],
              ...(props.leadingDivider || index() > 0
                ? {
                    marginTop: space[8],
                    paddingTop: space[8],
                    borderTopWidth: 1,
                    borderColor: c().border,
                  }
                : {}),
            }}
          >
            <Label variant="caption" tone="muted">
              {(sender() ?? "") !== ""
                ? `${sender()} · ${uiText("inserted", { clock: clock(addition().createdAt) })}`
                : uiText("inserted", {
                    clock: clock(addition().createdAt),
                  })}
            </Label>
            <chatText.View
              text={props.textOf(addition())}
              plugins={props.pluginsFor(addition())}
              label={uiText("insertedMessage")}
            />
          </View>
        );
      }}
    </Each>
  );
}

function InsertedBlock(props: {
  additions: MessageView[];
  phone: boolean;
  taskContext?: TaskRoleContext;
  textOf: (message: MessageView) => Parameters<typeof chatText.View>[0]["text"];
  pluginsFor: MessagePlugins;
}): JSX.Element {
  const c = colors();
  return (
    <If when={props.additions.length > 0}>
      <View
        style={{
          borderWidth: 1,
          borderColor: c().border,
          borderRadius: radius.lg,
          overflow: "hidden",
          backgroundColor: props.phone ? c().selected : c().surface,
          paddingVertical: space[8],
          paddingHorizontal: space[12],
        }}
      >
        <InsertedRows
          additions={props.additions}
          leadingDivider={false}
          taskContext={props.taskContext}
          textOf={props.textOf}
          pluginsFor={props.pluginsFor}
        />
      </View>
    </If>
  );
}

/**
 * What a finished reply did on its way, one gray line per thinking process: an insert or progress
 * report starts another, and the words that did sit between the two. Each call is its verb and its
 * object ("Read config.json · Ran pnpm test"), folded. Opened, it is that process's steps, and the
 * way to the whole run.
 */
function TurnSteps(props: {
  detail: ReturnType<typeof createTaskProcess>;
  pieces: RunFlowPiece[];
  phone: boolean;
  taskContext?: TaskRoleContext;
  initialSpeaker: () => FlowSpeaker;
  renderResumedHeader: (stamp?: string) => JSX.Element;
  initialStamp: () => string;
  isSegmentOpen: (keys: number[]) => boolean;
  onSegmentOpenChange: (keys: number[], open: boolean) => void;
  onViewMore?: (() => void) | undefined;
  textOf: (message: MessageView) => Parameters<typeof chatText.View>[0]["text"];
  pluginsFor: MessagePlugins;
}): JSX.Element {
  return (
    <ProcessFlow
      pieces={props.pieces}
      phone={props.phone}
      taskContext={props.taskContext}
      initialSpeaker={props.initialSpeaker}
      renderResumedHeader={props.renderResumedHeader}
      initialStamp={props.initialStamp}
      textOf={props.textOf}
      pluginsFor={props.pluginsFor}
      segment={(segment, keys) => (
        <TurnSegment
          detail={props.detail}
          steps={() => segment().steps}
          open={() => props.isSegmentOpen(keys())}
          onOpenChange={(open) => {
            props.onSegmentOpenChange(keys(), open);
          }}
          onViewMore={props.onViewMore}
        />
      )}
    />
  );
}

/** A mid-run progress report posted by the task executor via `comment_task`, rendered in true event order. */
function ProgressReport(props: {
  message: () => MessageView;
  phone: boolean;
  taskContext?: TaskRoleContext;
  textOf: (message: MessageView) => Parameters<typeof chatText.View>[0]["text"];
  pluginsFor: MessagePlugins;
}): JSX.Element {
  const host = useHost();
  const c = colors();
  const rowWidth = signal(0);
  const measured = (): boolean => rowWidth() > 0;
  const senderName = (): string =>
    host.agentDisplay(props.message().agentId)?.name ?? uiText("agent");
  const senderRole = (): TaskMessageRole | undefined =>
    resolveTaskMessageRole(props.message(), props.taskContext, {
      progress: true,
    });
  const senderColor = (): string =>
    faceColor(
      host.agentDisplay(props.message().agentId)?.avatarSeed ??
        props.message().agentId ??
        "agent",
      c().canvas,
    );
  const accessibleSender = (): string =>
    senderWithRole(senderName(), senderRole());
  return (
    <View
      testID="progress-report"
      onLayout={({ bounds }) => {
        rowWidth.set(bounds.size.width);
      }}
      style={{
        alignSelf: "stretch",
        width: "100%",
        maxWidth: "100%",
        minWidth: 0,
        gap: space[4],
        paddingVertical: space[4],
      }}
    >
      <View
        testID="progress-report-meta"
        style={{ ...row, minHeight: control.md, gap: space[8] }}
      >
        <If when={props.message().agentId}>
          {(agentId) => (
            <SenderIdentity
              agentId={agentId()}
              name={senderName}
              role={senderRole}
              color={senderColor}
            />
          )}
        </If>
        <Label variant="caption" tone="muted" lines={1}>
          {messageTime(props.message().createdAt, props.phone)}
        </Label>
      </View>
      <View style={{ paddingHorizontal: space[2] }}>
        <LineRoom.Provider
          value={() => (measured() ? Math.max(0, rowWidth() - space[4]) : 0)}
        >
          <chatText.View
            text={props.textOf(props.message())}
            plugins={props.pluginsFor(props.message())}
            label={uiText("replyOf", { name: accessibleSender() })}
          />
        </LineRoom.Provider>
      </View>
    </View>
  );
}

/** The words (and attachments) put into a reply while it was working, with who sent them and when. */
function SteeredInsert(props: {
  message: () => MessageView;
  phone: boolean;
  taskContext?: TaskRoleContext;
  textOf: (message: MessageView) => Parameters<typeof chatText.View>[0]["text"];
  pluginsFor: MessagePlugins;
}): JSX.Element {
  const host = useHost();
  const c = colors();
  const pictureModes = PictureModes();
  const rowWidth = signal(0);
  const share = (): 0.72 | 0.84 =>
    props.phone ? bubbleShare.phone : bubbleShare.desktop;
  const bubbleBorderAndPadding = (): number => 2 * (space[12] + border.hair);
  const measured = (): boolean => rowWidth() > 0;
  const lineRoom = (): number =>
    measured()
      ? Math.max(0, rowWidth() * share() - bubbleBorderAndPadding())
      : 0;
  const holdsChip = (): boolean => {
    const message = props.message();
    const compact = pictureModes.mode() !== "expanded";
    return (
      attachmentsOf(message).some(
        (file) => compact || !isPictureType(file.contentType),
      ) ||
      !!pasteBlocksOf(message.data, message.text) ||
      (compact && message.text.includes("!["))
    );
  };
  const senderName = (): string =>
    host.agentDisplay(props.message().agentId)?.name ??
    (props.message().author === "captain" ? "Captain" : uiText("agent"));
  const senderRole = (): TaskMessageRole | undefined =>
    resolveTaskMessageRole(props.message(), props.taskContext, {
      steered: true,
    });
  const senderColor = (): string =>
    faceColor(
      host.agentDisplay(props.message().agentId)?.avatarSeed ??
        props.message().agentId ??
        "agent",
      c().canvas,
    );
  const accessibleSender = (): string =>
    senderWithRole(senderName(), senderRole());
  return (
    <If
      when={props.message().author === "user"}
      else={
        <View
          testID="steered-insert"
          onLayout={({ bounds }) => {
            rowWidth.set(bounds.size.width);
          }}
          style={{
            alignSelf: "stretch",
            width: "100%",
            maxWidth: "100%",
            minWidth: 0,
            gap: space[4],
            paddingVertical: space[4],
          }}
        >
          <View
            testID="steered-insert-meta"
            style={{ ...row, minHeight: control.md, gap: space[8] }}
          >
            <If when={props.message().agentId}>
              {(agentId) => (
                <SenderIdentity
                  agentId={agentId()}
                  name={senderName}
                  role={senderRole}
                  color={senderColor}
                />
              )}
            </If>
            <View
              testID="steered-insert-time"
              style={{ maxWidth: "100%", minWidth: 0 }}
            >
              <Label variant="caption" tone="muted" lines={1}>
                {uiText("inserted", {
                  clock: messageTime(props.message().createdAt, props.phone),
                })}
              </Label>
            </View>
          </View>
          <View style={{ paddingHorizontal: space[2] }}>
            <LineRoom.Provider
              value={() =>
                measured() ? Math.max(0, rowWidth() - space[4]) : 0
              }
            >
              <chatText.View
                text={props.textOf(props.message())}
                plugins={props.pluginsFor(props.message())}
                label={uiText("replyOf", { name: accessibleSender() })}
              />
            </LineRoom.Provider>
          </View>
        </View>
      }
    >
      <View
        testID="steered-insert"
        onLayout={({ bounds }) => {
          rowWidth.set(bounds.size.width);
        }}
        style={{
          alignSelf: "stretch",
          width: "100%",
          maxWidth: "100%",
          minWidth: 0,
          alignItems: "flex-end",
          gap: space[2],
        }}
      >
        <View
          style={{
            maxWidth: props.phone ? bubbleWidth.phone : bubbleWidth.desktop,
            minWidth:
              measured() && holdsChip()
                ? Math.min(
                    chipMaxWidth + space[2] + bubbleBorderAndPadding(),
                    rowWidth() * share(),
                  )
                : undefined,
            borderWidth: 1,
            borderColor: c().border,
            borderRadius: radius.xl,
            overflow: "hidden",
            backgroundColor: props.phone ? c().selected : c().surface,
            paddingVertical: space[8],
            paddingHorizontal: space[12],
          }}
        >
          <LineRoom.Provider value={lineRoom}>
            <chatText.View
              text={props.textOf(props.message())}
              plugins={props.pluginsFor(props.message())}
              label={uiText("insertedMessage")}
            />
          </LineRoom.Provider>
        </View>
        <View
          testID="steered-insert-time"
          style={{ maxWidth: "100%", minWidth: 0 }}
        >
          <Label variant="caption" tone="muted">
            {uiText("inserted", {
              clock: messageTime(props.message().createdAt, props.phone),
            })}
          </Label>
        </View>
      </View>
    </If>
  );
}

type FlowSpeaker = "none" | "executor" | "user" | "agent-insert";

function speakerOfPiece(piece: RunFlowPiece | undefined): FlowSpeaker {
  if (!piece) {
    return "none";
  }
  if (piece.type === "segment" || piece.type === "progress") {
    return "executor";
  }
  return piece.message.author === "user" ? "user" : "agent-insert";
}

function needsExecutorHeader(previous: FlowSpeaker, isTask: boolean): boolean {
  if (previous === "none" || previous === "agent-insert") {
    return true;
  }
  return previous === "user" && isTask;
}

/**
 * One reply's processes, with each steered insert and mid-run progress report in true event order.
 * Stop stays on the latest process: an insert or progress report is not one.
 */
function ProcessFlow(props: {
  pieces: RunFlowPiece[];
  phone: boolean;
  taskContext?: TaskRoleContext;
  initialSpeaker: () => FlowSpeaker;
  initialStamp: () => string;
  renderResumedHeader: (stamp?: string) => JSX.Element;
  textOf: (message: MessageView) => Parameters<typeof chatText.View>[0]["text"];
  pluginsFor: MessagePlugins;
  segment: (segment: () => ProcessSegment, keys: () => number[]) => JSX.Element;
}): JSX.Element {
  const positions = computed(() => processFoldKeys(props.pieces));
  const pieceKey = (piece: RunFlowPiece): string =>
    piece.type === "segment"
      ? `seg-${piece.segment.id}`
      : piece.type === "progress"
        ? `progress-${piece.message.id}`
        : `insert-${piece.message.id}`;
  const isTask = (): boolean => props.taskContext?.isTask === true;
  return (
    <View style={{ gap: replyBlockGap, alignSelf: "stretch" }}>
      <Each of={props.pieces} key={pieceKey}>
        {(piece, index) => {
          // Which kind a key has does not change. The steps/messages do: read them through the
          // piece signal, or the process keeps the list it mounted with.
          const segment = (): ProcessSegment => {
            const item = piece();
            return item.type === "segment"
              ? item.segment
              : { id: "start", steps: [] };
          };
          if (piece().type === "insert") {
            const current = (): MessageView | undefined => {
              const item = piece();
              return item.type === "insert" ? item.message : undefined;
            };
            return (
              <If when={current()} else={<View />}>
                {(message) => (
                  <View style={{ marginVertical: space[12] }}>
                    <SteeredInsert
                      message={message}
                      phone={props.phone}
                      taskContext={props.taskContext}
                      textOf={props.textOf}
                      pluginsFor={props.pluginsFor}
                    />
                  </View>
                )}
              </If>
            );
          }
          if (piece().type === "progress") {
            const current = (): MessageView | undefined => {
              const item = piece();
              return item.type === "progress" ? item.message : undefined;
            };
            return (
              <If when={current()} else={<View />}>
                {(message) => (
                  <ProgressReport
                    message={message}
                    phone={props.phone}
                    taskContext={props.taskContext}
                    textOf={props.textOf}
                    pluginsFor={props.pluginsFor}
                  />
                )}
              </If>
            );
          }
          const prevSpeaker = (): FlowSpeaker => {
            const i = index();
            if (i <= 0) {
              return props.initialSpeaker();
            }
            return speakerOfPiece(props.pieces[i - 1]);
          };
          const showHeader = (): boolean =>
            needsExecutorHeader(prevSpeaker(), isTask());
          const headerStamp = (): string | undefined =>
            prevSpeaker() === "none" ? props.initialStamp() : undefined;
          const keys = (): number[] => positions()[index()] ?? [];
          return (
            <View style={{ gap: replyBlockGap, alignSelf: "stretch" }}>
              <If when={showHeader()}>
                {props.renderResumedHeader(headerStamp())}
              </If>
              <If when={segment().note} else={props.segment(segment, keys)}>
                {(text) => (
                  <Markdown value={text()} variant="reading" compactHeadings />
                )}
              </If>
            </View>
          );
        }}
      </Each>
    </View>
  );
}

function TurnSegment(props: {
  detail: ReturnType<typeof createTaskProcess>;
  steps: () => RunBlock[];
  open: () => boolean;
  onOpenChange: (open: boolean) => void;
  onViewMore?: (() => void) | undefined;
}): JSX.Element {
  const c = colors();
  const summary = computed(() =>
    processSummary(props.steps(), { live: false }),
  );
  const failures = computed(() => processFailureCount(props.steps()));
  const isOpen = computed(() => props.open());
  effect(() => {
    // Load deferred process once when this segment opens (including when mounted already open
    // after a live-to-settled transition) without tracking detail.state, so a stale or failed
    // response settles to Retry instead of looping.
    if (isOpen()) {
      untracked(() => {
        if (props.detail.deferred()) {
          void props.detail.load();
        }
      });
    }
  });
  return (
    <Disclosure.Root
      open={isOpen}
      onOpenChange={(open) => {
        props.onOpenChange(open);
        if (open) {
          void props.detail.load();
        }
      }}
    >
      <Disclosure.Trigger
        label={uiText("turnSteps")}
        hoverBackground={() => c().overlay}
        style={{
          alignSelf: "flex-start",
          minHeight: processRowHeight,
          paddingHorizontal: space[2],
        }}
      >
        <Label
          variant="small"
          tone="mutedInk"
          lines={1}
          style={{ flexShrink: 1 }}
        >
          {summary()}
        </Label>
        <If when={failures() > 0}>
          <Label variant="caption" tone="red" style={{ flexShrink: 0 }}>
            {uiText("processFailures", { count: failures() })}
          </Label>
        </If>
      </Disclosure.Trigger>
      <Disclosure.Content
        style={{
          marginLeft: space[8],
          paddingLeft: space[12],
          marginTop: space[4],
          borderLeftWidth: border.hair,
          borderColor: c().border,
          gap: space[2],
          paddingVertical: space[2],
          ...grow,
        }}
      >
        <If
          when={props.detail.deferred()}
          else={
            <>
              <Each of={props.steps()} key={(step) => step.id}>
                {(step) => <ProcessStep value={step()} />}
              </Each>
              <If when={props.onViewMore}>
                {(viewMore) => (
                  <View
                    role="button"
                    accessibilityLabel={uiText("processViewMore")}
                    onPress={viewMore()}
                    hoverStyle={{ backgroundColor: c().selected }}
                    focusVisibleStyle={focusRing(c())}
                    style={{
                      ...row,
                      alignSelf: "flex-start",
                      minHeight: control.md,
                      paddingHorizontal: space[12],
                      cursor: "pointer",
                    }}
                  >
                    <Label variant="caption" tone="muted">
                      {uiText("processViewMore")}
                    </Label>
                  </View>
                )}
              </If>
            </>
          }
        >
          <If
            when={props.detail.loading()}
            else={
              <Button
                label={uiText("retry")}
                onPress={() => void props.detail.load()}
              />
            }
          >
            <Label variant="small" tone="muted">
              {uiText("stepLoading")}
            </Label>
          </If>
        </If>
      </Disclosure.Content>
    </Disclosure.Root>
  );
}

export function Message(props: {
  item: MessageView;
  taskStartedAt?: number;
  onOpenFile?: OpenReference;
  onOpenFileInCenter?: OpenReference;
  additions: MessageView[];
  /** Inserts that cut this reply, in the order they were sent. Drawn between its processes. */
  inserts?: MessageView[];
  /** Mid-run progress notes posted by this reply's executor, drawn in true chronological order. */
  progress?: MessageView[];
  /** Task role context (executor and leader ids), when rendered inside a task conversation. */
  taskContext?: TaskRoleContext;
  canInsert: boolean;
  onInsert: () => void;
  /** The insert popover under this message or card is open. */
  inserting?: boolean;
  onInsertClose?: () => void;
  /** What the insert popover holds while it is open. */
  insertPanel?: () => JSX.Element;
  /** The next reply of the same member failed the same way: say so, not why. */
  sameFailureAsNext?: boolean;
  /**
   * A message of the reader's still on its way (the host has not taken it): faded while it goes,
   * red with why and what to do once it failed. Its row becomes the host's when that comes.
   */
  delivery?: { failure?: string } & DeliveryActions;
  phone: boolean;
  captain?: boolean;
  /** Pure read-only snapshot (e.g. native subagent timeline): hides interactive mutations & fork. */
  readOnly?: boolean;
  members: MemberView[];
  onWidgetDraft?: (text: string) => void;
  onOpenArtifact?: ((input: OpenArtifactInput) => void) | undefined;
  /** The reader selected part of the reply's text (`""`: nothing); `reply` is
   * the view around that text. */
  onSelectionChange?: (
    event: TextSelection,
    reply: ViewRef | undefined,
  ) => void;
  /** A mention's press: the member it names, by agent id. */
  onMember?: (agentId: string) => void;
  onTask?: (id: string) => void;
  onPending?: () => void;
  /** Re-run from the user message that triggered a failed reply. */
  onRetry?: () => void;
  /** Edit this user message and re-run from it (rewind). */
  onEdit?: () => void;
  onReadDraft: (item: MessageView) => void;
  registerAction: (id: string, focus: () => void) => () => void;
}): JSX.Element {
  const host = useHost();
  const c = colors();
  const visibility = TimelineRowVisibility();
  /** The reply's whole run is open in the run panel. */
  const process = signal(false);
  const item = (): MessageView => props.item;
  const foldScope = (): string =>
    chatViewScope(hostIdentity(host.address()), item().conversationId);
  /** Open only the process segments the reader chose to inspect, keyed by segment ordinal so
   * expanded reading survives the live-to-settled transition and conversation switches. */
  const processOpen = signal<Record<number, boolean>>(
    untracked(() => {
      const initial = item();
      return (
        getProcessFolds(
          chatViewScope(hostIdentity(host.address()), initial.conversationId),
          initial.id,
        ) ?? {}
      );
    }),
  );
  const isProcessOpen = (keys: number[]): boolean =>
    keys.some((key) => processOpen()[key]);
  function setProcessSegmentOpen(keys: number[], next: boolean): void {
    processOpen.set(setProcessFold(foldScope(), item().id, keys, next));
  }
  /** Downward-only minimum height reservation while the answer streams so height never jumps up. */
  const minAnswerHeight = signal(0);
  const detail = createTaskProcess(item);
  let action: ViewRef | undefined;
  let reply: ViewRef | undefined;
  effect(() => {
    const message = item();
    if (
      message.kind === "task_draft" ||
      message.kind === "task_card" ||
      isCaptainDispatchMessage(message)
    ) {
      return props.registerAction(message.id, () => action?.focus());
    }
  });
  const review = () => {
    const items = reviewItemsOf(item());
    return items.length ? items : undefined;
  };
  const stopping = signal(false);
  let previousId: string | undefined = untracked(() => item().id);
  effect(() => {
    const id = item().id;
    if (id !== previousId) {
      process.set(false);
      processOpen.set(getProcessFolds(foldScope(), id) ?? {});
      minAnswerHeight.set(0);
      stopping.set(false);
    }
    previousId = id;
  });
  const active = (): boolean => activeReply(item().status);
  effect(() => {
    if (!active()) {
      stopping.set(false);
    }
  });
  const replyName = (): string => {
    const customSender = item().data.senderName;
    if (typeof customSender === "string" && customSender.trim()) {
      return customSender.trim();
    }
    const config = host.agent(item().agentId);
    if (config?.runtimeOnly === true && !props.taskContext) {
      const chat = host.conversation(item().conversationId);
      if (
        chat?.isMain === true ||
        host.section<{ conversationId: string } | null>(
          "conversations",
          "globalLeader",
        )?.conversationId === item().conversationId
      ) {
        return uiText("leader");
      }
    }
    return (
      host.agentDisplay(item().agentId)?.name ??
      (item().author === "captain" ? "Captain" : uiText("agent"))
    );
  };
  const replyRole = (): TaskMessageRole | undefined =>
    resolveTaskMessageRole(item(), props.taskContext);
  const accessibleReplyName = (): string =>
    senderWithRole(replyName(), replyRole());
  /** The row's actions (insert, copy) show on hover, on focus inside, and always where
   * the pointer cannot hover or the layout is narrow (reveal.ts). */
  const reveal = createReveal({ narrow: () => props.phone });
  const actionsShown = (): boolean =>
    reveal.shown() || props.inserting === true;
  /** The member's name in the hue of its face (components/face-color.ts). */
  const nameColor = (): string =>
    faceColor(
      host.agentDisplay(item().agentId)?.avatarSeed ??
        item().agentId ??
        "agent",
      c().canvas,
    );
  const session = (): string | null | undefined =>
    activeReply(item().status)
      ? props.members.find((member) => member.agentId === item().agentId)
          ?.sessionId
      : undefined;
  const target = (): string | undefined =>
    (session() ?? "") !== "" ? `sessions.${session()}` : undefined;
  /** The member's session, at work or not: the run panel reads the reply's run from it. */
  const memberSession = (): string | null | undefined =>
    props.members.find((member) => member.agentId === item().agentId)
      ?.sessionId;
  follow(target);
  const liveBlocks = (): RunBlock[] => {
    const id = target();
    if (id === undefined || id === "") {
      return [];
    }
    const from = runFromOf(item().data);
    // The row says it is working before the runtime has taken the briefing, and says where the
    // run starts in the session only then. Until it does, the newest rows in the session are the
    // last run's: none of them is this reply's, so nothing is taken for its steps.
    if (from === undefined) {
      return [];
    }
    const rows =
      host.section<TranscriptSection>(id, "transcript")?.messages ?? [];
    // The session's view is sent on a pace of its own, so it can still be the last run's, its
    // stream included, while the row already says where this run starts.
    if (!runInView(rows, from)) {
      return [];
    }
    return runBlocks(rows, host.section<ViewCore>(id, "core")?.streaming, from);
  };
  const content = computed(() => replyContent(detail.reply(), liveBlocks()));
  const answer = (): string | undefined => content().answer;
  /** Inserts that cut this reply, in the order the steers arrived. */
  const inserts = (): MessageView[] => props.inserts ?? [];
  /** Mid-run progress reports posted by this reply's executor, in the order they were posted. */
  const progressNotes = (): MessageView[] => props.progress ?? [];
  /** An insert or progress note ends the process underway. Its words sit between the two in seq order. */
  const pieces = computed(() =>
    runFlowPieces(content(), inserts(), progressNotes(), active()),
  );
  // Inserts can follow the active process until the session records their steers.
  const lastSegmentId = computed(
    () => pieces().findLast((piece) => piece.type === "segment")?.segment.id,
  );
  /** Steps across every thinking process; an insert is the boundary, not a step. */
  const hasSteps = computed(() =>
    content().steps.some((step) => step.type !== "steer"),
  );
  const hasFlow = (): boolean =>
    active() ||
    hasSteps() ||
    inserts().length > 0 ||
    progressNotes().length > 0;
  /** Suppress the top header if the very first piece is an insert or progress report (which renders
   * its own header) so there is never a blank header above it. */
  const showTopHeader = (): boolean => {
    if (!hasFlow()) {
      return true;
    }
    const first = pieces()[0];
    return first === undefined || first.type === "segment";
  };
  const speakerBeforeAnswer = (): FlowSpeaker => {
    if (!hasFlow()) {
      return showTopHeader() ? "executor" : "none";
    }
    const last = pieces().at(-1);
    return last ? speakerOfPiece(last) : showTopHeader() ? "executor" : "none";
  };
  const showAnswerHeader = (): boolean =>
    needsExecutorHeader(
      speakerBeforeAnswer(),
      props.taskContext?.isTask === true,
    );
  const answerHeaderStamp = (): string | undefined => {
    if (speakerBeforeAnswer() === "none") {
      return stamp();
    }
    return !active() && item().updatedAt > 0
      ? messageTime(item().updatedAt, props.phone)
      : undefined;
  };
  /** What the process still at work says before its first step. */
  const liveStatus = (): string =>
    item().status === "queued"
      ? uiText("queued")
      : item().status === "stopping"
        ? uiText("stopping")
        : item().status === "waiting_for_input"
          ? uiText("waitingForInput")
          : uiText("working");
  const attached = (): AttachmentView[] => attachmentsOf(item());
  /** The members as a message's text names them (`@label`), for its mentions. */
  const mentionRefs = (): { id: string; label: string }[] => {
    const named = props.members.map((member) => ({
      id: member.agentId,
      name: host.agentDisplay(member.agentId)?.name ?? member.agentId,
    }));
    return named.map((member) => ({
      id: member.id,
      label: mentionLabel(member, named),
    }));
  };
  /** A sent message's text as kept: its folded pastes, mentions, and attachments with it. */
  const stored = (message: MessageView) => {
    const files = attachmentsOf(message);
    return {
      text: message.text,
      blocks: pasteBlocksOf(message.data, message.text),
      mentions: mentionRefs(),
      ...(files.length ? { files } : {}),
    };
  };
  const pluginsFor = pluginsForMessage;
  const shown = messageShownPlugins;
  const activePlan = computed(() => latestPlanOf(content().steps));
  const stamp = (): string =>
    messageTime(props.taskStartedAt ?? item().createdAt, props.phone);
  // While it works, everything is in the window and nothing outside it.
  const widgets = computed(() =>
    (active() ? [] : content().steps).flatMap((step) => {
      const widget = widgetFrom(step);
      return widget ? [widget] : [];
    }),
  );
  // Native OpenUI Lang cards (`render_ui`) stream inline directly on the message.
  const openUiCards = computed(() =>
    content().steps.flatMap((step) => {
      const card = openUiFrom(step, uiText("defaultWidgetTitle"));
      return card ? [card] : [];
    }),
  );
  const nearViewport = computed(
    () => active() || visibility.isNearViewport(item().id),
  );
  const artifacts = (): MessageArtifactRef[] => messageArtifactsOf(item().data);
  const savingMessageArtifact = signal(false);
  async function saveReplyAsArtifact(): Promise<void> {
    const text = answer()?.trim();
    if (
      savingMessageArtifact() ||
      text === undefined ||
      text === "" ||
      !host.can("artifacts.createFromMessage")
    ) {
      return;
    }
    savingMessageArtifact.set(true);
    try {
      const result = await host.call("artifacts", "createFromMessage", {
        conversationId: item().conversationId,
        messageId: item().id,
        content: text,
      });
      showToast({
        title: uiText("artifactSavedFromWidget"),
        action: props.onOpenArtifact
          ? {
              label: uiText("artifactOpen"),
              onPress: () =>
                props.onOpenArtifact?.({
                  artifactId: result.artifact.id,
                  title: result.artifact.title,
                  kind: result.artifact.kind,
                  version: result.version.version,
                  mode: "preview",
                }),
            }
          : undefined,
      });
    } catch (error) {
      showToast({
        title: uiText("artifactSaveFailed"),
        body: problemText(error),
        tone: "red",
      });
    } finally {
      savingMessageArtifact.set(false);
    }
  }
  const streamingArtifacts = (): MessageArtifactRef[] =>
    content()
      .steps.filter(
        (step): step is Extract<RunBlock, { type: "tool" }> =>
          step.type === "tool" &&
          step.name === "write_artifact" &&
          step.status === "running",
      )
      .map((step) => {
        const input = (step.input ?? {}) as Record<string, unknown>;
        return {
          artifactId:
            typeof input.artifact_id === "string" && input.artifact_id.trim()
              ? input.artifact_id
              : step.id,
          title:
            typeof input.title === "string" && input.title.trim()
              ? input.title
              : uiText("artifacts"),
          kind: isArtifactKind(input.kind) ? input.kind : "markdown",
          version:
            typeof input.expected_version === "number"
              ? input.expected_version + 1
              : 1,
          filename: typeof input.filename === "string" ? input.filename : "",
          size: typeof input.content === "string" ? input.content.length : 0,
          summary: typeof input.summary === "string" ? input.summary : "",
        };
      });
  const asked = (): ChatAsk | undefined =>
    item().status === "waiting_for_input" ? askOf(item().data) : undefined;
  const question = (): InteractionView | undefined =>
    asked()
      ? undefined
      : host.pending().find((entry) => entry.replyId === item().id);
  const operation = (): CaptainOperationView | undefined => {
    const proposal = captainProposalOf(item());
    return proposal
      ? host
          .list<CaptainOperationView>("captain", "operations")
          .find((op) => op.id === proposal.operationId)
      : undefined;
  };
  const tasks = (): BoardTaskView[] => [
    ...host.tasks(),
    ...host.list<BoardTaskView>("tasks", "archived"),
  ];
  const task = (): BoardTaskView | undefined =>
    tasks().find((entry) => entry.id === item().data.taskId);
  // Link only the task report heading. Older reports may have a number but no task id.
  // Keep answer() intact for Copy and leave the rest to the selectable Markdown view.
  const report = computed(() => {
    const message = item();
    if (
      message.kind !== "message" ||
      message.author !== "agent" ||
      message.data.event !== "task_result" ||
      active()
    ) {
      return undefined;
    }
    return parseTaskResultText(message.text);
  });
  const openableFileRefs = computed(() => {
    if (
      !props.onOpenFileInCenter ||
      review() ||
      active() ||
      item().status === "failed"
    ) {
      return [];
    }
    const body = report()?.body ?? answer() ?? "";
    return body ? replyFileReferences(body) : [];
  });
  const singleOpenableFileRef = computed(() => {
    const list = openableFileRefs();
    return list.length === 1 ? list[0] : undefined;
  });
  function openReport(number: number): void {
    // Older reports may lack an id. Never substitute a number for an unavailable id.
    const target =
      item().data.taskId == null
        ? tasks().find((entry) => entry.number === number)
        : task();
    if (target) {
      props.onTask?.(target.id);
    } else {
      showToast({ title: uiText("taskUnavailable"), tone: "red" });
    }
  }
  const draftDispatch = (): string | undefined => {
    const dispatch = item().data.dispatch;
    return isTaskDispatch(dispatch) ? dispatchLabel(dispatch) : undefined;
  };
  const draftDescription = (): string =>
    typeof item().data.description === "string"
      ? (item().data.description as string)
      : "";
  const failure = (): string => replyFailure(item(), props.sameFailureAsNext);
  const discarded = (): boolean => item().data.discarded === true;
  const busy = signal(false);
  const rowWidth = signal(0);
  const share = (): 0.72 | 0.84 =>
    props.phone ? bubbleShare.phone : bubbleShare.desktop;
  const bubbleBorderAndPadding = (): number => 2 * (space[12] + border.hair);
  const measured = (): boolean => rowWidth() > 0;
  const lineRoom = (): number =>
    measured()
      ? Math.max(0, rowWidth() * share() - bubbleBorderAndPadding())
      : 0;
  const pictureModes = PictureModes();
  /** Chips sit under the text, so a bubble that holds one is never narrower than a chip:
   * the row under it has room to put them beside each other instead of over each other. */
  const holdsChip = (): boolean => {
    const compact = pictureModes.mode() !== "expanded";
    const chipIn = (message: MessageView): boolean =>
      attachmentsOf(message).some(
        (file) => compact || !isPictureType(file.contentType),
      ) ||
      !!pasteBlocksOf(message.data, message.text) ||
      (compact && message.text.includes("!["));
    return (
      chipIn(item()) || props.additions.some((addition) => chipIn(addition))
    );
  };
  const sendingNow = signal(false);
  /**
   * One queued reply, of the agent it is queued into, and the runtime can take that input back.
   * That agent is the one whose running reply this message is held by; a chat of one (an older
   * host's, which says no `activeReplyId`) has it as its only member.
   */
  const canSendNow = (): boolean => {
    if (item().status !== "queued" || item().replyToId === null) {
      return false;
    }
    const holder = props.members.find(
      (member) => member.activeReplyId === item().replyToId,
    );
    const session = (
      holder ?? (props.members.length === 1 ? props.members[0] : undefined)
    )?.sessionId;
    if (session === undefined || session === null || session === "") {
      return false;
    }
    return (
      host.section<{ canWithdraw: boolean } | null>(
        `sessions.${session}`,
        "ledger",
      )?.canWithdraw === true
    );
  };
  function sendQueued(): void {
    const parent = item().replyToId;
    if (parent === null || parent === "" || sendingNow()) {
      return;
    }
    sendingNow.set(true);
    void host
      .action(() =>
        host.call<{ landed: string }>("conversations", "deliverNow", {
          conversationId: item().conversationId,
          messageId: parent,
        }),
      )
      .then((result) => {
        if (result?.landed === "queued") {
          showToast({ title: uiText("sendNowHeld") });
        } else if (result === undefined || result.landed === "rejected") {
          showToast({ title: uiText("sendNowFailed") });
        }
      })
      .finally(() => {
        sendingNow.set(false);
      });
  }
  function stopRun(): void {
    stopping.set(true);
    void host
      .action(() =>
        host.call("conversations", "stop", {
          conversationId: item().conversationId,
          messageId: item().id,
        }),
      )
      .then((result) => {
        if (result === undefined) {
          stopping.set(false);
        }
      });
  }

  const renderProcessSegment = (
    segment: () => ProcessSegment,
    keys: () => number[],
  ): JSX.Element => {
    const live = (): boolean => lastSegmentId() === segment().id;
    return (
      <>
        <ReasoningPanel
          steps={() => segment().steps}
          open={() => isProcessOpen(keys())}
          onOpenChange={(next) => {
            setProcessSegmentOpen(keys(), next);
          }}
          live={live}
          status={liveStatus}
          stopBusy={() => stopping() && item().status !== "stopping"}
          stopDisabled={() => item().status === "stopping"}
          onStop={stopRun}
          onSendNow={canSendNow() ? sendQueued : undefined}
          sendNowBusy={sendingNow}
        />
        {/* Reserve the row before the first step so the answer stays put. */}
        <If when={live()}>
          <View
            style={{
              ...row,
              justifyContent: "flex-end",
              paddingRight: space[8],
              opacity: hasSteps() ? 1 : 0,
            }}
          >
            <View
              role="button"
              accessibilityLabel={uiText("processViewMore")}
              onPress={
                hasSteps()
                  ? (): void => {
                      process.set(true);
                    }
                  : undefined
              }
              hoverStyle={{ opacity: opacity.muted }}
              focusVisibleStyle={focusRing(c())}
              style={{ cursor: hasSteps() ? "pointer" : undefined }}
            >
              <Label variant="caption" tone="muted">
                {uiText("processViewMore")}
              </Label>
            </View>
          </View>
        </If>
      </>
    );
  };

  async function discard(): Promise<void> {
    if (busy()) {
      return;
    }
    busy.set(true);
    await host.action(() =>
      host.call("tasks", "discardDraft", {
        conversationId: item().conversationId,
        messageId: item().id,
      }),
    );
    busy.set(false);
  }
  const isTaskCard = (): boolean =>
    item().kind === "task_card" || isCaptainDispatchMessage(item());
  const cardTask = (): BoardTaskView | undefined =>
    isTaskCard() ? task() : undefined;
  const captainName = (): string =>
    host.agent(item().agentId)?.name ?? "Captain";
  const dispatchedAssigneeName = (): string | undefined => {
    const id = task()?.assigneeAgentId ?? item().mentions[0] ?? null;
    return id ? host.agentDisplay(id)?.name : undefined;
  };
  const captainNote = (): string => {
    const note = item().data.captainNote;
    return typeof note === "string" ? note.trim() : "";
  };
  /**
   * Who a draft hands the work to, as a reader reads it: the agent the draft names, or the one
   * that proposed it when it names none. The folded line says it, so a draft for another agent is
   * not read as one the proposer will do itself.
   */
  const draftAssignee = (): string => {
    const named = item().data.assignee;
    const id =
      typeof named === "string" && named !== "" ? named : item().agentId;
    if (id === null || id === "") {
      return "";
    }
    const name = host.missing("agents")
      ? id
      : (host.agentDisplay(id)?.name ?? id);
    return uiText("draftFor", { name });
  };
  /** The target project name on a cross-project or general-chat draft, when explicitly named. */
  const draftProject = (): string => {
    const id = item().data.projectId;
    if (typeof id !== "string" || id === "") {
      return "";
    }
    return host.projectDisplay(id)?.name ?? id;
  };
  const card = (): boolean => isTaskCard() || item().kind === "task_draft";
  // A draft and a task card are each one folded line until the reader opens
  // them. The task list is where a task is read; the card is a way there.
  // The reader's own choice stands, through a reload.
  const cardIsOpen = (): boolean => cardOpen(item().id, false);
  const toggleCard = (): void => {
    setCardOpen(item().id, !cardIsOpen());
  };
  /** The draft's folded line, with and without a description to open to. */
  const draftHeadStyle = {
    flexWrap: props.phone ? ("wrap" as const) : ("nowrap" as const),
    columnGap: space[8],
    rowGap: space[4],
    paddingVertical: space[8],
    paddingHorizontal: space[12],
  };
  const draftHead = (): JSX.Element => (
    <>
      <Label
        variant="caption"
        tone="faint"
        style={{
          flexShrink: 0,
        }}
      >
        {uiText("taskDraft")}
      </Label>
      <Label
        variant="small"
        weight={weight.regular}
        lines={1}
        style={{ flex: 1, minWidth: props.phone ? draftTitleWidth : 0 }}
      >
        {draftTitle(item())}
      </Label>
      <If when={draftProject()}>
        <Label
          variant="caption"
          tone="muted"
          lines={1}
          style={{ flexShrink: 1, minWidth: 0 }}
        >
          {draftProject()}
        </Label>
      </If>
      <If when={draftAssignee()}>
        <Label
          variant="caption"
          tone="muted"
          lines={1}
          style={{ flexShrink: 1, minWidth: 0 }}
        >
          {draftAssignee()}
        </Label>
      </If>
      <If
        when={!discarded() && host.can("tasks.confirmDraft")}
        else={
          <View
            style={{
              flexShrink: 0,
              paddingHorizontal: space[4],
              borderWidth: 1,
              borderColor: c().border,
              borderRadius: radius.sm,
            }}
          >
            <Label variant="caption" tone="faint">
              {uiText("draftDiscarded")}
            </Label>
          </View>
        }
      >
        <View
          style={{
            flexShrink: 0,
            paddingHorizontal: space[4],
            borderWidth: 1,
            borderColor: c().warning,
            borderRadius: radius.sm,
          }}
        >
          <Label variant="caption" tone="warningInk">
            {uiText("draftNeedsConfirming")}
          </Label>
        </View>
        {/* The draft's actions, as in the design: one
         * opens the form, and only the form's own confirm creates the
         * task; the other discards the draft, as the proposals' does. */}
        <Button
          label={uiText("editAndConfirm")}
          size={control.sm}
          controlRef={(node) => {
            action = node;
          }}
          onPress={() => {
            props.onReadDraft(item());
          }}
        />
        <Button
          label={uiText("discard")}
          size={control.sm}
          disabled={host.status() !== "open"}
          busy={busy()}
          onPress={() => void discard()}
        />
      </If>
    </>
  );
  const searchHighlight = TimelineSearchHighlight();
  const isActiveSearchHit = (): boolean =>
    Boolean(searchHighlight.query()) &&
    searchHighlight.activeMessageId() === item().id;
  return (
    <MessageTextActions.Provider
      value={{
        onMember: () => props.onMember,
        onOpenFile: () => props.onOpenFile,
      }}
    >
      <View
        testID={isActiveSearchHit() ? "search-active-row" : undefined}
        onMouseEnter={reveal.onMouseEnter}
        onMouseLeave={reveal.onMouseLeave}
        onFocusIn={reveal.onFocusIn}
        onFocusOut={reveal.onFocusOut}
        style={{
          alignSelf: "stretch",
          gap: item().author === "user" || card() ? space[4] : replyBlockGap,
          // A review card and a failed reply are one block each, 24 apart.
          paddingVertical: card()
            ? 0
            : review() || item().status === "failed"
              ? space[8]
              : props.phone
                ? 0
                : space[4],
          ...(isActiveSearchHit()
            ? {
                backgroundColor: c().overlay,
                borderRadius: radius.md,
              }
            : {}),
        }}
      >
        <If when={item().author === "user"}>
          <View
            // The row is as wide as the message, whatever the bubble holds: the line's room is
            // the bubble's share of it, less the bubble's border and padding (the bubble itself
            // fits its content, so it cannot be measured for this).
            onLayout={({ bounds }) => {
              rowWidth.set(bounds.size.width);
            }}
            style={{ alignItems: "flex-end", gap: space[4] }}
          >
            <View
              accessibilityLabel={
                props.delivery
                  ? uiText(
                      props.delivery.failure !== undefined &&
                        props.delivery.failure !== ""
                        ? "sendFailedLabel"
                        : "sendingLabel",
                      { text: item().text },
                    )
                  : undefined
              }
              testID="user-bubble"
              style={{
                maxWidth: props.phone ? bubbleWidth.phone : bubbleWidth.desktop,
                minWidth:
                  measured() && holdsChip()
                    ? Math.min(
                        chipMaxWidth + space[2] + bubbleBorderAndPadding(),
                        rowWidth() * share(),
                      )
                    : undefined,
                borderWidth: 1,
                borderColor:
                  props.delivery?.failure !== undefined &&
                  props.delivery?.failure !== ""
                    ? c().red
                    : c().border,
                borderRadius: radius.xl,
                overflow: "hidden",
                backgroundColor: props.phone ? c().selected : c().surface,
                opacity:
                  props.delivery &&
                  (props.delivery.failure === undefined ||
                    props.delivery.failure === "")
                    ? opacity.muted
                    : 1,
                paddingVertical: space[8],
                paddingHorizontal: space[12],
              }}
            >
              <LineRoom.Provider value={lineRoom}>
                <chatText.View
                  text={{ ...stored(item()), files: attached() }}
                  plugins={shown}
                  label={uiText("yourMessage")}
                />
                <InsertedRows
                  additions={props.additions}
                  leadingDivider={true}
                  taskContext={props.taskContext}
                  textOf={stored}
                  pluginsFor={pluginsFor}
                />
              </LineRoom.Provider>
            </View>
            <If when={props.delivery}>
              {(delivery) => (
                <DeliveryLine
                  failure={delivery().failure}
                  phone={props.phone}
                  onRetry={delivery().onRetry}
                  onEdit={delivery().onEdit}
                  onDiscard={delivery().onDiscard}
                />
              )}
            </If>
            <If when={!props.delivery}>
              <View style={{ ...row, minHeight: control.md, gap: space[8] }}>
                <Label variant="caption" tone="muted" lines={1}>
                  {stamp()}
                </Label>
                <View
                  testID="message-actions"
                  style={{
                    ...row,
                    gap: space[4],
                    ...hiddenUntilRevealed(actionsShown()),
                  }}
                >
                  <If when={props.onEdit}>
                    <Button
                      label={uiText("rewindEdit")}
                      icon="pencil"
                      tone="ghost"
                      size={control.sm}
                      iconSize={icon.sm}
                      labelVariant="caption"
                      labelTone="muted"
                      style={{ gap: space[4], paddingHorizontal: space[4] }}
                      onPress={() => props.onEdit?.()}
                    />
                  </If>
                  <InsertTrigger
                    canInsert={props.canInsert}
                    inserting={props.inserting}
                    align="end"
                    onInsert={props.onInsert}
                    onInsertClose={props.onInsertClose}
                    insertPanel={props.insertPanel}
                  />
                </View>
              </View>
            </If>
          </View>
        </If>
        <If when={isTaskCard() || item().kind === "task_draft"}>
          <If when={isTaskCard() && item().author === "captain"}>
            <View
              testID="captain-task-header"
              style={{
                ...row,
                gap: props.phone ? space[4] : space[8],
              }}
            >
              <AgentFace
                id={item().agentId ?? host.captain()?.id ?? "Captain"}
                size={avatar.sm}
              />
              <Label variant="small" weight={weight.strong}>
                {captainName()}
              </Label>
              <If when={dispatchedAssigneeName()}>
                {(name) => (
                  <Label
                    variant="caption"
                    tone="muted"
                    lines={1}
                    style={{ flexShrink: 1, minWidth: 0 }}
                  >
                    {uiText("captainDispatchedTo", { name: name() })}
                  </Label>
                )}
              </If>
            </View>
            <If when={captainNote()}>
              {(note) => (
                <View style={{ paddingHorizontal: space[2] }}>
                  <chatText.View
                    text={{ text: note(), mentions: mentionRefs() }}
                    plugins={shown}
                    label={uiText("replyOf", { name: captainName() })}
                  />
                </View>
              )}
            </If>
          </If>
          <If when={isTaskCard() && !task() && host.hasTarget("tasks")}>
            <EmptyState
              size="row"
              status="empty"
              loading={null}
              error={null}
              empty={{ title: uiText("taskGone") }}
              style={{ paddingHorizontal: space[12] }}
            />
          </If>
          <If when={cardTask()}>
            {(value) => (
              <TaskSummary
                controlRef={(node) => {
                  action = node;
                }}
                task={value()}
                open={cardIsOpen()}
                onToggle={toggleCard}
                subtasks={
                  Boolean(value().subtasks?.total)
                    ? subtasksOf(host.tasks(), value())
                    : undefined
                }
                phone={props.phone}
                onPress={() => props.onTask?.(value().id)}
              />
            )}
          </If>
          <If when={item().kind === "task_draft"}>
            {/* Folded to one line, as a turn's process is: what it is, its
             * title, that it waits for you and the way to the form. */}
            <Card style={{ alignSelf: "stretch" }}>
              <If when={draftDispatch()}>
                {(label) => (
                  <Label
                    variant="caption"
                    tone="muted"
                    style={{
                      paddingHorizontal: space[12],
                      paddingTop: space[8],
                    }}
                  >
                    {label()}
                  </Label>
                )}
              </If>
              <Disclosure.Root open={cardIsOpen} onOpenChange={toggleCard}>
                {draftDescription() ? (
                  <Disclosure.Trigger
                    label={uiText("taskDraft")}
                    style={draftHeadStyle}
                  >
                    {draftHead()}
                  </Disclosure.Trigger>
                ) : (
                  <View style={{ ...row, ...draftHeadStyle }}>
                    {draftHead()}
                  </View>
                )}
                <Disclosure.Content>
                  <If when={draftDescription()}>
                    <View
                      style={{
                        padding: space[12],
                        borderTopWidth: 1,
                        borderColor: c().border,
                      }}
                    >
                      <chatText.View
                        text={{
                          text: draftDescription(),
                          mentions: mentionRefs(),
                        }}
                        plugins={shown}
                        label={uiText("taskDraft")}
                      />
                    </View>
                  </If>
                </Disclosure.Content>
              </Disclosure.Root>
            </Card>
          </If>
        </If>
        <If when={operation()}>
          {(op) => (
            <View style={{ gap: space[4] }}>
              <Proposal operation={op()} />
              <InsertedBlock
                additions={props.additions}
                phone={props.phone}
                taskContext={props.taskContext}
                textOf={stored}
                pluginsFor={pluginsFor}
              />
              <If when={props.canInsert || props.inserting}>
                <View
                  style={{ ...row, justifyContent: "flex-end", gap: space[8] }}
                >
                  <Label variant="caption" tone="muted" lines={1}>
                    {stamp()}
                  </Label>
                  <View style={hiddenUntilRevealed(actionsShown())}>
                    <InsertTrigger
                      canInsert={props.canInsert}
                      inserting={props.inserting}
                      align="end"
                      onInsert={props.onInsert}
                      onInsertClose={props.onInsertClose}
                      insertPanel={props.insertPanel}
                    />
                  </View>
                </View>
              </If>
            </View>
          )}
        </If>
        <If
          when={
            item().author !== "user" &&
            !isTaskCard() &&
            item().kind !== "task_draft" &&
            !operation()
          }
        >
          {/* Who said it and when. Copy and fork follow the reply. The actions
           * show on hover, always on touch and in a narrow layout, and the keyboard reaches
           * them (reveal.ts); a failed reply has its own retry under why it failed. */}
          <If when={showTopHeader()}>
            <View
              testID="reply-meta"
              style={{ ...row, minHeight: control.md, gap: space[8] }}
            >
              <If
                when={props.captain !== true ? item().agentId : undefined}
                else={
                  <If when={item().data.nativeChild === true}>
                    <View style={{ ...row, gap: space[4], minWidth: 0 }}>
                      <Icon name="gitBranch" size={icon.sm} tone="muted" />
                      <Label
                        variant="small"
                        weight={weight.medium}
                        lines={1}
                        style={{ flexShrink: 1, minWidth: 0 }}
                      >
                        {replyName()}
                      </Label>
                    </View>
                  </If>
                }
              >
                {(agentId) => (
                  <SenderIdentity
                    agentId={agentId()}
                    name={replyName}
                    role={replyRole}
                    color={nameColor}
                  />
                )}
              </If>
              <If when={item().createdAt > 0 || props.taskStartedAt}>
                <Label variant="caption" tone="muted" lines={1}>
                  {stamp()}
                </Label>
              </If>
              <View style={grow} />
              <If when={props.canInsert || props.inserting}>
                <View style={hiddenUntilRevealed(actionsShown())}>
                  <InsertTrigger
                    canInsert={props.canInsert}
                    inserting={props.inserting}
                    align="end"
                    onInsert={props.onInsert}
                    onInsertClose={props.onInsertClose}
                    insertPanel={props.insertPanel}
                  />
                </View>
              </If>
            </View>
          </If>
          <If
            when={active()}
            else={
              <If
                when={
                  hasSteps() ||
                  inserts().length > 0 ||
                  progressNotes().length > 0
                }
              >
                <TurnSteps
                  detail={detail}
                  pieces={pieces()}
                  phone={props.phone}
                  taskContext={props.taskContext}
                  initialSpeaker={() => (showTopHeader() ? "executor" : "none")}
                  initialStamp={stamp}
                  renderResumedHeader={(headerStamp) => (
                    <View
                      testID="reply-resumed-meta"
                      style={{ ...row, minHeight: control.md, gap: space[8] }}
                    >
                      <If
                        when={
                          props.captain !== true ? item().agentId : undefined
                        }
                      >
                        {(agentId) => (
                          <SenderIdentity
                            agentId={agentId()}
                            name={replyName}
                            role={replyRole}
                            color={nameColor}
                          />
                        )}
                      </If>
                      <If when={headerStamp}>
                        {(text) => (
                          <Label variant="caption" tone="muted" lines={1}>
                            {text()}
                          </Label>
                        )}
                      </If>
                    </View>
                  )}
                  isSegmentOpen={isProcessOpen}
                  onSegmentOpenChange={setProcessSegmentOpen}
                  onViewMore={
                    props.readOnly === true
                      ? undefined
                      : (): void => {
                          process.set(true);
                        }
                  }
                  textOf={stored}
                  pluginsFor={pluginsFor}
                />
              </If>
            }
          >
            {/* Public notes and inserts separate collapsed processes. Only the last keeps Stop and View more. */}
            <ProcessFlow
              pieces={pieces()}
              phone={props.phone}
              taskContext={props.taskContext}
              initialSpeaker={() => (showTopHeader() ? "executor" : "none")}
              initialStamp={stamp}
              renderResumedHeader={(headerStamp) => (
                <View
                  testID="reply-resumed-meta"
                  style={{ ...row, minHeight: control.md, gap: space[8] }}
                >
                  <If
                    when={props.captain !== true ? item().agentId : undefined}
                  >
                    {(agentId) => (
                      <SenderIdentity
                        agentId={agentId()}
                        name={replyName}
                        role={replyRole}
                        color={nameColor}
                      />
                    )}
                  </If>
                  <If when={headerStamp}>
                    {(text) => (
                      <Label variant="caption" tone="muted" lines={1}>
                        {text()}
                      </Label>
                    )}
                  </If>
                  <View style={grow} />
                  <If
                    when={
                      !showTopHeader() && (props.canInsert || props.inserting)
                    }
                  >
                    <View style={hiddenUntilRevealed(actionsShown())}>
                      <InsertTrigger
                        canInsert={props.canInsert}
                        inserting={props.inserting}
                        align="end"
                        onInsert={props.onInsert}
                        onInsertClose={props.onInsertClose}
                        insertPanel={props.insertPanel}
                      />
                    </View>
                  </If>
                </View>
              )}
              textOf={stored}
              pluginsFor={pluginsFor}
              segment={renderProcessSegment}
            />
          </If>
          <If
            when={
              showAnswerHeader() &&
              ((item().status === "failed" && !review()) ||
                (!review() && Boolean(answer())))
            }
          >
            <View
              testID="reply-resumed-meta"
              style={{ ...row, minHeight: control.md, gap: space[8] }}
            >
              <If when={props.captain !== true ? item().agentId : undefined}>
                {(agentId) => (
                  <SenderIdentity
                    agentId={agentId()}
                    name={replyName}
                    role={replyRole}
                    color={nameColor}
                  />
                )}
              </If>
              <If when={answerHeaderStamp()}>
                {(text) => (
                  <Label variant="caption" tone="muted" lines={1}>
                    {text()}
                  </Label>
                )}
              </If>
            </View>
          </If>
          <If when={activePlan()}>{(plan) => <InlinePlan items={plan()} />}</If>
          <If when={item().status === "failed" && !review()}>
            {/* A failed reply says why, as a warning line, with Retry when available; its time is
             * in the row above, with its name. */}
            <View style={{ gap: space[8], paddingHorizontal: space[2] }}>
              <WarningLine text={failure()} />
              <If when={props.onRetry}>
                <View style={row}>
                  <Button
                    label={uiText("retry")}
                    icon="refresh"
                    size={control.sm}
                    iconSize={icon.sm}
                    labelVariant="caption"
                    style={{ gap: space[4], paddingHorizontal: space[8] }}
                    onPress={() => props.onRetry?.()}
                  />
                </View>
              </If>
            </View>
          </If>
          <If
            when={review()}
            else={
              <If when={answer()}>
                {(text) => (
                  <View
                    testID="reply-answer"
                    ref={(node) => {
                      reply = node;
                    }}
                    onLayout={(event) => {
                      if (
                        active() &&
                        event.bounds.size.height > minAnswerHeight()
                      ) {
                        minAnswerHeight.set(event.bounds.size.height);
                      }
                    }}
                    style={{
                      paddingTop:
                        pieces().at(-1)?.type === "segment" ? space[2] : 0,
                      minHeight:
                        active() && minAnswerHeight() > 0
                          ? minAnswerHeight()
                          : undefined,
                    }}
                  >
                    <If when={report()}>
                      {(header) => (
                        <View
                          role="link"
                          accessibilityLabel={header().title}
                          onPress={() => {
                            openReport(header().number);
                          }}
                          focusVisibleStyle={focusRing(c())}
                          hoverStyle={{ backgroundColor: c().selectedSoft }}
                          style={{
                            cursor: "pointer",
                            alignSelf: "flex-start",
                            maxWidth: "100%",
                          }}
                        >
                          <Label tone="blue" weight={weight.medium}>
                            {header().title}
                          </Label>
                        </View>
                      )}
                    </If>
                    <chatText.View
                      text={{
                        text: report()?.body ?? text(),
                        mentions: mentionRefs(),
                      }}
                      plugins={pluginsFor(item())}
                      streaming={active()}
                      label={uiText("replyOf", {
                        name: accessibleReplyName(),
                      })}
                      onSelectionChange={(event) =>
                        props.onSelectionChange?.(event, reply)
                      }
                    />
                    <If when={active()}>
                      <StreamingCaret />
                    </If>
                  </View>
                )}
              </If>
            }
          >
            {(items) => (
              <View style={{ gap: space[4] }}>
                <CaptainReview
                  items={items()}
                  time={messageTime(item().createdAt, false)}
                  onPending={props.onPending}
                />
                {/* The card's time and its Insert are in the row above it, with the other
                 * replies'. */}
                <InsertedBlock
                  additions={props.additions}
                  phone={props.phone}
                  taskContext={props.taskContext}
                  textOf={stored}
                  pluginsFor={pluginsFor}
                />
              </View>
            )}
          </If>
          <View
            testID="reply-actions"
            style={{
              ...row,
              gap: space[4],
              ...hiddenUntilRevealed(actionsShown()),
            }}
          >
            <If
              when={
                !review() && !active() && answer() && item().status !== "failed"
              }
            >
              <Button
                label={uiText("copy")}
                icon="copy"
                iconOnly
                tooltip={uiText("copy")}
                tone="ghost"
                size={control.sm}
                iconSize={icon.sm}
                labelVariant="caption"
                labelTone="muted"
                style={{ gap: space[4], paddingHorizontal: space[4] }}
                onPress={() =>
                  void host.action(async () => {
                    const value = answer();
                    if (value === undefined || value === "") {
                      return;
                    }
                    await Clipboard.writeText(value);
                    showToast({ title: uiText("copied") });
                  })
                }
              />
              <If
                when={
                  props.readOnly !== true &&
                  item().author === "agent" &&
                  item().status === "done" &&
                  Boolean(answer()?.trim()) &&
                  host.can("artifacts.createFromMessage")
                }
              >
                <Button
                  label={uiText("artifactSaveMessage")}
                  icon="artifact"
                  iconOnly
                  iconTestID={`save-message-artifact-${item().id}`}
                  tooltip={uiText("artifactSaveMessage")}
                  tone="ghost"
                  size={control.sm}
                  iconSize={icon.sm}
                  labelTone="muted"
                  busy={savingMessageArtifact()}
                  disabled={savingMessageArtifact()}
                  onPress={() => void saveReplyAsArtifact()}
                />
              </If>
              <If when={Boolean(props.onOpenFileInCenter)}>
                <>
                  <If when={singleOpenableFileRef()}>
                    {(ref) => (
                      <Button
                        label={uiText("centerOpenFileInTab", {
                          path: ref().path,
                        })}
                        tooltip={uiText("centerOpenFileInTab", {
                          path: ref().path,
                        })}
                        icon="external"
                        iconOnly
                        tone="ghost"
                        size={control.sm}
                        iconSize={icon.sm}
                        labelTone="muted"
                        onPress={() => props.onOpenFileInCenter?.(ref())}
                      />
                    )}
                  </If>
                  <If when={openableFileRefs().length > 1}>
                    <ActionMenu
                      label={uiText("centerOpenInTab")}
                      icon="external"
                      iconSize={icon.sm}
                      triggerStyle={{
                        height: control.sm,
                        minWidth: control.sm,
                        paddingHorizontal: space[4],
                      }}
                    >
                      <Each
                        of={openableFileRefs()}
                        key={(ref) => `${ref.path}:${ref.line ?? ""}`}
                      >
                        {(ref) => (
                          <ActionItem
                            label={
                              ref().line !== undefined
                                ? `${ref().path}:${ref().line}`
                                : ref().path
                            }
                            onSelect={() => props.onOpenFileInCenter?.(ref())}
                          />
                        )}
                      </Each>
                    </ActionMenu>
                  </If>
                </>
              </If>
            </If>
            <If
              when={(() => {
                if (
                  props.readOnly === true ||
                  props.captain === true ||
                  props.taskContext?.isTask === true
                ) {
                  return undefined;
                }
                if (
                  item().author !== "agent" ||
                  item().status !== "done" ||
                  !item().data.forkAnchor ||
                  !host.can("sessions.fork")
                ) {
                  return undefined;
                }
                const session = memberSession();
                if (
                  session === undefined ||
                  session === null ||
                  session === "" ||
                  item().data.forkSession !== session
                ) {
                  return undefined;
                }
                const chat = host.conversation(item().conversationId);
                const info = host.section<ConversationInfo>(
                  `conversations.${item().conversationId}`,
                  "info",
                );
                if ((info?.archived ?? chat?.archived) === true) {
                  return undefined;
                }
                const leaderId = host.section<GlobalLeaderView | null>(
                  "conversations",
                  "globalLeader",
                )?.conversationId;
                if (
                  leaderId !== undefined &&
                  leaderId !== "" &&
                  leaderId === item().conversationId
                ) {
                  return undefined;
                }
                return {
                  session,
                  workspaceTask: info?.workspaceTask ?? chat?.workspaceTask,
                  title:
                    info?.name ??
                    chat?.name ??
                    host.agentDisplay(item().agentId)?.name ??
                    uiText("agent"),
                };
              })()}
            >
              {(forkInfo) => (
                <ForkReply
                  session={forkInfo().session}
                  messageId={item().id}
                  title={forkInfo().title}
                  workspaceTask={forkInfo().workspaceTask}
                  agentId={item().agentId}
                  phone={props.phone}
                  busy={props.members.some(
                    (m) =>
                      m.sessionId === forkInfo().session &&
                      activeReply(m.status),
                  )}
                />
              )}
            </If>
          </View>
          <If when={item().status === "stopped"}>
            <Label variant="small" tone="muted">
              {uiText("replyStopped")}
            </Label>
          </If>
          <Each of={openUiCards()} key={(card) => card.id}>
            {(card) => (
              <OpenUiView
                value={card()}
                conversationId={item().conversationId}
                messageId={item().id}
                nearViewport={nearViewport}
                onDraft={props.onWidgetDraft}
                onOpenFile={props.onOpenFileInCenter ?? props.onOpenFile}
                onOpenArtifact={props.onOpenArtifact}
              />
            )}
          </Each>
          <Each of={widgets()} key={(widget) => widget.id}>
            {(widget) => (
              <Widget
                value={widget()}
                conversationId={item().conversationId}
                messageId={item().id}
                onDraft={props.onWidgetDraft}
                onOpenArtifact={props.onOpenArtifact}
              />
            )}
          </Each>
          <Each
            of={streamingArtifacts()}
            key={(entry) => `stream:${entry.artifactId}:${entry.version}`}
          >
            {(entry) => <ArtifactCard artifact={entry()} streaming />}
          </Each>
          <Each
            of={artifacts()}
            key={(entry) => `${entry.artifactId}:${entry.version}`}
          >
            {(entry) => (
              <ArtifactCard
                artifact={entry()}
                deleted={isArtifactDeleted(host, entry().artifactId)}
                onOpen={props.onOpenArtifact}
              />
            )}
          </Each>
          <If when={asked()}>
            {(ask) => (
              <Each of={[ask()]} key={(request) => request.requestId}>
                {(request) => (
                  <AskCard
                    ask={request()}
                    conversationId={item().conversationId}
                    messageId={item().id}
                    agentId={item().agentId}
                  />
                )}
              </Each>
            )}
          </If>
          <If when={question()}>{(entry) => <Question item={entry()} />}</If>
          <If when={!review()}>
            <InsertedBlock
              additions={props.additions}
              phone={props.phone}
              taskContext={props.taskContext}
              textOf={stored}
              pluginsFor={pluginsFor}
            />
          </If>
        </If>
        <If when={process()}>
          <RunPanel
            title={uiText("processOf", {
              name: accessibleReplyName(),
            })}
            phone={props.phone}
            onClose={() => {
              process.set(false);
            }}
          >
            <MemberRun
              session={memberSession()}
              agentId={item().agentId ?? ""}
              phone={props.phone}
              reply={detail.reply()}
              inserts={inserts()}
              taskContext={props.taskContext}
              onClose={() => {
                process.set(false);
              }}
            />
          </RunPanel>
        </If>
      </View>
    </MessageTextActions.Provider>
  );
}
